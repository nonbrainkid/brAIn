import assert from 'node:assert/strict';
import test from 'node:test';
import { allowsLocalSlot, hasSchedulingPreferences, schedulingPreferences } from '../src/user-memory-rules.js';

const local = (value: string) => Date.parse(`${value}:00Z`);

test('a remembered day off blocks that weekday in Russian, English and Kazakh', () => {
  for (const memory of ['я не работаю по воскресеньям', "I don't work on Sundays", 'мен жексенбіде жұмыс істемеймін',
    'По воскресеньям у меня выходной', 'no meetings on Sunday']) {
    assert.deepEqual(schedulingPreferences([memory]), { blockedWeekdays: [0] }, memory);
  }
  assert.deepEqual(schedulingPreferences(['не работаю по выходным']), { blockedWeekdays: [0, 6] });
  assert.deepEqual(schedulingPreferences(['работаю всю неделю, кроме пятницы']), { blockedWeekdays: [5] });
  for (const memory of ['я люблю воскресенья', 'по воскресеньям хожу в бассейн', 'Sunday is my favourite day',
    'встречи с 2 коллегами по пятницам', 'моя дочь родилась в понедельник']) {
    assert.equal(hasSchedulingPreferences(schedulingPreferences([memory])), false, memory);
  }
});

test('a remembered working window becomes an earliest or latest time', () => {
  assert.deepEqual(schedulingPreferences(['I prefer meetings after 11']), { blockedWeekdays: [], earliestMinute: 660 });
  assert.deepEqual(schedulingPreferences(['встречи не раньше 11:30']), { blockedWeekdays: [], earliestMinute: 690 });
  assert.deepEqual(schedulingPreferences(['звонки не позже 18:00']), { blockedWeekdays: [], latestMinute: 1080 });
  assert.deepEqual(schedulingPreferences(['I work from 9 to 6pm']), { blockedWeekdays: [], earliestMinute: 540, latestMinute: 1080 });
  assert.deepEqual(schedulingPreferences(['работаю с 10 до 7 вечера']), { blockedWeekdays: [], earliestMinute: 600, latestMinute: 1140 });
  assert.deepEqual(schedulingPreferences(['кездесулер 11:00-ден кейін']), { blockedWeekdays: [], earliestMinute: 660 });
  // A count or a duration is not a clock, and a clock without a scheduling word is only background.
  assert.deepEqual(schedulingPreferences(['не больше 3 встреч в день']), { blockedWeekdays: [] });
  assert.deepEqual(schedulingPreferences(['после 9 я пью кофе']), { blockedWeekdays: [] });
  // Several memories combine into the narrowest window; contradictory windows are ignored.
  assert.deepEqual(schedulingPreferences(['встречи не раньше 10', 'I prefer meetings after 11', 'звонки не позже 17:00']),
    { blockedWeekdays: [], earliestMinute: 660, latestMinute: 1020 });
  assert.deepEqual(schedulingPreferences(['встречи не раньше 18', 'встречи не позже 10']), { blockedWeekdays: [] });
});

test('checks a local slot against the remembered limits', () => {
  assert.equal(new Date(local('2026-12-13T10:00')).getUTCDay(), 0);
  const sunday = schedulingPreferences(['я не работаю по воскресеньям']);
  assert.equal(allowsLocalSlot(sunday, local('2026-12-13T10:00'), 30), false);
  assert.equal(allowsLocalSlot(sunday, local('2026-12-14T10:00'), 30), true);
  const window = schedulingPreferences(['встречи не раньше 11', 'звонки не позже 18:00']);
  assert.equal(allowsLocalSlot(window, local('2026-12-14T10:45'), 30), false);
  assert.equal(allowsLocalSlot(window, local('2026-12-14T11:00'), 30), true);
  assert.equal(allowsLocalSlot(window, local('2026-12-14T17:30'), 30), true);
  assert.equal(allowsLocalSlot(window, local('2026-12-14T17:45'), 30), false);
});
