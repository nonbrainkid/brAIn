import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Journal, JournalAction } from '../src/action-journal.js';
import { NotionWorkspaceError, type Entry, type Plan, type PlannerInput, type Workspace } from '../src/agent-contracts.js';
import { agentMessages, guestReply } from '../src/agent-messages.js';
import { BrainAgent, type AgentAccount } from '../src/agent.js';
import type { ChannelEvent } from '../src/channels.js';
import type { Clarifications } from '../src/clarifications.js';

const now = '2026-11-17T09:00:00.000Z';
const timezone = 'Asia/Almaty';
const meeting: Entry = {
  kind: 'meeting', title: 'Асан / Product call', body: null,
  scheduledAt: '2026-11-20T10:00:00.000Z', id: 'meeting-1', status: 'open',
};
const createMeeting: Plan = { kind: 'create', entry: { ...meeting, timeEvidence: { source: 'current', quote: '15:00' } } };
const actionId = '40000000-0000-4000-8000-000000000001';
const event: ChannelEvent = {
  provider: 'telegram', accountId: 'sandbox', eventId: '1', receivedAt: now,
  chatId: '10', senderId: '10', provenance: 'direct', input: { kind: 'text', text: 'Добавь Асан / Product call 20 ноября в 15:00' },
};
const decision = (data: string): ChannelEvent => ({
  ...event, eventId: '2', input: { kind: 'decision', callbackId: 'callback-1', data },
});
const unexpected = async (): Promise<never> => { throw new Error('Unexpected fixture call'); };

function fixture(plan: Plan, settings: Pick<AgentAccount, 'language' | 'requireApproval' | 'allowModel'>,
  clarifications?: Clarifications) {
  let action: JournalAction | null = null;
  let saved: Entry | null = null;
  let archiveError: NotionWorkspaceError | null = null;
  let archiveCalls = 0;
  const inputs: PlannerInput[] = [];
  const journal: Journal = {
    find: async () => null,
    get: async (_event, id) => action?.id === id ? action : null,
    prepare: async (_event, data) => (action = { ...data, id: actionId, version: 1, ownerKey: 'fixture' }),
    save: async (previous, replacement) => (action = { ...previous, ...replacement, version: previous.version + 1 }),
  };
  const workspace: Workspace = {
    findByTitle: unexpected, findByAction: unexpected, update: unexpected,
    create: async (entry) => (saved = { ...entry, id: meeting.id, status: 'open' }),
    get: async () => saved,
    archive: async () => {
      archiveCalls += 1;
      if (archiveError) throw archiveError;
      saved = null;
    },
    query: async () => saved ? [saved] : [],
  };
  const agent = new BrainAgent({ plan: async (input) => { inputs.push(input); return plan; } }, journal,
    () => Date.parse(now), clarifications);
  const account = { ...settings, timezone, workspace };
  return {
    receive: (incoming: ChannelEvent = event) => agent.respond(incoming, account, unexpected),
    inputs,
    seed: (record: Entry) => { saved = record; },
    archiveError: (error: NotionWorkspaceError | null) => { archiveError = error; },
    stage: () => action?.results[0]?.stage,
    archiveCalls: () => archiveCalls,
  };
}

function formattedTime(locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    timeZone: timezone, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
  }).format(new Date(meeting.scheduledAt!));
}

test('Russian approvals, results, dates and undo preserve the original record and callback data', async () => {
  const bot = fixture(createMeeting, { language: 'ru', requireApproval: true });
  const approval = await bot.receive();
  assert.equal(approval.text, `Подтвердить изменения в Notion?\n• Добавить ${meeting.title} · ${formattedTime('ru-RU')}`);
  assert.deepEqual(approval.buttons, [
    { text: 'Подтвердить', data: `c:${actionId}` }, { text: 'Отклонить', data: `d:${actionId}` },
  ]);
  const result = await bot.receive(decision(`c:${actionId}`));
  assert.equal(result.text, `Добавил встречу «${meeting.title}»: пятница, 20 ноября в 15:00.`);
  assert.deepEqual(result.buttons, [{ text: 'Отменить изменение', data: `u:${actionId}:0` }]);
  assert.equal((await bot.receive(decision(`u:${actionId}:0`))).text, `Отменил изменение: «${meeting.title}».`);
  assert.equal(bot.inputs[0]?.replyLanguage, 'ru');
});

test('Kazakh forwarded and query replies localize deterministic text without renaming records', async () => {
  const bot = fixture({ kind: 'query', query: { query: 'overdue', before: now } }, { language: 'kk' });
  assert.equal((await bot.receive({ ...event, provenance: 'forwarded' })).text,
    'Кездесуді қосу үшін қайта жіберілген хабарламаға «Осы кездесуді күнтізбеме қос» деп жауап беріңіз.');
  assert.equal(bot.inputs.length, 0);
  assert.equal((await bot.receive()).text, 'Notion жүйесінде сәйкес жазба табылмады.');
  bot.seed(meeting);
  assert.equal((await bot.receive()).text, `• ${meeting.title} · ${formattedTime('kk-KZ')}`);
});

test('a still-ambiguous follow-up requests the full details in the saved language', async () => {
  const bot = fixture({ kind: 'clarify', question: 'Need more information?' }, { language: 'kk' }, {
    claim: async () => ({ input: { kind: 'text', text: 'Ертеңге ауыстыр' }, receivedAt: now, question: 'Қай кездесуді?', sameRequest: false }),
    save: unexpected,
  });
  assert.equal((await bot.receive()).text,
    'Сұрауды толық жіберіңіз. Жазбаның атауын және өзгерту қажет болса, жаңа күнін немесе уақытын бірге көрсетіңіз.');
  assert.equal(bot.inputs[0]?.earlierTurn?.question, 'Қай кездесуді?');
});

test('the model quota guard limits localized voice requests before media download or planning', async () => {
  const bot = fixture(createMeeting, { language: 'ru', allowModel: async () => false });
  const reply = await bot.receive({ ...event, input: { kind: 'voice', fileId: 'voice-fixture', durationSeconds: 5 } });
  assert.equal(reply.text, 'Слишком много запросов. Подождите минуту и попробуйте снова.');
  assert.equal(bot.inputs.length, 0);
});

test('a known undo conflict stays retryable while an unknown outcome waits for verification', async () => {
  const conflicting = fixture(createMeeting, { language: 'ru' });
  await conflicting.receive();
  conflicting.archiveError(new NotionWorkspaceError('conflict'));
  assert.match((await conflicting.receive(decision(`u:${actionId}:0`))).text, /Проверьте её/);
  assert.equal(conflicting.stage(), 'applied');
  conflicting.archiveError(null);
  assert.equal((await conflicting.receive(decision(`u:${actionId}:0`))).text, `Отменил изменение: «${meeting.title}».`);

  const ambiguous = fixture(createMeeting, {});
  await ambiguous.receive();
  ambiguous.archiveError(new NotionWorkspaceError('unknown'));
  assert.equal((await ambiguous.receive(decision(`u:${actionId}:0`))).text, 'Отмена не подтверждена. Проверьте запись в Notion перед повтором.');
  assert.equal(ambiguous.stage(), 'undoing');
  assert.equal((await ambiguous.receive(decision(`u:${actionId}:0`))).text, 'Отмена не подтверждена. Проверьте запись в Notion перед повтором.');
  assert.equal(ambiguous.archiveCalls(), 1);
});

test('a guest without access is welcomed in Russian by default and gets their own code to send the founder', () => {
  const code = '987654321';
  assert.equal(guestReply(undefined, code, true), [
    'Здравствуйте! Я brAIn — ассистент в Telegram. Пишите или наговаривайте мне, как другу, на казахском, русском или английском, '
      + 'а я всё запомню, поставлю задачи, выделю время в Google и напомню, когда нужно.',
    '',
    'Сейчас brAIn работает в закрытом пилоте. Чтобы попасть, напишите основателю, Даниялу, в Telegram @code_enjoyer и пришлите код: 987654321',
  ].join('\n'));
  assert.equal(guestReply(undefined, code, false), 'Сейчас brAIn работает в закрытом пилоте, и у вас пока нет доступа. '
    + 'Чтобы попасть, напишите основателю, Даниялу, в Telegram @code_enjoyer и пришлите код: 987654321');
  assert.equal(guestReply('ru', code, true), guestReply(undefined, code, true));
  assert.match(guestReply('en', code, true), /^Hello! I’m brAIn, an assistant in Telegram\./u);
  assert.match(guestReply('kk', code, false), /^Қазір brAIn жабық пилот режимінде жұмыс істейді/u);
  for (const language of ['en', 'ru', 'kk'] as const) {
    for (const start of [true, false]) {
      const text = guestReply(language, code, start);
      assert.ok(text.endsWith(`@code_enjoyer ${language === 'en' ? 'and send this code' : language === 'ru' ? 'и пришлите код' : 'жазып, мына кодты жіберіңіз'}: ${code}`));
      assert.doesNotMatch(text, /\/export|\/whoami/u);
    }
  }
  assert.match(agentMessages('ru').inactive, /\/export/u);
});
