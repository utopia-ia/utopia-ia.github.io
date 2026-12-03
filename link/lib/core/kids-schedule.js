// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 UtopiaIA
//
// Calendar helpers for the kids policy (§27.2, §27.3): local date, ISO
// weekday and minute of the day in the policy's time zone, and whether the
// schedule is open at an instant (with the next opening time if not). The
// same code runs on the Central (its clock) and on the child's device (its
// local clock, after the rollback checks of kids-clock.js).
//
// Windows: {days: ISO weekdays 1 (Monday) … 7 (Sunday), from: "HH:MM",
// to: "HH:MM"}, from < to, `to` exclusive. A window never crosses midnight;
// the parent's UI splits one that would.

const formats = new Map();
const WD = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
const HHMM = /^([01][0-9]|2[0-3]):([0-5][0-9])$/;

function fmt(tz) {
  let f = formats.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' });
    formats.set(tz, f);
  }
  return f;
}

export function isValidTz(tz) {
  if (typeof tz !== 'string' || tz.length > 64) return false;
  try {
    fmt(tz);
    return true;
  } catch {
    return false;
  }
}

/** {date: 'YYYY-MM-DD', weekday: 1..7, minutes: 0..1439} of `ms` in `tz`. */
export function localParts(ms, tz) {
  const p = {};
  for (const { type, value } of fmt(tz).formatToParts(new Date(ms))) p[type] = value;
  const hour = Number(p.hour) % 24;
  return { date: `${p.year}-${p.month}-${p.day}`, weekday: WD[p.weekday], minutes: hour * 60 + Number(p.minute) };
}

export function dayKey(ms, tz) {
  return localParts(ms, tz).date;
}

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isDayKey(s) {
  const m = typeof s === 'string' && DAY_RE.exec(s);
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}

/** The calendar day after `day` ('YYYY-MM-DD'). */
export function nextDayKey(day) {
  const m = DAY_RE.exec(day);
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3] + 1)).toISOString().slice(0, 10);
}

export function hhmmToMinutes(s) {
  const m = HHMM.exec(s);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

const toHhmm = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

/** {open: true} or {open: false, resume?: 'HH:MM'} for `schedule` at `ms`. */
export function scheduleState(schedule, ms) {
  const { weekday, minutes } = localParts(ms, schedule.tz);
  const windows = schedule.windows.map((w) => ({ days: w.days, from: hhmmToMinutes(w.from), to: hhmmToMinutes(w.to) }));
  if (windows.some((w) => w.days.includes(weekday) && minutes >= w.from && minutes < w.to)) return { open: true };
  for (let ahead = 0; ahead < 8; ahead++) {
    const wd = ((weekday - 1 + ahead) % 7) + 1;
    const starts = windows.filter((w) => w.days.includes(wd) && (ahead > 0 || w.from > minutes)).map((w) => w.from);
    if (starts.length) return { open: false, resume: toHhmm(Math.min(...starts)) };
  }
  return { open: false };
}
