// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Wire format between a Link page and the rendezvous mailbox (spec §6.6, §7.1).
// One binary WebSocket message per operation, every operation an exact size:
// anything else closes the socket. Frames are always exactly FRAME (4096) bytes,
// already end-to-end encrypted and padded by the core (§6.9); the mailbox never
// looks inside them.
//
//   page -> mailbox
//     0x01 SUB      tok[32] inst[16]               subscribe id = SHA-256(tok)[0:16]
//     0x02 SUBPAIR  tok[32] inst[16]               same, pairing id: lives 130 s
//     0x03 UNSUB    id[16]
//     0x04 SEND     id[16] corr[u32] frame[4096]   to whoever subscribed id
//     0x05 REPLY    rcorr[u32] frame[4096]         subscriber answers a delivered frame
//   mailbox -> page
//     0x81 SUB_OK   id[16]
//     0x82 SUB_NO   id[16] code[u8]                1 limit, 2 conflict (live subscriber kept)
//     0x83 DELIVER  id[16] rcorr[u32] frame[4096]
//     0x84 REPLIED  corr[u32] frame[4096]
//     0x85 AWAY     corr[u32]                      no subscriber (after a fixed delay)
//     0x86 CONFLICT id[16] inst[16]                unauthenticated notice (§6.5: never evidence)
//
// `corr` is chosen by the sender and names one conversation (the 4 frames of a
// session, or the frames of a pairing). The mailbox maps it to its own `rcorr`
// towards the subscriber, so neither side learns the other's numbers.

export const FRAME = 4096;
export const OP = Object.freeze({ SUB: 0x01, SUBPAIR: 0x02, UNSUB: 0x03, SEND: 0x04, REPLY: 0x05 });
export const EV = Object.freeze({ SUB_OK: 0x81, SUB_NO: 0x82, DELIVER: 0x83, REPLIED: 0x84, AWAY: 0x85, CONFLICT: 0x86 });
export const SUB_NO = Object.freeze({ LIMIT: 1, CONFLICT: 2 });

export const SIZE = Object.freeze({
  [OP.SUB]: 1 + 32 + 16,
  [OP.SUBPAIR]: 1 + 32 + 16,
  [OP.UNSUB]: 1 + 16,
  [OP.SEND]: 1 + 16 + 4 + FRAME,
  [OP.REPLY]: 1 + 4 + FRAME,
  [EV.SUB_OK]: 1 + 16,
  [EV.SUB_NO]: 1 + 16 + 1,
  [EV.DELIVER]: 1 + 16 + 4 + FRAME,
  [EV.REPLIED]: 1 + 4 + FRAME,
  [EV.AWAY]: 1 + 4,
  [EV.CONFLICT]: 1 + 16 + 16,
});

function u32(b, o) {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}

function putU32(b, o, n) {
  b[o] = n >>> 24;
  b[o + 1] = (n >>> 16) & 255;
  b[o + 2] = (n >>> 8) & 255;
  b[o + 3] = n & 255;
}

/** Build one message: op byte, then fields in order (Uint8Array or u32 numbers). */
export function encode(op, ...fields) {
  const out = new Uint8Array(SIZE[op]);
  out[0] = op;
  let o = 1;
  for (const f of fields) {
    if (typeof f === 'number') {
      putU32(out, o, f >>> 0);
      o += 4;
    } else {
      out.set(f, o);
      o += f.length;
    }
  }
  if (o !== out.length) throw new Error('rv wire: wrong field sizes');
  return out;
}

/** Strict decode; returns null for anything malformed (the caller closes). */
export function decode(b) {
  if (!(b instanceof Uint8Array) || b.length < 1) return null;
  const op = b[0];
  if (SIZE[op] === undefined || b.length !== SIZE[op]) return null;
  switch (op) {
    case OP.SUB:
    case OP.SUBPAIR:
      return { op, tok: b.slice(1, 33), inst: b.slice(33, 49) };
    case OP.UNSUB:
      return { op, id: b.slice(1, 17) };
    case OP.SEND:
      return { op, id: b.slice(1, 17), corr: u32(b, 17), frame: b.slice(21) };
    case OP.REPLY:
      return { op, rcorr: u32(b, 1), frame: b.slice(5) };
    case EV.SUB_OK:
      return { op, id: b.slice(1, 17) };
    case EV.SUB_NO:
      return { op, id: b.slice(1, 17), code: b[17] };
    case EV.DELIVER:
      return { op, id: b.slice(1, 17), rcorr: u32(b, 17), frame: b.slice(21) };
    case EV.REPLIED:
      return { op, corr: u32(b, 1), frame: b.slice(5) };
    case EV.AWAY:
      return { op, corr: u32(b, 1) };
    case EV.CONFLICT:
      return { op, id: b.slice(1, 17), inst: b.slice(17, 33) };
    default:
      return null;
  }
}

export function hex(b) {
  let s = '';
  for (const x of b) s += x.toString(16).padStart(2, '0');
  return s;
}
