// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// CPace (draft-irtf-cfrg-cpace-21), suite CPace-ristretto255-SHA512, initiator/responder setting: pairing a computer
// with a typed code (spec 001 FR-054, contracts/node.md §By code). A balanced PAKE: whoever records an exchange,
// the mailbox included, cannot test passwords offline, and taking part in one gives one guess.
//
//   const a = cpaceStart({ prs, ci, sid });   // initiator; sends a.Y (and sid)
//   const b = cpaceStart({ prs, ci, sid });   // responder; sends b.Y
//   const iskA = cpaceFinish(a, b.Y, { initiator: true });
//   const iskB = cpaceFinish(b, a.Y, { initiator: false });
//
// ISK is 64 bytes, equal on both sides only when PRS, CI, sid and the transcript match. CPace has no key
// confirmation of its own: callers use ISK as the psk of a handshake that fails on a wrong one. No network and no
// storage here; callers move the bytes and wipe ISK.
//
// ristretto255 comes from the vendored @noble/curves 2.4.0 (tools/vendor-noble.mjs, SECURITY.md §15).

import { ristretto255, ristretto255_hasher } from '../vendor/noble-curves-2.4.0/ed25519.js';
import { sha512 } from '../vendor/noble-hashes-2.4.0/sha2.js';
import { LinkError, concat, isBytes, utf8 } from './bytes.js';
import { randomBytes } from './primitives.js';

const Point = ristretto255.Point;
const ORDER = Point.Fn.ORDER;
const EMPTY = new Uint8Array(0);

export const DSI = utf8('CPaceRistretto255');
export const DSI_ISK = utf8('CPaceRistretto255_ISK');
export const S_IN_BYTES = 128; // SHA-512 input block size
export const POINT_LEN = 32;
export const ISK_LEN = 64;
/** G.I, the encoding of the neutral element (a fresh copy each time): what scalar_mult_vfy returns for bad input. */
export const identity = () => new Uint8Array(POINT_LEN);

function needBytes(x, what) {
  if (!isBytes(x)) throw new LinkError('range', `cpace: ${what} must be bytes`);
}

/** LEB128 length, then the bytes (draft §A.1.1). */
export function prependLen(data) {
  needBytes(data, 'data');
  const len = [];
  let n = data.length;
  do {
    len.push(n < 128 ? n : (n & 0x7f) | 0x80);
    n = Math.floor(n / 128);
  } while (n > 0);
  return concat(Uint8Array.from(len), data);
}

/** Each argument with its length prepended, concatenated (draft §A.1.3). */
export function lvCat(...args) {
  return concat(...args.map(prependLen));
}

/** draft §A.2: DSI and PRS, zero padding up to the first hash block, then CI and sid. */
export function generatorString(dsi, prs, ci, sid, sInBytes = S_IN_BYTES) {
  const zpad = Math.max(0, sInBytes - 1 - prependLen(prs).length - prependLen(dsi).length);
  return lvCat(dsi, prs, new Uint8Array(zpad), ci, sid);
}

/** g = element_derivation(H.hash(generator_string, 64)), RFC 9496 §4.3.4 (draft §7.3). */
export function calculateGenerator(prs, ci = EMPTY, sid = EMPTY) {
  needBytes(prs, 'prs');
  needBytes(ci, 'ci');
  needBytes(sid, 'sid');
  return ristretto255_hasher.deriveToCurve(sha512(generatorString(DSI, prs, ci, sid)));
}

function leToBig(b) {
  let x = 0n;
  for (let i = b.length - 1; i >= 0; i--) x = (x << 8n) | BigInt(b[i]);
  return x;
}

/** A scalar from 32 bytes read little-endian (the draft's vectors give them that way). */
export function scalarFromBytes(b) {
  needBytes(b, 'scalar');
  if (b.length !== 32) throw new LinkError('range', 'cpace: scalar must be 32 bytes');
  const y = leToBig(b);
  if (y <= 0n || y >= ORDER) throw new LinkError('range', 'cpace: scalar out of range');
  return y;
}

/**
 * G.sample_scalar() as the draft recommends (§7.3): 32 random bytes with the bits above 252 cleared, read
 * little-endian. That is always below the group order; zero is drawn again.
 */
export function sampleScalar(rand = randomBytes) {
  for (;;) {
    const b = rand(32);
    b[31] &= 0x0f;
    const y = leToBig(b);
    b.fill(0);
    if (y !== 0n) return y;
  }
}

/** G.scalar_mult(y, g): the encoding of y·g, for a decoded point g. */
export function scalarMult(y, g) {
  return g.multiply(y).toBytes();
}

/**
 * G.scalar_mult_vfy(y, X): decode X (canonical ristretto255 only) and return the encoding of y·X; G.I when X
 * does not decode or the result is the neutral element (draft §7.3, §B.3.11).
 */
export function scalarMultVfy(y, X) {
  if (!isBytes(X) || X.length !== POINT_LEN) return identity();
  let P;
  try {
    P = Point.fromBytes(X);
  } catch {
    return identity();
  }
  if (P.is0()) return identity();
  const K = P.multiply(y);
  return K.is0() ? identity() : K.toBytes();
}

function isIdentity(b) {
  let acc = 0;
  for (let i = 0; i < b.length; i++) acc |= b[i];
  return acc === 0;
}

/** transcript_ir(Ya, ADa, Yb, ADb) = lv_cat(Ya, ADa) ‖ lv_cat(Yb, ADb) (draft §A.3.4). */
export function transcriptIr(Ya, ADa, Yb, ADb) {
  return concat(lvCat(Ya, ADa), lvCat(Yb, ADb));
}

/**
 * One side's first step. `prs` is the password, `ci` the channel identifier, `sid` the session id (the initiator
 * draws it and sends it along); `ad` this side's associated data. `scalar` is for the draft's vectors only.
 * Returns { Y, ad, ... } where Y (32 bytes) is what goes on the wire.
 */
export function cpaceStart({ prs, ci = EMPTY, sid = EMPTY, ad = EMPTY, scalar } = {}) {
  needBytes(ad, 'ad');
  const g = calculateGenerator(prs, ci, sid);
  const y = scalar === undefined ? sampleScalar() : scalar;
  const Y = scalarMult(y, g);
  return { y, Y, ad, sid, used: false };
}

/**
 * The second step: the peer's share and associated data in, ISK (64 bytes) out. Fails with `pake` on a share that
 * does not decode or gives the neutral element (the draft's abort). A state finishes once.
 */
export function cpaceFinish(st, peerY, { initiator, peerAd = EMPTY } = {}) {
  if (!st || st.used) throw new LinkError('pake', 'cpace: state already used');
  if (typeof initiator !== 'boolean') throw new LinkError('range', 'cpace: say which side this is');
  needBytes(peerAd, 'peerAd');
  st.used = true;
  const K = scalarMultVfy(st.y, peerY);
  st.y = 0n;
  if (isIdentity(K)) throw new LinkError('pake', 'cpace: invalid share');
  const tr = initiator ? transcriptIr(st.Y, st.ad, peerY, peerAd) : transcriptIr(peerY, peerAd, st.Y, st.ad);
  const isk = sha512(concat(lvCat(DSI_ISK, st.sid, K), tr));
  K.fill(0);
  return isk;
}
