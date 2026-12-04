// -----------------------------------------------------------------------------
// What a watched stop sees: its departures in an Arrivals V2 answer (its id,
// its route filter), the minutes to wait counted against the time of the
// answer, and the texts of the device. Pure functions, no clock read.
// -----------------------------------------------------------------------------

import {
  ALERT_TEXT_MAX,
  HORIZON,
  LEAVING_GRACE,
  MINUTE,
  SUMMARY_MAX,
  WINDOW_MINUTES,
} from './constants.js';
import { formatClock, t } from './i18n.js';

function place(at, time) {
  const ahead = time - at;
  if (ahead < -LEAVING_GRACE || ahead > HORIZON) return null;
  return Math.max(0, Math.floor(ahead / MINUTE));
}

const byTime = (a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * The departures of a watched stop in an Arrivals V2 answer read at `at`
 * (its `queryTime`): `{ ok: true, departures, name, routes, known }`
 * (`known`: the answer names the stop, which confirms its id; `routes`: the
 * routes seen there, for its alerts), or `{ ok: false, kind }`: `stop_missing`
 * (the answer neither names the stop nor has an arrival there),
 * `not_reported` (the service says the arrivals of the stop or of one of
 * its routes are not reported: "no departure" would be false).
 */
export function departures(watch, read, at) {
  const filter = new Set(watch.routes);
  const location = read.locations.get(watch.id) ?? null;
  const mine = read.arrivals.filter((a) => a.stop === watch.id);
  if (!location && mine.length === 0) return { ok: false, kind: 'stop_missing' };
  const seenRoutes = [];
  for (const a of mine) if (!seenRoutes.includes(a.route)) seenRoutes.push(a.route);
  // The request names this stop only: without a filter, every route the
  // answer says is not reported concerns it, seen in the arrivals or not (an
  // empty list is exactly what "not reported" looks like). An entry whose id
  // cannot be read concerns all.
  const notReported = [...read.reporting.routes].filter(([, status]) => status === 'notReported');
  const concerned = filter.size > 0 ? [...filter] : notReported.map(([route]) => route);
  if (
    read.reporting.unplaced ||
    read.reporting.locations.get(watch.id) === 'notReported' ||
    concerned.some((route) => read.reporting.routes.get(route) === 'notReported')
  ) {
    return { ok: false, kind: 'not_reported' };
  }
  const list = [];
  for (const a of mine) {
    if (filter.size > 0 && !filter.has(a.route)) continue;
    if (a.skip) continue;
    const minutes = place(at, a.time);
    if (minutes === null) continue;
    list.push({
      id: a.id || `${a.route}-${a.vehicle}-${a.time}`,
      at: a.time,
      minutes,
      due: minutes === 0,
      // Empty without a sign: worded in the language of the reader (`labelOf`).
      label: a.sign,
      route: a.route,
      delayed: a.status === 'delayed',
      scheduled: !a.estimated,
    });
  }
  list.sort(byTime);
  const name = location ? [location.desc, location.dir].filter(Boolean).join(', ') || null : null;
  return { ok: true, departures: list, name, routes: seenRoutes, known: !!location };
}

/** The departures counted on the counter: within the next 30 minutes. */
export const countWithin = (departures) =>
  departures.filter((d) => d.minutes < WINDOW_MINUTES).length;

const bound = (text, max) => {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`;
};

/** The label of a departure: its sign, else its route in the language asked. */
export const labelOf = (d, language) => d.label || t(language, 'routeLabel', { route: d.route });
const groupLabel = labelOf;

/**
 * The summary text: the read time (so that a summary left behind by a
 * failed read shows its age), then the departures by route and destination:
 * `"12:47 · 20 To Gresham TC 3, 9 min · 15 To Gateway TC 12 min"`.
 */
export function summary(departures, at, language) {
  const head = formatClock(at);
  if (departures.length === 0) return `${head} · ${t(language, 'noDeparture')}`;
  const shown = departures.filter((d) => d.minutes < WINDOW_MINUTES);
  if (shown.length === 0) {
    const first = departures[0];
    return bound(
      `${head} · ${t(language, 'nextIn', { label: groupLabel(first, language), minutes: first.minutes })}`,
      SUMMARY_MAX,
    );
  }
  const groups = new Map();
  for (const d of shown) {
    const key = groupLabel(d, language);
    if (!groups.has(key)) groups.set(key, { label: key, minutes: [] });
    const group = groups.get(key);
    if (group.minutes.length < 3) group.minutes.push(d.minutes);
  }
  const parts = [...groups.values()].map((g) => `${g.label} ${g.minutes.join(', ')} min`);
  return bound(`${head} · ${parts.join(' · ')}`, SUMMARY_MAX);
}

/**
 * The text of the next or the following departure, with its clock time (so
 * that a text left behind by a failed read still tells the truth):
 * `"20 To Gresham TC in 4 min (08:09, delayed)"`. Without that departure:
 * `"No following departure (read 08:05)"`, never a number.
 */
export function departureText(d, at, language, which = 'next') {
  if (!d) {
    return t(language, which === 'next' ? 'noNext' : 'noSecond', { clock: formatClock(at) });
  }
  const label = groupLabel(d, language);
  const notes = [formatClock(d.at)];
  if (d.delayed) notes.push(t(language, 'delayed'));
  if (d.scheduled) notes.push(t(language, 'scheduled'));
  const clock = notes.join(', ');
  return bound(
    d.due
      ? t(language, 'due', { label, clock })
      : t(language, 'departsIn', { label, minutes: d.minutes, clock }),
    SUMMARY_MAX,
  );
}

/** The alerts sorted: no service first, then the latest begun, then the newest id. */
export function sortAlerts(alerts) {
  return [...alerts].sort(
    (a, b) =>
      Number(b.noService) - Number(a.noService) ||
      (b.begin ?? -1) - (a.begin ?? -1) ||
      Number(b.id) - Number(a.id),
  );
}

/** The alert text of the device: the first alert, and how many more. */
export function alertText(alerts, language) {
  if (alerts.length === 0) return t(language, 'noAlert');
  const [top] = sortAlerts(alerts);
  const more =
    alerts.length > 1 ? ` (${t(language, 'moreAlerts', { count: alerts.length - 1 })})` : '';
  return bound(`${top.headline}${more}`, ALERT_TEXT_MAX);
}
