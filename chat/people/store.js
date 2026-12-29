// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
// Where «Personas» keeps its state (001 data-model.md): one IndexedDB database per identity, `elffuss-people-<person_id>`,
// plus the directory `elffuss-people-dir` that says whether this browser holds an adult identity (the only thing the
// kids code ever reads). Inside an identity's database a single object store holds every record under a key with a
// prefix (`me`, `device`, `contact:<id>`, `session:<id>:<device>`, `msg:<id>:<time>:<msg id>`, …): a key range reads one
// kind, and every change a received or sent message makes (the ratchet, the message, the counters) goes in ONE
// transaction, because a phone may kill the page at any moment.
//
// The same interface runs on a Map for the Node tests (MemoryStore): values go through structuredClone there, as
// IndexedDB clones them, so a test sees what a browser would keep (CryptoKeys included).
import { connection, transaction } from '../idb.js';

const STORE = 'kv';
const DIR = 'elffuss-people-dir';
const end = (prefix) => prefix + '\uffff';

export class MemoryStore {
  constructor() { this.m = new Map(); }
  async get(k) { return this.m.has(k) ? structuredClone(this.m.get(k)) : undefined; }
  async list(prefix) {
    return [...this.m.keys()].filter((k) => k.startsWith(prefix)).sort().map((k) => ({ key: k, value: structuredClone(this.m.get(k)) }));
  }
  /** ops: [{ put: [key, value] } | { del: key }], all or nothing. */
  async batch(ops) {
    const staged = ops.map((o) => (o.put ? { put: [o.put[0], structuredClone(o.put[1])] } : o));
    for (const o of staged) if (o.put) this.m.set(o.put[0], o.put[1]); else this.m.delete(o.del);
  }
  async put(k, v) { return this.batch([{ put: [k, v] }]); }
  async del(k) { return this.batch([{ del: k }]); }
  async wipe() { this.m.clear(); }
}

function openDb(name) {
  return () => new Promise((resolve, reject) => {
    if (!globalThis.indexedDB) return resolve(null);
    const r = indexedDB.open(name, 1);
    r.onupgradeneeded = () => { if (!r.result.objectStoreNames.contains(STORE)) r.result.createObjectStore(STORE); };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.onblocked = () => reject(Object.assign(new Error('blocked'), { name: 'AbortError' }));
  });
}

export class IdbStore {
  constructor(name) {
    this.name = name;
    this.run = connection(openDb(name));
  }
  async need() {
    return this.run(async (db) => {
      if (!db) throw new Error('this browser keeps nothing');
      return db;
    });
  }
  get(k) { return this.run((db) => transaction(db, STORE, 'readonly', (s) => s.get(k))); }
  list(prefix) {
    return this.run((db) => new Promise((resolve, reject) => {
      const out = [];
      const t = db.transaction(STORE, 'readonly');
      const req = t.objectStore(STORE).openCursor(IDBKeyRange.bound(prefix, end(prefix)));
      req.onsuccess = () => {
        const c = req.result;
        if (!c) return;
        out.push({ key: c.key, value: c.value });
        c.continue();
      };
      t.oncomplete = () => resolve(out);
      t.onabort = () => reject(t.error);
    }));
  }
  batch(ops) {
    return this.run((db) => transaction(db, STORE, 'readwrite', (s) => {
      for (const o of ops) if (o.put) s.put(o.put[1], o.put[0]); else s.delete(o.del);
      return null;
    }));
  }
  put(k, v) { return this.batch([{ put: [k, v] }]); }
  del(k) { return this.batch([{ del: k }]); }
  async wipe() {
    await this.run((db) => transaction(db, STORE, 'readwrite', (s) => s.clear()));
  }
}

// ---------------------------------------------------------------- sealed at rest

const b64 = (u) => { let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const unb64 = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const te = new TextEncoder();
const td = new TextDecoder();

/** Plain data to JSON: bytes as {$u}, CryptoKeys out of band as {$k: index} (they stay CryptoKeys, never bytes). */
function pack(v, keys) {
  if (v === null || typeof v !== 'object') return v;
  if (v instanceof Uint8Array) return { $u: b64(v) };
  if (typeof CryptoKey !== 'undefined' && v instanceof CryptoKey) return { $k: keys.push(v) - 1 };
  if (Array.isArray(v)) return v.map((x) => pack(x, keys));
  const out = {};
  for (const [k, x] of Object.entries(v)) if (x !== undefined) out[k] = pack(x, keys);
  return out;
}
function unpack(v, keys) {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map((x) => unpack(x, keys));
  if (typeof v.$u === 'string' && Object.keys(v).length === 1) return unb64(v.$u);
  if (Number.isInteger(v.$k) && Object.keys(v).length === 1) return keys[v.$k];
  const out = {};
  for (const [k, x] of Object.entries(v)) out[k] = unpack(x, keys);
  return out;
}

/**
 * Everything «Personas» keeps, sealed with keys of that person alone (the owner, 2026-12-28: «que los datos de cada uno se
 * almacenen cifrados y con claves distintas que solo accede ese usuario»). Each identity's database gets its own two
 * keys, made in this browser and non-extractable (no script, not even this one, can read them out):
 *   - AES-256-GCM seals every value, and the record's own key with it: names, messages, contacts, ratchet chain keys,
 *     invitation secrets. The key it is kept under is the AEAD's associated data, so a sealed value cannot be moved
 *     under another key (a message to another chat);
 *   - HMAC-SHA-256 hides the ids in the keys: `msg:<person>:<msg>` is kept as `msg:<h(person)>:<h(msg)>`, so the
 *     database does not even list who one talks to. The first segment (the kind) stays, so a prefix still lists a kind.
 * CryptoKeys inside a value (the identity and device keys, a ratchet's DH key) stay CryptoKeys next to the sealed
 * bytes: the browser keeps them as it keeps these two keys. Nothing of this goes to the Central or to mb.
 */
export async function sealedStore(raw) {
  const subtle = globalThis.crypto.subtle;
  let keys = await raw.get('__keys');
  if (!keys) {
    keys = {
      seal: await subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']),
      name: await subtle.generateKey({ name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign']),
    };
    await raw.put('__keys', keys);
  }
  const memo = new Map();
  async function h(seg) {
    if (memo.has(seg)) return memo.get(seg);
    const v = b64(new Uint8Array(await subtle.sign('HMAC', keys.name, te.encode(seg))).subarray(0, 16));
    memo.set(seg, v);
    return v;
  }
  /** 'kind:a:b' → 'kind:h(a):h(b)'; a prefix ending in ':' keeps its trailing ':'. */
  async function rawKey(k) {
    const parts = String(k).split(':');
    if (parts.length === 1) return k;
    const out = [parts[0]];
    for (const p of parts.slice(1)) out.push(p === '' ? '' : await h(p));
    return out.join(':');
  }
  async function seal(k, rk, v) {
    const ks = [];
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: te.encode(rk) }, keys.seal, te.encode(JSON.stringify({ k, v: pack(v, ks) }))));
    return { s: 1, iv, ct, keys: ks };
  }
  /** { k, v } of a sealed record kept under `rk`, or null. */
  async function open(rk, rec) {
    if (!rec || rec.s !== 1) return null;
    const pt = await subtle.decrypt({ name: 'AES-GCM', iv: rec.iv, additionalData: te.encode(rk) }, keys.seal, rec.ct);
    const o = JSON.parse(td.decode(pt));
    return { k: o.k, v: unpack(o.v, rec.keys) };
  }
  return {
    async get(k) {
      const rk = await rawKey(k);
      return (await open(rk, await raw.get(rk)))?.v;
    },
    async list(prefix) {
      const out = [];
      for (const { key, value } of await raw.list(await rawKey(prefix))) {
        const o = await open(key, value);
        if (o) out.push({ key: o.k, value: o.v });
      }
      return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    },
    async batch(ops) {
      const staged = [];
      for (const o of ops) {
        const rk = await rawKey(o.put ? o.put[0] : o.del);
        staged.push(o.put ? { put: [rk, await seal(o.put[0], rk, o.put[1])] } : { del: rk });
      }
      await raw.batch(staged);
    },
    async put(k, v) { return this.batch([{ put: [k, v] }]); },
    async del(k) { return this.batch([{ del: k }]); },
    async wipe() { await raw.wipe(); },
    /** A photo, a voice note, a video: bytes sealed as they are (no JSON on the way), each with its own random key. */
    async putBytes(k, bytes) {
      const rk = await rawKey(k);
      const own = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
      const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
      const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: te.encode(rk) }, own, bytes));
      const ownRaw = new Uint8Array(await subtle.exportKey('raw', own));
      const wiv = globalThis.crypto.getRandomValues(new Uint8Array(12));
      const wrapped = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: wiv, additionalData: te.encode(rk) }, keys.seal, ownRaw));
      ownRaw.fill(0);
      await raw.batch([{ put: [rk, { s: 2, iv, ct, wiv, wrapped }] }]);
    },
    async getBytes(k) {
      const rk = await rawKey(k);
      const rec = await raw.get(rk);
      if (!rec || rec.s !== 2) return null;
      const ownRaw = new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: rec.wiv, additionalData: te.encode(rk) }, keys.seal, rec.wrapped));
      try {
        const own = await subtle.importKey('raw', ownRaw, 'AES-GCM', false, ['decrypt']);
        return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: rec.iv, additionalData: te.encode(rk) }, own, rec.ct));
      } finally {
        ownRaw.fill(0);
      }
    },
    /**
     * Gone for good, as far as a web page can make it: the record is first overwritten with random bytes of its own
     * size (its wrapped key included) and then deleted. What a disk may keep of the old pages is sealed under a key
     * that no longer exists anywhere readable.
     */
    async shred(k) {
      const rk = await rawKey(k);
      const rec = await raw.get(rk);
      if (rec) {
        // getRandomValues fills at most 64 KiB a call
        const noise = (u) => {
          if (!(u instanceof Uint8Array)) return u;
          const out = new Uint8Array(u.length);
          for (let i = 0; i < out.length; i += 65536) globalThis.crypto.getRandomValues(out.subarray(i, i + 65536));
          return out;
        };
        const junk = {};
        for (const [f, v] of Object.entries(rec)) junk[f] = noise(v);
        await raw.batch([{ put: [rk, junk] }]);
      }
      await raw.batch([{ del: rk }]);
    },
    raw,
  };
}

/** The directory: { adult: person_id } when this browser holds an adult identity. */
export function directory(Store = IdbStore) {
  const s = new Store(DIR);
  return {
    async adult() { return (await s.get('adult'))?.person_id ?? null; },
    async setAdult(personId) { await s.batch([{ put: ['marker', { adult: true }] }, { put: ['adult', { person_id: personId }] }]); },
    async marker() { return (await s.get('marker')) ?? null; },
    async clear() { await s.batch([{ del: 'marker' }, { del: 'adult' }]); },
  };
}

export const identityDbName = (personId64) => `elffuss-people-${personId64}`;
