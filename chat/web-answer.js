// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
// A turn that searched the web ends in an answer, not in a list of links.
//
// Kiko, on elffuss.com with his Central (28-dic-2026), asking for the weather in Málaga: «busca dos veces y solo
// devuelve los resultados de búsqueda, sin haberlos analizado». Two causes, both here:
//   · when the results did not fit with the whole system prompt, when the model asked again for what it already had, or
//     when it ran out of steps, the chat closed the turn with one sentence and the links. Now that step is written by
//     the model with a prompt of its own: no tools, the question, and the results cut to what fits. The links alone are
//     only what is left when that fails too.
//   · the same search in other words («tiempo en Málaga hoy», «tiempo Málaga 28 diciembre 2026») counted as a new one.
//
// Pure text in, text out (tests/web-answer.test.mjs): chat.js decides when.

import { WORDS } from './web-research.js';

// ---------- The same search ----------
const fold = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const MONTHS = 'enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre|january|february|march|april|may|june|july|august|september|october|november|december';
const DAYS = 'lunes|martes|miercoles|jueves|viernes|sabado|domingo|monday|tuesday|wednesday|thursday|friday|saturday|sunday';
// Today's date, this year, and the words that only say «now»: a small model adds them or leaves them out from one search
// to the next. Another day or another year stays, and so does «mañana»: they ask for something else.
const DATE = new RegExp([
  `\\b(?:(?:${DAYS}),? )?(\\d{1,2})(?:st|nd|rd|th)? (?:de |of )?(${MONTHS})(?:,? (?:de |del )?(20\\d\\d))?\\b`,
  `\\b(?:(?:${DAYS}),? )?(${MONTHS}) (\\d{1,2})(?:st|nd|rd|th)?(?:,? (20\\d\\d))?\\b`,
  '\\b(\\d{1,2})[/-](\\d{1,2})[/-]((?:20)?\\d\\d)\\b', '\\b(20\\d\\d)-(\\d\\d)-(\\d\\d)\\b',
].join('|'), 'g');
const NOW = /\b(?:hoy(?: en dia| mismo)?|ahora(?: mismo)?|actual(?:es|mente|izad[oa]s?)?|en tiempo real|today|(?:right )?now|current(?:ly)?|latest)\b/g;
const month = (m) => { const i = MONTHS.split('|').indexOf(m); return i < 9 ? i + 1 : i < 13 ? i : i - 12; };   // «setiembre» is a second name for the ninth
function withoutToday(q, now) {
  const d = now.getDate(), m = now.getMonth() + 1, y = now.getFullYear();
  const isToday = (dd, mm, yy) => Number(dd) === d && Number(mm) === m && (yy == null || Number(yy) % 100 === y % 100);
  return q.replace(DATE, (all, d1, m1, y1, m2, d2, y2, d3, m3, y3, y4, m4, d4) => {
    const today = d1 ? isToday(d1, month(m1), y1) : m2 ? isToday(d2, month(m2), y2) : d3 ? isToday(d3, m3, y3) : isToday(d4, m4, y4);
    return today ? ' ' : all;
  }).replace(NOW, ' ').replace(new RegExp(`\\b${y}\\b`, 'g'), ' ');
}
const SMALL = new Set(('a al con de del el en es la las lo los para por que se su un una y o como cual cuanto cuando donde hace hay busca buscar '
  + 'the an and are at by for from how in is it of on or to what when where which who with search find').split(' '));

/** Two searches with the same key ask for the same thing. */
export function searchKey(query, now = new Date()) {
  const words = (s) => [...new Set(s.match(/[\p{L}\p{N}:.\-+#]+/gu) || [])].map((w) => w.replace(/^[.\-:]+|[.\-:]+$/g, '')).filter((w) => w && !SMALL.has(w)).sort();
  const q = fold(query);
  const kept = words(withoutToday(q, now));
  return (kept.length ? kept : words(q)).join(' ') || q.trim();
}

// ---------- The results, cut to what fits ----------
// Up to `n` characters, cut where a passage, a line or a sentence ends.
function upTo(s, n) {
  const text = String(s).trim();
  if (text.length <= n) return text;
  if (n < 40) return '';
  const part = text.slice(0, n - 2);
  const at = Math.max(part.lastIndexOf('\n'), part.lastIndexOf('. ') + 1, part.lastIndexOf('; ') + 1);
  return part.slice(0, at > n * 0.5 ? at : part.lastIndexOf(' ') > 0 ? part.lastIndexOf(' ') : part.length).trimEnd() + ' …';
}

/**
 * What a web tool said, in at most `chars` characters. A search brings a list (title, address, a snippet) and then
 * passages of the first pages, which are what answers: when both do not fit, the passages keep the larger part.
 */
export function fitResult(text, chars) {
  let s = String(text || '').replace(/^\[result [^\]\n]*\]\n/, '').trim();
  for (const w of Object.values(WORDS)) if (s.endsWith(w.cite)) s = s.slice(0, -w.cite.length).trim();
  if (s.length <= chars) return s;
  const read = Object.values(WORDS).map((w) => s.indexOf('\n' + w.read + '\n')).find((i) => i >= 0) ?? -1;
  if (read < 0) return upTo(s, chars);
  const list = s.slice(0, read).trim(), passages = s.slice(read).trim();
  const forPassages = Math.min(passages.length, Math.max(Math.floor(chars * 0.6), chars - list.length - 2));
  return [upTo(list, chars - forPassages - 2), upTo(passages, forPassages)].filter(Boolean).join('\n\n');
}

// ---------- The step that writes the answer ----------
export function composePrompt(lang) {
  return lang === 'es'
    ? `Eres el asistente del chat de Elffuss. Tienes delante lo que se acaba de leer en la web para la pregunta del usuario. Contéstala tú con esos datos: empieza por la respuesta, con las cifras, las fechas y los nombres que traen los resultados, en pocas frases o en una lista corta. Si se contradicen, dilo en una línea. Si no traen la respuesta, dilo y cuenta lo más cercano que traen. Al final pon de una a tres fuentes como enlaces [título](dirección), solo con direcciones que salgan en los resultados. No llames a herramientas ni digas que vas a buscar.`
    : `You are the assistant of the Elffuss chat. In front of you is what was just read on the web for the user's question. Answer it yourself from that: start with the answer, with the figures, dates and names the results give, in a few sentences or a short list. If they contradict each other, say so in one line. If they do not have the answer, say so and tell the closest they have. End with one to three sources as links [title](address), only addresses that appear in the results. Do not call tools or say you are going to search.`;
}

const LABELS = {
  es: { before: 'Lo anterior de la conversación:', user: 'Usuario', you: 'Tú', q: 'PREGUNTA', results: 'RESULTADOS DE LA WEB:', go: 'Responde ahora a la pregunta con esos resultados.' },
  en: { before: 'Earlier in the conversation:', user: 'User', you: 'You', q: 'QUESTION', results: 'WEB RESULTS:', go: 'Answer the question now from those results.' },
};

/**
 * The one message that step reads. `results`: what the web tools said this turn, oldest first; the newest goes first
 * and keeps the most room, the earlier ones take what is left. `chars`: the most the whole message may take.
 * → '' when not even the question and a piece of a result fit.
 */
export function composeMessage({ lang, today = '', reply = '', question, before = [], results, chars }) {
  const l = LABELS[lang === 'es' ? 'es' : 'en'];
  const q = upTo(String(question || '').trim(), Math.max(400, Math.floor(chars / 4)));
  const end = [l.go, reply].filter(Boolean).join(' ');
  const base = [today, `${l.q}: ${q}`, l.results, end].filter(Boolean).join('\n\n').length + 8;
  let room = chars - base;
  if (room < 300) return '';
  const got = [];
  for (const r of [...results].reverse()) {
    if (got.length && room < 400) break;
    const piece = fitResult(r, got.length ? Math.min(room, 1500) : room);
    if (!piece) break;
    got.push(piece);
    room -= piece.length + 2;
  }
  if (!got.length) return '';
  // What was said just before, for a question that leans on it («¿y mañana?»), when there is room to spare.
  const said = before.map((m) => `${m.role === 'user' ? l.user : l.you}: ${upTo(String(m.content || '').replace(/\s+/g, ' ').trim(), 280)}`).join('\n');
  const earlier = said && room > said.length + l.before.length + 4 ? `${l.before}\n${said}` : '';
  return [today, earlier, `${l.q}: ${q}`, `${l.results}\n${got.join('\n\n')}`, end].filter(Boolean).join('\n\n');
}
