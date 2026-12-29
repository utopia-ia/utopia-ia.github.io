// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
// «Galería» and «Documentos»: everything Elffuss keeps in this browser (IndexedDB «elffuss-media», media-tools.js),
// in one sheet with two tabs, opened from the menu, the phone's Apps sheet and the card of what was just made.
//
//   Galería           the photos, videos and audio: the person's own (attached, uploaded) and what Elffuss made, newest
//                     first, by day; a filter by kind when there is more than one (the owner, 19-dic: «he subido fotos que
//                     salen en documentos pero no en galería»: a gallery is where one's photos are, as a phone's Photos)
//   Documentos        the documents: attached, uploaded here, or written by Elffuss; voice notes are messages, not files
//
// An item opens big, with what can be done with it: use it in the chat (it goes above the box, as an attachment),
// download, share (where the browser can share a file), go to its conversation, and delete (asked once, in place).
// Nothing leaves the device: the sheet only reads and deletes what this browser keeps. The product passes its hooks:
//
//   createLibrary({ lang, use(rec), goTo(chatId, mediaId), chatTitle(chatId), upload(files), central() })
//
// The sheet is built here, once, into a <dialog> the page gives (or one made here), and painted again on each open.
import { listMedia, getMedia, deleteMedia, mediaUrl, downloadName } from './media-tools.js';

const TEXT = {
  en: {
    gallery: 'Gallery', docs: 'Documents', close: 'Close', back: 'Back', all: 'All',
    kinds: { image: 'Pictures', video: 'Videos', audio: 'Audio' },
    kind1: { image: 'Picture', video: 'Video', audio: 'Audio', doc: 'Document' },
    galleryEmpty: 'Nothing yet. The photos and videos you attach are kept here, and what Elffuss makes for you: ask it for a picture, a video or some music.',
    galleryTry: ['Make a picture of a lighthouse at sunset', 'Make a short video of waves on a beach', 'Make calm music to study to'],
    docsEmpty: 'The documents you attach with «+» are kept here, and so is what Elffuss writes for you.',
    upload: 'Upload a document', uploading: 'Reading…', uploadFailed: (n) => `«${n}» could not be read.`,
    today: 'Today', yesterday: 'Yesterday', week: 'This week', earlier: 'Earlier',
    use: 'Use in the chat', download: 'Download', share: 'Share', goTo: 'Go to the chat', del: 'Delete',
    delAsk: 'Delete it from this browser? It goes from the Gallery and from its chat.',
    delYes: 'Delete', delNo: 'Cancel', gone: 'This is no longer in this browser.',
    central: 'Made by your Central', here: 'Made on this device', attached: 'Attached', uploaded: 'Uploaded here', written: 'Written by Elffuss',
    inChat: (t) => `In «${t}»`, pages: (n) => `${n} pages`, count: (n) => `${n}`,
    note: 'Kept only in this browser. Nothing is uploaded.',
    useShort: 'Use', downloadShort: 'Save', goToShort: 'Its chat', seeDesc: 'See description', hideDesc: 'Hide description',
    viewText: 'What Elffuss reads from it',
  },
  es: {
    gallery: 'Galería', docs: 'Documentos', close: 'Cerrar', back: 'Volver', all: 'Todo',
    kinds: { image: 'Imágenes', video: 'Vídeos', audio: 'Audio' },
    kind1: { image: 'Imagen', video: 'Vídeo', audio: 'Audio', doc: 'Documento' },
    galleryEmpty: 'Aún no hay nada. Aquí se guardan las fotos y vídeos que adjuntas y lo que Elffuss hace para ti: pídele una imagen, un vídeo o música.',
    galleryTry: ['Hazme una imagen de un faro al atardecer', 'Hazme un vídeo corto de olas en la playa', 'Hazme música tranquila para estudiar'],
    docsEmpty: 'Aquí se guardan los documentos que adjuntas con el «+» y lo que Elffuss escribe para ti.',
    upload: 'Subir un documento', uploading: 'Leyendo…', uploadFailed: (n) => `No se ha podido leer «${n}».`,
    today: 'Hoy', yesterday: 'Ayer', week: 'Esta semana', earlier: 'Antes',
    use: 'Usar en el chat', download: 'Descargar', share: 'Compartir', goTo: 'Ir a la conversación', del: 'Borrar',
    delAsk: '¿Borrarlo de este navegador? Desaparece de la Galería y de su conversación.',
    delYes: 'Borrar', delNo: 'Cancelar', gone: 'Esto ya no está en este navegador.',
    central: 'Hecho por tu Central', here: 'Hecho en este dispositivo', attached: 'Adjuntado', uploaded: 'Subido aquí', written: 'Escrito por Elffuss',
    inChat: (t) => `En «${t}»`, pages: (n) => `${n} páginas`, count: (n) => `${n}`,
    note: 'Se guarda solo en este navegador. No se sube nada.',
    useShort: 'Usar', downloadShort: 'Guardar', goToShort: 'Conversación', seeDesc: 'Ver descripción', hideDesc: 'Ocultar descripción',
    viewText: 'Lo que Elffuss lee de él',
  },
};

const NS = 'http://www.w3.org/2000/svg';
const DAY = 86400000;

/** An element with a class and a text. */
function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}
/** An icon of the page's sprite (#i-…). */
function icon(id, cls = 'ic') {
  const s = document.createElementNS(NS, 'svg');
  s.setAttribute('class', cls);
  s.setAttribute('aria-hidden', 'true');
  const u = document.createElementNS(NS, 'use');
  u.setAttribute('href', `#${id}`);
  s.append(u);
  return s;
}
function button(cls, text, ic) {
  const b = el('button', cls);
  b.type = 'button';
  if (ic) b.append(icon(ic));
  if (text) b.append(el('span', null, text));
  return b;
}

/** Which tab an item belongs to: 'gallery', 'docs' or null (a voice note, which is a message). */
export function shelfOf(rec) {
  if (!rec || rec.source === 'voice') return null;
  if (rec.kind === 'doc') return 'docs';
  return ['image', 'video', 'audio'].includes(rec.kind) ? 'gallery' : null;
}

/** The day group of a time: 'today', 'yesterday', 'week', or a month («diciembre de 2026»). */
export function dayGroup(at, now = Date.now(), lang = 'es') {
  const d0 = new Date(now); d0.setHours(0, 0, 0, 0);
  const start = d0.getTime();
  if (at >= start) return { key: 'today' };
  if (at >= start - DAY) return { key: 'yesterday' };
  if (at >= start - 6 * DAY) return { key: 'week' };
  const d = new Date(at);
  const label = new Intl.DateTimeFormat(lang === 'es' ? 'es-ES' : 'en-GB', { month: 'long', year: 'numeric' }).format(d);
  return { key: `m-${d.getFullYear()}-${d.getMonth()}`, label: label.charAt(0).toUpperCase() + label.slice(1) };
}

/** A file's size as a person reads it: «850 B», «12 KB», «3,4 MB», «1,2 GB». */
export function sizeOf(bytes, lang = 'es') {
  const n = Number(bytes) || 0;
  const f = (v, d) => new Intl.NumberFormat(lang === 'es' ? 'es-ES' : 'en-GB', { maximumFractionDigits: d }).format(v);
  if (n < 1000) return `${f(n, 0)} B`;
  if (n < 1e6) return `${f(n / 1e3, 0)} KB`;
  if (n < 1e9) return `${f(n / 1e6, n < 1e7 ? 1 : 0)} MB`;
  return `${f(n / 1e9, 1)} GB`;
}

const clock = (s) => { const t = Math.max(0, Math.round(s || 0)); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`; };
const iOS = () => /iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

/**
 * @param {{ lang: () => 'es'|'en', use: (rec: object) => void|Promise<void>, goTo: (chatId: string, mediaId: string) => void|Promise<void>,
 *   chatTitle: (chatId: string) => Promise<string|null>, upload?: (files: File[]) => Promise<string[]>, ask?: (text: string) => void,
 *   dialog?: HTMLDialogElement, onChange?: () => void }} hooks
 *   `upload` keeps the files with no chat and answers the names it could not read; `ask` puts a suggestion in the box.
 */
export function createLibrary(hooks) {
  const words = () => TEXT[hooks.lang() === 'es' ? 'es' : 'en'];
  const dlg = hooks.dialog || document.body.appendChild(Object.assign(document.createElement('dialog'), { className: 'lib' }));
  dlg.classList.add('lib');
  dlg.setAttribute('aria-labelledby', 'lib-tab-gallery');
  let tab = 'gallery';
  let filter = 'all';
  let items = [];
  let viewing = null;      // the id open big, or null
  let opener = null;       // what had the focus before the sheet opened
  // In the page, not in the sheet (which is painted again): Safari opens no file picker for an input out of the page.
  const picker = Object.assign(document.createElement('input'), { type: 'file', multiple: true, hidden: true, className: 'lib-picker' });
  document.body.append(picker);
  picker.addEventListener('change', async () => {
    const files = [...picker.files];
    picker.value = '';
    if (!files.length || !hooks.upload) return;
    const note = dlg.querySelector('.lib-upload-state');
    if (note) note.textContent = words().uploading;
    let failed = [];
    try { failed = (await hooks.upload(files)) || []; } catch { failed = files.map((f) => f.name); }
    await paint();
    const after = dlg.querySelector('.lib-upload-state');
    if (after && failed.length) after.textContent = failed.map((n) => words().uploadFailed(n)).join(' ');
  });

  dlg.addEventListener('click', (e) => { if (e.target === dlg) close(); });
  dlg.addEventListener('close', () => {
    viewing = null;
    for (const v of dlg.querySelectorAll('video, audio')) v.pause();
    opener?.focus?.({ preventScroll: true });
  });
  dlg.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && viewing) { e.preventDefault(); showList(); return; }
    if (!viewing || !['ArrowLeft', 'ArrowRight'].includes(e.key) || /^(INPUT|TEXTAREA|VIDEO|AUDIO)$/.test(e.target.tagName)) return;
    const list = visible();
    const i = list.findIndex((r) => r.id === viewing);
    const next = list[i + (e.key === 'ArrowRight' ? 1 : -1)];
    if (next) { e.preventDefault(); view(next.id); }
  });

  /** The items of the open tab, with the gallery's filter. */
  function visible() {
    return items.filter((r) => shelfOf(r) === tab && (tab !== 'gallery' || filter === 'all' || r.kind === filter));
  }

  async function load() {
    items = await listMedia().catch(() => []);
    return items;
  }

  /** How many items each tab has (for the menu). */
  async function counts() {
    const all = await listMedia().catch(() => []);
    return { gallery: all.filter((r) => shelfOf(r) === 'gallery').length, docs: all.filter((r) => shelfOf(r) === 'docs').length };
  }

  function head() {
    const w = words();
    const h = el('header', 'lib-head');
    const tabs = el('div', 'lib-tabs');
    tabs.setAttribute('role', 'tablist');
    for (const k of ['gallery', 'docs']) {
      const b = el('button', 'lib-tab');
      b.type = 'button';
      b.id = `lib-tab-${k}`;
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', String(tab === k));
      b.setAttribute('aria-controls', 'lib-panel');
      b.tabIndex = tab === k ? 0 : -1;
      b.dataset.tab = k;
      b.append(icon(k === 'gallery' ? 'i-image' : 'i-doc'), el('span', 'lib-tab-name', k === 'gallery' ? w.gallery : w.docs));
      const n = items.filter((r) => shelfOf(r) === k).length;
      if (n) b.append(el('span', 'lib-n', w.count(n)));
      b.addEventListener('click', () => { if (tab !== k) { tab = k; filter = 'all'; showList(); } });
      b.addEventListener('keydown', (e) => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        e.preventDefault();
        tab = tab === 'gallery' ? 'docs' : 'gallery';
        filter = 'all';
        showList();
        dlg.querySelector(`#lib-tab-${tab}`)?.focus();
      });
      tabs.append(b);
    }
    const x = button('icon-btn lib-close', null, 'i-close');
    x.setAttribute('aria-label', w.close);
    x.addEventListener('click', close);
    h.append(tabs, x);
    return h;
  }

  function tile(rec) {
    const w = words();
    const b = el('button', `lib-tile is-${rec.kind}`);
    b.type = 'button';
    b.dataset.id = rec.id;
    const label = rec.name && rec.name !== rec.id ? rec.name : w.kind1[rec.kind];
    b.setAttribute('aria-label', `${w.kind1[rec.kind]}: ${label}`);
    if (rec.kind === 'image') {
      const im = el('img');
      im.alt = '';
      im.loading = 'lazy';
      im.decoding = 'async';
      mediaUrl(rec.id).then((u) => { if (u) im.src = u; });
      b.append(im);
    } else if (rec.kind === 'video') {
      const v = el('video');
      v.muted = true; v.playsInline = true; v.preload = 'metadata';
      v.setAttribute('aria-hidden', 'true');
      v.tabIndex = -1;
      // A first frame to show: Safari draws nothing for a video it has not played unless it is asked for a moment in it.
      mediaUrl(rec.id).then((u) => { if (u) v.src = `${u}#t=0.1`; });
      b.append(v, el('span', 'lib-badge', rec.meta?.seconds ? `▶ ${clock(rec.meta.seconds)}` : '▶'));
    } else {
      const s = el('span', 'lib-audio');
      s.append(icon('i-audio'), el('span', 'lib-audio-name', label));
      b.append(s);
      if (rec.meta?.seconds) b.append(el('span', 'lib-badge', clock(rec.meta.seconds)));
    }
    b.addEventListener('click', () => view(rec.id));
    return b;
  }

  function docRow(rec) {
    const w = words();
    const b = el('button', 'lib-row');
    b.type = 'button';
    b.dataset.id = rec.id;
    const thumb = el('span', `lib-row-ic is-${rec.kind}`);
    if (rec.kind === 'image') {
      const im = el('img');
      im.alt = '';
      im.loading = 'lazy';
      mediaUrl(rec.id).then((u) => { if (u) im.src = u; });
      thumb.append(im);
    } else thumb.append(icon(rec.kind === 'video' ? 'i-video' : rec.kind === 'audio' ? 'i-audio' : 'i-doc'));
    const txt = el('span', 'lib-row-txt');
    txt.append(el('span', 'lib-row-name', rec.name || rec.id));
    const bits = [ext(rec), rec.meta?.pages ? w.pages(rec.meta.pages) : '', rec.size ? sizeOf(rec.size, hooks.lang()) : '', when(rec.created)].filter(Boolean);
    txt.append(el('span', 'lib-row-meta', bits.join(' · ')));
    b.append(thumb, txt, icon('i-arrow', 'ic lib-row-go'));
    b.addEventListener('click', () => view(rec.id));
    return b;
  }

  const ext = (rec) => {
    const m = /\.([a-z0-9]{1,5})$/i.exec(rec.name || '');
    if (m) return m[1].toUpperCase();
    return rec.mime === 'text/markdown' ? 'MD' : words().kind1[rec.kind];
  };
  const when = (at) => {
    const g = dayGroup(at, Date.now(), hooks.lang());
    const loc = hooks.lang() === 'es' ? 'es-ES' : 'en-GB';
    const hm = new Intl.DateTimeFormat(loc, { hour: '2-digit', minute: '2-digit' }).format(at);
    if (g.key === 'today') return `${words().today}, ${hm}`;
    if (g.key === 'yesterday') return `${words().yesterday}, ${hm}`;
    return new Intl.DateTimeFormat(loc, { day: 'numeric', month: 'short', ...(new Date(at).getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}) }).format(at);
  };

  function filters() {
    const w = words();
    const kinds = ['image', 'video', 'audio'].filter((k) => items.some((r) => shelfOf(r) === 'gallery' && r.kind === k));
    if (kinds.length < 2) return null;
    const row = el('div', 'lib-filters');
    row.setAttribute('role', 'group');
    for (const k of ['all', ...kinds]) {
      const b = button('lib-chip', k === 'all' ? w.all : w.kinds[k]);
      b.setAttribute('aria-pressed', String(filter === k));
      b.dataset.filter = k;
      b.addEventListener('click', () => { filter = k; showList(); });
      row.append(b);
    }
    return row;
  }

  function empty() {
    const w = words();
    const box = el('div', 'lib-empty');
    box.append(icon(tab === 'gallery' ? 'i-image' : 'i-doc', 'ic lib-empty-ic'));
    box.append(el('p', null, tab === 'gallery' ? w.galleryEmpty : w.docsEmpty));
    if (tab === 'gallery') {
      const tries = el('div', 'lib-tries');
      for (const s of w.galleryTry) {
        const b = button('lib-chip lib-try', s);
        b.addEventListener('click', () => { close(); hooks.ask?.(s); });
        tries.append(b);
      }
      box.append(tries);
    } else if (hooks.upload) box.append(uploadButton());
    return box;
  }

  function uploadButton() {
    const w = words();
    const wrap = el('div', 'lib-upload');
    const b = button('btn lib-upload-btn', w.upload, 'i-plus');
    b.addEventListener('click', () => picker.click());
    wrap.append(b, el('span', 'lib-upload-state'));
    wrap.lastChild.setAttribute('aria-live', 'polite');
    return wrap;
  }

  /** The list of the open tab. */
  function showList() {
    viewing = null;
    for (const v of dlg.querySelectorAll('.lib-view video, .lib-view audio')) v.pause();
    const w = words();
    const panel = el('div', 'lib-panel');
    panel.id = 'lib-panel';
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', `lib-tab-${tab}`);
    const list = visible();
    if (tab === 'gallery') { const f = filters(); if (f) panel.append(f); }
    if (tab === 'docs' && hooks.upload && list.length) panel.append(uploadButton());
    if (!list.length) panel.append(empty());
    else {
      let group = null, grid = null;
      for (const rec of list) {
        const g = dayGroup(rec.created, Date.now(), hooks.lang());
        if (!group || group !== g.key) {
          group = g.key;
          const sec = el('section', 'lib-day');
          sec.append(el('h3', 'lib-when', g.label || w[g.key]));
          grid = el('div', tab === 'gallery' ? 'lib-grid' : 'lib-rows');
          sec.append(grid);
          panel.append(sec);
        }
        grid.append(tab === 'gallery' ? tile(rec) : docRow(rec));
      }
    }
    panel.append(el('p', 'lib-note', w.note));
    dlg.replaceChildren(head(), panel);
    dlg.classList.remove('is-viewing');
  }

  /** One item, big, with what can be done with it. */
  async function view(id) {
    const w = words();
    const rec = await getMedia(id);
    if (!rec) { await load(); showList(); return; }
    viewing = id;
    for (const v of dlg.querySelectorAll('video, audio')) v.pause();
    const box = el('div', 'lib-view');
    const bar = el('header', 'lib-view-bar');
    const back = button('icon-btn lib-back', null, 'i-back');
    back.setAttribute('aria-label', w.back);
    back.addEventListener('click', showList);
    // As a phone's Photos: when it is from, small; a document keeps its name.
    const title = el('h2', 'lib-view-title', rec.kind === 'doc' ? (rec.name || w.kind1.doc) : when(rec.created));
    title.id = 'lib-view-title';
    const x = button('icon-btn lib-close', null, 'i-close');
    x.setAttribute('aria-label', w.close);
    x.addEventListener('click', close);
    bar.append(back, title, x);
    const fig = el('figure', `lib-figure is-${rec.kind}`);
    const url = rec.blob ? await mediaUrl(id) : null;
    if (rec.kind === 'image' && url) { const im = el('img'); im.src = url; im.alt = rec.name || ''; fig.append(im); }
    else if (rec.kind === 'video' && url) { const v = el('video'); v.src = url; v.controls = true; v.playsInline = true; v.preload = 'metadata'; fig.append(v); }
    else if (rec.kind === 'audio' && url) { const a = el('audio'); a.src = url; a.controls = true; a.preload = 'metadata'; fig.append(icon('i-audio', 'ic lib-figure-ic'), a); }
    else if (rec.kind === 'doc') {
      fig.append(icon('i-doc', 'ic lib-figure-ic'));
      if (rec.text) {
        const d = el('details', 'lib-text');
        d.append(el('summary', null, w.viewText));
        d.append(el('div', 'lib-text-body', String(rec.text).slice(0, 6000) + (rec.text.length > 6000 ? '…' : '')));
        fig.append(d);
      }
    }
    const meta = el('p', 'lib-meta');
    const origin = rec.source === 'made' ? (rec.kind === 'doc' ? w.written : rec.meta?.central ? w.central : w.here) : rec.chat ? w.attached : w.uploaded;
    // A person's words: when, made where, how long, how big a file. Not the pixels nor the id.
    const size = rec.meta?.seconds ? clock(rec.meta.seconds) : '';
    meta.textContent = [rec.kind === 'doc' ? when(rec.created) : '', origin, size, rec.size ? sizeOf(rec.size, hooks.lang()) : ''].filter(Boolean).join(' · ');
    const chatLine = el('p', 'lib-chat');
    if (rec.chat) hooks.chatTitle(rec.chat).then((t) => { if (t) chatLine.textContent = w.inChat(t); }).catch(() => {});
    // What it shows, in sight but folded (the owner: «no veo la descripción, pero no debería salir entera tampoco»): what it
    // was made from, or what was read in a photo once it was looked at; two lines, and «Ver descripción» for the rest.
    const said = rec.source === 'made' ? rec.meta?.prompt
      : rec.described ? [rec.described.caption, rec.described.text && `«${rec.described.text}»`].filter(Boolean).join(' ') : '';
    let desc = null;
    if (rec.kind !== 'doc' && said) {
      desc = el('div', 'lib-desc');
      const p = el('p', 'lib-desc-text', said);
      p.id = 'lib-desc-text';
      const more = button('lib-desc-more', w.seeDesc);
      more.setAttribute('aria-expanded', 'false');
      more.setAttribute('aria-controls', 'lib-desc-text');
      more.addEventListener('click', () => {
        const open = !p.classList.contains('is-open');
        p.classList.toggle('is-open', open);
        more.setAttribute('aria-expanded', String(open));
        more.querySelector('span').textContent = open ? w.hideDesc : w.seeDesc;
      });
      more.hidden = true;   // shown below only when there is more than the two lines in sight
      desc.append(p, more);
    }

    // Small buttons under the picture, an icon and a word each, as a phone's Photos: the picture is what matters.
    const act = (cls, ic, word, label, tag = 'button') => {
      const b = el(tag, `lib-act ${cls}`);
      if (tag === 'button') b.type = 'button';
      b.append(icon(ic), el('span', 'lib-act-word', word));
      b.setAttribute('aria-label', label);
      b.title = label;
      return b;
    };
    const acts = el('div', 'lib-acts');
    const use = act('lib-use', 'i-send', w.useShort, w.use);
    use.addEventListener('click', async () => { close(); await hooks.use(rec); });
    acts.append(use);
    if (url) {
      if (canShareFile(rec)) {
        const s = act('lib-share', 'i-share', w.share, w.share);
        s.addEventListener('click', () => share(rec));
        acts.append(s);
      }
      const a = act('lib-download', 'i-down', w.downloadShort, w.download, 'a');
      a.href = url;
      a.download = downloadName(rec);
      // On an iPhone or iPad a download may open the file with no way back (above all in the installed app): the share
      // sheet instead, which has «Save Image» and «Save to Files».
      a.addEventListener('click', (e) => { if (iOS() && canShareFile(rec)) { e.preventDefault(); share(rec); } });
      acts.append(a);
    }
    if (rec.chat) {
      const g = act('lib-goto', 'i-bubble', w.goToShort, w.goTo);
      g.addEventListener('click', async () => { close(); await hooks.goTo(rec.chat, rec.id); });
      acts.append(g);
    }
    const del = act('lib-del', 'i-trash', w.del, w.del);
    acts.append(del);
    const confirm = el('div', 'lib-confirm');
    confirm.hidden = true;
    confirm.setAttribute('role', 'group');
    confirm.append(el('p', null, w.delAsk));
    const yes = button('btn lib-del-yes', w.delYes);
    const no = button('btn btn-quiet lib-del-no', w.delNo);
    confirm.append(yes, no);
    del.addEventListener('click', () => { confirm.hidden = false; acts.hidden = true; no.focus(); });
    no.addEventListener('click', () => { confirm.hidden = true; acts.hidden = false; del.focus(); });
    yes.addEventListener('click', async () => {
      await deleteMedia(rec.id).catch(() => {});
      await load();
      hooks.onChange?.();
      showList();
    });
    box.append(bar, fig);
    const info = el('div', 'lib-info');
    info.append(...[desc, meta, chatLine].filter(Boolean));
    box.append(info, acts, confirm);
    box.setAttribute('aria-labelledby', 'lib-view-title');
    dlg.replaceChildren(box);
    dlg.classList.add('is-viewing');
    // «Ver descripción» only when there is more than the two lines in sight.
    if (desc) requestAnimationFrame(() => { const p = desc.firstChild; desc.lastChild.hidden = p.scrollHeight <= p.clientHeight + 1; desc.dataset.measured = ''; });
    back.focus({ preventScroll: true });
  }

  function fileOf(rec) {
    return new File([rec.blob], downloadName(rec), { type: rec.mime || rec.blob?.type || 'application/octet-stream' });
  }
  function canShareFile(rec) {
    if (typeof navigator.share !== 'function' || !rec.blob) return false;
    try { return !!navigator.canShare?.({ files: [fileOf(rec)] }); } catch { return false; }
  }
  function share(rec) {
    navigator.share({ files: [fileOf(rec)] }).catch(() => { /* closed, or refused: nothing to say */ });
  }

  async function paint() {
    await load();
    if (viewing && items.some((r) => r.id === viewing)) return view(viewing);
    showList();
  }

  /** Open on a tab ('gallery' or 'docs'), or straight on an item (`id`). */
  async function open(which = 'gallery', id = null) {
    opener = document.activeElement;
    tab = which === 'docs' ? 'docs' : 'gallery';
    filter = 'all';
    await load();
    const rec = id ? items.find((r) => r.id === id) : null;
    if (rec) tab = shelfOf(rec) || tab;
    showList();
    if (!dlg.open) dlg.showModal();
    if (rec) await view(rec.id);
    else dlg.querySelector(`#lib-tab-${tab}`)?.focus({ preventScroll: true });
  }
  function close() { if (dlg.open) dlg.close(); }

  return { open, close, counts, repaint: () => { if (dlg.open) paint(); }, get isOpen() { return dlg.open; }, dialog: dlg };
}
