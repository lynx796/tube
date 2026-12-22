// One-time move of data from before session tokens into a token's library.
//
//   node server/claim.js <token>                   move progress, likes, ratings, weights of the old
//                                                  "default" user into this token
//   node server/claim.js <token> --import-config   also copy categories, likes and the watch-later
//                                                  queue still listed in config.yml
//   node server/claim.js <token> --from <name>     move another old user (e.g. an auth-proxy user)
//   node server/claim.js new [...]                 generate a new token for this (printed once)
//
// In Docker: docker compose exec tube node server/claim.js new --import-config
// The token can be one you generated on the page, or "new".
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { isToken, newToken, userIdFor } from './auth.js';
import { normalize } from './config.js';
import { openDb } from './db.js';
import { LIMITS, validateBox } from './library.js';
import { isSingleVideoUrl } from './sources/index.js';
import { createUser, moveUserData, setSettings } from './users.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const arg = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--from');
const token = arg === 'new' ? newToken() : arg;
const from = args.includes('--from') ? args[args.indexOf('--from') + 1] : 'default';
const importConfig = args.includes('--import-config');

if (!isToken(token)) {
  console.error('usage: node server/claim.js <token|new> [--import-config] [--from <old user>]\n(a token looks like tube_ followed by 32 characters)');
  process.exit(1);
}

const db = openDb(path.resolve(process.env.TUBE_DATA || path.join(ROOT, 'data')));
const user = userIdFor(token);
createUser(db, user);

const moved = moveUserData(db, from, user);
console.log(`moved from "${from}":`, Object.entries(moved).filter(([, n]) => n).map(([t, n]) => `${n} ${t}`).join(', ') || 'nothing');

if (importConfig) {
  const file = path.resolve(process.env.TUBE_CONFIG || path.join(ROOT, 'config/config.yml'));
  const { legacy } = normalize(YAML.parse(readFileSync(file, 'utf8')));
  const now = Date.now();
  let cats = 0;
  let boxes = 0;
  const { p: firstPos } = db.prepare('SELECT COALESCE(MAX(position), -1) + 1 p FROM categories WHERE user = ?').get(user);
  for (const [ci, cat] of legacy.categories.entries()) {
    const name = String(cat?.name || `Category ${ci + 1}`).slice(0, 80);
    const { lastInsertRowid: catId } = db
      .prepare('INSERT INTO categories (user, name, description, position, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(user, name, cat?.description ? String(cat.description).slice(0, 300) : null, firstPos + ci, now);
    cats++;
    for (const [bi, raw] of (Array.isArray(cat?.boxes) ? cat.boxes : []).entries()) {
      if (boxes >= LIMITS.boxes) break;
      const { spec, problems } = validateBox(raw, { where: `${name}, box ${bi + 1}` });
      for (const p of problems) console.warn(`  skipped/adjusted: ${p}`);
      if (!spec) continue;
      db.prepare('INSERT INTO boxes (user, category_id, position, spec, created_at) VALUES (?, ?, ?, ?, ?)').run(user, catId, bi, JSON.stringify(spec), now);
      boxes++;
    }
  }
  let likes = 0;
  for (const l of legacy.likes) {
    const r = db
      .prepare('INSERT OR IGNORE INTO likes (user, kind, url, title, moods, note, added_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(user, isSingleVideoUrl(l.url) ? 'video' : 'channel', l.url, null, JSON.stringify(l.moods || []), l.note || null, now);
    likes += Number(r.changes);
  }
  if (legacy.queue) setSettings(db, user, { queue: legacy.queue });
  console.log(`imported from ${file}: ${cats} categories, ${boxes} boxes, ${likes} likes${legacy.queue ? ', the watch-later queue' : ''}`);
  console.log('You can now delete categories / suggestions.likes / suggestions.queue from config.yml.');
}
db.close();
if (arg === 'new') console.log(`\nYour new token (shown only now, keep it safe):\n\n  ${token}\n`);
console.log('Done. Sign in on the page with this token (the server picks up the change within 30 s).');
