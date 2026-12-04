// The two web services read strictly: their errors, their lists, their
// times; the HTTP layer bounded in size and time; the refusal told apart.
// Also the Portland day and the /data file store (errors injected, no chmod).

import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alertsUrl, arrivalsUrl, getJson, readAlerts, readArrivals } from '../src/trimet.js';
import { MAX_BODY_BYTES, REQUEST_TIMEOUT, USER_AGENT } from '../src/constants.js';
import { createFileStore, MAX_STATE_BYTES } from '../src/store.js';
import { portlandDay, readEpochMs } from '../src/time.js';
import { settle, testClock } from './kit/clock.mjs';
import {
  APP_ID,
  START,
  alert,
  alertsDoc,
  arrival,
  arrivalsDoc,
  errorDoc,
  json,
  location,
  refusal,
} from './helpers/setup.js';

const NOW = START;
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('the URLs: the AppID in the query string only; one stop; the routes of the alerts', () => {
  const a = new URL(arrivalsUrl(APP_ID, '8989'));
  assert.equal(a.origin + a.pathname, 'https://developer.trimet.org/ws/v2/arrivals');
  assert.equal(a.searchParams.get('locIDs'), '8989');
  assert.equal(a.searchParams.get('appID'), APP_ID);
  assert.equal(a.searchParams.get('json'), 'true');
  const b = new URL(alertsUrl(APP_ID, '8989', ['20', '15']));
  assert.equal(b.origin + b.pathname, 'https://developer.trimet.org/ws/v2/alerts');
  assert.equal(b.searchParams.get('routes'), '20,15');
  assert.equal(new URL(alertsUrl(APP_ID, '8989')).searchParams.has('routes'), false);
});

test('arrivals: the documented fields; the times as numbers or digits; a list of one', () => {
  const read = readArrivals(
    arrivalsDoc(
      NOW,
      [arrival(NOW, 4), arrival(NOW, 9, { estimated: String(NOW + 9 * 60000) })],
      [location(8989, 'SE Stark & 92nd')],
    ),
  );
  assert.equal(read.ok, true);
  assert.equal(read.at, NOW);
  assert.equal(read.arrivals.length, 2);
  assert.equal(read.arrivals[0].stop, '8989');
  assert.equal(read.arrivals[0].route, '20');
  assert.equal(read.arrivals[0].sign, '20 To Gresham TC');
  assert.equal(read.arrivals[1].time, NOW + 9 * 60000);
  assert.equal(read.locations.get('8989').desc, 'SE Stark & 92nd');
  const one = readArrivals({
    resultSet: { queryTime: NOW, arrival: arrival(NOW, 3), location: location(8989, 'X') },
  });
  assert.equal(one.arrivals.length, 1);
  // The doc spells `fullsign`, the JSON outputs `fullSign`: both read.
  const sign = readArrivals(
    arrivalsDoc(
      NOW,
      [arrival(NOW, 3, { shortSign: null, fullSign: undefined, fullsign: 'Full' })],
      [],
    ),
  );
  assert.equal(sign.arrivals[0].sign, 'Full');
});

test('arrivals: the time by status; canceled and drop-off only skipped; nothing guessed', () => {
  const read = (over) => readArrivals(arrivalsDoc(NOW, [arrival(NOW, 5, over)], [])).arrivals?.[0];
  assert.equal(read({ status: 'estimated' }).time, NOW + 5 * 60000);
  assert.equal(read({ status: 'scheduled' }).time, NOW + 4 * 60000);
  assert.equal(read({ status: 'scheduled' }).estimated, false);
  assert.equal(read({ status: 'delayed' }).time, NOW + 5 * 60000);
  assert.equal(read({ status: 'delayed', estimated: null }).time, NOW + 4 * 60000);
  assert.equal(read({ status: 'canceled' }).skip, true);
  assert.equal(read({ dropOffOnly: true }).skip, true);
  for (const bad of [
    { status: 'early' },
    { status: undefined },
    { status: 'estimated', estimated: null },
    { estimated: 'soon' },
    { estimated: 1.5 },
    { estimated: 12 },
    { locid: 'abc' },
    { route: 'Red' },
    { dropOffOnly: 'yes' },
  ]) {
    assert.deepEqual(
      readArrivals(arrivalsDoc(NOW, [arrival(NOW, 5, bad)], [])),
      { ok: false, kind: 'unreadable' },
      JSON.stringify(bad),
    );
  }
});

test('arrivals: errors in a 200 answer, the envelope, the time of the answer', () => {
  // An error inside a 200 is never a refusal of the AppID.
  assert.deepEqual(readArrivals(errorDoc('Invalid appID')), { ok: false, kind: 'api_error' });
  assert.deepEqual(readArrivals(errorDoc('Location id not found 99')), {
    ok: false,
    kind: 'stop_missing',
  });
  assert.deepEqual(readArrivals(errorDoc('Something else')), { ok: false, kind: 'api_error' });
  assert.deepEqual(readArrivals({ resultSet: { errorMessage: 'Invalid appID' } }), {
    ok: false,
    kind: 'api_error',
  });
  assert.deepEqual(readArrivals({}), { ok: false, kind: 'format' });
  assert.deepEqual(readArrivals(null), { ok: false, kind: 'format' });
  assert.deepEqual(readArrivals({ resultSet: { arrival: [] } }), { ok: false, kind: 'no_date' });
  assert.deepEqual(readArrivals({ resultSet: { queryTime: '2026-12-04', arrival: [] } }), {
    ok: false,
    kind: 'no_date',
  });
  assert.deepEqual(readArrivals({ resultSet: { queryTime: NOW, arrival: 'x' } }), {
    ok: false,
    kind: 'format',
  });
  const many = Array.from({ length: 501 }, () => arrival(NOW, 5));
  assert.deepEqual(readArrivals(arrivalsDoc(NOW, many, [])), { ok: false, kind: 'format' });
  const reporting = readArrivals(
    arrivalsDoc(NOW, [], [], {
      reportingStatus: {
        location: [{ id: 8989, status: 'notReported' }],
        route: { route: 20, status: 'canceled' },
      },
    }),
  );
  assert.equal(reporting.reporting.locations.get('8989'), 'notReported');
  assert.equal(reporting.reporting.routes.get('20'), 'canceled');
});

test('alerts: the documented fields; an id and a text needed; links of trimet.org only', () => {
  const read = readAlerts(
    alertsDoc(NOW, [
      alert(1, NOW),
      alert(1, NOW),
      alert(2, NOW, { header_text: null, system_wide_flag: true }),
    ]),
  );
  assert.equal(read.ok, true);
  assert.equal(read.alerts.length, 2);
  assert.equal(read.alerts[0].headline, 'Alert 1');
  assert.equal(read.alerts[0].url, 'https://trimet.org/alerts/1');
  assert.deepEqual(read.alerts[0].routes, ['20']);
  assert.equal(read.alerts[1].headline, 'Synthetic alert 2: buses detoured.');
  assert.equal(read.alerts[1].systemWide, true);
  const link = (url) =>
    readAlerts(alertsDoc(NOW, [alert(3, NOW, { info_link_url: url })])).alerts[0].url;
  assert.equal(link('https://evil.example/x'), '');
  assert.equal(link('https://trimet.org.evil.example/x'), '');
  assert.equal(link('http://news.trimet.org/a'), 'https://news.trimet.org/a');
  assert.equal(link(null), '');
  assert.deepEqual(readAlerts(alertsDoc(NOW, [alert(4, NOW, { id: 'x' })])), {
    ok: false,
    kind: 'unreadable',
  });
  assert.deepEqual(readAlerts(alertsDoc(NOW, [alert(4, NOW, { header_text: '', desc: '' })])), {
    ok: false,
    kind: 'unreadable',
  });
  assert.deepEqual(readAlerts(errorDoc('oops')), { ok: false, kind: 'api_error' });
  assert.deepEqual(readAlerts({ resultSet: { alert: [] } }), { ok: true, at: null, alerts: [] });
  assert.deepEqual(readAlerts({ resultSet: { queryTime: 'x', alert: [] } }), {
    ok: false,
    kind: 'no_date',
  });
  const cut = readAlerts(alertsDoc(NOW, [alert(5, NOW, { desc: 'a\u0007b'.repeat(2000) })]));
  assert.ok([...cut.alerts[0].description].length <= 900);
  assert.ok(!cut.alerts[0].description.includes('\u0007'));
});

test('getJson: an honest User-Agent, no redirect followed, statuses sorted', async () => {
  let init;
  const ok = await getJson('https://x.test/a', {
    fetchImpl: async (_u, i) => {
      init = i;
      return json({ a: 1 }, { date: NOW });
    },
  });
  assert.deepEqual(ok, { ok: true, json: { a: 1 }, serverDate: NOW - (NOW % 1000) });
  assert.equal(init.headers['User-Agent'], USER_AGENT);
  assert.equal(
    USER_AGENT,
    `gladys-portland-transit/${pkg.version} (+https://github.com/LM1LC3N7/gladys-portland-transit)`,
  );
  assert.equal(init.headers.Accept, 'application/json');
  assert.equal(init.redirect, 'error');
  const status = async (code, headers, body = {}) =>
    getJson('u', { fetchImpl: async () => json(body, { status: code, date: NOW, headers }) });
  const rate = await status(429, { 'retry-after': '120' });
  assert.equal(rate.kind, 'rate');
  assert.equal(rate.retryAfter, 120000);
  assert.equal((await status(429, { 'retry-after': '99999999' })).retryAfter, 6 * 3600 * 1000);
  assert.equal((await status(503)).kind, 'server');
  assert.equal((await status(403, {}, 'Forbidden')).kind, 'http');
  assert.equal((await status(404)).kind, 'http');
  const refused = await getJson('u', { fetchImpl: async () => refusal(NOW) });
  assert.deepEqual(refused, {
    ok: false,
    kind: 'appid',
    status: 403,
    serverDate: NOW - (NOW % 1000),
  });
  // A huge 403 is never read in full: an unexpected answer.
  const huge = await getJson('u', {
    fetchImpl: async () =>
      new Response('A valid appID is required'.padStart(10000, ' '), { status: 403 }),
  });
  assert.equal(huge.kind, 'http');
  const html = await getJson('u', {
    fetchImpl: async () => new Response('<html>', { headers: { 'content-type': 'text/html' } }),
  });
  assert.equal(html.kind, 'format');
});

test('getJson: a body too large is cut, announced or streamed', async () => {
  const announced = await getJson('u', {
    fetchImpl: async () => json({}, { headers: { 'content-length': String(MAX_BODY_BYTES + 1) } }),
  });
  assert.equal(announced.kind, 'too_big');
  let pulled = 0;
  const stream = new ReadableStream({
    pull(controller) {
      pulled += 1;
      if (pulled > 1000) controller.close();
      else controller.enqueue(new Uint8Array(64 * 1024));
    },
  });
  const streamed = await getJson('u', {
    fetchImpl: async () =>
      new Response(stream, { headers: { 'content-type': 'application/json' } }),
  });
  assert.equal(streamed.kind, 'too_big');
  assert.ok(pulled < 40, `${pulled} chunks read`);
});

test('getJson: a server that never answers times out at 15 s, never throws', async () => {
  const clock = testClock({ start: NOW });
  const job = getJson('u', {
    timers: clock.timers,
    fetchImpl: (_u, init) =>
      new Promise((_, reject) =>
        init.signal.addEventListener('abort', () => reject(new Error('aborted'))),
      ),
  });
  await clock.advance(REQUEST_TIMEOUT);
  // Bounded: a request that would not end fails the test, never hangs it.
  const outcome = await Promise.race([job, settle(20).then(() => 'still pending')]);
  assert.deepEqual(outcome, { ok: false, kind: 'timeout', serverDate: null });
  const failed = await getJson('u', {
    fetchImpl: async () => {
      throw new TypeError(`fetch failed https://developer.trimet.org/?appID=${APP_ID}`);
    },
  });
  assert.equal(JSON.stringify(failed).includes(APP_ID), false);
});

test('the Portland day: west and east of midnight, across the changes of hour', () => {
  assert.equal(portlandDay(Date.parse('2026-12-05T07:59:59Z')), '2026-12-04');
  assert.equal(portlandDay(Date.parse('2026-12-05T08:00:00Z')), '2026-12-05');
  // Summer (PDT, UTC-7).
  assert.equal(portlandDay(Date.parse('2026-07-01T06:59:59Z')), '2026-06-30');
  assert.equal(portlandDay(Date.parse('2026-07-01T07:00:00Z')), '2026-07-01');
  // The night of the spring change (2026-03-08) and of the fall change (2026-11-01).
  assert.equal(portlandDay(Date.parse('2026-03-08T07:59:00Z')), '2026-03-07');
  assert.equal(portlandDay(Date.parse('2026-03-08T10:30:00Z')), '2026-03-08');
  assert.equal(portlandDay(Date.parse('2026-11-01T06:59:00Z')), '2026-10-31');
  assert.equal(portlandDay(Date.parse('2026-11-01T09:30:00Z')), '2026-11-01');
});

test('the times of the web services: integers of ms, strictly', () => {
  assert.equal(readEpochMs(NOW), NOW);
  assert.equal(readEpochMs(String(NOW)), NOW);
  for (const bad of [null, '', '1e12', NOW + 0.5, -1, 12, '2026-12-04', true, Infinity]) {
    assert.equal(readEpochMs(bad), null, String(bad));
  }
});

test('the file store: absent, unreadable kinds, truncated, too large; never thrown', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pdx-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'state.json');
  assert.equal(createFileStore(file).load().status, 'absent');
  const store = createFileStore(file);
  await store.save({ salt: 'x', n: 1 });
  assert.deepEqual(store.load(), { status: 'ok', data: { salt: 'x', n: 1 } });
  await writeFile(file, '{"salt": "x", "n"');
  assert.equal(createFileStore(file).load().status, 'unreadable');
  await writeFile(file, '[]');
  assert.equal(createFileStore(file).load().status, 'unreadable');
  await writeFile(file, ' '.repeat(MAX_STATE_BYTES + 1));
  assert.equal(createFileStore(file).load().status, 'unreadable');
  const sub = join(dir, 'a-dir');
  await mkdir(sub);
  assert.equal(createFileStore(sub).load().status, 'unreadable', 'EISDIR');
  for (const code of ['EACCES', 'EIO']) {
    const fail = () => {
      throw Object.assign(new Error(code), { code });
    };
    assert.equal(
      createFileStore(file, { statSync: fail }).load().status,
      'unreadable',
      `stat ${code}`,
    );
    assert.equal(
      createFileStore(file, { statSync: () => ({ size: 10 }), readFileSync: fail }).load().status,
      'unreadable',
      `read ${code}`,
    );
  }
  // A failed write rejects (the app says so), never throws synchronously.
  const broken = createFileStore(file, {
    writeFile: async () => {
      throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
    },
  });
  await assert.rejects(broken.save({ a: 1 }), /ENOSPC/);
  await store.save({ a: 2 });
  assert.deepEqual(store.load().data, { a: 2 });
});

test(
  'the file store: a file without read permission is unreadable (skipped as root)',
  { skip: process.getuid?.() === 0 },
  async (t) => {
    const { chmod } = await import('node:fs/promises');
    const dir = await mkdtemp(join(tmpdir(), 'pdx-store-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = join(dir, 'state.json');
    await writeFile(file, '{}');
    await chmod(file, 0o000);
    assert.equal(createFileStore(file).load().status, 'unreadable');
  },
);
