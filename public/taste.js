// "♥ Taste" drawer: your likes list (training data), blocked channels, and a look inside the model.
import { api, h, toast } from './util.js';

const $ = (id) => document.getElementById(id);
const MOODS = [
  ['silly', 'Silly'],
  ['essay', 'Video essay'],
  ['technical', 'Technical'],
  ['learn', 'Learn'],
];
const FEATURE_HELP = {
  bias: 'constant offset (does not change the order)',
  relevance: 'text similarity to your taste profile',
  channel: 'how much you like the channel (sampled)',
  mood: 'how well it matches the moods you asked for',
  freshness: 'how recent it is',
  novelty: 'a channel you have never interacted with',
  queue: 'it is in your watch-later playlist',
  resume: 'you started it and did not finish',
};

let opts = {};
let opener = null;

export function openTaste(o = {}) {
  opts = o;
  opener = document.activeElement;
  $('taste').hidden = false;
  document.body.classList.add('locked');
  $('taste-close').focus();
  render();
}

function closeTaste() {
  $('taste').hidden = true;
  if ($('player').hidden) document.body.classList.remove('locked');
  opener?.focus?.();
}

$('taste-close').addEventListener('click', closeTaste);
$('taste').addEventListener('click', (e) => e.target === $('taste') && closeTaste());
document.addEventListener('keydown', (e) => e.key === 'Escape' && !$('taste').hidden && closeTaste());

async function render() {
  const body = $('taste-body');
  body.replaceChildren(h('p', { class: 'hint' }, 'Loading…'));
  let likes, blocked, model;
  try {
    [likes, blocked, model] = await Promise.all([api('/api/likes'), api('/api/blocked'), api('/api/model')]);
  } catch (e) {
    body.replaceChildren(h('p', { class: 'hint' }, `Could not load: ${e.message}`));
    return;
  }
  body.replaceChildren(likesSection(likes), weightsSection(model), profileSection(model), blockedSection(blocked), dataSection(model));
}

// ---------- likes ----------

function likesSection(likes) {
  const moods = new Set();
  const input = h('input', { type: 'url', required: true, placeholder: 'Paste a YouTube / PeerTube / ETH channel or video link', 'aria-label': 'Channel or video link' });
  const add = async (e) => {
    e.preventDefault();
    try {
      const r = await api('/api/likes', { method: 'POST', body: { url: input.value.trim(), moods: [...moods] } });
      toast(r.kind === 'channel' ? 'Channel added: its new videos become candidates' : 'Video added as an example of what you like');
      render();
      opts.onChange?.();
    } catch (err) {
      toast(err.message);
    }
  };
  return h('section', {},
    h('h3', {}, 'Things you like'),
    h('p', { class: 'hint' }, 'Channels and videos you like. These are training data: a channel’s recent videos also become candidates for the suggestion box. Moods are optional defaults for that channel.'),
    h('form', { class: 'add-like', onsubmit: add },
      input,
      h('div', { class: 'row' },
        MOODS.map(([m, l]) => h('button', { type: 'button', class: 'chip tiny', 'aria-pressed': 'false', onclick: (e) => {
          moods.has(m) ? moods.delete(m) : moods.add(m);
          e.currentTarget.setAttribute('aria-pressed', String(moods.has(m)));
        } }, l)),
        h('span', { style: 'flex:1' }),
        h('button', { class: 'btn primary small', type: 'submit' }, 'Add'),
      ),
    ),
    h('ul', { class: 'list' }, likes.map((l) =>
      h('li', {},
        h('span', { class: 'tag' }, l.kind),
        h('div', { class: 'grow' },
          h('div', {}, l.title || l.url),
          h('div', { class: 'sub' }, [
            l.pending ? 'resolving…' : null,
            l.error ? `⚠ ${l.error}` : null,
            l.kind === 'channel' && l.count ? `${l.count} recent videos` : null,
            l.moods?.length ? l.moods.join(', ') : null,
            l.origin === 'config' ? 'from config.yml' : null,
          ].filter(Boolean).join(' · ')),
        ),
        l.origin === 'user'
          ? h('button', { class: 'btn ghost icon', type: 'button', 'aria-label': `Remove ${l.title || l.url}`, onclick: async () => {
              await api(`/api/likes/${l.id}`, { method: 'DELETE' });
              render();
              opts.onChange?.();
            } }, '✕')
          : null,
      ))),
  );
}

// ---------- model ----------

function weightsSection(m) {
  const max = Math.max(3, ...m.weights.map(Math.abs), ...m.prior.map(Math.abs));
  const bar = (v, color) => {
    const pct = (Math.abs(v) / max) * 50;
    return h('i', { style: `background:${color};${v >= 0 ? `left:50%;width:${pct}%` : `left:${50 - pct}%;width:${pct}%`}` });
  };
  return h('section', {},
    h('h3', {}, 'How suggestions are ranked'),
    h('p', { class: 'hint' },
      `Each candidate gets a score = Σ weight × feature. The weights start at the prior (grey) and are adjusted by what you pick, skip, finish and rate (amber). ${m.updates} learning step${m.updates === 1 ? '' : 's'} so far. One of the three cards is reserved for a channel you haven’t seen.`),
    h('table', { class: 'weights' },
      h('thead', {}, h('tr', {}, h('th', {}, 'Feature'), h('th', {}, ''), h('th', {}, 'prior'), h('th', {}, 'now'))),
      h('tbody', {}, m.features.map((f, i) =>
        h('tr', { title: FEATURE_HELP[f] },
          h('td', {}, f, h('div', { class: 'sub', style: 'color:var(--muted);font-size:12px' }, FEATURE_HELP[f])),
          h('td', {}, h('div', { class: 'bar' }, bar(m.prior[i], '#4a4f5a'), bar(m.weights[i], 'rgba(232,176,75,.8)'), h('span', { class: 'zero' }))),
          h('td', { class: 'num' }, m.prior[i].toFixed(2)),
          h('td', { class: 'num' }, m.weights[i].toFixed(2)),
        ))),
    ),
    h('div', { class: 'suggest-actions' },
      h('button', { class: 'btn small', type: 'button', onclick: async () => {
        if (!confirm('Reset the learned weights to the prior? Your likes, ratings and history stay.')) return;
        await api('/api/model/reset', { method: 'POST', body: {} });
        render();
      } }, 'Reset weights'),
    ),
  );
}

function profileSection(m) {
  return h('section', {},
    h('h3', {}, 'What your profile has picked up'),
    h('p', { class: 'hint' }, 'Strongest words in your taste profile (from likes, ratings and finished videos). Exploration searches are built from these.'),
    m.profileTerms.length ? h('div', { class: 'terms' }, m.profileTerms.map((t) => h('span', {}, t))) : h('p', { class: 'hint' }, 'Nothing yet: add likes or rate some videos.'),
    m.channels.top.length ? h('div', {},
      h('p', { class: 'hint', style: 'margin-top:14px' }, 'Channels by estimated liking (Beta mean):'),
      h('ul', { class: 'list' }, m.channels.top.map((c) =>
        h('li', {}, h('div', { class: 'grow' }, h('div', {}, c.title || c.key), h('div', { class: 'sub' }, `α ${c.a} · β ${c.b}`)), h('span', { class: 'tag' }, `${Math.round(c.mean * 100)}%`)))),
    ) : null,
  );
}

function blockedSection(blocked) {
  return h('section', {},
    h('h3', {}, 'Blocked channels'),
    blocked.length
      ? h('ul', { class: 'list' }, blocked.map((b) =>
          h('li', {}, h('div', { class: 'grow' }, h('div', {}, b.title || b.channelKey)),
            h('button', { class: 'btn small', type: 'button', onclick: async () => {
              await api(`/api/blocked/${encodeURIComponent(b.channelKey)}`, { method: 'DELETE' });
              render();
            } }, 'Unblock'))))
      : h('p', { class: 'hint' }, 'None. Use “🚫 Not this channel” in the player.'),
  );
}

function dataSection(m) {
  const o = m.pool.origins;
  return h('section', {},
    h('h3', {}, 'Candidates & data'),
    h('p', { class: 'hint' },
      `${m.pool.size} videos in the pool: ${o.queue || 0} watch-later, ${o.box || 0} from boxes, ${o.liked || 0} from liked channels, ${o.explore || 0} from exploration searches.`),
    m.exploreQueries.length ? h('p', { class: 'hint' }, `Exploring: ${m.exploreQueries.join(' · ')}`) : null,
    h('p', { class: 'hint' }, `Signals so far: ${Object.entries(m.events).map(([k, v]) => `${v} ${k}`).join(', ') || 'none'}.`),
    h('div', { class: 'suggest-actions' },
      h('a', { class: 'btn small', href: '/api/export', download: 'tube-export.json' }, '⬇ Export data (for the playground notebook)'),
      h('button', { class: 'btn small', type: 'button', onclick: async () => {
        const r = await api('/api/refresh', { method: 'POST', body: {} });
        toast(`Refreshing ${r.refreshing} sources in the background`);
      } }, '↻ Refresh all sources'),
    ),
  );
}
