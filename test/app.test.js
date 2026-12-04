// The app on a virtual clock against scripted web services: what each stop
// publishes, the alerts and their scene trigger, and what it never publishes.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FEATURES } from '../src/constants.js';
import {
  APP_ID,
  BEGIN,
  D,
  F,
  HOME,
  MINUTE,
  SECOND,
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
const G = (key) => F(2, '7787', key);

test('first round: the arrivals of each stop, then the alerts; texts and counters published', async (t) => {
  const s = await setup();
  t.after(() => s.app.stop());
  await s.begin();
  assert.deepEqual(
    s.api.calls.map((c) => `${c.kind}:${c.params.get('locIDs')}`),
    ['arrivals:8989', 'arrivals:7787', 'alerts:8989', 'alerts:7787'],
  );
  // One request at a time, 1 s apart at least, every one with the AppID.
  assert.equal(s.api.peak, 1);
  for (let i = 1; i < s.api.calls.length; i += 1) {
    assert.ok(s.api.calls[i].at - s.api.calls[i - 1].at >= SECOND - 1);
  }
  assert.ok(s.api.calls.every((c) => c.params.get('appID') === APP_ID));
  const first = s.api.calls[0].params;
  assert.equal(first.get('json'), 'true');
  assert.equal(first.get('minutes'), '30');
  assert.deepEqual(published(s.fake, S(FEATURES.NEXT)), ['20 To Gresham TC in 4 min (12:51)']);
  assert.deepEqual(published(s.fake, S(FEATURES.SECOND)), ['15 To Gateway TC in 11 min (12:58)']);
  assert.deepEqual(published(s.fake, S(FEATURES.DEPARTURES)), [2]);
  assert.deepEqual(published(s.fake, S(FEATURES.SUMMARY)), [
    '12:47 · 20 To Gresham TC 4 min · 15 To Gateway TC 11 min',
  ]);
  // The alerts are asked for the stop and the routes seen there.
  const alerts = s.api.calls.filter((c) => c.kind === 'alerts')[0].params;
  assert.equal(alerts.get('routes'), '20,15');
  assert.deepEqual(published(s.fake, S(FEATURES.ALERTS)), [0]);
  assert.deepEqual(published(s.fake, S(FEATURES.ALERT_TEXT)), ['No alert']);
  assert.deepEqual(published(s.fake, G(FEATURES.DEPARTURES)), [2]);
  assert.equal(s.fake.connectionStatus.connected, true);
  assert.match(statusEn(s.fake), /AppID: 4 of 10000 requests today \(Portland date\)/);
  // The device names follow the names of the service once read.
  const names = s.fake.discoveredDevices.map((d) => d.name);
  assert.deepEqual(names, [
    'SE Stark & 92nd, Westbound (stop)',
    'Gateway Transit Center MAX Station, Westbound (stop)',
  ]);
});

test('the next rounds come at the interval; the alerts every 5 minutes', async (t) => {
  const s = await setup();
  t.after(() => s.app.stop());
  await s.begin();
  await s.wait(60 * SECOND - BEGIN + 2 * SECOND);
  assert.equal(s.api.count('arrivals'), 4);
  assert.equal(s.api.count('alerts'), 2);
  await s.wait(4 * MINUTE + 3 * SECOND);
  assert.equal(s.api.count('arrivals'), 12);
  assert.equal(s.api.count('alerts'), 4);
  const reads = s.api.calls.filter(
    (c) => c.kind === 'arrivals' && c.params.get('locIDs') === '8989',
  );
  for (let i = 1; i < reads.length; i += 1) {
    assert.ok(Math.abs(reads[i].at - reads[i - 1].at - 60 * SECOND) < 2 * SECOND);
  }
});

test('a departure gone is replaced by its text, never left as a number', async (t) => {
  let empty = false;
  const s = await setup({
    api: createApi((call, api) => {
      const now = api.clock.now();
      if (call.kind === 'arrivals' && call.params.get('locIDs') === '8989') {
        return arrivalsDoc(now, empty ? [] : [arrival(now, 4)], [
          location(8989, 'SE Stark & 92nd'),
        ]);
      }
      return defaultWorld(call, api);
    }),
  });
  t.after(() => s.app.stop());
  await s.begin();
  empty = true;
  await s.wait(60 * SECOND);
  assert.equal(published(s.fake, S(FEATURES.NEXT)).at(-1), 'No predicted departure (read 12:48)');
  assert.deepEqual(published(s.fake, S(FEATURES.DEPARTURES)), [1, 0]);
  assert.match(published(s.fake, S(FEATURES.SUMMARY)).at(-1), /No predicted departure$/);
});

test('scheduled, delayed, canceled, drop-off only, route filter', async (t) => {
  const s = await setup({
    config: { ...HOME, stop1_routes: '20' },
    api: createApi((call, api) => {
      const now = api.clock.now();
      if (call.kind === 'arrivals' && call.params.get('locIDs') === '8989') {
        return arrivalsDoc(
          now,
          [
            arrival(now, 0.5, { status: 'canceled' }),
            arrival(now, 1, { dropOffOnly: true }),
            arrival(now, 2, { route: 15, shortSign: '15 To Gateway TC' }),
            arrival(now, 0.2),
            arrival(now, 6, {
              status: 'scheduled',
              estimated: null,
              scheduled: Math.floor(now) + 6 * MINUTE,
            }),
            arrival(now, 9, {
              status: 'delayed',
              estimated: null,
              scheduled: Math.floor(now) + 9 * MINUTE,
            }),
          ],
          [location(8989, 'SE Stark & 92nd')],
        );
      }
      return defaultWorld(call, api);
    }),
  });
  t.after(() => s.app.stop());
  await s.begin();
  assert.deepEqual(published(s.fake, S(FEATURES.NEXT)), ['20 To Gresham TC due (12:48)']);
  assert.deepEqual(published(s.fake, S(FEATURES.SECOND)), [
    '20 To Gresham TC in 6 min (12:53, scheduled time)',
  ]);
  assert.deepEqual(published(s.fake, S(FEATURES.DEPARTURES)), [3]);
  assert.match(published(s.fake, S(FEATURES.SUMMARY))[0], /20 To Gresham TC 0, 6, 9 min$/);
  // With the filter, the alerts are asked for the routes of the filter.
  assert.equal(s.api.calls.find((c) => c.kind === 'alerts').params.get('routes'), '20');
});

test('French texts in Portland time', async (t) => {
  const s = await setup({ config: { ...HOME, language: 'fr' } });
  t.after(() => s.app.stop());
  await s.begin();
  assert.deepEqual(published(s.fake, S(FEATURES.NEXT)), ['20 To Gresham TC dans 4 min (12:51)']);
  assert.match(s.fake.connectionStatus.message.fr, /heure de Portland/);
  assert.equal(s.fake.discoveredDevices[0].name, 'SE Stark & 92nd, Westbound (arrêt)');
});

test('nothing is published for a device the user has not created', async (t) => {
  const s = await setup({ created: false });
  t.after(() => s.app.stop());
  await s.begin();
  assert.equal(s.fake.states.length, 0);
  assert.equal(s.fake.connectionStatus.connected, true);
});

test('an old copy, a wrong clock, an unreadable answer: nothing published, never 0', async (t) => {
  const only = (make) => (call, api) =>
    call.kind === 'arrivals' && call.params.get('locIDs') === '8989'
      ? make(api.clock.now())
      : defaultWorld(call, api);
  for (const [name, world, wall, expect] of [
    [
      'old query time',
      only((now) => arrivalsDoc(now - 4 * MINUTE, [], [location(8989, 'X')])),
      0,
      /answer is an old one/,
    ],
    [
      'local clock 10 min late',
      defaultWorld,
      -10 * MINUTE,
      /differs from the clock of this machine.*\(\+10 min\)/,
    ],
    [
      'unreadable arrival',
      only((now) => arrivalsDoc(now, [arrival(now, 4), { route: 20 }], [location(8989, 'X')])),
      0,
      /cannot be read/,
    ],
    [
      'unknown status',
      only((now) =>
        arrivalsDoc(now, [arrival(now, 4, { status: 'early' })], [location(8989, 'X')]),
      ),
      0,
      /cannot be read/,
    ],
    [
      'unreadable time',
      only((now) =>
        arrivalsDoc(now, [arrival(now, 4, { estimated: 'soon' })], [location(8989, 'X')]),
      ),
      0,
      /cannot be read/,
    ],
    [
      'no Date header',
      (call, api) =>
        call.kind === 'arrivals'
          ? json(arrivalsDoc(api.clock.now(), [], []), { date: null })
          : defaultWorld(call, api),
      0,
      /no usable time/,
    ],
    [
      'no query time',
      only((now) => ({
        resultSet: { arrival: [arrival(now, 4)], location: [location(8989, 'X')] },
      })),
      0,
      /no usable time/,
    ],
    [
      'not JSON',
      (call, api) =>
        call.kind === 'arrivals'
          ? json('<html>maintenance</html>', {
              date: api.clock.now(),
              headers: { 'content-type': 'text/html' },
            })
          : defaultWorld(call, api),
      0,
      /Answer not readable/,
    ],
  ]) {
    // The server keeps the true time (`clock.now`); the local clock is offset.
    const api = createApi(world);
    const s = await setup({ api, wall: { offset: wall } });
    await s.begin();
    await s.app.stop();
    assert.deepEqual(published(s.fake, S(FEATURES.NEXT)), [], name);
    assert.deepEqual(published(s.fake, S(FEATURES.DEPARTURES)), [], name);
    assert.match(statusEn(s.fake), expect, name);
    t.diagnostic(`${name}: ok`);
  }
});

test('an answer that repeats the previous query time is not news: nothing published', async (t) => {
  let frozen = null;
  const s = await setup({
    api: createApi((call, api) => {
      if (call.kind === 'arrivals' && call.params.get('locIDs') === '8989') {
        const now = api.clock.now();
        frozen = frozen ?? Math.floor(now);
        // The same body dated by a fresh Date: a cache serving the first answer.
        return arrivalsDoc(frozen + 30 * SECOND, [arrival(frozen, 8)], [location(8989, 'X')]);
      }
      return defaultWorld(call, api);
    }),
  });
  t.after(() => s.app.stop());
  await s.begin();
  await s.wait(60 * SECOND);
  assert.deepEqual(published(s.fake, S(FEATURES.DEPARTURES)), [1]);
  assert.match(statusEn(s.fake), /answer is an old one/);
});

test('"not reported" (snow and ice) for the stop or one of its routes: never "no departure"', async (t) => {
  for (const reportingStatus of [
    { location: [{ id: 8989, status: 'notReported' }] },
    { route: [{ route: 20, status: 'notReported' }] },
    { route: [{ id: 20, status: 'someNewStatus' }] },
  ]) {
    const s = await setup({
      api: createApi((call, api) => {
        const now = api.clock.now();
        if (call.kind === 'arrivals' && call.params.get('locIDs') === '8989') {
          return arrivalsDoc(
            now,
            [arrival(now, 4, { route: 20, status: 'canceled' })],
            [location(8989, 'X')],
            {
              reportingStatus,
            },
          );
        }
        return defaultWorld(call, api);
      }),
    });
    await s.begin();
    await s.app.stop();
    assert.deepEqual(published(s.fake, S(FEATURES.NEXT)), [], JSON.stringify(reportingStatus));
    assert.match(statusEn(s.fake), /not reported now/);
  }
  // Schedules only: published, said as scheduled.
  const s = await setup({
    api: createApi((call, api) => {
      const now = api.clock.now();
      if (call.kind === 'arrivals' && call.params.get('locIDs') === '8989') {
        return arrivalsDoc(now, [arrival(now, 4, { status: 'scheduled' })], [location(8989, 'X')], {
          reportingStatus: { route: [{ route: 20, status: 'reportSchedule' }] },
        });
      }
      return defaultWorld(call, api);
    }),
  });
  t.after(() => s.app.stop());
  await s.begin();
  assert.match(published(s.fake, S(FEATURES.NEXT))[0], /scheduled time/);
});

test('an unknown stop is asked again after 30 min only; the other stop goes on', async () => {
  for (const answer of [
    () => errorDoc('Location id not found 8989'),
    (now) => arrivalsDoc(now, [], []),
  ]) {
    const s = await setup({
      api: createApi((call, api) =>
        call.kind === 'arrivals' && call.params.get('locIDs') === '8989'
          ? answer(api.clock.now())
          : defaultWorld(call, api),
      ),
    });
    await s.begin();
    assert.match(statusEn(s.fake), /do not know this stop id/);
    await s.wait(20 * MINUTE);
    assert.equal(s.api.count('arrivals', '8989'), 1);
    assert.equal(s.api.count('arrivals', '7787'), 21);
    await s.wait(11 * MINUTE);
    assert.equal(s.api.count('arrivals', '8989'), 2);
    assert.deepEqual(published(s.fake, S(FEATURES.DEPARTURES)), []);
    // Never a refusal of the AppID.
    assert.doesNotMatch(statusEn(s.fake), /refused the AppID/);
    await s.app.stop();
  }
});

test('the alerts scene trigger: the first read learns, a new alert fires once', async (t) => {
  const extra = [];
  const s = await setup({
    api: createApi((call, api) => {
      const now = api.clock.now();
      if (call.kind === 'alerts' && call.params.get('locIDs') === '8989') {
        return alertsDoc(now, [alert(100, now), ...extra]);
      }
      return defaultWorld(call, api);
    }),
  });
  t.after(() => s.app.stop());
  await s.begin();
  assert.equal(alertEvents(s.fake).length, 0);
  assert.deepEqual(published(s.fake, S(FEATURES.ALERTS)), [1]);
  const now = Math.floor(s.clock.wall());
  extra.push(
    alert(101, now, {
      header_text: 'No service on route 20',
      route: [{ id: 20, route: 20, desc: '20-Burnside/Stark', type: 'B', no_service_flag: true }],
      info_link_url: 'https://trimet.org/alerts/#20',
    }),
    alert(102, now, { begin: now - 8 * 24 * 60 * MINUTE }),
    alert(103, now, { end: now - MINUTE }),
  );
  await s.wait(5 * MINUTE);
  const events = alertEvents(s.fake);
  assert.equal(events.length, 1, 'an alert begun a week ago is learnt, not announced');
  assert.deepEqual(events[0].data, {
    device: D(1, '8989'),
    alert_id: '101',
    no_service: 'yes',
    system_wide: 'no',
    headline: 'No service on route 20',
    description: 'Synthetic alert 101: buses detoured.',
    url: 'https://trimet.org/alerts/#20',
  });
  await s.wait(5 * MINUTE);
  assert.equal(alertEvents(s.fake).length, 1);
  // The ended alert (103) is not in effect: 3 alerts.
  assert.deepEqual(published(s.fake, S(FEATURES.ALERTS)).at(-1), 3);
  assert.equal(
    published(s.fake, S(FEATURES.ALERT_TEXT)).at(-1),
    'No service on route 20 (2 more alerts)',
  );
});

test('the scene trigger: flapping, a storm of 40, a beginning in the future or unknown', async (t) => {
  let list = [];
  const s = await setup({
    api: createApi((call, api) =>
      call.kind === 'alerts' && call.params.get('locIDs') === '8989'
        ? alertsDoc(api.clock.now(), list)
        : defaultWorld(call, api),
    ),
  });
  t.after(() => s.app.stop());
  await s.begin();
  const now = Math.floor(s.clock.wall());
  list = [alert(1, now)];
  await s.wait(5 * MINUTE);
  assert.equal(alertEvents(s.fake).length, 1);
  list = [];
  await s.wait(5 * MINUTE);
  list = [alert(1, now)];
  await s.wait(5 * MINUTE);
  assert.equal(alertEvents(s.fake).length, 1, 'a flapping alert is announced once');
  list = Array.from({ length: 40 }, (_, i) => alert(200 + i, now));
  list.push(alert(300, now, { begin: now + HOUR_MS }), alert(301, now, { begin: null }));
  await s.wait(5 * MINUTE);
  assert.equal(alertEvents(s.fake).length, 11, '10 events per read at most');
});
const HOUR_MS = 60 * MINUTE;

test('an alerts failure is spaced out and never holds the departures', async (t) => {
  const s = await setup({
    config: { app_id: APP_ID, stop1_id: '8989' },
    api: createApi((call, api) => (call.kind === 'alerts' ? 'network' : defaultWorld(call, api))),
  });
  t.after(() => s.app.stop());
  await s.begin();
  await s.wait(9 * MINUTE);
  // Failed at 0, retried at 5 min, then 10 min later.
  assert.equal(s.api.count('alerts'), 2);
  await s.wait(6 * MINUTE);
  assert.equal(s.api.count('alerts'), 3);
  assert.equal(s.api.count('arrivals'), 16);
  assert.deepEqual(published(s.fake, S(FEATURES.ALERTS)), []);
  assert.equal(published(s.fake, S(FEATURES.DEPARTURES)).length, 16);
});

test('an alerts answer whose own time is far from its Date: nothing published', async (t) => {
  const s = await setup({
    api: createApi((call, api) =>
      call.kind === 'alerts'
        ? alertsDoc(api.clock.now() - 10 * MINUTE, [alert(1, api.clock.now())])
        : defaultWorld(call, api),
    ),
  });
  t.after(() => s.app.stop());
  await s.begin();
  assert.deepEqual(published(s.fake, S(FEATURES.ALERTS)), []);
  assert.match(statusEn(s.fake), /alerts: The answer is an old one/);
  assert.equal(BEGIN, 20 * SECOND);
});
