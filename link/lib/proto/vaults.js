// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// The sealed profiles' vaults at the Central (spec 001 S3; contracts/wire.md §Versions and §Rules,
// contracts/profile-record.md §Vaults). The Central stores each sealed person's vault and the versions it keeps. It
// checks the shape, the chain and the signatures, and copies the vault's public fields into the profile record. It
// never opens a ring: that takes the person's passkey or sheet.
//
// Stored, in the state store (one transaction for each write, D-15):
//   vault:<profile_id>       { bytes, at }                 the newest version
//   vault-prev:<profile_id>  [{ ver, g, at, bytes }]       the versions kept, newest first
//   profiles                 the records, with the copies (recordFieldsOf)

import { LinkError, b64url, b64urlDecode } from '../core/bytes.js';
import { SEAL_FIELDS, passkeyFromLegacy } from '../core/profile-keys.js';
import { parseVault, verifyKeyChain, verifyLink, verifySignature } from '../core/person-vault.js';

/** The newest previous versions kept, plus the newest one older than KEEP_OLD_MS (contracts/wire.md §Versions). */
export const KEEP_NEWEST = 5;
export const KEEP_OLD_MS = 30 * 86_400_000;
/** At most this many stored versions per profile and day; over it, 'busy' (contracts/wire.md §Rules, rates). */
export const PUTS_PER_DAY = 30;

const invalid = (why) => new LinkError('vault-invalid', why);

/** The vault's public fields as the profile record keeps them (contracts/profile-record.md): copies, never trusted over it. */
export function recordFieldsOf(parsed) {
  const o = parsed.outer;
  return {
    sealed: true, person_id: b64url(o.personId), lineage_id: b64url(o.lineageId),
    seal_pub: { eid: b64url(o.sealPub.eid), ec: b64url(o.sealPub.ec), kem: b64url(o.sealPub.kem) },
    sig_pub: b64url(o.sigPub), vault_ver: o.ver, vault_g: o.g, inbox_pub: null, epoch: null,
  };
}

/**
 * Check a new version of a profile's vault before the Central stores it (contracts/wire.md §Rules, the hub's
 * column). Returns the parsed version. Throws LinkError:
 *   'stale'          `base` is not the stored version (the writer built on an older one);
 *   'vault-invalid'  anything about the bytes: shape, limits, kind, ways in, version, chain, signature, person_id.
 * @param profile  the profile record it is for
 * @param current  the stored version's bytes, or null
 * @param bytes    the new version
 * @param base     the version the writer built on (0 when there is none)
 * @param takenBy  (person_id b64url) => the profile_id that already uses it, or null (C-11)
 */
export async function checkVersion({ profile, current, bytes, base, takenBy }) {
  let next;
  try {
    next = parseVault(bytes);
  } catch (e) {
    throw invalid(e?.text || 'shape');
  }
  const prev = current ? parseVault(current) : null;
  const stored = prev ? prev.outer.ver : 0;
  if (base !== stored) throw new LinkError('stale', `the stored version is ${stored}`);
  const o = next.outer;
  if (o.kind !== profile.kind) throw invalid('kind');
  if (o.ver <= base) throw invalid('the version did not go up');
  // The ways in: a sheet for an owner or an adult, parents and no sheet for a child (contracts/wire.md §Rules).
  const types = o.unlock.map((u) => u.t);
  const waysIn = profile.kind === 'child' ? types.includes('parent') && !types.includes('sheet') : types.includes('sheet') && !types.includes('parent');
  if (!waysIn) throw invalid('ways in');
  const pid = b64url(o.personId);
  const owner = takenBy(pid);
  if (owner !== null && owner !== profile.profile_id) throw invalid('the person_id of another profile');
  if (prev) {
    try {
      await verifyLink(prev, next);
    } catch (e) {
      throw invalid(e?.text || 'chain');
    }
  } else if (profile.sealed) {
    // A Central that lost its copy (D-16): only the vault this profile had, at a newer version, signed by the key the
    // record last saw or by the next generation that key signed (78's review of S3a). The ids alone are public.
    if (pid !== profile.person_id || b64url(o.lineageId) !== profile.lineage_id || o.ver <= profile.vault_ver) throw invalid('not the vault this profile had');
    if (!(await verifyKeyChain(b64urlDecode(profile.sig_pub), profile.vault_g, next))) throw invalid('not signed by the key this profile had');
  } else if (!(await verifySignature(next))) {
    throw invalid('signature');
  }
  return next;
}

/**
 * The versions kept once `replaced` (the version a new one replaces) joins them (contracts/wire.md §Versions): the
 * KEEP_NEWEST newest, plus the newest one older than KEEP_OLD_MS. Never dropped by generation: the Central cannot see
 * cut_g, and a device refuses a restore older than it (D-04).
 * @param kept      [{ ver, g, at, bytes }], newest first
 * @param replaced  { ver, g, at, bytes }
 */
export function keepVersions(kept, replaced, now) {
  const all = [replaced, ...kept].sort((a, b) => b.ver - a.ver);
  const out = all.slice(0, KEEP_NEWEST);
  const old = all.find((v) => now - v.at > KEEP_OLD_MS);
  if (old && !out.includes(old)) out.push(old);
  return out;
}

/** Stored versions per profile and day, in memory (contracts/wire.md §Rules, rates). */
export class VaultRates {
  constructor() {
    this.days = new Map(); // profile_id -> { day, n }
  }

  take(profileId, now) {
    const day = Math.floor(now / 86_400_000);
    const r = this.days.get(profileId);
    const n = r && r.day === day ? r.n : 0;
    if (n >= PUTS_PER_DAY) throw new LinkError('busy', 'too many vault versions today');
    this.days.set(profileId, { day, n: n + 1 });
  }
}

/**
 * Format 2 → 3 (proto/common.js DATA_VER; spec 001 S3): what to write and delete, together with data_ver, in one
 * transaction. Every stored profile record gets the seal fields (null); the owner record takes its passkey from the
 * state key `owner`, which then goes. Nothing could read it afterwards: code at 2 refuses data at 3 (newer-data) and
 * the data floor keeps a release below 3 from going live (78's review of S3a). An owner record never stored is made
 * by load(), which takes the passkey from `owner` the same way (Hub.load).
 */
export async function migrateTo3(state) {
  const profiles = await state.get('profiles');
  if (!Array.isArray(profiles)) return { puts: [], deletes: [] };
  const owner = (await state.get('owner')) ?? null;
  let moved = false;
  const next = profiles.map((p) => {
    const r = { ...p };
    for (const k of SEAL_FIELDS) if (!(k in r)) r[k] = null;
    if (r.kind === 'owner' && !Array.isArray(r.passkeys)) {
      r.passkeys = owner ? [passkeyFromLegacy(owner)] : [];
      moved = true;
    }
    return r;
  });
  return { puts: [['profiles', next]], deletes: moved && owner ? ['owner'] : [] };
}

/**
 * On every load, the copies of each sealed profile are rebuilt from its stored vault (D-15). A stored vault that no
 * longer parses leaves the record as it was: its bytes stay, and a device of the person heals them (D-16).
 */
export async function refreshSealed(profiles, state) {
  for (const [id, p] of profiles) {
    if (!p.sealed) continue;
    const v = await state.get(`vault:${id}`);
    if (!v?.bytes) continue;
    try {
      Object.assign(p, recordFieldsOf(parseVault(v.bytes)));
    } catch {
      /* kept as it was */
    }
  }
}

/** The version and generation of stored vault bytes. */
export function versionOf(bytes) {
  const o = parseVault(bytes).outer;
  return { ver: o.ver, g: o.g };
}
