// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
// The things this browser kept before it became the Central's own computer (Link spec local-profiles FR-082).
//
// Until then the chat kept everything under plain names (seat.js keeps each person's under `@<profile id>`). Nobody
// reads those any more: the first time the owner is seated, the chat asks whose they are. A grown-up's things (chats,
// pictures and files, the memory's queued saves, the chat's settings) go to one grown-up or are deleted; a child's
// «Mis cosas» go to one child or are deleted; the kids rules this browser kept on its own (elffuss.kids*) and the
// model's saved state (elffuss-prefijos) are deleted. «Más tarde» leaves everything where it is.
//
// Moving is copy, check, then delete, one database at a time, record by record (a video is not read twice into
// memory). The decision is written first, in a key of the computer's, so a move cut short (the tab closed, another tab
// holding a database open) goes on by itself on the next load, whoever is seated: putting a record again is harmless,
// and a source is deleted only once every one of its keys is in the destination.

import * as seat from './seat.js';

const STATE = 'elffuss.local.earlier';       // the computer's: 'done', or {adults, kids} being carried out
const ADULT_DBS = ['elffuss-home', 'elffuss-media'];
// The memory's queued saves are for the memory shared with Claw and Code, the owner's: to anyone else they are dropped.
const OUTBOX = 'elffuss-memory-outbox';
const KIDS_DBS = ['elffuss-kids'];
const DROP_DBS = ['elffuss-prefijos'];
const ADULT_KEYS = ['elffuss-home.chat', 'elffuss.grants', 'elffuss.side.hidden', 'elffuss.side.groups', 'elffuss.voice', 'elffuss.theme.claw',
  'elffuss.theme.local', 'elffuss.theme.off', 'elffuss.theme.seen', 'elffuss-home.memory.grantCarried', 'elffuss.improve.codes', 'elffuss-home.panel-w'];
const DROP_KEYS = ['elffuss.kids', 'elffuss.kids.solo', 'elffuss.kids.solo.usage', 'elffuss.kids.solo.lock', 'elffuss.kids.solo.t', 'elffuss.kids.solo.encoder'];
export const EARLIER_KEY = STATE;

const W = {
  es: {
    title: 'Aquí ya había cosas de antes',
    lead: (what) => `Este navegador tenía ${what} de antes de preguntar quién eres. ¿De quién son? Hasta que lo decidas, no las ve nadie.`,
    chats: (n) => (n === 1 ? '1 conversación' : `${n} conversaciones`),
    files: (n) => (n === 1 ? '1 foto o archivo' : `${n} fotos y archivos`),
    settings: 'algunos ajustes',
    mine: (name) => `Mías (${name})`,
    of: (name) => `De ${name}`,
    drop: 'Borrarlas',
    kidsQ: (n) => `Y ${n === 1 ? 'la cosa' : `las ${n} cosas`} de «Mis cosas», ¿de qué niño son?`,
    kidsDrop: 'Borrarlas',
    kidsLater: 'Guardarlas para un niño más adelante',
    and: ' y ',
    later: 'Más tarde',
    save: 'Guardar',
    saveDrop: 'Borrar y guardar',
    moving: 'Moviéndolas…',
    failed: 'No se ha podido terminar. Seguirá la próxima vez que abras Elffuss aquí.',
  },
  en: {
    title: 'There were things here from before',
    lead: (what) => `This browser had ${what} from before it asked who you are. Whose are they? Until you decide, nobody sees them.`,
    chats: (n) => (n === 1 ? '1 conversation' : `${n} conversations`),
    files: (n) => (n === 1 ? '1 photo or file' : `${n} photos and files`),
    settings: 'some settings',
    mine: (name) => `Mine (${name})`,
    of: (name) => `${name}'s`,
    drop: 'Delete them',
    kidsQ: (n) => `And the ${n === 1 ? 'thing' : `${n} things`} in «My things»: which child's are they?`,
    kidsDrop: 'Delete them',
    kidsLater: 'Keep them for a child later on',
    and: ' and ',
    later: 'Later',
    save: 'Save',
    saveDrop: 'Delete and save',
    moving: 'Moving them…',
    failed: 'It could not finish. It will go on the next time you open Elffuss here.',
  },
};

const raw = () => seat.rawStores();

function req(r) {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
function done(t) {
  return new Promise((resolve, reject) => {
    t.oncomplete = () => resolve();
    t.onabort = t.onerror = () => reject(t.error || new Error('transaction aborted'));
  });
}
/** An existing database by its real name, or null when there is none (never creates one). */
async function openIf(name) {
  const names = new Set((await indexedDB.databases()).map((d) => d.name));
  if (!names.has(name)) return null;
  return req(raw().open(name));
}
/** The destination with the source's version and stores (created when missing, as the source's own code would). */
function openLike(name, src) {
  const shape = [...src.objectStoreNames].map((n) => {
    const os = src.transaction(n).objectStore(n);
    return { name: n, keyPath: os.keyPath, autoIncrement: os.autoIncrement, indexes: [...os.indexNames].map((i) => { const x = os.index(i); return { name: i, keyPath: x.keyPath, unique: x.unique, multiEntry: x.multiEntry }; }) };
  });
  const r = raw().open(name, src.version);
  r.onupgradeneeded = () => {
    for (const s of shape) {
      if (r.result.objectStoreNames.contains(s.name)) continue;
      const os = r.result.createObjectStore(s.name, { keyPath: s.keyPath, autoIncrement: s.autoIncrement });
      for (const i of s.indexes) os.createIndex(i.name, i.keyPath, { unique: i.unique, multiEntry: i.multiEntry });
    }
  };
  return req(r);
}
const keysOf = (db, store) => { const t = db.transaction(store); const k = req(t.objectStore(store).getAllKeys()); return done(t).then(() => k); };
async function count(name) {
  const db = await openIf(name).catch(() => null);
  if (!db) return 0;
  try {
    let n = 0;
    for (const s of db.objectStoreNames) n += (await keysOf(db, s)).length;
    return n;
  } finally { db.close(); }
}

/** Every record of `from` into `to`, checked; then `from` is deleted. Nothing to do when `from` is gone. */
async function move(from, to) {
  const src = await openIf(from);
  if (!src) return;
  let dst = null;
  try {
    dst = await openLike(to, src);
    for (const store of src.objectStoreNames) {
      const keys = await keysOf(src, store);
      const inline = src.transaction(store).objectStore(store).keyPath !== null;
      for (const k of keys) {
        const t1 = src.transaction(store);
        const v = await req(t1.objectStore(store).get(k));
        const t2 = dst.transaction(store, 'readwrite');
        if (inline) t2.objectStore(store).put(v); else t2.objectStore(store).put(v, k);
        await done(t2);
      }
      const have = new Set((await keysOf(dst, store)).map((k) => JSON.stringify(k)));
      if (!keys.every((k) => have.has(JSON.stringify(k)))) throw new Error(`${from}/${store}: not every record arrived`);
    }
  } finally {
    src.close();
    dst?.close();
  }
  await drop(from);
}
function drop(name) {
  return new Promise((resolve, reject) => {
    const r = raw().deleteDatabase(name);
    r.onsuccess = () => resolve();
    r.onerror = () => reject(r.error);
    // another tab still has it open (it closes it on versionchange, idb.js): if it does not, the move goes on next time
    r.onblocked = () => setTimeout(() => reject(Object.assign(new Error(`${name} is open in another tab`), { name: 'Blocked' })), 5000);
  });
}

function readState() {
  try {
    const v = raw().getItem(STATE);
    if (v === null) return null;
    if (v === 'done' || v === 'kids-later') return v;
    const s = JSON.parse(v);
    return s && typeof s === 'object' ? s : null;
  } catch { return null; }
}

/** Carry out a decision: {adults: pid | 'drop' | null, kids: pid | 'drop' | null, owner: pid}. Resumable; 'done' at the end. */
async function carry(d) {
  const pid = (v) => /^[A-Za-z0-9_-]{22}$/.test(v ?? '');
  const valid = (v) => v === 'drop' || v === null || pid(v);
  if (!valid(d.adults) || !valid(d.kids) || !pid(d.owner)) throw new Error('a decision with no one in it');
  raw().setItem(STATE, JSON.stringify({ adults: d.adults, kids: d.kids, owner: d.owner }));
  for (const db of ADULT_DBS) if (d.adults === 'drop') await drop(db); else if (d.adults) await move(db, `${db}@${d.adults}`);
  if (d.adults === d.owner) await move(OUTBOX, `${OUTBOX}@${d.owner}`); else if (d.adults) await drop(OUTBOX);
  for (const db of KIDS_DBS) if (d.kids === 'drop') await drop(db); else if (d.kids) await move(db, `${db}@${d.kids}`);
  for (const db of DROP_DBS) await drop(db);
  for (const k of ADULT_KEYS) {
    const v = raw().getItem(k);
    if (v === null) continue;
    if (d.adults && d.adults !== 'drop' && raw().getItem(`${k}@${d.adults}`) === null) raw().setItem(`${k}@${d.adults}`, v);
    raw().removeItem(k);
  }
  for (const k of DROP_KEYS) raw().removeItem(k);
  // «Más tarde» for the kids things only when there was no child to give them to: they stay for a later decision
  raw().setItem(STATE, d.kids === null && (await count(KIDS_DBS[0])) ? 'kids-later' : 'done');
}

/** What is still here from before: {chats, files, kids, settings, any}. */
export async function earlier() {
  const st = readState();
  if (st === 'done') return { any: false };
  const onlyKids = st === 'kids-later';
  const [chats, files, kids] = await Promise.all([onlyKids ? 0 : count('elffuss-home'), onlyKids ? 0 : count('elffuss-media'), count('elffuss-kids')]);
  const settings = onlyKids ? 0 : ADULT_KEYS.filter((k) => raw().getItem(k) !== null).length;
  const outbox = onlyKids ? 0 : await count(OUTBOX);
  const any = chats + files + kids + settings + outbox > 0;
  if (!any && !onlyKids) {
    // nothing personal: what is left (empty databases, the model's saved state, the old kids keys) goes now, and never
    // asks
    for (const db of [...ADULT_DBS, OUTBOX, ...KIDS_DBS, ...DROP_DBS]) await drop(db).catch(() => {});
    for (const k of DROP_KEYS) raw().removeItem(k);
    raw().setItem(STATE, 'done');
  }
  return { chats, files, kids, settings: settings + outbox, outbox, any, onlyKids };
}

/**
 * At any seat: a decision written but not finished goes on, quietly. At the owner's seat, with `people` (who.in):
 * anything still here from before is asked about. Resolves true when something moved (the page should reload).
 */
export async function settle({ owner, people = [], lang = 'es', mount = document.body } = {}) {
  if (!seat.local || !raw()) return false;
  const st = readState();
  if (st && typeof st === 'object') {
    try { await carry(st); return true; } catch (e) { console.warn('[chat] earlier things: the move goes on next time', e); return false; }
  }
  if (!owner) return false;
  const found = await earlier().catch(() => ({ any: false }));
  if (!found.any) return false;
  // «Mis cosas» waiting for a child: asked again only once there is one to give them to
  if (found.onlyKids && !people.some((p) => p.kind === 'child')) return false;
  // Only a few settings (the side panel, the voice, a theme): the owner's, with no question
  if (!found.onlyKids && !found.chats && !found.files && !found.kids && !found.outbox) {
    await carry({ adults: owner, kids: null, owner });
    return false;
  }
  return ask(found, owner, people, lang, mount);
}

function ask(found, ownerId, people, lang, mount) {
  const w = W[lang === 'es' ? 'es' : 'en'];
  const owner = people.find((p) => p.kind === 'owner') || { id: ownerId, kind: 'owner', name: '' };
  const adults = [owner, ...people.filter((p) => p.kind === 'adult')].filter(Boolean);
  const children = people.filter((p) => p.kind === 'child');
  const what = [found.chats ? w.chats(found.chats) : null, found.files ? w.files(found.files) : null, !found.chats && !found.files && found.settings ? w.settings : null].filter(Boolean).join(w.and);
  const el = (tag, attrs = {}, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) if (k === 'text') n.textContent = v; else n.setAttribute(k, v);
    n.append(...kids);
    return n;
  };
  const choice = (name, value, label, checked) => el('li', {}, el('label', {}, Object.assign(el('input', { type: 'radio', name, value }), { checked }), el('span', { text: label })));
  const dlg = el('dialog', { class: 'sheet earlier', 'aria-labelledby': 'earlier-h' });
  const body = el('div', { class: 'earlier-body' });
  body.append(el('h2', { id: 'earlier-h', text: w.title }));
  const adultPart = !found.onlyKids && (found.chats || found.files || found.settings);
  if (adultPart) {
    body.append(el('p', { text: w.lead(what) }));
    const ul = el('ul', { class: 'earlier-pick' });
    adults.forEach((p, i) => ul.append(choice('adults', p.id, p.kind === 'owner' ? w.mine(p.name) : w.of(p.name), i === 0)));
    ul.append(choice('adults', 'drop', w.drop, false));
    body.append(ul);
  }
  const kidsPart = found.kids > 0;
  if (kidsPart) {
    body.append(el('p', { class: 'earlier-kids', text: w.kidsQ(found.kids) }));
    const ul = el('ul', { class: 'earlier-pick' });
    children.forEach((p, i) => ul.append(choice('kids', p.id, p.name, i === 0)));
    // with no child yet, they wait for one: deleting is never what happens unless it is picked
    if (!children.length) ul.append(choice('kids', 'later', w.kidsLater, true));
    ul.append(choice('kids', 'drop', w.kidsDrop, false));
    body.append(ul);
  }
  const note = el('p', { class: 'earlier-note', role: 'status' });
  const later = el('button', { class: 'btn btn-quiet', type: 'button', text: w.later });
  const save = el('button', { class: 'btn', type: 'button', text: w.save });
  body.append(note, el('div', { class: 'earlier-row' }, later, save));
  dlg.append(body);
  mount.append(dlg);
  const picked = (name) => dlg.querySelector(`input[name="${name}"]:checked`)?.value ?? null;
  const paint = () => { save.textContent = picked('adults') === 'drop' || picked('kids') === 'drop' ? w.saveDrop : w.save; };
  dlg.addEventListener('change', paint);
  paint();
  dlg.showModal();
  return new Promise((resolve) => {
    // Escape is «Más tarde»: nothing moves
    dlg.addEventListener('cancel', () => resolve(false), { once: true });
    later.addEventListener('click', () => { dlg.close(); dlg.remove(); resolve(false); });
    save.addEventListener('click', async () => {
      save.disabled = later.disabled = true;
      note.textContent = w.moving;
      try {
        const kids = kidsPart && picked('kids') !== 'later' ? picked('kids') : null;
        await carry({ adults: adultPart ? picked('adults') : null, kids, owner: ownerId });
        dlg.close();
        dlg.remove();
        resolve(true);
      } catch (e) {
        console.warn('[chat] earlier things', e);
        note.textContent = w.failed;
        later.disabled = false;
        later.textContent = 'OK';
        later.onclick = () => resolve(false);
      }
    });
  });
}
