// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Elffuss Kids «El claro» (spec §27.7; screens and behaviour as decided in _propuestas/2026-11-26-elffuss-kids/
// pantallas/NOTAS.md, the look of estilos/a-claro). The kids mode of the chat on a device that the Central has put
// in a child profile. The Central decides (rules, filters, time, the prompts); this screen shows.
//
//   Inicio     the clearing: the child's name and animal; Elffuss is «Hablar» (one tap and he listens); the places
//              are Dibujar (the easel), Preguntar (the telescope), Mis cosas (the chest). An activity that is off
//              by the rules is not there; one that cannot be done now sleeps under a moon and says so.
//   Hablar     listen (Whisper here) → the Central answers under the kids rules (tool «hablar»; without the
//              Central, the device's own model with the signed kids prompt and the word list, if the rules allow)
//              → Elffuss reads it aloud, sentence by sentence, the one being said lit.
//   Preguntar  topics with their question ready; then as Hablar.
//   Dibujar    an idea (pictures) or said aloud → the Central draws it (image.generate on the Central's GPU: an
//              iPad cannot hold the model) → kept in Mis cosas by itself; the heart marks a favourite.
//   Mis cosas  everything made, newest first; a tap opens it; a long press offers the bin with «Sí» and «No».
//   The lock   small and grey in a corner; held 3 s it opens the parents' keypad, drawn by the Link frame.
//
// Without a Central (solo-rules.js, solo.js): the same screens on rules the parent set on this device. Hablar and
// Preguntar use this device's model, Dibujar its picture maker; the hours, the time a day and the word lists are
// checked here before each request, the Central's way. In a grown-up's trial nothing is kept and «Salir de la prueba»
// stands where the lock was.
//
// Never: links, downloads, technical words, error codes, requests for personal data. Every fault is «¡Ups!».

import { createKidsVoice, sentenceStream, stageFilter, tidy } from './kids-voice.js';
import { createElffuss } from './elffuss-anim.js';
import * as store from './kids-store.js';
import { camaraTemplate, createCamera, MAGIAS } from './camara.js';
import { editarTemplate, createEditor } from './editar.js';
import { scheduleState } from '../link/core/kids-schedule.js';

const VOZ_BARS = 9;

const LOCK_MS = 3000;
const PRESS_MS = 1000; // a child presses and holds: a shorter long press opens the bin by accident
const PRESS_SLOP = 14; // px a finger may wander during a long press
// The pause that ends what the child says: the youngest stop mid-sentence for longer (design review 2026-11-28).
const SILENCE_MS = { '3-5': 1600, '6-8': 1300, '9-12': 1000 };
const IDLE_ADULT_MS = 3 * 60_000;

const ENDING = 'Eso mejor lo hablas con papá o mamá.';
const T = {
  hablar: 'Hablar', dibujar: 'Dibujar', preguntar: 'Preguntar', miscosas: 'Mis cosas', camara: 'Cámara', volver: 'Volver',
  tocaHabla: 'Toca y habla', escucho: 'Te escucho', pensando: 'Estoy pensando…', noOi: 'No te he oído bien. ¿Me lo repites?',
  sinModelo: 'Ahora no puedo hablar. ¡Luego sí!', duerme: 'Esto ahora no se puede. ¡Luego sí!', permiso: 'Esto hay que pedírselo a papá o mamá.',
  ups: '¡Ups! Inténtalo otra vez', otraVez: 'Otra vez', parar: 'Parar', meGusta: 'Me gusta', decorar: 'Decorar',
  queDibujo: '¿Qué dibujo?', dimelo: 'Dímelo', queQuieres: '¿Qué quieres saber?', preguntaTu: 'Pregunta tú',
  pasos: ['Mezclo los colores', 'Pinto el fondo', 'Ya casi está'],
  vacio: 'Aquí guardaremos lo que hagas', tirar: 'A la papelera', lotiramos: '¿Lo tiramos?', si: 'Sí', no: 'No',
  mucho: '¡Hoy ya has jugado mucho! Mañana más.', descansar: (h) => (h ? `Ahora toca descansar. Vuelve a las ${h}` : 'Ahora toca descansar.'),
  paraMayores: 'Para mayores',
};
const IDEAS = [
  ['🦕', 'Un dinosaurio', 'un dinosaurio amable'],
  ['🐱', 'Un gato astronauta', 'un gato astronauta en la luna'],
  ['🏰', 'Un castillo', 'un castillo de colores en una colina'],
  ['🚀', 'Un cohete', 'un cohete volando entre las estrellas'],
  ['🦄', 'Un unicornio', 'un unicornio en un prado de flores'],
  ['🐉', 'Un dragón', 'un dragón pequeño y simpático'],
  ['🐢', 'Una tortuga', 'una tortuga en la playa'],
  ['🌈', 'Un arcoíris', 'un arcoíris sobre el bosque'],
];
// Each topic has a few questions and asks the next one each time.
const TEMAS = [
  ['🦒', 'Los animales', ['¿Por qué las jirafas tienen el cuello tan largo?', '¿Cómo duermen los pájaros?', '¿Por qué los gatos ronronean?']],
  ['🪐', 'El espacio', ['¿Por qué brillan las estrellas?', '¿Por qué la luna cambia de forma?', '¿Qué hay en Marte?']],
  ['🌤️', '¿Por qué…?', ['¿Por qué el cielo es azul?', '¿Por qué llueve?', '¿Por qué sale el arcoíris?']],
  ['🐠', 'El mar', ['¿Por qué el agua del mar es salada?', '¿Cómo respiran los peces?', '¿Por qué hay olas?']],
  ['🦖', 'Los dinosaurios', ['¿Cómo eran los dinosaurios?', '¿Qué comían los dinosaurios?', '¿Había dinosaurios que volaban?']],
  ['🌱', 'Las plantas', ['¿Cómo crecen las plantas?', '¿Por qué las hojas son verdes?', '¿Por qué se caen las hojas en otoño?']],
];
const ANIMALS = ['zorro', 'gato', 'rana', 'oso', 'conejo', 'buho'];
const img = (name) => new URL(`img/${name}.webp`, import.meta.url).href;
const avatar = (a) => img(`av-${ANIMALS.includes(a) ? a : 'zorro'}`);

const SVG = `<svg width="0" height="0" style="position:absolute" aria-hidden="true" focusable="false">
<symbol id="k-volver" viewBox="0 0 24 24"><path d="M19.5 12H5.5"/><path d="M11 5.5 4.5 12l6.5 6.5"/></symbol>
<symbol id="k-candado" viewBox="0 0 24 24"><rect x="5" y="10.5" width="14" height="10.5" rx="3"/><path d="M8.2 10.5V8a3.8 3.8 0 0 1 7.6 0v2.5"/></symbol>
<symbol id="k-micro" viewBox="0 0 24 24"><rect x="8.6" y="2.8" width="6.8" height="11.6" rx="3.4"/><path d="M5.4 11a6.6 6.6 0 0 0 13.2 0"/><path d="M12 17.6V21"/><path d="M8.6 21h6.8"/></symbol>
<symbol id="k-parar" viewBox="0 0 24 24"><rect x="6.5" y="6.5" width="11" height="11" rx="2.6" fill="currentColor"/></symbol>
<symbol id="k-otra" viewBox="0 0 24 24"><path d="M4.6 12.4A7.6 7.6 0 1 0 7 6.6"/><path d="M5.2 3.6v4.6h4.6"/></symbol>
<symbol id="k-corazon" viewBox="0 0 24 24"><path d="M12 20.4s-7.6-4.5-7.6-10.2A4.3 4.3 0 0 1 12 7.5a4.3 4.3 0 0 1 7.6 2.7c0 5.7-7.6 10.2-7.6 10.2z"/></symbol>
<symbol id="k-pincel" viewBox="0 0 24 24"><path d="M4.5 19.5c2.6.3 4.4-.6 4.9-2.6a2.3 2.3 0 0 0-3.2-2.6c-1.4.7-.8 3.2-1.7 5.2z"/><path d="M9.3 14.2 18.6 4.9a1.9 1.9 0 0 1 2.7 2.7l-9.3 9.3"/></symbol>
<symbol id="k-chispa" viewBox="0 0 24 24"><path d="M12 1.5c.9 5.8 4.7 9.6 10.5 10.5-5.8.9-9.6 4.7-10.5 10.5C11.1 16.7 7.3 12.9 1.5 12 7.3 11.1 11.1 7.3 12 1.5z"/></symbol>
<symbol id="k-papelera" viewBox="0 0 24 24"><path d="M4.5 7h15"/><path d="M9.5 7V4.8h5V7"/><path d="M6.5 7l1 12.2a1.6 1.6 0 0 0 1.6 1.4h5.8a1.6 1.6 0 0 0 1.6-1.4l1-12.2"/></symbol>
</svg>`;

const icon = (id, cls = 'i') => `<svg class="${cls}"><use href="#k-${id}"/></svg>`;
const volver = (id = '') => `<button class="kids-volver"${id ? ` id="${id}"` : ''} type="button"><span class="disco d-volver">${icon('volver')}</span><span>${T.volver}</span></button>`;
const candado = (id = '') => `<button class="candado"${id ? ` id="${id}"` : ''} type="button" aria-label="${T.paraMayores}">${icon('candado')}</button>`;
const escena = (blur = false) => `<div class="fondo${blur ? ' borroso' : ''}"></div><div class="luz"></div><div class="motas" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i><i></i></div>`;

/** The markup of every screen (also for static snapshots of the design review). */
export function template() {
  return `${SVG}
<section class="kids-screen" id="kids-inicio" aria-labelledby="kids-t-inicio">
  <h1 class="oculto" id="kids-t-inicio" tabindex="-1">Inicio</h1>
  ${escena()}
  <header class="barra">
    <span class="yo"><img id="kids-avatar" alt=""><span id="kids-name"></span></span>
    ${candado('kids-lock')}
  </header>
  <a class="sitio" data-act="preguntar" href="#" role="button" aria-label="${T.preguntar}"><img class="obj" src="${img('catalejo')}" alt=""><span class="luna" aria-hidden="true">☾</span><span class="cartel">${T.preguntar}</span></a>
   <a class="sitio" data-act="dibujar" href="#" role="button" aria-label="${T.dibujar}"><span class="lienzo-mini" aria-hidden="true"><img alt="" hidden></span><img class="obj" src="${img('caballete')}" alt=""><span class="luna" aria-hidden="true">☾</span><span class="cartel">${T.dibujar}</span></a>
  <a class="sitio" data-act="camara" href="#" role="button" aria-label="${T.camara}"><img class="obj" src="${img('camara')}" alt=""><span class="luna" aria-hidden="true">☾</span><span class="cartel">${T.camara}</span></a>
  <a class="sitio" data-act="miscosas" href="#" role="button" aria-label="${T.miscosas}"><img class="obj" src="${img('cofre')}" alt=""><span class="cartel">${T.miscosas}</span></a>
  <button class="fus" id="kids-fus" type="button" aria-label="${T.hablar}">
    <span class="halo" aria-hidden="true"></span>
    <img class="fus-img" data-elffuss src="${img('fus-habla')}" alt="">
    <span class="boton-hablar amarillo">${icon('micro')}${T.hablar}</span>
  </button>
  <p class="aviso" id="kids-aviso" role="status" hidden></p>
</section>

<section class="kids-screen" id="kids-hablar" data-state="listo" aria-labelledby="kids-t-hablar" hidden>
  <h1 class="oculto" id="kids-t-hablar" tabindex="-1">${T.hablar}</h1>
  ${escena(true)}
  <header class="barra">${volver('kids-volver')}${candado()}</header>
  <div class="pregunta" id="kids-pregunta-caja" hidden><p id="kids-pregunta"></p><img class="cara" id="kids-cara" alt=""></div>
  <p class="estado" id="kids-estado" role="status" hidden></p>
  <div class="voz" id="kids-voz" aria-hidden="true" hidden>${'<i></i>'.repeat(VOZ_BARS)}</div>
  <div class="bocadillo" id="kids-bocadillo" hidden><p></p></div>
  <figure class="explica" id="kids-explica" hidden></figure>
  <button class="fus-grande" id="kids-fus-grande" type="button" aria-label="${T.tocaHabla}">
    <span class="ondas" aria-hidden="true"><i></i><i></i><i></i></span>
    <img data-elffuss src="${img('fus-habla')}" alt="">
  </button>
  <nav class="mandos" aria-label="Mandos">
    <button class="pildora" id="kids-parar" type="button" hidden><span class="disco d-parar">${icon('parar')}</span><span>${T.parar}</span></button>
    <button class="pildora" id="kids-otra" type="button" hidden><span class="disco d-otra">${icon('otra')}</span><span>${T.otraVez}</span></button>
    <button class="pildora amarillo" id="kids-habla-otra" type="button" hidden>${icon('micro')}<span>${T.tocaHabla}</span></button>
  </nav>
</section>

<section class="kids-screen" id="kids-preguntar" aria-labelledby="kids-t-preguntar" hidden>
  ${escena(true)}
  <header class="barra">${volver()}<h1 class="titulo" id="kids-t-preguntar" tabindex="-1">${T.preguntar}</h1>${candado()}</header>
  <div class="ideas"><h2>${T.queQuieres}</h2><div class="ideas-grid" id="kids-temas"></div></div>
  <nav class="mandos"><button class="pildora amarillo" id="kids-pregunta-tu" type="button">${icon('micro')}<span>${T.preguntaTu}</span></button></nav>
</section>

<section class="kids-screen" id="kids-dibujar" data-state="elegir" aria-labelledby="kids-t-dibujar" hidden>
  ${escena(true)}
  <header class="barra">${volver()}<h1 class="titulo" id="kids-t-dibujar" tabindex="-1">${icon('pincel')}<span>${T.dibujar}</span></h1>${candado()}</header>
  <div class="ideas" id="kids-dib-elegir"><h2>${T.queDibujo}</h2><div class="ideas-grid" id="kids-ideas"></div></div>
  <p class="peticion" id="kids-peticion" hidden><img class="cara" alt=""><span></span></p>
  <figure class="lienzo" id="kids-lienzo" hidden></figure>
  <p class="paso" id="kids-paso" role="status" hidden></p>
  <div class="chispas" id="kids-chispas" aria-hidden="true" hidden>
    <svg style="left:10%;top:24%"><use href="#k-chispa"/></svg><svg style="left:86%;top:20%;animation-delay:-.8s"><use href="#k-chispa"/></svg><svg style="left:8%;top:58%;animation-delay:-1.6s;width:24px;height:24px"><use href="#k-chispa"/></svg>
  </div>
  <img class="fus-mira" data-elffuss id="kids-fus-mira" src="${img('fus-habla')}" alt="" hidden>
  <div class="dormido" id="kids-dib-dormido" hidden><span class="luna-grande" aria-hidden="true">☾</span><p>${T.duerme}</p></div>
  <div class="voz" id="kids-dib-voz" aria-hidden="true" hidden>${'<i></i>'.repeat(VOZ_BARS)}</div>
  <nav class="acciones" id="kids-dib-acciones">
    <button class="pildora amarillo" id="kids-dimelo" type="button">${icon('micro')}<span>${T.dimelo}</span></button>
    <button class="pildora guardar" id="kids-guardar" type="button" aria-pressed="false" hidden>${icon('corazon')}<span>${T.meGusta}</span></button>
    <button class="pildora" id="kids-otra-dibujo" type="button" hidden><span class="disco d-otra">${icon('otra')}</span><span>${T.otraVez}</span></button>
    <button class="pildora amarillo" id="kids-dib-hablar" type="button" hidden>${icon('micro')}<span>${T.hablar}</span></button>
  </nav>
</section>

<section class="kids-screen" id="kids-miscosas" aria-labelledby="kids-t-miscosas" hidden>
  ${escena(true)}
  <header class="barra">${volver()}<h1 class="titulo" id="kids-t-miscosas" tabindex="-1"><span>${T.miscosas}</span></h1>${candado()}</header>
  <div class="cosas"><ul class="cosas-grid" id="kids-cosas"></ul><div class="vacio" id="kids-vacio" hidden><p>${T.vacio}</p><img src="${img('cofre')}" alt=""></div></div>
  <div class="capa" id="kids-capa" role="dialog" aria-modal="true" aria-label="${T.tirar}" hidden>
    <div class="capa-caja" id="kids-capa-menu"><div class="que" id="kids-capa-que" aria-hidden="true"></div><div class="fila">
      <button class="pildora" id="kids-tirar" type="button"><span class="disco d-tirar">${icon('papelera')}</span><span>${T.tirar}</span></button>
      <button class="pildora" id="kids-capa-volver" type="button"><span class="disco d-volver">${icon('volver')}</span><span>${T.volver}</span></button>
    </div></div>
    <div class="capa-caja" id="kids-capa-confirma" hidden><div class="que" id="kids-capa-que2" aria-hidden="true"></div><p>${T.lotiramos}</p><div class="fila">
      <button class="pildora si-no" id="kids-si" type="button"><span class="disco d-tirar">${icon('papelera')}</span><span>${T.si}</span></button>
      <button class="pildora si-no" id="kids-no" type="button"><span class="disco d-volver">${icon('volver')}</span><span>${T.no}</span></button>
    </div></div>
  </div>
</section>

<section class="kids-screen" id="kids-ver" aria-labelledby="kids-t-ver" hidden>
  <h1 class="oculto" id="kids-t-ver" tabindex="-1">${T.miscosas}</h1>
  ${escena(true)}
  <header class="barra">${volver()}${candado()}</header>
  <div class="pregunta" id="kids-ver-pregunta" hidden><p></p><img class="cara" alt=""></div>
  <figure class="ver-dibujo" id="kids-ver-dibujo" hidden><img alt=""></figure>
  <div class="bocadillo" id="kids-ver-charla" hidden><p></p></div>
  <figure class="explica" id="kids-ver-explica" hidden><img alt=""></figure>
  <img class="fus-mira" data-elffuss id="kids-ver-fus" src="${img('fus-habla')}" alt="" hidden>
  <nav class="acciones"><button class="pildora guardar" id="kids-ver-fav" type="button" aria-pressed="false">${icon('corazon')}<span>${T.meGusta}</span></button><button class="pildora amarillo" id="kids-ver-decorar" type="button" hidden>${icon('pincel')}<span>${T.decorar}</span></button></nav>
</section>

<section class="kids-screen" id="kids-descanso" aria-labelledby="kids-descanso-txt" hidden>
  ${escena(true)}
  <header class="barra"><span></span>${candado()}</header>
  <div class="descanso"><span class="reloj" aria-hidden="true">🕔</span><p id="kids-descanso-txt" tabindex="-1"></p></div>
  <img class="fus-duerme" data-elffuss src="${img('fus-habla')}" alt="">
</section>

<section class="kids-screen" id="kids-preparar" hidden>
  ${escena(true)}
  <header class="barra"><span></span>${candado()}</header>
  <div class="preparar">
    <img src="${img('fus-habla')}" alt="">
    <h2 id="kids-preparar-t" tabindex="-1">Antes de empezar</h2>
    <p id="kids-preparar-nino">Elffuss se está preparando para oírte. Pídeselo a papá o mamá.</p>
    <div class="padres">
      <p id="kids-preparar-txt"></p>
      <progress id="kids-preparar-barra" max="100" hidden></progress>
      <p class="nota" id="kids-preparar-nota">Mejor con wifi.</p>
    </div>
    <div class="fila">
      <button class="pildora amarillo" id="kids-preparar-si" type="button"><span>Preparar</span></button>
      <button class="pildora" id="kids-preparar-no" type="button"><span>Ahora no</span></button>
    </div>
  </div>
</section>
${camaraTemplate({ icon, volver, candado, escena })}
${editarTemplate({ icon, volver, candado, escena })}`;
}

/**
 * Mount kids mode. `env` comes from chat.js:
 *   state            the frame's kids state {child, family, tools, offline, filterSha256, state}
 *   link()           the Link client (or null while it loads); ensureLink() loads it
 *   transcribe       media-tools transcribe (Whisper here)
 *   asrMissing()     bytes Whisper still has to download here (0 = ready; -1 = it cannot run here)
 *   allowAsr(on)     the parent said «Preparar»: the next Whisper download needs no other question
 *   local            { available(): boolean, turn({system, history, onTok, signal}) → answer text } (no Central)
 *   kidsLocal()      { prompt, gate(onText, onHit), maxChars } for the device's model, or null (rules, list hash)
 *   openExit()       the parents' keypad (Link frame, full screen; without a Central, solo.js's)
 *   onAdult()        the right code was typed: the adult chat, for a while
 *   solo             without a Central (chat.js): { trial, check(tool, text?, picture?) → null | {code, resume?},
 *                    touch(), canDraw(), draw({prompt, seed, signal, onProgress}) → {png: ArrayBuffer}, exitTrial() }
 */
export function mountKids(env) {
  let state = env.state;
  const root = document.createElement('div');
  root.id = 'kids';
  root.setAttribute('lang', 'es');
  root.innerHTML = template();
  document.body.append(root);
  const $ = (id) => root.querySelector(`#${id}`);
  const voice = createKidsVoice({ transcribe: env.transcribe });
  // Elffuss alive on the screen in sight (elffuss-anim.js); without WebGL the picture stays as it was.
  const elf = createElffuss({ src: img('fus-habla') });
  const alive = () => elf.attach(root.querySelector(`#${current} img[data-elffuss]:not([hidden])`));
  let current = 'kids-inicio';
  let cam = null; // the camera (camara.js), made once the screens are wired
  let ed = null; // «Decorar» (editar.js), the same
  let capturaDesde = null; // 'miscosas' when a photo or a video was opened from there
  let turn = null; // AbortController of what is running (listening, answering, drawing)
  let read = null; // the reader of the answer being said
  const spoken = { q: '', a: '', readQ: false }; // readQ: the question was a topic's, and Elffuss says it too

  // ---------------- screens
  function show(id) {
    // The parents' screens over the clearing (solo.js) are theirs to close.
    for (const s of root.querySelectorAll('.kids-screen:not(.kids-solo)')) s.hidden = s.id !== id;
    current = id;
    root.querySelector(`#${id} [tabindex="-1"]`)?.focus({ preventScroll: true });
    elf.mood(id === 'kids-descanso' ? 'sleep' : 'idle');
    alive();
  }
  function stopAll() {
    turn?.abort();
    turn = null;
    read?.stop();
    read = null;
    meterStop();
    picture?.abort();
    picture = null;
    cam?.stop(); // the camera never stays on behind another screen
    ed?.stop();
  }

  // ---------------- the shape of the voice while Elffuss listens: bars that follow what the microphone hears
  let meterRaf = 0, meterEl = null;
  function meter(handle, el) {
    meterStop();
    meterEl = el;
    el.hidden = false;
    const bars = [...el.children];
    const tick = () => {
      const b = handle.bands?.(bars.length) || [];
      // The middle bars a little taller: the voice reads as a shape, not a row of equal sticks.
      elf.level(Math.max(0, ...b));
      bars.forEach((x, i) => x.style.setProperty('--v', String(Math.max(0.08, Math.min(1, (b[i] || 0) * (1.15 - Math.abs(i - (bars.length - 1) / 2) / bars.length))))));
      meterRaf = requestAnimationFrame(tick);
    };
    tick();
  }
  function meterStop() {
    cancelAnimationFrame(meterRaf);
    meterRaf = 0;
    if (meterEl) meterEl.hidden = true;
    meterEl = null;
  }
  const home = () => (stopAll(), paintInicio(), show('kids-inicio'));
  /** One word, said: a tap on a place says its name (§27.7 «voice first»), in Elffuss's voice. */
  const say = (text) => voice.say(text);

  // ---------------- what can be done now
  const link = () => env.link();
  const online = () => link()?.status?.status === 'online' && !!link()?.status?.hub?.use_hub;
  const hubModel = () => link()?.status?.hub?.models?.[0] ?? null;
  const tools = () => state.tools || {};
  const solo = env.solo || null;
  const localTalk = () => !!env.kidsLocal() && env.local.available();
  const canTalk = () => (solo ? localTalk() : (online() && !!hubModel()) || localTalk());
  const canDraw = () => (solo ? solo.canDraw() : online() && !!link()?.status?.hub?.draw);
  /** Without a Central, this device says no the way the Central would (hours, time a day, the word lists). */
  const refused = (tool, text, picture = false) => {
    const r = solo?.check(tool, text, picture);
    return r ? Object.assign(new Error(r.code), r) : null;
  };
  const silence = () => SILENCE_MS[state.child?.age_band] ?? 1300;

  async function paintInicio() {
    $('kids-name').textContent = state.child?.name || '';
    $('kids-avatar').src = avatar(state.child?.avatar);
    $('kids-aviso').hidden = true;
    for (const a of root.querySelectorAll('#kids-inicio .sitio')) {
      const act = a.dataset.act;
      // Off by the rules: gone (the clearing rearranges itself); not possible now: asleep under the moon.
      a.hidden = act !== 'miscosas' && tools()[act] === false;
      a.classList.toggle('duerme', act === 'dibujar' ? !canDraw() : act === 'preguntar' ? !canTalk() : false);
    }
    $('kids-fus').hidden = tools().hablar === false;
    const last = await store.lastDrawing().catch(() => null);
    const mini = root.querySelector('.lienzo-mini img');
    if (last?.png) {
      if (mini.dataset.id !== last.id) {
        if (mini.src) URL.revokeObjectURL(mini.src);
        mini.src = URL.createObjectURL(store.pictureOf(last));
        mini.dataset.id = last.id;
      }
      mini.hidden = false;
    } else mini.hidden = true;
  }

  function sleepNotice(a) {
    const box = $('kids-aviso');
    const r = a.getBoundingClientRect();
    box.textContent = T.duerme;
    box.style.left = `${Math.min(Math.max(r.left + r.width / 2, 200), innerWidth - 200)}px`;
    box.style.top = `${Math.max(r.top - 8, 120)}px`;
    box.hidden = false;
    say(T.duerme);
    clearTimeout(sleepNotice.t);
    sleepNotice.t = setTimeout(() => (box.hidden = true), 4000);
  }

  // ---------------- Hablar / Preguntar
  const H = $('kids-hablar');
  function hablarState(s, { text = '' } = {}) {
    H.dataset.state = s;
    const estado = $('kids-estado');
    const msg = { escuchando: T.escucho, pensando: T.pensando, 'no-oido': T.noOi, 'sin-modelo': T.sinModelo, permiso: T.permiso, ups: T.ups }[s];
    estado.hidden = !msg;
    estado.textContent = msg || '';
    $('kids-bocadillo').hidden = !['hablando', 'listo', 'filtro'].includes(s) || !$('kids-bocadillo').textContent;
    if (s === 'listo' && !spoken.a) $('kids-bocadillo').hidden = true;
    $('kids-parar').hidden = s !== 'hablando';
    $('kids-otra').hidden = !(['hablando', 'listo', 'filtro'].includes(s) && spoken.a);
    $('kids-habla-otra').hidden = !['listo', 'no-oido', 'filtro', 'ups', 'sin-modelo', 'permiso'].includes(s) || s === 'sin-modelo';
    $('kids-fus-grande').setAttribute('aria-label', s === 'escuchando' ? T.escucho : T.tocaHabla);
    elf.mood(s === 'escuchando' ? 'listening' : s === 'pensando' ? 'thinking' : 'idle');
    if (s === 'escuchando' && listening) meter(listening, $('kids-voz'));
    else if (meterEl === $('kids-voz')) meterStop();
  }

  function paintQuestion(q) {
    $('kids-pregunta').textContent = q;
    $('kids-cara').src = avatar(state.child?.avatar);
    $('kids-cara').alt = state.child?.name || '';
    $('kids-pregunta-caja').hidden = !q;
  }

  function answerReset() {
    const p = $('kids-bocadillo').querySelector('p');
    p.replaceChildren();
    spoken.a = '';
    explainReset();
  }

  /** The sentence being said, lit and in sight (a long answer scrolls inside the bubble). */
  function light(spans, i) {
    spans.forEach((sp, k) => (sp.classList.toggle('ahora', k === i), sp.classList.toggle('dicho', k < i)));
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    try {
      spans[i]?.scrollIntoView({ block: 'nearest', behavior: reduce ? 'auto' : 'smooth' });
    } catch {
      /* old engines */
    }
  }

  /**
   * Paint and read sentences as they come; returns {push(s), end(), stop()}. `question`: said first, before the
   * answer (a topic's question, owner 2026-12-03: «sale escrita la pregunta pero no la lee… si el niño no sabe leer no
   * sabe de qué hablan»); it is not in the bubble, so it lights nothing there.
   */
  function answerOut(question = null) {
    const p = $('kids-bocadillo').querySelector('p');
    const spans = [];
    const lit = []; // the reader's sentence k → its span in the bubble, or -1 (the question)
    read?.stop();
    const r = voice.reader({
      onSay: (i) => (lit[i] >= 0 ? light(spans, lit[i]) : null),
      onDone: () => {
        spans.forEach((sp) => (sp.classList.remove('ahora'), sp.classList.add('dicho')));
        if (read === r) read = null;
        if (H.dataset.state === 'hablando') hablarState('listo');
      },
    });
    read = r;
    if (question) {
      lit.push(-1);
      r.push(question);
    }
    return {
      push(s) {
        const sp = document.createElement('span');
        sp.textContent = s;
        if (spans.length) p.append(' ');
        p.append(sp);
        spans.push(sp);
        lit.push(spans.length - 1);
        spoken.a += (spoken.a ? ' ' : '') + s;
        $('kids-bocadillo').hidden = false;
        if (H.dataset.state !== 'hablando') hablarState('hablando');
        r.push(s);
      },
      end: () => r.end(),
      stop: () => r.stop(),
    };
  }

  /** Re-read what Elffuss said, from a tap; `question` first, when it was a topic's (or a talk kept in Mis cosas). */
  function readAgain(text, target = $('kids-bocadillo'), question = null) {
    voice.unlockSpeech();
    const p = target.querySelector('p');
    p.replaceChildren();
    const spans = [];
    read?.stop();
    const parts = voice.sentences(text);
    const off = question ? 1 : 0;
    const r = voice.reader({
      onSay: (i) => (i >= off ? light(spans, i - off) : null),
      onDone: () => {
        spans.forEach((sp) => (sp.classList.remove('ahora'), sp.classList.add('dicho')));
        if (read === r) read = null;
        if (target === $('kids-bocadillo') && H.dataset.state === 'hablando') hablarState('listo');
      },
    });
    read = r;
    if (question) r.push(question);
    for (const s of parts) {
      const sp = document.createElement('span');
      sp.textContent = s;
      if (spans.length) p.append(' ');
      p.append(sp);
      spans.push(sp);
      r.push(s);
    }
    target.hidden = false;
    if (target === $('kids-bocadillo')) hablarState('hablando');
    r.end();
  }

  /** From a tap on Elffuss: listen now (the iPad gives the microphone only inside the tap), then ask. */
  function startListening(tool = 'hablar') {
    stopAll();
    if (!canTalk()) {
      show('kids-hablar');
      answerReset();
      paintQuestion('');
      hablarState('sin-modelo');
      say(T.sinModelo);
      return;
    }
    show('kids-hablar');
    answerReset();
    paintQuestion('');
    hablarState('escuchando');
    const ctl = new AbortController();
    turn = ctl;
    const l = voice.listen({ signal: ctl.signal, silenceMs: silence(), onPhase: (ph) => turn === ctl && hablarState(ph) });
    listening = l;
    l.done.then(
      ({ text }) => {
        if (turn !== ctl) return;
        listening = null;
        if (!text) {
          hablarState('no-oido');
          say(T.noOi);
          return;
        }
        ask(text, tool, ctl);
      },
      async (e) => {
        if (turn !== ctl || e?.name === 'AbortError') return;
        listening = null;
        if (e?.code === 'asr-missing') return prepare();
        hablarState('ups');
        say(T.ups);
      },
    );
  }
  let listening = null;

  /** Ask Elffuss: the Central under the kids rules, else this device's model with the signed kids prompt. */
  async function ask(q, tool, ctl = new AbortController(), { readQ = false } = {}) {
    turn = ctl;
    spoken.q = q;
    spoken.readQ = readQ;
    show('kids-hablar');
    paintQuestion(q);
    answerReset();
    hablarState('pensando');
    const out = answerOut(readQ ? q : null);
    const ss = sentenceStream();
    // What the model writes as stage directions («*se pone colorado*») is neither shown nor said.
    const sf = stageFilter();
    const put = (s) => {
      const t = tidy(s);
      if (t) out.push(t);
    };
    const onTok = (t) => {
      if (turn !== ctl) return;
      for (const s of ss.push(sf.push(t))) put(s);
    };
    let filtered = false;
    try {
      if (!solo && online() && hubModel()) {
        const r = await link().llm({ model: hubModel(), system: '', history: [{ role: 'user', content: q }], tool, maxTokens: 300, reason: false }, { onTok, signal: ctl.signal });
        filtered = !!r.filtered;
      } else {
        const no = refused(tool, q);
        if (no) throw no;
        const k = env.kidsLocal();
        if (!k || !env.local.available()) throw Object.assign(new Error('no model'), { code: 'sin-modelo' });
        let gateHit = false;
        const gate = k.gate((text) => onTok(text), () => {
          gateHit = true;
          ctl.abort();
        });
        let chars = 0;
        try {
          await env.local.turn({ system: k.prompt, history: [{ role: 'user', content: q }], signal: ctl.signal, onTok: (t) => {
            chars += t.length;
            if (chars > k.maxChars) return ctl.abort();
            gate.push(t);
          } });
        } catch (e) {
          if (!gateHit && !(ctl.signal.aborted && chars > k.maxChars)) throw e;
        }
        gate.end();
        filtered = gateHit;
        solo?.touch();
      }
      if (turn !== ctl) return;
      for (const s of [...ss.push(sf.end()), ...ss.end()]) put(s);
      out.end();
      if (!spoken.a) {
        out.stop();
        hablarState('ups');
        say(T.ups);
        return;
      }
      if (filtered && H.dataset.state !== 'hablando') hablarState('filtro');
      if (filtered) return;
      const rec = await store.keep({ kind: 'charla', q, a: spoken.a, tool }).catch(() => null);
      if (turn === ctl) explain(q, spoken.a, rec);
    } catch (e) {
      if (turn !== ctl && !e?.code) return;
      out.stop();
      if (e?.name === 'AbortError' || e?.code === 'aborted') return;
      fault(e, 'hablar');
    }
  }

  /**
   * A picture that explains the answer (owner, 2026-12-01: «cuando le preguntes, que cree imágenes de lo que le está
   * preguntando, muy gráficas para niños, que se lo expliquen»): drawn like Dibujar's, from the question and the start
   * of the answer, while Elffuss reads it. Kept with the talk in Mis cosas. Only where Dibujar is allowed and can draw now;
   * anything that stops it leaves the answer as it is (no «¡Ups!» for a picture nobody asked for).
   */
  let picture = null; // AbortController of the picture being made for an answer
  async function explain(q, a, rec) {
    if (tools().dibujar === false || !canDraw()) return;
    picture?.abort();
    const ctl = new AbortController();
    picture = ctl;
    const fig = $('kids-explica');
    fig.classList.remove('aparece');
    const sheet = paper();
    fig.replaceChildren(sheet);
    const steps = painting(sheet);
    fig.hidden = false;
    H.dataset.dibujo = 'pintando';
    // The question and the first sentences of the answer: what is explained, not only what was asked.
    const words = `${q.replace(/[¿?¡!]/g, '')}. ${a}`.replace(/\s+/g, ' ').slice(0, 240);
    const seed = Math.floor(Math.random() * 2 ** 31);
    try {
      let r;
      if (solo) {
        if (refused('dibujar', words, true)) throw Object.assign(new Error('no'), { code: 'refused' });
        r = await solo.draw({ prompt: words, seed, signal: ctl.signal, onProgress: steps.progress });
        solo.touch();
      } else r = await link().task({ task: 'text-to-image', prompt: words, tool: 'dibujar', seed, quick: true }, { signal: ctl.signal, onProgress: steps.progress });
      if (picture !== ctl || !r?.png) return;
      const im = document.createElement('img');
      im.alt = `Dibujo: ${q}`;
      im.src = URL.createObjectURL(new Blob([r.png], { type: 'image/png' }));
      fig.replaceChildren(im);
      fig.classList.add('aparece');
      H.dataset.dibujo = 'listo';
      if (rec) await store.update(rec.id, { png: r.png }).catch(() => {});
    } catch {
      if (picture !== ctl) return;
      fig.hidden = true;
      delete H.dataset.dibujo;
    } finally {
      steps.stop();
      if (picture === ctl) picture = null;
    }
  }
  function explainReset() {
    picture?.abort();
    picture = null;
    $('kids-explica').hidden = true;
    $('kids-explica').replaceChildren();
    delete H.dataset.dibujo;
  }

  /** What the Central (or the device) refused, in the child's words. */
  function fault(e, where) {
    const code = e?.code;
    // For inspection (tests, the console): the child only ever sees the words below.
    (globalThis.__kids ||= {}).fault = { where, code: code ?? null, name: e?.name ?? null, message: String(e?.message ?? e ?? '').slice(0, 200) };
    if (code === 'schedule' || code === 'daily-limit') return rest(code, e.resume);
    if (where === 'hablar') {
      answerReset();
      if (code === 'filtered') {
        const out = answerOut();
        out.push(ENDING);
        out.end();
        return hablarState('filtro');
      }
      if (code === 'policy') return (hablarState('permiso'), say(T.permiso));
      // 'quota': the Central's limit (Link spec 001) is a «not now» like a busy Central, not a fault to try again
      if (['sin-modelo', 'hub-gone', 'busy', 'quota', 'model-missing', 'use-hub-off', 'suspended'].includes(code)) return (hablarState('sin-modelo'), say(T.sinModelo));
      return (hablarState('ups'), say(T.ups));
    }
    // Dibujar
    if (code === 'filtered') return dibujarAviso(ENDING);
    if (code === 'policy') return dibujarAviso(T.permiso);
    if (['unavailable', 'hub-gone', 'busy', 'quota', 'use-hub-off', 'suspended', 'scope'].includes(code)) return dibujarDormido();
    return dibujarAviso(T.ups, true);
  }

  function rest(code, resume) {
    stopAll();
    $('kids-descanso-txt').textContent = code === 'daily-limit' ? T.mucho : T.descansar(resume);
    show('kids-descanso');
    say($('kids-descanso-txt').textContent);
  }

  // ---------------- a picture being painted (owner, 2026-12-03: «cuando se está creando el dibujo no queda muy bien»):
  // not an empty striped box but paper that fills with watercolour washes, step by step, a big brush moving over it and
  // three drops that fill in; no numbers. The steps move with the task's progress and, when it says nothing (the first
  // download, a picture maker that runs in one go), with time, so the paper is never still.
  function paper() {
    const d = document.createElement('div');
    d.className = 'blanco pintando';
    d.dataset.paso = '0';
    d.innerHTML = `${'<i class="mancha"></i>'.repeat(5)}<span class="pincel" aria-hidden="true">${icon('pincel')}</span><span class="gotas" aria-hidden="true"><i></i><i></i><i></i></span>`;
    return d;
  }
  function painting(el, onStep = () => {}) {
    let k = 0;
    const set = (n) => {
      n = Math.min(T.pasos.length - 1, n);
      if (n <= k) return;
      k = n;
      el.dataset.paso = String(k);
      onStep(k);
    };
    const t1 = setTimeout(() => set(1), 3000);
    const t2 = setTimeout(() => set(2), 8000);
    return {
      progress: (p) => p?.steps && set(Math.floor((p.step / p.steps) * T.pasos.length)),
      stop: () => (clearTimeout(t1), clearTimeout(t2)),
    };
  }

  // ---------------- Dibujar
  const D = $('kids-dibujar');
  let lastIdea = null;
  let shownDrawing = null;
  function dibujarState(s) {
    D.dataset.state = s;
    $('kids-dib-elegir').hidden = s !== 'elegir';
    $('kids-peticion').hidden = !['creando', 'listo', 'aviso'].includes(s);
    $('kids-lienzo').hidden = !['creando', 'listo'].includes(s);
    $('kids-paso').hidden = !['creando', 'aviso'].includes(s);
    $('kids-chispas').hidden = s !== 'listo';
    $('kids-fus-mira').hidden = !['creando', 'listo', 'aviso'].includes(s);
    $('kids-dib-dormido').hidden = s !== 'dormido';
    $('kids-dimelo').hidden = s !== 'elegir';
    $('kids-guardar').hidden = s !== 'listo';
    $('kids-otra-dibujo').hidden = !['listo', 'aviso'].includes(s);
    // With the picture made, Elffuss can be talked to again from here (owner, 2026-12-01: «una vez dibuja no le puedo
    // volver a hablar»): the one yellow of this screen.
    $('kids-dib-hablar').hidden = s !== 'listo' || tools().hablar === false;
    alive();
  }
  function openDibujar() {
    stopAll();
    show('kids-dibujar');
    if (!canDraw()) return dibujarDormido();
    dibujarState('elegir');
  }
  function dibujarDormido() {
    dibujarState('dormido');
    say(T.duerme);
  }
  function dibujarAviso(text, retry = false) {
    dibujarState('aviso');
    $('kids-paso').textContent = text;
    $('kids-otra-dibujo').hidden = !retry;
    say(text);
  }
  async function draw(idea) {
    stopAll();
    lastIdea = idea;
    const ctl = new AbortController();
    turn = ctl;
    const pet = $('kids-peticion');
    pet.querySelector('img').src = avatar(state.child?.avatar);
    pet.querySelector('span').textContent = `«${idea.label}»`;
    const lienzo = $('kids-lienzo');
    lienzo.classList.remove('aparece');
    const sheet = paper();
    lienzo.replaceChildren(sheet);
    dibujarState('creando');
    $('kids-paso').textContent = T.pasos[0];
    // What is being drawn, said: a child who cannot read the request still knows (owner, 2026-12-03).
    say(`${idea.label}. ${T.pasos[0]}`);
    const steps = painting(sheet, (k) => turn === ctl && ($('kids-paso').textContent = T.pasos[k]));
    try {
      const seed = Math.floor(Math.random() * 2 ** 31);
      const onProgress = (p) => turn === ctl && steps.progress(p);
      let r;
      if (solo) {
        const no = refused('dibujar', idea.prompt, true);
        if (no) throw no;
        r = await solo.draw({ prompt: idea.prompt, seed, signal: ctl.signal, onProgress });
        solo.touch();
      } else r = await link().task({ task: 'text-to-image', prompt: idea.prompt, tool: 'dibujar', seed }, { signal: ctl.signal, onProgress });
      steps.stop();
      if (turn !== ctl) return;
      const png = new Blob([r.png], { type: 'image/png' });
      const rec = await store.keep({ kind: 'dibujo', png: r.png, idea: idea.label, prompt: idea.prompt });
      shownDrawing = rec;
      const im = document.createElement('img');
      im.alt = `Dibujo: ${idea.label}`;
      im.src = URL.createObjectURL(png);
      lienzo.replaceChildren(im);
      lienzo.classList.add('aparece');
      $('kids-guardar').setAttribute('aria-pressed', 'false');
      dibujarState('listo');
      turn = null;
    } catch (e) {
      steps.stop();
      if (turn !== ctl || e?.name === 'AbortError' || e?.code === 'aborted') return;
      turn = null;
      fault(e, 'dibujar');
    }
  }

  // ---------------- Mis cosas
  const urls = [];
  async function openMisCosas() {
    stopAll();
    show('kids-miscosas');
    $('kids-capa').hidden = true;
    const ul = $('kids-cosas');
    for (const u of urls.splice(0)) URL.revokeObjectURL(u);
    const list = await store.all().catch(() => []);
    ul.replaceChildren(...list.map((rec) => {
      const li = document.createElement('li');
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'kids-cosa';
      b.dataset.kind = rec.kind;
      b.dataset.id = rec.id;
      if ((rec.kind === 'dibujo' || rec.kind === 'foto' || rec.kind === 'video') && store.pictureOf(rec)) {
        const u = URL.createObjectURL(store.pictureOf(rec));
        urls.push(u);
        const im = document.createElement('img');
        im.className = 'dib';
        im.src = u;
        im.alt = '';
        b.append(im);
        if (rec.kind === 'video') b.append(Object.assign(document.createElement('span'), { className: 'play', ariaHidden: 'true', textContent: '▶' }));
        b.setAttribute('aria-label', rec.kind === 'foto' ? 'Foto' : rec.kind === 'video' ? 'Vídeo' : `Dibujo: ${rec.idea || ''}`);
      } else {
        const c = document.createElement('span');
        c.className = rec.png ? 'charla con-dibujo' : 'charla';
        const p = document.createElement('p');
        p.textContent = rec.q || '';
        const f = document.createElement('img');
        if (rec.png) {
          // The talk's own picture, with the question under it.
          const u = URL.createObjectURL(store.pictureOf(rec));
          urls.push(u);
          f.src = u;
          f.className = 'dib';
          c.append(f, p);
        } else {
          f.src = img('fus-habla');
          c.append(p, f);
        }
        f.alt = '';
        b.append(c);
        b.setAttribute('aria-label', `Charla: ${rec.q || ''}`);
      }
      const fav = document.createElement('span');
      fav.className = 'fav';
      fav.hidden = !rec.fav;
      fav.innerHTML = icon('corazon');
      fav.setAttribute('aria-hidden', 'true');
      b.append(fav);
      pressable(b, () => openThing(rec), () => menuFor(rec));
      li.append(b);
      return li;
    }));
    $('kids-vacio').hidden = list.length > 0;
  }

  /** A tap opens; a long press (PRESS_MS) offers the bin. Never both. */
  function pressable(el, onTap, onLong) {
    let timer = 0, long = false, x0 = 0, y0 = 0;
    el.addEventListener('pointerdown', (e) => {
      long = false;
      x0 = e.clientX;
      y0 = e.clientY;
      clearTimeout(timer);
      timer = setTimeout(() => {
        long = true;
        onLong();
      }, PRESS_MS);
    });
    const cancel = () => clearTimeout(timer);
    el.addEventListener('pointermove', (e) => Math.hypot(e.clientX - x0, e.clientY - y0) > PRESS_SLOP && cancel());
    el.addEventListener('pointerup', cancel);
    el.addEventListener('pointerleave', cancel);
    el.addEventListener('pointercancel', cancel);
    el.addEventListener('contextmenu', (e) => e.preventDefault());
    el.addEventListener('click', (e) => {
      e.preventDefault();
      if (long) return void (long = false);
      onTap();
    });
  }

  let menuRec = null;
  function menuFor(rec) {
    menuRec = rec;
    // What would go, in sight, in both steps.
    for (const id of ['kids-capa-que', 'kids-capa-que2']) {
      const box = $(id);
      if (store.pictureOf(rec)) {
        const im = document.createElement('img');
        im.alt = '';
        im.src = URL.createObjectURL(store.pictureOf(rec));
        box.replaceChildren(im);
      } else {
        const p = document.createElement('p');
        p.textContent = rec.q || '';
        box.replaceChildren(p);
      }
    }
    $('kids-capa').hidden = false;
    $('kids-capa-menu').hidden = false;
    $('kids-capa-confirma').hidden = true;
    $('kids-capa-volver').focus({ preventScroll: true });
  }

  let verRec = null;
  function openThing(rec) {
    stopAll();
    // A photo or a video opens on the camera's own screen: big, and «Magia» for a photo.
    if (rec.kind === 'foto' || rec.kind === 'video') {
      capturaDesde = 'miscosas';
      return cam.view(rec);
    }
    verRec = rec;
    show('kids-ver');
    $('kids-ver-fav').setAttribute('aria-pressed', String(!!rec.fav));
    const fig = $('kids-ver-dibujo');
    const ch = $('kids-ver-charla');
    const pq = $('kids-ver-pregunta');
    const ex = $('kids-ver-explica');
    ex.hidden = !(rec.kind === 'charla' && rec.png);
    $('kids-ver').toggleAttribute('data-dibujo', !ex.hidden);
    if (!ex.hidden) {
      ex.querySelector('img').src = URL.createObjectURL(store.pictureOf(rec));
      ex.querySelector('img').alt = `Dibujo: ${rec.q || ''}`;
    }
    // A drawing (one asked for, one decorated, a page coloured in) can be decorated too: stickers, a frame, coloured
    // in by the Central («Con colores»), moving…
    $('kids-ver-decorar').hidden = !(rec.kind === 'dibujo' && rec.png);
    if (rec.kind === 'dibujo' && rec.png) {
      fig.querySelector('img').src = URL.createObjectURL(store.pictureOf(rec));
      fig.querySelector('img').alt = `Dibujo: ${rec.idea || ''}`;
      fig.hidden = false;
      ch.hidden = true;
      pq.hidden = true;
      $('kids-ver-fus').hidden = true;
    } else {
      fig.hidden = true;
      pq.querySelector('p').textContent = rec.q || '';
      pq.querySelector('img').src = avatar(state.child?.avatar);
      pq.hidden = !rec.q;
      $('kids-ver-fus').hidden = false;
      alive();
      readAgain(rec.a || '', ch, rec.q || null);
    }
  }

  // ---------------- the lock: held 3 s, the parents' keypad
  function lockable(btn) {
    let timer = 0;
    const start = (e) => {
      e.preventDefault();
      btn.classList.add('aguantando');
      clearTimeout(timer);
      timer = setTimeout(() => {
        btn.classList.remove('aguantando');
        stopAll();
        env.openExit();
      }, LOCK_MS);
    };
    const cancel = () => {
      clearTimeout(timer);
      btn.classList.remove('aguantando');
    };
    btn.addEventListener('pointerdown', start);
    for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) btn.addEventListener(ev, cancel);
    btn.addEventListener('contextmenu', (e) => e.preventDefault());
    // A tap says nothing and does nothing (NOTAS: «Al tocarlo no dice nada»).
    btn.addEventListener('click', (e) => e.preventDefault());
  }
  if (!solo?.trial) root.querySelectorAll('.candado').forEach(lockable);

  // ---------------- getting ready (with a parent): the listening model, once
  async function prepare() {
    stopAll();
    const need = await env.asrMissing().catch(() => -1);
    if (need === 0) return home();
    show('kids-preparar');
    const mb = need > 0 ? Math.max(1, Math.round(need / 1e6)) : 0;
    $('kids-preparar-txt').textContent = need < 0
      ? 'Este aparato no puede reconocer la voz. Elffuss seguirá aquí para dibujar y guardar las cosas.'
      : `Para que Elffuss entienda lo que le dicen, este aparato guarda un modelo de voz de ${mb} MB una sola vez. Lo que se dice no sale del aparato.`;
    $('kids-preparar-nino').hidden = need < 0;
    $('kids-preparar-si').hidden = need < 0;
    $('kids-preparar-nota').textContent = 'Mejor con wifi.';
    $('kids-preparar-nota').hidden = need < 0;
    $('kids-preparar-barra').hidden = true;
  }
  $('kids-preparar-no').addEventListener('click', () => home());
  $('kids-preparar-si').addEventListener('click', async () => {
    const b = $('kids-preparar-si');
    b.disabled = true;
    b.querySelector('span').textContent = 'Preparando…';
    env.allowAsr(true);
    const bar = $('kids-preparar-barra');
    bar.hidden = false;
    bar.removeAttribute('value');
    let failed = false;
    try {
      // A moment of silence through Whisper: it downloads, loads and answers nothing.
      const r = await env.transcribe(new Float32Array(16000), { language: 'es', onProgress: (p) => (Number.isFinite(p?.pct) ? (bar.value = p.pct) : null) });
      failed = r?.error != null || !!r?.reason;
    } catch {
      failed = true;
    } finally {
      env.allowAsr(false);
      b.disabled = false;
      b.querySelector('span').textContent = 'Preparar';
    }
    const left = await env.asrMissing().catch(() => -1);
    if (left === 0) {
      say(`¡Hola, ${state.child?.name || ''}! Soy Elffuss.`);
      elf.greet();
      home();
      return;
    }
    await prepare();
    if (failed) $('kids-preparar-nota').textContent = 'No se ha podido descargar. Comprueba la conexión y vuelve a pulsar «Preparar».';
  });

  // ---------------- wiring
  $('kids-fus').addEventListener('click', () => startListening('hablar'));
  $('kids-fus-grande').addEventListener('click', () => {
    if (H.dataset.state === 'escuchando') return listening?.stop();
    if (H.dataset.state === 'pensando' || H.dataset.state === 'hablando') return;
    startListening(H.dataset.tool || 'hablar');
  });
  $('kids-habla-otra').addEventListener('click', () => startListening(H.dataset.tool || 'hablar'));
  $('kids-parar').addEventListener('click', () => {
    read?.stop();
    read = null;
    hablarState('listo');
  });
  $('kids-otra').addEventListener('click', () => spoken.a && readAgain(spoken.a, $('kids-bocadillo'), spoken.readQ ? spoken.q : null));
  for (const a of root.querySelectorAll('#kids-inicio .sitio')) {
    a.addEventListener('click', (e) => {
      e.preventDefault();
      const act = a.dataset.act;
      if (a.classList.contains('duerme')) return sleepNotice(a);
      say(T[act]);
      if (act === 'dibujar') openDibujar();
      else if (act === 'preguntar') {
        H.dataset.tool = 'preguntar';
        show('kids-preguntar');
      } else if (act === 'miscosas') openMisCosas();
      else if (act === 'camara') {
        capturaDesde = null;
        cam.open();
      }
    });
  }
  const asked = new Map();
  $('kids-temas').replaceChildren(...TEMAS.map(([emo, label, qs]) => idea(emo, label, () => {
    H.dataset.tool = 'preguntar';
    if (!canTalk()) return startListening('preguntar');
    const n = asked.get(label) ?? 0;
    asked.set(label, n + 1);
    ask(qs[n % qs.length], 'preguntar', undefined, { readQ: true });
  })));
  $('kids-pregunta-tu').addEventListener('click', () => startListening('preguntar'));
  $('kids-ideas').replaceChildren(...IDEAS.map(([emo, label, prompt]) => idea(emo, label, () => draw({ label, prompt }))));
  $('kids-dimelo').addEventListener('click', () => {
    // Said aloud: listen, then draw what was said.
    stopAll();
    const ctl = new AbortController();
    turn = ctl;
    $('kids-dimelo').querySelector('span').textContent = T.escucho;
    const l = voice.listen({ signal: ctl.signal, silenceMs: silence(), onPhase: (ph) => turn === ctl && (ph === 'escuchando' ? meter(l, $('kids-dib-voz')) : meterStop()) });
    l.done.then(({ text }) => {
      meterStop();
      $('kids-dimelo').querySelector('span').textContent = T.dimelo;
      if (turn !== ctl) return;
      if (!text) return say(T.noOi);
      draw({ label: text.replace(/[.!?¡¿]+$/g, ''), prompt: text });
    }, (e) => {
      meterStop();
      $('kids-dimelo').querySelector('span').textContent = T.dimelo;
      if (e?.code === 'asr-missing') return prepare();
      if (turn === ctl && e?.name !== 'AbortError') say(T.ups);
    });
  });
  $('kids-guardar').addEventListener('click', async () => {
    if (!shownDrawing) return;
    const fav = $('kids-guardar').getAttribute('aria-pressed') !== 'true';
    $('kids-guardar').setAttribute('aria-pressed', String(fav));
    shownDrawing = await store.update(shownDrawing.id, { fav });
  });
  $('kids-otra-dibujo').addEventListener('click', () => (lastIdea ? draw(lastIdea) : openDibujar()));
  $('kids-dib-hablar').addEventListener('click', () => {
    H.dataset.tool = 'hablar';
    startListening('hablar');
  });
  $('kids-ver-decorar').addEventListener('click', () => {
    if (!verRec?.png) return;
    say(T.decorar);
    capturaDesde = 'miscosas';
    stopAll();
    ed.open(verRec);
  });
  $('kids-ver-fav').addEventListener('click', async () => {
    if (!verRec) return;
    const fav = $('kids-ver-fav').getAttribute('aria-pressed') !== 'true';
    $('kids-ver-fav').setAttribute('aria-pressed', String(fav));
    verRec = await store.update(verRec.id, { fav });
  });
  $('kids-tirar').addEventListener('click', () => {
    $('kids-capa-menu').hidden = true;
    $('kids-capa-confirma').hidden = false;
    $('kids-no').focus({ preventScroll: true });
    say(T.lotiramos);
  });
  $('kids-capa-volver').addEventListener('click', () => ($('kids-capa').hidden = true));
  $('kids-no').addEventListener('click', () => ($('kids-capa').hidden = true));
  $('kids-si').addEventListener('click', async () => {
    if (menuRec) await store.remove(menuRec.id).catch(() => {});
    menuRec = null;
    openMisCosas();
  });
  for (const b of root.querySelectorAll('.kids-volver')) {
    b.addEventListener('click', () => {
      if (current === 'kids-editar') return ed.back();
      if (current === 'kids-ver' || (current === 'kids-captura' && capturaDesde === 'miscosas')) return openMisCosas();
      if (current === 'kids-hablar' && H.dataset.tool === 'preguntar' && !spoken.q) return show('kids-preguntar');
      H.dataset.tool = 'hablar';
      home();
    });
  }

  function idea(emo, label, onTap) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'kids-idea';
    const e = document.createElement('span');
    e.className = 'emo';
    e.setAttribute('aria-hidden', 'true');
    e.textContent = emo;
    const t = document.createElement('span');
    t.textContent = label;
    b.append(e, t);
    b.addEventListener('click', onTap);
    return b;
  }

  // ---------------- without a Central
  // A grown-up's trial: no lock (there are no rules to guard); where it was, on every screen, the way out.
  if (solo?.trial) {
    root.classList.add('prueba');
    for (const b of root.querySelectorAll('.candado')) {
      b.className = 'pildora salir-prueba';
      b.setAttribute('aria-label', 'Salir de la prueba');
      b.innerHTML = `<span class="disco d-volver">${icon('volver')}</span><span class="largo">Salir de la prueba</span>`;
      b.addEventListener('click', () => (stopAll(), solo.exitTrial()));
    }
  }
  // Nobody sends new rules when the hours open again or a new day starts: this device looks every half minute.
  const restWatch = solo ? setInterval(() => current === 'kids-descanso' && !solo.check(null) && home(), 30_000) : 0;

  // ---------------- the camera (camara.js)
  /** Outside the hours the camera rests too: the Central's hours are kept here (the signed rules), or this device's own. */
  function localGate() {
    if (solo) return solo.check(null);
    const sch = state.schedule;
    if (!sch?.windows?.length) return null;
    try {
      const r = scheduleState(sch, Date.now());
      return r.open ? null : { code: 'schedule', ...(r.resume ? { resume: r.resume } : {}) };
    } catch {
      return null;
    }
  }
  /** «Magia» on a photo: this device's picture maker without a Central; with a Central, once it draws from photos. */
  const canMagic = () => tools().dibujar !== false && (solo ? !!solo.canDrawFromImage?.() : online() && !!link()?.status?.hub?.photo);
  /** The photo the Central gets: ≤ 1024 px a side, JPEG, under 2 MiB (Link's limits for image-to-image). */
  async function forCentral(blob) {
    const bmp = await createImageBitmap(blob);
    const k = Math.min(1, 1024 / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * k);
    c.height = Math.round(bmp.height * k);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    bmp.close?.();
    for (const q of [0.85, 0.75, 0.6]) {
      const b = await new Promise((r) => c.toBlob(r, 'image/jpeg', q));
      if (b && b.size <= 2 * 1024 * 1024) return b.arrayBuffer();
    }
    throw Object.assign(new Error('photo'), { code: 'photo' });
  }
  /** What the family's Central makes from a picture now (Link's hub flags): 'cutout', 'video', and 'colorear' (a style
   *  of image-to-image). Never without a Central, and never where the rules keep Dibujar closed. */
  const canCentral = (t) => tools().dibujar !== false && !solo && online() && !!link()?.status?.hub?.[{ cutout: 'cutout', video: 'video', colorear: 'photo' }[t]];
  /** A picture to the Central (JPEG, ≤ 1024 px, under 2 MiB): the background out, its page to colour in, or moving. */
  async function toCentral(task, { image, signal, onProgress, ...extra }) {
    return link().task({ task, tool: 'dibujar', image: await forCentral(image), mime: 'image/jpeg', ...extra }, { signal, onProgress });
  }
  const central = {
    can: canCentral,
    cutout: (o) => toCentral('cutout', o),
    colorear: (o) => toCentral('image-to-image', { ...o, style: 'colorear' }),
    video: ({ move, ...o }) => toCentral('image-to-video', { ...o, move }),
  };
  async function runMagic({ image, style, seed, signal, onProgress }) {
    if (!solo) {
      // The Central draws it from the photo, with its own words for the style (Link kids-prompts KIDS_PHOTO_STYLES).
      return link().task({ task: 'image-to-image', tool: 'dibujar', style: style.id, image: await forCentral(image), mime: 'image/jpeg' }, { signal, onProgress });
    }
    const no = refused('dibujar', null, true);
    if (no) throw no;
    const r = await solo.drawFromImage({ image, prompt: style.prompt, strength: style.strength, seed, signal, onProgress });
    solo.touch();
    return r;
  }
  cam = createCamera({
    root, show, say, store, paper, painting,
    gate: localGate,
    rest: (code, resume) => rest(code, resume),
    magic: { run: runMagic },
    video: central.video,
    decorar: (photo) => { stopAll(); ed.open(photo); },
    onSaved: () => {},
  });
  ed = createEditor({
    root, show, say, store, paper, painting,
    magic: { available: canMagic, styles: MAGIAS, run: (photo, m) => cam.magicFrom(photo, m) },
    central,
    video: (picture, move, from) => cam.videoFrom(picture, move, from),
    done: (made, photo) => cam.showMade(made, photo),
  });

  // ---------------- start
  const startup = async () => {
    paintInicio();
    show('kids-inicio');
    elf.greet();
    const need = await env.asrMissing().catch(() => -1);
    if (need > 0) prepare();
  };
  startup();

  return {
    /** Nothing under way: on Inicio or resting, not listening, speaking, painting or filming (a reload would lose nothing). */
    idle() {
      return (current === 'kids-inicio' || current === 'kids-descanso') && !turn && !picture && !read && !root.hidden;
    },
    /** The frame sent the kids state again (rules changed, or the Central came back). */
    update(next) {
      const hours = JSON.stringify(state?.schedule ?? null);
      state = next;
      // The parent changed the hours or the time a day at the Central: the rest screen was for the old ones, so back
      // to Inicio (what the child asks for next is checked against the new ones). Only on a change of the schedule:
      // the frame sends the state again when the Central comes back, too.
      if (current === 'kids-descanso' && JSON.stringify(next?.schedule ?? null) !== hours) return home();
      if (current === 'kids-inicio') paintInicio();
    },
    /** The Central came or went: what sleeps may wake. */
    refresh() {
      if (current === 'kids-inicio') paintInicio();
    },
    hide() {
      stopAll();
      root.hidden = true;
    },
    showAgain() {
      root.hidden = false;
      home();
    },
    destroy() {
      stopAll();
      cam?.destroy();
      elf.destroy();
      clearInterval(restWatch);
      root.remove();
    },
    /** The element the parents' screens go into (solo.js), over the clearing. */
    root,
  };
}

/** The adult pause after the right code: the chat, a button back, and kids mode again after 3 idle minutes. */
export function adultPause({ onBack }) {
  let b = document.getElementById('kids-back');
  if (!b) {
    b = document.createElement('button');
    b.id = 'kids-back';
    b.className = 'kids-back';
    b.type = 'button';
    b.textContent = 'Volver al modo niños';
    document.body.append(b);
  }
  b.hidden = false;
  let timer = 0;
  const back = (silent) => {
    clearTimeout(timer);
    for (const ev of ['pointerdown', 'keydown', 'scroll', 'wheel']) removeEventListener(ev, poke, true);
    b.hidden = true;
    if (silent !== true) onBack();
  };
  const poke = () => {
    clearTimeout(timer);
    timer = setTimeout(back, IDLE_ADULT_MS);
  };
  for (const ev of ['pointerdown', 'keydown', 'scroll', 'wheel']) addEventListener(ev, poke, true);
  b.onclick = () => back();
  poke();
  return { end: (silent) => back(silent) };
}
