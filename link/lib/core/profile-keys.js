// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Profiles and per-profile keys (spec §21.1-§21.3, §6.1, §14.12).
//
//   ps_P[e]        32 random bytes per profile and epoch, made on the Central
//                  and kept there only wrapped by the keys DB's non-extractable
//                  AES-KW key; devices of P import each epoch as a
//                  non-extractable HKDF key and drop the bytes.
//   k_sync_P[e]    HKDF(ps_P[e], "elffuss-link/v1/profile/sync")  → AES-256-GCM (op log)
//   k_files_P[e]   HKDF(ps_P[e], "elffuss-link/v1/profile/files") → AES-256-GCM (sealed files)
//   k_out_P[e]     HKDF(ps_P[e], "elffuss-link/v1/profile/out")   → HMAC-SHA256 (outbox AAD binding, F2)
//   inbox_P[e]     ECDH P-256 key pair (suite 2: the spec's X25519, see
//                  SECURITY.md §10); the private scalar wrapped as
//                  nonce || AES-256-GCM(HKDF(ps_P[e], "…/profile/inbox"),
//                  aad = "…/profile/inbox" || profile_id || u32be(e) || inbox_pub)
//                  plus an ML-KEM-768 pair (inbox_kem) whose seed is
//                  HKDF(ps_P[e], "…/profile/inbox-kem" || profile_id || u32be(e)),
//                  64 bytes: seals to the inbox are hybrid (core/seal.js, §15.8)
//
// The inbox rotates with the epoch (a device that left P cannot open shares
// sealed after it left). The wrap AAD binds the keys message to its profile:
// keys relabelled for another profile do not import.

import { LinkError, b64url, b64urlDecode, concat, u32be, wipe } from './bytes.js';
import { MLKEM768 } from './mlkem.js';
import { AES_KEY_ALG, HMAC_KEY_ALG, aeadDecrypt, aeadEncrypt, getSubtle, hkdf, hkdfToKey, importHkdfKey, randomBytes } from './primitives.js';
import { label } from './schedule.js';

export const PROFILE_KINDS = Object.freeze(['owner', 'adult', 'child']);
export const AGE_BANDS = Object.freeze(['3-5', '6-8', '9-12']);
/** The six animals of the kids screens (avatars of children and of the parents they call). */
export const KIDS_ANIMALS = Object.freeze(['zorro', 'gato', 'rana', 'oso', 'conejo', 'buho']);
/** How the app names the parents by default (§27.7; owner decision 2026-11-28: papá with the bear, mamá with the owl). */
export const DEFAULT_FAMILY = Object.freeze([Object.freeze({ label: 'papá', avatar: 'oso' }), Object.freeze({ label: 'mamá', avatar: 'buho' })]);
export const MAX_EPOCHS = 256;

const B64_8 = /^[A-Za-z0-9_-]{11}$/;
const B64_16 = /^[A-Za-z0-9_-]{22}$/;
const B64_65 = /^[A-Za-z0-9_-]{87}$/;
const B64_1184 = /^[A-Za-z0-9_-]{1579}$/;
const B64_CRED = /^[A-Za-z0-9_-]{2,1364}$/; // a credential id: 1–1023 bytes
const B64_SPKI = /^[A-Za-z0-9_-]{2,734}$/; // up to 550 bytes (RSA 2048, P-09)

/**
 * Copies of a sealed profile's vault, `null` until its first vault (contracts/profile-record.md, spec 001 S3): the
 * Central rebuilds them from the stored vault on every load and never trusts them over it (D-15).
 */
export const SEAL_FIELDS = Object.freeze(['person_id', 'lineage_id', 'seal_pub', 'sig_pub', 'vault_ver', 'vault_g']);
/** One owner passkey in the owner record (contracts/profile-record.md §passkeys). */
export const PASSKEY_FIELDS = Object.freeze(['cred_id', 'spki', 'alg', 'user_handle', 'prf', 'be', 'bs', 'attachment', 'aaguid', 'count', 'added_at', 'last_used']);
const FOLDER = /^[\p{L}\p{N} -]{1,32}$/u;

const bad = (why) => new LinkError('profile-invalid', why);
/** A parent's name as the app says it («papá», «mamá», «Ana»): no control or bidi characters, one space, ≤ 16 chars (else invalid). */
const cleanLabel = (v) => (typeof v === 'string' ? v.normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '').replace(/\s+/g, ' ').trim() : '');

// ---------------------------------------------------------------- records (§21.1)

/** New random profile id: 128 bits, base64url (22 characters). */
export function newProfileId() {
  return b64url(randomBytes(16));
}

/** Strict decode of a profile id. Throws LinkError('range'). */
export function profileIdBytes(id) {
  try {
    return b64urlDecode(id, 16);
  } catch {
    throw new LinkError('range', 'profile_id');
  }
}

function folderFrom(name) {
  const f = name.normalize('NFC').replace(/[^\p{L}\p{N} -]/gu, '').replace(/\s+/g, ' ').trim();
  return [...f].slice(0, 32).join('') || 'Perfil';
}

/**
 * A new profile record. Closed shape per kind (§21.1, contracts/profile-record.md): `passkeys` for the owner and
 * adults, `policy` and `age_band` only for children; `sealed` is false and the seal fields null until the person's
 * first vault is stored (spec 001 S3).
 */
export function newProfileRecord({ kind, name, avatar = null, folder_name, age_band, family, now, profile_id = newProfileId() }) {
  if (!PROFILE_KINDS.includes(kind)) throw bad('kind');
  if (typeof name !== 'string' || !name.trim()) throw bad('name');
  const clean = [...name.normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g, '').replace(/\s+/g, ' ').trim()].slice(0, 32).join('');
  const rec = {
    profile_id, kind, name: clean, avatar, folder_name: folder_name ?? folderFrom(clean), created_at: now,
    epoch: 0, inbox_pub: null, sealed: false, ...Object.fromEntries(SEAL_FIELDS.map((k) => [k, null])),
  };
  if (kind === 'owner' || kind === 'adult') rec.passkeys = [];
  if (kind === 'child') {
    rec.policy = null;
    rec.age_band = age_band;
    rec.family = (family ?? DEFAULT_FAMILY).map((f) => ({ label: cleanLabel(f?.label), avatar: f?.avatar }));
  }
  return validateProfileRecord(rec);
}

export function validateProfileRecord(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) throw bad('not an object');
  const base = ['profile_id', 'kind', 'name', 'avatar', 'folder_name', 'created_at', 'epoch', 'inbox_pub', 'sealed', ...SEAL_FIELDS];
  const extra = r.kind === 'owner' || r.kind === 'adult' ? ['passkeys'] : r.kind === 'child' ? ['policy', 'age_band', 'family'] : [];
  const want = new Set([...base, ...extra]);
  // `login` is the computer password (spec local-profiles, 3d's): present or not, its own module checks it
  for (const k of Object.keys(r)) if (!want.has(k) && k !== 'login') throw bad(`field ${k}`);
  for (const k of want) if (!(k in r)) throw bad(`missing ${k}`);
  if (!PROFILE_KINDS.includes(r.kind)) throw bad('kind');
  if (typeof r.profile_id !== 'string' || !B64_16.test(r.profile_id)) throw bad('profile_id');
  profileIdBytes(r.profile_id);
  if (typeof r.name !== 'string' || r.name.length < 1 || [...r.name].length > 32) throw bad('name');
  if (r.avatar !== null && (typeof r.avatar !== 'string' || [...r.avatar].length > 32)) throw bad('avatar');
  if (typeof r.folder_name !== 'string' || !FOLDER.test(r.folder_name.normalize('NFC'))) throw bad('folder_name');
  if (!Number.isSafeInteger(r.created_at) || r.created_at < 0) throw bad('created_at');
  if (typeof r.sealed !== 'boolean') throw bad('sealed');
  if (r.sealed) {
    // copies of the stored vault; its keys live only in the vault (spec 001 S3)
    if (typeof r.person_id !== 'string' || !B64_16.test(r.person_id) || typeof r.lineage_id !== 'string' || !B64_16.test(r.lineage_id)) throw bad('person_id');
    const sp = r.seal_pub;
    if (!sp || Object.keys(sp).length !== 3 || !B64_8.test(sp.eid ?? '') || !B64_65.test(sp.ec ?? '') || !B64_1184.test(sp.kem ?? '')) throw bad('seal_pub');
    if (typeof r.sig_pub !== 'string' || !B64_65.test(r.sig_pub)) throw bad('sig_pub');
    if (!Number.isSafeInteger(r.vault_ver) || r.vault_ver < 1 || !Number.isSafeInteger(r.vault_g) || r.vault_g < 1) throw bad('vault_ver');
    if (r.inbox_pub !== null || r.epoch !== null) throw bad('a sealed profile has no inbox_pub or epoch');
  } else {
    for (const k of SEAL_FIELDS) if (r[k] !== null) throw bad(k);
    if (!Number.isSafeInteger(r.epoch) || r.epoch < 0 || r.epoch >= MAX_EPOCHS) throw bad('epoch');
    if (r.inbox_pub !== null && (typeof r.inbox_pub !== 'string' || !B64_65.test(r.inbox_pub))) throw bad('inbox_pub');
  }
  if (r.kind === 'owner') {
    if (!Array.isArray(r.passkeys) || r.passkeys.length > 8) throw bad('passkeys');
    for (const p of r.passkeys) checkPasskey(p);
  }
  if (r.kind === 'adult') {
    if (!Array.isArray(r.passkeys) || r.passkeys.length > 8) throw bad('passkeys');
    for (const p of r.passkeys) if (!p || typeof p.cred_id !== 'string' || typeof p.pubkey !== 'string' || !B64_65.test(p.pubkey) || Object.keys(p).length !== 2) throw bad('passkey');
  }
  if (r.kind === 'child') {
    if (!AGE_BANDS.includes(r.age_band)) throw bad('age_band');
    if (r.avatar !== null && !KIDS_ANIMALS.includes(r.avatar)) throw bad('avatar');
    if (!Array.isArray(r.family) || r.family.length < 1 || r.family.length > 4) throw bad('family');
    for (const f of r.family) {
      if (!f || Object.keys(f).length !== 2 || typeof f.label !== 'string' || !f.label || [...f.label].length > 16 || !KIDS_ANIMALS.includes(f.avatar)) throw bad('family');
    }
    if (r.policy !== null && !(r.policy && typeof r.policy.policy === 'string' && typeof r.policy.sig === 'string' && Object.keys(r.policy).length === 2)) throw bad('policy');
  }
  return r;
}

const nullOr = (v, test) => v === null || test(v);
const isBool = (v) => typeof v === 'boolean';
const isCount = (v) => Number.isSafeInteger(v) && v >= 0;

/** One entry of the owner's `passkeys` (contracts/profile-record.md §passkeys). */
function checkPasskey(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p) || Object.keys(p).length !== PASSKEY_FIELDS.length || PASSKEY_FIELDS.some((k) => !(k in p))) throw bad('passkey');
  const ok = typeof p.cred_id === 'string' && B64_CRED.test(p.cred_id) && typeof p.spki === 'string' && B64_SPKI.test(p.spki)
    && (p.alg === -7 || p.alg === -257)
    && nullOr(p.user_handle, (v) => typeof v === 'string' && B64_CRED.test(v))
    && nullOr(p.prf, isBool) && nullOr(p.be, isBool) && nullOr(p.bs, isBool)
    && nullOr(p.attachment, (v) => v === 'platform' || v === 'cross-platform')
    && nullOr(p.aaguid, (v) => typeof v === 'string' && B64_16.test(v))
    && isCount(p.count) && isCount(p.added_at) && nullOr(p.last_used, isCount);
  if (!ok) throw bad('passkey');
}

/**
 * The owner passkey as it was kept under the state key `owner` ({id, spki, alg, at, be?, bs?, count?}, written by
 * pages/central/webauthn.js) → an entry of the owner record's `passkeys`. What the old shape never knew is null.
 */
export function passkeyFromLegacy(o) {
  return {
    cred_id: o.id, spki: o.spki, alg: o.alg, user_handle: null, prf: null,
    be: isBool(o.be) ? o.be : null, bs: isBool(o.bs) ? o.bs : null, attachment: null, aaguid: null,
    count: isCount(o.count) ? o.count : 0, added_at: isCount(o.at) ? o.at : 0, last_used: null,
  };
}

/** An entry of `passkeys` → the old shape, which hub.owner keeps for the page and proto/intro.js. */
export function legacyOfPasskey(p) {
  return { id: p.cred_id, spki: p.spki, alg: p.alg, at: p.added_at, ...(p.be === null ? {} : { be: p.be }), ...(p.bs === null ? {} : { bs: p.bs }), count: p.count };
}

// ---------------------------------------------------------------- derivations (§6.1)

/** k_sync, k_files, k_out and the inbox wrap key of one epoch, all non-extractable. */
export async function deriveProfileKeys(psKey) {
  const [sync, files, out, inboxWrap] = await Promise.all([
    hkdfToKey(psKey, { info: label('profile/sync') }, AES_KEY_ALG, ['encrypt', 'decrypt']),
    hkdfToKey(psKey, { info: label('profile/files') }, AES_KEY_ALG, ['encrypt', 'decrypt']),
    hkdfToKey(psKey, { info: label('profile/out') }, HMAC_KEY_ALG, ['sign', 'verify']),
    hkdfToKey(psKey, { info: label('profile/inbox') }, AES_KEY_ALG, ['encrypt', 'decrypt']),
  ]);
  return { sync, files, out, inboxWrap };
}

/**
 * The ML-KEM-768 half of `inbox_P[e]` (§26.2 hybrid seal, SECURITY.md §15.8): the key pair whose 64-byte seed
 * (d || z) is HKDF(ps_P[e], info = "…/profile/inbox-kem" || profile_id || u32be(e)). Whoever holds ps_P[e] already
 * opens the P-256 half, so deriving it adds no holder; and nothing new is stored on the Central or sent in
 * `profile.keys`, so profiles created before it have it too. Returns { inboxKem (1184 bytes), inboxKemPriv }.
 */
export async function deriveInboxKem(psKey, pidBytes, e) {
  const seed = await hkdf(psKey, { info: concat(label('profile/inbox-kem'), pidBytes, u32be(e)), length: MLKEM768.seedLength });
  try {
    const kp = await MLKEM768.derive(seed);
    return { inboxKem: kp.publicKey, inboxKemPriv: kp.privateKey };
  } finally {
    wipe(seed);
  }
}

export function inboxAad(pidBytes, epoch, inboxPub) {
  return concat(label('profile/inbox'), pidBytes, u32be(epoch), inboxPub);
}

/** Central side: wrap the inbox private scalar `d` (32 bytes). `testNonce` is for vectors only. */
export async function wrapInboxScalar(inboxWrap, pidBytes, epoch, inboxPub, d, { testNonce } = {}) {
  const nonce = testNonce ?? randomBytes(12);
  return concat(nonce, await aeadEncrypt(inboxWrap, nonce, inboxAad(pidBytes, epoch, inboxPub), d));
}

/** PKCS#8 for a P-256 private scalar with its public point (the form WebCrypto engines export). */
export function p256Pkcs8(d, pub) {
  if (d.length !== 32 || pub.length !== 65 || pub[0] !== 4) throw new LinkError('range', 'P-256 key');
  return concat(
    Uint8Array.of(0x30, 0x81, 0x87, 0x02, 0x01, 0x00, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07),
    Uint8Array.of(0x04, 0x6d, 0x30, 0x6b, 0x02, 0x01, 0x01, 0x04, 0x20),
    d,
    Uint8Array.of(0xa1, 0x44, 0x03, 0x42, 0x00),
    pub,
  );
}

/** Device side: unwrap inbox_P[e] into a non-extractable ECDH P-256 private key. */
export async function unwrapInbox(inboxWrap, pidBytes, epoch, inboxPub, wrapped) {
  if (wrapped.length !== 12 + 32 + 16) throw new LinkError('profile-keys', 'inbox wrap length');
  let d = null;
  let der = null;
  try {
    d = await aeadDecrypt(inboxWrap, wrapped.subarray(0, 12), inboxAad(pidBytes, epoch, inboxPub), wrapped.subarray(12));
    der = p256Pkcs8(d, inboxPub);
    return await getSubtle().importKey('pkcs8', der, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  } catch (e) {
    throw new LinkError('profile-keys', e?.code === 'decrypt' ? 'inbox does not belong to this profile and epoch' : 'inbox key');
  } finally {
    wipe(d);
    wipe(der);
  }
}

// ---------------------------------------------------------------- Central side (§21.3)

/** The keys DB wrap key: AES-KW, non-extractable. */
export function newKek() {
  return getSubtle().generateKey({ name: 'AES-KW', length: 256 }, false, ['wrapKey', 'unwrapKey']);
}

async function wrapPs(kek, ps) {
  const tmp = await getSubtle().importKey('raw', ps, HMAC_KEY_ALG, true, ['sign']);
  return new Uint8Array(await getSubtle().wrapKey('raw', tmp, kek, 'AES-KW'));
}

async function psBytes(kek, psW) {
  const tmp = await getSubtle().unwrapKey('raw', psW, kek, 'AES-KW', HMAC_KEY_ALG, true, ['sign']);
  return new Uint8Array(await getSubtle().exportKey('raw', tmp));
}

function psHkdf(kek, psW) {
  return getSubtle().unwrapKey('raw', psW, kek, 'AES-KW', { name: 'HKDF' }, false, ['deriveBits', 'deriveKey']);
}

async function newEpoch(kek, profileId, e, now) {
  const pid = profileIdBytes(profileId);
  const ps = randomBytes(32);
  const psKey = await importHkdfKey(ps);
  const ps_w = await wrapPs(kek, ps);
  wipe(ps);
  const { inboxWrap } = await deriveProfileKeys(psKey);
  // The inbox pair is generated extractable only to wrap its scalar; the handle is dropped right after.
  const kp = await getSubtle().generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const pub = new Uint8Array(await getSubtle().exportKey('raw', kp.publicKey));
  const d = b64urlDecode((await getSubtle().exportKey('jwk', kp.privateKey)).d, 32);
  const inbox_w = await wrapInboxScalar(inboxWrap, pid, e, pub, d);
  wipe(d);
  return { e, ps_w: b64url(ps_w), inbox_pub: b64url(pub), inbox_w: b64url(inbox_w), created_at: now };
}

/** Epoch 0 of a new profile. The state is plain JSON (wrapped material only). */
export async function createProfileKeys(kek, profileId, now) {
  profileIdBytes(profileId);
  return { profile_id: profileId, current: 0, epochs: [await newEpoch(kek, profileId, 0, now)], told: {} };
}

/** New epoch: a device left P (revocation, move, wipe, finalised suspension) or «Renovar claves del perfil». */
export async function rotateProfileKeys(kek, st, now) {
  if (st.current + 1 >= MAX_EPOCHS) throw new LinkError('range', 'too many epochs');
  const e = st.current + 1;
  return { ...st, current: e, epochs: [...st.epochs, await newEpoch(kek, st.profile_id, e, now)], told: { ...st.told } };
}

/**
 * `profile.keys{profile_id, epochs:[{e, ps, inbox_pub, inbox_w}]}` for a device
 * of `forProfile`. A device only ever gets keys of its own profile: anything
 * else is `not-found`, like an unknown id (§9.1).
 */
export async function profileKeysMessage(kek, st, { forProfile }) {
  if (forProfile !== st.profile_id) throw new LinkError('not-found', 'no such profile');
  const epochs = [];
  for (const x of st.epochs) {
    const ps = await psBytes(kek, b64urlDecode(x.ps_w, 40));
    epochs.push({ e: x.e, ps: b64url(ps), inbox_pub: x.inbox_pub, inbox_w: x.inbox_w });
    wipe(ps);
  }
  return { profile_id: st.profile_id, epochs };
}

/**
 * A sealed person's inbox is their vault's seal_pub, never these keys (spec 001 §26.2, proto/inbox.js). A keys state
 * marked sealed (S4: an adult who seals keeps the state only for devices of before) is refused here, so no caller can
 * fall back to it.
 */
function notSealed(st) {
  if (st?.sealed === true) throw new LinkError('sealed', 'a sealed person has no Central-held inbox');
}

/** The Central's own handle on one epoch (kids activity view, §27.4). Never leaves the Central. */
export async function openProfileEpoch(kek, st, e) {
  notSealed(st);
  const x = st.epochs.find((y) => y.e === e);
  if (!x) throw new LinkError('epoch-unknown', `epoch ${e}`);
  const ps = await psHkdf(kek, b64urlDecode(x.ps_w, 40));
  const keys = await deriveProfileKeys(ps);
  const pub = b64urlDecode(x.inbox_pub, 65);
  const pid = profileIdBytes(st.profile_id);
  const inboxPriv = await unwrapInbox(keys.inboxWrap, pid, e, pub, b64urlDecode(x.inbox_w, 60));
  const { inboxKem, inboxKemPriv } = await deriveInboxKem(ps, pid, e);
  return { ps, sync: keys.sync, files: keys.files, out: keys.out, inboxPub: pub, inboxPriv, inboxKem, inboxKemPriv };
}

/**
 * The public half of epoch `e`'s inbox, as a sender needs it: { inbox_pub, inbox_kem } in base64url. Publishing
 * `inbox_kem` goes with the first caller of §26.2, in a frame that accepts the field before any Central sends it
 * (profile records are a closed schema, so a phone on an older frame would refuse the record).
 */
export async function inboxPublic(kek, st, e) {
  notSealed(st);
  const x = st.epochs.find((y) => y.e === e);
  if (!x) throw new LinkError('epoch-unknown', `epoch ${e}`);
  const ps = await psHkdf(kek, b64urlDecode(x.ps_w, 40));
  const { inboxKem, inboxKemPriv } = await deriveInboxKem(ps, profileIdBytes(st.profile_id), e);
  inboxKemPriv.wipe();
  return { inbox_pub: x.inbox_pub, inbox_kem: b64url(inboxKem) };
}

/** Record that `deviceKey` has been sent epochs up to `e` (pure). */
export function noteToldEpoch(st, deviceKey, e) {
  return { ...st, told: { ...st.told, [deviceKey]: Math.max(st.told[deviceKey] ?? -1, e) } };
}

export function forgetDevice(st, deviceKey) {
  const told = { ...st.told };
  delete told[deviceKey];
  return { ...st, told };
}

/**
 * A write under epoch `e` from `deviceKey` (§21.3): an old epoch is refused
 * (`epoch-stale`, the device fetches keys and retries silently) only once the
 * device has been told of the current one; an unknown future epoch is `not-found`.
 */
export function checkWriteEpoch(st, deviceKey, e) {
  if (!Number.isSafeInteger(e) || e < 0) throw new LinkError('protocol', 'epoch');
  if (e > st.current) throw new LinkError('not-found', 'unknown epoch');
  if (e < st.current && (st.told[deviceKey] ?? -1) >= st.current) throw new LinkError('epoch-stale', 'write under an old profile epoch');
}

// ---------------------------------------------------------------- device side (§21.3)

const kerr = (why) => new LinkError('profile-keys', why);

async function importEpoch(pidBytes, x) {
  if (!x || typeof x !== 'object' || Object.keys(x).length !== 4) throw kerr('epoch entry');
  const { e, ps, inbox_pub, inbox_w } = x;
  if (!Number.isSafeInteger(e) || e < 0 || e >= MAX_EPOCHS) throw kerr('epoch');
  let raw;
  let pub;
  let w;
  try {
    raw = b64urlDecode(ps, 32);
    pub = b64urlDecode(inbox_pub, 65);
    w = b64urlDecode(inbox_w, 60);
  } catch {
    throw kerr('encoding');
  }
  if (pub[0] !== 4) throw kerr('inbox_pub');
  const psKey = await importHkdfKey(raw);
  wipe(raw);
  const keys = await deriveProfileKeys(psKey);
  const inboxPriv = await unwrapInbox(keys.inboxWrap, pidBytes, e, pub, w);
  return { e, ps: psKey, sync: keys.sync, files: keys.files, out: keys.out, inboxPub: pub, inboxPriv };
}

/** The keys a device holds for its one profile: every epoch it was given. */
export class ProfileKeyring {
  constructor(profileId) {
    this.profileId = profileId;
    this.profileIdBytes = profileIdBytes(profileId);
    this.map = new Map();
    this.kem = new Map();
  }

  /**
   * The ML-KEM-768 half of epoch `e`'s inbox ({ inboxKem, inboxKemPriv }), derived from ps_P[e] on first use and
   * kept: one ML-KEM key generation per epoch, only for epochs something is sealed to or opened from.
   */
  inboxKem(e) {
    const k = this.epoch(e);
    if (!this.kem.has(e)) {
      const p = deriveInboxKem(k.ps, this.profileIdBytes, e);
      p.catch(() => this.kem.delete(e));
      this.kem.set(e, p);
    }
    return this.kem.get(e);
  }

  get current() {
    return Math.max(-1, ...this.map.keys());
  }

  epochs() {
    return [...this.map.keys()].sort((a, b) => a - b);
  }

  /** Keys of epoch `e`. Throws LinkError('epoch-unknown'): the device was never given it. */
  epoch(e) {
    const k = this.map.get(e);
    if (!k) throw new LinkError('epoch-unknown', `epoch ${e}`);
    return k;
  }

  /** A `profile.keys` message (a new epoch was announced, §14.12). Atomic: all or nothing. */
  async add(msg) {
    if (!msg || typeof msg !== 'object' || Object.keys(msg).length !== 2 || !Array.isArray(msg.epochs)) throw kerr('shape');
    if (msg.profile_id !== this.profileId) throw kerr('keys for another profile');
    if (msg.epochs.length < 1 || msg.epochs.length > MAX_EPOCHS) throw kerr('epochs');
    const seen = new Set();
    for (const x of msg.epochs) {
      if (seen.has(x?.e)) throw kerr('duplicate epoch');
      seen.add(x?.e);
    }
    const got = [];
    for (const x of msg.epochs) got.push(await importEpoch(this.profileIdBytes, x));
    for (const k of got) {
      this.map.set(k.e, k);
      this.kem.delete(k.e);
    }
    return this;
  }
}

/** Import `profile.keys` on a device that belongs to `profileId`. */
export async function importProfileKeys(msg, { profileId }) {
  const ring = new ProfileKeyring(profileId);
  return ring.add(msg);
}

// ---------------------------------------------------------------- membership (§14.12)

/**
 * Device view of its profile membership. Every transition into or between
 * profiles needs the holder's confirmation on the device. Effects tell the
 * caller what to do: `rotate` (the profile whose epoch the Central advances)
 * and `deleteProfileData` (data of the old profile leaves the device unless
 * it was an adult profile and the holder keeps it, §6.8).
 */
export class ProfileMembership {
  constructor(rec = null) {
    this.state = rec?.state ?? 'unassigned';
    this.profile_id = rec?.profile_id ?? null;
    this.kind = rec?.kind ?? null;
    this.epochs = rec?.epochs ?? [];
  }

  assign({ profile_id, kind, epochs }, { confirmed }) {
    if (this.state !== 'unassigned') throw new LinkError('state', 'already a member');
    if (!confirmed) throw new LinkError('profile-declined', 'the holder did not accept the profile');
    if (!PROFILE_KINDS.includes(kind)) throw bad('kind');
    profileIdBytes(profile_id);
    Object.assign(this, { state: 'member', profile_id, kind, epochs: [...epochs] });
    return {};
  }

  announceEpoch(e) {
    if (this.state !== 'member') throw new LinkError('state', 'not a member');
    if (!this.epochs.includes(e)) this.epochs = [...this.epochs, e].sort((a, b) => a - b);
  }

  move({ profile_id, kind, epochs }, { confirmed, keepData = false }) {
    if (this.state !== 'member') throw new LinkError('state', 'not a member');
    if (!confirmed) throw new LinkError('profile-declined', 'the holder did not accept the move');
    const from = { profile_id: this.profile_id, kind: this.kind };
    profileIdBytes(profile_id);
    Object.assign(this, { profile_id, kind, epochs: [...epochs] });
    return { rotate: from.profile_id, deleteProfileData: !(from.kind === 'adult' && keepData) };
  }

  remove({ keepData = false } = {}) {
    if (this.state !== 'member') throw new LinkError('state', 'not a member');
    const from = { profile_id: this.profile_id, kind: this.kind };
    Object.assign(this, { state: 'removed', profile_id: null, kind: null, epochs: [] });
    return { rotate: from.profile_id, deleteProfileData: !(from.kind === 'adult' && keepData) };
  }

  toJSON() {
    return { state: this.state, profile_id: this.profile_id, kind: this.kind, epochs: this.epochs };
  }
}
