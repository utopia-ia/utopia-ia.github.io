// The page's language before first paint (index.html, the chat). A file and not an inline script: the site's
// Content-Security-Policy runs no inline script (deploy/headers.json). Loaded with a plain <script src> in <head>, so it
// still runs before the body is painted.
/* Language before first paint: ?lang=, then the saved choice, then a browser language starting with "es", then English.
   The Spanish URL (?lang=es) is its own canonical, so Spanish keeps an indexable address. */
(function () {
  var d = document.documentElement, l = null, q = null;
  function ok(v) { return v === 'en' || v === 'es' ? v : null; }
  try { q = l = ok(new URLSearchParams(location.search).get('lang')); } catch (e) {}
  if (!l) { try { l = ok(localStorage.getItem('elffuss-lang')); } catch (e) {} }
  if (!l) { l = (navigator.language || '').toLowerCase().indexOf('es') === 0 ? 'es' : 'en'; }
  d.lang = l;
  d.className += ' js';
  // The Central's own computer (Link spec local-profiles FR-080): nothing of anyone shows until the Central says who is
  // here (chat.js and seat.js). Then not the kids class either: a child's seat comes from the Central, not this browser.
  var shared = false;
  try { shared = JSON.parse(localStorage.getItem('elffuss-shared') || 'null').local === true; } catch (e) {}
  if (shared) d.className += ' local-gate';
  // Elffuss Kids: a device in a child profile opens straight into kids mode (chat.js mounts it; this only keeps the
  // chat from showing for a moment before it).
  if (!shared) { try { if (/"on":true/.test(localStorage.getItem('elffuss.kids') || '')) d.className += ' kids'; } catch (e) {} }
  if (l === 'es') document.title = 'Elffuss · Chatea con una IA que corre en tu navegador';
  if (q === 'es') { var c = document.querySelector('link[rel="canonical"]'); if (c) c.href = 'https://elffuss.com/?lang=es'; }
  // The Elffuss Kids app (kids.elffuss.com → /?kids=1): its own name and icon, so «Add to Home Screen» makes the
  // children's app, and its door from the first paint (chat/kids/door.js) unless this device is already a child's.
  var k = null;
  try { k = new URLSearchParams(location.search).get('kids'); } catch (e) {}
  if (k === '1' && !shared) {
    if (!/(^|\s)kids(\s|$)/.test(d.className)) d.className += ' kids-puerta';
    document.title = 'Elffuss Kids';
    var swap = function () {
      var m = document.querySelector('link[rel="manifest"]'); if (m && m.getAttribute('href') !== 'chat/kids/manifest.json') m.setAttribute('href', 'chat/kids/manifest.json');
      var a = document.querySelector('link[rel="apple-touch-icon"]'); if (a) a.setAttribute('href', 'chat/kids/img/icon-180.png');
      var t = document.querySelector('meta[name="apple-mobile-web-app-title"]'); if (t) t.setAttribute('content', 'Elffuss Kids');
      var h = document.querySelector('meta[name="theme-color"]'); if (h) h.setAttribute('content', '#7fb35a');
    };
    // The head is still being parsed: change each tag as it arrives, before the browser reads it.
    var mo = new MutationObserver(swap);
    mo.observe(d, { childList: true, subtree: true });
    document.addEventListener('DOMContentLoaded', function () { swap(); mo.disconnect(); });
  }
})();
