import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb } from '../server/db.js';
import { isToken, newToken, parseCookies, userIdFor, codeMatches } from '../server/auth.js';
import * as lib from '../server/library.js';
import { Catalog } from '../server/catalog.js';
import { normalize } from '../server/config.js';
import { createUser, deleteUser, getSettings, moveUserData, setSettings } from '../server/users.js';

const freshDb = () => openDb(mkdtempSync(path.join(tmpdir(), 'tube-lib-')));

test('tokens: random, recognisable, only the hash is the user id', () => {
  const a = newToken();
  const b = newToken();
  assert.ok(isToken(a) && isToken(b) && a !== b);
  assert.ok(!isToken('tube_short') && !isToken(`${a}x`) && !isToken(''));
  assert.match(userIdFor(a), /^[0-9a-f]{64}$/);
  assert.ok(!userIdFor(a).includes(a.slice(5)));
  assert.equal(parseCookies(`x=1; tube_token=${a}; y=2`).tube_token, a);
  assert.ok(codeMatches('secret', 'secret'));
  assert.ok(!codeMatches('secret ', 'secret'));
});

test('box validation: supported links only, lists need a title, limits and moods checked', () => {
  const ok = lib.validateBox({ source: 'https://video.ethz.ch/!s/x', moods: ['learn'], auth: { user: 'u', password: 'p' }, order: 'newest', limit: '20' });
  assert.deepEqual(ok.problems, []);
  assert.equal(ok.spec.order, 'desc');
  assert.equal(ok.spec.limit, 20);
  assert.equal(ok.spec.auth.password, 'p');
  assert.ok(!('password' in (lib.publicSpec(ok.spec).auth || {})), 'password never leaves the server');

  assert.match(lib.validateBox({ source: 'https://example.com/x' }).problems[0], /not supported/);
  assert.match(lib.validateBox({ source: 'nope' }).problems[0], /not a link/);
  assert.ok(lib.validateBox({ videos: ['https://youtu.be/kCc8FmEb1nY'] }).problems.some((p) => p.includes('needs a title')));
  assert.ok(lib.validateBox({ source: 'https://youtu.be/kCc8FmEb1nY', moods: ['bogus'] }).problems.some((p) => p.includes('bogus')));
  assert.ok(lib.validateBox({ source: 'https://youtu.be/kCc8FmEb1nY', limit: 5000 }).problems.length);
  const many = Array.from({ length: lib.LIMITS.videosPerList + 1 }, () => 'https://youtu.be/kCc8FmEb1nY');
  assert.ok(lib.validateBox({ title: 't', videos: many }).problems.some((p) => p.includes('at most')));

  // Editing with an empty password keeps the saved one.
  const kept = lib.validateBox({ source: 'https://video.ethz.ch/!s/x', auth: { user: 'u2', password: '' } }, { previous: ok.spec });
  assert.deepEqual(kept.spec.auth, { user: 'u2', password: 'p' });
});

test('library CRUD is per user and ordered', () => {
  const db = freshDb();
  createUser(db, 'alice');
  createUser(db, 'bob');
  const c1 = lib.createCategory(db, 'alice', { name: 'Courses' });
  const c2 = lib.createCategory(db, 'alice', { name: 'Fun', description: 'evenings' });
  const b1 = lib.createBox(db, 'alice', c1, { source: 'https://youtu.be/kCc8FmEb1nY' });
  const b2 = lib.createBox(db, 'alice', c1, { title: 'Mix', videos: ['https://youtu.be/kCc8FmEb1nY', 'https://tilvids.com/w/abc'] });
  assert.throws(() => lib.createBox(db, 'bob', c1, { source: 'https://youtu.be/kCc8FmEb1nY' }), /no such category/);
  assert.throws(() => lib.deleteBox(db, 'bob', b1), /no such box/);
  assert.throws(() => lib.createCategory(db, 'alice', { name: '  ' }), /needs a name/);

  lib.reorderBoxes(db, 'alice', c1, [b2, b1]);
  lib.reorderCategories(db, 'alice', [c2]);
  let cats = lib.categoriesFor(db, 'alice');
  assert.deepEqual(cats.map((c) => c.name), ['Fun', 'Courses']);
  assert.deepEqual(cats[1].boxes.map((b) => b.id), [b2, b1]);
  assert.deepEqual(lib.categoriesFor(db, 'bob'), []);

  lib.updateBox(db, 'alice', b1, { source: 'https://youtu.be/kCc8FmEb1nY', title: 'Renamed', categoryId: c2 });
  cats = lib.categoriesFor(db, 'alice');
  assert.equal(cats[0].boxes[0].title, 'Renamed');
  lib.updateCategory(db, 'alice', c2, { name: 'Evenings' });
  lib.deleteCategory(db, 'alice', c1);
  cats = lib.categoriesFor(db, 'alice');
  assert.deepEqual(cats.map((c) => c.name), ['Evenings']);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM boxes').get().n, 1, "deleting a category removes its boxes");
});

test('limits: categories per user', () => {
  const db = freshDb();
  createUser(db, 'u');
  for (let i = 0; i < lib.LIMITS.categories; i++) lib.createCategory(db, 'u', { name: `c${i}` });
  assert.throws(() => lib.createCategory(db, 'u', { name: 'one too many' }), /at most/);
});

test('catalog: grid, pool and queue are per user', () => {
  const db = freshDb();
  const mk = (id, title) => ({ key: `yt:${id}`, provider: 'youtube', id, title, channel: 'c', channelKey: 'yt:ch:c', duration: 900 });
  const put = (url, items) =>
    db.prepare('INSERT INTO sources (id, data, error, fetched_at, ok_at) VALUES (?, ?, NULL, ?, ?)').run(url, JSON.stringify({ title: 'List', items }), Date.now(), Date.now());
  put('https://www.youtube.com/playlist?list=PLA', [mk('aaaaaaaaaaa', 'Alice 1'), mk('aaaaaaaaaab', 'Alice 2')]);
  put('https://www.youtube.com/playlist?list=PLQ', [mk('qqqqqqqqqqq', 'Queued')]);
  const catalog = new Catalog(db, () => ({ ...normalize({}), problems: [] }));
  createUser(db, 'alice');
  createUser(db, 'bob');
  const c = lib.createCategory(db, 'alice', { name: 'Mine' });
  lib.createBox(db, 'alice', c, { source: 'https://www.youtube.com/playlist?list=PLA' });
  setSettings(db, 'bob', { queue: 'https://www.youtube.com/playlist?list=PLQ', thumbnails: 'hide' });

  const a = catalog.library('alice');
  assert.equal(a.categories[0].boxes[0].count, 2);
  assert.equal(catalog.library('bob').categories.length, 0);
  assert.deepEqual([...catalog.pool('alice').keys()].sort(), ['yt:aaaaaaaaaaa', 'yt:aaaaaaaaaab']);
  assert.deepEqual([...catalog.pool('bob').keys()], ['yt:qqqqqqqqqqq']);
  assert.ok(catalog.pool('bob').get('yt:qqqqqqqqqqq').origins.has('queue'));
  assert.equal(getSettings(db, 'bob').thumbnails, 'hide');
  // Only active users' sources are kept fresh; both are active here.
  assert.ok(catalog.wantedSources().has('https://www.youtube.com/playlist?list=PLQ'));
  db.prepare('UPDATE users SET last_seen = 0 WHERE id = ?').run('bob');
  assert.ok(!catalog.wantedSources().has('https://www.youtube.com/playlist?list=PLQ'));
});

test('deleting a user removes everything; claiming moves old data', () => {
  const db = freshDb();
  createUser(db, 'default');
  db.prepare('INSERT INTO progress (user, key, t, d, done, at) VALUES (?, ?, ?, ?, ?, ?)').run('default', 'yt:x', 10, 100, 0, 1);
  db.prepare('INSERT INTO model (user, weights, updates, updated_at) VALUES (?, ?, ?, ?)').run('default', '[]', 1, 1);
  createUser(db, 'me');
  const moved = moveUserData(db, 'default', 'me');
  assert.equal(moved.progress, 1);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM progress WHERE user = 'me'").get().n, 1);
  const cat = lib.createCategory(db, 'me', { name: 'x' });
  lib.createBox(db, 'me', cat, { source: 'https://youtu.be/kCc8FmEb1nY' });
  deleteUser(db, 'me');
  for (const t of ['users', 'categories', 'boxes', 'progress', 'model']) {
    assert.equal(db.prepare(`SELECT COUNT(*) n FROM ${t} WHERE ${t === 'users' ? 'id' : 'user'} = 'me'`).get().n, 0, t);
  }
});
