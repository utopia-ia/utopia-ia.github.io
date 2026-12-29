// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
// The elffuss.com chat: a model running in this browser with the Elffuss engine answers. The model, its name and its
// size come from the engine's registry (js/engine/registro.js), never from this file. Nothing is downloaded until
// the visitor presses the download button, and nothing the visitor types is sent anywhere except a web search the
// model makes (web.js, the search words or one address, shown on its card) and the feedback the visitor chooses to
// send (feedback.js: anonymized, shown first, with a countdown to cancel): the engine runs here and the chats are
// kept in this browser (store.js).
//
// The model has Claw's tools for apps and the engine's memory tools (tools.js): it builds a small web app that runs at
// once in the panel next to the chat (panel.js), and remembers what the user asks it to. The apps are kept in Claw's
// own storage in this browser, reached through Claw's bridge page (bridge.js). The memory is the one memory every
// Elffuss app shares, kept only in this browser by its store page (memory-wire.js): each turn gets only the facts
// relevant to it, within a budget set by the model's context, and nothing is saved unless the user said it.
//
// It also makes pictures, music, speech and video with the elffuss-ai SDK (media-tools.js, the SDK copied by pin into
// /vendor/elffuss-ai/): the chat model leaves the graphics card to the task while it runs and comes back after. What
// the user attaches (documents, photos, videos) is read here (attach.js) and never leaves the device.
//
// On the Central's own computer (Link spec local-profiles) the chat asks «¿Quién eres?» through the Link frame before
// anything of anyone opens, keeps each person's things apart (seat.js) and never runs a model of its own: the Central
// on that computer answers every turn.

// First: data kept in a newer format than this code knows stops everything here (data-guard.js); then, on the
// Central's own computer, every store this page opens from here on is someone's (seat.js).
import './data-guard.js';
import * as seat from './seat.js';
import * as store from './store.js';
import { render } from './md.js';
import { MODELS, cachea } from './js/engine/registro.js';
import * as bridge from './bridge.js';
import * as panel from './panel.js';
import * as memory from './memory-wire.js';
import { offerInstall, installGate } from './install.js';
import * as web from './web.js';
import * as appview from './appview.js';
import { mirror, preview, WORDS as MIRROR_WORDS, mountNote } from './mirror.js';
import { centralNo, centralRefusal } from './central-no.js';
import { parseToolCall, writingTool, systemPrompt, contextBlock, withContext, CONTEXT_LABEL, REPLY, VOICE } from './tools.js';
import { searchKey, fitResult, composePrompt, composeMessage } from './web-answer.js';
import { createMediaTools, isMediaTool, mediaKindOf, mediaUrl, getMedia, putMedia, downloadName, removeChatMedia, setMediaChat, formatBytes, describedLine, isTextPage } from './media-tools.js';
import { createLibrary } from './library.js';
import { createPeopleUi } from './people/ui.js';
import { needsMediaTools, hasMediaIn, editTarget, cutoutAsked, asksForText } from './media-intent.js';
import { needsAppTools, wrapsOnlyMedia } from './app-intent.js';
import { attachFile, attachmentOf, docContext, mediaContext, kindOf, DOC_ACCEPT, canRecord, recorderPanel, peaksCanvas, startRecording, toMono16k, keepVoiceNote, renderPdfPage, mergeScans, DOC_BUDGET } from './attach.js';
import { createVoice } from './voice.js';
import { inputHistory } from './input-history.js';
import { fitToKeyboard } from './keyboard.js';
import { initWelcome } from './welcome.js';
import { startTheme, themeText } from './theme.js';
import { needsImprove } from './improve-intent.js';
import { replyLang } from './reply-lang.js';
import * as improve from './improve.js';
import * as feedback from './feedback.js';
// Elffuss Link (F1): the chat on a phone can use the Central's model. The keys, the record and the connection live in
// the Link frame, served by this site at /link/frame.html (built from elffuss-link and pinned by link-sync.mjs, see
// link/PIN.json) since 2026-12-03: from link.elffuss.com, an installed iPhone app lost the frame's storage every time
// it was closed and forgot its Central (Link SECURITY.md §14). The modules of link/ only speak to it.
// Only the taint rules are loaded with the page (pure functions, no network): a conversation that once had the
// Central's answers keeps asking before every tool, even after Link is turned off. The rest loads with Link (linkOn).
import * as linkTaint from './link/taint.js';

const $ = (id) => document.getElementById(id);
// The Elffuss Kids app (kids.elffuss.com → /?kids=1, chat/kids/manifest.json): kids mode, or its door until the Central
// gives this device to a child (see the end of this file).
const kidsApp = (() => { try { return new URLSearchParams(location.search).get('kids') === '1'; } catch { return false; } })();

offerInstall();

// A link to another Elffuss app. The ones that work in a frame open inside this page (appview.js), the rest
// (Code, Tools) outside. Installed as an app, «outside» must be said with window.open: a plain link to another
// origin would open inside this window, under the browser's own bar with the address, which no page can hide.
addEventListener('click', (e) => {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const a = e.target.closest?.('a[href]');
  if (!a) return;
  let url;
  try { url = new URL(a.href, location.href); } catch { return; }
  if (!/^https?:$/.test(url.protocol) || url.origin === location.origin) return;
  if (!a.hasAttribute('data-outside') && appview.embeddable(url)) {
    e.preventDefault();
    closeSide();
    if (ui.sheet?.open) ui.sheet.close();
    appview.open(url.href);
    return;
  }
  if (!(matchMedia('(display-mode: standalone)').matches || navigator.standalone === true)) return;
  e.preventDefault();
  window.open(url.href, '_blank', 'noopener');
});
const root = document.documentElement;
let lang = root.lang === 'es' ? 'es' : 'en';
const locale = () => (lang === 'es' ? 'es-ES' : 'en-US');

// ---------- Words ----------
const T = {
  en: {
    title: 'Elffuss · Chat with an AI that runs in your browser',
    newChat: 'New chat',
    gateTitle: 'Download the model to get an answer',
    gateBody: (label) => `${label} answers on this device. Your browser downloads it once and keeps it for your next visit.`,
    gateBtn: (size) => `Download ${size}`,
    gateAlso: (size) => `Includes what looks at your photos (${size}): all of it at once.`,
    bytes: (n) => `${n} bytes`,
    starting: 'Starting the graphics card…',
    downloading: (a, b, p) => `Downloading the model · ${a} of ${b} · ${p} %`,
    downloadingPct: (p) => `Downloading the model · ${p} %`,
    gpu: (p) => `Loading the model onto the graphics card · ${p} %`,
    gpuNet: (p) => `Loading the model onto the graphics card · ${p} % · read from the network, not saved`,
    cpu: (p) => `Loading the model into the processor · ${p} %`,
    lbNotSaved: 'Not saved',
    notSaved: 'This browser could not save the model, so your next visit will download it again.',
    notSavedSpace: (free) => `This browser could not save the model, so your next visit will download it again. Usually the disk is almost full${free ? ` (the browser has ${free} left)` : ''}: free some space, or install Elffuss as an app, which gives it room that is not cleared.`,
    lbDownload: 'Download',
    lbHere: 'Already in this browser',
    lbLoad: 'Load onto the graphics card',
    story: (label, size, cached) => [
      ['No server is answering you.', 'The replies are written on this device, by its own graphics card. What you type stays here, except a web search you ask for or feedback you choose to send.'],
      cached
        ? ['The model was already in this browser.', '0 bytes from the network. It only has to go from disk to the graphics card.']
        : ['You are downloading the whole model.', `${label}, ${size}. Only this once: on your next visit it is read from this browser, with 0 bytes from the network.`],
      ['On an engine we wrote ourselves.', 'Elffuss Engine writes up to 1.8 times faster than other engines, with the same model in the same browser.'],
      ['No account, no key, no bill per message.', 'There is nobody in the middle to charge you for it.'],
      ['Tested before every release.', 'Every version of the engine passes more than 200 tests, 86 of them checked against llama.cpp.'],
    ],
    fromDisk: 'Reading the model from this browser · 0 bytes to download',
    index: 'Reading the model index…',
    ready: 'Model ready',
    stCached: 'In this browser · 0 bytes to download',
    bootFailed: (why) => `The chat could not finish starting (${why}). Reload the page to try again.`,
    stMissing: (size) => `${size} to download, once`,
    stReady: 'Ready on this device',
    stLoading: 'Loading…',
    fineCached: (label) => `${label} is already in this browser: 0 bytes to download. It runs on this device, and chats are kept in this browser only.`,
    fineReady: (label) => `${label} is loaded and runs on this device. Chats are kept in this browser only.`,
    fineMissing: (label, size) => `The first answer needs a one-time download of ${label}, ${size}. It runs on this device, and chats are kept in this browser only.`,
    localOwnerApps: 'On this computer, Claw and Code open your things, for whoever opens them. The other people here only see theirs in this chat.',
    localFine: 'Your Central answers, on this same computer. Your conversations are kept here, apart from everyone else\'s.',
    localOtherApps: 'Claw and Code on this computer open the things of whoever runs the Central, not yours. Yours are here, in this chat.',
    fineCpu: 'This browser has no usable WebGPU, so the model runs on the processor: slower than on a graphics card.',
    thinking: 'Thinking…',
    reading: (n) => `Reading · ${n}%`,
    speed: (r, rs, w, ws) => `Read ${r} tokens at ${rs} tok/s · wrote ${w} at ${ws} tok/s`,
    speedCached: (c) => ` (${c} already in memory)`,
    reasoning: 'Reasoning',
    stopped: 'Stopped',
    cut: 'The model used its whole thinking budget before writing an answer. It can answer straight away instead, more briefly.',
    noAnswer: 'No answer: the model was not downloaded.',
    errSpace: 'The model could not be downloaded. Usually there is not enough free disk space, or the connection dropped. Free some space and try again.',
    errTab: 'Another Elffuss tab has this model loaded. Close that tab and try again.',
    errGpu: 'This browser has no WebGPU available.',
    errMemory: 'There is not enough graphics memory for this model on this device.',
    errBinding: 'This browser does not allow buffers large enough for this model.',
    errLost: 'The graphics card was reset and the model was unloaded. Send your message again to reload it.',
    errGeneric: 'The model could not answer.',
    retry: 'Try again',
    noReason: 'Answer without reasoning',
    makeApp: 'Create as an app',
    details: 'Details',
    delAsk: 'Delete this chat?',
    delYes: 'Delete',
    delNo: 'Keep',
    delLabel: (t) => `Delete “${t}”`,
    noPersist: 'This browser is not letting the page keep chats, so they will be gone when you close it.',
    whyNoWebgpu: 'Detail: this browser has no WebGPU.',
    whyNoAdapter: 'Detail: WebGPU is present but offers no graphics adapter.',
    whyNoF16: 'Detail: the graphics adapter lacks 16-bit shader support (shader-f16), which the engine needs.',
    whyFallback: 'Detail: WebGPU offers only a software adapter here.',
    // Apps, memory and the panel
    buildingApp: (n) => `Building the app · ${n} ${n === 1 ? 'line' : 'lines'}`,
    usingTool: 'Using a tool…',
    saving: 'Saving…',
    appNew: 'New app',
    appUpdated: 'App updated',
    appOpened: 'App opened',
    appSavedLine: 'Saved in your apps, shared with Claw',
    appNotSavedLine: 'Runs here, not saved: Claw’s storage is not available',
    appDeniedLine: 'Runs here, not saved: saving was not allowed',
    open: 'Open',
    openInClaw: 'Open in Claw',
    closeApp: 'Close the app',
    fullScreen: 'Full screen',
    exitFull: 'Exit full screen',
    panelSaved: 'Saved · shared with Claw',
    panelNotSaved: 'Not saved',
    memList: 'What Elffuss remembers',
    memTitle: 'Memory',
    appList: 'Your apps',
    webSearching: 'Searching the web…',
    webSearched: 'Searched the web',
    webReading: 'Reading the page…',
    webRead: 'Read the page',
    webSentSearch: 'Only these search words left this device, to DuckDuckGo.',
    webSentUrl: 'Only this address left this device, to read the page.',
    webSentRead: (n) => `Only these search words left this device, to DuckDuckGo, and the ${n === 1 ? 'address of the page' : n + ' addresses of the pages'} it read to answer.`,
    webSentSite: (n) => `Only the search words and ${n === 1 ? 'this address' : 'these ' + n + ' addresses'} left this device, to read that site (its robots.txt included).`,
    webMore: (n) => (n ? `${n} ${n === 1 ? 'result' : 'results'} and what left this device` : 'What left this device'),
    webSent: ({ engine, ddg, pages, site }) => {
      const to = engine && ddg ? 'to the Elffuss search server, which asks several search engines, and, as a fallback, to DuckDuckGo'
        : engine ? 'to the Elffuss search server, which asks several search engines' : ddg ? 'to DuckDuckGo' : '';
      const words = to ? `the search words, ${to}` : (site ? 'the search words' : '');
      const addr = pages ? `${pages === 1 ? 'one address' : pages + ' addresses'} to read ${site ? 'that site (its robots.txt included)' : 'the pages that answer'}` : '';
      return `Only this left this device: ${[words, addr].filter(Boolean).join('; and ')}.`;
    },
    webSiteSearching: 'Searching the site…',
    webSiteSearched: 'Searched the site',
    appNone: 'No apps yet.',
    appsDown: 'Your apps are not available right now: Claw’s storage does not answer.',
    toolFailed: 'The tool did not work',
    askApps: 'Save this app in your apps?',
    askAppsBody: 'Apps made here are kept in Claw, in this browser, and listed under Your apps. It runs here either way. You are asked once.',
    allow: 'Allow',
    deny: 'Not now',
    mineEmpty: 'Apps you build here or in Claw show up here.',
    mineDown: 'Not available: Claw’s storage does not answer.',
    mineMore: (n) => `${n} more in Claw`,
    memCount: (n) => (n === 0 ? 'Remembers nothing yet' : n === 1 ? 'Remembers 1 thing' : `Remembers ${n} things`),
    memBtnOn: 'Memory on in this chat: it uses and saves what you ask it to remember. Press to turn it off here.',
    memDownBtn: 'Memory is not available right now; it keeps trying on its own',
    memBtnOff: 'Memory off in this chat: it neither reads nor saves memories. Press to turn it on.',
    forgetLearnt: (n) => (n === 1 ? 'Also forget the 1 thing I learnt here' : `Also forget the ${n} things I learnt here`),
    forgetFailed: 'I could not forget what I learnt here, so the chat is still here. Try again in a moment.',
    listKept: '(The list was shown to the user. Call memory.list again if you need it.)',
    anythingElse: 'Anything else?',
    webClose: 'This is what I found; you can read it in these sources:',
    webPartial: 'This is what I have found so far; you can read it in these sources:',
    webProgress: (host, n, of) => `Reading ${host}… (${n}/${of})`,
    webAsking: (n, of) => `Asking the search engines… (${n}/${of})`,
    webSlowTool: 'The search took too long and was cut short.',
    alreadyAbove: 'That result is already above: do not ask for it again. Answer the user now from what the results say, with their links.',
    answerNow: 'No more searches in this turn. Answer the user now from what the results above say, with their links.',
    digest: '(summary: read in full earlier in this turn)',
    centralQuiet: 'Your Central has not answered yet. You can wait, or press Stop.',
    stalled: 'The model stopped answering. Try again: it is loaded again if it has to be.',
    cutCentral: '(cut: the connection to your Central was lost; this device answers again below)',
    cutCentralHere: '(cut: the connection to your Central was lost)',
    toolDenied: 'Not allowed',
    askSearch: (who) => `“${who}” wants to search the internet`,
    askRead: (who) => `“${who}” wants to read a web page`,
    askUse: (who) => `“${who}” wants to use a tool here`,
    askNote: (fp) => `This chat has answers from your Central (fingerprint ${fp}). Nothing runs here unless you allow it.`,
    askAlwaysNote: { web: '“Always allow” covers every search and page this Central asks for. Take it back by opening any search, with “Ask again”.',
      apps: '“Always allow” covers the apps this Central asks for. Take it back with “Ask again”.',
      media: '“Always allow” covers the pictures, audio and video this Central asks for. Take it back with “Ask again”.' },
    askAlways: 'Always allow',
    askOnce: 'Just this once',
    askNo: 'No',
    askWhat: { 'app.create': (a) => `Build the app “${a.name || 'no name'}”`, 'app.open': (a) => `Open the app “${a.name || 'in the panel'}”`, 'app.list': () => 'See the list of your apps',
      'memory.save': (a) => `Save in memory: ${a.fact || ''}`, 'memory.list': () => 'See what it remembers about you', 'memory.forget': (a) => `Forget: ${a.query || a.id || ''}`,
      image: (a) => `Make a picture: ${a.prompt || ''}`, audio: (a) => `Make audio: ${a.prompt || a.text || ''}`, video: (a) => `Make a video: ${a.prompt || ''}` },
    alwaysOn: 'Always allowed for this Central.',
    alwaysOff: 'Ask again',
    alwaysGone: 'It will ask next time.',
    linkEntry: 'Your Central',
    cutTool: 'The model ran out of room before it finished. Ask again, perhaps for something smaller.',
    appError: (m) => `The app hit an error: ${m}`,
    fixIt: 'Ask to fix it',
    fixAsk: (name, m) => `The app “${name}” shows this error: ${m}. Fix it.`,
    // Media tools and attachments
    mediaMaking: { image: 'Making a picture', audio: 'Making the audio', video: 'Making a video' },
    mediaKind: { image: 'Picture', audio: 'Audio', video: 'Video', doc: 'Document' },
    mediaStop: 'Stop',
    mediaDownload: 'Download',
    mediaGone: 'No longer in this browser.',
    mediaCannot: 'Not on this device',
    mediaDenied: 'Nothing was downloaded, so nothing was made.',
    mediaNeed: (verb, size) => `To ${verb}, ${size} has to be downloaded once.`,
    mediaNeedBtn: (verb) => `Download and ${verb}`,
    mediaVerb: { 'image.generate': 'make the picture', 'video.animate': 'animate it', 'video.generate': 'make the video', 'audio.music': 'make the music', 'audio.sfx': 'make the sound', 'audio.speak': 'read it aloud', 'image.describe': 'look at it', 'image.markdown': 'read it', 'image.cutout': 'take the background out' },
    mediaLooked: 'Looked at',
    madeFrom: 'Made from',
    looking: 'Looking at the picture…',
    reading: 'Reading the text in the picture…',
    mediaRead: 'Text read',
    mediaReadLines: (n, low) => `${n} ${n === 1 ? 'line' : 'lines'} read at full resolution${low ? ', an uncertain reading' : ''}.`,
    mediaReadNone: 'There is no written text in it.',
    mediaReadDoc: (id) => `Kept as a document (${id}).`,
    unseen: (id, r) => `[${id}] (the picture could not be looked at${r ? `: ${r}` : ''}; if asked what it shows, say so and do not guess)`,
    onlyAttach: '(The user only sent this picture, with no text. Say in one or two sentences, in their language, what it shows. Do not call any tool.)',
    seenChips: ['Animate it', 'Take the background out', 'Make it a watercolour', 'What is in it?'],
    mediaHere: 'Made on this device. Kept in this browser.',
    mediaHereCentral: 'Made by your Central. Kept in this browser, in the Gallery.',
    mediaGallery: 'Gallery',
    mediaInGallery: 'Kept in the Gallery.',
    mgTitle: { image: 'Download the picture model?', audio: 'Download the audio model?', video: 'Download the video model?', voice: 'Download the voice model?', vision: 'Download the model that looks at pictures?' },
    mgBody: 'It runs on this device: what you ask for is made here, not on a server. The model is downloaded once and kept in this browser for every Elffuss app. While it works, the chat model steps aside and comes back after.',
    mgBtn: (size) => `Download ${size} and make it`,
    mgBtnVision: (size) => `Download ${size} and look`,
    mgBodyVision: 'It runs on this device, so the picture does not leave it. The model is downloaded once and kept in this browser for every Elffuss app; what a picture shows is kept with it.',
    noToolHere: 'No tool is needed: what the picture shows is above. Answer in plain text, in the user\'s language, in one or two sentences.',
    mgNo: 'Not now',
    attach: 'Attach',
    attReading: 'Reading…',
    attFailed: 'This file could not be read here.',
    attUnsupported: 'This kind of file cannot be attached.',
    attRemove: (n) => `Remove ${n}`,
    docPages: (n) => (n === 1 ? '1 page' : `${n} pages`),
    docChars: (n) => `${new Intl.NumberFormat('en-US').format(n)} characters`,
    docCut: (n) => `the model reads the first ${new Intl.NumberFormat('en-US').format(n)}`,
    attached: 'Here is what I attached.',
    recording: (s) => `Recording · ${s}`,
    recHint: 'Tap the microphone to send, or release it if you are holding it',
    recCancel: 'Discard the voice note',
    transcribing: 'Writing down your voice note…',
    voiceEmpty: 'Nothing could be heard in the voice note.',
    voiceNote: 'Voice note',
    micDenied: 'The microphone is not available: this browser did not allow it.',
    // Feedback (feedback.js): the thumbs under an answer, «Report this chat», and the box that sends them
    fbRate: 'Rate this answer',
    fbGood: 'Good answer',
    fbBad: 'Bad answer',
    fbSentShort: 'Sent',
    fbReport: 'Report this chat',
    fbReportTitle: 'Send this conversation to Elffuss because something went wrong. You can check exactly what goes before it is sent.',
    fbHeadGood: (s) => `Good answer · sending in ${s} s`,
    fbHeadBad: (s) => `Bad answer · sending in ${s} s`,
    fbHeadReport: (s) => `Report · sending in ${s} s`,
    fbPreparing: 'Preparing what will be sent…',
    fbWhat: 'This conversation goes to Elffuss with names, places, numbers and other details replaced by tags such as [PERSON_1]. Pictures, files and recordings are not sent, and Elffuss keeps nothing that says who sent it. Something can slip through, so check it under "See exactly what will be sent".',
    fbShow: 'See exactly what will be sent',
    fbExact: 'The exact data that will be sent',
    fbCut: (d, s) => {
      const n = (x) => new Intl.NumberFormat('en-US').format(x);
      const what = [d ? (d === 1 ? '1 message is left out' : `${n(d)} messages are left out`) : '', s ? (s === 1 ? '1 long message is shortened' : `${n(s)} long messages are shortened`) : ''];
      return `This chat is too long to send whole: ${what.filter(Boolean).join(' and ')}. The marks [cut] and "left out" show where.`;
    },
    fbPaused: 'Paused. Nothing is sent until you choose.',
    fbSendNow: 'Send now',
    fbCancel: 'Cancel',
    fbSending: 'Sending…',
    fbSent: 'Sent. Thank you.',
    fbNotSent: 'Not sent.',
    fbOffline: 'You are offline, so nothing was sent.',
    fbFailed: 'It could not be sent, so nothing was saved. Try again later.',
    fbBusy: 'Too many sent in a short time. Try again in a few minutes.',
    fbDaily: 'You have sent a lot today. Try again tomorrow.',
    fbUnsure: 'The connection dropped, so it may not have arrived. It is not sent again, so it never arrives twice.',
    fbMaybeSent: 'May have arrived',
    fbPrepFailed: 'This conversation could not be prepared, so nothing was sent.',
    fbTryAgain: 'Try again',
    fbClose: 'Close',
    fbAnnounce: (s) => `Ready to send in ${s} seconds. Press Cancel or Escape to stop it.`,
  },
  es: {
    title: 'Elffuss · Chatea con una IA que corre en tu navegador',
    newChat: 'Nueva conversación',
    gateTitle: 'Descarga el modelo para recibir la respuesta',
    gateBody: (label) => `${label} responde en este dispositivo. El navegador lo descarga una vez y lo guarda para la próxima visita.`,
    gateBtn: (size) => `Descargar ${size}`,
    gateAlso: (size) => `Incluye lo que mira tus fotos (${size}): todo de una vez.`,
    bytes: (n) => `${n} bytes`,
    starting: 'Encendiendo la tarjeta gráfica…',
    downloading: (a, b, p) => `Descargando el modelo · ${a} de ${b} · ${p} %`,
    downloadingPct: (p) => `Descargando el modelo · ${p} %`,
    gpu: (p) => `Cargando el modelo en la tarjeta gráfica · ${p} %`,
    gpuNet: (p) => `Cargando el modelo en la tarjeta gráfica · ${p} % · leído de la red, sin guardar`,
    cpu: (p) => `Cargando el modelo en el procesador · ${p} %`,
    lbNotSaved: 'Sin guardar',
    notSaved: 'Este navegador no ha podido guardar el modelo, así que en la próxima visita se volverá a descargar.',
    notSavedSpace: (free) => `Este navegador no ha podido guardar el modelo, así que en la próxima visita se volverá a descargar. Suele ser el disco casi lleno${free ? ` (al navegador le quedan ${free})` : ''}: libera espacio, o instala Elffuss como app, que le da un sitio que no se borra.`,
    lbDownload: 'Descargar',
    lbHere: 'Ya está en este navegador',
    lbLoad: 'Cargar en la tarjeta gráfica',
    story: (label, size, cached) => [
      ['Aquí no contesta ningún servidor.', 'Las respuestas se escriben en este dispositivo, con su propia tarjeta gráfica. Lo que escribes no sale de aquí, salvo las búsquedas web que le pidas o una valoración o un aviso que decidas mandar.'],
      cached
        ? ['El modelo ya estaba en este navegador.', '0 bytes de red. Solo tiene que pasar del disco a la tarjeta gráfica.']
        : ['Estás bajando el modelo entero.', `${label}, ${size}. Solo esta vez: en la próxima visita se lee de este navegador, con 0 bytes de red.`],
      ['Con un motor hecho por nosotros.', 'Elffuss Engine escribe hasta 1,8 veces más rápido que otros motores, con el mismo modelo y en el mismo navegador.'],
      ['Sin cuenta, sin clave y sin pagar por mensaje.', 'No hay nadie en medio que te lo cobre.'],
      ['Probado antes de cada versión.', 'Cada versión del motor pasa más de 200 pruebas, 86 de ellas comparadas con llama.cpp.'],
    ],
    fromDisk: 'Leyendo el modelo de este navegador · 0 bytes que descargar',
    index: 'Leyendo el índice del modelo…',
    ready: 'Modelo listo',
    stCached: 'En este navegador · 0 bytes que descargar',
    bootFailed: (why) => `El chat no ha terminado de arrancar (${why}). Recarga la página para intentarlo otra vez.`,
    stMissing: (size) => `${size} que descargar, una vez`,
    stReady: 'Listo en este dispositivo',
    stLoading: 'Cargando…',
    fineCached: (label) => `${label} ya está en este navegador: 0 bytes que descargar. Corre en este dispositivo y las conversaciones se guardan solo en este navegador.`,
    fineReady: (label) => `${label} está cargado y corre en este dispositivo. Las conversaciones se guardan solo en este navegador.`,
    fineMissing: (label, size) => `La primera respuesta necesita descargar una vez ${label}, ${size}. Corre en este dispositivo y las conversaciones se guardan solo en este navegador.`,
    localOwnerApps: 'En este ordenador, Claw y Code abren tus cosas a quien los abra. Las demás personas solo ven las suyas en este chat.',
    localFine: 'Responde tu Central, en este mismo ordenador. Tus conversaciones se guardan aquí, aparte de las de los demás.',
    localOtherApps: 'Claw y Code en este ordenador abren las cosas de quien administra la Central, no las tuyas. Las tuyas están aquí, en este chat.',
    fineCpu: 'Este navegador no tiene WebGPU utilizable, así que el modelo corre en el procesador: más despacio que en una tarjeta gráfica.',
    thinking: 'Pensando…',
    reading: (n) => `Leyendo · ${n} %`,
    speed: (r, rs, w, ws) => `Leyó ${r} tokens a ${rs} tok/s · escribió ${w} a ${ws} tok/s`,
    speedCached: (c) => ` (${c} ya en memoria)`,
    reasoning: 'Razonamiento',
    stopped: 'Parada',
    cut: 'El modelo agotó todo su margen para pensar antes de escribir la respuesta. Puede responder directamente, de forma más breve.',
    noAnswer: 'Sin respuesta: no se descargó el modelo.',
    errSpace: 'No se pudo descargar el modelo. Suele ser falta de espacio en disco o una conexión que se ha cortado. Libera espacio y vuelve a intentarlo.',
    errTab: 'Otra pestaña de Elffuss tiene este modelo cargado. Ciérrala y vuelve a intentarlo.',
    errGpu: 'Este navegador no tiene WebGPU disponible.',
    errMemory: 'No hay memoria gráfica suficiente para este modelo en este dispositivo.',
    errBinding: 'Este navegador no permite búferes tan grandes como necesita este modelo.',
    errLost: 'La tarjeta gráfica se ha reiniciado y el modelo se ha descargado de ella. Vuelve a enviar el mensaje para cargarlo otra vez.',
    errGeneric: 'El modelo no ha podido responder.',
    retry: 'Reintentar',
    noReason: 'Responder sin razonar',
    makeApp: 'Crear como app',
    details: 'Detalles',
    delAsk: '¿Borrar esta conversación?',
    delYes: 'Borrar',
    delNo: 'Conservar',
    delLabel: (t) => `Borrar «${t}»`,
    noPersist: 'Este navegador no deja que la página guarde las conversaciones, así que se perderán al cerrarla.',
    whyNoWebgpu: 'Detalle: este navegador no tiene WebGPU.',
    whyNoAdapter: 'Detalle: hay WebGPU, pero no ofrece ningún adaptador gráfico.',
    whyNoF16: 'Detalle: el adaptador gráfico no admite shaders de 16 bits (shader-f16), que el motor necesita.',
    whyFallback: 'Detalle: aquí WebGPU solo ofrece un adaptador por software.',
    buildingApp: (n) => `Construyendo la app · ${n} ${n === 1 ? 'línea' : 'líneas'}`,
    usingTool: 'Usando una herramienta…',
    saving: 'Guardando…',
    appNew: 'App nueva',
    appUpdated: 'App actualizada',
    appOpened: 'App abierta',
    appSavedLine: 'Guardada en tus apps, compartida con Claw',
    appNotSavedLine: 'Funciona aquí, sin guardar: el almacén de Claw no está disponible',
    appDeniedLine: 'Funciona aquí, sin guardar: no se permitió guardarla',
    open: 'Abrir',
    openInClaw: 'Abrir en Claw',
    closeApp: 'Cerrar la app',
    fullScreen: 'Pantalla completa',
    exitFull: 'Salir de pantalla completa',
    panelSaved: 'Guardada · compartida con Claw',
    panelNotSaved: 'Sin guardar',
    memList: 'Lo que recuerda Elffuss',
    memTitle: 'Memoria',
    appList: 'Tus apps',
    webSearching: 'Buscando en la web…',
    webSearched: 'Búsqueda en la web',
    webReading: 'Leyendo la página…',
    webRead: 'Página leída',
    webSentSearch: 'Solo estas palabras han salido de este dispositivo, hacia DuckDuckGo.',
    webSentUrl: 'Solo esta dirección ha salido de este dispositivo, para leer la página.',
    webSentRead: (n) => `Solo estas palabras han salido de este dispositivo, hacia DuckDuckGo, y ${n === 1 ? 'la dirección de la página que se leyó' : 'las direcciones de las ' + n + ' páginas que se leyeron'} para responder.`,
    webSentSite: (n) => `Solo las palabras de la búsqueda y ${n === 1 ? 'esta dirección han' : 'estas ' + n + ' direcciones han'} salido de este dispositivo, para leer esa web (con su robots.txt).`,
    webMore: (n) => (n ? `${n} ${n === 1 ? 'resultado' : 'resultados'} y qué ha salido de este dispositivo` : 'Qué ha salido de este dispositivo'),
    webSent: ({ engine, ddg, pages, site }) => {
      const to = engine && ddg ? 'a nuestro propio buscador (Elffuss), que pregunta a varios buscadores, y como respaldo a DuckDuckGo'
        : engine ? 'a nuestro propio buscador (Elffuss), que pregunta a varios buscadores' : ddg ? 'a DuckDuckGo' : '';
      const words = to ? `las palabras de la búsqueda, ${to}` : (site ? 'las palabras de la búsqueda' : '');
      const addr = pages ? `${pages === 1 ? 'una dirección' : pages + ' direcciones'} para leer ${site ? 'esa web (con su robots.txt)' : 'las páginas que responden'}` : '';
      return `Solo ha salido de este dispositivo: ${[words, addr].filter(Boolean).join('; y ')}.`;
    },
    webSiteSearching: 'Buscando en la web…',
    webSiteSearched: 'Búsqueda dentro de la web',
    appNone: 'Aún no hay apps.',
    appsDown: 'Tus apps no están disponibles ahora: el almacén de Claw no responde.',
    toolFailed: 'La herramienta no ha funcionado',
    askApps: '¿Guardar esta app en tus apps?',
    askAppsBody: 'Las apps que se hacen aquí se guardan en Claw, en este navegador, y aparecen en Tus apps. Funciona aquí igualmente. Se pregunta una sola vez.',
    allow: 'Permitir',
    deny: 'Ahora no',
    mineEmpty: 'Aquí aparecen las apps que construyas aquí o en Claw.',
    mineDown: 'No disponible: el almacén de Claw no responde.',
    mineMore: (n) => `${n} más en Claw`,
    memCount: (n) => (n === 0 ? 'Aún no recuerda nada' : n === 1 ? 'Recuerda 1 cosa' : `Recuerda ${n} cosas`),
    memBtnOn: 'Memoria activada en esta conversación: usa y guarda lo que le pidas recordar. Pulsa para apagarla aquí.',
    memDownBtn: 'La memoria no está disponible ahora; se reintenta sola',
    memBtnOff: 'Memoria apagada en esta conversación: ni lee ni guarda recuerdos. Pulsa para encenderla.',
    forgetLearnt: (n) => (n === 1 ? 'Olvidar también la cosa que aprendí aquí' : `Olvidar también las ${n} cosas que aprendí aquí`),
    forgetFailed: 'No he podido olvidar lo que aprendí aquí, así que el chat sigue aquí. Inténtalo dentro de un momento.',
    listKept: '(La lista se le mostró al usuario. Vuelve a llamar a memory.list si la necesitas.)',
    anythingElse: '¿Algo más?',
    webClose: 'Esto es lo que he encontrado; puedes leerlo en estas fuentes:',
    webPartial: 'Esto es lo que he encontrado hasta ahora; puedes leerlo en estas fuentes:',
    webProgress: (host, n, of) => `Leyendo ${host}… (${n}/${of})`,
    webAsking: (n, of) => `Preguntando a los buscadores… (${n}/${of})`,
    webSlowTool: 'La búsqueda tardó demasiado y se cortó.',
    alreadyAbove: 'Ese resultado ya está arriba: no lo pidas otra vez. Responde ahora al usuario con lo que dicen los resultados, con sus enlaces.',
    answerNow: 'No quedan más búsquedas en este turno. Responde ahora al usuario con lo que dicen los resultados de arriba, con sus enlaces.',
    digest: '(resumen: se leyó entero antes en este turno)',
    centralQuiet: 'Tu Central aún no ha contestado. Puedes esperar o pulsar Parar.',
    stalled: 'El modelo ha dejado de responder. Vuelve a intentarlo: se carga otra vez si hace falta.',
    cutCentral: '(cortado: se perdió la conexión con tu Central; este móvil responde otra vez abajo)',
    cutCentralHere: '(cortado: se perdió la conexión con tu Central)',
    toolDenied: 'No permitido',
    askSearch: (who) => `«${who}» quiere buscar en internet`,
    askRead: (who) => `«${who}» quiere leer una página web`,
    askUse: (who) => `«${who}» quiere usar una herramienta aquí`,
    askNote: (fp) => `Esta conversación tiene respuestas de tu Central (huella ${fp}). Nada se ejecuta aquí sin que lo permitas.`,
    askAlwaysNote: { web: '«Permitir siempre» vale para todas las búsquedas y páginas que pida esta Central. Se quita abriendo cualquier búsqueda, con «Volver a preguntar».',
      apps: '«Permitir siempre» vale para las apps que pida esta Central. Se quita con «Volver a preguntar».',
      media: '«Permitir siempre» vale para las imágenes, el audio y el vídeo que pida esta Central. Se quita con «Volver a preguntar».' },
    askAlways: 'Permitir siempre',
    askOnce: 'Solo esta vez',
    askNo: 'No',
    askWhat: { 'app.create': (a) => `Crear la app «${a.name || 'sin nombre'}»`, 'app.open': (a) => `Abrir la app «${a.name || 'del panel'}»`, 'app.list': () => 'Ver la lista de tus apps',
      'memory.save': (a) => `Guardar en la memoria: ${a.fact || ''}`, 'memory.list': () => 'Ver lo que recuerda de ti', 'memory.forget': (a) => `Olvidar: ${a.query || a.id || ''}`,
      image: (a) => `Hacer una imagen: ${a.prompt || ''}`, audio: (a) => `Hacer un audio: ${a.prompt || a.text || ''}`, video: (a) => `Hacer un vídeo: ${a.prompt || ''}` },
    alwaysOn: 'Permitido siempre a esta Central.',
    alwaysOff: 'Volver a preguntar',
    alwaysGone: 'La próxima vez se volverá a preguntar.',
    linkEntry: 'Tu Central',
    cutTool: 'El modelo se quedó sin margen antes de terminar. Pídelo otra vez, quizá algo más pequeño.',
    appError: (m) => `La app ha dado un error: ${m}`,
    fixIt: 'Pedir que lo arregle',
    fixAsk: (name, m) => `La app «${name}» da este error: ${m}. Arréglalo.`,
    mediaMaking: { image: 'Haciendo una imagen', audio: 'Haciendo el audio', video: 'Haciendo un vídeo' },
    mediaKind: { image: 'Imagen', audio: 'Audio', video: 'Vídeo', doc: 'Documento' },
    mediaStop: 'Parar',
    mediaDownload: 'Descargar',
    mediaGone: 'Ya no está en este navegador.',
    mediaCannot: 'No en este dispositivo',
    mediaDenied: 'No se ha descargado nada, así que no se ha hecho.',
    mediaNeed: (verb, size) => `Para ${verb} hace falta descargar ${size} una vez.`,
    mediaNeedBtn: (verb) => `Descargar y ${verb}`,
    mediaVerb: { 'image.generate': 'hacer la imagen', 'video.animate': 'animarla', 'video.generate': 'hacer el vídeo', 'audio.music': 'hacer la música', 'audio.sfx': 'hacer el sonido', 'audio.speak': 'leerlo en voz alta', 'image.describe': 'mirarla', 'image.markdown': 'leerla', 'image.cutout': 'quitarle el fondo' },
    mediaLooked: 'Vista',
    madeFrom: 'Hecha desde',
    looking: 'Mirando la imagen…',
    reading: 'Leyendo el texto de la imagen…',
    mediaRead: 'Texto leído',
    mediaReadLines: (n, low) => `${n} ${n === 1 ? 'línea leída' : 'líneas leídas'} a resolución completa${low ? '; lectura dudosa' : ''}.`,
    mediaReadNone: 'No tiene texto escrito.',
    mediaReadDoc: (id) => `Guardado como documento (${id}).`,
    unseen: (id, r) => `[${id}] (no se pudo describir la imagen${r ? `: ${r}` : ''}; si te preguntan qué muestra, dilo así y no lo inventes)`,
    onlyAttach: '(El usuario solo ha enviado esta imagen, sin texto. Di en una o dos frases, en su idioma, lo que se ve en ella. No llames a ninguna herramienta.)',
    seenChips: ['Anímala', 'Quítale el fondo', 'Hazla en acuarela', '¿Qué hay en ella?'],
    mediaHere: 'Hecho en este dispositivo. Guardado en este navegador.',
    mediaHereCentral: 'Hecho por tu Central. Guardado en este navegador, en la Galería.',
    mediaGallery: 'Galería',
    mediaInGallery: 'Guardado en la Galería.',
    mgTitle: { image: '¿Descargar el modelo de imágenes?', audio: '¿Descargar el modelo de audio?', video: '¿Descargar el modelo de vídeo?', voice: '¿Descargar el modelo de voz?', vision: '¿Descargar el modelo que mira las imágenes?' },
    mgBody: 'Corre en este dispositivo: lo que pides se hace aquí, no en un servidor. El modelo se descarga una vez y queda en este navegador para todas las apps de Elffuss. Mientras trabaja, el modelo del chat se aparta y vuelve después.',
    mgBtn: (size) => `Descargar ${size} y hacerlo`,
    mgBtnVision: (size) => `Descargar ${size} y mirarla`,
    mgBodyVision: 'Corre en este dispositivo, así que la imagen no sale de él. El modelo se descarga una vez y queda en este navegador para todas las apps de Elffuss; lo que muestra una imagen se guarda con ella.',
    noToolHere: 'No hace falta ninguna herramienta: lo que se ve en la imagen está arriba. Responde con texto, en el idioma del usuario, en una o dos frases.',
    mgNo: 'Ahora no',
    attach: 'Adjuntar',
    attReading: 'Leyendo…',
    attFailed: 'No se ha podido leer este archivo aquí.',
    attUnsupported: 'Este tipo de archivo no se puede adjuntar.',
    attRemove: (n) => `Quitar ${n}`,
    docPages: (n) => (n === 1 ? '1 página' : `${n} páginas`),
    docChars: (n) => `${new Intl.NumberFormat('es-ES').format(n)} caracteres`,
    docCut: (n) => `el modelo lee los primeros ${new Intl.NumberFormat('es-ES').format(n)}`,
    attached: 'Te adjunto esto.',
    recording: (s) => `Grabando · ${s}`,
    recHint: 'Toca el micrófono para enviar, o suéltalo si lo mantienes pulsado',
    recCancel: 'Descartar la nota de voz',
    transcribing: 'Escribiendo tu nota de voz…',
    voiceEmpty: 'No se ha oído nada en la nota de voz.',
    voiceNote: 'Nota de voz',
    micDenied: 'El micrófono no está disponible: este navegador no lo ha permitido.',
    fbRate: 'Valora esta respuesta',
    fbGood: 'Buena respuesta',
    fbBad: 'Mala respuesta',
    fbSentShort: 'Enviado',
    fbReport: 'Informar de esta conversación',
    fbReportTitle: 'Manda esta conversación a Elffuss porque algo ha ido mal. Antes de que salga puedes ver exactamente lo que se envía.',
    fbHeadGood: (s) => `Buena respuesta · se envía en ${s} s`,
    fbHeadBad: (s) => `Mala respuesta · se envía en ${s} s`,
    fbHeadReport: (s) => `Aviso · se envía en ${s} s`,
    fbPreparing: 'Preparando lo que se va a enviar…',
    fbWhat: 'Esta conversación le llega a Elffuss con los nombres, lugares, números y otros datos cambiados por etiquetas como [PERSON_1]. Las imágenes, los archivos y las grabaciones no se envían, y Elffuss no guarda nada que diga quién la mandó. Algún dato puede escaparse: revísalo en «Ver exactamente lo que se envía».',
    fbShow: 'Ver exactamente lo que se envía',
    fbExact: 'Los datos exactos que se envían',
    fbCut: (d, s) => {
      const n = (x) => new Intl.NumberFormat('es-ES').format(x);
      const what = [d ? (d === 1 ? '1 mensaje se queda fuera' : `${n(d)} mensajes se quedan fuera`) : '', s ? (s === 1 ? '1 mensaje largo se acorta' : `${n(s)} mensajes largos se acortan`) : ''];
      return `Esta conversación es demasiado larga para enviarla entera: ${what.filter(Boolean).join(' y ')}. Las marcas [cut] y «left out» muestran dónde.`;
    },
    fbPaused: 'En pausa. No se envía nada hasta que elijas.',
    fbSendNow: 'Enviar ahora',
    fbCancel: 'Cancelar',
    fbSending: 'Enviando…',
    fbSent: 'Enviado. Gracias.',
    fbNotSent: 'No se ha enviado.',
    fbOffline: 'No hay conexión, así que no se ha enviado nada.',
    fbFailed: 'No se ha podido enviar, así que no se ha guardado nada. Inténtalo más tarde.',
    fbBusy: 'Demasiados envíos seguidos. Inténtalo dentro de unos minutos.',
    fbDaily: 'Hoy ya has mandado mucho. Inténtalo mañana.',
    fbUnsure: 'Se ha cortado la conexión, así que puede que no haya llegado. No se vuelve a enviar, para que nunca llegue dos veces.',
    fbMaybeSent: 'Puede que haya llegado',
    fbPrepFailed: 'No se ha podido preparar esta conversación, así que no se ha enviado nada.',
    fbTryAgain: 'Volver a intentarlo',
    fbClose: 'Cerrar',
    fbAnnounce: (s) => `Se envía dentro de ${s} segundos. Pulsa Cancelar o Escape para pararlo.`,
  },
};
// The public copy (mirror.js) keeps memory and apps in this browser and has no web search: its own words.
if (mirror) for (const l of ['en', 'es']) Object.assign(T[l], MIRROR_WORDS[l]);
// «Tu versión» (theme.js) may relabel a few of these words: only the keys of theme.js THEMEABLE, plain text, and every
// one of them ends in textContent or an attribute (never in innerHTML, a message or the model's prompt).
const t = (k, ...a) => { const own = themeText(lang, k); if (own !== undefined) return own; const v = T[lang][k] ?? T.en[k]; return typeof v === 'function' ? v(...a) : v; };

const gb = (n) => new Intl.NumberFormat(locale(), { maximumFractionDigits: 2, minimumFractionDigits: 2 }).format(n / 1e9) + ' GB';
const mb = (n) => (n >= 1e9 ? gb(n) : new Intl.NumberFormat(locale(), { maximumFractionDigits: 0 }).format(n / 1e6) + ' MB');
const num = (n) => new Intl.NumberFormat(locale()).format(n);

// Things painted with words that must follow a language switch.
const repaints = new Set();
const live = (fn) => { fn(); repaints.add(fn); return fn; };

// Like, dislike and report (feedback.js): the conversation, anonymized here, shown first, with a countdown to cancel.
// Off on the public copy and on forks (mirror.js): no server takes it there, and there nothing leaves at all.
const FEEDBACK = !mirror;
// The build a feedback comes from: the publish stamps chat.js?v=<commit> (ops/stamp-entry.py); «dev» without it.
const BUILD = (() => { try { return new URL(import.meta.url).searchParams.get('v') || 'dev'; } catch { return 'dev'; } })();
feedback.init({ t, live, unlive: (fn) => repaints.delete(fn), liveRegion: $('fb-live'), turnRunning: () => !!turn, settled: () => repaintFbRows() });
// Every visitor's page fetches the anonymizer soon after it opens, so that fetch says nothing about who sends feedback.
if (FEEDBACK) feedback.preload();

// ---------- State ----------
const ui = {
  main: $('main'), thread: $('thread'), scroller: $('scroller'), input: $('composer-input'), form: $('composer'),
  send: $('send'), stop: $('stop'), fine: $('fine'), model: $('model'), modelName: $('model-name'), modelState: $('model-state'),
  list: $('chat-list'), empty: $('chats-empty'), side: $('side'), scrim: $('scrim'), sheet: $('apps-sheet'),
};
fitToKeyboard($('app')); // the writing bar stays on the keyboard and comes back down after it (iPhone, 2026-11-30)
// The empty chat's starters and today's tip, only for what this page can do (welcome.js). A copy has no web search, no
// voice notes, no pictures looked at and no Tools. The Central's own computer loads no model in the tab (FR-086): a
// voice note is not heard there and a picture is not looked at.
initWelcome({
  can: { web: !mirror, mic: !mirror && !seat.local && canRecord(), media: !mirror && !seat.local },
  fill: (text) => {
    ui.input.value = text;
    ui.input.dispatchEvent(new Event('input', { bubbles: true })); // the box's own resize and send state
    ui.input.focus();
    ui.input.setSelectionRange(text.length, text.length);
  },
});
const device = { ok: null, id: null, why: '', cpu: false };
const narrow = () => matchMedia('(max-width: 899px)').matches;
let modelState = 'checking';        // checking | missing | cached | loading | ready
let engine = null;
// ---------- Elffuss Link: «en tu Central» / «en este móvil» ----------
// On by default on elffuss.com (the owner, 2026-11-27: the installed app on a phone should offer pairing the first time;
// an app installed before ?link=1 existed never saw the opt-in, and on an iPhone a Home Screen app keeps its own
// storage, apart from Safari's). ?link=0 turns it off in this browser (a flag in this origin) and ?link=1 back on;
// both leave the address clean. Never on the public copy or a fork (mirror.js): Link's mailbox opens only to
// elffuss.com (and the Central and link.elffuss.com), and to the test copy pre.elffuss.com, where Link stays on. The frame is loaded only once this browser has paired (a flag in this origin,
// no secret) or when the user opens «Tu Central»: an unpaired visit fetches no Link module but the taint rules.
const LINK_ON = 'elffuss-link-on';          // the old opt-in flag: removed when seen
const LINK_OFF = 'elffuss-link-off';
const LINK_FLAG = 'elffuss-link-paired';
const LINK_OFFER_OFF = 'elffuss-link-offer-off';
const linkOn = (() => {
  if (mirror && !preview) return false;
  const q = new URLSearchParams(location.search).get('link');
  let off = false;
  // The Central's own computer always has Link: it is how it knows who is here (FR-080); ?link=0 is ignored there.
  if (seat.local) {
    if (q === '0' || q === '1') {
      const u = new URL(location.href);
      u.searchParams.delete('link');
      try { history.replaceState(history.state, '', u.pathname + u.search + u.hash); } catch { /* the address stays */ }
    }
    return true;
  }
  try {
    if (q === '0') localStorage.setItem(LINK_OFF, '1');
    else if (q === '1') localStorage.removeItem(LINK_OFF);
    localStorage.removeItem(LINK_ON);
    off = localStorage.getItem(LINK_OFF) === '1';
  } catch { /* storage blocked: on, unless this address says ?link=0 */ }
  if (q === '0' || q === '1') {
    const u = new URL(location.href);
    u.searchParams.delete('link');
    try { history.replaceState(history.state, '', u.pathname + u.search + u.hash); } catch { /* the address stays */ }
  }
  return q !== '0' && !off;
})();
let link = null, remote = null, router = null, linkLoading = null;
const isInstalled = () => !matchMedia('(display-mode: browser)').matches || navigator.standalone === true;
function ensureLink() {
  if (!linkOn) return Promise.reject(new Error('Link is off'));
  if (linkLoading) return linkLoading;
  linkLoading = Promise.all([import('./link/link-client.js'), import('./link/provider-remote.js'), import('./link/where.js'), import('./link/people/transport-central.js')]).then(([lc, pr, wh, tc]) => {
    // `who`: this chat keeps each person apart, so the frame may link the Central's own computer by itself (seat.js)
    link = lc.createLink({ installed: isInstalled, lang: document.documentElement.lang === 'es' ? 'es' : 'en', mount: document.getElementById('link-sheet-body') || document.body, frame: '/link/frame.html', who: true, kidsApp: kidsApp && seat.local, contact: people?.contact ?? null });
    const central = people ? tc.createCentral(link.people) : null;
    remote = pr.createRemoteProvider(link);
    router = wh.createRouter(link);
    link.on((e) => {
      if (e.type === 'status') {
        try { if (e.hub) localStorage.setItem(LINK_FLAG, '1'); else localStorage.removeItem(LINK_FLAG); } catch { /* storage blocked */ }
        // The messages of «Personas» may wait at this Central, and go to the ones connected with it (people/core.js).
        people?.core.useCentral(e.hub ? central : null);
        // The frame has just linked this browser to the Central open in it: from now on it asks who is here.
        if (e.hub?.local && !seat.local) becameLocal();
      }
      if (e.type === 'who' || (seat.local && e.type === 'status')) localEvent(e);
      if (e.type === 'view-closed') document.getElementById('link-sheet')?.classList.remove('open', 'who');
      // Elffuss Kids (kids/kids.js): the rules the frame verified, the parents' exit, a profile offer to answer.
      if (['kids', 'kids-exit', 'attention', 'status', 'pings'].includes(e.type)) kidsLinkEvent(e);
      paintWhere();
      paintLinkOffer();
      if (e.type === 'status') appview.centralChanged();
    });
    return link;
  });
  linkLoading.catch(() => { linkLoading = null; });   // a failed load (offline) may be tried again from «Tu Central»
  return linkLoading;
}
function whereNow() {
  if (!link?.status.hub?.use_hub) return null;
  return router.pick(chat) === 'central' ? 'central' : 'local';
}
function paintWhere() {
  const w = document.getElementById('where');
  if (!w) return;
  const where = whereNow();
  w.hidden = !where;
  const line = document.getElementById('where-line');
  if (line) line.hidden = !where;
  if (!where) return;
  w.dataset.where = where;
  w.textContent = router.label(where);
  w.title = where === 'central' ? `${link.status.hub.name} · ${link.status.hub.words}` : '';
}
function openLinkSheet(why) {
  const sheet = document.getElementById('link-sheet');
  const note = document.getElementById('link-sheet-note');
  if (note) {
    note.hidden = !why;
    for (const p of note.querySelectorAll('[data-note]')) p.hidden = p.dataset.note !== why;
  }
  sheet?.classList.add('open');
  ensureLink().then((l) => { if (sheet?.classList.contains('open')) l.show(); })
    .catch((e) => { sheet?.classList.remove('open'); console.warn('[chat] Link did not load:', e); });
}
function closeLinkSheet() {
  document.getElementById('link-sheet')?.classList.remove('open');
  link?.hide();
}
// The first time the installed app opens on a phone or tablet and this device is not paired, the welcome offers to
// pair it with the computer (the owner, 2026-11-27). «Ahora no» puts it away for good on this device; pairing does too.
// Not in a browser tab (pairing needs the installed app, the frame says so) nor on a computer (it can be the Central
// itself: «Tu Central» asks), nor where storage is blocked (a «not now» that cannot be kept would come back every time).
function paintLinkOffer() {
  const card = $('link-offer');
  if (!card) return;
  let show = false;
  if (linkOn && isInstalled() && matchMedia('(hover: none) and (pointer: coarse)').matches && !link?.status.hub) {
    try { show = localStorage.getItem(LINK_FLAG) !== '1' && localStorage.getItem(LINK_OFFER_OFF) !== '1'; } catch { /* storage blocked */ }
  }
  card.hidden = !show;
}
if (linkOn) {
  // «Tu Central»: in the top bar on a computer (after «Voz» and «Memoria»), and on a phone first in the Apps sheet (built
  // with the sheet, below), where a phone's top bar has no room left.
  for (const id of ['central-btn', 'link-sheet']) { const n = document.getElementById(id); if (n) n.hidden = false; }
  document.getElementById('link-sheet-close')?.addEventListener('click', closeLinkSheet);
  $('central-btn')?.addEventListener('click', () => openLinkSheet());
  $('link-offer-go')?.addEventListener('click', () => openLinkSheet());
  $('link-offer-later')?.addEventListener('click', () => {
    try { localStorage.setItem(LINK_OFFER_OFF, '1'); } catch { /* storage blocked: the card is not shown then */ }
    paintLinkOffer();
  });
  paintLinkOffer();
  let paired = false;
  try { paired = localStorage.getItem(LINK_FLAG) === '1'; } catch { /* storage blocked: Link starts when opened */ }
  if (paired) ensureLink().catch((e) => console.warn('[chat] Link did not load:', e));
  // an invitation to a Central, opened here from its link (/link/i.html leaves it for the frame): «Tu Central» goes on
  try { if (sessionStorage.getItem('elffuss-link-invite')) openLinkSheet(); } catch { /* storage blocked: it is pasted there */ }
}

// ---------- The Central's own computer: «¿Quién eres?» (Link spec local-profiles; seat.js) ----------
// When the Central runs in this same browser, the Link frame links this computer to it by itself (the frame's local
// page, on the Central's origin, hears it there). From then on this chat shows nothing of anyone until the Central
// says who is here (who.in), keeps each person's things apart, and covers itself at once whenever that ends: a person
// leaves, the Central closes, another tab takes the seat (FR-080, FR-087). A change of person reloads the page.
const SEATED_HERE = 'elffuss.local.seated';   // this tab had someone seated: a closed Central says «se ha cerrado»
const IDLE_MS = { child: 30 * 60_000 };       // the Central's ends (FR-025): 10 minutes, a child's 30
let localQuiet = null;
let hiddenAt = 0;

/** The frame has just linked this browser to the Central open in it: «¿Quién eres?» once nothing would be lost. */
function becameLocal() {
  try { seat.markLocal(); } catch { return; }
  const go = () => {
    if (turn || recording || ui.input.value.trim() || pending.length || document.querySelector('dialog[open]')) return;
    clearInterval(localQuiet);
    location.reload();
  };
  localQuiet ||= setInterval(go, 2000);
  go();
}
function localScreen(state) {
  const el = $('local-screen');
  if (!el) return;
  el.hidden = !state;
  for (const n of el.querySelectorAll('[data-local]')) n.hidden = n.dataset.local !== state;
}
/** «¿Quién eres?»: the frame shows the Central's local page full screen, with no way around it. */
function whoSheet(open) {
  const sheet = $('link-sheet');
  if (!sheet) return;
  if (open) sheet.hidden = false;
  sheet.classList.toggle('who', open);
  sheet.classList.toggle('open', open);
}
/** At once: nothing of the person on screen and nothing to type into (then, mostly, a reload into the gate). */
function localCover(state = 'wait') {
  document.documentElement.classList.add('local-gate');
  const app = $('app');
  if (app) app.inert = true;
  for (const d of document.querySelectorAll('dialog[open]')) { try { d.close(); } catch { /* — */ } }
  $('who-pop')?.setAttribute('hidden', '');
  whoSheet(false);
  localScreen(state);
}
function localReload(state) {
  localCover(state);
  // A tab in the background waits to be in front: reloaded hidden, its frame would take the Central's session back
  // from the tab in use, which would reload and take it back again.
  if (!document.hidden) return location.reload();
  document.addEventListener('visibilitychange', () => { if (!document.hidden) location.reload(); });
}
const seatedHere = () => { try { return sessionStorage.getItem(SEATED_HERE) === '1'; } catch { return false; } };
function localEvent(e) {
  if (e.type === 'status') {
    // The frame lost its record (removed at the Central, its storage cleared): never the plain chat (FR-080). With the
    // Central open here, the frame links again by itself; without it, it says 'closed'.
    if (!seat.current() && e.status !== 'loading' && !e.hub) localScreen('wait');
    return;
  }
  const mine = seat.current();
  switch (e.state) {
    case 'ask':
      if (mine) return localReload();
      localScreen(null);
      whoSheet(true);
      return;
    case 'in':
      // A seat resumed after a reload says who.in again: the same person goes on; anyone else, a fresh page.
      if (mine) return mine.pid === e.profile.id ? undefined : localReload();
      return seated(e.profile, e.people);
    case 'out':
      return localReload();
    case 'closed':
      if (mine) return localReload('gone');
      whoSheet(false);
      localScreen(seatedHere() ? 'gone' : 'closed');
  }
}
function seated(profile, people = []) {
  const s = seat.sit(profile);
  try { sessionStorage.setItem(SEATED_HERE, '1'); } catch { /* — */ }
  whoSheet(false);
  paintWho(s);
  if (s.kind === 'child') {
    // A child's seat: the frame brings the rules and kids mode covers the chat (kidsMount lifts the gate then); the
    // adult chat never shows, not even for a moment.
    localScreen('wait');
  } else {
    localScreen(null);
    document.documentElement.classList.remove('local-gate');
  }
  boot().catch(showBootError);
  // What this browser kept before it was the Central's computer: the owner says whose (FR-082); a move cut short goes
  // on at any seat. Something moved: a fresh page shows it where it went.
  import('./earlier.js')
    .then((m) => m.settle({ owner: s.owner ? s.pid : null, people, lang }))
    .then((moved) => { if (moved) location.reload(); })
    .catch((e) => console.warn('[chat] earlier things', e));
}
// Claw, Code, Translator and Copilot keep their things in this browser, unparted: there they are the owner's. In any
// other seat the chat offers none of them (FR-084), and the first time each person enters, it says whose they are.
const OWNERS_APPS = ['claw.elffuss.com', 'code.elffuss.com', 'translator.elffuss.com', 'copilot.elffuss.com'];
// Image, Video and Audio, and the catalog of tools, run their own models in this tab and keep what they make at their
// own address, unparted (Image keeps the last pictures and their prompts). On the Central's own computer the Central
// makes the pictures and videos, through the chat (FR-086): none of them is offered there, in any seat.
const MODEL_TOOLS = ['image.elffuss.com', 'video.elffuss.com', 'audio.elffuss.com', 'tools.elffuss.com'];
/** Whether the chat offers this app here, in its list and inside the page (appview.js). */
const offeredHere = (host) => !seat.local || (!MODEL_TOOLS.includes(host) && (seat.current()?.owner === true || !OWNERS_APPS.includes(host)));
const NOTICED = 'elffuss.local.noticed';      // someone's: each person sees the notice once
// The welcome's promise says where the answers come from: here, the Central, never «it runs on your device».
const LOCAL_WELCOME = {
  en: 'Your Central thinks the answer, on this same computer. Your conversations are kept here, apart from everyone else\'s.',
  es: 'Lo piensa tu Central, en este mismo ordenador. Tus conversaciones se guardan aquí, aparte de las de los demás.',
};
function seatApps(s) {
  for (const p of document.querySelectorAll('#welcome .welcome-private [data-l]')) p.textContent = LOCAL_WELCOME[p.dataset.l] || p.textContent;
  for (const a of document.querySelectorAll('a[href]')) {
    let host = '';
    try { host = new URL(a.href).host; } catch { continue; }
    if (!offeredHere(host)) (a.closest('li') || a).hidden = true;
  }
  // each group counts what it shows, and an empty one goes
  for (const g of document.querySelectorAll('#apps-nav .side-group')) {
    const n = [...g.querySelectorAll('li')].filter((li) => !li.hidden).length;
    const count = g.querySelector('.side-count');
    if (count) count.textContent = String(n);
    g.hidden = n === 0;
  }
  if (s.kind === 'child') return;
  let seen = false;
  try { seen = localStorage.getItem(NOTICED) === '1'; localStorage.setItem(NOTICED, '1'); } catch { /* — */ }
  if (!ui.fine) return;
  // the line under the box says where the answers come from here; the first time, whose Claw and Code are
  ui.fine.hidden = false;
  ui.fine.textContent = t(seen ? 'localFine' : s.owner ? 'localOwnerApps' : 'localOtherApps');
}
function paintWho(s) {
  seatApps(s);
  const wrap = $('who-wrap');
  if (!wrap || s.kind === 'child') return;
  const initial = (s.name.trim()[0] || '·').toUpperCase();
  for (const id of ['who-av', 'who-pop-av']) { const n = $(id); if (n) { n.textContent = initial; n.dataset.kind = s.kind; } }
  $('who-name').textContent = s.name;
  $('who-pop-name').textContent = s.name;
  wrap.hidden = false;
  const btn = $('who-btn'), pop = $('who-pop');
  const close = () => { pop.hidden = true; btn.setAttribute('aria-expanded', 'false'); };
  btn.addEventListener('click', () => {
    const open = pop.hidden;
    pop.hidden = !open;
    btn.setAttribute('aria-expanded', String(open));
    if (open) $('who-switch')?.focus();
  });
  addEventListener('pointerdown', (e) => { if (!pop.hidden && !wrap.contains(e.target)) close(); });
  addEventListener('keydown', (e) => { if (e.key === 'Escape' && !pop.hidden) { close(); btn.focus(); } });
  $('who-switch')?.addEventListener('click', () => { close(); localCover('wait'); link?.whoSwitch(); });
}
/** The local device's boot: the frame first, nothing personal until who.in (FR-080). */
function localGate() {
  localScreen('wait');
  ensureLink().catch(() => localScreen('closed'));
  // Back and forward keep no page here: a person's screen never comes back from the cache (FR-087).
  addEventListener('pageshow', (e) => { if (e.persisted) location.reload(); });
  // A hidden tab covers itself; back in front after the Central's idle end, it starts again at the gate.
  document.addEventListener('visibilitychange', () => {
    const s = seat.current();
    if (!s) return;
    if (document.hidden) {
      hiddenAt = Date.now();
      document.documentElement.classList.add('local-gate');
      return;
    }
    if (Date.now() - hiddenAt > (IDLE_MS[s.kind] ?? 10 * 60_000)) return localReload();
    if (!(s.kind === 'child' && !kids)) document.documentElement.classList.remove('local-gate');
  });
  // Someone is using it: the seat stays (who.here, at most once a minute: link-client.js).
  for (const ev of ['pointerdown', 'keydown']) addEventListener(ev, () => { if (seat.current()) link?.whoHere(); }, { capture: true, passive: true });
}
/** A computer that is not yet a local device: the frame looks once for a Central open in this same browser (FR-003). */
function lookForCentralHere() {
  if (!linkOn || seat.local || mirror || link || location.origin !== 'https://elffuss.com') return;
  if (matchMedia('(pointer: coarse)').matches || /iPhone|iPad|Android|Mobi/i.test(navigator.userAgent)) return;
  const go = () => { if (!link) ensureLink().catch(() => {}); };
  if ('requestIdleCallback' in window) requestIdleCallback(go, { timeout: 8000 }); else setTimeout(go, 4000);
}

let loading = null;                  // the load promise, shared by every turn
let progressSink = null;             // where the load progress is painted right now
let chat = null;                     // the open chat
let markDetected, markChecked;
const detected = new Promise((r) => { markDetected = r; });   // the device has been looked at
const checked = new Promise((r) => { markChecked = r; });     // and the store asked whether the model is there
let turn = null;                     // { ctl, chatId } while a turn is running
let voice = null;                    // the voice mode (voice.js), once the device can run the chat
let voiceGateOk = false;             // the voice mode's first-use question already said yes to the chat model's download
const CURRENT = 'elffuss-home.chat';

// On the public copy the Q8_0 is read from Hugging Face instead of m1.elffuss.com: the copy has to work where
// elffuss.com is blocked. It is the same file, byte for byte (sha256 8f6b2418…20b6, LiquidAI/LFM3-1.7B-GGUF), at
// the revision the Q4_0 is already pinned to; `bytes` is checked against it. The shared store (models.elffuss.com)
// is skipped for the whole visit: model-store.js reads this flag before it would embed the store.
const HF_LFM3 = 'https://huggingface.co/LiquidAI/LFM3-1.7B-GGUF';
const HF_REV = 'bad5729bba61d076fff20d2548e62526665af215';
if (mirror) {
  const q8 = MODELS['lfm3-1.7b'];
  if (q8 && q8.bytes === 1846238496) {
    q8.url = `${HF_LFM3}/resolve/${HF_REV}/LFM3-1.7B-Q8_0.gguf`;
    q8.licencia = `${HF_LFM3}/blob/${HF_REV}/LICENSE`;
  } else if (q8 && !/^https:\/\/huggingface\.co\//.test(String(q8.url))) {
    // The registry's Q8_0 is no longer the file above: offer the Q4_0 (already on Hugging Face) rather than a host
    // the copy cannot count on.
    delete MODELS['lfm3-1.7b'];
  }
  try { sessionStorage.setItem('elffuss.broker.down', '1'); } catch { /* the store then fails on its own */ }
}
// An answer without reasoning may run to 3,000 tokens, not the registry's 512: a small app is one whole HTML document,
// and at 512 it came out cut in the middle of its form (measured on a phone, with a health-record app).
for (const id of ['lfm3-1.7b', 'lfm3-1.7b-q4']) if (MODELS[id]) MODELS[id].tope = Math.max(MODELS[id].tope || 0, 3000);

// The system prompt of this chat is fixed, so the engine may keep its snapshot on disk: the next visit starts from
// there instead of reading the whole system prompt again before the first letter (engine provider.js, «prefijo de
// sistema en disco»). Claw and Code leave it off: their system block changes at every step.
globalThis.__ELFFUSS_PREFIJO_DISCO = true;
// And on the first visit, the snapshot computed once by us (UtopiaIA/elffuss-prefixes, named by its key): the first
// letter no longer waits for the system prompt to be read. On the CPU that was 6.2 s → 0.56 s on a computer, and minutes
// on a tablet. The engine checks it token by token and only takes a file that matches what it would compute.
globalThis.__ELFFUSS_PREFIJO_REMOTO = 'https://huggingface.co/UtopiaIA/elffuss-prefixes/resolve/main/';
const model = () => (device.id ? MODELS[device.id] : null);
const modelUrl = () => { const m = model(); return m && !Array.isArray(m.url) ? m.url : null; };

// Every wait of the start has a limit. A frame or a browser call that never answers (an iPhone's Safari left a tab with
// no model chip and no voice control) must not stop the page: on a timeout the start goes on with a fallback and says
// so in the console. `job` is a promise or a function that returns one (a throw counts as a failure).
function within(job, ms, fallback, what) {
  return new Promise((resolve) => {
    let over = false;
    const fall = (why) => { if (over) return; over = true; clearTimeout(timer); console.warn(`[chat] ${what}: ${why}; going on without it`); resolve(typeof fallback === 'function' ? fallback() : fallback); };
    const timer = setTimeout(() => fall(`no answer in ${ms} ms`), ms);
    let p;
    try { p = Promise.resolve(typeof job === 'function' ? job() : job); } catch (e) { fall(e?.message || String(e)); return; }
    p.then((v) => { if (over) return; over = true; clearTimeout(timer); resolve(v); }, (e) => fall(e?.message || String(e)));
  });
}
const BOOT_MS = { chat: 5000, adapter: 8000, device: 10000, sw: 4000, isolate: 8000, shared: 6000, opfs: 3000, cached: 10000 };

// ---------- Device ----------
// Without a usable WebGPU the engine runs the QAD-Q4_0 on the processor (WebAssembly SIMD, in a Worker): slower than
// the graphics card, but it answers instead of showing «this browser cannot». The probe is the smallest module that
// uses a SIMD instruction; a browser without SIMD fails it and keeps the old screen.
const SIMD_PROBE = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]);
const cpuCan = () => { try { return typeof Worker === 'function' && WebAssembly.validate(SIMD_PROBE); } catch { return false; } };
// `?cpu` in the address forces the processor even where WebGPU works: to try, on any device, what a browser without
// it gets.
// On a phone or a tablet it takes `?cpu=force`: a stale `?cpu` (from a shared link, a bookmark, an app added to the
// home screen from that address) kept an iPhone whose graphics card works on the processor, several times slower.
// There a plain `?cpu` is ignored and taken out of the address, so a reload or the home-screen app does not bring it
// back.
const CPU_ASKED = /[?&]cpu(=|&|$)/.test(location.search);
const TOUCH_DEVICE = matchMedia('(pointer: coarse)').matches || navigator.maxTouchPoints > 1 || navigator.userAgentData?.mobile === true || /Mobi|iPhone|iPad|Android/i.test(navigator.userAgent);
const FORCE_CPU = CPU_ASKED && (!TOUCH_DEVICE || /[?&]cpu=force(&|$)/.test(location.search));
if (CPU_ASKED && !FORCE_CPU) {
  try { const u = new URL(location.href); u.searchParams.delete('cpu'); history.replaceState(history.state, '', u); } catch { /* — */ }
  console.info('[chat] ?cpu ignored on a touch device (use ?cpu=force to try the processor here)');
}
async function pickDevice() {
  if (FORCE_CPU && cpuCan() && MODELS['lfm3-1.7b-q4']) return { ok: true, id: 'lfm3-1.7b-q4', cpu: true, why: '' };
  const r = await pickGpu();
  if (r.ok || !cpuCan() || !MODELS['lfm3-1.7b-q4']) return r;
  return { ok: true, id: 'lfm3-1.7b-q4', cpu: true, why: r.why };
}
async function pickGpu() {
  if (!navigator.gpu) return { ok: false, why: 'whyNoWebgpu' };
  let a = null;
  a = await within(() => navigator.gpu.requestAdapter(), BOOT_MS.adapter, null, 'the graphics card (requestAdapter)');
  if (!a) return { ok: false, why: 'whyNoAdapter' };
  if (a.info?.isFallbackAdapter || a.isFallbackAdapter) return { ok: false, why: 'whyFallback' };
  if (!a.features?.has('shader-f16')) return { ok: false, why: 'whyNoF16' };
  // The same rule as Claw and Code: the Q8_0 on a computer whose adapter allows a 1 GiB buffer, the QAD-Q4_0 on a
  // phone (or a narrow or touch window, as the apps decide it), where the Q8_0 does not fit in the tab.
  const phone = matchMedia('(max-width: 820px)').matches || matchMedia('(pointer: coarse)').matches;
  if (!phone && (a.limits?.maxBufferSize || 0) >= 2 ** 30 && MODELS['lfm3-1.7b']) return { ok: true, id: 'lfm3-1.7b' };
  if (MODELS['lfm3-1.7b-q4']) return { ok: true, id: 'lfm3-1.7b-q4' };
  return { ok: false, why: 'whyNoAdapter' };
}

// On the processor the engine uses several cores only on an isolated page (COOP/COEP): on a tablet without WebGPU,
// two cores read and wrote ×1.6 faster. The site cannot send those headers for one kind of device, so a small service
// worker (../coi-sw.js) adds them to this page, and only on devices that run on the CPU. Isolated, the page cannot
// embed the shared model store or the shared memory, which live on other sites: the model is kept in this site's own
// store (one more download, once) and the memory stays off. Returns true when the page is about to reload isolated.
const COI_TRIED = 'elffuss.coi.tried';
// On by default on computers only: there the CPU path with 8 threads read a ~1,200-token prompt ×6 faster and wrote
// ×3.5 faster than with one, the same text. Off on phones and tablets (an iPad says it is a Mac, so a touch screen
// counts as a tablet) and on devices that report under 8 GB: on the first tablet try the tab started over while
// loading the model. ?coi=1 turns it on anywhere, for testing.
const TABLET = matchMedia('(max-width: 820px)').matches || matchMedia('(pointer: coarse)').matches ||
  navigator.maxTouchPoints > 1 || navigator.userAgentData?.mobile === true || /Mobi/i.test(navigator.userAgent);
const ISOLATE_CPU = /[?&]coi=1(&|$)/.test(location.search) ||
  (!TABLET && !((navigator.deviceMemory || 8) < 8));
async function isolateForCpu() {
  const sw = navigator.serviceWorker;
  if (!sw) return false;
  if (!ISOLATE_CPU && device.cpu) return false;
  if (!device.cpu) {
    // A device that now has a usable WebGPU leaves the isolation behind (it takes effect on the next load).
    try { for (const r of await within(() => sw.getRegistrations(), BOOT_MS.sw, [], 'the service workers')) if (/\/coi-sw\.js$/.test(r.active?.scriptURL || '')) r.unregister(); } catch { /* — */ }
    return false;
  }
  if (self.crossOriginIsolated) return false;
  try { if (sessionStorage.getItem(COI_TRIED)) return false; sessionStorage.setItem(COI_TRIED, '1'); } catch { return false; }
  try {
    await sw.register(new URL('../coi-sw.js', import.meta.url), { scope: new URL('../', import.meta.url).pathname });
    if (!(await within(sw.ready.then(() => true), BOOT_MS.sw, false, 'the isolating service worker'))) return false;
    location.reload();
    return true;
  } catch (e) {
    console.warn('[chat] could not isolate the page for the CPU:', e?.message || e);
    return false;
  }
}
// The shared store is on another site, which an isolated page cannot embed: this site's own store, without waiting.
if (self.crossOriginIsolated) try { sessionStorage.setItem('elffuss.broker.down', '1'); } catch { /* — */ }

// Is the model already stored? The shared store of the Elffuss sites first, then this site's own copy. Neither
// question downloads any weights.
const keyFor = (url) => String(url).replace(/[?#].*$/, '').replace(/[^\w.\-]+/g, '_').slice(-180);
async function isCached() {
  const m = model(); const url = modelUrl();
  if (!m || !url || !cachea(m)) return false;
  if (!mirror && !self.crossOriginIsolated) try {
    const { isSharedCached } = await import('./js/runtime/model-broker.js');
    if (await within(() => isSharedCached(url), BOOT_MS.shared, false, 'the shared model store')) return true;
  } catch { /* the shared store is not reachable */ }
  return within(async () => {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('elffuss-models');
    await dir.getFileHandle(keyFor(url) + '.done');
    return true;
  }, BOOT_MS.opfs, false, 'this site\'s model store');
}

let wasCached = false;               // what the store said before this load started
function setModelState(s) {
  if (s === 'cached') wasCached = true;
  if (s === 'missing') wasCached = false;
  modelState = s;
  ui.model.dataset.state = s;
  paintModel();
}
function paintModel() {
  const m = model();
  if (!m) return;
  ui.model.hidden = false;
  ui.modelName.textContent = m.label + (device.cpu ? ' · CPU' : '');
  const size = gb(m.bytes);
  ui.modelState.textContent = modelState === 'ready' ? t('stReady')
    : modelState === 'loading' ? t('stLoading')
    : modelState === 'cached' ? t('stCached')
    : modelState === 'missing' ? t('stMissing', size) : '';
  // The line under the box only speaks when there is something to know before sending: a download still to come.
  // Once the model is here it said the same thing on every message, and read as a warning nobody could act on.
  // On the processor it also says why the answers come slower, until the model is loaded.
  const fine = [
    modelState === 'missing' || (modelState === 'loading' && !wasCached) ? t('fineMissing', m.label, size) : null,
    device.cpu && modelState !== 'ready' ? t('fineCpu') : null,
  ].filter(Boolean).join(' ') || null;
  ui.fine.hidden = !fine;
  if (fine) {
    ui.fine.textContent = fine;
    if (!store.persistent) ui.fine.textContent += ' ' + t('noPersist');
  }
}
repaints.add(paintModel);

function showNoGpu(why) {
  document.body.classList.add('no-gpu');
  ui.main.classList.add('no-gpu');
  $('nogpu').hidden = false;
  live(() => { $('nogpu-why').textContent = t(why); });
  $('nogpu-apps').append(appListClone());
  for (const el of document.querySelectorAll('[data-new-chat], .chats')) el.hidden = true;
}

// ---------- Chats ----------
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const titleOf = (text) => { const s = text.replace(/\s+/g, ' ').trim(); return s.length > 60 ? s.slice(0, 57) + '…' : s; };

async function paintList() {
  const all = await store.list();
  ui.list.textContent = '';
  ui.empty.hidden = all.length > 0;
  autoGroups(all.length);
  for (const c of all) {
    const li = document.createElement('li');
    li.className = 'chat-item';
    if (chat && c.id === chat.id) li.setAttribute('aria-current', 'true');
    const open = document.createElement('button');
    open.type = 'button'; open.className = 'chat-open'; open.textContent = c.title || t('newChat');
    open.addEventListener('click', () => { openChat(c.id); closeSide(); });
    const del = document.createElement('button');
    del.type = 'button'; del.className = 'chat-del';
    del.setAttribute('aria-label', t('delLabel', c.title || t('newChat')));
    del.innerHTML = '<svg class="ic" aria-hidden="true"><use href="#i-trash"/></svg>';
    del.addEventListener('click', () => confirmDelete(li, c));
    li.append(open, del);
    ui.list.append(li);
  }
}
repaints.add(paintList);

// Deleting a chat that taught the memory something offers to forget that too: unchecked, with the facts listed, so
// nothing leaves the memory unless the user ticks it.
function confirmDelete(li, c) {
  // The chat on screen is about to go: its feedback box goes now, unsent, not after the answer (a countdown could end
  // meanwhile and send the chat being deleted).
  if (chat && chat.id === c.id) feedback.cancelAll();
  li.textContent = '';
  const box = document.createElement('div');
  box.className = 'chat-confirm';
  const q = document.createElement('span'); q.textContent = t('delAsk');
  const yes = document.createElement('button'); yes.type = 'button'; yes.className = 'mini-btn danger'; yes.textContent = t('delYes');
  const no = document.createElement('button'); no.type = 'button'; no.className = 'mini-btn'; no.textContent = t('delNo');
  let forget = null;
  let failNote = null;
  yes.addEventListener('click', async () => {
    if (chat && chat.id === c.id) feedback.cancelAll();
    if (turn && turn.chatId === c.id) await stopTurn();
    if (forget?.checked && c.memConv) {
      // The chat goes only if what it taught went too: once deleted, its conversation id is lost and «forget what
      // this chat taught» could never be done again. A store that is down, a rate limit or a missing grant keep it.
      const r = await memory.forgetLearntIn(c.memConv).catch(() => null);
      if (!r || r.ok === false) {
        if (!failNote) { failNote = el('span', 'forget-failed'); failNote.setAttribute('role', 'alert'); box.append(failNote); }
        failNote.textContent = t('forgetFailed');
        return;
      }
    }
    await store.remove(c.id);
    removeChatMedia(c.id).then(paintLibCounts, () => {});
    if (chat && chat.id === c.id) startNew();
    paintList();
    paintReport();
  });
  no.addEventListener('click', () => paintList());
  box.append(q, yes, no);
  li.append(box);
  no.focus();
  // The chat as stored now: the list may have been painted before its first turn gave it a memory conversation id.
  if (memory.loaded()) {
    store.get(c.id).then((now) => (now?.memConv ? (c.memConv = now.memConv, memory.learntIn(now.memConv)) : null)).then((r) => {
      if (!r || !r.count || !box.isConnected) return;
      const label = el('label', 'forget-learnt');
      forget = el('input'); forget.type = 'checkbox';
      label.append(forget, el('span', null, t('forgetLearnt', r.count)));
      const ul = el('ul', 'forget-items');
      // Every fact the box would forget is listed (the list scrolls when long): nothing goes unseen.
      for (const f of r.items) ul.append(el('li', null, f));
      box.append(label, ul);
    }).catch(() => {});
  }
}

async function startNew() {
  feedback.cancelAll();                // a feedback box goes with its chat, unsent, before anything waits
  if (turn) await stopTurn();
  chat = null;
  pendingIncognito = false;
  paintMemToggle();
  try { localStorage.removeItem(CURRENT); } catch { /* — */ }
  ui.thread.textContent = '';
  ui.main.classList.add('is-empty');
  paintList();
  paintReport();
  ui.input.focus();
}

async function openChat(id) {
  if (chat && chat.id === id) return;
  feedback.cancelAll();                // before anything waits: a countdown must not end while the other chat loads
  if (turn) await stopTurn();
  const c = await store.get(id);
  if (!c) return startNew();
  chat = c;
  try { localStorage.setItem(CURRENT, id); } catch { /* — */ }
  paintMemToggle();
  ui.thread.textContent = '';
  for (const m of c.messages) {
    if (m.meta === 'result') continue;           // what a tool answered the model: shown by its card, not as a bubble
    if (m.role === 'user') appendUser(m.content, m.attach);
    else { const li = appendBot(); paintBot(li, m); paintMemCard(li, m); }
  }
  ui.main.classList.toggle('is-empty', c.messages.length === 0);
  paintList();
  paintReport();
  scrollEnd(true);
}

async function save() {
  if (!chat) return;
  chat.updated = Date.now();
  await store.put(chat);
}

// ---------- Thread ----------
function nearEnd() { const s = ui.scroller; return s.scrollHeight - s.scrollTop - s.clientHeight < 120; }
function scrollEnd(force) { if (force || nearEnd()) ui.scroller.scrollTop = ui.scroller.scrollHeight; }

function appendUser(text, attach = null) {
  const li = document.createElement('li');
  li.className = 'msg msg-user';
  if (attach?.length) {
    const box = el('div', 'att-sent');
    for (const a of attach) box.append(attachmentCard(a));
    li.append(box);
  }
  if (text) {
    const b = document.createElement('div');
    b.className = 'bubble'; b.textContent = text;
    li.append(b);
  }
  ui.thread.append(li);
  return li;
}

// An attachment as it shows in the user's message: the photo, the video or the voice note itself, or a document's
// card (name, pages, how much the model reads), each with its id, which is how the model refers to it.
function attachmentCard(a) {
  const card = el('div', 'att-card att-' + a.kind);
  card.dataset.media = a.id;
  if (a.kind === 'doc') {
    card.insertAdjacentHTML('afterbegin', svg('i-doc', 'ic att-ic'));
    const body = el('div', 'att-body');
    body.append(el('b', 'att-name', a.name));
    const facts = [a.meta?.pages ? t('docPages', a.meta.pages) : null, a.meta?.chars != null ? t('docChars', a.meta.chars) : null,
      a.meta?.truncated ? t('docCut', a.meta.read || 0) : null].filter(Boolean).join(' · ');
    if (facts) body.append(el('span', 'att-line', facts));
    body.append(el('span', 'att-id', a.id));
    card.append(body);
    return card;
  }
  const holder = mediaElement(a.kind, a.id, a.name);
  if (a.source === 'voice') card.append(el('span', 'att-line', t('voiceNote') + (a.meta?.seconds ? ` · ${clockOf(a.meta.seconds)}` : '')));
  if (a.source === 'voice' && a.meta?.peaks?.length) card.append(peaksCanvas(a.meta.peaks));
  card.append(holder, el('span', 'att-id', a.id));
  return card;
}

const clockOf = (sec) => `${Math.floor(sec / 60)}:${String(Math.round(sec % 60)).padStart(2, '0')}`;

// The <img>, <audio> or <video> of a stored media item, filled once its bytes are read from this browser.
function mediaElement(kind, id, label = '') {
  const node = kind === 'image' ? document.createElement('img') : document.createElement(kind === 'audio' ? 'audio' : 'video');
  node.className = 'media-el';
  // A picture opens big in the Gallery's viewer (the owner, 19-dic: «desde el chat si haces click en una imagen se debería
  // abrir la vista esa con todo»): see the thread's click below.
  if (kind === 'image') { node.alt = label || id; node.decoding = 'async'; node.dataset.mediaId = id; node.tabIndex = 0; node.setAttribute('role', 'button'); } else { node.controls = true; node.preload = 'metadata'; if (kind === 'video') node.playsInline = true; }
  mediaUrl(id).then((u) => { if (u) node.src = u; else node.replaceWith(el('span', 'tc-line', t('mediaGone'))); }).catch(() => {});
  return node;
}

function appendBot() {
  const li = document.createElement('li');
  li.className = 'msg msg-bot';
  ui.thread.append(li);
  return li;
}

// While the model reads the prompt, the live pill fills with how much of it it has read. The first word repaints the
// message and the pill goes back to «Thinking…».
function paintReading(li, done, total) {
  const think = li.querySelector('.think.is-live');
  if (!think || !(total > 0)) return;
  const n = Math.min(100, Math.floor(done / total * 100));
  think.classList.add('is-reading');
  think.style.setProperty('--read', n + '%');
  think.querySelector('summary').textContent = t('reading', n);
}

// The last finished sentence of the reasoning so far (the one being written may stop mid-word), or ''.
function thinkingNow(text) {
  // A sentence ends at a line break or at «. » with a space after it: «web.search» does not end one.
  const parts = text.trim().split(/(?<=[.!?]["»)\]]?)\s+|\n+/);
  parts.pop();
  const last = parts.map((x) => x.trim()).filter((x) => x.length > 8).pop() || '';
  return last.replace(/[*_`#]/g, '');
}

// One assistant message: optional reasoning (folded), the answer, and a stamp if it was stopped.
function paintBot(li, m, { writing = false, thinkingLive = false } = {}) {
  let think = li.querySelector('.think');
  if (m.thinking && m.thinking.trim()) {
    if (!think) {
      think = document.createElement('details');
      think.className = 'think';
      think.innerHTML = '<summary></summary><div class="think-body"></div>';
      li.prepend(think);
    }
    think.classList.toggle('is-live', thinkingLive);
    think.classList.remove('is-reading');
    const sum = think.querySelector('summary');
    sum.textContent = thinkingLive ? t('thinking') : t('reasoning');
    // While it thinks, the folded line says what about: the last whole sentence of the reasoning. A silent «Thinking…»
    // for twenty seconds read as a hang.
    const now = thinkingLive ? thinkingNow(m.thinking) : '';
    if (now) sum.append(' ', el('span', 'think-now', now));
    think.querySelector('.think-body').textContent = m.thinking.trim();
  } else if (thinkingLive) {
    if (!think) {
      think = document.createElement('details');
      think.className = 'think is-live';
      think.innerHTML = '<summary></summary><div class="think-body"></div>';
      li.prepend(think);
    }
    think.classList.remove('is-reading');
    think.querySelector('summary').textContent = t('thinking');
  } else if (think) think.remove();

  let ans = li.querySelector('.answer');
  if (!ans) { ans = document.createElement('div'); ans.className = 'answer'; li.append(ans); }
  li._msg = m;
  // A step that called a tool shows its card, never the call itself (a whole HTML page, or a JSON block). While the
  // model is still writing one, the words before it stay and a progress line replaces the code.
  const wt = m.call ? null : writingTool(m.content || '');
  if (m.call) {
    ans.innerHTML = '';
    paintCard(li, m);
  } else if (wt && writing) {
    ans.innerHTML = render(wt.before);
    const s = document.createElement('p');
    s.className = 'building';
    s.setAttribute('aria-live', 'polite');
    s.textContent = wt.kind === 'app' ? t('buildingApp', wt.lines) : t('usingTool');
    ans.append(s);
  } else {
    li.querySelector('.tool-card')?.remove();
    ans.innerHTML = render(m.content || '');
  }
  ans.classList.toggle('is-writing', writing && !!m.content && !wt && !m.call);

  li.querySelector('.stamp')?.remove();
  li.querySelector('.note')?.remove();
  li.querySelector('.speed')?.remove();
  if (m.stopped) {
    const s = document.createElement('span'); s.className = 'stamp'; s.textContent = t('stopped'); li.append(s);
  }
  if (m.note) {
    const n = document.createElement('p'); n.className = 'note'; n.textContent = t(m.note); li.append(n);
  }
  // After a picture sent alone: what to do with it, each chip sends its words.
  li.querySelector('.seen-chips')?.remove();
  if (m.seenChips && !writing && (!chat?.messages?.includes(m) || chat.messages[chat.messages.length - 1] === m)) {
    const row = el('div', 'seen-chips');
    for (const words of t('seenChips')) {
      const b = el('button', 'mini-btn', words); b.type = 'button'; b.dataset.seenChip = '';
      b.addEventListener('click', () => { row.remove(); send(words, { typed: true }); }, { once: true });
      row.append(b);
    }
    li.append(row);
  }
  // An app the model wrote on a turn that asked for none: shown as code, and built only if the user presses this.
  li.querySelector('.make-app')?.remove();
  if (m.offerApp && !writing) {
    const b = el('button', 'mini-btn make-app', t('makeApp'));
    b.type = 'button'; b.dataset.makeApp = '';
    b.addEventListener('click', () => makeOfferedApp(li, m), { once: true });
    li.append(b);
  }
  // How fast this step ran on this device: what it read (the prompt the model had not seen yet) and what it wrote.
  li.querySelector('.where-tag')?.remove();
  if (m.where && link?.status.hub && !writing) {
    const w = el('p', 'where-tag', router.label(m.where));
    w.dataset.where = m.where;
    li.append(w);
  }
  if (m.speed && !writing) {
    const v = m.speed, n = (x) => Math.round(x).toLocaleString(lang);
    const p = document.createElement('p'); p.className = 'speed';
    p.textContent = t('speed', n(v.read), n(v.readTokS), n(v.wrote), n(v.wroteTokS)) + (v.cached ? t('speedCached', n(v.cached)) : '');
    li.append(p);
  }
  paintFbRow(li, m, writing);
}

// ---------- Feedback: the thumbs under an answer, «Report this chat» at the end (feedback.js) ----------
// An icon of the sprite made with DOM calls, not markup: no HTML sink on the feedback path (Trusted Types).
function iconEl(id) {
  const NS = 'http://www.w3.org/2000/svg';
  const s = document.createElementNS(NS, 'svg'), u = document.createElementNS(NS, 'use');
  s.setAttribute('class', 'ic');
  s.setAttribute('aria-hidden', 'true');
  u.setAttribute('href', '#' + id);
  s.append(u);
  return s;
}
// The thumbs go under a finished text answer of the open chat: not under a tool's card, the step being written, an
// error or an empty note. After what paintBot draws, before the memory's slots and an open send box; painted again
// on every call, like the rest. Once a rating has gone, the chosen thumb stays pressed, both do nothing, and «Sent».
const fbMsg = new WeakMap();           // each answer's <li> → its message, to paint the thumbs again
function repaintFbRows() { for (const li of ui.thread.children) { const m = fbMsg.get(li); if (m) paintFbRow(li, m); } }
function paintFbRow(li, m, writing = false) {
  fbMsg.set(li, m);
  const old = li.querySelector(':scope > .fb-row');
  const focused = old?.contains(document.activeElement) ? document.activeElement.dataset.fb : null;
  old?.remove();
  if (!FEEDBACK || writing || m.role !== 'assistant' || m.meta || m.call || !chat?.messages?.includes(m) || !String(m.content || '').trim()) return;
  const row = el('div', 'fb-row');
  row.setAttribute('role', 'group');
  row.setAttribute('aria-label', t('fbRate'));
  const done = m.fb === 'like' || m.fb === 'dislike';
  // Its rating is on its way (also when this chat was opened again since): neither thumb does anything until it knows.
  const sending = feedback.busy(m) || feedback.sendingFor(chat.id, chat.messages.indexOf(m));
  const owner = chat;
  for (const [action, icon, key] of [['like', 'i-thumb-up', 'fbGood'], ['dislike', 'i-thumb-down', 'fbBad']]) {
    const b = el('button', 'fb-btn');
    b.type = 'button';
    b.dataset.fb = action;
    b.append(iconEl(icon));
    const label = t(key);
    b.setAttribute('aria-label', label);
    b.title = label;
    b.setAttribute('aria-pressed', String(done ? m.fb === action : feedback.pending(m) === action));
    if (done || sending) b.setAttribute('aria-disabled', 'true');
    b.addEventListener('click', () => rate(li, m, action, owner));
    row.append(b);
  }
  if (done) row.append(el('span', 'fb-sent', t(m.fbUnsure ? 'fbMaybeSent' : 'fbSentShort')));
  const next = li.querySelector(':scope > .mem-used, :scope > .mem-after, :scope > .mem-ask, :scope > .fb-box');
  if (next) next.before(row); else li.append(row);
  if (focused) row.querySelector(`[data-fb="${focused}"]`)?.focus({ preventScroll: true });
}

// A thumb: the answer's place in the chat as stored, and what it says, so the stored one is checked to be it.
function rate(li, m, action, owner) {
  if (m.fb || !chat || chat !== owner || feedback.busy()) return;
  const idx = chat.messages.indexOf(m);
  if (idx < 0) return;
  feedback.start({
    action, owner: m,
    trigger: () => li.querySelector(`:scope > .fb-row [data-fb="${action}"]`),
    mount: (box) => { const row = li.querySelector(':scope > .fb-row'); if (row) row.after(box); else li.append(box); },
    chatId: owner.id, ratedIndex: idx, expect: { role: m.role, content: m.content },
    model: device.id && MODELS[device.id] ? device.id : null, build: BUILD, lang,
    // While it sends, both thumbs say they do nothing; after, they show how it went.
    onState: () => { if (li.isConnected) paintFbRow(li, m); },
    // Kept with the answer (store.put, not save(): the chat does not move to the top of the list), so it cannot be rated
    // twice, also after a reload.
    onSent: () => keepRating(li, m, action, owner, idx, false),
    // The connection dropped: it may have arrived, so the answer keeps it as given (pressed, both thumbs doing nothing,
    // «May have arrived»), and a second rating cannot store a duplicate or an opposite one.
    onUnsure: () => keepRating(li, m, action, owner, idx, true),
  });
}
async function keepRating(li, m, action, owner, idx, unsure) {
  const mark = (x) => { x.fb = action; if (unsure) x.fbUnsure = true; else delete x.fbUnsure; };
  mark(m);
  // The chat may have been opened again meanwhile (another object, read from the store): it gets the mark too, or its
  // next save would write the answer back without it.
  const cur = chat && chat !== owner && chat.id === owner.id ? chat.messages[idx] : null;
  if (cur && cur.role === m.role && cur.content === m.content) mark(cur);
  try {
    if (chat === owner) await store.put(owner);
    else if (cur) await store.put(chat);
    else {
      const rec = await store.get(owner.id), sm = rec?.messages?.[idx];
      if (sm && sm.role === m.role && sm.content === m.content) { mark(sm); await store.put(rec); }
    }
  } catch { /* this visit still shows it */ }
  if (li.isConnected) paintFbRow(li, m);
}

// «Report this chat», once, at the end of the conversation: while a chat with an answer is open and no turn runs. A turn
// that starts takes a report box that has not gone yet with it (nothing is sent): a countdown never runs out of sight.
function paintReport() {
  const foot = $('thread-foot'), btn = $('fb-report');
  if (!foot || !btn) return;
  btn.querySelector('.fb-report-label').textContent = t('fbReport');
  btn.title = t('fbReportTitle');
  const can = FEEDBACK && !!chat && !turn && chat.messages.some((m) => m.role === 'assistant' && !m.meta);
  if (!can && feedback.pendingReport()) feedback.cancelAll();
  foot.hidden = !can;
}
repaints.add(paintReport);
function report() {
  if (!FEEDBACK || !chat || turn) return;
  feedback.start({
    action: 'report', owner: 'report', trigger: $('fb-report'), mount: (box) => $('thread-foot').append(box),
    chatId: chat.id, ratedIndex: null, expect: null,
    model: device.id && MODELS[device.id] ? device.id : null, build: BUILD, lang,
  });
}

// ---------- Tool cards ----------
const svg = (id, cls = 'ic') => `<svg class="${cls}" aria-hidden="true"><use href="#${id}"/></svg>`;
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
const hostOf = (u) => { try { return new URL(u).host; } catch { try { return new URL('https://' + u).host; } catch { return String(u || ''); } } };
function clawLink(href, label) {
  const a = el('a', 'tc-link');
  a.href = href; a.target = '_blank'; a.rel = 'noopener';
  a.innerHTML = svg('i-external');
  a.append(document.createTextNode(label));
  return a;
}

// The card a tool step leaves in the conversation, painted from what is stored with the message (call + result), so
// a reloaded chat shows the same card in either language.
function paintCard(li, m) {
  paintToolCard(li, m);
  paintRemoteGrant(li, m);
}
function paintToolCard(li, m) {
  const r = m.result || { pending: true };
  const c = m.call || {};
  let card = li.querySelector('.tool-card');
  if (!card) { card = el('div', 'tool-card'); li.querySelector('.answer').after(card); }
  card.textContent = '';
  card.className = 'tool-card';
  const body = el('div', 'tc-body');

  if (c.tool === 'app.create' || c.tool === 'app.open') {
    card.classList.add('card-app');
    card.insertAdjacentHTML('afterbegin', svg('i-window', 'ic tc-ic'));
    const name = r.name || c.name || 'app';
    body.append(el('span', 'tc-kicker', r.error ? t('toolFailed') : c.tool === 'app.open' ? t('appOpened') : r.replaced ? t('appUpdated') : t('appNew')));
    body.append(el('b', 'tc-title', name));
    const line = r.pending ? t('saving') : r.error ? r.error : r.saved ? t('appSavedLine') : r.denied ? t('appDeniedLine') : t('appNotSavedLine');
    body.append(el('span', 'tc-line', line));
    card.append(body);
    if (!r.pending && !r.error) {
      const acts = el('div', 'tc-actions');
      const b = el('button', 'mini-btn tc-open', t('open'));
      b.type = 'button';
      b.addEventListener('click', () => openApp(name, m, b));
      acts.append(b);
      if (r.saved && !mirror && !seat.apart()) acts.append(clawLink(bridge.clawAppUrl(name), t('openInClaw')));
      card.append(acts);
    }
    if (r.error) card.classList.add('is-error');
    return;
  }
  if (String(c.tool).startsWith('memory.')) {
    // The memory's own card (engine, memory-cards.js), with its buttons while they still mean something: Undo, Yes,
    // Forget. A card from an earlier visit only says what happened.
    card.classList.add('card-mem');
    if (r.pending) {
      card.insertAdjacentHTML('afterbegin', svg('i-note', 'ic tc-ic'));
      body.append(el('span', 'tc-kicker', t('usingTool')));
      card.append(body);
      return;
    }
    card.classList.add('is-engine');
    // A save the user did not ask for and that was not kept: nothing to show (runTool), not even an empty step.
    if (r.quiet) {
      card.remove();
      if (!li.querySelector('.answer')?.textContent.trim() && !li.querySelector('.err')) li.hidden = true;
      return;
    }
    const slot = el('div', 'mem-slot');
    if (c.tool === 'memory.list') {
      card.insertAdjacentHTML('afterbegin', svg('i-note', 'ic tc-ic'));
      body.append(el('span', 'tc-kicker', t('memList')));
      card.classList.remove('is-engine');
      card.append(body);
      const acts = el('div', 'tc-actions');
      const b = el('button', 'mini-btn', t('memTitle'));
      b.type = 'button';
      b.addEventListener('click', () => openMemory(b));
      acts.append(b);
      card.append(acts);
      return;
    }
    card.append(slot);
    // A chat from before the shared memory stored {fact, id} instead of a card: it shows as what happened then.
    const legacy = !r.card && r.fact && !r.error && !r.down && !r.denied
      ? (c.tool === 'memory.forget' ? { type: 'forgotten' } : { type: 'saved', fact: r.fact }) : null;
    paintMemSlot(slot, li, m, r.card || legacy);
    return;
  }
  if (c.tool === 'app.list') {
    card.classList.add('card-list');
    card.insertAdjacentHTML('afterbegin', svg('i-window', 'ic tc-ic'));
    body.append(el('span', 'tc-kicker', t('appList')));
    if (r.down) body.append(el('span', 'tc-line', t('appsDown')));
    else if (r.error) body.append(el('span', 'tc-line', r.error));
    else if (!r.pending) {
      const items = r.items || [];
      if (!items.length) body.append(el('span', 'tc-line', t('appNone')));
      const ul = el('ul', 'tc-items');
      for (const it of items.slice(0, 12)) {
        const liItem = el('li');
        const b = el('button', 'tc-item-btn', it);
        b.type = 'button';
        b.addEventListener('click', () => openApp(it, null, b));
        liItem.append(b);
        ul.append(liItem);
      }
      if (items.length) body.append(ul);
    }
    card.append(body);
    if (r.down || r.error) card.classList.add('is-error');
    return;
  }
  if (c.tool === 'web.search' || c.tool === 'web.fetch' || c.tool === 'web.site') {
    const search = c.tool === 'web.search', inSite = c.tool === 'web.site';
    card.classList.add('card-list', 'card-web');
    card.insertAdjacentHTML('afterbegin', svg('i-external', 'ic tc-ic'));
    const kicker = r.pending ? (inSite ? t('webSiteSearching') : search ? t('webSearching') : t('webReading'))
      : r.error ? t('toolFailed') : inSite ? t('webSiteSearched') : search ? t('webSearched') : t('webRead');
    body.append(el('span', 'tc-kicker', kicker));
    const title = inSite ? `${hostOf(r.site || c.url || '')} · ${r.query || c.query || ''}` : search ? (r.query || c.query || '') : (r.url || c.url || '');
    body.append(el('b', 'tc-title', title));
    // While it runs: which address it is reading, and how many of its requests have gone.
    if (r.pending && m.webLive?.url) {
      const w = m.webLive, own = w.url.startsWith(location.origin + '/websearch');
      body.append(el('span', 'tc-line tc-live', own ? t('webAsking', w.n, w.of) : t('webProgress', hostOf(w.url), w.n, w.of)));
    }
    // Folded: the pages found and what left this device, one press away. Open, they filled a phone's screen and the
    // answer started below it, so a search looked like nothing but its links (the owner, 28-dic-2026).
    const more = el('details', 'tc-sent tc-more');
    if (r.error) body.append(el('span', 'tc-line', r.error));
    else if (!r.pending && (search || inSite)) {
      const items = r.items || [];
      const ul = el('ul', 'tc-items');
      for (const it of items.slice(0, 8)) {
        const liItem = el('li');
        const a = el('a', 'tc-link', it.title);
        a.href = it.url; a.target = '_blank'; a.rel = 'noopener noreferrer';
        liItem.append(a);
        ul.append(liItem);
      }
      if (items.length) more.append(ul);
    }
    // What left the device, said exactly: the search words, and every address the proxy was asked for (robots.txt,
    // the site's search, the pages read). A chat saved before this change has no `sent` and keeps its old line.
    if (!r.pending && !r.error) {
      const sent = Array.isArray(r.sent) ? r.sent : null;
      const isDdg = (u) => /^https:\/\/(html|lite)\.duckduckgo\.com\//.test(u);
      const isEngine = (u) => /^https:\/\/[^/]+\/websearch\?/.test(u) && u.startsWith(location.origin);
      const pages = sent ? sent.filter((u) => !isDdg(u) && !isEngine(u)) : [];
      // A chat saved before /websearch keeps the lines it was shown with.
      const line = sent && (sent.some(isEngine) || inSite)
        ? t('webSent', { engine: sent.some(isEngine), ddg: sent.some(isDdg), pages: pages.length, site: inSite })
        : inSite && sent ? t('webSentSite', pages.length)
        : search && pages.length ? t('webSentRead', pages.length)
        : search ? t('webSentSearch') : t('webSentUrl');
      more.append(el('p', 'tc-line', line));
      if (sent && sent.length > 1) {
        const ul = el('ul', 'tc-items');
        for (const u of sent) ul.append(el('li', 'tc-url', u));
        more.append(ul);
      }
      more.prepend(el('summary', null, t('webMore', (r.items || []).length)));
      body.append(more);
    }
    card.append(body);
    if (r.error) card.classList.add('is-error');
    return;
  }
  if (isMediaTool(c.tool)) { paintMediaCard(li, card, body, m, r, c); return; }
  if (c.tool === 'elffuss.improve' && !r.error) {
    card.insertAdjacentHTML('afterbegin', svg('i-window', 'ic tc-ic'));
    if (r.pending) { body.append(el('span', 'tc-kicker', t('usingTool'))); card.append(body); return; }
    improve.paint(card, body, m, {
      open: openImprove,
      onChoose: (target, codes) => { m.result = { ...m.result, target, codes }; if (chat && chat.messages.includes(m)) save(); paintCard(li, m); },
    });
    return;
  }
  // Any other tool name: the model asked for something this chat does not have.
  card.classList.add('is-error');
  body.append(el('span', 'tc-kicker', t('toolFailed')), el('span', 'tc-line', r.error || c.tool || ''));
  card.append(body);
}

// ---------- Memory cards ----------
// Cards painted fresh in this visit keep their buttons; a reloaded chat shows settled cards as plain lines, except
// the ones still waiting for the user (a proposal, a forget to confirm, a choice between similar facts).
const freshCards = new WeakSet();
const WAITING = new Set(['proposal', 'forget', 'ambiguous']);
function paintMemSlot(slot, li, m, c) {
  if (!c) { slot.replaceChildren(); slot.closest('.tool-card')?.remove(); return; }
  const live = !m.memSettled && (freshCards.has(m) || WAITING.has(c.type));
  if (!live) { memory.settledCard(slot, c); return; }
  // What the user decided replaces the card that asked, in the chat's record too, so a reload shows the outcome.
  const keep = (next) => {
    if (m.result && m.call) m.result.card = next; else m.memCard = next;
    m.memSettled = true;
    if (chat && chat.messages.includes(m)) save();
  };
  memory.card(slot, c, {
    onSee: () => openMemory(),
    onDone: (x) => {
      const next = c.type === 'proposal' ? (x && x.ok !== false && x.id ? { type: 'saved', id: x.id, fact: x.fact || c.fact } : null)
        : c.type === 'forget' ? (x?.pending ? { type: 'forgotten', id: c.id } : null) : null;
      keep(next);
      paintList();
      paintMine();
    },
    // An Undo, or a card closed with «No», is kept the same way (the engine's onDone does not report these).
    onSettle: (next) => { keep(next); paintMine(); },
  });
}
// The memory cards of the open chat once the memory modules have loaded (a chat opened at start is painted before).
function repaintMemCards() {
  for (const li of ui.thread.querySelectorAll('.msg-bot')) {
    const m = li._msg;
    if (m?.call && String(m.call.tool).startsWith('memory.')) paintCard(li, m);
    if (m?.memCard) paintMemCard(li, m);
  }
}

// The card a turn left after its answer (a proposal), painted under that answer.
function paintMemCard(li, m) {
  let slot = li.querySelector(':scope > .mem-after');
  if (!m.memCard) { slot?.remove(); return; }
  if (!slot) { slot = el('div', 'mem-after'); li.append(slot); }
  paintMemSlot(slot, li, m, m.memCard);
}

// Opens an app in the panel: the saved version from Claw's storage, or, if that is not reachable, the version this
// message wrote.
async function openApp(name, m, from) {
  let html = null, saved = false;
  try { const a = await bridge.call('apps.get', { name }); html = a.html; saved = true; } catch { /* below */ }
  if (!html && m) { const call = parseToolCall(m.content || ''); if (call?.args?.html) html = String(call.args.html); }
  if (!html) return;
  panel.show({ name, html, saved }, { from });
}

// ---------- Permissions (as Claw's permissions.js: one question per scope, then remembered) ----------
// Only saving apps asks here. The memory has its own grant, kept by the memory's store (memory-wire.js).
const GRANTS = 'elffuss.grants';
const granted = new Set((() => { try { return JSON.parse(localStorage.getItem(GRANTS) || '[]'); } catch { return []; } })());

function requirePerm(scope, detail, li, signal) {
  if (granted.has(scope)) return Promise.resolve(true);
  voice?.attention();
  return new Promise((resolve, reject) => {
    const box = el('div', 'ask');
    box.setAttribute('role', 'group');
    const paint = () => {
      box.textContent = '';
      const h = el('h2', null, t('askApps'));
      const d = el('p', 'ask-detail', detail);
      const p = el('p', null, t('askAppsBody'));
      const yes = el('button', 'btn', t('allow')); yes.type = 'button';
      const no = el('button', 'mini-btn ask-no', t('deny')); no.type = 'button';
      yes.addEventListener('click', () => finish(true), { once: true });
      no.addEventListener('click', () => finish(false), { once: true });
      const row = el('div', 'ask-row'); row.append(yes, no);
      box.append(h, d, p, row);
      box.setAttribute('aria-label', h.textContent);
    };
    const finish = (ok) => {
      repaints.delete(paint); box.remove();
      if (ok) { granted.add(scope); try { localStorage.setItem(GRANTS, JSON.stringify([...granted])); } catch { /* — */ } }
      resolve(ok);
    };
    live(paint);
    li.append(box);
    scrollEnd(true);
    box.querySelector('.btn').focus({ preventScroll: true });
    signal.addEventListener('abort', () => { repaints.delete(paint); box.remove(); reject(Object.assign(new Error('stopped'), { name: 'AbortError' })); }, { once: true });
  });
}

// The card of a tool proposed in a conversation with the Central's answers (link/taint.js): nothing runs without the
// user's yes, «Solo esta vez» or «Permitir siempre». «Siempre» is kept per Central (its fingerprint) and per kind of
// tool, with the other grants, and is taken back on any card that used it. The memory has no «siempre»: what goes in or
// out of it is decided each time, on its own card too. The owner: «no le puedes dar a permitir siempre en las búsquedas».
const REMOTE_KINDS = { web: 'web', app: 'apps', image: 'media', audio: 'media', video: 'media' };
const remoteKind = (call) => { const k = String(call.tool).split('.')[0]; return Object.hasOwn(REMOTE_KINDS, k) ? REMOTE_KINDS[k] : null; };
const remoteGrant = (mine, call) => { const k = remoteKind(call), fp = mine.taint?.hub_fp; return k && fp ? `central:${k}:${fp}` : null; };
const saveGrants = () => { try { localStorage.setItem(GRANTS, JSON.stringify([...granted])); } catch { /* — */ } };
function askRemoteTool(li, mine, call, signal) {
  const grant = remoteGrant(mine, call);
  if (grant && granted.has(grant)) return Promise.resolve(grant);
  voice?.attention();
  return new Promise((resolve, reject) => {
    const box = el('div', 'ask remote-ask');
    box.setAttribute('role', 'group');
    box.dataset.remoteAsk = '';
    const a = call.args || {}, tool = String(call.tool), who = mine.taint?.hub_name || '';
    const what = t('askWhat')[tool] || t('askWhat')[tool.split('.')[0]];
    const search = tool === 'web.search' || tool === 'web.site';
    let focused = false;
    const paint = () => {
      box.textContent = '';
      const h = el('h2', null, t(search ? 'askSearch' : tool === 'web.fetch' ? 'askRead' : 'askUse', who));
      const detail = search ? [a.query ?? a.q ?? a.text ?? '', tool === 'web.site' ? hostOf(String(a.url ?? a.site ?? '')) : ''].filter(Boolean).join(' · ') : tool === 'web.fetch' ? a.url : what ? what(a) : tool;
      const text = String(detail || '');
      const d = el('p', 'ask-detail', text.length > 240 ? text.slice(0, 240) + '…' : text);
      const n = el('p', null, t('askNote', mine.taint?.hub_fp || ''));
      const once = el('button', grant ? 'mini-btn ask-no' : 'btn', t('askOnce')); once.type = 'button'; once.dataset.remoteYes = '';
      const no = el('button', 'mini-btn ask-no', t('askNo')); no.type = 'button'; no.dataset.remoteNo = '';
      // Only a real press counts: nothing on the page can answer for the user.
      once.addEventListener('click', (e) => { if (e.isTrusted) done(true); });
      no.addEventListener('click', () => done(false), { once: true });
      const row = el('div', 'ask-row');
      if (grant) {
        const always = el('button', 'btn', t('askAlways')); always.type = 'button'; always.dataset.remoteAlways = '';
        always.addEventListener('click', (e) => { if (!e.isTrusted) return; granted.add(grant); saveGrants(); done(grant); });
        row.append(always);
      }
      row.append(once, no);
      box.append(h, d, n, ...(grant ? [el('p', null, t('askAlwaysNote')[remoteKind(call)])] : []), row);
      box.setAttribute('aria-label', h.textContent);
      if (focused) no.focus({ preventScroll: true });
    };
    const done = (ok) => { repaints.delete(paint); box.remove(); resolve(ok); };
    live(paint);
    li.append(box);
    scrollEnd(true);
    box.querySelector('[data-remote-no]').focus({ preventScroll: true });
    focused = true;
    signal.addEventListener('abort', () => { repaints.delete(paint); box.remove(); reject(Object.assign(new Error('stopped'), { name: 'AbortError' })); }, { once: true });
  });
}
// On the card of a tool that ran with «Permitir siempre»: that it did, and the way back.
function paintRemoteGrant(li, m) {
  li.querySelector('.tc-grant')?.remove();
  const card = li.querySelector('.tool-card');
  if (!card || !m.auto || !m.result || !granted.has(m.auto)) return;
  const line = el('p', 'tc-grant');
  const b = el('button', 'tc-grant-off', t('alwaysOff')); b.type = 'button'; b.dataset.remoteAskAgain = '';
  b.addEventListener('click', () => {
    granted.delete(m.auto); saveGrants();
    for (const x of document.querySelectorAll('#thread .tc-grant')) if (x._grant === m.auto) x.textContent = t('alwaysGone');
  }, { once: true });
  line._grant = m.auto;
  line.append(t('alwaysOn') + ' ', b);
  const more = card.querySelector('.tc-more');
  if (more) more.append(line); else card.after(line);
}

// ---------- Running a tool ----------
const cleanName = (s) => String(s || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
const ASKS_APP = /\b(app|apps|aplicaci[oó]n|aplicaciones|application|web ?app|calculadora|calculator|juego|game|formulario|form|dashboard|panel de control)\b/i;
const ASKS_NEW = /\b(new|another|second|different|separate)\b|\b(nueva|nuevo|otra|otro|distinta|distinto|segunda|aparte)\b/i;
const ASKS_EDIT = /\b(change|make (it|the)|add|remove|update|fix|edit|bigger|smaller|colou?rs?|tweak|instead|rename|move)\b|\b(cambia|ponle|pon |añade|añádele|quita|haz que|hazla|hazlo|arregla|actualiza|más grande|más pequeñ|colou?r|en vez|en lugar|mueve)\b/i;
// Answering straight away (no reasoning), the small model sometimes wraps a plain answer in a bare HTML page: a
// title, a heading, a paragraph. When no app was asked for and nothing in the page runs, styles or takes input, it
// is not an app: it is shown as the text it says.
const inertHtml = (h) => h.length < 4000 && !/<(script|style|input|button|select|textarea|canvas|svg|form|iframe|link)\b|\son\w+\s*=|style\s*=/i.test(h);
// Prose around the ```html block (not just a line before it): the model is explaining, the block is an example.
function explainsCode(text) {
  const outside = String(text).replace(/```html[\s\S]*?(```|$)/gi, ' ').replace(/[#*_`>|\-\s]+/g, ' ').trim();
  return outside.length > 120;
}

// The model must not be able to write the context's own blocks into its answer (measured: LFM3 closed an answer
// with a made-up <memoria> fact). They are removed from what is shown and kept, closed or cut off.
const ECHO = /<(memoria|memory|contexto|context)\b[^>]*>[\s\S]*?(<\/\1\s*>|$)/gi;
// Nor a tool call written as text («[Using tool: image.describe]»), with what announces it before («Let me look at the
// picture you attached…»): the model telling what it is about to do, which reads as its reasoning (16-dic-2026,
// reproducing the 6-dic case with LFM3). The words after it are the answer; with none, the announcement stays.
const PRETEND_CALL = /^\[(?:using tool|using|calling|calling tool|tool|usando (?:la )?herramienta|usando|llamando a|herramienta):? *[a-z_][\w.]*\]\s*$/im;
function stripPretend(s) {
  const m = PRETEND_CALL.exec(s);
  if (!m) return s;
  const before = s.slice(0, m.index).trim(), after = s.slice(m.index + m[0].length).trim();
  if (!after) return before;
  return before.length <= 400 ? after : `${before}\n\n${after}`;
}
const stripEcho = (s) => stripPretend(String(s || '').replace(ECHO, '')).replace(/\n{3,}/g, '\n\n').trim();

// The close of a turn that ended on web results: one sentence in the chat's language and up to five sources.
function webClose(sources, partial = false) {
  if (!sources.length) return t('anythingElse');
  const md = (s) => s.replace(/[[\]]/g, '').slice(0, 120);
  return t(partial ? 'webPartial' : 'webClose') + '\n' + sources.slice(0, 5).map((s) => `- [${md(s.title)}](${s.url})`).join('\n');
}

function htmlText(h) {
  const body = new DOMParser().parseFromString(h, 'text/html').body;
  const parts = [];
  for (const el of body.querySelectorAll('h1, h2, h3, h4, h5, h6, p, li, pre, blockquote, td')) {
    if (el.closest('li, p, pre, blockquote, td') !== el && el.closest('li, p, pre, blockquote, td')) continue;
    const s = el.textContent.replace(/\s+/g, ' ').trim();
    if (!s) continue;
    parts.push(/^H\d$/.test(el.tagName) ? `**${s}**` : el.tagName === 'LI' ? `- ${s}` : s);
  }
  return parts.join('\n\n') || body.textContent.replace(/\s+/g, ' ').trim();
}

// What the step stores about the call: enough to paint the card again, never the whole HTML twice.
function callSummary(call) {
  const a = call.args || {};
  const s = { tool: call.tool };
  if (a.name != null) s.name = cleanName(a.name);
  if (a.fact != null) s.fact = String(a.fact).slice(0, 300);
  if (a.id != null) s.id = String(a.id).slice(0, 40);
  if (a.query != null) s.query = String(a.query).slice(0, 300);
  if (a.url != null) s.url = String(a.url).slice(0, 500);
  else if (a.site != null) s.url = String(a.site).slice(0, 500);
  if (isMediaTool(call.tool)) {
    if (a.prompt != null) s.prompt = String(a.prompt).slice(0, 300);
    if (a.text != null) s.text = String(a.text).slice(0, 300);
    if (a.image != null) s.image = String(a.image).slice(0, 40);
    for (const k of ['start', 'end']) if (a[k] != null) s[k] = String(a[k]).slice(0, 40);
    for (const k of ['seconds', 'strength']) if (Number.isFinite(Number(a[k])) && a[k] !== '' && a[k] != null) s[k] = Number(a[k]);
  }
  return s;
}

// Runs one call. Returns { text: what the model reads back (Claw's [result] message), result: what the card shows,
// end: the turn is over, say: what the visitor reads if the turn closes on this result, when it is not `text` }.
async function runTool(call, ctx) {
  const a = call.args || {};
  const es = lang === 'es';
  const down = (e) => e?.code === 'bridge-down';
  const fail = (msg) => ({ text: 'ERROR: ' + msg, result: { error: msg } });
  switch (call.tool) {
    case 'app.create': {
      let name = cleanName(a.name);
      const html = typeof a.html === 'string' ? a.html : '';
      // A small model often leaves the name out when it rewrites the app open in the panel: that is the one it means.
      // With no app open, the page's <title> names it.
      if (!name && html.trim()) name = panel.openName() || cleanName(/<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1]);
      if (!name || !html.trim()) return fail(es ? 'Falta name o html' : 'Missing name or html');
      // A model that rewrites the open app as an HTML block may change its <title>, and so its name. If an app is
      // open and the user asked for a change (and not for a new app), the new version replaces the open one.
      const open = panel.openName();
      if (call.fromHtml && open && name !== open && ASKS_EDIT.test(ctx.userText) && !ASKS_NEW.test(ctx.userText)) name = open;
      ctx.summary.name = name;
      let saved = false, replaced = false, denied = false;
      // Nothing to ask when nothing can be saved: the app runs here, unsaved, and the card says why.
      const reachable = await bridge.connect();
      const allowed = reachable && await ctx.ask('apps', name);
      if (!reachable) { /* not saved */ } else if (!allowed) denied = true;
      else {
        try {
          const r = await bridge.call('apps.save', { name, html });
          name = r.name; saved = true; replaced = r.replaced;
        } catch (e) {
          if (!down(e)) return fail((es ? 'No se pudo guardar: ' : 'Could not save: ') + (e?.message || e));
        }
      }
      ctx.summary.name = name;
      panel.show({ name, html, saved }, { from: null });
      paintMine();
      const text = saved
        ? (es ? `App «${name}» ${replaced ? 'actualizada' : 'creada'}, guardada y abierta en el panel.` : `App “${name}” ${replaced ? 'updated' : 'created'}, saved and open in the panel.`)
        : (es ? `App «${name}» abierta en el panel, SIN guardar.` : `App “${name}” open in the panel, NOT saved.`);
      return { text, result: { name, saved, replaced, denied }, end: true };
    }
    case 'app.open': {
      const name = cleanName(a.name);
      // No name while an app is open ("fix it", "what does it do"): the model wants that app. It reads its HTML and how
      // to save a new version, and the turn goes on, instead of an error the visitor cannot act on.
      if (!name && panel.openName()) {
        const open = panel.openName();
        const err = panel.lastError();
        const text = es
          ? `La app «${open}» está abierta en el panel${err ? ` y da este error: ${err}` : ''}. Su HTML:\n\`\`\`html\n${panel.openHtml() || ''}\n\`\`\`\nPara cambiarla o arreglarla, llama a app.create con name «${open}» y el HTML completo nuevo.`
          : `The app “${open}” is open in the panel${err ? ` and shows this error: ${err}` : ''}. Its HTML:\n\`\`\`html\n${panel.openHtml() || ''}\n\`\`\`\nTo change or fix it, call app.create with name “${open}” and the whole new HTML.`;
        ctx.summary.name = open;
        return { text, result: { name: open, saved: true } };
      }
      if (!name) return fail(es ? 'Falta name' : 'Missing name');
      try {
        const app = await bridge.call('apps.get', { name });
        panel.show({ name: app.name, html: app.html, saved: true }, { from: null });
        return { text: es ? `App «${name}» abierta.` : `App “${name}” opened.`, result: { name, saved: true }, end: true };
      } catch (e) {
        if (down(e)) return { text: 'ERROR: ' + t('appsDown'), result: { error: t('appsDown') }, end: true };
        return fail(es ? `No existe la app «${name}»` : `There is no app “${name}”`);
      }
    }
    case 'app.list': {
      try {
        const list = (await bridge.call('apps.list')).sort((x, y) => y.created - x.created);
        const text = list.length ? list.map((x) => `• ${x.name}`).join('\n') : (es ? 'Aún no hay ninguna app.' : 'There are no apps yet.');
        return { text, result: { items: list.map((x) => x.name) } };
      } catch { return { text: 'ERROR: ' + t('appsDown'), result: { down: true }, end: true }; }
    }
    case 'memory.save':
    case 'memory.list':
    case 'memory.forget': {
      // The engine runs the tool: the write gate (only what the user typed and asked for is saved; anything else at
      // most becomes a proposal), the forget card (nothing is deleted without the user's click), the honest answer.
      // A save that is refused (no permission) or cannot reach the memory is not the end of the turn: the model hears
      // why, plus «go on answering, do not try again», and the visitor reads only the why if the turn closes on it.
      const goOn = es ? ' Sigue respondiendo al usuario sin guardarlo y no vuelvas a intentarlo.' : ' Go on answering the user without saving it, and do not try again.';
      const andGoOn = (x) => String(x).replace(/[\s.]*$/, '.') + goOn;
      const mt = ctx.memory;
      // A save the user did not ask for («recuerda que…» is not in their words) that is not kept: the model still
      // reads why (so it does not try again), the visitor reads nothing. The owner: «ha salido lo de memoria, que sobra».
      // Only a save the user asked for says that it failed.
      const quiet = call.tool === 'memory.save' && !memory.asksToRemember(ctx.userText, lang);
      if (!mt) {
        const off = es ? 'La memoria no está disponible ahora.' : 'Memory is not available right now.';
        if (quiet) return { text: andGoOn(off), say: '', result: { card: null, quiet: true } };
        return { text: call.tool === 'memory.save' ? andGoOn(off) : off, say: off, result: { card: { type: 'unavailable' } } };
      }
      const r = await mt.run(call.tool, a, { ask: ctx.askMemory });
      if (call.tool === 'memory.forget') forgetTurnCtx();
      if (call.tool === 'memory.list') return { text: r.text, result: { list: true } };
      const notSaved = call.tool === 'memory.save' && (!r.card || r.card.type === 'unavailable');
      if (notSaved && quiet) return { text: andGoOn(r.text), say: '', result: { card: null, quiet: true } };
      return { text: notSaved ? andGoOn(r.text) : r.text, ...(notSaved ? { say: r.text } : {}), result: { card: r.card || { type: 'note', text: r.text } } };
    }
    // The two tools that leave the device: the search words go to DuckDuckGo, or the address to its site, through
    // the shared Elffuss proxy. No question first (the visitor asked for it); the card shows exactly what was sent.
    case 'web.search': {
      if (mirror) return fail(t('webOff'));
      const query = String(a.query ?? a.q ?? a.text ?? '').trim().slice(0, 300);
      ctx.summary.query = query;
      try {
        // The question ranks the passages of the pages read, here on the device; it is not sent anywhere.
        const r = await web.search(query, { es, signal: ctx.signal, question: ctx.userText, onProgress: ctx.webProgress });
        return { text: r.text, result: { query, items: r.items, sent: r.sent } };
      } catch (e) {
        if (ctx.signal?.aborted) throw e;
        return { text: 'ERROR: ' + (e?.message || e), result: { query, error: String(e?.message || e) } };
      }
    }
    case 'web.fetch': {
      if (mirror) return fail(t('webOff'));
      const url = String(a.url ?? '').trim();
      ctx.summary.url = url;
      try {
        const r = await web.fetchPage(url, { es, signal: ctx.signal, question: [a.question, ctx.userText].filter(Boolean).join(' '), onProgress: ctx.webProgress });
        return { text: r.text, result: { url, title: r.title, sent: r.sent } };
      } catch (e) {
        if (ctx.signal?.aborted) throw e;
        return { text: 'ERROR: ' + (e?.message || e), result: { url, error: String(e?.message || e) } };
      }
    }
    case 'web.site': {
      if (mirror) return fail(t('webOff'));
      const site = String(a.url ?? a.site ?? a.domain ?? '').trim().slice(0, 500);
      const query = String(a.query ?? a.q ?? a.text ?? a.search ?? '').trim().slice(0, 300);
      ctx.summary.url = site; ctx.summary.query = query;
      try {
        const r = await web.siteSearch(site, query, { es, signal: ctx.signal, question: ctx.userText, onProgress: ctx.webProgress });
        return { text: r.text, result: { site: r.site, query, items: r.items, sent: r.sent, via: r.via } };
      } catch (e) {
        if (ctx.signal?.aborted) throw e;
        return { text: 'ERROR: ' + (e?.message || e), result: { site, query, error: String(e?.message || e) } };
      }
    }
    // «Cámbiate», «ponte en verde»: handed to Claw or Code (improve.js), only on a turn whose words asked for it, run by
    // the chat itself before any model step: never from what a model wrote, a web page or any other tool result.
    case 'elffuss.improve':
      return improve.run({ allowed: !mirror && !seat.apart() && !!ctx.improve, userText: ctx.userText });
    default:
      if (isMediaTool(call.tool) && !mirror) return runMedia(call, ctx);
      return fail(es ? `Herramienta desconocida: ${call.tool}` : `Unknown tool: ${call.tool}`);
  }
}

// Claw's #/mejora, in the apps panel beside the chat.
function openImprove(url) {
  closeSide();
  if (ui.sheet?.open) ui.sheet.close();
  if (!appview.open(url)) window.open(url, '_blank', 'noopener');
}

// ---------- Media tools ----------
// The SDK copy is this site's /vendor/elffuss-ai/ (ai-sync.mjs). One media task at a time; while it runs the chat
// model is unloaded (its graphics memory goes to the task: a phone tab has about 2 GB), and it is loaded again after.
const AI_BASE = new URL('../vendor/elffuss-ai/', import.meta.url);
let preApproved = false;             // the next download question is already answered «yes» (a card's retry button);
                                     // 'vision': every picture model's, while the first message's pictures are looked at
let mediaUi = null;                  // { li, signal } of the step running a media tool: where its question goes
const media = createMediaTools({
  base: AI_BASE,
  lang: () => lang,
  unloadLlm,
  reloadLlm: () => (device.ok ? loadEngine() : null),
  // The download question in the message that asked; a retry from a card has already said yes. Never a silent «no»:
  // with no step to show it in, it goes under the newest answer (it used to answer false, and the card then said
  // «nothing was downloaded» without anyone being asked).
  // On an iPhone or iPad tab the install screen comes first (install.js installGate): «I will install it» downloads nothing.
  // Elffuss Link: a Central that says it makes this and has room for it makes it, and nothing is downloaded here
  // (spec 001-suite-central-library FR-001). Never in kids mode: a child's pictures go through its own screens and the
  // Central's kids rules (kids/kids.js). The Central's «no» in the chat's calm words (central-no.js).
  central: () => centralHook(),
  // The Central's own computer loads no model in this tab (FR-086): only what the Central makes.
  onlyCentral: () => seat.local,
  quietMs: () => globalThis.__chatGuards?.centralQuietMs,
  consent: async (q) => {
    // Kids mode: a child is never asked; only the parents' «Preparar» downloads (kids/kids.js prepare()).
    if (kidsAsr.allow) return true;
    if (document.documentElement.classList.contains('kids')) return false;
    if (!(await installGate())) { preApproved = false; return false; }
    if (preApproved === 'vision' && q.kind === 'vision') return true;
    if (preApproved === true) { preApproved = false; return true; }
    if (mediaUi) return untilStopped(mediaGate(mediaUi.li, q, mediaUi.signal), mediaUi.signal);
    const li = [...ui.thread.querySelectorAll('.msg-bot')].pop();
    return li ? mediaGate(li, q, null) : Promise.resolve(false);
  },
});

// The Central for the media tools and for the tools open inside the page (appview.js), or null without one.
function centralHook() {
  const s = link?.status;
  if (!s?.hub || document.documentElement.classList.contains('kids')) return null;
  const flag = { 'text-to-image': 'draw', 'image-to-image': 'photo', cutout: 'cutout', 'image-to-video': 'video' };
  const knows = (task) => !!s.hub.use_hub && !!s.hub[flag[task]];
  return {
    can: (task) => link.status.status === 'online' && knows(task),
    away: (task) => link.status.status !== 'online' && knows(task),
    run: (req, o) => link.task(req, o),
    words: (e, l) => centralNo(e, l) || centralRefusal(e, l),
  };
}

// Lets the model go from the graphics card, as a hidden tab does (watchHidden), and waits until it is gone.
async function unloadLlm() {
  if (releasing) { await releasing; return; }
  if (!loading) return;
  try { await loading; } catch { return; }
  loading = null;
  releasing = (engine?.unload?.() || Promise.resolve()).catch(() => {}).finally(() => { releasing = null; });
  await releasing;
  setModelState('cached');
}

async function runMedia(call, ctx) {
  mediaUi = { li: ctx.li, signal: ctx.signal };
  try {
    const r = await media.run(call, { signal: ctx.signal, chat: chat?.id || null, lang, onProgress: ctx.progress });
    for (const k of ['prompt', 'text', 'image']) if (r.result?.[k] != null) ctx.summary[k] = r.result[k];
    return r;
  } finally { mediaUi = null; paintLibCounts(); }
}

// ---------- Gallery and Documents (library.js) ----------
// Everything Elffuss keeps in this browser, from the menu (and on a phone from the Apps sheet), and from the card of
// what was just made. «Usar en el chat» puts the file above the box as an attachment of the next message.
const lib = createLibrary({
  dialog: $('lib'),
  lang: () => lang,
  use: (rec) => useInChat(rec),
  goTo: (chatId, mediaId) => goToMedia(chatId, mediaId),
  chatTitle: async (id) => (await store.get(id).catch(() => null))?.title || null,
  upload: async (files) => {
    const failed = [];
    for (const f of files) {
      if (!kindOf(f)) { failed.push(f.name); continue; }
      try { await attachFile(f, { base: AI_BASE, chat: null }); } catch (e) { console.warn('[chat] upload', e); failed.push(f.name); }
    }
    paintLibCounts();
    return failed;
  },
  ask: (text) => { closeSide(); ui.input.value = text; autosize(); ui.input.focus(); },
  onChange: () => paintLibCounts(),
});
repaints.add(() => lib.repaint());

// ---------- «Personas» (people/ui.js, 001 people-in-chat F3) ----------
// One's people and the chats with them, sealed end to end through mb.elffuss.com. Only on the official site and its
// preview (pre.elffuss.com, to try it): any other copy (mirror.js) has no mailbox, and on the Central's own computer the identity key would sit on a shared machine (agreed
// with the local-profiles thread, 2026-12-19: the IK lives only on the person's own device).
// Not in Elffuss Kids (/?kids=1, its own app): a child has no person and no Mensajes until Kids F6, and the kids door is
// that app's first screen.
const people = (!mirror || preview) && !seat.local && !kidsApp && typeof indexedDB !== 'undefined' ? createPeopleUi({
  dialog: $('people'),
  lang: () => lang,
  input: ui.input,
  form: ui.form,
  unread: (n) => {
    for (const b of document.querySelectorAll('[data-people-unread]')) { b.hidden = !n; b.textContent = n > 99 ? '99+' : String(n); }
    for (const d of document.querySelectorAll('[data-people-dot]')) d.hidden = !n;
  },
  clear: closeLinkSheet,
}) : null;
if (people) {
  for (const b of document.querySelectorAll('[data-open-people]')) {
    b.hidden = false;
    b.addEventListener('click', () => { closeSide(); people.open(); });
  }
  const person = document.querySelector('#att-menu [data-att="person"]');
  if (person) person.hidden = false;
  // An invitation link (https://elffuss.com/i#…): the secret is in the fragment, which never reaches a server; it
  // leaves the address bar at once, so a bookmark or the history never keeps it.
  if (location.pathname === '/i' && location.hash.length > 1) {
    const text = `${location.origin}/i${location.hash}`;
    history.replaceState(history.state, '', '/');
    people.invitation(text);
  } else if (new URLSearchParams(location.search).has('personas')) {
    // the notice of a new message (people/sw.js) opens here
    const u = new URL(location.href);
    u.searchParams.delete('personas');
    history.replaceState(history.state, '', u.pathname + u.search + u.hash);
    people.open();
  } else people.firstRun();
  people.ready();
  // no Central on this device: those who were told of one hear that there is none
  if (!linkLoading) people.core.useCentral(null);
}

/** The number of things in each tab, where an entry shows it (data-lib-count; the sheet's tabs count on their own). */
async function paintLibCounts() {
  const nodes = document.querySelectorAll('[data-lib-count]');
  if (!nodes.length) return;
  const n = await lib.counts().catch(() => null);
  for (const node of nodes) node.textContent = n?.[node.dataset.libCount] ? String(n[node.dataset.libCount]) : '';
}

/** A kept file above the box, as an attachment of the next message; it stays where it was kept (reused). */
async function useInChat(head) {
  const rec = await getMedia(head?.id);
  if (!rec) return;
  if (pending.some((p) => p.rec?.id === rec.id)) { ui.input.focus(); return; }
  const a = { ...attachmentOf(rec), reused: true };
  pending.push({ file: { name: rec.name || rec.id }, rec: a, error: null });
  closeSide();
  paintChips();
  autosize();
  leaveForChat(rec.id);
  ui.input.focus();
}

// ---------- Back to the picture ----------
// The owner, 19-dic: «si le doy a usar una imagen y me abre el chat, el volver me debería de volver a la imagen», with «un
// volver arriba chiquitito antes del menú». After «Usar» in the viewer, a small «‹ Volver» at the start of the top bar,
// and the browser's back (or the gesture) open that picture again, where it was.
let backTo = null, backMark = 0;
function paintBackTo() { const b = $('back-to-media'); if (b) b.hidden = !backTo; }
// One entry in the history for it, whatever was used before: a second «Usar» replaces the first's entry, so «back» is
// always the picture of now (marked, so an entry left from before is not taken for it).
function leaveForChat(id) {
  backTo = id;
  paintBackTo();
  const mark = ++backMark;
  try {
    const st = { ...(history.state || {}), libBack: mark };
    if (history.state?.libBack) history.replaceState(st, ''); else history.pushState(st, '');
  } catch { /* the button still works */ }
}
function backToMedia() {
  const id = backTo;
  backTo = null;
  paintBackTo();
  if (id) lib.open('gallery', id).catch(() => {});
}
addEventListener('popstate', () => { if (backTo && history.state?.libBack !== backMark) backToMedia(); });

/** The conversation a file belongs to, scrolled to where it is shown. */
async function goToMedia(chatId, mediaId) {
  closeSide();
  await openChat(chatId);
  const node = ui.thread.querySelector(`[data-media="${CSS.escape(mediaId)}"]`);
  if (!node) return;
  node.scrollIntoView({ block: 'center' });
  node.classList.add('is-found');
  setTimeout(() => node.classList.remove('is-found'), 1800);
}

function openLib(which, from) {
  closeSide();
  if (ui.sheet?.open) ui.sheet.close();
  lib.open(which).catch((e) => console.warn('[chat] library', e));
  void from;
}

// The «Crear como app» button of a page shown as code (see runTurn): builds it as app.create would, in that message.
async function makeOfferedApp(li, m) {
  const html = /```html\n([\s\S]*?)\n```/.exec(m.content || '')?.[1] || '';
  if (!html.trim() || turn) return;
  const mine = chat;
  const call = { tool: 'app.create', args: { name: m.offerApp?.name || '', html } };
  const summary = callSummary(call);
  const ctl = new AbortController();
  const ctx = { userText: '', summary, memory: null, signal: ctl.signal, li, progress: () => {},
    ask: (scope, detail) => requirePerm(scope, detail, li, ctl.signal), askMemory: async () => null };
  const res = await runTool(call, ctx);
  delete m.offerApp;
  const step = { role: 'assistant', content: '', thinking: '', call: summary, result: res.result };
  const card = appendBot();
  paintBot(card, step);
  paintBot(li, m);
  if (mine) {
    mine.messages.push(step, { role: 'user', content: `[result app.create]\n${res.text}`, meta: 'result' });
    mine.updated = Date.now();
    await store.put(mine);
  }
}

// The download question of a media model, the chat's own download plate: what, how much, and two buttons.
function mediaGate(li, q, signal) {
  voice?.attention();
  return new Promise((resolve, reject) => {
    const box = el('div', 'gate media-gate');
    box.setAttribute('role', 'group');
    const paint = () => {
      box.textContent = '';
      const h = el('h2', null, t('mgTitle')[q.kind] || t('mgTitle').image);
      const p = el('p', null, q.kind === 'vision' ? t('mgBodyVision') : t('mgBody'));
      const size = el('p', 'size');
      size.append(el('b', null, formatBytes(q.bytes, lang)), el('span', null, t('bytes', num(q.bytes))));
      const yes = el('button', 'btn'); yes.type = 'button'; yes.dataset.mediaYes = '';
      yes.innerHTML = svg('i-down');
      yes.append(document.createTextNode(q.kind === 'voice' ? t('gateBtn', formatBytes(q.bytes, lang)) : q.kind === 'vision' ? t('mgBtnVision', formatBytes(q.bytes, lang)) : t('mgBtn', formatBytes(q.bytes, lang))));
      const no = el('button', 'mini-btn ask-no', t('mgNo')); no.type = 'button'; no.dataset.mediaNo = '';
      yes.addEventListener('click', () => finish(true), { once: true });
      no.addEventListener('click', () => finish(false), { once: true });
      const row = el('div', 'ask-row'); row.append(yes, no);
      box.append(h, p, size, row);
      box.setAttribute('aria-label', h.textContent);
    };
    const finish = (ok) => { repaints.delete(paint); box.remove(); resolve(ok); };
    live(paint);
    li.append(box);
    scrollEnd(true);
    box.querySelector('.btn').focus({ preventScroll: true });
    signal?.addEventListener('abort', () => { repaints.delete(paint); box.remove(); reject(Object.assign(new Error('stopped'), { name: 'AbortError' })); }, { once: true });
  });
}

// The progress of a media task, painted into its card without repainting the rest of it.
function paintMediaProgress(li, p) {
  const card = li.querySelector('.tool-card.card-media');
  if (!card) return;
  const line = card.querySelector('.tc-progress');
  const meter = card.querySelector('.meter');
  if (line) line.textContent = p.text;
  // A story video: its keyframes appear as they are made, small, in order; the shots that follow light them up.
  const st = p.story;
  if (st && (st.stage === 'keyframe' || st.stage === 'clip')) {
    let strip = card.querySelector('.tc-story');
    if (!strip) { strip = el('div', 'tc-story'); strip.setAttribute('aria-hidden', 'true'); (meter || line || card).after(strip); }
    if (st.stage === 'keyframe' && st.done && st.image?.rgba && !strip.querySelector(`[data-k="${st.index}"]`)) {
      const c = document.createElement('canvas');
      c.dataset.k = String(st.index);
      const w = 96, h = Math.max(1, Math.round((96 * st.image.height) / st.image.width));
      c.width = w; c.height = h;
      try {
        const src = new ImageData(new Uint8ClampedArray(st.image.rgba), st.image.width, st.image.height);
        createImageBitmap(src).then((bm) => { c.getContext('2d').drawImage(bm, 0, 0, w, h); bm.close?.(); }).catch(() => {});
      } catch { /* a picture this browser cannot draw: the strip goes on without it */ }
      const kids = [...strip.children];
      const after = kids.find((x) => Number(x.dataset.k) > st.index);
      strip.insertBefore(c, after || null);
    }
    if (st.stage === 'clip') for (const k of strip.children) k.classList.toggle('is-shot', Number(k.dataset.k) <= st.index + (st.done ? 1 : 0));
  }
  if (meter) {
    meter.classList.toggle('is-busy', p.pct == null);
    meter.querySelector('i').style.width = (p.pct ?? 0) + '%';
    if (p.pct == null) meter.removeAttribute('aria-valuenow'); else meter.setAttribute('aria-valuenow', String(p.pct));
  }
}

function paintMediaCard(li, card, body, m, r, c) {
  const kind = mediaKindOf(c.tool) || 'image';
  card.classList.add('card-media');
  card.insertAdjacentHTML('afterbegin', svg(kind === 'image' ? 'i-image' : kind === 'audio' ? 'i-audio' : 'i-video', 'ic tc-ic'));
  const what = c.prompt || c.text || '';
  if (r.pending) {
    body.append(el('span', 'tc-kicker', t('mediaMaking')[kind]));
    if (what) body.append(el('b', 'tc-title', what));
    const line = el('span', 'tc-line tc-progress', m.live?.text || '');
    line.setAttribute('aria-live', 'polite');
    const meter = el('div', 'meter is-busy');
    meter.setAttribute('role', 'progressbar'); meter.setAttribute('aria-valuemin', '0'); meter.setAttribute('aria-valuemax', '100');
    meter.append(el('i'));
    body.append(line, meter);
    card.append(body);
    const acts = el('div', 'tc-actions');
    const stop = el('button', 'mini-btn', t('mediaStop')); stop.type = 'button'; stop.dataset.mediaStop = '';
    stop.addEventListener('click', () => stopTurn());
    acts.append(stop);
    card.append(acts);
    if (m.live) paintMediaProgress(li, m.live);
    return;
  }
  if (r.media) {
    body.append(el('span', 'tc-kicker', `${t('mediaKind')[r.media.kind] || ''} · ${r.media.id}`));
    // Made from another picture: which one, small.
    const from = c.tool === 'image.generate' ? (c.image || r.image) : c.tool === 'video.generate' ? (c.start || c.end) : null;
    if (from) {
      const f = el('span', 'tc-from');
      f.append(document.createTextNode(t('madeFrom') + ' '));
      const im = mediaElement('image', from, from);
      im.classList.add('tc-from-img');
      f.append(im, document.createTextNode(' ' + from));
      body.append(f);
    }
    if (what) body.append(el('b', 'tc-title', what));
    body.append(el('span', 'tc-line', r.media.central ? t('mediaHereCentral') : t('mediaHere')));
    card.append(body);
    const acts = el('div', 'tc-actions');
    const a = el('a', 'mini-btn tc-download');
    a.innerHTML = svg('i-down');
    a.append(document.createTextNode(t('mediaDownload')));
    a.download = downloadName(r.media);
    acts.append(a);
    // Where it is kept from now on: the Gallery, open on it (library.js).
    const g = el('button', 'mini-btn tc-gallery');
    g.type = 'button';
    g.innerHTML = svg('i-image');
    g.append(document.createTextNode(t('mediaGallery')));
    g.addEventListener('click', () => lib.open('gallery', r.media.id));
    acts.append(g);
    card.append(acts);
    const fig = el('figure', 'tc-media');
    fig.append(mediaElement(r.media.kind, r.media.id, what));
    card.append(fig);
    card.dataset.media = r.media.id;
    mediaUrl(r.media.id).then((u) => { if (u) a.href = u; else a.remove(); }).catch(() => {});
    return;
  }
  if (r.read) {
    // Its text read (image.markdown): how much, in a short card; the text itself is the model's to quote.
    body.append(el('span', 'tc-kicker', `${t('mediaRead')} · ${c.image || r.image || ''}`));
    body.append(el('span', 'tc-line', r.read.lines ? t('mediaReadLines', r.read.lines, r.read.lowConfidence) : t('mediaReadNone')));
    if (r.read.doc) body.append(el('span', 'tc-line', t('mediaReadDoc', r.read.doc)));
    card.append(body);
    return;
  }
  if (r.described) {
    // Looked at again (image.describe): what the model read, in a short card, not an error.
    body.append(el('span', 'tc-kicker', `${t('mediaLooked')} · ${c.image || r.image || ''}`));
    body.append(el('span', 'tc-line', [r.described.caption, r.described.text && `«${r.described.text}»`].filter(Boolean).join(' ').slice(0, 300)));
    card.append(body);
    return;
  }
  if (r.denied) {
    // The download was not agreed: say what it takes, and offer to do it now (the same call, already agreed).
    const verb = t('mediaVerb')[c.tool] || t('mediaVerb')['image.generate'];
    body.append(el('span', 'tc-kicker', t('mediaKind')[kind] || ''));
    if (what) body.append(el('b', 'tc-title', what));
    body.append(el('span', 'tc-line', r.need ? t('mediaNeed', verb, formatBytes(r.need, lang)) : t('mediaDenied')));
    card.append(body);
    const acts = el('div', 'tc-actions');
    const b = el('button', 'mini-btn', t('mediaNeedBtn', verb)); b.type = 'button'; b.dataset.mediaRetry = '';
    b.addEventListener('click', () => retryMedia(li, m), { once: true });
    acts.append(b);
    card.append(acts);
    return;
  }
  card.classList.add('is-error');
  body.append(el('span', 'tc-kicker', r.cannot ? t('mediaCannot') : t('toolFailed')));
  if (what) body.append(el('b', 'tc-title', what));
  body.append(el('span', 'tc-line', r.error || ''));
  card.append(body);
}

// «Descargar y animarla» on a card whose download was not agreed: the same call again, the download already agreed,
// in the same card. The card is the answer, as it would have been.
async function retryMedia(li, m) {
  if (turn || !m?.call) return;
  const mine = chat;
  const args = Object.fromEntries(['prompt', 'text', 'image', 'start', 'end', 'seconds', 'strength'].filter((k) => m.call[k] != null).map((k) => [k, m.call[k]]));
  const ctl = new AbortController();
  turn = { ctl, chatId: mine?.id };
  setBusy(true);
  m.result = { pending: true };
  paintBot(li, m);
  preApproved = true;
  try {
    const ctx = { li, signal: ctl.signal, summary: m.call, progress: (p) => { m.live = p; paintMediaProgress(li, p); } };
    const res = await runMedia({ tool: m.call.tool, args }, ctx);
    m.result = res.result;
  } catch (e) {
    m.result = { ...m.call, error: ctl.signal.aborted ? t('stopped') : String(e?.message || e) };
  } finally {
    preApproved = false;
    delete m.live;
    turn = null;
    setBusy(false);
    paintBot(li, m);
    if (mine) { mine.updated = Date.now(); await store.put(mine).catch(() => {}); }
  }
}

// The live state for the model, read from Claw's storage on every step, as Claw's snapshot() does: the apps and the
// app open in the panel. A storage that does not answer is said as such. The memory block is asked once per turn.
async function liveContext() {
  const apps = await bridge.call('apps.list').then((l) => l.sort((x, y) => y.created - x.created), () => null);
  return { apps, open: panel.openName() };
}

// The conversation as the model reads it. Only the newest HTML of each app is sent whole; earlier versions of the
// same app are replaced by a short line, so a few rounds of changes do not fill the context with old pages.
//
// What memory.list returned is read only by the steps of the turn that asked for it (`live`, kept outside the chat's
// record): the chat stores a placeholder, so facts never sit in the chat's own database, and a fact forgotten later,
// or a chat switched to «Sin memoria», does not bring it back. Lists stored by older builds are replaced the same way.
const LIST_RESULT = '[result memory.list]';
// Each turn's live context block (date, apps, the memory relevant to it), made once when the turn starts and put back
// in the same place, just before its visitor's message, on every later step and turn of this visit, so the prompt
// only grows at its end (see «The context of a step»). Kept in this page only, never in the chat's record. Anything
// that changes what the memory may say (a fact forgotten, the panel closed, «No memory» switched) clears it: old
// blocks must not bring a forgotten fact back. It then costs one full read.
let turnCtx = new WeakMap();
function forgetTurnCtx() { turnCtx = new WeakMap(); }
function modelHistory(c, live = null) {
  const latest = new Map();
  c.messages.forEach((m, i) => { if (m.call?.tool === 'app.create' && m.call.name) latest.set(m.call.name, i); });
  const out = [];
  c.messages.forEach((m, i) => {
    if ((!m.content || !m.content.trim()) && !m.context) return;
    if (m.note === 'cutCentral' || m.note === 'cutCentralHere') return; // the Central's half answer: not history
    let content = live?.get(m) ?? m.content;
    // What the user attached: the documents' text and the media ids, read with the message, never shown in its bubble.
    if (m.context) content = content && content.trim() ? `${m.context}\n\n${content}` : `${m.context}\n\n${t('attached')}`;
    if (m.meta === 'result' && !live?.has(m) && content.startsWith(LIST_RESULT)) content = `${LIST_RESULT}\n${t('listKept')}`;
    if (m.call?.tool === 'app.create' && latest.get(m.call.name) !== i) {
      content = '```tool\n' + JSON.stringify({ tool: 'app.create', args: { name: m.call.name, html: '(an earlier version, replaced later)' } }) + '\n```';
    }
    if (turnCtx.has(m)) out.push({ role: 'user', content: turnCtx.get(m) });
    out.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content });
  });
  return out;
}

// Waits for `p` unless the turn is stopped first (Claw's hastaQueParen): a tool waiting on a permission or on the
// storage must not keep a stopped turn hanging.
function untilStopped(p, signal) {
  return new Promise((resolve, reject) => {
    const stop = () => reject(Object.assign(new Error('stopped'), { name: 'AbortError' }));
    if (signal.aborted) { stop(); return; }
    signal.addEventListener('abort', stop, { once: true });
    Promise.resolve(p).then((v) => { signal.removeEventListener('abort', stop); resolve(v); },
      (e) => { signal.removeEventListener('abort', stop); reject(e); });
  });
}

// ---------- Your apps (sidebar) ----------
let minePainting = null;
function paintMine() {
  if (minePainting) return minePainting;
  minePainting = (async () => {
    const listEl = $('mine-list'); const note = $('mine-note'); const mem = $('mem-link');
    let apps = null, facts = null;
    try { apps = (await bridge.call('apps.list')).sort((x, y) => y.created - x.created); } catch { /* down */ }
    try { facts = (await memory.load()) ? await memory.count() : null; } catch { /* down */ }
    listEl.textContent = '';
    const shown = apps ? apps.slice(0, 4) : [];
    $('mine-count').textContent = apps?.length ? String(apps.length) : '';
    for (const a of shown) {
      const li = el('li', 'mine-item');
      if (panel.openName() === a.name) li.setAttribute('aria-current', 'true');
      const b = el('button', 'mine-open');
      b.type = 'button';
      b.innerHTML = svg('i-window');
      b.append(el('span', null, a.name));
      b.addEventListener('click', () => { openApp(a.name, null, b); closeSide(); });
      li.append(b);
      listEl.append(li);
    }
    if (apps && apps.length > shown.length && !mirror && !seat.apart()) {
      const more = clawLink(bridge.CLAW + '/#/apps', t('mineMore', apps.length - shown.length));
      more.classList.add('mine-more');
      const li = el('li'); li.append(more); listEl.append(li);
    }
    note.textContent = apps === null ? t('mineDown') : !apps.length ? t('mineEmpty') : '';
    note.hidden = !note.textContent;
    // Shown whenever the memory answers, even empty: the panel is also where the user adds something by hand.
    mem.hidden = facts == null;
    if (facts != null) $('mem-count').textContent = t('memCount', facts);
  })().finally(() => { minePainting = null; });
  return minePainting;
}
repaints.add(() => { paintMine(); });

// ---------- The memory drawer and the «No memory» switch ----------
// The drawer holds the memory panel: the store page itself in a visible frame, so every edit, pin and forget happens
// there through the user's own clicks, and this page never handles the whole list. The frame is made when the drawer
// opens and removed when it closes.
let memOpener = null;
async function openMemory(from) {
  if (!(await memory.load())) return;
  const sheet = $('mem-sheet');
  memOpener = from || document.activeElement;
  const body = $('mem-sheet-body');
  memory.panelFrame(body, { height: narrow() ? '70dvh' : 'min(70dvh, 38rem)' });
  closeSide();
  if (!sheet.open) sheet.showModal();
}
function closeMemory() {
  const sheet = $('mem-sheet');
  if (sheet.open) sheet.close();
}
function onMemoryClosed() {
  forgetTurnCtx();
  $('mem-sheet-body').replaceChildren();
  paintMine();
  memOpener?.focus?.({ preventScroll: true });
  memOpener = null;
}

// «No memory» belongs to a chat: no memory block, no saves, no proposals in it. Before the first message it is held
// for the chat about to start.
let pendingIncognito = false;
const incognito = () => (chat ? !!chat.incognito : pendingIncognito);
// A small icon in the box, not a checkbox under it: the bookmark is memory on; crossed out, this chat neither reads
// nor saves memories. Its label says which, so a screen reader and a long press tell the same.
function paintMemToggle() {
  const btn = $('mem-btn');
  if (!btn) return;
  btn.hidden = !memory.loaded();
  if (btn.hidden) return;
  const off = incognito();
  btn.setAttribute('aria-pressed', String(off));
  btn.classList.toggle('is-off', off);
  const label = (off ? t('memBtnOff') : t('memBtnOn')) + (memDown && !off ? ' · ' + t('memDownBtn') : '');
  btn.setAttribute('aria-label', label);
  btn.title = label;
  btn.classList.toggle('is-down', memDown && !off);
}

// The store not answering is the memory button's state, never a card in the conversation (the owner: a «Memoria no
// disponible ahora · Reintentar» card under «Pensando…» after an ordinary question «queda muy feo»). The button gets a
// small dot and says why; the chat asks the store again on its own, waiting longer each time (2 s up to a minute),
// and the dot goes as soon as it answers. Asked to remember or forget while it is down, the answer says so in one
// line (the memory tools' own result, runTool).
let memDown = false;
let memRetry = null, memRetryWait = 2000;
function setMemDown(down) {
  if (memDown !== down) { memDown = down; paintMemToggle(); }
  clearTimeout(memRetry); memRetry = null;
  if (!down) { memRetryWait = 2000; return; }
  memRetry = setTimeout(async () => {
    memRetry = null;
    const ok = await memory.probe().catch(() => false);
    if (!ok) memRetryWait = Math.min(memRetryWait * 2, 60000);
    setMemDown(!ok);
  }, memRetryWait);
}
$('mem-btn')?.addEventListener('click', () => {
  const on = !incognito();
  if (chat) { chat.incognito = on; save(); } else pendingIncognito = on;
  forgetTurnCtx();
  paintMemToggle();
});
repaints.add(paintMemToggle);

// ---------- The model card and the load progress ----------
function gate(li, signal, { also = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const m = model();
    const box = document.createElement('div');
    box.className = 'gate';
    box.setAttribute('role', 'group');
    const paint = () => {
      box.innerHTML = '';
      const h = document.createElement('h2'); h.textContent = t('gateTitle');
      const p = document.createElement('p'); p.textContent = t('gateBody', m.label);
      const size = document.createElement('p'); size.className = 'size';
      const big = document.createElement('b'); big.textContent = gb(m.bytes + also);
      const exact = document.createElement('span'); exact.textContent = t('bytes', num(m.bytes + also)) + ' · ' + m.label;
      size.append(big, exact);
      const alsoP = also > 0 ? document.createElement('p') : null;
      if (alsoP) { alsoP.className = 'gate-also'; alsoP.textContent = t('gateAlso', mb(also)); }
      const btn = document.createElement('button');
      btn.type = 'button'; btn.className = 'btn'; btn.dataset.download = '';
      btn.innerHTML = '<svg class="ic" aria-hidden="true"><use href="#i-down"/></svg>';
      btn.append(document.createTextNode(t('gateBtn', gb(m.bytes + also))));
      // On an iPhone or iPad tab the install screen first; «I will install it» leaves the card as it is.
      btn.addEventListener('click', async () => {
        if (btn.disabled) return;
        btn.disabled = true;
        const go = await installGate();
        btn.disabled = false;
        if (!go || !box.isConnected) return;
        repaints.delete(paint); box.remove(); resolve();
      });
      box.append(h, p, size, ...(alsoP ? [alsoP] : []), btn);
      box.setAttribute('aria-label', t('gateTitle'));
    };
    live(paint);
    li.append(box);
    scrollEnd(true);
    box.querySelector('button').focus({ preventScroll: true });
    signal.addEventListener('abort', () => { repaints.delete(paint); box.remove(); reject(Object.assign(new Error('stopped'), { name: 'AbortError' })); }, { once: true });
  });
}

// While the model comes in, the box explains what is happening. Two steps, in this order: download, then load onto
// the graphics card. The mosaic is the model: a cell turns grey when its share of the bytes has arrived and ink when
// it is on the graphics card, driven by the real progress, never by a timer. Under it, five lines say what this is.
const CELLS = 144;
const SLIDE_MS = 6500;
const DOWN_KEYS = new Set(['downloading', 'downloadingPct']);
const reduceMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

function progressBox(li) {
  const m = model();
  const cached = modelState === 'cached';
  const box = document.createElement('div');
  box.className = 'loadbox';
  box.innerHTML = '<ol class="lb-steps"><li data-step="down"><span class="lb-n">1</span><span class="lb-l"></span></li>'
    + '<li data-step="load"><span class="lb-n">2</span><span class="lb-l"></span></li></ol>'
    + '<div class="lb-mosaic is-busy" aria-hidden="true"></div><div class="lb-story"></div><div class="lb-dots" aria-hidden="true"></div>'
    + '<div class="meter is-busy" role="progressbar" aria-valuemin="0" aria-valuemax="100"><i></i></div><p class="progress-text" aria-live="polite"></p>';
  li.append(box);
  const $$ = (s) => box.querySelector(s);
  const meter = $$('.meter'); const bar = meter.querySelector('i'); const text = $$('.progress-text');
  const mosaic = $$('.lb-mosaic'); const story = $$('.lb-story'); const dots = $$('.lb-dots');
  const stepDown = $$('[data-step="down"]'); const stepLoad = $$('[data-step="load"]');

  // The cells fill in a scattered but fixed order, the way tensors land all over the file rather than front to back.
  // Each knows its place on the diagonal of the 24-column grid, for the waves.
  const rank = Array.from({ length: CELLS }, (_, i) => i);
  for (let i = CELLS - 1, s = 7; i > 0; i--) { s = (s * 1103515245 + 12345) % 2147483648; const j = s % (i + 1); [rank[i], rank[j]] = [rank[j], rank[i]]; }
  const cells = rank.map((r, i) => {
    const c = document.createElement('i');
    c.style.setProperty('--d', (i % 24) + Math.floor(i / 24));
    mosaic.append(c);
    return { el: c, rank: r, s: '' };
  });

  let phase = cached ? 'load' : 'down';     // down | load | done
  let down = cached ? 100 : 0, up = 0;      // per cent of the bytes here, and on the graphics card
  let last = { key: cached ? 'fromDisk' : 'starting', args: [], pct: null };
  let slide = 0;
  let net = false;                          // read from the network because the browser could not save it
  // Why it could not be saved: the store says so in the engine's console warning, and nowhere else.
  let why = '';
  const warn = console.warn;
  console.warn = (...a) => { const w = a.map(String).join(' '); if (/almacén|store|quota|cuota|No cabe/i.test(w)) why = w; warn.apply(console, a); };

  const paint = () => {
    text.textContent = t(last.key, ...last.args);
    meter.setAttribute('aria-label', text.textContent);
    if (last.pct == null) { meter.classList.add('is-busy'); meter.removeAttribute('aria-valuenow'); }
    else { meter.classList.remove('is-busy'); bar.style.width = last.pct + '%'; meter.setAttribute('aria-valuenow', String(last.pct)); }
    stepDown.dataset.state = net ? 'warn' : phase === 'down' ? 'on' : 'done';
    stepDown.querySelector('.lb-l').textContent = t(net ? 'lbNotSaved' : cached ? 'lbHere' : 'lbDownload');
    stepLoad.dataset.state = phase === 'down' ? '' : phase === 'load' ? 'on' : 'done';
    mosaic.classList.toggle('is-busy', phase === 'down' && down === 0);
    mosaic.classList.toggle('is-ready', phase === 'done');
    const nd = Math.round(down / 100 * CELLS), nu = Math.round(up / 100 * CELLS);
    for (const c of cells) {
      const s = c.rank < nu ? 'g' : c.rank < nd ? 'd' : '';
      if (s !== c.s) { c.s = s; c.el.dataset.s = s; }
    }
  };
  const showSlide = () => {
    story.querySelectorAll('.lb-slide').forEach((el, i) => el.classList.toggle('is-on', i === slide));
    dots.querySelectorAll('i').forEach((el, i) => el.classList.toggle('is-on', i === slide));
  };
  const words = () => {
    stepLoad.querySelector('.lb-l').textContent = t('lbLoad');
    const lines = t('story', m?.label || '', gb(m?.bytes || 0), cached);
    story.innerHTML = ''; dots.innerHTML = '';
    for (const [head, body] of lines) {
      const s = document.createElement('div'); s.className = 'lb-slide';
      const h = document.createElement('p'); h.className = 'lb-head'; h.textContent = head;
      const p = document.createElement('p'); p.className = 'lb-body'; p.textContent = body;
      s.append(h, p); story.append(s);
      dots.append(document.createElement('i'));
    }
    showSlide();
    paint();
  };
  live(words);
  // Two frames, so the first line arrives with its wipe instead of already in place.
  requestAnimationFrame(() => requestAnimationFrame(() => box.classList.add('is-live')));
  // The second line talks about the download: once every byte is here it is no longer true, so it drops out.
  const timer = setInterval(() => {
    if (document.hidden) return;
    const n = story.children.length;
    slide = (slide + 1) % n;
    if (slide === 1 && !cached && phase !== 'down') slide = 2 % n;
    showSlide();
  }, SLIDE_MS);

  return {
    set(key, args = [], pct = null) {
      // When the browser could not save the model, the engine reads it from the network piece by piece and puts each
      // piece on the graphics card as it arrives. The percentage it reports is what is on the card, so that is what
      // the box says: loading, and that this copy is not being saved.
      if (key === 'netGpu') {
        net = true; phase = 'load'; key = 'gpuNet';
        if (pct != null) { up = Math.max(up, pct); down = Math.max(down, up); }
      }
      if (DOWN_KEYS.has(key) && pct != null) down = Math.max(down, pct);
      if (key === 'gpu' || key === 'cpu') { phase = 'load'; down = 100; if (pct != null) up = Math.max(up, pct); }
      if (key === 'ready') { phase = 'done'; down = up = 100; }
      last = { key, args, pct };
      paint();
    },
    get net() { return net; },
    get why() { return why; },
    done() {
      repaints.delete(words); clearInterval(timer); console.warn = warn;
      if (reduceMotion()) { box.remove(); return; }
      box.classList.add('is-leaving');
      setTimeout(() => box.remove(), 280);
    },
  };
}

// The engine reports its progress as short Spanish strings (its own log), and the shared store as {loaded, total}.
// They are translated into this page's words here; the engine's text is never shown.
function onEngineProgress(p) {
  const s = progressSink;
  if (!s) return;
  if (p && typeof p === 'object') {
    if (p.total) {
      const pct = Math.min(100, Math.floor((p.loaded / p.total) * 100));
      s.set('downloading', [mb(p.loaded), mb(p.total), pct], pct);
    }
    return;
  }
  const str = String(p || '');
  const pct = (str.match(/(\d+)\s*%/) || [])[1];
  const n = pct == null ? null : Math.min(100, +pct);
  let mm;
  if (/subiéndolo/i.test(str)) s.set('netGpu', [n ?? 0], n);
  else if (/Subiendo/i.test(str)) s.set('gpu', [n ?? 0], n);
  else if ((mm = str.match(/(\d+)\/(\d+) MB/))) s.set('downloading', [mb(+mm[1] * 1048576), mb(+mm[2] * 1048576), n ?? 0], n);
  else if (/Descargando el modelo/i.test(str)) s.set('downloadingPct', [n ?? 0], n);
  else if (/disco|Recuperando/i.test(str)) s.set('fromDisk', [], null);
  else if (/índice/i.test(str)) s.set('index', [], null);
  else if (/en la CPU/i.test(str)) s.set('cpu', [n ?? 0], n);
  else if (/GPU/i.test(str)) s.set('starting', [], null);
  else if (/listo/i.test(str)) s.set('ready', [], 100);
}

// Said once, before the answer, when the model was read from the network instead of saved: otherwise the next visit
// downloads it again and nothing on the page says why.
async function notSavedNote(li, why) {
  let free = null;
  try { const e = await navigator.storage.estimate(); if (e.quota) free = Math.max(0, e.quota - (e.usage || 0)); } catch { /* unknown */ }
  const m = model();
  const space = /quota|cuota|No cabe|espacio|sitio/i.test(why) || (free != null && m && free < m.bytes * 1.1);
  // Its own item in the thread, before the answer: the answer's message is repainted whole while it is written.
  const item = document.createElement('li');
  item.className = 'msg msg-note';
  const p = document.createElement('p');
  p.className = 'note note-warn';
  item.append(p);
  live(() => { p.textContent = space ? t('notSavedSpace', free != null ? gb(free) : '') : t('notSaved'); });
  li.before(item);
}

// The Central said no (its limit, a pause its owner put, its owner's hours: central-no.js): a calm line of its own in
// the thread, before the answer this device writes instead. Once per words on this page: a later turn that tries the
// Central again and hears the same no goes on here without saying it twice.
const centralSaid = new Set();
function centralNote(li, text) {
  if (centralSaid.has(text)) return;
  centralSaid.add(text);
  const item = document.createElement('li');
  item.className = 'msg msg-note';
  const p = document.createElement('p');
  p.className = 'note';
  p.setAttribute('role', 'status');
  p.textContent = text;
  item.append(p);
  li.before(item);
}

// A tab that stays hidden without answering lets the model go: on the processor it holds more than a gigabyte of
// memory and a pool of threads, on the graphics card the same in video memory, and the visitor is doing something
// else. The next message loads it again from this browser's store, with nothing to download. A turn that is running
// when the tab hides is left to finish; nothing is kept awake on purpose.
const RELEASE_HIDDEN_MS = { cpu: 3 * 60_000, gpu: 10 * 60_000 };
let releaseTimer = null;
let releasing = null;               // the unload in flight; a load waits for it
function watchHidden() {
  clearTimeout(releaseTimer);
  releaseTimer = null;
  if (!document.hidden || !loading) return;
  releaseTimer = setTimeout(async () => {
    const idle = () => document.hidden && !turn && loading;
    if (!idle()) return;
    try { await loading; } catch { return; }
    if (!idle()) return;
    loading = null;
    releasing = engine.unload().catch(() => {}).finally(() => { releasing = null; });
    await releasing;
    console.info('[chat] model released: the tab was hidden and idle');
    setModelState((await isCached()) ? 'cached' : 'missing');
  }, device.cpu ? RELEASE_HIDDEN_MS.cpu : RELEASE_HIDDEN_MS.gpu);
}
document.addEventListener('visibilitychange', watchHidden);

// The chat model downloaded into this browser's store without loading it (the voice mode's batch, a first message
// with photos on a phone): the engine's own store (js/runtime/model-store.js, the shared store first), the same file
// the engine reads later. After it the model counts as here: no download question, and a computer loads it at once.
let prefetching = null;
function prefetchChatModel(onProgress = () => {}) {
  if (modelState !== 'missing') return Promise.resolve();
  prefetching ||= (async () => {
    const prov = await import('./js/engine/provider.js');
    if (prov.prefetch) await prov.prefetch(onProgress);
    else {
      const url = modelUrl();
      if (!url) throw new Error('this model has no single file to download ahead');
      const { getModelParts } = await import('./js/runtime/model-store.js');
      if (!(await getModelParts(url, onProgress))) throw new Error('the model could not be stored');
    }
    voiceGateOk = true;
    setModelState('cached');
    if (!narrow() && !matchMedia('(pointer: coarse)').matches) loadEngine().catch(() => {});
  })().finally(() => { prefetching = null; });
  return prefetching;
}

function loadEngine() {
  if (!loading) {
    setModelState('loading');
    loading = (async () => {
      if (releasing) await releasing;
      engine = engine || await import('./js/engine/provider.js');
      if (device.cpu) globalThis.__ELFFUSS_CPU = true;
      engine.configure(device.id);
      await engine.load(onEngineProgress);
    })().then(() => setModelState('ready'), (e) => { loading = null; isCached().then((c) => setModelState(c ? 'cached' : 'missing')); throw e; });
  }
  return loading;
}

function friendly(e) {
  if (e?.key) return e.key;
  const s = String(e?.message || e);
  if (/otra pestaña/i.test(s)) return 'errTab';
  if (/espacio|Failed to fetch|NetworkError|quota|cuota|No cabe|se cortó/i.test(s)) return 'errSpace';
  if (/perdido la GPU|no está cargado/i.test(s)) return 'errLost';
  if (/binding|buffers lo bastante/i.test(s)) return 'errBinding';
  if (/WebGPU|adaptador/i.test(s)) return 'errGpu';
  if (/memoria|out-of-memory/i.test(s)) return 'errMemory';
  return 'errGeneric';
}

function showError(li, e, retry) {
  const box = document.createElement('div');
  box.className = 'err';
  const key = friendly(e);
  const paint = () => {
    box.innerHTML = '';
    const b = document.createElement('b'); b.textContent = t(key);
    const d = document.createElement('details');
    const sm = document.createElement('summary'); sm.textContent = t('details');
    const pre = document.createElement('div'); pre.textContent = String(e?.message || e);
    d.append(sm, pre);
    box.append(b, d);
    if (retry) {
      const r = document.createElement('button'); r.type = 'button'; r.className = 'mini-btn'; r.textContent = t('retry');
      r.addEventListener('click', () => { repaints.delete(paint); box.remove(); retry(); }, { once: true });
      box.append(document.createElement('br'), r);
    }
  };
  live(paint);
  li.append(box);
  scrollEnd(true);
}

// ---------- A turn ----------
function setBusy(on, generating = false) {
  if (on) feedback.pauseAll();         // a rating box still counting waits for «Send now» while the thread moves
  ui.send.hidden = generating;
  ui.stop.hidden = !generating;
  ui.send.disabled = on || !canSend();
  if (generating) ui.stop.focus({ preventScroll: true });
  paintReport();
}

// Stops the running turn: the engine's own stop, through its signal. Resolves once the turn has let go.
async function stopTurn() {
  if (!turn) return;
  const done = turn.done;
  turn.ctl.abort();
  try { await done; } catch { /* the turn reports its own end */ }
}

const split = (raw) => {
  const i = raw.lastIndexOf('</think>');
  const clean = (s) => s.replace(/<\/?think>/g, '');
  return i < 0 ? { thinking: clean(raw), content: '' } : { thinking: clean(raw.slice(0, i)), content: clean(raw.slice(i + 8)).replace(/^\s+/, '') };
};

// `typed`: the user wrote this in the box (not pasted or dropped, not a button's text, not over the typed limit). Only
// typed messages can ground a memory: the store refuses a save whose fact is not in what the user typed.
const TYPED_MAX = 1500;
async function send(text, { typed = false, attach = [] } = {}) {
  await detected;
  if (turn || !device.ok) return;
  if (!chat) {
    chat = { id: newId(), title: titleOf(text || attach.map((a) => a.name).join(', ')), created: Date.now(), updated: Date.now(), messages: [] };
    if (pendingIncognito) chat.incognito = true;
    pendingIncognito = false;
    try { localStorage.setItem(CURRENT, chat.id); } catch { /* — */ }
  }
  // Attachments: what the card shows is kept with the message; what the model reads (a document's text, a photo's id)
  // goes in `context`, never in the bubble.
  const kept = attach.map((a) => ({ id: a.id, kind: a.kind, name: a.name, mime: a.mime, source: a.source,
    meta: { ...(a.meta || {}), ...(a.kind === 'doc' ? { pages: a.pages, chars: a.chars, truncated: a.truncated, read: a.excerpt?.length || 0 } : {}) } }));
  const context = attach.map((a) => (a.kind === 'doc' ? docContext(a, lang) : mediaContext(a, lang))).join('\n\n');
  // A file taken from the Gallery or Your documents (reused) stays where it was: deleting this chat does not delete it.
  const claim = attach.filter((a) => !a.reused);
  if (claim.length) setMediaChat(claim.map((a) => a.id), chat.id).catch(() => {});
  chat.messages.push({ role: 'user', content: text, ...(typed && text.length <= TYPED_MAX ? { typed: true } : {}),
    ...(kept.length ? { attach: kept, context } : {}) });
  await save();
  ui.main.classList.remove('is-empty');
  for (const c of ui.thread.querySelectorAll('.seen-chips')) c.remove();   // what to do with a picture: only until the next message
  appendUser(text, kept);
  paintList();
  const li = appendBot();
  scrollEnd(true);
  await answer(li);
}

// `reason: false` answers without the reasoning step, for when reasoning used the whole budget (see 'cut'). By
// default the turn reasons or not as the engine's registry says for the model, the same as in Claw and Code.
function answer(li, { reason = null } = {}) {
  const mine = chat;
  const ctl = new AbortController();
  turn = { ctl, chatId: mine.id };
  turn.done = runTurn(li, mine, ctl, reason);
  return turn.done;
}

function retryWithoutReasoning(li, mine, msg) {
  if (turn || chat !== mine) return;
  const i = mine.messages.indexOf(msg);
  if (i >= 0) mine.messages.splice(i, 1);
  li.textContent = '';
  answer(li, { reason: false });
}

// One turn is Claw's agent loop (web/js/agent.js): the model writes; if what it wrote is a tool call, the tool runs,
// its result goes back to the model as a "[result …]" message, and the model writes again, up to MAX_STEPS. Making
// or opening an app ends the turn, as in Claw: the card and the panel are the answer. Each step is its own message
// in the thread, with its own reasoning.
const MAX_STEPS = 5;

// The reasoning budget of a step, from the speed the engine measured on the last turn (engine.ultimaMedida().genTokS):
// about 4 s of writing (1.5 s when the answer is read aloud), never more than the fixed caps of before (512 on the
// first step, 256 after), which are also what it gets while nothing has been measured yet (64 in a voice turn).
const THINK_SECONDS = { text: 4, voice: 1.5 };
function thinkBudget(step, voiceTurn) {
  const cap = step === 0 ? 512 : 256;
  const tps = engine?.ultimaMedida?.()?.genTokS;
  if (!(tps > 0)) return voiceTurn ? 64 : cap;
  return Math.max(0, Math.min(cap, Math.round(tps * (voiceTurn ? THINK_SECONDS.voice : THINK_SECONDS.text))));
}

// ---------- Guards: a turn never hangs in silence ----------
// The owner, on a phone, asking for a place nearby: «antes de terminar se ha quedado colgado y no ha seguido».
// Each piece that can wait has its own limit, and every limit ends in something the visitor can read:
//   · a web tool call: WEB_TOOL_MS, whatever its requests do (web-research.js already ends its own at 40 s with what
//     it has); past it, the model reads that the search was cut short
//   · a model step: STALL_MS without a new token and without reading progress → the step is given up, the turn closes
//     with what it found (or says the model stopped, with «Try again»), and an engine that does not let go is reloaded
//   · the turn: after TURN_MS of visible time no new web call starts; the turn closes with what it found
//   · the context: before each step the prompt is measured against the model's real context (see fitTurn)
// Time with the tab hidden does not count: a phone pauses the page, the network and the graphics card there.
// The local tests (tests/chat-guards.mjs) shorten them through globalThis.__chatGuards; the site never sets it.
const guard = (key, gpu, cpu = gpu) => { const g = globalThis.__chatGuards?.[key]; return g != null ? g : device.cpu ? cpu : gpu; };
const WEB_TOOL_MS = () => guard('webToolMs', 45_000);
const STALL_MS = () => guard('stallMs', 120_000, 300_000);
// A step on the Central with nothing from it (no word, no reading progress) for this long says so in the message, with
// «Parar» at hand; the watchdog above still decides when to give it up. The owner's phone stayed silent while his Central's
// tab was hidden and its engine waited for a frame (fixed in the engine 20c16f5; the chat still says it).
const CENTRAL_QUIET_MS = () => guard('centralQuietMs', 15_000);
const TURN_MS = () => guard('turnMs', 5 * 60_000, 12 * 60_000);

// The visible time since a moment, hidden spells left out.
function visibleClock() {
  const t0 = Date.now();
  let hiddenSince = document.hidden ? t0 : 0, hidden = 0;
  const on = () => {
    if (document.hidden) hiddenSince = Date.now();
    else if (hiddenSince) { hidden += Date.now() - hiddenSince; hiddenSince = 0; }
  };
  document.addEventListener('visibilitychange', on);
  return {
    ms: () => Date.now() - t0 - hidden - (hiddenSince ? Date.now() - hiddenSince : 0),
    stop: () => document.removeEventListener('visibilitychange', on),
  };
}

// A web call with its own limit: past WEB_TOOL_MS its requests are aborted and the model reads that it was cut short.
// The visitor's Stop still stops it at once (ctx.signal).
function boundedTool(call, ctx) {
  if (!String(call.tool).startsWith('web.')) return runTool(call, ctx);
  const tc = new AbortController();
  const relay = () => tc.abort();
  if (ctx.signal.aborted) tc.abort(); else ctx.signal.addEventListener('abort', relay, { once: true });
  let timer = null;
  const work = runTool(call, { ...ctx, signal: tc.signal });
  const late = new Promise((resolve) => {
    timer = setTimeout(() => {
      tc.abort();
      const why = t('webSlowTool');
      const s = callSummary(call);
      resolve({ text: 'ERROR: ' + why, result: { ...(s.query != null ? { query: s.query } : {}), ...(s.url != null ? { url: s.url } : {}), error: why }, slow: true });
    }, WEB_TOOL_MS());
  });
  work.catch(() => {});   // after the limit its rejection (the abort) is nobody's business
  return Promise.race([work, late]).finally(() => { clearTimeout(timer); ctx.signal.removeEventListener('abort', relay); });
}

// A call the chat answers with a word instead of running it (a picture sent alone, a repeat, out of steps): kept in
// what the model reads, so the next step's prompt starts with this one's (see below), but never painted (meta
// 'result', like a tool's answer: shown by nothing).
const unshownCall = (m) => ({ role: 'assistant', content: m.content, thinking: '', meta: 'result' });

// ---------- The context of a step ----------
// Each step's prompt is the previous one plus what happened since, byte for byte, so the engine reads only the new
// part (its level-1 reuse needs the previous prompt to be an EXACT prefix of the new one; any change in the middle
// makes it read everything after the system prompt again). That is why:
//   · the live context block (CONTEXTO AHORA: date, apps, the turn's memory) is made once per turn and stays where it
//     went, just before the visitor's message, for every step of the turn and for every later turn of the visit
//     (turnCtx below); it is never written into the chat's own record, so facts do not sit there
//   · the history goes to the engine as it is (ifFull: 'error'): the engine no longer drops or reorders messages,
//     it says ContextFull, and the chat decides what to shorten
// Measured on elffuss.com before this: only the system prompt was reused, a follow-up on the processor read 3,400
// tokens before its first word, and the fifth step of a search had 119 tokens left and stopped in the middle of a word.
//
// When a step does not fit (the engine's real count when the model is loaded: countTokens; else CHARS_PER_TOKEN,
// cautious against the ~3.5 measured), in this order, each one breaking the reuse once:
//   1. the context blocks of earlier turns go, and their web results become digests (titles, addresses, a line each)
//   2. this step answers without the reasoning block (it has the results; it only has to write)
//   3. the earlier web results of this turn become digests; the newest stays whole
//   4. the earlier turns go, oldest first; this turn must fit on its own
// If this turn alone does not fit, its last step writes the answer from what the web brought, with a prompt of its own and
// the results cut to size (web-answer.js; composing below).
const CHARS_PER_TOKEN = 3;
const ANSWER_ROOM = 900;             // tokens kept free for the answer when the step does not reason
const REASON_ANSWER_ROOM = 2000;     // …and, past its thinking budget, when it does (the longest web answers measured: ~1,800)
const SMALL_CTX = 3072;              // under this, the short instructions (tools.js smallPrompt) and no reasoning
const MSG_OVERHEAD = 6;              // the template's tokens around each message (<|im_start|>role … <|im_end|>)
// A shorter context keeps less for the answer: 512 of a Central's 2,048, which is also the least its engine accepts.
const answerRoom = (ctx) => (ctx >= 4096 ? ANSWER_ROOM : Math.max(512, Math.round(ctx / 4)));
// A step on the Central has the Central's context and tokenizer, not this device's. A Central says how long its model's
// context is (hub.ctx); an older one does not, and measured with this device's 8,192 a turn on Qwen4's 2,048 never fitted:
// the Central refused it, the chat took that for a lost connection and searched again with its own model. So: what the
// Central says; else what its «context full» said (learnCentral, for the visit); else what the older ones load.
const centralSeen = new Map();       // model key -> { ctx, cpt }: context, and characters a token in this chat's prompts
const centralKey = () => link?.status.hub?.models?.[0] || '';
const CENTRAL_CPT = 3.3;             // measured with Qwen4's tokenizer on these prompts, 3.2 (results) to 3.7 (words)
function contextOf(where = 'local') {
  if (where === 'central') {
    const key = centralKey(), said = link?.status.hub?.ctx?.[key];
    if (said > 0) return said;
    return centralSeen.get(key)?.ctx || (/^qwen4-35b-a3b/.test(key) ? 2048 : Math.min(MODELS[key]?.ctx || 8192, 16384));
  }
  const m = model() || {};
  const real = engine?.contextoEfectivo?.() || 0;
  return real || (device.cpu ? Math.min(m.ctx || 4096, 4096) : (m.ctx || 8192));
}
// Tokens of a text: the engine's tokenizer when a model is loaded (cached: the same messages are counted at every
// step), else the cautious estimate.
const tokCache = new Map();
function tokensOf(text) {
  const s = String(text);
  const hit = tokCache.get(s);
  if (hit != null) return hit;
  const n = engine?.countTokens?.(s);
  const v = Number.isFinite(n) ? n : Math.ceil(s.length / CHARS_PER_TOKEN);
  if (Number.isFinite(n)) { if (tokCache.size > 400) tokCache.delete(tokCache.keys().next().value); tokCache.set(s, v); }
  return v;
}
const estTokens = (system, history) => tokensOf(system) + MSG_OVERHEAD + history.reduce((n, x) => n + tokensOf(x.content) + MSG_OVERHEAD, 0);
const charsOf = (system, history) => String(system).length + history.reduce((n, x) => n + String(x.content).length, 0);
const estCentral = (system, history) => Math.ceil(charsOf(system, history) / (centralSeen.get(centralKey())?.cpt || CENTRAL_CPT)) + MSG_OVERHEAD * (history.length + 2);
// The Central refused a step for its size: its own numbers (the context, the prompt's exact tokens) measure the next.
function learnCentral(e, system, history) {
  const words = e.promptTokens - MSG_OVERHEAD * (history.length + 2);
  const cpt = words > 0 ? Math.min(5, Math.max(1.5, charsOf(system, history) / words)) : CENTRAL_CPT;
  centralSeen.set(centralKey(), { ctx: e.contextTokens || contextOf('central'), cpt });
}
// How fast the Central reads, in tokens a second: what the last step measured (the time to its first word), or what is
// known of its model before that. A model that answers well can read slowly: at 50 a second, the usual instructions and a
// web search in full are more than a minute before the first word. With one of those the instructions are the short ones
// and a web result is what it reads in SLOW_SECONDS. Once slow, slow for the visit: instructions that change from one turn
// to the next make it read the whole conversation again.
const SLOW_READER = 150, SLOW_SECONDS = 20;
const centralReads = new Map();      // model key -> tokens a second
const slowReaders = new Set();
function readsSlowly() {
  const key = centralKey();
  if ((centralReads.get(key) ?? (/^qwen4-/.test(key) ? 50 : 1000)) < SLOW_READER) slowReaders.add(key);
  return slowReaders.has(key);
}
function learnReading(tokens, ms) {
  if (tokens >= 200 && ms > 0) centralReads.set(centralKey(), tokens / (ms / 1000));
}
// A web result as it goes into a conversation the Central reads.
function forCentral(text) {
  if (!readsSlowly()) return text;
  const perSecond = centralReads.get(centralKey()) ?? 50;
  return fitResult(text, Math.max(3000, Math.min(9000, Math.round(perSecond * SLOW_SECONDS * CENTRAL_CPT))));
}
// A Central keeps what it read of the last conversation, and a turn costs it only what is new. One that reads slowly and
// has not read this one last (this page was just opened, or another chat came in between) would read it all: it gets the
// newest turns, what it reads in COLD_SECONDS, and the conversation goes on from there. Where it starts is kept: moved on
// the next turn, it would be read whole again.
const COLD_SECONDS = 100;
let centralHas = null;               // the id of the chat the Central read last from this page
const centralStart = new Map();      // chat id -> the first message it was given
function forSlowReader(c, lastUser, live) {
  if (!readsSlowly()) return c;
  let from = Math.min(centralStart.get(c.id) || 0, c.messages.length);
  if (centralHas !== c.id) {
    const room = COLD_SECONDS * (centralReads.get(centralKey()) ?? 50);
    from = Math.max(0, lastUser ? c.messages.indexOf(lastUser) : c.messages.length - 1);
    for (let i = from - 1; i >= 0; i--) {
      const m = c.messages[i];
      if (m.role !== 'user' || m.meta) continue;
      if (estCentral('', modelHistory({ messages: c.messages.slice(i) }, live)) > room) break;
      from = i;
    }
    centralStart.set(c.id, from);
  }
  return from > 0 ? { messages: c.messages.slice(from) } : c;
}
const isWebResult = (x) => x.role === 'user' && /^\[result web\./.test(x.content);
const isCtx = (x) => x.role === 'user' && /^(CONTEXTO AHORA|CONTEXT NOW)/.test(x.content);
function digestResult(content) {
  const lines = String(content).split('\n');
  const keep = [];
  const size = () => keep.reduce((n, l) => n + l.length + 1, 0);
  for (let i = 1; i < lines.length && size() < 900; i++) {
    const l = lines[i];
    if (/^• /.test(l)) {
      keep.push(l.slice(0, 120));
      if (/^\s+https?:\/\//.test(lines[i + 1] || '')) keep.push('  ' + lines[i + 1].trim());
      if (/^\s{2}\S/.test(lines[i + 2] || '') && !/^\s+https?:\/\//.test(lines[i + 2])) keep.push('  ' + lines[i + 2].trim().slice(0, 140));
    } else if (/^\[https?:\/\/[^\]]+\]/.test(l)) {
      keep.push(l.slice(0, 200));
      const next = lines.slice(i + 1).find((x) => x.trim() && !/^§/.test(x));
      if (next) keep.push(next.trim().slice(0, 200));
    }
  }
  return `${lines[0]}\n${t('digest')}\n${keep.length ? keep.join('\n') : lines.slice(1).join(' ').slice(0, 300)}`;
}
// → { history, reason, over, steps } for this step. `tighter`: tokens to take off the budget (the engine said
// ContextFull with a count the estimate missed).
function fitTurn(history, system, reason, { ctx = contextOf(), tighter = 0, est = estTokens, reasonRoom = model()?.presupuesto || 4000, budget = (r) => ctx - tighter - (r === false ? answerRoom(ctx) : reasonRoom) } = {}) {
  let h = history, r = reason;
  // Where this turn begins: its context block, else the visitor's message.
  let start = -1;
  for (let i = h.length - 1; i >= 0; i--) if (h[i].role === 'user' && !/^\[result /.test(h[i].content) && !isCtx(h[i])) { start = i; break; }
  if (start > 0 && isCtx(h[start - 1])) start--;
  const fits = (list = h) => est(system, list) <= budget(r);
  if (fits()) return { history: h, reason: r, over: false, steps: [] };
  const steps = ['earlier'];
  const removed = h.slice(0, Math.max(0, start)).filter(isCtx).length;
  h = h.filter((x, i) => i >= start || !isCtx(x));
  start -= removed;
  h = h.map((x, i) => (i < start && isWebResult(x) ? { ...x, content: digestResult(x.content) } : x));
  if (fits()) return { history: h, reason: r, over: false, steps };
  if (r !== false) { r = false; steps.push('noReason'); if (fits()) return { history: h, reason: r, over: false, steps }; }
  let newest = -1;
  for (let i = h.length - 1; i > start; i--) if (isWebResult(h[i])) { newest = i; break; }
  h = h.map((x, i) => (i > start && i !== newest && isWebResult(x) ? { ...x, content: digestResult(x.content) } : x));
  steps.push('thisTurn');
  if (fits()) return { history: h, reason: r, over: false, steps };
  // The earlier turns go, oldest first, a whole turn at a time (a turn starts at a visitor's message).
  steps.push('dropEarlier');
  while (start > 0 && !fits()) {
    let cut = 1;
    while (cut < start && !(h[cut].role === 'user' && !/^\[result /.test(h[cut].content))) cut++;
    h = h.slice(cut);
    start -= cut;
  }
  return { history: h, reason: r, over: !fits(), steps };
}

// Today, and tomorrow's date when the user speaks of tomorrow: measured with LFM3, «¿y mañana?» was answered with today's.
function dayLines(text) {
  const today = memory.today(lang);
  if (!/(^|[^\p{L}])(mañana|tomorrow)(?![\p{L}])/iu.test(String(text || ''))) return today;
  const d = new Date(); d.setHours(12); d.setDate(d.getDate() + 1);
  return `${today} ${memory.today(lang, d.getTime()).replace(/^(Hoy|Today)/, (w) => (w === 'Hoy' ? 'Mañana' : 'Tomorrow'))}`;
}
// What the step that only writes the answer reads: the question and what the web tools said this turn, in one message.
function composeFrom(mine, lastUser, { ctx, system, tighter, est, voice }) {
  const from = lastUser ? mine.messages.indexOf(lastUser) : -1;
  const results = mine.messages.slice(from + 1).filter((m) => m.meta === 'result' && /^\[result web\./.test(m.content) && !/^\[result [^\n]*\nERROR/.test(m.content) && /https?:\/\//.test(m.content)).map((m) => m.content);
  const before = mine.messages.slice(0, Math.max(0, from)).filter((m) => m.meta !== 'result' && !m.call && String(m.content || '').trim()).slice(-2);
  const room = ctx - tighter - answerRoom(ctx) - est(system, []) - 2 * MSG_OVERHEAD;
  const reply = [REPLY[replyLang(lastUser?.content || '', lang)], voice ? VOICE[lang] : ''].filter(Boolean).join(' ');
  // Characters for that room, then what they really take: a page of addresses has fewer characters a token than prose.
  let chars = Math.min(9000, Math.floor(room * CHARS_PER_TOKEN));
  for (let k = 0; k < 4 && chars > 0; k++) {
    const content = composeMessage({ lang, today: dayLines(lastUser?.content), reply, question: lastUser?.content || '', before, results, chars });
    if (!content) return null;
    const took = est('', [{ content }]);
    if (took <= room) return [{ role: 'user', content }];
    chars = Math.floor(chars * Math.min(0.9, room / took));
  }
  return null;
}

// An engine whose step did not let go after a stall: asked to stop; if it still holds on, it is let go and loaded
// again on the next message.
function recoverEngine(pending) {
  engine?.abort?.().catch?.(() => {});
  const settled = Promise.resolve(pending).then(() => true, () => true);
  Promise.race([settled, new Promise((r) => setTimeout(() => r(false), 5000))]).then((ok) => {
    if (ok) return;
    console.warn('[chat] the engine did not let go after a stall: unloading it');
    loading = null;
    releasing = engine?.unload?.().catch(() => {}).finally(() => { releasing = null; }) || null;
    isCached().then((c) => setModelState(c ? 'cached' : 'missing'));
  });
}

// An address in what the user wrote is read before the model answers, as the turn's first step (a web.fetch card,
// like any call): measured with LFM3, given «lee https://…» the small model searched instead of reading it, 4 times
// out of 4. Not when they ask for an app or ask to remember or forget something: the address is then data, not a
// page to read. The first address only; the model can read others.
const URL_IN = /\bhttps?:\/\/[^\s<>"«»]+/i;
function addressToRead(text) {
  // The words around the address decide, not the address: «bsky.app» is no request for an app (measured).
  const words = text.replace(new RegExp(URL_IN.source, 'gi'), ' ');
  if (mirror || ASKS_APP.test(words) || /(^|[^\p{L}])(recuerda|acu[eé]rdate|olvida|remember|forget)(?![\p{L}])/iu.test(words)) return null;
  const m = URL_IN.exec(text);
  if (!m) return null;
  const url = m[0].replace(/[.,;:!?)\]}'"]+$/, '');
  try { new URL(url); } catch { return null; }
  return { tool: 'web.fetch', args: { url }, forced: true };
}

// The conversation has the text of a picture read (media-tools.js textBlock) or of a document (attach.js docContext),
// in a message's context or a tool's result.
const hasReadText = (c) => (c?.messages || []).some((m) => /^\[(?:img-[a-z2-9]{4}\] (?:Texto leído|Text read)|(?:documento|document) doc-[a-z2-9]{4} )/m.test(String(m.context || '') + '\n' + (m.meta === 'result' ? String(m.content || '') : '')));

// The pictures of a conversation, oldest first: the ones attached and the ones made.
function pictureIds(c) {
  const ids = [];
  for (const m of c?.messages || []) {
    for (const a of m.attach || []) if (a.kind === 'image' && a.id) ids.push(a.id);
    if (m.result?.media?.kind === 'image' && m.result.media.id) ids.push(m.result.media.id);
  }
  return ids;
}

// The pictures attached to a message, looked at once, before the model answers: their text read at full resolution
// (media-tools.js read(): the SDK's OCR, as Markdown), and what they show (describe(): Florence-2) unless the picture is
// a page of text, where the caption adds nothing and invents at worst. What they say and show goes into the message's
// context for the model, in the same words on every later turn; a picture that could not be looked at says so, and
// why, so the model says it rather than «I only have its id».
async function lookAtAttachments(li, mine, msg, signal) {
  const imgs = (msg?.attach || []).filter((a) => a.kind === 'image' && !a.seen);
  const scans = (msg?.attach || []).filter((a) => a.kind === 'doc' && a.meta?.scanned?.length && !a.scansRead);
  if ((!imgs.length && !scans.length) || mirror) return;
  const line = el('p', 'building');
  line.setAttribute('aria-live', 'polite');
  const lines = [];
  const paint = (p, first) => { line.textContent = p?.text || first; };
  try {
    // A PDF with scanned pages (no text of their own): those pages are read like pictures, and the document's block
    // in the message's context is made again with their text.
    for (const a of scans) {
      line.textContent = t('reading');
      if (!line.isConnected) li.append(line);
      mediaUi = { li, signal };
      let r = null;
      try {
        r = await untilStopped(media.readScans(a.id, { signal, lang, render: (blob, n) => renderPdfPage(blob, n, { base: AI_BASE }), merge: mergeScans,
          onProgress: (p) => paint(p, t('reading')) }), signal);
      } finally { mediaUi = null; }
      if (!r || r.error != null || r.reason) { a.scansRead = r?.reason || 'failed'; continue; }
      a.scansRead = 'ok';
      const text = String(r.text || '').trim();
      const truncated = text.length > DOC_BUDGET;
      const block = docContext({ id: a.id, name: a.name, pages: a.meta?.pages, chars: text.length, truncated, excerpt: truncated ? text.slice(0, DOC_BUDGET) : text }, lang);
      const re = new RegExp(`\\[(?:documento|document) ${a.id} [^\\n]*\\n[\\s\\S]*?\\n\\[(?:fin del documento|end of document)\\]`);
      msg.context = re.test(msg.context || '') ? msg.context.replace(re, () => block) : `${msg.context ? msg.context + '\n\n' : ''}${block}`;
    }
    for (const a of imgs) {
      line.textContent = t('reading');
      if (!line.isConnected) li.append(line);
      mediaUi = { li, signal };
      let r = null, d = null;
      try {
        r = await untilStopped(media.read(a.id, { signal, lang, chat: mine?.id || null, onProgress: (p) => paint(p, t('reading')) }), signal);
        const readOk = r && r.reason == null && r.error == null;
        if (!readOk || !isTextPage(r)) {
          line.textContent = t('looking');
          d = await untilStopped(media.describe(a.id, { signal, lang, want: readOk ? 'caption' : 'all', onProgress: (p) => paint(p, t('looking')) }), signal);
        }
      } finally { mediaUi = null; }
      const readOk = r && r.reason == null && r.error == null;
      const seenOk = d && d.reason == null && d.error == null;
      a.seen = readOk || seenOk ? 'ok' : (r?.reason || d?.reason || 'failed');
      const said = describedLine({ id: a.id, read: readOk ? r : null, described: seenOk ? d : null }, lang);
      const why = (x) => (x?.reason === 'denied' ? '' : (x?.error || ''));
      lines.push(said || t('unseen', a.id, why(d) || why(r)));
      if (readOk && r.doc) a.doc = r.doc;
    }
  } finally { line.remove(); }
  const extra = lines.filter(Boolean).join('\n') + (!String(msg.content || '').trim() && msg.attach.every((a) => a.kind === 'image') ? '\n' + t('onlyAttach') : '');
  // The «not looked at yet» note of each picture goes: it has been looked at now (or why not is said below).
  let base = msg.context || '';
  for (const a of imgs) base = base.replace(new RegExp(` \\((?:sin mirar todavía|not looked at yet)[^)]*${a.id}[^)]*\\)`), '');
  msg.context = extra ? (base ? base + '\n' : '') + extra : base;
  await store.put(mine).catch(() => {});
}
// A turn that closes on what a tool said (the same call again, or out of steps) shows the tool's words as the answer:
// memory.save's «se parece a «…»» quotes a fact kept from any chat, app.list names every app, app.open gives an app's
// HTML. The answer keeps the tool's name, and feedback sends a tool step in its place, never those words
// (feedback-payload.js toEntries). A web close is the chat's own sentence and its sources, written for the visitor.
// `tool`: the tool whose words `said` are (lastTool), not the call that repeated: a repeated web call can close on what a
// memory.save between its repeats said.
function markClosedOn(msg, tool, said) {
  if (tool && msg.content === said && said !== t('anythingElse') && !tool.startsWith('web.')) msg.closedOn = tool;
}
// What a picture sent alone shows, for an answer the model left empty: its description as the chat has it.
function seenText(msg) {
  const out = [];
  let inText = null;   // the id of a picture whose text block is open
  for (const l of String(msg?.context || '').split('\n')) {
    if (inText) { out.push(l); if (l === `[fin del texto de ${inText}]` || l === `[end of the text of ${inText}]`) inText = null; continue; }
    const m = /^\[(img-[a-z2-9]{4})\] (Texto leído|Text read)?/.exec(l);
    if (!m) continue;
    out.push(l);
    if (m[2]) inText = m[1];
  }
  return out.join('\n') || t('anythingElse');
}

async function runTurn(li, mine, ctl, reason) {
  setBusy(true);
  // Where this turn runs (link/where.js): decided now, never changed inside a step; a step that loses the Central
  // is kept («(cortado)») and runs again here.
  let where = router ? router.pick(mine) : 'local';
  let eng = where === 'central' ? remote : null;
  if (!where || where !== 'central') where = 'local';
  let msg = { role: 'assistant', content: '', thinking: '' };
  let stage = 'wait';
  let raw = '';
  let finished = false;
  let stepPushed = false;           // the current step's message is already in the chat (a tool step)
  const userText = [...mine.messages].reverse().find((m) => m.role === 'user' && m.meta !== 'result')?.content || '';
  // Asked for an app: no reasoning step. The small model plans the whole page in its reasoning, spends the budget
  // (4,000 tokens, minutes on a phone) and has nothing left to write it with; straight away it writes the page.
  if (reason !== false && needsAppTools(userText, { open: panel.openName() }).apps) reason = false;
  // On the processor it answers straight away: a thousand tokens of reasoning are minutes before the first letter
  // there, and the engine keeps a shorter context on the processor, where the reasoning budget does not fit.
  if (device.cpu) reason = false;
  // A turn the voice reads aloud (Altavoz, Conversación) answers at once: no reasoning unless the voice settings ask for
  // it («Pensar antes de responder»), and then only about 1.5 s of it. On a phone that wrote 2 tokens a second, 512
  // tokens of reasoning were minutes of «Pensando…» with nothing said (the owner: «se queda en thinking»).
  const voiceTurn = voice?.fastTurn?.() || null;
  if (voiceTurn && !voiceTurn.think) reason = false;
  // The media tools go in this turn's prompt only when it needs them (media-intent.js: an attachment, a media item
  // named, or a request to make one), decided once, without the model. Otherwise the prompt is the one from before
  // the media tools, byte for byte, and the engine reuses its prefix.
  const lastUser = [...mine.messages].reverse().find((m) => m.role === 'user' && m.meta !== 'result');
  // Only a picture, no words: the chat says what it sees and offers what to do with it (chips); no tool runs. The owner,
  // on elffuss.com: a photo sent alone made the model animate it, and the card said it had failed.
  const onlyAttach = !String(lastUser?.content || '').trim() && (lastUser?.attach || []).length > 0 && lastUser.attach.every((a) => a.kind === 'image');
  // An edit of a picture the conversation has («hazla en acuarela», «ponla de noche», «cámbiale el fondo»…): which one,
  // decided here (media-intent.js editTarget). The edit then really starts from it, even when the model leaves the
  // picture out of its call (the owner: «parece que es más por el prompt que porque usa la imagen anterior»).
  const editImage = !onlyAttach && !mirror ? editTarget(lastUser?.content || '', pictureIds(mine)) : null;
  const mediaTurn = !onlyAttach && !mirror && (!!editImage || needsMediaTools(lastUser?.content || '', {
    attachments: lastUser?.attach?.length || 0,
    hasMedia: hasMediaIn(mine.messages.map((m) => `${m.context || ''}\n${m.content || ''}`).join('\n')),
  }).media);
  // The app tools likewise (app-intent.js): asked for an app, an app open in the panel and a change or fix for it, or
  // a saved app named. Decided on the first step, when the list of saved apps is at hand.
  let appTurn = onlyAttach ? false : null;
  // «Cámbiate», «ponte en verde», «quiero un color más claro» (improve-intent.js, from the user's own words of this turn
  // only): handed to Claw or Code at once, with no model and no memory on this turn. The owner, on elffuss.com: «quiero que
  // tenas un color mas claro» went to the model, which tried memory.save and answered «Noted».
  const improveTurn = !onlyAttach && !mirror && !seat.apart() && !editImage && needsImprove(userText, { open: panel.openName() });
  let attachNudged = false;
  let mt = null;                    // this turn's memory (memory-wire.js beginTurn), or null without memory
  let failed = false;
  let stepReason = reason;          // this step's: a step that has to make room answers without reasoning (fitTurn)
  const webSources = [];            // pages the web tools brought this turn, for a turn that closes on them
  const clock = visibleClock();
  try {
    // The voice mode: on a phone its models leave the tab's memory to the chat model first (voice.js).
    if (voice) { await voice.beforeTurn(); voice.turnStarted(); }
    await checked;
    if (improveTurn) {
      const call = { tool: 'elffuss.improve', args: {}, forced: true };
      msg.content = '```tool\n' + JSON.stringify({ tool: call.tool, args: {} }) + '\n```';
      msg.call = callSummary(call);
      msg.result = null;
      paintBot(li, msg);
      const res = await runTool(call, { userText, summary: msg.call, signal: ctl.signal, li, improve: true });
      msg.result = res.result;
      paintBot(li, msg);
      mine.messages.push(msg, { role: 'user', content: `[result ${call.tool}]\n${res.text}`, meta: 'result' });
      mine.updated = Date.now();
      await store.put(mine);
      msg = null;
      return;
    }
    // The pictures of the message are looked at before the model answers (once: the words are kept with them), so the
    // model reads what they show instead of «you cannot see it».
    // First message with photos and no model yet: ONE question for both (the chat model and what looks at photos),
    // and both download at once (the owner: «bajar todos los modelos que necesite del tirón»). On a phone they still load
    // one after the other (the tab's memory): only the download goes together.
    let gateDone = false;
    if (modelState === 'missing' && !mirror && (lastUser?.attach || []).some((a) => a.kind === 'image' && !a.seen)) {
      const vis = await untilStopped(media.describeNeed(), ctl.signal);
      if (vis.bytes > 0) {
        stage = 'gate';
        voice?.attention();
        await gate(li, ctl.signal, { also: vis.bytes });
        gateDone = true;
        preApproved = 'vision';                  // the picture models' own questions are already answered
        if (!narrow() && !matchMedia('(pointer: coarse)').matches) loadEngine().catch(() => {});   // the chat model downloads meanwhile
        else prefetchChatModel(() => {}).catch(() => {});
      }
    }
    try { await lookAtAttachments(li, mine, lastUser, ctl.signal); } finally { if (preApproved === 'vision') preApproved = false; }
    if (where === 'local' && modelState !== 'ready') {
      if (modelState === 'missing') {
        stage = 'gate';
        // Already said yes in the voice mode's first-use question; otherwise the chat shows its own (and the
        // conversation screen steps aside so it can be seen).
        if (voiceGateOk || gateDone) voiceGateOk = false;
        else { voice?.attention(); await gate(li, ctl.signal); }
      }
      if (ctl.signal.aborted) throw Object.assign(new Error('stopped'), { name: 'AbortError' });
      stage = 'load';
      const box = progressBox(li);
      progressSink = box;
      try { await loadEngine(); } finally { progressSink = null; box.done(); }
      if (box.net) notSavedNote(li, box.why);
      if (ctl.signal.aborted) throw Object.assign(new Error('stopped'), { name: 'AbortError' });
    }
    stage = 'gen';
    setBusy(true, true);
    if (where === 'local') eng = engine;
    eng.setSampling?.({ razonar: reason === false ? false : null });
    // The memory for this turn: asked once, from the store, with the model's registry entry (its id and context size
    // set the budget). The same bytes go into every step; only a save during the turn rebuilds it.
    let memPrompt = null;
    let looseCtx = '';               // the context block when the turn has no visitor's message to anchor it (never seen)
    const done = [];                 // signatures of the calls already run this turn (Claw's anti-loop)
    const liveResults = new Map();   // result message -> what the model reads in this turn only (memory.list)
    let lastText = '', lastTool = null;     // what the last tool said, and which tool said it
    let forced = addressToRead(userText);
    const forcedSig = forced ? forced.tool + ':' + JSON.stringify(forced.args) : '';
    let nudged = false;
    let repeatNudged = false;
    let answerAsked = false;         // the last step asked for one more web call: told to answer, one step more
    // The turn's last step, when the web brought something and the model is not going to answer by itself (the results do
    // not fit with the whole prompt, it asked again for what it has, it is out of steps or of time): it only writes the
    // answer, from the results (composeFrom). The sentence and the links are what is left if that brings nothing either.
    let composing = false;
    const searched = new Set();      // the searches of this turn that brought results, by what they ask (searchKey)
    let refits = 0;                  // times the Central said this step does not fit
    const lastStep = () => MAX_STEPS + (answerAsked ? 1 : 0) + (composing ? 1 : 0);
    for (let step = 0; step < lastStep(); step++) {
      if (step > 0) {
        li = appendBot();
        msg = { role: 'assistant', content: '', thinking: '' };
        raw = ''; stepPushed = false; finished = false;
      }
      paintBot(li, msg, { thinkingLive: true });
      scrollEnd();
      if (step === 0 && !mt) {
        mt = await untilStopped(memoryTurn(mine, where), ctl.signal);
        setMemDown(!!mt?.block.unavailable);
        memPrompt = memory.promptPieces(lang);
      }
      let call = null;
      if (forced) {
        // The address the user gave, read first (see addressToRead).
        call = forced; forced = null;
        finished = true;
      } else {
        // The turn's context block: made on its first model step, then the same bytes in the same place (turnCtx).
        const anchor = lastUser && mine.messages.includes(lastUser) ? lastUser : null;
        if (appTurn === null || !anchor || !turnCtx.has(anchor)) {
          const now = await untilStopped(liveContext(), ctl.signal);
          if (appTurn === null) appTurn = needsAppTools(userText, { open: now.open, names: (now.apps || []).map((a) => a.name) }).apps;
          const text = `${CONTEXT_LABEL[lang]}\n${contextBlock(lang, { ...now, memory: mt?.block.text || '', today: dayLines(userText), voice: !!voiceTurn, reply: replyLang(userText, lang), read: asksForText(userText) && hasReadText(mine) })}`;
          if (anchor && !turnCtx.has(anchor)) turnCtx.set(anchor, text);
          if (!anchor) looseCtx = text;
        }
        const hist = modelHistory(where === 'central' ? forSlowReader(mine, lastUser, liveResults) : mine, liveResults);
        const full = anchor ? hist : withContext(hist, looseCtx.replace(/^[^\n]*\n/, ''), CONTEXT_LABEL[lang]);
        // Where this step runs says how long its context is and how its tokens are counted (contextOf).
        const inCentral = where === 'central';
        const ctxLen = contextOf(where), est = inCentral ? estCentral : estTokens;
        const small = inCentral && (ctxLen < SMALL_CTX || readsSlowly());
        const system = composing ? composePrompt(lang) : systemPrompt(lang, memPrompt, { web: !mirror, media: mediaTurn, apps: appTurn, small });
        // A thinking budget: the first step has to choose (answer, search, a tool); the later ones already have the
        // results in front of them. Without it a greeting thought over a thousand tokens before its first word.
        // The budget is a time, not a number of tokens: what the last turn measured it writes in a second, times 4 s
        // (1.5 s in a voice turn), within the old caps; under 32 tokens it does not reason at all (0 would be «no limit»).
        const think = reason === false || composing || small ? 0 : thinkBudget(step, !!voiceTurn);
        // What a reasoning step holds back for itself: its thinking budget and room for an answer, not the registry's
        // 4,000 (the thinking stops at `pensar` anyway). On a phone (8,192 tokens) the 4,000 left a follow-up 4,192
        // for the whole conversation, and every turn had to shorten earlier ones, which costs the reuse. An app is one
        // long HTML answer: it keeps the full budget.
        const reasonRoom = appTurn ? (model()?.presupuesto || 4000) : Math.max(1024, think + REASON_ANSWER_ROOM);
        // Measured against the model's real context before the engine sees it (fitTurn).
        const room = { ctx: ctxLen, est, reasonRoom };
        let fit;
        if (composing) {
          const one = composeFrom(mine, lastUser, { ctx: ctxLen, system, tighter: refits * 64, est, voice: !!voiceTurn });
          if (!one) { msg.content = webClose(webSources, true); finished = true; break; }
          fit = { history: one, reason: false, over: false, steps: ['answer'] };
        } else fit = fitTurn(full, system, think < 32 ? false : reason, { ...room, tighter: refits * 32 });
        if (fit.steps.length) console.info('[chat] context:', fit.steps.join(' → '), fit.over ? '(does not fit)' : '');
        // The bubble of a step that wrote nothing goes, and the loop makes the next one's.
        if (fit.over && webSources.length) { composing = true; finished = true; if (step > 0) li.remove(); continue; }
        let queued = false;
        const paint = () => {
          queued = false;
          if (finished) return;              // a frame that arrives after the step ended must not repaint it as live
          const p = stepReason === false ? { thinking: '', content: raw } : split(raw);
          msg.thinking = p.thinking; msg.content = stripEcho(p.content);
          paintBot(li, msg, { writing: true, thinkingLive: !p.content });
          scrollEnd();
          voice?.answer(msg, msg.content);     // read aloud as it is written (Altavoz, Conversación)
        };
        // The memory block travels inside `history` (the CONTEXT NOW message), so the engine already counts it: no
        // `reserveTokens` on top, or it would be subtracted twice.
        // The step has its own stop: the visitor's, or the watchdog's when nothing comes for STALL_MS (no token and no
        // reading progress; hidden time does not count). Then the step is not waited for any longer, whatever the
        // engine does with its stop.
        // ifFull 'error': the engine takes the history as it is and says ContextFull when it does not fit with room
        // for the answer (its exact count). Then: with room for a short answer, the step answers without reasoning
        // within that room; without it, fitTurn shortens more; and a turn that cannot fit closes with what it found.
        // Without web results to close on, the last try lets the engine fit it as before (ifFull 'trim').
        // `eng` is this device's engine, or the Central's model (link/provider-remote.js, same contract) for a step
        // that runs there; a Central step that loses the Central rejects with code 'central-lost' (handled below).
        const stepWhere = where;
        const runStep = (history, sampling, ifFull) => {
          eng.setSampling?.(sampling);
          const stepCtl = new AbortController();
          const relay = () => stepCtl.abort();
          ctl.signal.addEventListener('abort', relay, { once: true });
          let beat = Date.now(), stalled = false, firstMs = 0;
          const asked = performance.now();
          const quietLine = () => li.querySelector('.central-quiet');
          const dog = setInterval(() => {
            if (document.hidden) { beat = Date.now(); return; }
            if (stepWhere === 'central' && !quietLine() && Date.now() - beat > CENTRAL_QUIET_MS()) {
              const q = el('p', 'note central-quiet', t('centralQuiet'));
              q.setAttribute('role', 'status');
              li.append(q);
            }
            if (Date.now() - beat > STALL_MS()) { stalled = true; stepCtl.abort(); }
          }, 1000);
          const pending = eng.chat(history, system, (tok) => {
            raw += tok;
            firstMs ||= performance.now() - asked;
            beat = Date.now();
            quietLine()?.remove();
            if (!queued) { queued = true; requestAnimationFrame(paint); }
          }, { signal: stepCtl.signal, ifFull, onPrefill: (done, total) => { beat = Date.now(); quietLine()?.remove(); if (!finished && !raw) paintReading(li, done, total); } });
          return untilStopped(pending, stepCtl.signal).then((r) => {
            if (stepWhere === 'central') { learnReading(eng.ultimaMedida?.()?.procesados, firstMs); centralHas = mine.id; }
            return r;
          }).catch((e) => {
            if (stalled && !ctl.signal.aborted && stepWhere === 'local') {
              recoverEngine(pending);
              throw Object.assign(new Error('stalled'), { code: 'stalled' });
            }
            // The Central went away (or is busy, or stalled) mid-step: the step runs again on this device.
            if (stepWhere === 'central' && !ctl.signal.aborted && (e?.remote || stalled)) {
              throw Object.assign(new Error('central lost'), { code: 'central-lost', cause: e });
            }
            throw e;
          }).finally(() => { clearInterval(dog); quietLine()?.remove(); ctl.signal.removeEventListener('abort', relay); });
        };
        let result, closed = false, tighter = 0, centralLost = null, refit = false;
        let history = fit.history;
        stepReason = fit.reason;
        let sampling = stepReason === false
          ? { razonar: false, pensar: 0, maxTokens: 0 }
          : { razonar: null, pensar: think, maxTokens: appTurn ? 0 : reasonRoom };
        for (let attempt = 0; ; attempt++) {
          try {
            result = await runStep(history, sampling, attempt < 3 ? 'error' : 'trim');
            break;
          } catch (e) {
            if (e?.code === 'central-lost') { centralLost = e.cause; break; }
            if (e?.name !== 'ContextFull' || attempt >= 3) throw e;
            const left = e.contextTokens - e.promptTokens;
            console.info(`[chat] context full: ${e.promptTokens} of ${e.contextTokens} tokens, ${e.answerTokens} wanted for the answer`);
            // The Central's numbers are exact and it had not said them: the step is measured again with them (its
            // instructions too, they may have to be the short ones).
            if (inCentral && refits < 3) { learnCentral(e, system, history); refits++; refit = true; break; }
            if (left >= answerRoom(e.contextTokens)) {
              // It fits, only the answer's room is short: this step answers without reasoning, within the room left.
              stepReason = false;
              sampling = { razonar: false, pensar: 0, maxTokens: left - 8 };
              continue;
            }
            if (composing) { closed = true; break; }
            tighter += e.promptTokens - (e.contextTokens - answerRoom(e.contextTokens)) + 32;
            fit = fitTurn(full, system, false, { ...room, tighter });
            console.info('[chat] context:', fit.steps.join(' → '), fit.over ? '(does not fit)' : '');
            if (fit.over && webSources.length) { closed = true; break; }
            history = fit.history;
            stepReason = false;
            sampling = { razonar: false, pensar: 0, maxTokens: 0 };
          }
        }
        if (centralLost) {
          // What the Central wrote stays, marked «(cortado)», and the same step runs again on this device's own model
          // (§23.1). The conversation stays tainted (link/taint.js).
          const e = centralLost;
          router.lost();
          console.info('[chat] the Central stopped this step:', e?.code || e?.name, String(e?.message || ''));
          // A cut that never opened a <think> block was answer text, not reasoning: it stays visible.
          const p = /<\/?think>/.test(raw) ? split(raw) : { thinking: '', content: raw };
          msg.content = stripEcho(p.content).trim();
          msg.thinking = p.thinking;
          // The Central said no before writing anything (its limit, a pause, its owner's hours): nothing was cut, so a
          // calm line says what it said and this same bubble answers here.
          const no = !msg.content && !msg.thinking ? centralNo(e, lang) : null;
          if (no) centralNote(li, no);
          else {
            msg.where = 'central';
            msg.note = seat.local ? 'cutCentralHere' : 'cutCentral';   // the Central's own computer answers nothing itself
            finished = true;
            paintBot(li, msg);
            if (msg.content || msg.thinking) { mine.messages.push(msg); await store.put(mine); }
          }
          // The Central's own computer has no model of its own (FR-086): what the Central said stays, and the turn ends.
          if (seat.local) { msg = null; break; }
          where = 'local';
          refits = 0;
          paintWhere();
          if (modelState !== 'ready') {
            if (modelState === 'missing') { stage = 'gate'; voice?.attention(); await gate(li, ctl.signal); }
            stage = 'load';
            const box = progressBox(li);
            progressSink = box;
            try { await loadEngine(); } finally { progressSink = null; box.done(); }
            stage = 'gen';
          }
          eng = engine;
          if (no) {
            // the empty bubble: step 0 keeps it; for a later step the top of the loop makes the step's bubble again
            if (step > 0) li.remove();
            else { msg = { role: 'assistant', content: '', thinking: '' }; raw = ''; stepPushed = false; finished = false; }
          } else if (step === 0) {
            // step 0 has no fresh bubble of its own at the top of the loop: make it here
            li = appendBot();
            msg = { role: 'assistant', content: '', thinking: '' };
            raw = ''; stepPushed = false; finished = false;
          }
          step--;
          continue;
        }
        // The same step again, measured with the Central's numbers: its bubble is the one it has.
        if (refit) {
          finished = true;
          if (step > 0) li.remove();
          else { msg = { role: 'assistant', content: '', thinking: '' }; raw = ''; finished = false; }
          step--;
          continue;
        }
        refits = 0;
        if (closed) {
          finished = true;
          if (composing) { msg.content = webClose(webSources, true); break; }
          composing = true;
          if (step > 0) li.remove();
          continue;
        }
        finished = true;
        // only with a Central: without one the saved messages are as before (a computer loads the frame just to look)
        if (router && link?.status.hub) msg.where = stepWhere;
        // A step answered by the Central taints the conversation for good (§9.2): from now on no tool runs here
        // without the user's yes, whatever model writes the next steps.
        if (stepWhere === 'central') { linkTaint.taint(mine, link.status.hub); await store.put(mine).catch(() => {}); }
        const med = stepWhere === 'local' ? eng.ultimaMedida?.() : null; // the Central's speed is not this device's
        if (med && med.genTokens > 0) {
          msg.speed = { read: med.procesados || 0, readTokS: med.prefillTokS || 0, wrote: med.genTokens, wroteTokS: med.genTokS || 0, cached: med.reusados || 0 };
        }
        const p = stepReason === false ? { thinking: '', content: raw } : split(raw);
        msg.thinking = raw.includes('</think>') ? p.thinking : (result ? '' : p.thinking);
        msg.content = stripEcho(String(result || '').trim());
        call = msg.content ? parseToolCall(msg.content) : null;
        if (composing) {
          // Asked only to answer: a call here is not run. What it wrote before it is the answer if it says something.
          const wt = call || writingTool(msg.content) ? msg.content.split(/```|<function|<tool_call>|\{\s*"tool"/i)[0].trim() : msg.content;
          msg.content = wt.length >= (wt === msg.content ? 1 : 80) ? wt : webClose(webSources, true);
          break;
        }
        if (call && onlyAttach) {
          // Only a picture was sent: no tool runs. Measured with LFM3: it still writes a call; told once that none is
          // needed, it answers in words. After that, the words before the call, or what the picture shows.
          const before = msg.content.split(/```|<function|<tool_call>|\{\s*"tool"/i)[0].trim();
          if (!before && !attachNudged) {
            attachNudged = true;
            mine.messages.push(unshownCall(msg));
            mine.messages.push({ role: 'user', content: `[result ${call.tool}]\n${t('noToolHere')}`, meta: 'result' });
            li.remove();
            continue;
          }
          msg.content = before || seenText(lastUser);
          // Made of the picture's description (its caption and the text read in it), not of the model's words: feedback
          // never sends it (feedback-payload.js toEntries).
          if (!before && msg.content !== t('anythingElse')) msg.fromAttach = true;
          break;
        }
        if (call?.tool === 'app.create') {
          const html = String(call.args?.html || '');
          const before = msg.content.split(/```(?:html|tool)|<!doctype html|<html[\s>]/i)[0].trim();
          // A page that only frames a picture or a video of the chat is not an app (measured: «créame una imagen de
          // Málaga y París juntas» made the picture and then an app around <img src="img-…">). Never built.
          if (wrapsOnlyMedia(html)) { msg.content = before || htmlText(html) || t('anythingElse'); break; }
          // No app asked for on this turn: the page is shown as code, with a button to build it if the user wants it.
          if (!appTurn && html.trim()) {
            // A plain answer wrapped in a bare page (nothing runs in it): its text, as before.
            if (call.fromHtml && inertHtml(html)) { msg.content = before || htmlText(html); break; }
            msg.content = (before ? before + '\n\n' : '') + '```html\n' + html.trim() + '\n```';
            msg.offerApp = { name: cleanName(call.args?.name) || cleanName(/<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1]) || '' };
            break;
          }
        }
        if (call?.fromHtml && !ASKS_APP.test(userText) && inertHtml(String(call.args?.html || ''))) {
          // What it wrote before the page, if anything, is the answer; if not, the page's own text.
          const before = msg.content.split(/```html|<!doctype html|<html[\s>]/i)[0].trim();
          msg.content = before || htmlText(String(call.args.html));
          break;
        }
        if (call?.fromHtml && explainsCode(msg.content) && !ASKS_APP.test(userText) && !(panel.openName() && ASKS_EDIT.test(userText))) {
          // An ```html block inside an explanation, and no app was asked for: it is an example to read, shown as
          // code, not a page to build (measured: «how do I read a JSON file in Python» became a broken app).
          break;
        }
        if (!call) {
          // A call the model did not finish (the budget ran out inside it) is not run and not shown as markup.
          const wt = writingTool(msg.content);
          if (wt) { msg.content = wt.before; msg.note = 'cutTool'; }
          else if (!msg.content) msg.note = 'cut';
          break;
        }
      }
      // On an edit turn the picture is the one the user means (named, else the newest): a model that leaves it out, or
      // passes an older one the user did not name (measured: «ahora de noche» after the watercolour went back to the
      // first fox), gets it put in, so edits chain.
      if (editImage && call.tool === 'image.generate' && call.args?.image !== editImage && !String(lastUser?.content || '').toLowerCase().includes(String(call.args?.image || '#').toLowerCase())) call.args = { ...(call.args || {}), image: editImage };
      // «Quítale el fondo» is the background taken out (image.cutout), not a new picture from it: a model that calls
      // image.generate with the picture for it gets the right tool, with the same picture.
      if (call.tool === 'image.generate' && call.args?.image && cutoutAsked(lastUser?.content || '')) call = { ...call, tool: 'image.cutout', args: { image: call.args.image } };
      const sig = call.tool + ':' + JSON.stringify(call.args || {});
      // A search for what one of this turn already brought, in other words, is the same search.
      const asks = call.tool === 'web.search' ? searchKey(call.args?.query ?? call.args?.q ?? call.args?.text ?? '') : null;
      const again = done.includes(sig) || (asks !== null && searched.has(asks));
      // The next step only writes the answer (composing, above); the one that asked for this call is not shown.
      const compose = () => { composing = true; li.remove(); };
      if (sig === forcedSig && !call.forced && !nudged) {
        // The model asks for the page the chat already read for it: it is told so once, and answers from it.
        nudged = true;
        mine.messages.push(unshownCall(msg));
        mine.messages.push({ role: 'user', content: `[result ${call.tool}]\n${lang === 'es' ? 'Esa página ya está leída arriba: responde con lo que dice.' : 'That page was already read above: answer from what it says.'}`, meta: 'result' });
        li.remove();
        continue;
      }
      // The same web call again: told once that it is already above, to answer from it (measured with LFM3 on the
      // hairdresser questions: it read the same Treatwell page twice and the turn closed on a list of links instead
      // of an answer). A second repeat, or any other tool, closes with what the last one said.
      // Out of steps with web results in hand, the model still wants to search: it is told to answer now, and gets one
      // step for it (measured: a fifth search, then the turn closed on a list of links instead of an answer). If it
      // still calls a tool, the turn closes with what it found.
      if (call.tool.startsWith('web.') && webSources.length && step >= MAX_STEPS - 1) {
        if (answerAsked) { compose(); continue; }
        answerAsked = true;
        mine.messages.push(unshownCall(msg));
        mine.messages.push({ role: 'user', content: `[result ${call.tool}]\n${t('answerNow')}`, meta: 'result' });
        li.remove();
        continue;
      }
      if (again && call.tool.startsWith('web.') && !repeatNudged && step < MAX_STEPS - 1) {
        repeatNudged = true;
        mine.messages.push(unshownCall(msg));
        mine.messages.push({ role: 'user', content: `[result ${call.tool}]\n${t('alreadyAbove')}`, meta: 'result' });
        li.remove();
        continue;
      }
      if (again && call.tool.startsWith('web.') && webSources.length) { compose(); continue; }
      if (again) {                       // the same call again: close with what the last one said
        msg.content = lastText && !lastText.startsWith('ERROR') ? lastText : t('anythingElse');
        markClosedOn(msg, lastTool, lastText);
        break;
      }
      done.push(sig);
      // Past the turn's time, no new web call: what was found so far is the answer.
      if (call.tool.startsWith('web.') && webSources.length && clock.ms() > TURN_MS()) {
        compose();
        continue;
      }

      msg.call = callSummary(call);
      msg.result = null;
      voice?.answer(msg, msg.content, true);   // the words before the call, if any
      paintBot(li, msg);
      if (call.tool.startsWith('memory.')) freshCards.add(msg);
      const stepMsg = msg, stepLi = li;
      const ctx = {
        userText, summary: msg.call, memory: mt, signal: ctl.signal, li,
        improve: false,                  // a model never runs elffuss.improve: only an improve turn does, above
        progress: (p) => { stepMsg.live = p; paintMediaProgress(stepLi, p); },
        webProgress: (p) => { if (stepMsg.result) return; stepMsg.webLive = p; if (stepLi.isConnected) paintCard(stepLi, stepMsg); },
        ask: (scope, detail) => untilStopped(requirePerm(scope, detail, li, ctl.signal), ctl.signal),
        askMemory: (c) => untilStopped(askMemory(li, c, ctl.signal), ctl.signal),
      };
      // In a conversation with answers from the Central, a tool runs only with the user's yes: this once, or always for
      // that Central and that kind of tool (askRemoteTool).
      const allowed = !linkTaint.isTainted(mine) || await untilStopped(askRemoteTool(li, mine, call, ctl.signal), ctl.signal);
      if (typeof allowed === 'string') msg.auto = allowed;
      const res = allowed ? await untilStopped(boundedTool(call, ctx), ctl.signal)
        : { result: { ...msg.call, error: t('toolDenied') }, text: linkTaint.deniedResult(lang) };
      delete msg.webLive;
      // Any tool that is not memory taints the turn: what it returned is not the user's word, so a save after it can
      // only become a proposal.
      mt?.tool(call.tool);
      delete msg.live;
      msg.result = res.result;
      const listed = call.tool === 'memory.list';
      lastText = listed ? t('anythingElse') : (res.say ?? res.text);    // what the visitor may read if the turn closes on it
      lastTool = call.tool;
      // A web result is a page's text for the model, never an answer for the visitor: if the turn closes on it
      // (the model repeats the call, or runs out of steps), it closes with one sentence and the sources.
      if (call.tool.startsWith('web.') && !res.result?.error) {
        const found = res.result?.items?.length ? res.result.items : res.result?.url ? [{ title: res.result.title || res.result.url, url: res.result.url }] : [];
        for (const it of found) if (it?.url && !webSources.some((x) => x.url === it.url)) webSources.push({ title: String(it.title || it.url), url: it.url });
        lastText = webClose(webSources);
        if (asks !== null && res.result?.items?.length) searched.add(asks);
      }
      paintBot(li, msg);
      scrollEnd();
      mine.messages.push(msg);
      stepPushed = true;
      const hint = res.text.startsWith('ERROR') && !res.end ? (lang === 'es' ? '\n(Reanaliza este error y reintenta con la corrección.)' : '\n(Look at this error again and retry with the fix.)') : '';
      const resultMsg = { role: 'user', content: `[result ${call.tool}]\n${listed ? t('listKept') : where === 'central' && call.tool.startsWith('web.') && !hint ? forCentral(res.text) : res.text}${hint}`, meta: 'result' };
      if (listed) liveResults.set(resultMsg, `[result ${call.tool}]\n${res.text}${hint}`);
      mine.messages.push(resultMsg);
      mine.updated = Date.now();
      await store.put(mine);
      if (res.end) { msg = null; break; }
      if (step === lastStep() - 1 && webSources.length && lastTool.startsWith('web.')) { composing = true; continue; }
      if (step === lastStep() - 1) {
        li = appendBot();
        msg = { role: 'assistant', content: lastText && !lastText.startsWith('ERROR') ? lastText : t('anythingElse'), thinking: '' };
        markClosedOn(msg, lastTool, lastText);
        stepPushed = false;
      }
    }
  } catch (e) {
    if (e?.code === 'stalled' && !ctl.signal.aborted && msg && !stepPushed) {
      // The model stopped answering (STALL_MS without a word): what it wrote stays; if that was nothing, or only the
      // start of a tool call, what the web brought this turn; with nothing at all, the error and «Try again».
      const p = stepReason === false ? { thinking: '', content: raw } : split(raw);
      const wrote = stripEcho(p.content.trim());
      const words = writingTool(wrote) ? writingTool(wrote).before : wrote;
      msg.thinking = p.thinking;
      if (words || webSources.length) {
        msg.content = words || webClose(webSources, true);
        msg.note = 'stalled';
      } else {
        failed = true;
        showError(li, Object.assign(new Error(t('stalled')), { key: 'stalled' }), () => { if (!turn && chat === mine) answer(li); });
      }
    } else if (ctl.signal.aborted || e?.name === 'AbortError') {
      if (msg && !stepPushed) {
        // Keep what was written before the stop, exactly as it was on screen.
        const p = stepReason === false ? { thinking: '', content: raw } : split(raw);
        msg.thinking = p.thinking; msg.content = p.content.trim();
        if (msg.call) msg.result = msg.result || { ...msg.call, error: t('stopped') };
        delete msg.live;
        msg.stopped = true;
        if (stage === 'gate') msg.note = 'noAnswer';
      }
    } else {
      failed = true;
      // What the web brought this turn is still worth reading above the error (shown, not kept: the error has a retry).
      if (msg && !stepPushed && webSources.length && !String(msg.content || '').trim()) msg.content = webClose(webSources, true);
      showError(li, e, () => { if (!turn && chat === mine) answer(li); });
      if (friendly(e) === 'errLost') { loading = null; setModelState('cached'); }
    }
  } finally {
    clock.stop();
    finished = true;
    turn = null;
    setBusy(false);
    // A turn that ended while the tab was hidden: the count to let the model go starts now.
    if (document.hidden) watchHidden();
    if (msg && !stepPushed && onlyAttach && !msg.stopped && (msg.content || '').trim()) msg.seenChips = true;
    if (msg && !stepPushed) {
      // A step stopped while it was writing a tool call keeps its words, not the half-written call.
      if (msg.stopped && !msg.call && writingTool(msg.content)) msg.content = writingTool(msg.content).before;
      paintBot(li, msg);
      if (msg.content || msg.thinking || msg.stopped) {
        if (!li.querySelector('.err')) {
          mine.messages.push(msg);
          mine.updated = Date.now();
          await store.put(mine);
          // The thumbs: only now is the answer part of the chat as stored (paintBot ran before the push).
          paintFbRow(li, msg);
        }
      }
      paintReport();
      // Reasoning used the whole budget and left no answer: answer again at once without the reasoning step, once,
      // instead of waiting for the visitor to find the button. Seen with app requests, where the small model plans the
      // whole page in its reasoning and runs out before writing it.
      if (msg.note === 'cut' && chat === mine && stepReason !== false && !msg.stopped) {
        setTimeout(() => retryWithoutReasoning(li, mine, msg), 0);
      } else if (msg.note === 'cut' && chat === mine) {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'mini-btn'; b.dataset.noReason = '';
        const label = () => { b.textContent = t('noReason'); };
        live(label);
        const m = msg;
        b.addEventListener('click', () => { repaints.delete(label); retryWithoutReasoning(li, mine, m); }, { once: true });
        li.append(b);
      }
    }
    if (chat === mine && !(voice && voice.mode === 'conversation')) ui.input.focus({ preventScroll: true });
    voice?.turnEnded({ msg: msg && !msg.stopped && !failed && !msg.call ? msg : null });
  }
  // After the final answer of a typed turn: the facts that were in context, and at most one proposal from what the user
  // wrote («I live in Valencia» → «Remember this?»). The turn is already over: the user can type meanwhile.
  if (mt && msg && !failed && !msg.stopped && !msg.call && msg.content && chat === mine) await afterTurn(li, msg, mt, mine).catch(() => {});
}

async function memoryTurn(mine, where = 'local') {
  if (!(await memory.load())) return null;
  if (!mine.memConv) { mine.memConv = memory.newConv(); await store.put(mine); }
  const entry = MODELS[device.id];
  const central = where === 'central' ? centralKey() : '';
  return memory.beginTurn({
    messages: mine.messages, conv: mine.memConv, incognito: !!mine.incognito,
    // On the processor the engine keeps a shorter context than the registry's (its cache is f32, in the same tab as
    // the weights): the memory must pack for that one.
    // On the Central, for the Central's.
    model: central ? { id: central, ctx: contextOf('central') } : { id: device.id, ctx: (device.cpu && engine?.contextoEfectivo?.()) || (Number.isFinite(entry?.ctx) ? entry.ctx : null) },
  });
}

async function afterTurn(li, msg, mt, mine) {
  const state = memory.proposalState(mine, await store.get(mine.id).catch(() => null));
  const f = await mt.finish({ state });
  if (state.proposed > (mine.memProposed | 0)) {
    memory.keepProposalState(mine, state);
    if (await store.get(mine.id).catch(() => null)) await store.put(mine);
  }
  if (f.used) {
    const slot = el('div', 'mem-used');
    li.append(slot);
    memory.used(slot, f.used);
  }
  if (!f.proposal) return;
  // A «Yes» needs the chat's grant: the grant card comes first, and the proposal only if the user allows it.
  if (await memory.needsGrant()) {
    const ok = await askMemory(li, { type: 'grant' }, new AbortController().signal).catch(() => false);
    if (!ok) return;
  }
  msg.memCard = f.proposal;
  freshCards.add(msg);
  paintMemCard(li, msg);
  if (mine.messages.includes(msg)) await store.put(mine);
}

// The memory's grant card, in the step that wants to save: resolves with the user's answer.
function askMemory(li, c, signal) {
  voice?.attention();
  return new Promise((resolve, reject) => {
    const slot = el('div', 'mem-ask');
    li.append(slot);
    scrollEnd(true);
    const end = (ok) => { slot.remove(); memory.noteGrant(ok); resolve(ok); };
    memory.card(slot, c, { onGranted: end });
    slot.querySelector('button')?.focus({ preventScroll: true });
    signal.addEventListener('abort', () => { slot.remove(); reject(Object.assign(new Error('stopped'), { name: 'AbortError' })); }, { once: true });
  });
}



// ---------- Sidebar drawer and apps sheet ----------
// On a computer the menu can be hidden (remembered in this browser); on a phone it is the drawer below.
const SIDE_KEY = 'elffuss.side.hidden';
let sideHidden = (() => { try { return localStorage.getItem(SIDE_KEY) === '1'; } catch { return false; } })();
const wide = () => matchMedia('(min-width: 900px)').matches;
function keepSide() { try { localStorage.setItem(SIDE_KEY, sideHidden ? '1' : '0'); } catch { /* private mode */ } }
function setSide(hidden) { $('app')?.classList.toggle('side-collapsed', !!hidden); }
setSide(sideHidden);
let opener = null;
function openSide(btn) {
  opener = btn;
  ui.side.classList.add('is-open');
  ui.scrim.hidden = false;
  btn?.setAttribute('aria-expanded', 'true');
  ui.side.querySelector('.new-chat, .chat-open, a')?.focus();
}
function closeSide() {
  if (!ui.side.classList.contains('is-open')) return;
  ui.side.classList.remove('is-open');
  ui.scrim.hidden = true;
  for (const b of document.querySelectorAll('[data-open-side]')) b.setAttribute('aria-expanded', 'false');
  opener?.focus();
}

// The install entry in the menu opens its box under the top bar: the drawer gets out of the way.
$('install-entry')?.addEventListener('click', () => closeSide());

function appListClone() {
  const frag = document.createDocumentFragment();
  const nav = $('apps-nav');
  // Both groups, tools first and then the apps, each with its «all» link; the ids of the headings are not copied.
  // In the sheet and on the no-WebGPU screen they do not fold: each group is its heading and its list.
  const groups = nav.querySelector('.app-groups').cloneNode(true);
  for (const el of groups.querySelectorAll('[id]')) el.removeAttribute('id');
  for (const d of groups.querySelectorAll('details.side-group')) {
    const h = d.querySelector('summary .side-h');
    d.querySelector('summary').remove();
    d.replaceWith(...(h ? [h] : []), ...d.childNodes);
  }
  frag.append(groups);
  return frag;
}

// The menu's folding groups (Your apps, Tools, Apps), under the chats: each one stays as the visitor left it, in
// this browser. Until then Tools and Apps are open, and Your apps is open while there are few chats and folded
// from four chats on, so the chats keep the room.
const GROUPS_KEY = 'elffuss.side.groups';
const sideGroups = (() => { try { return JSON.parse(localStorage.getItem(GROUPS_KEY) || '{}') || {}; } catch { return {}; } })();
for (const d of document.querySelectorAll('.side .side-group')) {
  const k = d.dataset.group;
  if (typeof sideGroups[k] === 'boolean') d.open = sideGroups[k]; else d.dataset.auto = '';
  d.addEventListener('toggle', () => {
    // The browser may fold two quick changes into one event: what autoGroups() set is told by the state, not by a flag.
    if ('auto' in d.dataset && d.open === d._autoOpen) return;
    delete d.dataset.auto;
    sideGroups[k] = d.open;
    try { localStorage.setItem(GROUPS_KEY, JSON.stringify(sideGroups)); } catch { /* private mode */ }
  });
}
function autoGroups(chats) {
  for (const d of document.querySelectorAll('.side .side-group[data-auto]')) {
    const open = d.dataset.group !== 'mine' || chats < 4;
    d._autoOpen = open;
    if (d.open !== open) d.open = open;
  }
}

// ---------- Language ----------
function applyLang(value) {
  lang = value;
  root.lang = value;
  memory.setLang(value);
  document.title = kidsApp ? 'Elffuss Kids' : t('title');
  for (const b of document.querySelectorAll('[data-set-lang]')) b.setAttribute('aria-pressed', String(b.dataset.setLang === value));
  for (const el of document.querySelectorAll(`[data-aria-${value}]`)) el.setAttribute('aria-label', el.getAttribute(`data-aria-${value}`));
  for (const el of document.querySelectorAll(`[data-ph-${value}]`)) el.setAttribute('placeholder', el.getAttribute(`data-ph-${value}`));
  for (const el of document.querySelectorAll(`[data-title-${value}]`)) el.setAttribute('title', el.getAttribute(`data-title-${value}`));
  for (const fn of repaints) fn();
  for (const li of ui.thread.querySelectorAll('.msg-bot')) {
    const s = li.querySelector('.stamp'); if (s) s.textContent = t('stopped');
    const sm = li.querySelector('.think:not(.is-live) summary'); if (sm) sm.textContent = t('reasoning');
    if (li._msg?.call && li.querySelector('.tool-card')) paintCard(li, li._msg);
    if (li._msg?.memCard) paintMemCard(li, li._msg);
    if (li._msg) paintFbRow(li, li._msg);
  }
  if ($('mem-sheet')?.open) memory.panelFrame($('mem-sheet-body'), { height: narrow() ? '70dvh' : 'min(70dvh, 38rem)' });
  panel.repaint();
}

// ---------- Wiring ----------
function autosize() {
  ui.input.style.height = 'auto';
  ui.input.style.height = Math.min(ui.input.scrollHeight, innerHeight * 0.4) + 'px';
  ui.send.disabled = !!turn || !canSend();
}
const canSend = () => !!ui.input.value.trim() || (pending.length > 0 && pending.every((p) => p.rec));

// ---------- Attachments (the «+» of the box) ----------
// Document, Photo or video, and on a phone Camera: each file is read here at once (attach.js) and waits as a chip
// above the box until the message goes. Nothing is uploaded.
const pending = [];                  // { file, rec?, error?, li }
function paintChips() {
  const ul = $('att-chips');
  ul.textContent = '';
  ul.hidden = !pending.length;
  if (typeof recChip !== 'undefined' && recChip.state) paintRecChip();
  for (const p of pending) {
    const li = el('li', 'att-chip' + (p.error ? ' is-error' : p.rec ? '' : ' is-reading'));
    const kind = p.rec?.kind || kindOf(p.file) || 'doc';
    li.insertAdjacentHTML('afterbegin', svg(kind === 'image' ? 'i-image' : kind === 'video' ? 'i-video' : kind === 'audio' ? 'i-audio' : 'i-doc'));
    li.append(el('span', 'att-chip-name', p.file.name || p.rec?.name || ''));
    li.append(el('span', 'att-chip-state', p.error ? p.error : p.rec ? p.rec.id : t('attReading')));
    const x = el('button', 'att-chip-x'); x.type = 'button'; x.innerHTML = svg('i-close');
    x.setAttribute('aria-label', t('attRemove', p.file.name || ''));
    x.addEventListener('click', () => { pending.splice(pending.indexOf(p), 1); paintChips(); autosize(); });
    li.append(x);
    ul.append(li);
  }
}
repaints.add(paintChips);

async function addFiles(files) {
  for (const file of files) {
    const p = { file, rec: null, error: null };
    pending.push(p);
    paintChips();
    if (!kindOf(file)) { p.error = t('attUnsupported'); paintChips(); continue; }
    (linkOn && /^image\//.test(file.type) ? centralCode(file) : Promise.resolve(null)).then((code) => {
      if (code) {
        const i = pending.indexOf(p);
        if (i >= 0) pending.splice(i, 1);
        paintChips(); autosize();
        openLinkSheet(code);
        return;
      }
      return attachFile(file, { base: AI_BASE, chat: chat?.id || null })
        .then((rec) => { p.rec = rec; }, (e) => { console.warn('[chat] attach', e); p.error = t('attFailed'); })
        .finally(() => { paintChips(); autosize(); paintLibCounts(); });
    });
  }
  autosize();
}

// A picture of a Central's code, taken with «+ → Cámara» or picked from the photos (the owner, 2026-11-27: he pointed the
// camera of the «+» at the code and it only took a picture). It is not attached: the pairing code carries a one-time
// secret, and an attachment stays in the chat's history. Nor does the picture pair: only the reader inside «Tu Central»
// pairs (SPEC §5.3, threat T6), so that a code that arrives as a picture, from a message or a poster, cannot pair this
// phone. «Tu Central» opens instead, with a line that says why, ready to read the code. The Central's step-1 code (only
// the address, to install; no secret) means the same wish, and its line says to go on to step 2 on the Central. The text
// read is only matched here and dropped. BarcodeDetector where the browser has one, else the same pinned jsQR as the Link
// reader. Answers 'pair', 'install' or null.
const CENTRAL_PAIR = 'https://link.elffuss.com/p#';
const CENTRAL_INSTALL = 'https://link.elffuss.com/p';
let qrReader = null;
async function centralCode(file) {
  try {
    const bmp = await createImageBitmap(file);
    const k = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));   // a phone photo is ~12 MP; a code fills a good part of it
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(bmp.width * k));
    c.height = Math.max(1, Math.round(bmp.height * k));
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(bmp, 0, 0, c.width, c.height);
    bmp.close?.();
    let text = null;
    if ('BarcodeDetector' in globalThis) {
      try { text = (await new BarcodeDetector({ formats: ['qr_code'] }).detect(c))[0]?.rawValue ?? null; } catch { text = null; }
    }
    if (!text) {
      qrReader ??= import('./vendor/jsQR.js').then(() => globalThis.jsQR || null, () => null);
      const jsQR = await qrReader;
      if (jsQR) {
        const img = g.getImageData(0, 0, c.width, c.height);
        text = jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' })?.data ?? null;
      }
    }
    if (typeof text !== 'string') return null;
    return text.startsWith(CENTRAL_PAIR) ? 'pair' : text === CENTRAL_INSTALL ? 'install' : null;
  } catch {
    return null;   // not a picture this browser can decode: attached as before
  }
}

// ---------- Voice notes (the microphone of the box) ----------
// Hold it and release to send, as in WhatsApp, or tap it once to start and once more to send. The note is written down
// here by Whisper (media.transcribe, with the chat's language set: Whisper without one writes English), shown as an
// audio card, and its words go to the model as the user's message. Nothing leaves the device.
let recording = null;                // { rec, timer, at, held }
let voiceCtl = null;
const recChip = { state: null, text: '' };   // 'rec' | 'busy' | 'error'
function paintRecChip() {
  const ul = $('att-chips');
  ul.querySelector('.rec-chip')?.remove();
  if (!recChip.state) { ul.hidden = !pending.length && !ul.querySelector('.rec-li'); return; }
  const li = el('li', 'att-chip rec-chip' + (recChip.state === 'rec' ? ' is-rec' : recChip.state === 'error' ? ' is-error' : ' is-reading'));
  li.insertAdjacentHTML('afterbegin', svg('i-mic'));
  const txt = el('span', 'att-chip-name', recChip.text);
  txt.setAttribute('aria-live', 'polite');
  li.append(txt);
  if (recChip.state !== 'busy') {
    const x = el('button', 'att-chip-x'); x.type = 'button'; x.innerHTML = svg('i-close');
    x.setAttribute('aria-label', t('recCancel'));
    x.addEventListener('click', () => { if (recording) cancelRecording(); recChip.state = null; paintRecChip(); });
    li.append(x);
  }
  ul.prepend(li);
  ul.hidden = false;
}
function setMic(on) { const b = $('mic-btn'); b.classList.toggle('is-rec', on); b.setAttribute('aria-pressed', String(on)); b.title = on ? t('recHint') : b.getAttribute(`data-title-${lang}`); }
const clock = (sec) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;

// While it records: the live waveform panel (attach.js recorderPanel) in place of the chip, with its own «Cancelar» and
// «Enviar»; the owner: «se tiene que ver la onda que está capturando».
function cancelRecording() {
  if (!recording) return;
  recording.rec.cancel(); clearInterval(recording.timer); recording.panel?.destroy(); recording = null;
  setMic(false); recChip.state = null; paintRecChip();
  $('att-chips').querySelector('.rec-li')?.remove();
}
async function beginRecording() {
  try {
    const rec = await startRecording();
    recording = { rec, at: performance.now(), held: true, timer: 0 };
    const panel = recorderPanel(rec, { lang, onCancel: () => cancelRecording(), onSend: () => finishRecording() });
    recording.panel = panel;
    const ul = $('att-chips');
    const li = el('li', 'rec-li');
    li.append(panel.el);
    ul.prepend(li);
    ul.hidden = false;
    recChip.state = null;
    setMic(true);
  } catch (e) {
    console.warn('[chat] microphone', e);
    recChip.state = 'error'; recChip.text = t('micDenied'); paintRecChip();
  }
}

async function finishRecording() {
  const r = recording;
  if (!r) return;
  recording = null;
  clearInterval(r.timer);
  r.panel?.destroy();
  $('att-chips').querySelector('.rec-li')?.remove();
  setMic(false);
  const { blob, seconds, peaks } = await r.rec.stop();
  if (seconds < 0.6 || !blob.size) { recChip.state = null; paintRecChip(); return; }
  recChip.state = 'busy'; recChip.text = t('transcribing'); paintRecChip();
  const ctl = new AbortController();
  voiceCtl = ctl;
  // Where the download question goes the first time: its own item in the thread, gone once answered.
  const holder = el('li', 'msg msg-note');
  ui.thread.append(holder);
  ui.main.classList.remove('is-empty');
  mediaUi = { li: holder, signal: ctl.signal };
  try {
    const samples = await toMono16k(blob);
    const out = await media.transcribe(samples, { signal: ctl.signal, lang, language: lang, onProgress: (p) => { recChip.text = `${t('transcribing')} ${p.text && p.text !== t('transcribing') ? '· ' + p.text : ''}`.trim(); paintRecChip(); } });
    if (out.text) {
      const rec = await keepVoiceNote(blob, seconds, { chat: chat?.id || null, transcript: out.text, peaks });
      recChip.state = null; paintRecChip();
      send(out.text, { attach: [rec] });
    } else if (out.reason === 'denied') { recChip.state = null; paintRecChip(); }
    else { recChip.state = 'error'; recChip.text = out.error || t('voiceEmpty'); paintRecChip(); }
  } catch (e) {
    if (e?.name !== 'AbortError') { console.warn('[chat] voice note', e); recChip.state = 'error'; recChip.text = t('voiceEmpty'); paintRecChip(); }
    else { recChip.state = null; paintRecChip(); }
  } finally {
    holder.remove();
    mediaUi = null; voiceCtl = null;
    if (chat === null || !chat.messages.length) ui.main.classList.toggle('is-empty', !ui.thread.children.length);
  }
}

function wireMic() {
  const mic = $('mic-btn');
  if (!mic || mirror || !canRecord()) return;
  mic.hidden = false;
  // Pointer: press starts; a release after a hold sends; a quick tap leaves it recording until the next tap.
  mic.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || voiceCtl) return;
    if (recording) { finishRecording(); return; }
    beginRecording();
  });
  mic.addEventListener('pointerup', () => {
    if (!recording?.held) return;
    recording.held = false;
    if (performance.now() - recording.at >= 400) finishRecording();
  });
  // Keyboard (Enter or Space): a click with no pointer toggles.
  mic.addEventListener('click', (e) => {
    if (e.detail !== 0 || voiceCtl) return;
    if (recording) finishRecording(); else beginRecording().then(() => { if (recording) recording.held = false; });
  });
  addEventListener('keydown', (e) => { if (e.key === 'Escape' && recording) cancelRecording(); });
  // Holding the microphone on a phone: sliding the finger left cancels, as in WhatsApp.
  let startX = null;
  mic.addEventListener('pointerdown', (e) => { startX = e.clientX; });
  addEventListener('pointermove', (e) => { if (recording?.held && startX != null && e.clientX - startX < -80) { startX = null; cancelRecording(); } });
  addEventListener('pointerup', () => { startX = null; });
}

function wireAttach() {
  const btn = $('att-btn'), menu = $('att-menu');
  if (!btn) return;
  const docIn = $('att-doc'), mediaIn = $('att-media'), camIn = $('att-camera');
  docIn.accept = DOC_ACCEPT;
  // The camera entry only where there is one to point: a phone or a tablet. On a phone it is in the bar at the bottom
  // too, the same camera.
  const camTab = $('tab-camera');
  if (matchMedia('(pointer: coarse)').matches) {
    menu.querySelector('[data-att="camera"]').hidden = false;
    if (camTab) camTab.hidden = false;
  }
  camTab?.addEventListener('click', () => camIn.click());
  // «Vincular con tu Central» too, on a phone or tablet not paired yet: the «+» is where the owner looked for a camera that
  // reads the Central's code.
  const centralItem = menu.querySelector('[data-att="central"]');
  const close = () => { menu.hidden = true; btn.setAttribute('aria-expanded', 'false'); };
  btn.addEventListener('click', () => {
    const open = menu.hidden;
    if (open && centralItem) {
      let paired = !!link?.status.hub;
      try { paired ||= localStorage.getItem(LINK_FLAG) === '1'; } catch { /* storage blocked */ }
      centralItem.hidden = !(linkOn && matchMedia('(pointer: coarse)').matches && !paired);
    }
    menu.hidden = !open;
    btn.setAttribute('aria-expanded', String(open));
    if (open) menu.querySelector('button:not([hidden])')?.focus();
  });
  document.addEventListener('click', (e) => { if (!menu.hidden && !e.target.closest('.att-wrap')) close(); });
  menu.addEventListener('keydown', (e) => { if (e.key === 'Escape') { close(); btn.focus(); } });
  for (const b of menu.querySelectorAll('[data-att]')) {
    b.addEventListener('click', () => {
      close();
      if (b.dataset.att === 'central') return openLinkSheet();
      if (b.dataset.att === 'person') return people?.pick();
      ({ doc: docIn, media: mediaIn, camera: camIn })[b.dataset.att].click();
    });
  }
  for (const input of [docIn, mediaIn, camIn]) {
    input.addEventListener('change', () => { addFiles([...input.files]); input.value = ''; ui.input.focus(); });
  }
  // A picture pasted or dropped on the box is an attachment too.
  ui.input.addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files || [])];
    if (files.length) { e.preventDefault(); addFiles(files); }
  });
  ui.form.addEventListener('dragover', (e) => { if (e.dataTransfer?.types?.includes('Files')) e.preventDefault(); });
  ui.form.addEventListener('drop', (e) => {
    const files = [...(e.dataTransfer?.files || [])];
    if (files.length) { e.preventDefault(); addFiles(files); }
  });
}

// Text that arrives in the box by pasting or dropping is not typed: the message it ends up in cannot ground a memory.
let pasted = false;
function wire() {
  ui.input.addEventListener('input', () => { if (!ui.input.value) pasted = false; autosize(); voice?.userTyped(); });
  ui.input.addEventListener('paste', () => { pasted = true; });
  ui.input.addEventListener('drop', () => { pasted = true; });
  ui.input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); ui.form.requestSubmit(); }
  });
  // ↑ and ↓ go through the messages sent, as in a terminal (input-history.js). A message brought back counts as pasted,
  // not typed: only what is typed now can ground a memory.
  const sentHistory = inputHistory(ui.input, {
    chats: () => store.list(), current: () => chat,
    skip: () => !!recording || voice?.mode === 'conversation',
    onSet: () => { pasted = !!ui.input.value; autosize(); },
  });
  // On a phone, a press on Send or «+» leaves the focus in the box until the click arrives. Taking it away gave the bar its
  // lower padding back (chat.css, .dock) between the press and the release: the bar went up, the release fell under the
  // button and nothing was sent (the owner, 2026-12-28, iPhone). Once sent, the keyboard goes, as before.
  const touch = matchMedia('(hover: none) and (pointer: coarse)');
  for (const b of [ui.send, $('att-btn')]) b?.addEventListener('mousedown', (e) => { if (touch.matches) e.preventDefault(); });
  ui.form.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = ui.input.value.trim();
    // «dile a Vilma …» or «@Vilma …»: for a person, never for the model; a card shows what goes (people/ui.js)
    if (text && people && !pending.some((p) => p.rec) && people.intercept(text)) {
      ui.input.value = '';
      autosize();
      return;
    }
    if (!canSend() || turn) return;
    if (touch.matches && e.submitter === ui.send) ui.input.blur();
    const typed = !pasted;
    const attach = pending.filter((p) => p.rec).map((p) => p.rec);
    pending.length = 0;
    paintChips();
    ui.input.value = '';
    pasted = false;
    autosize();
    sentHistory.sent(text);
    send(text, { typed, attach });
  });
  ui.stop.addEventListener('click', () => { voice?.stopPressed(); stopTurn(); });
  $('fb-report')?.addEventListener('click', report);
  wireAttach();
  wireMic();
  for (const b of document.querySelectorAll('[data-new-chat]')) b.addEventListener('click', () => { startNew(); closeSide(); });
  // The chats open from the top bar on a computer with the menu hidden, and from the bar at the bottom on a phone.
  for (const b of document.querySelectorAll('[data-open-side]')) b.addEventListener('click', (e) => {
    if (wide() && $('app').classList.contains('side-collapsed')) { sideHidden = false; keepSide(); setSide(false); return; }
    openSide(e.currentTarget);
  });
  document.querySelector('[data-collapse-side]')?.addEventListener('click', () => {
    sideHidden = true; keepSide(); setSide(true);
    document.querySelector('.topbar [data-open-side]')?.focus({ preventScroll: true });
  });
  for (const b of document.querySelectorAll('[data-close-side]')) b.addEventListener('click', closeSide);
  ui.scrim.addEventListener('click', closeSide);
  document.querySelector('[data-open-apps]')?.addEventListener('click', () => {
    const body = $('sheet-body');
    if (!body.firstChild) {
      body.append(appListClone());
      // «Tu Central» first: on a phone this sheet is where the apps and tools are looked for.
      if (linkOn) {
        // Built like the tool rows (app-link: an icon, the name and a line under it), with the page's two languages.
        const ns = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(ns, 'svg');
        svg.setAttribute('class', 'tool-icon');
        svg.setAttribute('aria-hidden', 'true');
        const use = document.createElementNS(ns, 'use');
        use.setAttribute('href', '#i-window');
        svg.append(use);
        const two = (cls, en, es) => {
          const s = document.createElement('span');
          s.className = cls;
          const a = document.createElement('span'); a.dataset.l = 'en'; a.textContent = en;
          const b = document.createElement('span'); b.dataset.l = 'es'; b.lang = 'es'; b.textContent = es;
          s.append(a, b);
          return s;
        };
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'app-link tool-link sheet-central';
        row.append(svg, two('app-name', 'Your Central', 'Tu Central'), two('app-line', 'Use your computer from this phone', 'Usa tu ordenador desde este móvil'));
        row.addEventListener('click', () => { ui.sheet.close(); openLinkSheet(); });
        body.prepend(row);
      }
      // The Gallery and Your documents next, before the tools: on a phone this sheet is the first place looked in.
      const shelf = document.createElement('ul');
      shelf.className = 'app-list sheet-lib';
      // In the page's two languages, as the rest of the sheet (it is built once).
      const both = (cls, en, es) => {
        const x = el('span', cls);
        const a = el('span', null, en); a.dataset.l = 'en';
        const b = el('span', null, es); b.dataset.l = 'es'; b.lang = 'es';
        x.append(a, b);
        return x;
      };
      for (const [which, ic, en, es] of [['gallery', 'i-image', ['Gallery', 'Your photos, and what Elffuss made for you'], ['Galería', 'Tus fotos y lo que Elffuss ha hecho para ti']],
        ['docs', 'i-doc', ['Documents', 'Your documents, and what Elffuss wrote'], ['Documentos', 'Tus documentos y lo que Elffuss escribe']]]) {
        const li = document.createElement('li');
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'app-link tool-link sheet-lib-row';
        b.dataset.openLib = which;
        b.insertAdjacentHTML('afterbegin', svg(ic, 'tool-icon'));
        b.append(both('app-name', en[0], es[0]), both('app-line', en[1], es[1]));
        b.addEventListener('click', () => openLib(which, b));
        li.append(b);
        shelf.append(li);
      }
      body.querySelector('.sheet-central') ? body.querySelector('.sheet-central').after(shelf) : body.prepend(shelf);
    }
    ui.sheet.showModal();
  });
  for (const b of document.querySelectorAll('.side [data-open-lib]')) b.addEventListener('click', () => openLib(b.dataset.openLib, b));
  $('back-to-media')?.addEventListener('click', () => { if (history.state?.libBack === backMark) history.back(); else backToMedia(); });
  // A picture of the chat opens big in the Gallery's viewer, by a tap or by the keyboard.
  const openPicture = (e) => {
    const img = e.target.closest?.('img.media-el[data-media-id]');
    if (!img || (e.type === 'keydown' && e.key !== 'Enter' && e.key !== ' ')) return;
    e.preventDefault();
    lib.open('gallery', img.dataset.mediaId).catch(() => {});
  };
  ui.thread.addEventListener('click', openPicture);
  ui.thread.addEventListener('keydown', openPicture);
  paintLibCounts();
  document.querySelector('[data-close-apps]')?.addEventListener('click', () => ui.sheet.close());
  $('mem-link')?.addEventListener('click', (e) => openMemory(e.currentTarget));
  document.querySelector('[data-close-mem]')?.addEventListener('click', closeMemory);
  $('mem-sheet')?.addEventListener('close', onMemoryClosed);
  $('mem-sheet')?.addEventListener('click', (e) => { if (e.target === e.currentTarget) closeMemory(); });
  ui.sheet.addEventListener('click', (e) => { if (e.target === ui.sheet) ui.sheet.close(); });
  addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSide(); });
  document.addEventListener('click', (e) => {
    const toggle = e.target.closest?.('[data-set-lang]');
    if (!toggle) return;
    const value = toggle.dataset.setLang === 'es' ? 'es' : 'en';
    applyLang(value);
    try { localStorage.setItem('elffuss-lang', value); } catch { /* — */ }
    try {
      const url = new URL(location.href);
      if (url.searchParams.has('lang')) { url.searchParams.set('lang', value); history.replaceState(null, '', url); }
    } catch { /* — */ }
  });
}

async function boot() {
  // The panel first: the language pass repaints it.
  panel.init({ t, onFix: (name, error) => {
    if (turn || !device.ok) return;
    if (narrow()) panel.close();
    send(t('fixAsk', name, error));          // the app's error text, not the user's words: not typed
  }, onChange: () => {
    for (const li of document.querySelectorAll('.mine-item')) {
      if (li.textContent === panel.openName()) li.setAttribute('aria-current', 'true'); else li.removeAttribute('aria-current');
    }
  } });
  applyLang(lang);
  mountNote($('main'));
  // «Tu versión»: the user's theme from Claw (through the bridge, with a time limit) or one accepted from a link;
  // none, the official look. Its words repaint like a language change.
  startTheme({ bridge, onTexts: () => { applyLang(lang); paintList(); } }).catch((e) => console.warn('[chat] theme', e));
  wire();
  // The app open inside the page is marked in the sidebar, like the open chat.
  appview.start({
    central: centralHook,
    // on the Central's own computer, not the tools with their own models, and the owner's apps only to the owner
    offered: offeredHere,
    // What a tool made inside the page (Imagen, Vídeo), kept in the Gallery with no chat.
    keep: (item) => putMedia({ ...item, source: 'made', chat: null }).then(paintLibCounts, (e) => console.warn('[chat] keep', e)),
    onChange: (key) => {
    if (wide()) setSide(key ? true : sideHidden);
    for (const l of document.querySelectorAll('.app-link')) {
      let host = ''; try { host = new URL(l.href).host; } catch { /* — */ }
      if (key && host.startsWith(key + '.')) l.setAttribute('aria-current', 'page'); else l.removeAttribute('aria-current');
    }
  } });
  autosize();
  // The shared memory: its modules are this site's own files; the store answers through a hidden frame.
  memory.onChange(() => { paintMine(); });
  // A save queued while the store was down, and the chat has no grant yet: the grant card, under the latest answer.
  memory.watchQueued((c) => {
    const li = [...ui.thread.querySelectorAll('.msg-bot')].pop();
    return li ? askMemory(li, c, new AbortController().signal) : undefined;
  });
  // The memory's store is asked once as soon as the page is up, before a model starts loading: its frame connects
  // while the page is idle, instead of on the first turn, when the model's loading keeps the page busy.
  memory.load().then((m) => {
    if (!m) return;
    paintMemToggle(); paintMine(); repaintMemCards();
    if (!mirror) memory.probe().then((ok) => setMemDown(!ok), () => setMemDown(true));
  });
  // Claw may have changed the apps or the memory in another tab: look again when this one comes back.
  addEventListener('focus', () => paintMine());
  document.addEventListener('visibilitychange', () => { if (!document.hidden) paintMine(); });
  let last = null;
  try { last = localStorage.getItem(CURRENT); } catch { /* — */ }
  if (last) await within(() => openChat(last), BOOT_MS.chat, null, 'opening the last chat'); else paintList();

  // The Central's own computer: every turn goes to the Central (link/where.js), nothing is downloaded or loaded here.
  if (seat.local) {
    Object.assign(device, { ok: true, remote: true });
    globalThis.__chatDevice = { ...device };
    markDetected(); markChecked();
    kids?.refresh();
    return;
  }

  try {
    Object.assign(device, await within(pickDevice, BOOT_MS.device, () => (cpuCan() && MODELS['lfm3-1.7b-q4']
      ? { ok: true, id: 'lfm3-1.7b-q4', cpu: true, why: 'timeout' } : { ok: false, why: 'whyNoAdapter' }), 'choosing the device'));
    // What this tab runs, for the Web Inspector of a phone: the model, processor or graphics card, and why.
    globalThis.__chatDevice = { ...device, forcedCpu: FORCE_CPU, askedCpu: CPU_ASKED, touch: TOUCH_DEVICE };
    markDetected();
    if (!device.ok) { showNoGpu(device.why); return; }
    if (await within(isolateForCpu, BOOT_MS.isolate, false, 'isolating the page')) return;   // the page reloads isolated
    setModelState('checking');
    // Not known in time: «missing» (the load still finds a stored model and does not download it), corrected when the
    // store answers.
    const asking = isCached();
    const cached = await within(asking, BOOT_MS.cached, null, 'asking whether the model is stored');
    setModelState(cached ? 'cached' : 'missing');
    if (cached === null) asking.then((c) => { if (c && modelState === 'missing') setModelState('cached'); }, () => {});
  } finally {
    // Whatever happened above, a turn never waits forever for the start, and the voice control appears.
    markDetected(); markChecked();
    if (device.ok) startVoice();
    // Elffuss Kids: now it is known whether this device can run Elffuss by itself (the door's «Usar solo en este
    // aparato», what sleeps on the clearing).
    kidsDoor?.refresh();
    kids?.refresh();
  }
}

// The start failed outright: said in the page, not only in the console.
function showBootError(e) {
  console.error('[chat] boot failed', e);
  try {
    ui.fine.hidden = false;
    ui.fine.textContent = t('bootFailed', String(e?.message || e).slice(0, 160));
  } catch { /* the page itself is not there */ }
}

// The voice mode: its control in the top bar, the reading aloud and the conversation screen (voice.js). What it hears
// is sent as the user's own words; it reads the answer as the turn writes it.
// Off on phones and tablets for now (9-nov): on an iPhone the conversation went past the tab's memory and Safari
// closed it. Voice notes stay. `?voz=movil` turns the voice mode on there, to test it.
const VOICE_ON_PHONE = /[?&]voz=movil(&|$)/.test(location.search);
const voiceOffHere = () => !VOICE_ON_PHONE && matchMedia('(pointer: coarse)').matches;
function startVoice() {
  if (voice || mirror || voiceOffHere() || seat.local) return;
  try {
    voice = createVoice({
      kit: media.voiceKit, lang: () => lang, live,
      send: async (text) => { if (turn) await stopTurn(); send(text, { typed: true }); },
      stopTurn, turnRunning: () => !!turn, unloadLlm,
      chatModel: () => ({ missing: modelState === 'missing', bytes: model()?.bytes || 0, fetch: (on) => prefetchChatModel(on) }),
      beforeDownload: installGate,
      chip: $('voice-btn'), stage: document.querySelector('.stage'), input: ui.input,
    });
  } catch (e) { console.warn('[chat] voice mode did not start', e); }
}

// ---------- Elffuss Kids «El claro» (kids/kids.js, spec §27) ----------
// A device the Central has put in a child profile opens in kids mode, always (the Link frame keeps the signed rules;
// this browser keeps a copy of what the screens show, so a reload opens straight into it, also offline). Only the
// parents' code in the Link frame leaves it, for a while; only the Central takes the device out of the profile.
const KIDS_KEY = 'elffuss.kids';
const kidsAsr = { allow: false };
let kids = null, kidsMod = null, kidsAdult = null, kidsLocalKit = null;
// The Central's own computer (Link spec local-profiles FR-060): a child's seat comes from the Central every time, so
// what the screens show lives in this page only, and nothing of it is left in the browser for the next person.
let kidsHere = null;
function kidsCached() {
  if (seat.local) return kidsHere;
  try { const s = JSON.parse(localStorage.getItem(KIDS_KEY) || 'null'); return s?.on ? s : null; } catch { return null; }
}
function kidsKeep(s) {
  if (seat.local) { kidsHere = s ? { on: true, state: s.state, child: s.child, family: s.family, tools: s.tools, offline: s.offline, filterSha256: s.filterSha256 } : null; return; }
  try {
    if (s) localStorage.setItem(KIDS_KEY, JSON.stringify({ on: true, state: s.state, child: s.child, family: s.family, tools: s.tools, offline: s.offline, filterSha256: s.filterSha256 }));
    else localStorage.removeItem(KIDS_KEY);
  } catch { /* storage blocked: kids mode lasts while the page is open */ }
}
function kidsCss() {
  if (document.getElementById('kids-css')) return;
  const l = document.createElement('link');
  l.id = 'kids-css'; l.rel = 'stylesheet'; l.href = new URL('./kids/kids.css', import.meta.url).href;
  document.head.append(l);
}
// The device's own model for a child (no Central): the signed kids prompt of the age band and the word list whose
// sha256 is in the signed policy, on every sentence (link/proto/kids-filter.js, copied by link-sync.mjs).
/** The word lists are on their way: a new version waits for them (a reload would cut them off, and they start again). */
let kidsKitLoading = false;
async function kidsLocalLoad() {
  if (!kidsLocalKit) {
    kidsKitLoading = true;
    // For inspection (tests, the console): 'cargando', then 'listas' or 'sin' (to be tried again).
    (globalThis.__kids ||= {}).listas = 'cargando';
    kidsLocalKit = (async () => {
      const [kf, kp] = await Promise.all([import('./link/proto/kids-filter.js'), import('./link/proto/kids-prompts.js')]);
      const list = async (f) => new Uint8Array(await (await fetch(new URL(`./link/proto/kids-data/${f}`, import.meta.url))).arrayBuffer());
      const bytes = await list('filter-es.starter.txt');
      const h = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      const sha = btoa(String.fromCharCode(...h)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      // The extra list for pictures (words a child may talk about but a picture must not show): without a Central,
      // this device checks a drawing's words against both, as the Central does. Without it, no drawing (soloCheck).
      const pictures = await list('filter-es-dibujo.starter.txt').then((b) => kf.makeFilter(b), () => null);
      return { ...kf, ...kp, filter: kf.makeFilter(bytes), pictureFilter: pictures, sha };
    })().catch(() => null);
    kidsLocalKit.then((k) => { kidsKitLoading = false; (globalThis.__kids ||= {}).listas = k?.filter && k.pictureFilter ? 'listas' : 'sin'; });
  }
  // A load that failed (offline, a reload cutting it) is tried again the next time, never kept as «no lists».
  const mine = kidsLocalKit;
  mine.then((k) => { if ((!k || !k.pictureFilter) && kidsLocalKit === mine) kidsLocalKit = null; });
  return mine;
}
let kidsKit = null;
/** The prompts and the word lists into kidsKit; while one is missing (offline, a load cut short), tried again a few
 *  times, further apart each time. */
function kidsKitLoad(tries = 0) {
  kidsLocalLoad().then((k) => {
    if (k?.filter) { kidsKit = k; kids?.refresh(); }
    if ((!k?.filter || !k.pictureFilter) && tries < 6) setTimeout(() => kidsKitLoad(tries + 1), 4000 * 2 ** tries);
  });
}
function kidsEnv(state) {
  // Once the prompts and the word lists are here, what this device can answer by itself may wake on the clearing.
  kidsKitLoad();
  return {
    state,
    link: () => link,
    ensureLink,
    transcribe: (samples, o) => media.transcribe(samples, o),
    asrMissing: async () => {
      // The Central's own computer loads no model in this tab (FR-086): no listening here, drawing and «Mis cosas» stay
      if (seat.local) return -1;
      try {
        const mod = await media.voiceKit.asr(); const e = await media.voiceKit.env();
        const est = await mod.SpeechToText.estimate({ store: e.store });
        return est.fits ? (est.missingBytes ?? est.downloadBytes ?? 0) : -1;
      } catch { return -1; }
    },
    allowAsr: (on) => { kidsAsr.allow = !!on; },
    local: {
      // «loading» too: after a picture made here the model is loaded again, and the answer waits for it (turn()
      // awaits the same load) instead of Elffuss saying it cannot talk.
      available: () => device.ok === true && ['ready', 'cached', 'loading'].includes(modelState),
      turn: async ({ system, history, onTok, signal }) => {
        await loadEngine();
        engine.setSampling?.({ razonar: false });
        return engine.chat(history, system, onTok, { signal });
      },
    },
    kidsLocal: () => {
      // Without a Central the rules are this device's own (kids/solo-rules.js), and so is the word list.
      const st = kidsSolo ? { state: 'valid', offline: { local_model: true }, filterSha256: kidsKit?.sha, child: kidsSolo.trial ? { age_band: '6-8' } : kidsSolo.rules.child }
        : (kidsCached() || state);
      if (!kidsKit || st.state !== 'valid' || !st.offline?.local_model || st.filterSha256 !== kidsKit.sha) return null;
      const band = st.child?.age_band || '6-8';
      const prompt = kidsKit.KIDS_PROMPTS[`kids-es-${band}@1`]?.text;
      if (!prompt) return null;
      return {
        prompt,
        maxChars: (kidsKit.KIDS_MAX_TOKENS[band] || 200) * 5,
        gate: (onText, onHit) => new kidsKit.SentenceGate({ filter: kidsKit.filter, ending: 'Eso mejor lo hablas con papá o mamá.', onText, onHit }),
      };
    },
    openExit: () => {
      // The Central's own computer: «Cambiar de persona» asks the parents in the Central's local page (FR-061).
      if (seat.local) return link?.whoSwitch();
      // A frame that lost the child's record (or its Central: nothing paired any more) has no parents' code either:
      // connecting again is the way.
      if (kidsOrphan || (link && link.status?.status !== 'loading' && !link.status?.hub)) return connectOverKids();
      const sheet = document.getElementById('link-sheet');
      if (sheet) { sheet.hidden = false; sheet.classList.add('open'); }
      ensureLink().then((l) => l.kidsExit()).catch(() => sheet?.classList.remove('open'));
    },
  };
}
async function kidsOn(s) {
  // A Central takes the device over: its rules replace the ones set here; «Mis cosas» stays (kids-store.js is one
  // store for both).
  if (kidsSolo) await soloStop();
  kidsKeep(s);
  return kidsMount(s);
}
async function kidsMount(s, solo = null) {
  kidsDoorHide();
  if (kidsAdult) return;                      // the parents' pause: kids mode comes back when it ends
  kidsCss();
  document.documentElement.classList.add('kids');
  const app = document.getElementById('app');
  if (app) app.inert = true;
  // A child seated on the Central's computer: kids mode covers the chat now, so the gate can go.
  if (seat.local) { document.documentElement.classList.remove('local-gate'); localScreen(null); }
  if (kids) return kids.update(s);
  kidsMod ||= await import('./kids/kids.js');
  if (kids) return kids.update(s);
  kids = kidsMod.mountKids({ ...kidsEnv(s), ...(solo ? { solo, openExit: () => soloExit() } : {}) });
}
function kidsOff() {
  kidsKeep(null);
  kidsAdult?.end(true);
  kidsAdult = null;
  kids?.destroy();
  kids = null;
  document.documentElement.classList.remove('kids');
  document.getElementById('kids-back')?.remove();
  const app = document.getElementById('app');
  if (app) app.inert = false;
  kidsDoorShow();                             // the Elffuss Kids app goes back to its door
}
// The door of the Elffuss Kids app (kids/door.js), for the parent: connect to the Central, then «Asociar a…» there.
let kidsDoor = null;
async function kidsDoorShow() {
  if (!kidsApp || !linkOn || kids || kidsCached() || kidsSolo) return;
  document.documentElement.classList.add('kids-puerta');
  kidsCss();
  const app = document.getElementById('app');
  if (app) app.inert = true;
  if (kidsDoor) return kidsDoor.refresh();
  const mod = await import('./kids/door.js');
  if (kidsDoor || kids || kidsCached() || kidsSolo) return;
  kidsDoor = mod.mountDoor({
    installed: isInstalled,
    central: () => link?.status.hub || null,
    paired: () => { try { return localStorage.getItem(LINK_FLAG) === '1'; } catch { return false; } },
    connect: () => openLinkSheet(),
    soloCan: () => mod.soloOffered({ installed: isInstalled(), deviceCan: soloDeviceCan() }),
    solo: () => soloSetup().catch((e) => { console.warn('[chat] kids: the setup did not open', e); kidsDoorShow(); }),
  });
}
function kidsDoorHide() {
  kidsDoor?.destroy();
  kidsDoor = null;
  document.documentElement.classList.remove('kids-puerta');
}
function kidsToAdult() {
  if (!kids || !kidsMod) return;
  kids.hide();
  document.documentElement.classList.remove('kids');
  const app = document.getElementById('app');
  if (app) app.inert = false;
  kidsAdult = kidsMod.adultPause({ onBack: () => {
    kidsAdult = null;
    link?.kidsResume();
    if (!kidsCached() || !kids) return;
    document.documentElement.classList.add('kids');
    if (app) app.inert = true;
    kids.showAgain();
  } });
}
// Only a frame that said «a child's device» in this page's life may end kids mode with «not a child's» (its kidsLeave:
// the Central took the device out of the profile, or unlinked it; it held the child's record, so it said «on» first).
// A frame whose storage was wiped says «not a child's» without ever saying «a child's»: WebKit keeps the storage of
// another origin's frame as transient in an installed web app (measured 2026-12-03 on an iPhone: all of
// link.elffuss.com's IndexedDB gone after closing the app). Kids mode then stays, on what this browser kept, never the
// adult chat; the lock offers connecting again, which only the Central's owner can complete.
let kidsFrameSaidOn = false;
let kidsOrphan = false;
function kidsLinkEvent(e) {
  // «Not a child's device» from the frame says nothing about kids mode without a Central: only a Central that gives
  // the device to a child (on: true) ends it.
  if (e.type === 'kids') {
    // The Central's own computer: a child's seat ended (FR-062): back to «¿Quién eres?», never to the adult chat.
    if (seat.local && !e.on) return e.why === 'switch' ? localReload() : null;
    if (e.on) {
      kidsFrameSaidOn = true;
      (globalThis.__kids ||= {}).frameSaidOn = true;   // for inspection (tests): a later «on:false» is read against it
      kidsOrphan = false;
      return kidsOn(e);
    }
    if (e.unknown || kidsSolo || !(kids || kidsCached())) return null;
    // Only «the parents took it out» (why 'left', the frame's kidsLeave) ends kids mode, and only after the frame said
    // kids in this page. A plain «no child here» is what a frame says when its storage was lost, or when its rules were
    // refused or dropped (Link security review dd10b0b, «missing policy reported as no child»): kids mode stays.
    if (!kidsFrameSaidOn || e.why !== 'left') {
      if (!kidsOrphan) console.warn('[chat] kids: the Link frame has no child record or no rules (storage lost, rules refused?): kids mode stays');
      kidsOrphan = true;
      return null;
    }
    return kidsOff();
  }
  if (e.type === 'kids-exit') {
    document.getElementById('link-sheet')?.classList.remove('open');
    if (e.ok) kidsToAdult();
    return;
  }
  // The frame already shows what needs a tap (a profile offer): open the sheet around it, without asking the frame for
  // another view (openLinkSheet() would ask for «scan» and cover the offer with the panel).
  if (e.type === 'attention') {
    // «¿Quién eres?» and the parents' keypad of a child's seat: full screen, with no way around them
    if (seat.local && e.why === 'who') return whoSheet(true);
    const sheet = document.getElementById('link-sheet');
    if (sheet) { sheet.hidden = false; sheet.classList.add('open'); }
    return;
  }
  kids?.refresh();
  kidsDoor?.refresh();
}
// ---------- Elffuss Kids on this device alone (kids/solo-rules.js, kids/solo.js) ----------
// Owner, 2026-12-01: without a Central, on a device that can run the models itself; and if it is connected to a
// Central later, nothing the child made is lost. Only in the Elffuss Kids app (?kids=1): elffuss.com in the same
// browser stays the adult chat. The parent's rules live in this browser under a 6-digit code; Elffuss talks with the
// chat's own model and draws with the picture maker of media-tools.js. A Central that takes the device over replaces
// the rules (kidsOn); «Mis cosas» is one store for both.
const KIDS_SOLO_KEY = 'elffuss.kids.solo';
let kidsSolo = null;
// SANA's image encoder (vendor/elffuss-ai/registry/tasks.json: vae_encoder/model_fp16.onnx), fetched apart from the rest:
// kept here once a picture was drawn from a photo on this device.
const KIDS_ENCODER_FLAG = 'elffuss.kids.solo.encoder';
const KIDS_ENCODER_BYTES = 306_441_950;
function soloEncoderReady(set = false) {
  try {
    if (set) localStorage.setItem(KIDS_ENCODER_FLAG, '1');
    return localStorage.getItem(KIDS_ENCODER_FLAG) === '1';
  } catch { return false; }
}                         // { rules, trial, draw } while this mode is on
let soloMods = null, soloR = null;
function soloLoad() {
  soloMods ||= Promise.all([import('./kids/solo-rules.js'), import('./kids/solo.js'), import('./kids/kids-store.js')])
    .then(([rules, ui, store]) => (soloR = rules, { rules, ui, store }));
  soloMods.catch(() => { soloMods = null; });
  return soloMods;
}
const soloSaved = () => { try { return !!localStorage.getItem(KIDS_SOLO_KEY); } catch { return false; } };
const soloDeviceCan = () => device.ok === true && !device.cpu;
const soloPaired = () => { try { return localStorage.getItem(LINK_FLAG) === '1'; } catch { return false; } };
function soloRoot() {
  document.getElementById('kids')?.remove();
  const root = document.createElement('div');
  root.id = 'kids';
  root.className = 'puerta';
  root.setAttribute('lang', 'es');
  document.body.append(root);
  return root;
}
const soloStorageOk = () => { try { localStorage.setItem(`${KIDS_SOLO_KEY}.t`, '1'); localStorage.removeItem(`${KIDS_SOLO_KEY}.t`); return true; } catch { return false; } };

/** From the door: who it is for, the hours, the code; or a grown-up's trial. */
async function soloSetup() {
  const { rules: R, ui } = await soloLoad();
  kidsDoorHide();
  document.documentElement.classList.add('kids-puerta');
  kidsCss();
  const root = soloRoot();
  const scr = ui.setupScreen({
    onBack: () => { root.remove(); kidsDoorShow(); },
    onTrial: () => { root.remove(); soloPrepare({ trial: true }); },
    onSave: async ({ rules, code }) => {
      if (!soloStorageOk()) return false;
      const full = { ...rules, code: await R.sealCode(code) };
      root.remove();
      soloPrepare({ rules: full });
      return true;
    },
  });
  root.append(scr.el);
  scr.focus();
}

/** What is still to download here: { chat, voice, draw, drawFits, bytes }. Nothing is downloaded to know. */
async function soloNeed() {
  for (let i = 0; i < 100 && modelState === 'checking'; i++) await new Promise((r) => setTimeout(r, 100));
  const chat = modelState === 'missing' ? (model()?.bytes || 0) : 0;
  let voice = 0;
  try {
    const mod = await media.voiceKit.asr(); const e = await media.voiceKit.env();
    const est = await mod.SpeechToText.estimate({ store: e.store });
    voice = est.fits ? (est.missingBytes ?? est.downloadBytes ?? 0) : 0;
  } catch { /* it cannot hear here: Preguntar's topics still work */ }
  let draw = 0, drawFits = false;
  try {
    const mod = await media.voiceKit.module('text-to-image'); const e = await media.voiceKit.env();
    const est = await mod.TextToImage.estimate({ store: e.store });
    drawFits = !!est.fits;
    draw = drawFits ? (est.missingBytes ?? est.downloadBytes ?? 0) : 0;
  } catch { drawFits = false; }
  const encoder = drawFits && !soloEncoderReady() ? KIDS_ENCODER_BYTES : 0;
  return { chat, voice, draw, drawFits, encoder, bytes: chat + voice + draw + encoder };
}

const pctOf = (p) => {
  if (p && typeof p === 'object') return Number.isFinite(p.pct) ? p.pct : p.total ? (100 * p.loaded) / p.total : NaN;
  const m = /(\d+(?:[.,]\d+)?)\s*%/.exec(String(p ?? ''));
  return m ? Number(m[1].replace(',', '.')) : NaN;
};

/** The parent's «Preparar»: the chat model, Whisper and the picture maker, each once; then kids mode. */
async function soloPrepare({ rules = null, trial = false }) {
  const { ui } = await soloLoad();
  const need = await soloNeed();
  const start = () => soloStart({ rules, trial, draw: need.drawFits });
  if (!need.bytes) return start();
  const root = soloRoot();
  const scr = ui.prepareScreen({
    need: { bytes: need.bytes, draw: need.drawFits },
    onBack: () => { root.remove(); kidsDoorShow(); },
    onPrepare: async (progress) => {
      const steps = [need.chat && 'chat', need.voice && 'voice', need.draw && 'draw', need.encoder && 'encoder'].filter(Boolean);
      const of = steps.length;
      const WHAT = { chat: 'Guardando lo que necesita para hablar', voice: 'Guardando lo que necesita para oír', draw: 'Elffuss prueba sus pinceles', encoder: 'Elffuss prepara la magia de las fotos' };
      kidsAsr.allow = true;                   // the parent said yes: these downloads ask nothing else
      try {
        for (const [i, s] of steps.entries()) {
          const tell = (p) => progress({ step: i + 1, of, what: WHAT[s], pct: pctOf(p) });
          tell(null);
          if (s === 'chat') await prefetchChatModel(tell);
          else if (s === 'voice') {
            const r = await media.transcribe(new Float32Array(16000), { language: 'es', lang: 'es', onProgress: tell });
            if (r?.error != null || r?.reason) return false;
          } else if (s === 'draw') await soloDraw({ prompt: 'un zorrito que saluda en un claro del bosque', onProgress: tell });
          else {
            // a small picture of its own to start from: it fetches the image encoder, once, with the parent here
            const c = document.createElement('canvas');
            c.width = c.height = 256;
            const g = c.getContext('2d');
            g.fillStyle = '#9fd0ee'; g.fillRect(0, 0, 256, 256);
            g.fillStyle = '#ffd75c'; g.beginPath(); g.arc(190, 70, 36, 0, 7); g.fill();
            g.fillStyle = '#7cb850'; g.fillRect(0, 170, 256, 86);
            const blob = await new Promise((res) => c.toBlob(res, 'image/png'));
            await soloDraw({ prompt: 'a sunny meadow', image: blob, strength: 0.6, onProgress: tell });
          }
        }
      } catch (e) {
        console.warn('[chat] kids: preparing this device', e);
        return false;
      } finally {
        kidsAsr.allow = false;
      }
      root.remove();
      start();
      return true;
    },
  });
  root.append(scr.el);
  scr.focus();
}

/** Kids mode on this device's rules (or a grown-up's trial: nothing kept). */
async function soloStart({ rules = null, trial = false, draw = true }) {
  const { rules: R, store } = await soloLoad();
  if (!trial) {
    rules = { ...rules, tools: { ...rules.tools, dibujar: rules.tools.dibujar !== false && draw } };
    if (!R.save(rules)) console.warn('[chat] kids: the rules could not be kept in this browser');
  }
  store.memoryOnly(trial);
  kidsSolo = { rules, trial, draw };
  const s = R.kidsState(rules, { trial });
  if (trial) s.tools.dibujar = draw;
  await kidsMount(s, soloEnv());
  if (soloPaired()) ensureLink().catch(() => {});   // a Central's «Asociar a…» can still reach this device
}

/** Back after a reload: the rules kept here. */
async function soloResume() {
  const { rules: R } = await soloLoad();
  const rules = R.load();
  if (!rules) return kidsDoorShow();
  return soloStart({ rules, draw: true });
}

/** Out of this mode. The rules go unless `keepRules`; «Mis cosas» always stays (a trial's lived in memory only). */
async function soloStop({ keepRules = false } = {}) {
  const was = kidsSolo;
  kidsSolo = null;
  if (!was) return;
  const { rules: R, store } = await soloLoad();
  if (!keepRules && !was.trial) R.clear();
  store.memoryOnly(false);
  kids?.destroy();
  kids = null;
  document.documentElement.classList.remove('kids');
  const app = document.getElementById('app');
  if (app) app.inert = false;
}

/** Hours, time a day (not in a trial) and the word lists, as the Central checks them. */
function soloCheck(tool, text, picture = false) {
  if (!kidsSolo || !soloR) return { code: 'policy' };
  if (!kidsSolo.trial) {
    const g = soloR.gate(kidsSolo.rules);
    if (g) return g;
  }
  if (text == null) return null;
  // the lists missing (their load was cut short): load them again for the next time, and say no now
  if (!kidsKit?.filter || (picture && !kidsKit.pictureFilter)) kidsKitLoad(6);
  if (!kidsKit?.filter) return { code: tool === 'dibujar' ? 'unavailable' : 'sin-modelo' };
  // fail closed: a picture is never drawn here without the pictures' own list (2026-12-05: a load cut short left it
  // empty and the check passed)
  if (picture && !kidsKit.pictureFilter) return { code: 'unavailable' };
  if (kidsKit.filter.check(text) || (picture && kidsKit.pictureFilter.check(text))) return { code: 'filtered' };
  return null;
}

/**
 * A picture by this device's picture maker (the SDK's TextToImage, as media-tools.js runs it: the chat model steps
 * aside, the task, dispose(), the model back), in the kids style around the child's words (the Central's
 * kidsImagePrompt). It never enters the adult chat's media store: the bytes go to «Mis cosas» (kids-store.js keeps
 * them as an ArrayBuffer; WebKit refuses Blobs in IndexedDB in private sessions). A child is never asked to download:
 * only the parent's «Preparar» may (kidsAsr.allow). → { png: ArrayBuffer }
 */
async function soloDraw({ prompt, seed = null, signal, onProgress = () => {}, image = null, strength = null }) {
  const kit = await kidsLocalLoad();
  const full = kit?.kidsImagePrompt ? kit.kidsImagePrompt(prompt) : prompt;
  const no = (code) => Object.assign(new Error(code), { code });
  let mod, e;
  try { mod = await media.voiceKit.module('text-to-image'); e = await media.voiceKit.env(); } catch { throw no('unavailable'); }
  const est = await mod.TextToImage.estimate({ store: e.store }).catch(() => ({ fits: false }));
  if (!est.fits) throw no('unavailable');
  if ((est.missingBytes ?? est.downloadBytes ?? 0) > 0 && !kidsAsr.allow) throw no('unavailable');
  // From a photo the picture maker also needs its image encoder, which the SDK fetches the first time (lazy, ~306 MB):
  // only the parent's «Preparar» may (soloPrepare), never a child's tap.
  if (image && !soloEncoderReady() && !kidsAsr.allow) throw no('unavailable');
  const llmWasUp = modelState === 'ready' || modelState === 'loading';
  await unloadLlm();
  const task = new mod.TextToImage({ store: e.store, runtime: e.runtime, onProgress: (p) => {
    try { onProgress(p?.status === 'running' && p.steps ? { pct: (100 * p.step) / p.steps } : p?.total ? { pct: (100 * p.loaded) / p.total } : null); } catch { /* painting */ }
  } });
  try {
    const out = await task.generate(image ? { prompt: full, image, ...(strength != null ? { strength } : {}), ...(seed != null ? { seed } : {}) } : { prompt: full, aspect: '1:1', ...(seed != null ? { seed } : {}) }, { signal });
    if (image) soloEncoderReady(true);
    return { png: await out.blob.arrayBuffer() };
  } catch (err) {
    if (signal?.aborted || err?.code === 'aborted' || err?.name === 'AbortError') throw Object.assign(new Error('stopped'), { name: 'AbortError' });
    throw no('failed');
  } finally {
    try { await task.dispose(); } catch { /* releasing */ }
    if (llmWasUp && device.ok) loadEngine().catch(() => { /* the next answer loads it */ });
  }
}

function soloEnv() {
  return {
    get trial() { return !!kidsSolo?.trial; },
    check: soloCheck,
    touch: () => { if (kidsSolo?.rules && !kidsSolo.trial) soloR?.touch(kidsSolo.rules); },
    canDraw: () => !!kidsSolo?.draw && soloDeviceCan(),
    canDrawFromImage: () => !!kidsSolo?.draw && soloDeviceCan() && soloEncoderReady(),
    drawFromImage: ({ onProgress, ...o }) => soloDraw({ ...o, onProgress: (p) => { const pct = pctOf(p); if (Number.isFinite(pct)) onProgress?.({ step: pct, steps: 100 }); } }),
    draw: ({ onProgress, ...o }) => soloDraw({ ...o, onProgress: (p) => { const pct = pctOf(p); if (Number.isFinite(pct)) onProgress?.({ step: pct, steps: 100 }); } }),
    exitTrial: () => soloStop().then(() => kidsDoorShow()),
  };
}

/** The lock, without a Central: the code typed here, then what a grown-up can do. */
async function soloExit() {
  const { rules: R, ui } = await soloLoad();
  const root = kids?.root;
  if (!root || !kidsSolo?.rules) return;
  let pad = null, menu = null;
  const close = () => { pad?.destroy(); menu?.destroy(); pad = menu = null; };
  pad = ui.codePad({
    check: async (code) => {
      const wait = R.waitMs();
      if (wait) return { wait };
      if (await R.codeMatches(code, kidsSolo.rules.code)) { R.rightCode(); return 'ok'; }
      const w = R.wrongCode();
      return w ? { wait: w } : 'wrong';
    },
    onBack: close,
    onOk: () => {
      close();
      menu = ui.parentsMenu({
        name: kidsSolo.rules.child.name,
        onBack: close,
        onRules: () => { close(); soloEditRules(); },
        onConnect: () => { close(); soloConnect(); },
        onLeave: () => { close(); soloStop().then(() => kidsDoorShow()); },
      });
      root.append(menu.el);
      menu.focus();
    },
  });
  root.append(pad.el);
  pad.focus();
}

/** «Cambiar las normas»: the same form, filled in; the new rules count at once. */
async function soloEditRules() {
  const { rules: R, ui } = await soloLoad();
  const root = kids?.root;
  if (!root || !kidsSolo?.rules) return;
  const scr = ui.setupScreen({
    rules: kidsSolo.rules,
    onBack: () => scr.destroy(),
    onSave: async ({ rules, code }) => {
      const next = { ...rules, code: code ? await R.sealCode(code) : kidsSolo.rules.code };
      if (!R.save(next)) return false;
      kidsSolo.rules = next;
      scr.destroy();
      kids?.update(R.kidsState(next));
      return true;
    },
  });
  root.append(scr.el);
  scr.focus();
}

/**
 * «Conectar con tu Central» from inside kids mode (this device alone, or a frame that lost its child's record): the
 * Link sheet, over the door's look for a moment (kids mode hides the sheet's own close button); the adult chat stays
 * hidden and inert all along. Closed without a Central taking the device, back to Elffuss; when the Central gives it
 * to a child, kidsOn().
 */
function connectOverKids() {
  const html = document.documentElement;
  kids?.hide();
  html.classList.remove('kids');
  html.classList.add('kids-puerta');
  const sheet = document.getElementById('link-sheet');
  const obs = new MutationObserver(() => {
    if (sheet.classList.contains('open')) return;
    obs.disconnect();
    html.classList.remove('kids-puerta');
    if (!kids) return;
    html.classList.add('kids');
    kids.showAgain();
  });
  if (sheet) obs.observe(sheet, { attributes: true, attributeFilter: ['class'] });
  openLinkSheet();
}
const soloConnect = connectOverKids;

// A device that follows the site picks up a new version by itself (2026-12-05): an installed app stays open for days on
// old code, and a Central of a newer protocol would end its session. When the app comes back to the front (and, in
// kids mode, every few minutes while it waits on Inicio, the door or the rest screen), the page asks for the site's own
// entry (never cached) and compares the commit stamped on chat.js (ops/stamp-entry.py) with the one running; if it
// changed, it reloads: kids mode comes back from what this browser kept, the chat reopens the last conversation.
// Never in the middle of something.
const RUNNING_V = (() => { try { return new URL(import.meta.url).searchParams.get('v'); } catch { return null; } })();
let updating = false;
/** Nothing a reload would lose. Kids mode: on Inicio or resting, or the door. The chat (`adult`, only when it comes back
 *  to the front): paired to a Central (its model is not in this page) and no turn, recording, voice conversation,
 *  draft, attachment, open dialog or incognito conversation. Never «Para mayores» inside kids mode, a grown-up's trial
 *  (a reload would end it), the solo setup or «Preparar» (no door, no kids yet), nor while pairing. */
function quietForUpdate(adult) {
  if (kidsKitLoading) return false;
  if (kidsAdult || kidsSolo?.trial || document.getElementById('link-sheet')?.classList.contains('open')) return false;
  if (kids) return !!kids.idle?.();
  if (kidsDoor) return true;
  const html = document.documentElement.classList;
  return adult && !html.contains('kids-puerta') && !html.contains('kids') && !!link?.status.hub && !turn && !mediaUi
    && !recording && (!voice || voice.mode === 'text') && !ui.input.value.trim() && pending.length === 0 && !incognito()
    && !document.querySelector('dialog[open]');
}
async function updateCheck(adult = false) {
  if (!RUNNING_V || updating || document.hidden || !quietForUpdate(adult)) return;
  updating = true;
  try {
    const r = await fetch(new URL('../', import.meta.url), { cache: 'no-store' });
    const v = /chat\/chat\.js\?v=([0-9a-f]{7,40})/.exec(await r.text())?.[1];
    if (v && v !== RUNNING_V && quietForUpdate(adult) && !document.hidden) {
      console.info(`[chat] a new version (${v}) replaces ${RUNNING_V}`);
      location.reload();
    }
  } catch { /* offline: next time */ } finally { updating = false; }
}
if (linkOn) {
  document.addEventListener('visibilitychange', () => { if (!document.hidden) updateCheck(true); });
  // The chat's reader may be in the middle of a reply: only kids mode looks while in front.
  setInterval(() => { if (kids || kidsDoor) updateCheck(); }, 5 * 60_000);
}

const kidsAtBoot = linkOn && !seat.local ? kidsCached() : null;
if (seat.local) {
  localGate();                                // boot() runs once someone is seated
} else if (kidsAtBoot) {
  kidsOn(kidsAtBoot).catch((e) => console.warn('[chat] kids mode did not start', e));
  ensureLink().catch(() => {});
} else if (kidsApp && linkOn && soloSaved()) {
  soloResume().catch((e) => { console.warn('[chat] kids (this device alone) did not start', e); kidsDoorShow().catch(() => {}); });
} else if (kidsApp && linkOn) {
  kidsDoorShow().catch((e) => { kidsDoorHide(); console.warn('[chat] the kids door did not open', e); });
} else {
  document.documentElement.classList.remove('kids-puerta');   // no Link here (?link=0, a copy): the chat as usual
}

if (!seat.local) boot().catch(showBootError).finally(lookForCentralHere);
