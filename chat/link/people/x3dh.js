// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Start of a session with one device of a contact (plan §Sessions 1, §Suites).
//
//   SK = HKDF(0xFF×32 || DH(DK_A, SPK_B) || DH(EK_A, DK_B) || DH(EK_A, SPK_B)
//             [|| DH(EK_A, OPK_B)] [|| KEM_ss], info = "…/x3dh" || suite)
//   AD = "…/ad" || person_id_A || device_id_A || person_id_B || device_id_B
//
// DK is the device's ECDH key, certified by the person's IK through the
// device certificate; SPK (and in suite 2 the ML-KEM-768 key) is signed by IK.
// Suite 2 adds ML-KEM-768 from the package's one implementation,
// core/mlkem.js (shared with Link v2); `kem` is a parameter only so tests can
// observe it. This file never brings its own ML-KEM.

import { LinkError, concat, isBytes, u32be, u8, wipe } from '../core/bytes.js';
import { MLKEM768 } from '../core/mlkem.js';
import { P256, hkdf } from '../core/primitives.js';
import { KEM_CT_LEN, KEM_PUB_LEN, KNOWN_SUITES, L, SUITE_CLASSIC, SUITE_PQ, checkId, checkLen, checkNoDowngrade, checkPub, checkSuite, dec, enc, equalCT } from './common.js';
import { mustVerify, sign } from './sig.js';

const F = new Uint8Array(32).fill(0xff);

function checkU32(n, what) {
  if (!Number.isSafeInteger(n) || n < 0 || n > 0xffffffff) throw new LinkError('range', what);
  return n;
}

function spkMessage(deviceId, spkId, spkPub) {
  return concat(L('spk'), checkId(deviceId, 'device_id'), u32be(checkU32(spkId, 'spk_id')), checkPub(spkPub, 'SPK'));
}

function kemMessage(deviceId, kemId, kemPub) {
  return concat(L('kem'), checkId(deviceId, 'device_id'), u32be(checkU32(kemId, 'kem_id')), checkLen(kemPub, KEM_PUB_LEN, 'KEM public key'));
}

export async function signSpk(ik, deviceId, spkId, spkPub) {
  return sign(ik, spkMessage(deviceId, spkId, spkPub));
}

export async function signKem(ik, deviceId, kemId, kemPub) {
  return sign(ik, kemMessage(deviceId, kemId, kemPub));
}

/**
 * Check a prekey bundle against the person's IK and the device certificate
 * (fields from identity.verifyCert). `mySuites` = the suites this device
 * speaks: a bundle below the best suite both sides list is a downgrade by
 * whoever served it (the suite byte is not signed) and is refused. Throws on
 * anything wrong.
 */
export async function verifyBundle(ikPub, cert, b, { mySuites = KNOWN_SUITES } = {}) {
  checkSuite(b.suite);
  if (!cert.features.suites.includes(b.suite)) throw new LinkError('suite', 'the device does not list this suite');
  checkNoDowngrade(b.suite, mySuites, cert.features.suites);
  if (!equalCT(b.device_id, cert.deviceId)) throw new LinkError('identity', 'bundle for another device');
  await mustVerify(ikPub, b.spk_sig, spkMessage(b.device_id, b.spk_id, b.spk_pub), 'signed prekey');
  if (b.suite === SUITE_PQ) await mustVerify(ikPub, b.kem_sig, kemMessage(b.device_id, b.kem_id, b.kem_pub), 'KEM prekey');
  else if (b.kem_pub !== undefined || b.kem_sig !== undefined) throw new LinkError('schema', 'KEM key in a suite 1 bundle');
  if (b.opk_pub !== undefined) {
    checkPub(b.opk_pub, 'OPK');
    checkU32(b.opk_id, 'opk_id');
  }
  return b;
}

export function associatedData(personA, deviceA, personB, deviceB) {
  return concat(L('ad'), checkId(personA), checkId(deviceA), checkId(personB), checkId(deviceB));
}

async function deriveSk(suite, parts) {
  const ikm = concat(F, ...parts);
  try {
    return await hkdf(ikm, { info: concat(L('x3dh'), u8(suite)), length: 32 });
  } finally {
    wipe(ikm);
    for (const p of parts) wipe(p);
  }
}

/**
 * Initiator (A). `me` = { dk, personId, deviceId }, `them` = { personId,
 * deviceId, dkPub } (from a verified certificate), `bundle` verified with
 * verifyBundle. Returns { sk, ad, init } where `init` goes in the first
 * message: { suite, ek_pub, spk_id, opk_id|null, kem_id|null, kem_ct|null }.
 */
export async function initiate({ me, them, bundle, kem = MLKEM768 }) {
  const suite = checkSuite(bundle.suite);
  const ek = await P256.generate();
  const parts = [await P256.dh(me.dk, bundle.spk_pub), await P256.dh(ek.privateKey, them.dkPub), await P256.dh(ek.privateKey, bundle.spk_pub)];
  if (bundle.opk_pub) parts.push(await P256.dh(ek.privateKey, bundle.opk_pub));
  let kemCt = null;
  let kemId = null;
  if (suite === SUITE_PQ) {
    kemId = checkU32(bundle.kem_id, 'kem_id');
    const { ciphertext, sharedSecret } = await kem.encapsulate(bundle.kem_pub);
    kemCt = checkLen(ciphertext, KEM_CT_LEN, 'KEM ciphertext');
    parts.push(sharedSecret);
  }
  const sk = await deriveSk(suite, parts);
  return {
    sk,
    ad: associatedData(me.personId, me.deviceId, them.personId, them.deviceId),
    init: { suite, ek_pub: ek.publicKey, spk_id: bundle.spk_id, opk_id: bundle.opk_pub ? bundle.opk_id : null, kem_id: kemId, kem_ct: kemCt },
  };
}

/**
 * The KEM private key `init.kem_id` names. `kemPriv` is a lookup function
 * (kem_id → key or null), a Map kem_id → key, or one key; one key is used
 * only if `kemId` is absent or equal to `init.kem_id`.
 */
export function pickKemKey(kemPriv, kemId, wanted) {
  if (!kemPriv) return null;
  if (typeof kemPriv === 'function') return kemPriv(wanted) ?? null;
  if (kemPriv instanceof Map) return kemPriv.get(wanted) ?? null;
  if (kemId !== undefined && kemId !== null && kemId !== wanted) return null;
  return kemPriv;
}

/**
 * Responder (B). `keys` = { spk: CryptoKey for init.spk_id, opk: CryptoKey or
 * null, kemPriv: KEM private key, Map or lookup (see pickKemKey) or null,
 * kemId?: the id of a single kemPriv }. `them` is the initiator's device
 * (verified certificate). Returns { sk, ad }.
 */
export async function respond({ me, them, init, keys, kem = MLKEM768 }) {
  const suite = checkSuite(init.suite);
  checkPub(init.ek_pub, 'EK');
  const parts = [await P256.dh(keys.spk, them.dkPub), await P256.dh(me.dk, init.ek_pub), await P256.dh(keys.spk, init.ek_pub)];
  if (init.opk_id !== null) {
    if (!keys.opk) throw new LinkError('prekey', 'one-time prekey already used or unknown');
    parts.push(await P256.dh(keys.opk, init.ek_pub));
  }
  if (suite === SUITE_PQ) {
    const kp = pickKemKey(keys.kemPriv, keys.kemId, checkU32(init.kem_id, 'kem_id'));
    if (!kp) throw new LinkError('prekey', 'KEM prekey unknown or retired');
    parts.push(await kem.decapsulate(kp, checkLen(init.kem_ct, KEM_CT_LEN, 'KEM ciphertext')));
  } else if (init.kem_ct != null || init.kem_id != null) throw new LinkError('schema', 'KEM fields in suite 1');
  const sk = await deriveSk(suite, parts);
  return { sk, ad: associatedData(them.personId, them.deviceId, me.personId, me.deviceId) };
}

/**
 * Replay key for an initial message (plan §Sessions 2): the session it
 * started keeps it; a repeat goes to that session and never starts another.
 */
export function initReplayKey(init) {
  return `${init.spk_id}:${init.kem_id ?? '-'}:${enc(init.ek_pub)}`;
}

// ---------------------------------------------------------------- wire form of `init`

/** suite (1) || ek_pub (65) || spk_id (4) || has_opk (1) [|| opk_id (4)] [|| kem_id (4) || kem_ct (1088)] */
export function encodeInit(i) {
  checkSuite(i.suite);
  const parts = [u8(i.suite), checkPub(i.ek_pub, 'EK'), u32be(checkU32(i.spk_id, 'spk_id')), u8(i.opk_id === null ? 0 : 1)];
  if (i.opk_id !== null) parts.push(u32be(checkU32(i.opk_id, 'opk_id')));
  if (i.suite === SUITE_PQ) parts.push(u32be(checkU32(i.kem_id, 'kem_id')), checkLen(i.kem_ct, KEM_CT_LEN, 'KEM ciphertext'));
  else if (i.kem_ct != null || i.kem_id != null) throw new LinkError('schema', 'KEM fields in suite 1');
  return concat(...parts);
}

/** Inverse of encodeInit; returns { init, used } (bytes consumed). */
export function decodeInit(b, off = 0) {
  if (!isBytes(b)) throw new LinkError('type', 'init');
  const need = (n) => {
    if (off + n > b.length) throw new LinkError('length', 'init truncated');
  };
  const start = off;
  need(1 + 65 + 4 + 1);
  const suite = checkSuite(b[off]);
  const ek_pub = checkPub(b.slice(off + 1, off + 66), 'EK');
  const spk_id = ((b[off + 66] << 24) | (b[off + 67] << 16) | (b[off + 68] << 8) | b[off + 69]) >>> 0;
  const has = b[off + 70];
  off += 71;
  if (has > 1) throw new LinkError('schema', 'has_opk');
  let opk_id = null;
  if (has) {
    need(4);
    opk_id = ((b[off] << 24) | (b[off + 1] << 16) | (b[off + 2] << 8) | b[off + 3]) >>> 0;
    off += 4;
  }
  let kem_id = null;
  let kem_ct = null;
  if (suite === SUITE_PQ) {
    need(4 + KEM_CT_LEN);
    kem_id = ((b[off] << 24) | (b[off + 1] << 16) | (b[off + 2] << 8) | b[off + 3]) >>> 0;
    kem_ct = b.slice(off + 4, off + 4 + KEM_CT_LEN);
    off += 4 + KEM_CT_LEN;
  }
  return { init: { suite, ek_pub, spk_id, opk_id, kem_id, kem_ct }, used: off - start };
}

export { SUITE_CLASSIC, SUITE_PQ, dec };
