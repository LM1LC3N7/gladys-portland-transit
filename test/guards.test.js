// The guards toward the web services: the daily budget of the AppID (counted
// before each request, kept in /data, per Portland day), a refused AppID
// never sent again on its own (yet a new one always tried), the pauses, the
// restart pace, and the secret.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { FEATURES } from '../src/constants.js';
import { createMemoryStore } from '../src/store.js';
import {
  APP_ID,
  BEGIN,
  F,
  HOME,
  HOUR,
  MINUTE,
  SECOND,
  START,
  alert,
  alertsDoc,
  createApi,
  defaultWorld,
  errorDoc,
  json,
  published,
  refusal,
  setup,
  statusEn,
} from './helpers/setup.js';

const S = (key) => F(1, '8989', key);
const TODAY = '2026-12-04';
const ONE = { app_id: APP_ID, stop1_id: '8989' };
/** Another test AppID, built at run time. */
const other = (n) => ['OTHER', 'APPID', String(n).padStart(10, '0')].join('');

const printOf = (salt, label, key) =>
  createHash('sha256').update(`${salt}\u0000${label}\u0000${key}`).digest('hex').slice(0, 2);

test('each request is counted in /data before it leaves, the alerts too', async (t) => {
  const store = createMemoryStore();
  const counts = [];
  const api = createApi((call, a) => {
    counts.push([call.kind, store.data?.quota?.count]);
    return defaultWorld(call, a);
  });
  const s = await setup({ store, api, config: ONE });
  t.after(() => s.app.stop());
  await s.begin();
  await s.wait(60 * SECOND);
  assert.deepEqual(counts, [
    ['arrivals', 1],
    ['alerts', 2],
    ['arrivals', 3],
  ]);
  assert.equal(store.data.quota.day, TODAY);
  // Nothing of the AppID is in /data, not even a print: the day and the count only.
  assert.deepEqual(Object.keys(store.data.quota).sort(), ['count', 'day']);
  assert.doesNotMatch(JSON.stringify(store.data), new RegExp(APP_ID));
});

test('a spent budget stops every request until the next Portland day; the count survives a restart', async (t) => {
  const config = { ...ONE, daily_budget: '5000', refresh_seconds: '600' };
  const SALT = 'ef'.repeat(16);
  const store = createMemoryStore({
    salt: SALT,
    lastAttemptAt: START - HOUR,
    quota: { day: TODAY, count: 4999 },
  });
  const s = await setup({ store, config });
  t.after(() => s.app.stop());
  await s.begin();
  await s.wait(10 * MINUTE);
  // One request left: the arrivals; the alerts and the next round find the budget spent.
  assert.equal(s.api.count('arrivals'), 1);
  assert.equal(s.api.count('alerts'), 0);
  assert.equal(store.data.quota.count, 5000);
  assert.match(statusEn(s.fake), /daily budget of the AppID is spent/);
  assert.match(statusEn(s.fake), /AppID: 5000 of 5000 requests today/);
  // At the next Portland midnight (08:00 UTC), a new day.
  const midnight = Date.parse('2026-12-05T08:00:00Z');
  await s.wait(midnight - s.clock.now() + 11 * MINUTE);
  assert.equal(s.api.count('arrivals'), 2);
  assert.equal(store.data.quota.day, '2026-12-05');
});

test('the interval is stretched to fit 90 % of the budget, alerts included', async (t) => {
  const config = {
    ...HOME,
    stop3_id: '1',
    stop4_id: '2',
    stop5_id: '3',
    stop6_id: '4',
    daily_budget: '5000',
    refresh_seconds: '30',
  };
  const s = await setup({ config });
  t.after(() => s.app.stop());
  await s.begin();
  // 6 stops: alerts 6 x 288 = 1728 a day; 6 x 86400 / (4500 - 1728) = 187.0 s.
  assert.equal(s.app.interval, 188 * SECOND);
  assert.match(statusEn(s.fake), /Reads every 188 s \(not 30 s\) to fit the daily budget/);
  await s.wait(24 * HOUR);
  const today = s.api.calls.filter((c) => c.wall < Date.parse('2026-12-05T08:00:00Z'));
  assert.ok(today.length <= 4500, `${today.length} requests`);
});

test('a refused AppID (403 and its text): never sent again on its own, even after a restart', async (t) => {
  const store = createMemoryStore();
  const api = createApi((call, a) => refusal(a.clock.now()));
  const s = await setup({ store, api });
  t.after(() => s.app.stop());
  await s.begin();
  await s.wait(30 * MINUTE);
  assert.equal(s.api.calls.length, 1, 'one request, then nothing');
  assert.match(statusEn(s.fake), /refused the AppID/);
  assert.match(store.data.refused.a, /^[0-9a-f]{2}$/);
  assert.match(store.data.refused.b, /^[0-9a-f]{2}$/);
  const again = await setup({ store, api: createApi(api.world) });
  t.after(() => again.app.stop());
  await again.begin();
  await again.wait(5 * MINUTE);
  assert.equal(again.api.calls.length, 0);
  // A new AppID: tried at once.
  await again.app.start({ ...HOME, app_id: other(1) });
  await again.wait(BEGIN + 60 * SECOND);
  assert.ok(again.api.calls.length >= 1);
});

test('an error naming the appID inside a 200 answer is never a refusal: the AppID keeps being asked', async () => {
  // The second names the location: "unknown stop" (asked again in 30 min), still no refusal.
  for (const [message, again] of [
    ['Invalid appID', true],
    ['Location 8989 is not available to this appID tier', false],
  ]) {
    const store = createMemoryStore();
    const s = await setup({
      store,
      config: ONE,
      api: createApi((call, a) =>
        call.kind === 'arrivals' ? errorDoc(message) : defaultWorld(call, a),
      ),
    });
    await s.begin();
    await s.wait(10 * MINUTE);
    await s.app.stop();
    assert.doesNotMatch(statusEn(s.fake), /refused the AppID/, message);
    assert.equal(store.data.refused ?? null, null, message);
    assert.equal(s.api.count('arrivals') > 1, again, `${message}: asked again`);
  }
});

test('the button retries a refused AppID once, 30 s apart; a success lifts the refusal', async (t) => {
  let refuse = true;
  const api = createApi((call, a) => (refuse ? refusal(a.clock.now()) : defaultWorld(call, a)));
  const s = await setup({ api, config: ONE });
  t.after(() => s.app.stop());
  await s.begin();
  assert.equal(s.api.calls.length, 1);
  // Too soon after the refused request: nothing sent.
  await s.app.testConnection();
  assert.equal(s.api.calls.length, 1);
  await s.wait(60 * SECOND);
  const failed = s.app.testConnection();
  await s.wait(2 * SECOND);
  const message = await failed;
  assert.equal(s.api.calls.length, 2);
  assert.match(message.en, /refused the AppID/);
  await s.wait(60 * SECOND);
  refuse = false;
  const ok = s.app.testConnection();
  await s.wait(2 * SECOND);
  await ok;
  assert.equal(s.api.calls.length, 3);
  assert.deepEqual(published(s.fake, S(FEATURES.DEPARTURES)), [2]);
  await s.wait(60 * SECOND);
  assert.ok(s.api.count('arrivals') >= 4, 'the rounds read again');
  // Without a refused AppID, the button never reads.
  const before = s.api.calls.length;
  await s.app.testConnection();
  assert.equal(s.api.calls.length, before);
});

test('a 429 pauses that web service only, doubled; a 5xx too; kept in /data', async (t) => {
  const store = createMemoryStore();
  let mode = 429;
  const api = createApi((call, a) => {
    if (call.kind !== 'arrivals' || !mode) return defaultWorld(call, a);
    return json({}, { status: mode, date: a.clock.now() });
  });
  const s = await setup({ store, api, config: ONE });
  t.after(() => s.app.stop());
  await s.begin();
  assert.equal(store.data.pause.arrivals.kind, 'rate');
  await s.wait(20 * MINUTE);
  const at = s.api.calls.filter((c) => c.kind === 'arrivals').map((c) => c.at);
  assert.equal(at.length, 4);
  for (const [i, minutes] of [2, 4, 8].entries()) {
    assert.ok(at[i + 1] - at[i] >= minutes * MINUTE, `gap ${i}`);
    assert.ok(at[i + 1] - at[i] <= (minutes + 1) * MINUTE + SECOND, `gap ${i}`);
  }
  assert.equal(store.data.pause.arrivals.level429, 4);
  // The alerts are not paused by the arrivals.
  assert.ok(s.api.count('alerts') >= 4);
  mode = 503;
  await s.wait(30 * MINUTE);
  assert.equal(store.data.pause.arrivals.kind, 'server');
  assert.ok(store.data.pause.arrivals.level5xx >= 2);
  mode = 0;
  await s.wait(2 * HOUR);
  assert.equal(store.data.pause.arrivals, undefined);
  assert.ok(published(s.fake, S(FEATURES.DEPARTURES)).length > 0);
});

test('Retry-After is kept when longer, bounded to 6 h', async (t) => {
  const store = createMemoryStore();
  const api = createApi((call, a) =>
    call.kind === 'arrivals'
      ? json({}, { status: 429, date: a.clock.now(), headers: { 'retry-after': '1800' } })
      : defaultWorld(call, a),
  );
  const s = await setup({ store, api, config: ONE });
  t.after(() => s.app.stop());
  await s.begin();
  await s.wait(29 * MINUTE);
  assert.equal(s.api.count('arrivals'), 1);
  await s.wait(2 * MINUTE);
  assert.equal(s.api.count('arrivals'), 2);
});

test('a 401 or 403 without the text of the service, or on the alerts, is never a refusal', async () => {
  for (const [kind, response] of [
    ['arrivals', (now) => json('Forbidden', { status: 403, date: now })],
    ['arrivals', (now) => json('Unauthorized', { status: 401, date: now })],
    ['alerts', (now) => refusal(now)],
  ]) {
    const store = createMemoryStore();
    const api = createApi((call, a) =>
      call.kind === kind ? response(a.clock.now()) : defaultWorld(call, a),
    );
    const s = await setup({ store, api, config: ONE });
    await s.begin();
    await s.app.stop();
    assert.equal(store.data.refused ?? null, null, kind);
    assert.equal(store.data.pause[kind].kind, 'http', kind);
    assert.doesNotMatch(statusEn(s.fake), /refused the AppID/, kind);
    assert.match(statusEn(s.fake), /unexpected answer from the web services \(HTTP 40[13]\)/i);
  }
});

test('an alerts failure never pauses nor refuses the arrivals', async (t) => {
  const store = createMemoryStore();
  const api = createApi((call, a) =>
    call.kind === 'alerts' ? json({}, { status: 500, date: a.clock.now() }) : defaultWorld(call, a),
  );
  const s = await setup({ store, api, config: ONE });
  t.after(() => s.app.stop());
  await s.begin();
  await s.wait(5 * MINUTE);
  assert.equal(store.data.pause.alerts.kind, 'server');
  assert.equal(store.data.pause.arrivals, undefined);
  assert.equal(s.api.count('arrivals'), 6);
});

test('a restart never reads sooner than the interval; /data future or unreadable waits 30 s', async (t) => {
  const store = createMemoryStore({ lastAttemptAt: START - 20 * SECOND });
  const s = await setup({ store });
  t.after(() => s.app.stop());
  await s.app.start(HOME);
  await s.wait(39 * SECOND);
  assert.equal(s.api.calls.length, 0);
  await s.wait(2 * SECOND);
  assert.equal(s.api.count('arrivals', '8989'), 1);
  for (const st of [
    createMemoryStore({ lastAttemptAt: START + HOUR }),
    createMemoryStore(undefined, { status: 'unreadable' }),
  ]) {
    const r = await setup({ store: st });
    await r.app.start(HOME);
    await r.wait(29 * SECOND);
    assert.equal(r.api.calls.length, 0);
    await r.wait(2 * SECOND);
    assert.equal(r.api.count('arrivals', '8989'), 1);
    await r.app.stop();
  }
});

test('an unreadable /data is never overwritten', async (t) => {
  const store = createMemoryStore(undefined, { status: 'unreadable' });
  const s = await setup({ store });
  t.after(() => s.app.stop());
  await s.app.start(HOME);
  await s.wait(2 * MINUTE);
  assert.equal(store.saves, 0);
  assert.match(statusEn(s.fake), /unreadable: left untouched/);
  assert.doesNotMatch(statusEn(s.fake), /could not be written/);
  s.app.lastSaveFailed = true;
  assert.equal(await s.app.persist(), false);
  assert.equal(s.app.lastSaveFailed, false);
  assert.equal(store.saves, 0);
});

test('the AppID never reaches the logs, /data, the status nor Gladys', async (t) => {
  const store = createMemoryStore();
  let n = 0;
  const api = createApi((call, a) => {
    n += 1;
    if (n === 1) return 'network';
    if (n === 6) return refusal(a.clock.now());
    return defaultWorld(call, a);
  });
  const s = await setup({ store, api });
  t.after(() => s.app.stop());
  await s.begin();
  await s.wait(3 * MINUTE);
  await s.app.testConnection();
  const everything = JSON.stringify([
    s.lines,
    store.data,
    s.fake.connectionStatuses,
    s.fake.states,
    s.fake.discoveredDevices,
    s.fake.sceneEvents,
  ]);
  assert.ok(!everything.includes(APP_ID));
  assert.ok(!everything.includes(APP_ID.slice(0, 8)));
  assert.ok(s.api.calls.some((c) => c.params.get('appID') === APP_ID));
});

test('the prints cannot tell the AppID back: 1 AppID in 256 shares one of them', async (t) => {
  const s = await setup();
  t.after(() => s.app.stop());
  s.app.load();
  const target = s.app.refusedPrints(APP_ID);
  let one = 0;
  let both = 0;
  for (let i = 0; i < 4096; i += 1) {
    const p = s.app.refusedPrints(other(i));
    if (p.a === target.a) one += 1;
    if (p.a === target.a && p.b === target.b) both += 1;
  }
  assert.ok(one > 4 && one < 40, `${one} of 4096`);
  assert.ok(both <= 2, `${both} of 4096 share both`);
});

test('after a restart, a new AppID whose first print matches the refused one is still tried', async (t) => {
  const SALT = '12'.repeat(16);
  const refused = { a: printOf(SALT, 'refused-a', APP_ID), b: printOf(SALT, 'refused-b', APP_ID) };
  // A new AppID sharing the first print (bounded search, asserted).
  let twin = null;
  for (let i = 0; i < 20000 && !twin; i += 1) {
    const candidate = other(i);
    if (
      printOf(SALT, 'refused-a', candidate) === refused.a &&
      printOf(SALT, 'refused-b', candidate) !== refused.b
    ) {
      twin = candidate;
    }
  }
  assert.ok(twin, 'a twin of the first print was found');
  const store = createMemoryStore({ salt: SALT, refused });
  const s = await setup({ store, config: { ...ONE, app_id: twin } });
  t.after(() => s.app.stop());
  await s.begin();
  assert.equal(s.api.count('arrivals'), 1);
  // The refused AppID itself stays refused after a restart.
  const r = await setup({ store: createMemoryStore({ salt: SALT, refused }), config: ONE });
  t.after(() => r.app.stop());
  await r.begin();
  assert.equal(r.api.calls.length, 0);
});

test('in the process, another AppID is tried even when its prints match the refused one', async (t) => {
  const api = createApi((call, a) =>
    call.params.get('appID') === APP_ID ? refusal(a.clock.now()) : defaultWorld(call, a),
  );
  const s = await setup({ api, config: ONE });
  t.after(() => s.app.stop());
  await s.begin();
  // Forge a twin: the prints of /data made to match the new AppID (as a collision would).
  const twin = other(7);
  s.app.persisted.refused = s.app.refusedPrints(twin);
  await s.app.start({ ...ONE, app_id: twin });
  await s.wait(61 * SECOND);
  assert.equal(s.api.count('arrivals'), 2);
  assert.deepEqual(published(s.fake, S(FEATURES.DEPARTURES)), [2]);
});

test('no AppID: the status says so, nothing is sent', async (t) => {
  const s = await setup({ config: { ...HOME, app_id: '' } });
  t.after(() => s.app.stop());
  await s.begin();
  assert.equal(s.api.calls.length, 0);
  assert.match(statusEn(s.fake), /AppID: No AppID in the configuration/);
  assert.deepEqual(published(s.fake, S(FEATURES.NEXT)), []);
});

test('another AppID goes on with the count of the day; a quota day after tomorrow in /data is not believed', async () => {
  const SALT = '34'.repeat(16);
  const key2 = other(1);
  for (const [quota, key, sent] of [
    [{ day: TODAY, count: 5000 }, APP_ID, 0],
    // The quota is the web services': another AppID goes on counting.
    [{ day: TODAY, count: 5000 }, key2, 0],
    // A key written by an older version is read and dropped.
    [{ day: TODAY, count: 5000, key: 'ab' }, key2, 0],
    [{ day: '2027-01-15', count: 5000 }, APP_ID, 1],
    [{ day: '2026-12-05', count: 5000 }, APP_ID, 0],
  ]) {
    const store = createMemoryStore({ salt: SALT, quota });
    const s = await setup({ store, config: { ...ONE, app_id: key, daily_budget: '5000' } });
    await s.begin();
    await s.app.stop();
    assert.equal(
      s.api.count('arrivals'),
      sent,
      `${key === APP_ID ? 'same' : 'other'} AppID, ${quota.day}`,
    );
    assert.equal(store.data.quota.key, undefined);
  }
});

test('a pause is never longer than 6 h, whatever the level kept in /data', async (t) => {
  const store = createMemoryStore({
    pause: { arrivals: { until: null, kind: 'rate', status: 429, level429: 25, level5xx: 25 } },
  });
  const api = createApi((call, a) =>
    call.kind === 'arrivals'
      ? json({}, { status: 429, date: a.clock.now() })
      : defaultWorld(call, a),
  );
  const s = await setup({ store, api, config: ONE });
  t.after(() => s.app.stop());
  await s.begin();
  assert.ok(store.data.pause.arrivals.until - s.clock.now() <= 6 * HOUR);
  await s.wait(6 * HOUR + 2 * MINUTE);
  assert.equal(s.api.count('arrivals'), 2);
});

test('a pause in /data longer than 12 h is not believed; a shorter one holds after a restart', async () => {
  const long = createMemoryStore({
    pause: { arrivals: { until: START + 10 * 24 * HOUR, kind: 'rate', level429: 1 } },
  });
  const s = await setup({ store: long, config: ONE });
  await s.begin();
  await s.app.stop();
  assert.equal(s.api.count('arrivals'), 1);
  const held = createMemoryStore({
    pause: { arrivals: { until: START + 30 * MINUTE, kind: 'rate', level429: 1 } },
  });
  const r = await setup({ store: held, config: ONE });
  await r.begin();
  await r.wait(25 * MINUTE);
  assert.equal(r.api.count('arrivals'), 0);
  await r.wait(6 * MINUTE);
  assert.ok(r.api.count('arrivals') >= 1);
  await r.app.stop();
});

test('an unreadable /data is read again every 10 s; once readable, merged on the safe side', async (t) => {
  const SALT = 'ab'.repeat(16);
  let readable = false;
  let data = null;
  let loads = 0;
  let saves = 0;
  const store = {
    load() {
      loads += 1;
      return readable
        ? { status: 'ok', data: structuredClone(data) }
        : { status: 'unreadable', data: {} };
    },
    async save(next) {
      saves += 1;
      data = structuredClone(next);
    },
  };
  const config = { ...ONE, daily_budget: '5000' };
  const s = await setup({ store, config });
  t.after(() => s.app.stop());
  await s.app.start(config);
  await s.wait(31 * SECOND);
  assert.equal(s.api.count('arrivals'), 1);
  assert.equal(saves, 0, 'never written while unreadable');
  const before = loads;
  await s.wait(30 * SECOND);
  assert.ok(loads - before >= 2 && loads - before <= 4, `${loads - before} reads in 30 s`);
  readable = true;
  data = { salt: SALT, quota: { day: TODAY, count: 4950 } };
  await s.wait(10 * SECOND);
  assert.equal(data.salt, SALT);
  assert.ok(data.quota.count >= 4950);
  await s.wait(4 * HOUR);
  assert.ok(s.api.calls.length <= 4 + 50, `${s.api.calls.length} requests`);
  assert.equal(data.quota.count, 5000);
  assert.doesNotMatch(statusEn(s.fake), /unreadable/);
});

test('a refusal found in /data once readable again holds, unless the AppID was accepted meanwhile', async () => {
  const SALT = 'cd'.repeat(16);
  const refused = { a: printOf(SALT, 'refused-a', APP_ID), b: printOf(SALT, 'refused-b', APP_ID) };
  for (const [answer, sentAfter] of [
    ['network', 0],
    ['refused', 0],
    ['ok', 'some'],
  ]) {
    let readable = false;
    const store = {
      load: () =>
        readable
          ? { status: 'ok', data: { salt: SALT, refused } }
          : { status: 'unreadable', data: {} },
      save: async () => {},
    };
    const api = createApi((call, a) => {
      if (answer === 'network') return 'network';
      if (answer === 'refused') return refusal(a.clock.now());
      return defaultWorld(call, a);
    });
    const s = await setup({ store, api, config: ONE });
    await s.app.start(ONE);
    await s.wait(31 * SECOND);
    const first = s.api.calls.length;
    assert.ok(first >= 1);
    readable = true;
    await s.wait(10 * SECOND);
    await s.wait(5 * MINUTE);
    await s.app.stop();
    const after = s.api.count('arrivals') - 1;
    if (sentAfter === 0) assert.equal(after, 0, `${answer}: still refused`);
    else assert.ok(after >= 4, `${after} reads after the merge`);
  }
});

test('a paused web service spends nothing of the budget', async () => {
  const store = createMemoryStore();
  const api = createApi((call, a) =>
    call.kind === 'arrivals'
      ? json({}, { status: 429, date: a.clock.now() })
      : defaultWorld(call, a),
  );
  const s = await setup({ store, api, config: ONE });
  await s.begin();
  await s.wait(10 * MINUTE);
  await s.app.stop();
  assert.equal(store.data.quota.count, s.api.calls.length);
});

test('a round that fails still arms the next one', async (t) => {
  const s = await setup();
  t.after(() => s.app.stop());
  await s.begin();
  const devices = s.gladys.devices;
  Object.defineProperty(s.gladys, 'devices', {
    configurable: true,
    get() {
      throw new Error('broken');
    },
  });
  await s.wait(3 * MINUTE);
  assert.ok(s.api.count('arrivals', '8989') >= 4, `${s.api.count('arrivals', '8989')} rounds`);
  Object.defineProperty(s.gladys, 'devices', { configurable: true, value: devices });
});

test('a quota day later than today (the clock went back) keeps counting on it', async (t) => {
  const SALT = '56'.repeat(16);
  const store = createMemoryStore({
    salt: SALT,
    quota: { day: '2026-12-05', count: 5000 },
  });
  const s = await setup({ store, config: { ...ONE, daily_budget: '5000' } });
  t.after(() => s.app.stop());
  await s.begin();
  assert.equal(s.api.calls.length, 0);
  assert.equal(store.data.quota.day, '2026-12-05');
});

test('the button retry is counted in the budget', async (t) => {
  const store = createMemoryStore();
  const api = createApi((call, a) => refusal(a.clock.now()));
  const s = await setup({ store, api, config: ONE });
  t.after(() => s.app.stop());
  await s.begin();
  await s.wait(60 * SECOND);
  const job = s.app.testConnection();
  await s.wait(2 * SECOND);
  await job;
  assert.equal(s.api.calls.length, 2);
  assert.equal(store.data.quota.count, 2);
});

test('the alert ids reach /data before the scene events leave', async (t) => {
  const store = createMemoryStore();
  const extra = [];
  const s = await setup({
    store,
    config: ONE,
    api: createApi((call, a) =>
      call.kind === 'alerts' ? alertsDoc(a.clock.now(), extra) : defaultWorld(call, a),
    ),
  });
  t.after(() => s.app.stop());
  await s.begin();
  let seenAtSend = null;
  const publish = s.gladys.publishSceneEvent.bind(s.gladys);
  s.gladys.publishSceneEvent = (key, data) => {
    seenAtSend = store.data.watches.stop1.seen[data.alert_id];
    return publish(key, data);
  };
  extra.push(alert(7, s.clock.now()));
  await s.wait(5 * MINUTE);
  assert.ok(Number.isFinite(seenAtSend), 'the id was saved before the event');
});

test('a pause started by a late answer of an older round holds the request waiting for it', async (t) => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const api = createApi(async (call, a) => {
    if (call.kind === 'arrivals' && call.params.get('locIDs') === '8989') {
      await gate;
      return json({}, { status: 429, date: a.clock.now() });
    }
    return defaultWorld(call, a);
  });
  const s = await setup({ api, config: ONE });
  t.after(() => s.app.stop());
  await s.app.start(ONE);
  await s.wait(0);
  assert.equal(s.api.calls.length, 1);
  // Another stop while the first request is out: the new round waits for it.
  s.app.start({ ...ONE, stop1_id: '7787' });
  await s.wait(0);
  release();
  await s.wait(5 * SECOND);
  assert.equal(s.api.count('arrivals', '7787'), 0, 'held by the pause the late 429 started');
  assert.match(statusEn(s.fake), /asked to slow down \(429\)/);
});
