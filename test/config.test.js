// The configuration read strictly: a refused field is named, never echoed;
// the AppID is never echoed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeConfig, readNumber, readRoutes } from '../src/config.js';
import { configErrors } from '../src/i18n.js';

const KEY = ['ABCDEF', '0123456789', 'XYZ'].join('');

test('defaults; the stops in slot order, ids canonical', () => {
  const c = normalizeConfig({ stop3_id: ' 08989 ', stop1_id: 7787, app_id: ` ${KEY} ` });
  assert.equal(c.language, 'en');
  assert.equal(c.refreshSeconds, 60);
  assert.equal(c.dailyBudget, 10000);
  assert.equal(c.appId, KEY);
  assert.deepEqual(
    c.watches.map((w) => `${w.kind}${w.slot}:${w.id}`),
    ['stop1:7787', 'stop3:8989'],
  );
  assert.deepEqual(c.errors, []);
});

test('numbers are plain decimals in range; blank is the default, never 0', () => {
  assert.equal(readNumber(''), null);
  assert.equal(readNumber('  '), null);
  assert.ok(Number.isNaN(readNumber('1e3')));
  assert.ok(Number.isNaN(readNumber('0x10')));
  assert.equal(normalizeConfig({ refresh_seconds: '' }).refreshSeconds, 60);
  for (const bad of ['29', '601', '45.5', 'abc', '1e2']) {
    const c = normalizeConfig({ refresh_seconds: bad });
    assert.equal(c.refreshSeconds, 60, bad);
    assert.deepEqual(c.errors, [{ field: 'refresh_seconds', code: 'refresh' }], bad);
  }
  for (const bad of ['4999', '1000001', '6000.5']) {
    const c = normalizeConfig({ daily_budget: bad });
    assert.equal(c.dailyBudget, 10000, bad);
    assert.deepEqual(c.errors, [{ field: 'daily_budget', code: 'budget' }]);
  }
  assert.equal(normalizeConfig({ daily_budget: '1000000' }).dailyBudget, 1000000);
  assert.equal(normalizeConfig({ daily_budget: '5000' }).dailyBudget, 5000);
});

test('stop ids: digits only, not 0; the same stop twice is refused', () => {
  for (const bad of ['45a', '12345678', '-1', '4.5', '0', '../1', '89\u000089']) {
    const c = normalizeConfig({ stop1_id: bad });
    assert.equal(c.watches.length, 0, bad);
    assert.equal(c.errors[0].code, 'stop_invalid');
  }
  const c = normalizeConfig({ stop1_id: '8989', stop2_id: '08989' });
  assert.equal(c.watches.length, 1);
  assert.deepEqual(c.errors, [{ field: 'stop2_id', code: 'stop_twice' }]);
});

test('routes: numbers, canonical, unique, bounded', () => {
  assert.deepEqual(readRoutes('20, 090;15,20'), { routes: ['20', '90', '15'] });
  assert.deepEqual(readRoutes('Red'), { error: 'routes_invalid' });
  assert.deepEqual(readRoutes('20-A'), { error: 'routes_invalid' });
  assert.deepEqual(readRoutes('1,2,3,4,5,6,7,8,9'), { error: 'routes_too_many' });
  assert.deepEqual(readRoutes(''), { routes: [] });
});

test('a refused AppID or name is named, never echoed; a refused AppID is no AppID', () => {
  const secret = 'abc def-ghi!12345';
  const c = normalizeConfig({ app_id: secret, stop1_id: '8989', stop1_name: 'Home\u0007' });
  assert.equal(c.appId, null);
  const text = JSON.stringify([c, configErrors(c.errors)]);
  assert.ok(!text.includes(secret));
  assert.deepEqual(
    c.errors.map((e) => `${e.field}:${e.code}`),
    ['app_id:key_invalid', 'stop1_name:name_invalid'],
  );
  assert.equal(normalizeConfig({ app_id: 'short' }).appId, null);
});
