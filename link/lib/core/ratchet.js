// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Two-phase PSK ratchet and clone evidence (spec §6.3-§6.5, state machine
// §14.5). Pure state transitions over plain records that hold CryptoKeys, so
// they can be stored in IndexedDB as they are. No I/O, no clocks: callers
// pass `now` (hub clock, unix seconds).
//
// Hub record per device:
//   { committed: { gen, psk, kpc }, pending?: { gen, psk, kpc },
//     commitTs, retired: [{ gen, kpc }] }
// `retired` keeps only the psk-confirmation keys of older generations (never
// the psks), newest first, so evidence 2 can check `pc` after the psk itself
// is deleted. See SECURITY.md, "Spec gaps", for why this is needed.

import { LinkError } from './bytes.js';
import { pcKey, ratchetPsk, verifyPc } from './schedule.js';

export const TS_SKEW = 300; // ±5 min (§6.3)
export const RETIRED_KEEP = 8;

async function genKeys(gen, psk) {
  return { gen, psk, kpc: await pcKey(psk) };
}

/** Initial hub record after pairing: committed = psk_dev_0, gen 0. */
export async function newHubRecord(psk0, now) {
  return { committed: await genKeys(0, psk0), pending: null, commitTs: now, retired: [] };
}

/** Initial satellite record: { gen, psk }. */
export function newSatRecord(psk0) {
  return { gen: 0, psk: psk0 };
}

/**
 * Classify an authenticated reconnection msg1 (its AEAD under es+ss already
 * verified, so it comes from the holder of the device static key).
 *
 * @param rec   hub record
 * @param m     { gen, ts, pc, ePub } from msg1
 * @param o     { now, dedupeHit }
 * @returns one of
 *   { action: 'drop' }                         silent (replay, stale retry)
 *   { action: 'answer', gen, psk, slot }       write msg2 with this psk
 *   { action: 'clock', gen, psk }              authenticated msg2 with err:{clock}
 *   { action: 'suspend', evidence: 2|3 }       clone evidence, no msg2
 *   { action: 'notice', evidence: 4 }          hub fork / restored keys DB, no msg2
 */
export async function classifyMsg1(rec, m, { now, dedupeHit = false, skew = TS_SKEW }) {
  if (dedupeHit) return { action: 'drop', why: 'replay' };
  const { gen, ts, pc, ePub } = m;
  if (!Number.isSafeInteger(gen) || gen < 0 || gen > 0xffffffff || !Number.isSafeInteger(ts)) {
    throw new LinkError('protocol', 'bad gen/ts');
  }
  const fresh = Math.abs(ts - now) <= skew;
  const held = [rec.committed, rec.pending].filter(Boolean);
  const slot = held.find((k) => k.gen === gen);
  const top = rec.pending ? rec.pending.gen : rec.committed.gen;

  if (slot) {
    const ok = await verifyPc(slot.kpc, gen, ePub, pc);
    if (!ok) return fresh ? { action: 'suspend', evidence: 3 } : { action: 'drop', why: 'stale' };
    if (!fresh) return { action: 'clock', gen, psk: slot.psk };
    return { action: 'answer', gen, psk: slot.psk, slot: slot === rec.pending ? 'pending' : 'committed' };
  }
  if (gen > top) {
    // Valid AEAD from the device static, gen we never issued: our key
    // material forked or was restored. Not the device's fault (§6.5 #4).
    return fresh ? { action: 'notice', evidence: 4 } : { action: 'drop', why: 'stale' };
  }
  // gen < committed: a withheld old msg1 has ts <= commit_ts (sent before the
  // commit); only a fresh one sent after the commit is evidence (§6.5 #2).
  if (!fresh || ts <= rec.commitTs + skew) return { action: 'drop', why: 'stale' };
  const old = rec.retired.find((r) => r.gen === gen);
  if (old && !(await verifyPc(old.kpc, gen, ePub, pc))) {
    // Static key holder with a wrong pc for an old gen: still a fork.
    return { action: 'suspend', evidence: 2, pcValid: false };
  }
  return { action: 'suspend', evidence: 2, pcValid: old ? true : null };
}

/**
 * Key confirmation succeeded for a session that used `gen` (§6.3: only then
 * is a session committed). Resolves a pending generation either way.
 */
export function onConfirmed(rec, gen, now) {
  if (rec.pending && gen === rec.pending.gen) {
    // Lost ack: the satellite already moved on. Promote.
    return promote(rec, now);
  }
  if (gen === rec.committed.gen && rec.pending) {
    // Satellite never persisted the pending gen: discard it.
    return { ...rec, pending: null };
  }
  if (gen !== rec.committed.gen) throw new LinkError('protocol', 'confirmed gen is not held');
  return rec;
}

function promote(rec, now) {
  const retired = [{ gen: rec.committed.gen, kpc: rec.committed.kpc }, ...rec.retired].slice(0, RETIRED_KEEP);
  return { committed: rec.pending, pending: null, commitTs: now, retired };
}

/**
 * Step 1 (hub, after commit): derive psk_{n+1} from the committed psk and
 * this session's exporter `x`, keep it as pending. Returns the new record and
 * the `ratchet.commit{gen}` to send.
 */
export async function beginRatchet(rec, x) {
  if (rec.pending) throw new LinkError('protocol', 'ratchet already pending');
  const gen = rec.committed.gen + 1;
  if (gen > 0xffffffff) throw new LinkError('range', 'gen exhausted');
  const pending = await genKeys(gen, await ratchetPsk(rec.committed.psk, x));
  return { rec: { ...rec, pending }, commit: { gen } };
}

/** Step 3 (hub): `ratchet.ack{gen}` received. Anything else is ignored. */
export function onAck(rec, gen, now) {
  if (!rec.pending || gen !== rec.pending.gen) return rec;
  return promote(rec, now);
}

/**
 * Step 2 (satellite): `ratchet.commit{gen}` received in a committed session.
 * Persist the returned record before sending `ratchet.ack{gen}`; the old psk
 * is dropped with the old record.
 */
export async function satApplyCommit(sat, gen, x) {
  if (gen !== sat.gen + 1) throw new LinkError('protocol', 'unexpected ratchet gen');
  return { rec: { gen, psk: await ratchetPsk(sat.psk, x) }, ack: { gen } };
}
