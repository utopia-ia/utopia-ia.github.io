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
//     commitTs, retired: [{ gen, kpc }],
//     clockSeen?: [{ h, exp }], clockTs?, clockAhead? }
// `retired` keeps only the psk-confirmation keys of older generations (never
// the psks), newest first, so evidence 2 can check `pc` after the psk itself
// is deleted. See SECURITY.md, "Spec gaps", for why this is needed.
// The `clock*` fields are what this hub knows about msg1s it answered with
// `clock` because their ts was ahead (security review 2026-12, storage-sync-01;
// SECURITY.md §6 item 11). The mailbox can keep such a msg1 and deliver it
// again once the hub's clock reaches its ts, after the device fixed its clock
// and ratcheted. All three outlive every ratchet step and a re-pairing:
// - `clockSeen`: SHA-256 (hex) of each such msg1, kept until its ts + skew. The
//   same bytes again are dropped without a word: never answered, never evidence.
// - `clockTs`: the highest of those ts. A fresh msg1 at or below it that is NOT
//   one of them may be one the mailbox withheld while the clock was off, or a
//   copy of the device that pushed clockTs up on purpose. It is never silent:
//   `doubt`, an owner notice instead of a suspension.
// - `clockAhead`: how far ahead of the hub the furthest one was, in seconds. Over
//   CLOCK_FAR (rare on a real device) evidence 2 and 3 suspend as before, marked
//   `why: 'clock-far'`; evidence 4 stays a notice. So a copy that wants a doubt
//   instead of a suspension must keep clockTs under a day ahead.

import { LinkError } from './bytes.js';
import { pcKey, ratchetPsk, verifyPc } from './schedule.js';

export const TS_SKEW = 300; // ±5 min (§6.3)
export const RETIRED_KEEP = 8;
/** msg1 digests answered with `clock` that a hub record keeps (storage-sync-01). */
export const CLOCK_KEEP = 64;
/** A clock this far ahead (seconds) is rare on a real device: a doubt after it leans towards a copy. */
export const CLOCK_FAR = 86_400;

async function genKeys(gen, psk) {
  return { gen, psk, kpc: await pcKey(psk) };
}

/** The well-formed `clockSeen` entries of `rec`. */
function clockSeenOf(rec) {
  if (!Array.isArray(rec?.clockSeen)) return [];
  return rec.clockSeen.filter((e) => e && typeof e.h === 'string' && Number.isSafeInteger(e.exp));
}

/** Those still able to come back fresh at `now`. */
function liveClockSeen(rec, now) {
  return clockSeenOf(rec).filter((e) => e.exp > now);
}

/**
 * Initial hub record after pairing: committed = psk_dev_0, gen 0. `prev` is this device's record before a
 * re-pairing, if any: what it knew about msg1s answered with `clock` carries over, since the same device static still
 * authenticates them.
 */
export async function newHubRecord(psk0, now, prev = null) {
  const rec = { committed: await genKeys(0, psk0), pending: null, commitTs: now, retired: [] };
  if (!prev) return rec;
  const seen = liveClockSeen(prev, now);
  if (seen.length) rec.clockSeen = seen;
  if (Number.isSafeInteger(prev.clockTs)) rec.clockTs = prev.clockTs;
  if (Number.isSafeInteger(prev.clockAhead)) rec.clockAhead = prev.clockAhead;
  return rec;
}

/**
 * The hub is answering a msg1 with `clock`: remember it when its ts is ahead of the hub (`now`), before answering.
 * `digest` is the SHA-256 (hex) of that authenticated msg1. A ts behind the hub changes nothing (the same record comes
 * back): it was more than `skew` behind, so it can never be fresh again. Over CLOCK_KEEP digests, the one that expires
 * first goes.
 */
export function onClock(rec, ts, now, digest = null, skew = TS_SKEW) {
  if (!Number.isSafeInteger(ts) || ts <= now) return rec;
  let seen = liveClockSeen(rec, now);
  if (typeof digest === 'string' && digest && !seen.some((e) => e.h === digest)) {
    seen = [...seen, { h: digest, exp: ts + skew }];
    if (seen.length > CLOCK_KEEP) {
      let first = 0;
      for (let i = 1; i < seen.length; i++) if (seen[i].exp < seen[first].exp) first = i;
      seen.splice(first, 1);
    }
  }
  const clockTs = Number.isSafeInteger(rec.clockTs) ? Math.max(rec.clockTs, ts) : ts;
  const clockAhead = Number.isSafeInteger(rec.clockAhead) ? Math.max(rec.clockAhead, ts - now) : ts - now;
  return { ...rec, clockSeen: seen, clockTs, clockAhead };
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
 * @param o     { now, dedupeHit, digest }: `digest` is the SHA-256 (hex) of the authenticated msg1
 * @returns one of
 *   { action: 'drop' }                         silent (replay, stale retry, a msg1 answered with clock again)
 *   { action: 'answer', gen, psk, slot }       write msg2 with this psk
 *   { action: 'clock', gen, psk }              authenticated msg2 with err:{clock}
 *   { action: 'suspend', evidence: 2|3, why? } clone evidence, no msg2; why 'clock-far': at or below a clockTs that
 *                                              was once more than CLOCK_FAR ahead
 *   { action: 'notice', evidence: 4 }          hub fork / restored keys DB, no msg2
 *   { action: 'doubt', evidence: 2|3|4, far }  what would be evidence, at or below clockTs: owner notice, no msg2,
 *                                              no suspension (storage-sync-01); far only with evidence 4
 */
export async function classifyMsg1(rec, m, { now, dedupeHit = false, skew = TS_SKEW, digest = null }) {
  if (dedupeHit) return { action: 'drop', why: 'replay' };
  const { gen, ts, pc, ePub } = m;
  if (!Number.isSafeInteger(gen) || gen < 0 || gen > 0xffffffff || !Number.isSafeInteger(ts)) {
    throw new LinkError('protocol', 'bad gen/ts');
  }
  // The very msg1 this hub answered with `clock`, brought back by the mailbox once our clock reached its ts: never
  // answered again and never evidence. Only those bytes: a copy of the device that sends one gains nothing else.
  if (typeof digest === 'string' && clockSeenOf(rec).some((e) => e.h === digest)) {
    return { action: 'drop', why: 'clock-replay' };
  }
  const fresh = Math.abs(ts - now) <= skew;
  // At or below clockTs, what would be evidence may be a msg1 the mailbox withheld while this device's clock was off,
  // or a copy that pushed clockTs up on purpose with one far-future msg1. Never silence (the copy would hide). Within a
  // day ahead, no suspension either (the honest phone would pay): the owner is told. Further ahead, evidence 2 and 3
  // suspend as before: an honest mailbox never holds a frame, so that needs a hostile one AND a clock over a day ahead,
  // and a hostile mailbox can already deny service by dropping everything. Answers never depend on it: a device that
  // has just fixed its clock sends a ts below clockTs.
  const doubt = fresh && Number.isSafeInteger(rec.clockTs) && ts <= rec.clockTs;
  const far = Number.isSafeInteger(rec.clockAhead) && rec.clockAhead > CLOCK_FAR;
  const held = [rec.committed, rec.pending].filter(Boolean);
  const slot = held.find((k) => k.gen === gen);
  const top = rec.pending ? rec.pending.gen : rec.committed.gen;

  if (slot) {
    const ok = await verifyPc(slot.kpc, gen, ePub, pc);
    if (!ok) {
      if (!fresh) return { action: 'drop', why: 'stale' };
      if (doubt && far) return { action: 'suspend', evidence: 3, why: 'clock-far' };
      return doubt ? { action: 'doubt', evidence: 3, far } : { action: 'suspend', evidence: 3 };
    }
    if (!fresh) return { action: 'clock', gen, psk: slot.psk };
    return { action: 'answer', gen, psk: slot.psk, slot: slot === rec.pending ? 'pending' : 'committed' };
  }
  if (gen > top) {
    // Valid AEAD from the device static, gen we never issued: our key
    // material forked or was restored. Not the device's fault (§6.5 #4).
    if (!fresh) return { action: 'drop', why: 'stale' };
    return doubt ? { action: 'doubt', evidence: 4, far } : { action: 'notice', evidence: 4 };
  }
  // gen < committed: a withheld old msg1 has ts <= commit_ts (sent before the
  // commit); only a fresh one sent after the commit is evidence (§6.5 #2).
  if (!fresh || ts <= rec.commitTs + skew) return { action: 'drop', why: 'stale' };
  if (doubt && !far) return { action: 'doubt', evidence: 2, far };
  const marker = doubt ? { why: 'clock-far' } : {};
  const old = rec.retired.find((r) => r.gen === gen);
  if (old && !(await verifyPc(old.kpc, gen, ePub, pc))) {
    // Static key holder with a wrong pc for an old gen: still a fork.
    return { action: 'suspend', evidence: 2, pcValid: false, ...marker };
  }
  return { action: 'suspend', evidence: 2, pcValid: old ? true : null, ...marker };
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
  // `...rec` keeps the clock* fields: the commit right after a clock fix is exactly the step that replay waits for
  return { ...rec, committed: rec.pending, pending: null, commitTs: now, retired };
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
