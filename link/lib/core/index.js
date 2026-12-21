// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Public surface of the elffuss-link/v1 crypto core.

export { LinkError, b64url, b64urlDecode, equalCT, fromHex, toHex, wipe } from './bytes.js';
export { X25519, P256, SUITES, randomBytes, sha256 } from './primitives.js';
export { CipherState, Handshake, IKpsk2, IKpsk2hfs, KKhfs, NKhfs, NKpsk0, XKhfs, XXpsk0, XXpsk0hfs, hybridSuite, importPsk, postQuantumFrom } from './noise.js';
export { MLKEM768 } from './mlkem.js';
export { RvHomeVerifier, homeId, rvHomeAnswer } from './rvhome.js';
export * as schedule from './schedule.js';
export { encodeQr, newPairingCode, parseQr, QR_MAX_TTL, QR_PREFIX } from './qr.js';
export {
  CHANNELS,
  RV_FRAME,
  SessionClock,
  channelCiphers,
  decodeReconnectMsg1,
  encodeReconnectMsg1,
  forgetChainingKey,
  openFrame,
  pairingInitiator,
  pairingOutputs,
  pairingResponder,
  reconnectInitiator,
  reconnectOutputs,
  reconnectResponder,
  sealFrame,
  versionProfile,
} from './session.js';
export { ByteBudget, Reassembler, decodeFrame, encodeHeader, fragment } from './framing.js';
export * as ratchet from './ratchet.js';
export { ReplayCache, tsFresh } from './replay.js';
export { MemoryKeyStore, assertNonExtractable, checkSupport, generateStatic, keyIsStorable, openIdbKeyStore } from './keys.js';
// F4/F5 core (SECURITY.md §10)
export * as canon from './canon.js';
export * as profiles from './profile-keys.js';
export * as seal from './seal.js';
export * as oplog from './oplog.js';
export * as policy from './policy.js';
export * as policyVerify from './policy-verify.js';
export * as kidsSchedule from './kids-schedule.js';
export * as kidsClock from './kids-clock.js';
export * as kidsExit from './kids-exit.js';
