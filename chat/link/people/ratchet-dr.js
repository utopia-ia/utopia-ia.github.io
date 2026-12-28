// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Double Ratchet (Signal specification, revision 4) on P-256 (plan §Sessions 3):
//
//   KDF_RK(rk, dh)  HKDF(salt = rk, ikm = dh, info "…/rk", 64 bytes) → rk', ck
//   KDF_CK(ck)      mk = HMAC(ck, 0x01), ck' = HMAC(ck, 0x02)
//   message key     HKDF(mk, info "…/mk", 44 bytes) → AES-256-GCM key, nonce
//   header          dh_pub (65) || pn (u32) || n (u32)
//   AEAD aad        AD || header
//
// Functions are pure: encrypt and decrypt return a new state and never touch
// the one passed in, so a caller commits the new state and the message it
// produced in one IndexedDB transaction, and a failed decryption changes
// nothing. DH private keys are non-extractable CryptoKeys (storable in
// IndexedDB); chain and root keys are bytes inside the state.

import { LinkError, concat, isBytes, readU32be, u32be, wipe } from '../core/bytes.js';
import { P256, aeadDecrypt, aeadEncrypt, hkdf, hmac, importAesKey, importHmacKey } from '../core/primitives.js';
import { L, PUB_LEN, checkPub, checkTs, dec, enc, equalCT } from './common.js';

export const MAX_SKIP = 1000;
export const SKIPPED_TTL = 7 * 24 * 3600;
export const HEADER_LEN = PUB_LEN + 8;

async function kdfRk(rk, dh) {
  try {
    const out = await hkdf(dh, { salt: rk, info: L('rk'), length: 64 });
    return [out.slice(0, 32), out.slice(32)];
  } finally {
    wipe(dh);
  }
}

async function kdfCk(ck) {
  const k = await importHmacKey(ck, ['sign']);
  return [await hmac(k, Uint8Array.of(1)), await hmac(k, Uint8Array.of(2))];
}

async function messageKey(mk) {
  const out = await hkdf(mk, { info: L('mk'), length: 44 });
  try {
    return { key: await importAesKey(out.slice(0, 32)), nonce: out.slice(32) };
  } finally {
    wipe(out);
  }
}

export function encodeHeader({ dh, pn, n }) {
  return concat(checkPub(dh, 'ratchet key'), u32be(pn), u32be(n));
}

export function decodeHeader(h) {
  if (!isBytes(h) || h.length !== HEADER_LEN) throw new LinkError('length', 'ratchet header');
  return { dh: checkPub(h.slice(0, PUB_LEN), 'ratchet key'), pn: readU32be(h, PUB_LEN), n: readU32be(h, PUB_LEN + 4) };
}

function copy(s) {
  return {
    dhs: s.dhs,
    dhr: s.dhr ? s.dhr.slice() : null,
    rk: s.rk.slice(),
    cks: s.cks ? s.cks.slice() : null,
    ckr: s.ckr ? s.ckr.slice() : null,
    ns: s.ns,
    nr: s.nr,
    pn: s.pn,
    skipped: s.skipped.map((k) => ({ ...k, mk: k.mk.slice() })),
  };
}

/** Initiator: SK from X3DH, the responder's SPK public key as their first ratchet key. */
export async function initInitiator(sk, theirSpkPub) {
  const dhs = await P256.generate();
  const [rk, cks] = await kdfRk(sk.slice(), await P256.dh(dhs.privateKey, checkPub(theirSpkPub, 'SPK')));
  return { dhs, dhr: theirSpkPub.slice(), rk, cks, ckr: null, ns: 0, nr: 0, pn: 0, skipped: [] };
}

/** Responder: SK from X3DH and its own SPK pair (the one the initiator used). */
export function initResponder(sk, spkPair) {
  return { dhs: spkPair, dhr: null, rk: sk.slice(), cks: null, ckr: null, ns: 0, nr: 0, pn: 0, skipped: [] };
}

/** Encrypt one message. Returns { state, header, ct }. */
export async function encrypt(state, plaintext, ad) {
  if (!state.cks) throw new LinkError('ratchet', 'no sending chain yet');
  const s = copy(state);
  const [mk, ck] = await kdfCk(s.cks);
  wipe(s.cks);
  s.cks = ck;
  const header = encodeHeader({ dh: s.dhs.publicKey, pn: s.pn, n: s.ns });
  s.ns += 1;
  const { key, nonce } = await messageKey(mk);
  wipe(mk);
  const ct = await aeadEncrypt(key, nonce, concat(ad, header), plaintext);
  return { state: s, header, ct };
}

async function skipKeys(s, until, now) {
  if (!s.ckr) return;
  if (until > s.nr + MAX_SKIP) throw new LinkError('ratchet', 'too many skipped messages');
  while (s.nr < until) {
    const [mk, ck] = await kdfCk(s.ckr);
    wipe(s.ckr);
    s.ckr = ck;
    s.skipped.push({ dh: enc(s.dhr), n: s.nr, mk, t: now });
    s.nr += 1;
  }
  // Oldest first out once over the cap.
  while (s.skipped.length > MAX_SKIP) wipe(s.skipped.shift().mk);
}

async function dhRatchet(s, h) {
  s.pn = s.ns;
  s.ns = 0;
  s.nr = 0;
  s.dhr = h.dh.slice();
  [s.rk, s.ckr] = await kdfRk(s.rk, await P256.dh(s.dhs.privateKey, s.dhr));
  s.dhs = await P256.generate();
  [s.rk, s.cks] = await kdfRk(s.rk, await P256.dh(s.dhs.privateKey, s.dhr));
}

/**
 * Decrypt one message. `now` (unix seconds, required) stamps skipped keys and
 * expires ones older than 7 days. Returns { state, plaintext }; throws a
 * LinkError and leaves `state` as it was on any failure.
 */
export async function decrypt(state, header, ct, ad, now) {
  checkTs(now, 'now');
  const h = decodeHeader(header);
  const s = copy(state);
  s.skipped = s.skipped.filter((k) => {
    const keep = now - k.t <= SKIPPED_TTL;
    if (!keep) wipe(k.mk);
    return keep;
  });
  const aad = concat(ad, header);
  const hk = enc(h.dh);
  const i = s.skipped.findIndex((k) => k.dh === hk && k.n === h.n);
  if (i >= 0) {
    const [k] = s.skipped.splice(i, 1);
    const { key, nonce } = await messageKey(k.mk);
    const plaintext = await aeadDecrypt(key, nonce, aad, ct);
    wipe(k.mk);
    return { state: s, plaintext };
  }
  if (!s.dhr || !equalCT(h.dh, s.dhr)) {
    await skipKeys(s, h.pn, now);
    await dhRatchet(s, h);
  }
  // The initiator before any reply has no receiving chain: a header naming the
  // responder's SPK (anyone holding the bundle can write one) lands here.
  if (!s.ckr) throw new LinkError('ratchet', 'no receiving chain for this ratchet key');
  await skipKeys(s, h.n, now);
  const [mk, ck] = await kdfCk(s.ckr);
  wipe(s.ckr);
  s.ckr = ck;
  s.nr += 1;
  const { key, nonce } = await messageKey(mk);
  wipe(mk);
  const plaintext = await aeadDecrypt(key, nonce, aad, ct);
  return { state: s, plaintext };
}

export { dec };
