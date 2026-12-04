// -----------------------------------------------------------------------------
// The two web services read (developer.trimet.org): one GET with an honest
// User-Agent, a bounded time and a bounded body (cut before it is read in
// full); then each answer read strictly into small objects. Nothing here
// retries, waits or keeps state: the app paces the requests and decides.
//
// As documented on developer.trimet.org/ws_docs (Arrivals web service V2,
// Alerts web service V2, read on 2026-12-04) and, for the keyless parts,
// checked on the live service on 2026-12-04:
//   - every call needs an AppID, sent in the query string (`appID`); without
//     a valid one the service answers HTTP 403, `text/html`, with the body
//     "A valid appID is required to access this resource." (seen live);
//   - an error of a request comes in a 200 answer: `resultSet.errorMessage`
//     (its text in `content` for JSON results);
//   - every time is in milliseconds since the epoch (no time zone to guess).
//
// The AppID travels in the query string, as the service requires: the URL of
// a request is never logged nor shown; an error says its kind only.
// -----------------------------------------------------------------------------

import {
  ALERTS_URL,
  ARRIVALS_URL,
  MAX_BODY_BYTES,
  MAX_ITEMS,
  PAUSE_MAX,
  REQUEST_TIMEOUT,
  USER_AGENT,
} from './constants.js';
import { readEpochMs } from './time.js';

const RETRY_AFTER_MAX_SECONDS = PAUSE_MAX / 1000;
/** The body of a 401/403 read at most (its text tells a refused AppID). */
const REFUSAL_BODY_MAX = 4096;
/** The text of the service for a missing or unknown AppID (seen live). */
const APPID_REFUSED = /valid appid is required/i;

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;
const TEXT_MAX = 2000;

/**
 * The arrivals of one stop: every arrival within 30 min and at least two per
 * route and direction (`minutes`, `arrivals` of the V2 docs).
 */
export function arrivalsUrl(appId, stop, base = ARRIVALS_URL) {
  return `${base}?${new URLSearchParams({ locIDs: stop, appID: appId, json: 'true', minutes: '30', arrivals: '2' })}`;
}

/** The alerts in effect for a stop and the routes seen there (both inclusive). */
export function alertsUrl(appId, stop, routes = [], base = ALERTS_URL) {
  const params = { locIDs: stop, appID: appId, json: 'true' };
  if (routes.length > 0) params.routes = routes.join(',');
  return `${base}?${new URLSearchParams(params)}`;
}

/**
 * One GET. Resolves `{ ok: true, json, serverDate }` or `{ ok: false, kind,
 * status?, retryAfter?, serverDate }`, `kind` among `network`, `timeout`,
 * `rate` (429), `server` (5xx), `appid` (a 401/403 whose body says the
 * AppID is not valid), `http` (other status), `format`, `too_big`. Never
 * throws, never says the URL.
 */
export async function getJson(target, { fetchImpl = fetch, timers = globalThis } = {}) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = timers.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, REQUEST_TIMEOUT);
  let response;
  try {
    response = await fetchImpl(target, {
      method: 'GET',
      headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
      redirect: 'error',
      signal: controller.signal,
    });
  } catch {
    timers.clearTimeout(timer);
    return { ok: false, kind: timedOut ? 'timeout' : 'network', serverDate: null };
  }
  const serverDate = readHttpDate(response.headers.get('date'));
  const base = { serverDate };
  try {
    if (response.status === 429) {
      const retryAfter = readRetryAfter(response.headers.get('retry-after'), serverDate);
      return { ok: false, kind: 'rate', status: 429, retryAfter, ...base };
    }
    if (response.status >= 500) {
      const retryAfter = readRetryAfter(response.headers.get('retry-after'), serverDate);
      return { ok: false, kind: 'server', status: response.status, retryAfter, ...base };
    }
    if (response.status === 401 || response.status === 403) {
      // Only the documented text tells a refused AppID; any other 401/403
      // (a proxy, a firewall) is an unexpected answer.
      const text = await readBounded(response, REFUSAL_BODY_MAX);
      const kind = text !== null && APPID_REFUSED.test(text) ? 'appid' : 'http';
      return { ok: false, kind, status: response.status, ...base };
    }
    if (response.status !== 200) {
      return { ok: false, kind: 'http', status: response.status, ...base };
    }
    const type = response.headers.get('content-type') ?? '';
    if (!/\bjson\b/i.test(type)) return { ok: false, kind: 'format', status: 200, ...base };
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      return { ok: false, kind: 'too_big', status: 200, ...base };
    }
    const text = await readBounded(response);
    if (text === null) return { ok: false, kind: 'too_big', status: 200, ...base };
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      return { ok: false, kind: 'format', status: 200, ...base };
    }
    return { ok: true, json, ...base };
  } catch {
    return { ok: false, kind: timedOut ? 'timeout' : 'network', ...base };
  } finally {
    timers.clearTimeout(timer);
    // A body left unread is released, never kept open.
    response.body?.cancel?.().catch?.(() => {});
  }
}

/** The body as text, or `null` past `max` bytes (the rest never read). */
async function readBounded(response, max = MAX_BODY_BYTES) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8');
}

/** An HTTP date (`Fri, 04 Dec 2026 20:47:56 GMT`) in ms, or `null`. */
export function readHttpDate(value) {
  if (
    typeof value !== 'string' ||
    !/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value.trim())
  ) {
    return null;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** `Retry-After` in ms (seconds or an HTTP date read against the server's). */
export function readRetryAfter(value, serverDate) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (/^\d+$/.test(text)) return Math.min(Number(text), RETRY_AFTER_MAX_SECONDS) * 1000;
  const at = readHttpDate(text);
  if (at !== null && serverDate !== null) return Math.max(0, at - serverDate);
  return null;
}

/** A text from the service, bounded, without control bytes; `''` when absent. */
export function readString(value, max = TEXT_MAX) {
  if (typeof value === 'number' && Number.isFinite(value)) value = String(value);
  if (typeof value !== 'string') return '';
  const clean = value.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
  return [...clean].slice(0, max).join('');
}

const isObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * A list: an array, one object (a list of one), absent or null (empty).
 * `null` when it is something else or longer than MAX_ITEMS.
 */
export function readList(value) {
  if (value === undefined || value === null) return [];
  if (isObject(value)) return [value];
  if (!Array.isArray(value) || value.length > MAX_ITEMS) return null;
  return value;
}

/** A boolean (true, false, "true", "false"); absent or null: `fallback`; else null. */
function readFlag(value, fallback = false) {
  if (value === undefined || value === null) return fallback;
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  return null;
}

/** A digits-only id as a canonical string ("08989" is "8989"), or null. */
function readId(value, digits = 9) {
  const text = typeof value === 'number' && Number.isInteger(value) ? String(value) : value;
  if (typeof text !== 'string' || !new RegExp(`^\\d{1,${digits}}$`).test(text.trim())) return null;
  return String(Number(text.trim()));
}

/** The text of `errorMessage` (`{ content }` in JSON, a string in XML), or null when absent. */
function readError(value) {
  if (value === undefined || value === null) return null;
  return readString(isObject(value) ? value.content : value, 300);
}

/** Whether the error of an answer names the AppID ("Invalid appID"). */
export function namesAppId(json) {
  const root = isObject(json) && isObject(json.resultSet) ? json.resultSet : null;
  return /app\s*id/i.test(root ? (readError(root.errorMessage) ?? '') : '');
}

// --- Arrivals V2 -----------------------------------------------------------------

const STATUSES = ['estimated', 'scheduled', 'delayed', 'canceled'];

/**
 * One arrival, or `null` when it lacks what places it. Its time: the
 * estimate when `estimated`; the schedule when `scheduled`; the estimate,
 * else the schedule when `delayed` ("status of service is uncertain").
 */
export function readArrival(item) {
  if (!isObject(item)) return null;
  const stop = readId(item.locid);
  const route = readId(item.route, 4);
  const status = STATUSES.includes(item.status) ? item.status : null;
  const estimated =
    item.estimated === undefined || item.estimated === null ? null : readEpochMs(item.estimated);
  const scheduled =
    item.scheduled === undefined || item.scheduled === null ? null : readEpochMs(item.scheduled);
  if (!stop || !route || !status) return null;
  // A time present but not readable: refused, never guessed.
  if (estimated === null && item.estimated !== undefined && item.estimated !== null) return null;
  if (scheduled === null && item.scheduled !== undefined && item.scheduled !== null) return null;
  const dropOffOnly = readFlag(item.dropOffOnly);
  if (dropOffOnly === null) return null;
  let time;
  if (status === 'estimated') time = estimated;
  else if (status === 'scheduled') time = scheduled;
  else if (status === 'delayed') time = estimated ?? scheduled;
  else time = scheduled ?? estimated;
  if (time === null) return null;
  return {
    id: readString(item.id, 40),
    stop,
    route,
    sign: readString(item.shortSign, 80) || readString(item.fullSign ?? item.fullsign, 80),
    vehicle: readString(item.vehicleID, 12),
    status,
    time,
    estimated: status === 'estimated' || (status === 'delayed' && estimated !== null),
    // Canceled or drop-off only: nobody boards it.
    skip: status === 'canceled' || dropOffOnly,
  };
}

/** One location (a stop) of the answer, or null. */
function readLocation(item) {
  if (!isObject(item)) return null;
  const id = readId(item.id);
  if (!id) return null;
  return { id, desc: readString(item.desc, 80), dir: readString(item.dir, 40) };
}

const REPORTING = ['reportEstimatesOnly', 'canceled', 'reportSchedule', 'notReported'];

/**
 * `reportingStatus`: `{ locations: Map(id → status), routes: Map(id → status),
 * unplaced }`, or null. `unplaced`: an entry says "not reported" (or a status
 * not known) without an id that can be read: the answer cannot tell which
 * arrivals it concerns, so it concerns all of them.
 */
function readReporting(value) {
  const empty = { locations: new Map(), routes: new Map(), unplaced: false };
  if (value === undefined || value === null) return empty;
  if (!isObject(value)) return null;
  const locations = readList(value.location);
  const routes = readList(value.route);
  if (!locations || !routes) return null;
  for (const [list, map, key] of [
    [locations, empty.locations, 'id'],
    [routes, empty.routes, 'route'],
  ]) {
    for (const item of list) {
      if (!isObject(item)) return null;
      const id = readId(item[key] ?? item.id);
      // An unknown status is kept as "not reported": the safe side.
      const status = REPORTING.includes(item.status) ? item.status : 'notReported';
      if (id) map.set(id, status);
      else if (status === 'notReported') empty.unplaced = true;
    }
  }
  return empty;
}

/**
 * An Arrivals V2 answer: `{ ok: true, at, arrivals, locations, reporting }`
 * (`at`: its `queryTime`), or `{ ok: false, kind }`: `stop_missing` (an error
 * naming the location), `api_error` (another error), `no_date`, `format`, `unreadable` (an
 * arrival that cannot be read: never published short).
 */
export function readArrivals(json) {
  const root = isObject(json) && isObject(json.resultSet) ? json.resultSet : null;
  if (!root) return { ok: false, kind: 'format' };
  const error = readError(root.errorMessage);
  if (error !== null) {
    // An error inside a 200 is never a refusal of the AppID: only the 403 of
    // the service, with its text, is (see `getJson`).
    if (/loc(ation)?\s*id|location|stop/i.test(error)) return { ok: false, kind: 'stop_missing' };
    return { ok: false, kind: 'api_error' };
  }
  const at = readEpochMs(root.queryTime);
  if (at === null) return { ok: false, kind: 'no_date' };
  const list = readList(root.arrival);
  const places = readList(root.location);
  const reporting = readReporting(root.reportingStatus);
  if (!list || !places || !reporting) return { ok: false, kind: 'format' };
  const arrivals = [];
  for (const item of list) {
    const arrival = readArrival(item);
    if (!arrival) return { ok: false, kind: 'unreadable' };
    arrivals.push(arrival);
  }
  const locations = new Map();
  for (const item of places) {
    const location = readLocation(item);
    if (location) locations.set(location.id, location);
  }
  return { ok: true, at, arrivals, locations, reporting };
}

// --- Alerts V2 -------------------------------------------------------------------

/** The trimet.org sites only: an alert link elsewhere is dropped. */
function readAlertUrl(value) {
  const text = readString(value, 400);
  const m = /^https?:\/\/((?:[a-z0-9-]+\.)*trimet\.org)(\/[^\s]*)?$/i.exec(text);
  return m ? `https://${m[1].toLowerCase()}${m[2] ?? '/'}` : '';
}

/** One alert, or `null` when it lacks its id or its text. */
export function readAlert(item) {
  if (!isObject(item)) return null;
  const id = readId(item.id, 12);
  const description = readString(item.desc, 900);
  const headline = readString(item.header_text, 300) || [...description].slice(0, 300).join('');
  if (!id || !headline) return null;
  const routes = (readList(item.route) ?? []).slice(0, 50).filter(isObject);
  const locations = (readList(item.location) ?? []).slice(0, 50).filter(isObject);
  const noService =
    routes.some((r) => readFlag(r.no_service_flag) === true) ||
    locations.some((l) => readFlag(l.no_service_flag) === true);
  return {
    id,
    headline,
    description,
    begin: readEpochMs(item.begin),
    end: readEpochMs(item.end),
    url: readAlertUrl(item.info_link_url),
    systemWide: readFlag(item.system_wide_flag) === true,
    noService,
    routes: routes.map((r) => readId(r.route ?? r.id, 4)).filter(Boolean),
    locations: locations.map((l) => readId(l.id)).filter(Boolean),
  };
}

/**
 * An Alerts V2 answer: `{ ok: true, at, alerts }`, or `{ ok: false, kind }`
 * (`format`, `no_date`, `unreadable`, `api_error`). The answer has no
 * `queryTime` documented: `at` is null when absent (the `Date` then dates it).
 */
export function readAlerts(json) {
  const root = isObject(json) && isObject(json.resultSet) ? json.resultSet : null;
  if (!root) return { ok: false, kind: 'format' };
  if (readError(root.errorMessage) !== null) return { ok: false, kind: 'api_error' };
  let at = null;
  if (root.queryTime !== undefined && root.queryTime !== null) {
    at = readEpochMs(root.queryTime);
    if (at === null) return { ok: false, kind: 'no_date' };
  }
  const list = readList(root.alert);
  if (!list) return { ok: false, kind: 'format' };
  const alerts = [];
  for (const item of list) {
    const alert = readAlert(item);
    if (!alert) return { ok: false, kind: 'unreadable' };
    if (!alerts.some((a) => a.id === alert.id)) alerts.push(alert);
  }
  return { ok: true, at, alerts };
}
