// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// The in-app QR scanner (spec §5.3): camera in the link.elffuss.com frame,
// decoded locally by BarcodeDetector where the browser has it, otherwise by
// the vendored, pinned jsQR (Apache-2.0, a classic script that defines
// self.jsQR). Nothing leaves the device; the text goes straight to the strict
// parser of the core, which does no I/O.

const PREFIX = 'https://link.elffuss.com/p#';
const INSTALL = 'https://link.elffuss.com/p';

export async function scanQr(video, { signal, onNotOurs } = {}) {
  // Asked a little sharper than a browser's default (often 640×480), so a code read at arm's length keeps its detail.
  const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
  try {
    video.srcObject = stream;
    video.muted = true;
    video.setAttribute('playsinline', '');
    await video.play().catch(() => {});
    const canvas = document.createElement('canvas');
    const g = canvas.getContext('2d', { willReadFrequently: true });
    const det = 'BarcodeDetector' in globalThis ? new BarcodeDetector({ formats: ['qr_code'] }) : null;
    for (;;) {
      if (signal?.aborted) throw signal.reason ?? new DOMException('stopped', 'AbortError');
      await new Promise((r) => setTimeout(r, 120));
      const w = video.videoWidth;
      const h = video.videoHeight;
      if (!w || !h) continue;
      canvas.width = w;
      canvas.height = h;
      g.drawImage(video, 0, 0, w, h);
      let text = null;
      if (det) {
        try {
          text = (await det.detect(canvas))[0]?.rawValue ?? null;
        } catch {
          text = null;
        }
      }
      if (!text && globalThis.jsQR) text = globalThis.jsQR(g.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: 'dontInvert' })?.data ?? null;
      if (!text) continue;
      if (text.startsWith(PREFIX) && text.length <= 256) return text;
      // The Central's step-1 code (only the address, to install) is what people point at first (the owner, 2026-11-27).
      onNotOurs?.(text === INSTALL ? 'install' : 'other');
    }
  } finally {
    for (const t of stream.getTracks()) t.stop();
    video.srcObject = null;
  }
}
