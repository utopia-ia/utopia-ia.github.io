// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Pairing QR payload (spec §5.1):
//   https://link.elffuss.com/p#1.<sid>.<psk>.<hfp>.<exp>
// The parser is strict and does no I/O: exact prefix, exactly five fields,
// version "1", exact base64url lengths with canonical trailing bits, exp in
// canonical lower-case base36 and now < exp <= now + 130. Anything else is
// `qr-invalid`; a past exp is `qr-expired` (§15).

import { LinkError, b64url, b64urlDecode, concat } from './bytes.js';
import { randomBytes, sha256 } from './primitives.js';
import { hubFingerprint, label, mailboxId } from './schedule.js';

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
/**
 * An invitation by link (spec 001 FR-067, contracts/invite.md): sent as a message and opened from anywhere, so it lives
 * longer than a picture on a screen; the code said on the phone and the owner's «Permitir» are what let a device in.
 * Read with core/invite.js parseInvite; every other parser refuses it by its prefix.
 */
export const INVITE_PREFIX = 'https://elffuss.com/link/i.html#';
export const INVITE_TTL = 600;
export const QR_VERSION = '1';
export const QR_MAX_TTL = 130; // seconds (§5.1)
const maxTtlOf = (prefix) => (prefix === LOCAL_QR_PREFIX ? LOCAL_MAX_TTL : prefix === INVITE_PREFIX ? INVITE_TTL : QR_MAX_TTL);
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
 * { ok: true, sid, psk, hfp, exp, r2 } or { ok: false, code, why }. `r2`: the psk carries R2_TAG (§15.9).
 * The caller must import `psk` with importPsk() (which wipes the bytes).
 */
export function parseQr(text, nowSeconds, prefix = QR_PREFIX) {
  const maxTtl = maxTtlOf(prefix);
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
  return { ok: true, sid, psk, hfp, exp, r2: hasR2Tag(psk) };
}

/**
 * Hub side: fresh pairing code for one `sid` (§5.1, §5.2).
 * Returns { tokSid, sid, psk, hfp, exp, text }. `tokSid` stays on the hub
 * (it subscribes the mailbox); `psk` must be imported and wiped by the caller.
 */
export async function newPairingCode({ hubStaticPub, nowSeconds, ttl = QR_MAX_TTL, prefix = QR_PREFIX, r2 = false }) {
  if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > maxTtlOf(prefix)) throw new LinkError('range', 'ttl');
  const tokSid = randomBytes(32);
  const sid = await mailboxId(tokSid);
  let psk = randomBytes(PSK_LEN);
  if (r2) {
    psk[0] = R2_TAG0;
    psk[1] = R2_TAG1;
  }
  // A code without R2 never carries the tag by chance, so an R2 frame never answers it in v2.
  while (!r2 && hasR2Tag(psk)) psk = randomBytes(PSK_LEN);
  const hfp = await hubFingerprint(hubStaticPub);
  const exp = nowSeconds + ttl;
  return { tokSid, sid, psk, hfp, exp, r2: !!r2, text: encodeQr({ sid, psk, hfp, exp }, prefix) };
}

/**
 * R2 (SECURITY.md §15.9): a Central that pairs in v2 says so inside the QR's psk, because the QR text cannot change.
 * Frames before R2 parse exactly five fields and version "1", so a new field would break pairing for every phone that
 * has not reloaded. The first two psk bytes are this tag and the other 240 bits stay random, which is plenty for a
 * secret that lives 130 s. An old frame sees random bytes and pairs in v1 as before. A frame that knows R2 and sees
 * the tag pairs ONLY in v2 (no fallback on silence). The tag is in the psk, so the handshake authenticates it like
 * the rest of the QR. A Central from before R2 draws the tag by chance with p = 2^-16: that one code fails as "no
 * answer" and the next one works.
 */
export const R2_TAG0 = 0x52;
export const R2_TAG1 = 0x32; // «R2»

/** Whether a QR psk (raw bytes, before importPsk wipes them) carries the R2 tag (R2_TAG0, R2_TAG1). */
export function hasR2Tag(psk) {
  return psk?.length === PSK_LEN && psk[0] === R2_TAG0 && psk[1] === R2_TAG1;
}

// ---------------------------------------------------------------- a node through a linked device (spec 001 FR-055)

/**
 * The picture a node draws for the owner's phone (contracts/node.md §Through a linked device):
 *   https://central.elffuss.com/nodo-desde#1.<sid>.<psk>.<nfp>.<exp>
 * The node waits on the mailbox at `sid`; the phone hands the text to the Central, which connects there with `psk`.
 * Phones' device pairing parser (QR_PREFIX) and a node's own camera (NODE_QR_PREFIX) refuse it by its prefix; only the
 * phone's «Añadir un ordenador a tu Central» scanner and the Central read it, with parseNodeIntroQr.
 */
export const NODE_INTRO_PREFIX = 'https://central.elffuss.com/nodo-desde#';
/** Two minutes, inside the mailbox's 130 s for pairing ids; the node draws a fresh one when it runs out. */
export const NODE_INTRO_TTL = 120;
/**
 * The Central's first frame on the picture's id, padded to the mailbox frame: {t: NODE_INTRO_KNOCK, v: 1, hfp}. Not
 * authenticated: it says which Central to expect, the handshake's prologue binds it and msg2 proves it.
 */
export const NODE_INTRO_KNOCK = 'intro.a';

/**
 * nfp = SHA-256("elffuss-link/v1/fp" || node_static_pub)[0:16]. Its first 55 bits are the node's 5 fingerprint words
 * (schedule.js fingerprintIndices), so the phone can show, from the picture alone, the very words the node shows next
 * to it and the Central lists for it once added (P6: compare them before confirming).
 */
export async function introFingerprint(staticPub) {
  return (await sha256(concat(label('fp'), staticPub))).slice(0, HFP_LEN);
}

/**
 * Node side: a fresh picture. Returns { tokSid, sid, psk, nfp, exp, text }. `tokSid` stays on the node (it subscribes
 * the mailbox); `psk` must be imported and wiped by the caller.
 */
export async function newNodeIntroCode({ nodeStaticPub, nowSeconds, ttl = NODE_INTRO_TTL }) {
  if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > NODE_INTRO_TTL) throw new LinkError('range', 'ttl');
  const tokSid = randomBytes(32);
  const sid = await mailboxId(tokSid);
  const psk = randomBytes(PSK_LEN);
  const nfp = await introFingerprint(nodeStaticPub);
  const exp = nowSeconds + ttl;
  return { tokSid, sid, psk, nfp, exp, text: encodeQr({ sid, psk, hfp: nfp, exp }, NODE_INTRO_PREFIX) };
}

/** The phone's scanner and the Central: { ok: true, sid, psk, nfp, exp } or { ok: false, code, why }, as parseQr. */
export function parseNodeIntroQr(text, nowSeconds) {
  const q = parseQr(text, nowSeconds, NODE_INTRO_PREFIX);
  if (!q.ok) return q;
  return { ok: true, sid: q.sid, psk: q.psk, nfp: q.hfp, exp: q.exp };
}
