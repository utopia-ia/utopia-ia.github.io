// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Objects at rest of sealed profiles (data-model §Objects at rest):
//
//   Obj        = { v: 1, eid (8), rev (u64), n (12), ct }
//   ct         = AES-GCM(k_store[eid], n, aad = L('obj/v1') || u8(ns) || lv(db) || lv(store) || typedKey || eid || u64(rev),
//                        envelope(record))
//   typedKey   = u8(1) || UTF-8 (string) | u8(2) || f64be (number) | u8(3) || bytes (binary)          (red team C-20)
//
// Blob parts (pictures, video, audio): a random content key per part, wrapped as an Obj; the body as STREAM
// segments of core/seal.js, each segment its own record, the manifest last (D-13).
//
// SealedPart: what the Central writes for the parents (the kids' activity), sealed with hseal to each parent's
// current seal key, a key commitment so every parent reads the same text, and the hub's signature (C-18, C-22).

import { LinkError, concat, isBytes, utf8, wipe } from './bytes.js';
import { hopen, hseal } from './hseal.js';
import { decodeRecord, encodeRecord } from './person-envelope.js';
import { L, Reader, Writer, bad, lv, sameBytes, u16, u32, u64 } from './person-common.js';
import { aeadDecrypt, aeadEncrypt, getSubtle, importAesKey, randomBytes, sha256 } from './primitives.js';
import { decryptSegments, encryptSegments } from './seal.js';

export const NS = Object.freeze({ device: 1, central: 2 });

export function typedKey(key) {
  if (typeof key === 'string') return concat(Uint8Array.of(1), utf8(key));
  if (typeof key === 'number') {
    if (!Number.isFinite(key)) throw new LinkError('range', 'record key');
    const b = new Uint8Array(8);
    new DataView(b.buffer).setFloat64(0, key, false);
    return concat(Uint8Array.of(2), b);
  }
  if (isBytes(key)) return concat(Uint8Array.of(3), key);
  throw new LinkError('range', 'record key must be a string, a number or bytes');
}

function checkName(x, what) {
  if (typeof x !== 'string' || !/^[a-z0-9-]{1,32}$/.test(x)) throw new LinkError('range', what);
  return utf8(x);
}

export function objAad({ ns, db, store, key, eid, rev }) {
  if (ns !== NS.device && ns !== NS.central) throw new LinkError('range', 'namespace');
  if (!isBytes(eid) || eid.length !== 8) throw new LinkError('range', 'eid');
  return concat(L('obj/v1'), Uint8Array.of(ns), lv(checkName(db, 'db')), lv(checkName(store, 'store')), lv(typedKey(key)), eid, u64(rev));
}

/** Seal a record under an epoch's keys (from person-vault.epochKeys). */
export async function sealObj(keys, where, rev, record) {
  if (!Number.isSafeInteger(rev) || rev < 0) throw new LinkError('range', 'rev');
  const body = encodeRecord(record);
  const n = randomBytes(12);
  try {
    const ct = await aeadEncrypt(keys.store, n, objAad({ ...where, eid: keys.eid, rev }), body);
    return { v: 1, eid: keys.eid.slice(), rev, n, ct };
  } finally {
    wipe(body);
  }
}

/**
 * Open an Obj. `keysOf(eid)` returns that epoch's keys or null (an epoch this device never had). A rev below
 * `minRev` (the highest this reader has seen for this key in this session) is refused (C-17).
 */
export async function openObj(keysOf, where, obj, { minRev = 0 } = {}) {
  if (!obj || obj.v !== 1 || !isBytes(obj.eid) || obj.eid.length !== 8 || !isBytes(obj.n) || obj.n.length !== 12 || !isBytes(obj.ct)) throw bad('not an Obj');
  if (!Number.isSafeInteger(obj.rev) || obj.rev < minRev) throw bad('older revision');
  const keys = await keysOf(obj.eid);
  if (!keys) throw new LinkError('epoch-unknown', 'this device was never given that epoch');
  const body = await aeadDecrypt(keys.store, obj.n, objAad({ ...where, eid: obj.eid, rev: obj.rev }), obj.ct);
  try {
    return decodeRecord(body);
  } finally {
    wipe(body);
  }
}

// ---------------------------------------------------------------- blob parts

const SEG = 1 << 20;

/**
 * Seal binary content as a part: returns { manifest: Obj (holds the content key, size and segment count), segments:
 * [Uint8Array] }. The caller writes each segment as its own record, then the manifest last.
 */
export async function sealBlobPart(keys, where, rev, bytes, { segment = SEG } = {}) {
  if (!isBytes(bytes)) throw new LinkError('type', 'blob bytes');
  const dk = randomBytes(32);
  const itemId = randomBytes(16);
  try {
    const body = await encryptSegments(await importAesKey(dk), itemId, bytes, segment);
    const S = segment + 16;
    const segments = [];
    for (let o = 0; o < body.length; o += S) segments.push(body.slice(o, Math.min(body.length, o + S)));
    const manifest = await sealObj(keys, where, rev, { dk: dk.slice(), item: itemId, size: bytes.length, count: segments.length, segment });
    return { manifest, segments };
  } finally {
    wipe(dk);
  }
}

export async function openBlobPart(keysOf, where, manifest, segments) {
  const m = await openObj(keysOf, where, manifest);
  if (!(m.dk instanceof Uint8Array) || m.dk.length !== 32 || !(m.item instanceof Uint8Array) || segments.length !== m.count) throw bad('blob manifest');
  try {
    const out = await decryptSegments(await importAesKey(m.dk), m.item, concat(...segments), m.segment);
    if (out.length !== m.size) throw bad('blob size');
    return out;
  } finally {
    wipe(m.dk);
  }
}

// ---------------------------------------------------------------- SealedPart (the kids' activity)

const PART_MAX = 12 * 1024;

async function partHead({ childPid, day, part }) {
  return concat(L('day/v1'), childPid, u32(day), u16(part));
}

async function partSigned(p) {
  const w = new Writer();
  w.u8(1).raw(p.childPid, 16).u32(p.day).u16(p.part);
  w.list(p.to, 8, (x, t) => x.raw(t.pid, 16).raw(t.eid, 8).lv(t.w));
  w.raw(p.kc, 32).raw(p.n, 12).lv(p.ct, PART_MAX);
  return w.bytes();
}

/**
 * The Central seals one part of a child's day for the parents. `parents` = [{ pid, sealPub: { eid, ec, kem } }]
 * (each parent's CURRENT seal key, C-12). `sign(bytes)` is the hub's signing function (ECDSA P-256, 64 bytes).
 * Returns the part's bytes. The day key exists only inside this call.
 */
export async function sealPart({ childPid, day, part, parents, entries, sign }) {
  if (!Array.isArray(parents) || parents.length < 1 || parents.length > 4) throw new LinkError('range', 'parents');
  const dk = randomBytes(32);
  try {
    const head = await partHead({ childPid, day, part });
    const kc = await sha256(concat(L('day/kc/v1'), dk));
    const to = [];
    for (const p of parents) to.push({ pid: p.pid, eid: p.sealPub.eid, w: await hseal({ ec: p.sealPub.ec, kem: p.sealPub.kem }, dk, head) });
    const n = randomBytes(12);
    const body = encodeRecord(entries);
    const ct = await aeadEncrypt(await importAesKey(dk), n, concat(head, kc), body);
    wipe(body);
    const p = { childPid, day, part, to, kc, n, ct };
    const signed = await partSigned(p);
    if (signed.length + 64 > PART_MAX) throw new LinkError('range', 'part too large: start the next part'); // signature included
    return concat(signed, await sign(signed));
  } finally {
    wipe(dk);
  }
}

export function parsePart(bytes) {
  const r = new Reader(bytes);
  if (r.u8() !== 1) throw bad('part version');
  const p = { childPid: r.raw(16), day: r.u32(), part: r.u16() };
  p.to = r.list(8, (x) => ({ pid: x.raw(16), eid: x.raw(8), w: x.lv() }));
  p.kc = r.raw(32);
  p.n = r.raw(12);
  p.ct = r.lv(PART_MAX);
  p.signed = r.since(0);
  if (p.signed.length + 64 > PART_MAX) throw bad('part too large');
  p.sig = r.raw(64);
  r.end();
  return p;
}

/**
 * A parent opens a part: checks the hub's signature with the hub key the parent pinned, finds their own entry,
 * opens the day key with their seal key of that epoch, checks the key commitment, decrypts.
 */
export async function openPart(bytes, { myPid, sealOf, hubPub }) {
  const p = parsePart(bytes);
  const hk = await getSubtle().importKey('raw', hubPub, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  if (!(await getSubtle().verify({ name: 'ECDSA', hash: 'SHA-256' }, hk, p.sig, p.signed))) throw bad('not signed by this Central');
  const mine = p.to.find((t) => sameBytes(t.pid, myPid));
  if (!mine) throw new LinkError('not-found', 'not sealed to this parent');
  const seal = await sealOf(mine.eid);
  if (!seal) throw new LinkError('epoch-unknown', 'seal key of that epoch');
  const head = await partHead(p);
  const dk = await hopen(seal.priv, seal.pub, mine.w, head);
  try {
    if (!sameBytes(await sha256(concat(L('day/kc/v1'), dk)), p.kc)) throw bad('key commitment');
    const body = await aeadDecrypt(await importAesKey(dk), p.n, concat(head, p.kc), p.ct);
    return { day: p.day, part: p.part, entries: decodeRecord(body) };
  } finally {
    wipe(dk);
  }
}
