// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// One run of a background skill, on the Central's side (spec 001 contracts/skills.md §Runtime, §Messages).
//
// The skill runs in a classic Worker inside <iframe sandbox="allow-scripts" src="/skill-host"> (pages/central/
// skill-host.html, pages/central/skills-host.js). The host document relays, over a MessageChannel, the Worker's
// messages as { w: <message> } and says { host: 'started' | 'failed' | 'error' } about the Worker itself. This file
// is everything the Central decides about what comes back:
//
//   closed words  every message is checked with the protocol's own closed schemas (proto/schemas.js SKILL); a word
//                 that does not fit, a second `ready`, a request id still in use, or anything the host would never
//                 send ends the run as 'denied' and logs skill.denied
//   grants        a well-formed request outside the instance's grants is answered `denied` and logged; the run goes
//                 on (three a day turn the skill off: the caller counts them)
//   work          the services do the work (compute at P3 on loaded models only, the store, the timer); each request
//                 has its own AbortController, and stop aborts them all at once
//   watchdog      while the Central owes the skill nothing (no request of its own in progress), the skill must say
//                 something within its manifest's step_ms, else the run ends as 'watchdog' and logs skill.killed
//   stop          the Central aborts the skill's requests, sends stop{reason} and waits STOP_GRACE_MS for a
//                 checkpoint; then the run ends either way and the caller removes the frame
//   budget        engine time is counted on the skill's own model requests; none is started once it is spent
//
// Nothing here touches the DOM: the caller hands a port (a MessagePort or anything with postMessage, onmessage and
// close) and gets `ended`, a promise of { reason, checkpoint, spentMs }.

import { SKILL, SKILL_CODES, validate } from './schemas.js';

export const STOP_GRACE_MS = 1000; // contracts/skills.md: «the skill has 1 s to send checkpoint»
export const READY_MS = 10_000; // from the frame's creation to the skill's `ready`
export const MAX_OUTSTANDING = 8; // requests of one skill in progress at once; more are answered `busy`

const REQUESTS = Object.freeze({
  compute: () => 'compute.text',
  picture: () => 'compute.picture',
  read: (m) => `read:${m.source}`,
  notify: () => 'notify:self',
  'store.get': () => 'store.own',
  'store.put': () => 'store.own',
  'store.del': () => 'store.own',
  wake: () => 'wake',
});
const ENGINE = new Set(['compute', 'picture']);

/** A JSON value as JSON says it (a structured clone can carry a Date, a Map or a Blob that `jsonish` let through). */
const plain = (v) => JSON.parse(JSON.stringify(v));

export class SkillError extends Error {
  constructor(code) {
    super(code);
    this.code = SKILL_CODES.includes(code) ? code : 'internal';
  }
}

export class SkillSession {
  /**
   * @param o.port      the host's MessagePort (the Central's end)
   * @param o.manifest  the skill's checked manifest (proto/schemas.js skillManifest)
   * @param o.grants    the permissions granted to this instance (a subset of the manifest's)
   * @param o.profile   the profile of a per-profile instance (base64url, 16 bytes), or null
   * @param o.profiles  the profiles `read:` may name (the instance's own only, for a per-profile instance)
   * @param o.services  { compute, picture, read, notify, store: { get, put, del }, wake }: each (message, ctx) →
   *                    data, ctx = { signal, onToken }; throws SkillError(code) to answer with a code
   * @param o.budget    { left(): ms of engine time left, spend(ms) }
   * @param o.log       (kind, detail) for skill.denied and skill.killed
   */
  constructor({ port, manifest, grants, profile = null, profiles = [], services = {}, budget = { left: () => Infinity, spend() {} }, log = () => {}, now = () => Date.now(), timers = globalThis, readyMs = READY_MS }) {
    this.port = port;
    this.manifest = manifest;
    this.grants = Object.freeze([...grants].filter((g) => manifest.permissions.includes(g)));
    this.profile = profile;
    this.profiles = new Set(profiles);
    this.services = services;
    this.budget = budget;
    this.log = log;
    this.now = now;
    this.timers = timers;
    this.state = 'loading'; // loading → running → stopping → ended
    this.checkpoint = null;
    this.outstanding = new Map(); // rid → AbortController
    this.spentMs = 0;
    this.watchdog = null;
    this.timer = this.timers.setTimeout(() => this.end('unavailable'), readyMs);
    this.ended = new Promise((resolve) => (this.resolveEnd = resolve));
    port.onmessage = (e) => this.onPort(e.data);
    port.onmessageerror = () => this.deny('unreadable message');
  }

  /** Called once, before the skill is ready: what `start` will carry. */
  begin({ checkpoint = null, text, prefs } = {}) {
    this.checkpoint = checkpoint;
    // a per-profile instance is told its profile: the only one its read and notify may name (allowedProfile)
    this.startWith = { checkpoint, ...(text === undefined ? {} : { text }), ...(prefs === undefined ? {} : { prefs }), ...(this.profile ? { profile: this.profile } : {}) };
    return this.ended;
  }

  send(m) {
    if (this.state === 'ended') return;
    try {
      validate('skill', 'H', m);
    } catch {
      // a bug of the Central's own: never send a word outside the schema, answer `internal` instead
      if (m.t === 'reply') return this.send({ t: 'reply', rid: m.rid, ok: false, code: 'internal' });
      return this.end('internal');
    }
    this.port.postMessage(m);
  }

  onPort(d) {
    if (this.state === 'ended') return;
    const keys = d && typeof d === 'object' && !Array.isArray(d) ? Object.keys(d) : null;
    if (keys?.length === 1 && keys[0] === 'host') {
      if (d.host === 'started' && this.state === 'loading') return;
      if (d.host === 'failed') return this.end('unavailable'); // no Worker in that frame: no skills on this browser
      if (d.host === 'error') return this.end('crashed'); // the skill threw, or sent what cannot be copied
      return this.deny('host word');
    }
    if (keys?.length !== 1 || keys[0] !== 'w') return this.deny('host word');
    this.onSkill(d.w);
  }

  onSkill(m) {
    try {
      validate('skill', 'S', m);
    } catch {
      return this.deny(m && typeof m === 'object' && typeof m.t === 'string' && Object.hasOwn(SKILL, m.t) ? `bad ${m.t}` : 'unknown word');
    }
    if (this.state === 'loading') {
      if (m.t !== 'ready' || m.id !== this.manifest.id || m.version !== this.manifest.version) return this.deny('not ready');
      if (!this.startWith) return this.deny('not begun');
      this.timers.clearTimeout(this.timer);
      this.state = 'running';
      this.send({ t: 'start', grants: [...this.grants], now: this.now(), ...this.startWith });
      return this.arm();
    }
    if (m.t === 'ready') return this.deny('ready twice');
    if (m.t === 'checkpoint') {
      this.checkpoint = plain(m.state);
      if (this.state === 'stopping') return this.end(this.stopReason);
      return this.arm();
    }
    if (this.state === 'stopping') return; // only a checkpoint counts now
    if (m.t === 'done') return this.end('done');
    this.request(m);
  }

  async request(m) {
    const { rid } = m;
    if (this.outstanding.has(rid)) return this.deny('rid in use');
    const perm = REQUESTS[m.t](m);
    if (!this.grants.includes(perm) || !this.allowedProfile(m)) {
      this.log('skill.denied', { skill: this.manifest.id, what: m.t });
      this.reply(rid, { ok: false, code: 'denied' });
      return this.arm();
    }
    if (this.outstanding.size >= MAX_OUTSTANDING) {
      this.reply(rid, { ok: false, code: 'busy' });
      return this.arm();
    }
    if (ENGINE.has(m.t) && !(this.budget.left() > 0)) {
      this.reply(rid, { ok: false, code: 'budget' });
      return this.stop('budget');
    }
    const ctl = new AbortController();
    this.outstanding.set(rid, ctl);
    this.disarm();
    const t0 = this.now();
    try {
      const data = await this.serve(m, { signal: ctl.signal, onToken: (text) => !ctl.signal.aborted && this.send({ t: 'tok', rid, text }) });
      if (!ctl.signal.aborted) this.reply(rid, data === undefined ? { ok: true } : { ok: true, data: plain(data) });
    } catch (e) {
      if (!ctl.signal.aborted) this.reply(rid, { ok: false, code: e instanceof SkillError ? e.code : 'internal' });
    } finally {
      if (ENGINE.has(m.t)) {
        const ms = Math.max(0, this.now() - t0);
        this.spentMs += ms;
        this.budget.spend(ms);
      }
      this.outstanding.delete(rid);
      if (this.state === 'running') {
        if (ENGINE.has(m.t) && !(this.budget.left() > 0)) this.stop('budget');
        else this.arm();
      }
    }
  }

  allowedProfile(m) {
    if (m.t === 'notify') return this.profile !== null && m.profile === this.profile;
    if (m.t === 'read') return this.profiles.has(m.profile);
    return true;
  }

  serve(m, ctx) {
    const s = this.services;
    const { t, rid: _rid, ...body } = m;
    const fn = t.startsWith('store.') ? s.store?.[t.slice(6)]?.bind(s.store) : s[t];
    if (typeof fn !== 'function') throw new SkillError('internal');
    return fn(body, ctx);
  }

  reply(rid, r) {
    this.send({ t: 'reply', rid, ...r });
  }

  /** The watchdog runs while the Central owes the skill nothing. */
  arm() {
    this.disarm();
    if (this.state !== 'running' || this.outstanding.size) return;
    this.watchdog = this.timers.setTimeout(() => {
      this.log('skill.killed', { skill: this.manifest.id });
      this.end('watchdog');
    }, this.manifest.budget.step_ms);
  }

  disarm() {
    if (this.watchdog !== null) this.timers.clearTimeout(this.watchdog);
    this.watchdog = null;
  }

  deny(why) {
    if (this.state === 'ended') return;
    this.log('skill.denied', { skill: this.manifest.id, what: why });
    this.end('denied');
  }

  abortAll(reason) {
    for (const ctl of this.outstanding.values()) ctl.abort(reason);
  }

  /** P0–P2 work, the load, the budget or the owner: abort at once, then STOP_GRACE_MS for a checkpoint. */
  stop(reason) {
    if (this.state === 'ended' || this.state === 'stopping') return this.ended;
    if (this.state === 'loading') {
      this.end(reason);
      return this.ended;
    }
    this.state = 'stopping';
    this.stopReason = reason;
    this.disarm();
    this.abortAll(Object.assign(new Error('stopped'), { name: 'AbortError', code: 'aborted' }));
    this.send({ t: 'stop', reason });
    this.timer = this.timers.setTimeout(() => this.end(reason), STOP_GRACE_MS);
    return this.ended;
  }

  end(reason) {
    if (this.state === 'ended') return;
    this.state = 'ended';
    this.disarm();
    this.timers.clearTimeout(this.timer);
    this.abortAll(Object.assign(new Error('ended'), { name: 'AbortError', code: 'aborted' }));
    this.port.onmessage = null;
    this.port.onmessageerror = null;
    try {
      this.port.close();
    } catch {
      /* already closed */
    }
    this.resolveEnd({ reason, checkpoint: this.checkpoint, spentMs: this.spentMs });
  }
}

/** A store for one instance, in memory, within `limit` bytes of JSON (the shape the Central's IndexedDB store keeps). */
export function memoryStore(limit, map = new Map()) {
  const size = () => {
    let n = 0;
    for (const [k, v] of map) n += k.length + JSON.stringify(v).length;
    return n;
  };
  return {
    map,
    get: ({ key }) => (map.has(key) ? { value: map.get(key) } : { value: null }),
    put: ({ key, value }) => {
      const before = map.has(key) ? map.get(key) : undefined;
      map.set(key, plain(value));
      if (size() > limit) {
        if (before === undefined) map.delete(key);
        else map.set(key, before);
        throw new SkillError('budget');
      }
    },
    del: ({ key }) => {
      map.delete(key);
    },
  };
}
