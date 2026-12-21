// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// The recovery sheet of a sealed profile (research R7 v2; red team D-06, D-07, D-08, C-16): 128 bits of entropy and
// a 4-bit checksum (SHA-256, as BIP-39) as 12 words of fingerprint list v2, the list without the words a child
// should not see.
//
// - The list is frozen for sheets: its SHA-256 is pinned below, and nothing is made or read with a list that does
//   not match. A later fingerprint list is a NEW constant, never an edit of this one.
// - Typing back is forgiving: NFKD, combining marks removed, lower case, and the first 4 letters are enough. Measured
//   on WORDS_V2 (2026-12-16): the 2048 words stay distinct after removing accents and by their first 4 letters.
// - A 4-bit checksum can say that a sheet is wrong, never where. A position is named only when the typed word is not
//   in the list; otherwise candidates() lists the single-word substitutions and adjacent swaps that pass the
//   checksum, nearest first, for the caller to try against the vault's sheet entry.

import { LinkError, isBytes } from './bytes.js';
import { randomBytes, sha256 } from './primitives.js';
import { WORDS_V2 } from '../proto/wordlist-es.js';

/** SHA-256 of WORDS_V2 joined by '\n' (UTF-8, as stored: NFKD). Pinned by tests/cases/person-sheet.js too. */
export const SHEET_LIST_V2_SHA256 = '16edce57a4bffe627f29ee21fffeb8c1228bf7178c16673c465957187e008823';
export const SHEET_LIST = 2;
export const SHEET_WORDS = 12;

const fold = (w) => w.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().trim();

let checked = null;
async function list() {
  checked ??= (async () => {
    const h = await sha256(new TextEncoder().encode(WORDS_V2.join('\n')));
    const hx = Array.from(h, (x) => x.toString(16).padStart(2, '0')).join('');
    if (hx !== SHEET_LIST_V2_SHA256) throw new LinkError('person-invalid', 'the sheet word list changed');
    const byKey = new Map();
    WORDS_V2.forEach((w, i) => {
      const f = fold(w);
      byKey.set(f.length >= 4 ? f.slice(0, 4) : f, i);
    });
    if (byKey.size !== 2048) throw new LinkError('person-invalid', 'sheet words are not unique by 4 letters');
    return { words: WORDS_V2, byKey, folded: WORDS_V2.map(fold) };
  })();
  return checked;
}

/** The word at index i as a person reads it (NFC). */
export async function wordAt(i) {
  const { words } = await list();
  if (!Number.isInteger(i) || i < 0 || i > 2047) throw new LinkError('range', 'word index');
  return words[i].normalize('NFC');
}

/** Index of a typed word, or -1. Accents, case and anything after the 4th letter do not matter. */
export async function indexOfTyped(typed) {
  if (typeof typed !== 'string') return -1;
  const { byKey, folded } = await list();
  const f = fold(typed);
  if (!f) return -1;
  const i = byKey.get(f.length >= 4 ? f.slice(0, 4) : f);
  if (i === undefined) return -1;
  // A short typed word (under 4 letters) must be the whole word; a long one already shares the word's 4 letters.
  if (f.length < 4 && f !== folded[i]) return -1;
  return i;
}

async function checksum4(entropy) {
  return (await sha256(entropy))[0] >>> 4;
}

/** 16 bytes of entropy → 12 word indexes (BIP-39 construction, 11 bits each). */
export async function entropyToIndexes(entropy) {
  if (!isBytes(entropy) || entropy.length !== 16) throw new LinkError('range', 'sheet entropy must be 16 bytes');
  let bits = 0n;
  for (const b of entropy) bits = (bits << 8n) | BigInt(b);
  bits = (bits << 4n) | BigInt(await checksum4(entropy));
  const out = [];
  for (let i = SHEET_WORDS - 1; i >= 0; i--) out[i] = Number((bits >> BigInt(11 * (SHEET_WORDS - 1 - i))) & 0x7ffn);
  return out;
}

/** 12 word indexes → { entropy } or { error: 'checksum' }. */
export async function indexesToEntropy(idx) {
  if (!Array.isArray(idx) || idx.length !== SHEET_WORDS || idx.some((i) => !Number.isInteger(i) || i < 0 || i > 2047)) throw new LinkError('range', 'sheet indexes');
  let bits = 0n;
  for (const i of idx) bits = (bits << 11n) | BigInt(i);
  const cs = Number(bits & 0xfn);
  bits >>= 4n;
  const entropy = new Uint8Array(16);
  for (let i = 15; i >= 0; i--) {
    entropy[i] = Number(bits & 0xffn);
    bits >>= 8n;
  }
  if ((await checksum4(entropy)) !== cs) return { error: 'checksum' };
  return { entropy };
}

/** A new sheet: entropy, its 12 words (NFC), a random 4-byte id and the short code shown on it («K7-3F»). */
export async function newSheet({ testEntropy } = {}) {
  const entropy = testEntropy ? testEntropy.slice() : randomBytes(16);
  const idx = await entropyToIndexes(entropy);
  const id = randomBytes(4);
  return { entropy, words: await Promise.all(idx.map(wordAt)), indexes: idx, id, code: sheetCode(id), list: SHEET_LIST };
}

const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // Crockford: no I, L, O, U

/** The short code of a sheet id: the first 20 bits as 4 Crockford characters, «K7-3F». */
export function sheetCode(id) {
  if (!isBytes(id) || id.length !== 4) throw new LinkError('range', 'sheet id');
  const v = ((id[0] << 12) | (id[1] << 4) | (id[2] >>> 4)) >>> 0;
  const c = [15, 10, 5, 0].map((s) => B32[(v >>> s) & 31]).join('');
  return `${c.slice(0, 2)}-${c.slice(2)}`;
}

/**
 * Read 12 typed words. Returns { entropy } when they decode, { unknown: [positions 1..12] } when some are not in
 * the list (the only case where a position is named), or { checksum: true, indexes } when every word is in the
 * list but the sheet does not add up («una palabra no es correcta»: try candidates() against the vault).
 */
export async function readSheet(typed) {
  if (!Array.isArray(typed) || typed.length !== SHEET_WORDS) throw new LinkError('range', 'twelve words');
  const idx = await Promise.all(typed.map(indexOfTyped));
  const unknown = idx.flatMap((i, p) => (i < 0 ? [p + 1] : []));
  if (unknown.length) return { unknown };
  const r = await indexesToEntropy(idx);
  return r.entropy ? { entropy: r.entropy, indexes: idx } : { checksum: true, indexes: idx };
}

function distance(a, b) {
  // Levenshtein over folded words, capped: enough to rank «alba» before «tren» for a typed «alva».
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > 4) return 9;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return Math.min(prev[n], 9);
}

/**
 * Candidate corrections for a sheet whose words are all in the list but fail the checksum (or open nothing):
 * every single-word substitution and every adjacent swap that passes the checksum, ranked by how close the new word
 * is to what was typed. Each candidate is { indexes, entropy, position (1-based), word, distance }.
 */
export async function candidates(indexes, typed = null, { limit = 2000 } = {}) {
  const { folded } = await list();
  const out = [];
  for (let p = 0; p < SHEET_WORDS; p++) {
    const was = typed ? fold(typed[p]) : folded[indexes[p]];
    for (let w = 0; w < 2048; w++) {
      if (w === indexes[p]) continue;
      const idx = indexes.slice();
      idx[p] = w;
      const r = await indexesToEntropy(idx);
      if (r.entropy) out.push({ indexes: idx, entropy: r.entropy, position: p + 1, word: WORDS_V2[w].normalize('NFC'), distance: distance(was, folded[w]) });
    }
  }
  for (let p = 0; p + 1 < SHEET_WORDS; p++) {
    if (indexes[p] === indexes[p + 1]) continue;
    const idx = indexes.slice();
    [idx[p], idx[p + 1]] = [idx[p + 1], idx[p]];
    const r = await indexesToEntropy(idx);
    if (r.entropy) out.push({ indexes: idx, entropy: r.entropy, position: p + 1, swap: true, distance: 1 });
  }
  out.sort((a, b) => a.distance - b.distance || a.position - b.position);
  return out.slice(0, limit);
}
