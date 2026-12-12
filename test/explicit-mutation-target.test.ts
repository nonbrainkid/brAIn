import assert from 'node:assert/strict';
import { test } from 'node:test';
import { explicitMutationRecordKind, explicitMutationTitle } from '../src/explicit-mutation-target.js';

type Kind = Parameters<typeof explicitMutationTitle>[1];

function expectTarget(text: string, operation: Kind, title: string, recordKind: 'meeting' | 'task' | null) {
  assert.equal(explicitMutationTitle(text, operation), title, text);
  assert.equal(explicitMutationRecordKind(text, operation), recordKind, text);
}

test('the exact target from the live meeting move takes the title slot ahead of any retrieved record', () => {
  expectTarget('Move the meeting titled "brAIn Google QA Event 20261120 R7Q4" on Nov 20 at 16:30',
    'update', 'brAIn Google QA Event 20261120 R7Q4', 'meeting');
  expectTarget('Could you please reschedule "Budget sync" to Friday at 16:30?', 'update', 'Budget sync', null);
  expectTarget('Could you move the due date of the task “Send the invoice” to tomorrow?', 'update', 'Send the invoice', 'task');
  expectTarget('Meeting "Budget sync": move it to Friday at 16:30.', 'update', 'Budget sync', 'meeting');
});

test('recognizes direct English and Russian meeting and task phrases while preserving the authored title', () => {
  expectTarget('Перенеси «Синк с Алёной» на завтра в 16:30.', 'update', 'Синк с Алёной', null);
  expectTarget('Перенеси встречу под названием „бюджет — Q4“ на 16:30.', 'update', 'бюджет — Q4', 'meeting');
  expectTarget('Перенеси meeting with the exact title «Asan onboarding rehearsal» на Friday 13:30.', 'update', 'Asan onboarding rehearsal', 'meeting');
  expectTarget('Сдвинь срок задачи «Заполнить анкету» на 20 ноября.', 'update', 'Заполнить анкету', 'task');
  expectTarget('Встречу «Синк с Алёной» перенеси на завтра в 16:30.', 'update', 'Синк с Алёной', 'meeting');
  expectTarget("Move the meeting titled 'Maya's prototype review' to Friday.", 'update', "Maya's prototype review", 'meeting');
});

test('common Kazakh object-first forms bind the title before the final imperative', () => {
  expectTarget('«Ауыл сапары» кездесуін жұма күні 13:20-ға ауыстыр.', 'update', 'Ауыл сапары', 'meeting');
  expectTarget('«Хат жіберу» тапсырмасының мерзімін ертең 16:10-ға жылжыт.', 'update', 'Хат жіберу', 'task');
  expectTarget('«Әлиямен кездесу» деген кездесуден бас тарт.', 'cancel', 'Әлиямен кездесу', 'meeting');
  expectTarget('«Есепті тексеру» тапсырмасын орындалды деп белгіле.', 'complete', 'Есепті тексеру', 'task');
  expectTarget('Meeting «Ops sync» атауын «Incident review» деп өзгерт. Время оставь прежним.', 'edit', 'Ops sync', 'meeting');
});

test('identifies the original title in edits, cancellations, and completions with quoted details', () => {
  expectTarget('Rename the meeting ‘Budget sync’ to exactly ‘November forecast’.', 'edit', 'Budget sync', 'meeting');
  expectTarget('Change the description of the event named "Proof" to "Check notes".', 'edit', 'Proof', 'meeting');
  expectTarget('У встречи «Проверка макета» замени описание на точный текст «Проверить мобильную версию.»',
    'edit', 'Проверка макета', 'meeting');
  expectTarget('Отмени звонок «Статус» и оставь заметку «Причина: перенос».', 'cancel', 'Статус', 'meeting');
  expectTarget('Mark task «Сметаны жіберу» done, уже отправил.', 'complete', 'Сметаны жіберу', 'task');
});

test('ignores quotes in destinations, replacement fields, examples, reported speech and narrative', () => {
  const nonTargets: [Kind, string][] = [
    ['update', 'Move the meeting to "tomorrow afternoon".'],
    ['edit', 'Rename the meeting to "New title".'],
    ['edit', 'Change the description to "Move meeting Plan B".'],
    ['complete', 'Mark the task as "done".'],
    ['update', 'What if I say: move the meeting named "Test"?'],
    ['update', 'For example, move the meeting titled "Test" to Monday.'],
    ['update', 'The client wrote: “Move the meeting titled Test to Monday”.'],
    ['update', 'Move her meeting after the event titled "Prototype review".'],
    ['update', 'Move my meeting with the person named "Dana".'],
    ['update', 'Сохрани пример: перенеси встречу «Тест» на завтра.'],
    ['update', 'У встречи «Синк» клиент спросил, можно ли перенести.'],
    ['update', '«Сапа» кездесуін ауыстыр деді.'],
    ['update', 'Мысалы: «Сапа» кездесуін ауыстыр.'],
    ['update', 'I wanted to know about meeting "Budget sync" and whether it can move.'],
    ['update', 'Move note "Notes about meeting" to the archive.'],
    ['update', 'Rename meeting "Budget sync" to "Forecast".'],
    ['update', 'Move the meeting titled "" to Friday.'],
  ];
  for (const [kind, text] of nonTargets) {
    assert.equal(explicitMutationTitle(text, kind), null, text);
    assert.equal(explicitMutationRecordKind(text, kind), null, text);
  }
});
