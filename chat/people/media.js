// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
// What a chat with a person sends besides text (the owner, 2026-12-28: «no puedo meter una foto o mandar un audio… o un
// vídeo con un circulito como en WhatsApp»): photos, videos, documents, voice notes and round video notes, made ready
// here in the browser before people/core.js seals them.
//
//   prepareImage(file)   re-drawn on a canvas: at most 1600 px a side, JPEG (a GIF goes as it is), so nothing of the
//                        camera's metadata (place, device) travels; a thumbnail of at most 320 px and 16 KiB
//   prepareVideo(file)   as it is, with its size, length and a thumbnail from its first frame
//   prepareFile(file)    a document: its name and a type the protocol knows (anything else is octet-stream)
//   recordVoice()        the microphone until stop(): { bytes, mime, dur, wave } (wave: up to 64 levels, 0–255)
//   recordNote(canvas)   the front camera, cut square and drawn in `canvas` (the round preview), with the microphone,
//                        at most 60 s: { bytes, mime, w, h, dur, thumb }. Square and short is what makes it a round
//                        note on the other side (core.js mediaOf).
import { ATTACH_MIME, FILE_MIME, MAX_ATTACH, MAX_FILE_NAME, MAX_THUMB } from '../link/people/message.js';

const MAX_SIDE = 1600;
const THUMB_SIDE = 320;
export const NOTE_SIDE = 480;
export const NOTE_MAX_MS = 60_000;

const bytesOf = async (blob) => new Uint8Array(await blob.arrayBuffer());
const toBlob = (canvas, type, q) => new Promise((r) => canvas.toBlob(r, type, q));

function canvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

/** A still JPEG of at most 320 px a side and MAX_THUMB bytes (message.js checkThumb), from anything drawable. */
async function thumbOf(src, w, h) {
  const k = Math.min(1, THUMB_SIDE / Math.max(w, h));
  const c = canvas(Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k)));
  c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
  for (const q of [0.62, 0.5, 0.38, 0.26]) {
    const b = await toBlob(c, 'image/jpeg', q);
    if (b && b.size <= MAX_THUMB) return bytesOf(b);
  }
  return null;
}

export class MediaError extends Error {
  constructor(code) { super(code); this.code = code; }
}

export async function prepareImage(file) {
  if (file.size > MAX_ATTACH) throw new MediaError('big');
  const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }).catch(() => null);
  if (!bmp) throw new MediaError('unreadable');
  const thumb = await thumbOf(bmp, bmp.width, bmp.height);
  if (file.type === 'image/gif') {
    const out = { bytes: await bytesOf(file), mime: 'image/gif', w: bmp.width, h: bmp.height, thumb };
    bmp.close?.();
    return out;
  }
  const k = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
  const c = canvas(Math.round(bmp.width * k), Math.round(bmp.height * k));
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close?.();
  const blob = await toBlob(c, 'image/jpeg', 0.82);
  return { bytes: await bytesOf(blob), mime: 'image/jpeg', w: c.width, h: c.height, thumb };
}

export async function prepareVideo(file) {
  if (file.size > MAX_ATTACH) throw new MediaError('big');
  const mime = ['video/mp4', 'video/quicktime', 'video/webm'].includes(file.type) ? file.type : null;
  if (!mime) return prepareFile(file);
  const url = URL.createObjectURL(file);
  try {
    const v = document.createElement('video');
    v.muted = true;
    v.playsInline = true;
    v.preload = 'auto';
    v.src = url;
    await new Promise((resolve, reject) => { v.onloadeddata = resolve; v.onerror = () => reject(new MediaError('unreadable')); });
    const w = v.videoWidth, h = v.videoHeight, dur = Number.isFinite(v.duration) ? v.duration * 1000 : null;
    const thumb = w && h ? await thumbOf(v, w, h) : null;
    return { bytes: await bytesOf(file), mime, ...(w && h ? { w, h } : {}), ...(dur ? { dur } : {}), thumb };
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function prepareFile(file) {
  if (file.size > MAX_ATTACH) throw new MediaError('big');
  if (!file.size) throw new MediaError('empty');
  const known = Object.prototype.hasOwnProperty.call(FILE_MIME, file.type) || ['application/pdf', 'text/plain'].includes(file.type);
  const name = String(file.name || 'documento').replace(/[\\/]/g, '_').slice(0, MAX_FILE_NAME).trim() || 'documento';
  return { bytes: await bytesOf(file), mime: known ? file.type : 'application/octet-stream', name };
}

/** The first type this browser records, and the protocol's name for it (no codecs). */
function pick(kinds) {
  if (typeof MediaRecorder === 'undefined') return null;
  for (const k of kinds) if (MediaRecorder.isTypeSupported?.(k)) return { rec: k, mime: k.split(';')[0] };
  return null;
}

function recorder(stream, kinds) {
  const t = pick(kinds);
  if (!t || !ATTACH_MIME.includes(t.mime)) throw new MediaError('unsupported');
  const r = new MediaRecorder(stream, { mimeType: t.rec });
  const parts = [];
  r.ondataavailable = (e) => { if (e.data?.size) parts.push(e.data); };
  const done = new Promise((resolve) => { r.onstop = () => resolve(new Blob(parts, { type: t.mime })); });
  r.start(250);
  return { r, done, mime: t.mime };
}

export async function recordVoice({ onLevel = () => {} } = {}) {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } }).catch(() => { throw new MediaError('mic'); });
  const { r, done, mime } = recorder(stream, ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus']);
  const t0 = performance.now();
  const levels = [];
  let ac = null, timer = null;
  try {
    ac = new AudioContext();
    const an = ac.createAnalyser();
    an.fftSize = 512;
    ac.createMediaStreamSource(stream).connect(an);
    const buf = new Uint8Array(an.fftSize);
    timer = setInterval(() => {
      an.getByteTimeDomainData(buf);
      let sum = 0;
      for (const v of buf) sum += (v - 128) ** 2;
      const lvl = Math.min(255, Math.round(Math.sqrt(sum / buf.length) * 6));
      levels.push(lvl);
      onLevel(lvl, performance.now() - t0);
    }, 100);
  } catch { /* no levels: the note still goes */ }
  const end = () => { clearInterval(timer); ac?.close().catch(() => {}); for (const tr of stream.getTracks()) tr.stop(); };
  return {
    async stop() {
      const dur = performance.now() - t0;
      r.stop();
      const blob = await done;
      end();
      return { bytes: await bytesOf(blob), mime, dur, wave: wave(levels) };
    },
    cancel() { try { r.stop(); } catch { /* — */ } end(); },
  };
}

/** Up to 64 levels, the loudest of each stretch. */
function wave(levels) {
  if (!levels.length) return null;
  const n = Math.min(64, levels.length);
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const a = Math.floor((i * levels.length) / n), b = Math.max(a + 1, Math.floor(((i + 1) * levels.length) / n));
    out[i] = Math.max(1, ...levels.slice(a, b));
  }
  return out;
}

export async function recordNote(preview) {
  const cam = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 720 }, height: { ideal: 720 } }, audio: { echoCancellation: true, noiseSuppression: true } }).catch(() => { throw new MediaError('camera'); });
  const v = document.createElement('video');
  v.muted = true;
  v.playsInline = true;
  v.srcObject = cam;
  await v.play().catch(() => {});
  await new Promise((r) => (v.videoWidth ? r() : (v.onloadedmetadata = r)));
  preview.width = preview.height = NOTE_SIDE;
  const g = preview.getContext('2d');
  let raf = 0;
  const draw = () => {
    const s = Math.min(v.videoWidth, v.videoHeight);
    // the front camera as a mirror, cut to the middle square
    g.save();
    g.translate(NOTE_SIDE, 0);
    g.scale(-1, 1);
    g.drawImage(v, (v.videoWidth - s) / 2, (v.videoHeight - s) / 2, s, s, 0, 0, NOTE_SIDE, NOTE_SIDE);
    g.restore();
    raf = requestAnimationFrame(draw);
  };
  draw();
  const out = new MediaStream([...preview.captureStream(30).getVideoTracks(), ...cam.getAudioTracks()]);
  const { r, done, mime } = recorder(out, ['video/mp4', 'video/webm;codecs=vp8,opus', 'video/webm']);
  const t0 = performance.now();
  let thumb = null;
  setTimeout(() => thumbOf(preview, NOTE_SIDE, NOTE_SIDE).then((t) => (thumb = t)), 400);
  const end = () => { cancelAnimationFrame(raf); for (const tr of [...cam.getTracks(), ...out.getTracks()]) tr.stop(); };
  let stopping = null;
  const stop = async () => {
    if (stopping) return stopping;
    stopping = (async () => {
      const dur = Math.min(NOTE_MAX_MS, performance.now() - t0);
      thumb ??= await thumbOf(preview, NOTE_SIDE, NOTE_SIDE);
      r.stop();
      const blob = await done;
      end();
      return { bytes: await bytesOf(blob), mime, w: NOTE_SIDE, h: NOTE_SIDE, dur, thumb };
    })();
    return stopping;
  };
  const cap = setTimeout(stop, NOTE_MAX_MS);
  return {
    stop: () => { clearTimeout(cap); return stop(); },
    cancel() { clearTimeout(cap); try { r.stop(); } catch { /* — */ } end(); },
    started: t0,
  };
}
