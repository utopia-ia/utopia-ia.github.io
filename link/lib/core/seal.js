// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Sealing to a profile's inbox (spec §26.2), hybrid: P-256 (suite 2, SECURITY.md §10) and ML-KEM-768 (§15.8).
//
//   inbox_P[e]  inbox_pub (65-byte P-256 point, wrapped under ps_P[e]) and inbox_kem (1184-byte ML-KEM-768 key,
//               derived from ps_P[e], core/profile-keys.js deriveInboxKem)
//   eph         fresh ECDH P-256 key pair per seal
//   kem_ct, ss  ML-KEM-768.Encaps(inbox_kem), a fresh encapsulation per seal
//   info        "elffuss-link/v1/seal2" || from_profile (16) || to_profile (16) || item_id (16) || kind (ASCII)
//   k           HKDF(ikm = DH(eph, inbox_P) || ss, salt = eph_pub || kem_ct,
//                    info = info || SHA-256(inbox_pub || inbox_kem))
//   ct          AES-256-GCM(k, nonce = 12 zero bytes, aad = info, payload)
//   sealed      { eph (65), kemCt (1088), ct }
//
// Both ciphertexts go in the salt and both recipient keys in the info, as in core/hseal.js: a P-256 DH output is
// only the x-coordinate, so without the ephemeral in the KDF the negated point would open the same envelope, and the
// KEM ciphertext and key are bound (X-Wing leaves that out). Breaking a seal needs both P-256 and ML-KEM-768.
// k is used once (a fresh ephemeral and a fresh encapsulation each time), so the zero nonce is safe. A tampered
// kem_ct gives ML-KEM's implicit-rejection secret, so every failure to open is one error, LinkError('decrypt').
// There is no P-256-only seal: the suite-2 form of the first F4 release had no caller and was removed (§15.8).
//
// Large blobs: a random 32-byte content key is sealed as above; the content
// is AES-256-GCM STREAM in 1 MiB segments, nonce = 7 zero bytes || u32be(i)
// || last-flag byte, aad = "elffuss-link/v1/seal-blob" || item_id. Reordered,
// dropped, truncated or foreign segments fail.

import { LinkError, concat, isBytes, u32be, utf8, wipe } from './bytes.js';
import { MLKEM768 } from './mlkem.js';
import { AES_KEY_ALG, P256, aeadDecrypt, aeadEncrypt, hkdfToKey, importAesKey, randomBytes, sha256 } from './primitives.js';
import { label } from './schedule.js';

export const SEGMENT = 1 << 20;
export const EPH_LEN = 65;
export const KEM_PUB_LEN = 1184;
export const KEM_CT_LEN = 1088;
const KIND = /^[a-z][a-z0-9.-]{0,31}$/;
const ZERO_NONCE = new Uint8Array(12);

const fail = () => new LinkError('decrypt', 'sealed item does not open');

function checkIds({ from, to, itemId, kind }) {
  for (const [n, v] of [['from', from], ['to', to], ['itemId', itemId]]) if (!isBytes(v) || v.length !== 16) throw new LinkError('range', `${n} must be 16 bytes`);
  if (typeof kind !== 'string' || !KIND.test(kind)) throw new LinkError('range', 'kind token');
}

function checkInbox(inboxPub, inboxKem) {
  if (!isBytes(inboxPub) || inboxPub.length !== EPH_LEN || inboxPub[0] !== 0x04) throw new LinkError('range', 'inbox_pub: 65-byte P-256 point');
  if (!isBytes(inboxKem) || inboxKem.length !== KEM_PUB_LEN) throw new LinkError('range', 'inbox_kem: 1184-byte ML-KEM-768 key');
}

function sealInfo({ from, to, itemId, kind }) {
  return concat(label('seal2'), from, to, itemId, utf8(kind));
}

async function sealKey(dh, ss, ephPub, kemCt, inboxPub, inboxKem, info) {
  const ikm = concat(dh, ss);
  wipe(dh);
  wipe(ss);
  try {
    const kdfInfo = concat(info, await sha256(concat(inboxPub, inboxKem)));
    return await hkdfToKey(ikm, { salt: concat(ephPub, kemCt), info: kdfInfo }, AES_KEY_ALG, ['encrypt', 'decrypt']);
  } finally {
    wipe(ikm);
  }
}

/**
 * Seal `payload` to the inbox `inboxPub` (65-byte P-256 point) + `inboxKem` (1184-byte ML-KEM-768 key).
 * Returns { eph, kemCt, ct }. `testEphemeral` and `testKemRandomness` are for vectors only: with both injected the
 * key repeats under a zero nonce, so they must never reach a release.
 */
export async function seal({ inboxPub, inboxKem, from, to, itemId, kind, payload, testEphemeral, testKemRandomness }) {
  checkIds({ from, to, itemId, kind });
  checkInbox(inboxPub, inboxKem);
  if (!isBytes(payload)) throw new LinkError('type', 'payload must be bytes');
  const eph = testEphemeral ?? (await P256.generate());
  const info = sealInfo({ from, to, itemId, kind });
  const dh = await P256.dh(eph.privateKey, inboxPub);
  const kem = await MLKEM768.encapsulate(inboxKem, testKemRandomness ? { testRandomness: testKemRandomness } : {});
  const k = await sealKey(dh, kem.sharedSecret, eph.publicKey, kem.ciphertext, inboxPub, inboxKem, info);
  return { eph: eph.publicKey.slice(), kemCt: kem.ciphertext, ct: await aeadEncrypt(k, ZERO_NONCE, info, payload) };
}

/**
 * Open a sealed item with the inbox private keys (`inboxPriv`: P-256 ECDH CryptoKey, `inboxKemPriv`: ML-KEM-768
 * private key) whose public halves are `inboxPub` and `inboxKem`. Every failure (a bad point, a wrong key, any
 * tampering) is LinkError('decrypt'). The caller wipes the result.
 */
export async function openSealed({ inboxPriv, inboxKemPriv, inboxPub, inboxKem, from, to, itemId, kind, eph, kemCt, ct }) {
  checkIds({ from, to, itemId, kind });
  checkInbox(inboxPub, inboxKem);
  if (!isBytes(eph) || eph.length !== EPH_LEN || eph[0] !== 0x04) throw fail();
  if (!isBytes(kemCt) || kemCt.length !== KEM_CT_LEN || !isBytes(ct) || ct.length < 16) throw fail();
  const info = sealInfo({ from, to, itemId, kind });
  let dh;
  let ss;
  try {
    dh = await P256.dh(inboxPriv, eph);
    ss = await MLKEM768.decapsulate(inboxKemPriv, kemCt);
  } catch {
    wipe(dh);
    throw fail();
  }
  const k = await sealKey(dh, ss, eph, kemCt, inboxPub, inboxKem, info);
  try {
    return await aeadDecrypt(k, ZERO_NONCE, info, ct);
  } catch {
    throw fail();
  }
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

/** Seal a large blob: `{eph, kemCt, ct}` carry the content key, `body` the STREAM segments. */
export async function sealBlob({ inboxPub, inboxKem, from, to, itemId, kind, data, segment = SEGMENT, testEphemeral, testKemRandomness, testContentKey }) {
  const ck = testContentKey ? testContentKey.slice() : randomBytes(32);
  try {
    const sealed = await seal({ inboxPub, inboxKem, from, to, itemId, kind, payload: ck, testEphemeral, testKemRandomness });
    const key = await importAesKey(ck);
    return { ...sealed, body: await encryptSegments(key, itemId, data, segment) };
  } finally {
    wipe(ck);
  }
}

export async function openBlob({ inboxPriv, inboxKemPriv, inboxPub, inboxKem, from, to, itemId, kind, eph, kemCt, ct, body, segment = SEGMENT }) {
  const ck = await openSealed({ inboxPriv, inboxKemPriv, inboxPub, inboxKem, from, to, itemId, kind, eph, kemCt, ct });
  try {
    if (ck.length !== 32) throw new LinkError('decrypt', 'content key');
    return await decryptSegments(await importAesKey(ck), itemId, body, segment);
  } finally {
    wipe(ck);
  }
}
