// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Computer passwords (spec local-profiles FR-040–FR-047): a profile's password for the Central's own computer, where
// several people share one browser and the Central asks «¿Quién eres?».
//
// The verifier is PBKDF2-SHA256 over the NFC-normalised password, kept in the profile record as `login` (the shape is
// the welcome spec's contracts/profile-record.md). `login: null` is «not decided»; `{kdf: 'none'}` is a child whose
// parents chose «sin contraseña»; the password itself is never kept or logged.
//
// The limits are counted per (profile, local device), so nothing here ever locks a person on their own phone:
//   - the kids exit code's steps: 3 free tries, then 1, 5, 15 and 60 minutes, then only the Central;
//   - per device, across profiles: at most 6 tries a minute whatever the outcome; 10 failures within 10 minutes make
//     the device wait 1 minute, doubling up to 60, and a device that trips that twice in a day is to be suspended.
// A try is counted, and the next step set and stored, BEFORE the password is checked, and undone only on success; so
// a burst of tries cannot pass the lock while the first check runs, and killing the Central mid-check gains nothing.
// Waits count down on the monotonic clock while the Central runs (persisted on every change), like core/kids-exit.js.

import { LinkError, b64url, b64urlDecode, equalCT } from './bytes.js';
import { getSubtle, randomBytes } from './primitives.js';
import { FREE_TRIES, LOCK_STEPS_MS } from './kids-exit.js';

export const LOGIN_ITER = 600_000;
export const LOGIN_ITER_MAX = 2_000_000;
const SALT_LEN = 16;
const HASH_LEN = 32;
const MAX_CHARS = 128;

export const DEVICE_TRIES_PER_MIN = 6;
export const DEVICE_FAILS_WINDOW_MS = 10 * 60_000;
export const DEVICE_FAILS_MAX = 10;
export const DEVICE_WAIT_MIN_MS = 60_000;
export const DEVICE_WAIT_MAX_MS = 60 * 60_000;
export const DEVICE_TRIPS_TO_SUSPEND = 2;

const bad = (why) => new LinkError('profile-invalid', `login: ${why}`);
const nfc = (s) => (typeof s === 'string' ? s.normalize('NFC') : '');

/**
 * Whether `password` may be set for a profile of `kind` (FR-041). Owner and adult: 8 to 128 characters with at least one
 * letter (a number-only password typed every day in front of children is learned). Child: 4 to 128.
 */
export function passwordRule(kind, password) {
  const p = nfc(password);
  const n = [...p].length;
  if (n > MAX_CHARS) return { ok: false, why: 'long' };
  if (kind === 'child') return n >= 4 ? { ok: true } : { ok: false, why: 'short' };
  if (kind !== 'owner' && kind !== 'adult') return { ok: false, why: 'kind' };
  if (n < 8) return { ok: false, why: 'short' };
  if (!/\p{L}/u.test(p)) return { ok: false, why: 'letter' };
  return { ok: true };
}

async function pbkdf2(password, salt, iterations) {
  const k = await getSubtle().importKey('raw', new TextEncoder().encode(nfc(password)), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await getSubtle().deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, k, HASH_LEN * 8));
}

/** A new verifier for `password` on a profile of `kind`. Throws `range` if the rule refuses it. */
export async function makeLogin(kind, password, { now, iterations = LOGIN_ITER, salt = randomBytes(SALT_LEN) } = {}) {
  const r = passwordRule(kind, password);
  if (!r.ok) throw new LinkError('range', `password ${r.why}`);
  if (!Number.isSafeInteger(iterations) || iterations < LOGIN_ITER || iterations > LOGIN_ITER_MAX) throw new LinkError('range', 'PBKDF2 iterations');
  if (!Number.isSafeInteger(now) || now < 0) throw new LinkError('range', 'set_at');
  return { v: 1, kdf: 'PBKDF2-SHA256', iter: iterations, salt: b64url(salt), hash: b64url(await pbkdf2(password, salt, iterations)), set_at: now };
}

/** «Sin contraseña», chosen by a parent: a child only. */
export function noPasswordLogin(now) {
  if (!Number.isSafeInteger(now) || now < 0) throw new LinkError('range', 'set_at');
  return { v: 1, kdf: 'none', set_at: now };
}

/** The `login` field of a profile record of `kind`, as profile-record.md allows it. Throws `profile-invalid`. */
export function validateLogin(kind, login) {
  if (login === null) return login;
  if (!login || typeof login !== 'object' || Array.isArray(login) || login.v !== 1) throw bad('shape');
  if (!Number.isSafeInteger(login.set_at) || login.set_at < 0) throw bad('set_at');
  if (login.kdf === 'none') {
    if (kind !== 'child') throw bad('none is for a child only');
    if (Object.keys(login).length !== 3) throw bad('fields');
    return login;
  }
  if (login.kdf !== 'PBKDF2-SHA256' || Object.keys(login).length !== 6) throw bad('kdf');
  if (!Number.isSafeInteger(login.iter) || login.iter < LOGIN_ITER || login.iter > LOGIN_ITER_MAX) throw bad('iter');
  try {
    b64urlDecode(login.salt, SALT_LEN);
    b64urlDecode(login.hash, HASH_LEN);
  } catch {
    throw bad('encoding');
  }
  return login;
}

/** What the picker shows for a profile (FR-021): 'password', 'none' or 'missing'. */
export function loginNeeds(login) {
  if (!login) return 'missing';
  return login.kdf === 'none' ? 'none' : 'password';
}

/** True only if `password` matches a PBKDF2 `login` (constant-time compare). Never true for `kdf: 'none'` or null. */
export async function checkLogin(password, login) {
  if (!login || login.kdf !== 'PBKDF2-SHA256' || typeof password !== 'string') return false;
  if (!Number.isSafeInteger(login.iter) || login.iter > LOGIN_ITER_MAX) return false;
  const got = await pbkdf2(password, b64urlDecode(login.salt, SALT_LEN), login.iter);
  return equalCT(got, b64urlDecode(login.hash, HASH_LEN));
}

/**
 * One PBKDF2 at a time on the whole Central, at most `max` waiting (FR-022): a burst of entries never becomes a burst of
 * key derivations. `run(fn)` resolves with fn's result, or rejects with LinkError('busy') when the queue is full.
 */
export class KdfQueue {
  constructor(max = 2) {
    this.max = max;
    this.inFlight = 0; // the one running and the ones waiting
    this.tail = Promise.resolve();
  }

  run(fn) {
    if (this.inFlight >= 1 + this.max) return Promise.reject(new LinkError('busy', 'too many password checks at once'));
    this.inFlight += 1;
    const go = this.tail.then(fn).finally(() => (this.inFlight -= 1));
    this.tail = go.catch(() => {});
    return go;
  }
}

const dayOf = (ms) => {
  const t = new Date(ms);
  return `${t.getFullYear()}-${t.getMonth() + 1}-${t.getDate()}`;
};

/**
 * The limits of FR-044 on the Central's state store (`login-locks`). `mono()` is the monotonic clock (performance.now),
 * `now()` the wall clock (only for the day of a device's trips and of a notice).
 */
export class LoginLocks {
  static async open({ state, mono, now, key = 'login-locks' }) {
    const l = new LoginLocks();
    Object.assign(l, { state, mono, now, key });
    const r = (await state.get(key)) ?? {};
    l.pairs = r.pairs ?? {};
    l.devices = r.devices ?? {};
    l.tries = new Map(); // device -> monotonic times of tries in the last minute (memory only)
    l.last = mono();
    return l;
  }

  save() {
    return this.state.put(this.key, { pairs: this.pairs, devices: this.devices });
  }

  /** Count every wait down by the monotonic time since the last call (only while the Central runs). */
  tick() {
    const m = this.mono();
    const e = Math.max(0, m - this.last);
    this.last = m;
    if (!e) return false;
    let changed = false;
    for (const x of [...Object.values(this.pairs), ...Object.values(this.devices)]) {
      if (x.remaining > 0) {
        x.remaining = Math.max(0, x.remaining - e);
        changed = true;
      }
    }
    return changed;
  }

  pair(profileId, deviceId) {
    const k = `${profileId}/${deviceId}`;
    return (this.pairs[k] ??= { fails: 0, remaining: 0, central: false });
  }

  dev(deviceId) {
    return (this.devices[deviceId] ??= { fails: [], wait: 0, remaining: 0, trips: { day: '', n: 0 } });
  }

  /** What the picker shows of a profile on this device: null, or {wait_s} / {central: true}. */
  stateOf(profileId, deviceId) {
    this.tick();
    const p = this.pairs[`${profileId}/${deviceId}`];
    const d = this.devices[deviceId];
    if (p?.central) return { central: true };
    const ms = Math.max(p?.remaining ?? 0, d?.remaining ?? 0);
    return ms > 0 ? { wait_s: Math.ceil(ms / 1000) } : null;
  }

  /**
   * A profile across every device (the Central's Personas line, spec local-profiles FR-111): the worst of them.
   * {locked, central, fails, wait_s}: `fails` the most failed tries in a row on one device, `wait_s` the longest wait
   * still to run (null when only the Central can unlock it).
   */
  profileState(profileId) {
    this.tick();
    let fails = 0;
    let central = false;
    let ms = 0;
    for (const [k, p] of Object.entries(this.pairs)) {
      if (!k.startsWith(`${profileId}/`)) continue;
      fails = Math.max(fails, p.fails);
      central ||= p.central;
      ms = Math.max(ms, p.remaining);
    }
    return { locked: central || ms > 0, central, fails, wait_s: central ? null : Math.ceil(ms / 1000) };
  }

  /**
   * Before checking a password for (profile, device): refused while locked; otherwise the try is counted, the next
   * step set as if it failed, and stored. Resolves {ok: true, undo} or {ok: false, code: 'locked', wait_s?, central?}.
   * Call settle(undo, success) after the check.
   */
  async before(profileId, deviceId) {
    this.tick();
    const m = this.mono();
    const d = this.dev(deviceId);
    const p = this.pair(profileId, deviceId);
    const recent = (this.tries.get(deviceId) ?? []).filter((t) => m - t < 60_000);
    if (p.central) return { ok: false, code: 'locked', central: true };
    if (p.remaining > 0 || d.remaining > 0) return { ok: false, code: 'locked', wait_s: Math.ceil(Math.max(p.remaining, d.remaining) / 1000) };
    if (recent.length >= DEVICE_TRIES_PER_MIN) return { ok: false, code: 'locked', wait_s: Math.ceil((60_000 - (m - recent[0])) / 1000) };
    recent.push(m);
    this.tries.set(deviceId, recent);
    const undo = { profileId, deviceId, pair: { ...p }, at: m };
    p.fails += 1;
    const step = p.fails - FREE_TRIES - 1;
    if (step >= LOCK_STEPS_MS.length) p.central = true;
    else if (step >= 0) p.remaining = LOCK_STEPS_MS[step];
    await this.save(); // on disk before the check
    return { ok: true, undo };
  }

  /**
   * After the check. Success: the pair goes back to before (no failures, no wait). Failure: the stored step stays, the
   * device's failure window grows, and maybe its wait. Resolves {left?, wait_s?, central?, locked: boolean,
   * suspend: boolean} for the caller's answer and notices.
   */
  async settle({ profileId, deviceId, at }, success) {
    this.tick();
    const p = this.pair(profileId, deviceId);
    const d = this.dev(deviceId);
    if (success) {
      Object.assign(p, { fails: 0, remaining: 0, central: false });
      await this.save();
      return { locked: false, suspend: false };
    }
    d.fails = d.fails.filter((t) => at - t < DEVICE_FAILS_WINDOW_MS);
    d.fails.push(at);
    let suspend = false;
    if (d.fails.length >= DEVICE_FAILS_MAX && !(d.remaining > 0)) {
      d.wait = d.wait ? Math.min(DEVICE_WAIT_MAX_MS, d.wait * 2) : DEVICE_WAIT_MIN_MS;
      d.remaining = d.wait;
      d.fails = [];
      const day = dayOf(this.now());
      d.trips = d.trips.day === day ? { day, n: d.trips.n + 1 } : { day, n: 1 };
      suspend = d.trips.n >= DEVICE_TRIPS_TO_SUSPEND;
    }
    await this.save();
    const locked = p.central || p.remaining > 0 || d.remaining > 0;
    return {
      locked, suspend, spray: d.remaining > 0,
      ...(p.central ? { central: true } : locked ? { wait_s: Math.ceil(Math.max(p.remaining, d.remaining) / 1000) } : { left: Math.max(0, FREE_TRIES - p.fails) }),
    };
  }

  /** The check could not run (the Central was busy): the try never happened. */
  async cancel({ profileId, deviceId, pair, at }) {
    Object.assign(this.pair(profileId, deviceId), pair);
    const recent = this.tries.get(deviceId) ?? [];
    const i = recent.lastIndexOf(at);
    if (i >= 0) recent.splice(i, 1);
    await this.save();
  }

  /** A lock notice for this profile today? At most one a day per profile (FR-045); records that it was sent. */
  async noticeDue(profileId) {
    const day = dayOf(this.now());
    this.noticed ??= (await this.state.get(`${this.key}-notified`)) ?? {};
    if (this.noticed[profileId] === day) return false;
    this.noticed[profileId] = day;
    await this.state.put(`${this.key}-notified`, this.noticed);
    return true;
  }

  /** The Central lifts a profile's lock on every device (owner's passkey, or that adult's). */
  async unlockProfile(profileId) {
    for (const k of Object.keys(this.pairs)) if (k.startsWith(`${profileId}/`)) delete this.pairs[k];
    await this.save();
  }

  /** A login changed or was removed: its counts start over (FR-047). */
  clearProfile(profileId) {
    return this.unlockProfile(profileId);
  }

  /** A device was revoked or brought back: its counts go. */
  async clearDevice(deviceId) {
    delete this.devices[deviceId];
    this.tries.delete(deviceId);
    for (const k of Object.keys(this.pairs)) if (k.endsWith(`/${deviceId}`)) delete this.pairs[k];
    await this.save();
  }
}
