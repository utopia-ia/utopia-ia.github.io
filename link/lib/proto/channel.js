// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// The inner channel over the three DataChannels (§8.1-§8.5). DTLS is a dumb
// pipe: every DataChannel message is one AES-GCM ciphertext under the
// per-channel, per-direction key from the core (implicit counter: any drop,
// repeat, reorder, reflection or cross-channel message fails and closes the
// session). Inside: the §8.4 header, fragmentation and reassembly with the
// §8.5 rules, then canonical JSON validated against the closed schemas.
//
// A DataChannel-like object needs: send(Uint8Array), onmessage = (Uint8Array)
// => void, onclose = () => void, close(), bufferedAmount, and optionally
// bufferedAmountLowThreshold + onbufferedamountlow for backpressure.

import { LinkError } from '../core/bytes.js';
import { channelCiphers } from '../core/session.js';
import { ByteBudget, Reassembler, fragment } from '../core/framing.js';
import { checkRole, validate } from './schemas.js';
import { dec, enc } from './common.js';

const JSON_TYPE = 1;
const TYPES = {
  ctl: new Map([[JSON_TYPE, { name: 'json', max: 64 * 1024 }]]),
  rpc: new Map([[JSON_TYPE, { name: 'json', max: 512 * 1024 }]]),
};
const HIGH_WATER = 4 * 1024 * 1024; // §8.2
const LOW_WATER = 1024 * 1024;

export class SecureChannel {
  /**
   * @param o.session   finished Noise session (core Handshake#session)
   * @param o.dcs       { ctl, rpc } DataChannel-likes
   * @param o.role      'S' (satellite) or 'H' (hub): what we are; we accept the other side's messages
   * @param o.onMessage (ch, msg) => void
   * @param o.onClose   (code) => void   called once, on violation, AEAD failure or transport close
   * @param o.peerRole  on the hub: the satellite's role ('device' | 'node'); what it sends is checked against
   *                    ROLE_WORDS and what the hub sends it against ROLE_HEARS
   * @param o.ownRole   on a satellite that knows its role: what it hears is checked against ROLE_HEARS, what it
   *                    sends against ROLE_WORDS
   */
  static async create({ session, dcs, role, onMessage, onClose, maxDcMessage = 64 * 1024, peerRole = null, ownRole = null }) {
    const c = new SecureChannel();
    c.role = role;
    c.peer = role === 'S' ? 'H' : 'S';
    c.peerRole = peerRole;
    c.ownRole = ownRole;
    // the satellite's role, whichever side this is; and who sends what we receive
    c.satRole = role === 'H' ? peerRole : ownRole;
    c.ciphers = await channelCiphers(session);
    c.dcs = dcs;
    c.onMessage = onMessage;
    c.onClose = onClose;
    c.max = maxDcMessage;
    c.closed = false;
    c.nextStream = { ctl: 1, rpc: 1 };
    c.sendChain = { ctl: Promise.resolve(), rpc: Promise.resolve() };
    c.recvChain = { ctl: Promise.resolve(), rpc: Promise.resolve() };
    const budget = new ByteBudget(2 * 1024 * 1024);
    c.reasm = {
      ctl: new Reassembler({ types: TYPES.ctl, budget }),
      rpc: new Reassembler({ types: TYPES.rpc, budget }),
    };
    for (const ch of ['ctl', 'rpc']) {
      const dc = dcs[ch];
      dc.onmessage = (b) => c.receive(ch, b);
      // Messages already received are processed before the session is declared closed.
      dc.onclose = () => Promise.all(Object.values(c.recvChain)).then(() => c.shut('transport'));
    }
    return c;
  }

  receive(ch, b) {
    if (this.closed) return;
    this.recvChain[ch] = this.recvChain[ch].then(async () => {
      if (this.closed) return;
      try {
        const pt = await this.ciphers[ch].recv.decrypt(b);
        const done = this.reasm[ch].push(pt);
        if (!done) return;
        const m = validate(ch, this.peer, dec(done.payload));
        if (this.satRole) checkRole(ch, this.satRole, m, this.peer);
        const r = this.onMessage(ch, m);
        // An async handler whose answer finds the session shut ends with the session, which onClose already handled:
        // that rejection is not left unhandled. Any other failure of the handler stays an error.
        r?.catch?.((e) => {
          if (e?.code !== 'closed') throw e;
        });
      } catch (e) {
        this.shut(e?.code === 'decrypt' ? 'aead' : 'protocol', e);
      }
    });
  }

  /** Send one JSON message on `ctl` or `rpc`. Resolves when handed to the DataChannel. */
  send(ch, m) {
    if (this.closed) return Promise.reject(new LinkError('closed', 'session closed'));
    validate(ch, this.role, m); // never send what the peer must refuse
    if (this.satRole) checkRole(ch, this.satRole, m, this.role); // nor a node's word to a phone, or a phone's to a node
    const stream = this.nextStream[ch]++;
    const frames = fragment({ type: JSON_TYPE, stream, payload: enc(m), maxMessage: this.max });
    const run = async () => {
      for (const f of frames) {
        if (this.closed) throw new LinkError('closed', 'session closed');
        const ct = await this.ciphers[ch].send.encrypt(f);
        const dc = this.dcs[ch];
        if (dc.bufferedAmount > HIGH_WATER) await this.drain(dc);
        // The DataChannel refuses a send only once it is closing (frames fit, the buffer is drained), before its
        // onclose has shut this session: the same end of the session as the check above.
        try {
          dc.send(ct);
        } catch {
          throw new LinkError('closed', 'session closed');
        }
      }
    };
    const p = this.sendChain[ch].then(run);
    this.sendChain[ch] = p.catch(() => {});
    return p;
  }

  drain(dc) {
    return new Promise((resolve) => {
      dc.bufferedAmountLowThreshold = LOW_WATER;
      const prev = dc.onbufferedamountlow;
      dc.onbufferedamountlow = () => {
        dc.onbufferedamountlow = prev;
        resolve();
      };
    });
  }

  shut(code, err) {
    if (this.closed) return;
    this.closed = true;
    for (const dc of Object.values(this.dcs)) {
      try {
        dc.close();
      } catch {
        /* gone */
      }
    }
    this.onClose?.(code, err);
  }
}
