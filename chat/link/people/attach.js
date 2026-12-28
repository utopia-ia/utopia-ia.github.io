// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Attachments (001 plan §10, message.md `attach`): a random 32-byte key for
// each one, AES-256-GCM STREAM in 1 MiB segments (core/seal.js, as Link
// §11.6), uploaded once to the sender's home. `digest` is SHA-256 of the
// whole ciphertext and `size` the plaintext length; both travel inside the
// encrypted message with the key. The home pads a blob to its size class
// (transport-mb.js blobPut), so it never learns the exact size. A reader
// cuts the padding at attachCiphertextLength(size) (blobGet's `length`) and
// checks the digest before decrypting.

import { LinkError, isBytes, utf8 } from '../core/bytes.js';
import { importAesKey, randomBytes, sha256 } from '../core/primitives.js';
import { SEGMENT, decryptSegments, encryptSegments } from '../core/seal.js';
import { dec, equalCT } from './common.js';
import { MAX_ATTACH } from './message.js';

/** The STREAM item id of every attachment. Each key is fresh, so it only keeps the domain apart from Link's blobs. */
const ITEM = utf8('people/attach/v1');

/** Bytes of an attachment's ciphertext before the home pads it: a 16-byte tag per 1 MiB segment. */
export function attachCiphertextLength(size) {
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_ATTACH) throw new LinkError('range', 'attachment size');
  return size + 16 * Math.ceil(size / SEGMENT);
}

/**
 * Encrypt one attachment. Returns { key, digest, size, ciphertext }: the
 * first three go in the `attach` message (key and digest as base64url), the
 * ciphertext to blobPut. `testKey` is for vectors only.
 */
export async function encryptAttachment(bytes, { testKey } = {}) {
  if (!isBytes(bytes)) throw new LinkError('type', 'an attachment is bytes');
  attachCiphertextLength(bytes.length);
  const key = testKey ?? randomBytes(32);
  const ciphertext = await encryptSegments(await importAesKey(key), ITEM, bytes);
  return { key, digest: await sha256(ciphertext), size: bytes.length, ciphertext };
}

const bytes32 = (x, what) => (typeof x === 'string' ? dec(x, 32, what) : x);

/**
 * Decrypt an attachment. `attach` is the message body (or { key, digest,
 * size } with bytes), `blob` what the home served, padded or cut at
 * attachCiphertextLength(size). Throws unless the digest and every segment
 * check out.
 */
export async function decryptAttachment(attach, blob) {
  const n = attachCiphertextLength(attach?.size);
  const key = bytes32(attach.key, 'key');
  const digest = bytes32(attach.digest, 'digest');
  if (!isBytes(key) || key.length !== 32 || !isBytes(digest) || digest.length !== 32) throw new LinkError('range', 'attachment key or digest');
  if (!isBytes(blob) || blob.length < n) throw new LinkError('length', 'the blob is shorter than the attachment');
  const ct = blob.subarray(0, n);
  if (!equalCT(await sha256(ct), digest)) throw new LinkError('decrypt', 'the attachment does not match its digest');
  const pt = await decryptSegments(await importAesKey(key), ITEM, ct);
  if (pt.length !== attach.size) throw new LinkError('decrypt', 'attachment size');
  return pt;
}
