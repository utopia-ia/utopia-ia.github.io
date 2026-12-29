// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// A device's messages through its own Central (002 contracts/central-home.md), for the chat: the same owner of an inbox
// as at mb (transport-mb.js MbOwner), carried by Link's encrypted session instead of a socket; and what goes to a
// contact who has a Central: handed to one's own, which keeps it and delivers it.
//
//   const central = createCentral(link.people)        client/link-client.js, or proto/people.js in a test
//   central.can                                       its Central offers it, and is connected now
//   await central.home()                              { hid, static, kem }, for the person card (home.centrals)
//   const owner = await central.owner()               MbOwner: open, capsAdd, fetch, ack, watch, ondeposit, onclose…
//   await central.drop(to, inboxId, cap, envelope, { notify, mb })     resolves once one's own Central has it on disk
//   await central.take(to, inboxId, cap, deviceId)    a contact's prekey bundle, from their Central
//
// The Central is as blind and as untrusted as mb: whatever comes from it goes to envelope.open and session.openEnvelope.

import { b64url, b64urlDecode, isBytes } from '../core/bytes.js';
import { OP, decodeReply, encodeRequest } from './home/wire.js';
import { MbError, MbOwner, MbSender } from './transport-mb.js';

/** The connection MbOwner and MbSender speak through: one request at a time over `carry(bytes) → bytes`. */
class Carried {
  constructor(carry) {
    this.carry = carry;
    this.corr = 0;
    this.chain = Promise.resolve();
    this.closed = false;
    this.ended = false;
    this.ondeposit = null;
    this.onlive = null;
    this.onclose = null;
  }

  async open() {
    if (this.ended) throw new MbError('down', 'closed');
    this.closed = false;
    return this;
  }

  call(op, fields) {
    const run = this.chain.then(async () => {
      if (this.closed) throw new MbError('down', 'the Central is not connected');
      this.corr = (this.corr % 0xfffffffe) + 1;
      const corr = this.corr;
      let m;
      try {
        m = decodeReply(await this.carry(encodeRequest(op, corr, fields)), () => op);
      } catch (e) {
        // `code` as the Central gave it: 'denied', 'full', 'limit', 'offline'; anything else is the connection
        throw new MbError(['denied', 'full', 'limit', 'offline'].includes(e?.code) ? e.code : 'down', e?.message);
      }
      if (m.kind === 'no') throw new MbError('no', 'refused');
      return m;
    });
    this.chain = run.catch(() => {});
    return run;
  }

  /** An event of a watched inbox (people.ev). */
  event(b) {
    let m;
    try {
      m = decodeReply(b, () => 0);
    } catch {
      return; // not ours to understand: dropped
    }
    if (m.kind === 'deposit') this.ondeposit?.(m);
    else if (m.kind === 'live') this.onlive?.(m);
  }

  gone() {
    if (this.closed) return;
    this.closed = true;
    this.onclose?.();
  }

  async close() {
    this.ended = true;
    this.closed = true;
  }
}

/** A contact's Central as their card names it, base64url as it goes on the wire. */
function home64(h) {
  const f = (v, n) => (isBytes(v) ? b64url(v) : b64url(b64urlDecode(v, n)));
  return { hid: f(h.hid, 32), static: f(h.static, 65), kem: f(h.kem, 1184) };
}

/**
 * @param link { can, home(), own(b), ask(to, b), out(to, b, { mb }), forward(inbox, cap), met(id), on(fn) }: `on` gives
 *             { type: 'ev', b } | { type: 'lost', id, how } | { type: 'meet', … } | { type: 'can', can }
 */
export function createCentral(link) {
  let conn = null;
  const listeners = new Set();
  link.on((e) => {
    if (e.type === 'ev') conn?.event(e.b);
    else {
      if (e.type === 'can' && !e.can) conn?.gone();
      for (const fn of [...listeners]) fn(e);
    }
  });
  const need = () => {
    if (!link.can) throw new MbError('down', 'the Central is not connected');
  };
  return {
    get can() {
      return !!link.can;
    },
    /** 'lost' (an envelope that will not arrive), 'meet' (somebody with a Central of their own), 'can'. */
    on(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    async home() {
      need();
      return link.home();
    },
    async owner() {
      need();
      conn = new Carried((b) => link.own(b));
      // no proof of work: the Central knows its devices
      return new MbOwner(conn, async () => ({ open: 0 }));
    },
    async drop(to, inboxId, cap, envelope, { notify = false, mb = false } = {}) {
      need();
      await link.out(home64(to), encodeRequest(OP.DROP, 1, { inbox: inboxId, cap, notify: notify ? 1 : 0, env: envelope }), { mb });
    },
    async take(to, inboxId, cap, deviceId) {
      need();
      const t = home64(to);
      return new MbSender(new Carried((b) => link.ask(t, b))).take(inboxId, cap, deviceId);
    },
    /** Let the Central wake this device through its inbox at mb: the cap must be a `forward` one there. */
    async forward(inboxId, cap) {
      need();
      await link.forward(inboxId, cap);
    },
    met: (id) => link.met(id),
  };
}
