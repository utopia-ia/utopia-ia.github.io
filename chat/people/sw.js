// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
// «Personas»: the notice when one of your people writes and Elffuss is closed. mb.elffuss.com sends a Web Push with NO
// payload (people/home: nothing to read, nothing to encrypt): this worker only says that something came, and opening
// it opens the chat, which fetches and opens the messages itself. It never holds a key and never reads the store.
//
// Its scope is /chat/people/ only: it controls no page and leaves the chat's own worker (/coi-sw.js, scope /) alone.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

const TEXT = {
  es: { title: 'Elffuss', body: 'Tienes un mensaje nuevo de una de tus personas.' },
  en: { title: 'Elffuss', body: 'You have a new message from one of your people.' },
};

self.addEventListener('push', (e) => {
  const t = TEXT[String(self.navigator?.language || '').toLowerCase().startsWith('es') ? 'es' : 'en'];
  // Always a notice for every push: the browser asks for one (userVisibleOnly), and mb pushes only when no open page
  // is watching the inbox. One tag: a second message replaces the first notice instead of piling up.
  e.waitUntil(self.registration.showNotification(t.title, { body: t.body, tag: 'elffuss-people', renotify: true, icon: '/chat/img/icon-192.png', badge: '/chat/img/icon-192.png', data: { url: '/?personas' } }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || '/?personas', self.location.origin).href;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const open = wins.find((w) => new URL(w.url).origin === self.location.origin);
    if (open) {
      await open.focus();
      open.postMessage({ type: 'elffuss-people-open' });
      return;
    }
    await self.clients.openWindow(url);
  })());
});
