// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// The vault of a sealed profile (spec 001-central-welcome-sealed, data-model v2, contracts/vault-format.md).
//
//   Vault  = u32(len Outer) || Outer || lv32(RingCt) || Sig(64)
//   RingCt = nonce || AES-GCM(VK, Ring, aad = L('ring/v1') || SHA-256(Outer))        whole Outer authenticated (C-03)
//   Sig    = ECDSA-P256(sig_P, L('vault/v1') || SHA-256(Outer) || SHA-256(RingCt))     checkable without VK (H-02)
//
// What a device of the person checks, which is the only check that counts against the owner (threat model):
//   - the signature with the pinned sig_pub, or a new generation signed by the previous one (sig_prev);
//   - prev_h links to the version it saw, and ver goes up;
//   - after opening the ring: the ring repeats the Outer's identity fields; the Outer's unlock wraps match the ring's
//     authoritative unlock keys one for one; seal_pub is the current epoch's; creds_pub are the ring's creds.
// Any failure is LinkError('person-invalid') or ('decrypt'), never a repair.
//
// Rotation (C-01): anything that removes or may expose a secret gives a new VK (g + 1), a new sig_P, a new epoch and
// new seal keys, wrapped to every unlock key in the ring with none of their secrets present. Epochs are never
// dropped (D-04): the ring keeps the newest MAX_FULL_EPOCHS, older ones move to the archive, which is re-encrypted
// under each new VK.

import { LinkError, concat, isBytes, wipe } from './bytes.js';
import { EC_PUB, KEM_PUB } from './hseal.js';
import { MLKEM768 } from './mlkem.js';
import { L, Reader, Writer, bad, hexOf, i16, sameBytes, u32 } from './person-common.js';
import { openUnlockKey, openVaultKey, typeCode, typeName, wrapVaultKey, EC_W_MAX, EC_W_MIN, PRF_SALT } from './person-unlock.js';
import { AES_KEY_ALG, HMAC_KEY_ALG, aeadDecrypt, aeadEncrypt, getSubtle, hkdf, hkdfToKey, importAesKey, randomBytes, sha256 } from './primitives.js';

export const KINDS = Object.freeze(['owner', 'adult', 'child']);
export const LIMITS = Object.freeze({
  vault: 160 * 1024,
  ring: 96 * 1024,
  unlock: 14,
  prfPerCred: 2,
  creds: 8,
  devices: 32,
  fullEpochs: 16,
  parents: 4,
  pendingAdd: 4,
  credId: 1023,
  spki: 550,
  name: 64,
  people: 8 * 1024,
});
const MAGIC = Uint8Array.of(0x45, 0x46, 0x56, 0x31); // 'EFV1'
const ZERO32 = new Uint8Array(32);

const kindCode = (k) => {
  const i = KINDS.indexOf(k);
  if (i < 0) throw new LinkError('range', 'kind');
  return i + 1;
};
const kindName = (c) => {
  const k = KINDS[c - 1];
  if (!k) throw bad('kind');
  return k;
};

// ---------------------------------------------------------------- binary layout

/** An unlock wrap: hseal of the 32-byte VK = 65 + 1088 + 32 + 16 bytes. */
const W_LEN = 65 + 1088 + 32 + 16;

/** A parent entry is the parent's own seal_pub, with nothing wrapped (ec_w empty); every other entry has its ec_w. */
function readEcW(x, t) {
  return t === 'parent' ? x.lv(0) : x.lv(EC_W_MAX, EC_W_MIN);
}

/** A prf entry's salt (C-23, v2.3): 32 bytes right after ec_w, for a prf entry only. */
function readSalt(x, t, into) {
  if (t === 'prf') into.salt = x.raw(PRF_SALT);
  return into;
}

function writeSalt(x, k) {
  if (k.t === 'prf') x.raw(k.salt, PRF_SALT);
}

function readBool(x) {
  const b = x.u8();
  if (b > 1) throw bad('flag');
  return b === 1;
}

/**
 * How a key came in, as the device that added it says (78's second pass): at sealing, at once with three words of the
 * sheet, at once approved on a second device, or after the wait (H-09). It is for display: every other device can
 * show «Se ha añadido una llave desde "<aparato>"» whatever the path. It proves nothing by itself.
 */
export const VIA = Object.freeze(['sealing', 'sheet-words', 'second-device', 'waited']);
const viaCode = (v) => {
  const i = VIA.indexOf(v);
  if (i < 0) throw new LinkError('range', 'via');
  return i + 1;
};
const viaName = (c) => {
  const v = VIA[c - 1];
  if (!v) throw bad('via');
  return v;
};

function writeUnlockKey(x, k) {
  x.u8(typeCode(k.t)).lv(k.id, LIMITS.credId).raw(k.ec_pub, EC_PUB).raw(k.ek, KEM_PUB).lv(k.ec_w, EC_W_MAX);
  writeSalt(x, k);
  x.u32(k.made_day);
  x.opt(k.list, (y, v) => y.u8(v));
  x.opt(k.transports ?? null, (y, v) => y.u8(v)); // bitmask of the transports seen, for display (P-04)
  x.opt(k.added ?? null, (y, a) => y.raw(a.by, 32).u8(viaCode(a.via)));
}

function readUnlockKey(x) {
  const t = typeName(x.u8());
  const k = readSalt(x, t, { t, id: x.lv(LIMITS.credId, 1), ec_pub: x.raw(EC_PUB), ek: x.raw(KEM_PUB), ec_w: readEcW(x, t) });
  k.made_day = x.u32();
  k.list = x.opt((y) => y.u8());
  k.transports = x.opt((y) => y.u8());
  k.added = x.opt((y) => ({ by: y.raw(32), via: viaName(y.u8()) }));
  return k;
}

function writeOuter(o) {
  const w = new Writer();
  w.raw(MAGIC).raw(o.personId, 16).raw(o.lineageId, 16).u8(kindCode(o.kind)).u32(o.ver).u32(o.g).raw(o.sigPub, 65);
  w.opt(o.sigPrev, (x, v) => x.raw(v, 64));
  w.raw(o.prevH, 32);
  w.list(o.unlock, LIMITS.unlock, (x, u) => {
    x.u8(typeCode(u.t)).lv(u.id, LIMITS.credId).lv(u.ec_w, EC_W_MAX);
    writeSalt(x, u);
    x.raw(u.w, W_LEN);
  });
  w.raw(o.sealPub.eid, 8).raw(o.sealPub.ec, EC_PUB).raw(o.sealPub.kem, KEM_PUB);
  w.list(o.credsPub, LIMITS.creds, (x, c) => x.lv(c.id, LIMITS.credId).i16(c.alg).lv(c.spki, LIMITS.spki));
  w.u32(o.madeDay);
  return w.bytes();
}


function readOuter(b) {
  const r = new Reader(b);
  if (!sameBytes(r.raw(4), MAGIC)) throw bad('magic');
  const o = { personId: r.raw(16), lineageId: r.raw(16), kind: kindName(r.u8()), ver: r.u32(), g: r.u32(), sigPub: r.raw(65) };
  o.sigPrev = r.opt((x) => x.raw(64));
  o.prevH = r.raw(32);
  o.unlock = r.list(LIMITS.unlock, (x) => {
    const t = typeName(x.u8());
    const u = readSalt(x, t, { t, id: x.lv(LIMITS.credId, 1), ec_w: readEcW(x, t) });
    u.w = x.raw(W_LEN);
    return u;
  });
  o.sealPub = { eid: r.raw(8), ec: r.raw(EC_PUB), kem: r.raw(KEM_PUB) };
  o.credsPub = r.list(LIMITS.creds, (x) => ({ id: x.lv(LIMITS.credId, 1), alg: x.i16(), spki: x.lv(LIMITS.spki, 1) }));
  o.madeDay = r.u32();
  r.end();
  if (o.g < 1) throw bad('generation');
  if (o.sigPub[0] !== 4 || o.sealPub.ec[0] !== 4) throw bad('point encoding');
  return o;
}

function writeRing(g) {
  const w = new Writer();
  w.u8(1).raw(g.personId, 16).raw(g.lineageId, 16).u8(kindCode(g.kind)).u32(g.ver).u32(g.g).u32(g.cutG).raw(g.home, 32).u32(g.madeDay);
  w.opt(g.pending, (x, p) => {
    x.u32(p.until).raw(p.by, 32).list(p.add, LIMITS.pendingAdd, writeUnlockKey);
    x.list(p.drop, LIMITS.unlock, (y, d) => y.u8(typeCode(d.t)).lv(d.id, LIMITS.credId).raw(d.ec_pub, EC_PUB));
    x.u8(p.rotate ? 1 : 0);
  });
  w.lv(g.sigPriv, 300);
  w.list(g.unlockKeys, LIMITS.unlock, writeUnlockKey);
  w.list(g.creds, LIMITS.creds, (x, c) => x.lv(c.id, LIMITS.credId).i16(c.alg).lv(c.spki, LIMITS.spki).u8(c.be ? 1 : 0).raw(c.aaguid, 16).u32(c.added_day).raw(c.added_by, 32));
  w.list16(g.devices, LIMITS.devices, (x, d) => {
    x.raw(d.device_id, 32).lv(new TextEncoder().encode(d.name), LIMITS.name).raw(d.since_eid, 8);
    x.opt(d.gone_eid, (y, v) => y.raw(v, 8));
  });
  w.list(g.epochs, LIMITS.fullEpochs, (x, e) => x.raw(e.eid, 8).u32(e.made_day).raw(e.root, 32).lv(e.seal_ec, 300).raw(e.seal_kem, 64));
  w.opt(g.archive, (x, a) => x.raw(a.address, 32).raw(a.h, 32).u16(a.count));
  w.opt(g.people, (x, p) => x.lv(p, LIMITS.people));
  return w.bytes();
}

function readRing(b) {
  const r = new Reader(b);
  if (r.u8() !== 1) throw bad('ring version');
  const g = { personId: r.raw(16), lineageId: r.raw(16), kind: kindName(r.u8()), ver: r.u32(), g: r.u32(), cutG: r.u32(), home: r.raw(32), madeDay: r.u32() };
  if (g.cutG > g.g || g.cutG < 1) throw bad('cut_g');
  g.pending = r.opt((x) => {
    const p = { until: x.u32(), by: x.raw(32), add: x.list(LIMITS.pendingAdd, readUnlockKey) };
    p.drop = x.list(LIMITS.unlock, (y) => ({ t: typeName(y.u8()), id: y.lv(LIMITS.credId, 1), ec_pub: y.raw(EC_PUB) }));
    p.rotate = readBool(x);
    return p;
  });
  g.sigPriv = r.lv(300, 32);
  g.unlockKeys = r.list(LIMITS.unlock, readUnlockKey);
  g.creds = r.list(LIMITS.creds, (x) => ({ id: x.lv(LIMITS.credId, 1), alg: x.i16(), spki: x.lv(LIMITS.spki, 1), be: readBool(x), aaguid: x.raw(16), added_day: x.u32(), added_by: x.raw(32) }));
  g.devices = r.list16(LIMITS.devices, (x) => {
    const d = { device_id: x.raw(32), name: new TextDecoder('utf-8', { fatal: true }).decode(x.lv(LIMITS.name)), since_eid: x.raw(8) };
    d.gone_eid = x.opt((y) => y.raw(8));
    return d;
  });
  g.epochs = r.list(LIMITS.fullEpochs, (x) => ({ eid: x.raw(8), made_day: x.u32(), root: x.raw(32), seal_ec: x.lv(300, 32), seal_kem: x.raw(64) }));
  g.archive = r.opt((x) => ({ address: x.raw(32), h: x.raw(32), count: x.u16() }));
  g.people = r.opt((x) => x.lv(LIMITS.people));
  r.end();
  if (g.epochs.length < 1) throw bad('no epoch');
  return g;
}

/** The outer part and the ring as bytes (vectors; and tests that play a device which misbehaves). */
export const encodeOuter = writeOuter;
export const encodeRing = writeRing;

/**
 * Seal and sign an outer part and a ring exactly as given, with none of buildVault's consistency rules. A device of
 * the person that holds the ring could always do this; the checks that count are openRing()'s, on the reading
 * device. `signWith` is the PKCS#8 that signs (the ring's own key by default).
 */
export async function assembleUnchecked(outer, ring, vk, { signWith = ring.sigPriv } = {}) {
  const outerBytes = writeOuter(outer);
  const ringBytes = writeRing(ring);
  const n = randomBytes(12);
  const ringCt = concat(n, await aeadEncrypt(await importAesKey(vk), n, await ringAad(outerBytes), ringBytes));
  return joinVault(outerBytes, ringCt, await sigSign(signWith, await sigData(outerBytes, ringCt)));
}

/** Split a vault's bytes. Checks shape and limits only; nothing about trust. */
export function parseVault(bytes) {
  if (!isBytes(bytes) || bytes.length > LIMITS.vault) throw bad('vault size');
  const r = new Reader(bytes);
  const outerBytes = r.lv32(LIMITS.vault);
  const ringCt = r.lv32(LIMITS.ring + 28);
  const sig = r.raw(64);
  r.end();
  return { outer: readOuter(outerBytes), outerBytes, ringCt, sig };
}

function joinVault(outerBytes, ringCt, sig) {
  const out = concat(u32(outerBytes.length), outerBytes, u32(ringCt.length), ringCt, sig);
  if (out.length > LIMITS.vault) throw new LinkError('range', 'vault too large');
  return out;
}

// ---------------------------------------------------------------- keys

// ECDSA signatures are low-S only (78's review, finding 4): (r, s) and (r, n - s) both verify, so without this rule
// anyone could re-encode a signature without any key. The chain no longer depends on it either (vaultId).
const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const HALF_N = N >> 1n;
const bigOf = (b) => b.reduce((a, x) => (a << 8n) | BigInt(x), 0n);
function be32(n) {
  const out = new Uint8Array(32);
  for (let i = 31; i >= 0; i--, n >>= 8n) out[i] = Number(n & 0xffn);
  return out;
}

async function sigSign(pkcs8, data) {
  const k = await getSubtle().importKey('pkcs8', pkcs8, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = new Uint8Array(await getSubtle().sign({ name: 'ECDSA', hash: 'SHA-256' }, k, data));
  const s = bigOf(sig.subarray(32));
  if (s > HALF_N) sig.set(be32(N - s), 32);
  return sig;
}

async function sigVerify(pub, sig, data) {
  if (!isBytes(sig) || sig.length !== 64 || bigOf(sig.subarray(32)) > HALF_N) return false;
  try {
    const k = await getSubtle().importKey('raw', pub, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    return await getSubtle().verify({ name: 'ECDSA', hash: 'SHA-256' }, k, sig, data);
  } catch {
    return false;
  }
}

async function newSigKey() {
  const kp = await getSubtle().generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  return {
    pub: new Uint8Array(await getSubtle().exportKey('raw', kp.publicKey)),
    pkcs8: new Uint8Array(await getSubtle().exportKey('pkcs8', kp.privateKey)),
  };
}

async function sigPubOf(pkcs8) {
  const k = await getSubtle().importKey('pkcs8', pkcs8, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
  const j = await getSubtle().exportKey('jwk', k);
  const pk = await getSubtle().importKey('jwk', { kty: 'EC', crv: 'P-256', x: j.x, y: j.y }, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify']);
  return new Uint8Array(await getSubtle().exportKey('raw', pk));
}

/** A new epoch: random root, random hybrid seal keys (the P-256 half as PKCS#8, the ML-KEM half as its seed). */
export async function newEpoch(day) {
  const ec = await getSubtle().generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  return {
    eid: randomBytes(8),
    made_day: day,
    root: randomBytes(32),
    seal_ec: new Uint8Array(await getSubtle().exportKey('pkcs8', ec.privateKey)),
    seal_kem: randomBytes(64),
  };
}

/** The public seal key of an epoch, recomputed from its private parts (FR-024: never trusted from outside). */
export async function sealPubOf(epoch) {
  const k = await getSubtle().importKey('pkcs8', epoch.seal_ec, { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const j = await getSubtle().exportKey('jwk', k);
  const pk = await getSubtle().importKey('jwk', { kty: 'EC', crv: 'P-256', x: j.x, y: j.y }, { name: 'ECDH', namedCurve: 'P-256' }, true, []);
  const kem = await MLKEM768.derive(epoch.seal_kem);
  const out = { eid: epoch.eid.slice(), ec: new Uint8Array(await getSubtle().exportKey('raw', pk)), kem: kem.publicKey };
  kem.privateKey.wipe?.();
  return out;
}

/** The private seal key of an epoch: { ec: ECDH CryptoKey (non-extractable), kem: ML-KEM private key }. */
export async function sealPrivOf(epoch) {
  const ec = await getSubtle().importKey('pkcs8', epoch.seal_ec, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const kem = await MLKEM768.derive(epoch.seal_kem);
  return { ec, kem: kem.privateKey };
}

/** The data keys of an epoch, all non-extractable (data-model §The ring; the device copy keeps exactly these). */
export async function epochKeys(epoch, personId) {
  const info = (x) => concat(L(x), epoch.eid);
  const [store, name, index] = await Promise.all([
    hkdfToKey(epoch.root, { salt: personId, info: info('store/v1') }, AES_KEY_ALG, ['encrypt', 'decrypt']),
    hkdfToKey(epoch.root, { salt: personId, info: info('name/v1') }, HMAC_KEY_ALG, ['sign', 'verify']),
    hkdfToKey(epoch.root, { salt: personId, info: info('index/v1') }, HMAC_KEY_ALG, ['sign', 'verify']),
  ]);
  return { eid: epoch.eid.slice(), store, name, index };
}

// ---------------------------------------------------------------- build, sign, open

const ringAad = async (outerBytes) => concat(L('ring/v1'), await sha256(outerBytes));
const sigData = async (outerBytes, ringCt) => concat(L('vault/v1'), await sha256(outerBytes), await sha256(ringCt));
const genData = (sigPub, g) => concat(L('vault/gen/v1'), sigPub, u32(g));

/**
 * A version's identity: the hash of what its signature covers, never of the signature itself. prev_h chains these,
 * and the fork alarm compares them (78's review, finding 4).
 */
export async function vaultId(parsed) {
  return sha256(await sigData(parsed.outerBytes, parsed.ringCt));
}

/**
 * Write a vault from a ring and its vault key. `prev` = { bytes, ring } of the version this one follows (absent for
 * the first). When the generation goes up, the previous generation's sig key signs the new one (sig_prev).
 */
export async function buildVault(ring, vk, prev = null) {
  if (!isBytes(vk) || vk.length !== 32) throw new LinkError('range', 'vault key');
  checkRing(ring);
  const ids = { personId: ring.personId, lineageId: ring.lineageId, g: ring.g };
  const unlock = [];
  for (const k of ring.unlockKeys) unlock.push({ t: k.t, id: k.id, ec_w: k.ec_w, ...(k.t === 'prf' ? { salt: k.salt } : {}), w: await wrapVaultKey(k, vk, ids) });
  const sigPub = await sigPubOf(ring.sigPriv);
  let sigPrev = null;
  if (prev && prev.ring.g !== ring.g) {
    if (ring.g <= prev.ring.g) throw new LinkError('range', 'generation must go up');
    sigPrev = await sigSign(prev.ring.sigPriv, genData(sigPub, ring.g));
  }
  const current = ring.epochs[ring.epochs.length - 1];
  const outer = {
    personId: ring.personId, lineageId: ring.lineageId, kind: ring.kind, ver: ring.ver, g: ring.g, sigPub, sigPrev,
    prevH: prev ? await vaultId(parseVault(prev.bytes)) : ZERO32,
    unlock, sealPub: await sealPubOf(current),
    credsPub: ring.creds.map((c) => ({ id: c.id, alg: c.alg, spki: c.spki })),
    madeDay: ring.madeDay,
  };
  const outerBytes = writeOuter(outer);
  const ringBytes = writeRing(ring);
  if (ringBytes.length > LIMITS.ring) throw new LinkError('range', 'ring too large');
  const n = randomBytes(12);
  const key = await importAesKey(vk);
  const ringCt = concat(n, await aeadEncrypt(key, n, await ringAad(outerBytes), ringBytes));
  wipe(ringBytes);
  const sig = await sigSign(ring.sigPriv, await sigData(outerBytes, ringCt));
  return joinVault(outerBytes, ringCt, sig);
}

/** Check the signature of a parsed vault with `sigPub` (no VK needed). */
export async function verifySignature(parsed, sigPub = parsed.outer.sigPub) {
  return sigVerify(sigPub, parsed.sig, await sigData(parsed.outerBytes, parsed.ringCt));
}

/**
 * Is `next` an acceptable successor of `prev` (both parsed)? Checks without VK: same person and lineage, ver up,
 * prev_h is prev's vaultId, signature by the same key, or a new generation signed by the old. This is what a device of
 * the person runs on every new version (C-05, H-02). Returns true or throws.
 *
 * Known limit (78's review, finding 5; data-model §Known limits): a device removed at generation g kept sig_g and
 * VK_g, so it can sign a g + 1 of its own. A device that has not yet seen the person's real g + 1 accepts it. What
 * catches it is forkEvidence(), once that device meets the real one.
 */
export async function verifyLink(prev, next) {
  const a = prev.outer;
  const b = next.outer;
  if (!sameBytes(a.personId, b.personId) || !sameBytes(a.lineageId, b.lineageId) || a.kind !== b.kind) throw bad('another person or lineage');
  if (b.ver <= a.ver) throw bad('version did not go up');
  if (!sameBytes(b.prevH, await vaultId(prev))) throw bad('chain broken');
  if (b.g === a.g) {
    if (!sameBytes(a.sigPub, b.sigPub) || b.sigPrev) throw bad('signing key changed within a generation');
  } else {
    if (b.g < a.g || !b.sigPrev) throw bad('generation');
    if (!(await sigVerify(a.sigPub, b.sigPrev, genData(b.sigPub, b.g)))) throw bad('new generation not signed by the previous one');
  }
  if (!(await verifySignature(next))) throw bad('signature');
  return true;
}

/** Open the ring of a parsed vault with the vault key, and run every consistency check (C-03, FR-024). */
export async function openRing(parsed, vk) {
  if (!(await verifySignature(parsed))) throw bad('signature');
  const ct = parsed.ringCt;
  if (ct.length < 12 + 16) throw bad('ring');
  let ringBytes;
  try {
    ringBytes = await aeadDecrypt(await importAesKey(vk), ct.subarray(0, 12), await ringAad(parsed.outerBytes), ct.subarray(12));
  } catch {
    throw new LinkError('decrypt', 'the vault key does not open this ring');
  }
  let ring;
  try {
    ring = readRing(ringBytes);
  } finally {
    wipe(ringBytes);
  }
  const o = parsed.outer;
  if (!sameBytes(ring.personId, o.personId) || !sameBytes(ring.lineageId, o.lineageId) || ring.kind !== o.kind || ring.ver !== o.ver || ring.g !== o.g || ring.madeDay !== o.madeDay) throw bad('ring and outer disagree');
  if (!sameBytes(await sigPubOf(ring.sigPriv), o.sigPub)) throw bad('signing key does not match the ring');
  if (ring.unlockKeys.length !== o.unlock.length || ring.unlockKeys.some((k, i) => k.t !== o.unlock[i].t || !sameBytes(k.id, o.unlock[i].id) || !sameBytes(k.ec_w, o.unlock[i].ec_w) || (k.t === 'prf' && !sameBytes(k.salt, o.unlock[i].salt)))) throw bad('unlock entries do not match the ring');
  const sp = await sealPubOf(ring.epochs[ring.epochs.length - 1]);
  if (!sameBytes(sp.eid, o.sealPub.eid) || !sameBytes(sp.ec, o.sealPub.ec) || !sameBytes(sp.kem, o.sealPub.kem)) throw bad('seal_pub does not match the ring');
  if (ring.creds.length !== o.credsPub.length || ring.creds.some((c, i) => !sameBytes(c.id, o.credsPub[i].id) || c.alg !== o.credsPub[i].alg || !sameBytes(c.spki, o.credsPub[i].spki))) throw bad('creds do not match the ring');
  checkRing(ring);
  return ring;
}

/**
 * Is `next` signed by the key a reader last saw (`sigPub` at generation `g`), or by the next generation that key
 * signed? For a reader that kept only that key, not the previous version's bytes: a Central that lost its copy and
 * heals from a device (D-16, 78's review of S3a). It checks no prev_h chain; a jump of more than one generation is
 * refused, because nothing the reader holds can check it.
 */
export async function verifyKeyChain(sigPub, g, next) {
  const b = next.outer;
  // the same generation: the first version of a generation after 1 carries its sig_prev, and is still the pinned key's
  // own (a reader re-reading the vault its pin came from, S3d); at generation 1 a sig_prev can only be forged
  if (b.g === g) return sameBytes(sigPub, b.sigPub) && (!b.sigPrev || b.g > 1) && (await verifySignature(next));
  if (b.g === g + 1) return !!b.sigPrev && (await sigVerify(sigPub, b.sigPrev, genData(b.sigPub, b.g))) && (await verifySignature(next));
  return false;
}

/**
 * Open a vault's VK with private halves the caller already holds: a parent's seal key of some epoch (`key` carries
 * that epoch's seal_pub as ec_pub and ek), or halves from openUnlockKey. Every entry with that type and id is tried:
 * one passkey may have two (P-04), and only its own opens.
 */
export async function openVk(parsed, key, priv) {
  const o = parsed.outer;
  const ids = { personId: o.personId, lineageId: o.lineageId, g: o.g };
  let last = null;
  for (const e of o.unlock) {
    if (e.t !== key.t || !sameBytes(e.id, key.id)) continue;
    try {
      return await openVaultKey(priv, key, e.w, ids);
    } catch (err) {
      if (err?.code !== 'decrypt') throw err;
      last = err;
    }
  }
  throw last ?? new LinkError('not-found', 'no such unlock entry');
}

/**
 * Open a vault with nothing but a secret (a PRF output or the sheet's entropy) and the vault's own bytes: what a new
 * phone, the sheet after every device is lost, or a wiped Central has (D-09, D-20; 78's review, finding 1). Returns
 * { vk, ring, index }; the caller wipes vk. The ring must hold, at that index, exactly the key the secret recomputes.
 */
export async function openWithSecret(parsed, S, { t, id }) {
  const o = parsed.outer;
  const ids = { personId: o.personId, lineageId: o.lineageId, g: o.g };
  let matched = false;
  for (let i = 0; i < o.unlock.length; i++) {
    const e = o.unlock[i];
    if (e.t !== t || !sameBytes(e.id, id)) continue;
    matched = true;
    let priv;
    try {
      priv = await openUnlockKey(S, e, { personId: o.personId });
    } catch (err) {
      if (err?.code === 'decrypt') continue; // the other entry of the same passkey (P-04)
      throw err;
    }
    const vk = await openVaultKey(priv, e, e.w, ids);
    const ring = await openRing(parsed, vk);
    const k = ring.unlockKeys[i];
    if (!sameBytes(k.ec_pub, priv.pub.ec) || !sameBytes(k.ek, priv.pub.kem)) {
      wipe(vk);
      throw bad('the ring does not hold the key that opened it');
    }
    return { vk, ring, index: i };
  }
  throw matched ? new LinkError('decrypt', 'this secret opens no entry') : new LinkError('not-found', 'no such unlock entry');
}

const keyRef = (k) => `${k.t}:${hexOf(k.id)}:${hexOf(k.ec_pub)}`;

/** The unlock keys a pending change leaves once promoted: the current ones minus `drop`, plus `add`. */
function afterPending(g) {
  const gone = new Set(g.pending.drop.map(keyRef));
  return [...g.unlockKeys.filter((k) => !gone.has(keyRef(k))), ...g.pending.add];
}

function checkKeys(kind, keys) {
  const sheets = keys.filter((k) => k.t === 'sheet').length;
  const parents = keys.filter((k) => k.t === 'parent').length;
  if (kind === 'child') {
    if (sheets !== 0 || parents < 1 || parents > LIMITS.parents) throw bad('a child vault has 1–4 parent keys and no sheet');
  } else if (sheets !== 1 || parents !== 0) {
    throw bad('an owner or adult vault has exactly one sheet and no parent key');
  }
  if (keys.length > LIMITS.unlock) throw bad('too many unlock keys');
  const perCred = new Map();
  const seen = new Set();
  for (const k of keys) {
    const wrapped = isBytes(k.ec_w) ? k.ec_w.length : -1;
    if (k.t === 'parent' ? wrapped !== 0 : wrapped < EC_W_MIN || wrapped > EC_W_MAX) throw bad('ec_w');
    if (k.t === 'prf' ? !isBytes(k.salt) || k.salt.length !== PRF_SALT : k.salt !== undefined && k.salt !== null) throw bad('PRF salt');
    if (seen.has(keyRef(k))) throw bad('duplicate unlock key');
    seen.add(keyRef(k));
    if (k.t !== 'prf') continue;
    const h = hexOf(k.id);
    perCred.set(h, (perCred.get(h) ?? 0) + 1);
    if (perCred.get(h) > LIMITS.prfPerCred) throw bad('too many prf keys for one credential');
  }
}

function checkRing(g) {
  if (!KINDS.includes(g.kind)) throw bad('kind');
  checkKeys(g.kind, g.unlockKeys);
  if (g.pending) {
    // H-09: what is pending is never wrapped; it must also make a valid vault once promoted (78's review, finding 9)
    const p = g.pending;
    if (g.kind === 'child' || p.add.length > LIMITS.pendingAdd || p.add.some((k) => k.t === 'parent')) throw bad('pending');
    if (!p.add.length && !p.drop.length) throw bad('an empty pending change');
    const current = new Set(g.unlockKeys.map(keyRef));
    if (p.drop.some((d) => !current.has(keyRef(d))) || p.add.some((k) => current.has(keyRef(k)))) throw bad('pending');
    checkKeys(g.kind, afterPending(g));
  }
  const eids = new Set(g.epochs.map((e) => hexOf(e.eid)));
  if (eids.size !== g.epochs.length) throw bad('duplicate epoch');
}

// ---------------------------------------------------------------- lifecycle

/**
 * A first vault. `unlock` = [{ key }] from person-unlock.newUnlockKey (the sheet, and PRF keys that passed the
 * double-get rule). `device` = { device_id (32), name } of the device that seals. Returns { bytes, ring, vk }; the
 * caller wipes vk.
 */
export async function createVault({ kind, home, day, unlockKeys, device, creds = [], personId = randomBytes(16), lineageId = randomBytes(16) }) {
  const epoch = await newEpoch(day);
  const sig = await newSigKey();
  const ring = {
    personId, lineageId, kind, ver: 1, g: 1, cutG: 1, home: home.slice(), madeDay: day, pending: null, sigPriv: sig.pkcs8,
    unlockKeys: unlockKeys.slice(), creds: creds.slice(),
    devices: device ? [{ device_id: device.device_id, name: device.name, since_eid: epoch.eid, gone_eid: null }] : [],
    epochs: [epoch], archive: null, people: null,
  };
  const vk = randomBytes(32);
  return { bytes: await buildVault(ring, vk), ring, vk };
}

/**
 * The next version. `change(ring)` edits a structured clone of the ring (add or drop unlock keys, creds, devices).
 * With `rotate: true` (data-model «What changes when»): a new VK, g + 1, a new sig key, a new epoch with new seal
 * keys. Epochs beyond MAX full move to `archived` (returned, for the caller to store under the new VK). The version
 * is `max(base, prev.ver) + 1` (D-16).
 */
export async function nextVersion({ prevBytes, ring, vk }, { change = null, rotate = false, cut = false, day, base = 0, archive = [] } = {}) {
  if (cut && !rotate) throw new LinkError('range', 'a removal always rotates');
  const next = structuredClone(ring);
  if (change) change(next);
  next.ver = Math.max(base, ring.ver) + 1;
  let nextVk = vk;
  let archived = [];
  if (rotate) {
    nextVk = randomBytes(32);
    next.g = ring.g + 1;
    if (cut) next.cutG = next.g; // a removal: nothing older than this generation may be restored (D-04, C-15)
    next.sigPriv = (await newSigKey()).pkcs8;
    next.madeDay = day;
    next.epochs = [...next.epochs, await newEpoch(day)];
  }
  if (next.epochs.length > LIMITS.fullEpochs) {
    archived = next.epochs.slice(0, next.epochs.length - LIMITS.fullEpochs);
    next.epochs = next.epochs.slice(-LIMITS.fullEpochs);
  }
  // The archive is re-sealed when epochs move into it or the VK changes. Either way the caller must hand over the
  // epochs already archived (opened with openArchive): an archive is never dropped by omission (D-04).
  let archiveCt = null;
  if (archived.length || (rotate && ring.archive)) {
    if ((ring.archive?.count ?? 0) !== archive.length) throw new LinkError('range', 'pass the opened archive to rotate or extend it');
    const all = [...archive, ...archived];
    next.archive = { address: ring.archive?.address ?? randomBytes(32), h: ZERO32, count: all.length };
    archiveCt = await sealArchive(all, nextVk, next);
    next.archive.h = await sha256(archiveCt);
  }
  const bytes = await buildVault(next, nextVk, { bytes: prevBytes, ring });
  return { bytes, ring: next, vk: nextVk, archiveCt, rotated: rotate };
}

// The archive: epochs older than the newest MAX_FULL, in one encrypted blob stored next to the vault and referenced
// by hash from the ring (C-13). It is re-encrypted under every new VK, so a removed secret never reaches it.
async function archiveKey(vk, ring) {
  return hkdfToKey(vk, { salt: ring.personId, info: concat(L('archive/v1'), ring.lineageId, u32(ring.g)) }, AES_KEY_ALG, ['encrypt', 'decrypt']);
}

export async function sealArchive(epochs, vk, ring) {
  const w = new Writer();
  w.list16(epochs, 0xffff, (x, e) => x.raw(e.eid, 8).u32(e.made_day).raw(e.root, 32).lv(e.seal_ec, 300).raw(e.seal_kem, 64));
  const body = w.bytes();
  const n = randomBytes(12);
  try {
    return concat(n, await aeadEncrypt(await archiveKey(vk, ring), n, concat(L('archive/v1'), ring.personId), body));
  } finally {
    wipe(body);
  }
}

export async function openArchive(ct, vk, ring) {
  if (!ring.archive) return [];
  if (!sameBytes(await sha256(ct), ring.archive.h)) throw bad('archive does not match the ring');
  const body = await aeadDecrypt(await archiveKey(vk, ring), ct.subarray(0, 12), concat(L('archive/v1'), ring.personId), ct.subarray(12));
  try {
    const r = new Reader(body);
    const epochs = r.list16(0xffff, (x) => ({ eid: x.raw(8), made_day: x.u32(), root: x.raw(32), seal_ec: x.lv(300, 32), seal_kem: x.raw(64) }));
    r.end();
    if (epochs.length !== ring.archive.count) throw bad('archive count');
    return epochs;
  } finally {
    wipe(body);
  }
}

// ---------------------------------------------------------------- the delay rule (H-09)

/**
 * Publish a key change as pending: `add` (new passkeys, a new sheet) is written into the ring but wrapped to nothing,
 * so it opens nothing until promoted; `drop` names current keys to remove then. `until` is in seconds since 1970.
 * Every device of the person shows it, with a cancel.
 */
export async function proposePending(state, { add = [], drop = [], rotate = false, until, by, day }) {
  if (state.ring.pending) throw new LinkError('range', 'a change is already pending');
  const ref = (k) => ({ t: k.t, id: k.id, ec_pub: k.ec_pub });
  return nextVersion(state, { change: (g) => (g.pending = { until, by, add, drop: drop.map(ref), rotate }), day });
}

/**
 * Promote a pending change once its time has come: the added keys are wrapped from now on. Dropping a key, or a change
 * that asked for it, rotates (g + 1), and a drop also moves cut_g. `now` is in seconds since 1970.
 */
export async function promotePending(state, { now, day, archive = [] }) {
  const p = state.ring.pending;
  if (!p) throw new LinkError('range', 'nothing is pending');
  if (!(now >= p.until)) throw new LinkError('range', 'still pending');
  const removes = p.drop.length > 0;
  return nextVersion(state, {
    change: (g) => {
      const by = g.pending.by;
      g.pending.add = g.pending.add.map((k) => ({ ...k, added: { by, via: 'waited' } }));
      g.unlockKeys = afterPending(g);
      g.pending = null;
    },
    rotate: removes || p.rotate,
    cut: removes,
    day,
    archive,
  });
}

/** Cancel a pending change. Its keys never held the vault key, so nothing rotates. */
export async function cancelPending(state, { day }) {
  if (!state.ring.pending) throw new LinkError('range', 'nothing is pending');
  return nextVersion(state, { change: (g) => (g.pending = null), day });
}

/**
 * The keys one version added and removed against the previous one, each with how it came in: what every device of
 * the person shows after it opens a new version («Se ha añadido una llave desde…», «Se ha quitado…»).
 */
export function keyChanges(prevRing, nextRing) {
  const before = new Set(prevRing.unlockKeys.map(keyRef));
  const after = new Set(nextRing.unlockKeys.map(keyRef));
  return {
    added: nextRing.unlockKeys.filter((k) => !before.has(keyRef(k))),
    removed: prevRing.unlockKeys.filter((k) => !after.has(keyRef(k))),
  };
}

// ---------------------------------------------------------------- forks

/**
 * Is `x` authenticated from `pinned`, a version this device trusts (its pin, or one it verified from its pin)? It is
 * the pinned content itself, or it is signed by the pinned key in the same generation, or verifyLink accepts it as a
 * successor. Never x's own key alone: anyone can sign a vault with someone else's ids (78's second pass).
 */
async function trustedFrom(pinned, x) {
  if (sameBytes(await vaultId(pinned), await vaultId(x))) return true;
  const [p, o] = [pinned.outer, x.outer];
  if (!sameBytes(p.personId, o.personId) || !sameBytes(p.lineageId, o.lineageId) || p.kind !== o.kind) return false;
  if (o.g === p.g && sameBytes(o.sigPub, p.sigPub)) return verifySignature(x);
  try {
    return await verifyLink(pinned, x);
  } catch {
    return false;
  }
}

/**
 * Proof that a holder of a signing key forked this person's chain (C-05): two versions that claim the same version or
 * the same predecessor, sign different contents, and are both authenticated from `pinned`. A re-encoded signature is
 * not a fork (same content), and neither is a vault someone signed with their own key and another person's ids.
 * To compare versions further along, verify the chain from the pin first and pass the common ancestor as `pinned`.
 */
export async function forkEvidence(pinned, a, b) {
  if (a.outer.ver !== b.outer.ver && !sameBytes(a.outer.prevH, b.outer.prevH)) return false;
  if (sameBytes(await vaultId(a), await vaultId(b))) return false;
  return (await trustedFrom(pinned, a)) && (await trustedFrom(pinned, b));
}

/** May a device restore from `old` given the current ring? Only versions at or after the last removal (D-04, C-15). */
export function mayRestoreFrom(oldOuter, currentRing) {
  return oldOuter.g >= currentRing.cutG && oldOuter.ver < currentRing.ver;
}

/** Union of epochs by eid, oldest first (restore and import never drop one, D-04). */
export function unionEpochs(...lists) {
  const seen = new Map();
  for (const list of lists) for (const e of list) if (!seen.has(hexOf(e.eid))) seen.set(hexOf(e.eid), e);
  return [...seen.values()].sort((a, b) => a.made_day - b.made_day);
}
