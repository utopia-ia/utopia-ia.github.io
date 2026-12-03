// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Time accounting on the child's device while the Central is not involved
// (spec §27.3, §14.10). Best effort by design (R31), but no cheap tricks:
//
//  - Usage is counted with a monotonic in-session timer (performance.now()
//    in the kids shell), never as a difference of wall-clock readings.
//  - Inside a session the effective time is anchor + monotonic elapsed:
//    moving the wall clock does not move it. A forward jump re-anchors (it
//    may be a real correction or sleep) but is never counted as usage.
//  - The highest effective time seen is persisted (high-water mark). A wall
//    clock behind it by more than `tolMs`, at the start of a session or
//    during one, sets `rollback`: «tiempo agotado» until the Central is seen
//    again (`centralSeen`), which clears it and re-anchors on the device's
//    clock as the Central accepted it (msg1 is refused beyond ±5 min).
//  - Offline usage is kept per local day, cumulative, and reported as is:
//    repeating a report is harmless, and the Central keeps the maximum.
//  - The Central answers with its total for its day (activity + reported
//    offline + carry) and the carry for the next day; the device adds only
//    the offline time accrued since that report.

import { dayKey, nextDayKey, scheduleState } from './kids-schedule.js';

const KEEP_DAYS = 14;

export class KidsClock {
  static async open({ store, key = 'kids-clock', tolMs = 2 * 60_000 }) {
    const c = new KidsClock();
    Object.assign(c, { store, key, tolMs });
    const r = (await store.get(key)) ?? {};
    c.hwm = r.hwm ?? 0;
    c.rollback = r.rollback ?? false;
    c.offline = r.offline ?? {}; // day -> ms
    c.central = r.central ?? null; // {day, used_ms, offline_base, carry_next_ms}
    c.anchor = null; // {wall, mono}
    c.lastMono = null;
    return c;
  }

  save() {
    return this.store.put(this.key, { hwm: this.hwm, rollback: this.rollback, offline: this.offline, central: this.central });
  }

  /** App opened or brought to the foreground. */
  async begin(wall, mono) {
    if (wall + this.tolMs < this.hwm) this.rollback = true;
    this.anchor = { wall: Math.max(wall, this.hwm), mono };
    this.lastMono = mono;
    this.hwm = Math.max(this.hwm, this.anchor.wall);
    await this.save();
  }

  now(mono) {
    return this.anchor.wall + (mono - this.anchor.mono);
  }

  /** Called every few seconds while the kids shell is visible. */
  async tick(wall, mono, { online, tz }) {
    if (!this.anchor) await this.begin(wall, mono);
    const elapsed = Math.max(0, mono - this.lastMono);
    this.lastMono = mono;
    let eff = this.now(mono);
    if (wall + this.tolMs < eff) this.rollback = true; // clock moved backwards in-session
    else if (wall > eff + this.tolMs) {
      this.anchor = { wall, mono }; // forward: re-anchor, never usage
      eff = wall;
    }
    if (!online && elapsed > 0) {
      const day = dayKey(eff, tz);
      this.offline[day] = (this.offline[day] ?? 0) + elapsed;
    }
    this.hwm = Math.max(this.hwm, eff);
    this.prune(dayKey(eff, tz));
    await this.save();
  }

  prune(today) {
    const days = Object.keys(this.offline).sort();
    while (days.length > KEEP_DAYS && days[0] < today) delete this.offline[days.shift()];
  }

  usedOn(day) {
    const c = this.central;
    const off = this.offline[day] ?? 0;
    if (c && c.day === day) return c.used_ms + Math.max(0, off - c.offline_base);
    if (c && nextDayKey(c.day) === day) return c.carry_next_ms + off;
    return off;
  }

  /**
   * What the kids shell shows (§27.7 screens 10 and 11): {state: 'ok', remainingMs}
   * | {state: 'tiempo', reason: 'clock'|'daily'} | {state: 'horario', resume}.
   * `eff` is the effective policy (policy-verify.js).
   */
  status(eff, wall, mono) {
    if (this.rollback) return { state: 'tiempo', reason: 'clock' };
    const at = this.anchor ? this.now(mono) : Math.max(wall, this.hwm);
    if (wall + this.tolMs < at) return { state: 'tiempo', reason: 'clock' };
    const s = eff?.schedule;
    if (!s) return { state: 'ok', remainingMs: null };
    const open = scheduleState(s, at);
    if (!open.open) return { state: 'horario', ...(open.resume ? { resume: open.resume } : {}) };
    const remainingMs = s.daily_minutes * 60_000 - this.usedOn(dayKey(at, s.tz));
    if (remainingMs <= 0) return { state: 'tiempo', reason: 'daily' };
    return { state: 'ok', remainingMs };
  }

  /** `kids.usage` payload: cumulative offline time per local day. */
  report() {
    return { days: Object.keys(this.offline).sort().map((day) => ({ day, offline_ms: this.offline[day] })) };
  }

  /**
   * The Central answered a usage report (`kids.usage.ok`). `wall`/`mono` are the
   * device's clocks now; `report` is what was sent.
   */
  async centralSeen(reply, { wall, mono, report }) {
    this.rollback = false;
    this.hwm = wall;
    this.anchor = { wall, mono };
    this.lastMono = mono;
    const sent = report?.days?.find((d) => d.day === reply.today)?.offline_ms ?? 0;
    this.central = { day: reply.today, used_ms: reply.used_ms, offline_base: sent, carry_next_ms: reply.carry_next_ms ?? 0 };
    await this.save();
  }
}
