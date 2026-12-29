// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// A device that enters a Central with an invitation (spec 001 FR-067 to FR-072, contracts/invite.md): the other side of
// proto/invites.js, apart from sat.js, which only hands it the text. The person sees, in this order:
//   the Central's five words   from the key it proves, which must be the link's: whoever invited them reads the same ones
//                              on the phone;
//   the code                   the 6 digits they hear on the phone, sent only after that;
//   who they will be           «Unirme» or «Cancelar»;
//   their own five words       to read back while the owner allows it.
// A connection cut on the way (a call, the screen off) is tried again by itself with the code and the yes already
// given; the Central asks its owner again. Whatever the Central refuses ends it, with its reason.
//
// A device that already has a Central keeps it (red team I-03), and after the same words and the same code its person
// says how to join the other one (the owner, 2026-12-28: «debería preguntar… si como invitado o vincular con su Central»):
//   as a guest      the device enters that Central too. Its own stays in use until the person changes it;
//   the two Centrals connected     nobody enters. The device says which Central is its own and leaves a contact invitation
//                   of its chat; the owner says yes, and then this person, with their own passkey, at their own Central
//                   (house.js linkHome). Neither Central talks to the other before its owner's yes.
// Either way it shows a key of its own for this one link, never the one its Central knows it by: two Centrals have nothing
// to compare.

import { LinkError, b64url, b64urlDecode } from '../core/bytes.js';
import { generateStatic } from '../core/keys.js';
import { importPsk } from '../core/noise.js';
import { parseInvite } from '../core/invite.js';
import { RV_FRAME, openFrame, pairingInitiator, pairingOutputs, sealFrame } from '../core/session.js';
import { computeBindDigests, hubFingerprint, verifyBindDigests } from '../core/schedule.js';
import { SecureChannel } from './channel.js';
import { checkCompact } from './sdp.js';
import { verdict } from './near.js';
import { cleanName, dec, enc, fingerprintWords, hex, hubNameAllowed, nowS, samePerson, wordsVersion } from './common.js';

const STUN = [{ urls: 'stun:stun.elffuss.com:3478' }];
const STEP_MS = 15_000;
/** Centrals one device may keep besides the one it uses. */
const MAX_OTHERS = 5;
const AGAIN_MS = 1500;
const AGAIN_TRIES = 8; // in a row without reaching the Central; one that gets there starts the count again
const AGAIN_TOTAL = 16; // the Central stops answering one link past 24 openings
const ALLOW_MS = 150_000; // the owner has 2 minutes: her «no» or her silence gets here before this does
const PROTO_MS = 4000; // the Central's word right after pair.approved, for a device that hangs up then (a guest's)
/** What a cut looks like from here: tried again. Any other code is an answer. */
const CUT = new Set(['link-fail', 'no-path', 'closed', 'timeout', 'rv-down']);

const TEXT = {
  'qr-invalid': 'Eso no es una invitación a una Central. Cópiala entera del mensaje que te mandaron.',
  'qr-expired': 'Esta invitación ha caducado: solo vale 10 minutos. Pide otra a quien te la mandó.',
  'invite-gone': 'Esta invitación ya no está abierta. Pide otra a quien te la mandó y dile que esta no te ha funcionado.',
  'invite-closed': 'Esta invitación ya no está abierta. Pide otra a quien te la mandó y dile que esta no te ha funcionado.',
  'invite-code': 'Ese código no es. Esta invitación ya no vale: pide otra a quien te la mandó.',
  crowd: 'Otro aparato ha abierto esta misma invitación. Por seguridad ya no vale: pide otra, por otro sitio.',
  refused: 'No se ha permitido. Habla con quien te invitó.',
  'allow-timeout': 'No te han contestado a tiempo. Pide otra invitación.',
  'no-person': 'Esta invitación ya no vale. Pide otra a quien te la mandó.',
  'known-device': 'Este aparato ya está en esa Central.',
  update: 'Esta Central necesita una versión más nueva de Elffuss en este aparato. Cierra Elffuss del todo, vuelve a abrirlo y prueba otra vez.',
  'kids-app': 'Esta app no es para niños. Abre la invitación desde Elffuss.',
  'person-mismatch': 'La Central ha intentado vincular este aparato a otra persona. Se ha cancelado: pide otra invitación.',
  'wrong-hub': 'Esta invitación no es de la Central que contesta. Se ha cancelado: pide otra.',
  'bind-mismatch': 'Conexión no segura: se ha cancelado. Pide otra invitación.',
  'hub-name': 'Nombre de Central no permitido',
  cancelled: 'Has cancelado la invitación.',
  'link-fail': 'No se ha podido conectar con esa Central. Comprueba tu conexión y dile a quien te invitó que tenga la Central abierta.',
};
const refusal = (code) => new LinkError(code, TEXT[code] ?? 'No se ha podido entrar en la Central. Pide otra invitación.');

const hasCentral = (name) => new LinkError('has-central', `Esta invitación es de otra Central. Este aparato está en "${name}": para entrar en otra, primero pulsa «Olvidar esta Central».`);

/**
 * What a text holds, before a byte goes out: {exp (s), other}, or a LinkError: `qr-invalid`, `qr-expired`, `already`
 * (this device is in that Central), `many`, or `has-central` (it is in another one, and leaving it is its own step). With
 * `choose`, whoever asks can put the question of this file's head to the person, and then a grown-up's own device in
 * another Central goes on: `other` is the name of its own.
 */
export async function readInvite(sat, text, { choose = false } = {}) {
  const q = parseInvite(text, nowS(sat.now()));
  if (!q.ok) throw refusal(q.code);
  let other = null;
  try {
    if (sat.role !== 'device') throw refusal('qr-invalid');
    for (const r of [sat.rec, ...sat.others]) {
      const same = r && !r.local && b64url(await hubFingerprint(r.hub_static_pub)) === b64url(q.hfp);
      if (same) throw new LinkError('already', `Este aparato ya está en la Central "${r.hub_name}".`);
    }
    if (sat.rec) {
      if (sat.rec.local) throw new LinkError('has-central', `Este ordenador es el de la Central "${sat.rec.hub_name}". Abre la invitación en tu móvil.`);
      if (!choose || sat.childHere()) throw hasCentral(sat.rec.hub_name);
      if (sat.others.length >= MAX_OTHERS) throw new LinkError('many', 'Este aparato ya está en muchas Centrales. Olvida antes alguna en Tu Central.');
      other = cleanName((sat.rec.guest ? sat.own() : null)?.hub_name ?? sat.rec.hub_name, 'Central');
    }
  } catch (e) {
    q.psk.fill(0);
    throw e;
  }
  return { exp: q.exp, q, other };
}

/** The key this device shows for one link when it already has a Central. Kept, so that opening the link again is still it. */
async function guestStatic(sat, sid) {
  const kept = await sat.store.get('guest');
  if (kept?.sid === hex(sid)) return kept.static;
  const s = { sid: hex(sid), static: await generateStatic(sat.suite) };
  await sat.store.put('guest', s);
  return s.static;
}

/**
 * Enter with an invitation. Resolves with the record, as sat.pair(). `ui`:
 *   askCode({left, wrong, hubName, hubWords})     → Promise<'123456'>, again after a wrong one
 *   consent({hubName, hubWords, person, other})  → Promise<bool>, or 'back' to `choose`
 *   onWait({hubName, hubWords, person, ownWords, other, connect}) while the owner decides
 *   onAgain()                                    the connection was cut and is being tried again
 * and, only when this device already has a Central (`other`, its name):
 *   choose({hubName, hubWords, person, other})   → Promise<'guest' | 'connect'>, or null for no
 *   meet({hubName, hubWords, person, other})     after 'connect' → Promise<{link: a contact invitation of its chat, home:
 *                                                its Central (sat.people.home())}>, null for no, or 'back' to `choose`
 *   unmeet(link)                                 that contact invitation is of no use: the owner did not say yes
 * With a Central already here nothing of it changes. As a guest it resolves with {guest: true, hubId, hubName, person}; the
 * other way with {met: true, hubName, home, central, link}: what is left is this person's own yes, sat.house.linkHome.
 * sat.cancelPairing() is «Cancelar» at any step. Any refusal or a cut that does not come back rejects with a LinkError
 * whose text is for the person.
 */
export async function joinByInvite(sat, text, ui) {
  const { q, other } = await readInvite(sat, text, { choose: !!ui.choose });
  const psk = await importPsk(q.psk); // wipes q.psk
  const dev = other ? await guestStatic(sat, q.sid) : await sat.ensureStatic();
  const run = { dev, other, code: null, yes: null, fails: 0, total: 0, channel: null, cancelled: false, stop: deferred() };
  sat.cancelPairing = () => {
    if (run.cancelled) return;
    run.cancelled = true;
    run.stop.reject(refusal('cancelled'));
  };
  if (!other) sat.setStatus('pairing'); // with a Central of its own, this device goes on using it meanwhile
  try {
    for (;;) {
      try {
        const res = await attempt(sat, q, psk, run, ui);
        if (other) await sat.store.delete('guest');
        return res;
      } catch (e) {
        if (run.cancelled) throw refusal('cancelled');
        if (!CUT.has(e?.code)) throw e;
        if (++run.fails > AGAIN_TRIES || ++run.total > AGAIN_TOTAL || nowS(sat.now()) >= q.exp) throw refusal('link-fail');
        ui.onAgain?.();
        await Promise.race([new Promise((r) => setTimeout(r, sat.againMs ?? AGAIN_MS)), run.stop.promise]);
      }
    }
  } catch (e) {
    if (!other) sat.setStatus(sat.rec ? 'idle' : 'none', { error: e?.code });
    // after a cut nobody knows whether the owner said yes: that contact invitation stays, and runs out by itself
    if (run.yes?.link && !['link-fail', 'invite-gone'].includes(e?.code)) ui.unmeet?.(run.yes.link);
    // a library's or the browser's own error is no sentence for people: ours, with the original kept for whoever debugs it
    throw e instanceof LinkError && (TEXT[e.code] || ['already', 'has-central', 'many'].includes(e.code)) ? e : Object.assign(refusal('link-fail'), { cause: e });
  }
}

async function attempt(sat, q, psk, run, ui) {
  const { dev } = run;
  await sat.rvOpen().catch(() => {
    throw refusal('rv-down');
  });
  const conv = sat.rv.conversation(q.sid);
  const hs = await pairingInitiator({ qr: q, psk, deviceStatic: dev, suite: sat.suite, version: 2, invite: true });
  const box = inbox();
  const proto = deferred();
  const early = []; // what comes right after pair.approved (`proto`), before the session exists
  let approved = false;
  let peer = null;
  let channel = null;
  let mine = false; // the channel is the session's from here
  const orStop = (p) => Promise.race([p, box.broken, run.stop.promise]);
  try {
    conv.send(await hs.writeMessage(enc({}), { padTo: RV_FRAME }));
    const f2 = await conv.next(10_000).catch((e) => {
      throw refusal(e.code === 'away' ? 'invite-gone' : 'link-fail');
    });
    const p2 = dec(await hs.readMessage(f2, { padTo: RV_FRAME })); // wrong-hub here when its key is not the link's
    const hubName = cleanName(p2.hub_name, 'Central');
    const hubVer = typeof p2.app_ver === 'string' ? p2.app_ver.slice(0, 32) : '';
    if (!hubNameAllowed(hubName)) throw refusal('hub-name');
    const { device } = sat;
    conv.send(await hs.writeMessage(enc({ device_name: device.name, platform: device.platform, app: device.app, app_ver: sat.appVer, installed: !!device.installed }), { padTo: RV_FRAME }));
    const f4 = await conv.next(STEP_MS);
    const session = hs.session;
    const out = await pairingOutputs(session);
    const { offer, err } = dec(await openFrame(session.recv, f4));
    if (err) throw refusal(String(err).slice(0, 32));
    checkCompact(offer, { lanOnly: false });
    peer = await sat.rtc.createPeer({ iceServers: STUN, lanOnly: false });
    const answer = await peer.accept(offer);
    conv.send(await sealFrame(session.send, enc({ answer })));
    await openFrame(session.recv, await conv.next(STEP_MS));
    conv.close();
    await peer.opened().catch(() => {
      throw refusal('no-path');
    });
    const hubPub = hs.remoteStatic();
    const hubWords = await fingerprintWords(hubPub, wordsVersion(sat.appVer, hubVer));
    channel = await SecureChannel.create({
      session, dcs: peer.channels, role: 'S', ownRole: 'device',
      onMessage: (ch, m) => {
        if (mine) return sat.session?.channel === channel ? sat.sessionHandler(ch, m) : undefined;
        if (m.t === 'ping') return channel.send('ctl', { t: 'pong', n: m.n }).catch(() => {});
        if (m.t === 'proto') proto.resolve(m);
        if (approved || m.t === 'proto') return early.push([ch, m]);
        approved = m.t === 'pair.approved';
        return box.push(m);
      },
      onClose: (code) => {
        box.close(refusal('closed'));
        if (mine && sat.session?.channel === channel) sat.sessionClose(code);
      },
    });
    const hello = await withTimeout(box.take('hello.hub'), STEP_MS);
    const certs = await peer.certs();
    if (!(await verifyBindDigests(out.kBind, out.hh, certs.own, certs.remote, b64urlDecode(hello.bind, 32)))) throw refusal('bind-mismatch');
    const sel = await peer.selected();
    await channel.send('ctl', { t: 'hello', bind: b64url(await computeBindDigests(out.kBind, out.hh, certs.own, certs.remote)), near: verdict(sel), app_ver: sat.appVer, installed: !!device.installed, rtt: Math.round((sel?.rtt ?? 0) * 1000) });
    let ready = await withTimeout(box.take('invite.ready'), STEP_MS);
    run.fails = 0; // the Central is there

    // the code, until it is right. One already right before a cut is sent by itself.
    let person = null;
    for (let wrong = false; !person; ) {
      const code = run.code ?? (await orStop(ui.askCode({ left: ready.left, wrong, hubName, hubWords })));
      run.code = null;
      await channel.send('ctl', { t: 'invite.code', code: String(code) });
      const m = await orStop(withTimeout(box.take('invite.ready', 'pair.for'), STEP_MS));
      if (m.t === 'pair.for') {
        person = m;
        run.code = String(code);
      } else {
        ready = m;
        wrong = true;
      }
    }

    const shown = { hubName, hubWords, person: { kind: person.kind, name: cleanName(person.name, '') }, ...(run.other ? { other: run.other } : {}) };
    const ownWords = await fingerprintWords(dev.publicKey, wordsVersion(sat.appVer, hubVer));
    const no = () => {
      run.cancelled = true;
      throw refusal('cancelled');
    };
    if (run.other && person.kind === 'child') {
      run.declines = true; // a child's device is in the Central of its family, and in no other
      throw hasCentral(run.other);
    }
    // who this device will be, and how: the person's yes, once for each answer the Central gives
    const who = `${person.kind}|${person.name}`;
    while (run.yes?.who !== who) {
      // another device of whoever invites has nothing to choose: it is not the Central of somebody else
      const how = run.other && person.kind === 'adult' ? await orStop(ui.choose(shown)) : 'enter';
      if (!how) no();
      const yes = await orStop(how === 'connect' ? ui.meet(shown) : ui.consent(shown));
      if (yes === 'back' && how !== 'enter') continue;
      if (!yes || yes === 'back') no();
      run.yes = { who, ...(how === 'connect' ? { link: yes.link, home: yes.home } : {}) };
    }
    if (run.yes.link) {
      await channel.send('ctl', { t: 'invite.meet', central: run.other, link: run.yes.link, home: run.yes.home });
      ui.onWait?.({ ...shown, ownWords, connect: true });
      const met = await orStop(withTimeout(box.take('invite.met'), ALLOW_MS));
      channel.shut('closed');
      peer.close();
      return { met: true, hubName, home: met.home, central: hubNameAllowed(cleanName(met.central, '')) ? cleanName(met.central, hubName) : hubName, link: run.yes.link };
    }
    await channel.send('ctl', { t: 'pair.ok' });
    ui.onWait?.({ ...shown, ownWords });
    const ap = await orStop(withTimeout(box.take('pair.approved'), ALLOW_MS));
    // enters as who the person said yes to, or not at all (FR-073)
    if (!samePerson(ap.profile, person)) throw refusal('person-mismatch');
    const keep = { hubPub, hubName, hubVer, words: hubWords, ap, psk0: out.psk0 };
    if (run.other) {
      const { hub_id: hubId } = await sat.keepHub({ ...keep, guest: dev });
      // this conversation ends here, so what a session would have heard first is taken now: its v2 mailbox ids
      const v2 = await withTimeout(proto.promise, PROTO_MS).catch(() => null);
      if (v2) await sat.patchOther(hubId, { v2: { rv_ids: v2.rv_ids, from_day: v2.from_day, expires_at: v2.expires_at } });
      channel.shut('closed');
      peer.close();
      return { guest: true, hubId, hubName: cleanName(ap.hub_name, hubName), person: shown.person };
    }
    const rec = await sat.keepHub(keep);
    mine = true;
    sat.attach(channel, peer, null);
    for (const [ch, m] of early.splice(0)) sat.sessionHandler(ch, m);
    return rec;
  } catch (e) {
    hs.fail(); // a handshake cut short drops its keys now
    conv.close();
    if ((run.cancelled || run.declines) && channel && !channel.closed) {
      // the Central hears «Cancelar» before the close: its words are opened one by one, so it is given time to close first
      await channel.send('ctl', { t: 'pair.decline' }).catch(() => {});
      await Promise.race([box.broken.catch(() => {}), new Promise((r) => setTimeout(r, 2000))]);
    }
    channel?.shut('closed');
    peer?.close();
    throw e;
  }
}

/** The Central's words while there is no session yet: taken by name, in order. A refusal or the close breaks every wait. */
function inbox() {
  const queue = [];
  const waits = [];
  const end = deferred();
  const fail = (e) => {
    end.reject(e);
    for (const w of waits.splice(0)) w.reject(e);
  };
  return {
    broken: end.promise,
    push(m) {
      if (m.t === 'pair.denied') return fail(refusal(TEXT[m.code] ? m.code : 'refused'));
      const i = waits.findIndex((w) => w.types.includes(m.t));
      if (i >= 0) waits.splice(i, 1)[0].resolve(m);
      else queue.push(m);
    },
    take(...types) {
      const i = queue.findIndex((m) => types.includes(m.t));
      if (i >= 0) return Promise.resolve(queue.splice(i, 1)[0]);
      const d = deferred();
      waits.push({ types, resolve: d.resolve, reject: d.reject });
      return Promise.race([d.promise, end.promise]);
    },
    close: fail,
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((a, b) => ((resolve = a), (reject = b)));
  promise.catch(() => {});
  return { promise, resolve, reject };
}

function withTimeout(p, ms) {
  let t;
  return Promise.race([p, new Promise((_, reject) => (t = setTimeout(() => reject(refusal('timeout')), ms)))]).finally(() => clearTimeout(t));
}
