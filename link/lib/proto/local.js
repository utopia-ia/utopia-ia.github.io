// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// The Central's own computer (spec local-profiles): Elffuss in the browser where the Central runs, linked through the
// local channel (contracts/local-page.md) and shared by the people at that computer. Hub side, apart from hub.js so the
// rules read in one place:
//
//   - a local window: one code, 60 s, handed only to the local channel, approved with no SAS and no passkey; the
//     record is `local: true`, `profile_id: null`, and the window kind alone decides that (FR-001–FR-007);
//   - tickets: 16 random bytes a local device's session asks for (`who.ticket`), single use, 60 s, bound to that
//     session; the local page hands one back over the channel to say «seat THIS session» (FR-022);
//   - seats: who is at the computer now, per local device, in memory only, bound to a session; it comes back after a
//     reload only through the channel, with the single-use seat token (FR-026); it ends by itself (FR-025);
//   - passwords: checked here, never on the wire, with the limits of core/login.js (FR-040–FR-047);
//   - one's phone (FR-130–FR-137): the computer shows two digits, that person's own devices ask for them; the right
//     ones seat the person, a wrong one or «No soy yo» is a failed try under the same limits.
//
// Nothing of a seat is stored and no line says who sat (001 rule 1). What is recorded: a lock reached, a device trying
// several profiles, a foreign seat token, administration (seclog kinds of spec local-profiles).

import { LinkError, b64url, b64urlDecode, toHex } from '../core/bytes.js';
import { randomBytes, sha256 } from '../core/primitives.js';
import { LOCAL_MAX_TTL, LOCAL_QR_PREFIX, newPairingCode } from '../core/qr.js';
import { KdfQueue, LoginLocks, checkLogin, loginNeeds, makeLogin, noPasswordLogin, validateLogin } from '../core/login.js';
import { checkExitCode } from '../core/kids-exit.js';
import { newChannelKey, openBox } from '../core/local-box.js';
import { importPsk } from '../core/noise.js';
import { LOCAL_FROM, PHONE_FROM, appVerAtLeast, nowS } from './common.js';

export const MAX_LOCAL_DEVICES = 3;
export const TICKET_MS = 60_000;
export const RESUME_MS = 60_000;
export const IDLE_MS = { owner: 10 * 60_000, adult: 10 * 60_000, child: 30 * 60_000 };
export const INVITE_EVERY_MS = 10_000;
export const ASK_MS = 60_000; // an ask by phone lives a minute (FR-131)
export const ASKS_PER_WINDOW = 3; // asks per profile in ASK_WINDOW_MS (FR-134)
export const ASK_WINDOW_MS = 10 * 60_000;
/** The product origins a local page may serve (the production page lists only the chat; a preview build its own). */
export const LOCAL_APPS = Object.freeze(['https://elffuss.com']);

const ticketKey = (b64) => b64;

export class LocalSeats {
  /**
   * @param hub   the Hub
   * @param o.mono monotonic clock (ms), default performance.now
   * @param o.apps the product origins this Central's local page answers (LOCAL_APPS)
   */
  static async open(hub, { mono = () => performance.now(), apps = LOCAL_APPS } = {}) {
    const l = new LocalSeats();
    Object.assign(l, { hub, mono, apps });
    l.tickets = new Map(); // ticket b64 -> { devId, sess, at, used }
    l.seats = new Map(); // device_id -> seat
    l.locks = await LoginLocks.open({ state: hub.state, mono, now: () => hub.now() });
    l.kdf = new KdfQueue(2);
    l.key = await newChannelKey();
    l.lastInvite = -Infinity;
    l.asks = new Map(); // ask b64 -> { ask, code, profileId, devId, sess, at, exp, sent: Set, done }
    l.askTimes = new Map(); // profileId -> monotonic times of asks
    l.denials = new Map(); // profileId -> { day, n } of «No soy yo»
    return l;
  }

  get pub() {
    return this.key.pub;
  }

  /** «Conectar solo en este ordenador» (FR-009), default on; kept in the hub's meta. */
  get auto() {
    return this.hub.meta.localAuto !== false;
  }

  async setAuto(on, { uv = false } = {}) {
    if (this.hub.owner && !uv) throw new LinkError('uv-required', 'Confirma con tu passkey');
    this.hub.meta.localAuto = !!on;
    await this.hub.state.put('meta', this.hub.meta);
  }

  localDevices() {
    return [...this.hub.devices.values()].filter((d) => d.local === true);
  }

  /** FR-028: only the owner's profile exists. */
  single() {
    return this.hub.profiles.size === 1;
  }

  ownerLogin() {
    return this.hub.profiles.get(this.hub.ownerProfileId)?.login ?? null;
  }

  // ---------------------------------------------------------------- linking (FR-001–FR-005, FR-009)

  /**
   * `invite?` from the local page (contracts/local-page.md): a local code, or {no: why}. Answered only with «Conectar
   * solo» on, for a known product origin, no window open, at most one a 10 s, fewer than 3 local devices, and a Central
   * that is a single person or whose owner has a computer password (FR-028).
   */
  async invite({ app } = {}) {
    const h = this.hub;
    if (!this.apps.includes(app)) return { no: 'app' };
    if (!this.auto) return { no: 'off' };
    if (!this.single() && !this.ownerLogin()) return { no: 'owner-login' };
    if (this.localDevices().length >= MAX_LOCAL_DEVICES) return { no: 'full' };
    if (h.win.state !== 'idle') return { no: 'busy' };
    const m = this.mono();
    if (m - this.lastInvite < INVITE_EVERY_MS) return { no: 'busy' };
    this.lastInvite = m;
    const code = await this.openWindow();
    return { code };
  }

  /** The local window: one code with the local prefix, ≤ 60 s, never rotated, never drawn, never a QR event. */
  async openWindow() {
    const h = this.hub;
    const now = h.now();
    h.win = { state: 'open', kind: 'local', codes: new Map(), endsAt: now + LOCAL_MAX_TTL * 1000, seen: new Set(), lockedHash: null };
    const code = await newPairingCode({ hubStaticPub: h.me.static.publicKey, nowSeconds: nowS(now), ttl: LOCAL_MAX_TTL, prefix: LOCAL_QR_PREFIX });
    const c = { ...code, pskKey: await importPsk(code.psk), killed: false };
    h.win.codes.set(toHex(code.sid), c);
    h.idmap.set(toHex(code.sid), { pairing: toHex(code.sid), id: code.sid });
    h.win.endTimer = setTimeout(() => h.closeWindow('timeout'), LOCAL_MAX_TTL * 1000);
    await h.rv.sub(code.tokSid, { pairing: true });
    await h.seclog.record({ kind: 'local.window', actor: { t: 'unknown' }, about: null, outcome: 'allowed' }).catch(() => {});
    return code.text;
  }

  /**
   * The pairing of a local window reached the device's yes (it confirms by itself: there is no SAS). Refuses a known
   * key (a device of any profile, suspended or not, or a node: FR-007) without saying whose, a frame older than
   * LOCAL_FROM, and a fourth local device. Returns { ok, device } or { ok: false, code }.
   */
  async approve(w, deny) {
    const h = this.hub;
    const info = w.info;
    if (h.devices.has(info.device_id) || h.nodes.has(info.device_id)) return deny('known');
    if (!appVerAtLeast(info.app_ver, LOCAL_FROM)) return deny('old');
    if (this.localDevices().length >= MAX_LOCAL_DEVICES) return deny('full');
    return null;
  }

  // ---------------------------------------------------------------- tickets (FR-022)

  /** `who.ticket` from a local device's session: a new ticket for it (the previous one of this session is dropped). */
  issue(sess) {
    const m = this.mono();
    // `exp` is a whole number of milliseconds (who.ticketed): a browser's monotonic clock has fractions
    if (sess.ticket && m - sess.ticketAt < 5000 && this.tickets.get(sess.ticket)?.used === false) return { ticket: sess.ticket, exp: this.hub.now() + TICKET_MS - Math.ceil(m - sess.ticketAt) };
    if (sess.ticket) this.tickets.delete(sess.ticket);
    const ticket = b64url(randomBytes(16));
    this.tickets.set(ticketKey(ticket), { devId: sess.device_id, sess, at: m, used: false });
    sess.ticket = ticket;
    sess.ticketAt = m;
    return { ticket, exp: this.hub.now() + TICKET_MS };
  }

  /** A ticket that is live: issued here, unused, ≤ 60 s, to the current committed session of a local device. */
  peek(ticket) {
    if (typeof ticket !== 'string') return null;
    const t = this.tickets.get(ticketKey(ticket));
    if (!t || t.used || this.mono() - t.at > TICKET_MS) return null;
    const d = this.hub.devices.get(t.devId);
    if (!d?.local || d.suspended || t.sess.state !== 'committed' || this.hub.sessions.get(t.devId) !== t.sess) return null;
    return t;
  }

  /** Take a ticket: single use from here on, whatever happens next. */
  take(ticket) {
    const t = this.peek(ticket);
    if (!t) return null;
    t.used = true;
    this.tickets.delete(ticketKey(ticket));
    if (t.sess.ticket === ticket) t.sess.ticket = null;
    return t;
  }

  async openPayload(ticket, box) {
    try {
      return await openBox(this.key.privateKey, ticket, box);
    } catch {
      return null;
    }
  }

  // ---------------------------------------------------------------- the picker (FR-021)

  /** What the picker needs of a profile: 'password' | 'none' | 'missing', or null when it is not listed. */
  needsOf(p) {
    if (p.sealed === true) return null; // a sealed person's things do not open on a shared computer (welcome)
    if (p.kind === 'owner') return p.login ? loginNeeds(p.login) : this.single() ? 'none' : 'missing';
    if (p.kind === 'adult') {
      if ((p.state ?? 'active') !== 'active') return null;
      // with no computer password, an adult with a phone of their own enters by phone only (FR-135)
      return p.login ? loginNeeds(p.login) : this.phoneable(p) ? 'phone' : null;
    }
    if (p.kind === 'child') return loginNeeds(p.login ?? null);
    return null;
  }

  /** `who?`: the Central's name and words, the channel key, and the profiles in FR-021's order. `ticket` (optional, not
   * taken) names the device, for the waits shown. */
  who({ ticket } = {}) {
    const h = this.hub;
    const t = this.peek(ticket);
    const devId = t?.devId ?? null;
    // a child's seat on that session: mark who may take the child off the computer (b8's review)
    const seat = t && this.seats.get(devId);
    const parents = seat && seat.session === t.sess && seat.kind === 'child' ? this.parentsOf(seat.profile_id) : null;
    const order = { owner: 0, adult: 1, child: 2 };
    const profiles = [...h.profiles.values()]
      .map((p) => ({ p, needs: this.needsOf(p) }))
      .filter((x) => x.needs)
      .sort((a, b) => order[a.p.kind] - order[b.p.kind] || a.p.created_at - b.p.created_at)
      .map(({ p, needs }) => ({
        id: p.profile_id, kind: p.kind, name: p.name, avatar: p.avatar ?? null, needs,
        ...(devId && needs === 'password' ? this.locks.stateOf(p.profile_id, devId) ?? {} : {}),
        ...(parents?.includes(p.profile_id) ? { parent: true } : {}),
        // «Con mi móvil», whether that phone is online or not: the picker never tells who is connected (FR-130)
        ...(this.phoneable(p) ? { phone: true } : {}),
      }));
    return { hub: { name: h.name, words: h.words.join(' · ') }, key: this.pub, profiles };
  }

  // ---------------------------------------------------------------- entering (FR-022, FR-028, FR-044)

  /**
   * `enter{ticket, box}` → { ok: true } or { ok: false, code, left?, wait_s?, central? }. The box holds
   * {profile, password?}. The ticket is spent whatever happens.
   */
  async enter({ ticket, box }) {
    const t = this.take(ticket);
    if (!t) return { ok: false, code: 'ticket' };
    const pl = await this.openPayload(ticket, box);
    if (!pl || typeof pl.profile !== 'string' || (pl.password !== undefined && typeof pl.password !== 'string')) return { ok: false, code: 'ticket' };
    const p = this.hub.profiles.get(pl.profile);
    const needs = p ? this.needsOf(p) : null;
    if (!needs) return { ok: false, code: 'not-found' };
    if (needs === 'missing') return { ok: false, code: 'missing' };
    if (needs === 'phone') return { ok: false, code: 'phone' }; // no computer password: only by phone (FR-135)
    // A child seated on this browser leaves only with the parents (leaveChild, FR-061): never by picking someone else,
    // neither while the seat is live nor while it waits RESUME_MS for its tab to come back (a reload, a frame that
    // forgot its token: the Link thread's review of b97b9f2). Once it is gone (idle, the wait over), the picker is open.
    const cur = this.seats.get(t.devId);
    const holds = cur && (cur.session || this.mono() - cur.orphaned_at <= RESUME_MS);
    if (holds && cur.kind === 'child' && cur.profile_id !== p.profile_id) return { ok: false, code: 'child' };
    if (needs === 'none') {
      if (pl.password !== undefined && pl.password !== '') return { ok: false, code: 'wrong' };
      await this.seat(t.sess, p, { auto: p.kind === 'owner' && !p.login });
      return { ok: true };
    }
    if (!pl.password) return { ok: false, code: 'wrong' };
    const r = await this.tryPassword(p, t.devId, pl.password, p.login);
    if (!r.ok) return r;
    await this.seat(t.sess, p, {});
    return { ok: true };
  }

  /** One password check for (profile, device) under the limits, one derivation at a time on the Central. */
  tryPassword(p, devId, password, login) {
    return this.limited(p.profile_id, devId, () => checkLogin(password, login), { lockLine: p.profile_id });
  }

  /**
   * A check under FR-044's limits, keyed (key, device): counted and stored before it runs, undone on success. A device
   * that trips its window is recorded (`login.spray`) and, the second time in a day, suspended, whichever check
   * tripped it (a password or the parents' code, b8's review). `lockLine`: the profile a lock is about, for
   * `login.locked` (none for the parents' code: the kids' own steps cover it).
   */
  async limited(key, devId, check, { lockLine = null } = {}) {
    const b = await this.locks.before(key, devId);
    if (!b.ok) return { ok: false, code: 'locked', ...(b.central ? { central: true } : { wait_s: b.wait_s }) };
    let good;
    try {
      good = await this.kdf.run(check);
    } catch (e) {
      await this.locks.cancel(b.undo);
      return { ok: false, code: e?.code === 'busy' ? 'busy' : 'ticket' };
    }
    const r = await this.locks.settle(b.undo, good);
    if (good) return { ok: true };
    const h = this.hub;
    const actor = { t: 'device', device: devId, profile: null };
    if (r.locked && !r.spray && lockLine) await h.seclog.record({ kind: 'login.locked', actor, about: lockLine, outcome: 'denied' }).catch(() => {});
    if (r.spray) await h.seclog.record({ kind: 'login.spray', actor, about: null, ...(r.suspend ? { code: 'suspended' } : {}), outcome: 'denied' }).catch(() => {});
    if (r.suspend) await h.suspend(devId, { by: 'login-spray' });
    return { ok: false, code: r.locked ? 'locked' : 'wrong', ...(r.central ? { central: true } : r.locked ? { wait_s: r.wait_s } : { left: r.left }) };
  }

  /** Sit `p` on this session: the session's jobs stop, another session of this device loses its seat, a new token. */
  async seat(sess, p, { auto = false, resumeOf = null } = {}) {
    const h = this.hub;
    const devId = sess.device_id;
    this.cancelJobs(sess, 'aborted');
    const old = this.seats.get(devId);
    if (old && old.session && old.session !== sess) await this.say(old.session, 'taken');
    const token = randomBytes(32);
    const seat = {
      device_id: devId, profile_id: p.profile_id, kind: p.kind, session: sess,
      token_hash: toHex(await sha256(token)), prev_token_hash: resumeOf?.token_hash ?? null,
      last_active: this.mono(), auto,
    };
    this.seats.set(devId, seat);
    sess.seat = seat;
    // The owner decides whose the earlier things in this browser are (FR-082): their seat alone hears who is here, the
    // same names the picker shows anyone at the computer.
    const people = p.kind === 'owner'
      ? [...h.profiles.values()].filter((x) => (x.state ?? 'active') === 'active').slice(0, 32).map((x) => ({ id: x.profile_id, kind: x.kind, name: x.name }))
      : null;
    await sess.channel.send('ctl', {
      t: 'who.in', profile: { id: p.profile_id, kind: p.kind, name: p.name, avatar: p.avatar ?? null }, token: b64url(token),
      ...(auto ? { auto: true } : {}), ...(people ? { people } : {}),
    }).catch(() => {});
    await sess.channel.send('ctl', { t: 'caps', caps: await h.caps(sess.appVer) }).catch(() => {});
    if (p.kind === 'child') sess.channel.send('ctl', { t: 'policy.changed' }).catch(() => {});
    h.emit({ type: 'devices', devices: h.list() });
  }

  /** `resume{ticket, box}`, the box holding {token}: the orphaned seat of this device comes to this session. */
  async resume({ ticket, box }) {
    const t = this.take(ticket);
    if (!t) return { ok: false, code: 'ticket' };
    const pl = await this.openPayload(ticket, box);
    if (!pl || typeof pl.token !== 'string') return { ok: false, code: 'ticket' };
    let hash;
    try {
      hash = toHex(await sha256(b64urlDecode(pl.token, 32)));
    } catch {
      return { ok: false, code: 'ticket' };
    }
    const seat = this.seats.get(t.devId);
    const live = seat && !seat.session && this.mono() - seat.orphaned_at <= RESUME_MS;
    if (live && seat.token_hash === hash) {
      const p = this.hub.profiles.get(seat.profile_id);
      if (!p || !this.needsOf(p)) return { ok: false, code: 'not-found' };
      await this.seat(t.sess, p, { auto: seat.auto, resumeOf: seat });
      return { ok: true };
    }
    // the token of another device's seat: someone holds what is not theirs (recorded); a previous token of this device
    // (a retry after a lost who.in) is refused quietly
    const foreign = [...this.seats.values()].some((s) => s.device_id !== t.devId && (s.token_hash === hash || s.prev_token_hash === hash));
    if (foreign) await this.hub.seclog.record({ kind: 'seat.foreign', actor: { t: 'device', device: t.devId, profile: null }, about: null, outcome: 'denied' }).catch(() => {});
    return { ok: false, code: 'ticket' };
  }

  /**
   * `leave-child{ticket, box}`: a child leaves the shared computer only with the parents' exit code, or a parent's
   * computer password (FR-061). The box holds {code} or {parent, password}.
   */
  async leaveChild({ ticket, box }) {
    const t = this.take(ticket);
    if (!t) return { ok: false, code: 'ticket' };
    const pl = await this.openPayload(ticket, box);
    const seat = this.seats.get(t.devId);
    if (!pl || !seat || seat.session !== t.sess || seat.kind !== 'child') return { ok: false, code: 'ticket' };
    const h = this.hub;
    const policy = h.policyOf(seat.profile_id);
    let r;
    if (typeof pl.code === 'string') {
      const verifier = policy?.exit?.code_verifier;
      if (!verifier) return { ok: false, code: 'missing' };
      r = await this.tryCode(seat.profile_id, t.devId, pl.code, verifier);
    } else if (typeof pl.parent === 'string' && typeof pl.password === 'string') {
      const parents = this.parentsOf(seat.profile_id);
      const parent = h.profiles.get(pl.parent);
      if (!parent || !parents.includes(pl.parent) || parent.kind === 'child' || !parent.login || parent.login.kdf === 'none') return { ok: false, code: 'not-found' };
      r = await this.tryPassword(parent, t.devId, pl.password, parent.login);
    } else return { ok: false, code: 'ticket' };
    if (!r.ok) return r;
    await h.kidsLog.add({ what: 'kids-local-switch', profile: seat.profile_id, device: t.devId }).catch(() => {});
    await this.end(t.devId, 'left');
    return { ok: true };
  }

  // ---------------------------------------------------------------- one's phone (FR-130–FR-137)

  /** The owner or an active adult with a device of their own (not local, not a child's, not suspended) at PHONE_FROM. */
  phoneable(p) {
    if (!p || p.sealed === true || (p.kind !== 'owner' && p.kind !== 'adult') || (p.state ?? 'active') !== 'active') return false;
    // only a device whose frame said PHONE_FROM or later at its latest session can answer: the button is never offered
    // while no device of that person would hear the ask (it says nothing about who is connected now)
    return [...this.hub.devices.values()].some((d) => d.profile_id === p.profile_id && !d.local && !d.suspended && appVerAtLeast(d.app_ver ?? '', PHONE_FROM));
  }

  /**
   * `phone{ticket, box}` from the local page, the box holding {profile}: two digits for the computer to show, and an
   * ask to that person's own devices. → {ok: true, ask, code, exp} or {ok: false, code}. The ticket is spent.
   */
  async phone({ ticket, box }) {
    const t = this.take(ticket);
    if (!t) return { ok: false, code: 'ticket' };
    const pl = await this.openPayload(ticket, box);
    if (!pl || typeof pl.profile !== 'string') return { ok: false, code: 'ticket' };
    const p = this.hub.profiles.get(pl.profile);
    if (!this.phoneable(p)) return { ok: false, code: 'none' };
    const cur = this.seats.get(t.devId);
    const holds = cur && (cur.session || this.mono() - cur.orphaned_at <= RESUME_MS);
    if (holds && cur.kind === 'child') return { ok: false, code: 'child' }; // FR-061, as enter
    if ([...this.asks.values()].some((a) => a.devId === t.devId && !a.done)) return { ok: false, code: 'busy' };
    const m = this.mono();
    const times = (this.askTimes.get(p.profile_id) ?? []).filter((x) => m - x < ASK_WINDOW_MS);
    if (times.length >= ASKS_PER_WINDOW) return { ok: false, code: 'busy' };
    const locked = this.locks.stateOf(p.profile_id, t.devId);
    if (locked) return { ok: false, code: 'locked', ...locked };
    times.push(m);
    this.askTimes.set(p.profile_id, times);
    const ask = b64url(randomBytes(16));
    const rb = randomBytes(2);
    const r = ((rb[0] << 8) | rb[1]) % 90; // 10–99, never told to the phone (SC-015)
    const a = { ask, code: String(10 + r), profileId: p.profile_id, devId: t.devId, sess: t.sess, at: m, exp: this.hub.now() + ASK_MS, sent: new Set(), done: false };
    this.asks.set(ask, a);
    for (const s of this.hub.sessions.values()) await this.sendAsk(a, s);
    return { ok: true, ask, code: a.code, exp: a.exp };
  }

  /** Send an open ask to one session, if it is that person's own device at PHONE_FROM or later (FR-132, FR-137). */
  async sendAsk(a, sess) {
    if (a.done || a.sent.has(sess.device_id) || sess.state !== 'committed' || !appVerAtLeast(sess.appVer ?? '', PHONE_FROM)) return;
    const d = this.hub.devices.get(sess.device_id);
    if (!d || d.local || d.suspended || d.profile_id !== a.profileId) return;
    const computer = String(this.hub.devices.get(a.devId)?.name ?? 'el ordenador de la Central').slice(0, 32);
    a.sent.add(sess.device_id);
    await sess.channel.send('ctl', { t: 'seat.ask', ask: a.ask, computer, exp: a.exp }).catch(() => {});
  }

  /** A device's session came up: the open asks for its person reach it too (a phone opened within the minute). */
  async deviceUp(sess) {
    for (const a of this.asks.values()) await this.sendAsk(a, sess);
  }

  /** `seat.answer{ask, code}` from a device's session. Only that person's devices, once, within the minute. */
  async answer(sess, m) {
    const a = this.asks.get(m.ask);
    const d = this.hub.devices.get(sess.device_id);
    if (!a || a.done || !d || d.local || d.profile_id !== a.profileId || !a.sent.has(sess.device_id)) return;
    if (this.hub.now() > a.exp) return this.closeAsk(a, 'expired');
    const p = this.hub.profiles.get(a.profileId);
    // the computer's tab went: nothing to seat, and no try counted against that person
    if (!p || a.sess.state !== 'committed' || this.hub.sessions.get(a.devId) !== a.sess) return this.closeAsk(a, 'gone');
    const right = typeof m.code === 'string' && m.code === a.code;
    // under FR-044's limits for (profile, this computer): a wrong code or «No soy yo» is a failed try
    const r = await this.limited(a.profileId, a.devId, async () => right, { lockLine: a.profileId });
    if (r.ok) {
      await this.closeAsk(a, 'in');
      await this.seat(a.sess, p, {});
      return;
    }
    if (m.code === null) await this.denied(a.profileId, a.devId);
    await this.closeAsk(a, m.code === null ? 'denied' : r.code === 'locked' ? 'locked' : 'wrong');
  }

  /** «No soy yo»: twice in a day for a profile, a line in the security log (ids only, FR-134). */
  async denied(profileId, devId) {
    const day = new Date(this.hub.now()).toISOString().slice(0, 10);
    const x = this.denials.get(profileId);
    const n = x?.day === day ? x.n + 1 : 1;
    this.denials.set(profileId, { day, n });
    if (n === 2) await this.hub.seclog.record({ kind: 'login.phone.denied', actor: { t: 'device', device: devId, profile: null }, about: profileId, outcome: 'denied' }).catch(() => {});
  }

  /** The local page gave up waiting («Volver»): the ask ends, no try counted. */
  async cancelAsk(ask) {
    const a = this.asks.get(ask);
    if (a && !a.done) await this.closeAsk(a, 'cancelled');
  }

  /** End an ask: every device it reached puts the question away, and the local page is told how it ended. */
  async closeAsk(a, why) {
    if (a.done) return;
    a.done = true;
    this.asks.delete(a.ask);
    for (const devId of a.sent) await this.hub.sessions.get(devId)?.channel.send('ctl', { t: 'seat.done', ask: a.ask }).catch(() => {});
    this.hub.emit({ type: 'local-phone', ask: a.ask, ok: why === 'in', why });
    // the Central page's end of the local channel tells the local page that asked (pages/central/local-channel.js)
    try {
      this.onPhone?.({ ask: a.ask, ok: why === 'in', why });
    } catch {
      /* the page's problem */
    }
  }

  /** The parents' 6-digit code, under the same limits as a password, keyed apart from the child's own login. */
  tryCode(profileId, devId, code, verifier) {
    return this.limited(`exit-${profileId}`, devId, () => checkExitCode(code, verifier));
  }

  /** Who may take a child off the shared computer: the parents of that child's rules (owner by default). */
  parentsOf(childId) {
    return this.hub.policyOf(childId)?.sharing?.receive_from ?? [this.hub.ownerProfileId];
  }

  // ---------------------------------------------------------------- the seat's life (FR-024–FR-026, FR-029)

  /** `who.leave` from an owner's or an adult's seat. A child's goes through the local page (FR-061). */
  async leave(sess) {
    const seat = this.seats.get(sess.device_id);
    if (!seat || seat.session !== sess || seat.kind === 'child') return;
    await this.end(sess.device_id, 'left');
  }

  here(sess) {
    if (sess.seat && this.seats.get(sess.device_id) === sess.seat) sess.seat.last_active = this.mono();
  }

  /** A turn or a picture of this session counts as activity. */
  touch(sess) {
    this.here(sess);
  }

  cancelJobs(sess, code) {
    for (const j of sess.jobs.values()) j.cancel(Object.assign(new Error(code), { code }));
    sess.jobs.clear();
    this.hub.scheduler.abortDevice(sess.device_id, Object.assign(new Error(code), { code }));
  }

  async say(sess, why) {
    this.cancelJobs(sess, 'aborted');
    if (sess.seat) sess.seat = null;
    if (sess.state === 'committed') await sess.channel.send('ctl', { t: 'who.out', why }).catch(() => {});
  }

  /** End this device's seat. */
  async end(devId, why) {
    const seat = this.seats.get(devId);
    if (!seat) return;
    this.seats.delete(devId);
    if (seat.session) await this.say(seat.session, why);
    this.hub.emit({ type: 'devices', devices: this.hub.list() });
  }

  /** Every seat in `profileId` ends (its login changed or was removed, the profile was deleted): FR-025 `changed`. */
  async endProfile(profileId) {
    for (const [devId, s] of [...this.seats]) if (s.profile_id === profileId) await this.end(devId, 'changed');
  }

  /** The session of a seat closed or was superseded: the seat waits RESUME_MS for the channel to bring it back. */
  orphan(sess) {
    const seat = this.seats.get(sess.device_id);
    if (seat && seat.session === sess) {
      seat.session = null;
      seat.orphaned_at = this.mono();
    }
    sess.seat = null;
    if (sess.ticket) this.tickets.delete(sess.ticket);
  }

  /** Every few seconds: orphans past RESUME_MS go (`gone`), idle seats end (`idle`), old tickets go. */
  async sweep() {
    const m = this.mono();
    for (const [devId, s] of [...this.seats]) {
      if (!s.session && m - s.orphaned_at > RESUME_MS) this.seats.delete(devId);
      else if (s.session && m - s.last_active > (IDLE_MS[s.kind] ?? IDLE_MS.adult)) await this.end(devId, 'idle');
    }
    for (const [k, t] of [...this.tickets]) if (m - t.at > TICKET_MS) this.tickets.delete(k);
    for (const a of [...this.asks.values()]) if (this.hub.now() > a.exp) await this.closeAsk(a, 'expired');
  }

  /** A device was revoked or suspended: no seat, no ticket, no counts. */
  async forgetDevice(devId) {
    await this.end(devId, 'gone');
    for (const [k, t] of [...this.tickets]) if (t.devId === devId) this.tickets.delete(k);
    await this.locks.clearDevice(devId);
  }

  // ---------------------------------------------------------------- computer passwords at the Central (FR-042, FR-043)

  /**
   * The owner sets or changes the owner's or a child's computer password at the Central. `uvStrong`: the page verified
   * an owner assertion with a passkey that is not a `platform` passkey of this computer (welcome H-05). An adult's is
   * set by that adult from their phone (welcome `login.self`), never here.
   */
  async setLogin(profileId, password, { uvStrong = false } = {}) {
    const h = this.hub;
    if (!uvStrong) throw new LinkError('uv-required', 'Confirma con la passkey de tu móvil');
    const p = h.profiles.get(profileId);
    if (!p || p.kind === 'adult') throw new LinkError('not-found', 'no such profile');
    p.login = validateLogin(p.kind, password === null ? noPasswordLogin(h.now()) : await makeLogin(p.kind, password, { now: h.now() }));
    await this.changed(p, 'login.set');
  }

  /** The owner removes a profile's computer password (an adult's too: then that adult leaves the picker). */
  async removeLogin(profileId, { uvStrong = false } = {}) {
    const h = this.hub;
    if (!uvStrong) throw new LinkError('uv-required', 'Confirma con la passkey de tu móvil');
    const p = h.profiles.get(profileId);
    if (!p) throw new LinkError('not-found', 'no such profile');
    p.login = null;
    await this.changed(p, 'login.removed');
  }

  /** How a profile's computer password stands on this computer, for «Bloqueada tras N intentos · Desbloquear» (FR-111). */
  lockState(profileId) {
    return this.locks.profileState(profileId);
  }

  /** «Desbloquear» a profile on every device of this computer. */
  async unlock(profileId, { uvStrong = false } = {}) {
    if (!uvStrong) throw new LinkError('uv-required', 'Confirma con la passkey de tu móvil');
    await this.locks.unlockProfile(profileId);
    await this.locks.unlockProfile(`exit-${profileId}`);
  }

  async changed(p, kind) {
    const h = this.hub;
    await h.saveProfiles();
    await this.locks.clearProfile(p.profile_id);
    await this.endProfile(p.profile_id);
    await h.seclog.record({ kind, actor: { t: 'owner' }, about: p.profile_id, outcome: 'allowed' }).catch(() => {});
  }
}
