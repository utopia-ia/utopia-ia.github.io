// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// The satellite side of elffuss-link/v1 and v2 (SECURITY.md §15), F1 (spec §5.3-§5.8, §6.2-§6.5,
// §10.3, §14.2, §14.4). It lives in the `link.elffuss.com` frame: the device
// static key, the hub record and its psk never reach the product page, which
// only gets the narrow lnk.* RPC (pages/link/frame.js).
//
// What a satellite never does: pair from anything but the in-app scanner,
// infer revocation from silence, send a prompt before `use_hub`, or treat the
// Central's output as instructions (that last rule is client/taint.js).

import { LinkError, b64url, b64urlDecode } from '../core/bytes.js';
import { randomBytes, sha256 } from '../core/primitives.js';
import { importPsk, pad, unpad } from '../core/noise.js';
import { cpaceFinish, cpaceStart } from '../core/cpace.js';
import { codeCi, codeMailbox, codePrs, codePsk, parseCode } from '../core/paircode.js';
import { LOCAL_QR_PREFIX, NODE_QR_PREFIX, parseQr } from '../core/qr.js';
import { generateStatic } from '../core/keys.js';
import * as ratchet from '../core/ratchet.js';
import { RV_FRAME, encodeReconnectMsg1, openFrame, pairingInitiator, pairingOutputs, reconnectInitiator, reconnectOutputs, sealFrame } from '../core/session.js';
import { computeBindDigests, computePc, hubFingerprint, pcKey, verifyBindDigests } from '../core/schedule.js';
import { SecureChannel } from './channel.js';
import { photoShape } from './photo.js';
import { MAX_PHOTO, MAX_RESULT, NODE_WORDS, PHOTO_STYLES, PHOTO_TASKS, VIDEO_MOVES } from './schemas.js';
import { checkCompact } from './sdp.js';
import { verdict } from './near.js';
import { APP_VER, PING_MISSES, PING_MS, SUITE, cleanName, dec, enc, fingerprintWords, hubNameAllowed, nowS, samePerson, utcDayOf, wordsVersion } from './common.js';
import { joinByInvite, readInvite } from './join.js';
import { House } from './house.js';
import { People } from './people.js';

const verOf = (v) => (typeof v === 'string' ? v.slice(0, 32) : '');

const STUN = [{ urls: 'stun:stun.elffuss.com:3478' }];
const MSG2_FAILS = 3; // §6.5

/** The Central's plain «that code was wrong» (FR-054): unauthenticated, so it only ends this try early. */
function isCodeNo(frame) {
  try {
    return dec(unpad(frame, RV_FRAME))?.t === 'code.no';
  } catch {
    return false;
  }
}

export class Satellite {
  /**
   * @param o.store   key store (core openIdbKeyStore('elffuss-link', ...) or MemoryKeyStore)
   * @param o.rv      () => RvClient
   * @param o.rtc     { createPeer }
   * @param o.device  { name, platform, app, installed }
   * @param o.role    'device' (a phone, the default) or 'node' (a computer that works for the Central, spec 001 C):
   *                  which pairing code it accepts, which approval it waits for, and which words its sessions may
   *                  hear and send (proto/schemas.js ROLE_HEARS and ROLE_WORDS)
   * @param o.onWord  (ch, m) => void, node only: the node's own words (node.pause, node.resume, work.*), which the
   *                  Satellite does not handle itself
   * @param o.seatStore {get(), set(token), delete()} for a local device's seat token (spec local-profiles FR-026): the
   *                  frame gives sessionStorage of its tab, so a reload in that tab can resume and nothing else can;
   *                  memory by default
   */
  static async open(o) {
    const role = o.role ?? 'device';
    if (role !== 'device' && role !== 'node') throw new LinkError('protocol', `unknown satellite role ${role}`);
    const s = new Satellite();
    Object.assign(s, {
      store: o.store, rvFactory: o.rv, rtc: o.rtc, device: o.device, now: o.now ?? (() => Date.now()),
      suite: o.suite ?? SUITE, onEvent: o.onEvent ?? (() => {}),
      // What this frame reports as app_ver (tests stand in an older satellite with it).
      appVer: o.appVer ?? APP_VER,
      role, onWord: role === 'node' ? (o.onWord ?? null) : null,
      seatStore: o.seatStore ?? memorySeatStore(),
    });
    s.house = new House(s); // the owner's phone: who is in the Central, and invitations
    s.people = new People(s); // this person's messages, at their Central
    s.seat = null; // who sits here now, on a local device: {id, kind, name, avatar}
    s.status = 'none';
    s.session = null;
    s.cid = 1;
    s.pending = new Map(); // cid -> call
    s.jobs = new Map(); // job or tid -> call
    s.offers = new Map(); // profile offers received in this session: offer id -> {name, kind}
    s.seatAsks = new Map(); // asks to enter the Central's computer (spec local-profiles FR-132): ask id -> {computer, exp}
    s.fails = 0;
    s.okPings = 0;
    s.turn = 0; // goes up when the Central in use changes: what was under way with the one before stops
    s.rec = (await s.store.get('hub')) ?? null;
    // A device may be a guest in other people's Centrals and keep its own (contracts/invite.md): `rec` is the one in use,
    // `others` the rest. A change cut short may leave one in both places: the one in use counts.
    s.others = ((await s.store.get('others')) ?? []).filter((r) => r.hub_id !== s.rec?.hub_id);
    if (s.rec?.guest && !s.rec.use_hub && s.own()) await s.swap(s.own().hub_id);
    s.tomb = (await s.store.get('tombstone')) ?? null;
    s.gone = (await s.store.get('guest-gone')) ?? null; // {name}: a Central where this device was a guest took it out
    await s.syncWords(s.rec?.hub_app_ver); // a frame that moved to (or back from) WORDS_V2_FROM shows the list it shares with its Central
    s.setStatus(s.rec ? 'idle' : 'none');
    return s;
  }

  setStatus(status, extra = {}) {
    this.status = status;
    this.onEvent({ type: 'status', status, ...extra, ...this.summary() });
  }

  summary() {
    const r = this.rec;
    const loaded = (r?.caps?.llm ?? []).filter((m) => m.loaded);
    // `ctx`: how long each loaded model's context is, so the product measures a step before asking for it
    return r ? { hub: { name: r.hub_name, words: r.hub_words, use_hub: r.use_hub, far_ok: r.far_ok, models: loaded.map((m) => m.key), ctx: Object.fromEntries(loaded.filter((m) => m.remoteCtx > 0).map((m) => [m.key, m.remoteCtx])), ...mediaFlags(r.caps?.media), device_id: r.device_id, ...(r.local ? { local: true } : {}), ...(r.guest ? { guest: true } : {}) } } : { hub: null };
  }

  /**
   * The words this phone shows for its Central («Compárala con la que sale en la Central»): always computed from the
   * pinned key, with the list both ends share (wordsVersion of our version and the Central's last authenticated one:
   * msg2 at pairing, hello.hub on every session). A Central from WORDS_V2_FROM on sends app_ver in hello.hub only to
   * frames that read the field, so no field means an older Central. The words are saved in the record, so an older
   * frame after a rollback still shows the last agreed ones. No default for `hubVer`: an absent field (undefined) must
   * read as '' (an older Central), not as the version already stored.
   */
  async syncWords(hubVer) {
    if (!this.rec?.hub_static_pub) return;
    const hv = verOf(hubVer);
    const { hub_id } = this.rec;
    const hub_words = (await fingerprintWords(this.rec.hub_static_pub, wordsVersion(this.appVer, hv))).join(' · ');
    if (this.rec?.hub_id !== hub_id) return; // another Central is in use by now
    if (hub_words === this.rec.hub_words && hv === (this.rec.hub_app_ver ?? '')) return;
    this.rec = { ...this.rec, hub_app_ver: hv, hub_words };
    await this.store.put('hub', this.rec);
  }

  async ensureStatic() {
    let s = await this.store.get('dev');
    if (!s) {
      s = { static: await generateStatic(this.suite) };
      await this.store.put('dev', s);
    }
    return s.static;
  }

  rvOpen() {
    if (this.rv && !this.rv.closed) return this.rv.opening;
    this.rv = this.rvFactory();
    return this.rv.open();
  }

  // ------------------------------------------------------------------ pairing (§5.4, §14.2)

  /**
   * Pair from a scanned QR. `ui.onSas({sas, hubName, hubWords})` shows the code;
   * the holder then calls confirmSas() or declineSas(). Resolves with the record.
   * A malformed or expired QR fails with no network activity at all.
   */
  pair(text, ui = {}) {
    return this.pairWith(text, ui, false);
  }

  /**
   * The Central's own computer (spec local-profiles FR-004): pair with a local code the Central handed over its local
   * channel, in this browser. Never from the camera or a URL. No SAS: this device confirms by itself, and the Central
   * approves it with `local.approved`; the record is local, with no profile and no caps until someone sits.
   */
  pairLocal(text) {
    if (this.role !== 'device') return Promise.reject(new LinkError('protocol', 'only a device pairs locally'));
    return this.pairWith(text, {}, true);
  }

  /** The channel role of this satellite's sessions: a node's, a local device's or a device's. */
  get chanRole() {
    return this.role === 'node' ? 'node' : this.rec?.local ? 'local' : 'device';
  }

  async pairWith(text, ui, local) {
    // A phone keeps the default prefix and so refuses a node's code and a local one, and a node refuses a phone's.
    const q = parseQr(text, nowS(this.now()), local ? LOCAL_QR_PREFIX : this.role === 'node' ? NODE_QR_PREFIX : undefined);
    if (!q.ok) throw new LinkError(q.code, q.code === 'qr-expired' ? 'El código ha caducado. Pide uno nuevo en la Central.' : 'Código no válido o caducado');
    await this.refuseOtherCentral(q.hfp, local);
    const psk = await importPsk(q.psk);
    await this.rvOpen();
    const conv = this.rv.conversation(q.sid);
    this.setStatus('pairing');
    return this.pairOn(conv, q, psk, { ...ui, local: !!local });
  }

  /**
   * Without a camera (spec 001 FR-054, FR-054d; contracts/node.md §By code, §By code, for a device): the 8 digits typed
   * from the Central's screen. CPace on the nameplate's mailbox id gives the psk; the Central's answer gives its
   * fingerprint and the window's end, which the handshake's prologue then binds. A node, or a device (the installed
   * app; the frame shows the entry only there), each with its own labels: a node's code never opens a device window.
   * A device then consents with the Central's name and words, and waits for the owner's «Permitir» at the Central,
   * showing its own words (`ui.onSas` gets `ownWords`); a node goes straight on, as before.
   */
  async pairByCode(typed, ui = {}) {
    if (this.role !== 'node' && this.role !== 'device') throw new LinkError('range', 'pairing by code is for a node or a device');
    const kind = this.role === 'node' ? 'node' : 'device';
    const c = parseCode(typed);
    if (!c.ok) throw new LinkError('code-format', 'Escribe los 8 números que salen en tu Central.');
    const { id } = await codeMailbox(kind, c.nameplate);
    const sid = randomBytes(16);
    const st = cpaceStart({ prs: codePrs(c.password), ci: codeCi(kind, c.nameplate), sid });
    await this.rvOpen();
    const conv = this.rv.conversation(id);
    this.setStatus('pairing');
    let q, psk;
    try {
      conv.send(pad(enc({ t: 'code.a', v: 1, sid: b64url(sid), Y: b64url(st.Y) }), RV_FRAME));
      const fb = await conv.next(10_000).catch((e) => {
        throw new LinkError(e.code === 'away' ? 'code-unknown' : 'link-fail', e.code === 'away' ? 'Ese código no está abierto en tu Central. Comprueba los números o saca otro.' : 'La Central no responde.');
      });
      let b;
      try {
        b = dec(unpad(fb, RV_FRAME));
      } catch {
        throw new LinkError('protocol', 'La Central no responde.');
      }
      if (!b || b.t !== 'code.b' || typeof b.Y !== 'string' || typeof b.hfp !== 'string' || !Number.isSafeInteger(b.exp)) throw new LinkError('protocol', 'La Central no responde.');
      const isk = cpaceFinish(st, b64urlDecode(b.Y, 32), { initiator: true });
      psk = await codePsk(kind, isk);
      q = { sid: id, hfp: b64urlDecode(b.hfp, 16), exp: b.exp };
    } catch (e) {
      conv.close();
      this.setStatus(this.rec ? 'idle' : 'none', { error: e?.code });
      throw e?.code === 'pake' ? new LinkError('code-wrong', 'Ese código no es correcto. Mira el que sale ahora en tu Central y escríbelo otra vez.') : e;
    }
    return this.pairOn(conv, q, psk, { ...ui, byCode: true });
  }

  /** The XXpsk0 pairing on an open mailbox conversation; `q` = {sid, hfp, exp} from the QR or from the code. */
  async pairOn(conv, q, psk, ui) {
    const local = !!ui.local; // the Central's own computer (spec local-profiles): pairLocal() only
    try {
      await this.refuseOtherCentral(q.hfp, local);
    } catch (e) {
      conv.close();
      this.setStatus(this.rec ? 'idle' : 'none', { error: e.code });
      throw e;
    }
    const dev = await this.ensureStatic();
    // R2 (SECURITY.md §15.9): a QR whose psk carries the tag comes from a Central that pairs in v2, and then this frame
    // pairs ONLY in XXpsk0+hfs: no v1 on silence, which would hand a recording adversary the classical session back.
    // Typed codes and the local seat stay v1 (their codes never carry the tag on purpose).
    const version = q.r2 && !local && !ui.byCode ? 2 : 1;
    this.pairVersion = version;
    const hs = await pairingInitiator({ qr: q, psk, deviceStatic: dev, suite: this.suite, version });
    let peer = null;
    try {
      conv.send(await hs.writeMessage(enc({}), { padTo: RV_FRAME }));
      const f2 = await conv.next(10_000).catch((e) => {
        throw new LinkError(e.code === 'away' ? 'qr-used' : 'link-fail', e.code === 'away' ? 'Este código ya se usó.' : 'La Central no responde.');
      });
      if (ui.byCode && isCodeNo(f2)) throw new LinkError('code-wrong', 'Ese código no es correcto. Mira el que sale ahora en tu Central y escríbelo otra vez.');
      const p2 = dec(await hs.readMessage(f2, { padTo: RV_FRAME }));
      const hubName = cleanName(p2.hub_name, 'Central');
      const hubVer = verOf(p2.app_ver); // authenticated by msg2; with ours it picks the word list (syncWords)
      if (!hubNameAllowed(hubName)) throw new LinkError('hub-name', 'Nombre de Central no permitido');
      conv.send(await hs.writeMessage(enc({ device_name: this.device.name, platform: this.device.platform, app: this.device.app, app_ver: this.appVer, installed: !!this.device.installed }), { padTo: RV_FRAME }));
      const f4 = await conv.next(15_000);
      const session = hs.session;
      const out = await pairingOutputs(session);
      const { offer } = dec(await openFrame(session.recv, f4));
      // Any network (owner's decision, 2026-11-28; SECURITY.md §12): LAN pair first, our STUN otherwise.
      checkCompact(offer, { lanOnly: false });
      peer = await this.rtc.createPeer({ iceServers: STUN, lanOnly: false });
      const answer = await peer.accept(offer);
      conv.send(await sealFrame(session.send, enc({ answer })));
      await openFrame(session.recv, await conv.next(15_000));
      conv.close();
      await peer.opened().catch(() => {
        throw new LinkError('no-path', 'No se ha podido conectar con tu Central. Comprueba que el ordenador está encendido, con la Central abierta, y vuelve a probar. Si la Central muestra un aviso, sigue lo que dice allí.');
      });
      const hubPub = hs.remoteStatic();
      const words = await fingerprintWords(hubPub, wordsVersion(this.appVer, hubVer));
      const waits = { hello: deferred(), approved: deferred() };
      // pair.for (spec 001 FR-073): the Central sends it right before hello.hub, on the same ordered channel, so by
      // hello.hub it is here or it is not coming (an older Central, or a frame below PAIR_PERSON_FROM, which the Central
      // pairs into the owner's profile only). One, and only before hello.hub.
      let person = null;
      let helloSeen = false;
      const approvedWord = this.role === 'node' ? 'node.approved' : local ? 'local.approved' : 'pair.approved';
      // `proto` comes right after pair.approved, before attach(): keep it for the session handler.
      const early = [];
      let confirm;
      const confirmed = new Promise((r) => (confirm = r));
      this.confirmSas = () => confirm(true);
      this.declineSas = () => confirm(false);
      const channel = await SecureChannel.create({
        session, dcs: peer.channels, role: 'S', ownRole: local ? 'local' : this.role,
        onMessage: (ch, m) => {
          if (m.t === 'hello.hub') (helloSeen = true), waits.hello.resolve(m);
          else if (m.t === 'pair.for') {
            if (!helloSeen && !person && this.role === 'device' && !local) person = m;
          }
          else if (m.t === approvedWord || m.t === 'pair.denied') waits.approved.resolve(m);
          else if (this.session?.channel === channel) this.sessionHandler(ch, m);
          else if (m.t === 'ping') channel.send('ctl', { t: 'pong', n: m.n }).catch(() => {});
          else if (m.t === 'proto') early.push([ch, m]);
        },
        onClose: (code) => {
          waits.hello.reject(new LinkError('link-fail', 'La Central cerró la conexión.'));
          waits.approved.resolve({ t: 'pair.denied', code: code || 'closed' });
          if (this.session?.channel === channel) this.sessionClose(code);
        },
      });
      // A refusal can come before hello.hub (a device the Central already knows in another person, a frame too old for
      // the person chosen): it ends the pairing at once with its own words, not with a timeout 15 s later.
      const refused = waits.approved.promise.then((m) => {
        throw new LinkError(m.t === 'pair.denied' ? m.code || 'denied' : 'protocol', m.t === 'pair.denied' ? deniedText(m.code) : 'La Central no responde.');
      });
      refused.catch(() => {});
      const hello = await Promise.race([withTimeout(waits.hello.promise, 15_000), refused]);
      const certs = await peer.certs();
      if (!(await verifyBindDigests(out.kBind, out.hh, certs.own, certs.remote, b64urlDecode(hello.bind, 32)))) {
        channel.shut('bind');
        throw new LinkError('bind-mismatch', 'Conexión no segura: se ha cancelado.');
      }
      const sel = await peer.selected();
      const near = verdict(sel);
      await channel.send('ctl', { t: 'hello', bind: b64url(await computeBindDigests(out.kBind, out.hh, certs.own, certs.remote)), near, app_ver: this.appVer, installed: !!this.device.installed, rtt: Math.round((sel?.rtt ?? 0) * 1000) });
      this.setStatus('sas');
      // A device by code (FR-054d): the owner compares this device's words at the Central before «Permitir», so the
      // device shows them while it waits; the Central computes them from our static key with the same list (hub.js).
      const deviceByCode = !!ui.byCode && this.role !== 'node' && !local;
      const ownWords = deviceByCode ? await fingerprintWords(dev.publicKey, wordsVersion(this.appVer, hubVer)) : null;
      // Every pairing names its person (spec 001 FR-073): shown before the holder's consent. It only informs the
      // screen; pair.approved decides, and must name the same person (below).
      const personShown = person ? { kind: person.kind, name: cleanName(person.name, ''), by: cleanName(person.by, '') } : null;
      if (!local) ui.onSas?.({ sas: out.sas, hubName, hubWords: words, byCode: !!ui.byCode, person: personShown, ...(deviceByCode ? { ownWords } : {}) });
      // Confirmed here by itself: the local channel's code (spec local-profiles), and a node by typed code (FR-054),
      // whose person already typed the Central's code; the Central still asks its owner for this node's 6 digits and the
      // passkey (owner, 2026-12-19). A device by code says «Vincular» itself (FR-054d), and the Central allows it by its words.
      if (local || (ui.byCode && !deviceByCode)) confirm(true);
      // «Cancelar» while waiting for the Central's «Permitir» (a device by code): tells the Central with the word it
      // already knows from the consent's «Cancelar», so it says the device cancelled rather than that the connection
      // broke. The Central then ends the window and shuts the channel; this side waits for that (3 s at most) instead of
      // shutting first: its words are opened one by one, and a close that overtook this one read as a cut connection.
      let cancelled = false;
      this.cancelPairing = () => {
        if (cancelled) return;
        cancelled = true;
        channel.send('ctl', { t: 'pair.decline' }).catch(() => {});
        const t = setTimeout(() => waits.approved.resolve({ t: 'pair.denied', code: 'cancelled' }), 3000);
        t?.unref?.();
      };
      const raced = await Promise.race([confirmed, waits.approved.promise.then((m) => ({ early: m }))]);
      if (raced?.early) throw new LinkError(raced.early.code ?? 'denied', deniedText(raced.early.code));
      if (!raced) {
        await channel.send('ctl', { t: 'pair.decline' }).catch(() => {});
        channel.shut('declined');
        throw new LinkError('profile-declined', 'Vinculación cancelada.');
      }
      await channel.send('ctl', { t: 'pair.ok' });
      this.setStatus('await-hub');
      const ap = await withTimeout(waits.approved.promise, 150_000).catch((e) => {
        if (deviceByCode) return { t: 'pair.denied', code: 'timeout' };
        throw e;
      });
      if (ap.t !== approvedWord) {
        // «Cancelar» here: however the Central ended it (its close, or nothing within 3 s), it was this side's no
        if (cancelled) throw new LinkError('cancelled', deniedText('cancelled'));
        // a device by code: whatever the reason (refused, the window closed, two minutes gone), the owner did not allow it
        const notAllowed = deviceByCode && ap.code !== 'cancelled';
        throw new LinkError(notAllowed ? 'not-allowed' : ap.code, notAllowed ? 'La Central no lo ha permitido.' : deniedText(ap.code));
      }
      // The person the holder consented to is the one this device enters as (FR-073): pair.for's, or the owner's when
      // the Central named nobody. Anything else is refused here, before a record is kept: a child's phone must never
      // enter as the owner, nor a phone shown «como Ana» as anyone else.
      if (this.role === 'device' && !local && !samePerson(ap.profile, person)) {
        channel.shut('person');
        throw new LinkError('person-mismatch', 'La Central ha intentado vincular este aparato a otra persona. Se ha cancelado: vuelve a probar desde la Central.');
      }
      await this.keepHub({ hubPub, hubName, hubVer, words, ap, psk0: out.psk0, local });
      this.attach(channel, peer, null);
      for (const [ch, m] of early.splice(0)) this.sessionHandler(ch, m);
      return this.rec;
    } catch (e) {
      hs.fail(); // a handshake cut short (timeout, refusal) drops its ephemeral keys now, not at GC (§15.1)
      peer?.close();
      conv.close();
      this.setStatus(this.rec ? 'idle' : 'none', { error: e.code });
      // Anything else (a library's or the browser's own error) is no sentence for people: the code alone, so a screen
      // shows its own fallback (userText), with the original kept as `cause` for whoever debugs it.
      throw e instanceof LinkError ? e : Object.assign(new LinkError('link-fail'), { cause: e });
    }
  }

  /**
   * What this device keeps of its Central once the Central said yes: after a pairing (pairOn) and after an invitation
   * (proto/join.js). `ap`: the approval word. `guest`: the key this device shows there, when it has a Central already and
   * enters this one as a guest: kept beside it, and the one in use stays in use.
   */
  async keepHub({ hubPub, hubName, hubVer, words, ap, psk0, local = false, guest = null }) {
    const now = this.now();
    const hubId = b64url(await sha256(hubPub));
    // Pairing again with the same Central never takes this device back to v1 (review of dd10b0b): keep the lock
    // and the v2 ids, which the Central keeps listening on (hub.js approve()). Until `proto` arrives, a locked
    // record without v2 ids knocks nowhere rather than in v1.
    const prev = this.rec?.hub_id === hubId && this.rec?.device_id === ap.device_id ? this.rec : null;
    const rec = {
      hub_static_pub: hubPub, hub_id: hubId, hub_name: cleanName(ap.hub_name, hubName), hub_words: words.join(' · '), hub_app_ver: hubVer,
      device_id: ap.device_id, gen: 0, psk: psk0, rv_ids: ap.rv_ids, from_day: ap.from_day, expires_at: ap.expires_at,
      paired_at: now, home_net: null, use_hub: !!local, far_ok: !local, tools_auto: false,
      // a node has no profile and no caps: it works for the Central and asks it for nothing; a local device has no
      // profile either (whoever sits decides) and hears the caps once someone sits
      ...(this.role === 'node' ? { profile: null, caps: null, role: 'node' } : local ? { profile: null, caps: null, local: true } : { profile: ap.profile, caps: ap.caps }),
      ...((prev?.min_ver ?? 1) >= 2 ? { min_ver: prev.min_ver } : {}),
      ...(prev?.v2 ? { v2: prev.v2 } : {}),
      ...(guest ? { guest: true, dev: guest } : {}),
    };
    if (this.others.some((r) => r.hub_id === hubId) || guest) {
      this.others = [...this.others.filter((r) => r.hub_id !== hubId), ...(guest ? [rec] : [])];
      await this.store.put('others', this.others);
    }
    if (guest) return rec;
    this.rec = rec;
    await this.store.put('hub', this.rec);
    await this.store.delete('tombstone');
    this.tomb = null;
    return this.rec;
  }

  // ------------------------------------------------------------------ its own Central, and others where it is a guest

  /** This device's own Central when it is not the one in use. */
  own() {
    return this.others.find((r) => !r.guest) ?? null;
  }

  /** Every Central this device is in, the one in use first. */
  centrals() {
    return [...(this.rec ? [this.rec] : []), ...this.others].map((r) => ({ id: r.hub_id, name: r.hub_name, words: r.hub_words, guest: !!r.guest, used: r === this.rec }));
  }

  /** «Usar esta»: the person's choice, never made by itself. The other one stays as it was. */
  async use(hubId) {
    if (this.rec?.hub_id !== hubId) await this.swap(hubId);
    await this.setUseHub(true);
  }

  /** The Central in use is `hubId` from now on. Written so that a page closed halfway loses neither. */
  async swap(hubId) {
    const next = this.others.find((r) => r.hub_id === hubId);
    if (!next) throw new LinkError('not-found', 'Esa Central ya no está en este aparato.');
    this.leaveSession('switch');
    this.others = [...this.others.filter((r) => r !== next), ...(this.rec ? [this.rec] : [])];
    this.rec = next;
    await this.store.put('others', [...this.others, next]);
    await this.store.put('hub', this.rec);
    await this.store.put('others', this.others);
    this.setStatus('idle');
  }

  /** Nothing of the Central in use goes on: neither its session nor a connection half made. */
  leaveSession(why) {
    this.turn += 1;
    this.connecting = null;
    this.fails = 0;
    this.session?.channel.shut(why);
  }

  /** Something that a guest record was still to hear (proto/join.js). */
  async patchOther(hubId, x) {
    this.others = this.others.map((r) => (r.hub_id === hubId ? { ...r, ...x } : r));
    await this.store.put('others', this.others);
  }

  /** «Olvidar» one that is not in use. */
  async forget(hubId) {
    if (this.rec?.hub_id === hubId) return this.wipe('forget');
    this.others = this.others.filter((r) => r.hub_id !== hubId);
    await this.store.put('others', this.others);
  }

  /** «“Casa de Ana” ya no te tiene como invitado» was read. */
  async goneSeen() {
    this.gone = null;
    await this.store.delete('guest-gone');
  }

  /** What an invitation says before anything is sent, and entering with it (proto/join.js). */
  async readInvite(text, o) {
    const { exp, q, other } = await readInvite(this, text, o);
    q.psk.fill(0); // only looked at: joinInvite reads it again
    return { exp, other };
  }

  joinInvite(text, ui) {
    return joinByInvite(this, text, ui);
  }

  /**
   * A device that already has a Central never pairs with another one in passing (spec 001 FR-073, invitations I-03):
   * leaving is its own step, «Olvidar esta Central». Pairing again with the same Central stays as it was (a record the
   * Central lost). Checked with the QR's or the code's hub fingerprint before any handshake frame. A node and the
   * Central's own computer keep their own rules.
   */
  async refuseOtherCentral(hfp, local) {
    if (this.role !== 'device' || local || !this.rec?.hub_static_pub || this.rec.local) return;
    const mine = await hubFingerprint(this.rec.hub_static_pub);
    if (hfp && b64url(mine) === b64url(hfp)) return;
    throw new LinkError('has-central', `Este aparato ya está en la Central "${this.rec.hub_name}". Para vincularlo con otra, primero pulsa «Olvidar esta Central».`);
  }

  /** «Usar esta Central» after comparing the fingerprint (§5.8). Starts false. Where this device is a guest, no means its own again. */
  async setUseHub(on) {
    if (!this.rec) return;
    this.rec.use_hub = !!on;
    await this.store.put('hub', this.rec);
    if (!on && this.rec.guest && this.own()) return this.swap(this.own().hub_id);
    this.setStatus(this.status);
  }

  async setFarOk(on) {
    if (!this.rec) return;
    this.rec.far_ok = !!on;
    await this.store.put('hub', this.rec);
    this.setStatus(this.status);
  }

  // ------------------------------------------------------------------ reconnection (§6.2, §14.4)

  /**
   * v2 once this hub has announced it (`proto`, SECURITY.md §15.4), v1 before: never a v2 frame to a hub that has
   * not said it speaks v2, never a v1 frame after the first v2 session (min_ver), and no fallback either way.
   */
  version() {
    return this.rec.v2 ? 2 : 1;
  }

  todayId(version = this.version()) {
    const r = version === 2 ? this.rec.v2 : this.rec;
    const i = utcDayOf(this.now()) - r.from_day;
    if (i < 0 || i >= r.rv_ids.length || this.now() > r.expires_at) return null;
    return b64urlDecode(r.rv_ids[i], 16);
  }

  /** Knock today's id. Resolves when a session is committed; rejects with a code otherwise. */
  connect() {
    if (this.connecting) return this.connecting;
    const run = this.doConnect().finally(() => this.connecting === run && (this.connecting = null));
    return (this.connecting = run);
  }

  async doConnect() {
    if (!this.rec) throw new LinkError('none', 'Sin Central');
    if (this.session) return this.session;
    const version = this.version();
    if (version < (this.rec.min_ver ?? 1)) throw new LinkError('protocol', 'record locked to a newer protocol version');
    const rvId = this.todayId(version);
    if (!rvId) {
      this.setStatus('ids-expired');
      throw new LinkError('ids-expired', `Hace mucho que no conectas con "${this.rec.hub_name}": vuelve a escanear su código.`);
    }
    const rec = this.rec;
    const { turn } = this;
    // the person chose another Central meanwhile: nothing of this one is written on the other's record
    const still = () => {
      if (this.turn !== turn) throw new LinkError('switched', 'another Central is in use');
    };
    const dev = rec.dev ?? (await this.ensureStatic());
    still();
    this.setStatus('connecting');
    let peer = null;
    let conv = null;
    let hs = null;
    try {
      await this.rvOpen();
      hs = await reconnectInitiator({ rvId, deviceStatic: dev, hubStaticPub: rec.hub_static_pub, psk: rec.psk, suite: this.suite, version });
      const ePub = await hs.localEphemeral();
      const pc = await computePc(await pcKey(rec.psk), rec.gen, ePub);
      // Every session may use our STUN, whatever far_ok an older record holds (SECURITY.md §12); ICE still prefers
      // the LAN pair at home.
      const path = 'stun';
      conv = this.rv.conversation(rvId);
      conv.send(await hs.writeMessage(encodeReconnectMsg1({ app_ver: this.appVer, gen: rec.gen, path, pc, ts: nowS(this.now()) }), { padTo: RV_FRAME }));
      const f2 = await conv.next(8000);
      still();
      let p2;
      try {
        p2 = dec(await hs.readMessage(f2, { padTo: RV_FRAME }));
      } catch {
        // A msg2 that does not authenticate: the connection fails or someone interferes (§6.5). Never «revoked».
        if (++this.fails >= MSG2_FAILS) throw new LinkError('link-fail', `No se puede conectar con "${rec.hub_name}": la conexión falla o alguien interfiere. Seguimos con el modelo de este móvil.`);
        throw new LinkError('retry', 'msg2');
      }
      this.fails = 0;
      if (p2.err?.code === 'clock') throw new LinkError('clock', 'La hora de este móvil no coincide con la de tu Central. Revisa la fecha y hora.');
      if (p2.err?.code === 'suspended') {
        this.setStatus('suspended');
        throw new LinkError('suspended', 'Tu Central ha suspendido este aparato.');
      }
      checkCompact(p2.offer, { lanOnly: path === 'lan' });
      const session = hs.session;
      peer = await this.rtc.createPeer({ iceServers: path === 'stun' ? STUN : [], lanOnly: path === 'lan' });
      const answer = await peer.accept(p2.offer);
      conv.send(await sealFrame(session.send, enc({ answer })));
      await openFrame(session.recv, await conv.next(8000));
      conv.close();
      const out = await reconnectOutputs(session);
      await peer.opened(12_000);
      const waits = { hello: deferred() };
      let early = [];
      // By this very channel: with another Central in use meanwhile, neither its words nor its end are that one's.
      let channel = null;
      const live = () => !!channel && this.session?.channel === channel;
      channel = await SecureChannel.create({
        session, dcs: peer.channels, role: 'S', ownRole: this.chanRole,
        onMessage: (ch, m) => (m.t === 'hello.hub' ? waits.hello.resolve(m) : live() ? this.sessionHandler(ch, m) : early.push([ch, m])),
        onClose: (code) => {
          waits.hello.reject(new LinkError('hub-gone', 'closed'));
          if (live()) this.sessionClose(code);
        },
      });
      const hello = await withTimeout(waits.hello.promise, 10_000);
      const certs = await peer.certs();
      if (!(await verifyBindDigests(out.kBind, out.hh, certs.own, certs.remote, b64urlDecode(hello.bind, 32)))) {
        channel.shut('bind');
        throw new LinkError('bind-mismatch', 'posible intermediario');
      }
      still();
      await this.syncWords(hello.app_ver);
      still();
      if (version > (this.rec.min_ver ?? 1)) {
        // Key confirmation passed on a v2 session: from now on this hub only ever gets v2 from us (§15.4).
        this.rec = { ...this.rec, min_ver: version };
        await this.store.put('hub', this.rec);
      }
      const sel = await peer.selected();
      await channel.send('ctl', { t: 'hello', bind: b64url(await computeBindDigests(out.kBind, out.hh, certs.own, certs.remote)), near: verdict(sel), app_ver: this.appVer, installed: !!this.device.installed, rtt: Math.round((sel?.rtt ?? 0) * 1000) });
      still();
      this.attach(channel, peer, out.x);
      for (const [ch, m] of early) this.sessionHandler(ch, m);
      early = [];
      return this.session;
    } catch (e) {
      hs?.fail(); // e.g. no msg2 within 8 s: the ML-KEM seed and dk go now, not at GC (§15.1)
      conv?.close();
      peer?.close();
      if (!this.session && this.turn === turn) this.setStatus(this.status === 'suspended' ? 'suspended' : e.code === 'ids-expired' ? 'ids-expired' : e.code === 'link-fail' ? 'link-fail' : 'away', { error: e.code });
      throw e instanceof LinkError ? e : new LinkError(e?.code === 'away' || e?.code === 'timeout' || e?.code === 'rv-down' ? 'away' : 'hub-gone', e?.message ?? String(e));
    }
  }

  attach(channel, peer, x) {
    const sess = { channel, peer, x, lastPing: this.now(), state: 'committed' };
    this.session = sess;
    this.okPings = 0;
    // A session closed while a word was being handled (its answer, as ratchet.ack, finds the channel shut) is the end of
    // that session, already handled by onClose: not an error left unhandled. Anything else stays an error.
    this.sessionHandler = (ch, m) => {
      const r = this.onMessage(sess, ch, m);
      r?.catch?.((e) => {
        if (e?.code !== 'closed') throw e;
      });
      return r;
    };
    this.sessionClose = (code) => this.onClose(sess, code);
    peer.onclose = () => channel.shut('transport');
    sess.watch = setInterval(() => {
      if (this.now() - sess.lastPing > PING_MS * PING_MISSES) channel.shut('away');
    }, PING_MS);
    this.setStatus('online');
  }

  onClose(sess, code) {
    clearInterval(sess.watch);
    sess.x?.fill(0);
    if (this.session !== sess) return;
    this.session = null;
    this.sessionHandler = null;
    this.sessionClose = null;
    for (const c of [...this.pending.values(), ...this.jobs.values()]) c.fail(new LinkError('hub-gone', 'Se perdió la conexión con tu Central'));
    this.pending.clear();
    this.jobs.clear();
    this.offers.clear();
    this.seatAsks.clear(); // an ask belongs to the session it came in
    if (this.seat) {
      this.seat = null;
      this.onEvent({ type: 'who', state: 'out', why: 'gone' });
    }
    if (this.rec?.local && this.rec.caps) {
      this.rec = { ...this.rec, caps: null };
      this.store.put('hub', this.rec).catch(() => {});
    }
    if (this.status === 'online') this.setStatus('away', { code });
  }

  async onMessage(sess, ch, m) {
    if (ch === 'ctl') {
      switch (m.t) {
        case 'ping':
          sess.lastPing = this.now();
          this.okPings += 1;
          this.onEvent({ type: 'ping', okPings: this.okPings });
          return sess.channel.send('ctl', { t: 'pong', n: m.n }).catch(() => {});
        case 'pong':
          return;
        case 'ratchet.commit': {
          // Persist the new generation BEFORE acknowledging (§6.4 step 2).
          if (!sess.x) return sess.channel.shut('protocol');
          const { rec, ack } = await ratchet.satApplyCommit({ gen: this.rec.gen, psk: this.rec.psk }, m.gen, sess.x);
          if (this.session !== sess) return; // not acknowledged: the Central still takes the keys of before
          sess.x.fill(0);
          sess.x = null;
          this.rec = { ...this.rec, gen: rec.gen, psk: rec.psk };
          await this.store.put('hub', this.rec);
          return sess.channel.send('ctl', { t: 'ratchet.ack', gen: ack.gen });
        }
        case 'rv.ids':
          this.rec = { ...this.rec, rv_ids: m.rv_ids, from_day: m.from_day, expires_at: m.expires_at };
          return this.store.put('hub', this.rec);
        case 'proto':
          // The hub speaks v2 (§15.4); these are this device's v2 mailbox ids. The next reconnection uses them.
          this.rec = { ...this.rec, v2: { rv_ids: m.rv_ids, from_day: m.from_day, expires_at: m.expires_at } };
          return this.store.put('hub', this.rec);
        case 'caps':
          this.rec = { ...this.rec, caps: m.caps };
          await this.store.put('hub', this.rec);
          return this.setStatus(this.status);
        case 'superseded':
          await sess.channel.send('ctl', { t: 'superseded.ack' }).catch(() => {});
          // another tab took this device: its seat token is not this tab's to keep (spec local-profiles FR-026)
          if (this.rec?.local) await this.seatStore.delete();
          return sess.channel.shut('superseded');
        case 'dev.revoked':
          // Authenticated, in a live session: wipe the record (§6.8).
          await this.wipe('revoked');
          return sess.channel.shut('revoked');
        case 'dev.suspended':
          this.setStatus('suspended');
          return sess.channel.shut('suspended');
        case 'profile.offer':
          // where this device is a guest it is never a child's (childHere): that Central hears no, and nobody is asked
          if (this.rec?.guest && m.profile.kind === 'child') return sess.channel.send('ctl', { t: 'profile.answer', offer: m.offer, ok: false });
          // §21.2: the frame shows whose this device would be; only the holder's tap answers (answerOffer).
          this.offers.set(m.offer, m.profile);
          return this.onEvent({ type: 'profile-offer', offer: m.offer, profile: { name: m.profile.name, kind: m.profile.kind } });
        // spec local-profiles FR-132, FR-133: someone at the Central's computer asks to enter as this device's person
        case 'seat.ask':
          this.seatAsks.set(m.ask, { computer: m.computer, exp: m.exp });
          return this.onEvent({ type: 'seat-ask', ask: m.ask, computer: m.computer, exp: m.exp });
        case 'seat.done':
          this.seatAsks.delete(m.ask);
          return this.onEvent({ type: 'seat-done', ask: m.ask });
        case 'policy.changed':
          return this.onEvent({ type: 'policy-changed' });
        // spec local-profiles: someone sat at the shared computer, or their seat ended
        case 'who.in':
          this.seat = { ...m.profile };
          await this.seatStore.set(m.token);
          return this.onEvent({ type: 'who', state: 'in', profile: { ...m.profile }, ...(m.auto ? { auto: true } : {}), ...(m.people ? { people: m.people.map((x) => ({ ...x })) } : {}) });
        case 'who.out':
          this.seat = null;
          await this.seatStore.delete();
          // what the Central offered was for that person: nothing shows until someone sits again (b8's review)
          this.rec = { ...this.rec, caps: null };
          await this.store.put('hub', this.rec);
          return this.onEvent({ type: 'who', state: 'out', why: m.why });
        case 'bye':
          return sess.channel.shut('bye');
        default:
          // a node's own words (node.pause, node.resume) go to the node; anything else breaks the protocol
          if (this.onWord && NODE_WORDS.ctl.includes(m.t)) return this.onWord(ch, m);
          return sess.channel.shut('protocol');
      }
    }
    if (ch === 'rpc') {
      // work.* carry `wid`, not a call of ours: the node handles them
      if (this.onWord && NODE_WORDS.rpc.includes(m.t)) return this.onWord(ch, m);
      if (this.role === 'device' && (this.house.heard(m) || this.people.heard(m))) return;
      const call = m.cid ? this.pending.get(m.cid) : this.jobs.get(m.job ?? m.tid);
      if (!call) return;
      switch (m.t) {
        case 'llm.ack':
          this.pending.delete(m.cid);
          call.job = m.job;
          this.jobs.set(m.job, call);
          if (call.abortWanted) sess.channel.send('rpc', { t: 'llm.abort', job: m.job }).catch(() => {});
          return;
        case 'llm.prefill':
          return call.onPrefill?.(m.phase);
        case 'llm.tok':
          if (m.seq !== call.seq) return sess.channel.shut('protocol');
          call.seq += 1;
          call.partial += m.text;
          return call.onTok?.(m.text);
        case 'llm.end':
          this.jobs.delete(m.job);
          return call.done({ answer: m.answer, tokens: m.tokens, ...(m.filtered ? { filtered: true } : {}) });
        case 'llm.err':
          this.pending.delete(m.cid);
          this.jobs.delete(m.job);
          return call.fail(Object.assign(new LinkError(m.code === 'context-full' ? 'context-full' : m.code, m.message), { promptTokens: m.promptTokens, contextTokens: m.contextTokens, answerTokens: m.answerTokens, ...(m.resume ? { resume: m.resume } : {}) }));
        case 'policy.cur':
        case 'kids.usage.ok':
        case 'who.ticketed':
          this.pending.delete(m.cid);
          return call.done(m);
        case 'kids.err':
          this.pending.delete(m.cid);
          return call.fail(new LinkError(m.code, m.message));
        case 'task.ack':
          this.pending.delete(m.cid);
          call.tid = m.tid;
          this.jobs.set(m.tid, call);
          if (call.abortWanted) sess.channel.send('rpc', { t: 'task.cancel', tid: m.tid }).catch(() => {});
          return;
        case 'task.progress':
          return call.onProgress?.({ step: m.step, steps: m.steps });
        case 'task.part': {
          if (m.seq !== call.parts.length) return sess.channel.shut('protocol');
          const part = b64urlDecode(m.data);
          call.size += part.length;
          if (call.size > MAX_RESULT) {
            this.jobs.delete(m.tid);
            sess.channel.send('rpc', { t: 'task.cancel', tid: m.tid }).catch(() => {});
            return call.fail(new LinkError('bad-result', 'El dibujo no ha llegado bien.'));
          }
          call.parts.push(part);
          return;
        }
        case 'task.end': {
          this.jobs.delete(m.tid);
          const bytes = new Uint8Array(call.size);
          let off = 0;
          for (const p of call.parts) (bytes.set(p, off), (off += p.length));
          call.parts = [];
          if (bytes.length !== m.size || !resultOk(bytes, m.mime, m.width, m.height) || (m.mime === 'image/png' && bytes.length > MAX_PICTURE) || b64url(await sha256(bytes)) !== m.sha256) {
            return call.fail(new LinkError('bad-result', 'El dibujo no ha llegado bien.'));
          }
          return call.done({ mime: m.mime, bytes, width: m.width, height: m.height });
        }
        case 'task.err':
          this.pending.delete(m.cid);
          this.jobs.delete(m.tid);
          return call.fail(Object.assign(new LinkError(m.code, m.message), m.resume ? { resume: m.resume } : {}));
      }
    }
  }

  /**
   * Node only: send one of the node's words on the live session (node.state, work.*). The channel checks it against
   * the node's row (ROLE_WORDS). A phone has no such door: what it sends goes through its own calls.
   */
  send(ch, m) {
    if (this.role !== 'node') return Promise.reject(new LinkError('protocol', 'send() is for a node'));
    const sess = this.session;
    if (!sess) return Promise.reject(new LinkError('hub-gone', 'Tu Central no está conectada.'));
    return sess.channel.send(ch, m);
  }

  /** One request/answer RPC by `cid` (kids control plane: no prompt content). */
  rpcCall(m) {
    const sess = this.session;
    if (!sess) return Promise.reject(new LinkError('hub-gone', 'Tu Central no está conectada.'));
    return new Promise((resolve, reject) => {
      const cid = this.cid++;
      this.pending.set(cid, { done: resolve, fail: reject });
      sess.channel.send('rpc', { ...m, cid }).catch((e) => {
        this.pending.delete(cid);
        reject(new LinkError('hub-gone', e.message));
      });
    });
  }

  /**
   * Whether this device was made a child's by somebody holding it: paired or invited as a child's, a «Sí» to the offer of
   * a child's profile here, or a child seated at the shared computer. A Central's rules for children are asked for and
   * taken only then (the frame): one where this device is a guest, or an adult's, says nothing about it, or its owner
   * could lock somebody else's phone with an exit code of theirs (review of 2026-12-28).
   */
  childHere() {
    if (this.rec?.local) return this.seat?.kind === 'child';
    if (!this.rec || this.rec.guest) return false;
    return this.rec.child ?? this.rec.profile?.kind === 'child';
  }

  /**
   * Child devices (§27.2): the signed policy and the Central's policy_pub, for core/policy-verify.js, and what the
   * kids screens show (child: {name, avatar, age_band}, family: [{label, avatar}]), which are not rules.
   */
  async kidsPolicy() {
    // answered at once by a Central that has this session; never a wait without end
    const r = await withTimeout(this.rpcCall({ t: 'policy.get' }), 15_000);
    return { policy: r.policy, sig: r.sig, pub: r.pub, child: r.child, family: r.family };
  }

  /** A local device: a ticket naming this session, for the local page to hand back over the local channel (FR-022). */
  async ticket() {
    if (!this.rec?.local) throw new LinkError('protocol', 'not a local device');
    // never waits for ever: with no answer the frame covers the chat («Abre la Central») instead of a picker that never comes
    const r = await withTimeout(this.rpcCall({ t: 'who.ticket' }), 10_000);
    return { ticket: r.ticket, exp: r.exp };
  }

  /** The seat token kept for this tab, for a resume after a reload (FR-026), or null. */
  seatToken() {
    return this.rec?.local ? this.seatStore.get() : null;
  }

  /** Input in the chat, at most once a minute (FR-029). */
  here() {
    const sess = this.session;
    if (!this.rec?.local || !sess || !this.seat) return;
    sess.channel.send('ctl', { t: 'who.here' }).catch(() => {});
  }

  /** «Cambiar de persona» for an owner or an adult; a child's goes through the local page (FR-061). */
  async leave() {
    const sess = this.session;
    if (!this.rec?.local || !sess) return;
    await sess.channel.send('ctl', { t: 'who.leave' });
  }

  /** The holder's answer to a profile offer (§21.2). Only offers this session received; each answered once. */
  async answerOffer(offer, ok) {
    const sess = this.session;
    const whose = this.offers.get(offer);
    if (!whose) throw new LinkError('not-found', 'Esa propuesta ya no está.');
    this.offers.delete(offer);
    if (!sess) throw new LinkError('hub-gone', 'Tu Central no está conectada.');
    if (ok) {
      // written before the answer goes: the rules may arrive as soon as the Central hears it
      this.rec = { ...this.rec, child: whose.kind === 'child' };
      await this.store.put('hub', this.rec);
    }
    await sess.channel.send('ctl', { t: 'profile.answer', offer, ok: !!ok });
  }

  /**
   * The answer to an ask to enter the Central's computer (spec local-profiles FR-133): the two digits the computer
   * shows, or null for «No soy yo». Only asks this session received, each answered once.
   */
  async answerSeat(ask, code) {
    const sess = this.session;
    if (!this.seatAsks.has(ask)) throw new LinkError('not-found', 'Esa petición ya no está.');
    if (code !== null && !/^\d{2}$/.test(String(code))) throw new LinkError('range', 'Escribe las dos cifras.');
    this.seatAsks.delete(ask);
    if (!sess) throw new LinkError('hub-gone', 'Tu Central no está conectada.');
    await sess.channel.send('ctl', { t: 'seat.answer', ask, code: code === null ? null : String(code) });
  }

  /**
   * A picture made by the Central (§10.4 subset): `{task: 'text-to-image', prompt, tool?, seed?, quick?}` or, from a
   * photo, `{task: 'image-to-image', style, image: {mime, bytes}, tool?}` (a JPEG or PNG of at most 1024 px a side and
   * 2 MiB, read here from its header, sent in parts right after the request) →
   * `{mime: 'image/png', bytes, width, height}`. The bytes are checked here before anyone sees them: PNG signature,
   * IHDR within 2048 px and equal to what the Central declared, size ≤ 8 MiB, sha256. Rejects with LinkError codes
   * scope, policy, schedule (+resume), daily-limit, filtered, unavailable, busy, hub-gone, internal, bad-result, or an
   * AbortError when `signal` stops it (the Central is told).
   */
  async task(req, { onProgress, signal } = {}) {
    if (!this.rec?.use_hub) throw new LinkError('use-hub-off', 'La Central no está activada en este aparato.');
    let input = null;
    let photo = null;
    if (PHOTO_TASKS.includes(req.task)) {
      photo = req.image?.bytes instanceof Uint8Array ? req.image.bytes : null;
      const shape = photo && photo.length <= MAX_PHOTO ? photoShape(photo) : null;
      if (!shape || shape.mime !== req.image.mime) throw new LinkError('photo', 'La foto tiene que ser JPEG o PNG, de 1024 px de lado y 2 MB como mucho.');
      if (req.task === 'image-to-image' && !PHOTO_STYLES.includes(req.style)) throw new LinkError('photo', 'Ese estilo no existe.');
      if (req.task === 'image-to-video' && req.move != null && !VIDEO_MOVES.includes(req.move)) throw new LinkError('photo', 'Ese movimiento no existe.');
      input = { mime: shape.mime, size: photo.length, sha256: b64url(await sha256(photo)), width: shape.width, height: shape.height };
    }
    const sess = this.session;
    if (!sess) throw new LinkError('hub-gone', 'Tu Central no está conectada.');
    return new Promise((resolve, reject) => {
      const cid = this.cid++;
      const call = {
        cid, parts: [], size: 0, onProgress,
        done: (v) => (cleanup(), resolve(v)),
        fail: (e) => (cleanup(), reject(e)),
      };
      const onAbort = () => {
        if (call.tid) sess.channel.send('rpc', { t: 'task.cancel', tid: call.tid }).catch(() => {});
        else call.abortWanted = true;
        this.pending.delete(cid);
        if (call.tid) this.jobs.delete(call.tid);
        call.fail(Object.assign(new Error('stopped'), { name: 'AbortError', code: 'aborted' }));
      };
      const cleanup = () => signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) return onAbort();
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(cid, call);
      const run = {
        t: 'task.run', cid, task: req.task, prompt: String(req.prompt ?? '').slice(0, 1000), ...(req.tool ? { tool: req.tool } : {}), ...(Number.isSafeInteger(req.seed) ? { seed: req.seed } : {}),
        ...(req.quick === true && req.task === 'text-to-image' ? { quick: true } : {}), ...(input ? { input } : {}),
        ...(req.task === 'image-to-image' ? { style: req.style } : {}), ...(req.task === 'image-to-video' && req.move ? { move: req.move } : {}),
      };
      (async () => {
        await sess.channel.send('rpc', run);
        // the photo right behind its request, in parts the Central reassembles and checks against `input`
        if (photo) for (let off = 0, seq = 0; off < photo.length; off += PHOTO_PART, seq++) await sess.channel.send('rpc', { t: 'task.in', cid, seq, data: b64url(photo.subarray(off, off + PHOTO_PART)) });
      })().catch((e) => {
          this.pending.delete(cid);
          call.fail(new LinkError('hub-gone', e.message));
        });
    });
  }

  /** Child devices (§27.3): report offline usage and exit-code failures; returns the Central's view of today. */
  async kidsUsage({ days, exit_fails = 0 }) {
    const { t: _t, cid: _c, ...rest } = await this.rpcCall({ t: 'kids.usage', days, exit_fails });
    return rest;
  }

  /**
   * One remote text turn (§10.3). Never sent before use_hub. Rejects with
   * LinkError codes: busy, model-missing, too-long, context-full, hub-gone,
   * suspended, scope, aborted (as AbortError with .partial).
   */
  llm(req, { onTok, onPrefill, signal } = {}) {
    if (!this.rec?.use_hub) return Promise.reject(new LinkError('use-hub-off', 'La Central no está activada en este aparato.'));
    const sess = this.session;
    if (!sess) return Promise.reject(new LinkError('hub-gone', 'Tu Central no está conectada.'));
    return new Promise((resolve, reject) => {
      const cid = this.cid++;
      const call = {
        cid, seq: 0, partial: '', onTok, onPrefill,
        done: (v) => (cleanup(), resolve(v)),
        fail: (e) => (cleanup(), reject(Object.assign(e, { partial: call.partial }))),
      };
      const onAbort = () => {
        if (call.job) sess.channel.send('rpc', { t: 'llm.abort', job: call.job }).catch(() => {});
        else call.abortWanted = true;
        this.pending.delete(cid);
        if (call.job) this.jobs.delete(call.job);
        call.fail(Object.assign(new Error('stopped'), { name: 'AbortError', code: 'aborted' }));
      };
      const cleanup = () => signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) return onAbort();
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(cid, call);
      sess.channel
        .send('rpc', { t: 'llm.start', cid, model: req.model, system: req.system ?? '', history: req.history, sampling: { reason: req.reason ?? null }, maxTokens: req.maxTokens ?? 3000, ...(req.ifFull ? { ifFull: req.ifFull } : {}), ...(req.tool ? { tool: req.tool } : {}) })
        .catch((e) => {
          this.pending.delete(cid);
          call.fail(new LinkError('hub-gone', e.message));
        });
    });
  }

  /** Phone «Desvincular» (§6.8): tell the hub if reachable (F1: no message), always wipe. */
  async wipe(why = 'forget') {
    this.leaveSession('forget');
    const was = this.rec;
    const own = was?.guest ? this.own() : null;
    if (own) {
      // a guest no more: its own Central is the one in use again. Never the reverse: without its own, the person chooses
      this.others = this.others.filter((r) => r !== own);
      this.rec = own;
      await this.store.put('hub', this.rec);
      await this.store.put('others', this.others);
    } else {
      this.rec = null;
      await this.store.delete('hub');
    }
    if (why === 'revoked' && own) {
      this.gone = { name: was.hub_name };
      await this.store.put('guest-gone', this.gone);
    } else if (why === 'revoked') {
      this.tomb = { at: this.now(), why };
      await this.store.put('tombstone', this.tomb);
    }
    this.setStatus(own ? 'idle' : 'none', { why });
  }

  close() {
    this.session?.channel.shut('close');
    this.rv?.close();
  }
}

const MAX_PICTURE = 8 * 1024 * 1024;

/**
 * What the Central offers besides text, as the frame's summary says it (2026-12-05, the kids suite): draw (a picture
 * from words), photo (a photo made into a picture), cutout (the background taken out), video (a photo in 3D, moving).
 * Tasks it does not know are ignored.
 */
function mediaFlags(media) {
  const has = (t) => !!media?.some((m) => m.task === t && m.fits);
  return { draw: has('text-to-image'), photo: has('image-to-image'), cutout: has('cutout'), video: has('image-to-video') };
}

/** A result's bytes are what the Central says they are: a PNG's IHDR, an MP4's «ftyp» box, a WebM's EBML header. */
function resultOk(bytes, mime, width, height) {
  if (mime === 'image/png') {
    const s = pngShape(bytes);
    return !!s && s.width === width && s.height === height;
  }
  if (mime === 'video/mp4') return bytes.length > 12 && String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]) === 'ftyp';
  if (mime === 'video/webm') return bytes.length > 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
  return false;
}
const PHOTO_PART = 192 * 1024; // a photo travels to the Central in parts of this size (task.in)
const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** {width, height} of a PNG whose first chunk is a well-formed IHDR within 2048 px, else null. Nothing is decoded. */
export function pngShape(b) {
  if (!(b instanceof Uint8Array) || b.length < 33 || b.length > MAX_PICTURE) return null;
  for (let i = 0; i < 8; i++) if (b[i] !== PNG_SIG[i]) return null;
  const u32 = (o) => ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3];
  if (u32(8) !== 13 || String.fromCharCode(b[12], b[13], b[14], b[15]) !== 'IHDR') return null;
  const width = u32(16), height = u32(20);
  if (width < 1 || height < 1 || width > 2048 || height > 2048) return null;
  return { width, height };
}

function deniedText(code) {
  return (
    {
      // spec 001 FR-073: this frame is older than what the Central needs to pair this person
      update: 'Esta Central necesita una versión más nueva de Elffuss en este aparato. Cierra Elffuss del todo, vuelve a abrirlo y prueba otra vez.',
      // spec 001 FR-073: the person chosen at the Central is gone or changed since the window opened
      'no-person': 'La persona elegida en la Central ya no está. Vuelve a empezar desde la Central.',
      // a child's profile, from an app that is not for children (Claw, Code)
      'kids-app': 'Esta app no es para niños. Vincula el aparato desde Elffuss.',
      // a device the Central already has, in another person
      'known-device': 'Este aparato ya está en esta Central.',
      'sas-mismatch': 'El código no coincide. Pide uno nuevo en la Central.',
      // Only a Central page opened before the any-network release still sends it.
      'not-near': 'Tu Central lleva una versión antigua que solo vincula en la misma wifi. Recarga la Central en el ordenador y vuelve a probar.',
      crowd: 'Alguien más ha escaneado el código. Por seguridad se ha cancelado.',
      'window-closed': 'La Central cerró la vinculación.',
      cancelled: 'Vinculación cancelada.',
    }[code] ?? 'La Central no ha aprobado la vinculación.'
  );
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((a, b) => ((resolve = a), (reject = b)));
  promise.catch(() => {});
  return { promise, resolve, reject };
}

function withTimeout(p, ms) {
  let t;
  return Promise.race([p, new Promise((_, reject) => (t = setTimeout(() => reject(new LinkError('timeout', 'timeout')), ms)))]).finally(() => clearTimeout(t));
}

/** A seat token kept in memory only (tests, and any embedder that gives no sessionStorage). */
function memorySeatStore() {
  let v = null;
  return { get: () => v, set: (t) => void (v = t), delete: () => void (v = null) };
}
