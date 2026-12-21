// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// The lossless record envelope of sealed profiles (data-model §Objects at rest; red team D-05). Records of the chat,
// media and kids stores hold ArrayBuffers, typed arrays, floats, nested objects and strings that may carry a lone
// surrogate (a title cut with slice() through an emoji). JSON.stringify turns an ArrayBuffer into {} and canon.js
// refuses floats and surrogates, so both lose data. This envelope is tagged JSON:
//
//   - a Uint8Array / ArrayBuffer / other typed array   → {"$b": base64, "$t": "u8" | "ab" | "<TypedArray name>"}
//   - a string with a lone surrogate                   → {"$s": [code units]}
//   - an object that itself has a key starting with $  → {"$o": {…}}            so user data can never fake a tag
//   - undefined in an object                           → dropped (as structured clone would keep it: refused instead)
//   - numbers                                          → JSON numbers; NaN, ±Infinity and -0 as {"$n": "NaN"|…}
//
// Blobs are not inside the envelope: per-store blob fields go out as separate parts (person-store.js). deepEqual()
// compares the decoded structure with the source, types and bytes, never two outputs of the same encoder.

import { LinkError } from './bytes.js';

const TYPED = ['Int8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array'];
const MAX_DEPTH = 64;

function b64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function unb64(s) {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Set an own property, even one named "__proto__", which plain assignment would turn into a prototype (78's review, finding 8). */
const put = (o, k, v) => Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });

const hasLoneSurrogate = (s) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

function enc(v, depth) {
  if (depth > MAX_DEPTH) throw new LinkError('range', 'record too deep');
  if (v === null || typeof v === 'boolean') return v;
  if (typeof v === 'number') {
    if (Number.isNaN(v)) return { $n: 'NaN' };
    if (v === Infinity) return { $n: 'Inf' };
    if (v === -Infinity) return { $n: '-Inf' };
    if (Object.is(v, -0)) return { $n: '-0' };
    return v;
  }
  if (typeof v === 'string') return hasLoneSurrogate(v) ? { $s: Array.from({ length: v.length }, (_, i) => v.charCodeAt(i)) } : v;
  if (v instanceof Uint8Array) return { $b: b64(v), $t: 'u8' };
  if (v instanceof ArrayBuffer) return { $b: b64(new Uint8Array(v)), $t: 'ab' };
  if (ArrayBuffer.isView(v)) {
    const name = v.constructor?.name;
    if (!TYPED.includes(name)) throw new LinkError('type', 'unsupported view');
    return { $b: b64(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)), $t: name };
  }
  if (Array.isArray(v)) return v.map((x) => (x === undefined ? null : enc(x, depth + 1)));
  if (typeof v === 'object') {
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) {
      if (typeof Blob !== 'undefined' && v instanceof Blob) throw new LinkError('type', 'a Blob goes as a blob part, not inside the envelope');
      if (v instanceof Date) throw new LinkError('type', 'dates are stored as numbers');
      throw new LinkError('type', `unsupported object ${proto?.constructor?.name}`);
    }
    const out = {};
    let tagged = false;
    for (const k of Object.keys(v)) {
      if (v[k] === undefined) continue;
      if (k.startsWith('$')) tagged = true;
      put(out, k, enc(v[k], depth + 1));
    }
    return tagged ? { $o: out } : out;
  }
  throw new LinkError('type', `unsupported value ${typeof v}`);
}

function dec(v, depth) {
  if (depth > MAX_DEPTH) throw new LinkError('range', 'record too deep');
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map((x) => dec(x, depth + 1));
  const keys = Object.keys(v);
  if (keys.length === 1 && keys[0] === '$n') {
    const m = { NaN: NaN, Inf: Infinity, '-Inf': -Infinity, '-0': -0 };
    if (!(v.$n in m)) throw new LinkError('person-invalid', 'number tag');
    return m[v.$n];
  }
  if (keys.length === 1 && keys[0] === '$s') {
    if (!Array.isArray(v.$s) || v.$s.some((c) => !Number.isInteger(c) || c < 0 || c > 0xffff)) throw new LinkError('person-invalid', 'string tag');
    return String.fromCharCode(...v.$s);
  }
  if (keys.length === 2 && '$b' in v && '$t' in v) {
    const bytes = unb64(v.$b);
    if (v.$t === 'u8') return bytes;
    if (v.$t === 'ab') return bytes.buffer;
    const C = globalThis[v.$t];
    if (!TYPED.includes(v.$t) || typeof C !== 'function' || bytes.length % C.BYTES_PER_ELEMENT) throw new LinkError('person-invalid', 'typed array tag');
    return new C(bytes.buffer);
  }
  if (keys.length === 1 && keys[0] === '$o') {
    const out = {};
    for (const k of Object.keys(v.$o)) put(out, k, dec(v.$o[k], depth + 1));
    return out;
  }
  if (keys.some((k) => k.startsWith('$'))) throw new LinkError('person-invalid', 'unknown tag');
  const out = {};
  for (const k of keys) put(out, k, dec(v[k], depth + 1));
  return out;
}

/** A record → UTF-8 bytes of the tagged JSON. */
export function encodeRecord(record) {
  return new TextEncoder().encode(JSON.stringify(enc(record, 0)));
}

/** Bytes → the record, with every type restored. */
export function decodeRecord(bytes) {
  let j;
  try {
    j = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new LinkError('person-invalid', 'envelope is not JSON');
  }
  return dec(j, 0);
}

/** Structural equality over types and bytes: what the migration compares (D-05). */
export function deepEqual(a, b, depth = 0) {
  if (depth > MAX_DEPTH) return false;
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (a instanceof ArrayBuffer || b instanceof ArrayBuffer) {
    if (!(a instanceof ArrayBuffer && b instanceof ArrayBuffer)) return false;
    return deepEqual(new Uint8Array(a), new Uint8Array(b), depth + 1);
  }
  if (ArrayBuffer.isView(a) || ArrayBuffer.isView(b)) {
    if (!ArrayBuffer.isView(a) || !ArrayBuffer.isView(b) || a.constructor !== b.constructor || a.byteLength !== b.byteLength) return false;
    const x = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
    const y = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
    return true;
  }
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((x, i) => deepEqual(x, b[i], depth + 1));
  const ka = Object.keys(a).filter((k) => a[k] !== undefined);
  const kb = Object.keys(b).filter((k) => b[k] !== undefined);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k], depth + 1));
}
