// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Sealing to a profile's inbox (spec §26.2), suite 2 (P-256, SECURITY.md §10):
//
//   eph   fresh ECDH P-256 key pair per seal
//   info  "elffuss-link/v1/seal" || from_profile (16) || to_profile (16) || item_id (16) || kind (ASCII)
//   k     HKDF(ikm = DH(eph, inbox_P), salt = eph_pub || inbox_pub, info)
//   ct    AES-256-GCM(k, nonce = 12 zero bytes, aad = info, payload)
//
// The salt binds both public keys (HPKE does the same in its KEM context):
// a P-256 DH output is only the x-coordinate, so without it the negated
// ephemeral point would open the same envelope. k is used once, so the zero
// nonce is safe.
//
// Large blobs: a random 32-byte content key is sealed as above; the content
// is AES-256-GCM STREAM in 1 MiB segments, nonce = 7 zero bytes || u32be(i)
// || last-flag byte, aad = "elffuss-link/v1/seal-blob" || item_id. Reordered,
// dropped, truncated or foreign segments fail.

import { LinkError, concat, isBytes, u32be, utf8, wipe } from './bytes.js';
import { AES_KEY_ALG, P256, aeadDecrypt, aeadEncrypt, hkdfToKey, importAesKey, randomBytes } from './primitives.js';
import { label } from './schedule.js';

export const SEGMENT = 1 << 20;
const KIND = /^[a-z][a-z0-9.-]{0,31}$/;
const ZERO_NONCE = new Uint8Array(12);

function checkIds({ from, to, itemId, kind }) {
  for (const [n, v] of [['from', from], ['to', to], ['itemId', itemId]]) if (!isBytes(v) || v.length !== 16) throw new LinkError('range', `${n} must be 16 bytes`);
  if (typeof kind !== 'string' || !KIND.test(kind)) throw new LinkError('range', 'kind token');
}

function sealInfo({ from, to, itemId, kind }) {
  return concat(label('seal'), from, to, itemId, utf8(kind));
}

async function sealKey(dh, ephPub, inboxPub, info) {
  try {
    return await hkdfToKey(dh, { salt: concat(ephPub, inboxPub), info }, AES_KEY_ALG, ['encrypt', 'decrypt']);
  } finally {
    wipe(dh);
  }
}

/** Seal `payload` to `inboxPub` (65-byte P-256 point). `testEphemeral` is for vectors only. */
export async function seal({ inboxPub, from, to, itemId, kind, payload, testEphemeral }) {
  checkIds({ from, to, itemId, kind });
  if (!isBytes(payload)) throw new LinkError('type', 'payload must be bytes');
  const eph = testEphemeral ?? (await P256.generate());
  const info = sealInfo({ from, to, itemId, kind });
  const k = await sealKey(await P256.dh(eph.privateKey, inboxPub), eph.publicKey, inboxPub, info);
  return { eph: eph.publicKey.slice(), ct: await aeadEncrypt(k, ZERO_NONCE, info, payload) };
}

/** Open a sealed envelope with the inbox private key. Throws LinkError('decrypt') or ('dh'). */
export async function openSealed({ inboxPriv, inboxPub, from, to, itemId, kind, eph, ct }) {
  checkIds({ from, to, itemId, kind });
  const info = sealInfo({ from, to, itemId, kind });
  const k = await sealKey(await P256.dh(inboxPriv, eph), eph, inboxPub, info);
  return aeadDecrypt(k, ZERO_NONCE, info, ct);
}

// ---------------------------------------------------------------- STREAM blobs

export function segmentNonce(i, last) {
  return concat(new Uint8Array(7), u32be(i), Uint8Array.of(last ? 1 : 0));
}

function blobAad(itemId) {
  return concat(label('seal-blob'), itemId);
}

function checkSegment(segment) {
  if (!Number.isSafeInteger(segment) || segment < 16 || segment > 16 * SEGMENT) throw new LinkError('range', 'segment size');
}

/** Encrypt `data` as STREAM segments under the AES key `key`. */
export async function encryptSegments(key, itemId, data, segment = SEGMENT) {
  checkSegment(segment);
  const n = Math.max(1, Math.ceil(data.length / segment));
  if (n > 0xffffffff) throw new LinkError('range', 'blob too large');
  const aad = blobAad(itemId);
  const out = new Uint8Array(data.length + 16 * n);
  for (let i = 0, o = 0; i < n; i++) {
    const ct = await aeadEncrypt(key, segmentNonce(i, i === n - 1), aad, data.subarray(i * segment, Math.min(data.length, (i + 1) * segment)));
    out.set(ct, o);
    o += ct.length;
  }
  return out;
}

export async function decryptSegments(key, itemId, body, segment = SEGMENT) {
  checkSegment(segment);
  const S = segment + 16;
  if (!isBytes(body) || body.length < 16) throw new LinkError('decrypt', 'blob too short');
  const n = Math.ceil(body.length / S);
  if (body.length - (n - 1) * S < 16) throw new LinkError('decrypt', 'truncated segment');
  const aad = blobAad(itemId);
  const out = new Uint8Array(body.length - 16 * n);
  for (let i = 0, o = 0; i < n; i++) {
    const pt = await aeadDecrypt(key, segmentNonce(i, i === n - 1), aad, body.subarray(i * S, Math.min(body.length, (i + 1) * S)));
    out.set(pt, o);
    o += pt.length;
  }
  return out;
}

/** Seal a large blob: `{eph, ct}` carry the content key, `body` the STREAM segments. */
export async function sealBlob({ inboxPub, from, to, itemId, kind, data, segment = SEGMENT, testEphemeral, testContentKey }) {
  const ck = testContentKey ? testContentKey.slice() : randomBytes(32);
  try {
    const sealed = await seal({ inboxPub, from, to, itemId, kind, payload: ck, testEphemeral });
    const key = await importAesKey(ck);
    return { ...sealed, body: await encryptSegments(key, itemId, data, segment) };
  } finally {
    wipe(ck);
  }
}

export async function openBlob({ inboxPriv, inboxPub, from, to, itemId, kind, eph, ct, body, segment = SEGMENT }) {
  const ck = await openSealed({ inboxPriv, inboxPub, from, to, itemId, kind, eph, ct });
  try {
    if (ck.length !== 32) throw new LinkError('decrypt', 'content key');
    return await decryptSegments(await importAesKey(ck), itemId, body, segment);
  } finally {
    wipe(ck);
  }
}
