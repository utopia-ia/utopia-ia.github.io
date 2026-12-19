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

// sat→hub (S), hub→sat (H), both (B)
export const CTL = {
  hello: ['S', { bind: b64(32), near: NEAR, app_ver: str(32), installed: (v) => typeof v === 'boolean', rtt: opt(int(0, 60_000)) }],
  'hello.hub': ['H', { bind: b64(32) }],
  'pair.ok': ['S', {}],
  'pair.decline': ['S', {}],
  'pair.approved': ['H', { device_id: ID, hub_name: str(40), rv_ids: arr(200, b64(16)), from_day: int(0, 1e6), expires_at: int(0, 2 ** 42), caps: CAPS, scopes: arr(16, str(32)), profile: obj({ id: b64(16), kind: oneOf('owner'), name: str(32) }) }],
  'pair.denied': ['H', { code: str(32) }],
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
};

const CID = int(1, 0xffffffff);
const DAY = str(10, /^\d{4}-\d{2}-\d{2}$/);
const MS = int(0, 2 ** 40);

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
};

/**
 * Validate a decoded message `m` received from `from` ('S' satellite, 'H' hub)
 * on channel `ch` ('ctl' | 'rpc'). Returns m or throws LinkError('protocol').
 */
export function validate(ch, from, m) {
  const table = ch === 'ctl' ? CTL : ch === 'rpc' ? RPC : null;
  if (!table || !m || typeof m !== 'object' || typeof m.t !== 'string' || !Object.hasOwn(table, m.t)) throw new LinkError('protocol', `unknown message on ${ch}`);
  const [dir, shape] = table[m.t];
  if (dir !== 'B' && dir !== from) throw new LinkError('protocol', `${m.t} in the wrong direction`);
  if (!check({ t: any, ...shape }, m)) throw new LinkError('protocol', `bad ${m.t}`);
  return m;
}

export { jsonish };

// ---------------------------------------------------------------------------------------------------------------
// Roles (infra thread, spec 001 FR-039, research R16; red team H6). The direction says who may send a word, not WHICH
// satellite: a phone could send a node's words and a node a phone's. Each satellite role lists the words it may send;
// a word outside its row is a protocol violation, like an unknown word. Today the only role is `device`; nodes (phase C)
// add their row here, and the hub passes the role of each session to its channel.
// ---------------------------------------------------------------------------------------------------------------

export const ROLE_WORDS = Object.freeze({
  device: Object.freeze({
    ctl: Object.freeze(['hello', 'pair.ok', 'pair.decline', 'ratchet.ack', 'superseded.ack', 'profile.answer', 'ping', 'pong', 'bye']),
    rpc: Object.freeze(['llm.start', 'llm.abort', 'policy.get', 'kids.usage', 'task.run', 'task.in', 'task.cancel']),
  }),
});

/** Throws LinkError('protocol') when `role` may not send `m` on `ch`. Call after validate(). */
export function checkRole(ch, role, m) {
  const row = Object.hasOwn(ROLE_WORDS, role) ? ROLE_WORDS[role] : null;
  const words = row && Object.hasOwn(row, ch) ? row[ch] : null;
  if (!words || !words.includes(m.t)) throw new LinkError('protocol', `${m.t} is not a ${role}'s word`);
  return m;
}
