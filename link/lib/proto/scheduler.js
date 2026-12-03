// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// The Central's scheduler (spec §10.5), F1 subset for text turns:
//   priorities   P0 the owner at the Central, P1 remote LLM, P2 remote media, P3 background
//   one at a time on the one engine (caps.limits.concurrent = 1)
//   owner first  a P0 job preempts a running remote job (its signal aborts with
//                reason 'busy'; the device sees a generic `busy`, never «the owner»)
//   no starvation with remote work queued, at most K owner jobs in a row
//   fairness     round robin across devices inside a class (DRR with equal quanta,
//                one running item per device), queue depth ≤ 4 per device, then busy
//   cancellation each job has its own AbortController; never the engine's global abort

export class BusyError extends Error {
  constructor(message = 'busy') {
    super(message);
    this.name = 'BusyError';
    this.code = 'busy';
  }
}

export class Scheduler {
  constructor({ maxPerDevice = 4, ownerStreakCap = 3 } = {}) {
    this.maxPerDevice = maxPerDevice;
    this.cap = ownerStreakCap;
    this.queues = new Map(); // priority -> Map(device -> job[])
    this.rr = new Map(); // priority -> device[] order
    this.running = null;
    this.ownerStreak = 0;
    this.log = []; // order of starts, for tests: `${priority}:${device}`
  }

  depth(device) {
    let n = 0;
    for (const q of this.queues.values()) n += q.get(device)?.length ?? 0;
    if (this.running?.device === device) n += 1;
    return n;
  }

  /**
   * Queue `run(signal)`; resolves/rejects with its result. A job aborted
   * before or while running rejects with the abort reason.
   */
  submit({ device, priority, run }) {
    if (priority !== 0 && this.depth(device) >= this.maxPerDevice) return { promise: Promise.reject(new BusyError()), cancel() {} };
    const ctl = new AbortController();
    let settle;
    const promise = new Promise((resolve, reject) => (settle = { resolve, reject }));
    const job = { device, priority, run, ctl, settle, state: 'queued' };
    if (!this.queues.has(priority)) this.queues.set(priority, new Map());
    const q = this.queues.get(priority);
    if (!q.has(device)) q.set(device, []);
    q.get(device).push(job);
    const order = this.rr.get(priority) ?? [];
    if (!order.includes(device)) order.push(device);
    this.rr.set(priority, order);
    if (priority === 0 && this.running && this.running.priority > 0) this.running.ctl.abort(new BusyError());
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
    const list = this.queues.get(job.priority)?.get(job.device);
    if (!list) return;
    const i = list.indexOf(job);
    if (i >= 0) list.splice(i, 1);
  }

  hasRemote() {
    for (const [p, q] of this.queues) if (p > 0) for (const l of q.values()) if (l.length) return true;
    return false;
  }

  next() {
    const prios = [...this.queues.keys()].sort((a, b) => a - b);
    for (const p of prios) {
      if (p === 0 && this.ownerStreak >= this.cap && this.hasRemote()) continue;
      const q = this.queues.get(p);
      const order = this.rr.get(p) ?? [];
      for (let i = 0; i < order.length; i++) {
        const dev = order[i];
        const list = q.get(dev);
        if (list?.length) {
          order.splice(i, 1);
          order.push(dev); // round robin: this device goes to the back of its class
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
      queueMicrotask(() => this.pump());
    }
  }

  /** Abort everything a device has, queued or running (session closed, superseded, away). */
  abortDevice(device, reason) {
    for (const q of this.queues.values()) {
      const list = q.get(device) ?? [];
      for (const j of list.splice(0)) {
        j.state = 'done';
        j.settle.reject(reason);
      }
    }
    if (this.running?.device === device) this.running.ctl.abort(reason);
  }
}
