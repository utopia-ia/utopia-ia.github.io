// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Pairing QR payload (spec §5.1):
//   https://link.elffuss.com/p#1.<sid>.<psk>.<hfp>.<exp>
// The parser is strict and does no I/O: exact prefix, exactly five fields,
// version "1", exact base64url lengths with canonical trailing bits, exp in
// canonical lower-case base36 and now < exp <= now + 130. Anything else is
// `qr-invalid`; a past exp is `qr-expired` (§15).

import { LinkError, b64url, b64urlDecode } from './bytes.js';
import { randomBytes } from './primitives.js';
import { hubFingerprint, mailboxId } from './schedule.js';

export const QR_PREFIX = 'https://link.elffuss.com/p#';
/** A node's pairing code (spec 001 FR-023): phones refuse it by its prefix, and a node accepts only this one. */
export const NODE_QR_PREFIX = 'https://central.elffuss.com/nodo#';
/**
 * A local code (spec local-profiles FR-001): the Central hands it to Elffuss in its own browser over the local channel,
 * never as a picture and never in a URL. Not a URL itself, so a phone's scanner and a node refuse it by its prefix, and
 * it lives at most LOCAL_MAX_TTL seconds.
 */
export const LOCAL_QR_PREFIX = 'elffuss-local:';
export const LOCAL_MAX_TTL = 60;
export const QR_VERSION = '1';
export const QR_MAX_TTL = 130; // seconds (§5.1)
const SID_LEN = 16;
const PSK_LEN = 32;
const HFP_LEN = 16;
const EXP_RE = /^[1-9a-z][0-9a-z]{0,7}$/; // canonical base36, at most 8 digits
const MAX_INPUT = 256; // reject before any parsing work

function invalid(why) {
  return { ok: false, code: 'qr-invalid', why };
}

/** Encode the QR text. `exp` is unix seconds. */
export function encodeQr({ sid, psk, hfp, exp }, prefix = QR_PREFIX) {
  if (sid?.length !== SID_LEN || psk?.length !== PSK_LEN || hfp?.length !== HFP_LEN) throw new LinkError('range', 'qr field length');
  if (!Number.isSafeInteger(exp) || exp <= 0 || exp > 0xffffffff) throw new LinkError('range', 'exp');
  return `${prefix}${QR_VERSION}.${b64url(sid)}.${b64url(psk)}.${b64url(hfp)}.${exp.toString(36)}`;
}

/**
 * Parse scanned QR text. Never throws for bad input; returns
 * { ok: true, sid, psk, hfp, exp } or { ok: false, code, why }.
 * The caller must import `psk` with importPsk() (which wipes the bytes).
 */
export function parseQr(text, nowSeconds, prefix = QR_PREFIX) {
  const maxTtl = prefix === LOCAL_QR_PREFIX ? LOCAL_MAX_TTL : QR_MAX_TTL;
  if (typeof text !== 'string') return invalid('type');
  if (text.length > MAX_INPUT) return invalid('too long');
  if (!Number.isSafeInteger(nowSeconds) || nowSeconds < 0) return invalid('clock');
  if (!text.startsWith(prefix)) return invalid('prefix');
  const fields = text.slice(prefix.length).split('.');
  if (fields.length !== 5) return invalid('field count');
  const [ver, sidS, pskS, hfpS, expS] = fields;
  if (ver !== QR_VERSION) return invalid('version');
  let sid, psk, hfp;
  try {
    sid = b64urlDecode(sidS, SID_LEN);
    psk = b64urlDecode(pskS, PSK_LEN);
    hfp = b64urlDecode(hfpS, HFP_LEN);
  } catch {
    return invalid('encoding');
  }
  if (!EXP_RE.test(expS)) return invalid('exp encoding');
  const exp = parseInt(expS, 36);
  if (!Number.isSafeInteger(exp) || exp > 0xffffffff) return invalid('exp range');
  if (exp <= nowSeconds) {
    psk.fill(0);
    return { ok: false, code: 'qr-expired', why: 'expired' };
  }
  if (exp > nowSeconds + maxTtl) {
    psk.fill(0);
    return invalid('exp too far in the future');
  }
  return { ok: true, sid, psk, hfp, exp };
}

/**
 * Hub side: fresh pairing code for one `sid` (§5.1, §5.2).
 * Returns { tokSid, sid, psk, hfp, exp, text }. `tokSid` stays on the hub
 * (it subscribes the mailbox); `psk` must be imported and wiped by the caller.
 */
export async function newPairingCode({ hubStaticPub, nowSeconds, ttl = QR_MAX_TTL, prefix = QR_PREFIX }) {
  if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > (prefix === LOCAL_QR_PREFIX ? LOCAL_MAX_TTL : QR_MAX_TTL)) throw new LinkError('range', 'ttl');
  const tokSid = randomBytes(32);
  const sid = await mailboxId(tokSid);
  const psk = randomBytes(PSK_LEN);
  const hfp = await hubFingerprint(hubStaticPub);
  const exp = nowSeconds + ttl;
  return { tokSid, sid, psk, hfp, exp, text: encodeQr({ sid, psk, hfp, exp }, prefix) };
}
