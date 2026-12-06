// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// The camera of Elffuss Kids (owner, 2026-12-05: «el modo kids debe tener un modo cámara para que puedan sacar fotos y
// vídeos de forma fácil y luego que los puedan editar con IA»). A place on the clearing; its screen is the camera
// itself, full size, with one big yellow button:
//
//   Foto     a tap takes it (a white flash); it is kept in Mis cosas at once
//   Vídeo    a tap starts it (the button turns red and fills like a clock), a tap or 30 seconds stops it; kept too
//   after    what was just taken, big: «Otra» back to the camera, «Decorar» (photos) opens editar.js: filters,
//            stickers, frames, a page to colour in and, when something can draw from a photo, «Magia», which turns
//            it into a picture with a style from a closed list (never words of the child's); what is made is kept
//            next to it
//
// Nothing leaves the device but a photo sent for «Magia» to the family's own Central (or drawn on this device without
// one). The camera stops the moment its screen is left. Where the rules say no (tools.camara === false, or outside
// the hours) it is not there or it rests, as every other place.

const MAX_VIDEO_MS = 30_000;
const PHOTO_MAX = 1600; // px, the longer side kept
export const MAGIAS = Object.freeze([
  { id: 'cuento', emo: '📖', label: 'Como un cuento', prompt: 'the same scene as a gentle storybook illustration', strength: 0.6 },
  { id: 'nieve', emo: '❄️', label: 'Con nieve', prompt: 'in a snowy winter scene, soft falling snowflakes, cozy and bright', strength: 0.7 },
  { id: 'espacio', emo: '🚀', label: 'En el espacio', prompt: 'floating in outer space among friendly planets and twinkling stars', strength: 0.75 },
  { id: 'mar', emo: '🐠', label: 'Bajo el mar', prompt: 'underwater with colorful friendly fish, bubbles and seaweed', strength: 0.75 },
  { id: 'dinos', emo: '🦕', label: 'Con dinosaurios', prompt: 'with friendly smiling cartoon dinosaurs around', strength: 0.75 },
  { id: 'magia', emo: '✨', label: 'Mágico', prompt: 'with sparkles, rainbows and gentle fairy lights', strength: 0.65 },
  // a page to colour in, or a drawing on paper photographed, coloured in («o a la inversa», owner 2026-12-05)
  { id: 'pintar', emo: '🖌️', label: 'Con colores', prompt: 'the same drawing fully colored in, bright cheerful flat colors inside the lines', strength: 0.55 },
]);
const T = {
  camara: 'Cámara', foto: 'Foto', video: 'Vídeo', otra: 'Otra', decorar: 'Decorar',
  guardada: '¡Guardada!', permiso: 'Pídele a papá o mamá que deje usar la cámara.', sinCamara: 'Aquí no hay cámara.',
  pasos: ['Mezclo los colores', 'Pinto la magia', 'Ya casi está'], ups: '¡Ups! Inténtalo otra vez',
  pasosVideo: ['Preparo la escena', 'Lo pongo en marcha', 'Ya casi está'], luego: 'Esto ahora no se puede. ¡Luego sí!',
};
// What the Central (or Link) says when it will not do it now: its limit, a pause, busy, gone, the hours. The child hears
// «not now, later», not «¡Ups! Inténtalo otra vez», which asks to try again what would be refused again.
const NO_AHORA = new Set(['busy', 'quota', 'hub-gone', 'use-hub-off', 'suspended', 'unavailable', 'scope', 'schedule', 'daily-limit']);

/** The markup of the camera and of «what was just taken» (in kids.js's template). */
export function camaraTemplate({ icon, volver, candado, escena }) {
  return `
<section class="kids-screen" id="kids-camara" data-state="foto" aria-labelledby="kids-t-camara" hidden>
  <video class="visor" id="kids-visor" playsinline muted autoplay></video>
  <div class="flash" id="kids-flash" aria-hidden="true"></div>
  <header class="barra">${volver()}<h1 class="titulo" id="kids-t-camara" tabindex="-1"><span>${T.camara}</span></h1>${candado()}</header>
  <div class="dormido" id="kids-camara-aviso" hidden><span class="luna-grande" aria-hidden="true">📷</span><p></p></div>
  <nav class="disparo" aria-label="${T.camara}">
    <button class="modo" id="kids-modo-foto" type="button" aria-pressed="true"><span class="emo" aria-hidden="true">📷</span><span>${T.foto}</span></button>
    <button class="obturador" id="kids-disparar" type="button" aria-label="${T.foto}"><span class="punto"></span></button>
    <button class="modo" id="kids-modo-video" type="button" aria-pressed="false"><span class="emo" aria-hidden="true">🎥</span><span>${T.video}</span></button>
  </nav>
  <button class="girar" id="kids-girar" type="button" aria-label="Girar la cámara" hidden><svg class="i"><use href="#k-otra"/></svg></button>
</section>

<section class="kids-screen" id="kids-captura" data-state="ver" aria-labelledby="kids-t-captura" hidden>
  <h1 class="oculto" id="kids-t-captura" tabindex="-1">${T.camara}</h1>
  ${escena(true)}
  <header class="barra">${volver()}${candado()}</header>
  <figure class="ver-dibujo captura" id="kids-captura-fig"></figure>
  <p class="paso" id="kids-captura-paso" role="status" hidden></p>
  <nav class="acciones">
    <button class="pildora" id="kids-otra-foto" type="button"><span class="disco d-otra">${icon('otra')}</span><span>${T.otra}</span></button>
    <button class="pildora amarillo" id="kids-decorar" type="button" hidden>${icon('pincel')}<span>${T.decorar}</span></button>
  </nav>
</section>`;
}

/**
 * @param ctx { root, show(id), say(text), store, paper() → element, painting(el, onStep) → {progress, stop},
 *              allowed() → boolean (the rules), gate() → null | {code, resume?} (hours), rest(code, resume),
 *              magic: { run({ image: Blob, style, seed, signal, onProgress }) → {png} },
 *              video({ image: Blob, move, signal, onProgress }) → {png (the video's bytes), mime}, decorar(picture) }
 */
export function createCamera(ctx) {
  const { root, show, say, store } = ctx;
  const $ = (id) => root.querySelector(`#${id}`);
  const C = $('kids-camara'), K = $('kids-captura');
  let stream = null, facing = 'environment', mode = 'foto', rec = null, recTimer = 0, recStart = 0, raf = 0;
  let shown = null, magicCtl = null;
  const isAlive = () => !C.hidden;

  function stop() {
    cancelAnimationFrame(raf);
    clearTimeout(recTimer);
    if (rec && rec.state !== 'inactive') {
      rec.onstop = null;
      try { rec.stop(); } catch { /* — */ }
    }
    rec = null;
    for (const t of stream?.getTracks() || []) t.stop();
    stream = null;
    const v = $('kids-visor');
    v.srcObject = null;
    C.dataset.grabando = '';
    magicCtl?.abort();
    magicCtl = null;
  }

  function aviso(text) {
    const a = $('kids-camara-aviso');
    a.querySelector('p').textContent = text;
    a.hidden = !text;
    C.classList.toggle('sin-visor', !!text);
    if (text) say(text);
  }

  async function start() {
    for (const t of stream?.getTracks() || []) t.stop();
    stream = null;
    aviso('');
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: facing, width: { ideal: 1280 }, height: { ideal: 960 } },
        audio: mode === 'video',
      });
    } catch (e) {
      stream = null;
      return aviso(e?.name === 'NotAllowedError' || e?.name === 'SecurityError' ? T.permiso : T.sinCamara);
    }
    if (!isAlive()) return stop(); // left while the camera was opening
    const v = $('kids-visor');
    v.srcObject = stream;
    v.classList.toggle('espejo', facing === 'user');
    v.play?.().catch(() => {});
    // a second camera to turn to, when there is one
    navigator.mediaDevices.enumerateDevices?.().then((d) => ($('kids-girar').hidden = d.filter((x) => x.kind === 'videoinput').length < 2)).catch(() => {});
  }

  async function open() {
    stop();
    const no = ctx.gate();
    if (no) return ctx.rest(no.code, no.resume);
    show('kids-camara');
    setMode(mode);
    await start();
  }

  function setMode(m) {
    mode = m;
    C.dataset.state = m;
    $('kids-modo-foto').setAttribute('aria-pressed', String(m === 'foto'));
    $('kids-modo-video').setAttribute('aria-pressed', String(m === 'video'));
    $('kids-disparar').setAttribute('aria-label', m === 'foto' ? T.foto : T.video);
  }

  /** A frame of the camera as JPEG, the longer side ≤ max. */
  function frame(max = PHOTO_MAX) {
    const v = $('kids-visor');
    const w = v.videoWidth, h = v.videoHeight;
    if (!w || !h) return null;
    const k = Math.min(1, max / Math.max(w, h));
    const c = document.createElement('canvas');
    c.width = Math.round(w * k);
    c.height = Math.round(h * k);
    const g = c.getContext('2d');
    if (facing === 'user') { g.translate(c.width, 0); g.scale(-1, 1); }   // what the child saw, as in a mirror
    g.drawImage(v, 0, 0, c.width, c.height);
    return new Promise((res) => c.toBlob((b) => res(b), 'image/jpeg', 0.9));
  }

  async function takePhoto() {
    const blob = await frame();
    if (!blob) return;
    const f = $('kids-flash');
    f.classList.remove('destello');
    void f.offsetWidth;
    f.classList.add('destello');
    say(T.guardada);
    const recd = await store.keep({ kind: 'foto', bytes: await blob.arrayBuffer(), mime: 'image/jpeg' });
    stop();
    after(recd);
  }

  function pickType() {
    for (const t of ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm']) {
      if (globalThis.MediaRecorder?.isTypeSupported?.(t)) return t;
    }
    return '';
  }

  async function startVideo() {
    if (!stream || rec) return;
    const poster = await frame(640);
    const chunks = [];
    const type = pickType();
    try {
      rec = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
    } catch {
      rec = null;
      return say(T.ups);
    }
    rec.ondataavailable = (e) => e.data?.size && chunks.push(e.data);
    rec.onstop = async () => {
      const blob = new Blob(chunks, { type: rec?.mimeType || type || 'video/mp4' });
      rec = null;
      C.dataset.grabando = '';
      if (!blob.size) return say(T.ups);
      say(T.guardada);
      const recd = await store.keep({ kind: 'video', bytes: await blob.arrayBuffer(), mime: blob.type, poster: poster ? await poster.arrayBuffer() : null });
      stop();
      after(recd);
    };
    rec.start(500);
    recStart = performance.now();
    C.dataset.grabando = '1';
    // the button fills like a clock, no numbers
    const tick = () => {
      const p = Math.min(1, (performance.now() - recStart) / MAX_VIDEO_MS);
      $('kids-disparar').style.setProperty('--lleno', String(p));
      if (rec) raf = requestAnimationFrame(tick);
    };
    tick();
    recTimer = setTimeout(stopVideo, MAX_VIDEO_MS);
  }
  function stopVideo() {
    clearTimeout(recTimer);
    cancelAnimationFrame(raf);
    $('kids-disparar').style.setProperty('--lleno', '0');
    if (rec && rec.state !== 'inactive') rec.stop();
  }

  // ---------------- what was just taken
  const urls = [];
  function blobOf(r) {
    return r?.bytes ? new Blob([r.bytes], { type: r.mime || 'application/octet-stream' }) : null;
  }
  function paint(r) {
    for (const u of urls.splice(0)) URL.revokeObjectURL(u);
    const fig = $('kids-captura-fig');
    fig.classList.remove('aparece');
    if (r.kind === 'video') {
      const v = document.createElement('video');
      v.controls = true;
      v.playsInline = true;
      // a picture made to move plays at once, round and round (it has no sound)
      if (r.from) Object.assign(v, { muted: true, loop: true, autoplay: true });
      const u = URL.createObjectURL(blobOf(r));
      urls.push(u);
      v.src = u;
      if (r.poster) {
        const pu = URL.createObjectURL(new Blob([r.poster], { type: 'image/jpeg' }));
        urls.push(pu);
        v.poster = pu;
      }
      fig.replaceChildren(v);
    } else {
      const im = document.createElement('img');
      im.alt = r.kind === 'foto' ? 'Tu foto' : `Dibujo: ${r.idea || ''}`;
      const u = URL.createObjectURL(store.pictureOf(r));
      urls.push(u);
      im.src = u;
      fig.replaceChildren(im);
    }
    fig.classList.add('aparece');
  }
  function state(s) {
    K.dataset.state = s;
    $('kids-captura-paso').hidden = s !== 'pintando';
    $('kids-otra-foto').hidden = s === 'pintando';
    $('kids-decorar').hidden = !(['ver', 'listo'].includes(s) && shown?.photo);
  }
  /** A photo, or a picture in Mis cosas (a drawing, a page coloured in): what «Decorar» opens. */
  const decoratable = (r) => (r?.kind === 'foto' && r.bytes) || (r?.kind === 'dibujo' && r.png) ? r : null;
  function after(r, photo = r) {
    shown = { rec: r, photo: decoratable(photo) };
    show('kids-captura');
    paint(r);
    state(r.kind === 'dibujo' ? 'listo' : 'ver');
    ctx.onSaved?.();
  }

  /**
   * Something made from a picture (Magia, Moverlo), on this screen: paper being painted with words that move with the
   * progress, then what was made, big and kept next to the picture. «Volver» or leaving the screen stops it.
   */
  async function make({ from, label, pasos = T.pasos, run, keep }) {
    magicCtl?.abort();
    show('kids-captura');
    const ctl = new AbortController();
    magicCtl = ctl;
    const fig = $('kids-captura-fig');
    const sheet = ctx.paper();
    fig.replaceChildren(sheet);
    state('pintando');
    $('kids-captura-paso').textContent = pasos[0];
    say(`${label}. ${pasos[0]}`);
    const steps = ctx.painting(sheet, (k) => magicCtl === ctl && ($('kids-captura-paso').textContent = pasos[k]));
    try {
      const r = await run(ctl.signal, steps.progress);
      steps.stop();
      if (magicCtl !== ctl) return;
      if (!r?.png) throw Object.assign(new Error('nothing came back'), { code: 'empty' });
      const made = await keep(r);
      shown = { rec: made, photo: decoratable(from) };
      paint(made);
      state('listo');
      ctx.onSaved?.();
    } catch (e) {
      steps.stop();
      // For inspection (tests, the console): the child only hears «¡Ups!».
      (globalThis.__kids ||= {}).magia = { code: e?.code ?? null, name: e?.name ?? null, message: String(e?.message ?? e ?? '').slice(0, 200) };
      if (magicCtl !== ctl || e?.name === 'AbortError' || e?.code === 'aborted') return;
      // the Central's hours or the day's time, said by the Central itself: the rest screen, as everywhere in Kids
      if (e?.code === 'schedule' || e?.code === 'daily-limit') return ctx.rest(e.code, e.resume);
      paint(from);
      state('ver');
      say(NO_AHORA.has(e?.code) ? T.luego : T.ups);
    } finally {
      if (magicCtl === ctl) magicCtl = null;
    }
  }
  function magic(m) {
    const photo = shown?.photo;
    if (!photo) return;
    return make({
      from: photo,
      label: m.label,
      run: (signal, onProgress) => ctx.magic.run({ image: store.pictureOf(photo), style: m, seed: Math.floor(Math.random() * 2 ** 31), signal, onProgress }),
      keep: (r) => store.keep({ kind: 'dibujo', png: r.png, idea: `${m.emo} ${m.label}`, from: photo.id }),
    });
  }
  /** A small JPEG of the picture, the video's poster in Mis cosas (the first frame is the picture itself). */
  async function posterOf(blob) {
    try {
      const bmp = await createImageBitmap(blob);
      const k = Math.min(1, 640 / Math.max(bmp.width, bmp.height));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(bmp.width * k));
      c.height = Math.max(1, Math.round(bmp.height * k));
      c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
      bmp.close?.();
      const p = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.85));
      return p ? await p.arrayBuffer() : null;
    } catch {
      return null;
    }
  }

  // ---------------- wiring
  $('kids-modo-foto').addEventListener('click', () => { if (rec) return; setMode('foto'); say(T.foto); start(); });
  $('kids-modo-video').addEventListener('click', () => { if (rec) return; setMode('video'); say(T.video); start(); });
  $('kids-girar').addEventListener('click', () => { if (rec) return; facing = facing === 'user' ? 'environment' : 'user'; start(); });
  $('kids-disparar').addEventListener('click', () => {
    if (!stream) return start();
    if (mode === 'foto') return takePhoto();
    return rec ? stopVideo() : startVideo();
  });
  $('kids-otra-foto').addEventListener('click', () => open());
  $('kids-decorar').addEventListener('click', () => { if (shown?.photo) { say(T.decorar); ctx.decorar(shown.photo); } });

  return {
    open,
    stop,
    /** Mis cosas: open a photo, a video or a picture big on «what was just taken» («Decorar» for the pictures). */
    view(r) {
      stop();
      after(r, r);
    },
    /** «Moverlo» from Decorar: `picture` (a JPEG of what the child saw) moving `move`, kept as a video next to `from`. */
    videoFrom(picture, move, from) {
      stop();
      shown = { rec: from, photo: decoratable(from) };
      return make({
        from,
        label: move.label,
        pasos: T.pasosVideo,
        run: (signal, onProgress) => ctx.video({ image: picture, move: move.id, signal, onProgress }),
        keep: async (r) => store.keep({ kind: 'video', bytes: r.png, mime: r.mime || 'video/mp4', poster: await posterOf(picture), idea: `${move.emo} ${move.label}`, from: from.id }),
      });
    },
    /** «Magia» from Decorar: the photo drawn in a style, on this screen. */
    magicFrom(photo, m) {
      stop();
      shown = { rec: photo, photo };
      magic(m);
    },
    /** What Decorar made (or the photo, when nothing was), big, with «Decorar» again for the photo. */
    showMade(made, photo) {
      after(made, photo);
      state(made.kind === 'foto' ? 'ver' : 'listo');
    },
    blobOf,
    destroy() {
      stop();
      for (const u of urls.splice(0)) URL.revokeObjectURL(u);
    },
  };
}
