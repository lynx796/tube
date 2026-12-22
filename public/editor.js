// Editing the library: a small modal with the category form and the box form.
import { api, h, toast } from './util.js';

const $ = (id) => document.getElementById(id);
let opener = null;

const MOODS = [
  ['silly', 'Silly'],
  ['essay', 'Video essay'],
  ['technical', 'Technical'],
  ['learn', 'Learn'],
];

export function openModal(title, ...content) {
  opener = document.activeElement;
  $('modal-title').textContent = title;
  $('modal-body').replaceChildren(...content);
  $('modal').hidden = false;
  document.body.classList.add('locked');
  $('modal-body').querySelector('input:not([type=checkbox]), textarea, select')?.focus();
}

export function closeModal() {
  if ($('modal').hidden) return;
  $('modal').hidden = true;
  $('modal-body').replaceChildren();
  if ($('player').hidden && $('taste').hidden && $('settings').hidden) document.body.classList.remove('locked');
  opener?.focus?.();
}

$('modal-close').addEventListener('click', closeModal);
$('modal').addEventListener('mousedown', (e) => e.target === $('modal') && closeModal());
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('modal').hidden) {
    e.stopImmediatePropagation();
    closeModal();
  }
}, true);

const field = (label, control, hint) =>
  h('label', { class: 'field' }, h('span', { class: 'field-label' }, label), control, hint ? h('span', { class: 'field-hint' }, hint) : null);

/** Runs an API call from a form: disables the submit button, shows errors in the form. */
function submitting(form, error, fn) {
  return async (e) => {
    e.preventDefault();
    const btn = form.querySelector('button[type=submit]');
    btn.disabled = true;
    error.textContent = '';
    try {
      await fn();
    } catch (err) {
      error.textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  };
}

// ---------- categories ----------

/**
 * @param o { category?, onSaved(id) }
 */
export function categoryForm({ category, onSaved }) {
  const name = h('input', { type: 'text', required: true, maxlength: 80, value: category?.name || '', placeholder: 'e.g. Courses this semester' });
  const description = h('input', { type: 'text', maxlength: 300, value: category?.description || '', placeholder: 'optional' });
  const error = h('p', { class: 'form-error', role: 'alert' });
  const form = h('form', { class: 'form' },
    field('Name', name),
    field('Description', description),
    error,
    h('div', { class: 'form-actions' },
      h('button', { class: 'btn ghost', type: 'button', onclick: closeModal }, 'Cancel'),
      h('button', { class: 'btn primary', type: 'submit' }, category ? 'Save' : 'Add category'),
    ),
  );
  form.addEventListener('submit', submitting(form, error, async () => {
    const body = { name: name.value, description: description.value };
    let id = category?.id;
    if (category) await api(`/api/categories/${category.id}`, { method: 'PATCH', body });
    else id = (await api('/api/categories', { method: 'POST', body })).id;
    closeModal();
    onSaved?.(id);
  }));
  openModal(category ? 'Rename category' : 'New category', form);
}

// ---------- boxes ----------

/**
 * @param o { box?, categoryId, categories: [{ id, name }], onSaved() }
 * box.edit is what the server sends: { source | videos, title, description, order, limit, moods, sequential, player, auth }
 */
export function boxForm({ box, categoryId, categories, onSaved }) {
  const e = box?.edit || {};
  let kind = e.videos ? 'list' : 'link';

  const source = h('input', { type: 'url', value: e.source || '', placeholder: 'https://…', spellcheck: 'false' });
  const videos = h('textarea', { rows: 6, spellcheck: 'false', placeholder: 'https://youtu.be/…\nhttps://video.ethz.ch/!v/…' }, (e.videos || []).join('\n'));
  const title = h('input', { type: 'text', maxlength: 200, value: e.title || '' });
  const category = h('select', {}, categories.map((c) => h('option', { value: c.id, selected: c.id === (box?.categoryId || categoryId) }, c.name)));
  const description = h('input', { type: 'text', maxlength: 1000, value: e.description || '', placeholder: 'optional: replaces the source’s description' });
  const order = h('select', {},
    [['source', 'As the source lists them'], ['oldest', 'Oldest first'], ['newest', 'Newest first']].map(([v, l]) => h('option', { value: v, selected: (e.order || 'source') === v }, l)));
  const limit = h('input', { type: 'number', min: 1, max: 300, value: e.limit ?? '', placeholder: 'all (up to 200)' });
  const moods = new Set(e.moods || []);
  const moodChips = h('div', { class: 'chips' }, MOODS.map(([m, l]) =>
    h('button', { type: 'button', class: 'chip tiny', 'aria-pressed': String(moods.has(m)), onclick: (ev) => {
      moods.has(m) ? moods.delete(m) : moods.add(m);
      ev.currentTarget.setAttribute('aria-pressed', String(moods.has(m)));
    } }, l)));
  const sequential = h('select', {},
    [['', 'Automatic (yes for ETH courses)'], ['true', 'Only the next unwatched video'], ['false', 'Any video in the box']].map(([v, l]) =>
      h('option', { value: v, selected: String(e.sequential ?? '') === v }, l)));
  const player = h('select', {},
    [['native', 'tube’s player (speed, slides/camera)'], ['embed', 'video.ethz.ch’s own player']].map(([v, l]) => h('option', { value: v, selected: (e.player || 'native') === v }, l)));
  const authUser = h('input', { type: 'text', autocomplete: 'off', value: e.auth?.user || '' });
  const authPw = h('input', { type: 'password', autocomplete: 'new-password', placeholder: e.auth?.hasPassword ? 'saved (leave empty to keep)' : '' });
  const authClear = e.auth ? h('label', { class: 'check' }, h('input', { type: 'checkbox' }), ' Remove saved course login') : null;

  const linkFields = h('div', {},
    field('Link', source, 'A YouTube playlist, channel (…/@name/videos) or video; a video.ethz.ch course page, series or video; a PeerTube channel, playlist or video.'),
  );
  const listFields = h('div', {}, field('Video links', videos, 'One per line, from any of the supported sites. Plays in this order.'));
  const titleField = field('Title', title, '');
  const sync = () => {
    linkFields.hidden = kind !== 'link';
    listFields.hidden = kind !== 'list';
    source.required = kind === 'link';
    videos.required = kind === 'list';
    title.required = kind === 'list';
    title.placeholder = kind === 'list' ? 'needed for a list' : 'optional: replaces the source’s title';
    for (const b of kindSeg.children) b.setAttribute('aria-pressed', String(b.dataset.kind === kind));
  };
  const kindSeg = h('div', { class: 'seg', role: 'group', 'aria-label': 'Kind of box' },
    h('button', { type: 'button', 'data-kind': 'link', onclick: () => ((kind = 'link'), sync()) }, 'One link'),
    h('button', { type: 'button', 'data-kind': 'list', onclick: () => ((kind = 'list'), sync()) }, 'Hand-picked list'),
  );

  const error = h('p', { class: 'form-error', role: 'alert' });
  const form = h('form', { class: 'form' },
    kindSeg,
    linkFields,
    listFields,
    titleField,
    categories.length > 1 ? field('Category', category) : null,
    h('details', { class: 'more', open: !!(e.limit || e.moods?.length || e.order !== 'source' && e.order || e.sequential != null || e.auth || e.player === 'embed') || undefined },
      h('summary', {}, 'More options'),
      field('Description', description),
      h('div', { class: 'field-row' }, field('Order', order), field('Only the first', limit, 'videos')),
      field('Moods for “Pick something”', moodChips, 'Default moods for this box’s videos. Leave empty to let tube guess from titles.'),
      field('In suggestions', sequential, 'For courses and series you watch in order.'),
      h('fieldset', { class: 'eth' },
        h('legend', {}, 'video.ethz.ch only'),
        field('Player', player),
        h('div', { class: 'field-row' }, field('Course username', authUser), field('Course password', authPw)),
        authClear,
        h('p', { class: 'field-hint' }, 'Only for password-protected courses (the course’s own login from the lecturer, not your ETH account). It is stored on this server, unencrypted, so the server can load the course for you.'),
      ),
    ),
    error,
    h('div', { class: 'form-actions' },
      box ? h('button', { class: 'btn danger', type: 'button', onclick: () => removeBox(box, onSaved) }, 'Remove box') : null,
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn ghost', type: 'button', onclick: closeModal }, 'Cancel'),
      h('button', { class: 'btn primary', type: 'submit' }, box ? 'Save' : 'Add box'),
    ),
  );
  sync();

  form.addEventListener('submit', submitting(form, error, async () => {
    const removeAuth = authClear?.querySelector('input').checked;
    const body = {
      ...(kind === 'link' ? { source: source.value.trim() } : { videos: videos.value.split(/\s+/).map((s) => s.trim()).filter(Boolean) }),
      title: title.value,
      description: description.value,
      order: order.value,
      limit: limit.value || null,
      moods: [...moods],
      sequential: sequential.value === '' ? null : sequential.value === 'true',
      player: player.value,
      auth: removeAuth ? null : authUser.value || authPw.value || e.auth ? { user: authUser.value, password: authPw.value } : null,
      categoryId: category.value || categoryId,
    };
    if (box) await api(`/api/boxes/${box.id}`, { method: 'PUT', body });
    else await api(`/api/categories/${category.value || categoryId}/boxes`, { method: 'POST', body });
    closeModal();
    toast(box ? 'Box saved' : 'Box added: its videos load in the background');
    onSaved?.();
  }));
  openModal(box ? `Edit “${box.title}”` : 'Add a box', form);
}

export async function removeBox(box, onSaved) {
  if (!confirm(`Remove “${box.title}” from your library? Your watch progress for its videos is kept.`)) return;
  try {
    await api(`/api/boxes/${box.id}`, { method: 'DELETE' });
    closeModal();
    toast('Box removed');
    onSaved?.();
  } catch (err) {
    toast(err.message);
  }
}
