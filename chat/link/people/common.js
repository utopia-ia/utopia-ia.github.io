// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Shared pieces of elffuss-people/v1: labels, suites, strict field checks and
// the base64url form binary fields take inside canonical JSON.

import { LinkError, b64url, b64urlDecode, equalCT, isBytes, utf8 } from '../core/bytes.js';
import { sha256 } from '../core/primitives.js';

export const PROTO = 'elffuss-people/v1';

/** ASCII label "elffuss-people/v1/<name>". */
export function L(name) {
  return utf8(`${PROTO}/${name}`);
}

/** Suite 1: P-256 classic. Suite 2: P-256 plus ML-KEM-768 when a session starts. */
export const SUITE_CLASSIC = 1;
export const SUITE_PQ = 2;
export const KNOWN_SUITES = Object.freeze([SUITE_CLASSIC, SUITE_PQ]);

export function checkSuite(s) {
  if (!KNOWN_SUITES.includes(s)) throw new LinkError('suite', `unknown suite ${s}`);
  return s;
}

export const ID_LEN = 16;
export const HASH_LEN = 32;
export const PUB_LEN = 65;
export const KEM_PUB_LEN = 1184;
export const KEM_CT_LEN = 1088;

export function checkId(b, what = 'id') {
  if (!isBytes(b) || b.length !== ID_LEN) throw new LinkError('range', `${what} must be ${ID_LEN} bytes`);
  return b;
}

/** 65-byte uncompressed SEC1 P-256 point; compressed points are refused. */
export function checkPub(b, what = 'public key') {
  if (!isBytes(b) || b.length !== PUB_LEN || b[0] !== 0x04) throw new LinkError('range', `${what} must be a 65-byte uncompressed P-256 point`);
  return b;
}

export function checkLen(b, n, what) {
  if (!isBytes(b) || b.length !== n) throw new LinkError('range', `${what} must be ${n} bytes`);
  return b;
}

/** Best suite both sides list; a session or bundle below it is a downgrade. */
export function bestCommonSuite(mine, theirs) {
  let best = 0;
  for (const s of mine ?? []) if (KNOWN_SUITES.includes(s) && (theirs ?? []).includes(s) && s > best) best = s;
  return best;
}

/** Throw LinkError('downgrade') when `suite` is below the best suite both sides list. */
export function checkNoDowngrade(suite, mine, theirs) {
  if (suite < bestCommonSuite(mine, theirs)) throw new LinkError('downgrade', `suite ${suite} offered where both sides list a better one`);
  return suite;
}

// Receiving checks use fixed code point lists only, never a table that follows
// the engine's Unicode version (normalization, \p{M}, emoji properties,
// Intl.Segmenter): two devices must give the same answer for the same signed
// bytes, or a group splits between browsers for good. Senders still write
// NFC (nfcTrim below); receivers do not test it.

// Characters that reorder or hide text: no shown name may carry them.
const UNSAFE_NAME = /[\p{Cc}\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069]/u;

// ECMAScript's WhiteSpace and LineTerminator, frozen (Unicode 16 Zs): what
// trim() removes today, without following the engine's tables.
const WS = '\\t\\n\\v\\f\\r \\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000\\uFEFF';
const EDGE_WS = new RegExp(`^[${WS}]|[${WS}]$`, 'u');
const ONLY_WS = new RegExp(`^[${WS}]*$`, 'u');
const TRIM_WS = new RegExp(`^[${WS}]+|[${WS}]+$`, 'gu');

/** Trim with the frozen whitespace list. */
export function trimWs(s) {
  return String(s).replace(TRIM_WS, '');
}

/** What a sender does to every shown string it types before it signs or seals it: NFC. Anything else passes through for the check to refuse. */
export function nfc(s) {
  return typeof s === 'string' ? s.normalize('NFC') : s;
}

/** NFC, then trimmed: for text the module builds itself (a reply snippet). */
export function nfcTrim(s) {
  return trimWs(String(s).normalize('NFC'));
}

function checkTrimmed(s, what) {
  if (ONLY_WS.test(s) || EDGE_WS.test(s)) throw new LinkError('schema', `${what} must be trimmed and not empty`);
}

// Characters that show nothing, a fixed list (not the engine's
// Default_Ignorable_Code_Point): the soft hyphen, the grapheme joiner, the
// Hangul fillers, the Khmer inherent vowels, the Mongolian selectors, ZWSP,
// the invisible operators and the deprecated format characters, the Braille
// blank, ZWNBSP, the interlinear annotations, the shorthand and musical format
// controls, and the tags (with the variation selectors 17…256). A name made of
// them looks empty, 'Ana' + U+2060 looks like 'Ana', and tags carry text no
// person sees (review F1b, schemas-dos-invisible-shown-text). ZWNJ, ZWJ and
// U+FE00-U+FE0F stay: scripts and emoji need them. Tags are taken only inside a
// flag: U+1F3F4, one or more of U+E0020-U+E007E, then U+E007F.
const INVISIBLE = String.raw`\u{AD}\u{34F}\u{115F}\u{1160}\u{17B4}\u{17B5}\u{180B}-\u{180F}\u{200B}\u{2060}-\u{2064}\u{206A}-\u{206F}\u{2800}\u{3164}\u{FEFF}\u{FFA0}\u{FFF0}-\u{FFFB}\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D17A}\u{E0000}-\u{E0FFF}`;
// A flag is matched first and kept whole; any other listed character goes.
const FLAG_OR_INVISIBLE = new RegExp(String.raw`(\u{1F3F4}[\u{E0020}-\u{E007E}]+\u{E007F})|[${INVISIBLE}]`, 'gu');

/** `s` without the characters that show nothing (the list above); flags keep their tags. */
export function stripInvisible(s) {
  return String(s).replace(FLAG_OR_INVISIBLE, (m, flag) => flag ?? '');
}

function checkVisible(s, what) {
  if (stripInvisible(s) !== s) throw new LinkError('schema', `${what} has characters that show nothing`);
}

/**
 * Every name another person sees (card, acceptor, member, rotation, group
 * name): a string, trimmed, not empty, at most `max` UTF-16 units, with no
 * control characters, no bidi controls and none of the characters that show
 * nothing (stripInvisible). Senders write it in NFC.
 */
export function checkDisplayName(n, max, what = 'name') {
  if (typeof n !== 'string' || n.length < 1 || n.length > max) throw new LinkError('schema', `${what} length`);
  checkTrimmed(n, what);
  if (UNSAFE_NAME.test(n)) throw new LinkError('schema', `${what} has control or bidi characters`);
  checkVisible(n, what);
  return n;
}

// The same, with line breaks allowed: longer shown text such as a group description.
const UNSAFE_TEXT = /[\u{0}-\u{9}\u{B}-\u{1F}\u{7F}-\u{9F}\u{61C}\u{200E}\u{200F}\u{2028}\u{2029}\u{202A}-\u{202E}\u{2066}-\u{2069}]/u;

/** Shown text that may span lines (a group description): checkDisplayName, but `\n` is allowed. */
export function checkShownText(t, max, what = 'text') {
  if (typeof t !== 'string' || t.length < 1 || t.length > max) throw new LinkError('schema', `${what} length`);
  checkTrimmed(t, what);
  if (UNSAFE_TEXT.test(t)) throw new LinkError('schema', `${what} has control or bidi characters`);
  checkVisible(t, what);
  return t;
}

export function checkTs(t, what = 'ts') {
  if (!Number.isSafeInteger(t) || t < 0 || t > 0xffffffff) throw new LinkError('range', `${what} must be unix seconds`);
  return t;
}

/** Bytes → base64url text for canonical JSON. */
export function enc(b) {
  return b64url(b);
}

/** base64url text → bytes of exactly `len` (strict, canonical). */
export function dec(s, len, what = 'field') {
  try {
    return b64urlDecode(s, len);
  } catch {
    throw new LinkError('schema', `${what} is not ${len} bytes of base64url`);
  }
}

/** Throw unless `o` is a plain object with exactly these keys (optional ones may be absent). */
export function exactKeys(o, required, optional = []) {
  if (!o || typeof o !== 'object' || Array.isArray(o) || Object.getPrototypeOf(o) !== Object.prototype) throw new LinkError('schema', 'expected an object');
  const allowed = new Set([...required, ...optional]);
  for (const k of Object.keys(o)) if (!allowed.has(k)) throw new LinkError('schema', `unexpected field ${k}`);
  for (const k of required) if (!(k in o)) throw new LinkError('schema', `missing field ${k}`);
  return o;
}

export async function hash16(...parts) {
  return (await sha256(concatAll(parts))).slice(0, ID_LEN);
}

export function concatAll(parts) {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** Bytewise order (for "the lower person_id first"). */
export function compareBytes(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

export { equalCT };

/**
 * A host as every host field carries it (a card's home.mb.host, a handle's
 * req.host, an attachment's blob reference, a link preview's url): a
 * lower-case DNS name or IPv4 literal, ASCII only (an IDN as punycode), with
 * an optional :port. A device never connects to a host only because a peer
 * named it (transport-mb.js cardMbInbox, blobGetRef, sendRequest).
 */
export const HOST_RE = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*(:[0-9]{1,5})?$/;
