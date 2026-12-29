// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Key schedule of elffuss-link/v1 (spec §6.1) and the small derived values
// around it: exporter, SAS, device PSK and its ratchet, psk confirmation
// (pc), DTLS binding, per-channel keys, fingerprints and rendezvous ids.
//
// Conventions where the spec leaves the encoding open (see SECURITY.md,
// "Encodings fixed by this implementation"):
//   HKDF(ikm, info)  RFC 5869 HKDF-SHA256, salt empty (= 32 zero bytes),
//                    output 32 bytes unless stated.
//   labels           ASCII "elffuss-link/v1/<name>"; `||` is plain
//                    concatenation of fixed-width fields.
//   gen              u32 big-endian.   channel id   u16 big-endian.
//   UTC day d        u32 big-endian, days since 1970-01-01.
//   device id bytes  SHA-256(dev_static_pub) (32 bytes) inside MAC inputs.

import { LinkError, base32, concat, isBytes, u16be, u32be, utf8, wipe } from './bytes.js';
import { AES_KEY_ALG, HMAC_KEY_ALG, getSubtle, hkdf, hkdfToKey, hmac, hmacVerify, importHkdfKey, sha256 } from './primitives.js';

export const PROTOCOL_ID = 'elffuss-link/v1';

export function label(name) {
  return utf8(`${PROTOCOL_ID}/${name}`);
}

function checkGen(gen) {
  if (!Number.isSafeInteger(gen) || gen < 0 || gen > 0xffffffff) throw new LinkError('range', 'gen must be a u32');
}

// ---------------------------------------------------------------- pairing outputs (§5.4, §5.8)

/** x = HKDF(ikm = ck, info = "elffuss-link/v1/export"). Raw bytes: wipe after use. */
export function exporter(ck) {
  if (!isBytes(ck) || ck.length !== 32) throw new LinkError('range', 'ck must be 32 bytes');
  return hkdf(ck, { info: label('export') });
}

/**
 * sas = decimal6( u32be( HKDF(hh, info = "elffuss-link/v1/sas")[0:4] ) mod 10^6 ).
 * Returned as a 6-character string with leading zeros. Modulo bias < 2^-12.
 */
export async function deriveSas(hh) {
  const out = await hkdf(hh, { info: label('sas'), length: 4 });
  const v = ((out[0] << 24) | (out[1] << 16) | (out[2] << 8) | out[3]) >>> 0;
  return String(v % 1_000_000).padStart(6, '0');
}

/**
 * Hub check of the code typed by the owner (§5.6): exactly six ASCII digits
 * after removing spaces, compared without an early exit. The caller burns
 * the window on the first `false`.
 */
export function sasMatches(typed, sas) {
  if (typeof typed !== 'string' || typeof sas !== 'string' || sas.length !== 6) return false;
  const t = typed.replace(/ /g, '');
  if (!/^[0-9]{6}$/.test(t)) return false;
  let d = 0;
  for (let i = 0; i < 6; i++) d |= t.charCodeAt(i) ^ sas.charCodeAt(i);
  return d === 0;
}

/** psk_dev_0 = HKDF(ikm = x_pair, info = "…/device-psk") as a non-extractable HKDF key. */
export async function devicePsk0(xPair) {
  const raw = await hkdf(xPair, { info: label('device-psk') });
  const key = await importHkdfKey(raw);
  wipe(raw);
  return key;
}

/** psk_{n+1} = HKDF(ikm = psk_n, salt = x, info = "…/ratchet"), x = exporter(ck_session). */
export async function ratchetPsk(pskKey, x) {
  if (!isBytes(x) || x.length !== 32) throw new LinkError('range', 'ratchet salt must be 32 bytes');
  const raw = await hkdf(pskKey, { salt: x, info: label('ratchet') });
  const key = await importHkdfKey(raw);
  wipe(raw);
  return key;
}

// ---------------------------------------------------------------- psk confirmation (§6.2)

/** K_pc(psk_gen) = HKDF(psk_gen, "…/pc-key"), as a non-extractable HMAC key. */
export function pcKey(pskKey) {
  return hkdfToKey(pskKey, { info: label('pc-key') }, HMAC_KEY_ALG, ['sign', 'verify']);
}

function pcInput(gen, ePub) {
  checkGen(gen);
  if (!isBytes(ePub)) throw new LinkError('type', 'e_pub must be bytes');
  return concat(label('pc'), u32be(gen), ePub);
}

/** pc = HMAC(K_pc(psk_gen), "elffuss-link/v1/pc" || gen || e_pub). */
export function computePc(kpc, gen, ePub) {
  return hmac(kpc, pcInput(gen, ePub));
}

export function verifyPc(kpc, gen, ePub, pc) {
  return hmacVerify(kpc, pc, pcInput(gen, ePub));
}

// ---------------------------------------------------------------- DTLS binding (§8.3)

/**
 * k_bind = HKDF(ikm = ck, info = "elffuss-link/v1/bind") as an HMAC key: an
 * exporter of the final chaining key, so it is secret (revision 4.1; it was
 * derived from hh, which anyone holding the prologue inputs, the hub static
 * public key and the wire transcript can compute).
 */
export function bindKey(ck) {
  if (!isBytes(ck) || ck.length !== 32) throw new LinkError('range', 'ck must be 32 bytes');
  return hkdfToKey(ck, { info: label('bind') }, HMAC_KEY_ALG, ['sign', 'verify']);
}

async function bindInput(hh, senderCertDer, receiverCertDer) {
  if (!isBytes(senderCertDer) || !isBytes(receiverCertDer) || senderCertDer.length === 0 || receiverCertDer.length === 0) {
    throw new LinkError('bind', 'certificate DER missing');
  }
  return concat(utf8('bind'), hh, await sha256(senderCertDer), await sha256(receiverCertDer));
}

/**
 * Sender side: bind = HMAC(k_bind, "bind" || hh || SHA-256(own cert DER) || SHA-256(remote cert DER)),
 * where "remote" is getRemoteCertificates()[0].
 */
export async function computeBind(kBind, hh, ownCertDer, remoteCertDer) {
  return hmac(kBind, await bindInput(hh, ownCertDer, remoteCertDer));
}

/**
 * Receiver side, roles swapped: the sender's "own" certificate is the one
 * the receiver sees as remote. Returns false on any mismatch.
 */
export async function verifyBind(kBind, hh, receiverOwnCertDer, receiverRemoteCertDer, tag) {
  return hmacVerify(kBind, tag, await bindInput(hh, receiverRemoteCertDer, receiverOwnCertDer));
}

/*
 * The same tag from the two SHA-256 digests. A browser never exposes the DER
 * of its own DTLS certificate, only RTCCertificate.getFingerprints(), whose
 * sha-256 value IS SHA-256(own cert DER); the remote DER comes from
 * getRemoteCertificates() and is hashed by the caller. Same MAC input, so a
 * tag from computeBind() verifies here and the other way round.
 */
function bindInputDigests(hh, senderDigest, receiverDigest) {
  if (!isBytes(senderDigest) || !isBytes(receiverDigest) || senderDigest.length !== 32 || receiverDigest.length !== 32) {
    throw new LinkError('bind', 'certificate digest missing');
  }
  return concat(utf8('bind'), hh, senderDigest, receiverDigest);
}

export function computeBindDigests(kBind, hh, ownDigest, remoteDigest) {
  return hmac(kBind, bindInputDigests(hh, ownDigest, remoteDigest));
}

export function verifyBindDigests(kBind, hh, receiverOwnDigest, receiverRemoteDigest, tag) {
  return hmacVerify(kBind, tag, bindInputDigests(hh, receiverRemoteDigest, receiverOwnDigest));
}

// ---------------------------------------------------------------- channel keys (§6.1, §8.2)

/** HKDF(split_key_dir, "elffuss-link/v1/ch" || u16be(id)) → AES-256-GCM key. */
export function channelKey(splitKey, channelId) {
  if (!Number.isInteger(channelId) || channelId < 0 || channelId > 0xffff) throw new LinkError('range', 'channel id');
  return hkdfToKey(splitKey, { info: concat(label('ch'), u16be(channelId)) }, AES_KEY_ALG, ['encrypt', 'decrypt']);
}

// ---------------------------------------------------------------- outbox key (§6.1, §22.2)

/**
 * k_out = HKDF(outbox_root, "elffuss-link/v1/outbox" || hub_id || profile_id)
 * → AES-256-GCM key (one definition for §6.1 and §22.2, revision 4.1).
 * hub_id = SHA-256(hub_static_pub) (32 bytes), profile_id = 16 raw bytes.
 */
export function outboxKey(outboxRoot, hubId, profileId) {
  if (!isBytes(hubId) || hubId.length !== 32 || !isBytes(profileId) || profileId.length !== 16) throw new LinkError('range', 'hub_id/profile_id');
  return hkdfToKey(outboxRoot, { info: concat(label('outbox'), hubId, profileId) }, AES_KEY_ALG, ['encrypt', 'decrypt']);
}

// ---------------------------------------------------------------- identities (§5.1, §5.7, §5.8)

/** hfp = SHA-256(hub_static_pub)[0:16] (raw 16 bytes; base64url in the QR). */
export async function hubFingerprint(staticPub) {
  return (await sha256(staticPub)).slice(0, 16);
}

/**
 * Word-fingerprint indices: the first 55 bits of
 * SHA-256("elffuss-link/v1/fp" || static_pub) as five 11-bit big-endian
 * indices into the fixed 2048-word list (the list itself is not in F0).
 */
export async function fingerprintIndices(staticPub) {
  const h = await sha256(concat(label('fp'), staticPub));
  let acc = 0n;
  for (let i = 0; i < 8; i++) acc = (acc << 8n) | BigInt(h[i]);
  const out = [];
  for (let i = 0; i < 5; i++) out.push(Number((acc >> BigInt(64 - 11 * (i + 1))) & 0x7ffn));
  return out;
}

/** device_id bytes (MAC input) and its text form base32(SHA-256(pub)); check chars TBD (§5.8). */
export async function deviceIdBytes(devStaticPub) {
  return sha256(devStaticPub);
}

export async function deviceIdText(devStaticPub) {
  return base32(await sha256(devStaticPub));
}

// ---------------------------------------------------------------- rendezvous ids (§6.6)

/** New `k_sub`: random, non-extractable HMAC-SHA256 key (hub keys DB). */
export function newSubKey() {
  return getSubtle().generateKey(HMAC_KEY_ALG, false, ['sign', 'verify']);
}

export function utcDay(unixSeconds) {
  if (!Number.isSafeInteger(unixSeconds) || unixSeconds < 0) throw new LinkError('range', 'time');
  return Math.floor(unixSeconds / 86400);
}

/**
 * tok_{D,d} = HMAC(k_sub, "sub" || device_id || d) for v1, and
 * HMAC(k_sub, "sub/v2" || device_id || d) for v2 (SECURITY.md §15.4): the
 * protocol version of a reconnection is the namespace of the mailbox id it
 * arrives on, which only the hub hands out, inside an authenticated session.
 */
export function rvToken(kSub, deviceId, day, version = 1) {
  if (!isBytes(deviceId) || deviceId.length !== 32) throw new LinkError('range', 'device id must be 32 bytes');
  if (version !== 1 && version !== 2) throw new LinkError('protocol', `unknown protocol version ${version}`);
  return hmac(kSub, concat(utf8(version === 1 ? 'sub' : 'sub/v2'), deviceId, u32be(day)));
}

/** id = SHA-256(tok)[0:16]; also the pairing mailbox sid from tok_sid (§5.1). */
export async function mailboxId(tok) {
  if (!isBytes(tok) || tok.length !== 32) throw new LinkError('range', 'token must be 32 bytes');
  return (await sha256(tok)).slice(0, 16);
}

/** RV-side preimage check for `sub(tok)` (§6.6, §7.1). */
export async function checkSubscription(tok, id) {
  if (!isBytes(tok) || tok.length !== 32 || !isBytes(id) || id.length !== 16) return false;
  const want = (await sha256(tok)).slice(0, 16);
  let d = 0;
  for (let i = 0; i < 16; i++) d |= want[i] ^ id[i];
  return d === 0;
}

// ---------------------------------------------------------------- prologues (§5.4, §6.2)

/**
 * Pairing prologue: "elffuss-link/v1" || 0x01 || sid || hfp || exp, with
 * sid and hfp as their raw 16 bytes and exp as u32 big-endian seconds.
 */
export function pairingPrologue({ sid, hfp, exp }, version = 1) {
  if (!isBytes(sid) || sid.length !== 16 || !isBytes(hfp) || hfp.length !== 16) throw new LinkError('range', 'sid/hfp');
  return concat(utf8(prologueId(version)), Uint8Array.of(0x01), sid, hfp, u32be(exp));
}

/**
 * An invitation's prologue (spec 001 FR-067, contracts/invite.md): the same fields under a type of its own, 0x03, so the
 * psk of an invitation and the psk of a QR never complete each other's handshake.
 */
export function invitePrologue({ sid, hfp, exp }, version = 2) {
  if (sid.length !== 16 || hfp.length !== 16) throw new LinkError('range', 'invite prologue fields');
  return concat(utf8(prologueId(version)), Uint8Array.of(0x03), sid, hfp, u32be(exp));
}

/** Reconnection prologue: "elffuss-link/v1" || 0x02 || rv_id (16 bytes). */
export function reconnectPrologue(rvId, version = 1) {
  if (!isBytes(rvId) || rvId.length !== 16) throw new LinkError('range', 'rv_id');
  return concat(utf8(prologueId(version)), Uint8Array.of(0x02), rvId);
}

/*
 * v2 (SECURITY.md §15) changes only the prologue's protocol id, to
 * "elffuss-link/v2". Every HKDF label above keeps its "elffuss-link/v1/…"
 * string, so the psk chain of an existing pairing continues across the
 * upgrade; v2 keys still differ from v1 keys because the Noise protocol name
 * and this prologue enter h and ck.
 */
export const PROTOCOL_ID_V2 = 'elffuss-link/v2';
export const PROTOCOL_VERSIONS = Object.freeze([1, 2]);

function prologueId(version) {
  if (version === 1) return PROTOCOL_ID;
  if (version === 2) return PROTOCOL_ID_V2;
  throw new LinkError('protocol', `unknown protocol version ${version}`);
}
