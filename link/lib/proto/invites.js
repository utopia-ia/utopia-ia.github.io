// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Invitations to this Central by link (spec 001 FR-067 to FR-072, contracts/invite.md v3), and the household as the
// owner's phone manages it. The Central's side, apart from hub.js, which hands it the frames of an invitation's mailbox
// id and the words `invite.*` and `house.*`.
//
// An invitation is for a person who is already in the Central (someone new is created with it, and stays): it lets ONE
// device in, as that person. What stands between the link and the Central, in order:
//   the link         sid and psk, 10 minutes, sent as a message, so somebody else may read it;
//   the code         6 digits the owner says on the phone, 3 tries, typed inside the encrypted channel;
//   the person's yes, once the device has said who it will be and whose Central it is;
//   «Permitir»       the owner, over the device's own five words, with their passkey: at the Central or on her phone.
//
// The wire (the device is the initiator; every mailbox frame padded to RV_FRAME):
//   device → Central   msg1, msg3, answer          XXpsk0 in v2 under the invitation's prologue (core/schedule.js)
//   Central → device   msg2, {offer} | {err}, {}   {err}: a refusal, once msg3 has said who the device is
//   then the channel: hello.hub/hello, invite.ready {left} ⇄ invite.code, pair.for, pair.ok, pair.approved
// Somebody who already has a Central says how (the owner, 2026-12-28; proto/join.js puts the question): as a guest their
// device enters as any other. Or they connect the two Centrals and nobody enters: instead of pair.ok their device sends
// invite.meet, with their Central's keys and a contact invitation of its chat. The owner's «Conectar», over the same five
// words and with the passkey, puts that Central in the list of people-home.js, the contact goes to the owner's devices
// and the device hears invite.met; the person made for the invitation goes away. home.link is the same yes given at the
// other Central, by its own owner. Until both, neither talks to the other.
// Two different devices with one link end it for both: the link is a secret, so the second one read it somewhere.

import { LinkError, b64url, b64urlDecode, base32 } from '../core/bytes.js';
import { randomBytes, sha256 } from '../core/primitives.js';
import { sameBytes } from '../core/person-common.js';
import { importPsk } from '../core/noise.js';
import { introFingerprint } from '../core/qr.js';
import { HOME_LINK_OP, INVITE_ALLOW_OP, INVITE_CONNECT_OP, INVITE_CREATE_OP, drawInviteCode, homeLinkH, inviteAllowH, inviteConnectH, inviteCreateH, newInvite } from '../core/invite.js';
import { RV_FRAME, openFrame, pairingOutputs, pairingResponder, sealFrame } from '../core/session.js';
import { computeBindDigests, verifyBindDigests } from '../core/schedule.js';
import { SecureChannel } from './channel.js';
import { checkCompact } from './sdp.js';
import { pairingWhere, verdict } from './near.js';
import { INVITE_FROM, appVerAtLeast, cleanName, dec, enc, fingerprintWords, hex, hubNameAllowed, nowS } from './common.js';
import { INVITE_CODES } from './schemas.js';

export const INVITE_SCOPE = 'invite.create';
export const INVITE_TRIES = 3;
/** Open at once, Central-wide. From a phone, also a day: invitations made, and those for another device of the owner. */
export const MAX_OPEN = 2;
export const PHONE_A_DAY = 5;
export const PHONE_SELF_A_DAY = 1;
/** A device that came with an invitation is shown as «Nuevo» this long. */
export const FRESH_MS = 24 * 3_600_000;
const ALLOW_MS = 120_000; // from the person's «Unirme» to the owner's «Permitir»
const GRACE_MS = 120_000; // an invitation opened before it ran out gets this much more to finish
const RENEW_MS = 60_000; // the mailbox keeps a pairing id 130 s
const MSG_MS = 15_000;
const CHANNEL_MS = 30_000;
const LAST_WORD_MS = 300; // messages on different DataChannel streams are not ordered with the close
const MAX_MSG1 = 24; // openings of one link; past this it is not a person trying again
const TOLD_MS = 24 * 3_600_000; // how long an ending waits for the phone that made the invitation
const STUN = [{ urls: 'stun:stun.elffuss.com:3478' }];
const KIDS_APPS = new Set(['elffuss.com', 'pre.elffuss.com']);

/** What the device hears for each ending (pair.denied): never more than it needs. */
const DEVICE_CODE = {
  'wrong-code': 'invite-code', crowd: 'crowd', refused: 'refused', 'allow-timeout': 'allow-timeout', 'no-person': 'no-person',
  cancelled: 'invite-closed', expired: 'invite-closed', reloaded: 'invite-closed',
};
/** The security log's line for each ending. The rest is told on the screens only. */
const LOG_END = {
  'wrong-code': ['invite.wrong-code', 'denied'], crowd: ['invite.crowd', 'denied'], refused: ['invite.refused', 'denied'],
  'allow-timeout': ['invite.expired', 'denied'], expired: ['invite.expired', 'denied'], reloaded: ['invite.expired', 'denied'],
  met: ['invite.met', 'allowed'],
  cancelled: ['invite.cancelled', 'allowed'], 'device-cancelled': ['invite.cancelled', 'denied'], 'no-person': ['invite.cancelled', 'denied'],
};
const refusal = (code, text = code) => new LinkError(code, text);
/** Connecting with another Central: what the owner can put right and answer again. */
const AGAIN = new Set(['homes-full', 'storage']);
const TEXT = {
  busy: 'Ya tienes dos invitaciones abiertas. Anula una o espera a que caduque.',
  limit: 'Has creado muchas invitaciones hoy desde el móvil. Puedes crear más en tu Central.',
  offline: 'Tu Central no tiene conexión a Internet ahora. Prueba dentro de un momento.',
  'unknown-profile': 'Esa persona ya no está en tu Central.',
  gone: 'Esa invitación ya no está abierta.',
  'homes-full': 'Tu Central ya está conectada con muchas otras. Desconecta antes alguna en Infraestructura.',
  storage: 'Este ordenador no ha podido guardarlo, y no se ha conectado con nadie. Mira si le queda espacio y prueba otra vez.',
};

/** Same time whatever digits differ. */
function sameDigits(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let x = 0;
  for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return x === 0;
}

const say = (sess, m) => {
  try {
    return sess.channel.send('rpc', m).catch(() => {});
  } catch {
    return Promise.resolve();
  }
};
const localDay = (ms) => {
  const t = new Date(ms);
  return new Date(t.getFullYear(), t.getMonth(), t.getDate()).getTime();
};

export class Invitations {
  constructor(hub) {
    this.hub = hub;
    this.list = new Map(); // iid -> invitation; one that let its device in stays until it runs out (to see a reuse)
    this.told = []; // endings the phone that made them has not heard: {iid, from, how, name, kind, device?, at}
    this.made = new Set(); // people created by an invitation whom no device has entered as yet
    this.days = { day: 0, by: {} }; // made from each phone today: {device: {n, self}}
    this.chain = Promise.resolve(); // one change at a time: the limits are counted and kept in the same step
    this.saving = Promise.resolve();
    this.renewer = null;
  }

  // ------------------------------------------------------------------ what is kept

  /**
   * After a reload: the psk and the code were in memory only, so what was open is over (its person stays). The phone
   * that made it hears so when it connects.
   */
  async load() {
    const now = this.hub.now();
    const s = (await this.hub.state.get('invites')) ?? {};
    this.told = (Array.isArray(s.told) ? s.told : []).filter((x) => x && x.at > now - TOLD_MS);
    if (s.days?.day === localDay(now) && s.days.by) this.days = s.days;
    this.made = new Set((Array.isArray(s.made) ? s.made : []).filter((id) => this.hub.profiles.has(id)));
    for (const x of Array.isArray(s.open) ? s.open : []) {
      await this.note({ iid: x.iid, from: x.from ?? null, who: { id: x.profile, name: x.name } }, 'reloaded');
      if (x.from) this.told.push({ iid: x.iid, from: x.from, how: 'reloaded', name: x.name, kind: x.kind, at: now });
    }
    if (s.open?.length) await this.save();
    return this;
  }

  save() {
    const run = this.saving.then(() => this.hub.state.put('invites', {
      open: this.open().map((i) => ({ iid: i.iid, profile: i.who.id, name: i.who.name, kind: i.who.kind, from: i.from })),
      told: this.told.slice(-20), days: this.days, made: [...this.made],
    }));
    this.saving = run.catch(() => {});
    return run;
  }

  /** The invitations nobody has come in with yet. */
  open() {
    return [...this.list.values()].filter((i) => !i.over && i.state !== 'done');
  }

  /** Something is under way: the Central's own update waits (pages/central/update.js). */
  get busy() {
    return this.open().length > 0;
  }

  /** For the Central's page. The link and the code only of what was made here: a phone's stay on that phone. */
  view() {
    return this.open().map((i) => ({
      iid: i.iid, profile: i.who.id, name: i.who.name, kind: i.who.kind, exp: i.exp, state: i.state,
      from: i.from ? this.hub.devices.get(i.from)?.name ?? '' : null,
      ...(i.from ? {} : { link: i.link, digits: i.digits }),
      ...(i.state === 'ask' ? { dfp: b64url(i.run.dfp), words: i.run.words, device: i.run.info.name, platform: i.run.info.platform, ...(i.run.meet ? { central: i.run.meet.central, hid: i.run.meet.home.hid } : {}) } : {}),
    }));
  }

  changed() {
    this.hub.emit({ type: 'invites', list: this.view() });
  }

  // ------------------------------------------------------------------ making one

  /** `create` one at a time: two at once would both count the same open ones. */
  create(target, o = {}) {
    const run = this.chain.then(() => this.createNow(target, o));
    this.chain = run.catch(() => {});
    return run;
  }

  /**
   * @param target  one of the four shapes of proto/schemas.js TARGET
   * @param o.uv    the owner's passkey, just now: at the Central (its page) or over the phone's session (onRpc)
   * @param o.from  the device_id of the phone that makes it, or null at the Central
   * Resolves {iid, link, digits, exp (ms), words, name, kind, profile}. Someone new is created first and stays, so a
   * link that is never used leaves the person ready to be invited again.
   */
  async createNow(target, { uv = false, from = null } = {}) {
    const h = this.hub;
    if (!h.owner) throw refusal('passkey-first', 'Crea antes tu passkey en «Seguridad».');
    if (!uv) throw refusal('uv-required', 'Confirma con tu passkey');
    if (!h.rv || h.rv.closed) throw refusal('offline', TEXT.offline);
    const self = target.kind === 'self' || (target.kind === 'person' && target.profile === h.ownerProfileId);
    // someone who already has one open: the new link takes its place (the first was lost, or went to the wrong chat)
    const same = target.kind === 'new' ? null : this.open().find((i) => i.who.id === (self ? h.ownerProfileId : target.profile));
    if (same?.state === 'letting-in' || this.open().filter((i) => i !== same).length >= MAX_OPEN) throw refusal('busy', TEXT.busy);
    if (this.days.day !== localDay(h.now())) this.days = { day: localDay(h.now()), by: {} };
    const mine = (from && this.days.by[from]) || { n: 0, self: 0 };
    if (from && (mine.n >= PHONE_A_DAY || (self && mine.self >= PHONE_SELF_A_DAY))) throw refusal('limit', TEXT.limit);
    const who = self ? h.pairPerson(h.ownerProfileId) : await this.personOf(target);
    if (same) await this.end(same, 'cancelled');
    const code = await newInvite({ hubStaticPub: h.me.static.publicKey, nowSeconds: nowS(h.now()), ...(h.inviteTtlS ? { ttl: h.inviteTtlS } : {}) });
    const inv = {
      iid: b64url(randomBytes(16)), from, who, kind: self ? 'self' : target.kind, link: code.text, digits: drawInviteCode(),
      exp: code.exp * 1000, sid: code.sid, tokSid: code.tokSid, hfp: code.hfp, expS: code.exp, pskKey: await importPsk(code.psk),
      state: 'open', left: INVITE_TRIES, seen: new Set(), peer: null, run: null, over: false, timer: null,
    };
    this.list.set(inv.iid, inv);
    try {
      await this.listen(inv);
    } catch {
      this.drop(inv);
      throw refusal('offline', TEXT.offline);
    }
    inv.timer = setTimeout(() => this.ranOut(inv), Math.max(0, inv.exp - h.now()));
    inv.timer.unref?.();
    this.renewer ??= setInterval(() => this.resubscribe().catch(() => {}), h.inviteRenewMs ?? RENEW_MS);
    this.renewer.unref?.();
    if (from) this.days.by[from] = { n: mine.n + 1, self: mine.self + (self ? 1 : 0) };
    await this.save();
    await h.seclog.record({ kind: 'invite.created', actor: this.actorOf(inv), about: who.id, target: { t: 'profile', profile: who.id }, code: inv.kind, outcome: 'allowed' });
    this.changed();
    const words = (await fingerprintWords(h.me.static.publicKey, 2)).join(' · ');
    return { iid: inv.iid, link: inv.link, digits: inv.digits, exp: inv.exp, words, name: who.name, kind: who.kind, profile: who.id };
  }

  /** Who the device will be: someone already here (hub.pairPerson has the rules), or someone new, created now. */
  async personOf(target) {
    const h = this.hub;
    if (target.kind === 'person') {
      try {
        return h.pairPerson(target.profile);
      } catch (e) {
        throw e?.code === 'has-device' ? e : refusal('unknown-profile', TEXT['unknown-profile']);
      }
    }
    if (!cleanName(target.name, '')) throw refusal('name-invalid', 'Escribe su nombre.');
    const id = await h.createProfile(target.as === 'child'
      ? { kind: 'child', name: target.name, age_band: target.age, exitCode: target.exit }
      : { kind: 'adult', name: target.name }, { uv: true });
    if (target.as === 'adult') this.made.add(id);
    return h.pairPerson(id);
  }

  actorOf(inv) {
    const d = inv.from ? this.hub.devices.get(inv.from) : null;
    return d ? { t: 'device', device: d.device_id, profile: d.profile_id ?? null } : { t: 'owner' };
  }

  // ------------------------------------------------------------------ the mailbox

  async listen(inv) {
    const h = this.hub;
    h.idmap.set(hex(inv.sid), { pairing: hex(inv.sid), invite: inv.iid, id: inv.sid });
    await withTimeout(h.rv.sub(inv.tokSid, { pairing: true }), MSG_MS, 'timeout');
  }

  /** Every minute (the mailbox keeps a pairing id 130 s) and on a new socket: listen again on what is still valid. */
  async resubscribe() {
    if (this.renewing || !this.hub.rv || this.hub.rv.closed) return;
    this.renewing = true;
    try {
      for (const inv of this.list.values()) if (!inv.over && this.hub.now() < inv.exp) await this.listen(inv).catch(() => {});
    } finally {
      this.renewing = false;
    }
  }

  unlisten(inv) {
    this.hub.idmap.delete(hex(inv.sid));
    this.hub.rv?.unsub(inv.sid);
  }

  /** The time of the link is up. Someone who has it open finishes; nobody else comes in. */
  ranOut(inv) {
    if (inv.over) return;
    this.unlisten(inv);
    if (inv.state === 'done') return this.drop(inv);
    if (!inv.run) return void this.end(inv, 'expired').catch(() => {});
    inv.late = true; // with nobody left inside, it is over (closeRun)
    inv.timer = setTimeout(() => this.end(inv, 'expired').catch(() => {}), this.hub.inviteGraceMs ?? GRACE_MS);
    inv.timer.unref?.();
  }

  /** A frame on an invitation's mailbox id that belongs to no conversation yet: somebody opened the link. */
  async deliver(iid, rcorr, frame) {
    const h = this.hub;
    const inv = this.list.get(iid);
    if (!inv || inv.over || h.now() >= inv.exp) return;
    const mark = hex(await sha256(frame));
    if (inv.seen.has(mark) || inv.seen.size >= MAX_MSG1) return; // the same frame again, or a machine
    inv.seen.add(mark);
    const hs = await pairingResponder({ sid: inv.sid, hfp: inv.hfp, exp: inv.expS, psk: inv.pskKey, hubStatic: h.me.static, suite: h.suite, version: 2, invite: true });
    try {
      await hs.readMessage(frame, { padTo: RV_FRAME });
    } catch {
      return inv.seen.delete(mark); // not under this link's psk: it counts for nothing
    }
    if (inv.over) return;
    const run = { rcorr, hs, over: false, queue: [], waiter: null, channel: null, peer: null };
    h.convs.set(rcorr, { rcorr, next: (f) => (run.waiter ? run.waiter(f) : run.queue.push(f)) });
    try {
      await this.join(inv, run);
    } catch (e) {
      // no direct path, a cut, a step that never came: nothing was decided, and the link still works for that device
      await this.closeRun(inv, run, e?.code);
    } finally {
      h.convs.delete(rcorr);
    }
  }

  next(run, ms = MSG_MS) {
    if (run.queue.length) return Promise.resolve(run.queue.shift());
    return withTimeout(new Promise((r) => (run.waiter = r)), ms, 'timeout').finally(() => (run.waiter = null));
  }

  /** From msg2 to the person's yes. Any throw means «the link stays open», unless the invitation ended meanwhile. */
  async join(inv, run) {
    const h = this.hub;
    const { hs, rcorr } = run;
    const alive = () => {
      if (inv.over || run.over) throw refusal('closed');
    };
    h.rv.reply(rcorr, await hs.writeMessage(enc({ hub_name: h.name, app_ver: h.appVer }), { padTo: RV_FRAME }));
    const p = dec(await hs.readMessage(await this.next(run), { padTo: RV_FRAME }));
    if (!p || typeof p !== 'object') throw refusal('protocol');
    alive();
    const pub = hs.remoteStatic();
    const session = hs.session;
    const out = await pairingOutputs(session);
    const info = {
      pub, device_id: base32(await sha256(pub)), name: cleanName(p.device_name, 'Móvil'), platform: cleanName(p.platform, '?'),
      app: cleanName(p.app, 'elffuss.com'), installed: p.installed === true, app_ver: typeof p.app_ver === 'string' ? p.app_ver.slice(0, 32) : '',
      paired_v: 2, words_v: 2, words: await fingerprintWords(pub, 2),
    };
    alive();
    if (inv.state === 'letting-in' || inv.state === 'done') {
      // the link has already let its device in. Another one read it somewhere: it hears nothing, and the owner is told
      if (inv.peer !== info.device_id) return this.reused(inv);
      return h.rv.reply(rcorr, await sealFrame(session.send, enc({ err: 'known-device' })));
    }
    const no = async (code) => h.rv.reply(rcorr, await sealFrame(session.send, enc({ err: code })));
    // refusals that are nobody's attempt: the link stays as it was
    if (h.devices.has(info.device_id) || h.nodes.has(info.device_id)) return no('known-device');
    if (!appVerAtLeast(info.app_ver, INVITE_FROM)) return no('update');
    if (inv.who.kind === 'child' && !KIDS_APPS.has(info.app)) return no('kids-app');
    // whose link it is, decided by the key the device proved in msg3: the same one may try again, another one ends it
    if (inv.peer && inv.peer !== info.device_id) {
      await no('crowd');
      return this.end(inv, 'crowd');
    }
    inv.peer = info.device_id;
    if (inv.run) await this.closeRun(inv, inv.run, 'again');
    alive();
    inv.run = run;
    inv.state = 'joining';
    this.changed();
    Object.assign(run, { info, out, dfp: await introFingerprint(pub), words: info.words.join(' · ') });
    run.peer = await h.rtc.createPeer({ iceServers: STUN, lanOnly: false });
    alive();
    h.rv.reply(rcorr, await sealFrame(session.send, enc({ offer: await run.peer.offer() })));
    const { answer } = dec(await openFrame(session.recv, await this.next(run)));
    checkCompact(answer, { lanOnly: false });
    await run.peer.complete(answer);
    h.rv.reply(rcorr, await sealFrame(session.send, enc({})));
    await withTimeout(run.peer.opened(), CHANNEL_MS, 'no-path');
    alive();
    await this.openChannel(inv, run, session);
  }

  async openChannel(inv, run, session) {
    const h = this.hub;
    const hello = deferred();
    run.channel = await SecureChannel.create({
      session, dcs: run.peer.channels, role: 'H', peerRole: 'device',
      onMessage: (ch, m) => {
        if (m.t === 'hello') return hello.resolve(m);
        if (m.t === 'ping') return run.channel.send('ctl', { t: 'pong', n: m.n }).catch(() => {});
        return this.heard(inv, run, m);
      },
      onClose: (code) => {
        hello.resolve(null);
        this.closeRun(inv, run, code).catch(() => {});
      },
    });
    const certs = await run.peer.certs();
    await run.channel.send('ctl', { t: 'hello.hub', bind: b64url(await computeBindDigests(run.out.kBind, run.out.hh, certs.own, certs.remote)), ...h.verFor(run.info.app_ver) });
    const m = await withTimeout(hello.promise, MSG_MS, 'timeout');
    if (!m) throw refusal('closed');
    if (!(await verifyBindDigests(run.out.kBind, run.out.hh, certs.own, certs.remote, b64urlDecode(m.bind, 32)))) {
      await h.log('bind-mismatch', { note: 'posible intermediario' });
      throw refusal('bind');
    }
    const sel = await run.peer.selected();
    run.near = pairingWhere(m.near, verdict(sel), { rtt: sel?.rtt, hostPair: sel?.hostPair }) === 'near';
    if (run.over || inv.over) throw refusal('closed');
    run.step = 'code';
    await run.channel.send('ctl', { t: 'invite.ready', left: inv.left });
  }

  /** The joining device's words, one step at a time; one out of its step is ignored (nothing is granted by a word). */
  async heard(inv, run, m) {
    if (inv.over || run.over || inv.run !== run) return;
    if (m.t === 'pair.decline') return this.end(inv, 'device-cancelled');
    if (m.t === 'invite.code' && run.step === 'code') {
      run.step = 'checking';
      if (!sameDigits(m.code, inv.digits)) {
        inv.left -= 1;
        if (inv.left <= 0) return this.end(inv, 'wrong-code');
        run.step = 'code';
        return run.channel.send('ctl', { t: 'invite.ready', left: inv.left }).catch(() => {});
      }
      run.step = 'yes';
      return run.channel.send('ctl', { t: 'pair.for', kind: inv.who.kind, name: inv.who.name, by: '' }).catch(() => {});
    }
    const meets = m.t === 'invite.meet' && inv.who.kind === 'adult' && this.hub.people.able;
    if (m.t === 'invite.meet' && !meets && run.step === 'yes') return this.end(inv, 'device-cancelled'); // never from our own frame
    if ((m.t === 'pair.ok' || meets) && run.step === 'yes') {
      run.step = 'ask';
      const named = meets && cleanName(m.central, 'Central');
      run.meet = meets ? { link: m.link, home: m.home, central: hubNameAllowed(named) ? named : 'Central' } : null;
      inv.state = 'ask';
      clearTimeout(inv.timer);
      inv.timer = setTimeout(() => this.end(inv, 'allow-timeout').catch(() => {}), this.hub.allowMs ?? ALLOW_MS);
      inv.timer.unref?.();
      inv.askUntil = this.hub.now() + (this.hub.allowMs ?? ALLOW_MS);
      this.changed();
      this.hub.emit({ type: 'invite-ask', iid: inv.iid, name: inv.who.name, device: run.info.name });
      return this.askPhone(inv);
    }
  }

  // ------------------------------------------------------------------ the owner's answer

  /**
   * «Permitir», over the words the owner compared (`dfp`, 16 bytes). Checked again here, whatever was true when the link
   * was made: that this device is the one waiting, that the phone that made it may still invite, and that the person is
   * still there with the same name and kind.
   */
  async allow(iid, dfp, { uv = false } = {}) {
    const h = this.hub;
    const inv = this.list.get(iid);
    if (!inv || inv.over || inv.state !== 'ask' || inv.run.meet || !sameBytes(dfp, inv.run.dfp)) throw refusal('gone', TEXT.gone);
    if (!uv) throw refusal('uv-required', 'Confirma con tu passkey');
    const { run } = inv;
    if (!this.stillMine(inv)) return this.notMine(inv); // nothing is awaited between the check above and «letting-in»
    let who = null;
    try {
      who = h.pairPerson(inv.who.id);
    } catch {
      // not there any more, or somebody else let a device in as them meanwhile
    }
    if (!who || who.kind !== inv.who.kind || who.name !== inv.who.name || h.devices.has(run.info.device_id) || h.nodes.has(run.info.device_id)) {
      await this.end(inv, 'no-person');
      throw refusal('gone', TEXT.gone);
    }
    inv.state = 'letting-in'; // a second «Permitir», or a cancel from the other screen, finds nothing to answer
    clearTimeout(inv.timer);
    const res = await h.enrol({
      info: run.info, psk0: run.out.psk0, who, near: run.near, channel: run.channel, peer: run.peer,
      onAdopt: () => (run.over = true), // from here the channel is the session's
      extra: { invited: { by: inv.from ?? 'central', at: h.now() } },
    }).catch(() => ({ ok: false }));
    if (!res.ok) {
      // it left before hearing it, and nothing was stored: the link is open again for the same device
      inv.state = 'joining';
      await this.closeRun(inv, run, 'closed', { force: true });
      throw refusal('gone', 'Ese aparato se ha desconectado. Dile que vuelva a abrir la invitación.');
    }
    const d = res.device;
    inv.run = null;
    inv.state = 'done';
    inv.device = d.device_id;
    this.made.delete(who.id);
    inv.digits = inv.link = '';
    // the link is watched until it runs out: whoever comes with it now read somebody else's message
    inv.timer = setTimeout(() => this.ranOut(inv), Math.max(0, inv.exp - h.now()));
    inv.timer.unref?.();
    await this.save();
    await h.seclog.record({ kind: 'device.paired', actor: this.actorOf(inv), about: who.id, target: { t: 'device', device: d.device_id }, code: 'invite', outcome: 'allowed' });
    h.emit({ type: 'paired', device: d, invited: true });
    h.emit({ type: 'profile-device-added', profile: who.id, device: d.name, notify: h.devicesOf(who.id).filter((x) => x.device_id !== d.device_id).map((x) => x.device_id) });
    this.changed();
    this.tell(inv, 'allowed', d.name);
    await h.resubscribe();
    return d;
  }

  /** The phone that made it may have lost the right to while somebody was coming in. */
  stillMine(inv) {
    return !inv.from || this.hub.intro.mayIntroduce(this.hub.devices.get(inv.from));
  }

  async notMine(inv) {
    await this.end(inv, 'cancelled');
    throw refusal('gone', TEXT.gone);
  }

  /**
   * «Conectar», over the words the owner compared (`dfp`) and the Central that device speaks for (`hid`): this Central
   * may talk with that one from now on, and the contact invitation of its owner goes to this one's devices. Nobody
   * enters here, and the person this invitation made goes. The other owner has their own yes to give (home.link).
   */
  async connect(iid, dfp, hid, { uv = false } = {}) {
    const h = this.hub;
    const inv = this.list.get(iid);
    if (!inv || inv.over || inv.state !== 'ask' || !inv.run.meet || !sameBytes(dfp, inv.run.dfp) || hid !== inv.run.meet.home.hid) throw refusal('gone', TEXT.gone);
    if (!uv) throw refusal('uv-required', 'Confirma con tu passkey');
    if (!this.stillMine(inv)) return this.notMine(inv); // nothing is awaited between the check above and «letting-in»
    inv.state = 'letting-in'; // a second press, or «Anular» from the other screen, finds nothing to answer
    clearTimeout(inv.timer);
    const { link, home, central } = inv.run.meet;
    const { id, name } = inv.who;
    try {
      await h.people.connect({ home, name, central });
      inv.met = { central: h.name, home: await h.people.me() };
    } catch (e) {
      if (AGAIN.has(e?.code)) {
        // nothing was decided: the owner makes room (in the list, or on the disk) and answers again, in the time there is
        inv.state = 'ask';
        inv.timer = setTimeout(() => this.end(inv, 'allow-timeout').catch(() => {}), Math.max(0, inv.askUntil - h.now()));
        inv.timer.unref?.();
        throw refusal(e.code, TEXT[e.code]);
      }
      await this.end(inv, 'refused'); // keys that are not that id's, or this very Central
      throw refusal('gone', 'Los datos de esa Central no son buenos. No se ha conectado con nadie.');
    }
    await this.homeLinked(this.actorOf(inv), home);
    await h.people.meet({ link, name, central, hid: home.hid });
    await this.end(inv, 'met');
    if (this.made.has(id) && !h.devicesOf(id).length) await h.removePerson(id, { uv: true }).catch(() => {});
  }

  homeLinked(actor, home) {
    return this.hub.seclog.record({ kind: 'home.linked', actor, target: { t: 'home', home: home.hid }, outcome: 'allowed' });
  }

  /** The other side of it: this Central's owner accepted somebody's invitation and connects the two (home.link). */
  async linkHome(d, { home, central }) {
    const named = cleanName(central, 'Central');
    try {
      await this.hub.people.connect({ home, central: hubNameAllowed(named) ? named : 'Central', met: true });
    } catch (e) {
      throw refusal(AGAIN.has(e?.code) ? e.code : 'denied');
    }
    await this.homeLinked({ t: 'device', device: d.device_id, profile: d.profile_id ?? null }, home);
  }

  /** «No es Ana»: the device waiting is not the one the owner expected. Or «No conectar», with somebody's Central. */
  async refuse(iid) {
    const inv = this.list.get(iid);
    if (!inv || inv.over || inv.state !== 'ask') throw refusal('gone', TEXT.gone);
    return this.end(inv, 'refused');
  }

  /** «Anular», at any moment before the device is in. */
  async cancel(iid) {
    const inv = this.list.get(iid);
    if (!inv || inv.over || inv.state === 'done' || inv.state === 'letting-in') throw refusal('gone', TEXT.gone);
    return this.end(inv, 'cancelled');
  }

  // ------------------------------------------------------------------ endings

  async end(inv, how) {
    if (inv.over || inv.state === 'done') return;
    inv.over = true;
    const { run } = inv;
    const device = run?.info?.name;
    this.drop(inv);
    if (run && !run.over) {
      run.over = true;
      const word = how === 'met' ? { t: 'invite.met', ...inv.met } : DEVICE_CODE[how] ? { t: 'pair.denied', code: DEVICE_CODE[how] } : null;
      const last = word && run.channel ? run.channel.send('ctl', word).catch(() => {}) : null;
      const shut = () => {
        run.channel?.shut(how);
        run.peer?.close();
      };
      if (last) last.then(() => setTimeout(shut, LAST_WORD_MS));
      else shut();
    }
    await this.save();
    await this.note(inv, how);
    this.changed();
    this.hub.emit({ type: 'invite-ended', iid: inv.iid, how, name: inv.who.name, kind: inv.who.kind, profile: inv.who.id, here: !inv.from, ...(device ? { device } : {}), ...(run?.meet ? { connect: true } : {}) });
    this.tell(inv, how, device);
  }

  /** One conversation is over and the invitation is not: the same device may open the link again, its tries kept. */
  async closeRun(inv, run, _why, { force = false } = {}) {
    if (run.over && !force) return;
    run.over = true;
    run.channel?.shut('closed');
    run.peer?.close();
    if (inv.over || inv.run !== run) return;
    if (inv.state === 'letting-in') return; // allow() is deciding, and says how it ends
    inv.run = null;
    inv.state = 'open';
    clearTimeout(inv.timer);
    if (inv.late || this.hub.now() >= inv.exp) return this.end(inv, 'expired');
    inv.timer = setTimeout(() => this.ranOut(inv), Math.max(0, inv.exp - this.hub.now()));
    inv.timer.unref?.();
    this.changed();
  }

  /** Somebody came with the link of an invitation already used. Never answered; the owner hears it once. */
  async reused(inv) {
    if (inv.reuse) return;
    inv.reuse = true;
    const device = this.hub.devices.get(inv.device)?.name;
    await this.note(inv, 'reuse');
    this.hub.emit({ type: 'invite-ended', iid: inv.iid, how: 'reuse', name: inv.who.name, kind: inv.who.kind, profile: inv.who.id, here: !inv.from, ...(device ? { device } : {}) });
    this.tell(inv, 'reuse', device);
  }

  drop(inv) {
    inv.over = true;
    clearTimeout(inv.timer);
    this.unlisten(inv);
    inv.digits = inv.link = '';
    inv.pskKey = null;
    this.list.delete(inv.iid);
    if (!this.list.size) {
      clearInterval(this.renewer);
      this.renewer = null;
    }
  }

  /** Its line in the security log. Never the link, the code or a name. */
  async note(inv, how) {
    // not to connect the two Centrals says nothing against whoever asked: no «no era quien esperabas» for it
    const [kind, outcome] = how === 'reuse' ? ['invite.reuse', 'denied'] : how === 'refused' && inv.run?.meet ? LOG_END.cancelled : LOG_END[how] ?? [];
    if (!kind) return;
    const theirs = kind === 'invite.wrong-code' || kind === 'invite.crowd' || kind === 'invite.reuse' || how === 'device-cancelled';
    const target = how === 'reuse' && inv.device ? { t: 'device', device: inv.device } : { t: 'profile', profile: inv.who.id };
    await this.hub.seclog.record({ kind, actor: theirs ? { t: 'unknown' } : this.actorOf(inv), about: inv.who.id, target, ...(kind.slice(7) !== how && how !== 'reuse' ? { code: how } : {}), outcome }).catch(() => {});
  }

  // ------------------------------------------------------------------ the owner's phone

  /** The session of the phone that made it, if it may still manage invitations. */
  phoneOf(inv) {
    const s = inv.from ? this.hub.sessions.get(inv.from) : null;
    return s && this.hub.intro.deviceOf(s, INVITE_FROM) ? s : null;
  }

  askPhone(inv) {
    const s = this.phoneOf(inv);
    if (!s || inv.state !== 'ask') return;
    const { info, dfp } = inv.run;
    return say(s, { t: 'invite.ask', iid: inv.iid, dfp: b64url(dfp), v: 2, device: info.name, platform: info.platform, name: inv.who.name, kind: inv.who.kind, exp: inv.askUntil, ...(inv.run.meet ? { central: inv.run.meet.central, hid: inv.run.meet.home.hid } : {}) });
  }

  tell(inv, how, device) {
    if (!inv.from) return;
    const s = this.phoneOf(inv);
    if (s) return say(s, { t: 'invite.ended', iid: inv.iid, how, name: inv.who.name, kind: inv.who.kind, ...(device ? { device } : {}) });
    if (!this.hub.devices.has(inv.from)) return;
    this.told.push({ iid: inv.iid, from: inv.from, how, name: inv.who.name, kind: inv.who.kind, ...(device ? { device } : {}), at: this.hub.now() });
    return this.save().catch(() => {});
  }

  /** The phone is back: what waits for its answer, and what ended while it was away. */
  async deviceUp(sess) {
    if (!this.hub.intro.deviceOf(sess, INVITE_FROM)) return;
    for (const inv of this.open()) if (inv.from === sess.device_id) await this.askPhone(inv);
    const mine = this.told.filter((x) => x.from === sess.device_id);
    if (!mine.length) return;
    this.told = this.told.filter((x) => x.from !== sess.device_id);
    for (const { iid, how, name, kind, device } of mine) await say(sess, { t: 'invite.ended', iid, how, name, kind, ...(device ? { device } : {}) });
    await this.save();
  }

  /** A phone taken out, suspended or no longer «Es mío»: what it had open goes with it. */
  async deviceGone(devId) {
    for (const inv of this.open()) if (inv.from === devId && inv.state !== 'letting-in') await this.end(inv, 'cancelled');
  }

  /** A person taken out of the Central: nobody comes in as them. */
  async forgetPerson(profileId) {
    if (this.made.delete(profileId)) await this.save();
    for (const inv of [...this.list.values()]) {
      if (inv.who.id !== profileId) continue;
      if (inv.state === 'done') this.drop(inv);
      else await this.end(inv, 'cancelled');
    }
  }

  withScope(sess, caps) {
    return this.hub.intro.deviceOf(sess, INVITE_FROM) && !caps.scopes.includes(INVITE_SCOPE) ? { ...caps, scopes: [...caps.scopes, INVITE_SCOPE] } : caps;
  }

  /** The phone's words. A refusal is an answer, never a cut. */
  async onRpc(sess, m) {
    const h = this.hub;
    const made = m.t === 'invite.create';
    const answer = (x) => say(sess, { t: made ? 'invite.created' : 'house.done', cid: m.cid, ...x });
    const d = h.intro.deviceOf(sess, INVITE_FROM);
    if (!d) return answer({ ok: false, code: 'denied' });
    try {
      if (m.t === 'house.get') return await say(sess, { t: 'house.cur', cid: m.cid, ...this.house(d) });
      if (made) {
        await this.passkey(sess, d, m.auth, await inviteCreateH(m.for), INVITE_CREATE_OP);
        const { iid, link, digits, exp, words, name, kind } = await this.create(m.for, { uv: true, from: d.device_id });
        return await answer({ ok: true, invite: { iid, link, digits, exp, words, name, kind } });
      }
      if (m.t === 'home.link') {
        await this.passkey(sess, d, m.auth, await homeLinkH(b64urlDecode(m.home.hid, 32)), HOME_LINK_OP);
        await this.linkHome(d, m);
        return await answer({ ok: true });
      }
      if (m.t === 'house.suspend') {
        await this.suspend(m.device);
        return await answer({ ok: true });
      }
      const inv = this.list.get(m.iid);
      if (!inv || inv.from !== d.device_id) throw refusal('gone');
      if (m.t === 'invite.cancel') await this.cancel(m.iid);
      else if (m.t === 'invite.refuse') await this.refuse(m.iid);
      else if (m.t === 'invite.connect') {
        if (inv.state !== 'ask' || !inv.run.meet) throw refusal('gone');
        const { dfp, meet } = inv.run;
        await this.passkey(sess, d, m.auth, await inviteConnectH(b64urlDecode(m.iid, 16), dfp, b64urlDecode(meet.home.hid, 32)), INVITE_CONNECT_OP);
        await this.connect(m.iid, dfp, meet.home.hid, { uv: true });
      }
      else if (m.t === 'invite.allow') {
        if (inv.state !== 'ask') throw refusal('gone');
        const { dfp } = inv.run;
        await this.passkey(sess, d, m.auth, await inviteAllowH(b64urlDecode(m.iid, 16), dfp), INVITE_ALLOW_OP);
        await this.allow(m.iid, dfp, { uv: true });
      }
      return await answer({ ok: true });
    } catch (e) {
      return answer({ ok: false, code: INVITE_CODES.includes(e?.code) ? e.code : 'denied' });
    }
  }

  async passkey(sess, d, auth, what, op) {
    try {
      await this.hub.intro.checkAssertion(d, auth, what, sess, { op, cls: 'admin-phone-invite' });
    } catch {
      await this.hub.seclog.record({ kind: 'pair.failed', actor: { t: 'device', device: d.device_id, profile: d.profile_id }, about: d.profile_id, what: 'pairing', code: 'uv-required', outcome: 'denied' });
      throw refusal('uv-required');
    }
  }

  /** «Quitar el acceso» from the phone: somebody else's device stops at once. Giving it back is done at the Central. */
  async suspend(devId) {
    const h = this.hub;
    const x = h.devices.get(devId);
    if (!x || x.local || x.profile_id === h.ownerProfileId) throw refusal('denied');
    if (!x.suspended) await h.suspend(devId, { by: 'owner', uv: true });
  }

  /** Who is in this Central, with their devices, and what is open now. Names and days: never what anybody does. */
  house(d) {
    const h = this.hub;
    const now = h.now();
    const people = [...h.profiles.values()].slice(0, 64).map((p) => ({
      id: p.profile_id, kind: p.profile_id === h.ownerProfileId ? 'owner' : p.kind,
      name: p.profile_id === h.ownerProfileId ? 'Principal' : cleanName(p.name, '?').slice(0, 32),
      devices: h.devicesOf(p.profile_id).slice(0, 32).map((x) => ({
        id: x.device_id, name: cleanName(x.name, '?').slice(0, 40), platform: cleanName(x.platform, '?').slice(0, 40), seen: x.last_seen ?? 0,
        suspended: !!x.suspended, fresh: isFresh(x, now),
      })),
    }));
    const invites = this.open().slice(0, 8).map((i) => ({
      iid: i.iid, profile: i.who.id, name: i.who.name, kind: i.who.kind, exp: i.exp, state: i.state === 'letting-in' ? 'ask' : i.state, mine: i.from === d.device_id,
    }));
    return { people, invites };
  }

  stop() {
    clearInterval(this.renewer);
    this.renewer = null;
    for (const inv of [...this.list.values()]) {
      const { run } = inv;
      this.drop(inv);
      if (!run || run.over) continue;
      run.over = true;
      run.channel?.shut('stop');
      run.peer?.close();
    }
  }
}

/** A device that came in by invitation less than a day ago. */
export function isFresh(d, now) {
  return !!d.invited && now - d.invited.at < FRESH_MS;
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
}

function withTimeout(p, ms, code) {
  let t;
  return Promise.race([p, new Promise((_, reject) => (t = setTimeout(() => reject(refusal(code)), ms)))]).finally(() => clearTimeout(t));
}
