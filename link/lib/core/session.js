// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// elffuss-link handshakes and session keys on top of noise.js:
//   pairing      v1 Noise_XXpsk0, v2 Noise_XXpsk0+hfs, with the QR psk (§5.4), satellite = initiator
//   reconnection v1 Noise_IKpsk2, v2 Noise_IKpsk2+hfs, with psk_dev_gen (§6.2), satellite = initiator
// v2 (SECURITY.md §15) adds an ephemeral ML-KEM-768 to both handshakes and
// uses the prologue id "elffuss-link/v2"; everything else is shared.
// Every rendezvous frame is exactly RV_FRAME bytes (§6.2, §7.1). DataChannel
// messages use per-channel, per-direction keys derived from the split keys
// (§6.1, §8.2) with implicit 64-bit counters and a 2^24 / 12 h limit (§6.7).
// No network code: callers move the bytes.

import { LinkError, b64url, b64urlDecode, equalCT, utf8, wipe } from './bytes.js';
import { X25519, EMPTY } from './primitives.js';
import { CipherState, DEFAULT_MAX_MESSAGES, Handshake, IKpsk2, IKpsk2hfs, XXpsk0, XXpsk0hfs, hybridSuite } from './noise.js';
import {
  bindKey,
  channelKey,
  deriveSas,
  devicePsk0,
  exporter,
  hubFingerprint,
  invitePrologue,
  pairingPrologue,
  reconnectPrologue,
} from './schedule.js';

export const RV_FRAME = 4096;
export const MAX_SESSION_MS = 12 * 60 * 60 * 1000; // §6.7
export const CHANNELS = Object.freeze({ ctl: 0, rpc: 1, bulk: 2 }); // §8.1

/**
 * Pattern pair and Noise suite of a protocol version. `suite` is the DH suite
 * of the release (P256 in production); v2 adds ML-KEM-768 to it.
 */
export function versionProfile(version, suite = X25519) {
  if (version === 1) return { version, pairing: XXpsk0, reconnect: IKpsk2, suite };
  if (version === 2) return { version, pairing: XXpsk0hfs, reconnect: IKpsk2hfs, suite: suite.kem ? suite : hybridSuite(suite) };
  throw new LinkError('protocol', `unknown protocol version ${version}`);
}

const testKem = ({ testE1Seed, testKemRandomness }) => ({ testE1Seed, testKemRandomness });

// ---------------------------------------------------------------- pairing (§5.4)

/**
 * Satellite side. `qr` is the parsed QR ({sid, hfp, exp}); `psk` the imported
 * QR psk. Aborts with `wrong-hub` as soon as msg2 reveals a static key whose
 * SHA-256[0:16] is not the QR's hfp, before any payload is processed.
 * `invite`: the code is an invitation by link (core/invite.js), with its own prologue; the responder says the same.
 */
export function pairingInitiator({ qr, psk, deviceStatic, suite = X25519, version = 1, invite = false, testEphemeral, ...t }) {
  const v = versionProfile(version, suite);
  return Handshake.create({
    pattern: v.pairing,
    suite: v.suite,
    initiator: true,
    prologue: (invite ? invitePrologue : pairingPrologue)(qr, version),
    ...testKem(t),
    s: deviceStatic,
    psks: [psk],
    e: testEphemeral,
    async verifyRemoteStatic(rs) {
      if (!equalCT(await hubFingerprint(rs), qr.hfp)) throw new LinkError('wrong-hub', 'hub static does not match the QR');
    },
  });
}

/** Hub side, one handshake per `sid` of the pairing window. */
export function pairingResponder({ sid, hfp, exp, psk, hubStatic, suite = X25519, version = 1, invite = false, testEphemeral, ...t }) {
  const v = versionProfile(version, suite);
  return Handshake.create({
    pattern: v.pairing,
    suite: v.suite,
    initiator: false,
    prologue: (invite ? invitePrologue : pairingPrologue)({ sid, hfp, exp }, version),
    ...testKem(t),
    s: hubStatic,
    psks: [psk],
    e: testEphemeral,
  });
}

/**
 * Outputs of a finished pairing (§5.4, §5.8, §6.1):
 *   sas      6-digit string from hh
 *   psk0     psk_dev_0 (non-extractable HKDF key) from the exporter
 *   kBind    DTLS binding key
 * The exporter output x_pair and the session's raw chaining key are wiped
 * here; a second call fails instead of deriving from zeros.
 */
export async function pairingOutputs(session) {
  const xPair = await exporter(session.ck);
  const kBind = await bindKey(session.ck);
  forgetChainingKey(session);
  const psk0 = await devicePsk0(xPair);
  wipe(xPair);
  return { sas: await deriveSas(session.hh), psk0, kBind, hh: session.hh.slice() };
}

// ---------------------------------------------------------------- reconnection (§6.2)

/** Satellite side: knows the hub static and holds psk_dev_gen. */
export function reconnectInitiator({ rvId, deviceStatic, hubStaticPub, psk, suite = X25519, version = 1, testEphemeral, ...t }) {
  const v = versionProfile(version, suite);
  return Handshake.create({
    pattern: v.reconnect,
    suite: v.suite,
    initiator: true,
    prologue: reconnectPrologue(rvId, version),
    ...testKem(t),
    s: deviceStatic,
    rs: hubStaticPub,
    psks: [psk],
    e: testEphemeral,
  });
}

/**
 * Hub side. The psk is not known until msg1's static and `gen` are read:
 * call `hs.addPsk(psk_gen)` after checking `pc`, before writing msg2.
 */
export function reconnectResponder({ rvId, hubStatic, suite = X25519, version = 1, testEphemeral, ...t }) {
  const v = versionProfile(version, suite);
  return Handshake.create({
    pattern: v.reconnect,
    suite: v.suite,
    initiator: false,
    prologue: reconnectPrologue(rvId, version),
    ...testKem(t),
    s: hubStatic,
    e: testEphemeral,
  });
}

/*
 * Reconnection frames (revision 4.1, §6.2). All four are exactly RV_FRAME bytes:
 *   msg1   sat -> hub  IKpsk2 msg1   {app_ver, gen, path, pc, ts}  NO SDP: protected
 *                                     only by es+ss (no psk, not forward-secret)
 *   msg2   hub -> sat  IKpsk2 msg2   {offer, turn?, err?}  hub's SDP; keys include
 *                                     ee (forward secrecy), se and the psk
 *   frame3 sat -> hub  transport     {answer}  satellite's SDP (with relay candidates
 *                                     when path = relay)
 *   frame4 hub -> sat  transport     {} cover, or an ICE restart for the relay path
 */

const MSG1_PATHS = new Set(['lan', 'stun', 'relay']);
const MSG1_KEYS = ['app_ver', 'gen', 'path', 'pc', 'ts'];
const td = new TextDecoder('utf-8', { fatal: true });

/** Canonical msg1 payload: sorted keys, no whitespace, pc in base64url. */
export function encodeReconnectMsg1({ app_ver, gen, path, pc, ts }) {
  const obj = { app_ver, gen, path, pc: b64url(pc), ts };
  const out = utf8(JSON.stringify(obj));
  decodeReconnectMsg1(out); // validates every field
  return out;
}

/**
 * Strict msg1 payload decoder: exactly the five fields, canonical encoding.
 * Anything else (an `offer`, unknown fields, whitespace, duplicates) is a
 * protocol violation.
 */
export function decodeReconnectMsg1(bytes) {
  let obj;
  try {
    obj = JSON.parse(td.decode(bytes));
  } catch {
    throw new LinkError('protocol', 'msg1 payload is not JSON');
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new LinkError('protocol', 'msg1 payload');
  const keys = Object.keys(obj).sort();
  if (keys.length !== MSG1_KEYS.length || keys.some((k, i) => k !== MSG1_KEYS[i])) throw new LinkError('protocol', 'msg1 fields');
  const { app_ver, gen, path, pc, ts } = obj;
  if (typeof app_ver !== 'string' || !/^[0-9A-Za-z.+-]{1,32}$/.test(app_ver)) throw new LinkError('protocol', 'app_ver');
  if (!Number.isSafeInteger(gen) || gen < 0 || gen > 0xffffffff) throw new LinkError('protocol', 'gen');
  if (!Number.isSafeInteger(ts) || ts < 0) throw new LinkError('protocol', 'ts');
  if (!MSG1_PATHS.has(path)) throw new LinkError('protocol', 'path');
  let pcBytes;
  try {
    pcBytes = b64urlDecode(pc, 32);
  } catch {
    throw new LinkError('protocol', 'pc');
  }
  const canonical = JSON.stringify({ app_ver, gen, path, pc, ts });
  if (!equalCT(utf8(canonical), bytes)) throw new LinkError('protocol', 'msg1 payload is not canonical');
  return { app_ver, gen, path, pc: pcBytes, ts };
}

/**
 * Outputs of a finished reconnection: binding key and the ratchet salt
 * x = HKDF(ck_session, "…/export") (§6.1). `x` is raw: wipe after ratcheting.
 * The session's raw chaining key is wiped here.
 */
export async function reconnectOutputs(session) {
  const x = await exporter(session.ck);
  const kBind = await bindKey(session.ck);
  forgetChainingKey(session);
  return { kBind, x, hh: session.hh.slice() };
}

/** Drop the raw chaining key (done by the *Outputs functions). */
export function forgetChainingKey(session) {
  if (session.ck) wipe(session.ck);
  session.ck = null;
}

// ---------------------------------------------------------------- rendezvous frames

/** Reconnection frames 3/4 and the pairing SDP exchange: one fixed-size Noise transport message. */
export async function sealFrame(cipher, body) {
  const pt = new Uint8Array(RV_FRAME - 16);
  if (body.length > pt.length - 2) throw new LinkError('length', 'frame body too large');
  pt[0] = body.length >>> 8;
  pt[1] = body.length & 0xff;
  pt.set(body, 2);
  return cipher.encrypt(pt);
}

export async function openFrame(cipher, frame) {
  if (!(frame instanceof Uint8Array) || frame.length !== RV_FRAME) throw new LinkError('padding', 'frame is not exactly the fixed size');
  const pt = await cipher.decrypt(frame);
  const len = (pt[0] << 8) | pt[1];
  if (len > pt.length - 2) throw new LinkError('padding', 'declared length out of range');
  let d = 0;
  for (let i = 2 + len; i < pt.length; i++) d |= pt[i];
  if (d !== 0) throw new LinkError('padding', 'non-zero padding');
  return pt.slice(2, 2 + len);
}

// ---------------------------------------------------------------- DataChannel ciphers (§8.2, §6.7)

/**
 * Per-channel, per-direction AES-GCM cipher states for ids 0..2 (ctl, rpc,
 * bulk). Implicit counters: a dropped, repeated, reordered or cross-channel
 * message fails authentication and poisons that direction (§6.5: "AEAD
 * failure on the DataChannel aborts the session").
 */
export async function channelCiphers(session, { maxMessages = DEFAULT_MAX_MESSAGES } = {}) {
  const out = {};
  for (const [name, id] of Object.entries(CHANNELS)) {
    out[name] = {
      id,
      send: new CipherState(await channelKey(session.sendKey, id), { maxMessages }),
      recv: new CipherState(await channelKey(session.recvKey, id), { maxMessages }),
    };
  }
  return out;
}

/** 12-hour wall-clock limit per session (§6.7); message limits live in CipherState. */
export class SessionClock {
  constructor(startMs, limitMs = MAX_SESSION_MS) {
    this.start = startMs;
    this.limit = limitMs;
  }

  expired(nowMs) {
    return nowMs - this.start >= this.limit || nowMs < this.start;
  }

  check(nowMs) {
    if (this.expired(nowMs)) throw new LinkError('rekey', 'session age limit: reconnect');
  }
}

export { EMPTY };
