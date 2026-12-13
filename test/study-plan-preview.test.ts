import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatStudyPlanPreview, telegramMessageLimit, type StudyPlanPreviewInput } from '../src/study-plan-preview.js';
import { scheduleStudy, studyPreferencesSchema, type StudyUnit } from '../src/study-scheduler.js';

const prefs = studyPreferencesSchema.parse({ timezone: 'Asia/Almaty', daysOff: [7] });

function plan(language: 'en' | 'ru' | 'kk'): StudyPlanPreviewInput {
  const statistics = language === 'en' ? 'Statistics' : 'Статистика';
  const algorithms = language === 'en' ? 'Algorithms' : 'Алгоритмы';
  return {
    prefs,
    // Saturday 19 December 2026 and Monday 21 December, Almaty time (UTC+5); one block given in UTC.
    blocks: [
      { courseTitle: algorithms, topic: 'Graphs', start: '2026-12-21T09:00:00+05:00', end: '2026-12-21T10:00:00+05:00' },
      { courseTitle: statistics, topic: 'MLE', start: '2026-12-19T04:30:00Z', end: '2026-12-19T06:00:00Z' },
      { courseTitle: algorithms, topic: 'Sorting', start: '2026-12-19T11:15:00+05:00', end: '2026-12-19T12:45:00+05:00' },
    ],
    unplaced: [{ courseTitle: statistics, topic: 'Bayes', minutesShort: 90, reason: 'no-time-before-deadline' }],
    minutesByCourse: {
      s: { courseTitle: statistics, requested: 180, planned: 90 },
      a: { courseTitle: algorithms, requested: 150, planned: 150 },
    },
    summary: language === 'en' ? 'Statistics first, then Algorithms.' : 'Сначала статистика, потом алгоритмы.',
    questions: [language === 'kk' ? 'Емтихан қай күні?' : language === 'ru' ? 'Когда экзамен по алгоритмам?' : 'When is the Algorithms exam?'],
  };
}

test('the Russian preview groups blocks by local day with totals, warnings, settings and questions', () => {
  assert.equal(formatStudyPlanPreview(plan('ru'), 'ru'), [
    'План занятий: 3 блока, 4 ч',
    'Сначала статистика, потом алгоритмы.',
    '',
    'Сб 19.12 · 09:30–11:00 Статистика: MLE',
    'Сб 19.12 · 11:15–12:45 Алгоритмы: Sorting',
    '',
    'Пн 21.12 · 09:00–10:00 Алгоритмы: Graphs',
    '',
    'По курсам:',
    '• Алгоритмы — 2 ч 30 мин',
    '• Статистика — 1 ч 30 мин из 3 ч',
    '',
    'Не поместилось:',
    '• Статистика: Bayes — 1 ч 30 мин, не хватает времени до срока',
    'Начать раньше, добавить часов в день или сократить?',
    '',
    'Настройки: 09:00–22:00, до 4 ч в день, блоки по 90 мин, выходные: Вс',
    '',
    'Вопросы:',
    '• Когда экзамен по алгоритмам?',
  ].join('\n'));
});

test('the English and Kazakh previews use their own words, weekdays and dates', () => {
  const english = formatStudyPlanPreview(plan('en'), 'en');
  assert.match(english, /^Study plan: 3 blocks, 4 h\n/);
  assert.match(english, /\nSat 19 Dec · 09:30–11:00 Statistics: MLE\n/);
  assert.match(english, /\nMon 21 Dec · 09:00–10:00 Algorithms: Graphs\n/);
  assert.match(english, /\n• Statistics — 1 h 30 min of 3 h\n/);
  assert.match(english, /\n• Statistics: Bayes — 1 h 30 min, no free time before the deadline\n/);
  assert.match(english, /\nSettings: 09:00–22:00, up to 4 h a day, 90 min blocks, days off: Sun\n/);
  assert.match(english, /\nQuestions:\n• When is the Algorithms exam\?$/);

  const kazakh = formatStudyPlanPreview(plan('kk'), 'kk');
  assert.match(kazakh, /^Оқу жоспары: 3 блок, 4 сағ\n/);
  assert.match(kazakh, /\nСб 19\.12 · 09:30–11:00 Статистика: MLE\n/);
  assert.match(kazakh, /\nДс 21\.12 · 09:00–10:00 Алгоритмы: Graphs\n/);
  assert.match(kazakh, /\n• Статистика — 1 сағ 30 мин \(қажет 3 сағ\)\n/);
  assert.match(kazakh, /\nСыймады:\n• Статистика: Bayes — 1 сағ 30 мин, мерзімге дейін бос уақыт жетпейді\n/);
  assert.match(kazakh, /\nБаптаулар: 09:00–22:00, күніне 4 сағ дейін, блок 90 мин, демалыс: Жс\n/);
  assert.match(kazakh, /\nСұрақтар:\n• Емтихан қай күні\?$/);
  for (const text of [english, kazakh]) assert.doesNotMatch(text, /\p{Extended_Pictographic}/u);
});

test('an empty plan says so, Russian counts agree with the number, and course totals can come from the blocks', () => {
  assert.equal(formatStudyPlanPreview({ prefs, blocks: [] }, 'ru'), [
    'План занятий',
    'Свободного времени для занятий не нашлось.',
    '',
    'Настройки: 09:00–22:00, до 4 ч в день, блоки по 90 мин, выходные: Вс',
  ].join('\n'));
  const counts = [1, 2, 5, 11, 12, 21, 22, 25].map((count) => {
    const blocks = Array.from({ length: count }, (_, index) => ({ courseTitle: 'Курс', topic: 'Тема',
      start: new Date(Date.parse('2026-12-14T04:00:00Z') + index * 86_400_000).toISOString(),
      end: new Date(Date.parse('2026-12-14T04:45:00Z') + index * 86_400_000).toISOString() }));
    return formatStudyPlanPreview({ prefs, blocks }, 'ru').split('\n')[0];
  });
  assert.deepEqual(counts, ['План занятий: 1 блок, 45 мин', 'План занятий: 2 блока, 1 ч 30 мин', 'План занятий: 5 блоков, 3 ч 45 мин',
    'План занятий: 11 блоков, 8 ч 15 мин', 'План занятий: 12 блоков, 9 ч', 'План занятий: 21 блок, 15 ч 45 мин',
    'План занятий: 22 блока, 16 ч 30 мин', 'План занятий: 25 блоков, 18 ч 45 мин']);
  const derived = formatStudyPlanPreview({ prefs, blocks: plan('ru').blocks }, 'ru');
  assert.match(derived, /\n• Алгоритмы — 2 ч 30 мин\n• Статистика — 1 ч 30 мин\n/);
});

test('titles and model text stay on one line and cannot add formatting or hidden characters', () => {
  const text = formatStudyPlanPreview({ prefs, blocks: [{ courseTitle: 'Stat\nistics\u202E', topic: `${'Long topic '.repeat(20)}\u0000end`,
    start: '2026-12-14T09:00:00+05:00', end: '2026-12-14T10:30:00+05:00' }], summary: 'Line one\n\nLine two\u200B',
  questions: ['  ', 'Q1?\nQ2?', 'A', 'B'] }, 'en');
  const lines = text.split('\n');
  assert.equal(lines[1], 'Line one Line two');
  const block = lines.find((line) => line.startsWith('Mon 14 Dec'))!;
  assert.match(block, /^Mon 14 Dec · 09:00–10:30 Stat istics: Long topic .*…$/);
  assert.ok(block.length < 160);
  assert.doesNotMatch(text, /[\u0000\u200B\u202E]/u);
  assert.match(text, /\nQuestions:\n• Q1\? Q2\?\n• A\n• B$/);
});

test('every language stays within the Telegram limit by collapsing later blocks, keeping totals and settings', () => {
  const units: StudyUnit[] = Array.from({ length: 300 }, (_, index) => ({
    id: `u${index}`, courseId: `c${index % 30}`, courseTitle: `Course with a rather long fictitious title number ${index % 30}`,
    topic: `Chapter ${index}: a long fictitious topic name that goes on for a while to fill the line`, kind: 'learn',
    minutes: 60, deadline: '2027-03-01T09:00:00+05:00', priority: 1 + (index % 5),
  }));
  const schedule = scheduleStudy({ units, busy: [], prefs: { timezone: 'Asia/Almaty', maxMinutesPerDay: 480, maxBlocksPerCoursePerDay: 6 },
    now: '2026-12-13T08:00:00+05:00' });
  assert.ok(schedule.blocks.length >= 250);
  const input: StudyPlanPreviewInput = { ...schedule, unplaced: Array.from({ length: 20 }, (_, index) => ({
    courseTitle: `Course ${index}`, topic: 'Topic', minutesShort: 30, reason: 'no-time-in-horizon' as const })),
  summary: 's'.repeat(400), questions: ['q'.repeat(250), 'q', 'q', 'q'] };
  for (const language of ['en', 'ru', 'kk'] as const) {
    for (const limit of [telegramMessageLimit, 2500]) {
      const text = formatStudyPlanPreview(input, language, limit);
      assert.ok(text.length <= limit, `${language} ${limit}: ${text.length}`);
      assert.ok(text.length > limit - 200, `${language} ${limit} uses the space: ${text.length}`);
      const shown = text.split('\n').filter((line) => / · \d\d:\d\d–\d\d:\d\d /u.test(line)).length;
      const more = text.match(/(?:…and |…ещё |…тағы )(\d+) (?:more )?(?:blocks?|блок(?:а|ов)?)\n/u);
      assert.ok(more, language);
      assert.equal(shown + Number(more[1]), schedule.blocks.length, language);
      assert.match(text, /(Settings|Настройки|Баптаулар): 09:00–22:00/u);
      assert.ok(text.split('\n').filter((line) => line.startsWith('• Course with')).length <= 12);
      assert.match(text, /\n(…and 19 more|…и ещё 19|…тағы 19)\n/u);
    }
  }
  // A plan that fits is shown in full.
  const small = formatStudyPlanPreview({ ...schedule, blocks: schedule.blocks.slice(0, 5) }, 'ru');
  assert.doesNotMatch(small, /…ещё \d+ блок/u);
});
