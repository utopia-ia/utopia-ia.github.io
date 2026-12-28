// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Thin wrappers over WebCrypto: SHA-256, HKDF-SHA256, HMAC-SHA256, AES-256-GCM
// and the two Diffie-Hellman suites the spec allows (§5.4, §20):
//   suite 1  X25519 (default)
//   suite 2  P-256  (pre-decided fallback if WebKit cannot persist
//                    non-extractable X25519 keys; one suite per version)
// Private keys are always CryptoKey objects. Public keys travel as raw bytes.

import { LinkError, concat, isBytes, wipe } from './bytes.js';

const subtle = globalThis.crypto?.subtle;
const EMPTY = new Uint8Array(0);

export function getSubtle() {
  if (!subtle) throw new LinkError('unsupported', 'WebCrypto is not available');
  return subtle;
}

export function randomBytes(n) {
  const b = new Uint8Array(n);
  globalThis.crypto.getRandomValues(b);
  return b;
}

export async function sha256(data) {
  return new Uint8Array(await getSubtle().digest('SHA-256', data));
}

// ---------------------------------------------------------------- HKDF / HMAC

/** Import IKM bytes as a non-extractable HKDF key. Wipes nothing: callers own the bytes. */
export function importHkdfKey(ikm) {
  return getSubtle().importKey('raw', ikm, 'HKDF', false, ['deriveBits', 'deriveKey']);
}

function isHkdfKey(k) {
  return typeof CryptoKey !== 'undefined' && k instanceof CryptoKey && k.algorithm.name === 'HKDF';
}

/**
 * RFC 5869 HKDF-SHA256. `ikm` is bytes or a non-extractable HKDF CryptoKey;
 * `salt` defaults to empty, which RFC 5869 defines as HashLen zero bytes (an
 * empty HMAC key and a zero key are the same key). Returns `length` bytes.
 */
export async function hkdf(ikm, { salt = EMPTY, info = EMPTY, length = 32 } = {}) {
  if (!Number.isInteger(length) || length < 1 || length > 255 * 32) throw new LinkError('range', 'hkdf length');
  const key = isHkdfKey(ikm) ? ikm : await importHkdfKey(ikm);
  const out = await getSubtle().deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8);
  return new Uint8Array(out);
}

/** HKDF straight into a non-extractable CryptoKey (no key bytes in JS). */
export async function hkdfToKey(ikm, { salt = EMPTY, info = EMPTY }, algorithm, usages) {
  const key = isHkdfKey(ikm) ? ikm : await importHkdfKey(ikm);
  return getSubtle().deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, algorithm, false, usages);
}

export function importHmacKey(raw, usages = ['sign', 'verify']) {
  return getSubtle().importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, usages);
}

export async function hmac(key, data) {
  return new Uint8Array(await getSubtle().sign('HMAC', key, data));
}

/** HMAC verification inside WebCrypto (constant time in the implementation). */
export function hmacVerify(key, tag, data) {
  if (!isBytes(tag) || tag.length !== 32) return Promise.resolve(false);
  return getSubtle().verify('HMAC', key, tag, data);
}

export const HMAC_KEY_ALG = { name: 'HMAC', hash: 'SHA-256', length: 256 };
export const AES_KEY_ALG = { name: 'AES-GCM', length: 256 };

// ---------------------------------------------------------------- AES-256-GCM

export function importAesKey(raw) {
  if (!isBytes(raw) || raw.length !== 32) throw new LinkError('range', 'AES-256 key must be 32 bytes');
  return getSubtle().importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

/** AES-GCM with a 96-bit nonce and 128-bit tag; ciphertext = ct || tag. */
export async function aeadEncrypt(key, nonce, ad, plaintext) {
  const ct = await getSubtle().encrypt({ name: 'AES-GCM', iv: nonce, additionalData: ad, tagLength: 128 }, key, plaintext);
  return new Uint8Array(ct);
}

/** Throws LinkError('decrypt') on any authentication failure. */
export async function aeadDecrypt(key, nonce, ad, ciphertext) {
  if (!isBytes(ciphertext) || ciphertext.length < 16) throw new LinkError('decrypt', 'ciphertext too short');
  try {
    const pt = await getSubtle().decrypt({ name: 'AES-GCM', iv: nonce, additionalData: ad, tagLength: 128 }, key, ciphertext);
    return new Uint8Array(pt);
  } catch {
    throw new LinkError('decrypt', 'authentication failed');
  }
}

// ---------------------------------------------------------------- DH suites

const X25519_BASE = (() => {
  const b = new Uint8Array(32);
  b[0] = 9;
  return b;
})();

function allZero(b) {
  let d = 0;
  for (const x of b) d |= x;
  return d === 0;
}

/** Suite 1: X25519 (RFC 7748). Public keys are 32 raw bytes. */
export const X25519 = Object.freeze({
  id: '25519',
  publen: 32,
  dhlen: 32,

  /** Fresh key pair; the private key is never extractable. */
  async generate() {
    const kp = await getSubtle().generateKey({ name: 'X25519' }, false, ['deriveBits']);
    const pub = new Uint8Array(await getSubtle().exportKey('raw', kp.publicKey));
    return { privateKey: kp.privateKey, publicKey: pub };
  },

  /**
   * X25519(priv, pub). Rejects wrong lengths and the all-zero output that
   * small-order points produce (RFC 7748 §6.1; WebCrypto also throws).
   */
  async dh(privateKey, pub) {
    if (!isBytes(pub) || pub.length !== 32) throw new LinkError('dh', 'bad X25519 public key length');
    let out;
    try {
      const pk = await getSubtle().importKey('raw', pub, { name: 'X25519' }, true, []);
      out = new Uint8Array(await getSubtle().deriveBits({ name: 'X25519', public: pk }, privateKey, 256));
    } catch {
      throw new LinkError('dh', 'X25519 rejected the public key');
    }
    if (allZero(out)) throw new LinkError('dh', 'all-zero shared secret');
    return out;
  },

  /**
   * Import a fixed private scalar (test vectors only). The public key is
   * computed as X25519(k, 9) so the private key stays non-extractable.
   */
  async importPrivate(raw) {
    if (!isBytes(raw) || raw.length !== 32) throw new LinkError('range', 'X25519 private key must be 32 bytes');
    const pkcs8 = concat(Uint8Array.of(0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20), raw);
    const privateKey = await getSubtle().importKey('pkcs8', pkcs8, { name: 'X25519' }, false, ['deriveBits']);
    wipe(pkcs8);
    const base = await getSubtle().importKey('raw', X25519_BASE, { name: 'X25519' }, true, []);
    const pub = new Uint8Array(await getSubtle().deriveBits({ name: 'X25519', public: base }, privateKey, 256));
    return { privateKey, publicKey: pub };
  },
});

/**
 * Suite 2: ECDH P-256. The spec does not fix the wire encoding; we use the
 * 65-byte uncompressed SEC1 point (WebCrypto 'raw'), and the DH output is the
 * 32-byte x-coordinate. Compressed points are refused.
 */
export const P256 = Object.freeze({
  id: 'P256',
  publen: 65,
  dhlen: 32,

  async generate() {
    const kp = await getSubtle().generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
    const pub = new Uint8Array(await getSubtle().exportKey('raw', kp.publicKey));
    return { privateKey: kp.privateKey, publicKey: pub };
  },

  async dh(privateKey, pub) {
    if (!isBytes(pub) || pub.length !== 65 || pub[0] !== 0x04) throw new LinkError('dh', 'bad P-256 public key encoding');
    try {
      const pk = await getSubtle().importKey('raw', pub, { name: 'ECDH', namedCurve: 'P-256' }, true, []);
      return new Uint8Array(await getSubtle().deriveBits({ name: 'ECDH', public: pk }, privateKey, 256));
    } catch {
      throw new LinkError('dh', 'P-256 rejected the public key');
    }
  },

  /** Import a fixed private key from JWK (tests only; JWK carries the public point). */
  async importPrivateJwk(jwk) {
    const privateKey = await getSubtle().importKey('jwk', jwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
    const pubJwk = { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y };
    const pk = await getSubtle().importKey('jwk', pubJwk, { name: 'ECDH', namedCurve: 'P-256' }, true, []);
    return { privateKey, publicKey: new Uint8Array(await getSubtle().exportKey('raw', pk)) };
  },
});

export const SUITES = Object.freeze({ [X25519.id]: X25519, [P256.id]: P256 });

export { EMPTY };
