// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Compact offer/answer (spec §7.2): only what a DataChannel-only session needs
// travels inside the Noise frames, and the receiver rebuilds the SDP from a
// fixed template. The DTLS fingerprint is carried here, inside Noise, so the
// mailbox cannot swap it; the binding (§8.3) then proves the DTLS peer is the
// Noise peer.
//
// Candidate filter: LAN-only mode (pairing, and «Solo en casa» before far_ok,
// §7.3) keeps host candidates on private IPv4, mDNS names and IPv6 host
// addresses, and drops srflx/relay and public IPv4. Ordered host-private,
// mDNS, IPv6, others; at most 16.

import { LinkError } from '../core/bytes.js';

const MAX_CANDIDATES = 16;

export function isPrivateV4(a) {
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(a);
  if (!m) return false;
  const [x, y] = [+m[1], +m[2]];
  return x === 10 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || x === 127;
}
export const isMdns = (a) => /^[0-9a-f-]{36}\.local$/i.test(a);
// LAN-only keeps IPv6 only when it cannot leave the local network (ULA fc00::/7, link-local fe80::/10):
// the page cannot tell an on-link global IPv6 from a remote one, so F1 drops global IPv6 in this mode.
export const isV6 = (a) => a.includes(':') && /^(f[cd]|fe[89ab])/i.test(a);

function rank(c) {
  if (c.type === 'host' && isPrivateV4(c.addr)) return 0;
  if (c.type === 'host' && isMdns(c.addr)) return 1;
  if (c.type === 'host' && isV6(c.addr)) return 2;
  if (c.type === 'host') return 3;
  if (c.type === 'srflx') return 4;
  return 5;
}

/** SDP text → compact object. `lanOnly` drops everything that is not LAN-reachable. */
export function compact(sdp, { lanOnly = true } = {}) {
  const line = (re) => re.exec(sdp)?.[1];
  const u = line(/^a=ice-ufrag:(\S+)\r?$/m);
  const p = line(/^a=ice-pwd:(\S+)\r?$/m);
  const f = line(/^a=fingerprint:sha-256 ([0-9A-F:]{95})\r?$/im);
  const s = line(/^a=setup:(actpass|active|passive)\r?$/m);
  const port = Number(line(/^a=sctp-port:(\d+)\r?$/m) ?? 5000);
  const mms = Number(line(/^a=max-message-size:(\d+)\r?$/m) ?? 65536);
  if (!u || !p || !f || !s) throw new LinkError('sdp', 'missing ice/dtls attributes');
  const cands = [];
  for (const m of sdp.matchAll(/^a=candidate:(\S+) 1 udp (\d+) (\S+) (\d+) typ (host|srflx|prflx|relay)/gim)) {
    const c = { fnd: m[1], prio: Number(m[2]), addr: m[3], port: Number(m[4]), type: m[5].toLowerCase() };
    if (lanOnly && (c.type !== 'host' || !(isPrivateV4(c.addr) || isMdns(c.addr) || isV6(c.addr)))) continue;
    cands.push(c);
  }
  cands.sort((a, b) => rank(a) - rank(b) || b.prio - a.prio);
  return { u, p, f: f.toUpperCase(), s, port, mms, c: cands.slice(0, MAX_CANDIDATES).map((c) => [c.fnd, c.prio, c.addr, c.port, c.type]) };
}

const ICE_CHARS = /^[A-Za-z0-9+/]{4,256}$/;

/** Strict check of a received compact description (it came through Noise, but from a peer). */
export function checkCompact(o, { lanOnly = true } = {}) {
  const ok =
    o && typeof o === 'object' &&
    typeof o.u === 'string' && ICE_CHARS.test(o.u) &&
    typeof o.p === 'string' && ICE_CHARS.test(o.p) &&
    typeof o.f === 'string' && /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(o.f) &&
    ['actpass', 'active', 'passive'].includes(o.s) &&
    Number.isInteger(o.port) && o.port > 0 && o.port < 65536 &&
    Number.isInteger(o.mms) && o.mms >= 0 && o.mms <= 1 << 30 &&
    Array.isArray(o.c) && o.c.length <= MAX_CANDIDATES &&
    o.c.every((c) => Array.isArray(c) && c.length === 5 && /^[A-Za-z0-9+/]{1,32}$/.test(c[0]) && Number.isInteger(c[1]) && c[1] >= 0 &&
      typeof c[2] === 'string' && /^[0-9A-Za-z.:-]{1,64}$/.test(c[2]) && Number.isInteger(c[3]) && c[3] > 0 && c[3] < 65536 &&
      ['host', 'srflx', 'prflx', 'relay'].includes(c[4]) &&
      (!lanOnly || (c[4] === 'host' && (isPrivateV4(c[2]) || isMdns(c[2]) || isV6(c[2])))));
  if (!ok) throw new LinkError('sdp', 'bad compact description');
  return o;
}

/** Compact object → SDP text from the fixed DataChannel template. */
export function expand(o, type) {
  const setup = type === 'offer' ? 'actpass' : o.s === 'actpass' ? 'active' : o.s;
  const lines = [
    'v=0',
    `o=- ${Math.floor(Math.random() * 1e15)} 2 IN IP4 127.0.0.1`,
    's=-',
    't=0 0',
    'a=group:BUNDLE 0',
    'a=msid-semantic: WMS',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'c=IN IP4 0.0.0.0',
    ...o.c.map(([fnd, prio, addr, port, typ]) => `a=candidate:${fnd} 1 udp ${prio} ${addr} ${port} typ ${typ}${typ === 'host' ? '' : ' raddr 0.0.0.0 rport 0'}`),
    'a=end-of-candidates',
    `a=ice-ufrag:${o.u}`,
    `a=ice-pwd:${o.p}`,
    `a=fingerprint:sha-256 ${o.f}`,
    `a=setup:${setup}`,
    'a=mid:0',
    `a=sctp-port:${o.port}`,
    `a=max-message-size:${o.mms}`,
  ];
  return lines.join('\r\n') + '\r\n';
}

export function fingerprintBytes(f) {
  return Uint8Array.from(f.split(':'), (h) => parseInt(h, 16));
}
