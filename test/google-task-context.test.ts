import assert from 'node:assert/strict';
import test from 'node:test';
import { AssistantWorkspace } from '../src/assistant-workspace.js';
import { GoogleApi } from '../src/google-api.js';
import { contextualTaskRequest } from '../src/google-task-context.js';
import { expandedTaskMatches } from '../src/task-reference.js';

test('recognizes short completion statements about one visible task in Russian, English and Kazakh', () => {
  for (const text of ['Это сделано.', 'Я её сделал!', 'Я закончил её', 'This is done', 'I’m done with it', 'That’s finished',
    'Бұл орындалды.', 'Мен оны бітірдім']) {
    assert.deepEqual(contextualTaskRequest(text, '2026-11-25T10:00:00.000Z', 'Asia/Almaty'),
      { kind: 'complete', position: 'only', explicit: false }, text);
  }
});

test('recognizes numbered or ordinal completion and leaves ambiguous statements untouched', () => {
  const parse = (text: string) => contextualTaskRequest(text, '2026-11-25T10:00:00.000Z', 'Asia/Almaty');
  for (const text of ['Вторая задача готова', 'Я вторую выполнил', 'The second one is done', 'Екінші тапсырма аяқталды', '№2 готова']) {
    assert.deepEqual(parse(text), { kind: 'complete', position: 2, explicit: true }, text);
  }
  for (const text of ['Это сделано?', 'Я её не сделал', 'Вторая ещё не готова', 'The second one is not done',
    'I am almost done with it', 'The presentation is done', 'Оны бітірдім бе?', 'Бұл дайын емес',
    'Проверь, это сделано', 'Это сделано, а вторую перенеси', 'Обе сделаны']) {
    assert.equal(parse(text), null, text);
  }
});

test('private task context searches every list and keeps the chosen list in the versioned target', async () => {
  const id = 'shared-task-id';
  const rows: Record<'studies' | 'personal', {
    id: string; etag: string; title: string; notes?: string; status: string;
  }> = {
    studies: { id, etag: '"study-v1"', title: 'Upload the file', notes: 'Submit the routing capstone report.', status: 'needsAction' },
    personal: { id, etag: '"personal-v1"', title: 'Review routing capstone slides', status: 'needsAction' },
  };
  const reads: string[] = [];
  const writes: string[] = [];
  const provider: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path === '/tasks/v1/users/@me/lists') {
      return Response.json({ items: [{ id: 'personal', title: 'Personal' }, { id: 'studies', title: 'Studies' }] });
    }
    const match = /^\/tasks\/v1\/lists\/(personal|studies)\/tasks(?:\/([^/]+))?$/u.exec(path);
    assert.ok(match, path);
    const list = match[1] as keyof typeof rows;
    const current = rows[list];
    if (init?.method === 'PATCH') {
      assert.equal(match[2], id);
      assert.equal(new Headers(init.headers).get('if-match'), '"study-v1"');
      assert.deepEqual(JSON.parse(String(init.body)), { status: 'completed' });
      writes.push(list);
      rows[list] = { ...current, status: 'completed', etag: '"study-v2"' };
      return Response.json(rows[list]);
    }
    if (match[2]) return Response.json(current);
    reads.push(list);
    return Response.json({ items: [current] });
  };
  const config = { google: new GoogleApi({
    binding: 'fixture-binding', accessToken: async () => 'fixture-token', request: provider,
  }), timezone: 'Asia/Almaty', now: '2026-11-25T10:00:00.000Z' };
  const workspace = new AssistantWorkspace(config);

  const matches = await workspace.findGoogleTaskTargets!('routing capstone', 'reference');
  assert.deepEqual(new Set(reads), new Set(['personal', 'studies']));
  assert.deepEqual(matches.map(({ id: target }) => target), [
    'gtask:fixture-binding:personal:shared-task-id', 'gtask:fixture-binding:studies:shared-task-id',
  ]);
  assert.deepEqual(await workspace.findGoogleTaskTargets!('routing capstone', 'exact'), []);
  const search = { query: 'capstone', kinds: ['task' as const] };
  assert.deepEqual(await workspace.searchMemory(search), []);
  const optedIn = new AssistantWorkspace({ ...config, googleAiGrounding: true });
  assert.deepEqual((await optedIn.searchMemory(search)).map(({ id: target }) => target), matches.map(({ id: target }) => target));
  const [qualified] = await workspace.findTaskReference!('routing capstone from the list Studies');
  assert.equal(qualified?.id, 'gtask:fixture-binding:studies:shared-task-id');
  assert.equal(qualified?.lastEditedAt, '"study-v1"');
  assert.deepEqual(writes, []);

  const updated = await workspace.update(qualified!, { status: 'done' });
  assert.equal(updated.status, 'done');
  assert.deepEqual(writes, ['studies']);
  assert.equal(rows.personal.status, 'needsAction');
});

test('task expansion keeps the original list and number and returns every evidenced possibility', async () => {
  const rows = [
    { title: 'Audit packet', notes: 'Read the evidence for lab 4', listTitle: 'Studies' },
    { title: 'Send lab 4', listTitle: 'Studies' },
    { title: 'Send lab 4', listTitle: 'Work' },
    { title: 'Send lab 5', listTitle: 'Studies' },
  ];
  const results = await expandedTaskMatches('  переслать работу 4 из списка Studies  ', rows, async (reference) => {
    assert.equal(reference, 'переслать работу 4');
    return ['evidence lab 4', 'Send lab 4', 'Send lab 5', 'Send lab'];
  });
  assert.deepEqual(results, rows.slice(0, 2));
  assert.deepEqual(await expandedTaskMatches('переслать работу 4 из списка Study', rows, async () => {
    assert.fail('Avoid model calls when the explicitly named list is unavailable');
  }), []);
});

test('locally checks concise task titles and descriptive notes against expanded phrases', async () => {
  const report = { title: 'Submit networking report' };
  const lab = { title: 'Сдать файл', notes: 'Доделать лабораторную работу по информационной безопасности.' };
  const other = { title: 'Record the lab results', notes: 'Задание по статистике.' };
  assert.deepEqual(await expandedTaskMatches('компьютерлік желілер бойынша қорытынды есепті өткізу', [report, other],
    async () => ['Submit final computer networks report']), [report]);
  assert.deepEqual(await expandedTaskMatches('finish the information security lab', [lab, other],
    async () => ['закончить лабу по информационной безопасности']), [lab]);
  assert.deepEqual(await expandedTaskMatches('работа C++ 4', [report, other],
    async () => ['Submit final computer networks report', 'Record the lab results C# 4']), []);
});

test('expanded search keeps a requested sending action distinct from reviewing the same subject', async () => {
  const send = { title: 'Email the sales quote' };
  const review = { title: 'Review the sales quote' };
  assert.deepEqual(await expandedTaskMatches('отправку коммерческого предложения', [send, review],
    async () => ['Send business proposal', 'Forward commercial offer']), [send]);
});

test('an exact generated phrase cannot replace the action requested by the user', async () => {
  const review = { title: 'Review the commercial proposal' };
  const send = { title: 'Email the sales quote' };
  const expand = async () => ['Review the commercial proposal', 'commercial proposal', 'Send business proposal'];
  for (const mode of ['reference', 'search'] as const) {
    assert.deepEqual(await expandedTaskMatches('отправку коммерческого предложения', [review, send], expand, mode), [send]);
    assert.deepEqual(await expandedTaskMatches('отправку коммерческого предложения', [review], expand, mode), []);
  }
});

test('retains a candidate evidenced by notes alongside an exact title for another generated phrase', async () => {
  const literal = { title: 'Send customer proposal', listTitle: 'Work' };
  const documented = { title: 'Follow up with Aigerim', notes: 'Email the commercial quotation to the customer.', listTitle: 'Work' };
  const unrelated = { title: 'Follow up with Timur', notes: 'Email the commercial quotation to the customer.', listTitle: 'Other' };
  const noEvidence = { title: 'Follow up with Zarina', notes: 'Email the required materials.', listTitle: 'Work' };
  const results = await expandedTaskMatches('отправить клиенту предложение из списка Work',
    [literal, documented, unrelated, noEvidence], async () => ['Send customer proposal', 'Email business offer']);
  assert.deepEqual(results, [literal, documented]);
});

test('matching the subject alone cannot confuse collecting an item with returning it', async () => {
  const collect = { title: 'Follow up with the manager', notes: 'Collect the office keys at reception.' };
  const returnKeys = { title: 'Visit reception', notes: 'Return the office keys at reception.' };
  assert.deepEqual(await expandedTaskMatches('забрать ключи от офиса', [collect, returnKeys],
    async () => ['Collect the office keys']), [collect]);
});
