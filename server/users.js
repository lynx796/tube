// The users table: creation, "last seen" (only active users' sources are kept fresh), settings, deletion.
import { json } from './db.js';

export const ACTIVE_DAYS = 30;
const TOUCH_EVERY = 3600e3;
const THUMBNAILS = ['show', 'muted', 'hide'];

/** Every table that holds per-user rows (column "user"). Boxes go with their categories. */
const USER_TABLES = ['boxes', 'categories', 'progress', 'events', 'impressions', 'likes', 'blocked_channels', 'mood_overrides', 'model'];

export function createUser(db, id) {
  const now = Date.now();
  db.prepare('INSERT OR IGNORE INTO users (id, created_at, last_seen, settings) VALUES (?, ?, ?, ?)').run(id, now, now, '{}');
}

export const userExists = (db, id) => !!db.prepare('SELECT 1 FROM users WHERE id = ?').get(id);

const touched = new Map();
/** Remember that this user was here (at most one write per hour). */
export function touchUser(db, id) {
  const now = Date.now();
  if (now - (touched.get(id) || 0) < TOUCH_EVERY) return;
  touched.set(id, now);
  db.prepare('UPDATE users SET last_seen = ? WHERE id = ?').run(now, id);
}

export function activeUsers(db) {
  return db
    .prepare('SELECT id, settings FROM users WHERE last_seen > ?')
    .all(Date.now() - ACTIVE_DAYS * 864e5)
    .map((r) => ({ id: r.id, settings: normSettings(json(r.settings, {})) }));
}

export function normSettings(s = {}) {
  return {
    queue: typeof s.queue === 'string' && s.queue ? s.queue : null,
    thumbnails: THUMBNAILS.includes(s.thumbnails) ? s.thumbnails : 'show',
  };
}

export function getSettings(db, id) {
  const r = db.prepare('SELECT settings FROM users WHERE id = ?').get(id);
  return normSettings(json(r?.settings, {}));
}

export function setSettings(db, id, patch) {
  const next = normSettings({ ...getSettings(db, id), ...patch });
  db.prepare('UPDATE users SET settings = ? WHERE id = ?').run(JSON.stringify(next), id);
  return next;
}

/** Remove a user and everything stored for them. */
export function deleteUser(db, id) {
  db.exec('BEGIN');
  try {
    for (const t of USER_TABLES) db.prepare(`DELETE FROM ${t} WHERE user = ?`).run(id);
    db.prepare('DELETE FROM users WHERE id = ?').run(id);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  touched.delete(id);
}

/** Move every row of one user id to another (used to claim pre-token data). Rows the target already has win. */
export function moveUserData(db, from, to) {
  const moved = {};
  db.exec('BEGIN');
  try {
    for (const t of USER_TABLES) {
      moved[t] = Number(db.prepare(`UPDATE OR IGNORE ${t} SET user = ? WHERE user = ?`).run(to, from).changes);
      db.prepare(`DELETE FROM ${t} WHERE user = ?`).run(from);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return moved;
}
