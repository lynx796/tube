// Each user's library: categories of boxes, stored in SQLite and edited on the page.
// A box is either one source (playlist, channel, course, single video) or a hand-picked list of videos.
import { MOODS } from './config.js';
import { json } from './db.js';
import { providerOf } from './sources/index.js';
import { parseYouTube, watchUrl } from './sources/youtube.js';

// Per-user limits. tube is meant to be reachable from the internet, and every source a user adds
// is fetched by the server, so these keep one account from using up the VPS.
export const LIMITS = {
  categories: 30,
  boxes: 150, // per user, over all categories
  videosPerList: 100, // hand-picked lists
  likes: 150,
  itemsPerSource: 300, // most videos fetched from one playlist / channel
  defaultItems: 200, // when the box sets no limit
};

export const httpError = (status, message) => Object.assign(new Error(message), { status });

/** One spelling per YouTube video (youtu.be/X, shorts/X, watch?v=X): one cache entry, one fetch. */
function canonical(url) {
  if (providerOf(url) !== 'youtube') return url;
  const spec = parseYouTube(url);
  return spec.kind === 'video' ? watchUrl(spec.videoId) : url;
}

const str = (v, max) => (v == null ? '' : String(v).trim().slice(0, max));

function validUrl(s) {
  try {
    const u = new URL(String(s));
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * Validate a box as sent by the page (or found in an old config.yml) into the stored spec.
 * Returns { spec, problems }; spec is null when the box is unusable.
 *   { source } | { videos: [url | { url, title }] }, title, description,
 *   order: source|oldest|newest, limit, moods: [], sequential: true|false|null, player: native|embed,
 *   auth: { user, password } (password-protected ETH courses)
 */
export function validateBox(raw, { where = 'box', previous } = {}) {
  const problems = [];
  const b = typeof raw === 'string' ? { source: raw } : raw || {};
  const sources = [];
  let custom = false;
  const checkUrl = (url) => {
    const u = String(url ?? '').trim();
    if (!validUrl(u)) problems.push(`${where}: "${str(u, 80)}" is not a link`);
    else if (!providerOf(u)) problems.push(`${where}: ${new URL(u).host} is not supported (YouTube, video.ethz.ch and PeerTube are)`);
    else return canonical(u);
    return null;
  };
  if (b.source) {
    const u = checkUrl(b.source);
    if (u) sources.push({ url: u });
  } else if (b.videos) {
    custom = true;
    const list = (Array.isArray(b.videos) ? b.videos : [b.videos]).filter((v) => v && (typeof v === 'string' ? v.trim() : v.url));
    if (list.length > LIMITS.videosPerList) problems.push(`${where}: at most ${LIMITS.videosPerList} videos in one list`);
    for (const v of list.slice(0, LIMITS.videosPerList)) {
      const u = checkUrl(typeof v === 'string' ? v : v.url);
      if (u) sources.push({ url: u, title: typeof v === 'object' && v.title ? str(v.title, 200) : undefined });
    }
  }
  if (!sources.length && !problems.length) problems.push(`${where}: needs a link, or a list of video links`);
  if (!sources.length) return { spec: null, problems };

  const title = str(b.title, 200);
  if (custom && !title) problems.push(`${where}: a hand-picked list needs a title`);
  const order = String(b.order || 'source').toLowerCase();
  if (!['source', 'oldest', 'newest', 'asc', 'desc'].includes(order)) problems.push(`${where}: order must be source, oldest or newest`);
  const limit = b.limit == null || b.limit === '' ? undefined : parseInt(b.limit, 10);
  if (limit !== undefined && !(limit >= 1 && limit <= LIMITS.itemsPerSource)) problems.push(`${where}: limit must be between 1 and ${LIMITS.itemsPerSource}`);
  const moods = [];
  for (const m of Array.isArray(b.moods) ? b.moods : b.moods ? [b.moods] : []) {
    const s = String(m).toLowerCase().trim();
    if (MOODS.includes(s)) moods.push(s);
    else problems.push(`${where}: unknown mood "${str(m, 30)}" (use ${MOODS.join(', ')})`);
  }
  // ETH course credentials: an empty password keeps the one saved before.
  let auth;
  if (b.auth && (b.auth.user || b.auth.password)) {
    const password = b.auth.password ? String(b.auth.password) : previous?.auth?.password;
    if (password) auth = { user: str(b.auth.user, 200), password: password.slice(0, 200) };
  }
  return {
    spec: {
      title: title || undefined,
      description: str(b.description, 1000) || undefined,
      sources,
      custom,
      order: order === 'oldest' || order === 'asc' ? 'asc' : order === 'newest' || order === 'desc' ? 'desc' : undefined,
      limit,
      moods: [...new Set(moods)],
      sequential: b.sequential == null || b.sequential === '' ? undefined : b.sequential === true || b.sequential === 'true',
      player: b.player === 'embed' ? 'embed' : 'native',
      auth,
    },
    problems,
  };
}

/** What the page may see of a spec: never the ETH password. */
export function publicSpec(spec) {
  const out = {
    title: spec.title || '',
    description: spec.description || '',
    order: spec.order === 'asc' ? 'oldest' : spec.order === 'desc' ? 'newest' : 'source',
    limit: spec.limit ?? null,
    moods: spec.moods || [],
    sequential: spec.sequential ?? null,
    player: spec.player || 'native',
    auth: spec.auth ? { user: spec.auth.user, hasPassword: !!spec.auth.password } : null,
  };
  if (spec.custom) out.videos = spec.sources.map((s) => s.url);
  else out.source = spec.sources[0]?.url;
  return out;
}

/** How many videos to fetch from one source of this box. */
export const fetchLimit = (spec) => Math.min(spec.limit || LIMITS.defaultItems, LIMITS.itemsPerSource);

// ---------- reading ----------

const toBox = (r) => ({ ...json(r.spec, {}), id: String(r.id), categoryId: String(r.category_id) });

/** The user's categories in order, each with its boxes in order. */
export function categoriesFor(db, user) {
  const cats = db.prepare('SELECT id, name, description FROM categories WHERE user = ? ORDER BY position, id').all(user);
  const boxes = db.prepare('SELECT id, category_id, spec FROM boxes WHERE user = ? ORDER BY position, id').all(user);
  const byCat = new Map(cats.map((c) => [c.id, []]));
  for (const b of boxes) byCat.get(b.category_id)?.push(toBox(b));
  return cats.map((c) => ({ id: String(c.id), name: c.name, description: c.description || undefined, boxes: byCat.get(c.id) }));
}

export function boxFor(db, user, id) {
  const r = db.prepare('SELECT id, category_id, spec FROM boxes WHERE id = ? AND user = ?').get(Number(id), user);
  return r ? toBox(r) : null;
}

/** Every source URL in a user's library (to decide what to keep fresh). */
export function boxSpecsFor(db, user) {
  return db.prepare('SELECT id, category_id, spec FROM boxes WHERE user = ?').all(user).map(toBox);
}

// ---------- categories ----------

function categoryRow(db, user, id) {
  const r = db.prepare('SELECT id FROM categories WHERE id = ? AND user = ?').get(Number(id), user);
  if (!r) throw httpError(404, 'no such category');
  return r;
}

function catFields(raw, { partial = false } = {}) {
  const out = {};
  if (!partial || raw.name !== undefined) {
    out.name = str(raw.name, 80);
    if (!out.name) throw httpError(400, 'a category needs a name');
  }
  if (!partial || raw.description !== undefined) out.description = str(raw.description, 300) || null;
  return out;
}

export function createCategory(db, user, raw) {
  const { n } = db.prepare('SELECT COUNT(*) n FROM categories WHERE user = ?').get(user);
  if (n >= LIMITS.categories) throw httpError(400, `at most ${LIMITS.categories} categories`);
  const f = catFields(raw);
  const { p } = db.prepare('SELECT COALESCE(MAX(position), -1) + 1 p FROM categories WHERE user = ?').get(user);
  const { lastInsertRowid } = db
    .prepare('INSERT INTO categories (user, name, description, position, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(user, f.name, f.description, p, Date.now());
  return String(lastInsertRowid);
}

export function updateCategory(db, user, id, raw) {
  categoryRow(db, user, id);
  const f = catFields(raw, { partial: true });
  if ('name' in f) db.prepare('UPDATE categories SET name = ? WHERE id = ?').run(f.name, Number(id));
  if ('description' in f) db.prepare('UPDATE categories SET description = ? WHERE id = ?').run(f.description, Number(id));
}

export function deleteCategory(db, user, id) {
  categoryRow(db, user, id);
  db.prepare('DELETE FROM categories WHERE id = ? AND user = ?').run(Number(id), user); // boxes cascade
}

/** Put the given ids first, in this order; anything not listed keeps its relative order after them. */
function reorder(db, table, where, params, ids) {
  const rows = db.prepare(`SELECT id FROM ${table} WHERE ${where} ORDER BY position, id`).all(...params).map((r) => r.id);
  const wanted = ids.map(Number).filter((id) => rows.includes(id));
  const order = [...new Set([...wanted, ...rows])];
  const set = db.prepare(`UPDATE ${table} SET position = ? WHERE id = ?`);
  order.forEach((id, i) => set.run(i, id));
}

export function reorderCategories(db, user, ids) {
  reorder(db, 'categories', 'user = ?', [user], ids);
}

// ---------- boxes ----------

function checkBox(raw, previous) {
  const { spec, problems } = validateBox(raw, { previous });
  if (!spec || problems.length) throw httpError(400, problems.join('; ') || 'invalid box');
  return spec;
}

export function createBox(db, user, categoryId, raw) {
  categoryRow(db, user, categoryId);
  const { n } = db.prepare('SELECT COUNT(*) n FROM boxes WHERE user = ?').get(user);
  if (n >= LIMITS.boxes) throw httpError(400, `at most ${LIMITS.boxes} boxes`);
  const spec = checkBox(raw);
  const { p } = db.prepare('SELECT COALESCE(MAX(position), -1) + 1 p FROM boxes WHERE category_id = ?').get(Number(categoryId));
  const { lastInsertRowid } = db
    .prepare('INSERT INTO boxes (user, category_id, position, spec, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(user, Number(categoryId), p, JSON.stringify(spec), Date.now());
  return String(lastInsertRowid);
}

/** Replace a box's settings (raw is the full form); categoryId moves it to the end of another category. */
export function updateBox(db, user, id, raw) {
  const prev = boxFor(db, user, id);
  if (!prev) throw httpError(404, 'no such box');
  const spec = checkBox(raw, prev);
  db.prepare('UPDATE boxes SET spec = ? WHERE id = ?').run(JSON.stringify(spec), Number(id));
  if (raw.categoryId != null && String(raw.categoryId) !== prev.categoryId) {
    categoryRow(db, user, raw.categoryId);
    const { p } = db.prepare('SELECT COALESCE(MAX(position), -1) + 1 p FROM boxes WHERE category_id = ?').get(Number(raw.categoryId));
    db.prepare('UPDATE boxes SET category_id = ?, position = ? WHERE id = ?').run(Number(raw.categoryId), p, Number(id));
  }
}

export function deleteBox(db, user, id) {
  const r = db.prepare('DELETE FROM boxes WHERE id = ? AND user = ?').run(Number(id), user);
  if (!r.changes) throw httpError(404, 'no such box');
}

export function reorderBoxes(db, user, categoryId, ids) {
  categoryRow(db, user, categoryId);
  reorder(db, 'boxes', 'category_id = ? AND user = ?', [Number(categoryId), user], ids);
}
