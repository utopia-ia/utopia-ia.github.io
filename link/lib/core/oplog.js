// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Profile op log (spec §21.6): sync of chats, memory, apps and settings
// between the devices of one profile, through the Central, which stores
// ciphertext only.
//
//   op     = {op_id, hlc, epoch, ct}                    (wire, JSON)
//   op_id  = device_id (32 raw bytes, SHA-256 of the device static) || u64be(counter)
//   ct     = nonce (12 random bytes) || AES-256-GCM(k_sync_P[epoch], nonce,
//              aad = "elffuss-link/v1/op" || profile_id (16) || op_id (40) || u32be(epoch)
//                    || u64be(hlc.t) || u16be(hlc.c),
//              canonical JSON {kind, object_id, body, provenance})
//   kind   ∈ chat.msg chat.meta chat.del mem.put mem.del app.put app.del setting.put (inside ct only)
//
// hlc travels in the clear (the Central orders nothing by it) but is in the
// AAD: whoever relays ops cannot change it to reorder last-writer-wins
// results. This extends the §21.6 AAD (SECURITY.md §10).
//
// k_sync is shared by every device of the profile, so nonces are random
// (96 bits) rather than derived from op_id: a device restored from a backup
// that reuses a counter must not reuse a (key, nonce) pair.
//
// Apply rules: chat messages are append-only by message id (on a conflicting
// duplicate the lowest stamp wins, so replicas agree); chat meta, memory,
// apps and settings are last-writer-wins by stamp = (hlc.t, hlc.c,
// device_id, op_id) with tombstones; an op is applied only to a replica of
// the profile it was decrypted for.

import { LinkError, b64url, b64urlDecode, concat, equalCT, readU32be, toHex, u16be, u32be, u64be } from './bytes.js';
import { aeadDecrypt, aeadEncrypt, randomBytes } from './primitives.js';
import { canonicalBytes, parseCanonical } from './canon.js';
import { checkWriteEpoch, profileIdBytes } from './profile-keys.js';
import { label } from './schedule.js';

export const OP_KINDS = Object.freeze(['chat.msg', 'chat.meta', 'chat.del', 'mem.put', 'mem.del', 'app.put', 'app.del', 'setting.put']);
export const OP_MAX = 256 * 1024; // bytes of ct (§21.6 cap)
const OP_ID_LEN = 40;
const OBJECT_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const ORIGINS = ['local', 'device', 'remote', 'library', 'shared'];
const proto = (why) => new LinkError('protocol', why);

// ---------------------------------------------------------------- ids, AAD, HLC

export function makeOpId(deviceId, counter) {
  if (!(deviceId instanceof Uint8Array) || deviceId.length !== 32) throw new LinkError('range', 'device id must be 32 bytes');
  return concat(deviceId, u64be(counter));
}

export function splitOpId(opId) {
  if (!(opId instanceof Uint8Array) || opId.length !== OP_ID_LEN) throw proto('op_id length');
  const hi = readU32be(opId, 32);
  const lo = readU32be(opId, 36);
  const counter = hi * 0x100000000 + lo;
  if (!Number.isSafeInteger(counter)) throw proto('counter');
  return { deviceId: opId.slice(0, 32), counter };
}

/** aad = "…/op" || profile_id || op_id || u32be(epoch) || u64be(hlc.t) || u16be(hlc.c) (fixed width). */
export function opAad(pidBytes, opId, epoch, hlc) {
  checkHlc(hlc);
  return concat(label('op'), pidBytes, opId, u32be(epoch), u64be(hlc.t), u16be(hlc.c));
}

function checkHlc(h) {
  if (!h || typeof h !== 'object' || Object.keys(h).length !== 2 || !Number.isSafeInteger(h.t) || h.t < 0 || !Number.isSafeInteger(h.c) || h.c < 0 || h.c > 0xffff) throw proto('hlc');
}

/** Hybrid logical clock: strictly increasing per device, merged on receipt. */
export class Hlc {
  constructor(state = { t: 0, c: 0 }) {
    this.t = state.t;
    this.c = state.c;
  }

  bump() {
    if (this.c >= 0xffff) {
      this.t += 1;
      this.c = 0;
    } else this.c += 1;
  }

  /** Stamp for a local event at wall time `wall` (ms). */
  send(wall) {
    if (wall > this.t) {
      this.t = wall;
      this.c = 0;
    } else this.bump();
    return { t: this.t, c: this.c };
  }

  /** Merge a remote stamp; the receipt is itself an event. */
  recv(r, wall) {
    checkHlc(r);
    const t = Math.max(this.t, r.t, wall);
    if (t === this.t && t === r.t) this.c = Math.max(this.c, r.c);
    else if (t === r.t) this.c = r.c;
    else if (t !== this.t) this.c = -1;
    this.t = t;
    if (this.c < 0) this.c = 0;
    else this.bump();
    return { t: this.t, c: this.c };
  }

  toJSON() {
    return { t: this.t, c: this.c };
  }
}

// ---------------------------------------------------------------- plaintext schema

function checkProvenance(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) throw proto('provenance');
  const allowed = { origin: 1, device_id: 1, hub_fp: 1, from_profile: 1 };
  for (const k of Object.keys(p)) if (!allowed[k]) throw proto(`provenance.${k}`);
  if (!ORIGINS.includes(p.origin)) throw proto('provenance.origin');
  for (const k of ['device_id', 'hub_fp', 'from_profile']) if (k in p && (typeof p[k] !== 'string' || p[k].length > 200)) throw proto(`provenance.${k}`);
}

function checkContent(o) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) throw proto('op content');
  const keys = Object.keys(o).sort().join(',');
  if (keys !== 'body,kind,object_id,provenance') throw proto('op fields');
  if (!OP_KINDS.includes(o.kind)) throw proto('op kind');
  if (typeof o.object_id !== 'string' || !OBJECT_ID.test(o.object_id)) throw proto('object_id');
  checkProvenance(o.provenance);
  if (o.kind === 'chat.msg' && !(o.body && typeof o.body === 'object' && typeof o.body.conv === 'string' && OBJECT_ID.test(o.body.conv))) throw proto('chat.msg needs body.conv');
}

/** Closed wire shape of an op; returns the decoded op_id and ct bytes. */
export function validateOpWire(op) {
  if (!op || typeof op !== 'object' || Array.isArray(op)) throw proto('op');
  if (Object.keys(op).sort().join(',') !== 'ct,epoch,hlc,op_id') throw proto('op fields');
  checkHlc(op.hlc);
  if (!Number.isSafeInteger(op.epoch) || op.epoch < 0 || op.epoch > 0xffffffff) throw proto('epoch');
  if (typeof op.op_id !== 'string' || typeof op.ct !== 'string') throw proto('op encoding');
  if (op.ct.length > Math.ceil((OP_MAX * 4) / 3)) throw new LinkError('too-long', 'op over 256 KiB');
  let opId;
  let ct;
  try {
    opId = b64urlDecode(op.op_id, OP_ID_LEN);
    ct = b64urlDecode(op.ct);
  } catch {
    throw proto('op encoding');
  }
  if (ct.length > OP_MAX) throw new LinkError('too-long', 'op over 256 KiB');
  if (ct.length < 12 + 16) throw proto('ct too short');
  return { opId, ct };
}

// ---------------------------------------------------------------- encrypt / decrypt

/**
 * Encrypt one op with the keyring of the writer's profile (`ring.epoch(e).sync`).
 * `epoch` defaults to the newest epoch the device holds. `testNonce` is for vectors only.
 */
export async function encryptOp(ring, { deviceId, counter, epoch = ring.current, hlc, kind, object_id, body, provenance }, { testNonce } = {}) {
  checkHlc(hlc);
  const content = { kind, object_id, body, provenance };
  checkContent(content);
  const plain = canonicalBytes(content);
  if (plain.length + 28 > OP_MAX) throw new LinkError('too-long', 'op over 256 KiB: send it through the file path');
  const opId = makeOpId(deviceId, counter);
  const k = ring.epoch(epoch);
  const nonce = testNonce ?? randomBytes(12);
  const ct = concat(nonce, await aeadEncrypt(k.sync, nonce, opAad(ring.profileIdBytes, opId, epoch, hlc), plain));
  return { op_id: b64url(opId), hlc: { t: hlc.t, c: hlc.c }, epoch, ct: b64url(ct) };
}

/**
 * Decrypt and validate one op for the keyring's profile. A ciphertext of
 * another profile, epoch or op_id fails authentication (`decrypt`); an
 * unknown epoch is `epoch-unknown`; anything outside the closed schema is
 * `protocol`.
 */
export async function decryptOp(ring, op) {
  const { opId, ct } = validateOpWire(op);
  const k = ring.epoch(op.epoch);
  const plain = await aeadDecrypt(k.sync, ct.subarray(0, 12), opAad(ring.profileIdBytes, opId, op.epoch, op.hlc), ct.subarray(12));
  let o;
  try {
    o = parseCanonical(plain, { maxLength: OP_MAX });
  } catch (e) {
    throw proto(e.message);
  }
  checkContent(o);
  const { deviceId, counter } = splitOpId(opId);
  return {
    op_id: op.op_id, profile_id: ring.profileId, device_id: b64url(deviceId), device_hex: toHex(deviceId), counter,
    hlc: { t: op.hlc.t, c: op.hlc.c }, epoch: op.epoch, kind: o.kind, object_id: o.object_id, body: o.body, provenance: o.provenance,
  };
}

// ---------------------------------------------------------------- apply (replica of one profile)

function stampOf(d) {
  return { t: d.hlc.t, c: d.hlc.c, dev: d.device_hex, id: d.op_id };
}

export function compareStamp(a, b) {
  if (a.t !== b.t) return a.t < b.t ? -1 : 1;
  if (a.c !== b.c) return a.c < b.c ? -1 : 1;
  if (a.dev !== b.dev) return a.dev < b.dev ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}

const FAMILY = { 'chat.meta': 'chat', 'chat.del': 'chat', 'mem.put': 'mem', 'mem.del': 'mem', 'app.put': 'app', 'app.del': 'app', 'setting.put': 'setting' };
const TOMB = new Set(['chat.del', 'mem.del', 'app.del']);

/** Local state of one profile's synced objects, rebuilt from decrypted ops. */
export class Replica {
  constructor(profileId) {
    profileIdBytes(profileId);
    this.profileId = profileId;
    this.seen = new Set();
    this.msgs = new Map(); // message id -> {conv, body, stamp}
    this.reg = new Map(); // family:object_id -> {value, tomb, stamp}
  }

  /** Returns 'applied', 'superseded' (older than what is there) or 'duplicate'. */
  apply(d) {
    if (d.profile_id !== this.profileId) throw new LinkError('not-found', 'op of another profile');
    if (this.seen.has(d.op_id)) return 'duplicate';
    this.seen.add(d.op_id);
    const stamp = stampOf(d);
    if (d.kind === 'chat.msg') {
      const cur = this.msgs.get(d.object_id);
      if (cur && compareStamp(stamp, cur.stamp) >= 0) return 'superseded';
      this.msgs.set(d.object_id, { conv: d.body.conv, body: d.body, stamp });
      return 'applied';
    }
    const key = `${FAMILY[d.kind]}:${d.object_id}`;
    const cur = this.reg.get(key);
    if (cur && compareStamp(stamp, cur.stamp) <= 0) return 'superseded';
    this.reg.set(key, { value: TOMB.has(d.kind) ? null : d.body, tomb: TOMB.has(d.kind), stamp });
    return 'applied';
  }

  /** Deterministic view: identical for any application order of the same ops. */
  view() {
    const out = { chats: {}, mem: {}, apps: {}, settings: {} };
    const keys = [...this.reg.keys()].sort();
    for (const k of keys) {
      const r = this.reg.get(k);
      if (r.tomb) continue;
      const [fam, ...rest] = k.split(':');
      const id = rest.join(':');
      if (fam === 'chat') out.chats[id] = { meta: r.value, messages: [] };
      else if (fam === 'mem') out.mem[id] = r.value;
      else if (fam === 'app') out.apps[id] = r.value;
      else out.settings[id] = r.value;
    }
    const msgs = [...this.msgs.entries()].sort((a, b) => compareStamp(a[1].stamp, b[1].stamp));
    for (const [id, m] of msgs) {
      const conv = this.reg.get(`chat:${m.conv}`);
      if (conv?.tomb && compareStamp(conv.stamp, m.stamp) > 0) continue; // deleted after it was written
      if (!out.chats[m.conv]) out.chats[m.conv] = { meta: null, messages: [] };
      out.chats[m.conv].messages.push({ id, body: m.body });
    }
    const sorted = {};
    for (const c of Object.keys(out.chats).sort()) sorted[c] = out.chats[c];
    out.chats = sorted;
    return out;
  }
}

// ---------------------------------------------------------------- Central log (ciphertext only)

/**
 * The Central's per-profile op log: assigns a sequence number per profile,
 * answers a repeated op_id with the same seq, refuses op_ids that do not
 * start with the sender's device_id, enforces the 256 KiB cap and
 * `epoch-stale`. It never decrypts.
 */
export class SyncLog {
  constructor({ maxOpsPerProfile = 200_000 } = {}) {
    this.max = maxOpsPerProfile;
    this.profiles = new Map(); // profile_id -> {seq, byId: Map(op_id -> seq), ops: [{seq, op}]}
  }

  log(profileId) {
    let p = this.profiles.get(profileId);
    if (!p) this.profiles.set(profileId, (p = { seq: 0, byId: new Map(), ops: [] }));
    return p;
  }

  /** `keys` is the profile's key state (profile-keys.js); `deviceId` the sender's 32 raw bytes, `deviceKey` its record id. */
  push({ keys, deviceId, deviceKey, ops }) {
    if (!Array.isArray(ops) || ops.length > 256) throw proto('ops');
    const p = this.log(keys.profile_id);
    const out = [];
    for (const op of ops) {
      const { opId } = validateOpWire(op);
      if (!equalCT(opId.subarray(0, 32), deviceId)) throw proto('op_id of another device');
      const known = p.byId.get(op.op_id);
      if (known !== undefined) {
        out.push({ op_id: op.op_id, seq: known });
        continue;
      }
      checkWriteEpoch(keys, deviceKey, op.epoch);
      if (p.ops.length >= this.max) throw new LinkError('quota', 'profile op log full');
      const seq = ++p.seq;
      p.byId.set(op.op_id, seq);
      p.ops.push({ seq, op });
      out.push({ op_id: op.op_id, seq });
    }
    return out;
  }

  /** Ops of `profileId` after `afterSeq`, in sequence order. */
  pull(profileId, afterSeq, max = 256) {
    const p = this.profiles.get(profileId);
    if (!p) return [];
    return p.ops.filter((x) => x.seq > afterSeq).slice(0, Math.min(max, 1024));
  }
}
