// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// The Central as its people's mailbox, and Central to Central (002 contracts/central-home.md). The Central's side of the
// words people.*, apart from hub.js. It is blind: envelopes come sealed from a device and go sealed to a device, and
// nothing here has a key that opens them.
//
//   in    another Central (proto/home-link.js) drops an envelope: it goes to the device if it is connected; if not it
//         waits here, and the device's own mb inbox is told, which wakes the phone
//   out   a device leaves an envelope here (people.out, kept on disk before the answer): it goes to the other Central;
//         if that one is off, to the same inbox at mb; if neither, again with waits for 7 days
//
// Only with the Centrals of `links`: each was connected by both owners, with their passkeys (proto/invites.js; the owner,
// 2026-12-28: «es un tema muy serio, el Central to Central»). This one calls no other, answers no other, and with none
// in the list it is not even registered at the relay. Everything else of its people goes through mb, as without a Central.
//
// The home keys (a P-256 static and an ML-KEM-768 pair of their own) are made the first time a device asks.

import { LinkError, b64url, b64urlDecode, concat, fromHex, toHex } from '../core/bytes.js';
import { MLKEM768 } from '../core/mlkem.js';
import { P256, getSubtle, randomBytes, sha256 } from '../core/primitives.js';
import { homeId } from '../core/rvhome.js';
import { Windows, createHome, createRouter, tabLimits, wire } from '../people/home/index.js';
import { inboxIdFromTok } from '../people/identity.js';
import { HomeLink, checkHome } from './home-link.js';
import { PEOPLE_FROM, appVerAtLeast } from './common.js';

const { OP, OWNER_OPS, R, WireError, decodeRequest } = wire;

export const PEOPLE_SCOPE = 'people.home';
export const INBOXES_PER_DEVICE = 4;
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** What one device may have waiting to go out, and what one session may ask. */
const OUT_ITEMS = 1000;
const OUT_BYTES = 32 << 20;
const ASKS_PER_MIN = 600;
/** An envelope that cannot be delivered is tried again after these waits, then every hour, for OUT_TTL. */
const RETRY_MS = [15_000, MIN, 5 * MIN, 20 * MIN, HOUR];
const OUT_TTL = 7 * DAY;
/** Another Central: requests a minute, and the answers «no» an hour after which it is not heard for an hour. */
const CALLS_PER_MIN = 600;
const NOS_PER_HOUR = 30;
const NO_DELAY_MS = 300; // a «no» takes the same whatever it was for
const MEET_TTL = 3 * DAY;
const MEETS = 20;
const LOST = 200;
/** Centrals this one may be connected with, and how long it says hello to one whose owner has not confirmed. */
export const MAX_HOMES = 20;
const HELLO_TTL = 7 * DAY;
/** What a device may do on its own inbox here: no push (mb has it) and no files. */
const HERE = new Set([...OWNER_OPS].filter((op) => op !== OP.PUSH_SET));
const CALLER_OPS = new Set([OP.DROP, OP.TAKE, OP.CARD_GET]);
const ASK_OPS = new Set([OP.TAKE, OP.CARD_GET]);
const te = new TextEncoder();
const td = new TextDecoder();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** What the sender knows an envelope by. */
const idOf = async (env) => (await sha256(env)).slice(0, 16);

/** Another Central as the wire names it, in bytes, with its id checked against its keys. */
async function homeOf(to) {
  return checkHome({ hid: b64urlDecode(to.hid, 32), static: b64urlDecode(to.static, 65), kem: b64urlDecode(to.kem, 1184) });
}

export class PeopleHome {
  /**
   * @param hub
   * @param o.store  async () => the store of people/home (IdbStore in the page): the inboxes, and what waits to go out
   * @param o.ws     (path) => WebSocket to mb.elffuss.com: '/v1/home', '/v1/to'
   * @param o.mb     people/transport-mb.js createMb(): for a Central that is off, and to wake this one's own devices
   * @param o.quota  async () => bytes this origin may store
   */
  constructor(hub, o = null) {
    this.hub = hub;
    this.o = o;
    this.inboxes = new Map(); // inbox hex -> { dev, fwd (b64 cap at mb) | null, told: the last seq mb was told }
    this.links = new Map(); // hid hex -> { home: {hid, static, kem} b64url, static: hex, name, central, at, met, hello }
    this.meets = []; // { id, link, name, central, hid?, at }
    this.lost = []; // { dev, id, how, at }: what a device has not heard yet
    this.out = new Map(); // key -> { dev, at, tries, next, to, hid, mb, size, id }
    this.conns = new WeakMap(); // session -> router connection
    this.busy = new Set(); // Centrals being written to now
    this.waking = new Map(); // inbox hex -> whether another envelope came meanwhile
    this.rates = new Windows(() => hub.now());
    this.saving = Promise.resolve();
    this.unsaved = false; // the last write failed
    this.up = false;
  }

  /** Off unless the page gave it a store and a way out (tests and older pages do not). */
  get able() {
    return !!this.o;
  }

  async load() {
    if (!this.able) return this;
    const s = (await this.hub.state.get('people-home')) ?? {};
    const now = this.hub.now();
    for (const [h, x] of Object.entries(s.inboxes ?? {})) if (this.hub.devices.has(x.dev)) this.inboxes.set(h, { dev: x.dev, fwd: x.fwd ?? null, told: x.told ?? 0 });
    for (const x of s.links ?? []) this.links.set(toHex(b64urlDecode(x.home.hid, 32)), { ...x, static: toHex(b64urlDecode(x.home.static, 65)) });
    this.meets = (s.meets ?? []).filter((m) => m.at > now - MEET_TTL);
    this.lost = (s.lost ?? []).filter((x) => x.at > now - OUT_TTL);
    if (await this.hub.keys.get('home')) await this.start();
    return this;
  }

  save() {
    const run = this.saving.then(() => this.hub.state.put('people-home', { inboxes: Object.fromEntries(this.inboxes), links: [...this.links.values()].map(({ static: _s, greeting: _g, ...x }) => x), meets: this.meets, lost: this.lost.slice(-LOST) }));
    this.saving = run.then(() => (this.unsaved = false), () => (this.unsaved = true)); // the timer writes it again
    return run;
  }

  // ------------------------------------------------------------------ the home itself

  /** The home's keys: never the Link static, never out of this browser. Made once. */
  async homeKeys() {
    let k = await this.hub.keys.get('home');
    if (!k) {
      const kw = await getSubtle().generateKey({ name: 'AES-KW', length: 256 }, false, ['wrapKey', 'unwrapKey']);
      const [stat, kem] = await Promise.all([P256.generate(), MLKEM768.generate()]);
      k = { static: stat, kw, kem: await MLKEM768.wrapPrivate(kw, kem.privateKey), kemPub: kem.publicKey };
      await this.hub.keys.put('home', k);
    }
    return { staticKey: k.static, kemKey: await MLKEM768.unwrapPrivate(k.kw, k.kem, { publicKey: k.kemPub }), kemPub: k.kemPub, hid: await homeId(k.static.publicKey, k.kemPub) };
  }

  /** Once: the inboxes read, what was waiting sent, and the registration at the relay if there is a Central to talk to. */
  start() {
    return (this.started ??= (async () => {
      const store = (this.store = await this.o.store());
      const quota = await this.o.quota?.().catch(() => 0);
      // no proof of work: only the devices of this Central open an inbox, and each only a few
      this.home = createHome({ store, now: () => this.hub.now(), limits: { ...tabLimits(quota || 256 << 20), fetchBytes: 300 << 10, pow: { open: 0 }, ...this.o.limits } });
      await this.home.load();
      this.router = createRouter(this.home);
      this.router.onUnwatched((h) => this.wake(h));
      this.home.onStored(({ inbox, notify }) => notify && !this.router.watched(inbox) && this.wake(inbox));
      for (const h of [...this.inboxes.keys()]) if (!this.home.has(h)) this.inboxes.delete(h);
      await this.loadOut();
      this.keys = await this.homeKeys();
      this.link = new HomeLink({
        ws: this.o.ws, keys: this.keys, now: () => this.hub.now(), serve: (who, b) => this.serve(who, b), admit: (who) => this.admit(who), ...this.o.link,
        onUp: (up) => {
          this.up = up;
          this.hub.emit({ type: 'people-home' });
          if (up) (this.hello(), this.kick(true)); // the network is back: now, not at the end of a wait
        },
      });
      if (this.links.size) this.link.start();
      this.timer = setInterval(() => this.tick(), 10 * MIN);
      this.timer.unref?.();
      for (const h of this.inboxes.keys()) this.wake(h);
      this.kick(true);
    })().catch((e) => {
      this.started = null; // a store that did not open: the next device that asks tries again
      throw e;
    }));
  }

  tick() {
    this.home.sweep().catch(() => {});
    this.rates.sweep();
    if (this.unsaved) this.save().catch(() => {});
    this.hello();
    this.kick();
  }

  /** The computer is back on the network, or awake: now, not at the end of a wait. */
  nudge() {
    this.link?.nudge();
    if (this.link) this.kick(true);
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    clearTimeout(this.kicker);
    this.link?.stop();
    this.sender?.then((s) => s.disconnect()).catch(() => {});
  }

  /** What the owner sees in Infraestructura: counts, never whose. `on`: there is a Central to talk to. */
  status() {
    return { on: this.links.size > 0, connected: this.up, waiting: this.link ? this.home.waiting() : 0, out: this.out.size };
  }

  // ------------------------------------------------------------------ the Centrals this one is connected with

  /** This Central as a person card, and another Central, names it: { hid, static, kem }, base64url. */
  async me() {
    await this.start();
    return { hid: b64url(this.keys.hid), static: b64url(this.keys.staticKey.publicKey), kem: b64url(this.keys.kemPub) };
  }

  /** For the Central's page. `met`: the other owner has confirmed too. */
  homes() {
    return [...this.links].map(([hid, { name, central, at, met }]) => ({ hid, name, central, at, met: !!met })).sort((a, b) => a.at - b.at);
  }

  /** The one the security log names by its id (base64url): it keeps no names, so one disconnected has none. */
  homeById(id) {
    return this.homes().find((x) => this.links.get(x.hid).home.hid === id) ?? null;
  }

  /**
   * The owner's yes, with their passkey (whoever calls has checked it). The other owner says the same at theirs: until
   * then that Central hangs up on this one, and messages go through mb.
   * @param o.met  the other one has already said yes
   */
  async connect({ home, name = '', central, met = false }) {
    if (!this.able) throw new LinkError('denied', 'this Central keeps no messages');
    await this.start();
    const to = await homeOf(home);
    if (this.isMe(to)) throw new LinkError('denied', 'it is this one');
    const h = toHex(to.hid);
    const old = this.links.get(h);
    if (!old && this.links.size >= MAX_HOMES) throw new LinkError('homes-full', 'too many Centrals');
    const mine = { home, static: toHex(to.static), name: name || (old?.name ?? ''), central, at: old?.at ?? this.hub.now(), met: met || !!old?.met, hello: true };
    this.links.set(h, mine);
    try {
      await this.save();
    } catch (e) {
      // what the owner is told did not happen has not happened
      if (this.links.get(h) === mine) old ? this.links.set(h, old) : this.links.delete(h);
      throw new LinkError('storage', 'the list was not written');
    }
    this.link.start();
    this.hello();
    this.hub.emit({ type: 'people-home' });
    return h;
  }

  /**
   * «Desconectar»: at once, with nothing asked of the other. What was waiting to go there takes the way of mb, and whoever
   * was to be met from there is not met. It ends now even when it cannot be written: then this rejects, once it is over.
   */
  async disconnect(hid, { uv = false } = {}) {
    if (!uv) throw new LinkError('uv-required', 'Confirma con tu passkey');
    const x = this.links.get(hid);
    if (!x) return;
    this.links.delete(hid);
    this.meets = this.meets.filter((m) => m.hid !== x.home.hid);
    this.link?.cut(hid, x.static);
    if (!this.links.size) this.link?.stop();
    const failed = await this.save().then(() => false, () => true);
    await this.hub.seclog.record({ kind: 'home.unlinked', actor: { t: 'owner' }, target: { t: 'home', home: x.home.hid }, outcome: 'allowed' });
    this.hub.emit({ type: 'people-home' });
    this.kick(true);
    if (failed) throw new LinkError('storage', 'Las dos Centrales ya no se hablan, pero este ordenador no ha podido apuntarlo. Mira si le queda espacio.');
  }

  /** A Central that has proved its key: only one of the list goes on. That it calls says its owner has confirmed. */
  admit(who) {
    const x = [...this.links.values()].find((l) => l.static === who);
    if (!x) return false;
    if (!x.met) {
      x.met = true;
      this.save().catch(() => {});
      this.hub.emit({ type: 'people-home' });
    }
    return true;
  }

  /** So that the other Central knows, without waiting for a message: once to each, tried again until it is there. */
  hello() {
    for (const [h, x] of this.links) {
      if (!x.hello || x.greeting || this.stopped || x.at < this.hub.now() - HELLO_TTL) continue;
      x.greeting = true;
      homeOf(x.home).then((to) => this.link.greet(to)).then(() => {
        delete x.hello;
        return this.links.get(h) === x ? this.save() : null;
      }).catch(() => {}).finally(() => delete x.greeting);
    }
  }

  // ------------------------------------------------------------------ who

  /** This session's device, if its messages may wait here: the owner's or an adult's; never a child's, a seat's, a node's. */
  deviceOf(sess) {
    const h = this.hub;
    if (!this.able || !sess || sess.node || sess.state !== 'committed' || h.sessions.get(sess.device_id) !== sess) return null;
    const d = h.devices.get(sess.device_id);
    return this.may(d) && appVerAtLeast(sess.appVer ?? '', PEOPLE_FROM) ? d : null;
  }

  may(d) {
    return !!d && !d.local && !d.suspended && ['owner', 'adult'].includes(this.hub.profiles.get(d.profile_id)?.kind);
  }

  withScope(sess, caps) {
    return this.deviceOf(sess) && !caps.scopes.includes(PEOPLE_SCOPE) ? { ...caps, scopes: [...caps.scopes, PEOPLE_SCOPE] } : caps;
  }

  /** The session of a device, if it may hear these words. */
  sessionOf(devId) {
    const s = this.hub.sessions.get(devId);
    return this.deviceOf(s) ? s : null;
  }

  say(sess, m) {
    try {
      return sess.channel.send('rpc', m).then(() => true, () => false);
    } catch {
      return Promise.resolve(false);
    }
  }

  // ------------------------------------------------------------------ a device's words

  async onRpc(sess, m) {
    const d = this.deviceOf(sess);
    const answer = (t, x) => this.say(sess, { t, cid: m.cid, ...x });
    const T = { 'people.home': 'people.at', 'people.own': 'people.re', 'people.ask': 'people.re', 'people.out': 'people.kept', 'people.fwd': 'people.kept' }[m.t];
    if (m.t === 'people.met') return d ? this.met(d, m.id) : undefined;
    if (!d) return answer(T, { ok: false, code: 'denied' });
    if (!this.rates.hit(`d|${d.device_id}`, ASKS_PER_MIN, MIN)) return answer(T, { ok: false, code: 'limit' });
    try {
      await this.start();
      if (m.t === 'people.home') return await answer(T, { ok: true, home: await this.me() });
      if (m.t === 'people.own') return await answer(T, { ok: true, b: b64url(await this.own(sess, d, b64urlDecode(m.b))) });
      if (m.t === 'people.ask') return await answer(T, { ok: true, b: b64url(await this.ask(d, await homeOf(m.to), b64urlDecode(m.b))) });
      if (m.t === 'people.fwd') await this.forwardTo(d, m);
      else await this.leave(d, m);
      return await answer(T, { ok: true });
    } catch (e) {
      const code = ['denied', 'limit', 'offline', 'full'].includes(e?.code) ? e.code : 'denied';
      return answer(T, { ok: false, code });
    }
  }

  /** One owner operation on an inbox of this very device. */
  async own(sess, d, b) {
    const m = decodeRequest(b);
    if (!HERE.has(m.op)) throw new LinkError('denied', 'operation');
    const h = toHex(await inboxIdFromTok(m.tok));
    const mine = this.inboxes.get(h);
    if (mine ? mine.dev !== d.device_id : m.op !== OP.OPEN) throw new LinkError('denied', 'inbox');
    if (!mine) {
      if ([...this.inboxes.values()].filter((x) => x.dev === d.device_id).length >= INBOXES_PER_DEVICE) throw new LinkError('full', 'inboxes');
      this.inboxes.set(h, { dev: d.device_id, fwd: null, told: 0 });
    }
    let conn = this.conns.get(sess);
    if (!conn) this.conns.set(sess, (conn = { watched: new Set(), send: (x) => void this.say(sess, { t: 'people.ev', b: b64url(x) }) }));
    let r;
    try {
      r = await this.router.handle('owner', b, conn, { ip: d.device_id });
    } finally {
      if (!mine && !this.home.has(h)) this.inboxes.delete(h);
    }
    if (m.op === OP.CLOSE && !r.no) this.inboxes.delete(h);
    if (!mine || m.op === OP.CLOSE) await this.save();
    return r.reply;
  }

  /** A `take` or `card.get` at another Central, or at this one: two people of one Central write to each other here. */
  async ask(d, to, b) {
    if (!ASK_OPS.has(decodeRequest(b).op) || !this.reaches(to)) throw new LinkError('denied', 'operation');
    return this.isMe(to) ? (await this.router.handle('sender', b, {}, { ip: d.device_id })).reply : this.link.call(to, b);
  }

  isMe(to) {
    return toHex(to.hid) === toHex(this.keys.hid);
  }

  /** This Central delivers to itself, and to the ones it is connected with. */
  reaches(to) {
    return this.isMe(to) || this.links.has(toHex(to.hid));
  }

  /** The cap that lets this Central leave the device's envelopes at its own mb inbox: the same inbox, no other. */
  async forwardTo(d, m) {
    const h = toHex(b64urlDecode(m.inbox, 16));
    const x = this.inboxes.get(h);
    if (x?.dev !== d.device_id) throw new LinkError('denied', 'inbox');
    x.fwd = b64url(b64urlDecode(m.cap, 16));
    await this.save();
    this.wake(h);
  }

  // ------------------------------------------------------------------ out

  /** An envelope for somebody else's Central: on disk here before the answer. */
  async leave(d, m) {
    const to = await homeOf(m.to);
    const b = b64urlDecode(m.b);
    const r = decodeRequest(b);
    if (r.op !== OP.DROP || !this.reaches(to)) throw new LinkError('denied', 'operation');
    const mine = [...this.out.values()].filter((x) => x.dev === d.device_id);
    if (mine.length >= OUT_ITEMS || mine.reduce((n, x) => n + x.size, 0) + b.length > OUT_BYTES) throw new LinkError('full', 'too much is waiting to go out');
    const id = b64url(await idOf(r.env));
    const key = `o/${toHex(randomBytes(16))}`;
    const at = this.hub.now();
    const x = { dev: d.device_id, at, to: m.to, mb: m.mb === true, id };
    const head = te.encode(JSON.stringify(x));
    await this.store.put(key, concat(Uint8Array.of(head.length >> 8, head.length & 255), head, b)).catch(() => {
      throw new LinkError('full', 'the store did not take it');
    });
    this.out.set(key, { ...x, hid: toHex(to.hid), size: b.length, tries: 0, next: 0 });
    this.kick();
  }

  async loadOut() {
    for (const key of await this.store.list('o/')) {
      const x = await this.readOut(key);
      if (x && this.hub.devices.has(x.dev)) this.out.set(key, { dev: x.dev, at: x.at, to: x.to, mb: x.mb, id: x.id, hid: toHex(b64urlDecode(x.to.hid)), size: x.b.length, tries: 0, next: 0 });
      else await this.store.del(key).catch(() => {});
    }
  }

  async readOut(key) {
    try {
      const v = await this.store.get(key);
      const n = (v[0] << 8) | v[1];
      return { ...JSON.parse(td.decode(v.subarray(2, 2 + n))), b: v.slice(2 + n) };
    } catch {
      return null;
    }
  }

  /** Send what is due, each Central in its own order. `all`: whatever its wait was. */
  kick(all = false) {
    if (this.stopped) return;
    clearTimeout(this.kicker);
    const now = this.hub.now();
    let soon = Infinity;
    for (const [, x] of this.out) {
      if (all) x.next = 0;
      if (x.next > now) soon = Math.min(soon, x.next - now);
      else if (!this.busy.has(x.hid)) void this.run(x.hid);
    }
    if (soon < Infinity) {
      this.kicker = setTimeout(() => this.kick(), Math.min(soon, 10 * MIN));
      this.kicker.unref?.();
    }
  }

  async run(hid) {
    this.busy.add(hid);
    try {
      for (;;) {
        const due = [...this.out].filter(([, x]) => x.hid === hid && x.next <= this.hub.now()).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due || this.stopped) break;
        const [key, x] = due;
        const how = await this.deliver(key, x).catch(() => null);
        if (!how && this.hub.now() - x.at < OUT_TTL) x.next = this.hub.now() + RETRY_MS[Math.min(x.tries++, RETRY_MS.length - 1)];
        else await this.gone(key, x, how ?? 'expired');
      }
    } finally {
      this.busy.delete(hid);
    }
    this.kick();
  }

  /** 'done', 'refused', or null: nobody could take it now. */
  async deliver(key, x) {
    const kept = await this.readOut(key);
    if (!kept) return 'expired';
    const to = await homeOf(x.to);
    let no = !this.reaches(to); // disconnected while this waited
    if (!no) try {
      const reply = this.isMe(to) ? (await this.router.handle('sender', kept.b, {}, { ip: x.dev })).reply : await this.link.call(to, kept.b);
      if (reply[0] === R.OK) return 'done';
      no = true;
    } catch {
      /* off, or it hung up */
    }
    if (x.mb) {
      const m = decodeRequest(kept.b);
      try {
        await (await this.mbSender()).drop(m.inbox, m.cap, m.env, { notify: m.notify === 1 });
        return 'done';
      } catch (e) {
        if (e.code !== 'no') return null;
      }
    }
    return no ? 'refused' : null;
  }

  async gone(key, x, how) {
    this.out.delete(key);
    await this.store.del(key).catch(() => {});
    if (how === 'done') return;
    // told now, or when it comes back: a message that will never arrive must not look sent
    const sess = this.sessionOf(x.dev);
    if (sess && (await this.say(sess, { t: 'people.lost', id: x.id, how }))) return;
    this.lost.push({ dev: x.dev, id: x.id, how, at: this.hub.now() });
    await this.save().catch(() => {});
  }

  /** The connection to mb this Central leaves envelopes on: one, opened when needed, opened again when mb closed it. */
  mbSender() {
    return (this.sender ??= this.o.mb.sender().then(
      (s) => ((s.onclose = () => (this.sender = null)), s),
      (e) => ((this.sender = null), Promise.reject(e)),
    ));
  }

  // ------------------------------------------------------------------ in

  /** A request of another Central. A throw ends its stream. */
  async serve(who, b) {
    const m = decodeRequest(b);
    if (!CALLER_OPS.has(m.op)) throw new WireError('operation');
    if (!this.rates.hit(`c|${who}`, CALLS_PER_MIN, MIN) || !this.rates.fits(`n|${who}`, NOS_PER_HOUR, HOUR)) throw new LinkError('limit', 'too much from that Central');
    const r = await this.router.handle('sender', b, {}, { ip: who });
    if (r.no) {
      this.rates.hit(`n|${who}`, NOS_PER_HOUR, HOUR);
      await sleep(this.o.noDelayMs ?? NO_DELAY_MS);
    }
    return r.reply;
  }

  /** Envelopes nobody took: the device's own mb inbox gets them too, and mb wakes the phone. It sees each once. */
  async wake(h) {
    const x = this.inboxes.get(h);
    if (!x?.fwd || this.stopped) return;
    if (this.waking.has(h)) return void this.waking.set(h, true);
    this.waking.set(h, false);
    try {
      while (!this.router.watched(h) && this.may(this.hub.devices.get(x.dev)) && this.inboxes.get(h) === x) {
        const it = await this.home.notifyAfter(h, x.told);
        if (!it) break;
        try {
          await (await this.mbSender()).drop(fromHex(h), b64urlDecode(x.fwd), it.env, { notify: true });
        } catch (e) {
          if (e.code !== 'no') return void setTimeout(() => this.wake(h), RETRY_MS[1]).unref?.(); // mb out of reach: later
          // mb refuses this one (its inbox was closed or is full): the envelope still waits here
        }
        x.told = it.seq;
        await this.save().catch(() => {});
      }
    } finally {
      const more = this.waking.get(h);
      this.waking.delete(h);
      if (more) void this.wake(h);
    }
  }

  // ------------------------------------------------------------------ sessions and devices

  /** What this device has not heard: messages that will not arrive, and people with a Central of their own to meet. */
  async deviceUp(sess) {
    const d = this.deviceOf(sess);
    if (!d) return;
    const mine = this.lost.filter((x) => x.dev === d.device_id);
    for (const x of mine) if (await this.say(sess, { t: 'people.lost', id: x.id, how: x.how })) this.lost.splice(this.lost.indexOf(x), 1);
    if (mine.length) await this.save();
    if (d.profile_id === this.hub.ownerProfileId) for (const m of this.openMeets()) await this.say(sess, this.meetWord(m));
  }

  sessionClosed(sess) {
    const conn = this.conns.get(sess);
    if (conn) this.router.unwatch(conn);
  }

  /** The device left the Central, or is a child's now: its inboxes and what it had waiting go. */
  async deviceGone(devId) {
    if (!this.able) return;
    const s = this.hub.sessions.get(devId);
    if (s) this.sessionClosed(s);
    const mine = [...this.inboxes].filter(([, x]) => x.dev === devId);
    for (const [h] of mine) {
      this.inboxes.delete(h);
      await this.home?.evict(h).catch(() => {});
    }
    for (const [key, x] of [...this.out]) if (x.dev === devId) (this.out.delete(key), await this.store.del(key).catch(() => {}));
    this.lost = this.lost.filter((x) => x.dev !== devId);
    if (mine.length) await this.save();
  }

  // ------------------------------------------------------------------ somebody with a Central of their own

  openMeets() {
    const from = this.hub.now() - MEET_TTL;
    return (this.meets = this.meets.filter((m) => m.at > from));
  }

  meetWord({ id, link, name, central, hid }) {
    return { t: 'people.meet', id, link, name, central, hid };
  }

  /**
   * Somebody invited here has their own Central, and the owner said «Conectar»: their contact invitation goes to the
   * owner's devices, whose Elffuss opens it as any other. Kept until one takes it, at most 3 days. `hid`: their Central.
   */
  async meet({ link, name, central, hid }) {
    const m = { id: b64url(randomBytes(16)), link, name, central, hid, at: this.hub.now() };
    this.meets = [...this.openMeets(), m].slice(-MEETS);
    await this.save();
    let told = 0;
    for (const d of this.hub.devices.values()) {
      const s = d.profile_id === this.hub.ownerProfileId ? this.sessionOf(d.device_id) : null;
      if (s && (await this.say(s, this.meetWord(m)))) told += 1;
    }
    return told;
  }

  async met(d, id) {
    if (d.profile_id !== this.hub.ownerProfileId) return;
    this.meets = this.meets.filter((m) => m.id !== id);
    await this.save();
  }
}
