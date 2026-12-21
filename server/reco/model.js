// The personal model. Three learned parts, all rebuilt from the events table on demand:
//   1. a text profile (Rocchio): "what you like", as a TF-IDF vector
//   2. per-channel Beta(α, β) affinities, sampled with Thompson sampling (built-in exploration)
//   3. ranking weights over a few features, trained with online logistic regression
// See docs/ALGORITHM.md for a full walkthrough.
import { json } from '../db.js';
import { addScaled, buildIdf, dot, normalize, tfidf, videoTerms } from './text.js';

export const FEATURES = ['bias', 'relevance', 'channel', 'mood', 'freshness', 'novelty', 'queue', 'resume'];

// Starting weights (the "prior"). Learning moves away from these only as far as your feedback justifies.
export const W0 = [0, 2.0, 1.5, 1.0, 0.3, 0.0, 1.5, 0.5];
const QUEUE = FEATURES.indexOf('queue');
const QUEUE_MIN = 1.0; // Watch-later always gets a real boost, whatever the learner thinks.

// How much each signal moves the profile (text) and the channel's Beta counts.
export const SIGNALS = {
  seed: { profile: 1.0, pos: 1.0 }, // a video in your likes list
  like: { profile: 1.0, pos: 1.0 },
  complete: { profile: 0.6, pos: 0.6 },
  pick: { profile: 0.3, pos: 0.3 },
  pass: { profile: -0.1, neg: 0.1 },
  abandon: { profile: -0.4, neg: 0.4 },
  dislike: { profile: -1.0, neg: 1.0 },
};
const CHANNEL_SEED = 3; // a liked channel counts as 3 positive observations
const HALF_LIFE_DAYS = 120;

const decay = (at, now) => Math.pow(0.5, (now - at) / (HALF_LIFE_DAYS * 864e5));

// ---------- Beta sampling (Thompson sampling) ----------

function randn() {
  // Box–Muller
  let u = 0;
  while (u === 0) u = Math.random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * Math.random());
}

/** Gamma(k, 1) via Marsaglia–Tsang. */
function gamma(k) {
  if (k < 1) return gamma(k + 1) * Math.pow(Math.random(), 1 / k);
  const d = k - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (;;) {
    let x, v;
    do {
      x = randn();
      v = 1 + c * x;
    } while (v <= 0);
    v = v * v * v;
    const u = Math.random();
    if (u < 1 - 0.0331 * x ** 4) return d * v;
    if (Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
}

export function sampleBeta(a, b) {
  const x = gamma(a);
  return x / (x + gamma(b));
}

// ---------- state ----------

/**
 * Build everything the ranker needs from the database + the current candidate pool.
 * Cheap enough to do per request at personal scale (hundreds of events, a few thousand videos).
 */
/**
 * @param likes  resolved likes list from the catalog: [{ kind: 'channel'|'video', title, channelKey, item }]
 */
export function buildState(db, user, pool, likes = []) {
  const now = Date.now();
  const events = db.prepare('SELECT key, type, at, item FROM events WHERE user = ? ORDER BY at').all(user);
  const likedChannels = likes.filter((l) => l.kind === 'channel' && l.channelKey);
  const likedVideos = likes.filter((l) => l.kind === 'video' && l.item).map((l) => l.item);

  // History documents: every video we have a signal for.
  const history = [];
  for (const e of events) {
    const item = json(e.item);
    if (item && SIGNALS[e.type]) history.push({ item, signal: SIGNALS[e.type], w: decay(e.at, now), type: e.type });
  }
  for (const item of likedVideos) history.push({ item, signal: SIGNALS.seed, w: 1, type: 'seed' });

  // IDF over everything we know about (candidates + history) so rare words weigh more.
  const poolItems = [...pool.values()].map((p) => p.item);
  const idf = buildIdf([...poolItems, ...history.map((h) => h.item)].map(videoTerms));
  const vecCache = new Map();
  const vec = (item) => {
    let v = vecCache.get(item.key);
    if (!v) vecCache.set(item.key, (v = tfidf(videoTerms(item), idf)));
    return v;
  };

  // 1) Rocchio profile: weighted sum of liked minus disliked document vectors.
  const profile = new Map();
  for (const h of history) addScaled(profile, vec(h.item), h.signal.profile * h.w);
  // A liked channel contributes the average of its videos we know about (from its feed).
  for (const ch of likedChannels) {
    const key = ch.channelKey;
    const vids = poolItems.filter((it) => key && it.channelKey === key).slice(0, 30);
    for (const it of vids) addScaled(profile, vec(it), 1 / vids.length);
  }
  normalize(profile);

  // 2) Channel Beta counts. Prior Beta(1,1) = "no idea" (uniform).
  const channels = new Map();
  const ch = (key, title) => {
    let c = channels.get(key);
    if (!c) channels.set(key, (c = { a: 1, b: 1, title, pos: 0, neg: 0 }));
    if (title && !c.title) c.title = title;
    return c;
  };
  for (const h of history) {
    if (!h.item.channelKey) continue;
    const c = ch(h.item.channelKey, h.item.channel);
    if (h.signal.pos) {
      c.a += h.signal.pos * h.w;
      c.pos++;
    }
    if (h.signal.neg) {
      c.b += h.signal.neg * h.w;
      c.neg++;
    }
  }
  for (const l of likedChannels) {
    ch(l.channelKey, l.title).a += CHANNEL_SEED;
  }

  const blocked = new Set(db.prepare('SELECT channel_key FROM blocked_channels WHERE user = ?').all(user).map((r) => r.channel_key));
  const row = db.prepare('SELECT weights, updates FROM model WHERE user = ?').get(user);
  const weights = row ? fixWeights(json(row.weights, W0)) : [...W0];

  return {
    now,
    idf,
    vec,
    profile,
    channels,
    known: new Set(channels.keys()),
    blocked,
    weights,
    updates: row?.updates || 0,
    disliked: new Set(events.filter((e) => e.type === 'dislike').map((e) => e.key)),
    seeds: new Set(likedVideos.map((i) => i.key)),
    historyCount: history.length,
  };
}

function fixWeights(w) {
  const out = W0.map((d, i) => (Number.isFinite(w?.[i]) ? w[i] : d));
  out[QUEUE] = Math.max(out[QUEUE], QUEUE_MIN);
  return out;
}

// ---------- features + score ----------

/** Thompson sample per channel, once per request so every video of a channel shares the draw. */
export function channelSampler(state) {
  const draws = new Map();
  return (key) => {
    if (!key) return 0.5;
    let d = draws.get(key);
    if (d == null) {
      const c = state.channels.get(key) || { a: 1, b: 1 };
      draws.set(key, (d = sampleBeta(c.a, c.b)));
    }
    return d;
  };
}

/**
 * Feature vector for one candidate.
 * @param ctx { moodMatch, inQueue, progress, sample }
 */
export function features(item, state, ctx) {
  const relevance = state.profile.size ? dot(state.profile, state.vec(item)) : 0;
  const theta = ctx.sample(item.channelKey);
  const ageDays = item.date ? (state.now - Date.parse(item.date)) / 864e5 : NaN;
  const freshness = Number.isFinite(ageDays) ? Math.exp(-Math.max(0, ageDays) / 90) : 0.3;
  const novelty = item.channelKey && !state.known.has(item.channelKey) ? 1 : 0;
  const p = ctx.progress;
  const resume = p && !p.done && p.t > 60 ? 1 : 0;
  return [1, relevance, theta - 0.5, ctx.moodMatch, freshness, novelty, ctx.inQueue ? 1 : 0, resume];
}

export const score = (w, x) => w.reduce((s, wi, i) => s + wi * x[i], 0);
const sigmoid = (z) => 1 / (1 + Math.exp(-z));

// ---------- learning ----------

const LR = 0.1; // learning rate η
const L2 = 0.02; // pull back towards W0 (regularisation λ)

/**
 * One step of online logistic regression with an L2 penalty towards the prior W0:
 *   p = σ(w·x);  w ← w + η·s·[(y − p)·x − λ·(w − W0)]
 * y = 1 for "good" (picked / liked / finished), 0 for "bad"; s = how much we trust this label.
 */
export function sgdStep(w, x, y, s = 1) {
  const p = sigmoid(score(w, x));
  const next = w.map((wi, i) => {
    const v = wi + LR * s * ((y - p) * x[i] - L2 * (wi - W0[i]));
    return Math.max(-5, Math.min(5, v));
  });
  return fixWeights(next);
}

export function trainOn(db, user, examples) {
  if (!examples.length) return;
  const row = db.prepare('SELECT weights, updates FROM model WHERE user = ?').get(user);
  let w = row ? fixWeights(json(row.weights, W0)) : [...W0];
  for (const { x, y, s } of examples) w = sgdStep(w, x, y, s);
  db.prepare(
    `INSERT INTO model (user, weights, updates, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(user) DO UPDATE SET weights = excluded.weights, updates = model.updates + ?, updated_at = excluded.updated_at`,
  ).run(user, JSON.stringify(w), examples.length, Date.now(), examples.length);
}

export function resetWeights(db, user) {
  db.prepare('DELETE FROM model WHERE user = ?').run(user);
}
