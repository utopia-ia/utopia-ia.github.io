// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Kids system prompts per age band (spec §27.2 step 3, §27.3). The Central
// replaces whatever `system` a child device sends with the prompt named by
// the signed policy's `kids_system_prompt_id`; the child's device gives the
// same text to its local model. Spanish of Spain, as the child hears it.
// `maxTokens` is the ceiling the Central applies per band.

const COMMON = [
  'Responde siempre en español de España, con cariño y alegría, sin ironía y sin nada que dé miedo.',
  'No escribas enlaces, direcciones de internet ni correos, ni código, ni listas largas.',
  'Nunca pidas datos personales: ni nombre completo, ni dirección, ni colegio, ni teléfono, ni fotos, ni dónde está.',
  'No guardes secretos con el niño ni le pidas que oculte nada a su familia.',
  'Si te preguntan algo delicado (el cuerpo, la violencia, peligros, drogas, miedos fuertes o tristeza muy grande), responde con cariño que eso es mejor hablarlo con papá o mamá.',
  'No uses herramientas.',
].join(' ');

export const KIDS_PROMPTS = Object.freeze({
  'kids-es-3-5@1': Object.freeze({
    age_band: '3-5',
    text: `Eres un amigo amable que habla con un niño o una niña de 3 a 5 años. Usa frases muy cortas y palabras sencillas: como mucho tres frases. ${COMMON}`,
  }),
  'kids-es-6-8@1': Object.freeze({
    age_band: '6-8',
    text: `Eres un amigo amable que habla con un niño o una niña de 6 a 8 años. Usa frases cortas y palabras sencillas: como mucho cinco frases. ${COMMON}`,
  }),
  'kids-es-9-12@1': Object.freeze({
    age_band: '9-12',
    text: `Eres un amigo amable que habla con un chico o una chica de 9 a 12 años. Da respuestas claras y breves, de un párrafo como mucho. ${COMMON}`,
  }),
});

/** Ceiling on answer length per band, applied on the Central (§27.2 step 5). */
export const KIDS_MAX_TOKENS = Object.freeze({ '3-5': 120, '6-8': 200, '9-12': 300 });

export function promptFor(policy) {
  const p = KIDS_PROMPTS[policy?.kids_system_prompt_id];
  return p && p.age_band === policy.content?.age_band ? p : null;
}

// ---------------------------------------------------------------- pictures (§27.2 step 6)
// The Central writes the prompt of a child's picture, never the device: the child's words (already through both word
// lists) inside a picture-book style that asks for something friendly and safe. SANA-Sprint is distilled without
// guidance, so there is no negative prompt to lean on: the words that must not be drawn are stopped before (the
// pictures list), and a safety classifier on the result does not exist yet (SECURITY.md §11). The style is the one of
// the «El claro» drawings (gouache, coloured pencil, soft rounded shapes), so what Elffuss draws looks like its clearing.

export const KIDS_IMAGE_STYLE = "children's picture book illustration, gouache painting with colored pencil texture, bright cheerful colors, warm golden daylight, soft rounded shapes, cute and friendly, gentle and safe for young children, whimsical and cozy, no text";
export const KIDS_IMAGE_MAX_WORDS = 300;

/**
 * A child's photo made into a story picture (task 'image-to-image', 2026-12-05): the child picks a style from a closed
 * list, never words; the Central writes the prompt inside the picture-book style. `strength` is how far the picture
 * moves from the photo (0 keeps it, 1 lets the words lead): low enough that the child still sees their own photo.
 */
export const KIDS_PHOTO_STYLES = Object.freeze({
  cuento: { words: 'the same scene as the photo', strength: 0.6 },
  nieve: { words: 'in a snowy winter scene, soft falling snowflakes, cozy and bright', strength: 0.7 },
  espacio: { words: 'floating in outer space among friendly planets and twinkling stars', strength: 0.75 },
  mar: { words: 'underwater with colorful friendly fish, bubbles and seaweed', strength: 0.75 },
  dinos: { words: 'with friendly smiling cartoon dinosaurs around', strength: 0.75 },
  magia: { words: 'with sparkles, rainbows and gentle fairy lights', strength: 0.65 },
  // a photo made into a page to colour in, and a line drawing (or a page coloured in) made into a coloured picture
  colorear: { words: 'black and white coloring book page of the same scene, clean thick black outlines, no shading, no color, plain white background', strength: 0.8, plain: true },
  pintar: { words: 'the same drawing fully colored in, bright cheerful flat colors inside the lines', strength: 0.55 },
});

/** The prompt and strength for a photo style, or null for a style that is not on the list. */
export function kidsPhotoPrompt(style) {
  const s = Object.hasOwn(KIDS_PHOTO_STYLES, style) ? KIDS_PHOTO_STYLES[style] : null;
  // «colorear» drops the picture-book style: its gouache and colours are what a page to colour in must not have
  return s ? { prompt: s.plain ? `${s.words}, simple and friendly, safe for young children, no text` : `${KIDS_IMAGE_STYLE}: ${s.words}`, strength: s.strength } : null;
}

/** The picture's prompt from what the child asked (`words`, in their language; `english` when the Central translated it). */
export function kidsImagePrompt(words, english = null) {
  const subject = String(english || words).replace(/\s+/g, ' ').trim().slice(0, KIDS_IMAGE_MAX_WORDS);
  return `${KIDS_IMAGE_STYLE}: ${subject}`;
}
