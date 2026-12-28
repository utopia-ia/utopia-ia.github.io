// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// The identity key IK: ECDSA P-256 with SHA-256 through WebCrypto.
//
// Signatures are the 64-byte r || s form. ECDSA is malleable (s and n - s
// both verify), and several things here are named by a hash of what was
// signed, so signatures are normalized to low s when made and refused when
// high on verification: every signed object has exactly one accepted
// signature. Hashes that name objects are taken over the signed body anyway,
// never over the signature.
//
// The vault is the PKCS#8 copy of IK kept to add another device of the same
// person. It is wrapped with AES-256-GCM under a key the caller provides: one
// derived from a passkey PRF output where the platform has it (deriveVaultKey),
// or a non-extractable AES key otherwise, in which case any script running on
// the origin can unwrap it (plan §Keys, honest limit).

import { LinkError, concat, isBytes, wipe } from '../core/bytes.js';
import { AES_KEY_ALG, aeadDecrypt, aeadEncrypt, getSubtle, hkdfToKey, randomBytes } from '../core/primitives.js';
import { L, checkPub } from './common.js';

const ALG = { name: 'ECDSA', namedCurve: 'P-256' };
const SIGN = { name: 'ECDSA', hash: 'SHA-256' };
const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const HALF_N = N >> 1n;

function toBig(b) {
  let x = 0n;
  for (const v of b) x = (x << 8n) | BigInt(v);
  return x;
}

function fromBig(x, len) {
  const out = new Uint8Array(len);
  for (let i = len - 1; i >= 0; i--) {
    out[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return out;
}

/**
 * A fresh identity key. Returns the non-extractable signing key, the raw
 * public key and the PKCS#8 bytes for the vault (the caller wraps them with
 * wrapVault and wipes them).
 */
export async function generateIdentity() {
  const kp = await getSubtle().generateKey(ALG, true, ['sign', 'verify']);
  const pkcs8 = new Uint8Array(await getSubtle().exportKey('pkcs8', kp.privateKey));
  const publicKey = new Uint8Array(await getSubtle().exportKey('raw', kp.publicKey));
  const privateKey = await importIdentityPkcs8(pkcs8);
  return { privateKey, publicKey, pkcs8 };
}

/** PKCS#8 → non-extractable signing key. */
export function importIdentityPkcs8(pkcs8) {
  return getSubtle().importKey('pkcs8', pkcs8, ALG, false, ['sign']);
}

/** Fixed private key from JWK (tests and vectors only). */
export async function importIdentityJwk(jwk) {
  const privateKey = await getSubtle().importKey('jwk', jwk, ALG, false, ['sign']);
  const pub = await getSubtle().importKey('jwk', { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y }, ALG, true, ['verify']);
  return { privateKey, publicKey: new Uint8Array(await getSubtle().exportKey('raw', pub)) };
}

/** Sign `data`; the result is r || s with s ≤ n/2. */
export async function sign(privateKey, data) {
  const sig = new Uint8Array(await getSubtle().sign(SIGN, privateKey, data));
  if (sig.length !== 64) throw new LinkError('sig', 'unexpected signature length');
  const s = toBig(sig.subarray(32));
  if (s > HALF_N) sig.set(fromBig(N - s, 32), 32);
  return sig;
}

/** True only for a valid low-s signature by `pub` over `data`. */
export async function verify(pub, sig, data) {
  checkPub(pub, 'identity key');
  if (!isBytes(sig) || sig.length !== 64) return false;
  const r = toBig(sig.subarray(0, 32));
  const s = toBig(sig.subarray(32));
  if (r === 0n || r >= N || s === 0n || s > HALF_N) return false;
  let key;
  try {
    key = await getSubtle().importKey('raw', pub, ALG, false, ['verify']);
  } catch {
    return false;
  }
  return getSubtle().verify(SIGN, key, sig, data);
}

/** Throw LinkError('sig') unless verify() holds. */
export async function mustVerify(pub, sig, data, what = 'signature') {
  if (!(await verify(pub, sig, data))) throw new LinkError('sig', `bad ${what}`);
}

// ---------------------------------------------------------------- vault

/** Vault key from a passkey PRF output (32 bytes). */
export function deriveVaultKey(prfOutput) {
  if (!isBytes(prfOutput) || prfOutput.length !== 32) throw new LinkError('range', 'PRF output must be 32 bytes');
  return hkdfToKey(prfOutput, { info: L('vault') }, AES_KEY_ALG, ['encrypt', 'decrypt']);
}

/** Fallback vault key where no PRF exists: non-extractable, usable by any script on the origin. */
export function newLocalVaultKey() {
  return getSubtle().generateKey(AES_KEY_ALG, false, ['encrypt', 'decrypt']);
}

function vaultAad(ikPub) {
  return concat(L('vault'), checkPub(ikPub, 'identity key'));
}

/** nonce (12) || AES-256-GCM(pkcs8), bound to the identity's public key. */
export async function wrapVault(vaultKey, ikPub, pkcs8) {
  const nonce = randomBytes(12);
  return concat(nonce, await aeadEncrypt(vaultKey, nonce, vaultAad(ikPub), pkcs8));
}

/** Unwrap the vault into a non-extractable signing key. */
export async function unwrapVault(vaultKey, ikPub, wrapped) {
  if (!isBytes(wrapped) || wrapped.length < 12 + 16) throw new LinkError('decrypt', 'vault too short');
  const pkcs8 = await aeadDecrypt(vaultKey, wrapped.subarray(0, 12), vaultAad(ikPub), wrapped.subarray(12));
  try {
    return await importIdentityPkcs8(pkcs8);
  } finally {
    wipe(pkcs8);
  }
}
