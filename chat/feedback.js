// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
// Like, dislike and report: the only way the chat sends anything about a conversation, and only when the visitor
// chooses it. A thumb under an answer, or «Report this chat» at the end, opens one box: what goes and how, a countdown
// of 8 seconds to stop it (Cancel, Escape), and the exact request body in a folded preview. Opening the preview stops
// the countdown for good: then only «Send now» or «Cancel». The box scrolls into view when it opens and when its
// countdown starts, and the countdown only runs while its head line and Cancel can be seen: a hidden tab, a box
// scrolled away, under the composer or the menu drawer, keeps the time it had. A turn that starts pauses it.
//
// What goes is built from the chat as stored in this browser and anonymized here first (feedback-payload.js, and
// anonymize.js, which every visitor's page fetches soon after it opens, so that fetch says nothing about who sends
// feedback). Any failure while building it means nothing is sent. Nothing is sent either when the visitor cancels,
// switches chats, starts a new one, deletes this one, closes or leaves the tab, or is offline, and nothing is ever sent
// again without being asked: one POST at a time to this site's /proxy/feedback, without cookies, referrer, keepalive,
// beacon or queue. The server keeps the payload and nothing else (no address, nothing that says who sent it).
import * as store from './store.js';
import { buildPayload, markParts } from './feedback-payload.js';

const COUNTDOWN_MS = 8000;
const TICK_MS = 250;
const RESUME_MS = 3000;              // a countdown that comes back into sight has at least this long left
const PENDING = ['preparing', 'counting', 'paused'];
const BOX_ID = 'fb-box';             // the report button's aria-controls

let t = (k) => k;
let live = (fn) => fn();
let unlive = () => {};
let region = null;
let turnRunning = () => false;
let settled = () => {};
let open = null;                     // the one box on the page
let inflight = null;                 // the one request on its way, also once its box is gone (another chat opened)

export function init(o) {
  t = o.t; live = o.live; unlive = o.unlive; region = o.liveRegion || null; turnRunning = o.turnRunning || turnRunning; settled = o.settled || settled;
  document.addEventListener('keydown', onKey);
}

// The request, the same for every feedback: same origin, no cookie, no referrer, no redirect, never kept alive. Its mode
// is the default «cors»: with «same-origin» and no referrer, Safari, every iOS browser and Firefox send «Origin: null»,
// which the server refuses as cross-site (the Fetch standard's rule for a POST that is not cors).
export const REQUEST = Object.freeze({
  method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer', keepalive: false,
  headers: Object.freeze({ 'Content-Type': 'application/json' }),
});

// The anonymizer, fetched once per page. preload() asks for it soon after every page opens (chat.js, when feedback is
// on): fetched only on the first click, its line in the site's access log would carry the address of whoever was
// about to send feedback, seconds before it arrived. A fetch that failed is tried again when a box is prepared.
let anonP = null;
const anonymizer = () => (anonP ??= import('./anonymize.js').catch((e) => { anonP = null; throw e; }));
export function preload() {
  const go = () => { anonymizer().catch(() => { /* a box being prepared tries again, and says so if it fails */ }); };
  const idle = () => (globalThis.requestIdleCallback ? requestIdleCallback(go, { timeout: 4000 }) : setTimeout(go, 1500));
  if (document.readyState === 'complete') idle(); else addEventListener('load', idle, { once: true });
}

// The live region says what changed, never each second. The same words twice are said twice: it is emptied first.
function say(text) {
  if (!region) return;
  region.textContent = '';
  requestAnimationFrame(() => { region.textContent = text; });
}

// Escape, with the focus on the thumbs, the box or the report button, stops a box that has not gone yet, and only
// that (not also the side menu: chat.js closes it on any Escape that reaches the window).
function onKey(e) {
  if (e.key !== 'Escape' || !open || !PENDING.includes(open.state)) return;
  if (!e.target?.closest?.('.fb-row, .fb-box, #thread-foot')) return;
  e.stopPropagation();
  e.preventDefault();
  close(open, true);
}

const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const button = (cls) => { const b = el('button', 'mini-btn' + (cls ? ' ' + cls : '')); b.type = 'button'; return b; };

// The action of the box open for this owner (an answer, or 'report'), while it has not been closed.
export function pending(owner) { return open && open.owner === owner ? open.action : null; }
// A report box that has not gone yet (a turn that starts closes it; one being sent finishes and says how it went).
export function pendingReport() { return !!open && open.action === 'report' && PENDING.includes(open.state); }
// A request is on its way (for this owner, or any): nothing else starts until it knows how it went, also when its box
// was closed by opening another chat and that chat is opened again.
export function busy(owner) { return !!inflight && (owner === undefined || inflight.owner === owner); }
// …the rating of this answer of this chat is on its way (the chat may have been read again from the store since).
export function sendingFor(chatId, index) { return !!inflight && inflight.chatId === chatId && inflight.ratedIndex === index; }
export function cancelAll() { if (open) close(open, PENDING.includes(open.state)); }
// A turn that starts: a box still counting waits for the person («Send now» or «Cancel»), since the thread moves.
export function pauseAll() { if (open && open.state === 'counting') pause(open); }

// o: { action: 'like' | 'dislike' | 'report', owner, trigger (an element, or a function that gives the current one),
//      mount(box) (puts the box in the page), chatId, ratedIndex, expect: { role, content }, model, build, lang, onSent }
export function start(o) {
  // One request at a time: a box that is sending keeps its outcome, and nothing else starts meanwhile.
  if (inflight) return null;
  if (open) {
    const same = open.owner === o.owner && open.action === o.action && PENDING.includes(open.state);
    close(open, same);
    if (same) return null;           // the same control again: it stops its own box
  }
  const box = { ...o, state: 'preparing', why: null, body: '', cut: null, total: COUNTDOWN_MS, left: 0, deadline: 0, frozen: false, timer: 0, sent: false, closed: false };
  box.total = Number(globalThis.__chatFeedback?.countdownMs) > 0 ? Number(globalThis.__chatFeedback.countdownMs) : COUNTDOWN_MS;
  box.trig = () => (typeof o.trigger === 'function' ? o.trigger() : o.trigger);
  open = box;
  build(box);
  trigger(box, true);
  o.mount(box.root);
  live(box.paint);
  reveal(box);                       // after its first paint, so its whole height comes into view
  prepare(box);
  return box;
}

// What the control that opened the box says: a thumb is pressed while its box is open, and stays pressed once its
// rating went (chat.js paints it from then on); «Report this chat» opens a panel, so it says expanded, and which.
function trigger(box, on) {
  const el = box.trig();
  if (!el) return;
  if (box.action === 'report') {
    el.setAttribute('aria-expanded', String(on));
    if (on) el.setAttribute('aria-controls', BOX_ID); else el.removeAttribute('aria-controls');
  } else if (on || !box.sent) el.setAttribute('aria-pressed', String(on));
}

// The box comes into view in the thread: only the thread scrolls, never the page (the chat's page does not scroll, yet a
// scrollIntoView could still move it, and the top bar and the composer with it). The nearest edge, or its top when it is
// taller than the thread's view; the focus stays on the thumb.
function reveal(box) {
  const sc = !box.closed && box.root.isConnected ? box.root.closest('.scroller') : null;
  if (!sc) return;
  const r = box.root.getBoundingClientRect(), v = sc.getBoundingClientRect();
  let dy = r.bottom > v.bottom ? r.bottom - v.bottom : 0;
  if (r.top - dy < v.top) dy = r.top - v.top;
  if (Math.abs(dy) >= 1) sc.scrollBy({ top: dy, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
}

// Can the person see the head line and Cancel right now? The topmost element at the middle of each must be the box's
// own: scrolled out of the thread's view, under the composer or the top bar, behind the menu drawer or a sheet, it is
// not, and the countdown waits.
function inSight(box) {
  for (const el of [box.ui.head, box.ui.cancel]) {
    if (el.hidden) continue;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return false;
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    if (!hit || !box.root.contains(hit)) return false;
  }
  return true;
}

function build(box) {
  const root = el('div', 'fb-box');
  root.id = BOX_ID;
  const head = el('p', 'fb-head');
  const bar = el('div', 'fb-bar'); const fill = el('i'); bar.append(fill); bar.setAttribute('aria-hidden', 'true');
  const what = el('p', 'fb-what');
  const details = el('details', 'fb-preview');
  const summary = el('summary');
  const cutLine = el('p', 'fb-cut');
  const pre = el('pre', 'fb-json'); pre.tabIndex = 0;
  details.append(summary, cutLine, pre);
  const actions = el('div', 'fb-actions');
  const cancel = button(), sendNow = button(), retry = button(), shut = button();
  actions.append(cancel, sendNow, retry, shut);
  root.append(head, bar, what, details, actions);
  // A late click (the box has just started sending) is not a cancel: what is in flight says how it went.
  cancel.addEventListener('click', () => { if (PENDING.includes(box.state)) close(box, true); });
  sendNow.addEventListener('click', () => send(box));
  retry.addEventListener('click', () => again(box));
  shut.addEventListener('click', () => close(box, box.state === 'offline' || box.state === 'failed'));
  // Opening the preview stops the countdown for good; closing it does not start it again.
  details.addEventListener('toggle', () => { if (details.open && box.state === 'counting') pause(box); });
  box.root = root;
  box.ui = { head, bar, fill, what, details, summary, cutLine, pre, actions, cancel, sendNow, retry, shut };
  box.shown = -1;
  box.paint = () => paint(box);
  // A tab that goes hidden keeps the time left at once (a hidden tab's timers run late); the next tick in sight thaws it.
  box.onVis = () => { if (box.state === 'counting' && document.hidden) freeze(box); };
}

const seconds = (box) => Math.max(0, Math.ceil(box.left / 1000));
const WHY_TEXT = { busy: 'fbBusy', daily: 'fbDaily', prep: 'fbPrepFailed', server: 'fbFailed' };
function headText(box) {
  switch (box.state) {
    case 'preparing': return t('fbPreparing');
    case 'counting': return t(box.action === 'like' ? 'fbHeadGood' : box.action === 'dislike' ? 'fbHeadBad' : 'fbHeadReport', seconds(box));
    case 'paused': return t('fbPaused');
    case 'sending': return t('fbSending');
    case 'sent': return t('fbSent');
    case 'offline': return t('fbOffline');
    case 'unsure': return t('fbUnsure');
    default: return t(WHY_TEXT[box.why] || 'fbFailed');
  }
}
// Drawn on screen: not hidden, not inside something hidden or a closed preview.
const rendered = (e) => e.isConnected && !e.closest('[hidden]') && e.getClientRects().length > 0;
function paint(box) {
  if (box.closed) return;
  const u = box.ui, s = box.state;
  const focused = box.root.contains(document.activeElement) ? document.activeElement : null;
  u.head.textContent = headText(box);
  box.shown = s === 'counting' ? seconds(box) : -1;
  u.bar.hidden = s !== 'counting';
  u.fill.style.setProperty('--fb-left', String(box.total ? Math.max(0, Math.min(1, box.left / box.total)) : 1));
  u.what.textContent = t('fbWhat');
  u.what.hidden = s === 'sent';
  u.details.hidden = s === 'preparing' || s === 'sent' || !box.body;
  u.summary.textContent = t('fbShow');
  u.pre.setAttribute('role', 'region');
  u.pre.setAttribute('aria-label', t('fbExact'));
  const cut = box.cut && (box.cut.dropped || box.cut.shortened);
  u.cutLine.hidden = !cut;
  u.cutLine.textContent = cut ? t('fbCut', box.cut.dropped, box.cut.shortened) : '';
  u.cancel.textContent = t('fbCancel');
  u.cancel.hidden = !PENDING.includes(s);
  u.sendNow.textContent = t('fbSendNow');
  u.sendNow.hidden = s !== 'paused';
  u.retry.textContent = t('fbTryAgain');
  // Not after «it may not have arrived» (a second try could store it twice), nor after the day's share is used up.
  u.retry.hidden = !(s === 'offline' || (s === 'failed' && box.why !== 'prep' && box.why !== 'daily'));
  u.shut.textContent = t('fbClose');
  u.shut.hidden = !(s === 'offline' || s === 'unsure' || s === 'failed');
  u.actions.hidden = [u.cancel, u.sendNow, u.retry, u.shut].every((b) => b.hidden);
  // What had the focus and is not drawn now (a button gone, the preview hidden once sent): back to the thumb or the
  // report button, never lost to the page.
  if (focused && !rendered(focused)) box.trig()?.focus({ preventScroll: true });
}
// Each tick only touches the number and the bar.
function paintCount(box) {
  const u = box.ui;
  if (seconds(box) !== box.shown) { box.shown = seconds(box); u.head.textContent = headText(box); }
  u.fill.style.setProperty('--fb-left', String(box.total ? Math.max(0, Math.min(1, box.left / box.total)) : 1));
}
function setState(box, state, why = null) {
  box.state = state;
  box.why = why;
  paint(box);
  try { box.onState?.(state); } catch { /* the thumbs' look; the box goes on */ }
}

async function prepare(box) {
  try {
    const anon = await anonymizer();
    const rec = await store.get(box.chatId);
    if (!rec) throw new Error('chat not stored');
    const r = buildPayload(rec, { action: box.action, ratedIndex: box.ratedIndex, expect: box.expect, build: box.build, model: box.model, lang: box.lang }, anon);
    if (box.closed) return;
    box.body = r.body;
    box.cut = r.cut;
    const u = box.ui;
    for (const part of markParts(r.body)) u.pre.append(part.mark ? el('mark', null, part.text) : document.createTextNode(part.text));
    if (u.pre.textContent !== r.body) throw new Error('preview');
    countdown(box);
  } catch (e) {
    if (box.closed) return;
    // Only why it failed, never a word of the chat.
    console.warn('[feedback] nothing sent: it could not be prepared', e?.name || '', String(e?.message || '').slice(0, 80));
    setState(box, 'failed', 'prep');
    say(t('fbPrepFailed'));
  }
}

function countdown(box) {
  stopTimer(box);
  // A turn is running and the thread moves under the box: it waits for the person instead.
  if (turnRunning()) { pause(box); return; }
  box.left = box.total;
  box.deadline = performance.now() + box.total;
  box.frozen = document.hidden;
  document.addEventListener('visibilitychange', box.onVis);
  setState(box, 'counting');
  reveal(box);
  say(t('fbAnnounce', seconds(box)));
  box.timer = setInterval(() => tick(box), TICK_MS);
}
function freeze(box) {
  if (box.frozen) return;
  box.left = Math.max(0, box.deadline - performance.now());
  box.frozen = true;
}
function thaw(box) {
  if (!box.frozen) return;
  box.left = Math.max(box.left, Math.min(box.total, RESUME_MS));
  box.deadline = performance.now() + box.left;
  box.frozen = false;
}
function tick(box) {
  if (box.state !== 'counting' || box.closed) return stopTimer(box);
  // The preview was opened (its toggle event comes later, in a task of its own): it stops here, before anything goes.
  if (box.ui.details.open) return pause(box);
  // Only while it can be seen: a hidden tab, or a box out of sight, keeps the time that was left.
  if (document.hidden || !inSight(box)) return freeze(box);
  thaw(box);
  box.left = Math.max(0, box.deadline - performance.now());
  paintCount(box);
  if (box.left <= 0) send(box);
}
function stopTimer(box) {
  if (box.timer) clearInterval(box.timer);
  box.timer = 0;
  document.removeEventListener('visibilitychange', box.onVis);
}
function pause(box) {
  stopTimer(box);
  setState(box, 'paused');
  say(t('fbPaused'));
}
// Try again: a fresh countdown with the same body, so every try can be stopped like the first.
function again(box) {
  if (box.closed) return;
  if (navigator.onLine === false) { setState(box, 'offline'); say(t('fbOffline')); return; }
  box.ui.details.open = false;
  countdown(box);
}

async function send(box) {
  if (box.closed || (box.state !== 'counting' && box.state !== 'paused') || !box.body || inflight) return;
  stopTimer(box);
  if (navigator.onLine === false) { setState(box, 'offline'); say(t('fbOffline')); return; }
  inflight = box;
  setState(box, 'sending');
  let res;
  try {
    res = await fetch(location.origin + '/proxy/feedback', { ...REQUEST, body: box.body, signal: AbortSignal.timeout(20000) });
  } catch (e) {
    const offline = e?.name === 'TypeError' && navigator.onLine === false;
    // It may have arrived: a rating stays given, so that it is never sent twice.
    if (!offline) try { await box.onUnsure?.(); } catch { /* the thumb's state */ }
    return settle(box, offline ? 'offline' : 'unsure');
  }
  if (res.ok) {
    box.sent = true;
    try { await box.onSent?.(); } catch { /* the thumb's state; the feedback itself has arrived */ }
    return settle(box, 'sent');
  }
  // 429 is the short-term limit, or with «daily-limit» this sender's share of the day (until 00:00 UTC).
  const why = res.status === 429 ? (res.headers.get('X-Feedback-Error') === 'daily-limit' ? 'daily' : 'busy') : 'server';
  settle(box, 'failed', why);
}
// How a request went: in its box, or, when the box was closed meanwhile (another chat opened), said all the same.
function settle(box, state, why = null) {
  if (inflight === box) inflight = null;
  const text = state === 'sent' ? 'fbSent' : state === 'offline' ? 'fbOffline' : state === 'unsure' ? 'fbUnsure' : WHY_TEXT[why] || 'fbFailed';
  if (!box.closed) setState(box, state, why); else box.state = state;
  say(t(text));
  try { settled(); } catch { /* the thumbs' look */ }
}

// Removes the box. `notSent`: what it would have sent did not go, and the live region says so.
function close(box, notSent) {
  if (box.closed) return;
  box.closed = true;
  stopTimer(box);
  unlive(box.paint);
  const hadFocus = box.root.contains(document.activeElement);
  box.root.remove();
  if (open === box) open = null;
  trigger(box, false);
  if (hadFocus) box.trig()?.focus({ preventScroll: true });
  if (notSent && !box.sent) say(t('fbNotSent'));
  try { box.onState?.('closed'); } catch { /* the thumbs' look */ }
}

// A page that goes away (a closed tab, another page, the back-forward cache) takes its countdown with it: a page
// brought back from that cache must not resume one and send.
addEventListener('pagehide', cancelAll);
