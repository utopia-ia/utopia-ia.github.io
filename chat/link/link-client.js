// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// The product's side of Link (spec §4.5): embeds https://link.elffuss.com/frame
// and speaks the narrow `lnk` postMessage RPC with it. Exact origin both ways;
// messages are checked; nothing of the Link keys or records ever reaches the
// product. Copied into products by pin (sync script + PIN.json, like @elffuss/ai).
//
// One frame per page. It stays in the page always (moving an iframe reloads it):
// hidden as a 1-pixel box, or shown as the visible panel (scanner, SAS,
// «Usar esta Central») when the user opens it from the app's settings.

const LINK = 'https://link.elffuss.com';

export function createLink({ installed, lang = 'es', mount = document.body } = {}) {
  const box = document.createElement('div');
  box.className = 'link-frame-box';
  const frame = document.createElement('iframe');
  frame.src = `${LINK}/frame`;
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

  const send = (m) => frame.contentWindow?.postMessage({ ns: 'lnk', v: 1, ...m }, LINK);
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
    if (e.origin !== LINK || e.source !== frame.contentWindow) return;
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
        kids = m.on === true ? { on: true, state: String(m.state), child: m.child, family: Array.isArray(m.family) ? m.family : [], tools: m.tools || {}, offline: m.offline || {}, filterSha256: m.filterSha256 ?? null, activityView: m.activityView, schedule: m.schedule ?? null } : { on: false };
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
        return m.png instanceof ArrayBuffer ? c?.resolve({ png: m.png, mime: 'image/png', width: m.width | 0, height: m.height | 0 }) : c?.reject({ code: 'bad-result' });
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
     * A picture made by the Central: {task: 'text-to-image', prompt, tool?, seed?} → {png: ArrayBuffer, mime,
     * width, height}. The frame checked the bytes (PNG signature, ≤ 2048 px, size, sha256). Rejects with {code,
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
        readyP.then(() => send({ t: 'task.run', rid: id, task: req.task, prompt: req.prompt, ...(req.tool ? { tool: req.tool } : {}), ...(Number.isSafeInteger(req.seed) ? { seed: req.seed } : {}) }));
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
