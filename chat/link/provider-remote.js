// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// The `remote:` provider (spec §10.3): the engine's provider surface, answered
// by the Central's model through the Link frame. Same contract as the local
// engine, so the product's turn loop does not change:
//
//   chat(history, system, onToken, opts)  opts = { signal, onPrefill, reserveTokens, ifFull }
//                                         or a bare AbortSignal (Code's old call)
//     resolves with the answer text;
//     rejects with an AbortError carrying .partial when stopped,
//     with name 'ContextFull' / code 'context-full' (+ promptTokens, contextTokens,
//       answerTokens) when ifFull is 'error' and it does not fit, exactly as the engine,
//     with code 'hub-gone' (+ .partial) when the Central is lost mid-turn, so the
//       product can keep the partial answer and run the turn again on its own model,
//     with code 'busy' when the Central's owner needs it («Tu Central está ocupada»),
//     with code 'quota' when this device is over the Central's limits, and 'schedule'
//       when the Central does not attend now (spec 001 FR-019); these three carry
//       .resume ('HH:MM', the time to ask again) when the Central said it and it is
//       a valid time. The message is built here from code and resume, never taken
//       from the Central's text.
//
// What comes back is untrusted text from another computer: tool calls in it
// are proposals the product must ask about (client/taint.js), never orders.

// The protocol takes this many messages in one request (proto/schemas.js). With a long context a conversation can have
// more: the newest go, from one of the user's.
const MAX_MESSAGES = 512;
function newest(history) {
  if (history.length <= MAX_MESSAGES) return history;
  const last = history.slice(-MAX_MESSAGES);
  const from = last.findIndex((m) => m.role === 'user');
  return from > 0 ? last.slice(from) : last;
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export function createRemoteProvider(link, { maxTokens = 3000 } = {}) {
  let sampling = { razonar: null };
  let last = null;
  const model = () => link.status.hub?.models?.[0] ?? null;

  function errorFrom(m, partial) {
    if (m?.name === 'AbortError' || m?.code === 'aborted') return Object.assign(new Error('stopped'), { name: 'AbortError', code: 'aborted', partial });
    if (m?.code === 'context-full') {
      return Object.assign(new Error(`context full: the prompt takes ${m.promptTokens} tokens and the answer needs ${m.answerTokens} of a ${m.contextTokens}-token context`), {
        name: 'ContextFull', code: 'context-full', promptTokens: m.promptTokens | 0, contextTokens: m.contextTokens | 0, answerTokens: m.answerTokens | 0, partial,
      });
    }
    const T = {
      busy: 'Tu Central está ocupada.',
      quota: 'Has llegado al límite de tu Central.',
      schedule: 'Tu Central no atiende ahora.',
      'hub-gone': 'Se perdió la conexión con tu Central',
      'model-missing': 'Este modelo no está cargado en tu Central.',
      suspended: 'Tu Central ha suspendido este aparato.',
      'too-long': 'La conversación es demasiado larga para tu Central.',
    };
    // with the time to ask again (a pause is busy with a resume)
    const AT = {
      busy: (h) => `Tu Central te ha puesto en pausa hasta las ${h}.`,
      quota: (h) => `Has llegado al límite de tu Central hasta las ${h}.`,
      schedule: (h) => `Tu Central no atiende ahora. Vuelve a las ${h}.`,
    };
    const code = T[m?.code] ? m.code : 'hub-gone';
    const resume = AT[code] && HHMM.test(m?.resume ?? '') ? m.resume : null;
    return Object.assign(new Error(resume ? AT[code](resume) : T[code]), { code, remote: true, partial, ...(resume ? { resume } : {}) });
  }

  return {
    name: 'remote',
    get remote() {
      return true;
    },
    configure() {},
    async load() {},
    async unload() {},
    setSampling(o) {
      sampling = { ...sampling, ...(o || {}) };
    },
    ultimaMedida: () => last,
    // The Central's, for the model it has loaded; 0 with one of before it said it (the product then learns it from ContextFull).
    contextoEfectivo: () => link.status.hub?.ctx?.[model()] ?? 0,
    prefiereCompacto: () => false,
    modeloEtiqueta: () => model(),
    models: () => (model() ? [{ id: `remote:${model()}`, label: model() }] : []),
    async abort() {},
    async chat(history, system, onToken = () => {}, opts = {}) {
      const o = opts && typeof opts.aborted === 'boolean' ? { signal: opts } : opts || {};
      const key = model();
      if (!key) throw Object.assign(new Error('Tu Central no tiene un modelo disponible.'), { code: 'model-missing', remote: true, partial: '' });
      let partial = '';
      try {
        const r = await link.llm(
          { model: key, system: String(system ?? ''), history: newest(history).map((m) => ({ role: m.role, content: String(m.content ?? '') })), reason: sampling.razonar === false ? false : null, maxTokens, ...(o.ifFull === 'error' ? { ifFull: 'error' } : {}) },
          {
            signal: o.signal,
            onTok: (t) => {
              partial += t;
              onToken(t);
            },
            onPrefill: (phase) => o.onPrefill?.(phase, 100),
          },
        );
        last = { genTokens: r.tokens?.out | 0, procesados: r.tokens?.in | 0 };
        return r.answer;
      } catch (m) {
        throw errorFrom(m, partial || String(m?.partial ?? ''));
      }
    },
  };
}
