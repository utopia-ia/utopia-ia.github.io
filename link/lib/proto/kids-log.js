// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// A child's activity for the parent (Dispositivos → Niños), apart from the security log (spec 001,
// contracts/security-log.md «Not in this log»). The child's policy governs it: with `activity_view` 'off' nothing is
// kept; 'resumen' keeps the facts; 'completo' also the filtered text that KidsGuard passes (at most 500 characters).
//
// A child's pictures fold into one line per device, profile and local day, with a count `n`, moved to the top as it
// grows: since the chat draws a picture for every answer (2026-12-01), one line each would push the rest out of the
// last 500 within days.
//
// Sealed (spec 001 US5, FR-042; plan.md §S3d): once one of a child's parents has a key that counts, the child's lines
// are written as SealedParts to those parents' seal keys, and never again in clear. The entries of the part that is
// open live only in memory; each new line seals the whole part again (a fresh day key and nonce each time), and a
// part holds at most PART_LINES lines within the part format's own size, then the next one opens, as after a restart
// (D-14). Pictures fold within a part; the reader sums the rest. Parts are kept KEEP_DAYS whole days. The clear lines
// of before become parts at once (migrate), and leave the clear store only once the owner has opened and compared
// every one (dropClear).

// It imports nothing, so it can reach nothing that sends (tests/f1/seclog.test.js, SC-002): the hub hands it the
// sealing (core/person-store.js sealPart, with the Central's part_sign key) and the hashing of lines.

/** Lines in one sealed part at most (78's review: each line reseals the part, so a part must stay small). */
export const PART_LINES = 64;
/** Whole days of sealed parts kept, like the security log. */
export const KEEP_DAYS = 90;

/** The local day of `ms` as a number (days since 1970 on the Central's clock and time zone). */
export function localDay(ms) {
  return Math.floor((ms - new Date(ms).getTimezoneOffset() * 60_000) / 86_400_000);
}

const partKey = ({ child, day, part }) => `kids-part:${child}:${day}:${part}`;

/** A picture line folds into the same day's line of that device (within one part); anything else goes on top. */
function foldInto(entries, line) {
  if (line.what === 'kids-picture') {
    const i = entries.findIndex((a) => a.what === line.what && a.device === line.device && a.profile === line.profile);
    if (i >= 0) return [{ ...entries[i], at: line.at, n: (entries[i].n ?? 1) + 1 }, ...entries.filter((_, j) => j !== i)];
  }
  return [line, ...entries];
}

const fail = (code, message) => Object.assign(new Error(message), { name: 'LinkError', code });

export const KIDS_WHATS = Object.freeze(['kids-picture', 'kids-filter', 'kids-policy', 'kids-exit-fail', 'kids-exit-reset', 'kids-local-switch']);
const FIELDS = ['device', 'profile', 'code', 'tool', 'where', 'category', 'count', 'text'];
export const MAX_KIDS_LINES = 500;

export class KidsLog {
  /**
   * @param o.state     store with get/put; key `kids-activity`
   * @param o.now       () => ms
   * @param o.viewOf    (profile_id) => 'off' | 'resumen' | 'completo' | null (no policy: kept as 'resumen')
   * @param o.onChange  (line) => void
   * @param o.sealTo    async (child profile_id) => [{ pid, sealPub }] of the parents whose key counts, or null (clear)
   * @param o.seal      async ({ child, day, part, parents, entries }) => the part's bytes (core/person-store.js
   *                    sealPart, signed with part_sign); refuses with code 'range' and «too large» when it does not fit
   * @param o.hash      async (lines) => a string naming that set of lines whatever their order
   * @param o.scrub     async () => void: at-rest rule 6, after clear lines or parts leave the store
   */
  constructor({ state, now = () => Date.now(), viewOf = () => 'resumen', onChange = () => {}, sealTo = async () => null, seal = null, hash = null, scrub = async () => {} }) {
    Object.assign(this, { state, now, viewOf, onChange, sealTo, seal, hash, scrub });
    this.lines = [];
    this.parts = []; // [{ child, day, part, migrated? }]: every sealed part kept
    this.open = new Map(); // child -> { day, part, entries }: the part this run writes to, in memory only
    this.migration = null; // { hash, at, dropped? }
    this.chain = Promise.resolve();
  }

  async load({ moved = [] } = {}) {
    this.loaded = true;
    const kept = (await this.state.get('kids-activity')) ?? [];
    const add = moved.map((a) => this.shape(a)).filter(Boolean);
    this.lines = [...add, ...kept].sort((a, b) => b.at - a.at).slice(0, MAX_KIDS_LINES);
    if (add.length) await this.state.put('kids-activity', this.lines);
    this.parts = (await this.state.get('kids-parts')) ?? [];
    this.migration = (await this.state.get('kids-migration')) ?? null;
    await this.prune();
  }

  /** A line of before or a fresh entry, reduced to the known fields; null when its child keeps no activity. */
  shape(e) {
    if (!e || !KIDS_WHATS.includes(e.what) || typeof e.profile !== 'string') return null;
    const view = this.viewOf(e.profile) ?? 'resumen';
    if (view === 'off') return null;
    const line = { at: Number.isSafeInteger(e.at) ? e.at : this.now(), what: e.what };
    for (const k of FIELDS) {
      if (!Object.hasOwn(e, k) || e[k] === undefined) continue;
      if (k === 'text' && view !== 'completo') continue;
      const v = e[k];
      if (typeof v === 'string') line[k] = v.slice(0, k === 'text' ? 500 : 64);
      else if (Number.isSafeInteger(v) || v === null) line[k] = v;
    }
    if (Number.isSafeInteger(e.n) && e.n > 1) line.n = e.n;
    return line;
  }

  add(entry) {
    return this.inTurn(() => this.addNow(entry));
  }

  /** One write at a time: a line, the migration and the drop of the clear lines never interleave. */
  inTurn(fn) {
    const run = this.chain.then(fn);
    this.chain = run.catch(() => {});
    return run;
  }

  migrate() {
    return this.inTurn(() => this.migrateNow());
  }

  dropClear(compared) {
    return this.inTurn(() => this.dropClearNow(compared));
  }

  async addNow(entry) {
    const at = this.now();
    const line = this.shape({ ...entry, at });
    if (!line) return null;
    const parents = await this.sealTo(line.profile);
    if (parents) return this.addSealed(line, parents);
    const day = (ms) => new Date(ms).toLocaleDateString('sv');
    const i = line.what === 'kids-picture'
      ? this.lines.findIndex((a) => a.what === line.what && a.device === line.device && a.profile === line.profile && day(a.at) === day(at))
      : -1;
    if (i >= 0) {
      const [prev] = this.lines.splice(i, 1);
      this.lines.unshift({ ...prev, at, n: (prev.n ?? 1) + 1 });
    } else {
      this.lines.unshift(line);
      this.lines.length = Math.min(this.lines.length, MAX_KIDS_LINES);
    }
    await this.state.put('kids-activity', this.lines);
    try {
      this.onChange(this.lines[0]);
    } catch {
      /* the page's problem */
    }
    return this.lines[0];
  }

  /** What the parent sees of one child, newest first. */
  of(profileId) {
    return this.lines.filter((a) => a.profile === profileId);
  }

  /** A child profile was removed, or its view turned 'off': its lines go, clear and sealed. */
  async forget(profileId) {
    const before = this.lines.length;
    this.lines = this.lines.filter((a) => a.profile !== profileId);
    if (this.lines.length !== before) await this.state.put('kids-activity', this.lines);
    const gone = this.parts.filter((p) => p.child === profileId);
    this.open.delete(profileId);
    if (gone.length) {
      this.parts = this.parts.filter((p) => p.child !== profileId);
      await this.state.putMany([['kids-parts', this.parts]], gone.map(partKey));
      await this.scrub();
    }
  }

  // ---------------------------------------------------------------- sealed (spec 001 US5)

  /** The next part number of a child's day: after every part kept and after `after`. */
  nextPart(child, day, after = -1) {
    let n = after;
    for (const p of this.parts) if (p.child === child && p.day === day && p.part > n) n = p.part;
    return n + 1;
  }

  /** Seal one part, or null when it would not fit in the part format (then the caller opens the next one). */
  async trySeal(child, day, part, parents, entries) {
    if (entries.length > PART_LINES) return null;
    try {
      return await this.seal({ child, day, part, parents, entries });
    } catch (e) {
      if (e?.code === 'range' && /too large/.test(e.message)) return null;
      throw e;
    }
  }

  async addSealed(line, parents) {
    const child = line.profile;
    const day = localDay(line.at);
    let o = this.open.get(child);
    if (!o || o.day !== day) o = { day, part: this.nextPart(child, day), entries: [] };
    let entries = foldInto(o.entries, line);
    let bytes = await this.trySeal(child, day, o.part, parents, entries);
    if (!bytes) {
      o = { day, part: this.nextPart(child, day, o.part), entries: [] };
      entries = [line];
      bytes = await this.trySeal(child, day, o.part, parents, entries);
      if (!bytes) throw fail('range', 'one line larger than a part');
    }
    o.entries = entries;
    this.open.set(child, o);
    const at = { child, day, part: o.part };
    const isNew = !this.parts.some((p) => p.child === child && p.day === day && p.part === o.part);
    if (isNew) this.parts = [...this.parts, at];
    await this.state.putMany([[partKey(at), bytes], ...(isNew ? [['kids-parts', this.parts]] : [])]);
    if (isNew) await this.prune();
    try {
      this.onChange({ ...entries[0], sealed: true });
    } catch {
      /* the page's problem */
    }
    return entries[0];
  }

  /** Is this child's log sealed now? */
  async sealed(child) {
    return !!(await this.sealTo(child));
  }

  /** Every part kept, with its bytes: what the owner opens at the Central (H-01). Oldest first. */
  async sealedParts() {
    await this.inTurn(() => this.prune()); // a Central open for months without a line still drops what is past 90 days
    const out = [];
    for (const p of [...this.parts].sort((a, b) => a.day - b.day || a.part - b.part)) {
      const bytes = await this.state.get(partKey(p));
      if (bytes) out.push({ ...p, bytes });
    }
    return out;
  }

  /** The entries of the parts this run has open: the Central wrote them, and holds them, today (in memory only). */
  openEntries() {
    return [...this.open.entries()].map(([child, o]) => ({ child, day: o.day, part: o.part, entries: o.entries }));
  }

  /** Whole days older than KEEP_DAYS go, parts and all, then the store is scrubbed (at-rest rule 6). */
  async prune() {
    const floor = localDay(this.now()) - KEEP_DAYS;
    const gone = this.parts.filter((p) => p.day < floor);
    if (!gone.length) return;
    this.parts = this.parts.filter((p) => p.day >= floor);
    await this.state.putMany([['kids-parts', this.parts]], gone.map(partKey));
    await this.scrub();
  }

  /** The clear lines of children whose log is sealed now. */
  async pendingClear() {
    const out = [];
    for (const a of this.lines) if (await this.sealed(a.profile)) out.push(a);
    return out;
  }

  /**
   * The clear lines of children whose log is sealed now become parts at once, by child and day (sealing needs no
   * secret). Idempotent for the same lines; lines found later are migrated again (D-22). They stay in clear as well
   * until dropClear.
   */
  async migrateNow() {
    const pending = await this.pendingClear();
    if (!pending.length) return null;
    const hash = await this.hash(pending);
    if (this.migration?.hash === hash) return this.migration;
    // a migration not yet dropped is superseded whole: this one seals every pending line again (D-22)
    let superseded = [];
    if (this.migration && !this.migration.dropped) {
      superseded = this.parts.filter((p) => p.migrated === this.migration.hash);
      this.parts = this.parts.filter((p) => p.migrated !== this.migration.hash);
    }
    const groups = new Map();
    for (const a of pending) {
      const k = `${a.profile}\n${localDay(a.at)}`;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(a);
    }
    const puts = [];
    const added = [];
    for (const lines of groups.values()) {
      const child = lines[0].profile;
      const day = localDay(lines[0].at);
      const parents = await this.sealTo(child);
      let part = this.nextPart(child, day, Math.max(-1, ...added.filter((p) => p.child === child && p.day === day).map((p) => p.part)));
      let entries = [];
      let bytes = null;
      const flush = () => {
        const at = { child, day, part, migrated: hash };
        added.push(at);
        puts.push([partKey(at), bytes]);
      };
      for (const line of lines) {
        const next = [...entries, line];
        const b = await this.trySeal(child, day, part, parents, next);
        if (b) {
          entries = next;
          bytes = b;
          continue;
        }
        if (bytes) flush();
        part = part + 1;
        entries = [line];
        bytes = await this.trySeal(child, day, part, parents, entries);
        if (!bytes) throw fail('range', 'one line larger than a part');
      }
      if (bytes) flush();
    }
    this.parts = [...this.parts, ...added];
    this.migration = { hash, at: this.now() };
    // putMany deletes after it puts: a superseded part whose key this migration wrote again must not be deleted
    const rewritten = new Set(puts.map(([id]) => id));
    await this.state.putMany([...puts, ['kids-parts', this.parts], ['kids-migration', this.migration]], superseded.map(partKey).filter((k) => !rewritten.has(k)));
    if (superseded.length) await this.scrub();
    return this.migration;
  }

  /**
   * The owner opened every migrated part and found exactly `compared` (at-rest §The kids' log): those clear lines go
   * from the clear store, which is scrubbed. Lines that came meanwhile stay, to be migrated and compared again.
   */
  async dropClearNow(compared) {
    const pending = await this.pendingClear();
    const hash = await this.hash(compared);
    if (!this.migration || hash !== this.migration.hash || hash !== (await this.hash(pending))) throw fail('stale', 'the clear lines changed since they were compared');
    const keep = new Set(pending);
    this.lines = this.lines.filter((a) => !keep.has(a));
    this.migration = { ...this.migration, dropped: this.now() };
    await this.state.putMany([['kids-migration', this.migration], ...(this.lines.length ? [['kids-activity', this.lines]] : [])], this.lines.length ? [] : ['kids-activity']);
    await this.scrub();
    return this.migration;
  }
}
