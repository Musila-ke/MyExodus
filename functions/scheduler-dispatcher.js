'use strict';
// ADR #393 (owner-approved cost cut 2027-01-01): one every-minute dispatcher replaces the
// 15 per-sweep Cloud Scheduler jobs. Cloud Scheduler bills 3 jobs per billing account free
// and $0.10/job/month after that — 15 jobs cost $1.20/month, 1 job costs nothing.
// Every pass keeps its original cadence, gated on the tick's UTC minute bucket:
//   minute         — every tick            (was 'every 1 minutes')
//   evenMinute     — minute % 2 === 0      (was '*/2 * * * *')
//   fiveMinute     — minute % 5 === 0      (was 'every 5 minutes')
//   fifteenMinute  — minute % 15 === 0     (was '*/15 * * * *')
//   daily          — UTC minute-of-day window (was 'mm hh * * *')
// These passes are recovery backstops only: user-facing immediacy comes from the Firestore
// document triggers and the callables, so a tick that lands in the neighbouring minute
// bucket only defers the pass to the next slot, and every pass is idempotent. The tick's
// minute is rounded to the nearest minute so a few seconds of scheduler jitter either side
// of a boundary still lands in the intended bucket. A daily pass runs on the first tick
// inside its 10-minute window; the once-per-day mark is in-memory (per instance) — a cold
// instance inside the window re-runs it at most once more, which the passes absorb
// (they only delete rows that are already expired or orphaned).

const { onSchedule } = require('firebase-functions/v2/scheduler');
const { logger } = require('firebase-functions');

const REGION = 'us-central1';
const DAILY_WINDOW_MINUTES = 10;
const MINUTE_MS = 60000;
const DAY_MINUTES = 1440;

function dueSweeps({ perTick = [], daily = [], nowMs, lastDailyDay }) {
  const minute = Math.round(nowMs / MINUTE_MS);
  const minuteOfHour = ((minute % 60) + 60) % 60;
  const minuteOfDay = ((minute % DAY_MINUTES) + DAY_MINUTES) % DAY_MINUTES;
  const dayNumber = Math.floor(minute / DAY_MINUTES);
  const due = [];
  for (const sweep of perTick) {
    const gate =
      sweep.cadence === 'minute' ? true :
      sweep.cadence === 'evenMinute' ? minuteOfHour % 2 === 0 :
      sweep.cadence === 'fiveMinute' ? minuteOfHour % 5 === 0 :
      sweep.cadence === 'fifteenMinute' ? minuteOfHour % 15 === 0 :
      false;
    if (gate) due.push(sweep);
  }
  for (const sweep of daily) {
    const inWindow =
      minuteOfDay >= sweep.minuteOfDay && minuteOfDay < sweep.minuteOfDay + DAILY_WINDOW_MINUTES;
    if (inWindow && lastDailyDay.get(sweep.name) !== dayNumber) {
      lastDailyDay.set(sweep.name, dayNumber);
      due.push(sweep);
    }
  }
  return due;
}

/**
 * @param {{perTick?: Array<{name: string, cadence: string, run: Function}>,
 *          daily?: Array<{name: string, minuteOfDay: number, run: Function}>,
 *          now?: () => number, log?: object}} options
 *   `minuteOfDay` is UTC hour*60+minute of the original cron time (e.g. '23 3 * * *' → 203).
 */
function createSchedulerDispatcher({ perTick = [], daily = [], now = () => Date.now(), log = logger } = {}) {
  const lastDailyDay = new Map();
  return onSchedule(
    {
      region: REGION,
      schedule: 'every 1 minutes',
      timeZone: 'UTC',
      maxInstances: 1, // singleton, like every pass it replaces
      timeoutSeconds: 540,
    },
    async () => {
      const due = dueSweeps({ perTick, daily, nowMs: now(), lastDailyDay });
      const outcomes = await Promise.allSettled(
        due.map((sweep) => Promise.resolve().then(() => sweep.run())),
      );
      const failed = [];
      outcomes.forEach((outcome, i) => {
        if (outcome.status === 'rejected') {
          const error = outcome.reason;
          const code = String((error && (error.code || error.name)) || 'UNKNOWN');
          failed.push(`${due[i].name}:${code}`);
          log.error('scheduled sweep failed', { sweep: due[i].name, code });
        }
      });
      if (failed.length > 0) throw new Error(`scheduled sweeps failed: ${failed.join(',')}`);
      return { ran: due.map((sweep) => sweep.name) };
    },
  );
}

module.exports = { createSchedulerDispatcher, dueSweeps, DAILY_WINDOW_MINUTES };
