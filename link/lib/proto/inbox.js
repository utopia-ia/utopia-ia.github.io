// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Where an item for a person is sealed (spec 001 §26.2; plan.md §S3d, reviewed by the post-quantum thread). The caller
// names the branch, and nothing falls back from one to the other or to the Central's record:
//   { unsealed: { kek, st, e } }               the inbox the Central derives from ps_P[e] (core/profile-keys.js)
//   { sealed: { vault, pin: { sigPub, g } } }  the person's vault's current seal_pub, taken only from a vault whose
//                                              signature the caller's pin accepts (C-12, H-20)
// Both answer { inbox_pub, inbox_kem } in base64url, the shape core/seal.js takes; the sealed one also { eid } and the
// key the vault is signed by ({ sigPub, g }), for the caller to move its pin on.

import { LinkError, b64url } from '../core/bytes.js';
import { inboxPublic } from '../core/profile-keys.js';
import { parseVault, verifyKeyChain } from '../core/person-vault.js';

const isBytes = (b) => b instanceof Uint8Array;

export async function inboxOf(choice) {
  const keys = Object.keys(choice ?? {});
  if (keys.length !== 1 || !['sealed', 'unsealed'].includes(keys[0])) throw new LinkError('range', 'name one branch: sealed or unsealed');
  if (keys[0] === 'unsealed') {
    const { kek, st, e } = choice.unsealed ?? {};
    return inboxPublic(kek, st, e);
  }
  const { vault, pin } = choice.sealed ?? {};
  if (!isBytes(vault) || !isBytes(pin?.sigPub) || pin.sigPub.length !== 65 || !Number.isSafeInteger(pin.g) || pin.g < 1) throw new LinkError('range', 'a vault and the pin it is checked against');
  let parsed;
  try {
    parsed = parseVault(vault);
  } catch {
    throw new LinkError('vault-invalid', 'not a vault');
  }
  if (!(await verifyKeyChain(pin.sigPub, pin.g, parsed))) throw new LinkError('vault-invalid', 'not signed by the pinned key');
  const sp = parsed.outer.sealPub;
  return { inbox_pub: b64url(sp.ec), inbox_kem: b64url(sp.kem), eid: b64url(sp.eid), pin: { sigPub: parsed.outer.sigPub, g: parsed.outer.g } };
}
