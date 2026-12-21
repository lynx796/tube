// Rule-based mood tagger. Transparent on purpose: every tag can be traced to a keyword, a channel
// default, a box setting, or your own correction. See docs/ALGORITHM.md §3.
//
// Evidence is additive; confidence = 1 - exp(-score / 2), so one strong title hit (~2 points)
// gives ~0.63, two give ~0.86. A mood is assigned when confidence >= THRESHOLD.

export const THRESHOLD = 0.35;

import { cleanDescription } from './text.js';

// [pattern, weight]. Patterns are matched against normalised, accent-stripped lowercase text
// with word boundaries. Phrases are fine. English + German.
const LEXICON = {
  silly: [
    ['funny', 2], ['comedy', 2], ['meme', 2], ['memes', 2], ['prank', 2], ['parody', 2], ['satire', 2],
    ['sketch', 1.5], ['hilarious', 2], ['lol', 1.5], ['fails?', 1.5], ['try not to laugh', 3], ['cursed', 1.5],
    ['absurd', 1], ['ridiculous', 1], ['bloopers?', 2], ['ytp', 2], ['shitpost', 2], ['chaos', 1], ['stupid', 1],
    ['dumb', 1], ['weird', 1], ['silly', 2], ['joke', 1.5], ['jokes', 1.5], ['stand ?up', 2], ['improv', 2],
    ['witzig', 2], ['lustig', 2], ['humor', 1.5], ['comedian', 2], ['roast', 1.5], ['reacts?', 1],
    ['i tried', 1], ['i made', 0.5], ['challenge', 1], ['speedrun', 1], ['unhinged', 1.5],
  ],
  essay: [
    ['video essay', 4], ['essay', 2.5], ['analysis', 1.5], ['retrospective', 2], ['documentary', 2],
    ['critique', 2], ['philosophy', 1.5], ['the rise and fall', 3], ['rise and fall', 2.5], ['what happened to', 2],
    ['the problem with', 2], ['the story of', 2], ['history of', 1.5], ['why .* (?:is|are|was|were|failed|matters?)', 1],
    ['culture', 1], ['cinema', 1.5], ['film', 1], ['architecture', 1], ['urbanism', 1.5], ['examined', 1.5],
    ['explained', 0.5], ['deep dive', 1], ['in defense of', 2], ['dokumentation', 2], ['geschichte', 1],
    ['the death of', 2], ['how .* became', 1.5], ['an essay', 3], ['commentary', 1.5],
  ],
  technical: [
    ['tutorial', 2], ['programming', 2], ['coding', 2], ['code', 1], ['python', 2], ['javascript', 2],
    ['typescript', 2], ['rust', 1.5], ['golang', 2], ['c\\+\\+', 2], ['linux', 2], ['kernel', 2], ['compiler', 2],
    ['algorithms?', 1.5], ['data structures?', 2], ['engineering', 1], ['electronics', 2], ['hardware', 1.5],
    ['cpu', 1.5], ['gpu', 1.5], ['benchmark', 1.5], ['server', 1], ['docker', 2], ['kubernetes', 2], ['homelab', 2],
    ['self ?host(?:ed|ing)?', 2], ['network(?:ing)?', 1], ['security', 1], ['hacking', 1.5], ['exploit', 1.5],
    ['llm', 1.5], ['machine learning', 2], ['neural networks?', 2], ['ai', 0.5], ['how .* works', 1.5],
    ['implementation', 1.5], ['implement', 1], ['from scratch', 2], ['debugging', 2], ['git', 1], ['api', 1],
    ['database', 1.5], ['sql', 1.5], ['math', 1], ['vim', 1.5], ['neovim', 2], ['terminal', 1], ['shell', 1],
    ['programmieren', 2], ['anleitung', 1.5], ['informatik', 2], ['datenbank', 1.5], ['entwickler', 1],
    ['open ?source', 1], ['open-weight', 1.5], ['model', 0.5], ['reverse engineering', 2.5], ['fpga', 2],
  ],
  learn: [
    ['lecture', 2.5], ['lectures', 2.5], ['vorlesung', 3], ['course', 1.5], ['lesson', 2], ['seminar', 2],
    ['introduction to', 2], ['intro to', 1.5], ['crash course', 2], ['fundamentals', 1.5], ['theory', 1],
    ['university', 1.5], ['mit opencourseware', 3], ['eth zurich', 2], ['exercise', 1], ['ubung', 2],
    ['physics', 1.5], ['chemistry', 1.5], ['biology', 1.5], ['mathematics', 1.5], ['calculus', 2],
    ['linear algebra', 2], ['analysis', 0.5], ['explained', 1], ['how to', 0.5], ['learn', 1], ['grundlagen', 2],
    ['einfuhrung', 2], ['talk', 1], ['keynote', 1], ['conference', 1],
  ].concat([['lecture \\d+', 1]]),
};

const COMPILED = Object.fromEntries(
  Object.entries(LEXICON).map(([mood, list]) => [
    mood,
    list.map(([p, w]) => [new RegExp(`(?:^|[^\\p{L}\\p{N}])${p}(?=$|[^\\p{L}\\p{N}])`, 'u'), w, p]),
  ]),
);

const norm = (s) =>
  String(s || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '');

const conf = (score) => 1 - Math.exp(-score / 2);

/**
 * @param item     video item
 * @param ctx      { defaults: string[] (box/channel/likes defaults), override: string[] | undefined }
 * @returns        { moods: {mood: confidence}, reasons: {mood: [why...]}, source: 'override'|'rules' }
 */
export function tagMoods(item, ctx = {}) {
  if (ctx.override) {
    return {
      moods: Object.fromEntries(ctx.override.map((m) => [m, 1])),
      reasons: Object.fromEntries(ctx.override.map((m) => [m, ['set by you']])),
      source: 'override',
    };
  }
  const fields = [
    [norm(item.title), 2, 'title'],
    [norm([...(item.tags || []), item.category].filter(Boolean).join(' | ')), 1.5, 'tags'],
    [norm(item.channel), 1.5, 'channel'],
    [norm(cleanDescription(item.description, 800)), 0.7, 'description'],
  ];
  const score = {};
  const reasons = {};
  const add = (mood, pts, why) => {
    score[mood] = (score[mood] || 0) + pts;
    (reasons[mood] ||= []).push(why);
  };

  for (const [mood, rules] of Object.entries(COMPILED)) {
    for (const [text, fieldWeight, field] of fields) {
      if (!text) continue;
      for (const [re, w, p] of rules) {
        if (re.test(text)) add(mood, w * (fieldWeight / 2), `"${p.replace(/\\/g, '')}" in ${field}`);
      }
    }
  }
  for (const m of ctx.defaults || []) add(m, 3, 'box/channel default');
  if (item.provider === 'eth') add('learn', 3, 'ETH lecture');

  const d = item.duration;
  if (d) {
    if (d < 15 * 60 && score.silly) add('silly', 0.5, 'short');
    if (d >= 15 * 60 && d <= 100 * 60 && score.essay) add('essay', 0.5, 'essay length');
    if (d >= 40 * 60 && score.learn) add('learn', 0.5, 'lecture length');
  }

  const moods = {};
  for (const [m, s] of Object.entries(score)) {
    const c = conf(s);
    if (c >= THRESHOLD) moods[m] = Math.round(c * 100) / 100;
  }
  return { moods, reasons, source: 'rules' };
}
