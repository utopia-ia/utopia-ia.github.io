// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Hashcash-style proof of work on SHA-256, for the operations a stranger can
// repeat cheaply: creating an inbox, registering a handle, sending a request.
//
//   challenge = SHA-256("elffuss-people/v1/pow/<kind>" ‖ ctx)
//   proof     = nonce (8 bytes) such that SHA-256(challenge ‖ nonce) starts
//               with `bits` zero bits
//
// `ctx` binds the proof to what it pays for (the inbox id, the handle record,
// the request envelope), so a proof is never reused for anything else. The
// attempt is one 40-byte message, a single SHA-256 block, which this file
// computes synchronously: a solver loop over WebCrypto would spend its time in
// promises. Verification runs the same function once; the tests check it
// against WebCrypto.

import { LinkError, concat, isBytes } from '../../core/bytes.js';
import { sha256 } from '../../core/primitives.js';
import { L } from '../common.js';

export const POW_LEN = 8;
export const MAX_BITS = 32;
export const KINDS = Object.freeze(['open', 'handle', 'request']);
/** Default difficulty per kind; a host may ask for more under load (GET /v1/pow on mb). */
export const POW_BITS = Object.freeze({ open: 12, handle: 17, request: 15 });

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const H0 = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
const W = new Uint32Array(64);

const rotr = (x, n) => (x >>> n) | (x << (32 - n));

/** SHA-256 of exactly 40 bytes (challenge ‖ nonce), as 8 big-endian words. */
export function sha256of40(m) {
  if (!isBytes(m) || m.length !== 40) throw new LinkError('range', 'pow attempt must be 40 bytes');
  for (let i = 0; i < 10; i++) W[i] = ((m[4 * i] << 24) | (m[4 * i + 1] << 16) | (m[4 * i + 2] << 8) | m[4 * i + 3]) >>> 0;
  W[10] = 0x80000000;
  W[11] = W[12] = W[13] = W[14] = 0;
  W[15] = 320;
  for (let i = 16; i < 64; i++) {
    const a = W[i - 15];
    const b = W[i - 2];
    const s0 = rotr(a, 7) ^ rotr(a, 18) ^ (a >>> 3);
    const s1 = rotr(b, 17) ^ rotr(b, 19) ^ (b >>> 10);
    W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
  }
  let [a, b, c, d, e, f, g, h] = H0;
  for (let i = 0; i < 64; i++) {
    const t1 = (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + W[i]) >>> 0;
    const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
    h = g;
    g = f;
    f = e;
    e = (d + t1) >>> 0;
    d = c;
    c = b;
    b = a;
    a = (t1 + t2) >>> 0;
  }
  return [a, b, c, d, e, f, g, h].map((x, i) => (x + H0[i]) >>> 0);
}

function checkBits(bits) {
  if (!Number.isInteger(bits) || bits < 0 || bits > MAX_BITS) throw new LinkError('range', 'pow bits');
  return bits;
}

export async function powChallenge(kind, ctx) {
  if (!KINDS.includes(kind)) throw new LinkError('range', `unknown pow kind ${kind}`);
  if (!isBytes(ctx)) throw new LinkError('type', 'pow ctx must be bytes');
  return sha256(concat(L(`pow/${kind}`), ctx));
}

function leadingZeroOk(word0, bits) {
  return bits === 0 || word0 >>> (32 - bits) === 0;
}

/** True when `nonce` proves `bits` of work for (kind, ctx). */
export async function checkPow(kind, ctx, nonce, bits) {
  checkBits(bits);
  if (bits === 0) return true;
  if (!isBytes(nonce) || nonce.length !== POW_LEN) return false;
  const m = new Uint8Array(40);
  m.set(await powChallenge(kind, ctx), 0);
  m.set(nonce, 32);
  return leadingZeroOk(sha256of40(m)[0], bits);
}

/**
 * Find a proof. Yields to the event loop every `yieldEvery` attempts so a page
 * stays responsive; `signal` (AbortSignal) stops it.
 */
export async function solvePow(kind, ctx, bits, { yieldEvery = 8192, signal } = {}) {
  checkBits(bits);
  const m = new Uint8Array(40);
  m.set(await powChallenge(kind, ctx), 0);
  const nonce = m.subarray(32);
  for (let n = 0; n < Number.MAX_SAFE_INTEGER; n++) {
    let x = n;
    for (let i = 7; i >= 0; i--) {
      nonce[i] = x % 256;
      x = Math.floor(x / 256);
    }
    if (leadingZeroOk(sha256of40(m)[0], bits)) return nonce.slice();
    if (n % yieldEvery === yieldEvery - 1) {
      if (signal?.aborted) throw new LinkError('aborted', 'proof of work stopped');
      await new Promise((r) => setTimeout(r, 0));
    }
  }
  throw new LinkError('range', 'no proof found');
}
