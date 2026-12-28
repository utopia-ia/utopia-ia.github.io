// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// What an image's header says, read before any decoder sees the image (review
// F1b, «inline image decode bombs»). A few kilobytes can declare 16 383 ×
// 16 383 pixels, a gigabyte to decode, or thousands of animation frames, or
// carry where a photo was taken. imageInfo reads a JPEG, WebP, PNG or GIF and
// returns { mime, w, h, frames, meta, location }:
//
//   w, h      what a decoder allocates: a JPEG's frame, a WebP's canvas, a
//             PNG's IHDR, a GIF's screen grown to its widest frame
//   frames    1 for a still image, else the animation's frames
//   meta      metadata is there: Exif, XMP, IPTC or anything else (a PNG's
//             text chunks count too)
//   location  it may say where, when or by whom. In a JPEG or WebP: anything
//             but what a browser's own encoder writes, wherever it sits, and
//             any byte after the image. A browser writes JFIF, an ICC profile
//             (Chromium), Exif with only the layout, colour space and size,
//             and an empty IPTC record with its digest (WebKit). In a PNG: its
//             text chunks, or Exif beyond those tags. What it cannot read
//             counts as yes. (Review of 498fa95: a deny-list let GPS through
//             after the frame header, in the Exif directory, in Photoshop's
//             XMP and Exif resources, in APP11 and after the end.)
//
// A JPEG is walked from its start marker to its end marker, the entropy-coded
// data stepped over: exactly one frame header, since a decoder may size the
// image from any of them, and no hierarchical mode. A WebP is read to the end
// of its RIFF. Bytes it cannot read plainly throw LinkError('schema'): a
// structure that ends early, a length that runs past the end, an unknown
// type. message.js says what each use allows.

import { LinkError, isBytes } from '../core/bytes.js';

const bad = (what) => new LinkError('schema', `image: ${what}`);
const u16be = (b, i) => (b[i] << 8) | b[i + 1];
const u16le = (b, i) => b[i] | (b[i + 1] << 8);
const u24le = (b, i) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16);
const u32le = (b, i) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;
const u32be = (b, i) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
const ascii = (b, i, n) => String.fromCharCode(...b.subarray(i, i + n));

/** { mime, w, h, frames, meta, location } from the header of a JPEG, WebP, PNG or GIF. */
export function imageInfo(b) {
  if (!isBytes(b)) throw bad('bytes');
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return jpeg(b);
  if (b.length >= 12 && ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 4) === 'WEBP') return webp(b);
  if (b.length >= 8 && ascii(b, 0, 8) === '\x89PNG\r\n\x1a\n') return png(b);
  if (b.length >= 6 && (ascii(b, 0, 6) === 'GIF87a' || ascii(b, 0, 6) === 'GIF89a')) return gif(b);
  throw bad('not a JPEG, WebP, PNG or GIF');
}

// ---------------------------------------------------------------- metadata

const EXIF_ID = 'Exif\0\0';
const PHOTOSHOP_ID = 'Photoshop 3.0\0';

// Exif as a browser's canvas writes it: IFD0 with the layout tags (orientation,
// resolution, YCbCr positioning) and the Exif pointer; the Exif directory with
// its version, colour space and size; no second image (IFD1). Any other tag
// (a GPS or Interop pointer, a maker note, a date, an owner, a serial number,
// a description or a comment) counts as saying where.
const IFD0_TAGS = new Set([0x0112, 0x011a, 0x011b, 0x0128, 0x0213, 0x8769]);
const EXIF_TAGS = new Set([0x9000, 0x9101, 0xa000, 0xa001, 0xa002, 0xa003]);

/** Does a TIFF block (Exif) in b[start, end) hold anything but those tags? What it cannot read counts as yes. */
function exifSaysWhere(b, start, end) {
  if (end - start < 8) return true;
  const le = ascii(b, start, 2) === 'II';
  if (!le && ascii(b, start, 2) !== 'MM') return true;
  const u16 = (i) => (le ? u16le(b, i) : u16be(b, i));
  const u32 = (i) => (le ? u32le(b, i) : u32be(b, i));
  if (u16(start + 2) !== 42) return true;
  // One directory, or null when it cannot be read or lists a tag outside `tags`.
  const dir = (off, tags) => {
    if (off < 8 || off > end - start - 6) return null;
    const at = start + off;
    const n = u16(at);
    if (n > (end - at - 6) / 12) return null;
    let sub = null;
    for (let k = 0; k < n; k++) {
      const e = at + 2 + 12 * k;
      if (!tags.has(u16(e))) return null;
      if (u16(e) === 0x8769) sub = u32(e + 8);
    }
    return { next: u32(at + 2 + 12 * n), sub };
  };
  const ifd0 = dir(u32(start + 4), IFD0_TAGS);
  if (!ifd0 || ifd0.next !== 0) return true;
  if (ifd0.sub === null) return false;
  const exif = dir(ifd0.sub, EXIF_TAGS);
  return !exif || exif.next !== 0;
}

/**
 * Does a Photoshop block (APP13) in b[start, end) hold anything but an empty
 * IPTC record (0x0404) and its digest (0x0425, at most 16 bytes), as WebKit
 * writes them? XMP (0x0424), Exif (0x0422), a thumbnail or any other resource
 * counts as yes, and so does what it cannot read. Resources: "8BIM", an id, a
 * name padded to even, a size and data padded to even.
 */
function iptcSaysWhere(b, start, end) {
  if (end - start < PHOTOSHOP_ID.length || ascii(b, start, PHOTOSHOP_ID.length) !== PHOTOSHOP_ID) return true;
  for (let i = start + PHOTOSHOP_ID.length; i < end; ) {
    if (i + 12 > end || ascii(b, i, 4) !== '8BIM') return true;
    const id = u16be(b, i + 4);
    const data = i + 6 + ((b[i + 6] + 2) & ~1) + 4;
    if (data > end) return true;
    const n = u32be(b, data - 4);
    if (n > end - data) return true;
    if (!((id === 0x0404 && n === 0) || (id === 0x0425 && n <= 16))) return true;
    i = data + n + (n & 1);
  }
  return false;
}

// ---------------------------------------------------------------- JPEG

// Frame headers: SOF0…SOF15 but DHT (C4), JPG (C8) and DAC (CC), and JPEG-LS's SOF55 (F7).
const FRAME = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf, 0xf7]);
// Tables a decoder reads: DHT, DAC, DNL, DQT, DRI.
const TABLES = new Set([0xc4, 0xcc, 0xdc, 0xdb, 0xdd]);
// Segments that say nothing of the photo: JFIF, an ICC profile (colour), Adobe's colour transform.
const COLOUR = new Map([
  [0xe0, 'JFIF\0'],
  [0xe2, 'ICC_PROFILE\0'],
  [0xee, 'Adobe'],
]);

/** What one segment b[at, end) of marker `m` carries: { meta, location }. */
function jpegSegment(b, m, at, end) {
  if (TABLES.has(m)) return { meta: false, location: false };
  const id = COLOUR.get(m);
  if (id && end - at >= id.length && ascii(b, at, id.length) === id) return { meta: false, location: false };
  if (m === 0xe1 && end - at >= EXIF_ID.length && ascii(b, at, EXIF_ID.length) === EXIF_ID) return { meta: true, location: exifSaysWhere(b, at + EXIF_ID.length, end) };
  if (m === 0xed) return { meta: true, location: iptcSaysWhere(b, at, end) };
  // XMP, MPF, JUMBF (C2PA), a comment, any other APPn or marker: it may say anything.
  return { meta: true, location: true };
}

function jpeg(b) {
  let meta = false;
  let location = false;
  let frame = null;
  let scans = 0;
  const ends = () => bad(!frame ? 'JPEG ends before its frame header' : scans ? 'JPEG ends before its end marker' : 'JPEG ends before its scan');
  for (let i = 2; ; ) {
    while (b[i] === 0xff && b[i + 1] === 0xff) i++; // fill bytes before a marker
    if (i + 2 > b.length) throw ends();
    if (b[i] !== 0xff) throw bad('JPEG marker');
    const m = b[i + 1];
    if (m === 0xd9 && scans) {
      // The end. A byte after it (a second image MPF indexes, or anything) is no browser's.
      if (i + 2 < b.length) location = meta = true;
      return { mime: 'image/jpeg', w: frame.w, h: frame.h, frames: 1, meta, location };
    }
    // Markers without a length (SOI, EOI, RSTn, TEM) have no place between segments, nor a scan before the frame header.
    if (m === 0x00 || m === 0x01 || (m >= 0xd0 && m <= 0xd9) || (m === 0xda && !frame)) throw bad(frame ? 'JPEG marker' : 'JPEG marker before its frame header');
    if (i + 4 > b.length) throw ends();
    const n = u16be(b, i + 2);
    if (n < 2 || i + 2 + n > b.length) throw bad('JPEG segment length');
    if (m === 0xde || m === 0xdf) throw bad('JPEG hierarchical mode'); // DHP, EXP
    if (FRAME.has(m)) {
      if (frame) throw bad('JPEG has more than one frame header');
      if (n < 11) throw bad('JPEG frame header');
      const h = u16be(b, i + 5);
      const w = u16be(b, i + 7);
      if (!w || !h) throw bad('JPEG size'); // a height of 0 waits for a DNL marker: refused
      frame = { w, h };
      i += 2 + n;
    } else if (m === 0xda) {
      // A scan: its header, then entropy-coded data up to the next marker (FF00 is a data byte; RSTn sit inside).
      scans++;
      i += 2 + n;
      for (;;) {
        i = b.indexOf(0xff, i);
        if (i === -1 || i + 1 >= b.length) throw ends();
        const x = b[i + 1];
        if (x === 0x00 || (x >= 0xd0 && x <= 0xd7)) i += 2;
        else if (x === 0xff) i += 1;
        else break;
      }
    } else {
      const s = jpegSegment(b, m, i + 4, i + 2 + n);
      // Metadata after a scan is no browser's either.
      const late = scans > 0 && ((m >= 0xe0 && m <= 0xef) || m === 0xfe);
      meta ||= s.meta || late;
      location ||= s.location || late;
      i += 2 + n;
    }
  }
}

// ---------------------------------------------------------------- WebP

const VP8X_ANIM = 0x02;
const VP8X_META = 0x08 | 0x04; // EXIF, XMP

function webp(b) {
  const size = u32le(b, 4);
  if (size < 4 || size > b.length - 8) throw bad('WebP size');
  const end = 8 + size;
  // A byte past the RIFF (a chunk a reader may still take, or anything) is no browser's.
  const after = b.length > end;
  let vp8x = null;
  let image = null;
  let frames = 0;
  let anim = false;
  let meta = false;
  let location = false;
  for (let i = 12; i < end; ) {
    if (i + 8 > end) throw bad('WebP chunk header');
    const id = ascii(b, i, 4);
    const n = u32le(b, i + 4);
    const at = i + 8;
    if (n > end - at) throw bad('WebP chunk size');
    if (i === 12 && id !== 'VP8 ' && id !== 'VP8L' && id !== 'VP8X') throw bad('WebP starts with VP8, VP8L or VP8X');
    if (i > 12 && !vp8x) throw bad('a simple WebP holds its image alone');
    if (id === 'VP8X') {
      if (i !== 12 || n < 10) throw bad('WebP VP8X');
      vp8x = { flags: b[at], w: 1 + u24le(b, at + 4), h: 1 + u24le(b, at + 7) };
    } else if (id === 'VP8 ' || id === 'VP8L') {
      if (image) throw bad('WebP holds one image');
      image = id === 'VP8 ' ? vp8(b, at, n) : vp8l(b, at, n);
    } else if (id === 'ANMF') frames++;
    else if (id === 'ANIM') anim = true;
    else if (id === 'EXIF') {
      // A TIFF block, which some writers start with the JPEG's "Exif\0\0".
      meta = true;
      const skip = n >= EXIF_ID.length && ascii(b, at, EXIF_ID.length) === EXIF_ID ? EXIF_ID.length : 0;
      location ||= exifSaysWhere(b, at + skip, at + n);
    } else if (id !== 'ICCP' && id !== 'ALPH') {
      // XMP, or a chunk a writer names as it likes ('XMP\0'…): it may say anything.
      meta = true;
      location = true;
    }
    i = at + n + (n & 1);
  }
  if (!vp8x && !image) throw bad('WebP without an image');
  if (!vp8x) return { mime: 'image/webp', w: image.w, h: image.h, frames: 1, meta: after, location: after };
  meta ||= after || (vp8x.flags & VP8X_META) !== 0;
  location ||= after;
  if (vp8x.flags & VP8X_ANIM) {
    // An animation's images live in its frames, each inside the canvas.
    if (image || !anim || !frames) throw bad('WebP animation');
    return { mime: 'image/webp', w: vp8x.w, h: vp8x.h, frames, meta, location };
  }
  if (anim || frames) throw bad('WebP frames without the animation flag');
  if (!image) throw bad('WebP without an image');
  if (image.w !== vp8x.w || image.h !== vp8x.h) throw bad('WebP image and canvas differ');
  return { mime: 'image/webp', w: vp8x.w, h: vp8x.h, frames: 1, meta, location };
}

/** Lossy: a key frame's tag (3 bytes), the start code 9d 01 2a, then 14-bit width and height. */
function vp8(b, at, n) {
  if (n < 10 || b[at] & 1 || b[at + 3] !== 0x9d || b[at + 4] !== 0x01 || b[at + 5] !== 0x2a) throw bad('VP8 key frame');
  const w = u16le(b, at + 6) & 0x3fff;
  const h = u16le(b, at + 8) & 0x3fff;
  if (!w || !h) throw bad('VP8 size');
  return { w, h };
}

/** Lossless: the signature 2f, then width − 1 and height − 1 in 14 bits each, alpha, and version 0. */
function vp8l(b, at, n) {
  if (n < 5 || b[at] !== 0x2f) throw bad('VP8L header');
  const bits = u32le(b, at + 1);
  if (bits >>> 29) throw bad('VP8L version');
  return { w: (bits & 0x3fff) + 1, h: ((bits >>> 14) & 0x3fff) + 1 };
}

// ---------------------------------------------------------------- PNG

// Text chunks may hold XMP or anything else.
const PNG_TEXT = new Set(['iTXt', 'tEXt', 'zTXt']);

function png(b) {
  if (b.length < 33 || u32be(b, 8) !== 13 || ascii(b, 12, 4) !== 'IHDR') throw bad('PNG IHDR');
  const w = u32be(b, 16);
  const h = u32be(b, 20);
  if (!w || !h || w > 0x7fffffff || h > 0x7fffffff) throw bad('PNG size');
  let frames = 1;
  let meta = false;
  let location = false;
  // The chunks before the image data: acTL makes an animated PNG.
  for (let i = 33; ; ) {
    if (i + 12 > b.length) throw bad('PNG ends before its image data');
    const n = u32be(b, i);
    const id = ascii(b, i + 4, 4);
    if (n > 0x7fffffff || n > b.length - i - 12) throw bad('PNG chunk length');
    if (id === 'IDAT') break;
    if (id === 'acTL') {
      if (n < 8) throw bad('PNG acTL');
      frames = u32be(b, i + 8);
      if (!frames) throw bad('PNG animation without frames');
    }
    if (id === 'eXIf') {
      meta = true;
      location ||= exifSaysWhere(b, i + 8, i + 8 + n);
    } else if (PNG_TEXT.has(id)) {
      meta = true;
      location = true;
    }
    i += 12 + n;
  }
  return { mime: 'image/png', w, h, frames, meta, location };
}

// ---------------------------------------------------------------- GIF

const colorTable = (flags) => (flags & 0x80 ? 3 << ((flags & 7) + 1) : 0);

/** Past a run of sub-blocks (a length byte, then that many bytes) and its 0 terminator. */
function subBlocks(b, i) {
  while (i < b.length && b[i] !== 0) i += 1 + b[i];
  return i + 1;
}

function gif(b) {
  if (b.length < 13) throw bad('GIF header');
  let w = u16le(b, 6);
  let h = u16le(b, 8);
  let frames = 0;
  let meta = false;
  for (let i = 13 + colorTable(b[10]); i < b.length; ) {
    const t = b[i];
    if (t === 0x3b) break; // trailer
    if (t === 0x21) {
      // An extension: its label, then sub-blocks. XMP rides in an application extension.
      if (b[i + 1] === 0xff && b[i + 2] === 11 && i + 11 <= b.length && ascii(b, i + 3, 8) === 'XMP Data') meta = true;
      i = subBlocks(b, i + 2);
    } else if (t === 0x2c) {
      // An image: left, top, width, height, flags; a local color table; the LZW code size; the data.
      if (i + 10 > b.length) throw bad('GIF image descriptor');
      w = Math.max(w, u16le(b, i + 1) + u16le(b, i + 5));
      h = Math.max(h, u16le(b, i + 3) + u16le(b, i + 7));
      frames++;
      i = subBlocks(b, i + 10 + colorTable(b[i + 9]) + 1);
    } else throw bad('GIF block');
  }
  if (!frames) throw bad('GIF without an image');
  if (!w || !h) throw bad('GIF size');
  return { mime: 'image/gif', w, h, frames, meta, location: meta };
}
