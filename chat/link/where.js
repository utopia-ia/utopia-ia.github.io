// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Where a turn runs (spec §23.1, §14.8): decided per turn, switching only
// between turns, never in the middle of one.
//   1. a conversation pinned «Solo en este aparato» → here, always
//   2. use_hub, a live session and a model the Central offers → the Central,
//      but after a loss only once the session has answered K pings (hysteresis)
//   3. else this device's own model
// A turn that loses the Central midway keeps its partial answer, marked
// «(cortado)», and runs again here (setting «Seguir solo en este aparato si se
// corta», on by default).
// The Central's own computer (spec local-profiles FR-086) always asks the
// Central: it has no model of its own and no «Solo en este aparato».

export const RETURN_PINGS = 2; // K (§23.1); a config value, small for F1

export function createRouter(link) {
  let lostAt = 0; // when a turn last lost the Central (0: never)
  return {
    /** 'central' | 'local' for the next turn of `conv`. */
    pick(conv) {
      const s = link.status;
      if (s.hub?.local) return 'central';
      if (conv?.pinnedLocal) return 'local';
      if (s.status !== 'online' || !s.hub?.use_hub || !s.hub?.models?.length) return 'local';
      if (lostAt && link.okPings < RETURN_PINGS) return 'local';
      return 'central';
    },
    lost() {
      lostAt = Date.now();
    },
    returned() {
      lostAt = 0;
    },
    label(where) {
      return where === 'central' ? 'en tu Central' : /iPad|Tablet/i.test(navigator.userAgent) ? 'en este aparato' : /Mobi|iPhone|Android/i.test(navigator.userAgent) ? 'en este móvil' : 'en este aparato';
    },
  };
}
