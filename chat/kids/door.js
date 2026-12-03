// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// The door of the Elffuss Kids app (kids.elffuss.com → elffuss.com/?kids=1, its own manifest and icon): what the app
// shows on a device that is not a child's yet. It is for the parent, in the clearing's look, and it goes straight to
// connecting (owner, 2026-11-30: «que directamente salga el enlace para conectar… simplemente que te avise que tiene
// que estar instalada y cómo»):
//
//   not installed   the app has to be installed to connect (the Link frame pairs only an installed app: on an iPad
//                   the Home Screen app keeps its own storage), and how, for this browser. Nothing else to press.
//   installed       «Conectar con tu Central» opens the Link scanner at once.
//   connected       what is left is at the Central: «Dárselo a…» next to this device; «Aceptar» then appears here.
//
// When the Central gives the device to a child, kids mode takes over (chat.js); when it takes it back, the door returns.
//
// Without a Central (owner, 2026-12-01): on a device that can run the models itself (a graphics card the chat can use),
// «Usar solo en este aparato» sets it up here (solo.js). On an iPad only once installed: the Home Screen app keeps its
// own storage, so rules set in a Safari tab would not be there.

const img = (name) => new URL(`img/${name}.webp`, import.meta.url).href;

const ios = () => /iP(hone|ad|od)/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
const android = () => /Android/.test(navigator.userAgent);
const macSafari = () => !ios() && /Macintosh/.test(navigator.userAgent) && /Version\/\d+.*Safari/.test(navigator.userAgent) && !/Chrome|Chromium|Edg|Firefox/.test(navigator.userAgent);

/** How to install it, in this browser. */
export function installHow() {
  if (ios()) return 'En Safari, toca Compartir y luego «Añadir a pantalla de inicio». Después, ábrela desde el icono de Elffuss.';
  if (android()) return 'Abre el menú ⋮ y elige «Instalar app». Después, ábrela desde el icono de Elffuss.';
  if (macSafari()) return 'En el menú Archivo, elige «Añadir al Dock». Después, ábrela desde el Dock.';
  return 'En Chrome o Edge, pulsa el icono de instalar de la barra de direcciones. Después, ábrela desde su icono.';
}

/** Whether «Usar solo en este aparato» is offered: models that run here, and (iPad, iPhone) the installed app. */
export function soloOffered({ installed, deviceCan }) {
  return !!deviceCan && (!ios() || !!installed);
}

/**
 * @param {{ installed: () => boolean, central: () => ({ name?: string } | null), paired: () => boolean, connect: () => void,
 *           soloCan?: () => boolean, solo?: () => void }} env
 *   central()  the Central this device is connected to now (Link status), or null; paired(): it was paired before
 *   connect()  opens the Link sheet: the scanner, or the panel once paired
 *   soloCan()  this device can run Elffuss by itself (soloOffered); solo() opens its setup
 */
export function mountDoor(env) {
  const root = document.createElement('div');
  root.id = 'kids';
  root.className = 'puerta';
  root.setAttribute('lang', 'es');
  root.innerHTML = `
<section class="kids-screen" id="kids-puerta" aria-labelledby="kids-puerta-t">
  <div class="fondo borroso"></div><div class="luz"></div>
  <div class="preparar puerta-caja">
    <img src="${img('fus-habla')}" alt="">
    <h1 id="kids-puerta-t" tabindex="-1">Elffuss Kids</h1>
    <p class="sub">Hablar con Elffuss, dibujar y guardar sus cosas, con las normas que pones tú.</p>
    <div class="padres">
      <p id="kids-puerta-txt"></p>
      <p class="nota" id="kids-puerta-nota" hidden></p>
    </div>
    <div class="fila">
      <button class="pildora amarillo" id="kids-puerta-conectar" type="button" hidden><span>Conectar con tu Central</span></button>
      <button class="pildora" id="kids-puerta-central" type="button" hidden><span>Tu Central</span></button>
    </div>
    <div class="padres puerta-solo" id="kids-puerta-solo-caja" hidden>
      <p>¿Sin Central? Este aparato puede con Elffuss: oye, habla y dibuja aquí mismo.</p>
      <button class="pildora" id="kids-puerta-solo" type="button"><span>Usar solo en este aparato</span></button>
    </div>
  </div>
</section>`;
  document.body.append(root);
  const $ = (id) => root.querySelector(`#${id}`);
  $('kids-puerta-conectar').addEventListener('click', () => env.connect());
  $('kids-puerta-central').addEventListener('click', () => env.connect());
  $('kids-puerta-solo').addEventListener('click', () => env.solo?.());

  function paint() {
    const txt = $('kids-puerta-txt'), nota = $('kids-puerta-nota');
    const hub = env.central();
    let step;
    if (hub || env.paired()) step = 'conectada';
    else if (!env.installed()) step = 'instalar';
    else step = 'conectar';
    root.dataset.paso = step;
    $('kids-puerta-conectar').hidden = step !== 'conectar';
    $('kids-puerta-central').hidden = step !== 'conectada';
    $('kids-puerta-solo-caja').hidden = step === 'conectada' || !env.soloCan?.();
    nota.hidden = step !== 'instalar';
    if (step === 'instalar') {
      txt.textContent = 'Para conectarla con tu Central, tiene que estar instalada como app.';
      nota.textContent = installHow();
    } else if (step === 'conectar') {
      txt.textContent = 'Conéctala con tu Central: abre central.elffuss.com en tu ordenador y escanea el código que sale allí.';
    } else {
      txt.textContent = `${hub?.name ? `Conectada con «${hub.name}».` : 'Conectada con tu Central.'} Ahora, en la Central, en «Dispositivos», pulsa «Dárselo a…» junto a este aparato. Aquí saldrá «Aceptar».`;
    }
  }
  paint();
  $('kids-puerta-t').focus({ preventScroll: true });

  return {
    refresh: paint,
    destroy() {
      root.remove();
    },
  };
}
