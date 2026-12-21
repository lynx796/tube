// "Show me 3": filter → score → pick a diverse slate → log the impression → learn from what you do.
// See docs/ALGORITHM.md §5–§7.
import { json } from '../db.js';
import { MOODS } from '../config.js';
import { FEATURES, buildState, channelSampler, features, score, trainOn } from './model.js';
import { dot, topShared } from './text.js';

export const LENGTHS = {
  short: { label: '< 10 min', min: 0, max: 600 },
  medium: { label: '10–30 min', min: 600, max: 1800 },
  long: { label: '30–60 min', min: 1800, max: 3600 },
  xl: { label: '60 min +', min: 3600, max: Infinity },
};

const SLATE = 3;
const MMR_SIM = 1.0; // penalty per unit of similarity to an already chosen card
const SAME_CHANNEL = 2.0; // penalty for a second card from the same channel

function fitsLength(d, lengths) {
  if (!lengths.length) return true;
  if (!d) return false;
  return lengths.some((l) => d >= LENGTHS[l].min && d < LENGTHS[l].max);
}

/**
 * Greedy Maximal Marginal Relevance: each next card maximises
 *   score − MMR_SIM · max similarity to cards already chosen − SAME_CHANNEL · [same channel]
 */
function mmr(cands, k, state, chosen = []) {
  const out = [];
  const pool = [...cands];
  while (out.length < k && pool.length) {
    let best = -1;
    let bestVal = -Infinity;
    for (let i = 0; i < pool.length; i++) {
      const c = pool[i];
      let penalty = 0;
      for (const s of [...chosen, ...out]) {
        penalty = Math.max(penalty, MMR_SIM * dot(state.vec(c.item), state.vec(s.item)));
        if (c.item.channelKey && c.item.channelKey === s.item.channelKey) penalty += SAME_CHANNEL;
      }
      const val = c.score - penalty;
      if (val > bestVal) {
        bestVal = val;
        best = i;
      }
    }
    out.push(pool.splice(best, 1)[0]);
  }
  return out;
}

function explain(c, state) {
  const why = [];
  const { item, x, entry } = c;
  const f = Object.fromEntries(FEATURES.map((n, i) => [n, x[i]]));
  if (f.queue) why.push('In your watch-later queue');
  if (f.resume) why.push(`Continue where you left off (${Math.round((c.progress.d - c.progress.t) / 60)} min left)`);
  if (entry.nextInBox) why.push(`Next up in “${entry.nextInBox}”`);
  const shared = state.profile.size ? topShared(state.profile, state.vec(item), 3) : [];
  if (f.relevance > 0.05 && shared.length) why.push(`Close to what you like: ${shared.join(', ')}`);
  const chs = item.channelKey && state.channels.get(item.channelKey);
  if (chs && chs.pos > 0 && chs.a > chs.b) why.push(`You've liked ${item.channel || 'this channel'} before`);
  if (f.novelty) why.push(c.slot === 'explore' ? 'Something new: a channel you haven’t seen yet' : 'New channel');
  const moods = Object.entries(c.moods.moods)
    .filter(([m]) => c.request.moods.includes(m))
    .map(([m]) => m);
  if (moods.length) why.push(`Mood: ${moods.join(', ')}`);
  return why;
}

/**
 * @param catalog  { pool(): Map, moodsFor(item, entry, user), progressMap(user) }
 * @param request  { moods: string[], lengths: string[], exclude: string[] }
 */
export function suggest(db, catalog, user, request) {
  const contentMoods = request.moods.filter((m) => MOODS.includes(m));
  const exploreMode = request.moods.includes('new');
  const lengths = request.lengths.filter((l) => LENGTHS[l]);
  const exclude = new Set(request.exclude || []);

  const pool = catalog.poolFor(user);
  const state = buildState(db, user, pool, catalog.likesFor(user));
  const progress = catalog.progressMap(user);
  const sample = channelSampler(state);

  const strict = [];
  const loose = [];
  for (const entry of pool.values()) {
    const { item } = entry;
    if (exclude.has(item.key) || state.disliked.has(item.key) || state.seeds.has(item.key)) continue;
    if (item.channelKey && state.blocked.has(item.channelKey)) continue;
    if (item.live || item.processing) continue;
    if (entry.hiddenInSequence) continue;
    const p = progress.get(item.key);
    if (p?.done) continue;
    if (!fitsLength(item.duration, lengths)) continue;

    const moods = catalog.moodsFor(item, entry, user);
    const tagged = Object.keys(moods.moods).length > 0;
    let moodMatch = contentMoods.length ? Math.max(0, ...contentMoods.map((m) => moods.moods[m] || 0)) : 1;
    let bucket = strict;
    if (contentMoods.length && moodMatch === 0) {
      if (tagged) continue; // tagged as something else: skip
      moodMatch = 0.1; // untagged: only as a fallback
      bucket = loose;
    }
    const x = features(item, state, { moodMatch, inQueue: entry.origins.has('queue'), progress: p, sample });
    if (exploreMode && !x[FEATURES.indexOf('novelty')]) continue;
    bucket.push({ item, entry, moods, x, score: score(state.weights, x), progress: p, request: { moods: contentMoods } });
  }

  const sortDesc = (a, b) => b.score - a.score;
  strict.sort(sortDesc);
  loose.sort(sortDesc);
  const ranked = strict.length >= SLATE ? strict : [...strict, ...loose];

  let slate;
  if (exploreMode) {
    slate = mmr(ranked.slice(0, 200), SLATE, state).map((c) => ({ ...c, slot: 'explore' }));
  } else {
    // Two "exploit" slots from everything, one "explore" slot reserved for a channel you don't know yet.
    const exploit = mmr(ranked.slice(0, 200), SLATE - 1, state).map((c) => ({ ...c, slot: 'exploit' }));
    const novel = ranked.filter((c) => c.x[FEATURES.indexOf('novelty')] && !exploit.includes(c));
    const third = novel.length
      ? mmr(novel.slice(0, 100), 1, state, exploit).map((c) => ({ ...c, slot: 'explore' }))
      : mmr(ranked.filter((c) => !exploit.includes(c)).slice(0, 200), 1, state, exploit).map((c) => ({ ...c, slot: 'exploit' }));
    slate = [...exploit, ...third];
  }

  const shown = slate.map((c) => ({ key: c.item.key, slot: c.slot, score: +c.score.toFixed(4), x: c.x.map((v) => +v.toFixed(4)) }));
  const { lastInsertRowid } = db
    .prepare('INSERT INTO impressions (user, at, request, shown) VALUES (?, ?, ?, ?)')
    .run(user, Date.now(), JSON.stringify({ moods: request.moods, lengths }), JSON.stringify(shown));

  return {
    impression: Number(lastInsertRowid),
    candidates: strict.length + loose.length,
    cards: slate.map((c) => ({
      item: c.item,
      slot: c.slot,
      score: +c.score.toFixed(3),
      features: Object.fromEntries(FEATURES.map((n, i) => [n, +c.x[i].toFixed(3)])),
      moods: c.moods.moods,
      why: explain(c, state),
      progress: c.progress || null,
    })),
  };
}

// ---------- feedback ----------

export const snapshot = (item) =>
  item && {
    key: item.key,
    provider: item.provider,
    title: item.title,
    channel: item.channel,
    channelKey: item.channelKey,
    tags: item.tags,
    description: item.description ? String(item.description).slice(0, 600) : undefined,
    duration: item.duration,
    date: item.date,
  };

/**
 * Record a training signal and, when it belongs to a suggestion, update the ranking weights
 * using the exact features that were shown (logged in the impression).
 *   type: pick | reroll | like | dislike | complete | abandon | block
 */
export function recordEvent(db, user, { type, key, impression, channelKey, channelTitle }, lookup) {
  const snap = (k) => JSON.stringify(snapshot(lookup(k)) || { key: k });
  const now = Date.now();
  const imp = impression ? db.prepare('SELECT * FROM impressions WHERE id = ? AND user = ?').get(impression, user) : null;
  const shown = imp ? json(imp.shown, []) : [];
  const examples = [];
  const insert = db.prepare('INSERT INTO events (user, key, type, at, impression, item) VALUES (?, ?, ?, ?, ?, ?)');

  if (type === 'reroll') {
    // None of the three was wanted: a weak "no" for each.
    for (const s of shown) {
      insert.run(user, s.key, 'pass', now, impression, snap(s.key));
      examples.push({ x: s.x, y: 0, s: 0.3 });
    }
    trainOn(db, user, examples);
    return;
  }

  if (type === 'block') {
    if (channelKey) {
      db.prepare('INSERT OR REPLACE INTO blocked_channels (user, channel_key, title, at) VALUES (?, ?, ?, ?)').run(user, channelKey, channelTitle || null, now);
    }
    if (key) insert.run(user, key, 'dislike', now, impression || null, snap(key));
  } else {
    insert.run(user, key, type, now, impression || null, snap(key));
  }

  if (type === 'pick' && imp) {
    db.prepare('UPDATE impressions SET picked = ? WHERE id = ?').run(key, imp.id);
    for (const s of shown) {
      if (s.key === key) examples.push({ x: s.x, y: 1, s: 1 });
      else {
        examples.push({ x: s.x, y: 0, s: 0.5 });
        insert.run(user, s.key, 'pass', now, impression, snap(s.key));
      }
    }
  } else if (imp) {
    const s = shown.find((v) => v.key === key);
    const label = { like: [1, 1], complete: [1, 0.5], dislike: [0, 1], abandon: [0, 0.5], block: [0, 1] }[type];
    if (s && label) examples.push({ x: s.x, y: label[0], s: label[1] });
  }
  trainOn(db, user, examples);
}
