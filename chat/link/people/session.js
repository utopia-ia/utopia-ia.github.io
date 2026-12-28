// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// One message to one device (plan §Sessions 1, 3, 7): X3DH when first, the
// Double Ratchet, then the sealed envelope.
//
//   inner = 0x01 || flags (bit 0: carries init) || u16 cert length
//           || sender's device certificate (canonical JSON)
//           || [init (x3dh.encodeInit)] || ratchet header (73) || ratchet ciphertext
//
// The certificate tells the receiver which contact and device sent it; the
// receiver accepts it only for a device in the contact's current roster (not
// removed). The ratchet's associated data binds both person ids and device
// ids, so a certificate swapped for another one never decrypts. The
// initiator keeps sending `init` until the first message back arrives (as
// Signal does); the responder's session keeps the replay key of the `init`
// that started it, so those repeats go to it and never start another.
//
// Neither side accepts a suite below the best one both certificates list.
//
// Session objects are plain data plus CryptoKeys (storable in IndexedDB):
//   { suite, ad, state (ratchet-dr), init (or null), replay_key (responder,
//     or null), them: {personId, deviceId}, live (live messages sent since
//     the last stored one; absent = 0) }

import { LinkError, concat, isBytes, readU16be, u16be, u8 } from '../core/bytes.js';
import { canonicalBytes, parseCanonical } from '../core/canon.js';
import { HEADER_LEN, decrypt as drDecrypt, encrypt as drEncrypt, initInitiator, initResponder } from './ratchet-dr.js';
import { BUCKETS, OVERHEAD, open, seal } from './envelope.js';
import { verifyCert } from './identity.js';
import { LIVE_ONLY, MAX_LIVE_RUN, decodeContent, encodeContent } from './message.js';
import { KNOWN_SUITES, checkNoDowngrade, checkSuite, dec, enc, equalCT, exactKeys } from './common.js';
import { decodeInit, encodeInit, initReplayKey, initiate, respond } from './x3dh.js';

const VERSION = 1;
const MAX_CERT = 4096;
/** The one size of a live envelope: the smallest bucket (home/wire.js LIVE_ENV). */
export const LIVE_SIZE = OVERHEAD + BUCKETS[0];

/** The suites a verified device lists; missing features fail closed. */
function suitesOf(device) {
  const s = device?.features?.suites;
  if (!Array.isArray(s) || !s.length) throw new LinkError('schema', 'device features (from its verified certificate) are required');
  return s;
}

export function encodeInner({ cert, init = null, header, ct }) {
  const c = canonicalBytes(cert);
  if (c.length > MAX_CERT) throw new LinkError('length', 'certificate too large');
  if (!isBytes(header) || header.length !== HEADER_LEN) throw new LinkError('length', 'ratchet header');
  return concat(u8(VERSION), u8(init ? 1 : 0), u16be(c.length), c, init ? encodeInit(init) : new Uint8Array(0), header, ct);
}

export function decodeInner(b) {
  if (!isBytes(b) || b.length < 4) throw new LinkError('length', 'inner');
  if (b[0] !== VERSION) throw new LinkError('schema', 'inner version');
  if (b[1] > 1) throw new LinkError('schema', 'inner flags');
  const n = readU16be(b, 2);
  if (n > MAX_CERT || 4 + n > b.length) throw new LinkError('length', 'inner certificate');
  const cert = parseCanonical(b.subarray(4, 4 + n), { maxLength: MAX_CERT });
  exactKeys(cert, ['body', 'sig']);
  let off = 4 + n;
  let init = null;
  if (b[1] === 1) {
    const r = decodeInit(b, off);
    init = r.init;
    off += r.used;
  }
  if (off + HEADER_LEN + 16 > b.length) throw new LinkError('length', 'inner truncated');
  return { cert, init, header: b.slice(off, off + HEADER_LEN), ct: b.slice(off + HEADER_LEN) };
}

/** Who the certificate says sent this; the caller looks the contact up by person_id. */
export function claimedSender(inner) {
  return { personId: dec(inner.cert.body?.person_id, 16, 'person_id'), deviceId: dec(inner.cert.body?.device_id, 16, 'device_id') };
}

/**
 * Sender: a new session to one device. `me` = { dk, personId, deviceId },
 * `them` = verified certificate fields of that device, `bundle` checked with
 * x3dh.verifyBundle, `mySuites` = the suites this device speaks.
 */
export async function startSession({ me, them, bundle, kem, mySuites = KNOWN_SUITES }) {
  checkNoDowngrade(bundle.suite, mySuites, suitesOf(them));
  const { sk, ad, init } = await initiate({ me, them, bundle, kem });
  const state = await initInitiator(sk, bundle.spk_pub);
  return { suite: init.suite, ad, state, init, replay_key: null, them: { personId: them.personId, deviceId: them.deviceId } };
}

/**
 * Encrypt `content` (a message.js object) and seal it to the session's device.
 * Returns { session, envelope }.
 *
 * `live`: a LIVE_ONLY kind (typing, presence) for the home's live path, which
 * hands it only to a device watching its inbox right now and never stores it;
 * every other kind is stored. A live message the device misses is a gap in
 * its chain, so a session sends at most MAX_LIVE_RUN of them between two
 * stored ones, typing and presence together, and only once the other side has
 * answered: until then every message repeats `init`, which does not fit the
 * one live size.
 */
export async function sendMessage({ session, myCert, them, content, live = false }) {
  if (!equalCT(them.deviceId, session.them.deviceId)) throw new LinkError('identity', 'session is for another device');
  if (content?.kind === 'request') throw new LinkError('schema', 'a request goes to a request inbox (handle.js sealRequest), not through a session');
  if (LIVE_ONLY.includes(content?.kind) !== (live === true)) throw new LinkError('schema', live ? 'only a live-only kind goes live' : 'a live-only kind goes only live');
  const run = live ? (session.live ?? 0) + 1 : 0;
  if (live && session.init) throw new LinkError('state', 'live only once the other side has answered');
  if (run > MAX_LIVE_RUN) throw new LinkError('range', 'too many live messages since the last stored one');
  const { state, header, ct } = await drEncrypt(session.state, encodeContent(content), session.ad);
  const inner = encodeInner({ cert: myCert, init: session.init, header, ct });
  const envelope = await seal({ suite: session.suite, inboxId: them.inboxId, dkPub: them.dkPub, inner });
  if (live && envelope.length !== LIVE_SIZE) throw new LinkError('length', 'a live message fits the smallest envelope');
  return { session: { ...session, state, live: run }, envelope };
}

/** Receiver, step 1: open the envelope with this device's key and read the inner layer. */
export async function openEnvelope({ me, envelope }) {
  const { suite, inner } = await open({ dk: me.dk, dkPub: me.dkPub, inboxId: me.inboxId, envelope });
  const parsed = decodeInner(inner);
  if (parsed.init && parsed.init.suite !== suite) throw new LinkError('suite', 'envelope and init disagree on the suite');
  return { suite, ...parsed };
}

/**
 * Receiver, step 2: check the certificate against the contact's IK (found by
 * claimedSender) and the contact's current roster as verified by
 * identity.verifyRoster ({ body, devices } or { devices, removed }). A device
 * that is not in the roster, or was removed, is refused even with a valid
 * certificate. Returns the sender device's fields as the roster lists them.
 */
export async function verifySender(contactIkPub, inner, roster) {
  if (!roster || !Array.isArray(roster.devices)) throw new LinkError('identity', "the contact's current roster is required");
  const c = await verifyCert(contactIkPub, inner.cert);
  const removed = new Set(roster.removed ?? roster.body?.removed ?? []);
  const id = enc(c.deviceId);
  if (removed.has(id)) throw new LinkError('identity', 'the sending device was removed');
  const listed = roster.devices.find((d) => equalCT(d.deviceId, c.deviceId) && equalCT(d.personId, c.personId));
  if (!listed) throw new LinkError('identity', "the sending device is not in the contact's roster");
  return listed;
}

/**
 * Receiver, before step 3: what to do with an inbound message from one
 * device. `session` = the session held for that device (or null), `seen` =
 * Set of replay keys of every `init` already processed while its SPK is kept.
 *   'use'   decrypt with `session`
 *   'new'   acceptSession, then decrypt with the new session
 *   'drop'  a repeat of an `init` whose session is gone, or no session at all
 */
export function routeInbound({ session, init, seen }) {
  if (!init) return session ? 'use' : 'drop';
  const key = initReplayKey(init);
  if (session && session.replay_key === key) return 'use';
  if (seen?.has(key)) return 'drop';
  return 'new';
}

/**
 * Receiver, step 3 for a message carrying `init`: the session it starts.
 * `spkPair`, `opk` and `kemPriv` are the prekeys init names (`kemPriv` may be
 * a Map or lookup by kem_id, see x3dh.pickKemKey; `kemId` names a single
 * one); `mySuites` = the suites this device speaks. The caller ran
 * routeInbound, adds the session's replay_key to `seen`, and deletes the
 * one-time prekey after commit.
 */
export async function acceptSession({ me, sender, init, spkPair, opk = null, kemPriv = null, kemId = null, kem, mySuites = KNOWN_SUITES }) {
  checkSuite(init.suite);
  checkNoDowngrade(init.suite, mySuites, suitesOf(sender));
  const { sk, ad } = await respond({ me, them: sender, init, keys: { spk: spkPair.privateKey, opk, kemPriv, kemId }, kem });
  return { suite: init.suite, ad, state: initResponder(sk, spkPair), init: null, replay_key: initReplayKey(init), them: { personId: sender.personId, deviceId: sender.deviceId } };
}

/**
 * Receiver, last step: decrypt into checked content. `live`: the envelope came
 * as a live event (home wire LIVE). Returns { session, content }.
 */
export async function receiveMessage({ session, sender, inner, now, live = false }) {
  if (!equalCT(sender.deviceId, session.them.deviceId) || !equalCT(sender.personId, session.them.personId)) throw new LinkError('identity', 'session is for another device');
  const { state, plaintext } = await drDecrypt(session.state, inner.header, inner.ct, session.ad, now);
  const content = decodeContent(plaintext);
  // A request comes only from a request inbox (message.js checkRequest), never through a session or a group.
  if (content.kind === 'request') throw new LinkError('schema', 'a request comes only from a request inbox');
  // Typing and presence come only live, and nothing else does: a stored «typing» or
  // «en línea» would show long after, and a live text would be a message no home
  // keeps for the other devices.
  if (LIVE_ONLY.includes(content.kind) !== (live === true)) throw new LinkError('schema', live ? 'only a live-only kind comes live' : 'a live-only kind comes only live');
  // The first message back ends the need to repeat `init`.
  return { session: { ...session, state, init: null }, content };
}

