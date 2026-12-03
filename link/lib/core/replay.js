// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// msg1 deduplication over a rolling window (spec §6.3: 10 minutes) and the
// ±5 minute timestamp check. Entries are SHA-256 of the whole msg1.
//
// Revision 4.1: the cache is fed only with msg1s that already authenticated
// (pairing: its AEAD under the psk-derived keys verified; reconnection: its
// AEAD under es+ss verified). The API enforces it by taking the responder's
// Handshake, not raw bytes, so junk from the RV can never fill the cache. If
// it is full anyway the oldest entry goes, which is safe because the
// timestamp window still refuses anything older than 5 minutes.

import { LinkError, toHex } from './bytes.js';
import { sha256 } from './primitives.js';

export class ReplayCache {
  constructor({ ttlSeconds = 600, max = 4096 } = {}) {
    this.ttl = ttlSeconds;
    this.max = max;
    this.seen = new Map(); // hex -> expiry (insertion ordered)
  }

  prune(now) {
    for (const [k, exp] of this.seen) {
      if (exp > now) break;
      this.seen.delete(k);
    }
  }

  /**
   * `hs` is a responder Handshake that has successfully read msg1. Returns
   * true if that msg1 was already seen inside the window (a replay or a
   * byte-identical repeat), and records it otherwise.
   */
  async checkAndAdd(hs, now) {
    const msg = hs?.authenticatedFirstMessage?.();
    if (!msg) throw new LinkError('protocol', 'replay cache takes only authenticated msg1');
    this.prune(now);
    const key = toHex(await sha256(msg));
    if (this.seen.has(key)) return true;
    if (this.seen.size >= this.max) this.seen.delete(this.seen.keys().next().value);
    this.seen.set(key, now + this.ttl);
    return false;
  }
}

export function tsFresh(ts, now, skew = 300) {
  return Number.isSafeInteger(ts) && Math.abs(ts - now) <= skew;
}
