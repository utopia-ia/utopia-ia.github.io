// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Identity of a person (plan §Keys and identity):
//
//   person_id   SHA-256(IK_pub)[0:16]
//   device_id   SHA-256(DK_pub)[0:16]
//   inbox_id    SHA-256("…/inbox" || tok)[0:16]
//   cap hash    SHA-256("…/cap" || cap)[0:16]
//
// A device certificate and the roster (the list of a person's devices) are
// canonical JSON bodies signed by IK. Rosters form a hash chain: `prev` is
// SHA-256("…/roster-hash" || canonical previous roster body), `removed` only
// grows, a device that leaves `certs` must be listed in `removed`, and a
// removed device is never admitted again. Two rosters for the same seq, a
// roster that does not chain, or anything signed by an identity after it was
// replaced is a fork. A replacement identity carries `removed` over.
//
// A child's roster carries `attest` (the Central-signed device list), every
// link of it, and a child identity is never replaced (the parent re-enrols the
// child at the Central): on a chain whose roster carries `attest`, a roster
// without it, or a replacement, is a fork.
//
// The eighteen words: nine (99 bits) from each person's own fingerprint
// (5 200 rounds of SHA-256 over their IK), the lower person_id's nine first.
// A man in the middle needs a second preimage for each half, not one
// collision.

import { LinkError, concat, isBytes } from '../core/bytes.js';
import { canonicalBytes } from '../core/canon.js';
import { sha256 } from '../core/primitives.js';
import { WORDS } from '../proto/wordlist-es.js';
import { HASH_LEN, ID_LEN, KNOWN_SUITES, L, checkDisplayName, nfc, checkId, checkPub, checkTs, compareBytes, dec, enc, equalCT, exactKeys, hash16 } from './common.js';
import { mustVerify, sign } from './sig.js';

export const MAX_DEVICES = 8;
export const MAX_ROSTER_LINKS = 16;
export const FP_ROUNDS = 5200;
export const WORDS_PER_PERSON = 9;
export const MAX_PERSON_NAME = 40;
const ZERO_HASH = new Uint8Array(HASH_LEN);
const KIND = /^[a-z][a-z0-9.]{0,31}$/;

export function personId(ikPub) {
  return hash16(checkPub(ikPub, 'identity key'));
}

export function deviceId(dkPub) {
  return hash16(checkPub(dkPub, 'device key'));
}

export function inboxIdFromTok(tok) {
  if (!isBytes(tok) || tok.length !== 32) throw new LinkError('range', 'tok must be 32 bytes');
  return hash16(L('inbox'), tok);
}

export function capHash(cap) {
  checkId(cap, 'cap');
  return hash16(L('cap'), cap);
}

// ---------------------------------------------------------------- signed objects

async function signBody(ik, label, body) {
  return { body, sig: enc(await sign(ik, concat(L(label), canonicalBytes(body)))) };
}

async function verifySigned(ikPub, label, signed, what) {
  exactKeys(signed, ['body', 'sig']);
  await mustVerify(ikPub, dec(signed.sig, 64, 'sig'), concat(L(label), canonicalBytes(signed.body)), what);
  return signed.body;
}

// ---------------------------------------------------------------- device certificate

function checkFeatures(f) {
  exactKeys(f, ['proto', 'suites', 'kinds']);
  if (f.proto !== 1) throw new LinkError('schema', 'features.proto');
  if (!Array.isArray(f.suites) || f.suites.length < 1 || f.suites.some((s) => !KNOWN_SUITES.includes(s))) throw new LinkError('schema', 'features.suites');
  if (new Set(f.suites).size !== f.suites.length) throw new LinkError('schema', 'features.suites repeats');
  if (!Array.isArray(f.kinds) || f.kinds.length > 64 || f.kinds.some((k) => typeof k !== 'string' || !KIND.test(k))) throw new LinkError('schema', 'features.kinds');
  if (new Set(f.kinds).size !== f.kinds.length) throw new LinkError('schema', 'features.kinds repeats');
  return f;
}

/** Sign a certificate for one device of the person whose IK this is. */
export async function makeCert(ik, { ikPub, dkPub, inboxId, features, created }) {
  checkFeatures(features);
  const body = {
    v: 1,
    person_id: enc(await personId(ikPub)),
    device_id: enc(await deviceId(dkPub)),
    dk_pub: enc(checkPub(dkPub, 'device key')),
    inbox_id: enc(checkId(inboxId, 'inbox_id')),
    features,
    created: checkTs(created, 'created'),
  };
  return signBody(ik, 'cert', body);
}

/** Verify a certificate under the person's IK and return its decoded fields. */
export async function verifyCert(ikPub, signed) {
  const b = await verifySigned(ikPub, 'cert', signed, 'device certificate');
  exactKeys(b, ['v', 'person_id', 'device_id', 'dk_pub', 'inbox_id', 'features', 'created']);
  if (b.v !== 1) throw new LinkError('schema', 'cert version');
  const pid = dec(b.person_id, ID_LEN, 'person_id');
  if (!equalCT(pid, await personId(ikPub))) throw new LinkError('identity', 'certificate is for another person');
  const dkPub = checkPub(dec(b.dk_pub, 65, 'dk_pub'), 'device key');
  const did = dec(b.device_id, ID_LEN, 'device_id');
  if (!equalCT(did, await deviceId(dkPub))) throw new LinkError('identity', 'device_id does not match dk_pub');
  checkFeatures(b.features);
  checkTs(b.created, 'created');
  return { personId: pid, deviceId: did, dkPub, inboxId: dec(b.inbox_id, ID_LEN, 'inbox_id'), features: b.features, created: b.created };
}

// ---------------------------------------------------------------- roster

/** Hash that names a roster body (the chain link). Never covers the signature. */
export async function rosterHash(body) {
  return sha256(concat(L('roster-hash'), canonicalBytes(body)));
}

/**
 * Build and sign the next roster. `prev` is the previous roster body (null for
 * seq 0 of a new identity) and `prevHash` overrides it for a replacement, whose
 * seq 0 chains to the last roster of the old identity.
 */
export async function makeRoster(ik, { ikPub, seq, prev = null, prevHash = null, certs, removed = [], attest = null, ts }) {
  const link = prevHash ?? (prev ? await rosterHash(prev) : ZERO_HASH);
  const body = {
    v: 1,
    person_id: enc(await personId(ikPub)),
    seq,
    prev: enc(link),
    certs,
    removed: [...new Set(removed)].sort(),
    attest,
    ts: checkTs(ts),
  };
  await checkRosterShape(body);
  return signBody(ik, 'roster', body);
}

async function checkRosterShape(b) {
  exactKeys(b, ['v', 'person_id', 'seq', 'prev', 'certs', 'removed', 'attest', 'ts']);
  if (b.v !== 1) throw new LinkError('schema', 'roster version');
  if (!Number.isSafeInteger(b.seq) || b.seq < 0) throw new LinkError('schema', 'roster seq');
  dec(b.prev, HASH_LEN, 'prev');
  if (!Array.isArray(b.certs) || b.certs.length < 1 || b.certs.length > MAX_DEVICES) throw new LinkError('schema', 'roster certs');
  if (!Array.isArray(b.removed) || b.removed.length > 4096) throw new LinkError('schema', 'roster removed');
  for (let i = 0; i < b.removed.length; i++) {
    dec(b.removed[i], ID_LEN, 'removed');
    if (i > 0 && !(b.removed[i - 1] < b.removed[i])) throw new LinkError('schema', 'removed must be sorted and unique');
  }
  if (b.attest !== null && (typeof b.attest !== 'object' || Array.isArray(b.attest))) throw new LinkError('schema', 'attest');
  checkTs(b.ts);
}

/**
 * Verify a signed roster under IK on its own (not its place in the chain).
 * Returns { body, devices: [cert fields] }.
 */
export async function verifyRoster(ikPub, signed) {
  const body = await verifySigned(ikPub, 'roster', signed, 'roster');
  await checkRosterShape(body);
  if (!equalCT(dec(body.person_id, ID_LEN, 'person_id'), await personId(ikPub))) throw new LinkError('identity', 'roster is for another person');
  const removed = new Set(body.removed);
  const seen = new Set();
  const devices = [];
  for (const c of body.certs) {
    const d = await verifyCert(ikPub, c);
    const k = enc(d.deviceId);
    if (seen.has(k)) throw new LinkError('schema', 'device listed twice');
    if (removed.has(k)) throw new LinkError('identity', 'a removed device is listed');
    seen.add(k);
    devices.push(d);
  }
  return { body, devices };
}

/**
 * What a contact holds for a person: their current IK, the current roster and
 * the identities they replaced. Plain data, storable as is.
 */
export async function newChain(ikPub, signedRoster) {
  const { body } = await verifyRoster(ikPub, signedRoster);
  return { ik_pub: enc(ikPub), roster: signedRoster, roster_hash: enc(await rosterHash(body)), seq: body.seq, retired: [] };
}

/**
 * Offer a roster to a held chain. Returns { status, chain? }:
 *   'ok'      it is the next link; `chain` is the new state
 *   'same'    already held
 *   'stale'   older than what is held
 *   'gap'     newer by more than one: ask for the missing links
 *   'fork'    same seq with other content, a broken link, `removed` shrank,
 *             signed by an identity that was replaced, or, on a child's chain
 *             (the held roster carries `attest`), a roster without `attest`
 *             at any seq
 * Anything that does not verify throws.
 */
export async function offerRoster(chain, signed) {
  const ikPub = dec(chain.ik_pub, 65, 'ik_pub');
  for (const r of chain.retired) {
    try {
      await verifyRoster(dec(r.ik_pub, 65, 'ik_pub'), signed);
      return { status: 'fork' };
    } catch {
      /* not signed by that retired identity */
    }
  }
  const { body } = await verifyRoster(ikPub, signed);
  const held = chain.roster.body;
  // Every roster of a child carries attest (message.md, roster): one the
  // child's IK signed without it is no link of this chain, older, next or
  // further ahead (F1b review, person-card-kid-attest-droppable).
  if (held.attest !== null && body.attest === null) return { status: 'fork' };
  const h = await rosterHash(body);
  if (body.seq === chain.seq) return { status: equalCT(h, dec(chain.roster_hash, HASH_LEN)) ? 'same' : 'fork' };
  if (body.seq < chain.seq) return { status: 'stale' };
  if (body.seq > chain.seq + 1) return { status: 'gap' };
  if (body.prev !== chain.roster_hash) return { status: 'fork' };
  if (!keepsRemoved(held, body)) return { status: 'fork' };
  return { status: 'ok', chain: { ...chain, roster: signed, roster_hash: enc(h), seq: body.seq } };
}

/** `next` keeps every device `held` removed, and lists in `removed` every device that left `certs`. */
function keepsRemoved(held, next) {
  const now = new Set(next.removed);
  for (const d of held.removed) if (!now.has(d)) return false;
  const listed = new Set(next.certs.map((c) => c.body?.device_id));
  for (const c of held.certs) {
    const d = c.body?.device_id;
    if (!listed.has(d) && !now.has(d)) return false;
  }
  return true;
}

/** Apply up to MAX_ROSTER_LINKS links in order; stops at the first non-'ok'. */
export async function offerRosterLinks(chain, links) {
  if (!Array.isArray(links) || links.length > MAX_ROSTER_LINKS) throw new LinkError('range', 'too many roster links');
  let c = chain;
  for (const l of links) {
    const r = await offerRoster(c, l);
    if (r.status === 'same' || r.status === 'stale') continue;
    if (r.status !== 'ok') return r;
    c = r.chain;
  }
  return { status: c === chain ? 'same' : 'ok', chain: c };
}

// ---------------------------------------------------------------- identity replacement

/**
 * «Quitar (perdido o robado)»: a new IK' signed over by the old IK and by IK'.
 * `roster` is the new identity's seq-0 roster, chained to `lastRosterBody` of
 * the old identity (built with makeRoster(..., { prevHash })).
 */
export async function makeRotation({ oldIk, oldIkPub, newIk, newIkPub, roster, name, ts }) {
  const body = { v: 1, old_ik_pub: enc(checkPub(oldIkPub)), new_ik_pub: enc(checkPub(newIkPub)), roster, name: checkName(nfc(name)), ts: checkTs(ts) };
  const msg = concat(L('rotation'), canonicalBytes(body));
  return { body, sig_old: enc(await sign(oldIk, msg)), sig_new: enc(await sign(newIk, msg)) };
}

function checkName(n) {
  return checkDisplayName(n, MAX_PERSON_NAME, 'name');
}

/**
 * Offer an identity replacement to a held chain. Returns { status, chain? }:
 *   'ok'    the chain moves to the new IK (the UI marks the contact unverified)
 *   'fork'  a second replacement of an identity already replaced, one that
 *           does not follow the held roster, or any replacement of a child
 *           identity (the held roster carries `attest`)
 */
export async function offerRotation(chain, rot) {
  exactKeys(rot, ['body', 'sig_old', 'sig_new']);
  const b = rot.body;
  exactKeys(b, ['v', 'old_ik_pub', 'new_ik_pub', 'roster', 'name', 'ts']);
  if (b.v !== 1) throw new LinkError('schema', 'rotation version');
  checkName(b.name);
  checkTs(b.ts);
  const oldPub = checkPub(dec(b.old_ik_pub, 65, 'old_ik_pub'));
  const newPub = checkPub(dec(b.new_ik_pub, 65, 'new_ik_pub'));
  if (equalCT(oldPub, newPub)) throw new LinkError('identity', 'rotation to the same key');
  const msg = concat(L('rotation'), canonicalBytes(b));
  await mustVerify(oldPub, dec(rot.sig_old, 64, 'sig_old'), msg, 'rotation (old key)');
  await mustVerify(newPub, dec(rot.sig_new, 64, 'sig_new'), msg, 'rotation (new key)');
  if (chain.retired.some((r) => r.ik_pub === b.old_ik_pub)) return { status: 'fork' };
  if (b.old_ik_pub !== chain.ik_pub) throw new LinkError('identity', 'rotation for another identity');
  // Never from a child identity (message.md, rotation): the parent re-enrols the child at the Central.
  if (chain.roster.body.attest !== null) return { status: 'fork' };
  const { body: nr } = await verifyRoster(newPub, b.roster);
  if (nr.seq !== 0 || nr.prev !== chain.roster_hash) return { status: 'fork' };
  if (!keepsRemoved(chain.roster.body, nr)) return { status: 'fork' };
  return {
    status: 'ok',
    chain: {
      ik_pub: b.new_ik_pub,
      roster: b.roster,
      roster_hash: enc(await rosterHash(nr)),
      seq: 0,
      retired: [...chain.retired, { ik_pub: chain.ik_pub, last_roster_hash: chain.roster_hash }],
    },
  };
}

// ---------------------------------------------------------------- fingerprints and the eighteen words

/** fp = h_5200, h_0 = "…/fp" || IK_pub || person_id, h_{i+1} = SHA-256(h_i || IK_pub). */
export async function fingerprint(ikPub) {
  checkPub(ikPub, 'identity key');
  let h = concat(L('fp'), ikPub, await personId(ikPub));
  for (let i = 0; i < FP_ROUNDS; i++) h = await sha256(concat(h, ikPub));
  return h;
}

/** The first 99 bits of a fingerprint as nine words of the Spanish list (11 bits each, most significant first). */
export function personWords(fp) {
  if (!isBytes(fp) || fp.length !== HASH_LEN) throw new LinkError('range', 'fingerprint');
  let acc = 0n;
  for (let i = 0; i < 13; i++) acc = (acc << 8n) | BigInt(fp[i]);
  const bits = acc >> 5n; // 104 → 99 bits
  const out = [];
  for (let i = WORDS_PER_PERSON - 1; i >= 0; i--) out.push(WORDS[Number((bits >> BigInt(11 * i)) & 0x7ffn)]);
  return out;
}

/**
 * The compare screen for two people: eighteen words (lower person_id's nine
 * first; shown as three rows of six) and the code to scan,
 * 0x02 || fp_lower || fp_higher (65 bytes).
 */
export async function safetyNumbers(ikA, ikB) {
  const [pa, pb] = [await personId(ikA), await personId(ikB)];
  if (equalCT(pa, pb)) throw new LinkError('identity', 'same person');
  const [fa, fb] = [await fingerprint(ikA), await fingerprint(ikB)];
  const [lo, hi] = compareBytes(pa, pb) < 0 ? [fa, fb] : [fb, fa];
  return { words: [...personWords(lo), ...personWords(hi)], code: concat(Uint8Array.of(0x02), lo, hi) };
}

/** Scanning the other phone's code: all 512 bits must match. */
export function codesMatch(mine, scanned) {
  return isBytes(scanned) && scanned.length === 65 && scanned[0] === 0x02 && equalCT(mine, scanned);
}
