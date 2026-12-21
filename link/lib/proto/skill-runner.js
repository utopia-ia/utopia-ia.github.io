// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// When background skills run on the Central (spec 001 contracts/skills.md §Scheduling). Pure: the page gives the
// scheduler, the instances and a way to start one (pages/central/skills.js); tested in Node (tests/f1/skill-runner.test.js).
//
//   start   only while this page is open, nothing of the owner or of a device is running or queued (P0–P2), and the
//           load has been «Tranquila» or «Con trabajo» for CALM_MS; one skill at a time across all skills, round robin
//           among the instances that are due
//   load    a level the browser cannot tell (no Compute Pressure, or the page hidden: status.js says null) counts as
//           calm, so a Central left alone with its tab hidden still runs them; «Muy ocupada» or «Al límite» stops the
//           running skill and starts the CALM_MS again
//   stop    any P0–P2 work (the scheduler's onWork) stops it with 'remote' at once: its model request is already
//           aborted by the scheduler; the session then waits 1 s for its checkpoint (proto/skill.js)
//   timer   no polling loop: one timeout, for the earliest of the calm threshold, the next instance due and a slow
//           fallback; the scheduler's onIdle looks again as soon as the last job of the owner or a device ends

export const CALM_MS = 120_000;
export const FALLBACK_MS = 60_000;
const CALM = new Set(['nominal', 'fair']);
const HOUR = 3_600_000;
const DAY = 86_400_000;

// ---------------------------------------------------------------------------------------------------------------
// An instance's record (kept by pages/central/skills.js in the Central's state store under 'skills'):
//   { on, last: { reason, at } | null, wakeAt: ms | null, checkpoint, used: { hour, hourMs, day, dayMs },
//     strikes: { day, n } }
// ---------------------------------------------------------------------------------------------------------------

/** A run that ended without asking for a time (`wake`) runs again a day later. */
export const AGAIN_MS = DAY;
/** A skill that threw, whose Worker did not start, or that the Central could not speak to ('internal': a start it
 * cannot send, the same at every try) waits an hour: never a restart at once, which would loop on frames. */
export const CRASH_WAIT_MS = HOUR;
/** skill.denied or skill.killed this many times in a (UTC) day turn it off (contracts/skills.md §Security log). */
export const STRIKES_OFF = 3;
/** A wake time is kept within a minute and a week from now. */
export const WAKE_MIN_MS = 60_000;
export const WAKE_MAX_MS = 7 * DAY;
// Stopped from outside, or struck (bounded: STRIKES_OFF a day turn it off): it resumes as soon as the rules allow.
const STOPPED = new Set(['remote', 'load', 'owner', 'watchdog', 'denied', 'budget']);

const usesEngine = (manifest) => manifest.permissions.some((p) => p === 'compute.text' || p === 'compute.picture');

/** Engine time left now, and when it comes back if none: { ms, refill }. */
export function budgetLeft(rec, manifest, now) {
  const hour = Math.floor(now / HOUR);
  const day = Math.floor(now / DAY);
  const u = rec.used ?? {};
  const h = manifest.budget.engine_s_hour * 1000 - (u.hour === hour ? u.hourMs : 0);
  const d = manifest.budget.engine_s_day * 1000 - (u.day === day ? u.dayMs : 0);
  return { ms: Math.min(h, d), refill: d <= 0 ? (day + 1) * DAY : (hour + 1) * HOUR };
}

/** The record with `ms` of engine time spent now. */
export function spent(rec, ms, now) {
  const hour = Math.floor(now / HOUR);
  const day = Math.floor(now / DAY);
  const u = rec.used ?? {};
  return { ...rec, used: { hour, hourMs: (u.hour === hour ? u.hourMs : 0) + ms, day, dayMs: (u.day === day ? u.dayMs : 0) + ms } };
}

/** The record after a skill.denied or skill.killed now, and whether that turns it off. */
export function struck(rec, now) {
  const day = Math.floor(now / DAY);
  const n = (rec.strikes?.day === day ? rec.strikes.n : 0) + 1;
  return { rec: { ...rec, strikes: { day, n }, ...(n >= STRIKES_OFF ? { on: false } : {}) }, off: n >= STRIKES_OFF };
}

/** When an instance is next due: a time in ms, or null when it is not to be started. */
export function dueAt(rec, manifest, now) {
  if (!rec?.on) return null;
  if (usesEngine(manifest)) {
    const left = budgetLeft(rec, manifest, now);
    if (left.ms <= 0) return left.refill;
  }
  if (rec.wakeAt != null) return rec.wakeAt;
  const last = rec.last;
  if (!last) return now; // never run since it was turned on
  if (last.reason === 'done') return last.at + AGAIN_MS;
  if (STOPPED.has(last.reason)) return last.at; // left unfinished: resume from its checkpoint
  return last.at + CRASH_WAIT_MS; // crashed, unavailable
}

/** Between start and done: «<Skill> espera a que la Central esté libre» (no count of anything pending). */
export const unfinished = (rec) => !!rec?.on && !!rec.last && rec.last.reason !== 'done' && STOPPED.has(rec.last.reason);

export class SkillRunner {
  /**
   * @param o.scheduler  proto/scheduler.js Scheduler (othersIdle(), onWork)
   * @param o.instances  () => [{ key, dueAt }]: the instances turned on; dueAt null means never, a time in ms when
   * @param o.start      (instance) => { ended: Promise<{reason}>, stop(reason) }; ended resolves once its frame is gone
   * @param o.onEnded    (instance, result) => void|Promise: the page keeps the checkpoint, the budget and the strikes
   */
  constructor({ scheduler, instances, start, onEnded = () => {}, now = () => Date.now(), timers = globalThis, calmMs = CALM_MS, fallbackMs = FALLBACK_MS }) {
    this.scheduler = scheduler;
    this.instances = instances;
    this.startFn = start;
    this.onEnded = onEnded;
    this.now = now;
    this.timers = timers;
    this.calmMs = calmMs;
    this.fallbackMs = fallbackMs;
    this.calmSince = now(); // nothing known yet counts as calm
    this.current = null; // { instance, handle }
    this.last = null; // the key of the last instance started, for the round robin
    this.timer = null;
    this.closed = false;
    scheduler.onWork = () => this.stop('remote');
    scheduler.onIdle = () => this.kick();
  }

  /** The machine's pressure as the page reads it ('nominal' | 'fair' | 'serious' | 'critical' | null). */
  setLoad(level) {
    if (level === null || CALM.has(level)) {
      if (this.calmSince === null) this.calmSince = this.now();
    } else {
      this.calmSince = null;
      this.stop('load');
    }
    this.kick();
  }

  stop(reason) {
    this.current?.handle.stop(reason);
  }

  canStart(now = this.now()) {
    return !this.closed && !this.current && this.calmSince !== null && now - this.calmSince >= this.calmMs && this.scheduler.othersIdle();
  }

  /** The next instance due, after the last one started (round robin). */
  pick(now = this.now()) {
    const due = this.instances().filter((i) => i.dueAt !== null && i.dueAt <= now);
    if (!due.length) return null;
    const keys = due.map((i) => i.key).sort();
    const next = keys.find((k) => this.last === null || k > this.last) ?? keys[0];
    return due.find((i) => i.key === next);
  }

  /** Look again now (a load change, a turn-on, a run that ended). */
  kick() {
    if (this.closed) return;
    this.timers.clearTimeout(this.timer);
    this.timer = null;
    const now = this.now();
    if (this.canStart(now)) {
      const inst = this.pick(now);
      if (inst) return this.run(inst);
    }
    this.arm(now);
  }

  arm(now) {
    if (this.current || this.closed) return;
    let at = now + this.fallbackMs;
    if (this.calmSince !== null && this.calmSince + this.calmMs > now) at = Math.min(at, this.calmSince + this.calmMs);
    for (const i of this.instances()) if (i.dueAt !== null && i.dueAt > now) at = Math.min(at, i.dueAt);
    this.timer = this.timers.setTimeout(() => this.kick(), Math.max(0, at - now));
  }

  run(instance) {
    this.last = instance.key;
    let handle;
    try {
      handle = this.startFn(instance);
    } catch {
      return this.arm(this.now());
    }
    this.current = { instance, handle };
    handle.ended
      .then((result) => this.onEnded(instance, result))
      .catch(() => {})
      .finally(() => {
        this.current = null;
        this.kick();
      });
  }

  close() {
    this.closed = true;
    this.timers.clearTimeout(this.timer);
    this.stop('owner');
    this.scheduler.onWork = null;
    this.scheduler.onIdle = null;
  }
}
