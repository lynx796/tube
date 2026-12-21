import { readFileSync, statSync, watchFile } from 'node:fs';
import YAML from 'yaml';
import { hashId, interpolateEnv, log, parseDuration, warn } from './util.js';

export const MOODS = ['silly', 'essay', 'technical', 'learn'];

function asArray(v) {
  return v == null ? [] : Array.isArray(v) ? v : [v];
}

function normMoods(v, where, problems) {
  const out = [];
  for (const m of asArray(v)) {
    const s = String(m).toLowerCase().trim();
    if (MOODS.includes(s)) out.push(s);
    else problems.push(`${where}: unknown mood "${m}" (use one of ${MOODS.join(', ')})`);
  }
  return out;
}

function validUrl(s) {
  try {
    const u = new URL(String(s));
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

function normBox(raw, catName, idx, problems) {
  const where = `category "${catName}", box ${idx + 1}`;
  const b = typeof raw === 'string' ? { source: raw } : raw || {};
  const sources = [];
  let custom = false;
  if (b.source) {
    if (!validUrl(b.source)) problems.push(`${where}: "${b.source}" is not a URL`);
    else sources.push({ url: String(b.source).trim() });
  } else if (b.videos) {
    custom = true;
    for (const v of asArray(b.videos)) {
      const url = typeof v === 'string' ? v : v?.url;
      if (!validUrl(url)) problems.push(`${where}: video "${url}" is not a URL`);
      else sources.push({ url: String(url).trim(), title: typeof v === 'object' ? v.title : undefined });
    }
  }
  if (!sources.length) {
    problems.push(`${where}: needs "source: <url>" or "videos: [<url>, ...]"`);
    return null;
  }
  if (custom && !b.title) problems.push(`${where}: a "videos:" box should have a title`);
  const order = b.order == null ? undefined : String(b.order).toLowerCase();
  if (order && !['asc', 'desc', 'oldest', 'newest'].includes(order)) problems.push(`${where}: order must be oldest|newest`);
  return {
    id: hashId(...sources.map((s) => s.url)),
    title: b.title ? String(b.title) : undefined,
    description: b.description ? String(b.description) : undefined,
    sources,
    custom,
    order: order === 'oldest' ? 'asc' : order === 'newest' ? 'desc' : order,
    limit: b.limit ? Math.max(1, parseInt(b.limit, 10)) : undefined,
    auth: b.auth?.password ? { user: String(b.auth.user ?? ''), password: String(b.auth.password) } : undefined,
    player: b.player === 'embed' ? 'embed' : 'native',
    moods: normMoods(b.moods, where, problems),
    sequential: b.sequential == null ? undefined : !!b.sequential,
  };
}

export function normalize(raw) {
  const problems = [];
  const c = interpolateEnv(raw || {});
  const categories = [];
  const seenBoxIds = new Set();
  for (const [ci, cat] of asArray(c.categories).entries()) {
    const name = cat?.name ? String(cat.name) : `Category ${ci + 1}`;
    const boxes = [];
    for (const [bi, rb] of asArray(cat?.boxes).entries()) {
      const box = normBox(rb, name, bi, problems);
      if (!box) continue;
      // Same source twice: keep both but give the second a distinct id.
      while (seenBoxIds.has(box.id)) box.id = hashId(box.id, 'dup');
      seenBoxIds.add(box.id);
      boxes.push(box);
    }
    categories.push({ id: hashId('cat', name), name, description: cat?.description, boxes });
  }

  const s = c.suggestions || {};
  const ex = s.explore || {};
  const likes = [];
  for (const [i, l] of asArray(s.likes).entries()) {
    const url = typeof l === 'string' ? l : l?.url;
    if (!validUrl(url)) {
      problems.push(`suggestions.likes[${i}]: "${url}" is not a URL`);
      continue;
    }
    likes.push({
      url: String(url).trim(),
      kind: l?.kind === 'video' || l?.kind === 'channel' ? l.kind : undefined,
      moods: normMoods(l?.moods, `suggestions.likes[${i}]`, problems),
      note: l?.note,
    });
  }

  return {
    config: {
      title: c.title ? String(c.title) : 'tube',
      eth: { session: c.eth?.session || undefined },
      refresh: {
        youtube: parseDuration(c.refresh?.youtube, 12 * 36e5),
        eth: parseDuration(c.refresh?.eth, 3 * 36e5),
        peertube: parseDuration(c.refresh?.peertube, 6 * 36e5),
        explore: parseDuration(c.refresh?.explore, 3 * 864e5),
      },
      categories,
      suggestions: {
        enabled: s.enabled !== false,
        queue: validUrl(s.queue) ? String(s.queue).trim() : undefined,
        channelFeedLimit: s.channel_feed_limit ? parseInt(s.channel_feed_limit, 10) : 30,
        likes,
        explore: {
          peertube: ex.peertube !== false,
          youtube: ex.youtube !== false,
          sepiasearch: ex.sepiasearch || 'https://sepiasearch.org',
          queries: asArray(ex.queries).map(String),
          languages: asArray(ex.languages).map((x) => String(x).toLowerCase()),
          maxQueries: ex.max_queries ? parseInt(ex.max_queries, 10) : 12,
        },
      },
    },
    problems,
  };
}

/** Loads the YAML config and calls onChange whenever the file changes (polling: works with bind mounts). */
export function loadConfig(file, onChange) {
  let current = null;
  let lastMtime = 0;
  const read = () => {
    try {
      const st = statSync(file);
      lastMtime = st.mtimeMs;
      const doc = YAML.parse(readFileSync(file, 'utf8'));
      const result = normalize(doc);
      for (const p of result.problems) warn(`config: ${p}`);
      return result;
    } catch (e) {
      warn(`config: could not load ${file}: ${e.message}`);
      return null;
    }
  };
  current = read() || { config: normalize({}).config, problems: [`could not load ${file}`] };
  watchFile(file, { interval: 3000 }, (st) => {
    if (!st.mtimeMs || st.mtimeMs === lastMtime) return;
    const next = read();
    if (!next) return; // keep the last good config on a parse error
    current = next;
    log('config reloaded');
    onChange?.(current);
  });
  return () => current;
}
