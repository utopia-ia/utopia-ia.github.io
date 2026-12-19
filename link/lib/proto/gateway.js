// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// The Central's limits (spec 001, plan §Limits). Everything here lives in memory: budgets, counters and the totals of
// what was refused or would have been. Nothing of it is stored and nothing is sent: a per-hour line per device would be
// a use history of that person. The only fact that leaves this module is the machine-rate one (`onRate`), which the
// hub writes as `limit.rate` in the security log: a device over 20 requests a minute for 3 minutes running, the same
// threshold for every device whatever the level.
//
// What is stored are the owner's choices (`settings()`, the hub keeps them under `limits`): levels, «Solo avisar» or
// «Aplicar», a priority per person, a schedule for the others, «El texto antes que los dibujos», and the pauses he set.
//
// Phase A ran in «Solo avisar» only. Phase B (FR-018–FR-021): «Aplicar» after the first 7 days unless the owner chose,
// the queue's depth per person and in total, pauses, the schedule for the others and the load rule. A pause and a
// schedule are the owner's explicit choices: they apply in both modes. Budgets, rate, queue and load are what
// «Solo avisar» only counts.

export const GROUPS = Object.freeze(['owner', 'adults', 'kids', 'outside']);
export const LEVELS = Object.freeze({ holgados: 3, normales: 1, estrictos: 1 / 3 });
export const DEFAULT_LEVEL = Object.freeze({ owner: 'holgados', adults: 'normales', kids: 'normales', outside: 'estrictos' });
/** A person's share of the Central when several wait (FR-018): Alta 3 · Normal 2 · Baja 1. */
export const PRIORITY = Object.freeze({ alta: 3, normal: 2, baja: 1 });

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
/** Per device and hour, at each group's default level. */
export const DEFAULTS = Object.freeze({
  owner: Object.freeze({ rpm: 60, burst: 20, turns: 360, outTokens: 600_000, engineS: 3600, media: 180, bytesIn: GiB, bytesOut: 2 * GiB }),
  adults: Object.freeze({ rpm: 20, burst: 10, turns: 120, outTokens: 200_000, engineS: 1800, media: 60, bytesIn: 200 * MiB, bytesOut: 500 * MiB }),
  kids: Object.freeze({ rpm: 20, burst: 10, turns: 60, outTokens: 60_000, engineS: 900, media: 40, bytesIn: 50 * MiB, bytesOut: 200 * MiB }),
  outside: Object.freeze({ rpm: 6, burst: 3, turns: 20, outTokens: 20_000, engineS: 300, media: 10, bytesIn: 20 * MiB, bytesOut: 100 * MiB }),
});
/** A quick picture counts ¼, a picture 1, a cut-out 2, a 3D photo 5. */
export const MEDIA_WEIGHT = Object.freeze({ quick: 0.25, 'text-to-image': 1, 'image-to-image': 1, cutout: 2, 'image-to-video': 5 });
export const PROFILE_FACTOR = 1.5; // three devices of one person do not triple the budget
export const DAY_FACTOR = 6; // engine-seconds a day: 6 × the hourly
export const RATE = Object.freeze({ perMin: 20, minutes: 3 });
export const MAX_PER_PROFILE = 8; // queued or running, per person
export const MAX_QUEUED = 32; // queued, in total
export const PAUSE_MS = 3_600_000; // «Pausar 1 h»
export const OBSERVE_DAYS = 7; // «Solo avisar» first, then «Aplicar»

const HOUR = 3_600_000;
const MIN = 60_000;
const DAY = 86_400_000;
const COUNTS = ['rpm', 'burst', 'turns', 'media'];
/** The owner's choices; the rest are counted or refused only while «Aplicar» is on. */
const ALWAYS = ['pause', 'schedule'];
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

const localHour = (ms) => {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours()).getTime();
};
const localDay = (ms) => {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
};
const pad = (n) => String(n).padStart(2, '0');
const hhmm = (ms) => {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const minutesOf = (s) => {
  const m = HHMM.exec(s);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};

/** The budget of one device of `group` at `level`. */
export function budgetOf(group, level = DEFAULT_LEVEL[group]) {
  const base = DEFAULTS[group];
  const f = LEVELS[level] / LEVELS[DEFAULT_LEVEL[group]];
  const out = {};
  for (const [k, v] of Object.entries(base)) out[k] = COUNTS.includes(k) ? Math.max(1, Math.round(v * f)) : Math.round(v * f);
  return out;
}

/** A schedule for the others: { from: 'HH:MM', to: 'HH:MM' }, from ≠ to; overnight when from > to. Anything else: none. */
export function scheduleOf(s) {
  if (!s || typeof s !== 'object') return null;
  const from = minutesOf(s.from);
  const to = minutesOf(s.to);
  return from === null || to === null || from === to ? null : { from: s.from, to: s.to };
}

function fresh(at) {
  return { hour: localHour(at), day: localDay(at), turns: 0, media: 0, outTokens: 0, engineMs: 0, bytesIn: 0, bytesOut: 0, dayEngineMs: 0 };
}

export class Gateway {
  /**
   * @param o.now       () => ms
   * @param o.mode      'observe' («Solo avisar») | 'enforce' («Aplicar»): the owner's choice; without one, «Solo avisar»
   *                    for the first OBSERVE_DAYS from `observeFrom`, then «Aplicar»
   * @param o.levels    { group: level } chosen by the owner; the rest at their default
   * @param o.settings  what the hub stored (`settings()`): mode, observeFrom, priorities, schedule, textFirst, pauses
   * @param o.onRate    (who) => void: a device passed the machine threshold (once per run of minutes over it)
   */
  constructor({ now = () => Date.now(), mode = null, levels = {}, settings = {}, onRate = () => {} } = {}) {
    this.now = now;
    this.onRate = onRate;
    this.levels = { ...DEFAULT_LEVEL };
    this.setLevels(levels);
    this.setLevels(settings.levels);
    this.chosen = mode === 'observe' || mode === 'enforce' ? mode : settings.mode === 'observe' || settings.mode === 'enforce' ? settings.mode : null;
    this.observeFrom = Number.isSafeInteger(settings.observeFrom) ? settings.observeFrom : localDay(now());
    this.priorities = {};
    this.setPriorities(settings.priorities);
    this.schedule = scheduleOf(settings.schedule);
    this.textFirst = settings.textFirst !== false;
    this.pauses = []; // [{ t: 'device' | 'profile', id, until }]
    for (const p of Array.isArray(settings.pauses) ? settings.pauses : []) if ((p?.t === 'device' || p?.t === 'profile') && typeof p.id === 'string' && Number.isSafeInteger(p.until)) this.pauses.push({ t: p.t, id: p.id, until: p.until });
    this.load = null; // the machine's pressure as the page reads it: 'nominal' | 'fair' | 'serious' | 'critical'
    this.scheduler = null; // attached by the hub: the queue's depths and the overflow rule
    this.devices = new Map(); // device_id -> { use, bucket: { tokens, at }, minutes: Map(minute -> n), rateOn }
    this.profiles = new Map(); // profile_id -> use
    this.since = now();
    this.totals = Object.fromEntries(GROUPS.map((g) => [g, { refused: 0, would: 0 }]));
  }

  /** «Solo avisar» or «Aplicar», as it is now. */
  get mode() {
    return this.chosen ?? (this.now() >= this.observeFrom + OBSERVE_DAYS * DAY ? 'enforce' : 'observe');
  }

  /** When «Aplicar» starts by itself (no choice of the owner), or null. */
  get enforceAt() {
    return this.chosen ? null : this.observeFrom + OBSERVE_DAYS * DAY;
  }

  setMode(mode) {
    this.chosen = mode === 'observe' || mode === 'enforce' ? mode : null;
  }

  setLevels(levels) {
    for (const g of GROUPS) if (Object.hasOwn(levels ?? {}, g) && Object.hasOwn(LEVELS, levels[g])) this.levels[g] = levels[g];
  }

  /** { profile_id: 'alta' | 'normal' | 'baja' }; 'normal' is not kept. */
  setPriorities(p) {
    if (!p || typeof p !== 'object') return;
    for (const [id, lv] of Object.entries(p)) {
      if (typeof id !== 'string' || id.length > 64) continue;
      if (lv === 'normal' || lv === null) delete this.priorities[id];
      else if (Object.hasOwn(PRIORITY, lv)) this.priorities[id] = lv;
    }
  }

  priorityOf(profile) {
    return Object.hasOwn(this.priorities, profile ?? '') ? this.priorities[profile] : 'normal';
  }

  weightOf(profile) {
    return PRIORITY[this.priorityOf(profile)];
  }

  setSchedule(s) {
    this.schedule = scheduleOf(s);
  }

  setLoad(state) {
    this.load = ['nominal', 'fair', 'serious', 'critical'].includes(state) ? state : null;
  }

  /** What the hub stores: the owner's choices, never a count. */
  settings() {
    this.prune();
    return {
      levels: { ...this.levels }, mode: this.chosen, observeFrom: this.observeFrom, priorities: { ...this.priorities },
      schedule: this.schedule, textFirst: this.textFirst, pauses: this.pauses.map((p) => ({ ...p })),
    };
  }

  budget(group) {
    return budgetOf(group, this.levels[group]);
  }

  // ---------------------------------------------------------------- pauses and the schedule (the owner's choices)

  prune() {
    const at = this.now();
    this.pauses = this.pauses.filter((p) => p.until > at);
  }

  /** «Pausar 1 h» a device or a person: { t: 'device' | 'profile', id }. Returns the end. */
  pause(target, ms = PAUSE_MS) {
    this.prune();
    const until = this.now() + ms;
    this.pauses = this.pauses.filter((p) => !(p.t === target.t && p.id === target.id));
    this.pauses.push({ t: target.t, id: target.id, until });
    return until;
  }

  unpause(target) {
    const before = this.pauses.length;
    this.pauses = this.pauses.filter((p) => !(p.t === target.t && p.id === target.id));
    return before !== this.pauses.length;
  }

  /** The pauses still running, for the Límites card. */
  activePauses() {
    this.prune();
    return this.pauses.map((p) => ({ ...p }));
  }

  /** Until when `who` is paused (its device or its person), or 0. */
  pausedUntil(who) {
    const at = this.now();
    let until = 0;
    for (const p of this.pauses) if (p.until > at && ((p.t === 'device' && p.id === who.device) || (p.t === 'profile' && p.id === who.profile))) until = Math.max(until, p.until);
    return until;
  }

  /** Outside the schedule for the others: the 'HH:MM' it opens; inside it, or for the owner's devices, null. */
  closedUntil(who, at = this.now()) {
    if (!this.schedule || who.group === 'owner') return null;
    const d = new Date(at);
    const m = d.getHours() * 60 + d.getMinutes();
    const from = minutesOf(this.schedule.from);
    const to = minutesOf(this.schedule.to);
    const open = from < to ? m >= from && m < to : m >= from || m < to;
    return open ? null : this.schedule.from;
  }

  // ---------------------------------------------------------------- the per-request checks

  dev(id, at) {
    let s = this.devices.get(id);
    if (!s) this.devices.set(id, (s = { use: fresh(at), bucket: null, minutes: new Map(), rateOn: false }));
    return s;
  }

  prof(id, at) {
    let u = this.profiles.get(id);
    if (!u) this.profiles.set(id, (u = fresh(at)));
    return roll(u, at);
  }

  /**
   * A request arrived from a device (any request: the rate watch and the per-minute bucket count them all), right after
   * the suspension check. `who` = { device, profile, group }. Returns { ok, code, resume? }: a pause first, then the
   * per-minute bucket.
   */
  request(who) {
    const at = this.now();
    const s = this.dev(who.device, at);
    // the machine threshold: RATE.perMin a minute for RATE.minutes minutes running; once per run
    const m = Math.floor(at / MIN);
    s.minutes.set(m, (s.minutes.get(m) ?? 0) + 1);
    for (const k of s.minutes.keys()) if (k < m - RATE.minutes) s.minutes.delete(k);
    let over = true;
    for (let i = 0; i < RATE.minutes; i++) over &&= (s.minutes.get(m - i) ?? 0) >= RATE.perMin;
    const quiet = (s.minutes.get(m - 1) ?? 0) < RATE.perMin && (s.minutes.get(m) ?? 0) < RATE.perMin;
    if (over && !s.rateOn) {
      s.rateOn = true;
      try {
        this.onRate(who);
      } catch {
        /* the log's problem */
      }
    } else if (quiet) s.rateOn = false;
    const paused = this.pausedUntil(who);
    if (paused) return this.verdict(who, 'pause', { resume: hhmm(paused) });
    // requests a minute, with a burst
    const b = this.budget(who.group);
    const bucket = (s.bucket ??= { tokens: b.burst, at });
    bucket.tokens = Math.min(b.burst, bucket.tokens + ((at - bucket.at) / MIN) * b.rpm);
    bucket.at = at;
    if (bucket.tokens < 1) return this.verdict(who, 'rate');
    bucket.tokens -= 1;
    return { ok: true, code: null };
  }

  /**
   * A request passed the hub's checks and is about to be queued: the schedule for the others, the load rule (media),
   * the hour's budget (device, and its profile at 1.5 ×) and the day's engine time, then the queue's depth.
   * `req` = { kind: 'text' | 'media', task?, quick?, bytesIn }.
   */
  admit(who, req) {
    const at = this.now();
    const opens = this.closedUntil(who, at);
    if (opens) return this.verdict(who, 'schedule', { resume: opens });
    const b = this.budget(who.group);
    const d = roll(this.dev(who.device, at).use, at);
    const p = who.profile ? this.prof(who.profile, at) : null;
    const weight = req.kind === 'media' ? (req.quick ? MEDIA_WEIGHT.quick : MEDIA_WEIGHT[req.task] ?? 1) : 0;
    const bytesIn = Math.max(0, req.bytesIn | 0);
    // the hour's counts, then the day's engine time: which one runs out says when it can ask again
    const hourOver = (u, f) =>
      (req.kind === 'text' ? u.turns + 1 > b.turns * f || u.outTokens >= b.outTokens * f : u.media + weight > b.media * f)
      || u.engineMs >= b.engineS * 1000 * f
      || u.bytesIn + bytesIn > b.bytesIn * f
      || u.bytesOut >= b.bytesOut * f;
    const dayOver = (u, f) => u.dayEngineMs >= b.engineS * 1000 * DAY_FACTOR * f;
    const day = dayOver(d, 1) || (p && dayOver(p, PROFILE_FACTOR));
    const hour = hourOver(d, 1) || (p && hourOver(p, PROFILE_FACTOR));
    // the first reason only: a request counts once, refused or «habría frenado»
    let fail = null;
    let giveWay = null;
    if (req.kind === 'media' && this.load === 'critical') fail = ['load'];
    else if (day || hour) fail = ['quota', { resume: day ? '00:00' : hhmm(localHour(at) + HOUR) }];
    else {
      const q = this.queueState(who);
      if (q === 'full') fail = ['queue'];
      else giveWay = q;
    }
    const v = fail ? this.verdict(who, ...fail) : { ok: true, code: null };
    if (!v.ok) return v;
    if (giveWay) {
      if (this.mode === 'enforce') {
        const out = this.scheduler.evictNewest(giveWay);
        if (out) this.count(out.who?.group ?? 'outside', 'refused');
      } else {
        this.count(who.group, 'would');
        v.would = 'queue';
      }
    }
    for (const u of [d, p]) {
      if (!u) continue;
      if (req.kind === 'text') u.turns += 1;
      else u.media += weight;
      u.bytesIn += bytesIn;
    }
    return v;
  }

  /**
   * The queue (FR-018): at most MAX_PER_PROFILE queued or running for one person, MAX_QUEUED queued in all; when it is
   * full, the person with the most queued gives way, not whoever arrives next. Returns null (room), 'full' (this person
   * waits) or the profile that gives way.
   */
  queueState(who) {
    const s = this.scheduler;
    if (!s || !who.profile) return null;
    if (s.profileDepth(who.profile) >= MAX_PER_PROFILE) return 'full';
    if (s.queued() < MAX_QUEUED) return null;
    const big = s.biggestProfile();
    return !big || big === who.profile ? 'full' : big;
  }

  /** What a job used, once it ended: output tokens, engine time, bytes sent back. */
  charge(who, { outTokens = 0, engineMs = 0, bytesOut = 0 } = {}) {
    const at = this.now();
    const d = roll(this.dev(who.device, at).use, at);
    const p = who.profile ? this.prof(who.profile, at) : null;
    for (const u of [d, p]) {
      if (!u) continue;
      u.outTokens += Math.max(0, outTokens | 0);
      u.engineMs += Math.max(0, engineMs);
      u.dayEngineMs += Math.max(0, engineMs);
      u.bytesOut += Math.max(0, bytesOut | 0);
    }
  }

  count(group, what) {
    (this.totals[group] ?? this.totals.outside)[what]++;
  }

  verdict(who, code, extra = {}) {
    if (ALWAYS.includes(code) || this.mode === 'enforce') {
      this.count(who.group, 'refused');
      return { ok: false, code, ...extra };
    }
    this.count(who.group, 'would');
    return { ok: true, code: null, would: code };
  }

  /** For the Límites card: since the tab opened, per group. */
  summary() {
    return {
      since: this.since, mode: this.mode, chosen: this.chosen, enforceAt: this.enforceAt, levels: { ...this.levels },
      priorities: { ...this.priorities }, schedule: this.schedule, textFirst: this.textFirst, pauses: this.activePauses(),
      groups: structuredClone(this.totals),
    };
  }

  /** A device was revoked: forget its counters and its pause. */
  forget(deviceId) {
    this.devices.delete(deviceId);
    this.unpause({ t: 'device', id: deviceId });
  }
}

function roll(u, at) {
  const h = localHour(at);
  if (u.hour !== h) Object.assign(u, { hour: h, turns: 0, media: 0, outTokens: 0, engineMs: 0, bytesIn: 0, bytesOut: 0 });
  const day = localDay(at);
  if (u.day !== day) Object.assign(u, { day, dayEngineMs: 0 });
  return u;
}
