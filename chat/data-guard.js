// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
// The browser's side of the chat's data floor (data-ver.js; ops/deploy-live.sh keeps the server's side). What the chat
// keeps lives only in this browser, so code older than it must stop before it reads or writes anything: a release
// served again by mistake, or a page left open from before an update. This module is the first import of chat.js:
// when this browser keeps data in a newer format than this code knows, it says so on the page and throws, and with it
// no other module of the chat runs. Otherwise it raises the number kept here to this code's.
//
//   2  the Central's own computer (Link spec local-profiles): each person's things under `@<profile id>`, and the
//      things from before moved to their owner and deleted where they were (FR-082). A chat at 1 would see empty
//      stores there and look like lost data.
import { CHAT_DATA_VER } from './data-ver.js';

export const DATA_KEY = 'elffuss-data-ver';      // the computer's (seat.js COMPUTER_KEYS)

function stop(kept) {
  const say = () => {
    const box = document.createElement('div');
    box.className = 'newer-data';
    box.setAttribute('role', 'alert');
    const es = document.documentElement.lang === 'es';
    box.textContent = es
      ? 'Esta página de Elffuss es más antigua que lo que guarda tu navegador. Recárgala para abrir la versión nueva; no se ha tocado nada.'
      : 'This Elffuss page is older than what your browser keeps. Reload it to open the new version; nothing was touched.';
    document.body.replaceChildren(box);
  };
  if (document.body) say(); else addEventListener('DOMContentLoaded', say, { once: true });
  throw Object.assign(new Error(`this browser keeps the chat's data in format ${kept}; this code knows up to ${CHAT_DATA_VER}`), { name: 'NewerData' });
}

let kept = null;
try { kept = localStorage.getItem(DATA_KEY); } catch { /* storage blocked: nothing is kept, nothing to misread */ }
if (kept !== null) {
  const n = /^[1-9][0-9]?$/.test(kept) ? Number(kept) : NaN;
  if (!(n <= CHAT_DATA_VER)) stop(kept);       // newer, or not a format number: never guessed at
}
if (kept !== String(CHAT_DATA_VER)) {
  try { localStorage.setItem(DATA_KEY, String(CHAT_DATA_VER)); } catch { /* blocked */ }
}
