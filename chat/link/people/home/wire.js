// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Wire of a home host (001 contracts/mailbox.md, 002 contracts/home.md). One
// binary message per operation: `op (u8) ‖ corr (u32) ‖ fields`, fixed-width
// fields, u32 big-endian lengths in front of blobs and u8/u16 counts in front of
// lists. Every reply carries the request's corr. An unknown op, a short field,
// a length over its limit or a trailing byte throws WireError, and the host
// closes the socket without answering.
//
//   owner ops (/v1/own; FETCH and ACK also as POST /v1/fetch, /v1/ack)
//     0x01 OPEN       tok[32] pow<≤8>                        → created u8, pending u32, state_ctr u64
//     0x02 CAPS_ADD   tok cap_h[16] flags u8 exp u32         → (empty)   flags: SINGLE 1, REQUEST 2, FORWARD 4 (alone)
//     0x03 CAPS_DEL   tok cap_h[16] mode u8                  → (empty)
//     0x04 FETCH      tok after u64 max u16                  → n u16 × (seq u64, env<>)
//     0x05 ACK        tok upto u64 state_ctr u64             → (empty)
//     0x06 WATCH      tok                                    → (empty); then DEPOSIT events
//     0x07 PUSH_SET   tok sub<≤2048> quiet_start u16 quiet_end u16
//     0x08 SPK_PUT    tok suite u8 spk_id u32 spk_pub[65] spk_sig[64] [kem_id u32 kem_pub[1184] kem_sig[64]]
//     0x09 OPK_PUT    tok n u8 × (opk_id u32, opk_pub[65])   → stored u8
//     0x0A CARD_PUT   tok card<≤8192> max_reads u8 exp u32
//     0x0B CLOSE      tok
//   sender ops (/v1/send, never a tok)
//     0x21 DROP       inbox[16] cap[16] notify u8 env<>      → id[16]   (stored {id})
//     0x22 TAKE       inbox cap                              → suite u8 spk_id u32 spk_pub spk_sig [kem…] has_opk u8 [opk_id u32 opk_pub]
//     0x23 CARD_GET   inbox cap                              → card<>
//     0x24 BLOB_PUT   inbox cap max_reads u16 size u32       → blob[16] read_tok[16] up_tok[16]   (size: a blob class)
//     0x25 BLOB_CHUNK blob up_tok offset u32 data<≤1 MiB>    → received u32
//     0x26 BLOB_GET   blob read_tok offset u32 len u32       → size u32 data<>
//     0x27 REQ_DROP   inbox cap pow<≤8> env<>                → id[16]   (pow over inbox ‖ id)
//     0x28 LIVE       inbox cap env<LIVE_ENV>                → (empty)  (never stored or pushed: a LIVE event
//                                                                        to whoever watches the inbox now, if anyone)
//   replies and events
//     0xA0 OK ‖ corr ‖ fields of the op     0xA1 NO ‖ corr     0xA2 DEPOSIT ‖ inbox[16] seq u64 env<>
//     0xA3 LIVE ‖ inbox[16] env<>

import { BUCKETS, OVERHEAD } from '../envelope.js';
import { MAX_MEMBERS } from '../group.js';
import { MAX_DEVICES } from '../identity.js';

export const OP = Object.freeze({
  OPEN: 0x01,
  CAPS_ADD: 0x02,
  CAPS_DEL: 0x03,
  FETCH: 0x04,
  ACK: 0x05,
  WATCH: 0x06,
  PUSH_SET: 0x07,
  SPK_PUT: 0x08,
  OPK_PUT: 0x09,
  CARD_PUT: 0x0a,
  CLOSE: 0x0b,
  DROP: 0x21,
  TAKE: 0x22,
  CARD_GET: 0x23,
  BLOB_PUT: 0x24,
  BLOB_CHUNK: 0x25,
  BLOB_GET: 0x26,
  REQ_DROP: 0x27,
  LIVE: 0x28,
});
export const R = Object.freeze({ OK: 0xa0, NO: 0xa1, DEPOSIT: 0xa2, LIVE: 0xa3 });
export const OWNER_OPS = Object.freeze(new Set([OP.OPEN, OP.CAPS_ADD, OP.CAPS_DEL, OP.FETCH, OP.ACK, OP.WATCH, OP.PUSH_SET, OP.SPK_PUT, OP.OPK_PUT, OP.CARD_PUT, OP.CLOSE]));
export const SENDER_OPS = Object.freeze(new Set([OP.DROP, OP.TAKE, OP.CARD_GET, OP.BLOB_PUT, OP.BLOB_CHUNK, OP.BLOB_GET, OP.REQ_DROP, OP.LIVE]));
/** One-shot HTTPS for a service worker woken by a push. */
export const HTTP_OPS = Object.freeze(new Set([OP.FETCH, OP.ACK]));

/**
 * Cap flags (caps.add) and caps.del modes. FORWARD marks the cap a phone gives
 * its own Central: no 1/8 share (the inbox capacity bounds it, its own oldest
 * going first) and wider per-cap windows. It is never combined with another flag.
 */
export const CAP = Object.freeze({ SINGLE: 1, REQUEST: 2, FORWARD: 4 });
export const DEL = Object.freeze({ FORGET: 1, BLACKHOLE: 2 });
export const NO_QUIET = 0xffff;

/** Envelope sizes a home accepts: exactly overhead + one bucket (envelope.js). */
export const ENV_SIZES = Object.freeze(BUCKETS.map((b) => b + OVERHEAD));
export const MAX_ENV = ENV_SIZES[ENV_SIZES.length - 1];
/** The one size a live envelope has: the smallest (typing is a few bytes; nothing bulky goes unstored). */
export const LIVE_ENV = ENV_SIZES[0];
export const POW_LEN = 8;
export const CARD_MAX = 8192;
export const SUB_MAX = 2048;
export const CHUNK = 1 << 20;
export const FETCH_MAX = 200;
export const OPK_MAX = 100;

// Blob sizes: a home takes only size classes, so it learns a padded size, not
// the exact one: 8 classes per doubling (at most 12.5% padding, about 6 bits
// of the size), at least 64 KiB (also what the smallest blob costs) and at
// most 25 MiB. The true length travels inside the encrypted attach.
export const BLOB_MIN = 64 << 10;
export const BLOB_MAX = 25 << 20;
/** Reads a blob may allow: 3 per recipient device, for a full group. */
export const BLOB_READS_MAX = 3 * MAX_MEMBERS * MAX_DEVICES;

/** The class a ciphertext of n bytes is padded to, or null above BLOB_MAX. */
export function blobClass(n) {
  if (!Number.isSafeInteger(n) || n < 1 || n > BLOB_MAX) return null;
  if (n <= BLOB_MIN) return BLOB_MIN;
  const step = 2 ** (Math.floor(Math.log2(n)) - 3);
  return Math.min(BLOB_MAX, Math.ceil(n / step) * step);
}

export const isBlobClass = (n) => blobClass(n) === n;
const KEM_PUB = 1184;

export class WireError extends Error {
  constructor(message) {
    super(message);
    this.name = 'WireError';
  }
}

// Field specs: [name, type, arg]. type: a number (fixed bytes), 'u8' 'u16' 'u32' 'u64', 'blob' (arg = max length),
// 'list8'/'list16' (arg = { of: specs, max }), 'if' (arg = { when(obj), then: specs }).
const TOK = ['tok', 32];
const INBOX = ['inbox', 16];
const CAPF = ['cap', 16];
const KEM = { when: (o) => o.suite === 2, then: [['kem_id', 'u32'], ['kem_pub', KEM_PUB], ['kem_sig', 64]] };
const BUNDLE = [['suite', 'u8'], ['spk_id', 'u32'], ['spk_pub', 65], ['spk_sig', 64], ['kem', 'if', KEM], ['has_opk', 'u8'], ['opk', 'if', { when: (o) => o.has_opk === 1, then: [['opk_id', 'u32'], ['opk_pub', 65]] }]];

const REQ = {
  [OP.OPEN]: [TOK, ['pow', 'blob', POW_LEN]],
  [OP.CAPS_ADD]: [TOK, ['cap_h', 16], ['flags', 'u8'], ['exp', 'u32']],
  [OP.CAPS_DEL]: [TOK, ['cap_h', 16], ['mode', 'u8']],
  [OP.FETCH]: [TOK, ['after', 'u64'], ['max', 'u16']],
  [OP.ACK]: [TOK, ['upto', 'u64'], ['state_ctr', 'u64']],
  [OP.WATCH]: [TOK],
  [OP.PUSH_SET]: [TOK, ['sub', 'blob', SUB_MAX], ['quiet_start', 'u16'], ['quiet_end', 'u16']],
  [OP.SPK_PUT]: [TOK, ['suite', 'u8'], ['spk_id', 'u32'], ['spk_pub', 65], ['spk_sig', 64], ['kem', 'if', KEM]],
  [OP.OPK_PUT]: [TOK, ['opks', 'list8', { of: [['id', 'u32'], ['pub', 65]], max: OPK_MAX }]],
  [OP.CARD_PUT]: [TOK, ['card', 'blob', CARD_MAX], ['max_reads', 'u8'], ['exp', 'u32']],
  [OP.CLOSE]: [TOK],
  [OP.DROP]: [INBOX, CAPF, ['notify', 'u8'], ['env', 'blob', MAX_ENV]],
  [OP.TAKE]: [INBOX, CAPF],
  [OP.CARD_GET]: [INBOX, CAPF],
  [OP.BLOB_PUT]: [INBOX, CAPF, ['max_reads', 'u16'], ['size', 'u32']],
  [OP.BLOB_CHUNK]: [['blob', 16], ['up_tok', 16], ['offset', 'u32'], ['data', 'blob', CHUNK]],
  [OP.BLOB_GET]: [['blob', 16], ['read_tok', 16], ['offset', 'u32'], ['len', 'u32']],
  [OP.REQ_DROP]: [INBOX, CAPF, ['pow', 'blob', POW_LEN], ['env', 'blob', MAX_ENV]],
  [OP.LIVE]: [INBOX, CAPF, ['env', 'blob', LIVE_ENV]],
};

const ITEM = [['seq', 'u64'], ['env', 'blob', MAX_ENV]];
const RES = {
  [OP.OPEN]: [['created', 'u8'], ['pending', 'u32'], ['state_ctr', 'u64']],
  [OP.CAPS_ADD]: [],
  [OP.CAPS_DEL]: [],
  [OP.FETCH]: [['items', 'list16', { of: ITEM, max: FETCH_MAX }]],
  [OP.ACK]: [],
  [OP.WATCH]: [],
  [OP.PUSH_SET]: [],
  [OP.SPK_PUT]: [],
  [OP.OPK_PUT]: [['stored', 'u8']],
  [OP.CARD_PUT]: [],
  [OP.CLOSE]: [],
  [OP.DROP]: [['id', 16]],
  [OP.TAKE]: BUNDLE,
  [OP.CARD_GET]: [['card', 'blob', CARD_MAX]],
  [OP.BLOB_PUT]: [['blob', 16], ['read_tok', 16], ['up_tok', 16]],
  [OP.BLOB_CHUNK]: [['received', 'u32']],
  [OP.BLOB_GET]: [['size', 'u32'], ['data', 'blob', CHUNK]],
  [OP.REQ_DROP]: [['id', 16]],
  [OP.LIVE]: [],
};
const DEPOSIT = [['inbox', 16], ['seq', 'u64'], ['env', 'blob', MAX_ENV]];
const LIVE = [['inbox', 16], ['env', 'blob', LIVE_ENV]];

// ---------------------------------------------------------------- writer / reader

class Writer {
  constructor() {
    this.parts = [];
    this.n = 0;
  }
  push(b) {
    this.parts.push(b);
    this.n += b.length;
  }
  uint(v, bytes, max) {
    if (!Number.isSafeInteger(v) || v < 0 || v > max) throw new WireError(`integer out of range: ${v}`);
    const b = new Uint8Array(bytes);
    let x = v;
    for (let i = bytes - 1; i >= 0; i--) {
      b[i] = x % 256;
      x = Math.floor(x / 256);
    }
    this.push(b);
  }
  done() {
    const out = new Uint8Array(this.n);
    let o = 0;
    for (const p of this.parts) {
      out.set(p, o);
      o += p.length;
    }
    return out;
  }
}

class Reader {
  constructor(b) {
    this.b = b;
    this.o = 0;
  }
  take(n) {
    if (this.o + n > this.b.length) throw new WireError('short message');
    const s = this.b.slice(this.o, this.o + n);
    this.o += n;
    return s;
  }
  uint(bytes) {
    const s = this.take(bytes);
    if (bytes === 8 && (s[0] !== 0 || s[1] > 0x1f)) throw new WireError('u64 above 2^53 - 1');
    let v = 0;
    for (const x of s) v = v * 256 + x;
    return v;
  }
  end() {
    if (this.o !== this.b.length) throw new WireError('trailing bytes');
  }
}

const WIDTH = { u8: [1, 0xff], u16: [2, 0xffff], u32: [4, 0xffffffff], u64: [8, Number.MAX_SAFE_INTEGER] };

function isBytes(x) {
  return x instanceof Uint8Array;
}

function write(w, specs, o) {
  for (const [name, type, arg] of specs) {
    const v = o[name];
    if (typeof type === 'number') {
      if (!isBytes(v) || v.length !== type) throw new WireError(`${name} must be ${type} bytes`);
      w.push(v);
    } else if (WIDTH[type]) w.uint(v, WIDTH[type][0], WIDTH[type][1]);
    else if (type === 'blob') {
      const b = v ?? new Uint8Array(0);
      if (!isBytes(b) || b.length > arg) throw new WireError(`${name} too long`);
      w.uint(b.length, 4, 0xffffffff);
      w.push(b);
    } else if (type === 'list8' || type === 'list16') {
      const a = v ?? [];
      if (!Array.isArray(a) || a.length > arg.max) throw new WireError(`${name} has too many items`);
      w.uint(a.length, type === 'list8' ? 1 : 2, type === 'list8' ? 0xff : 0xffff);
      for (const it of a) write(w, arg.of, it);
    } else if (type === 'if') {
      if (arg.when(o)) write(w, arg.then, o);
    } else throw new WireError(`bad spec ${type}`);
  }
}

function read(r, specs, o) {
  for (const [name, type, arg] of specs) {
    if (typeof type === 'number') o[name] = r.take(type);
    else if (WIDTH[type]) o[name] = r.uint(WIDTH[type][0]);
    else if (type === 'blob') {
      const n = r.uint(4);
      if (n > arg) throw new WireError(`${name} too long`);
      o[name] = r.take(n);
    } else if (type === 'list8' || type === 'list16') {
      const n = r.uint(type === 'list8' ? 1 : 2);
      if (n > arg.max) throw new WireError(`${name} has too many items`);
      o[name] = [];
      for (let i = 0; i < n; i++) o[name].push(read(r, arg.of, {}));
    } else if (type === 'if') {
      if (arg.when(o)) read(r, arg.then, o);
    }
  }
  return o;
}

function check(o) {
  if (o.suite !== undefined && o.suite !== 1 && o.suite !== 2) throw new WireError('unknown suite');
  if (o.has_opk !== undefined && o.has_opk > 1) throw new WireError('has_opk');
  if (o.notify !== undefined && o.notify > 1) throw new WireError('notify');
  if (o.pow !== undefined && o.pow.length !== 0 && o.pow.length !== POW_LEN) throw new WireError('pow length');
  return o;
}

// ---------------------------------------------------------------- requests

export function encodeRequest(op, corr, fields = {}) {
  const specs = REQ[op];
  if (!specs) throw new WireError(`unknown op ${op}`);
  const w = new Writer();
  w.uint(op, 1, 0xff);
  w.uint(corr, 4, 0xffffffff);
  write(w, specs, check({ ...fields }));
  return w.done();
}

/** Strict decode of a request; throws WireError. */
export function decodeRequest(b) {
  if (!isBytes(b) || b.length < 5) throw new WireError('short message');
  const specs = REQ[b[0]];
  if (!specs) throw new WireError('unknown op');
  const r = new Reader(b);
  const op = r.uint(1);
  const corr = r.uint(4);
  const o = read(r, specs, { op, corr });
  r.end();
  return check(o);
}

// ---------------------------------------------------------------- replies and events

export function encodeOk(op, corr, fields = {}) {
  const w = new Writer();
  w.uint(R.OK, 1, 0xff);
  w.uint(corr, 4, 0xffffffff);
  write(w, RES[op], check({ ...fields }));
  return w.done();
}

export function encodeNo(corr) {
  const w = new Writer();
  w.uint(R.NO, 1, 0xff);
  w.uint(corr, 4, 0xffffffff);
  return w.done();
}

export function encodeDeposit(fields) {
  const w = new Writer();
  w.uint(R.DEPOSIT, 1, 0xff);
  write(w, DEPOSIT, fields);
  return w.done();
}

export function encodeLive(fields) {
  const w = new Writer();
  w.uint(R.LIVE, 1, 0xff);
  write(w, LIVE, fields);
  return w.done();
}

/**
 * Client side: what came back. `opOf(corr)` names the op of a pending request
 * (the reply's shape depends on it). Returns { kind: 'ok'|'no'|'deposit'|'live', corr, … }.
 */
export function decodeReply(b, opOf) {
  if (!isBytes(b) || b.length < 1) throw new WireError('short message');
  const r = new Reader(b);
  const kind = r.uint(1);
  if (kind === R.DEPOSIT || kind === R.LIVE) {
    const o = read(r, kind === R.DEPOSIT ? DEPOSIT : LIVE, { kind: kind === R.DEPOSIT ? 'deposit' : 'live' });
    r.end();
    return o;
  }
  if (kind !== R.OK && kind !== R.NO) throw new WireError('unknown reply');
  const corr = r.uint(4);
  if (kind === R.NO) {
    r.end();
    return { kind: 'no', corr };
  }
  const op = opOf(corr);
  if (!RES[op]) throw new WireError('reply to nothing');
  const o = read(r, RES[op], { kind: 'ok', corr });
  r.end();
  return check(o);
}
