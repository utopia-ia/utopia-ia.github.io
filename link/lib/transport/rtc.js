// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// WebRTC for Link (spec §7, §8): one RTCPeerConnection with three negotiated
// DataChannels (ctl 0, rpc 1, bulk 2), non-trickle ICE (the whole candidate
// set travels in one Noise frame), an explicit ECDSA P-256 DTLS certificate so
// the page knows its own fingerprint, and the facts the binding (§8.3) and the
// proximity check (§5.5) need. No TURN in F1; STUN only when the satellite
// allowed «fuera de casa» (far_ok, §5.8, §7.3).
//
// The same interface is implemented by tests/lib/fake-rtc.js for Node.

import { compact, expand, fingerprintBytes } from '../proto/sdp.js';

const CHANNELS = [['ctl', 0], ['rpc', 1], ['bulk', 2]];
const GATHER_MS = 4000;
const OPEN_MS = 20_000;

// Messages that arrive before the page sets onmessage (the peer may write as soon as the channel
// opens, while this side is still finishing its handshake) are queued, never lost.
function adapt(dc) {
  let handler = null;
  const early = [];
  const a = {
    raw: dc,
    get onmessage() {
      return handler;
    },
    set onmessage(fn) {
      handler = fn;
      while (handler && early.length) handler(early.shift());
    },
    onclose: null,
    onbufferedamountlow: null,
    send: (b) => dc.send(b),
    close: () => dc.close(),
    get bufferedAmount() {
      return dc.bufferedAmount;
    },
    set bufferedAmountLowThreshold(v) {
      dc.bufferedAmountLowThreshold = v;
    },
  };
  dc.binaryType = 'arraybuffer';
  dc.onmessage = (e) => (handler ? handler(new Uint8Array(e.data)) : early.length < 256 && early.push(new Uint8Array(e.data)));
  dc.onclose = () => a.onclose?.();
  dc.onbufferedamountlow = () => a.onbufferedamountlow?.();
  return a;
}

async function sha256(buf) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
}

export function browserRtc() {
  return {
    async createPeer({ iceServers = [], lanOnly = true } = {}) {
      const cert = await RTCPeerConnection.generateCertificate({ name: 'ECDSA', namedCurve: 'P-256' });
      const pc = new RTCPeerConnection({ iceServers, certificates: [cert], bundlePolicy: 'max-bundle', rtcpMuxPolicy: 'require' });
      const dcs = {};
      const opens = [];
      for (const [name, id] of CHANNELS) {
        const dc = pc.createDataChannel(name, { negotiated: true, id, ordered: true });
        opens.push(new Promise((resolve) => (dc.readyState === 'open' ? resolve() : dc.addEventListener('open', resolve, { once: true }))));
        dcs[name] = adapt(dc);
      }
      const gather = () =>
        new Promise((resolve) => {
          if (pc.iceGatheringState === 'complete') return resolve();
          const t = setTimeout(resolve, GATHER_MS);
          pc.addEventListener('icegatheringstatechange', () => {
            if (pc.iceGatheringState === 'complete') {
              clearTimeout(t);
              resolve();
            }
          });
        });
      const peer = {
        channels: dcs,
        onclose: null,
        async offer() {
          await pc.setLocalDescription(await pc.createOffer());
          await gather();
          return compact(pc.localDescription.sdp, { lanOnly });
        },
        async accept(offer) {
          await pc.setRemoteDescription({ type: 'offer', sdp: expand(offer, 'offer') });
          await pc.setLocalDescription(await pc.createAnswer());
          await gather();
          return compact(pc.localDescription.sdp, { lanOnly });
        },
        async complete(answer) {
          await pc.setRemoteDescription({ type: 'answer', sdp: expand(answer, 'answer') });
        },
        opened(ms = OPEN_MS) {
          return Promise.race([
            Promise.all(opens),
            new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error('no direct path'), { code: 'ice' })), ms)),
          ]);
        },
        /** SHA-256 of our certificate DER (its fingerprint) and of the peer's DER as DTLS saw it. */
        async certs() {
          const fp = cert.getFingerprints().find((f) => f.algorithm === 'sha-256');
          const transport = pc.sctp?.transport;
          const remote = transport?.getRemoteCertificates?.();
          if (!fp || !remote?.length) throw Object.assign(new Error('getRemoteCertificates unavailable'), { code: 'unsupported' });
          return { own: fingerprintBytes(fp.value.toUpperCase()), remote: await sha256(remote[0]) };
        },
        async selected() {
          const st = await pc.getStats();
          let pair = null;
          const cands = new Map();
          st.forEach((s) => {
            if (s.type === 'candidate-pair' && s.state === 'succeeded' && (s.nominated || !pair)) pair = s;
            if (s.type === 'local-candidate' || s.type === 'remote-candidate') cands.set(s.id, s);
          });
          let relay = false;
          st.forEach((s) => {
            if (s.type === 'candidate-pair' && s.state === 'succeeded') {
              const l = cands.get(s.localCandidateId);
              const r = cands.get(s.remoteCandidateId);
              if (l?.candidateType === 'relay' || r?.candidateType === 'relay') relay = true;
            }
          });
          if (!pair) return null;
          const l = cands.get(pair.localCandidateId);
          const r = cands.get(pair.remoteCandidateId);
          const side = (c) => ({ address: c?.address || c?.ip || undefined, type: c?.candidateType });
          return {
            local: side(l),
            remote: side(r),
            rtt: pair.currentRoundTripTime ?? pair.totalRoundTripTime ?? NaN,
            relay,
            hostPair: ['host', 'prflx'].includes(l?.candidateType) && ['host', 'prflx'].includes(r?.candidateType),
          };
        },
        close() {
          try {
            pc.close();
          } catch {
            /* closed */
          }
        },
      };
      pc.addEventListener('connectionstatechange', () => {
        if (['failed', 'closed', 'disconnected'].includes(pc.connectionState)) peer.onclose?.(pc.connectionState);
      });
      return peer;
    },
  };
}
