// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Closed schemas for every message on `ctl` and `rpc` (§8.4, §8.5, §10.3).
// A message with an unknown type, a missing field, an extra field or a field
// of the wrong shape is a protocol violation: bye{protocol}, close, strike.
// The direction is part of the schema: a satellite cannot send a hub message.

import { LinkError } from '../core/bytes.js';

const str = (max, re) => (v) => typeof v === 'string' && v.length <= max && (!re || re.test(v));
const int = (lo, hi) => (v) => Number.isSafeInteger(v) && v >= lo && v <= hi;
const oneOf = (...xs) => (v) => xs.includes(v);
/**
 * The kids suite (2026-12-05): tasks that start from a photo the device sends (`input` + `task.in` parts): a story
 * picture ('image-to-image', `style` from PHOTO_STYLES), the background taken out ('cutout', a PNG with transparency)
 * and the photo in 3D, moving ('image-to-video', `move` from VIDEO_MOVES, a short MP4 or WebM).
 */
export const PHOTO_TASKS = Object.freeze(['image-to-image', 'cutout', 'image-to-video']);
export const PHOTO_STYLES = Object.freeze(['cuento', 'nieve', 'espacio', 'mar', 'dinos', 'magia', 'colorear', 'pintar']);
export const VIDEO_MOVES = Object.freeze(['dolly-in', 'orbit', 'swing', 'zoom-pan', 'vertigo']);
export const MAX_PHOTO = 2 * 1024 * 1024;
/** What comes back: a PNG (pictures, a cut-out photo) or a short video; the largest. */
export const RESULT_MIMES = Object.freeze(['image/png', 'video/mp4', 'video/webm']);
export const MAX_RESULT = 32 * 1024 * 1024;
/** A picture (PNG) as it comes back from the Central or from a node. */
export const MAX_PICTURE = 8 * 1024 * 1024;
/** What a node makes in v1 (contracts/node.md): text, and these pictures as PNG; no video. */
export const NODE_TASKS = Object.freeze(['text-to-image', 'image-to-image', 'cutout']);
const b64 = (bytes) => str(Math.ceil((bytes * 4) / 3), /^[A-Za-z0-9_-]*$/);
const opt = (f) => Object.assign((v) => f(v), { optional: true });
const arr = (max, f) => (v) => Array.isArray(v) && v.length <= max && v.every(f);
const obj = (shape) => (v) => check(shape, v);
const any = () => true;
const jsonish = (maxLen) => (v) => {
  try {
    return JSON.stringify(v).length <= maxLen;
  } catch {
    return false;
  }
};

// Own fields only: `k in shape` also took what every object inherits (`constructor`, `toString`, `__proto__`), so a
// paired device could add one of those of any size and it was never checked (found by the infra thread's red team,
// 2026-12-06: a 5 KB `constructor` in llm.abort passed).
function check(shape, v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  for (const k of Object.keys(v)) if (!Object.hasOwn(shape, k)) return false;
  for (const [k, f] of Object.entries(shape)) {
    if (!Object.hasOwn(v, k)) {
      if (f.optional) continue;
      return false;
    }
    if (!f(v[k])) return false;
  }
  return true;
}

const NEAR = oneOf('near', 'far', 'unknown');
const ID = str(64, /^[a-z2-7]{1,64}$/);
const JOB = b64(16);
const ANIMAL = oneOf('zorro', 'gato', 'rana', 'oso', 'conejo', 'buho');
const ROLE = oneOf('system', 'user', 'assistant');
const MSG = obj({ role: ROLE, content: str(512 * 1024) });
const CAPS = obj({
  v: int(1, 1),
  hub: obj({ name: str(40), fp: str(200) }),
  gpu: oneOf('webgpu', 'cpu'),
  llm: arr(16, obj({ key: str(64, /^[a-z0-9._-]+$/i), ctx: int(0, 1 << 22), remoteCtx: int(0, 1 << 22), maxOut: int(0, 1 << 16), loaded: (v) => typeof v === 'boolean' })),
  // What the Central can make besides text (§10.2): pictures for the kids' «Dibujar», and from a child's photo
  // ('image-to-image', accepted here from 2026-12-05; the Central says it only once the frames that accept it are out).
  // Any task name is accepted (2026-12-05): a device ignores the ones it does not know, so a Central can add a task
  // without cutting the frames that came before it (sat.summary reads the ones it knows).
  media: opt(arr(16, obj({ task: str(32, /^[a-z][a-z0-9-]*$/), fits: (v) => typeof v === 'boolean' }))),
  scopes: arr(16, str(32)),
});
const KIND = oneOf('owner', 'adult', 'child');

/** Another Central, as a person card names it: `hid` is the hash of the two keys (core/rvhome.js). */
const HOME = obj({ hid: b64(32), static: b64(65), kem: b64(1184) });

/** A contact invitation (people/invite.js: 57 to 68 bytes after the «#»), of the product or of its preview copy. */
const CONTACT_LINK = str(128, /^https:\/\/(?:pre\.)?elffuss\.com\/i#[\w-]{76,91}$/);

// sat→hub (S), hub→sat (H), both (B)
export const CTL = {
  hello: ['S', { bind: b64(32), near: NEAR, app_ver: str(32), installed: (v) => typeof v === 'boolean', rtt: opt(int(0, 60_000)) }],
  // app_ver: sent only to a frame at least WORDS_V2_FROM (a closed schema before it), so the phone knows which word
  // list the Central shows after a reconnect too
  'hello.hub': ['H', { bind: b64(32), app_ver: opt(str(32)) }],
  'pair.ok': ['S', {}],
  'pair.decline': ['S', {}],
  // the person the device will be (spec 001 FR-073), right after the encrypted greeting and before the device's
  // consent; only to a frame at least PAIR_PERSON_FROM. It informs: what decides is pair.approved. `by`: who opened
  // the window ('' at the Central's own screen)
  'pair.for': ['H', { kind: oneOf('owner', 'adult', 'child'), name: str(32), by: str(32) }],
  // profile.kind other than 'owner' only to a frame at least PAIR_PERSON_FROM (an older one closes on it)
  'pair.approved': ['H', { device_id: ID, hub_name: str(40), rv_ids: arr(200, b64(16)), from_day: int(0, 1e6), expires_at: int(0, 2 ** 42), caps: CAPS, scopes: arr(16, str(32)), profile: obj({ id: b64(16), kind: oneOf('owner', 'adult', 'child'), name: str(32) }) }],
  'pair.denied': ['H', { code: str(32) }],
  // An invitation by link (spec 001 FR-067, contracts/invite.md), inside its own pairing channel only: the Central waits
  // for the 6 digits said on the phone, `left` tries to go, and the device answers with them. A frame reaches this only
  // by parsing an invitation, so one below INVITE_FROM never hears it.
  'invite.ready': ['H', { left: int(1, 3) }],
  'invite.code': ['S', { code: str(6, /^\d{6}$/) }],
  // Instead of pair.ok, from somebody who has a Central of their own and chose to connect it: the device does not enter.
  // It says which Central, and leaves a contact invitation of its own chat (people/invite.js) so the two people can write
  // to each other. invite.met: the owner said yes, and which Central this is; the other owner says theirs with home.link.
  'invite.meet': ['S', { central: str(40), link: CONTACT_LINK, home: HOME }],
  'invite.met': ['H', { central: str(40), home: HOME }],
  'ratchet.commit': ['H', { gen: int(1, 0xffffffff) }],
  'ratchet.ack': ['S', { gen: int(1, 0xffffffff) }],
  'rv.ids': ['H', { rv_ids: arr(200, b64(16)), from_day: int(0, 1e6), expires_at: int(0, 2 ** 42) }],
  // elffuss-link/v2 (SECURITY.md §15.4): the hub speaks v2, and these are the device's v2 mailbox ids (namespace
  // "sub/v2"). Sent only to satellites whose authenticated app_ver is >= 1.1.0, so older ones never see the word.
  proto: ['H', { max: int(2, 2), rv_ids: arr(200, b64(16)), from_day: int(0, 1e6), expires_at: int(0, 2 ** 42) }],
  caps: ['H', { caps: CAPS }],
  ping: ['B', { n: int(0, 0xffffffff) }],
  pong: ['B', { n: int(0, 0xffffffff) }],
  superseded: ['H', {}],
  'superseded.ack': ['S', {}],
  'dev.revoked': ['H', {}],
  'dev.suspended': ['H', { reason: str(64) }],
  // §21.2: a move to another profile needs the holder's yes on the device itself.
  'profile.offer': ['H', { offer: b64(16), profile: obj({ name: str(32), kind: KIND }) }],
  'profile.answer': ['S', { offer: b64(16), ok: (v) => typeof v === 'boolean' }],
  // The device's profile or its kids rules changed: ask policy.get again.
  'policy.changed': ['H', {}],
  bye: ['B', { code: str(32) }],
  // Nodes (spec 001 FR-023–FR-029, contracts/node.md): another computer of the owner lends its engine to the Central.
  // Only between a Central and a node (NODE_WORDS below); a device never sends or hears these, nor a node a device's.
  'node.approved': ['H', { device_id: ID, hub_name: str(40), rv_ids: arr(200, b64(16)), from_day: int(0, 1e6), expires_at: int(0, 2 ** 42) }],
  'node.state': ['S', {
    free: (v) => typeof v === 'boolean', pressure: oneOf('nominal', 'fair', 'serious', 'critical', 'unknown'), gpu: oneOf('webgpu', 'cpu'),
    engine: b64(32), // sha256 of the engine pin: a node with another engine is not used (FR-028)
    llm: arr(16, obj({ key: str(64, /^[a-z0-9._-]+$/i), ctx: int(0, 1 << 22), maxOut: int(0, 1 << 16) })),
    media: arr(16, obj({ task: str(32, /^[a-z][a-z0-9-]*$/) })),
  }],
  'node.pause': ['H', { minutes: int(1, 1440) }],
  'node.resume': ['H', {}],
  // The Central's own computer (spec local-profiles, contracts/who.md): Elffuss in the Central's browser, linked through
  // the local channel, with no profile of its own. Only between a Central and a local device (LOCAL_WORDS below), and
  // only to frames at least LOCAL_FROM. A seat is given only through the local channel; these words carry no password.
  'local.approved': ['H', { device_id: ID, hub_name: str(40), rv_ids: arr(200, b64(16)), from_day: int(0, 1e6), expires_at: int(0, 2 ** 42) }],
  'who.in': ['H', {
    profile: obj({ id: b64(16), kind: KIND, name: str(32), avatar: (v) => v === null || (typeof v === 'string' && v.length <= 32) }),
    token: b64(32), auto: opt((v) => v === true),
    // the owner's seat only: who is on this Central, for the owner's decision on earlier things (FR-082)
    people: opt(arr(32, obj({ id: b64(16), kind: KIND, name: str(32) }))),
  }],
  'who.out': ['H', { why: oneOf('left', 'idle', 'gone', 'changed', 'taken') }],
  'who.here': ['S', {}],
  'who.leave': ['S', {}],
  // spec local-profiles FR-130–FR-137: entering the Central's computer with one's phone (frames at PHONE_FROM)
  'seat.ask': ['H', { ask: b64(16), computer: str(32), exp: int(0, 2 ** 42) }],
  'seat.answer': ['S', { ask: b64(16), code: (v) => v === null || (typeof v === 'string' && /^\d{2}$/.test(v)) }],
  'seat.done': ['H', { ask: b64(16) }],
};

const CID = int(1, 0xffffffff);
const DAY = str(10, /^\d{4}-\d{2}-\d{2}$/);
const MS = int(0, 2 ** 40);

// ---------------------------------------------------------------------------------------------------------------
// A node added through the owner's phone (spec 001 FR-055, contracts/node.md §Through a linked device). Device words
// only (ROLE_WORDS.device, so ROLE_HEARS.device): never a node's, never a local seat's, whose rows are written out. The
// Central announces node.introduce in caps.scopes only to an owner device marked «Es mío» at least NODE_INTRO_FROM, and
// answers only what it was asked, so a frame that never asks never hears a word it does not know.
// auth.ask / auth.ch / person.err are the welcome thread's (its contracts/wire.md §Words), here only for op
// 'node.approve' (class owner-phone); `h` = SHA-256(nfp), the 32 bytes the challenge binds (core/assertion.js).
// ---------------------------------------------------------------------------------------------------------------

/**
 * Device words a frame sends only once the Central announced their scope in `caps.scopes` (the frame's side of the
 * gate): a Central that does not know the words never announces the scope, so they never reach it (SC-007).
 */
export const SCOPED_WORDS = Object.freeze({
  'node.introduce': Object.freeze(['auth.ask', 'node.introduce']),
  // the owner's phone manages who is in the Central (contracts/invite.md «Words»)
  'invite.create': Object.freeze(['auth.ask', 'invite.create', 'invite.cancel', 'invite.refuse', 'invite.allow', 'invite.connect', 'home.link', 'house.get', 'house.suspend']),
  // the messages of its person wait at the Central, and go from it to other people's Centrals (002 contracts/central-home.md)
  'people.home': Object.freeze(['people.home', 'people.own', 'people.ask', 'people.out', 'people.fwd', 'people.met']),
});
/**
 * Device words a frame sends only in answer to a word the Central sent it in the same session (the frame's side of the
 * gate: sat.js answers only an ask it holds, and forgets them when the session ends): a Central that does not know the
 * answer never sends the question, so the answer never reaches it (SC-007). Answer → the Central's word it answers.
 */
export const REPLY_WORDS = Object.freeze({ 'seat.answer': 'seat.ask', 'invite.code': 'invite.ready', 'invite.meet': 'invite.ready' });
/** What `node.introduced` may say when it fails (closed). */
export const INTRO_CODES = Object.freeze(['expired', 'busy', 'denied', 'uv-required', 'unreachable', 'mismatch']);
/** A passkey assertion as wire.md's `Auth` (bytes base64url): cid 16, cdj ≤ 2048, ad ≤ 512, sig ≤ 512; a credential id ≤ 1023 (L3). */
const AUTH = obj({ cid: b64(16), id: b64(1023), cdj: b64(2048), ad: b64(512), sig: b64(512) });
const PHONE_OP = oneOf('node.approve', 'invite.create', 'invite.allow', 'invite.connect', 'home.link');
const INTRO_RPC = {
  'auth.ask': ['S', { op: PHONE_OP, h: b64(32) }],
  // `cred` (invite.* only): the id of the owner's passkey, so the phone asks for that one and no other
  'auth.ch': ['H', { op: PHONE_OP, cid: b64(16), ch: b64(32), cred: opt(b64(1023)) }],
  'person.err': ['H', { cid: opt(b64(16)), code: oneOf('uv-required', 'stale', 'vault-invalid', 'not-found', 'busy') }],
  'node.introduce': ['S', { rid: CID, qr: str(256), name: str(40), auth: AUTH }],
  // {rid, ok: true, name} or {rid, ok: false, code}: one or the other, never both
  'node.introduced': ['H', { rid: CID, ok: (v) => typeof v === 'boolean', name: opt(str(40)), code: opt(oneOf(...INTRO_CODES)) },
    (m) => (m.ok ? Object.hasOwn(m, 'name') && !Object.hasOwn(m, 'code') : Object.hasOwn(m, 'code') && !Object.hasOwn(m, 'name'))],
};

// ---------------------------------------------------------------------------------------------------------------
// Invitations and the household from the owner's phone (spec 001 FR-067 to FR-072, contracts/invite.md). Device words
// behind the scope 'invite.create', which the Central announces only to an owner's device marked «Es mío» at least
// INVITE_FROM. Every request carries a `cid` and gets one answer; invite.ask and invite.ended come unasked, and only to
// the device that made that invitation.
// ---------------------------------------------------------------------------------------------------------------

/** Why an invitation (or a change to the household) was refused, closed. */
export const INVITE_CODES = Object.freeze(['denied', 'uv-required', 'busy', 'limit', 'unknown-profile', 'name-taken', 'has-device', 'offline', 'gone', 'homes-full', 'storage']);
/** How an invitation ended, closed. `reuse` comes after `allowed`. */
export const INVITE_ENDS = Object.freeze(['allowed', 'wrong-code', 'crowd', 'reuse', 'refused', 'allow-timeout', 'device-cancelled', 'cancelled', 'expired', 'reloaded', 'no-person', 'met']);
const NAME = str(32, /\S/);
/** Who an invitation is for: one of four closed shapes. Someone new is created with it; a child, with the parents' code. */
const TARGET = (v) => [
  obj({ kind: oneOf('self') }),
  obj({ kind: oneOf('person'), profile: b64(16) }),
  obj({ kind: oneOf('new'), as: oneOf('adult'), name: NAME }),
  obj({ kind: oneOf('new'), as: oneOf('child'), name: NAME, age: oneOf('3-5', '6-8', '9-12'), exit: str(6, /^\d{6}$/) }),
].some((f) => f(v));
const IID = b64(16);
const yesOr = (yes) => (m) => (m.ok ? yes.every((k) => Object.hasOwn(m, k)) && !Object.hasOwn(m, 'code') : Object.hasOwn(m, 'code') && !yes.some((k) => Object.hasOwn(m, k)));
const INVITE_RPC = {
  'invite.create': ['S', { cid: CID, for: TARGET, auth: AUTH }],
  // {ok: true, invite} or {ok: false, code}. The link and the 6 digits travel only inside this session.
  'invite.created': ['H', {
    cid: CID, ok: (v) => typeof v === 'boolean', code: opt(oneOf(...INVITE_CODES)),
    invite: opt(obj({ iid: IID, link: str(256), digits: str(6, /^\d{6}$/), exp: int(0, 2 ** 42), words: str(200), name: str(32), kind: KIND })),
  }, yesOr(['invite'])],
  'invite.cancel': ['S', { cid: CID, iid: IID }],
  'invite.refuse': ['S', { cid: CID, iid: IID }],
  'invite.allow': ['S', { cid: CID, iid: IID, auth: AUTH }],
  // «Conectar» this Central with the one of whoever is waiting (`central` and `hid` in invite.ask): nobody enters
  'invite.connect': ['S', { cid: CID, iid: IID, auth: AUTH }],
  // the same yes from the other side, over its own session: this Central, with the one that invited its owner
  'home.link': ['S', { cid: CID, home: HOME, central: str(40, /\S/), auth: AUTH }],
  'house.get': ['S', { cid: CID }],
  'house.suspend': ['S', { cid: CID, device: ID }],
  'house.done': ['H', { cid: CID, ok: (v) => typeof v === 'boolean', code: opt(oneOf(...INVITE_CODES)) }, yesOr([])],
  // who is in the Central, with their devices, and the invitations open now: names and days, never use
  'house.cur': ['H', {
    cid: CID,
    people: arr(64, obj({
      id: b64(16), kind: KIND, name: str(32),
      devices: arr(32, obj({ id: ID, name: str(40), platform: str(40), seen: int(0, 2 ** 42), suspended: (v) => typeof v === 'boolean', fresh: (v) => typeof v === 'boolean' })),
    })),
    invites: arr(8, obj({ iid: IID, profile: b64(16), name: str(32), kind: KIND, exp: int(0, 2 ** 42), state: oneOf('open', 'joining', 'ask'), mine: (v) => typeof v === 'boolean' })),
  }],
  // someone typed the right code and said yes: this device's fingerprint (the phone writes its 5 words from it)
  // `central` and `hid`: they have a Central of their own and ask to connect the two; the answer is then invite.connect,
  // never invite.allow
  'invite.ask': ['H', { iid: IID, dfp: b64(16), v: int(1, 2), device: str(40), platform: str(40), name: str(32), kind: KIND, exp: int(0, 2 ** 42), central: opt(str(40)), hid: opt(b64(32)) }, (m) => Object.hasOwn(m, 'central') === Object.hasOwn(m, 'hid')],
  'invite.ended': ['H', { iid: IID, how: oneOf(...INVITE_ENDS), name: str(32), kind: KIND, device: opt(str(40)) }],
};

// ---------------------------------------------------------------------------------------------------------------
// The people's mailbox at their Central (002 contracts/central-home.md). Device words behind the scope 'people.home',
// which the Central announces to a device of the owner or of an adult at least PEOPLE_FROM. `b` is one frame of the
// mailbox wire (people/home/wire.js): the Central checks it there, and never opens the envelope inside.
// ---------------------------------------------------------------------------------------------------------------

/** Why a request of the mailbox was not done, closed. A mailbox's own NO is not here: it travels inside `b`. */
export const PEOPLE_CODES = Object.freeze(['denied', 'limit', 'offline', 'full']);
const FRAME_MAX = 140 * 1024; // the largest envelope in a drop or in an event
const PEOPLE_CODE = opt(oneOf(...PEOPLE_CODES));
const PEOPLE_RPC = {
  'people.home': ['S', { cid: CID }],
  'people.at': ['H', { cid: CID, ok: (v) => typeof v === 'boolean', code: PEOPLE_CODE, home: opt(HOME) }, yesOr(['home'])],
  'people.own': ['S', { cid: CID, b: b64(16 * 1024) }],
  'people.ask': ['S', { cid: CID, to: HOME, b: b64(64) }],
  'people.re': ['H', { cid: CID, ok: (v) => typeof v === 'boolean', code: PEOPLE_CODE, b: opt(b64(340 * 1024)) }, yesOr(['b'])],
  // `mb`: the same inbox is also at mb.elffuss.com, for when that Central is off
  'people.out': ['S', { cid: CID, to: HOME, mb: opt((v) => v === true), b: b64(FRAME_MAX) }],
  'people.fwd': ['S', { cid: CID, inbox: b64(16), cap: b64(16) }],
  'people.kept': ['H', { cid: CID, ok: (v) => typeof v === 'boolean', code: PEOPLE_CODE }, yesOr([])],
  'people.ev': ['H', { b: b64(FRAME_MAX) }],
  'people.lost': ['H', { id: b64(16), how: oneOf('refused', 'expired') }],
  // `hid`: their Central, which this one is now connected with
  'people.meet': ['H', { id: b64(16), link: str(512), name: str(32), central: str(40), hid: b64(32) }],
  'people.met': ['S', { id: b64(16) }],
};

export const RPC = {
  'llm.start': ['S', {
    cid: CID, model: str(64, /^[a-z0-9._-]+$/i), system: str(256 * 1024), history: arr(512, MSG),
    sampling: obj({ reason: (v) => v === null || typeof v === 'boolean', temperature: opt((v) => typeof v === 'number' && v >= 0 && v <= 2) }),
    maxTokens: int(1, 1 << 16), reserveTokens: opt(int(0, 1 << 20)), ifFull: opt(oneOf('trim', 'error')),
    // F5: the kids tool a request is for (§27.2 step 1). Any short token: unknown ones are refused as `policy` on the Central.
    tool: opt(str(32, /^[a-z_]+$/)),
  }],
  'llm.ack': ['H', { cid: CID, job: JOB }],
  'llm.prefill': ['H', { job: JOB, phase: oneOf(0, 25, 50, 75, 100) }],
  'llm.tok': ['H', { job: JOB, seq: int(0, 0xffffffff), text: str(64 * 1024) }],
  'llm.end': ['H', { job: JOB, answer: str(1 << 20), tokens: obj({ in: int(0, 1 << 24), out: int(0, 1 << 24) }), filtered: opt((v) => v === true) }],
  'llm.err': ['H', {
    cid: opt(CID), job: opt(JOB),
    code: oneOf('busy', 'quota', 'model-missing', 'too-long', 'aborted', 'hub-gone', 'internal', 'suspended', 'scope', 'context-full', 'policy', 'schedule', 'daily-limit', 'filtered'),
    message: str(300), promptTokens: opt(int(0, 1 << 24)), contextTokens: opt(int(0, 1 << 24)), answerTokens: opt(int(0, 1 << 24)),
    resume: opt(str(5, /^\d\d:\d\d$/)),
  }],
  'llm.abort': ['S', { job: JOB }],
  // F5 kids (§9.4): child devices only; others get kids.err{not-found}.
  'policy.get': ['S', { cid: CID }],
  'policy.cur': ['H', {
    cid: CID, policy: str(16 * 1024), sig: b64(64), pub: b64(65),
    // What the kids screens show (not rules, so not in the signed text): the child's name and animal, and how the
    // app names the parents. Inside the authenticated session, like everything here.
    child: obj({ name: str(32), avatar: (v) => v === null || ANIMAL(v), age_band: oneOf('3-5', '6-8', '9-12') }),
    family: arr(4, obj({ label: str(16), avatar: ANIMAL })),
  }],
  'kids.usage': ['S', { cid: CID, days: arr(31, obj({ day: DAY, offline_ms: int(0, 86_400_000) })), exit_fails: int(0, 10_000) }],
  'kids.usage.ok': ['H', { cid: CID, today: DAY, limit_ms: MS, used_ms: MS, carry_next_ms: MS, exit_reset: (v) => typeof v === 'boolean' }],
  'kids.err': ['H', { cid: CID, code: oneOf('not-found', 'protocol'), message: str(300) }],
  // Pictures made by the Central (§10.4 subset), PNG out. `quick` (2026-12-05): the picture that goes with an answer, in
  // one step and 512 px. 'image-to-image' (a child's photo made into a story picture): `style` from a closed list (the
  // Central writes the prompt, never the child), the photo described by `input` and sent right after in `task.in`
  // parts; the Central checks its size and sha256 before it decodes anything.
  'task.run': ['S', {
    cid: CID, task: oneOf('text-to-image', ...PHOTO_TASKS), prompt: str(1000), tool: opt(str(32, /^[a-z_]+$/)), seed: opt(int(0, 0xffffffff)),
    quick: opt((v) => v === true), style: opt(oneOf(...PHOTO_STYLES)), move: opt(oneOf(...VIDEO_MOVES)),
    input: opt(obj({ mime: oneOf('image/jpeg', 'image/png'), size: int(1, MAX_PHOTO), sha256: b64(32), width: int(1, 1024), height: int(1, 1024) })),
  }],
  'task.in': ['S', { cid: CID, seq: int(0, 15), data: b64(192 * 1024) }],
  'task.ack': ['H', { cid: CID, tid: JOB }],
  'task.progress': ['H', { tid: JOB, step: int(0, 1000), steps: int(1, 1000) }],
  'task.part': ['H', { tid: JOB, seq: int(0, 1024), data: b64(256 * 1024) }],
  'task.end': ['H', { tid: JOB, mime: oneOf(...RESULT_MIMES), size: int(1, MAX_RESULT), sha256: b64(32), width: int(1, 2048), height: int(1, 2048) }],
  'task.err': ['H', {
    cid: opt(CID), tid: opt(JOB),
    code: oneOf('busy', 'quota', 'scope', 'policy', 'schedule', 'daily-limit', 'filtered', 'unavailable', 'aborted', 'hub-gone', 'internal', 'suspended'),
    message: str(300), resume: opt(str(5, /^\d\d:\d\d$/)),
  }],
  'task.cancel': ['S', { tid: JOB }],
  // Work the Central sends a node (contracts/node.md): the request and nothing else, no device id, profile, name or
  // time. v1 lends text and pictures (PNG); no video, no `move`, no `style` (the Central writes the prompt).
  'work.llm': ['H', {
    wid: JOB, model: str(64, /^[a-z0-9._-]+$/i), system: str(256 * 1024), history: arr(512, MSG), maxTokens: int(1, 1 << 16),
    ifFull: oneOf('trim', 'error'), reason: (v) => v === null || typeof v === 'boolean',
  }],
  'work.task': ['H', {
    wid: JOB, task: oneOf(...NODE_TASKS), prompt: str(1000), seed: opt(int(0, 0xffffffff)), quick: opt((v) => v === true),
    strength: opt((v) => typeof v === 'number' && v > 0 && v <= 1),
    input: opt(obj({ mime: oneOf('image/jpeg', 'image/png'), size: int(1, MAX_PHOTO), sha256: b64(32), width: int(1, 1024), height: int(1, 1024) })),
  }],
  'work.in': ['H', { wid: JOB, seq: int(0, 15), data: b64(192 * 1024) }],
  'work.abort': ['H', { wid: JOB }],
  'work.ack': ['S', { wid: JOB }],
  'work.prefill': ['S', { wid: JOB, phase: oneOf(0, 25, 50, 75, 100) }],
  'work.tok': ['S', { wid: JOB, seq: int(0, 0xffffffff), text: str(64 * 1024) }],
  'work.progress': ['S', { wid: JOB, step: int(0, 1000), steps: int(1, 1000) }],
  'work.part': ['S', { wid: JOB, seq: int(0, 1024), data: b64(256 * 1024) }],
  // no answer text: the Central builds it from the work.tok it relayed (FR-040)
  'work.done': ['S', { wid: JOB, tokens: obj({ in: int(0, 1 << 24), out: int(0, 1 << 24) }) }],
  'work.made': ['S', { wid: JOB, mime: oneOf('image/png'), size: int(1, MAX_PICTURE), sha256: b64(32), width: int(1, 2048), height: int(1, 2048) }],
  'work.err': ['S', {
    wid: JOB, code: oneOf('busy', 'model-missing', 'context-full', 'unavailable', 'aborted', 'internal'),
    promptTokens: opt(int(0, 1 << 24)), contextTokens: opt(int(0, 1 << 24)), answerTokens: opt(int(0, 1 << 24)),
  }],
  // A ticket names this session to the local page, which hands it back over the local channel to sit someone here.
  'who.ticket': ['S', { cid: CID }],
  'who.ticketed': ['H', { cid: CID, ticket: b64(16), exp: int(0, 2 ** 42) }],
  ...INTRO_RPC, // a node through the owner's phone (above)
  ...INVITE_RPC, // invitations and the household from the owner's phone (above)
  ...PEOPLE_RPC, // the people's mailbox at their Central (above)
};

// ---------------------------------------------------------------------------------------------------------------
// Background skills (spec 001 contracts/skills.md §Messages): what the Central ('H') and a skill ('S') say to each
// other over the skill host's MessageChannel. The same closed check as the protocol; anything else ends the skill and
// counts as skill.denied (proto/skill.js).
// ---------------------------------------------------------------------------------------------------------------

/** The closed list of v1 permissions; `read:<source>` for a source a feature registers. */
export const SKILL_PERMISSION = /^(?:compute\.text|compute\.picture|store\.own|wake|notify:self|read:[a-z][a-z0-9-]{0,26})$/;
export const SKILL_ID = /^[a-z][a-z0-9-]{1,31}$/;
const SEMVER = /^(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})$/;
const KIB = 1024;
const orNull = (f) => (v) => v === null || f(v);
const RID = int(1, 0x7fffffff);
const HHMM = str(5, /^(?:[01]\d|2[0-3]):[0-5]\d$/);
const SOURCE = str(32, /^[a-z][a-z0-9-]{0,26}$/);
const CITE = obj({ source: SOURCE, id: str(128) });
export const SKILL_CODES = Object.freeze(['denied', 'busy', 'budget', 'not-found', 'internal']);

export const SKILL = {
  start: ['H', {
    grants: arr(16, str(64, SKILL_PERMISSION)), checkpoint: orNull(jsonish(64 * KIB)), now: int(0, 2 ** 53 - 1),
    text: opt(str(12_000)), // the instruction runner's SKILL.md text, and only for it
    profile: opt(b64(16)), // a per-profile instance's own profile: the one its read and notify must name
    prefs: opt(obj({
      interests: str(2000), max_day: int(1, 10), quiet: orNull(obj({ from: HHMM, to: HHMM })),
      feedback: arr(20, obj({ title: str(80), verdict: oneOf('more', 'less') })),
    })),
  }],
  stop: ['H', { reason: oneOf('remote', 'load', 'budget', 'owner', 'watchdog') }],
  reply: ['H', { rid: RID, ok: (v) => typeof v === 'boolean', data: opt(jsonish(1024 * KIB)), code: opt(oneOf(...SKILL_CODES)) }],
  tok: ['H', { rid: RID, text: str(64 * KIB) }],
  ready: ['S', { id: str(32, SKILL_ID), version: str(20, SEMVER) }],
  checkpoint: ['S', { state: jsonish(64 * KIB) }],
  compute: ['S', { rid: RID, kind: oneOf('text'), model: orNull(str(64, /^[a-z0-9._-]+$/i)), system: str(64 * KIB), history: arr(64, MSG), maxTokens: int(1, 4096) }],
  picture: ['S', { rid: RID, prompt: str(1000) }],
  read: ['S', { rid: RID, source: SOURCE, profile: b64(16), after: orNull(str(128)), max: int(1, 200) }],
  // `cites` may be empty only from an instance that reads nothing (no `read:` grant): the Central checks it
  // (pages/central/notices.js); a notice that cites must cite what `read` gave this profile
  notify: ['S', { rid: RID, profile: b64(16), title: str(80), body: str(280), cites: arr(8, CITE) }],
  'store.get': ['S', { rid: RID, key: str(128) }],
  'store.put': ['S', { rid: RID, key: str(128), value: jsonish(256 * KIB) }],
  'store.del': ['S', { rid: RID, key: str(128) }],
  wake: ['S', { rid: RID, at: int(0, 2 ** 53 - 1) }],
  done: ['S', {}],
};

/** A skill's manifest.json (contracts/skills.md §Install), or null. */
export function skillManifest(m) {
  const ok = check({
    id: str(32, SKILL_ID), name: str(40), version: str(20, SEMVER), description: str(200),
    instance: opt(oneOf('shared', 'per-profile')),
    permissions: arr(16, str(64, SKILL_PERMISSION)),
    sources: arr(8, obj({ source: SOURCE, contract: str(20, SEMVER) })),
    budget: obj({ engine_s_hour: int(0, 1800), engine_s_day: int(0, 14_400), storage_bytes: int(0, 64 * KIB * KIB), step_ms: int(100, 600_000) }),
  }, m);
  if (!ok) return null;
  // a skill that notifies runs one instance per profile (contracts/skills.md «One instance per profile»)
  if (m.permissions.includes('notify:self') && m.instance !== 'per-profile') return null;
  if (new Set(m.permissions).size !== m.permissions.length) return null;
  return m;
}

/**
 * Validate a decoded message `m` received from `from` ('S' satellite or skill, 'H' hub)
 * on channel `ch` ('ctl' | 'rpc' | 'skill'). Returns m or throws LinkError('protocol').
 */
export function validate(ch, from, m) {
  const table = ch === 'ctl' ? CTL : ch === 'rpc' ? RPC : ch === 'skill' ? SKILL : null;
  if (!table || !m || typeof m !== 'object' || typeof m.t !== 'string' || !Object.hasOwn(table, m.t)) throw new LinkError('protocol', `unknown message on ${ch}`);
  const [dir, shape, whole] = table[m.t];
  if (dir !== 'B' && dir !== from) throw new LinkError('protocol', `${m.t} in the wrong direction`);
  if (!check({ t: any, ...shape }, m)) throw new LinkError('protocol', `bad ${m.t}`);
  if (whole && !whole(m)) throw new LinkError('protocol', `bad ${m.t}`); // a rule across fields (one of two shapes)
  return m;
}

export { jsonish };

// ---------------------------------------------------------------------------------------------------------------
// Roles (infra thread, spec 001 FR-039, research R16; red team H6). The direction says who may send a word, not WHICH
// satellite: a phone could send a node's words and a node a phone's. Each satellite role lists the words it may send
// (ROLE_WORDS) and the words the hub may send it (ROLE_HEARS); a word outside its row is a protocol violation, like an
// unknown word. The hub checks both ways on each session, and a satellite that knows its role checks what it hears.
// ---------------------------------------------------------------------------------------------------------------

const rows = (o) => Object.freeze(Object.fromEntries(Object.entries(o).map(([ch, ws]) => [ch, Object.freeze([...ws])])));

/** The words only a Central and a node use (contracts/node.md). */
export const NODE_WORDS = rows({
  ctl: ['node.approved', 'node.state', 'node.pause', 'node.resume'],
  rpc: ['work.llm', 'work.task', 'work.in', 'work.abort', 'work.ack', 'work.prefill', 'work.tok', 'work.progress', 'work.part', 'work.done', 'work.made', 'work.err'],
});

export const ROLE_WORDS = Object.freeze({
  device: rows({
    // seat.answer: a person's own device answers an ask to enter the Central's computer (spec local-profiles FR-133)
    ctl: ['hello', 'pair.ok', 'pair.decline', 'ratchet.ack', 'superseded.ack', 'profile.answer', 'seat.answer', 'invite.code', 'invite.meet', 'ping', 'pong', 'bye'],
    rpc: [
      'llm.start', 'llm.abort', 'policy.get', 'kids.usage', 'task.run', 'task.in', 'task.cancel', 'auth.ask', 'node.introduce',
      'invite.create', 'invite.cancel', 'invite.refuse', 'invite.allow', 'invite.connect', 'home.link', 'house.get', 'house.suspend',
      'people.home', 'people.own', 'people.ask', 'people.out', 'people.fwd', 'people.met',
    ],
  }),
  // A local device (spec local-profiles FR-027), written out word by word and never derived from the device's row, so a
  // word added to a device later (a passkey, a vault, an administration word) is never a local device's by accident.
  // No profile.answer: it has no profile to accept.
  local: rows({
    ctl: ['hello', 'pair.ok', 'pair.decline', 'ratchet.ack', 'superseded.ack', 'ping', 'pong', 'bye', 'who.here', 'who.leave'],
    rpc: ['llm.start', 'llm.abort', 'policy.get', 'kids.usage', 'task.run', 'task.in', 'task.cancel', 'who.ticket'],
  }),
  // a node pairs and keeps its session like a device, then only states and answers work
  node: rows({
    ctl: ['hello', 'pair.ok', 'pair.decline', 'ratchet.ack', 'superseded.ack', 'ping', 'pong', 'bye', 'node.state'],
    rpc: ['work.ack', 'work.prefill', 'work.tok', 'work.progress', 'work.part', 'work.done', 'work.made', 'work.err'],
  }),
});

/** The words only a Central and a local device use (spec local-profiles, contracts/who.md). */
export const LOCAL_WORDS = rows({
  ctl: ['local.approved', 'who.in', 'who.out', 'who.here', 'who.leave'],
  rpc: ['who.ticket', 'who.ticketed'],
});

const hubWords = (table) => Object.entries(table).filter(([, [dir]]) => dir === 'H' || dir === 'B').map(([t]) => t);
const notOthers = (ch) => (t) => !NODE_WORDS[ch].includes(t) && !LOCAL_WORDS[ch].includes(t);

export const ROLE_HEARS = Object.freeze({
  // every hub word of before the nodes
  device: rows({
    ctl: hubWords(CTL).filter(notOthers('ctl')),
    rpc: hubWords(RPC).filter(notOthers('rpc')),
  }),
  // written out too (no profile.offer: a local device belongs to no profile)
  local: rows({
    ctl: ['hello.hub', 'local.approved', 'pair.denied', 'ratchet.commit', 'rv.ids', 'proto', 'caps', 'ping', 'pong', 'superseded', 'dev.revoked', 'dev.suspended', 'policy.changed', 'bye', 'who.in', 'who.out'],
    rpc: [
      'llm.ack', 'llm.prefill', 'llm.tok', 'llm.end', 'llm.err', 'policy.cur', 'kids.usage.ok', 'kids.err',
      'task.ack', 'task.progress', 'task.part', 'task.end', 'task.err', 'who.ticketed',
    ],
  }),
  // no caps, profile, policy, suspension or answers to a device: approval, the mailbox ids, the ratchet, pause, work
  node: rows({
    ctl: ['hello.hub', 'node.approved', 'pair.denied', 'ratchet.commit', 'rv.ids', 'proto', 'ping', 'pong', 'superseded', 'dev.revoked', 'bye', 'node.pause', 'node.resume'],
    rpc: ['work.llm', 'work.task', 'work.in', 'work.abort'],
  }),
});

/**
 * Throws LinkError('protocol') when a satellite of `role` may not send `m` on `ch` (`from` 'S', the default) or may
 * not be sent it by the hub (`from` 'H'). Call after validate().
 */
export function checkRole(ch, role, m, from = 'S') {
  const table = from === 'S' ? ROLE_WORDS : from === 'H' ? ROLE_HEARS : null;
  const row = table && Object.hasOwn(table, role) ? table[role] : null;
  const words = row && Object.hasOwn(row, ch) ? row[ch] : null;
  if (!words || !words.includes(m.t)) throw new LinkError('protocol', `${m.t} is not a word ${from === 'H' ? 'for' : 'of'} a ${role}`);
  return m;
}
