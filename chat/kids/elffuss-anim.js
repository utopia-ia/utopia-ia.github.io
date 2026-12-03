// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Elffuss alive (owner, 2026-12-03: «hay que animar a Elffuss: boca, ojos, nariz, manos y orejas tienen que moverse;
// algo que pese muy poco y dé un efecto realista»). The painted picture itself is moved, never cut into pieces: a
// fine mesh over it in WebGL, and each part bends it around its own joint with a soft edge, so the watercolour stays
// whole. No library: an animation tool (Rive, Lottie, Live2D) needs a rig made by hand in its editor and a runtime of
// hundreds of KB; this is a few KB and works on the picture as it is.
//
//   ears        hang from where they meet the head; flutter, follow the head with a spring, prick up when listening
//   sprout      sways from its stem
//   arms        the waving hand waves (more on «hola»), the other swings a little
//   mouth       opens and closes while the voice is speaking (speechSynthesis.speaking), like syllables
//   nose        twitches while speaking
//   eyes        blink (an eyelid painted in the shader, the skin's colour, a darker lash line) and look around (the
//               pupils move inside the eye, its rim stays)
//   head, body  breathe and tilt
//
// One canvas, moved to the Elffuss of the screen in sight (attach). Without WebGL, or with «reduce motion», the
// picture stays as it was (reduce motion keeps only the blink and the mouth). globalThis.__elffuss: what tests read.

// The parts on the picture (img/fus-habla.webp, 1006 × 969 px), measured on it.
const W = 1006, H = 969;
const RIG = {
  eyeL: [381, 435, 56, 57], eyeR: [641, 420, 60, 58], // centre x, y, radius x, y
  mouth: [507, 497, 62, 40], lip: 468, // the mouth's ellipse; the upper lip stays
  nose: [511, 448],
  earL: { pivot: [295, 335], tip: [140, 210] }, earR: { pivot: [722, 330], tip: [880, 165] },
  sprout: [520, 212],
  armL: { shoulder: [372, 606], hand: [195, 495] }, armR: { shoulder: [655, 625], hand: [705, 790] },
  neck: [512, 600], feet: 905,
  head: [515, 395, 232, 190], // the head's ellipse: what ears and arms must not drag along
};
const N = 44; // mesh cells per side
const PAD = 0.08; // room around the picture for an ear or a hand that moves out of it

const smooth = (a, b, x) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
function spring(k = 90, c = 12) {
  return { x: 0, v: 0, to: 0, step(dt) { this.v += (-k * (this.x - this.to) - c * this.v) * dt; this.x += this.v * dt; return this.x; } };
}
const segDist = (p, a, b) => {
  const abx = b[0] - a[0], aby = b[1] - a[1];
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * abx + (p[1] - a[1]) * aby) / (abx * abx + aby * aby)));
  return [Math.hypot(p[0] - a[0] - abx * t, p[1] - a[1] - aby * t), t];
};
const rot = (p, c, a, w) => {
  if (!w || !a) return;
  const s = Math.sin(a * w), co = Math.cos(a * w), x = p[0] - c[0], y = p[1] - c[1];
  p[0] = c[0] + x * co - y * s;
  p[1] = c[1] + x * s + y * co;
};

const VS = `attribute vec2 aPos; attribute vec2 aUv; varying vec2 vUv;
uniform vec2 uSize; uniform float uPad;
void main() { vUv = aUv; vec2 q = (aPos / uSize + uPad) / (1.0 + 2.0 * uPad); gl_Position = vec4(q.x * 2.0 - 1.0, 1.0 - q.y * 2.0, 0.0, 1.0); }`;
const FS = `precision mediump float; varying vec2 vUv; uniform sampler2D uTex;
uniform vec4 uEyeL; uniform vec4 uEyeR; uniform float uBlink; uniform vec2 uGaze;
float inEye(vec2 uv, vec4 e) { return 1.0 - smoothstep(0.5, 0.82, length((uv - e.xy) / e.zw)); }
// An eyelid of the skin just above the eye (its own watercolour), the upper one coming down in an arc and the lower
// one up, meeting in a curved lash line when closed.
vec3 lid(vec3 c, vec2 uv, vec4 e) {
  vec2 d = (uv - e.xy) / e.zw;
  float r = length(d);
  float inside = 1.0 - smoothstep(1.03, 1.24, r);
  float up = mix(-1.15, 0.2, uBlink) + 0.32 * uBlink * (1.0 - d.x * d.x);
  float lo = mix(1.15, 0.2, uBlink);
  float cover = inside * max(1.0 - smoothstep(up - 0.03, up + 0.04, d.y), smoothstep(lo - 0.04, lo + 0.03, d.y));
  vec3 band = texture2D(uTex, vec2(uv.x, e.y - e.w * (1.55 - 0.2 * (clamp(d.y, -1.0, 1.0) + 1.0)))).rgb; // skin just above the eye
  vec2 n = d / max(r, 0.001), t = vec2(-n.y, n.x) * 0.14; // the skin around it, this way (four samples, no streaks)
  vec3 ring = 0.25 * (texture2D(uTex, e.xy + (n + t) * 1.24 * e.zw).rgb + texture2D(uTex, e.xy + (n - t) * 1.24 * e.zw).rgb
    + texture2D(uTex, e.xy + (n + t) * 1.38 * e.zw).rgb + texture2D(uTex, e.xy + (n - t) * 1.38 * e.zw).rgb);
  vec3 skin = mix(band, ring, smoothstep(0.35, 1.0, r));
  skin *= 0.99 - 0.07 * smoothstep(up - 0.35, up, d.y);
  float lash = inside * uBlink * (1.0 - smoothstep(0.0, 0.07, abs(d.y - up))) * (1.0 - smoothstep(0.75, 0.98, abs(d.x)));
  vec3 o = mix(c, skin, cover);
  return mix(o, vec3(0.22, 0.2, 0.16), lash * 0.9);
}
void main() {
  vec2 uv = vUv - uGaze * (inEye(vUv, uEyeL) + inEye(vUv, uEyeR));
  vec4 c = texture2D(uTex, uv);
  if (uBlink > 0.01) { c.rgb = lid(c.rgb, vUv, uEyeL); c.rgb = lid(c.rgb, vUv, uEyeR); }
  gl_FragColor = c;
}`;

export function createElffuss({ src }) {
  const stats = (globalThis.__elffuss = { gl: false, frames: 0, blinks: 0, mood: 'idle', mouth: 1, attached: null });
  const reduce = () => globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const canvas = document.createElement('canvas');
  canvas.className = 'elffuss-lienzo';
  canvas.setAttribute('aria-hidden', 'true');
  const gl = canvas.getContext('webgl', { premultipliedAlpha: true, alpha: true, antialias: true });
  let ready = false, img = null, raf = 0, ro = null, last = 0, mood = 'idle', level = 0, wave = 0;

  // ---- GL
  let prog, posBuf, uni = {};
  const V = (N + 1) * (N + 1);
  const rest = new Float32Array(V * 2), pos = new Float32Array(V * 2), uvs = new Float32Array(V * 2);
  const idx = new Uint16Array(N * N * 6);
  if (gl) {
    const sh = (t, s) => { const o = gl.createShader(t); gl.shaderSource(o, s); gl.compileShader(o); return o; };
    prog = gl.createProgram();
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(prog);
    if (gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      gl.useProgram(prog);
      for (let j = 0, k = 0; j <= N; j++) for (let i = 0; i <= N; i++, k++) {
        rest[k * 2] = (i / N) * W; rest[k * 2 + 1] = (j / N) * H;
        uvs[k * 2] = i / N; uvs[k * 2 + 1] = j / N;
      }
      for (let j = 0, k = 0; j < N; j++) for (let i = 0; i < N; i++) {
        const a = j * (N + 1) + i, b = a + 1, c = a + N + 1, d = c + 1;
        idx.set([a, b, c, b, d, c], k);
        k += 6;
      }
      const buf = (data, attr, dyn) => {
        const b = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, b);
        gl.bufferData(gl.ARRAY_BUFFER, data, dyn ? gl.DYNAMIC_DRAW : gl.STATIC_DRAW);
        const l = gl.getAttribLocation(prog, attr);
        gl.enableVertexAttribArray(l);
        gl.vertexAttribPointer(l, 2, gl.FLOAT, false, 0, 0);
        return b;
      };
      buf(uvs, 'aUv');
      posBuf = buf(rest, 'aPos', true);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
      for (const n of ['uSize', 'uPad', 'uEyeL', 'uEyeR', 'uBlink', 'uGaze']) uni[n] = gl.getUniformLocation(prog, n);
      gl.uniform2f(uni.uSize, W, H);
      gl.uniform1f(uni.uPad, PAD);
      const e = (r) => [r[0] / W, r[1] / H, r[2] / W, r[3] / H];
      gl.uniform4fv(uni.uEyeL, e(RIG.eyeL));
      gl.uniform4fv(uni.uEyeR, e(RIG.eyeR));
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      const pic = new Image();
      pic.decoding = 'async';
      pic.onload = () => {
        const t = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, t);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, pic);
        for (const [p, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, p, v);
        ready = stats.gl = true;
        if (img) start();
      };
      pic.src = src;
    }
  }

  // ---- what moves
  const s = { earL: spring(70, 9), earR: spring(70, 9), sprout: spring(50, 6), head: spring(40, 10), mouth: spring(260, 22), arm: spring(60, 8), gx: spring(50, 12), gy: spring(50, 12), nose: spring(300, 20) };
  s.mouth.x = s.mouth.to = 1;
  let blink = 0, blinkAt = 1.5, blinkT = -1, gazeAt = 1, visemeAt = 0, waveAt = 6, prevHead = 0;

  function tick(t, dt) {
    const calm = reduce();
    const speaking = !!globalThis.speechSynthesis?.speaking;
    // blink: every few seconds, sometimes twice; asleep, closed
    if (mood === 'sleep') blink = Math.min(1, blink + dt * 3);
    else {
      if (blinkT < 0 && t > blinkAt) {
        blinkT = 0;
        stats.blinks++;
      }
      if (blinkT >= 0) {
        blinkT += dt;
        blink = blinkT < 0.08 ? blinkT / 0.08 : blinkT < 0.2 ? 1 - (blinkT - 0.08) / 0.12 : 0;
        if (blinkT >= 0.2) {
          blinkT = -1;
          blinkAt = t + (Math.random() < 0.2 ? 0.25 : 2.2 + Math.random() * 3.6);
        }
      }
    }
    // the gaze wanders; listening, it looks at the child; thinking, up and to the side
    if (t > gazeAt) {
      gazeAt = t + 1.2 + Math.random() * 2.8;
      const g = mood === 'listening' ? [0, 0.004] : mood === 'thinking' ? [-0.009, -0.008] : [(Math.random() - 0.5) * 0.016, (Math.random() - 0.5) * 0.008];
      s.gx.to = g[0];
      s.gy.to = g[1];
    }
    // the mouth: syllables while the voice speaks; a smile otherwise
    if (speaking && t > visemeAt) {
      visemeAt = t + 0.07 + Math.random() * 0.08;
      s.mouth.to = 0.5 + Math.random() * 0.8;
      s.nose.to = (Math.random() - 0.5) * 3;
    } else if (!speaking) {
      s.mouth.to = mood === 'listening' ? 0.72 : mood === 'thinking' ? 0.6 : mood === 'sleep' ? 0.5 : 0.95;
      s.nose.to = 0;
    }
    if (!calm) {
      s.head.to = mood === 'listening' ? 0.06 + level * 0.03 : mood === 'thinking' ? -0.05 : Math.sin(t * 1.3) * 0.025 + (speaking ? Math.sin(t * 7) * 0.012 : 0);
      const headVel = (s.head.x - prevHead) / Math.max(dt, 1e-3);
      prevHead = s.head.x;
      const perk = mood === 'listening' ? 0.12 + level * 0.12 : 0;
      s.earL.to = Math.sin(t * 1.7) * 0.05 + perk - headVel * 0.25;
      s.earR.to = -Math.sin(t * 1.9 + 1) * 0.05 - perk - headVel * 0.25;
      s.sprout.to = Math.sin(t * 1.1) * 0.08 - headVel * 0.4;
      if (t > waveAt && mood === 'idle') {
        wave = Math.max(wave, 1.2);
        waveAt = t + 10 + Math.random() * 10;
      }
      wave = Math.max(0, wave - dt * 0.5);
      s.arm.to = Math.sin(t * 9) * 0.22 * Math.min(1, wave) + (speaking ? Math.sin(t * 2.3) * 0.05 : 0);
    } else for (const k of ['head', 'earL', 'earR', 'sprout', 'arm']) s[k].to = 0;
    for (const k in s) s[k].step(dt);
    stats.mouth = s.mouth.x;
    return { breathe: calm || mood === 'sleep' ? 0 : Math.sin(t * 1.75) * 0.011 };
  }

  function deform(breathe) {
    const p = [0, 0];
    const m = RIG.mouth, lipY = RIG.lip, open = s.mouth.x;
    for (let k = 0; k < V; k++) {
      p[0] = rest[k * 2];
      p[1] = rest[k * 2 + 1];
      const x = p[0], y = p[1];
      // mouth: opens down from the upper lip, a little wider when open
      const dm = Math.hypot((x - m[0]) / m[2], (y - m[1]) / m[3]);
      if (dm < 1.15) {
        const w = 1 - smooth(0.7, 1.15, dm);
        if (y > lipY) p[1] = lipY + (y - lipY) * (1 + (open - 1) * w);
        p[0] = m[0] + (x - m[0]) * (1 + (open - 1) * 0.08 * w);
      }
      // nose
      const dn = Math.hypot(x - RIG.nose[0], y - RIG.nose[1]);
      if (dn < 26) p[1] += s.nose.x * (1 - smooth(10, 26, dn));
      // ears and arms move outside the head only: its outline stays round
      const outHead = smooth(0.97, 1.06, Math.hypot((x - RIG.head[0]) / RIG.head[2], (y - RIG.head[1]) / RIG.head[3]));
      // ears, from where they meet the head
      if (x < 340) {
        const [d] = segDist([x, y], RIG.earL.pivot, RIG.earL.tip);
        rot(p, RIG.earL.pivot, s.earL.x, (1 - smooth(70, 130, d)) * outHead);
      } else if (x > 680) {
        const [d] = segDist([x, y], RIG.earR.pivot, RIG.earR.tip);
        rot(p, RIG.earR.pivot, s.earR.x, (1 - smooth(70, 130, d)) * outHead);
      }
      // sprout
      if (y < 235) rot(p, RIG.sprout, s.sprout.x, smooth(235, 200, y));
      // arms: the hand moves most, the shoulder stays
      const [da, ta] = segDist([x, y], RIG.armL.shoulder, RIG.armL.hand);
      const wa = (1 - smooth(40 + 40 * ta, 75 + 40 * ta, da)) * smooth(0.05, 0.35, ta) * outHead;
      rot(p, RIG.armL.shoulder, s.arm.x, wa);
      const [dr, tr] = segDist([x, y], RIG.armR.shoulder, RIG.armR.hand);
      const wr = (1 - smooth(30, 60, dr)) * smooth(0.05, 0.4, tr);
      rot(p, RIG.armR.shoulder, -s.arm.x * 0.3, wr);
      // the head (with its ears, sprout, eyes and mouth) tilts on the neck; not the arms
      const wh = smooth(640, 560, y) * (1 - wa) * (1 - wr);
      rot(p, RIG.neck, s.head.x, wh);
      // breathing, from the feet
      p[1] = RIG.feet + (p[1] - RIG.feet) * (1 + breathe);
      pos[k * 2] = p[0];
      pos[k * 2 + 1] = p[1];
    }
  }

  function frame(now) {
    raf = requestAnimationFrame(frame);
    if (!img || !canvas.isConnected || document.hidden || !img.offsetParent) return;
    const t = now / 1000;
    const dt = Math.min(0.05, last ? t - last : 0.016);
    last = t;
    const { breathe } = tick(t, dt);
    deform(breathe);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, pos);
    gl.uniform1f(uni.uBlink, blink);
    gl.uniform2f(uni.uGaze, s.gx.x, s.gy.x);
    gl.drawElements(gl.TRIANGLES, idx.length, gl.UNSIGNED_SHORT, 0);
    stats.frames++;
  }

  function fit() {
    if (!img) return;
    const w = img.offsetWidth, h = img.offsetHeight;
    if (!w || !h) return;
    const dpr = Math.min(2, globalThis.devicePixelRatio || 1);
    Object.assign(canvas.style, { left: `${img.offsetLeft - w * PAD}px`, top: `${img.offsetTop - h * PAD}px`, width: `${w * (1 + 2 * PAD)}px`, height: `${h * (1 + 2 * PAD)}px` });
    canvas.width = Math.round(w * (1 + 2 * PAD) * dpr);
    canvas.height = Math.round(h * (1 + 2 * PAD) * dpr);
  }
  function start() {
    if (!ready || !img) return;
    img.parentElement.classList.add('elffuss-vivo');
    img.after(canvas);
    fit();
    ro?.disconnect();
    ro = new ResizeObserver(fit);
    ro.observe(img);
    if (!raf) raf = requestAnimationFrame(frame);
  }
  function detach() {
    ro?.disconnect();
    img?.parentElement?.classList.remove('elffuss-vivo');
    canvas.remove();
    img = null;
    stats.attached = null;
  }

  return {
    /** Move the living Elffuss onto this picture (the one of the screen in sight). */
    attach(el) {
      if (!gl || el === img) return;
      detach();
      if (!el) return;
      img = el;
      stats.attached = el.id || el.className || el.parentElement?.id || el.parentElement?.className || 'img';
      start();
    },
    /** idle | listening | thinking | sleep (speaking is followed by itself). */
    mood(m) {
      mood = stats.mood = m;
      gazeAt = 0;
    },
    /** The microphone's loudness while listening (0 to 1): the ears follow it. */
    level(v) {
      level = Math.max(0, Math.min(1, v || 0));
    },
    /** «¡Hola!»: a big wave. */
    greet() {
      wave = 3;
    },
    destroy() {
      cancelAnimationFrame(raf);
      raf = 0;
      detach();
    },
  };
}
