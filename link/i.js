// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
// elffuss.com/link/i.html (spec 001 FR-068, contracts/invite.md): where an invitation to somebody's Central opens. The
// invitation is after the «#», so it never reaches a server. This page reads it once, takes it out of the address
// before anything renders (neither the history nor «Añadir a pantalla de inicio» keeps it) and joins nothing: it goes
// to the installed app, copied by the person or, when the link opened inside that app, handed over in this same tab
// (join.js takeHandoff). Classic script in <head>, so it runs first; then it names the platform on <html>, so the page
// shows only this device's install step (frame.css).
(function () {
  var text = location.origin + location.pathname + location.hash;
  var m = /^#1\.[\w-]+\.[\w-]+\.[\w-]+\.([0-9a-z]{1,7})$/.exec(location.hash);
  history.replaceState(null, '', location.pathname);

  var ua = navigator.userAgent;
  var ios = /iP(hone|ad)/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  document.documentElement.setAttribute('data-plat', ios ? 'ios' : /Android/.test(ua) ? 'android' : 'desktop');

  if (m && (navigator.standalone === true || !matchMedia('(display-mode: browser)').matches)) {
    try {
      sessionStorage.setItem('elffuss-link-invite', text);
      location.replace('/?link=1');
      return;
    } catch (e) { /* storage blocked: it is copied by hand, as in a browser */ }
  }

  var until = m ? parseInt(m[1], 36) * 1000 : 0;
  function late() {
    return Date.now() >= until;
  }
  function bad(why) {
    document.getElementById('i-ok').hidden = true;
    document.getElementById('i-bad').hidden = false;
    document.getElementById('i-why').textContent = why;
  }
  function expired() {
    bad('Esta invitación ha caducado: solo valen 10 minutos.');
  }

  document.addEventListener('DOMContentLoaded', function () {
    if (!m) return bad('Este enlace no está completo. Ábrelo otra vez desde el mensaje que te mandaron.');
    if (late()) return expired();
    var d = new Date(until);
    document.getElementById('i-until').textContent = 'Vale hasta las ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') + '.';
    setInterval(function () { if (late()) expired(); }, 5000);
    var said = document.getElementById('i-copied');
    document.getElementById('i-copy').addEventListener('click', function () {
      if (late()) return expired();
      var fail = function () { said.textContent = 'No se ha podido copiar. Vuelve al mensaje y copia el enlace desde allí.'; };
      if (!navigator.clipboard) return fail();
      navigator.clipboard.writeText(text).then(function () { said.textContent = 'Copiada. Ahora abre Elffuss.'; }, fail);
    });
  });
})();
