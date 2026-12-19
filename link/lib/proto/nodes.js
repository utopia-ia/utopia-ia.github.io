// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Nodes at the Central (spec 001 FR-022–FR-029, FR-040; contracts/node.md): other computers of the owner that lend
// their engine. This module keeps their records (under their own `nodes` key: no profile, no scopes), their live state,
// picks one for a job, runs the job's round trip and checks what comes back. The hub owns the sessions and the pairing
// (it calls attach/detach/onState/onWork); the node side is proto/node.js.
//
// What a node gets: the request and nothing else (no device id, profile, name or time). What the Central keeps of a
// node: its name, kind of computer, the day it was last seen, whom it serves, a pause and «falla a menudo». Never a
// count of what it did: the strikes of the last hour live in memory only.

import { LinkError, b64url, b64urlDecode } from '../core/bytes.js';
import { sha256 } from '../core/primitives.js';
import { randomId } from './common.js';
import { MAX_PICTURE, NODE_TASKS } from './schemas.js';

export const FIRST_TEXT_MS = 20_000; // no token within this of work.ack (or of sending, with no ack): a strike
export const FIRST_STEP_MS = 60_000; // the same for a picture's first step
export const STALL_MS = 60_000; // started, then silent this long: the job is given up, and it is a strike
export const STRIKES = 3;
export const STRIKE_WINDOW_MS = 60 * 60_000;
const PART = 192 * 1024; // a photo travels to the node in parts of this size (work.in)

/** contracts/node.md «Error mapping», closed. Our own failures (gone, timeout, malformed) reach the device as busy. */
export const TO_DEVICE = Object.freeze({
  text: Object.freeze({ busy: 'busy', 'model-missing': 'model-missing', 'context-full': 'context-full', unavailable: 'busy', aborted: 'aborted', internal: 'internal', gone: 'busy', timeout: 'busy', malformed: 'busy' }),
  media: Object.freeze({ busy: 'busy', 'model-missing': 'unavailable', 'context-full': 'internal', unavailable: 'unavailable', aborted: 'aborted', internal: 'internal', gone: 'busy', timeout: 'busy', malformed: 'busy' }),
});

/** A job that did not end well on a node. `started`: a token or a step had been relayed. */
export class NodeError extends LinkError {
  constructor(code, message, { started = false, counts = null } = {}) {
    super(code, message);
    this.started = started;
    if (counts) Object.assign(this, counts);
  }
}

/**
 * What the device gets for a node's failure, and whether the Central may run the job itself first: only before the
 * first token or step, once, and never for `aborted` or `context-full` (the Central's context would not be larger).
 * After the first token the device gets busy: it carries on with its own model (a second answer would be another).
 */
export function afterNodeError(e, kind) {
  const table = TO_DEVICE[kind === 'media' ? 'media' : 'text'];
  const code = Object.hasOwn(table, e?.code) ? e.code : 'internal';
  if (code === 'aborted') return { fallback: false, code: 'aborted' };
  if (e?.started) return { fallback: false, code: 'busy' };
  return { fallback: code !== 'context-full', code: table[code] };
}

/**
 * What the hub keeps of a node to reach it, as of a device (proto/hub.js): its static key and fingerprint words, when
 * its mailbox ids end, and the protocol version state (SECURITY.md §15.4). The ratchet lives in the keys store.
 */
export const LINK_FIELDS = Object.freeze(['pub', 'fp', 'fp_v', 'expires_at', 'min_version', 'v2_capable', 'v2_listen', 'offered_version', 'v2_misses']);

/** What Infraestructura shows of a node: Libre, Trabajando, Ocupado por su usuario, Apagado, En pausa, Falla a menudo, Actualizar. */
export const VIEW_STATES = Object.freeze(['free', 'working', 'busy', 'off', 'paused', 'failing', 'old-engine']);

export class Nodes {
  /**
   * @param o.store     the Central's state store (get/put); the records live under 'nodes'
   * @param o.now       () => ms
   * @param o.engine    () => sha256 (b64url) of the Central's engine pin, or null: with null no node is used (FR-028)
   * @param o.reencode  async (pngBytes) => {bytes, width, height}: decode and encode again (pages/central); throws when
   *                    it does not decode. Without it no picture goes to a node.
   * @param o.emit      (event) => void   for the Central's screens
   */
  constructor({ store, now = () => Date.now(), engine = () => null, reencode = null, emit = () => {} }) {
    Object.assign(this, { store, now, engine, reencode, emit });
    this.recs = new Map(); // device_id -> record
    this.live = new Map(); // device_id -> { send, state, jobs: Map<wid, job> }
    this.strikes = new Map(); // device_id -> [ms], the last hour only, never stored
  }

  async load() {
    const list = (await this.store.get('nodes')) ?? [];
    for (const r of list) if (r?.device_id) this.recs.set(r.device_id, r);
    return this;
  }

  async save() {
    await this.store.put('nodes', [...this.recs.values()]);
    this.emit({ type: 'nodes', nodes: this.view() });
  }

  has(id) {
    return this.recs.has(id);
  }

  get(id) {
    return this.recs.get(id) ?? null;
  }

  /**
   * A node just approved at the Central (the hub's node pairing). It serves the owner's profile only. `link`: what the
   * hub keeps of any paired satellite to reach it through the mailbox (LINK_FIELDS), and nothing else.
   */
  async add({ device_id, name, platform, ownerProfile, link = {} }) {
    if (!device_id || this.recs.has(device_id)) throw new LinkError('node-exists', 'Este ordenador ya ayuda a tu Central.');
    const kept = Object.fromEntries(LINK_FIELDS.filter((k) => link[k] !== undefined).map((k) => [k, link[k]]));
    this.recs.set(device_id, { device_id, name, platform, paired_at: this.day(), last_seen: this.day(), serves: ownerProfile ? [ownerProfile] : [], paused_until: null, failing: false, ...kept });
    await this.save();
    return this.recs.get(device_id);
  }

  /** Removed at the Central or by the node itself: the hub revokes its keys; here its record and its live state go. */
  async forget(id) {
    this.detach(id);
    this.strikes.delete(id);
    if (this.recs.delete(id)) await this.save();
  }

  /** Today, at local midnight: «last seen» is kept by the day (spec 001), like a device's. */
  day() {
    const t = new Date(this.now());
    return new Date(t.getFullYear(), t.getMonth(), t.getDate()).getTime();
  }

  // ------------------------------------------------------------------ sessions (the hub calls these)

  /** A node's session is up. `send(ch, m)` sends on it. */
  attach(id, send) {
    const rec = this.recs.get(id);
    if (!rec) return false;
    this.detach(id);
    this.live.set(id, { send, state: null, jobs: new Map() });
    if (rec.last_seen !== this.day()) {
      rec.last_seen = this.day();
      this.save().catch(() => {});
    }
    // a pause chosen at the Central outlives the session: the node hears it again
    if (rec.paused_until && rec.paused_until > this.now()) send('ctl', { t: 'node.pause', minutes: Math.max(1, Math.min(1440, Math.ceil((rec.paused_until - this.now()) / 60_000))) }).catch(() => {});
    this.emit({ type: 'nodes', nodes: this.view() });
    return true;
  }

  /** Its session ended: every job on it fails as `gone` (not a strike: the computer may just have gone to sleep). */
  detach(id) {
    const l = this.live.get(id);
    if (!l) return;
    this.live.delete(id);
    for (const job of [...l.jobs.values()]) this.finish(id, job, new NodeError('gone', 'El ordenador que ayudaba se ha desconectado.', { started: job.started }));
    this.emit({ type: 'nodes', nodes: this.view() });
  }

  onState(id, m) {
    const l = this.live.get(id);
    if (!l) return;
    const { t: _t, ...state } = m;
    l.state = state;
    this.emit({ type: 'nodes', nodes: this.view() });
  }

  // ------------------------------------------------------------------ routing (contracts/node.md «Routing»)

  usable(id) {
    const rec = this.recs.get(id);
    const l = this.live.get(id);
    const engine = this.engine();
    return !!(rec && l?.state && l.state.free && engine && l.state.engine === engine && !rec.failing && !(rec.paused_until > this.now()));
  }

  /**
   * The node for a job, or null for the Central's own engine.
   * `req` = { kind: 'text'|'media', model?, task?, profile, profileKind, priority, centralLoaded, centralQueue }.
   * Owner P0, a child's work and P3 never leave the Central. A node takes one job at a time and is a candidate only
   * when it announced the model loaded (text) or the task (pictures) and serves the request's profile. Then: where the
   * model is loaded; then the shortest queue, the Central on a tie.
   */
  route(req) {
    if (req.priority === 0 || req.priority >= 3 || req.profileKind === 'child' || !req.profile) return null;
    if (req.kind === 'media' && (!this.reencode || !NODE_TASKS.includes(req.task))) return null;
    const free = [];
    for (const [id, rec] of this.recs) {
      if (!this.usable(id) || !rec.serves.includes(req.profile)) continue;
      const l = this.live.get(id);
      if (l.jobs.size) continue;
      const has = req.kind === 'text' ? l.state.llm.some((x) => x.key === req.model) : l.state.media.some((x) => x.task === req.task);
      if (has) free.push(id);
    }
    if (!free.length) return null;
    if (req.centralLoaded && !(req.centralQueue > 0)) return null;
    // the one that waited longest since its last job, so the work spreads
    free.sort((a, b) => (this.live.get(a).lastJob ?? 0) - (this.live.get(b).lastJob ?? 0));
    return free[0];
  }

  /** The model as the node lends it ({key, ctx, maxOut}), for the request's limits. */
  model(id, key) {
    return this.live.get(id)?.state?.llm.find((x) => x.key === key) ?? null;
  }

  // ------------------------------------------------------------------ the round trip

  /**
   * Text on a node. Resolves { answer, tokens }: the answer is what was relayed through onTok, nothing else (FR-040).
   * Rejects with a NodeError (see afterNodeError).
   */
  runText(id, { model, system, history, maxTokens, ifFull = 'trim', reason = null }, { onTok, onPrefill, signal } = {}) {
    return this.start(id, 'text', { t: 'work.llm', model, system, history, maxTokens, ifFull, reason }, null, { onTok, onPrefill, signal });
  }

  /**
   * A picture on a node: { task, prompt, seed?, quick?, strength?, photo? } with photo = {mime, bytes, width, height}.
   * Resolves { bytes, mime: 'image/png', width, height } once the PNG has been checked and encoded again here.
   */
  runPicture(id, { task, prompt, seed, quick, strength, photo = null }, { onProgress, signal } = {}) {
    const m = {
      t: 'work.task', task, prompt, ...(seed != null ? { seed } : {}), ...(quick ? { quick: true } : {}), ...(strength != null ? { strength } : {}),
      ...(photo ? { input: { mime: photo.mime, size: photo.bytes.length, sha256: null, width: photo.width, height: photo.height } } : {}),
    };
    return this.start(id, 'media', m, photo, { onProgress, signal });
  }

  start(id, kind, msg, photo, cb) {
    const l = this.live.get(id);
    if (!l) return Promise.reject(new NodeError('gone', 'El ordenador que ayudaba no está conectado.'));
    // two requests routed here at once: the second never reaches it (it would answer busy, and that is a strike)
    if (l.jobs.size) return Promise.reject(new NodeError('gone', 'El ordenador que ayudaba ya está trabajando.'));
    const wid = randomId(16);
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => ((resolve = res), (reject = rej)));
    const job = { wid, kind, cb, resolve, reject, started: false, acked: false, seq: 0, text: '', parts: [], size: 0, timer: null, done: false };
    l.jobs.set(wid, job);
    l.lastJob = this.now();
    this.emit({ type: 'nodes', nodes: this.view() });
    this.arm(id, job, kind === 'text' ? FIRST_TEXT_MS : FIRST_STEP_MS);
    if (cb.signal) {
      const onAbort = () => this.abort(id, wid);
      if (cb.signal.aborted) queueMicrotask(onAbort);
      else cb.signal.addEventListener('abort', onAbort, { once: true });
      job.unlisten = () => cb.signal.removeEventListener('abort', onAbort);
    }
    (async () => {
      if (photo) msg.input.sha256 = b64url(await sha256(photo.bytes));
      if (job.done) return; // aborted while the photo was being hashed: the node never hears of it
      await l.send('rpc', { ...msg, wid });
      if (photo) for (let off = 0, seq = 0; off < photo.bytes.length; off += PART, seq++) await l.send('rpc', { t: 'work.in', wid, seq, data: b64url(photo.bytes.subarray(off, off + PART)) });
    })().catch(() => this.finish(id, job, new NodeError('gone', 'El ordenador que ayudaba no está conectado.')));
    return promise;
  }

  /** The device aborted, its session ended or the owner paused the node: the node is told, the job ends `aborted`. */
  abort(id, wid, err = new NodeError('aborted', 'Parado.')) {
    const job = this.live.get(id)?.jobs.get(wid);
    if (!job) return;
    this.live.get(id).send('rpc', { t: 'work.abort', wid }).catch(() => {});
    this.finish(id, job, Object.assign(err, { started: job.started }));
  }

  arm(id, job, ms) {
    clearTimeout(job.timer);
    job.timer = setTimeout(() => this.fault(id, job, 'timeout', 'El ordenador que ayudaba no responde.'), ms);
  }

  /** A failure that is the node's: it is told to stop, the job fails, and it is a strike. */
  fault(id, job, code, message) {
    if (job.done) return;
    this.live.get(id)?.send('rpc', { t: 'work.abort', wid: job.wid }).catch(() => {});
    this.finish(id, job, new NodeError(code, message, { started: job.started }));
    this.strike(id);
  }

  finish(id, job, err, value) {
    if (job.done) return;
    job.done = true;
    clearTimeout(job.timer);
    job.unlisten?.();
    this.live.get(id)?.jobs.delete(job.wid);
    job.parts = [];
    if (err) job.reject(err);
    else job.resolve(value);
    this.emit({ type: 'nodes', nodes: this.view() });
  }

  /** work.* from a node (the channel already checked its shape and that a node may send it). */
  async onWork(id, m) {
    const job = this.live.get(id)?.jobs.get(m.wid);
    if (!job || job.done) return; // late, after an abort or a timeout
    const text = job.kind === 'text';
    const bad = (why) => this.fault(id, job, 'malformed', why);
    switch (m.t) {
      case 'work.ack':
        if (job.acked) return bad('ack twice');
        job.acked = true;
        return this.arm(id, job, text ? FIRST_TEXT_MS : FIRST_STEP_MS);
      case 'work.prefill':
        if (!text) return bad('prefill for a picture');
        // a long prompt on a slower computer: each phase shows it is alive
        if (!job.started) this.arm(id, job, FIRST_TEXT_MS);
        return job.cb.onPrefill?.(m.phase);
      case 'work.tok':
        if (!text || m.seq !== job.seq) return bad('token out of order');
        job.seq += 1;
        job.started = true;
        job.text += m.text;
        this.arm(id, job, STALL_MS);
        return job.cb.onTok?.(m.text);
      case 'work.done':
        if (!text) return bad('done for a picture');
        return this.finish(id, job, null, { answer: job.text, tokens: m.tokens });
      case 'work.progress':
        if (text) return bad('progress for text');
        job.started = true;
        this.arm(id, job, STALL_MS);
        return job.cb.onProgress?.({ step: Math.min(m.step, m.steps), steps: m.steps });
      case 'work.part': {
        if (text || m.seq !== job.parts.length) return bad('part out of order');
        const part = b64urlDecode(m.data);
        job.size += part.length;
        if (job.size > MAX_PICTURE) return bad('picture too large');
        job.parts.push(part);
        job.started = true;
        return this.arm(id, job, STALL_MS);
      }
      case 'work.made': {
        if (text) return bad('picture for text');
        const bytes = new Uint8Array(job.size);
        let off = 0;
        for (const p of job.parts) (bytes.set(p, off), (off += p.length));
        job.parts = [];
        clearTimeout(job.timer);
        if (bytes.length !== m.size || b64url(await sha256(bytes)) !== m.sha256) return bad('picture does not match');
        let out;
        try {
          out = await this.reencode(bytes);
        } catch {
          return bad('picture does not decode');
        }
        if (job.done) return;
        const sides = (v) => Number.isSafeInteger(v) && v >= 1 && v <= 2048;
        if (!(out?.bytes instanceof Uint8Array) || !sides(out.width) || !sides(out.height) || out.width !== m.width || out.height !== m.height || out.bytes.length > MAX_PICTURE) return bad('picture does not decode');
        return this.finish(id, job, null, { bytes: out.bytes, mime: 'image/png', width: out.width, height: out.height });
      }
      case 'work.err': {
        const counts = m.code === 'context-full' ? { promptTokens: m.promptTokens | 0, contextTokens: m.contextTokens | 0, answerTokens: m.answerTokens | 0 } : null;
        const err = new NodeError(m.code, NODE_ERR_TEXT[m.code] ?? 'Error en el ordenador que ayudaba.', { started: job.started, counts });
        this.finish(id, job, err);
        if (m.code !== 'aborted') this.strike(id);
        return;
      }
      default:
        return bad('unknown');
    }
  }

  // ------------------------------------------------------------------ strikes, pause, whom it serves

  strike(id) {
    const rec = this.recs.get(id);
    if (!rec) return;
    const now = this.now();
    const list = (this.strikes.get(id) ?? []).filter((t) => now - t < STRIKE_WINDOW_MS);
    list.push(now);
    this.strikes.set(id, list);
    if (list.length >= STRIKES && !rec.failing) {
      rec.failing = true; // «Este ordenador falla a menudo»: no more work until the owner looks
      this.strikes.delete(id);
      this.save().catch(() => {});
    }
  }

  /** The owner looked at a failing node and wants it back. */
  async clearFailing(id) {
    const rec = this.recs.get(id);
    if (!rec || !rec.failing) return;
    rec.failing = false;
    this.strikes.delete(id);
    await this.save();
  }

  /** «Pausar 1 h» at the Central: no passkey (it only takes away). What it has running stops. */
  async pause(id, minutes = 60) {
    const rec = this.recs.get(id);
    if (!rec) throw new LinkError('not-found', 'Ese ordenador ya no ayuda a tu Central.');
    const n = Math.max(1, Math.min(1440, minutes | 0));
    rec.paused_until = this.now() + n * 60_000;
    const l = this.live.get(id);
    if (l) {
      l.send('ctl', { t: 'node.pause', minutes: n }).catch(() => {});
      for (const wid of [...l.jobs.keys()]) this.abort(id, wid, new NodeError('gone', 'En pausa.'));
    }
    await this.save();
  }

  /** «Reanudar»: with the passkey when there is one (like «Reactivar»), checked by the caller. */
  async resume(id, { uv = false, hasPasskey = true } = {}) {
    if (hasPasskey && !uv) throw new LinkError('uv-required', 'Confirma con tu passkey');
    const rec = this.recs.get(id);
    if (!rec || !rec.paused_until) return;
    rec.paused_until = null;
    this.live.get(id)?.send('ctl', { t: 'node.resume' }).catch(() => {});
    await this.save();
  }

  /**
   * «Para quién trabaja»: the owner's profile, and an adult's only with that adult's passkey at the Central
   * (`uvOf` = the profile whose passkey was just checked). A child's never (FR-026).
   */
  async serve(id, profile, { kind, uvOf = null } = {}) {
    const rec = this.recs.get(id);
    if (!rec) throw new LinkError('not-found', 'Ese ordenador ya no ayuda a tu Central.');
    if (kind === 'child') throw new LinkError('policy', 'Un ordenador que ayuda nunca trabaja para un niño.');
    if (kind !== 'owner' && uvOf !== profile) throw new LinkError('uv-required', 'Esa persona tiene que confirmar con su passkey.');
    if (!rec.serves.includes(profile)) rec.serves.push(profile);
    await this.save();
  }

  /** Taking a profile away needs nothing: it only takes away. What it has running for anyone stops only by itself. */
  async unserve(id, profile) {
    const rec = this.recs.get(id);
    if (!rec) return;
    rec.serves = rec.serves.filter((p) => p !== profile);
    await this.save();
  }

  /** A profile is gone (or became a child's): no node serves it any more. */
  async dropProfile(profile) {
    let changed = false;
    for (const rec of this.recs.values()) {
      if (!rec.serves.includes(profile)) continue;
      rec.serves = rec.serves.filter((p) => p !== profile);
      changed = true;
    }
    if (changed) await this.save();
  }

  // ------------------------------------------------------------------ what the screens show

  stateOf(id) {
    const rec = this.recs.get(id);
    const l = this.live.get(id);
    if (rec.failing) return 'failing';
    if (rec.paused_until > this.now()) return 'paused';
    if (!l || !l.state) return 'off';
    if (l.state.engine !== this.engine()) return 'old-engine';
    if (l.jobs.size) return 'working';
    return l.state.free ? 'free' : 'busy';
  }

  /** For Infraestructura: no counts, no names of who used it. */
  view() {
    return [...this.recs.values()].map((r) => {
      const st = this.live.get(r.device_id)?.state;
      const state = this.stateOf(r.device_id);
      return {
        id: r.device_id, name: r.name, platform: r.platform, state, paired_at: r.paired_at, last_seen: r.last_seen, serves: [...r.serves],
        paused_until: state === 'paused' ? r.paused_until : null,
        gpu: st?.gpu ?? null, models: st ? st.llm.map((x) => x.key) : [], tasks: st ? st.media.map((x) => x.task) : [],
      };
    });
  }
}

const NODE_ERR_TEXT = {
  busy: 'El ordenador que ayudaba está ocupado.',
  'model-missing': 'El ordenador que ayudaba no tiene ese modelo.',
  'context-full': 'No cabe en el contexto.',
  unavailable: 'El ordenador que ayudaba no puede hacerlo ahora.',
  aborted: 'Parado.',
  internal: 'Error en el ordenador que ayudaba.',
};
