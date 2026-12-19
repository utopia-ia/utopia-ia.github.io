// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// The Central's «no» in the chat's words (Link spec 001, deployment step 2): its limit, a pause its owner put on this
// device or person, its owner's hours for the others. Said once as a calm line, not as an error: the turn goes on with
// this device's own model. Built here from the code and the time the Central gives, never from the Central's own text
// (what comes from another computer is not shown as it is). The time is the Central's clock, as it sends it.

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

const TEXT = {
  es: {
    quotaUntil: (h) => `Has llegado al límite de tu Central hasta las ${h}.`,
    quota: 'Has pedido mucho a tu Central en poco tiempo. Espera un rato.',
    pausedUntil: (h) => `Tu Central te ha puesto en pausa hasta las ${h}.`,
    busy: 'Tu Central está ocupada.',
    closedUntil: (h) => `Tu Central no atiende ahora. Vuelve a las ${h}.`,
    closed: 'Tu Central no atiende ahora.',
  },
  en: {
    quotaUntil: (h) => `You have reached your Central's limit until ${h}.`,
    quota: 'You have asked your Central for a lot in a short time. Wait a while.',
    pausedUntil: (h) => `Your Central has paused you until ${h}.`,
    busy: 'Your Central is busy.',
    closedUntil: (h) => `Your Central is not answering now. Come back at ${h}.`,
    closed: 'Your Central is not answering now.',
  },
};

/** The time a refusal gives back («HH:MM»), or '' when it gives none or something else. */
export const resumeOf = (e) => (HHMM.test(String(e?.resume ?? '')) ? e.resume : '');

/**
 * The words for the Central's refusal `e` ({code, resume?}): 'quota', 'busy' (with a time: a pause by its owner) or
 * 'schedule'. null for anything else (a lost Central, an error), which the chat treats as before.
 */
export function centralNo(e, lang = 'es') {
  const L = TEXT[lang] || TEXT.en;
  const h = resumeOf(e);
  switch (e?.code) {
    case 'quota':
      return h ? L.quotaUntil(h) : L.quota;
    case 'busy':
      return h ? L.pausedUntil(h) : L.busy;
    case 'schedule':
      return h ? L.closedUntil(h) : L.closed;
    default:
      return null;
  }
}

const REFUSAL = {
  es: {
    policy: 'Tu Central no hace eso.',
    scope: 'Este aparato no puede pedir imágenes ni vídeos a tu Central.',
    suspended: 'Este aparato está en pausa en tu Central.',
  },
  en: {
    policy: 'Your Central does not make that.',
    scope: 'This device cannot ask your Central for pictures or videos.',
    suspended: 'This device is paused on your Central.',
  },
};

/**
 * The words for a picture or video the Central refused for a rule (spec 001-suite-central-library FR-004): a request it
 * does not make ('policy'), a device it does not serve ('scope', 'suspended'). The device does not make it either.
 * null for anything else: a Central that is gone or not ready, where the device may try (media-tools.js).
 */
export function centralRefusal(e, lang = 'es') {
  return (REFUSAL[lang] || REFUSAL.en)[e?.code] ?? null;
}
