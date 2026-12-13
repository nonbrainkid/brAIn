import assert from 'node:assert/strict';
import test from 'node:test';
import { simpleSeriesRule, splitSeriesRule } from '../src/google-series-rule.js';

const cutoff = '2026-11-25T10:00:00+05:00';

test('partitions COUNT without changing the parent and successor weekday cadence', () => {
  const recurrence = Object.freeze(['RRULE:FREQ=WEEKLY;BYDAY=MO,WE;INTERVAL=2;WKST=SU;COUNT=7']);
  assert.deepEqual(splitSeriesRule(recurrence, 3, cutoff), {
    original: ['RRULE:FREQ=WEEKLY;BYDAY=MO,WE;INTERVAL=2;WKST=SU;COUNT=3'],
    future: ['RRULE:FREQ=WEEKLY;BYDAY=MO,WE;INTERVAL=2;WKST=SU;COUNT=4'],
  });
  assert.equal(recurrence[0], 'RRULE:FREQ=WEEKLY;BYDAY=MO,WE;INTERVAL=2;WKST=SU;COUNT=7');
  assert.deepEqual(splitSeriesRule(['RRULE:FREQ=DAILY;COUNT=3'], 2, cutoff), {
    original: ['RRULE:FREQ=DAILY;COUNT=2'],
    future: ['RRULE:FREQ=DAILY;COUNT=1'],
  });
});

test('trims an open-ended series with an inclusive UTC bound strictly before the split occurrence', () => {
  const recurrence = ['RRULE:FREQ=WEEKLY;BYDAY=WE;INTERVAL=3'];
  assert.deepEqual(splitSeriesRule(recurrence, 1, '2026-11-25T00:00:00+05:00'), {
    original: ['RRULE:FREQ=WEEKLY;BYDAY=WE;INTERVAL=3;UNTIL=20261124T185959Z'],
    future: recurrence,
  });
  assert.deepEqual(splitSeriesRule(['RRULE:FREQ=DAILY'], 1, '2026-11-25T00:00:00.500Z'), {
    original: ['RRULE:FREQ=DAILY;UNTIL=20261125T000000Z'],
    future: ['RRULE:FREQ=DAILY'],
  });
});

test('rejects cutoff indexes that would leave either finite master empty', () => {
  const recurrence = ['RRULE:FREQ=DAILY;COUNT=3'];
  for (const index of [0, -1, 1.5, 3, 4, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(splitSeriesRule(recurrence, index, cutoff), null);
  }
  assert.equal(splitSeriesRule(['RRULE:FREQ=WEEKLY'], 0, cutoff), null);
});

test('requires a timed cutoff and refuses rule shapes the provider cannot partition safely', () => {
  for (const invalidCutoff of ['2026-11-25', '2026-02-30T10:00:00Z', '2026-11-25T10:00:00', 'invalid']) {
    assert.equal(splitSeriesRule(['RRULE:FREQ=DAILY'], 1, invalidCutoff), null);
  }
  for (const recurrence of [
    ['RRULE:FREQ=WEEKLY;UNTIL=20261201T120000Z'],
    ['RRULE:FREQ=WEEKLY;COUNT=3;COUNT=4'],
    ['RRULE:FREQ=WEEKLY;BYDAY=MO,MO'],
    ['RRULE:FREQ=DAILY;BYDAY=MO'],
    ['RRULE:FREQ=WEEKLY;INTERVAL=0'],
    ['RRULE:FREQ=MONTHLY;COUNT=3'],
    ['RRULE:FREQ=DAILY', 'EXDATE:20261128T120000Z'],
    ['RRULE:FREQ=DAILY', 'RDATE:20261130T130000Z'],
  ]) {
    assert.equal(simpleSeriesRule(recurrence), false);
    assert.equal(splitSeriesRule(recurrence, 1, cutoff), null);
  }
  assert.equal(simpleSeriesRule(['RRULE:FREQ=WEEKLY;BYDAY=MO,WE'], 'WE'), true);
  assert.equal(simpleSeriesRule(['RRULE:FREQ=WEEKLY;BYDAY=MO,WE'], 'FR'), false);
});
