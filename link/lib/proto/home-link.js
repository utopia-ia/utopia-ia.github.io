// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Central to Central (002 contracts/central-home.md): this Central registered under its home id, the calls it takes and
// the calls it makes. Through the relay of mb.elffuss.com (mb/relay.mjs), which splices bytes; between the two Centrals,
// Noise XKhfs (SECURITY.md §16): the caller pins the other's static from the person card, and says its own in msg3,
// already post-quantum. Inside, mailbox requests one way and their replies the other (people/home/wire.js).
//
//   const link = new HomeLink({ ws, keys, serve, onUp })
//   link.start() / link.stop()
//   await link.call({ hid, static, kem }, requestBytes)    the reply's bytes, or LinkError 'offline'
//   serve(callerStaticHex, requestBytes)                   → reply bytes; a throw ends that caller's stream
//   admit(callerStaticHex)                                 → whether this Central is connected with that one: any other
//                                                          is hung up on as soon as it has said who it is

import { LinkError, concat, toHex } from '../core/bytes.js';
import { Handshake, XKhfs, hybridSuite } from '../core/noise.js';
import { P256 } from '../core/primitives.js';
import { RvHomeAnswerer, homeId, rvHomeLabel } from '../core/rvhome.js';
import { RELAY, frame, parse } from '../people/home/relay-wire.js';

const PATTERN = Uint8Array.of(0x01); // XKhfs; 0x02 is kept for a device without a Central
const CHUNK = 32 * 1024;
const MAX_MESSAGE = 160 * 1024; // the largest envelope (128 KiB) in a request, and room
const HANDSHAKE_MS = 5000;
const CALL_MS = 10_000;
const IDLE_MS = 60_000;
const PING_MS = 30_000;
const MAX_SHAKING = 8;
const MAX_STREAMS = 32;
const PER_CENTRAL = 2; // one is all a Central uses; the other, one that a cut left behind
const RETRY_MS = [1000, 5000, 15_000, 60_000, 180_000];
const EMPTY = new Uint8Array(0);

const prologue = (hid) => concat(rvHomeLabel('stream'), PATTERN, hid);
const offline = () => new LinkError('offline', 'that Central is not connected');

/** A card's Central, checked: the home id is the hash of the two keys, so a swapped static cannot pass for it. */
export async function checkHome(to) {
  if (toHex(await homeId(to.static, to.kem)) !== toHex(to.hid)) throw new LinkError('identity', 'the home id does not match its keys');
  return to;
}

/** One stream over a pipe { send(bytes), close() }: the handshake, then messages both ways, each in one or more chunks. */
class Stream {
  constructor(pipe, { onMessage, onClose }) {
    Object.assign(this, { pipe, onMessage, onClose, session: null, parts: [], size: 0, closed: false });
    this.in = Promise.resolve();
    this.out = Promise.resolve();
  }

  /** A message of the pipe. Handled in order; anything that does not open ends the stream. */
  take(b) {
    this.in = this.in.then(async () => {
      if (this.closed) return;
      try {
        if (!this.session) return void (await this.shake(b));
        const pt = await this.session.recv.decrypt(b);
        if (!pt.length || pt[0] > 1) throw new LinkError('protocol', 'flags');
        this.size += pt.length - 1;
        if (this.size > MAX_MESSAGE) throw new LinkError('protocol', 'too long');
        this.parts.push(pt.subarray(1));
        if (pt[0]) return;
        const m = concat(...this.parts);
        this.parts = [];
        this.size = 0;
        await this.onMessage(m);
      } catch (e) {
        this.end(e);
      }
    });
    return this.in;
  }

  send(m) {
    if (m.length > MAX_MESSAGE) return Promise.reject(new LinkError('range', 'too long'));
    const run = this.out.then(async () => {
      for (let o = 0; o < m.length || o === 0; o += CHUNK) {
        if (this.closed) throw offline();
        const last = o + CHUNK >= m.length;
        this.pipe.send(await this.session.send.encrypt(concat(Uint8Array.of(last ? 0 : 1), m.subarray(o, o + CHUNK))));
      }
    });
    this.out = run.catch(() => {});
    return run;
  }

  end(why) {
    if (this.closed) return;
    this.closed = true;
    if (!this.session) this.hs?.fail();
    this.pipe.close();
    this.onClose?.(why);
  }
}

export class HomeLink {
  /**
   * @param o.ws     (path) => WebSocket to the relay: '/v1/home', '/v1/to'
   * @param o.keys   { staticKey: {privateKey, publicKey}, kemKey, hid }
   * @param o.serve  async (callerStaticHex, bytes) => bytes
   * @param o.admit  (callerStaticHex) => bool: called once per caller, when its handshake has proved its key
   * @param o.onUp   (bool) => void: registered at the relay, or not
   * @param o.kem    ML-KEM (tests)
   */
  constructor({ ws, keys, serve, admit = () => true, onUp = () => {}, now = () => Date.now(), retryMs = RETRY_MS, callMs = CALL_MS, idleMs = IDLE_MS }) {
    Object.assign(this, { ws, keys, serve, admit, onUp, now, retryMs, callMs, idleMs });
    this.suite = hybridSuite(P256);
    this.answerer = new RvHomeAnswerer({ staticKey: keys.staticKey, kemKey: keys.kemKey }, { now });
    this.taken = new Map(); // sid -> stream of a Central that called
    this.made = new Map(); // hid hex -> the call to that Central, or the promise of it
    this.up = false;
    this.tries = 0;
    this.stopped = true;
  }

  // ------------------------------------------------------------------ being called

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.register();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.sock?.close();
    for (const c of this.made.values()) c.stream?.end();
  }

  register() {
    if (this.stopped) return;
    try {
      this.answerer.register();
    } catch {
      return this.again(); // its hourly budget (SECURITY.md §17): it waits
    }
    const sock = (this.sock = this.ws('/v1/home'));
    sock.binaryType = 'arraybuffer';
    let ping = null;
    const down = () => {
      if (this.sock !== sock) return;
      this.sock = null;
      clearInterval(ping);
      for (const s of [...this.taken.values()]) s.end();
      this.taken.clear();
      if (this.up) this.onUp((this.up = false));
      this.again();
    };
    sock.onopen = () => sock.send(frame(RELAY.REG, { hid: this.keys.hid, static: this.keys.staticKey.publicKey, kem: this.keys.kemPub }));
    sock.onclose = down;
    sock.onerror = () => {};
    sock.onmessage = async (e) => {
      const m = parse(new Uint8Array(e.data), { withSid: true });
      if (!m) return sock.close();
      sock.heard = this.now();
      if (m.op === RELAY.CHAL) {
        try {
          sock.send(frame(RELAY.ANS, { tag: await this.answerer.answer(m) }));
        } catch {
          sock.close();
        }
      } else if (m.op === RELAY.READY) {
        this.tries = 0;
        this.up = true;
        this.onUp(true);
        ping = setInterval(() => {
          // no answer to the last one: the network changed under it, and the socket would not say so for minutes
          if (this.now() - sock.heard > 2.5 * PING_MS) return (sock.close(), down());
          sock.send(frame(RELAY.PING));
        }, PING_MS);
        ping.unref?.();
      } else if (m.op === RELAY.OPEN) this.accept(sock, m.sid);
      else if (m.op === RELAY.DATA) this.taken.get(m.sid)?.take(m.data);
      else if (m.op === RELAY.END) {
        const s = this.taken.get(m.sid);
        this.taken.delete(m.sid);
        s?.end();
      }
    };
  }

  again() {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.register(), this.retryMs[Math.min(this.tries++, this.retryMs.length - 1)]);
    this.timer.unref?.();
  }

  /** No longer connected with that Central: whatever is open with it, either way, ends now. */
  cut(hidHex, staticHex) {
    this.made.get(hidHex)?.stream?.end();
    for (const s of [...this.taken.values()]) if (s.who === staticHex) s.end();
  }

  /** The network came back (or the page woke up): now, not at the end of the wait. */
  nudge() {
    if (this.stopped || this.sock) return;
    this.tries = 0;
    clearTimeout(this.timer);
    this.register();
  }

  accept(sock, sid) {
    const pipe = {
      send: (b) => sock.readyState === 1 && sock.send(frame(RELAY.DATA, { sid, data: b })),
      close: () => {
        if (this.taken.delete(sid) && sock.readyState === 1) sock.send(frame(RELAY.END, { sid }));
      },
    };
    const shaking = [...this.taken.values()].filter((s) => !s.session).length;
    let idle = null;
    let limit = null;
    const s = new Stream(pipe, {
      onMessage: async (m) => {
        clearTimeout(idle);
        await s.send(await this.serve(s.who, m));
        idle = setTimeout(() => s.end(), 2 * this.idleMs); // the caller closes first (idleMs)
        idle.unref?.();
      },
      onClose: () => (clearTimeout(idle), clearTimeout(limit)),
    });
    this.taken.set(sid, s);
    if (this.taken.size > MAX_STREAMS || shaking >= MAX_SHAKING) return s.end();
    limit = setTimeout(() => !s.session && s.end(), HANDSHAKE_MS);
    limit.unref?.();
    let step = 0;
    s.shake = async (b) => {
      if (step === 0) {
        if (b[0] !== PATTERN[0]) throw new LinkError('protocol', 'pattern');
        step = 1;
        s.hs = await Handshake.create({ pattern: XKhfs, suite: this.suite, initiator: false, prologue: prologue(this.keys.hid), s: this.keys.staticKey });
        if ((await s.hs.readMessage(b.subarray(1))).length) throw new LinkError('protocol', 'msg1 is empty');
        return pipe.send(await s.hs.writeMessage(EMPTY));
      }
      await s.hs.readMessage(b);
      s.who = toHex(s.hs.remoteStatic());
      if (!this.admit(s.who)) throw new LinkError('denied', 'not a Central this one is connected with');
      s.session = s.hs.session;
      // the newest answers: one Central never holds the places of the rest
      const same = [...this.taken.values()].filter((x) => x !== s && x.who === s.who);
      if (same.length >= PER_CENTRAL) same[0].end();
      idle = setTimeout(() => s.end(), 2 * this.idleMs);
      idle.unref?.();
    };
  }

  // ------------------------------------------------------------------ calling

  /** Only the handshake: that Central sees who is there. The next request finds the stream open. */
  async greet(to) {
    await (await this.line(to)).ready;
  }

  /** The stream to that Central, open or being opened. */
  async line(to) {
    await checkHome(to);
    const key = toHex(to.hid);
    let c = this.made.get(key);
    if (!c) {
      c = { chain: Promise.resolve(), stream: null, wait: null };
      this.made.set(key, c);
      c.ready = this.dial(to, c);
      c.ready.catch(() => this.made.get(key) === c && this.made.delete(key));
      c.gone = () => this.made.get(key) === c && this.made.delete(key);
    }
    return c;
  }

  /** One request to that Central and its reply. The stream stays open for the next ones, one at a time. */
  async call(to, request) {
    const c = await this.line(to);
    await c.ready;
    const run = c.chain.then(() => new Promise((resolve, reject) => {
      if (c.stream.closed) return reject(offline());
      clearTimeout(c.idle);
      const t = setTimeout(() => c.stream.end(), this.callMs);
      c.wait = {
        resolve: (b) => {
          clearTimeout(t);
          c.wait = null;
          c.idle = setTimeout(() => c.stream.end(), this.idleMs);
          c.idle.unref?.();
          resolve(b);
        },
        reject: () => (clearTimeout(t), reject(offline())),
      };
      c.stream.send(request).catch(() => {});
    }));
    c.chain = run.catch(() => {});
    return run;
  }

  dial(to, c) {
    return new Promise((resolve, reject) => {
      const sock = this.ws('/v1/to');
      sock.binaryType = 'arraybuffer';
      const s = (c.stream = new Stream({ send: (b) => sock.readyState === 1 && sock.send(frame(RELAY.DATA, { data: b })), close: () => sock.close() }, {
        onMessage: (m) => (c.wait ? c.wait.resolve(m) : s.end()),
        onClose: () => {
          clearTimeout(limit);
          clearTimeout(c.idle);
          c.gone?.();
          c.wait?.reject();
          reject(offline());
        },
      }));
      const limit = setTimeout(() => !s.session && s.end(), 2 * HANDSHAKE_MS);
      s.shake = async (b) => {
        if ((await s.hs.readMessage(b)).length) throw new LinkError('protocol', 'msg2 is empty');
        s.pipe.send(await s.hs.writeMessage(EMPTY));
        s.session = s.hs.session;
        clearTimeout(limit);
        c.idle = setTimeout(() => s.end(), this.idleMs);
        c.idle.unref?.();
        resolve();
      };
      sock.onopen = () => sock.send(frame(RELAY.TO, { hid: to.hid }));
      sock.onclose = () => s.end();
      sock.onerror = () => {};
      sock.onmessage = (e) => {
        const m = parse(new Uint8Array(e.data));
        if (m?.op === RELAY.DATA && s.hs) return s.take(m.data);
        if (m?.op !== RELAY.OPENED || s.hs || s.opened) return s.end();
        s.opened = true;
        s.in = s.in.then(async () => {
          s.hs = await Handshake.create({ pattern: XKhfs, suite: this.suite, initiator: true, prologue: prologue(to.hid), s: this.keys.staticKey, rs: to.static });
          s.pipe.send(concat(PATTERN, await s.hs.writeMessage(EMPTY)));
        }).catch((err) => s.end(err));
      };
    });
  }
}
