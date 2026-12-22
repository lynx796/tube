// Player overlay: YouTube (IFrame API, privacy-enhanced host), ETH + PeerTube (native <video>, hls.js).
import { api, fmtDate, fmtDuration, h, PROVIDERS, store, thumb, toast } from './util.js';

const MOODS = [
  ['silly', 'Silly'],
  ['essay', 'Video essay'],
  ['technical', 'Technical'],
  ['learn', 'Learn'],
];
const SPEEDS = [1, 1.25, 1.5, 1.75, 2];

const $ = (id) => document.getElementById(id);
let ctx = null; // { items, index, box, impression, context, opener }
let engine = null; // { kind, time(), duration(), seek(t), setRate(r), destroy() }
let tickTimer = null;
let ytApi = null;
let hooks = { progress: () => {}, getProgress: () => null, close: () => {} };

export function configurePlayer(h2) {
  hooks = { ...hooks, ...h2 };
  $('player-close').addEventListener('click', () => closePlayer());
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('player').hidden && !document.fullscreenElement) closePlayer();
  });
  // Closing the tab or switching away: save the exact position now, not at the next 10 s tick.
  const flush = () => isOpen() && saveProgress(true);
  window.addEventListener('pagehide', flush);
  document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && flush());
}

export const isOpen = () => !$('player').hidden;

/**
 * @param o { items, index, box, impression, context }
 */
export function openPlayer(o) {
  const wasOpen = isOpen();
  if (wasOpen) finishCurrent();
  ctx = { ...o, index: o.index || 0, opener: wasOpen ? ctx?.opener : document.activeElement };
  $('player').hidden = false;
  document.body.classList.add('locked');
  $('player-context').textContent = o.context || o.box?.title || '';
  play(ctx.index);
  const key = ctx.items[ctx.index].key;
  const hash = `#watch/${encodeURIComponent(o.box?.id || '_')}/${encodeURIComponent(key)}`;
  if (location.hash !== hash) history.pushState({ watch: true }, '', hash);
  $('player-close').focus();
}

export function closePlayer({ fromHistory = false } = {}) {
  if (!isOpen()) return;
  finishCurrent();
  destroyEngine();
  $('player').hidden = true;
  document.body.classList.remove('locked');
  $('stage').replaceChildren();
  const opener = ctx?.opener;
  ctx = null;
  if (!fromHistory && location.hash.startsWith('#watch/')) history.replaceState({}, '', location.pathname + location.search);
  hooks.close();
  opener?.focus?.();
}

// ---------- current item ----------

function current() {
  return ctx?.items[ctx.index];
}

function play(index) {
  ctx.index = index;
  ctx.startedAt = Date.now();
  ctx.maxT = 0;
  const item = current();
  destroyEngine();
  renderInfo(item);
  renderSide();
  mountEngine(item).catch((e) => stageMessage('Could not play this video', e.message, item));
  clearInterval(tickTimer);
  tickTimer = setInterval(() => saveProgress(false), 10000);
}

function resumeAt(item) {
  const p = hooks.getProgress(item.key);
  if (!p || p.done || !p.t) return 0;
  const d = p.d || item.duration;
  return p.t > 10 && (!d || d - p.t > 30) ? Math.floor(p.t) : 0;
}

function saveProgress(final) {
  if (!engine || !ctx) return;
  const t = engine.time();
  const d = engine.duration() || current().duration;
  if (!t || !Number.isFinite(t)) return;
  ctx.maxT = Math.max(ctx.maxT, t);
  const item = current();
  const last = ctx.lastSaved || 0;
  if (!final && Math.abs(t - last) < 5) return;
  ctx.lastSaved = t;
  hooks.progress(item.key, { t, d, impression: ctx.impression });
}

/** Leaving a video: save position; a suggestion abandoned quickly is a (weak) negative signal. */
function finishCurrent() {
  if (!ctx) return;
  saveProgress(true);
  clearInterval(tickTimer);
  const item = current();
  const d = engine?.duration() || item.duration;
  const openFor = (Date.now() - ctx.startedAt) / 1000;
  if (ctx.impression && d > 120 && openFor > 20 && ctx.maxT / d < 0.25 && !hooks.getProgress(item.key)?.done) {
    api('/api/events', { method: 'POST', body: { type: 'abandon', key: item.key, impression: ctx.impression } }).catch(() => {});
  }
}

function destroyEngine() {
  try {
    engine?.destroy();
  } catch {
    /* ignore */
  }
  engine = null;
}

// ---------- engines ----------

async function mountEngine(item) {
  const stage = $('stage');
  stage.replaceChildren(h('div', { class: 'stage-msg' }, 'Loading…'));
  const start = resumeAt(item);
  if (item.provider === 'youtube') return mountYouTube(item, start);
  if (item.provider === 'eth' && ctx.box?.player === 'embed') return mountIframe(item, `https://video.ethz.ch/~embed/!v/${item.id.slice(2)}`);
  const media = await api(`/api/media/${encodeURIComponent(item.key)}${ctx.box ? `?box=${encodeURIComponent(ctx.box.id)}` : ''}`);
  if (!media.tracks.length && !media.hls) throw new Error('no playable video files');
  return mountNative(item, media, start);
}

function loadYouTubeApi() {
  if (ytApi) return ytApi;
  ytApi = new Promise((resolve, reject) => {
    window.onYouTubeIframeAPIReady = () => resolve(window.YT);
    const s = h('script', { src: 'https://www.youtube.com/iframe_api' });
    s.onerror = () => reject(new Error('could not load the YouTube player'));
    document.head.append(s);
  });
  return ytApi;
}

async function mountYouTube(item, start) {
  const YT = await loadYouTubeApi();
  if (current() !== item) return;
  const div = h('div');
  $('stage').replaceChildren(div);
  let ended = false;
  const player = new YT.Player(div, {
    host: 'https://www.youtube-nocookie.com',
    videoId: item.id,
    playerVars: { start, autoplay: 1, rel: 0, playsinline: 1, modestbranding: 1, iv_load_policy: 3, origin: location.origin },
    events: {
      onReady: () => player.setPlaybackRate?.(store.get('speed', 1)),
      onStateChange: (e) => {
        if (e.data === YT.PlayerState.PAUSED) saveProgress(true);
        if (e.data === YT.PlayerState.ENDED && !ended) {
          ended = true;
          onEnded();
        }
      },
    },
  });
  engine = {
    kind: 'youtube',
    time: () => player.getCurrentTime?.() || 0,
    duration: () => player.getDuration?.() || item.duration,
    seek: (t) => (player.seekTo?.(t, true), player.playVideo?.()),
    setRate: (r) => player.setPlaybackRate?.(r),
    destroy: () => player.destroy?.(),
  };
  renderControls(item);
}

function mountIframe(item, src) {
  $('stage').replaceChildren(h('iframe', { src, allow: 'autoplay; fullscreen; picture-in-picture', allowfullscreen: true, title: item.title }));
  engine = { kind: 'iframe', time: () => 0, duration: () => item.duration, seek: () => {}, setRate: () => {}, destroy: () => {} };
  renderControls(item);
}

function loadHls() {
  if (window.Hls) return Promise.resolve(window.Hls);
  return new Promise((resolve, reject) => {
    const s = h('script', { src: '/vendor/hls.min.js' });
    s.onload = () => resolve(window.Hls);
    s.onerror = () => reject(new Error('could not load hls.js'));
    document.head.append(s);
  });
}

async function mountNative(item, media, start) {
  const video = h('video', { controls: true, playsinline: true, autoplay: true, preload: 'metadata' });
  for (const c of media.captions || []) video.append(h('track', { kind: 'subtitles', src: c.src, srclang: c.lang.slice(0, 2), label: c.lang }));
  $('stage').replaceChildren(video);
  let hls = null;

  const flavors = [...new Set(media.tracks.map((t) => t.flavor))];
  const prefFlavor = store.get('flavor', 'presentation');
  const state = {
    flavor: flavors.includes(prefFlavor) ? prefFlavor : flavors[0],
    height: store.get('quality', 1080),
  };
  const pickTrack = () => {
    const ts = media.tracks.filter((t) => t.flavor === state.flavor);
    return ts.find((t) => (t.height || 0) <= state.height) || ts[ts.length - 1];
  };
  const setSource = (t0) => {
    const tr = pickTrack();
    if (!tr) return;
    const wasPaused = video.paused && t0 > 0;
    video.src = tr.src;
    video.addEventListener('loadedmetadata', () => {
      if (t0) video.currentTime = t0;
      video.playbackRate = store.get('speed', 1);
      if (!wasPaused) video.play().catch(() => {});
    }, { once: true });
  };

  const useHls = media.hls && !media.tracks.some((t) => !/fragmented/.test(t.src));
  // hls.js (MSE) first: it gives quality control everywhere; native HLS only where MSE is missing (iOS).
  const Hls = useHls ? await loadHls().catch(() => null) : null;
  if (useHls && Hls?.isSupported()) {
    hls = new Hls({ startPosition: start || -1, maxBufferLength: 60 });
    hls.loadSource(media.hls);
    hls.attachMedia(video);
    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      video.playbackRate = store.get('speed', 1);
      video.play().catch(() => {});
      renderControls(item, { hls });
    });
  } else if (useHls && video.canPlayType('application/vnd.apple.mpegurl')) {
    video.src = media.hls;
    video.addEventListener('loadedmetadata', () => {
      if (start) video.currentTime = start;
      video.playbackRate = store.get('speed', 1);
    }, { once: true });
  } else setSource(start);

  video.addEventListener('pause', () => saveProgress(true));
  video.addEventListener('ended', onEnded);
  video.addEventListener('ratechange', () => store.set('speed', video.playbackRate));

  engine = {
    kind: 'native',
    time: () => video.currentTime,
    duration: () => (Number.isFinite(video.duration) ? video.duration : item.duration),
    seek: (t) => ((video.currentTime = t), video.play().catch(() => {})),
    setRate: (r) => (video.playbackRate = r),
    destroy: () => {
      hls?.destroy();
      video.pause();
      video.removeAttribute('src');
      video.load();
    },
    media,
    state,
    flavors,
    setFlavor: (f) => {
      state.flavor = f;
      store.set('flavor', f);
      setSource(video.currentTime);
    },
    setHeight: (hgt) => {
      state.height = hgt;
      store.set('quality', hgt);
      setSource(video.currentTime);
    },
  };
  renderControls(item, { hls });
}

function onEnded() {
  const item = current();
  const d = engine?.duration() || item.duration;
  saveProgress(true);
  hooks.progress(item.key, { t: d, d, impression: ctx.impression });
  // Our own quiet end screen instead of the source's wall of recommendations (YouTube shows one
  // the moment a video ends): remove the player, offer only what you chose to be here for.
  destroyEngine();
  endScreen(item);
}

function endScreen(item) {
  const next = ctx.items[ctx.index + 1];
  const playNext = next ? h('button', { class: 'btn primary', type: 'button', onclick: () => play(ctx.index + 1) }, 'Play next ▶') : null;
  $('stage').replaceChildren(
    h('div', { class: 'stage-msg end-screen' },
      h('div', {},
        h('p', { class: 'end-kicker' }, '✓ Finished'),
        h('strong', {}, item.title),
        next
          ? h('p', {}, `Next in ${ctx.box?.title || 'this list'}: `, h('span', { class: 'end-next' }, next.title))
          : h('p', {}, ctx.items.length > 1 ? 'That was the last video in this box.' : 'Take a breath. What next is up to you.'),
        h('div', { class: 'end-actions' },
          playNext,
          h('button', { class: 'btn', type: 'button', onclick: () => play(ctx.index) }, '↺ Watch again'),
          h('button', { class: 'btn ghost', type: 'button', onclick: () => closePlayer() }, 'Back to library'),
        ),
      ),
    ),
  );
  renderControls(item);
  renderSide();
  (playNext || $('stage').querySelector('button'))?.focus({ preventScroll: true });
}

function stageMessage(title, detail, item) {
  $('stage').replaceChildren(
    h('div', { class: 'stage-msg' }, h('div', {}, h('strong', {}, title), h('div', {}, detail), item?.url ? h('p', {}, h('a', { href: item.url, target: '_blank', rel: 'noopener noreferrer' }, `Open on ${PROVIDERS[item.provider]?.name || 'source'} ↗`)) : null)),
  );
  engine = null;
  renderControls(item);
}

// ---------- info, controls, feedback ----------

function renderInfo(item) {
  $('player-title').textContent = item.title;
  const p = [item.channel, item.series && item.series !== item.title ? item.series : null, fmtDate(item.date), item.duration ? fmtDuration(item.duration) : null, PROVIDERS[item.provider]?.name]
    .filter(Boolean)
    .join(' · ');
  $('player-meta').textContent = p;
  $('player-desc').textContent = item.description || '';
  renderControls(item);
  renderFeedback(item);
  renderMoods(item);
}

function renderControls(item, { hls } = {}) {
  const row = $('player-controls');
  const parts = [];
  const speed = store.get('speed', 1);
  if (engine && engine.kind !== 'iframe') {
    parts.push(
      h('label', {}, 'Speed',
        h('span', { class: 'seg' }, SPEEDS.map((s) =>
          h('button', { type: 'button', 'aria-pressed': String(Math.abs(speed - s) < 0.01), onclick: () => { store.set('speed', s); engine?.setRate(s); renderControls(item, { hls }); } }, `${s}×`),
        )),
      ),
    );
  }
  if (engine?.kind === 'native' && engine.flavors.length > 1) {
    const names = { presentation: 'Slides', presenter: 'Camera' };
    parts.push(
      h('label', {}, 'Stream',
        h('span', { class: 'seg' }, engine.flavors.map((f) =>
          h('button', { type: 'button', 'aria-pressed': String(engine.state.flavor === f), onclick: () => { engine.setFlavor(f); renderControls(item, { hls }); } }, names[f] || f),
        )),
      ),
    );
  }
  if (engine?.kind === 'native' && !hls) {
    const heights = [...new Set(engine.media.tracks.filter((t) => t.flavor === engine.state.flavor).map((t) => t.height).filter(Boolean))];
    if (heights.length > 1) {
      const sel = h('select', { 'aria-label': 'Quality', onchange: (e) => engine.setHeight(Number(e.target.value)) },
        heights.map((x) => h('option', { value: x, selected: x === (heights.find((y) => y <= engine.state.height) ?? heights[heights.length - 1]) }, `${x}p`)));
      parts.push(h('label', {}, 'Quality', sel));
    }
  } else if (hls && hls.levels?.length > 1) {
    const sel = h('select', { 'aria-label': 'Quality', onchange: (e) => (hls.currentLevel = Number(e.target.value)) },
      h('option', { value: -1 }, 'Auto'),
      hls.levels.map((l, i) => h('option', { value: i }, `${l.height}p`)));
    parts.push(h('label', {}, 'Quality', sel));
  }
  const prog = hooks.getProgress(item.key);
  parts.push(
    h('button', { class: `btn small ${prog?.done ? 'on' : ''}`, type: 'button', onclick: () => {
      const done = !prog?.done;
      hooks.progress(item.key, { t: done ? item.duration || engine?.duration() || 0 : 0, d: item.duration || engine?.duration(), done });
      renderControls(item, { hls });
      renderSide();
    } }, prog?.done ? '✓ Watched' : 'Mark watched'),
  );
  if (ctx.items[ctx.index + 1]) parts.push(h('button', { class: 'btn small', type: 'button', onclick: () => play(ctx.index + 1) }, 'Next ▶'));
  if (item.url) parts.push(h('a', { class: 'btn small ghost', href: item.url, target: '_blank', rel: 'noopener noreferrer' }, 'Open original ↗'));
  row.replaceChildren(...parts);
}

function renderFeedback(item) {
  const row = $('player-feedback');
  const send = async (type, label) => {
    try {
      await api('/api/events', { method: 'POST', body: { type, key: item.key, impression: ctx.impression || null } });
      toast(label);
    } catch (e) {
      toast(`Could not save: ${e.message}`);
    }
  };
  row.replaceChildren(
    h('button', { class: 'btn small good', type: 'button', title: 'Teach the suggestion box you want more like this', onclick: (e) => { e.currentTarget.classList.add('on'); send('like', 'Noted: more like this'); } }, '👍 More like this'),
    h('button', { class: 'btn small bad', type: 'button', title: 'Teach the suggestion box you want less like this', onclick: (e) => { e.currentTarget.classList.add('on'); send('dislike', 'Noted: less like this'); } }, '👎 Less like this'),
    item.channelKey
      ? h('button', { class: 'btn small bad', type: 'button', title: 'Never suggest this channel again (undo in ♥ Taste)', onclick: (e) => { e.currentTarget.classList.add('on'); send('block', `Won't suggest ${item.channel || 'this channel'} again`); } }, '🚫 Not this channel')
      : null,
  );
}

async function renderMoods(item) {
  const box = $('player-moods');
  box.replaceChildren(h('summary', {}, 'Moods: …'));
  let r;
  try {
    r = await api(`/api/moods/${encodeURIComponent(item.key)}`);
  } catch {
    box.replaceChildren(h('summary', {}, 'Moods: unknown'));
    return;
  }
  if (current() !== item) return;
  const selected = new Set(Object.keys(r.moods));
  const label = () => (selected.size ? MOODS.filter(([m]) => selected.has(m)).map(([, l]) => l).join(', ') : 'none');
  const summary = h('summary', {}, `Moods: ${label()}`, r.source === 'override' ? ' (set by you)' : '');
  const why = h('div', { class: 'hint' }, Object.entries(r.reasons || {}).filter(([m]) => selected.has(m)).map(([m, rs]) => `${m}: ${rs.slice(0, 3).join(', ')}`).join(' · '));
  const chips = h('div', { class: 'chips' }, MOODS.map(([m, l]) =>
    h('button', { type: 'button', class: 'chip tiny', 'aria-pressed': String(selected.has(m)), onclick: (e) => {
      selected.has(m) ? selected.delete(m) : selected.add(m);
      e.currentTarget.setAttribute('aria-pressed', String(selected.has(m)));
      summary.firstChild.textContent = `Moods: ${label()}`;
    } }, l)));
  const save = (target, msg) => api('/api/moods', { method: 'PUT', body: { target, moods: [...selected] } }).then(() => toast(msg), (e) => toast(e.message));
  box.replaceChildren(
    summary,
    h('p', { class: 'hint' }, 'Wrong? Fix the tags and the suggestion box will use yours.'),
    chips,
    why,
    h('div', { class: 'row' },
      h('button', { class: 'btn small', type: 'button', onclick: () => save(`video:${item.key}`, 'Moods saved for this video') }, 'Save for this video'),
      item.channelKey ? h('button', { class: 'btn small', type: 'button', onclick: () => save(`channel:${item.channelKey}`, `Moods saved for all of ${item.channel || 'this channel'}`) }, 'Save for the whole channel') : null,
    ),
  );
}

// ---------- side list ----------

function renderSide() {
  const side = $('player-side');
  const item = current();
  if (!item) return;
  if (ctx.items.length > 1) {
    const doneCount = ctx.items.filter((i) => hooks.getProgress(i.key)?.done).length;
    side.hidden = false;
    side.replaceChildren(
      h('div', { class: 'side-head' }, h('h3', {}, ctx.box?.title || 'Playlist'), h('p', {}, `${ctx.index + 1} of ${ctx.items.length} · ${doneCount} watched`)),
      h('ol', { class: 'side-list' }, ctx.items.map((it, i) => {
        const p = hooks.getProgress(it.key);
        return h('li', {}, h('button', { type: 'button', class: 'side-item', 'aria-current': String(i === ctx.index), onclick: () => i !== ctx.index && (finishCurrent(), play(i)) },
          h('span', { class: `num ${p?.done ? 'done' : ''}` }, p?.done ? '✓' : i + 1),
          thumb(it.thumbnail, { badge: it.duration ? fmtDuration(it.duration) : '', progress: p && !p.done && p.d ? p.t / p.d : 0 }),
          h('span', {}, h('div', { class: 't' }, it.title), h('div', { class: 's' }, [fmtDate(it.date), it.protected ? '🔒' : null].filter(Boolean).join(' · '))),
        ));
      })),
    );
    side.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'nearest' });
  } else if (item.chapters?.length) {
    side.hidden = false;
    side.replaceChildren(
      h('div', { class: 'side-head' }, h('h3', {}, 'Chapters'), h('p', {}, `${item.chapters.length} chapters`)),
      h('ol', { class: 'side-list' }, item.chapters.map((c) =>
        h('li', {}, h('button', { type: 'button', class: 'side-item chapter', onclick: () => engine?.seek(c.start) },
          h('span', { class: 'num' }, fmtDuration(c.start)),
          h('span', { class: 't' }, c.title))))),
    );
  } else {
    side.hidden = true;
  }
}
