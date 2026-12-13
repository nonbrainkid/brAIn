import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scheduleStudy, splitStudyMinutes, studyCapacity, StudyScheduleError, studySettingsSchema, unplacedReasons,
  type StudyScheduleInput, type StudyUnit } from '../src/study-scheduler.js';

// All courses, topics and times below are fictitious.

const minute = 60_000;

/** Mulberry32: a small seeded PRNG, so every generated case can be reproduced from its seed. */
function prng(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)),
    pick: <T>(values: readonly T[]): T => values[Math.floor(next() * values.length)]!,
    chance: (probability: number) => next() < probability,
  };
}

const weekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/** Local wall clock of an instant, computed independently of the scheduler's own helpers. */
function wall(iso: string, zone: string) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: zone, hourCycle: 'h23', year: 'numeric',
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short' })
    .formatToParts(new Date(iso)).map((part) => [part.type, part.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, clock: `${parts.hour}:${parts.minute}`,
    minutes: Number(parts.hour) * 60 + Number(parts.minute), weekday: weekdays.indexOf(parts.weekday!) + 1 };
}

const clock = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5));
const courseTitles = ['Statistics', 'Algorithms', 'Physics II', 'History of Science', 'Linear Algebra'];
const topics = ['Maximum likelihood', 'Graph search', 'Electrostatics', 'Scientific revolution', 'Eigenvalues', 'Past papers'];
const zones = ['Asia/Almaty', 'Asia/Almaty', 'Europe/Berlin', 'America/New_York', 'Asia/Kathmandu', 'Australia/Lord_Howe', 'UTC'];
// Anchors around DST changes of the zones above (EU and US spring and autumn, Lord Howe's 30-minute shift).
const anchors = ['2026-12-13T04:17:00Z', '2027-03-25T10:00:00Z', '2027-10-28T06:00:00Z', '2027-03-10T12:00:00Z',
  '2027-03-31T20:00:00Z', '2027-09-29T21:00:00Z', '2027-11-04T15:00:00Z'];

function generatedCase(seed: number): StudyScheduleInput {
  const random = prng(seed);
  const now = Date.parse(random.pick(anchors)) + random.int(0, 2880) * minute + random.int(0, 59) * 1000;
  const prefs: Record<string, unknown> = { timezone: random.pick(zones) };
  if (random.chance(0.8)) prefs.dayStart = random.pick(['06:00', '07:30', '08:00', '09:00', '10:15']);
  if (random.chance(0.8)) prefs.dayEnd = random.pick(['17:00', '20:00', '21:45', '22:00', '23:30']);
  if (random.chance(0.8)) prefs.maxMinutesPerDay = random.pick([60, 120, 180, 240, 300, 480]);
  if (random.chance(0.5)) prefs.daysOff = Array.from({ length: random.int(1, 2) }, () => random.int(1, 7));
  if (random.chance(0.8)) prefs.blockMinutes = random.pick([30, 45, 60, 90, 120]);
  if (random.chance(0.8)) prefs.breakMinutes = random.pick([0, 10, 15, 30]);
  if (random.chance(0.8)) prefs.maxBlocksPerCoursePerDay = random.int(1, 3);
  const courses = Array.from({ length: random.int(1, 4) }, (_, index) => ({
    id: `course-${index}`, title: courseTitles[index]!,
    deadline: now + random.int(-1, 20) * 86_400_000 + random.int(0, 95) * 15 * minute,
  }));
  const units = Array.from({ length: random.int(1, 22) }, (_, index) => {
    const course = random.pick(courses);
    const deadline = random.chance(0.8) ? course.deadline : now + random.int(0, 14 * 24 * 60) * minute;
    const unit: StudyUnit = { id: `unit-${index}`, courseId: course.id, courseTitle: course.title, topic: random.pick(topics),
      kind: random.pick(['learn', 'practice', 'review'] as const), minutes: random.int(15, 240),
      deadline: new Date(deadline).toISOString(), priority: random.int(1, 5) };
    if (random.chance(0.2)) unit.earliest = new Date(now + random.int(0, 6) * 86_400_000).toISOString().slice(0, 10);
    return unit;
  });
  const busy = Array.from({ length: random.int(0, 35) }, () => {
    const start = now + random.int(-120, 20 * 24 * 60) * minute;
    const length = random.chance(0.1) ? random.int(600, 900) : random.int(10, 300);
    return { start: new Date(start).toISOString(), end: new Date(start + length * minute).toISOString() };
  });
  return { units, busy, prefs: prefs as StudyScheduleInput['prefs'], now: new Date(now).toISOString() };
}

test('generated plans keep every hard rule and account for every requested minute', () => {
  let blocksSeen = 0;
  let shortSeen = 0;
  for (let seed = 1; seed <= 400; seed++) {
    const input = generatedCase(seed);
    const copy = structuredClone(input);
    const result = scheduleStudy(input);
    const label = `seed ${seed}`;
    assert.deepEqual(input, copy, `${label}: the input is not mutated`);
    assert.deepEqual(scheduleStudy(structuredClone(input)), result, `${label}: same input, same output`);

    const { prefs } = result;
    const zone = prefs.timezone;
    const gap = prefs.breakMinutes * minute;
    const firstStart = Math.ceil((Date.parse(input.now) + 30 * minute) / (15 * minute)) * 15 * minute;
    assert.equal(Date.parse(result.firstStart), firstStart, label);
    const units = new Map(input.units.map((unit) => [unit.id, unit]));
    const placed = new Map<string, number>();
    const perDay = new Map<string, number>();
    const perCourseDay = new Map<string, number>();
    let previousEnd = -Infinity;

    for (const block of result.blocks) {
      const unit = units.get(block.unitId)!;
      const start = Date.parse(block.start);
      const end = Date.parse(block.end);
      const from = wall(block.start, zone);
      const to = wall(block.end, zone);
      const where = `${label}: ${block.unitId} ${block.start}`;
      // The ISO strings carry the correct local offset.
      assert.equal(block.start.slice(0, 16), `${from.date}T${from.clock}`, where);
      assert.equal(block.end.slice(0, 16), `${to.date}T${to.clock}`, where);
      assert.equal(end - start, block.minutes * minute, where);
      assert.equal(start % (15 * minute), 0, `${where}: starts on the 15-minute grid`);
      assert.ok(start >= firstStart, `${where}: not before now + 30 minutes`);
      assert.ok(end <= Date.parse(unit.deadline), `${where}: ends before its deadline`);
      if (unit.earliest) assert.ok(from.date >= unit.earliest, `${where}: not before its earliest date`);
      assert.equal(from.date, to.date, `${where}: inside one local day`);
      assert.ok(from.minutes >= clock(prefs.dayStart) && to.minutes <= clock(prefs.dayEnd), `${where}: inside waking hours`);
      assert.ok(!prefs.daysOff.includes(from.weekday), `${where}: not on a day off`);
      assert.ok(block.minutes >= Math.min(30, unit.minutes), `${where}: no chunk under 30 minutes`);
      assert.ok(block.minutes <= prefs.blockMinutes || (prefs.blockMinutes < 60 && block.minutes < 60), `${where}: block length`);
      assert.equal(block.courseId, unit.courseId);
      assert.equal(block.topic, unit.topic);
      assert.ok(start >= previousEnd + gap, `${where}: sorted, no overlap and a break after the previous block`);
      previousEnd = end;
      for (const busy of input.busy) {
        const busyStart = Date.parse(busy.start);
        const busyEnd = Date.parse(busy.end);
        if (busyEnd <= busyStart) continue;
        assert.ok(end + gap <= busyStart || start >= busyEnd + gap, `${where}: keeps the break from busy ${busy.start}`);
      }
      placed.set(unit.id, (placed.get(unit.id) ?? 0) + block.minutes);
      perDay.set(from.date, (perDay.get(from.date) ?? 0) + block.minutes);
      perCourseDay.set(`${from.date} ${unit.courseId}`, (perCourseDay.get(`${from.date} ${unit.courseId}`) ?? 0) + 1);
    }
    for (const [date, minutes] of perDay) assert.ok(minutes <= prefs.maxMinutesPerDay, `${label}: daily cap on ${date}`);
    for (const [key, count] of perCourseDay) assert.ok(count <= prefs.maxBlocksPerCoursePerDay, `${label}: course cap ${key}`);

    const short = new Map<string, number>();
    for (const item of result.unplaced) {
      assert.ok(!short.has(item.unitId), `${label}: one unplaced entry per unit`);
      assert.ok(item.minutesShort > 0);
      assert.ok(unplacedReasons.includes(item.reason));
      if (item.reason === 'deadline-passed') assert.ok(Date.parse(units.get(item.unitId)!.deadline) <= firstStart);
      short.set(item.unitId, item.minutesShort);
    }
    for (const unit of input.units) {
      assert.equal((placed.get(unit.id) ?? 0) + (short.get(unit.id) ?? 0), unit.minutes, `${label}: ${unit.id} minutes accounted`);
    }
    for (const [courseId, totals] of Object.entries(result.minutesByCourse)) {
      const own = input.units.filter((unit) => unit.courseId === courseId);
      assert.equal(totals.requested, own.reduce((sum, unit) => sum + unit.minutes, 0));
      assert.equal(totals.planned, own.reduce((sum, unit) => sum + (placed.get(unit.id) ?? 0), 0));
    }
    blocksSeen += result.blocks.length;
    shortSeen += result.unplaced.length;
  }
  // The generator must exercise both outcomes, or the properties above prove little.
  assert.ok(blocksSeen > 2000, `blocks placed: ${blocksSeen}`);
  assert.ok(shortSeen > 100, `units reported short: ${shortSeen}`);
});

const almaty = { timezone: 'Asia/Almaty' } as const;
const unit = (id: string, overrides: Partial<StudyUnit> = {}): StudyUnit => ({ id, courseId: 'stats', courseTitle: 'Statistics',
  topic: 'Maximum likelihood', kind: 'learn', minutes: 90, deadline: '2026-12-20T09:00:00+05:00', priority: 3, ...overrides });

test('the first block starts 30 minutes after now, rounded up to the quarter hour, in Almaty time', () => {
  const result = scheduleStudy({ units: [unit('u1')], busy: [], prefs: almaty, now: '2026-12-13T10:07:00+05:00' });
  assert.equal(result.firstStart, '2026-12-13T10:45:00+05:00');
  assert.deepEqual(result.blocks.map(({ start, end, minutes }) => ({ start, end, minutes })),
    [{ start: '2026-12-13T10:45:00+05:00', end: '2026-12-13T12:15:00+05:00', minutes: 90 }]);
  assert.deepEqual(result.unplaced, []);
  assert.deepEqual(result.minutesByCourse, { stats: { courseTitle: 'Statistics', requested: 90, planned: 90 } });
  assert.equal(result.prefs.dayStart, '09:00');
  assert.equal(result.prefs.maxMinutesPerDay, 240);
});

test('a block keeps the break after a busy interval and never starts inside one', () => {
  const result = scheduleStudy({ units: [unit('u1')], busy: [{ start: '2026-12-14T08:00:00+05:00', end: '2026-12-14T10:50:00+05:00' }],
    prefs: almaty, now: '2026-12-13T23:00:00+05:00' });
  // 10:50 + 15 minutes of break = 11:05, rounded up to the grid.
  assert.equal(result.blocks[0]!.start, '2026-12-14T11:15:00+05:00');
});

test('one course is spread across days before it doubles up on a day', () => {
  const units = [unit('a'), unit('b'), unit('c')].map((item) => ({ ...item, minutes: 60 }));
  const spread = scheduleStudy({ units, busy: [], prefs: almaty, now: '2026-12-13T07:00:00+05:00' });
  assert.deepEqual(spread.blocks.map((block) => block.start.slice(0, 10)), ['2026-12-13', '2026-12-14', '2026-12-15']);

  // With only two days before the deadline, the third unit shares a day, up to the course cap.
  const tight = scheduleStudy({ units: units.map((item) => ({ ...item, deadline: '2026-12-14T22:00:00+05:00' })), busy: [],
    prefs: { ...almaty, maxBlocksPerCoursePerDay: 2 }, now: '2026-12-13T07:00:00+05:00' });
  assert.deepEqual(tight.blocks.map((block) => block.start), ['2026-12-13T09:00:00+05:00', '2026-12-13T10:15:00+05:00',
    '2026-12-14T09:00:00+05:00']);
  const capped = scheduleStudy({ units: units.map((item) => ({ ...item, deadline: '2026-12-14T22:00:00+05:00' })), busy: [],
    prefs: { ...almaty, maxBlocksPerCoursePerDay: 1 }, now: '2026-12-13T07:00:00+05:00' });
  assert.equal(capped.blocks.length, 2);
  assert.deepEqual(capped.unplaced.map(({ unitId, minutesShort, reason }) => ({ unitId, minutesShort, reason })),
    [{ unitId: 'c', minutesShort: 60, reason: 'no-time-before-deadline' }]);
});

test('review goes into the last two days before the exam, learning before it', () => {
  const units = [unit('learn-1'), unit('learn-2'), unit('practice', { kind: 'practice' }), unit('review', { kind: 'review', minutes: 120 })];
  const result = scheduleStudy({ units, busy: [], prefs: almaty, now: '2026-12-13T08:00:00+05:00' });
  const review = result.blocks.find((block) => block.unitId === 'review')!;
  assert.ok(Date.parse(review.start) >= Date.parse('2026-12-18T09:00:00+05:00'), review.start);
  for (const block of result.blocks.filter((item) => item.kind !== 'review')) assert.ok(block.start < review.start, block.start);
  assert.deepEqual(result.unplaced, []);

  // With the review window fully booked, review lands as late as possible before it instead of being dropped.
  const booked = scheduleStudy({ units, busy: [{ start: '2026-12-18T00:00:00+05:00', end: '2026-12-20T09:00:00+05:00' }],
    prefs: almaty, now: '2026-12-13T08:00:00+05:00' });
  assert.deepEqual(booked.blocks.filter((block) => block.unitId === 'review').map((block) => block.start.slice(0, 10)),
    ['2026-12-17', '2026-12-17']);
  assert.deepEqual(booked.unplaced, []);
});

test('earlier deadlines are placed first, then higher priority', () => {
  const units = [
    unit('late', { courseId: 'algo', courseTitle: 'Algorithms', deadline: '2026-12-16T09:00:00+05:00', minutes: 60 }),
    unit('low', { deadline: '2026-12-15T09:00:00+05:00', minutes: 60, priority: 1 }),
    unit('high', { courseId: 'phys', courseTitle: 'Physics', deadline: '2026-12-15T09:00:00+05:00', minutes: 60, priority: 5 }),
  ];
  const result = scheduleStudy({ units, busy: [], prefs: { ...almaty, maxMinutesPerDay: 60 }, now: '2026-12-13T08:00:00+05:00' });
  assert.deepEqual(result.blocks.map((block) => [block.unitId, block.start.slice(0, 10)]),
    [['high', '2026-12-13'], ['low', '2026-12-14'], ['late', '2026-12-15']]);
});

test('an over-full plan reports the missing minutes instead of dropping them', () => {
  const units = Array.from({ length: 5 }, (_, index) => unit(`u${index}`, { minutes: 240, deadline: '2026-12-13T22:00:00+05:00' }));
  const result = scheduleStudy({ units, busy: [], prefs: { ...almaty, maxBlocksPerCoursePerDay: 3 }, now: '2026-12-13T08:00:00+05:00' });
  const planned = result.blocks.reduce((sum, block) => sum + block.minutes, 0);
  const short = result.unplaced.reduce((sum, item) => sum + item.minutesShort, 0);
  assert.equal(planned, 240);
  assert.equal(planned + short, 1200);
  assert.ok(result.unplaced.every((item) => item.reason === 'no-time-before-deadline'));
  assert.deepEqual(result.minutesByCourse.stats, { courseTitle: 'Statistics', requested: 1200, planned: 240 });

  const passed = scheduleStudy({ units: [unit('old', { deadline: '2026-12-13T08:20:00+05:00' })], busy: [], prefs: almaty,
    now: '2026-12-13T08:00:00+05:00' });
  assert.deepEqual(passed.blocks, []);
  assert.deepEqual(passed.unplaced.map(({ minutesShort, reason }) => ({ minutesShort, reason })), [{ minutesShort: 90, reason: 'deadline-passed' }]);

  const horizon = scheduleStudy({ units: [unit('far', { minutes: 240 })], busy: [], prefs: { ...almaty, maxMinutesPerDay: 60 },
    now: '2026-12-13T08:00:00+05:00', horizonEnd: '2026-12-14T00:00:00+05:00' });
  assert.deepEqual(horizon.unplaced.map(({ minutesShort, reason }) => ({ minutesShort, reason })),
    // 80-minute chunks exceed the 60-minute day; one 40-minute half fits before the horizon.
    [{ minutesShort: 200, reason: 'no-time-in-horizon' }]);
});

test('days off, earliest dates and waking hours are respected', () => {
  // 13 December 2026 is a Sunday (ISO weekday 7).
  const result = scheduleStudy({ units: [unit('u1'), unit('u2', { earliest: '2026-12-16' })], busy: [],
    prefs: { ...almaty, daysOff: [7, 1], dayStart: '18:00', dayEnd: '21:00' }, now: '2026-12-13T08:00:00+05:00' });
  assert.deepEqual(result.blocks.map((block) => block.start), ['2026-12-15T18:00:00+05:00', '2026-12-16T18:00:00+05:00']);
  assert.deepEqual(result.prefs.daysOff, [1, 7]);
});

test('a chunk that fits nowhere is halved, never below 30 minutes', () => {
  const busy = ['09:00-10:00', '11:15-12:30', '13:45-15:00', '16:15-22:00'].map((range) => ({
    start: `2026-12-14T${range.slice(0, 5)}:00+05:00`, end: `2026-12-14T${range.slice(6)}:00+05:00` }));
  const result = scheduleStudy({ units: [unit('u1', { deadline: '2026-12-14T22:00:00+05:00' })], busy,
    prefs: { ...almaty, maxBlocksPerCoursePerDay: 3 }, now: '2026-12-13T23:00:00+05:00' });
  // Each gap is 75 minutes; minus two 15-minute breaks leaves 45, so 90 minutes become two 45-minute blocks.
  assert.deepEqual(result.blocks.map(({ start, minutes }) => [start.slice(11, 16), minutes]), [['10:15', 45], ['12:45', 45]]);
});

test('local times follow DST: Berlin study blocks stay at 09:00 across the March change', () => {
  const units = ['a', 'b', 'c'].map((id) => unit(id, { minutes: 60, deadline: '2027-03-31T09:00:00+02:00' }));
  // Saturday 21:30 leaves no room before 22:00, so the first block is on Sunday, the day clocks move forward.
  const result = scheduleStudy({ units, busy: [], prefs: { timezone: 'Europe/Berlin', maxBlocksPerCoursePerDay: 1 },
    now: '2027-03-27T21:30:00+01:00' });
  assert.deepEqual(result.blocks.map((block) => block.start),
    ['2027-03-28T09:00:00+02:00', '2027-03-29T09:00:00+02:00', '2027-03-30T09:00:00+02:00']);
  const before = scheduleStudy({ units: units.slice(0, 1), busy: [], prefs: { timezone: 'Europe/Berlin' },
    now: '2027-03-26T21:30:00+01:00' });
  assert.equal(before.blocks[0]!.start, '2027-03-27T09:00:00+01:00');
});

test('units are split into near-equal chunks of at least 30 minutes', () => {
  assert.deepEqual(splitStudyMinutes(90, 90), [90]);
  assert.deepEqual(splitStudyMinutes(100, 90), [50, 50]);
  assert.deepEqual(splitStudyMinutes(200, 90), [70, 65, 65]);
  assert.deepEqual(splitStudyMinutes(240, 120), [120, 120]);
  assert.deepEqual(splitStudyMinutes(91, 90), [46, 45]);
  assert.deepEqual(splitStudyMinutes(25, 30), [25]);
  // Splitting 35 into chunks of 30 would leave one under 30, so it stays whole.
  assert.deepEqual(splitStudyMinutes(35, 30), [35]);
  assert.deepEqual(splitStudyMinutes(95, 45), [35, 30, 30]);
  for (let total = 15; total <= 240; total++) {
    for (const block of [30, 45, 60, 90, 120]) {
      const chunks = splitStudyMinutes(total, block);
      assert.equal(chunks.reduce((sum, value) => sum + value, 0), total);
      assert.ok(chunks.every((value) => value >= Math.min(30, total) && (value <= block || (block < 60 && value < 60))), `${total}/${block}`);
    }
  }
});

test('free minutes per day count usable gaps only and respect the cap and days off', () => {
  const capacity = studyCapacity({ busy: [{ start: '2026-12-14T09:00:00+05:00', end: '2026-12-14T20:00:00+05:00' }],
    prefs: { ...almaty, daysOff: [2] }, now: '2026-12-13T19:00:00+05:00', horizonEnd: '2026-12-16T23:59:00+05:00' });
  assert.deepEqual(capacity, [
    { date: '2026-12-13', weekday: 7, dayOff: false, freeMinutes: 150 },
    // 20:00 + 15-minute break to 22:00.
    { date: '2026-12-14', weekday: 1, dayOff: false, freeMinutes: 105 },
    { date: '2026-12-15', weekday: 2, dayOff: true, freeMinutes: 0 },
    { date: '2026-12-16', weekday: 3, dayOff: false, freeMinutes: 240 },
  ]);
});

test('invalid input is refused with a generic error', () => {
  const now = '2026-12-13T08:00:00+05:00';
  const cases: unknown[] = [
    { units: [], busy: [], prefs: { timezone: 'Mars/Olympus' }, now },
    { units: [], busy: [], prefs: { ...almaty, daysOff: [0] }, now },
    { units: [], busy: [], prefs: { ...almaty, daysOff: [1, 2, 3, 4, 5, 6, 7] }, now },
    { units: [], busy: [], prefs: { ...almaty, dayStart: '21:00', dayEnd: '21:15' }, now },
    { units: [], busy: [], prefs: { ...almaty, blockMinutes: 150 }, now },
    { units: [unit('same'), unit('same')], busy: [], prefs: almaty, now },
    { units: [unit('u', { minutes: 300 })], busy: [], prefs: almaty, now },
    { units: [unit('u', { deadline: '2026-12-20' })], busy: [], prefs: almaty, now },
    { units: [], busy: [{ start: '2026-12-14T10:00:00Z', end: '2026-12-14T09:00:00Z' }], prefs: almaty, now },
  ];
  for (const input of cases) assert.throws(() => scheduleStudy(input as StudyScheduleInput), StudyScheduleError);
  assert.deepEqual(studySettingsSchema.parse({}), { dayStart: '09:00', dayEnd: '22:00', maxMinutesPerDay: 240, daysOff: [],
    blockMinutes: 90, breakMinutes: 15, maxBlocksPerCoursePerDay: 2 });
});
