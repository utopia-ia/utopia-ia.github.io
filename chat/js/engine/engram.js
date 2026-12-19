// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
// Elffuss Runtime · la tabla de n-gramas de Qwen4 (engram / PLE), FUERA de WebGPU.
// ─────────────────────────────────────────────────────────────────────────────
// La tabla son 160 millones de filas de 128 valores: un tercio de todo el modelo
// en IQ4_NL. No cabe en ningún buffer y, sobre todo, no hace falta: cada token lee
// 16 filas (72 bytes cada una en IQ4_NL). Es una BÚSQUEDA, no un cálculo, así
// que la tabla se queda en el disco y aquí se traen las filas, se descuantizan
// y se entrega el vector de 16 × 128 = 2048 por token.
//
// La fila sale de un hash de los dos tokens anteriores (bigrama y trigrama):
//   mezcla_n = (t[p]·m0) ^ (t[p−1]·m1) ^ …      (n = 2, 3; aritmética de 64 bits)
//   fila     = mezcla_n mod vocab[h] + desplazamiento[h]
// Un EOS en la ventana corta el contexto: él y todo lo anterior cuentan como
// EOS, y lo que falta (principio de secuencia) también. El EOS del propio
// token no corta su contexto. Es `llm_graph_input_qwen4exp_ple::set_input`.
//
// Los productos pasan de 2^53 (los multiplicadores rondan 2^44), así que el
// hash va en BigInt: en Number se perderían los bits bajos, que son justo los
// que decide el módulo, y la fila saldría otra sin ningún error.
//
// Licencia: código propio, Apache-2.0 (ver SPDX arriba y LICENSE). Sin dependencias externas.
import { parseGGUF } from './gguf.js';

const KV_IQ4NL = [-127, -104, -83, -65, -49, -35, -22, -10, 1, 13, 25, 38, 53, 69, 89, 113];
const M64 = (1n << 64n) - 1n;

function f16(h) {
  const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 0x1f, m = h & 0x3ff;
  if (e === 0) return s * m * 2 ** -24;
  if (e === 31) return m ? NaN : s * Infinity;
  return s * (1 + m / 1024) * 2 ** (e - 15);
}

// Descuantiza `n` valores de una fila. Solo los tipos en que unsloth publica la
// tabla (IQ4_NL, Q5_1, Q8_0) y el BF16 original.
const FILA = {
  IQ4_NL: { bytes: (n) => n / 32 * 18, lee(dv, o, n, out, oo) {
    for (let b = 0; b < n / 32; b++, o += 18) {
      const d = f16(dv.getUint16(o, true));
      for (let j = 0; j < 16; j++) {
        const q = dv.getUint8(o + 2 + j);
        out[oo + b * 32 + j] = d * KV_IQ4NL[q & 15];
        out[oo + b * 32 + j + 16] = d * KV_IQ4NL[q >> 4];
      }
    }
  } },
  Q8_0: { bytes: (n) => n / 32 * 34, lee(dv, o, n, out, oo) {
    for (let b = 0; b < n / 32; b++, o += 34) {
      const d = f16(dv.getUint16(o, true));
      for (let j = 0; j < 32; j++) out[oo + b * 32 + j] = d * dv.getInt8(o + 2 + j);
    }
  } },
  Q5_1: { bytes: (n) => n / 32 * 24, lee(dv, o, n, out, oo) {
    for (let b = 0; b < n / 32; b++, o += 24) {
      const d = f16(dv.getUint16(o, true)), m = f16(dv.getUint16(o + 2, true));
      const qh = dv.getUint32(o + 4, true);
      for (let j = 0; j < 16; j++) {
        const q = dv.getUint8(o + 8 + j);
        const h0 = ((qh >> j) << 4) & 0x10, h1 = (qh >> (j + 12)) & 0x10;
        out[oo + b * 32 + j] = ((q & 15) | h0) * d + m;
        out[oo + b * 32 + j + 16] = ((q >> 4) | h1) * d + m;
      }
    }
  } },
  BF16: { bytes: (n) => n * 2, lee(dv, o, n, out, oo) {
    const f = new Float32Array(1), u = new Uint32Array(f.buffer);
    for (let j = 0; j < n; j++) { u[0] = dv.getUint16(o + 2 * j, true) << 16; out[oo + j] = f[0]; }
  } },
};

// Las filas de la tabla para cada token: `ventanas[t]` = [tok, previo1, previo2…]
// ya con la regla del EOS aplicada (ver `ventanaPle`). Devuelve Int32Array
// [T × cabezas], en el orden en que llama.cpp las aplana (la cabeza dentro del
// token).
export function filasPle(ple, ventanas) {
  const { ngram, porGram, cabezas } = ple;
  const m = ple.multiplicadores.map(BigInt);
  const vocab = ple.vocabularios.map(BigInt);
  const out = new Int32Array(ventanas.length * cabezas);
  ventanas.forEach((ctx, i) => {
    for (let n = 2; n <= ngram; n++) {
      let mezcla = BigInt(ctx[0]) * m[0];
      for (let j = 1; j < n; j++) mezcla ^= BigInt(ctx[j]) * m[j];
      mezcla &= M64;
      const base = (n - 2) * porGram;
      for (let g = 0; g < porGram; g++) {
        const h = base + g;
        out[i * cabezas + h] = Number(mezcla % vocab[h]) + ple.desplazamientos[h];
      }
    }
  });
  return out;
}

// La ventana de un token: él y sus `ngram − 1` anteriores (`previos[s−1]` el de
// s posiciones atrás; null si no existe), con la regla del EOS.
export function ventanaPle(ple, tok, previos) {
  const ctx = [tok];
  let corta = false;
  for (let s = 1; s < ple.ngram; s++) {
    const t = corta ? null : previos[s - 1];
    corta = corta || t === null || t === undefined || t < 0 || t === ple.eos;
    ctx.push(corta ? ple.eos : t);
  }
  return ctx;
}

// Abre la tabla. `ranged` es el lector de siempre ({size, slice(off, len)}):
// HTTP con rangos en las pruebas, OPFS en el producto.
export async function abreEngram(ranged, { concurrencia = 32 } = {}) {
  const g = await parseGGUF(ranged);
  const t = g.tensors.find((x) => x.name === 'per_layer_token_embd.weight');
  if (!t) throw new Error('el fichero no trae per_layer_token_embd.weight');
  const tipo = FILA[t.typeName];
  if (!tipo) throw new Error(`tabla de n-gramas en ${t.typeName}: sin lector`);
  const [dim, filas] = t.dims.map(Number);
  const bytesFila = tipo.bytes(dim);
  if (bytesFila * filas !== t.nBytes) throw new Error(`tabla: ${filas} filas de ${bytesFila} B no son ${t.nBytes} B`);
  // Las tablas en FP8 traen una escala aparte; las de unsloth no, y vale 1.
  let escala = 1;
  const ts = g.tensors.find((x) => x.name === 'per_layer_token_embd.scale');
  if (ts) {
    if (ts.typeName !== 'F32') throw new Error('per_layer_token_embd.scale debe ser F32');
    escala = new DataView(await ranged.slice(ts.start, 4)).getFloat32(0, true);
  }
  let lecturas = 0, bytes = 0;

  return {
    dim, filas, tipo: t.typeName,
    stats: () => ({ lecturas, bytes }),
    // Float32Array [idx.length × dim]: las filas pedidas, en el mismo orden.
    async lee(idx) {
      const out = new Float32Array(idx.length * dim);
      // Una fila repetida (dos tokens iguales en el mismo contexto) se lee una vez.
      const unicas = [...new Set(idx)];
      const datos = new Map();
      let k = 0;
      const obrero = async () => {
        while (k < unicas.length) {
          const r = unicas[k++];
          if (r < 0 || r >= filas) throw new Error(`fila ${r} fuera de la tabla (${filas})`);
          const ab = await ranged.slice(t.start + r * bytesFila, bytesFila);
          if (ab.byteLength !== bytesFila) throw new Error(`fila ${r}: llegaron ${ab.byteLength} de ${bytesFila} B`);
          datos.set(r, new DataView(ab));
          lecturas++; bytes += bytesFila;
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrencia, unicas.length) }, obrero));
      idx.forEach((r, i) => tipo.lee(datos.get(r), 0, dim, out, i * dim));
      if (escala !== 1) for (let i = 0; i < out.length; i++) out[i] *= escala;
      return out;
    },
  };
}
