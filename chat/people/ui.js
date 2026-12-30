// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
// «Personas» on screen (001 people-in-chat F3; the screens the owner approved, 18–22): one sheet with one's people, inviting
// by link or QR, accepting an invitation, a chat with one person, their card, the eighteen words; and, in the box of
// the Elffuss chat, the @ that lists one's people and «dile a Vilma …», which never reaches the model: a card shows
// exactly what goes and nothing goes without «Enviar». people/core.js does the work; this file only paints.
//
//   const people = createPeopleUi({ dialog, lang: () => 'es', input, form, unread: (n) => …, clear })
//                                 clear(): put away what else covers the page, before a sheet nobody asked for opens
//   people.open()                 the list            people.openChat(personId)
//   people.pick()                 «Añadir persona a la conversación»: choose someone, or invite
//   people.intercept(text)        true when the box's text was for a person (then the chat sends nothing)
//   people.invitation(text)       an invitation link that arrived (https://elffuss.com/i#… → /#i=…)
import { createPeople, PeopleError } from './core.js';
import { IdbStore, directory, identityDbName, sealedStore } from './store.js';
import { createMb } from '../link/people/transport-mb.js';
import { foldName } from '../link/people/invite.js';
import qrcode from '../link/vendor/qrcode-generator-2.0.4/qrcode.mjs';
import { enablePush, pushState, pushSupported } from './push.js';
import { fitToKeyboard } from '../keyboard.js';
import { installInfo, promptInstall } from '../install.js';
import { MediaError, NOTE_MAX_MS, prepareFile, prepareImage, prepareVideo, recordNote, recordVoice } from './media.js';

const T = {
  en: {
    people: 'People', close: 'Close', back: 'Back',
    introH: 'Talk to your people', introP: 'Messages go sealed from your device to theirs: not even Elffuss can read them. Your list is kept in this browser only.',
    yourName: 'Your name', yourNameHint: 'What your people will see', start: 'Start',
    seenAs: 'How your people see you', edit: 'Edit',
    invite: 'Invite someone', inviteSub: 'With a link or a QR code', paste: 'I have an invitation', pasteSub: 'Paste the link they sent you',
    yours: (n) => `Your people · ${n}`, noneYet: 'Nobody yet. Invite someone and, when they accept, you can write to each other.',
    sent: 'Invitations sent', forName: (n) => `For ${n}`, forAnyone: 'Invitation', expiresIn: (d) => (d <= 1 ? 'Expires today' : `Expires in ${d} days`), cancel: 'Cancel',
    waiting: 'Waiting', waitingFor: (n) => `Waiting for ${n} to open Elffuss`, forget: 'Forget',
    foot: 'Your list of people is kept only in this browser.',
    elsewhere: 'People is open in another tab of this browser. Close it to use it here.',
    connecting: 'Connecting…', offline: 'No connection: messages will go when it is back.',
    whoFor: 'Who is it for?', whoForHint: 'Only you see this name. If the person gives another one, you are asked before anything goes.',
    makeInvite: 'Make the invitation', share: 'Share', copy: 'Copy link', copied: 'Copied',
    inviteReady: (n) => (n ? `Invitation for ${n}` : 'Invitation'), inviteNote: 'Send them this link. It works once, for 3 days. In person, they can scan the code.',
    pasteH: 'Paste the invitation', pasteBtn: 'Paste', look: 'See the invitation',
    invitedBy: (n) => `${n} invites you to talk on Elffuss`, acceptNote: 'Accept and you can write to each other. Messages are sealed end to end.',
    accept: 'Accept', noThanks: 'No, thanks',
    accepted: (n) => `Done. As soon as ${n} opens Elffuss, you can talk.`,
    expired: (n) => `This invitation has expired. Ask ${n || 'them'} for another one.`, gone: 'This invitation is no longer valid. Ask for another one.',
    invalid: 'That is not an Elffuss invitation.', down: 'The mailbox cannot be reached right now. Try again in a moment.',
    own: 'This is your own invitation: send it to the other person.', known: (n) => `${n} is already one of your people.`,
    write: 'Write', compare: 'Compare words', rename: 'Change the name', renameSub: 'Only you see it',
    block: 'Block', blockSub: 'Their messages stop reaching you', unblock: 'Unblock',
    remove: 'Remove from your people', removeSub: 'The conversation goes too. To talk again, another invitation',
    removeAsk: (n) => `Remove ${n}? The conversation is deleted from this browser.`, yesRemove: 'Remove',
    verified: 'Words compared', unverified: 'Words not compared', pending: 'Waiting for your confirmation', blocked: 'Blocked',
    verifyCard: 'You have not compared your words yet, to be sure it is really them.', verifyGo: 'Compare',
    wordsH: 'Compare your words', wordsP: (n) => `Ask ${n} to open their card and read these eighteen words to each other, in person or on a call. If they are the same, nobody is in between.`,
    same: 'Yes, they are the same', notSame: 'They are not the same',
    notSameP: 'Do not write anything private. Remove this person and ask for a new invitation in person.',
    pendingP: (got, want) => `This person says they are ${got}; the invitation was for ${want}. Is it who you expected?`, yesIt: (n) => `Yes, it is ${n}`, notIt: 'No',
    blockedP: (n) => `You blocked ${n}.`, typeHere: 'Message', send: 'Send',
    today: 'Today', yesterday: 'Yesterday', you: 'You: ',
    sendTo: (n) => `Send to ${n}`, literal: 'What you wrote', change: 'Change', sendNow: 'Send',
    lost: 'Not delivered', retry: 'Retry', byCentrals: 'Your messages go from your Central to theirs', joined: 'You can write to each other now',
    meetSub: (c) => `Their Central, "${c}", is connected with yours`, meetH: 'Connected with your Central', meetNote: 'Your messages will go from your Central to theirs, sealed end to end.', forCentral: (c) => `For whoever invited you to "${c}"`,
    noOne: (n) => `You have nobody called ${n}.`, inviteName: (n) => `Invite ${n}`, otherPerson: 'It is someone else',
    mention: 'Your people', inviteNew: 'Invite someone new', inviteNewSub: 'With a link or a QR code',
    pick: 'Add a person to the conversation', pickNote: 'A conversation with them opens: what you talked about with Elffuss stays with you.',
    newMsg: (n) => `${n}`,
    meH: 'Your name', save: 'Save',
    sentMark: 'Sent', delivered: 'Delivered', readMark: 'Read', queued: 'Waiting to go', preparing: 'Getting ready…',
    installFirst: (n) => (n ? `To talk with ${n}, install Elffuss on your phone first. Your conversations are kept in the app, and its notices reach you.` : 'Install Elffuss on your phone first. Your people and your conversations are kept in the app, and its notices reach you.'),
    copyInvite: 'Copy the invitation', copiedInvite: 'Invitation copied', installNow: 'Install Elffuss',
    stepsIos: (inv) => [...(inv ? ['Tap «Copy the invitation».'] : []), 'Tap Share, then «Add to Home Screen».', inv ? 'Open Elffuss from your home screen and tap «Paste the invitation».' : 'Open Elffuss from your home screen and come back to People.'],
    stepsPrompt: (inv) => ['Tap «Install Elffuss».', inv ? 'Then tap the invitation link again: it opens in the app.' : 'Then open Elffuss from your home screen.'],
    stepsOther: (inv) => [...(inv ? ['Tap «Copy the invitation».'] : []), 'Open the browser menu and choose «Install app» or «Add to Home screen».', inv ? 'Open Elffuss and tap «Paste the invitation».' : 'Open Elffuss and come back to People.'],
    already: 'Already have Elffuss on your home screen? Copy the invitation and open it there.',
    attach: 'Attach', photoVideo: 'Photo or video', camera: 'Camera', document: 'Document', voiceNote: 'Voice note', videoNote: 'Video note',
    recording: 'Recording', cancelRec: 'Cancel', sendRec: 'Send', sending: (what) => `Sending ${what}…`, sendFailed: 'It could not be sent. Try again.',
    tooBig: 'Too big: up to 25 MB.', noMic: 'Elffuss may not use the microphone. Allow it in the browser settings.', noCamera: 'Elffuss may not use the camera. Allow it in the browser settings.',
    noRecord: 'This browser cannot record here.', unreadable: 'That file could not be read.',
    kind: { image: 'Photo', video: 'Video', round: 'Video note', audio: 'Voice note', file: 'Document' }, downloading: 'Downloading…', mediaGone: 'No longer available', play: 'Play', pause: 'Pause', save: 'Save',
    timerRow: 'Disappearing messages', timerOff: 'Off', timerH: 'Disappearing messages',
    timerP: 'New messages in this chat disappear for good from both phones after this time. Photos and voice notes too.',
    ttl: { 0: 'Off', 86400: '24 hours', 604800: '7 days', 7776000: '90 days' },
    timerMine: (x) => (x ? `You turned on disappearing messages: ${x}` : 'You turned off disappearing messages'),
    timerTheirs: (n, x) => (x ? `${n} turned on disappearing messages: ${x}` : `${n} turned off disappearing messages`),
    onceItem: 'Photo or video, view once', onceLabel: (k) => `${k} · view once`, openOnce: 'Open', opened: 'Opened', onceSent: 'View once',
    welcomeH: 'Invited by someone?', welcomeP: 'If someone sent you a link to talk on Elffuss, paste it here.', pasteInvite: 'Paste the invitation', justElffuss: 'No, I want to ask Elffuss',
    notify: 'Notify me when they write', notifySub: 'Even with Elffuss closed', notifyOn: 'Notifications on', notifyOnSub: 'On this device, even with Elffuss closed',
    notifyDenied: 'Notifications are blocked for elffuss.com in this browser\'s settings.', notifyFailed: 'They could not be turned on. Try again in a moment.',
    notifyApp: 'Notifications come to the app', notifyAppSub: 'On an iPhone, only Elffuss opened from the home screen gets them. What is in this tab does not go to the app: there you put your name and invite your people again.',
  },
  es: {
    people: 'Personas', close: 'Cerrar', back: 'Volver',
    introH: 'Habla con tu gente', introP: 'Los mensajes van sellados de tu aparato al suyo: ni Elffuss puede leerlos. Tu lista se guarda solo en este navegador.',
    yourName: 'Tu nombre', yourNameHint: 'El que verán tus personas', start: 'Empezar',
    seenAs: 'Así te ven tus personas', edit: 'Editar',
    invite: 'Invitar a alguien', inviteSub: 'Con un enlace o un código QR', paste: 'Tengo una invitación', pasteSub: 'Pega el enlace que te mandaron',
    yours: (n) => `Tus personas · ${n}`, noneYet: 'Aún no hay nadie. Invita a alguien y, cuando acepte, podréis escribiros.',
    sent: 'Invitaciones enviadas', forName: (n) => `Para ${n}`, forAnyone: 'Invitación', expiresIn: (d) => (d <= 1 ? 'Caduca hoy' : `Caduca en ${d} días`), cancel: 'Anular',
    waiting: 'Esperando', waitingFor: (n) => `Esperando a que ${n} abra Elffuss`, forget: 'Olvidar',
    foot: 'Tu lista de personas se guarda solo en este navegador.',
    elsewhere: 'Personas está abierto en otra pestaña de este navegador. Ciérrala para usarlo aquí.',
    connecting: 'Conectando…', offline: 'Sin conexión: los mensajes saldrán cuando vuelva.',
    whoFor: '¿Para quién es?', whoForHint: 'Este nombre solo lo ves tú. Si la persona da otro, se te pregunta antes de que salga nada.',
    makeInvite: 'Crear la invitación', share: 'Compartir', copy: 'Copiar enlace', copied: 'Copiado',
    inviteReady: (n) => (n ? `Invitación para ${n}` : 'Invitación'), inviteNote: 'Mándale este enlace. Sirve una vez, durante 3 días. En persona, puede escanear el código.',
    pasteH: 'Pega la invitación', pasteBtn: 'Pegar', look: 'Ver la invitación',
    invitedBy: (n) => `${n} te invita a hablar en Elffuss`, acceptNote: 'Acepta y podréis escribiros. Los mensajes van sellados de punta a punta.',
    accept: 'Aceptar', noThanks: 'No, gracias',
    accepted: (n) => `Hecho. En cuanto ${n} abra Elffuss, podréis hablar.`,
    expired: (n) => `Esta invitación ha caducado. Pide otra a ${n || 'quien te la mandó'}.`, gone: 'Esta invitación ya no vale. Pide otra.',
    invalid: 'Eso no es una invitación de Elffuss.', down: 'Ahora no se llega al buzón. Inténtalo en un momento.',
    own: 'Es tu propia invitación: mándasela a la otra persona.', known: (n) => `${n} ya está en tus personas.`,
    write: 'Escribir', compare: 'Comprobar palabras', rename: 'Cambiar el nombre', renameSub: 'Solo lo ves tú',
    block: 'Bloquear', blockSub: 'Sus mensajes dejan de llegarte', unblock: 'Desbloquear',
    remove: 'Quitar de tus personas', removeSub: 'Se borra también la conversación. Para volver a hablar, otra invitación',
    removeAsk: (n) => `¿Quitar a ${n}? La conversación se borra de este navegador.`, yesRemove: 'Quitar',
    verified: 'Palabras comprobadas', unverified: 'Sin comprobar las palabras', pending: 'Espera tu confirmación', blocked: 'Bloqueada',
    verifyCard: 'Aún no habéis comprobado vuestras palabras, para estar seguros de que sois vosotros.', verifyGo: 'Comprobar',
    wordsH: 'Comprobad vuestras palabras', wordsP: (n) => `Pide a ${n} que abra tu ficha y leed estas dieciocho palabras, en persona o en una llamada. Si son las mismas, no hay nadie en medio.`,
    same: 'Sí, son las mismas', notSame: 'No son las mismas',
    notSameP: 'No escribas nada privado. Quita a esta persona y pide otra invitación en persona.',
    pendingP: (got, want) => `Esta persona dice llamarse ${got}; la invitación era para ${want}. ¿Es quien esperabas?`, yesIt: (n) => `Sí, es ${n}`, notIt: 'No',
    blockedP: (n) => `Has bloqueado a ${n}.`, typeHere: 'Mensaje', send: 'Enviar',
    today: 'Hoy', yesterday: 'Ayer', you: 'Tú: ',
    sendTo: (n) => `Enviar a ${n}`, literal: 'Lo que escribiste', change: 'Cambiar', sendNow: 'Enviar',
    lost: 'No se ha entregado', retry: 'Reintentar', byCentrals: 'Vuestros mensajes van de tu Central a la suya', joined: 'Ya podéis escribiros',
    meetSub: (c) => `Su Central, "${c}", está conectada con la tuya`, meetH: 'Conectadas con tu Central', meetNote: 'Vuestros mensajes irán de tu Central a la suya, sellados de punta a punta.', forCentral: (c) => `Para quien te invitó a "${c}"`,
    noOne: (n) => `No tienes a nadie llamado ${n}.`, inviteName: (n) => `Invitar a ${n}`, otherPerson: 'Es otra persona',
    mention: 'Tus personas', inviteNew: 'Invitar a alguien nuevo', inviteNewSub: 'Con un enlace o un código QR',
    pick: 'Añadir persona a la conversación', pickNote: 'Se abre una conversación con esa persona: lo que has hablado con Elffuss no lo ve nadie.',
    newMsg: (n) => `${n}`,
    meH: 'Tu nombre', save: 'Guardar',
    sentMark: 'Enviado', delivered: 'Entregado', readMark: 'Leído', queued: 'Esperando a salir', preparing: 'Preparando…',
    installFirst: (n) => (n ? `Para hablar con ${n}, instala antes Elffuss en tu móvil. Vuestras conversaciones se guardan en la app y te llegan sus avisos.` : 'Instala antes Elffuss en tu móvil. Tus personas y tus conversaciones se guardan en la app y te llegan sus avisos.'),
    copyInvite: 'Copiar invitación', copiedInvite: 'Invitación copiada', installNow: 'Instalar Elffuss',
    stepsIos: (inv) => [...(inv ? ['Toca «Copiar invitación».'] : []), 'Pulsa Compartir y luego «Añadir a pantalla de inicio».', inv ? 'Abre Elffuss desde tu pantalla de inicio y toca «Pegar invitación».' : 'Abre Elffuss desde tu pantalla de inicio y vuelve a Personas.'],
    stepsPrompt: (inv) => ['Toca «Instalar Elffuss».', inv ? 'Después vuelve a tocar el enlace de la invitación: se abre en la app.' : 'Después abre Elffuss desde tu pantalla de inicio.'],
    stepsOther: (inv) => [...(inv ? ['Toca «Copiar invitación».'] : []), 'Abre el menú del navegador y elige «Instalar aplicación» o «Añadir a pantalla de inicio».', inv ? 'Abre Elffuss y toca «Pegar invitación».' : 'Abre Elffuss y vuelve a Personas.'],
    already: '¿Ya tienes Elffuss en tu pantalla de inicio? Copia la invitación y ábrela allí.',
    attach: 'Adjuntar', photoVideo: 'Foto o vídeo', camera: 'Cámara', document: 'Documento', voiceNote: 'Nota de voz', videoNote: 'Nota de vídeo',
    recording: 'Grabando', cancelRec: 'Cancelar', sendRec: 'Enviar', sending: (what) => `Enviando ${what}…`, sendFailed: 'No se ha podido enviar. Inténtalo otra vez.',
    tooBig: 'Demasiado grande: hasta 25 MB.', noMic: 'Elffuss no puede usar el micrófono. Permítelo en los ajustes del navegador.', noCamera: 'Elffuss no puede usar la cámara. Permítelo en los ajustes del navegador.',
    noRecord: 'Este navegador no puede grabar aquí.', unreadable: 'No se ha podido leer ese archivo.',
    kind: { image: 'Foto', video: 'Vídeo', round: 'Nota de vídeo', audio: 'Nota de voz', file: 'Documento' }, downloading: 'Descargando…', mediaGone: 'Ya no está disponible', play: 'Reproducir', pause: 'Pausa', save: 'Guardar',
    timerRow: 'Mensajes temporales', timerOff: 'Desactivados', timerH: 'Mensajes temporales',
    timerP: 'Los mensajes nuevos de este chat desaparecen para siempre de los dos móviles pasado este tiempo. También las fotos y las notas de voz.',
    ttl: { 0: 'Desactivados', 86400: '24 horas', 604800: '7 días', 7776000: '90 días' },
    timerMine: (x) => (x ? `Has activado los mensajes temporales: ${x}` : 'Has desactivado los mensajes temporales'),
    timerTheirs: (n, x) => (x ? `${n} ha activado los mensajes temporales: ${x}` : `${n} ha desactivado los mensajes temporales`),
    onceItem: 'Foto o vídeo, ver una vez', onceLabel: (k) => `${k} · ver una vez`, openOnce: 'Abrir', opened: 'Abierta', onceSent: 'Ver una vez',
    welcomeH: '¿Te han invitado?', welcomeP: 'Si alguien te mandó un enlace para hablar en Elffuss, pégalo aquí.', pasteInvite: 'Pegar invitación', justElffuss: 'No, quiero preguntar a Elffuss',
    notify: 'Avisarme cuando me escriban', notifySub: 'Aunque Elffuss esté cerrado', notifyOn: 'Avisos activados', notifyOnSub: 'En este aparato, aunque Elffuss esté cerrado',
    notifyDenied: 'Los avisos de elffuss.com están bloqueados en los ajustes de este navegador.', notifyFailed: 'No se han podido activar. Inténtalo en un momento.',
    notifyApp: 'Los avisos llegan a la app', notifyAppSub: 'En el iPhone solo los recibe Elffuss abierto desde la pantalla de inicio. Lo de esta pestaña no pasa a la app: allí pones tu nombre y vuelves a invitar a tus personas.',
  },
};

const SVG = 'http://www.w3.org/2000/svg';

/** One DOM element: h('div', { class: 'x', onclick: f }, child, 'text', …). */
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of kids.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}

function icon(name, cls = 'ic') {
  const s = document.createElementNS(SVG, 'svg');
  s.setAttribute('class', cls);
  s.setAttribute('aria-hidden', 'true');
  const u = document.createElementNS(SVG, 'use');
  u.setAttribute('href', `#i-${name}`);
  s.append(u);
  return s;
}

/** The QR of a link, drawn as one SVG path (no markup from a string). */
function qrSvg(text) {
  const q = qrcode(0, 'M');
  q.addData(text, 'Byte');
  q.make();
  const n = q.getModuleCount();
  let d = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (q.isDark(r, c)) d += `M${c} ${r}h1v1h-1z`;
  const s = document.createElementNS(SVG, 'svg');
  s.setAttribute('viewBox', `-2 -2 ${n + 4} ${n + 4}`);
  s.setAttribute('role', 'img');
  s.setAttribute('shape-rendering', 'crispEdges');
  const p = document.createElementNS(SVG, 'path');
  p.setAttribute('d', d);
  p.setAttribute('fill', '#111');
  s.append(p);
  return s;
}

const colorOf = (key) => {
  let x = 0;
  for (const ch of String(key)) x = (x * 31 + ch.codePointAt(0)) >>> 0;
  return String((x % 6) + 1);
};
const initial = (name) => ([...String(name || '?').trim()][0] || '?').toUpperCase();
const av = (name, key, size = '') => h('span', { class: `ppl-av ${size}`.trim(), 'data-c': colorOf(key || name), 'aria-hidden': 'true' }, initial(name));
const shown = (c) => c?.localName || c?.name || '';

/**
 * A chat stays at its end while one is there. A photo or a video that loads after the paint, or the keyboard taking
 * room, grows what is below without any scroll, and measuring at each paint then said «not at the end»: the newest
 * messages stayed out of sight from the first photo on, on the iPhone and in Chrome alike (2026-12-29). So it is let go
 * only when the person goes up, and taken again near the end. Not measured otherwise: a scroll event comes a frame
 * late, when what is below may already have grown.
 */
export function stickToEnd(feed) {
  feed.dataset.stick = '1';
  let top = 0;
  feed.addEventListener('scroll', () => {
    if (feed.scrollHeight - feed.scrollTop - feed.clientHeight < 80) feed.dataset.stick = '1';
    else if (feed.scrollTop < top - 2) feed.dataset.stick = ''; // up, by the person's hand
    top = feed.scrollTop;
  }, { passive: true });
  const toEnd = () => { if (feed.dataset.stick) feed.scrollTop = feed.scrollHeight; };
  feed.addEventListener('load', toEnd, true); // pictures; load does not bubble, so caught on the way down
  feed.addEventListener('loadedmetadata', toEnd, true); // videos and round notes
  if (globalThis.ResizeObserver) new ResizeObserver(toEnd).observe(feed); // the keyboard, a turned phone
}

export function createPeopleUi({ dialog, lang: langOf = () => 'es', input = null, form = null, unread = () => {}, clear = () => {}, mbBase } = {}) {
  const t = () => T[langOf() === 'es' ? 'es' : 'en'];
  const leader = typeof navigator !== 'undefined' && navigator.locks ? (fn) => navigator.locks.request('elffuss-people', fn) : null;
  const mb = mbBase ? createMb({ base: mbBase }) : createMb();
  const core = createPeople({
    // each identity's database, sealed with keys of that person alone (store.js sealedStore)
    openStore: async (pid) => sealedStore(new IdbStore(identityDbName(pid))),
    dir: directory(IdbStore),
    mb,
    leader,
    log: (w, e) => console.warn('[people]', w, e),
    // the preview copy invites to itself, so a link made on pre is opened on pre
    linkBase: typeof location !== 'undefined' && location.origin === 'https://pre.elffuss.com' ? 'https://pre.elffuss.com/i#' : undefined,
  });
  let loaded = null;
  const ready = () => (loaded ??= core.load().catch((e) => { console.warn('[people] load', e); return 'error'; }));
  let stack = [{ v: 'home' }];
  const top = () => stack[stack.length - 1];

  // ---------------------------------------------------------------- times
  const fmt = (o) => new Intl.DateTimeFormat(langOf() === 'es' ? 'es-ES' : 'en-GB', o);
  const hm = (ts) => fmt({ hour: '2-digit', minute: '2-digit' }).format(ts);
  const dayKey = (ts) => new Date(ts).toDateString();
  function dayLabel(ts) {
    const d = new Date(ts);
    const today = new Date();
    const y = new Date(); y.setDate(y.getDate() - 1);
    if (d.toDateString() === today.toDateString()) return t().today;
    if (d.toDateString() === y.toDateString()) return t().yesterday;
    return fmt({ day: 'numeric', month: 'long', ...(d.getFullYear() !== today.getFullYear() ? { year: 'numeric' } : {}) }).format(d);
  }
  const listTime = (ts) => (dayKey(ts) === dayKey(Date.now()) ? hm(ts) : dayLabel(ts));

  // ---------------------------------------------------------------- the sheet
  function bar({ title, sub = null, face = null, onTitle = null, back = true }) {
    const b = h('header', { class: 'ppl-bar' });
    const canBack = back && stack.length > 1;
    b.append(h('button', { class: 'ppl-ib', type: 'button', 'aria-label': canBack ? t().back : t().close, 'data-ppl': canBack ? 'back' : 'close', onclick: () => (canBack ? goBack() : close()) }, icon(canBack ? 'back' : 'close')));
    const ttl = h(onTitle ? 'button' : 'div', { class: 'ppl-ttl', type: onTitle ? 'button' : null, onclick: onTitle }, face, h('div', { class: 't' }, h('b', { text: title }), sub ? h('small', { text: sub }) : null));
    b.append(ttl);
    return b;
  }

  function paint() {
    if (!dialog.open) return;
    const v = top();
    const keepScroll = v.v === 'chat' ? null : dialog.querySelector('.ppl-page')?.scrollTop;
    dialog.replaceChildren(...view(v));
    if (toastEl) dialog.append(toastEl); // a toast showing survives the repaint it came with
    if (keepScroll != null && v.same) { const p = dialog.querySelector('.ppl-page'); if (p) p.scrollTop = keepScroll; }
    v.same = true;
    dialog.querySelector('[data-autofocus]')?.focus();
  }

  function view(v) {
    if (core.state === 'elsewhere') return [bar({ title: t().people, back: false }), h('div', { class: 'ppl-page' }, h('p', { class: 'ink', text: t().elsewhere }))];
    switch (v.v) {
      case 'home': return core.me ? home() : intro(v.then);
      case 'intro': return intro(v.then);
      case 'invite': return inviteForm();
      case 'invited': return invited(v.arg);
      case 'paste': return pasteForm();
      case 'accept': return acceptView(v);
      case 'chat': return chatView(v.arg);
      case 'person': return personView(v.arg);
      case 'words': return wordsView(v.arg);
      case 'rename': return renameView(v.arg);
      case 'me': return meView();
      case 'send': return sendView(v.arg);
      case 'unknown': return unknownView(v.arg);
      case 'pick': return pickView();
      case 'welcome': return welcomeView();
      case 'timer': return timerView(v.arg);
      default: return home();
    }
  }

  function go(v, arg = null) {
    stack.push({ v, arg });
    paint();
  }
  function replace(v, arg = null) {
    stack[stack.length - 1] = { v, arg };
    paint();
  }
  function goBack() {
    if (stack.length > 1) stack.pop();
    paint();
  }
  function close() {
    if (dialog.open) dialog.close();
  }

  async function open(v = 'home', arg = null) {
    await ready();
    const [m] = v === 'home' && !core.me ? core.meets : [];
    if (m) { v = 'accept'; arg = { text: m.link, meet: m }; }
    stack = v === 'home' ? [{ v: 'home' }] : [{ v: 'home' }, { v, arg }];
    if (!dialog.open) dialog.showModal();
    paint();
  }

  // ---------------------------------------------------------------- intro (no person yet)
  // On a phone, the people and their keys live in the installed app: an iPhone keeps its storage apart from Safari's
  // (accepted in a Safari tab, the app would not have them) and Safari clears a site's storage after days without use.
  // So a phone's browser without a person here asks to install first; a computer goes on in the browser.
  const mustInstall = () => { const i = installInfo(); return i.phone && !i.installed && !core.me; };

  function installSteps(text = null, name = null) {
    const i = installInfo();
    const out = [h('p', { class: 'ink', text: t().installFirst(name) })];
    const btns = h('div', { class: 'ppl-btns' });
    if (i.canPrompt && !i.iOS) btns.append(h('button', { class: 'ppl-btn', type: 'button', 'data-ppl': 'install', onclick: () => promptInstall().then(() => paint()) }, t().installNow));
    if (text) {
      const copy = h('button', { class: `ppl-btn ${i.canPrompt && !i.iOS ? 'ghost' : ''}`.trim(), type: 'button', 'data-ppl': 'copy-invite', onclick: async () => {
        try { await navigator.clipboard.writeText(text); copy.textContent = t().copiedInvite; } catch { /* the steps still work: the link can be opened again in the app */ }
      } }, t().copyInvite);
      btns.append(copy);
    }
    const steps = i.iOS ? t().stepsIos(!!text) : i.canPrompt ? t().stepsPrompt(!!text) : t().stepsOther(!!text);
    out.push(h('ol', { class: 'ppl-steps', 'data-ppl': 'install-steps' }, ...steps.map((x) => h('li', { text: x }))));
    if (btns.childElementCount) out.push(btns);
    if (text) out.push(h('p', { class: 'ppl-foot', text: t().already }));
    return out;
  }

  /** The installed app's first open on a phone, with nobody yet: «¿Vienes por una invitación?» (plan §Invitations). */
  function welcomeView() {
    const err = h('p', { class: 'ppl-err', role: 'alert' });
    const page = h('div', { class: 'ppl-page' },
      h('div', { class: 'ppl-hero' }, h('span', { class: 'ppl-av lg', 'data-c': '3', 'aria-hidden': 'true' }, icon('people')), h('b', { text: t().welcomeH })),
      h('p', { text: t().welcomeP }),
      h('button', { class: 'ppl-btn wide', type: 'button', 'data-ppl': 'paste-invite', onclick: async () => {
        let text = '';
        try { text = (await navigator.clipboard.readText()).trim(); } catch { /* not allowed: paste by hand */ }
        if (/\/i#[A-Za-z0-9_-]{60,}/.test(text)) replace('accept', { text }); else replace('paste');
      } }, t().pasteInvite),
      h('button', { class: 'ppl-btn text', type: 'button', 'data-ppl': 'just-elffuss', onclick: close }, t().justElffuss), err);
    return [bar({ title: t().people }), page];
  }

  function intro(then = null) {
    if (mustInstall()) return [bar({ title: t().people }), h('div', { class: 'ppl-page', 'data-ppl': 'install-first' }, h('h2', { text: t().introH }), ...installSteps())];
    const err = h('p', { class: 'ppl-err', role: 'alert' });
    const name = h('input', { class: 'ppl-input', id: 'ppl-myname', name: 'name', autocomplete: 'given-name', maxlength: 40, 'data-autofocus': true, enterkeyhint: 'done' });
    const go1 = h('button', { class: 'ppl-btn wide', type: 'submit' }, t().start);
    const f = h('form', { class: 'ppl-page', onsubmit: async (e) => {
      e.preventDefault();
      err.textContent = '';
      go1.disabled = true;
      go1.textContent = t().preparing;
      try {
        await core.createMe(name.value);
        if (then) replace(then.v, then.arg); else replace('home');
      } catch (x) {
        err.textContent = x.code === 'elsewhere' ? t().elsewhere : x.code === 'down' || x.name === 'MbError' ? t().down : t().yourNameHint;
        go1.disabled = false;
        go1.textContent = t().start;
      }
    } },
      h('div', { class: 'ppl-hero' }, h('span', { class: 'ppl-av lg', 'data-c': '3', 'aria-hidden': 'true' }, icon('people')), h('b', { text: t().introH })),
      h('p', { text: t().introP }),
      h('div', { class: 'ppl-field' }, h('label', { for: 'ppl-myname', text: t().yourName }), name, h('small', { class: 'ppl-foot', text: t().yourNameHint })),
      err, go1);
    return [bar({ title: t().people }), f];
  }

  // ---------------------------------------------------------------- home: one's people
  function home() {
    const page = h('div', { class: 'ppl-page' });
    if (!core.online) page.append(h('p', { class: 'ppl-foot', role: 'status', text: core.running ? t().connecting : t().offline }));
    page.append(h('div', { class: 'ppl-group' },
      h('button', { class: 'ppl-row', type: 'button', 'data-ppl': 'me', onclick: () => go('me') }, av(core.me.name, core.me.personId), h('div', { class: 't' }, h('b', { text: core.me.name }), h('small', { text: t().seenAs })), h('span', { class: 'ppl-aside' }, t().edit))));
    page.append(h('div', { class: 'ppl-group' },
      h('button', { class: 'ppl-row action', type: 'button', 'data-ppl': 'invite', onclick: () => go('invite') }, h('span', { class: 'icbox' }, icon('userplus')), h('div', { class: 't' }, h('b', { text: t().invite }), h('small', { text: t().inviteSub }))),
      h('button', { class: 'ppl-row', type: 'button', 'data-ppl': 'paste', onclick: () => go('paste') }, h('span', { class: 'icbox' }, icon('link')), h('div', { class: 't' }, h('b', { text: t().paste }), h('small', { text: t().pasteSub })))));
    if (core.contacts.length || core.invites.length || core.pending.length) {
      if (pushSupported()) page.append(notifyGroup());
      else if (installInfo().iOS && !installInfo().installed) page.append(notifyAppGroup());
    }
    if (core.meets.length) {
      page.append(h('h3', { class: 'ppl-sec', text: t().meetH }), h('div', { class: 'ppl-group', 'data-ppl': 'meets' }, ...core.meets.map((m) => h('button', { class: 'ppl-row', type: 'button', onclick: () => go('accept', { text: m.link, meet: m }) },
        av(m.name, m.id), h('div', { class: 't' }, h('b', { text: m.name }), h('small', { class: 'wrap', text: t().meetSub(m.central) })), h('span', { class: 'ppl-aside' }, t().accept)))));
    }
    const list = core.contacts;
    page.append(h('h3', { class: 'ppl-sec', text: t().yours(list.length) }));
    if (!list.length) page.append(h('p', { class: 'ppl-foot', text: t().noneYet }));
    else page.append(h('div', { class: 'ppl-group', 'data-ppl': 'list' }, ...list.map(contactRow)));
    if (core.pending.length) {
      page.append(h('h3', { class: 'ppl-sec', text: t().waiting }));
      page.append(h('div', { class: 'ppl-group' }, ...core.pending.map((p) => h('div', { class: 'ppl-row' }, av(p.name, p.id), h('div', { class: 't' }, h('b', { text: p.name }), h('small', { class: 'wrap', text: t().waitingFor(p.name.split(/\s+/)[0]) })),
        h('button', { class: 'ppl-btn text', type: 'button', onclick: async () => { await core.forgetPending(p.id); paint(); } }, t().forget)))));
    }
    if (core.invites.length) {
      page.append(h('h3', { class: 'ppl-sec', text: t().sent }));
      page.append(h('div', { class: 'ppl-group' }, ...core.invites.map((i) => {
        const days = Math.max(1, Math.ceil((i.exp * 1000 - Date.now()) / 86_400_000));
        return h('div', { class: 'ppl-row' }, h('span', { class: 'icbox' }, icon('clock')),
          h('button', { class: 'ppl-ttl', type: 'button', onclick: () => go('invited', i) }, h('div', { class: 't' }, h('b', { text: i.forName ? t().forName(i.forName) : i.central ? t().forCentral(i.central) : t().forAnyone }), h('small', { text: t().expiresIn(days) }))),
          h('button', { class: 'ppl-btn text', type: 'button', onclick: async () => { await core.cancelInvite(i.id); paint(); } }, t().cancel));
      })));
    }
    page.append(h('p', { class: 'ppl-foot', text: t().foot }));
    return [bar({ title: t().people }), page];
  }

  /** «Avisarme cuando me escriban»: asked only on a tap; once on, it just says so. */
  function notifyGroup() {
    const g = h('div', { class: 'ppl-group', 'data-ppl': 'notify' });
    const err = h('p', { class: 'ppl-err', role: 'alert' });
    const paintRow = (st) => {
      if (st === 'on' && core.pushOn) {
        g.replaceChildren(h('div', { class: 'ppl-row' }, h('span', { class: 'icbox' }, icon('bell')), h('div', { class: 't' }, h('b', { text: t().notifyOn }), h('small', { text: t().notifyOnSub }))));
        return;
      }
      const b = h('button', { class: 'ppl-row action', type: 'button', 'data-ppl': 'notify-on', onclick: async () => {
        b.disabled = true;
        err.textContent = '';
        try {
          const r = await enablePush(core, mb);
          if (r === 'denied') err.textContent = t().notifyDenied;
          paintRow(r);
        } catch (e) {
          console.warn('[people] push', e);
          err.textContent = t().notifyFailed;
          b.disabled = false;
        }
      } }, h('span', { class: 'icbox' }, icon('bell')), h('div', { class: 't' }, h('b', { text: t().notify }), h('small', { text: st === 'denied' ? t().notifyDenied : t().notifySub })));
      g.replaceChildren(b, err);
    };
    paintRow(core.pushOn ? 'on' : 'off');
    pushState().then((st) => { if (g.isConnected) paintRow(st); }).catch(() => {});
    return g;
  }

  /** An iPhone's Safari tab has no Web Push: only the app on the home screen gets notices, and that app keeps its own
   *  storage, so the people of this tab do not go with it (the owner, 2026-12-30: no notice came to such a tab). */
  function notifyAppGroup() {
    return h('div', { class: 'ppl-group', 'data-ppl': 'notify' },
      h('div', { class: 'ppl-row', 'data-ppl': 'notify-app' }, h('span', { class: 'icbox' }, icon('bell')), h('div', { class: 't' }, h('b', { text: t().notifyApp }), h('small', { class: 'wrap', text: t().notifyAppSub }))));
  }

  function stateLine(c) {
    if (c.state === 'blocked') return h('span', { class: 'ppl-state' }, t().blocked);
    if (c.state === 'pending') return h('span', { class: 'ppl-state' }, t().pending);
    if (c.verified) return h('span', { class: 'ppl-state ok' }, icon('shield'), t().verified);
    return h('span', { class: 'ppl-state' }, t().unverified);
  }

  function contactRow(c) {
    const lastWhat = c.lastText || (c.lastMedia ? t().kind[c.lastMedia.round ? 'round' : c.lastMedia.type] : '');
    const last = lastWhat ? `${c.lastMine ? t().you : ''}${lastWhat}` : null;
    return h('button', { class: 'ppl-row', type: 'button', 'data-person': c.personId, onclick: () => go('chat', c.personId) },
      av(shown(c), c.personId),
      h('div', { class: 't' }, h('b', { text: shown(c) }), last ? h('small', { text: last }) : h('small', {}, stateLine(c))),
      h('span', { class: 'ppl-aside' }, lastWhat ? listTime(c.lastTs) : null, c.unread ? h('span', { class: 'ppl-n', 'aria-label': String(c.unread) }, String(c.unread)) : null));
  }

  // ---------------------------------------------------------------- inviting
  function inviteForm() {
    const err = h('p', { class: 'ppl-err', role: 'alert' });
    const who = h('input', { class: 'ppl-input', id: 'ppl-for', name: 'for', autocomplete: 'off', maxlength: 40, 'data-autofocus': true, enterkeyhint: 'go' });
    const b = h('button', { class: 'ppl-btn wide', type: 'submit' }, t().makeInvite);
    const f = h('form', { class: 'ppl-page', onsubmit: async (e) => {
      e.preventDefault();
      err.textContent = '';
      b.disabled = true;
      b.textContent = t().preparing;
      try {
        const i = await core.invite(who.value.trim());
        replace('invited', i);
      } catch (x) {
        console.warn('[people] invite', x);
        err.textContent = x.code === 'elsewhere' ? t().elsewhere : x.code === 'schema' ? t().whoForHint : t().down;
        b.disabled = false;
        b.textContent = t().makeInvite;
      }
    } },
      h('div', { class: 'ppl-field' }, h('label', { for: 'ppl-for', text: t().whoFor }), who, h('small', { class: 'ppl-foot', text: t().whoForHint })), err, b);
    return [bar({ title: t().invite }), f];
  }

  function invited(i) {
    const copyBtn = h('button', { class: 'ppl-btn ghost', type: 'button', 'data-ppl': 'copy', onclick: async () => {
      try { await navigator.clipboard.writeText(i.link); copyBtn.lastChild.textContent = t().copied; } catch { /* the link is selectable below */ }
    } }, icon('link'), h('span', { text: t().copy }));
    const btns = h('div', { class: 'ppl-btns' });
    if (navigator.share) btns.append(h('button', { class: 'ppl-btn', type: 'button', 'data-ppl': 'share', onclick: () => navigator.share({ title: 'Elffuss', text: t().invitedBy(core.me.name), url: i.link }).catch(() => {}) }, icon('share'), t().share));
    btns.append(copyBtn);
    const page = h('div', { class: 'ppl-page' },
      h('h2', { text: t().inviteReady(i.forName) }),
      h('p', { text: t().inviteNote }),
      btns,
      h('p', { class: 'ppl-link', 'data-ppl': 'link', text: i.link }),
      h('div', { class: 'ppl-qr', 'aria-label': 'QR' }, qrSvg(i.link)));
    return [bar({ title: t().invite }), page];
  }

  // ---------------------------------------------------------------- accepting
  function pasteForm() {
    const err = h('p', { class: 'ppl-err', role: 'alert' });
    const area = h('textarea', { class: 'ppl-text', id: 'ppl-paste', 'data-autofocus': true, rows: 3, spellcheck: 'false', autocapitalize: 'off' });
    const page = h('form', { class: 'ppl-page', onsubmit: (e) => { e.preventDefault(); if (area.value.trim()) replace('accept', { text: area.value.trim() }); } },
      h('div', { class: 'ppl-field' }, h('label', { for: 'ppl-paste', text: t().pasteH }), area), err,
      h('div', { class: 'ppl-btns' },
        navigator.clipboard?.readText ? h('button', { class: 'ppl-btn ghost', type: 'button', onclick: async () => { try { area.value = (await navigator.clipboard.readText()).trim(); } catch { /* typed by hand */ } } }, t().pasteBtn) : null,
        h('button', { class: 'ppl-btn', type: 'submit' }, t().look)));
    return [bar({ title: t().paste }), page];
  }

  function errText(code, name) {
    const x = t();
    return { expired: x.expired(name), gone: x.gone, invalid: x.invalid, own: x.own, elsewhere: x.elsewhere }[code] || x.down;
  }

  function acceptView(v) {
    const page = h('div', { class: 'ppl-page' });
    const st = v.arg;
    if (!st.preview && !st.error) {
      page.append(h('p', { role: 'status', text: t().connecting }));
      core.readInvitation(st.text).then((p) => { st.preview = p; if (top() === v) paint(); }, (e) => { st.error = e.code || 'down'; if (st.meet && st.error !== 'down') core.met(st.meet.id); if (top() === v) paint(); });
      return [bar({ title: t().people }), page];
    }
    if (st.error) {
      page.append(h('p', { class: 'ink', role: 'alert', text: errText(st.error, st.preview?.name) }), h('button', { class: 'ppl-btn ghost', type: 'button', onclick: () => replace('home') }, t().people));
      return [bar({ title: t().people }), page];
    }
    const p = st.preview;
    if (st.done) {
      page.append(h('div', { class: 'ppl-hero' }, av(p.name, p.personId, 'lg'), h('b', { text: p.name })), h('p', { class: 'ink', role: 'status', text: t().accepted(p.name.split(/\s+/)[0]) }),
        h('button', { class: 'ppl-btn ghost', type: 'button', onclick: () => replace('home') }, t().people));
      return [bar({ title: t().people }), page];
    }
    page.append(h('div', { class: 'ppl-hero' }, av(p.name, p.personId, 'lg'), h('b', { text: p.name })), h('h2', { text: t().invitedBy(p.name.split(/\s+/)[0]) }));
    if (p.own) {
      page.append(h('p', { class: 'ink', text: t().own }));
      return [bar({ title: t().people }), page];
    }
    if (p.known && !st.meet) {
      page.append(h('p', { class: 'ink', text: t().known(p.name) }));
      return [bar({ title: t().people }), page];
    }
    if (mustInstall()) {
      page.dataset.ppl = 'install-first';
      page.append(...installSteps(st.text, p.name.split(/\s+/)[0]));
      return [bar({ title: t().people }), page];
    }
    page.append(h('p', { text: st.meet ? t().meetNote : t().acceptNote }));
    const err = h('p', { class: 'ppl-err', role: 'alert' });
    const name = core.me ? null : h('input', { class: 'ppl-input', id: 'ppl-myname', autocomplete: 'given-name', maxlength: 40, 'data-autofocus': true });
    if (name) page.append(h('div', { class: 'ppl-field' }, h('label', { for: 'ppl-myname', text: t().yourName }), name, h('small', { class: 'ppl-foot', text: t().yourNameHint })));
    const yes = h('button', { class: 'ppl-btn wide', type: 'button', 'data-ppl': 'accept', onclick: async () => {
      err.textContent = '';
      yes.disabled = true;
      yes.textContent = t().preparing;
      try {
        if (st.meet) taking.add(st.meet.id); // it is this one that takes it, not takeMeets
        if (!core.me) await core.createMe(name.value);
        await core.acceptInvitation(p, { central: st.meet?.hid });
        if (st.meet) core.met(st.meet.id);
        st.done = true;
        paint();
      } catch (x) {
        console.warn('[people] accept', x);
        err.textContent = x.code === 'schema' ? t().yourNameHint : errText(x.code, p.name);
        if (st.meet) taking.delete(st.meet.id);
        yes.disabled = false;
        yes.textContent = t().accept;
      }
    } }, t().accept);
    page.append(err, yes, h('button', { class: 'ppl-btn text', type: 'button', onclick: () => { if (st.meet) core.met(st.meet.id); replace('home'); } }, t().noThanks));
    return [bar({ title: t().people }), page];
  }

  // ---------------------------------------------------------------- a chat with a person
  function tick(m) {
    // It did not arrive: said in words, and «Reintentar» sends that very message again (not a view-once file)
    if (m.lost) {
      return h('span', { class: 'ppl-lost', 'data-ppl': 'lost' }, t().lost, m.canRetry ? h('button', { class: 'ppl-retry', type: 'button', 'data-ppl': 'retry', onclick: (e) => {
        e.stopPropagation();
        e.currentTarget.disabled = true;
        core.retry(m.personId, m.msgId).catch((x) => {
          console.warn('[people] retry', x);
          const s = dialog.querySelector('[data-ppl="dock-status"]');
          if (s) s.textContent = t().down;
          paint();
        });
      } }, t().retry) : null);
    }
    if (m.status === 'queued') return h('span', { 'aria-label': t().queued }, icon('clock', 'ic ppl-tick'));
    if (m.status === 'sent') return h('span', { 'aria-label': t().sentMark }, icon('check', 'ic ppl-tick'));
    if (m.status === 'delivered') return h('span', { 'aria-label': t().delivered }, icon('check2', 'ic ppl-tick'));
    if (m.status === 'read') return h('span', { 'aria-label': t().readMark }, icon('check2', 'ic ppl-tick read'));
    if (m.status === 'lost') return h('span', { class: 'ppl-lost', text: t().lost });
    return null;
  }

  const chatSig = (c) => [c.state, c.verified, shown(c), core.online].join('|');

  function chatView(pid) {
    const c = core.contact(pid);
    if (!c) return home();
    dialog.dataset.sig = chatSig(c);
    const sub = !core.online ? t().connecting : c.verified ? t().verified : null;
    const head = bar({ title: shown(c), sub, face: av(shown(c), c.personId, 'sm'), onTitle: () => go('person', pid) });
    const feed = h('div', { class: 'ppl-feed', 'data-ppl': 'feed', 'aria-live': 'polite' });
    stickToEnd(feed);
    const dock = h('div', { class: 'ppl-dock' });
    if (c.state === 'pending') {
      dock.append(h('div', { class: 'ppl-held' }, h('p', { class: 'ink', text: t().pendingP(c.name, c.askedFor || c.localName) }), h('div', { class: 'ppl-btns center' },
        h('button', { class: 'ppl-btn', type: 'button', onclick: async () => { await core.confirm(pid); paint(); } }, t().yesIt(c.name)),
        h('button', { class: 'ppl-btn ghost', type: 'button', onclick: async () => { await core.remove(pid); replace('home'); } }, t().notIt))));
    } else if (c.state === 'blocked') {
      dock.append(h('div', { class: 'ppl-held' }, h('span', { text: t().blockedP(shown(c)) + ' ' }), h('button', { class: 'ppl-btn text', type: 'button', onclick: async () => { await core.unblock(pid); paint(); } }, t().unblock)));
    } else {
      dock.append(...composer(pid));
    }
    fillFeed(feed, c);
    return [head, feed, dock];
  }

  // ---------------------------------------------------------------- the box of a chat with a person
  // [+] the text [video note] [voice note] — and send once there is text. «+» opens photo or video, camera, document.
  function composer(pid) {
    const status = h('p', { class: 'ppl-err', role: 'status', 'data-ppl': 'dock-status' });
    const ta = h('textarea', { rows: 1, 'aria-label': t().typeHere, placeholder: t().typeHere, enterkeyhint: 'send', 'data-ppl': 'box', 'data-autofocus': matchMedia('(pointer: fine)').matches ? true : null });
    const sendBtn = h('button', { class: 'ppl-send', type: 'submit', 'aria-label': t().send, 'data-ppl': 'send' }, icon('send'));
    const micBtn = h('button', { class: 'ppl-send', type: 'button', 'aria-label': t().voiceNote, 'data-ppl': 'mic', onclick: () => voice() }, icon('mic'));
    const noteBtn = h('button', { class: 'ppl-ib', type: 'button', 'aria-label': t().videoNote, 'data-ppl': 'note', onclick: () => videoNote(pid, status) }, icon('round'));
    const pickers = {
      media: h('input', { type: 'file', hidden: true, accept: 'image/*,video/*', multiple: true, 'data-ppl': 'file-media' }),
      camera: h('input', { type: 'file', hidden: true, accept: 'image/*', capture: 'environment', 'data-ppl': 'file-camera' }),
      doc: h('input', { type: 'file', hidden: true, multiple: true, 'data-ppl': 'file-doc' }),
      once: h('input', { type: 'file', hidden: true, accept: 'image/*,video/*', 'data-ppl': 'file-once' }),
    };
    const menu = h('div', { class: 'ppl-attmenu', role: 'menu', hidden: true, 'data-ppl': 'attmenu' },
      h('button', { type: 'button', role: 'menuitem', 'data-att': 'media', onclick: () => { menu.hidden = true; pickers.media.click(); } }, icon('image'), t().photoVideo),
      matchMedia('(pointer: coarse)').matches ? h('button', { type: 'button', role: 'menuitem', 'data-att': 'camera', onclick: () => { menu.hidden = true; pickers.camera.click(); } }, icon('camera'), t().camera) : null,
      h('button', { type: 'button', role: 'menuitem', 'data-att': 'once', onclick: () => { menu.hidden = true; pickers.once.click(); } }, icon('round'), t().onceItem),
      h('button', { type: 'button', role: 'menuitem', 'data-att': 'doc', onclick: () => { menu.hidden = true; pickers.doc.click(); } }, icon('doc'), t().document));
    const plus = h('button', { class: 'ppl-ib', type: 'button', 'aria-label': t().attach, 'aria-haspopup': 'menu', 'data-ppl': 'attach', onclick: () => { menu.hidden = !menu.hidden; } }, icon('plus'));
    for (const [k, inp] of Object.entries(pickers)) inp.addEventListener('change', () => { const files = [...inp.files]; inp.value = ''; sendFiles(pid, files, k, status); });
    const fit = () => {
      ta.style.height = 'auto';
      ta.style.height = `${Math.min(ta.scrollHeight, 144)}px`;
      const typing = !!ta.value.trim();
      sendBtn.hidden = !typing;
      sendBtn.disabled = !typing;
      micBtn.hidden = noteBtn.hidden = typing;
    };
    ta.addEventListener('input', fit);
    const f = h('form', { class: 'ppl-composer', onsubmit: async (e) => {
      e.preventDefault();
      const text = ta.value;
      if (!text.trim()) return;
      ta.value = '';
      fit();
      try { await core.send(pid, text); } catch (x) { console.warn('[people] send', x); ta.value = text; fit(); }
    } }, plus, menu, ta, noteBtn, micBtn, sendBtn, ...Object.values(pickers));
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && matchMedia('(pointer: fine)').matches) { e.preventDefault(); f.requestSubmit(); }
    });
    fit();

    // A voice note: tap to record, then «Enviar» or «Cancelar» (the box gives way to the recording bar).
    async function voice() {
      status.textContent = '';
      let rec;
      try { rec = await recordVoice({ onLevel: (lvl, ms) => { clock.textContent = mmss(ms); bars.append(h('i', { style: `height:${Math.max(3, Math.round(lvl / 8))}px` })); while (bars.childElementCount > 40) bars.firstChild.remove(); } }); } catch (x) {
        status.textContent = x.code === 'mic' ? t().noMic : t().noRecord;
        return;
      }
      const clock = h('span', { class: 'ppl-rec-clock', text: '0:00' });
      const bars = h('span', { class: 'ppl-rec-bars', 'aria-hidden': 'true' });
      const bar2 = h('div', { class: 'ppl-recbar', 'data-ppl': 'recbar' },
        h('button', { class: 'ppl-ib', type: 'button', 'aria-label': t().cancelRec, 'data-ppl': 'rec-cancel', onclick: () => { rec.cancel(); bar2.replaceWith(f); } }, icon('close')),
        h('span', { class: 'ppl-rec-dot', 'aria-hidden': 'true' }), h('span', { class: 'ef-visually-hidden', text: t().recording }), clock, bars,
        h('button', { class: 'ppl-send', type: 'button', 'aria-label': t().sendRec, 'data-ppl': 'rec-send', onclick: async () => {
          const out = await rec.stop();
          bar2.replaceWith(f);
          await sendPrepared(pid, out, t().kind.audio.toLowerCase(), status);
        } }, icon('send')));
      f.replaceWith(bar2);
    }
    return [status, f];
  }

  const mmss = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

  async function sendPrepared(pid, file, what, status) {
    status.textContent = t().sending(what);
    try {
      await core.sendAttach(pid, file);
      status.textContent = '';
    } catch (x) {
      console.warn('[people] attach', x);
      status.textContent = x.code === 'big' ? t().tooBig : x.code === 'down' ? t().offline : t().sendFailed;
    }
  }

  async function sendFiles(pid, files, from, status) {
    for (const f of files) {
      try {
        const type = from === 'doc' ? 'file' : f.type.startsWith('image/') ? 'image' : f.type.startsWith('video/') ? 'video' : 'file';
        status.textContent = t().sending(t().kind[type].toLowerCase());
        const file = type === 'image' ? await prepareImage(f) : type === 'video' ? await prepareVideo(f) : await prepareFile(f);
        if (from === 'once' && (type === 'image' || type === 'video')) { file.once = true; delete file.thumb; }
        await sendPrepared(pid, file, t().kind[type].toLowerCase(), status);
      } catch (x) {
        status.textContent = x instanceof MediaError ? (x.code === 'big' ? t().tooBig : t().unreadable) : t().sendFailed;
      }
    }
  }

  // A round video note: the front camera in a circle, at most a minute; «Enviar» or «Cancelar».
  async function videoNote(pid, status) {
    status.textContent = '';
    const cv = h('canvas', { class: 'ppl-note-cv', 'aria-hidden': 'true' });
    const clock = h('span', { class: 'ppl-rec-clock', text: '0:00' });
    const ring = h('div', { class: 'ppl-note-ring' }, cv);
    let rec;
    try { rec = await recordNote(cv); } catch (x) {
      status.textContent = x.code === 'camera' ? t().noCamera : t().noRecord;
      return;
    }
    const tick = setInterval(() => { const ms = performance.now() - rec.started; clock.textContent = mmss(ms); ring.style.setProperty('--p', String(Math.min(1, ms / NOTE_MAX_MS))); }, 200);
    const done = () => { clearInterval(tick); ov.remove(); };
    const ov = h('div', { class: 'ppl-noteov', role: 'dialog', 'aria-label': t().videoNote, 'data-ppl': 'noteov' }, ring, h('div', { class: 'ppl-note-row' },
      h('button', { class: 'ppl-btn ghost', type: 'button', 'data-ppl': 'note-cancel', onclick: () => { rec.cancel(); done(); } }, t().cancelRec), clock,
      h('button', { class: 'ppl-btn', type: 'button', 'data-ppl': 'note-send', onclick: async () => { const out = await rec.stop(); done(); await sendPrepared(pid, out, t().kind.round.toLowerCase(), status); } }, icon('send'), t().sendRec)));
    dialog.append(ov);
  }

  // ---------------------------------------------------------------- photos, videos, notes and documents in the feed
  const urls = new Map(); // msgId → object URL of its bytes (revoked when the sheet closes)
  const b64std = (s) => s.replace(/-/g, '+').replace(/_/g, '/');
  const thumbUrl = (md) => (md.thumb ? `data:image/jpeg;base64,${b64std(md.thumb)}` : null);
  async function urlOf(pid, m) {
    if (urls.has(m.msgId)) return urls.get(m.msgId);
    if (!m.got) return null;
    const bytes = await core.media(pid, m.msgId);
    if (!bytes) return null;
    const u = URL.createObjectURL(new Blob([bytes], { type: m.media.mime }));
    urls.set(m.msgId, u);
    return u;
  }
  const whenUrl = (pid, m, fn) => { urlOf(pid, m).then((u) => { if (u) fn(u); }).catch(() => {}); };

  function viewer(src, alt) {
    const v = h('div', { class: 'ppl-viewer', role: 'dialog', 'aria-label': alt, 'data-ppl': 'viewer', onclick: (e) => { if (e.target === v || e.target.closest('[data-close]')) v.remove(); } },
      h('button', { class: 'ppl-ib', type: 'button', 'aria-label': t().close, 'data-close': true }, icon('close')), h('img', { src, alt }));
    dialog.append(v);
  }

  function mediaBody(c, m) {
    const md = m.media;
    const kind = md.round ? 'round' : md.type;
    const label = t().kind[kind];
    if (md.type === 'image') {
      const img = h('img', { class: 'ppl-img', alt: label, src: thumbUrl(md) || 'data:,', width: md.w || null, height: md.h || null });
      const b = h('button', { class: 'ppl-media-btn', type: 'button', 'aria-label': label, onclick: () => urlOf(c.personId, m).then((u) => u && viewer(u, label)) }, img);
      if (!m.got) b.append(h('span', { class: 'ppl-media-wait', text: m.expired ? t().mediaGone : t().downloading }));
      whenUrl(c.personId, m, (u) => { img.src = u; });
      return b;
    }
    if (md.type === 'video' && md.round) {
      const v = h('video', { playsinline: true, preload: 'metadata', poster: thumbUrl(md) });
      const r = h('button', { class: 'ppl-round', type: 'button', 'aria-label': `${label} · ${mmss(md.dur)}`, 'data-ppl': 'round', onclick: () => { if (!v.src) return; if (v.paused) { v.muted = false; v.play().catch(() => {}); } else v.pause(); } }, v, h('span', { class: 'ppl-round-dur', text: mmss(md.dur) }));
      v.addEventListener('ended', () => { v.currentTime = 0; });
      whenUrl(c.personId, m, (u) => { v.src = u; });
      return r;
    }
    if (md.type === 'video') {
      const v = h('video', { class: 'ppl-video', controls: true, playsinline: true, preload: 'metadata', poster: thumbUrl(md) });
      whenUrl(c.personId, m, (u) => { v.src = u; });
      return v;
    }
    if (md.type === 'audio') {
      const a = h('audio', { preload: 'metadata' });
      const levels = md.wave ? Array.from(atob(b64std(md.wave)), (ch) => ch.charCodeAt(0)) : Array(24).fill(40);
      const bars = h('span', { class: 'ppl-wave', 'aria-hidden': 'true' }, ...levels.map((l) => h('i', { style: `height:${Math.max(3, Math.round(l / 7))}px` })));
      const btn = h('button', { class: 'ppl-play', type: 'button', 'aria-label': t().play, 'data-ppl': 'play', onclick: () => { if (!a.src) return; if (a.paused) a.play().catch(() => {}); else a.pause(); } }, icon('play'));
      a.addEventListener('play', () => { btn.replaceChildren(icon('pause')); btn.setAttribute('aria-label', t().pause); });
      a.addEventListener('pause', () => { btn.replaceChildren(icon('play')); btn.setAttribute('aria-label', t().play); });
      a.addEventListener('timeupdate', () => { const k = a.duration ? a.currentTime / a.duration : 0; bars.style.setProperty('--p', String(k)); });
      whenUrl(c.personId, m, (u) => { a.src = u; });
      return h('div', { class: 'ppl-audio' }, btn, bars, h('span', { class: 'ppl-audio-dur', text: md.dur ? mmss(md.dur) : '' }), a);
    }
    const kb = md.size < 1024 * 1024 ? `${Math.max(1, Math.round(md.size / 1024))} KB` : `${(md.size / 1024 / 1024).toFixed(1)} MB`;
    return h('button', { class: 'ppl-file', type: 'button', 'data-ppl': 'file', onclick: () => urlOf(c.personId, m).then((u) => { if (!u) return; const a = h('a', { href: u, download: md.name || 'documento' }); document.body.append(a); a.click(); a.remove(); }) },
      icon('doc'), h('span', { class: 't' }, h('b', { text: md.name || label }), h('small', { text: m.got ? `${kb} · ${t().save}` : m.expired ? t().mediaGone : t().downloading })));
  }

  /** A view-once file: nothing of it before the tap; opened once in the viewer, then gone («Abierta»). */
  function onceBody(c, m) {
    const md = m.media;
    const kind = t().kind[md.round ? 'round' : md.type];
    if (m.mine) return h('span', { class: 'ppl-once' }, icon('round'), h('span', { text: m.opened ? t().opened : t().onceLabel(kind) }));
    if (m.opened) return h('span', { class: 'ppl-once done' }, icon('round'), h('span', { text: t().opened }));
    return h('button', { class: 'ppl-once', type: 'button', 'data-ppl': 'open-once', disabled: !m.got, onclick: async () => {
      const u = await urlOf(c.personId, m);
      if (!u) return;
      const done = () => { URL.revokeObjectURL(u); urls.delete(m.msgId); core.openedOnce(c.personId, m.msgId).catch(() => {}); };
      if (md.type === 'image') onceViewer(h('img', { src: u, alt: kind }), done);
      else if (md.type === 'video') onceViewer(h('video', { src: u, autoplay: true, playsinline: true, controls: true }), done);
      else { const a = h('audio', { src: u, autoplay: true, controls: true }); onceViewer(a, done); }
    } }, icon('round'), h('span', { text: m.got ? t().onceLabel(kind) : t().downloading }));
  }

  function onceViewer(el, done) {
    const v = h('div', { class: 'ppl-viewer', role: 'dialog', 'data-ppl': 'viewer', onclick: (e) => { if (e.target === v || e.target.closest('[data-close]')) close2(); } },
      h('button', { class: 'ppl-ib', type: 'button', 'aria-label': t().close, 'data-close': true }, icon('close')), el);
    const close2 = () => { el.pause?.(); el.removeAttribute('src'); v.remove(); done(); };
    dialog.append(v);
  }

  // The last messages painted for each chat: a chat paints from here at once, then from the store, so it never shows
  // empty while the store answers (in WebKit that blank was long enough to see).
  const feedCache = new Map();
  function fillFeed(feed, c) {
    if (feedCache.has(c.personId)) paintFeed(feed, c, feedCache.get(c.personId));
    return core.messages(c.personId).then((msgs) => {
      feedCache.set(c.personId, msgs);
      if (feed.isConnected) paintFeed(feed, c, msgs);
    });
  }


  function paintFeed(feed, c, msgs) {
    const atEnd = feed.dataset.stick != null ? !!feed.dataset.stick : feed.scrollHeight - feed.scrollTop - feed.clientHeight < 80;
    const out = [];
    if (!c.verified && c.state === 'ok') out.push(h('p', { class: 'ppl-sys' }, t().verifyCard + ' ', h('button', { type: 'button', onclick: () => go('words', c.personId) }, t().verifyGo)));
    let day = null;
    for (const m of msgs) {
      const k = dayKey(m.ts);
      if (k !== day) { day = k; out.push(h('p', { class: 'ppl-day', text: dayLabel(m.ts) })); }
      if (m.kind === 'timer') {
        const x = m.ttl ? t().ttl[m.ttl].toLowerCase() : null;
        out.push(h('p', { class: 'ppl-sys', 'data-ppl': 'timer-line' }, icon('clock', 'ic ppl-sys-ic'), ' ', m.mine ? t().timerMine(x) : t().timerTheirs(shown(c), x)));
        continue;
      }
      const meta = h('span', { class: 'ppl-meta' }, m.expiresAt ? icon('clock', 'ic ppl-tick') : null, hm(m.ts), m.mine ? tick(m) : null);
      if (m.kind === 'attach' && m.media.once) {
        out.push(h('div', { class: `ppl-m ${m.mine ? 'me' : 'them'} media once`, 'data-msg': m.msgId, 'data-kind': 'once' }, onceBody(c, m), meta));
        continue;
      }
      if (m.kind === 'attach') {
        const md = m.media;
        out.push(h('div', { class: `ppl-m ${m.mine ? 'me' : 'them'} media ${md.round ? 'round' : md.type} ${m.status === 'queued' ? 'queued' : ''}`.replace(/\s+/g, ' ').trim(), 'data-msg': m.msgId, 'data-kind': md.round ? 'round' : md.type },
          mediaBody(c, m), md.caption ? h('p', { class: 'ppl-cap', text: md.caption }) : null, meta));
      } else out.push(h('div', { class: `ppl-m ${m.mine ? 'me' : 'them'} ${m.status === 'queued' ? 'queued' : ''}`.trim(), 'data-msg': m.msgId }, m.text, meta));
    }
    feed.replaceChildren(...out);
    if (atEnd || !feed.dataset.filled) feed.scrollTop = feed.scrollHeight;
    feed.dataset.filled = '1';
    if (c.unread && document.visibilityState === 'visible' && dialog.open && top().v === 'chat' && top().arg === c.personId) core.markRead(c.personId).catch(() => {});
  }

  // ---------------------------------------------------------------- a person's card
  function personView(pid) {
    const c = core.contact(pid);
    if (!c) return home();
    const page = h('div', { class: 'ppl-page' },
      h('div', { class: 'ppl-hero' }, av(shown(c), c.personId, 'lg'), h('b', { text: shown(c) }), h('small', {}, stateLine(c)), c.localName && c.localName !== c.name ? h('small', { text: c.name }) : null,
        core.byCentrals(pid) ? h('small', { 'data-ppl': 'by-centrals', text: t().byCentrals }) : null),
      h('div', { class: 'ppl-btns center' },
        h('button', { class: 'ppl-btn', type: 'button', onclick: () => replace('chat', pid) }, icon('bubble'), t().write),
        h('button', { class: 'ppl-btn ghost', type: 'button', 'data-ppl': 'compare', onclick: () => go('words', pid) }, icon('shield'), t().compare)),
      h('div', { class: 'ppl-group' },
        h('button', { class: 'ppl-row plain', type: 'button', 'data-ppl': 'rename', onclick: () => go('rename', pid) }, icon('edit'), h('div', { class: 't' }, h('b', { text: t().rename }), h('small', { text: t().renameSub }))),
        h('button', { class: 'ppl-row plain', type: 'button', 'data-ppl': 'timer', onclick: () => go('timer', pid) }, icon('clock'), h('div', { class: 't' }, h('b', { text: t().timerRow }), h('small', { text: t().ttl[c.ttl || 0] })))),
      h('div', { class: 'ppl-group' },
        c.state === 'blocked'
          ? h('button', { class: 'ppl-row plain', type: 'button', onclick: async () => { await core.unblock(pid); paint(); } }, icon('block'), h('div', { class: 't' }, h('b', { text: t().unblock })))
          : h('button', { class: 'ppl-row plain danger', type: 'button', 'data-ppl': 'block', onclick: async () => { await core.block(pid); paint(); } }, icon('block'), h('div', { class: 't' }, h('b', { text: t().block }), h('small', { class: 'wrap', text: t().blockSub }))),
        removeRow(c)));
    return [bar({ title: '' }), page];
  }

  function removeRow(c) {
    const row = h('div', { class: 'ppl-row plain danger' });
    const ask = () => {
      row.replaceChildren(h('div', { class: 't' }, h('small', { class: 'wrap', text: t().removeAsk(shown(c)) })),
        h('button', { class: 'ppl-btn danger', type: 'button', 'data-ppl': 'remove-yes', onclick: async () => { await core.remove(c.personId); stack = [{ v: 'home' }]; paint(); } }, t().yesRemove),
        h('button', { class: 'ppl-btn text', type: 'button', onclick: () => paint() }, t().cancel));
    };
    row.append(h('button', { class: 'ppl-ttl', type: 'button', 'data-ppl': 'remove', onclick: ask }, icon('close'), h('div', { class: 't' }, h('b', { text: t().remove }), h('small', { class: 'wrap', text: t().removeSub }))));
    return row;
  }

  function wordsView(pid) {
    const c = core.contact(pid);
    if (!c) return home();
    const grid = h('div', { class: 'ppl-words', 'data-ppl': 'words', 'aria-live': 'polite' });
    core.words(pid).then((w) => grid.replaceChildren(...w.words.map((x) => h('span', { text: x }))));
    const note = h('p', { class: 'ppl-err', role: 'alert' });
    const page = h('div', { class: 'ppl-page' },
      h('h2', { text: t().wordsH }), h('p', { text: t().wordsP(shown(c)) }), grid,
      h('div', { class: 'ppl-btns' },
        h('button', { class: 'ppl-btn', type: 'button', 'data-ppl': 'same', onclick: async () => { await core.setVerified(pid, true); goBack(); } }, t().same),
        h('button', { class: 'ppl-btn ghost', type: 'button', onclick: async () => { await core.setVerified(pid, false); note.textContent = t().notSameP; } }, t().notSame)),
      note);
    return [bar({ title: shown(c) }), page];
  }

  function timerView(pid) {
    const c = core.contact(pid);
    if (!c) return home();
    const page = h('div', { class: 'ppl-page' }, h('p', { text: t().timerP }),
      h('div', { class: 'ppl-group', role: 'radiogroup', 'aria-label': t().timerH }, ...[0, 86400, 604800, 7776000].map((ttl) => h('button', {
        class: 'ppl-row plain', type: 'button', role: 'radio', 'aria-checked': String((c.ttl || 0) === ttl), 'data-ttl': String(ttl),
        onclick: async () => { if ((c.ttl || 0) !== ttl) await core.setTimer(pid, ttl); goBack(); },
      }, h('div', { class: 't' }, h('b', { text: t().ttl[ttl] })), (c.ttl || 0) === ttl ? icon('check') : null))));
    return [bar({ title: t().timerH }), page];
  }

  function renameView(pid) {
    const c = core.contact(pid);
    const name = h('input', { class: 'ppl-input', id: 'ppl-rename', value: shown(c), maxlength: 40, 'data-autofocus': true });
    const page = h('form', { class: 'ppl-page', onsubmit: async (e) => { e.preventDefault(); try { await core.rename(pid, name.value); goBack(); } catch { name.focus(); } } },
      h('div', { class: 'ppl-field' }, h('label', { for: 'ppl-rename', text: t().rename }), name, h('small', { class: 'ppl-foot', text: t().renameSub })),
      h('button', { class: 'ppl-btn wide', type: 'submit' }, t().save));
    return [bar({ title: shown(c) }), page];
  }

  function meView() {
    const name = h('input', { class: 'ppl-input', id: 'ppl-me', value: core.me.name, maxlength: 40, 'data-autofocus': true });
    const page = h('form', { class: 'ppl-page', onsubmit: async (e) => { e.preventDefault(); try { await core.setMyName(name.value); goBack(); } catch { name.focus(); } } },
      h('div', { class: 'ppl-field' }, h('label', { for: 'ppl-me', text: t().meH }), name, h('small', { class: 'ppl-foot', text: t().yourNameHint })),
      h('button', { class: 'ppl-btn wide', type: 'submit' }, t().save));
    return [bar({ title: t().seenAs }), page];
  }

  // ---------------------------------------------------------------- «dile a …»: the card that sends
  function sendView({ pid, text, literal }) {
    const c = core.contact(pid);
    if (!c) return home();
    const ta = h('textarea', { class: 'ppl-text', id: 'ppl-sendtext', 'data-autofocus': true }, text);
    const err = h('p', { class: 'ppl-err', role: 'alert' });
    const page = h('form', { class: 'ppl-page', onsubmit: async (e) => {
      e.preventDefault();
      try { await core.send(pid, ta.value); replace('chat', pid); } catch (x) { err.textContent = x.code === 'pending' ? t().pending : x.code === 'blocked' ? t().blockedP(shown(c)) : t().down; }
    } },
      h('div', { class: 'ppl-group' }, h('div', { class: 'ppl-row' }, av(shown(c), c.personId), h('div', { class: 't' }, h('b', { text: t().sendTo(shown(c)) }), h('small', {}, stateLine(c))))),
      h('div', { class: 'ppl-field' }, h('label', { for: 'ppl-sendtext', class: 'ef-visually-hidden', text: t().typeHere }), ta),
      literal && literal !== text ? h('p', { class: 'ppl-foot' }, `${t().literal}: «${literal}»`) : null,
      err,
      h('div', { class: 'ppl-btns' }, h('button', { class: 'ppl-btn', type: 'submit', 'data-ppl': 'send-card' }, icon('send'), t().sendNow), h('button', { class: 'ppl-btn text', type: 'button', onclick: close }, t().cancel)));
    return [bar({ title: t().sendTo(shown(c)) }), page];
  }

  function unknownView({ name }) {
    const page = h('div', { class: 'ppl-page' }, h('p', { class: 'ink', text: t().noOne(name) }),
      h('div', { class: 'ppl-btns' }, h('button', { class: 'ppl-btn', type: 'button', onclick: () => replace(core.me ? 'invite' : 'intro', null) }, icon('userplus'), t().inviteName(name)),
        h('button', { class: 'ppl-btn ghost', type: 'button', onclick: () => replace('pick') }, t().otherPerson)));
    return [bar({ title: t().people }), page];
  }

  function pickView() {
    const page = h('div', { class: 'ppl-page' }, h('p', { text: t().pickNote }));
    if (!core.me) return intro({ v: 'pick' });
    const list = core.contacts.filter((c) => c.state !== 'blocked');
    if (list.length) page.append(h('div', { class: 'ppl-group' }, ...list.map((c) => h('button', { class: 'ppl-row', type: 'button', 'data-person': c.personId, onclick: () => replace('chat', c.personId) }, av(shown(c), c.personId), h('div', { class: 't' }, h('b', { text: shown(c) }), h('small', {}, stateLine(c)))))));
    page.append(h('div', { class: 'ppl-group' }, h('button', { class: 'ppl-row action', type: 'button', onclick: () => replace('invite') }, h('span', { class: 'icbox' }, icon('userplus')), h('div', { class: 't' }, h('b', { text: t().inviteNew }), h('small', { text: t().inviteNewSub })))));
    return [bar({ title: t().pick }), page];
  }

  // ---------------------------------------------------------------- unread, the toast
  let toastEl = null;
  let toastTimer = null;
  function toast(pid, text) {
    const c = core.contact(pid);
    if (!c) return;
    toastEl?.remove();
    toastEl = h('button', { class: 'ppl-toast', type: 'button', 'data-ppl': 'toast', onclick: () => { toastEl?.remove(); toastEl = null; open('chat', pid); } }, av(shown(c), pid), h('div', { class: 't' }, h('b', { text: shown(c) }), h('small', { text })));
    // inside the open sheet when there is one: a modal dialog sits above everything else on the page
    (dialog.open ? dialog : document.body).append(toastEl);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl?.remove(); toastEl = null; }, 6000);
  }

  // Somebody whose Central is now connected with this person's: both owners said so with their passkeys, over the words
  // they read to each other (elffuss-link, contracts/invite.md), so their invitation is taken at once. Whoever has no
  // name here yet is asked for it: the sheet's list keeps them until then.
  const taking = new Set();
  async function takeMeets() {
    if (!core.me || !core.running) return;
    for (const m of core.meets) {
      if (taking.has(m.id)) continue;
      taking.add(m.id);
      try {
        await core.acceptInvitation(await core.readInvitation(m.link), { central: m.hid, expected: m.name });
        core.met(m.id);
      } catch (e) {
        console.warn('[people] meet', e);
        if (['expired', 'gone', 'invalid', 'own'].includes(e.code)) core.met(m.id); // no use trying again
      } finally {
        taking.delete(m.id); // mb out of reach: when it is back ('online')
      }
    }
  }

  const totalUnread = () => core.contacts.reduce((n, c) => n + (c.state === 'blocked' ? 0 : c.unread || 0), 0) + core.meets.length;
  core.addEventListener('change', (e) => {
    unread(totalUnread());
    if (['meet', 'state', 'online'].includes(e.what)) takeMeets();
    if (e.what === 'meet' && core.state === 'none' && !document.querySelector('dialog[open]')) { clear(); open(); }
    if (e.what === 'message' && e.incoming) {
      const here = dialog.open && top().v === 'chat' && top().arg === e.personId && document.visibilityState === 'visible';
      if (!here) toast(e.personId, e.text || (e.media ? t().kind[e.media.round ? 'round' : e.media.type] : ''));
    }
    if (e.what === 'contacts' && e.joined && dialog.open && top().v === 'accept') { replace('chat', e.personId); return; }
    // the person accepted while their invitation is on the inviter's screen: straight to the chat with them
    if (e.what === 'contacts' && e.joined && dialog.open && top().v === 'invited' && top().arg?.id === e.invite) { replace('chat', e.personId); return; }
    if (e.what === 'contacts' && e.joined && !(dialog.open && top().v === 'chat' && top().arg === e.personId)) toast(e.personId, t().joined);
    if (!dialog.open) return;
    const v = top();
    if (v.v === 'chat' && (e.what === 'message' || e.what === 'online' || e.what === 'contacts') && (!e.personId || e.personId === v.arg)) {
      const feed = dialog.querySelector('[data-ppl="feed"]');
      const c = core.contact(v.arg);
      if (!c) return replace('home');
      // only what changed: the messages, unless the chat's state (the bar, the box) is not the one painted
      if (feed && chatSig(c) === dialog.dataset.sig) return void fillFeed(feed, c);
      return paint();
    }
    if (['home', 'pick'].includes(v.v) || (v.v === 'person' && e.what === 'contacts')) paint();
  });
  document.addEventListener('visibilitychange', () => {
    const v = top();
    if (document.visibilityState === 'visible' && dialog.open && v.v === 'chat') core.markRead(v.arg).catch(() => {});
  });
  addEventListener('storage', () => core.refresh());
  // The line to mb, checked when the page is in sight again (a phone freezes it in the background and its sockets die,
  // sometimes without a word), when the network comes back, when a notice is tapped, and every half minute while in
  // sight: what came meanwhile shows at once, not after a retry's wait or never (core.wake).
  const wake = () => { if (document.visibilityState === 'visible') core.wake().catch(() => {}); };
  document.addEventListener('visibilitychange', wake);
  document.addEventListener('resume', wake);
  addEventListener('pageshow', wake);
  addEventListener('online', wake);
  setInterval(wake, 30_000);
  // a tap on the notice when this tab was already open (people/sw.js)
  navigator.serviceWorker?.addEventListener('message', (e) => { if (e.data?.type === 'elffuss-people-open') { open('home'); wake(); } });

  // ---------------------------------------------------------------- the @ and «dile a …» in the Elffuss box
  const VERBS = /^(?:dile|escr[ií]bele|m[aá]ndale|preg[uú]ntale|avisa|av[ií]sale|env[ií]ale|cu[eé]ntale)\s+a\s+(@?[\p{L}\p{M}][\p{L}\p{M}.'’-]*)[\s,:]*(.*)$/isu;
  const VERBS_EN = /^(?:tell|message|text|ask|write to)\s+(@?[\p{L}\p{M}][\p{L}\p{M}.'’-]*)[\s,:]*(.*)$/isu;
  const MENTION = /(^|\s)@([\p{L}\p{M}][\p{L}\p{M}.'’-]*)/u;

  function find(name) {
    const want = foldName(String(name).replace(/^@/, ''));
    if (!want) return [];
    const all = core.contacts.filter((c) => c.state !== 'blocked');
    const exact = all.filter((c) => foldName(shown(c)) === want || foldName(shown(c)).split(' ')[0] === want);
    return exact.length ? exact : all.filter((c) => foldName(shown(c)).startsWith(want));
  }

  /** The words for the person, in direct speech when the request is indirect: «que llego tarde» → «Llego tarde». */
  function direct(rest) {
    let s = String(rest).trim().replace(/^(?:que|that)\s+/i, '');
    s = s.replace(/^[,.:;]\s*/, '');
    return s ? s[0].toUpperCase() + s.slice(1) : s;
  }

  function intercept(text) {
    if (!core.me || core.state !== 'ready') return false;
    const s = String(text).trim();
    let m = VERBS.exec(s) || VERBS_EN.exec(s);
    let name = null;
    let rest = '';
    if (m) { name = m[1]; rest = m[2]; }
    else if ((m = MENTION.exec(s))) { name = m[2]; rest = (s.slice(0, m.index) + ' ' + s.slice(m.index + m[0].length)).trim(); }
    if (!name) return false;
    const explicit = name.startsWith('@') || !VERBS.test(s) && !VERBS_EN.test(s);
    const found = find(name);
    if (!found.length) {
      if (!explicit) return false; // «dile a mi jefe …» with nobody called so: a request for Elffuss
      open('unknown', { name: name.replace(/^@/, ''), text: rest });
      return true;
    }
    if (found.length > 1) { open('pick'); return true; }
    const words = direct(rest);
    open('send', { pid: found[0].personId, text: words, literal: rest.trim() });
    return true;
  }

  let pop = null;
  let popIdx = 0;
  let popItems = [];
  function closePop() { pop?.remove(); pop = null; input?.setAttribute('aria-expanded', 'false'); }
  function mentionAt() {
    const before = input.value.slice(0, input.selectionStart ?? input.value.length);
    const m = /(^|\s)@([\p{L}\p{M}.'’-]{0,24})$/u.exec(before);
    return m ? { start: before.length - m[2].length - 1, q: m[2] } : null;
  }
  function choose(item) {
    const at = mentionAt();
    closePop();
    if (item.invite) { open(core.me ? 'invite' : 'intro', null); return; }
    if (!at) return;
    const name = shown(item.c);
    input.value = `${input.value.slice(0, at.start)}@${name} ${input.value.slice(input.selectionStart)}`;
    const caret = at.start + name.length + 2;
    input.setSelectionRange(caret, caret);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
  }
  function paintPop() {
    const at = mentionAt();
    if (!at) return closePop();
    const q = foldName(at.q);
    const people = core.contacts.filter((c) => c.state !== 'blocked' && (!q || foldName(shown(c)).split(' ').some((w) => w.startsWith(q)) || foldName(shown(c)).startsWith(q))).slice(0, 6);
    popItems = [...people.map((c) => ({ c })), { invite: true }];
    popIdx = Math.min(popIdx, popItems.length - 1);
    if (!pop) {
      pop = h('div', { class: 'ppl-pop', role: 'listbox', id: 'ppl-pop', 'aria-label': t().mention });
      form.append(pop);
      input.setAttribute('aria-controls', 'ppl-pop');
      input.setAttribute('aria-expanded', 'true');
    }
    const rows = [];
    if (people.length) rows.push(h('div', { class: 'hint', text: t().mention }));
    popItems.forEach((it, i) => {
      if (it.invite && people.length) rows.push(h('div', { class: 'sep' }));
      const sel = i === popIdx;
      const el = it.invite
        ? h('div', { role: 'option', class: 'action', 'aria-selected': String(sel), 'data-ppl-option': 'invite' }, h('span', { class: 'ppl-av', 'data-c': '3', 'aria-hidden': 'true' }, icon('userplus')), h('div', { class: 't' }, h('b', { text: t().inviteNew }), h('small', { text: t().inviteNewSub })))
        : h('div', { role: 'option', 'aria-selected': String(sel), 'data-ppl-option': it.c.personId }, av(shown(it.c), it.c.personId), h('div', { class: 't' }, h('b', { text: shown(it.c) }), h('small', {}, stateLine(it.c))));
      el.addEventListener('pointerdown', (e) => { e.preventDefault(); choose(it); });
      rows.push(el);
    });
    pop.replaceChildren(...rows);
  }
  function wireMention() {
    if (!input || !form) return;
    input.addEventListener('input', () => { if (core.state === 'ready' || core.state === 'none') paintPop(); });
    input.addEventListener('keydown', (e) => {
      if (!pop) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); popIdx = (popIdx + (e.key === 'ArrowDown' ? 1 : popItems.length - 1)) % popItems.length; paintPop(); }
      else if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); e.stopImmediatePropagation(); choose(popItems[popIdx]); }
      else if (e.key === 'Escape') { e.preventDefault(); closePop(); }
    }, true);
    input.addEventListener('blur', () => setTimeout(closePop, 150));
  }
  wireMention();

  // 'close' comes a task after the dialog closed: if it was opened again meanwhile (closed and reopened at once, or
  // «dile a …» right after Escape), that late event must not send the new view back to the list.
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    stack = [{ v: 'home' }];
    for (const u of urls.values()) URL.revokeObjectURL(u);
    urls.clear();
  });
  // the iPhone keyboard: the sheet is as tall as what the keyboard leaves visible, so the box sits on it and the bar with
  // the name stays in sight (the same as the Elffuss chat, keyboard.js)
  fitToKeyboard(dialog);

  return {
    core,
    ready,
    open: () => open('home'),
    openChat: (pid) => open('chat', pid),
    pick: () => open('pick'),
    intercept,
    invitation: (text) => open('accept', { text }),
    /**
     * What this chat does for Link's frame when its person, invited to a Central, connects their own with it
     * (link-client.js `contact`): who they are here, and an invitation of theirs for whoever invited them.
     */
    contact: {
      name: async () => { await ready(); return core.me?.name ?? ''; },
      make: async ({ name }) => { await ready(); if (!core.me) await core.createMe(name); return (await core.invite()).link; },
      drop: (link) => core.withdraw(link),
      linked: (x) => core.linked(x),
    },
    /**
     * The installed app on a phone, nobody here yet: «¿Vienes por una invitación?» as a card in the empty chat (never
     * a sheet over it: it must not stand in front of the kids door, the Link sheet or an update), until there is a
     * person here or it is closed.
     */
    async firstRun(welcome = document.getElementById('welcome')) {
      const i = installInfo();
      if (!i.installed || !i.phone || !welcome) return;
      if ((await ready()) !== 'none') return;
      try { if (localStorage.getItem('elffuss.people.welcomed')) return; } catch { return; }
      const forget = () => { try { localStorage.setItem('elffuss.people.welcomed', '1'); } catch { /* — */ } card.remove(); };
      const card = h('section', { class: 'ppl-invite-card', 'data-ppl': 'invite-card', 'aria-label': t().welcomeH },
        h('div', { class: 't' }, h('b', { text: t().welcomeH })), // one line: the empty chat has enough words (the owner, 2026-12-19)
        h('button', { class: 'ppl-btn', type: 'button', 'data-ppl': 'paste-invite', onclick: async () => {
          let text = '';
          try { text = (await navigator.clipboard.readText()).trim(); } catch { /* not allowed: paste by hand */ }
          forget();
          if (/\/i#[A-Za-z0-9_-]{60,}/.test(text)) open('accept', { text }); else open('paste');
        } }, t().pasteInvite),
        h('button', { class: 'ppl-ib', type: 'button', 'aria-label': t().close, 'data-ppl': 'invite-card-close', onclick: forget }, icon('close')));
      welcome.prepend(card);
      core.addEventListener('change', (e) => { if (e.what === 'state' && core.me) card.remove(); });
    },
    get unread() { return totalUnread(); },
  };
}
