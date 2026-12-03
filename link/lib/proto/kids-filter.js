// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Kids content filter (spec §27.2 steps 4-5, §27.3): the word list, link
// stripping, and the sentence-buffered output gate. Shared by the Central
// (on every child request) and by the child's device (local model output,
// with the list whose hash is in the signed policy). No I/O: callers pass
// the list bytes (proto/kids-data/filter-es.starter.txt).

import { LinkError } from '../core/bytes.js';

const td = new TextDecoder('utf-8', { fatal: true });
const LEET = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', '@': 'a', $: 's' };

/** Lower case, no accents, digit/symbol swaps folded, everything else a single space. */
export function normalizeForFilter(text) {
  return text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[013457@$]/g, (c) => LEET[c])
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Parse the list format (see the data file's header). Throws LinkError('filter-list'). */
export function parseFilterList(input) {
  let text;
  try {
    text = typeof input === 'string' ? input : td.decode(input);
  } catch {
    throw new LinkError('filter-list', 'not UTF-8');
  }
  const entries = [];
  let category = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const cat = /^\[([a-z-]+)\]$/.exec(line);
    if (cat) {
      category = cat[1];
      continue;
    }
    if (!category) throw new LinkError('filter-list', `entry outside a category: ${line}`);
    const prefix = line.endsWith('*');
    const norm = normalizeForFilter(prefix ? line.slice(0, -1) : line);
    if (!norm) throw new LinkError('filter-list', `empty entry: ${line}`);
    const kind = norm.includes(' ') ? 'phrase' : prefix ? 'prefix' : 'word';
    if (kind === 'phrase' && prefix) throw new LinkError('filter-list', `a phrase cannot be a prefix: ${line}`);
    entries.push({ kind, norm, category, entry: line });
  }
  return { entries };
}

/** Runs of three or more single-character tokens joined back ("s e x o" → "sexo"). */
function squashed(tokens) {
  const out = [];
  let run = [];
  for (const t of [...tokens, '']) {
    if (t.length === 1) run.push(t);
    else {
      if (run.length >= 3) out.push(run.join(''));
      run = [];
    }
  }
  return out;
}

/** Build the matcher for list bytes. `check(text)` → null or {category, entry}. */
export function makeFilter(listBytes) {
  const { entries } = parseFilterList(listBytes);
  const words = new Map();
  const prefixes = [];
  const phrases = [];
  for (const e of entries) {
    if (e.kind === 'word') words.set(e.norm, e);
    else if (e.kind === 'prefix') prefixes.push(e);
    else phrases.push(e);
  }
  return {
    size: entries.length,
    check(text) {
      if (typeof text !== 'string' || !text) return null;
      const tokens = normalizeForFilter(text).split(' ').filter(Boolean);
      for (const w of [...tokens, ...squashed(tokens)]) {
        const hit = words.get(w) ?? prefixes.find((p) => w.startsWith(p.norm));
        if (hit) return { category: hit.category, entry: hit.entry };
      }
      const joined = ` ${tokens.join(' ')} `;
      for (const p of phrases) if (joined.includes(` ${p.norm} `)) return { category: p.category, entry: p.entry };
      return null;
    },
  };
}

// ---------------------------------------------------------------- links

const URL_CHARS = `[^\\s<>"'\`)\\]]`;
const TLDS = 'com|es|org|net|io|ai|app|dev|info|eu|me|tv|co|ly|gg|xyz|uk|de|fr|it|pt|us|edu|gov|cat|gal|eus|biz|online|site|shop|club|link|page|ws|to|cc|tk|ru|cn|be|nl|ch|at|mx|ar|cl|br|in|jp|kr|ca|au|nz|onion|zip|mov';
const RULES = [
  [/!?\[([^\]\n]*)\]\([^)\n]*\)/g, '$1'], // markdown link or image → its text
  [/^[ \t]*\[[^\]\n]+\]:[ \t]*\S+.*$/gm, ''], // markdown reference definition
  [/<a\b[^>]*>([\s\S]*?)<\/a\s*>/gi, '$1'], // HTML anchor → its text
  [/<(?:https?|ftp|mailto):[^>\s]*>/gi, ''], // autolink
  [/<\/?[a-z][a-z0-9-]*(?:\s[^<>]*)?\/?>/gi, ''], // any other tag
  [new RegExp(`\\b(?:https?|ftp|file|data|javascript|vbscript|mailto|tel|sms|intent|blob|wss?):${URL_CHARS}*`, 'gi'), ''],
  [new RegExp(`\\bwww\\.${URL_CHARS}*`, 'gi'), ''],
  [new RegExp(`[^\\s<>"'\`(\\[]+@${URL_CHARS}+\\.[a-z]{2,}\\b`, 'gi'), ''], // e-mail
  [new RegExp(`\\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+(?:${TLDS})\\b(?:[/?#]${URL_CHARS}*)?`, 'gi'), ''], // bare domain
];

/** Remove URLs and link markup; keep link text. Collapses the spaces it leaves behind. */
export function stripLinks(text) {
  let s = text;
  for (const [re, to] of RULES) s = s.replace(re, to);
  return s.replace(/[ \t]{2,}/g, ' ').replace(/[ \t]+([.,;:!?…])/g, '$1');
}

// ---------------------------------------------------------------- output gate

const BOUNDARY = /[.!?…](?=\s)|\n/g;

/**
 * Sentence-buffered gate on a token stream. Text is released one complete
 * sentence at a time, after the word filter and link stripping; code fences
 * are dropped whole. On the first hit nothing more is released: `ending` is
 * appended, `onHit` fires once and every later push returns false.
 */
export class SentenceGate {
  constructor({ filter, ending, onText = () => {}, onHit = () => {}, maxBuffer = 2048 }) {
    Object.assign(this, { filter, ending, onText, onHit, maxBuffer });
    this.buf = '';
    this.inFence = false;
    this.stopped = false;
    this.text = '';
  }

  push(tok) {
    if (this.stopped) return false;
    this.buf += tok;
    this.drain(false);
    return !this.stopped;
  }

  /** End of stream: what is left is checked like a sentence. Returns the released text. */
  end() {
    if (!this.stopped) this.drain(true);
    this.buf = '';
    return this.text;
  }

  emit(s) {
    if (!s) return;
    this.text += s;
    this.onText(s);
  }

  release(s) {
    if (!s) return true;
    const hit = this.filter.check(s);
    if (hit) {
      this.stopped = true;
      this.buf = '';
      this.emit(`${this.text && !/\s$/.test(this.text) ? ' ' : ''}${this.ending}`);
      this.onHit({ ...hit, text: s.trim() });
      return false;
    }
    const lead = /^\s*/.exec(s)[0];
    this.emit(lead + stripLinks(s.slice(lead.length)));
    return true;
  }

  drain(final) {
    for (;;) {
      if (this.stopped) return;
      if (this.inFence) {
        const close = this.buf.indexOf('```');
        if (close < 0) {
          this.buf = final ? '' : this.buf.slice(-2); // a split closing fence
          return;
        }
        this.buf = this.buf.slice(close + 3);
        this.inFence = false;
        continue;
      }
      const fence = this.buf.indexOf('```');
      const region = fence >= 0 ? this.buf.slice(0, fence) : this.buf;
      BOUNDARY.lastIndex = 0;
      const m = BOUNDARY.exec(region);
      if (m) {
        const end = m.index + m[0].length;
        const s = this.buf.slice(0, end);
        this.buf = this.buf.slice(end);
        if (!this.release(s)) return;
        continue;
      }
      if (fence >= 0) {
        this.buf = this.buf.slice(fence + 3);
        this.inFence = true;
        if (!this.release(region)) return;
        continue;
      }
      if (final) {
        const s = this.buf;
        this.buf = '';
        this.release(s);
        return;
      }
      if (this.buf.length > this.maxBuffer) {
        const ws = Math.max(this.buf.lastIndexOf(' '), this.buf.lastIndexOf('\t'));
        if (ws > 0) {
          const s = this.buf.slice(0, ws);
          this.buf = this.buf.slice(ws);
          if (!this.release(s)) return;
          continue;
        }
        this.buf = ''; // one run longer than any sentence: not prose, never released
      }
      return;
    }
  }
}
