// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
// «Personas» on this device (001 people-in-chat, F3): the person's identity, their inbox at the mailbox (mb.elffuss.com),
// invitations by link or QR, and one-to-one messages sealed end to end. No DOM here: people/ui.js paints what this
// keeps, and the Node tests drive it against a local mb (tests/people-core.test.mjs).
//
// Built only on elffuss-people/v1 (the pinned copy under ../link/people/, link-sync.mjs) and the mailbox client of the
// same commit. What this file adds is the app's glue, as the plan and the data model say:
//
//   identity     an IK made here (non-extractable; its PKCS#8 wrapped in a local vault key for a later device transfer),
//                one device: DK, a certificate, a roster of one, an inbox at mb with a proof of work, and prekeys there
//                (a signed prekey, the ML-KEM-768 one of suite 2, and one-time prekeys, topped up as they are taken)
//   invitations  the inviter opens an invite inbox with a single-use cap and its sealed card (card.put), and gives the
//                link https://elffuss.com/i#… (payload: invite.js); the acceptor reads the card, writes msg1, the
//                inviter answers msg2. The mailbox keeps only envelope sizes (home/wire.js ENV_SIZES), so each
//                handshake message travels SEALED (envelope.js): msg1 to the invitation's static key `ie` in the
//                invite inbox, msg2 to each of the acceptor's devices as {invite_msg2: {ib, m}} (canonical JSON, so its
//                first byte «{» can never be a session inner, whose first byte is its version, 1). The acceptor's
//                handshake waits for msg2, possibly for days: it is kept in the store (freezeHs / thawHs), so closing
//                the page does not spend the invitation for nothing.
//   messages     X3DH from the bundle the cap takes (take), then the Double Ratchet (session.js); every change a
//                message makes (the ratchet, the message, a spent one-time prekey, the state counter) goes in one
//                store batch. Receipts: «delivered» when it is stored here, «read» when the chat is opened.
//
// One tab at a time runs it (a Web Lock): two tabs watching one inbox would each advance the ratchet. Another tab sees
// the same people and messages from the store and says the people are open elsewhere.
//
//   const people = createPeople({ store, dir, mb, now })
//   await people.load()            → 'none' (no identity yet) | 'ready'
//   people.addEventListener('change', …)
import { concat, wipe } from '../link/core/bytes.js';
import { canonicalBytes, parseCanonical } from '../link/core/canon.js';
import { MLKEM768 } from '../link/core/mlkem.js';
import { CipherState, Handshake, NKpsk0, hybridSuite, importPsk } from '../link/core/noise.js';
import { P256, randomBytes } from '../link/core/primitives.js';
import { SUITE_PQ, checkDisplayName, dec, enc, equalCT, nfcTrim } from '../link/people/common.js';
import * as envelope from '../link/people/envelope.js';
import * as id from '../link/people/identity.js';
import * as inv from '../link/people/invite.js';
import * as msg from '../link/people/message.js';
import * as ses from '../link/people/session.js';
import * as sig from '../link/people/sig.js';
import * as x3dh from '../link/people/x3dh.js';
import { attachCiphertextLength, decryptAttachment, encryptAttachment } from '../link/people/attach.js';
import { createMb, makePrekeys, publishPrekeys } from '../link/people/transport-mb.js';

export const SUITE = SUITE_PQ;
const FEATURES = Object.freeze({ proto: 1, suites: [1, 2], kinds: ['text', 'receipt'] });
const OPK_POOL = 20;
const MAX_NAME = id.MAX_PERSON_NAME;
const pad13 = (n) => String(n).padStart(13, '0');

export class PeopleError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'PeopleError';
    this.code = code;
  }
}

// ---------------------------------------------------------------- the acceptor's handshake, kept across a reload

let protos = null;
/** SymmetricState is not exported by noise.js: its prototype comes from a throwaway handshake, once. */
async function hsProtos() {
  if (protos) return protos;
  const rs = (await P256.generate()).publicKey;
  const t = await Handshake.create({ pattern: NKpsk0, suite: P256, initiator: true, prologue: new Uint8Array(0), rs, psks: [await importPsk(randomBytes(32))] });
  protos = { ss: Object.getPrototypeOf(t.ss) };
  return protos;
}

/**
 * Plain data (and CryptoKeys) the store can keep: everything but the suite's functions. The ephemeral ML-KEM key of
 * suite 2 (`e1`) is an opaque object the store refuses (core/mlkem.js): it goes wrapped with the device's AES-KW key.
 */
export async function freezeHs(hs, kw, kem = MLKEM768) {
  if (hs.busy || hs.failed) throw new PeopleError('state', 'a handshake in use or failed is not kept');
  const { suite, verifyRemoteStatic, ss, e1, ...rest } = hs;
  const e1w = e1 ? { publicKey: e1.publicKey, wrapped: await kem.wrapPrivate(kw, e1.privateKey) } : null;
  return { ...rest, e1w, ss: { h: ss.h, ck: ss.ck, cs: { k: ss.cs.k, n: ss.cs.n, max: ss.cs.max, failed: ss.cs.failed } } };
}

/** A handshake again, from freezeHs's data, for the invitation's suite. Each call gives a fresh one. */
export async function thawHs(snap, suite, kw, kem = MLKEM768) {
  const p = await hsProtos();
  const { e1w, ...rest } = structuredClone(snap);
  const hs = Object.assign(Object.create(Handshake.prototype), rest);
  hs.e1 = e1w ? { publicKey: e1w.publicKey, privateKey: await kem.unwrapPrivate(kw, e1w.wrapped, { publicKey: e1w.publicKey }) } : null;
  hs.suite = suite === SUITE_PQ ? hybridSuite(P256, kem) : P256;
  hs.verifyRemoteStatic = null;
  hs.ss = Object.assign(Object.create(p.ss), hs.ss);
  hs.ss.cs = Object.assign(Object.create(CipherState.prototype), hs.ss.cs);
  return hs;
}

/** The device's key-wrapping key: non-extractable AES-KW, for the ML-KEM private keys it keeps (core/mlkem.js). */
const newKw = () => crypto.subtle.generateKey({ name: 'AES-KW', length: 256 }, false, ['wrapKey', 'unwrapKey']);

// ---------------------------------------------------------------- the runtime

/**
 * @param {object} o
 * @param {() => Promise<object>} o.openStore   the identity's store, given its person_id (base64url)
 * @param {object} o.dir                        store.js directory()
 * @param {object} [o.mb]                       transport-mb createMb()
 * @param {() => number} [o.now]                milliseconds
 * @param {(fn) => Promise} [o.leader]          runs fn while this tab is the one that may run (a Web Lock)
 * @param {string} [o.linkBase]                 where invitation links point: https://elffuss.com/i# (the preview copy,
 *                                              pre.elffuss.com, gives its own, so a link made there is tried there)
 */
export function createPeople({ openStore, dir, mb = createMb(), now = () => Date.now(), kem = MLKEM768, leader = null, log = () => {}, linkBase = inv.LINK_PREFIX } = {}) {
  const ev = new EventTarget();
  const nowS = () => Math.floor(now() / 1000);
  let store = null;
  let me = null;           // { ik, ikPub, personId, name, roster, vault, kVault, fp, created }
  let device = null;       // { dk, dkPub, deviceId, tok, inboxId, cert, kw, spk, kemWrapped, kemPub, kemId, opkNext, seq, stateCtr }
  const contacts = new Map(); // personId64 → contact
  const invites = new Map();  // ib64 → my open invitation
  const pending = new Map();  // ib64 → an invitation I accepted, waiting for msg2
  let owner = null;
  let sender = null;
  let state = 'loading';      // 'none' | 'ready' | 'elsewhere' | 'loading'
  let online = false;
  let running = false;        // this tab holds the lock
  let chain = Promise.resolve();
  let retry = 0;
  let retryTimer = null;
  let kemCache = null;        // the device's ML-KEM prekey, unwrapped once per page

  const emit = (what, detail = {}) => ev.dispatchEvent(Object.assign(new Event('change'), { what, ...detail }));
  /** One thing at a time: receiving and sending both move the ratchet. */
  const serial = (fn) => {
    const run = chain.then(fn);
    chain = run.catch(() => {});
    return run;
  };
  const me64 = () => enc(me.personId);
  const devKem = async () => (kemCache ??= await kem.unwrapPrivate(device.kw, device.kemWrapped, { publicKey: device.kemPub }));
  const meFor = () => ({ dk: device.dk, dkPub: device.dkPub, inboxId: device.inboxId, personId: me.personId, deviceId: device.deviceId });

  // ---------------------------------------------------------------- load

  async function load() {
    const pid = await dir.adult();
    if (!pid) {
      state = 'none';
      emit('state');
      return state;
    }
    store = await openStore(pid);
    await readAll();
    const got = await lead();
    // what has expired goes before anything shows, with or without a network (Kiko: «para siempre de verdad»)
    if (got) { await sweep().catch((e) => log('sweep', e)); startSweeper(); }
    state = got ? 'ready' : 'elsewhere';
    emit('state');
    if (got) connect().catch((e) => log('connect', e));
    return state;
  }

  /**
   * Become the tab that runs (the Web Lock). Resolves true at once when no other tab holds it, false when one does;
   * in that case this tab takes over by itself when the other one closes.
   */
  let leading = null;
  function lead() {
    if (running) return Promise.resolve(true);
    if (!leader) { running = true; return Promise.resolve(true); }
    if (leading) return leading;
    leading = new Promise((resolve) => {
      let answered = false;
      leader(async () => {
        running = true;
        if (!answered) { answered = true; resolve(true); return new Promise(() => {}); }
        // the other tab closed: this one runs from now on
        await readAll();
        await sweep().catch((e) => log('sweep', e));
        startSweeper();
        state = 'ready';
        emit('state');
        connect().catch((e) => log('connect', e));
        return new Promise(() => {});
      }).catch((e) => log('leader', e));
      setTimeout(() => { if (!answered) { answered = true; resolve(false); } }, 300);
    });
    return leading;
  }

  async function readAll() {
    me = await store.get('me');
    device = await store.get('device');
    contacts.clear();
    for (const { value } of await store.list('contact:')) contacts.set(value.personId, value);
    invites.clear();
    for (const { value } of await store.list('invite:')) {
      if (value.state === 'open' && value.exp <= nowS()) continue;
      invites.set(value.ib64, value);
    }
    pending.clear();
    for (const { value } of await store.list('pend:')) pending.set(value.ib64, value);
  }

  /** Another tab changed the store: read it again (the tab that runs never needs to). */
  async function refresh() {
    if (running || !store) return;
    await readAll();
    emit('refresh');
  }

  // ---------------------------------------------------------------- identity

  async function createMe(name) {
    if (me) throw new PeopleError('exists', 'this browser already has a person');
    const clean = checkDisplayName(nfcTrim(String(name ?? '')), MAX_NAME, 'name');
    if (!(await lead())) throw new PeopleError('elsewhere', 'open in another tab');
    const g = await sig.generateIdentity();
    const kVault = await sig.newLocalVaultKey();
    const wrapped = await sig.wrapVault(kVault, g.publicKey, g.pkcs8);
    wipe(g.pkcs8);
    const personId = await id.personId(g.publicKey);
    const tok = randomBytes(32);
    const dk = await P256.generate();
    const inboxId = await id.inboxIdFromTok(tok);
    const t = nowS();
    const cert = await id.makeCert(g.privateKey, { ikPub: g.publicKey, dkPub: dk.publicKey, inboxId, features: FEATURES, created: t });
    const deviceId = await id.deviceId(dk.publicKey);
    const roster = await id.makeRoster(g.privateKey, { ikPub: g.publicKey, seq: 0, certs: [cert], ts: t });
    // The inbox first: without it nobody can write here, so nothing is kept until mb has it.
    await ensureConn();
    await owner.open(tok);
    const pk = await makePrekeys({ ik: g.privateKey, deviceId, suite: SUITE, count: OPK_POOL });
    await publishPrekeys(owner, tok, pk);
    const kw = await newKw();
    me = { ik: g.privateKey, ikPub: g.publicKey, personId, name: clean, roster, vault: { kind: 'local', wrapped }, kVault, fp: await id.fingerprint(g.publicKey), created: now() };
    device = { dk: dk.privateKey, dkPub: dk.publicKey, deviceId, tok, inboxId, cert, kw, spk: pk.secret.spkPair, kemWrapped: await kem.wrapPrivate(kw, pk.secret.kemPriv), kemPub: pk.spk.kem_pub, kemId: pk.secret.kemId, opkNext: OPK_POOL + 1, seq: 0, stateCtr: 0 };
    kemCache = pk.secret.kemPriv;
    store = await openStore(enc(personId));
    const ops = [{ put: ['me', me] }, { put: ['device', device] }];
    for (const [k, v] of pk.secret.opk) ops.push({ put: [`opk:${k}`, v] });
    await store.batch(ops);
    await dir.setAdult(enc(personId));
    state = 'ready';
    emit('state');
    await watchAll();
    return { name: me.name, personId: me64() };
  }

  async function setMyName(name) {
    const clean = checkDisplayName(nfcTrim(String(name ?? '')), MAX_NAME, 'name');
    me = { ...me, name: clean };
    await store.put('me', me);
    emit('me');
  }

  // ---------------------------------------------------------------- the mailbox

  async function ensureConn() {
    if (!owner || owner.conn.closed) {
      owner = await mb.owner();
      owner.ondeposit = (d) => serial(() => onDeposit(d)).catch((e) => log('deposit', e));
      owner.onclose = () => lost();
    }
    if (!sender || sender.conn.closed) {
      sender = await mb.sender();
      sender.onclose = () => lost();
    }
  }

  function lost() {
    if (online) { online = false; emit('online'); }
    if (!running || retryTimer) return;
    const wait = Math.min(30_000, 1000 * 2 ** Math.min(retry++, 5));
    retryTimer = setTimeout(() => { retryTimer = null; connect().catch((e) => log('reconnect', e)); }, wait);
  }

  async function connect() {
    if (!me || !running) return;
    try {
      await ensureConn();
      const r = await owner.open(device.tok);
      if (r.created) await reRegister();
      else if (r.stateCtr > device.stateCtr) await restored();
      await watchAll();
      retry = 0;
    } catch (e) {
      log('connect', e);
      lost();
    }
  }

  async function watchAll() {
    await owner.watch(device.tok);
    for (const i of invites.values()) {
      if (i.state !== 'open') continue;
      try {
        await owner.open(i.tokIb, { create: false });
        await owner.watch(i.tokIb);
      } catch {
        await dropInvite(i, 'expired');
      }
    }
    online = true;
    emit('online');
    await serial(() => backlog());
    await drainOutbox();
    pendingDownloads().catch((e) => log('download', e));
  }

  /** Everything that came while this page was closed, oldest first. */
  async function backlog() {
    for (const i of [...invites.values()].filter((x) => x.state === 'open')) {
      for (const it of await owner.fetch(i.tokIb)) await onDeposit({ inboxId: i.ib, seq: it.seq, envelope: it.envelope });
    }
    for (;;) {
      const items = await owner.fetch(device.tok);
      if (!items.length) break;
      for (const it of items) await onDeposit({ inboxId: device.inboxId, seq: it.seq, envelope: it.envelope }, { noAck: true });
      await owner.ack(device.tok, items.at(-1).seq, device.stateCtr);
      if (items.length < 200) break;
    }
  }

  /** mb lost this inbox (wiped): open it again with its caps and prekeys. */
  async function reRegister() {
    for (const c of contacts.values()) if (c.capFrom && c.state !== 'blocked') await owner.capsAdd(device.tok, c.capFrom);
    for (const p of pending.values()) await owner.capsAdd(device.tok, p.capFor);
    if (device.push) await owner.pushSet(device.tok, device.push).catch((e) => log('push', e));
    const pk = await makePrekeys({ ik: me.ik, deviceId: device.deviceId, suite: SUITE, firstOpkId: device.opkNext, count: OPK_POOL });
    await publishPrekeys(owner, device.tok, pk);
    device = { ...device, spk: pk.secret.spkPair, kemWrapped: await kem.wrapPrivate(device.kw, pk.secret.kemPriv), kemPub: pk.spk.kem_pub, kemId: pk.secret.kemId, opkNext: device.opkNext + OPK_POOL };
    kemCache = pk.secret.kemPriv;
    const ops = [{ put: ['device', device] }];
    for (const [k, v] of pk.secret.opk) ops.push({ put: [`opk:${k}`, v] });
    await store.batch(ops);
  }

  /** This store is older than what mb saw (a restored backup): the sessions are stale; new ones start on the next message. */
  async function restored() {
    const ops = (await store.list('session:')).map(({ key }) => ({ del: key }));
    await store.batch(ops);
  }

  // ---------------------------------------------------------------- invitations (inviter)

  async function invite(forName = '') {
    need();
    const forClean = forName ? checkDisplayName(nfcTrim(forName), MAX_NAME, 'name') : '';
    const tokIb = randomBytes(32);
    const ib = await id.inboxIdFromTok(tokIb);
    const cap = randomBytes(16);
    const s = randomBytes(16);
    const exp = nowS() + inv.INVITE_TTL;
    await ensureConn();
    await owner.open(tokIb);
    await owner.capsAdd(tokIb, cap, { single: true, exp });
    const ie = await P256.generate();
    const k = await kem.generate();
    const card = await inv.makeCard(me.ik, { suite: SUITE, iePub: ie.publicKey, kemPub: k.publicKey, ikPub: me.ikPub, roster: me.roster, name: me.name, photo: null, exp });
    const cardCt = await inv.sealCard(s, ib, exp, card);
    await owner.cardPut(tokIb, cardCt, { maxReads: 5, exp });
    const payload = inv.encodePayload({ suite: SUITE, ib, cap, s, exp, inPerson: false, firstName: me.name });
    const rec = { ib64: enc(ib), tokIb, ib, cap, s, exp, ie, kemWrapped: await kem.wrapPrivate(device.kw, k.privateKey), kemPub: k.publicKey, suite: SUITE, forName: forClean, state: 'open', payload, cardCt, created: now(), link: linkBase + enc(payload) };
    await store.put(`invite:${rec.ib64}`, rec);
    invites.set(rec.ib64, rec);
    await owner.watch(tokIb);
    emit('invites');
    return { id: rec.ib64, link: rec.link, exp, forName: forClean };
  }

  async function cancelInvite(ib64) {
    const i = invites.get(ib64);
    if (!i) return;
    try { await owner?.close(i.tokIb); } catch { /* gone already */ }
    await dropInvite(i, 'cancelled');
  }

  async function dropInvite(i, why) {
    invites.delete(i.ib64);
    await store.del(`invite:${i.ib64}`);
    log('invite', why);
    emit('invites');
  }

  /** A msg1 in one of my invite inboxes: answer with msg2 and keep the acceptor as a contact. */
  async function onMsg1(i, env) {
    if (i.state !== 'open' || i.exp <= nowS()) return;
    const { inner: msg1 } = await envelope.open({ dk: i.ie.privateKey, dkPub: i.ie.publicKey, inboxId: i.ib, envelope: env });
    const payload = inv.decodePayload(i.payload);
    const kemPriv = await kem.unwrapPrivate(device.kw, i.kemWrapped, { publicKey: i.kemPub });
    let read;
    try { read = await inv.readMsg1({ payload, cardCt: i.cardCt, ie: i.ie, kemPriv, msg1, kem }); } finally { kemPriv.wipe(); }
    const { hs, acceptor } = read;
    if (equalCT(acceptor.personId, me.personId)) { inv.abandon(hs); return; }
    const capFrom = randomBytes(16);
    await owner.capsAdd(device.tok, capFrom);
    const msg2 = await inv.writeMsg2({ hs, me: { ik: me.ik, roster: me.roster, caps: [{ deviceId: device.deviceId, cap: capFrom }] } });
    const frame = canonicalBytes({ invite_msg2: { ib: i.ib64, m: enc(msg2) } });
    for (const d of acceptor.devices) {
      const c = acceptor.caps.find((x) => equalCT(x.deviceId, d.deviceId));
      const sealed = await envelope.seal({ suite: payload.suite, inboxId: d.inboxId, dkPub: d.dkPub, inner: frame });
      await sender.drop(d.inboxId, c.cap, sealed, { notify: true });
    }
    const pid = enc(acceptor.personId);
    const old = contacts.get(pid);
    const matches = !i.forName || inv.nameMatches(i.forName, acceptor.name);
    const contact = {
      ...(old ?? {}),
      personId: pid, ikPub: acceptor.ikPub, roster: acceptor.roster, devices: acceptor.devices, removed: [],
      name: acceptor.name, localName: old?.localName || i.forName || acceptor.name,
      verified: old?.verified ?? false, state: old?.state === 'blocked' ? 'blocked' : matches ? 'ok' : 'pending', askedFor: i.forName,
      capsTo: Object.fromEntries(acceptor.caps.map((x) => [enc(x.deviceId), x.cap])), capFrom,
      from: 'invite', created: old?.created ?? now(), lastTs: old?.lastTs ?? now(), lastText: old?.lastText ?? '', unread: old?.unread ?? 0,
      chatId: enc(await msg.dmChatId(me.personId, acceptor.personId)),
    };
    // The invitation's keys go at the first valid msg1 (plan §Invitations); the invite inbox closes.
    contacts.set(pid, contact);
    invites.delete(i.ib64);
    await store.batch([{ put: [`contact:${pid}`, contact] }, { del: `invite:${i.ib64}` }]);
    try { await owner.close(i.tokIb); } catch { /* mb deletes it at exp anyway */ }
    emit('contacts', { personId: pid, joined: true, invite: i.ib64 });
  }

  // ---------------------------------------------------------------- invitations (acceptor)

  /** What an invitation says, before accepting: { firstName, name, photo, exp, own, known }. */
  async function readInvitation(text) {
    let payload;
    // the official link, this copy's own link (linkBase), or the bare payload
    let t = String(text ?? '').trim();
    if (t.startsWith(linkBase)) t = t.slice(linkBase.length);
    try { payload = inv.parseInvitation(t); } catch { throw new PeopleError('invalid', 'not an Elffuss invitation'); }
    if (inv.isExpired(payload, nowS())) throw new PeopleError('expired', 'the invitation has expired');
    await ensureConn();
    let cardCt;
    try { cardCt = await sender.cardGet(payload.ib, payload.cap); } catch { throw new PeopleError('gone', 'the invitation is no longer valid'); }
    const card = await inv.openCard(payload, cardCt);
    const pid = enc(card.personId);
    return { text: String(text).trim(), payload, cardCt, card, personId: pid, name: card.name, photo: card.photo, exp: payload.exp, own: !!me && equalCT(card.personId, me.personId), known: contacts.has(pid) && contacts.get(pid).state !== 'gone' };
  }

  async function acceptInvitation(preview) {
    need();
    if (preview.own) throw new PeopleError('own', 'this is your own invitation');
    const { payload, cardCt, card } = preview;
    if (inv.isExpired(payload, nowS())) throw new PeopleError('expired', 'the invitation has expired');
    await ensureConn();
    const capFor = randomBytes(16);
    await owner.capsAdd(device.tok, capFor);
    const { msg1, hs } = await inv.writeMsg1({ payload, cardCt, card, me: { ik: me.ik, ikPub: me.ikPub, roster: me.roster, name: me.name, caps: [{ deviceId: device.deviceId, cap: capFor }] }, kem });
    const sealed = await envelope.seal({ suite: payload.suite, inboxId: payload.ib, dkPub: card.iePub, inner: msg1 });
    const ib64 = enc(payload.ib);
    // Kept BEFORE the drop: once the drop spends the cap, only this record can still read msg2.
    const rec = { ib64, payload, cardCt, card, snap: await freezeHs(hs, device.kw, kem), suite: payload.suite, capFor, created: now(), exp: payload.exp, name: card.name };
    await store.put(`pend:${ib64}`, rec);
    pending.set(ib64, rec);
    try {
      await sender.drop(payload.ib, payload.cap, sealed, { notify: true });
    } catch (e) {
      inv.abandon(hs);
      pending.delete(ib64);
      await store.del(`pend:${ib64}`);
      try { await owner.capsDel(device.tok, capFor); } catch { /* — */ }
      throw new PeopleError(e.code === 'no' ? 'gone' : 'down', 'the invitation could not be answered');
    }
    emit('pending');
    return { id: ib64, name: card.name };
  }

  async function onMsg2(frame) {
    const p = pending.get(frame.ib);
    if (!p) return;
    const hs = await thawHs(p.snap, p.suite, device.kw, kem);
    const got = await inv.readMsg2({ hs, card: p.card, msg2: dec(frame.m, Math.floor((frame.m.length * 3) / 4), 'msg2') });
    const pid = enc(p.card.personId);
    const old = contacts.get(pid);
    const contact = {
      ...(old ?? {}),
      personId: pid, ikPub: p.card.ikPub, roster: got.roster, devices: got.devices, removed: [],
      name: p.card.name, localName: old?.localName || p.card.name,
      verified: old?.verified ?? false, state: old?.state === 'blocked' ? 'blocked' : 'ok',
      capsTo: Object.fromEntries(got.caps.map((x) => [enc(x.deviceId), x.cap])), capFrom: p.capFor,
      from: 'invite', created: old?.created ?? now(), lastTs: old?.lastTs ?? now(), lastText: old?.lastText ?? '', unread: old?.unread ?? 0,
      chatId: enc(await msg.dmChatId(me.personId, p.card.personId)),
    };
    contacts.set(pid, contact);
    pending.delete(p.ib64);
    await store.batch([{ put: [`contact:${pid}`, contact] }, { del: `pend:${p.ib64}` }]);
    emit('contacts', { personId: pid, joined: true });
  }

  async function forgetPending(ib64) {
    const p = pending.get(ib64);
    if (!p) return;
    pending.delete(ib64);
    await store.del(`pend:${ib64}`);
    try { await owner?.capsDel(device.tok, p.capFor); } catch { /* — */ }
    emit('pending');
  }

  // ---------------------------------------------------------------- receiving

  // Deposits already handled in this page, by inbox and seq: one that comes live while the backlog is fetched comes
  // twice (watch, then fetch), and a second pass would only fail at the ratchet.
  const handled = new Set();

  async function onDeposit(d, { noAck = false } = {}) {
    if (!running) return;
    const ib64 = enc(d.inboxId);
    const once = `${ib64}:${d.seq}`;
    if (handled.has(once)) return;
    handled.add(once);
    const i = invites.get(ib64);
    if (i) {
      try { await onMsg1(i, d.envelope); } catch (e) { log('msg1', e); }
      return;
    }
    if (!equalCT(d.inboxId, device.inboxId)) return;
    // Already handled by an earlier page that closed before its ack: the ratchet moved then, in the same batch as
    // `lastSeq`, so a second pass would only fail.
    if (d.seq <= (device.lastSeq ?? 0)) return;
    let changed = false;
    try {
      changed = await onEnvelope(d.envelope, d.seq);
    } catch (e) {
      log('envelope', e);
    }
    if (d.seq > (device.lastSeq ?? 0)) {
      device = { ...device, lastSeq: d.seq };
      await store.put('device', device);
    }
    if (!noAck && running && !owner.conn.closed) {
      try { await owner.ack(device.tok, d.seq, device.stateCtr); } catch (e) { log('ack', e); }
    }
    return changed;
  }

  async function onEnvelope(env, seq = 0) {
    const { suite, inner } = await envelope.open({ dk: device.dk, dkPub: device.dkPub, inboxId: device.inboxId, envelope: env });
    if (inner[0] === 0x7b) {
      const f = parseCanonical(inner, { maxLength: 64 * 1024 });
      if (f && typeof f.invite_msg2 === 'object') await onMsg2(f.invite_msg2);
      return true;
    }
    const parsed = ses.decodeInner(inner);
    if (parsed.init && parsed.init.suite !== suite) return false;
    const claimed = ses.claimedSender(parsed);
    const pid = enc(claimed.personId);
    const c = contacts.get(pid);
    if (!c || c.state === 'blocked') return false;
    const from = await ses.verifySender(c.ikPub, parsed, { devices: c.devices, removed: c.removed ?? [] });
    const sKey = `session:${pid}:${enc(from.deviceId)}`;
    let s = (await store.get(sKey)) ?? null;
    const seenKey = parsed.init ? `seen:${x3dh.initReplayKey(parsed.init)}` : null;
    const seen = new Set();
    if (seenKey && (await store.get(seenKey))) seen.add(x3dh.initReplayKey(parsed.init));
    const route = ses.routeInbound({ session: s, init: parsed.init, seen });
    if (route === 'drop') return false;
    const ops = [];
    let newOpk = null;
    if (route === 'new') {
      const opkId = parsed.init.opk_id;
      const opk = opkId == null ? null : (await store.get(`opk:${opkId}`)) ?? null;
      if (opkId != null && !opk) return false;
      s = await ses.acceptSession({ me: meFor(), sender: from, init: parsed.init, spkPair: device.spk, opk, kemPriv: await devKem(), kemId: device.kemId, kem });
      ops.push({ put: [seenKey, { t: now() }] });
      if (opkId != null) {
        ops.push({ del: `opk:${opkId}` });
        newOpk = await P256.generate();
      }
    }
    const r = await ses.receiveMessage({ session: s, sender: from, inner: parsed, now: nowS() });
    device = { ...device, stateCtr: device.stateCtr + 1, lastSeq: Math.max(seq, device.lastSeq ?? 0) };
    ops.push({ put: [sKey, r.session] }, { put: ['device', device] });
    const c2 = { ...c };
    const content = r.content;
    let shown = false;
    let fetchMedia = null;
    if ((content.kind === 'text' || content.kind === 'attach') && content.chat_id === c.chatId) {
      const key = `msg:${pid}:${content.msg_id}`;
      if (!(await store.get(key))) {
        const m = content.kind === 'text'
          ? { key, personId: pid, msgId: content.msg_id, mine: false, fromDevice: enc(from.deviceId), seq: content.seq, sentAt: content.sent_at, ts: now(), kind: 'text', text: content.body.text, status: 'received' }
          : { key, personId: pid, msgId: content.msg_id, mine: false, fromDevice: enc(from.deviceId), seq: content.seq, sentAt: content.sent_at, ts: now(), kind: 'attach', media: mediaOf(content.body), body: content.body, text: content.body.caption ?? '', status: 'received', got: false };
        // a disappearing message: gone ttl after it arrives here, on this device as on every other
        if (content.ttl) m.expiresAt = m.ts + content.ttl * 1000;
        if (m.kind === 'attach') fetchMedia = m;
        ops.push({ put: [key, m] });
        c2.lastTs = m.ts;
        c2.lastText = m.text;
        c2.lastMedia = m.kind === 'attach' ? mediaTag(m.media) : null;
        c2.lastMine = false;
        c2.unread = (c2.unread ?? 0) + 1;
        shown = true;
      }
    } else if (content.kind === 'timer' && content.chat_id === c.chatId) {
      const key = `msg:${pid}:${content.msg_id}`;
      if (!(await store.get(key))) {
        ops.push({ put: [key, { key, personId: pid, msgId: content.msg_id, mine: false, seq: content.seq, sentAt: content.sent_at, ts: now(), kind: 'timer', ttl: content.body.ttl, status: 'received' }] });
        c2.ttl = content.body.ttl || 0;
        shown = true;
      }
    } else if (content.kind === 'receipt') {
      const upto = content.body.upto?.[enc(device.deviceId)];
      if (Number.isInteger(upto)) {
        for (const { key, value } of await store.list(`msg:${pid}:`)) {
          if (!value.mine || value.seq > upto) continue;
          const next = content.body.read ? 'read' : value.status === 'read' ? 'read' : 'delivered';
          if (next !== value.status) ops.push({ put: [key, { ...value, status: next }] });
        }
      }
    }
    if (shown) ops.push({ put: [`contact:${pid}`, c2] });
    await store.batch(ops);
    contacts.set(pid, shown ? c2 : c);
    if (newOpk) topUpOpk(newOpk).catch((e) => log('opk', e));
    if (fetchMedia) download(fetchMedia).catch((e) => { log('download', e); retryDownloads(); });
    if (shown && content.kind === 'timer') emit('message', { personId: pid, timer: content.body.ttl });
    else if (shown) {
      emit('message', { personId: pid, incoming: true, text: content.kind === 'attach' ? (content.body.once ? '' : content.body.caption ?? '') : content.body.text, media: content.kind === 'attach' ? mediaTag(mediaOf(content.body)) : null });
      sendReceipt(pid, from.deviceId, content.seq, false).catch((e) => log('receipt', e));
    } else if (content.kind === 'receipt') emit('message', { personId: pid });
    return true;
  }

  async function topUpOpk(pair) {
    const n = device.opkNext;
    device = { ...device, opkNext: n + 1 };
    await store.batch([{ put: [`opk:${n}`, pair.privateKey] }, { put: ['device', device] }]);
    await owner.opkPut(device.tok, [{ id: n, pub: pair.publicKey }]);
  }

  // ---------------------------------------------------------------- sending

  async function sessionFor(c, d) {
    const key = `session:${c.personId}:${enc(d.deviceId)}`;
    let s = await store.get(key);
    if (s) return { key, s };
    const cap = c.capsTo?.[enc(d.deviceId)];
    if (!cap) throw new PeopleError('nocap', 'no way to write to that device');
    const bundle = await sender.take(d.inboxId, cap, d.deviceId);
    await x3dh.verifyBundle(c.ikPub, d, bundle);
    s = await ses.startSession({ me: meFor(), them: d, bundle, kem });
    return { key, s };
  }

  /** Seal one content to every device of the contact; returns the drops that failed. */
  async function deliver(c, content) {
    const failed = [];
    for (const d of c.devices) {
      if ((c.removed ?? []).includes(enc(d.deviceId))) continue;
      try {
        const { key, s } = await sessionFor(c, d);
        const r = await ses.sendMessage({ session: s, myCert: device.cert, them: d, content });
        await store.put(key, r.session);
        await sender.drop(d.inboxId, c.capsTo[enc(d.deviceId)], r.envelope, { notify: msg.VISIBLE.includes(content.kind) });
      } catch (e) {
        log('deliver', e);
        failed.push(enc(d.deviceId));
      }
    }
    return failed;
  }

  function content(c, kind, body) {
    device = { ...device, seq: device.seq + 1 };
    const ct = { v: 1, kind, chat_id: c.chatId, msg_id: enc(randomBytes(16)), seq: device.seq, sent_at: now(), body };
    // the chat's disappearing setting goes with every message a member reads (message.js MAY_EXPIRE)
    if (c.ttl && msg.MAY_EXPIRE.includes(kind)) ct.ttl = c.ttl;
    return ct;
  }

  // ---------------------------------------------------------------- attachments

  /** What an attach says about itself, for the screen (never the key). */
  function mediaOf(b) {
    const type = b.mime.split('/')[0];
    const round = type === 'video' && b.w && b.w === b.h && b.dur && b.dur <= 60_000 && !b.name; // a video note
    return { mime: b.mime, type: ['image', 'video', 'audio'].includes(type) ? type : 'file', size: b.size, name: b.name ?? null, w: b.w ?? null, h: b.h ?? null, dur: b.dur ?? null, wave: b.wave ?? null, thumb: b.thumb ?? null, caption: b.caption ?? null, round: !!round, once: b.once === true };
  }
  /** What a list shows of an attachment: its caption; the screen names the kind in its own language (lastMedia). */
  const mediaTag = (md) => ({ type: md.type, round: md.round, name: md.name });

  /** Download, check and keep (sealed) one received attachment; the message then says it has its bytes. */
  async function download(m) {
    if (!sender) await ensureConn();
    const blob = await sender.blobGetRef(dec(m.body.blob, Math.floor((m.body.blob.length * 3) / 4), 'blob'), { length: attachCiphertextLength(m.body.size) });
    const bytes = await decryptAttachment(m.body, blob);
    if (m.media.type === 'image') msg.checkImageBytes(m.media.mime, bytes); // before anything decodes it (image.js)
    await store.putBytes(`media:${m.personId}:${m.msgId}`, bytes);
    const cur = await store.get(m.key);
    if (cur) await store.put(m.key, { ...cur, got: true });
    emit('message', { personId: m.personId, media: m.msgId });
  }

  /**
   * Files that came but could not be fetched (mb away for a moment, the page closed mid-download): tried again a few
   * seconds later and whenever the sockets come back (watchAll), until their blob expires at mb.
   */
  let retryTimer2 = null;
  function retryDownloads(delay = 5000) {
    if (retryTimer2 || !running) return;
    retryTimer2 = setTimeout(async () => {
      retryTimer2 = null;
      await pendingDownloads().catch((e) => log('download', e));
    }, delay);
  }
  async function pendingDownloads() {
    let failed = false;
    for (const c of contacts.values()) {
      for (const { value: m } of await store.list(`msg:${c.personId}:`)) {
        if (m.kind !== 'attach' || m.mine || m.got || m.expired) continue;
        try { await download(m); } catch (e) {
          log('download', e);
          // mb says no (blob gone or out of reads): not coming back; anything else is tried again later
          if (e?.code === 'no') await store.put(m.key, { ...m, expired: true }); else failed = true;
        }
      }
    }
    if (failed) retryDownloads(30_000);
  }

  /** The bytes of an attachment of this chat (sent or received), or null while they are not here. */
  const media = (pid, msgId) => store.getBytes(`media:${pid}:${msgId}`);

  /**
   * Send one attachment: encrypted with its own key (attach.js), uploaded once to mb for every device of the person,
   * then the `attach` message, which carries the key. `file` = { bytes, mime, name?, w?, h?, dur?, wave?, thumb?,
   * caption? } (wave and thumb as bytes).
   */
  async function sendAttach(pid, file) {
    need();
    const c = contacts.get(pid);
    if (!c) throw new PeopleError('unknown', 'not one of your people');
    if (c.state === 'blocked') throw new PeopleError('blocked', 'unblock first');
    if (c.state === 'pending') throw new PeopleError('pending', 'confirm who it is first');
    if (!online) throw new PeopleError('down', 'a file goes only while connected');
    if (!(file?.bytes instanceof Uint8Array) || !file.bytes.length) throw new PeopleError('empty', 'nothing to send');
    if (file.bytes.length > msg.MAX_ATTACH) throw new PeopleError('big', 'too big');
    return serial(async () => {
      const sealed = await encryptAttachment(file.bytes);
      const d0 = c.devices.find((d) => !(c.removed ?? []).includes(enc(d.deviceId)));
      // a view-once file is read once by each of the person's devices, then mb forgets it
      const put = await sender.blobPut(d0.inboxId, c.capsTo[enc(d0.deviceId)], sealed.ciphertext, { devices: c.devices.length, ...(file.once ? { maxReads: c.devices.length } : {}) });
      const body = { blob: enc(put.ref), key: enc(sealed.key), digest: enc(sealed.digest), size: sealed.size, mime: file.mime };
      if (file.name) body.name = file.name;
      if (file.w && file.h) { body.w = Math.round(file.w); body.h = Math.round(file.h); }
      if (file.dur) body.dur = Math.max(1, Math.round(file.dur));
      if (file.wave?.length) body.wave = enc(file.wave);
      if (file.thumb?.length) body.thumb = enc(file.thumb);
      if (file.caption?.trim() && !file.once) body.caption = file.caption;
      if (file.once) { body.once = true; delete body.thumb; }
      const ct = content(c, 'attach', body);
      msg.checkContent(ct);
      const key = `msg:${pid}:${ct.msg_id}`;
      const md = mediaOf(body);
      const m = { key, personId: pid, msgId: ct.msg_id, mine: true, seq: ct.seq, sentAt: ct.sent_at, ts: now(), kind: 'attach', media: md, text: md.caption ?? '', status: 'queued', got: true, content: ct };
      const c2 = { ...c, lastTs: m.ts, lastText: m.text, lastMedia: mediaTag(md), lastMine: true };
      contacts.set(pid, c2);
      // the sender keeps no copy of a view-once file: it is the other person's to open, once
      if (file.once) m.got = false; else await store.putBytes(`media:${pid}:${ct.msg_id}`, file.bytes);
      await store.batch([{ put: [key, m] }, { put: ['device', device] }, { put: [`contact:${pid}`, c2] }, { put: [`outbox:${ct.msg_id}`, { key, personId: pid }] }]);
      emit('message', { personId: pid });
      await flush(key);
      return { msgId: ct.msg_id };
    });
  }

  // ---------------------------------------------------------------- disappearing messages, view-once

  /** The chat's disappearing setting: 0 (off), or one of message.js TTLS. Both sides see a line and apply it. */
  async function setTimer(pid, ttl) {
    need();
    const c = contacts.get(pid);
    if (!c) throw new PeopleError('unknown', 'not one of your people');
    if (ttl !== 0 && !msg.TTLS.includes(ttl)) throw new PeopleError('schema', 'that length is not offered');
    return serial(async () => {
      const ct = content(c, 'timer', { ttl });
      msg.checkContent(ct);
      const key = `msg:${pid}:${ct.msg_id}`;
      const m = { key, personId: pid, msgId: ct.msg_id, mine: true, seq: ct.seq, sentAt: ct.sent_at, ts: now(), kind: 'timer', ttl, status: 'queued', content: ct };
      const c2 = { ...c, ttl };
      contacts.set(pid, c2);
      await store.batch([{ put: [key, m] }, { put: ['device', device] }, { put: [`contact:${pid}`, c2] }, { put: [`outbox:${ct.msg_id}`, { key, personId: pid }] }]);
      emit('message', { personId: pid, timer: ttl });
      if (online) await flush(key);
    });
  }

  /** Erase one message for good: its file overwritten and deleted, then the message itself (store.js shred). */
  async function erase(pid, m, tombstone = null) {
    if (m.kind === 'attach') await store.shred(`media:${pid}:${m.msgId}`);
    await store.shred(m.key);
    if (tombstone) await store.put(m.key, tombstone);
  }

  /** A view-once file was opened and closed: gone from this device; the message says «Abierta». */
  const openedOnce = (pid, msgId) => serial(() => openedOnceNow(pid, msgId));
  async function openedOnceNow(pid, msgId) {
    const key = `msg:${pid}:${msgId}`;
    const m = await store.get(key);
    if (!m || m.kind !== 'attach' || !m.media?.once) return;
    await erase(pid, m, { key, personId: pid, msgId, mine: m.mine, seq: m.seq, sentAt: m.sentAt, ts: m.ts, kind: 'attach', media: { ...m.media, wave: null, thumb: null }, text: '', status: m.status, got: false, opened: true, ...(m.expiresAt ? { expiresAt: m.expiresAt } : {}) });
    emit('message', { personId: pid, opened: msgId });
  }

  /**
   * Disappearing messages whose time came: erased everywhere on this device (each device does the same). In the same
   * line as receiving: a receipt read before the erase and written after it would bring a message back.
   */
  const sweep = () => serial(() => sweepNow());
  async function sweepNow() {
    if (!store) return 0;
    let total = 0;
    const t = now();
    for (const c of contacts.values()) {
      let n = 0;
      for (const { value: m } of await store.list(`msg:${c.personId}:`)) {
        // a message still waiting to go has no clock yet (its expiry is set when it is sent)
        if (!m.expiresAt || m.expiresAt > t || m.status === 'queued') continue;
        await erase(c.personId, m);
        n++;
      }
      total += n;
      if (n) {
        const left = (await store.list(`msg:${c.personId}:`)).map((x) => x.value).filter((x) => x.kind !== 'timer').sort((a, b) => b.ts - a.ts)[0];
        const c2 = { ...contacts.get(c.personId), lastText: left?.text ?? '', lastMedia: left?.kind === 'attach' ? mediaTag(left.media) : null, lastTs: left?.ts ?? c.lastTs };
        contacts.set(c.personId, c2);
        await store.put(`contact:${c.personId}`, c2);
        emit('message', { personId: c.personId, expired: true });
      }
    }
    return total;
  }
  let sweeper = null;
  function startSweeper() {
    if (sweeper || !running) return;
    sweep().catch((e) => log('sweep', e));
    sweeper = setInterval(() => sweep().catch((e) => log('sweep', e)), 30_000);
  }

  async function send(pid, text) {
    need();
    const c = contacts.get(pid);
    if (!c) throw new PeopleError('unknown', 'not one of your people');
    if (c.state === 'blocked') throw new PeopleError('blocked', 'unblock first');
    if (c.state === 'pending') throw new PeopleError('pending', 'confirm who it is first');
    const t = String(text ?? '');
    if (!t.trim()) throw new PeopleError('empty', 'nothing to send');
    if (t.length > msg.MAX_TEXT) throw new PeopleError('long', 'too long');
    return serial(async () => {
      const ct = content(c, 'text', { text: t });
      msg.checkContent(ct);
      const key = `msg:${pid}:${ct.msg_id}`;
      // a disappearing message's clock starts when it goes (flush), not while it waits for a network
      const m = { key, personId: pid, msgId: ct.msg_id, mine: true, seq: ct.seq, sentAt: ct.sent_at, ts: now(), kind: 'text', text: t, status: 'queued', content: ct };
      const c2 = { ...c, lastTs: m.ts, lastText: t, lastMedia: null, lastMine: true };
      contacts.set(pid, c2);
      await store.batch([{ put: [key, m] }, { put: ['device', device] }, { put: [`contact:${pid}`, c2] }, { put: [`outbox:${ct.msg_id}`, { key, personId: pid }] }]);
      emit('message', { personId: pid });
      if (online) await flush(key);
      return { msgId: ct.msg_id };
    });
  }

  /** Try one queued message again (it keeps its content, so a retry is the same message). */
  async function flush(key) {
    const m = await store.get(key);
    if (!m || m.status !== 'queued') return;
    const c = contacts.get(m.personId);
    if (!c || c.state === 'blocked') return;
    const failed = await deliver(c, m.content);
    if (failed.length === c.devices.length) return; // still queued
    const { content: sent, ...kept } = m;
    // message.js: the sender keeps a disappearing message ttl after it is sent
    const expiry = sent?.ttl ? { expiresAt: now() + sent.ttl * 1000 } : {};
    await store.batch([{ put: [key, { ...kept, ...expiry, status: 'sent', undelivered: failed }] }, { del: `outbox:${m.msgId}` }]);
    emit('message', { personId: m.personId });
  }

  async function drainOutbox() {
    for (const { value } of await store.list('outbox:')) await serial(() => flush(value.key)).catch((e) => log('outbox', e));
  }

  async function sendReceipt(pid, deviceId, seq, read) {
    const c = contacts.get(pid);
    if (!c || c.state !== 'ok') return;
    await serial(async () => {
      const ct = content(c, 'receipt', { upto: { [enc(deviceId)]: seq }, read });
      await store.put('device', device);
      await deliver({ ...c, devices: c.devices.filter((d) => equalCT(d.deviceId, deviceId)) }, ct);
    });
  }

  // ---------------------------------------------------------------- reading and managing

  async function messages(pid) {
    if (!store) return [];
    const all = (await store.list(`msg:${pid}:`)).map((x) => x.value);
    return all.sort((a, b) => a.ts - b.ts || (a.seq ?? 0) - (b.seq ?? 0));
  }

  async function markRead(pid) {
    const c = contacts.get(pid);
    if (!c || !c.unread) return;
    const c2 = { ...c, unread: 0 };
    contacts.set(pid, c2);
    await store.put(`contact:${pid}`, c2);
    emit('contacts', { personId: pid });
    if (!running || !online) return;
    const last = (await messages(pid)).filter((m) => !m.mine).at(-1);
    if (last) {
      const d = c.devices.find((x) => enc(x.deviceId) === last.fromDevice);
      if (d) sendReceipt(pid, d.deviceId, last.seq, true).catch((e) => log('read', e));
    }
  }

  async function update(pid, patch, what = 'contacts') {
    const c = contacts.get(pid);
    if (!c) throw new PeopleError('unknown', 'not one of your people');
    const c2 = { ...c, ...patch };
    contacts.set(pid, c2);
    await store.put(`contact:${pid}`, c2);
    emit(what, { personId: pid });
    return c2;
  }

  const rename = (pid, localName) => update(pid, { localName: checkDisplayName(nfcTrim(String(localName ?? '')), MAX_NAME, 'name') });
  const confirm = (pid) => update(pid, { state: 'ok' });
  const setVerified = (pid, verified) => update(pid, { verified: !!verified });

  async function block(pid) {
    const c = contacts.get(pid);
    if (!c) return;
    if (running) await owner.capsDel(device.tok, c.capFrom, 'blackhole');
    await update(pid, { state: 'blocked', before: c.state });
  }

  async function unblock(pid) {
    const c = contacts.get(pid);
    if (!c || c.state !== 'blocked') return;
    if (running) await owner.capsAdd(device.tok, c.capFrom);
    await update(pid, { state: c.before === 'pending' ? 'pending' : 'ok' });
  }

  /** Out of one's people: the cap goes, the sessions and the conversation too. Another invitation to talk again. */
  async function remove(pid) {
    const c = contacts.get(pid);
    if (!c) return;
    if (running && c.capFrom) { try { await owner.capsDel(device.tok, c.capFrom, 'forget'); } catch { /* — */ } }
    const ops = [{ del: `contact:${pid}` }];
    for (const pre of [`session:${pid}:`]) for (const { key } of await store.list(pre)) ops.push({ del: key });
    // the conversation goes for good: each message and its file overwritten, then deleted
    for (const { key, value } of await store.list(`msg:${pid}:`)) {
      if (value.kind === 'attach') await store.shred(`media:${pid}:${value.msgId}`);
      await store.shred(key);
    }
    await store.batch(ops);
    contacts.delete(pid);
    emit('contacts', { personId: pid, removed: true });
  }

  /**
   * The push subscription of this device (PushSubscription.toJSON()), for mb to wake it when something comes and no
   * page watches the inbox; null removes it. Kept, so a wiped mailbox gets it again.
   */
  async function setPush(sub) {
    need();
    await ensureConn();
    await owner.pushSet(device.tok, sub);
    device = { ...device, push: sub ?? null };
    await store.put('device', device);
    emit('push');
  }

  /** The eighteen words both screens show, and the code to scan. */
  async function words(pid) {
    const c = contacts.get(pid);
    if (!c) throw new PeopleError('unknown', 'not one of your people');
    return id.safetyNumbers(me.ikPub, c.ikPub);
  }

  function need() {
    if (!me) throw new PeopleError('none', 'no person yet');
    if (!running) throw new PeopleError('elsewhere', 'open in another tab');
  }

  /** Stop: sockets closed, timers cleared (tests, and the page going away). */
  async function close() {
    running = false;
    clearTimeout(retryTimer);
    retryTimer = null;
    clearTimeout(retryTimer2);
    retryTimer2 = null;
    clearInterval(sweeper);
    sweeper = null;
    // what is being handled finishes and is kept first: another page may open this store right after
    await chain;
    await Promise.all([owner?.disconnect(), sender?.disconnect()]);
  }

  // defineProperties, not assign: assign would copy each getter's value once instead of the getter
  return Object.defineProperties(ev, Object.getOwnPropertyDescriptors({
    load, refresh, createMe, setMyName, invite, cancelInvite, readInvitation, acceptInvitation, forgetPending,
    send, sendAttach, media, messages, markRead, setTimer, openedOnce, sweep, rename, confirm, setVerified, block, unblock, remove, words, close, connect, setPush,
    get pushOn() { return !!device?.push; },
    get state() { return state; },
    get online() { return online; },
    get running() { return running; },
    get me() { return me ? { name: me.name, personId: me64() } : null; },
    get contacts() { return [...contacts.values()].sort((a, b) => (b.lastTs ?? 0) - (a.lastTs ?? 0)); },
    contact: (pid) => contacts.get(pid) ?? null,
    get invites() { return [...invites.values()].filter((i) => i.exp > nowS()).map((i) => ({ id: i.ib64, forName: i.forName, exp: i.exp, link: i.link })); },
    get pending() { return [...pending.values()].map((p) => ({ id: p.ib64, name: p.name, exp: p.exp, created: p.created })); },
  }));
}
