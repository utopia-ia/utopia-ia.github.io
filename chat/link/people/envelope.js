// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Sealed envelope (plan §Sessions 7). It hides the sender and the ratchet
// header from the mailbox:
//
//   eph   fresh ECDH P-256 pair, generated here and never passed in
//   k     HKDF(DH(eph, DK_R), info = "…/seal" || inbox_id || eph_pub || DK_R_pub)
//   aad   "…/seal" || suite || inbox_id || eph_pub || DK_R_pub
//   ct    AES-256-GCM(k, nonce 0, pad(inner))
//   wire  suite (1) || eph_pub (65) || ct
//
// Both public keys go into the key and the AAD: a P-256 DH output is only the
// x-coordinate, so without them the negated ephemeral point would open the
// same envelope. k is new for every envelope, so the zero nonce is safe.
//
// The inner plaintext is padded to 1, 4, 16, 64 or 128 KiB (u32 length ||
// body || zeros); anything else, or non-zero padding, is refused.

import { LinkError, concat, isBytes, readU32be, u32be, u8, wipe } from '../core/bytes.js';
import { AES_KEY_ALG, P256, aeadDecrypt, aeadEncrypt, hkdfToKey } from '../core/primitives.js';
import { L, PUB_LEN, checkId, checkPub, checkSuite } from './common.js';

export const BUCKETS = Object.freeze([1024, 4096, 16384, 65536, 131072]);
export const MAX_INNER = BUCKETS[BUCKETS.length - 1] - 4;
export const OVERHEAD = 1 + PUB_LEN + 16;
const ZERO_NONCE = new Uint8Array(12);

export function bucketFor(n) {
  for (const b of BUCKETS) if (n + 4 <= b) return b;
  throw new LinkError('length', `inner message too large (${n} > ${MAX_INNER})`);
}

export function padInner(body) {
  if (!isBytes(body)) throw new LinkError('type', 'inner must be bytes');
  const size = bucketFor(body.length);
  const out = new Uint8Array(size);
  out.set(u32be(body.length), 0);
  out.set(body, 4);
  return out;
}

export function unpadInner(p) {
  if (!isBytes(p) || !BUCKETS.includes(p.length)) throw new LinkError('padding', 'not a bucket size');
  const n = readU32be(p, 0);
  if (n > p.length - 4) throw new LinkError('padding', 'declared length out of range');
  let d = 0;
  for (let i = 4 + n; i < p.length; i++) d |= p[i];
  if (d !== 0) throw new LinkError('padding', 'non-zero padding');
  return p.slice(4, 4 + n);
}

function context(inboxId, ephPub, dkPub) {
  return concat(L('seal'), inboxId, ephPub, dkPub);
}

async function sealKey(dh, ephPub, inboxId, dkPub) {
  try {
    return await hkdfToKey(dh, { info: context(inboxId, ephPub, dkPub) }, AES_KEY_ALG, ['encrypt', 'decrypt']);
  } finally {
    wipe(dh);
  }
}

function aad(suite, inboxId, ephPub, dkPub) {
  return concat(L('seal'), u8(suite), inboxId, ephPub, dkPub);
}

/** Seal `inner` to the device whose key is `dkPub` and whose inbox is `inboxId`. */
export async function seal({ suite, inboxId, dkPub, inner }) {
  checkSuite(suite);
  checkId(inboxId, 'inbox_id');
  checkPub(dkPub, 'device key');
  const padded = padInner(inner);
  const eph = await P256.generate();
  const k = await sealKey(await P256.dh(eph.privateKey, dkPub), eph.publicKey, inboxId, dkPub);
  const ct = await aeadEncrypt(k, ZERO_NONCE, aad(suite, inboxId, eph.publicKey, dkPub), padded);
  wipe(padded);
  return concat(u8(suite), eph.publicKey, ct);
}

/** Open an envelope with this device's key. Returns { suite, inner }. */
export async function open({ dk, dkPub, inboxId, envelope }) {
  checkId(inboxId, 'inbox_id');
  checkPub(dkPub, 'device key');
  if (!isBytes(envelope) || !BUCKETS.some((b) => envelope.length === OVERHEAD + b)) throw new LinkError('length', 'not an envelope size');
  const suite = checkSuite(envelope[0]);
  const ephPub = checkPub(envelope.slice(1, 1 + PUB_LEN), 'ephemeral key');
  const k = await sealKey(await P256.dh(dk, ephPub), ephPub, inboxId, dkPub);
  const padded = await aeadDecrypt(k, ZERO_NONCE, aad(suite, inboxId, ephPub, dkPub), envelope.subarray(1 + PUB_LEN));
  try {
    return { suite, inner: unpadInner(padded) };
  } finally {
    wipe(padded);
  }
}
