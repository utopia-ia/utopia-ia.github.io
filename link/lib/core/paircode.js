// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// The typed code that pairs a computer without a camera (spec 001 FR-054, contracts/node.md §By code): a node, a
// sister Central, or a person's device (FR-054d, §By code, for a device).
//
// 8 digits, shown as two groups of 4. The first 3 are the nameplate: where the two sides meet on the mailbox, public
// by design (the mailbox can find it from the id in 1 000 tries). The other 5 are the CPace password, which never
// leaves the two screens. The mailbox id depends on the nameplate only: one derived from all 8 digits would let the
// mailbox find the whole code offline and then run the PAKE itself (plan §Self-review, P4).
//
// Each kind has its own label in the mailbox id, the CPace CI and the psk's HKDF info, so a code of one kind never
// opens a window of another (plan §Self-review, P10).

import { LinkError, utf8, wipe } from './bytes.js';
import { lvCat } from './cpace.js';
import { importPsk } from './noise.js';
import { hkdf, randomBytes, sha256 } from './primitives.js';
import { mailboxId } from './schedule.js';

export const CODE_KINDS = Object.freeze({
  node: Object.freeze({ label: 'elffuss-link/node-code/v1', peer: 'nodo' }),
  central: Object.freeze({ label: 'elffuss-link/central-code/v1', peer: 'central' }),
  device: Object.freeze({ label: 'elffuss-link/device-code/v1', peer: 'aparato' }),
});
export const NAMEPLATE_DIGITS = 3;
export const PASSWORD_DIGITS = 5;
export const CODE_DIGITS = NAMEPLATE_DIGITS + PASSWORD_DIGITS;

function kindOf(kind) {
  const k = CODE_KINDS[kind];
  if (!k || !Object.hasOwn(CODE_KINDS, kind)) throw new LinkError('range', 'pair code: unknown kind');
  return k;
}

/** `n` decimal digits, each from a byte below 250 (rejection: no modulo bias). */
export function randomDigits(n, rand = randomBytes) {
  let out = '';
  while (out.length < n) {
    const b = rand(16);
    for (let i = 0; i < b.length && out.length < n; i++) if (b[i] < 250) out += String(b[i] % 10);
    wipe(b);
  }
  return out;
}

/** «4821 9037» from the nameplate and the password. */
export function formatCode(nameplate, password) {
  const d = `${nameplate}${password}`;
  return `${d.slice(0, 4)} ${d.slice(4)}`;
}

/** A fresh code: { nameplate, password, text }. */
export function drawCode(rand = randomBytes) {
  const nameplate = randomDigits(NAMEPLATE_DIGITS, rand);
  const password = randomDigits(PASSWORD_DIGITS, rand);
  return { nameplate, password, text: formatCode(nameplate, password) };
}

/**
 * Decimal digits of any script as ASCII. NFKC folds the compatibility ones (full-width «４», mathematical); any
 * other decimal digit («٤», «४») gets its value from its place in its set: Unicode keeps every set of ten
 * contiguous, ascending and starting at zero, so the run of digits before it, modulo 10, is its value. Anything
 * else stays as it is.
 */
export function foldDigits(text) {
  let out = '';
  for (const ch of String(text).normalize('NFKC')) {
    if ((ch >= '0' && ch <= '9') || !/\p{Nd}/u.test(ch)) {
      out += ch;
      continue;
    }
    const cp = ch.codePointAt(0);
    let k = 0;
    while (k < 160 && cp - k - 1 >= 0 && /\p{Nd}/u.test(String.fromCodePoint(cp - k - 1))) k++;
    out += String(k % 10);
  }
  return out;
}

/** What a person typed: spaces, dashes and dots are ignored, digits of any script count. Exactly 8, or { ok: false }. */
export function parseCode(text) {
  if (typeof text !== 'string' || text.length > 64) return { ok: false };
  const d = foldDigits(text).replace(/[\s.\-·]/g, '');
  if (!/^[0-9]{8}$/.test(d)) return { ok: false };
  return { ok: true, nameplate: d.slice(0, NAMEPLATE_DIGITS), password: d.slice(NAMEPLATE_DIGITS) };
}

function needNameplate(n) {
  if (typeof n !== 'string' || !/^[0-9]{3}$/.test(n)) throw new LinkError('range', 'pair code: nameplate');
}

/**
 * Where the window waits: `tok` = SHA-256(label ‖ nameplate), which the Central subscribes as a pairing id, and `id`
 * = SHA-256(tok)[0:16], which the computer sends to (the mailbox checks the preimage, §6.6).
 */
export async function codeMailbox(kind, nameplate) {
  const { label } = kindOf(kind);
  needNameplate(nameplate);
  const tok = await sha256(utf8(`${label}${nameplate}`));
  return { tok, id: await mailboxId(tok) };
}

/** CPace channel identifier: the kind's label, the two roles and the nameplate. */
export function codeCi(kind, nameplate) {
  const { label, peer } = kindOf(kind);
  needNameplate(nameplate);
  return lvCat(utf8(label), utf8('central'), utf8(peer), utf8(nameplate));
}

/** CPace password: the 5 digits as ASCII. */
export function codePrs(password) {
  if (typeof password !== 'string' || !/^[0-9]{5}$/.test(password)) throw new LinkError('range', 'pair code: password');
  return utf8(password);
}

/**
 * The psk of the XXpsk0 handshake that follows: HKDF(ISK, info = label ‖ "/psk"), 32 bytes, imported as a
 * non-extractable HKDF CryptoKey (what Handshake's mixKeyAndHash takes). Wipes `isk`.
 */
export async function codePsk(kind, isk) {
  const { label } = kindOf(kind);
  try {
    return await importPsk(await hkdf(isk, { info: utf8(`${label}/psk`), length: 32 }));
  } finally {
    wipe(isk);
  }
}
