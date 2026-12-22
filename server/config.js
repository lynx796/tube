import { readFileSync, statSync, watchFile } from 'node:fs';
import YAML from 'yaml';
import { interpolateEnv, log, parseDuration, warn } from './util.js';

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

/**
 * Server-wide settings only. Libraries (categories, boxes), likes and the watch-later queue belong
 * to each session token and are edited on the page. Old config files that still list them are
 * accepted: the entries are ignored by the server and kept in `legacy` for `server/claim.js`.
 */
export function normalize(raw) {
  const problems = [];
  const c = interpolateEnv(raw || {});
  const s = c.suggestions || {};
  const ex = s.explore || {};

  const legacy = {
    categories: asArray(c.categories),
    likes: asArray(s.likes).map((l) => (typeof l === 'string' ? { url: l } : l || {})).filter((l) => validUrl(l.url)),
    queue: validUrl(s.queue) ? String(s.queue).trim() : undefined,
  };
  for (const l of legacy.likes) l.moods = normMoods(l.moods, 'suggestions.likes', problems);
  if (legacy.categories.length || legacy.likes.length || legacy.queue) {
    problems.push(
      'config.yml still lists categories / suggestions.likes / suggestions.queue. These are now per session token and edited on the page; ' +
        'the server ignores them. To copy them into your token once: node server/claim.js <token> --import-config',
    );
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
      suggestions: {
        enabled: s.enabled !== false,
        channelFeedLimit: Math.min(100, s.channel_feed_limit ? parseInt(s.channel_feed_limit, 10) || 30 : 30),
        explore: {
          peertube: ex.peertube !== false,
          youtube: ex.youtube !== false,
          sepiasearch: ex.sepiasearch || 'https://sepiasearch.org',
          queries: asArray(ex.queries).map(String),
          languages: asArray(ex.languages).map((x) => String(x).toLowerCase()),
          maxQueries: Math.min(16, ex.max_queries ? parseInt(ex.max_queries, 10) || 8 : 8),
        },
      },
    },
    legacy,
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
  current = read() || { ...normalize({}), problems: [`could not load ${file}`] };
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
