// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Central enforcement for child devices (spec §27.1, §27.2, §9.1, §9.4).
// "The Central decides; the device shows": everything here runs on the
// Central, with the Central's clock and its own copy of the policy, on every
// request from a device whose profile is `child`, in the §27.2 order:
//
//   1. tool allow-list, mapped to RPC and task kinds           → `policy`
//   2. schedule windows and daily minutes on the Central clock → `schedule` / `daily-limit`
//   3. system prompt replaced by the age-band kids prompt; history roles other
//      than user/assistant rejected                            → `policy`
//   4. input filter before inference                           → `filtered` (logged)
//      output filter on the token stream, sentence-buffered: a hit ends the
//      answer with «Eso mejor lo hablas con papá o mamá.» (logged)
//   5. links and code fences stripped from every output; small maxTokens per
//      band; no reasoning text; no tools_auto, no Claw/Code devices
//
// Daily minutes on the Central are activity minutes: the time between two
// consecutive requests of the profile counts when the gap is at most 5
// minutes; an isolated request counts 1 minute. Offline time arrives in
// device reports (`kids.usage`), cumulative per day (the maximum is kept, so
// repeats are harmless and a device cannot lower its own usage); a report
// dated after the Central's today counts for today. Overspend on a day comes
// off the next day, at most one day's allowance.

import { LinkError } from '../core/bytes.js';
import { dayKey, isDayKey, nextDayKey, scheduleState } from '../core/kids-schedule.js';
import { SentenceGate, makeFilter } from './kids-filter.js';
import { KIDS_MAX_TOKENS, promptFor } from './kids-prompts.js';

export const ENDING = 'Eso mejor lo hablas con papá o mamá.';
export const KIDS_TEXT = Object.freeze({
  policy: 'Esto hay que pedírselo a papá o mamá',
  schedule: (hhmm) => (hhmm ? `Ahora toca descansar. Vuelve a las ${hhmm}` : 'Ahora toca descansar.'),
  'daily-limit': '¡Hoy ya has jugado mucho! Mañana más.',
  filtered: ENDING,
});

/** Kids tools reachable through `llm.start` (web search results come in as user text, §27.2 step 7). */
export const LLM_TOOLS = Object.freeze(['hablar', 'preguntar', 'cuentos', 'web_search']);
/** Media task kinds → the kids tool that allows them (§9.4); anything else is refused. */
export const TASK_TOOL = Object.freeze({
  // the kids suite (2026-12-05): what a child makes from their own photo counts as drawing, not as video
  'text-to-image': 'dibujar', 'image-to-image': 'dibujar', cutout: 'dibujar',
  music: 'musica', 'text-to-music': 'musica',
  video: 'video', 'text-to-video': 'video', 'image-to-video': 'dibujar',
  'text-to-speech': 'hablar', 'speech-to-text': 'hablar',
});

const ACTIVE_GAP_MS = 5 * 60_000;
const QUANTUM_MS = 60_000;
const KEEP_DAYS = 14;
const DAY_MS = 86_400_000;

export class KidsGuard {
  /**
   * @param o.state      key/value store for the usage ledger ('kids-usage')
   * @param o.now        the Central's clock
   * @param o.filterList bytes of the word list (null → every child request is refused)
   * @param o.pictureList bytes of the extra list for pictures (filter-es-dibujo.starter.txt): words a child may talk
   *                      about but a picture must not show; without it pictures get the general list only
   * @param o.log        (entry) => void|Promise, entries for the parent's activity view
   */
  constructor({ state, now, filterList, pictureList = null, log = () => {} }) {
    this.state = state;
    this.now = now;
    this.filter = filterList ? makeFilter(filterList) : null;
    this.pictureFilter = pictureList ? makeFilter(pictureList) : null;
    this.logFn = log;
    this.ledger = null;
  }

  async log(e) {
    try {
      await this.logFn(e);
    } catch {
      /* logging never decides */
    }
  }

  refuse(code, extra = {}) {
    return { ok: false, code, message: code === 'schedule' ? KIDS_TEXT.schedule(extra.resume) : KIDS_TEXT[code], ...extra };
  }

  // ---------------------------------------------------------------- checks

  /** Steps 1 and 2, shared by LLM and media requests. */
  async gate({ profile, policy, deviceId, tool }) {
    if (!policy || policy.profile_id !== profile.profile_id || !promptFor(policy) || !this.filter) {
      await this.log({ what: 'kids-policy', profile: profile.profile_id, device: deviceId, code: 'no-policy' });
      return this.refuse('policy');
    }
    if (!tool || !policy.tools[tool]) {
      await this.log({ what: 'kids-policy', profile: profile.profile_id, device: deviceId, tool: tool ?? null });
      return this.refuse('policy');
    }
    const now = this.now();
    const sch = scheduleState(policy.schedule, now);
    if (!sch.open) return this.refuse('schedule', sch.resume ? { resume: sch.resume } : {});
    const u = await this.usage(profile.profile_id, policy);
    if (u.used_ms >= u.limit_ms) return this.refuse('daily-limit');
    return null;
  }

  async inputHit({ profile, policy, deviceId, texts, picture = false }) {
    for (const t of texts) {
      const hit = this.filter.check(t) ?? (picture ? this.pictureFilter?.check(t) : null);
      if (hit) {
        await this.log({ what: 'kids-filter', profile: profile.profile_id, device: deviceId, where: 'input', category: hit.category, ...(policy.activity_view === 'completo' ? { text: t.slice(0, 500) } : {}) });
        return this.refuse('filtered');
      }
    }
    return null;
  }

  /**
   * An `llm.start` from a child device. Resolves {ok:false, code, message, resume?}
   * or {ok:true, system, history, maxTokens, reason:false, gate(cb), commit()}:
   * gate() builds the output filter for this answer; commit() counts the
   * activity once the Central has accepted the job (scope, model).
   */
  async checkLlm({ profile, policy, deviceId, req }) {
    const tool = LLM_TOOLS.includes(req.tool) ? req.tool : null;
    const g = await this.gate({ profile, policy, deviceId, tool });
    if (g) return g;
    if (!req.history.every((m) => m.role === 'user' || m.role === 'assistant')) {
      await this.log({ what: 'kids-policy', profile: profile.profile_id, device: deviceId, code: 'roles' });
      return this.refuse('policy');
    }
    const ih = await this.inputHit({ profile, policy, deviceId, texts: req.history.map((m) => m.content) });
    if (ih) return ih;
    const band = policy.content.age_band;
    return {
      ok: true,
      commit: () => this.touch(profile.profile_id, policy),
      system: promptFor(policy).text,
      history: req.history.map((m) => ({ role: m.role, content: m.content })),
      maxTokens: Math.min(req.maxTokens, KIDS_MAX_TOKENS[band]),
      reason: false,
      gate: ({ onText, onHit }) =>
        new SentenceGate({
          filter: this.filter,
          ending: ENDING,
          onText,
          onHit: (hit) => {
            this.log({ what: 'kids-filter', profile: profile.profile_id, device: deviceId, where: 'output', category: hit.category, ...(policy.activity_view === 'completo' ? { text: hit.text.slice(0, 500) } : {}) });
            onHit?.(hit);
          },
        }),
    };
  }

  /** A media task from a child device (§9.4): allowed task kind, schedule, prompt filter. */
  async checkTask({ profile, policy, deviceId, task, prompt }) {
    const g = await this.gate({ profile, policy, deviceId, tool: Object.hasOwn(TASK_TOOL, task) ? TASK_TOOL[task] : null });
    if (g) return g;
    if (prompt) {
      const ih = await this.inputHit({ profile, policy, deviceId, texts: [prompt], picture: TASK_TOOL[task] === 'dibujar' });
      if (ih) return ih;
    }
    await this.touch(profile.profile_id, policy);
    return { ok: true };
  }

  // ---------------------------------------------------------------- usage ledger

  async load() {
    if (!this.ledger) this.ledger = (await this.state.get('kids-usage')) ?? {};
    return this.ledger;
  }

  save() {
    return this.state.put('kids-usage', this.ledger);
  }

  async profileLedger(profileId) {
    const l = await this.load();
    return (l[profileId] ??= { central: {}, reports: {}, attr: {}, last: null, exitReset: false });
  }

  /** Count activity time for a request accepted now. */
  async touch(profileId, policy) {
    const p = await this.profileLedger(profileId);
    const now = this.now();
    const day = dayKey(now, policy.schedule.tz);
    const gap = p.last === null ? Infinity : now - p.last;
    p.central[day] = (p.central[day] ?? 0) + (gap >= 0 && gap <= ACTIVE_GAP_MS ? gap : QUANTUM_MS);
    p.last = now;
    this.prune(p, day, policy.schedule.tz);
    await this.save();
  }

  prune(p, today, tz) {
    const floor = dayKey(this.now() - KEEP_DAYS * DAY_MS, tz);
    for (const d of Object.keys(p.central)) if (d < floor) delete p.central[d];
    for (const d of Object.keys(p.attr)) if (p.attr[d] < floor) {
      delete p.attr[d];
      delete p.reports[d];
    }
    return today;
  }

  totals(p, limit, today) {
    const days = new Set([...Object.keys(p.central), ...Object.values(p.attr)]);
    let d = [...days].filter((x) => x <= today).sort()[0] ?? today;
    let carry = 0;
    for (let guard = 0; guard < 400; guard++) {
      let offline = 0;
      for (const [rd, at] of Object.entries(p.attr)) if (at === d) offline += p.reports[rd];
      const total = (p.central[d] ?? 0) + offline + carry;
      const next = Math.min(limit, Math.max(0, total - limit));
      if (d === today) return { used_ms: total, carry_next_ms: next };
      carry = next;
      d = nextDayKey(d);
    }
    return { used_ms: 0, carry_next_ms: 0 };
  }

  /** {today, limit_ms, used_ms, carry_next_ms} for the profile on the Central's today. */
  async usage(profileId, policy) {
    const p = await this.profileLedger(profileId);
    const today = dayKey(this.now(), policy.schedule.tz);
    const limit = policy.schedule.daily_minutes * 60_000;
    return { today, limit_ms: limit, ...this.totals(p, limit, today) };
  }

  /** A device usage report: [{day, offline_ms}] cumulative per local day. */
  async reconcile(profileId, policy, days) {
    if (!Array.isArray(days) || days.length > 31) throw new LinkError('protocol', 'usage days');
    for (const x of days) if (!x || !isDayKey(x.day) || !Number.isSafeInteger(x.offline_ms) || x.offline_ms < 0 || x.offline_ms > DAY_MS) throw new LinkError('protocol', 'usage entry');
    const p = await this.profileLedger(profileId);
    const today = dayKey(this.now(), policy.schedule.tz);
    for (const { day, offline_ms } of days) {
      p.attr[day] ??= day > today ? today : day;
      p.reports[day] = Math.max(p.reports[day] ?? 0, offline_ms);
    }
    this.prune(p, today, policy.schedule.tz);
    await this.save();
    return this.usage(profileId, policy);
  }

  /** The parent lifted the exit-code lockout at the Central: delivered once with the next usage reply. */
  async setExitReset(profileId) {
    (await this.profileLedger(profileId)).exitReset = true;
    await this.save();
  }

  async takeExitReset(profileId) {
    const p = await this.profileLedger(profileId);
    const v = p.exitReset;
    if (v) {
      p.exitReset = false;
      await this.save();
    }
    return v;
  }
}
