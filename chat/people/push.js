// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
// «Avisarme cuando me escriban»: a Web Push subscription for this device's inbox at mb (people/sw.js shows the notice).
// Asked only when the person taps it, never on load. Where the browser has no push (an iPhone tab that is not the app
// on the home screen, a copy of the site), the option is not offered at all.
//
//   pushState()          'on' | 'off' | 'denied' | 'unsupported'
//   enablePush(core, mb) asks, subscribes and hands the subscription to mb; returns the new state
const SW = '/chat/people/sw.js';
const SCOPE = '/chat/people/';

export function pushSupported() {
  return typeof navigator !== 'undefined' && 'serviceWorker' in navigator && typeof PushManager !== 'undefined' && typeof Notification !== 'undefined';
}

async function registration() {
  const reg = (await navigator.serviceWorker.getRegistration(SCOPE)) || (await navigator.serviceWorker.register(SW, { scope: SCOPE }));
  if (reg.active) return reg;
  const w = reg.installing || reg.waiting;
  await new Promise((resolve) => {
    if (!w) return resolve();
    w.addEventListener('statechange', () => { if (w.state === 'activated') resolve(); });
  });
  return reg;
}

export async function pushState() {
  if (!pushSupported()) return 'unsupported';
  if (Notification.permission === 'denied') return 'denied';
  if (Notification.permission !== 'granted') return 'off';
  const reg = await navigator.serviceWorker.getRegistration(SCOPE);
  return (await reg?.pushManager.getSubscription()) ? 'on' : 'off';
}

export async function enablePush(core, mb) {
  if (!pushSupported()) return 'unsupported';
  const perm = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
  if (perm !== 'granted') return perm === 'denied' ? 'denied' : 'off';
  const reg = await registration();
  const key = await mb.vapidKey();
  let sub = await reg.pushManager.getSubscription();
  // a subscription made with another server key cannot carry mb's pushes: start again
  if (sub && sub.options?.applicationServerKey && !same(new Uint8Array(sub.options.applicationServerKey), key)) { await sub.unsubscribe(); sub = null; }
  sub ||= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  await core.setPush(sub.toJSON());
  return 'on';
}

function same(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
