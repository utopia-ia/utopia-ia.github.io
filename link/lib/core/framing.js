// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// DataChannel framing (spec §8.4, §8.5, revision 4.1). The header travels
// inside the encrypted Noise transport message (one DataChannel message =
// one ciphertext), so it is authenticated before it is parsed.
//
//   ver u8 | type u8 | stream u32 | seq u32 | flags u8 [| total u64 if first && more]
//
// `total` is a u64 (values above 2^53 - 1 are refused) so a bulk blob over
// 4 GiB can declare its size. Two receive modes:
//   'message' (ctl, rpc): fragments are reassembled into one message with a
//              per-type size cap checked on the first fragment.
//   'stream'  (bulk): chunks are passed through as they arrive, never
//              buffered; the sum must equal the declared total, which must
//              stay within the type cap (and match blob.open, checked above).
// Stream ids are scoped per channel and direction: strictly increasing,
// never reused. Any violation throws LinkError('protocol') and poisons the
// reassembler; the caller answers bye{protocol}, closes and records a strike.

import { LinkError, concat, readU32be, u32be, u64be } from './bytes.js';

export const FRAME_VERSION = 1;
export const FLAG_FIRST = 0x01;
export const FLAG_MORE = 0x02;
const KNOWN_FLAGS = FLAG_FIRST | FLAG_MORE;
export const HEADER_LEN = 11;
export const HEADER_LEN_TOTAL = 19;
export const AEAD_TAG = 16;
export const MAX_DC_MESSAGE = 64 * 1024; // §8.2: min(64 KiB, sctp.maxMessageSize)
const U32_MAX = 0xffffffff;

function violation(why) {
  return new LinkError('protocol', why);
}

export function encodeHeader({ type, stream, seq, first, more, total = 0 }) {
  const flags = (first ? FLAG_FIRST : 0) | (more ? FLAG_MORE : 0);
  const withTotal = first && more;
  const h = new Uint8Array(withTotal ? HEADER_LEN_TOTAL : HEADER_LEN);
  h[0] = FRAME_VERSION;
  h[1] = type;
  h.set(u32be(stream), 2);
  h.set(u32be(seq), 6);
  h[10] = flags;
  if (withTotal) h.set(u64be(total), 11);
  return h;
}

/** Parse one decrypted DataChannel message. Throws LinkError('protocol'). */
export function decodeFrame(pt) {
  if (!(pt instanceof Uint8Array) || pt.length < HEADER_LEN) throw violation('short frame');
  if (pt[0] !== FRAME_VERSION) throw violation('version');
  const flags = pt[10];
  if (flags & ~KNOWN_FLAGS) throw violation('unknown flags');
  const first = (flags & FLAG_FIRST) !== 0;
  const more = (flags & FLAG_MORE) !== 0;
  let off = HEADER_LEN;
  let total = null;
  if (first && more) {
    if (pt.length < HEADER_LEN_TOTAL) throw violation('short frame');
    const hi = readU32be(pt, 11);
    if (hi > 0x1fffff) throw violation('total above 2^53 - 1');
    total = hi * 0x100000000 + readU32be(pt, 15);
    off = HEADER_LEN_TOTAL;
  }
  return { type: pt[1], stream: readU32be(pt, 2), seq: readU32be(pt, 6), first, more, total, payload: pt.subarray(off) };
}

/**
 * Split one message (or one blob, in stream mode) into plaintext frames that
 * each fit a DataChannel message once encrypted. `total` = payload length.
 */
export function fragment({ type, stream, payload, maxMessage = MAX_DC_MESSAGE }) {
  const room = maxMessage - AEAD_TAG - HEADER_LEN_TOTAL;
  if (room < 1) throw new LinkError('range', 'maxMessage too small');
  if (payload.length <= room) {
    return [concat(encodeHeader({ type, stream, seq: 0, first: true, more: false }), payload)];
  }
  const frames = [];
  let seq = 0;
  for (let off = 0; off < payload.length; off += room, seq++) {
    const chunk = payload.subarray(off, Math.min(off + room, payload.length));
    const first = off === 0;
    const more = off + room < payload.length;
    frames.push(concat(encodeHeader({ type, stream, seq, first, more, total: payload.length }), chunk));
  }
  return frames;
}

/** Per-device cap on bytes buffered across all partial messages (§8.5). */
export class ByteBudget {
  constructor(cap) {
    this.cap = cap;
    this.used = 0;
  }

  take(n) {
    if (this.used + n > this.cap) throw violation('per-device buffer cap exceeded');
    this.used += n;
  }

  release(n) {
    this.used = Math.max(0, this.used - n);
  }
}

export class Reassembler {
  /**
   * One instance per channel and direction.
   * @param {object} o
   * @param {Map<number,{name:string,max:number}>} o.types  closed type table for this channel
   * @param {'message'|'stream'} [o.mode]
   * @param {ByteBudget} [o.budget] shared per device (message mode)
   */
  constructor({ types, mode = 'message', budget = new ByteBudget(1024 * 1024) }) {
    if (!(types instanceof Map)) throw new LinkError('type', 'types must be a Map');
    if (mode !== 'message' && mode !== 'stream') throw new LinkError('type', 'mode');
    this.types = types;
    this.mode = mode;
    this.budget = budget;
    this.lastStream = -1;
    this.partial = null;
    this.poisoned = false;
  }

  /**
   * Feed one decrypted frame. Message mode returns null until a message is
   * complete, then { type, name, stream, payload }. Stream mode returns
   * { type, name, stream, seq, chunk, last, total } for every frame.
   */
  push(pt) {
    if (this.poisoned) throw violation('reassembler closed after a violation');
    try {
      return this.step(decodeFrame(pt));
    } catch (e) {
      this.poisoned = true;
      if (this.mode === 'message' && this.partial?.got) this.budget.release(this.partial.got);
      this.partial = null;
      throw e instanceof LinkError ? e : violation(String(e));
    }
  }

  step(f) {
    const spec = this.types.get(f.type);
    if (!spec) throw violation(`unknown type ${f.type}`);
    const stream = this.mode === 'stream';
    if (f.first) {
      if (this.partial) throw violation('second partial message on this channel');
      if (f.stream <= this.lastStream) throw violation('stream id not increasing');
      if (f.seq !== 0) throw violation('first fragment must have seq 0');
      this.lastStream = f.stream;
      if (!f.more) {
        if (f.payload.length > spec.max) throw violation('message over the type limit');
        const p = f.payload.slice();
        return stream ? { type: f.type, name: spec.name, stream: f.stream, seq: 0, chunk: p, last: true, total: p.length } : { type: f.type, name: spec.name, stream: f.stream, payload: p };
      }
      if (f.total > spec.max) throw violation('declared total over the type limit');
      if (f.payload.length === 0 || f.total <= f.payload.length) throw violation('bad total');
      if (!stream) this.budget.take(f.payload.length);
      this.partial = { type: f.type, stream: f.stream, next: 1, total: f.total, got: f.payload.length, parts: stream ? null : [f.payload.slice()] };
      return stream ? { type: f.type, name: spec.name, stream: f.stream, seq: 0, chunk: f.payload.slice(), last: false, total: f.total } : null;
    }
    const p = this.partial;
    if (!p || f.stream !== p.stream) throw violation('fragment for a closed, older or unknown stream');
    if (f.type !== p.type) throw violation('type changed inside a stream');
    if (f.seq !== p.next) throw violation('seq not contiguous');
    if (f.payload.length === 0) throw violation('empty continuation fragment');
    if (p.next === U32_MAX) throw violation('seq overflow');
    if (p.got + f.payload.length > p.total) throw violation('fragments exceed declared total');
    p.next += 1;
    if (!stream) this.budget.take(f.payload.length);
    p.got += f.payload.length;
    if (!stream) p.parts.push(f.payload.slice());
    if (f.more) return stream ? { type: f.type, name: spec.name, stream: f.stream, seq: f.seq, chunk: f.payload.slice(), last: false, total: p.total } : null;
    if (p.got !== p.total) throw violation('shorter than declared total');
    this.partial = null;
    if (stream) return { type: f.type, name: spec.name, stream: f.stream, seq: f.seq, chunk: f.payload.slice(), last: true, total: p.total };
    this.budget.release(p.got);
    return { type: f.type, name: spec.name, stream: f.stream, payload: concat(...p.parts) };
  }
}
