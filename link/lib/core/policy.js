// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Parental policy, Central side (spec §27.2): defaults, issuing (monotonic
// version, expiry at most 7 days after issue), the exit-code verifier, and
// the ECDSA-P256 signature with the Central's non-extractable `policy_sign`
// key over the canonical JSON text.
//
// Owner decision (2026-11-08), overriding the spec defaults: for every age
// band `tools.web_search` and `offline.local_model` start ON. They stay
// filtered: web results reach the model only through the Central's input
// filter (§27.2 step 7), and the local model runs with the signed kids
// prompt and the signed local word list (§27.3). See SECURITY.md §10.

import { LinkError, b64url, utf8 } from './bytes.js';
import { getSubtle, randomBytes } from './primitives.js';
import { canonicalJson } from './canon.js';
import { pbkdf2Code } from './kids-exit.js';
import { AGE_BANDS, MIN_PBKDF2_ITER, POLICY_MAX_TTL_MS, validatePolicy } from './policy-verify.js';

export const DEFAULT_PBKDF2_ITER = 600_000;
/** Default daily minutes per age band (the parent edits them). */
export const DAILY_MINUTES = Object.freeze({ '3-5': 45, '6-8': 60, '9-12': 90 });
const ALL_DAYS = [1, 2, 3, 4, 5, 6, 7];

/** The Central's `policy_sign` key: ECDSA P-256, private part non-extractable. */
export async function newPolicySigner() {
  const kp = await getSubtle().generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  return { privateKey: kp.privateKey, publicKey: new Uint8Array(await getSubtle().exportKey('raw', kp.publicKey)) };
}

/** Verifier for the 6-digit parent code: {salt, iterations, hash} (base64url). */
export async function makeExitVerifier(code, { iterations = DEFAULT_PBKDF2_ITER, salt = randomBytes(16) } = {}) {
  if (typeof code !== 'string' || !/^[0-9]{6}$/.test(code)) throw new LinkError('range', 'the parent code is six digits');
  if (!Number.isSafeInteger(iterations) || iterations < MIN_PBKDF2_ITER) throw new LinkError('range', 'PBKDF2 iterations');
  return { salt: b64url(salt), iterations, hash: b64url(await pbkdf2Code(code, salt, iterations)) };
}

/**
 * Default policy fields for a child profile (everything but v, version,
 * issued_at and expires_at). `parents` are the profile ids the child may
 * send to and receive from; `exit` the code verifier.
 */
export function defaultKidsPolicy({ profileId, ageBand, tz = 'Europe/Madrid', parents = [], filterSha256, exit, parentPasskeys }) {
  if (!AGE_BANDS.includes(ageBand)) throw new LinkError('policy-invalid', 'age band');
  return {
    profile_id: profileId,
    tools: { hablar: true, dibujar: true, cuentos: true, preguntar: true, musica: true, video: false, web_search: true, apps: false },
    content: { level: 'estricto', age_band: ageBand },
    schedule: { tz, windows: [{ days: ALL_DAYS, from: '09:00', to: '20:00' }], daily_minutes: DAILY_MINUTES[ageBand] },
    sharing: { may_send: true, to: [...parents], approval: 'none', receive_from: [...parents], albums: [] },
    downloads: false,
    external_links: false,
    offline: { local_model: true, tools: ['pintar', 'mis_cosas', 'cuentos_guardados', 'canciones_guardadas'] },
    activity_view: 'resumen',
    exit: { code_verifier: exit, ...(parentPasskeys?.length ? { parent_passkeys: parentPasskeys } : {}) },
    kids_system_prompt_id: `kids-es-${ageBand}@1`,
    local_filter_list_sha256: filterSha256,
  };
}

/** A new policy version after `prev` (or the first one), valid from `now` for `ttl` (≤ 7 days). */
export function issuePolicy(prev, fields, now, ttl = POLICY_MAX_TTL_MS) {
  if (!Number.isSafeInteger(ttl) || ttl <= 0 || ttl > POLICY_MAX_TTL_MS) throw new LinkError('policy-invalid', 'ttl beyond 7 days');
  const { v: _v, version: _ver, issued_at: _i, expires_at: _e, ...rest } = fields;
  return validatePolicy({ ...rest, v: 1, version: (prev?.version ?? 0) + 1, issued_at: now, expires_at: now + ttl });
}

/** {policy: canonical text, sig: base64url(r || s)}. */
export async function signPolicy(signer, policy) {
  validatePolicy(policy);
  const text = canonicalJson(policy);
  const sig = new Uint8Array(await getSubtle().sign({ name: 'ECDSA', hash: 'SHA-256' }, signer.privateKey, utf8(text)));
  return { policy: text, sig: b64url(sig) };
}
