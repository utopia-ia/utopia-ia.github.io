// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
// What conversation feedback sends (schema v1), built from the chat as stored in this browser (store.js), never from
// the page. Pure, with no imports: feedback.js hands it the anonymizer (anonymize.js), and the tests run it in Node.
//
//   toEntries(record)       the chat's messages as they would be sent, before anonymizing: user and assistant texts,
//                           a tool step as «[tool: web.search]», an attachment as one «[attached …]» line
//   buildPayload(record, { action, ratedIndex, expect, build, model, lang }, anon)
//                           → { payload, body, bytes, cut }; `body` is the exact request body (2-space JSON) and what
//                           the preview shows, character for character. Throws when anything is off: nothing is sent.
//   validatePayload(p)      → null, or the first reason it would be refused (the server checks the same)
//   markParts(body)         → [{ text, mark }] whose texts join into `body`: the placeholders, for the preview
//
// Read from a message: its role, content, meta, note, stopped, the kind of each attachment, the name of a tool it called
// or closed on (closedOn) and whether it was made from a picture (fromAttach). Never read: the chat's id, title, times,
// memory ids; an attachment's name, type, id, words or anything taken from it (context, or an answer made of it); a
// tool's arguments or result, also when a turn closed on it; the reasoning; the speed; anything about the browser.

export const CAPS = Object.freeze({
  bodyBytes: 262_144,       // the request body, exact UTF-8 bytes (= the server's and nginx's limit)
  messages: 400,            // entries in `messages`, gaps included
  text: 60_000,             // one entry's text after anonymizing (the server takes up to 65,536)
  textMax: 65_536,          // the schema's maxLength, in code points
  rawText: 50_000,          // one text before anonymizing: longer ones keep their first 40,000 and last 10,000
  rawTotal: 400_000,        // all texts before anonymizing
});
const KEYS = ['v', 'action', 'rated', 'app', 'build', 'model', 'lang', 'anonymizer', 'cut', 'messages'];
const ACTIONS = ['like', 'dislike', 'report'];
const ROLES = ['user', 'assistant', 'tool', 'gap'];
const ENDS = ['stopped', 'cut', 'cutTool', 'stalled', 'noAnswer'];
const NOTES = ['cut', 'cutTool', 'stalled', 'noAnswer'];
const TOOL_NAME = /^[a-z]{1,20}\.[a-z]{1,20}$/;
const TOOL_TEXT = /^\[tool(?:: [a-z]{1,20}\.[a-z]{1,20})?\]$/;
const GAP_TEXT = /^\[[1-9][0-9]{0,2} messages? left out\]$/;
const BUILD = /^[0-9A-Za-z._-]{1,40}$/;
const MODEL = /^[a-z0-9][a-z0-9.-]{0,47}$/;
const VERSION = /^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$/;
const ATTACHED = { image: '[attached image]', audio: '[attached audio]', video: '[attached video]' };   // anything else: a file
const CUT = '\n[cut]\n';
// What stands for an answer that is not the model's own words: the chat's description of a picture, and what a tool
// returned when a turn closed on it (chat.js marks both).
export const PICTURE_LEFT_OUT = '[picture description left out]';
export const TOOL_ANSWER_LEFT_OUT = '[answer taken from a tool result, left out]';
// A line the chat writes about a picture it looked at (media-tools.js describedLine: «[img-k3p9] What it shows: … ·
// Visible text: "…"»): never sent, from any answer. The text read in the picture keeps its line breaks inside the
// quotes, so the description runs to the quote that ends a line («"» or «»»), or to the end when there is none. The text
// read at full resolution (media-tools.js textBlock: «[img-k3p9] Text read in the picture…:» and its Markdown) runs to
// its end line («[end of the text of img-k3p9]»), or to the end when an answer cut it before.
const DESCRIBED = /^\[(?:img|vid|aud|doc)-[a-z2-9]{4}\] (?:(?:Text read|Texto leído)[^\n]*(?:\n(?!\[(?:end of the text of|fin del texto de) img-[a-z2-9]{4}\])[^\n]*)*(?:\n\[(?:end of the text of|fin del texto de) img-[a-z2-9]{4}\])?|[^\n]*?(?:Visible text|Texto visible)[^\n]*?(?:: "|: «)(?:[\s\S]*?["»](?=[ \t]*$)|[\s\S]*)|[^\n]*)/gm;
const TYPES = 'PERSON|ORG|PLACE|NAME|EMAIL|PHONE|ID|IBAN|CARD|ADDRESS|POSTCODE|URL|IP|DATE|AMOUNT|NUMBER|SECRET|PATH';
// What never splits when a text is shortened, and what the preview marks.
const MARK = new RegExp(`\\[(?:(?:${TYPES})_[1-9][0-9]{0,5}|REDACTED|cut|attached (?:image|audio|video|file)|tool(?:: [a-z]{1,20}\\.[a-z]{1,20})?|[1-9][0-9]{0,2} messages? left out|picture description left out|answer taken from a tool result, left out)\\]`, 'g');
// The leftover scan, the same patterns as anonymize.js LEFTOVER and the server (tests/fixtures/leftover-patterns.json;
// tests/feedback-payload.mjs checks they are identical): a payload with a hit is never sent. Compiled on first use: this
// module loads with the chat, and an engine without lookbehind fails only when feedback is sent, never at the start.
// Only the anonymizer's own placeholders are blanked first («[CARD_4111111111111111]» typed by someone is scanned).
export const LEFTOVER_PATTERNS = Object.freeze({
  ci: String.raw`[a-z0-9._%+=-]@|[^ \t\r\n@]@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}|(?:https?|ftp)://(?!(?:[a-z0-9-]+\.)*elffuss\.com/?[.,;:!?)\]'"»”]*(?:[ \t\r\n<>]|$))|(?<![a-z0-9.-])www\.[a-z0-9-]+\.[a-z]{2,}|/(?:users|home)/[a-z0-9._-]|[a-z]:\\(?:users|documents and settings)\\`,
  cs: String.raw`[0-9]{5,}|(?<![A-Za-z0-9_-])(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|hf_[A-Za-z0-9]{30,}|npm_[A-Za-z0-9]{30,})|(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----`,
  placeholder: String.raw`\[(?:PERSON|ORG|PLACE|NAME|EMAIL|PHONE|ID|IBAN|CARD|ADDRESS|POSTCODE|URL|IP|DATE|AMOUNT|NUMBER|SECRET|PATH)_[1-9][0-9]{0,5}\]`,
});
const PLACEHOLDER = new RegExp(LEFTOVER_PATTERNS.placeholder, 'g');
let leftoverRes = null;
const compileLeftover = () => (leftoverRes ??= [new RegExp(LEFTOVER_PATTERNS.ci, 'i'), new RegExp(LEFTOVER_PATTERNS.cs)]);
// The flags as compiled (tests/feedback-payload.mjs pins them: no u flag on ci, as in Python's re.I | re.A).
export const leftoverFlags = () => { const [ci, cs] = compileLeftover(); return { ci: ci.flags, cs: cs.flags }; };
const hasLeftover = (s) => {
  compileLeftover();
  const m = s.replace(PLACEHOLDER, (x) => ' '.repeat(x.length));
  return leftoverRes[0].test(m) || leftoverRes[1].test(m);
};

// ---------- Text ----------
const REPLACEMENT = String.fromCharCode(0xFFFD);
const isHigh = (c) => c >= 0xD800 && c <= 0xDBFF;
const isLow = (c) => c >= 0xDC00 && c <= 0xDFFF;
// What looks the same is sent the same way, as anonymize.js reads it (its plain(); tests/feedback-payload.mjs checks
// they agree): NFKC except for º and ª («６１２», «＠» become 612 and @), no characters that print nothing (a soft
// hyphen, joiners, direction marks), every digit an ASCII one («٦١٢» → 612). Compiled on first use, like the scan.
let plainRes = null;
function plainText(s) {
  plainRes ??= { inv: new RegExp('[\\p{Cf}\\u034F\\u115F\\u1160\\u17B4\\u17B5\\u180B-\\u180F\\u3164\\uFFA0]', 'gu'), nd: new RegExp('\\p{Nd}', 'u'), digits: new RegExp('(?![0-9])\\p{Nd}', 'gu') };
  // Decimal digits come in runs of ten, 0 to 9 (Unicode's rule); two runs can sit side by side, hence the remainder.
  const digit = (d) => { const c = d.codePointAt(0); let z = c; while (plainRes.nd.test(String.fromCodePoint(z - 1))) z--; return String((c - z) % 10); };
  return s.normalize('NFC').replace(/[^\u00AA\u00BA]+/g, (r) => r.normalize('NFKC')).replace(plainRes.inv, '').replace(plainRes.digits, digit);
}
// Then C0 controls other than tab, line feed and carriage return, and DEL, become a space; a lone surrogate U+FFFD.
export function cleanText(v) {
  const s = plainText(String(v ?? ''));
  let out = '', from = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    let put = null;
    if ((c < 0x20 && c !== 9 && c !== 10 && c !== 13) || c === 0x7F) put = ' ';
    else if (isHigh(c)) { if (isLow(s.charCodeAt(i + 1))) { i++; continue; } put = REPLACEMENT; }
    else if (isLow(c)) put = REPLACEMENT;
    if (put === null) continue;
    out += s.slice(from, i) + put;
    from = i + 1;
  }
  return from ? out + s.slice(from) : s;
}
// A C0 control (not tab, line feed, carriage return), DEL or a lone surrogate.
function badChar(s) {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if ((c < 0x20 && c !== 9 && c !== 10 && c !== 13) || c === 0x7F) return 'control';
    if (isHigh(c)) { if (isLow(s.charCodeAt(i + 1))) { i++; continue; } return 'surrogate'; }
    if (isLow(c)) return 'surrogate';
  }
  return null;
}
export function utf8Bytes(s) {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (isHigh(c) && isLow(s.charCodeAt(i + 1))) { n += 4; i++; }
    else n += 3;
  }
  return n;
}
const codePoints = (s) => { let n = s.length; for (let i = 0; i < s.length - 1; i++) if (isHigh(s.charCodeAt(i)) && isLow(s.charCodeAt(i + 1))) { n--; i++; } return n; };
const isSpace = (ch) => ch === ' ' || ch === '\n' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v' || (ch > '\x7f' && /\s/.test(ch));

// Where a text is cut to keep its first `head` and its last `tail` characters: at a space when there is one within 200
// characters (the head ends before it, the tail starts after it), never inside a placeholder or a surrogate pair.
// → [a, b]: the head is text[0, a), the tail text[b, end).
function cutPoints(text, head, tail) {
  let a = Math.min(head, text.length), b = Math.max(text.length - tail, 0);
  for (let k = a; k >= Math.max(0, a - 200); k--) if (isSpace(text[k])) { a = k; break; }
  for (let k = b - 1; k < Math.min(text.length, b + 200); k++) if (k >= 0 && isSpace(text[k])) { b = k + 1; break; }
  for (const x of text.matchAll(MARK)) {
    const s = x.index, e = s + x[0].length;
    if (s < a && a < e) a = s;
    if (s < b && b < e) b = e;
  }
  if (a > 0 && isHigh(text.charCodeAt(a - 1)) && isLow(text.charCodeAt(a))) a--;
  if (b > 0 && isHigh(text.charCodeAt(b - 1)) && isLow(text.charCodeAt(b))) b++;
  return [a, b];
}
// Where the kept end of a raw text cut at `b` starts, and the code fence it starts in (md.js's fences, which anonymize.js
// reads the same way): its tag, or null outside one. Each end is anonymized as a text of its own, so an end that starts
// inside a fence is read with that fence's opening line before it (taken off again after), or the fence's closing line
// would open a new one and everything after it would count as code, its names left as they are. Inside a fence, or on
// the line that opens one, the end starts at the next line.
const FENCE_OPEN = /^\s*```\s*([\w+-]*)\s*$/, FENCE_CLOSE = /^\s*```\s*$/;
function keptEnd(text, b) {
  let open = null, off = 0;
  const step = (line) => { if (open === null) { const f = FENCE_OPEN.exec(line); if (f) open = f[1]; } else if (FENCE_CLOSE.test(line)) open = null; };
  while (off < b) {
    let nl = text.indexOf('\n', off); if (nl < 0) nl = text.length;
    const line = text.slice(off, nl);
    if (b <= nl) {
      if (open === null && !FENCE_OPEN.test(line)) return { b, fence: null };
      step(line);
      return { b: Math.min(nl + 1, text.length), fence: open };
    }
    step(line);
    off = nl + 1;
  }
  return { b, fence: open };
}
// The text shortened with «[cut]» between its two ends, or null when that would not make it shorter. A cut can leave
// half of something the leftover scan catches (half an elffuss.com address): each end is redacted again.
function shorten(text, head, tail, redact) {
  const [a, b] = cutPoints(text, head, tail);
  if (a >= b) return null;
  const out = redact(text.slice(0, a)) + CUT + redact(text.slice(b));
  return out.length < text.length ? out : null;
}

// ---------- From the stored chat to entries ----------
// `rated`: the index of the rated answer in record.messages (null for a report).
export function toEntries(record, { rated = null } = {}) {
  const out = [];
  const msgs = Array.isArray(record?.messages) ? record.messages : [];
  const toolText = (name) => (TOOL_NAME.test(name) ? `[tool: ${name}]` : '[tool]');
  msgs.forEach((m, src) => {
    // A tool's result and a call the chat answered itself (meta 'result'): never sent.
    if (!m || typeof m !== 'object' || m.meta) return;
    if (m.role === 'user') {
      const attach = Array.isArray(m.attach) ? m.attach.map((a) => ATTACHED[a?.kind] || '[attached file]') : [];
      out.push({ role: 'user', raw: cleanText(m.content), attach, src });
    } else if (m.role === 'assistant') {
      if (m.call) { out.push({ role: 'tool', text: toolText(String(m.call.tool ?? '')), src }); return; }
      const end = NOTES.includes(m.note) ? m.note : m.stopped ? 'stopped' : null;
      const answer = (e) => out.push(end ? { ...e, end } : e);
      // A turn that closed on what a tool returned (chat.js closedOn: memory.save's «Guardado; se parece a «…»», which
      // quotes a fact from any chat; the names of the saved apps; an app's whole HTML): the tool's words, never sent. A
      // tool step, or, when it is the answer being rated, a fixed line in its place.
      if (m.closedOn) {
        if (src === rated) answer({ role: 'assistant', text: TOOL_ANSWER_LEFT_OUT, src });
        else out.push({ role: 'tool', text: toolText(String(m.closedOn)), src });
        return;
      }
      // An answer the chat made of a picture's description (chat.js fromAttach: a picture sent alone, and the model wrote
      // only a call): the caption and the text read in the picture are the attachment's.
      if (m.fromAttach) { answer({ role: 'assistant', text: PICTURE_LEFT_OUT, src }); return; }
      // Any line shaped like the chat's description of a picture, in any answer.
      answer({ role: 'assistant', raw: cleanText(m.content).replace(DESCRIBED, PICTURE_LEFT_OUT), src });
    }
  });
  return out;
}

// One entry as JSON.stringify(payload, null, 2) writes it inside `messages`, for measuring without writing it all.
const fragment = (e) => `    {\n      "role": ${JSON.stringify(e.role)},\n      "text": ${JSON.stringify(e.text)}${e.end ? `,\n      "end": ${JSON.stringify(e.end)}` : ''}\n    }`;
const gapText = (n) => `[${n} message${n === 1 ? '' : 's'} left out]`;

// ---------- The payload ----------
// Sends the whole conversation whenever it fits; otherwise cuts it the same way every time (spec v1, 2.3):
//   0. what is protected: for a rating, the rated answer and its turn (from the user's message that opened it); for a
//      report, the last turn; the chat's first message is dropped last
//   1. a raw text over 50,000 characters keeps its first 40,000 and last 10,000 (two items for the anonymizer); over
//      400,000 in all, entries are dropped in the order of step 5
//   2. one anonymizer run over every kept text (one numbering), the leftover redaction, then the attachment lines
//   3. an entry over 60,000 characters keeps 40,000 + 10,000
//   4. entries outside the protected turn over 2,000 characters keep 1,500 + 500, longest first, until the bytes fit
//   5. entries outside it are dropped one by one until both caps hold: for a rating, those after the answer from the
//      last one back, then those before the turn from the oldest, the first message last; for a report, those before
//      the last turn from the oldest, the first message last. Each run of dropped ones becomes one «gap» entry
//   6. if the protected turn alone does not fit, its entries keep 6,000 + 2,000, then 2,000 + 1,000, largest first
export function buildPayload(record, { action, ratedIndex = null, expect = null, build = 'dev', model = null, lang = 'en' } = {}, anon) {
  if (!ACTIONS.includes(action)) throw new Error('action');
  if (!anon || typeof anon.anonymize !== 'function' || typeof anon.redactLeftovers !== 'function') throw new Error('anonymizer');
  const redact = (s) => anon.redactLeftovers(s).text;
  const items = toEntries(record, { rated: action === 'report' ? null : ratedIndex }).map((e, i) => ({ ...e, i, dropped: false, shortened: false }));
  if (!items.length) throw new Error('empty');
  let r = -1;
  if (action !== 'report') {
    const m = record.messages[ratedIndex];
    if (!Number.isInteger(ratedIndex) || !m || m.role !== 'assistant' || m.call || m.meta || !String(m.content ?? '').trim()) throw new Error('rated');
    if (expect && (expect.role !== m.role || expect.content !== m.content)) throw new Error('rated');
    r = items.findIndex((e) => e.src === ratedIndex);
    if (r < 0 || items[r].role !== 'assistant') throw new Error('rated');
  }
  // 0. The protected turn [p0, p1], and the order things are dropped in.
  const lastUser = (i) => { for (let k = i; k >= 0; k--) if (items[k].role === 'user') return k; return -1; };
  const p1 = action === 'report' ? items.length - 1 : r;
  const opener = lastUser(p1);
  const p0 = opener >= 0 ? opener : action === 'report' ? 0 : r;
  for (const it of items) it.prot = it.i >= p0 && it.i <= p1;
  const first = items.findIndex((e) => e.role === 'user');
  const order = [];
  for (let i = items.length - 1; i > p1; i--) order.push(i);
  for (let i = 0; i < p0; i++) if (i !== first) order.push(i);
  if (first >= 0 && first < p0) order.push(first);

  // 1. Raw guard.
  for (const it of items) {
    if (it.raw == null) continue;
    if (it.raw.length > CAPS.rawText) {
      const [a, b0] = cutPoints(it.raw, 40_000, 10_000), { b, fence } = keptEnd(it.raw, b0);
      it.pieces = [it.raw.slice(0, a), it.raw.slice(b)];
      it.fence = fence === null ? '' : '```' + fence + '\n';
      it.shortened = true;
    } else it.pieces = [it.raw];
  }
  const rawTotal = () => items.reduce((n, it) => n + (it.dropped || !it.pieces ? 0 : it.pieces[0].length + (it.pieces[1]?.length || 0)), 0);
  for (const i of order) { if (rawTotal() <= CAPS.rawTotal) break; items[i].dropped = true; }

  // 2. Anonymize every kept text at once, then the leftover redaction, then the attachment lines.
  const kept = items.filter((it) => !it.dropped && it.pieces);
  const flat = kept.flatMap((it) => it.pieces.map((p, j) => (j && it.fence ? it.fence + p : p)));
  const done = flat.length ? anon.anonymize(flat) : [];
  if (!Array.isArray(done) || done.length !== flat.length) throw new Error('anonymizer');
  let k = 0;
  // The fence line put before a kept end comes back as it went (fence lines are code): taken off again.
  const unfence = (it, j, s) => {
    if (!j || !it.fence) return s;
    if (!s.startsWith(it.fence)) throw new Error('fence');
    return s.slice(it.fence.length);
  };
  for (const it of kept) {
    const text = it.pieces.map((_, j) => redact(unfence(it, j, String(done[k++])))).join(CUT);
    it.text = it.role === 'user' && it.attach.length ? it.attach.join('\n') + (text ? '\n' + text : '') : text;
  }
  const setText = (it, text) => { if (text == null) return false; it.text = text; it.shortened = true; it.fb = null; return true; };

  // 3. No entry over 60,000 characters.
  for (const it of items) if (!it.dropped && it.text.length > CAPS.text) setText(it, shorten(it.text, 40_000, 10_000, redact));

  // Measuring: the view the payload would have now (gaps included), its rated index, its counts and its exact bytes:
  // the head as JSON.stringify writes it with an empty `messages`, plus each entry's own text (kept per entry until it
  // changes), plus the separators. A long chat is measured once per step without writing it all out each time.
  const meta = {
    build: typeof build === 'string' && BUILD.test(build) ? build : 'dev',
    model: typeof model === 'string' && MODEL.test(model) ? model : null,
    lang: lang === 'es' ? 'es' : 'en',
    anonymizer: String(anon.VERSION ?? ''),
  };
  const fb = (e) => (e.fb ??= utf8Bytes(fragment(e)));
  const view = () => {
    const entries = []; let ratedAt = null, run = 0, dropped = 0, shortened = 0, frag = 0;
    const flush = () => { while (run > 0) { const n = Math.min(run, 999), g = { role: 'gap', text: gapText(n) }; entries.push(g); frag += fb(g); run -= n; } };
    for (const it of items) {
      if (it.dropped) { run++; dropped++; continue; }
      flush();
      if (it.i === r) ratedAt = entries.length;
      if (it.shortened) shortened++;
      entries.push(it); frag += fb(it);
    }
    flush();
    const head = { v: 1, action, rated: action === 'report' ? null : ratedAt, app: 'chat', ...meta, cut: { dropped, shortened }, messages: [] };
    const bytes = utf8Bytes(JSON.stringify(head, null, 2)) + 4 + frag + 2 * (entries.length - 1);
    return { entries, ratedAt, dropped, shortened, bytes };
  };
  const fits = (v = view()) => v.entries.length <= CAPS.messages && v.bytes <= CAPS.bodyBytes;

  // 4. Shorten what is outside the protected turn, longest first, until the bytes fit (shortening never helps the count
  // of entries: that is step 5's).
  if (!fits()) {
    const cands = items.filter((it) => !it.dropped && !it.prot && it.role !== 'tool' && it.text.length > 2000).sort((a, b) => b.text.length - a.text.length || a.i - b.i);
    for (const it of cands) { if (view().bytes <= CAPS.bodyBytes) break; setText(it, shorten(it.text, 1500, 500, redact)); }
  }
  // 5. Drop what is outside it, one at a time.
  for (const i of order) { if (fits()) break; items[i].dropped = true; }
  // 6. Shorten the protected turn itself, largest first.
  for (const [h, t] of [[6000, 2000], [2000, 1000]]) {
    if (fits()) break;
    const cands = items.filter((it) => !it.dropped && it.prot && it.role !== 'tool' && it.text.length > h + t).sort((a, b) => b.text.length - a.text.length || a.i - b.i);
    for (const it of cands) { if (fits()) break; setText(it, shorten(it.text, h, t, redact)); }
  }
  const v = view();
  if (!fits(v)) throw new Error('too-big');

  // 7. The payload, in the schema's key order; each message role, text, then end.
  const payload = {
    v: 1, action, rated: action === 'report' ? null : v.ratedAt, app: 'chat', build: meta.build, model: meta.model, lang: meta.lang,
    anonymizer: meta.anonymizer, cut: { dropped: v.dropped, shortened: v.shortened },
    messages: v.entries.map((e) => (e.end ? { role: e.role, text: e.text, end: e.end } : { role: e.role, text: e.text })),
  };
  const body = JSON.stringify(payload, null, 2);
  const bytes = utf8Bytes(body);
  const bad = validatePayload(payload);
  if (bad) throw new Error('invalid: ' + bad);
  if (bytes !== v.bytes) throw new Error('measure');
  return { payload, body, bytes, cut: payload.cut };
}

// ---------- Validation (the server checks the same: elffuss-claw server/serve.py, _feedback_handle) ----------
const plain = (o) => o !== null && typeof o === 'object' && !Array.isArray(o) && Object.getPrototypeOf(o) === Object.prototype;
const int = (x, lo, hi) => typeof x === 'number' && Number.isInteger(x) && x >= lo && x <= hi;
const sameKeys = (o, keys) => { const k = Object.keys(o); return k.length === keys.length && keys.every((x) => Object.hasOwn(o, x)); };
export function validatePayload(p) {
  if (!plain(p)) return 'object';
  if (!sameKeys(p, KEYS)) return 'keys';
  if (p.v !== 1 || typeof p.v !== 'number') return 'v';
  if (!ACTIONS.includes(p.action)) return 'action';
  if (p.app !== 'chat') return 'app';
  if (typeof p.build !== 'string' || !BUILD.test(p.build)) return 'build';
  if (p.model !== null && (typeof p.model !== 'string' || !MODEL.test(p.model))) return 'model';
  if (p.lang !== 'en' && p.lang !== 'es') return 'lang';
  if (typeof p.anonymizer !== 'string' || !VERSION.test(p.anonymizer)) return 'anonymizer';
  if (!plain(p.cut) || !sameKeys(p.cut, ['dropped', 'shortened']) || !int(p.cut.dropped, 0, 100_000) || !int(p.cut.shortened, 0, 400)) return 'cut';
  if (!Array.isArray(p.messages) || p.messages.length < 1 || p.messages.length > CAPS.messages) return 'messages';
  for (const m of p.messages) {
    if (!plain(m) || !Object.hasOwn(m, 'role') || !Object.hasOwn(m, 'text') || Object.keys(m).some((k) => !['role', 'text', 'end'].includes(k))) return 'message';
    if (!ROLES.includes(m.role)) return 'role';
    if (typeof m.text !== 'string' || codePoints(m.text) > CAPS.textMax) return 'text';
    if (Object.hasOwn(m, 'end') && (m.role !== 'assistant' || !ENDS.includes(m.end))) return 'end';
    const bad = badChar(m.text);
    if (bad) return bad;
    if (m.role === 'tool' && !TOOL_TEXT.test(m.text)) return 'tool';
    if (m.role === 'gap' && !GAP_TEXT.test(m.text)) return 'gap';
    if ((m.role === 'user' || m.role === 'assistant') && hasLeftover(m.text)) return 'leftover';
  }
  if (p.action === 'report') { if (p.rated !== null) return 'rated'; }
  else if (!int(p.rated, 0, 399) || p.rated >= p.messages.length || p.messages[p.rated].role !== 'assistant') return 'rated';
  if (utf8Bytes(JSON.stringify(p, null, 2)) > CAPS.bodyBytes) return 'size';
  return null;
}

// ---------- The preview ----------
export function markParts(body) {
  const s = String(body), out = [];
  let p = 0;
  for (const x of s.matchAll(MARK)) {
    if (x.index > p) out.push({ text: s.slice(p, x.index), mark: false });
    out.push({ text: x[0], mark: true });
    p = x.index + x[0].length;
  }
  if (p < s.length) out.push({ text: s.slice(p), mark: false });
  return out;
}
