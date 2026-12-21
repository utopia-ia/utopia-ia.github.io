// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Hybrid sealing (spec 001-central-welcome-sealed, data-model §Hybrid seal): write a short secret (a key, ≤ 64
// bytes) to a recipient who holds a P-256 key pair and an ML-KEM-768 key pair, without being able to read it back.
//
//   eph          fresh P-256 key pair per seal
//   dh           ECDH(eph, pub.ec)                              32 bytes, the x coordinate
//   kem_ct, ss   ML-KEM-768.encaps(pub.kem)                     1088 and 32 bytes
//   k            HKDF(ikm = dh || ss, salt = eph_pub || kem_ct,
//                     info = L('hseal/v1') || SHA-256(pub.ec || pub.kem) || ctx)
//   out          eph_pub (65) || kem_ct (1088) || AES-256-GCM(k, nonce = 0^12, aad = ctx, msg)
//
// Both ciphertexts go in the salt and both recipient keys in the info: the negated-ephemeral problem of an x-only
// P-256 DH is closed (as in core/seal.js), and the KEM ciphertext and key are bound, which X-Wing leaves out. `k`
// is used once (a fresh ephemeral and a fresh encapsulation each time), so the zero nonce is safe. A tampered
// kem_ct gives ML-KEM's implicit-rejection secret, so every failure is the AEAD's: one error, `decrypt`.
// Sealing is anonymous: whoever relies on who wrote an hseal output checks it elsewhere (a signed vault, the hub's
// signature).

import { LinkError, concat, isBytes, wipe } from './bytes.js';
import { MLKEM768 } from './mlkem.js';
import { L } from './person-common.js';
import { AES_KEY_ALG, P256, aeadDecrypt, aeadEncrypt, hkdfToKey, sha256 } from './primitives.js';

export const EC_PUB = 65;
export const KEM_PUB = 1184;
export const KEM_CT = 1088;
export const HSEAL_OVERHEAD = EC_PUB + KEM_CT + 16;
export const HSEAL_MAX_MSG = 64;
const ZERO_NONCE = new Uint8Array(12);

const fail = () => new LinkError('decrypt', 'sealed value does not open');

export function checkHybridPub(pub) {
  if (!pub || !isBytes(pub.ec) || pub.ec.length !== EC_PUB || pub.ec[0] !== 0x04) throw new LinkError('range', 'hybrid public key: P-256 point');
  if (!isBytes(pub.kem) || pub.kem.length !== KEM_PUB) throw new LinkError('range', 'hybrid public key: ML-KEM-768 key');
}

async function sealKey(dh, ss, ephPub, kemCt, pub, ctx) {
  const ikm = concat(dh, ss);
  wipe(dh);
  wipe(ss);
  try {
    const info = concat(L('hseal/v1'), await sha256(concat(pub.ec, pub.kem)), ctx);
    return await hkdfToKey(ikm, { salt: concat(ephPub, kemCt), info }, AES_KEY_ALG, ['encrypt', 'decrypt']);
  } finally {
    wipe(ikm);
  }
}

/**
 * Seal `msg` (1..64 bytes) to `pub` = { ec: 65-byte P-256 point, kem: 1184-byte ML-KEM-768 key } under `ctx`.
 * `testEphemeral` and `testKemRandomness` are for vectors only: with both injected, the key repeats under a zero
 * nonce, so they must never reach a release (the build strips test paths, red team H-24).
 */
export async function hseal(pub, msg, ctx, { testEphemeral, testKemRandomness } = {}) {
  checkHybridPub(pub);
  if (!isBytes(msg) || msg.length < 1 || msg.length > HSEAL_MAX_MSG) throw new LinkError('range', 'hseal message');
  if (!isBytes(ctx)) throw new LinkError('range', 'hseal context');
  const eph = testEphemeral ?? (await P256.generate());
  const dh = await P256.dh(eph.privateKey, pub.ec);
  const kem = await MLKEM768.encapsulate(pub.kem, testKemRandomness ? { testRandomness: testKemRandomness } : {});
  const k = await sealKey(dh, kem.sharedSecret, eph.publicKey, kem.ciphertext, pub, ctx);
  return concat(eph.publicKey, kem.ciphertext, await aeadEncrypt(k, ZERO_NONCE, ctx, msg));
}

/**
 * Open `out` with `priv` = { ec: P-256 ECDH private CryptoKey, kem: ML-KEM-768 private key } whose public half is
 * `pub`. Every failure (a bad point, a wrong key, any tampering) is LinkError('decrypt'). The caller wipes the result.
 */
export async function hopen(priv, pub, out, ctx) {
  checkHybridPub(pub);
  if (!isBytes(out) || out.length < HSEAL_OVERHEAD + 1 || out.length > HSEAL_OVERHEAD + HSEAL_MAX_MSG) throw fail();
  if (!isBytes(ctx)) throw new LinkError('range', 'hseal context');
  const ephPub = out.slice(0, EC_PUB);
  const kemCt = out.slice(EC_PUB, EC_PUB + KEM_CT);
  if (ephPub[0] !== 0x04) throw fail();
  let dh;
  let ss;
  try {
    dh = await P256.dh(priv.ec, ephPub);
    ss = await MLKEM768.decapsulate(priv.kem, kemCt);
  } catch {
    wipe(dh);
    throw fail();
  }
  const k = await sealKey(dh, ss, ephPub, kemCt, pub, ctx);
  try {
    return await aeadDecrypt(k, ZERO_NONCE, ctx, out.subarray(EC_PUB + KEM_CT));
  } catch {
    throw fail();
  }
}

/** A fresh hybrid key pair (seal keys of an epoch). `priv.ec` is extractable only when `extractable` is asked. */
export async function newHybridKeyPair({ extractable = false } = {}) {
  const subtle = globalThis.crypto.subtle;
  const ec = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, extractable, ['deriveBits']);
  const ecPub = new Uint8Array(await subtle.exportKey('raw', ec.publicKey));
  const kem = await MLKEM768.generate();
  return { pub: { ec: ecPub, kem: kem.publicKey }, priv: { ec: ec.privateKey, kem: kem.privateKey } };
}
