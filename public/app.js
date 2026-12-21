import { api, fmtDuration, fmtLong, h, store, thumb, toast } from './util.js';
import { closePlayer, configurePlayer, isOpen, openPlayer } from './player.js';
import { openTaste } from './taste.js';

const $ = (id) => document.getElementById(id);

let library = null;
let progress = new Map();
const boxes = new Map();
const suggestionItems = new Map(JSON.parse(sessionStorage.getItem('tube:suggested') || '[]'));

// ---------- progress ----------

function saveProgress(key, { t, d, done, impression }) {
  const prev = progress.get(key);
  const isDone = done ?? (prev?.done || (d && t / d >= 0.9));
  progress.set(key, { t, d, done: !!isDone, at: Date.now() });
  api(`/api/progress/${encodeURIComponent(key)}`, { method: 'PUT', body: { t, d, done, impression } }).catch(() => {});
  scheduleRender();
}

let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  // Re-render the grid lazily (only matters once the player closes).
  setTimeout(() => {
    renderQueued = false;
    if (!isOpen()) renderLibrary();
  }, 300);
}

configurePlayer({
  progress: saveProgress,
  getProgress: (key) => progress.get(key),
  close: () => renderLibrary(),
});

// ---------- library ----------

async function loadLibrary() {
  const [lib, prog] = await Promise.all([api('/api/library'), api('/api/progress')]);
  library = lib;
  progress = new Map(Object.entries(prog));
  boxes.clear();
  for (const c of lib.categories) for (const b of c.boxes) boxes.set(b.id, b);
  document.title = lib.title;
  renderNav();
  renderProblems();
  renderLibrary();
  $('suggest').hidden = !lib.suggestions;
  if (lib.categories.some((c) => c.boxes.some((b) => b.pending))) setTimeout(() => loadLibrary().catch(() => {}), 4000);
}

function renderNav() {
  const links = [];
  if (library.suggestions) links.push(h('a', { href: '#suggest' }, 'Pick something'));
  for (const c of library.categories) links.push(h('a', { href: `#cat-${c.id}` }, c.name));
  $('topnav').replaceChildren(...links);
}

function renderProblems() {
  const el = $('problems');
  if (!library.problems?.length) return (el.hidden = true);
  el.hidden = false;
  el.replaceChildren(h('strong', {}, 'Config problems'), h('ul', {}, library.problems.map((p) => h('li', {}, p))));
}

/** Where to pick up in a box: last item you were in the middle of, else the first unwatched. */
function boxStatus(box) {
  const items = box.items;
  let inProgress = null;
  let done = 0;
  for (const it of items) {
    const p = progress.get(it.key);
    if (p?.done) done++;
    else if (p?.t > 10 && (!inProgress || p.at > inProgress.p.at)) inProgress = { it, p };
  }
  const firstUnwatched = items.findIndex((it) => !progress.get(it.key)?.done);
  const resumeIdx = inProgress ? items.indexOf(inProgress.it) : Math.max(0, firstUnwatched);
  return { done, inProgress, resumeIdx, firstUnwatched };
}

function boxCard(box) {
  const st = boxStatus(box);
  const single = box.kind === 'video';
  const item = box.items[0];
  let badge = '';
  let frac = 0;
  if (single && item) {
    badge = item.duration ? fmtDuration(item.duration) : '';
    const p = progress.get(item.key);
    frac = p?.done ? 1 : p?.d ? p.t / p.d : 0;
  } else if (box.count) {
    badge = `${box.count} video${box.count === 1 ? '' : 's'}${box.duration ? ` · ${fmtLong(box.duration)}` : ''}`;
    frac = st.done / box.count;
  }
  let line = null;
  if (!single && st.inProgress) {
    const left = (st.inProgress.p.d || st.inProgress.it.duration || 0) - st.inProgress.p.t;
    line = h('div', { class: 'box-continue' }, `Continue: ${st.inProgress.it.title}${left > 60 ? ` · ${Math.round(left / 60)} min left` : ''}`);
  } else if (!single && st.done && st.firstUnwatched >= 0) {
    line = h('div', { class: 'box-continue' }, `${st.done}/${box.count} watched · next: ${box.items[st.firstUnwatched].title}`);
  } else if (!single && st.done === box.count && box.count) {
    line = h('div', { class: 'box-sub' }, '✓ All watched');
  } else if (single && st.inProgress) {
    line = h('div', { class: 'box-continue' }, `Continue · ${Math.round(((st.inProgress.p.d || item.duration) - st.inProgress.p.t) / 60)} min left`);
  }
  const warn = [];
  if (box.error && !box.count) warn.push(box.error);
  else if (box.error) warn.push('Could not refresh; showing saved list');
  if (box.hidden) warn.push(`${box.hidden} video${box.hidden === 1 ? '' : 's'} need an ETH login (not shown)`);
  if (box.partial) warn.push('Only the latest 15 videos (yt-dlp unavailable)');
  if (box.items.some((i) => i.protected)) warn.push('🔒 Password-protected course: add auth to this box to play');

  return h(
    'button',
    {
      type: 'button',
      class: `box ${single ? 'single' : 'playlist'} ${box.pending ? 'loading' : ''}`,
      disabled: !box.count,
      onclick: () => openBox(box),
      'aria-label': `${box.title}${badge ? `, ${badge}` : ''}`,
    },
    h('div', { class: 'thumb-wrap' }, thumb(box.thumbnail, { badge, providers: box.providers, progress: frac })),
    h('div', { class: 'box-text' },
      h('div', { class: 'box-title' }, box.title),
      box.subtitle ? h('div', { class: 'box-sub' }, box.subtitle) : null,
      line,
      warn.length && !box.pending ? h('div', { class: 'box-warn' }, warn.join(' · ')) : null,
    ),
  );
}

function renderLibrary() {
  if (!library) return;
  $('categories').replaceChildren(
    ...library.categories.map((c) =>
      h('section', { class: 'category', id: `cat-${c.id}`, 'aria-labelledby': `cat-h-${c.id}` },
        h('div', { class: 'category-head' }, h('h2', { id: `cat-h-${c.id}` }, c.name), c.description ? h('p', {}, c.description) : null),
        c.boxes.length ? h('div', { class: 'grid' }, c.boxes.map(boxCard)) : h('p', { class: 'empty' }, 'No boxes yet: add some in config.yml.'),
      ),
    ),
  );
}

function openBox(box, key) {
  if (!box.items.length) return;
  const idx = key ? Math.max(0, box.items.findIndex((i) => i.key === key)) : boxStatus(box).resumeIdx;
  openPlayer({ items: box.items, index: idx, box: { id: box.id, title: box.title, player: box.player } });
}

// ---------- suggestion box ----------

const MOOD_OPTIONS = [
  { id: 'silly', label: '🙃 Silly', hint: 'light, funny, low effort' },
  { id: 'essay', label: '🎬 Video essay', hint: 'ideas, culture, analysis' },
  { id: 'technical', label: '🛠 Technical', hint: 'code, systems, how things work' },
  { id: 'learn', label: '🎓 Learn', hint: 'lectures, courses, talks' },
  { id: 'new', label: '✨ Something new', hint: 'only channels you haven’t seen' },
];
const LENGTH_OPTIONS = [
  { id: 'short', label: '< 10 min', hint: 'a quick one' },
  { id: 'medium', label: '10–30 min', hint: 'a coffee break' },
  { id: 'long', label: '30–60 min', hint: 'an evening slot' },
  { id: 'xl', label: '60 min +', hint: 'settle in' },
];

const sg = {
  step: 1,
  moods: new Set(store.get('moods', [])),
  lengths: new Set(store.get('lengths', [])),
  result: null,
  shown: [],
  loading: false,
};

function chipGroup(options, set, onChange) {
  return h('div', { class: 'chips', role: 'group' }, options.map((o) =>
    h('button', {
      type: 'button',
      class: 'chip',
      'aria-pressed': String(set.has(o.id)),
      onclick: (e) => {
        set.has(o.id) ? set.delete(o.id) : set.add(o.id);
        e.currentTarget.setAttribute('aria-pressed', String(set.has(o.id)));
        onChange();
      },
    }, h('span', { class: 'chip-label' }, o.label), h('span', { class: 'chip-hint' }, o.hint)),
  ));
}

function renderSuggest() {
  const body = $('suggest-body');
  document.querySelectorAll('.steps li').forEach((li) => {
    const n = Number(li.dataset.step);
    li.classList.toggle('active', n === sg.step);
    li.classList.toggle('done', n < sg.step);
  });

  if (sg.step === 1) {
    const next = h('button', { class: 'btn primary', type: 'button', disabled: !sg.moods.size, onclick: () => go(2) }, 'Next →');
    body.replaceChildren(
      h('p', { class: 'suggest-q' }, 'What are you in the mood for? Pick one or more.'),
      chipGroup(MOOD_OPTIONS, sg.moods, () => (next.disabled = !sg.moods.size)),
      h('div', { class: 'suggest-actions' }, next),
    );
  } else if (sg.step === 2) {
    const next = h('button', { class: 'btn primary', type: 'button', disabled: !sg.lengths.size, onclick: () => fetchSuggestions(true) }, 'Show me 3');
    body.replaceChildren(
      h('p', { class: 'suggest-q' }, 'How much time do you have?'),
      chipGroup(LENGTH_OPTIONS, sg.lengths, () => (next.disabled = !sg.lengths.size)),
      h('div', { class: 'suggest-actions' }, h('button', { class: 'btn ghost', type: 'button', onclick: () => go(1) }, '← Mood'), next),
    );
  } else {
    const r = sg.result;
    const actions = h('div', { class: 'suggest-actions' },
      h('button', { class: 'btn ghost', type: 'button', onclick: () => go(2) }, '← Length'),
      h('button', { class: 'btn', type: 'button', disabled: sg.loading, onclick: reroll }, '↻ Three others'),
      h('button', { class: 'btn ghost', type: 'button', onclick: () => go(1) }, 'Start over'),
      h('span', { class: 'spacer' }),
      r ? h('span', { class: 'suggest-note' }, `${r.candidates} candidates matched`) : null,
    );
    if (sg.loading) body.replaceChildren(h('p', { class: 'suggest-q' }, 'Looking…'), actions);
    else if (!r?.cards.length)
      body.replaceChildren(
        h('p', { class: 'suggest-q' }, sg.shown.length ? 'That’s everything that fits. Try another mood or length.' : 'Nothing fits right now. Try another mood or length, or add channels you like under ♥ Taste.'),
        actions,
      );
    else body.replaceChildren(h('div', { class: 'picks' }, r.cards.map(pickCard)), actions);
  }
}

function pickCard(card) {
  const it = card.item;
  return h('button', { type: 'button', class: 'pick', onclick: () => choose(card) },
    thumb(it.thumbnail, {
      badge: it.duration ? fmtDuration(it.duration) : '',
      providers: [it.provider],
      slot: card.slot === 'explore' ? 'New' : null,
      progress: card.progress && !card.progress.done && card.progress.d ? card.progress.t / card.progress.d : 0,
    }),
    h('div', { class: 'pick-body' },
      h('div', { class: 'pick-title' }, it.title),
      it.channel ? h('div', { class: 'pick-channel' }, it.channel) : null,
      card.why.length ? h('ul', { class: 'why' }, card.why.map((w) => h('li', {}, w))) : null,
    ),
  );
}

function go(step) {
  sg.step = step;
  if (step < 3) {
    sg.result = null;
    sg.shown = [];
  }
  renderSuggest();
}

async function fetchSuggestions(fresh) {
  store.set('moods', [...sg.moods]);
  store.set('lengths', [...sg.lengths]);
  if (fresh) sg.shown = [];
  sg.step = 3;
  sg.loading = true;
  renderSuggest();
  try {
    sg.result = await api('/api/suggest', { method: 'POST', body: { moods: [...sg.moods], lengths: [...sg.lengths], exclude: sg.shown } });
    sg.shown.push(...sg.result.cards.map((c) => c.item.key));
  } catch (e) {
    sg.result = { cards: [], candidates: 0 };
    toast(e.message);
  }
  sg.loading = false;
  renderSuggest();
}

async function reroll() {
  if (sg.result?.impression) api('/api/events', { method: 'POST', body: { type: 'reroll', impression: sg.result.impression } }).catch(() => {});
  await fetchSuggestions(false);
}

async function choose(card) {
  const impression = sg.result.impression;
  api('/api/events', { method: 'POST', body: { type: 'pick', key: card.item.key, impression } }).catch(() => {});
  suggestionItems.set(card.item.key, { item: card.item, impression });
  sessionStorage.setItem('tube:suggested', JSON.stringify([...suggestionItems].slice(-20)));
  openPlayer({ items: [card.item], impression, context: 'Picked from your suggestions' });
}

// ---------- routing (#watch/<box>/<key>) ----------

function route() {
  const m = /^#watch\/([^/]+)\/(.+)$/.exec(location.hash);
  if (!m) {
    if (isOpen()) closePlayer({ fromHistory: true });
    return;
  }
  if (isOpen()) return;
  const [boxId, key] = [decodeURIComponent(m[1]), decodeURIComponent(m[2])];
  const box = boxes.get(boxId);
  if (box) return openBox(box, key);
  const s = suggestionItems.get(key);
  if (s) openPlayer({ items: [s.item], impression: s.impression, context: 'Picked from your suggestions' });
}
window.addEventListener('popstate', route);

// ---------- boot ----------

$('taste-open').addEventListener('click', () => openTaste({ onChange: () => loadLibrary() }));
renderSuggest();
loadLibrary()
  .then(route)
  .catch((e) => {
    $('categories').replaceChildren(h('p', { class: 'problems' }, `Could not load the library: ${e.message}`));
  });
