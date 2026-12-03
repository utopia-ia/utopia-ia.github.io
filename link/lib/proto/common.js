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

export const APP_VER = '1.0.0';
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
