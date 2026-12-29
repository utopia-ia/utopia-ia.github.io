// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// The Central's security log (spec 001, contracts/security-log.md). Facts, never use:
// - the owner's own use is not recorded, nor anyone's use of their own things;
// - of other people only the fact: who, when, what kind of thing, allowed or not; never content, never text;
// - it lives in the Central's state database, is sent nowhere, expires at 90 days and can be erased.
//
// `record()` never stores what it is given: it builds a new null-prototype object field by field, with an own-property
// and a type check on each, and refuses anything else (an unknown field, a name every object inherits, free text, a kind
// not in KINDS). Refusals are counted in memory: they are bugs of a producer, not facts.
//
// No DOM and no network here. The page draws the lines (pages/central/security.js); nothing that sends data imports
// this module (spec SC-002, tested).

/** kind -> category. The vocabulary is closed: a producer that needs a new kind adds it here and in the contract. */
export const KINDS = Object.freeze({
  // attack: evidence about the network, pairing and sessions, and probing
  'pair.failed': 'attack',
  'session.intermediary': 'attack',
  'session.violation': 'attack',
  'session.failed': 'attack',
  'session.superseded': 'attack',
  'central.copy': 'attack',
  'device.clone': 'attack',
  'node.clone': 'attack',
  'rv.conflict': 'attack',
  'rv.refused': 'attack',
  'device.not-upgraded': 'attack',
  'device.old-message': 'attack',
  'device.old-message-far': 'attack',
  'device.clock-off': 'attack',
  // an invitation by link (contracts/invite.md): the code wrong three times, two devices with one link, or a device that
  // came with it after it had been used
  'invite.wrong-code': 'attack',
  'invite.crowd': 'attack',
  'invite.reuse': 'attack',
  'access.probe': 'attack',
  'skill.denied': 'attack',
  'skill.killed': 'attack',
  // the Central's own computer (spec local-profiles): someone kept trying a profile's computer password, or a device
  // tried several profiles, or knocked with a seat token that was not its own, or connected as if from far away
  'login.locked': 'attack',
  'login.spray': 'attack',
  'seat.foreign': 'attack',
  'login.phone.denied': 'attack',
  'local.far': 'attack',
  // access: someone else's things (from the sharing phase on)
  'access.allowed': 'access',
  'access.denied': 'access',
  'access.bulk': 'access',
  'skill.notice': 'access',
  // limit: the one stored limit fact, at a fixed machine threshold
  'limit.rate': 'limit',
  // people: facts the family's own devices report (sec.report)
  'people.flood': 'people',
  'people.blackholed': 'people',
  'people.unapproved': 'people',
  'people.fork': 'people',
  // admin: what the owner (or a device holder) changed
  'passkey.created': 'admin',
  'pair.window': 'admin',
  'pair.far': 'admin',
  'pair.near-unverified': 'admin',
  'device.paired': 'admin',
  'device.repaired': 'admin',
  'device.renamed': 'admin',
  'device.suspended': 'admin',
  'device.unsuspended': 'admin',
  'device.revoked': 'admin',
  'device.mine': 'admin',
  'device.upgraded': 'admin',
  'profile.created': 'admin',
  'profile.removed': 'admin',
  'invite.created': 'admin',
  'invite.cancelled': 'admin',
  'invite.expired': 'admin',
  'invite.refused': 'admin',
  'invite.met': 'admin',
  // another Central this one is connected with, by both owners (002 contracts/central-home.md)
  'home.linked': 'admin',
  'home.unlinked': 'admin',
  'profile.offered': 'admin',
  'profile.assigned': 'admin',
  'profile.declined': 'admin',
  'profile.epoch': 'admin',
  'policy.changed': 'admin',
  'node.added': 'admin',
  'node.serves': 'admin',
  'node.paused': 'admin',
  'node.resumed': 'admin',
  'node.removed': 'admin',
  'skill.added': 'admin',
  'skill.updated': 'admin',
  'skill.removed': 'admin',
  'skill.enabled': 'admin',
  'skill.disabled': 'admin',
  'limits.changed': 'admin',
  'priority.changed': 'admin',
  'pause.set': 'admin',
  'pause.lifted': 'admin',
  'log.cleared': 'admin',
  'log.copied': 'admin',
  // the Central's own computer (spec local-profiles): its local window, a browser linked through it, and the owner
  // setting or removing a computer password at the Central (an adult setting their own from their phone is their use)
  'local.window': 'admin',
  'local.linked': 'admin',
  'login.set': 'admin',
  'login.removed': 'admin',
});

export const WHATS = Object.freeze(['photo', 'video', 'file', 'album', 'conversation', 'app', 'text', 'picture', 'messages', 'calendar', 'pairing', 'session']);
export const OUTCOMES = Object.freeze(['allowed', 'denied', 'limited', 'seen']);
/** Kinds folded per local day, with no time of day kept (first = last = local midnight). */
export const FOLD_DAY = Object.freeze(['limit.rate', 'skill.notice', 'device.clock-off', 'local.far']);
/**
 * Which category goes first when the log is full: limit, then people, then access, then attack; admin last. Attack
 * lines come in at the pace of whoever attacks; what the owner changed must not be pushed out by them.
 */
const EVICT = { limit: 0, people: 1, access: 2, attack: 3, admin: 4 };

export const MAX_LINES = 2000;
export const MAX_AGE_MS = 90 * 86_400_000;
export const MAX_NOTICES = 100;
const HOUR = 3_600_000;
const DAY = 86_400_000;

const DEVICE = /^[a-z2-7]{1,64}$/;
const B64_16 = /^[A-Za-z0-9_-]{22}$/;
const B64_32 = /^[A-Za-z0-9_-]{43}$/;
const SKILL = /^[a-z][a-z0-9-]{1,31}$/;
const CODE = /^[a-z0-9][a-z0-9-]{0,23}$/;

const own = (o, k) => Object.hasOwn(o, k);
const plain = (v) => !!v && typeof v === 'object' && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const onlyKeys = (v, keys) => Object.keys(v).every((k) => keys.includes(k));
const str = (v, re) => typeof v === 'string' && re.test(v);
const make = (fields) => Object.assign(Object.create(null), fields);

/** { t: 'device', device, profile } | { t: 'node', node } | { t: 'skill', skill } | { t: 'person', person, via } | { t: 'owner' } | { t: 'unknown' } */
function actorOf(a) {
  if (!plain(a) || !own(a, 't')) return null;
  switch (a.t) {
    case 'device':
      if (!onlyKeys(a, ['t', 'device', 'profile']) || !str(a.device, DEVICE) || !(a.profile === null || str(a.profile, B64_16))) return null;
      return make({ t: 'device', device: a.device, profile: a.profile });
    case 'node':
      return onlyKeys(a, ['t', 'node']) && str(a.node, DEVICE) ? make({ t: 'node', node: a.node }) : null;
    case 'skill':
      return onlyKeys(a, ['t', 'skill']) && str(a.skill, SKILL) ? make({ t: 'skill', skill: a.skill }) : null;
    case 'person':
      return onlyKeys(a, ['t', 'person', 'via']) && str(a.person, B64_16) && str(a.via, DEVICE) ? make({ t: 'person', person: a.person, via: a.via }) : null;
    case 'owner':
    case 'unknown':
      return onlyKeys(a, ['t']) ? make({ t: a.t }) : null;
    default:
      return null;
  }
}

/**
 * What an admin line acted on: { t: 'device', device } | { t: 'profile', profile } | { t: 'node', node } |
 * { t: 'skill', skill } | { t: 'home', home }: another Central, by its home id, never its name.
 */
function targetOf(x) {
  if (!plain(x) || !own(x, 't')) return null;
  if (x.t === 'device' && onlyKeys(x, ['t', 'device']) && str(x.device, DEVICE)) return make({ t: 'device', device: x.device });
  if (x.t === 'profile' && onlyKeys(x, ['t', 'profile']) && str(x.profile, B64_16)) return make({ t: 'profile', profile: x.profile });
  if (x.t === 'node' && onlyKeys(x, ['t', 'node']) && str(x.node, DEVICE)) return make({ t: 'node', node: x.node });
  if (x.t === 'skill' && onlyKeys(x, ['t', 'skill']) && str(x.skill, SKILL)) return make({ t: 'skill', skill: x.skill });
  if (x.t === 'home' && onlyKeys(x, ['t', 'home']) && str(x.home, B64_32)) return make({ t: 'home', home: x.home });
  return null;
}

const INPUT = ['kind', 'actor', 'about', 'target', 'what', 'code', 'outcome', 'n'];

/** The closed shape of an input, rebuilt; null when anything is off (rule 4). */
export function shapeOf(input) {
  if (!plain(input) || !onlyKeys(input, INPUT)) return null;
  if (!own(input, 'kind') || typeof input.kind !== 'string' || !own(KINDS, input.kind)) return null;
  const actor = own(input, 'actor') ? actorOf(input.actor) : null;
  if (!actor) return null;
  const about = own(input, 'about') ? input.about : null;
  if (!(about === null || str(about, B64_16))) return null;
  const f = make({ v: 1, kind: input.kind, cat: KINDS[input.kind], actor, about });
  if (own(input, 'target')) {
    const target = targetOf(input.target);
    if (!target) return null;
    f.target = target;
  }
  if (own(input, 'what')) {
    if (!WHATS.includes(input.what)) return null;
    f.what = input.what;
  }
  if (own(input, 'code')) {
    if (!str(input.code, CODE)) return null;
    f.code = input.code;
  }
  if (!own(input, 'outcome') || !OUTCOMES.includes(input.outcome)) return null;
  f.outcome = input.outcome;
  const n = own(input, 'n') ? input.n : 1;
  if (!Number.isSafeInteger(n) || n < 1 || n > 1_000_000) return null;
  f.n = n;
  return f;
}

const actorKey = (a) => (a.t === 'device' ? `d:${a.device}` : a.t === 'node' ? `n:${a.node}` : a.t === 'skill' ? `s:${a.skill}` : a.t === 'person' ? `p:${a.person}:${a.via}` : a.t);
const targetKey = (x) => (x ? `${x.t}:${x.device ?? x.profile ?? x.node ?? x.skill ?? x.home}` : '');
const foldKey = (f) => [f.kind, actorKey(f.actor), f.about ?? '', targetKey(f.target), f.what ?? '', f.code ?? '', f.outcome].join('|');
const localDayStart = (ms) => {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
};
const localHourStart = (ms) => {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours()).getTime();
};
const minute = (ms) => Math.floor(ms / 60_000) * 60_000;
/** Rule 9: a reporting device's `people` lines a local day; past it, facts add to that device's last line. */
export const PEOPLE_LINES_A_DAY = 20;

/**
 * When a kind opens a notice (contracts/security-log.md, column «notice»). `per`: the notice is per actor (device) or
 * for the whole Central. `count`/`window`: that many facts within the window (counted in memory since the tab opened).
 * `daily`: at most one a local day per actor.
 */
export const NOTICE_RULES = Object.freeze({
  'pair.failed': { count: 3, window: 10 * 60_000, per: 'central' },
  'session.intermediary': { count: 1, per: 'actor' },
  'session.violation': { count: 1, per: 'actor' },
  'session.failed': { count: 1, per: 'actor' },
  'session.superseded': { count: 1, per: 'actor' },
  'central.copy': { count: 1, per: 'actor' },
  'device.clone': { count: 1, per: 'actor' },
  'node.clone': { count: 1, per: 'actor' },
  'rv.conflict': { count: 3, window: DAY, per: 'central' },
  'rv.refused': { count: 3, window: HOUR, per: 'central' },
  'device.not-upgraded': { count: 1, per: 'actor', daily: true },
  'device.old-message': { count: 1, per: 'actor' },
  'device.old-message-far': { count: 1, per: 'actor' },
  'access.probe': { count: 1, per: 'actor' },
  'access.bulk': { count: 1, per: 'actor' },
  'limit.rate': { count: 1, per: 'actor', daily: true, quietable: true },
  'people.flood': { count: 1, per: 'actor', daily: true },
  'people.unapproved': { count: 1, per: 'actor', daily: true },
  'people.fork': { count: 1, per: 'actor', daily: true },
  'people.blackholed': { count: 50, window: DAY, per: 'actor', daily: true },
  // spec local-profiles FR-004, FR-045: every new browser of this computer; a lock at most once a day; a device that
  // tried several profiles; a seat token that was not this device's. local.far: none until research R13 is measured.
  'local.linked': { count: 1, per: 'actor' },
  'login.locked': { count: 1, per: 'actor', daily: true },
  'login.spray': { count: 1, per: 'actor' },
  'seat.foreign': { count: 1, per: 'actor' },
  // spec 001 FR-055: a computer added from the owner's phone opens a notice every time, one per computer
  // («Has añadido "<ordenador>" desde "<aparato>"», with «Quitar»). Added at the Central by the owner: no notice.
  'node.added': { count: 1, per: 'target', actors: ['device'] },
  // contracts/invite.md: an invitation made, or its device let in, from the owner's phone (at the Central she did it
  // herself, here); and what says somebody else had the link, always. One per person or device.
  'invite.created': { count: 1, per: 'target', actors: ['device'] },
  'device.paired': { count: 1, per: 'target', actors: ['device'] },
  // this Central connected with another from the owner's phone: always, one per Central, with «Desconectar»
  'home.linked': { count: 1, per: 'target', actors: ['device'] },
  'invite.refused': { count: 1, per: 'target' },
  'invite.wrong-code': { count: 1, per: 'target' },
  'invite.crowd': { count: 1, per: 'target' },
  'invite.reuse': { count: 1, per: 'target' },
  // FR-134: «No soy yo» on that person's phone, twice in a day: someone at the computer keeps asking as them
  'login.phone.denied': { count: 1, per: 'actor', daily: true },
});

/**
 * What a device marked «Es mío» does that is written down although it is the owner's own (rule 2): it changes who or
 * what is in the Central, and only such a device can do it.
 */
const OWN_ADMIN = Object.freeze(['node.added', 'invite.created', 'invite.cancelled', 'invite.expired', 'invite.refused', 'invite.met', 'home.linked', 'device.paired']);

/** Reconnect failures that are evidence (rule 8); any other is an ordinary reconnect, shown live and never stored. */
export const EVIDENCE = Object.freeze(['ratchet', 'intermediary']);

/**
 * The hub's log calls (`hub.log(what, extra)`, the names of before) as fact inputs, for new lines and for the
 * migration of the old `audit` list. null: not a fact. A device's connection is its use (red team H3); an ordinary
 * reconnect or a replaced connection is shown live only; `proto-offered` is plumbing; `kids-*` go to the kids log.
 * Nothing of `extra` but closed values crosses: no `note`, no name, no `evidence` blob.
 *
 * @param o.profileOf (device_id) => profile_id | null
 */
export function legacyFact(what, extra = {}, { profileOf = () => null } = {}) {
  const x = plain(extra) ? extra : {};
  const id = (k, re) => (own(x, k) && str(x[k], re) ? x[k] : null);
  const device = id('device', DEVICE);
  const profOf = (d) => {
    const p = d ? profileOf(d) : null;
    return str(p, B64_16) ? p : null;
  };
  const about = profOf(device);
  const dev = device ? { t: 'device', device, profile: about } : null;
  const onDevice = device ? { target: { t: 'device', device } } : {};
  const profile = id('profile', B64_16);
  const onProfile = profile ? { target: { t: 'profile', profile } } : {};
  const code = own(x, 'code') && typeof x.code === 'string' ? (CODE.test(x.code) ? x.code : 'other') : null;
  const owner = { t: 'owner' };
  const admin = (kind, more = {}) => ({ kind, actor: owner, about, outcome: 'allowed', ...more });
  const attack = (kind, outcome, more = {}) => ({ kind, actor: dev ?? { t: 'unknown' }, about, outcome, ...(code ? { code } : {}), ...more });
  switch (what) {
    case 'owner-passkey': return admin('passkey.created');
    case 'pair-window-open': return admin('pair.window', { what: 'pairing' });
    case 'near-unverified': return admin('pair.near-unverified', { what: 'pairing' });
    case 'pair-far': return admin('pair.far', { what: 'pairing' });
    case 'paired': return admin('device.paired', onDevice);
    case 're-paired': return admin('device.repaired', onDevice);
    case 'rename': return admin('device.renamed', onDevice);
    case 'unsuspended': return admin('device.unsuspended', onDevice);
    case 'revoked': return admin('device.revoked', onDevice);
    case 'suspended':
      // code 'clock-far': the evidence came after this device's clock was once over a day ahead (storage-sync-01)
      return x.by === 'evidence'
        ? dev ? { kind: 'device.clone', actor: dev, about, ...(x.why === 'clock-far' ? { code: 'clock-far' } : {}), outcome: 'denied' } : null
        : admin('device.suspended', onDevice);
    case 'profile-created': return admin('profile.created', { ...onProfile, about: profile });
    case 'profile-removed': return admin('profile.removed', { ...onProfile, about: profile });
    case 'policy': return admin('policy.changed', { ...onProfile, about: profile });
    case 'profile-epoch': return admin('profile.epoch', { ...onProfile, about: profile });
    case 'profile-offer': return admin('profile.offered', onDevice);
    case 'profile-assigned': return admin('profile.assigned', { ...onDevice, about: id('to', B64_16) });
    case 'profile-declined': return dev ? { kind: 'profile.declined', actor: dev, about, outcome: 'denied', ...onProfile } : null;
    case 'proto-lock': return dev ? { kind: 'device.upgraded', actor: dev, about, outcome: 'allowed' } : null;
    case 'proto-blocked': return dev ? { kind: 'device.not-upgraded', actor: dev, about, outcome: 'denied' } : null;
    case 'pair-failed': return attack('pair.failed', 'denied', { actor: { t: 'unknown' }, what: 'pairing' });
    case 'bind-mismatch': return attack('session.intermediary', 'denied', dev ? { what: 'session' } : { what: 'pairing' });
    case 'session-violation': return dev ? attack('session.violation', 'denied', { what: 'session' }) : null;
    case 'session-failed': return dev && EVIDENCE.includes(code) ? attack('session.failed', 'denied', { what: 'session' }) : null;
    case 'hub-fork': return dev ? attack('central.copy', 'seen') : null;
    case 'rv-conflict': return { kind: 'rv.conflict', actor: { t: 'unknown' }, about: null, outcome: 'seen' };
    case 'rv-sub': {
      const n = own(x, 'n') && Number.isSafeInteger(x.n) && x.n >= 1 ? Math.min(x.n, 1000) : 1;
      return { kind: 'rv.refused', actor: { t: 'unknown' }, about: null, outcome: 'denied', n, ...(code ? { code } : {}) };
    }
    default:
      return null; // session, superseded, proto-offered, kids-*, and anything unknown
  }
}

/** kind -> the name of before, for `hub.audit` (old readers and tests). */
export const OLD_NAME = Object.freeze({
  'passkey.created': 'owner-passkey', 'pair.window': 'pair-window-open', 'pair.near-unverified': 'near-unverified', 'pair.far': 'pair-far',
  'device.paired': 'paired', 'device.repaired': 're-paired', 'device.renamed': 'rename', 'device.suspended': 'suspended',
  'device.clone': 'suspended', 'device.unsuspended': 'unsuspended', 'device.revoked': 'revoked', 'profile.created': 'profile-created',
  'policy.changed': 'policy', 'profile.epoch': 'profile-epoch', 'profile.offered': 'profile-offer', 'profile.assigned': 'profile-assigned',
  'profile.declined': 'profile-declined', 'device.upgraded': 'proto-lock', 'pair.failed': 'pair-failed',
  'session.intermediary': 'bind-mismatch', 'session.violation': 'session-violation', 'session.failed': 'session-failed',
  'central.copy': 'hub-fork', 'rv.conflict': 'rv-conflict', 'rv.refused': 'rv-sub', 'device.not-upgraded': 'proto-blocked',
});

/** A line in the shape of before: { at, what, device?, profile?, code?, n? }. */
export function oldLine(l) {
  const device = l.actor.device ?? l.actor.via ?? l.target?.device;
  const profile = l.target?.profile ?? l.about ?? undefined;
  return {
    at: l.last, what: OLD_NAME[l.kind] ?? l.kind,
    ...(device ? { device } : {}), ...(profile ? { profile } : {}), ...(l.code ? { code: l.code } : {}), ...(l.n > 1 ? { n: l.n } : {}),
  };
}

export class SecLog {
  /**
   * @param o.state    store with get/put ('elffuss-link-state'): keys `audit` (the lines) and `notices`
   * @param o.now      () => ms
   * @param o.isMine   (device_id) => bool: the device is marked «Es mío» (Link SPEC §21.5); false until that exists
   * @param o.onChange () => void
   */
  constructor({ state, now = () => Date.now(), isMine = () => false, onChange = () => {} }) {
    Object.assign(this, { state, now, isMine, onChange });
    this.lines = [];
    this.notices = [];
    this.quiet = []; // [{ rule, actor: key, until }]: «Es normal»
    this.refused = 0; // facts a producer got wrong (rule 4), counted in memory only
    this.recent = new Map(); // notice counting: `${rule}|${scope}` -> [ms], in memory
    this.chain = Promise.resolve();
  }

  /**
   * Reads the log. A line of before (no `v`) becomes a fact through `legacyFact` or goes; its `note`, names and any
   * other text are dropped. The lines of before that are not facts go to `takeRest` (the kids log takes its own).
   */
  async load({ profileOf = () => null, takeRest = async () => {} } = {}) {
    const raw = (await this.state.get('audit')) ?? [];
    const kept = [];
    const rest = [];
    let changed = false;
    for (const a of Array.isArray(raw) ? raw : []) {
      if (a && a.v === 1) {
        const f = this.revive(a);
        if (f) kept.push(f);
        else changed = true;
        continue;
      }
      changed = true;
      const input = a && typeof a.what === 'string' ? legacyFact(a.what, a, { profileOf }) : null;
      const f = input ? shapeOf(input) : null;
      if (f && Number.isSafeInteger(a.at)) {
        if (Number.isSafeInteger(a.n) && a.n > 1) f.n = Math.min(a.n, 1_000_000);
        f.first = f.last = minute(a.at);
        kept.push(f);
      } else if (a) rest.push(a);
    }
    this.lines = kept.sort((a, b) => b.last - a.last);
    const n = (await this.state.get('notices')) ?? null;
    this.notices = Array.isArray(n?.list) ? n.list.filter((x) => x && typeof x.id === 'string') : [];
    this.quiet = Array.isArray(n?.quiet) ? n.quiet : [];
    // what is not a fact (the kids lines) is taken elsewhere before the old list is overwritten
    if (rest.length) await takeRest(rest);
    if (this.expire() || changed) await this.save();
  }

  /** A stored line read back: rebuilt through the same closed shape, its times kept. */
  revive(a) {
    const { v: _v, cat: _c, first, last, ...input } = a;
    const f = shapeOf(input);
    if (!f || !Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return null;
    f.first = first;
    f.last = last;
    return f;
  }

  /**
   * Records a fact (rules 1-6 of the contract). Returns the stored line, or null when refused. Writes are serialized:
   * the line, its notice and the store change together.
   */
  record(input, at = this.now()) {
    const run = this.chain.then(() => this.recordNow(input, at));
    this.chain = run.catch(() => {});
    return run;
  }

  async recordNow(input, at) {
    const f = shapeOf(input);
    if (!f) {
      this.refused++;
      return null;
    }
    // rule 1: the owner appears only in administration lines
    if (f.actor.t === 'owner' && f.cat !== 'admin') return (this.refused++, null);
    // rule 2: a device marked «Es mío» is the owner's own: only evidence about it, and the machine-rate fact; and
    // what it changed in the Central (OWN_ADMIN), which always leaves its line
    if (f.actor.t === 'device' && this.isMine(f.actor.device) && f.cat !== 'attack' && f.kind !== 'limit.rate' && !OWN_ADMIN.includes(f.kind)) return null;
    // rule 3: what someone does with their own things is their use
    if (f.cat === 'access' && f.actor.t === 'device' && f.actor.profile && f.actor.profile === f.about) return null;
    const day = FOLD_DAY.includes(f.kind);
    const stamp = day ? localDayStart(at) : minute(at);
    const bucket = day ? localDayStart(at) : localHourStart(at);
    const key = foldKey(f);
    let i = this.lines.findIndex((l) => foldKey(l) === key && (day ? l.first === bucket : localHourStart(l.first) === bucket));
    if (i < 0 && f.cat === 'people' && f.actor.t === 'person') {
      // rule 9, counted from the log itself: past the cap, «y N más» on that device's last line of the day
      const today = localDayStart(at);
      const mine = this.lines.filter((l) => l.cat === 'people' && l.actor.t === 'person' && l.actor.via === f.actor.via && localDayStart(l.first) === today);
      if (mine.length >= PEOPLE_LINES_A_DAY) i = this.lines.indexOf(mine[0]);
    }
    let line;
    if (i >= 0) {
      [line] = this.lines.splice(i, 1);
      line.n = Math.min(1_000_000, line.n + f.n);
      line.last = stamp;
    } else {
      line = f;
      line.first = stamp;
      line.last = stamp;
    }
    this.lines.unshift(line);
    this.expire();
    this.notice(f, at);
    await this.save();
    return line;
  }

  /** Rule 6: 90 days, then 2 000 lines; limit first, then people, access and attack; admin last. */
  expire() {
    const before = this.lines.length;
    const cut = this.now() - MAX_AGE_MS;
    this.lines = this.lines.filter((l) => l.last >= cut);
    while (this.lines.length > MAX_LINES) {
      let worst = -1;
      for (let j = 0; j < this.lines.length; j++) {
        const l = this.lines[j];
        if (worst < 0) worst = j;
        else {
          const w = this.lines[worst];
          if (EVICT[l.cat] < EVICT[w.cat] || (EVICT[l.cat] === EVICT[w.cat] && l.last < w.last)) worst = j;
        }
      }
      this.lines.splice(worst, 1);
    }
    const cutN = this.now() - 30 * DAY;
    const keep = this.notices.filter((x) => x.state === 'open' || (x.closed ?? x.opened) >= cutN);
    const dropped = keep.length !== this.notices.length;
    this.notices = keep.slice(0, MAX_NOTICES);
    this.quiet = this.quiet.filter((q) => q.until > this.now());
    return dropped || this.lines.length !== before;
  }

  notice(f, at) {
    const rule = NOTICE_RULES[f.kind];
    if (!rule) return;
    if (rule.actors && !rule.actors.includes(f.actor.t)) return;
    // people notices count per reporting device (rule 9), not per contact; per target: one per thing acted on
    const scope = rule.per === 'target' ? `t:${targetKey(f.target)}` : rule.per !== 'actor' ? 'central' : f.actor.t === 'person' ? `d:${f.actor.via}` : actorKey(f.actor);
    if (rule.quietable && this.quiet.some((q) => q.rule === f.kind && q.actor === scope && q.until > at)) return;
    const k = `${f.kind}|${scope}`;
    const times = (this.recent.get(k) ?? []).filter((t) => !rule.window || t > at - rule.window);
    for (let i = 0; i < Math.min(f.n, 200); i++) times.push(at);
    this.recent.set(k, times.slice(-200));
    if (times.length < rule.count) return;
    // one notice of people a reporting device and day, whatever the kind (rule 9)
    const sameRule = (x) => x.rule === f.kind || (f.cat === 'people' && KINDS[x.rule] === 'people');
    const same = this.notices.find((x) => sameRule(x) && x.scope === scope && (x.state === 'open' || !rule.daily || localDayStart(x.opened) === localDayStart(at)));
    if (same?.state === 'open') {
      same.n += f.n;
      same.last = at;
      return;
    }
    if (same && rule.daily) return; // one a day for this actor, even once dismissed
    if (same?.state === 'dismissed' && at - same.closed < DAY && times.length < 2 * (same.n || 1)) return;
    const id = `${at.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    this.notices.unshift({ id, rule: f.kind, scope, actor: { ...f.actor }, about: f.about, ...(f.target ? { target: { ...f.target } } : {}), opened: at, last: at, n: times.length, state: 'open' });
    this.notices.length = Math.min(this.notices.length, MAX_NOTICES);
  }

  /** Close a notice: 'dismissed' (Entendido), 'resolved' (an action was taken), or `quiet` days of «Es normal». */
  async closeNotice(id, { state = 'dismissed', quietDays = 0 } = {}) {
    const x = this.notices.find((n) => n.id === id);
    if (!x) return false;
    x.state = state;
    x.closed = this.now();
    if (quietDays > 0 && NOTICE_RULES[x.rule]?.quietable) this.quiet.push({ rule: x.rule, actor: x.scope, until: this.now() + quietDays * DAY });
    await this.save();
    return true;
  }

  openNotices() {
    return this.notices.filter((x) => x.state === 'open');
  }

  /**
   * What the owner sees (owner decision 2, 2026-12-06): everything but an adult's normal access to another adult's
   * things; of those, only bulk and probing. `kindOf(profile_id)` gives 'owner' | 'adult' | 'child'.
   */
  ownerView(kindOf = () => 'owner') {
    return this.lines.filter((l) => l.cat !== 'access' || l.kind === 'access.bulk' || !l.about || kindOf(l.about) !== 'adult');
  }

  /**
   * «Guardar una copia» (owner decision 3, FR-042; the page asks for the passkey first): exactly the lines of the
   * owner's column, as a JSON text for a file the owner saves. Names are not in it, as in the log. Records log.copied.
   */
  async copy(kindOf) {
    await this.chain;
    const lines = this.ownerView(kindOf).map((l) => ({ ...l, actor: { ...l.actor }, ...(l.target ? { target: { ...l.target } } : {}) }));
    const text = JSON.stringify({ v: 1, made: this.now(), lines }, null, 1);
    await this.record({ kind: 'log.copied', actor: { t: 'owner' }, outcome: 'allowed', n: 1 });
    return text;
  }

  /** Rule 7: «Borrar el registro» (the page asks for the passkey first). Leaves one line, and no notices. */
  async erase() {
    await this.chain;
    const at = minute(this.now());
    this.lines = [Object.assign(shapeOf({ kind: 'log.cleared', actor: { t: 'owner' }, outcome: 'allowed' }), { first: at, last: at })];
    this.notices = [];
    this.quiet = [];
    this.recent.clear();
    await this.save();
  }

  async save() {
    // plain objects in the store: structured clone and JSON keep them as they are
    await this.state.put('audit', this.lines.map((l) => ({ ...l, actor: { ...l.actor }, ...(l.target ? { target: { ...l.target } } : {}) })));
    await this.state.put('notices', { list: this.notices, quiet: this.quiet });
    try {
      this.onChange();
    } catch {
      /* the page's problem */
    }
  }
}
