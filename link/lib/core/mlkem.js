// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// ML-KEM-768 (FIPS 203): the ONE KEM implementation of this package. Link v2
// uses it for the ephemeral `e1`/`ekem1` tokens of its hybrid handshakes
// (noise.js, SECURITY.md §15); other protocols of the package (the hybrid
// PQXDH of «people in chat») use the same module and the same vectors
// (spec/test-vectors/mlkem768.json).
//
// Implementation: @noble/post-quantum 0.7.1, vendored (vendor/PIN.json,
// tools/vendor-noble.mjs). WebKit has no ML-KEM in WebCrypto (measured
// 2026-12-06), so the private key is JS memory, unlike the non-extractable
// DH keys. What this module guarantees instead:
//   - private keys are opaque objects: no property exposes the seed or the
//     decapsulation key, and structuredClone / IndexedDB refuse them (they
//     carry a function), so they can never be stored by accident;
//   - long-term keys go to storage only through wrapPrivate(): the 64-byte
//     seed (d || z) wrapped with the keys DB's non-extractable AES-KW key,
//     as core/profile-keys.js does for the profile secrets;
//   - wipe() overwrites the seed and the decapsulation key.
// Input checks (FIPS 203 §7.2 / §7.3): encapsulation keys must be 1184 bytes
// and pass the modulus check; ciphertexts must be 1088 bytes; a malformed
// ciphertext of the right length yields the implicit-rejection secret, so a
// Noise handshake then fails at its next AEAD. All functions are async so a
// native WebCrypto implementation can replace this one without API changes.

import { ml_kem768 } from '../vendor/noble-post-quantum-0.7.1/ml-kem.js';
import { LinkError, equalCT, isBytes, wipe } from './bytes.js';
import { getSubtle } from './primitives.js';

const PUB_LEN = 1184;
const CT_LEN = 1088;
const SS_LEN = 32;
const SEED_LEN = 64;
const DK_LEN = 2400;
const WRAPPED_LEN = SEED_LEN + 8; // RFC 3394 adds one 64-bit block
const SEED_KEY_ALG = { name: 'HMAC', hash: 'SHA-256', length: SEED_LEN * 8 };

// privateKey object -> { seed, dk, pub }. The object itself holds no key bytes.
const SECRETS = new WeakMap();

function makePrivate(seed, dk, pub) {
  const key = Object.freeze({
    type: 'private',
    algorithm: 'ML-KEM-768',
    // A function property: structuredClone and IndexedDB throw DataCloneError
    // instead of storing a key that would lose its secret (cf. WebKit X25519).
    wipe() {
      const s = SECRETS.get(key);
      if (!s) return;
      wipe(s.seed);
      wipe(s.dk);
      SECRETS.delete(key);
    },
  });
  SECRETS.set(key, { seed, dk, pub });
  return key;
}

function secretOf(privateKey) {
  const s = SECRETS.get(privateKey);
  if (!s) throw new LinkError('kem', 'not an ML-KEM-768 private key (or already wiped)');
  return s;
}

function fromSeed(seed) {
  if (!isBytes(seed) || seed.length !== SEED_LEN) throw new LinkError('range', 'ML-KEM-768 seed must be 64 bytes');
  // `own` is the only copy of the seed this module keeps: noble leaves a caller's seed untouched and copies z into
  // the secret key, so keygen gets `own` itself (no second, never-wiped copy) and `own` is wiped with the key.
  const own = seed.slice();
  let kp;
  try {
    kp = ml_kem768.keygen(own);
  } catch (e) {
    wipe(own);
    throw e;
  }
  const { publicKey, secretKey } = kp;
  if (publicKey.length !== PUB_LEN || secretKey.length !== DK_LEN) {
    wipe(own);
    wipe(secretKey);
    throw new LinkError('kem', 'unexpected ML-KEM-768 key sizes');
  }
  return { privateKey: makePrivate(own, secretKey, publicKey.slice()), publicKey };
}

export const MLKEM768 = Object.freeze({
  id: 'MLKEM768',
  publicKeyLength: PUB_LEN,
  ciphertextLength: CT_LEN,
  sharedSecretLength: SS_LEN,
  seedLength: SEED_LEN,
  wrappedLength: WRAPPED_LEN,

  /**
   * Fresh key pair: `privateKey` is opaque, `publicKey` the 1184-byte
   * encapsulation key. `testSeed` (64 bytes) is for test vectors ONLY.
   */
  async generate({ testSeed } = {}) {
    const seed = testSeed ?? globalThis.crypto.getRandomValues(new Uint8Array(SEED_LEN));
    try {
      return fromSeed(seed);
    } finally {
      if (!testSeed) wipe(seed);
    }
  },

  /**
   * A key pair derived from a 64-byte secret seed (d || z), for keys that must be re-derivable from a secret the
   * person holds: the ML-KEM half of a sealed profile's unlock key (core/person-unlock.js). The caller wipes `seed`;
   * this module keeps only its own copy, wiped with the key.
   */
  async derive(seed) {
    if (!isBytes(seed) || seed.length !== SEED_LEN) throw new LinkError('range', 'ML-KEM-768 seed must be 64 bytes');
    return fromSeed(seed);
  },

  /**
   * Encapsulate to raw public key bytes (FIPS 203 §7.2 checks). Returns
   * { ciphertext (1088), sharedSecret (32, raw: the caller wipes it) }.
   * `testRandomness` (the 32-byte m of Algorithm 17) is for vectors ONLY.
   */
  async encapsulate(publicKey, { testRandomness } = {}) {
    if (!isBytes(publicKey) || publicKey.length !== PUB_LEN) throw new LinkError('kem', 'ML-KEM-768 public key must be 1184 bytes');
    let r;
    const m = testRandomness ? testRandomness.slice() : undefined;
    try {
      r = m ? ml_kem768.encapsulate(publicKey, m) : ml_kem768.encapsulate(publicKey);
    } catch {
      throw new LinkError('kem', 'ML-KEM-768 public key rejected (FIPS 203 modulus check)');
    } finally {
      if (m) wipe(m);
    }
    return { ciphertext: r.cipherText, sharedSecret: r.sharedSecret };
  },

  /** Shared secret (32 raw bytes) for `ciphertext`; implicit rejection on a bad one. */
  async decapsulate(privateKey, ciphertext) {
    const s = secretOf(privateKey);
    if (!isBytes(ciphertext) || ciphertext.length !== CT_LEN) throw new LinkError('kem', 'ML-KEM-768 ciphertext must be 1088 bytes');
    try {
      return ml_kem768.decapsulate(ciphertext, s.dk);
    } catch {
      throw new LinkError('kem', 'ML-KEM-768 decapsulation failed');
    }
  },

  /** The encapsulation key of a private key (raw bytes, a copy). */
  publicKeyOf(privateKey) {
    return secretOf(privateKey).pub.slice();
  },

  isPrivateKey(k) {
    return SECRETS.has(k);
  },

  /**
   * Wrap the 64-byte seed (d || z) with a non-extractable AES-KW key (the keys
   * DB's KEK): 72 bytes, the only form in which a long-term ML-KEM private key
   * may be stored. The seed passes through a temporary extractable HMAC key,
   * as profile-keys.js does for ps_P.
   */
  async wrapPrivate(kwKey, privateKey) {
    const s = secretOf(privateKey);
    const tmp = await getSubtle().importKey('raw', s.seed, SEED_KEY_ALG, true, ['sign']);
    return new Uint8Array(await getSubtle().wrapKey('raw', tmp, kwKey, 'AES-KW'));
  },

  /**
   * Inverse of wrapPrivate(). With `publicKey`, the unwrapped key must
   * re-derive exactly that encapsulation key (a swapped or stale blob fails).
   */
  async unwrapPrivate(kwKey, wrapped, { publicKey } = {}) {
    if (!isBytes(wrapped) || wrapped.length !== WRAPPED_LEN) throw new LinkError('kem', 'wrapped ML-KEM-768 key must be 72 bytes');
    let seed = null;
    try {
      const tmp = await getSubtle().unwrapKey('raw', wrapped, kwKey, 'AES-KW', SEED_KEY_ALG, true, ['sign']);
      seed = new Uint8Array(await getSubtle().exportKey('raw', tmp));
    } catch {
      throw new LinkError('kem', 'ML-KEM-768 key does not unwrap with this key');
    }
    try {
      const kp = fromSeed(seed);
      if (publicKey !== undefined && !(isBytes(publicKey) && publicKey.length === PUB_LEN && equalCT(publicKey, kp.publicKey))) {
        kp.privateKey.wipe();
        throw new LinkError('kem', 'unwrapped ML-KEM-768 key does not match the expected public key');
      }
      return kp.privateKey;
    } finally {
      wipe(seed);
    }
  },
});
