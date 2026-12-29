// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// A sealing ceremony, as the vault worker runs it (spec 001 S3b, FR-029, C-10). The Central's page talks to it only
// through createDispatcher(): a fixed list of operations, each answering with public data. No answer ever carries the
// vault key, an epoch root, the signing key or an unlock secret: those are made here and wiped here.
//
//   begin   { kind, home, day }            → { personId, prfInput }      who is being sealed; the PRF input to evaluate
//   passkey { cred, first, second }        → { prf: true | false }       the passkey, and its PRF output twice (P-04)
//   sheet   {}                             → { words, code }             the 12 words, once (D-08)
//   confirm { words }                      → { ok } | { unknown } | { checksum, fixes } | { mismatch }   all 12 typed back
//   seal    {}                             → { bytes }                   the first vault (public bytes)
//   resume  { vault }                      → { prf: [{ id, prfInput }] } a fresh session, for the vault the Central stored
//   checkCopy { bytes, secret? }           → { ok } | { mismatch }       the copy read back opens (D-09, D-23)
//   openParts { secret, parts, hubPub }    → { parts: [{ child, day, part, entries } | { error }] }
//                                                                         the kids' log, opened by its parent (US5, H-01)
//   end     {}                             → { ended }                   wipe everything
//
// After `seal`, the session keeps the sheet's entropy (never the vault key or a root) until checkCopy has opened the
// copy read back, or until `end`. A session that starts fresh (a tab closed after sealing, D-08) `resume`s with the
// vault the Central stored, and checks the copy with the passkey's PRF output or the sheet typed again (`secret`).
//
// The sheet's words go to the page because the person has to see them; they are the one secret that leaves, once,
// and the page draws them and drops them.

import { LinkError, b64url, wipe } from './bytes.js';
import { candidates, newSheet, readSheet } from './person-sheet.js';
import { newUnlockKey, prfInput, samePrf } from './person-unlock.js';
import { createVault, openWithSecret, parseVault, sealPrivOf, sealPubOf, vaultId } from './person-vault.js';
import { openPart, parsePart } from './person-store.js';
import { randomBytes } from './primitives.js';

const KINDS = ['owner', 'adult'];
const isBytes = (b) => b instanceof Uint8Array;
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const bytesOf = (b) => (b instanceof ArrayBuffer ? new Uint8Array(b) : isBytes(b) ? b : null);

export class VaultSession {
  constructor() {
    this.state = 'new';
  }

  /** Who is being sealed. Returns the person id and the PRF input for the passkey (C-23). */
  async begin({ kind, home, day } = {}) {
    if (this.state !== 'new') throw new LinkError('range', 'already begun');
    if (!KINDS.includes(kind) || !isBytes(home) || home.length !== 32 || !Number.isSafeInteger(day) || day < 0) throw new LinkError('range', 'begin');
    Object.assign(this, { kind, home: home.slice(), day, personId: randomBytes(16), lineageId: randomBytes(16), salt: randomBytes(32), state: 'begun' });
    return { personId: this.personId.slice(), salt: this.salt.slice(), prfInput: await prfInput(this.personId, this.salt) };
  }

  /**
   * The passkey just registered, with its PRF output from two separate get()s (P-04). Without PRF (`first` null) the
   * vault opens with the sheet only, and the page says so (US2 step 2).
   * @param cred  { id, alg, spki, be, aaguid } as verified at registration (bytes, alg -7 or -257)
   */
  async passkey({ cred, first = null, second = null } = {}) {
    if (this.state !== 'begun') throw new LinkError('range', 'passkey before begin');
    if (!cred || !isBytes(cred.id) || !isBytes(cred.spki) || (cred.alg !== -7 && cred.alg !== -257) || typeof cred.be !== 'boolean' || !isBytes(cred.aaguid) || cred.aaguid.length !== 16) throw new LinkError('range', 'credential');
    const a = bytesOf(first);
    const b = bytesOf(second);
    try {
      if (a || b) {
        if (!a || !b || !samePrf(a, b)) throw new LinkError('prf-mismatch', 'the two answers of the passkey differ');
        const { key } = await newUnlockKey(a, { personId: this.personId, t: 'prf', id: cred.id, salt: this.salt, day: this.day });
        this.prfKey = key;
      }
    } finally {
      if (a) wipe(a);
      if (b) wipe(b);
    }
    this.cred = { id: cred.id.slice(), alg: cred.alg, spki: cred.spki.slice(), be: cred.be, aaguid: cred.aaguid.slice(), added_day: this.day, added_by: this.home.slice() };
    this.state = 'passkey';
    return { prf: !!this.prfKey };
  }

  /** The sheet's 12 words and its code. Once per ceremony: asking again gives the same words, never new ones (D-08). */
  async sheet() {
    if (this.state !== 'passkey' && this.state !== 'sheet') throw new LinkError('range', 'sheet before the passkey');
    if (!this.sheetMade) this.sheetMade = await newSheet();
    this.state = 'sheet';
    return { words: [...this.sheetMade.words], code: this.sheetMade.code };
  }

  /**
   * All 12 words typed back (R7). Only an exact match of the sheet just made lets the ceremony seal. When every word
   * is in the list but the sheet does not add up, `fixes` are up to 3 corrections of what was typed, nearest first:
   * { position, word } or { position, swap: true } (this word and the next one swapped). They come from the typed
   * words alone, never from the sheet, so they say nothing of it.
   */
  async confirm({ words } = {}) {
    if (this.state !== 'sheet') throw new LinkError('range', 'confirm before the sheet');
    if (!Array.isArray(words) || words.length !== 12 || words.some((w) => typeof w !== 'string')) throw new LinkError('range', 'twelve words');
    const r = await readSheet(words);
    if (r.unknown) return { unknown: r.unknown };
    if (r.checksum) return { checksum: true, fixes: (await candidates(r.indexes, words, { limit: 3 })).map((c) => (c.swap ? { position: c.position, swap: true } : { position: c.position, word: c.word })) };
    const match = same(r.entropy, this.sheetMade.entropy);
    wipe(r.entropy);
    if (!match) return { mismatch: true };
    this.state = 'confirmed';
    return { ok: true };
  }

  /** The first vault: the sheet and the passkey (when it gave PRF) as ways in. Returns its public bytes only. */
  async seal() {
    if (this.state !== 'confirmed') throw new LinkError('range', 'seal before the sheet is confirmed');
    const sheetKey = (await newUnlockKey(this.sheetMade.entropy, { personId: this.personId, t: 'sheet', id: this.sheetMade.id, day: this.day })).key;
    const unlockKeys = this.prfKey ? [sheetKey, this.prfKey] : [sheetKey];
    const v = await createVault({ kind: this.kind, home: this.home, day: this.day, unlockKeys, device: null, creds: [this.cred], personId: this.personId, lineageId: this.lineageId });
    wipe(v.vk);
    wipeRing(v.ring);
    this.prfKey = null;
    this.sealedId = await vaultId(parseVault(v.bytes));
    this.state = 'sealed'; // the sheet's entropy stays until checkCopy or end, to open the copy read back
    return { bytes: v.bytes };
  }

  /**
   * A fresh session for a vault already sealed and stored (D-08): the copy is still to be checked. Answers what the
   * page needs to ask the passkey: each prf entry's credential id and PRF input, from the vault's public part (C-23).
   */
  async resume({ vault } = {}) {
    if (this.state !== 'new') throw new LinkError('range', 'already begun');
    if (!isBytes(vault)) throw new LinkError('range', 'vault');
    let p;
    try {
      p = parseVault(vault);
    } catch {
      throw new LinkError('vault-invalid', 'not a vault');
    }
    this.expectId = await vaultId(p);
    this.expectParsed = p;
    this.state = 'resumed';
    const prf = [];
    for (const u of p.outer.unlock) if (u.t === 'prf') prf.push({ id: u.id.slice(), prfInput: await prfInput(p.outer.personId, u.salt) });
    return { prf };
  }

  /**
   * Open the copy read back (D-09, D-23). In the ceremony that sealed it, with the sheet it still holds. After
   * `resume`, with `secret`: { t: 'prf', id, S } (the passkey's PRF output) or { t: 'sheet', words } (the sheet typed
   * again). Answers { ok } when the copy is that very vault and opens; { mismatch } when it is another vault; refuses
   * with 'vault-invalid' (not a vault) or 'decrypt' (it does not open with that secret).
   */
  async checkCopy({ bytes, secret = null } = {}) {
    if (!isBytes(bytes)) throw new LinkError('range', 'copy');
    let copy;
    try {
      copy = parseVault(bytes);
    } catch {
      throw new LinkError('vault-invalid', 'not a vault');
    }
    let S;
    let ref;
    if (this.state === 'sealed') {
      S = this.sheetMade.entropy;
      ref = { t: 'sheet', id: this.sheetMade.id };
      if (!same(await vaultId(copy), this.sealedId)) return { mismatch: true };
    } else if (this.state === 'resumed') {
      if (!same(await vaultId(copy), this.expectId)) return { mismatch: true };
      ({ S, ref } = await secretOf(secret, copy));
    } else throw new LinkError('range', 'nothing to check');
    try {
      const opened = await openWithSecret(copy, S, ref);
      wipe(opened.vk);
      wipeRing(opened.ring);
    } catch (e) {
      throw new LinkError(e?.code === 'not-found' ? 'decrypt' : e?.code ?? 'decrypt', 'the copy does not open');
    } finally {
      if (this.state !== 'sealed' && S) wipe(S);
    }
    this.wipeSecrets();
    this.state = 'checked';
    return { ok: true };
  }

  /**
   * The kids' log, opened by its parent (spec 001 US5, H-01): after `resume` with the parent's own vault, and with
   * `secret` as in checkCopy. Each part must be signed by `hubPub`, the Central's part_sign key (C-22), and sealed to
   * this person. Answers each part's lines, or { error } for one that does not open; never a key. Once only.
   */
  async openParts({ secret = null, parts, hubPub } = {}) {
    if (this.state !== 'resumed') throw new LinkError('range', 'resume first');
    if (!Array.isArray(parts) || parts.length > MAX_PARTS || !parts.every(isBytes) || !isBytes(hubPub) || hubPub.length !== 65) throw new LinkError('range', 'parts');
    const vault = this.expectParsed;
    const { S, ref } = await secretOf(secret, vault);
    let opened;
    try {
      opened = await openWithSecret(vault, S, ref);
    } catch (e) {
      throw new LinkError(e?.code === 'not-found' ? 'decrypt' : e?.code ?? 'decrypt', 'the key does not open');
    } finally {
      wipe(S);
    }
    wipe(opened.vk);
    this.state = 'opened';
    try {
      const seals = new Map();
      for (const e of opened.ring.epochs) seals.set(b64url(e.eid), { priv: await sealPrivOf(e), pub: await sealPubOf(e) });
      const out = [];
      for (const b of parts) {
        try {
          const p = parsePart(b);
          const r = await openPart(b, { myPid: vault.outer.personId, sealOf: async (eid) => seals.get(b64url(eid)) ?? null, hubPub });
          out.push({ child: b64url(p.childPid), day: r.day, part: r.part, entries: r.entries });
        } catch (e) {
          out.push({ error: e?.code ?? 'failed' });
        }
      }
      return { parts: out };
    } finally {
      wipeRing(opened.ring);
    }
  }

  end() {
    this.wipeSecrets();
    this.state = 'ended';
    return { ended: true };
  }

  wipeSecrets() {
    if (this.sheetMade) wipe(this.sheetMade.entropy);
    this.sheetMade = this.sheetMade ? { words: [], code: this.sheetMade.code, id: this.sheetMade.id, entropy: new Uint8Array(0) } : null;
    this.prfKey = null;
  }
}

/** Parts the page may hand over at once: 90 days of a few children, each day in a few parts. */
const MAX_PARTS = 10_000;

/** A secret the page brings for a vault: { t: 'prf', id, S } or { t: 'sheet', words } → { S, ref } for openWithSecret. */
async function secretOf(secret, vault) {
  if (secret?.t === 'prf' && isBytes(secret.id)) {
    const S = bytesOf(secret.S);
    if (!S) throw new LinkError('range', 'secret');
    return { S, ref: { t: 'prf', id: secret.id } };
  }
  if (secret?.t === 'sheet' && Array.isArray(secret.words)) {
    const r = await readSheet(secret.words);
    if (!r.entropy) throw new LinkError('decrypt', 'those are not the words of a sheet');
    return { S: r.entropy, ref: { t: 'sheet', id: vault.outer.unlock.find((u) => u.t === 'sheet')?.id } };
  }
  throw new LinkError('range', 'secret');
}

/** Wipe what a ring holds in bytes: roots, seal halves, the signing key. */
function wipeRing(ring) {
  for (const e of ring.epochs ?? []) for (const k of ['root', 'seal_ec', 'seal_kem']) if (isBytes(e[k])) wipe(e[k]);
  if (isBytes(ring.sigPriv)) wipe(ring.sigPriv);
}

/** The operations the page may ask for, and nothing else. */
const OPS = Object.freeze(['begin', 'passkey', 'sheet', 'confirm', 'seal', 'resume', 'checkCopy', 'openParts', 'end']);

/**
 * The worker's message handler: { id, op, args } → { id, ok: true, result } | { id, ok: false, code }. An unknown op,
 * or any failure, answers with an error code only (never a message that could carry data).
 */
export function createDispatcher(session = new VaultSession()) {
  return async (msg) => {
    const id = Number.isSafeInteger(msg?.id) ? msg.id : null;
    if (!msg || typeof msg.op !== 'string' || !OPS.includes(msg.op)) return { id, ok: false, code: 'unknown-op' };
    try {
      const result = await session[msg.op](msg.args ?? {});
      return { id, ok: true, result };
    } catch (e) {
      return { id, ok: false, code: e?.name === 'LinkError' ? e.code : 'failed' };
    }
  };
}
