// The corrections of the first review: "not reported" always recognized (an
// empty list included), the pauses an AppID earned lifted with it, no print of
// the good AppID in /data, a status that stays readable, an alert announced at
// its beginning, the label of a route in the language, and the guards that
// survived the mutants.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { FEATURES } from '../src/constants.js';
import { createMemoryStore } from '../src/store.js';
import { readArrivals } from '../src/trimet.js';
import { departures, summary } from '../src/watch.js';
import { watchLabel } from '../src/i18n.js';
import {
  APP_ID,
  F,
  HOME,
  HOUR,
  MINUTE,
  SECOND,
  START,
  alert,
  alertEvents,
  alertsDoc,
  arrival,
  arrivalsDoc,
  createApi,
  defaultWorld,
  errorDoc,
  json,
  location,
  published,
  setup,
  statusEn,
} from './helpers/setup.js';

const S = (key) => F(1, '8989', key);
const ONE = { app_id: APP_ID, stop1_id: '8989' };
const other = (n) => ['OTHER', 'APPID', String(n).padStart(10, '0')].join('');
const printOf = (salt, label, key) =>
  createHash('sha256').update(`${salt}\u0000${label}\u0000${key}`).digest('hex').slice(0, 2);
const pausePrint = (salt, key) => ({
  a: printOf(salt, 'pause-a', key),
  b: printOf(salt, 'pause-b', key),
});

// --- I1: "not reported" ---------------------------------------------------------

const CASES = [
  ['an empty list and a route not reported', [], { route: [{ route: 20, status: 'notReported' }] }],
  [
    'only the route 15 announced, the 20 not reported',
    [{ route: 15 }],
    { route: [{ route: 20, status: 'notReported' }] },
  ],
  ['a location without id', [], { location: [{ status: 'notReported' }] }],
  ['a route without id', [], { route: [{ status: 'notReported' }] }],
  ['a status unknown without id', [], { route: [{ status: 'someNewStatus' }] }],
];

test('"not reported" with an empty list, a route not seen or an entry without id: never "no departure", never 0', async () => {
  for (const [name, arrivals, reportingStatus] of CASES) {
    const s = await setup({
      config: ONE,
      api: createApi((call, api) => {
        if (call.kind !== 'arrivals') return defaultWorld(call, api);
        const now = api.clock.now();
        return arrivalsDoc(
          now,
          arrivals.map((a) => arrival(now, 6, a)),
          [location(8989, 'X')],
          { reportingStatus },
        );
      }),
    });
    await s.begin();
    await s.app.stop();
    assert.deepEqual(published(s.fake, S(FEATURES.NEXT)), [], name);
    assert.deepEqual(published(s.fake, S(FEATURES.DEPARTURES)), [], name);
    assert.match(statusEn(s.fake), /not reported now/, name);
    assert.doesNotMatch(statusEn(s.fake), /0 departure/, name);
  }
});

test('"not reported": a route out of the filter does not concern the stop; a canceled entry without id neither', async (t) => {
  const s = await setup({
    config: { ...ONE, stop1_routes: '15' },
    api: createApi((call, api) => {
      if (call.kind !== 'arrivals') return defaultWorld(call, api);
      const now = api.clock.now();
      return arrivalsDoc(now, [arrival(now, 6, { route: 15 })], [location(8989, 'X')], {
        reportingStatus: {
          route: [{ route: 20, status: 'notReported' }, { status: 'canceled' }],
        },
      });
    }),
  });
  t.after(() => s.app.stop());
  await s.begin();
  assert.deepEqual(published(s.fake, S(FEATURES.DEPARTURES)), [1]);
});

test('departures(): the cases of "not reported" without the app', () => {
  const NOW = Date.parse('2026-12-04T20:47:56Z');
  const read = (reportingStatus, arrivals = []) =>
    readArrivals(arrivalsDoc(NOW, arrivals, [location(8989, 'X')], { reportingStatus }));
  const watch = { kind: 'stop', id: '8989', routes: [] };
  for (const [name, arrivals, reportingStatus] of CASES) {
    const r = read(
      reportingStatus,
      arrivals.map((a) => arrival(NOW, 6, a)),
    );
    assert.equal(r.reporting.unplaced || r.reporting.routes.size > 0, true, name);
    assert.deepEqual(departures(watch, r, NOW), { ok: false, kind: 'not_reported' }, name);
  }
  assert.equal(read({ route: [{ status: 'canceled' }] }).reporting.unplaced, false);
});

test('the horizon: a departure in 4 h is ignored, one in 2 h 50 is kept', () => {
  const NOW = Date.parse('2026-12-04T20:47:56Z');
  const r = readArrivals(
    arrivalsDoc(NOW, [arrival(NOW, 240), arrival(NOW, 170, { route: 15 })], [location(8989, 'X')]),
  );
  const out = departures({ kind: 'stop', id: '8989', routes: [] }, r, NOW);
  assert.deepEqual(
    out.departures.map((d) => d.route),
    ['15'],
  );
});

// --- I2: the pauses of the old AppID ------------------------------------------------

const arrivalsOf = (s, key) =>
  s.api.calls.filter((c) => c.kind === 'arrivals' && c.params.get('appID') === key).length;

test('a pause the old AppID earned (403 without text, 429) does not hold the new one; a 5xx pause does', async () => {
  const NEW = other(2);
  for (const [name, answer, lifted] of [
    ['403 without text', (now) => json('Forbidden', { status: 403, date: now }), true],
    ['429', (now) => json({}, { status: 429, date: now }), true],
    ['503', (now) => json({}, { status: 503, date: now }), false],
  ]) {
    const api = createApi((call, a) =>
      call.kind === 'arrivals' && call.params.get('appID') === APP_ID
        ? answer(a.clock.now())
        : defaultWorld(call, a),
    );
    const s = await setup({ api, config: { ...ONE, refresh_seconds: '30' } });
    await s.begin();
    assert.equal(arrivalsOf(s, APP_ID), 1, name);
    await s.app.start({ ...ONE, app_id: NEW, refresh_seconds: '30' });
    await s.wait(45 * SECOND);
    assert.equal(arrivalsOf(s, NEW) > 0, lifted, `${name}: the new AppID is asked in 45 s`);
    if (!lifted) {
      await s.wait(2 * MINUTE);
      assert.ok(arrivalsOf(s, NEW) > 0, `${name}: after the pause`);
    }
    await s.app.stop();
  }
});

test('after a restart, a pause carries the print of the AppID that earned it: another AppID is not held', async () => {
  const SALT = '9a'.repeat(16);
  const NEW = other(3);
  const until = START + 30 * MINUTE;
  const pause = (kind, status, key) => ({
    arrivals: {
      until,
      kind,
      status,
      level429: 3,
      level5xx: 3,
      ...(key ? { print: pausePrint(SALT, key) } : {}),
    },
  });
  for (const [name, saved, key, sent] of [
    ['403, the same AppID', pause('http', 403, APP_ID), APP_ID, false],
    ['403, another AppID', pause('http', 403, APP_ID), NEW, true],
    ['429, another AppID', pause('rate', 429, APP_ID), NEW, true],
    ['429, the same AppID', pause('rate', 429, APP_ID), APP_ID, false],
    ['503, another AppID', pause('server', 503, null), NEW, false],
  ]) {
    const store = createMemoryStore({ salt: SALT, lastAttemptAt: START - HOUR, pause: saved });
    const s = await setup({ store, config: { ...ONE, app_id: key } });
    await s.begin();
    await s.wait(5 * MINUTE);
    assert.equal(s.api.count('arrivals') > 0, sent, name);
    await s.app.stop();
  }
});

test('the pause of the AppID is written with its print, and the print goes with the pause', async () => {
  const store = createMemoryStore();
  let mode = 'refuse';
  const api = createApi((call, a) =>
    call.kind === 'arrivals' && mode === 'refuse'
      ? json('Forbidden', { status: 403, date: a.clock.now() })
      : defaultWorld(call, a),
  );
  const s = await setup({ store, api, config: ONE });
  await s.begin();
  assert.match(store.data.pause.arrivals.print.a, /^[0-9a-f]{2}$/);
  assert.match(store.data.pause.arrivals.print.b, /^[0-9a-f]{2}$/);
  assert.deepEqual(
    store.data.pause.arrivals.print,
    pausePrint(store.data.salt, APP_ID),
    'two prints, two labels',
  );
  assert.doesNotMatch(JSON.stringify(store.data), new RegExp(APP_ID));
  mode = 'ok';
  await s.wait(3 * MINUTE);
  assert.equal(store.data.pause.arrivals, undefined, 'a success ends the pause');
  await s.app.stop();
});

test('after a restart, a new AppID sharing one print of the pause is still tried', async () => {
  const SALT = '3c'.repeat(16);
  const held = pausePrint(SALT, APP_ID);
  let twin = null;
  for (let i = 0; i < 20000 && !twin; i += 1) {
    const candidate = other(i);
    if (
      printOf(SALT, 'pause-a', candidate) === held.a &&
      printOf(SALT, 'pause-b', candidate) !== held.b
    ) {
      twin = candidate;
    }
  }
  assert.ok(twin, 'a twin of the first print was found');
  const pause = {
    arrivals: {
      until: START + 30 * MINUTE,
      kind: 'rate',
      status: 429,
      level429: 1,
      level5xx: 0,
      print: held,
    },
  };
  for (const [key, sent] of [
    [twin, true],
    [APP_ID, false],
  ]) {
    const store = createMemoryStore({ salt: SALT, lastAttemptAt: START - HOUR, pause });
    const s = await setup({ store, config: { ...ONE, app_id: key } });
    await s.begin();
    await s.wait(5 * MINUTE);
    assert.equal(s.api.count('arrivals') > 0, sent, key);
    await s.app.stop();
  }
});

test('a pause taken from memory when /data becomes readable carries the prints of the salt of the file', async () => {
  const SALT = '5e'.repeat(16);
  let readable = false;
  let data = { salt: SALT };
  const store = {
    load: () =>
      readable ? { status: 'ok', data: structuredClone(data) } : { status: 'unreadable', data: {} },
    async save(next) {
      data = structuredClone(next);
    },
  };
  const api = createApi((call, a) =>
    call.kind === 'arrivals'
      ? json({}, { status: 429, date: a.clock.now() })
      : defaultWorld(call, a),
  );
  const s = await setup({ store, api, config: ONE });
  await s.app.start(ONE);
  await s.wait(31 * SECOND);
  assert.equal(s.api.count('arrivals'), 1);
  readable = true;
  await s.wait(20 * SECOND);
  await s.app.stop();
  assert.equal(data.salt, SALT);
  assert.deepEqual(data.pause.arrivals.print, pausePrint(SALT, APP_ID));
});

test('a 200 "Invalid appID" pauses the service (growing), never a refusal; another AppID is tried at once', async () => {
  const store = createMemoryStore();
  const api = createApi((call, a) =>
    call.kind === 'arrivals' ? errorDoc('Invalid appID') : defaultWorld(call, a),
  );
  const s = await setup({ store, api, config: ONE });
  await s.begin();
  await s.wait(30 * MINUTE);
  const sent = s.api.count('arrivals');
  assert.ok(sent >= 3 && sent <= 8, `${sent} requests in 30 min`);
  assert.equal(store.data.pause.arrivals.kind, 'api_error');
  assert.equal(store.data.refused ?? null, null);
  assert.doesNotMatch(statusEn(s.fake), /refused the AppID/);
  // The same for the alerts (their own back-off aside, the pause is the service's).
  const alerts = await setup({
    store: createMemoryStore(),
    config: ONE,
    api: createApi((call, a) =>
      call.kind === 'alerts' ? errorDoc('Invalid appID') : defaultWorld(call, a),
    ),
  });
  await alerts.begin();
  await alerts.wait(10 * MINUTE);
  assert.equal(alerts.app.persisted.pause.alerts?.kind, 'api_error');
  await alerts.app.stop();
  const before = s.api.count('arrivals');
  await s.app.start({ ...ONE, app_id: other(5) });
  await s.wait(70 * SECOND);
  assert.ok(s.api.count('arrivals') > before, 'another AppID is tried at once');
  await s.app.stop();
});

// --- m2: the status stays readable --------------------------------------------------

test('6 stops that fail: the status keeps the warnings and every stop, never cut in the middle', async () => {
  const config = {
    ...HOME,
    stop3_id: '1',
    stop4_id: '2',
    stop5_id: '3',
    stop6_id: '4',
    refresh_seconds: '30',
  };
  const store = {
    load: () => ({ status: 'ok', data: {} }),
    save: async () => {
      throw Object.assign(new Error('x'), { code: 'EIO' });
    },
  };
  const api = createApi((call, a) => {
    const now = a.clock.now();
    const stop = call.params.get('locIDs');
    if (call.kind === 'alerts') return json({}, { status: 500, date: now });
    return arrivalsDoc(now, [], [location(stop, `Stop ${stop} ${'long name '.repeat(5)}`)], {
      reportingStatus: { location: [{ id: Number(stop), status: 'notReported' }] },
    });
  });
  const s = await setup({ store, api, config });
  await s.begin();
  await s.wait(2 * MINUTE);
  for (const lang of ['en', 'fr']) {
    const text = s.fake.connectionStatus.message[lang];
    assert.ok([...text].length <= 1500, `${lang}: ${[...text].length}`);
    assert.match(text, lang === 'en' ? /could not be written in \/data/ : /pas pu être écrit/);
    assert.match(text, lang === 'en' ? /Next read/ : /Prochaine lecture/);
    for (const id of ['8989', '7787', '1', '2', '3', '4']) {
      assert.ok(text.includes(watchLabel({ id }, lang)), `${lang}: stop ${id}`);
    }
  }
  await s.app.stop();
});

// --- m3: an alert that begins later --------------------------------------------------

test('an alert whose beginning is in the future is announced when it begins, not before', async (t) => {
  let list = [];
  const s = await setup({
    config: ONE,
    api: createApi((call, api) =>
      call.kind === 'alerts' ? alertsDoc(api.clock.now(), list) : defaultWorld(call, api),
    ),
  });
  t.after(() => s.app.stop());
  await s.begin();
  const now = Math.floor(s.clock.wall());
  list = [alert(300, now, { begin: now + 20 * MINUTE })];
  await s.wait(10 * MINUTE);
  assert.equal(alertEvents(s.fake).length, 0, 'not begun');
  assert.ok(!(300 in (s.app.persisted.watches['1-8989']?.seen ?? {})), 'not noted as seen');
  await s.wait(20 * MINUTE);
  assert.equal(alertEvents(s.fake).length, 1, 'announced once it has begun');
  assert.equal(alertEvents(s.fake)[0].data.alert_id, '300');
});

// --- m4: the label of a route in the language -------------------------------------------

test('a departure without sign: "Ligne 20" in French, "Route 20" in English', async () => {
  for (const [language, label] of [
    ['fr', /Ligne 20/],
    ['en', /Route 20/],
  ]) {
    const s = await setup({
      config: { ...ONE, language },
      api: createApi((call, a) => {
        if (call.kind !== 'arrivals') return defaultWorld(call, a);
        const now = a.clock.now();
        return arrivalsDoc(
          now,
          [arrival(now, 4, { shortSign: '', fullSign: '' })],
          [location(8989, 'X')],
        );
      }),
    });
    await s.begin();
    await s.app.stop();
    assert.match(published(s.fake, S(FEATURES.NEXT))[0], label, language);
    assert.match(published(s.fake, S(FEATURES.SUMMARY)).at(-1), label, language);
    assert.match(s.fake.connectionStatus.message[language], label, language);
  }
  assert.match(
    summary(
      [{ label: '', route: '20', minutes: 4, at: 0, due: false }],
      Date.parse('2026-12-04T20:47:56Z'),
      'fr',
    ),
    /Ligne 20/,
  );
});

// --- m5: what the mutants found ---------------------------------------------------------

test('a spent budget does not space the alerts out: they go at the first round of the next day', async (t) => {
  // 30 s before the Portland midnight, one request left: the arrivals take it, the alerts find the budget spent.
  const store = createMemoryStore({
    lastAttemptAt: Date.parse('2026-12-05T06:00:00Z'),
    quota: { day: '2026-12-04', count: 4999 },
  });
  const s = await setup({
    store,
    start: Date.parse('2026-12-05T07:59:30Z'),
    config: { ...ONE, daily_budget: '5000', refresh_seconds: '30' },
  });
  t.after(() => s.app.stop());
  await s.begin();
  assert.equal(s.api.count('arrivals'), 1);
  assert.equal(s.api.count('alerts'), 0, 'the budget is spent');
  await s.wait(60 * SECOND);
  assert.ok(s.api.count('arrivals') >= 2, 'a new day');
  assert.ok(s.api.count('alerts') >= 1, 'the alerts go at the first round of the new day');
});

test('another AppID starts the 429 levels again', async (t) => {
  const store = createMemoryStore();
  const api = createApi((call, a) =>
    call.kind === 'arrivals'
      ? json({}, { status: 429, date: a.clock.now() })
      : defaultWorld(call, a),
  );
  const s = await setup({ store, api, config: { ...ONE, refresh_seconds: '30' } });
  t.after(() => s.app.stop());
  await s.begin();
  assert.equal(store.data.pause.arrivals.level429, 1);
  await s.wait(6 * MINUTE);
  assert.ok(store.data.pause.arrivals.level429 >= 2);
  await s.app.start({ ...ONE, app_id: other(5), refresh_seconds: '30' });
  await s.wait(60 * SECOND);
  assert.equal(store.data.pause.arrivals.level429, 1, 'the new AppID starts at the first level');
});

test('a success of the alerts ends their pause and their levels: a new failure starts at 1 min', async (t) => {
  const store = createMemoryStore();
  let n = 0;
  const api = createApi((call, a) => {
    if (call.kind !== 'alerts') return defaultWorld(call, a);
    n += 1;
    return n === 2 ? alertsDoc(a.clock.now(), []) : json({}, { status: 503, date: a.clock.now() });
  });
  const s = await setup({ store, api, config: ONE });
  t.after(() => s.app.stop());
  await s.begin();
  assert.equal(store.data.pause.alerts.level5xx, 1);
  await s.wait(6 * MINUTE);
  assert.equal(n >= 2, true);
  assert.equal(store.data.pause.alerts, undefined, 'ended by the success');
  await s.wait(5 * MINUTE);
  assert.ok(n >= 3);
  assert.equal(store.data.pause.alerts.level5xx, 1, 'starts again at the first level');
});

// --- r3 N1: an error inside a 200 for one stop never stops the others --------------------

const TWO = { app_id: APP_ID, stop1_id: '8989', stop2_id: '7787' };
const stopOf = (call) => call.params.get('locIDs');

test('one stop answers an error inside a 200: it backs off alone, the other is read at every round', async (t) => {
  const store = createMemoryStore();
  const api = createApi((call, a) =>
    call.kind === 'arrivals' && stopOf(call) === '8989'
      ? errorDoc('Internal processing problem')
      : defaultWorld(call, a),
  );
  const s = await setup({ store, api, config: TWO });
  t.after(() => s.app.stop());
  await s.begin();
  await s.wait(10 * MINUTE);
  const of = (stop) => s.api.calls.filter((c) => c.kind === 'arrivals' && stopOf(c) === stop);
  assert.ok(of('7787').length >= 10, `${of('7787').length} reads of the healthy stop`);
  const bad = of('8989').length;
  assert.ok(bad >= 2 && bad <= 5, `${bad} reads of the stop in error`);
  // The gaps grow: 2 min, then 4, then 8.
  const gaps = of('8989')
    .map((c, i, all) => (i ? c.at - all[i - 1].at : 0))
    .slice(1);
  assert.ok(
    gaps.every((g, i) => i === 0 || g > gaps[i - 1]),
    `gaps ${gaps}`,
  );
  assert.equal(store.data.pause?.arrivals ?? null, null, 'no pause of the service');
  assert.deepEqual(published(s.fake, F(2, '7787', FEATURES.DEPARTURES)).at(-1), 2);
});

test('every stop of the round answers an error inside a 200: the service rests (growing)', async (t) => {
  const store = createMemoryStore();
  const api = createApi((call, a) =>
    call.kind === 'arrivals' ? errorDoc('Internal processing problem') : defaultWorld(call, a),
  );
  const s = await setup({ store, api, config: TWO });
  t.after(() => s.app.stop());
  await s.begin();
  await s.wait(30 * MINUTE);
  assert.equal(store.data.pause.arrivals.kind, 'api_error');
  const sent = s.api.count('arrivals');
  assert.ok(sent >= 4 && sent <= 12, `${sent} requests in 30 min`);
});

test('an error naming the AppID, from one stop of two, still pauses the service (never a refusal)', async (t) => {
  const store = createMemoryStore();
  const api = createApi((call, a) =>
    call.kind === 'arrivals' && stopOf(call) === '8989'
      ? errorDoc('Invalid appID')
      : defaultWorld(call, a),
  );
  const s = await setup({ store, api, config: TWO });
  t.after(() => s.app.stop());
  await s.begin();
  await s.wait(5 * MINUTE);
  assert.equal(store.data.pause.arrivals.kind, 'api_error');
  assert.equal(store.data.refused ?? null, null);
});
