// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// rv-home challenge (SECURITY.md §17). A Central registers its home id at rv
// (`/v1/home`) and proves it holds BOTH private keys of its card: the P-256
// static and the ML-KEM-768 key. rv sends a fresh challenge; only the holder
// of both keys can answer it.
//
//   hid    = SHA-256(L('hid') || static_pub (65, uncompressed) || kem_pub (1184))
//   rv  -> {nonce (32), e_pub (65, a fresh P-256 key per challenge),
//           kem_ct (1088, Encaps(kem_pub))}
//   K      = HKDF-SHA256(salt = nonce, IKM = DH(static, e) || ss_kem,
//                        info = L('rv-home') || hid), 32 bytes
//   Central -> tag = HMAC-SHA256(K, L('rv-home') || hid || nonce || e_pub || kem_ct)
//
// L(name) is the label of people/common.js: ASCII "elffuss-people/v1/<name>",
// no length prefix; every field after it has a fixed width.
//
// The rv side (RvHomeVerifier) needs P-256 ECDH, HKDF and HMAC from WebCrypto
// and ML-KEM-768 encapsulation from core/mlkem.js, which is the vendored
// @noble module, not WebCrypto: it runs on a Node without native ML-KEM (22).
// The Central side (rvHomeAnswer) holds its static as a non-extractable P-256
// key and its KEM key as an opaque core/mlkem.js key. K never exists as bytes:
// HKDF derives it straight into a non-extractable HMAC key.

import { LinkError, concat, equalCT, isBytes, toHex, utf8, wipe } from './bytes.js';
import { MLKEM768 } from './mlkem.js';
import { HMAC_KEY_ALG, P256, getSubtle, hkdfToKey, hmac, randomBytes, sha256 } from './primitives.js';

export const RV_HOME_PROTO = 'elffuss-people/v1';
export const RV_HOME_NONCE_LEN = 32;
export const HID_LEN = 32;
export const RV_HOME_TAG_LEN = 32;
const PUB_LEN = 65;

/** The label L(name) of people/common.js. */
export function rvHomeLabel(name) {
  return utf8(`${RV_HOME_PROTO}/${name}`);
}

function checkPub(b, what) {
  if (!isBytes(b) || b.length !== PUB_LEN || b[0] !== 0x04) throw new LinkError('range', `${what} must be a 65-byte uncompressed P-256 point`);
  return b;
}

function checkLen(b, n, what) {
  if (!isBytes(b) || b.length !== n) throw new LinkError('range', `${what} must be ${n} bytes`);
  return b;
}

function allZero(b) {
  let d = 0;
  for (const x of b) d |= x;
  return d === 0;
}

/** hid = SHA-256(L('hid') || static_pub || kem_pub): 32 bytes. */
export async function homeId(staticPub, kemPub) {
  checkPub(staticPub, 'static_pub');
  checkLen(kemPub, MLKEM768.publicKeyLength, 'kem_pub');
  return sha256(concat(rvHomeLabel('hid'), staticPub, kemPub));
}

/** A challenge as it travels: { nonce, e_pub, kem_ct }, every field checked. */
export function checkChallenge(c) {
  if (!c || typeof c !== 'object') throw new LinkError('schema', 'challenge must be an object');
  checkLen(c.nonce, RV_HOME_NONCE_LEN, 'nonce');
  checkPub(c.e_pub, 'e_pub');
  checkLen(c.kem_ct, MLKEM768.ciphertextLength, 'kem_ct');
  return c;
}

/** DH output, refused when the point is invalid (LinkError 'dh' from the suite) or the output is all zero. */
async function dhChecked(suite, privateKey, pub) {
  const out = await suite.dh(privateKey, pub);
  if (!isBytes(out) || out.length !== 32 || allZero(out)) {
    if (isBytes(out)) wipe(out);
    throw new LinkError('dh', 'rv-home DH output is zero or malformed');
  }
  return out;
}

/** HMAC input: L('rv-home') || hid || nonce || e_pub || kem_ct. */
function macInput(hid, c) {
  return concat(rvHomeLabel('rv-home'), hid, c.nonce, c.e_pub, c.kem_ct);
}

/** K = HKDF(salt = nonce, IKM = dh || ss_kem, info = L('rv-home') || hid), as a non-extractable HMAC key. */
async function deriveK(dh, ssKem, hid, nonce, usages) {
  const ikm = concat(dh, ssKem);
  try {
    return await hkdfToKey(ikm, { salt: nonce, info: concat(rvHomeLabel('rv-home'), hid) }, HMAC_KEY_ALG, usages);
  } finally {
    wipe(ikm);
  }
}

/**
 * Central side: the tag for an rv challenge.
 * @param {object} keys
 * @param {{privateKey: CryptoKey, publicKey: Uint8Array}} keys.staticKey  the card's P-256 static
 * @param {object} keys.kemKey   the card's ML-KEM-768 private key (core/mlkem.js handle)
 * @param {object} challenge     { nonce, e_pub, kem_ct }
 * @param {object} [o]
 * @param {Set<string>} [o.seen] nonces already answered on this registration; a repeat is refused
 * @param {object} [o.suite]     DH suite (TESTS ONLY; P-256 in use)
 */
export async function rvHomeAnswer({ staticKey, kemKey }, challenge, { seen, suite = P256 } = {}) {
  checkChallenge(challenge);
  if (!staticKey?.privateKey) throw new LinkError('range', 'missing static key');
  const hid = await homeId(staticKey.publicKey, MLKEM768.publicKeyOf(kemKey));
  const n = toHex(challenge.nonce);
  if (seen?.has(n)) throw new LinkError('replay', 'nonce already answered');
  const dh = await dhChecked(suite, staticKey.privateKey, challenge.e_pub);
  let ss;
  try {
    ss = await MLKEM768.decapsulate(kemKey, challenge.kem_ct);
    const k = await deriveK(dh, ss, hid, challenge.nonce, ['sign']);
    seen?.add(n);
    return await hmac(k, macInput(hid, challenge));
  } finally {
    wipe(dh);
    if (ss) wipe(ss);
  }
}

/**
 * Central side with a budget (SECURITY.md §17): every answer costs a DH and an
 * ML-KEM decapsulation with the card's long-lived keys, and rv chooses the
 * ciphertexts. A hostile rv must not get them without limit. One answer per
 * registration (a /v1/home connection), and at most `maxRegistrations`
 * registrations per `windowMs`.
 */
export class RvHomeAnswerer {
  constructor(keys, { now = () => Date.now(), maxRegistrations = 30, windowMs = 3_600_000, suite = P256 } = {}) {
    this.keys = keys;
    this.now = now;
    this.maxRegistrations = maxRegistrations;
    this.windowMs = windowMs;
    this.suite = suite;
    this.starts = []; // times of the registrations still inside the window
    this.open = false; // a registration is waiting for its one challenge
  }

  /** A new registration. Refused with 'limit' once the window's budget is spent. */
  register() {
    const t = this.now();
    while (this.starts.length && t - this.starts[0] > this.windowMs) this.starts.shift();
    if (this.starts.length >= this.maxRegistrations) throw new LinkError('limit', 'too many rv-home registrations: wait before registering again');
    this.starts.push(t);
    this.open = true;
  }

  /** The tag for the registration's challenge. A second challenge on the same registration is refused ('limit'). */
  async answer(challenge) {
    if (!this.open) throw new LinkError('limit', 'one rv-home answer per registration');
    this.open = false; // synchronously, before any await: overlapping calls cannot both answer
    return rvHomeAnswer(this.keys, challenge, { suite: this.suite });
  }
}

/**
 * rv side: issues challenges and checks answers. Each challenge is answered
 * once (the first answer consumes it, right or wrong) within `ttlMs`, and only
 * on the connection that asked for it. The comparison runs in WebCrypto (HMAC
 * verify), in constant time.
 *
 * Budgets (review of dd10b0b): passing the hid check costs a requester nothing,
 * while each challenge costs rv a key generation, a DH and an ML-KEM
 * encapsulation. So the budget follows the requester, never the hid (anyone can
 * name a victim's public hid):
 *   - `owner`: the requesting connection. It has at most ONE outstanding
 *     challenge; a new registration on it replaces the last one.
 *   - `ip`: its address. At most `maxPerIp` challenges are outstanding per address.
 *   - `maxPending` overall, as a last resort: when it is full, a newcomer evicts
 *     the oldest challenge of the address holding the most, unless its own
 *     address is (nearly) that heavy, in which case it gets 'limit'.
 * The slot is reserved in the same synchronous step as the checks, before the
 * first await, so a burst of concurrent registrations cannot overshoot.
 * The wiring adds a per-address registration rate (nginx) and closes the
 * connection after a wrong or late answer.
 */
export class RvHomeVerifier {
  constructor({ now = () => Date.now(), ttlMs = 30_000, maxPending = 4096, maxPerIp = 64, suite = P256 } = {}) {
    this.now = now;
    this.ttlMs = ttlMs;
    this.maxPending = maxPending;
    this.maxPerIp = maxPerIp;
    this.suite = suite;
    // hex(nonce) -> { owner, ip, at, ready, hid, key, data }, in issue order.
    this.pending = new Map();
    this.byOwner = new Map(); // owner -> hex(nonce) of its outstanding challenge
    this.perIp = new Map(); // ip -> outstanding challenges
    // Fixed nonces of test vectors, remembered for 2 x ttl so one is never issued
    // twice. A random 32-byte nonce cannot repeat, so it is not remembered.
    this.testNonces = new Map();
  }

  /** Drop expired entries. Both maps are in time order, so this stops at the first live one. */
  prune() {
    const t = this.now();
    for (const [n, p] of this.pending) {
      if (t - p.at <= this.ttlMs) break;
      this.drop(n);
    }
    for (const [n, at] of this.testNonces) {
      if (t - at <= 2 * this.ttlMs) break;
      this.testNonces.delete(n);
    }
  }

  drop(n) {
    const p = this.pending.get(n);
    if (!p) return;
    this.pending.delete(n);
    if (this.byOwner.get(p.owner) === n) this.byOwner.delete(p.owner);
    const c = (this.perIp.get(p.ip) ?? 1) - 1;
    if (c > 0) this.perIp.set(p.ip, c);
    else this.perIp.delete(p.ip);
  }

  /** Synchronous: the requester's budgets, then a placeholder in its name. */
  reserve(n, owner, ip) {
    const prev = this.byOwner.get(owner);
    if (prev !== undefined) this.drop(prev);
    if ((this.perIp.get(ip) ?? 0) >= this.maxPerIp) throw new LinkError('limit', 'too many pending rv-home challenges from this address');
    if (this.pending.size >= this.maxPending) this.evictHeaviest(ip);
    this.pending.set(n, { owner, ip, at: this.now(), ready: false });
    this.byOwner.set(owner, n);
    this.perIp.set(ip, (this.perIp.get(ip) ?? 0) + 1);
  }

  evictHeaviest(ip) {
    let worst;
    let most = 0;
    for (const [a, c] of this.perIp) {
      if (c > most) {
        worst = a;
        most = c;
      }
    }
    if (most <= (this.perIp.get(ip) ?? 0) + 1) throw new LinkError('limit', 'too many pending rv-home challenges');
    for (const [n, p] of this.pending) {
      if (p.ip === worst) {
        this.drop(n);
        return;
      }
    }
  }

  /**
   * A challenge for a registration { hid, staticPub, kemPub } from connection
   * `owner` at address `ip`. Refuses a hid that is not the hash of the two keys
   * ('hid'), an invalid point ('dh'), a KEM key that fails FIPS 203 §7.2 ('kem'),
   * a spent budget ('limit').
   * @param {object} [test] { nonce, ephemeral, kemRandomness } (TEST VECTORS ONLY)
   */
  async challenge({ hid, staticPub, kemPub, owner, ip = '' }, test = {}) {
    if (owner === undefined || owner === null) throw new LinkError('range', 'owner (the requesting connection) is required');
    checkLen(hid, HID_LEN, 'hid');
    checkPub(staticPub, 'static_pub');
    checkLen(kemPub, MLKEM768.publicKeyLength, 'kem_pub');
    this.prune();
    const nonce = test.nonce ? test.nonce.slice() : randomBytes(RV_HOME_NONCE_LEN);
    const n = toHex(nonce);
    if (this.pending.has(n) || this.testNonces.has(n)) throw new LinkError('replay', 'nonce already issued');
    this.reserve(n, owner, ip);
    let sharedSecret;
    let dh;
    try {
      if (!equalCT(await homeId(staticPub, kemPub), hid)) throw new LinkError('hid', 'hid is not the hash of these keys');
      const e = test.ephemeral ?? (await this.suite.generate());
      let ciphertext;
      ({ ciphertext, sharedSecret } = await MLKEM768.encapsulate(kemPub, test.kemRandomness ? { testRandomness: test.kemRandomness } : {}));
      dh = await dhChecked(this.suite, e.privateKey, staticPub);
      const c = { nonce, e_pub: e.publicKey.slice(), kem_ct: ciphertext };
      const key = await deriveK(dh, sharedSecret, hid, nonce, ['verify']);
      const p = this.pending.get(n);
      if (!p) throw new LinkError('limit', 'the challenge was replaced or evicted before it was issued');
      Object.assign(p, { hid: hid.slice(), key, data: macInput(hid, c), ready: true });
      if (test.nonce) this.testNonces.set(n, this.now());
      return c;
    } catch (e) {
      this.drop(n);
      throw e;
    } finally {
      if (sharedSecret) wipe(sharedSecret);
      if (dh) wipe(dh);
    }
  }

  /**
   * True when `tag` answers the challenge with this nonce, on the connection
   * that asked for it. One answer per challenge: the first one consumes it,
   * right or wrong. An answer from another connection is refused and does not
   * consume the challenge.
   */
  async verify(nonce, tag, owner) {
    if (!isBytes(nonce) || nonce.length !== RV_HOME_NONCE_LEN) return false;
    const n = toHex(nonce);
    const p = this.pending.get(n);
    if (!p || !p.ready || p.owner !== owner) return false;
    this.drop(n);
    if (this.now() - p.at > this.ttlMs) return false;
    if (!isBytes(tag) || tag.length !== RV_HOME_TAG_LEN) return false;
    return getSubtle().verify('HMAC', p.key, tag, p.data);
  }
}
