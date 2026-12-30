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
//   the Central  (elffuss-link, 002 contracts/central-home.md) somebody whose device is in a Central has the same inbox
//                there too: same secret, same caps, no one-time prekeys. It is used with the people whose Central is
//                connected with this one, which both owners decide with their passkeys (`contact.central`, set by the
//                invitation that came of it: `linked` on one side, the 'meet' event on the other). To them, and to no
//                one else, the card says which this one is (`card.update`, sealed as any message), and the messages go
//                from Central to Central, where they wait while the other phone is off. mb stays for everything else:
//                everybody else, invitations, the push that wakes a phone, and a Central that is off. The Central is as
//                blind as mb: it holds sealed envelopes, and learns no name and no word.
//
// One tab at a time runs it (a Web Lock): two tabs watching one inbox would each advance the ratchet. Another tab sees
// the same people and messages from the store and says the people are open elsewhere.
//
//   const people = createPeople({ store, dir, mb, now })
//   await people.load()            → 'none' (no identity yet) | 'ready'
//   people.addEventListener('change', …)
//   people.useCentral(c)           link/people/transport-central.js createCentral(link.people), or null: no Central here
import { concat, wipe } from '../link/core/bytes.js';
import { canonicalBytes, parseCanonical } from '../link/core/canon.js';
import { MLKEM768 } from '../link/core/mlkem.js';
import { CipherState, Handshake, NKpsk0, hybridSuite, importPsk } from '../link/core/noise.js';
import { P256, randomBytes, sha256 } from '../link/core/primitives.js';
import { SUITE_PQ, checkDisplayName, dec, enc, equalCT, nfcTrim } from '../link/people/common.js';
import * as envelope from '../link/people/envelope.js';
import * as id from '../link/people/identity.js';
import * as inv from '../link/people/invite.js';
import * as msg from '../link/people/message.js';
import * as ses from '../link/people/session.js';
import * as sig from '../link/people/sig.js';
import * as x3dh from '../link/people/x3dh.js';
import { attachCiphertextLength, decryptAttachment, encryptAttachment } from '../link/people/attach.js';
import { MbError, cardMbInbox, createMb, makePrekeys, publishPrekeys } from '../link/people/transport-mb.js';

export const SUITE = SUITE_PQ;
const FEATURES = Object.freeze({ proto: 1, suites: [1, 2], kinds: ['text', 'receipt', 'card.update'] });
const OPK_POOL = 20;
const MAX_NAME = id.MAX_PERSON_NAME;
const DAY = 86_400_000;
/** An envelope that comes by both ways is opened once (kept as long as a home keeps envelopes), and what my Central took to deliver may still come back as lost (it tries 7 days). */
const SEEN_MS = 31 * DAY;
const OUT_MS = 8 * DAY;
/** How many earlier sessions with a device are kept to read with, and how often a new one is started unasked. */
const KEEP_SESSIONS = 4;
const HEAL_MS = 3600_000;
/**
 * After a device of theirs starts a new session over one we had, how long a message of mine sent before it may still
 * be told as arrived before it shows «No entregado». Two who start at the same moment read each other (prev) and say so
 * within seconds; a session that had broken lost what went into it.
 */
const LOST_MS = 30_000;
/** How long mb has to answer when the page comes back (wake) before its sockets are taken for dead and opened again. */
const WAKE_MS = 5_000;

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
  let central;                // transport-central.js createCentral(); null: this device has no Central; undefined: not known yet
  let offCentral = null;
  let home = null;            // the owner of this device's inbox at its Central, while connected
  const meets = new Map();    // people whose Central is now connected with mine, and their invitation: id → { link, name, central, hid }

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
    // what has expired goes before anything shows, with or without a network (the owner: «para siempre de verdad»)
    if (got) { await sweep().catch((e) => log('sweep', e)); startSweeper(); }
    state = got ? 'ready' : 'elsewhere';
    emit('state');
    if (got) goOnline();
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
        goOnline();
        return new Promise(() => {});
      }).catch((e) => log('leader', e));
      setTimeout(() => { if (!answered) { answered = true; resolve(false); } }, 300);
    });
    return leading;
  }

  function goOnline() {
    connect().catch((e) => log('connect', e));
    homeUp();
    for (const [id, m] of meets) emit('meet', { id, ...m });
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
    homeUp();
    return { name: me.name, personId: me64() };
  }

  async function setMyName(name) {
    const clean = checkDisplayName(nfcTrim(String(name ?? '')), MAX_NAME, 'name');
    me = { ...me, name: clean };
    await store.put('me', me);
    emit('me');
    if (running) tellAll();
  }

  // ---------------------------------------------------------------- the mailbox

  async function ensureConn(g = gen) {
    // a socket that opens after its connect was let go is closed, never put in place of the new ones
    const late = (c) => { c.disconnect().catch(() => {}); throw new MbError('down', 'let go'); };
    if (!owner || owner.conn.closed) {
      const o = await mb.owner();
      if (g !== gen) late(o);
      owner = o;
      owner.ondeposit = (d) => serial(() => onDeposit(d)).catch((e) => log('deposit', e));
      owner.onclose = () => lost();
    }
    if (!sender || sender.conn.closed) {
      const s = await mb.sender();
      if (g !== gen) late(s);
      sender = s;
      sender.onclose = () => lost();
    }
  }

  function lost() {
    if (online) { online = false; emit('online'); }
    if (!running || retryTimer) return;
    const wait = Math.min(30_000, 1000 * 2 ** Math.min(retry++, 5));
    retryTimer = setTimeout(() => { retryTimer = null; connect().catch((e) => log('reconnect', e)); }, wait);
  }

  /**
   * One connecting at a time: the retry, a wake and the first load may all ask at once. `gen` names the sockets of now:
   * a connect on sockets a wake let go (drop) ends there, quietly, and never takes the place of the new ones.
   */
  let connecting = null;
  let gen = 0;
  function connect() {
    if (connecting) return connecting;
    const g = gen;
    const gone = () => { if (g !== gen) throw new MbError('down', 'let go'); };
    const p = (async () => {
      if (!me || !running) return;
      try {
        await ensureConn(g);
        const r = await owner.open(device.tok);
        gone();
        if (r.created) await reRegister();
        else await serial(() => restored('mb', r.stateCtr));
        gone();
        await watchAll();
        retry = 0;
      } catch (e) {
        if (g !== gen) return;
        log('connect', e);
        lost();
      }
    })().finally(() => { if (connecting === p) connecting = null; });
    return (connecting = p);
  }

  /**
   * A phone freezes a page in the background and its sockets die with it, sometimes without a word: the socket still
   * says open and nothing comes (the owner, 2026-12-30: «las notificaciones y mensajes no llegan bien»). Coming back
   * (ui.js: the page in sight again, the network back, a notice tapped, and every half minute while in sight) checks
   * the line at once. Down: connect now, not after the retry's wait. Up: one fetch has to answer within WAKE_MS. A
   * connect under way gets as long: it may hang on a socket that died in the middle of it (the page went away again
   * just then). Whatever fails that, both sockets go and new ones open, and what came meanwhile is read
   * (watchAll → backlog); the new connect, too, gets WAKE_MS before the wake is over. Asked again while one runs (the
   * page back twice, a notice tapped as it comes back), it runs once more when that one is done, never lost in it.
   * True when online.
   */
  let waking = null;
  let again = false;
  function wake() {
    if (!me || !running) return Promise.resolve(false);
    if (waking) { again = true; return waking; }
    const check = async () => {
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      if (connecting) {
        if (await within(connecting, WAKE_MS)) { if (online) return; }
        else { log('wake', 'connecting hung: new sockets'); drop(); }
      } else if (online && owner && !owner.conn.closed && sender && !sender.conn.closed) {
        if (await answers()) return;
        log('wake', 'mb did not answer: new sockets');
        drop();
      }
      retry = 0;
      await within(connect(), WAKE_MS);
    };
    waking = (async () => {
      do { again = false; await check(); } while (again && me && running);
      return online;
    })().finally(() => { waking = null; });
    return waking;
  }

  /** True when `p` settles (either way) within `ms`. */
  function within(p, ms) {
    return new Promise((resolve) => {
      const t = setTimeout(() => resolve(false), ms);
      Promise.resolve(p).then(() => { clearTimeout(t); resolve(true); }, () => { clearTimeout(t); resolve(true); });
    });
  }

  /** Does mb answer this device on its owner socket within WAKE_MS? */
  function answers() {
    return new Promise((resolve) => {
      const t = setTimeout(() => resolve(false), WAKE_MS);
      owner.fetch(device.tok, 0, 1).then(() => { clearTimeout(t); resolve(true); }, () => { clearTimeout(t); resolve(false); });
    });
  }

  /**
   * Let both sockets go without waiting for them: a dead one may never say it closed. What waited on them is refused
   * now (as a close would), so the queue moves on and the outbox sends again on the new ones.
   */
  function drop() {
    for (const c of [owner, sender]) {
      if (!c) continue;
      const conn = c.conn;
      c.onclose = null; // its late close must not start a retry of its own
      c.disconnect().catch(() => {});
      for (const p of conn.pending?.values() ?? []) p.reject(new MbError('down', 'mb dropped'));
      conn.pending?.clear();
    }
    owner = sender = null;
    gen++;
    connecting = null; // a connect on them ends by itself (gen), the next one starts on new sockets
    clearTimeout(retryTimer); // one its close may have started before it was let go
    retryTimer = null;
    if (online) { online = false; emit('online'); }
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
    await forward();
    await drainOutbox();
    pendingDownloads().catch((e) => log('download', e));
    tellAll();
  }

  /** Everything that came while this page was closed, oldest first. */
  async function backlog() {
    for (const i of [...invites.values()].filter((x) => x.state === 'open')) {
      for (const it of await owner.fetch(i.tokIb)) await onDeposit({ inboxId: i.ib, seq: it.seq, envelope: it.envelope });
    }
    await drain('mb');
  }

  /** What waits in this device's inbox, at mb or at its Central. */
  async function drain(at) {
    const o = at === 'mb' ? owner : home;
    for (let after = 0; ;) {
      const items = await o.fetch(device.tok, after);
      if (!items.length) return;
      for (const it of items) await onDeposit({ inboxId: device.inboxId, seq: it.seq, envelope: it.envelope }, { noAck: true, at });
      after = items.at(-1).seq;
      await o.ack(device.tok, after, device.stateCtr);
    }
  }

  /** A home made this inbox anew: its count starts again at 1, so what was handled before says nothing now. */
  function fromZero(at) {
    for (const k of [...handled]) if (k.startsWith(`${at}:${enc(device.inboxId)}:`)) handled.delete(k);
    device = at === 'mb' ? { ...device, lastSeq: 0 } : { ...device, home: { ...device.home, lastSeq: 0, caps: {} } };
  }

  /** mb lost this inbox (wiped): open it again with its caps and prekeys. */
  async function reRegister() {
    fromZero('mb');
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
    if (home) await home.spkPut(device.tok, await signedPrekeys());
  }

  /**
   * This store is older than what a home saw (a restored backup): the sessions are stale; new ones start on the next
   * message. Said once per count, not at every load. My Central's word is only about the people it carries: what comes by
   * mb is not its to stop.
   */
  async function restored(at, ctr) {
    const known = at === 'mb' ? device.mbCtr : device.home.ctr;
    if (ctr <= Math.max(device.stateCtr, known ?? 0)) return;
    device = at === 'mb' ? { ...device, mbCtr: ctr } : { ...device, home: { ...device.home, ctr } };
    const ops = [{ put: ['device', device] }];
    for (const c of contacts.values()) {
      if (at === 'mb' || c.central) for (const { key } of await store.list(`session:${c.personId}:`)) ops.push({ del: key });
    }
    await store.batch(ops);
  }

  // ---------------------------------------------------------------- my Central

  /** The chat's way to its Central; null when this device has none (it left it, or never had one). */
  function useCentral(c) {
    if (central === c) return;
    offCentral?.();
    offCentral = null;
    central = c;
    const was = home;
    home = null;
    was?.disconnect();
    if (c) offCentral = c.on(onCentral);
    if (running) homeUp();
  }

  function onCentral(e) {
    if (e.type === 'can' && e.can) homeUp();
    else if (e.type === 'lost') serial(() => onLost(e)).catch((x) => log('lost', x));
    else if (e.type === 'meet') {
      const m = { link: e.link, name: e.name, central: e.central, hid: e.hid };
      meets.set(e.id, m);
      if (running || state === 'none') emit('meet', { id: e.id, ...m });
    }
  }

  let rising = null;
  let homeRetry = 0;
  let homeTimer = null;
  function homeUp() {
    if (!me || !running) return;
    if (central === null) return void leftCentral().catch((e) => log('central', e));
    if (!central?.can || home || rising) return;
    clearTimeout(homeTimer);
    const c = central;
    rising = rise(c).then(() => { homeRetry = 0; }, (e) => {
      if (c !== central) return;
      log('central', e);
      home?.disconnect();
      home = null;
      if (running) homeTimer = setTimeout(homeUp, Math.min(60_000, 2000 * 2 ** Math.min(homeRetry++, 5)));
    }).finally(() => {
      rising = null;
      if (c !== central) homeUp(); // it changed meanwhile
    });
  }

  /** This device's inbox at its Central: opened with the same secret, its caps put, watched, and what waited read. */
  async function rise(mine) {
    const at = await mine.home();
    const o = await mine.owner();
    let gone = false;
    const over = () => gone || !running || mine !== central;
    o.ondeposit = (d) => serial(() => onDeposit(d, { at: 'home' })).catch((e) => log('deposit', e));
    o.onclose = () => {
      gone = true;
      if (home !== o) return;
      home = null;
      emit('online');
    };
    const r = await o.open(device.tok);
    await serial(async () => {
      if (over()) return;
      const same = device.home?.hid === at.hid;
      if (same && !r.created) return restored('home', r.stateCtr);
      if (device.home && !same) await forgetCentrals();
      device = { ...device, home: { hid: at.hid, static: at.static, kem: at.kem, fwd: device.home?.fwd ?? randomBytes(16) } };
      fromZero('home');
      await store.put('device', device);
    });
    await o.spkPut(device.tok, await signedPrekeys());
    await syncCaps(o);
    await o.watch(device.tok);
    if (over()) return void o.disconnect();
    home = o;
    emit('online');
    await serial(() => drain('home'));
    await forward();
    await drainOutbox();
    tellAll();
    await dropOldIds();
  }

  /** The prekeys that are not used up (the signed one and the ML-KEM one), for a home that gives no one-time ones. */
  async function signedPrekeys() {
    const { deviceId, spk, kemPub, kemId } = device;
    return {
      suite: SUITE, spk_id: 1, spk_pub: spk.publicKey, spk_sig: await x3dh.signSpk(me.ik, deviceId, 1, spk.publicKey),
      kem_id: kemId, kem_pub: kemPub, kem_sig: await x3dh.signKem(me.ik, deviceId, kemId, kemPub),
    };
  }

  /** My Central wakes this phone through mb: with a cap of its own there, for this inbox and no other. */
  async function forward() {
    if (!home || !online) return;
    await owner.capsAdd(device.tok, device.home.fwd, { forward: true });
    await central.forward(device.inboxId, device.home.fwd);
  }

  /** The caps at my Central, as at mb: one per person who may write here; a blocked one's swallows what it brings. */
  let capsRun = Promise.resolve();
  function syncCaps(o = home) {
    const run = capsRun.then(() => (o && device?.home ? putCaps(o, device.home) : null));
    capsRun = run.catch(() => {});
    return run;
  }
  async function putCaps(o, { hid, caps }) {
    const want = new Map();
    for (const c of contacts.values()) if (c.capFrom) want.set(enc(c.capFrom), c.state === 'blocked' ? 'hole' : 'on');
    const now64 = { ...caps };
    for (const [k, how] of want) {
      if (now64[k] === how) continue;
      if (how === 'on') await o.capsAdd(device.tok, dec(k, 16)); else await o.capsDel(device.tok, dec(k, 16), 'blackhole');
      now64[k] = how;
    }
    for (const k of Object.keys(now64)) if (!want.has(k)) { await o.capsDel(device.tok, dec(k, 16)); delete now64[k]; }
    if (JSON.stringify(now64) === JSON.stringify(caps)) return;
    await serial(async () => {
      if (device.home?.hid !== hid) return;
      device = { ...device, home: { ...device.home, caps: now64 } };
      await store.put('device', device);
    });
  }
  /** Someone came, was blocked or went: my Central's caps follow. */
  const capsChanged = () => { if (home) syncCaps().catch((e) => log('caps', e)); };

  /**
   * Another Central, or none: who is connected with whom was the last one's. Nobody hears of the new one until its owner
   * and theirs connect the two.
   */
  async function forgetCentrals() {
    const ops = [];
    const clear = (map, kind) => {
      for (const [k, x] of map) {
        if (!x.central && !x.claimed) continue;
        const { claimed: _c, ...rest } = { ...x, central: null };
        map.set(k, rest);
        ops.push({ put: [`${kind}:${k}`, rest] });
      }
    };
    clear(contacts, 'contact');
    clear(invites, 'invite');
    clear(pending, 'pend');
    if (ops.length) await store.batch(ops);
  }

  /** This device is in no Central any more: its people are told, and what they write comes by mb as before. */
  async function leftCentral() {
    if (!device.home) return;
    const { fwd } = device.home;
    await serial(async () => {
      const { home: _left, ...rest } = device;
      device = rest;
      await store.put('device', device);
      await forgetCentrals();
    });
    tellAll();
    if (online) await owner.capsDel(device.tok, fwd);
  }

  /** Their Central, as their card says it: only if it is the one connected with mine. */
  function homeOf(c) {
    const h = c?.central && c.card?.body.card.body.home?.centrals[0];
    return h && h.hid === c.central ? h : null;
  }

  /**
   * Both owners have connected their Centrals (link-client.js `contact.linked`): whoever takes, or has taken, this
   * invitation of mine is at that one. `name`: what that Central is called.
   */
  async function linked({ link, hid, central: name = null }) {
    need();
    const ib64 = enc(payloadOf(link).ib);
    const i = invites.get(ib64);
    if (i) {
      const i2 = { ...i, central: hid, centralName: name };
      invites.set(ib64, i2);
      await store.put(`invite:${ib64}`, i2);
      return;
    }
    const c = [...contacts.values()].find((x) => x.ib === ib64);
    if (!c) return;
    await serial(() => atCentral(c.personId, hid));
    tell(c.personId);
  }

  async function atCentral(pid, hid) {
    const c = contacts.get(pid);
    if (!c || (c.central ?? null) === hid) return;
    const c2 = { ...c, central: hid };
    contacts.set(pid, c2);
    await store.put(`contact:${pid}`, c2);
    emit('contacts', { personId: pid });
  }

  // What each of my people was told last: my Central, if theirs is connected with it, and my name.
  const asIAm = (c) => `${home && c.central ? device.home.hid : ''}|${me.name}`;
  const owesCard = (c) => (c.told ?? `|${me.name}`) !== asIAm(c);
  const cardHome = (c) => ({
    v: 1,
    centrals: home && c.central ? [{ hid: device.home.hid, static: device.home.static, kem: device.home.kem }] : [],
    mb: { host: mb.host, inbox: enc(device.inboxId) },
  });
  let telling = Promise.resolve();
  /**
   * My card to somebody who does not have it as it is now. The inviter speaks first (`greet`), and the other answers
   * over that session: two sessions started at once would each lose the other's first message.
   */
  function tell(pid, { greet = false } = {}) {
    telling = telling.then(() => tellNow(pid, greet)).catch((e) => log('tell', e));
    return telling;
  }
  function tellAll() { for (const c of contacts.values()) tell(c.personId); }
  async function tellNow(pid, greet) {
    const c = contacts.get(pid);
    if (!running || !(online || home) || c?.state !== 'ok') return;
    if (!greet) {
      if (c.central && device.home && !home) return; // my Central is not connected: when it is back
      if (!owesCard(c)) return;
      if (!(await hasSession(c))) return;
    }
    if (home) await syncCaps(); // before anybody hears of my Central, it lets them in
    const told = asIAm(c);
    const card = await msg.makePersonCard(me.ik, { ikPub: me.ikPub, name: me.name, roster: me.roster, suite: SUITE, home: cardHome(c) });
    await serial(async () => {
      const at = contacts.get(pid);
      if (at?.state !== 'ok') return;
      const ct = content(at, 'card.update', { card });
      await store.put('device', device);
      const failed = await deliver(at, ct);
      if (failed.length === at.devices.length) return;
      const cur = contacts.get(pid);
      if (!cur) return; // removed meanwhile
      const c2 = { ...cur, told };
      contacts.set(pid, c2);
      await store.put(`contact:${pid}`, c2);
    });
  }
  async function hasSession(c) {
    for (const d of c.devices) if ((await store.get(`session:${c.personId}:${enc(d.deviceId)}`))?.state) return true;
    return false;
  }

  /** One my Central took and could not hand over in the end: that message will not arrive. */
  async function onLost({ id: env }) {
    const s = await store.get(`out:${env}`);
    if (!s) return;
    const ops = [{ del: `out:${env}` }];
    const m = await store.get(s.key);
    const devices = contacts.get(s.personId)?.devices ?? [];
    if (m?.status === 'sent') {
      const undelivered = [...new Set([...(m.undelivered ?? []), s.deviceId])];
      ops.push({ put: [s.key, { ...m, undelivered, status: devices.every((d) => undelivered.includes(enc(d.deviceId))) ? 'lost' : 'sent' }] });
    }
    await store.batch(ops);
    emit('message', { personId: s.personId });
  }

  /** Once a page: the ids of envelopes that can no longer come again, and of messages that can no longer come back. */
  let swept = false;
  async function dropOldIds() {
    if (swept) return;
    swept = true;
    const old = [];
    for (const [pre, ms] of [['env:', SEEN_MS], ['out:', OUT_MS]]) for (const { key, value } of await store.list(pre)) if (value.t < now() - ms) old.push({ del: key });
    if (old.length) await store.batch(old);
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

  /** The same, by its link: an invitation made for somebody's Central that in the end was not needed. */
  async function withdraw(link) {
    await cancelInvite(enc(payloadOf(link).ib));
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
      from: 'invite', created: old?.created ?? now(), lastTs: old?.lastTs ?? now(), lastText: old?.lastText ?? '', unread: old?.unread ?? 0, told: null,
      ib: i.ib64, central: i.central ?? old?.central ?? null,
      chatId: enc(await msg.dmChatId(me.personId, acceptor.personId)),
    };
    // The invitation's keys go at the first valid msg1 (plan §Invitations); the invite inbox closes.
    contacts.set(pid, contact);
    invites.delete(i.ib64);
    await store.batch([{ put: [`contact:${pid}`, contact] }, { del: `invite:${i.ib64}` }]);
    try { await owner.close(i.tokIb); } catch { /* mb deletes it at exp anyway */ }
    emit('contacts', { personId: pid, joined: true, invite: i.ib64 });
    capsChanged();
    tell(pid, { greet: true });
  }

  // ---------------------------------------------------------------- invitations (acceptor)

  /** An invitation as it is written: the official link, this copy's own link (linkBase), or the bare payload. */
  function payloadOf(text) {
    let t = String(text ?? '').trim();
    if (t.startsWith(linkBase)) t = t.slice(linkBase.length);
    try { return inv.parseInvitation(t); } catch { throw new PeopleError('invalid', 'not an Elffuss invitation'); }
  }

  /** What an invitation says, before accepting: { firstName, name, photo, exp, own, known }. */
  async function readInvitation(text) {
    const payload = payloadOf(text);
    if (inv.isExpired(payload, nowS())) throw new PeopleError('expired', 'the invitation has expired');
    await ensureConn();
    let cardCt;
    try { cardCt = await sender.cardGet(payload.ib, payload.cap); } catch { throw new PeopleError('gone', 'the invitation is no longer valid'); }
    const card = await inv.openCard(payload, cardCt);
    const pid = enc(card.personId);
    return { text: String(text).trim(), payload, cardCt, card, personId: pid, name: card.name, photo: card.photo, exp: payload.exp, own: !!me && equalCT(card.personId, me.personId), known: contacts.has(pid) && contacts.get(pid).state !== 'gone' };
  }

  /**
   * `central`: the Central of whoever made it, when it is connected with mine (the 'meet' event's `hid`). That Central
   * handed the link over, and it could be anybody's: it counts once the signed card of whoever made it names it too, and
   * only then do they hear of mine. `expected`: who that was to be, when nobody here has looked at the invitation.
   */
  async function acceptInvitation(preview, { central = null, expected = '' } = {}) {
    need();
    if (preview.own) throw new PeopleError('own', 'this is your own invitation');
    const { payload, cardCt, card } = preview;
    // taken already, and waiting for the answer: a second handshake would lose the first one's
    const waiting = pending.get(enc(payload.ib));
    if (waiting) return { id: waiting.ib64, name: waiting.name };
    if (inv.isExpired(payload, nowS())) throw new PeopleError('expired', 'the invitation has expired');
    await ensureConn();
    const capFor = randomBytes(16);
    await owner.capsAdd(device.tok, capFor);
    const { msg1, hs } = await inv.writeMsg1({ payload, cardCt, card, me: { ik: me.ik, ikPub: me.ikPub, roster: me.roster, name: me.name, caps: [{ deviceId: device.deviceId, cap: capFor }] }, kem });
    const sealed = await envelope.seal({ suite: payload.suite, inboxId: payload.ib, dkPub: card.iePub, inner: msg1 });
    const ib64 = enc(payload.ib);
    // Kept BEFORE the drop: once the drop spends the cap, only this record can still read msg2.
    const rec = { ib64, payload, cardCt, card, snap: await freezeHs(hs, device.kw, kem), suite: payload.suite, capFor, created: now(), exp: payload.exp, name: card.name, central, expected };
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
    const matches = !p.expected || inv.nameMatches(p.expected, p.card.name);
    const contact = {
      ...(old ?? {}),
      personId: pid, ikPub: p.card.ikPub, roster: got.roster, devices: got.devices, removed: [],
      name: p.card.name, localName: old?.localName || (matches ? p.card.name : p.expected),
      verified: old?.verified ?? false, state: old?.state === 'blocked' ? 'blocked' : matches || old?.state === 'ok' ? 'ok' : 'pending', askedFor: p.expected ?? '',
      capsTo: Object.fromEntries(got.caps.map((x) => [enc(x.deviceId), x.cap])), capFrom: p.capFor,
      from: 'invite', created: old?.created ?? now(), lastTs: old?.lastTs ?? now(), lastText: old?.lastText ?? '', unread: old?.unread ?? 0, told: null,
      ib: null, central: old?.central ?? null, claimed: p.central ?? null,
      chatId: enc(await msg.dmChatId(me.personId, p.card.personId)),
    };
    contacts.set(pid, contact);
    pending.delete(p.ib64);
    await store.batch([{ put: [`contact:${pid}`, contact] }, { del: `pend:${p.ib64}` }]);
    emit('contacts', { personId: pid, joined: true });
    capsChanged();
  }

  async function forgetPending(ib64) {
    const p = pending.get(ib64);
    if (!p) return;
    pending.delete(ib64);
    await store.del(`pend:${ib64}`);
    try { await owner?.capsDel(device.tok, p.capFor); } catch { /* — */ }
    emit('pending');
  }

  // ---------------------------------------------------------------- sessions

  /**
   * The sessions with one device: the one to write with first, then the earlier ones, only to read with. Two people who
   * write to each other for the first time at the same moment start one each, and each took the other's in place of its
   * own: from then on neither could read the other, ever, and nothing said so (2026-12-29). With both kept, whatever
   * comes finds its session, and the one that opened something is the one to write with.
   */
  const sessionsOf = (rec) => {
    const { prev = [], healed, ...cur } = rec ?? {};
    return [...(cur.state ? [cur] : []), ...prev];
  };
  const withPrev = (cur, others, rec) => ({ ...cur, prev: others.slice(0, KEEP_SESSIONS), ...(rec?.healed ? { healed: rec.healed } : {}) });

  /**
   * Something came from a device of theirs that no session opens: that end writes with one I do not have (it broke
   * before the earlier ones were kept, or a store went back). A new one starts with my next message, and one goes now,
   * my card, so that they stop writing into the void. At most once an hour for a device: anybody who knows their
   * certificate and my address could leave rubbish here.
   */
  async function heal(c, sKey, rec) {
    if (now() - (rec?.healed ?? 0) < HEAL_MS) return;
    await store.put(sKey, { prev: sessionsOf(rec).slice(0, KEEP_SESSIONS), healed: now() });
    log('session', new PeopleError('session', 'nothing opens it; a new one starts'));
    tell(c.personId, { greet: true });
  }

  // ---------------------------------------------------------------- receiving

  // Deposits already handled in this page, by home, inbox and seq: one that comes live while the backlog is fetched
  // comes twice (watch, then fetch), and a second pass would only fail at the ratchet.
  const handled = new Set();
  // Each home counts on its own.
  const lastOf = (at) => (at === 'mb' ? device.lastSeq : device.home?.lastSeq) ?? 0;
  const upTo = (dev, seq, at) => (at === 'mb' ? { ...dev, lastSeq: Math.max(seq, dev.lastSeq ?? 0) } : dev.home ? { ...dev, home: { ...dev.home, lastSeq: Math.max(seq, dev.home.lastSeq ?? 0) } } : dev);

  async function onDeposit(d, { noAck = false, at = 'mb' } = {}) {
    if (!running) return;
    const ib64 = enc(d.inboxId);
    const once = `${at}:${ib64}:${d.seq}`;
    if (handled.has(once)) return;
    handled.add(once);
    const i = at === 'mb' ? invites.get(ib64) : null;
    if (i) {
      try { await onMsg1(i, d.envelope); } catch (e) { log('msg1', e); }
      return;
    }
    if (!equalCT(d.inboxId, device.inboxId)) return;
    // Already handled by an earlier page that closed before its ack: the ratchet moved then, in the same batch as
    // `lastSeq`, so a second pass would only fail.
    if (d.seq <= lastOf(at)) return;
    let changed = false;
    try {
      changed = await onEnvelope(d.envelope, d.seq, at);
    } catch (e) {
      log('envelope', e);
    }
    if (d.seq > lastOf(at)) {
      device = upTo(device, d.seq, at);
      await store.put('device', device);
    }
    const o = at === 'mb' ? owner : home;
    if (!noAck && running && o && !o.conn.closed) {
      try { await o.ack(device.tok, d.seq, device.stateCtr); } catch (e) { log('ack', e); }
    }
    return changed;
  }

  async function onEnvelope(env, seq = 0, at = 'mb') {
    // With a Central the same envelope may come by both ways (it goes to mb too, to wake the phone): opened once.
    const envKey = device.home ? `env:${enc((await sha256(env)).slice(0, 16))}` : null;
    if (envKey && (await store.get(envKey))) return false;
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
    const rec = (await store.get(sKey)) ?? null;
    let held = sessionsOf(rec);
    const seenKey = parsed.init ? `seen:${x3dh.initReplayKey(parsed.init)}` : null;
    const seen = new Set();
    if (seenKey && (await store.get(seenKey))) seen.add(x3dh.initReplayKey(parsed.init));
    // an `init` names its session; without one, any of them may be it
    const its = parsed.init ? held.find((x) => ses.routeInbound({ session: x, init: parsed.init }) === 'use') : held[0];
    const route = ses.routeInbound({ session: its ?? null, init: parsed.init, seen });
    if (route === 'drop') {
      await heal(c, sKey, rec);
      return false;
    }
    const ops = [];
    let newOpk = null;
    let reset = false; // they started over a session we had: what went into the old one may be lost
    if (route === 'new') {
      reset = held.length > 0;
      const opkId = parsed.init.opk_id;
      const opk = opkId == null ? null : (await store.get(`opk:${opkId}`)) ?? null;
      if (opkId != null && !opk) return false;
      const s = await ses.acceptSession({ me: meFor(), sender: from, init: parsed.init, spkPair: device.spk, opk, kemPriv: await devKem(), kemId: device.kemId, kem });
      ops.push({ put: [seenKey, { t: now() }] });
      if (opkId != null) {
        ops.push({ del: `opk:${opkId}` });
        newOpk = await P256.generate();
      }
      held = [s, ...held];
    }
    let r = null;
    let failed = null;
    for (const s of route === 'new' ? [held[0]] : parsed.init ? [its] : held) {
      try {
        r = await ses.receiveMessage({ session: s, sender: from, inner: parsed, now: nowS() });
        held = held.filter((x) => x !== s);
        break;
      } catch (e) {
        failed ??= e;
      }
    }
    if (!r) {
      if (route !== 'new') await heal(c, sKey, rec);
      throw failed;
    }
    device = upTo({ ...device, stateCtr: device.stateCtr + 1 }, seq, at);
    ops.push({ put: [sKey, withPrev(r.session, held, rec)] }, { put: ['device', device] });
    if (envKey) ops.push({ put: [envKey, { t: now() }] });
    const c2 = { ...c };
    const content = r.content;
    let shown = false;
    let carded = false;
    let fetchMedia = null;
    let owe = null;
    if ((content.kind === 'text' || content.kind === 'attach') && content.chat_id === c.chatId) {
      const key = `msg:${pid}:${content.msg_id}`;
      if (!(await store.get(key))) {
        const m = content.kind === 'text'
          ? { key, personId: pid, msgId: content.msg_id, mine: false, fromDevice: enc(from.deviceId), seq: content.seq, sentAt: content.sent_at, ts: now(), kind: 'text', text: content.body.text, status: 'received' }
          : { key, personId: pid, msgId: content.msg_id, mine: false, fromDevice: enc(from.deviceId), seq: content.seq, sentAt: content.sent_at, ts: now(), kind: 'attach', media: mediaOf(content.body), body: content.body, text: content.body.caption ?? '', status: 'received', got: false };
        // a disappearing message: gone ttl after it arrives here, on this device as on every other
        if (content.ttl) m.expiresAt = m.ts + content.ttl * 1000;
        if (m.kind === 'attach') fetchMedia = m;
        // kept with the message until it has gone: only this receipt says that this message arrived
        owe = [`owe:${pid}:${m.fromDevice}:${m.seq}`, { personId: pid, deviceId: m.fromDevice, seq: m.seq }];
        ops.push({ put: [key, m] }, { put: owe });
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
        // There are two ways and one may be ahead of the other: a receipt says that very message arrived, and one of
        // reading, that the ones that had arrived before it are read too. Nothing about one that is still on its way.
        for (const { key, value } of await store.list(`msg:${pid}:`)) {
          if (!value.mine || value.seq > upto || (value.seq < upto && !(content.body.read && value.status === 'delivered'))) continue;
          const next = content.body.read || value.status === 'read' ? 'read' : 'delivered';
          const { content: _arrived, ...told } = value; // it arrived: nothing to send again
          if (next !== value.status) ops.push({ put: [key, { ...told, status: next }] });
        }
      }
    } else if (content.kind === 'card.update' && content.chat_id === c.chatId) {
      // their name as they write it now, and where their messages are left (homeOf)
      try {
        const card = await msg.checkCardUpdate({ from: c.personId, content }, { held: c.card ?? null });
        Object.assign(c2, { card: content, name: card.name, localName: c.localName === c.name ? card.name : c.localName });
        if (c.claimed && content.body.card.body.home?.centrals[0]?.hid === c.claimed) Object.assign(c2, { central: c.claimed, claimed: null });
        carded = true;
      } catch (e) {
        log('card', e); // an older one than the one held, or not theirs: only the ratchet moves
      }
    }
    if (reset) c2.resetAt = now();
    if (shown || carded || reset) ops.push({ put: [`contact:${pid}`, c2] });
    await store.batch(ops);
    contacts.set(pid, shown || carded || reset ? c2 : c);
    if (reset) setTimeout(() => emit('message', { personId: pid }), LOST_MS + 500).unref?.(); // what was lost shows then
    if (newOpk) topUpOpk(newOpk).catch((e) => log('opk', e));
    if (fetchMedia) download(fetchMedia).catch((e) => { log('download', e); retryDownloads(); });
    if (shown && content.kind === 'timer') emit('message', { personId: pid, timer: content.body.ttl });
    else if (shown) {
      emit('message', { personId: pid, incoming: true, text: content.kind === 'attach' ? (content.body.once ? '' : content.body.caption ?? '') : content.body.text, media: content.kind === 'attach' ? mediaTag(mediaOf(content.body)) : null });
      payReceipt(...owe).catch((e) => log('receipt', e));
    } else if (content.kind === 'receipt') emit('message', { personId: pid });
    else if (carded) emit('contacts', { personId: pid });
    if (owesCard(contacts.get(pid))) tell(pid); // there is a session now: my card, if they do not have it as it is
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
    const rec = await store.get(key);
    if (rec?.state) return { key, s: rec };
    const cap = c.capsTo?.[enc(d.deviceId)];
    if (!cap) throw new PeopleError('nocap', 'no way to write to that device');
    // from mb, which gives a one-time prekey; from their Central when mb cannot
    const bundle = await toMb().take(d.inboxId, cap, d.deviceId).catch((e) => {
      const theirs = home ? homeOf(c) : null;
      if (!theirs) throw e;
      return central.take(theirs, d.inboxId, cap, d.deviceId);
    });
    await x3dh.verifyBundle(c.ikPub, d, bundle);
    const s = await ses.startSession({ me: meFor(), them: d, bundle, kem });
    return { key, s: withPrev(s, sessionsOf(rec), rec) }; // sendMessage carries what it does not know along
  }

  /** mb, to leave something there; a rejection when it is out of reach. */
  const toMb = () => {
    const no = async () => { throw new PeopleError('down', 'mb is not connected'); };
    return sender && !sender.conn.closed ? sender : { take: no, drop: no };
  };

  /**
   * Seal one content to every device of the contact; returns the drops that failed. When our Centrals are connected it
   * goes to mine, which hands it to theirs (or to their inbox at mb if theirs is off) even with this page closed.
   */
  async function deliver(c, content) {
    const failed = [];
    for (const d of c.devices) {
      const dev = enc(d.deviceId);
      if ((c.removed ?? []).includes(dev)) continue;
      const theirs = home ? homeOf(c) : null;
      if (!theirs && !online) { failed.push(dev); continue; } // no way out now: the ratchet does not move for nothing
      try {
        const { key, s } = await sessionFor(c, d);
        const r = await ses.sendMessage({ session: s, myCert: device.cert, them: d, content });
        const ops = [{ put: [key, r.session] }];
        const notify = msg.VISIBLE.includes(content.kind);
        if (theirs && notify) ops.push({ put: [`out:${enc((await sha256(r.envelope)).slice(0, 16))}`, { key: `msg:${c.personId}:${content.msg_id}`, personId: c.personId, deviceId: dev, t: now() }] });
        await store.batch(ops);
        const cap = c.capsTo[dev];
        let kept = false;
        if (theirs) {
          const there = c.card ? cardMbInbox({ home: c.card.body.card.body.home }, mb) : null;
          try {
            await central.drop(theirs, d.inboxId, cap, r.envelope, { notify, mb: !!there && equalCT(there, d.inboxId) });
            kept = true;
          } catch (e) {
            log('through the Central', e);
            // the owner has disconnected them: by mb from now on, and they are told
            if (e.code === 'denied') {
              await atCentral(c.personId, null);
              tell(c.personId); // after this one: it takes its turn
            }
          }
        }
        if (!kept) await toMb().drop(d.inboxId, cap, r.envelope, { notify });
      } catch (e) {
        log('deliver', e);
        failed.push(dev);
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

  /**
   * One of my people whom I may write to. Asked when the person presses, to tell them at once, and again in its turn of
   * `serial`: what is written over the contact must be the contact as it is then.
   */
  function writable(pid) {
    const c = contacts.get(pid);
    if (!c) throw new PeopleError('unknown', 'not one of your people');
    if (c.state === 'blocked') throw new PeopleError('blocked', 'unblock first');
    if (c.state === 'pending') throw new PeopleError('pending', 'confirm who it is first');
    return c;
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
    writable(pid);
    if (!online) throw new PeopleError('down', 'a file goes only while connected');
    if (!(file?.bytes instanceof Uint8Array) || !file.bytes.length) throw new PeopleError('empty', 'nothing to send');
    if (file.bytes.length > msg.MAX_ATTACH) throw new PeopleError('big', 'too big');
    return serial(async () => {
      const c = writable(pid);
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
    if (ttl !== 0 && !msg.TTLS.includes(ttl)) throw new PeopleError('schema', 'that length is not offered');
    return serial(async () => {
      const c = contacts.get(pid);
      if (!c) throw new PeopleError('unknown', 'not one of your people');
      const ct = content(c, 'timer', { ttl });
      msg.checkContent(ct);
      const key = `msg:${pid}:${ct.msg_id}`;
      const m = { key, personId: pid, msgId: ct.msg_id, mine: true, seq: ct.seq, sentAt: ct.sent_at, ts: now(), kind: 'timer', ttl, status: 'queued', content: ct };
      const c2 = { ...c, ttl };
      contacts.set(pid, c2);
      await store.batch([{ put: [key, m] }, { put: ['device', device] }, { put: [`contact:${pid}`, c2] }, { put: [`outbox:${ct.msg_id}`, { key, personId: pid }] }]);
      emit('message', { personId: pid, timer: ttl });
      if (online || home) await flush(key);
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
    writable(pid);
    const t = String(text ?? '');
    if (!t.trim()) throw new PeopleError('empty', 'nothing to send');
    if (t.length > msg.MAX_TEXT) throw new PeopleError('long', 'too long');
    return serial(async () => {
      const c = writable(pid);
      const ct = content(c, 'text', { text: t });
      msg.checkContent(ct);
      const key = `msg:${pid}:${ct.msg_id}`;
      // a disappearing message's clock starts when it goes (flush), not while it waits for a network
      const m = { key, personId: pid, msgId: ct.msg_id, mine: true, seq: ct.seq, sentAt: ct.sent_at, ts: now(), kind: 'text', text: t, status: 'queued', content: ct };
      const c2 = { ...c, lastTs: m.ts, lastText: t, lastMedia: null, lastMine: true };
      contacts.set(pid, c2);
      await store.batch([{ put: [key, m] }, { put: ['device', device] }, { put: [`contact:${pid}`, c2] }, { put: [`outbox:${ct.msg_id}`, { key, personId: pid }] }]);
      emit('message', { personId: pid });
      if (online || home) await flush(key);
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
    // Its content stays until it is told as arrived: «Reintentar» sends that very message again. Not a view-once file,
    // which must never come twice (the other may have opened it and had it erased).
    const again = retryable(m) ? { content: sent } : {};
    await store.batch([{ put: [key, { ...kept, ...again, ...expiry, status: 'sent', sentTs: now(), undelivered: failed }] }, { del: `outbox:${m.msgId}` }]);
    emit('message', { personId: m.personId });
    tell(m.personId);
  }

  async function drainOutbox() {
    for (const { value } of await store.list('outbox:')) await serial(() => flush(value.key)).catch((e) => log('outbox', e));
    await payReceipts().catch((e) => log('receipt', e));
  }

  /** In its turn of `serial`. Whether it went. */
  async function sendReceipt(c, dev, seq, read) {
    const ct = content(c, 'receipt', { upto: { [dev]: seq }, read });
    await store.put('device', device);
    return !(await deliver({ ...c, devices: c.devices.filter((d) => enc(d.deviceId) === dev) }, ct)).length;
  }

  /** «It arrived», owed since that message was kept. */
  const payReceipt = (key, { personId, deviceId, seq }) => serial(async () => {
    if (!(await store.get(key))) return;
    const c = contacts.get(personId);
    if (c?.state === 'pending') return; // once it is confirmed who they are
    if (c?.state !== 'ok' || (await sendReceipt(c, deviceId, seq, false))) await store.del(key);
  });
  async function payReceipts() {
    for (const { key, value } of await store.list('owe:')) await payReceipt(key, value);
  }

  // ---------------------------------------------------------------- reading and managing

  async function messages(pid) {
    if (!store) return [];
    const c = contacts.get(pid);
    const all = (await store.list(`msg:${pid}:`)).map(({ value: { content, ...m } }) => (isLost(c, m) ? { ...m, lost: true, canRetry: !!content } : m));
    return all.sort((a, b) => a.ts - b.ts || (a.seq ?? 0) - (b.seq ?? 0));
  }

  const retryable = (m) => (m.kind === 'text' || m.kind === 'attach') && !m.media?.once;
  /**
   * A message of mine that did not arrive: one my Central gave up on (`lost`), or one that went into a session they had
   * lost, sent before they started a new one and still not told as arrived LOST_MS after. Only those sent since the
   * sender keeps `sentTs` count for the second (older ones were never told this way).
   */
  const isLost = (c, m) => !!(m.mine && (m.kind === 'text' || m.kind === 'attach') && (m.status === 'lost'
    || (m.status === 'sent' && m.sentTs && c?.resetAt && m.sentTs < c.resetAt && now() - c.resetAt >= LOST_MS)));

  /** «Reintentar»: that very message again, with its id, so whoever already has it keeps just one. */
  const retryMessage = (pid, msgId) => serial(async () => {
    const c = writable(pid);
    const key = `msg:${pid}:${msgId}`;
    const m = await store.get(key);
    if (!m?.content || !isLost(c, m)) throw new PeopleError('state', 'nothing to send again');
    await store.batch([{ put: [key, { ...m, status: 'queued' }] }, { put: [`outbox:${msgId}`, { key, personId: pid }] }]);
    emit('message', { personId: pid });
    await flush(key);
  });

  const reading = new Set(); // asked again at every paint until it is done
  async function markRead(pid) {
    if (!contacts.get(pid)?.unread || reading.has(pid)) return;
    reading.add(pid);
    await update(pid, { unread: 0 }).finally(() => reading.delete(pid));
    if (!running || !(online || home)) return;
    await payReceipts(); // being read is said of messages that had arrived
    const last = new Map(); // the latest of each of their devices, whatever way and in whatever order they came
    for (const m of await messages(pid)) if (!m.mine && m.fromDevice) last.set(m.fromDevice, Math.max(m.seq, last.get(m.fromDevice) ?? 0));
    for (const [dev, seq] of last) {
      serial(async () => {
        const c = contacts.get(pid);
        if (c?.state === 'ok') await sendReceipt(c, dev, seq, true);
      }).catch((e) => log('read', e));
    }
  }

  /** Something the person decided about one of their people. In its turn: a message being taken in would write over it. */
  const update = (pid, patch) => serial(async () => {
    const c = contacts.get(pid);
    if (!c) throw new PeopleError('unknown', 'not one of your people');
    const c2 = { ...c, ...(typeof patch === 'function' ? patch(c) : patch) };
    contacts.set(pid, c2);
    await store.put(`contact:${pid}`, c2);
    emit('contacts', { personId: pid });
    return c2;
  });

  const rename = (pid, localName) => update(pid, { localName: checkDisplayName(nfcTrim(String(localName ?? '')), MAX_NAME, 'name') });
  async function confirm(pid) {
    const c = await update(pid, { state: 'ok' });
    if (!running) return c;
    tell(pid, { greet: !!c.ib }); // the inviter speaks first
    payReceipts().catch((e) => log('receipt', e));
    return c;
  }
  const setVerified = (pid, verified) => update(pid, { verified: !!verified });

  const pressed = new Map(); // the last of the two, for each: unblocking waits for mb, and blocking may come meanwhile
  async function block(pid) {
    if (!contacts.get(pid)) return;
    pressed.set(pid, 'block');
    // here first: whatever comes from now on is not heard, reached mb or not
    const c = await update(pid, (x) => (x.state === 'blocked' ? {} : { state: 'blocked', before: x.state }));
    capsChanged();
    if (running) await owner.capsDel(device.tok, c.capFrom, 'blackhole');
  }

  async function unblock(pid) {
    const c = contacts.get(pid);
    if (!c || c.state !== 'blocked') return;
    pressed.set(pid, 'unblock');
    if (running) await owner.capsAdd(device.tok, c.capFrom);
    if (pressed.get(pid) !== 'unblock') return;
    await update(pid, (x) => (x.state === 'blocked' ? { state: x.before === 'pending' ? 'pending' : 'ok' } : {}));
    capsChanged();
    tell(pid);
  }

  /** Out of one's people: the cap goes, the sessions and the conversation too. Another invitation to talk again. */
  async function remove(pid) {
    const c = contacts.get(pid);
    if (!c) return;
    if (running && c.capFrom) { try { await owner.capsDel(device.tok, c.capFrom, 'forget'); } catch { /* — */ } }
    await serial(() => removeNow(pid));
    capsChanged();
    emit('contacts', { personId: pid, removed: true });
  }
  async function removeNow(pid) {
    const ops = [{ del: `contact:${pid}` }];
    for (const pre of [`session:${pid}:`, `owe:${pid}:`]) for (const { key } of await store.list(pre)) ops.push({ del: key });
    // the conversation goes for good: each message and its file overwritten, then deleted
    for (const { key, value } of await store.list(`msg:${pid}:`)) {
      if (value.kind === 'attach') await store.shred(`media:${pid}:${value.msgId}`);
      await store.shred(key);
    }
    await store.batch(ops);
    contacts.delete(pid);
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

  /** The contact invitation of somebody with a Central of their own was taken, or put away: my Central forgets it. */
  function met(id) {
    if (!meets.delete(id)) return;
    central?.met(id);
    emit('meets');
  }

  /** Stop: sockets closed, timers cleared (tests, and the page going away). */
  async function close() {
    running = false;
    clearTimeout(retryTimer);
    clearTimeout(homeTimer);
    retryTimer = null;
    clearTimeout(retryTimer2);
    retryTimer2 = null;
    clearInterval(sweeper);
    sweeper = null;
    offCentral?.();
    home?.disconnect();
    home = null;
    // what is being handled finishes and is kept first: another page may open this store right after
    await chain;
    await Promise.all([owner?.disconnect(), sender?.disconnect()]);
  }

  // defineProperties, not assign: assign would copy each getter's value once instead of the getter
  return Object.defineProperties(ev, Object.getOwnPropertyDescriptors({
    load, refresh, createMe, setMyName, invite, cancelInvite, readInvitation, acceptInvitation, forgetPending,
    send, sendAttach, retry: retryMessage, media, messages, markRead, setTimer, openedOnce, sweep, rename, confirm, setVerified, block, unblock, remove, words, close, connect, wake, setPush, useCentral, linked, withdraw, met,
    get pushOn() { return !!device?.push; },
    get state() { return state; },
    get online() { return online || !!home; },
    /** Do the messages with this person go from my Central to theirs, now? */
    byCentrals: (pid) => !!(home && homeOf(contacts.get(pid))),
    get running() { return running; },
    get me() { return me ? { name: me.name, personId: me64() } : null; },
    get contacts() { return [...contacts.values()].sort((a, b) => (b.lastTs ?? 0) - (a.lastTs ?? 0)); },
    contact: (pid) => contacts.get(pid) ?? null,
    get invites() { return [...invites.values()].filter((i) => i.exp > nowS()).map((i) => ({ id: i.ib64, forName: i.forName, exp: i.exp, link: i.link, central: i.centralName ?? null })); },
    get meets() { return [...meets].map(([id, m]) => ({ id, ...m })); },
    get pending() { return [...pending.values()].map((p) => ({ id: p.ib64, name: p.name, exp: p.exp, created: p.created })); },
  }));
}
