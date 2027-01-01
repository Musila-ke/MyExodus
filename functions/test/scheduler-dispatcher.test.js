'use strict';
// ADR #393: one every-minute dispatcher replaces the 15 per-sweep Cloud Scheduler jobs.
// The cadence gating (which sweeps are due on a given tick) is the whole decision surface —
// pure Node, no emulator.

const { test } = require('node:test');
const assert = require('node:assert');

const { dueSweeps } = require('../scheduler-dispatcher');

const MINUTE = 60000;
const at = (minuteOfDay, day = 0) => (day * 1440 + minuteOfDay) * MINUTE;

const minute = { name: 'm', cadence: 'minute' };
const even = { name: 'e', cadence: 'evenMinute' };
const five = { name: 'f', cadence: 'fiveMinute' };
const fifteen = { name: 'q', cadence: 'fifteenMinute' };
const names = (due) => due.map((s) => s.name);

test('minute cadence runs on every tick', () => {
  for (const m of [0, 1, 2, 3, 59]) {
    assert.deepStrictEqual(names(dueSweeps({ perTick: [minute], nowMs: at(m), lastDailyDay: new Map() })), ['m']);
  }
});

test('evenMinute runs on even minute-of-hour only', () => {
  const due = (m) => names(dueSweeps({ perTick: [even], nowMs: at(m), lastDailyDay: new Map() }));
  assert.deepStrictEqual(due(0), ['e']);
  assert.deepStrictEqual(due(2), ['e']);
  assert.deepStrictEqual(due(58), ['e']);
  assert.deepStrictEqual(due(1), []);
  assert.deepStrictEqual(due(3), []);
  assert.deepStrictEqual(due(59), []);
});

test('fiveMinute and fifteenMinute gates', () => {
  const fiveDue = (m) => names(dueSweeps({ perTick: [five], nowMs: at(m), lastDailyDay: new Map() }));
  assert.deepStrictEqual(fiveDue(0), ['f']);
  assert.deepStrictEqual(fiveDue(5), ['f']);
  assert.deepStrictEqual(fiveDue(55), ['f']);
  assert.deepStrictEqual(fiveDue(4), []);
  assert.deepStrictEqual(fiveDue(59), []);

  const fifteenDue = (m) => names(dueSweeps({ perTick: [fifteen], nowMs: at(m), lastDailyDay: new Map() }));
  assert.deepStrictEqual(fifteenDue(0), ['q']);
  assert.deepStrictEqual(fifteenDue(15), ['q']);
  assert.deepStrictEqual(fifteenDue(45), ['q']);
  assert.deepStrictEqual(fifteenDue(5), []);
  assert.deepStrictEqual(fifteenDue(30 + 1), []);
});

test('rounding tolerates ~30 s scheduler jitter on both sides of a bucket', () => {
  // 1.67 min → rounds to minute 2 (even): due. 1.33 min → rounds to 1 (odd): not due.
  assert.deepStrictEqual(
    names(dueSweeps({ perTick: [even], nowMs: 2 * MINUTE - 20000, lastDailyDay: new Map() })),
    ['e'],
  );
  assert.deepStrictEqual(
    names(dueSweeps({ perTick: [even], nowMs: 2 * MINUTE - 40000, lastDailyDay: new Map() })),
    [],
  );
});

test('daily sweep runs once inside its 10-minute UTC window, then not again that day', () => {
  const daily = [{ name: 'd', minuteOfDay: 143, run: () => {} }];
  const seen = new Map();
  const due = (m, day = 0) => names(dueSweeps({ daily, nowMs: at(m, day), lastDailyDay: seen }));

  assert.deepStrictEqual(due(142), []); // before the window
  assert.deepStrictEqual(due(143), ['d']); // first tick in the window
  assert.deepStrictEqual(due(144), []); // already ran today
  assert.deepStrictEqual(due(152), []); // still inside window, but marked
  assert.deepStrictEqual(due(153), []); // after the window
  assert.deepStrictEqual(due(143, 1), ['d']); // next UTC day fires again
});

test('a cold instance (empty mark) inside the window re-runs the daily pass once — harmless', () => {
  const daily = [{ name: 'd', minuteOfDay: 203, run: () => {} }];
  assert.deepStrictEqual(names(dueSweeps({ daily, nowMs: at(203), lastDailyDay: new Map() })), ['d']);
  assert.deepStrictEqual(names(dueSweeps({ daily, nowMs: at(203), lastDailyDay: new Map() })), ['d']);
});

test('per-tick and daily sweeps come back together, unrelated cadences stay out', () => {
  const daily = [{ name: 'd', minuteOfDay: 0, run: () => {} }];
  const due = names(dueSweeps({
    perTick: [minute, even, five, fifteen],
    daily,
    nowMs: at(0),
    lastDailyDay: new Map(),
  }));
  assert.deepStrictEqual(due, ['m', 'e', 'f', 'q', 'd']);
});
