// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
// Elffuss Runtime · las piezas de Qwen4 (qwen4exp) que no tiene ningún otro modelo.
// ─────────────────────────────────────────────────────────────────────────────
// El esqueleto es el de qwen35 (GDN en tres de cada cuatro capas, atención con
// puerta), y eso lo pone model.js. Aquí va lo nuevo:
//
//   HIPERCONEXIONES. El residual no es un vector por token sino `hc` copias
//   (4 × 2048). No hay normas de entrada: antes de cada bloque, una norma por
//   copia, una proyección de rango bajo y una media con puerta sigmoide dan la
//   entrada del bloque; al salir, cada copia suma la salida con su propio peso,
//   2·sigmoid(inyección). La cabeza hace lo mismo sin inyección.
//
//   EXPERTOS. 256 expertos, 8 por token, más uno compartido con su propia
//   puerta. Enrutado: softmax, los 8 mayores y renormalizados a suma 1.
//
//   PLE (engram). En una capa, 16 filas de 128 de una tabla de 20.500 millones
//   de valores, elegidas por un hash de los bigramas y trigramas del token. La
//   tabla NO sube al dispositivo: se buscan las filas fuera (ver engram.js) y aquí
//   llega solo el vector de 2048 por token.
//
// La referencia es el modelo qwen4exp de llama.cpp; los nombres de los
// pasos son los suyos, para poder comparar nodo a nodo con su volcado.
//
// Licencia: código propio, Apache-2.0 (ver SPDX arriba y LICENSE). Sin dependencias externas.
import { quantInfo, HELPERS } from './kernels.wgsl.js';

const WG = 256;

// ── Kernels de fila ─────────────────────────────────────────────────────────

// Norma RMS por grupos: cada fila de `ne0` se normaliza sola, y el peso es de
// `grupos · ne0` (uno distinto por copia del residual). El conversor ya guarda
// el peso como (1 + w): aquí solo se multiplica.
function normaGruposShader() {
  return /* wgsl */`
struct P { ne0 : u32, rows : u32, eps : f32, grupos : u32 };
@group(0) @binding(0) var<storage, read>       src : array<f32>;
@group(0) @binding(1) var<storage, read>       w   : array<f32>;
@group(0) @binding(2) var<storage, read_write> dst : array<f32>;
@group(0) @binding(3) var<uniform>             p   : P;
var<workgroup> red : array<f32, ${WG}>;
@compute @workgroup_size(${WG})
fn main(@builtin(workgroup_id) wid : vec3<u32>, @builtin(local_invocation_id) lid : vec3<u32>) {
  let row = wid.x + wid.y * 65535u;
  if (row >= p.rows) { return; }
  let base = row * p.ne0;
  var acc = 0.0;
  for (var c = lid.x; c < p.ne0; c = c + ${WG}u) { let x = src[base + c]; acc = acc + x * x; }
  red[lid.x] = acc;
  workgroupBarrier();
  for (var s = ${WG >> 1}u; s > 0u; s = s >> 1u) {
    if (lid.x < s) { red[lid.x] = red[lid.x] + red[lid.x + s]; }
    workgroupBarrier();
  }
  let esc = inverseSqrt(red[0] / f32(p.ne0) + p.eps);
  let wb = (row % p.grupos) * p.ne0;
  for (var c = lid.x; c < p.ne0; c = c + ${WG}u) { dst[base + c] = src[base + c] * esc * w[wb + c]; }
}`;
}

// La salida de `hc_*_down_inject` es [T][bajo + hc]: las `bajo` primeras filas
// van a silu(·/hc) y las `hc` últimas son la inyección, también /hc. Sin
// inyección (la cabeza) `ancho == bajo`.
function hcPartirShader() {
  return /* wgsl */`
struct P { n : u32, ancho : u32, bajo : u32, hc : u32, inv : f32, pad0 : u32, pad1 : u32, pad2 : u32 };
@group(0) @binding(0) var<storage, read>       li  : array<f32>;
@group(0) @binding(1) var<storage, read_write> lo  : array<f32>;
@group(0) @binding(2) var<storage, read_write> inj : array<f32>;
@group(0) @binding(3) var<uniform>             p   : P;
@compute @workgroup_size(${WG})
fn main(@builtin(global_invocation_id) gid : vec3<u32>, @builtin(num_workgroups) nw : vec3<u32>) {
  let i = gid.x + gid.y * nw.x * ${WG}u;
  if (i >= p.n) { return; }
  let t = i / p.ancho;
  let j = i % p.ancho;
  let v = li[i] * p.inv;
  if (j < p.bajo) { lo[t * p.bajo + j] = v / (1.0 + exp(-v)); }
  else { inj[t * p.hc + (j - p.bajo)] = v; }
}`;
}

// mezcla[t][c] = (1/hc) Σ_s xn[t][s][c] · sigmoid(puerta[t][s][c])
function hcMezclaShader() {
  return /* wgsl */`
struct P { n : u32, e : u32, hc : u32, pad : u32 };
@group(0) @binding(0) var<storage, read>       xn   : array<f32>;
@group(0) @binding(1) var<storage, read>       gate : array<f32>;
@group(0) @binding(2) var<storage, read_write> dst  : array<f32>;
@group(0) @binding(3) var<uniform>             p    : P;
@compute @workgroup_size(${WG})
fn main(@builtin(global_invocation_id) gid : vec3<u32>, @builtin(num_workgroups) nw : vec3<u32>) {
  let i = gid.x + gid.y * nw.x * ${WG}u;
  if (i >= p.n) { return; }
  let t = i / p.e;
  let c = i % p.e;
  var acc = 0.0;
  for (var s = 0u; s < p.hc; s = s + 1u) {
    let k = (t * p.hc + s) * p.e + c;
    acc = acc + xn[k] / (1.0 + exp(-gate[k]));
  }
  dst[i] = acc / f32(p.hc);
}`;
}

// res[t][s][c] += 2·sigmoid(inj[t][s]) · out[t][c]   (en sitio)
// El 2·sigmoid centra el peso en 1: con inyección cero es la suma residual.
function hcSumarShader() {
  return /* wgsl */`
struct P { n : u32, e : u32, hc : u32, pad : u32 };
@group(0) @binding(0) var<storage, read_write> res : array<f32>;
@group(0) @binding(1) var<storage, read>       o   : array<f32>;
@group(0) @binding(2) var<storage, read>       inj : array<f32>;
@group(0) @binding(3) var<uniform>             p   : P;
@compute @workgroup_size(${WG})
fn main(@builtin(global_invocation_id) gid : vec3<u32>, @builtin(num_workgroups) nw : vec3<u32>) {
  let i = gid.x + gid.y * nw.x * ${WG}u;
  if (i >= p.n) { return; }
  let c = i % p.e;
  let ts = i / p.e;              // t·hc + s
  let t = ts / p.hc;
  let w = 2.0 / (1.0 + exp(-inj[ts]));
  res[i] = res[i] + w * o[t * p.e + c];
}`;
}

// Las hc copias iniciales del residual: el embedding repetido.
function hcRepetirShader() {
  return /* wgsl */`
struct P { n : u32, e : u32, hc : u32, pad : u32 };
@group(0) @binding(0) var<storage, read>       x   : array<f32>;
@group(0) @binding(1) var<storage, read_write> res : array<f32>;
@group(0) @binding(2) var<uniform>             p   : P;
@compute @workgroup_size(${WG})
fn main(@builtin(global_invocation_id) gid : vec3<u32>, @builtin(num_workgroups) nw : vec3<u32>) {
  let i = gid.x + gid.y * nw.x * ${WG}u;
  if (i >= p.n) { return; }
  let c = i % p.e;
  let t = i / (p.e * p.hc);
  res[i] = x[t * p.e + c];
}`;
}

// ── Enrutado ────────────────────────────────────────────────────────────────
// Un workgroup por token, un hilo por experto (256). softmax → los `k` mayores
// por argmax repetido (empate: el índice menor) → pesos renormalizados a suma 1,
// con la suma acotada por abajo como en llama.cpp. Salen en orden decreciente,
// que es el orden en que la referencia suma los expertos.
function enrutadorShader(nExp, k) {
  if (nExp > 1024 || (nExp & (nExp - 1)) !== 0) throw new Error(`enrutador: ${nExp} expertos no es potencia de dos ≤ 1024`);
  return /* wgsl */`
struct P { tokens : u32, pad0 : u32, pad1 : u32, pad2 : u32 };
@group(0) @binding(0) var<storage, read>       logits : array<f32>;
@group(0) @binding(1) var<storage, read_write> ids    : array<u32>;
@group(0) @binding(2) var<storage, read_write> pesos  : array<f32>;
@group(0) @binding(3) var<uniform>             p      : P;
var<workgroup> rv : array<f32, ${nExp}>;
var<workgroup> ri : array<u32, ${nExp}>;
var<workgroup> elegidos : array<f32, ${k}>;
@compute @workgroup_size(${nExp})
fn main(@builtin(workgroup_id) wid : vec3<u32>, @builtin(local_invocation_id) lid : vec3<u32>) {
  let t = wid.x + wid.y * 65535u;
  if (t >= p.tokens) { return; }
  let e = lid.x;
  let l = logits[t * ${nExp}u + e];
  // máximo
  rv[e] = l;
  workgroupBarrier();
  for (var s = ${nExp >> 1}u; s > 0u; s = s >> 1u) {
    if (e < s) { rv[e] = max(rv[e], rv[e + s]); }
    workgroupBarrier();
  }
  let m = rv[0];
  workgroupBarrier();
  let ex = exp(l - m);
  rv[e] = ex;
  workgroupBarrier();
  for (var s = ${nExp >> 1}u; s > 0u; s = s >> 1u) {
    if (e < s) { rv[e] = rv[e] + rv[e + s]; }
    workgroupBarrier();
  }
  let suma = rv[0];
  workgroupBarrier();
  var prob = ex / suma;
  var vivo = true;
  for (var j = 0u; j < ${k}u; j = j + 1u) {
    rv[e] = select(-1.0, prob, vivo);
    ri[e] = e;
    workgroupBarrier();
    for (var s = ${nExp >> 1}u; s > 0u; s = s >> 1u) {
      if (e < s) {
        let a = rv[e]; let b = rv[e + s];
        if (b > a || (b == a && ri[e + s] < ri[e])) { rv[e] = b; ri[e] = ri[e + s]; }
      }
      workgroupBarrier();
    }
    let gan = ri[0];
    if (e == 0u) { ids[t * ${k}u + j] = gan; elegidos[j] = rv[0]; }
    if (e == gan) { vivo = false; }
    workgroupBarrier();
  }
  if (e == 0u) {
    var tot = 0.0;
    for (var j = 0u; j < ${k}u; j = j + 1u) { tot = tot + elegidos[j]; }
    tot = max(tot, 6.103515625e-5);
    for (var j = 0u; j < ${k}u; j = j + 1u) { pesos[t * ${k}u + j] = elegidos[j] / tot; }
  }
}`;
}

// ── Matmul por experto (mul_mat_id) ─────────────────────────────────────────
// Una «pareja» es (token, ranura): T·k parejas, cada una con su experto. Cada
// pareja es un matvec contra la losa de ese experto, que en GGUF va contigua:
// el experto e empieza en e · filas · bloquesPorFila bloques.
//   `xPorPareja` 0: la entrada es la fila del TOKEN (gate y up leen la mezcla);
//                1: la entrada es la fila de la PAREJA (down lee su SwiGLU).
// L carriles por fila (potencia de dos ≤ 8) y 64/L filas por workgroup: con
// bloques de 256 y E=2048 son 8 bloques por fila y cada carril se come uno.
// Reutiliza los descodificadores de bloque de kernels.wgsl.js tal cual: los
// mismos que valida la prueba de cuantización contra la CPU.
function matmulIdShader(type, L) {
  const d = quantInfo(type);
  const R = 64 / L;
  const emit = (idx, val) => `            acc = acc + (${val}) * x[xb + k0 + (${idx})];`;
  return /* wgsl */`
struct P { rows : u32, k : u32, bpr : u32, parejas : u32,
           nUsados : u32, xPorPareja : u32, bloquesFila : u32, pad : u32 };
@group(0) @binding(0) var<storage, read>       w   : array<u32>;
@group(0) @binding(1) var<storage, read>       x   : array<f32>;
@group(0) @binding(2) var<storage, read>       ids : array<u32>;
@group(0) @binding(3) var<storage, read_write> y   : array<f32>;
@group(0) @binding(4) var<uniform>             params : P;
${d.table ? '@group(0) @binding(5) var<storage, read> tbl : array<u32>;' : ''}
${HELPERS}${d.helpers}
var<workgroup> part : array<f32, 64>;
@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) wid : vec3<u32>, @builtin(local_invocation_id) lid : vec3<u32>) {
  let g = wid.x + wid.y * 65535u;
  let bloqueFilas = g % params.bloquesFila;
  let pareja = g / params.bloquesFila;
  let carril = lid.x % ${L}u;
  let row = bloqueFilas * ${R}u + lid.x / ${L}u;
  var acc = 0.0;
  if (pareja < params.parejas && row < params.rows) {
    let ex = ids[pareja];
    let xb = select(pareja / params.nUsados, pareja, params.xPorPareja == 1u) * params.k;
    let base = (ex * params.rows + row) * params.bpr;
    for (var b = carril; b < params.bpr; b = b + ${L}u) {
      let blk = (base + b) * ${d.blockBytes}u;
      let k0 = b * ${d.blockElems}u;
      {${d.decode(emit)}
      }
    }
  }
  part[lid.x] = acc;
  workgroupBarrier();
  if (carril == 0u && pareja < params.parejas && row < params.rows) {
    var tot = 0.0;
    for (var c = 0u; c < ${L}u; c = c + 1u) { tot = tot + part[lid.x + c]; }
    y[pareja * params.rows + row] = tot;
  }
}`;
}

// sal[t][c] = Σ_j pesos[t][j] · abajo[t·k + j][c] + sigmoid(gc[t]) · comp[t][c]
function moeSumaShader(k) {
  return /* wgsl */`
struct P { n : u32, e : u32, pad0 : u32, pad1 : u32 };
@group(0) @binding(0) var<storage, read>       abajo : array<f32>;
@group(0) @binding(1) var<storage, read>       pesos : array<f32>;
@group(0) @binding(2) var<storage, read>       comp  : array<f32>;
@group(0) @binding(3) var<storage, read>       gc    : array<f32>;
@group(0) @binding(4) var<storage, read_write> sal   : array<f32>;
@group(0) @binding(5) var<uniform>             p     : P;
@compute @workgroup_size(${WG})
fn main(@builtin(global_invocation_id) gid : vec3<u32>, @builtin(num_workgroups) nw : vec3<u32>) {
  let i = gid.x + gid.y * nw.x * ${WG}u;
  if (i >= p.n) { return; }
  let t = i / p.e;
  let c = i % p.e;
  var acc = 0.0;
  for (var j = 0u; j < ${k}u; j = j + 1u) {
    acc = acc + pesos[t * ${k}u + j] * abajo[(t * ${k}u + j) * p.e + c];
  }
  sal[i] = acc + comp[i] / (1.0 + exp(-gc[t]));
}`;
}

// ── PLE ─────────────────────────────────────────────────────────────────────
// Puerta por copia: s = <norm(clave)_s, norm(consulta)_s> / sqrt(E), y
// puerta = sigmoid(signo(s) · sqrt(max(|s|, 1e-6))). Un workgroup por (t, s).
function plePuertaShader() {
  return /* wgsl */`
struct P { filas : u32, e : u32, pad0 : u32, pad1 : u32 };
@group(0) @binding(0) var<storage, read>       kn : array<f32>;
@group(0) @binding(1) var<storage, read>       qn : array<f32>;
@group(0) @binding(2) var<storage, read_write> pu : array<f32>;
@group(0) @binding(3) var<uniform>             p  : P;
var<workgroup> red : array<f32, ${WG}>;
@compute @workgroup_size(${WG})
fn main(@builtin(workgroup_id) wid : vec3<u32>, @builtin(local_invocation_id) lid : vec3<u32>) {
  let f = wid.x + wid.y * 65535u;
  if (f >= p.filas) { return; }
  var acc = 0.0;
  for (var c = lid.x; c < p.e; c = c + ${WG}u) { acc = acc + kn[f * p.e + c] * qn[f * p.e + c]; }
  red[lid.x] = acc;
  workgroupBarrier();
  for (var s = ${WG >> 1}u; s > 0u; s = s >> 1u) {
    if (lid.x < s) { red[lid.x] = red[lid.x] + red[lid.x + s]; }
    workgroupBarrier();
  }
  if (lid.x == 0u) {
    let sc = red[0] / sqrt(f32(p.e));
    let g = sign(sc) * sqrt(max(abs(sc), 1e-6));
    pu[f] = 1.0 / (1.0 + exp(-g));
  }
}`;
}

// valor con puerta: gv[t][s][c] = valor[t][c] · puerta[t][s]
function pleValorShader() {
  return /* wgsl */`
struct P { n : u32, e : u32, hc : u32, pad : u32 };
@group(0) @binding(0) var<storage, read>       v  : array<f32>;
@group(0) @binding(1) var<storage, read>       pu : array<f32>;
@group(0) @binding(2) var<storage, read_write> gv : array<f32>;
@group(0) @binding(3) var<uniform>             p  : P;
@compute @workgroup_size(${WG})
fn main(@builtin(global_invocation_id) gid : vec3<u32>, @builtin(num_workgroups) nw : vec3<u32>) {
  let i = gid.x + gid.y * nw.x * ${WG}u;
  if (i >= p.n) { return; }
  let c = i % p.e;
  let ts = i / p.e;
  let t = ts / p.hc;
  gv[i] = v[t * p.e + c] * pu[ts];
}`;
}

// Ventana de la convolución: [hist + T][canales], las `hist` filas del estado
// y después las T de esta pasada. Y la operación contraria: guardar las
// últimas `hist` filas de la ventana como estado nuevo.
// Dos shaders y no uno con un interruptor: con `layout: 'auto'` un binding que
// el código no toca desaparece del layout, y el bind group que lo nombra deja
// de valer sin un error claro.
function pleVentanaShader() {
  return /* wgsl */`
struct P { canales : u32, tokens : u32, hist : u32, pad : u32 };
@group(0) @binding(0) var<storage, read>       st  : array<f32>;
@group(0) @binding(1) var<storage, read>       x   : array<f32>;
@group(0) @binding(2) var<storage, read_write> win : array<f32>;
@group(0) @binding(3) var<uniform>             p   : P;
@compute @workgroup_size(${WG})
fn main(@builtin(global_invocation_id) gid : vec3<u32>, @builtin(num_workgroups) nw : vec3<u32>) {
  let i = gid.x + gid.y * nw.x * ${WG}u;
  if (i >= (p.hist + p.tokens) * p.canales) { return; }
  let f = i / p.canales;
  if (f < p.hist) { win[i] = st[i]; } else { win[i] = x[i - p.hist * p.canales]; }
}`;
}
function pleGuardarShader() {
  return /* wgsl */`
struct P { canales : u32, tokens : u32, hist : u32, pad : u32 };
@group(0) @binding(0) var<storage, read>       win : array<f32>;
@group(0) @binding(1) var<storage, read_write> st  : array<f32>;
@group(0) @binding(2) var<uniform>             p   : P;
@compute @workgroup_size(${WG})
fn main(@builtin(global_invocation_id) gid : vec3<u32>, @builtin(num_workgroups) nw : vec3<u32>) {
  let i = gid.x + gid.y * nw.x * ${WG}u;
  if (i >= p.hist * p.canales) { return; }
  st[i] = win[p.tokens * p.canales + i];
}`;
}

// Convolución causal por canal, dilatada:
//   y[t][c] = silu( Σ_k w[c][k] · win[hist + t − (K−1−k)·dil][c] )
// y se suma al residual junto con el valor con puerta:
//   res[t][c] += gv[t][c] + y[t][c]
// El peso es F16 [canales][K] (K el eje rápido), dos por palabra.
function pleConvShader() {
  return /* wgsl */`
struct P { canales : u32, tokens : u32, hist : u32, kern : u32, dil : u32, pad0 : u32, pad1 : u32, pad2 : u32 };
@group(0) @binding(0) var<storage, read>       win : array<f32>;
@group(0) @binding(1) var<storage, read>       w   : array<u32>;
@group(0) @binding(2) var<storage, read>       gv  : array<f32>;
@group(0) @binding(3) var<storage, read_write> res : array<f32>;
@group(0) @binding(4) var<uniform>             p   : P;
fn peso(i : u32) -> f32 { return unpack2x16float(w[i / 2u])[i % 2u]; }
@compute @workgroup_size(${WG})
fn main(@builtin(global_invocation_id) gid : vec3<u32>, @builtin(num_workgroups) nw : vec3<u32>) {
  let i = gid.x + gid.y * nw.x * ${WG}u;
  if (i >= p.tokens * p.canales) { return; }
  let t = i / p.canales;
  let c = i % p.canales;
  var acc = 0.0;
  for (var k = 0u; k < p.kern; k = k + 1u) {
    let f = p.hist + t - (p.kern - 1u - k) * p.dil;
    acc = acc + peso(c * p.kern + k) * win[f * p.canales + c];
  }
  let y = acc / (1.0 + exp(-acc));
  res[i] = res[i] + gv[i] + y;
}`;
}

// ── Despachos ───────────────────────────────────────────────────────────────

export function createQwen4Ops(ops) {
  const { ctx } = ops;
  const pipe = ctx.pipeline;
  const despacha = (label, p, bufs, grupos) => ops.dispatchAny(label, p, bufs, grupos);
  const u32 = (a) => ctx.uniform([new Uint32Array(a)]);
  const grupos = (n) => Math.ceil(n / WG);

  return {
    // Norma RMS por grupos de filas: `rows` filas de `ne0`, peso de grupos·ne0.
    async normaGrupos(src, w, rows, ne0, grupos_, eps) {
      const p = await pipe('q4_norma_grupos', normaGruposShader());
      const dst = ctx.alloc(rows * ne0 * 4, 'q4.norma');
      const params = ctx.uniform([new Uint32Array([ne0, rows]), new Float32Array([eps]), new Uint32Array([grupos_])]);
      await despacha('q4_norma_grupos', p, [src, w, dst, params], rows);
      return dst;
    },

    async hcPartir(li, tokens, ancho, bajo, hc) {
      const p = await pipe('q4_hc_partir', hcPartirShader());
      const lo = ctx.alloc(tokens * bajo * 4, 'q4.hc.lo');
      // Sin inyección se pasa un buffer mínimo: el kernel no lo escribe.
      const inj = ctx.alloc(Math.max(16, tokens * hc * 4), 'q4.hc.inj');
      const n = tokens * ancho;
      const params = ctx.uniform([new Uint32Array([n, ancho, bajo, hc]), new Float32Array([1 / hc]),
        new Uint32Array([0, 0, 0])]);
      await despacha('q4_hc_partir', p, [li, lo, inj, params], grupos(n));
      return { lo, inj };
    },

    async hcMezcla(xn, gate, tokens, e, hc) {
      const p = await pipe('q4_hc_mezcla', hcMezclaShader());
      const dst = ctx.alloc(tokens * e * 4, 'q4.hc.mezcla');
      await despacha('q4_hc_mezcla', p, [xn, gate, dst, u32([tokens * e, e, hc, 0])], grupos(tokens * e));
      return dst;
    },

    // En sitio: res += 2·sigmoid(inj) · o.
    async hcSumar(res, o, inj, tokens, e, hc) {
      const p = await pipe('q4_hc_sumar', hcSumarShader());
      const n = tokens * hc * e;
      await despacha('q4_hc_sumar', p, [res, o, inj, u32([n, e, hc, 0])], grupos(n));
    },

    async hcRepetir(x, tokens, e, hc) {
      const p = await pipe('q4_hc_repetir', hcRepetirShader());
      const n = tokens * hc * e;
      const res = ctx.alloc(n * 4, 'q4.hc.res');
      await despacha('q4_hc_repetir', p, [x, res, u32([n, e, hc, 0])], grupos(n));
      return res;
    },

    async enrutar(logits, tokens, nExp, k) {
      const p = await pipe(`q4_enrutador_${nExp}_${k}`, enrutadorShader(nExp, k));
      const ids = ctx.alloc(tokens * k * 4, 'q4.moe.ids');
      const pesos = ctx.alloc(tokens * k * 4, 'q4.moe.pesos');
      await despacha('q4_enrutador', p, [logits, ids, pesos, u32([tokens, 0, 0, 0])], tokens);
      return { ids, pesos };
    },

    // y[pareja][fila] para `parejas` parejas; `rows` filas de `k` por experto.
    async matmulId(type, wBuf, x, ids, rows, k, parejas, nUsados, xPorPareja, tabla = null) {
      const d = quantInfo(type);
      if (k % d.blockElems !== 0) throw new Error(`matmulId ${type}: k=${k} no es múltiplo de ${d.blockElems}`);
      const bpr = k / d.blockElems;
      const L = Math.min(8, 1 << Math.floor(Math.log2(Math.max(1, bpr))));
      const R = 64 / L;
      const p = await pipe(`q4_matmul_id_${type}_${L}`, matmulIdShader(type, L));
      const y = ctx.alloc(parejas * rows * 4, 'q4.moe.y');
      const bloquesFila = Math.ceil(rows / R);
      const bufs = [wBuf, x, ids, y, u32([rows, k, bpr, parejas, nUsados, xPorPareja ? 1 : 0, bloquesFila, 0])];
      if (d.table) {
        if (!tabla) throw new Error(`matmulId ${type}: hace falta la rejilla`);
        bufs.push(tabla);
      }
      await despacha(`q4_matmul_id:${type}:r${rows}`, p, bufs, bloquesFila * parejas);
      return y;
    },

    async moeSuma(abajo, pesos, comp, gc, tokens, e, k) {
      const p = await pipe(`q4_moe_suma_${k}`, moeSumaShader(k));
      const sal = ctx.alloc(tokens * e * 4, 'q4.moe.sal');
      await despacha('q4_moe_suma', p, [abajo, pesos, comp, gc, sal, u32([tokens * e, e, 0, 0])], grupos(tokens * e));
      return sal;
    },

    async plePuerta(kn, qn, filas, e) {
      const p = await pipe('q4_ple_puerta', plePuertaShader());
      const pu = ctx.alloc(filas * 4, 'q4.ple.puerta');
      await despacha('q4_ple_puerta', p, [kn, qn, pu, u32([filas, e, 0, 0])], filas);
      return pu;
    },

    async pleValor(v, pu, tokens, e, hc) {
      const p = await pipe('q4_ple_valor', pleValorShader());
      const n = tokens * hc * e;
      const gv = ctx.alloc(n * 4, 'q4.ple.gv');
      await despacha('q4_ple_valor', p, [v, pu, gv, u32([n, e, hc, 0])], grupos(n));
      return gv;
    },

    // Convolución dilatada + suma al residual (en sitio), con su estado.
    async pleConv(normal, gv, res, estado, wConv, tokens, canales, hist, kern, dil) {
      const pv = await pipe('q4_ple_ventana', pleVentanaShader());
      const win = ctx.alloc((hist + tokens) * canales * 4, 'q4.ple.win');
      const pw = u32([canales, tokens, hist, 0]);
      await despacha('q4_ple_ventana', pv, [estado, normal, win, pw], grupos((hist + tokens) * canales));
      const pc = await pipe('q4_ple_conv', pleConvShader());
      await despacha('q4_ple_conv', pc, [win, wConv, gv, res, u32([canales, tokens, hist, kern, dil, 0, 0, 0])],
        grupos(tokens * canales));
      // El estado se guarda DESPUÉS de leer la ventana: otro despacho, otro ámbito.
      const pg = await pipe('q4_ple_guardar', pleGuardarShader());
      await despacha('q4_ple_guardar', pg, [win, estado, pw], grupos(hist * canales));
    },
  };
}
