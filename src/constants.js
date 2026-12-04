// -----------------------------------------------------------------------------
// The fixed values of the integration: the two web services read (arrivals
// V2 and alerts V2 of developer.trimet.org), their pace and daily quota, the
// bounds of what is read, and the keys shared with the manifest.
// -----------------------------------------------------------------------------

import { readFileSync } from 'node:fs';

/** The version of the package (the release bumps it): the User-Agent follows. */
export const VERSION = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version;

/** Arrivals web service V2 (AppID required). */
export const ARRIVALS_URL = 'https://developer.trimet.org/ws/v2/arrivals';
/** Alerts web service V2 (AppID required). */
export const ALERTS_URL = 'https://developer.trimet.org/ws/v2/alerts';

/** An honest User-Agent naming the integration, never a browser's. */
export const USER_AGENT = `gladys-portland-transit/${VERSION} (+https://github.com/LM1LC3N7/gladys-portland-transit)`;

export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** One request at a time, 1 s at least between the starts of two. */
export const REQUEST_GAP = SECOND;
/** One request never lasts longer (connection, answer and body). */
export const REQUEST_TIMEOUT = 15 * SECOND;
/** A body larger than this is cut before it is read in full (memory bound). */
export const MAX_BODY_BYTES = 1024 * 1024;
/** Items read per list at most; a longer list is refused (never cut). */
export const MAX_ITEMS = 500;

/** The read interval of the arrivals, in seconds (config `refresh_seconds`). */
export const REFRESH_DEFAULT = 60;
export const REFRESH_MIN = 30;
export const REFRESH_MAX = 600;

/**
 * The daily budget of the AppID, in requests (config `daily_budget`). The
 * developer site grants 1,000,000 requests a day per AppID by default ("Why
 * register?" page, read on 2026-12-04); the integration keeps far under it.
 * The minimum holds six stops read every 10 min with their alerts.
 */
export const BUDGET_DEFAULT = 10000;
export const BUDGET_MIN = 5000;
export const BUDGET_MAX = 1000000;
/** The planned rounds use at most this share of the budget (room for the button). */
export const BUDGET_SHARE = 0.9;

/** The alerts are read every 5 minutes (a round within 5 s of it counts). */
export const ALERTS_INTERVAL = 5 * MINUTE;
export const ALERTS_SLACK = 5 * SECOND;
/** A failed alerts read is retried later, doubled, bounded. */
export const ALERTS_RETRY_MAX = HOUR;
/** A stop the service does not know is asked again after this. */
export const MISSING_RETRY = 30 * MINUTE;
/** A stop that answers an error inside a 200: read again after 2 min, doubled up to 30 min. */
export const ERROR_RETRY_FIRST = 2 * MINUTE;
export const ERROR_RETRY_MAX = 30 * MINUTE;

/** Pauses after a 429 and a server error, doubled each time, bounded. */
export const PAUSE_429_FIRST = 2 * MINUTE;
export const PAUSE_5XX_FIRST = MINUTE;
export const PAUSE_MIN = MINUTE;
export const PAUSE_MAX = 6 * HOUR;

/** `getConfig()` failing on a connection: retried forever, spaced out. */
export const CONFIG_RETRY_FIRST = 5 * SECOND;
export const CONFIG_RETRY_MAX = 5 * MINUTE;

/**
 * A server `Date` further than this from the local clock is not believed: the
 * local clock is wrong, or the answer is an old copy. Nothing is published.
 */
export const CLOCK_SKEW = 5 * MINUTE;
/** The `queryTime` inside an answer must be this close to its `Date`. */
export const STAMP_SKEW = 3 * MINUTE;
/** Departures counted on the counter: within this window. */
export const WINDOW_MINUTES = 30;
/** A departure further than this is ignored (an absurd time). */
export const HORIZON = 3 * HOUR;
/** A departure up to this much in the past is "due" (0 min). */
export const LEAVING_GRACE = MINUTE;

/** Alert ids remembered per watch (scene trigger), and for how long. */
export const SEEN_MAX = 500;
export const SEEN_KEEP = 7 * DAY;
/** Scene events fired per watch and per read, at most. */
export const SCENE_EVENTS_PER_READ = 10;
/** An alert is announced when it began within this before the read. */
export const FRESH_ALERT = DAY;

/** Watched stops (one Gladys device each). */
export const SLOTS = [1, 2, 3, 4, 5, 6];
export const ROUTES_MAX = 8;
export const NAME_MAX = 60;
/** A stop id (location id, GTFS stop_id): digits. */
export const STOP_ID = /^\d{1,7}$/;
/** A route number (an integer in the web services). */
export const ROUTE_ID = /^\d{1,4}$/;
/** An AppID: letters and digits only (never echoed, never logged). */
export const KEY_PATTERN = /^[A-Za-z0-9]{8,64}$/;

/** Counters are bounded. */
export const COUNT_MAX = MAX_ITEMS;
/** The texts published on the device, in characters. */
export const SUMMARY_MAX = 600;
export const ALERT_TEXT_MAX = 600;
/** The texts handed to a scene (the core accepts 1000 characters). */
export const SCENE_TEXT_MAX = 900;

export const KIND = 'stop';
export const FEATURES = Object.freeze({
  NEXT: 'next',
  SECOND: 'second',
  DEPARTURES: 'departures',
  SUMMARY: 'summary',
  ALERTS: 'alerts',
  ALERT_TEXT: 'alert_text',
});

export const ACTIONS = Object.freeze({ TEST: 'test' });
export const SCENE_TRIGGER = 'new_alert';

/** The time zone of Portland, Oregon: the times shown and the day of the budget. */
export const TIME_ZONE = 'America/Los_Angeles';

export const STATE_FILE = '/data/portland-transit-state.json';
