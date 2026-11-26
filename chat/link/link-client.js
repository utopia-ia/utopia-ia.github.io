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
    }
  });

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
