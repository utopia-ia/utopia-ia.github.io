// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Parental policy, device side (spec §27.2, §14.10): the closed schema both
// sides use, signature check with the Central's pinned `policy_pub`, the
// stored copy with a monotonic version floor (no rollback), expiry →
// strictest offline set, and the per-activity check the kids shell runs on
// every route (it reads nothing from the URL).
//
//   signed = {policy: canonical JSON text, sig: base64url(ECDSA-P256-SHA256 r||s)}

import { LinkError, b64url, b64urlDecode, utf8 } from './bytes.js';
import { getSubtle, sha256 } from './primitives.js';
import { parseCanonical } from './canon.js';
import { hhmmToMinutes, isValidTz } from './kids-schedule.js';

export const POLICY_MAX_TTL_MS = 7 * 86_400_000;
export const MIN_PBKDF2_ITER = 100_000;
export const MAX_PBKDF2_ITER = 10_000_000;
export const KIDS_TOOLS = Object.freeze(['hablar', 'dibujar', 'cuentos', 'preguntar', 'musica', 'video', 'web_search', 'apps']);
export const OPTIONAL_KIDS_TOOLS = Object.freeze(['camara']);
export const OFFLINE_TOOLS = Object.freeze(['pintar', 'mis_cosas', 'cuentos_guardados', 'canciones_guardadas']);
/** Tools that talk to a model: on the Central, or offline to the local model if the policy allows. */
export const MODEL_TOOLS = Object.freeze(['hablar', 'preguntar', 'cuentos']);
export const AGE_BANDS = Object.freeze(['3-5', '6-8', '9-12']);
export const STRICT_OFFLINE = Object.freeze({ local_model: false, tools: Object.freeze(['pintar', 'mis_cosas']) });

const B64_16 = /^[A-Za-z0-9_-]{22}$/;
const B64_32 = /^[A-Za-z0-9_-]{43}$/;
const B64_65 = /^[A-Za-z0-9_-]{87}$/;
const HOST = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const MAX_TEXT = 16 * 1024;

const bad = (why) => new LinkError('policy-invalid', why);
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const isInt = (v, lo, hi) => Number.isSafeInteger(v) && v >= lo && v <= hi;

function exact(o, keys, opt = [], where = 'policy') {
  if (!isObj(o)) throw bad(`${where}: not an object`);
  for (const k of Object.keys(o)) if (!keys.includes(k) && !opt.includes(k)) throw bad(`${where}.${k}: unknown field`);
  for (const k of keys) if (!(k in o)) throw bad(`${where}.${k}: missing`);
}

function idList(v, max, where) {
  if (!Array.isArray(v) || v.length > max || new Set(v).size !== v.length || !v.every((x) => typeof x === 'string' && B64_16.test(x))) throw bad(where);
}

/** Closed schema of `policy` v1. Returns it or throws LinkError('policy-invalid'). */
export function validatePolicy(p) {
  exact(p, ['v', 'profile_id', 'version', 'issued_at', 'expires_at', 'tools', 'content', 'schedule', 'sharing', 'downloads', 'external_links', 'offline', 'activity_view', 'exit', 'kids_system_prompt_id', 'local_filter_list_sha256']);
  if (p.v !== 1) throw bad('v');
  if (typeof p.profile_id !== 'string' || !B64_16.test(p.profile_id)) throw bad('profile_id');
  if (!isInt(p.version, 1, Number.MAX_SAFE_INTEGER)) throw bad('version');
  if (!isInt(p.issued_at, 0, Number.MAX_SAFE_INTEGER) || !isInt(p.expires_at, 0, Number.MAX_SAFE_INTEGER)) throw bad('times');
  if (p.expires_at <= p.issued_at || p.expires_at - p.issued_at > POLICY_MAX_TTL_MS) throw bad('expires_at must be within 7 days of issued_at');
  // `camara` (the kids camera, 2026-12-05) is optional: devices accept it before any Central writes it, so a rule set
  // with it never reaches a device that would refuse the whole policy. Absent, the device offers the camera.
  exact(p.tools, KIDS_TOOLS, OPTIONAL_KIDS_TOOLS, 'tools');
  for (const t of KIDS_TOOLS) if (typeof p.tools[t] !== 'boolean') throw bad(`tools.${t}`);
  for (const t of OPTIONAL_KIDS_TOOLS) if (t in p.tools && typeof p.tools[t] !== 'boolean') throw bad(`tools.${t}`);
  exact(p.content, ['level', 'age_band'], ['web_allowlist'], 'content');
  if (p.content.level !== 'estricto') throw bad('content.level');
  if (!AGE_BANDS.includes(p.content.age_band)) throw bad('content.age_band');
  if ('web_allowlist' in p.content) {
    const w = p.content.web_allowlist;
    if (!Array.isArray(w) || w.length > 100 || !w.every((h) => typeof h === 'string' && HOST.test(h))) throw bad('content.web_allowlist');
  }
  exact(p.schedule, ['tz', 'windows', 'daily_minutes'], [], 'schedule');
  if (!isValidTz(p.schedule.tz)) throw bad('schedule.tz');
  if (!isInt(p.schedule.daily_minutes, 0, 24 * 60)) throw bad('schedule.daily_minutes');
  if (!Array.isArray(p.schedule.windows) || p.schedule.windows.length > 21) throw bad('schedule.windows');
  for (const w of p.schedule.windows) {
    exact(w, ['days', 'from', 'to'], [], 'schedule.window');
    if (!Array.isArray(w.days) || w.days.length < 1 || w.days.length > 7 || new Set(w.days).size !== w.days.length || !w.days.every((d) => isInt(d, 1, 7))) throw bad('schedule.window.days');
    const from = hhmmToMinutes(w.from);
    const to = hhmmToMinutes(w.to);
    if (from === null || to === null || from >= to) throw bad('schedule.window: from < to, same day');
  }
  exact(p.sharing, ['may_send', 'to', 'approval', 'receive_from', 'albums'], [], 'sharing');
  if (typeof p.sharing.may_send !== 'boolean') throw bad('sharing.may_send');
  if (!['none', 'parent'].includes(p.sharing.approval)) throw bad('sharing.approval');
  idList(p.sharing.to, 16, 'sharing.to');
  idList(p.sharing.receive_from, 16, 'sharing.receive_from');
  idList(p.sharing.albums, 64, 'sharing.albums');
  // v1: never downloads of originals, never external links (stripped on the Central anyway).
  if (p.downloads !== false) throw bad('downloads');
  if (p.external_links !== false) throw bad('external_links');
  exact(p.offline, ['local_model', 'tools'], [], 'offline');
  if (typeof p.offline.local_model !== 'boolean') throw bad('offline.local_model');
  if (!Array.isArray(p.offline.tools) || new Set(p.offline.tools).size !== p.offline.tools.length || !p.offline.tools.every((t) => OFFLINE_TOOLS.includes(t))) throw bad('offline.tools');
  if (!['off', 'resumen', 'completo'].includes(p.activity_view)) throw bad('activity_view');
  exact(p.exit, ['code_verifier'], ['parent_passkeys'], 'exit');
  exact(p.exit.code_verifier, ['salt', 'iterations', 'hash'], [], 'exit.code_verifier');
  const cv = p.exit.code_verifier;
  if (!B64_16.test(cv.salt) || !B64_32.test(cv.hash) || !isInt(cv.iterations, MIN_PBKDF2_ITER, MAX_PBKDF2_ITER)) throw bad('exit.code_verifier');
  if ('parent_passkeys' in p.exit) {
    const pk = p.exit.parent_passkeys;
    if (!Array.isArray(pk) || pk.length > 8) throw bad('exit.parent_passkeys');
    for (const x of pk) {
      exact(x, ['cred_id', 'pubkey'], [], 'exit.parent_passkey');
      if (typeof x.cred_id !== 'string' || !/^[A-Za-z0-9_-]{1,1366}$/.test(x.cred_id) || !B64_65.test(x.pubkey)) throw bad('exit.parent_passkey');
    }
  }
  if (p.kids_system_prompt_id !== `kids-es-${p.content.age_band}@1`) throw bad('kids_system_prompt_id must be the prompt of the age band');
  if (typeof p.local_filter_list_sha256 !== 'string' || !B64_32.test(p.local_filter_list_sha256)) throw bad('local_filter_list_sha256');
  return p;
}

/** Verify a signed policy against the Central's `policy_pub` (65-byte P-256 point). */
export async function verifySignedPolicy(signed, pub) {
  if (!isObj(signed) || Object.keys(signed).sort().join(',') !== 'policy,sig' || typeof signed.policy !== 'string' || signed.policy.length > MAX_TEXT || typeof signed.sig !== 'string') throw bad('signed policy shape');
  let sig;
  let key;
  try {
    sig = b64urlDecode(signed.sig, 64);
    key = await getSubtle().importKey('raw', pub, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  } catch {
    throw new LinkError('policy-signature', 'bad signature or key encoding');
  }
  if (!(await getSubtle().verify({ name: 'ECDSA', hash: 'SHA-256' }, key, sig, utf8(signed.policy)))) throw new LinkError('policy-signature', 'signature does not verify');
  let p;
  try {
    p = parseCanonical(signed.policy, { maxLength: MAX_TEXT });
  } catch (e) {
    throw bad(e.message);
  }
  return validatePolicy(p);
}

// ---------------------------------------------------------------- effective policy (§14.10)

const NO_TOOLS = Object.freeze(Object.fromEntries(KIDS_TOOLS.map((t) => [t, false])));

/**
 * What the device may do at `now`: {state: 'valid'|'expired'|'missing', tools,
 * offline, schedule, policy}. Expired or missing → no Central tools and the
 * strictest offline set until a fresh policy arrives. Time limits of an
 * expired policy still apply.
 */
export function effectivePolicy(policy, now) {
  if (!policy) return { state: 'missing', tools: { ...NO_TOOLS }, offline: { ...STRICT_OFFLINE, tools: [...STRICT_OFFLINE.tools] }, schedule: null, policy: null };
  if (now >= policy.expires_at) return { state: 'expired', tools: { ...NO_TOOLS }, offline: { ...STRICT_OFFLINE, tools: [...STRICT_OFFLINE.tools] }, schedule: policy.schedule, policy };
  return { state: 'valid', tools: { ...policy.tools }, offline: { local_model: policy.offline.local_model, tools: [...policy.offline.tools] }, schedule: policy.schedule, policy };
}

/**
 * May the child open `activity` now? `online` = a committed session with the
 * Central; `filterOk` = the local word list matches the signed hash (needed
 * for the local model). Anything that is not a known activity — a route,
 * a URL parameter, a deep link — is `policy`.
 */
export function activityAllowed(eff, activity, { online, filterOk = false } = {}) {
  if (OFFLINE_TOOLS.includes(activity)) return eff.offline.tools.includes(activity) ? { ok: true } : { ok: false, code: online ? 'policy' : 'offline' };
  if (!KIDS_TOOLS.includes(activity)) return { ok: false, code: 'policy' };
  if (!eff.tools[activity]) return { ok: false, code: 'policy' };
  if (online) return { ok: true };
  if (MODEL_TOOLS.includes(activity) && eff.offline.local_model && filterOk) return { ok: true };
  return { ok: false, code: 'offline' };
}

/** The device's copy of the word list matches the hash the Central signed. */
export async function filterListMatches(bytes, policy) {
  return !!policy && b64url(await sha256(bytes)) === policy.local_filter_list_sha256;
}

// ---------------------------------------------------------------- stored copy

/**
 * The signed policy on the child's device. The Central's key is pinned on
 * first use (it arrives inside the authenticated session); the version is a
 * floor that never goes down, also when the stored copy is found tampered
 * and dropped.
 */
export class PolicyStore {
  static async open({ store, profileId, key = 'kids-policy' }) {
    const s = new PolicyStore();
    Object.assign(s, { store, profileId, key, current: null });
    const r = (await store.get(key)) ?? {};
    s.pub = r.pub ?? null;
    s.floor = r.floor ?? 0;
    s.signed = r.signed ?? null;
    if (s.signed && s.pub) {
      try {
        const p = await verifySignedPolicy(s.signed, b64urlDecode(s.pub, 65));
        if (p.profile_id !== profileId || p.version !== s.floor) throw bad('stored copy');
        s.current = p;
      } catch {
        s.signed = null; // tampered or foreign: drop it, keep the floor and the pinned key
        await s.save();
      }
    }
    return s;
  }

  save() {
    return this.store.put(this.key, { pub: this.pub, floor: this.floor, signed: this.signed });
  }

  /** Verify and store a signed policy from the Central. Throws on rollback, conflict, other key or profile. */
  async accept(received, pub) {
    const signed = { policy: received?.policy, sig: received?.sig };
    const pubText = b64url(pub);
    if (this.pub && this.pub !== pubText) throw new LinkError('policy-key', 'policy signed by another Central key');
    const p = await verifySignedPolicy(signed, pub);
    if (p.profile_id !== this.profileId) throw bad('policy of another profile');
    if (p.version < this.floor) throw new LinkError('policy-rollback', `version ${p.version} is older than ${this.floor}`);
    if (p.version === this.floor && this.signed && this.signed.policy !== signed.policy) throw new LinkError('policy-conflict', 'same version, different content');
    this.pub = pubText;
    this.floor = p.version;
    this.signed = { policy: signed.policy, sig: signed.sig };
    this.current = p;
    await this.save();
    return p;
  }

  effective(now) {
    return effectivePolicy(this.current, now);
  }
}
