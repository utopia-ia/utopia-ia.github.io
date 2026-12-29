// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// An invitation to a Central by link (spec 001 FR-067 to FR-072, contracts/invite.md): the link's text, the 6-digit
// code said on the phone, and what the owner's passkey signs when the invitation is made or allowed from her phone.
//
//   https://elffuss.com/link/i.html#1.<sid>.<psk>.<hfp>.<exp>
//
// The same five fields as a device's QR, with a prefix of its own (no other parser takes it) and a handshake prologue
// of its own (core/schedule.js invitePrologue), so an invitation's psk never completes a QR's pairing, nor the
// reverse. Everything goes after the «#»: browsers never send that part to a server. The code is never in the link.

import { LinkError, concat, isBytes, utf8 } from './bytes.js';
import { sha256 } from './primitives.js';
import { randomDigits } from './paircode.js';
import { L, lv } from './person-common.js';
import { INVITE_PREFIX, INVITE_TTL, newPairingCode, parseQr } from './qr.js';

export { INVITE_PREFIX, INVITE_TTL };
export const INVITE_CODE_DIGITS = 6;
/** The ops of core/assertion.js class `admin-phone-invite`. The last two connect this Central with somebody else's. */
export const INVITE_CREATE_OP = 'invite.create';
export const INVITE_ALLOW_OP = 'invite.allow';
export const INVITE_CONNECT_OP = 'invite.connect';
export const HOME_LINK_OP = 'home.link';

/** Central side: a fresh invitation, as newPairingCode: { tokSid, sid, psk, hfp, exp, text }. Always post-quantum (R2). */
export function newInvite({ hubStaticPub, nowSeconds, ttl = INVITE_TTL }) {
  return newPairingCode({ hubStaticPub, nowSeconds, ttl, prefix: INVITE_PREFIX, r2: true });
}

export const drawInviteCode = (rand) => randomDigits(INVITE_CODE_DIGITS, rand);

/**
 * The device: the link, or a pasted message that carries one («Únete a mi Central: https://…»). Never throws for bad
 * input: { ok: true, sid, psk, hfp, exp } or { ok: false, code: 'qr-invalid' | 'qr-expired', why }. Two different
 * invitations in one text are refused: nobody could say which one the person meant.
 */
export function parseInvite(text, nowSeconds) {
  const no = (why) => ({ ok: false, code: 'qr-invalid', why });
  if (typeof text !== 'string' || text.length > 4096) return no('text');
  const found = new Set();
  for (let i = text.indexOf(INVITE_PREFIX); i >= 0; i = text.indexOf(INVITE_PREFIX, i + 1)) {
    found.add(INVITE_PREFIX + /^[A-Za-z0-9_.-]*/.exec(text.slice(i + INVITE_PREFIX.length))[0].replace(/[.-]+$/, ''));
  }
  if (found.size !== 1) return no(found.size ? 'two invitations' : 'prefix');
  const q = parseQr([...found][0], nowSeconds, INVITE_PREFIX);
  if (!q.ok) return q;
  if (!q.r2) {
    q.psk.fill(0);
    return no('not post-quantum');
  }
  return { ok: true, sid: q.sid, psk: q.psk, hfp: q.hfp, exp: q.exp };
}

const label = (name) => concat(utf8(`elffuss-link/invite/v1/${name}`), Uint8Array.of(0));
const FIELDS = ['kind', 'profile', 'name', 'as', 'age', 'exit'];

/**
 * What `invite.create` signs: SHA-256(label || lv(field) …), every field of the target in a fixed order (an absent one is
 * empty), so an approval for one person never makes an invitation for another.
 */
export function inviteCreateH(target) {
  for (const k of Object.keys(target)) if (!FIELDS.includes(k)) throw new LinkError('range', `invite target ${k}`);
  return sha256(concat(label('create'), ...FIELDS.map((k) => lv(utf8(Object.hasOwn(target, k) ? String(target[k]) : '')))));
}

/** What `invite.allow` signs: this invitation and this device (`dfp`, core/qr.js introFingerprint: the words shown). */
export function inviteAllowH(iid, dfp) {
  if (!isBytes(iid) || iid.length !== 16 || !isBytes(dfp) || dfp.length !== 16) throw new LinkError('range', 'invite allow');
  return sha256(concat(label('allow'), iid, dfp));
}

/**
 * What `invite.connect` signs: this invitation, this device (the words shown) and the Central it speaks for (`hid`,
 * core/rvhome.js homeId: the hash of its keys).
 */
export function inviteConnectH(iid, dfp, hid) {
  if (!isBytes(iid) || iid.length !== 16 || !isBytes(dfp) || dfp.length !== 16 || !isBytes(hid) || hid.length !== 32) throw new LinkError('range', 'invite connect');
  return sha256(concat(label('connect'), iid, dfp, hid));
}

/** What `home.link` signs, at the Central of whoever accepted the invitation: the other Central, by its keys. */
export function homeLinkH(hid) {
  if (!isBytes(hid) || hid.length !== 32) throw new LinkError('range', 'home link');
  return sha256(concat(label('home'), hid));
}

/**
 * The WebAuthn challenge the owner's phone signs (core/assertion.js Challenges computes the same at the Central):
 * SHA-256(L('assert/v1') || hub_id || profile_id || lv(op) || h || ch).
 */
export async function phoneChallenge({ hubId, profileId, op, h, ch }) {
  return sha256(concat(L('assert/v1'), hubId, profileId, lv(utf8(op)), h, ch));
}

/** What goes with the link in a message. Never the code, and it says to nobody whose Central it is. */
export const inviteMessage = (link, until) => `Te invito a mi Central de Elffuss. Abre este enlace en tu móvil antes de las ${until}: ${link}`;

/** Two names that a person would read as the same: case, accents and spaces aside («Ana», «aná »). */
export function sameName(a, b) {
  const f = (s) => String(s).normalize('NFD').replace(/\p{M}/gu, '').toLocaleLowerCase('es').replace(/\s+/g, ' ').trim();
  return f(a) === f(b);
}
