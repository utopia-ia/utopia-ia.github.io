// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// «Personas» of the Central on the owner's own phone (spec 001 FR-067, contracts/invite.md): who is in it, an invitation
// for somebody, «Permitir» when they arrive and «Quitar el acceso» to a device. The screens of proto/house.js, in Tu
// Central. The Central decides everything again; what lets somebody in takes the owner's passkey, asked for here.
//
// Offered only where the passkey can answer: this frame on the product's own origin (elffuss.com/link/), which
// central.elffuss.com names in its /.well-known/webauthn. Never in kids mode nor on the Central's shared computer.

import { inviteMessage } from './lib/core/invite.js';
import { b64urlDecode, userText } from './lib/core/bytes.js';
import { wordsOfFp } from './lib/proto/common.js';
import { el } from './shared/dom.js';
import { here, pressAgain, signer, why } from './passkey.js';

const AGES = [['3-5', 'De 3 a 5 años'], ['6-8', 'De 6 a 8 años'], ['9-12', 'De 9 a 12 años']];
const clock = (ms) => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};
const seen = (ms) => {
  if (!ms) return '';
  const days = Math.max(0, Math.round((new Date().setHours(0, 0, 0, 0) - ms) / 86_400_000));
  return days === 0 ? 'hoy' : days === 1 ? 'ayer' : `hace ${days} días`;
};

/** The dot stays with the word before it when the five words take two lines. */
const tight = (words) => words.replaceAll(' ·', '\u00a0·');

/** How an invitation of this phone's ended: a title and a line. */
export function endWords({ how, name, kind, device }) {
  const own = kind === 'owner'; // the owner's profile has no name of its own
  const it = own ? 'cosa tuya' : name;
  const other = 'Haz otra y mándala por otro sitio, no por el mismo chat.';
  const T = {
    allowed: [own ? 'Tu otro aparato ya está en tu Central' : `${name} ya está en tu Central`, device ? `Ha entrado con «${device}».` : ''],
    met: [`Has aceptado conectar tu Central con la de ${own ? 'esa persona' : name}`, `Cierra esta ventana y acepta su invitación para escribiros. Las Centrales quedan conectadas en cuanto ${own ? 'esa persona' : name} lo confirme en su móvil.`],
    'wrong-code': ['Invitación anulada', `Se ha escrito mal el código tres veces. Si no ha sido ${it}, alguien más tiene el enlace. ${other}`],
    crowd: ['Invitación anulada', `Dos aparatos distintos han abierto el enlace, así que alguien más lo tiene. No ha entrado nadie. ${other}`],
    reuse: ['Alguien más tiene el enlace', `Después de entrar${own ? ' el tuyo' : ` ${name}`}, otro aparato ha abierto la misma invitación. Ese no ha entrado.${device ? ` Si «${device}» no es ${own ? 'tuyo' : `de ${name}`}, quítale el acceso.` : ''}`],
    refused: ['Invitación anulada', `No ha entrado nadie. ${other}`],
    'allow-timeout': ['Ha pasado el tiempo', 'Pasaron 2 minutos sin que lo permitieras. No ha entrado nadie.'],
    'device-cancelled': ['Se ha cancelado', 'Han pulsado «Cancelar» en el aparato. No ha entrado nadie.'],
    expired: ['La invitación ha caducado', 'Nadie ha entrado con ella.'],
    reloaded: ['La invitación ya no vale', 'Tu Central se ha vuelto a abrir y las invitaciones se pierden. Haz otra.'],
    'no-person': ['Invitación anulada', 'Esa persona ya no está en tu Central, o ha cambiado. No ha entrado nadie.'],
  };
  const [title, text] = T[how] ?? ['Invitación anulada', 'El enlace ya no vale.'];
  return { title, text };
}

/**
 * @param o.sat     the Satellite (sat.house)
 * @param o.frame   (...nodes) => draws a pane
 * @param o.state   frame.js state: `busy` keeps its render() off these screens, `view`
 * @param o.post    (message) => to the product: attention opens the sheet
 * @param o.panel   () => back to Tu Central
 * @param o.hide    () => close the window
 */
export function createHouse({ sat, frame, state, post, panel, hide }) {
  const mine = new Map(); // iid -> the invitation made here, with its link and code: nobody gives them twice
  let face = null; // { name, iid }: what is drawn, so an answer that arrives late does not paint over another screen
  let waiting = null; // the invite-ask to answer

  const btn = (text, onclick, attrs = {}) => el('button', { class: 'btn', type: 'button', text, onclick, ...attrs });
  const row = (...kids) => el('div', { class: 'row' }, ...kids.filter(Boolean));
  const trusted = (fn) => (e) => e.isTrusted && fn(e); // a real press inside this frame (§5.3)
  const soon = (b) => ((b.disabled = true), setTimeout(() => (b.disabled = false), 1000), b); // DoubleClickjacking (§5.6)

  const can = () => here() && sat.house.can;

  function draw(name, iid, ...kids) {
    state.busy = true;
    face = { name, iid };
    frame(...kids);
    return face;
  }
  const still = (f) => face === f;

  function leave() {
    face = null;
    state.busy = false;
    panel();
  }

  function close() {
    face = null;
    state.busy = false;
    hide();
  }

  const isAway = (e) => ['hub-gone', 'timeout'].includes(e?.code);

  // ------------------------------------------------------------------ who is in the Central

  async function list(note = '') {
    const f = draw('list', null, el('h2', { text: 'Personas' }), el('p', { class: 'wait', role: 'status', text: 'Preguntando a tu Central…' }), row(btn('Volver', leave)));
    let house;
    try {
      house = await sat.house.get();
    } catch (e) {
      if (still(f)) frame(el('h2', { text: 'Personas' }), el('p', { class: 'error', role: 'alert', text: userText(e, 'Tu Central no ha contestado.') }), row(btn('Volver', leave), btn('Probar otra vez', () => list(), { class: 'btn primary' })));
      return;
    }
    if (!still(f)) return;
    const open = house.invites;
    frame(
      el('h2', { text: 'Personas' }),
      note ? el('p', { class: 'ok', id: 'house-note', role: 'status', text: note }) : null,
      el('div', { class: 'row start' }, btn('Invitar a alguien', trusted(() => form(house)), { class: 'btn primary', id: 'house-invite' })),
      open.length ? el('ul', { class: 'house', id: 'house-invites', 'aria-label': 'Invitaciones abiertas' }, ...open.map(openRow)) : null,
      el('ul', { class: 'house', id: 'house-people', 'aria-label': 'Quién está en tu Central' }, ...house.people.map((p) => personRow(p, house))),
      row(btn('Volver', leave, { id: 'house-back' })),
    );
  }

  function openRow(i) {
    const kept = mine.get(i.iid);
    const line = i.state === 'ask' ? 'Espera a que le dejes entrar.' : i.state === 'joining' ? 'Ha abierto el enlace.' : `Vale hasta las ${clock(i.exp)}.`;
    return el('li', { class: 'invited', 'data-invite': i.iid },
      el('div', { class: 'house-who' }, el('b', { text: i.kind === 'owner' ? 'Invitación para otro aparato tuyo' : `Invitación para ${i.name}` }), el('span', { class: 'muted small', text: i.mine ? line : `${line} Hecha en otro sitio.` })),
      i.mine ? el('div', { class: 'house-acts' },
        waiting?.iid === i.iid ? btn('Responder', () => ask(waiting), { class: 'btn small primary' }) : kept ? btn('Ver', () => made(kept), { class: 'btn small' }) : null,
        btn('Anular', trusted(async () => {
          await sat.house.cancel(i.iid).catch(() => {});
          mine.delete(i.iid);
          list();
        }), { class: 'btn small', 'data-stop': i.iid })) : null);
  }

  function personRow(p, house) {
    const own = p.kind === 'owner';
    const devices = p.devices.map((d) => el('li', { 'data-device': d.id },
      el('span', {}, d.name, el('span', { class: 'muted small', text: ` · ${d.suspended ? 'sin acceso' : seen(d.seen)}${d.fresh && !d.suspended ? ' · nuevo' : ''}` })),
      own || d.suspended ? null : stopBtn(d)));
    return el('li', { 'data-person': p.id },
      el('div', { class: 'house-who' },
        el('b', { text: own ? 'Tú' : p.name }),
        p.kind === 'child' ? el('span', { class: 'muted small', text: 'modo niños' }) : null,
        devices.length ? el('ul', { class: 'house-devices' }, ...devices) : el('span', { class: 'muted small', text: 'Sin aparatos todavía' })),
      p.kind === 'adult' && !devices.length ? el('div', { class: 'house-acts' }, btn('Invitar', trusted(() => form(house, p.id)), { class: 'btn small', 'data-invite-for': p.id })) : null);
  }

  /** «Quitar el acceso»: two presses. It stops at once; giving it back is done at the Central. */
  function stopBtn(d) {
    const b = btn('Quitar el acceso', trusted(async () => {
      if (!b.dataset.sure) {
        b.dataset.sure = '1';
        b.textContent = '¿Seguro? Pulsa otra vez';
        return;
      }
      b.disabled = true;
      try {
        await sat.house.suspend(d.id);
        list(`«${d.name}» ya no puede usar tu Central. Para devolvérselo, hazlo en ella.`);
      } catch (e) {
        b.disabled = false;
        b.textContent = userText(e, 'No se ha podido');
      }
    }), { class: 'link-btn danger', 'data-stop-device': d.id });
    return b;
  }

  // ------------------------------------------------------------------ making one

  function form(house, person = null) {
    const free = house.people.filter((p) => (p.kind === 'adult' && !p.devices.length) || p.kind === 'child');
    let who = person ?? 'new';
    const err = el('p', { class: 'error', id: 'house-err', role: 'alert' });
    const name = el('input', { type: 'text', id: 'house-name', maxlength: '32', autocomplete: 'off' });
    name.addEventListener('input', () => (err.textContent = ''));
    const radio = (group, value, text, on, note) => el('label', { class: 'pick' }, el('input', { type: 'radio', name: group, value, checked: on, onchange: paint }), el('span', { text }), note ? el('span', { class: 'muted small', text: note }) : null);
    const chosen = (group) => f0.querySelector(`input[name="${group}"]:checked`)?.value;
    const exit = (id, label) => el('input', { type: 'password', id, inputmode: 'numeric', autocomplete: 'new-password', maxlength: '6', 'aria-label': label });
    const x1 = exit('house-exit', 'Código de los padres');
    const x2 = exit('house-exit2', 'Repite el código');
    const child = el('div', { class: 'picks' },
      el('p', { class: 'muted small', text: 'Su edad' }), ...AGES.map(([v, t], i) => radio('house-age', v, t, i === 1)),
      el('label', { for: 'house-exit', text: 'Código para salir del modo niños (6 cifras)' }), x1,
      el('label', { for: 'house-exit2', text: 'Repítelo' }), x2);
    const fresh = el('div', { class: 'picks' },
      el('label', { for: 'house-name', text: 'Su nombre' }), name,
      el('div', { class: 'picks two' }, radio('house-as', 'adult', 'Adulto', true), radio('house-as', 'child', 'Niño', false)),
      child);
    const f0 = el('div', {},
      el('div', { class: 'picks', role: 'radiogroup', 'aria-label': '¿A quién invitas?' },
        radio('house-who', 'new', 'A alguien nuevo', who === 'new'),
        ...free.map((p) => radio('house-who', p.id, `A ${p.name}`, who === p.id, p.kind === 'child' ? 'modo niños' : 'aún sin aparato')),
        radio('house-who', 'self', 'A mí, en otro aparato', false)),
      fresh);
    function paint() {
      who = chosen('house-who');
      fresh.hidden = who !== 'new';
      child.hidden = chosen('house-as') !== 'child';
      err.textContent = '';
    }
    const target = () => {
      if (who === 'self') return { kind: 'self' };
      if (who !== 'new') return { kind: 'person', profile: who };
      const n = name.value.trim();
      if (!n) return (err.textContent = 'Escribe su nombre.'), name.focus(), null;
      if (chosen('house-as') !== 'child') return { kind: 'new', as: 'adult', name: n };
      if (!/^\d{6}$/.test(x1.value)) return (err.textContent = 'El código tiene que tener 6 cifras.'), null;
      if (x1.value !== x2.value) return (err.textContent = 'Los dos códigos no coinciden.'), null;
      if (/^(\d)\1{5}$/.test(x1.value) || '0123456789'.includes(x1.value) || '9876543210'.includes(x1.value)) return (err.textContent = 'Ese es muy fácil de adivinar. Elige otro.'), null;
      return { kind: 'new', as: 'child', name: n, age: chosen('house-age'), exit: x1.value };
    };
    const go = btn('Crear la invitación', trusted(async () => {
      err.textContent = '';
      const t = target();
      if (!t) return;
      go.disabled = true;
      try {
        const inv = await sat.house.invite(t, signer(pressAgain(go, err)));
        mine.set(inv.iid, inv);
        if (still(f)) made(inv);
      } catch (e) {
        go.disabled = false;
        err.textContent = why(e);
        if (isAway(e)) err.textContent += ' Mira en «Personas» si ha llegado a crearse.';
      }
    }), { class: 'btn primary', id: 'house-go' });
    const f = draw('form', null,
      el('h2', { text: 'Invitar a alguien' }),
      el('p', { class: 'muted small', text: 'Le mandas un enlace y entra desde su móvil, esté donde esté. El enlace solo vale 10 minutos.' }),
      f0, err,
      row(btn('Volver', () => list()), go));
    paint();
  }

  /** The link to send, the code to say, and the Central's words. */
  function made(inv) {
    const adult = inv.kind === 'adult';
    const message = inviteMessage(inv.link, clock(inv.exp));
    const said = el('p', { class: 'muted small', id: 'house-copied', role: 'status' });
    const copy = btn('Copiar', trusted(() => navigator.clipboard.writeText(message).then(() => (said.textContent = 'Copiada. Pégala en un mensaje.'), () => (said.textContent = 'No se ha podido copiar.'))), { id: 'house-copy' });
    const share = typeof navigator.share === 'function' ? btn('Enviar la invitación', trusted(() => navigator.share({ text: message }).catch(() => {})), { class: 'btn primary', id: 'house-share' }) : null;
    if (!share) copy.className = 'btn primary';
    draw('made', inv.iid,
      el('h2', { text: inv.kind === 'owner' ? 'Invitación para otro aparato tuyo' : `Invitación para ${inv.name}` }),
      el('p', { class: 'muted small', text: `Vale hasta las ${clock(inv.exp)}.` }),
      el('ol', { class: 'steps howto' },
        el('li', {}, el('b', { text: adult ? `Mándale el enlace a ${inv.name}` : inv.kind === 'child' ? `Abre el enlace en el aparato de ${inv.name}` : 'Abre el enlace en tu otro aparato' }), el('div', { class: 'row start' }, share, copy), said),
        el('li', {}, el('b', { text: adult ? `Llama a ${inv.name} y léele estas palabras` : 'Comprueba que allí salen estas palabras' }), el('p', { class: 'fp big-fp', id: 'house-hub-words', text: tight(inv.words) }), adult ? el('p', { class: 'muted small', text: 'Son las de tu Central, y le salen en su pantalla.' }) : null),
        el('li', {}, el('b', { text: adult ? 'Dile este código' : 'Escribe allí este código' }), el('p', { class: 'sas', id: 'house-code', text: `${inv.digits.slice(0, 3)} ${inv.digits.slice(3)}` }), el('p', { class: 'muted small', text: 'De viva voz, no en el mismo mensaje que el enlace.' }))),
      el('p', { class: 'wait', id: 'house-state', role: 'status', text: 'Cuando lo escriba, aquí le dejarás entrar.' }),
      row(btn('Anular', trusted(async () => {
        await sat.house.cancel(inv.iid).catch(() => {});
        mine.delete(inv.iid);
        list();
      }), { id: 'house-cancel' }), btn('Volver', () => list(), { id: 'house-list' })),
    );
  }

  // ------------------------------------------------------------------ «Permitir»

  /** Somebody typed the code: the words of their device, to be heard from them. Opens the sheet by itself. */
  function ask(ev) {
    waiting = ev;
    if (ev.central) return askMeet(ev);
    const own = ev.kind === 'owner';
    const no = own ? 'No es mío' : ev.kind === 'child' ? `No es de ${ev.name}` : `No es ${ev.name}`;
    const err = el('p', { class: 'error', id: 'house-err', role: 'alert' });
    const done = () => {
      if (waiting?.iid === ev.iid) waiting = null;
    };
    const yes = soon(btn('Permitir', trusted(async () => {
      err.textContent = '';
      yes.disabled = true;
      try {
        await sat.house.allow(ev.iid, ev.dfp, signer(pressAgain(yes, err)));
        done();
      } catch (e) {
        yes.disabled = false;
        err.textContent = why(e);
      }
    }), { class: 'btn primary', id: 'house-yes' }));
    draw('ask', ev.iid,
      el('h2', { text: own ? '¿Dejas entrar a este aparato?' : ev.kind === 'child' ? `¿Dejas entrar al aparato de ${ev.name}?` : `¿Dejas entrar a ${ev.name}?` }),
      el('p', { text: ev.kind === 'adult' ? `Permítelo solo si ${ev.name} te lee estas palabras, sin que tú se las digas:` : 'Permítelo solo si en el aparato salen estas palabras:' }),
      el('p', { class: 'fp big-fp', id: 'house-words', text: tight(wordsOfFp(b64urlDecode(ev.dfp, 16), ev.v).join(' · ')) }),
      el('p', { class: 'muted small', text: `«${ev.device}» · ${ev.platform}` }),
      el('p', { class: 'muted small', text: `Si alguien te llama o te escribe para que pulses Permitir, pulsa «${no}».` }),
      err,
      row(btn(no, trusted(async () => {
        done();
        await sat.house.refuse(ev.iid).catch(() => {});
        if (face?.iid === ev.iid) list();
      }), { id: 'house-no' }), yes),
    );
    state.view = 'house';
    post({ t: 'attention', why: 'invite' });
  }

  /** They have a Central of their own and ask to connect the two: nobody enters, and it is decided here with the passkey. */
  function askMeet(ev) {
    const err = el('p', { class: 'error', id: 'house-err', role: 'alert' });
    const yes = soon(btn('Conectar', trusted(async () => {
      err.textContent = '';
      yes.disabled = true;
      try {
        await sat.house.connect(ev.iid, ev.dfp, ev.hid, signer(pressAgain(yes, err)));
        if (waiting?.iid === ev.iid) waiting = null;
      } catch (e) {
        yes.disabled = false;
        err.textContent = why(e);
      }
    }), { class: 'btn primary', id: 'house-meet' }));
    draw('ask', ev.iid,
      el('h2', { text: `${ev.name} quiere conectar su Central con la tuya` }),
      el('p', { id: 'house-their-central', text: `La suya se llama «${ev.central}». Nadie entra en la del otro: las dos se pasan los mensajes que os escribáis, que van cerrados y ninguna puede leer. Podrás desconectarlas cuando quieras, en tu Central.` }),
      el('p', { text: `Acepta solo si ${ev.name} te lee estas palabras, sin que tú se las digas:` }),
      el('p', { class: 'fp big-fp', id: 'house-words', text: tight(wordsOfFp(b64urlDecode(ev.dfp, 16), ev.v).join(' · ')) }),
      el('p', { class: 'muted small', text: `Si no es ${ev.name}, o no quieres conectarlas, pulsa «No conectar».` }),
      err,
      row(btn('No conectar', trusted(async () => {
        if (waiting?.iid === ev.iid) waiting = null;
        await sat.house.refuse(ev.iid).catch(() => {});
        if (face?.iid === ev.iid) list();
      }), { id: 'house-no' }), yes),
    );
    state.view = 'house';
    post({ t: 'attention', why: 'invite' });
  }

  /** What the Central says of an invitation of this phone's. */
  function ended(ev) {
    mine.delete(ev.iid);
    if (waiting?.iid === ev.iid) waiting = null;
    const shown = face?.iid === ev.iid;
    // «Anular» and «No es …» pressed here already went back to the list; a link that ran out says so only where it is seen
    if (!shown && ['cancelled', 'refused', 'expired', 'reloaded', 'allow-timeout', 'device-cancelled', 'no-person'].includes(ev.how)) {
      if (face?.name === 'list') list();
      return;
    }
    const { title, text } = endWords(ev);
    draw('end', ev.iid,
      el('h2', { id: 'house-end', text: title }),
      text ? el('p', { role: 'status', text }) : null,
      // what comes next is outside this window: the chat has their invitation
      row(btn(ev.how === 'met' ? 'Cerrar' : 'Hecho', () => (ev.how === 'met' ? close() : list()), { class: 'btn primary', id: 'house-done' })));
    if (!shown) {
      state.view = 'house';
      post({ t: 'attention', why: 'invite' });
    }
  }

  return {
    can, here, list, ended,
    ask: (ev) => can() && ask(ev),
    /** The panel is opened while somebody waits: straight to the answer. */
    resume: () => !!waiting && can() && (ask(waiting), true),
    forget: () => (mine.clear(), (waiting = null), (face = null)),
  };
}
