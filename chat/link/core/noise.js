// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Noise Protocol Framework (revision 34) on WebCrypto, cipher AESGCM, hash
// SHA256, DH from primitives.js. The engine is driven by token lists so the
// official cacophony/snow vectors can exercise it; the protocol itself only
// uses the patterns exported at the bottom: v1 §5.4 XXpsk0 and §6.2 IKpsk2,
// and v2 (SECURITY.md §15) the same two with the "hfs" modifier of the Noise
// KEM-based hybrid forward secrecy extension (rev. 1): tokens `e1` / `ekem1`
// carry an ephemeral ML-KEM-768 key and ciphertext, and the KEM output is
// mixed in with MixKey right after the ciphertext. XKhfs and NKhfs
// (SECURITY.md §16) are for Messages: Central to Central, and a device without
// a Central to a Central; KKhfs is there too, unused in Messages v1.
//
// Choices beyond the Noise spec, all documented in SECURITY.md:
//  - PSKs are non-extractable HKDF CryptoKeys; MixKeyAndHash runs inside
//    WebCrypto HKDF (Noise HKDF == RFC 5869 HKDF with salt = ck, info = "").
//  - A remote "e" or "s" equal to our own is refused (reflection guard).
//  - Any failure poisons the handshake; it can never be resumed.
//  - Optional fixed-size framing (padTo): payload = u16 len || body || zeros,
//    so every wire message is exactly padTo bytes (RV frames are 4096, §6.2).
//  - Transport CipherStates refuse to go past `maxMessages` (2^24, §6.7).

import { LinkError, concat, equalCT, isBytes, readU16be, u16be, u64be, utf8, wipe } from './bytes.js';
import { X25519, aeadDecrypt, aeadEncrypt, hkdf, importAesKey, importHkdfKey, sha256, EMPTY } from './primitives.js';
import { MLKEM768 } from './mlkem.js';

const HASHLEN = 32;
const TAGLEN = 16;
export const NOISE_MAX_MESSAGE = 65535;
export const DEFAULT_MAX_MESSAGES = 2 ** 24; // §6.7

// ---------------------------------------------------------------- CipherState

export class CipherState {
  /** @param {CryptoKey|null} key AES-256-GCM key or null (no key yet). */
  constructor(key, { maxMessages = DEFAULT_MAX_MESSAGES } = {}) {
    if (!Number.isSafeInteger(maxMessages) || maxMessages < 1) throw new LinkError('range', 'maxMessages');
    this.k = key;
    this.n = 0;
    this.max = maxMessages;
    this.failed = false;
  }

  static async fromBytes(raw, opts) {
    return new CipherState(await importAesKey(raw), opts);
  }

  hasKey() {
    return this.k !== null;
  }

  /** Remaining messages before a full reconnect is required. */
  remaining() {
    return this.max - this.n;
  }

  nonce() {
    // AESGCM nonce: 32 bits of zeros followed by the 64-bit big-endian counter.
    return concat(new Uint8Array(4), u64be(this.n));
  }

  check() {
    if (this.failed) throw new LinkError('decrypt', 'cipher state poisoned by an earlier failure');
    // The counter is checked before use and never wraps (§6.7).
    if (this.n >= this.max) throw new LinkError('rekey', 'message limit reached: reconnect');
  }

  /**
   * Take the next nonce and advance the counter in the same synchronous step,
   * before any await: two overlapping calls on one cipher state get two
   * different nonces (in call order), never the same one.
   */
  takeNonce() {
    this.check();
    const nonce = this.nonce();
    this.n += 1;
    return nonce;
  }

  async encryptWithAd(ad, plaintext) {
    if (!this.hasKey()) return plaintext.slice();
    const nonce = this.takeNonce();
    try {
      return await aeadEncrypt(this.k, nonce, ad, plaintext);
    } catch (e) {
      // The nonce is spent either way; never let a later call retry under it.
      this.failed = true;
      throw e;
    }
  }

  async decryptWithAd(ad, ciphertext) {
    if (!this.hasKey()) return ciphertext.slice();
    const nonce = this.takeNonce();
    try {
      return await aeadDecrypt(this.k, nonce, ad, ciphertext);
    } catch (e) {
      // A reliable, ordered channel never legitimately loses, repeats or
      // reorders a message, so the first failure ends this cipher state.
      this.failed = true;
      throw e;
    }
  }

  /** Transport API: no associated data. */
  encrypt(plaintext) {
    return this.encryptWithAd(EMPTY, plaintext);
  }

  decrypt(ciphertext) {
    return this.decryptWithAd(EMPTY, ciphertext);
  }
}

// ---------------------------------------------------------------- SymmetricState

/** Noise HKDF(ck, ikm, n): RFC 5869 with salt = ck and empty info. */
async function noiseHkdf(ck, ikm, n) {
  const out = await hkdf(ikm, { salt: ck, length: n * HASHLEN });
  const parts = [];
  for (let i = 0; i < n; i++) parts.push(out.slice(i * HASHLEN, (i + 1) * HASHLEN));
  wipe(out);
  return parts;
}

class SymmetricState {
  static async init(protocolName) {
    const st = new SymmetricState();
    const name = utf8(protocolName);
    if (name.length <= HASHLEN) {
      st.h = new Uint8Array(HASHLEN);
      st.h.set(name);
    } else {
      st.h = await sha256(name);
    }
    st.ck = st.h.slice();
    st.cs = new CipherState(null);
    return st;
  }

  async mixKey(ikm) {
    const [ck, tk] = await noiseHkdf(this.ck, ikm, 2);
    wipe(this.ck);
    this.ck = ck;
    this.cs = await CipherState.fromBytes(tk);
    wipe(tk);
  }

  async mixHash(data) {
    this.h = await sha256(concat(this.h, data));
  }

  /** `psk` is a non-extractable HKDF CryptoKey holding exactly 32 bytes. */
  async mixKeyAndHash(psk) {
    const [ck, th, tk] = await noiseHkdf(this.ck, psk, 3);
    wipe(this.ck);
    this.ck = ck;
    await this.mixHash(th);
    this.cs = await CipherState.fromBytes(tk);
    wipe(th);
    wipe(tk);
  }

  async encryptAndHash(plaintext) {
    const ct = await this.cs.encryptWithAd(this.h, plaintext);
    await this.mixHash(ct);
    return ct;
  }

  async decryptAndHash(ciphertext) {
    const pt = await this.cs.decryptWithAd(this.h, ciphertext);
    await this.mixHash(ciphertext);
    return pt;
  }

  /** Returns the two raw split keys (caller imports and wipes them). */
  async split() {
    return noiseHkdf(this.ck, EMPTY, 2);
  }
}

// ---------------------------------------------------------------- padding

/** u16 length || body || zeros, total `size` bytes. */
export function pad(body, size) {
  if (!isBytes(body)) throw new LinkError('type', 'payload must be bytes');
  if (size < 2 || body.length > size - 2) throw new LinkError('length', `payload too large for frame (${body.length} > ${size - 2})`);
  const out = new Uint8Array(size);
  out.set(u16be(body.length), 0);
  out.set(body, 2);
  return out;
}

/** Strict inverse of pad(): exact size, declared length in range, zero padding. */
export function unpad(framed, size) {
  if (!isBytes(framed) || framed.length !== size || size < 2) throw new LinkError('padding', 'wrong padded size');
  const len = readU16be(framed, 0);
  if (len > size - 2) throw new LinkError('padding', 'declared length out of range');
  let d = 0;
  for (let i = 2 + len; i < size; i++) d |= framed[i];
  if (d !== 0) throw new LinkError('padding', 'non-zero padding');
  return framed.slice(2, 2 + len);
}

// ---------------------------------------------------------------- HandshakeState

const DH_TOKENS = new Set(['ee', 'es', 'se', 'ss']);
const KEM_TOKENS = new Set(['e1', 'ekem1']);
const ALL_TOKENS = new Set(['e', 's', 'psk', ...DH_TOKENS, ...KEM_TOKENS]);

/**
 * Hybrid suite for the "hfs" modifier: the DH functions of `dh` plus a KEM.
 * The Noise name of the DH section is "<dh>+<kem>", e.g. "P256+MLKEM768".
 */
export function hybridSuite(dh, kem = MLKEM768) {
  if (!dh?.id || dh.kem) throw new LinkError('pattern', 'hybridSuite needs a plain DH suite');
  return Object.freeze({ ...dh, id: `${dh.id}+${kem.id}`, kem });
}

/**
 * Pattern descriptor: { name, pre: { i: [...], r: [...] }, msgs: [[tokens]...] }.
 * Message i (0-based) is written by the initiator when i is even.
 */
function checkPattern(p) {
  if (!p || typeof p.name !== 'string' || !Array.isArray(p.msgs) || p.msgs.length < 1) throw new LinkError('pattern', 'bad descriptor');
  for (const m of p.msgs) for (const t of m) if (!ALL_TOKENS.has(t)) throw new LinkError('pattern', `unknown token ${t}`);
  for (const t of [...(p.pre?.i ?? []), ...(p.pre?.r ?? [])]) if (t !== 'e' && t !== 's') throw new LinkError('pattern', 'bad pre-message');
  return p;
}

export class Handshake {
  /**
   * @param {object} o
   * @param {object} o.pattern     descriptor (XXpsk0 or IKpsk2 in production)
   * @param {object} [o.suite]     X25519 (default) or P256
   * @param {boolean} o.initiator
   * @param {Uint8Array} o.prologue
   * @param {{privateKey, publicKey}} [o.s]   local static key pair
   * @param {Uint8Array} [o.rs]   remote static public key, ONLY for a pattern whose
   *        remote static is a pre-message (IK, NK, KK, XK initiator). Refused for a
   *        pattern that receives it on the wire (XX, the XK responder): the engine
   *        would replace it with whatever arrives. Pin a received static with
   *        verifyRemoteStatic instead.
   * @param {CryptoKey[]} [o.psks] HKDF keys consumed in order by psk tokens
   * @param {{privateKey, publicKey}} [o.e]   fixed ephemeral (TEST VECTORS ONLY)
   * @param {Uint8Array} [o.testE1Seed]  fixed 64-byte ML-KEM seed for `e1` (TEST VECTORS ONLY)
   * @param {Uint8Array} [o.testKemRandomness] fixed 32-byte m for `ekem1` (TEST VECTORS ONLY)
   * @param {(rs:Uint8Array)=>void|Promise<void>} [o.verifyRemoteStatic] called as soon
   *        as the remote static is decrypted, before the rest of the message;
   *        throwing aborts the handshake.
   * @param {number} [o.maxMessages] transport limit per direction (default 2^24)
   */
  static async create(o) {
    const hs = new Handshake();
    hs.pattern = checkPattern(o.pattern);
    hs.suite = o.suite ?? X25519;
    const usesKem = hs.pattern.msgs.some((m) => m.some((t) => KEM_TOKENS.has(t)));
    if (usesKem !== !!hs.suite.kem) throw new LinkError('pattern', usesKem ? 'pattern needs a hybrid suite' : 'hybrid suite needs an hfs pattern');
    hs.e1 = null; // local KEM key pair, { privateKey, publicKey }
    hs.re1 = null; // remote KEM public key
    hs.kemMixed = false; // an ML-KEM output is in the chaining key (see postQuantum)
    hs.testE1Seed = o.testE1Seed ?? null;
    hs.testKemRandomness = o.testKemRandomness ?? null;
    hs.initiator = !!o.initiator;
    const remotePre = (hs.initiator ? hs.pattern.pre?.r : hs.pattern.pre?.i) ?? [];
    if (o.rs && !remotePre.includes('s')) {
      throw new LinkError('pattern', `${hs.pattern.name}: rs is not a pre-message here; pin a received static with verifyRemoteStatic`);
    }
    hs.s = o.s ?? null;
    hs.e = o.e ?? null;
    hs.rs = o.rs ? o.rs.slice() : null;
    hs.re = null;
    hs.psks = [...(o.psks ?? [])];
    hs.verifyRemoteStatic = o.verifyRemoteStatic ?? null;
    hs.maxMessages = o.maxMessages ?? DEFAULT_MAX_MESSAGES;
    hs.isPsk = /psk/.test(hs.pattern.name);
    hs.index = 0;
    hs.failed = false;
    hs.busy = false; // a writeMessage or readMessage is between its first and last await
    hs.result = null;
    hs.ss = await SymmetricState.init(`Noise_${hs.pattern.name}_${hs.suite.id}_AESGCM_SHA256`);
    await hs.ss.mixHash(o.prologue ?? EMPTY);
    // Pre-messages: initiator's first, then responder's.
    for (const [side, tokens] of [['i', hs.pattern.pre?.i ?? []], ['r', hs.pattern.pre?.r ?? []]]) {
      const mine = (side === 'i') === hs.initiator;
      for (const t of tokens) {
        let pub;
        if (t === 's') pub = mine ? hs.s?.publicKey : hs.rs;
        else pub = mine ? hs.e?.publicKey : hs.re;
        if (!isBytes(pub) || pub.length !== hs.suite.publen) throw new LinkError('pattern', `missing pre-message key ${t}`);
        await hs.ss.mixHash(pub);
        if (t === 'e' && hs.isPsk) await hs.ss.mixKey(pub);
      }
    }
    return hs;
  }

  /** True when it is our turn to write. */
  isMyTurn() {
    return (this.index % 2 === 0) === this.initiator;
  }

  get finished() {
    return this.result !== null;
  }

  /**
   * True once an ML-KEM output has been mixed into the chaining key: the
   * payload of the message just written or read, every later handshake
   * payload and the transport keys then depend on ML-KEM as well as on the
   * DHs. False for every payload before `ekem1` (msg1 of every hfs pattern),
   * which a future quantum adversary who recorded it can read. Confidentiality
   * only: authentication stays classical (SECURITY.md §15.7, §16).
   */
  get postQuantum() {
    return this.kemMixed && !this.failed;
  }

  /** Our ephemeral public key, generating it now if needed (for `pc`, §6.2). */
  async localEphemeral() {
    if (!this.e) this.e = await this.suite.generate();
    return this.e.publicKey.slice();
  }

  remoteEphemeral() {
    return this.re ? this.re.slice() : null;
  }

  remoteStatic() {
    return this.rs ? this.rs.slice() : null;
  }

  /**
   * Responder only: the first handshake message, available once it has been
   * read and authenticated (its payload AEAD verified). Null otherwise.
   */
  authenticatedFirstMessage() {
    if (this.initiator || this.failed || this.index < 1 || !this.firstMessage) return null;
    return this.firstMessage.slice();
  }

  /** Append a PSK for a later psk token (the hub learns which one after msg1, §6.2). */
  addPsk(psk) {
    this.psks.push(psk);
  }

  /** Handshake hash so far (equals the final hh once finished). */
  handshakeHash() {
    if (this.ss) return this.ss.h.slice();
    if (this.result) return this.result.hh.slice();
    throw new LinkError('handshake', 'handshake failed');
  }

  guard() {
    if (this.failed) throw new LinkError('handshake', 'handshake already failed');
    if (this.finished) throw new LinkError('handshake', 'handshake already finished');
    // Two overlapping calls would both run on the same symmetric state: the same
    // nonce twice, and a finish that skips the tokens of the message in between.
    // The overlapping call is refused; the one already running is not touched.
    if (this.busy) throw new LinkError('handshake', 'a handshake message is already being processed');
  }

  async dh(token) {
    const S = this.suite;
    const need = (k, what) => {
      if (!k) throw new LinkError('pattern', `missing key for ${what}`);
      return k;
    };
    switch (token) {
      case 'ee':
        return S.dh(need(this.e, 'e').privateKey, need(this.re, 're'));
      case 'ss':
        return S.dh(need(this.s, 's').privateKey, need(this.rs, 'rs'));
      case 'es':
        return this.initiator ? S.dh(need(this.e, 'e').privateKey, need(this.rs, 'rs')) : S.dh(need(this.s, 's').privateKey, need(this.re, 're'));
      case 'se':
        return this.initiator ? S.dh(need(this.s, 's').privateKey, need(this.re, 're')) : S.dh(need(this.e, 'e').privateKey, need(this.rs, 'rs'));
    }
    throw new LinkError('pattern', token);
  }

  async mixDh(token) {
    const shared = await this.dh(token);
    await this.ss.mixKey(shared);
    wipe(shared);
  }

  async mixPsk() {
    const psk = this.psks.shift();
    if (!psk) throw new LinkError('pattern', 'no psk available for psk token');
    await this.ss.mixKeyAndHash(psk);
  }

  /**
   * Write the next handshake message.
   * @param {Uint8Array} payload
   * @param {{padTo?: number}} [opts] exact wire size (payload is padded inside the AEAD)
   */
  async writeMessage(payload = EMPTY, { padTo } = {}) {
    this.guard();
    if (!this.isMyTurn()) throw new LinkError('handshake', 'not our turn to write');
    this.busy = true;
    try {
      const parts = [];
      for (const t of this.pattern.msgs[this.index]) {
        if (t === 'e') {
          await this.localEphemeral();
          parts.push(this.e.publicKey);
          await this.ss.mixHash(this.e.publicKey);
          if (this.isPsk) await this.ss.mixKey(this.e.publicKey);
        } else if (t === 's') {
          if (!this.s) throw new LinkError('pattern', 'no local static key');
          parts.push(await this.ss.encryptAndHash(this.s.publicKey));
        } else if (t === 'psk') {
          await this.mixPsk();
        } else if (t === 'e1') {
          // Sent like a static key: encrypted when a key exists (hfs §4).
          this.e1 = await this.suite.kem.generate(this.testE1Seed ? { testSeed: this.testE1Seed } : {});
          parts.push(await this.ss.encryptAndHash(this.e1.publicKey));
        } else if (t === 'ekem1') {
          if (!this.re1) throw new LinkError('pattern', 'missing key for ekem1');
          const { ciphertext, sharedSecret } = await this.suite.kem.encapsulate(this.re1, this.testKemRandomness ? { testRandomness: this.testKemRandomness } : {});
          parts.push(await this.ss.encryptAndHash(ciphertext));
          await this.ss.mixKey(sharedSecret);
          wipe(sharedSecret);
          this.kemMixed = true;
        } else {
          await this.mixDh(t);
        }
      }
      let body = payload;
      if (padTo !== undefined) {
        const used = parts.reduce((a, p) => a + p.length, 0) + (this.ss.cs.hasKey() ? TAGLEN : 0);
        body = pad(payload, padTo - used);
      }
      parts.push(await this.ss.encryptAndHash(body));
      const msg = concat(...parts);
      if (msg.length > NOISE_MAX_MESSAGE) throw new LinkError('length', 'Noise message too long');
      this.index += 1;
      await this.maybeFinish();
      return msg;
    } catch (e) {
      this.fail();
      throw e;
    } finally {
      this.busy = false;
    }
  }

  /**
   * Read the next handshake message and return its payload.
   * @param {Uint8Array} msg
   * @param {{padTo?: number}} [opts] require exactly this wire size and strict padding
   */
  async readMessage(msg, { padTo } = {}) {
    this.guard();
    if (this.isMyTurn()) throw new LinkError('handshake', 'not our turn to read');
    this.busy = true;
    try {
      if (!isBytes(msg) || msg.length > NOISE_MAX_MESSAGE) throw new LinkError('length', 'bad message');
      if (padTo !== undefined && msg.length !== padTo) throw new LinkError('padding', 'frame is not exactly the fixed size');
      let off = 0;
      const take = (n) => {
        if (off + n > msg.length) throw new LinkError('length', 'message truncated');
        const b = msg.slice(off, off + n);
        off += n;
        return b;
      };
      for (const t of this.pattern.msgs[this.index]) {
        if (t === 'e') {
          const re = take(this.suite.publen);
          if (this.e && equalCT(re, this.e.publicKey)) throw new LinkError('reflection', 'remote ephemeral equals ours');
          this.re = re;
          await this.ss.mixHash(re);
          if (this.isPsk) await this.ss.mixKey(re);
        } else if (t === 's') {
          const n = this.suite.publen + (this.ss.cs.hasKey() ? TAGLEN : 0);
          const rs = await this.ss.decryptAndHash(take(n));
          if (this.s && equalCT(rs, this.s.publicKey)) throw new LinkError('reflection', 'remote static equals ours');
          this.rs = rs;
          if (this.verifyRemoteStatic) await this.verifyRemoteStatic(rs.slice());
        } else if (t === 'psk') {
          await this.mixPsk();
        } else if (t === 'e1') {
          const n = this.suite.kem.publicKeyLength + (this.ss.cs.hasKey() ? TAGLEN : 0);
          this.re1 = await this.ss.decryptAndHash(take(n));
        } else if (t === 'ekem1') {
          if (!this.e1) throw new LinkError('pattern', 'missing key for ekem1');
          const n = this.suite.kem.ciphertextLength + (this.ss.cs.hasKey() ? TAGLEN : 0);
          const ct = await this.ss.decryptAndHash(take(n));
          const k = await this.suite.kem.decapsulate(this.e1.privateKey, ct);
          await this.ss.mixKey(k);
          wipe(k);
          this.e1.privateKey.wipe();
          this.kemMixed = true;
        } else {
          await this.mixDh(t);
        }
      }
      let payload = await this.ss.decryptAndHash(msg.slice(off));
      if (padTo !== undefined) payload = unpad(payload, padTo - off - (this.ss.cs.hasKey() ? TAGLEN : 0));
      // Kept for the replay cache, which accepts only authenticated messages.
      if (this.index === 0) this.firstMessage = msg.slice();
      this.index += 1;
      await this.maybeFinish();
      return payload;
    } catch (e) {
      this.fail();
      throw e instanceof LinkError ? e : new LinkError('handshake', e?.message ?? String(e));
    } finally {
      this.busy = false;
    }
  }

  dropKem() {
    this.e1?.privateKey.wipe();
    this.e1 = null;
    this.testE1Seed = null;
    this.testKemRandomness = null;
  }

  fail() {
    this.failed = true;
    this.kemMixed = false;
    this.e = null;
    this.dropKem();
    this.psks = [];
    if (this.ss) {
      wipe(this.ss.ck);
      this.ss = null;
    }
  }

  async maybeFinish() {
    if (this.index < this.pattern.msgs.length) return;
    const [k1, k2] = await this.ss.split();
    const opts = { maxMessages: this.maxMessages };
    const c1 = await CipherState.fromBytes(k1, opts);
    const c2 = await CipherState.fromBytes(k2, opts);
    // Split keys also feed per-channel key derivation (§6.1, "channel keys").
    const h1 = await importHkdfKey(k1);
    const h2 = await importHkdfKey(k2);
    wipe(k1);
    wipe(k2);
    this.result = {
      hh: this.ss.h.slice(),
      // Final chaining key: input of the exporter (x_pair, ratchet x). Raw
      // bytes, transient: callers derive what they need and wipe it.
      ck: this.ss.ck.slice(),
      send: this.initiator ? c1 : c2,
      recv: this.initiator ? c2 : c1,
      sendKey: this.initiator ? h1 : h2,
      recvKey: this.initiator ? h2 : h1,
      rs: this.rs ? this.rs.slice() : null,
      initiator: this.initiator,
      postQuantum: this.kemMixed,
    };
    wipe(this.ss.ck);
    this.ss = null;
    this.e = null;
    this.dropKem();
  }

  /** Session material once finished (see maybeFinish). */
  get session() {
    if (!this.result) throw new LinkError('handshake', 'not finished');
    return this.result;
  }
}

// ---------------------------------------------------------------- spec patterns

/** §5.4 pairing: Noise_XXpsk0_25519_AESGCM_SHA256. */
export const XXpsk0 = Object.freeze({
  name: 'XXpsk0',
  pre: { i: [], r: [] },
  msgs: [
    ['psk', 'e'],
    ['e', 'ee', 's', 'es'],
    ['s', 'se'],
  ],
});

/** §6.2 reconnection: Noise_IKpsk2_25519_AESGCM_SHA256. */
export const IKpsk2 = Object.freeze({
  name: 'IKpsk2',
  pre: { i: [], r: ['s'] },
  msgs: [
    ['e', 'es', 's', 'ss'],
    ['e', 'ee', 'se', 'psk'],
  ],
});

/** v2 pairing (SECURITY.md §15): Noise_XXpsk0+hfs_<dh>+MLKEM768_AESGCM_SHA256. */
export const XXpsk0hfs = Object.freeze({
  name: 'XXpsk0+hfs',
  pre: { i: [], r: [] },
  msgs: [
    ['psk', 'e', 'e1'],
    ['e', 'ee', 'ekem1', 's', 'es'],
    ['s', 'se'],
  ],
});

/** v2 reconnection (SECURITY.md §15): Noise_IKpsk2+hfs_<dh>+MLKEM768_AESGCM_SHA256. */
export const IKpsk2hfs = Object.freeze({
  name: 'IKpsk2+hfs',
  pre: { i: [], r: ['s'] },
  msgs: [
    ['e', 'es', 'e1', 's', 'ss'],
    ['e', 'ee', 'ekem1', 'se', 'psk'],
  ],
});

/**
 * elffuss-people invitations: Noise_NKpsk0_P256_AESGCM_SHA256. The responder
 * static is the invitation's key `ie` (in the inviter card) and the psk comes
 * from the link's secret, mixed in before the first message: the inviter reads
 * a first message only from someone who holds the link's secret, whether or
 * not `ie` stays hidden (with psk2 the first message would not depend on it).
 */
export const NKpsk0 = Object.freeze({
  name: 'NKpsk0',
  pre: { i: [], r: ['s'] },
  msgs: [
    ['psk', 'e', 'es'],
    ['e', 'ee'],
  ],
});

// ---------------------------------------------------------------- Messages (SECURITY.md §16)
//
// Tokens from the Noise hfs modifier rev. 1, §5: `ekem1` right after the first
// `ee`; `e1` right after the first `e`, or right after the message's first DH
// when it has one, so the KEM public key is encrypted. KKhfs follows that rule
// rather than the §5 table, whose KK row puts `e1` before `es` (in clear);
// IKhfs in the same table, and IKpsk2+hfs above, have it after the first DH.
// One modifier, so the name has no "+" (Noise rev. 34 §8.1). No PSK. Suite in
// use: P-256 + ML-KEM-768. The payload of msg1 is classical in all three.

/** Both statics known beforehand (person cards). Unused in Messages v1. Noise_KKhfs_P256+MLKEM768_AESGCM_SHA256. */
export const KKhfs = Object.freeze({
  name: 'KKhfs',
  pre: { i: ['s'], r: ['s'] },
  msgs: [
    ['e', 'es', 'e1', 'ss'],
    ['e', 'ee', 'ekem1', 'se'],
  ],
});

/** A device without a Central to a Central: only the Central's static is known. Noise_NKhfs_P256+MLKEM768_AESGCM_SHA256. */
export const NKhfs = Object.freeze({
  name: 'NKhfs',
  pre: { i: [], r: ['s'] },
  msgs: [
    ['e', 'es', 'e1'],
    ['e', 'ee', 'ekem1'],
  ],
});

/**
 * Central to Central over rv: the caller knows the callee's static (card) and
 * sends its own in msg3, with its first data, under keys that already mix the
 * KEM. Noise_XKhfs_P256+MLKEM768_AESGCM_SHA256.
 */
export const XKhfs = Object.freeze({
  name: 'XKhfs',
  pre: { i: [], r: ['s'] },
  msgs: [
    ['e', 'es', 'e1'],
    ['e', 'ee', 'ekem1'],
    ['s', 'se'],
  ],
});

/**
 * Index (0-based) of the first handshake message whose payload is encrypted
 * under keys that mix an ML-KEM output, or -1 for a pattern without `ekem1`.
 * 1 for every hfs pattern here: msg1 payloads are never post-quantum.
 */
export function postQuantumFrom(pattern) {
  return checkPattern(pattern).msgs.findIndex((m) => m.includes('ekem1'));
}

/** Import 32 raw PSK bytes as a non-extractable HKDF key and wipe the input. */
export async function importPsk(raw) {
  if (!isBytes(raw) || raw.length !== 32) throw new LinkError('range', 'psk must be 32 bytes');
  const k = await importHkdfKey(raw);
  wipe(raw);
  return k;
}
