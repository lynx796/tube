import { api, fmtDuration, fmtLong, h, store, thumb, toast } from './util.js';
import { closePlayer, configurePlayer, isOpen, openPlayer } from './player.js';
import { openTaste } from './taste.js';
import { showGate } from './gate.js';
import { openSettings } from './settings.js';
import { boxForm, categoryForm, closeModal, removeBox } from './editor.js';

const $ = (id) => document.getElementById(id);
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

let session = null; // { mode, token, settings }
let library = null;
let librarySig = '';
let progress = new Map();
let editing = sessionStorage.getItem('tube:editing') === '1';
let pollTimer = null;
const boxes = new Map();
const suggestionItems = new Map(JSON.parse(sessionStorage.getItem('tube:suggested') || '[]'));

// ---------- progress ----------

function saveProgress(key, { t, d, done, impression }) {
  const prev = progress.get(key);
  const isDone = done ?? (prev?.done || (d && t / d >= 0.9));
  progress.set(key, { t, d, done: !!isDone, at: Date.now() });
  // keepalive: the last save when the tab closes still reaches the server.
  api(`/api/progress/${encodeURIComponent(key)}`, { method: 'PUT', body: { t, d, done, impression }, keepalive: true }).catch(() => {});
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
  progress = new Map(Object.entries(prog));
  const sig = JSON.stringify(lib);
  const changed = sig !== librarySig;
  library = lib;
  librarySig = sig;
  boxes.clear();
  for (const c of lib.categories) for (const b of c.boxes) boxes.set(b.id, b);
  document.title = lib.title;
  $('suggest').hidden = !lib.suggestions;
  // Only rebuild the DOM when something changed: a rebuild mid-scroll would cancel the scroll.
  if (changed) renderNav();
  if (!isOpen()) renderLibrary();
  clearTimeout(pollTimer);
  if (lib.categories.some((c) => c.boxes.some((b) => b.pending))) pollTimer = setTimeout(() => loadLibrary().catch(() => {}), 4000);
}

/** Reload after an edit. */
const reload = () => loadLibrary().catch((e) => toast(e.message));

function renderNav() {
  const links = [];
  if (library.suggestions) links.push(navLink('suggest', 'Pick something'));
  for (const c of library.categories) links.push(navLink(`cat-${c.id}`, c.name));
  $('topnav').replaceChildren(...links);
  updateActiveNav();
}

function navLink(id, label) {
  return h('a', { href: `#${id}`, 'data-target': id, onclick: (e) => {
    e.preventDefault();
    scrollToSection(id);
  } }, label);
}

function scrollToSection(id) {
  const el = $(id);
  if (!el) return;
  el.scrollIntoView({ behavior: reducedMotion.matches ? 'auto' : 'smooth', block: 'start' });
  // Feedback even when the page is too short to scroll that far.
  el.classList.remove('flash');
  void el.offsetWidth;
  el.classList.add('flash');
}

/** Highlight the section you are looking at in the top bar. */
function updateActiveNav() {
  const links = [...$('topnav').querySelectorAll('a')];
  let active = links[0];
  for (const a of links) {
    const el = $(a.dataset.target);
    if (el && el.getBoundingClientRect().top <= 120) active = a;
  }
  for (const a of links) a.toggleAttribute('aria-current', a === active);
  if (active) {
    const nav = $('topnav');
    const l = active.offsetLeft;
    const r = l + active.offsetWidth;
    if (l < nav.scrollLeft) nav.scrollLeft = l - 8;
    else if (r > nav.scrollLeft + nav.clientWidth) nav.scrollLeft = r - nav.clientWidth + 8;
  }
}
let navFrame = 0;
window.addEventListener('scroll', () => {
  if (navFrame) return;
  navFrame = requestAnimationFrame(() => {
    navFrame = 0;
    updateActiveNav();
  });
}, { passive: true });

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

function boxCard(box, cat) {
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
  } else if (single && progress.get(item?.key)?.done) {
    line = h('div', { class: 'box-sub' }, '✓ Watched');
  }
  const warn = [];
  if (box.error && !box.count) warn.push(box.error);
  else if (box.error) warn.push('Could not refresh; showing saved list');
  if (box.hidden) warn.push(`${box.hidden} video${box.hidden === 1 ? '' : 's'} need an ETH login (not shown)`);
  if (box.partial) warn.push('Only the latest 15 videos (yt-dlp unavailable)');
  if (box.items.some((i) => i.protected) && !box.edit?.auth) warn.push('🔒 Password-protected course: add the course login under ✎ Edit');

  const card = h(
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
  if (!editing) return card;
  const i = cat.boxes.indexOf(box);
  const move = (delta) => {
    const ids = cat.boxes.map((b) => b.id);
    ids.splice(i + delta, 0, ids.splice(i, 1)[0]);
    api(`/api/categories/${cat.id}/boxes/order`, { method: 'PUT', body: { ids } }).then(reload, (e) => toast(e.message));
  };
  return h('div', { class: 'box-edit' },
    card,
    h('div', { class: 'box-tools' },
      h('button', { class: 'btn small', type: 'button', onclick: () => editBox(box) }, 'Edit'),
      h('button', { class: 'btn small icon', type: 'button', disabled: i === 0, 'aria-label': 'Move left', title: 'Move left', onclick: () => move(-1) }, '←'),
      h('button', { class: 'btn small icon', type: 'button', disabled: i === cat.boxes.length - 1, 'aria-label': 'Move right', title: 'Move right', onclick: () => move(1) }, '→'),
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn small icon danger', type: 'button', 'aria-label': `Remove ${box.title}`, title: 'Remove', onclick: () => removeBox(box, reload) }, '✕'),
    ),
  );
}

const catList = () => library.categories.map((c) => ({ id: c.id, name: c.name }));
const editBox = (box) => boxForm({ box, categories: catList(), onSaved: reload });
const addBox = (cat) => boxForm({ categoryId: cat.id, categories: catList(), onSaved: reload });
const newCategory = () => categoryForm({ onSaved: (id) => reload().then(() => scrollToSection(`cat-${id}`)) });

function categoryTools(cat, i) {
  const n = library.categories.length;
  const move = (delta) => {
    const ids = library.categories.map((c) => c.id);
    ids.splice(i + delta, 0, ids.splice(i, 1)[0]);
    api('/api/categories/order', { method: 'PUT', body: { ids } }).then(reload, (e) => toast(e.message));
  };
  return h('div', { class: 'cat-tools' },
    h('button', { class: 'btn small', type: 'button', onclick: () => categoryForm({ category: cat, onSaved: reload }) }, 'Rename'),
    h('button', { class: 'btn small icon', type: 'button', disabled: i === 0, 'aria-label': 'Move category up', title: 'Move up', onclick: () => move(-1) }, '↑'),
    h('button', { class: 'btn small icon', type: 'button', disabled: i === n - 1, 'aria-label': 'Move category down', title: 'Move down', onclick: () => move(1) }, '↓'),
    h('button', { class: 'btn small danger', type: 'button', onclick: async () => {
      if (!confirm(`Delete the category “${cat.name}”${cat.boxes.length ? ` and its ${cat.boxes.length} box${cat.boxes.length === 1 ? '' : 'es'}` : ''}? Watch progress is kept.`)) return;
      api(`/api/categories/${cat.id}`, { method: 'DELETE' }).then(reload, (e) => toast(e.message));
    } }, 'Delete'),
  );
}

function renderLibrary() {
  if (!library) return;
  document.body.classList.toggle('editing', editing);
  const cats = library.categories;
  const addTile = (cat) =>
    h('button', { type: 'button', class: 'add-tile', onclick: () => addBox(cat) }, h('span', { class: 'plus' }, '+'), h('span', {}, 'Add a box'), h('span', { class: 'add-hint' }, 'playlist, channel, course, video or your own list'));
  const sections = cats.map((c, i) =>
    h('section', { class: 'category', id: `cat-${c.id}`, 'aria-labelledby': `cat-h-${c.id}` },
      h('div', { class: 'category-head' },
        h('h2', { id: `cat-h-${c.id}` }, c.name),
        c.description ? h('p', {}, c.description) : null,
        editing ? categoryTools(c, i) : null,
      ),
      h('div', { class: 'grid' }, c.boxes.map((b) => boxCard(b, c)), editing || !c.boxes.length ? addTile(c) : null),
    ),
  );
  if (!cats.length) {
    sections.push(
      h('section', { class: 'onboard' },
        h('h2', {}, 'Start your library'),
        h('p', {}, 'Make a category, say “This semester”, “Long talks” or “Cooking”, and fill it with boxes: a YouTube playlist or channel, a video.ethz.ch course, a PeerTube channel, a single long video, or your own hand-picked list.'),
        h('p', {}, 'tube remembers where you stopped in every box, on every device you open with your token.'),
        h('button', { class: 'btn primary', type: 'button', onclick: newCategory }, '+ New category'),
      ),
    );
  } else if (editing) {
    sections.push(h('div', { class: 'add-category' }, h('button', { class: 'btn', type: 'button', onclick: newCategory }, '+ New category')));
  }
  $('categories').replaceChildren(...sections);
  updateActiveNav();
}

function setEditing(on) {
  editing = on;
  sessionStorage.setItem('tube:editing', on ? '1' : '0');
  $('edit-toggle').setAttribute('aria-pressed', String(on));
  $('edit-toggle').textContent = on ? '✓ Done editing' : '✎ Edit library';
  renderLibrary();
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

// ---------- session + boot ----------

function applySettings(settings) {
  document.body.dataset.thumbs = settings?.thumbnails || 'show';
}

async function boot() {
  let s;
  try {
    s = await api('/api/session');
  } catch (e) {
    $('gate').hidden = false;
    $('gate').replaceChildren(h('div', { class: 'gate-card' }, h('p', { class: 'gate-error' }, `Could not reach the server: ${e.message}`)));
    return;
  }
  if (!s.signedIn) {
    session = null;
    $('topbar').hidden = true;
    $('main').hidden = true;
    return showGate({ signup: s.signup, onDone: boot });
  }
  session = s;
  applySettings(s.settings);
  $('gate').hidden = true;
  $('topbar').hidden = false;
  $('main').hidden = false;
  setEditing(editing);
  renderSuggest();
  try {
    await loadLibrary();
    route();
  } catch (e) {
    if (e.status !== 401) $('categories').replaceChildren(h('p', { class: 'problems' }, `Could not load the library: ${e.message}`));
  }
}

/** The token stopped working (signed out here, deleted elsewhere): back to the gate. */
function signedOut() {
  if (!session) return;
  session = null;
  library = null;
  librarySig = '';
  clearTimeout(pollTimer);
  closeModal();
  if (isOpen()) closePlayer();
  $('categories').replaceChildren();
  $('topnav').replaceChildren();
  sessionStorage.removeItem('tube:suggested');
  boot();
}
window.addEventListener('tube:signedout', signedOut);

// Coming back to the tab (maybe after watching on another device): pick up the newest positions.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && session && !isOpen()) loadLibrary().catch(() => {});
});

$('edit-toggle').addEventListener('click', () => setEditing(!editing));
$('taste-open').addEventListener('click', () => openTaste({ onChange: () => loadLibrary() }));
$('settings-open').addEventListener('click', () =>
  openSettings({
    session,
    onChange: (settings) => {
      applySettings(settings);
      loadLibrary().catch(() => {});
    },
    onSignOut: signedOut,
  }),
);
boot();
