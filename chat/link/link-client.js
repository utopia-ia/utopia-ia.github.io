// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// The product's side of Link (spec §4.5): embeds the Link frame and speaks the
// narrow `lnk` postMessage RPC with it. Exact origin both ways; messages are
// checked. Copied into products by pin (sync script + PIN.json, like @elffuss/ai).
//
// Where the frame lives: https://link.elffuss.com/frame by default (Claw and Code
// on a computer). A product may serve the frame from its own origin instead
// (`frame: '/link/frame.html'`, built by deploy/product-frame.mjs): elffuss.com
// does since 2026-12-03, because an installed iPhone app drops the storage of a
// frame from another origin each time it is closed, and the phone forgot its
// Central (measured on the owner's iPhone). On its own origin the frame's records
// are reachable by the product's scripts; its private key stays non-extractable.
//
// One frame per page. It stays in the page always (moving an iframe reloads it):
// hidden as a 1-pixel box, or shown as the visible panel (scanner, SAS,
// «Usar esta Central») when the user opens it from the app's settings.
//
// «¿Quién eres?» (spec local-profiles): a product that keeps each person's things
// apart passes `who: true`; only then may the frame link this computer to the
// Central open in the same browser. Then 'who' events say who is seated, and the
// product reloads into that person's stores (contracts/who.md).
//
// `contact`: a product with people's messages passes {name(), make({name}), drop(link), linked({link, hid, central})}.
// Somebody invited to a Central who has one of their own may connect the two instead of entering: the frame asks for
// their name here and for a contact invitation (https://elffuss.com/i#…), which goes to whoever invited them (spec 001
// contracts/invite.md). `linked`: both owners said yes, so whoever takes that invitation is at the Central `hid`.

const DEFAULT_FRAME = 'https://link.elffuss.com/frame';
const WHO_STATES = ['ask', 'in', 'out', 'closed'];
const WHO_KINDS = ['owner', 'adult', 'child'];
const WHO_OUT = ['left', 'idle', 'gone', 'changed', 'taken'];
const HERE_EVERY = 60_000; // who.here at most once a minute (contracts/who.md)

/** The id of a Central (32 bytes, base64url), or null. */
const hidOf = (v) => (typeof v === 'string' && /^[\w-]{43}$/.test(v) ? v : null);

/** The frame's {t:'who'} message as the product may trust it, or null. Exported for tests. */
export function whoFrom(m) {
  if (!WHO_STATES.includes(m.state)) return null;
  if (m.state !== 'in') return { state: m.state, ...(m.state === 'out' ? { why: WHO_OUT.includes(m.why) ? m.why : 'gone' } : {}) };
  const p = m.profile;
  // as who.in (proto/schemas.js): the id is 16 bytes in base64url, the name and the avatar at most 32 characters
  const id = (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{22}$/.test(v);
  if (!p || typeof p !== 'object' || !id(p.id) || !WHO_KINDS.includes(p.kind)) return null;
  // the owner's seat only: who is on the Central, for the owner's decision on earlier things (FR-082)
  const people = p.kind === 'owner' && Array.isArray(m.people)
    ? m.people.slice(0, 32).filter((x) => x && id(x.id) && WHO_KINDS.includes(x.kind)).map((x) => ({ id: x.id, kind: x.kind, name: String(x.name ?? '').slice(0, 32) }))
    : null;
  return { state: 'in', profile: { id: p.id, kind: p.kind, name: String(p.name ?? '').slice(0, 32), avatar: typeof p.avatar === 'string' ? p.avatar.slice(0, 32) : null }, ...(people ? { people } : {}) };
}

export function createLink({ installed, lang = 'es', mount = document.body, frame: frameUrl = DEFAULT_FRAME, who: knowsWho = false, kidsApp = false, contact = null } = {}) {
  const src = new URL(frameUrl, location.href);
  if (src.protocol !== 'https:' && src.hostname !== 'localhost' && src.hostname !== '127.0.0.1') throw new Error('the Link frame must be served over https');
  const LINK = src.origin; // the frame's origin: every message is checked against it, both ways
  // A frame on this page's own origin is told apart by a channel id in its address, not by event.source, which WebKit
  // and Chromium may set to this page for a message the frame posts from a promise or a timer (frame.js `post`).
  const ch = LINK === location.origin ? crypto.randomUUID() : null;
  if (ch) src.hash = `ch=${ch}`;
  const box = document.createElement('div');
  box.className = 'link-frame-box';
  const frame = document.createElement('iframe');
  frame.src = src.href;
  frame.title = 'Elffuss Link';
  frame.allow = `camera ${LINK}`;
  frame.setAttribute('referrerpolicy', 'no-referrer');
  box.append(frame);
  mount.append(box);

  const listeners = new Set();
  const calls = new Map();
  let rid = 1;
  let status = { status: 'loading', hub: null };
  let okPings = 0;
  let ready;
  let isReady = false;
  let wantView = null; // what the user asked for before the frame was up
  let who = null; // the last 'who' the frame sent (null: none yet)
  let hereAt = 0;
  const readyP = new Promise((r) => (ready = r));

  // the channel id goes both ways: the frame checks it on what this page sends, for the same reason (frame.js)
  const send = (m, transfer = []) => frame.contentWindow?.postMessage({ ns: 'lnk', v: 1, ...(ch ? { ch } : {}), ...m }, LINK, transfer);
  const emit = (e) => {
    for (const l of listeners) {
      try {
        l(e);
      } catch {
        /* a listener's problem */
      }
    }
  };

  window.addEventListener('message', (e) => {
    if (e.origin !== LINK) return;
    if (ch ? e.data?.ch !== ch : e.source !== frame.contentWindow) return;
    const m = e.data;
    if (!m || m.ns !== 'lnk' || m.v !== 1 || typeof m.t !== 'string') return;
    switch (m.t) {
      case 'status': {
        const first = status.status === 'loading';
        const was = status.status;
        status = { status: String(m.status), hub: m.hub && typeof m.hub === 'object' ? m.hub : null, tomb: !!m.tomb };
        peopleCan(m.people === true && status.status === 'online');
        if (status.status !== 'online') okPings = 0;
        if (first) {
          isReady = true;
          ready();
          send({ t: 'init', installed: !!installed(), lang, ...(knowsWho ? { who: true } : {}), ...(knowsWho && kidsApp ? { kidsApp: true } : {}), ...(contact ? { contact: true } : {}) });
          if (wantView) send({ t: 'view', view: wantView });
        }
        void was;
        emit({ type: 'status', ...status });
        return;
      }
      case 'pings':
        okPings = Number(m.okPings) | 0;
        return emit({ type: 'pings', okPings });
      case 'view-closed':
        box.classList.remove('shown');
        return emit({ type: 'view-closed' });
      case 'llm.tok':
        return calls.get(m.rid)?.onTok?.(String(m.text ?? ''));
      case 'llm.prefill':
        return calls.get(m.rid)?.onPrefill?.(m.phase);
      case 'llm.end': {
        const c = calls.get(m.rid);
        calls.delete(m.rid);
        return c?.resolve({ answer: String(m.answer ?? ''), tokens: m.tokens });
      }
      case 'llm.err': {
        const c = calls.get(m.rid);
        calls.delete(m.rid);
        return c?.reject(m);
      }
      // Kids (§27): what the screens need, from the rules the frame verified and keeps.
      case 'kids':
        // why: 'left' only when the device really left kids mode (frame.js kidsLeave); a plain {on:false} is «no child
        // here», which a frame whose storage the browser dropped also says
        // why: 'switch' when a child's seat on the Central's computer ends (spec local-profiles FR-062): the product
        // goes back to «¿Quién eres?», never to the adult chat
        kids = m.on === true ? { on: true, state: String(m.state), child: m.child, family: Array.isArray(m.family) ? m.family : [], tools: m.tools || {}, offline: m.offline || {}, filterSha256: m.filterSha256 ?? null, activityView: m.activityView, schedule: m.schedule ?? null } : { on: false, ...(m.why === 'left' || m.why === 'switch' ? { why: m.why } : {}) };
        return emit({ type: 'kids', ...kids });
      case 'kids-exit':
        box.classList.remove('shown');
        return emit({ type: 'kids-exit', ok: m.ok === true });
      // Who is seated on the Central's computer (spec local-profiles): only to a product that said `who`.
      case 'who': {
        if (!knowsWho) return;
        const w = whoFrom(m);
        if (!w) return;
        who = w;
        return emit({ type: 'who', ...w });
      }
      // The frame needs to be seen (a profile offer from the Central): the product opens its sheet.
      case 'attention':
        box.classList.add('shown');
        return emit({ type: 'attention', why: String(m.why || '') });
      // This person's messages at their Central (people/transport-central.js): sealed frames, both ways.
      case 'people.re': {
        const c = calls.get(m.rid);
        calls.delete(m.rid);
        return m.ok === true ? c?.resolve(m) : c?.reject(Object.assign(new Error(String(m.code)), { code: String(m.code) }));
      }
      case 'contact':
        return void contactFor(m);
      case 'people.ev':
        return m.b instanceof Uint8Array ? peopleTell({ type: 'ev', b: m.b }) : undefined;
      case 'people.lost':
        return peopleTell({ type: 'lost', id: String(m.id), how: m.how === 'expired' ? 'expired' : 'refused' });
      case 'people.meet':
        return peopleTell({ type: 'meet', id: String(m.id), link: String(m.link), name: String(m.name).slice(0, 32), central: String(m.central).slice(0, 40), hid: hidOf(m.hid) });
      case 'task.progress':
        return calls.get(m.rid)?.onProgress?.({ step: m.step | 0, steps: m.steps | 0 });
      case 'task.end': {
        const c = calls.get(m.rid);
        calls.delete(m.rid);
        // `png` carries the bytes whatever they are (its name is from before videos): `mime` says what they are, and
        // `bytes` is the same buffer under a name that fits a video too
        const mime = ['image/png', 'video/mp4', 'video/webm'].includes(m.mime) ? m.mime : 'image/png';
        return m.png instanceof ArrayBuffer ? c?.resolve({ png: m.png, bytes: m.png, mime, width: m.width | 0, height: m.height | 0 }) : c?.reject({ code: 'bad-result' });
      }
      case 'task.err': {
        const c = calls.get(m.rid);
        calls.delete(m.rid);
        return c?.reject(m);
      }
    }
  });
  let kids = { on: false, unknown: true };

  /** The frame asks for the person's name in this product, or for a contact invitation of theirs. */
  async function contactFor(m) {
    const answer = (x) => send({ t: 'contact.re', rid: m.rid, ...x });
    try {
      if (m.op === 'name') return answer({ ok: true, name: String((await contact.name()) ?? '') });
      if (m.op === 'make') return answer({ ok: true, link: String(await contact.make({ name: String(m.name ?? '').slice(0, 32) })) });
      if (m.op === 'drop') return await contact.drop(String(m.link ?? '')), answer({ ok: true });
      if (m.op === 'linked' && hidOf(m.hid)) return await contact.linked?.({ link: String(m.link ?? ''), hid: m.hid, central: String(m.central ?? '').slice(0, 40) }), answer({ ok: true });
      return answer({ ok: false });
    } catch {
      return answer({ ok: false });
    }
  }

  // This person's messages at their Central: `can` while it offers them and is connected; the calls of
  // people/transport-central.js createCentral().
  const peopleFns = new Set();
  let peopleOn = false;
  const peopleTell = (e) => {
    for (const fn of [...peopleFns]) fn(e);
  };
  function peopleCan(on) {
    if (on === peopleOn) return;
    peopleOn = on;
    if (!on) for (const [id, c] of calls) if (c.people) (calls.delete(id), c.reject(Object.assign(new Error('the Central is not connected'), { code: 'hub-gone' })));
    peopleTell({ type: 'can', can: on });
  }
  const peopleCall = (op, x = {}) =>
    new Promise((resolve, reject) => {
      const id = rid++;
      calls.set(id, { people: true, resolve, reject });
      send({ t: 'people', rid: id, op, ...x });
    });
  const people = {
    get can() {
      return peopleOn;
    },
    on(fn) {
      peopleFns.add(fn);
      return () => peopleFns.delete(fn);
    },
    home: async () => (await peopleCall('home')).home,
    own: async (b) => (await peopleCall('own', { b })).b,
    ask: async (to, b) => (await peopleCall('ask', { to, b })).b,
    out: async (to, b, { mb = false } = {}) => void (await peopleCall('out', { to, b, mb })),
    forward: async (inbox, cap) => void (await peopleCall('forward', { inbox, cap })),
    met: (id) => void peopleCall('met', { id }).catch(() => {}),
  };

  return {
    people,
    frame,
    box,
    ready: () => readyP,
    get status() {
      return status;
    },
    get okPings() {
      return okPings;
    },
    on(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    /** Show the visible panel (scanner or the Central's status). */
    show() {
      box.classList.add('shown');
      wantView = 'scan';
      if (isReady) send({ t: 'view', view: 'scan' });
    },
    hide() {
      box.classList.remove('shown');
      wantView = null;
      if (isReady) send({ t: 'view', view: 'hidden' });
    },
    connect() {
      send({ t: 'connect' });
    },
    /** The last 'who' the frame sent (spec local-profiles), or null. */
    get who() {
      return who;
    },
    /** Someone is using the chat: keeps the seat (at most once a minute). */
    whoHere() {
      const now = Date.now();
      if (!isReady || who?.state !== 'in' || now - hereAt < HERE_EVERY) return;
      hereAt = now;
      send({ t: 'who.here' });
    },
    /** «Cambiar de persona»: an adult leaves at once; for a child the frame asks the parents' code. */
    whoSwitch() {
      readyP.then(() => send({ t: 'who.switch' }));
    },
    /** Kids (§27): the last state the frame sent ({on:false, unknown:true} before it spoke). */
    get kids() {
      return kids;
    },
    /** Ask the frame for the kids state again (answered by a 'kids' event). */
    kidsGet() {
      if (isReady) send({ t: 'kids.get' });
    },
    /** The parents' lock: the frame draws its keypad over everything; a 'kids-exit' event says how it went. */
    kidsExit() {
      box.classList.add('shown');
      wantView = null;
      readyP.then(() => send({ t: 'kids.exit' }));
    },
    /** Back in kids mode after a parent's exit. */
    kidsResume() {
      if (isReady) send({ t: 'kids.resume' });
    },
    /**
     * A picture made by the Central: {task: 'text-to-image', prompt, tool?, seed?, quick?} or, from a photo,
     * {task: 'image-to-image', style, image: ArrayBuffer, mime: 'image/jpeg'|'image/png', tool?} (≤ 1024 px a side,
     * ≤ 2 MiB; styles: proto/schemas.js PHOTO_STYLES), the kids suite's {task: 'cutout', image, mime} (a PNG with
     * transparency back) and {task: 'image-to-video', image, mime, move?} (moves: VIDEO_MOVES; a video back) →
     * {png: ArrayBuffer, bytes (the same), mime: 'image/png'|'video/mp4'|'video/webm', width, height}. The frame checked the bytes (PNG signature, ≤ 2048 px, size, sha256). Rejects with {code,
     * message, resume?}; an AbortError-like {code: 'aborted'} when `signal` stops it.
     */
    task(req, { onProgress, signal } = {}) {
      return new Promise((resolve, reject) => {
        const id = rid++;
        calls.set(id, { resolve, reject, onProgress });
        if (signal?.aborted) {
          calls.delete(id);
          return reject({ code: 'aborted', name: 'AbortError' });
        }
        signal?.addEventListener('abort', () => send({ t: 'task.abort', rid: id }), { once: true });
        // `quick`: the picture with an answer (one step, 512 px). 'image-to-image': `style` and the photo as `image`
        // (an ArrayBuffer, handed over) with its `mime`; the frame and the Central check it before anything decodes it.
        const photo = ['image-to-image', 'cutout', 'image-to-video'].includes(req.task) && req.image instanceof ArrayBuffer ? req.image : null;
        readyP.then(() =>
          send(
            {
              t: 'task.run', rid: id, task: req.task, prompt: req.prompt ?? '', ...(req.tool ? { tool: req.tool } : {}), ...(Number.isSafeInteger(req.seed) ? { seed: req.seed } : {}),
              ...(req.quick === true ? { quick: true } : {}), ...(photo ? { image: photo, mime: req.mime } : {}),
              ...(req.style ? { style: req.style } : {}), ...(req.move ? { move: req.move } : {}),
            },
            photo ? [photo] : [],
          ),
        );
      });
    },
    /** Raw remote turn; provider-remote.js wraps it with the engine's contract. */
    llm(req, { onTok, onPrefill, signal } = {}) {
      return new Promise((resolve, reject) => {
        const id = rid++;
        calls.set(id, { resolve, reject, onTok, onPrefill });
        const abort = () => send({ t: 'llm.abort', rid: id });
        if (signal?.aborted) {
          calls.delete(id);
          return reject({ code: 'aborted', name: 'AbortError', partial: '' });
        }
        signal?.addEventListener('abort', abort, { once: true });
        send({ t: 'llm.start', rid: id, ...req });
      });
    },
  };
}
