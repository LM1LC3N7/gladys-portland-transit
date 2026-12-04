// -----------------------------------------------------------------------------
// Portland local time. The web services give their times in milliseconds
// since the epoch (no time zone to guess); the local time only serves the
// times shown and the day of the integration's own daily budget. Pure
// functions, no clock read.
// -----------------------------------------------------------------------------

import { TIME_ZONE } from './constants.js';

const FORMAT = new Intl.DateTimeFormat('en-US', {
  timeZone: TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

/** The local fields of a UTC time in Portland: `{ year, month, day, hour, minute, second }`. */
export function portlandParts(ms) {
  const p = {};
  for (const { type, value } of FORMAT.formatToParts(new Date(ms))) {
    if (type !== 'literal') p[type] = Number(value);
  }
  return p;
}

/** The local date in Portland, `"2026-12-04"`: the day of the daily budget. */
export function portlandDay(ms) {
  const p = portlandParts(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

/**
 * A time of the web services (ms since the epoch, a number or a string of
 * digits) as a number, or `null`: outside 2000-2200 is no real time.
 */
export function readEpochMs(value) {
  const text = typeof value === 'number' ? value : typeof value === 'string' ? value.trim() : null;
  if (text === null) return null;
  if (typeof text === 'string' && !/^\d{12,14}$/.test(text)) return null;
  const ms = Number(text);
  if (!Number.isInteger(ms) || ms < Date.UTC(2000, 0, 1) || ms > Date.UTC(2200, 0, 1)) return null;
  return ms;
}
