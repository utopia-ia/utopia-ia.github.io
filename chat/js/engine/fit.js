// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
// Elffuss Runtime · ¿CABE este modelo en este ordenador? Una sola respuesta para
// todas las apps.
// ─────────────────────────────────────────────────────────────────────────────
// `fit(variant, machine)` es una función PURA: no mira el navegador, no mide,
// no guarda nada. Quien la llama le da el ordenador (memoria, adaptador, disco y
// lo que ya pasó aquí con cada modelo) y la variante del registro con su huella
// medida (ver `registro.js`). Vive en el motor para
// que la Central, Claw y Code den el mismo veredicto sobre el mismo modelo.
//
// La cuenta de memoria es la del motor, campo a campo:
//
//   resident                 los pesos en el dispositivo (en una mezcla de
//                            expertos, todos los expertos)
//   + fixed_state            estados recurrentes y ventanas de convolución, con
//                            las dos copias que guarda el proveedor
//   + ctx · kv_per_token     la caché KV, solo de las capas que la pagan
//   + work + ctx · work_per_token
//                            los intermedios: lo de un lote, y lo que crece al
//                            leer un prompt largo de una vez
//
// Y el contexto es el MAYOR que cabe dentro del de la variante, por la misma
// escalera que recorre el proveedor al cargar (`escaleraContexto`). Quien
// llama se lo pasa luego a `load(onProgress, { ctx })` como tope.
//
// Licencia: código propio, Apache-2.0 (ver SPDX arriba y LICENSE). Sin dependencias externas.

// Umbrales sobre la memoria del ordenador. Por debajo del primero, cabe; hasta
// el segundo, cabe justo (se pregunta antes); por encima, no. Fijados con lo
// medido: una pestaña de escritorio sostuvo sin error más del 44 % de la
// memoria en buffers del dispositivo, y lo que queda por encima del 60 % es del
// sistema y de las demás aplicaciones.
export const UMBRAL_CABE = 0.60;
export const UMBRAL_JUSTO = 0.75;

// El camino por procesador corre en un módulo de 32 bits: su memoria no pasa
// del tope de las direcciones de 32 bits, por mucha que tenga el ordenador.
export const TOPE_CPU = 4 * 1024 ** 3;

// El contexto más pequeño con el que el proveedor carga un modelo.
export const CONTEXTO_MIN = 2048;

// El contexto más grande con el que el proveedor carga un modelo por
// procesador: allí la caché va en f32 en la misma pestaña que los pesos. Vive
// aquí y el proveedor lo importa, para que `fit()` no prometa un contexto que
// la carga luego no pide.
export const CTX_CPU = 4096;

export const VEREDICTOS = Object.freeze(['fits', 'tight', 'no']);
export const MOTIVOS = Object.freeze(['memory', 'disk', 'buffer', 'feature', 'cpu']);

// Los campos que la cuenta necesita. Sin uno de ellos no hay veredicto honrado:
// se falla en vez de suponer un cero.
const CAMPOS = ['bytes', 'resident', 'fixed_state', 'kv_per_token', 'work', 'work_per_token', 'max_buffer', 'ctx'];

// La memoria que pide la variante con un contexto dado. `kvF32`: el adaptador
// no tiene `shader-f16` (o no hay tarjeta) y la caché va en f32, el doble.
export function memoriaCon(v, ctx, kvF32 = false) {
  return v.resident + v.fixed_state + v.work + ctx * (v.kv_per_token * (kvF32 ? 2 : 1) + v.work_per_token);
}

// LA escalera de contextos: la que recorre el proveedor al cargar y la que
// usa `fit()` para elegir. Vive aquí, sin dependencias, para que las dos no se
// separen nunca. Del pedido hacia abajo por mitades, con un suelo. El suelo NO
// es cero a propósito: por debajo de 2048 el modelo no puede ni con su propio
// prompt de sistema, así que abrir con 512 sería entregar algo que carga y no
// sirve, que es peor que decir que no cabe. Pedir menos que el suelo da un
// intento en el suelo, nunca una lista vacía.
export function escaleraContexto(pedido) {
  const pasos = [];
  for (let c = Math.max(CONTEXTO_MIN, pedido | 0); c >= CONTEXTO_MIN; c = Math.floor(c / 2)) {
    pasos.push(c);
  }
  return pasos;
}

// `variant`: { id, ...entrada del registro }.
// `machine`: {
//   memory                 bytes que usa el ajuste (los decide quien llama:
//                          la app nativa, la respuesta del dueño o el navegador)
//   gpu                    hay un adaptador WebGPU que no es de respaldo
//   maxBufferSize, maxStorageBufferBindingSize, features   del adaptador
//   disk_free              bytes libres para modelos, o null si no se sabe
//   have                   ids ya guardados en disco (variantes y partes de disco)
//   facts                  { [id]: 'loaded' | 'memoria' | 'dispositivo' }:
//                          lo que ya pasó aquí al cargar cada variante
// }
// Devuelve { verdict, reason, ctx, need, share, fact }: `need` en bytes con ese
// contexto y `share` la fracción de la memoria que supone.
export function fit(variant, machine) {
  for (const c of CAMPOS) {
    if (!Number.isFinite(variant?.[c])) throw new TypeError(`fit: la variante «${variant?.id}» no trae «${c}»`);
  }
  if (!(machine?.memory > 0)) throw new TypeError('fit: falta `machine.memory`');
  const id = variant.id;
  const dato = machine.facts?.[id] ?? null;
  const conCpu = !machine.gpu;
  const tiene = new Set(machine.features || []);
  const kvF32 = conCpu || !tiene.has('shader-f16');
  // Por procesador, la escalera empieza en el tope de la carga por procesador.
  const pasos = escaleraContexto(conCpu ? Math.min(variant.ctx, CTX_CPU) : variant.ctx);
  const sale = (verdict, reason, ctx = pasos[pasos.length - 1], fact = null) => {
    const need = memoriaCon(variant, ctx, kvF32);
    return { verdict, reason, ctx, need, share: need / machine.memory, fact };
  };

  // Lo que ya pasó AQUÍ manda sobre la cuenta. Cargó y contestó: cabe (con el
  // contexto que habría pedido la cuenta). Falló por memoria: no. Se perdió el
  // dispositivo cargando: casi siempre es memoria, pero no seguro, así que es
  // «cabe justo» con el dato, y el dueño puede volver a intentarlo. Un fallo de
  // red no dice nada del ordenador y no se guarda.
  if (dato === 'memoria') return sale('no', 'memory', undefined, dato);
  if (dato === 'dispositivo') return sale('tight', 'memory', undefined, dato);

  // Sin tarjeta, solo lo que tiene camino por procesador.
  if (conCpu && !variant.cpu) return sale('no', 'cpu');
  if (!conCpu) {
    if ((variant.needs || []).some(f => !tiene.has(f))) return sale('no', 'feature');
    // Un tensor por buffer: el mayor tiene que caber en los dos límites.
    const tope = Math.min(machine.maxBufferSize ?? Infinity, machine.maxStorageBufferBindingSize ?? Infinity);
    if (variant.max_buffer > tope) return sale('no', 'buffer');
  }

  // El mayor contexto que cabe. Por procesador, además, dentro del módulo.
  const cabeEn = (ctx, umbral) => {
    const n = memoriaCon(variant, ctx, kvF32);
    return n <= umbral * machine.memory && (!conCpu || n <= TOPE_CPU);
  };
  let verdict = 'no', ctx = pasos[pasos.length - 1];
  const cabe = pasos.find(c => cabeEn(c, UMBRAL_CABE));
  if (cabe !== undefined) { verdict = 'fits'; ctx = cabe; }
  else if (cabeEn(ctx, UMBRAL_JUSTO)) verdict = 'tight';
  if (dato === 'loaded' && verdict !== 'fits') { verdict = 'fits'; }
  if (verdict === 'no') return sale('no', 'memory', ctx, dato);

  // El disco: la descarga y las partes que se leen de disco, salvo lo que ya
  // esté guardado. Una parte compartida por varias variantes cuenta una vez.
  if (machine.disk_free != null) {
    const ya = new Set(machine.have || []);
    let falta = ya.has(id) ? 0 : variant.bytes;
    if (variant.disk_only && !ya.has(variant.disk_only.id)) falta += variant.disk_only.bytes;
    if (falta > machine.disk_free) return sale('no', 'disk', ctx, dato);
  }
  return sale(verdict, verdict === 'tight' ? 'memory' : null, ctx, dato);
}
