// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Byte helpers shared by the crypto core: strict encoders and decoders,
// fixed-width integers, constant-time comparison and the error type every
// decoder throws. Nothing here touches keys.

/** Every failure raised by the core is a LinkError with a stable `code`. */
export class LinkError extends Error {
  constructor(code, message) {
    super(message ? `${code}: ${message}` : code);
    this.name = 'LinkError';
    this.code = code;
    this.text = message ? String(message) : ''; // the sentence alone, without the code (userText)
  }
}

/**
 * What a screen may show of an error: a LinkError's own sentence, without the code `message` starts with
 * («qr-expired: El código ha caducado…» showed the code to people). Anything else, or a LinkError with no sentence,
 * gives `fallback`: a screen never shows a bare code or another library's message.
 */
export function userText(e, fallback = '') {
  return e instanceof LinkError && e.text ? e.text : fallback;
}

const te = new TextEncoder();

/** UTF-8 encode a JS string. */
export function utf8(s) {
  return te.encode(s);
}

/** Concatenate Uint8Arrays into a new Uint8Array. */
export function concat(...parts) {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** Copy any BufferSource into a fresh Uint8Array (never aliases the input). */
export function bytes(x) {
  if (x instanceof Uint8Array) return x.slice();
  if (x instanceof ArrayBuffer) return new Uint8Array(x.slice(0));
  if (ArrayBuffer.isView(x)) return new Uint8Array(x.buffer.slice(x.byteOffset, x.byteOffset + x.byteLength));
  throw new LinkError('type', 'expected bytes');
}

export function isBytes(x) {
  return x instanceof Uint8Array;
}

/** Overwrite a buffer with zeros. Best effort: JS cannot erase copies made by the engine. */
export function wipe(b) {
  if (b instanceof Uint8Array) b.fill(0);
}

function checkUint(n, max) {
  if (!Number.isSafeInteger(n) || n < 0 || n > max) throw new LinkError('range', `integer out of range: ${n}`);
}

export function u8(n) {
  checkUint(n, 0xff);
  return Uint8Array.of(n);
}

export function u16be(n) {
  checkUint(n, 0xffff);
  return Uint8Array.of(n >>> 8, n & 0xff);
}

export function u32be(n) {
  checkUint(n, 0xffffffff);
  return Uint8Array.of(n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);
}

/** 64-bit big-endian from a safe integer (< 2^53). */
export function u64be(n) {
  checkUint(n, Number.MAX_SAFE_INTEGER);
  const out = new Uint8Array(8);
  const hi = Math.floor(n / 0x100000000);
  const lo = n >>> 0;
  out.set(u32be(hi), 0);
  out.set(u32be(lo), 4);
  return out;
}

export function readU16be(b, o) {
  return (b[o] << 8) | b[o + 1];
}

export function readU32be(b, o) {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}

/**
 * Constant-time equality for equal-length inputs. The length itself is not
 * secret anywhere this is used. JS gives no hard timing guarantee; this avoids
 * the early exit, which is what matters at this level. For MAC tags prefer
 * crypto.subtle.verify (see schedule.js).
 */
export function equalCT(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array)) return false;
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

// ---------------------------------------------------------------- hex

export function toHex(b) {
  let s = '';
  for (const x of b) s += x.toString(16).padStart(2, '0');
  return s;
}

export function fromHex(s) {
  if (typeof s !== 'string' || s.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(s)) throw new LinkError('hex');
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(2 * i, 2 * i + 2), 16);
  return out;
}

// ---------------------------------------------------------------- base64url (RFC 4648 §5, no padding)

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64_INV = new Int16Array(128).fill(-1);
for (let i = 0; i < 64; i++) B64_INV[B64.charCodeAt(i)] = i;

export function b64url(b) {
  let s = '';
  let i = 0;
  for (; i + 2 < b.length; i += 3) {
    const v = (b[i] << 16) | (b[i + 1] << 8) | b[i + 2];
    s += B64[v >>> 18] + B64[(v >>> 12) & 63] + B64[(v >>> 6) & 63] + B64[v & 63];
  }
  const rest = b.length - i;
  if (rest === 1) {
    const v = b[i] << 16;
    s += B64[v >>> 18] + B64[(v >>> 12) & 63];
  } else if (rest === 2) {
    const v = (b[i] << 16) | (b[i + 1] << 8);
    s += B64[v >>> 18] + B64[(v >>> 12) & 63] + B64[(v >>> 6) & 63];
  }
  return s;
}

/** Length of the unpadded base64url encoding of n bytes. */
export function b64urlLength(n) {
  return Math.ceil((n * 4) / 3);
}

/**
 * Strict base64url decode: alphabet only, no padding, no whitespace, exact
 * expected byte length, and canonical (unused trailing bits must be zero), so
 * every byte string has exactly one accepted encoding.
 */
export function b64urlDecode(s, expectedLen) {
  if (typeof s !== 'string') throw new LinkError('b64', 'not a string');
  if (expectedLen !== undefined && s.length !== b64urlLength(expectedLen)) throw new LinkError('b64', 'length');
  if (s.length % 4 === 1) throw new LinkError('b64', 'length');
  const n = Math.floor((s.length * 3) / 4);
  const out = new Uint8Array(n);
  let acc = 0;
  let bits = 0;
  let o = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const v = c < 128 ? B64_INV[c] : -1;
    if (v < 0) throw new LinkError('b64', 'alphabet');
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (acc >>> bits) & 0xff;
    }
    acc &= (1 << bits) - 1;
  }
  if (acc !== 0) throw new LinkError('b64', 'non-canonical trailing bits');
  return out;
}

// ---------------------------------------------------------------- base32 (RFC 4648 §6, lower case, no padding)

const B32 = 'abcdefghijklmnopqrstuvwxyz234567';

export function base32(b) {
  let s = '';
  let acc = 0;
  let bits = 0;
  for (const x of b) {
    acc = (acc << 8) | x;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      s += B32[(acc >>> bits) & 31];
    }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) s += B32[(acc << (5 - bits)) & 31];
  return s;
}
