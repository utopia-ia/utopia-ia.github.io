// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Leaving kids mode on the child's device (spec §27.5, §14.10).
//
// Parent code: 6 digits; the verifier PBKDF2-SHA256(code, salt, iterations)
// lives inside the signed policy. Escalating lockout kept on the device:
// three free tries, then each further failure locks for 1, 5, 15 and 60
// minutes, then only the Central can lift it. The lock counts down on the
// monotonic clock while Elffuss is open, so changing the wall clock does not
// shorten it; the remaining time is persisted on every check, so a restart
// does not either. A failure is written to storage before the code is
// checked, so killing the app during the check gains nothing. Failures are
// queued for the parent and acknowledged once the Central has them.
//
// Parent passkey: a WebAuthn assertion (RP link.elffuss.com, user
// verification required) over a challenge the iPad made, checked against a
// public key listed in the signed policy. The iPad's own screen lock is never
// a parent credential: only keys the parent registered and the Central
// signed into the policy count.

import { LinkError, b64url, b64urlDecode, concat, equalCT, readU32be, utf8 } from './bytes.js';
import { getSubtle, sha256 } from './primitives.js';
import { label } from './schedule.js';

export const FREE_TRIES = 3;
export const LOCK_STEPS_MS = Object.freeze([60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000]);
export const LINK_RP = 'link.elffuss.com';
export const LINK_ORIGIN = 'https://link.elffuss.com';
const CODE = /^[0-9]{6}$/;

// ---------------------------------------------------------------- PBKDF2 code

/** PBKDF2-SHA256(code, salt, iterations) → 32 bytes. */
export async function pbkdf2Code(code, salt, iterations) {
  const k = await getSubtle().importKey('raw', utf8(code), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await getSubtle().deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, k, 256));
}

/** True if `code` matches the policy's verifier {salt, iterations, hash} (base64url fields). */
export async function checkExitCode(code, verifier) {
  if (typeof code !== 'string' || !CODE.test(code)) return false;
  const want = b64urlDecode(verifier.hash, 32);
  return equalCT(await pbkdf2Code(code, b64urlDecode(verifier.salt, 16), verifier.iterations), want);
}

// ---------------------------------------------------------------- lockout

export class ExitLock {
  static async open({ store, key = 'kids-exit' }) {
    const l = new ExitLock();
    l.store = store;
    l.key = key;
    const r = (await store.get(key)) ?? {};
    l.fails = r.fails ?? 0;
    l.remaining = r.remaining ?? 0;
    l.centralOnly = r.centralOnly ?? false;
    l.pending = r.pending ?? 0;
    l.lastMono = null;
    return l;
  }

  save() {
    return this.store.put(this.key, { fails: this.fails, remaining: this.remaining, centralOnly: this.centralOnly, pending: this.pending });
  }

  /** Start of an app session: the monotonic clock restarts here. */
  async begin(mono) {
    this.lastMono = mono;
  }

  elapsed(mono) {
    return this.lastMono === null ? 0 : Math.max(0, mono - this.lastMono);
  }

  /** Count down the lock by the monotonic time since the last call, and persist. */
  async tick(mono) {
    const e = this.elapsed(mono);
    this.lastMono = mono;
    if (this.remaining > 0) {
      this.remaining = Math.max(0, this.remaining - e);
      await this.save();
    }
  }

  state(mono) {
    const remainingMs = Math.max(0, this.remaining - this.elapsed(mono));
    return { locked: this.centralOnly || remainingMs > 0, centralOnly: this.centralOnly, remainingMs };
  }

  /**
   * One code attempt. Resolves {ok:true} or {ok:false, code:'wrong'|'kids-locked',
   * remainingMs, centralOnly}. While locked the code is not even checked.
   */
  async attempt(code, verifier, mono) {
    await this.tick(mono);
    if (this.centralOnly || this.remaining > 0) return { ok: false, code: 'kids-locked', remainingMs: this.remaining, centralOnly: this.centralOnly };
    this.fails += 1;
    this.pending += 1;
    await this.save(); // on disk before the check
    if (await checkExitCode(code, verifier)) {
      this.fails = 0;
      this.pending -= 1;
      await this.save();
      return { ok: true };
    }
    const step = this.fails - FREE_TRIES - 1;
    if (step >= LOCK_STEPS_MS.length) this.centralOnly = true;
    else if (step >= 0) this.remaining = LOCK_STEPS_MS[step];
    await this.save();
    if (this.centralOnly || this.remaining > 0) return { ok: false, code: 'kids-locked', remainingMs: this.remaining, centralOnly: this.centralOnly };
    return { ok: false, code: 'wrong', triesLeft: FREE_TRIES - this.fails };
  }

  pendingFailures() {
    return this.pending;
  }

  /** The Central has logged `n` failures for the parent. */
  async ackFailures(n) {
    this.pending = Math.max(0, this.pending - n);
    await this.save();
  }

  /** The parent unlocked it at the Central, or with their passkey on the iPad. */
  async resetByCentral() {
    this.fails = 0;
    this.remaining = 0;
    this.centralOnly = false;
    await this.save();
  }

  resetByParent() {
    return this.resetByCentral();
  }
}

// ---------------------------------------------------------------- parent passkey

/** challenge = SHA-256("elffuss-link/v1/kids-exit" || profile_id (16) || nonce (32)), nonce fresh per exit popup. */
export async function exitChallenge(profileId, nonce) {
  if (!(nonce instanceof Uint8Array) || nonce.length !== 32) throw new LinkError('range', 'nonce must be 32 bytes');
  return sha256(concat(label('kids-exit'), b64urlDecode(profileId, 16), nonce));
}

const wa = (why) => new LinkError('webauthn', why);

/** Strict DER ECDSA signature (SEQUENCE of two minimal positive INTEGERs) → r || s (64 bytes). */
export function derToP1363(der) {
  if (!(der instanceof Uint8Array) || der.length < 8 || der.length > 72 || der[0] !== 0x30 || der[1] !== der.length - 2) throw wa('signature encoding');
  const out = new Uint8Array(64);
  let o = 2;
  for (let i = 0; i < 2; i++) {
    if (der[o] !== 0x02) throw wa('signature encoding');
    const n = der[o + 1];
    const v = der.subarray(o + 2, o + 2 + n);
    if (n < 1 || v.length !== n) throw wa('signature encoding');
    if (v[0] & 0x80) throw wa('negative integer');
    if (v[0] === 0 && (n === 1 || !(v[1] & 0x80))) throw wa('non-minimal integer');
    const x = v[0] === 0 ? v.subarray(1) : v;
    if (x.length > 32) throw wa('integer too long');
    out.set(x, i * 32 + 32 - x.length);
    o += 2 + n;
  }
  if (o !== der.length) throw wa('trailing bytes');
  return out;
}

const td = new TextDecoder('utf-8', { fatal: true });

/**
 * Check a parent assertion `{credential_id, authenticator_data,
 * client_data_json, signature}` (base64url) against the policy's
 * exit.parent_passkeys. `counters` (Map cred_id → last signCount) is the
 * device's persisted counter table. Throws LinkError('not-found') for a
 * credential the policy does not list, ('webauthn') for anything else.
 */
export async function verifyParentAssertion({ assertion: a, policy, challenge, counters, rpId = LINK_RP, origin = LINK_ORIGIN }) {
  if (!a || typeof a !== 'object' || Object.keys(a).sort().join(',') !== 'authenticator_data,client_data_json,credential_id,signature') throw wa('assertion shape');
  const entry = (policy?.exit?.parent_passkeys ?? []).find((p) => p.cred_id === a.credential_id);
  if (!entry) throw new LinkError('not-found', 'not a parent credential');
  let authData;
  let cdj;
  let sig;
  let pub;
  try {
    authData = b64urlDecode(a.authenticator_data);
    cdj = b64urlDecode(a.client_data_json);
    sig = derToP1363(b64urlDecode(a.signature));
    pub = b64urlDecode(entry.pubkey, 65);
  } catch (e) {
    throw e?.code === 'webauthn' ? e : wa('encoding');
  }
  if (authData.length < 37) throw wa('authenticator data');
  if (!equalCT(authData.subarray(0, 32), await sha256(utf8(rpId)))) throw wa('RP id');
  const flags = authData[32];
  if (!(flags & 0x01)) throw wa('user presence');
  if (!(flags & 0x04)) throw wa('user verification required');
  const signCount = readU32be(authData, 33);
  let cd;
  try {
    cd = JSON.parse(td.decode(cdj));
  } catch {
    throw wa('client data');
  }
  if (cd?.type !== 'webauthn.get') throw wa('type');
  if (cd.challenge !== b64url(challenge)) throw wa('challenge');
  if (cd.origin !== origin) throw wa('origin');
  if (cd.crossOrigin === true || 'topOrigin' in cd) throw wa('cross-origin');
  const key = await getSubtle().importKey('raw', pub, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']).catch(() => {
    throw wa('public key');
  });
  const okSig = await getSubtle().verify({ name: 'ECDSA', hash: 'SHA-256' }, key, sig, concat(authData, await sha256(cdj)));
  if (!okSig) throw wa('signature');
  const prev = counters.get(entry.cred_id) ?? 0;
  if ((signCount !== 0 || prev !== 0) && signCount <= prev) throw wa('signature counter did not increase');
  counters.set(entry.cred_id, signCount);
  return { ok: true, cred_id: entry.cred_id, signCount };
}

// ---------------------------------------------------------------- kids session (§14.10)

/**
 * Which interface the child device shows. Kids mode on every launch; after
 * a parent exit the adult interface, still in the child profile, until a few
 * idle minutes pass or the app is relaunched.
 */
export class KidsSession {
  constructor({ idleMs = 3 * 60_000 } = {}) {
    this.idleMs = idleMs;
    this.mode = 'kids';
    this.profileKind = 'child';
    this.last = 0;
  }

  launch(mono) {
    this.mode = 'kids';
    this.last = mono;
    return this.mode;
  }

  exitGranted(mono) {
    this.mode = 'adult';
    this.last = mono;
    return this.mode;
  }

  activity(mono) {
    this.last = mono;
  }

  tick(mono) {
    if (this.mode === 'adult' && mono - this.last > this.idleMs) this.mode = 'kids';
    return this.mode;
  }
}
