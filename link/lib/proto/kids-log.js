// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// A child's activity for the parent (Dispositivos → Niños), apart from the security log (spec 001,
// contracts/security-log.md «Not in this log»). The child's policy governs it: with `activity_view` 'off' nothing is
// kept; 'resumen' keeps the facts; 'completo' also the filtered text that KidsGuard passes (at most 500 characters).
//
// A child's pictures fold into one line per device, profile and local day, with a count `n`, moved to the top as it
// grows: since the chat draws a picture for every answer (2026-12-01), one line each would push the rest out of the
// last 500 within days.

export const KIDS_WHATS = Object.freeze(['kids-picture', 'kids-filter', 'kids-policy', 'kids-exit-fail', 'kids-exit-reset', 'kids-local-switch']);
const FIELDS = ['device', 'profile', 'code', 'tool', 'where', 'category', 'count', 'text'];
export const MAX_KIDS_LINES = 500;

export class KidsLog {
  /**
   * @param o.state     store with get/put; key `kids-activity`
   * @param o.now       () => ms
   * @param o.viewOf    (profile_id) => 'off' | 'resumen' | 'completo' | null (no policy: kept as 'resumen')
   * @param o.onChange  (line) => void
   */
  constructor({ state, now = () => Date.now(), viewOf = () => 'resumen', onChange = () => {} }) {
    Object.assign(this, { state, now, viewOf, onChange });
    this.lines = [];
    this.chain = Promise.resolve();
  }

  async load({ moved = [] } = {}) {
    this.loaded = true;
    const kept = (await this.state.get('kids-activity')) ?? [];
    const add = moved.map((a) => this.shape(a)).filter(Boolean);
    this.lines = [...add, ...kept].sort((a, b) => b.at - a.at).slice(0, MAX_KIDS_LINES);
    if (add.length) await this.state.put('kids-activity', this.lines);
  }

  /** A line of before or a fresh entry, reduced to the known fields; null when its child keeps no activity. */
  shape(e) {
    if (!e || !KIDS_WHATS.includes(e.what) || typeof e.profile !== 'string') return null;
    const view = this.viewOf(e.profile) ?? 'resumen';
    if (view === 'off') return null;
    const line = { at: Number.isSafeInteger(e.at) ? e.at : this.now(), what: e.what };
    for (const k of FIELDS) {
      if (!Object.hasOwn(e, k) || e[k] === undefined) continue;
      if (k === 'text' && view !== 'completo') continue;
      const v = e[k];
      if (typeof v === 'string') line[k] = v.slice(0, k === 'text' ? 500 : 64);
      else if (Number.isSafeInteger(v) || v === null) line[k] = v;
    }
    if (Number.isSafeInteger(e.n) && e.n > 1) line.n = e.n;
    return line;
  }

  add(entry) {
    const run = this.chain.then(() => this.addNow(entry));
    this.chain = run.catch(() => {});
    return run;
  }

  async addNow(entry) {
    const at = this.now();
    const line = this.shape({ ...entry, at });
    if (!line) return null;
    const day = (ms) => new Date(ms).toLocaleDateString('sv');
    const i = line.what === 'kids-picture'
      ? this.lines.findIndex((a) => a.what === line.what && a.device === line.device && a.profile === line.profile && day(a.at) === day(at))
      : -1;
    if (i >= 0) {
      const [prev] = this.lines.splice(i, 1);
      this.lines.unshift({ ...prev, at, n: (prev.n ?? 1) + 1 });
    } else {
      this.lines.unshift(line);
      this.lines.length = Math.min(this.lines.length, MAX_KIDS_LINES);
    }
    await this.state.put('kids-activity', this.lines);
    try {
      this.onChange(this.lines[0]);
    } catch {
      /* the page's problem */
    }
    return this.lines[0];
  }

  /** What the parent sees of one child, newest first. */
  of(profileId) {
    return this.lines.filter((a) => a.profile === profileId);
  }

  /** A child profile was removed, or its view turned 'off': its lines go. */
  async forget(profileId) {
    const before = this.lines.length;
    this.lines = this.lines.filter((a) => a.profile !== profileId);
    if (this.lines.length !== before) await this.state.put('kids-activity', this.lines);
  }
}
