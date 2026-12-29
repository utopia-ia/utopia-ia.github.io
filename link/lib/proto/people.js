// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// A device's messages at its Central (002 contracts/central-home.md): the device's side of proto/people-home.js, apart
// from sat.js, which only hands it the answers. It carries frames of the mailbox wire and opens none: what is inside
// belongs to the product (people/transport-central.js).

import { LinkError, b64url, b64urlDecode } from '../core/bytes.js';
import { PEOPLE_CODES } from './schemas.js';

export const PEOPLE_SCOPE = 'people.home';
const ANSWER_MS = 30_000;
const ANSWERS = new Set(['people.at', 'people.re', 'people.kept']);

export class People {
  constructor(sat) {
    this.sat = sat;
  }

  /**
   * The Central said this device's messages may wait there (caps.scopes), and it is connected now. Never one where this
   * device is a guest: its messages stay with its person's own.
   */
  get can() {
    return !!this.sat.session && !this.sat.rec?.guest && !!this.sat.rec?.caps?.scopes?.includes(PEOPLE_SCOPE);
  }

  /** This Central as a person card names it: { hid, static, kem }, base64url. */
  async home() {
    return (await this.call({ t: 'people.home' })).home;
  }

  /** One owner operation on this device's inbox there: the request's bytes → the reply's. */
  async own(b) {
    return b64urlDecode((await this.call({ t: 'people.own', b: b64url(b) })).b);
  }

  /** A `take` or `card.get` at another Central, one this device's own is connected with. */
  async ask(to, b) {
    return b64urlDecode((await this.call({ t: 'people.ask', to, b: b64url(b) })).b);
  }

  /** A `drop` for another Central, one its own is connected with: resolves once this device's own Central has it on disk. `mb`: the inbox is there too. */
  async out(to, b, { mb = false } = {}) {
    await this.call({ t: 'people.out', to, b: b64url(b), ...(mb ? { mb: true } : {}) });
  }

  /** The cap with which the Central leaves this device's envelopes at its mb inbox, which wakes the phone. */
  async forward(inbox, cap) {
    await this.call({ t: 'people.fwd', inbox: b64url(inbox), cap: b64url(cap) });
  }

  /** The contact invitation `id` is taken: the Central forgets it. */
  met(id) {
    if (this.can) this.sat.session.channel.send('rpc', { t: 'people.met', id }).catch(() => {});
  }

  async call(m) {
    if (!this.sat.session) throw new LinkError('hub-gone', 'Tu Central no está conectada.');
    if (!this.can) throw new LinkError('denied', 'Tu Central no guarda mensajes de este aparato.');
    let t;
    const late = new Promise((_, reject) => (t = setTimeout(() => reject(new LinkError('timeout', 'Tu Central no ha contestado.')), ANSWER_MS)));
    const r = await Promise.race([this.sat.rpcCall(m), late]).finally(() => clearTimeout(t));
    if (!r.ok) throw new LinkError(PEOPLE_CODES.includes(r.code) ? r.code : 'denied', 'Tu Central no ha podido hacerlo.');
    return r;
  }

  /** sat.onMessage hands every word of this file here. True when it was one. */
  heard(m) {
    const { sat } = this;
    if (ANSWERS.has(m.t)) {
      const c = sat.pending.get(m.cid);
      sat.pending.delete(m.cid);
      c?.done(m);
      return true;
    }
    if (m.t === 'people.ev') sat.onEvent({ type: 'people-ev', b: b64urlDecode(m.b) });
    else if (m.t === 'people.lost') sat.onEvent({ type: 'people-lost', id: m.id, how: m.how });
    else if (m.t === 'people.meet') sat.onEvent({ type: 'people-meet', id: m.id, link: m.link, name: m.name, central: m.central, hid: m.hid });
    else return false;
    return true;
  }
}
