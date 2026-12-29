// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// The empty chat: a short title, a few things to start with and one tip for the day. The owner, 2026-12-19: the greeting
// was «un montón de texto que aporta poco»; it should be something practical, «algún consejo para el día». So:
//  - each starter (index.html, #starters) puts a ready request in the box: it is not sent, so it can be changed first
//    (and the first answer may still need the model's download);
//  - the tip changes once a day, the same for the whole day, and only names what this copy of the chat can do.
// What each `needs` stands for, as chat.js tells it (`can`):
//   web    web search (off on a copy, mirror.js: no search proxy there);
//   mic    the voice-note button (chat.js wireMic: off on a copy, or when the browser cannot record);
//   media  pictures looked at and the Tools of the menu (off on a copy: lookAtAttachments, the tools are elffuss.com).
// Memory and the apps it builds work everywhere (on a copy they stay in the browser).

export const TIPS = [
  { en: 'Rather talk? Tap the microphone and send it a voice note.', es: '¿Mejor hablando? Pulsa el micrófono y mándale una nota de voz.', needs: 'mic' },
  { en: 'With «+» you can give it a photo or a document and ask about it.', es: 'Con el «+» le das una foto o un documento y le preguntas por él.', needs: 'media' },
  { en: 'Tell it «remember that…» and it keeps it in mind in your next chats.', es: 'Dile «acuérdate de que…» y lo tendrá presente en tus próximas conversaciones.' },
  { en: 'Ask for a small app, like a counter or a checklist, and it builds it right here.', es: 'Pídele una app pequeña, como un contador o una lista, y la construye aquí mismo.' },
  { en: 'Under Tools you can make pictures, videos and audio.', es: 'En Herramientas puedes crear imágenes, vídeos y audio.', needs: 'media' },
  { en: 'Ask about today (news, opening hours, prices): it searches the web and gives you the links.', es: 'Pregúntale por lo de hoy (noticias, horarios, precios): busca en la web y te da los enlaces.', needs: 'web' },
];

const DAY = 86400000;

/** The tips this copy can offer (`can`: { web, mic, media }), in order. */
export const tipsFor = (can) => TIPS.filter((t) => !t.needs || can[t.needs] === true);

/** Today's tip, by the local calendar day: the same all day, the next one tomorrow. */
export function tipFor(date, can) {
  const tips = tipsFor(can);
  const day = Math.floor(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY);
  return tips[day % tips.length];
}

/**
 * Paints today's tip into #tip, hides the starters this copy cannot do, and wires the starters to the box.
 * `fill(text)` puts the text in the box, focused, with the caret at the end.
 */
export function initWelcome({ can, fill, now = () => new Date(), doc = document }) {
  for (const el of doc.querySelectorAll('#welcome [data-needs]')) el.hidden = can[el.dataset.needs] !== true;
  const tip = doc.getElementById('tip');
  if (tip) {
    const t = tipFor(now(), can);
    tip.replaceChildren();
    for (const l of ['en', 'es']) {
      const s = doc.createElement('span');
      s.dataset.l = l;
      if (l === 'es') s.lang = 'es';
      const b = doc.createElement('b');
      b.textContent = l === 'es' ? 'Consejo de hoy · ' : 'Today\'s tip · ';
      s.append(b, t[l]);
      tip.append(s);
    }
  }
  for (const b of doc.querySelectorAll('#starters .starter')) {
    b.addEventListener('click', () => {
      const es = doc.documentElement.lang === 'es';
      fill(es ? b.dataset.promptEs : b.dataset.promptEn);
    });
  }
}
