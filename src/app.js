// -----------------------------------------------------------------------------
// The integration: reads the next arrivals at each watched stop (Arrivals
// web service V2) and the alerts in effect there (Alerts web service V2) on
// developer.trimet.org, publishes what each one sees, fires the "new alert"
// scene trigger, and tells in the status exactly where each stands.
//
// Pace and courtesy toward the web services:
//   - one request at a time, 1 s at least between the starts of two;
//   - per round: one arrivals request per stop (a stop the service refuses
//     never holds the others); the alerts every 5 minutes, one request per
//     stop (its id and the routes seen there);
//   - the AppID has a daily budget (10,000 requests by default; the service
//     grants 1,000,000): the requests of the day are counted per Portland
//     date and the count reaches /data before each request, so a restart
//     keeps it; the interval is stretched when the planned rounds would not
//     fit 90 % of the budget, and a spent budget stops every request until
//     the next day;
//   - the period is measured from the start of a round, never shorter than
//     the interval: neither a restart (the time of the last attempt is in
//     /data, written before the round), nor a reconnection, a saved but
//     unchanged configuration, Discovery or the button reads sooner;
//   - a 429, a 5xx or an unexpected status pauses that web service (bounded,
//     doubled, kept in /data); a refused AppID (HTTP 403 with the text of the
//     service, on the arrivals only) is never sent again until it changes or
//     the button's retry succeeds (two salted 8-bit prints in /data, never
//     the AppID; in the process, the refused AppID itself, in memory only).
//
// Never a value without proof: a departure is counted against the time of
// the answer that carries it; a failed, stale or unreadable read publishes
// nothing (never 0), and the status says since when.
//
// Clocks: the decisions (gap, pause, period) use the monotonic clock, read
// once per decision; the wall clock serves /data (restart), the Portland
// date of the daily budget and the times shown.
// -----------------------------------------------------------------------------

import { createHash, randomBytes } from 'node:crypto';
import {
  ALERTS_INTERVAL,
  ALERTS_RETRY_MAX,
  ALERTS_SLACK,
  BUDGET_MAX,
  BUDGET_SHARE,
  CLOCK_SKEW,
  CONFIG_RETRY_FIRST,
  CONFIG_RETRY_MAX,
  DAY,
  FEATURES,
  FRESH_ALERT,
  MINUTE,
  ERROR_RETRY_FIRST,
  ERROR_RETRY_MAX,
  MISSING_RETRY,
  PAUSE_429_FIRST,
  PAUSE_5XX_FIRST,
  PAUSE_MAX,
  PAUSE_MIN,
  REFRESH_MIN,
  REQUEST_GAP,
  SCENE_EVENTS_PER_READ,
  SCENE_TEXT_MAX,
  SCENE_TRIGGER,
  SECOND,
  SEEN_KEEP,
  SEEN_MAX,
  SLOTS,
  STAMP_SKEW,
} from './constants.js';
import { normalizeConfig, watchKey } from './config.js';
import { alertsUrl, arrivalsUrl, getJson, namesAppId, readAlerts, readArrivals } from './trimet.js';
import { buildDevices, isWatchDevice, watchIds } from './devices.js';
import { M, configErrors, failure, formatTime, serviceName, watchLabel } from './i18n.js';
import { createFileStore } from './store.js';
import { portlandDay } from './time.js';
import {
  alertText,
  countWithin,
  departureText,
  departures,
  labelOf,
  sortAlerts,
  summary,
} from './watch.js';

const SAVE_BOUND = 2 * SECOND;
/** An unreadable /data is read again this often. */
const RELOAD_DELAY = 10 * SECOND;
const GLADYS_BOUND = 10 * SECOND;
const STATUS_MAX = 1500;
const LANGS = ['en', 'fr'];
const SERVICES = ['arrivals', 'alerts'];
/** A persisted pause longer than this is not believed. */
const PAUSE_BELIEVED = 2 * PAUSE_MAX;
const PAUSE_KINDS = ['rate', 'server', 'http', 'api_error'];
const WATCH_KEY = new RegExp(`^stop[${SLOTS.join('')}]$`);
const PRINT = /^[0-9a-f]{2}$/;

const isTime = (value) => Number.isFinite(value) && value > 0;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export class TransitApp {
  constructor({
    gladys,
    logger = console,
    now = () => Date.now(),
    monotonic = () => performance.now(),
    timers = globalThis,
    store = createFileStore(),
    fetchImpl = (...args) => fetch(...args),
    urls = {},
  }) {
    this.gladys = gladys;
    this.logger = logger;
    this.now = now;
    this.monotonic = monotonic;
    this.timers = timers;
    this.store = store;
    this.fetchImpl = fetchImpl;
    this.urls = urls;

    /** Bumped by every start and stop: an older round goes quiet. */
    this.gen = 0;
    /** Bumped by every connection and disconnection (config retry loop). */
    this.connGen = 0;
    this.config = null;
    this.interval = null;
    this.cycleTimer = null;
    this.reloadTimer = null;
    this.sleeps = new Set();
    this.pendingStart = undefined;
    this.starting = null;

    this.lastRequestMono = -Infinity;
    this.inflight = null;
    /** Per web service: the monotonic end of its pause, or null. */
    this.pauseUntilMono = { arrivals: null, alerts: null };
    /** The monotonic time of the last request with the AppID (button spacing). */
    this.lastKeyedMono = null;
    /** The AppID the service last accepted in this process. */
    this.accepted = null;
    /**
     * The AppID refused in this process (memory only, never written): a new
     * AppID is always tried, even when its prints match the refused one's.
     * `undefined`: nothing refused in this process (the prints of /data decide).
     */
    this.refusedKey = undefined;
    /** Whether the button retries the refused AppID (it may go once). */
    this.probing = false;
    this.nextDueMono = null;
    this.lastStatus = null;
    this.lastFingerprints = null;
    this.publishedNames = null;
    /** Whether a round (or the button's retry) runs. */
    this.inRound = false;

    /** Per watch: `{ fingerprint, name, routes, queryAt }`, what the service told of it. */
    this.learnt = new Map();
    /** Per watch: `{ fingerprint, mono }`, an id the service does not know (asked again later). */
    this.missing = new Map();
    /** Per watch: `{ fingerprint, mono, delay }`, an error inside a 200 (read again later, the delay doubled). */
    this.erroring = new Map();
    /** The round's arrivals: the stops in error (read or held back) and how many were read. */
    this.roundErrors = new Set();
    this.roundErrorReads = 0;
    /** Per watch: `{ dueMono, level }` of the next alerts read. */
    this.alertsDue = new Map();
    /** Per watch: `{ fingerprint, dep, alerts }`, what the status tells. */
    this.results = new Map();

    this.loaded = false;
    this.storeStatus = 'absent';
    this.persisted = this.emptyState();

    /** The start of the process, and the last round started in it. */
    this.startMono = this.monotonic();
    this.lastAttemptMono = null;
    /** Whether /data tells the last attempt (null: not known yet). */
    this.dataTells = null;
    /** A save to /data failed (the status says so); a slow one is only late. */
    this.saveFailed = false;
    /** Whether the last `persist()` failed, not only came late. */
    this.lastSaveFailed = false;
  }

  emptyState() {
    return {
      salt: randomBytes(16).toString('hex'),
      quota: null,
      refused: null,
      pause: {},
      watches: {},
    };
  }

  // --- Lifecycle -------------------------------------------------------------

  /**
   * A connection to Gladys: read the configuration, then start. A failing
   * `getConfig()` is retried forever, spaced out (5 s doubled up to 5 min),
   * with the status saying so.
   */
  async connected() {
    const conn = ++this.connGen;
    // A new connection: Gladys gets the status again, even unchanged.
    this.lastStatus = null;
    let delay = CONFIG_RETRY_FIRST;
    for (;;) {
      let raw;
      try {
        raw = await this.bounded(() => this.gladys.getConfig());
      } catch (err) {
        if (conn !== this.connGen) return;
        this.logger.warn(
          `Configuration not read (${err?.name ?? 'Error'}); retry in ${delay / SECOND} s`,
        );
        await this.setStatus(
          false,
          M.configRetry({ seconds: Math.round(delay / SECOND) }),
          this.gen,
        );
        await this.sleep(delay);
        if (conn !== this.connGen) return;
        delay = Math.min(delay * 2, CONFIG_RETRY_MAX);
        continue;
      }
      if (conn !== this.connGen) return;
      await this.start(raw);
      return;
    }
  }

  async disconnected() {
    this.connGen += 1;
    await this.stop();
  }

  /**
   * Apply a configuration. Configurations saved in a row apply one after the
   * other, the last one winning.
   */
  start(raw) {
    this.pendingStart = { raw };
    if (!this.starting) {
      this.starting = (async () => {
        try {
          while (this.pendingStart) {
            const { raw: next } = this.pendingStart;
            this.pendingStart = undefined;
            await this.applyConfig(next);
          }
        } finally {
          this.starting = null;
        }
      })();
    }
    return this.starting;
  }

  async stop() {
    this.gen += 1;
    this.cancelTimers();
    await this.persist();
  }

  /** Waits for the start in progress and the request in flight (tests). */
  async idle() {
    while (this.starting || this.inflight) {
      await this.starting;
      await this.inflight;
    }
  }

  cancelTimers() {
    if (this.cycleTimer) this.timers.clearTimeout(this.cycleTimer);
    this.cycleTimer = null;
    if (this.reloadTimer) this.timers.clearTimeout(this.reloadTimer);
    this.reloadTimer = null;
    for (const sleep of this.sleeps) {
      this.timers.clearTimeout(sleep.timer);
      sleep.resolve();
    }
    this.sleeps.clear();
  }

  /** A wait on the injected timers, released at once by a stop. */
  sleep(ms) {
    return new Promise((resolve) => {
      const entry = { resolve };
      entry.timer = this.timers.setTimeout(
        () => {
          this.sleeps.delete(entry);
          resolve();
        },
        Math.max(0, ms),
      );
      this.sleeps.add(entry);
    });
  }

  /**
   * The interval of the rounds, in ms: the one configured, stretched when the
   * planned requests (one arrivals request per stop per round, one alerts
   * request per stop every 5 minutes) would not fit 90 % of the daily budget.
   */
  plannedInterval(config) {
    const stops = config.watches.length;
    let seconds = config.refreshSeconds;
    if (stops > 0 && config.appId) {
      const alertsPerDay = (stops * DAY) / ALERTS_INTERVAL;
      const room = config.dailyBudget * BUDGET_SHARE - alertsPerDay;
      seconds = Math.max(seconds, Math.ceil((86400 * stops) / room));
    }
    return seconds * SECOND;
  }

  async applyConfig(raw) {
    this.gen += 1;
    const gen = this.gen;
    this.cancelTimers();
    const config = normalizeConfig(raw);
    const before = this.config?.appId ?? null;
    this.config = config;
    if (before && config.appId !== before) this.liftAppIdPauses();
    this.interval = this.plannedInterval(config);
    this.load();
    this.scheduleReload(gen);
    for (const error of config.errors) {
      this.logger.warn(`Configuration: field ${error.field} refused (${error.code})`);
    }
    // A refusal holds the refused AppID only (`isRefused`): another AppID is
    // tried at once, even when its prints match. The pauses of the web
    // services (5xx, Retry-After) stay; those the old AppID earned (429, a
    // 401/403 without the text of the service) go (`liftAppIdPauses`).
    await this.publishDevices();
    if (gen !== this.gen) return;
    if (config.watches.length === 0) {
      const errors = configErrors(config.errors);
      await this.setStatus(
        false,
        { en: `${M.noWatch.en} ${errors.en}`.trim(), fr: `${M.noWatch.fr} ${errors.fr}`.trim() },
        gen,
      );
      return;
    }
    // Forget what the changed watches saw; keep what the others saw.
    const fingerprints = new Map(
      config.watches.map((watch) => [watchKey(watch), this.fingerprint(watch)]),
    );
    for (const map of [this.results, this.learnt, this.missing, this.erroring]) {
      for (const [key, entry] of [...map]) {
        if (entry.fingerprint !== fingerprints.get(key)) map.delete(key);
      }
    }
    if (this.dataTells === null) await this.checkData();
    if (gen !== this.gen) return;
    const changed =
      this.lastFingerprints !== null &&
      JSON.stringify([...fingerprints]) !== JSON.stringify([...this.lastFingerprints]);
    this.lastFingerprints = fingerprints;
    if (changed) this.alertsDue.clear();

    // When is the first round due? One clock read for the decision.
    const wall = this.now();
    const mono = this.monotonic();
    let wait = 0;
    const last = this.persisted.lastAttemptAt;
    if (!changed) {
      if (this.lastAttemptMono !== null) {
        // A round already ran in this process: its monotonic time decides.
        wait = Math.max(0, this.lastAttemptMono + this.interval - mono);
      } else if (!this.dataTells) {
        // /data cannot tell the last attempt: a restart never reads at once.
        wait = Math.max(0, this.startMono + REFRESH_MIN * SECOND - mono);
      } else if (isTime(last)) {
        wait = Math.max(0, last + this.interval - wall);
      }
    }
    for (const service of SERVICES) {
      const pause = this.persisted.pause[service];
      if (!pause || !isTime(pause.until) || pause.until <= wall) continue;
      if (pause.until - wall > PAUSE_BELIEVED) continue;
      // A pause the AppID of an earlier run earned does not hold this one.
      if (pause.print && !this.pauseHolds(pause.print, config.appId)) {
        this.liftPause(service);
        continue;
      }
      const until = mono + (pause.until - wall);
      if (this.pauseUntilMono[service] === null || this.pauseUntilMono[service] < until) {
        this.pauseUntilMono[service] = until;
      }
    }
    this.nextDueMono = mono + wait;
    await this.updateStatus(gen);
    if (gen !== this.gen) return;
    this.scheduleCycle(Math.min(wait, this.interval), gen);
  }

  /**
   * Whether a pause is the AppID's (429, 401/403 without the text, an error
   * inside a 200), not the service's.
   */
  isAppIdPause(pause) {
    return (
      pause.kind === 'rate' ||
      pause.kind === 'api_error' ||
      (pause.kind === 'http' && [401, 403].includes(pause.status))
    );
  }

  /** The two prints of the AppID a pause carries (two labels, 8 bits each). */
  pausePrints(key) {
    return key ? { a: this.print('pause-a', key), b: this.print('pause-b', key) } : null;
  }

  /** Whether a pause print is the AppID's: both prints must match. */
  pauseHolds(print, key) {
    const p = this.pausePrints(key);
    return Boolean(p) && print.a === p.a && print.b === p.b;
  }

  liftPause(service) {
    const pause = this.persisted.pause[service];
    if (!pause) return;
    this.pauseUntilMono[service] = null;
    pause.until = null;
    pause.status = null;
    delete pause.print;
  }

  /** Another AppID: the pauses and 429 levels the old one earned go; the service's stay. */
  liftAppIdPauses() {
    for (const service of SERVICES) {
      const pause = this.persisted.pause[service];
      if (!pause) continue;
      if (this.isAppIdPause(pause)) this.liftPause(service);
      pause.level429 = 0;
    }
  }

  /**
   * Whether /data tells when the service was last read: readable, with no
   * date in the future, and writable (checked by writing it back before any
   * read).
   */
  async checkData() {
    const last = this.persisted.lastAttemptAt;
    if (this.storeStatus === 'unreadable') this.dataTells = false;
    else if (isTime(last) && last > this.now()) {
      this.logger.warn('The last attempt in /data is in the future: not believed');
      this.dataTells = false;
    } else {
      // Readable is not enough: a /data that cannot be written would keep an
      // old attempt time and let every restart read. A slow save does not
      // tell either (the safe side), but only a failure is said as one.
      this.dataTells = await this.persist();
      if (this.lastSaveFailed) this.saveFailed = true;
    }
  }

  scheduleCycle(delay, gen) {
    if (gen !== this.gen) return;
    if (this.cycleTimer) this.timers.clearTimeout(this.cycleTimer);
    this.cycleTimer = this.timers.setTimeout(
      () => {
        this.cycleTimer = null;
        this.runCycle(gen).catch((err) => {
          this.logger.error(`Read failed (${err?.name ?? 'Error'})`);
          // Never left without a next round: armed again at the interval.
          if (gen === this.gen && this.config) {
            this.nextDueMono = this.monotonic() + this.interval;
            this.scheduleCycle(this.interval, gen);
          }
        });
      },
      Math.max(0, delay),
    );
  }

  load() {
    if (this.loaded) return;
    this.loaded = true;
    const { status, persisted } = this.readStore();
    this.storeStatus = status;
    if (status === 'unreadable') {
      this.logger.warn(
        'The state file of /data is unreadable: left untouched, running from memory',
      );
    }
    this.persisted = persisted;
  }

  /** One read of /data, checked field by field: `{ status, persisted }`. */
  readStore() {
    let result;
    try {
      result = this.store.load();
    } catch {
      result = { status: 'unreadable', data: {} };
    }
    const data = result.status === 'unreadable' ? {} : (result.data ?? {});
    const persisted = this.emptyState();
    const object = (value) =>
      value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    if (typeof data.salt === 'string' && /^[0-9a-f]{32}$/.test(data.salt)) {
      persisted.salt = data.salt;
    }
    if (isTime(data.lastAttemptAt)) persisted.lastAttemptAt = data.lastAttemptAt;
    const today = portlandDay(this.now());
    const tomorrow = portlandDay(this.now() + DAY);
    const q = data.quota;
    if (
      q &&
      typeof q.day === 'string' &&
      DAY_PATTERN.test(q.day) &&
      // A day after tomorrow is not believed (a wrong clock wrote it).
      q.day <= tomorrow &&
      Number.isInteger(q.count) &&
      q.count >= 0 &&
      q.count <= 2 * BUDGET_MAX
    ) {
      // The day and the count only: no print of the AppID (a key written by
      // an older version is dropped).
      persisted.quota = { day: q.day < today ? today : q.day, count: q.day < today ? 0 : q.count };
    }
    const r = data.refused;
    if (
      r &&
      typeof r.a === 'string' &&
      typeof r.b === 'string' &&
      PRINT.test(r.a) &&
      PRINT.test(r.b)
    ) {
      persisted.refused = { a: r.a, b: r.b };
    }
    for (const service of SERVICES) {
      const p = object(data.pause)[service];
      if (!p || typeof p !== 'object') continue;
      const level = (n) => (Number.isInteger(n) && n >= 0 && n <= 30 ? n : 0);
      persisted.pause[service] = {
        until: isTime(p.until) ? p.until : null,
        kind: PAUSE_KINDS.includes(p.kind) ? p.kind : 'rate',
        status: Number.isInteger(p.status) && p.status >= 100 && p.status <= 599 ? p.status : null,
        level429: level(p.level429),
        level5xx: level(p.level5xx),
        // Only the pause of the AppID (429, 401/403) carries a print of it.
        ...(p.print && PRINT.test(p.print.a) && PRINT.test(p.print.b)
          ? { print: { a: p.print.a, b: p.print.b } }
          : {}),
      };
    }
    for (const [key, watch] of Object.entries(object(data.watches))) {
      if (!WATCH_KEY.test(key) || !watch || typeof watch.fingerprint !== 'string') continue;
      const seen = {};
      for (const [id, at] of Object.entries(object(watch.seen)).slice(0, SEEN_MAX)) {
        if (/^\d{1,12}$/.test(id) && isTime(at)) seen[id] = at;
      }
      persisted.watches[key] = { fingerprint: watch.fingerprint, seen };
    }
    return { status: result.status, persisted };
  }

  /**
   * An unreadable /data is read again every 10 s, one read at a time, on its
   * own timer (never on the path of a read or of the button). Once readable,
   * its state and the memory's are merged on the safe side.
   */
  scheduleReload(gen) {
    if (this.storeStatus !== 'unreadable' || this.reloadTimer || gen !== this.gen) return;
    this.reloadTimer = this.timers.setTimeout(() => {
      this.reloadTimer = null;
      if (gen !== this.gen) return;
      const { status, persisted } = this.readStore();
      if (status === 'unreadable') {
        this.scheduleReload(gen);
        return;
      }
      this.adopt(persisted);
      this.storeStatus = status;
      this.logger.info('The state file of /data is readable again: merged');
      this.persist().catch(() => {});
    }, RELOAD_DELAY);
  }

  /**
   * Takes the state read from /data (and its salt), keeping what memory
   * learnt meanwhile: the larger count of the day, the later pause, a refusal
   * seen in memory, a refusal of the file lifted by a success in memory.
   */
  adopt(file) {
    const mem = this.persisted;
    const config = this.config;
    const key = config?.appId ?? null;
    const wall = this.now();
    const today = portlandDay(wall);
    const memFingerprints = new Map(
      (config?.watches ?? []).map((w) => [watchKey(w), this.fingerprint(w)]),
    );
    const memRefusedHeld = this.isRefused();
    this.persisted = file;
    const count = (q) => (q && q.day === today ? q.count : 0);
    const most = Math.max(count(mem.quota), count(file.quota));
    if (key) file.quota = { day: today, count: most };
    if (key && memRefusedHeld) {
      file.refused = this.refusedPrints(key);
    } else if (key && this.accepted === key) {
      // The service accepted the current AppID in this process: the refusal is old.
      file.refused = null;
    }
    for (const service of SERVICES) {
      const m = mem.pause[service];
      const f = file.pause[service];
      if (m && isTime(m.until) && (!f || !isTime(f.until) || f.until < m.until)) {
        file.pause[service] = m;
        // The prints of memory were made with the salt of memory.
        if (m.print && key) m.print = this.pausePrints(key);
      }
    }
    if (isTime(mem.lastAttemptAt) && !(file.lastAttemptAt >= mem.lastAttemptAt)) {
      file.lastAttemptAt = mem.lastAttemptAt;
    }
    // The maps of memory follow the salt of the file.
    for (const watch of config?.watches ?? []) {
      const wk = watchKey(watch);
      const next = this.fingerprint(watch);
      for (const map of [this.results, this.learnt, this.missing, this.erroring]) {
        const entry = map.get(wk);
        if (entry && entry.fingerprint === memFingerprints.get(wk)) entry.fingerprint = next;
      }
      this.lastFingerprints?.set(wk, next);
    }
  }

  /** A salted fingerprint of a watch: never its id in clear in /data. */
  fingerprint(watch) {
    return createHash('sha256')
      .update(JSON.stringify([this.persisted.salt, watch.kind, watch.id]))
      .digest('hex')
      .slice(0, 32);
  }

  /** A salted 8-bit print of the AppID under a label: never enough to find it back. */
  print(label, key) {
    if (!key) return null;
    return createHash('sha256')
      .update(`${this.persisted.salt}\u0000${label}\u0000${key}`)
      .digest('hex')
      .slice(0, 2);
  }

  /**
   * The two prints of a refused AppID (two labels, 8 bits each): after a
   * restart, another AppID is held only when both match (1 in 65,536).
   */
  refusedPrints(key) {
    return key ? { a: this.print('refused-a', key), b: this.print('refused-b', key) } : null;
  }

  /**
   * Whether the current AppID stands refused. In the process, the refused
   * AppID itself decides (memory only): a new one is always tried. From /data
   * only, both prints must match.
   */
  isRefused() {
    const key = this.config?.appId;
    if (!key) return false;
    if (this.refusedKey !== undefined) return this.refusedKey === key;
    const r = this.persisted.refused;
    if (!r) return false;
    const p = this.refusedPrints(key);
    return r.a === p.a && r.b === p.b;
  }

  /**
   * A call to Gladys, never waited for more than 10 s: a Gladys that does
   * not answer never holds a round. Rejects when late, as a failed call.
   */
  async bounded(fn) {
    let timer;
    const late = new Promise((_, reject) => {
      timer = this.timers.setTimeout(
        () => reject(new Error('Gladys did not answer')),
        GLADYS_BOUND,
      );
    });
    try {
      return await Promise.race([Promise.resolve().then(fn), late]);
    } finally {
      this.timers.clearTimeout(timer);
    }
  }

  /**
   * Saves /data without ever waiting more than SAVE_BOUND for it: true once
   * written. `lastSaveFailed` tells a failure from a save that is only late
   * (or not attempted: /data unreadable, left untouched); a late save that
   * fails afterwards is a failure, said when it does.
   */
  async persist() {
    this.lastSaveFailed = false;
    if (!this.loaded || this.storeStatus === 'unreadable') return false;
    let timer;
    const bound = new Promise((resolve) => {
      timer = this.timers.setTimeout(() => resolve('late'), SAVE_BOUND);
    });
    const failed = (err) =>
      this.logger.warn(`Saving /data failed (${err?.code ?? err?.name ?? 'Error'})`);
    try {
      const saving = Promise.resolve(this.store.save(this.persisted));
      const outcome = await Promise.race([saving.then(() => 'saved'), bound]);
      if (outcome === 'saved') return true;
      this.logger.warn('Saving /data is slow: going on without waiting');
      saving.catch((err) => {
        failed(err);
        this.saveFailed = true;
      });
      return false;
    } catch (err) {
      failed(err);
      this.lastSaveFailed = true;
      return false;
    } finally {
      this.timers.clearTimeout(timer);
    }
  }

  // --- Discovery, button -----------------------------------------------------

  /** The names the service gave the watches so far. */
  names() {
    const names = new Map();
    for (const [key, info] of this.learnt) if (info.name) names.set(key, info.name);
    return names;
  }

  async publishDevices() {
    const config = this.config ?? normalizeConfig(this.gladys.config);
    try {
      const names = this.names();
      this.publishedNames = JSON.stringify([...names]);
      await this.bounded(() =>
        this.gladys.publishDiscoveredDevices(buildDevices(this.gladys, config, names)),
      );
    } catch (err) {
      this.logger.warn(`Discovery not published (${err?.name ?? 'Error'})`);
    }
  }

  /** Discovery: the watches of the configuration, never a read. */
  scan() {
    return this.publishDevices();
  }

  /**
   * The button: what the last read of each watch gave. When the service
   * refused the AppID, it sends one arrivals request with it (counted in the
   * budget, 30 s at least after the previous request with the AppID): a
   * success lifts the refusal. It never reads otherwise.
   */
  async testConnection() {
    const config = this.config;
    if (!config) return M.starting;
    if (!config.appId || !this.isRefused() || config.watches.length === 0) {
      return this.composeStatus().message;
    }
    if (this.inRound) return M.busy;
    const gen = this.gen;
    const last = this.lastKeyedMono;
    if (last === null || this.monotonic() - last >= REFRESH_MIN * SECOND) {
      this.inRound = true;
      this.probing = true;
      try {
        await this.readArrivalsOf(gen, config.watches[0]);
      } finally {
        this.probing = false;
        this.inRound = false;
      }
      await this.persist();
    }
    await this.updateStatus(gen);
    return this.composeStatus().message;
  }

  // --- The read round --------------------------------------------------------

  async runCycle(gen) {
    if (gen !== this.gen) return;
    const mono0 = this.monotonic();
    const left = (this.nextDueMono ?? mono0) - mono0;
    if (left > 0) {
      this.scheduleCycle(Math.min(left + 5, this.interval), gen);
      await this.updateStatus(gen);
      return;
    }
    // A round (or the button) still running: this one comes right after it.
    if (this.inRound) {
      this.scheduleCycle(SECOND, gen);
      return;
    }
    this.inRound = true;
    try {
      await this.round(gen);
    } finally {
      this.inRound = false;
    }
  }

  /** One round: the arrivals of each stop, then the alerts when due. */
  async round(gen) {
    const start = this.monotonic();
    this.lastAttemptMono = start;
    this.nextDueMono = start + this.interval;
    // The time of the attempt is in /data before the first request.
    this.persisted.lastAttemptAt = this.now();
    // The next round is armed first: neither a slow /data nor a Gladys that
    // does not answer a publication holds it back.
    this.scheduleCycle(this.interval, gen);
    // Only a failure is said: neither a slow save (late, not lost) nor an
    // unreadable /data (left untouched, said on its own).
    await this.persist();
    this.saveFailed = this.lastSaveFailed;
    if (gen !== this.gen) return;
    this.roundErrors = new Set();
    this.roundErrorReads = 0;
    for (const watch of this.config.watches) {
      if (gen !== this.gen) return;
      await this.readArrivalsOf(gen, watch);
    }
    if (gen !== this.gen) return;
    // Every stop answered an error: the service itself is in trouble, so it
    // rests. One stop in error never stops the others (it backs off alone).
    if (
      this.roundErrorReads > 0 &&
      this.config.watches.every((watch) => this.roundErrors.has(watchKey(watch)))
    ) {
      this.startPause('arrivals', { kind: 'api_error' });
    }
    await this.readAllAlerts(gen, start);
    if (gen !== this.gen) return;
    await this.persist();
    if (this.lastSaveFailed) this.saveFailed = true;
    if (gen !== this.gen) return;
    if (this.publishedNames !== JSON.stringify([...this.names()])) {
      await this.publishDevices();
      if (gen !== this.gen) return;
    }
    await this.updateStatus(gen);
  }

  /** The pause left for a web service, in ms (0 when none). */
  pausedFor(service, mono = this.monotonic()) {
    const until = this.pauseUntilMono[service];
    return until === null ? 0 : Math.max(0, until - mono);
  }

  /** Why a web service cannot be asked now (before the budget), or null. */
  keyGuard(service) {
    if (!this.config.appId) return 'no_key';
    if (this.isRefused() && !(this.probing && service === 'arrivals')) return 'key_refused';
    if (this.pausedFor(service) > 0) return 'paused';
    return null;
  }

  /**
   * Today's count of requests, reset on a new Portland day. It follows the
   * AppID change: the quota is the web services', and no print of the good
   * AppID is kept in /data to tell another one.
   */
  quotaFor(wall = this.now()) {
    const day = portlandDay(wall);
    let q = this.persisted.quota;
    // A date before today starts a new day; a later one (the clock went back)
    // keeps counting on it, the safe side.
    if (!q || q.day < day) {
      q = { day, count: 0 };
      this.persisted.quota = q;
    }
    return q;
  }

  /**
   * A request with the AppID: refused when the budget of the day is spent;
   * else counted, and the count saved to /data, before it leaves.
   */
  async keyedCall(service, url, gen) {
    const q = this.quotaFor();
    if (q.count >= this.config.dailyBudget) return { ok: false, kind: 'budget' };
    q.count += 1;
    // Not written (the status says so): a restart may count the day from less.
    // A slow save (more than 2 s) is only late: not a failure.
    await this.persist();
    if (this.lastSaveFailed) this.saveFailed = true;
    if (gen !== this.gen) return null;
    this.lastKeyedMono = this.monotonic();
    return this.call(url, gen, service);
  }

  /**
   * One request, when its turn comes: after the one in flight, 1 s after the
   * start of the previous one. `null` when stopped meanwhile. A 429, a 5xx
   * or another unexpected status pauses the web service, even when the
   * configuration changed while the request was out.
   */
  async call(url, gen, service) {
    for (;;) {
      if (gen !== this.gen) return null;
      if (this.inflight) {
        await this.inflight;
        continue;
      }
      const wait = this.lastRequestMono + REQUEST_GAP - this.monotonic();
      if (wait > 0) {
        await this.sleep(wait);
        continue;
      }
      break;
    }
    // A pause started meanwhile (a late answer of an older round) holds this one.
    if (this.pausedFor(service) > 0) return { ok: false, kind: 'paused' };
    this.lastRequestMono = this.monotonic();
    const job = getJson(url, { fetchImpl: this.fetchImpl, timers: this.timers });
    this.inflight = job.then(
      () => {},
      () => {},
    );
    let result;
    try {
      result = await job;
    } finally {
      this.inflight = null;
    }
    // A 401/403 of the alerts is never a refusal: an unexpected answer there.
    if (!result.ok && result.kind === 'appid' && service !== 'arrivals') {
      result = { ...result, kind: 'http' };
    }
    if (!result.ok && ['rate', 'server', 'http'].includes(result.kind)) {
      this.startPause(service, result);
      if (gen !== this.gen) await this.persist();
    }
    return result;
  }

  /** Whether the `Date` of an answer is believable: `{ at }` or `{ kind }`. */
  freshness(answer) {
    const at = answer.serverDate;
    if (at === null || at === undefined) return { kind: 'no_date' };
    const skew = at - this.now();
    if (Math.abs(skew) > CLOCK_SKEW) {
      this.logger.warn('The Date of the answer differs from the local clock: not used');
      return { kind: 'clock', detail: Math.round(skew / MINUTE) };
    }
    return { at };
  }

  /** The service accepted the AppID on the arrivals: their pause and the refusal end. */
  answered() {
    this.accepted = this.config.appId;
    this.pauseUntilMono.arrivals = null;
    delete this.persisted.pause.arrivals;
    if (this.refusedKey !== undefined || this.persisted.refused) {
      this.refusedKey = undefined;
      this.persisted.refused = null;
      this.logger.info('The AppID was accepted again');
    }
  }

  /** The service refused the AppID (on the arrivals only). */
  refuse() {
    this.refusedKey = this.config.appId;
    this.persisted.refused = this.refusedPrints(this.config.appId);
    this.logger.warn('The web services refused the AppID: not sent again until it changes');
  }

  /** Whether the watch's id was found unknown less than 30 min ago. */
  isMissing(watch, mono) {
    const entry = this.missing.get(watchKey(watch));
    return !!entry && mono - entry.mono < MISSING_RETRY - ALERTS_SLACK;
  }

  /** Whether the stop answered an error inside a 200 a short while ago. */
  isErroring(watch, mono) {
    const entry = this.erroring.get(watchKey(watch));
    return !!entry && mono - entry.mono < entry.delay - ALERTS_SLACK;
  }

  /** A stop in error is read again later: 2 min, then twice as late, 30 min at most. */
  setErroring(watch) {
    const key = watchKey(watch);
    const fingerprint = this.fingerprint(watch);
    const before = this.erroring.get(key);
    const delay =
      before && before.fingerprint === fingerprint
        ? Math.min(before.delay * 2, ERROR_RETRY_MAX)
        : ERROR_RETRY_FIRST;
    this.erroring.set(key, { fingerprint, mono: this.monotonic(), delay });
  }

  setMissing(watch) {
    this.missing.set(watchKey(watch), {
      fingerprint: this.fingerprint(watch),
      mono: this.monotonic(),
    });
    this.logger.warn(`Watch ${watchKey(watch)}: the web services do not know its id`);
  }

  learnt_(watch) {
    const info = this.learnt.get(watchKey(watch));
    return info && info.fingerprint === this.fingerprint(watch) ? info : null;
  }

  learn(watch, info) {
    const key = watchKey(watch);
    const entry = this.learnt_(watch) ?? {
      fingerprint: this.fingerprint(watch),
      name: null,
      routes: [],
      queryAt: null,
    };
    if (info.name) entry.name = info.name;
    if (info.queryAt) entry.queryAt = info.queryAt;
    for (const route of info.routes ?? []) {
      if (!entry.routes.includes(route) && entry.routes.length < 10) entry.routes.push(route);
    }
    this.learnt.set(key, entry);
  }

  /** The arrivals of one watched stop: one request. */
  async readArrivalsOf(gen, watch) {
    const key = watchKey(watch);
    const guard = this.keyGuard('arrivals');
    if (guard) {
      this.recordFailure(watch, 'dep', { kind: guard });
      return;
    }
    if (!this.probing && this.isMissing(watch, this.monotonic())) {
      this.recordFailure(watch, 'dep', { kind: 'stop_missing' });
      return;
    }
    if (!this.probing && this.isErroring(watch, this.monotonic())) {
      this.roundErrors.add(key);
      this.recordFailure(watch, 'dep', { kind: 'api_error' });
      return;
    }
    const url = arrivalsUrl(this.config.appId, watch.id, this.urls.arrivals);
    const answer = await this.keyedCall('arrivals', url, gen);
    if (answer === null || gen !== this.gen) return;
    if (!answer.ok) {
      this.logger.warn(`Watch ${key}: arrivals not read (${answer.kind})`);
      if (answer.kind === 'appid') {
        this.refuse();
        this.recordFailure(watch, 'dep', { kind: 'key_refused' });
      } else {
        this.recordFailure(watch, 'dep', answer);
      }
      return;
    }
    const fresh = this.freshness(answer);
    if (fresh.kind) {
      this.recordFailure(watch, 'dep', fresh);
      return;
    }
    const read = readArrivals(answer.json);
    if (!read.ok) {
      this.logger.warn(`Watch ${key}: arrivals not published (${read.kind})`);
      if (read.kind === 'stop_missing') {
        // An error for this stop: the AppID went through.
        this.answered();
        this.setMissing(watch);
      } else if (read.kind === 'api_error') {
        // An error inside a 200 is no refusal. When it names the AppID, the
        // service rests (the AppID is the same for every stop); otherwise
        // this stop alone is read less often, the others go on.
        this.roundErrors.add(key);
        this.roundErrorReads += 1;
        if (namesAppId(answer.json)) this.startPause('arrivals', read);
        else this.setErroring(watch);
      }
      this.recordFailure(watch, 'dep', read);
      return;
    }
    this.answered();
    // The time of the answer must agree with its Date (both are the server's),
    // and never go back: an older copy is not news.
    const before = this.learnt_(watch)?.queryAt ?? null;
    if (Math.abs(read.at - fresh.at) > STAMP_SKEW || (before !== null && read.at <= before)) {
      this.recordFailure(watch, 'dep', { kind: 'stale' });
      return;
    }
    const result = departures(watch, read, read.at);
    if (!result.ok) {
      if (result.kind === 'stop_missing') this.setMissing(watch);
      this.recordFailure(watch, 'dep', result);
      return;
    }
    this.missing.delete(key);
    this.erroring.delete(key);
    this.learn(watch, { name: result.name, routes: result.routes, queryAt: read.at });
    await this.onDepartures(watch, result.departures, read.at, gen);
  }

  async onDepartures(watch, list, at, gen) {
    const count = countWithin(list);
    const language = this.config.language;
    this.setResult(watch, 'dep', {
      ok: true,
      readAt: at,
      readMono: this.monotonic(),
      count,
      next: list[0] ?? null,
    });
    const ids = watchIds(this.gladys, watch);
    if (!this.isCreated(ids) || gen !== this.gen) return;
    // Every value at every read: a departure gone is replaced by its text
    // "no departure", never left behind.
    const states = [
      {
        device_feature_external_id: ids.feature(FEATURES.NEXT),
        text: departureText(list[0], at, language, 'next'),
      },
      {
        device_feature_external_id: ids.feature(FEATURES.SECOND),
        text: departureText(list[1], at, language, 'second'),
      },
      { device_feature_external_id: ids.feature(FEATURES.DEPARTURES), state: count },
      {
        device_feature_external_id: ids.feature(FEATURES.SUMMARY),
        text: summary(list, at, language),
      },
    ];
    try {
      await this.bounded(() => this.gladys.publishStates(states));
    } catch (err) {
      this.logger.warn(
        `Watch ${watchKey(watch)}: departures not published (${err?.name ?? 'Error'})`,
      );
    }
  }

  isCreated(ids) {
    return !!this.gladys.devices?.some((device) => device.external_id === ids.device);
  }

  /** The routes the alerts of a watch are asked for: its filter, else the routes seen there. */
  alertRoutes(watch) {
    if (watch.routes.length > 0) return watch.routes;
    return this.learnt_(watch)?.routes ?? [];
  }

  /**
   * The alerts of each watch that is due (every 5 min; a round within 5 s of
   * it counts), one request each with the AppID; secondary: a failure there
   * is spaced out and never holds the arrivals. A watch skipped (pause,
   * refused AppID, spent budget) stays due.
   */
  async readAllAlerts(gen, start) {
    for (const watch of this.config.watches) {
      if (gen !== this.gen) return;
      const key = watchKey(watch);
      const due = this.alertsDue.get(key);
      if (due && start < due.dueMono - ALERTS_SLACK) continue;
      const guard = this.keyGuard('alerts');
      if (guard) {
        this.recordFailure(watch, 'alerts', { kind: guard });
        continue;
      }
      const url = alertsUrl(this.config.appId, watch.id, this.alertRoutes(watch), this.urls.alerts);
      const answer = await this.keyedCall('alerts', url, gen);
      if (answer === null || gen !== this.gen) return;
      if (!answer.ok) {
        if (!['paused', 'budget'].includes(answer.kind)) this.alertsFailed(key, start);
        this.logger.warn(`Watch ${key}: alerts not read (${answer.kind})`);
        this.recordFailure(watch, 'alerts', answer);
        continue;
      }
      const fresh = this.freshness(answer);
      const read = fresh.kind ? null : readAlerts(answer.json);
      let kind = fresh.kind ?? (read.ok ? null : read.kind);
      if (!kind && read.at !== null && Math.abs(read.at - fresh.at) > STAMP_SKEW) kind = 'stale';
      if (kind) {
        if (kind === 'api_error') this.startPause('alerts', { kind });
        this.alertsFailed(key, start);
        this.logger.warn(`Watch ${key}: alerts not published (${kind})`);
        this.recordFailure(watch, 'alerts', { kind, detail: fresh.detail });
        continue;
      }
      this.pauseUntilMono.alerts = null;
      delete this.persisted.pause.alerts;
      this.alertsDue.set(key, { dueMono: start + ALERTS_INTERVAL, level: 0 });
      const at = read.at ?? fresh.at;
      // An alert whose end has passed is no longer in effect.
      const current = read.alerts.filter((a) => a.end === null || a.end > at);
      await this.onAlerts(watch, current, at, gen);
    }
  }

  /** A failed alerts read: the next one 5 min later, then doubled, bounded to 1 h. */
  alertsFailed(key, start) {
    const level = Math.min((this.alertsDue.get(key)?.level ?? 0) + 1, 10);
    const delay = Math.min(ALERTS_INTERVAL * 2 ** (level - 1), ALERTS_RETRY_MAX);
    this.alertsDue.set(key, { dueMono: start + delay, level });
  }

  async onAlerts(watch, alerts, at, gen) {
    this.setResult(watch, 'alerts', {
      ok: true,
      readAt: at,
      readMono: this.monotonic(),
      count: alerts.length,
    });
    const ids = watchIds(this.gladys, watch);
    if (this.isCreated(ids)) {
      try {
        await this.bounded(() =>
          this.gladys.publishStates([
            { device_feature_external_id: ids.feature(FEATURES.ALERTS), state: alerts.length },
            {
              device_feature_external_id: ids.feature(FEATURES.ALERT_TEXT),
              text: alertText(alerts, this.config.language),
            },
          ]),
        );
      } catch (err) {
        this.logger.warn(
          `Watch ${watchKey(watch)}: alerts not published (${err?.name ?? 'Error'})`,
        );
      }
    }
    if (gen !== this.gen) return;
    await this.announceNew(watch, alerts, at, gen);
  }

  /**
   * The scene trigger: an alert seen for the first time at this watch whose
   * beginning is known and within the 24 h before the read. The first read
   * of a watch (or of a changed one, or after an unreadable /data) only
   * learns what is there.
   */
  async announceNew(watch, alerts, at, gen) {
    const key = watchKey(watch);
    const fingerprint = this.fingerprint(watch);
    const wall = this.now();
    const previous = this.persisted.watches[key];
    const baseline = !previous || previous.fingerprint !== fingerprint;
    const seen = baseline ? {} : previous.seen;
    const fresh = [];
    if (!baseline) {
      for (const alert of sortAlerts(alerts)) {
        if (seen[alert.id] !== undefined) continue;
        if (alert.begin === null || alert.begin > at + 5 * MINUTE) continue;
        if (at - alert.begin <= FRESH_ALERT) fresh.push(alert);
      }
    }
    // An alert that begins later is not "seen": it is announced at its beginning.
    for (const alert of alerts) {
      if (alert.begin !== null && alert.begin > at + 5 * MINUTE) continue;
      seen[alert.id] = wall;
    }
    // Bounded: entries not seen for 7 days go, then the oldest past SEEN_MAX.
    const kept = Object.entries(seen)
      .filter(([, when]) => wall - when <= SEEN_KEEP)
      .sort((a, b) => b[1] - a[1])
      .slice(0, SEEN_MAX);
    this.persisted.watches[key] = { fingerprint, seen: Object.fromEntries(kept) };
    // The ids reach /data before the events leave: a process killed while
    // sending never announces them a second time.
    if (fresh.length > 0) await this.persist();
    const device = watchIds(this.gladys, watch).device;
    for (const alert of fresh.slice(0, SCENE_EVENTS_PER_READ)) {
      if (gen !== this.gen) return;
      try {
        await this.bounded(() =>
          this.gladys.publishSceneEvent(SCENE_TRIGGER, sceneData(device, alert)),
        );
      } catch (err) {
        this.logger.warn(`Watch ${key}: scene event not sent (${err?.name ?? 'Error'})`);
      }
    }
  }

  setResult(watch, part, value) {
    const key = watchKey(watch);
    const fingerprint = this.fingerprint(watch);
    const before = this.results.get(key);
    const entry =
      before && before.fingerprint === fingerprint
        ? before
        : { fingerprint, dep: null, alerts: null };
    entry[part] = value;
    this.results.set(key, entry);
  }

  recordFailure(watch, part, result) {
    const before = this.results.get(watchKey(watch));
    const kept = before && before.fingerprint === this.fingerprint(watch) ? before[part] : null;
    this.setResult(watch, part, {
      ok: false,
      failure: { kind: result.kind, status: result.status, detail: result.detail },
      // The last success, for the status: data from then.
      lastOkAt: kept?.ok ? kept.readAt : (kept?.lastOkAt ?? null),
      lastOkMono: kept?.ok ? kept.readMono : (kept?.lastOkMono ?? null),
    });
  }

  startPause(service, result) {
    const pause = this.persisted.pause[service] ?? {
      until: null,
      kind: null,
      status: null,
      level429: 0,
      level5xx: 0,
    };
    const wall = this.now();
    let duration;
    if (result.kind === 'rate') {
      pause.level429 = Math.min(pause.level429 + 1, 30);
      duration = PAUSE_429_FIRST * 2 ** (pause.level429 - 1);
    } else {
      pause.level5xx = Math.min(pause.level5xx + 1, 30);
      duration = PAUSE_5XX_FIRST * 2 ** (pause.level5xx - 1);
    }
    if (Number.isFinite(result.retryAfter) && result.retryAfter > duration) {
      duration = result.retryAfter;
    }
    duration = Math.min(PAUSE_MAX, Math.max(PAUSE_MIN, duration));
    pause.kind = result.kind;
    pause.status = Number.isInteger(result.status) ? result.status : null;
    // The pause of the AppID (429, 401/403 without the text) carries a salted
    // 8-bit prints of it, for as long as the pause lasts: after a restart,
    // another AppID is not held by it.
    if (this.isAppIdPause(pause)) {
      pause.print = this.pausePrints(this.config.appId);
    } else {
      delete pause.print;
    }
    const mono = this.monotonic();
    // A shorter pause never replaces a longer one.
    this.pauseUntilMono[service] = Math.max(this.pauseUntilMono[service] ?? 0, mono + duration);
    pause.until = wall + (this.pauseUntilMono[service] - mono);
    this.persisted.pause[service] = pause;
  }

  // --- Status ----------------------------------------------------------------

  /** Departures older than this are said stale: 3 intervals, 5 minutes at least. */
  staleAfter() {
    return Math.max(3 * this.interval, 5 * MINUTE);
  }

  composeStatus() {
    const config = this.config;
    if (!config) return { connected: false, message: M.starting };
    // What concerns the whole integration comes first (pauses, AppID, /data,
    // configuration), then one line per stop: a long list of failing stops is
    // shortened, never the warnings.
    const lines = { en: [], fr: [] };
    const push = (en, fr) => {
      lines.en.push(en);
      lines.fr.push(fr);
    };
    const mono = this.monotonic();
    const wall = this.now();
    const toWall = (m) => wall + (m - mono);
    const staleAfter = this.staleAfter();
    const alertsStale = ALERTS_RETRY_MAX + 10 * MINUTE;
    let anyOk = false;
    for (const service of SERVICES) {
      const paused = this.pausedFor(service, mono);
      if (paused <= 0) continue;
      const kind = this.persisted.pause[service]?.kind ?? 'rate';
      const status = this.persisted.pause[service]?.status ?? null;
      push(
        `${serviceName(service, 'en')}: ${failure(kind, status, 'en')}; paused until ${formatTime(wall + paused, 'en')}.`,
        `${serviceName(service, 'fr')} : ${failure(kind, status, 'fr')} ; en pause jusqu'à ${formatTime(wall + paused, 'fr')}.`,
      );
    }
    if (!config.appId) {
      push(`AppID: ${failure('no_key', null, 'en')}.`, `AppID : ${failure('no_key', null, 'fr')}.`);
    } else {
      if (this.isRefused()) {
        push(
          `AppID: ${failure('key_refused', null, 'en')}.`,
          `AppID : ${failure('key_refused', null, 'fr')}.`,
        );
      }
      const q = this.persisted.quota;
      const used = q && q.day === portlandDay(wall) ? q.count : 0;
      push(
        `AppID: ${used} of ${config.dailyBudget} requests today (Portland date).`,
        `AppID : ${used} requêtes sur ${config.dailyBudget} aujourd'hui (date de Portland).`,
      );
    }
    const why = (f) => {
      const text = { en: failure(f.kind, f.status, 'en'), fr: failure(f.kind, f.status, 'fr') };
      if (f.kind === 'clock' && Number.isFinite(f.detail)) {
        text.en += ` (${f.detail > 0 ? '+' : ''}${f.detail} min)`;
        text.fr += ` (${f.detail > 0 ? '+' : ''}${f.detail} min)`;
      }
      return text;
    };
    const since = (r, limit) =>
      r.lastOkAt !== null
        ? {
            en: `; last data ${formatTime(r.lastOkAt, 'en')}${mono - r.lastOkMono > limit ? ', stale' : ''}, nothing published since`,
            fr: ` ; dernières données ${formatTime(r.lastOkAt, 'fr')}${mono - r.lastOkMono > limit ? ', périmées' : ''}, rien publié depuis`,
          }
        : { en: '; no data yet', fr: ' ; pas encore de données' };
    const names = this.names();
    const stopTexts = [];
    for (const watch of config.watches) {
      const key = watchKey(watch);
      const name = {
        en: watchLabel(watch, 'en', names.get(key)),
        fr: watchLabel(watch, 'fr', names.get(key)),
      };
      const result = this.results.get(key);
      const dep = result?.dep ?? null;
      const alerts = result?.alerts ?? null;
      let depText;
      let depShort = null;
      let alertsShort = null;
      if (!dep) depText = { en: 'departures not read yet', fr: 'départs pas encore lus' };
      else if (dep.ok) {
        const stale = mono - dep.readMono > staleAfter;
        if (!stale) anyOk = true;
        const next = dep.next
          ? {
              en: `next in ${dep.next.minutes} min (${labelOf(dep.next, 'en')})`,
              fr: `prochain dans ${dep.next.minutes} min (${labelOf(dep.next, 'fr')})`,
            }
          : { en: 'no predicted departure', fr: 'aucun départ prévu' };
        depText = {
          en: `${next.en}, ${dep.count} departure(s) within 30 min, read ${formatTime(dep.readAt, 'en')}${stale ? ' (stale)' : ''}`,
          fr: `${next.fr}, ${dep.count} départ(s) dans les 30 min, lu ${formatTime(dep.readAt, 'fr')}${stale ? ' (périmé)' : ''}`,
        };
      } else {
        const w = why(dep.failure);
        const s = since(dep, staleAfter);
        depText = { en: `departures: ${w.en}${s.en}`, fr: `départs : ${w.fr}${s.fr}` };
        depShort = { en: `departures: ${w.en}`, fr: `départs : ${w.fr}` };
      }
      let alertsText;
      if (!alerts) alertsText = { en: 'alerts not read yet', fr: 'alertes pas encore lues' };
      else if (alerts.ok) {
        const stale = mono - alerts.readMono > alertsStale;
        alertsText = {
          en: `${alerts.count} alert(s), read ${formatTime(alerts.readAt, 'en')}${stale ? ' (stale)' : ''}`,
          fr: `${alerts.count} alerte(s), lu ${formatTime(alerts.readAt, 'fr')}${stale ? ' (périmé)' : ''}`,
        };
      } else {
        const w = why(alerts.failure);
        const s = since(alerts, alertsStale);
        alertsText = { en: `alerts: ${w.en}${s.en}`, fr: `alertes : ${w.fr}${s.fr}` };
        alertsShort = { en: `alerts: ${w.en}`, fr: `alertes : ${w.fr}` };
      }
      stopTexts.push({ name, depText, alertsText, depShort, alertsShort });
    }
    // Devices of ids no longer watched: never updated again.
    const current = new Set(config.watches.map((w) => watchIds(this.gladys, w).device));
    const old = (this.gladys.devices ?? []).filter(
      (d) => isWatchDevice(this.gladys, d?.external_id) && !current.has(d.external_id),
    );
    if (old.length > 0) {
      const list = old.map((d) => d.name).join(', ');
      push(
        `Not updated any more (no longer in the configuration), delete in Gladys: ${list}.`,
        `Plus mis à jour (retiré de la configuration), à supprimer dans Gladys : ${list}.`,
      );
    }
    if (this.interval > config.refreshSeconds * SECOND) {
      const seconds = Math.round(this.interval / SECOND);
      push(
        `Reads every ${seconds} s (not ${config.refreshSeconds} s) to fit the daily budget.`,
        `Lectures toutes les ${seconds} s (pas ${config.refreshSeconds} s) pour tenir le budget quotidien.`,
      );
    }
    if (this.nextDueMono !== null) {
      push(
        `Next read ${formatTime(toWall(this.nextDueMono), 'en')}.`,
        `Prochaine lecture ${formatTime(toWall(this.nextDueMono), 'fr')}.`,
      );
    }
    if (config.errors.length > 0) {
      const errors = configErrors(config.errors);
      push(`Configuration: ${errors.en}.`, `Configuration : ${errors.fr}.`);
    }
    if (this.dataTells === false && this.lastAttemptMono === null) {
      push(
        '/data does not tell when the web services were last read: the first read waits 30 s after the start.',
        '/data ne dit pas quand les services web ont été lus : la première lecture attend 30 s après le démarrage.',
      );
    }
    if (this.saveFailed) {
      push(
        'The state could not be written in /data: a restart may read sooner than the interval and count the requests of the day from 0.',
        "L'état n'a pas pu être écrit dans /data : un redémarrage peut lire plus tôt que l'intervalle et recompter les requêtes du jour depuis 0.",
      );
    }
    if (this.storeStatus === 'unreadable') {
      push(
        'The state file of /data is unreadable: left untouched, the integration runs from memory (requests of the day counted from 0).',
        "Le fichier d'état de /data est illisible : laissé tel quel, l'intégration tourne en mémoire (requêtes du jour comptées depuis 0).",
      );
    }
    const line = (t, lang) =>
      lang === 'en'
        ? `${t.name.en}: ${t.depText.en}; ${t.alertsText.en}.`
        : `${t.name.fr} : ${t.depText.fr} ; ${t.alertsText.fr}.`;
    // Shortened: what failed, not since when, and stops that failed alike in one line.
    const grouped = (lang) => {
      const groups = new Map();
      for (const t of stopTexts) {
        const dep = (t.depShort ?? t.depText)[lang];
        const alerts = (t.alertsShort ?? t.alertsText)[lang];
        const key = `${dep}\u0000${alerts}`;
        if (!groups.has(key)) groups.set(key, { names: [], dep, alerts });
        groups.get(key).names.push(t.name[lang]);
      }
      return [...groups.values()].map((g) =>
        lang === 'en'
          ? `${g.names.join(', ')}: ${g.dep}; ${g.alerts}.`
          : `${g.names.join(', ')} : ${g.dep} ; ${g.alerts}.`,
      );
    };
    const message = {};
    for (const lang of LANGS) {
      const head = lines[lang].join(' ');
      let text = [head, ...stopTexts.map((t) => line(t, lang))].join(' ');
      if ([...text].length > STATUS_MAX) text = [head, ...grouped(lang)].join(' ');
      message[lang] = cut(text, STATUS_MAX);
    }
    return { connected: anyOk, message };
  }

  async updateStatus(gen) {
    const { connected, message } = this.composeStatus();
    await this.setStatus(connected, message, gen);
  }

  async setStatus(connected, message, gen) {
    if (gen !== this.gen) return;
    const key = JSON.stringify([connected, message]);
    if (key === this.lastStatus) return;
    try {
      await this.bounded(() => this.gladys.setConnectionStatus(connected, message));
      this.lastStatus = key;
    } catch (err) {
      this.logger.warn(`Status not published (${err?.name ?? 'Error'})`);
    }
  }
}

/** A text cut to `max` characters, with "…" when cut. */
function cut(text, max) {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`;
}

/** The flat data of the scene trigger (≤ 30 keys, texts bounded). */
export function sceneData(device, alert) {
  const text = (value) => [...String(value ?? '')].slice(0, SCENE_TEXT_MAX).join('');
  return {
    device,
    alert_id: text(alert.id),
    no_service: alert.noService ? 'yes' : 'no',
    system_wide: alert.systemWide ? 'yes' : 'no',
    headline: text(alert.headline),
    description: text(alert.description),
    url: text(alert.url),
  };
}
