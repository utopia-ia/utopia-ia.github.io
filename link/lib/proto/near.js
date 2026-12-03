// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Proximity (spec §5.5): a filter, not a proof. Input is what the transport
// read from getStats() for the selected pair: { local, remote, rtt, relay }
// where local/remote are { address?, type } (address undefined when the
// browser hides it behind an mDNS name).

import { LAN_RTT_CEILING_MS } from './common.js';

function v4(a) {
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(a || '');
  return m ? m.slice(1).map(Number) : null;
}
function privateV4(p) {
  return p && (p[0] === 10 || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168));
}
function privateV6(a) {
  return /^f[cd]/i.test(a || '') || /^fe[89ab]/i.test(a || '');
}
// A browser that hides the address behind its mDNS name («<uuid>.local») says nothing about where it is.
function mdnsName(a) {
  return /\.local\.?$/i.test(a || '');
}
function same24(a, b) {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

/** One side's verdict: 'near' | 'far' | 'unknown'. */
export function verdict(sel, { ceilingMs = LAN_RTT_CEILING_MS } = {}) {
  if (!sel) return 'unknown';
  if (sel.relay || sel.local?.type === 'relay' || sel.remote?.type === 'relay') return 'far';
  const rttOk = Number.isFinite(sel.rtt) && sel.rtt * 1000 < ceilingMs;
  const l = sel.local?.address;
  const r = sel.remote?.address;
  if (!r || mdnsName(r)) return 'unknown';
  const lp = v4(l);
  const rp = v4(r);
  if (lp && rp) return privateV4(lp) && privateV4(rp) && same24(lp, rp) && rttOk ? 'near' : 'far';
  if (rp) return privateV4(rp) && rttOk ? 'near' : 'far';
  if (privateV6(r)) return rttOk ? 'near' : 'far';
  return 'far';
}

/**
 * Pairing rule (§5.5): satellite near AND (hub near OR (hub unknown AND rtt below the ceiling)).
 * F1 addition, logged as «proximidad no verificable»: both sides unknown (browsers that hide
 * host addresses behind mDNS names on both ends) is accepted only on a host-to-host pair with
 * a LAN round trip and no ICE server configured, which during pairing is always the case
 * (iceServers = []), so the path cannot have left the local network through STUN or TURN.
 */
export function pairingNear(sat, hub, { rtt, hostPair, ceilingMs = LAN_RTT_CEILING_MS }) {
  const rttOk = Number.isFinite(rtt) && rtt * 1000 < ceilingMs;
  if (sat === 'far' || hub === 'far') return { ok: false };
  if (sat === 'near' && (hub === 'near' || (hub === 'unknown' && rttOk))) return { ok: true, verified: hub === 'near' };
  if (sat === 'unknown' && hub === 'near' && rttOk) return { ok: true, verified: false };
  if (sat === 'unknown' && hub === 'unknown' && rttOk && hostPair) return { ok: true, verified: false };
  return { ok: false };
}

/**
 * Where the phone was when it paired, for the owner to read next to the code: 'near' (same network,
 * verified), 'unverified' (looks local, this side cannot tell) or 'far'. It never stops a pairing
 * (owner's decision, 2026-11-28; SECURITY.md §12): the typed code and «Permitir» are the gates (§5.5 R4).
 */
export function pairingWhere(sat, hub, opts) {
  const n = pairingNear(sat, hub, opts);
  return n.ok ? (n.verified ? 'near' : 'unverified') : 'far';
}
