// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// A photo a device sends to its Central (task 'image-to-image', 2026-12-05: a child's photo made into a story
// picture). Read here without decoding anything: its kind from its first bytes and its size from its header, so the
// Central refuses a file that is not what it says before any image decoder sees it.

export const PHOTO_MAX_SIDE = 1024;

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/**
 * {mime, width, height} of a JPEG or PNG whose header says so and whose sides are within `maxSide`, else null.
 * PNG: the first chunk is a well-formed IHDR. JPEG: the first start-of-frame marker, reached through the segments'
 * own lengths.
 */
export function photoShape(b, maxSide = PHOTO_MAX_SIDE) {
  if (!(b instanceof Uint8Array) || b.length < 24) return null;
  const ok = (s) => (s && s.width >= 1 && s.height >= 1 && s.width <= maxSide && s.height <= maxSide ? s : null);
  if (PNG_SIG.every((x, i) => b[i] === x)) {
    const u32 = (o) => ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3];
    if (u32(8) !== 13 || String.fromCharCode(b[12], b[13], b[14], b[15]) !== 'IHDR') return null;
    return ok({ mime: 'image/png', width: u32(16), height: u32(20) });
  }
  if (b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) return null;
      const m = b[i + 1];
      if (m === 0xff) { i += 1; continue; } // fill byte
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; } // markers without a length
      if (m === 0xd9 || m === 0xda) return null; // end of image or start of scan before any frame header
      const len = (b[i + 2] << 8) | b[i + 3];
      if (len < 2) return null;
      // SOF0..SOF15, except DHT (C4), JPG (C8) and DAC (CC)
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
        return ok({ mime: 'image/jpeg', height: (b[i + 5] << 8) | b[i + 6], width: (b[i + 7] << 8) | b[i + 8] });
      }
      i += 2 + len;
    }
    return null;
  }
  return null;
}
