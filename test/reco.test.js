import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.js';
import { tokenize, buildIdf, tfidf, dot, videoTerms, cleanDescription } from '../server/reco/text.js';
import { tagMoods } from '../server/reco/moods.js';
import { sampleBeta, sgdStep, W0, FEATURES, buildState } from '../server/reco/model.js';
import { suggest, recordEvent } from '../server/reco/suggest.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

test('tokenizer: lowercase, accents, stopwords (also after accent stripping)', () => {
  assert.deepEqual(tokenize('Für Anfänger: Python & C++ in 10 Minuten!'), ['anfanger', 'python', 'c++', 'minuten']);
});

test('description cleaning drops ads and lines repeating the sponsor', () => {
  const d = "[Werbung] Hier geht's zu unserem Partner Higgsfield:\nhttps://x.ai\nMit Higgsfield AI könnt ihr Bilder erzeugen.\nHeute bauen wir einen Compiler.";
  assert.equal(cleanDescription(d), 'Heute bauen wir einen Compiler.');
});

test('tf-idf cosine: similar titles score higher than unrelated ones', () => {
  const a = { title: 'Writing a compiler in Rust' };
  const b = { title: 'Rust compiler internals explained' };
  const c = { title: 'Funny cat compilation' };
  const idf = buildIdf([a, b, c].map(videoTerms));
  const [va, vb, vc] = [a, b, c].map((x) => tfidf(videoTerms(x), idf));
  assert.ok(Math.abs(dot(va, va) - 1) < 1e-9, 'vectors are unit length');
  assert.ok(dot(va, vb) > dot(va, vc));
});

test('mood rules', () => {
  assert.ok(tagMoods({ title: 'The rise and fall of modern architecture | a video essay', duration: 1800 }).moods.essay > 0.8);
  assert.ok(tagMoods({ title: 'Python tutorial: decorators from scratch' }).moods.technical > 0.6);
  assert.ok(tagMoods({ title: 'Try not to laugh: cursed memes', duration: 300 }).moods.silly > 0.8);
  assert.ok(tagMoods({ title: 'Vorlesung 3', provider: 'eth' }).moods.learn > 0.8);
  assert.deepEqual(tagMoods({ title: 'Untitled' }).moods, {});
  assert.deepEqual(tagMoods({ title: 'x' }, { override: ['silly'] }).moods, { silly: 1 });
  assert.ok(tagMoods({ title: 'Some upload' }, { defaults: ['technical'] }).moods.technical > 0.7);
});

test('Beta sampling has the right mean', () => {
  let s = 0;
  const n = 20000;
  for (let i = 0; i < n; i++) s += sampleBeta(8, 2);
  assert.ok(Math.abs(s / n - 0.8) < 0.01, `mean ${s / n}`);
  for (let i = 0; i < 1000; i++) {
    const x = sampleBeta(0.5, 0.5);
    assert.ok(x >= 0 && x <= 1);
  }
});

test('logistic SGD moves weights towards what predicts picks', () => {
  const rel = FEATURES.indexOf('relevance');
  const fresh = FEATURES.indexOf('freshness');
  let w = [...W0];
  // The user always picks the fresh item and never the stale one, regardless of relevance.
  for (let i = 0; i < 300; i++) {
    w = sgdStep(w, [1, 0.2, 0, 1, 1, 0, 0, 0], 1);
    w = sgdStep(w, [1, 0.2, 0, 1, 0, 0, 0, 0], 0);
  }
  assert.ok(w[fresh] > W0[fresh] + 0.5, `freshness weight grew: ${w[fresh]}`);
  assert.ok(Math.abs(w[rel] - W0[rel]) < 0.5, 'unrelated weight stays near the prior');
  assert.ok(w[FEATURES.indexOf('queue')] >= 1, 'watch-later boost never drops below its floor');
});

// ---------- end-to-end selection on a fake catalog ----------

function fixture() {
  const db = openDb(mkdtempSync(path.join(tmpdir(), 'tube-test-')));
  const mk = (id, title, channel, duration, extra = {}) => ({
    key: `yt:${id}`, provider: 'youtube', id, title, channel, channelKey: `yt:ch:${channel}`, duration, date: '2026-12-01', ...extra,
  });
  const items = [
    mk('a1', 'Rust compiler tutorial part 1', 'alice', 1200),
    mk('a2', 'Rust compiler tutorial part 2', 'alice', 1300),
    mk('b1', 'Linux kernel scheduling explained', 'bob', 1500),
    mk('c1', 'Python tutorial for data science', 'carol', 1400),
    mk('d1', 'Writing an OS kernel in Rust', 'dave', 1600),
    mk('q1', 'Some programming tutorial from my queue', 'erin', 1100),
    mk('l1', 'A very long programming lecture', 'frank', 9000),
    mk('s1', 'Cursed memes compilation', 'gus', 600),
  ];
  const pool = new Map(items.map((it) => [it.key, { item: it, origins: new Set([it.id === 'q1' ? 'queue' : 'box']), moodDefaults: [] }]));
  const likes = [{ kind: 'video', item: mk('seed', 'Rust compiler deep dive', 'alice', 2000), title: 'seed' }];
  const catalog = {
    poolFor: () => pool,
    pool: () => pool,
    likesFor: () => likes,
    progressMap: () => new Map(),
    moodsFor: (item) => tagMoods(item),
    lookup: (k) => pool.get(k)?.item,
  };
  return { db, catalog, items };
}

test('suggest: filters by mood + length, boosts the queue, reserves an explore slot', () => {
  const { db, catalog } = fixture();
  const r = suggest(db, catalog, 'u', { moods: ['technical'], lengths: ['medium'], exclude: [] });
  const keys = r.cards.map((c) => c.item.key);
  assert.equal(r.cards.length, 3);
  assert.ok(!keys.includes('yt:l1'), 'too long');
  assert.ok(!keys.includes('yt:s1'), 'wrong mood');
  assert.ok(keys.includes('yt:q1'), 'watch-later item is prioritised');
  const explore = r.cards.find((c) => c.slot === 'explore');
  assert.ok(explore && explore.features.novelty === 1, 'one card is from a channel never seen');
  assert.ok(new Set(r.cards.map((c) => c.item.channelKey)).size === 3, 'three different channels');
  assert.ok(db.prepare('SELECT COUNT(*) n FROM impressions').get().n === 1);
});

test('feedback: pick trains the model; block removes the channel', () => {
  const { db, catalog } = fixture();
  const r = suggest(db, catalog, 'u', { moods: ['technical'], lengths: ['medium'], exclude: [] });
  const picked = r.cards[0].item;
  recordEvent(db, 'u', { type: 'pick', key: picked.key, impression: r.impression }, catalog.lookup);
  const m = db.prepare('SELECT updates FROM model WHERE user = ?').get('u');
  assert.equal(m.updates, 3, 'one positive + two negative examples');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM events WHERE type = 'pass'").get().n, 2);

  recordEvent(db, 'u', { type: 'block', key: 'yt:b1', channelKey: 'yt:ch:bob' }, catalog.lookup);
  for (let i = 0; i < 5; i++) {
    const again = suggest(db, catalog, 'u', { moods: ['technical'], lengths: [], exclude: [] });
    assert.ok(!again.cards.some((c) => c.item.channelKey === 'yt:ch:bob'));
  }
});

test('profile learns from likes: liked words become relevant', () => {
  const { db, catalog } = fixture();
  const state = buildState(db, 'u', catalog.pool(), catalog.likesFor());
  const rust = state.vec(catalog.pool().get('yt:d1').item);
  const python = state.vec(catalog.pool().get('yt:c1').item);
  assert.ok(dot(state.profile, rust) > dot(state.profile, python));
});
