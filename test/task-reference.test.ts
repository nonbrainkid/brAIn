import assert from 'node:assert/strict';
import test from 'node:test';
import { authoredTaskCompletion, authoredTaskCompletionReference, isSafeUnquotedTaskReference,
  matchingTaskContexts, matchingTaskTitles, taskPurposeReference } from '../src/task-reference.js';

test('recognizes direct named task completion in conversational Russian, English and Kazakh', () => {
  const requests = [
    ['таск по оиб лабке сделан', 'оиб лабке'],
    ['Таск про ОИБ лабку я сделал!', 'ОИБ лабку'],
    ['Таск по OIB лабке уже готов', 'OIB лабке'],
    ['Пожалуйста, закрой мой таск по лабораторной ОИБ.', 'лабораторной ОИБ'],
    ['Отметь задачу отчёт ОИБ как выполненной', 'отчёт ОИБ'],
    ['Задача про ОИБ готова в Google Tasks', 'ОИБ'],
    ['Закончил лабораторную по ОИБ', 'лабораторную по ОИБ'],
    ['Лабораторная по ОИБ уже готова', 'Лабораторная по ОИБ'],
    ['Я закончила лабораторную работу по ОИС', 'лабораторную работу по ОИС'],
    ['Лабку по ОИБ сделал', 'Лабку по ОИБ'],
    ['Лабу по ОИБ уже сдала', 'Лабу по ОИБ'],
    ['Я сдал лабораторную по ОИБ', 'лабораторную по ОИБ'],
    ['Я лабораторную работу по ОИБ уже закончил', 'лабораторную работу по ОИБ'],
    ['Я закончил задачу по маршрутизации', 'маршрутизации'],
    ['Complete my task about the invoice memo', 'the invoice memo'],
    ['My task invoice memo is done', 'invoice memo'],
    ['Mark task invoice memo as complete', 'invoice memo'],
    ['Қауіпсіздік есебі деген тапсырманы аяқта', 'Қауіпсіздік есебі'],
    ['Қауіпсіздік есебі тапсырмасы орындалды', 'Қауіпсіздік есебі'],
  ] as const;
  for (const [command, reference] of requests) assert.equal(authoredTaskCompletionReference(command), reference, command);
});

test('extracts a purpose from an explicitly authored task completion and marks it descriptive', () => {
  const requests = [
    ['Закрой задачу, где надо отправить клиенту коммерческое предложение', 'отправить клиенту коммерческое предложение'],
    ['Я закончила таск, где нужно было сдать курсовой проект', 'сдать курсовой проект'],
    ['Отметь задачу, которую я должна отправить научруку, как выполненную', 'отправить научруку'],
    ['Complete the task where I need to pick up the office keys', 'pick up the office keys'],
    ['Mark the task that I’m supposed to send to Acme as done', 'send to Acme'],
    ['Клиентке ұсыныс жіберу керек тапсырманы аяқта', 'Клиентке ұсыныс жіберу'],
    ['Закрой задачу, в которой надо забрать ключи из списка Работа в Google Tasks', 'забрать ключи из списка Работа'],
  ] as const;
  for (const [command, reference] of requests) {
    assert.deepEqual(authoredTaskCompletion(command), { reference, descriptive: true }, command);
  }
  assert.deepEqual(authoredTaskCompletion('Закрой задачу Отчёт ОИБ'), { reference: 'Отчёт ОИБ' });
  assert.equal(taskPurposeReference(', чтобы забрать ключи от офиса'), 'забрать ключи от офиса');
  assert.equal(taskPurposeReference('to pick up the office keys'), 'pick up the office keys');
  assert.equal(taskPurposeReference(', чтобы забрать ключи от офиса', 'reference'), null);
});

test('leaves literal quoted titles and ambiguous, negative or combined requests to their own routing', () => {
  for (const command of [
    'Таск по ОИБ лабке сделан?',
    'Таск по ОИБ лабке не сделан',
    'Таск по ОИБ лабке почти сделан',
    'Таск по ОИБ лабке сделан в Notion',
    'Закончил лабораторную?',
    'Лабораторная по ОИБ уже готова?',
    'Лабораторная по ОИБ почти готова',
    'Я не закончил лабораторную по ОИБ',
    'Я не сдал лабораторную по ОИБ',
    'Лабку по ОИБ сделал?',
    'Лабу по ОИБ ещё не сдала',
    'Я сдал отчёт по ОИБ',
    'Закончил лабораторную по ОИБ и сетям',
    'Закончил лабораторную',
    'Закончил лабораторную по',
    'Закончил лабораторную по задаче, которую мы обсуждали',
    'Я закончил задачу',
    'Закрой задачу',
    'Закрой задачу эту',
    'Закрой таск последний',
    'Закрой таск первый',
    'Закрой таск 2',
    'Закрой обе задачи',
    'Закрой таск ОИБ и отчёт',
    'Закрой таск ОИБ, потом добавь встречу',
    'Закрой таск ОИБ. Создай встречу',
    'Задача ОИБ сделана\nДобавь встречу',
    'Отметь задачу отчет ОИБ',
    'Закрой таск «Лабка ОИБ»',
    'Complete task \'Lab memo\'',
    'Complete task “Lab memo”',
    'Complete task these items',
    'Complete task that one',
    'Complete task next',
    'Complete task last one',
    'My task invoice memo is not done',
    'Complete task invoice and schedule a meeting',
    'Қауіпсіздік есебі және тапсырманы аяқта',
    'Не закрывай задачу, где надо отправить клиенту коммерческое предложение',
    'Закрыл задачу, где надо отправить предложение?',
    'Закрой задачу, где надо отправить КП и добавь встречу',
    'Закрой задачу, в которой надо отправить КП. Перенеси встречу',
    'Закрой задачу, в которой надо «отправить КП»',
    'Закрой задачу, в которой надо отправить КП в Notion',
    'Закрой задачу где надо сдать',
    'Закрой задачу, чтобы выслать КП',
    'Попросили закрыть задачу, где надо отправить КП',
    'Write down: complete task that I need to send to Acme',
    'Complete the task that I need to send to Acme then add a meeting',
  ]) assert.equal(authoredTaskCompletionReference(command), null, command);
  assert.equal(isSafeUnquotedTaskReference('первая та'), false);
  assert.equal(isSafeUnquotedTaskReference('ОИБ лабке'), true);
});

test('finds task titles with word order changes, case endings and the existing pitch and GEO aliases', () => {
  const tasks = [
    { id: 'intro', title: 'сделать лабку по оиб' },
    { id: 'other', title: 'лабка по криптографии' },
    { id: 'pitch', title: 'Запитчиться перед компаниями про продвижение в GEO' },
    { id: 'caps', title: 'ОИБ' },
  ];
  assert.deepEqual(matchingTaskTitles('оиб лабке', tasks).map(({ id }) => id), ['intro']);
  assert.deepEqual(matchingTaskTitles('оиб лаба', tasks).map(({ id }) => id), ['intro']);
  assert.deepEqual(matchingTaskTitles('питч перед компания в джео', tasks).map(({ id }) => id), ['pitch']);
  assert.deepEqual(matchingTaskTitles('   оиб  ', tasks).map(({ id }) => id), ['caps']);
  assert.deepEqual(matchingTaskTitles('лабка', tasks), []);
});

test('allows one typing error with a separate anchor and returns all plausible candidates', () => {
  const tasks = [
    { id: '1', title: 'Методичка ОИБ' },
    { id: '2', title: 'ОИБ методичку по лабораторной' },
    { id: '3', title: 'Проверить методичку по криптографии' },
    { id: '4', title: 'Review probability memo' },
    { id: '5', title: 'Invoice' },
  ];
  assert.deepEqual(matchingTaskTitles('ОИБ методчка', tasks).map(({ id }) => id), ['1', '2']);
  assert.deepEqual(matchingTaskTitles('probabiltiy memo', tasks).map(({ id }) => id), ['4']);
  assert.deepEqual(matchingTaskTitles('методчка', tasks), []);
  assert.deepEqual(matchingTaskTitles('invoice invouce', tasks), []);
  assert.deepEqual(matchingTaskTitles('ОИБ крптогрфия', tasks), []);
});

test('exact title has priority over approximate matches and preserves exact duplicates', () => {
  const tasks = [
    { id: '1', title: 'Сверить отчёт ОИБ' },
    { id: '2', title: 'Отчёт ОИБ' },
    { id: '3', title: 'ОТЧЁТ  ОИБ' },
  ];
  assert.deepEqual(matchingTaskTitles('отчет оиб', tasks).map(({ id }) => id), ['2', '3']);
});

test('approximation preserves technical labels and assignment numbers', () => {
  const tasks = [
    { id: '1', title: 'Лабка C++ 4' },
    { id: '2', title: 'Лабка C# 4' },
    { id: '3', title: 'Лабка C++ 5' },
  ];
  assert.deepEqual(matchingTaskTitles('C++ лабу 4', tasks).map(({ id }) => id), ['1']);
  assert.deepEqual(matchingTaskTitles('C++ лабу 7', tasks), []);
});

test('matches course acronyms and lab wording across scripts without merging different assignments', () => {
  const tasks = [
    { id: 'title', title: 'OIB Lab 4', listTitle: 'Studies' },
    { id: 'notes', title: 'Прикрепить файл', notes: 'Нужна лабораторная работа по ОИБ 4.', listTitle: 'Учёба' },
    { id: 'next', title: 'Lab 5 ОИБ', listTitle: 'Учёба' },
    { id: 'different-course', title: 'Лабка по ОИС 4', listTitle: 'Учёба' },
    { id: 'unrelated', title: 'Submit biomedical lab', notes: 'Use build COIB to open the files.' },
  ];
  const ids = (rows: readonly { id: string }[]) => rows.map(({ id }) => id);
  assert.deepEqual(ids(matchingTaskContexts('лабораторную работу по оиб 4', tasks)), ['title', 'notes']);
  assert.deepEqual(ids(matchingTaskContexts('OIB lab 4 из списка УЧЕБА', tasks)), ['notes']);
  assert.deepEqual(ids(matchingTaskContexts('OIB lab 3', tasks)), []);
  assert.deepEqual(ids(matchingTaskContexts('OIS lab 4', tasks)), ['different-course']);
  assert.deepEqual(ids(matchingTaskContexts('oib 4', tasks)), ['title']);
  assert.deepEqual(ids(matchingTaskContexts('oib', tasks)), []);
  assert.deepEqual(ids(matchingTaskContexts('oib', tasks, 'search')), ['title', 'notes', 'next']);
  assert.deepEqual(ids(matchingTaskContexts('оиб из списка Учёба', tasks, 'search')), ['notes', 'next']);
  assert.deepEqual(ids(matchingTaskContexts('ois', tasks, 'search')), ['different-course']);
  assert.deepEqual(ids(matchingTaskContexts('Oib', [{ id: 'literal', title: 'OIB' }, ...tasks])), ['literal']);
});

test('context uses note anchors even when the task title does not mention them', () => {
  const tasks = [
    { id: 'notes-only', title: 'Сдать файл', notes: 'Прикрепить работу по лабораторной ОИБ в учебной системе.' },
    { id: 'split', title: 'ОИБ', notes: 'Методичка по лабораторной.' },
    { id: 'unrelated', title: 'Другой курс', notes: 'Прикрепить файл по криптографии.' },
  ];
  assert.deepEqual(matchingTaskContexts('ОИБ лабораторную', tasks).map(({ id }) => id), ['notes-only', 'split']);
  assert.deepEqual(matchingTaskContexts('ОИБ методичку', tasks).map(({ id }) => id), ['split']);
  assert.deepEqual(matchingTaskContexts('ОИБ лаборторную', tasks), []);
  assert.deepEqual(matchingTaskContexts('проверить ОИБ', tasks), []);
  assert.deepEqual(matchingTaskContexts('ОИБ', tasks).map(({ id }) => id), ['split']);
});

test('context preserves title and note collisions but gives literal titles priority', () => {
  const tasks = [
    { id: 'notes-match', title: 'Finalize packet', notes: 'Review routing capstone report with supervisor.' },
    { id: 'title-match', title: 'Finish routing capstone report' },
    { id: 'other', title: 'Review software migration' },
  ];
  assert.deepEqual(matchingTaskContexts('routing capstone', tasks).map(({ id }) => id), ['notes-match', 'title-match']);
  const literal = { id: 'literal', title: 'Routing capstone' };
  assert.deepEqual(matchingTaskContexts('routing capstone', [...tasks, literal]), [literal]);
});

test('a named list is an exact scope and still requires evidence for a task', () => {
  const tasks = [
    { id: 'personal', title: 'Сдать файл', notes: 'Работа по лабораторной ОИБ.', listTitle: 'Личное' },
    { id: 'study', title: 'Сдать файл', notes: 'Работа по лабораторной ОИБ.', listTitle: 'Учёба' },
    { id: 'same-list-name', title: 'Сдать файл', notes: 'Работа по лабораторной ОИБ.', listTitle: 'УЧЕБА' },
    { id: 'work', title: 'Загрузить файл', notes: 'Практика по статистике.', listTitle: 'Работа' },
  ];
  assert.deepEqual(matchingTaskContexts('лабораторную ОИБ из списка Учеба', tasks).map(({ id }) => id), ['study', 'same-list-name']);
  assert.deepEqual(matchingTaskContexts('Сдать файл из списка Личное', tasks).map(({ id }) => id), ['personal']);
  assert.deepEqual(matchingTaskContexts('Сдать файл из списка Уч', tasks), []);
  assert.deepEqual(matchingTaskContexts('отчёт из списка Учёба', tasks), []);
  assert.deepEqual(matchingTaskContexts('лабораторную ОИБ из списка Работа', tasks), []);
});
