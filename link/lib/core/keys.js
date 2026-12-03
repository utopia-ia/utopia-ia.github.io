// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Static keys and their storage (spec §5.8, §6.1). Private keys are created
// non-extractable and stored as CryptoKey objects: IndexedDB keeps them by
// structured clone without ever exposing the bytes. There is no
// software-key fallback: a browser without the primitives is refused
// (`unsupported`, §6.1, §15).

import { LinkError } from './bytes.js';
import { X25519, getSubtle } from './primitives.js';

/**
 * True if `key` survives the structured clone algorithm, which is what
 * IndexedDB uses to store it. Some WebKit builds support X25519 in WebCrypto
 * but cannot clone X25519 keys: structuredClone throws and IndexedDB stores
 * `null` without any error (see SECURITY.md, "F0 findings").
 */
export function keyIsStorable(key) {
  if (typeof structuredClone !== 'function') return false;
  try {
    const c = structuredClone(key);
    return typeof CryptoKey !== 'undefined' && c instanceof CryptoKey && c.algorithm.name === key.algorithm.name && c.extractable === key.extractable;
  } catch {
    return false;
  }
}

/**
 * Probe the primitives the suite needs: non-extractable DH key generation and
 * use, storability of those keys (structured clone, as IndexedDB needs), HKDF,
 * HMAC and AES-GCM. Resolves { ok, missing: [...] }.
 */
export async function checkSupport(suite = X25519) {
  const missing = [];
  let subtle;
  try {
    subtle = getSubtle();
  } catch {
    return { ok: false, missing: ['webcrypto'] };
  }
  try {
    const a = await suite.generate();
    const b = await suite.generate();
    await suite.dh(a.privateKey, b.publicKey);
    if (a.privateKey.extractable) missing.push(`${suite.id}-non-extractable`);
    if (!keyIsStorable(a.privateKey)) missing.push(`${suite.id}-storage`);
  } catch {
    missing.push(suite.id);
  }
  try {
    const k = await subtle.importKey('raw', new Uint8Array(32), 'HKDF', false, ['deriveBits', 'deriveKey']);
    await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: new Uint8Array(0) }, k, 256);
    await subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: new Uint8Array(0) }, k, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
    await subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: new Uint8Array(0) }, k, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign']);
  } catch {
    missing.push('HKDF');
  }
  try {
    const k = await subtle.importKey('raw', new Uint8Array(32), 'AES-GCM', false, ['encrypt']);
    await subtle.encrypt({ name: 'AES-GCM', iv: new Uint8Array(12) }, k, new Uint8Array(1));
  } catch {
    missing.push('AES-GCM');
  }
  return { ok: missing.length === 0, missing };
}

/** New static key pair (`hub_static` or `dev_static`). Throws `unsupported` if the suite is missing. */
export async function generateStatic(suite = X25519) {
  let kp;
  try {
    kp = await suite.generate();
  } catch {
    throw new LinkError('unsupported', `${suite.id} key generation is not available`);
  }
  assertNonExtractable(kp.privateKey);
  return kp;
}

export function assertNonExtractable(key) {
  if (!(typeof CryptoKey !== 'undefined' && key instanceof CryptoKey) || key.extractable) {
    throw new LinkError('unsupported', 'key is not a non-extractable CryptoKey');
  }
}

/** In-memory store with the same interface as the IndexedDB one (Node, tests). */
export class MemoryKeyStore {
  constructor() {
    this.map = new Map();
  }

  async get(id) {
    return this.map.get(id);
  }

  async put(id, value) {
    this.map.set(id, value);
  }

  async delete(id) {
    this.map.delete(id);
  }

  async close() {}
}

function req(r) {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

/**
 * IndexedDB store for CryptoKeys and records that contain them. One object
 * store, out-of-line keys. Default database name follows §5.8.
 */
export async function openIdbKeyStore(dbName = 'elffuss-link-keys', storeName = 'keys') {
  if (typeof indexedDB === 'undefined') throw new LinkError('unsupported', 'IndexedDB is not available');
  const open = indexedDB.open(dbName, 1);
  open.onupgradeneeded = () => {
    if (!open.result.objectStoreNames.contains(storeName)) open.result.createObjectStore(storeName);
  };
  const db = await req(open);
  const run = (mode, fn) => {
    const tx = db.transaction(storeName, mode);
    const r = fn(tx.objectStore(storeName));
    const done = new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new LinkError('storage', 'transaction aborted'));
    });
    return Promise.all([req(r), done]).then(([v]) => v);
  };
  return {
    get: (id) => run('readonly', (s) => s.get(id)),
    // Clone first: an engine that cannot serialise a key may store null silently.
    put: (id, value) => {
      try {
        structuredClone(value);
      } catch {
        return Promise.reject(new LinkError('unsupported', 'value cannot be stored (structured clone failed)'));
      }
      return run('readwrite', (s) => s.put(value, id)).then(() => undefined);
    },
    delete: (id) => run('readwrite', (s) => s.delete(id)).then(() => undefined),
    close: async () => db.close(),
  };
}
