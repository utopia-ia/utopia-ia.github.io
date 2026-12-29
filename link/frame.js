// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// link.elffuss.com/frame: the satellite inside an Elffuss product (spec §2.1,
// §4.5, §5.3, §25). It owns the device key, the Central's record and the
// connection; the product page gets only the narrow `lnk` postMessage RPC
// below (exact origins, closed messages, size caps). The scanner, the SAS and
// «Usar esta Central» are drawn here, in this origin, never by the product.

import { MemoryKeyStore, checkSupport, openIdbKeyStore } from './lib/core/keys.js';
import { PolicyStore } from './lib/core/policy-verify.js';
import { ExitLock } from './lib/core/kids-exit.js';
import { b64urlDecode, userText } from './lib/core/bytes.js';
import { foldDigits } from './lib/core/paircode.js';
import { Satellite } from './lib/proto/sat.js';
import { INVITE_FROM, SUITE, appVerAtLeast, cleanName } from './lib/proto/common.js';
import { MAX_PHOTO, PHOTO_STYLES, PHOTO_TASKS, VIDEO_MOVES } from './lib/proto/schemas.js';
import { RvClient } from './lib/transport/rv-client.js';
import { browserRtc } from './lib/transport/rtc.js';
import { createJoin, takeHandoff } from './join.js';
import { createHouse } from './people.js';
import * as passkey from './passkey.js';
import { scanQr } from './scan.js';
import { $, el } from './shared/dom.js';

const RV_URL = 'wss://rv.elffuss.com/';
const PRODUCTS = ['https://elffuss.com', 'https://claw.elffuss.com', 'https://code.elffuss.com'];
// The preview of elffuss.com, for tests on real phones before a release. Only as its own same-origin frame
// (pre.elffuss.com/link/frame.html, its own storage): link.elffuss.com/frame never takes it as an embedder.
const PREVIEW = 'https://pre.elffuss.com';
const root = $('#root');

// Framed only, by exactly one product origin (§4.5). Without ancestorOrigins (Firefox) the origin
// cannot be verified, and this frame refuses to work.
if (window.top === window) {
  root.textContent = 'Esta página solo funciona dentro de Elffuss.';
  throw new Error('top-level');
}
const ancestors = location.ancestorOrigins;
const PARENT = ancestors && ancestors.length === 1 && (PRODUCTS.includes(ancestors[0]) || (ancestors[0] === PREVIEW && location.origin === PREVIEW)) ? ancestors[0] : null;
if (!PARENT) {
  root.textContent = 'Un producto de Elffuss (origen no verificable).';
  throw new Error('unverifiable embedder');
}

// On the product's own origin (elffuss.com/link/, 2026-12-03) the product cannot tell this frame's messages by
// event.source: WebKit and Chromium may give a message posted from a promise or a timer callback the PARENT as its
// source (tests/link-e2e.mjs: llm.end arrived «from» the chat, was dropped, and the turn never ended). There the
// product gives this frame a channel id in its address (#ch=…), and every message carries it.
const CH = /^#ch=([A-Za-z0-9-]{16,64})$/.exec(location.hash)?.[1] ?? null;
const post = (m) => window.parent.postMessage({ ns: 'lnk', v: 1, ...(CH ? { ch: CH } : {}), ...m }, PARENT);
const state = { installed: false, view: 'hidden', lang: 'es', retry: 0, retryTimer: null, calls: new Map(), offer: null, exited: false, who: false, person: null };

const support = await checkSupport(SUITE);
if (!support.ok) {
  post({ t: 'status', status: 'unsupported', hub: null });
  root.textContent = 'Este navegador no es compatible con la vinculación.';
  throw new Error('unsupported');
}

function platform() {
  const ua = navigator.userAgent;
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'iPadOS';
  if (/iPhone/.test(ua)) return 'iOS';
  if (/Android/.test(ua)) return 'Android';
  if (/Mac OS X/.test(ua)) return 'macOS';
  if (/Windows/.test(ua)) return 'Windows';
  return 'Linux';
}
const DEFAULT_NAME = { iOS: 'iPhone', iPadOS: 'iPad', Android: 'Móvil Android', macOS: 'Mac', Windows: 'PC', Linux: 'Ordenador' }[platform()];
// A computer can be the Central itself (central.elffuss.com, its own tab) or a satellite of another one.
const COMPUTER = ['macOS', 'Windows', 'Linux'].includes(platform());
const CENTRAL_URL = 'https://central.elffuss.com/';
// What the frame itself sees of «installed» (§25.2): a same-site frame may or may not see display-mode.
const ownInstalled = () => navigator.standalone === true || !matchMedia('(display-mode: browser)').matches;

// Kids (§27): opened before the satellite, whose events read it.
const kidsDisk = await openIdbKeyStore('elffuss-link-kids', 'kids');
// On the Central's own computer (spec local-profiles FR-060) a child's rules live in memory only, for that seat: a kept
// copy would hold the whole computer in kids mode. Chosen once the record is known (below).
let kidsStore = kidsDisk;
const kids = { rec: (await kidsStore.get('rec')) ?? null, policy: null, lock: null };
if (kids.rec) kids.policy = await PolicyStore.open({ store: kidsStore, profileId: kids.rec.profile_id });

let sat = null;
// A test run may say which frame version this is (a frame at PAIR_PERSON_FROM before the release sets it); a release
// carries no such line (deploy/build.mjs --release).
const satVer = {};
if (globalThis.__LINK_TEST__ === true) satVer.appVer = typeof globalThis.__LINK_APP_VER__ === 'string' ? globalThis.__LINK_APP_VER__ : undefined;
sat = await Satellite.open({
  ...satVer,
  store: await openIdbKeyStore('elffuss-link', 'keys'),
  rv: () => new RvClient(RV_URL),
  rtc: browserRtc(),
  device: { name: DEFAULT_NAME, platform: platform(), app: new URL(PARENT).host, installed: false },
  // a local device's seat token: this tab only (spec local-profiles FR-026)
  seatStore: seatStore(),
  onEvent: (ev) => {
    if (!sat) return; // the first status comes from inside open(): posted below once `sat` exists
    if (ev.type === 'status') {
      postStatus();
postKids();
      if (state.view !== 'hidden' && !state.busy) render();
      if (ev.status === 'away' || ev.status === 'idle') scheduleRetry();
      join.changed();
    }
    if (ev.type === 'ping') post({ t: 'pings', okPings: ev.okPings });
    if (ev.type === 'ping' && ev.okPings === 1) kidsRefresh();
    if (ev.type === 'status' && ev.status === 'online') kidsRefresh();
    // A revocation does NOT take a child's device out of kids mode (security review, 2026-12-07): it keeps its rules
    // and its exit code, and only the parents' exit code («Sacar del modo niños») ends it. Unlinking at the Central,
    // by mistake or by someone at the computer, must never unlock a child's device.
    if (ev.type === 'policy-changed') kidsRefresh();
    if (ev.type === 'profile-offer') showOffer(ev);
    // spec local-profiles FR-132, FR-133: someone at the Central's computer asks to enter as this device's person
    if (ev.type === 'seat-ask') showSeatAsk(ev);
    if (ev.type === 'seat-done' && state.seatAsk?.ask === ev.ask) {
      state.seatAsk = null;
      if (state.view === 'seat') close();
    }
    if (ev.type === 'who') onWho(ev);
    // an invitation made on this phone (people.js): somebody waits to be let in, or it ended
    if (ev.type === 'invite-ask' && mayRunHouse()) house.ask(ev);
    if (ev.type === 'invite-ended' && mayRunHouse()) house.ended(ev);
    // this person's messages, at their Central (contracts/central-home.md): the frame carries them, sealed as they came
    if (ev.type === 'people-ev' && mayPeople()) post({ t: 'people.ev', b: ev.b });
    if (ev.type === 'people-lost' && mayPeople()) post({ t: 'people.lost', id: ev.id, how: ev.how });
    if (ev.type === 'people-meet' && mayPeople()) post({ t: 'people.meet', id: ev.id, link: ev.link, name: ev.name, central: ev.central, hid: ev.hid });
    if (ev.type === 'status' && sat?.rec?.local) localStatus();
  },
});
if (sat.rec?.local) kidsStore = new MemoryKeyStore();
// Invitations by link (contracts/invite.md): entering a Central with one (join.js), and, on the owner's phone, inviting
// and letting in (people.js). Only once this frame says a version that has them, as the Central answers no older one.
const invitesKnown = () => appVerAtLeast(sat.appVer, INVITE_FROM);
const mayRunHouse = () => invitesKnown() && !kids.rec && !sat.rec?.local;
const mayPeople = () => !kids.rec && !sat.rec?.local && sat.people.can;
// What the chat around this frame does for somebody who connects their Central with that of whoever invited them
// (join.js): their name in it, and a contact invitation. Asked over the same channel as everything else; the answer is
// only a name or that link. `linked`: that contact's messages may go from Central to Central.
const contact = {
  asked: new Map(),
  n: 1,
  can: () => state.contact === true && !kids.rec && !sat.rec?.local,
  ask(op, x = {}) {
    return new Promise((resolve, reject) => {
      const rid = contact.n++;
      const timer = setTimeout(() => (contact.asked.delete(rid), reject(new Error('timeout'))), 30_000);
      contact.asked.set(rid, (m) => (clearTimeout(timer), contact.asked.delete(rid), m.ok === true ? resolve(m) : reject(new Error('contact'))));
      post({ t: 'contact', rid, op, ...x });
    });
  },
  name: async () => cleanName((await contact.ask('name')).name, '').slice(0, 32),
  async make({ name }) {
    const { link } = await contact.ask('make', { name });
    if (typeof link !== 'string' || link.length > 128) throw new Error('contact');
    return link;
  },
  drop: (link) => void contact.ask('drop', { link }).catch(() => {}),
  linked: ({ link, hid, central }) => void contact.ask('linked', { link, hid, central }).catch(() => {}),
};
const join = createJoin({ sat, frame, state, defaultName: DEFAULT_NAME, start: render, close, done: afterJoined, contact, passkey, use: useCentral });
const house = createHouse({ sat, frame, state, post, panel: () => ((state.view = 'scan'), render()), hide: close });
navigator.storage?.persist?.().catch(() => {});

function postStatus() {
  const s = sat.summary();
  post({ t: 'status', status: sat.status, hub: s.hub, tomb: !!sat.tomb, people: mayPeople() });
}

// ------------------------------------------------------------------ connection (§12.2: only when use_hub, at open and on foreground)

function scheduleRetry() {
  clearTimeout(state.retryTimer);
  if (!sat.rec?.use_hub || document.visibilityState !== 'visible' || ['suspended', 'ids-expired', 'link-fail', 'none'].includes(sat.status)) return;
  const wait = Math.min(30_000, 5000 * 2 ** Math.min(state.retry, 3));
  state.retryTimer = setTimeout(() => knock(), wait);
}

async function knock() {
  if (!sat.rec?.use_hub || sat.session || sat.connecting) return;
  try {
    await sat.connect();
    state.retry = 0;
  } catch {
    state.retry += 1;
    scheduleRetry();
  }
}
document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && ((state.retry = 0), knock()));
addEventListener('online', () => ((state.retry = 0), knock()));

// ------------------------------------------------------------------ RPC with the product (§4.5)

const MAX_HISTORY = 512 * 1024;
function okLlm(m) {
  if (typeof m.rid !== 'number' || !Number.isSafeInteger(m.rid) || typeof m.model !== 'string' || !/^[a-z0-9._-]{1,64}$/i.test(m.model)) return false;
  if (typeof m.system !== 'string' || !Array.isArray(m.history) || m.history.length > 512) return false;
  let size = m.system.length;
  for (const x of m.history) {
    if (!x || !['system', 'user', 'assistant'].includes(x.role) || typeof x.content !== 'string') return false;
    size += x.content.length;
  }
  return size <= MAX_HISTORY;
}

window.addEventListener('message', (e) => {
  if (e.origin !== PARENT) return;
  const m = e.data;
  // On the product's own origin, the parent's messages carry the channel id too: a message the product posts from a
  // promise callback may arrive with another window as its source (kids-e2e AC10, 2026-12-03: «Dibujar» never got here).
  if (CH ? m?.ch !== CH : e.source !== window.parent) return;
  if (!m || m.ns !== 'lnk' || m.v !== 1 || typeof m.t !== 'string') return;
  switch (m.t) {
    case 'init':
      state.installed = m.installed === true || ownInstalled();
      sat.device.installed = state.installed;
      state.lang = m.lang === 'en' ? 'en' : 'es';
      // this chat knows «¿Quién eres?» (spec local-profiles FR-003): only then may this frame link locally
      state.who = m.who === true;
      state.contact = m.contact === true; // this chat makes contact invitations (join.js)
      state.kidsApp = m.kidsApp === true; // the Elffuss Kids app: the picker shows the children first
      postStatus();
      knock();
      localLink();
      return;
    case 'who.here':
      return sat.here();
    case 'who.switch':
      return whoSwitch();
    case 'view':
      if (!['hidden', 'scan'].includes(m.view)) return;
      state.view = m.view;
      state.busy = false;
      state.other = false;
      render();
      return;
    case 'connect':
      state.retry = 0;
      return knock();
    case 'llm.start': {
      if (!okLlm(m)) return post({ t: 'llm.err', rid: m.rid, code: 'protocol', message: 'petición no válida' });
      const ctl = new AbortController();
      state.calls.set(m.rid, ctl);
      sat
        .llm({ model: m.model, system: m.system, history: m.history.map(({ role, content }) => ({ role, content })), reason: m.reason === false ? false : null, maxTokens: Number.isSafeInteger(m.maxTokens) ? Math.min(m.maxTokens, 65536) : 3000, ifFull: m.ifFull === 'error' ? 'error' : undefined, ...(typeof m.tool === 'string' && /^[a-z_]{1,32}$/.test(m.tool) ? { tool: m.tool } : {}) }, {
          signal: ctl.signal,
          onTok: (text) => post({ t: 'llm.tok', rid: m.rid, text }),
          onPrefill: (phase) => post({ t: 'llm.prefill', rid: m.rid, phase }),
        })
        .then((r) => post({ t: 'llm.end', rid: m.rid, answer: r.answer, tokens: r.tokens }))
        .catch((err) => post({ t: 'llm.err', rid: m.rid, code: err.code ?? (err.name === 'AbortError' ? 'aborted' : 'hub-gone'), name: err.name, message: String(err.message), partial: String(err.partial ?? ''), promptTokens: err.promptTokens, contextTokens: err.contextTokens, answerTokens: err.answerTokens, ...(err.resume ? { resume: err.resume } : {}) }))
        .finally(() => state.calls.delete(m.rid));
      return;
    }
    case 'llm.abort':
      return state.calls.get(m.rid)?.abort();
    case 'task.run': {
      // A picture by the Central (kids «Dibujar»): the prompt goes as words; the Central writes the real one. `quick`:
      // the picture with an answer. 'image-to-image': a photo (handed over as an ArrayBuffer) and a style from the list;
      // sat.task reads its kind and sides from its header and the Central checks it again.
      // The kids suite (2026-12-05): 'cutout' (the background out) and 'image-to-video' (the photo in 3D, `move`) start
      // from a photo too.
      const fromPhoto = PHOTO_TASKS.includes(m.task);
      const okReq = typeof m.rid === 'number' && Number.isSafeInteger(m.rid) && typeof m.prompt === 'string' && m.prompt.length <= 1000 &&
        (fromPhoto
          ? m.image instanceof ArrayBuffer && m.image.byteLength <= MAX_PHOTO && ['image/jpeg', 'image/png'].includes(m.mime) &&
            (m.task !== 'image-to-image' || PHOTO_STYLES.includes(m.style)) && (m.task !== 'image-to-video' || m.move == null || VIDEO_MOVES.includes(m.move))
          : m.task === 'text-to-image');
      if (!okReq) return post({ t: 'task.err', rid: m.rid, code: 'protocol', message: 'petición no válida' });
      const ctl = new AbortController();
      state.calls.set(m.rid, ctl);
      const req = fromPhoto
        ? { task: m.task, style: m.style, move: m.move, image: { mime: m.mime, bytes: new Uint8Array(m.image) } }
        : { task: 'text-to-image', prompt: m.prompt, seed: Number.isSafeInteger(m.seed) ? m.seed : undefined, quick: m.quick === true };
      sat
        .task({ ...req, tool: typeof m.tool === 'string' ? m.tool : undefined }, {
          signal: ctl.signal,
          onProgress: (p) => post({ t: 'task.progress', rid: m.rid, step: p.step, steps: p.steps }),
        })
        .then((r) => {
          // Checked in sat.task (PNG signature, IHDR ≤ 2048 px, size, sha256); handed over, not copied.
          const buf = r.bytes.buffer.slice(r.bytes.byteOffset, r.bytes.byteOffset + r.bytes.byteLength);
          window.parent.postMessage({ ns: 'lnk', v: 1, ...(CH ? { ch: CH } : {}), t: 'task.end', rid: m.rid, mime: r.mime, width: r.width, height: r.height, png: buf }, PARENT, [buf]);
        })
        .catch((err) => post({ t: 'task.err', rid: m.rid, code: err.code ?? (err.name === 'AbortError' ? 'aborted' : 'hub-gone'), name: err.name, message: String(err.message), ...(err.resume ? { resume: err.resume } : {}) }))
        .finally(() => state.calls.delete(m.rid));
      return;
    }
    case 'task.abort':
      return state.calls.get(m.rid)?.abort();
    case 'people':
      return void peopleCall(m);
    case 'contact.re':
      return contact.asked.get(m.rid)?.(m);
    case 'kids.get':
      return postKids();
    case 'kids.resume':
      // Back in kids mode after a parent's exit: the panel hides «Olvidar» again.
      state.exited = false;
      return;
    case 'kids.exit':
      // The parents' lock (§27.5): the keypad is drawn here, in this origin, never by the product.
      if (!kids.policy) return post({ t: 'kids-exit', ok: false, reason: 'no-kids' });
      state.view = 'salir';
      return renderExit();
  }
});

// ------------------------------------------------------------------ this person's messages at their Central

/** One request of the chat (people/transport-central.js), checked here and again at the Central. */
async function peopleCall(m) {
  if (!Number.isSafeInteger(m.rid)) return;
  const answer = (x) => post({ t: 'people.re', rid: m.rid, ...x });
  const bytes = (v, max) => v instanceof Uint8Array && v.length > 0 && v.length <= max;
  const to = m.to && ['hid', 'static', 'kem'].every((k) => typeof m.to[k] === 'string' && m.to[k].length <= 1600) ? { hid: m.to.hid, static: m.to.static, kem: m.to.kem } : null;
  if (!mayPeople()) return answer({ ok: false, code: 'hub-gone' });
  try {
    if (m.op === 'home') return answer({ ok: true, home: await sat.people.home() });
    if (m.op === 'own' && bytes(m.b, 16 * 1024)) return answer({ ok: true, b: await sat.people.own(m.b) });
    if (m.op === 'ask' && to && bytes(m.b, 64)) return answer({ ok: true, b: await sat.people.ask(to, m.b) });
    if (m.op === 'out' && to && bytes(m.b, 140 * 1024)) return (await sat.people.out(to, m.b, { mb: m.mb === true }), answer({ ok: true }));
    if (m.op === 'forward' && bytes(m.inbox, 16) && bytes(m.cap, 16)) return (await sat.people.forward(m.inbox, m.cap), answer({ ok: true }));
    if (m.op === 'met' && typeof m.id === 'string' && m.id.length === 22) return (sat.people.met(m.id), answer({ ok: true }));
    return answer({ ok: false, code: 'protocol' });
  } catch (e) {
    return answer({ ok: false, code: String(e?.code ?? 'hub-gone') });
  }
}

// ------------------------------------------------------------------ kids (§27): the signed rules on this device, the parents' exit
//
// The rules arrive with policy.get once this device is in a child profile, are checked against the Central's key
// (pinned on first use, inside the authenticated session; versions never go down) and kept here, in this origin. The
// product hears only what its screens need. They stay when the Central is away or forgotten: only the Central says
// a device has left a child profile (`not-found` from policy.get, or a revocation).


function postKids() {
  const eff = kids.policy?.effective(Date.now());
  if (!kids.rec || !eff || eff.state === 'missing') return post({ t: 'kids', on: false });
  post({
    t: 'kids', on: true, state: eff.state, child: kids.rec.child, family: kids.rec.family,
    tools: eff.tools, offline: eff.offline, filterSha256: eff.policy?.local_filter_list_sha256 ?? null,
    activityView: eff.policy?.activity_view ?? 'resumen', schedule: eff.schedule ?? null,
  });
}

let kidsBusy = null;
function kidsRefresh() {
  if (!kidsBusy) kidsBusy = kidsRefreshNow().finally(() => (kidsBusy = null));
  return kidsBusy;
}
async function kidsRefreshNow() {
  // Only this device's own Central has a say, and only over a child's device: one that is here already, or one that
  // somebody made a child's with it in their hand (sat.childHere). Where it is a guest, neither rules nor «it left».
  if (sat.rec?.guest || !(kids.rec || sat.childHere())) return;
  // asked once the Central pings this session (it has taken it as a device's): right after a pairing the Central is
  // still finishing it, and a question then went unanswered, leaving every later refresh waiting on it
  if (sat.status !== 'online' || !(sat.okPings > 0)) return;
  let r;
  try {
    r = await sat.kidsPolicy();
  } catch (e) {
    if (e?.code === 'not-found') return kidsLeave();
    return; // away, or a fault: what is kept stays
  }
  try {
    const profileId = JSON.parse(r.policy).profile_id;
    if (!kids.policy || kids.rec?.profile_id !== profileId) kids.policy = await PolicyStore.open({ store: kidsStore, profileId });
    await kids.policy.accept(r, b64urlDecode(r.pub, 65));
    kids.rec = { profile_id: profileId, child: r.child, family: r.family };
    await kidsStore.put('rec', kids.rec);
    await kidsReportFails();
  } catch {
    return; // a rollback or a foreign key: refused, the kept copy stays
  }
  postKids();
}

async function kidsLeave() {
  if (!kids.rec) return;
  // On the shared computer the seat words, not policy.get, say when a child leaves (FR-062): never «left» from here.
  if (sat.rec?.local) return;
  kids.rec = null;
  kids.policy = null;
  await kidsStore.delete('rec');
  await kidsStore.delete('kids-policy');
  await kidsStore.delete('kids-exit');
  // Said apart from postKids()'s plain «no child here»: a frame whose storage the browser dropped (WebKit on an
  // installed iPhone app, 2026-12-03) has no record either, and the product must not read that as «the parents took
  // this device out of kids mode».
  post({ t: 'kids', on: false, why: 'left' });
}

async function exitLock() {
  if (!kids.lock) {
    kids.lock = await ExitLock.open({ store: kidsStore });
    await kids.lock.begin(performance.now());
  }
  return kids.lock;
}

/** Wrong codes reach the parent through the Central (§27.5), once it is reachable. */
async function kidsReportFails() {
  const l = await exitLock();
  const n = l.pendingFailures();
  if (!n || sat.status !== 'online' || sat.rec?.guest) return; // the lock is its own Central's to lift
  try {
    const r = await sat.kidsUsage({ days: [], exit_fails: n });
    await l.ackFailures(n);
    if (r.exit_reset) await l.resetByCentral();
  } catch {
    /* next time */
  }
}

function renderExit(note = '', kind = '') {
  const digits = [];
  const dots = el('div', { class: 'k-dots', 'aria-hidden': 'true' }, ...Array.from({ length: 6 }, () => el('i')));
  const msg = el('p', { class: `k-note ${kind}`, id: 'k-note', role: 'status', text: note || 'Escribe el código de 6 cifras.' });
  const paint = () => [...dots.children].forEach((d, i) => d.classList.toggle('on', i < digits.length));
  const keys = el('div', { class: 'k-keys', role: 'group', 'aria-label': 'Teclado' });
  let checking = false;
  const press = async (d) => {
    if (checking) return;
    if (d === 'del') digits.pop();
    else if (digits.length < 6) digits.push(d);
    paint();
    if (digits.length < 6) return;
    checking = true;
    const l = await exitLock();
    const r = await l.attempt(digits.join(''), kids.policy.current.exit.code_verifier, performance.now());
    digits.length = 0;
    if (r.ok) {
      state.exited = true;
      state.view = 'hidden';
      root.replaceChildren();
      post({ t: 'kids-exit', ok: true });
      return;
    }
    kidsReportFails();
    if (r.code === 'kids-locked') return renderExit(r.centralOnly ? 'Demasiados intentos. Desbloquéalo desde tu Central.' : 'Demasiados intentos. Espera un poco o desbloquéalo desde tu Central.', 'locked');
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!reduce) (dots.classList.remove('shake'), void dots.offsetWidth, dots.classList.add('shake'));
    msg.className = 'k-note wrong';
    msg.textContent = 'Ese no es. Prueba otra vez.';
    paint();
    checking = false;
  };
  for (const d of ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0', 'del']) {
    const b = el('button', { class: `k-key${d === 'del' ? ' del' : ''}`, type: 'button', text: d === 'del' ? '←' : d, 'aria-label': d === 'del' ? 'Borrar' : d });
    b.addEventListener('click', (e) => e.isTrusted && press(d));
    keys.append(b);
  }
  keys.insertBefore(el('span', { class: 'k-gap', 'aria-hidden': 'true' }), keys.children[9]);
  root.replaceChildren(el('div', { class: 'kids-pane' },
    el('h2', { class: 'k-title', id: 'k-title', tabindex: '-1', text: 'Para mayores' }),
    dots, msg,
    kind === 'locked' ? null : keys,
    el('button', { class: 'k-back', type: 'button', text: 'Volver', onclick: () => ((state.view = 'hidden'), root.replaceChildren(), post({ t: 'view-closed' })) })));
  root.querySelector('#k-title')?.focus({ preventScroll: true });
}

// §21.2: the Central offers this device to a profile; only a real tap here says yes.
function showOffer(ev) {
  state.offer = ev;
  state.view = 'offer';
  post({ t: 'attention', why: 'offer' });
  const p = ev.profile;
  const hub = sat.rec?.hub_name ?? 'tu Central';
  const yes = el('button', { class: 'btn primary', type: 'button', id: 'offer-yes', text: 'Aceptar', disabled: true });
  setTimeout(() => (yes.disabled = false), 1000); // DoubleClickjacking (§5.6)
  const answer = async (ok, e) => {
    if (!e.isTrusted) return;
    state.offer = null;
    try {
      await sat.answerOffer(ev.offer, ok);
    } catch {
      /* the offer is gone: nothing changes */
    }
    close();
  };
  yes.addEventListener('click', (e) => answer(true, e));
  frame(
    el('h2', { text: p.kind === 'child' ? `Este aparato será de ${p.name}` : `Este aparato pasará al perfil "${p.name}"` }),
    p.kind === 'child'
      ? el('p', { text: `Se abrirá siempre en el modo niños de Elffuss, con las normas que pongas en la Central "${hub}". Para salir hará falta el código de los padres.` })
      : el('p', { text: `Lo que hagas aquí se guardará en el perfil "${p.name}" de la Central "${hub}".` }),
    el('p', { class: 'muted small', text: 'Si no lo has pedido tú, pulsa «No» y avisa a quien administra la Central.' }),
    el('div', { class: 'row' }, el('button', { class: 'btn', type: 'button', id: 'offer-no', text: 'No', onclick: (e) => answer(false, e) }), yes),
  );
}

/**
 * Entering the Central's computer with this phone (FR-132, FR-133): the two digits the computer shows, typed here, or
 * «No soy yo». The code is never sent here: typing it proves the person looks at that screen (a blind tap gets in
 * one time in ninety, and counts as a failed try). The question goes when the ask ends anywhere (seat-done).
 */
function showSeatAsk(ev) {
  state.seatAsk = ev;
  state.view = 'seat';
  post({ t: 'attention', why: 'seat' });
  const input = el('input', { id: 'seat-code', type: 'text', inputmode: 'numeric', pattern: '[0-9]*', maxlength: '2', autocomplete: 'off', 'aria-label': 'Las dos cifras del ordenador' });
  const yes = el('button', { class: 'btn primary', type: 'button', id: 'seat-yes', text: 'Entrar', disabled: true });
  const note = el('p', { class: 'muted small', id: 'seat-note', role: 'status' });
  const answer = async (code, e) => {
    if (!e.isTrusted || state.seatAsk !== ev) return;
    state.seatAsk = null;
    try {
      await sat.answerSeat(ev.ask, code);
    } catch {
      /* the ask is gone: nothing changes */
    }
    close();
  };
  input.addEventListener('input', () => {
    input.value = input.value.replace(/\D/g, '').slice(0, 2);
    yes.disabled = input.value.length !== 2;
  });
  yes.addEventListener('click', (e) => answer(input.value, e));
  input.addEventListener('keydown', (e) => e.key === 'Enter' && input.value.length === 2 && answer(input.value, e));
  frame(
    el('h2', { text: '¿Entrar en el ordenador de la Central?' }),
    el('p', { text: 'Escribe las dos cifras que se ven en esa pantalla.' }),
    el('div', { class: 'field seat-field' }, input),
    el('p', { class: 'muted small', text: `Lo pide: ${ev.computer}` }),
    note,
    el('p', { class: 'muted small', text: 'Si no estás tú delante de ese ordenador, pulsa «No soy yo».' }),
    el('div', { class: 'row' }, el('button', { class: 'btn', type: 'button', id: 'seat-no', text: 'No soy yo', onclick: (e) => answer(null, e) }), yes),
  );
  input.focus({ preventScroll: true });
}

// ------------------------------------------------------------------ the visible view: scanner, pairing, «Usar esta Central»

function close() {
  state.view = 'hidden';
  state.gone = null;
  post({ t: 'view-closed' });
}

function frame(...kids) {
  root.replaceChildren(el('div', { class: 'pane' }, ...kids.filter(Boolean)));
}

function render() {
  if (state.view === 'hidden') return root.replaceChildren();
  if (state.view === 'offer' && state.offer) return showOffer(state.offer);
  if (state.view === 'seat' && state.seatAsk) return showSeatAsk(state.seatAsk);
  if (state.view === 'salir') return renderExit();
  if (sat.rec?.local && state.view === 'who') return; // the local page draws itself
  if (sat.rec && mayRunHouse() && house.resume()) return; // somebody is waiting to be let in
  // elffuss.com/link/i.html left an invitation in this tab: the installed app goes straight to it
  if (invitesKnown() && !kids.rec && !sat.rec?.local && state.installed) {
    const text = takeHandoff();
    if (text) return join.handed(text);
  }
  if (sat.rec) return renderPanel();
  if (COMPUTER && !state.other) return renderChoose();
  if (!state.installed) return renderInstall();
  renderScanStart();
}

function renderChoose() {
  // A computer first chooses its role. Being the Central needs no install and no scan: it is the Central's own page,
  // opened in a tab of its own (the Central never runs framed). The Central asks for Chrome or Edge.
  const chromium = /(Chrome|Chromium|Edg)\//.test(navigator.userAgent);
  frame(
    el('h2', { text: '¿Qué hace este ordenador?' }),
    el('section', { class: 'choice', id: 'choose-central' },
      el('h3', { text: 'Que sea tu Central' }),
      el('p', { class: 'muted', text: 'Tus móviles usarán su tarjeta gráfica y sus modelos cuando esté encendido. Se abre en una pestaña aparte, que tiene que quedarse abierta.' }),
      chromium ? null : el('p', { class: 'small', text: 'La Central funciona en Chrome o Edge: ábrela desde uno de ellos.' }),
      el('a', { class: 'btn primary', id: 'open-central', href: CENTRAL_URL, target: '_blank', rel: 'noopener noreferrer', text: 'Abrir la Central' })),
    el('section', { class: 'choice', id: 'choose-other' },
      el('h3', { text: 'Usar la Central de otro ordenador' }),
      el('p', { class: 'muted', text: 'Vincúlalo escaneando el código que sale en esa Central.' }),
      el('button', { class: 'btn', type: 'button', id: 'other-central', text: 'Vincular con otra Central', onclick: () => ((state.other = true), render()) })),
    invitesKnown() ? el('p', { class: 'muted small' }, '¿Te han invitado? ', el('button', { class: 'link-btn', type: 'button', id: 'invited-btn', text: 'Entra con la invitación', onclick: () => ((state.other = true), state.installed ? join.paste() : render()) })) : null,
    el('div', { class: 'row' }, el('button', { class: 'btn', type: 'button', text: 'Cerrar', onclick: close })),
  );
}

function renderInstall() {
  // §25.1 / §25.2: not installed → the steps, never the camera.
  const ios = /iP(hone|ad)/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  frame(
    el('h2', { text: 'Instala Elffuss para vincular este aparato' }),
    el('ol', { class: 'steps' },
      el('li', { text: ios ? 'En Safari, botón Compartir → «Añadir a pantalla de inicio».' : /Android/.test(navigator.userAgent) ? 'Menú ⋮ → «Instalar app» (o el aviso «Instalar»).' : 'En Chrome o Edge, el icono de instalar de la barra de direcciones; en Safari de macOS, Archivo → «Añadir al Dock».' }),
      el('li', { text: 'Abre Elffuss desde su icono → Tu Central → «Escanear código de la Central».' }),
      el('li', { text: 'Escanea el código que sale ahora en la Central.' })),
    invitesKnown() ? el('p', { id: 'install-invited', text: 'Si te han mandado una invitación, en vez de escanear pulsa «Pegar la invitación». Cópiala antes de instalar.' }) : null,
    el('p', { class: 'muted small', text: 'Vincular solo funciona desde la app instalada: así el código nunca se queda guardado y este aparato no pierde sus datos.' }),
    el('div', { class: 'row' }, el('button', { class: 'btn', type: 'button', text: COMPUTER ? 'Volver' : 'Cerrar', onclick: back })),
  );
}

/** Cancel on a computer goes back to choosing its role; elsewhere it closes the panel. */
function back() {
  if (!COMPUTER) return close();
  state.other = false;
  render();
}

/**
 * The two ways in (spec 001 FR-054d): the QR, or the 8 digits typed from the Central's screen. A computer seldom has a
 * camera, so there the code comes first and the QR is the second way; on a phone or a tablet, the other way round.
 */
function renderScanStart(error) {
  const name = el('input', { id: 'dev-name', type: 'text', maxlength: '40', value: sat.device.name, 'aria-label': 'Nombre de este aparato' });
  const named = (go) => (e) => {
    if (!e.isTrusted) return; // a real tap inside this frame (§5.3)
    sat.device.name = name.value.trim() || DEFAULT_NAME;
    go();
  };
  const scanText = 'Escanear código de la Central';
  const codeText = 'Escribir el código de la Central';
  const first = COMPUTER
    ? el('button', { class: 'btn primary', type: 'button', id: 'code-btn', text: codeText, onclick: named(() => renderCodeEntry()) })
    : el('button', { class: 'btn primary', type: 'button', id: 'scan-btn', text: scanText, onclick: named(startScan) });
  const second = COMPUTER
    ? el('p', { class: 'muted small' }, '¿Este ordenador tiene cámara? ', el('button', { class: 'link-btn', type: 'button', id: 'scan-btn', text: 'Escanea el código QR de la Central', onclick: named(startScan) }))
    : el('p', { class: 'muted small' }, '¿Sin cámara? ', el('button', { class: 'link-btn', type: 'button', id: 'code-btn', text: codeText, onclick: named(() => renderCodeEntry()) }));
  frame(
    el('h2', { text: 'Vincular con tu Central' }),
    goneLine(),
    el('label', { for: 'dev-name', text: 'Nombre de este aparato' }), name,
    error ? el('p', { class: 'error', id: 'scan-error', role: 'alert', text: error }) : null,
    el('div', { class: 'row' }, el('button', { class: 'btn', type: 'button', text: 'Cancelar', onclick: back }), first),
    second,
    invitesKnown() ? el('p', { class: 'muted small' }, '¿Te han invitado? ', el('button', { class: 'link-btn', type: 'button', id: 'invited-btn', text: 'Pegar la invitación', onclick: (e) => e.isTrusted && join.paste() })) : null,
    otherCentrals(),
  );
}

/**
 * FR-054d: the 8 digits the Central shows after «¿Sin cámara? Usa un código». A wrong one is one try: the Central then
 * shows another, which is the one to type. Shown as on the Central's screen, «4821 9037», whatever is typed between.
 */
function renderCodeEntry(error) {
  const code = el('input', {
    type: 'text', id: 'pair-code', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: '9', placeholder: '0000 0000',
    spellcheck: 'false', class: 'code-input', 'aria-describedby': error ? 'code-error' : null,
  });
  const go = el('button', { class: 'btn primary', type: 'submit', id: 'code-go', disabled: true, text: 'Conectar' });
  code.addEventListener('input', () => {
    const d = foldDigits(code.value).replace(/[^0-9]/g, '').slice(0, 8);
    const v = d.length > 4 ? `${d.slice(0, 4)} ${d.slice(4)}` : d;
    if (v !== code.value) code.value = v;
    go.disabled = d.length !== 8;
  });
  const form = el('form', { class: 'code-form', id: 'code-form' },
    el('label', { for: 'pair-code', text: 'Código de tu Central' }),
    el('div', { class: 'row start' }, code, go));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!e.isTrusted || go.disabled) return; // a real press inside this frame (§5.3)
    pairWithCode(code.value);
  });
  frame(
    el('h2', { text: 'Escribe el código de tu Central' }),
    el('ol', { class: 'steps' },
      el('li', {}, 'En tu Central, pulsa ', el('b', { text: '«Vincular un móvil»' }), ' y luego ', el('b', { text: '«¿Sin cámara? Usa un código»' }), '.'),
      el('li', { text: 'Escribe aquí los 8 números que te enseña.' })),
    form,
    error ? el('p', { class: 'error', id: 'code-error', role: 'alert', text: error }) : null,
    el('div', { class: 'row' }, el('button', { class: 'btn', type: 'button', text: 'Volver', onclick: () => renderScanStart() })),
  );
  code.focus();
}

async function pairWithCode(typed) {
  state.busy = true;
  frame(el('p', { class: 'wait', id: 'pair-wait', role: 'status', text: 'Conectando con tu Central…' }));
  try {
    await sat.pairByCode(typed, { onSas: showSas });
  } catch (e) {
    state.busy = false;
    // a wrong code, or one no longer open: type the one the Central shows now; any other end goes back to the start
    if (e?.code === 'code-wrong' || e?.code === 'code-unknown' || e?.code === 'code-format') return renderCodeEntry(userText(e, 'No se ha podido vincular.'));
    return renderScanStart(userText(e, 'No se ha podido vincular.'));
  }
  afterPaired();
}

async function startScan() {
  state.busy = true;
  // The camera fills the whole panel, as a phone's own code reader does (the owner, 2026-11-27: «se ve en una ventana muy
  // chica… queda muy cutre»), with a square to aim at, the title over the top and the line and «Cancelar» over the foot.
  const video = el('video', { class: 'cam', autoplay: true, muted: true, playsinline: true });
  const note = el('p', { class: 'scan-note', id: 'scan-note', role: 'status', text: 'Apunta al código que sale en la Central.' });
  const ctl = new AbortController();
  root.replaceChildren(el('div', { class: 'scanner' },
    video,
    el('div', { class: 'scan-shade', 'aria-hidden': 'true' },
      el('div', { class: 'scan-window' }, ...['tl', 'tr', 'bl', 'br'].map((c) => el('i', { class: `scan-corner ${c}` })))),
    el('div', { class: 'scan-top' }, el('h2', { text: 'Escanea el código' })),
    el('div', { class: 'scan-foot' }, note, el('button', { class: 'btn', type: 'button', text: 'Cancelar', onclick: () => ctl.abort() }))));
  let text;
  try {
    text = await scanQr(video, { signal: ctl.signal, onNotOurs: (kind) => {
      note.classList.add('warn');
      note.textContent = kind === 'install'
        ? 'Ese código es solo para instalar Elffuss, y ya lo tienes. En la Central, pulsa «Vincular un móvil» y apunta al código que sale.'
        : 'Ese código no es de una Central de Elffuss.';
    } });
  } catch (e) {
    state.busy = false;
    if (e?.name === 'AbortError') return renderScanStart();
    return renderScanStart(e?.name === 'NotAllowedError' ? 'Sin permiso para la cámara.' : 'No se pudo abrir la cámara.');
  }
  await pairWith(text);
}

async function pairWith(text) {
  frame(el('p', { class: 'wait', id: 'pair-wait', text: 'Conectando con tu Central…' }));
  try {
    await sat.pair(text, { onSas: showSas });
  } catch (e) {
    state.busy = false;
    return renderScanStart(userText(e, 'No se ha podido vincular.'));
  }
  afterPaired();
}

/**
 * Who this device will be (spec 001 FR-073), from the Central's pair.for, or the owner's profile when the Central named
 * nobody (an older one). Neutral words: the Central knows a name, not anyone's gender.
 */
function personLine(person, hubName) {
  // the owner's profile has no name of its own ('Principal'): the words it always had
  if (!person || person.kind === 'owner') return `Este aparato quedará en el perfil principal de la Central "${hubName}".`;
  if (person.kind === 'child') return `Este aparato quedará como ${person.name} en la Central "${hubName}", en el modo niños: para salir hará falta el código de los padres.`;
  return `Este aparato quedará como ${person.name} en la Central "${hubName}".`;
}

function showSas({ sas, hubName, hubWords, byCode, ownWords, person = null }) {
  state.person = person;
  if (byCode) return showCodeConsent({ hubName, hubWords, ownWords, person });
  const code = `${sas.slice(0, 3)} ${sas.slice(3)}`;
  const go = el('button', { class: 'btn primary', type: 'button', id: 'sas-ok', text: 'Vincular', disabled: true });
  setTimeout(() => (go.disabled = false), 1000); // DoubleClickjacking (§5.6)
  go.addEventListener('click', (e) => {
    if (!e.isTrusted) return;
    go.disabled = true;
    sat.confirmSas();
    frame(el('p', { class: 'wait', id: 'await-hub', text: `Escribe ${code} en la Central y mantén pulsado «Permitir».` }));
  });
  frame(
    el('p', { class: 'muted', text: 'Escribe este código en la Central:' }),
    el('p', { class: 'sas', id: 'sas', text: code }),
    el('p', {}, 'Solo vincula tu propia Central. Quien lo controle verá lo que escribas cuando lo uses. Vas a vincular ', el('b', { text: `"${hubName}"` }), ' (huella: ', el('span', { class: 'fp', text: hubWords.join(' · ') }), '). Después decidirás si lo usas.'),
    el('p', { class: person ? 'person' : 'muted small', id: 'pair-person', text: personLine(person, hubName) }),
    el('div', { class: 'row' }, el('button', { class: 'btn', type: 'button', text: 'Cancelar', onclick: () => sat.declineSas() }), go),
  );
}

/**
 * FR-054d, after the typed code: the same consent as with the QR, without 6 digits to type back (the code already
 * bound both ends). Then the Central asks its owner, showing this device's words; this screen shows the same ones.
 */
function showCodeConsent({ hubName, hubWords, ownWords, person = null }) {
  const go = el('button', { class: 'btn primary', type: 'button', id: 'sas-ok', text: 'Vincular', disabled: true });
  setTimeout(() => (go.disabled = false), 1000); // DoubleClickjacking (§5.6)
  go.addEventListener('click', (e) => {
    if (!e.isTrusted) return;
    go.disabled = true;
    sat.confirmSas();
    frame(
      el('h2', { text: 'Tu Central tiene que permitirlo' }),
      el('p', { text: 'Comprueba que en ella salen estas palabras:' }),
      el('p', { class: 'fp big-fp', id: 'own-words', text: (ownWords ?? []).join(' · ') }),
      el('p', { class: 'wait', id: 'await-hub', role: 'status', text: 'Esperando a que mantengan pulsado «Permitir» en la Central…' }),
      el('div', { class: 'row' }, el('button', { class: 'btn', type: 'button', id: 'await-cancel', text: 'Cancelar', onclick: () => sat.cancelPairing?.() })),
    );
  });
  frame(
    el('h2', { text: 'Vincular con tu Central' }),
    el('p', {}, 'Solo vincula tu propia Central. Quien lo controle verá lo que escribas cuando lo uses. Vas a vincular ', el('b', { text: `"${hubName}"` }), ' (huella: ', el('span', { class: 'fp', id: 'hub-words', text: hubWords.join(' · ') }), '). Después decidirás si lo usas.'),
    el('p', { class: person ? 'person' : 'muted small', id: 'pair-person', text: personLine(person, hubName) }),
    el('div', { class: 'row' }, el('button', { class: 'btn', type: 'button', text: 'Cancelar', onclick: () => sat.declineSas() }), go),
  );
}

/** After pairing: a child's device goes to its rules (childPrepare), any other to «¿Usar esta Central?». */
function afterPaired() {
  if (sat.rec?.profile?.kind === 'child') return childPrepare();
  askUseHub(true);
}

/**
 * A child's device that entered straight from pair.approved (spec 001 FR-073): no «¿Usar esta Central?», its rules
 * first. It uses the Central at once (a child does not choose), and the panel stays until the child's signed rules are
 * here, fetched with the same sat.kidsPolicy() as after a parent's «Sí» to a profile offer (showOffer, kidsRefresh).
 */
async function childPrepare() {
  const p = sat.rec.profile;
  state.busy = true;
  const note = el('p', { class: 'wait', id: 'kids-prep', role: 'status', text: `Preparando el aparato de ${p.name}…` });
  frame(
    el('h2', { text: `Este aparato es de ${p.name}` }),
    el('p', { text: 'Se abrirá siempre en el modo niños de Elffuss, con las normas de la Central. Para salir hará falta el código de los padres.' }),
    note,
  );
  await sat.setUseHub(true);
  const ready = () => !!kids.rec && kids.rec.profile_id === p.id;
  for (let i = 0; i < 30 && !ready(); i++) {
    if (sat.status === 'online') await kidsRefresh();
    else knock();
    if (ready()) break;
    await new Promise((r) => setTimeout(r, 2000));
  }
  state.busy = false;
  if (!ready()) {
    note.textContent = 'La Central todavía no ha mandado las normas. Deja Elffuss abierto: en cuanto lleguen, este aparato pasa al modo niños.';
    return;
  }
  close();
}

/**
 * After an invitation (join.js): a child's device goes to its rules; an adult already said yes to what the Central sees
 * («Unirme»), so it is used from now on, with no second question.
 */
async function afterJoined(person) {
  if (sat.rec?.profile?.kind === 'child') return childPrepare();
  await sat.setUseHub(true);
  knock();
  frame(
    el('h2', { id: 'joined', text: `Ya estás en "${sat.rec.hub_name}"` }),
    el('p', { role: 'status', text: `${person && person.kind !== 'owner' ? `Has entrado como ${person.name}. ` : ''}A partir de ahora Elffuss usa sus modelos desde este aparato. Para dejar de usarla, abre Tu Central.` }),
    el('div', { class: 'row' }, el('button', { class: 'btn primary', type: 'button', id: 'joined-ok', text: 'Empezar', onclick: close })),
  );
  state.busy = true; // the session coming up does not redraw over it
}

function askUseHub(fresh) {
  const r = sat.rec;
  state.busy = true;
  frame(
    fresh ? el('p', { class: 'ok big', id: 'paired', text: state.person && state.person.kind !== 'owner' ? `Vinculado con "${r.hub_name}" como ${state.person.name}.` : `Vinculado con "${r.hub_name}".` }) : null,
    el('h2', { text: `¿Usar la Central "${r.hub_name}" para procesar lo que escribas?` }),
    el('p', {}, 'Huella: ', el('span', { class: 'fp', id: 'hub-fp', text: r.hub_words }), '. Compárala con la que sale en la Central, arriba a la derecha.'),
    el('p', { class: 'muted small', text: 'Cuando la uses, lo que escribas se procesa en tu Central. Si no llegas a ella, sigues con el modelo de este aparato.' }),
    el('div', { class: 'row' },
      el('button', { class: 'btn', type: 'button', text: 'Ahora no', onclick: () => ((state.busy = false), close()) }),
      el('button', { class: 'btn primary', type: 'button', id: 'use-hub', text: 'Usar esta Central', onclick: async (e) => {
        if (!e.isTrusted) return;
        await sat.setUseHub(true);
        state.busy = false;
        knock();
        close();
      } })),
  );
}

/** «Usar esta»: the Central in use changes, and only here, by this press. */
async function useCentral(id) {
  await sat.use(id);
  state.retry = 0;
  knock();
}

/** Two presses. */
function twice(text, fn, attrs = {}) {
  const b = el('button', { class: 'btn', type: 'button', text, ...attrs });
  b.addEventListener('click', (e) => {
    if (!e.isTrusted) return;
    if (b.dataset.sure) return fn();
    b.dataset.sure = '1';
    b.textContent = '¿Seguro? Pulsa otra vez';
  });
  return b;
}

/** The Centrals this device is in and does not use now. `but`: one the panel already has a button for. */
function otherCentrals(but = null) {
  const list = sat.centrals().filter((c) => !c.used && c.id !== but);
  if (!list.length) return null;
  return el('section', { class: 'others', 'aria-labelledby': 'others-h' },
    el('h3', { id: 'others-h', text: list.length > 1 ? 'También estás en otras' : 'También estás en otra' }),
    el('ul', { class: 'house', id: 'others' }, ...list.map((c) => el('li', { 'data-central': c.id },
      el('div', { class: 'house-who' }, el('b', { text: c.name }), el('span', { class: 'muted small', text: c.guest ? 'Estás como invitado' : 'Es tu Central' })),
      el('div', { class: 'house-acts' },
        el('button', { class: 'btn small', type: 'button', text: 'Usar esta', onclick: (e) => e.isTrusted && useCentral(c.id).then(render) }),
        c.guest ? twice('Olvidar', () => sat.forget(c.id).then(render), { class: 'btn small danger' }) : null)))));
}

/** A Central where this device was a guest took it out: said once, wherever the panel opens. */
function goneLine() {
  if (sat.gone) {
    state.gone = sat.gone.name; // until this window is closed: the panel draws itself again as the connection changes
    sat.goneSeen();
  }
  if (!state.gone) return null;
  return el('p', { class: 'panel-note', id: 'guest-gone', role: 'status', text: `Ya no estás en "${state.gone}": te han quitado el acceso.${sat.rec ? ` Este aparato vuelve a usar "${sat.rec.hub_name}".` : ''}` });
}

function renderPanel() {
  const r = sat.rec;
  const S = { online: 'conectada', connecting: 'comprobando…', away: 'no responde', idle: 'sin usar', suspended: 'ha suspendido este aparato', 'link-fail': 'la conexión falla o alguien interfiere', 'ids-expired': r.guest ? 'hace mucho que no conectas: pide otra invitación' : 'hace mucho que no conectas: vuelve a escanear su código' };
  // A child device keeps its Central: forgetting it or stopping its use needs the parents' exit first (§27.5).
  const locked = (!!kids.rec && !state.exited) || !!r.local; // a shared computer is left at the Central (FR-080)
  const own = r.guest ? sat.own() : null;
  frame(
    el('h2', { text: r.guest ? `Usas la Central "${r.hub_name}"` : `Tu Central: "${r.hub_name}"` }),
    goneLine(),
    r.guest ? el('p', { id: 'hub-guest', text: `Estás como invitado${r.profile?.name && r.profile.kind === 'adult' ? `, con el nombre ${r.profile.name}` : ''}. Lo que escribas en Elffuss se procesa en ella, y quien la controla puede verlo.` }) : null,
    el('p', {}, 'Huella: ', el('span', { class: 'fp', text: r.hub_words })),
    el('p', { id: 'hub-state', text: `Estado: ${r.use_hub ? (S[sat.status] ?? sat.status) : 'sin usar'}` }),
    // Connected but nothing to run there: say why the chat stays on this device (seen 2026-11-30). Never in kids mode.
    r.use_hub && sat.status === 'online' && !sat.summary().hub?.models?.length && (!kids.rec || state.exited)
      ? el('p', { class: 'panel-note', id: 'hub-no-model', role: 'status', text: r.guest ? 'Esa Central no tiene ningún modelo cargado ahora. Hasta que lo tenga, este aparato usa el suyo.' : 'Tu Central no tiene ningún modelo cargado. Hasta que lo cargues en el ordenador, este aparato usa el suyo.' })
      : null,
    kids.rec ? el('p', { class: 'muted small', text: `Este aparato es de ${kids.rec.child.name} (modo niños).` }) : null,
    houseLine(),
    locked ? null : r.use_hub
      ? el('button', { class: 'btn', type: 'button', id: 'stop-using', text: own ? `Volver a "${own.hub_name}"` : 'Dejar de usarla', onclick: async () => (await (own ? useCentral(own.hub_id) : sat.setUseHub(false)), render()) })
      : el('button', { class: 'btn primary', type: 'button', text: 'Usar esta Central', onclick: () => askUseHub(false) }),
    locked ? null : otherCentrals(own?.hub_id),
    !locked && invitesKnown()
      ? el('p', { class: 'muted small' }, '¿Te han invitado a otra Central? ', el('button', { class: 'link-btn', type: 'button', id: 'invited-btn', text: 'Pegar la invitación', onclick: (e) => e.isTrusted && join.paste() }))
      : null,
    el('div', { class: 'row' }, locked ? null : twice('Olvidar esta Central', () => sat.wipe('forget').then(() => (knock(), render())), { class: 'btn danger' }), el('button', { class: 'btn', type: 'button', text: 'Cerrar', onclick: close })),
  );
}

/**
 * On the owner's phone: «Personas e invitaciones», or how to let this phone do it. Only where the owner's passkey can
 * answer (people.js here()), and only with a Central that knows invitations.
 */
function houseLine() {
  if (!mayRunHouse()) return null;
  if (house.can()) return el('p', { class: 'house-line' }, el('button', { class: 'btn', type: 'button', id: 'house-btn', text: 'Personas e invitaciones', onclick: () => house.list() }));
  if (sat.rec.profile?.kind !== 'owner' || sat.status !== 'online' || !house.here() || !appVerAtLeast(sat.rec.hub_app_ver, INVITE_FROM)) return null;
  return el('p', { class: 'muted small house-line', id: 'house-how', text: 'Para invitar a alguien desde este aparato: en tu Central, Personas, abre «⋯» en este aparato y elige «Administrar la Central desde aquí».' });
}

// ------------------------------------------------------------------ the Central's own computer (spec local-profiles)
//
// Elffuss here, in the browser where the Central runs: the local page (central.elffuss.com/local, contracts/local-page.md)
// asks the Central for a local code over this browser's own channel, and draws «¿Quién eres?», the passwords and the
// parents' code. This frame only carries tickets to it and outcomes back; it never sees a password.

const LOCAL_PAGE = 'https://central.elffuss.com/local';
const CENTRAL_ORIGIN = 'https://central.elffuss.com';
const local = { page: null, ready: null, tried: 0, closedTimer: null };

function seatStore() {
  const K = 'elffuss-link-seat';
  try {
    sessionStorage.getItem(K);
  } catch {
    return undefined; // no sessionStorage: memory only
  }
  return { get: () => sessionStorage.getItem(K), set: (t) => sessionStorage.setItem(K, t), delete: () => sessionStorage.removeItem(K) };
}

function postLocal(m) {
  local.page?.contentWindow?.postMessage({ ns: 'lnk-local', v: 1, lang: state.lang, ...m }, CENTRAL_ORIGIN);
}

/** Embed the local page once; resolves when it says hello (or null after 3 s: no Central page here). */
function localPage({ visible }) {
  if (!local.page) {
    local.page = document.createElement('iframe');
    local.page.src = LOCAL_PAGE;
    local.page.className = 'local-page';
    local.page.setAttribute('title', '¿Quién eres?');
    local.ready = new Promise((resolve) => {
      local.hello = resolve;
      setTimeout(() => resolve(false), 3000);
    });
    document.body.append(local.page);
  }
  local.page.hidden = !visible;
  return local.ready;
}

function dropLocalPage() {
  local.page?.remove();
  local.page = null;
  local.ready = null;
}

window.addEventListener('message', async (e) => {
  if (!local.page || e.source !== local.page.contentWindow || e.origin !== CENTRAL_ORIGIN) return;
  const m = e.data;
  if (!m || m.ns !== 'lnk-local' || m.v !== 1 || typeof m.t !== 'string') return;
  switch (m.t) {
    case 'hello':
      return local.hello?.(true);
    case 'code':
      if (typeof m.code !== 'string' || sat.rec) return;
      return pairLocalNow(m.code);
    case 'no':
      if (!sat.rec) dropLocalPage();
      return;
    case 'hub-ready':
      if (!sat.rec) return localLink(true);
      return knock();
    case 'need-ticket':
      return giveTicket();
    case 'left':
      // «Seguir» on the parents' keypad: back to kids mode, never to the picker (FR-061)
      if (m.stay) return backToSeat();
      return;
    case 'resumed':
      if (m.ok !== true) return askWho();
      return;
    default:
  }
});

/** FR-003: on a computer, with no record and no kids record, a chat that knows the seat, once per load (and on hub.ready). */
async function localLink(again = false) {
  if (!COMPUTER || !state.who || sat.rec || kids.rec || (local.tried && !again) || PARENT !== 'https://elffuss.com') return;
  local.tried += 1;
  if (!navigator.locks) return;
  await navigator.locks.request('elffuss-link-pair', async () => {
    if (sat.rec || (await openIdbKeyStore('elffuss-link', 'keys').then((st) => st.get('hub')).catch(() => null))) return;
    if (!(await localPage({ visible: false }))) return dropLocalPage();
    postLocal({ t: 'link' });
  });
}

async function pairLocalNow(code) {
  sat.device.name = /Edg\//.test(navigator.userAgent) ? 'Edge' : /Chrome\//.test(navigator.userAgent) ? 'Chrome' : 'navegador';
  try {
    await sat.pairLocal(code);
  } catch {
    return dropLocalPage();
  }
  kidsStore = new MemoryKeyStore();
  postStatus();
}

async function giveTicket() {
  try {
    const { ticket } = await sat.ticket();
    postLocal({ t: 'ticket', ticket });
  } catch {
    /* the session went: localStatus() covers the screen */
  }
}

/** A local device's session came up or went: ask «¿Quién eres?», resume a seat, or cover the chat. */
function localStatus() {
  if (sat.status === 'online') {
    clearTimeout(local.closedTimer);
    local.closedTimer = null;
    if (!sat.seat && !local.asking) {
      local.asking = true;
      const token = sat.seatToken();
      return (token ? resumeSeat(token) : askWho()).finally(() => (local.asking = false));
    }
    return;
  }
  // A seat that loses its session is told at once (sat.js who.out 'gone': the chat covers and reloads, FR-087). With no
  // session at all for 15 s (the Central closed), «Abre la Central para entrar» (FR-100).
  if (!local.closedTimer) local.closedTimer = setTimeout(() => sat.status !== 'online' && post({ t: 'who', state: 'closed' }), 15_000);
}

async function resumeSeat(token) {
  if (!(await localPage({ visible: false }))) return post({ t: 'who', state: 'closed' });
  try {
    const { ticket } = await sat.ticket();
    postLocal({ t: 'resume', ticket, token });
  } catch {
    askWho();
  }
}

async function askWho() {
  post({ t: 'who', state: 'ask' });
  state.view = 'who';
  return showWho(false);
}

async function showWho(child) {
  if (!(await localPage({ visible: true }))) return post({ t: 'who', state: 'closed' });
  try {
    const { ticket } = await sat.ticket();
    postLocal({ t: 'show', view: child ? 'leave-child' : 'who', ticket, ...(state.kidsApp ? { kids: true } : {}) });
  } catch {
    post({ t: 'who', state: 'closed' });
  }
}

/** «Cambiar de persona» from the chat: an adult leaves at once; a child needs the parents' code (FR-061). */
function whoSwitch() {
  if (!sat.rec?.local || !sat.seat) return;
  if (sat.seat.kind === 'child') {
    state.view = 'who';
    post({ t: 'attention', why: 'who' });
    return showWho(true);
  }
  return sat.leave();
}

/** The parents' keypad was put away: the seated child goes on, and the chat closes the panel. */
function backToSeat() {
  state.view = 'hidden';
  if (local.page) local.page.hidden = true;
  postLocal({ t: 'hide' });
  post({ t: 'view-closed' });
}

/** The seat words (sat.js): tell the chat; a child's seat brings their rules, in memory only. */
async function onWho(ev) {
  if (ev.state === 'in') {
    state.view = 'hidden';
    if (local.page) local.page.hidden = true;
    postLocal({ t: 'hide' });
    post({ t: 'who', state: 'in', profile: ev.profile, ...(ev.people ? { people: ev.people } : {}) });
    if (ev.profile.kind === 'child') kidsRefresh();
    return;
  }
  // out: a child's rules go with the seat; the chat reloads into the gate, never into the adult chat
  if (kids.rec) {
    kids.rec = null;
    kids.policy = null;
    kidsStore = new MemoryKeyStore();
    post({ t: 'kids', on: false, why: 'switch' });
  }
  post({ t: 'who', state: 'out', why: ev.why });
}

postStatus();
