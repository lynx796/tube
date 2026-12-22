// "⚙ Settings" drawer: your token, watch-later playlist, thumbnail style, data and sign-out.
import { api, h, toast } from './util.js';
import { copyButton, storageNote } from './gate.js';

const $ = (id) => document.getElementById(id);
let opts = {};
let opener = null;

/**
 * @param o { session, onChange(settings), onSignOut() }
 */
export function openSettings(o) {
  opts = o;
  opener = document.activeElement;
  $('settings').hidden = false;
  document.body.classList.add('locked');
  render();
  $('settings-close').focus();
}

function close() {
  $('settings').hidden = true;
  if ($('player').hidden) document.body.classList.remove('locked');
  opener?.focus?.();
}

$('settings-close').addEventListener('click', close);
$('settings').addEventListener('click', (e) => e.target === $('settings') && close());
document.addEventListener('keydown', (e) => e.key === 'Escape' && !$('settings').hidden && close());

function render() {
  const s = opts.session;
  $('settings-body').replaceChildren(tokenSection(s), queueSection(s.settings), thumbsSection(s.settings), dataSection(s));
}

function tokenSection(s) {
  if (s.mode === 'header') {
    return h('section', {}, h('h3', {}, 'Your library'), h('p', { class: 'hint' }, 'You are signed in through this site’s login, so there is no token to keep.'));
  }
  const code = h('code', { class: 'token masked' }, s.token);
  return h('section', {},
    h('h3', {}, 'Your token'),
    h('p', { class: 'hint' }, 'The key to your library. Paste it on another device to open the same library there. Keep it private: whoever has it can change your library.'),
    h('div', { class: 'token-row' },
      code,
      h('button', { class: 'btn small', type: 'button', onclick: (e) => {
        const hidden = code.classList.toggle('masked');
        e.currentTarget.textContent = hidden ? 'Show' : 'Hide';
      } }, 'Show'),
      copyButton(s.token),
    ),
  );
}

function queueSection(settings) {
  const input = h('input', { type: 'url', value: settings.queue || '', placeholder: 'https://www.youtube.com/playlist?list=…', 'aria-label': 'Watch-later playlist link' });
  return h('section', {},
    h('h3', {}, 'Watch-later playlist'),
    h('p', { class: 'hint' },
      'YouTube’s own “Watch later” can’t be read without logging in. Instead, make a playlist on YouTube, set it to ',
      h('strong', {}, 'Unlisted'),
      ', save videos to it and paste its link here. Its videos get priority in “Pick something”. It is re-read every 2 hours.'),
    h('form', { class: 'inline-form', onsubmit: async (e) => {
      e.preventDefault();
      try {
        const next = await api('/api/settings', { method: 'PUT', body: { queue: input.value.trim() } });
        saved(next, input.value.trim() ? 'Watch-later playlist saved' : 'Watch-later playlist removed');
      } catch (err) {
        toast(err.message);
      }
    } }, input, h('button', { class: 'btn small primary', type: 'submit' }, 'Save')),
  );
}

const THUMBS = [
  ['show', 'Show', 'normal thumbnails'],
  ['muted', 'Muted', 'greyscale and dimmed'],
  ['hide', 'Hide', 'titles only'],
];

function thumbsSection(settings) {
  return h('section', {},
    h('h3', {}, 'Thumbnails'),
    h('p', { class: 'hint' }, 'Thumbnails are designed to grab you. Muting or hiding them lets you choose by title and by what you meant to watch.'),
    h('div', { class: 'seg', role: 'group', 'aria-label': 'Thumbnails' }, THUMBS.map(([v, label, hint]) =>
      h('button', { type: 'button', title: hint, 'aria-pressed': String(settings.thumbnails === v), onclick: async () => {
        try {
          saved(await api('/api/settings', { method: 'PUT', body: { thumbnails: v } }));
        } catch (err) {
          toast(err.message);
        }
      } }, label))),
  );
}

function saved(next, message) {
  opts.session.settings = next;
  opts.onChange?.(next);
  if (message) toast(message);
  render();
}

function dataSection(s) {
  return h('section', {},
    h('h3', {}, 'Your data'),
    storageNote(),
    h('div', { class: 'suggest-actions' },
      h('a', { class: 'btn small', href: '/api/export', download: 'tube-export.json' }, '⬇ Export everything (JSON)'),
      s.mode === 'token'
        ? h('button', { class: 'btn small', type: 'button', onclick: async () => {
            if (!confirm('Sign out on this device? You need your token to come back.')) return;
            await api('/api/session', { method: 'DELETE' }).catch(() => {});
            close();
            opts.onSignOut?.();
          } }, 'Sign out on this device')
        : null,
      h('button', { class: 'btn small danger', type: 'button', onclick: async () => {
        if (!confirm('Delete your whole library from this server: categories, progress, likes, history and weights? This cannot be undone.')) return;
        if (prompt('Type DELETE to confirm.') !== 'DELETE') return;
        try {
          await api('/api/account', { method: 'DELETE' });
          close();
          opts.onSignOut?.();
        } catch (err) {
          toast(err.message);
        }
      } }, 'Delete my library'),
    ),
  );
}
