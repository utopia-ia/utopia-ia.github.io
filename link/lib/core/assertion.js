// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// WebAuthn assertions and registrations that the Central verifies itself (contracts/wire.md §Assertions; red team
// C-19, P-06, P-09, P-12, P-17). Pure: no DOM, no navigator. The hub runs in the owner's browser, so these checks
// bind an honest Central and every attacker who is not the owner; against the owner only the person's devices count
// (threat model).
//
// Challenge: H(L('assert/v1') || hub_id(32) || profile_id(16) || lv(op) || h(32) || ch(32)); one use, 120 s,
//            ≤ 4 open per session, ≤ 16 for device sessions plus 2 reserved for the Central page.
// Order of checks: challenge known and taken first, then clientDataJSON, then origin class and session, then
// authenticatorData (rpIdHash, UP, UV, BE fixed, counter), then credential and userHandle, then the signature.

import { LinkError, concat, isBytes, utf8 } from './bytes.js';
import { L, lv, sameBytes } from './person-common.js';
import { getSubtle, randomBytes, sha256 } from './primitives.js';

export const RP_ID = 'central.elffuss.com';
export const ORIGINS = Object.freeze({ admin: ['https://central.elffuss.com'], person: ['https://elffuss.com'] });
const TTL_MS = 120_000;
const fail = (why) => new LinkError('uv-required', why);

/**
 * Which class may sign each op (contracts/wire.md §Classes). The caller names the class it expects, but the op decides
 * whether that class is allowed (78's review, finding 6). `kids.day.read` is both: the owner at the Central, a parent
 * on their phone. An op that is not here is refused.
 */
export const OP_CLASSES = new Map([
  ...['pair-window', 'approve', 'profile.create', 'profile.remove', 'device.revoke', 'device.assign', 'login.set', 'login.erase', 'kids.exit-reset', 'kids.keys', 'seal.kids', 'owner.phone-window'].map((op) => [op, ['admin']]),
  ...['vault.put', 'passkey.add', 'device.assign.self', 'login.self'].map((op) => [op, ['person']]),
  ['kids.day.read', ['admin', 'person']],
  ['node.approve', ['owner-phone']],
  // spec 001 FR-067 (contracts/invite.md): an invitation made, or its device allowed, from the owner's own phone. A
  // class apart from owner-phone, so neither ever signs for the other (red team I-04).
  ['invite.create', ['admin-phone-invite']],
  ['invite.allow', ['admin-phone-invite']],
  // the owner's Central connected with somebody else's: at the inviter's side, and at the other person's
  ['invite.connect', ['admin-phone-invite']],
  ['home.link', ['admin-phone-invite']],
]);
/** The classes the owner signs on her own phone, at elffuss.com: an owner's device marked «Es mío», never a shared seat. */
const OWN_PHONE = ['owner-phone', 'admin-phone-invite'];

const b64u = (b) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

// ---------------------------------------------------------------- challenges

export class Challenges {
  constructor({ now = () => Date.now(), perSession = 4, devices = 16, central = 2 } = {}) {
    Object.assign(this, { now, perSession, devices, central });
    this.open = new Map();
  }

  sweep() {
    const t = this.now();
    for (const [k, c] of this.open) if (c.expires <= t) this.open.delete(k);
  }

  /** Issue a challenge for `op` over payload hash `h`. `session` is a device session id, or 'central' for the page. */
  async issue({ hubId, profileId, op, h, session }) {
    if (!isBytes(hubId) || hubId.length !== 32 || !isBytes(profileId) || profileId.length !== 16 || !isBytes(h) || h.length !== 32) throw new LinkError('range', 'challenge inputs');
    if (typeof op !== 'string' || !/^[a-z][a-z.-]{1,40}$/.test(op)) throw new LinkError('range', 'op');
    this.sweep();
    const mine = [...this.open.values()].filter((c) => c.session === session);
    const pool = [...this.open.values()].filter((c) => (session === 'central') === (c.session === 'central'));
    if (mine.length >= this.perSession || pool.length >= (session === 'central' ? this.central : this.devices)) {
      // the oldest of this pool drops first
      const oldest = (mine.length >= this.perSession ? mine : pool).sort((a, b) => a.expires - b.expires)[0];
      this.open.delete(oldest.key);
    }
    const cid = randomBytes(16);
    const ch = randomBytes(32);
    const key = b64u(cid);
    const challenge = await sha256(concat(L('assert/v1'), hubId, profileId, lv(utf8(op)), h, ch));
    this.open.set(key, { key, op, profileId, h, session, challenge, expires: this.now() + TTL_MS });
    return { cid, ch, challenge };
  }

  /** Take (and burn) a challenge. It must exist, be unexpired, and match op, profile and payload hash. */
  take(cid, { op, profileId, h }) {
    this.sweep();
    const key = isBytes(cid) ? b64u(cid) : '';
    const c = this.open.get(key);
    this.open.delete(key); // used once, whatever happens next
    if (!c) throw fail('unknown or expired challenge');
    if (c.op !== op || !sameBytes(c.profileId, profileId) || !sameBytes(c.h, h)) throw fail('challenge for another operation');
    return c;
  }
}

// ---------------------------------------------------------------- parsing

/** Parse authenticatorData (L3 §6.1). */
export function parseAuthData(ad) {
  if (!isBytes(ad) || ad.length < 37) throw fail('authenticatorData');
  const flags = ad[32];
  const out = {
    rpIdHash: ad.slice(0, 32),
    up: !!(flags & 0x01), uv: !!(flags & 0x04), be: !!(flags & 0x08), bs: !!(flags & 0x10), at: !!(flags & 0x40), ed: !!(flags & 0x80),
    signCount: ((ad[33] << 24) >>> 0) + ((ad[34] << 16) | (ad[35] << 8) | ad[36]),
  };
  if (out.bs && !out.be) throw fail('backup state without backup eligibility');
  if (out.at) {
    if (ad.length < 37 + 16 + 2) throw fail('attested data');
    out.aaguid = ad.slice(37, 53);
    const n = (ad[53] << 8) | ad[54];
    if (n < 1 || n > 1023 || ad.length < 55 + n) throw fail('credential id');
    out.credId = ad.slice(55, 55 + n);
    const { value, end } = cbor(ad, 55 + n);
    out.coseKey = value;
    if (!out.ed && end !== ad.length) throw fail('trailing bytes in authenticatorData');
  }
  return out;
}

// A minimal CBOR reader for COSE keys: unsigned and negative integers, byte and text strings, maps. Nothing else.
function cbor(b, o) {
  const head = () => {
    if (o >= b.length) throw fail('cbor');
    const ib = b[o++];
    const mt = ib >> 5;
    let ai = ib & 31;
    let v;
    if (ai < 24) v = ai;
    else if (ai === 24) v = b[o++];
    else if (ai === 25) { v = (b[o] << 8) | b[o + 1]; o += 2; }
    else if (ai === 26) { v = ((b[o] << 24) >>> 0) + ((b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]); o += 4; }
    else throw fail('cbor length');
    return { mt, v };
  };
  const item = (depth) => {
    if (depth > 4) throw fail('cbor depth');
    const { mt, v } = head();
    if (mt === 0) return v;
    if (mt === 1) return -1 - v;
    if (mt === 2 || mt === 3) {
      if (o + v > b.length) throw fail('cbor string');
      const s = b.slice(o, o + v);
      o += v;
      return mt === 2 ? s : new TextDecoder('utf-8', { fatal: true }).decode(s);
    }
    if (mt === 5) {
      if (v > 16) throw fail('cbor map');
      const m = new Map();
      for (let i = 0; i < v; i++) {
        const k = item(depth + 1);
        if (m.has(k)) throw fail('cbor duplicate key');
        m.set(k, item(depth + 1));
      }
      return m;
    }
    throw fail('cbor type');
  };
  const value = item(0);
  return { value, end: o };
}

/** Without its leading zero bytes: the form every browser imports (Chromium refuses a JWK "n" that starts with 0). */
function unpadded(b) {
  let i = 0;
  while (i < b.length - 1 && b[i] === 0) i++;
  return b.subarray(i);
}

/** Import a public key for COSE; a key the browser refuses is a refusal like any other, never a raw DOMException. */
async function importCose(format, key, algorithm) {
  try {
    return await getSubtle().importKey(format, key, algorithm, true, ['verify']);
  } catch {
    throw fail('COSE key does not import');
  }
}

function bitLength(b) {
  let i = 0;
  while (i < b.length && b[i] === 0) i++;
  return i === b.length ? 0 : (b.length - i - 1) * 8 + (32 - Math.clz32(b[i]));
}

/** COSE_Key → SPKI bytes (P-256 ES256, or RSA RS256 with n ≥ 2048 bits). */
export async function coseToSpki(cose) {
  if (!(cose instanceof Map)) throw fail('COSE key');
  const kty = cose.get(1);
  const alg = cose.get(3);
  const subtle = getSubtle();
  if (kty === 2 && alg === -7 && cose.get(-1) === 1) {
    const x = cose.get(-2);
    const y = cose.get(-3);
    if (!isBytes(x) || !isBytes(y) || x.length !== 32 || y.length !== 32) throw fail('EC2 point');
    const k = await importCose('raw', concat(Uint8Array.of(4), x, y), { name: 'ECDSA', namedCurve: 'P-256' });
    return { alg, spki: new Uint8Array(await subtle.exportKey('spki', k)) };
  }
  if (kty === 3 && alg === -257) {
    const n = cose.get(-1);
    const e = cose.get(-2);
    // Measure the modulus in bits, not bytes: zeros in front would let a 512-bit key pass (78's review, finding 7).
    if (!isBytes(n) || !isBytes(e) || bitLength(n) < 2048) throw fail('RSA modulus under 2048 bits');
    const k = await importCose('jwk', { kty: 'RSA', n: b64u(unpadded(n)), e: b64u(unpadded(e)), alg: 'RS256' }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' });
    return { alg, spki: new Uint8Array(await subtle.exportKey('spki', k)) };
  }
  throw fail('only ES256 and RS256 passkeys');
}

/**
 * Strict canonical DER for an ECDSA-P256 signature → IEEE P1363 (r || s). One SEQUENCE of exactly two INTEGERs,
 * definite short lengths, minimal encoding (a 0x00 only before a high bit), nothing after. High-S is allowed.
 */
export function derToP1363(der) {
  if (!isBytes(der) || der.length < 8 || der.length > 72 || der[0] !== 0x30 || der[1] !== der.length - 2) throw fail('signature encoding');
  let o = 2;
  const int = () => {
    if (der[o] !== 0x02) throw fail('signature encoding');
    const n = der[o + 1];
    if (n < 1 || n > 33 || o + 2 + n > der.length) throw fail('signature encoding');
    const v = der.subarray(o + 2, o + 2 + n);
    if (v[0] & 0x80) throw fail('negative integer');
    if (n > 1 && v[0] === 0 && !(v[1] & 0x80)) throw fail('non-minimal integer');
    o += 2 + n;
    const t = v[0] === 0 ? v.subarray(1) : v;
    if (t.length > 32) throw fail('integer too long');
    const out = new Uint8Array(32);
    out.set(t, 32 - t.length);
    return out;
  };
  const r = int();
  const s = int();
  if (o !== der.length) throw fail('trailing bytes in signature');
  return concat(r, s);
}

function clientData(cdj, type, challenge, origins) {
  if (!isBytes(cdj) || cdj.length > 2048) throw fail('clientDataJSON');
  let cd;
  try {
    cd = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(cdj));
  } catch {
    throw fail('clientDataJSON');
  }
  if (cd?.type !== type) throw fail('type');
  if (cd.challenge !== b64u(challenge)) throw fail('challenge');
  if (!origins.includes(cd.origin)) throw fail('origin');
  if (cd.crossOrigin !== undefined && cd.crossOrigin !== false) throw fail('cross-origin');
  if (cd.topOrigin !== undefined) throw fail('top origin');
  return cd;
}

async function verifySig(spki, alg, sig, data) {
  const subtle = getSubtle();
  try {
    if (alg === -7) {
      const k = await subtle.importKey('spki', spki, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
      return await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, k, derToP1363(sig), data);
    }
    if (alg === -257) {
      const k = await subtle.importKey('spki', spki, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
      return await subtle.verify('RSASSA-PKCS1-v1_5', k, sig, data);
    }
  } catch (e) {
    if (e?.code === 'uv-required') throw e;
    return false;
  }
  return false;
}

// ---------------------------------------------------------------- verification

/**
 * Verify an assertion. `cred` = the stored passkey { cred_id, spki, alg, be, count, user_handle }. `expect` =
 * { challenge (from Challenges.take), cls: 'admin' | 'person' | 'owner-phone' | 'admin-phone-invite', op, session: { kind: 'central' | 'device', local, profileId,
 * owner } , profileId }. Returns { count, counterWentBack, flags } or throws LinkError('uv-required').
 */
export async function verifyAssertion({ cred, id, cdj, ad, sig, userHandle }, expect) {
  if (!cred || !sameBytes(id, cred.cred_id)) throw fail('credential');
  if (!OP_CLASSES.get(expect.op)?.includes(expect.cls)) throw fail('this op is not in this class');
  const origins = expect.cls === 'admin' ? ORIGINS.admin : OWN_PHONE.includes(expect.cls) ? ORIGINS.person : expect.isOwner ? [...ORIGINS.person, ...ORIGINS.admin] : ORIGINS.person;
  const cd = clientData(cdj, 'webauthn.get', expect.challenge, origins);
  // Session condition (H-01, P-02, 78 note a): a person op only from a device session of that profile, never a local
  // seat; the owner may also act from the Central page.
  if (expect.cls === 'person') {
    const s = expect.session;
    const fromCentral = s?.kind === 'central';
    if (s?.local) throw fail('a shared-computer seat');
    if (fromCentral ? !expect.isOwner || cd.origin !== ORIGINS.admin[0] : !(s?.kind === 'device' && sameBytes(s.profileId, expect.profileId) && cd.origin === ORIGINS.person[0])) throw fail('session');
  } else if (OWN_PHONE.includes(expect.cls)) {
    // spec 001 FR-055 (b8): the owner approves a node, or an invitation (FR-067), from her own phone: only from a device of the
    // owner's profile marked «Es mío», never a shared seat; h binds what she saw (contracts/wire.md, invite.md).
    const s = expect.session;
    if (s?.kind !== 'device' || s.local || !s.ownerProfile || !s.mine) throw fail('an owner device marked as hers');
  } else if (expect.session?.kind !== 'central') {
    // the op table let only 'admin' reach here
    throw fail('admin ops only from the Central page');
  }
  const a = parseAuthData(ad);
  if (!sameBytes(a.rpIdHash, await sha256(utf8(RP_ID)))) throw fail('rpId');
  if (!a.up || !a.uv) throw fail('user presence and verification');
  if (a.be !== !!cred.be) throw fail('backup eligibility changed');
  if (userHandle !== undefined && userHandle !== null && !(isBytes(cred.user_handle) && sameBytes(userHandle, cred.user_handle))) throw fail('user handle');
  const counterWentBack = cred.count > 0 && a.signCount <= cred.count;
  if (counterWentBack && expect.cls === 'admin') throw fail('counter went back');
  const data = concat(ad, await sha256(cdj));
  if (!(await verifySig(cred.spki, cred.alg, sig, data))) throw fail('signature');
  return { count: Math.max(cred.count ?? 0, a.signCount), counterWentBack, flags: a };
}

/**
 * Verify a registration (webauthn.create) made through getAuthenticatorData() and getPublicKey(). Attestation is
 * 'none': this proves the client is consistent, not that an authenticator exists (P-06; the defence is on the
 * person's side). Returns the passkey record to store.
 */
export async function verifyRegistration({ id, cdj, ad, spki, alg }, { challenge, origins }) {
  if (alg !== -7 && alg !== -257) throw fail('algorithm');
  clientData(cdj, 'webauthn.create', challenge, origins);
  const a = parseAuthData(ad);
  if (!a.at) throw fail('no attested credential');
  if (!sameBytes(a.rpIdHash, await sha256(utf8(RP_ID)))) throw fail('rpId');
  if (!a.up || !a.uv) throw fail('user presence and verification');
  if (!sameBytes(a.credId, id)) throw fail('credential id');
  const fromCose = await coseToSpki(a.coseKey);
  if (fromCose.alg !== alg || !sameBytes(fromCose.spki, spki)) throw fail('public key does not match');
  return { cred_id: id.slice(), spki: spki.slice(), alg, be: a.be, bs: a.bs, aaguid: a.aaguid, count: a.signCount };
}
