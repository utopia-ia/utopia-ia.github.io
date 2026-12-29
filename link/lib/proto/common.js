// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Shared constants and helpers of the F1 protocol layer (hub.js, sat.js).

import { P256 } from '../core/primitives.js';
import { b64url, b64urlDecode, LinkError } from '../core/bytes.js';
import { fingerprintIndices, hubFingerprint } from '../core/schedule.js';
import { WORDS, WORDS_V2 } from './wordlist-es.js';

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
export const APP_VER = '1.10.0';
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
/**
 * R2, v2 QRs (SECURITY.md §15.9): the first frame that reads the R2 tag in a QR's psk, and then pairs only in
 * XXpsk0+hfs. A Central refuses a v1 pairing on a tagged code from a frame at or above this version: that frame should
 * have used v2. Must equal the APP_VER of the release that ships R2 (set when that release closes).
 */
export const R2_FROM = '1.6.0';
/**
 * The format of what a Central keeps in its stores (IndexedDB 'elffuss-link-state' and 'elffuss-link-keys'). Raised
 * when a release writes something older code would misread; Hub.load() refuses data newer than this, and the
 * release's MANIFEST.json carries it as `data_ver` for link-deploy's data floor (deploy/link-deploy.sh).
 *   1  the first release with the check.
 *   2  computer profiles (spec local-profiles): a profile may carry `login`, the state store keeps 'login-locks', and a
 *      device may be `local: true` with no profile. Code at 1 knows no seats and no passwords: it would send each
 *      profile's `login` (the verifier) to the Central's page with the profile list, and a password's waits would be
 *      forgotten. Data at 1 is data at 2 as it is: nothing to migrate.
 *   3  sealed profiles (spec 001 S3): a profile record carries the seal fields and, once sealed, its vault under
 *      `vault:<profile_id>` with the versions kept; the owner's passkey lives in the owner record, and the old state
 *      key `owner` is deleted in the migration. Code at 2 would not see a sealed profile as sealed, and would drop the
 *      record fields it does not know at its next write. 2 → 3 adds the fields (proto/vaults.js migrateTo3).
 */
export const DATA_VER = 3;
/**
 * Fingerprint words from list v2 (proto/wordlist-es.js: no word a child should not be shown). The two screens being
 * compared must use the same list, so a key's words are computed when shown, from v2 only when BOTH ends are at least
 * this version, each end judging the other by its latest authenticated app_ver (wordsVersion). A Central tells a frame
 * its version in hello.hub only when that frame is at least this version: older schemas are closed.
 */
export const WORDS_V2_FROM = '1.3.0';
/**
 * The Central's own computer (spec local-profiles, contracts/who.md): the first frame version that knows local.approved
 * and the who.* words. Fixed when that frame is cut (planned 1.4.0, with the sealed profiles' words, which are
 * independent); the Central says these words only to a session at least this version.
 */
export const LOCAL_FROM = '1.4.0';
/**
 * A node added through the owner's phone (spec 001 FR-055, contracts/node.md §Through a linked device): the first frame
 * version that knows auth.ask/auth.ch, person.err and node.introduce/node.introduced. Above every frame released or
 * planned (1.4.0 local and sealed, 1.5.0 skills), so no phone is offered the word until the release that carries the
 * phone's scanner raises APP_VER to it: the way is not offered while the owner's passkey cannot answer on the phone.
 * The Central announces node.introduce in caps.scopes only to a session at least this version.
 * 1.6.0 shipped without the phone's side (proto/sat.js and the frame know none of these words; only the tests play the
 * phone), so the gate sits out of reach until the release that carries it sets this to its own APP_VER.
 */
export const NODE_INTRO_FROM = '99.0.0';
/**
 * The first frame version that knows entering the Central's computer with one's phone (spec local-profiles FR-130–FR-137:
 * `seat.ask`, `seat.answer`, `seat.done`): the APP_VER of the release that carries them. A frame below it does not know
 * the words, and an unknown ctl from the hub is a protocol error there. The Central never sends them to a frame below it,
 * and offers «Con mi móvil» only for a person with a device that said at least this version at its latest session.
 */
export const PHONE_FROM = '1.7.0';
/**
 * Every pairing names its person (spec 001 FR-073, owner 2026-12-27: «vincular siempre debería ir asociado a un
 * usuario»): the first frame version that knows `pair.for` and a `pair.approved` whose profile is not the owner's. The
 * Central sends `pair.for` only to a frame at least this version, and pairs a frame below it only into the owner's
 * profile: any other person gets `pair.denied {code: 'update'}`, never the owner's profile instead (a child's phone
 * would enter as the owner). Out of reach until the release that carries the frame's side sets it to its own APP_VER.
 */
export const PAIR_PERSON_FROM = '1.9.0';

/**
 * Invitations to a Central by link (spec 001 FR-067, contracts/invite.md): the first frame version that joins with one
 * (invite.code, invite.no) and, on the owner's phone, makes and allows them (invite.*, house.*). The Central says these
 * words, and announces their scope, only to a session at least this version. Out of reach until the release that
 * carries the screens sets it to its own APP_VER.
 */
export const INVITE_FROM = '1.10.0';
/** From here a frame knows the words of the people's mailbox at its Central (people.*, 002 contracts/central-home.md). */
export const PEOPLE_FROM = '1.10.0';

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

/** Five words from the fixed list, spec §5.7; `v` picks the list (1 or 2, see WORDS_V2_FROM). */
export async function fingerprintWords(staticPub, v = 1) {
  const list = v === 2 ? WORDS_V2 : WORDS;
  return (await fingerprintIndices(staticPub)).map((i) => list[i]);
}

/** The same five words from the fingerprint alone, 16 bytes (core/qr.js introFingerprint): its first 55 bits. */
export function wordsOfFp(fp, v = 2) {
  if (!(fp instanceof Uint8Array) || fp.length !== 16) throw new LinkError('range', 'fingerprint');
  let acc = 0n;
  for (let i = 0; i < 8; i++) acc = (acc << 8n) | BigInt(fp[i]);
  const list = v === 2 ? WORDS_V2 : WORDS;
  return Array.from({ length: 5 }, (_, i) => list[Number((acc >> BigInt(64 - 11 * (i + 1))) & 0x7ffn)]);
}

/**
 * pair.approved's person against what the holder consented to: pair.for's kind and name, or the owner's profile when
 * the Central named nobody (an older Central, which pairs into the owner's profile only).
 */
export function samePerson(profile, person) {
  if (!profile) return false;
  if (!person) return profile.kind === 'owner';
  return profile.kind === person.kind && profile.name === person.name;
}

/** The word list two ends share: 2 when both versions are at least WORDS_V2_FROM, else 1. */
export const wordsVersion = (own, peer) => (appVerAtLeast(own, WORDS_V2_FROM) && appVerAtLeast(peer, WORDS_V2_FROM) ? 2 : 1);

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
