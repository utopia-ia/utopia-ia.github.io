// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Unlock keys of a sealed profile (data-model §Unlock entries, red team C-01). Each way to open a person's vault
// (a passkey's PRF output, the sheet's entropy) is a secret S. S defines a hybrid unlock key, so that any device
// holding the ring can wrap a NEW vault key to it while S itself is absent:
//
//   kem half   ML-KEM-768 derived from S:  seed = HKDF(S, salt = person_id, info = L('unlock/kem/v1') || t || lv(id), 64)
//   ec half    a random P-256 key pair. WebKit cannot import a P-256 private key without its public key (research
//              R4, measured), so the pair cannot be derived; its PKCS#8 (which carries the public point) is wrapped
//              by S instead:
//              ec_w = n || AES-GCM(HKDF(S, person_id, L('unlock/sym/v1') || t || H(id)), n,
//                                   aad = L('unlock/ecw/v1') || person_id || t || H(id), pkcs8)
//
// ec_w travels in the vault's outer part next to the wrap (78's review, finding 1): a device that holds only S and
// the vault's bytes opens ec_w, reads ec_pub from the PKCS#8, derives ek from S, and opens the wrap. Without S,
// ec_w is opaque, and nobody learns ec_pub or ek, so nobody can wrap anything to this key from the outside.
//
// The vault key is wrapped to the unlock key with hseal under
//   ctx = L('unlock/v1') || person_id || lineage_id || u32(g) || t || H(id)
// so an entry moved to another person, lineage, generation, type or credential does not open.
//
// A `prf` key also carries the salt its PRF input was made from (C-23, vault-format v2.3): public, in the outer part
// and in the ring, so a device holding nothing but the vault's bytes can ask the passkey again.

import { LinkError, concat, isBytes, wipe } from './bytes.js';
import { checkHybridPub, hopen, hseal } from './hseal.js';
import { MLKEM768 } from './mlkem.js';
import { L, sameBytes, u32 } from './person-common.js';
import { AES_KEY_ALG, aeadDecrypt, aeadEncrypt, getSubtle, hkdf, hkdfToKey, randomBytes, sha256 } from './primitives.js';

export const UNLOCK_TYPES = Object.freeze({ prf: 1, sheet: 2, parent: 3 });
const TYPE_OF = new Map(Object.entries(UNLOCK_TYPES).map(([k, v]) => [v, k]));
/** ec_w = nonce (12) || AES-GCM(PKCS#8 of a P-256 key with its public point, about 138 bytes) || tag (16). */
export const EC_W_MIN = 12 + 100 + 16;
export const EC_W_MAX = 12 + 200 + 16;
export const PRF_LEN = 32;
export const PRF_SALT = 32;

export function typeCode(t) {
  const c = typeof t === 'number' ? t : UNLOCK_TYPES[t];
  if (!TYPE_OF.has(c)) throw new LinkError('range', 'unlock type');
  return c;
}

export function typeName(c) {
  const t = TYPE_OF.get(c);
  if (!t) throw new LinkError('person-invalid', 'unlock type');
  return t;
}

/**
 * The type and id of an unlock key as they enter every KDF info, AAD and hseal context: t (1 byte) || SHA-256(id).
 * Fixed width, so unambiguous (C-20), and short: a credential id may be 1023 bytes, and Node's WebCrypto refuses an
 * HKDF info over 1024 bytes (found by the limits test, 2026-12-16).
 */
async function idPart(t, id) {
  if (!isBytes(id) || id.length < 1 || id.length > 1023) throw new LinkError('range', 'unlock id');
  return concat(Uint8Array.of(typeCode(t)), await sha256(id));
}

function checkPerson(personId) {
  if (!isBytes(personId) || personId.length !== 16) throw new LinkError('range', 'person_id');
}

function checkSecret(S) {
  if (!isBytes(S) || (S.length !== 32 && S.length !== 16)) throw new LinkError('range', 'unlock secret');
}

async function symKey(S, personId, t, id) {
  return hkdfToKey(S, { salt: personId, info: concat(L('unlock/sym/v1'), await idPart(t, id)) }, AES_KEY_ALG, ['encrypt', 'decrypt']);
}

async function kemPair(S, personId, t, id) {
  const seed = await hkdf(S, { salt: personId, info: concat(L('unlock/kem/v1'), await idPart(t, id)), length: 64 });
  try {
    return await MLKEM768.derive(seed);
  } finally {
    wipe(seed);
  }
}

async function ecwAad(personId, t, id) {
  return concat(L('unlock/ecw/v1'), personId, await idPart(t, id));
}

/**
 * The public point inside a P-256 PKCS#8 as WebCrypto writes it: the ECPrivateKey ends with
 * [1] { BIT STRING 0x00 || 0x04 || x || y }, and nothing follows it. Read by position, so the private scalar never
 * passes through a JWK string; newUnlockKey checks that this browser writes that shape before anything is sealed.
 */
const PUB_TAIL = Uint8Array.of(0xa1, 0x44, 0x03, 0x42, 0x00);
function pubOfPkcs8(pkcs8) {
  const at = pkcs8.length - 65 - PUB_TAIL.length;
  if (at < 0 || !sameBytes(pkcs8.subarray(at, at + PUB_TAIL.length), PUB_TAIL) || pkcs8[at + PUB_TAIL.length] !== 0x04) return null;
  return pkcs8.slice(at + PUB_TAIL.length);
}

/**
 * A new unlock key for secret `S` (a 32-byte PRF output or the 16-byte sheet entropy). Returns the public record
 * that goes into the ring, and the private halves for an immediate open. The caller wipes `S`.
 */
export async function newUnlockKey(S, { personId, t, id, day, list, salt = null }) {
  checkSecret(S);
  checkPerson(personId);
  // the salt S was asked with: a prf key has exactly one, any other key none (it would mean nothing there)
  if (t === 'prf' ? !isBytes(salt) || salt.length !== PRF_SALT : salt !== null) throw new LinkError('range', 'PRF salt');
  const kem = await kemPair(S, personId, t, id);
  const subtle = getSubtle();
  const ec = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const ecPub = new Uint8Array(await subtle.exportKey('raw', ec.publicKey));
  const pkcs8 = new Uint8Array(await subtle.exportKey('pkcs8', ec.privateKey));
  try {
    // A key that another browser could not open later must not be made at all.
    if (!sameBytes(pubOfPkcs8(pkcs8), ecPub)) throw new LinkError('unsupported', 'this browser writes P-256 PKCS#8 without its public point');
    const n = randomBytes(12);
    const ecW = concat(n, await aeadEncrypt(await symKey(S, personId, t, id), n, await ecwAad(personId, t, id), pkcs8));
    const ecPriv = await subtle.importKey('pkcs8', pkcs8, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
    const key = { t: typeName(typeCode(t)), id: id.slice(), ec_pub: ecPub, ek: kem.publicKey, ec_w: ecW, made_day: day, list: list ?? null, ...(t === 'prf' ? { salt: salt.slice() } : {}) };
    return { key, priv: { ec: ecPriv, kem: kem.privateKey, pub: { ec: ecPub, kem: kem.publicKey } } };
  } finally {
    wipe(pkcs8);
  }
}

/**
 * An unlock key's halves from its secret and its { t, id, ec_w }: all a device needs from the vault's outer part.
 * Returns { ec, kem, pub: { ec: ec_pub, kem: ek } }, the public half recomputed from S, never read from outside.
 * A wrong secret is LinkError('decrypt').
 */
export async function openUnlockKey(S, key, { personId }) {
  checkSecret(S);
  checkPerson(personId);
  if (!isBytes(key.ec_w) || key.ec_w.length < EC_W_MIN || key.ec_w.length > EC_W_MAX) throw new LinkError('person-invalid', 'ec_w');
  let pkcs8;
  try {
    pkcs8 = await aeadDecrypt(await symKey(S, personId, key.t, key.id), key.ec_w.subarray(0, 12), await ecwAad(personId, key.t, key.id), key.ec_w.subarray(12));
  } catch {
    throw new LinkError('decrypt', 'this secret does not open this unlock key');
  }
  try {
    const ecPub = pubOfPkcs8(pkcs8);
    if (!ecPub) throw new LinkError('person-invalid', 'unlock key without its public point');
    let ec;
    try {
      ec = await getSubtle().importKey('pkcs8', pkcs8, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
    } catch {
      throw new LinkError('person-invalid', 'unlock key does not import');
    }
    const kem = await kemPair(S, personId, key.t, key.id);
    return { ec, kem: kem.privateKey, pub: { ec: ecPub, kem: kem.publicKey } };
  } finally {
    wipe(pkcs8);
  }
}

export async function unlockCtx({ personId, lineageId, g, t, id }) {
  checkPerson(personId);
  if (!isBytes(lineageId) || lineageId.length !== 16) throw new LinkError('range', 'lineage_id');
  return concat(L('unlock/v1'), personId, lineageId, u32(g), await idPart(t, id));
}

export function unlockPub(key) {
  const pub = { ec: key.ec_pub, kem: key.ek };
  checkHybridPub(pub);
  return pub;
}

/** Wrap the 32-byte vault key to `key` (no secret needed). */
export async function wrapVaultKey(key, vk, ids) {
  if (!isBytes(vk) || vk.length !== 32) throw new LinkError('range', 'vault key');
  return hseal(unlockPub(key), vk, await unlockCtx({ ...ids, t: key.t, id: key.id }));
}

/**
 * Open a wrap with the unlock key's private halves. The public half is the one openUnlockKey recomputed (`priv.pub`),
 * or, for a parent entry, the parent's own seal_pub given as `key.ec_pub` and `key.ek`. Returns the 32 vault-key
 * bytes (the caller wipes them).
 */
export async function openVaultKey(priv, key, w, ids) {
  const pub = priv.pub ?? unlockPub(key);
  checkHybridPub(pub);
  const vk = await hopen(priv, pub, w, await unlockCtx({ ...ids, t: key.t, id: key.id }));
  if (vk.length !== 32) {
    wipe(vk);
    throw new LinkError('decrypt', 'vault key length');
  }
  return vk;
}

/**
 * The PRF input for one credential (red team C-23): first = SHA-256(L('prf/v1') || person_id || salt), with a random
 * 32-byte salt per credential, passed through evalByCredential.
 */
export function prfInput(personId, salt) {
  checkPerson(personId);
  if (!isBytes(salt) || salt.length !== PRF_SALT) throw new LinkError('range', 'PRF salt');
  return sha256(concat(L('prf/v1'), personId, salt));
}

/**
 * A PRF result as the browser returned it (ArrayBuffer or view, red team P-16), checked: exactly 32 bytes, else
 * null («no PRF»). Nothing else ever stands in for a PRF output.
 */
export function prfResult(clientExtensionResults, which = 'first') {
  const r = clientExtensionResults?.prf?.results?.[which];
  if (!r) return null;
  const b = r instanceof ArrayBuffer ? new Uint8Array(r.slice(0)) : ArrayBuffer.isView(r) ? new Uint8Array(r.buffer.slice(r.byteOffset, r.byteOffset + r.byteLength)) : null;
  return b && b.length === PRF_LEN ? b : null;
}

/** True when two PRF outputs agree (the double-get rule, red team P-04). Both are wiped by the caller. */
export function samePrf(a, b) {
  return sameBytes(a, b) && a.length === PRF_LEN;
}
