// -----------------------------------------------------------------------------
// The app against the SDK's fake Gladys, scripted web services and a virtual
// clock (gladys-testkit `testClock`: each clock read moves 1 µs, timers fire
// only through `advance`). The web services answer through a
// `world(call, api)` function: a JSON body (200, dated by the virtual clock),
// a Response, 'timeout' (never answers), 'network' (refused), or a promise of
// one of them.
//
// The answers are built after the field lists of the official documentation
// (Arrivals web service V2, Alerts web service V2): no real AppID in this
// project. The refusal (HTTP 403, text/html) is the one seen live without a
// valid AppID on 2026-12-04.
// -----------------------------------------------------------------------------

import { createFakeGladys } from '@gladysassistant/integration-sdk/testing';
import { TransitApp } from '../../src/app.js';
import { normalizeConfig } from '../../src/config.js';
import { buildDevices } from '../../src/devices.js';
import { createMemoryStore } from '../../src/store.js';
import { settle, testClock } from '../kit/clock.mjs';

export const SELECTOR = 'portland-transit';
export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;

/** A test AppID, built at run time (letters and digits, never a real one). */
export const APP_ID = ['TEST', 'APPID', '0123456789', 'ABCDEF'].join('');

/** 2026-12-04 12:47:56 in Portland (PST, UTC-8). */
export const START = Date.parse('2026-12-04T20:47:56Z');

export const HOME = { app_id: APP_ID, stop1_id: '8989', stop2_id: '7787' };

/** The time `begin` lets the first round run (requests 1 s apart). */
export const BEGIN = 20 * SECOND;

/** A feature id and a device id. */
export const F = (slot, id, key) => `ext:${SELECTOR}:stop:${slot}-${id}:${key}`;
export const D = (slot, id) => `ext:${SELECTOR}:stop:${slot}-${id}`;

let serial = 0;
/** One arrival of the V2 docs, `minutes` ahead of `now`. */
export function arrival(now, minutes, over = {}) {
  serial += 1;
  const route = over.route ?? 20;
  const time = Math.floor(now) + Math.round(minutes * MINUTE);
  return {
    id: `${route}_${serial}`,
    blockID: 2071,
    departed: false,
    detoured: false,
    dir: 0,
    estimated: time,
    feet: 5200,
    fullSign: `${route}  Burnside/Stark to Gresham TC`,
    inCongestion: null,
    loadPercentage: null,
    locid: 8989,
    route,
    scheduled: time - 60 * SECOND,
    shortSign: `${route} To Gresham TC`,
    dropOffOnly: false,
    status: 'estimated',
    tripID: String(12000000 + serial),
    newTrip: false,
    piece: '1',
    vehicleID: String(3000 + serial),
    showMilesAway: false,
    routeColor: null,
    ...over,
  };
}

export const location = (id, desc, dir = 'Westbound') => ({
  id: Number(id),
  desc,
  dir,
  lat: 45.5,
  lng: -122.6,
  passengerCode: 'E',
});

/** An Arrivals V2 answer dated `now`. */
export const arrivalsDoc = (now, arrivals, locations, over = {}) => ({
  resultSet: { queryTime: Math.floor(now), location: locations, arrival: arrivals, ...over },
});
export const errorDoc = (content) => ({ resultSet: { errorMessage: { content } } });

/** One alert of the Alerts V2 docs. */
export function alert(id, now, over = {}) {
  return {
    id,
    begin: Math.floor(now) - 10 * MINUTE,
    end: null,
    desc: `Synthetic alert ${id}: buses detoured.`,
    header_text: `Alert ${id}`,
    info_link_url: `https://trimet.org/alerts/${id}`,
    system_wide_flag: false,
    route: [{ id: 20, route: 20, desc: '20-Burnside/Stark', type: 'B', no_service_flag: false }],
    location: [],
    ...over,
  };
}
export const alertsDoc = (now, alerts) => ({
  resultSet: { queryTime: Math.floor(now), alert: alerts },
});

export function json(body, { status = 200, date, headers = {} } = {}) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...(date === null || date === undefined ? {} : { date: new Date(date).toUTCString() }),
      ...headers,
    },
  });
}

/** The live refusal of the service without a valid AppID. */
export const refusal = (now) =>
  new Response('A valid appID is required to access this resource.', {
    status: 403,
    headers: { 'content-type': 'text/html; charset=iso-8859-1', date: new Date(now).toUTCString() },
  });

const abortable = (signal, kind) =>
  new Promise((_, reject) => {
    if (kind === 'network') reject(new TypeError('fetch failed'));
    signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  });

/** The web service of a request: `arrivals`, `alerts`. */
export function kindOf(url) {
  const u = new URL(url);
  if (u.pathname.endsWith('/arrivals')) return 'arrivals';
  if (u.pathname.endsWith('/alerts')) return 'alerts';
  return 'other';
}

/** The stops of the default world. */
export const STOPS = {
  8989: 'SE Stark & 92nd',
  7787: 'Gateway Transit Center MAX Station',
};

/** The default service: route 20 in 4 and 11 min at every stop, no alert. */
export function defaultWorld(call, api) {
  const now = api.clock.now();
  const stop = call.params.get('locIDs');
  switch (call.kind) {
    case 'arrivals':
      if (!STOPS[stop]) return arrivalsDoc(now, [], []);
      return arrivalsDoc(
        now,
        [
          arrival(now, 4, { locid: Number(stop) }),
          arrival(now, 11, { locid: Number(stop), route: 15, shortSign: '15 To Gateway TC' }),
        ],
        [location(stop, STOPS[stop])],
      );
    case 'alerts':
      return alertsDoc(now, []);
    default:
      return 'network';
  }
}

/** Scripted web services: every request is recorded with the virtual time. */
export function createApi(world = defaultWorld) {
  const api = { world, calls: [], open: 0, peak: 0, clock: null };
  api.fetch = async (url, init) => {
    const u = new URL(String(url));
    const call = {
      url: String(url),
      kind: kindOf(String(url)),
      params: u.searchParams,
      init,
      at: api.clock.elapsed,
      wall: api.clock.now(),
    };
    api.calls.push(call);
    api.open += 1;
    api.peak = Math.max(api.peak, api.open);
    try {
      const answer = await api.world(call, api);
      if (answer === 'timeout' || answer === 'network') {
        return await abortable(init?.signal, answer);
      }
      if (answer instanceof Response) return answer;
      return json(answer, { date: api.clock.now() });
    } finally {
      api.open -= 1;
    }
  };
  api.count = (kind, stop) =>
    api.calls.filter((c) => c.kind === kind && (!stop || c.params.get('locIDs') === stop)).length;
  return api;
}

/** The devices of a configuration as created by the user in Gladys. */
export function createdDevices(config) {
  const gladys = createFakeGladys({ selector: SELECTOR });
  return buildDevices(gladys, normalizeConfig(config));
}

export async function setup({
  config = HOME,
  devices,
  store = createMemoryStore(),
  api = createApi(),
  created = true,
  start = START,
  wall = { offset: 0 },
} = {}) {
  const gladys = createFakeGladys({
    selector: SELECTOR,
    config,
    devices: devices ?? (created ? createdDevices(config) : []),
  });
  await gladys.connect();
  const clock = testClock({ start });
  clock.wall = () => clock.now() + wall.offset;
  api.clock = clock;
  const lines = [];
  const log = (...args) => lines.push(args.map(String).join(' '));
  const app = new TransitApp({
    gladys,
    logger: { lines, info: log, warn: log, error: log, debug: log },
    now: () => clock.wall(),
    monotonic: clock.monotonic,
    timers: clock.timers,
    store,
    fetchImpl: api.fetch,
  });
  const wait = async (ms) => {
    await clock.advance(ms);
    await settle(10);
  };
  /** Starts and lets the first round end. */
  const begin = async (cfg = config) => {
    await app.start(cfg);
    await wait(0);
    await wait(BEGIN);
  };
  return { app, gladys, fake: gladys.fake, clock, store, api, wait, begin, lines, wall };
}

/** The values published for a feature, in order. */
export const published = (fake, id) =>
  fake.states
    .filter((s) => s.device_feature_external_id === id)
    .map((s) => (s.text !== undefined ? s.text : s.state));

/** The "new alert" scene events. */
export const alertEvents = (fake) => fake.sceneEvents.filter((e) => e.key === 'new_alert');

/** The status message in English. */
export const statusEn = (fake) => fake.connectionStatus?.message?.en ?? '';
