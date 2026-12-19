// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Shared constants and helpers of the F1 protocol layer (hub.js, sat.js).

import { P256 } from '../core/primitives.js';
import { b64url, b64urlDecode, LinkError } from '../core/bytes.js';
import { fingerprintIndices, hubFingerprint } from '../core/schedule.js';
import { WORDS } from './wordlist-es.js';

/*
 * One suite per protocol version, never negotiated (§5.4, §20). The F0 core
 * found that WebKit cannot store X25519 CryptoKeys (structured clone fails,
 * IndexedDB stores null): that is the pre-decided trigger for suite 2, so v1
 * runs Noise_XXpsk0_P256 / Noise_IKpsk2_P256 on EVERY device, Chromium
 * included. To be confirmed on real Safari macOS and iOS 18.4+ before launch.
 */
export const SUITE = P256;

// Raised on every frame release from 1.2.0 on (spec 001 plan §Deployment, step 2): the Central gates each new word on
// the session's authenticated app_ver, so a frame must say which words it knows.
export const APP_VER = '1.2.0';
/**
 * Frames from this version accept `quota` (with `resume`) in task.err. The Central answers a picture over its limits
 * with `quota` only to them; older frames get `busy`, which they know (spec 001 FR-019, deployment step 3).
 */
export const QUOTA_MEDIA_FROM = '1.2.0';
/**
 * elffuss-link/v2 (SECURITY.md §15.4). The hub announces `proto{max: 2}` only to
 * satellites whose authenticated msg1/msg3 `app_ver` is at least PROTO_V2_FROM,
 * so an older satellite never meets the new word (its schemas are closed).
 */
export const PROTO_MAX = 2;
export const PROTO_V2_FROM = '1.1.0';

const VER = /^(\d{1,6})(?:\.(\d{1,6}))?(?:\.(\d{1,6}))?/;
const verParts = (s) => {
  const m = typeof s === 'string' ? VER.exec(s) : null;
  return m ? [1, 2, 3].map((i) => Number(m[i] ?? 0)) : null;
};

/** `a` >= `b` for major.minor.patch ("1.10.0" > "1.9.3"); anything unparsable counts as older. */
export function appVerAtLeast(a, b) {
  const x = verParts(a);
  const y = verParts(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return true;
}
export const PAIR_WINDOW_S = 300; // §5.2
export const PAIR_ROTATE_S = 30;
export const RECORD_DAYS = 180; // §5.8 expires_at
export const PING_MS = 5000; // §8.2
export const PING_MISSES = 3;
export const COOLDOWN_S = 600; // §5.2
export const LAN_RTT_CEILING_MS = 50; // §5.5 "config, not published": a loopback/LAN value for F1

const te = new TextEncoder();
const td = new TextDecoder('utf-8', { fatal: true });
export const enc = (obj) => te.encode(JSON.stringify(obj));
export function dec(bytes) {
  try {
    return JSON.parse(td.decode(bytes));
  } catch {
    throw new LinkError('protocol', 'not JSON');
  }
}
export { b64url, b64urlDecode };

/** Five words from the fixed list, spec §5.7. */
export async function fingerprintWords(staticPub) {
  return (await fingerprintIndices(staticPub)).map((i) => WORDS[i]);
}

export async function hfpOf(staticPub) {
  return hubFingerprint(staticPub);
}

export const nowS = (ms) => Math.floor(ms / 1000);
export const utcDayOf = (ms) => Math.floor(ms / 86_400_000);

/**
 * Names are untrusted (§5.4): NFC, control and bidi characters removed,
 * whitespace collapsed, at most 40 characters. Rendered with textContent only.
 */
export function cleanName(s, fallback = 'Sin nombre') {
  if (typeof s !== 'string') return fallback;
  const t = s
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return [...t].slice(0, 40).join('') || fallback;
}

const LOCAL_WORDS = ['este movil', 'este aparato', 'este ordenador', 'local', 'en este'];
/** A satellite refuses a hub name that pretends to be local (§5.4). */
export function hubNameAllowed(name) {
  const n = name.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  return !LOCAL_WORDS.some((w) => n.includes(w));
}

export function hex(b) {
  let s = '';
  for (const x of b) s += x.toString(16).padStart(2, '0');
  return s;
}

export function randomId(n = 16) {
  return b64url(crypto.getRandomValues(new Uint8Array(n)));
}
