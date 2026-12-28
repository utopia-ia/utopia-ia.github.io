// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Invitations between two people (plan §Invitations).
//
// Payload (QR text and https://elffuss.com/i#<base64url>), at most 68 bytes:
//   v (1) || suite (1) || ib (16) || cap (16) || s (16) || exp (u32)
//   || flags (u8, bit 0 = in person) || nlen (u8) || first name (≤12 B UTF-8)
//
// The inviter card {v, suite, ie_pub, kem_pub (suite 2), ik_pub, roster,
// name, photo, exp} is signed by the inviter's IK, encrypted under
// HKDF(s, "…/invite-card") with a random 12-byte nonce sent in front
// (card_ct = nonce || AES-256-GCM), and kept by the mailbox under the invite
// inbox: card_ct is at most MAX_CARD_CT bytes, card.put's limit, so makeCard
// refuses a card that would not fit, and the photo is a thumbnail (message.js
// checkThumb). msg2 carries the inviter's roster, which must be the card's
// roster or its next link. The handshake is
// Noise_NKpsk0_P256_AESGCM_SHA256 with the card's `ie` as responder static,
// psk = HKDF(s, "…/invite-psk") and prologue "elffuss-people/v1" || 0x01 || ib
// || exp || SHA-256(card ciphertext). Each side signs, with its IK, the
// handshake hash before its message, its ephemeral key and the hash of what it
// sends, so a link holder cannot accept as somebody else.
//
// Suite 2: the card also carries an ML-KEM-768 key of the invitation; msg1
// starts with an encapsulation to it (1088 bytes) and its shared secret joins
// the psk, psk = HKDF(s || ss, "…/invite-psk-pq"). Without it, someone who
// recorded the traffic AND saw the link could read the exchanged names and
// rosters once DH falls; with it they also need the inviter's KEM key.
// On top of that, suite 2 runs Noise_NKpsk0+hfs_P256+MLKEM768_AESGCM_SHA256:
// an ephemeral ML-KEM key (e1) in msg1 and its encapsulation (ekem1) in msg2,
// so msg2 and everything after it stay closed even to someone who later gets
// the invitation's KEM key, which lives up to 72 hours. The inviter checks e1
// (FIPS 203 §7.2) as soon as it reads msg1, and either side ends a handshake
// that will not finish with abandon().

import { LinkError, concat, isBytes, readU32be, u32be, u8, utf8, wipe } from '../core/bytes.js';
import { MLKEM768 } from '../core/mlkem.js';
import { canonicalBytes, parseCanonical } from '../core/canon.js';
import { Handshake, NKpsk0, hybridSuite, importPsk } from '../core/noise.js';
import { AES_KEY_ALG, P256, aeadDecrypt, aeadEncrypt, hkdf, hkdfToKey, randomBytes, sha256 } from '../core/primitives.js';
import { ID_LEN, KEM_CT_LEN, KEM_PUB_LEN, L, PROTO, SUITE_PQ, checkDisplayName, nfc, checkId, checkLen, checkPub, checkSuite, checkTs, dec, enc, equalCT, exactKeys } from './common.js';
import { MAX_PERSON_NAME, newChain, offerRoster, personId, verifyRoster } from './identity.js';
import { checkThumb } from './message.js';
import { mustVerify, sign } from './sig.js';

export const LINK_PREFIX = 'https://elffuss.com/i#';
export const MAX_FIRST_NAME = 12;
export const MAX_PAYLOAD = 56 + MAX_FIRST_NAME;
export const INVITE_TTL = 72 * 3600;
/** The sealed card's limit: what card.put keeps (home/wire.js CARD_MAX). */
export const MAX_CARD_CT = 8192;
const NONCE_LEN = 12;
const TAG_LEN = 16;
const td = new TextDecoder('utf-8', { fatal: true });

// ---------------------------------------------------------------- names

/** Case-, accent- and space-insensitive form for the name check. */
export function foldName(s) {
  return String(s).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim().replace(/\s+/g, ' ');
}

export function nameMatches(expected, given) {
  return foldName(expected) !== '' && foldName(expected) === foldName(given);
}

/** UTF-8 of `name` cut to ≤12 bytes at a code point boundary. */
export function firstNameBytes(name) {
  const first = String(name).normalize('NFC').trim().split(/\s+/)[0] ?? '';
  let out = new Uint8Array(0);
  for (const ch of first) {
    const next = concat(out, utf8(ch));
    if (next.length > MAX_FIRST_NAME) break;
    out = next;
  }
  if (out.length === 0) throw new LinkError('schema', 'empty first name');
  return out;
}

// ---------------------------------------------------------------- payload

export function encodePayload({ suite, ib, cap, s, exp, inPerson = false, firstName }) {
  checkSuite(suite);
  const name = firstNameBytes(firstName);
  return concat(u8(1), u8(suite), checkId(ib, 'ib'), checkId(cap, 'cap'), checkId(s, 's'), u32be(checkTs(exp, 'exp')), u8(inPerson ? 1 : 0), u8(name.length), name);
}

export function decodePayload(b) {
  if (!isBytes(b) || b.length < 57 || b.length > MAX_PAYLOAD) throw new LinkError('invite', 'bad invitation length');
  if (b[0] !== 1) throw new LinkError('invite', 'unknown invitation version');
  const suite = checkSuite(b[1]);
  const flags = b[54];
  if (flags > 1) throw new LinkError('invite', 'unknown flags');
  const nlen = b[55];
  if (nlen < 1 || nlen > MAX_FIRST_NAME || b.length !== 56 + nlen) throw new LinkError('invite', 'bad name length');
  let firstName;
  try {
    firstName = checkDisplayName(td.decode(b.subarray(56)), MAX_FIRST_NAME, 'first name');
  } catch {
    throw new LinkError('invite', 'name is not a clean UTF-8 first name');
  }
  return { suite, ib: b.slice(2, 18), cap: b.slice(18, 34), s: b.slice(34, 50), exp: readU32be(b, 50), inPerson: flags === 1, firstName };
}

export function toLink(payloadBytes) {
  return LINK_PREFIX + enc(payloadBytes);
}

/** Accepts the link, the link pasted with spaces around, or the bare base64url. */
export function parseInvitation(text) {
  if (typeof text !== 'string') throw new LinkError('invite', 'not text');
  let t = text.trim();
  if (t.startsWith(LINK_PREFIX)) t = t.slice(LINK_PREFIX.length);
  else if (/^https?:\/\//.test(t)) throw new LinkError('invite', 'not an Elffuss invitation');
  let bytes;
  try {
    bytes = dec(t, Math.floor((t.length * 3) / 4), 'invitation');
  } catch {
    throw new LinkError('invite', 'not an Elffuss invitation');
  }
  return decodePayload(bytes);
}

export function isExpired(payload, now) {
  return now >= payload.exp;
}

// ---------------------------------------------------------------- inviter card

async function cardKey(s) {
  return hkdfToKey(checkId(s, 's'), { info: L('invite-card') }, AES_KEY_ALG, ['encrypt', 'decrypt']);
}

function cardAad(ib, exp) {
  return concat(L('invite-card'), checkId(ib, 'ib'), u32be(exp));
}

function checkCardBody(b) {
  exactKeys(b, ['v', 'suite', 'ie_pub', 'ik_pub', 'roster', 'name', 'photo', 'exp'], ['kem_pub']);
  if (b.v !== 1) throw new LinkError('schema', 'card version');
  checkSuite(b.suite);
  if (b.suite === SUITE_PQ) dec(b.kem_pub, KEM_PUB_LEN, 'kem_pub');
  else if (b.kem_pub !== undefined) throw new LinkError('schema', 'kem_pub in suite 1');
  checkDisplayName(b.name, MAX_PERSON_NAME, 'card name');
  // The inviter's photo shows before anyone taps anything, and the whole card fits card.put: a thumbnail (review
  // F1b: decode bombs; a 32 KiB card photo never fit).
  if (b.photo !== null) checkThumb(b.photo, 'inviter photo');
  checkTs(b.exp, 'exp');
  return b;
}

/**
 * Sign the inviter card. Throws 'length' when the sealed card would not fit
 * card.put (MAX_CARD_CT): the app sends a smaller photo, or none.
 */
export async function makeCard(ik, { suite, iePub, kemPub = null, ikPub, roster, name, photo = null, exp }) {
  const body = { v: 1, suite, ie_pub: enc(checkPub(iePub, 'ie')), ik_pub: enc(checkPub(ikPub, 'IK')), roster, name, photo, exp };
  if (suite === SUITE_PQ) body.kem_pub = enc(checkLen(kemPub, KEM_PUB_LEN, 'invitation KEM key'));
  checkCardBody(body);
  const signed = { body, sig: enc(await sign(ik, concat(L('card'), canonicalBytes(body)))) };
  const size = NONCE_LEN + canonicalBytes(signed).length + TAG_LEN;
  if (size > MAX_CARD_CT) throw new LinkError('length', `the sealed card takes ${size} bytes, card.put keeps ${MAX_CARD_CT}: a smaller photo, or none`);
  return signed;
}

/** Encrypt the signed card for card.put: nonce (12, random) || AES-256-GCM. */
export async function sealCard(s, ib, exp, signedCard) {
  const nonce = randomBytes(NONCE_LEN);
  return concat(nonce, await aeadEncrypt(await cardKey(s), nonce, cardAad(ib, exp), canonicalBytes(signedCard)));
}

/**
 * Acceptor: decrypt and check the card fetched with card.get against the
 * payload. Returns the inviter's fields.
 */
export async function openCard(payload, cardCt) {
  if (!isBytes(cardCt) || cardCt.length < NONCE_LEN + TAG_LEN || cardCt.length > MAX_CARD_CT) throw new LinkError('length', 'card');
  const pt = await aeadDecrypt(await cardKey(payload.s), cardCt.subarray(0, NONCE_LEN), cardAad(payload.ib, payload.exp), cardCt.subarray(NONCE_LEN));
  const signed = parseCanonical(pt, { maxLength: 256 * 1024 });
  exactKeys(signed, ['body', 'sig']);
  const b = checkCardBody(signed.body);
  const ikPub = checkPub(dec(b.ik_pub, 65, 'ik_pub'));
  await mustVerify(ikPub, dec(signed.sig, 64, 'sig'), concat(L('card'), canonicalBytes(b)), 'inviter card');
  if (b.exp !== payload.exp) throw new LinkError('invite', 'card and link disagree on expiry');
  if (b.suite !== payload.suite) throw new LinkError('invite', 'card and link disagree on suite');
  if (!foldName(b.name).startsWith(foldName(payload.firstName))) throw new LinkError('invite', 'card and link disagree on the name');
  const { body: roster, devices } = await verifyRoster(ikPub, b.roster);
  return {
    suite: b.suite,
    ikPub,
    personId: await personId(ikPub),
    iePub: checkPub(dec(b.ie_pub, 65, 'ie_pub')),
    kemPub: b.kem_pub ? dec(b.kem_pub, KEM_PUB_LEN, 'kem_pub') : null,
    roster: b.roster,
    rosterBody: roster,
    devices,
    name: b.name,
    photo: b.photo,
  };
}

// ---------------------------------------------------------------- handshake

/**
 * Suite 2's handshake: NKpsk0 with the Noise hfs modifier (rev. 1, §5). `e1`
 * goes right after msg1's first DH, so the KEM key travels encrypted, and
 * `ekem1` right after `ee`: the tokens of NKhfs with the psk in front.
 */
export const NKpsk0hfs = Object.freeze({
  name: 'NKpsk0+hfs',
  pre: { i: [], r: ['s'] },
  msgs: [
    ['psk', 'e', 'es', 'e1'],
    ['e', 'ee', 'ekem1'],
  ],
});

/** Pattern and suite of an invitation: NKpsk0 on P-256, or NKpsk0+hfs on P-256 + ML-KEM-768 in suite 2. */
function handshakeOf(suite, kem) {
  return suite === SUITE_PQ ? { pattern: NKpsk0hfs, suite: hybridSuite(P256, kem) } : { pattern: NKpsk0, suite: P256 };
}

async function prologue(payload, cardCt) {
  if (!isBytes(cardCt)) throw new LinkError('type', 'card ciphertext');
  return concat(utf8(PROTO), u8(1), payload.ib, u32be(payload.exp), await sha256(cardCt));
}

/** The handshake's psk. Wipes the KEM's shared secret `ss`, whatever happens. */
async function psk(s, ss = null) {
  if (!ss) return importPsk(await hkdf(checkId(s, 's'), { info: L('invite-psk'), length: 32 }));
  let ikm = null;
  try {
    ikm = concat(checkId(s, 's'), ss);
    return await importPsk(await hkdf(ikm, { info: L('invite-psk-pq'), length: 32 }));
  } finally {
    if (ikm) wipe(ikm);
    wipe(ss);
  }
}

const KEM_Q = 3329;
const KEM_RHO_LEN = 32;

/**
 * FIPS 203 §7.2, the modulus check of an ML-KEM-768 encapsulation key: its
 * 768 coefficients, 12 bits each in front of the 32-byte seed, are all below q.
 */
function kemPubOk(pub) {
  if (!isBytes(pub) || pub.length !== KEM_PUB_LEN) return false;
  for (let i = 0; i < KEM_PUB_LEN - KEM_RHO_LEN; i += 3) {
    if ((pub[i] | ((pub[i + 1] & 0x0f) << 8)) >= KEM_Q || ((pub[i + 1] >> 4) | (pub[i + 2] << 4)) >= KEM_Q) return false;
  }
  return true;
}

/**
 * End a handshake that will not finish, on either side: the acceptor's when
 * the drop of msg1 is refused, the invitation expires or the person cancels;
 * the inviter's when it will not answer a msg1 it read. Wipes its ephemeral
 * keys (the ML-KEM one in suite 2) and its chaining key; the handshake is
 * unusable after.
 */
export function abandon(hs) {
  hs.fail();
}

function checkCaps(caps, devices) {
  if (!Array.isArray(caps) || caps.length !== devices.length) throw new LinkError('invite', 'one cap per device');
  const want = new Set(devices.map((d) => enc(d.deviceId)));
  const out = [];
  for (const c of caps) {
    exactKeys(c, ['device_id', 'cap']);
    if (!want.delete(c.device_id)) throw new LinkError('invite', 'cap for an unknown or repeated device');
    out.push({ deviceId: dec(c.device_id, ID_LEN, 'device_id'), cap: dec(c.cap, ID_LEN, 'cap') });
  }
  return out;
}

function capsWire(caps) {
  return caps.map((c) => ({ device_id: enc(checkId(c.deviceId, 'device_id')), cap: enc(checkId(c.cap, 'cap')) }));
}

async function bindingMessage(label, h, ePub, fields) {
  return concat(L(label), h, ePub, await sha256(canonicalBytes(fields)));
}

/**
 * Acceptor writes msg1. `me` = { ik, ikPub, roster (signed), name, caps:
 * [{deviceId, cap}] minted for the inviter, one per own device }. Returns
 * { msg1, hs }: keep hs to read msg2, or abandon(hs) if msg2 will not come.
 */
export async function writeMsg1({ payload, cardCt, card, me, kem = MLKEM768 }) {
  const fields = { ik_pub: enc(checkPub(me.ikPub, 'IK')), roster: me.roster, name: checkDisplayName(nfc(me.name), MAX_PERSON_NAME, 'name'), caps: capsWire(me.caps) };
  let kemCt = new Uint8Array(0);
  let ss = null;
  if (payload.suite === SUITE_PQ) {
    if (!card.kemPub) throw new LinkError('invite', 'suite 2 card without a KEM key');
    ({ ciphertext: kemCt, sharedSecret: ss } = await kem.encapsulate(card.kemPub));
  }
  // The psk first: it wipes the KEM's secret before anything else can throw (review F1b).
  const k = await psk(payload.s, ss);
  if (payload.suite === SUITE_PQ) checkLen(kemCt, KEM_CT_LEN, 'KEM ciphertext');
  const hs = await Handshake.create({ ...handshakeOf(payload.suite, kem), initiator: true, prologue: await prologue(payload, cardCt), rs: card.iePub, psks: [k] });
  try {
    const e = await hs.localEphemeral();
    const sig = await sign(me.ik, await bindingMessage('invite-msg1', hs.handshakeHash(), e, fields));
    return { msg1: concat(kemCt, await hs.writeMessage(canonicalBytes({ ...fields, sig: enc(sig) }))), hs };
  } catch (err) {
    hs.fail();
    throw err;
  }
}

/**
 * Inviter reads msg1 with its invitation key `ie` (and, in suite 2, the
 * invitation's ML-KEM private key `kemPriv`). Returns { hs, acceptor: {
 * ikPub, personId, roster, devices, name, caps } }. The caller then runs the
 * name check and writes msg2, or abandon(hs) if it will not answer. A
 * refused msg1 leaves no handshake behind.
 */
export async function readMsg1({ payload, cardCt, ie, kemPriv = null, msg1, kem = MLKEM768 }) {
  if (!isBytes(msg1)) throw new LinkError('type', 'msg1');
  let ss = null;
  let noiseMsg = msg1;
  if (payload.suite === SUITE_PQ) {
    if (!kemPriv) throw new LinkError('invite', 'suite 2 invitation without its KEM key');
    if (msg1.length <= KEM_CT_LEN) throw new LinkError('length', 'msg1');
    ss = await kem.decapsulate(kemPriv, msg1.subarray(0, KEM_CT_LEN));
    noiseMsg = msg1.subarray(KEM_CT_LEN);
  }
  const k = await psk(payload.s, ss);
  const hs = await Handshake.create({ ...handshakeOf(payload.suite, kem), initiator: false, prologue: await prologue(payload, cardCt), s: ie, psks: [k] });
  const h = hs.handshakeHash();
  const body = await hs.readMessage(noiseMsg);
  try {
    // msg2 encapsulates to e1: a key that fails the modulus check is refused now, before the caller shows a name or
    // spends anything on this msg1, not when msg2 is written (review F1b).
    if (payload.suite === SUITE_PQ && !kemPubOk(hs.re1)) throw new LinkError('kem', "the acceptor's ML-KEM-768 key fails the FIPS 203 modulus check");
    const p = parseCanonical(body, { maxLength: 256 * 1024 });
    exactKeys(p, ['ik_pub', 'roster', 'name', 'caps', 'sig']);
    const { sig, ...fields } = p;
    const ikPub = checkPub(dec(p.ik_pub, 65, 'ik_pub'));
    await mustVerify(ikPub, dec(sig, 64, 'sig'), await bindingMessage('invite-msg1', h, hs.remoteEphemeral(), fields), 'acceptor binding');
    checkDisplayName(p.name, MAX_PERSON_NAME, 'name');
    const { devices } = await verifyRoster(ikPub, p.roster);
    return { hs, acceptor: { ikPub, personId: await personId(ikPub), roster: p.roster, devices, name: p.name, caps: checkCaps(p.caps, devices) } };
  } catch (err) {
    hs.fail();
    throw err;
  }
}

/** Inviter writes msg2: its roster and caps for the acceptor's use, one per inviter device. */
export async function writeMsg2({ hs, me }) {
  const e = await hs.localEphemeral();
  const h = hs.handshakeHash();
  const fields = { roster: me.roster, caps: capsWire(me.caps) };
  const sig = await sign(me.ik, await bindingMessage('invite-msg2', h, e, fields));
  return hs.writeMessage(canonicalBytes({ ...fields, sig: enc(sig) }));
}

/**
 * Acceptor reads msg2 and checks it against the card: the roster must be the
 * card's roster or its next link (anything else, a gap included, is refused;
 * the inviter sends a new invitation). Returns { roster, devices, caps }.
 */
export async function readMsg2({ hs, card, msg2 }) {
  const h = hs.handshakeHash();
  const p = parseCanonical(await hs.readMessage(msg2), { maxLength: 256 * 1024 });
  exactKeys(p, ['roster', 'caps', 'sig']);
  const { sig, ...fields } = p;
  await mustVerify(card.ikPub, dec(sig, 64, 'sig'), await bindingMessage('invite-msg2', h, hs.remoteEphemeral(), fields), 'inviter binding');
  const { status } = await offerRoster(await newChain(card.ikPub, card.roster), p.roster);
  if (status !== 'ok' && status !== 'same') throw new LinkError('invite', `the roster in msg2 does not chain to the card's (${status})`);
  const { devices } = await verifyRoster(card.ikPub, p.roster);
  return { roster: p.roster, devices, caps: checkCaps(p.caps, devices) };
}

export { equalCT };
