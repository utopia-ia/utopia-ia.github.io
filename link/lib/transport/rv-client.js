// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Client of the rendezvous mailbox (rv/wire.js), for the Central and the
// satellite frame (and Node tests: Node 22+ has a global WebSocket). The
// mailbox is blind and untrusted: everything that comes out of it goes
// straight to the Noise core, which drops anything that is not ours.

import { EV, OP, SUB_NO, decode, encode } from '../rv/wire.js';

const sha256 = async (b) => new Uint8Array(await crypto.subtle.digest('SHA-256', b));
const key = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

export class RvError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'RvError';
    this.code = code;
  }
}

export class RvClient {
  constructor(url, { WebSocketImpl = globalThis.WebSocket, inst } = {}) {
    this.url = url;
    this.WS = WebSocketImpl;
    this.inst = inst ?? crypto.getRandomValues(new Uint8Array(16));
    this.ws = null;
    this.subWaiters = new Map(); // idhex -> {resolve, reject}
    this.convs = new Map(); // corr -> conversation
    this.nextCorr = 1;
    this.onDeliver = null; // (id, rcorr, frame) => void
    this.onConflict = null; // (id, inst) => void
    this.onClose = null;
    this.closed = false;
  }

  open() {
    if (this.opening) return this.opening;
    this.opening = new Promise((resolve, reject) => {
      const ws = new this.WS(this.url);
      ws.binaryType = 'arraybuffer';
      this.ws = ws;
      ws.onopen = () => resolve(this);
      ws.onerror = () => reject(new RvError('rv-down', 'mailbox unreachable'));
      ws.onclose = () => {
        this.closed = true;
        reject(new RvError('rv-down', 'mailbox closed'));
        for (const w of this.subWaiters.values()) w.reject(new RvError('rv-down'));
        this.subWaiters.clear();
        for (const c of this.convs.values()) c.fail(new RvError('rv-down', 'mailbox closed'));
        this.convs.clear();
        this.onClose?.();
      };
      ws.onmessage = (e) => this.onMessage(new Uint8Array(e.data));
    });
    return this.opening;
  }

  onMessage(b) {
    const m = decode(b);
    if (!m) return;
    switch (m.op) {
      case EV.SUB_OK:
      case EV.SUB_NO: {
        const w = this.subWaiters.get(key(m.id));
        if (!w) return;
        this.subWaiters.delete(key(m.id));
        if (m.op === EV.SUB_OK) w.resolve(m.id);
        else w.reject(new RvError(m.code === SUB_NO.CONFLICT ? 'conflict' : 'limit'));
        return;
      }
      case EV.DELIVER:
        return this.onDeliver?.(m.id, m.rcorr, m.frame);
      case EV.REPLIED:
        return this.convs.get(m.corr)?.push(m.frame);
      case EV.AWAY:
        return this.convs.get(m.corr)?.fail(new RvError('away', 'no answer from the Central'));
      case EV.CONFLICT:
        return this.onConflict?.(m.id, m.inst);
    }
  }

  send(b) {
    if (!this.ws || this.ws.readyState !== 1) throw new RvError('rv-down', 'mailbox not open');
    this.ws.send(b);
  }

  /** Subscribe with a preimage token; resolves with the 16-byte id. */
  async sub(tok, { pairing = false } = {}) {
    const id = (await sha256(tok)).slice(0, 16);
    const p = new Promise((resolve, reject) => this.subWaiters.set(key(id), { resolve, reject }));
    this.send(encode(pairing ? OP.SUBPAIR : OP.SUB, tok, this.inst));
    return p;
  }

  unsub(id) {
    try {
      this.send(encode(OP.UNSUB, id));
    } catch {
      /* closed */
    }
  }

  reply(rcorr, frame) {
    this.send(encode(OP.REPLY, rcorr, frame));
  }

  /** A conversation with whoever listens on `id`: send() frames, next() awaits each reply. */
  conversation(id) {
    const corr = this.nextCorr++;
    const queue = [];
    const waiters = [];
    let error = null;
    const conv = {
      corr,
      push: (f) => (waiters.length ? waiters.shift().resolve(f) : queue.push(f)),
      fail: (e) => {
        error = e;
        while (waiters.length) waiters.shift().reject(e);
        this.convs.delete(corr);
      },
      send: (frame) => {
        if (error) throw error;
        this.send(encode(OP.SEND, id, corr, frame));
      },
      next: (timeoutMs = 15_000) => {
        if (queue.length) return Promise.resolve(queue.shift());
        if (error) return Promise.reject(error);
        return new Promise((resolve, reject) => {
          const w = { resolve: (f) => (clearTimeout(t), resolve(f)), reject: (e) => (clearTimeout(t), reject(e)) };
          const t = setTimeout(() => {
            const i = waiters.indexOf(w);
            if (i >= 0) waiters.splice(i, 1);
            reject(new RvError('timeout', 'the Central did not answer'));
          }, timeoutMs);
          waiters.push(w);
        });
      },
      close: () => this.convs.delete(corr),
    };
    this.convs.set(corr, conv);
    return conv;
  }

  close() {
    this.closed = true;
    try {
      this.ws?.close();
    } catch {
      /* gone */
    }
  }
}
