import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { openDb, json } from './db.js';
import { Catalog, isSingleVideoUrl, providerOf } from './catalog.js';
import { suggest, recordEvent, LENGTHS } from './reco/suggest.js';
import { FEATURES, W0, buildState, resetWeights } from './reco/model.js';
import { topTerms } from './reco/text.js';
import { isEthMediaUrl } from './sources/eth.js';
import { selfUpdate, useWritableYtDlp } from './sources/youtube.js';
import { fetchWithTimeout, log, warn } from './util.js';
import { MOODS } from './config.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = parseInt(process.env.PORT || '8080', 10);
const HOST = process.env.HOST || '0.0.0.0';
const CONFIG = path.resolve(process.env.TUBE_CONFIG || path.join(ROOT, 'config/config.yml'));
const DATA = path.resolve(process.env.TUBE_DATA || path.join(ROOT, 'data'));
// Set when an auth proxy (e.g. oauth2-proxy / Authelia) in front of nginx passes the user name.
const USER_HEADER = (process.env.TUBE_USER_HEADER || '').toLowerCase();

const db = openDb(DATA);
const getConfig = loadConfig(CONFIG, () => {
  catalog.version++;
  catalog.maybeRecomputeExplore(true);
  catalog.tick();
});
const catalog = new Catalog(db, getConfig);

// ---------- helpers ----------

const SECURITY_HEADERS = {
  'content-security-policy': [
    "default-src 'self'",
    "script-src 'self' https://www.youtube.com https://s.ytimg.com",
    "frame-src https://www.youtube-nocookie.com https://www.youtube.com https://video.ethz.ch",
    "img-src 'self' data: https:",
    "media-src 'self' blob: https:",
    "connect-src 'self' https:",
    "style-src 'self' 'unsafe-inline'",
    "worker-src 'self' blob:",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; '),
  'x-content-type-options': 'nosniff',
  // YouTube embeds need the origin as referrer (error 153 without it).
  'referrer-policy': 'strict-origin-when-cross-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
};

function send(req, res, status, body, type = 'application/json; charset=utf-8', extra = {}) {
  let buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const headers = { 'content-type': type, ...SECURITY_HEADERS, ...extra };
  if (buf.length > 1024 && /\bgzip\b/.test(req.headers['accept-encoding'] || '') && /json|text|javascript|css|svg/.test(type)) {
    buf = gzipSync(buf);
    headers['content-encoding'] = 'gzip';
    headers.vary = 'accept-encoding';
  }
  headers['content-length'] = buf.length;
  res.writeHead(status, headers);
  res.end(req.method === 'HEAD' ? undefined : buf);
}

const fail = (req, res, status, message) => send(req, res, status, { error: message });

async function body(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 64 * 1024) throw Object.assign(new Error('body too large'), { status: 413 });
    chunks.push(c);
  }
  if (!size) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('invalid JSON'), { status: 400 });
  }
}

function userOf(req) {
  if (!USER_HEADER) return 'default';
  const u = String(req.headers[USER_HEADER] || '').trim();
  return u ? u.slice(0, 120) : 'default';
}

/** Cross-site request protection for state-changing calls: JSON only, same origin only. */
function sameOrigin(req) {
  if (!/^application\/json\b/.test(req.headers['content-type'] || '')) return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

// ---------- static files ----------

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };
const STATIC = {
  '/vendor/hls.min.js': path.join(ROOT, 'node_modules/hls.js/dist/hls.min.js'),
};
const staticCache = new Map();

async function serveStatic(req, res, pathname) {
  const file = STATIC[pathname] || path.join(ROOT, 'public', pathname === '/' ? 'index.html' : path.normalize(pathname).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(path.join(ROOT, 'public')) && !Object.values(STATIC).includes(file)) return fail(req, res, 404, 'not found');
  try {
    const st = await stat(file);
    if (!st.isFile()) return fail(req, res, 404, 'not found');
    const etag = `"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`;
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { etag });
      return res.end();
    }
    let buf = staticCache.get(file + etag);
    if (!buf) {
      buf = await readFile(file);
      staticCache.set(file + etag, buf);
    }
    const isHtml = file.endsWith('.html');
    send(req, res, 200, buf, TYPES[path.extname(file)] || 'application/octet-stream', {
      etag,
      'cache-control': isHtml ? 'no-cache' : 'public, max-age=300',
    });
  } catch {
    fail(req, res, 404, 'not found');
  }
}

// ---------- API ----------

const routes = [];
const route = (method, pattern, handler) => routes.push({ method, pattern, handler });

route('GET', /^\/healthz$/, (req, res) => send(req, res, 200, { ok: true }));

route('GET', /^\/api\/library$/, (req, res) => send(req, res, 200, catalog.library()));

route('GET', /^\/api\/progress$/, (req, res) => {
  const map = Object.fromEntries(catalog.progressMap(userOf(req)));
  send(req, res, 200, map);
});

route('PUT', /^\/api\/progress\/(.+)$/, async (req, res, [, rawKey]) => {
  const key = decodeURIComponent(rawKey);
  const user = userOf(req);
  const b = await body(req);
  const t = Math.max(0, Number(b.t) || 0);
  const d = Number(b.d) > 0 ? Number(b.d) : null;
  const prev = db.prepare('SELECT done FROM progress WHERE user = ? AND key = ?').get(user, key);
  const done = b.done != null ? !!b.done : (d && t / d >= 0.9) || !!prev?.done;
  db.prepare(
    `INSERT INTO progress (user, key, t, d, done, at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(user, key) DO UPDATE SET t = excluded.t, d = COALESCE(excluded.d, progress.d), done = excluded.done, at = excluded.at`,
  ).run(user, key, t, d, done ? 1 : 0, Date.now());
  // First time a video is finished by watching (not by the manual toggle) is a training signal.
  if (done && !prev?.done && b.done == null) {
    recordEvent(db, user, { type: 'complete', key, impression: b.impression || null }, (k) => catalog.lookup(k));
  }
  send(req, res, 200, { ok: true, done });
});

route('POST', /^\/api\/suggest$/, async (req, res) => {
  const b = await body(req);
  const moods = (b.moods || []).filter((m) => MOODS.includes(m) || m === 'new');
  const lengths = (b.lengths || []).filter((l) => LENGTHS[l]);
  if (!moods.length) return fail(req, res, 400, 'pick at least one mood');
  send(req, res, 200, suggest(db, catalog, userOf(req), { moods, lengths, exclude: (b.exclude || []).slice(0, 200) }));
});

const EVENT_TYPES = new Set(['pick', 'reroll', 'like', 'dislike', 'abandon', 'block']);
route('POST', /^\/api\/events$/, async (req, res) => {
  const b = await body(req);
  if (!EVENT_TYPES.has(b.type)) return fail(req, res, 400, 'unknown event type');
  if (b.type !== 'reroll' && !b.key && !b.channelKey) return fail(req, res, 400, 'key required');
  const item = b.key ? catalog.lookup(b.key) : null;
  recordEvent(
    db,
    userOf(req),
    {
      type: b.type,
      key: b.key,
      impression: Number(b.impression) || null,
      channelKey: b.channelKey || item?.channelKey,
      channelTitle: b.channelTitle || item?.channel,
    },
    (k) => catalog.lookup(k),
  );
  send(req, res, 200, { ok: true });
});

route('GET', /^\/api\/likes$/, (req, res) => send(req, res, 200, catalog.likesFor(userOf(req))));

route('POST', /^\/api\/likes$/, async (req, res) => {
  const b = await body(req);
  const url = String(b.url || '').trim();
  try {
    new URL(url);
  } catch {
    return fail(req, res, 400, 'not a URL');
  }
  if (!providerOf(url)) return fail(req, res, 400, 'only YouTube, PeerTube and video.ethz.ch URLs are supported');
  const moods = (b.moods || []).filter((m) => MOODS.includes(m));
  const kind = isSingleVideoUrl(url) ? 'video' : 'channel';
  db.prepare(
    `INSERT INTO likes (user, kind, url, title, moods, note, added_at) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user, url) DO UPDATE SET moods = excluded.moods, note = excluded.note, title = COALESCE(excluded.title, likes.title)`,
  ).run(userOf(req), kind, url, b.title || null, JSON.stringify(moods), b.note || null, Date.now());
  catalog.version++;
  catalog.tick(); // resolves the new source in the background
  send(req, res, 200, { ok: true, kind });
});

route('DELETE', /^\/api\/likes\/(\d+)$/, (req, res, [, id]) => {
  db.prepare('DELETE FROM likes WHERE id = ? AND user = ?').run(Number(id), userOf(req));
  catalog.version++;
  send(req, res, 200, { ok: true });
});

route('GET', /^\/api\/blocked$/, (req, res) =>
  send(req, res, 200, db.prepare('SELECT channel_key AS channelKey, title, at FROM blocked_channels WHERE user = ? ORDER BY at DESC').all(userOf(req))),
);

route('DELETE', /^\/api\/blocked\/(.+)$/, (req, res, [, key]) => {
  db.prepare('DELETE FROM blocked_channels WHERE user = ? AND channel_key = ?').run(userOf(req), decodeURIComponent(key));
  send(req, res, 200, { ok: true });
});

route('PUT', /^\/api\/moods$/, async (req, res) => {
  const b = await body(req);
  if (!/^(video|channel):.+/.test(b.target || '')) return fail(req, res, 400, 'target must be video:<key> or channel:<key>');
  const moods = (b.moods || []).filter((m) => MOODS.includes(m));
  catalog.setOverride(userOf(req), b.target, moods);
  send(req, res, 200, { ok: true });
});

route('GET', /^\/api\/moods\/(.+)$/, (req, res, [, key]) => {
  const k = decodeURIComponent(key);
  const entry = catalog.pool().get(k);
  const item = entry?.item || catalog.lookup(k);
  if (!item) return fail(req, res, 404, 'unknown video');
  send(req, res, 200, catalog.moodsFor(item, entry, userOf(req)));
});

route('GET', /^\/api\/model$/, (req, res) => {
  const user = userOf(req);
  const state = buildState(db, user, catalog.pool(), catalog.likesFor(user));
  const channels = [...state.channels.entries()]
    .map(([key, c]) => ({ key, title: c.title, mean: +(c.a / (c.a + c.b)).toFixed(3), a: +c.a.toFixed(2), b: +c.b.toFixed(2) }))
    .sort((x, y) => y.mean - x.mean);
  const counts = Object.fromEntries(db.prepare('SELECT type, COUNT(*) n FROM events WHERE user = ? GROUP BY type').all(user).map((r) => [r.type, r.n]));
  const pool = catalog.pool();
  const origins = {};
  for (const e of pool.values()) for (const o of e.origins) origins[o] = (origins[o] || 0) + 1;
  send(req, res, 200, {
    features: FEATURES,
    weights: state.weights,
    prior: W0,
    updates: state.updates,
    profileTerms: topTerms(state.profile, 20).map((t) => t.replace('_', ' ')),
    channels: { top: channels.slice(0, 10), bottom: channels.filter((c) => c.mean < 0.5).slice(-10).reverse() },
    events: counts,
    pool: { size: pool.size, origins },
    exploreQueries: [...new Set(catalog.exploreQueries.map((q) => q.text))],
  });
});

route('POST', /^\/api\/model\/reset$/, (req, res) => {
  resetWeights(db, userOf(req));
  send(req, res, 200, { ok: true });
});

route('GET', /^\/api\/media\/(.+)$/, async (req, res, [, key], url) => {
  const media = await catalog.media(decodeURIComponent(key), url.searchParams.get('box') || undefined);
  // Captions are proxied: avoids needing CORS-enabled <video crossorigin>, which some hosts break.
  media.captions = media.captions.map((c) => ({ ...c, src: `/api/captions?u=${encodeURIComponent(c.src)}` }));
  send(req, res, 200, media, undefined, { 'cache-control': 'no-store' });
});

route('GET', /^\/api\/captions$/, async (req, res, _m, url) => {
  const u = url.searchParams.get('u');
  if (!isEthMediaUrl(u)) return fail(req, res, 400, 'not an ETH media URL');
  const r = await fetchWithTimeout(u, { redirect: 'follow' });
  if (!r.ok) return fail(req, res, 502, `captions HTTP ${r.status}`);
  const text = (await r.text()).slice(0, 2_000_000);
  send(req, res, 200, text, 'text/vtt; charset=utf-8', { 'cache-control': 'private, max-age=86400' });
});

route('POST', /^\/api\/refresh$/, async (req, res, _m, url) => {
  const n = catalog.forceRefresh(url.searchParams.get('box') || undefined);
  send(req, res, 200, { ok: true, refreshing: n });
});

/** Everything the playground notebook needs to train on your real data. */
route('GET', /^\/api\/export$/, (req, res) => {
  const user = userOf(req);
  const pool = [...catalog.pool().values()].map((e) => ({
    ...e.item,
    origins: [...e.origins],
    moods: catalog.moodsFor(e.item, e, user).moods,
  }));
  send(
    req,
    res,
    200,
    {
      exportedAt: new Date().toISOString(),
      features: FEATURES,
      prior: W0,
      model: db.prepare('SELECT weights, updates FROM model WHERE user = ?').get(user) || null,
      likes: catalog.likesFor(user),
      events: db.prepare('SELECT id, key, type, at, impression, item FROM events WHERE user = ? ORDER BY at').all(user).map((e) => ({ ...e, item: json(e.item) })),
      impressions: db.prepare('SELECT id, at, request, shown, picked FROM impressions WHERE user = ? ORDER BY at').all(user).map((i) => ({ ...i, request: json(i.request), shown: json(i.shown) })),
      progress: db.prepare('SELECT key, t, d, done, at FROM progress WHERE user = ?').all(user),
      pool,
    },
    undefined,
    { 'content-disposition': 'attachment; filename="tube-export.json"' },
  );
});

// ---------- server ----------

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://local');
  try {
    if (url.pathname.startsWith('/api/') || url.pathname === '/healthz') {
      if (!['GET', 'HEAD'].includes(req.method) && !sameOrigin(req)) return fail(req, res, 403, 'cross-origin request refused');
      for (const r of routes) {
        if (r.method !== req.method && !(r.method === 'GET' && req.method === 'HEAD')) continue;
        const m = r.pattern.exec(url.pathname);
        if (m) return await r.handler(req, res, m, url);
      }
      return fail(req, res, 404, 'no such endpoint');
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return fail(req, res, 405, 'method not allowed');
    return await serveStatic(req, res, url.pathname);
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500) warn(`${req.method} ${url.pathname}: ${e.stack || e.message}`);
    if (!res.headersSent) fail(req, res, status, e.message);
  }
});

server.listen(PORT, HOST, () => log(`tube listening on http://${HOST}:${PORT} (config ${CONFIG}, data ${DATA})`));

catalog.tick();
const ticker = setInterval(() => catalog.tick(), 30e3);

if (process.env.TUBE_YTDLP_AUTOUPDATE === '1') {
  useWritableYtDlp(DATA);
  selfUpdate();
  setInterval(selfUpdate, 864e5).unref();
}

function shutdown(sig) {
  log(`${sig}: shutting down`);
  clearInterval(ticker);
  server.close(() => {
    db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
