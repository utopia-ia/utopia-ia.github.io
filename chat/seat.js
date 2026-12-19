// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
// Who is using the chat on the Central's own computer (Link spec local-profiles, FR-080 and FR-081).
//
// A browser where the Central runs becomes a «local device» of it: the Link frame links it by itself and asks
// «¿Quién eres?» with the Central's profiles. From then on (`elffuss-shared` says so) every person's things are kept
// apart in this browser: each IndexedDB database and each storage key the chat writes gets `@<profile id>`, except
// the few that are the computer's (the language, the link, the model files and a tab's own state). Nothing personal
// opens before someone is seated: with no seat, a personal key reads as absent, and a personal write or database
// open throws. A change of person reloads the page, so a page holds one seat at most.
//
// It works by wrapping localStorage, sessionStorage and indexedDB.open/deleteDatabase in this page only (the Link
// frame is another window and keeps its own), and only on a local device: on any other browser nothing here touches
// anything. It wraps them rather than each place that writes, because the engine and Claw's files are byte copies
// pinned by sync scripts, and so that a key added later is kept apart without anyone remembering to. The lists below
// are data-model.md's; tests/local-storage.mjs fails on any write that is not in them.
//
// This module must be the first import of chat.js: the wrapping has to be in place before any other module runs.

const SHARED = 'elffuss-shared';

// The computer's, never suffixed (data-model.md). Everything else on a local device is someone's.
export const COMPUTER_KEYS = Object.freeze([
  'elffuss-lang',                                       // the computer's language
  'elffuss-data-ver',                                   // the format of everything kept here (data-guard.js)
  SHARED,                                               // this browser is a local device
  'elffuss-link-on', 'elffuss-link-off', 'elffuss-link-paired', 'elffuss-link-offer-off', // the link, not a person
  'elffuss.engine.url', 'elffuss.engine.cache',         // model files are no one's (set by hand, for tests)
  'elffuss.acer', 'elffuss.semantic', 'elffuss.resumen', // debug switches set by hand in the console
  'elffuss.local.earlier',                              // the owner's decision on the things from before (earlier.js)
]);
export const COMPUTER_SESSION_KEYS = Object.freeze([
  'elffuss.broker.down', 'elffuss.coi.tried', 'elffuss.install.no', 'elffuss.install.gate.no', // this tab's state
  'elffuss.local.seated',                               // this tab had someone seated (chat.js: «se ha cerrado»)
]);
export const COMPUTER_DATABASES = Object.freeze([]);

// Kept from before the wrapping, for the owner's decision on earlier things (FR-082), which reads and moves the plain
// stores by their real names.
let raw = null;

function readLocal() {
  try { return JSON.parse(localStorage.getItem(SHARED) || 'null')?.local === true; } catch { return false; }
}

/** This browser is a local device of the Central running in it (decided when the page loaded). */
export const local = readLocal();

let seat = null;

/** The person seated in this page, or null: {pid, kind, name, avatar, owner}. */
export const current = () => seat;

/**
 * The frame said `who.in` (link-client.js): that person's things from now on. Once per page: a change of person
 * reloads the page.
 */
export function sit(profile) {
  if (!local) throw new Error('not a local device');
  if (seat) throw new Error('a seat is already taken in this page');
  if (!/^[A-Za-z0-9_-]{22}$/.test(profile?.id || '')) throw new Error('bad profile id');
  seat = Object.freeze({ pid: profile.id, kind: profile.kind, name: String(profile.name || ''), avatar: profile.avatar ?? null, owner: profile.kind === 'owner' });
  return seat;
}

/**
 * A seat that is not the owner's (FR-083, FR-084): its apps and its memory stay in this browser, apart, as on the
 * public copy; Claw's storage, the shared memory, Claw's theme and «Mejórate» are the owner's and are not opened.
 */
export const apart = () => !!seat && !seat.owner;

/** `name` as this seat keeps it: `name@<pid>` on a local device; throws there with no one seated. */
export function part(name) {
  if (!local) return name;
  if (!seat) throw Object.assign(new Error(`«${name}» is someone's, and no one is seated`), { name: 'NoSeat' });
  return `${name}@${seat.pid}`;
}

/** The frame linked this browser to the Central on this computer: from the next load on, it asks who is here. */
export function markLocal() {
  (raw ? raw.setItem : (k, v) => localStorage.setItem(k, v))(SHARED, JSON.stringify({ local: true }));
}

/** The real stores, for moving earlier things (FR-082) and for tests: {getItem, setItem, removeItem, open, deleteDatabase}. */
export const rawStores = () => raw;

/** A memory namespace for a seat that is not the owner's (FR-083): `em-` and 10 lowercase base32 letters of SHA-256(pid). */
export async function memoryNamespace(pid) {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(pid)));
  const A = 'abcdefghijklmnopqrstuvwxyz234567';
  let bits = 0, n = 0, out = '';
  for (const b of h) {
    n = (n << 8) | b;
    bits += 8;
    while (bits >= 5 && out.length < 10) { out += A[(n >>> (bits - 5)) & 31]; bits -= 5; }
    if (out.length >= 10) break;
  }
  return `em-${out}`;
}

function wrap() {
  let ls = null, ss = null, idb = null;
  try { ls = window.localStorage; } catch { /* storage blocked */ }
  try { ss = window.sessionStorage; } catch { /* storage blocked */ }
  try { idb = window.indexedDB; } catch { /* storage blocked */ }
  const keep = new Map([[ls, new Set(COMPUTER_KEYS)], [ss, new Set(COMPUTER_SESSION_KEYS)]]);
  const S = Storage.prototype;
  const get = S.getItem, set = S.setItem, rm = S.removeItem, clear = S.clear;
  const F = IDBFactory.prototype;
  const open = F.open, del = F.deleteDatabase;
  raw = Object.freeze({
    getItem: (k) => get.call(ls, k), setItem: (k, v) => set.call(ls, k, v), removeItem: (k) => rm.call(ls, k),
    open: (n, v) => (v === undefined ? open.call(idb, n) : open.call(idb, n, v)), deleteDatabase: (n) => del.call(idb, n),
  });
  const keyOf = (store, k) => {
    const computer = keep.get(store);
    k = String(k);
    return !computer || computer.has(k) ? k : part(k);
  };
  const dbOf = (n) => (COMPUTER_DATABASES.includes(String(n)) ? String(n) : part(String(n)));
  S.getItem = function getItem(k) {
    let n;
    try { n = keyOf(this, k); } catch { return null; }   // no one seated: nothing personal is there
    return get.call(this, n);
  };
  S.setItem = function setItem(k, v) { return set.call(this, keyOf(this, k), v); };
  S.removeItem = function removeItem(k) {
    let n;
    try { n = keyOf(this, k); } catch { return; }
    return rm.call(this, n);
  };
  // Everyone's things and the computer's are in one store: clearing it would clear them all.
  S.clear = function () {
    if (keep.has(this)) throw new Error('storage.clear() on a local device');
    return clear.call(this);
  };
  F.open = function (n, ...v) { return open.call(this, this === idb ? dbOf(n) : n, ...v); };
  F.deleteDatabase = function (n) { return del.call(this, this === idb ? dbOf(n) : n); };
}

if (local) wrap();
