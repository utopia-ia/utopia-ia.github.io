// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Who is in the Central, from the owner's own phone (spec 001 FR-067, contracts/invite.md): the list of people and
// their devices, and the invitations. The phone's side of proto/invites.js, apart from sat.js, which only hands it the
// answers. Nothing here decides: the Central checks every word again, and what changes who can enter also takes the
// owner's passkey, asked for on this screen over a challenge of this very session.

import { LinkError, b64url, b64urlDecode } from '../core/bytes.js';
import { sha256 } from '../core/primitives.js';
import { HOME_LINK_OP, INVITE_ALLOW_OP, INVITE_CONNECT_OP, INVITE_CREATE_OP, homeLinkH, inviteAllowH, inviteConnectH, inviteCreateH, phoneChallenge } from '../core/invite.js';

export const HOUSE_SCOPE = 'invite.create';
const ANSWER_MS = 20_000;

const TEXT = {
  denied: 'Tu Central no lo permite desde este aparato. Mira en tu Central, en Personas, que pueda administrarla.',
  'uv-required': 'Tu passkey no se ha podido comprobar. Prueba otra vez.',
  busy: 'Ya tienes dos invitaciones abiertas. Anula una o espera a que caduque.',
  limit: 'Has creado muchas invitaciones hoy desde el móvil. Puedes crear más en tu Central.',
  'unknown-profile': 'Esa persona ya no está en tu Central.',
  'name-taken': 'Ya hay alguien con ese nombre en tu Central.',
  'has-device': 'Esa persona ya tiene un aparato. Si lo ha cambiado, quita antes el viejo en tu Central.',
  offline: 'Tu Central no tiene conexión a Internet ahora. Prueba dentro de un momento.',
  gone: 'Esa invitación ya no está abierta.',
  'homes-full': 'Tu Central ya está conectada con muchas otras. Desconecta antes alguna en tu Central, en Infraestructura.',
  storage: 'El ordenador de tu Central no ha podido guardarlo, y no se ha conectado con nadie. Mira si le queda espacio y prueba otra vez.',
  'hub-gone': 'Tu Central no está conectada.',
  timeout: 'Tu Central no ha contestado. Prueba otra vez.',
};
export const houseError = (code) => new LinkError(code, TEXT[code] ?? TEXT.denied);

export class House {
  constructor(sat) {
    this.sat = sat;
  }

  /** The Central said this device may (caps.scopes: the owner's, «Administrar la Central desde aquí»), and it is connected now. */
  get can() {
    return !!this.sat.session && !!this.sat.rec?.caps?.scopes?.includes(HOUSE_SCOPE);
  }

  /** {people, invites}: contracts/invite.md house.cur. */
  async get() {
    const { t: _t, cid: _c, ...rest } = await this.call({ t: 'house.get' });
    return rest;
  }

  /**
   * An invitation for `target` (proto/schemas.js TARGET). `sign({challenge, cred})` runs the passkey and resolves
   * {id, cdj, ad, sig} in bytes. Resolves {iid, link, digits, exp, words, name, kind}.
   */
  async invite(target, sign) {
    const auth = await this.auth(INVITE_CREATE_OP, await inviteCreateH(target), sign);
    return (await this.call({ t: 'invite.create', for: target, auth })).invite;
  }

  cancel(iid) {
    return this.call({ t: 'invite.cancel', iid });
  }

  /** «No es Ana». */
  refuse(iid) {
    return this.call({ t: 'invite.refuse', iid });
  }

  /** «Permitir» over the device whose words were on screen (`dfp`, from invite.ask): another one makes the Central refuse. */
  async allow(iid, dfp, sign) {
    const auth = await this.auth(INVITE_ALLOW_OP, await inviteAllowH(b64urlDecode(iid, 16), b64urlDecode(dfp, 16)), sign);
    return this.call({ t: 'invite.allow', iid, auth });
  }

  /** «Conectar» this Central with the one of whoever waits (`central` and `hid` in invite.ask): nobody enters. */
  async connect(iid, dfp, hid, sign) {
    const auth = await this.auth(INVITE_CONNECT_OP, await inviteConnectH(b64urlDecode(iid, 16), b64urlDecode(dfp, 16), b64urlDecode(hid, 32)), sign);
    return this.call({ t: 'invite.connect', iid, auth });
  }

  /** The same yes from whoever was invited: this device's own Central, with the one that invited them (join.js `met`). */
  async linkHome({ home, central }, sign) {
    const auth = await this.auth(HOME_LINK_OP, await homeLinkH(b64urlDecode(home.hid, 32)), sign);
    return this.call({ t: 'home.link', home, central, auth });
  }

  /** «Quitar el acceso»: somebody else's device stops at once. Giving it back is done at the Central. */
  suspend(device) {
    return this.call({ t: 'house.suspend', device });
  }

  /** One request and its answer; a refusal rejects with words for the owner. */
  async call(m) {
    if (!this.sat.session) throw houseError('hub-gone');
    if (!this.can) throw houseError('denied'); // the frame's side of the gate: never a word the Central did not offer
    const r = await withTimeout(this.sat.rpcCall(m), ANSWER_MS);
    if (Object.hasOwn(r, 'ok') && !r.ok) throw houseError(r.code);
    return r;
  }

  /** The Central's challenge for `op` over `h`, signed by the owner's passkey: the wire's `Auth`. */
  async auth(op, h, sign) {
    const { sat } = this;
    const sess = sat.session;
    if (!sess) throw houseError('hub-gone');
    if (!this.can) throw houseError('denied');
    if (sat.pending.has('auth')) throw houseError('busy');
    const asked = new Promise((done, fail) => sat.pending.set('auth', { done, fail }));
    asked.catch(() => {});
    let m;
    try {
      await sess.channel.send('rpc', { t: 'auth.ask', op, h: b64url(h) });
      m = await withTimeout(asked, ANSWER_MS);
    } finally {
      sat.pending.delete('auth');
    }
    if (m.op !== op || !m.cred) throw houseError('uv-required');
    const challenge = await phoneChallenge({ hubId: await sha256(sat.rec.hub_static_pub), profileId: b64urlDecode(sat.rec.profile.id, 16), op, h, ch: b64urlDecode(m.ch, 32) });
    const a = await sign({ challenge, cred: b64urlDecode(m.cred) });
    return { cid: m.cid, id: b64url(a.id), cdj: b64url(a.cdj), ad: b64url(a.ad), sig: b64url(a.sig) };
  }

  /** sat.onMessage hands every word of this file here. True when it was one. */
  heard(m) {
    const { sat } = this;
    switch (m.t) {
      case 'auth.ch':
      case 'person.err': {
        const c = sat.pending.get('auth');
        sat.pending.delete('auth');
        if (m.t === 'auth.ch') c?.done(m);
        else c?.fail(houseError(m.code === 'busy' ? 'busy' : 'uv-required'));
        return true;
      }
      case 'invite.created':
      case 'house.done':
      case 'house.cur': {
        const c = sat.pending.get(m.cid);
        sat.pending.delete(m.cid);
        c?.done(m);
        return true;
      }
      case 'invite.ask':
      case 'invite.ended': {
        const { t, ...rest } = m;
        sat.onEvent({ type: t === 'invite.ask' ? 'invite-ask' : 'invite-ended', ...rest });
        return true;
      }
      default:
        return false;
    }
  }
}

function withTimeout(p, ms) {
  let t;
  return Promise.race([p, new Promise((_, reject) => (t = setTimeout(() => reject(houseError('timeout')), ms)))]).finally(() => clearTimeout(t));
}
