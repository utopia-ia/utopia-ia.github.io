// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
// The format of what the chat keeps in the browser on elffuss.com (IndexedDB, OPFS, localStorage). Raised when a
// release writes something that older code would misread, together with a check in the browser that refuses data
// written in a newer format. ops/publish-live.sh writes it into LIVE.json, and ops/deploy-live.sh keeps the
// server's floor with it: once a release is served, code that writes an older format is not served again by mistake.
// ops/chat-data-ver.sh reads the line below and accepts nothing but exactly this shape, with a number from 1 to 99.
export const CHAT_DATA_VER = 1;
