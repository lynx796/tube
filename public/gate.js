// First visit / signed out: generate a session token, or paste one you already have.
import { api, h } from './util.js';

const $ = (id) => document.getElementById(id);

/** What the server keeps, said the same way on the gate and in Settings. */
export function storageNote() {
  return h('div', { class: 'storage-note' },
    h('p', {}, h('strong', {}, 'Stored on this server'), ', filed under a hash of your token: your categories and boxes, watch progress, likes, ratings, blocked channels, suggestion history, learned ranking weights and settings. ',
      'The token itself is not stored on the server. This browser keeps it in a cookie so you don’t have to paste it again.'),
    h('p', {}, 'Anyone with your token can open and change your library. There is no email and no password reset: if you lose the token, the library is gone.'),
    h('p', {}, 'The server fetches video lists from YouTube, video.ethz.ch and PeerTube. Playing a YouTube video loads YouTube’s privacy-enhanced player in your browser.'),
  );
}

/**
 * @param o { signup: 'open'|'code'|'closed', onDone() }
 */
export function showGate({ signup, onDone }) {
  const gate = $('gate');
  gate.hidden = false;
  const error = h('p', { class: 'gate-error', role: 'alert' });
  const fail = (e) => (error.textContent = e.message);

  const code = signup === 'code' ? h('input', { type: 'text', autocomplete: 'off', placeholder: 'Signup code', 'aria-label': 'Signup code', required: true }) : null;
  const create = h('form', { class: 'gate-form', onsubmit: async (e) => {
    e.preventDefault();
    error.textContent = '';
    try {
      const r = await api('/api/session/new', { method: 'POST', body: { code: code?.value } });
      showToken(r.token);
    } catch (err) {
      fail(err);
    }
  } },
    code,
    h('button', { class: 'btn primary', type: 'submit' }, 'Generate my token'),
  );

  const pasted = h('input', { type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: 'tube_…', 'aria-label': 'Your token', required: true });
  const signIn = h('form', { class: 'gate-form', onsubmit: async (e) => {
    e.preventDefault();
    error.textContent = '';
    try {
      await api('/api/session', { method: 'POST', body: { token: pasted.value.trim() } });
      finish();
    } catch (err) {
      fail(err);
    }
  } },
    pasted,
    h('button', { class: 'btn', type: 'submit' }, 'Open my library'),
  );

  gate.replaceChildren(
    h('div', { class: 'gate-card' },
      h('h1', {}, 'Your own calm video library'),
      h('p', { class: 'gate-lead' }, 'Courses, playlists and channels you chose, sorted into your own categories. Nothing autoplays, there is no endless feed, and when you want something new you ask for three suggestions.'),
      h('section', {},
        h('h2', {}, 'New here?'),
        signup === 'closed'
          ? h('p', { class: 'hint' }, 'Creating new libraries is switched off on this server. If you already have a token, paste it below.')
          : h('div', {},
              h('p', { class: 'hint' }, 'Your library is tied to a token: a long random key that you keep. No account, no email.'),
              create),
      ),
      h('section', {},
        h('h2', {}, 'Already have a token?'),
        h('p', { class: 'hint' }, 'Paste it to open your library on this device.'),
        signIn,
      ),
      error,
      storageNote(),
    ),
  );
  (code || pasted).focus();

  function showToken(token) {
    const box = h('code', { class: 'token' }, token);
    const saved = h('input', { type: 'checkbox', id: 'gate-saved' });
    const go = h('button', { class: 'btn primary', type: 'button', disabled: true, onclick: finish }, 'Open my library');
    saved.addEventListener('change', () => (go.disabled = !saved.checked));
    gate.replaceChildren(
      h('div', { class: 'gate-card' },
        h('h1', {}, 'This is your token'),
        h('p', { class: 'gate-lead' }, 'Save it somewhere safe, like a password manager. You need it to open your library on another device or browser, and it can’t be recovered.'),
        h('div', { class: 'token-row' }, box, copyButton(token)),
        h('label', { class: 'check' }, saved, ' I’ve saved my token'),
        h('div', { class: 'suggest-actions' }, go),
        storageNote(),
      ),
    );
    go.scrollIntoView({ block: 'nearest' });
  }

  function finish() {
    gate.hidden = true;
    gate.replaceChildren();
    onDone();
  }
}

export function copyButton(text) {
  return h('button', { class: 'btn small', type: 'button', onclick: async (e) => {
    const b = e.currentTarget;
    try {
      await navigator.clipboard.writeText(text);
      b.textContent = '✓ Copied';
    } catch {
      // No clipboard permission: select the text so ⌘C works.
      const code = b.parentElement.querySelector('code');
      if (code) getSelection().selectAllChildren(code);
      b.textContent = 'Press ⌘C / Ctrl+C';
    }
    setTimeout(() => (b.textContent = 'Copy'), 2500);
  } }, 'Copy');
}
