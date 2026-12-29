// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// A node added through the owner's phone (spec 001 FR-055, contracts/node.md §Through a linked device; plan step 9,
// threat rows P5 and P6). The Central side, apart from hub.js, which only hands it the two words and asks it for the
// caps scope:
// - who may ask: a device of the owner's profile marked «Es mío», not suspended, not a local seat (whose role row never
//   carries these words: proto/schemas.js), on its current session, whose frame knows the words (NODE_INTRO_FROM);
// - the approval: an assertion of the welcome thread's class `owner-phone`, op `node.approve`, for a fresh challenge
//   this Central issued over that session (`auth.ask`), with `h` bound to the node's fingerprint (core/assertion.js,
//   unchanged);
// - the run: the Central knocks on the picture's mailbox id, pairs as the XXpsk0 responder with the picture's psk, and
//   stores the computer only when its static key is the one the picture names (`nfp`); `mismatch` stores nothing.
//
// The wire between the Central and the node (the node waits on `sid`; every frame padded to RV_FRAME):
//   Central → node   intro.a {v: 1, hfp}     unauthenticated: «a Central with this fingerprint is coming». The prologue
//                                            binds it and msg2 proves it, so a wrong one only fails the run.
//   node → Central   msg1, msg3, answer      the pairing of core/session.js, the node its initiator, as with a code
//   Central → node   msg2, offer, {}         then the channel, hello.hub/hello, pair.ok and node.approved as for any node
// The node side is Node.viaPhone (proto/node.js).

import { LinkError, b64url, b64urlDecode, base32, utf8 } from '../core/bytes.js';
import { sha256 } from '../core/primitives.js';
import { sameBytes } from '../core/person-common.js';
import { phoneChallenge } from '../core/invite.js';
import { Challenges, verifyAssertion } from '../core/assertion.js';
import { NODE_INTRO_KNOCK, introFingerprint, parseNodeIntroQr } from '../core/qr.js';
import { importPsk, pad } from '../core/noise.js';
import * as ratchet from '../core/ratchet.js';
import { RV_FRAME, openFrame, pairingOutputs, pairingResponder, sealFrame } from '../core/session.js';
import { computeBindDigests, hubFingerprint, verifyBindDigests } from '../core/schedule.js';
import { SecureChannel } from './channel.js';
import { checkCompact } from './sdp.js';
import { INVITE_FROM, NODE_INTRO_FROM, PROTO_V2_FROM, RECORD_DAYS, appVerAtLeast, cleanName, dec, enc, fingerprintWords, nowS, wordsOfFp, wordsVersion } from './common.js';
import { INTRO_CODES } from './schemas.js';

export const INTRO_OP = 'node.approve';
export const INTRO_KNOCK = NODE_INTRO_KNOCK;
/** The scope a Central adds to caps.scopes for a session that may introduce a computer. */
export const INTRO_SCOPE = 'node.introduce';
/** wire.md §Rates: at most this many auth.ask a minute per session; over it, person.err busy and limit.rate. */
export const ASKS_PER_MINUTE = 10;
const MSG_MS = 10_000; // from the knock to msg1, and from msg2 to msg3: the node answers at once
const STEP_MS = 15_000;
const CHANNEL_MS = 30_000;
const STUN = [{ urls: 'stun:stun.elffuss.com:3478' }];

const refusal = (code) => new LinkError(code, code);
/** A challenge belongs to one session of one device: after a reconnection (a new generation) it asks again (78's review). */
const sessionKey = (sess) => `${sess.device_id}/${sess.gen}`;

/** An answer on a session: a closed session (or a word it may not hear, which send() throws at once) loses it quietly. */
function say(sess, ch, m) {
  try {
    return sess.channel.send(ch, m).catch(() => {});
  } catch {
    return Promise.resolve();
  }
}

// ---------------------------------------------------------------- what the phone and the Central compute alike

/** The 32 bytes a node.approve challenge binds: SHA-256(nfp) (contracts/node.md says `h = nfp`; Challenges takes 32). */
export function introH(nfp) {
  return sha256(nfp);
}

/**
 * The node's five fingerprint words from the picture alone (P6): nfp is the first 16 bytes of
 * SHA-256("elffuss-link/v1/fp" || node_static_pub), whose first 55 bits are the words' indices (core/schedule.js
 * fingerprintIndices). `v`: the word list, 2 from WORDS_V2_FROM.
 */
export const nfpWords = wordsOfFp;

/**
 * The WebAuthn challenge for `auth.ch` (core/assertion.js Challenges): SHA-256(L('assert/v1') || hub_id || profile_id
 * || lv("node.approve") || SHA-256(nfp) || ch). The phone has hub_id (SHA-256 of the Central's pinned key) and its
 * profile id from pairing.
 */
export async function introChallenge({ hubId, profileId, nfp, ch }) {
  return phoneChallenge({ hubId, profileId, op: INTRO_OP, h: await introH(nfp), ch });
}

/** The stored owner passkey (pages/central/webauthn.js) as core/assertion.js wants it, or null when it cannot answer here. */
export function ownerCredential(owner) {
  // `be` is fixed for a credential's life and the check refuses a different flag: a passkey stored without it is not offered
  if (!owner || typeof owner.be !== 'boolean' || owner.alg !== -7 || typeof owner.id !== 'string' || typeof owner.spki !== 'string') return null;
  try {
    return { cred_id: b64urlDecode(owner.id), spki: b64urlDecode(owner.spki), alg: -7, be: owner.be, count: Number.isSafeInteger(owner.count) ? owner.count : 0 };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- the Central

export class Introductions {
  constructor(hub) {
    this.hub = hub;
    this.challenges = new Challenges({ now: () => hub.now() });
    this.asks = new Map(); // device_id -> [ms] of its auth.ask in the last minute
    this.running = null; // one introduction at a time, Central-wide
  }

  /**
   * The device behind a session the owner may act from now (a computer to introduce, an invitation: proto/invites.js), or
   * null. `from`: the first frame version that knows those words.
   */
  deviceOf(sess, from = NODE_INTRO_FROM) {
    const h = this.hub;
    if (!sess || sess.node || sess.state !== 'committed' || h.sessions.get(sess.device_id) !== sess) return null;
    const d = h.devices.get(sess.device_id);
    if (!this.mayIntroduce(d)) return null;
    return appVerAtLeast(sess.appVer ?? '', from) ? d : null;
  }

  /** The record's own conditions: the owner's profile, «Es mío», not suspended, not local; and a passkey that can answer. */
  mayIntroduce(d) {
    const h = this.hub;
    return !!d && !d.local && !d.suspended && d.mine === true && d.profile_id === h.ownerProfileId && h.devices.get(d.device_id) === d && !!ownerCredential(h.owner);
  }

  /** caps with INTRO_SCOPE for a session that may introduce (the phone shows its scanner only then); others unchanged. */
  withScope(sess, caps) {
    return this.deviceOf(sess) && !caps.scopes.includes(INTRO_SCOPE) ? { ...caps, scopes: [...caps.scopes, INTRO_SCOPE] } : caps;
  }

  /** hub.onSessionMessage hands both words here; never a cut: a refusal is an answer. */
  onRpc(sess, m) {
    if (m.t === 'auth.ask') return this.ask(sess, m);
    if (m.t === 'node.introduce') return this.introduce(sess, m);
  }

  /**
   * «Es mío» (Link SPEC §21.5) on a device of the owner's profile, with the owner's passkey: the mark this way needs. It
   * changes what the device's session is offered at once. A local device and another profile's device are refused.
   */
  async setMine(devId, on, { uv = false } = {}) {
    const h = this.hub;
    const d = h.devices.get(devId);
    if (!d) throw new LinkError('not-found', 'no such device');
    if (!h.owner) throw new LinkError('passkey-first', 'Crea antes tu passkey en «Seguridad».');
    if (!uv) throw new LinkError('uv-required', 'Confirma con tu passkey');
    if (d.local) throw new LinkError('policy', 'Este ordenador es de todos: no es de nadie en particular.');
    if (on && d.profile_id !== h.ownerProfileId) throw new LinkError('policy', 'Solo un aparato de tu perfil puede ser tuyo.');
    if (!!d.mine === !!on) return;
    if (on) d.mine = true;
    else delete d.mine;
    await h.saveDevices();
    if (on) await h.seclog.record({ kind: 'device.mine', actor: { t: 'owner' }, about: d.profile_id ?? null, target: { t: 'device', device: devId }, outcome: 'allowed' });
    else await h.invites.deviceGone(devId);
    const s = h.sessions.get(devId);
    if (s?.state === 'committed') await say(s, 'ctl', { t: 'caps', caps: h.scoped(s, await h.caps(s.appVer)) });
  }

  /** `auth.ask {op, h}`: a fresh challenge for this session and op, or person.err. */
  async ask(sess, m) {
    const h = this.hub;
    const err = (code) => say(sess, 'rpc', { t: 'person.err', code });
    const invite = m.op !== INTRO_OP; // the owner's phone and an invitation (proto/invites.js)
    const d = this.deviceOf(sess, invite ? INVITE_FROM : NODE_INTRO_FROM);
    if (!d) return err('not-found');
    const now = h.now();
    const times = (this.asks.get(d.device_id) ?? []).filter((t) => t > now - 60_000);
    if (times.length >= ASKS_PER_MINUTE) {
      this.asks.set(d.device_id, times);
      await h.seclog.record({ kind: 'limit.rate', actor: { t: 'device', device: d.device_id, profile: d.profile_id }, about: d.profile_id, outcome: 'limited' });
      return err('busy');
    }
    times.push(now);
    this.asks.set(d.device_id, times);
    let hb;
    try {
      hb = b64urlDecode(m.h, 32);
    } catch {
      return err('not-found');
    }
    const { cid, ch } = await this.challenges.issue({ hubId: h.hubId, profileId: b64urlDecode(h.ownerProfileId, 16), op: m.op, h: hb, session: sessionKey(sess) });
    await say(sess, 'rpc', { t: 'auth.ch', op: m.op, cid: b64url(cid), ch: b64url(ch), ...(invite ? { cred: h.owner.id } : {}) });
  }

  /**
   * `node.introduce {rid, qr, name, auth}`. The checks, in order (each a closed code in node.introduced):
   *  1. a session that may introduce (deviceOf)                                  → denied, and the session stays
   *  2. no other introduction under way                                           → busy
   *  3. the picture, with the node parser: expired                                → expired; anything else wrong → denied
   *  4. the assertion: the challenge known, unexpired, for node.approve, this profile and SHA-256(nfp), issued over this
   *     device's session; then core/assertion.js (class owner-phone, origin https://elffuss.com, rpId, UP and UV, BE,
   *     signature)                                                                → uv-required (a fact: pair.failed)
   *  5. the node at `sid`: knock, msg1 under the psk, msg3                       → unreachable
   *  6. its static key against nfp                                                → mismatch, nothing stored (a fact)
   *  7. not one of this Central's devices                                         → denied
   *  8. the channel: hello.hub/hello bound to the DTLS keys, then pair.ok        → unreachable
   *  9. the device still may introduce (it could be suspended meanwhile)         → denied
   * Then the node is stored (node.added, the device as actor, a notice always) and the answer is {ok: true, name}.
   */
  async introduce(sess, m) {
    const h = this.hub;
    const answer = (x) => say(sess, 'rpc', { t: 'node.introduced', rid: m.rid, ...x });
    const d = this.deviceOf(sess);
    if (!d) return answer({ ok: false, code: 'denied' });
    if (this.running) return answer({ ok: false, code: 'busy' });
    const run = (this.running = { device: d.device_id });
    let n;
    try {
      n = await this.run(sess, d, m);
    } catch (e) {
      return answer({ ok: false, code: INTRO_CODES.includes(e?.code) ? e.code : 'unreachable' });
    } finally {
      if (this.running === run) this.running = null;
    }
    return answer({ ok: true, name: n.name });
  }

  async run(sess, d, m) {
    const h = this.hub;
    const q = parseNodeIntroQr(m.qr, nowS(h.now()));
    if (!q.ok) throw refusal(q.code === 'qr-expired' ? 'expired' : 'denied');
    try {
      await this.checkAssertion(d, m.auth, await introH(q.nfp), sess);
    } catch (e) {
      q.psk.fill(0);
      await h.seclog.record({ kind: 'pair.failed', actor: { t: 'device', device: d.device_id, profile: d.profile_id }, about: d.profile_id, what: 'pairing', code: 'uv-required', outcome: 'denied' });
      throw e?.code === 'uv-required' ? e : refusal('uv-required');
    }
    const got = await this.connect(q, d, m.name);
    if (!this.mayIntroduce(h.devices.get(d.device_id))) {
      got.channel.shut('denied');
      throw refusal('denied');
    }
    return this.store(got, d);
  }

  /**
   * Step 4, and the same for an invitation (proto/invites.js): the owner's passkey answered the challenge this session
   * asked for `op` over `h`. Throws LinkError('uv-required') on anything off; on success the counter is kept.
   */
  async checkAssertion(d, auth, hb, sess, { op = INTRO_OP, cls = 'owner-phone' } = {}) {
    const h = this.hub;
    const cred = ownerCredential(h.owner);
    if (!cred) throw refusal('uv-required');
    let cid, id, cdj, ad, sig;
    try {
      cid = b64urlDecode(auth.cid, 16);
      id = b64urlDecode(auth.id);
      cdj = b64urlDecode(auth.cdj);
      ad = b64urlDecode(auth.ad);
      sig = b64urlDecode(auth.sig);
    } catch {
      throw refusal('uv-required');
    }
    const profileId = b64urlDecode(h.ownerProfileId, 16);
    const c = this.challenges.take(cid, { op, profileId, h: hb });
    if (c.session !== sessionKey(sess)) throw refusal('uv-required'); // issued over another session, or before a reconnection
    const res = await verifyAssertion({ cred, id, cdj, ad, sig }, {
      challenge: c.challenge, cls, op, profileId,
      session: { kind: 'device', local: !!d.local, ownerProfile: d.profile_id === h.ownerProfileId, mine: d.mine === true },
    });
    if (res.count > cred.count && h.owner) await h.setOwnerCount(res.count); // kept in the owner record (spec 001 S3)
  }

  /** Steps 5 to 8: the pairing with the node, as its responder. Resolves {info, out, channel, peer}. */
  async connect(q, d, phoneName) {
    const h = this.hub;
    if (!h.rv || h.rv.closed) {
      q.psk.fill(0);
      throw refusal('unreachable');
    }
    const hfp = await hubFingerprint(h.me.static.publicKey);
    const psk = await importPsk(q.psk); // wipes q.psk
    const conv = h.rv.conversation(q.sid);
    const next = (ms) => conv.next(ms).catch(() => {
      throw refusal('unreachable');
    });
    let hs = null;
    let peer = null;
    let channel = null;
    try {
      conv.send(pad(enc({ t: INTRO_KNOCK, v: 1, hfp: b64url(hfp) }), RV_FRAME));
      const f1 = await next(MSG_MS);
      hs = await pairingResponder({ sid: q.sid, hfp, exp: q.exp, psk, hubStatic: h.me.static, suite: h.suite });
      await hs.readMessage(f1, { padTo: RV_FRAME }).catch(() => {
        throw refusal('unreachable'); // not under the picture's psk: someone else on that id
      });
      conv.send(await hs.writeMessage(enc({ hub_name: h.name, app_ver: h.appVer }), { padTo: RV_FRAME }));
      const f3 = await next(MSG_MS);
      const p = await hs.readMessage(f3, { padTo: RV_FRAME }).then(dec, () => {
        throw refusal('unreachable');
      });
      const rs = hs.remoteStatic();
      if (!sameBytes(await introFingerprint(rs), q.nfp)) {
        // P6: the picture named another computer. Nothing is stored; the node hears nothing more and its try runs out.
        await h.seclog.record({ kind: 'pair.failed', actor: { t: 'device', device: d.device_id, profile: d.profile_id }, about: d.profile_id, what: 'pairing', code: 'mismatch', outcome: 'denied' });
        throw refusal('mismatch');
      }
      const devId = base32(await sha256(rs));
      if (h.devices.has(devId)) throw refusal('denied'); // one of this Central's devices: unlink it there first
      const session = hs.session;
      const out = await pairingOutputs(session);
      const appVer = typeof p?.app_ver === 'string' ? p.app_ver.slice(0, 32) : '';
      const info = {
        pub: rs, device_id: devId, app_ver: appVer, platform: cleanName(p?.platform, '?'),
        // the name the owner gave on the phone, else the one the computer says
        name: cleanName(phoneName, '') || cleanName(p?.device_name, 'Ordenador'),
      };
      info.words_v = wordsVersion(h.appVer, appVer);
      info.words = await fingerprintWords(rs, info.words_v);
      peer = await h.rtc.createPeer({ iceServers: STUN, lanOnly: false });
      conv.send(await sealFrame(session.send, enc({ offer: await peer.offer() })));
      const { answer } = dec(await openFrame(session.recv, await next(STEP_MS)));
      checkCompact(answer, { lanOnly: false });
      await peer.complete(answer);
      conv.send(await sealFrame(session.send, enc({})));
      conv.close();
      await withTimeout(peer.opened(), CHANNEL_MS);
      const hello = deferred();
      const satOk = deferred();
      channel = await SecureChannel.create({
        session, dcs: peer.channels, role: 'H', peerRole: 'node',
        onMessage: (ch, msg) => {
          if (msg.t === 'hello') hello.resolve(msg);
          else if (msg.t === 'pair.ok') satOk.resolve(true);
          else if (msg.t === 'pair.decline') satOk.resolve(false);
          else if (msg.t === 'ping') channel.send('ctl', { t: 'pong', n: msg.n }).catch(() => {});
        },
        onClose: () => {
          hello.resolve(null);
          satOk.resolve(false);
        },
      });
      const certs = await peer.certs();
      await channel.send('ctl', { t: 'hello.hub', bind: b64url(await computeBindDigests(out.kBind, out.hh, certs.own, certs.remote)), ...h.verFor(appVer) });
      const m = await withTimeout(hello.promise, STEP_MS);
      if (!m || !(await verifyBindDigests(out.kBind, out.hh, certs.own, certs.remote, b64urlDecode(m.bind, 32)))) {
        if (m) await h.log('bind-mismatch', { note: 'posible intermediario' });
        throw refusal('unreachable');
      }
      // a node confirms by itself here, as with a typed code: the owner confirmed on the phone with the passkey
      if (!(await withTimeout(satOk.promise, CHANNEL_MS))) throw refusal('unreachable');
      return { info, out, channel, peer };
    } catch (e) {
      hs?.fail?.();
      conv.close();
      channel?.shut(e?.code === 'mismatch' ? 'mismatch' : 'handshake');
      peer?.close();
      throw e instanceof LinkError && INTRO_CODES.includes(e.code) ? e : refusal('unreachable');
    }
  }

  /** As hub.approveNode, without a window: stored under `nodes`, serving the owner's profile; node.approved. */
  async store({ info, out, channel, peer }, d) {
    const h = this.hub;
    const now = h.now();
    const old = h.nodes.get(info.device_id);
    if (old) await h.nodes.forget(info.device_id); // added again: what it serves and its pauses start over
    const link = {
      pub: b64url(info.pub), fp: info.words.join(' · '), fp_v: info.words_v, expires_at: now + RECORD_DAYS * 86_400_000,
      min_version: Math.max(1, old?.min_version ?? 1),
    };
    const capable = appVerAtLeast(info.app_ver, PROTO_V2_FROM);
    if (capable || old?.v2_capable) link.v2_capable = true;
    if (old?.offered_version) link.offered_version = old.offered_version;
    if (old?.v2_listen || (!old && capable)) link.v2_listen = true;
    const names = [...h.nodes.recs.values()].map((x) => x.name);
    const n = await h.nodes.add({ device_id: info.device_id, name: uniqueName(info.name, names), platform: info.platform, ownerProfile: h.ownerProfileId, link });
    const prevKeys = old ? await h.keys.get(h.keyOf(n.device_id)) : null;
    await h.keys.put(h.keyOf(n.device_id), await ratchet.newHubRecord(out.psk0, nowS(now), prevKeys));
    await h.resubscribe();
    // its session before its approval: a node says node.state as soon as it is approved, and that must land here
    h.adoptNodeSession(n.device_id, channel, peer, 0);
    await channel.send('ctl', { t: 'node.approved', device_id: n.device_id, hub_name: h.name, ...(await h.rvIdsFor(n)) });
    await h.offerV2(n, channel, info.app_ver).catch(() => {});
    await h.seclog.record({ kind: 'node.added', actor: { t: 'device', device: d.device_id, profile: d.profile_id }, about: null, target: { t: 'node', node: n.device_id }, outcome: 'allowed' });
    h.emit({ type: 'node-introduced', node: h.nodes.view().find((x) => x.id === n.device_id), device: d.device_id });
    await h.resubscribe();
    return n;
  }
}

/** «Portátil (2)», within the 40 characters node.introduced allows. */
function uniqueName(name, taken) {
  if (!taken.includes(name)) return name;
  for (let i = 2; ; i++) {
    const tail = ` (${i})`;
    const n = `${[...name].slice(0, 40 - tail.length).join('')}${tail}`;
    if (!taken.includes(n)) return n;
  }
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  let done = false;
  return { promise, resolve: (v) => !done && ((done = true), resolve(v)) };
}

function withTimeout(p, ms) {
  let t;
  return Promise.race([p, new Promise((_, reject) => (t = setTimeout(() => reject(refusal('unreachable')), ms)))]).finally(() => clearTimeout(t));
}
