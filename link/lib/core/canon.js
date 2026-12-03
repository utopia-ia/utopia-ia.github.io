// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Canonical JSON for signed and authenticated objects (op log §21.6, policy
// §27.2): object keys sorted by UTF-16 code units (as Array#sort does), no
// whitespace, strings as JSON.stringify writes them, numbers only as safe
// integers (no floats, no -0), no undefined, no lone surrogates. The decoder
// is strict: it re-encodes what it parsed and refuses anything whose bytes
// differ, so every accepted object has exactly one byte string.

import { LinkError, utf8 } from './bytes.js';

const td = new TextDecoder('utf-8', { fatal: true });
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const MAX_DEPTH = 32;

function enc(v, depth) {
  if (depth > MAX_DEPTH) throw new LinkError('canon', 'too deep');
  if (v === null || typeof v === 'boolean') return JSON.stringify(v);
  if (typeof v === 'string') {
    if (LONE_SURROGATE.test(v)) throw new LinkError('canon', 'lone surrogate');
    return JSON.stringify(v);
  }
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v) || Object.is(v, -0)) throw new LinkError('canon', 'only safe integers');
    return String(v);
  }
  if (Array.isArray(v)) return `[${v.map((x) => enc(x, depth + 1)).join(',')}]`;
  if (typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
    const keys = Object.keys(v).sort();
    const parts = [];
    for (const k of keys) {
      if (v[k] === undefined) throw new LinkError('canon', `undefined value for ${k}`);
      if (LONE_SURROGATE.test(k)) throw new LinkError('canon', 'lone surrogate');
      parts.push(`${JSON.stringify(k)}:${enc(v[k], depth + 1)}`);
    }
    return `{${parts.join(',')}}`;
  }
  throw new LinkError('canon', `not representable: ${typeof v}`);
}

/** Canonical JSON text of `v`. Throws LinkError('canon'). */
export function canonicalJson(v) {
  return enc(v, 0);
}

export function canonicalBytes(v) {
  return utf8(canonicalJson(v));
}

/**
 * Parse canonical JSON from a string or UTF-8 bytes. Throws LinkError('canon')
 * unless the input is exactly the canonical encoding of what it contains.
 */
export function parseCanonical(input, { maxLength = 1 << 20 } = {}) {
  let text;
  try {
    text = typeof input === 'string' ? input : td.decode(input);
  } catch {
    throw new LinkError('canon', 'not UTF-8');
  }
  if (text.length > maxLength) throw new LinkError('canon', 'too long');
  let v;
  try {
    v = JSON.parse(text);
  } catch {
    throw new LinkError('canon', 'not JSON');
  }
  if (canonicalJson(v) !== text) throw new LinkError('canon', 'not canonical');
  return v;
}
