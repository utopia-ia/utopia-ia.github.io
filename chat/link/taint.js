// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Conversation taint (spec §9.2): what a Central wrote is not the user's word.
// Once a conversation holds a remote turn it is tainted, for EVERY later turn
// and any provider, the phone's own model included; falling back does not
// clear it, only a new conversation does. In a tainted conversation no tool
// call runs on this device without the user's explicit yes, card by card,
// default no (F1 is stricter than §9.2: the chat has no read-only tool list
// yet, so every tool asks). The card names the Central and its fingerprint.

export function taint(conv, hub) {
  if (!conv || !hub) return;
  if (!conv.taint) conv.taint = { origin: 'remote', hub_name: String(hub.name ?? ''), hub_fp: String(hub.words ?? '') };
}

export function isTainted(conv) {
  return !!conv?.taint;
}

/** The words of the approval card for one call. */
export function approvalText(conv, call) {
  const t = conv.taint;
  const args = JSON.stringify(call.args ?? {});
  return {
    title: `"${t.hub_name}" propone usar una herramienta en este aparato`,
    detail: `${call.tool} ${args.length > 200 ? args.slice(0, 200) + '…' : args}`,
    note: `Esta conversación tiene respuestas de tu Central (huella ${t.hub_fp}). Nada se ejecuta aquí sin que lo permitas.`,
    yes: 'Permitir esta vez',
    no: 'No',
  };
}

/** The result the model reads when the user says no (or stops). */
export function deniedResult(lang = 'es') {
  return lang === 'es' ? 'El usuario no ha permitido ejecutar esta herramienta.' : 'The user did not allow this tool to run.';
}
