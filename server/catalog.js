// The catalog: turns config + likes into "sources", keeps them resolved and cached (SQLite),
// and exposes the box library (for the grid) and the candidate pool (for suggestions).
import { json } from './db.js';
import * as eth from './sources/eth.js';
import * as pt from './sources/peertube.js';
import * as yt from './sources/youtube.js';
import { tagMoods } from './reco/moods.js';
import { buildState } from './reco/model.js';
import { topTerms } from './reco/text.js';
import { limiter, log, warn } from './util.js';

const RETRY_MS = 30 * 60e3;
const SINGLE_TTL = 14 * 864e5; // single-video metadata barely changes
const DEFAULT_USER = 'default';

export function providerOf(url) {
  if (yt.isYouTube(url)) return 'youtube';
  if (eth.isEth(url)) return 'eth';
  if (pt.isPeerTube(url)) return 'peertube';
  return null;
}

/** Does this URL point at exactly one video? */
export function isSingleVideoUrl(url) {
  const p = providerOf(url);
  if (p === 'youtube') return yt.parseYouTube(url).kind === 'video';
  if (p === 'eth') return ['event', 'eventOc'].includes(eth.parseEth(url).type);
  if (p === 'peertube') return pt.parsePeerTube(url)?.type === 'video';
  return false;
}

/** Resolve any supported URL to { title, subtitle, description, items, hidden, single, channelKey }. */
export async function resolveUrl(url, { limit, session } = {}) {
  const p = providerOf(url);
  if (p === 'youtube') {
    const spec = yt.parseYouTube(url);
    if (spec.kind === 'video') {
      const item = await yt.resolveVideo(spec.videoId);
      return { title: item.title, subtitle: item.channel, items: [item], single: true, channelKey: item.channelKey };
    }
    const r = await yt.resolveList(spec, { limit });
    return { ...r, subtitle: r.channel, channelKey: yt.channelKeyFor(r) };
  }
  if (p === 'eth') {
    const r = await eth.resolve(url, { session });
    return { ...r, channelKey: r.items[0]?.channelKey };
  }
  if (p === 'peertube') {
    const r = await pt.resolve(url, { limit });
    return { ...r, channelKey: r.items[0]?.channelKey };
  }
  throw new Error(`unsupported URL (YouTube, video.ethz.ch and PeerTube are supported): ${url}`);
}

const merge = (a, b) => {
  // Keep a's values, fill gaps from b.
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) if (out[k] == null || (Array.isArray(out[k]) && !out[k].length)) out[k] = v;
  return out;
};

const MOOD_QUERY = { silly: 'funny', essay: 'video essay', technical: 'tutorial', learn: 'lecture' };
const COLD_START_QUERIES = ['video essay', 'programming tutorial', 'funny animation', 'lecture'];

export class Catalog {
  constructor(db, getConfig) {
    this.db = db;
    this.getConfig = getConfig;
    this.mem = new Map(); // source id -> { data, error, fetchedAt, okAt }
    this.inflight = new Set();
    this.run = limiter(3);
    this.version = 0;
    this._pool = null;
    this._poolVersion = -1;
    this.moodCache = new Map();
    this.exploreQueries = [];
    this.exploreComputedAt = 0;
    this.enrichQueue = new Set();
    this.enriching = false;

    for (const r of db.prepare('SELECT * FROM sources').all()) {
      this.mem.set(r.id, { data: json(r.data), error: r.error, fetchedAt: r.fetched_at, okAt: r.ok_at });
    }
    this.meta = new Map(db.prepare('SELECT key, data FROM video_meta').all().map((r) => [r.key, json(r.data, {})]));
  }

  get config() {
    return this.getConfig().config;
  }

  // ---------- sources ----------

  likesFor(user = DEFAULT_USER) {
    const fromConfig = this.config.suggestions.likes.map((l) => ({ ...l, origin: 'config' }));
    const fromDb = this.db
      .prepare('SELECT id, kind, url, title, moods, note, added_at FROM likes WHERE user = ? ORDER BY added_at DESC')
      .all(user)
      .map((l) => ({ ...l, moods: json(l.moods, []), origin: 'user' }));
    const seen = new Set();
    return [...fromDb, ...fromConfig]
      .filter((l) => (seen.has(l.url) ? false : seen.add(l.url)))
      .map((l) => {
        const kind = l.kind || (isSingleVideoUrl(l.url) ? 'video' : 'channel');
        const src = this.mem.get(l.url);
        const d = src?.data;
        return {
          ...l,
          kind,
          title: l.title || (kind === 'channel' ? d?.channel || d?.title : d?.title),
          channelKey: d?.channelKey || d?.items?.[0]?.channelKey,
          item: kind === 'video' ? this.enriched(d?.items?.[0]) : undefined,
          count: d?.items?.length,
          error: src?.error,
          pending: !src?.okAt,
        };
      });
  }

  allUsersLikes() {
    const users = this.db.prepare('SELECT DISTINCT user FROM likes').all().map((r) => r.user);
    return [...new Set([DEFAULT_USER, ...users])].flatMap((u) => this.likesFor(u));
  }

  /** Every source the app currently wants resolved, with its refresh policy. */
  wantedSources() {
    const c = this.config;
    const out = new Map();
    const add = (id, url, opts) => {
      if (!out.has(id)) out.set(id, { id, url, ...opts });
    };
    const ttlFor = (url) => (isSingleVideoUrl(url) ? SINGLE_TTL : c.refresh[providerOf(url)] || c.refresh.youtube);
    for (const cat of c.categories)
      for (const box of cat.boxes)
        for (const s of box.sources) add(s.url, s.url, { ttl: ttlFor(s.url), limit: box.limit });
    if (c.suggestions.enabled) {
      if (c.suggestions.queue) add(c.suggestions.queue, c.suggestions.queue, { ttl: Math.min(ttlFor(c.suggestions.queue), 2 * 36e5) });
      for (const l of this.allUsersLikes()) {
        add(l.url, l.url, { ttl: ttlFor(l.url), limit: l.kind === 'channel' ? c.suggestions.channelFeedLimit : undefined });
      }
      for (const q of this.exploreQueries) add(q.id, null, { ttl: c.refresh.explore, explore: q });
    }
    return out;
  }

  isStale(src, entry, now = Date.now()) {
    if (!entry) return true;
    if (!entry.okAt) return now - (entry.fetchedAt || 0) > RETRY_MS;
    if (entry.error) return now - entry.fetchedAt > RETRY_MS && now - entry.okAt > src.ttl;
    return now - entry.okAt > src.ttl;
  }

  /** Called periodically: refresh anything stale. */
  tick() {
    this.maybeRecomputeExplore();
    const now = Date.now();
    for (const src of this.wantedSources().values()) {
      if (this.inflight.has(src.id) || !this.isStale(src, this.mem.get(src.id), now)) continue;
      this.refresh(src);
    }
    this.enrichSoon();
  }

  refresh(src) {
    if (this.inflight.has(src.id)) return;
    this.inflight.add(src.id);
    return this.run(async () => {
      const started = Date.now();
      const prev = this.mem.get(src.id);
      try {
        const data = src.explore ? await this.runExplore(src.explore) : await resolveUrl(src.url, { limit: src.limit, session: this.config.eth.session });
        const entry = { data, error: null, fetchedAt: started, okAt: started };
        this.mem.set(src.id, entry);
        this.persist(src.id, entry);
        log(`resolved ${src.id} (${data.items?.length ?? 0} videos, ${Date.now() - started} ms)`);
      } catch (e) {
        const entry = { data: prev?.data ?? null, error: e.message, fetchedAt: started, okAt: prev?.okAt ?? null };
        this.mem.set(src.id, entry);
        this.persist(src.id, entry);
        warn(`failed ${src.id}: ${e.message}`);
      } finally {
        this.inflight.delete(src.id);
        this.version++;
      }
    });
  }

  persist(id, e) {
    this.db
      .prepare(
        `INSERT INTO sources (id, data, error, fetched_at, ok_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET data = excluded.data, error = excluded.error, fetched_at = excluded.fetched_at, ok_at = excluded.ok_at`,
      )
      .run(id, e.data ? JSON.stringify(e.data) : null, e.error, e.fetchedAt, e.okAt);
  }

  /** Force a refresh of the sources behind a box (or everything). */
  forceRefresh(boxId) {
    const wanted = this.wantedSources();
    const ids = boxId ? this.findBox(boxId)?.box.sources.map((s) => s.url) || [] : [...wanted.keys()];
    for (const id of ids) {
      const src = wanted.get(id);
      if (src) this.refresh(src);
    }
    return ids.length;
  }

  // ---------- enrichment (channel + description for bare playlist entries) ----------

  enriched(item) {
    if (!item) return item;
    const m = this.meta.get(item.key);
    return m ? merge(item, m) : item;
  }

  enrichSoon() {
    if (this.enriching) return;
    const todo = [];
    for (const { item } of this.pool().values()) {
      if (item.provider === 'youtube' && !item.channelKey && !this.meta.has(item.key)) todo.push(item.id);
    }
    if (!todo.length) return;
    this.enriching = true;
    (async () => {
      let n = 0;
      for (const id of todo.slice(0, 60)) {
        try {
          const it = await yt.resolveVideo(id);
          const m = { channel: it.channel, channelId: it.channelId, channelKey: it.channelKey, description: it.description, tags: it.tags, date: it.date, duration: it.duration };
          this.meta.set(it.key, m);
          this.db.prepare('INSERT OR REPLACE INTO video_meta (key, data, fetched_at) VALUES (?, ?, ?)').run(it.key, JSON.stringify(m), Date.now());
          n++;
        } catch (e) {
          warn(`enrich ${id}: ${e.message}`);
        }
        await new Promise((r) => setTimeout(r, 1500));
      }
      if (n) {
        log(`enriched ${n} YouTube videos with channel info`);
        this.version++;
      }
      this.enriching = false;
    })();
  }

  // ---------- exploration ----------

  maybeRecomputeExplore(force = false) {
    const c = this.config;
    if (!c.suggestions.enabled) return;
    const age = Date.now() - this.exploreComputedAt;
    // Recompute every 6h; while still on cold-start queries, retry every 5 min as likes resolve.
    if (!force && age < (this.exploreCold ? 5 * 60e3 : 6 * 36e5) && this.exploreQueries.length) return;
    this.exploreComputedAt = Date.now();
    const ex = c.suggestions.explore;
    const state = buildState(this.db, DEFAULT_USER, this.pool(), this.likesFor(DEFAULT_USER));
    // Single words only: bigrams of the profile make odd queries ("weight mich").
    const terms = topTerms(state.profile, 30).filter((t) => !t.includes('_') && t.length > 2).slice(0, 8);
    const texts = [...ex.queries];
    for (let i = 0; i + 1 < terms.length && texts.length < ex.maxQueries / 2; i += 2) texts.push(`${terms[i]} ${terms[i + 1]}`);
    Object.values(MOOD_QUERY).forEach((w, i) => terms[i] && texts.push(`${w} ${terms[i]}`));
    this.exploreCold = !terms.length;
    if (!terms.length) texts.push(...COLD_START_QUERIES);
    const queries = [];
    for (const text of [...new Set(texts)].slice(0, ex.maxQueries)) {
      if (ex.peertube) queries.push({ id: `explore:peertube:${text}`, provider: 'peertube', text });
      if (ex.youtube) queries.push({ id: `explore:youtube:${text}`, provider: 'youtube', text });
    }
    this.exploreQueries = queries;
    log(`exploration queries: ${[...new Set(texts)].join(' | ') || '(none)'}`);
  }

  async runExplore(q) {
    const ex = this.config.suggestions.explore;
    const items =
      q.provider === 'peertube'
        ? await pt.search(q.text, { sepiasearch: ex.sepiasearch, languages: ex.languages })
        : await yt.search(q.text, { limit: 15 });
    return { title: `Search: ${q.text}`, items };
  }

  // ---------- library (box grid) ----------

  findBox(boxId) {
    for (const cat of this.config.categories) for (const box of cat.boxes) if (box.id === boxId) return { cat, box };
    return null;
  }

  boxView(box) {
    let items = [];
    let hidden = 0;
    let partial = false;
    const errors = [];
    let pending = false;
    let first;
    for (const s of box.sources) {
      const e = this.mem.get(s.url);
      if (!e?.data) {
        if (e?.error) errors.push(e.error);
        else pending = true;
        continue;
      }
      if (e.error) errors.push(`showing cached data: ${e.error}`);
      first ??= e.data;
      hidden += e.data.hidden || 0;
      partial ||= !!e.data.partial;
      for (const it of e.data.items || []) items.push(s.title && box.custom ? { ...this.enriched(it), title: s.title } : this.enriched(it));
    }
    if (box.order === 'asc') items.sort((a, b) => String(a.date).localeCompare(String(b.date)));
    if (box.order === 'desc') items.sort((a, b) => String(b.date).localeCompare(String(a.date)));
    if (box.limit) items = items.slice(0, box.limit);
    const providers = [...new Set(items.map((i) => i.provider).concat(box.sources.map((s) => providerOf(s.url))))].filter(Boolean);
    const single = !box.custom && box.sources.length === 1 && (first?.single ?? isSingleVideoUrl(box.sources[0].url));
    return {
      id: box.id,
      title: box.title || (single ? items[0]?.title : first?.title) || (pending ? 'Loading…' : box.sources[0].url),
      subtitle: first?.subtitle || (single ? items[0]?.channel : undefined),
      description: box.description || first?.description,
      providers,
      kind: single ? 'video' : 'playlist',
      player: box.player,
      count: items.length,
      duration: items.reduce((s, i) => s + (i.duration || 0), 0),
      thumbnail: items.find((i) => i.thumbnail)?.thumbnail,
      hidden,
      partial,
      pending,
      error: errors.length ? errors.join('; ') : undefined,
      sourceUrl: box.sources.length === 1 ? box.sources[0].url : undefined,
      items,
    };
  }

  library() {
    const c = this.config;
    return {
      title: c.title,
      suggestions: c.suggestions.enabled,
      problems: this.getConfig().problems,
      categories: c.categories.map((cat) => ({ id: cat.id, name: cat.name, description: cat.description, boxes: cat.boxes.map((b) => this.boxView(b)) })),
    };
  }

  // ---------- candidate pool (suggestions) ----------

  /** Map key -> { item, origins: Set, moodDefaults: [], box? }; rebuilt when any source changed. */
  pool() {
    if (this._pool && this._poolVersion === this.version) return this._pool;
    const c = this.config;
    const pool = new Map();
    const put = (item, origin, extra = {}) => {
      if (!item?.key) return;
      item = this.enriched(item);
      const e = pool.get(item.key);
      if (e) {
        e.item = merge(e.item, item);
        e.origins.add(origin);
        e.moodDefaults.push(...(extra.moodDefaults || []));
        e.box ??= extra.box;
      } else {
        pool.set(item.key, { item, origins: new Set([origin]), moodDefaults: [...(extra.moodDefaults || [])], box: extra.box });
      }
    };
    for (const cat of c.categories) {
      for (const box of cat.boxes) {
        const view = this.boxView(box);
        const sequential = box.sequential ?? view.providers.every((p) => p === 'eth');
        view.items.forEach((it, idx) =>
          put(it, 'box', { moodDefaults: box.moods, box: sequential && view.kind === 'playlist' ? { id: box.id, title: view.title, idx } : undefined }),
        );
      }
    }
    if (c.suggestions.enabled) {
      const q = c.suggestions.queue && this.mem.get(c.suggestions.queue)?.data;
      for (const it of q?.items || []) put(it, 'queue');
      for (const l of this.allUsersLikes()) {
        if (l.kind !== 'channel') continue;
        for (const it of this.mem.get(l.url)?.data?.items || []) put(it, 'liked', { moodDefaults: l.moods });
      }
      for (const q2 of this.exploreQueries) for (const it of this.mem.get(q2.id)?.data?.items || []) put(it, 'explore');
    }
    this._pool = pool;
    this._poolVersion = this.version;
    this.moodCache.clear();
    return pool;
  }

  /** Pool with per-user sequencing applied: in a course, only the next unwatched lecture is a candidate. */
  poolFor(user) {
    const base = this.pool();
    const progress = this.progressMap(user);
    const next = new Map(); // box id -> idx of first unfinished item
    for (const e of base.values()) {
      if (!e.box || progress.get(e.item.key)?.done) continue;
      const cur = next.get(e.box.id);
      if (cur == null || e.box.idx < cur) next.set(e.box.id, e.box.idx);
    }
    const out = new Map();
    for (const [k, e] of base) {
      if (e.box && e.origins.size === 1) {
        const isNext = next.get(e.box.id) === e.box.idx;
        out.set(k, { ...e, hiddenInSequence: !isNext, nextInBox: isNext ? e.box.title : undefined });
      } else out.set(k, e);
    }
    return out;
  }

  lookup(key) {
    return this.pool().get(key)?.item || this.likesFor().find((l) => l.item?.key === key)?.item;
  }

  overrides(user) {
    return new Map(this.db.prepare('SELECT target, moods FROM mood_overrides WHERE user = ?').all(user).map((r) => [r.target, json(r.moods, [])]));
  }

  moodsFor(item, entry, user = DEFAULT_USER, overrides = this.overrides(user)) {
    const ck = `${user}\u0000${item.key}`;
    if (this.moodCache.has(ck)) return this.moodCache.get(ck);
    const override = overrides.get(`video:${item.key}`) || (item.channelKey && overrides.get(`channel:${item.channelKey}`));
    const r = tagMoods(item, { defaults: [...new Set(entry?.moodDefaults || [])], override });
    this.moodCache.set(ck, r);
    return r;
  }

  setOverride(user, target, moods) {
    if (moods?.length) this.db.prepare('INSERT OR REPLACE INTO mood_overrides (user, target, moods) VALUES (?, ?, ?)').run(user, target, JSON.stringify(moods));
    else this.db.prepare('DELETE FROM mood_overrides WHERE user = ? AND target = ?').run(user, target);
    this.moodCache.clear();
  }

  progressMap(user) {
    return new Map(this.db.prepare('SELECT key, t, d, done, at FROM progress WHERE user = ?').all(user).map((r) => [r.key, { ...r, done: !!r.done }]));
  }

  // ---------- media ----------

  async media(key, boxId) {
    const [provider, ...rest] = key.split(':');
    if (provider === 'eth') {
      const id = rest.join(':');
      let auth = boxId ? this.findBox(boxId)?.box.auth : undefined;
      if (!auth) {
        // Find a box with credentials that contains this video.
        for (const cat of this.config.categories)
          for (const box of cat.boxes)
            if (box.auth && box.sources.some((s) => this.mem.get(s.url)?.data?.items?.some((i) => i.key === key))) auth = box.auth;
      }
      return eth.media(id, { session: this.config.eth.session, auth });
    }
    if (provider === 'pt') {
      const item = this.lookup(key);
      if (!item) throw Object.assign(new Error('unknown video'), { status: 404 });
      const host = rest[0];
      const uuid = rest.slice(1).join(':');
      return pt.media(item?.instance || `https://${host}`, uuid);
    }
    throw Object.assign(new Error('no server-side media for this provider'), { status: 400 });
  }
}
