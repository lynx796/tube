import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { openDb, json } from './db.js';
import { Catalog, isSingleVideoUrl, providerOf } from './catalog.js';
import { clearCookie, codeMatches, isToken, newToken, setCookie, tokenFrom, userIdFor } from './auth.js';
import { rateLimiter } from './ratelimit.js';
import * as lib from './library.js';
import { createUser, deleteUser, getSettings, setSettings, touchUser, userExists } from './users.js';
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
// Users identified that way need no token.
const USER_HEADER = (process.env.TUBE_USER_HEADER || '').toLowerCase();
// Creating a token needs this code. Without it, signup is closed unless TUBE_OPEN_SIGNUP=1.
const SIGNUP_CODE = process.env.TUBE_SIGNUP_CODE || '';
const OPEN_SIGNUP = process.env.TUBE_OPEN_SIGNUP === '1';
const SIGNUP_MODE = SIGNUP_CODE ? 'code' : OPEN_SIGNUP ? 'open' : 'closed';

const db = openDb(DATA);
const getConfig = loadConfig(CONFIG, () => {
  catalog.resetExplore();
  catalog.changed();
});
const catalog = new Catalog(db, getConfig);
const allow = rateLimiter();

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
  // API answers are personal (and the session answer holds the token): never cache them.
  if (req.url.startsWith('/api/') && !headers['cache-control']) headers['cache-control'] = 'no-store';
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

/** The user id for this request: from the auth proxy's header, or from the session token cookie. */
function identify(req) {
  if (USER_HEADER) {
    const name = String(req.headers[USER_HEADER] || '').trim().slice(0, 120);
    if (name) {
      const id = `h:${name}`;
      createUser(db, id);
      return { id, mode: 'header' };
    }
  }
  const token = tokenFrom(req);
  if (!token) return null;
  const id = userIdFor(token);
  return userExists(db, id) ? { id, mode: 'token', token } : null;
}

const clientIp = (req) => String(req.headers['x-real-ip'] || req.socket.remoteAddress || '?');

/** Throws 429 when a limit is hit. */
function limit(key, max, windowMs, what) {
  if (!allow(key, max, windowMs)) throw Object.assign(new Error(`too many ${what}, try again later`), { status: 429 });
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
/** Handlers get (req, res, match, url, user). Routes need a signed-in user unless { open: true }. */
const route = (method, pattern, handler, opts = {}) => routes.push({ method, pattern, handler, ...opts });

route('GET', /^\/healthz$/, (req, res) => send(req, res, 200, { ok: true }), { open: true });

// ---------- session ----------

route('GET', /^\/api\/session$/, (req, res) => {
  const who = identify(req);
  if (who) {
    touchUser(db, who.id);
    return send(req, res, 200, { signedIn: true, mode: who.mode, token: who.token, settings: getSettings(db, who.id) });
  }
  // A token cookie for an account that no longer exists: forget it.
  const extra = tokenFrom(req) ? { 'set-cookie': clearCookie(req) } : {};
  send(req, res, 200, { signedIn: false, signup: SIGNUP_MODE }, undefined, extra);
}, { open: true });

route('POST', /^\/api\/session\/new$/, async (req, res) => {
  const b = await body(req);
  if (SIGNUP_MODE === 'closed') return fail(req, res, 403, 'Creating new tokens is switched off on this server.');
  limit(`signup:${clientIp(req)}`, 5, 3600e3, 'new tokens from your address');
  limit('signup:all', 200, 864e5, 'new tokens today');
  if (SIGNUP_MODE === 'code' && !codeMatches(String(b.code || '').trim(), SIGNUP_CODE)) return fail(req, res, 403, 'That signup code is not right.');
  const token = newToken();
  createUser(db, userIdFor(token));
  send(req, res, 200, { ok: true, token }, undefined, { 'set-cookie': setCookie(req, token) });
}, { open: true });

route('POST', /^\/api\/session$/, async (req, res) => {
  const b = await body(req);
  const token = String(b.token || '').trim();
  limit(`login:${clientIp(req)}`, 30, 3600e3, 'sign-in attempts');
  if (!isToken(token) || !userExists(db, userIdFor(token))) return fail(req, res, 401, 'No library belongs to that token.');
  touchUser(db, userIdFor(token));
  catalog.changed(); // the user may have been inactive: bring their sources back into rotation
  send(req, res, 200, { ok: true }, undefined, { 'set-cookie': setCookie(req, token) });
}, { open: true });

route('DELETE', /^\/api\/session$/, (req, res) => send(req, res, 200, { ok: true }, undefined, { 'set-cookie': clearCookie(req) }), { open: true });

route('DELETE', /^\/api\/account$/, (req, res, _m, _u, user) => {
  deleteUser(db, user);
  catalog.changed();
  send(req, res, 200, { ok: true }, undefined, { 'set-cookie': clearCookie(req) });
});

route('GET', /^\/api\/settings$/, (req, res, _m, _u, user) => send(req, res, 200, getSettings(db, user)));

route('PUT', /^\/api\/settings$/, async (req, res, _m, _u, user) => {
  const b = await body(req);
  const patch = {};
  if (b.queue !== undefined) {
    const q = String(b.queue || '').trim();
    if (q) {
      try {
        new URL(q);
      } catch {
        return fail(req, res, 400, 'the watch-later link is not a URL');
      }
      if (!providerOf(q) || isSingleVideoUrl(q)) return fail(req, res, 400, 'the watch-later link must be a YouTube or PeerTube playlist');
      limit(`add:${user}`, 60, 3600e3, 'new sources');
    }
    patch.queue = q || null;
  }
  if (b.thumbnails !== undefined) patch.thumbnails = b.thumbnails;
  const settings = setSettings(db, user, patch);
  if (patch.queue !== undefined) catalog.changed();
  send(req, res, 200, settings);
});

// ---------- library ----------

route('GET', /^\/api\/library$/, (req, res, _m, _u, user) => send(req, res, 200, catalog.library(user)));

route('POST', /^\/api\/categories$/, async (req, res, _m, _u, user) => {
  const id = lib.createCategory(db, user, await body(req));
  catalog.changed();
  send(req, res, 200, { ok: true, id });
});

route('PATCH', /^\/api\/categories\/(\d+)$/, async (req, res, [, id], _u, user) => {
  lib.updateCategory(db, user, id, await body(req));
  catalog.changed();
  send(req, res, 200, { ok: true });
});

route('DELETE', /^\/api\/categories\/(\d+)$/, (req, res, [, id], _u, user) => {
  lib.deleteCategory(db, user, id);
  catalog.changed();
  send(req, res, 200, { ok: true });
});

route('PUT', /^\/api\/categories\/order$/, async (req, res, _m, _u, user) => {
  const b = await body(req);
  lib.reorderCategories(db, user, Array.isArray(b.ids) ? b.ids : []);
  catalog.changed();
  send(req, res, 200, { ok: true });
});

route('POST', /^\/api\/categories\/(\d+)\/boxes$/, async (req, res, [, cat], _u, user) => {
  const b = await body(req);
  limit(`add:${user}`, 60, 3600e3, 'new sources');
  const id = lib.createBox(db, user, cat, b);
  catalog.changed();
  send(req, res, 200, { ok: true, id });
});

route('PUT', /^\/api\/categories\/(\d+)\/boxes\/order$/, async (req, res, [, cat], _u, user) => {
  const b = await body(req);
  lib.reorderBoxes(db, user, cat, Array.isArray(b.ids) ? b.ids : []);
  catalog.changed();
  send(req, res, 200, { ok: true });
});

route('PUT', /^\/api\/boxes\/(\d+)$/, async (req, res, [, id], _u, user) => {
  const b = await body(req);
  limit(`edit:${user}`, 200, 3600e3, 'edits');
  lib.updateBox(db, user, id, b);
  catalog.changed();
  send(req, res, 200, { ok: true });
});

route('DELETE', /^\/api\/boxes\/(\d+)$/, (req, res, [, id], _u, user) => {
  lib.deleteBox(db, user, id);
  catalog.changed();
  send(req, res, 200, { ok: true });
});

// ---------- progress ----------

route('GET', /^\/api\/progress$/, (req, res, _m, _u, user) => {
  send(req, res, 200, Object.fromEntries(catalog.progressMap(user)));
});

route('PUT', /^\/api\/progress\/(.+)$/, async (req, res, [, rawKey], _u, user) => {
  const key = decodeURIComponent(rawKey);
  if (key.length > 300) return fail(req, res, 400, 'key too long');
  limit(`progress:${user}`, 3000, 3600e3, 'progress updates');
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
    recordEvent(db, user, { type: 'complete', key, impression: b.impression || null }, (k) => catalog.lookup(k, user));
  }
  send(req, res, 200, { ok: true, done });
});

// ---------- suggestions + feedback ----------

route('POST', /^\/api\/suggest$/, async (req, res, _m, _u, user) => {
  const b = await body(req);
  limit(`suggest:${user}`, 600, 3600e3, 'suggestion requests');
  const moods = (b.moods || []).filter((m) => MOODS.includes(m) || m === 'new');
  const lengths = (b.lengths || []).filter((l) => LENGTHS[l]);
  if (!moods.length) return fail(req, res, 400, 'pick at least one mood');
  send(req, res, 200, suggest(db, catalog, user, { moods, lengths, exclude: (b.exclude || []).slice(0, 200) }));
});

const EVENT_TYPES = new Set(['pick', 'reroll', 'like', 'dislike', 'abandon', 'block']);
route('POST', /^\/api\/events$/, async (req, res, _m, _u, user) => {
  const b = await body(req);
  limit(`events:${user}`, 2000, 3600e3, 'events');
  if (!EVENT_TYPES.has(b.type)) return fail(req, res, 400, 'unknown event type');
  if (b.type !== 'reroll' && !b.key && !b.channelKey) return fail(req, res, 400, 'key required');
  const lookup = (k) => catalog.lookup(k, user);
  const item = b.key ? lookup(b.key) : null;
  recordEvent(
    db,
    user,
    {
      type: b.type,
      key: b.key,
      impression: Number(b.impression) || null,
      channelKey: b.channelKey || item?.channelKey,
      channelTitle: b.channelTitle || item?.channel,
    },
    lookup,
  );
  send(req, res, 200, { ok: true });
});

route('GET', /^\/api\/likes$/, (req, res, _m, _u, user) => send(req, res, 200, catalog.likesFor(user)));

route('POST', /^\/api\/likes$/, async (req, res, _m, _u, user) => {
  const b = await body(req);
  const url = String(b.url || '').trim();
  try {
    new URL(url);
  } catch {
    return fail(req, res, 400, 'not a URL');
  }
  if (!providerOf(url)) return fail(req, res, 400, 'only YouTube, PeerTube and video.ethz.ch URLs are supported');
  limit(`add:${user}`, 60, 3600e3, 'new sources');
  const { n } = db.prepare('SELECT COUNT(*) n FROM likes WHERE user = ?').get(user);
  if (n >= lib.LIMITS.likes) return fail(req, res, 400, `at most ${lib.LIMITS.likes} likes`);
  const moods = (b.moods || []).filter((m) => MOODS.includes(m));
  const kind = isSingleVideoUrl(url) ? 'video' : 'channel';
  db.prepare(
    `INSERT INTO likes (user, kind, url, title, moods, note, added_at) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user, url) DO UPDATE SET moods = excluded.moods, note = excluded.note, title = COALESCE(excluded.title, likes.title)`,
  ).run(user, kind, url, b.title ? String(b.title).slice(0, 200) : null, JSON.stringify(moods), b.note ? String(b.note).slice(0, 500) : null, Date.now());
  catalog.changed(); // resolves the new source in the background
  send(req, res, 200, { ok: true, kind });
});

route('DELETE', /^\/api\/likes\/(\d+)$/, (req, res, [, id], _u, user) => {
  db.prepare('DELETE FROM likes WHERE id = ? AND user = ?').run(Number(id), user);
  catalog.changed();
  send(req, res, 200, { ok: true });
});

route('GET', /^\/api\/blocked$/, (req, res, _m, _u, user) =>
  send(req, res, 200, db.prepare('SELECT channel_key AS channelKey, title, at FROM blocked_channels WHERE user = ? ORDER BY at DESC').all(user)),
);

route('DELETE', /^\/api\/blocked\/(.+)$/, (req, res, [, key], _u, user) => {
  db.prepare('DELETE FROM blocked_channels WHERE user = ? AND channel_key = ?').run(user, decodeURIComponent(key));
  send(req, res, 200, { ok: true });
});

route('PUT', /^\/api\/moods$/, async (req, res, _m, _u, user) => {
  const b = await body(req);
  if (!/^(video|channel):.{1,300}$/.test(b.target || '')) return fail(req, res, 400, 'target must be video:<key> or channel:<key>');
  const moods = (b.moods || []).filter((m) => MOODS.includes(m));
  catalog.setOverride(user, b.target, moods);
  send(req, res, 200, { ok: true });
});

route('GET', /^\/api\/moods\/(.+)$/, (req, res, [, key], _u, user) => {
  const k = decodeURIComponent(key);
  const entry = catalog.pool(user).get(k);
  const item = entry?.item || catalog.lookup(k, user);
  if (!item) return fail(req, res, 404, 'unknown video');
  send(req, res, 200, catalog.moodsFor(item, entry, user));
});

route('GET', /^\/api\/model$/, (req, res, _m, _u, user) => {
  const pool = catalog.pool(user);
  const state = buildState(db, user, pool, catalog.likesFor(user));
  const channels = [...state.channels.entries()]
    .map(([key, c]) => ({ key, title: c.title, mean: +(c.a / (c.a + c.b)).toFixed(3), a: +c.a.toFixed(2), b: +c.b.toFixed(2) }))
    .sort((x, y) => y.mean - x.mean);
  const counts = Object.fromEntries(db.prepare('SELECT type, COUNT(*) n FROM events WHERE user = ? GROUP BY type').all(user).map((r) => [r.type, r.n]));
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
    exploreQueries: [...new Set(catalog.exploreQueriesFor(user).map((q) => q.text))],
  });
});

route('POST', /^\/api\/model\/reset$/, (req, res, _m, _u, user) => {
  resetWeights(db, user);
  send(req, res, 200, { ok: true });
});

// ---------- media ----------

route('GET', /^\/api\/media\/(.+)$/, async (req, res, [, key], url, user) => {
  limit(`media:${user}`, 600, 3600e3, 'video requests');
  const media = await catalog.media(decodeURIComponent(key), url.searchParams.get('box') || undefined, user);
  // Captions are proxied: avoids needing CORS-enabled <video crossorigin>, which some hosts break.
  media.captions = media.captions.map((c) => ({ ...c, src: `/api/captions?u=${encodeURIComponent(c.src)}` }));
  send(req, res, 200, media, undefined, { 'cache-control': 'no-store' });
});

route('GET', /^\/api\/captions$/, async (req, res, _m, url, user) => {
  const u = url.searchParams.get('u');
  if (!isEthMediaUrl(u)) return fail(req, res, 400, 'not an ETH media URL');
  limit(`media:${user}`, 600, 3600e3, 'video requests');
  const r = await fetchWithTimeout(u, { redirect: 'follow' });
  if (!r.ok) return fail(req, res, 502, `captions HTTP ${r.status}`);
  const text = (await r.text()).slice(0, 2_000_000);
  send(req, res, 200, text, 'text/vtt; charset=utf-8', { 'cache-control': 'private, max-age=86400' });
});

route('POST', /^\/api\/refresh$/, async (req, res, _m, url, user) => {
  limit(`refresh:${user}`, 10, 3600e3, 'refreshes');
  const n = catalog.forceRefresh(user, url.searchParams.get('box') || undefined);
  send(req, res, 200, { ok: true, refreshing: n });
});

/** Everything the playground notebook needs to train on your real data. */
route('GET', /^\/api\/export$/, (req, res, _m, _u, user) => {
  const pool = [...catalog.pool(user).values()].map((e) => ({
    ...e.item,
    origins: [...e.origins],
    moods: catalog.moodsFor(e.item, e, user).moods,
  }));
  const library = lib.categoriesFor(db, user).map((c) => ({ name: c.name, description: c.description, boxes: c.boxes.map(lib.publicSpec) }));
  send(
    req,
    res,
    200,
    {
      exportedAt: new Date().toISOString(),
      features: FEATURES,
      prior: W0,
      model: db.prepare('SELECT weights, updates FROM model WHERE user = ?').get(user) || null,
      settings: getSettings(db, user),
      library,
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
        if (!m) continue;
        let user = null;
        if (!r.open) {
          const who = identify(req);
          if (!who) return send(req, res, 401, { error: 'Sign in with your token first.', needToken: true });
          user = who.id;
          touchUser(db, user);
        }
        return await r.handler(req, res, m, url, user);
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
