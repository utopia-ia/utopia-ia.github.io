// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// The Central's scheduler (spec §10.5; spec 001 FR-018):
//   priorities   P0 the owner at the Central, P1 remote LLM, P2 remote media, P3 background
//   one at a time on the one engine (caps.limits.concurrent = 1)
//   owner first  a P0 job preempts a running remote job (its signal aborts with
//                reason 'busy'; the device sees a generic `busy`, never «the owner»)
//   no starvation with remote work queued, at most K owner jobs in a row
//   fairness     inside a class, people first and devices second: a smooth weighted
//                round robin across profiles (the weight of the person's priority,
//                Alta 3 · Normal 2 · Baja 1), then round robin across that
//                profile's devices, so a person with three devices gets no more than
//                one with one. A profile that waits banks nothing while it is empty.
//   text first   P1 before P2; with «El texto antes que los dibujos» off they share
//                one class (P2 jobs are queued as P1)
//   depth        ≤ 4 queued or running per device, then busy (as before). The depth
//                per person and in total is the gateway's to decide (it only counts
//                in «Solo avisar»): `profileDepth`, `queued`, `biggestProfile` and
//                `evictNewest` are here for it
//   cancellation each job has its own AbortController; never the engine's global abort
//   skills      P3 runs only after everything else; any P0–P2 job aborts a running P3 job at once and calls
//                `onWork`, so the skill runner stops the skill; when the last P0–P2 job ends, `onIdle`, so it
//                goes on then (spec 001 contracts/skills.md §Scheduling)

/** A device's job (P1, P2): what the gateway counts. The owner's (P0) and a skill's (P3) are not. */
const remote = (j) => j.priority > 0 && j.priority < 3;

export class BusyError extends Error {
  constructor(message = 'busy') {
    super(message);
    this.name = 'BusyError';
    this.code = 'busy';
  }
}

export class Scheduler {
  /**
   * @param o.weightOf   (profile) => weight of the person's share (2 when nobody chose)
   * @param o.textFirst  () => bool, «El texto antes que los dibujos»
   */
  constructor({ maxPerDevice = 4, ownerStreakCap = 3, weightOf = () => 2, textFirst = () => true } = {}) {
    this.maxPerDevice = maxPerDevice;
    this.cap = ownerStreakCap;
    this.weightOf = weightOf;
    this.textFirst = textFirst;
    this.classes = new Map(); // class -> { profiles: Map(profile -> { devices: Map(device -> job[]), order: device[], current }), order: profile[] }
    this.running = null;
    this.ownerStreak = 0;
    this.seq = 0;
    this.log = []; // order of starts, for tests: `${priority}:${device}`
  }

  *jobs() {
    for (const k of this.classes.values()) for (const s of k.profiles.values()) for (const list of s.devices.values()) yield* list;
  }

  depth(device) {
    let n = this.running?.device === device ? 1 : 0;
    for (const j of this.jobs()) if (j.device === device) n++;
    return n;
  }

  /** Queued or running for one person. */
  profileDepth(profile) {
    let n = this.running && remote(this.running) && this.running.profile === profile ? 1 : 0;
    for (const j of this.jobs()) if (remote(j) && j.profile === profile) n++;
    return n;
  }

  /** Remote jobs waiting (the running one is not queued). */
  queued() {
    let n = 0;
    for (const j of this.jobs()) if (remote(j)) n++;
    return n;
  }

  /** The person with the most remote work queued (the first of them on a tie). */
  biggestProfile() {
    const n = new Map();
    for (const j of this.jobs()) if (remote(j)) n.set(j.profile, (n.get(j.profile) ?? 0) + 1);
    let best = null;
    for (const [p, c] of n) if (!best || c > best[1]) best = [p, c];
    return best?.[0] ?? null;
  }

  /** The newest queued remote job of a person gives way (the queue is full): it rejects with busy. */
  evictNewest(profile, reason = new BusyError()) {
    let newest = null;
    for (const j of this.jobs()) if (remote(j) && j.profile === profile && (!newest || j.seq > newest.seq)) newest = j;
    if (!newest) return null;
    this.remove(newest);
    newest.state = 'done';
    newest.settle.reject(reason);
    return newest;
  }

  /**
   * Queue `run(signal)`; resolves/rejects with its result. A job aborted
   * before or while running rejects with the abort reason. `profile` is the
   * person the device belongs to (the device itself when not said); `who` rides
   * along for the gateway.
   */
  submit({ device, profile = device, priority, run, who = null }) {
    if (priority !== 0 && this.depth(device) >= this.maxPerDevice) return { promise: Promise.reject(new BusyError()), cancel() {} };
    const ctl = new AbortController();
    let settle;
    const promise = new Promise((resolve, reject) => (settle = { resolve, reject }));
    const cls = priority === 2 && !this.textFirst() ? 1 : priority;
    const job = { device, profile, priority, cls, run, ctl, settle, who, seq: this.seq++, state: 'queued' };
    if (!this.classes.has(cls)) this.classes.set(cls, { profiles: new Map(), order: [] });
    const k = this.classes.get(cls);
    if (!k.profiles.has(profile)) {
      k.profiles.set(profile, { devices: new Map(), order: [], current: 0 });
      k.order.push(profile);
    }
    const s = k.profiles.get(profile);
    if (!s.devices.has(device)) {
      s.devices.set(device, []);
      s.order.push(device);
    }
    s.devices.get(device).push(job);
    if (priority === 0 && this.running && this.running.priority > 0) this.running.ctl.abort(new BusyError());
    // a skill's job (P3) gives way at once to any other work (spec 001 contracts/skills.md §Scheduling, SC-005)
    else if (priority < 3 && this.running?.priority === 3) this.running.ctl.abort(new BusyError());
    if (priority < 3) this.onWork?.(priority);
    queueMicrotask(() => this.pump());
    return {
      promise,
      cancel: (reason) => {
        if (job.state === 'queued') {
          this.remove(job);
          job.state = 'done';
          settle.reject(reason ?? Object.assign(new Error('aborted'), { name: 'AbortError', code: 'aborted' }));
        } else if (job.state === 'running') ctl.abort(reason ?? Object.assign(new Error('aborted'), { name: 'AbortError', code: 'aborted' }));
      },
    };
  }

  remove(job) {
    const list = this.classes.get(job.cls)?.profiles.get(job.profile)?.devices.get(job.device);
    if (!list) return;
    const i = list.indexOf(job);
    if (i >= 0) list.splice(i, 1);
  }

  hasRemote() {
    for (const [c, k] of this.classes) if (c > 0 && c < 3) for (const s of k.profiles.values()) for (const l of s.devices.values()) if (l.length) return true;
    return false;
  }

  next() {
    const classes = [...this.classes.keys()].sort((a, b) => a - b);
    for (const c of classes) {
      if (c === 0 && this.ownerStreak >= this.cap && this.hasRemote()) continue;
      const k = this.classes.get(c);
      const waiting = (s) => [...s.devices.values()].some((l) => l.length);
      const active = k.order.filter((p) => waiting(k.profiles.get(p)));
      if (!active.length) continue;
      // smooth weighted round robin across the people waiting; one who stopped waiting starts again from nothing
      let total = 0;
      let best = null;
      for (const p of k.order) {
        const s = k.profiles.get(p);
        if (!active.includes(p)) {
          s.current = 0;
          continue;
        }
        const w = Math.max(1, Number(this.weightOf(p)) || 2);
        s.current += w;
        total += w;
        if (!best || s.current > best.current) best = s;
      }
      best.current -= total;
      // inside the person: round robin across devices
      for (let i = 0; i < best.order.length; i++) {
        const dev = best.order[i];
        const list = best.devices.get(dev);
        if (list?.length) {
          best.order.splice(i, 1);
          best.order.push(dev); // this device goes to the back of its person
          return list.shift();
        }
      }
    }
    return null;
  }

  async pump() {
    if (this.running) return;
    const job = this.next();
    if (!job) return;
    this.ownerStreak = job.priority === 0 ? this.ownerStreak + 1 : 0;
    this.running = job;
    job.state = 'running';
    this.log.push(`${job.priority}:${job.device}`);
    try {
      if (job.ctl.signal.aborted) throw job.ctl.signal.reason;
      const out = await job.run(job.ctl.signal);
      if (job.ctl.signal.aborted) throw job.ctl.signal.reason;
      job.settle.resolve(out);
    } catch (e) {
      job.settle.reject(job.ctl.signal.aborted ? job.ctl.signal.reason : e);
    } finally {
      job.state = 'done';
      this.running = null;
      queueMicrotask(() => {
        this.pump();
        // the owner's or a device's work is over and nothing of theirs waits: a skill may go on now (onIdle)
        if (job.priority < 3 && this.othersIdle()) this.onIdle?.();
      });
    }
  }

  /** Abort everything a device has, queued or running (session closed, superseded, away, paused). */
  abortDevice(device, reason) {
    for (const k of this.classes.values()) {
      for (const s of k.profiles.values()) {
        const list = s.devices.get(device) ?? [];
        for (const j of list.splice(0)) {
          j.state = 'done';
          j.settle.reject(reason);
        }
      }
    }
    if (this.running?.device === device) this.running.ctl.abort(reason);
  }

  /** No work of the owner or of a device, running or queued (a skill may start only then: proto/skill-runner.js). */
  othersIdle() {
    if (this.running && this.running.priority < 3) return false;
    for (const j of this.jobs()) if (j.priority < 3) return false;
    return true;
  }

  /** Nothing running and nothing queued, for anyone (the Central reloads itself only then: pages/central/update.js). */
  idle() {
    if (this.running) return false;
    for (const _ of this.jobs()) return false; // eslint-disable-line no-unused-vars
    return true;
  }
}
