// -----------------------------------------------------------------------------
// The app on the REAL moving clock (performance.now, Date.now, setTimeout)
// sped up 20 times, against a real local HTTP server playing the web services: the
// rounds really start at the interval (measured on the method that decides),
// two requests are 1 s apart, the timers stay bounded. Cleanup in `t.after`:
// a failing test never leaves a process running.
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createFakeGladys } from '@gladysassistant/integration-sdk/testing';
import { TransitApp } from '../src/app.js';
import { REQUEST_GAP } from '../src/constants.js';
import { createMemoryStore } from '../src/store.js';
import { measurePeriod, realClock, spyOn } from './kit/clock.mjs';
import { HOME, SELECTOR, alertsDoc, arrival, arrivalsDoc, location } from './helpers/setup.js';

const SPEED = 20;
const REFRESH = 30;

test('real clock x20: one round per interval, requests 1 s apart, bounded timers', async (t) => {
  const clock = realClock({ speed: SPEED });
  const requests = [];
  const sent = [];
  const server = createServer((req, res) => {
    requests.push({ url: req.url, headers: req.headers });
    const now = Date.now();
    let body;
    const stop = new URL(req.url, 'http://x').searchParams.get('locIDs');
    if (req.url.startsWith('/arrivals')) {
      body = arrivalsDoc(now, [arrival(now, 5, { locid: Number(stop) })], [location(stop, 'Stop')]);
    } else body = alertsDoc(now, []);
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      date: new Date(now).toUTCString(),
    });
    res.end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const config = { ...HOME, refresh_seconds: REFRESH };
  const gladys = createFakeGladys({ selector: SELECTOR, config });
  await gladys.connect();
  const quiet = () => {};
  const app = new TransitApp({
    gladys,
    logger: { info: quiet, warn: quiet, error: quiet, debug: quiet },
    now: clock.now,
    monotonic: clock.monotonic,
    timers: clock.timers,
    store: createMemoryStore(),
    urls: { arrivals: `${base}/arrivals`, alerts: `${base}/alerts` },
    fetchImpl: (url, init) => {
      sent.push(clock.monotonic());
      return fetch(url, {
        ...init,
        signal: AbortSignal.any([init.signal, AbortSignal.timeout(5000)]),
      });
    },
  });
  const spy = spyOn(app, 'round', clock);
  t.after(async () => {
    await app.stop();
    clock.close();
    spy.restore();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  await app.start(config);
  const gaps = await measurePeriod(spy, { count: 3, period: REFRESH * 1000 });
  assert.equal(gaps.length, 2);
  // Round 1: two stops, two alerts; round 2: two stops (round 3 just started).
  assert.ok(requests.length >= 6, `${requests.length} requests`);
  for (let i = 1; i < sent.length; i += 1) {
    const gap = sent[i] - sent[i - 1];
    // A timer of 50 real ms can fire several ms early (0.8 s simulated seen):
    // half the gap still kills "no spacing" (a few ms) without being flaky.
    assert.ok(gap >= 0.5 * REQUEST_GAP, `gap ${Math.round(gap)} ms`);
  }
  assert.match(requests[0].headers['user-agent'], /^gladys-portland-transit\//);
  assert.ok(requests.some((r) => r.url.startsWith('/arrivals?locIDs=8989&appID=')));
  assert.ok(clock.timersSet < 80, `${clock.timersSet} timers`);
  assert.equal(gladys.fake.connectionStatus.connected, true);
});
