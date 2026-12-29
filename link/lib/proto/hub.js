// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// The Central (hub) side of elffuss-link/v1 and v2 (SECURITY.md §15), F1: pairing window (§5.2, §14.1),
// pairing handshake and approval (§5.4-§5.6), device records (§5.8, §14.3),
// reconnection with the two-phase ratchet and clone evidence (§6.2-§6.5,
// §14.4, §14.5), rendezvous ids (§6.6), the RPC enforcement point for remote
// text turns (§9.1, §9.4, §10.3) and the scheduler (§10.5).
//
// No DOM here: the page (pages/central/) draws what the events say. Transport
// is injected (an RvClient factory and an rtc implementation), so the same
// code runs in Node tests against fakes and hostile mailboxes.
//
// F4/F5 core: profile records with per-profile key state (§21), parental
// policies signed with `policy_sign` (§27.2), and the kids enforcement of
// proto/kids.js in the RPC path for devices of a `child` profile.

import { LinkError, b64url, b64urlDecode, base32, toHex } from '../core/bytes.js';
import { getSubtle, randomBytes, sha256 } from '../core/primitives.js';
import { parseVault, verifyKeyChain } from '../core/person-vault.js';
import { sealPart } from '../core/person-store.js';
import { canonicalJson } from '../core/canon.js';
import { createProfileKeys, legacyOfPasskey, newKek, newProfileRecord, passkeyFromLegacy, profileIdBytes, rotateProfileKeys } from '../core/profile-keys.js';
import { VaultRates, checkVersion, keepVersions, migrateTo3, recordFieldsOf, refreshSealed, versionOf } from './vaults.js';
import { defaultKidsPolicy, issuePolicy, makeExitVerifier, newPolicySigner, signPolicy } from '../core/policy.js';
import { KidsGuard } from './kids.js';
import { KIDS_WHATS, KidsLog } from './kids-log.js';
import { SecLog, legacyFact, oldLine } from './seclog.js';
import { Gateway } from './gateway.js';
import { kidsImagePrompt, kidsPhotoPrompt } from './kids-prompts.js';
import { photoShape } from './photo.js';
import { importPsk, pad, unpad } from '../core/noise.js';
import { NODE_QR_PREFIX, newPairingCode } from '../core/qr.js';
import { cpaceFinish, cpaceStart } from '../core/cpace.js';
import { codeCi, codeMailbox, codePrs, codePsk, drawCode } from '../core/paircode.js';
import { sameName } from '../core/invite.js';
import { NodeError, Nodes, afterNodeError } from './nodes.js';
import { generateStatic } from '../core/keys.js';
import { ReplayCache } from '../core/replay.js';
import * as ratchet from '../core/ratchet.js';
import { RV_FRAME, decodeReconnectMsg1, openFrame, pairingOutputs, pairingResponder, reconnectOutputs, reconnectResponder, sealFrame } from '../core/session.js';
import { computeBindDigests, hubFingerprint, newSubKey, rvToken, mailboxId, sasMatches, verifyBindDigests } from '../core/schedule.js';
import { SecureChannel } from './channel.js';
import { checkCompact } from './sdp.js';
import { pairingWhere, verdict } from './near.js';
import { Scheduler, BusyError } from './scheduler.js';
import {
  APP_VER, COOLDOWN_S, DATA_VER, LOCAL_FROM, PAIR_PERSON_FROM, PAIR_ROTATE_S, PAIR_WINDOW_S, PING_MISSES, PING_MS, PROTO_MAX, PROTO_V2_FROM, QUOTA_MEDIA_FROM, R2_FROM, RECORD_DAYS, SUITE,
  WORDS_V2_FROM, appVerAtLeast, cleanName, dec, enc, fingerprintWords, hex, nowS, randomId, utcDayOf, wordsVersion,
} from './common.js';
import { MAX_RESULT, PHOTO_TASKS } from './schemas.js';
import { LocalSeats } from './local.js';
import { loginNeeds } from '../core/login.js';
import { Introductions } from './intro.js';
import { Invitations } from './invites.js';
import { PeopleHome } from './people-home.js';

const PAIR_TTL_S = 130;
// A typed code (spec 001 FR-054) lives 2 minutes, inside the mailbox's 130 s for pairing ids; after a wrong guess the
// window shows another, up to CODE_TRIES codes that failed in one window.
const CODE_TTL_S = 120;
const CODE_TRIES = 3;
const CODE_DRAWS = 8; // nameplates tried when the mailbox says another window holds one
// From `code.b` to msg1: a run that goes quiet ends its code, so nobody holds a window by starting and stopping.
const CODE_STEP_MS = 15_000;
// FR-054d: once a device that typed a code says «Vincular», the owner has 2 minutes to compare its words and allow it;
// the device waits a little longer (sat.js, 150 s), so it hears the Central's refusal rather than its own timeout.
const ALLOW_MS = 120_000;
const NEAR_TEXT = { near: 'en tu wifi', unverified: 'red sin comprobar', far: 'fuera de tu wifi' };
const OFFER_TTL_MS = 3 * 60_000; // the device holder has three minutes to answer a profile offer
const PART_BYTES = 192 * 1024; // a picture travels in parts of this size (base64 in one rpc message ≤ 256 KiB)
const MAX_PICTURE = 8 * 1024 * 1024;
// Limits (spec 001). Text answers `quota`, which every frame knows in llm.err; a picture answers `quota` only to a frame
// that knows it in task.err (app_ver ≥ QUOTA_MEDIA_FROM) and `busy` to older ones (plan §Deployment, step 3).
const QUOTA_TEXT = 'Has pedido mucho a tu Central en poco tiempo. Espera un rato.';
const QUOTA_MEDIA = 'Tu Central está ocupada.';
const UNAVAILABLE = {
  'text-to-image': 'Tu Central no puede dibujar ahora.',
  'image-to-image': 'Tu Central no puede convertir fotos en dibujos ahora.',
  cutout: 'Tu Central no puede quitar fondos ahora.',
  'image-to-video': 'Tu Central no puede hacer vídeos ahora.',
};
const SUPERSEDE_GRACE_MS = 2000;
const STUN = [{ urls: 'stun:stun.elffuss.com:3478' }];

const deviceIdOf = async (pub) => base32(await sha256(pub));
/** A word handled while its session shuts (the answer finds the channel closed) ends with that session, which onClose
 *  handles: not an error left unhandled (proto/channel.js does the same for the words that arrive later). */
const endsWithSession = (p) =>
  p?.catch?.((e) => {
    if (e?.code !== 'closed') throw e;
  });
/** The apps a child's device may use: the main app, and its preview for tests on real phones (pages/link/frame.js). */
const KIDS_APPS = new Set(['elffuss.com', 'pre.elffuss.com']);
/** Sessions in which an enrolled device could not be offered v2 before the owner is told (SECURITY.md §15.4 point 3). */
export const PROTO_MISSES = 3;

/** A copy of `xs` in uniformly random order (Fisher-Yates over crypto randomness). */
function shuffled(xs) {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const r = randomBytes(4);
    const j = (((r[0] << 24) | (r[1] << 16) | (r[2] << 8) | r[3]) >>> 0) % (i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** A set of kids' lines named whatever their order: what the owner compared is what leaves the clear store (S3d). */
export async function kidsLinesHash(lines) {
  const each = lines.map((a) => canonicalJson(a)).sort();
  return b64url(await sha256(new TextEncoder().encode(each.join('\n'))));
}

/** The owner's key ceremony once the vault is stored: the copy still to check, then done (S3b, D-09). */
const KEY_STEPS = Object.freeze(['copy', 'done']);

export class Hub {
  /**
   * @param o.keys    key store (get/put/delete) for CryptoKeys: core openIdbKeyStore('elffuss-link-keys') or MemoryKeyStore
   * @param o.state   store for records without keys ('elffuss-link-state')
   * @param o.rv      () => RvClient (opened by the hub)
   * @param o.rtc     { createPeer }
   * @param o.compute { caps(): Promise<llm[]>, run(req): Promise<{answer, tokens}> } or null
   * @param o.onEvent (ev) => void
   * @param o.kids    { filterList: bytes of proto/kids-data/filter-es.starter.txt (without it, child requests are refused),
   *                    pictureList: bytes of proto/kids-data/filter-es-dibujo.starter.txt (pictures only) }
   * @param o.engine   () => sha256 (b64url) of this page's engine pin, or null: nodes with another one are not used
   *                   (spec 001 FR-028); with null, none is
   * @param o.reencode async (png) => {bytes, width, height}: decode a node's picture and encode it again (FR-040);
   *                   without it no picture goes to a node
   * @param o.mono     monotonic clock in ms (performance.now): the seats and the computer passwords' waits (spec local-profiles)
   * @param o.localApps the product origins this Central's local page answers (proto/local.js LOCAL_APPS)
   * @param o.people  { store, ws, mb, quota }: the people's mailbox at this Central and the way to others'
   *                   (proto/people-home.js); without it no device is offered it
   * @param o.r2     false: draw QRs without the R2 tag (a Central from before R2; SECURITY.md §15.9). Default true.
   */
  static async open(o) {
    const h = new Hub();
    Object.assign(h, {
      keys: o.keys, state: o.state, rvFactory: o.rv, rtc: o.rtc, compute: o.compute ?? null,
      onEvent: o.onEvent ?? (() => {}), now: o.now ?? (() => Date.now()), suite: o.suite ?? SUITE,
      name: cleanName(o.name ?? 'Mi Central'), kidsFilterList: o.kids?.filterList ?? null, kidsPictureList: o.kids?.pictureList ?? null,
      // What this Central says as app_ver (tests stand in a newer or older Central with it, as with Satellite).
      appVer: o.appVer ?? APP_VER,
      // R2 (SECURITY.md §15.9): QRs say the Central pairs in v2. false stands in a Central from before R2 (tests).
      r2: o.r2 ?? true,
      // The stored-data format this code knows (checkDataVer); tests stand in a newer Central with it, as with appVer.
      dataVer: o.dataVer ?? DATA_VER,
      // Which tasks besides 'text-to-image' caps.media names. A frame from before 2026-12-05 knows only text-to-image
      // and image-to-image, and cuts the session over any other word; frames from then on ignore what they do not know.
      // So a task is named here only once the frames that would refuse it are gone (`photoCaps` was the first step).
      mediaTasks: o.mediaTasks ?? (o.photoCaps === true ? ['image-to-image'] : []),
      engineOf: o.engine ?? (() => null), reencode: o.reencode ?? null,
    });
    h.devices = new Map();
    h.sessions = new Map(); // device_id -> session
    h.nodeSessions = new Map(); // a node's device_id -> session (spec 001: never in a loop over devices)
    h.idmap = new Map(); // rv id hex -> { device_id, day } | { pairing: sidhex }
    h.convs = new Map(); // rcorr -> conversation state
    h.replay = new ReplayCache();
    // people first, devices second, weighted by the priority the owner set (spec 001 FR-018)
    h.scheduler = new Scheduler({ weightOf: (p) => h.gateway?.weightOf(p) ?? 2, textFirst: () => h.gateway?.textFirst !== false });
    h.offers = new Map(); // offer id -> { devId, profileId, resolve, reject, timer }
    h.profilesQueue = Promise.resolve();
    h.win = { state: 'idle' };
    h.msg2Fail = 0;
    await h.load();
    // The Central's own computer (spec local-profiles): its local window, tickets, seats and computer passwords.
    h.local = await LocalSeats.open(h, { ...(o.mono ? { mono: o.mono } : {}), ...(o.localApps ? { apps: o.localApps } : {}) });
    // A computer added from the owner's phone (spec 001 FR-055): its words, «Es mío» and the caps scope (proto/intro.js).
    h.intro = new Introductions(h);
    // People invited by link (spec 001 FR-067, proto/invites.js), here and from the owner's phone.
    h.invites = await new Invitations(h).load();
    // Their messages wait here, and go from here to other people's Centrals (proto/people-home.js).
    h.people = new PeopleHome(h, o.people ?? null);
    // never in the way of the Central itself: a mailbox that does not open is a mailbox nobody is offered
    await h.people.load().catch((e) => ((h.people.o = null), h.emit({ type: 'people-home', error: String(e?.code ?? e?.name ?? 'store') })));
    return h;
  }

  emit(ev) {
    try {
      this.onEvent(ev);
    } catch {
      /* the page's problem */
    }
  }

  /**
   * The format of this Central's stores (DATA_VER, proto/common.js), checked before load() touches either of them. The
   * data lives only in the owner's browser: a release rolled back on purpose (deploy/link-deploy.sh keeps a data floor
   * against mistakes, not against root), or a page from before a switch, can be older than what is stored. Older code
   * must not read or write newer data, so it stops here with 'newer-data' and writes nothing.
   */
  async checkDataVer() {
    const known = this.dataVer;
    const v = await this.state.get('data_ver');
    if (v === undefined) return void (await this.state.put('data_ver', known)); // a new Central, or one from before the check
    if (!Number.isSafeInteger(v) || v < 1) throw new LinkError('storage', `stored data_ver is not a format number (${typeof v === 'number' ? v : typeof v})`);
    if (v > known) throw new LinkError('newer-data', `stored data is in format ${v}, this code knows up to ${known}`);
    // 1 → 2 has nothing to migrate; 2 → 3 gives the profile records their seal fields and the owner record its
    // passkeys (proto/common.js, proto/vaults.js). The number and what it migrates go in one transaction, first.
    if (v < known) {
      const m = v < 3 && known >= 3 ? await migrateTo3(this.state) : { puts: [], deletes: [] };
      await this.state.putMany([['data_ver', known], ...m.puts], m.deletes);
    }
  }

  async load() {
    await this.checkDataVer(); // first: nothing below may read or write a store this code does not know
    let me = await this.keys.get('hub');
    if (!me) {
      const st = await generateStatic(this.suite);
      me = { static: st, kSub: await newSubKey(), created: this.now() };
      await this.keys.put('hub', me);
    }
    this.me = me;
    this.hubId = await sha256(me.static.publicKey);
    // The top right of the Central (one list for everyone): v2 once this Central is at least WORDS_V2_FROM. A phone
    // computes the same words with the list both of them know (wordsVersion), so a phone still on an older frame
    // shows v1 words until its chat moves to the new frame.
    this.words = await fingerprintWords(me.static.publicKey, appVerAtLeast(this.appVer, WORDS_V2_FROM) ? 2 : 1);
    // Those older phones show this Central's words in v1 (caps.hub.fp). On a key where the lists differ (about 3 in
    // 10), the Central's own screen shows that line too, so a person comparing the two screens finds theirs.
    const v1 = await fingerprintWords(me.static.publicKey, 1);
    this.wordsOld = v1.join(' · ') === this.words.join(' · ') ? null : v1;
    for (const d of (await this.state.get('devices')) ?? []) this.devices.set(d.device_id, d);
    // Devices paired before 2026-12-07 held `compute.media` only in a child profile: every one may ask for pictures now.
    let widened = false;
    for (const d of this.devices.values()) if (d.scopes && !d.scopes['compute.media']) (d.scopes['compute.media'] = true), (widened = true);
    if (widened) await this.state.put('devices', [...this.devices.values()]);
    this.meta = (await this.state.get('meta')) ?? { failures: 0, cooldownUntil: 0, name: this.name };
    if (this.meta.name) this.name = this.meta.name;
    // F4/F5: the keys DB wrap key and the policy signing key; profiles, the owner one implicit since F1.
    // part_sign (spec 001 §SealedPart, C-22): the kids' log parts, and nothing else, are signed with it
    if (!me.kek || !me.policySign || !me.partSign) {
      me.kek ??= await newKek();
      me.policySign ??= await newPolicySigner();
      me.partSign ??= await newPolicySigner();
      await this.keys.put('hub', me);
    }
    this.ownerProfileId = b64url(this.hubId.slice(0, 16));
    this.profiles = new Map(((await this.state.get('profiles')) ?? []).map((p) => [p.profile_id, p]));
    if (!this.profiles.has(this.ownerProfileId)) this.profiles.set(this.ownerProfileId, newProfileRecord({ kind: 'owner', name: 'Principal', now: this.now(), profile_id: this.ownerProfileId }));
    // The owner's passkey lives in the owner record (spec 001 S3). An owner record that was never stored is made just
    // above: it takes the passkey of the old state key `owner`, which then goes, as in the 2 → 3 migration (proto/vaults.js).
    const ownerRec = this.profiles.get(this.ownerProfileId);
    const legacy = (await this.state.get('owner')) ?? null;
    if (legacy && !ownerRec.passkeys?.length) {
      ownerRec.passkeys = [passkeyFromLegacy(legacy)];
      await this.state.putMany([['profiles', [...this.profiles.values()]]], ['owner']);
    }
    this.owner = ownerRec.passkeys?.length ? legacyOfPasskey(ownerRec.passkeys[0]) : null;
    await refreshSealed(this.profiles, this.state);
    this.vaultRates = new VaultRates();
    this.policyCache = new Map();
    // Spec 001: the security log (facts, never use) and, apart, a child's activity under the child's policy. The old
    // `audit` list is migrated on the first load: its kids lines move to the kids log, the rest become facts or go.
    this.seclog = new SecLog({ state: this.state, now: () => this.now(), onChange: () => this.emit({ type: 'seclog' }) });
    this.kidsLog = new KidsLog({
      state: this.state, now: () => this.now(), viewOf: (p) => this.policyOf(p)?.activity_view ?? null,
      onChange: (entry) => this.emit({ type: 'kids-activity', entry }),
      // sealed once a parent's key counts (spec 001 US5, plan.md §S3d)
      sealTo: (child) => this.kidsSealTo(child),
      seal: ({ child, day, part, parents, entries }) => sealPart({
        childPid: profileIdBytes(child), day, part, parents, entries,
        sign: async (bytes) => new Uint8Array(await getSubtle().sign({ name: 'ECDSA', hash: 'SHA-256' }, this.me.partSign.privateKey, bytes)),
      }),
      hash: (lines) => kidsLinesHash(lines),
      scrub: () => this.state.scrub?.(),
    });
    await this.seclog.load({ profileOf: (id) => this.devices.get(id)?.profile_id ?? null, takeRest: (rest) => this.kidsLog.load({ moved: rest }) });
    if (!this.kidsLog.loaded) await this.kidsLog.load();
    // Limits (spec 001 plan §Limits): counted in memory. Only the owner's choices are stored (levels, «Solo avisar» or
    // «Aplicar», priorities, the schedule for the others, pauses); the one fact is the machine-rate one. Without a
    // choice, «Solo avisar» runs for the first 7 days from the day this code first ran, then «Aplicar».
    const limits = (await this.state.get('limits')) ?? {};
    this.gateway = new Gateway({
      now: () => this.now(), settings: limits,
      onRate: (who) => this.seclog.record({
        kind: 'limit.rate', actor: { t: 'device', device: who.device, profile: who.profile }, about: who.profile,
        outcome: this.gateway.mode === 'enforce' ? 'limited' : 'seen',
      }),
    });
    this.gateway.scheduler = this.scheduler;
    if (!Number.isSafeInteger(limits.observeFrom)) await this.state.put('limits', this.gateway.settings());
    this.kidsFilterSha = this.kidsFilterList ? b64url(await sha256(this.kidsFilterList)) : null;
    this.kids = new KidsGuard({ state: this.state, now: () => this.now(), filterList: this.kidsFilterList, pictureList: this.kidsPictureList, log: ({ what, ...rest }) => this.log(what, rest) });
    // Nodes (spec 001 C): other computers that lend their engine, under their own `nodes` key (proto/nodes.js)
    this.nodes = await new Nodes({ store: this.state, now: () => this.now(), engine: () => this.engineOf(), reencode: this.reencode, emit: (e) => this.emit(e) }).load();
  }

  /** hello.hub's app_ver, only for a frame that knows the field (WORDS_V2_FROM): older schemas are closed. */
  verFor(peerVer) {
    return appVerAtLeast(peerVer, WORDS_V2_FROM) ? { app_ver: this.appVer } : {};
  }

  /**
   * A record's words follow the list it shares with the Central now (its latest authenticated app_ver), so the device
   * list and the phone's screen always match. The caller saves the record.
   */
  async refreshWords(r, peerVer) {
    const v = wordsVersion(this.appVer, peerVer);
    if ((r.fp_v ?? 1) === v || !r.pub) return;
    r.fp = (await fingerprintWords(b64urlDecode(r.pub), v)).join(' · ');
    r.fp_v = v;
  }

  async saveDevices() {
    await this.state.put('devices', [...this.devices.values()]);
    this.emit({ type: 'devices', devices: this.list() });
  }

  // A paired satellite's link (mailbox ids, ratchet, protocol version) is a device's or a node's: these few places
  // treat both alike; everything else keeps nodes out of the loops over devices (spec 001 FR-029).

  /** The node with this id, never a device. */
  isNode(id) {
    return !this.devices.has(id) && this.nodes.has(id);
  }

  linkOf(id) {
    return this.devices.get(id) ?? this.nodes.get(id);
  }

  /** Where the ratchet of a device or a node lives in the keys store. */
  keyOf(id) {
    return this.isNode(id) ? `node:${id}` : `dev:${id}`;
  }

  saveLink(d) {
    return this.isNode(d.device_id) ? this.nodes.save() : this.saveDevices();
  }

  *links() {
    yield* this.devices.values();
    yield* this.nodes.recs.values();
  }

  /**
   * The hub's log calls, by their names of before. A child's activity goes to the kids log; the rest becomes a fact of
   * the security log (proto/seclog.js `legacyFact`) or nothing: a device's connection is its use, and `extra` crosses
   * only as closed values (no note, no name).
   */
  async log(what, extra = {}) {
    if (KIDS_WHATS.includes(what)) return void (await this.kidsLog.add({ what, ...extra }));
    const input = legacyFact(what, extra, { profileOf: (id) => this.devices.get(id)?.profile_id ?? null });
    if (input) await this.seclog.record(input);
  }

  /**
   * The profile a session acts for (spec local-profiles FR-023): on a local device, the person seated now (null before
   * anyone sits); on any other, the device's own. Every session path reads this, never `d.profile_id`.
   */
  profileOf(sess) {
    const d = this.devices.get(sess.device_id);
    if (!d) return null;
    return d.local ? (sess.seat && this.local.seats.get(d.device_id) === sess.seat ? sess.seat.profile_id : null) : d.profile_id ?? null;
  }

  /** Who a device is for the limits: its group by the session's profile kind (one budget per device: spec 001). */
  whoOf(d, sess = null) {
    const profile = sess ? this.profileOf(sess) : d.local ? null : d.profile_id ?? null;
    const kind = this.profiles.get(profile)?.kind;
    return { device: d.device_id, profile, group: kind === 'owner' ? 'owner' : kind === 'child' ? 'kids' : 'adults' };
  }

  /** When a device was last seen, by local day: the hour of a turn is that person's use. */
  seen(d) {
    const t = new Date(this.now());
    d.last_seen = new Date(t.getFullYear(), t.getMonth(), t.getDate()).getTime();
  }

  /** The owner chose a level for a group (Seguridad → Límites); passkey first. */
  async setLimitLevels(levels, { uv = false } = {}) {
    return this.setLimits({ levels }, { uv });
  }

  /**
   * The owner's choices for the limits (Seguridad → Límites y prioridades), passkey first: `levels` per group, `mode`
   * ('observe' «Solo avisar» | 'enforce' «Aplicar» | 'auto'), `priorities` { profile_id: 'alta' | 'normal' | 'baja' },
   * `schedule` for the others ({ from, to } or null) and `textFirst`. One line in the log for the limits, one for the
   * priorities when they changed.
   */
  async setLimits(patch = {}, { uv = false } = {}) {
    if (this.owner && !uv) throw new LinkError('uv-required', 'Confirma con tu passkey');
    const g = this.gateway;
    const rest = () => JSON.stringify([g.levels, g.chosen, g.schedule, g.textFirst]);
    const before = [rest(), JSON.stringify(g.priorities)];
    if (patch.levels) g.setLevels(patch.levels);
    if (Object.hasOwn(patch, 'mode')) g.setMode(patch.mode);
    if (patch.priorities) g.setPriorities(Object.fromEntries(Object.entries(patch.priorities).filter(([id]) => this.profiles.has(id))));
    if (Object.hasOwn(patch, 'schedule')) g.setSchedule(patch.schedule);
    if (Object.hasOwn(patch, 'textFirst')) g.textFirst = patch.textFirst !== false;
    await this.state.put('limits', g.settings());
    // a line only for what changed: saving the sheet as it was says nothing
    if (rest() !== before[0]) await this.seclog.record({ kind: 'limits.changed', actor: { t: 'owner' }, about: null, outcome: 'allowed' });
    if (JSON.stringify(g.priorities) !== before[1]) await this.seclog.record({ kind: 'priority.changed', actor: { t: 'owner' }, about: null, outcome: 'allowed' });
    this.emit({ type: 'limits' });
  }

  /**
   * «Pausar 1 h» a device or a person ({ device } or { profile }): what it has queued or running stops, and its requests
   * get `busy` until then. The owner's choice: it applies in «Solo avisar» too. One line says who paused whom.
   */
  async pause(target, { uv = false } = {}) {
    const t = target.device ? { t: 'device', id: target.device } : { t: 'profile', id: target.profile };
    if (t.t === 'device' ? !this.devices.has(t.id) : !this.profiles.has(t.id) || t.id === this.ownerProfileId) throw new LinkError('not-found', 'No está en la Central');
    this.othersNeedUv(t.t === 'device' ? this.devices.get(t.id).profile_id : t.id, uv);
    const until = this.gateway.pause(t);
    await this.state.put('limits', this.gateway.settings());
    const stop = new BusyError();
    for (const d of this.devices.values()) if (t.t === 'device' ? d.device_id === t.id : d.profile_id === t.id) this.scheduler.abortDevice(d.device_id, stop);
    if (t.t === 'profile') for (const seat of this.local.seats.values()) if (seat.profile_id === t.id) this.scheduler.abortDevice(seat.device_id, stop);
    await this.seclog.record({ kind: 'pause.set', actor: { t: 'owner' }, about: null, target: t.t === 'device' ? { t: 'device', device: t.id } : { t: 'profile', profile: t.id }, outcome: 'allowed' });
    this.emit({ type: 'limits' });
    return until;
  }

  /** «Reanudar»: the pause ends now. Passkey first, as reactivating a device: a child at the Central cannot lift its own. */
  async unpause(target, { uv = false } = {}) {
    if (this.owner && !uv) throw new LinkError('uv-required', 'Confirma con tu passkey');
    const t = target.device ? { t: 'device', id: target.device } : { t: 'profile', id: target.profile };
    if (!this.gateway.unpause(t)) return false;
    await this.state.put('limits', this.gateway.settings());
    await this.seclog.record({ kind: 'pause.lifted', actor: { t: 'owner' }, about: null, target: t.t === 'device' ? { t: 'device', device: t.id } : { t: 'profile', profile: t.id }, outcome: 'allowed' });
    this.emit({ type: 'limits' });
    return true;
  }

  /** The machine's pressure as the page reads it (status.js): at 'critical' («Al límite») no new remote pictures. */
  setLoad(state) {
    this.gateway.setLoad(state);
  }

  /**
   * A refusal of the gateway in the words the device knows (FR-019). Text: `quota` with the time to come back. Pictures:
   * `quota` only to frames that know it in task.err (app_ver ≥ QUOTA_MEDIA_FROM), `busy` to the others. A pause is
   * `busy` with its end, the schedule for the others is `schedule` with the time it opens; a full queue and the load
   * rule are `busy`.
   */
  limitErr(sess, kind, v) {
    const until = v.resume ? ` hasta las ${v.resume}` : '';
    const resume = v.resume ? { resume: v.resume } : {};
    switch (v.code) {
      case 'pause': return ['busy', `Tu Central te ha puesto en pausa${until}.`, resume];
      case 'schedule': return ['schedule', `Tu Central no atiende ahora. Vuelve a las ${v.resume}.`, resume];
      case 'rate':
      case 'quota': {
        if (kind === 'media' && !appVerAtLeast(sess.appVer, QUOTA_MEDIA_FROM)) return ['busy', QUOTA_MEDIA, {}];
        return v.code === 'rate' ? ['quota', QUOTA_TEXT, {}] : ['quota', `Has llegado al límite de tu Central${until}.`, resume];
      }
      default: return ['busy', QUOTA_MEDIA, {}];
    }
  }

  /**
   * The security log and the kids log in the line shape of before ({ at, what, device, profile, … }), newest first.
   * Only the kids' lines still in clear: a sealed child's log is in its parts, which only a parent opens (spec 001
   * US5), so this is not all of it once a parent is sealed.
   */
  get audit() {
    return [...this.seclog.lines.map(oldLine), ...this.kidsLog.lines].sort((a, b) => b.at - a.at);
  }

  async setName(name) {
    this.name = cleanName(name, this.name);
    this.meta.name = this.name;
    await this.state.put('meta', this.meta);
  }

  async setOwnerCredential(cred) {
    await this.storeOwner(cred);
    await this.log('owner-passkey');
  }

  /**
   * What the owner's passkey signed about itself (`be`: it syncs to her phone), for one stored before that was kept: from
   * then on her phone can answer with it (proto/intro.js ownerCredential). Never changes one already known.
   */
  async setOwnerFlags({ be, bs }) {
    if (!this.owner || typeof this.owner.be === 'boolean' || typeof be !== 'boolean') return;
    await this.storeOwner({ ...this.owner, be, bs: !!bs });
  }

  /** A higher signCount seen for the owner's passkey (proto/intro.js). */
  async setOwnerCount(count) {
    if (this.owner) await this.storeOwner({ ...this.owner, count });
  }

  /** The owner's passkey, in the owner record (spec 001 S3; hub.owner keeps the shape pages/central/webauthn.js wrote). */
  storeOwner(cred) {
    return this.writeProfiles(async () => {
      const passkeys = [passkeyFromLegacy(cred)];
      await this.state.put('profiles', [...this.profiles.values()].map((p) => (p.profile_id === this.ownerProfileId ? { ...p, passkeys } : p)));
      // only this field, on the record itself: a change another caller made in memory meanwhile stays (78, S3a)
      this.profiles.get(this.ownerProfileId).passkeys = passkeys;
      this.owner = cred;
      this.profilesEvent();
    });
  }

  /**
   * Every write of 'profiles' goes through one queue: each takes its picture of the records when its turn comes, so
   * two writers never drop each other's change (78's review of S3a). A failure does not stop the queue.
   */
  writeProfiles(fn) {
    const run = this.profilesQueue.then(fn);
    this.profilesQueue = run.catch(() => {});
    return run;
  }

  list() {
    return [...this.devices.values()].map((d) => ({
      ...d,
      online: this.sessions.get(d.device_id)?.state === 'committed',
    }));
  }

  // ------------------------------------------------------------------ mailbox

  async start() {
    await this.connectRv();
    this.pingTimer = setInterval(() => this.pingAll(), PING_MS);
    this.seatTimer = setInterval(() => this.local.sweep().catch(() => {}), 5000);
    this.dayTimer = setInterval(() => this.resubscribe({ enroll: true }).catch(() => {}), 60_000);
  }

  async connectRv() {
    this.rv = this.rvFactory();
    this.rv.onDeliver = (id, rcorr, frame) => this.onDeliver(id, rcorr, frame).catch(() => {});
    this.rv.onConflict = () => this.log('rv-conflict', { note: 'aviso del buzón (no verificado)' });
    this.rv.onClose = () => {
      if (this.stopped) return;
      this.idmap.clear();
      // 1 s, then twice as long each time up to 30 s, until a socket holds (a refused retry counts against the mailbox's
      // limits too: a fixed second kept the Central out, 2026-12-06)
      this.rvBackoff = Math.min(30_000, (this.rvBackoff || 500) * 2);
      setTimeout(() => this.connectRv().catch(() => {}), this.rvBackoff);
    };
    await this.rv.open();
    await this.resubscribe({ enroll: true });
    // the wait starts again at 1 s once a socket has held for a minute
    const rv = this.rv;
    const held = setTimeout(() => this.rv === rv && !rv.closed && (this.rvBackoff = 0), 60_000);
    held.unref?.();
    if (this.win.state === 'open') for (const c of this.win.codes.values()) if (!c.killed) await this.rv.sub(c.tokSid, { pairing: true }).catch(() => {});
    await this.invites.resubscribe();
  }

  /** The days a device's ids are listened on: today and tomorrow, and yesterday for 10 minutes after midnight (§6.6). */
  subDays() {
    const now = this.now();
    const today = utcDayOf(now);
    const days = [today, today + 1];
    if (now - today * 86_400_000 < 10 * 60_000) days.push(today - 1);
    return days;
  }

  /**
   * Subscribe every live device's ids for subDays(). Serialized: the minute timer, a pairing, a lock and a revoke each
   * see the result of the one before, so one pass can never unsubscribe ids that another just added. `enroll`: only
   * the passes that do not follow a session (the minute timer, a new socket) may start listening on a device's v2 ids
   * (enrollV2).
   */
  resubscribe({ enroll = false } = {}) {
    const run = (this.subQueue ?? Promise.resolve()).then(() => this.resubscribeNow({ enroll }));
    this.subQueue = run.catch(() => {});
    return run;
  }

  /**
   * Start listening on the v2 ids of every device that has shown an app able to move (v2_capable) and is not listened
   * on in v2 yet: in the first enrolling pass of each UTC day only, when every device subscribes a new day anyway.
   * A SUB for new ids right after a session would tell the untrusted mailbox which ids are v2, and it could refuse
   * exactly those for good while v1 kept working (review of dd10b0b, v2-handshakes-001). Here they arrive in a batch
   * with every device's next day, in random order, so refusing them means refusing v1 ids too.
   */
  async enrollV2(now) {
    const today = utcDayOf(now);
    if (today <= (this.meta.v2_enroll_day ?? -1)) return;
    const changed = new Set();
    for (const d of this.links()) {
      if (d.v2_capable && !d.v2_listen && (d.min_version ?? 1) < 2) {
        d.v2_listen = true;
        changed.add(this.isNode(d.device_id) ? 'nodes' : 'devices');
      }
    }
    if (changed.has('devices')) await this.saveDevices();
    if (changed.has('nodes')) await this.nodes.save();
    this.meta.v2_enroll_day = today;
    await this.state.put('meta', this.meta);
  }

  async resubscribeNow({ enroll = false } = {}) {
    if (!this.rv || this.rv.closed) return;
    const now = this.now();
    if (enroll) await this.enrollV2(now);
    const days = this.subDays();
    const want = new Map();
    for (const d of this.links()) {
      if (d.expires_at < now) continue;
      for (const version of this.versionsOf(d)) {
        for (const day of days) {
          const tok = await rvToken(this.me.kSub, b32bytes(d), day, version);
          const id = await mailboxId(tok);
          want.set(hex(id), { device_id: d.device_id, day, tok, id, version, ok: false });
        }
      }
    }
    for (const [h, v] of this.idmap) if (!v.pairing && !want.has(h)) {
      this.rv.unsub(v.id);
      this.idmap.delete(h);
    }
    this.subRefused ??= new Set();
    for (const h of this.subRefused) if (!want.has(h)) this.subRefused.delete(h);
    let fresh = null;
    // New ids in random order: the order must not say which are v1 and which v2 (the mailbox sees only opaque ids).
    for (const [h, v] of shuffled([...want].filter(([x]) => !this.idmap.has(x)))) {
      this.idmap.set(h, v); // routes what arrives while the SUB is in flight
      try {
        await withTimeout(this.rv.sub(v.tok), 15_000, 'timeout');
        v.ok = true; // SUB_OK: the mailbox delivers this id to us
        this.subRefused.delete(h);
      } catch (e) {
        // Refused (limit, conflict), timed out or the socket went: forget it so the next pass asks again.
        if (this.idmap.get(h) === v) this.idmap.delete(h);
        if (!this.subRefused.has(h)) {
          this.subRefused.add(h);
          fresh = { code: e.code, n: (fresh?.n ?? 0) + 1 };
        }
      }
    }
    // One line per pass, and only for ids not reported before: the mailbox is untrusted and must not be able to push
    // the evidence out of the audit log.
    if (fresh) await this.log('rv-sub', fresh);
  }

  /** True when every id the hub should hold for (device, version) today is confirmed by the mailbox (SUB_OK). */
  async listening(d, version) {
    for (const day of this.subDays()) {
      const id = await mailboxId(await rvToken(this.me.kSub, b32bytes(d), day, version));
      if (!this.idmap.get(hex(id))?.ok) return false;
    }
    return true;
  }

  /**
   * The mailbox namespaces the hub listens on for a device (SECURITY.md §15.4): v1 only until it is enrolled in v2
   * (v2_listen) or has been offered v2, both until its first v2 session, then v2 only. A v1 frame for a device locked
   * to v2 never even reaches the hub.
   */
  versionsOf(d) {
    if ((d.min_version ?? 1) >= 2) return [2];
    return (d.offered_version ?? 1) >= 2 || d.v2_listen ? [1, 2] : [1];
  }

  async rvIdsFor(d, version = 1) {
    // From yesterday at the earliest (the 10 minutes after midnight still use it): with the end renewed on every
    // session, counting from the pairing day would outgrow the 200-id cap.
    const from = Math.max(utcDayOf(d.paired_at), utcDayOf(this.now()) - 1);
    const to = utcDayOf(d.expires_at);
    const ids = [];
    for (let day = from; day <= to && ids.length < 200; day++) ids.push(b64url(await mailboxId(await rvToken(this.me.kSub, b32bytes(d), day, version))));
    return { rv_ids: ids, from_day: from, expires_at: d.expires_at };
  }

  /**
   * Announce v2 to a satellite that can read the word (authenticated app_ver >= PROTO_V2_FROM; SECURITY.md §15.4).
   * The phone moves to the v2 ids for good, so `proto` goes out only once the mailbox has confirmed (SUB_OK) every v2
   * id the hub listens on today. This never subscribes anything itself: a device is listened on in v2 from its
   * pairing (a new device, ids in one shuffled pass) or from the next day's enrolling pass (enrollV2). A session in
   * which an enrolled device cannot be offered v2 counts; at PROTO_MISSES the owner is told (`proto-blocked`), because
   * an untrusted mailbox that refuses on purpose must not keep a device classical in silence. Re-sent on every
   * session, like rv.ids.
   */
  async offerV2(d, channel, appVer) {
    if (!appVerAtLeast(appVer, PROTO_V2_FROM)) return false;
    // a node's protocol state is kept with the node, and its lines are not a device's
    const node = this.isNode(d.device_id);
    if (!d.v2_capable) {
      d.v2_capable = true;
      await this.saveLink(d);
    }
    if (!this.versionsOf(d).includes(2)) return false; // not enrolled yet: the next day's pass does it
    if (!(await this.listening(d, 2))) {
      d.v2_misses = (d.v2_misses ?? 0) + 1;
      await this.saveLink(d);
      if (d.v2_misses === PROTO_MISSES && !node) await this.log('proto-blocked', { device: d.device_id });
      return false;
    }
    const first = (d.offered_version ?? 1) < PROTO_MAX;
    if (first || d.v2_misses) {
      d.offered_version = PROTO_MAX;
      delete d.v2_misses;
      await this.saveLink(d);
    }
    if (first && !node) await this.log('proto-offered', { device: d.device_id, max: PROTO_MAX });
    await channel.send('ctl', { t: 'proto', max: PROTO_MAX, ...(await this.rvIdsFor(d, 2)) });
    return true;
  }

  async onDeliver(id, rcorr, frame) {
    if (frame.length !== RV_FRAME) return;
    const conv = this.convs.get(rcorr);
    if (conv) return conv.next(frame);
    const route = this.idmap.get(hex(id));
    if (!route) return;
    if (route.invite) return this.invites.deliver(route.invite, rcorr, frame);
    if (route.pairing) return this.pairMsg1(route, rcorr, frame);
    return this.reconnectMsg1(route, id, rcorr, frame);
  }

  // ------------------------------------------------------------------ pairing window (§5.2, §14.1)

  /** Step 1 of the sheet: the install QR, no secret (§5.2). */
  installQr() {
    return 'https://link.elffuss.com/p';
  }

  needsPasskeyToOpen() {
    return this.meta.failures >= 2 && this.now() < this.meta.cooldownUntil;
  }

  /**
   * Step 2: open the window. `uv` = a fresh owner passkey assertion verified by the page. `node`: «Añadir un
   * ordenador» (spec 001 FR-023), a window for a computer that will lend its engine: only once the owner has a passkey,
   * always with it, and with codes of their own prefix, which phones refuse.
   * `person`: whose the device will be (spec 001 FR-073, owner 2026-12-27: «vincular siempre debería ir asociado a un
   * usuario»), a profile id: the owner's (the default), a child's with its rules, or an adult's first device (pairPerson).
   */
  async openWindow({ uv = false, node = false, by = 'qr', person = this.ownerProfileId } = {}) {
    if (by !== 'qr' && by !== 'code') throw new LinkError('range', 'pairing: by');
    const who = node ? null : this.pairPerson(person);
    // A typed code (FR-054 for a computer that lends its engine, FR-054d for a device with no camera) and a computer's
    // window both need the owner's passkey: a device's QR window keeps today's rules.
    if ((node || by === 'code') && !this.owner) throw new LinkError('passkey-first', 'Crea antes tu passkey en «Seguridad».');
    if ((node || by === 'code') && !uv) throw new LinkError('uv-required', 'Confirma con tu passkey');
    if (this.win.state !== 'idle') this.closeWindow('restart');
    if (this.needsPasskeyToOpen() && !uv) throw new LinkError('cooldown', 'Demasiados intentos. Espera 10 minutos o confirma con tu passkey.');
    if (uv && this.needsPasskeyToOpen()) {
      this.meta.failures = 0;
      await this.state.put('meta', this.meta);
    }
    const now = this.now();
    this.win = { state: 'open', kind: node ? 'node' : 'device', by, codes: new Map(), endsAt: now + PAIR_WINDOW_S * 1000, seen: new Set(), lockedHash: null, codeFails: 0, person: who };
    await this.drawFor(this.win);
    this.win.endTimer = setTimeout(() => this.closeWindow('timeout'), PAIR_WINDOW_S * 1000);
    await this.log('pair-window-open');
  }

  /**
   * Who a new device is for (FR-073): {id, kind, name}, from the profile record. The owner; a child that has its rules (a
   * child with none would have every request refused, `childOf`); or an adult who has no device yet (contracts/invite.md
   * v3). The rest of an adult's devices are theirs to add, with their own key (welcome thread S4): a second one added by
   * the owner could enter as that adult on the Central's own computer.
   */
  pairPerson(profileId) {
    const rec = typeof profileId === 'string' ? this.profiles.get(profileId) : null;
    if (!rec) throw new LinkError('not-found', 'no such person');
    if (profileId === this.ownerProfileId) return { id: profileId, kind: 'owner', name: 'Principal' };
    if (rec.kind === 'child' && rec.policy) return { id: profileId, kind: 'child', name: rec.name };
    if (rec.kind === 'child') throw new LinkError('not-found', 'a child with no rules');
    if (this.devicesOf(profileId).length) throw new LinkError('has-device', `${rec.name} ya tiene un aparato en tu Central. Si lo ha cambiado, quita antes el viejo.`);
    return { id: profileId, kind: 'adult', name: rec.name };
  }

  /** The devices of a person, never a shared seat. */
  devicesOf(profileId) {
    return [...this.devices.values()].filter((d) => !d.local && d.profile_id === profileId);
  }

  /** The first code of a window, and its timer: a QR every PAIR_ROTATE_S, a typed code every CODE_TTL_S. */
  async drawFor(w, after = null) {
    clearInterval(w.rotateTimer);
    if (w.by === 'code') await this.newTypedCode(after);
    else await this.rotate();
    if (this.win !== w || w.state !== 'open') return;
    w.rotateTimer = setInterval(() => (w.by === 'code' ? this.newTypedCode() : this.rotate()).catch(() => {}), (w.by === 'code' ? CODE_TTL_S : PAIR_ROTATE_S) * 1000);
  }

  /**
   * «¿Tiene cámara?»: the open window of a computer switches between the typed code and the QR, without a new passkey
   * (the owner confirmed when opening it). A device's window too (FR-054d), but its QR window was opened without one:
   * going from its QR to a code takes the owner's passkey (`uv`), going back to the QR does not. Only while nobody is
   * pairing.
   */
  async switchWindow(by, { uv = false } = {}) {
    const w = this.win;
    if (w.state !== 'open' || (w.kind !== 'node' && w.kind !== 'device')) throw new LinkError('state', 'no window to switch');
    if (by !== 'qr' && by !== 'code') throw new LinkError('range', 'pairing: by');
    if (w.by === by) return;
    if (w.kind === 'device' && by === 'code') {
      if (!this.owner) throw new LinkError('passkey-first', 'Crea antes tu passkey en «Seguridad».');
      if (!uv) throw new LinkError('uv-required', 'Confirma con tu passkey');
    }
    for (const c of w.codes.values()) if (!c.killed) this.killCode(c);
    w.by = by;
    await this.drawFor(w);
  }

  /**
   * A typed code (spec 001 FR-054, contracts/node.md §By code): 3 digits for the nameplate, whose mailbox id this
   * window subscribes, and 5 for the CPace password. A nameplate another window holds (SUB_NO with CONFLICT) is drawn
   * again. `after`: why the previous code ended, for the sheet («wrong»).
   */
  async newTypedCode(after = null) {
    const w = this.win;
    if (w.state !== 'open' || w.by !== 'code') return;
    const now = this.now();
    if (now >= w.endsAt) return this.closeWindow('timeout');
    for (const c of w.codes.values()) if (!c.killed) this.killCode(c);
    const hfp = await hubFingerprint(this.me.static.publicKey);
    for (let i = 0; i < CODE_DRAWS; i++) {
      const code = drawCode();
      const { tok, id } = await codeMailbox(w.kind, code.nameplate);
      if (w.codes.has(hex(id))) continue;
      try {
        await this.rv.sub(tok, { pairing: true });
      } catch (e) {
        if (e?.code === 'conflict') continue;
        throw e;
      }
      if (this.win !== w || w.state !== 'open') return this.rv?.unsub(id);
      const exp = nowS(now) + Math.min(CODE_TTL_S, Math.ceil((w.endsAt - now) / 1000));
      const c = { byCode: true, sid: id, nameplate: code.nameplate, password: code.password, hfp, exp, killed: false };
      w.codes.set(hex(id), c);
      this.idmap.set(hex(id), { pairing: hex(id), id });
      this.emit({ type: 'code', text: code.text, exp: exp * 1000, windowEnds: w.endsAt, kind: w.kind, after });
      return;
    }
    await this.failWindow('busy', { count: false });
  }

  async rotate() {
    const w = this.win;
    if (w.state !== 'open') return;
    const now = this.now();
    if (now >= w.endsAt) return this.closeWindow('timeout');
    for (const c of w.codes.values()) if (!c.killed) this.killCode(c);
    const ttl = Math.min(PAIR_TTL_S, Math.ceil((w.endsAt - now) / 1000));
    // R2 (SECURITY.md §15.9): every QR this window draws, a device's or a node's, says the Central pairs in v2.
    const code = await newPairingCode({ hubStaticPub: this.me.static.publicKey, nowSeconds: nowS(now), ttl, r2: this.r2, ...(w.kind === 'node' ? { prefix: NODE_QR_PREFIX } : {}) });
    const c = { ...code, pskKey: await importPsk(code.psk), killed: false };
    w.codes.set(hex(code.sid), c);
    this.idmap.set(hex(code.sid), { pairing: hex(code.sid), id: code.sid });
    await this.rv.sub(code.tokSid, { pairing: true });
    this.emit({ type: 'qr', text: code.text, exp: code.exp, windowEnds: w.endsAt, kind: w.kind });
  }

  killCode(c) {
    c.killed = true;
    this.rv?.unsub(c.sid);
    this.idmap.delete(hex(c.sid));
  }

  closeWindow(why) {
    const w = this.win;
    if (w.state === 'idle') return;
    clearInterval(w.rotateTimer);
    clearTimeout(w.endTimer);
    clearTimeout(w.allowTimer);
    for (const c of w.codes?.values() ?? []) if (!c.killed) this.killCode(c);
    if (w.conv) {
      clearTimeout(w.conv.stall);
      this.convs.delete(w.conv.rcorr);
    }
    if (w.channel && !w.done) w.channel.shut('window-closed');
    w.peer && !w.done && w.peer.close();
    this.win = { state: 'idle' };
    this.emit({ type: 'window', state: 'idle', why });
  }

  async failWindow(code, { count = true } = {}) {
    const w = this.win;
    if (w.state === 'idle' || w.failed) return;
    w.failed = true;
    // a local window never pushes the owner's next phone pairing into a passkey (spec local-profiles FR-001)
    if (w.kind === 'local') count = false;
    if (count) {
      this.meta.failures += 1;
      if (this.meta.failures >= 2) this.meta.cooldownUntil = this.now() + COOLDOWN_S * 1000;
      await this.state.put('meta', this.meta);
    }
    await this.log('pair-failed', { code });
    this.emit({ type: 'pair-failed', code });
    this.closeWindow(code);
  }

  async pairMsg1(route, rcorr, frame) {
    const w = this.win;
    if (w.state === 'idle' || w.failed) return;
    const code = w.codes.get(route.pairing);
    if (!code) return;
    if (code.byCode) return this.codeMsgA(code, rcorr, frame);
    const read = await this.readPairMsg1(code, frame);
    if (!read) return; // not psk-valid in any version this code takes: does not count (§5.2)
    const { hs, version } = read;
    const h = hex(await sha256(frame));
    if (w.state !== 'open') {
      if (h === w.lockedHash) return; // byte-identical repeat
      // A second distinct psk-valid msg1 on any sid of the window: abort (§5.2). failWindow closes the window,
      // which shuts the first phone's channel too.
      return this.failWindow('crowd');
    }
    w.state = 'locked';
    w.lockedHash = h;
    clearInterval(w.rotateTimer);
    for (const c of w.codes.values()) if (c !== code && !c.killed) this.killCode(c);
    this.emit({ type: 'window', state: 'locked' });
    return this.pairMsg2(rcorr, hs, code, version);
  }

  /**
   * Read a pairing msg1 on `code`. An R2 code (SECURITY.md §15.9) is read in v2 first, then in v1: a frame from before
   * R2 parses the QR without seeing the tag and sends v1. A version that does not read the frame is not an attempt;
   * only a msg1 that no version of the code reads is "not psk-valid" (§5.2), so the window's 'crowd' rule counts the
   * same frames as before R2. Returns { hs, version } or null.
   */
  async readPairMsg1(code, frame) {
    for (const version of code.r2 ? [2, 1] : [1]) {
      const hs = await pairingResponder({ sid: code.sid, hfp: code.hfp, exp: code.exp, psk: code.pskKey, hubStatic: this.me.static, suite: this.suite, version });
      try {
        await hs.readMessage(frame, { padTo: RV_FRAME });
        return { hs, version };
      } catch {
        // not this version
      }
    }
    return null;
  }

  /** After a valid msg1: the rest of the conversation goes to pairNext, and msg2 goes out. */
  async pairMsg2(rcorr, hs, code, version = 1) {
    const w = this.win;
    const conv = { rcorr, step: 'msg3', hs, code, version };
    w.conv = conv;
    // No direct path at all is the network, not an attempt: it does not count towards the cooldown.
    conv.next = (f) => this.pairNext(conv, f).catch((e) => (e?.code === 'ice' ? this.failWindow('no-path', { count: false }) : this.failWindow('handshake')));
    this.convs.set(rcorr, conv);
    const msg2 = await hs.writeMessage(enc({ hub_name: this.name, app_ver: this.appVer }), { padTo: RV_FRAME });
    this.rv.reply(rcorr, msg2);
  }

  /**
   * FR-054, first frame on a typed code's id: `code.a` {v, sid, Y}. One CPace run per code: the window locks, answers
   * `code.b` with its share, fingerprint and end, and waits for msg1 under the psk from ISK. A frame that is not
   * `code.a` is ignored and counts for nothing. So is a second `code.a` while a run is going (78's review): anyone can
   * reach all 1 000 ids, so aborting there would let them cut every pairing under way, and the run is already bound
   * to the first one's share. A run with no msg1 within CODE_STEP_MS ends its code (failCode 'stall').
   */
  async codeMsgA(code, rcorr, frame) {
    const w = this.win;
    let m;
    try {
      m = dec(unpad(frame, RV_FRAME));
    } catch {
      return;
    }
    if (!m || m.t !== 'code.a' || m.v !== 1 || typeof m.sid !== 'string' || typeof m.Y !== 'string') return;
    let sid, Y;
    try {
      sid = b64urlDecode(m.sid, 16);
      Y = b64urlDecode(m.Y, 32);
    } catch {
      return;
    }
    if (w.state !== 'open' || code.used) return;
    code.used = true;
    w.state = 'locked';
    clearInterval(w.rotateTimer);
    this.emit({ type: 'window', state: 'locked' });
    const st = cpaceStart({ prs: codePrs(code.password), ci: codeCi(w.kind, code.nameplate), sid });
    let isk;
    try {
      isk = cpaceFinish(st, Y, { initiator: false });
    } catch {
      return this.failCode(code, 'pake');
    }
    code.pskKey = await codePsk(w.kind, isk);
    const conv = { rcorr, step: 'code-msg1', code };
    conv.next = (f) => this.codeMsg1(conv, f).catch(() => this.failCode(code, 'handshake'));
    w.conv = conv;
    this.convs.set(rcorr, conv);
    conv.stall = setTimeout(() => conv.step === 'code-msg1' && this.failCode(code, 'stall', { count: false }), this.codeStepMs ?? CODE_STEP_MS);
    this.rv.reply(rcorr, pad(enc({ t: 'code.b', Y: b64url(st.Y), hfp: b64url(code.hfp), exp: code.exp }), RV_FRAME));
  }

  /** msg1 under the psk from the code. Failing here is the one guess of a wrong code (or of someone else's). */
  async codeMsg1(conv, frame) {
    const w = this.win;
    if (w.conv !== conv || conv.step !== 'code-msg1') return;
    conv.step = 'busy';
    clearTimeout(conv.stall);
    const { code } = conv;
    const hs = await pairingResponder({ sid: code.sid, hfp: code.hfp, exp: code.exp, psk: code.pskKey, hubStatic: this.me.static, suite: this.suite });
    try {
      await hs.readMessage(frame, { padTo: RV_FRAME });
    } catch {
      this.rv.reply(conv.rcorr, pad(enc({ t: 'code.no' }), RV_FRAME));
      return this.failCode(code, 'wrong-code');
    }
    this.convs.delete(conv.rcorr);
    w.lockedHash = hex(await sha256(frame));
    return this.pairMsg2(conv.rcorr, hs, code);
  }

  /**
   * A typed code was guessed wrong, or its run broke: it counts towards today's cooldown, and the window shows a
   * fresh code saying why («Alguien ha probado un código que no era»), never retrying in silence. After CODE_TRIES
   * such codes, or in cooldown, the window closes.
   */
  async failCode(code, why, { count = true } = {}) {
    const w = this.win;
    if (w.state === 'idle' || w.failed || !w.codes.has(hex(code.sid))) return;
    if (w.conv?.code === code) {
      clearTimeout(w.conv.stall);
      this.convs.delete(w.conv.rcorr);
      w.conv = null;
    }
    this.killCode(code);
    w.codeFails += 1;
    // A wrong guess counts towards today's cooldown; a run that only went quiet guessed nothing.
    if (count) {
      this.meta.failures += 1;
      if (this.meta.failures >= 2) this.meta.cooldownUntil = this.now() + COOLDOWN_S * 1000;
      await this.state.put('meta', this.meta);
    }
    await this.log('pair-failed', { code: why });
    if (w.codeFails >= CODE_TRIES || this.now() >= w.endsAt) {
      w.failed = true;
      this.emit({ type: 'pair-failed', code: 'code-tries' });
      return this.closeWindow('code-tries');
    }
    w.state = 'open';
    await this.drawFor(w, why === 'stall' ? 'stall' : 'wrong');
  }

  async pairNext(conv, frame) {
    const w = this.win;
    if (w.conv !== conv) return;
    if (conv.step === 'msg3') {
      conv.step = 'busy';
      const p = dec(await conv.hs.readMessage(frame, { padTo: RV_FRAME }));
      if (!p || typeof p !== 'object') throw new LinkError('protocol', 'msg3');
      const rs = conv.hs.remoteStatic();
      const session = conv.hs.session;
      const out = await pairingOutputs(session);
      conv.out = out;
      conv.session = session;
      conv.info = {
        pub: rs,
        device_id: await deviceIdOf(rs),
        name: cleanName(p.device_name, 'Móvil'),
        platform: cleanName(p.platform, '?'),
        app: cleanName(p.app, 'elffuss.com'),
        installed: p.installed === true,
        app_ver: typeof p.app_ver === 'string' ? p.app_ver.slice(0, 32) : '',
      };
      // R2 (§15.9): a frame that reads the tag pairs only in v2, so a v1 pairing on a tagged code from such a frame is
      // a bug or tampering, never a fallback. Refused here, inside the authenticated msg3 (failWindow 'handshake').
      if (conv.code?.r2 && conv.version !== 2 && appVerAtLeast(conv.info.app_ver, R2_FROM)) throw new LinkError('protocol', 'v1 pairing from a frame that reads R2');
      conv.info.paired_v = conv.version ?? 1;
      // the device's words in the list both screens know (its app_ver came inside msg3, authenticated)
      conv.info.words_v = wordsVersion(this.appVer, conv.info.app_ver);
      conv.info.words = await fingerprintWords(rs, conv.info.words_v);
      // Any network (owner's decision, 2026-11-28; SECURITY.md §12): our STUN as well, so a phone on the other
      // band of the router, on another wifi or on mobile data still finds the Central. ICE prefers the LAN pair.
      const peer = await this.rtc.createPeer({ iceServers: STUN, lanOnly: false });
      w.peer = peer;
      const offer = await peer.offer();
      conv.step = 'answer';
      this.rv.reply(conv.rcorr, await sealFrame(session.send, enc({ offer })));
      return;
    }
    if (conv.step === 'answer') {
      conv.step = 'busy';
      const { answer } = dec(await openFrame(conv.session.recv, frame));
      checkCompact(answer, { lanOnly: false });
      await w.peer.complete(answer);
      this.rv.reply(conv.rcorr, await sealFrame(conv.session.send, enc({})));
      this.convs.delete(conv.rcorr);
      await w.peer.opened();
      await this.pairChannel(conv);
    }
  }

  async pairChannel(conv) {
    const w = this.win;
    const peer = w.peer;
    let gotHello;
    const hello = new Promise((r) => (gotHello = r));
    const satOk = deferred();
    const channel = await SecureChannel.create({
      session: conv.session,
      dcs: peer.channels,
      role: 'H',
      peerRole: w.kind === 'node' ? 'node' : w.kind === 'local' ? 'local' : 'device',
      onMessage: (ch, m) => {
        if (m.t === 'hello') gotHello(m);
        else if (m.t === 'pair.ok') satOk.resolve(true);
        else if (m.t === 'pair.decline') {
          satOk.resolve(false);
          // «Cancelar» on the other screen ends the window at once and as such, at whatever step the Central is: its
          // channel closes right after, and that close must not be what ends it («Se ha cortado la conexión»). While
          // the owner is asked to allow a device by code (FR-054d) it is device-cancelled, counted as refuse() is:
          // whoever typed the code got as far as asking.
          if (this.win === w && !w.done) {
            clearTimeout(w.allowTimer);
            this.failWindow(w.state === 'allow' ? 'device-cancelled' : 'profile-declined').catch(() => {});
          }
        }
        else if (m.t === 'ping') channel.send('ctl', { t: 'pong', n: m.n }).catch(() => {});
      },
      onClose: (code) => {
        satOk.resolve(false);
        if (!w.done && this.win === w) this.failWindow(code === 'aead' || code === 'protocol' ? code : 'handshake', { count: code !== 'transport' });
      },
    });
    w.channel = channel;
    const certs = await peer.certs();
    // FR-073: who the device will be, right before hello.hub on the same ordered ctl channel (78's frame takes one
    // pair.for, only before hello.hub: at hello.hub it knows whether one comes, with no wait for an older Central).
    // Only to a frame at least PAIR_PERSON_FROM; msg3 already told its version, authenticated.
    if (w.kind === 'device' && appVerAtLeast(conv.info.app_ver, PAIR_PERSON_FROM)) {
      await channel.send('ctl', { t: 'pair.for', kind: w.person.kind, name: w.person.name, by: '' });
    }
    await channel.send('ctl', { t: 'hello.hub', bind: b64url(await computeBindDigests(conv.out.kBind, conv.out.hh, certs.own, certs.remote)), ...this.verFor(conv.info.app_ver) });
    const m = await withTimeout(hello, 15_000, 'handshake');
    if (!(await verifyBindDigests(conv.out.kBind, conv.out.hh, certs.own, certs.remote, b64urlDecode(m.bind, 32)))) {
      await this.log('bind-mismatch', { note: 'posible intermediario' });
      channel.shut('bind');
      return;
    }
    const sel = await peer.selected();
    if (w.kind === 'local') {
      // The Central's own computer (spec local-profiles FR-004): no SAS and no passkey. The code came only over the local
      // channel, in this browser; the device confirms by itself, and the window's kind, not the device, makes it local.
      w.state = 'await-device';
      w.satOk = satOk.promise;
      w.info = conv.info;
      w.conv = conv;
      w.where = 'local';
      return this.approveLocal(w);
    }
    // Every pairing names its person (FR-073). A frame older than PAIR_PERSON_FROM heard no pair.for and pairs only
    // into the owner's profile: for anyone else it is told to update, and never lands in the owner's profile instead
    // (a child's phone would enter as the owner). Not counted: nobody tried anything.
    if (w.kind === 'device' && w.person.kind !== 'owner' && !appVerAtLeast(conv.info.app_ver, PAIR_PERSON_FROM)) {
      await channel.send('ctl', { t: 'pair.denied', code: 'update' }).catch(() => {});
      return this.failWindow('update', { count: false });
    }
    // Where the phone is only informs the owner; it never stops the pairing (SECURITY.md §12).
    const where = pairingWhere(m.near, verdict(sel), { rtt: sel?.rtt, hostPair: sel?.hostPair });
    if (where === 'unverified') await this.log('near-unverified', { note: 'proximidad no verificable en este lado' });
    if (where === 'far') await this.log('pair-far', { note: 'el móvil no estaba en la wifi de la Central' });
    w.state = 'sas';
    w.sas = conv.out.sas;
    w.satOk = satOk.promise;
    w.info = conv.info;
    w.conv = conv;
    w.where = where;
    // A device by typed code waits for the owner to compare its words (FR-054d). A computer by typed code sends its
    // 6 digits back too, as by camera (owner, 2026-12-19: «la vinculación debe de pedir un código en contra cuando se
    // añade un nodo»): the code bound the ends one way, the 6 digits and the passkey bind them the other.
    if (w.by === 'code' && w.kind !== 'node') return this.awaitAllow(w);
    this.emit({ type: 'await-sas', kind: w.kind, where, device: this.deviceView(conv.info), near: NEAR_TEXT[where] });
  }

  deviceView(info) {
    return { name: info.name, platform: info.platform, words: info.words, installed: info.installed };
  }

  /**
   * FR-054d, a device by typed code: the device says «Vincular» first (`pair.ok`), and only then does the Central show
   * «"<aparato>" quiere vincularse» with the device's 5 words for the owner to compare with its screen. Someone who saw
   * the code and typed it first would land in the owner's profile; this approval is what stops them. «Permitir» held
   * down (allow()) adds it; a refusal (refuse()) or `ALLOW_MS` without one ends the window, and the device hears
   * `pair.denied`. No second passkey: the window opened with one, and the threat here is the device, not the screen.
   */
  async awaitAllow(w) {
    w.state = 'await-device';
    this.emit({ type: 'window', state: 'await-device' });
    const yes = await withTimeout(w.satOk, 120_000, 'timeout').catch(() => false);
    if (this.win !== w || w.failed || w.state !== 'await-device') return;
    if (!yes) return this.failWindow('profile-declined');
    w.state = 'allow';
    w.allowTimer = setTimeout(() => this.win === w && w.state === 'allow' && this.refuse('allow-timeout').catch(() => {}), this.allowMs ?? ALLOW_MS);
    this.emit({ type: 'await-allow', kind: w.kind, where: w.where, device: this.deviceView(w.info), near: NEAR_TEXT[w.where] });
  }

  /** «Permitir», held down at the Central, for a device that typed a code (FR-054d). */
  async allow() {
    const w = this.win;
    if (w.state !== 'allow') throw new LinkError('state', 'nothing to allow');
    clearTimeout(w.allowTimer);
    return this.finishApprove(w);
  }

  /**
   * The owner said no to a device that typed a code, or let it wait too long (`allow-timeout`): the device hears why,
   * and it counts towards today's cooldown, as a wrong 6 digits does: whoever typed the code got as far as asking.
   */
  async refuse(why = 'refused') {
    const w = this.win;
    if (w.state !== 'allow') throw new LinkError('state', 'nothing to refuse');
    clearTimeout(w.allowTimer);
    await w.channel.send('ctl', { t: 'pair.denied', code: why }).catch(() => {});
    // failWindow shuts the channel; shutting it here first would end the window as a cut connection instead
    await this.failWindow(why);
    return { ok: false, code: why };
  }

  /**
   * The owner typed the code and held «Permitir» (§5.6). `uv` must be true when an
   * owner passkey exists (the page verified a fresh assertion). One wrong code burns the window.
   */
  async approve(typed, { uv = false } = {}) {
    const w = this.win;
    if (w.by === 'code' && w.kind !== 'node') throw new LinkError('state', 'a device by code is allowed with its words');
    if (w.state !== 'sas') throw new LinkError('state', 'nothing to approve');
    if (this.owner && !uv) throw new LinkError('uv-required', 'Confirma con tu passkey');
    if (!sasMatches(typed, w.sas)) {
      await w.channel.send('ctl', { t: 'pair.denied', code: 'sas-mismatch' }).catch(() => {});
      // failWindow shuts the channel; shutting it first ended the window as a cut connection («Se ha cortado»)
      await this.failWindow('sas-mismatch');
      return { ok: false, code: 'sas-mismatch' };
    }
    return this.finishApprove(w);
  }

  /** The device (or computer) says yes, then it is stored: after the typed 6 digits, or at once for a typed code. */
  async finishApprove(w) {
    // after «Permitir» for a device by code the device has already said yes: no «waiting for the device» on screen
    const allowed = w.state === 'allow';
    w.state = 'await-device';
    if (!allowed) this.emit({ type: 'window', state: 'await-device' });
    const yes = await withTimeout(w.satOk, 120_000, 'timeout').catch(() => false);
    if (!yes) {
      await this.failWindow('profile-declined');
      return { ok: false, code: 'declined' };
    }
    // A computer is a device or a node of this Central, never both (contracts/node.md «Pairing»).
    if (w.kind === 'node' ? this.devices.has(w.info.device_id) : this.nodes.has(w.info.device_id)) {
      const code = w.kind === 'node' ? 'is-device' : 'is-node';
      await w.channel.send('ctl', { t: 'pair.denied', code }).catch(() => {});
      await this.failWindow(code, { count: false });
      return { ok: false, code };
    }
    if (w.kind === 'node') return this.approveNode(w);
    const now = this.now();
    const info = w.info;
    const old = this.devices.get(info.device_id);
    // the person chosen when the window opened (FR-073), checked again: a child removed meanwhile pairs nobody, and
    // only the main app joins a child's profile (no Claw or Code devices), as assignDevice says
    // (the device checks pair.approved says the same kind and name as pair.for: what it was told is what it gets)
    const who = w.person;
    let now2;
    try {
      now2 = this.pairPerson(who.id);
    } catch {
      now2 = null;
    }
    if (!now2 || now2.kind !== who.kind || now2.name !== who.name) {
      await w.channel.send('ctl', { t: 'pair.denied', code: 'no-person' }).catch(() => {});
      await this.failWindow('no-person', { count: false });
      return { ok: false, code: 'no-person' };
    }
    if (who.kind === 'child' && !KIDS_APPS.has(info.app)) {
      await w.channel.send('ctl', { t: 'pair.denied', code: 'kids-app' }).catch(() => {});
      await this.failWindow('kids-app', { count: false });
      return { ok: false, code: 'kids-app' };
    }
    // a device this Central knows keeps its own profile: moving one is «Asociar a…» (profile.offer), with its rules
    if (old && old.profile_id !== who.id) {
      await w.channel.send('ctl', { t: 'pair.denied', code: 'known-device' }).catch(() => {});
      await this.failWindow('known-device', { count: false });
      return { ok: false, code: 'known-device' };
    }
    // w.done in the same turn as the session: a close from here on is the session's, never the window's
    const res = await this.enrol({ info, psk0: w.conv.out.psk0, who, near: w.where === 'near', channel: w.channel, peer: w.peer, onAdopt: () => (w.done = true) });
    if (!res.ok) {
      // a channel already closed ended the window through the pairing handler
      if (w.done) await this.failWindow('handshake', { count: false });
      return res;
    }
    const d = res.device;
    this.meta.failures = 0;
    await this.state.put('meta', this.meta);
    await this.log('paired', { device: d.device_id, name: d.name });
    this.closeWindow('paired');
    this.emit({ type: 'paired', device: d });
    // a device straight into a child's profile: the profile's other devices hear it, as after «Asociar a…»
    if (who.kind !== 'owner') this.emit({ type: 'profile-device-added', profile: who.id, device: d.name, notify: [...this.devices.values()].filter((x) => x.profile_id === who.id && x.device_id !== d.device_id).map((x) => x.device_id) });
    await this.resubscribe();
    return { ok: true, device: d };
  }

  /**
   * A device everyone agreed on enters the Central in `who`'s profile (FR-073): its record, its keys, its session, and
   * `pair.approved` as the first word it hears. The pairing window (finishApprove) and an invitation (proto/invites.js)
   * end here alike. `extra`: more fields of the record. Resolves {ok: true, device}, or {ok: false, code: 'handshake'}
   * with everything undone when the device never heard it.
   */
  async enrol({ info, psk0, who, near, channel, peer, onAdopt, extra = {} }) {
    const now = this.now();
    const old = this.devices.get(info.device_id);
    const d = {
      device_id: info.device_id,
      pub: b64url(info.pub),
      name: uniqueName(info.name, [...this.devices.values()].filter((x) => x.device_id !== info.device_id).map((x) => x.name)),
      fp: info.words.join(' · '),
      fp_v: info.words_v,
      platform: info.platform,
      app: info.app,
      scopes: { 'compute.llm': true, 'compute.media': true },
      paired_near: near,
      paired_at: now,
      expires_at: now + RECORD_DAYS * 86_400_000,
      last_seen: now,
      profile_id: who.id,
      caps_reported: { installed: info.installed },
      // the frame's version at its latest session: which ways in this device can answer (spec local-profiles FR-130)
      app_ver: typeof info.app_ver === 'string' ? info.app_ver.slice(0, 32) : '',
      tools_auto: false,
      local: false,
      ...extra,
      // A re-pairing never takes a device back (review of dd10b0b): the same device_id is the same static key, so it
      // keeps its lock and its v2 state, and the phone keeps min_ver and its v2 ids too (sat.js pair()).
      min_version: Math.max(1, old?.min_version ?? 1),
    };
    const capable = appVerAtLeast(info.app_ver, PROTO_V2_FROM);
    if (capable || old?.v2_capable) d.v2_capable = true;
    if (old?.offered_version) d.offered_version = old.offered_version;
    // A device the hub has no record of gets its v1 and v2 ids in the same shuffled pass, so the mailbox cannot tell
    // them apart. A known one already holds its v1 ids, so new v2 ids alone would stand out: it waits for enrollV2.
    if (old?.v2_listen || (!old && capable)) d.v2_listen = true;
    this.devices.set(d.device_id, d);
    // a re-paired device keeps what its old record knew about its clock (storage-sync-01)
    const keyId = `dev:${d.device_id}`;
    const prevKeys = old ? await this.keys.get(keyId) : null;
    await this.keys.put(keyId, await ratchet.newHubRecord(psk0, nowS(now), prevKeys));
    await this.saveDevices();
    // Listen on the new device's ids before telling it any, so that `proto` can go out in this pairing session.
    await this.resubscribe();
    // pair.approved never reached the device (its channel closed first): what was stored for it is undone. A new device
    // would stay in the list as one that can never connect; a re-paired one would hold its old keys while the Central
    // held the new ones, locked out until paired again, which a child's tablet shows at once (78, 2026-12-27). Only
    // while the record is still this pairing's: a revoke in between stays a revoke.
    const undo = async () => {
      if (this.devices.get(d.device_id) === d) {
        if (old) this.devices.set(old.device_id, old);
        else this.devices.delete(d.device_id);
        if (prevKeys) await this.keys.put(keyId, prevKeys);
        else await this.keys.delete(keyId);
        await this.saveDevices();
        await this.resubscribe();
      }
      return { ok: false, code: 'handshake' };
    };
    const approved = {
      t: 'pair.approved', device_id: d.device_id, hub_name: this.name, ...(await this.rvIdsFor(d)),
      caps: await this.caps(info.app_ver), scopes: Object.keys(d.scopes),
      profile: { id: who.id, kind: who.kind, name: who.name },
    };
    // Its session before pair.approved, as in approveLocal: a device speaks as soon as it hears it (a child's tablet
    // asks for its rules; the owner writes right after «Usar esta Central»), and the pairing handler would drop that
    // in silence. Adopted in the same turn as the send, so pair.approved is still the first word it hears after
    // hello.hub, and a close from here on reaches onSessionClose, never a session left «committed» (78, 2026-12-27).
    // A channel that closed in the awaits above was already handled by whoever opened it (the window, the invitation).
    if (channel.closed) return undo();
    onAdopt?.();
    const sess = this.adoptSession(d.device_id, channel, peer, 0, true);
    sess.appVer = typeof info.app_ver === 'string' ? info.app_ver : ''; // which words this frame knows (spec 001 FR-019)
    approved.caps = this.scoped(sess, approved.caps); // what this device may do, from its first session on
    channel.onMessage = (ch, m) => this.onSessionMessage(sess, ch, m);
    channel.onClose = (code) => this.onSessionClose(sess, code);
    try {
      await channel.send('ctl', approved);
    } catch (e) {
      if (e?.code !== 'closed') throw e;
      return undo();
    }
    // the security log says re-paired only once it happened: a re-pairing undone above logs nothing (78, 2026-12-27)
    if (old) await this.log('re-paired', { device: d.device_id });
    // Pairing itself stays v1 while the QRs are v1 (release R1, SECURITY.md §15.4); a new satellite moves to v2 on
    // its next reconnection.
    await this.offerV2(d, channel, info.app_ver).catch(() => {});
    return { ok: true, device: d };
  }

  /**
   * A local pairing's approval (spec local-profiles FR-004, FR-005, FR-007): a known key, a frame older than LOCAL_FROM
   * or a fourth local device are refused («ya vinculado» says nothing of whose key it is); otherwise the record is
   * local, with no profile, no caps until someone sits, `local.approved` instead of `pair.approved`, and a notice.
   */
  async approveLocal(w) {
    const deny = async (code) => {
      await w.channel.send('ctl', { t: 'pair.denied', code }).catch(() => {});
      await this.failWindow(code);
      return { ok: false, code };
    };
    const yes = await withTimeout(w.satOk, 30_000, 'timeout').catch(() => false);
    if (!yes) return deny('declined');
    const refused = await this.local.approve(w, deny);
    if (refused) return refused;
    const now = this.now();
    const info = w.info;
    const names = [...this.devices.values()].map((x) => x.name);
    const d = {
      device_id: info.device_id,
      pub: b64url(info.pub),
      name: uniqueName(`Este ordenador (${cleanName(info.name, 'navegador').slice(0, 20)})`, names),
      fp: info.words.join(' · '),
      fp_v: info.words_v,
      platform: info.platform,
      app: info.app,
      scopes: { 'compute.llm': true, 'compute.media': true },
      paired_near: false,
      paired_at: now,
      expires_at: now + RECORD_DAYS * 86_400_000,
      last_seen: now,
      profile_id: null,
      caps_reported: { installed: info.installed },
      tools_auto: false,
      local: true,
      min_version: 1,
    };
    if (appVerAtLeast(info.app_ver, PROTO_V2_FROM)) {
      d.v2_capable = true;
      d.v2_listen = true;
    }
    this.devices.set(d.device_id, d);
    await this.keys.put(`dev:${d.device_id}`, await ratchet.newHubRecord(w.conv.out.psk0, nowS(now), null));
    await this.saveDevices();
    await this.resubscribe();
    // its session before its approval: the frame asks for a ticket as soon as it hears local.approved
    w.done = true;
    const sess = this.adoptSession(d.device_id, w.channel, w.peer, 0, true);
    sess.appVer = typeof info.app_ver === 'string' ? info.app_ver : '';
    w.channel.onMessage = (ch, m) => this.onSessionMessage(sess, ch, m);
    w.channel.onClose = (code) => this.onSessionClose(sess, code);
    await w.channel.send('ctl', { t: 'local.approved', device_id: d.device_id, hub_name: this.name, ...(await this.rvIdsFor(d)) });
    await this.offerV2(d, w.channel, info.app_ver).catch(() => {});
    await this.seclog.record({ kind: 'local.linked', actor: { t: 'device', device: d.device_id, profile: null }, about: null, outcome: 'allowed' }).catch(() => {});
    this.closeWindow('paired');
    this.emit({ type: 'paired', device: d });
    await this.resubscribe();
    return { ok: true, device: d };
  }

  /**
   * A node's approval (spec 001 FR-023, contracts/node.md): stored under `nodes`, with no profile and no scopes, serving
   * the owner's profile; `node.approved` instead of `pair.approved`. The same mailbox ids, ratchet and protocol lock as
   * a device's, and the same rule: pairing again never takes it back to v1.
   */
  async approveNode(w) {
    const info = w.info;
    const now = this.now();
    const old = this.nodes.get(info.device_id);
    if (old) await this.nodes.forget(info.device_id); // paired again: what it serves and its pauses start over
    const link = {
      pub: b64url(info.pub), fp: info.words.join(' · '), fp_v: info.words_v, expires_at: now + RECORD_DAYS * 86_400_000,
      min_version: Math.max(1, old?.min_version ?? 1),
    };
    const capable = appVerAtLeast(info.app_ver, PROTO_V2_FROM);
    if (capable || old?.v2_capable) link.v2_capable = true;
    if (old?.offered_version) link.offered_version = old.offered_version;
    if (old?.v2_listen || (!old && capable)) link.v2_listen = true;
    const names = [...this.nodes.recs.values()].map((x) => x.name);
    const n = await this.nodes.add({ device_id: info.device_id, name: uniqueName(cleanName(info.name, 'Ordenador'), names), platform: info.platform, ownerProfile: this.ownerProfileId, link });
    const prevKeys = old ? await this.keys.get(this.keyOf(n.device_id)) : null;
    await this.keys.put(this.keyOf(n.device_id), await ratchet.newHubRecord(w.conv.out.psk0, nowS(now), prevKeys));
    await this.resubscribe();
    // its session before its approval: a node says node.state as soon as it is approved, and that must land here
    w.done = true;
    this.adoptNodeSession(n.device_id, w.channel, w.peer, 0);
    await w.channel.send('ctl', { t: 'node.approved', device_id: n.device_id, hub_name: this.name, ...(await this.rvIdsFor(n)) });
    await this.offerV2(n, w.channel, info.app_ver).catch(() => {});
    this.meta.failures = 0;
    await this.state.put('meta', this.meta);
    await this.seclog.record({ kind: 'node.added', actor: { t: 'owner' }, about: null, target: { t: 'node', node: n.device_id }, outcome: 'allowed' });
    this.closeWindow('paired');
    this.emit({ type: 'node-paired', node: this.nodes.view().find((x) => x.id === n.device_id) });
    await this.resubscribe();
    return { ok: true, node: n.device_id };
  }

  // ------------------------------------------------------------------ reconnection (§6.2-§6.5)

  async reconnectMsg1(route, id, rcorr, frame) {
    // The version is the namespace of the id the frame came in on (SECURITY.md §15.4): never a guess, never the
    // peer's word. The prologue binds both the id and the version, so a frame moved to the other namespace fails.
    const version = route.version ?? 1;
    const known = this.linkOf(route.device_id);
    if (known && version < (known.min_version ?? 1)) {
      // A v1 frame for a device already locked to v2 (only possible before the next resubscribe): dropped unread and
      // silently, like any frame that does not authenticate; nothing unauthenticated reaches the audit log.
      return;
    }
    const hs = await reconnectResponder({ rvId: id, hubStatic: this.me.static, suite: this.suite, version });
    let p;
    try {
      p = decodeReconnectMsg1(await hs.readMessage(frame, { padTo: RV_FRAME }));
    } catch {
      return; // junk from the mailbox, or a violation: silent
    }
    const rs = hs.remoteStatic();
    const devId = await deviceIdOf(rs);
    if (devId !== route.device_id) return; // another device's static on this id
    const d = this.linkOf(devId);
    if (!d) return;
    const node = this.isNode(devId);
    const now = this.now();
    const key = this.keyOf(devId);
    let rec = await this.keys.get(key);
    if (!rec) return;
    const dedupeHit = await this.replay.checkAndAdd(hs, nowS(now));
    const digest = toHex(await sha256(hs.authenticatedFirstMessage())); // the same bytes the replay cache hashes
    const cls = await ratchet.classifyMsg1(rec, { gen: p.gen, ts: p.ts, pc: p.pc, ePub: hs.remoteEphemeral() }, { now: nowS(now), dedupeHit, digest });
    if (cls.action === 'drop') return;
    // Who this msg1 speaks for, in the security log.
    const actor = node ? { t: 'node', node: devId } : { t: 'device', device: devId, profile: this.devices.get(devId)?.profile_id ?? null };
    const about = node ? null : actor.profile;
    if (cls.action === 'doubt') {
      // What would be clone evidence, at or below a ts this device was once told is ahead (storage-sync-01): a msg1 the
      // mailbox withheld while its clock was off, or a copy that pushed that ts up on purpose. No msg2, no suspension,
      // and never silent: the owner decides (SECURITY.md §6 item 11).
      await this.seclog.record({ kind: cls.far ? 'device.old-message-far' : 'device.old-message', actor, about, code: `e${cls.evidence}`, outcome: 'seen' });
      return;
    }
    if (cls.action === 'suspend') {
      // A copy of a node's keys: a node is not suspended, it is taken out; adding it again is one QR away. The attack
      // fact comes first, so Seguridad keeps it (and its notice) after a reload; the removal is its own line.
      // `why: 'clock-far'`: after this device was once told its clock was over a day ahead (storage-sync-01); the line
      // keeps it as its code.
      if (node) {
        await this.seclog.record({ kind: 'node.clone', actor: { t: 'node', node: devId }, about: null, target: { t: 'node', node: devId }, ...(cls.why ? { code: cls.why } : {}), outcome: 'denied' });
        await this.removeNode(devId, { by: 'evidence' });
      } else await this.suspend(devId, { by: 'evidence', evidence: cls.evidence, why: cls.why });
      return;
    }
    if (cls.action === 'notice') {
      // Another copy of THIS Central answered that satellite: evidence about the Central, whoever reveals it.
      if (node) await this.seclog.record({ kind: 'central.copy', actor: { t: 'node', node: devId }, about: null, outcome: 'seen' });
      else await this.log('hub-fork', { device: devId, note: `Otra copia de esta central, o una copia antigua restaurada, ha atendido a "${d.name}".` });
      this.emit({ type: 'notice', code: 'hub-fork', device: d.name });
      return;
    }
    hs.addPsk(cls.psk);
    if (cls.action === 'clock') {
      // Remembered before answering: the mailbox can deliver this msg1 again once our clock reaches its ts, after the
      // device has fixed its clock and ratcheted, and it must not read as a copy then (storage-sync-01).
      const cur = await this.keys.get(key);
      const next = cur && ratchet.onClock(cur, p.ts, nowS(now), digest);
      if (next && next !== cur) await this.keys.put(key, next);
      // A clock off by minutes or hours is that person trying to use their own device (red team H3): not stored. More
      // than a day ahead is the first step of the copy above, so it leaves a line, by day.
      if (p.ts - nowS(now) > ratchet.CLOCK_FAR) await this.seclog.record({ kind: 'device.clock-off', actor, about, code: 'far-ahead', outcome: 'denied' });
      this.rv.reply(rcorr, await hs.writeMessage(enc({ err: { code: 'clock', hub_time: nowS(now) } }), { padTo: RV_FRAME }));
      return;
    }
    if (d.suspended) {
      this.rv.reply(rcorr, await hs.writeMessage(enc({ err: { code: 'suspended' } }), { padTo: RV_FRAME }));
      return;
    }
    const peer = await this.rtc.createPeer({ iceServers: p.path === 'stun' ? STUN : [], lanOnly: p.path === 'lan' });
    const offer = await peer.offer();
    this.rv.reply(rcorr, await hs.writeMessage(enc({ offer }), { padTo: RV_FRAME }));
    const session = hs.session;
    const conv = { rcorr };
    conv.next = async (f3) => {
      this.convs.delete(rcorr);
      try {
        const { answer } = dec(await openFrame(session.recv, f3));
        checkCompact(answer, { lanOnly: p.path === 'lan' });
        await peer.complete(answer);
        this.rv.reply(rcorr, await sealFrame(session.send, enc({})));
        const out = await reconnectOutputs(session);
        await peer.opened();
        await this.sessionUp({ devId, session, peer, out, gen: cls.gen, version, appVer: p.app_ver });
      } catch (e) {
        peer.close();
        if (!node) await this.log('session-failed', { device: devId, code: e?.code ?? 'error' });
      }
    };
    this.convs.set(rcorr, conv);
    setTimeout(() => this.convs.get(rcorr) === conv && (this.convs.delete(rcorr), peer.close()), 30_000);
  }

  async sessionUp({ devId, session, peer, out, gen, version = 1, appVer = '' }) {
    let gotHello;
    const hello = new Promise((r) => (gotHello = r));
    let sess = null;
    const early = [];
    // a node's session hears and says only a node's words, and is handled apart (spec 001 C)
    const node = this.isNode(devId);
    const onMessage = node ? (s, ch, m) => this.onNodeMessage(s, ch, m) : (s, ch, m) => this.onSessionMessage(s, ch, m);
    const channel = await SecureChannel.create({
      session, dcs: peer.channels, role: 'H', peerRole: node ? 'node' : this.devices.get(devId)?.local ? 'local' : 'device',
      onMessage: (ch, m) => {
        if (!sess) return m.t === 'hello' ? gotHello(m) : early.push([ch, m]);
        onMessage(sess, ch, m);
      },
      onClose: (code) => (sess ? (node ? this.onNodeClose(sess, code) : this.onSessionClose(sess, code)) : gotHello(null)),
    });
    const certs = await peer.certs();
    await channel.send('ctl', { t: 'hello.hub', bind: b64url(await computeBindDigests(out.kBind, out.hh, certs.own, certs.remote)), ...this.verFor(appVer) });
    const m = await withTimeout(hello, 15_000, 'handshake');
    if (!m || !(await verifyBindDigests(out.kBind, out.hh, certs.own, certs.remote, b64urlDecode(m.bind, 32)))) {
      if (m && node) await this.seclog.record({ kind: 'session.intermediary', actor: { t: 'node', node: devId }, about: null, what: 'session', outcome: 'denied' });
      else if (m) await this.log('bind-mismatch', { device: devId, note: 'posible intermediario' });
      channel.shut('bind');
      return;
    }
    // Key confirmation passed: the session is committed (§6.3). Resolve the ratchet, supersede the old one.
    const key = this.keyOf(devId);
    let rec = ratchet.onConfirmed(await this.keys.get(key), gen, nowS(this.now()));
    await this.keys.put(key, rec);
    if (node) return this.nodeSessionUp({ devId, channel, peer, gen, version, appVer, out, key, rec, early, adopt: (s) => (sess = s) });
    const d = this.devices.get(devId);
    if (!d || d.suspended) return channel.shut('suspended');
    // a local device's frame always knows the seat words (it paired through them); anything older is a protocol fault
    if (d.local && !appVerAtLeast(appVer, LOCAL_FROM)) return channel.shut('protocol');
    sess = this.adoptSession(devId, channel, peer, gen, false);
    sess.appVer = appVer; // which words this frame knows (spec 001 FR-019)
    d.app_ver = typeof appVer === 'string' ? appVer.slice(0, 32) : ''; // saved below; the latest, so a pin moved back counts
    await this.refreshWords(d, appVer);
    this.seen(d); // by day: the time of a connection is that person's use
    // A device in use never runs out (owner's decision, 2026-11-29; SECURITY.md §13): each session moves its end to
    // RECORD_DAYS from now, so only a device that has not connected for that long has to scan the code again.
    d.expires_at = Math.max(d.expires_at, this.now() + RECORD_DAYS * 86_400_000);
    d.caps_reported = { ...d.caps_reported, installed: m.installed };
    // Downgrade lock (SECURITY.md §15.4): after the first v2 session this device is v2 only, here and on the phone.
    const locked = version > (d.min_version ?? 1);
    if (locked) d.min_version = version;
    await this.saveDevices();
    if (locked) {
      await this.log('proto-lock', { device: devId, min_version: version });
      await this.resubscribe();
    }
    for (const [ch, x] of early) endsWithSession(this.onSessionMessage(sess, ch, x));
    const started = await ratchet.beginRatchet(rec, out.x);
    out.x.fill(0);
    await this.keys.put(key, started.rec);
    await channel.send('ctl', { t: 'ratchet.commit', gen: started.commit.gen });
    if ((d.min_version ?? 1) < 2) await channel.send('ctl', { t: 'rv.ids', ...(await this.rvIdsFor(d)) });
    await this.offerV2(d, channel, appVer);
    // a local device hears the Central's caps only once someone sits (spec local-profiles FR-020)
    if (!d.local) await channel.send('ctl', { t: 'caps', caps: this.scoped(sess, await this.caps(appVer)) });
    // an ask by phone opened in the last minute reaches this person's device as soon as it connects (FR-132)
    if (!d.local) await this.local.deviceUp(sess);
    // and what the owner's phone missed of the invitations it made (contracts/invite.md)
    if (!d.local) await this.invites.deviceUp(sess);
    if (!d.local) await this.people.deviceUp(sess);
    await this.offerAgain(sess);
    await this.log('session', { device: devId, gen });
  }

  adoptSession(devId, channel, peer, gen, fromPairing) {
    const old = this.sessions.get(devId);
    const sess = { device_id: devId, channel, peer, gen, state: 'committed', jobs: new Map(), lastPong: this.now(), n: 0, superseded: false };
    if (old && old.state === 'committed') {
      // Normal supersede (§6.5): tell the old one, abort its turns, close after the grace period.
      old.state = 'superseded';
      old.supersededAt = this.now();
      this.people.sessionClosed(old); // the new one asks for what is here
      this.local.orphan(old); // a seat waits for the channel to bring it to the new session (FR-026)
      old.channel.send('ctl', { t: 'superseded' }).catch(() => {});
      for (const j of old.jobs.values()) j.cancel(Object.assign(new Error('superseded'), { code: 'hub-gone' }));
      setTimeout(() => old.channel.shut('superseded'), SUPERSEDE_GRACE_MS);
      this.log('superseded', { device: devId });
    }
    this.sessions.set(devId, sess);
    peer.onclose = () => sess.channel.shut('transport');
    this.emit({ type: 'session', device_id: devId, state: 'committed', fromPairing });
    this.emit({ type: 'devices', devices: this.list() });
    return sess;
  }

  onSessionClose(sess, code) {
    for (const j of sess.jobs.values()) j.cancel(Object.assign(new Error('session closed'), { code: 'hub-gone' }));
    sess.jobs.clear();
    this.people.sessionClosed(sess); // what comes for it now waits, and wakes the phone
    this.local.orphan(sess);
    sess.peer.close();
    if (this.sessions.get(sess.device_id) === sess) {
      this.sessions.delete(sess.device_id);
      this.emit({ type: 'session', device_id: sess.device_id, state: 'closed', code });
      this.emit({ type: 'devices', devices: this.list() });
    }
    if (code === 'protocol' || code === 'aead') this.log('session-violation', { device: sess.device_id, code });
  }

  // ------------------------------------------------------------------ nodes' sessions (spec 001 C, contracts/node.md)

  /** The rest of sessionUp() for a node: key confirmation passed. Its end moves, it may lock to v2; no caps. */
  async nodeSessionUp({ devId, channel, peer, gen, version, appVer, out, key, rec, early, adopt }) {
    const n = this.nodes.get(devId);
    if (!n) return channel.shut('revoked');
    const sess = adopt(this.adoptNodeSession(devId, channel, peer, gen));
    n.expires_at = Math.max(n.expires_at ?? 0, this.now() + RECORD_DAYS * 86_400_000);
    await this.refreshWords(n, appVer);
    const locked = version > (n.min_version ?? 1);
    if (locked) n.min_version = version;
    await this.nodes.save();
    if (locked) await this.resubscribe();
    for (const [ch, x] of early) endsWithSession(this.onNodeMessage(sess, ch, x));
    const started = await ratchet.beginRatchet(rec, out.x);
    out.x.fill(0);
    await this.keys.put(key, started.rec);
    await channel.send('ctl', { t: 'ratchet.commit', gen: started.commit.gen });
    if ((n.min_version ?? 1) < 2) await channel.send('ctl', { t: 'rv.ids', ...(await this.rvIdsFor(n)) });
    await this.offerV2(n, channel, appVer);
  }

  adoptNodeSession(id, channel, peer, gen) {
    const old = this.nodeSessions.get(id);
    const sess = { device_id: id, node: true, channel, peer, gen, state: 'committed', lastPong: this.now(), n: 0 };
    if (old && old.state === 'committed') {
      old.state = 'superseded';
      old.channel.send('ctl', { t: 'superseded' }).catch(() => {});
      setTimeout(() => old.channel.shut('superseded'), SUPERSEDE_GRACE_MS);
    }
    this.nodeSessions.set(id, sess);
    channel.onMessage = (ch, m) => this.onNodeMessage(sess, ch, m);
    channel.onClose = (code) => this.onNodeClose(sess, code);
    peer.onclose = () => sess.channel.shut('transport');
    // what the registry sends goes on this session; a word a node may not hear throws before it leaves
    this.nodes.attach(id, (ch, m) => {
      try {
        return sess.state === 'committed' ? sess.channel.send(ch, m) : Promise.reject(new LinkError('closed', 'superseded'));
      } catch (e) {
        return Promise.reject(e);
      }
    });
    return sess;
  }

  async onNodeMessage(sess, ch, m) {
    const current = this.nodeSessions.get(sess.device_id) === sess && sess.state === 'committed';
    if (ch === 'ctl') {
      switch (m.t) {
        case 'pong':
          sess.lastPong = this.now();
          return;
        case 'ping':
          return sess.channel.send('ctl', { t: 'pong', n: m.n }).catch(() => {});
        case 'ratchet.ack': {
          const key = this.keyOf(sess.device_id);
          await this.keys.put(key, ratchet.onAck(await this.keys.get(key), m.gen, nowS(this.now())));
          return;
        }
        case 'superseded.ack':
          return;
        case 'node.state':
          return current && this.nodes.onState(sess.device_id, m);
        case 'bye':
          // «Dejar de ayudar» on the node: it forgot this Central; so does the Central
          if (m.code === 'left' && current) await this.removeNode(sess.device_id, { by: 'node' });
          return sess.channel.shut('bye');
        default:
          return sess.channel.shut('protocol');
      }
    }
    if (ch === 'rpc' && current) return this.nodes.onWork(sess.device_id, m);
  }

  onNodeClose(sess, code) {
    sess.peer.close();
    if (this.nodeSessions.get(sess.device_id) === sess) {
      this.nodeSessions.delete(sess.device_id);
      this.nodes.detach(sess.device_id);
    }
    if ((code === 'protocol' || code === 'aead') && this.nodes.has(sess.device_id)) {
      this.seclog.record({ kind: 'session.violation', actor: { t: 'node', node: sess.device_id }, about: null, what: 'session', code, outcome: 'denied' }).catch(() => {});
    }
  }

  /**
   * «Quitar» a node at the Central (with the owner's passkey, FR-027), its own «Dejar de ayudar» (by 'node'), or a copy
   * of its keys (by 'evidence'): its keys are revoked as a device's are, and what it was running goes back to the
   * Central or the device (proto/nodes.js «gone»).
   */
  async removeNode(id, { uv = false, by = 'owner' } = {}) {
    if (!this.nodes.has(id)) return;
    if (by === 'owner' && !uv) throw new LinkError('uv-required', 'Confirma con tu passkey');
    const s = this.nodeSessions.get(id);
    if (s && by !== 'node') {
      await s.channel.send('ctl', { t: 'dev.revoked' }).catch(() => {});
      setTimeout(() => s.channel.shut('revoked'), 300);
    }
    this.nodeSessions.delete(id);
    await this.nodes.forget(id);
    await this.keys.delete(`node:${id}`);
    await this.resubscribe();
    const actor = by === 'node' ? { t: 'node', node: id } : by === 'evidence' ? { t: 'unknown' } : { t: 'owner' };
    await this.seclog.record({ kind: 'node.removed', actor, about: null, target: { t: 'node', node: id }, outcome: 'allowed' });
    if (by === 'evidence') this.emit({ type: 'notice', code: 'node-copy', text: 'Posible copia de un ordenador que ayudaba: lo hemos quitado. Añádelo otra vez si es tuyo.' });
  }

  /** «Pausar 1 h» on a node: no passkey, it only takes away. */
  async pauseNode(id, minutes = 60) {
    await this.nodes.pause(id, minutes);
    await this.seclog.record({ kind: 'node.paused', actor: { t: 'owner' }, about: null, target: { t: 'node', node: id }, outcome: 'allowed' });
  }

  /** «Reanudar»: the owner's passkey when there is one. */
  async resumeNode(id, { uv = false } = {}) {
    await this.nodes.resume(id, { uv, hasPasskey: !!this.owner });
    await this.seclog.record({ kind: 'node.resumed', actor: { t: 'owner' }, about: null, target: { t: 'node', node: id }, outcome: 'allowed' });
  }

  /**
   * «Para quién trabaja»: add a profile (an adult's only with that adult's passkey at the Central, `uvOf`; never a
   * child's) or take one away (`on: false`, no passkey).
   */
  async setNodeServes(id, profileId, on, { uvOf = null } = {}) {
    const prof = this.profiles.get(profileId);
    if (!prof) throw new LinkError('not-found', 'Ese perfil ya no existe.');
    if (on) await this.nodes.serve(id, profileId, { kind: prof.kind, uvOf });
    else await this.nodes.unserve(id, profileId);
    await this.seclog.record({ kind: 'node.serves', actor: { t: 'owner' }, about: profileId, target: { t: 'node', node: id }, outcome: 'allowed' });
  }

  pingAll() {
    const now = this.now();
    for (const s of this.nodeSessions.values()) {
      if (s.state !== 'committed') continue;
      if (now - s.lastPong > PING_MS * PING_MISSES) {
        s.channel.shut('away');
        continue;
      }
      s.channel.send('ctl', { t: 'ping', n: ++s.n }).catch(() => {});
    }
    for (const s of this.sessions.values()) {
      if (s.state !== 'committed') continue;
      if (now - s.lastPong > PING_MS * PING_MISSES) {
        // Three misses: away; that device's turns are aborted (§8.2).
        s.channel.shut('away');
        continue;
      }
      s.channel.send('ctl', { t: 'ping', n: ++s.n }).catch(() => {});
    }
  }

  async onSessionMessage(sess, ch, m) {
    if (ch === 'ctl') {
      switch (m.t) {
        case 'pong':
          sess.lastPong = this.now();
          return;
        case 'ping':
          return sess.channel.send('ctl', { t: 'pong', n: m.n }).catch(() => {});
        case 'ratchet.ack': {
          const key = `dev:${sess.device_id}`;
          await this.keys.put(key, ratchet.onAck(await this.keys.get(key), m.gen, nowS(this.now())));
          return;
        }
        case 'superseded.ack':
          sess.supersedeAcked = true;
          return;
        case 'profile.answer':
          return this.onOfferAnswer(sess, m);
        // spec local-profiles: only a local device's channel lets these through (ROLE_WORDS.local)
        case 'who.here':
          return this.local.here(sess);
        case 'who.leave':
          return this.local.leave(sess);
        // spec local-profiles FR-133: a person's own device answers an ask by phone (ROLE_WORDS.device only)
        case 'seat.answer':
          return this.local.answer(sess, m);
        case 'bye':
          return sess.channel.shut('bye');
        default:
          return sess.channel.shut('protocol');
      }
    }
    if (ch === 'rpc') {
      if (m.t === 'llm.start') return this.llmStart(sess, m);
      if (m.t === 'llm.abort') return sess.jobs.get(m.job)?.cancel(Object.assign(new Error('aborted'), { code: 'aborted' }));
      if (m.t === 'policy.get') return this.policyGet(sess, m);
      if (m.t === 'kids.usage') return this.kidsUsage(sess, m);
      if (m.t === 'task.run') return this.taskRun(sess, m);
      if (m.t === 'task.in') return this.taskIn(sess, m);
      if (m.t === 'task.cancel') return sess.jobs.get(m.tid)?.cancel(Object.assign(new Error('aborted'), { code: 'aborted' }));
      if (m.t === 'who.ticket') return sess.channel.send('rpc', { t: 'who.ticketed', cid: m.cid, ...this.local.issue(sess) }).catch(() => {});
      // spec 001 FR-055: device words only (a local seat's channel refuses them), and never a cut
      if (m.t === 'auth.ask' || m.t === 'node.introduce') return this.intro.onRpc(sess, m);
      if (m.t.startsWith('invite.') || m.t.startsWith('house.') || m.t === 'home.link') return this.invites.onRpc(sess, m);
      if (m.t.startsWith('people.')) return this.people.onRpc(sess, m);
    }
  }

  // ------------------------------------------------------------------ RPC enforcement (§9.1, §9.4, §10.3)

  /** caps with what this session's device may also do: introduce a computer, invite people (owner's devices only), its messages here. */
  scoped(sess, caps) {
    return this.people.withScope(sess, this.invites.withScope(sess, this.intro.withScope(sess, caps)));
  }

  /** `peerVer`: the device's authenticated app_ver, which picks the list of the Central's words it gets (hub.fp). */
  async caps(peerVer = '') {
    const llm = this.compute ? await this.compute.caps().catch(() => []) : [];
    const media = this.compute?.mediaCaps ? await this.compute.mediaCaps().catch(() => []) : [];
    return {
      v: 1, hub: { name: this.name, fp: (await fingerprintWords(this.me.static.publicKey, wordsVersion(this.appVer, peerVer))).join(' · ') }, gpu: llm.some((x) => x.gpu === 'cpu') ? 'cpu' : 'webgpu',
      llm: llm.map(({ key, ctx, remoteCtx, maxOut, loaded }) => ({ key, ctx, remoteCtx, maxOut, loaded })),
      media: media.filter((x) => x.task === 'text-to-image' || this.mediaTasks.includes(x.task)).map(({ task, fits }) => ({ task, fits: !!fits })),
      scopes: ['compute.llm', ...(media.length ? ['compute.media'] : [])],
    };
  }

  // ------------------------------------------------------------------ pictures made by the Central (§10.4 subset, §27.2 step 6)

  /**
   * `task.run` text-to-image. Children: the policy's `dibujar`, the schedule and the word filter on the child's words,
   * all here; the prompt is the Central's (the kids style around the child's words), never the device's. The PNG goes back in parts
   * with its sha256. Every device holds `compute.media` since 2026-12-07 (owner: the suite on a phone asks the Central
   * instead of downloading a model the phone cannot hold); adults' words go as they are, under the limits (spec 001).
   */
  async taskRun(sess, m) {
    const err = (code, message, extra = {}) => sess.channel.send('rpc', { t: 'task.err', cid: m.cid, code, message, ...extra }).catch(() => {});
    // A task that starts from a photo (the kids suite: a story picture, the background taken out, the photo in 3D)
    // comes with the photo's description; a story picture with a style, a 3D video perhaps with a move; nothing else
    // with them. Its parts follow the request at once: they are expected before anything else here, and thrown away
    // if the request is refused.
    const fromPhoto = PHOTO_TASKS.includes(m.task);
    const shapeOk = fromPhoto === !!m.input && (m.task === 'image-to-image') === !!m.style && (!m.move || m.task === 'image-to-video') && (!m.quick || m.task === 'text-to-image');
    if (!shapeOk) return sess.channel.shut('protocol');
    const upload = fromPhoto ? this.receivePhoto(sess, m) : null;
    const refuse = (code, message, extra) => (upload?.drop(), err(code, message, extra));
    const d = this.devices.get(sess.device_id);
    if (sess.state !== 'committed') return refuse('hub-gone', 'Sesión sustituida');
    if (!d || d.suspended) return refuse('suspended', 'Este aparato está suspendido en la Central.');
    // nobody sits at the shared computer yet: refused before the limits, so it spends no bucket (spec local-profiles FR-020)
    if (d.local && !this.profileOf(sess)) return refuse('scope', '¿Quién eres?');
    const who = this.whoOf(d, sess);
    const asked = this.gateway.request(who); // a pause, then the per-minute bucket (spec 001)
    if (!asked.ok) return refuse(...this.limitErr(sess, 'media', asked));
    const prof = this.profiles.get(this.profileOf(sess));
    if (!prof) return refuse('scope', 'Este aparato no tiene perfil en la Central.');
    if (!d.scopes['compute.media']) return refuse('scope', 'Este aparato no puede pedir dibujos a la Central.');
    const look = m.task === 'image-to-image' ? kidsPhotoPrompt(m.style) : null;
    const drawing = m.task === 'text-to-image' || m.task === 'image-to-image';
    let prompt = look ? look.prompt : drawing ? m.prompt.replace(/\s+/g, ' ').trim() : '';
    if (prof.kind === 'child') {
      // a photo's request has no words of the child: the style's own are filtered, as the pictures list would
      const r = KIDS_APPS.has(d.app)
        ? await this.kids.checkTask({ profile: prof, policy: this.policyOf(prof.profile_id), deviceId: d.device_id, task: m.task, prompt: fromPhoto ? '' : prompt })
        : this.kids.refuse('policy');
      if (!r.ok) return refuse(r.code, r.message, r.resume ? { resume: r.resume } : {});
      if (m.task === 'text-to-image') prompt = kidsImagePrompt(prompt);
    }
    if (drawing && !prompt) return refuse('policy', '¿Qué dibujo?');
    const media = this.compute?.mediaCaps ? await this.compute.mediaCaps().catch(() => []) : [];
    const maker = { 'text-to-image': 'image', 'image-to-image': 'image', cutout: 'cutout', 'image-to-video': 'video' }[m.task];
    // only what this Central announces (caps.media): a task it does not say is refused even when the frame can do it
    const announced = m.task === 'text-to-image' || this.mediaTasks.includes(m.task);
    if (!announced || !this.compute?.[maker] || !media.some((x) => x.task === m.task && x.fits)) return refuse('unavailable', UNAVAILABLE[m.task]);
    // the schedule for the others, the load rule, the budgets and the queue (spec 001 FR-018–FR-021)
    const admitted = this.gateway.admit(who, { kind: 'media', task: m.task, quick: !!m.quick, bytesIn: m.input?.size ?? 0 });
    if (!admitted.ok) return refuse(...this.limitErr(sess, 'media', admitted));
    let photo = null;
    if (upload) {
      photo = await upload.promise.catch((e) => e);
      if (photo instanceof Error) return err(photo.code ?? 'internal', photo.message);
    }
    const tid = randomId(16);
    await sess.channel.send('rpc', { t: 'task.ack', cid: m.cid, tid });
    this.seen(d);
    this.local.touch(sess);
    const used = { outTokens: 0, engineMs: 0, bytesOut: 0 };
    const onProgress = (p) => Number.isSafeInteger(p?.step) && Number.isSafeInteger(p?.steps) && p.steps > 0 && sess.channel.send('rpc', { t: 'task.progress', tid, step: Math.min(p.step, p.steps), steps: Math.min(p.steps, 1000) }).catch(() => {});
    // a node that makes this picture, serves this profile and is free (never a child's, never a video: spec 001)
    const toNode = this.nodes.route({ kind: 'media', task: m.task, profile: prof.profile_id, profileKind: prof.kind, priority: 2, centralLoaded: true, centralQueue: this.centralQueue() });
    const central = () => this.scheduler.submit({
      device: sess.device_id,
      profile: prof.profile_id,
      who,
      priority: 2,
      run: (signal) => this.timed(used, () =>
        maker === 'image'
          ? this.compute.image({
            prompt, ...(m.seed != null ? { seed: m.seed } : {}), ...(m.quick ? { quick: true } : {}),
            ...(photo ? { image: photo, strength: look.strength } : {}), signal, onProgress,
          })
          : maker === 'cutout'
            ? this.compute.cutout({ image: photo, signal, onProgress })
            : this.compute.video({ image: photo, move: m.move ?? 'dolly-in', signal, onProgress })),
    });
    // on a node: the PNG it makes is checked and encoded again here before it goes on (proto/nodes.js)
    const handle = toNode
      ? this.viaNode('media', (signal) => this.nodes.runPicture(toNode, {
        task: m.task, prompt, ...(m.seed != null ? { seed: m.seed } : {}), ...(m.quick ? { quick: true } : {}),
        ...(photo ? { photo, ...(look ? { strength: look.strength } : {}) } : {}),
      }, { signal, onProgress }), central)
      : central();
    sess.jobs.set(tid, handle);
    this.emit({ type: 'remote-task', device: d.name, state: 'start' });
    try {
      const res = await handle.promise;
      // what comes back: a PNG for pictures and cut-out photos, a video for the 3D photo (compute-client gives
      // {bytes, mime, width, height}; a picture maker of before gives {png})
      const bytes = res?.bytes instanceof Uint8Array ? res.bytes : res?.png instanceof Uint8Array ? res.png : null;
      const mime = res?.bytes instanceof Uint8Array ? res.mime : 'image/png';
      const okKind = maker === 'video' ? mime === 'video/mp4' || mime === 'video/webm' : mime === 'image/png';
      const limit = maker === 'video' ? MAX_RESULT : MAX_PICTURE;
      if (!bytes || !okKind || bytes.length > limit || !(res.width >= 1 && res.width <= 2048 && res.height >= 1 && res.height <= 2048)) throw Object.assign(new Error('bad result'), { code: 'internal' });
      for (let off = 0, seq = 0; off < bytes.length; off += PART_BYTES, seq++) await sess.channel.send('rpc', { t: 'task.part', tid, seq, data: b64url(bytes.subarray(off, off + PART_BYTES)) });
      used.bytesOut = bytes.length;
      await sess.channel.send('rpc', { t: 'task.end', tid, mime, size: bytes.length, sha256: b64url(await sha256(bytes)), width: res.width, height: res.height });
      if (prof.kind === 'child') await this.log('kids-picture', { device: d.device_id, profile: prof.profile_id });
    } catch (e) {
      const code = e instanceof BusyError || e?.code === 'busy' ? 'busy' : e?.code === 'aborted' || e?.name === 'AbortError' ? 'aborted' : e?.code === 'hub-gone' ? 'hub-gone' : e?.code === 'unavailable' ? 'unavailable' : 'internal';
      const msg = { busy: 'Tu Central está ocupada.', aborted: 'Parado.', 'hub-gone': 'Se perdió la conexión con tu Central', unavailable: UNAVAILABLE[m.task], internal: 'Error en tu Central.' }[code];
      await sess.channel.send('rpc', { t: 'task.err', tid, code, message: msg }).catch(() => {});
    } finally {
      sess.jobs.delete(tid);
      this.gateway.charge(who, used);
      this.emit({ type: 'remote-task', device: d.name, state: 'end' });
    }
  }

  /**
   * The photo of an 'image-to-image' task, registered before the request's first await: the device sends its
   * `task.in` parts right behind the request. Returns {promise, drop}. The promise resolves {mime, bytes, width, height}
   * once the parts, in order and within 30 s, add up to the declared size and the sha256, kind and sides (read from the
   * header, photo.js) are the declared ones; it rejects with {code, message}. `drop()` (the request was refused) lets the
   * parts still on their way in be read and thrown away, so the session is not cut for them. One photo at a time per
   * session: a second one is dropped and refused busy.
   */
  receivePhoto(sess, m) {
    const fail = (message, code = 'internal') => Object.assign(new Error(message), { code });
    sess.uploads ??= new Map();
    const busy = [...sess.uploads.values()].some((u) => !u.dropped);
    const up = { meta: m.input, parts: [], size: 0, dropped: false };
    let settle;
    const promise = new Promise((resolve, reject) => (settle = (v, e) => (e ? reject(e) : resolve(v))));
    promise.catch(() => {});
    const end = (v, e) => {
      clearTimeout(up.timer);
      sess.uploads.delete(m.cid);
      settle(v, e);
    };
    up.timer = setTimeout(() => end(null, fail('La foto no ha llegado a tiempo.')), 30_000);
    up.add = async (seq, part) => {
      if (seq !== up.parts.length + (up.dropped ? up.skipped : 0) || up.size + part.length > up.meta.size) return end(null, fail('La foto no ha llegado bien.'));
      up.size += part.length;
      if (up.dropped) {
        up.skipped += 1;
        if (up.size === up.meta.size) end(null, fail('dropped'));
        return;
      }
      up.parts.push(part);
      if (up.size < up.meta.size) return;
      const bytes = new Uint8Array(up.size);
      let off = 0;
      for (const x of up.parts) (bytes.set(x, off), (off += x.length));
      up.parts = [];
      const shape = photoShape(bytes);
      if (b64url(await sha256(bytes)) !== up.meta.sha256 || !shape || shape.mime !== up.meta.mime || shape.width !== up.meta.width || shape.height !== up.meta.height) {
        return end(null, fail('La foto no ha llegado bien.'));
      }
      return end({ mime: shape.mime, bytes, width: shape.width, height: shape.height });
    };
    const drop = () => {
      if (up.dropped || !sess.uploads.has(m.cid)) return;
      up.dropped = true;
      up.skipped = up.parts.length;
      up.parts = [];
      if (up.size === up.meta.size) end(null, fail('dropped'));
    };
    sess.uploads.set(m.cid, up);
    if (busy) {
      drop();
      settle(null, fail('Tu Central ya está recibiendo una foto de este aparato.', 'busy'));
    }
    return { promise, drop };
  }

  taskIn(sess, m) {
    const up = sess.uploads?.get(m.cid);
    if (!up) return sess.channel.shut('protocol');
    return up.add(m.seq, b64urlDecode(m.data));
  }

  async llmStart(sess, m) {
    const err = (code, message, extra = {}) => sess.channel.send('rpc', { t: 'llm.err', cid: m.cid, code, message, ...extra }).catch(() => {});
    const d = this.devices.get(sess.device_id);
    // 1. suspension (and evidence 1: a superseded session that starts new work, §6.5)
    if (sess.state === 'superseded') {
      if (sess.supersedeAcked || this.now() - sess.supersededAt > SUPERSEDE_GRACE_MS) await this.suspend(sess.device_id, { by: 'evidence', evidence: 1 });
      return err('hub-gone', 'Sesión sustituida');
    }
    if (!d || d.suspended) return err('suspended', 'Este aparato está suspendido en la Central.');
    // nobody sits at the shared computer yet: refused before the limits (spec local-profiles FR-020)
    if (d.local && !this.profileOf(sess)) return err('scope', '¿Quién eres?');
    // limits (spec 001): every request counts for the rate; in «Solo avisar» nothing is refused
    const who = this.whoOf(d, sess);
    const asked = this.gateway.request(who); // a pause, then the per-minute bucket
    if (!asked.ok) return err(...this.limitErr(sess, 'text', asked));
    // 2. profile and parental policy (§9.1, §27.2): the Central's own copy, its own clock, never the client's word.
    const prof = this.profiles.get(this.profileOf(sess));
    if (!prof) return err('scope', 'Este aparato no tiene perfil en la Central.');
    let kids = null;
    if (prof.kind === 'child') {
      const r = KIDS_APPS.has(d.app)
        ? await this.kids.checkLlm({ profile: prof, policy: this.policyOf(prof.profile_id), deviceId: d.device_id, req: m })
        : this.kids.refuse('policy');
      if (!r.ok) return err(r.code, r.message, r.resume ? { resume: r.resume } : {});
      kids = r;
    }
    // 3. scope
    if (!d.scopes['compute.llm']) return err('scope', 'Este aparato no puede usar los modelos de la Central.');
    // 4. schema: already closed by the channel. 5. what it names must exist and be offered.
    const caps = this.compute ? await this.compute.caps().catch(() => []) : [];
    const model = caps.find((x) => x.key === m.model && x.loaded && x.shared !== false);
    // a node that lends this model, serves this profile and is free (never for a child: spec 001 FR-022)
    const want = { kind: 'text', model: m.model, profile: prof.profile_id, profileKind: prof.kind, priority: 1, centralLoaded: !!model };
    const toNode = this.nodes.route({ ...want, centralQueue: this.centralQueue() });
    const lent = toNode ? this.nodes.model(toNode, m.model) : null;
    if (!model && !lent) return err('model-missing', 'Este modelo no está cargado en tu Central.');
    const system = kids ? kids.system : m.system;
    const history = kids ? kids.history : m.history;
    let size = 0;
    for (const x of history) size += x.content.length;
    if (size + system.length > 512 * 1024) return err('too-long', 'La conversación es demasiado larga para tu Central.');
    const maxTokens = Math.min(kids ? kids.maxTokens : m.maxTokens, (model ?? lent).maxOut);
    // the schedule for the others, the budgets and the queue (spec 001 FR-018–FR-021)
    const admitted = this.gateway.admit(who, { kind: 'text', bytesIn: size + system.length });
    if (!admitted.ok) return err(...this.limitErr(sess, 'text', admitted));
    await kids?.commit(); // a child's activity counts from here, not for refused requests
    const job = randomId(16);
    await sess.channel.send('rpc', { t: 'llm.ack', cid: m.cid, job });
    this.seen(d);
    this.local.touch(sess);
    const used = { outTokens: 0, engineMs: 0, bytesOut: 0 };
    let seq = 0;
    let buf = '';
    let flushTimer = null;
    const flush = () => {
      flushTimer = null;
      if (!buf) return;
      const text = buf;
      buf = '';
      sess.channel.send('rpc', { t: 'llm.tok', job, seq: seq++, text }).catch(() => {});
    };
    const deliver = (t) => {
      buf += t;
      if (buf.length > 2048) flush();
      else if (!flushTimer) flushTimer = setTimeout(flush, 25);
    };
    let handle = null;
    // Children: tokens pass the sentence gate (word filter, links and code fences stripped); a hit stops the job.
    const gate = kids?.gate({ onText: deliver, onHit: () => handle?.cancel(Object.assign(new Error('filtered'), { code: 'filtered' })) }) ?? null;
    const onPrefill = (phase) => sess.channel.send('rpc', { t: 'llm.prefill', job, phase }).catch(() => {});
    const central = () => this.scheduler.submit({
      device: sess.device_id,
      profile: prof.profile_id,
      who,
      priority: 1,
      run: (signal) => this.timed(used, () =>
        this.compute.run({
          key: model.key, system, history, maxTokens, ifFull: kids ? 'trim' : m.ifFull ?? 'trim',
          reason: kids ? false : m.sampling.reason, signal,
          onTok: (t) => (gate ? gate.push(t) : deliver(t)),
          onPrefill,
        })),
    });
    // Where it runs is decided again here, in the same step that places the job: the awaits above (the ack) let other
    // requests in, and two turns that arrive together must not both find the Central idle and queue there while a node
    // waits (SC-004). Without the model here, the node chosen above is the only place it can run.
    const placed = model ? this.nodes.route({ ...want, centralQueue: this.centralQueue() }) : toNode;
    // on a node: its tokens are relayed as they come, its time is not this device's engine time (charged in tokens)
    handle = placed
      ? this.viaNode('text', (signal) => this.nodes.runText(placed, { model: m.model, system, history, maxTokens, ifFull: m.ifFull ?? 'trim', reason: m.sampling.reason }, { signal, onTok: deliver, onPrefill }), model ? central : null)
      : central();
    sess.jobs.set(job, handle);
    this.emit({ type: 'remote-turn', device: d.name, state: 'start' });
    try {
      const res = await handle.promise;
      gate?.end();
      clearTimeout(flushTimer);
      flush();
      const answer = gate ? gate.text : String(res.answer ?? '');
      used.outTokens = res.tokens?.out ?? 0;
      used.bytesOut = answer.length;
      await sess.channel.send('rpc', { t: 'llm.end', job, answer, tokens: res.tokens ?? { in: 0, out: 0 }, ...(gate?.stopped ? { filtered: true } : {}) });
    } catch (e) {
      if (gate?.stopped) {
        // The output filter ended the answer: what was released plus the parent sentence, as a normal end.
        clearTimeout(flushTimer);
        flush();
        await sess.channel.send('rpc', { t: 'llm.end', job, answer: gate.text, tokens: { in: 0, out: 0 }, filtered: true }).catch(() => {});
        return;
      }
      clearTimeout(flushTimer);
      flush();
      const code = e instanceof BusyError || e?.code === 'busy' ? 'busy' : e?.code === 'context-full' || e?.name === 'ContextFull' ? 'context-full' : e?.code === 'aborted' || e?.name === 'AbortError' ? 'aborted' : e?.code === 'hub-gone' ? 'hub-gone' : e?.code === 'model-missing' ? 'model-missing' : 'internal';
      const extra = code === 'context-full' ? { promptTokens: e.promptTokens | 0, contextTokens: e.contextTokens | 0, answerTokens: e.answerTokens | 0 } : {};
      const msg = { busy: 'Tu Central está ocupada.', 'context-full': 'No cabe en el contexto de tu Central.', aborted: 'Parado.', 'hub-gone': 'Se perdió la conexión con tu Central', 'model-missing': 'Este modelo no está cargado en tu Central.', internal: 'Error en tu Central.' }[code];
      await sess.channel.send('rpc', { t: 'llm.err', job, code, message: msg, ...extra }).catch(() => {});
    } finally {
      sess.jobs.delete(job);
      this.gateway.charge(who, used);
      this.emit({ type: 'remote-turn', device: d.name, state: 'end' });
    }
  }

  /** Remote work queued or running on the Central's own engine: what a node is compared with (spec 001 FR-022). */
  centralQueue() {
    // a skill's job (P3) is not in the way: it gives way at once (proto/scheduler.js)
    return this.scheduler.queued() + (this.scheduler.running && this.scheduler.running.priority > 0 && this.scheduler.running.priority < 3 ? 1 : 0);
  }

  /**
   * A job on a node, as a handle like the scheduler's ({promise, cancel}). A failure before its first token or step
   * runs it here once when the Central can (`central`, a () => scheduler handle); otherwise, and after the first token,
   * the device gets the code of contracts/node.md «Error mapping».
   */
  viaNode(kind, onNode, central) {
    const ctl = new AbortController();
    let inner = null;
    const promise = (async () => {
      try {
        return await onNode(ctl.signal);
      } catch (e) {
        if (!(e instanceof NodeError)) throw e;
        const after = afterNodeError(e, kind);
        if (after.fallback && central && !ctl.signal.aborted) {
          inner = central();
          return await inner.promise;
        }
        const counts = after.code === 'context-full' ? { promptTokens: e.promptTokens, contextTokens: e.contextTokens, answerTokens: e.answerTokens } : {};
        throw Object.assign(new Error(after.code), { code: after.code, ...counts });
      }
    })();
    return {
      promise,
      cancel: (reason) => {
        ctl.abort(reason);
        inner?.cancel(reason);
      },
    };
  }

  /** Runs a job and adds the engine time it took to `used`. */
  async timed(used, fn) {
    const t0 = this.now();
    try {
      return await fn();
    } finally {
      used.engineMs += Math.max(0, this.now() - t0);
    }
  }

  /** The owner loaded, unloaded or (un)shared a model: every live device learns it at once. */
  async broadcastCaps() {
    const caps = await this.caps(); // the engine is asked once; only hub.fp depends on the device's version
    const fp = { 1: caps.hub.fp, 2: (await fingerprintWords(this.me.static.publicKey, 2)).join(' · ') };
    for (const s of this.sessions.values()) {
      if (s.state !== 'committed' || (this.devices.get(s.device_id)?.local && !this.profileOf(s))) continue; // unseated: nothing yet
      s.channel.send('ctl', { t: 'caps', caps: this.scoped(s, { ...caps, hub: { ...caps.hub, fp: fp[wordsVersion(this.appVer, s.appVer)] } }) }).catch(() => {});
    }
  }

  /** A turn typed at the Central itself: priority P0, preempts remote turns (§10.5). */
  ownerChat(req) {
    return this.scheduler.submit({ device: 'owner', priority: 0, run: (signal) => this.compute.run({ ...req, signal }) });
  }

  // ------------------------------------------------------------------ profiles and parental policy (§21, §27; F4/F5 core)

  saveProfiles() {
    return this.writeProfiles(async () => {
      await this.state.put('profiles', [...this.profiles.values()]);
      this.profilesEvent();
    });
  }

  profilesEvent() {
    // the page gets what the picker shows of a computer password (spec local-profiles), never its verifier
    this.emit({ type: 'profiles', profiles: [...this.profiles.values()].map(({ policy, login, ...p }) => ({ ...p, login: login === undefined ? undefined : loginNeeds(login) })) });
  }

  // ------------------------------------------------------------------ sealed profiles' vaults (spec 001 S3, proto/vaults.js)

  /** A profile's newest stored vault (bytes), or null. */
  async vaultOf(profileId) {
    return (await this.state.get(`vault:${profileId}`))?.bytes ?? null;
  }

  /**
   * Where the owner's key ceremony stands (spec 001 S3b, D-08, D-09): { step: 'copy' | 'done', code, day } once the
   * vault is stored, or null. It holds no secret: the sheet's short code and the day it was made, for the screen.
   */
  async keyCeremony() {
    const v = (await this.state.get('key-ceremony')) ?? null;
    return v && KEY_STEPS.includes(v.step) ? v : null;
  }

  async setKeyCeremony({ step, code, day }) {
    if (!KEY_STEPS.includes(step) || typeof code !== 'string' || !/^[0-9A-Z]{2}-[0-9A-Z]{2}$/.test(code) || !Number.isSafeInteger(day) || day < 0) throw new LinkError('range', 'key ceremony');
    // In the kids log's own queue (78's review of S3d): a line is decided wholly before the step or wholly after it,
    // never with a read of the step from before and a write after. ceremonyEpoch goes up before the write, so a
    // sealedParent that read the old step from outside the queue does not keep it in its cache.
    await this.kidsLog.inTurn(async () => {
      this.ceremonyEpoch = (this.ceremonyEpoch ?? 0) + 1;
      this.sealedParentCache = null;
      await this.state.put('key-ceremony', { step, code, day });
    });
    // the key counts from now on (D-09): the kids' clear lines of before become parts at once (plan.md §S3d)
    if (step === 'done') {
      await this.kidsLog.migrate();
      this.emit({ type: 'kids-activity', entry: null });
    }
  }

  /**
   * The parents a child's log is sealed to: those whose key counts, each with the seal key of the vault their record's
   * pin accepts (78: never any vault found in the state). Null: the log stays in clear. In S3 only the owner can be
   * sealed, and the owner's key counts once its copy is checked (key-ceremony `done`, D-09).
   */
  async kidsSealTo(childId) {
    if (this.profiles.get(childId)?.kind !== 'child') return null;
    const out = [];
    for (const pid of this.policyOf(childId)?.parents ?? [this.ownerProfileId]) {
      const s = await this.sealedParent(pid);
      if (s) out.push(s);
    }
    return out.length ? out : null;
  }

  async sealedParent(pid) {
    if (pid !== this.ownerProfileId) return null; // adults seal with S4
    const rec = this.profiles.get(pid);
    if (!rec?.sealed || typeof rec.sig_pub !== 'string' || !Number.isSafeInteger(rec.vault_g)) return null;
    const epoch = this.ceremonyEpoch ?? 0;
    const key = `${pid}/${rec.vault_ver}/${rec.sig_pub}/${epoch}`;
    if (this.sealedParentCache?.key === key) return this.sealedParentCache.value;
    let value = null;
    if ((await this.keyCeremony())?.step === 'done') {
      try {
        const parsed = parseVault(await this.vaultOf(pid));
        if (await verifyKeyChain(b64urlDecode(rec.sig_pub, 65), rec.vault_g, parsed)) value = { pid: parsed.outer.personId, sealPub: parsed.outer.sealPub };
      } catch {
        value = null;
      }
    }
    // kept only if the step did not move while it was read (78: a stale «not yet» would hold until a restart)
    if ((this.ceremonyEpoch ?? 0) === epoch) this.sealedParentCache = { key, value };
    return value;
  }

  /** The kids' log as the owner opens it at the Central (H-01): every part, and the key that signs them (C-22). */
  async kidsSealed() {
    return { parts: await this.kidsLog.sealedParts(), hubPub: this.me.partSign.publicKey.slice(), open: this.kidsLog.openEntries() };
  }

  /** The versions kept of a profile's vault, newest first: [{ ver, g, at, bytes }] (contracts/wire.md §Versions). */
  async keptVaults(profileId) {
    return (await this.state.get(`vault-prev:${profileId}`)) ?? [];
  }

  /**
   * Store a new version of a profile's vault (contracts/wire.md vault.put, §Rules and §Versions). `base` is the version
   * the writer built on (0 for the first). One state transaction writes the vault, the versions kept and the profile
   * record with its copies (D-15). Returns { ver }. Refusals: 'not-found', 'busy', 'stale', 'vault-invalid'
   * (proto/vaults.js); nothing is written then.
   */
  putVault(profileId, bytes, { base }) {
    // In the profiles queue: two versions for one profile never pass on the same base (78's review of S3a)
    return this.writeProfiles(() => this.putVaultNow(profileId, bytes, { base }));
  }

  async putVaultNow(profileId, bytes, { base }) {
    const profile = this.profiles.get(profileId);
    if (!profile) throw new LinkError('not-found', 'profile');
    this.vaultRates.take(profileId, this.now());
    const stored = (await this.state.get(`vault:${profileId}`)) ?? null;
    const takenBy = (pid) => [...this.profiles.values()].find((p) => p.person_id === pid)?.profile_id ?? null;
    const next = await checkVersion({ profile, current: stored?.bytes ?? null, bytes, base, takenBy });
    const at = this.now();
    let kept = await this.keptVaults(profileId);
    if (stored) {
      kept = keepVersions(kept, { ...versionOf(stored.bytes), at: stored.at, bytes: stored.bytes }, at);
    }
    const copies = recordFieldsOf(next);
    const list = [...this.profiles.values()].map((p) => (p.profile_id === profileId ? { ...p, ...copies } : p));
    await this.state.putMany([[`vault:${profileId}`, { bytes: bytes.slice(), at }], [`vault-prev:${profileId}`, kept], ['profiles', list]]);
    Object.assign(this.profiles.get(profileId), copies); // only the vault's copies, on the record itself
    this.profilesEvent();
    return { ver: next.outer.ver };
  }

  profileKeyState(profileId) {
    return this.keys.get(`profile:${profileId}`);
  }

  /** The Central's working copy of a child's policy (parsed from the text it signed). */
  policyOf(profileId) {
    const signed = this.profiles.get(profileId)?.policy;
    if (!signed) return null;
    let p = this.policyCache.get(signed.policy);
    if (!p) this.policyCache.set(signed.policy, (p = JSON.parse(signed.policy)));
    return p;
  }

  /**
   * Create a profile (§21.2). Central window only, with a fresh owner passkey
   * assertion (`uv`, verified by the page). A child profile starts with the
   * default policy and the parent's 6-digit exit code.
   */
  async createProfile({ kind, name, age_band, avatar = null, family, exitCode, iterations }, { uv = false } = {}) {
    if (!uv) throw new LinkError('uv-required', 'Confirma con tu passkey');
    if (kind === 'owner') throw new LinkError('profile-invalid', 'Solo hay un perfil de administrador.');
    if (kind === 'child' && !this.kidsFilterList) throw new LinkError('policy', 'Falta la lista de palabras del modo niños.');
    const now = this.now();
    const rec = newProfileRecord({ kind, name, avatar, age_band, ...(kind === 'child' ? { family } : {}), now });
    if ([...this.profiles.values()].some((p) => p.profile_id !== this.ownerProfileId && sameName(p.name, rec.name))) throw new LinkError('name-taken', `Ya hay alguien que se llama ${rec.name} en tu Central.`);
    const st = await createProfileKeys(this.me.kek, rec.profile_id, now);
    rec.inbox_pub = st.epochs[0].inbox_pub;
    if (kind === 'child') {
      const exit = await makeExitVerifier(exitCode, iterations ? { iterations } : {});
      const fields = defaultKidsPolicy({ profileId: rec.profile_id, ageBand: age_band, parents: [this.ownerProfileId], filterSha256: this.kidsFilterSha, exit });
      rec.policy = await signPolicy(this.me.policySign, issuePolicy(null, fields, now));
    }
    await this.keys.put(`profile:${rec.profile_id}`, st);
    this.profiles.set(rec.profile_id, rec);
    await this.saveProfiles();
    await this.log('profile-created', { profile: rec.profile_id, kind });
    return rec.profile_id;
  }

  /**
   * Take out a person who has no device: a name typed wrong, someone who never came. Only an adult whose profile holds
   * nothing (not sealed): a child's profile keeps its activity, and removing a person with devices is the welcome's S6.
   */
  async removePerson(profileId, { uv = false } = {}) {
    if (!uv) throw new LinkError('uv-required', 'Confirma con tu passkey');
    const p = this.profiles.get(profileId);
    if (!p || p.kind !== 'adult') throw new LinkError('not-found', 'no such person');
    if (p.sealed || this.devicesOf(profileId).length) throw new LinkError('has-device', `${p.name} tiene aparatos en tu Central. Quítalos antes.`);
    await this.invites.forgetPerson(profileId);
    this.profiles.delete(profileId);
    await this.saveProfiles();
    await this.keys.delete(`profile:${profileId}`);
    await this.log('profile-removed', { profile: profileId });
  }

  /**
   * Edit a child's policy (owner passkey): a new version, signed, valid 7 days.
   * `over` replaces top-level fields; `exitCode` sets a new parent code.
   */
  async setPolicy(profileId, over = {}, { uv = false, exitCode, iterations } = {}) {
    if (!uv) throw new LinkError('uv-required', 'Confirma con tu passkey');
    const rec = this.profiles.get(profileId);
    if (!rec || rec.kind !== 'child') throw new LinkError('not-found', 'no such child profile');
    const prev = this.policyOf(profileId);
    const { v: _v, version: _ver, issued_at: _i, expires_at: _e, ...fields } = prev;
    const exit = exitCode ? { ...prev.exit, code_verifier: await makeExitVerifier(exitCode, iterations ? { iterations } : {}) } : prev.exit;
    const next = issuePolicy(prev, { ...fields, ...over, exit, profile_id: profileId, local_filter_list_sha256: this.kidsFilterSha ?? fields.local_filter_list_sha256 }, this.now());
    rec.policy = await signPolicy(this.me.policySign, next);
    await this.saveProfiles();
    await this.log('policy', { profile: profileId, version: next.version });
    this.policyChanged(profileId);
    return next.version;
  }

  /** Re-sign the same rules when the device copy is about to expire (7-day validity). */
  async refreshPolicy(profileId) {
    const p = this.policyOf(profileId);
    if (!p || p.expires_at - this.now() > 2 * 86_400_000) return;
    const { v: _v, version: _ver, issued_at: _i, expires_at: _e, ...fields } = p;
    this.profiles.get(profileId).policy = await signPolicy(this.me.policySign, issuePolicy(p, fields, this.now()));
    await this.saveProfiles();
  }

  /**
   * Put a device in a profile (§21.2): owner passkey; for an adult profile
   * who already has a device, also that adult's own passkey (`adultUv`, the owner's cannot stand in);
   * and the holder's confirmation on the device itself. A move rotates the
   * old profile's epoch. Only the main app (elffuss.com, or its preview) joins a child
   * profile: no Claw or Code devices, no tools_auto.
   */
  async assignDevice(devId, profileId, { uv = false, adultUv = false, confirmed = false } = {}) {
    if (!uv) throw new LinkError('uv-required', 'Confirma con tu passkey');
    const d = this.devices.get(devId);
    const target = this.profiles.get(profileId);
    if (!d || !target) throw new LinkError('not-found', 'no such device or profile');
    if (d.local) throw new LinkError('policy', 'Este ordenador es de todos: quién lo usa se elige al entrar.');
    if (target.kind === 'adult' && this.devicesOf(profileId).length && !adultUv) throw new LinkError('uv-required', `Hace falta la passkey de "${target.name}"`);
    if (!confirmed) {
      await this.log('profile-declined', { device: devId, profile: profileId });
      throw new LinkError('profile-declined', `"${d.name}" no ha aceptado el perfil`);
    }
    if (target.kind === 'child' && !KIDS_APPS.has(d.app)) throw new LinkError('policy', 'Solo la app Elffuss puede estar en un perfil infantil.');
    const from = d.profile_id;
    if (from === profileId) return;
    d.profile_id = profileId;
    delete d.mine; // «Es mío» is the owner's word about a device of theirs (spec 001 FR-055): a move ends it
    // Every profile may ask for pictures (a child's policy still decides); a move gives the scopes of a fresh pairing.
    d.scopes = { 'compute.llm': true, 'compute.media': true };
    if (target.kind === 'child') d.tools_auto = false;
    if (target.kind === 'child') await this.people.deviceGone(devId); // a child's messages do not go through here
    await this.saveDevices();
    await this.rotateIfKeyed(from);
    await this.log('profile-assigned', { device: devId, from, to: profileId });
    // «Se ha añadido "Tablet" a tu perfil…» to every device of the profile (§21.2): the page relays it.
    this.emit({ type: 'profile-device-added', profile: profileId, device: d.name, notify: [...this.devices.values()].filter((x) => x.profile_id === profileId && x.device_id !== devId).map((x) => x.device_id) });
    this.tellPolicyChanged(devId);
  }

  /** A device's profile or rules changed: its live session hears it at once and asks policy.get again. */
  tellPolicyChanged(devId) {
    const s = this.sessions.get(devId);
    if (s?.state === 'committed') s.channel.send('ctl', { t: 'policy.changed' }).catch(() => {});
  }

  policyChanged(profileId) {
    for (const d of this.devices.values()) if (d.profile_id === profileId) this.tellPolicyChanged(d.device_id);
    // and the shared computer's seats of that child (spec local-profiles FR-023)
    for (const seat of this.local.seats.values()) if (seat.profile_id === profileId && seat.session) this.tellPolicyChanged(seat.device_id);
  }

  /**
   * Offer a device to a profile (§21.2): the owner passkey (and, for an adult profile, that adult's) here, then the
   * holder's yes on the device itself, which sees whose it will be. Resolves once assigned; rejects with
   * `not-connected` (the device must be open and connected), `profile-declined` (a no, or no answer in time) or what
   * assignDevice refuses. One offer per device at a time; a new one replaces the old.
   */
  async offerProfile(devId, profileId, { uv = false, adultUv = false } = {}) {
    if (!uv) throw new LinkError('uv-required', 'Confirma con tu passkey');
    const d = this.devices.get(devId);
    const target = this.profiles.get(profileId);
    if (!d || !target) throw new LinkError('not-found', 'no such device or profile');
    if (d.local) throw new LinkError('policy', 'Este ordenador es de todos: quién lo usa se elige al entrar.');
    if (target.kind === 'adult' && this.devicesOf(profileId).length && !adultUv) throw new LinkError('uv-required', `Hace falta la passkey de "${target.name}"`);
    if (target.kind === 'child' && !KIDS_APPS.has(d.app)) throw new LinkError('policy', 'Solo la app Elffuss puede estar en un perfil infantil.');
    const sess = this.sessions.get(devId);
    if (!sess || sess.state !== 'committed') throw new LinkError('not-connected', `"${d.name}" tiene que estar abierto y conectado a tu Central.`);
    for (const [id, o] of this.offers) if (o.devId === devId) this.settleOffer(id, false);
    const offer = randomId(16);
    const answer = new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.settleOffer(offer, false), OFFER_TTL_MS);
      this.offers.set(offer, { devId, profileId, resolve, reject, timer });
    });
    await this.sayOffer(sess, offer, target);
    await this.log('profile-offer', { device: devId, profile: profileId });
    const yes = await answer;
    if (!yes) {
      await this.log('profile-declined', { device: devId, profile: profileId });
      throw new LinkError('profile-declined', `"${d.name}" no ha aceptado el perfil`);
    }
    return this.assignDevice(devId, profileId, { uv, adultUv, confirmed: true });
  }

  sayOffer(sess, offer, { name, kind }) {
    return sess.channel.send('ctl', { t: 'profile.offer', offer, profile: { name, kind } });
  }

  /**
   * An offer still open when its device connects again: a page that reloads just then left it in a session that nobody
   * listens to any more, and the parent waited three minutes for nothing (seen 2026-12-28).
   */
  async offerAgain(sess) {
    for (const [id, o] of this.offers) {
      const target = o.devId === sess.device_id && this.profiles.get(o.profileId);
      if (target) await this.sayOffer(sess, id, target);
    }
  }

  settleOffer(id, ok) {
    const o = this.offers.get(id);
    if (!o) return false;
    clearTimeout(o.timer);
    this.offers.delete(id);
    o.resolve(ok);
    return true;
  }

  async onOfferAnswer(sess, m) {
    const o = this.offers.get(m.offer);
    // Only the device the offer went to answers it; anything else changes nothing.
    if (!o || o.devId !== sess.device_id) return;
    this.settleOffer(m.offer, m.ok);
  }

  /** A device left `profileId` (move, revocation): new epoch, if the profile has keys (§21.3). */
  async rotateIfKeyed(profileId) {
    const st = await this.profileKeyState(profileId);
    if (!st) return;
    const next = await rotateProfileKeys(this.me.kek, st, this.now());
    await this.keys.put(`profile:${profileId}`, next);
    const rec = this.profiles.get(profileId);
    if (rec) {
      rec.epoch = next.current;
      rec.inbox_pub = next.epochs.at(-1).inbox_pub;
      await this.saveProfiles();
    }
    await this.log('profile-epoch', { profile: profileId, epoch: next.current });
  }

  /** The parent lifts the exit-code lockout from the Central (§27.5 «only through the Central»). */
  async kidsExitReset(profileId, { uv = false } = {}) {
    if (!uv) throw new LinkError('uv-required', 'Confirma con tu passkey');
    if (this.profiles.get(profileId)?.kind !== 'child') throw new LinkError('not-found', 'no such child profile');
    await this.kids.setExitReset(profileId);
    await this.log('kids-exit-reset', { profile: profileId });
  }

  childOf(sess) {
    const d = this.devices.get(sess.device_id);
    const prof = d && !d.suspended && sess.state === 'committed' ? this.profiles.get(this.profileOf(sess)) : null;
    return prof?.kind === 'child' && prof.policy ? { d, prof } : null;
  }

  /**
   * Why a session gets no kids answer. `not-found` tells the device it has left its child profile (the frame drops its
   * rules, pages/link/frame.js), so it is said only when that is true: a device still in a child profile but suspended,
   * in a session that is no longer the committed one, or with no rules yet, gets `protocol`, which the frame reads as
   * a fault and keeps what it has (security review 2026-12-07, notfound-wipes-on-suspend-or-supersede).
   */
  noKids(sess) {
    const d = this.devices.get(sess.device_id);
    // a shared computer with nobody seated, or a child's seat that is not this session's, is a fault, never «you left»
    if (d?.local) return this.profileOf(sess) && this.profiles.get(this.profileOf(sess))?.kind !== 'child' ? 'not-found' : 'protocol';
    return d && this.profiles.get(d.profile_id)?.kind === 'child' ? 'protocol' : 'not-found';
  }

  kidsErr(sess, m, code = 'not-found') {
    return sess.channel.send('rpc', { t: 'kids.err', cid: m.cid, code, message: code === 'not-found' ? 'Este aparato no tiene normas de niños.' : 'Petición no válida.' }).catch(() => {});
  }

  /** `policy.get` (§9.4): the signed policy and the key to verify it, child devices only. */
  async policyGet(sess, m) {
    const c = this.childOf(sess);
    if (!c) return this.kidsErr(sess, m, this.noKids(sess));
    await this.refreshPolicy(c.prof.profile_id);
    const prof = this.profiles.get(c.prof.profile_id);
    const signed = prof.policy;
    return sess.channel
      .send('rpc', {
        t: 'policy.cur', cid: m.cid, policy: signed.policy, sig: signed.sig, pub: b64url(this.me.policySign.publicKey),
        child: { name: prof.name, avatar: prof.avatar ?? null, age_band: prof.age_band },
        family: prof.family.map(({ label, avatar }) => ({ label, avatar })),
      })
      .catch(() => {});
  }

  /** `kids.usage` (§27.3): offline time and exit-code failures reported; the Central's view comes back. */
  async kidsUsage(sess, m) {
    const c = this.childOf(sess);
    if (!c) return this.kidsErr(sess, m, this.noKids(sess));
    const id = c.prof.profile_id;
    let u;
    try {
      u = await this.kids.reconcile(id, this.policyOf(id), m.days);
    } catch {
      return this.kidsErr(sess, m, 'protocol');
    }
    if (m.exit_fails > 0) await this.log('kids-exit-fail', { device: c.d.device_id, profile: id, count: m.exit_fails });
    // a seat on the shared computer never takes the reset meant for the child's own device's lock
    const exit_reset = c.d.local ? false : await this.kids.takeExitReset(id);
    return sess.channel.send('rpc', { t: 'kids.usage.ok', cid: m.cid, today: u.today, limit_ms: u.limit_ms, used_ms: u.used_ms, carry_next_ms: u.carry_next_ms, exit_reset }).catch(() => {});
  }

  // ------------------------------------------------------------------ device management (§6.8, §24.2 subset)

  /**
   * Once a second profile exists, acting on another person's device (renaming, suspending, pausing it) or pausing that
   * person takes the owner's passkey (spec 001 FR-052; Link SPEC §2.4; welcome H-16: someone left at the open Central
   * could rename the owner's phone «iPhone de Ana» to confuse a later approval). The owner's own devices keep today's
   * rules, and so does a Central with no passkey yet.
   */
  othersNeedUv(profileId, uv) {
    if (!this.owner || uv || this.profiles.size < 2 || !profileId || profileId === this.ownerProfileId) return;
    throw new LinkError('uv-required', 'Confirma con tu passkey');
  }

  async rename(devId, name, { uv = false } = {}) {
    const d = this.devices.get(devId);
    if (!d) return;
    this.othersNeedUv(d.profile_id, uv);
    d.name = cleanName(name, d.name);
    await this.saveDevices();
    await this.log('rename', { device: devId });
  }

  async suspend(devId, { by = 'owner', evidence, why, uv = false } = {}) {
    const d = this.devices.get(devId);
    if (!d) return;
    // only the owner's own choice asks: a suspension on evidence is the Central's, and it never waits
    if (by === 'owner') this.othersNeedUv(d.profile_id, uv);
    d.suspended = { by, at: this.now(), ...(evidence ? { evidence } : {}), ...(why ? { why } : {}) };
    d.tools_auto = false;
    await this.saveDevices();
    if (d.local) await this.local.end(devId, 'gone');
    await this.invites.deviceGone(devId); // the invitations it made go with it
    this.scheduler.abortDevice(devId, Object.assign(new Error('suspended'), { code: 'suspended' }));
    const s = this.sessions.get(devId);
    if (s) {
      await s.channel.send('ctl', { t: 'dev.suspended', reason: by === 'evidence' ? 'clone' : 'owner' }).catch(() => {});
      // Messages on different DataChannel streams are not ordered with the close: give the last word time to land.
      setTimeout(() => s.channel.shut('suspended'), 300);
    }
    await this.log('suspended', { device: devId, by, evidence, ...(why ? { why } : {}) });
    if (by === 'evidence') this.emit({ type: 'notice', code: 'clone', device: d.name, text: 'Posible copia de este dispositivo: lo hemos suspendido. Revisa y vuelve a aprobarlo.' });
  }

  async unsuspend(devId, { uv = false } = {}) {
    const d = this.devices.get(devId);
    if (!d) return;
    if (this.owner && !uv) throw new LinkError('uv-required', 'Confirma con tu passkey');
    delete d.suspended;
    await this.saveDevices();
    await this.log('unsuspended', { device: devId });
  }

  /**
   * «Desvincular» (§6.8), the owner's passkey first when there is one. A revoked device drops its record. From frame
   * 1.2.0 a child's device keeps its rules and exit code and stays in kids mode (pages/link/frame.js); an older frame
   * still drops them (kidsLeave), so this can never be cheaper than «Sacar del modo niños», which needs the passkey
   * (security review, 2026-12-07). «Suspender» stays without it: it stops a device at once,
   * changes nothing on it, and only «Reactivar» needs the passkey.
   */
  async revoke(devId, { uv = false } = {}) {
    const d = this.devices.get(devId);
    if (!d) return;
    // a child's device needs it even with no owner passkey on record, as every other kids change does
    const child = this.profiles.get(d.profile_id)?.kind === 'child';
    if ((this.owner || child) && !uv) throw new LinkError('uv-required', 'Confirma con tu passkey');
    const s = this.sessions.get(devId);
    if (s) {
      await s.channel.send('ctl', { t: 'dev.revoked' }).catch(() => {});
      // Messages on different DataChannel streams are not ordered with the close: give the last word time to land.
      setTimeout(() => s.channel.shut('revoked'), 300);
    }
    this.scheduler.abortDevice(devId, Object.assign(new Error('revoked'), { code: 'hub-gone' }));
    this.devices.delete(devId);
    this.gateway.forget(devId);
    if (d.local) await this.local.forgetDevice(devId);
    await this.invites.deviceGone(devId);
    await this.people.deviceGone(devId);
    await this.keys.delete(`dev:${devId}`);
    await this.saveDevices();
    await this.resubscribe();
    await this.log('revoked', { device: devId });
    await this.rotateIfKeyed(d.profile_id); // the profile can read nothing new on that device (§21.3)
  }

  stop() {
    this.stopped = true;
    clearInterval(this.pingTimer);
    clearInterval(this.dayTimer);
    clearInterval(this.seatTimer);
    this.closeWindow('stop');
    this.invites.stop();
    this.people.stop();
    for (const id of [...this.offers.keys()]) this.settleOffer(id, false);
    for (const s of this.sessions.values()) s.channel.shut('stop');
    for (const s of this.nodeSessions.values()) s.channel.shut('stop');
    this.rv?.close();
  }
}

function b32bytes(d) {
  return devIdBytesCache(d);
}
const idBytes = new Map();
function devIdBytesCache(d) {
  // device_id = base32(SHA-256(pub)) without check characters (open item §5.8): decode it back.
  if (idBytes.has(d.device_id)) return idBytes.get(d.device_id);
  const A = 'abcdefghijklmnopqrstuvwxyz234567';
  const out = [];
  let acc = 0;
  let bits = 0;
  for (const ch of d.device_id) {
    acc = (acc << 5) | A.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >>> bits) & 255);
    }
    acc &= (1 << bits) - 1;
  }
  const b = Uint8Array.from(out.slice(0, 32));
  idBytes.set(d.device_id, b);
  return b;
}

function uniqueName(name, taken) {
  if (!taken.includes(name)) return name;
  for (let i = 2; ; i++) if (!taken.includes(`${name} (${i})`)) return `${name} (${i})`;
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  let done = false;
  return { promise, resolve: (v) => !done && ((done = true), resolve(v)) };
}

function withTimeout(p, ms, code) {
  let t;
  return Promise.race([p, new Promise((_, reject) => (t = setTimeout(() => reject(new LinkError(code, 'timeout')), ms)))]).finally(() => clearTimeout(t));
}

