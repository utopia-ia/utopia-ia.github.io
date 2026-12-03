// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// DOM helpers for Link pages. Text only ever goes through textContent (names,
// fingerprints and anything a peer sent are untrusted, §5.4, §9.2); there is
// no innerHTML anywhere, and Trusted Types enforcement makes sure of it.

export function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === false || v == null) continue;
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of kids.flat()) if (c != null && c !== false) e.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return e;
}

export const $ = (sel, root = document) => root.querySelector(sel);

/**
 * A button that must be HELD for `ms` to act, and is disabled for 1 s after it
 * appears and after any focus change (DoubleClickjacking, §5.6).
 */
export function holdButton(label, onHeld, { ms = 1000, cls = 'btn primary' } = {}) {
  const b = el('button', { type: 'button', class: `${cls} hold`, text: label });
  const fill = el('span', { class: 'hold-fill', 'aria-hidden': 'true' });
  b.append(fill);
  let timer = null;
  let armedAt = 0;
  const arm = () => {
    b.disabled = true;
    armedAt = Date.now();
    setTimeout(() => (b.disabled = false), 1000);
  };
  const stop = () => {
    clearTimeout(timer);
    timer = null;
    b.classList.remove('holding');
  };
  const start = (e) => {
    if (b.disabled || !e.isTrusted || Date.now() - armedAt < 1000) return;
    b.classList.add('holding');
    fill.style.transitionDuration = `${ms}ms`;
    timer = setTimeout(() => {
      stop();
      onHeld();
    }, ms);
  };
  b.addEventListener('pointerdown', start);
  b.addEventListener('pointerup', stop);
  b.addEventListener('pointerleave', stop);
  b.addEventListener('keydown', (e) => (e.key === ' ' || e.key === 'Enter') && !e.repeat && start(e));
  b.addEventListener('keyup', stop);
  window.addEventListener('blur', arm);
  document.addEventListener('visibilitychange', arm);
  queueMicrotask(arm);
  return b;
}

export function ago(ms) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return 'ahora';
  if (s < 3600) return `hace ${Math.round(s / 60)} min`;
  if (s < 86400) return `hace ${Math.round(s / 3600)} h`;
  return `hace ${Math.round(s / 86400)} días`;
}
