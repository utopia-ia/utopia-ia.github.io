// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Client of mb (001 contracts/mailbox.md, 002 contracts/home.md and
// handle.md) for the chat, its service worker, and Node tests (Node 22+ has
// WebSocket and fetch). It moves bytes; the crypto is F1's (envelope, session,
// x3dh) and handle.js. mb is blind and untrusted: whatever comes out of it goes
// to envelope.open / session.openEnvelope, which drop anything not ours.
//
//   owner()    one WebSocket to /v1/own for this device's own inboxes (tok)
//   sender()   another WebSocket to /v1/send, never with a tok, never the
//              owner's connection (fanOut spreads drops in random order)
//   fetchOnce / ackOnce   POST /v1/fetch, /v1/ack for a service worker
//   handle*    the directory over HTTPS
//
// Each connection sends one request at a time and waits for its reply: the
// host caps the size of what it buffers, so a client never piles frames up.
// A connection that mb closed (a network change, a restart) opens again with
// reconnect(); an owner then watches its inboxes again. Proof of work uses
// the bits mb asks for now (GET /v1/pow), within MAX_CLIENT_BITS.

import { LinkError, b64url, b64urlDecode, concat, isBytes, u8, utf8 } from '../core/bytes.js';
import { canonicalBytes } from '../core/canon.js';
import { MLKEM768 } from '../core/mlkem.js';
import { P256, sha256 } from '../core/primitives.js';
import { checkId } from './common.js';
import { capHash, inboxIdFromTok } from './identity.js';
import { signKem, signSpk } from './x3dh.js';
import { HOST_RE, handleKeys, makeReq, newUpdateKey, openHandleEntry, sealHandleEntry, sealRequest, signHandleUpdate } from './handle.js';
import { POW_BITS, solvePow } from './home/pow.js';
import { BLOB_MAX, BLOB_READS_MAX, CAP, CHUNK, DEL, NO_QUIET, OP, blobClass, decodeReply, encodeRequest, isBlobClass } from './home/wire.js';

/** The device's state counter is required on every ack: a default of 0 would hide a restore (plan §6). */
function needCtr(c) {
  if (!Number.isSafeInteger(c) || c < 0) throw new LinkError('type', 'ack needs the state counter');
  return c;
}

export const MB_BASE = 'https://mb.elffuss.com';
export const MB_HOST = 'mb.elffuss.com';
/** The most proof of work a client does for mb (2^24 tries, the top of what an inbox can cost when mb's table is nearly full). */
export const MAX_CLIENT_BITS = 24;

export class MbError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'MbError';
    this.code = code;
  }
}

const EMPTY = new Uint8Array(0);

// ---------------------------------------------------------------- attachments

/**
 * The `blob` reference an `attach` body carries (F1b: opaque, 16–128 bytes):
 *   0x01 ‖ blob_id[16] ‖ read_tok[16] ‖ host (ASCII, ≤ 95)   = 34–128 bytes
 * Whoever holds the reference may read, so the read token rides inside; the
 * content key and the digest (SHA-256 of the ciphertext) travel beside it in
 * the attach body. Other version bytes are free for other hosts (a Central by
 * its home id).
 */
export const BLOB_REF_V1 = 1;
const BLOB_HOST_MAX = 128 - 33;

export function blobRef({ host, blobId, readTok }) {
  if (typeof host !== 'string' || host.length > BLOB_HOST_MAX || !HOST_RE.test(host)) throw new LinkError('schema', 'blob host');
  return concat(u8(BLOB_REF_V1), checkId(blobId, 'blob id'), checkId(readTok, 'read token'), utf8(host));
}

export function parseBlobRef(ref) {
  if (!isBytes(ref) || ref.length < 34 || ref.length > 128 || ref[0] !== BLOB_REF_V1) throw new LinkError('schema', 'blob reference');
  const host = String.fromCharCode(...ref.subarray(33)); // HOST_RE admits ASCII only
  if (!HOST_RE.test(host)) throw new LinkError('schema', 'blob host');
  return { host, blobId: ref.slice(1, 17), readTok: ref.slice(17, 33) };
}

class Conn {
  constructor(url, WS) {
    this.url = url;
    this.WS = WS;
    this.ws = null;
    this.pending = new Map(); // corr -> { op, resolve, reject }
    this.corr = 0;
    this.chain = Promise.resolve();
    this.ondeposit = null;
    this.onlive = null;
    this.onclose = null;
    this.closed = false;
    this.ended = false; // closed by us: never opens again
  }

  /** Open, or open again after mb closed the socket (resolves at once while it is open). */
  open() {
    if (this.ended) return Promise.reject(new MbError('down', 'closed'));
    if (this.opening && !this.closed) return this.opening;
    this.closed = false;
    this.gone = new Promise((r) => (this.markGone = r));
    this.opening = new Promise((resolve, reject) => {
      const ws = new this.WS(this.url);
      ws.binaryType = 'arraybuffer';
      this.ws = ws;
      ws.onopen = () => resolve(this);
      ws.onerror = () => reject(new MbError('down', 'mb unreachable'));
      ws.onclose = () => {
        if (this.ws !== ws) return;
        this.closed = true;
        reject(new MbError('down', 'mb closed'));
        for (const p of this.pending.values()) p.reject(new MbError('down', 'mb closed'));
        this.pending.clear();
        this.markGone();
        this.onclose?.();
      };
      ws.onmessage = (e) => {
        if (this.ws === ws) this.message(new Uint8Array(e.data));
      };
    });
    return this.opening;
  }

  message(b) {
    let m;
    try {
      m = decodeReply(b, (corr) => this.pending.get(corr)?.op);
    } catch {
      return; // not ours to understand: dropped
    }
    if (m.kind === 'deposit') return this.ondeposit?.(m);
    if (m.kind === 'live') return this.onlive?.(m);
    const p = this.pending.get(m.corr);
    if (!p) return;
    this.pending.delete(m.corr);
    if (m.kind === 'no') p.reject(new MbError('no', 'refused'));
    else p.resolve(m);
  }

  /** One request, after the previous one on this connection has its reply. */
  call(op, fields, { timeoutMs = 60_000 } = {}) {
    const run = this.chain.then(
      () =>
        new Promise((resolve, reject) => {
          if (this.closed || !this.ws || this.ws.readyState !== 1) return reject(new MbError('down', 'mb not open'));
          this.corr = (this.corr % 0xfffffffe) + 1;
          const corr = this.corr;
          // Encoded before anything waits: a request that does not encode leaves no pending reply or timer.
          const frame = encodeRequest(op, corr, fields);
          const t = setTimeout(() => {
            this.pending.delete(corr);
            reject(new MbError('timeout', 'mb did not answer'));
          }, timeoutMs);
          this.pending.set(corr, { op, resolve: (v) => (clearTimeout(t), resolve(v)), reject: (e) => (clearTimeout(t), reject(e)) });
          this.ws.send(frame);
        }),
    );
    this.chain = run.catch(() => {});
    return run;
  }

  /** Close; resolves once the closing handshake is over (at most `ms` later). */
  close(ms = 2000) {
    this.ended = true;
    this.closed = true;
    try {
      this.ws?.close();
    } catch {
      /* gone */
    }
    if (!this.gone) return Promise.resolve();
    let t;
    return Promise.race([this.gone, new Promise((r) => (t = setTimeout(r, ms)))]).finally(() => clearTimeout(t));
  }
}

function wsBase(base) {
  return base.replace(/^http/, 'ws').replace(/\/$/, '');
}

function subscriptionBytes(sub) {
  if (!sub) return EMPTY;
  const keys = sub.keys ?? sub;
  // PushSubscription.toJSON() gives base64url, sometimes padded; the home wants it canonical.
  const norm = (s) => b64url(b64urlDecode(String(s).replace(/=+$/, '')));
  return canonicalBytes({ endpoint: sub.endpoint, p256dh: norm(keys.p256dh), auth: norm(keys.auth) });
}

// ---------------------------------------------------------------- owner side

/**
 * Run `op(proof)` with a proof of work at the host's bits; if the host
 * refuses and now asks for more (its table passed a step while we worked),
 * once more at the new bits. `bits` given by the caller: that, and no retry.
 */
async function withPow(kind, ctx, bits, pow, op) {
  let b = bits ?? within((await pow())[kind]);
  for (let i = 0; ; i++) {
    try {
      return await op(await solvePow(kind, ctx, b));
    } catch (e) {
      if (e.code !== 'no' || bits !== undefined || i) throw e;
      const nb = within((await pow(true))[kind]);
      if (nb <= b) throw e;
      b = nb;
    }
  }
}

/** Bits the host asks for, if a device does that much work (MAX_CLIENT_BITS). */
function within(bits) {
  if (bits > MAX_CLIENT_BITS) throw new MbError('pow', 'mb asks for more work than a device does');
  return bits;
}

const defaultPow = async () => POW_BITS;

export class MbOwner {
  constructor(conn, pow = defaultPow) {
    this.conn = conn;
    this.pow = pow;
  }

  set ondeposit(fn) {
    this.conn.ondeposit = (m) => fn({ inboxId: m.inbox, seq: m.seq, envelope: m.env });
  }

  /**
   * Live envelopes (message.js LIVE_ONLY: typing, presence) for a watched inbox: fn({
   * inboxId, envelope }). Open with session.receiveMessage({ …, live: true });
   * nothing stores them and nothing comes again.
   */
  set onlive(fn) {
    this.conn.onlive = (m) => fn({ inboxId: m.inbox, envelope: m.env });
  }

  /** fn() when mb closes the connection: reconnect(), then watch the inboxes again. */
  set onclose(fn) {
    this.conn.onclose = fn;
  }

  /** Open the connection again after mb closed it. */
  async reconnect() {
    await this.conn.open();
  }

  /**
   * Open this device's inbox (`tok`, 32 secret bytes), creating it when missing
   * with a proof of work. `created` true when the device expected an inbox
   * means a wiped mailbox: register caps, prekeys and push again.
   */
  async open(tok, { create = true, bits } = {}) {
    let r;
    try {
      r = await this.conn.call(OP.OPEN, { tok, pow: EMPTY });
    } catch (e) {
      if (e.code !== 'no' || !create) throw e;
      r = await withPow('open', await inboxIdFromTok(tok), bits, this.pow, (pow) => this.conn.call(OP.OPEN, { tok, pow }));
    }
    return { created: r.created === 1, pending: r.pending, stateCtr: r.state_ctr };
  }

  /** `forward`: the cap given to this device's own Central (no 1/8 share, wider windows); never with `single` or `request`. */
  async capsAdd(tok, cap, { single = false, request = false, forward = false, exp = 0 } = {}) {
    const flags = (single ? CAP.SINGLE : 0) | (request ? CAP.REQUEST : 0) | (forward ? CAP.FORWARD : 0);
    await this.conn.call(OP.CAPS_ADD, { tok, cap_h: await capHash(cap), flags, exp });
  }

  /** mode 'forget' (later drops get no) or 'blackhole' (blocking: accepted and discarded). */
  async capsDel(tok, cap, mode = 'forget') {
    await this.conn.call(OP.CAPS_DEL, { tok, cap_h: await capHash(cap), mode: mode === 'blackhole' ? DEL.BLACKHOLE : DEL.FORGET });
  }

  /** Envelopes after `after`: [{ seq, envelope }]. */
  async fetch(tok, after = 0, max = 200) {
    const r = await this.conn.call(OP.FETCH, { tok, after, max });
    return r.items.map((i) => ({ seq: i.seq, envelope: i.env }));
  }

  /** Ack up to `upto` with the device's state counter (required: the home keeps the highest, plan §6). */
  async ack(tok, upto, stateCtr) {
    await this.conn.call(OP.ACK, { tok, upto, state_ctr: needCtr(stateCtr) });
  }

  /** Deposits for this inbox arrive on `ondeposit`, and live envelopes on `onlive`, while the connection is open; no push meanwhile. */
  async watch(tok) {
    await this.conn.call(OP.WATCH, { tok });
  }

  /** `sub` = PushSubscription.toJSON() (or { endpoint, p256dh, auth }), null to remove; quiet = { start, end } minutes UTC. */
  async pushSet(tok, sub, quiet = null) {
    await this.conn.call(OP.PUSH_SET, { tok, sub: subscriptionBytes(sub), quiet_start: quiet ? quiet.start : NO_QUIET, quiet_end: quiet ? quiet.end : NO_QUIET });
  }

  async spkPut(tok, spk) {
    await this.conn.call(OP.SPK_PUT, { tok, ...spk });
  }

  /** Returns how many one-time prekeys the inbox holds now. */
  async opkPut(tok, opks) {
    return (await this.conn.call(OP.OPK_PUT, { tok, opks })).stored;
  }

  async cardPut(tok, card, { maxReads = 3, exp }) {
    await this.conn.call(OP.CARD_PUT, { tok, card, max_reads: maxReads, exp });
  }

  async close(tok) {
    await this.conn.call(OP.CLOSE, { tok });
  }

  /** Resolves when the connection is closed. */
  disconnect() {
    return this.conn.close();
  }
}

// ---------------------------------------------------------------- sender side

export class MbSender {
  constructor(conn, host = null, pow = defaultPow) {
    this.conn = conn;
    this.host = host;
    this.pow = pow;
  }

  set onclose(fn) {
    this.conn.onclose = fn;
  }

  /** Open the connection again after mb closed it. */
  async reconnect() {
    await this.conn.open();
  }

  /** Drop one sealed envelope; resolves with its id once a home stored it (✓). */
  async drop(inboxId, cap, envelope, { notify = false } = {}) {
    return (await this.conn.call(OP.DROP, { inbox: inboxId, cap, notify: notify ? 1 : 0, env: envelope })).id;
  }

  /**
   * One live envelope (session.sendMessage({ …, live: true }), LIVE_ENV bytes):
   * it reaches the device only if it watches its inbox right now. Resolving
   * says the home took it, never that it arrived. Send these on a sender of
   * their own (createMb().sender()), never the one that carries drops: live
   * frames have their own window per address, and past it mb closes the socket.
   */
  async live(inboxId, cap, envelope) {
    await this.conn.call(OP.LIVE, { inbox: inboxId, cap, env: envelope });
  }

  /** The prekey bundle of a device, in the shape x3dh.verifyBundle checks (add nothing, check everything). */
  async take(inboxId, cap, deviceId) {
    const r = await this.conn.call(OP.TAKE, { inbox: inboxId, cap });
    const b = { suite: r.suite, device_id: deviceId, spk_id: r.spk_id, spk_pub: r.spk_pub, spk_sig: r.spk_sig };
    if (r.suite === 2) Object.assign(b, { kem_id: r.kem_id, kem_pub: r.kem_pub, kem_sig: r.kem_sig });
    if (r.has_opk === 1) Object.assign(b, { opk_id: r.opk_id, opk_pub: r.opk_pub });
    return b;
  }

  async cardGet(inboxId, cap) {
    return (await this.conn.call(OP.CARD_GET, { inbox: inboxId, cap })).card;
  }

  /**
   * Store a ciphertext (chunked), padded with zeros to its size class: the
   * home learns the class, not the length, which travels in the encrypted
   * attach. `devices`: the recipient devices that will read it (3 reads
   * each, at most BLOB_READS_MAX). Returns { blobId, readTok, ref, size }
   * where `ref` is attach.blob and `size` the class.
   */
  async blobPut(inboxId, cap, bytes, { devices = 1, maxReads = 3 * devices } = {}) {
    const size = blobClass(bytes.length);
    if (size === null) throw new LinkError('range', `a blob holds at most ${BLOB_MAX} bytes`);
    if (!Number.isInteger(maxReads) || maxReads < 1 || maxReads > BLOB_READS_MAX) throw new LinkError('range', `a blob allows 1 to ${BLOB_READS_MAX} reads`);
    const padded = size === bytes.length ? bytes : concat(bytes, new Uint8Array(size - bytes.length));
    const r = await this.conn.call(OP.BLOB_PUT, { inbox: inboxId, cap, max_reads: maxReads, size });
    for (let o = 0; o < size; o += CHUNK) await this.conn.call(OP.BLOB_CHUNK, { blob: r.blob, up_tok: r.up_tok, offset: o, data: padded.subarray(o, o + CHUNK) });
    return { blobId: r.blob, readTok: r.read_tok, ref: this.host ? blobRef({ host: this.host, blobId: r.blob, readTok: r.read_tok }) : null, size };
  }

  /** Read an attachment by its attach.blob reference. Only from this host: a reference never makes the client connect elsewhere. */
  async blobGetRef(ref, opts) {
    const r = parseBlobRef(ref);
    if (r.host !== this.host) throw new MbError('host', 'the attachment is on another host');
    return this.blobGet(r.blobId, r.readTok, opts);
  }

  /**
   * The blob's bytes, padded to their class; `length` (the attach knows it)
   * cuts the padding off. The host is not trusted with sizes: the size it
   * states must be a class (the class of `length` when given) and stay the
   * same, and each chunk must be exactly as long as asked, so a host cannot
   * keep a reader downloading.
   */
  async blobGet(blobId, readTok, { length } = {}) {
    const want = length === undefined ? null : blobClass(length);
    if (length !== undefined && want === null) throw new LinkError('range', 'attachment length');
    const parts = [];
    let size = null;
    for (let o = 0; size === null || o < size; ) {
      const r = await this.conn.call(OP.BLOB_GET, { blob: blobId, read_tok: readTok, offset: o, len: CHUNK });
      if (size === null && (!isBlobClass(r.size) || (want !== null && r.size !== want))) throw new MbError('size', 'the host states a size the attachment does not have');
      if (size !== null && r.size !== size) throw new MbError('size', 'the host changed the size');
      size = r.size;
      if (r.data.length !== Math.min(CHUNK, size - o)) throw new MbError('size', 'a chunk of the wrong length');
      parts.push(r.data);
      o += r.data.length;
    }
    const all = concat(...parts);
    return length === undefined ? all : all.subarray(0, length);
  }

  /** A request into a handle's request inbox: the proof of work is bound to the inbox and the envelope. */
  async requestDrop(inboxId, cap, envelope, { bits } = {}) {
    const id = (await sha256(envelope)).slice(0, 16);
    return withPow('request', concat(inboxId, id), bits, this.pow, async (pow) => (await this.conn.call(OP.REQ_DROP, { inbox: inboxId, cap, pow, env: envelope })).id);
  }

  /** Resolves when the connection is closed. */
  disconnect() {
    return this.conn.close();
  }
}

/**
 * The mb inbox a person card names, for this mb only. `card`: verifyPersonCard's
 * fields; `mb`: createMb() (or anything with its `host`, such as a sender).
 * Returns the inbox (16 bytes) only when card.home.mb.host is `mb.host`, else
 * null. A device or Central never connects to a host a card names: a contact
 * could name a server they run, to learn the address of everyone who writes
 * to them, or a host inside the writer's own network. A drop to a card's mb
 * inbox, in any fan-out, takes the inbox from here and goes through this mb.
 */
export function cardMbInbox(card, mb) {
  const named = card?.home?.mb;
  if (!named || typeof mb?.host !== 'string' || named.host !== mb.host) return null;
  return b64urlDecode(named.inbox, 16);
}

/**
 * Send several drops in random order with small random gaps (001: spreading a
 * fan-out makes bursts of equal sizes harder to read). items = [{ inboxId, cap,
 * envelope, notify }]; an inbox a person card names comes from cardMbInbox.
 * Resolves with [{ item, id } | { item, error }].
 */
export async function fanOut(sender, items, { gapMs = 150, random = Math.random } = {}) {
  const order = items.map((item) => ({ item, k: random() })).sort((a, b) => a.k - b.k);
  const out = [];
  for (const { item } of order) {
    try {
      out.push({ item, id: await sender.drop(item.inboxId, item.cap, item.envelope, { notify: item.notify }) });
    } catch (error) {
      out.push({ item, error });
    }
    if (gapMs > 0) await new Promise((r) => setTimeout(r, Math.floor(random() * gapMs)));
  }
  return out;
}

// ---------------------------------------------------------------- the host

export function createMb({ base = MB_BASE, WebSocketImpl = globalThis.WebSocket, fetchImpl = (...a) => globalThis.fetch(...a) } = {}) {
  const ws = wsBase(base);
  const host = new URL(base).host;
  let powCache = null; // { bits, at }

  async function connect(path) {
    const c = new Conn(`${ws}${path}`, WebSocketImpl);
    await c.open();
    return c;
  }

  async function post(path, frame) {
    const r = await fetchImpl(`${base}${path}`, { method: 'POST', body: frame });
    if (r.status !== 200) throw new MbError('http', `mb answered ${r.status}`);
    const m = decodeReply(new Uint8Array(await r.arrayBuffer()), () => frame[0]);
    if (m.kind === 'no') throw new MbError('no', 'refused');
    return m;
  }

  async function getJson(path) {
    const r = await fetchImpl(`${base}${path}`);
    if (r.status === 404) return null;
    if (r.status !== 200) throw new MbError('http', `mb answered ${r.status}`);
    return r.json();
  }

  /**
   * The bits mb asks for now, per kind (cached 10 minutes; `fresh` asks
   * again). A value that is not a whole number of bits is ignored; one above
   * MAX_CLIENT_BITS is refused: the device does not spin for minutes.
   */
  async function powBits(fresh = false) {
    if (fresh || !powCache || Date.now() - powCache.at > 600_000) {
      const got = (await getJson('/v1/pow')) ?? {};
      const bits = { ...POW_BITS };
      for (const k of Object.keys(POW_BITS)) if (Number.isInteger(got[k]) && got[k] >= 0) bits[k] = got[k];
      powCache = { bits, at: Date.now() };
    }
    return powCache.bits;
  }

  async function sendJson(method, path, body) {
    const r = await fetchImpl(`${base}${path}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    await r.arrayBuffer().catch(() => null);
    return r.status;
  }

  return {
    base,
    host,
    owner: async () => new MbOwner(await connect('/v1/own'), powBits),
    sender: async () => new MbSender(await connect('/v1/send'), host, powBits),

    /** Service worker: one batch after a push. */
    async fetchOnce(tok, after = 0, max = 200) {
      const r = await post('/v1/fetch', encodeRequest(OP.FETCH, 1, { tok, after, max }));
      return r.items.map((i) => ({ seq: i.seq, envelope: i.env }));
    },
    async ackOnce(tok, upto, stateCtr) {
      await post('/v1/ack', encodeRequest(OP.ACK, 1, { tok, upto, state_ctr: needCtr(stateCtr) }));
    },

    /** applicationServerKey for pushManager.subscribe. */
    async vapidKey() {
      return b64urlDecode((await getJson('/v1/vapid')).key, 65);
    },
    powBits,

    /** PUT a record: 'created' or 'taken' (in use, or deleted and still held for its owner). */
    async handlePut({ lookup, encCard, updPub, pow }) {
      const s = await sendJson('PUT', '/v1/handle', { lookup: b64url(lookup), enc_card: b64url(encCard), upd_pub: b64url(updPub), pow: b64url(pow) });
      if (s === 201) return 'created';
      if (s === 409) return 'taken';
      throw new MbError(s === 429 ? 'limit' : s === 503 ? 'full' : 'http', `mb answered ${s}`);
    },
    async handleGet(lookup) {
      const r = await getJson(`/v1/handle/${b64url(lookup)}`);
      return r ? b64urlDecode(r.enc_card) : null;
    },
    /** POST an update or a delete. A lookup with no record is 'refused', like a bad signature. */
    async handlePost(lookup, { op, encCard = null, ts, sig }) {
      const s = await sendJson('POST', `/v1/handle/${b64url(lookup)}`, { op, ...(encCard ? { enc_card: b64url(encCard) } : {}), ts, sig: b64url(sig) });
      if (s !== 200) throw new MbError(s === 429 ? 'limit' : s === 503 ? 'full' : 'refused', `mb answered ${s}`);
    },
  };
}

// ---------------------------------------------------------------- with F1

/**
 * One device's prekeys (001 §Sessions): a signed prekey, in suite 2 the signed
 * ML-KEM-768 key, and `count` one-time prekeys. `spk` and `opks` go to mb;
 * `secret` stays on the device (session.acceptSession needs it).
 */
export async function makePrekeys({ ik, deviceId, suite = 2, spkId = 1, kemId = 1, firstOpkId = 1, count = 20 }) {
  const spkPair = await P256.generate();
  const spk = { suite, spk_id: spkId, spk_pub: spkPair.publicKey, spk_sig: await signSpk(ik, deviceId, spkId, spkPair.publicKey) };
  let kemPriv = null;
  if (suite === 2) {
    const k = await MLKEM768.generate();
    kemPriv = k.privateKey;
    Object.assign(spk, { kem_id: kemId, kem_pub: k.publicKey, kem_sig: await signKem(ik, deviceId, kemId, k.publicKey) });
  }
  const opks = [];
  const opk = new Map();
  for (let i = 0; i < count; i++) {
    const p = await P256.generate();
    opks.push({ id: firstOpkId + i, pub: p.publicKey });
    opk.set(firstOpkId + i, p.privateKey);
  }
  return { spk, opks, secret: { spkPair, opk, kemPriv, kemId: suite === 2 ? kemId : null } };
}

export async function publishPrekeys(owner, tok, pk) {
  await owner.spkPut(tok, pk.spk);
  return owner.opkPut(tok, pk.opks);
}

/**
 * The request inbox of a handle: open it (tok), register its request cap, and
 * return the `req` object the directory record carries. `key` = handle.newRequestKey().
 */
export async function openRequestInbox(owner, { tok, cap, key, host = MB_HOST }) {
  await owner.open(tok);
  await owner.capsAdd(tok, cap, { request: true });
  return makeReq({ host, inbox: await inboxIdFromTok(tok), cap, pub: key.dkPub, kem: key.kemPub });
}

/** Register a handle. Returns { handle, lookup, upd } (keep upd.pkcs8 to update or delete later). */
export async function registerHandle(mb, { handle, ik, ikPub, card, req, bits }) {
  const k = await handleKeys(handle);
  const upd = await newUpdateKey();
  const encCard = await sealHandleEntry({ handle: k.handle, ik, ikPub, card, req });
  const pow = await solvePow('handle', concat(k.lookup, upd.publicKey, await sha256(encCard)), bits ?? within((await mb.powBits()).handle));
  const r = await mb.handlePut({ lookup: k.lookup, encCard, updPub: upd.publicKey, pow });
  if (r === 'taken') throw new MbError('taken', 'that user is taken: pick other digits');
  return { handle: k.handle, lookup: k.lookup, upd };
}

/**
 * Look a handle up: the opened record, or null if nobody has it. `notBefore`:
 * the ts of the newest record of this handle seen before (keep it with the
 * contact); an older record throws 'stale'.
 */
export async function lookupHandle(mb, handle, { notBefore = 0 } = {}) {
  const k = await handleKeys(handle);
  const encCard = await mb.handleGet(k.lookup);
  return encCard ? openHandleEntry(k.handle, encCard, { notBefore }) : null;
}

/**
 * Replace the record. On a tombstone, brings the record back. To renew, use
 * renewHandle, which also keeps the request inbox alive.
 */
export async function updateHandle(mb, { handle, upd, ik, ikPub, card, req, ts }) {
  const k = await handleKeys(handle);
  const encCard = await sealHandleEntry({ handle: k.handle, ik, ikPub, card, req, ts });
  const sig = await signHandleUpdate(upd, { lookup: k.lookup, op: 'update', encCard, ts });
  await mb.handlePost(k.lookup, { op: 'update', encCard, ts, sig });
}

/**
 * Renew the record (the directory makes one nobody updated for
 * HANDLE_TTL_DAYS a tombstone; renew at least monthly) and its request inbox
 * with it: opening it with the same tok, cap and key keeps it alive (mb drops
 * an inbox its owner has not touched for 180 days) and registers its cap again
 * if mb had dropped it. Returns the req the record now carries.
 */
export async function renewHandle(mb, owner, { handle, upd, ik, ikPub, card, tok, cap, key, host = MB_HOST, ts }) {
  const req = await openRequestInbox(owner, { tok, cap, key, host });
  await updateHandle(mb, { handle, upd, ik, ikPub, card, req, ts });
  return req;
}

/**
 * Delete the record. `requestInbox` = { owner, tok }: its request inbox is
 * closed too, so whoever looked the handle up before can no longer send
 * requests (pass it, unless the inbox stays for a new handle). A new handle
 * gets a new request inbox and cap.
 */
export async function deleteHandle(mb, { handle, upd, ts, requestInbox = null }) {
  const k = await handleKeys(handle);
  const sig = await signHandleUpdate(upd, { lookup: k.lookup, op: 'delete', ts });
  await mb.handlePost(k.lookup, { op: 'delete', ts, sig });
  if (requestInbox) await requestInbox.owner.close(requestInbox.tok);
}

/**
 * Send `payload` (F1b's request content, opaque here) to a looked-up handle.
 * Resolves with { id, envelope }. Keep `envelope` in the outbox until this
 * resolves: a retry passes it back (`envelope`) and gets the same id, where a
 * fresh seal would be a second request.
 */
export async function sendRequest(sender, { entry, ik, ikPub, payload, envelope, bits }) {
  // The request inbox is at req.host: never dropped at another host that happens to be connected.
  if (entry.req.host !== sender.host) throw new MbError('host', 'the request inbox is on another host');
  const env = envelope ?? (await sealRequest({ req: entry.req, ik, ikPub, payload })).envelope;
  return { id: await sender.requestDrop(entry.req.inbox, entry.req.cap, env, { bits }), envelope: env };
}
