// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Shared pieces of the sealed profiles (spec 001-central-welcome-sealed): labels, the binary writer and reader the
// vault format is built on (contracts/vault-format.md), and small byte helpers.
//
// Labels are versioned and NUL-terminated, so no label is a prefix of another (red team C-20):
//   L('ring/v1') = "elffuss-link/v1/person/ring/v1" || 0x00
// The binary reader refuses trailing bytes, lengths and counts above the caller's limits, and never returns a view
// into a buffer it does not own: every field it hands out is a fresh copy the caller may wipe.

import { LinkError, concat, isBytes, u32be, u64be, utf8 } from './bytes.js';

const PREFIX = 'elffuss-link/v1/person/';
const LABELS = new Map();

/** The label for `name`: ASCII, versioned, NUL-terminated. Cached; callers must not modify the result. */
export function L(name) {
  let b = LABELS.get(name);
  if (!b) {
    if (typeof name !== 'string' || !/^[a-z0-9-]+(\/[a-z0-9-]+)*\/v[0-9]+$/.test(name)) throw new LinkError('range', `label ${name}`);
    b = concat(utf8(PREFIX + name), Uint8Array.of(0));
    LABELS.set(name, b);
  }
  return b;
}

export const bad = (why) => new LinkError('person-invalid', why);

/** u16be length prefix + bytes. */
export function lv(x) {
  if (!isBytes(x) || x.length > 0xffff) throw new LinkError('range', 'lv field');
  return concat(Uint8Array.of(x.length >>> 8, x.length & 0xff), x);
}

export function u16(n) {
  if (!Number.isInteger(n) || n < 0 || n > 0xffff) throw new LinkError('range', 'u16');
  return Uint8Array.of(n >>> 8, n & 0xff);
}

/** Big-endian u32 and u64 (a safe integer): the shared encoders, which refuse anything out of range. */
export const u32 = u32be;
export const u64 = u64be;

export function i16(n) {
  if (!Number.isInteger(n) || n < -0x8000 || n > 0x7fff) throw new LinkError('range', 'i16');
  return u16(n & 0xffff);
}

/** Days since 1970-01-01 (UTC) for a ms timestamp. */
export function dayOf(ms) {
  if (!Number.isFinite(ms) || ms < 0) throw new LinkError('range', 'time');
  return Math.floor(ms / 86_400_000);
}

/** Append-only byte writer. */
export class Writer {
  constructor() {
    this.parts = [];
  }

  raw(b, len) {
    if (!isBytes(b) || (len !== undefined && b.length !== len)) throw new LinkError('range', `field of ${len} bytes`);
    this.parts.push(b);
    return this;
  }

  u8(n) {
    if (!Number.isInteger(n) || n < 0 || n > 0xff) throw new LinkError('range', 'u8');
    this.parts.push(Uint8Array.of(n));
    return this;
  }

  u16(n) {
    this.parts.push(u16(n));
    return this;
  }

  i16(n) {
    this.parts.push(i16(n));
    return this;
  }

  u32(n) {
    this.parts.push(u32(n));
    return this;
  }

  lv(b, max = 0xffff) {
    if (!isBytes(b) || b.length > max) throw new LinkError('range', 'lv field too long');
    this.parts.push(lv(b));
    return this;
  }

  lv32(b) {
    if (!isBytes(b)) throw new LinkError('range', 'lv32 field');
    this.parts.push(u32(b.length), b);
    return this;
  }

  opt(v, fn) {
    if (v === null || v === undefined) return this.u8(0);
    this.u8(1);
    fn(this, v);
    return this;
  }

  list(items, max, fn) {
    if (!Array.isArray(items) || items.length > max || items.length > 0xff) throw new LinkError('range', 'list too long');
    this.u8(items.length);
    for (const it of items) fn(this, it);
    return this;
  }

  list16(items, max, fn) {
    if (!Array.isArray(items) || items.length > max) throw new LinkError('range', 'list too long');
    this.u16(items.length);
    for (const it of items) fn(this, it);
    return this;
  }

  bytes() {
    return concat(...this.parts);
  }
}

/** Strict reader over a byte string. Every method throws person-invalid on a short or malformed input. */
export class Reader {
  constructor(b) {
    if (!isBytes(b)) throw bad('not bytes');
    this.b = b;
    this.o = 0;
  }

  need(n) {
    if (this.o + n > this.b.length) throw bad('truncated');
  }

  raw(n) {
    this.need(n);
    const out = this.b.slice(this.o, this.o + n);
    this.o += n;
    return out;
  }

  u8() {
    this.need(1);
    return this.b[this.o++];
  }

  u16() {
    this.need(2);
    const v = (this.b[this.o] << 8) | this.b[this.o + 1];
    this.o += 2;
    return v;
  }

  i16() {
    const v = this.u16();
    return v >= 0x8000 ? v - 0x10000 : v;
  }

  u32() {
    this.need(4);
    const v = ((this.b[this.o] << 24) >>> 0) + ((this.b[this.o + 1] << 16) | (this.b[this.o + 2] << 8) | this.b[this.o + 3]);
    this.o += 4;
    return v;
  }

  lv(max = 0xffff, min = 0) {
    const n = this.u16();
    if (n > max || n < min) throw bad('field length');
    return this.raw(n);
  }

  lv32(max) {
    const n = this.u32();
    if (n > max) throw bad('field length');
    return this.raw(n);
  }

  opt(fn) {
    const f = this.u8();
    if (f === 0) return null;
    if (f !== 1) throw bad('optional flag');
    return fn(this);
  }

  list(max, fn) {
    const n = this.u8();
    if (n > max) throw bad('list too long');
    const out = [];
    for (let i = 0; i < n; i++) out.push(fn(this));
    return out;
  }

  list16(max, fn) {
    const n = this.u16();
    if (n > max) throw bad('list too long');
    const out = [];
    for (let i = 0; i < n; i++) out.push(fn(this));
    return out;
  }

  /** The bytes read so far, from `start`. A copy. */
  since(start) {
    return this.b.slice(start, this.o);
  }

  end() {
    if (this.o !== this.b.length) throw bad('trailing bytes');
  }
}

/** Constant-time-ish equality for byte strings of possibly different length. */
export function sameBytes(a, b) {
  if (!isBytes(a) || !isBytes(b) || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

/** Order-independent comparison key for a byte string (hex). */
export function hexOf(b) {
  let s = '';
  for (const x of b) s += x.toString(16).padStart(2, '0');
  return s;
}
