// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// «Decorar» in Elffuss Kids (owner, 2026-12-05: «tiene que poder editar fácil la foto, borrar el fondo y esas otras
// tools que damos, así como ponerles filtros o transformar en algo para colorear»). From a photo just taken, or opened
// from Mis cosas: the photo big and one row of tools, each a picture and a word said aloud when tapped:
//
//   Filtros     the photo in another light, at once (efectos.js), each shown on the photo itself
//   Pegatinas   a sticker in the middle, moved with a finger, bigger or smaller with two
//   Marcos      a frame round it
//   Colorear    the photo as a page to colour in: a tap fills a space with a colour, or paint with a finger
//   Magia       the camera's Magia (camara.js), only when this device or the Central can draw from a photo
//
// Nothing made here is lost: «¡Listo!» keeps it in Mis cosas and shows it big, and going back keeps what was changed
// too. All of it runs on this device without a model, and the photo does not leave it (Magia is the camera's).

import { FILTROS, filtro, paraColorear, rellenar } from './efectos.js';

export const PEGATINAS = Object.freeze(['⭐', '❤️', '🌈', '🦄', '🐶', '🐱', '🦕', '👑', '🎈', '🌸', '😎', '🍦']);
export const MARCOS = Object.freeze([
  { id: 'ninguno', label: 'Sin marco' },
  { id: 'arcoiris', label: 'Arcoíris' },
  { id: 'estrellas', label: 'Estrellas', emo: '⭐' },
  { id: 'flores', label: 'Flores', emo: '🌸' },
  { id: 'corazones', label: 'Corazones', emo: '❤️' },
  { id: 'papel', label: 'De papel' },
]);
export const COLORES = Object.freeze([
  { hex: '#e0453f', label: 'Rojo' }, { hex: '#f28c28', label: 'Naranja' }, { hex: '#ffd43d', label: 'Amarillo' },
  { hex: '#5cb043', label: 'Verde' }, { hex: '#3f9ad8', label: 'Azul' }, { hex: '#8a5cc8', label: 'Morado' },
  { hex: '#f27ab3', label: 'Rosa' }, { hex: '#9a6233', label: 'Marrón' }, { hex: '#2b2b2b', label: 'Negro' },
  { hex: '#ffffff', label: 'Blanco' },
]);
const HERRAMIENTAS = Object.freeze([
  { id: 'filtros', emo: '🎨', label: 'Filtros' },
  { id: 'pegatinas', emo: '⭐', label: 'Pegatinas' },
  { id: 'marcos', emo: '🖼️', label: 'Marcos' },
  { id: 'colorear', emo: '🖍️', label: 'Colorear' },
  { id: 'magia', emo: '✨', label: 'Magia' },
]);
const PINTAR = Object.freeze([
  { id: 'rellenar', emo: '🪣', label: 'Rellenar' },
  { id: 'pincel', emo: '🖌️', label: 'Pincel' },
]);
const T = {
  decorar: 'Decorar', deshacer: 'Deshacer', listo: '¡Listo!', guardada: '¡Guardada!', preparo: 'Preparo la página',
  colorear: 'Para colorear', decorada: 'Decorada', ups: '¡Ups! Inténtalo otra vez', foto: 'Tu foto',
};
const WORK = 1200; // px: the longer side a photo is decorated at
const PAGE = 1024; // px: the longer side of a page to colour in
const EMOJI = '"Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif';
const ARCOIRIS = ['#e0453f', '#f28c28', '#ffd43d', '#5cb043', '#3f9ad8', '#8a5cc8'];

/** The screen's markup (in kids.js's template). */
export function editarTemplate({ icon, volver, candado, escena }) {
  return `
<section class="kids-screen" id="kids-editar" data-modo="decorar" aria-labelledby="kids-t-editar" hidden>
  ${escena(true)}
  <header class="barra">${volver()}<h1 class="titulo" id="kids-t-editar" tabindex="-1">${icon('pincel')}<span>${T.decorar}</span></h1>${candado()}</header>
  <div class="mesa" id="kids-edit-mesa"><div class="hoja" id="kids-edit-hoja"><canvas id="kids-edit-lienzo" role="img" aria-label="${T.foto}"></canvas></div></div>
  <div class="opciones" id="kids-edit-opciones" role="group" hidden></div>
  <nav class="herramientas" id="kids-edit-herramientas" aria-label="${T.decorar}"></nav>
  <nav class="acciones">
    <button class="pildora" id="kids-edit-deshacer" type="button" hidden><span class="disco d-otra">${icon('otra')}</span><span>${T.deshacer}</span></button>
    <button class="pildora amarillo" id="kids-edit-listo" type="button">${icon('corazon')}<span>${T.listo}</span></button>
  </nav>
</section>`;
}

const canvas = (w, h) => Object.assign(document.createElement('canvas'), { width: w, height: h });
const nextFrame = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

/** A frame (MARCOS) drawn over a picture of w × h. */
export function drawFrame(g, id, w, h) {
  const m = Math.min(w, h);
  if (id === 'arcoiris') {
    const band = m * 0.02;
    ARCOIRIS.forEach((c, i) => {
      g.strokeStyle = c;
      g.lineWidth = band;
      const o = band * (i + 0.5);
      g.strokeRect(o, o, w - 2 * o, h - 2 * o);
    });
  } else if (id === 'papel') {
    const side = m * 0.05, foot = m * 0.17;
    g.fillStyle = '#fffdf7';
    g.fillRect(0, 0, w, side); g.fillRect(0, 0, side, h); g.fillRect(w - side, 0, side, h); g.fillRect(0, h - foot, w, foot);
    g.strokeStyle = 'rgb(28 54 18 / .18)';
    g.lineWidth = Math.max(1, m * 0.003);
    g.strokeRect(side, side, w - 2 * side, h - side - foot);
  } else {
    const f = MARCOS.find((x) => x.id === id);
    if (!f?.emo) return;
    const b = m * 0.11;
    g.fillStyle = 'rgb(255 253 247 / .72)';
    g.fillRect(0, 0, w, b); g.fillRect(0, h - b, w, b); g.fillRect(0, b, b, h - 2 * b); g.fillRect(w - b, b, b, h - 2 * b);
    g.font = `${Math.round(b * 0.74)}px ${EMOJI}`;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    const row = (len) => { const n = Math.max(2, Math.round(len / (b * 1.15))); return Array.from({ length: n }, (_, i) => b / 2 + ((len - b) * i) / (n - 1)); };
    for (const x of row(w)) { g.fillText(f.emo, x, b / 2); g.fillText(f.emo, x, h - b / 2); }
    for (const y of row(h).slice(1, -1)) { g.fillText(f.emo, b / 2, y); g.fillText(f.emo, w - b / 2, y); }
  }
}

/**
 * @param ctx { root, show(id), say(text), store, paper() → element,
 *              magic: { available() → boolean, styles: [{id, emo, label}], run(photo, style) },
 *              done(made, photo): show what was made (or the photo) big, back on the camera's screen }
 */
export function createEditor(ctx) {
  const { root, show, say, store } = ctx;
  const $ = (id) => root.querySelector(`#${id}`);
  const S = $('kids-editar'), cv = $('kids-edit-lienzo'), g = cv.getContext('2d');
  const opciones = $('kids-edit-opciones'), herramientas = $('kids-edit-herramientas');

  let photo = null, W = 0, H = 0, original = null;
  let filter = 'original', frame = 'ninguno', stickers = [];
  const filtered = new Map(); // filter id → canvas
  let tool = '', modo = 'decorar', dirty = false, busy = false, gen = 0;
  let undo = [];
  // colouring
  let page = null, pageFor = null, colorLayer = null, linesLayer = null;
  let colour = COLORES[4].hex, pinta = 'rellenar';

  // ---------- drawing
  function filteredCanvas(id) {
    let c = filtered.get(id);
    if (c) return c;
    const src = original.getContext('2d').getImageData(0, 0, W, H);
    const out = filtro(id, { width: W, height: H, data: src.data });
    c = canvas(W, H);
    c.getContext('2d').putImageData(new ImageData(out.data, W, H), 0, 0);
    filtered.set(id, c);
    return c;
  }
  function drawSticker(gg, s, w, h) {
    gg.font = `${Math.round(s.s * Math.min(w, h))}px ${EMOJI}`;
    gg.textAlign = 'center';
    gg.textBaseline = 'middle';
    gg.fillText(s.emo, s.x * w, s.y * h);
  }
  let raf = 0;
  function render() {
    cancelAnimationFrame(raf);
    raf = 0;
    if (!original) return;
    if (modo === 'colorear') {
      g.clearRect(0, 0, cv.width, cv.height);
      g.drawImage(colorLayer, 0, 0);
      g.drawImage(linesLayer, 0, 0);
    } else {
      g.drawImage(filteredCanvas(filter), 0, 0);
      for (const s of stickers) drawSticker(g, s, W, H);
      drawFrame(g, frame, W, H);
    }
  }
  const soon = () => { if (!raf) raf = requestAnimationFrame(render); };

  /** The canvas as big as the table lets it, its own shape kept. */
  function fit() {
    const mesa = $('kids-edit-mesa'), hoja = $('kids-edit-hoja');
    if (!cv.width || !mesa.clientWidth) return;
    const pad = parseFloat(getComputedStyle(hoja).paddingLeft) || 0;
    const k = Math.min((mesa.clientWidth - 2 * pad) / cv.width, (mesa.clientHeight - 2 * pad) / cv.height);
    cv.style.width = `${Math.max(40, Math.floor(cv.width * k))}px`;
    cv.style.height = `${Math.max(40, Math.floor(cv.height * k))}px`;
  }
  new ResizeObserver(fit).observe($('kids-edit-mesa'));

  function waiting(on) {
    busy = on;
    const mesa = $('kids-edit-mesa');
    mesa.querySelector('.espera')?.remove();
    if (on) {
      const w = document.createElement('div');
      w.className = 'espera';
      const p = ctx.paper();
      p.dataset.paso = '1';
      w.append(p);
      mesa.append(w);
    }
    S.toggleAttribute('aria-busy', on);
  }

  // ---------- what can be undone
  function snapshot() {
    if (modo === 'colorear') undo.push(colorLayer.getContext('2d').getImageData(0, 0, colorLayer.width, colorLayer.height));
    else undo.push({ filter, frame, stickers: stickers.map((s) => ({ ...s })) });
    if (undo.length > (modo === 'colorear' ? 12 : 30)) undo.shift();
    dirty = true;
    paintActions();
  }
  function back1() {
    const u = undo.pop();
    if (!u) return;
    if (modo === 'colorear') colorLayer.getContext('2d').putImageData(u, 0, 0);
    else {
      filter = u.filter;
      frame = u.frame;
      stickers = u.stickers;
    }
    render();
    paintTools();
    paintActions();
  }
  function paintActions() { $('kids-edit-deshacer').hidden = !undo.length; }

  // ---------- the tools and their choices
  function button(cls, emo, label, onTap, extra = null) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = cls;
    if (extra) b.append(extra);
    else if (emo) { const e = document.createElement('span'); e.className = 'emo'; e.setAttribute('aria-hidden', 'true'); e.textContent = emo; b.append(e); }
    const t = document.createElement('span');
    t.textContent = label;
    b.append(t);
    b.addEventListener('click', onTap);
    return b;
  }
  /** A strip wider than the screen fades at the side where there is more, so a child sees it goes on. */
  function edges() {
    for (const el of [opciones, herramientas]) {
      const more = el.scrollWidth > el.clientWidth + 2;
      el.dataset.mas = !more ? '' : el.scrollLeft < 4 ? 'derecha' : el.scrollLeft + el.clientWidth > el.scrollWidth - 4 ? 'izquierda' : 'ambos';
    }
  }
  for (const el of [opciones, herramientas]) el.addEventListener('scroll', edges, { passive: true });
  new ResizeObserver(() => edges()).observe(S);

  function paintTools() {
    if (modo === 'colorear') {
      herramientas.replaceChildren(...PINTAR.map((p) => {
        const b = button('herramienta', p.emo, p.label, () => { pinta = p.id; say(p.label); paintTools(); });
        b.dataset.pintar = p.id;
        b.setAttribute('aria-pressed', String(pinta === p.id));
        return b;
      }));
      opciones.hidden = false;
      opciones.replaceChildren(...COLORES.map((c) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'color';
        b.style.setProperty('--c', c.hex);
        b.dataset.color = c.hex;
        b.setAttribute('aria-label', c.label);
        b.setAttribute('aria-pressed', String(colour === c.hex));
        b.addEventListener('click', () => { colour = c.hex; say(c.label); for (const x of opciones.children) x.setAttribute('aria-pressed', String(x === b)); });
        return b;
      }));
      requestAnimationFrame(() => {
        const on = opciones.querySelector('[aria-pressed="true"]');
        if (on) opciones.scrollLeft = Math.max(0, on.offsetLeft - (opciones.clientWidth - on.offsetWidth) / 2);
        edges();
      });
      return;
    }
    herramientas.replaceChildren(...HERRAMIENTAS.filter((h) => h.id !== 'magia' || ctx.magic.available()).map((h) => {
      const b = button('herramienta', h.emo, h.label, () => pick(h));
      b.dataset.herramienta = h.id;
      b.setAttribute('aria-pressed', String(tool === h.id));
      return b;
    }));
    paintOptions();
  }
  function pick(h) {
    say(h.id === 'colorear' ? T.colorear : h.label);
    if (h.id === 'colorear') return toColorear();
    tool = tool === h.id ? '' : h.id;
    paintTools();
  }
  function paintOptions() {
    opciones.hidden = !tool;
    if (!tool) { opciones.replaceChildren(); return requestAnimationFrame(edges); }
    let list = [];
    if (tool === 'filtros') {
      list = FILTROS.map((f) => {
        const b = button('opcion', null, f.label, () => { if (filter === f.id) return; snapshot(); filter = f.id; say(f.label); render(); paintOptions(); }, miniFilter(f.id));
        b.dataset.filtro = f.id;
        b.setAttribute('aria-pressed', String(filter === f.id));
        return b;
      });
    } else if (tool === 'pegatinas') {
      list = PEGATINAS.map((emo, i) => {
        const b = button('opcion pegatina', emo, '', () => addSticker(emo));
        b.dataset.pegatina = String(i);
        b.setAttribute('aria-label', `Pegatina ${i + 1}`);
        b.lastChild.remove();
        return b;
      });
    } else if (tool === 'marcos') {
      list = MARCOS.map((m) => {
        const b = button('opcion', null, m.label, () => { if (frame === m.id) return; snapshot(); frame = m.id; say(m.label); render(); paintOptions(); }, mini((gg, w, h) => { gg.drawImage(filteredCanvas(filter), 0, 0, w, h); drawFrame(gg, m.id, w, h); }));
        b.dataset.marco = m.id;
        b.setAttribute('aria-pressed', String(frame === m.id));
        return b;
      });
    } else if (tool === 'magia') {
      list = ctx.magic.styles.map((m) => {
        const b = button('opcion', m.emo, m.label, () => magic(m));
        b.dataset.magia = m.id;
        return b;
      });
    }
    opciones.replaceChildren(...list);
    opciones.dataset.tool = tool;
    opciones.scrollLeft = 0;
    requestAnimationFrame(edges);
  }
  /** A filter's small picture, from a small copy of the photo (seven filters at full size would keep a tablet busy). */
  let small = null;
  function miniFilter(id) {
    if (!small) {
      const c = mini((gg, w, h) => gg.drawImage(original, 0, 0, w, h));
      small = c.getContext('2d').getImageData(0, 0, c.width, c.height);
    }
    const out = filtro(id, { width: small.width, height: small.height, data: small.data });
    return mini((gg) => gg.putImageData(new ImageData(out.data, small.width, small.height), 0, 0));
  }
  /** A small picture for a choice: the photo as that choice leaves it. */
  function mini(draw) {
    const k = 120 / Math.max(W, H);
    const c = canvas(Math.max(1, Math.round(W * k)), Math.max(1, Math.round(H * k)));
    c.className = 'mini';
    c.setAttribute('aria-hidden', 'true');
    draw(c.getContext('2d'), c.width, c.height);
    return c;
  }

  // ---------- stickers: a finger moves one, two make it bigger or smaller
  // the first sticker in the middle, the next ones round it, so a new one never hides under the last
  const SPOTS = [[0, 0], [-0.12, -0.1], [0.12, -0.1], [-0.12, 0.1], [0.12, 0.1], [0, -0.16], [0, 0.16]];
  function addSticker(emo) {
    snapshot();
    const [dx, dy] = SPOTS[stickers.length % SPOTS.length];
    stickers.push({ emo, x: 0.5 + dx, y: 0.5 + dy, s: 0.24 });
    render();
  }
  const pts = new Map();
  let grab = null, stroke = null;
  const at = (e) => { const r = cv.getBoundingClientRect(); return { x: ((e.clientX - r.left) / r.width) * cv.width, y: ((e.clientY - r.top) / r.height) * cv.height }; };
  const spread = () => { const [a, b] = [...pts.values()]; return Math.hypot(a.x - b.x, a.y - b.y); };
  function hit(p) {
    for (let i = stickers.length - 1; i >= 0; i--) {
      const s = stickers[i];
      if (Math.hypot(s.x * W - p.x, s.y * H - p.y) < s.s * Math.min(W, H) * 0.6) return s;
    }
    return null;
  }
  cv.addEventListener('pointerdown', (e) => {
    if (busy || !original) return;
    const p = at(e);
    pts.set(e.pointerId, p);
    try { cv.setPointerCapture(e.pointerId); } catch { /* — */ }
    if (modo === 'colorear') return colourDown(p);
    if (pts.size === 1) {
      const s = hit(p);
      if (!s) return;
      stickers.splice(stickers.indexOf(s), 1);
      stickers.push(s); // on top
      grab = { s, dx: s.x - p.x / W, dy: s.y - p.y / H, saved: false };
    } else if (pts.size === 2 && grab) {
      grab.d0 = spread();
      grab.s0 = grab.s.s;
    }
  });
  cv.addEventListener('pointermove', (e) => {
    if (!pts.has(e.pointerId)) return;
    const p = at(e);
    pts.set(e.pointerId, p);
    if (modo === 'colorear') return colourMove(p);
    if (!grab) return;
    if (!grab.saved) {
      const keep = grab.s;
      const i = stickers.indexOf(keep);
      stickers[i] = { ...keep };
      snapshot();
      stickers[i] = keep;
      grab.saved = true;
    }
    if (pts.size >= 2 && grab.d0) grab.s.s = Math.max(0.08, Math.min(0.8, (grab.s0 * spread()) / grab.d0));
    else if (pts.size === 1) {
      grab.s.x = Math.max(0, Math.min(1, p.x / W + grab.dx));
      grab.s.y = Math.max(0, Math.min(1, p.y / H + grab.dy));
    }
    soon();
  });
  const up = (e) => {
    pts.delete(e.pointerId);
    if (pts.size === 0) { grab = null; stroke = null; }
    else if (grab) grab.d0 = 0;
  };
  cv.addEventListener('pointerup', up);
  cv.addEventListener('pointercancel', up);

  // ---------- colouring in
  async function toColorear() {
    if (busy) return;
    const mine = ++gen;
    waiting(true);
    await nextFrame();
    try {
      if (pageFor !== photo?.id) {
        const k = Math.min(1, PAGE / Math.max(W, H));
        const pw = Math.max(1, Math.round(W * k)), ph = Math.max(1, Math.round(H * k));
        const c = canvas(pw, ph);
        c.getContext('2d').drawImage(original, 0, 0, pw, ph);
        page = paraColorear({ width: pw, height: ph, data: c.getContext('2d').getImageData(0, 0, pw, ph).data });
        pageFor = photo.id;
      }
      if (mine !== gen) return;
      const { width: pw, height: ph } = page;
      linesLayer = canvas(pw, ph);
      const li = new ImageData(pw, ph);
      for (let i = 0; i < pw * ph; i++) { li.data[i * 4] = 29; li.data[i * 4 + 1] = 29; li.data[i * 4 + 2] = 29; li.data[i * 4 + 3] = page.alpha[i]; }
      linesLayer.getContext('2d').putImageData(li, 0, 0);
      colorLayer = canvas(pw, ph);
      const cg = colorLayer.getContext('2d');
      cg.fillStyle = '#ffffff';
      cg.fillRect(0, 0, pw, ph);
      // what was decorated is kept before the page takes the screen
      if (dirty) await keep(false);
      modo = 'colorear';
      S.dataset.modo = modo;
      undo = [];
      dirty = false;
      cv.width = pw;
      cv.height = ph;
      cv.setAttribute('aria-label', T.colorear);
      fit();
      render();
      paintTools();
      paintActions();
    } catch (e) {
      (globalThis.__kids ||= {}).decorar = String(e?.message ?? e).slice(0, 200);
      say(T.ups);
    } finally {
      if (mine === gen) waiting(false);
    }
  }
  function colourDown(p) {
    if (pts.size > 1) return;
    if (pinta === 'rellenar') {
      const cg = colorLayer.getContext('2d');
      const img = cg.getImageData(0, 0, colorLayer.width, colorLayer.height);
      const before = new Uint8ClampedArray(img.data);
      if (!rellenar(img.data, page.mask, colorLayer.width, colorLayer.height, p.x, p.y, rgb(colour))) return;
      undo.push(new ImageData(before, colorLayer.width, colorLayer.height));
      if (undo.length > 12) undo.shift();
      dirty = true;
      paintActions();
      cg.putImageData(img, 0, 0);
      render();
      return;
    }
    snapshot();
    stroke = p;
    dot(p, p);
  }
  function colourMove(p) {
    if (pinta !== 'pincel' || !stroke || pts.size > 1) return;
    dot(stroke, p);
    stroke = p;
  }
  function dot(a, b) {
    const cg = colorLayer.getContext('2d');
    cg.strokeStyle = colour;
    cg.lineWidth = Math.max(colorLayer.width, colorLayer.height) * 0.03;
    cg.lineCap = 'round';
    cg.lineJoin = 'round';
    cg.beginPath();
    cg.moveTo(a.x, a.y);
    cg.lineTo(b.x + 0.01, b.y);
    cg.stroke();
    soon();
  }
  function toDecorar() {
    modo = 'decorar';
    S.dataset.modo = modo;
    undo = [];
    dirty = false;
    cv.width = W;
    cv.height = H;
    cv.setAttribute('aria-label', T.foto);
    fit();
    render();
    paintTools();
    paintActions();
  }

  // ---------- keep it
  async function keep(speak = true) {
    let out = cv;
    if (modo === 'colorear') {
      out = canvas(colorLayer.width, colorLayer.height);
      const og = out.getContext('2d');
      og.drawImage(colorLayer, 0, 0);
      og.drawImage(linesLayer, 0, 0);
    } else render();
    const blob = await new Promise((r) => out.toBlob(r, 'image/png'));
    if (!blob) throw new Error('no picture');
    const made = await store.keep({ kind: 'dibujo', png: await blob.arrayBuffer(), idea: modo === 'colorear' ? `🖍️ ${T.colorear}` : `🎨 ${T.decorada}`, from: photo.id });
    dirty = false;
    if (speak) say(T.guardada);
    return made;
  }
  async function finish() {
    if (busy) return;
    busy = true;
    try {
      const made = dirty || modo === 'colorear' ? await keep() : null;
      ctx.done(made || photo, photo);
    } catch (e) {
      (globalThis.__kids ||= {}).decorar = String(e?.message ?? e).slice(0, 200);
      say(T.ups);
    } finally {
      busy = false;
    }
  }
  async function magic(m) {
    if (busy) return;
    if (dirty) await keep(false).catch(() => {});
    ctx.magic.run(photo, m);
  }

  $('kids-edit-deshacer').addEventListener('click', () => { say(T.deshacer); back1(); });
  $('kids-edit-listo').addEventListener('click', () => finish());

  return {
    /** Decorate a photo record (kind 'foto'). */
    async open(rec) {
      const mine = ++gen;
      photo = rec;
      filter = 'original'; frame = 'ninguno'; stickers = []; tool = ''; undo = []; dirty = false;
      filtered.clear();
      original = null;
      small = null;
      modo = 'decorar';
      S.dataset.modo = modo;
      show('kids-editar');
      paintActions();
      herramientas.replaceChildren();
      opciones.hidden = true;
      waiting(true);
      try {
        const bmp = await createImageBitmap(store.pictureOf(rec));
        if (mine !== gen) return;
        const k = Math.min(1, WORK / Math.max(bmp.width, bmp.height));
        W = Math.max(1, Math.round(bmp.width * k));
        H = Math.max(1, Math.round(bmp.height * k));
        original = canvas(W, H);
        original.getContext('2d').drawImage(bmp, 0, 0, W, H);
        bmp.close?.();
        filtered.set('original', original);
        cv.width = W;
        cv.height = H;
        cv.setAttribute('aria-label', T.foto);
        fit();
        render();
        paintTools();
      } catch (e) {
        (globalThis.__kids ||= {}).decorar = String(e?.message ?? e).slice(0, 200);
        say(T.ups);
      } finally {
        if (mine === gen) waiting(false);
      }
    },
    /** «Volver»: from the page to colour, back to the photo; from the photo, back to the camera's screen. What was
     *  changed is kept first. */
    async back() {
      if (busy) return;
      if (modo === 'colorear') {
        if (dirty) await keep().catch(() => {});
        return toDecorar();
      }
      if (dirty) return finish();
      ctx.done(photo, photo);
    },
    stop() {
      gen++;
      pts.clear();
      grab = null;
      stroke = null;
      if (busy) waiting(false);
    },
    get modo() { return modo; },
  };
}
