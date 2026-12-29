// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// «Una copia de tus llaves» (spec 001 US2 step 4, D-09, D-23): the file the owner saves. It holds the vault's public
// bytes only: without the passkey or the sheet it opens nothing. S7 extends it for import.
//
//   { "v": 1, "kind": "elffuss-vault-copy", "person_id": b64url(16), "vault": b64url(bytes) }

import { LinkError, b64url, b64urlDecode } from './bytes.js';

const MAX_VAULT = 160 * 1024;

/** The copy file's text for a vault. */
export function encodeCopy(vault, personId) {
  if (!(vault instanceof Uint8Array) || vault.length > MAX_VAULT || !(personId instanceof Uint8Array) || personId.length !== 16) throw new LinkError('range', 'copy');
  return `${JSON.stringify({ v: 1, kind: 'elffuss-vault-copy', person_id: b64url(personId), vault: b64url(vault) })}\n`;
}

/** A copy file's text → { personId, vault }. Anything else is 'vault-invalid'. */
export function decodeCopy(text) {
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    throw new LinkError('vault-invalid', 'not a copy of a key');
  }
  if (!j || j.v !== 1 || j.kind !== 'elffuss-vault-copy' || Object.keys(j).length !== 4 || typeof j.vault !== 'string' || typeof j.person_id !== 'string') throw new LinkError('vault-invalid', 'not a copy of a key');
  try {
    const vault = b64urlDecode(j.vault);
    if (!vault.length || vault.length > MAX_VAULT) throw new Error('size');
    return { personId: b64urlDecode(j.person_id, 16), vault };
  } catch {
    throw new LinkError('vault-invalid', 'not a copy of a key');
  }
}
