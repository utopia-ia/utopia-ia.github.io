// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Entering somebody's Central with an invitation (spec 001 FR-069, contracts/invite.md §Joining): the screens of
// proto/join.js, drawn in this frame's origin like the scanner. In order: the message pasted (or handed over by
// elffuss.com/link/i.html in this same tab), «Continuar» before a byte goes out, the Central's five words and the code
// said on the phone, who this device will be and «Unirme», and its own five words while the owner allows it.
// Only the installed app joins, as with a QR (§25.2), and never a device in kids mode or a shared computer's seat.
//
// A device that already has a Central keeps it. After the same words and the same code its person is asked how to join
// (the owner, 2026-12-28): as a guest, and then this device has both and uses the one its person says; or the two
// Centrals connected, and then nobody enters: a contact invitation made by the chat around this frame (o.contact) goes
// to whoever invited them, and this person's own yes, with their passkey, comes last. Connecting is offered to the owner
// of a Central, on the phone that manages it, in a chat with messages; to anybody else it says what is missing.

import { foldDigits } from './lib/core/paircode.js';
import { userText } from './lib/core/bytes.js';
import { el } from './shared/dom.js';

/** Where elffuss.com/link/i.html leaves the invitation for this frame: same origin, this tab only (i.js). */
export const HANDOFF = 'elffuss-link-invite';

/** The invitation the page before this one left, taken once. */
export function takeHandoff() {
  try {
    const t = sessionStorage.getItem(HANDOFF);
    if (t !== null) sessionStorage.removeItem(HANDOFF);
    return t;
  } catch {
    return null; // storage blocked: pasting works
  }
}

/**
 * @param o.sat          the Satellite
 * @param o.frame        (...nodes) => draws a pane
 * @param o.state        frame.js state: `busy` keeps its render() off these screens
 * @param o.defaultName  this device's name when the person leaves it empty
 * @param o.start        () => the ways to link a device (frame.js renderScanStart)
 * @param o.close        () => hide the frame
 * @param o.done         () => after joining (frame.js afterJoined)
 * @param o.contact      the chat around this frame: {can(), name() → the person's name there or '', make({name}) → a
 *                       contact invitation, drop(link), linked({link, hid, central}): that invitation is for the owner
 *                       of this other Central, and the two are connected}
 * @param o.passkey      the owner's passkey (passkey.js): {here(), signer(again), pressAgain(button, error), why(error)}
 * @param o.use          (hubId | null) => «Usar esta ahora»: that Central (frame.js), or the one it had with null
 */
export function createJoin({ sat, frame, state, defaultName, start, close, done, contact, passkey, use }) {
  const btn = (text, onclick, attrs = {}) => el('button', { class: 'btn', type: 'button', text, onclick, ...attrs });
  const row = (...kids) => el('div', { class: 'row' }, ...kids.filter(Boolean));
  const trusted = (fn) => (e) => e.isTrusted && fn(e); // a real press inside this frame (§5.3)
  const soon = (b) => ((b.disabled = true), setTimeout(() => (b.disabled = false), 1000), b); // DoubleClickjacking (§5.6)
  let turn = 0; // goes up at each cut: a screen still being prepared for the one before draws nothing
  let made = null; // the contact invitation of this run, made once whatever happens to the connection
  let redraw = null; // the question on screen, drawn again when this device's Central comes or goes
  const read = (text) => sat.readInvite(text, { choose: true });
  /** The Central this device's person may answer for: theirs, whichever is in use now. */
  const own = () => (sat.rec && !sat.rec.guest ? sat.rec : sat.own());
  const words = (list, id) => el('p', { class: 'fp big-fp', id, text: list.join('\u00a0· ') });

  /** «Pegar la invitación»: the clipboard is read only on this press, and emptied once it gave an invitation. */
  function paste(error = '') {
    state.busy = true;
    const err = el('p', { class: 'error', id: 'join-error', role: 'alert', text: error });
    const box = el('textarea', { id: 'join-text', rows: '3', autocomplete: 'off', spellcheck: 'false', 'aria-describedby': 'join-error', placeholder: 'https://elffuss.com/link/…' });
    const take = async (text, fromClipboard) => {
      err.textContent = '';
      let other;
      try {
        ({ other } = await read(text));
      } catch (e) {
        err.textContent = userText(e, 'Eso no es una invitación a una Central.');
        return;
      }
      if (fromClipboard) navigator.clipboard.writeText('').catch(() => {});
      confirm(text, other);
    };
    const go = btn('Seguir', trusted(() => take(box.value, false)), { id: 'join-go', disabled: true });
    box.addEventListener('input', () => {
      go.disabled = !box.value.trim();
      go.classList.toggle('primary', !go.disabled);
    });
    const clip = typeof navigator.clipboard?.readText === 'function'
      ? btn('Pegar la invitación', trusted(async () => {
        let t = '';
        try {
          t = await navigator.clipboard.readText();
        } catch {
          err.textContent = 'No se ha podido leer lo que has copiado. Mantén pulsado el recuadro y elige «Pegar».';
          return box.focus();
        }
        if (!t.trim()) return (err.textContent = 'No hay nada copiado. Vuelve al mensaje, copia la invitación y prueba otra vez.');
        box.value = t.slice(0, 4096);
        return take(t, true);
      }), { class: 'btn primary', id: 'join-paste' })
      : null;
    frame(
      el('h2', { text: 'Entrar con una invitación' }),
      el('p', { text: 'Copia el mensaje que te han mandado, entero, y pégalo aquí.' }),
      clip ? el('div', { class: 'row start' }, clip) : null,
      el('label', { for: 'join-text', class: `muted small${clip ? ' join-or' : ''}`, text: clip ? 'O pégalo a mano:' : 'El mensaje:' }), box,
      err,
      row(btn('Volver', () => ((state.busy = false), start())), go),
    );
  }

  /** Nothing has left this device yet: a link opened out of curiosity ends here (red team I-10). */
  function confirm(text, other = null) {
    state.busy = true;
    if (other) {
      frame(
        el('h2', { text: 'Te han invitado a una Central' }),
        el('p', { id: 'join-keeps', text: own() ? `Tú ya tienes la tuya, "${other}". Después eliges cómo unirte a esta, y la tuya sigue igual.` : `Este aparato ya usa "${other}". Seguirá con ella hasta que tú lo cambies.` }),
        el('p', { text: 'Sigue solo si esperabas la invitación. Ten cerca a quien te la mandó, o al teléfono: te tiene que decir un código.' }),
        row(btn('Cancelar', leave, { id: 'join-no' }), btn('Continuar', trusted(() => run(text, other)), { class: 'btn primary', id: 'join-yes' })),
      );
      return;
    }
    const name = el('input', { id: 'dev-name', type: 'text', maxlength: '40', value: sat.device.name });
    frame(
      el('h2', { text: 'Te han invitado a una Central' }),
      el('p', { text: 'Es el ordenador de otra persona, con sus modelos: Elffuss los usará desde este aparato.' }),
      el('p', { text: 'Sigue solo si esperabas la invitación. Ten cerca a quien te la mandó, o al teléfono: te tiene que decir un código.' }),
      el('label', { for: 'dev-name', text: 'Nombre de este aparato' }), name,
      row(btn('Cancelar', leave, { id: 'join-no' }), btn('Continuar', trusted(() => {
        sat.device.name = name.value.trim() || defaultName;
        run(text);
      }), { class: 'btn primary', id: 'join-yes' })),
    );
  }

  function leave() {
    state.busy = false;
    close();
  }

  const cancel = () => btn('Cancelar', () => sat.cancelPairing?.(), { id: 'join-cancel' });
  const wait = (text) => frame(el('p', { class: 'wait', id: 'join-wait', role: 'status', text }), row(cancel()));

  async function run(text, other = null) {
    wait('Conectando con la Central…');
    made = null;
    let shown = null; // what the person said yes to
    let connecting = false;
    let res;
    try {
      res = await sat.joinInvite(text, {
        askCode: (x) => new Promise((ok) => codeScreen(x, ok)),
        consent: (x) => new Promise((ok) => consentScreen((shown = x), ok)),
        onWait: (x) => ((redraw = null), waitScreen((shown = x))),
        onAgain: () => ((turn += 1), (redraw = null), wait('Se ha cortado la conexión. Volviendo a entrar…')),
        ...(other ? {
          choose: (x) => new Promise((ok) => chooseScreen(x, (how) => {
            redraw = null;
            connecting = how === 'connect';
            if (!connecting) unmake();
            ok(how);
          })),
          meet: (x) => new Promise((ok) => meetScreen(x, ok)),
          unmeet: unmake,
        } : {}),
      });
    } catch (e) {
      redraw = null;
      if (!['link-fail', 'invite-gone'].includes(e?.code)) unmake(); // after a cut nobody knows whether the owner said yes
      if (e?.code === 'cancelled') return leave();
      return end(userText(e, 'No se ha podido entrar en la Central. Pide otra invitación.'), connecting);
    }
    if (res?.met) return linkScreen(res, other);
    if (res?.guest) return guestScreen(res, other);
    state.busy = false;
    done(shown?.person ?? null);
  }

  /** A contact invitation nobody will use. */
  function unmake() {
    if (made) contact.drop(made.link);
    made = null;
  }

  /** The Central's words come first: the code is typed only by somebody who has read them against the ones they hear. */
  function codeScreen({ left, wrong, hubName, hubWords }, ok) {
    const code = el('input', { type: 'text', id: 'join-code', inputmode: 'numeric', autocomplete: 'off', maxlength: '7', placeholder: '000 000', spellcheck: 'false', class: 'code-input six', 'aria-describedby': 'join-code-err' });
    const go = btn('Seguir', () => {}, { class: 'btn primary', type: 'submit', id: 'join-code-go', disabled: true });
    const digits = () => foldDigits(code.value).replace(/[^0-9]/g, '').slice(0, 6);
    code.addEventListener('input', () => {
      const d = digits();
      const v = d.length > 3 ? `${d.slice(0, 3)} ${d.slice(3)}` : d;
      if (v !== code.value) code.value = v;
      go.disabled = d.length !== 6;
    });
    const form = el('form', { class: 'code-form', id: 'join-code-form' },
      el('label', { for: 'join-code', text: 'Después escribe el código que te diga' }),
      el('div', { class: 'row start' }, code, go));
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (!e.isTrusted || go.disabled) return;
      wait('Comprobando el código…');
      ok(digits());
    });
    frame(
      el('h2', { text: `La Central "${hubName}"` }),
      el('p', { text: 'Quien te ha invitado te lee estas palabras. Si no son las mismas, cancela.' }),
      words(hubWords, 'join-hub-words'),
      form,
      el('p', { class: wrong ? 'error' : 'muted small', id: 'join-code-err', role: wrong ? 'alert' : null, text: wrong ? `Ese código no es. Te ${left === 1 ? 'queda 1 intento' : `quedan ${left} intentos`}.` : 'Son 6 cifras. No vienen en el mensaje: te las dice de viva voz.' }),
      row(cancel()),
    );
    if (wrong) code.focus();
  }

  /**
   * What stops this device from connecting its person's Central with another, in words, or null. Whatever is missing can
   * be put right without losing the invitation's place: the question is drawn again when it changes.
   */
  function whyNot() {
    const c = own();
    if (!c) return 'Para eso hace falta tener tu propia Central.';
    if (c.profile?.kind !== 'owner') return `Eso lo decide quien lleva "${c.hub_name}".`;
    if (!contact.can() || !passkey.here()) return 'Eso se hace desde el chat de Elffuss, en tu móvil: abre allí la invitación.';
    if (sat.rec !== c) return `Este aparato usa ahora "${sat.rec?.hub_name ?? ''}". Cambia a la tuya en Tu Central y vuelve a abrir la invitación.`;
    if (!sat.session) return `"${c.hub_name}" no está conectada ahora. Tiene que estar encendida.`;
    if (!sat.house.can) return 'Antes, en tu Central, ve a Personas, abre «⋯» en este aparato y elige «Administrar la Central desde aquí».';
    return sat.people.can ? null : 'Tu Central necesita una versión más nueva: vuelve a abrirla.';
  }

  /** «¿Cómo quieres unirte?»: the person's own decision, with what each one means. */
  function chooseScreen({ hubName, person, other }, ok) {
    if (!own()) return ok('guest'); // with no Central of their own there is nothing to connect
    redraw = () => chooseScreen({ hubName, person, other }, ok);
    const no = whyNot();
    const go = soon(btn('Conectar las Centrales', trusted(() => ok('connect')), { id: 'join-connect' }));
    if (no) go.hidden = true;
    frame(
      el('h2', { id: 'join-choose', text: '¿Cómo quieres unirte?' }),
      el('p', { text: `Tú tienes "${other}" y te invitan a "${hubName}".` }),
      el('section', { class: 'choice' },
        el('h3', { text: 'Como invitado' }),
        el('p', { class: 'muted', text: `Entras en "${hubName}" y puedes usar sus modelos. Tu Central sigue igual, y eliges tú cuál usa este aparato.` }),
        soon(btn('Entrar como invitado', trusted(() => ok('guest')), { id: 'join-guest' }))),
      el('section', { class: 'choice' },
        el('h3', { text: 'Conectar las dos Centrales' }),
        el('p', { class: 'muted', text: 'Nadie entra en la del otro. Las dos se conectan para llevar los mensajes que os escribáis, y los guardan si el otro no está. Tenéis que aceptarlo los dos.' }),
        no ? el('p', { class: 'small', id: 'join-connect-why', text: no }) : go),
      row(cancel()),
    );
  }

  function consentScreen({ hubName, person, other }, ok) {
    const child = person.kind === 'child';
    const go = soon(btn('Unirme', trusted(() => {
      wait('Un momento…');
      ok(true);
    }), { class: 'btn primary', id: 'join-ok' }));
    const asked = other && own() && person.kind === 'adult'; // there was a question to go back to
    frame(
      el('h2', { text: `Entrar en "${hubName}"` }),
      el('p', { class: 'person', id: 'join-person', text: child ? `Este aparato será de ${person.name}.` : person.kind === 'owner' ? 'Este será otro aparato de quien te invita, con su mismo perfil.' : `Entrarás como ${person.name}.` }),
      child
        ? el('p', { text: 'Se abrirá siempre en el modo niños de Elffuss, con las normas de esa Central. Para salir hará falta el código de los padres.' })
        : el('p', { id: 'join-sees', text: `${other ? 'Cuando la uses, lo' : 'Lo'} que escribas en Elffuss se procesará en esa Central, y quien la controla puede verlo. Podrás dejar de usarla cuando quieras.` }),
      row(asked ? btn('Volver', () => ok('back'), { id: 'join-back' }) : cancel(), go),
    );
  }

  /** The two Centrals connected: what it means, and the name whoever invited them will see. */
  async function meetScreen({ hubName, person, other }, ok) {
    if (made) return ok(made);
    const now = turn;
    wait('Un momento…');
    const known = await contact.name().catch(() => '');
    if (now !== turn) return;
    const err = el('p', { class: 'error', id: 'join-meet-err', role: 'alert' });
    const name = known ? null : el('input', { id: 'join-name', type: 'text', maxlength: '32', autocomplete: 'off', value: person.name, 'aria-describedby': 'join-meet-err' });
    name?.addEventListener('input', () => (err.textContent = ''));
    const go = soon(btn('Pedirlo', trusted(async () => {
      const mine = known || name.value.trim();
      if (!mine) return (err.textContent = 'Escribe tu nombre.'), name.focus();
      go.disabled = true;
      err.textContent = '';
      try {
        const home = await sat.people.home();
        made ??= { link: await contact.make({ name: mine }), home };
      } catch {
        go.disabled = false;
        err.textContent = 'No se ha podido preparar. Comprueba que tu Central está encendida y prueba otra vez.';
        return;
      }
      if (now !== turn) return; // the next try finds it made
      wait('Un momento…');
      ok(made);
    }), { class: 'btn primary', id: 'join-meet' }));
    frame(
      el('h2', { text: 'Conectar las dos Centrales' }),
      el('p', { id: 'join-meet-what', text: `"${other}" y "${hubName}" se pasarán los mensajes que os escribáis quien te invita y tú. Van cerrados de un móvil al otro: ninguna de las dos Centrales puede leerlos.` }),
      el('p', { text: 'Primero lo acepta quien te invita y después lo confirmas tú con tu passkey. Podrás desconectarlas cuando quieras, en tu Central.' }),
      known ? el('p', { class: 'person', id: 'join-person', text: `Te verá como «${known}».` }) : null,
      name ? el('label', { for: 'join-name', text: 'Tu nombre, como lo verá' }) : null, name, err,
      row(btn('Volver', () => ok('back'), { id: 'join-back' }), go),
    );
  }

  function waitScreen({ ownWords, connect }) {
    frame(
      el('h2', { text: connect ? 'Falta que acepte' : 'Falta que te dejen entrar' }),
      el('p', { text: 'Lee estas palabras a quien te ha invitado:' }),
      words(ownWords, 'join-own-words'),
      el('p', { class: 'wait', id: 'join-wait', role: 'status', text: connect ? 'Esperando a que pulse «Conectar»…' : 'Esperando a que pulse «Permitir»…' }),
      row(cancel()),
    );
  }

  /** The other owner said yes. This person's own yes, at their Central, with their passkey: without it nothing is connected. */
  function linkScreen({ home, central, link }, other) {
    const err = el('p', { class: 'error', id: 'join-link-err', role: 'alert' });
    const go = soon(btn('Conectar', trusted(async () => {
      err.textContent = '';
      go.disabled = true;
      try {
        await sat.house.linkHome({ home, central }, passkey.signer(passkey.pressAgain(go, err)));
      } catch (e) {
        go.disabled = false;
        err.textContent = passkey.why(e);
        return;
      }
      contact.linked({ link, hid: home.hid, central });
      lastScreen('Las dos Centrales están conectadas', 'En cuanto acepte tu invitación, aparecerá en tus mensajes de Elffuss.');
    }), { class: 'btn primary', id: 'join-link' }));
    frame(
      el('h2', { id: 'join-link-h', text: `Ha aceptado. ¿Conectas "${other}" con "${central}"?` }),
      el('p', { text: 'Confírmalo con tu passkey.' }),
      el('p', { class: 'muted small', text: 'Si ahora no, podréis escribiros igual: los mensajes van por el buzón de Elffuss.' }),
      err,
      row(btn('Ahora no', () => lastScreen('Podréis escribiros', 'Las Centrales no están conectadas. En cuanto acepte tu invitación, aparecerá en tus mensajes de Elffuss.'), { id: 'join-link-no' }), go),
    );
  }

  function lastScreen(title, text) {
    frame(
      el('h2', { id: 'join-met', text: title }),
      el('p', { role: 'status', text }),
      row(btn('Cerrar', leave, { class: 'btn primary', id: 'join-met-ok' })),
    );
  }

  /** In as a guest: this device goes on with its own Central, and says so. */
  function guestScreen({ hubId, hubName, person }, other) {
    const go = async (id) => {
      state.busy = false;
      await use(id);
      close();
    };
    frame(
      el('h2', { id: 'joined', text: `Ya estás en "${hubName}"` }),
      el('p', { role: 'status', text: `${person.kind === 'owner' ? '' : `Has entrado como ${person.name}. `}Este aparato sigue usando "${other}". Cámbialo cuando quieras en Tu Central.` }),
      row(btn('Usar la nueva', trusted(() => go(hubId)), { id: 'joined-use' }), btn('Seguir igual', leave, { class: 'btn primary', id: 'joined-ok' })),
    );
  }

  /** It did not work: why, and the way to try with another one. */
  function end(text, connecting = false) {
    frame(
      el('h2', { text: connecting ? 'Las Centrales no se han conectado' : 'No has entrado en la Central' }),
      el('p', { id: 'join-end', role: 'alert', text }),
      row(btn('Pegar otra', () => paste(), { id: 'join-again' }), btn('Cerrar', leave, { class: 'btn primary', id: 'join-close' })),
    );
  }

  /** An invitation handed over by the page: straight to «Continuar», or why it is no use. */
  async function handed(text) {
    state.busy = true;
    let other;
    try {
      ({ other } = await read(text));
    } catch (e) {
      return end(userText(e, 'Eso no es una invitación a una Central.'));
    }
    confirm(text, other);
  }

  return { paste, handed, /** This device's Central came or went (frame.js). */ changed: () => redraw?.() };
}
