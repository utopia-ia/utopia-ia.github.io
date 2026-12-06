// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// The image maths of «Decorar» (editar.js; owner, 2026-12-05: «tiene que poder editar fácil la foto … ponerles filtros
// o transformar en algo para colorear»). All on this device and at once, no model: the filters, a colouring page drawn
// from a photo (its edges as thick lines on white), and filling a space of that page with a colour. Plain
// { data: Uint8ClampedArray (RGBA), width, height } in and out, so Node tests them (tests/kids-efectos.test.mjs).

/** The filters, in the order they are offered. `label` is said aloud when tapped. */
export const FILTROS = Object.freeze([
  { id: 'original', label: 'Como era' },
  { id: 'vivo', label: 'Colores vivos' },
  { id: 'byn', label: 'Blanco y negro' },
  { id: 'antigua', label: 'Antigua' },
  { id: 'comic', label: 'Cómic' },
  { id: 'frio', label: 'Frío' },
  { id: 'sol', label: 'Con sol' },
]);

const copy = (img) => ({ width: img.width, height: img.height, data: new Uint8ClampedArray(img.data) });

/** The lightness of each pixel, 0 to 1. */
function luma(img) {
  const d = img.data, n = img.width * img.height, L = new Float32Array(n);
  for (let i = 0, k = 0; i < n; i++, k += 4) L[i] = (0.2126 * d[k] + 0.7152 * d[k + 1] + 0.0722 * d[k + 2]) / 255;
  return L;
}

// ---------- blur: three box blurs, a Gaussian of `sigma` near enough ----------
function boxes(sigma, n = 3) {
  const ideal = Math.sqrt((12 * sigma * sigma) / n + 1);
  let wl = Math.floor(ideal);
  if (wl % 2 === 0) wl--;
  const m = Math.round((12 * sigma * sigma - n * wl * wl - 4 * n * wl - 3 * n) / (-4 * wl - 4));
  return Array.from({ length: n }, (_, i) => (i < m ? wl : wl + 2));
}
function boxRows(src, dst, w, h, r) {
  const k = 1 / (2 * r + 1);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    const at = (x) => src[row + (x < 0 ? 0 : x >= w ? w - 1 : x)];
    let v = 0;
    for (let x = -r; x <= r; x++) v += at(x);
    for (let x = 0; x < w; x++) {
      dst[row + x] = v * k;
      v += at(x + r + 1) - at(x - r);
    }
  }
}
function boxCols(src, dst, w, h, r) {
  const k = 1 / (2 * r + 1);
  for (let x = 0; x < w; x++) {
    const at = (y) => src[(y < 0 ? 0 : y >= h ? h - 1 : y) * w + x];
    let v = 0;
    for (let y = -r; y <= r; y++) v += at(y);
    for (let y = 0; y < h; y++) {
      dst[y * w + x] = v * k;
      v += at(y + r + 1) - at(y - r);
    }
  }
}
export function blur(src, w, h, sigma) {
  const a = Float32Array.from(src);
  if (sigma < 0.3) return a;
  const b = new Float32Array(a.length);
  for (const size of boxes(sigma)) {
    const r = (size - 1) / 2;
    boxRows(a, b, w, h, r);
    boxCols(b, a, w, h, r);
  }
  return a;
}

// ---------- filters ----------
/** The photo with a filter (FILTROS), a new image of the same size; 'original' (or an unknown id) is a copy. */
export function filtro(id, img) {
  const out = copy(img);
  const d = out.data;
  const n = d.length;
  if (id === 'byn') {
    for (let k = 0; k < n; k += 4) {
      const y = 0.2126 * d[k] + 0.7152 * d[k + 1] + 0.0722 * d[k + 2];
      d[k] = d[k + 1] = d[k + 2] = (y - 128) * 1.12 + 128;
    }
  } else if (id === 'antigua') {
    for (let k = 0; k < n; k += 4) {
      const r = d[k], g = d[k + 1], b = d[k + 2];
      // sepia, then a little towards old paper
      d[k] = 0.88 * Math.min(255, 0.393 * r + 0.769 * g + 0.189 * b) + 0.12 * 255;
      d[k + 1] = 0.88 * Math.min(255, 0.349 * r + 0.686 * g + 0.168 * b) + 0.12 * 240;
      d[k + 2] = 0.88 * Math.min(255, 0.272 * r + 0.534 * g + 0.131 * b) + 0.12 * 214;
    }
  } else if (id === 'vivo') {
    for (let k = 0; k < n; k += 4) {
      const y = 0.2126 * d[k] + 0.7152 * d[k + 1] + 0.0722 * d[k + 2];
      for (let c = 0; c < 3; c++) d[k + c] = (y + (d[k + c] - y) * 1.6 - 128) * 1.06 + 128;
    }
  } else if (id === 'frio') {
    for (let k = 0; k < n; k += 4) { d[k] = d[k] * 0.88; d[k + 1] = d[k + 1] * 0.98 + 4; d[k + 2] = d[k + 2] * 1.06 + 18; }
  } else if (id === 'sol') {
    for (let k = 0; k < n; k += 4) { d[k] = d[k] * 1.06 + 16; d[k + 1] = d[k + 1] * 1.02 + 6; d[k + 2] = d[k + 2] * 0.84; }
  } else if (id === 'comic') {
    comic(out);
  }
  return out;
}

/** Comic: strong colours in a few flat steps, and black ink where the photo has its edges. */
function comic(img) {
  const { width: w, height: h, data: d } = img;
  const L = blur(luma(img), w, h, Math.max(1, Math.max(w, h) / 900));
  const n = w * h;
  const mag = new Float32Array(n);
  let max = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const gx = L[i - w + 1] + 2 * L[i + 1] + L[i + w + 1] - L[i - w - 1] - 2 * L[i - 1] - L[i + w - 1];
      const gy = L[i + w - 1] + 2 * L[i + w] + L[i + w + 1] - L[i - w - 1] - 2 * L[i - w] - L[i - w + 1];
      const m = Math.hypot(gx, gy);
      mag[i] = m;
      if (m > max) max = m;
    }
  }
  const t = Math.max(0.18, quantile(mag, 0.1, max));
  for (let i = 0, k = 0; i < n; i++, k += 4) {
    const y = 0.2126 * d[k] + 0.7152 * d[k + 1] + 0.0722 * d[k + 2];
    for (let c = 0; c < 3; c++) {
      const v = Math.max(0, Math.min(255, y + (d[k + c] - y) * 1.4));
      d[k + c] = Math.round((v / 255) * 4) * (255 / 4);
    }
    const ink = Math.max(0, Math.min(1, (mag[i] - t) / t));
    if (ink > 0) for (let c = 0; c < 3; c++) d[k + c] = d[k + c] * (1 - ink) + 28 * ink;
  }
}

/** The value above which a share `q` of the (non-negative) values lie, from a histogram up to `max`. */
function quantile(values, q, max) {
  if (!(max > 0)) return 0;
  const bins = 1024, hist = new Uint32Array(bins);
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v > 0) hist[Math.min(bins - 1, Math.floor((v / max) * bins))]++;
  }
  let need = Math.max(1, Math.round(values.length * q));
  for (let b = bins - 1; b >= 0; b--) {
    need -= hist[b];
    if (need <= 0) return (b / bins) * max;
  }
  return 0;
}

// ---------- a page to colour in ----------
/**
 * A colouring page from a photo, as a child's colouring book has it: a few big closed spaces, each a thick line round
 * it. The photo is made small and soft (texture such as grass goes), its colours are grouped into a few (k-means, the
 * groups closer than a step taken as one), touching pixels of a group are a space, spaces smaller than `minShare` of the
 * picture join the neighbour they touch most, and the borders between spaces are the lines (closed by construction, so
 * a fill stays inside). Returns { width, height, alpha, mask } at the photo's size: `alpha` the ink of each pixel (0
 * white … 255 black, soft edges), `mask` 1 where a pixel is line (a wall for rellenar()).
 */
export function paraColorear(img, { side = 360, k = 5, minShare = 0.01, light = 0.5, soft: softness = 120, smooth = 2 } = {}) {
  const { width: W, height: H } = img;
  const small = shrink(img, side);
  const { width: w, height: h } = small;
  const n = w * h;
  const soft = Math.max(1, Math.max(w, h) / softness);
  const ch = [0, 1, 2].map((c) => {
    const a = new Float32Array(n);
    for (let i = 0; i < n; i++) a[i] = small.data[i * 4 + c];
    return blur(a, w, h, soft);
  });
  // where colours are compared: two colour axes, and lightness at less weight (a shadow is not a new thing to colour)
  const F = [new Float32Array(n), new Float32Array(n), new Float32Array(n)];
  for (let i = 0; i < n; i++) {
    const r = ch[0][i], g = ch[1][i], b = ch[2][i];
    F[0][i] = (0.299 * r + 0.587 * g + 0.114 * b) * light;
    F[1][i] = (r - g) * 0.55;
    F[2][i] = ((r + g) / 2 - b) * 0.45;
  }
  let group = kmeans(F, n, k);
  for (let p = 0; p < smooth; p++) group = majority(group, w, h, 2);
  // the spaces: touching pixels of one group
  const region = new Int32Array(n).fill(-1);
  const sizes = [];
  const stack = [];
  for (let s = 0; s < n; s++) {
    if (region[s] !== -1) continue;
    const id = sizes.length, gr = group[s];
    let size = 0;
    region[s] = id;
    stack.push(s);
    while (stack.length) {
      const i = stack.pop();
      size++;
      const x = i % w;
      if (x > 0 && region[i - 1] === -1 && group[i - 1] === gr) { region[i - 1] = id; stack.push(i - 1); }
      if (x < w - 1 && region[i + 1] === -1 && group[i + 1] === gr) { region[i + 1] = id; stack.push(i + 1); }
      if (i >= w && region[i - w] === -1 && group[i - w] === gr) { region[i - w] = id; stack.push(i - w); }
      if (i < n - w && region[i + w] === -1 && group[i + w] === gr) { region[i + w] = id; stack.push(i + w); }
    }
    sizes.push(size);
  }
  // small spaces join the neighbour they share most border with, until none is left (or nothing changes)
  const parent = Int32Array.from(sizes, (_, i) => i);
  const root = (a) => { while (parent[a] !== a) { parent[a] = parent[parent[a]]; a = parent[a]; } return a; };
  const min = Math.max(4, Math.round(n * minShare));
  for (let pass = 0; pass < 8; pass++) {
    const size = new Map();
    for (let i = 0; i < n; i++) { const r = root(region[i]); size.set(r, (size.get(r) || 0) + 1); }
    const touch = new Map(); // small root → Map(neighbour root → shared border)
    const note = (a, b) => {
      if (size.get(a) >= min) return;
      let m = touch.get(a);
      if (!m) touch.set(a, (m = new Map()));
      m.set(b, (m.get(b) || 0) + 1);
    };
    for (let i = 0; i < n; i++) {
      const a = root(region[i]);
      if (i % w < w - 1) { const b = root(region[i + 1]); if (a !== b) { note(a, b); note(b, a); } }
      if (i < n - w) { const b = root(region[i + w]); if (a !== b) { note(a, b); note(b, a); } }
    }
    if (!touch.size) break;
    // smallest first, each into its most-touched neighbour (which may itself have joined another this pass)
    for (const a of [...touch.keys()].sort((x, y) => size.get(x) - size.get(y))) {
      let best = -1, most = 0;
      for (const [b, c] of touch.get(a)) if (c > most) { most = c; best = b; }
      const ra = root(a), rb = root(best);
      if (best >= 0 && ra !== rb) parent[ra] = rb;
    }
  }
  // the borders, one pixel on the small picture
  const edge = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const a = root(region[i]);
    if ((i % w < w - 1 && root(region[i + 1]) !== a) || (i < n - w && root(region[i + w]) !== a)) edge[i] = 1;
  }
  // up to the photo's size, smooth, and thick enough for a finger
  const big = blur(grow(edge, w, h, W, H), W, H, Math.max(0.8, W / w / 2));
  let alpha = new Uint8ClampedArray(W * H);
  for (let i = 0; i < W * H; i++) {
    const v = (big[i] - 0.12) / 0.18;
    alpha[i] = v <= 0 ? 0 : v >= 1 ? 255 : v * 255;
  }
  const r = Math.round(Math.max(W, H) / 400);
  if (r > 0) alpha = dilate(alpha, W, H, r);
  const mask = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) mask[i] = alpha[i] >= 128 ? 1 : 0;
  return { width: W, height: H, alpha, mask };
}

/**
 * A colouring page from a picture that already is one (the Central's 'colorear': black lines on white). The dark is
 * the ink, with a soft edge; specks of ink too small to be a line go; the walls a fill stops at are the ink grown by a
 * pixel, so a hair-thin gap in a line does not let a colour out. Returns { width, height, alpha, mask } as
 * paraColorear(), or null when the picture is not a page (in colour, almost no ink, or ink almost everywhere), for the
 * caller to make one from the photo instead.
 */
export function lineasDe(img, { dark = 0.45, light = 0.8, speck = 0.00006, minInk = 0.004, maxInk = 0.45, maxColour = 0.08 } = {}) {
  const { width: W, height: H } = img;
  const n = W * H;
  // a page has no colour: a picture painted in colours (the model did not draw a page) is not one
  let coloured = 0;
  for (let k = 0; k < n * 4; k += 4) {
    const d = img.data;
    if (Math.max(d[k], d[k + 1], d[k + 2]) - Math.min(d[k], d[k + 1], d[k + 2]) > 48) coloured++;
  }
  if (coloured > n * maxColour) return null;
  const L = luma(img);
  let alpha = new Uint8ClampedArray(n);
  for (let i = 0; i < n; i++) {
    const v = (light - L[i]) / (light - dark);
    alpha[i] = v <= 0 ? 0 : v >= 1 ? 255 : v * 255;
  }
  // specks: groups of ink pixels (8-connected) smaller than `speck` of the page
  const ink = new Uint8Array(n);
  for (let i = 0; i < n; i++) ink[i] = alpha[i] >= 96 ? 1 : 0;
  const min = Math.max(6, Math.round(n * speck));
  const seen = new Uint8Array(n);
  const stack = [], group = [];
  for (let s = 0; s < n; s++) {
    if (!ink[s] || seen[s]) continue;
    group.length = 0;
    stack.push(s);
    seen[s] = 1;
    while (stack.length) {
      const i = stack.pop();
      group.push(i);
      const x = i % W, y = (i - x) / W;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= H) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= W) continue;
          const j = yy * W + xx;
          if (ink[j] && !seen[j]) { seen[j] = 1; stack.push(j); }
        }
      }
    }
    if (group.length < min) for (const i of group) { ink[i] = 0; alpha[i] = 0; }
  }
  let count = 0;
  for (let i = 0; i < n; i++) count += alpha[i] >= 128 ? 1 : 0;
  if (count < n * minInk || count > n * maxInk) return null;
  const r = Math.max(1, Math.round(Math.max(W, H) / 1024));
  const walls = dilate(alpha, W, H, r);
  const mask = new Uint8Array(n);
  for (let i = 0; i < n; i++) mask[i] = walls[i] >= 128 ? 1 : 0;
  alpha = dilate(alpha, W, H, Math.max(0, r - 1));
  return { width: W, height: H, alpha, mask };
}

/** Each pixel's group made the most common one within `r` pixels: ragged borders round, lone pixels gone. */
function majority(group, w, h, r) {
  const out = new Uint8Array(group.length);
  const count = new Uint16Array(256);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let best = group[y * w + x], most = 0;
      const seen = [];
      for (let yy = Math.max(0, y - r); yy <= Math.min(h - 1, y + r); yy++) {
        for (let xx = Math.max(0, x - r); xx <= Math.min(w - 1, x + r); xx++) {
          const g = group[yy * w + xx];
          if (!count[g]) seen.push(g);
          if (++count[g] > most) { most = count[g]; best = g; }
        }
      }
      for (const g of seen) count[g] = 0;
      out[y * w + x] = best;
    }
  }
  return out;
}

/** The picture no larger than `side` on its longer side, each new pixel the average of those it covers. */
function shrink(img, side) {
  const { width: W, height: H, data } = img;
  const s = Math.min(1, side / Math.max(W, H));
  if (s === 1) return img;
  const w = Math.max(1, Math.round(W * s)), h = Math.max(1, Math.round(H * s));
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor((y * H) / h), y1 = Math.max(y0 + 1, Math.floor(((y + 1) * H) / h));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor((x * W) / w), x1 = Math.max(x0 + 1, Math.floor(((x + 1) * W) / w));
      let r = 0, g = 0, b = 0, c = 0;
      for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) { const k = (yy * W + xx) * 4; r += data[k]; g += data[k + 1]; b += data[k + 2]; c++; }
      const o = (y * w + x) * 4;
      out[o] = r / c; out[o + 1] = g / c; out[o + 2] = b / c; out[o + 3] = 255;
    }
  }
  return { width: w, height: h, data: out };
}

/** A small picture (one value a pixel) made `W` × `H`, each pixel interpolated between its four nearest. */
function grow(src, w, h, W, H) {
  const out = new Float32Array(W * H);
  for (let Y = 0; Y < H; Y++) {
    const fy = Math.max(0, Math.min(h - 1, ((Y + 0.5) * h) / H - 0.5));
    const y0 = Math.floor(fy), y1 = Math.min(h - 1, y0 + 1), ty = fy - y0;
    for (let X = 0; X < W; X++) {
      const fx = Math.max(0, Math.min(w - 1, ((X + 0.5) * w) / W - 0.5));
      const x0 = Math.floor(fx), x1 = Math.min(w - 1, x0 + 1), tx = fx - x0;
      const a = src[y0 * w + x0] * (1 - tx) + src[y0 * w + x1] * tx;
      const b = src[y1 * w + x0] * (1 - tx) + src[y1 * w + x1] * tx;
      out[Y * W + X] = a * (1 - ty) + b * ty;
    }
  }
  return out;
}

/** Each pixel's group of colour (0…k-1): k-means from far-apart starts (the same every time), groups whose colours are
 *  closer than a small step taken as one, so a flat photo or plain noise is a single group. */
function kmeans(F, n, k, iters = 8, step = 14) {
  const dims = F.length;
  const at = (i) => F.map((f) => f[i]);
  const d2 = (p, c) => { let s = 0; for (let j = 0; j < dims; j++) { const v = p[j] - c[j]; s += v * v; } return s; };
  const stride = Math.max(1, Math.floor(n / 4000));
  // starts: the middle lightness, then each time the pixel farthest from every start so far
  let sum = 0;
  for (let i = 0; i < n; i++) sum += F[0][i];
  let first = 0, bestD = Infinity;
  for (let i = 0; i < n; i += stride) { const d = Math.abs(F[0][i] - sum / n); if (d < bestD) { bestD = d; first = i; } }
  const C = [at(first)];
  while (C.length < k) {
    let far = -1, farD = -1;
    for (let i = 0; i < n; i += stride) {
      const p = at(i);
      let m = Infinity;
      for (const c of C) m = Math.min(m, d2(p, c));
      if (m > farD) { farD = m; far = i; }
    }
    if (farD < step * step) break; // nothing far from the starts: fewer groups
    C.push(at(far));
  }
  const group = new Uint8Array(n);
  const p = new Float32Array(dims);
  for (let it = 0; it < iters; it++) {
    const acc = C.map(() => new Float64Array(dims + 1));
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < dims; j++) p[j] = F[j][i];
      let best = 0, bd = Infinity;
      for (let c = 0; c < C.length; c++) { const d = d2(p, C[c]); if (d < bd) { bd = d; best = c; } }
      group[i] = best;
      const a = acc[best];
      for (let j = 0; j < dims; j++) a[j] += p[j];
      a[dims]++;
    }
    for (let c = 0; c < C.length; c++) if (acc[c][dims]) for (let j = 0; j < dims; j++) C[c][j] = acc[c][j] / acc[c][dims];
  }
  // groups closer than a step are one
  const same = C.map((_, i) => i);
  for (let a = 0; a < C.length; a++) for (let b = 0; b < a; b++) if (same[b] === b && d2(C[a], C[b]) < step * step) { same[a] = same[b]; break; }
  for (let i = 0; i < n; i++) group[i] = same[group[i]];
  return group;
}

/** The largest value within `r` pixels (a square), so lines grow `r` pixels on each side. */
function dilate(src, W, H, r) {
  const tmp = new Uint8ClampedArray(src.length), out = new Uint8ClampedArray(src.length);
  for (let y = 0; y < H; y++) {
    const row = y * W;
    for (let x = 0; x < W; x++) {
      let m = 0;
      for (let k = Math.max(0, x - r), e = Math.min(W - 1, x + r); k <= e; k++) if (src[row + k] > m) m = src[row + k];
      tmp[row + x] = m;
    }
  }
  for (let x = 0; x < W; x++) {
    for (let y = 0; y < H; y++) {
      let m = 0;
      for (let k = Math.max(0, y - r), e = Math.min(H - 1, y + r); k <= e; k++) if (tmp[k * W + x] > m) m = tmp[k * W + x];
      out[y * W + x] = m;
    }
  }
  return out;
}

/**
 * Fill the space of the page around (x, y) (the pixels that are not line, joined to it) with `rgb`, in `color` (the
 * RGBA of the page's colour layer, under the lines). The line pixels at its edge are filled too, so no white seam shows
 * under the soft edge of a line. Returns how many pixels of the space were filled: 0 on a line.
 */
export function rellenar(color, mask, W, H, x, y, [r, g, b]) {
  x = Math.floor(x);
  y = Math.floor(y);
  if (x < 0 || y < 0 || x >= W || y >= H || mask[y * W + x]) return 0;
  const seen = new Uint8Array(W * H);
  const set = (i) => { const k = i * 4; color[k] = r; color[k + 1] = g; color[k + 2] = b; color[k + 3] = 255; };
  const stack = [x, y];
  let count = 0;
  while (stack.length) {
    const sy = stack.pop(), sx = stack.pop();
    const row = sy * W;
    if (seen[row + sx] || mask[row + sx]) continue;
    let lx = sx, rx = sx;
    while (lx > 0 && !mask[row + lx - 1] && !seen[row + lx - 1]) lx--;
    while (rx < W - 1 && !mask[row + rx + 1] && !seen[row + rx + 1]) rx++;
    for (let i = lx; i <= rx; i++) { seen[row + i] = 1; set(row + i); }
    count += rx - lx + 1;
    if (lx > 0 && mask[row + lx - 1]) set(row + lx - 1);
    if (rx < W - 1 && mask[row + rx + 1]) set(row + rx + 1);
    for (const ny of [sy - 1, sy + 1]) {
      if (ny < 0 || ny >= H) continue;
      const nrow = ny * W;
      let run = false;
      for (let i = lx; i <= rx; i++) {
        if (mask[nrow + i]) { set(nrow + i); run = false; continue; }
        if (seen[nrow + i]) { run = false; continue; }
        if (!run) { stack.push(i, ny); run = true; }
      }
    }
  }
  return count;
}
