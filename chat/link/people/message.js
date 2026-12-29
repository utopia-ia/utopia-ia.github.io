// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Message content (contracts/message.md): the plaintext inside the Double
// Ratchet ciphertext. Canonical JSON, closed schema per kind; strings in NFC.
// Anything unknown throws LinkError('schema') and the caller drops it
// without display.
//
// This module checks the shape of each kind. What a kind means against
// stored state (is the sender a member, may they send or pin there, is the
// group change valid, is the roster the next link) is checked by group.js,
// identity.js and the chat. Two rules need two messages and live here:
// checkEdit (an edit against its original) and checkAnswer (an Elffuss
// answer against its question). Kinds whose bodies belong to later phases
// (the group join messages, kids, own devices) are listed as known but
// refused here until their modules land: a device never lists a kind in its
// certificate that it cannot check.
//
// 002 (F1b, message.md «002 additions»): reply quotes, forwards, any single
// emoji, edits, pins, attachments, person cards, typing, Elffuss answers,
// requests to a global user and their acceptance.

import { LinkError, b64urlDecode, b64urlLength, concat, isBytes } from '../core/bytes.js';
import { canonicalBytes, parseCanonical } from '../core/canon.js';
import { sha256 } from '../core/primitives.js';
import { HASH_LEN, ID_LEN, KEM_PUB_LEN, L, SUITE_PQ, checkDisplayName, nfc, nfcTrim, trimWs, checkPub, checkSuite, compareBytes, dec, enc, equalCT, exactKeys } from './common.js';
import { MAX_DEVICES, MAX_PERSON_NAME, personId, verifyRoster } from './identity.js';
import { imageInfo } from './image.js';
import { mustVerify, sign } from './sig.js';
import { stripInvisible } from './common.js';
import { EXTENDED_PICTOGRAPHIC } from './emoji-ranges.js';

export const MAX_CONTENT = 120 * 1024;
export const MAX_TEXT = 8000;
export const MAX_SNIPPET = 120;
export const MAX_FWD = 255;
export const MAX_MENTIONS = 33; // every member of a group (group.js MAX_MEMBERS) and «elffuss»
export const MAX_REQUEST_TEXT = 500;
export const MAX_MODEL = 64;
export const MAX_FILE_NAME = 255;
/** A person card's «info» line: a shown name (one line). */
export const MAX_INFO = 139;
/** A link preview (text body): the link as the text has it, and the title the sender wrote. */
export const MAX_PREVIEW_URL = 2048;
export const MAX_PREVIEW_TITLE = 120;
/**
 * The most an attachment holds: its ciphertext (a 16-byte tag per 1 MiB
 * segment, attach.js) fits the largest blob a home takes, 25 MiB
 * (home/wire.js BLOB_MAX). The app shrinks video to fit, as other messengers do.
 */
export const MAX_ATTACH = 25 * 1024 * 1024 - 25 * 16;
export const MAX_GROUP_PHOTO = 1024 * 1024;
export const MAX_THUMB = 16 * 1024;
/**
 * A group photo's thumbnail, inside the signed group state. Every change
 * carries the whole state: with it, one group.sync still takes eight changes
 * of a 32-member group, six with the longest names (review F1b C18).
 */
export const MAX_GROUP_THUMB = 4 * 1024;
export const MAX_WAVE = 128;
export const MAX_DIM = 65535;
export const MAX_DUR = 24 * 3600 * 1000;
export const MAX_CARD_PHOTO = 32 * 1024;
/**
 * What a device decodes without a tap (a thumbnail, a card photo) is a still
 * JPEG or WebP at most this many pixels either way, as its header says
 * (image.js); a full image, decoded when its chat opens, at most
 * MAX_IMAGE_SIDE either way and MAX_IMAGE_PIXELS a frame (review F1b, decode
 * bombs). A 48-megapixel phone photo fits.
 */
export const MAX_THUMB_SIDE = 512;
export const MAX_CARD_PHOTO_SIDE = 1024;
export const MAX_IMAGE_SIDE = 16384;
export const MAX_IMAGE_PIXELS = 48 * 1024 * 1024;
export const MAX_CENTRALS = 4;
export const BLOB_REF = Object.freeze({ min: 16, max: 128 });

/** An edit is allowed this long after the original's sent_at (ms). */
export const EDIT_WINDOW = 15 * 60 * 1000;
/** How far ahead of this device's clock an edit may be dated (ms). */
export const CLOCK_SKEW = 15 * 60 * 1000;
/** A pin lasts 24 h, 7 d or 30 d from the pin's own sent_at (ms); until = 0 unpins. */
export const PIN_FOR = Object.freeze([24 * 3600 * 1000, 7 * 24 * 3600 * 1000, 30 * 24 * 3600 * 1000]);
/** Pinned messages a chat shows at once: the most recently pinned. */
export const MAX_PINS = 3;

/** The quick row of reactions; any single emoji is accepted (isEmoji). */
export const REACTIONS = Object.freeze(['👍', '❤️', '😂', '😮', '😢', '🙏']);

export const ATTACH_MIME = Object.freeze([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'video/mp4',
  'video/quicktime',
  'video/webm',
  'audio/ogg',
  'audio/webm',
  'audio/mp4',
  'audio/mpeg',
  'application/pdf',
  'text/plain',
]);

/**
 * Documents: download only. Never decoded or previewed; shown by name and
 * size and saved on a tap, with the extension of their type (savedName).
 * They carry a name and nothing about pixels or time.
 */
export const FILE_MIME = Object.freeze({
  'application/octet-stream': '',
  'application/zip': 'zip',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/vnd.oasis.opendocument.text': 'odt',
  'application/vnd.oasis.opendocument.spreadsheet': 'ods',
  'application/vnd.oasis.opendocument.presentation': 'odp',
  'application/rtf': 'rtf',
  'application/epub+zip': 'epub',
  'text/csv': 'csv',
});

/** The extension a saved file gets for each shown type. */
const EXT = Object.freeze({
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/webm': 'weba',
  'audio/mp4': 'm4a',
  'audio/mpeg': 'mp3',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  ...FILE_MIME,
});
export const PHOTO_MIME = Object.freeze(['image/jpeg', 'image/png', 'image/webp']);

export const KINDS = Object.freeze([
  'text',
  'attach',
  'elffuss',
  'card',
  'card.update',
  'edit',
  'pin',
  'typing',
  'presence',
  'request',
  'request.accept',
  'group.change',
  'group.invite',
  'group.accept',
  'group.relay',
  'group.caps',
  'group.sync',
  'receipt',
  'delete',
  'react',
  'roster',
  'rotation',
  'intro.kid',
  'kids.digest',
  'policy.relay',
  'self.sync',
  'history.chunk',
  'session.reset',
  'timer',
]);

/**
 * Disappearing messages (owner, 2026-12-28: «configurar los mensajes 24 h y que se elimine para siempre de verdad»): a
 * message may carry `ttl`, the seconds every device keeps it after it arrives (the sender's, after it is sent); then
 * each device erases it and its file for good. A chat's setting travels as a `timer` message, which every member's
 * device shows as a line («… activó los mensajes temporales: 24 horas») and applies to what it sends next. Only these
 * lengths: 24 hours, 7 days, 90 days; 0 in a `timer` turns it off.
 */
export const TTLS = Object.freeze([86400, 604800, 7776000]);

/** Kinds that wake a phone and get receipts. */
export const VISIBLE = Object.freeze(['text', 'attach', 'elffuss', 'card', 'group.invite', 'timer']);

/**
 * Kinds that exist only while both sides are online: never stored (not in the
 * outbox, not by a home host, not in the chat) and never pushed. They go out
 * only live (session.sendMessage({ live: true }), home wire LIVE), a device
 * takes them only from a live event, and one is encrypted only when it can go
 * out at once. Each still spends a ratchet message key, so one the receiver
 * misses is a gap it must skip: a session sends at most MAX_LIVE_RUN of them
 * between two stored messages (ratchet-dr MAX_SKIP is ten times that).
 * `typing` and `presence` count in the same run.
 */
export const LIVE_ONLY = Object.freeze(['typing', 'presence']);
/** Live messages a session sends at most between two stored ones (session.js). */
export const MAX_LIVE_RUN = 100;
/**
 * While someone types in a chat: an «on» at most this often, and an «off» when
 * they stop or send. A device shows «escribiendo…» until an «off» or a message
 * from them comes, or twice this long passes with no new «on».
 */
export const TYPING_EVERY_MS = 5000;
/**
 * Typing goes only to chats where it reaches at most this many devices (the
 * sender's own left out): one «on» and its «off» go to each of them, so a
 * person typing sends at most 24 × 40 = 960 live frames a minute, inside the
 * mailbox's live window per address (home.js livePerIpMinute, 1 200).
 */
export const TYPING_MAX_DEVICES = 40;
/**
 * «En línea» and «últ. vez», one-to-one chats only, nothing stored anywhere
 * (`presence` {on, ask}): a device asks ({on: true, ask: true}) when its
 * person opens the chat with the app in the foreground and every
 * PRESENCE_ASK_MS while it stays open; a device of the other person in the
 * foreground answers {on: true, ask: false}, and sends {on: false, ask: false}
 * when it goes to the background if someone asked in the last
 * PRESENCE_FRESH_MS. «en línea» shows while the last frame says on and is
 * younger than PRESENCE_FRESH_MS. A person who hides «last seen and online»
 * neither answers nor asks; a device that asks shows itself online.
 */
export const PRESENCE_ASK_MS = 30_000;
export const PRESENCE_FRESH_MS = 60_000;

// ---------------------------------------------------------------- field checks

// No NFC test on receive (common.js): senders normalize, receivers take the signed bytes as they are.
function str(s, max, what) {
  if (typeof s !== 'string' || s.length > max) throw new LinkError('schema', what);
  return s;
}

function id16(s, what) {
  dec(s, ID_LEN, what);
  return s;
}

function int(n, what) {
  if (!Number.isSafeInteger(n) || n < 0) throw new LinkError('schema', what);
  return n;
}

function range(n, lo, hi, what) {
  if (!Number.isSafeInteger(n) || n < lo || n > hi) throw new LinkError('schema', what);
  return n;
}

function obj(o, what) {
  if (!o || typeof o !== 'object' || Array.isArray(o) || Object.getPrototypeOf(o) !== Object.prototype) throw new LinkError('schema', what);
  return o;
}

function list(a, max, what) {
  if (!Array.isArray(a) || a.length > max) throw new LinkError('schema', what);
  return a;
}

/** Caps for a person's devices, as invitations carry them: [{device_id, cap}], 1…MAX_DEVICES, no device twice. */
function capsShape(caps) {
  if (list(caps, MAX_DEVICES, 'caps').length < 1) throw new LinkError('schema', 'caps');
  const seen = new Set();
  for (const c of caps) {
    exactKeys(obj(c, 'cap entry'), ['device_id', 'cap']);
    id16(c.device_id, 'device_id');
    id16(c.cap, 'cap');
    if (seen.has(c.device_id)) throw new LinkError('schema', 'a device has one cap');
    seen.add(c.device_id);
  }
}

/** base64url of min..max bytes (strict and canonical, as every binary field). */
function bytesField(s, min, max, what) {
  if (typeof s !== 'string' || s.length > b64urlLength(max)) throw new LinkError('schema', `${what} is too long`);
  let b;
  try {
    b = b64urlDecode(s);
  } catch {
    throw new LinkError('schema', `${what} is not base64url`);
  }
  if (b.length < min || b.length > max) throw new LinkError('schema', `${what} size`);
  return b;
}

/**
 * Thumbnails and card photos, which a device decodes without a tap: a still
 * JPEG or WebP no larger than `maxSide` either way, that carries only what a
 * browser's own encoder writes (image.js `location`: no GPS, XMP, IPTC, date,
 * owner or serial, nothing after the image). The sender re-encodes through a
 * canvas; nothing else reaches a decoder.
 */
function checkImage(b, what, maxSide) {
  const i = imageInfo(b);
  if (i.mime !== 'image/jpeg' && i.mime !== 'image/webp') throw new LinkError('schema', `${what} is not a JPEG or WebP image`);
  if (i.w > maxSide || i.h > maxSide) throw new LinkError('schema', `${what} is larger than ${maxSide} pixels`);
  if (i.frames !== 1) throw new LinkError('schema', `${what} is animated`);
  if (i.location) throw new LinkError('schema', `${what} carries metadata a browser does not write: it may say where it was taken`);
  return b;
}

/** A person card's photo: base64url of a still JPEG or WebP, ≤ MAX_CARD_PHOTO bytes and MAX_CARD_PHOTO_SIDE pixels. */
export function checkCardPhoto(s, what = 'photo') {
  return checkImage(bytesField(s, 1, MAX_CARD_PHOTO, what), what, MAX_CARD_PHOTO_SIDE);
}

/**
 * A thumbnail (an attachment's, the inviter card's photo): base64url of a
 * still JPEG or WebP, ≤ MAX_THUMB bytes and MAX_THUMB_SIDE pixels.
 */
export function checkThumb(s, what = 'thumb') {
  return checkImage(bytesField(s, 1, MAX_THUMB, what), what, MAX_THUMB_SIDE);
}

/**
 * Before a device decodes an image it downloaded and decrypted (an `attach`
 * of an image type, a group photo): the bytes are the type `mime` says, at
 * most MAX_IMAGE_SIDE either way and MAX_IMAGE_PIXELS a frame. Returns
 * imageInfo; throws 'schema', and the device then offers an attachment as a
 * file without decoding it, and shows a group photo only by the thumbnail in
 * the state. An animation may have any number of frames: decoders take them
 * one at a time.
 */
export function checkImageBytes(mime, bytes) {
  const i = imageInfo(bytes);
  if (i.mime !== mime) throw new LinkError('schema', `the image is ${i.mime}, not ${mime}`);
  if (i.w > MAX_IMAGE_SIDE || i.h > MAX_IMAGE_SIDE || i.w * i.h > MAX_IMAGE_PIXELS) throw new LinkError('schema', 'the image is too large to decode');
  return i;
}

function checkText(t, max, what) {
  if (trimWs(str(t, max, what)) === '') throw new LinkError('schema', `empty ${what}`);
  return t;
}

function senderId(from, what) {
  const s = typeof from === 'string' ? from : from instanceof Uint8Array ? enc(from) : null;
  if (s === null) throw new LinkError('schema', `${what} is not a person_id`);
  return id16(s, what);
}

// ---------------------------------------------------------------- emoji

// One emoji: a pictograph (with a skin tone or the emoji selector), up to four
// of them joined by ZWJ, a flag (two regional indicators), a keycap or a
// subdivision flag. Checked by shape, not against the RGI list of the
// engine's Unicode version, and with no property of the engine's tables: the
// pictographs are Extended_Pictographic of Unicode 17 as literal ranges
// (emoji-ranges.js, written by tools/gen-emoji-ranges.mjs), the skin tones
// U+1F3FB-U+1F3FF and the regional indicators U+1F1E6-U+1F1FF. An engine with
// older data still lists ★ or ♔ as pictographs, so its own tables would split
// devices (review F1b, semantics-emoji-not-version-stable). Future emoji fall
// in the list's reserved ranges. Emoji_Modifier_Base grows with each version,
// so it is not used, and neither is Intl.Segmenter: the shape already allows
// exactly one emoji.
const escCp = (n) => `\\u{${n.toString(16)}}`;
const PICTOGRAPH = `[${EXTENDED_PICTOGRAPHIC.map(([a, b]) => (a === b ? escCp(a) : `${escCp(a)}-${escCp(b)}`)).join('')}]`;
const EMOJI_PART = String.raw`(?:${PICTOGRAPH}(?:[\u{1F3FB}-\u{1F3FF}]|\u{FE0F})?)`;
const EMOJI = new RegExp(
  String.raw`^(?:[\u{1F1E6}-\u{1F1FF}]{2}|[0-9#*]\u{FE0F}?\u{20E3}|\u{1F3F4}[\u{E0030}-\u{E0039}\u{E0061}-\u{E007A}]{1,6}\u{E007F}|${EMOJI_PART}(?:\u{200D}${EMOJI_PART}){0,3})$`,
  'u',
);
const GRAPHEMES = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;

function graphemes(s) {
  return GRAPHEMES ? Array.from(GRAPHEMES.segment(s), (g) => g.segment) : Array.from(s);
}

/** Is `s` exactly one emoji? */
export function isEmoji(s) {
  return typeof s === 'string' && s.length >= 1 && s.length <= 32 && EMOJI.test(s);
}

// ---------------------------------------------------------------- reply quotes

const BIDI = /[\u{61C}\u{200E}\u{200F}\u{202A}-\u{202E}\u{2066}-\u{2069}]/gu;
const BREAKS = /[\p{Cc}\u{2028}\u{2029}\s]+/gu;

/**
 * The snippet a reply carries: the original's text on one line, without bidi
 * controls or the characters that show nothing (common.js stripInvisible), cut
 * between graphemes to at most `max` units (with «…» when cut). Always passes
 * the snippet check.
 */
export function makeSnippet(text, max = MAX_SNIPPET) {
  const s = nfcTrim(stripInvisible(String(text).replace(BIDI, '')).replace(BREAKS, ' '));
  if (s.length <= max) return s;
  let out = '';
  for (const g of graphemes(s)) {
    if (out.length + g.length > max - 1) break;
    out += g;
  }
  // Without Intl.Segmenter the cut may split a flag from its last tag: strip again.
  return `${trimWs(stripInvisible(out))}…`;
}

/**
 * Text as it enters a model's prompt (002 contracts/ai.md): what the screen
 * shows, so the characters that show nothing are removed first
 * (stripInvisible; flags keep their tags). A text, a caption or an edit may
 * carry them (some scripts need ZWSP), and only names refuse them; tags hidden
 * in a text would otherwise reach the model as words no member saw (review
 * F1b, gap-elffuss-answer-confidentiality-hidden-carriers).
 */
export function promptText(s) {
  return stripInvisible(s);
}

function checkReplyTo(r) {
  exactKeys(obj(r, 'reply_to'), ['msg_id', 'author', 'snippet']);
  id16(r.msg_id, 'reply_to.msg_id');
  id16(r.author, 'reply_to.author');
  if (typeof r.snippet !== 'string') throw new LinkError('schema', 'snippet');
  if (r.snippet !== '') checkDisplayName(r.snippet, MAX_SNIPPET, 'snippet');
}

/**
 * What a reply's quote shows. `reply_to` is the sender's claim; `held` is the
 * original this device keeps under messageKey(chat, reply_to.author,
 * reply_to.msg_id), as { from, content } with `from` verified by its
 * session, or null. `deleted`: this device holds a delete for that
 * messageKey (its sender checked by the caller, as for messageView).
 * - Deleted: no author and no text, shown «Mensaje borrado», whether the
 *   original is still held (a parent's copy) or gone: the snippet would repeat
 *   up to 120 characters of what its author took back (review F1b,
 *   semantics-reply-quote-after-edit-or-delete).
 * - Held, from that author: the author and this device's own copy of the
 *   original as sent; a later edit changes the message, not what was quoted.
 * - Not held: the snippet with no author («Cita no comprobada»), as the
 *   replier's words, never put in the author's mouth (review F1b C9, C19, C24).
 * Returns { author: person_id | null, text, verified, elffuss, deleted }:
 * `elffuss` when the held original is an Elffuss answer, so the quote reads
 * «Elffuss de X».
 */
export function quoteView(replyTo, held = null, { deleted = false } = {}) {
  checkReplyTo(replyTo);
  if (typeof deleted !== 'boolean') throw new LinkError('schema', 'deleted is true or false');
  if (deleted) return { author: null, text: '', verified: false, elffuss: false, deleted: true };
  if (held) {
    const c = checkContent(obj(held, 'held').content);
    if (senderId(held.from, 'held sender') === replyTo.author && c.msg_id === replyTo.msg_id) {
      const text = c.kind === 'text' || c.kind === 'elffuss' ? c.body.text : c.kind === 'attach' ? (c.body.caption ?? '') : '';
      return { author: replyTo.author, text: makeSnippet(text), verified: true, elffuss: c.kind === 'elffuss', deleted: false };
    }
  }
  return { author: null, text: replyTo.snippet, verified: false, elffuss: false, deleted: false };
}

function checkFwd(n) {
  range(n, 0, MAX_FWD, 'fwd');
}

function checkMentions(m) {
  if (list(m, MAX_MENTIONS, 'mentions').length < 1) throw new LinkError('schema', 'mentions');
  const seen = new Set();
  for (const x of m) {
    if (x !== 'elffuss') id16(x, 'mention');
    if (seen.has(x)) throw new LinkError('schema', 'a mention repeats');
    seen.add(x);
  }
}

// ---------------------------------------------------------------- attachments

const MEDIA = ['blob', 'key', 'digest', 'size', 'mime'];

function checkMedia(b, mimes, maxSize) {
  bytesField(b.blob, BLOB_REF.min, BLOB_REF.max, 'blob');
  dec(b.key, 32, 'key');
  dec(b.digest, HASH_LEN, 'digest');
  range(b.size, 1, maxSize, 'size');
  if (!mimes.includes(b.mime)) throw new LinkError('schema', 'mime');
  // A document's type says nothing about pixels or time, whatever its first half reads.
  const type = Object.prototype.hasOwnProperty.call(FILE_MIME, b.mime) ? 'file' : b.mime.split('/')[0];
  if ((b.w === undefined) !== (b.h === undefined)) throw new LinkError('schema', 'w and h go together');
  if (b.w !== undefined) {
    if (type !== 'image' && type !== 'video') throw new LinkError('schema', 'w and h are for images and video');
    range(b.w, 1, MAX_DIM, 'w');
    range(b.h, 1, MAX_DIM, 'h');
  }
  if (b.thumb !== undefined) {
    if (type !== 'image' && type !== 'video' && b.mime !== 'application/pdf') throw new LinkError('schema', 'thumb is for images, video and PDF');
    checkThumb(b.thumb);
  }
  return type;
}

// Slashes and their look-alikes; runs of spaces, and the default-ignorable code
// points (a fixed list, not the engine's table), which can push the real
// extension out of sight.
const PATHLIKE = /[/\\\u{2044}\u{2215}\u{2571}\u{29F8}\u{FF0F}\u{FF3C}]/u;
const HIDDEN = /[\u{AD}\u{34F}\u{115F}\u{1160}\u{17B4}\u{17B5}\u{180B}-\u{180F}\u{200B}-\u{200F}\u{202A}-\u{202E}\u{2060}-\u{206F}\u{3164}\u{FE00}-\u{FE0F}\u{FEFF}\u{FFA0}\u{FFF0}-\u{FFF8}\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D17A}\u{E0000}-\u{E0FFF}]|  /u;

function checkFileName(n) {
  checkDisplayName(n, MAX_FILE_NAME, 'file name');
  if (PATHLIKE.test(n) || n === '.' || n === '..') throw new LinkError('schema', 'file name is a path');
  if (HIDDEN.test(n)) throw new LinkError('schema', 'file name hides part of itself');
}

/**
 * The name a device saves an attachment under: its own name, with the
 * extension of its type added when its last one is not that, so
 * «factura.pdf.exe» sent as a PDF is saved as «factura.pdf.exe.pdf» and opens
 * as a PDF. application/octet-stream keeps its name.
 */
export function savedName(b) {
  const ext = EXT[b.mime] ?? '';
  const base = typeof b.name === 'string' && b.name !== '' ? b.name : 'archivo';
  if (ext === '') return base;
  const dot = base.lastIndexOf('.');
  const had = dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
  if (had === ext || (ext === 'jpg' && had === 'jpeg')) return base;
  return `${base}.${ext}`;
}

/** An `attach` body: where the ciphertext waits (`blob`, read by people/home), its key, digest and what it is. */
export function checkAttach(b) {
  exactKeys(obj(b, 'attach'), MEDIA, ['name', 'w', 'h', 'dur', 'wave', 'thumb', 'caption', 'reply_to', 'fwd', 'mentions', 'once']);
  const type = checkMedia(b, [...ATTACH_MIME, ...Object.keys(FILE_MIME)], MAX_ATTACH);
  // «Ver una vez»: a photo, a video or a voice note the receiver opens once; its device then erases it. Nothing of it
  // shows before the tap (no thumbnail, no caption), and it is not forwarded.
  if (b.once !== undefined) {
    if (b.once !== true) throw new LinkError('schema', 'once is true or absent');
    if (type !== 'image' && type !== 'video' && type !== 'audio') throw new LinkError('schema', 'once is for photos, videos and voice notes');
    if (b.thumb !== undefined || b.caption !== undefined || b.fwd !== undefined) throw new LinkError('schema', 'a view-once file shows nothing before it is opened');
  }
  if (b.name !== undefined) checkFileName(b.name);
  if (type === 'file' && b.name === undefined) throw new LinkError('schema', 'a document carries its name');
  if (b.dur !== undefined) {
    if (type !== 'audio' && type !== 'video') throw new LinkError('schema', 'dur is for audio and video');
    range(b.dur, 1, MAX_DUR, 'dur');
  }
  if (b.wave !== undefined) {
    if (type !== 'audio') throw new LinkError('schema', 'wave is for audio');
    bytesField(b.wave, 1, MAX_WAVE, 'wave');
  }
  if (b.caption !== undefined) checkText(b.caption, MAX_TEXT, 'caption');
  if (b.reply_to !== undefined) checkReplyTo(b.reply_to);
  if (b.fwd !== undefined) checkFwd(b.fwd);
  if (b.mentions !== undefined) {
    if (b.caption === undefined) throw new LinkError('schema', 'mentions go with a caption');
    checkMentions(b.mentions);
  }
  return b;
}

/**
 * A group photo (group state v2): an attachment reference to one image, and
 * its thumbnail. The image is a blob the home keeps 30 days (group.js
 * photoRefreshDay renews it); the thumbnail lives in the signed state, so a
 * member who comes after the blob is gone still sees the photo, small.
 */
export function checkPhotoRef(p) {
  exactKeys(obj(p, 'photo'), [...MEDIA, 'thumb'], ['w', 'h']);
  checkMedia(p, PHOTO_MIME, MAX_GROUP_PHOTO);
  bytesField(p.thumb, 1, MAX_GROUP_THUMB, 'thumb');
  return p;
}

// ---------------------------------------------------------------- person card

// Imports of the 002 card fields, link previews and requests (kept apart from the block above).
import { HOST_RE, checkShownText } from './common.js';
import { HANDLE_RE } from './handle.js';

/**
 * A card's home. `mb.host` follows the one host rule of every host field
 * (common.js HOST_RE: a lower-case name or IPv4 literal, optional :port),
 * and names a host no device connects to on the card's word: a device or a
 * Central drops into `mb.inbox` only through the mb it is built for, and only
 * when that is the host the card names (transport-mb.js cardMbInbox).
 */
function checkHome(h) {
  exactKeys(obj(h, 'home'), ['v', 'centrals', 'mb']);
  if (h.v !== 1) throw new LinkError('schema', 'home version');
  list(h.centrals, MAX_CENTRALS, 'centrals');
  const hids = new Set();
  for (const c of h.centrals) {
    exactKeys(obj(c, 'central'), ['hid', 'static', 'kem']);
    dec(c.hid, HASH_LEN, 'hid');
    checkPub(dec(c.static, 65, 'static'), 'Central static key');
    dec(c.kem, KEM_PUB_LEN, 'kem');
    if (hids.has(c.hid)) throw new LinkError('schema', 'a Central is listed twice');
    hids.add(c.hid);
  }
  if (h.mb !== null) {
    exactKeys(obj(h.mb, 'mb'), ['host', 'inbox']);
    if (typeof h.mb.host !== 'string' || !HOST_RE.test(h.mb.host)) throw new LinkError('schema', 'mb host');
    id16(h.mb.inbox, 'mb inbox');
  }
  if (!h.centrals.length && h.mb === null) throw new LinkError('schema', 'a home needs a host');
}

/**
 * The card body. `info` is the «info» line, a shown name of at most MAX_INFO;
 * `handle` the owner's handle in the exact form handle.js stores and looks
 * up (`name.NN`, lower case: never `@name.NN` or the link). A card with a
 * handle can be written to: whoever holds it resolves the handle and sends a
 * request (checkCardHandle); one without is view-only. A person may sign more
 * than one card (one without photo and info for people who are not contacts);
 * a receiver keeps the latest per person (checkCardUpdate).
 */
function checkCardBody(b) {
  exactKeys(obj(b, 'card body'), ['v', 'suite', 'ik_pub', 'name', 'roster'], ['photo', 'home', 'info', 'handle']);
  if (b.v !== 1) throw new LinkError('schema', 'card version');
  checkSuite(b.suite);
  checkPub(dec(b.ik_pub, 65, 'ik_pub'));
  checkDisplayName(b.name, MAX_PERSON_NAME, 'card name');
  exactKeys(obj(b.roster, 'roster'), ['body', 'sig']);
  // A child's roster carries the Central's attestation: a child's card is never shared.
  if (obj(b.roster.body, 'roster body').attest !== null) throw new LinkError('schema', "a child's card is never shared");
  if (b.photo !== undefined) checkCardPhoto(b.photo);
  if (b.home !== undefined) checkHome(b.home);
  if (b.info !== undefined) checkDisplayName(b.info, MAX_INFO, 'card info');
  if (b.handle !== undefined && (typeof b.handle !== 'string' || !HANDLE_RE.test(b.handle))) throw new LinkError('schema', 'card handle');
  return b;
}

/** Shape of a signed person card {body, sig} (no signature check: verifyPersonCard). */
export function checkPersonCard(signed) {
  exactKeys(obj(signed, 'card'), ['body', 'sig']);
  dec(signed.sig, 64, 'card sig');
  checkCardBody(signed.body);
  return signed;
}

/**
 * Sign a person card: what a person shows of themselves (a shared contact, a
 * request, the handle directory). `info`: the «info» line; `handle`: their
 * own handle as handle.js keeps it (registerHandle's `handle`).
 */
export async function makePersonCard(ik, { ikPub, name, roster, suite = SUITE_PQ, photo = null, home = null, info = null, handle = null }) {
  const body = { v: 1, suite, ik_pub: enc(checkPub(ikPub, 'IK')), name: nfc(name), roster };
  if (photo) body.photo = enc(photo);
  if (home) body.home = home;
  if (info !== null) body.info = nfc(info);
  if (handle !== null) body.handle = handle;
  checkCardBody(body);
  return { body, sig: enc(await sign(ik, concat(L('person-card'), canonicalBytes(body)))) };
}

/**
 * A Central's home id: SHA-256("elffuss-people/v1/hid" ‖ static_pub ‖
 * kem_pub), 32 bytes. The same bytes as core/rvhome.js homeId(), the id the
 * rv-home challenge proves (spec/test-vectors/rv-home.json).
 */
export async function homeId(staticPub, kemPub) {
  return sha256(concat(L('hid'), staticPub, kemPub));
}

/**
 * Check a person card: shape, the signature by its identity key, the roster
 * under that key and each Central's home id. Returns its fields. A card
 * arrives «sin comprobar»: only comparing words makes it a verified contact.
 */
export async function verifyPersonCard(signed) {
  checkPersonCard(signed);
  const b = signed.body;
  const ikPub = dec(b.ik_pub, 65, 'ik_pub');
  await mustVerify(ikPub, dec(signed.sig, 64, 'card sig'), concat(L('person-card'), canonicalBytes(b)), 'person card');
  const { body: rosterBody, devices } = await verifyRoster(ikPub, b.roster);
  for (const c of b.home?.centrals ?? []) {
    if (!equalCT(await homeId(dec(c.static, 65), dec(c.kem, KEM_PUB_LEN)), dec(c.hid, HASH_LEN))) throw new LinkError('identity', 'a Central home id does not match its keys');
  }
  return {
    ikPub,
    personId: await personId(ikPub),
    name: b.name,
    suite: b.suite,
    roster: b.roster,
    rosterBody,
    devices,
    photo: b.photo === undefined ? null : b64urlDecode(b.photo),
    home: b.home ?? null,
    info: b.info ?? null,
    handle: b.handle ?? null,
  };
}

/**
 * May this person card be written to through `record`? A shared card is
 * reached by resolving its handle (transport-mb.js lookupHandle) and sending
 * a request to the record's request inbox. `card` is a signed person card (one
 * verifyPersonCard accepted); `record` the directory record openHandleEntry
 * returned for card.body.handle. Passes only when the card carries a handle,
 * the record is the one for that same handle, and the record's identity key
 * is the card's `ik_pub`; else LinkError('identity') ('schema' for bad
 * shapes). A card without a handle is view-only: nothing writes to it.
 */
export function checkCardHandle(card, record) {
  checkPersonCard(card);
  const r = obj(record, 'directory record');
  if (typeof r.handle !== 'string' || !HANDLE_RE.test(r.handle)) throw new LinkError('schema', 'record handle');
  if (!isBytes(r.ikPub) || r.ikPub.length !== 65) throw new LinkError('schema', 'record identity key');
  if (card.body.handle === undefined) throw new LinkError('identity', 'the card names no handle: it is view-only');
  if (r.handle !== card.body.handle) throw new LinkError('identity', 'the record is for another handle');
  if (!equalCT(r.ikPub, dec(card.body.ik_pub, 65, 'ik_pub'))) throw new LinkError('identity', "the handle is another identity's");
  return true;
}

/** Is card update `a` older than `b` (both of one identity)? By the card's roster seq, then sent_at, then msg_id bytes. */
function olderCardUpdate(a, b) {
  const sa = int(a.body.card.body.roster.body.seq, 'roster seq');
  const sb = int(b.body.card.body.roster.body.seq, 'roster seq');
  if (sa !== sb) return sa < sb;
  return laterThan(b, a);
}

/**
 * A `card.update`: the sender's own new card (name, photo, info or home
 * changed), sent to every contact and group member. `from` is the sender's
 * person_id as the session verified it. Applies only if the card verifies and
 * is the sender's own; the receiver then replaces the stored card and the
 * routing to that person at once (review F1b C4). Returns verifyPersonCard's
 * fields.
 *
 * `held`: the content of the card.update that set the stored card of this
 * person, or null. Updates come in any order (two homes, retries, several
 * chats), so one older than the held one throws LinkError('stale') and the
 * stored card stays: older by the card's roster seq, then the update's
 * sent_at, then msg_id (as bytes). Every device keeps the same card, whatever
 * the order of arrival. A held update of another identity key does not
 * count: after an identity replacement the roster starts again at seq 0.
 */
export async function checkCardUpdate({ from, content }, { held = null } = {}) {
  const c = checkContent(content);
  if (c.kind !== 'card.update') throw new LinkError('schema', 'not a card update');
  const card = await verifyPersonCard(c.body.card);
  if (enc(card.personId) !== senderId(from, 'card update sender')) throw new LinkError('identity', 'a card update carries the sender\'s own card');
  if (held !== null) {
    const h = checkContent(held);
    if (h.kind !== 'card.update') throw new LinkError('schema', 'held is not a card update');
    if (h.body.card.body.ik_pub === c.body.card.body.ik_pub && olderCardUpdate(c, h)) throw new LinkError('stale', 'an older card update than the one held');
  }
  return card;
}

/** One cap per device of a verified card's roster, as [{ deviceId, cap }] (bytes). */
function capsFor(caps, devices) {
  if (caps.length !== devices.length) throw new LinkError('identity', 'one cap per device of the card');
  const want = new Set(devices.map((d) => enc(d.deviceId)));
  return caps.map((c) => {
    if (!want.delete(c.device_id)) throw new LinkError('identity', 'a cap for a device the card does not list');
    return { deviceId: dec(c.device_id, ID_LEN, 'device_id'), cap: dec(c.cap, ID_LEN, 'cap') };
  });
}

const personBytes = (p, what) => dec(senderId(p, what), ID_LEN, what);
/** This person's ids a request may name: the current one and up to 15 it replaced. */
const MAX_OWN_IDS = 16;

/**
 * A `request`, as handle.js openRequest opened it from a request inbox:
 * `ikPub` is the identity key that signed it for that inbox. `me` is this
 * person's person_id, or a list of them (the current one first, then the
 * ones it replaced), as bytes or base64url. The card must be the signer's
 * own, the chat the one-to-one chat of the two, and the caps one per device
 * of the card's roster: what this person's devices use to write to the
 * sender's devices once the request is accepted (review F1b C2, C6, C14).
 * A request is taken only from a request inbox: one that comes through a
 * session, and so through a group, is dropped there (session.js).
 * Returns { card (verifyPersonCard's fields), chatId, caps: [{ deviceId, cap }], text }.
 *
 * A CHILD'S DEVICE MUST pass `asChild: true`: a child has no handle (the kids
 * policy refuses one, handle.js sealHandleEntry a child's card) and a child's
 * device refuses every request, LinkError('policy'), whatever it carries.
 */
export async function checkRequest({ ikPub, content }, { me, asChild = false }) {
  if (asChild) throw new LinkError('policy', "a child's device refuses requests");
  const c = checkContent(content);
  if (c.kind !== 'request') throw new LinkError('schema', 'not a request');
  if (c.state_hash !== undefined) throw new LinkError('schema', 'a request names no group state');
  const card = await verifyPersonCard(c.body.card);
  if (!isBytes(ikPub) || !equalCT(card.ikPub, ikPub)) throw new LinkError('identity', "a request carries the signer's own card");
  let toMe = false;
  for (const m of list(Array.isArray(me) ? me : [me], MAX_OWN_IDS, 'me')) {
    if (enc(await dmChatId(card.personId, personBytes(m, 'me'))) === c.chat_id) toMe = true;
  }
  if (!toMe) throw new LinkError('identity', 'a request is for the one-to-one chat of the two');
  return { card, chatId: dec(c.chat_id, ID_LEN, 'chat_id'), caps: capsFor(c.body.caps, card.devices), text: c.body.text };
}

/**
 * A `request.accept`: the person a request went to took it. It comes through
 * a one-to-one session. `from` is the sender's person_id as the session
 * verified it, `to` the person_id the pending request went to (the handle
 * record's identity key) and `me` this person's person_id. Without a pending
 * request to `from`, the caller drops it. The card must be the sender's own,
 * the chat the one-to-one chat of the two, and the caps one per device of the
 * card's roster. Returns { card, chatId, caps: [{ deviceId, cap }] }.
 */
export async function checkRequestAccept({ from, content }, { me, to }) {
  const c = checkContent(content);
  if (c.kind !== 'request.accept') throw new LinkError('schema', 'not a request accept');
  if (c.state_hash !== undefined) throw new LinkError('schema', 'an accept names no group state');
  const sender = senderId(from, 'accept sender');
  if (sender !== senderId(to, 'request receiver')) throw new LinkError('identity', 'only the person a request went to accepts it');
  const card = await verifyPersonCard(c.body.card);
  if (enc(card.personId) !== sender) throw new LinkError('identity', "an accept carries the sender's own card");
  if (enc(await dmChatId(card.personId, personBytes(me, 'me'))) !== c.chat_id) throw new LinkError('identity', 'an accept is for the one-to-one chat of the two');
  return { card, chatId: dec(c.chat_id, ID_LEN, 'chat_id'), caps: capsFor(c.body.caps, card.devices) };
}

// ---------------------------------------------------------------- kinds

const signedShape = (o, what) => exactKeys(obj(o, what), ['body', 'sig']);

// A link preview's url: controls (C0, DEL, C1) and bidi controls; whitespace is the frozen list (trimWs).
const URL_UNSAFE = /[\u{0}-\u{1F}\u{7F}-\u{9F}\u{61C}\u{200E}\u{200F}\u{202A}-\u{202E}\u{2066}-\u{2069}]/u;
// What may stand before a previewed link in its text, and after it (then a space or the end).
const LINK_BEFORE = '([{<"\'«‹“‘¡¿';
const LINK_AFTER = '.,;:!?)]}>"\'»›”’…';
const isWs = (ch) => trimWs(ch) === '';

/**
 * Is `url` in `text` as a whole link: at the start or after a space or an
 * opening bracket or quote, and followed (after any closing punctuation) by a
 * space or the end? Then the preview describes a link the text shows, not
 * the head of a longer one («https://bank.example.evil.example») or one inside
 * another link's query.
 */
function linkInText(text, url) {
  for (let i = text.indexOf(url); i !== -1; i = text.indexOf(url, i + 1)) {
    if (i > 0 && !isWs(text[i - 1]) && !LINK_BEFORE.includes(text[i - 1])) continue;
    let j = i + url.length;
    while (j < text.length && LINK_AFTER.includes(text[j])) j++;
    if (j === text.length || isWs(text[j])) return true;
  }
  return false;
}

/**
 * A text's link preview, written by the sender; no image and no description,
 * and nobody fetches anything to show it. `url`: "https://" + host + an
 * optional path, query or fragment, at most MAX_PREVIEW_URL, without
 * whitespace, controls or userinfo, the host lower-case ASCII as HOST_RE (an
 * IDN as punycode), and verbatim in the text (linkInText). `domain`: exactly
 * the url's host without its port. `title`: a shown name of at most
 * MAX_PREVIEW_TITLE.
 */
function checkPreview(p, text) {
  exactKeys(obj(p, 'preview'), ['url', 'title', 'domain']);
  const url = str(p.url, MAX_PREVIEW_URL, 'preview url');
  if (!url.startsWith('https://')) throw new LinkError('schema', 'a preview url is https');
  if (URL_UNSAFE.test(url) || Array.from(url).some(isWs)) throw new LinkError('schema', 'preview url has whitespace or controls');
  const rest = url.slice('https://'.length);
  const end = rest.search(/[/?#]/);
  const host = end === -1 ? rest : rest.slice(0, end);
  // HOST_RE has no «@» either: a url with userinfo («https://bank.example@evil.example») never passes.
  if (!HOST_RE.test(host)) throw new LinkError('schema', 'preview url host');
  if (p.domain !== host.replace(/:[0-9]+$/, '')) throw new LinkError('schema', "preview domain is not the url's host");
  checkDisplayName(p.title, MAX_PREVIEW_TITLE, 'preview title');
  if (!linkInText(text, url)) throw new LinkError('schema', 'a preview is for a link in the text');
}

const BODIES = {
  text(b) {
    exactKeys(b, ['text'], ['reply_to', 'fwd', 'mentions', 'preview']);
    checkText(b.text, MAX_TEXT, 'text');
    if (b.reply_to !== undefined) checkReplyTo(b.reply_to);
    if (b.fwd !== undefined) checkFwd(b.fwd);
    if (b.mentions !== undefined) checkMentions(b.mentions);
    if (b.preview !== undefined) checkPreview(b.preview, b.text);
  },
  attach(b) {
    checkAttach(b);
  },
  elffuss(b) {
    exactKeys(b, ['text', 'asked_by', 'model'], ['memory']);
    checkText(b.text, MAX_TEXT, 'text');
    id16(b.asked_by, 'asked_by');
    checkDisplayName(b.model, MAX_MODEL, 'model');
    if (b.memory !== undefined && b.memory !== true) throw new LinkError('schema', 'memory');
  },
  card(b) {
    exactKeys(b, ['card']);
    checkPersonCard(b.card);
  },
  'card.update'(b) {
    exactKeys(b, ['card']);
    checkPersonCard(b.card);
  },
  edit(b) {
    exactKeys(b, ['msg_id', 'text']);
    id16(b.msg_id, 'msg_id');
    checkText(b.text, MAX_TEXT, 'text');
  },
  pin(b, c) {
    exactKeys(b, ['msg_id', 'author', 'until']);
    id16(b.msg_id, 'msg_id');
    id16(b.author, 'author');
    int(b.until, 'until');
    if (b.until !== 0 && !PIN_FOR.some((d) => b.until === c.sent_at + d)) throw new LinkError('schema', 'a pin lasts 24 h, 7 d or 30 d');
  },
  typing(b) {
    exactKeys(b, ['on']);
    if (typeof b.on !== 'boolean') throw new LinkError('schema', 'on');
  },
  // Live only, like typing (LIVE_ONLY), and only in one-to-one chats: a group shows no presence.
  presence(b, c) {
    exactKeys(b, ['on', 'ask']);
    if (typeof b.on !== 'boolean' || typeof b.ask !== 'boolean') throw new LinkError('schema', 'on and ask');
    if (b.ask && !b.on) throw new LinkError('schema', 'a device that asks shows itself online');
    if (c.state_hash !== undefined) throw new LinkError('schema', 'presence is only for one-to-one chats');
  },
  request(b) {
    exactKeys(b, ['card', 'text', 'caps']);
    checkPersonCard(b.card);
    // The first thing a stranger shows in «Solicitudes»: shown text, no controls or bidi characters.
    checkShownText(b.text, MAX_REQUEST_TEXT, 'request text');
    capsShape(b.caps);
  },
  'request.accept'(b) {
    exactKeys(b, ['card', 'caps']);
    checkPersonCard(b.card);
    capsShape(b.caps);
  },
  'group.change'(b) {
    exactKeys(b, ['state', 'by', 'sig']);
    obj(b.state, 'state');
    id16(b.by, 'by');
    dec(b.sig, 64, 'sig');
  },
  // At most eight changes, and as many as fit MAX_CONTENT (group.js header).
  'group.sync'(b) {
    exactKeys(b, ['chat_id', 'changes']);
    id16(b.chat_id, 'chat_id');
    if (list(b.changes, 8, 'changes').length < 1) throw new LinkError('schema', 'changes');
    for (const c of b.changes) BODIES['group.change'](obj(c, 'change'));
  },
  timer(b) {
    exactKeys(b, ['ttl']);
    if (b.ttl !== 0 && !TTLS.includes(b.ttl)) throw new LinkError('schema', 'timer is off (0), 24 h, 7 d or 90 d');
  },
  receipt(b) {
    exactKeys(b, ['upto', 'read']);
    const entries = Object.entries(obj(b.upto, 'upto'));
    if (entries.length < 1 || entries.length > 256) throw new LinkError('schema', 'upto');
    for (const [k, v] of entries) {
      id16(k, 'device_id');
      int(v, 'seq');
    }
    if (typeof b.read !== 'boolean') throw new LinkError('schema', 'read');
  },
  delete(b) {
    exactKeys(b, ['msg_id']);
    id16(b.msg_id, 'msg_id');
  },
  react(b) {
    exactKeys(b, ['msg_id', 'author', 'emoji']);
    id16(b.msg_id, 'msg_id');
    id16(b.author, 'author');
    if (b.emoji !== '' && !isEmoji(b.emoji)) throw new LinkError('schema', 'emoji');
  },
  roster(b) {
    exactKeys(b, ['rosters']);
    if (list(b.rosters, 16, 'rosters').length < 1) throw new LinkError('schema', 'rosters');
    for (const r of b.rosters) signedShape(r, 'roster');
  },
  rotation(b) {
    exactKeys(b, ['body', 'sig_old', 'sig_new']);
    obj(b.body, 'rotation body');
    dec(b.sig_old, 64, 'sig_old');
    dec(b.sig_new, 64, 'sig_new');
  },
  'session.reset'(b) {
    exactKeys(b, ['reason']);
    if (b.reason !== 'undecryptable' && b.reason !== 'restore') throw new LinkError('schema', 'reason');
  },
};

/** Kinds this module can check today. */
export const SUPPORTED = Object.freeze(Object.keys(BODIES));

/**
 * The latest sent_at (ms since the epoch): 2^42, in the year 2109. Every
 * engine formats it as a date; one past 8.64e15 makes Intl and toISOString
 * throw wherever the chat shows a time (review F1b,
 * semantics-sent-at-beyond-date-range). A pin dated here still ends inside
 * the Date range.
 */
export const MAX_SENT_AT = 2 ** 42;

/** Check a content object; returns it. */
/** Kinds that may disappear (`ttl`): what a member reads; not the chat's own bookkeeping. */
export const MAY_EXPIRE = Object.freeze(['text', 'attach', 'elffuss']);

export function checkContent(c) {
  exactKeys(obj(c, 'content'), ['v', 'kind', 'chat_id', 'msg_id', 'seq', 'sent_at', 'body'], ['state_hash', 'ttl']);
  if (c.ttl !== undefined) {
    if (!TTLS.includes(c.ttl)) throw new LinkError('schema', 'ttl is 24 h, 7 d or 90 d');
    if (!MAY_EXPIRE.includes(c.kind)) throw new LinkError('schema', 'only text, attach and elffuss disappear');
  }
  if (c.v !== 1) throw new LinkError('schema', 'content version');
  if (!KINDS.includes(c.kind)) throw new LinkError('schema', 'unknown kind');
  const check = BODIES[c.kind];
  if (!check) throw new LinkError('schema', `kind ${c.kind} is not handled yet`);
  id16(c.chat_id, 'chat_id');
  id16(c.msg_id, 'msg_id');
  int(c.seq, 'seq');
  range(c.sent_at, 0, MAX_SENT_AT, 'sent_at');
  if (c.state_hash !== undefined) dec(c.state_hash, HASH_LEN, 'state_hash');
  check(obj(c.body, 'body'), c);
  return c;
}

export function encodeContent(c) {
  checkContent(c);
  const b = canonicalBytes(c);
  if (b.length > MAX_CONTENT) throw new LinkError('length', 'content too large');
  return b;
}

export function decodeContent(bytes) {
  if (bytes.length > MAX_CONTENT) throw new LinkError('length', 'content too large');
  return checkContent(parseCanonical(bytes, { maxLength: MAX_CONTENT }));
}

// ---------------------------------------------------------------- rules over two messages

// Kinds a device sends to every member of a chat: what the edit rule may read.
const TO_EVERYONE = Object.freeze(['text', 'attach', 'elffuss', 'card', 'edit', 'pin', 'react', 'delete']);

/**
 * May `edit` change `original`? Both are { from, device, content }: `from`
 * is the sender's person_id and `device` the sending device_id (base64url or
 * bytes), both as the session verified them, and `content` the message. Only the author's device that sent it edits a text (or an
 * attachment's caption) in the same chat, dated at most EDIT_WINDOW after the
 * original's sent_at by the edit's own sent_at, so a device that was offline
 * judges a late delivery as everyone else does.
 *
 * The two sent_at are the sender's word, so a modified client could backdate
 * an edit. `between` catches that while the device keeps talking in the chat:
 * pass the messages held from that device in this chat (any order,
 * { content }). The edit is refused when one of them sent to every member
 *  - comes after the original and before the edit (by seq) and is dated more
 *    than EDIT_WINDOW + CLOCK_SKEW after the original, or
 *  - is another message with the edit's own seq: seq is per device and chat
 *    and strictly increasing, so a repeated one is a modified client's, which
 *    took a seq already spent to slip a late edit in (review F1b,
 *    conformance-sender-clock-trusted).
 * Every member reads the same messages, so every member decides the same once
 * it holds them: check again when a gap in seq fills. A gap the device left on
 * purpose, or a device silent in the chat since, cannot be told from an honest
 * edit without a clock: such an edit still shows «editado», and a quote keeps
 * the original.
 *
 * The receiver's own clock plays no part: an honest edit is never dropped by
 * a device whose clock is slow (review F1b C28).
 */
export function checkEdit(original, edit, { between = [] } = {}) {
  const o = checkContent(obj(original, 'original').content);
  const e = checkContent(obj(edit, 'edit').content);
  if (e.kind !== 'edit') throw new LinkError('schema', 'not an edit');
  if (o.kind !== 'text' && o.kind !== 'attach') throw new LinkError('schema', 'only a text or a caption is edited');
  if (e.chat_id !== o.chat_id || e.body.msg_id !== o.msg_id) throw new LinkError('schema', 'the edit is for another message');
  if (senderId(edit.from, 'edit sender') !== senderId(original.from, 'original sender')) throw new LinkError('identity', 'only the author edits a message');
  if (senderId(edit.device, 'edit device') !== senderId(original.device, 'original device')) throw new LinkError('identity', 'only the device that sent a message edits it');
  if (e.sent_at < o.sent_at || e.sent_at - o.sent_at > EDIT_WINDOW) throw new LinkError('range', 'a message is edited within 15 minutes');
  if (e.seq <= o.seq) throw new LinkError('range', 'an edit comes after its message');
  for (const m of list(between, Infinity, 'between')) {
    const c = obj(m, 'message').content;
    if (!c || c.chat_id !== o.chat_id || !TO_EVERYONE.includes(c.kind)) continue;
    if (c.seq === e.seq && c.msg_id !== e.msg_id) throw new LinkError('range', 'the edit repeats a seq the device already used');
    if (!(c.seq > o.seq && c.seq < e.seq)) continue;
    if (c.sent_at > o.sent_at + EDIT_WINDOW + CLOCK_SKEW) throw new LinkError('range', 'the device spoke after the edit window and before the edit');
  }
  return true;
}

/**
 * When a pin stops showing on this device (ms), or 0 for an unpin. A pin's
 * `until` is checked against its own sent_at, which the sender chooses, so
 * this device's arrival time bounds it: never later than the longest pin
 * after the pin arrived here (review F1b C25, C27). Pins already expire on
 * each device's own clock, so this adds no new kind of divergence.
 */
export function pinExpiry(content, arrivedAt) {
  const c = checkContent(content);
  if (c.kind !== 'pin') throw new LinkError('schema', 'not a pin');
  if (c.body.until === 0) return 0;
  if (!Number.isSafeInteger(arrivedAt) || arrivedAt < 0) throw new LinkError('range', 'arrival time');
  return Math.min(c.body.until, arrivedAt + PIN_FOR[PIN_FOR.length - 1]);
}

/**
 * Is `answer` (kind `elffuss`) the asker's own Elffuss answering `question`?
 * Both are { from, content }. Somebody else's Elffuss never answers: the
 * answer comes from the person who asked, in the chat they asked in. The
 * question is a text or a captioned attachment that asks Elffuss: it mentions
 * «elffuss», or it replies to an Elffuss answer (`repliedTo`: the message its
 * reply_to names, as this device holds it, or null). The asker writes both
 * messages, so this keeps honest clients consistent; the label is always the
 * verified sender's: «Elffuss de <sender>» (review F1b C16, C30).
 */
export function checkAnswer(question, answer, { repliedTo = null } = {}) {
  const q = checkContent(obj(question, 'question').content);
  const a = checkContent(obj(answer, 'answer').content);
  if (a.kind !== 'elffuss') throw new LinkError('schema', 'not an Elffuss answer');
  if (q.kind !== 'text' && !(q.kind === 'attach' && q.body.caption !== undefined)) throw new LinkError('schema', 'Elffuss answers a text or a caption');
  if (a.chat_id !== q.chat_id || a.body.asked_by !== q.msg_id) throw new LinkError('schema', 'the answer is for another message');
  if (senderId(answer.from, 'answer sender') !== senderId(question.from, 'question sender')) throw new LinkError('identity', "only the asker's Elffuss answers");
  const mentioned = Array.isArray(q.body.mentions) && q.body.mentions.includes('elffuss');
  let repliesToElffuss = false;
  if (!mentioned && q.body.reply_to !== undefined && repliedTo) {
    const r = checkContent(obj(repliedTo, 'replied message').content);
    repliesToElffuss = r.kind === 'elffuss' && r.chat_id === q.chat_id && r.msg_id === q.body.reply_to.msg_id && senderId(repliedTo.from, 'replied sender') === q.body.reply_to.author;
  }
  if (!mentioned && !repliesToElffuss) throw new LinkError('schema', 'the question does not ask Elffuss');
  return true;
}

/**
 * One answer per question: among the answers held for one asked_by (all
 * passed checkAnswer), the first by sent_at, then the lower msg_id. Every
 * member keeps the same one, whichever arrived first.
 */
export function pickAnswer(answers) {
  if (!answers.length) throw new LinkError('schema', 'no answer to pick');
  let best = null;
  for (const x of answers) {
    const c = checkContent(obj(x, 'answer').content);
    if (best && c.body.asked_by !== best.body.asked_by) throw new LinkError('schema', 'answers to different questions');
    if (!best || laterThan(best, c)) best = c;
  }
  return answers.find((x) => x.content.msg_id === best.msg_id);
}

/**
 * Where a chat keeps a message: msg_id is the sender's choice, so a message is
 * known by (chat_id, author person_id, msg_id) and two members' msg_ids never
 * collide (review F1b C10). An edit, a delete and an Elffuss answer name the
 * sender's own message; a reply, a reaction and a pin name the author.
 */
export function messageKey(chatId, author, msgId) {
  return `${id16(chatId, 'chat_id')}.${senderId(author, 'author')}.${id16(msgId, 'msg_id')}`;
}

// ---------------------------------------------------------------- shown state
//
// Reactions, pins, edits and deletes arrive in any order and some members
// miss some for a while. The shown state is computed from the set held, never
// from the order of arrival, so members who hold the same events show the same
// thing (review F1b C11, C17). Between two events, the later sent_at wins,
// then the higher msg_id (as bytes). sent_at is the sender's word: a member can
// only move their own reaction that way; between pins, the chat's who-may-pin
// rule (maySend) has already been applied by the caller.

function laterThan(a, b) {
  if (a.sent_at !== b.sent_at) return a.sent_at > b.sent_at;
  return compareBytes(dec(a.msg_id, ID_LEN), dec(b.msg_id, ID_LEN)) > 0;
}

/**
 * Reactions to show, from every `react` held in a chat: { from, content }
 * with `from` verified. Per message and reactor the latest wins, and '' takes
 * it away. Returns Map(messageKey → Map(reactor person_id → emoji)).
 */
export function reactionsView(events) {
  const last = new Map();
  for (const e of events) {
    const c = checkContent(obj(e, 'reaction').content);
    if (c.kind !== 'react') throw new LinkError('schema', 'not a reaction');
    const who = senderId(e.from, 'reactor');
    const k = `${messageKey(c.chat_id, c.body.author, c.body.msg_id)}|${who}`;
    const cur = last.get(k);
    if (!cur || laterThan(c, cur.c)) last.set(k, { c, who });
  }
  const out = new Map();
  for (const { c, who } of last.values()) {
    if (c.body.emoji === '') continue;
    const k = messageKey(c.chat_id, c.body.author, c.body.msg_id);
    if (!out.has(k)) out.set(k, new Map());
    out.get(k).set(who, c.body.emoji);
  }
  return out;
}

/**
 * Pinned messages to show now, from every `pin` held in a chat:
 * { from, content, arrivedAt } (arrivedAt: this device's clock when it
 * arrived). Per message the latest pin or unpin wins; a pin shows until
 * pinExpiry; at most MAX_PINS, the most recently pinned first. Returns
 * [{ key, author, msg_id, until }].
 */
export function pinsView(events, now) {
  if (!Number.isSafeInteger(now)) throw new LinkError('range', 'now');
  const last = new Map();
  for (const e of events) {
    const c = checkContent(obj(e, 'pin').content);
    if (c.kind !== 'pin') throw new LinkError('schema', 'not a pin');
    const k = messageKey(c.chat_id, c.body.author, c.body.msg_id);
    const cur = last.get(k);
    if (!cur || laterThan(c, cur.c)) last.set(k, { c, until: pinExpiry(c, e.arrivedAt) });
  }
  return [...last.entries()]
    .filter(([, { until }]) => until > now)
    .sort(([, a], [, b]) => (laterThan(a.c, b.c) ? -1 : 1))
    .slice(0, MAX_PINS)
    .map(([key, { c, until }]) => ({ key, author: c.body.author, msg_id: c.body.msg_id, until }));
}

/**
 * What a message shows after its edits and deletes, all from its author (the
 * caller ran checkEdit on each edit and checked each delete's sender): a
 * delete is final, whatever edit came later; else the latest edit's text.
 * Returns { deleted, text, edited }.
 */
export function messageView(original, edits = [], deletes = []) {
  const o = checkContent(obj(original, 'original').content);
  const base = o.kind === 'attach' ? (o.body.caption ?? '') : (o.body.text ?? '');
  if (deletes.length) return { deleted: true, text: '', edited: false };
  let best = null;
  for (const e of edits) {
    const c = checkContent(obj(e, 'edit').content);
    if (c.kind !== 'edit' || c.body.msg_id !== o.msg_id || c.chat_id !== o.chat_id) throw new LinkError('schema', 'the edit is for another message');
    if (!best || laterThan(c, best)) best = c;
  }
  return best ? { deleted: false, text: best.body.text, edited: true } : { deleted: false, text: base, edited: false };
}

/**
 * One-to-one chat id, computed once when the contact is made and stored: it
 * survives an identity replacement.
 */
export async function dmChatId(personA, personB) {
  const [lo, hi] = compareBytes(personA, personB) < 0 ? [personA, personB] : [personB, personA];
  return (await sha256(concat(L('dm'), lo, hi))).slice(0, ID_LEN);
}
