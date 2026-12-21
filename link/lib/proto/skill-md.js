// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Instruction skills from outside, as in Claw (spec 001 contracts/skills.md §Instruction skills): what the Central
// does with a SKILL.md text that the catalog frame (pages/central/skill-catalog.html) read from GitHub. Pure: no
// fetch, no DOM. The catalog's sources, the link resolver and the front-matter reader are Claw's
// (elffuss-claw web/js/skills.js: DEFAULT_SOURCES, resolverUrlSkill, parseSkill), copied with their behaviour; what
// is new is the check below, which refuses instead of cutting: a cut instruction can mean something else.

/** Claw's catalog list, with Claw's labels (DEFAULT_SOURCES). */
export const CATALOG_SOURCES = Object.freeze([
  { repo: 'KikoCis/elffuss-claw-skills', label: 'Elffuss · Skills que funcionan en Claw (3D·Excel·web·juegos)' },
  { repo: 'bbgnsurftech/claude-skills-collection', label: 'Comunidad · Mega-colección (1000+ skills)' },
  { repo: 'anthropics/skills', label: 'Anthropic · Agent Skills (oficial)' },
  { repo: 'anthropics/claude-plugins-official', label: 'Anthropic · Plugins oficiales' },
  { repo: 'earthtojake/text-to-cad', label: 'Text-to-CAD · CAD/STEP/DXF (Python, solo referencia)' },
  { repo: 'scottstts/Threejs-Awesome-Graphics-Agent-Skills', label: '3D en el navegador · Three.js (funciona en Claw)' },
].map(Object.freeze));

export const MAX_NAME = 40;
export const MAX_DESCRIPTION = 200;
export const MAX_BODY = 12_000; // Claw's MAX_SKILL
/** What the catalog frame may hand back for one SKILL.md (front matter and body, before the checks). */
export const MAX_TEXT = 16 * 1024;
export const MAX_LIST = 500;

const NAME = /^[\p{L}\p{N}][\p{L}\p{N} -]*$/u;
// A segment of a repo or branch name is never «.» or «..»: fetch would resolve it and read another place of GitHub
// while the sheet says the name as typed (78's review, 2026-12-19). The catalog frame checks the same.
const SEGMENT = /^[\w.-]{1,100}$/;
const segment = (x) => SEGMENT.test(x) && x !== '.' && x !== '..';
/** owner/repo: two segments. */
export const isRepo = (r) => typeof r === 'string' && r.length <= 201 && r.split('/').length === 2 && r.split('/').every(segment);
/** A branch: one or more segments, 100 characters at most. */
export const isBranch = (b) => typeof b === 'string' && b.length <= 100 && b.split('/').every(segment);
/** A path in a repo that names a SKILL.md: no `..`, no leading slash, no empty or dot segment. */
export function skillPath(p) {
  if (typeof p !== 'string' || p.length > 300 || !/(^|\/)SKILL\.md$/i.test(p)) return false;
  return p.split('/').every((s) => s && s !== '.' && s !== '..' && /^[\w.@ +-]+$/.test(s));
}

/** owner/repo from «owner/repo» or a github.com URL (Claw's addSource), or null. */
export function normalizeRepo(s) {
  const repo = String(s ?? '').trim().replace(/^https?:\/\/(www\.)?github\.com\//, '').replace(/\.git$/, '').replace(/\/$/, '');
  return isRepo(repo) ? repo : null;
}

/**
 * A link to a skill (Claw's resolverUrlSkill): GitHub (the repo, a folder, the SKILL.md or its raw file) and the
 * catalogs that point at a GitHub repo (skills.sh, ui-skills.com). Returns { repo, branch?, path?, name? } or null.
 */
export function resolveSkillUrl(url) {
  let u;
  try {
    u = new URL(String(url || '').trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:') return null;
  const p = u.pathname.split('/').filter(Boolean).map((s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return '\0';
    }
  });
  const host = u.hostname.replace(/^www\./, '');
  const ok = (r) => (isRepo(r.repo) && (!r.branch || isBranch(r.branch)) && (!r.path || skillPath(r.path)) ? r : null);
  if (host === 'raw.githubusercontent.com' && p.length >= 4 && /SKILL\.md$/i.test(p.at(-1))) {
    return ok({ repo: `${p[0]}/${p[1]}`, branch: p[2], path: p.slice(3).join('/') });
  }
  if (host === 'github.com' && p.length >= 2) {
    const repo = `${p[0]}/${p[1].replace(/\.git$/, '')}`;
    if ((p[2] === 'blob' || p[2] === 'tree') && p.length >= 5) {
      let path = p.slice(4).join('/');
      if (!/SKILL\.md$/i.test(path)) path += '/SKILL.md';
      return ok({ repo, branch: p[3], path });
    }
    return ok({ repo });
  }
  if (host === 'skills.sh' && p.length >= 2) return ok({ repo: `${p[0]}/${p[1]}`, name: p[2] || null });
  if (host === 'ui-skills.com' && p[0] === 'skills' && p.length >= 3) return ok({ repo: `${p[1]}/${p[2]}`, name: p[3] || null });
  return null;
}

/** SKILL.md → { name, description, body } (Claw's parseSkill, with CR LF read as LF and YAML's folded description). */
export function parseSkillMd(md, fallbackName = 'skill') {
  const text = String(md).replace(/\r\n?/g, '\n');
  const fm = text.match(/^---\n([\s\S]*?)\n---/);
  const meta = fm?.[1] || '';
  const name = meta.match(/^name:\s*(.+)$/m)?.[1]?.trim().replace(/^(["'])(.*)\1$/, '$2') || fallbackName;
  // the description's line and the indented lines under it (a YAML block, `>` or `|`, starts on the next line)
  const lines = meta.split('\n');
  const at = lines.findIndex((l) => /^description:/.test(l));
  let description = '';
  if (at >= 0) {
    const first = lines[at].replace(/^description:\s*/, '');
    const more = [];
    for (let k = at + 1; k < lines.length && /^\s+\S/.test(lines[k]); k++) more.push(lines[k].trim());
    description = [/^[>|][-+]?$/.test(first) ? '' : first, ...more].join(' ').replace(/\s+/g, ' ').trim().replace(/^(["'])(.*)\1$/, '$2');
  }
  const body = text.replace(/^---\n[\s\S]*?\n---\n?/, '').trim();
  return { name, description, body };
}

// Characters a person cannot see on screen, which would let a text say one thing to the owner and another to the
// model: controls (but tab and line feed), format characters (zero-width, bidirectional overrides, tags), private
// use and unassigned code points. A SKILL.md that carries one is refused, not cleaned: the owner reads the whole text
// before adding it, and what the model follows must be what the owner read.
// Two exceptions that are plain text: a byte order mark at the very start (an editor's, removed before anything reads
// the text) and the zero-width joiner inside an emoji sequence (👨‍💻), which draws as one picture.
const HIDDEN = /[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Zl}\p{Zp}]/u;
const EMOJI_JOIN = /(?<=\p{Extended_Pictographic}\u{FE0F}?)\u{200D}(?=\p{Extended_Pictographic})/gu;
const hidden = (s) => [...s.replace(EMOJI_JOIN, '')].some((c) => c !== '\n' && c !== '\t' && HIDDEN.test(c));
const unmark = (s) => (s.startsWith('\uFEFF') ? s.slice(1) : s);

/**
 * The checks of contracts/skills.md on a SKILL.md read from outside: name ≤ 40 (letters, digits, spaces, `-`),
 * description ≤ 200, body ≤ 12 000 characters and not empty, nothing hidden. Returns { name, description, body } or
 * throws an Error whose `code` says why: 'name', 'description', 'too-long', 'empty', 'hidden'.
 */
export function checkSkillMd(md, fallbackName) {
  const no = (code) => {
    throw Object.assign(new Error(`SKILL.md: ${code}`), { code });
  };
  if (typeof md !== 'string' || md.length > MAX_TEXT) no('too-long');
  const text = unmark(md).replace(/\r\n?/g, '\n');
  if (hidden(text)) no('hidden');
  const s = parseSkillMd(text, fallbackName);
  if (!s.name || [...s.name].length > MAX_NAME || !NAME.test(s.name)) no('name');
  if ([...s.description].length > MAX_DESCRIPTION) no('description');
  if (!s.body) no('empty');
  if ([...s.body].length > MAX_BODY) no('too-long');
  return s;
}

/** The fallback name of a SKILL.md: its folder, as Claw's listFromRepo names it. */
export const folderName = (repo, path) => path.replace(/\/?SKILL\.md$/i, '').split('/').pop() || repo.split('/')[1];

/** sha256 of the text, hex (what the Central keeps with the frozen text). */
export async function textHash(text) {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return [...h].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** The id of an added instruction skill: 'x-' and 12 hex of sha256(repo NUL path), a valid skill id. */
export async function instructionId(repo, path) {
  return `x-${(await textHash(`${repo}\0${path}`)).slice(0, 12)}`;
}

/** What changed between two texts, line by line, for «Buscar una versión nueva»: [{ op: ' '|'-'|'+', line }]. */
export function lineDiff(a, b) {
  const x = String(a).split('\n');
  const y = String(b).split('\n');
  const n = x.length;
  const m = y.length;
  if (n * m > 4_000_000) return [...x.map((line) => ({ op: '-', line })), ...y.map((line) => ({ op: '+', line }))];
  const L = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = x[i] === y[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (x[i] === y[j]) out.push({ op: ' ', line: x[i++] }), j++;
    else if (L[i + 1][j] >= L[i][j + 1]) out.push({ op: '-', line: x[i++] });
    else out.push({ op: '+', line: y[j++] });
  }
  while (i < n) out.push({ op: '-', line: x[i++] });
  while (j < m) out.push({ op: '+', line: y[j++] });
  return out;
}

/** The catalog frame's answers, checked by shape and size before anything reads them (pages/central/catalog.js). */
export function catalogAnswer(op, d) {
  if (!d || typeof d !== 'object' || Array.isArray(d)) return null;
  if (d.ok === false) return ['rate', 'not-found', 'too-big', 'failed'].includes(d.code) && Object.keys(d).length === 3 ? d : null;
  if (d.ok !== true) return null;
  if (op === 'list') {
    if (Object.keys(d).length !== 4 || !isBranch(d.branch) || !Array.isArray(d.paths) || d.paths.length > MAX_LIST) return null;
    return d.paths.every(skillPath) ? d : null;
  }
  if (op === 'read') {
    if (Object.keys(d).length !== 6 || !isRepo(d.repo) || !skillPath(d.path) || !isBranch(d.branch)) return null;
    return typeof d.text === 'string' && d.text.length <= MAX_TEXT ? d : null;
  }
  return null;
}
