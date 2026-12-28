// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Your Elffuss user, the global handle (002 contracts/handle.md).
//
//   handle   name.NN: name = 3–20 of a–z 0–9 _, starting with a letter; NN =
//            10–999, never with a leading zero (bea.042 would look like
//            bea.42). ASCII only, so no look-alike letters. Shown @name.NN;
//            link https://elffuss.com/u#name.NN (the fragment never reaches a
//            server).
//   lookup   HKDF(handle, salt "elffuss-people/v1/handle", info "lookup")[0:16]
//   key      HKDF(handle, same salt, info "card-key"), AES-256-GCM
//   enc_card nonce (12, random) ‖ GCM(key, aad "…/handle-card" ‖ lookup,
//            canonical {v, ts, card, ik_pub, req, sig})
//
// `card` is the person card (001 message.md), opaque here: the caller checks
// it against `ik_pub`. If it names an identity key (`ik_pub`, or `body.ik_pub`
// in a signed card), that must be the record's, so a card copied from another
// person's record is refused here too. `req` = { host, inbox, cap, pub, kem } is where
// requests go: the request inbox at the home, its request cap, and the keys
// requests are sealed to (P-256 and ML-KEM-768). `sig` is the identity key's
// signature over the handle and the rest, so whoever serves the record cannot
// move it to another handle or swap `req`. `ts` (unix seconds) is when the
// record was sealed, signed with the rest: a client that has seen a record of
// this handle refuses an older one (`notBefore`), so an old copy cannot come
// back. Updates and deletion are signed with `upd_pub`, a P-256 key made for
// this handle only. The directory turns a record nobody updated for
// HANDLE_TTL_DAYS into a tombstone: update it more often than that.
//
// A request (contract §Requests) is `payload` (opaque bytes: F1b's request
// kind) sealed for the request inbox in two layers, P-256 and ML-KEM-768:
//
//   inner    kem_ct (1088) ‖ GCM(HKDF(ss, info "…/request" ‖ inbox ‖ pub),
//            nonce 0, aad "…/request" ‖ inbox ‖ kem_ct, ik_pub ‖ sig ‖ payload)
//   sig      IK over "…/request" ‖ inbox ‖ SHA-256(payload)
//   envelope envelope.seal(suite 2, inbox, pub, inner)
//
// Nothing travels next to the envelope that names the sender: the home cannot
// tell who asks (a tag made from public values would let anyone spend another
// person's request, and let the home test guesses). The home bounds requests
// by address, proof of work and its pending limit; the receiving device, which
// sees the identity that signed, keeps one request per identity a day.

import { LinkError, concat, isBytes, u32be, u8, utf8, wipe } from '../core/bytes.js';
import { canonicalBytes, parseCanonical } from '../core/canon.js';
import { MLKEM768 } from '../core/mlkem.js';
import { AES_KEY_ALG, P256, aeadDecrypt, aeadEncrypt, hkdf, hkdfToKey, importHkdfKey, randomBytes, sha256 } from '../core/primitives.js';
import { KEM_CT_LEN, KEM_PUB_LEN, L, PROTO, PUB_LEN, checkId, checkLen, checkPub, checkTs, dec, enc, exactKeys } from './common.js';
import { open as openSealed, seal } from './envelope.js';
import { generateIdentity, mustVerify, sign, verify } from './sig.js';

export const HANDLE_LINK = 'https://elffuss.com/u#';
export const HANDLE_RE = /^[a-z][a-z0-9_]{2,19}\.[1-9][0-9]{1,2}$/;
const NAME_RE = /^[a-z][a-z0-9_]{2,19}$/;
/** Plaintext bound of a directory record (person card with a photo, plus req). */
export const MAX_ENTRY = 60 * 1024;
export const MAX_ENC_CARD = MAX_ENTRY + 12 + 16;
export const UPDATE_OPS = Object.freeze({ update: 1, delete: 2 });
/** A directory record lives this long after its last update, and a tombstone as long again. */
export const HANDLE_TTL_DAYS = 400;
const SALT = utf8(`${PROTO}/handle`);
const NONCE_LEN = 12;
const ZERO_NONCE = new Uint8Array(12);
import { HOST_RE } from './common.js'; // one host rule for every host field (common.js), still exported here
export { HOST_RE };

// ---------------------------------------------------------------- shape

/** `@name.NN`, `name.NN` or the link → the handle, lower case; LinkError('handle') otherwise. */
export function normalizeHandle(text) {
  if (typeof text !== 'string') throw new LinkError('handle', 'not text');
  let t = text.trim();
  if (t.startsWith(HANDLE_LINK)) t = t.slice(HANDLE_LINK.length);
  else if (/^https?:\/\//i.test(t)) throw new LinkError('handle', 'not an Elffuss user link');
  if (t.startsWith('@')) t = t.slice(1);
  // ASCII first: a look-alike (the Kelvin sign lower-cases to k) never becomes somebody's handle.
  if (/[^\x21-\x7e]/.test(t)) throw new LinkError('handle', 'a user is ASCII only');
  t = t.toLowerCase();
  if (!HANDLE_RE.test(t)) throw new LinkError('handle', 'a user is name.NN: 3-20 of a-z, 0-9 and _, starting with a letter, then a number from 10 to 999');
  return t;
}

export function isHandle(text) {
  try {
    normalizeHandle(text);
    return true;
  } catch {
    return false;
  }
}

export const handleLink = (handle) => HANDLE_LINK + normalizeHandle(handle);
export const showHandle = (handle) => `@${normalizeHandle(handle)}`;

/** A new handle for `name` with random digits (10–999); call again for other digits. */
export function newHandle(name, { random = randomBytes } = {}) {
  const n = String(name).trim().toLowerCase();
  if (!NAME_RE.test(n)) throw new LinkError('handle', 'name: 3-20 of a-z, 0-9 and _, starting with a letter');
  const r = random(2);
  return `${n}.${10 + (((r[0] << 8) | r[1]) % 990)}`;
}

// ---------------------------------------------------------------- directory keys

/** { handle, lookup (16 bytes), key (AES-256-GCM CryptoKey) } for a handle. */
export async function handleKeys(text) {
  const handle = normalizeHandle(text);
  const ikm = await importHkdfKey(utf8(handle));
  const lookup = await hkdf(ikm, { salt: SALT, info: utf8('lookup'), length: 16 });
  const key = await hkdfToKey(ikm, { salt: SALT, info: utf8('card-key') }, AES_KEY_ALG, ['encrypt', 'decrypt']);
  return { handle, lookup, key };
}

function checkReq(r) {
  exactKeys(r, ['host', 'inbox', 'cap', 'pub', 'kem']);
  if (typeof r.host !== 'string' || !HOST_RE.test(r.host)) throw new LinkError('schema', 'req.host');
  return { host: r.host, inbox: dec(r.inbox, 16, 'req.inbox'), cap: dec(r.cap, 16, 'req.cap'), pub: checkPub(dec(r.pub, PUB_LEN, 'req.pub'), 'req.pub'), kem: dec(r.kem, KEM_PUB_LEN, 'req.kem') };
}

/** The req object for a record, from bytes. */
export function makeReq({ host, inbox, cap, pub, kem }) {
  const r = { host, inbox: enc(checkId(inbox, 'inbox')), cap: enc(checkId(cap, 'cap')), pub: enc(checkPub(pub, 'request key')), kem: enc(checkLen(kem, KEM_PUB_LEN, 'request KEM key')) };
  checkReq(r);
  return r;
}

function entryMessage(handle, body) {
  return concat(L('handle-entry'), utf8(handle), u8(0), canonicalBytes(body));
}

/** A child's card: its roster (`roster`, or `body.roster` in a signed card) carries `attest`. */
const childCard = (card) => [card?.roster, card?.body?.roster].some((r) => r?.body?.attest != null);

/**
 * Seal a directory record for `handle`. `card` = the signed person card
 * (canonical JSON value); `ts` = now, in unix seconds. A child never has a
 * handle (handle.md): a card whose roster carries `attest`, plain or signed,
 * throws 'schema' before anything is signed.
 */
export async function sealHandleEntry({ handle, ik, ikPub, card, req, ts = Math.floor(Date.now() / 1000) }) {
  const k = await handleKeys(handle);
  checkReq(req);
  if (childCard(card)) throw new LinkError('schema', 'a child never has a handle');
  const body = { v: 1, ts: checkTs(ts), card, ik_pub: enc(checkPub(ikPub, 'identity key')), req };
  const sig = enc(await sign(ik, entryMessage(k.handle, body)));
  const pt = canonicalBytes({ ...body, sig });
  if (pt.length > MAX_ENTRY) throw new LinkError('length', 'card too large for the directory');
  const nonce = randomBytes(NONCE_LEN);
  return concat(nonce, await aeadEncrypt(k.key, nonce, concat(L('handle-card'), k.lookup), pt));
}

/**
 * Open a record fetched for `handle`. Returns { handle, lookup, ts, ikPub,
 * card, req } with req as bytes. The card itself is the caller's to check
 * against ikPub; the person is shown «sin comprobar» until words are compared.
 * `notBefore`: the ts of the newest record of this handle seen so far; an
 * older one throws ('stale').
 */
export async function openHandleEntry(handle, encCard, { notBefore = 0 } = {}) {
  const k = await handleKeys(handle);
  if (!isBytes(encCard) || encCard.length < NONCE_LEN + 16 || encCard.length > MAX_ENC_CARD) throw new LinkError('length', 'directory record');
  const pt = await aeadDecrypt(k.key, encCard.subarray(0, NONCE_LEN), concat(L('handle-card'), k.lookup), encCard.subarray(NONCE_LEN));
  const e = exactKeys(parseCanonical(pt, { maxLength: MAX_ENTRY }), ['v', 'ts', 'card', 'ik_pub', 'req', 'sig']);
  if (e.v !== 1) throw new LinkError('schema', 'record version');
  checkTs(e.ts, 'record ts');
  const ikPub = checkPub(dec(e.ik_pub, PUB_LEN, 'ik_pub'), 'identity key');
  const req = checkReq(e.req);
  const { sig, ...body } = e;
  await mustVerify(ikPub, dec(sig, 64, 'sig'), entryMessage(k.handle, body), 'directory record');
  const named = e.card?.ik_pub ?? e.card?.body?.ik_pub;
  if (named !== undefined && named !== e.ik_pub) throw new LinkError('schema', "the card is another identity's");
  if (e.ts < notBefore) throw new LinkError('stale', 'an older record than one already seen for this handle');
  return { handle: k.handle, lookup: k.lookup, ts: e.ts, ikPub, card: e.card, req };
}

// ---------------------------------------------------------------- updates

/** A key pair for one handle's updates: { privateKey, publicKey (65), pkcs8 } (keep pkcs8 in the vault). */
export const newUpdateKey = () => generateIdentity();

export async function handleUpdateMessage({ lookup, op, encCard = null, ts }) {
  checkId(lookup, 'lookup');
  const code = UPDATE_OPS[op];
  if (!code) throw new LinkError('schema', 'op');
  if ((op === 'update') !== isBytes(encCard)) throw new LinkError('schema', 'an update carries enc_card, a delete does not');
  return concat(L('handle-update'), lookup, u8(code), u32be(checkTs(ts)), encCard ? await sha256(encCard) : new Uint8Array(32));
}

export async function signHandleUpdate(updPriv, args) {
  return sign(updPriv, await handleUpdateMessage(args));
}

export async function verifyHandleUpdate(updPub, args, sig) {
  try {
    return await verify(updPub, sig, await handleUpdateMessage(args));
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- requests

/** Keys of a request inbox: P-256 (dk, dkPub) and ML-KEM-768 (kemPriv, kemPub). */
export async function newRequestKey() {
  const dh = await P256.generate();
  const kem = await MLKEM768.generate();
  return { dk: dh.privateKey, dkPub: dh.publicKey, kemPriv: kem.privateKey, kemPub: kem.publicKey };
}

async function requestKey(ss, inbox, pub, usage) {
  try {
    return await hkdfToKey(ss, { info: concat(L('request'), inbox, pub) }, AES_KEY_ALG, [usage]);
  } finally {
    wipe(ss);
  }
}

/**
 * Seal `payload` for the request inbox `req` (as returned by openHandleEntry).
 * Returns { envelope }. Keep the envelope until the home answers: a retry with
 * the same bytes gets the same id, a new seal would be a second request.
 */
export async function sealRequest({ req, ik, ikPub, payload }) {
  if (!isBytes(payload)) throw new LinkError('type', 'payload must be bytes');
  checkPub(ikPub, 'identity key');
  const { ciphertext, sharedSecret } = await MLKEM768.encapsulate(req.kem);
  const k = await requestKey(sharedSecret, req.inbox, req.pub, 'encrypt');
  const sig = await sign(ik, concat(L('request'), req.inbox, await sha256(payload)));
  const ct = await aeadEncrypt(k, ZERO_NONCE, concat(L('request'), req.inbox, ciphertext), concat(ikPub, sig, payload));
  const envelope = await seal({ suite: 2, inboxId: req.inbox, dkPub: req.pub, inner: concat(ciphertext, ct) });
  return { envelope };
}

/**
 * Open a request fetched from the request inbox. Returns { ikPub, payload };
 * throws unless both layers open and the identity key signed it for this
 * inbox. One request per identity a day is the caller's to keep (by ikPub).
 */
export async function openRequest({ key, inboxId, envelope }) {
  const { inner } = await openSealed({ dk: key.dk, dkPub: key.dkPub, inboxId, envelope });
  if (inner.length < KEM_CT_LEN + 16 + PUB_LEN + 64) throw new LinkError('length', 'request');
  const kemCt = inner.subarray(0, KEM_CT_LEN);
  const k = await requestKey(await MLKEM768.decapsulate(key.kemPriv, kemCt), inboxId, key.dkPub, 'decrypt');
  const body = await aeadDecrypt(k, ZERO_NONCE, concat(L('request'), inboxId, kemCt), inner.subarray(KEM_CT_LEN));
  const ikPub = checkPub(body.slice(0, PUB_LEN), 'identity key');
  const payload = body.slice(PUB_LEN + 64);
  await mustVerify(ikPub, body.slice(PUB_LEN, PUB_LEN + 64), concat(L('request'), inboxId, await sha256(payload)), 'request');
  return { ikPub, payload };
}
