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

const DEFAULT_FRAME = 'https://link.elffuss.com/frame';

export function createLink({ installed, lang = 'es', mount = document.body, frame: frameUrl = DEFAULT_FRAME } = {}) {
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
        if (status.status !== 'online') okPings = 0;
        if (first) {
          isReady = true;
          ready();
          send({ t: 'init', installed: !!installed(), lang });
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
        kids = m.on === true ? { on: true, state: String(m.state), child: m.child, family: Array.isArray(m.family) ? m.family : [], tools: m.tools || {}, offline: m.offline || {}, filterSha256: m.filterSha256 ?? null, activityView: m.activityView, schedule: m.schedule ?? null } : { on: false, ...(m.why === 'left' ? { why: 'left' } : {}) };
        return emit({ type: 'kids', ...kids });
      case 'kids-exit':
        box.classList.remove('shown');
        return emit({ type: 'kids-exit', ok: m.ok === true });
      // The frame needs to be seen (a profile offer from the Central): the product opens its sheet.
      case 'attention':
        box.classList.add('shown');
        return emit({ type: 'attention', why: String(m.why || '') });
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

  return {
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
