// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Elffuss Kids on this device alone, without a Central (owner, 2026-12-01: «¿no se puede usar sin Central? en los casos
// de los que tengan ordenadores o iPads potentes»). The parent sets the rules here, on the device itself, and a 6-digit
// code keeps them; Elffuss talks and draws with this device's own models. The rules are the Central's, applied the
// Central's way: the same schedule code (link/core/kids-schedule.js, copied by link-sync.mjs), the same activity
// minutes (a request counts the gap since the last one when it is at most 5 minutes, else 1 minute) and the same word
// lists. What differs, and the setup screen says so: the rules live in this browser and only the code guards them.
//
// Nothing here touches «Mis cosas» (kids-store.js): connecting the device to a Central later, or leaving this mode,
// keeps everything the child made (owner, 2026-12-01: «si después se vincula no tiene que perder todo lo que lleve
// hecho»).
//
//   localStorage «elffuss.kids.solo»        { v: 1, child, schedule, tools, code: {salt, hash, iter} }
//   localStorage «elffuss.kids.solo.usage»  { [YYYY-MM-DD]: ms, last: ms-epoch }   the last 14 days
//   localStorage «elffuss.kids.solo.lock»   { fails, until }                        wrong codes in a row

import { dayKey, hhmmToMinutes, isValidTz, scheduleState } from '../link/core/kids-schedule.js';

export const KEY = 'elffuss.kids.solo';
export const USAGE_KEY = 'elffuss.kids.solo.usage';
export const LOCK_KEY = 'elffuss.kids.solo.lock';
export const BANDS = Object.freeze(['3-5', '6-8', '9-12']);
export const ANIMALS = Object.freeze(['zorro', 'gato', 'rana', 'oso', 'conejo', 'buho']);
/** The Central's defaults (core/policy.js DAILY_MINUTES of elffuss-link). */
export const DAILY_MINUTES = Object.freeze({ '3-5': 45, '6-8': 60, '9-12': 90 });
export const NO_LIMIT = 24 * 60;
export const MINUTES = Object.freeze([30, 45, 60, 90, 120, 180, NO_LIMIT]);
export const CODE_DIGITS = 6;
export const MAX_FAILS = 5;
export const LOCK_MS = 60_000;
const ALL_DAYS = Object.freeze([1, 2, 3, 4, 5, 6, 7]);
const ACTIVE_GAP_MS = 5 * 60_000;
const QUANTUM_MS = 60_000;
const KEEP_DAYS = 14;
const ITER = 150_000;
const NAME_MAX = 40;

const ls = (s) => s ?? globalThis.localStorage;
function read(storage, key) {
  try {
    return JSON.parse(ls(storage).getItem(key) || 'null');
  } catch {
    return null;
  }
}
function write(storage, key, value) {
  try {
    if (value == null) ls(storage).removeItem(key);
    else ls(storage).setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

/** This device's time zone (the hours are the device's own clock), else Madrid's. */
export function localTz() {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return isValidTz(tz) ? tz : 'Europe/Madrid';
  } catch {
    return 'Europe/Madrid';
  }
}

/** The rules a new child starts with: the Central's defaults for the age band. */
export function defaults(band = '6-8') {
  return {
    child: { name: '', age_band: band, avatar: 'zorro' },
    schedule: { tz: localTz(), windows: [{ days: [...ALL_DAYS], from: '09:00', to: '20:00' }], daily_minutes: DAILY_MINUTES[band] ?? 60 },
    tools: { hablar: true, preguntar: true, dibujar: true },
  };
}

/** What is wrong with the rules, for the parent ('name', 'band', 'avatar', 'hours', 'order', 'minutes'), or null. */
export function problem(r) {
  const name = String(r?.child?.name ?? '').trim();
  if (!name || name.length > NAME_MAX) return 'name';
  if (!BANDS.includes(r.child.age_band)) return 'band';
  if (!ANIMALS.includes(r.child.avatar)) return 'avatar';
  const s = r.schedule;
  if (!s || !isValidTz(s.tz) || !Array.isArray(s.windows) || !s.windows.length || s.windows.length > 21) return 'hours';
  for (const w of s.windows) {
    const from = hhmmToMinutes(w?.from), to = hhmmToMinutes(w?.to);
    if (from == null || to == null) return 'hours';
    if (from >= to) return 'order';
    if (!Array.isArray(w.days) || !w.days.length || !w.days.every((d) => Number.isInteger(d) && d >= 1 && d <= 7)) return 'hours';
  }
  if (!Number.isInteger(s.daily_minutes) || s.daily_minutes < 1 || s.daily_minutes > NO_LIMIT) return 'minutes';
  return null;
}

export const codeOk = (c) => new RegExp(`^[0-9]{${CODE_DIGITS}}$`).test(String(c ?? ''));

const b64 = (u8) => btoa(String.fromCharCode(...u8));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
async function derive(code, salt, iter) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(String(code)), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter }, key, 256));
}
/** The code as it is kept: a salted PBKDF2 of it, never the digits. */
export async function sealCode(code) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return { salt: b64(salt), hash: b64(await derive(code, salt, ITER)), iter: ITER };
}
export async function codeMatches(code, sealed) {
  if (!sealed?.salt || !sealed?.hash || !codeOk(code)) return false;
  const got = await derive(code, unb64(sealed.salt), sealed.iter || ITER);
  const want = unb64(sealed.hash);
  let diff = got.length ^ want.length;
  for (let i = 0; i < Math.min(got.length, want.length); i++) diff |= got[i] ^ want[i];
  return diff === 0;
}

/** The rules kept on this device, or null (none, or not readable: the door then). */
export function load(storage) {
  const r = read(storage, KEY);
  if (!r || r.v !== 1 || problem(r) || !r.code?.hash) return null;
  return r;
}
/** Keep the rules (with the sealed code). False when this browser cannot keep them. */
export function save(rules, storage) {
  const { child, schedule, tools, code } = rules;
  return write(storage, KEY, { v: 1, child, schedule, tools, code });
}
/** Leave this mode: the rules, the minutes and the wrong codes go; «Mis cosas» stays. */
export function clear(storage) {
  for (const k of [KEY, USAGE_KEY, LOCK_KEY]) write(storage, k, null);
}

// ---------------------------------------------------------------- the minutes of a day

function ledger(storage) {
  const u = read(storage, USAGE_KEY);
  return u && typeof u === 'object' ? u : {};
}
/** Milliseconds counted today (the device's day in the rules' time zone). */
export function usedToday(rules, now = Date.now(), storage) {
  return ledger(storage)[dayKey(now, rules.schedule.tz)] || 0;
}
/** A request was answered: count it the Central's way. */
export function touch(rules, now = Date.now(), storage) {
  const u = ledger(storage);
  const day = dayKey(now, rules.schedule.tz);
  const gap = typeof u.last === 'number' ? now - u.last : Infinity;
  u[day] = (u[day] || 0) + (gap >= 0 && gap <= ACTIVE_GAP_MS ? gap : QUANTUM_MS);
  u.last = now;
  const floor = dayKey(now - KEEP_DAYS * 86_400_000, rules.schedule.tz);
  for (const k of Object.keys(u)) if (k !== 'last' && k < floor) delete u[k];
  write(storage, USAGE_KEY, u);
}
/** Outside the hours or the day's time used up: {code: 'schedule', resume?} or {code: 'daily-limit'}; else null. */
export function gate(rules, now = Date.now(), storage) {
  const s = scheduleState(rules.schedule, now);
  if (!s.open) return { code: 'schedule', ...(s.resume ? { resume: s.resume } : {}) };
  if (rules.schedule.daily_minutes < NO_LIMIT && usedToday(rules, now, storage) >= rules.schedule.daily_minutes * 60_000) return { code: 'daily-limit' };
  return null;
}

// ---------------------------------------------------------------- wrong codes

/** How long the keypad must wait before another try (0: it may try now). */
export function waitMs(now = Date.now(), storage) {
  const l = read(storage, LOCK_KEY);
  return l?.until && l.until > now ? l.until - now : 0;
}
/** A wrong code: after MAX_FAILS in a row, a minute's wait. Returns the wait (0 if none yet). */
export function wrongCode(now = Date.now(), storage) {
  const l = read(storage, LOCK_KEY) || { fails: 0, until: 0 };
  l.fails = (l.until && l.until <= now ? 0 : l.fails) + 1;
  l.until = l.fails >= MAX_FAILS ? now + LOCK_MS : 0;
  if (l.fails >= MAX_FAILS) l.fails = 0;
  write(storage, LOCK_KEY, l);
  return l.until ? l.until - now : 0;
}
export function rightCode(storage) {
  write(storage, LOCK_KEY, null);
}

// ---------------------------------------------------------------- what the kids screens read

/**
 * The kids state for kids.js, in the shape the Link frame sends for a Central's child: `solo` marks it, `trial` a
 * grown-up trying it (no rules, nothing kept).
 */
export function kidsState(rules, { trial = false } = {}) {
  const r = trial ? { ...defaults(), child: { name: '', age_band: '6-8', avatar: 'zorro' } } : rules;
  return {
    on: true, solo: true, trial, state: 'valid',
    child: { name: r.child.name, age_band: r.child.age_band, avatar: r.child.avatar },
    tools: { ...r.tools },
    offline: { local_model: true },
    schedule: trial ? null : r.schedule,
  };
}
