// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// The node side (spec 001 FR-023–FR-029, FR-040; contracts/node.md): a computer of the owner, `central.elffuss.com`
// in node mode, that lends its engine to one Central. It pairs and keeps its session as a Satellite of role 'node'
// (proto/sat.js), runs on its own engine the text and pictures the Central sends, and says how it is (node.state).
//
// What a node never does: load or unload a model for the Central, run two jobs at once, keep a request, a result, a
// count or a log, or learn who asked (the Central sends the request and nothing else). What it keeps: its pairing,
// which models it lends, «Solo cuando esté libre» and its own pause.

import { LinkError, b64url, b64urlDecode, toHex } from '../core/bytes.js';
import { sha256 } from '../core/primitives.js';
import { NODE_INTRO_KNOCK, newNodeIntroCode } from '../core/qr.js';
import { importPsk, unpad } from '../core/noise.js';
import { RV_FRAME } from '../core/session.js';
import { Satellite } from './sat.js';
import { photoShape } from './photo.js';
import { MAX_PICTURE, NODE_TASKS } from './schemas.js';
import { WORDS_V2_FROM, appVerAtLeast, dec, fingerprintWords, nowS } from './common.js';

export const STATE_EVERY_MS = 5000; // node.state at most this often
export const INPUT_QUIET_MS = 5 * 60_000; // «Solo cuando esté libre»: no keyboard or pointer for this long
const PHOTO_WAIT_MS = 30_000;
const PART = 192 * 1024;
const BUSY_LOAD = ['serious', 'critical']; // «Muy ocupada» and above
const SETTINGS = 'node-settings';

export class Node {
  /**
   * @param o.store    the node's key store (its pairing, under the Satellite's keys, and its settings)
   * @param o.rv, o.rtc, o.device, o.now, o.suite, o.appVer   as Satellite.open (device.app: 'nodo')
   * @param o.compute  the node's engine: caps(), run(), and optionally mediaCaps(), image(), cutout()
   * @param o.engine   () => sha256 (b64url) of this page's engine pin (<meta name="link-engine">)
   * @param o.gpu      () => 'webgpu' | 'cpu'
   * @param o.onEvent  (event) => void   for the node's screen: {type:'node', ...view()} and the Satellite's events
   */
  static async open(o) {
    const n = new Node();
    Object.assign(n, {
      store: o.store, compute: o.compute, now: o.now ?? (() => Date.now()), engine: o.engine ?? (() => null),
      gpu: o.gpu ?? (() => 'webgpu'), onEvent: o.onEvent ?? (() => {}),
    });
    n.settings = { lend: null, lendTasks: null, onlyWhenFree: true, paused_until: null, ...((await o.store.get(SETTINGS)) ?? {}) };
    n.pressure = 'unknown';
    n.lastInput = 0;
    n.centralPausedUntil = 0;
    n.job = null; // the one job it runs, or null
    n.lastState = null; // the last node.state sent, as text
    n.lastSentAt = 0;
    n.stateTimer = null;
    n.wakeTimer = null;
    n.refreshing = Promise.resolve();
    n.early = new Map(); // wid -> work.in parts that came before their job started (bounded)
    n.sat = await Satellite.open({
      store: o.store, rv: o.rv, rtc: o.rtc, device: o.device, now: n.now, suite: o.suite, appVer: o.appVer,
      role: 'node',
      onWord: (ch, m) => n.onWord(ch, m),
      onEvent: (e) => n.onSatEvent(e),
    });
    return n;
  }

  /** Pair from the Central's node code (https://central.elffuss.com/nodo#…). */
  pair(text, ui) {
    return this.sat.pair(text, ui);
  }

  /** Pair with the 8 digits the Central shows (spec 001 FR-054): no camera needed. */
  pairByCode(typed, ui) {
    return this.sat.pairByCode(typed, ui);
  }

  /**
   * «Con mi móvil» (spec 001 FR-055, contracts/node.md §Through a linked device): a picture for the owner's phone, which
   * reads it in Elffuss and, with the owner's passkey there, hands it to the Central. The Central then knocks on this
   * picture's mailbox id (NODE_INTRO_KNOCK) and pairs as the XXpsk0 responder; this computer is the initiator and
   * confirms by itself, as with a typed code. One picture, one try: a fresh sid and psk each time, valid `ttl` seconds.
   * Resolves { text, exp (ms), words, done, cancel }. `words`: this computer's own five, which the phone shows from the
   * picture. `done` resolves with the pairing record, or rejects with LinkError 'qr-expired' when nobody came in time
   * (draw another), 'cancelled', or the pairing's own error. `cancel()` stops waiting; once the Central came, the try
   * finishes. `onSas` as pairByCode's: whose Central it is joining, to compare.
   */
  async viaPhone({ onSas, ttl } = {}) {
    const sat = this.sat;
    const dev = await sat.ensureStatic();
    const now = this.now();
    const code = await newNodeIntroCode({ nodeStaticPub: dev.publicKey, nowSeconds: nowS(now), ...(ttl ? { ttl } : {}) });
    const words = await fingerprintWords(dev.publicKey, appVerAtLeast(sat.appVer, WORDS_V2_FROM) ? 2 : 1);
    const psk = await importPsk(code.psk); // wipes the bytes; the picture keeps its own copy for the phone
    await sat.rvOpen();
    const rv = sat.rv;
    await rv.sub(code.tokSid, { pairing: true });
    const sid = toHex(code.sid);
    let settle;
    const done = new Promise((resolve, reject) => (settle = { resolve, reject }));
    let run = null;
    let ended = false;
    let timer = null;
    const prev = rv.onDeliver;
    const end = () => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      rv.unsub(code.sid);
      if (rv.onDeliver === onDeliver) rv.onDeliver = prev;
    };
    function onDeliver(id, rcorr, frame) {
      if (toHex(id) !== sid) return prev?.(id, rcorr, frame);
      if (frame.length !== RV_FRAME || ended) return;
      if (run) return rcorr === run.rcorr ? run.push(frame) : undefined; // one try per picture
      const hfp = knockOf(frame);
      if (!hfp) return; // not the Central's knock: ignored, and it costs this picture nothing
      clearTimeout(timer);
      run = replyConv(rv, rcorr);
      sat.setStatus('pairing');
      sat.pairOn(run.conv, { sid: code.sid, hfp, exp: code.exp }, psk, { onSas, byCode: true }).then(
        (rec) => (end(), settle.resolve(rec)),
        (e) => (end(), settle.reject(e)),
      );
    }
    rv.onDeliver = onDeliver;
    timer = unref(setTimeout(() => {
      if (run) return;
      end();
      settle.reject(new LinkError('qr-expired', 'El código ha caducado.'));
    }, Math.max(0, code.exp * 1000 - now)));
    const cancel = () => {
      if (run || ended) return false;
      end();
      settle.reject(new LinkError('cancelled', 'Cancelado.'));
      return true;
    };
    return { text: code.text, exp: code.exp * 1000, words, done, cancel };
  }

  connect() {
    return this.sat.connect();
  }

  get paired() {
    return !!this.sat.rec;
  }

  onSatEvent(e) {
    this.onEvent(e);
    if (e.type !== 'status') return;
    if (e.status === 'online') {
      this.lastState = null; // a new session hears the state at once
      this.lastSentAt = 0;
      this.refresh();
    } else if (e.status !== 'online' && this.job) {
      // the session is gone: what it runs is of no use to anyone
      this.job.ctl.abort();
    }
    this.emitView();
  }

  // ------------------------------------------------------------------ settings and what it says about itself

  async saveSettings() {
    await this.store.put(SETTINGS, this.settings);
    this.refresh();
    this.emitView();
  }

  /** «Modelos que presta»: the keys it lends, or null for every model it has loaded. */
  setLend(keys) {
    this.settings.lend = Array.isArray(keys) ? [...new Set(keys.map(String))] : null;
    return this.saveSettings();
  }

  /** «Dibujos», «Quitar fondos»: the tasks it lends, or null for every one it can do. */
  setLendTasks(tasks) {
    this.settings.lendTasks = Array.isArray(tasks) ? [...new Set(tasks.filter((t) => NODE_TASKS.includes(t)))] : null;
    return this.saveSettings();
  }

  setOnlyWhenFree(on) {
    this.settings.onlyWhenFree = !!on;
    return this.saveSettings();
  }

  /** «Pausar 1 h» on the node's own screen; null resumes. */
  pauseFor(minutes) {
    this.settings.paused_until = minutes ? this.now() + Math.max(1, minutes) * 60_000 : null;
    // its user wants the computer back: the Central hears busy (and runs it itself if no token went out yet)
    if (minutes && this.job) this.job.ctl.abort(new LinkError('busy', 'paused here'));
    return this.saveSettings();
  }

  /** The node's page saw a key or the pointer (only with «Solo cuando esté libre» does it matter). */
  noteInput() {
    const was = this.lastInput;
    this.lastInput = this.now();
    if (this.settings.onlyWhenFree && this.now() - was >= INPUT_QUIET_MS) this.refresh();
  }

  /** The machine's load changed (pages/central/status.js levels). */
  setPressure(level) {
    this.pressure = ['nominal', 'fair', 'serious', 'critical'].includes(level) ? level : 'unknown';
    this.refresh();
  }

  pausedUntil() {
    const own = this.settings.paused_until && this.settings.paused_until > this.now() ? this.settings.paused_until : 0;
    const central = this.centralPausedUntil > this.now() ? this.centralPausedUntil : 0;
    return Math.max(own, central) || null;
  }

  /** Why it takes no work now, or null. */
  why() {
    if (this.pausedUntil()) return 'paused';
    if (BUSY_LOAD.includes(this.pressure)) return 'load';
    if (this.settings.onlyWhenFree && this.lastInput && this.now() - this.lastInput < INPUT_QUIET_MS) return 'input';
    return null;
  }

  async lent() {
    const caps = (await this.compute?.caps?.().catch(() => [])) ?? [];
    const lend = this.settings.lend;
    return caps
      .filter((x) => x.loaded && (!lend || lend.includes(x.key)))
      .map((x) => ({ key: String(x.key), ctx: Math.max(0, Math.min(1 << 22, (x.remoteCtx ?? x.ctx) | 0)), maxOut: Math.max(0, Math.min(1 << 16, x.maxOut | 0)) }))
      .slice(0, 16);
  }

  async tasks() {
    if (!this.compute?.mediaCaps) return [];
    const media = (await this.compute.mediaCaps().catch(() => [])) ?? [];
    const makes = (t) => (t === 'cutout' ? !!this.compute.cutout : !!this.compute.image);
    const lend = this.settings.lendTasks;
    return media.filter((x) => x.fits && NODE_TASKS.includes(x.task) && makes(x.task) && (!lend || lend.includes(x.task))).map((x) => ({ task: x.task })).slice(0, 16);
  }

  /** node.state, on every change and at most once every 5 s (contracts/node.md). One look at a time. */
  refresh() {
    this.refreshing = this.refreshing.then(() => this.look()).catch(() => {});
    return this.refreshing;
  }

  async look() {
    clearTimeout(this.wakeTimer);
    // a pause or the quiet after input ends by itself: look again then
    const until = Math.max(this.pausedUntil() ?? 0, this.settings.onlyWhenFree && this.lastInput ? this.lastInput + INPUT_QUIET_MS : 0);
    if (until > this.now()) this.wakeTimer = unref(setTimeout(() => this.refresh(), until - this.now() + 10));
    this.emitView();
    if (this.sat?.status !== 'online') return;
    const engine = this.engine();
    if (!engine) return; // without its pin the Central would not use it anyway
    const st = { t: 'node.state', free: !this.why(), pressure: this.pressure, gpu: this.gpu() === 'cpu' ? 'cpu' : 'webgpu', engine, llm: await this.lent(), media: await this.tasks() };
    const text = JSON.stringify(st);
    if (text === this.lastState) return;
    const wait = this.lastSentAt + STATE_EVERY_MS - this.now();
    if (wait > 0) {
      clearTimeout(this.stateTimer);
      this.stateTimer = unref(setTimeout(() => this.refresh(), wait));
      return;
    }
    this.lastState = text;
    this.lastSentAt = this.now();
    await this.sat.send('ctl', st).catch(() => (this.lastState = null));
  }

  /** What the node's screen shows: no counts of what it did. */
  view() {
    // Satellite.open says its first status before this.sat is set
    const r = this.sat?.rec ?? null;
    const why = this.why();
    const state = !r ? 'none' : this.sat.status !== 'online' ? 'off' : this.job ? 'working' : why === 'paused' ? 'paused' : why ? 'busy' : 'free';
    return { type: 'node', state, why, hub: r ? r.hub_name : null, paused_until: this.pausedUntil(), by_central: this.centralPausedUntil > this.now(), lend: this.settings.lend, lendTasks: this.settings.lendTasks, onlyWhenFree: this.settings.onlyWhenFree };
  }

  emitView() {
    this.onEvent(this.view());
  }

  // ------------------------------------------------------------------ the Central's words

  onWord(ch, m) {
    switch (m.t) {
      case 'node.pause':
        this.centralPausedUntil = this.now() + m.minutes * 60_000;
        if (this.job) this.job.ctl.abort();
        return this.refresh();
      case 'node.resume':
        this.centralPausedUntil = 0;
        return this.refresh();
      case 'work.llm':
        return this.runText(m);
      case 'work.task':
        // its photo's parts come right behind it, before this job can start: keep them (two jobs' worth at most)
        if (m.input) {
          this.early.set(m.wid, []);
          while (this.early.size > 2) this.early.delete(this.early.keys().next().value);
        }
        return this.runPicture(m);
      case 'work.in':
        return this.photoPart(m);
      case 'work.abort':
        if (this.job?.wid === m.wid) this.job.ctl.abort();
        return;
    }
  }

  send(m) {
    return this.sat.send('rpc', m).catch(() => {});
  }

  /** Refuse a job: it is busy, paused or lacks what was asked. Nothing starts. */
  refuse(wid, code) {
    this.early.delete(wid);
    return this.send({ t: 'work.err', wid, code });
  }

  begin(m) {
    if (this.job) return (this.refuse(m.wid, 'busy'), null);
    if (this.why() === 'paused') return (this.refuse(m.wid, 'busy'), null);
    this.job = { wid: m.wid, ctl: new AbortController(), photo: null };
    this.emitView();
    return this.job;
  }

  end(job) {
    this.early.delete(job.wid);
    if (this.job !== job) return;
    if (job.photo) {
      clearTimeout(job.photo.timer);
      job.photo.parts = [];
    }
    this.job = null;
    this.emitView();
    this.refresh();
  }

  async runText(m) {
    const model = (await this.lent()).find((x) => x.key === m.model);
    if (!model || !this.compute?.run) return this.refuse(m.wid, 'model-missing');
    const job = this.begin(m);
    if (!job) return;
    let seq = 0;
    let buf = '';
    let flushTimer = null;
    const flush = () => {
      clearTimeout(flushTimer);
      flushTimer = null;
      if (!buf) return;
      const text = buf;
      buf = '';
      this.send({ t: 'work.tok', wid: m.wid, seq: seq++, text });
    };
    try {
      await this.send({ t: 'work.ack', wid: m.wid });
      const res = await this.compute.run({
        key: model.key, system: m.system, history: m.history, maxTokens: Math.min(m.maxTokens, model.maxOut || m.maxTokens), ifFull: m.ifFull, reason: m.reason,
        signal: job.ctl.signal,
        onTok: (t) => {
          if (job.ctl.signal.aborted) return;
          buf += t;
          // the 64 KiB of one work.tok, with room for escapes
          if (buf.length > 2048) flush();
          else if (!flushTimer) flushTimer = setTimeout(flush, 25);
        },
        onPrefill: (phase) => [0, 25, 50, 75, 100].includes(phase) && this.send({ t: 'work.prefill', wid: m.wid, phase }),
      });
      if (job.ctl.signal.aborted) throw Object.assign(new Error('aborted'), { code: 'aborted' });
      flush();
      const n = (v) => Math.max(0, Math.min(1 << 24, v | 0));
      await this.send({ t: 'work.done', wid: m.wid, tokens: { in: n(res?.tokens?.in), out: n(res?.tokens?.out) } });
    } catch (e) {
      clearTimeout(flushTimer);
      await this.send({ t: 'work.err', wid: m.wid, ...errOf(e, job) });
    } finally {
      this.end(job);
    }
  }

  async runPicture(m) {
    const tasks = await this.tasks();
    if (!tasks.some((x) => x.task === m.task)) return this.refuse(m.wid, 'unavailable');
    const fromPhoto = m.task !== 'text-to-image';
    if (fromPhoto !== !!m.input) return this.refuse(m.wid, 'internal');
    const job = this.begin(m);
    if (!job) return;
    try {
      await this.send({ t: 'work.ack', wid: m.wid });
      const photo = fromPhoto ? await this.photoOf(job, m.input) : null;
      const onProgress = (p) => Number.isSafeInteger(p?.step) && Number.isSafeInteger(p?.steps) && p.steps > 0 && !job.ctl.signal.aborted
        && this.send({ t: 'work.progress', wid: m.wid, step: Math.max(0, Math.min(p.step, p.steps, 1000)), steps: Math.min(p.steps, 1000) });
      const signal = job.ctl.signal;
      const res = m.task === 'cutout'
        ? await this.compute.cutout({ image: photo, signal, onProgress })
        : await this.compute.image({ prompt: m.prompt, ...(m.seed != null ? { seed: m.seed } : {}), ...(m.quick ? { quick: true } : {}), ...(photo ? { image: photo, strength: m.strength ?? 0.6 } : {}), signal, onProgress });
      if (signal.aborted) throw Object.assign(new Error('aborted'), { code: 'aborted' });
      const bytes = res?.bytes instanceof Uint8Array ? res.bytes : res?.png instanceof Uint8Array ? res.png : null;
      const mime = res?.bytes instanceof Uint8Array ? res.mime : 'image/png';
      const side = (v) => Number.isSafeInteger(v) && v >= 1 && v <= 2048;
      if (!bytes || mime !== 'image/png' || bytes.length > MAX_PICTURE || !side(res.width) || !side(res.height)) throw Object.assign(new Error('bad result'), { code: 'internal' });
      for (let off = 0, seq = 0; off < bytes.length; off += PART, seq++) await this.sat.send('rpc', { t: 'work.part', wid: m.wid, seq, data: b64url(bytes.subarray(off, off + PART)) });
      await this.sat.send('rpc', { t: 'work.made', wid: m.wid, mime: 'image/png', size: bytes.length, sha256: b64url(await sha256(bytes)), width: res.width, height: res.height });
    } catch (e) {
      await this.send({ t: 'work.err', wid: m.wid, ...errOf(e, job) });
    } finally {
      this.end(job);
    }
  }

  /** The photo of a job, from its work.in parts: in order, within 30 s, the declared size, sha256, kind and sides. */
  photoOf(job, meta) {
    return new Promise((resolve, reject) => {
      const fail = () => reject(Object.assign(new Error('photo'), { code: 'internal' }));
      job.photo = { meta, parts: [], size: 0, resolve, fail, timer: setTimeout(fail, PHOTO_WAIT_MS) };
      job.ctl.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'aborted' })), { once: true });
      const early = this.early.get(job.wid) ?? [];
      this.early.delete(job.wid);
      for (const m of early) this.photoPart(m);
    });
  }

  async photoPart(m) {
    const job = this.job;
    const up = job && job.wid === m.wid ? job.photo : null;
    if (!up) {
      // its job has not reached the photo yet: keep the part, if this job's photo is awaited at all
      const early = this.early.get(m.wid);
      if (early && early.length < 16) early.push(m);
      return;
    }
    const part = b64urlDecode(m.data);
    if (m.seq !== up.parts.length || up.size + part.length > up.meta.size) return up.fail();
    up.size += part.length;
    up.parts.push(part);
    if (up.size < up.meta.size) return;
    clearTimeout(up.timer);
    const bytes = new Uint8Array(up.size);
    let off = 0;
    for (const x of up.parts) (bytes.set(x, off), (off += x.length));
    up.parts = [];
    const shape = photoShape(bytes);
    if (b64url(await sha256(bytes)) !== up.meta.sha256 || !shape || shape.mime !== up.meta.mime || shape.width !== up.meta.width || shape.height !== up.meta.height) return up.fail();
    up.resolve({ mime: shape.mime, bytes, width: shape.width, height: shape.height });
  }

  /** «Dejar de ayudar»: tell the Central if it is there, and forget it here. */
  async leave() {
    if (this.job) this.job.ctl.abort();
    await this.sat.send('ctl', { t: 'bye', code: 'left' }).catch(() => {});
    await this.sat.wipe('forget');
    this.settings.paused_until = null;
    this.centralPausedUntil = 0;
    await this.saveSettings();
  }

  close() {
    clearTimeout(this.stateTimer);
    clearTimeout(this.wakeTimer);
    if (this.job) this.job.ctl.abort();
    this.sat.close();
  }
}

/** The Central's knock on a «Con mi móvil» picture: its 16-byte fingerprint, or null for anything else. */
function knockOf(frame) {
  try {
    const k = dec(unpad(frame, RV_FRAME));
    if (!k || k.t !== NODE_INTRO_KNOCK || k.v !== 1 || typeof k.hfp !== 'string' || Object.keys(k).length !== 3) return null;
    return b64urlDecode(k.hfp, 16);
  } catch {
    return null;
  }
}

/**
 * The Central's frames on one mailbox conversation, as the subscriber sees them (deliveries with one rcorr), shaped like
 * RvClient.conversation() for Satellite.pairOn: send() answers on that rcorr, next() takes the next delivery.
 */
function replyConv(rv, rcorr) {
  const queue = [];
  const waiters = [];
  return {
    rcorr,
    push: (f) => (waiters.length ? waiters.shift().resolve(f) : queue.push(f)),
    conv: {
      send: (f) => rv.reply(rcorr, f),
      next: (ms = 15_000) => {
        if (queue.length) return Promise.resolve(queue.shift());
        return new Promise((resolve, reject) => {
          const w = { resolve: (f) => (clearTimeout(t), resolve(f)), reject };
          const t = unref(setTimeout(() => {
            const i = waiters.indexOf(w);
            if (i >= 0) waiters.splice(i, 1);
            reject(new LinkError('link-fail', 'La Central no responde.'));
          }, ms));
          waiters.push(w);
        });
      },
      close: () => {},
    },
  };
}

/** A look ahead never keeps a process alive (node tests); a browser's timers have no unref. */
function unref(t) {
  t?.unref?.();
  return t;
}

/** A failure on this computer, as the closed codes of work.err. */
function errOf(e, job) {
  if (job.ctl.signal.reason?.code === 'busy') return { code: 'busy' }; // paused on this computer
  if (job.ctl.signal.aborted || e?.code === 'aborted' || e?.name === 'AbortError') return { code: 'aborted' };
  if (e?.code === 'busy' || e?.name === 'BusyError') return { code: 'busy' };
  if (e?.code === 'model-missing') return { code: 'model-missing' };
  if (e?.code === 'context-full' || e?.name === 'ContextFull') {
    const n = (v) => Math.max(0, Math.min(1 << 24, v | 0));
    return { code: 'context-full', promptTokens: n(e.promptTokens), contextTokens: n(e.contextTokens), answerTokens: n(e.answerTokens) };
  }
  if (e instanceof LinkError && e.code === 'unavailable') return { code: 'unavailable' };
  return { code: 'internal' };
}
