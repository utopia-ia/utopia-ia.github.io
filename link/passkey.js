// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// The owner's passkey in this frame (contracts/invite.md): what people.js and join.js ask for it with. It answers only
// where central.elffuss.com names this origin in its /.well-known/webauthn: the frame on the product's own origin.

import { userText } from './lib/core/bytes.js';

const RP_ID = 'central.elffuss.com';

export const here = () => location.origin === 'https://elffuss.com' && typeof PublicKeyCredential !== 'undefined';

/**
 * `sign` for proto/house.js. The challenge comes from the Central after the press, and a browser may have forgotten the
 * press by then (it then refuses at once): `again` gives it a new one.
 */
export const signer = (again) => async ({ challenge, cred }) => {
  const get = () => navigator.credentials.get({ publicKey: { rpId: RP_ID, challenge, allowCredentials: [{ type: 'public-key', id: cred }], userVerification: 'required', timeout: 110_000 } });
  const t0 = performance.now();
  let a;
  try {
    a = await get();
  } catch (e) {
    if (e?.name !== 'NotAllowedError' || performance.now() - t0 > 700) throw Object.assign(new Error('passkey'), { code: 'passkey' });
    await again();
    a = await get().catch(() => {
      throw Object.assign(new Error('passkey'), { code: 'passkey' });
    });
  }
  const b = (x) => new Uint8Array(x);
  return { id: b(a.rawId), cdj: b(a.response.clientDataJSON), ad: b(a.response.authenticatorData), sig: b(a.response.signature) };
};

/** The second press, in the same place as the first. */
export const pressAgain = (go, err) => () => new Promise((ok) => {
  const was = go.textContent;
  go.textContent = 'Confirmar con tu passkey';
  go.disabled = false;
  err.textContent = '';
  go.addEventListener('click', (e) => {
    e.stopImmediatePropagation();
    go.textContent = was;
    go.disabled = true;
    ok();
  }, { once: true, capture: true });
});

export const why = (e) => (e?.code === 'passkey'
  ? 'No se ha podido confirmar con tu passkey. Si no la tienes en este móvil, hazlo desde tu Central.'
  : userText(e, 'No se ha podido. Prueba otra vez.'));
