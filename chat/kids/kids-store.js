// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// «Mis cosas» of Elffuss Kids: everything the child makes is kept here by itself (owner decision 2026-11-28: all is
// saved in Mis cosas, and the heart marks favourites). IndexedDB «elffuss-kids» of elffuss.com, on this device only.
//
//   {id, kind: 'dibujo', at, fav, png: ArrayBuffer, idea}   a picture made by the Central (bytes, not a Blob:
//                                                            WebKit refuses Blobs in IndexedDB in private sessions)
//   {id, kind: 'charla', at, fav, q, a}              a question and Elffuss's answer
//   {id, kind: 'foto', at, fav, bytes, mime}         a photo from the camera (JPEG bytes)
//   {id, kind: 'video', at, fav, bytes, mime, poster} a video from the camera, and its first frame (JPEG)
//   a drawing made from a photo with «Magia» is a 'dibujo' with `from`: the photo's id
//
// Nothing here is sent anywhere. If storage is blocked or refuses a write, the things live in memory until a reload:
// what was made is never lost from the screen because of the store.

const DB = 'elffuss-kids';
const STORE = 'cosas';
let dbp = null;
const mem = new Map();
// A grown-up trying Elffuss Kids (solo.js «Probarlo sin crear nada»): what is made lives in memory only and goes when
// the trial ends; the child's own things in IndexedDB are neither shown nor touched meanwhile.
let memOnly = false;
export function memoryOnly(on) {
  memOnly = !!on;
  mem.clear();
}

function open() {
  if (!dbp) {
    dbp = new Promise((resolve) => {
      try {
        const r = indexedDB.open(DB, 1);
        r.onupgradeneeded = () => r.result.objectStoreNames.contains(STORE) || r.result.createObjectStore(STORE, { keyPath: 'id' });
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => resolve(null);
        r.onblocked = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }
  return dbp;
}

async function tx(mode, fn) {
  if (memOnly) return fn(null);
  const db = await open();
  if (!db) return fn(null);
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const out = fn(t.objectStore(STORE));
    t.oncomplete = () => resolve(out?.result ?? out);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

const newId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

/** Keep a new thing; returns it with its id. */
async function put(rec) {
  try {
    await tx('readwrite', (s) => (s ? s.put(rec) : mem.set(rec.id, rec)));
  } catch {
    mem.set(rec.id, rec);
  }
}

export async function keep(item) {
  const rec = { id: newId(), at: Date.now(), fav: false, ...item };
  await put(rec);
  return rec;
}

export async function update(id, change) {
  const rec = await get(id);
  if (!rec) return null;
  Object.assign(rec, change);
  await put(rec);
  return rec;
}

/** A drawing's picture as a Blob (for an <img>). */
export const pictureOf = (rec) => {
  if (rec?.png) return new Blob([rec.png], { type: 'image/png' });
  if (rec?.kind === 'foto' && rec.bytes) return new Blob([rec.bytes], { type: rec.mime || 'image/jpeg' });
  if (rec?.kind === 'video' && rec.poster) return new Blob([rec.poster], { type: 'image/jpeg' });
  return null;
};

export async function get(id) {
  if (mem.has(id)) return mem.get(id);
  let rec = null;
  await tx('readonly', (s) => {
    if (!s) return null;
    const r = s.get(id);
    r.onsuccess = () => (rec = r.result ?? null);
    return r;
  }).catch(() => {});
  return rec;
}

/** Everything, newest first. */
export async function all() {
  let list = [];
  await tx('readonly', (s) => {
    if (!s) return null;
    const r = s.getAll();
    r.onsuccess = () => (list = r.result ?? []);
    return r;
  }).catch(() => {});
  const ids = new Set(list.map((x) => x.id));
  return [...list, ...[...mem.values()].filter((x) => !ids.has(x.id))].sort((a, b) => b.at - a.at);
}

export async function remove(id) {
  mem.delete(id);
  await tx('readwrite', (s) => (s ? s.delete(id) : null)).catch(() => {});
}

/** The newest drawing, for the easel of Inicio. */
export async function lastDrawing() {
  return (await all()).find((x) => x.kind === 'dibujo') ?? null;
}
