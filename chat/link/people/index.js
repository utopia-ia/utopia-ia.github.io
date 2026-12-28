// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Public surface of elffuss-people/v1: messaging between people on top of the
// Link crypto core. Pure modules, no network and no storage: the chat keeps
// the state they return (data-model.md) and the mailbox client moves bytes.

export * as common from './common.js';
export * as sig from './sig.js';
export * as identity from './identity.js';
export * as envelope from './envelope.js';
export * as x3dh from './x3dh.js';
export * as dr from './ratchet-dr.js';
export * as invite from './invite.js';
export * as group from './group.js';
export * as message from './message.js';
export * as session from './session.js';
export * as handle from './handle.js';
export * as attach from './attach.js';
export * as image from './image.js';
export { PROTO, SUITE_CLASSIC, SUITE_PQ, KNOWN_SUITES } from './common.js';
