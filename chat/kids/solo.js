// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// The screens of Elffuss Kids on this device alone (solo-rules.js), in the clearing's look. They are for the parent,
// never for the child: chat.js shows them from the door («Usar solo en este aparato») and, once the child is in, from
// the lock (the 6-digit code, then a short menu).
//
//   setupScreen()    who it is for (name, age, animal), the hours and the time a day, the code twice; or, for a grown-up
//                    who only wants to see it, «Probarlo sin crear nada». Editing later: the same form, the code optional.
//   prepareScreen()  what this device keeps once to hear, talk and draw, with one «Preparar».
//   codePad()        the parents' keypad over kids mode: six digits, a minute's wait after five wrong ones.
//   parentsMenu()    change the rules, connect to a Central, leave kids mode, or back to Elffuss. «Mis cosas» stays in
//                    all of them.
//
// Each returns { el, destroy() }; the caller puts `el` in place.

import { ANIMALS, BANDS, CODE_DIGITS, DAILY_MINUTES, MINUTES, NO_LIMIT, codeOk, defaults, problem } from './solo-rules.js';

const img = (name) => new URL(`img/${name}.webp`, import.meta.url).href;
const BAND_TEXT = { '3-5': '3 a 5 años', '6-8': '6 a 8 años', '9-12': '9 a 12 años' };
const ANIMAL_TEXT = { zorro: 'Zorro', gato: 'Gato', rana: 'Rana', oso: 'Oso', conejo: 'Conejo', buho: 'Búho' };
const PROBLEM = {
  name: 'Escribe su nombre.',
  band: 'Elige su edad.',
  avatar: 'Elige su animal.',
  hours: 'Pon las dos horas.',
  order: '«Hasta» tiene que ser más tarde que «Desde», el mismo día.',
  minutes: 'Elige el tiempo al día.',
  code: `El código son ${CODE_DIGITS} cifras.`,
  same: 'Los dos códigos no coinciden.',
  keep: 'Este navegador no deja guardar las normas. Prueba en otro, o instala la app.',
};

export function minutesText(m) {
  if (m >= NO_LIMIT) return 'Sin límite';
  const h = Math.floor(m / 60), r = m % 60;
  return h ? `${h} h${r ? ` ${r} min` : ''}` : `${r} min`;
}

/** «3,9 GB» / «290 MB», in Spanish. */
export function sizeText(bytes) {
  if (bytes >= 1e9) return `${(bytes / 1e9).toLocaleString('es-ES', { maximumFractionDigits: 1 })} GB`;
  return `${Math.max(1, Math.round(bytes / 1e6))} MB`;
}

function section(id, cls = '') {
  const s = document.createElement('section');
  s.className = `kids-screen kids-solo ${cls}`.trim();
  s.id = id;
  s.setAttribute('lang', 'es');
  return s;
}
const radio = (name, value, checked, label, extra = '') =>
  `<label class="solo-opcion${extra ? ` ${extra}` : ''}"><input type="radio" name="${name}" value="${value}"${checked ? ' checked' : ''}><span>${label}</span></label>`;

/**
 * Who it is for, the hours, the code. `rules` (edit) fills it in and makes the code optional.
 * onSave({ rules, code }) → resolves false (with a reason shown) or true; onTrial(); onBack().
 */
export function setupScreen({ rules = null, onSave, onTrial = null, onBack }) {
  const edit = !!rules;
  const r = rules || defaults('6-8');
  const w = r.schedule.windows[0];
  const s = section('kids-solo');
  const minutes = [...new Set([...MINUTES, r.schedule.daily_minutes])].sort((a, b) => a - b);
  s.innerHTML = `
  <div class="fondo borroso"></div><div class="luz"></div>
  <div class="solo-hoja">
    <form class="preparar solo-caja" id="kids-solo-form" novalidate>
      <img class="solo-fus" src="${img('fus-habla')}" alt="">
      <h1 id="kids-solo-t" tabindex="-1"></h1>
      <p class="sub" id="kids-solo-sub"></p>
      ${onTrial && !edit ? `<div class="padres solo-prueba"><p>¿Solo quieres verlo? Entra sin crear nada: no se guarda nada.</p>
        <button class="pildora" type="button" id="kids-solo-probar"><span>Probarlo sin crear nada</span></button></div>` : ''}
      <div class="solo-grupo" role="group" aria-labelledby="kids-solo-g1">
        <h2 id="kids-solo-g1">¿Para quién es?</h2>
        <label class="k-label" for="kids-solo-nombre">Su nombre</label>
        <input id="kids-solo-nombre" type="text" maxlength="40" autocomplete="off" autocapitalize="words" spellcheck="false">
        <p class="k-label" id="kids-solo-edad-t">Su edad</p>
        <div class="solo-opciones" role="radiogroup" aria-labelledby="kids-solo-edad-t">${BANDS.map((b) => radio('k-solo-edad', b, b === r.child.age_band, BAND_TEXT[b])).join('')}</div>
        <p class="k-label" id="kids-solo-animal-t">Su animal</p>
        <div class="solo-animales" role="radiogroup" aria-labelledby="kids-solo-animal-t">${ANIMALS.map((a) => `<label class="solo-animal"><input type="radio" name="k-solo-animal" value="${a}"${a === r.child.avatar ? ' checked' : ''}><img src="${img(`av-${a}`)}" alt=""><span>${ANIMAL_TEXT[a]}</span></label>`).join('')}</div>
      </div>
      <div class="solo-grupo" role="group" aria-labelledby="kids-solo-g2">
        <h2 id="kids-solo-g2">Horario</h2>
        <p class="nota">Fuera de estas horas, o cuando se acabe su tiempo del día, Elffuss le dice que toca descansar.</p>
        <div class="solo-horas">
          <label for="kids-solo-desde">Desde</label><input id="kids-solo-desde" type="time" step="300" value="${w.from}">
          <label for="kids-solo-hasta">Hasta</label><input id="kids-solo-hasta" type="time" step="300" value="${w.to}">
        </div>
        <p class="k-label" id="kids-solo-min-t">Tiempo al día</p>
        <div class="solo-opciones" role="radiogroup" aria-labelledby="kids-solo-min-t">${minutes.map((m) => radio('k-solo-min', m, m === r.schedule.daily_minutes, minutesText(m))).join('')}</div>
      </div>
      <div class="solo-grupo" role="group" aria-labelledby="kids-solo-g3">
        <h2 id="kids-solo-g3">Código para mayores</h2>
        <p class="nota" id="kids-solo-codigo-nota"></p>
        <div class="solo-codigos">
          <label for="kids-solo-codigo">Código (${CODE_DIGITS} cifras)</label>
          <input id="kids-solo-codigo" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="${CODE_DIGITS}" autocomplete="new-password">
          <label for="kids-solo-codigo2">Repítelo</label>
          <input id="kids-solo-codigo2" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="${CODE_DIGITS}" autocomplete="new-password">
        </div>
      </div>
      <p class="solo-error" id="kids-solo-err" role="alert" hidden></p>
      <div class="fila">
        <button class="pildora amarillo" type="submit" id="kids-solo-empezar"><span></span></button>
        <button class="pildora" type="button" id="kids-solo-volver"><span>Volver</span></button>
      </div>
    </form>
  </div>`;
  const $ = (id) => s.querySelector(`#${id}`);
  $('kids-solo-t').textContent = edit ? `Las normas de ${r.child.name}` : 'Solo en este aparato';
  $('kids-solo-sub').textContent = edit
    ? 'Los cambios valen desde ya. Lo que ha hecho se queda en Mis cosas.'
    : 'Elffuss oye, habla y dibuja aquí mismo, sin Central. Las normas las pones tú y se guardan en este aparato, protegidas con tu código.';
  $('kids-solo-codigo-nota').textContent = edit
    ? 'Déjalo vacío para no cambiarlo.'
    : 'Con él se cambian estas normas o se sale del modo niños. Si un día conectas este aparato a una Central, lo que haya hecho se queda.';
  $('kids-solo-empezar').querySelector('span').textContent = edit ? 'Guardar' : 'Empezar';
  $('kids-solo-nombre').value = r.child.name;

  // The time a day follows the age until the parent picks one.
  let minutesPicked = edit;
  s.querySelectorAll('input[name="k-solo-min"]').forEach((i) => i.addEventListener('change', () => (minutesPicked = true)));
  s.querySelectorAll('input[name="k-solo-edad"]').forEach((i) => i.addEventListener('change', () => {
    if (minutesPicked) return;
    const m = DAILY_MINUTES[i.value];
    const box = s.querySelector(`input[name="k-solo-min"][value="${m}"]`);
    if (box) box.checked = true;
  }));

  const err = $('kids-solo-err');
  const say = (key) => {
    err.textContent = PROBLEM[key] || key;
    err.hidden = false;
    err.scrollIntoView({ block: 'nearest' });
  };
  s.querySelector('form').addEventListener('input', () => (err.hidden = true));
  $('kids-solo-volver').addEventListener('click', () => onBack());
  $('kids-solo-probar')?.addEventListener('click', () => onTrial());
  s.querySelector('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const pick = (name) => s.querySelector(`input[name="${name}"]:checked`)?.value;
    const days = [...new Set(r.schedule.windows.flatMap((x) => x.days))].sort();
    const next = {
      child: { name: $('kids-solo-nombre').value.trim(), age_band: pick('k-solo-edad'), avatar: pick('k-solo-animal') },
      schedule: { tz: r.schedule.tz, windows: [{ days: days.length ? days : [1, 2, 3, 4, 5, 6, 7], from: $('kids-solo-desde').value, to: $('kids-solo-hasta').value }], daily_minutes: Number(pick('k-solo-min')) },
      tools: { ...r.tools },
    };
    const p = problem(next);
    if (p) return say(p);
    const c1 = $('kids-solo-codigo').value, c2 = $('kids-solo-codigo2').value;
    if (!edit || c1 || c2) {
      if (!codeOk(c1)) return say('code');
      if (c1 !== c2) return say('same');
    }
    const b = $('kids-solo-empezar');
    b.disabled = true;
    try {
      const ok = await onSave({ rules: next, code: c1 || null });
      if (ok === false) say('keep');
    } finally {
      b.disabled = false;
    }
  });
  return { el: s, focus: () => $('kids-solo-t').focus({ preventScroll: true }), destroy: () => s.remove() };
}

/**
 * What this device keeps once, with one «Preparar». `need`: { bytes, draw: boolean (it can draw here) }.
 * onPrepare(progress) runs the downloads; progress({ step: 1..n, of: n, what, pct }) paints; it resolves true/false.
 */
export function prepareScreen({ need, onPrepare, onBack }) {
  const s = section('kids-solo-preparar');
  s.innerHTML = `
  <div class="fondo borroso"></div><div class="luz"></div>
  <div class="preparar">
    <img src="${img('fus-habla')}" alt="">
    <h2 id="kids-solo-prep-t" tabindex="-1">Antes de empezar</h2>
    <div class="padres">
      <p id="kids-solo-prep-txt"></p>
      <p id="kids-solo-prep-dibujo" hidden>En este aparato Elffuss no puede dibujar. Hablar y preguntar, sí.</p>
      <progress id="kids-solo-prep-barra" max="100" hidden></progress>
      <p class="nota" id="kids-solo-prep-nota">Mejor con wifi.</p>
    </div>
    <div class="fila">
      <button class="pildora amarillo" id="kids-solo-prep-si" type="button"><span>Preparar</span></button>
      <button class="pildora" id="kids-solo-prep-no" type="button"><span>Volver</span></button>
    </div>
  </div>`;
  const $ = (id) => s.querySelector(`#${id}`);
  $('kids-solo-prep-txt').textContent = `Elffuss guarda en este aparato lo que necesita para oír, hablar${need.draw ? ', dibujar y hacer magia con las fotos' : ''}: ${sizeText(need.bytes)}, una sola vez. Lo que se dice y se dibuja no sale del aparato.`;
  $('kids-solo-prep-dibujo').hidden = need.draw;
  $('kids-solo-prep-no').addEventListener('click', () => onBack());
  $('kids-solo-prep-si').addEventListener('click', async () => {
    const yes = $('kids-solo-prep-si'), no = $('kids-solo-prep-no'), bar = $('kids-solo-prep-barra'), nota = $('kids-solo-prep-nota');
    yes.disabled = true;
    no.disabled = true;
    yes.querySelector('span').textContent = 'Preparando…';
    bar.hidden = false;
    bar.removeAttribute('value');
    let ok = false;
    try {
      ok = await onPrepare(({ step, of, what, pct }) => {
        nota.textContent = `${what} (${step} de ${of})…`;
        if (Number.isFinite(pct)) bar.value = pct;
        else bar.removeAttribute('value');
      });
    } catch {
      ok = false;
    }
    if (ok) return;
    yes.disabled = false;
    no.disabled = false;
    yes.querySelector('span').textContent = 'Preparar';
    bar.hidden = true;
    nota.textContent = 'No se ha podido guardar todo. Comprueba la conexión y vuelve a pulsar «Preparar».';
  });
  return { el: s, focus: () => $('kids-solo-prep-t').focus({ preventScroll: true }), destroy: () => s.remove() };
}

/**
 * The parents' keypad. check(code) → 'ok' | { wait: ms } | 'wrong'. onOk(), onBack().
 */
export function codePad({ check, onOk, onBack }) {
  const s = document.createElement('div');
  s.className = 'capa solo-capa';
  s.id = 'kids-solo-teclado';
  s.setAttribute('role', 'dialog');
  s.setAttribute('aria-modal', 'true');
  s.setAttribute('aria-labelledby', 'kids-solo-teclado-t');
  s.innerHTML = `
  <div class="capa-caja solo-teclado">
    <p id="kids-solo-teclado-t" tabindex="-1">Código de mayores</p>
    <div class="solo-puntos" aria-hidden="true">${'<i></i>'.repeat(CODE_DIGITS)}</div>
    <p class="solo-aviso" id="kids-solo-teclado-aviso" role="status"></p>
    <div class="solo-teclas">
      ${[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `<button type="button" data-n="${n}">${n}</button>`).join('')}
      <span></span><button type="button" data-n="0">0</button><button type="button" data-borrar aria-label="Borrar">⌫</button>
    </div>
    <button class="pildora" type="button" id="kids-solo-teclado-volver"><span class="disco d-volver"><svg class="i"><use href="#k-volver"/></svg></span><span>Volver</span></button>
  </div>`;
  const dots = [...s.querySelectorAll('.solo-puntos i')];
  const aviso = s.querySelector('#kids-solo-teclado-aviso');
  let code = '';
  let busy = false;
  const paint = () => dots.forEach((d, i) => d.classList.toggle('lleno', i < code.length));
  async function type(n) {
    if (busy) return;
    if (n === 'borrar') code = code.slice(0, -1);
    else if (code.length < CODE_DIGITS) code += n;
    aviso.textContent = '';
    paint();
    if (code.length < CODE_DIGITS) return;
    busy = true;
    const r = await check(code).catch(() => 'wrong');
    busy = false;
    if (r === 'ok') return onOk();
    code = '';
    paint();
    s.querySelector('.solo-puntos').classList.remove('mal');
    void s.offsetWidth;
    s.querySelector('.solo-puntos').classList.add('mal');
    aviso.textContent = r?.wait ? `Espera ${Math.ceil(r.wait / 1000)} segundos y vuelve a probar.` : 'No es ese código.';
  }
  s.querySelectorAll('.solo-teclas button').forEach((b) => b.addEventListener('click', () => type(b.hasAttribute('data-borrar') ? 'borrar' : b.dataset.n)));
  s.querySelector('#kids-solo-teclado-volver').addEventListener('click', () => onBack());
  const keys = (e) => {
    if (/^[0-9]$/.test(e.key)) type(e.key);
    else if (e.key === 'Backspace') type('borrar');
    else if (e.key === 'Escape') onBack();
    else return;
    e.preventDefault();
  };
  addEventListener('keydown', keys);
  return { el: s, focus: () => s.querySelector('#kids-solo-teclado-t').focus({ preventScroll: true }), destroy: () => (removeEventListener('keydown', keys), s.remove()) };
}

/** After the right code: what a grown-up can do here. */
export function parentsMenu({ name, onRules, onConnect, onLeave, onBack }) {
  const s = document.createElement('div');
  s.className = 'capa solo-capa';
  s.id = 'kids-solo-menu';
  s.setAttribute('role', 'dialog');
  s.setAttribute('aria-modal', 'true');
  s.setAttribute('aria-labelledby', 'kids-solo-menu-t');
  s.innerHTML = `
  <div class="capa-caja solo-menu">
    <p id="kids-solo-menu-t" tabindex="-1">Para mayores</p>
    <button class="pildora" type="button" id="kids-solo-normas"><span>Cambiar las normas</span></button>
    <button class="pildora" type="button" id="kids-solo-central"><span>Conectar con tu Central</span></button>
    <button class="pildora" type="button" id="kids-solo-salir"><span>Salir del modo niños</span></button>
    <button class="pildora amarillo" type="button" id="kids-solo-seguir"><span></span></button>
    <p class="nota">Lo que ha hecho se queda en Mis cosas, también si conectas este aparato a una Central.</p>
  </div>`;
  s.querySelector('#kids-solo-seguir span').textContent = name ? `Volver con ${name}` : 'Volver con Elffuss';
  s.querySelector('#kids-solo-normas').addEventListener('click', () => onRules());
  s.querySelector('#kids-solo-central').addEventListener('click', () => onConnect());
  s.querySelector('#kids-solo-salir').addEventListener('click', () => onLeave());
  s.querySelector('#kids-solo-seguir').addEventListener('click', () => onBack());
  return { el: s, focus: () => s.querySelector('#kids-solo-menu-t').focus({ preventScroll: true }), destroy: () => s.remove() };
}
