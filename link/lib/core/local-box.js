// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Boxes on the local channel (spec local-profiles FR-022, contracts/local-page.md). The local channel is a
// BroadcastChannel of the Central's origin: every page of that origin in the browser hears it (the Central, the local
// pages, /nodo, pages to come). A password, a seat token or a parent's code never crosses it in clear: the local page
// seals them to the Central's ephemeral key, made at each start of the Central's page and never stored.
//
//   box = epk (65) ‖ nonce (12) ‖ AES-256-GCM(K, canonical JSON payload, aad = label('local-box') ‖ ticket)
//   K   = HKDF(ECDH(e, central), salt = ticket, info = label('local-box'))
//
// The ticket (16 bytes, single use, bound to one session by the Central) is the associated data: a box replayed under
// another ticket does not open, and the Central refuses a used ticket before opening anything.

import { LinkError, b64url, b64urlDecode, concat, utf8, wipe } from './bytes.js';
import { AES_KEY_ALG, P256, aeadDecrypt, aeadEncrypt, hkdfToKey, randomBytes } from './primitives.js';
import { canonicalJson } from './canon.js';
import { label } from './schedule.js';

const INFO = label('local-box');
const TICKET_LEN = 16;
const EPK_LEN = 65;
const NONCE_LEN = 12;
export const MAX_BOX = 4096; // a password of 128 characters, a profile id and a code fit many times over

async function boxKey(shared, ticket) {
  try {
    return await hkdfToKey(shared, { salt: ticket, info: INFO }, AES_KEY_ALG, ['encrypt', 'decrypt']);
  } finally {
    wipe(shared);
  }
}

/** The Central's side: a fresh key pair for this start of the page. `pub` goes in hub.ready and in the `who` answer. */
export async function newChannelKey() {
  const kp = await P256.generate();
  return { privateKey: kp.privateKey, pub: b64url(kp.publicKey) };
}

/** The local page's side: seal `payload` (a plain object) to the Central's `pub` (base64url) under `ticket`. */
export async function sealBox(pub, ticket, payload) {
  const t = b64urlDecode(ticket, TICKET_LEN);
  const central = b64urlDecode(pub, EPK_LEN);
  const e = await P256.generate();
  const key = await boxKey(await P256.dh(e.privateKey, central), t);
  const nonce = randomBytes(NONCE_LEN);
  const ct = await aeadEncrypt(key, nonce, concat(INFO, t), utf8(canonicalJson(payload)));
  return b64url(concat(e.publicKey, nonce, ct));
}

/** The Central's side: open a box under `ticket`. Throws LinkError('box') for anything that does not open. */
export async function openBox(privateKey, ticket, box) {
  if (typeof box !== 'string' || box.length > Math.ceil((MAX_BOX * 4) / 3)) throw new LinkError('box', 'size');
  let raw;
  let t;
  try {
    raw = b64urlDecode(box);
    t = b64urlDecode(ticket, TICKET_LEN);
  } catch {
    throw new LinkError('box', 'encoding');
  }
  if (raw.length < EPK_LEN + NONCE_LEN + 16 + 2) throw new LinkError('box', 'short');
  try {
    const key = await boxKey(await P256.dh(privateKey, raw.subarray(0, EPK_LEN)), t);
    const pt = await aeadDecrypt(key, raw.subarray(EPK_LEN, EPK_LEN + NONCE_LEN), concat(INFO, t), raw.subarray(EPK_LEN + NONCE_LEN));
    const v = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(pt));
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('shape');
    return v;
  } catch {
    throw new LinkError('box', 'does not open');
  }
}
