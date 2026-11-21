// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
// The anonymizer of conversation feedback (feedback.js loads it on the first like, dislike or report). Deterministic,
// no dependencies, no network: the same file runs in Node for the tests (tests/anonymize.mjs) and in Safari
// (tests/anonymize-webkit.mjs).
//
//   anonymize(text) → text; anonymize([text, …]) → [text, …], ONE conversation: every personal detail becomes [TYPE_n],
//   numbered per type in order of first appearance across the array, the same entity always the same number. Text that
//   already is a placeholder stays as it is, so a second run changes nothing.
//   leftovers(text) / redactLeftovers(text): the safety net run after it, with the two patterns the server checks too
//   (LEFTOVER; elffuss-claw server/serve.py, /proxy/feedback).
//
// Each pass claims spans that never overlap an earlier claim; a claimed span is masked for the later passes. What it
// misses (a name nobody listed, once, at a sentence start, or alone in a code string with no key or title before it; a
// name in lower case with no relation, label or «me llamo» before it; a name in capitals in a line all in capitals
// with no word for a person before it; companies and places in lower case; names in scripts with no capital letters,
// unless «my name is» or a title comes before them; combinations of details) is why the person can check exactly
// what goes and cancel (feedback.js).
// It needs regex lookbehind and the d flag (Chrome 90, Safari 16.4): on an older browser this module fails to load,
// and then nothing is sent.
import * as W from './anonymize-lists.js';
const { fold } = W;

export const VERSION = '1.2.0';       // goes into the payload (anonymizer); bump on any change that alters the output

// What every pass reads, and what the output is built from: one plain form for text that looks the same. NFKC turns
// full-width letters and digits («６１２», «＠»), ligatures and the like into plain ones (not º and ª, which it would make
// o and a); characters that print nothing go (a soft hyphen pasted from a PDF, joiners, direction marks), and a digit
// of any script becomes its ASCII digit («٦١٢» → «612»): every rule below reads ASCII digits, and so does the server.
// feedback-payload.js cleanText does the same (tests/feedback-payload.mjs checks they agree).
const INVISIBLE = /[\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180F\u3164\uFFA0]/gu;
const ND = /\p{Nd}/u;
// Decimal digits come in runs of ten, 0 to 9 (Unicode's rule); two runs can sit side by side, hence the remainder.
const asciiDigit = (d) => { const c = d.codePointAt(0); let z = c; while (ND.test(String.fromCodePoint(z - 1))) z--; return String((c - z) % 10); };
export function plain(s) {
  return String(s).normalize('NFC').replace(/[^\u00AA\u00BA]+/g, (r) => r.normalize('NFKC')).replace(INVISIBLE, '').replace(/(?![0-9])\p{Nd}/gu, asciiDigit);
}
const S = '\uE000';                    // mask for claimed spans: not a letter, digit or space
const B = '(?<![\\p{L}\\p{N}])';

// ── spans ──────────────────────────────────────────────────────────────────────────────────────────────
// A text's state: its claims, which code units they took, and the masked text the patterns read, kept as an array of
// code units and joined again only after a claim changed it. Checking a claim looks only at its own span, so a long
// conversation costs time in proportion to its length (the prototype compared every claim with every other one and
// rebuilt the mask for every pattern).
function state(t) { return { t, cl: [], taken: new Uint8Array(t.length), units: t.split(''), m: t, dirty: false, where: null }; }
function masked(st) { if (st.dirty) { st.m = st.units.join(''); st.dirty = false; } return st.m; }
function add(st, s, e, type, key, extra = {}) {
  e = Math.min(e, st.t.length);
  if (s >= e) return false;
  for (let i = s; i < e; i++) if (st.taken[i]) return false;
  st.cl.push({ s, e, type, key, ...extra });
  st.taken.fill(1, s, e);
  for (let i = s; i < e; i++) st.units[i] = S;
  st.dirty = true;
  return true;
}
function each(st, re, fn) {
  const m = masked(st);
  for (const x of m.matchAll(re)) fn(x, m);
}
const trimEnd = (s) => {
  for (;;) {
    if (/[.,;:!?»”"']$/.test(s)) { s = s.slice(0, -1); continue; }
    if (s.endsWith(')') && (s.match(/\(/g) || []).length < (s.match(/\)/g) || []).length) { s = s.slice(0, -1); continue; }
    if (s.endsWith(']') && (s.match(/\[/g) || []).length < (s.match(/\]/g) || []).length) { s = s.slice(0, -1); continue; }
    return s;
  }
};
// The first index of a sorted array whose value is greater than x.
function above(a, x) { let lo = 0, hi = a.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (a[mid] <= x) lo = mid + 1; else hi = mid; } return lo; }
// [s, e) ranges, merged and sorted once → (p) => is p inside one (a binary search, not a scan of every range).
function inRanges(rs) {
  rs.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const starts = [], ends = [];
  for (const [s, e] of rs) {
    if (starts.length && s <= ends[ends.length - 1]) { if (e > ends[ends.length - 1]) ends[ends.length - 1] = e; } else { starts.push(s); ends.push(e); }
  }
  return (p) => { const i = above(starts, p); return i > 0 && p < ends[i - 1]; };
}

// ── code regions: fences and inline code; strings, comments and HTML text inside them ──────────────────────
// Exactly what the chat's own renderer (md.js) shows as code: a fence opens on a line of ``` and at most one tag word,
// and closes on a line of ``` alone (one never closed runs to the end of the text); ``` with words after it on its line,
// and ~~~, are text there, so they are prose here. Inside code only strings, comments and, in a fence of HTML or a
// framework that writes it, the text between tags («>…<», never a script's or a style's body) are read for names; code
// names themselves are never touched. A fence tagged md, markdown, text, txt or plain is prose. A fence of data or
// plain text (untagged, csv, yaml, ini, a log, a console's output, an email…) and inline code are read whole like a
// code string: a name there needs proof (a listed name, a title, «Hola», a key such as «nombre:» or «author»), and a
// name already replaced elsewhere in the conversation is replaced there too.
const HTMLISH = new Set(['html', 'htm', 'xml', 'svg', 'vue', 'jsx', 'tsx', 'svelte', 'astro']);
const PROSE_FENCE = new Set(['md', 'markdown', 'text', 'txt', 'plain']);
const TEXT_FENCE = new Set(['', 'csv', 'tsv', 'yaml', 'yml', 'ini', 'toml', 'conf', 'cfg', 'properties', 'env', 'dotenv', 'log', 'logs', 'plaintext',
  'console', 'output', 'terminal', 'shell-session', 'email', 'eml', 'mail', 'letter', 'vcard', 'vcf', 'ics']);
export const FENCE_OPEN = /^\s*```\s*([\w+-]*)\s*$/, FENCE_CLOSE = /^\s*```\s*$/;     // md.js render()
// Block comments, Python's triple-quoted strings, template literals, line comments, quoted strings.
const STR_COMMENT = /\/\*[\s\S]*?\*\/|"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|`(?:[^`\\]|\\[\s\S])*`|(?<![:\w])\/\/[^\n]*|(?<![\w$&])#(?![!\w{])[^\n]*|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g;
function regions(t) {
  const fences = [];
  const lines = t.split('\n'); let off = 0, open = null;
  for (const ln of lines) {
    const end = off + ln.length;
    if (open) { if (FENCE_CLOSE.test(ln)) { open.e = end; open.bodyEnd = off; fences.push(open); open = null; } }
    else {
      const f = FENCE_OPEN.exec(ln);
      if (f) open = { s: off, body: Math.min(end + 1, t.length), tag: f[1].toLowerCase() };
    }
    off = end + 1;
  }
  if (open) { open.e = t.length; open.bodyEnd = t.length; fences.push(open); }
  const codeFences = fences.filter((f) => !PROSE_FENCE.has(f.tag));
  const code = codeFences.map((f) => [f.s, f.e]);
  const inFence = inRanges(code.map((r) => r.slice()));
  const text = [];
  for (const x of t.matchAll(/`[^`\n]+`/g)) {
    if (inFence(x.index)) continue;
    code.push([x.index, x.index + x[0].length]);
    text.push([x.index + 1, x.index + x[0].length - 1]);
  }
  // Strings and comments only in a fence's body: its own ``` lines would read as template literals.
  for (const f of codeFences) {
    if (TEXT_FENCE.has(f.tag)) { text.push([f.body, f.bodyEnd]); continue; }
    for (const x of t.slice(f.body, f.bodyEnd).matchAll(STR_COMMENT)) text.push([f.body + x.index, f.body + x.index + x[0].length]);
  }
  for (const f of codeFences) {
    const body = t.slice(f.s, f.e);
    if (!HTMLISH.has(f.tag)) continue;
    const inScript = inRanges([...body.matchAll(/<(script|style)\b[^>]*>/gi)].map((x) => {
      const from = x.index + x[0].length, close = body.slice(from).search(new RegExp(`</${x[1]}\\s*>`, 'i'));
      return [from, close < 0 ? body.length : from + close];
    }));
    for (const x of body.matchAll(/>([^<>]+)</g)) if (!inScript(x.index + 1)) text.push([f.s + x.index + 1, f.s + x.index + 1 + x[1].length]);
    for (const x of body.matchAll(/<!--[\s\S]*?(?:-->|$)/g)) text.push([f.s + x.index, f.s + x.index + x[0].length]);
  }
  const inCode = inRanges(code), inText = inRanges(text);
  return (p) => (inCode(p) ? (inText(p) ? 'codetext' : 'code') : 'prose');
}
const whereOf = (st) => st.where || (st.where = regions(st.t));

// ── passes ─────────────────────────────────────────────────────────────────────────────────────────────
function urls(st) {
  each(st, /(?<![\p{L}\p{N}@.])(?:[a-z][a-z0-9+.-]{1,20}:\/\/|www\.)[^\s<>"'`\uE000]+/giu, (x) => {
    const u = trimEnd(x[0]);
    const h = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^@\/?#]*@)?(\[[^\]]+\]|[^:\/?#]+)(:\d+)?(.*)$/i.exec(u);
    const host = (h?.[1] || '').toLowerCase(), port = h?.[2], rest = h?.[3] || '';
    // Kept only as the server's last check keeps it: elffuss.com or a subdomain, no port, nothing after but «/». A
    // loopback link («http://localhost:8080») is replaced here, or the last check would blank it to [REDACTED].
    const keep = (host === 'elffuss.com' || host.endsWith('.elffuss.com')) && !port && /^\/?$/.test(rest);
    add(st, x.index, x.index + u.length, keep ? 'KEEP' : 'URL', u);
  });
}
const classes = (v) => ({ up: (v.match(/[A-Z]/g) || []).length, lo: (v.match(/[a-z]/g) || []).length, di: (v.match(/\d/g) || []).length });
// Words that contain a secret's name and are not one, and values that say what goes in a key, not what it holds: a
// type («password: string»), a variable or a call in code («$DB_PASSWORD», «process.env.TOKEN», «user.password»,
// «getToken()»), a mask or a stand-in («********», «<your-password>»).
const NOT_A_KEY = /^(?:authors?|author[A-Za-z_]+|authorit(?:y|ies)|authorship|secret[oa]s?|secretari[oa]s?|secretamente|passages?|passengers?|compass(?:es)?|bypass(?:es)?|(?:max|min|num|n|total|prompt|completion|input|output|new|max_new|max_completion|max_output)_?tokens|tokens|token_?(?:count|type|types|id|ids|len|length|limit|limits|usage)|tokeniz[A-Za-z_]*)$/i;
const NOT_A_SECRET = /^(?:bearer|basic|token|digest|true|false|null|none|nil|undefined|string|str|number|int|integer|bool|boolean|any|unknown|object|bytes|text|varchar|char|required|optional|hidden|redacted|secret|password|x{3,}|\*{3,}|•{3,}|<[^<>]*>|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|(?:process\.env|os\.environ|env)[.[][A-Za-z0-9_.'"[\]]*|\{\{[^}]*\}\}|\.\.\.|…|[A-Za-z_$][A-Za-z_$]*(?:\.[A-Za-z_$][A-Za-z_$]*)+|[A-Za-z_$][\w$.]*\()$/i;
// What a password is like, said after «es» or «is»: not the password. ALWAYS never is one; the others are one only
// when more words of the same phrase follow them («my password is correct horse battery staple»).
const ALWAYS = new Set(['muy', 'demasiado', 'bastante', 'tan', 'super', 'mas', 'menos', 'too', 'very', 'so', 'quite', 'not', 'never', 'no', 'nunca',
  'otra', 'another', 'esta', 'este', 'esa', 'ese', 'this', 'that', 'una', 'the', 'mia', 'tuya', 'suya', 'mine', 'yours', 'igual', 'same', 'distinta',
  'different', 'misma', 'mismo', 'still', 'also', 'now', 'ahora', 'todavia', 'aun', 'siempre', 'always', 'just', 'solo']);
const DESCRIBES = new Set([...ALWAYS, 'incorrecta', 'incorrecto', 'correcta', 'correcto', 'wrong', 'incorrect', 'correct', 'invalid', 'invalida',
  'valida', 'valid', 'segura', 'seguro', 'debil', 'fuerte', 'nueva', 'nuevo', 'larga', 'corta', 'obligatoria', 'required', 'secure', 'weak', 'strong',
  'new', 'long', 'short', 'case', 'case-sensitive', 'sensitive', 'expired', 'caducada', 'expirada', 'secreta', 'secreto', 'secret', 'stored', 'hashed',
  'encrypted', 'saved', 'sent', 'guardada', 'guardado', 'cifrada', 'cifrado', 'encriptada', 'encriptado', 'almacenada', 'enviada', 'olvidada',
  'bloqueada', 'temporal', 'provisional', 'robusta', 'compleja', 'dificil', 'facil', 'simple', 'sencilla', 'obvia', 'mala', 'buena', 'easy', 'hard',
  'complex', 'temporary', 'personal', 'privada', 'private', 'unica', 'unique']);
// After a password, the words that end it: it is one word, or a few words up to one of these («mi contraseña es
// girasol porque…», «perro azul cielo»).
const ENDS_VALUE = new Set(['aunque', 'pero', 'porque', 'pues', 'entonces', 'asi', 'tambien', 'desde', 'hasta', 'con', 'sin', 'para', 'por', 'de',
  'del', 'en', 'que', 'y', 'e', 'o', 'u', 'ni', 'como', 'si', 'no', 'ya', 'but', 'and', 'or', 'so', 'because', 'since', 'though', 'although', 'yet',
  'for', 'from', 'with', 'without', 'to', 'in', 'on', 'at', 'as', 'if', 'which', 'that', 'who', 'again', 'anyway', 'lol', 'jaja', 'jajaja']);
const strongValue = (v) => v.length >= 6 && /\p{L}/u.test(v) && (/\p{N}/u.test(v) || /[!#$%&*+=?@^_~]/.test(v));
// A table in the chat's markdown (md.js: a row of |, then a row of ---): the cells of the columns whose head says what
// they hold. → [[s, e], …] of the cells' trimmed text.
function tableCells(m, head) {
  const out = [], lines = m.split('\n'), starts = [];
  let off = 0; for (const ln of lines) { starts.push(off); off += ln.length + 1; }
  const SEP = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;
  const cells = (ln, base) => {
    const out = []; let i = 0; const t = ln;
    let a = t.indexOf('|') === t.search(/\S/) ? t.indexOf('|') + 1 : 0;
    for (i = a; i <= t.length; i++) if (i === t.length || t[i] === '|') { out.push([base + a, base + i]); a = i + 1; }
    if (/\|\s*$/.test(t)) out.pop();
    return out.map(([s, e]) => { const v = m.slice(s, e), l = v.length - v.trimStart().length, r = v.length - v.trimEnd().length; return [s + l, e - r]; });
  };
  for (let i = 0; i + 1 < lines.length; i++) {
    if (!lines[i].includes('|') || !SEP.test(lines[i + 1])) continue;
    const cols = cells(lines[i], starts[i]).map(([s, e], k) => (head(fold(m.slice(s, e).replace(/[*_`:]/g, '').trim()), cells(lines[i], starts[i]).map(([a, b]) => fold(m.slice(a, b).replace(/[*_`:]/g, '').trim()))) ? k : -1)).filter((k) => k >= 0);
    let j = i + 2;
    for (; j < lines.length && lines[j].includes('|') && lines[j].trim(); j++) {
      if (!cols.length) continue;
      const row = cells(lines[j], starts[j]);
      for (const k of cols) if (row[k] && row[k][1] > row[k][0]) out.push(row[k]);
    }
    i = j - 1;
  }
  return out;
}
const SECRET_HEAD = (h) => /^(?:contrasenas?|claves?|passwords?|pass|pwd|pin|psk|passphrase|secreto|secret|token|api key|clave wifi|contrasena wifi)$/.test(h);
// …and the logins next to them («| Usuario | Contraseña |»); an address there is left to the email pass.
const LOGIN_HEAD = (h) => /^(?:usuari[oa]s?|users?|usernames?|nombre de usuario|logins?|cuentas?|accounts?|alias|nick|handle)$/.test(h);
function tableColumns(st, head, type) {
  for (const [s, e] of tableCells(masked(st), head)) {
    const v = st.t.slice(s, e);
    if (/^(?:-+|—|–|n\/a|na|ninguna|none|\*+|\?)$/i.test(v) || /\uE000/.test(masked(st).slice(s, e)) || (type === 'ID' && /@/.test(v))) continue;
    add(st, s, e, type, type === 'ID' ? v.toLowerCase() : type === 'PERSON' ? fold(v).replace(/\s+/g, ' ') : v, type === 'PERSON' ? { person: true } : {});
  }
}
// In words: «mi contraseña es girasolazul», «my wifi password is sunflower», «contraseña del wifi: Girasol», «la
// contraseña wifi es …», «the password I use everywhere is …», «Clave WiFi (WPA2): …», «Contraseña → …», a label alone
// on its line and the password on the next; with no sign between them when it looks like one («contraseña
// Girasol88», «pwd Girasol88»); after «a», «to» or «por» («cambié la contraseña a Girasol88», «I changed my password to
// …»). Up to four words between the word and the sign. Not a word that says what the password is like (wrong, nueva,
// segura…); «clave», «pass» and «pin» only when it is clearly one («la clave es practicar» is advice): a possessive
// before it, what it is for after it («la clave del wifi»), or a value with a digit or a sign.
const KEY_WORD = /(?<![\p{L}\p{N}_])(contraseñas?|contrasenas?|claves?|passwords?|passwd|passcode|passphrase|pass|pwd|pin|psk|cvv2?|cvc2?|csc)(?![\p{L}\p{N}_])/giu;
const AMBIGUOUS_KEY = new Set(['clave', 'claves', 'pass', 'pin']);
const ACCOUNT = /^\(?(?:wi-?fi|red|router|wpa2?|wpa3|correo|email|e-mail|mail|gmail|hotmail|outlook|banco|cuenta|tarjeta|movil|telefono|ordenador|portatil|pc|acceso|usuario|app|aplicacion|web|pagina|netflix|instagram|facebook|twitter|tiktok|amazon|paypal|bizum|icloud|apple|google|microsoft|windows|mac|iphone|android|admin|administrador|root|servidor|server|vpn|ssh|ftp|bd|db|caja|alarma|puerta|portal|candado|zip|pdf|archivo|fichero|disco|usb|sim|puk|steam|discord|telegram|whatsapp|moodle|campus|intranet|account|bank|card|phone|computer|laptop|network|access|login|user|site|website|database|safe|door|alarm|lock|file|drive|disk|visa|mastercard)\)?$/;
function inWords(st) {
  const m = masked(st);
  const word = /^[ \t]+(\(?[^\s\uE000:=→.,;!?¿¡"«»]+\)?)/u;
  const SEP = /^(?:[ \t]*(?::|=|→|->|=>)[ \t]*|[ \t]+[-–—][ \t]+|[ \t]+(?:es|is|son|are|era|was|were|será|sera|sería|seria)[ \t]*:?[ \t]+)/iu;
  const TO = /^[ \t]+(?:a|to|por|into)[ \t]+/iu;
  for (const x of m.matchAll(KEY_WORD)) {
    const key = fold(x[1]), ks = x.index;
    const possessive = /(?:^|[^\p{L}])(?:mi|mis|tu|tus|su|sus|my|your|our|nuestra|nuestras)\s+$/iu.test(m.slice(Math.max(0, ks - 12), ks));
    const cvv = /^(?:cvv2?|cvc2?|csc)$/.test(key), pin = key === 'pin';
    let p = ks + x[0].length, free = [], done = false;
    for (let w = 0; w <= 4 && !done; w++) {
      const rest = m.slice(p, p + 200);
      // A label alone on its line, the password alone on the next one («Contraseña\nGirasol88»).
      const nl = /^[ \t]*:?[ \t]*\n[ \t]*([^\s\uE000]+)[ \t]*(?:\n|$)/u.exec(rest);
      const lineStart = m.lastIndexOf('\n', ks - 1) + 1;
      const sep = SEP.exec(rest), to = TO.exec(rest);
      let v = -1, form = '';
      if (sep) { v = p + sep[0].length; form = /[:=→>-]/.test(sep[0]) ? 'sign' : 'is'; }
      else if (nl && !free.length && !/[\p{L}\p{N}]/u.test(m.slice(lineStart, ks).replace(/[*_#>-]/g, ''))) { v = p + nl[0].indexOf(nl[1]); form = 'line'; }
      else if (to) { v = p + to[0].length; form = 'to'; }
      else if (w <= 3) { const t = /^[ \t]+/.exec(rest); if (t) { v = p + t[0].length; form = 'bare'; } }
      if (v >= 0 && tryValue(v, form)) done = true;
      const nx = word.exec(rest);
      if (!nx || done) break;
      free.push(fold(nx[1]));
      p += nx[0].length;
    }
    function tryValue(v, form) {
      const tok = /^[^\s\uE000]+/u.exec(m.slice(v));
      if (!tok) return false;
      let val = tok[0].replace(/[.,;:)?»"'”]+$/, '');
      const fv = fold(val);
      if (!val || ALWAYS.has(fv) || NOT_A_SECRET.test(val)) return false;
      const sign = /\p{N}/u.test(val) || /[!#$%&*+=?@^_~]/.test(val);
      if (cvv) { if (!/^\d{3,4}$/.test(val)) return false; return add(st, v, v + val.length, 'SECRET', val); }
      if (pin && !/^\d{4,8}$/.test(val) && !(form !== 'bare' && strongValue(val))) return false;
      if (form === 'bare' || form === 'to') { if (!strongValue(val) && !(pin && /^\d{4,8}$/.test(val))) return false; return add(st, v, v + val.length, 'SECRET', val); }
      if (val.length < 4 && !(pin && /^\d{4}$/.test(val))) return false;
      // «mis contraseñas en una tabla: gmail …» introduces a list: a plural takes only what looks like a password.
      if (/s$/.test(key) && !strongValue(val)) return false;
      if (AMBIGUOUS_KEY.has(key) && !possessive && !free.some((f) => ACCOUNT.test(f)) && !sign) return false;
      // More words of the same phrase: a passphrase («perro azul cielo», «correct horse battery staple»), up to five.
      let e = v + val.length;
      if (val === tok[0] && form !== 'line') {
        for (let k = 1; k < 5; k++) {
          const nx = /^[ \t]+([\p{L}\p{N}][\p{L}\p{N}'’_-]*)(?=[ \t.,;:!?)]|$)/u.exec(m.slice(e));
          if (!nx || W.STOP.has(fold(nx[1])) || ENDS_VALUE.has(fold(nx[1]))) break;
          e += nx[0].length;
        }
      }
      if (DESCRIBES.has(fv) && e === v + val.length) return false;
      return add(st, v, e, 'SECRET', st.t.slice(v, e));
    }
  }
}
// «he puesto Girasol88 como contraseña», «uso girasol como contraseña», «Hunter2! as my password».
function asPassword(st) {
  each(st, /(?<![\p{L}\p{N}_])([^\s\uE000¿¡(«"]{4,64})[ \t]+(?:como|as|de)[ \t]+(?:(?:mi|la|una|my|the|a)[ \t]+)?(?:contraseña|contrasena|clave|password|pass|pin)(?![\p{L}])/giud, (x) => {
    const v = x[1].replace(/[.,;:]+$/, ''), f = fold(v);
    const plainOne = /^\p{Ll}+$/u.test(v) && !W.STOP.has(f) && !W.COMMON.has(f) && !DESCRIBES.has(f) && / como /i.test(x[0]);
    if (strongValue(v) || plainOne) add(st, x.indices[1][0], x.indices[1][0] + v.length, 'SECRET', v);
  });
}
// Command lines that take a password: docker, podman and helm login -p, sshpass -p, htpasswd -b, net user, smbclient
// and mount -U user%password, redis-cli -a, openssl pass:, 7z and rar -p, zip -P, and any --password / --passwd value.
function commandLines(st) {
  const lit = (re, g, test = () => true, type = 'SECRET') => each(st, re, (x) => {
    const v = x[g]; if (!v || !test(v)) return;
    add(st, x.indices[g][0], x.indices[g][1], type, type === 'ID' ? v.toLowerCase() : v);
  });
  const V = String.raw`([^\s"'\x60\uE000]+)`;
  lit(new RegExp(String.raw`(?<![\p{L}\p{N}_-])(?:docker|podman|helm|oras|skopeo|buildah|nerdctl)\b[^\n\uE000]*?\blogin\b[^\n\uE000]*?[ \t](?:-p|--password)(?:[ \t]+|=)${V}`, 'gud'), 1);
  lit(new RegExp(String.raw`(?<![\p{L}\p{N}_-])(?:docker|podman|helm|oras|skopeo|buildah|nerdctl)\b[^\n\uE000]*?\blogin\b[^\n\uE000]*?[ \t](?:-u|--username)(?:[ \t]+|=)${V}`, 'gud'), 1, () => true, 'ID');
  lit(new RegExp(String.raw`(?<![\p{L}\p{N}_-])sshpass(?:[ \t]+-[a-oq-zA-Z]\S*)*[ \t]+-p[ \t]*${V}`, 'gud'), 1);
  each(st, /(?<![\p{L}\p{N}_-])htpasswd(?:[ \t]+-[a-zA-Z]+)*[ \t]+-[a-zA-Z]*b[a-zA-Z]*(?:[ \t]+-[a-zA-Z]+)*[ \t]+(\S+)[ \t]+([^\s\uE000]+)[ \t]+([^\s\uE000]+)/gud, (x) => {
    add(st, x.indices[2][0], x.indices[2][1], 'ID', x[2].toLowerCase());
    add(st, x.indices[3][0], x.indices[3][1], 'SECRET', x[3]);
  });
  each(st, /(?<![\p{L}\p{N}_-])net[ \t]+user[ \t]+([^\s\/\uE000]+)[ \t]+([^\s\/*\uE000][^\s\uE000]*)/giud, (x) => {
    add(st, x.indices[1][0], x.indices[1][1], 'ID', x[1].toLowerCase());
    add(st, x.indices[2][0], x.indices[2][1], 'SECRET', x[2]);
  });
  each(st, /(?<![\p{L}\p{N}_-])(?:-U|--user(?:name)?=?)[ \t]*["']?([^\s%"'\uE000]+)%([^\s"'\uE000]+)/gud, (x) => {
    add(st, x.indices[1][0], x.indices[1][1], 'ID', x[1].toLowerCase());
    add(st, x.indices[2][0], x.indices[2][1], 'SECRET', x[2]);
  });
  lit(new RegExp(String.raw`(?<![\p{L}\p{N}_-])redis-cli\b[^\n\uE000]*?[ \t]-a[ \t]+${V}`, 'gud'), 1);
  lit(new RegExp(String.raw`(?<![\p{L}\p{N}_-])-pass(?:in|out)?[ \t]+pass:${V}`, 'gud'), 1);
  lit(new RegExp(String.raw`(?<![\p{L}\p{N}_-])(?:7z|7za|rar|unrar)\b[^\n\uE000]*?[ \t]-p([^\s"'\x60\uE000-][^\s"'\x60\uE000]*)`, 'gud'), 1);
  lit(new RegExp(String.raw`(?<![\p{L}\p{N}_-])(?:zip|unzip)\b[^\n\uE000]*?[ \t]-P[ \t]+${V}`, 'gud'), 1);
  lit(new RegExp(String.raw`(?<![\p{L}\p{N}_-])--(?:password|passwd|pass)[ \t]+${V}`, 'gud'), 1, (v) => !v.startsWith('-') && !NOT_A_SECRET.test(v));
}
// A text that talks about passwords («Ordena mis contraseñas: gmail zuri.etxe Girasol88, banco Hunter2!»): every word in
// it that looks like one (mixed case and a digit, or a digit and a sign), and every lower-case login with a dot or an
// underscore that is not a file or a domain.
function passwordTalk(st) {
  if (!/(?<![\p{L}])(?:contraseñas?|contrasenas?|passwords?|claves?|pwd|passwd)(?![\p{L}])/iu.test(st.t)) return;
  const where = whereOf(st);
  each(st, /(?<![^\s(«"'¿¡:,;])(?=[^\s]*\p{L})(?=[^\s]*(?:\p{N}|[!#$%&*+=?^_~]))[^\s.\/@\\:,;"'()«»\uE000]{6,64}(?=[\s.,;:!?)»"']|$)/gu, (x) => {
    const v = x[0].replace(/[.,;:?]+$/, '');
    const mixed = /\p{Lu}/u.test(v) && /\p{Ll}/u.test(v) && /\p{N}/u.test(v), signed = /[!#$%&*+=?^_~]/.test(v) && /\p{N}/u.test(v);
    if (where(x.index) === 'code' || !(mixed || signed) || W.KEEP.has(fold(v))) return;
    add(st, x.index, x.index + v.length, 'SECRET', v);
  });
  each(st, new RegExp(`(?<![^\\s(«"'¿¡:,;|])[a-z][a-z0-9]*(?:[._][a-z0-9]+){1,2}(?![ \\t]*[:=])(?=[\\s,;:!?)»"'|]|\\.(?![a-z0-9])|$)`, 'g'), (x) => {
    if (where(x.index) === 'code' || new RegExp(`[._](?:${W.TLDS}|${W.EXTS})$`, 'i').test(x[0]) || /pass|pwd|secret|token|key|clave/.test(x[0])
      || /^(?:node_modules|site_packages|read_only|user_id|user_name|first_name|last_name|snake_case)$/.test(x[0])) return;
    add(st, x.index, x.index + x[0].length, 'ID', x[0]);
  });
}
function secrets(st) {
  const lit = (re, g = 0, ok = () => true) => each(st, re, (x) => {
    const s = g ? x.indices[g][0] : x.index; let v = g ? x[g] : x[0];
    if (g === 2) v = v.replace(/[.,;:)?»"']+$/, '');
    if (ok(v)) add(st, s, s + v.length, 'SECRET', v);
  });
  lit(/-----BEGIN ([A-Z0-9 ]+)-----[\s\S]*?(?:-----END \1-----|$)/g);
  lit(/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/g);
  lit(/(?<![A-Za-z0-9_-])(?:sk-[A-Za-z0-9_-]{16,}|(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{10,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|hf_[A-Za-z0-9]{30,}|npm_[A-Za-z0-9]{30,}|key-[a-z0-9]{32})(?![A-Za-z0-9_-])/g);
  lit(/\b(?:Bearer|Basic|Token)\s+([A-Za-z0-9._~+\/=-]{8,})/gd, 1);
  // A command line: mysql's password glued to -p («mysql -u root -pHunter2»; -P is its port), and what follows the colon
  // of curl's -u / --user name:password. A number there is a user and group id («docker run -u 1000:1000»).
  lit(/(?<![\p{L}\p{N}_-])(?:mysql|mysqldump|mysqladmin|mariadb|mariadb-dump|mariadb-admin)[ \t][^\n\uE000]*?(?<=[ \t])-p([^\s"'`\uE000]+)/gud, 1);
  lit(/(?<![\p{L}\p{N}_-])(?:-u|--user)(?:[ \t]+|=)["']?[^\s:"'`\uE000]+:([^\s"'`@\uE000]+)/gud, 1, (v) => !/^\d+$/.test(v));
  inWords(st);
  // A card's security code, also as a key in code or data («"cvv": "123"», «cvc=4821»).
  lit(/(?<![\p{L}\p{N}_])(?:cvv2?|cvc2?|csc|cid|security[ _-]?code|c[oó]digo[ _]de[ _]seguridad)["']?[ \t]*[:=]?[ \t]*["']?(\d{3,4})(?![\p{N}])/giud, 1);
  // key=value and key: value, the key a secret's name with a prefix («db_password», «WIFI_PSK», «x-api-key») or alone
  // («password: girasol», «clave: …», «"token": "…"»). A few words only look like one (author, secretaria,
  // passenger), and a few values say what goes there, not what it is (a type, a variable, a mask).
  // The prefix is bounded (64): unbounded, a long run of dots and letters was tried from every dot, which is quadratic.
  each(st, /(?<![\p{L}\p{N}_])((?:[A-Za-z_][A-Za-z0-9_.-]{0,64}?)?(?:psk|passphrase|passcode|pass(?:word|wd)?|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|auth|credential|contraseña|clave)[A-Za-z0-9_.-]{0,64})["']?[ \t]*[:=][ \t]*["']?([^\s"'`,;)}\]\uE000]{4,})/giud, (x, m) => {
    if (NOT_A_KEY.test(x[1]) || NOT_A_SECRET.test(x[2])) return;
    if (fold(x[1]) === 'clave' && /(?:^|[^\p{L}])(?:la|una|palabras?)\s+$/iu.test(m.slice(Math.max(0, x.index - 10), x.index))) return;
    add(st, x.indices[2][0], x.indices[2][1], 'SECRET', x[2]);
  });
  asPassword(st);
  commandLines(st);
  tableColumns(st, SECRET_HEAD, 'SECRET');
  passwordTalk(st);
  lit(/(?<![\p{L}\p{N}])(?=[0-9a-fA-F]*[a-fA-F])(?=[0-9a-fA-F]*\d)[0-9a-fA-F]{32,}(?![\p{L}\p{N}])/gu);
  lit(/(?<![\p{L}\p{N}+_-])[A-Za-z0-9+_-]{24,}={0,2}(?![\p{L}\p{N}+=_-])/gu, 0, (v) => { const c = classes(v); return c.up >= 2 && c.lo >= 2 && c.di >= 2; });
}
// The part of an address before the @: letters and digits of any script and the signs an address may hold (RFC 5322's
// atext, without / { | } that code is full of), from a letter, a digit or _, never ending in a dot or a quote, and never
// starting inside a word. A sign before it stays out («**zuri@…**», «-zuri@…», «'zuri@…'»); a sign inside it is part of
// it («andrea=villanueva@…» is whole: the leftmost start wins).
const LOCAL_BEFORE = String.raw`(?<![\p{L}\p{N}_])`;
const LOCAL = String.raw`[\p{L}\p{N}_](?:[\p{L}\p{N}!#$%&'*+=?^_~.-]{0,62}[\p{L}\p{N}!#$%&*+=?^_~-])?`;
function emails(st) {
  const key = (s) => s.replace(/\s+/g, '').replace(/,/g, '.').toLowerCase();
  each(st, /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]+\s*[\[(\{]\s*(?:at|arroba|@)\s*[\])\}]\s*[\p{L}\p{N}-]+(?:\s*(?:[\[(\{]\s*(?:dot|punto)\s*[\])\}]|\.)\s*[\p{L}\p{N}-]+)+/giu, (x) => {
    const k = x[0].replace(/\s*[\[(\{]\s*(?:at|arroba|@)\s*[\])\}]\s*/i, '@').replace(/\s*[\[(\{]\s*(?:dot|punto)\s*[\])\}]\s*/gi, '.').toLowerCase();
    add(st, x.index, x.index + x[0].length, 'EMAIL', k);
  });
  // Dictated or half dictated: «rodrigo punto olazabal arroba gmail punto com», «zuri guion bajo etxe arroba …»,
  // «zuri.etxe arroba gmail.com», «siobhan.oconnell at gmail.com», «zuri.etxe at gmail». After «at» only a first part
  // with a dot, an underscore or a digit, or a mail service («look at github.com» is not an address).
  {
    const JOIN = String.raw`(?:punto|dot|gui[oó]n(?:[ \t]+bajo)?|underscore|barra[ \t]+baja|hyphen|dash)`;
    const PART = String.raw`[\p{L}\p{N}](?:[\p{L}\p{N}._-]{0,40}[\p{L}\p{N}])?`;
    const SPOKEN = String.raw`[\p{L}\p{N}-]{1,40}(?:[ \t]+(?:punto|dot)[ \t]+[\p{L}\p{N}-]{1,40}){0,3}[ \t]+(?:punto|dot)[ \t]+(?:${W.TLDS})`;
    const WRITTEN = String.raw`[\p{L}\p{N}-]{1,40}(?:\.[\p{L}\p{N}-]{1,40}){0,3}\.(?:${W.TLDS})`;
    const SERVICE = `(?:${Object.keys(W.MAIL_PROVIDERS).join('|')})`;
    const re = new RegExp(String.raw`(?<![\p{L}\p{N}._%+-])(${PART}(?:[ \t]+${JOIN}[ \t]+${PART}){0,3})[ \t]+(arroba|at)[ \t]+(${SPOKEN}|${WRITTEN}|${SERVICE})(?![\p{L}\p{N}@-]|\.[\p{L}\p{N}])`, 'giu');
    each(st, re, (x) => {
      const local = x[1].replace(/[ \t]+(?:punto|dot)[ \t]+/gi, '.').replace(/[ \t]+(?:gui[oó]n[ \t]+bajo|underscore|barra[ \t]+baja)[ \t]+/gi, '_').replace(/[ \t]+(?:gui[oó]n|hyphen|dash)[ \t]+/gi, '-').toLowerCase();
      let domain = x[3].replace(/[ \t]+(?:punto|dot)[ \t]+/gi, '.').toLowerCase();
      if (W.MAIL_PROVIDERS[domain]) domain = W.MAIL_PROVIDERS[domain];
      const service = Object.values(W.MAIL_PROVIDERS).includes(domain);
      if (/^at$/i.test(x[2]) && !/[._\d]/.test(local) && !/[ \t]/.test(x[1]) && !service) return;
      add(st, x.index, x.index + x[0].length, 'EMAIL', `${local}@${domain}`);
    });
  }
  each(st, new RegExp(`(?<![\\p{L}\\p{N}._%+-])[\\p{L}\\p{N}._%+-]+\\s+(?:at|arroba)\\s+[\\p{L}\\p{N}-]+(?:\\s+(?:dot|punto)\\s+[\\p{L}\\p{N}-]+)*\\s+(?:dot|punto)\\s+(?:${W.TLDS})(?![\\p{L}\\p{N}])`, 'giu'), (x) => {
    add(st, x.index, x.index + x[0].length, 'EMAIL', x[0].replace(/\s+(?:at|arroba)\s+/i, '@').replace(/\s+(?:dot|punto)\s+/gi, '.').toLowerCase());
  });
  each(st, new RegExp(`${LOCAL_BEFORE}${LOCAL}@[\\p{L}\\p{N}-]+(?:\\.[\\p{L}\\p{N}-]+)*\\.\\p{L}{2,}(?![\\p{L}\\p{N}-])`, 'gu'), (x) => add(st, x.index, x.index + x[0].length, 'EMAIL', key(x[0])));
  // Written loosely, with a known ending: spaces or one line break around the @, spaces around the last dot or a comma
  // for it («zuri.etxe @ gmail.com», «zuri.etxe@\ngmail.com», «zuri.etxe@gmail. com», «zuri.etxe@gmail,com»); or a mail
  // service with no ending at all («zuri.etxe@gmail (el de siempre)»), keyed as the full address.
  const AT = String.raw`[ \t]*(?:\n[ \t]*)?@[ \t]*(?:\n[ \t]*)?`;
  each(st, new RegExp(`${LOCAL_BEFORE}${LOCAL}${AT}(?:[\\p{L}\\p{N}-]+\\.)*[\\p{L}\\p{N}-]+[ \\t]*[.,][ \\t]*(?:${W.TLDS})(?![\\p{L}\\p{N}-])`, 'giu'), (x) => add(st, x.index, x.index + x[0].length, 'EMAIL', key(x[0])));
  each(st, new RegExp(`${LOCAL_BEFORE}${LOCAL}${AT}(${Object.keys(W.MAIL_PROVIDERS).join('|')})(?![\\p{L}\\p{N}@-]|[.,]\\p{L})`, 'giu'), (x) => {
    add(st, x.index, x.index + x[0].length, 'EMAIL', key(x[0].replace(/@[\s\S]*$/, '@' + W.MAIL_PROVIDERS[x[1].toLowerCase()])));
  });
  // Any other word glued to an @, with what follows it, in prose and in code: a login («ssh zuri.etxe@10.0.0.5»,
  // «root@casa-zuri», «zuri@»). The leftover scan catches every one of them, a package's version too («react@18.3.1»),
  // so they are all replaced here, where at least they keep their numbering.
  each(st, new RegExp(`${LOCAL_BEFORE}${LOCAL}@(?:[\\^~]?[\\p{L}\\p{N}](?:[\\p{L}\\p{N}.-]*[\\p{L}\\p{N}])?)?`, 'giu'), (x) => add(st, x.index, x.index + x[0].length, 'ID', x[0].toLowerCase()));
}
function ips(st) {
  each(st, /(?<![\p{L}\p{N}.-])localhost(?::\d{1,5})?(?![\p{L}\p{N}])/giu, (x) => add(st, x.index, x.index + x[0].length, 'KEEP', ''));
  each(st, /(?<![\p{L}\p{N}:-])[0-9A-Fa-f]{2}(?:[:-][0-9A-Fa-f]{2}){5}(?![\p{L}\p{N}:-])/gu, (x) => add(st, x.index, x.index + x[0].length, 'ID', x[0].toUpperCase().replace(/-/g, ':')));
  each(st, /(?<![\p{L}\p{N}.])[0-9A-Fa-f]{4}\.[0-9A-Fa-f]{4}\.[0-9A-Fa-f]{4}(?![\p{L}\p{N}]|\.[\p{L}\p{N}])/gu, (x) => {
    if (/[A-Fa-f]/.test(x[0])) add(st, x.index, x.index + x[0].length, 'ID', x[0].toUpperCase());
  });
  each(st, /(?<![\p{L}\p{N}.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?::\d{1,5})?(?![\p{L}\p{N}]|\.\d)/gu, (x) => {
    const ip = x[0].replace(/:\d+$/, '');
    add(st, x.index, x.index + x[0].length, /^(127\.|0\.0\.0\.0$)/.test(ip) ? 'KEEP' : 'IP', ip);
  });
  each(st, /(?<![\p{L}\p{N}:.])[0-9A-Fa-f]{0,4}(?::[0-9A-Fa-f]{0,4}){2,7}(?![\p{L}\p{N}:])/gu, (x) => {
    const v = x[0], colons = (v.match(/:/g) || []).length, dbl = (v.match(/::/g) || []).length;
    if (!(dbl === 1 || (dbl === 0 && colons === 7)) || /:::/.test(v)) return;
    add(st, x.index, x.index + v.length, v === '::1' ? 'KEEP' : 'IP', v.toLowerCase());
  });
}
function ibans(st) {
  each(st, /(?<![\p{L}\p{N}])[A-Za-z]{2}\d{2}(?:(?:[ \u00A0]{1,3}|-)?[A-Za-z0-9]{4}){2,7}(?:(?:[ \u00A0]{1,3}|-)?[A-Za-z0-9]{1,3})?(?![\p{L}\p{N}])/gu, (x) => {
    const cc = x[0].slice(0, 2).toUpperCase(), want = W.IBAN_LEN[cc]; if (!want) return;
    let n = 0, cut = -1;
    for (let i = 0; i < x[0].length; i++) if (/[A-Za-z0-9]/.test(x[0][i]) && ++n === want) { cut = i + 1; break; }
    if (cut < 0 || /[A-Za-z0-9]/.test(x[0][cut] || '')) return;
    const v = x[0].slice(0, cut); add(st, x.index, x.index + v.length, 'IBAN', v.replace(/[^A-Za-z0-9]/g, '').toUpperCase());
  });
  each(st, /(?<![\p{N}])\d{4}[ -]?\d{4}[ -]?\d{2}[ -]?\d{10}(?![\p{N}])/gu, (x) => add(st, x.index, x.index + x[0].length, 'IBAN', x[0].replace(/\D/g, '')));
}
const luhn = (d) => { let t = 0; for (let i = 0; i < d.length; i++) { let n = +d[d.length - 1 - i]; if (i % 2) { n *= 2; if (n > 9) n -= 9; } t += n; } return t % 10 === 0; };
function cards(st) {
  each(st, /(?<![\p{L}\p{N}])(?:\d{4}(?:(?:[ \u00A0]{1,3}|-)\d{4}){3}(?:(?:[ \u00A0]{1,3}|-)\d{1,3})?|\d{4}(?:[ \u00A0]{1,3}|-)\d{6}(?:[ \u00A0]{1,3}|-)\d{4,5}|[2-6]\d{12,18})(?![\p{L}\p{N}])/gu, (x) => {
    const d = x[0].replace(/\D/g, '');
    if (d.length >= 13 && d.length <= 19 && /^[2-6]/.test(d) && luhn(d)) add(st, x.index, x.index + x[0].length, 'CARD', d);
    else if (/\D/.test(x[0])) add(st, x.index, x.index + x[0].length, 'NUMBER', d);
  });
}
function ids(st) {
  const id = (re, norm = (v) => v.replace(/[\s.-]/g, '').toUpperCase()) => each(st, re, (x) => add(st, x.index, x.index + x[0].length, 'ID', norm(x[0])));
  id(/(?<![\p{L}\p{N}-])[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(?![\p{L}\p{N}-])/gu, (v) => v.toLowerCase());
  id(/(?<![\p{L}\p{N}])[XYZxyz][ -]?\d{7}[ -]?[A-Za-z](?![\p{L}\p{N}])/gu);
  id(/(?<![\p{L}\p{N}.])(?:\d{8}|\d{1,2}\.\d{3}\.\d{3})[ -]?[A-HJ-NP-TV-Za-hj-np-tv-z](?![\p{L}\p{N}])/gu);
  id(/(?<![\p{L}\p{N}])[ABCDEFGHJNPQRSUVW][ -]?\d{7}[ -]?[0-9A-J](?![\p{L}\p{N}])/gu);
  id(/(?<![\p{N}-])\d{3}-\d{2}-\d{4}(?![\p{N}-])/gu);
  each(st, /(?<![\p{L}])(?:pasaporte|passport|n[úu]mero de (?:la )?seguridad social|social security(?: number)?|nss|ssn|dni|nie|nif|cif|carn[eé]t de conducir|driver'?s licen[cs]e)(?:\s+(?:n(?:[úu]mero|º|o\.?|°)|number|no\.?|#|es|is|:))*\s*:?\s*([A-Za-z0-9][A-Za-z0-9./-]{4,18}[A-Za-z0-9])/giud, (x) => {
    const v = x[1]; if ((v.match(/\d/g) || []).length < 4 || /[a-z]/.test(v)) return;
    add(st, x.indices[1][0], x.indices[1][1], 'ID', v.replace(/[\s.-]/g, '').toUpperCase());
  });
  // A car's plate: the Spanish one glued or with a hyphen anywhere («del vehículo 1234-BCD», «el 1234BCD»: three
  // consonants in capitals), a UK one («AB12 CDE»), and with a space or an older shape after a word for a vehicle.
  id(/(?<![\p{L}\p{N}])\d{4}-?[BCDFGHJKLMNPRSTVWXYZ]{3}(?![\p{L}\p{N}])/gu);
  id(/(?<![\p{L}\p{N}])[A-HJ-PR-Y][A-HJ-PR-Y]\d{2}[ ]?[A-HJ-PR-Z]{3}(?![\p{L}\p{N}])/gu);
  each(st, /(?<![\p{L}])(?:matr[íi]cula|placa|license plate|number plate|registration|veh[íi]culo|coche|moto|furgoneta|car)(?:\s+(?:es|is|:))?\s*:?\s*(\d{4}[ -]?[BCDFGHJKLMNPRSTVWXYZ]{3}|[A-Z]{1,2}[ -]?\d{4}[ -]?[A-Z]{1,2})(?![\p{L}\p{N}])/giud, (x) => {
    add(st, x.indices[1][0], x.indices[1][1], 'ID', x[1].replace(/[\s-]/g, '').toUpperCase());
  });
  // A login after the word that names it: «username: jdoe42», «usuario: zuri_etxe», «login: zarri», «mi usuario de la uni
  // es zarrizabalaga», «mi insta es zuri_etxe», «insta: zuri.arri». Any word but an everyday one, as long as no sentence
  // goes on after it («Usuario: Necesito ayuda» is a transcript); «user» and «ig» alone, and «es»/«is» with no «mi»/«my»
  // before (the user is asked…), only for a word that looks like a login: a dot, an underscore or a digit in it.
  each(st, /(?<![\p{L}])((?:(?:mi|tu|su|my|your)\s+)?)(usuario|user(?:name)?|login|nick(?:name)?|alias|handle|insta(?:gram)?|ig|twitter|tiktok|telegram|discord|gmail|skype|snapchat|github|reddit)((?:\s+(?:de|del|en|on|in)(?:\s+[^\s\uE000:]+){1,2}?)?)(\s*:|\s+(?:es|is)(?![\p{L}]):?)[ \t]*([^\s\uE000,;]{3,})/giud, (x, m) => {
    const v = x[5].replace(/[.,;:)?!»"']+$/, '');
    if (v.length < 3 || W.STOP.has(fold(v))) return;
    const s = x.indices[5][0], e = s + v.length;
    if (!/[._\d]/.test(v)) {
      const w = fold(x[2]);
      if (w === 'user' || w === 'ig' || (!x[4].includes(':') && !x[1])) return;
      const next = /^[ \t]*([\p{L}\p{N}'’]*)/u.exec(m.slice(e))[1];
      if (next && !W.STOP.has(fold(next))) return;
    }
    add(st, s, e, 'ID', v.toLowerCase());
  });
  // The logins of a table's login column («| Usuario | Contraseña |»), once the document numbers above have their keys.
  tableColumns(st, LOGIN_HEAD, 'ID');
  // A login as a key's value in a connection string or a config: «User ID=rodrigo;», «uid=zuri», «username=…».
  each(st, /(?<![\p{L}\p{N}_])(?:user[ _]?id|userid|uid|user(?:name)?|usuario|login)[ \t]*=[ \t]*["']?([^\s"';,&)\uE000]{2,64})/giud, (x) => {
    if (!NOT_A_SECRET.test(x[1]) && !/^\d+$/.test(x[1])) add(st, x.indices[1][0], x.indices[1][1], 'ID', x[1].toLowerCase());
  });
  // A personal site named as one, whatever its ending: «mi web es zurietxe.studio», «mi despacho: olazabalabogados.legal».
  each(st, /(?<![\p{L}])(?:mi|tu|su|nuestra|nuestro|my|our|your)\s+(?:web|p[áa]gina(?:\s+web)?|blog|despacho|dominio|sitio(?:\s+web)?|portfolio|portafolio|tienda(?:\s+online)?|website|site|domain|homepage)(?:\s+(?:es|is))?\s*:?\s*((?:[\p{L}\p{N}-]+\.)+\p{L}{2,24}(?:\/[^\s<>"'\x60\uE000]*)?)(?![\p{L}\p{N}.-])/giud, (x) => {
    const u = trimEnd(x[1]);
    add(st, x.indices[1][0], x.indices[1][0] + u.length, 'URL', u.toLowerCase());
  });
  // A macOS bash prompt: the computer's name (the owner's in it) and the user («MacBook-Air-de-Rodrigo:~ rodrigo$»).
  each(st, /(?<![\p{L}\p{N}_.\/-])([\p{L}\p{N}][\p{L}\p{N}._-]{1,63}):(?:~|\/|[\p{L}\p{N}._~\/-]+)[ \t]+([\p{L}\p{N}._-]{1,32})\$(?=[ \t]|$)/gmud, (x) => {
    add(st, x.indices[1][0], x.indices[1][1], 'ID', x[1].toLowerCase());
    add(st, x.indices[2][0], x.indices[2][1], 'ID', x[2].toLowerCase());
  });
  // A login named with no colon: «el usuario zuri_etxe no puede entrar», «el usuario `rodrigo.olazabal`», «usuario zuri
  // contraseña …» (a password's word after it), and «búscame en insta como zurietxe».
  each(st, /(?<![\p{L}])(?:usuari[oa]|user(?:name)?|login|cuenta|account)[ \t]+[`'"«]?([\p{L}\p{N}](?:[\p{L}\p{N}._-]{0,40}[\p{L}\p{N}])?)[`'"»]?/giud, (x, m) => {
    const v = x[1], after = m.slice(x.indices[1][1], x.indices[1][1] + 40);
    if (v.length < 3 || W.STOP.has(fold(v)) || W.COMMON.has(fold(v))) return;
    if (/[._\d]/.test(v) || /^[`'"»]?[ \t]+(?:(?:y|and)[ \t]+(?:(?:la|su|the)[ \t]+)?)?(?:contraseña|contrasena|clave|password|pass|pwd|pin)(?![\p{L}])/iu.test(after)) add(st, x.indices[1][0], x.indices[1][1], 'ID', v.toLowerCase());
  });
  each(st, /(?<![\p{L}])(?:insta(?:gram)?|ig|twitter|tiktok|telegram|discord|twitch|youtube|snapchat|threads|bluesky|mastodon|linkedin|github|reddit|x)[ \t]+(?:como|as)[ \t]+@?([\p{L}\p{N}_](?:[\p{L}\p{N}._]{1,40}[\p{L}\p{N}_])?)/giud, (x) => {
    if (!W.STOP.has(fold(x[1]))) add(st, x.indices[1][0], x.indices[1][1], 'ID', x[1].toLowerCase());
  });
  const where = whereOf(st);
  // A handle (@zuri_etxe) in prose, and in what code says to a person (strings, comments, HTML text, data fences).
  each(st, /(?<![\p{L}\p{N}._%+@\/-])@[\p{L}\p{N}_](?:[\p{L}\p{N}_.]*[\p{L}\p{N}_])?/gu, (x) => {
    if (where(x.index) === 'code' || W.AT_WORDS.has(fold(x[0].slice(1))) || (st.t[x.index + x[0].length] === '/' && W.NPM_SCOPES.has(fold(x[0].slice(1))))) return;
    add(st, x.index, x.index + x[0].length, 'ID', x[0].toLowerCase());
  });
  // In prose and in what code says to a person, «marta.gomez», «luis_perez»: a login or an address's first part, when
  // one of its parts is a listed first name or surname that is not also an everyday word («mark_as_read» stays).
  each(st, /(?<![\p{L}\p{N}_.@\/\\-])\p{L}[\p{L}\p{N}]*(?:[._][\p{L}\p{N}]+)+(?![\p{L}\p{N}_@\/\\-]|\.[\p{L}\p{N}])/gu, (x) => {
    if (where(x.index) === 'code' || new RegExp(`\\.(?:${W.EXTS})$`, 'i').test(x[0])) return;
    const parts = x[0].split(/[._]/).map(fold);
    if (parts.some((p) => (W.FIRST_NAMES.has(p) || W.SURNAMES.has(p)) && !W.AMBIGUOUS.has(p) && !W.STOP.has(p))) add(st, x.index, x.index + x[0].length, 'ID', x[0].toLowerCase());
  });
  each(st, /(?<![\p{L}\p{N}_\-.\/\\@])[\p{L}\p{N}]{8,}(?![\p{L}\p{N}_\-.\/\\@])/gu, (x) => {
    if (/\p{L}/u.test(x[0]) && (x[0].match(/\p{N}/gu) || []).length >= 3) add(st, x.index, x.index + x[0].length, 'ID', x[0].toUpperCase());
  });
}
function amounts(st) {
  const NUM = String.raw`(?:\d{1,3}(?:[.,\u00A0\u202F ]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d+)?)`;
  const MULT = String.raw`(?:[ \u00A0]?(?:k|K|M|mil|millones|millón|millon|million|millions|bn|billion|billones))`;
  const SYM = '[€$£¥₹₽₩₺₿]', CODE = '(?:EUR|USD|GBP|JPY|CHF|MXN|ARS|COP|CLP|PEN|BRL|CAD|AUD|BTC|ETH|USDT)';
  const WORD = '(?:euros?|eur|dólares|dolares|dólar|dolar|dollars?|bucks|libras?|pounds?|pesos?|céntimos|centimos|cents?|pavos|yenes|yen|francos?|bitcoins?|reales)';
  const amt = (re) => each(st, re, (x) => add(st, x.index, x.index + x[0].length, 'AMOUNT', x[0].replace(/\s+/g, ' ').toLowerCase()));
  amt(new RegExp(`${B}(?:US|CA|AU)?${SYM}\\s?${NUM}${MULT}?(?![\\p{N}])`, 'gu'));
  amt(new RegExp(`${B}${CODE}\\s?${NUM}${MULT}?(?![\\p{N}])`, 'gu'));
  amt(new RegExp(`(?<![\\p{L}\\p{N}.,])[-+−]?${NUM}${MULT}?(?:\\s+de)?\\s?(?:${SYM}|${CODE}(?![\\p{L}])|${WORD}(?![\\p{L}]))`, 'giu'));
}
const ESM = 'enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre';
const ENM = 'January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec';
function dates(st) {
  const iso = (y, m, d) => (m >= 1 && m <= 12 && d >= 1 && d <= 31 ? `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}` : null);
  const yr = (y) => (y.length === 2 ? (+y < 50 ? 2000 + +y : 1900 + +y) : +y);
  const dt = (re, keyOf) => each(st, re, (x) => { const k = keyOf(x); if (k !== null) add(st, x.index, x.index + x[0].length, 'DATE', k || x[0].toLowerCase()); });
  const mon = (s) => W.MONTHS[fold(s).replace(/\.$/, '')];
  dt(/(?<![\p{N}])(\d{4})-(\d{2})-(\d{2})(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?(?![\p{N}])/gu, (x) => iso(+x[1], +x[2], +x[3]));
  dt(/(?<![\p{N}\/.\-])(\d{1,2})([\/.\-])(\d{1,2})\2(\d{4}|\d{2})(?![\p{N}]|[\/.\-]\d)/gu, (x) => { let d = +x[1], m = +x[3]; if (m > 12 && d <= 12) [d, m] = [m, d]; return iso(yr(x[4]), m, d); });
  dt(/(?<![\p{N}\/.\-])(\d{4})([\/.])(\d{1,2})\2(\d{1,2})(?![\p{N}]|[\/.]\d)/gu, (x) => iso(+x[1], +x[3], +x[4]));
  dt(new RegExp(`${B}(\\d{1,2})(?:º|°)?\\s+de\\s+(${ESM})(?:\\s+(?:de|del)\\s+(\\d{4}))?(?![\\p{L}])`, 'giu'), (x) => (x[3] ? iso(+x[3], mon(x[2]), +x[1]) : ''));
  dt(new RegExp(`${B}(\\d{1,2})\\s+(${ESM})(?:\\s+(\\d{4}))?(?![\\p{L}])`, 'giu'), (x) => (x[3] ? iso(+x[3], mon(x[2]), +x[1]) : ''));
  dt(new RegExp(`(?<![\\p{L}])(${ESM})\\s+(?:de|del)\\s+(\\d{4})(?![\\p{N}])`, 'giu'), () => '');
  // A day said in words, with its month and a year in digits or words («nací el quince de marzo de mil novecientos
  // ochenta y cinco», «el dos de mayo de 2019»).
  dt(new RegExp(`(?<![\\p{L}])(primero|${NUMBER_WORD})(?:\\s+y\\s+(uno|una))?\\s+de\\s+(${ESM})(?:\\s+(?:de|del)\\s+((?:mil|dos\\s+mil)(?:\\s+(?:${NUMBER_WORD})(?:\\s+y\\s+(?:${NUMBER_WORD}))?){0,2}|\\d{4}))?(?![\\p{L}])`, 'giu'), (x) => {
    const d = fold(x[1]) === 'primero' ? 1 : numberGroups([fold(x[1]), ...(x[2] ? ['y', fold(x[2])] : [])]);
    const day = Array.isArray(d) ? (d.length === 1 ? +d[0] : null) : d;
    if (!day || day > 31) return null;
    if (!x[4]) return '';
    let year = +x[4];
    if (!/^\d{4}$/.test(x[4])) {
      const ws = fold(x[4]).split(/\s+/), thousands = ws[0] === 'dos' ? 2000 : 1000, rest = numberGroups(ws.slice(ws[0] === 'dos' ? 2 : 1));
      year = thousands + (rest ? rest.reduce((a, g) => a + +g, 0) : 0);
    }
    return iso(year, mon(x[3]), day);
  });
  dt(new RegExp(`(?<![\\p{L}])(${ENM})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?(?![\\p{L}\\p{N}])`, 'gu'), (x) => (x[3] ? iso(+x[3], mon(x[1]), +x[2]) : ''));
  dt(new RegExp(`${B}(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${ENM})\\.?(?:,?\\s+(\\d{4}))?(?![\\p{L}])`, 'gu'), (x) => (x[3] ? iso(+x[3], mon(x[2]), +x[1]) : ''));
  dt(new RegExp(`(?<![\\p{L}])(${ENM})\\s+(\\d{4})(?![\\p{N}])`, 'gu'), () => '');
  dt(/(?<![\p{L}\p{N}])(\d{1,2})-(ene|feb|mar|abr|may|jun|jul|ago|sep|sept|oct|nov|dic|jan|apr|aug|dec)-(\d{2,4})(?![\p{L}\p{N}])/giu, (x) => iso(yr(x[3]), mon(x[2]), +x[1]));
  dt(/(?<![\p{N}\/])(0[1-9]|1[0-2])\/(\d{2}|\d{4})(?![\p{N}\/])/gu, () => '');
  dt(/(?<=(?:^|[^\p{L}])(?:el|del|al|hasta|desde|día|dia|on|by|until|from|before|after|since)\s)(\d{1,2})\/(\d{1,2})(?![\p{N}\/])/giu, (x) => (+x[1] >= 1 && +x[1] <= 31 && +x[2] >= 1 && +x[2] <= 12 ? '' : null));
}
function phones(st) {
  const ph = (re, min, max) => each(st, re, (x) => {
    let d = x[0].replace(/\D/g, ''); if (x[0].startsWith('00')) d = d.slice(2);
    if (d.length < min || d.length > max) return;
    if (/^34[6-9]\d{8}$/.test(d)) d = d.slice(2);
    add(st, x.index, x.index + x[0].length, 'PHONE', d);
  });
  ph(/(?<!(?![\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}])[\p{L}\p{N}+])(?:\+|00)\d{1,3}(?:[ \u00A0.-]?\(?\d{1,4}\)?){2,6}(?![\p{N}])/gu, 9, 15);
  ph(/(?<!(?![\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}])[\p{L}\p{N}+])\(\+?\d{1,3}\)[ \u00A0.-]?\d{2,4}(?:[ \u00A0.-]?\d{2,4}){1,4}(?![\p{N}])/gu, 9, 15);
  ph(/(?<!(?![\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}])[\p{L}\p{N}+])[6789]\d(?:[ \u00A0.-]?\d){7}(?![\p{N}])/gu, 9, 9);
  ph(/(?<!(?![\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}])[\p{L}\p{N}])\(?\d{3}\)?[ .-]\d{3}[ .-]\d{4}(?![\p{N}])/gu, 10, 10);
  ph(/(?<!(?![\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}])[\p{L}\p{N}])0\d{2,4}[ -]?\d{3,4}[ -]?\d{3,4}(?![\p{N}])/gu, 10, 11);
  // One digit at a time («6 1 2 3 4 5 6 7 8», «6, 1, 2…», «+34 6 1 2…»), as a voice note is often written down: in prose,
  // 7 to 15 digits that are not a count («1, 2, 3, 4, 5, 6, 7»). «Elige 1, 2 o 3» is too short to be one.
  const where = whereOf(st);
  each(st, /(?<![\p{L}\p{N}+])(?:\+\d{1,3}[ \u00A0.-]?)?\d(?:(?:,?[ \u00A0]|[ \u00A0]?[.-][ \u00A0]?)\d){6,14}(?![\p{N}]|[.,]\d)/gu, (x) => {
    if (where(x.index) !== 'prose') return;
    const ds = x[0].replace(/^\+\d{1,3}[ \u00A0.-]?/, '').replace(/\D/g, '');
    if (counting(ds)) return;
    let d = x[0].replace(/\D/g, '');
    if (/^34[6-9]\d{8}$/.test(d)) d = d.slice(2);
    add(st, x.index, x.index + x[0].length, 'PHONE', d);
  });
  // Dictated numbers («seis uno dos…»), the same idea as _spelledDigits in Claw's kernel.js, also mixed with digits
  // («seis uno dos 3 4 5 6 7 8»); not a count («one, two, three… seven»).
  const DW = '(?:cero|uno|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|zero|one|two|three|four|five|six|seven|eight|nine)';
  const DV = { cero: 0, uno: 1, una: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9 };
  each(st, new RegExp(`(?<![\\p{L}\\p{N}])(?:${DW}|\\d)(?:[\\s,.-]+(?:${DW}|\\d)){6,}(?![\\p{L}\\p{N}])`, 'giu'), (x) => {
    if (!/\p{L}/u.test(x[0])) return;
    const ds = x[0].toLowerCase().match(/\p{L}+|\d/gu).map((w) => DV[w] ?? w).join('');
    if (counting(ds)) return;
    add(st, x.index, x.index + x[0].length, 'PHONE', ds);
  });
  // Said in groups of words («seiscientos doce, treinta y cuatro, cincuenta y seis, setenta y ocho», «seis doce treinta
  // y cuatro…»): three groups or more that make a phone's digits (9 from a 6, 7, 8 or 9, or 10 to 15).
  each(st, new RegExp(`(?<![\\p{L}\\p{N}])(?:${NUMBER_WORD})(?:(?:[\\s,.-]+|\\s+y\\s+)(?:${NUMBER_WORD})){2,}(?![\\p{L}\\p{N}])`, 'giu'), (x) => {
    const groups = numberGroups(fold(x[0]).match(/\p{L}+/gu));
    if (!groups || groups.length < 3) return;
    const ds = groups.join('');
    if (!(/^[6-9]\d{8}$/.test(ds) || (ds.length >= 10 && ds.length <= 15)) || counting(ds)) return;
    add(st, x.index, x.index + x[0].length, 'PHONE', ds);
  });
}
// Digits that count up or down by a fixed step («1234567», «7654321»).
const counting = (ds) => ds.split('').every((c, i) => !i || Math.abs(+c - +ds[i - 1]) === 1 && (i < 2 || +c - +ds[i - 1] === +ds[i - 1] - +ds[i - 2]));
// Spanish numbers in words, 0 to 999, and how they read in groups: «seiscientos doce» 612, «treinta y cuatro» 34.
const NUM_U = { cero: 0, uno: 1, una: 1, un: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9 };
const NUM_T = { diez: 10, once: 11, doce: 12, trece: 13, catorce: 14, quince: 15, dieciseis: 16, diecisiete: 17, dieciocho: 18, diecinueve: 19, veinte: 20,
  veintiuno: 21, veintiun: 21, veintiuna: 21, veintidos: 22, veintitres: 23, veinticuatro: 24, veinticinco: 25, veintiseis: 26, veintisiete: 27, veintiocho: 28, veintinueve: 29 };
const NUM_D = { treinta: 30, cuarenta: 40, cincuenta: 50, sesenta: 60, setenta: 70, ochenta: 80, noventa: 90 };
const NUM_H = { cien: 100, ciento: 100, doscientos: 200, doscientas: 200, trescientos: 300, trescientas: 300, cuatrocientos: 400, cuatrocientas: 400,
  quinientos: 500, quinientas: 500, seiscientos: 600, seiscientas: 600, setecientos: 700, setecientas: 700, ochocientos: 800, ochocientas: 800, novecientos: 900, novecientas: 900 };
const NUMBER_WORD = [...Object.keys(NUM_U), ...Object.keys(NUM_T), ...Object.keys(NUM_D), ...Object.keys(NUM_H), 'dieciséis', 'veintiún', 'veintidós', 'veintitrés', 'veintiséis']
  .sort((a, b) => b.length - a.length).join('|');
// Folded words → the groups' digits, or null when a word is not a number.
function numberGroups(ws) {
  const out = []; let i = 0;
  const below100 = () => {
    const w = ws[i];
    if (w in NUM_T) { i++; return NUM_T[w]; }
    if (w in NUM_D) { i++; if (ws[i] === 'y' && ws[i + 1] in NUM_U) { const u = NUM_U[ws[i + 1]]; i += 2; return NUM_D[w] + u; } return NUM_D[w]; }
    if (w in NUM_U) { i++; return NUM_U[w]; }
    return null;
  };
  while (i < ws.length) {
    if (ws[i] === 'y') { i++; continue; }
    let v;
    if (ws[i] in NUM_H) { v = NUM_H[ws[i]]; i++; if (v === 100 && ws[i - 1] === 'cien') { out.push('100'); continue; } const r = i < ws.length && ws[i] !== 'y' ? below100() : null; if (r !== null) v += r; }
    else { v = below100(); if (v === null) return null; }
    out.push(String(v));
  }
  return out;
}
function addresses(st) {
  const name = String.raw`(?:(?:de|del|do|da|dos|das|dels)\s+(?:(?:la|las|los|el|les)\s+)?)?\p{Lu}[\p{L}\p{M}'’\-]*(?:\s+(?:(?:de|del|do|da|dos|das|dels|la|las|los|el|les|y|i)\s+)*\p{Lu}[\p{L}\p{M}'’\-]*)*`;
  const street = String.raw`(?:C\/|c\/|Calle|calle|Avda\.?|avda\.?|Avenida|avenida|Av\.|av\.|Plaza|plaza|Pza\.|Paseo|paseo|Pº|Camino|camino|Carretera|carretera|Ctra\.|ctra\.|Ronda|ronda|Travesía|travesía|Glorieta|glorieta|Rambla|rambla|Callejón|callejón|Urbanización|urbanización|Urb\.|Polígono|polígono|Pol\.|Pasaje|pasaje|Vía|Rúa|rúa|Carrer|carrer|Avinguda|avinguda|Passeig|passeig|Plaça|plaça)`;
  const num = String.raw`(?:\s*,?\s*(?:n[º°o]\.?\s*|núm\.?\s*)?\d{1,4}(?:\s?(?:bis|[A-Za-z])(?![\p{L}]))?)?`;
  const floor = String.raw`(?:\s*,?\s*\d{1,2}\s?[º°ª]\.?(?:\s?[A-Za-z](?![\p{L}]))?(?:\s?(?:izq(?:uierda|da)?|dcha|derecha|izda|centro)\.?)?)?`;
  const extra = String.raw`(?:\s*,?\s*(?:piso|planta|puerta|portal|escalera|esc\.|bajo|ático|entresuelo|local)(?:\s+\d{1,3}[º°ª]?|\s+[A-Za-z](?![\p{L}]))?)*`;
  const adr = (re) => each(st, re, (x) => { const v = x[0].replace(/[\s,]+$/, ''); add(st, x.index, x.index + v.length, 'ADDRESS', fold(v).replace(/\s+/g, ' ')); });
  adr(new RegExp(`(?<![\\p{L}])${street}(?:(?<=[\\/.º])\\s*|\\s+)${name}${num}${floor}${extra}`, 'gu'));
  // The street's name in lower case («c/ zurbano 12, 3º b», «la calle zurbano número doce»): up to four words, with the
  // house number after them (a digit, or «número» and the number in words), and the floor and door in the same span.
  // With no number it is only a street, not where someone lives.
  const low = String.raw`(?:(?:de|del|do|da|dos|das|dels)\s+(?:(?:la|las|los|el|les)\s+)?)?(?!(?:la|las|los|el|en|y|a|un|una)(?![\p{L}]))\p{Ll}[\p{L}\p{M}'’\-]*(?:\s+(?:(?:de|del|do|da|dos|das|dels|la|las|los|el|les|i)\s+)*\p{Ll}[\p{L}\p{M}'’\-]*){0,3}?`;
  const words = 'uno|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|trece|catorce|quince|dieciséis|dieciseis|diecisiete|dieciocho|diecinueve|veinte|veinti\\p{L}+|treinta|cuarenta|cincuenta|sesenta|setenta|ochenta|noventa|cien|ciento';
  const lowNum = String.raw`(?:\s*,?\s*(?:n[º°o]\.?\s*|núm\.?\s*|número\s+)?\d{1,4}(?:\s?(?:bis|[A-Za-z])(?![\p{L}\p{N}]))?|\s+(?:número|numero|num\.|nº)\s+(?:${words})(?:\s+y\s+(?:${words}))?(?![\p{L}]))`;
  adr(new RegExp(`(?<![\\p{L}])${street}(?:(?<=[\\/.º])\\s*|\\s+)${low}${lowNum}${floor}${extra}`, 'gu'));
  adr(/(?<![\p{L}\p{N}])\d{1,5}[A-Za-z]?\s+(?:\p{Lu}[\p{L}'’.-]*\s+){1,4}(?:Street|St\.?|Avenue|Ave\.?|Road|Rd\.?|Lane|Ln\.?|Boulevard|Blvd\.?|Drive|Dr\.?|Way|Court|Ct\.?|Place|Pl\.?|Square|Sq\.?|Terrace|Close|Crescent|Parkway|Highway)(?![\p{L}])(?:\s*,?\s*(?:Apt\.?|Apartment|Suite|Ste\.?|Unit|Flat|Floor|#)\s*[A-Za-z0-9-]+)?/gu);
  const pc = (re, g = 0) => each(st, re, (x) => { const s = g ? x.indices[g][0] : x.index, v = g ? x[g] : x[0]; add(st, s, s + v.length, 'POSTCODE', v.toUpperCase().replace(/\s+/g, ' ')); });
  pc(/(?<![\p{L}])(?:C\.?\s?P\.?|código postal|codigo postal|postcode|zip(?: code)?)\s*:?\s*(\d{5})(?![\p{N}])/giud, 1);
  pc(/(?<![\p{N}])(?:0[1-9]|[1-4]\d|5[0-2])\d{3}(?=[ \u00A0]+\p{Lu})/gu);
  pc(/(?<![\p{L}\p{N}])[A-Z]{1,2}\d[A-Z\d]?\s\d[A-Z]{2}(?![\p{L}\p{N}])/gu);
  // An Irish Eircode (one home each: «P24 X2Y4») and a Canadian postcode («K1A 0B1»).
  pc(/(?<![\p{L}\p{N}])(?:[AC-FHKNPRTV-Y]\d{2}|D6W)\s?[0-9AC-FHKNPRTV-Y]{4}(?![\p{L}\p{N}])/gu);
  pc(/(?<![\p{L}\p{N}])[A-CEGHJ-NPR-TVXY]\d[A-CEGHJ-NPR-TV-Z]\s?\d[A-CEGHJ-NPR-TV-Z]\d(?![\p{L}\p{N}])/gu);
  pc(/(?<=(?:^|[\s,])(?:AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY|DC)\s)\d{5}(?:-\d{4})?(?![\p{N}])/gu);
}
// «console.log», «res.json», «logger.info», «items.at», «df.info»: a call or a member, not a file or a site. Followed by
// «(», «[» or «=» (and in code by another «.name»), or a well-known object of code before its dot.
const CODE_OBJECTS = new Set(['console', 'window', 'document', 'logger', 'logging', 'log', 'res', 'req', 'self', 'this', 'df', 'np', 'pd', 'os', 'sys',
  'math', 'json', 'process', 'module', 'exports', 'navigator', 'location', 'localstorage', 'sessionstorage', 'response', 'request', 'items', 'arr', 'list']);
function codeName(v, st, end) {
  const after = st.t.slice(end, end + 3);
  if (/^[ \t]*(?:\(|\[|=(?!=))/.test(after) || CODE_OBJECTS.has(fold(v.split('.')[0]))) return true;
  return whereOf(st)(end - 1) !== 'prose' && /^\.[\p{L}_$]/u.test(after);
}
function paths(st) {
  const P = (re, g = 0, test = () => true) => each(st, re, (x) => {
    const s = g ? x.indices[g][0] : x.index; let v = g ? x[g] : x[0];
    if (!g) v = trimEnd(v);
    if (test(v)) add(st, s, s + v.length, 'PATH', v);
  });
  P(/(["'])((?:~|[A-Za-z]:)?[\/\\][^"'\n\uE000]+?)\1/gd, 2, (v) => (v.match(/[\/\\]/g) || []).length >= 2);
  // A Windows user folder whose name has a space («C:\\Users\\Maria Garcia\\Documents>»): up to the next backslash, «>»
  // or the end of the line, then folders with a space only when another backslash follows.
  P(/(?<![\p{L}\p{N}])[A-Za-z]:\\(?:users|documents and settings)\\[^\\\n\t"'`<>|*?:\uE000]{1,64}?(?=\\|>|\n|$)(?:\\(?:[^\\\n\t"'`<>|*?:\uE000]{1,64}(?=\\))?)*[^\\\s"'`<>|*?:\uE000]*/giu);
  P(/(?<![\p{L}\p{N}])[A-Za-z]:\\(?:[^\\\s"'`<>|*?\uE000]+\\)*[^\\\s"'`<>|*?\uE000]*/gu);
  P(/(?<![\p{L}\p{N}\\])\\\\[\p{L}\p{N}._$-]+(?:\\[^\\\s"'`<>|*?\uE000]+)+/gu);
  P(/(?<![\p{L}\p{N}_\/:.~\\-])(?:~|\.{1,2})?\/(?:[\p{L}\p{N}._@+-]|\\ )+(?:\/(?:[\p{L}\p{N}._@+-]|\\ )+)*\/?/gu, 0, (v) => v.startsWith('~/') || (v.replace(/\/$/, '').match(/\//g) || []).length >= 2);
  P(new RegExp(`(?<![\\p{L}\\p{N}_.\\/\\\\@:-])(?:[\\p{L}\\p{N}._-]+[\\/\\\\])+[\\p{L}\\p{N}._-]+\\.(?:${W.EXTS})(?![\\p{L}\\p{N}_-])`, 'giu'));
  each(st, /(?<![\p{L}\p{N}_.\/\\-])\.(?:env|gitignore|bashrc|zshrc|profile|npmrc|dockerignore|editorconfig|prettierrc|eslintrc)(?:\.[\p{L}\p{N}_-]+)?(?![\p{L}\p{N}_-])/gu, (x) => add(st, x.index, x.index + x[0].length, 'KEEP', ''));
  each(st, new RegExp(`(?<![\\p{L}\\p{N}_.\\/\\\\-])[\\p{L}\\p{N}][\\p{L}\\p{N}._@-]*\\.(?:${W.EXTS})(?![\\p{L}\\p{N}_-])`, 'giu'), (x) => {
    if (codeName(x[0], st, x.index + x[0].length)) return;
    add(st, x.index, x.index + x[0].length, W.WELL_KNOWN_FILES.has(fold(x[0])) ? 'KEEP' : 'PATH', x[0]);
  });
  each(st, new RegExp(`(?<![\\p{L}\\p{N}@._\\/-])(?:[\\p{L}\\p{N}](?:[\\p{L}\\p{N}-]*[\\p{L}\\p{N}])?\\.)+(?:${W.TLDS})(?::\\d{1,5})?(?:\\/[^\\s<>"'\`\\uE000]*)?(?![\\p{L}\\p{N}-])`, 'giu'), (x) => {
    const u = trimEnd(x[0]), host = u.split(/[\/:]/)[0].toLowerCase(), rest = u.slice(u.split(/[\/:]/)[0].length);
    // In code, a call or a member is not a file or a site: «console.log(», «res.json()», «df.at[0]», «window.app =».
    if (codeName(x[0], st, x.index + u.length)) return;
    add(st, x.index, x.index + u.length, (host === 'elffuss.com' || host.endsWith('.elffuss.com')) && /^\/?$/.test(rest) ? 'KEEP' : 'URL', u.toLowerCase());
  });
  // Any other ending (2 to 24 letters) when a path follows («andreavillanueva.photography/contacto»,
  // «andrea.villanueva.name/cv»): a host with a path is a web address, whatever its ending. Not a file's type
  // («notas.txt/», a folder name ending in one).
  each(st, new RegExp(`(?<![\\p{L}\\p{N}@._\\/-])(?:[\\p{L}\\p{N}](?:[\\p{L}\\p{N}-]*[\\p{L}\\p{N}])?\\.)+(\\p{L}{2,24})(?::\\d{1,5})?\\/[^\\s<>"'\`\\uE000]*`, 'gu'), (x) => {
    if (new RegExp(`^(?:${W.EXTS})$`, 'i').test(x[1])) return;
    const u = trimEnd(x[0]);
    add(st, x.index, x.index + u.length, 'URL', u.toLowerCase());
  });
  each(st, /(?<![\p{L}\p{N}+\/=_-])(?=[A-Za-z0-9+\/]*\/)[A-Za-z0-9+\/]{30,}={0,2}(?![\p{L}\p{N}+\/=_-])/gu, (x) => {
    const c = classes(x[0]); if (c.up >= 2 && c.lo >= 2 && c.di >= 2) add(st, x.index, x.index + x[0].length, 'SECRET', x[0]);
  });
}

// ── names ──────────────────────────────────────────────────────────────────────────────────────────────
const TITLES = new Set(['sr', 'sra', 'srta', 'd', 'dna', 'dr', 'dra', 'prof', 'mr', 'mrs', 'ms', 'st']);
function initial(m, pos) {
  let i = pos - 1;
  while (i >= 0) { const c = m[i]; if (c === '\n') return true; if (/[\s¿¡"'«“‘(\[*_#>\-–—•]/u.test(c)) { i--; continue; } break; }
  if (i < 0) return true;
  if (m[i] === '.') { const w = /(\p{L}+)\.$/u.exec(m.slice(Math.max(0, i - 6), i + 1)); return !(w && TITLES.has(fold(w[1]))); }
  return /[!?…:;|]/.test(m[i]);
}
// The lines of a masked text, found once: [start, end) of the line around a position is a binary search, not a walk
// back to the start of the line for every word (quadratic on one long line).
function lines(m) {
  const nl = [];
  for (let i = m.indexOf('\n'); i >= 0; i = m.indexOf('\n', i + 1)) nl.push(i);
  const n = (p) => { let lo = 0, hi = nl.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (nl[mid] < p) lo = mid + 1; else hi = mid; } return lo; };
  const title = new Map();
  return {
    of: (p) => { const i = n(p); return [i > 0 ? nl[i - 1] + 1 : 0, i < nl.length ? nl[i] : m.length]; },
    // Only lines the markup marks as titles. A ratio of capitals also caught «Dirección: Rúa do Franco 12, Santiago»
    // and a short sentence with no full stop, which are exactly the lines that carry a name.
    title: (p) => {
      const i = n(p);
      if (!title.has(i)) { const line = m.slice(i > 0 ? nl[i - 1] + 1 : 0, i < nl.length ? nl[i] : m.length); title.set(i, /^\s{0,3}#{1,6}\s/.test(line) || /^\s*\*\*[^*]+\*\*:?\s*$/.test(line)); }
      return title.get(i);
    },
  };
}
// «Andrea/Javier», «Lucía/Marta/Sara», «Andrea+Javier»: capitalized words of three letters or more joined by a slash or a
// plus are names side by side, not a path or code (which has a slash, a dot or a sign before its first part or after its
// last). «TCP/IP», «A/B» and «Ctrl+Shift+R» are not such a chain.
const CHAIN = /(?<![\p{L}\p{N}\p{M}_\/\\.@#$+=-])\p{Lu}[\p{L}\p{M}]{2,}(?:[\/+]\p{Lu}[\p{L}\p{M}]{2,})+(?![\p{L}\p{N}\p{M}_\/\\@+=(-]|\.[\p{L}\p{N}])/gu;
function tokens(m, where) {
  const out = [], joint = new Set();
  for (const x of m.matchAll(CHAIN)) for (let i = 0; i < x[0].length; i++) if (x[0][i] === '/' || x[0][i] === '+') joint.add(x.index + i);
  for (const x of m.matchAll(/[\p{L}\p{M}]+(?:['’\-][\p{L}\p{M}]+)*/gu)) {
    let w = x[0], s = x.index, e = s + w.length;
    if (/['’]s$/u.test(w) && w.length > 3) { w = w.slice(0, -2); e -= 2; }
    const prev = m[s - 1] || '', next = m[e] || '';
    const glued = (!joint.has(s - 1) && /[\p{N}_\/\\@#$+=]/u.test(prev)) || (prev === '.' && /[\p{L}\p{N}]/u.test(m[s - 2] || ''))
      || (!joint.has(e) && /[\p{N}_\/\\@+=(]/u.test(next)) || (next === '.' && /[\p{L}\p{N}]/u.test(m[e + 1] || ''));
    const f = fold(w), acro = /^\p{Lu}{2,}\p{Ll}{0,2}$/u.test(w) || (/^\p{Lu}+$/u.test(w) && w.length > 1);
    const gaz = W.FIRST_NAMES.has(f) || W.SURNAMES.has(f) || W.PLACES.has(f) || W.ORGS.has(f);
    let cls = /^\p{Ll}/u.test(w) ? 'low' : acro ? (gaz ? 'cap' : 'acro') : /^\p{Lu}/u.test(w) ? 'cap' : 'other';
    // A capital letter alone is a name's initial only before its dot and a word that is not an everyday one («J.
    // García»); «vitamina D», «la C», «Plan B», «180 °C» are not names.
    if (cls === 'cap' && w.length === 1) { const n = /^\.[ \t]+(\p{Lu}[\p{L}\p{M}'’-]*)/u.exec(m.slice(e)); if (!n || W.STOP.has(fold(n[1])) || W.COMMON.has(fold(n[1]))) cls = 'letter'; }
    out.push({ w, s, e, f, cls, glued, where: where(s) });
  }
  return out;
}
function entity(ctx, type, key) {
  const k = `${type}|${key}`;
  if (!ctx.ents.has(k)) ctx.ents.set(k, { type, key, parent: null, toks: key.split(' ') });
  return ctx.ents.get(k);
}
function classify(toks, before, after, needEvidence, multiOk) {
  const f0 = toks[0].f, full = toks.map((t) => t.f).join(' '), last = toks[toks.length - 1].f;
  const suffix = W.ORG_SUFFIX_AFTER.exec(after);
  if (suffix || W.ORG_HEADS.has(f0)) return ['ORG', suffix ? suffix[0].length : 0];
  if (W.TITLE_BEFORE.test(before) || W.PERSON_BEFORE.test(before)) return ['PERSON', 0];
  if (W.EMPLOY_BEFORE.test(before)) return ['ORG', 0];
  const inPlace = W.PLACES.has(full), inOrg = W.ORGS.has(full), inFirst = W.FIRST_NAMES.has(f0);
  if (inPlace && (inOrg || inFirst)) return [W.PLACE_PREP_BEFORE.test(before) ? 'PLACE' : inOrg ? 'ORG' : 'PERSON', 0];
  if (inOrg) return ['ORG', 0];
  if (inPlace) return ['PLACE', 0];
  if (inFirst) return ['PERSON', 0];
  if (toks.length >= 2 && W.SURNAMES.has(last)) return ['PERSON', 0];
  if (!needEvidence) return [W.SURNAMES.has(full) ? 'PERSON' : 'NAME', 0];
  if (toks.length >= 2 && multiOk) return ['NAME', 0];
  return [null, 0];
}
const SPACES = /^[ \t\u00A0]+$/;
// A word in capitals («ETXEBERRIA», «ZURIÑE»), and the endings that follow a name in Korean and Japanese («김민수입니다»).
const upper = (t) => t.w.length > 1 && /^[\p{Lu}\p{M}'’\-]+$/u.test(t.w);
const COPULA = /(?:입니다|이에요|예요|이야|이고|이며|이라고|라고|야|です|でございます|と申します|といいます|だ)$/u;
function names(st, ctx) {
  // 0. Chinese and Japanese, written without spaces: the letters after «我叫», «私の名前は»… up to the next sign, at most
  //    four Han characters (a name), without a polite ending («田中太郎です»).
  {
    const m = masked(st), where = whereOf(st);
    for (const x of m.matchAll(W.NAME_TRIGGER_CJK)) {
      const s = x.index + x[0].length;
      if (where(s) === 'code') continue;
      let name = (/^[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}ー]+/u.exec(m.slice(s, s + 24)) || [''])[0].replace(COPULA, '');
      const han = (/^\p{sc=Han}+/u.exec(name) || [''])[0];
      name = han ? han.slice(0, 4) : name;
      if (!name) continue;
      const key = fold(name);
      add(st, s, s + name.length, 'PERSON', key, { ent: entity(ctx, 'PERSON', key) });
    }
  }
  // 0b. The cells of a table's column of people («| Nombre | Apellido | Teléfono |»): their names, listed or not.
  for (const [s, e] of tableCells(masked(st), W.PEOPLE_HEAD)) {
    const v = st.t.slice(s, e);
    if (!/^\p{L}[\p{L}\p{M}'’.\- ]*$/u.test(v) || v.split(/\s+/).length > 4 || v.split(/\s+/).every((w) => W.STOP.has(fold(w)))) continue;
    const key = fold(v).replace(/\s+/g, ' ');
    add(st, s, e, 'PERSON', key, { ent: entity(ctx, 'PERSON', key) });
  }
  const m = masked(st), where = whereOf(st), L = lines(m), T = tokens(m, where).filter((t) => t.where !== 'code');
  T.forEach((t, k) => { t.k = k; });
  const used = new Set();
  const gap = (a, b) => m.slice(a.e, b.s);
  const claimSpan = (toks, type, extraEnd = 0) => {
    const s = toks[0].s, e = toks[toks.length - 1].e + extraEnd;
    const key = fold(st.t.slice(s, e)).replace(/['’]s$/u, '').replace(/\s+/g, ' ').trim();
    if (add(st, s, e, type, key, { ent: entity(ctx, type, key) })) toks.forEach((t) => used.add(t));
  };
  const cand = (t) => t && !t.glued && t.cls === 'cap';
  // A product name never joins a name span with other words: «Instalé Python» is a verb and a product, not a name.
  const keepTok = (t) => W.KEEP.has(t.f) && !W.FIRST_NAMES.has(t.f) && !W.SURNAMES.has(t.f);
  const joins = (a, b) => keepTok(a) === keepTok(b);
  const plainWord = (t) => !W.STOP.has(t.f) && !W.KEEP.has(t.f) && !W.CAPS_LABELS.has(t.f);
  const listedName = (t) => W.FIRST_NAMES.has(t.f) || W.SURNAMES.has(t.f);
  // 1a. Names in capitals, as reports, forms, letters, court papers and CVs write them, and as a model quotes them. A run
  //     of words in capitals (with DE, DEL, DE LA, Y, I between them) that are not everyday words (COMMON: the headings of
  //     a report or a CV, an error, SQL, «NECESITO AYUDA»):
  //     - after a word for a person («PACIENTE: OLAZÁBAL URQUIJO, RODRIGO», «D. RODRIGO OLAZÁBAL», «Firma: RODRIGO»,
  //       «Me llamo RODRIGO OLAZÁBAL», «el cliente RODRIGO OLAZÁBAL», «Para: RODRIGO»), across the comma of «SURNAMES,
  //       NAME»: a person;
  //     - alone on its line, two to four words («RODRIGO OLAZÁBAL URQUIJO» heading a CV or a letter);
  //     - in a line written in lower case, two words or more of three letters or more («el informe de alta de OLAZÁBAL
  //       URQUIJO, RODRIGO dice…»), a person when it has that comma.
  //     A line all in capitals with no word for a person before the run («ANTECEDENTES: CARDIOPATÍA ISQUÉMICA, HTA») is
  //     left as it is. The last two only in prose; the first also in what code says to a person.
  // A listed first name that is also an everyday word («JULIO», «GERMÁN», «ELLA») is one only after a word for a person.
  const capsWord = (t) => !!t && !used.has(t) && !t.glued && upper(t) && (plainWord(t) || (W.FIRST_NAMES.has(t.f) && !W.KEEP.has(t.f) && !W.CAPS_LABELS.has(t.f)))
    && (!W.COMMON.has(t.f) || listedName(t));
  const capsLink = (t) => !!t && !used.has(t) && !t.glued && /^\p{Lu}+$/u.test(t.w) && (W.CONNECT.has(t.f) || W.CONNECT_SURNAME.has(t.f));
  for (let i = 0; i < T.length; i++) {
    if (!capsWord(T[i]) || (i > 0 && capsWord(T[i - 1]) && SPACES.test(gap(T[i - 1], T[i])))) continue;
    const parts = [[T[i]]];
    let j = i + 1;
    // After the comma of «SURNAMES, NAME», a first name that is also an everyday word too («…, GERMÁN»).
    const named = (t) => capsWord(t) || (!!t && !used.has(t) && !t.glued && upper(t) && !W.KEEP.has(t.f) && !W.CAPS_LABELS.has(t.f) && !W.COMMON.has(t.f));
    for (; j < T.length && T[j].where === T[i].where; j++) {
      const cur = parts[parts.length - 1], g = gap(cur[cur.length - 1], T[j]);
      if (SPACES.test(g) && (parts.length > 1 ? named(T[j]) : capsWord(T[j]))) { cur.push(T[j]); continue; }
      // DE, DEL, DE LA, Y, I between two words of a name.
      if (SPACES.test(g) && capsLink(T[j])) {
        let k = j; while (k - j < 2 && capsLink(T[k + 1]) && SPACES.test(gap(T[k], T[k + 1]))) k++;
        if (capsWord(T[k + 1]) && SPACES.test(gap(T[k], T[k + 1]))) { cur.push(...T.slice(j, k + 1)); j = k; continue; }
      }
      if (parts.length === 1 && /^[ \t]*,[ \t]*$/.test(g) && named(T[j])) { parts.push([T[j]]); continue; }
      break;
    }
    const isLink = (t) => W.CONNECT.has(t.f) || W.CONNECT_SURNAME.has(t.f);
    const all = parts.flat(), s0 = all[0].s, e0 = all[all.length - 1].e, words = all.filter((t) => !isLink(t)).length;
    const [ls, le] = L.of(s0), before = m.slice(Math.max(ls, s0 - 60), s0), around = m.slice(ls, s0) + m.slice(e0, le);
    const labelled = W.PERSON_LABEL_BEFORE.test(before) || W.TITLE_BEFORE.test(before) || W.NAME_TRIGGER_BEFORE.test(before) || W.PERSON_BEFORE.test(before)
      || W.HEADER_BEFORE.test(m.slice(ls, s0));
    // A comma after a word for a person, or after two words of a name, is «SURNAMES, NAME»; otherwise a list («JUAN,
    // PEDRO»), and only the part before it is this run.
    const inverted = parts.length > 1 && (labelled || parts[0].length >= 2);
    const prose = T[i].where === 'prose', run = inverted ? all : parts[0], n = inverted ? words : parts[0].filter((t) => !isLink(t)).length;
    let kind = null;
    if (labelled) kind = 'PERSON';
    else if (parts[0].some((t) => W.STOP.has(t.f))) kind = null;
    else if (prose && inverted) kind = 'PERSON';
    else if (prose && n >= 2 && n <= 4 && !/[\p{L}\p{N}]/u.test(m.slice(ls, s0) + m.slice(run[run.length - 1].e, le))) kind = 'line';
    else if (prose && n >= 2 && /\p{Ll}/u.test(around) && run.every((t) => t.w.length >= 3 || isLink(t))) kind = 'run';
    if (!kind) { i = (inverted ? j : parts[0][parts[0].length - 1].k + 1) - 1; continue; }
    for (const p of inverted ? parts : [parts[0]]) {
      const f = p.filter((t) => !isLink(t)).map((t) => t.f).join(' '), after = m.slice(p[p.length - 1].e, p[p.length - 1].e + 24);
      let type = W.ORGS.has(f) || W.ORG_HEADS.has(p[0].f) || W.ORG_SUFFIX_AFTER.test(after) ? 'ORG' : W.PLACES.has(f) ? 'PLACE' : null;
      if (!type) type = kind === 'PERSON' ? 'PERSON' : classify(p, before, after, false, true)[0] || 'NAME';
      claimSpan(p, type);
    }
    i = (inverted ? j : parts[0][parts[0].length - 1].k + 1) - 1;
  }
  // 1. A form, an identity card or a CV header: the words in capitals after NOMBRE, APELLIDOS, NAME or SURNAME
  //    («APELLIDOS ARRIZABALAGA ETXEBERRIA NOMBRE ZURIÑE»), and the capitalized ones after «Nombre:» or «Name:».
  for (let i = 0; i < T.length; i++) {
    const lab = T[i], first = T[i + 1];
    if (!first || !W.NAME_LABELS.has(lab.f) || used.has(lab) || first.where !== lab.where) continue;
    const colon = /^[ \t]*:[ \t]*$/.test(gap(lab, first));
    if (!colon && !(upper(lab) && SPACES.test(gap(lab, first)))) continue;
    const fits = (t) => t && !used.has(t) && !t.glued && t.where === lab.where && plainWord(t) && (upper(t) || (colon && t.cls === 'cap'));
    const picked = [];
    for (let j = i + 1; picked.length < 4 && T[j]; j++) {
      if (j > i + 1 && !SPACES.test(gap(T[j - 1], T[j]))) break;
      if (picked.length && W.CONNECT.has(T[j].f) && T[j + 1] && fits(T[j + 1]) && SPACES.test(gap(T[j], T[j + 1]))) { picked.push(T[j]); continue; }
      if (!fits(T[j])) break;
      picked.push(T[j]);
    }
    if (picked.length) { claimSpan(picked, 'PERSON'); i = picked[picked.length - 1].k; }
  }
  // A person's name takes a listed first name in lower case just before it («juan García»), and a name found in capitals
  // the words in capitals around it on its line («ZURIÑE ARRIZABALAGA ETXEBERRIA», where only the last one is listed).
  const capsAround = (toks) => {
    let a = toks[0].k, b = toks[toks.length - 1].k;
    const p = T[a - 1];
    if (p && !used.has(p) && !p.glued && p.cls === 'low' && W.FIRST_NAMES.has(p.f) && !W.AMBIGUOUS.has(p.f) && !W.STOP.has(p.f) && SPACES.test(gap(p, T[a]))) a--;
    if (!toks.some(upper)) return T.slice(a, b + 1);
    const fits = (t) => t && !used.has(t) && !t.glued && upper(t) && plainWord(t) && (!W.COMMON.has(t.f) || listedName(t)) && t.where === toks[0].where;
    while (fits(T[a - 1]) && SPACES.test(gap(T[a - 1], T[a]))) a--;
    while (fits(T[b + 1]) && SPACES.test(gap(T[b], T[b + 1]))) b++;
    return T.slice(a, b + 1);
  };
  // The line before a span alone on its line is a sign-off («Un saludo,», «Gracias,», «Best,»).
  const signedBy = (toks) => {
    const [a, b] = L.of(toks[0].s);
    if (m.slice(a, b).replace(/[*_#>\s-]+/g, '') !== m.slice(toks[0].s, toks[toks.length - 1].e).replace(/\s+/g, '') || a === 0) return false;
    let [pa, pb] = L.of(a - 1);
    if (!m.slice(pa, pb).trim() && pa > 0) [pa, pb] = L.of(pa - 1);
    return W.SIGN_OFF.test(m.slice(pa, pb));
  };
  // A speaker's label at the start of a line, used on two lines or more («Rodrigo: ¿has hablado…?» … «Rodrigo: vale»).
  let labels = null;
  const speaker = (toks) => {
    const [a] = L.of(toks[0].s);
    if (/[^\s*_>-]/.test(m.slice(a, toks[0].s)) || !/^[ \t]*:[ \t]+\S/.test(m.slice(toks[toks.length - 1].e, toks[toks.length - 1].e + 8))) return false;
    if (!labels) { labels = new Map(); for (const x of m.matchAll(/^[ \t*_>-]*(\p{Lu}[\p{L}\p{M}'’-]*(?:[ \t]+\p{Lu}[\p{L}\p{M}'’-]*)?)[ \t]*:[ \t]+\S/gmu)) labels.set(fold(x[1]), (labels.get(fold(x[1])) || 0) + 1); }
    const k = toks.map((x) => x.f).join(' ');
    return (labels.get(k) || 0) >= 2 && !W.SPEAKER_ROLES.has(k);
  };
  // 2. Capitalized spans.
  for (let i = 0; i < T.length; i++) {
    const t = T[i]; if (used.has(t) || !cand(t)) continue;
    let j = i;
    for (;;) {
      const n = T[j + 1]; if (!n || n.where !== t.where) break;
      const g = gap(T[j], n);
      if (SPACES.test(g) && cand(n) && joins(T[j], n)) { j++; continue; }
      if (T[j].w.length === 1 && /^\.[ \t]+$/.test(g) && cand(n)) { j++; continue; }
      if (SPACES.test(g) && W.CONNECT.has(n.f) && n.cls === 'low') {
        let k = j + 1; while (T[k + 1] && W.CONNECT.has(T[k + 1].f) && T[k + 1].cls === 'low' && k - j < 3) k++;
        const nn = T[k + 1]; if (nn && cand(nn) && SPACES.test(gap(T[k], nn))) { j = k + 1; continue; }
      }
      if (SPACES.test(g) && W.CONNECT_SURNAME.has(n.f) && n.cls === 'low') {
        const nn = T[j + 2]; if (nn && cand(nn) && W.SURNAMES.has(nn.f) && W.SURNAMES.has(T[j].f)) { j += 2; continue; }
      }
      break;
    }
    let toks = T.slice(i, j + 1);
    const [ls] = L.of(toks[0].s);
    // The words of a chain («Frontend/Backend») share where it starts: a sentence start needs proof for all of them.
    let c = toks[0].k; while (T[c - 1] && /^[\/+]$/.test(gap(T[c - 1], T[c])) && !T[c].glued) c--;
    let isInit = initial(m, T[c].s);
    const tl = L.title(toks[0].s), code = t.where === 'codetext';
    const before0 = m.slice(Math.max(ls, toks[0].s - 60), toks[0].s);
    if (toks.every((x) => W.KEEP.has(x.f) || W.STOP.has(x.f))) {
      if (toks.some((x) => W.KEEP.has(x.f) && !W.STOP.has(x.f)) && W.EMPLOY_BEFORE.test(before0)) claimSpan(toks, 'ORG');
      i = j; continue;
    }
    if (W.LAW_HEADS.has(toks[0].f)) { i = j; continue; }
    // A gazetteer entry wins, also once leading stopwords are cut: «La Mancha», «El Real Madrid» → «Real Madrid».
    const gaz = () => { const f = toks.map((x) => x.f).join(' '); return W.PLACES.has(f) || W.ORGS.has(f); };
    let hit = gaz();
    while (!hit && toks.length && (W.STOP.has(toks[0].f) || W.CONNECT.has(toks[0].f)) && !W.ORG_HEADS.has(toks[0].f)) { toks.shift(); hit = toks.length > 0 && gaz(); }
    // With its first words cut («Explícame la Teoría…», «Soy Marta García»), the span starts mid-sentence.
    if (toks.length && toks[0] !== T[i] && !initial(m, toks[0].s)) isInit = false;
    if (hit) {
      const b = m.slice(Math.max(ls, toks[0].s - 60), toks[0].s);
      const [type] = classify(toks, b, m.slice(toks[toks.length - 1].e, toks[toks.length - 1].e + 24), false, true);
      claimSpan(type === 'PERSON' ? capsAround(toks) : toks, type); i = j; continue;
    }
    while (toks.length && (W.FUNC.has(toks[toks.length - 1].f) || W.CONNECT.has(toks[toks.length - 1].f))) toks.pop();
    if (!toks.length || toks.every((x) => W.STOP.has(x.f) || W.KEEP.has(x.f))) { i = j; continue; }
    const before = m.slice(Math.max(ls, toks[0].s - 60), toks[0].s), after = m.slice(toks[toks.length - 1].e, toks[toks.length - 1].e + 24);
    // In what code says, the value of a key that names a person («"nombre": "…"», «user.name "…"», «Author: …»).
    if (code && W.NAME_KEY_BEFORE.test(before)) { toks = capsAround(toks); claimSpan(toks, 'PERSON'); i = Math.max(j, toks[toks.length - 1].k); continue; }
    // What a word that needs proof can have instead: a mail header before it («Para: Ximena»), a sign-off on the line
    // before when it is its line («Un saludo,\nLidia»), a speaker's label used twice or more («Rodrigo: …»).
    if ((isInit || tl || code) && toks.length <= 3 && !toks.some((x) => W.STOP.has(x.f) || W.KEEP.has(x.f) || W.COMMON.has(x.f) || W.CAPS_LABELS.has(x.f))
      && (W.HEADER_BEFORE.test(m.slice(ls, toks[0].s)) || signedBy(toks) || speaker(toks))) {
      toks = capsAround(toks); claimSpan(toks, 'PERSON'); i = Math.max(j, toks[toks.length - 1].k); continue;
    }
    const [type, ext] = classify(toks, before, after, isInit || tl || code, !tl && !code);
    if (type === 'PERSON') { toks = capsAround(toks); claimSpan(toks, type, ext); i = Math.max(j, toks[toks.length - 1].k); continue; }
    if (type) claimSpan(toks, type, ext);
    i = j;
  }
  // 3. Names in lower case («quedo con juan», «sarah thompson», «liam o'sullivan»), after «my name is» in any of the
  //    languages listed («je m'appelle françois dupont», «meu nome é joão silva»), after a title («el dr. goñi», «la sra.
  //    etxeberria»), and in scripts with no capital letters after any of these or a greeting («me llamo محمد العلي»,
  //    «My name is 王小明», «שמי דוד כהן»). After «my name is», after a relation («mi hermano javi», «mi ex rodrigo
  //    olazábal», «my sister jess») and after a label with its colon («nombre: ximena») the name may go on over two
  //    words nobody listed, up to a function word or a verb (AFTER_NAME, NOT_A_NAME); after «soy» or «i'm» an unlisted
  //    word only with a listed surname after it («soy xabat garcía»: «soy alcohólico» stays); otherwise only over listed
  //    first names and surnames. After a word for a person, a listed name takes «de», «de la», «del» and what follows
  //    («la paciente maría josé de la fuente»).
  const listed = (x) => (W.FIRST_NAMES.has(x.f) && !W.AMBIGUOUS.has(x.f)) || (W.SURNAMES.has(x.f) && !W.STOP.has(x.f)) || /^[od]['’]\p{L}{2,}$/u.test(x.f);
  const plainLow = (x) => !W.STOP.has(x.f) && !W.AFTER_NAME.has(x.f) && !W.NOT_A_NAME.has(x.f) && !W.COMMON.has(x.f) && !W.KEEP.has(x.f);
  for (let i = 0; i < T.length; i++) {
    const t = T[i]; if (used.has(t) || t.glued || (t.cls !== 'low' && t.cls !== 'other')) continue;
    const [ls] = L.of(t.s), before = m.slice(Math.max(ls, t.s - 40), t.s);
    const trig = W.NAME_TRIGGER_BEFORE.test(before), label = W.LABEL_COLON_BEFORE.test(before), rel = label || W.REL_BEFORE.test(before);
    const next = (k) => T[k] && !used.has(T[k]) && !T[k].glued && SPACES.test(gap(T[k - 1], T[k]));
    // After a relation, a word is a name when what follows it is what follows a subject: a verb, a pronoun, «no», the end
    // of the phrase («mi hermano javi tiene…», «mi jefe rodrigo me grita»), not «mi madre cocina muy bien».
    const subject = (k) => {
      if (!T[k + 1] || /[.,;:!?)]/.test(gap(T[k], T[k + 1]))) return true;
      const f = T[k + 1].f;
      return /^(?:me|te|se|le|les|lo|la|los|las|nos|os|no|ya)$/.test(f) || W.AFTER_NAME.has(f) || (W.NOT_A_NAME.has(f) && !W.STOP.has(f));
    };
    let open = false;
    if (t.cls === 'other') { if (!(trig || W.PERSON_BEFORE.test(before) || W.TITLE_BEFORE.test(before))) continue; open = true; }
    else if (trig && !W.STOP.has(t.f)) open = true;
    else if (rel && t.w.length >= 2 && plainLow(t) && (label || subject(i) || (next(i + 1) && T[i + 1].cls === 'low' && plainLow(T[i + 1]) && subject(i + 1)))) open = true;
    else if (W.SOY_BEFORE.test(before) && plainLow(t) && next(i + 1) && T[i + 1].cls === 'low' && W.SURNAMES.has(T[i + 1].f) && !W.STOP.has(T[i + 1].f)) open = true;
    // «soy marcos y…», «soy ángel,»: a first name that is also an everyday word, as a subject.
    else if (W.SOY_BEFORE.test(before) && W.FIRST_NAMES.has(t.f) && !W.STOP.has(t.f) && (subject(i) || T[i + 1]?.f === 'y')) open = true;
    else if (!((W.TITLE_ABBR_BEFORE.test(before) && !W.STOP.has(t.f)) || (W.TITLE_WORD_BEFORE.test(before) && listed(t))
      || (W.FIRST_NAMES.has(t.f) && !W.AMBIGUOUS.has(t.f) && !W.STOP.has(t.f)))) continue;
    const person = open || rel || W.PERSON_LABEL_BEFORE.test(before) || W.TITLE_WORD_BEFORE.test(before) || W.TITLE_ABBR_BEFORE.test(before);
    const unlisted = (k) => open && next(k) && (T[k].cls === 'low' || T[k].cls === 'other') && plainLow(T[k]);
    let j = i, more = 0;
    for (;;) {
      if (next(j + 1) && T[j + 1].cls !== 'other' && listed(T[j + 1])) { j++; continue; }
      if (more >= 2) break;
      if (unlisted(j + 1) && !W.CONNECT.has(T[j + 1].f)) { j++; more++; continue; }
      if (person && next(j + 1) && W.CONNECT.has(T[j + 1].f)) {
        let k = j + 1; while (k - j < 3 && next(k + 1) && W.CONNECT.has(T[k + 1].f)) k++;
        if (next(k + 1) && (listed(T[k + 1]) || ((T[k + 1].cls === 'low' || T[k + 1].cls === 'other') && plainLow(T[k + 1])))) { j = k + 1; more++; continue; }
      }
      break;
    }
    const last = T[j], cop = last.cls === 'other' ? COPULA.exec(last.w) : null;
    claimSpan(T.slice(i, j + 1), 'PERSON', cop && last.w.length - cop[0].length >= 2 ? -cop[0].length : 0); i = j;
  }
}
function numbers(st) {
  const where = whereOf(st);
  each(st, /(?<![\p{N}:.])(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?(?![\p{N}:])/gu, (x) => add(st, x.index, x.index + x[0].length, 'KEEP', ''));
  each(st, /^[ \t]*\d+[.)](?=[ \t])/gmu, (x) => { if (where(x.index) === 'prose') add(st, x.index, x.index + x[0].length, 'KEEP', ''); });
  each(st, /(?<![\p{L}\p{N}_])\d+(?:[.,]\d+)*(?![\p{L}\p{N}_])/gu, (x, m) => {
    const s = x.index, e = s + x[0].length, v = x[0], digits = v.replace(/\D/g, '').length;
    if (m[s - 1] === '-' && /\p{L}/u.test(m[s - 2] || '')) return;
    if (m[e] === '-' && /\p{L}/u.test(m[e + 1] || '')) return;
    // Inside code only long numbers go (5 digits or more: what the leftover scan would catch): ports, sizes and counts
    // are what the code is about.
    if (where(s) !== 'prose') { if (digits < 5) return; }
    else if (digits === 1) return;
    const prev = /([\p{L}][\p{L}\p{N}.+-]*)\.?[ \t]+$/u.exec(m.slice(Math.max(0, s - 30), s));
    if (prev && ((W.KEEP.has(fold(prev[1])) && !/^(?:visa|mastercard|amex|paypal|bizum|stripe)$/.test(fold(prev[1]))) || /^(v|ver|version|versión|release|build)$/i.test(prev[1]))) { add(st, s, e, 'KEEP', ''); return; }
    add(st, s, e, 'NUMBER', v);
  });
}

// ── propagation, numbering, output ─────────────────────────────────────────────────────────────────────
const root = (e) => (e.parent ? root(e.parent) : e);
function link(ctx) {
  // A one-word person or name links to the only longer one that contains it («Andrea» → «Andrea Villanueva»).
  const owners = new Map();
  for (const e of ctx.ents.values()) {
    if ((e.type !== 'PERSON' && e.type !== 'NAME') || e.toks.length < 2) continue;
    for (const tk of new Set(e.toks)) { if (!owners.has(tk)) owners.set(tk, []); owners.get(tk).push(e); }
  }
  for (const e of ctx.ents.values()) {
    if (e.toks.length !== 1 || (e.type !== 'PERSON' && e.type !== 'NAME')) continue;
    const o = owners.get(e.toks[0]);
    if (o && o.length === 1) e.parent = o[0];
  }
}
function propagate(states, ctx) {
  const full = new Map(), single = new Map();
  for (const e of ctx.ents.values()) {
    full.set(e.toks.join(' '), e);
    if (e.type === 'PERSON' || e.type === 'NAME') {
      for (const t of e.toks) {
        if (t.length < 3 || W.STOP.has(t) || W.CONNECT.has(t)) continue;
        // A word shared by two different entities belongs to neither (null), and stays null for a third one.
        const had = single.get(t);
        single.set(t, single.has(t) && (had === null || root(had) !== root(e)) ? null : e);
      }
    }
  }
  // Code itself too, for a name of two words or more (an identifier has no spaces): a name replaced in the user's
  // message is not left whole in the answer's code («print('Rodrigo Olazábal')» is a string, «Rodrigo Olazábal,612…»
  // in an untagged fence is text, and so on).
  for (const st of states) {
    const m = masked(st), T = tokens(m, whereOf(st)).filter((t) => !t.glued);
    for (let i = 0; i < T.length; i++) {
      let hit = null;
      for (let n = Math.min(6, T.length - i); n >= 1 && !hit; n--) {
        const seq = T.slice(i, i + n);
        if (seq.some((t, k) => k && !SPACES.test(m.slice(seq[k - 1].e, t.s)))) continue;
        if (n < 2 && seq[0].where === 'code') continue;
        const key = seq.map((t) => t.f).join(' ');
        const lower = seq.every((t) => t.cls === 'low');
        const amb = seq.some((t) => W.AMBIGUOUS.has(t.f) || W.STOP.has(t.f));
        let e = full.get(key) || (n === 1 ? single.get(key) : null);
        if (e && lower && amb) e = null;
        // «la Sagrada Familia» does not make every «familia» a name, nor «Revolución Francesa» every «francesa».
        if (e && lower && n === 1 && W.COMMON.has(key) && !W.FIRST_NAMES.has(key) && !W.SURNAMES.has(key)) e = null;
        if (e && n === 1 && W.STOP.has(key)) e = null;
        if (e) hit = [seq, e];
      }
      if (!hit) continue;
      const [seq, e] = hit;
      if (add(st, seq[0].s, seq[seq.length - 1].e, e.type, e.key, { ent: e })) i += seq.length - 1;
    }
  }
}
// Only what this file writes: its 18 types, numbered from 1 with at most six digits. «[CARD_4111111111111111]» or
// «[INC_123456789]» typed by someone is not one, and its digits are read like any others.
const PLACEHOLDER_IN = /\[(?:PERSON|ORG|PLACE|NAME|EMAIL|PHONE|ID|IBAN|CARD|ADDRESS|POSTCODE|URL|IP|DATE|AMOUNT|NUMBER|SECRET|PATH)_[1-9][0-9]{0,5}\]/g;
export function anonymize(input) {
  const list = Array.isArray(input) ? input : [input];
  const ctx = { ents: new Map() };
  const states = list.map((x) => state(plain(x)));
  // Text that already is a placeholder stays as it is: running the anonymizer twice changes nothing.
  for (const st of states) each(st, PLACEHOLDER_IN, (x) => add(st, x.index, x.index + x[0].length, 'KEEP', ''));
  for (const st of states) { urls(st); secrets(st); emails(st); ips(st); ibans(st); cards(st); ids(st); amounts(st); dates(st); phones(st); addresses(st); paths(st); }
  for (const st of states) names(st, ctx);
  link(ctx); propagate(states, ctx); link(ctx);
  for (const st of states) numbers(st);
  const num = new Map(), count = {};
  const out = states.map((st) => {
    let o = '', p = 0;
    for (const c of st.cl.sort((a, b) => a.s - b.s)) {
      o += st.t.slice(p, c.s); p = c.e;
      if (c.type === 'KEEP') { o += st.t.slice(c.s, c.e); continue; }
      const r = c.ent ? root(c.ent) : null, type = r ? r.type : c.type, id = r ? `${r.type}|${r.key}` : `${c.type}|${c.key}`;
      if (!num.has(id)) num.set(id, (count[type] = (count[type] || 0) + 1));
      o += `[${type}_${num.get(id)}]`;
    }
    return o + st.t.slice(p);
  });
  return Array.isArray(input) ? out : out[0];
}

// ── the safety net ─────────────────────────────────────────────────────────────────────────────────────
// What must never leave, whatever the passes above missed: an email, any word glued to an @ (a login, an address with
// its ending cut off, a package's version too), a link that is not a bare elffuss.com one, a home folder, five digits in a row, a known key's shape. The same patterns, byte for byte, are the
// server's last check (it refuses a body with a hit, 422), and tests/fixtures/leftover-patterns.json holds them for
// both sides' tests. `ci` runs case-insensitively without the u flag (Python: re.I | re.A), so [a-z] matches the same
// letters in both languages; `cs` is case-sensitive, so AKIA does not match «Asiático». Only this file's placeholders
// (PLACEHOLDER_IN) are blanked to spaces of the same length before either runs: «[CARD_4111111111111111]» is scanned.
export const LEFTOVER = {
  ci: String.raw`[a-z0-9._%+=-]@|[^ \t\r\n@]@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}|(?:https?|ftp)://(?!(?:[a-z0-9-]+\.)*elffuss\.com/?[.,;:!?)\]'"»”]*(?:[ \t\r\n<>]|$))|(?<![a-z0-9.-])www\.[a-z0-9-]+\.[a-z]{2,}|/(?:users|home)/[a-z0-9._-]|[a-z]:\\(?:users|documents and settings)\\`,
  cs: String.raw`[0-9]{5,}|(?<![A-Za-z0-9_-])(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|hf_[A-Za-z0-9]{30,}|npm_[A-Za-z0-9]{30,})|(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----`,
  placeholder: String.raw`\[(?:PERSON|ORG|PLACE|NAME|EMAIL|PHONE|ID|IBAN|CARD|ADDRESS|POSTCODE|URL|IP|DATE|AMOUNT|NUMBER|SECRET|PATH)_[1-9][0-9]{0,5}\]`,
};
const CI = new RegExp(LEFTOVER.ci, 'gi'), CS = new RegExp(LEFTOVER.cs, 'g'), PH = new RegExp(LEFTOVER.placeholder, 'g');
// The flags as compiled (tests/anonymize.mjs pins them: no u flag on ci, so it reads the letters Python does).
export const LEFTOVER_FLAGS = Object.freeze({ ci: CI.flags, cs: CS.flags });
const blank = (s) => s.replace(PH, (x) => ' '.repeat(x.length));
export function leftovers(text) {
  const m = blank(String(text)), out = [];
  for (const re of [CI, CS]) for (const x of m.matchAll(re)) out.push({ start: x.index, end: x.index + x[0].length });
  return out.sort((a, b) => a.start - b.start || a.end - b.end);
}
// Each hit's whole run of non-space characters becomes [REDACTED] (a placeholder next to it stays: it is blank in the
// text the runs are measured on). → { text, count }
export function redactLeftovers(text) {
  let s = String(text), count = 0;
  for (let round = 0; round < 4; round++) {
    const hits = leftovers(s);
    if (!hits.length) break;
    const m = blank(s), runs = [];
    const grow = (b) => { while (b < m.length && !/\s/.test(m[b])) b++; return b; };
    for (const h of hits) {
      const last = runs[runs.length - 1];
      if (last && h.start < last[1]) { if (h.end > last[1]) last[1] = grow(h.end); continue; }
      let a = h.start;
      while (a > 0 && !/\s/.test(m[a - 1])) a--;
      const b = grow(h.end);
      if (last && a <= last[1]) last[1] = Math.max(last[1], b); else runs.push([a, b]);
    }
    count += runs.length;
    let out = '', p = 0;
    for (const [a, b] of runs) { out += s.slice(p, a) + '[REDACTED]'; p = b; }
    s = out + s.slice(p);
  }
  return { text: s, count };
}
