import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { callCommand, type CallCommandStore } from '../src/call-command.js';
import { defaultCallDelayMinutes, type CallSettings } from '../src/call-store.js';
import type { ChannelEvent } from '../src/channels.js';
import { googleConnectionCommand } from '../src/google-commands.js';
import { GoogleOnboarding } from '../src/google-oauth.js';
import { telegramNotionCommand } from '../src/telegram-notion-commands.js';
import { parseSettingsRequest, settingsCommand, verifySettingsButton, type SettingsOptions, type SettingsReply } from '../src/settings-screen.js';
import { parseTelegramUpdate, TelegramBot } from '../src/telegram.js';
import { privacySubject } from '../src/telegram-privacy.js';

const key = Buffer.alloc(32, 77);
const owner = '4242';
const stranger = '5151';
const now = new Date('2026-12-08T10:00:00Z');
const phone = '+77001234567';
const subjectOf = (senderId: string) => privacySubject(key, 'telegram', 'bot', senderId);

function textEvent(text: string, senderId = owner, extra: Partial<ChannelEvent> = {}): ChannelEvent {
  return { provider: 'telegram', accountId: 'bot', eventId: randomUUID(), receivedAt: now.toISOString(), chatId: senderId, senderId,
    provenance: 'direct', input: { kind: 'text', text }, ...extra };
}

function press(data: string, senderId = owner, extra: Partial<ChannelEvent> = {}): ChannelEvent {
  return textEvent('', senderId, { input: { kind: 'decision', callbackId: 'cb', data }, callbackMessageId: 900, ...extra });
}

/** Everything the screen reads and changes, in memory, with the real call and Google handlers behind the delegates. */
function world(initial: Partial<{
  google: { connectedAt?: Date; reconnectRequired: boolean } | null; googleConfigured: boolean; notion: boolean; managed: boolean;
  notionConfigured: boolean; language: 'en' | 'ru' | 'kk'; reminderMinutes: number | null; briefingTime: string | null;
  callsAvailable: boolean; calls: CallSettings; memories: number; paidUntil: Date | null; stars: { price: number; periodDays: number } | null;
  testingMode: boolean; inactive: boolean; noteStyle: 'verbatim' | 'clean' | 'polished';
}> = {}, who = owner) {
  const state = {
    google: null as { connectedAt?: Date; reconnectRequired: boolean } | null, googleConfigured: true, notion: false, managed: false,
    notionConfigured: true, language: 'ru' as 'en' | 'ru' | 'kk' | undefined, reminderMinutes: null as number | null, briefingTime: null as string | null,
    callsAvailable: false, calls: { callByDefault: false, delayMinutes: defaultCallDelayMinutes } as CallSettings, memories: 0,
    paidUntil: null as Date | null, stars: null as { price: number; periodDays: number } | null, testingMode: true, inactive: false, noteStyle: 'clean' as 'verbatim' | 'clean' | 'polished',
    ...initial,
  };
  const log: string[] = [];
  const callStore: CallCommandStore = {
    get: async () => state.calls,
    setPhone: async (_s, value) => { state.calls = { ...state.calls, phone: value }; },
    removePhone: async () => {
      const had = Boolean(state.calls.phone);
      state.calls = { callByDefault: false, delayMinutes: state.calls.delayMinutes };
      return had;
    },
    setRule: async (_s, rule) => { state.calls = { ...state.calls, ...rule }; },
  };
  const googleHandlers = {
    onboarding: {
      begin: async () => ({ kind: 'authorize' as const, url: 'https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=https%3A%2F%2Fexample.com%2Fcb' }),
      confirm: async () => { log.push('google-confirm'); },
      disconnect: async () => { log.push('google-disconnect'); const had = state.google !== null; state.google = null; return had; },
    },
    isActive: async () => true,
    checkLease: async () => { log.push('lease'); },
  };
  const notionHandlers = {
    accountId: 'bot', onboarding: { begin: async () => ({ kind: 'authorize' as const, url: 'https://api.notion.com/v1/oauth/authorize?client_id=fixture' }), confirm: async () => {} },
    manuallyLinked: () => state.managed, manualSources: () => [], isActive: async () => true, checkLease: async () => {}, connected: async () => undefined,
  };
  const callOptions = { subject: subjectOf(who), store: callStore, available: state.callsAvailable,
    checkAccess: async () => {}, language: async () => state.language };
  const options: SettingsOptions = {
    key, subject: subjectOf(who), now: () => now,
    checkAccess: async () => { log.push('access'); if (state.inactive) throw new Error('inactive'); },
    googleTestingMode: state.testingMode,
    profile: async () => ({ language: state.language, timezone: 'Asia/Almaty', reminderMinutes: state.reminderMinutes, briefingTime: state.briefingTime }),
    saveProfile: async (changes) => {
      log.push(`save:${JSON.stringify(changes)}`);
      if (changes.reminderMinutes !== undefined) state.reminderMinutes = changes.reminderMinutes;
      if (changes.briefingTime !== undefined) state.briefingTime = changes.briefingTime;
    },
    google: {
      configured: state.googleConfigured,
      status: async () => state.google,
      run: (event) => googleConnectionCommand(event, googleHandlers),
    },
    notion: {
      configured: state.notionConfigured, managed: state.managed, connected: async () => state.notion,
      disconnect: async () => { log.push('notion-disconnect'); const had = state.notion; state.notion = false; return had; },
      run: (event) => telegramNotionCommand(event, notionHandlers),
    },
    calls: { available: state.callsAvailable, get: async () => state.calls, run: (event) => callCommand(event, callOptions) },
    notes: {
      style: async () => state.noteStyle,
      run: async (event) => {
        const match = event.input.kind === 'text' ? /^\/note-style (verbatim|clean|polished)$/u.exec(event.input.text) : null;
        assert.ok(match, 'the existing /note_style command is what runs');
        log.push(`note-style:${match[1]}`);
        state.noteStyle = match[1] as typeof state.noteStyle;
        return { text: 'Режим заметок' };
      },
    },
    memory: {
      count: async () => state.memories,
      run: async (event) => { log.push(`memory:${event.input.kind === 'decision' ? event.input.data : ''}`); return { text: 'Вот что я помню…' }; },
    },
    access: {
      paidUntil: async () => state.paidUntil, stars: state.stars,
      buy: async (event) => { log.push(`buy:${event.input.kind === 'decision' ? event.input.data : ''}`); return 'invoice-sent'; },
    },
  };
  const run = async (event: ChannelEvent) => {
    const reply = await settingsCommand(event, options);
    assert.notEqual(reply, 'invoice-sent');
    return reply as SettingsReply;
  };
  const buttonFor = (reply: SettingsReply, pattern: RegExp) => {
    const found = reply.buttons?.find(({ text }) => pattern.test(text));
    assert.ok(found, `button ${pattern} in ${reply.buttons?.map(({ text }) => text).join(' | ')}`);
    return found;
  };
  return { state, log, options, run, buttonFor };
}

// ---------- recognising the request ----------

test('/settings and natural phrases in Russian, English and Kazakh open the screen, whole messages only', () => {
  for (const [text, language] of [
    ['/settings', undefined], ['/settings@brain_bot', undefined],
    ['Мои настройки', 'ru'], ['настройки', 'ru'], ['мои настройки?', 'ru'], ['Что у меня подключено?', 'ru'], ['покажи настройки', 'ru'], ['мои подключения и правила', 'ru'],
    ['My settings', 'en'], ['what do I have connected?', 'en'], ["What's connected", 'en'], ['show my settings', 'en'],
    ['Менің баптауларым', 'kk'], ['менде не қосылған?', 'kk'], ['қосылымдарым', 'kk'], ['баптауларымды көрсет', 'kk'],
  ] as const) {
    const request = parseSettingsRequest(text);
    assert.ok(request, text);
    assert.equal(request.language, language, text);
  }
  for (const text of ['поменяй настройки будильника на завтра', 'remind me to check my settings tomorrow', 'что подключено к проекту по физике?',
    '/settingsfoo', '/note мои настройки', 'what is connected to the wifi at the office tonight please tell me']) {
    assert.equal(parseSettingsRequest(text), null, text);
  }
});

test('routing reaches the screen in three languages and ignores groups, forwards and voice', async () => {
  for (const [text, title] of [
    ['мои настройки', 'Мои подключения и правила'],
    ['what do I have connected', 'My connections and rules'],
    ['менің баптауларым', 'Менің қосылымдарым мен ережелерім'],
  ] as const) {
    const { run } = world({ language: undefined });
    const reply = await run(textEvent(text));
    assert.match(reply.text, new RegExp(`^${title}`, 'u'), text);
    assert.equal(reply.edit, undefined, 'typed requests send a new message');
  }
  const { options } = world();
  assert.equal(await settingsCommand(textEvent('/settings', owner, { provenance: 'forwarded' }), options), null);
  assert.equal(await settingsCommand(textEvent('/settings', owner, { chatId: '-100' }), options), null);
  assert.equal(await settingsCommand(textEvent('/settings', owner, { input: { kind: 'voice', fileId: 'f', durationSeconds: 2 } }), options), null);
  assert.equal(await settingsCommand(textEvent('/calls'), options), null);
});

// ---------- rendering ----------

test('nothing connected: every section says so and offers to connect', async () => {
  const { run, buttonFor } = world();
  const reply = await run(textEvent('/settings'));
  assert.match(reply.text, /Google — не подключён/u);
  assert.match(reply.text, /Notion — не подключён/u);
  assert.match(reply.text, /Напоминания — о встречах: выключены; утренняя сводка: выключена/u);
  assert.match(reply.text, /Звонки при пропущенном напоминании — пока недоступны/u);
  assert.match(reply.text, /Память — пока ничего не сохранено/u);
  assert.match(reply.text, /Доступ — по приглашению, без срока/u);
  assert.match(reply.text, /Язык и часовой пояс — русский, Asia\/Almaty/u);
  buttonFor(reply, /Подключить Google/u);
  buttonFor(reply, /Подключить Notion/u);
  buttonFor(reply, /Напоминать за 15 мин/u);
  buttonFor(reply, /Утренняя сводка в 08:30/u);
  assert.ok(!reply.buttons?.some(({ text }) => /Отключить|Удалить|звонк|помните|Продлить/iu.test(text)), 'nothing to disconnect, delete or renew');
  for (const { data } of reply.buttons ?? []) assert.ok(Buffer.byteLength(data) <= 64, data);
});

test('everything connected: statuses, details and the matching buttons', async () => {
  const { run, buttonFor } = world({
    google: { connectedAt: new Date('2026-12-07T10:00:00Z'), reconnectRequired: false }, notion: true, callsAvailable: true,
    calls: { phone, callByDefault: true, delayMinutes: 30 }, memories: 7, paidUntil: new Date('2027-01-07T10:00:00Z'),
    stars: { price: 150, periodDays: 30 }, reminderMinutes: 15, briefingTime: '08:30',
  });
  const reply = await run(textEvent('/settings'));
  assert.match(reply.text, /Google — подключён: задачи кладу в Tasks, встречи в Calendar, копии заметок в Docs\. Доступ действует до 14 декабря 2026/u);
  assert.doesNotMatch(reply.text, /Доступ к Google скоро закончится/u, 'six days left is not yet the last two');
  assert.match(reply.text, /Notion — подключён\./u);
  assert.match(reply.text, /за 15 мин\.; утренняя сводка: в 08:30/u);
  assert.match(reply.text, /включены: позвоню, если не нажмёте «Прочитано» в течение 30 мин\.; подтверждённый номер …67\./u);
  assert.match(reply.text, /помню о вас 7 вещей/u);
  assert.match(reply.text, /оплачен до 7 января 2027\. Можно продлить за 150 ⭐/u);
  for (const pattern of [/Переподключить Google/u, /Отключить Google/u, /Отключить Notion/u, /Выключить напоминания о встречах/u,
    /Выключить утреннюю сводку/u, /Выключить звонки/u, /✓ Звонить через 30 мин/u, /Звонить через 15 мин/u, /Удалить мой номер/u,
    /Показать, что вы помните/u, /Продлить доступ — 150 ⭐/u]) buttonFor(reply, pattern);
  assert.doesNotMatch(reply.text, /Подключить/u);
});

test('masking: only the last two digits of a phone number appear and no token, email or number leaks', async () => {
  const { run } = world({ callsAvailable: true, calls: { phone, callByDefault: true, delayMinutes: 15 },
    google: { connectedAt: now, reconnectRequired: false } });
  const reply = await run(textEvent('/settings'));
  const everything = `${reply.text}\n${reply.buttons?.map(({ text, data }) => `${text} ${data}`).join('\n')}`;
  assert.match(everything, /…67/u);
  assert.doesNotMatch(everything, /7700|1234|567\b|\+7|@|token|секрет/iu);
  assert.doesNotMatch(everything, /4242/u, 'the sender id is not in the buttons');
});

test('Stars on and off: the renew button appears only for a paid pass while payments are enabled', async () => {
  const paidUntil = new Date('2027-01-07T10:00:00Z');
  const withStars = await world({ paidUntil, stars: { price: 150, periodDays: 30 } }).run(textEvent('/settings'));
  assert.match(withStars.text, /Можно продлить за 150 ⭐ \(30 дн\. добавятся/u);
  assert.ok(withStars.buttons?.some(({ text }) => text === 'Продлить доступ — 150 ⭐'));
  const withoutStars = await world({ paidUntil }).run(textEvent('/settings'));
  assert.match(withoutStars.text, /Доступ — оплачен до 7 января 2027\./u);
  assert.doesNotMatch(withoutStars.text, /⭐/u);
  assert.ok(!withoutStars.buttons?.some(({ text }) => /Продлить/u.test(text)));
  const invited = await world({ stars: { price: 150, periodDays: 30 } }).run(textEvent('/settings'));
  assert.match(invited.text, /по приглашению, без срока/u);
  assert.ok(!invited.buttons?.some(({ text }) => /Продлить/u.test(text)), 'an open invitation has nothing to pay for');
});

test('calls on and off, the not-available notice and the delay presets', async () => {
  const unavailable = await world().run(textEvent('/settings'));
  assert.match(unavailable.text, /Звонки при пропущенном напоминании — пока недоступны/u);
  assert.ok(!unavailable.buttons?.some(({ data }) => /^st:(?:c[01]|d\d+|pd):/u.test(data)));

  const off = await world({ callsAvailable: true }).run(textEvent('/settings'));
  assert.match(off.text, /выключены; номер не подтверждён/u);
  assert.ok(off.buttons?.some(({ text }) => text === 'Включить звонки'));
  assert.deepEqual(off.buttons?.filter(({ text }) => /Звонить через/u.test(text)).map(({ text }) => text),
    ['✓ Звонить через 15 мин.', 'Звонить через 30 мин.', 'Звонить через 60 мин.']);
  assert.ok(!off.buttons?.some(({ text }) => /Удалить мой номер/u.test(text)), 'no number, nothing to remove');

  const on = await world({ callsAvailable: true, calls: { phone, callByDefault: true, delayMinutes: 60 } }).run(textEvent('/settings'));
  assert.match(on.text, /включены: позвоню, если не нажмёте «Прочитано» в течение 60 мин\./u);
  assert.ok(on.buttons?.some(({ text }) => text === '✓ Звонить через 60 мин.'));
});

test('English and Kazakh screens carry the same sections', async () => {
  const english = await world({ language: 'en', callsAvailable: true, notion: true, memories: 1 }).run(textEvent('/settings'));
  for (const pattern of [/^My connections and rules/u, /Google — not connected/u, /Notion — connected\./u, /Reminders — meetings: off; morning briefing: off/u,
    /Calls for missed reminders — off; no verified number/u, /Memory — I remember 1 thing about you/u, /Access — by invitation/u,
    /Language and time zone — English, Asia\/Almaty/u]) assert.match(english.text, pattern);
  const kazakh = await world({ language: 'kk', callsAvailable: true, notion: true, memories: 3 }).run(textEvent('/settings'));
  for (const pattern of [/^Менің қосылымдарым мен ережелерім/u, /Google — қосылмаған/u, /Notion — қосулы\./u, /Еске салғыштар — кездесулер: өшірулі/u,
    /қоңыраулар — өшірулі; расталған нөмір жоқ/u, /сіз туралы 3 дерек/u, /Қолжетімділік — шақыру бойынша/u, /Тіл және уақыт белдеуі — қазақша/u]) {
    assert.match(kazakh.text, pattern);
  }
});

test('Google access in Testing mode: the end date, a gentle hint inside two days, and a reconnect when it is gone', async () => {
  const connected = (daysAgo: number, extra: Partial<Parameters<typeof world>[0]> = {}) =>
    world({ google: { connectedAt: new Date(now.getTime() - daysAgo * 86_400_000), reconnectRequired: false }, ...extra }).run(textEvent('/settings'));
  const fresh = await connected(1);
  assert.match(fresh.text, /Доступ действует до 14 декабря 2026 \(тестовый режим Google\)/u);
  assert.doesNotMatch(fresh.text, /скоро закончится|закончился/u);
  const soon = await connected(5.5);
  assert.match(soon.text, /Доступ к Google скоро закончится\. Переподключите его заранее/u);
  const gone = await connected(8);
  assert.match(gone.text, /Доступ к Google, похоже, закончился/u);
  const production = await connected(6, { testingMode: false });
  assert.doesNotMatch(production.text, /тестовый режим|закончится|закончился/u, 'no 7-day limit once the app is verified');
  const unknown = await world({ google: { reconnectRequired: false } }).run(textEvent('/settings'));
  assert.match(unknown.text, /Google — подключён/u);
  assert.doesNotMatch(unknown.text, /Доступ действует до/u, 'connections from before the column existed have no known end');
  const revoked = await world({ google: { connectedAt: now, reconnectRequired: true } }).run(textEvent('/settings'));
  assert.match(revoked.text, /Google — доступ истёк или отозван\. Переподключите/u);
  assert.ok(revoked.buttons?.some(({ text }) => text === 'Переподключить Google'));
});

test('a server without Google or self-serve Notion says so instead of offering a dead button', async () => {
  const reply = await world({ googleConfigured: false, notionConfigured: false }).run(textEvent('/settings'));
  assert.match(reply.text, /Google — пока недоступен на этом сервере/u);
  assert.match(reply.text, /Notion — самостоятельное подключение на этом сервере недоступно/u);
  assert.ok(!reply.buttons?.some(({ text }) => /Подключить/u.test(text)));
});

// ---------- buttons ----------

test('a button made for one person is refused for anyone else, before anything is read or changed', async () => {
  const mine = world({ google: { connectedAt: now, reconnectRequired: false }, callsAvailable: true });
  const theirs = world({ google: { connectedAt: now, reconnectRequired: false }, callsAvailable: true }, stranger);
  const reply = await mine.run(textEvent('/settings'));
  const disconnect = reply.buttons!.find(({ text }) => text === 'Отключить Google')!;
  const expired = /больше не действует|no longer valid|жұмыс істемейді/u;
  // The stranger's own session verifies the owner's button against the stranger's subject: it never matches.
  const refused = await settingsCommand(press(disconnect.data, stranger), theirs.options) as SettingsReply;
  assert.match(refused.text, expired);
  assert.equal(refused.edit, undefined, 'the owner’s message is not edited by someone else');
  assert.equal(refused.buttons, undefined);
  // The confirmation step cannot be skipped or borrowed either.
  const confirm = await mine.run(press(disconnect.data));
  const yes = confirm.buttons!.find(({ text }) => text === 'Да, выполнить')!;
  const forged = await settingsCommand(press(yes.data, stranger), theirs.options) as SettingsReply;
  assert.match(forged.text, expired);
  assert.deepEqual(theirs.log, [], 'rejected before access is even checked or anything is called');
  assert.ok(theirs.state.google, 'the other account is untouched');
  assert.ok(mine.state.google);
  assert.ok(!mine.log.includes('google-disconnect'));
  // Tags are unguessable and bound to the action, the person and the key.
  assert.equal(verifySettingsButton(disconnect.data.replace(':gd:', ':gD:'), key, subjectOf(owner), now), null);
  assert.equal(verifySettingsButton(disconnect.data, key, subjectOf(owner), now), 'gd');
  assert.equal(verifySettingsButton(disconnect.data, key, subjectOf(stranger), now), null);
  assert.equal(verifySettingsButton(disconnect.data, Buffer.alloc(32, 1), subjectOf(owner), now), null);
  assert.equal(verifySettingsButton('st:gd:AAAAAAAAAAAAAAAA', key, subjectOf(owner), now), null);
  assert.equal(verifySettingsButton('st:zz:AAAAAAAAAAAAAAAA', key, subjectOf(owner), now), null);
  // A button pressed outside a private chat never works, even for its owner.
  assert.match(((await settingsCommand(press(disconnect.data, owner, { chatId: '-100' }), mine.options)) as SettingsReply).text, expired);
  assert.ok(!mine.log.includes('google-disconnect'));
});

test('disconnecting Google asks first, edits the message in place, and the confirmation expires', async () => {
  const { run, log, state, buttonFor } = world({ google: { connectedAt: now, reconnectRequired: false }, notion: true });
  const screen = await run(textEvent('/settings'));
  const ask = await run(press(buttonFor(screen, /Отключить Google/u).data));
  assert.equal(ask.edit, true);
  assert.match(ask.text, /^Отключить Google\? Я перестану видеть календарь и задачи/u);
  assert.match(ask.text, /останется на месте/u);
  assert.deepEqual(ask.buttons?.map(({ text }) => text), ['Да, выполнить', 'Отмена']);
  assert.ok(state.google, 'asking does not disconnect');
  assert.ok(!log.includes('google-disconnect'));

  const cancelled = await run(press(buttonFor(ask, /Отмена/u).data));
  assert.equal(cancelled.edit, true);
  assert.match(cancelled.text, /^Мои подключения и правила/u);
  assert.ok(state.google);

  // The confirmation button stops working after 10–20 minutes.
  const stale = { ...world({ google: { connectedAt: now, reconnectRequired: false } }) };
  const staleAsk = await stale.run(press(stale.buttonFor(await stale.run(textEvent('/settings')), /Отключить Google/u).data));
  const later = new Date(now.getTime() + 21 * 60_000);
  assert.equal(verifySettingsButton(staleAsk.buttons![0]!.data, key, subjectOf(owner), later), null);
  assert.equal(verifySettingsButton(staleAsk.buttons![0]!.data, key, subjectOf(owner), new Date(now.getTime() + 9 * 60_000)), 'gD');

  const done = await run(press(ask.buttons![0]!.data));
  assert.equal(done.edit, true);
  assert.equal(state.google, null);
  assert.ok(log.includes('google-disconnect'));
  assert.match(done.text, /^Мои подключения и правила\n\nGoogle отключён\. Ваши записи остаются в Google\./u);
  assert.match(done.text, /Google — не подключён/u);
  assert.ok(done.buttons?.some(({ text }) => text === 'Подключить Google'));
  // A second press of the same confirmation says it was already done.
  assert.match((await run(press(ask.buttons![0]!.data))).text, /Google и так не был подключён/u);
});

test('disconnecting Notion and removing the phone number need a confirmation too; an owner-managed Notion cannot be disconnected', async () => {
  const w = world({ notion: true, callsAvailable: true, calls: { phone, callByDefault: true, delayMinutes: 15 } });
  const screen = await w.run(textEvent('/settings'));
  const askNotion = await w.run(press(w.buttonFor(screen, /Отключить Notion/u).data));
  assert.match(askNotion.text, /^Отключить Notion\?/u);
  assert.equal(w.state.notion, true);
  const notionDone = await w.run(press(askNotion.buttons![0]!.data));
  assert.equal(w.state.notion, false);
  assert.match(notionDone.text, /Notion отключён\. Ваши страницы остаются в Notion\./u);
  assert.ok(notionDone.buttons?.some(({ text }) => text === 'Подключить Notion'));

  const askNumber = await w.run(press(w.buttonFor(notionDone, /Удалить мой номер/u).data));
  assert.match(askNumber.text, /^Удалить номер …67\? Звонки тоже выключатся\./u);
  assert.doesNotMatch(askNumber.text, /7700123/u);
  assert.equal(w.state.calls.phone, phone, 'asking does not delete');
  const numberDone = await w.run(press(askNumber.buttons![0]!.data));
  assert.equal(w.state.calls.phone, undefined);
  assert.equal(w.state.calls.callByDefault, false);
  assert.match(numberDone.text, /Номер удалён, звонки выключены\./u);
  assert.match(numberDone.text, /выключены; номер не подтверждён/u);

  const managed = world({ notion: true, managed: true });
  const managedScreen = await managed.run(textEvent('/settings'));
  assert.match(managedScreen.text, /Notion — подключён \(настроил владелец\)/u);
  assert.ok(!managedScreen.buttons?.some(({ text }) => /Отключить Notion/u.test(text)));
});

test('toggling calls updates the same message in place, reusing the /calls handler', async () => {
  const w = world({ callsAvailable: true, calls: { phone, callByDefault: false, delayMinutes: 15 } });
  const screen = await w.run(textEvent('/settings'));
  const turnedOn = await w.run(press(w.buttonFor(screen, /Включить звонки/u).data));
  assert.equal(turnedOn.edit, true);
  assert.equal(w.state.calls.callByDefault, true);
  assert.match(turnedOn.text, /Готово\. Если не нажмёте «Прочитано» в течение 15 мин\., я позвоню\./u);
  assert.match(turnedOn.text, /включены: позвоню/u);
  assert.equal(turnedOn.followUp, undefined);
  assert.ok(turnedOn.buttons?.some(({ text }) => text === 'Выключить звонки'));

  const delay = await w.run(press(w.buttonFor(turnedOn, /Звонить через 60/u).data));
  assert.equal(w.state.calls.delayMinutes, 60);
  assert.match(delay.text, /Хорошо, буду ждать 60 мин\. перед звонком\./u);
  assert.ok(delay.buttons?.some(({ text }) => text === '✓ Звонить через 60 мин.'));

  const turnedOff = await w.run(press(w.buttonFor(delay, /Выключить звонки/u).data));
  assert.equal(w.state.calls.callByDefault, false);
  assert.match(turnedOff.text, /Хорошо, звонить не буду\./u);
  assert.match(turnedOff.text, /выключены; подтверждённый номер …67/u);
});

test('switching calls on without a verified number also asks for the contact', async () => {
  const w = world({ callsAvailable: true });
  const reply = await w.run(press(w.buttonFor(await w.run(textEvent('/settings')), /Включить звонки/u).data));
  assert.equal(reply.edit, true);
  assert.equal(w.state.calls.callByDefault, true);
  assert.deepEqual(reply.followUp?.contactRequest, { button: 'Поделиться номером' });
  assert.match(reply.followUp?.text ?? '', /нужен ваш собственный номер/u);
  assert.match(reply.text, /номер не подтверждён/u);
});

test('reminder and briefing toggles change the profile and the screen', async () => {
  const w = world({ reminderMinutes: 15, briefingTime: null });
  const screen = await w.run(textEvent('/settings'));
  const off = await w.run(press(w.buttonFor(screen, /Выключить напоминания о встречах/u).data));
  assert.equal(w.state.reminderMinutes, null);
  assert.match(off.text, /Напоминания о встречах выключены\./u);
  assert.match(off.text, /о встречах: выключены/u);
  const briefing = await w.run(press(w.buttonFor(off, /Утренняя сводка в 08:30/u).data));
  assert.equal(w.state.briefingTime, '08:30');
  assert.match(briefing.text, /Буду присылать утреннюю сводку в 08:30\./u);
  assert.match(briefing.text, /утренняя сводка: в 08:30/u);
  assert.ok(briefing.buttons?.some(({ text }) => text === 'Выключить утреннюю сводку'));
  assert.deepEqual(w.log.filter((entry) => entry.startsWith('save:')), ['save:{"reminderMinutes":null}', 'save:{"briefingTime":"08:30"}']);
});

test('connect buttons reuse /google, /connect, the memory list and the Stars invoice', async () => {
  const w = world({ memories: 2, paidUntil: new Date('2027-01-07T10:00:00Z'), stars: { price: 150, periodDays: 30 } });
  const screen = await w.run(textEvent('/settings'));
  const google = await w.run(press(w.buttonFor(screen, /Подключить Google/u).data));
  assert.equal(google.edit, undefined, 'the authorization link goes out as its own message');
  assert.doesNotMatch(google.text, /https?:/u);
  assert.equal(google.links?.length, 1);
  assert.match(google.links![0]!.url, /^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?/u);
  assert.equal(google.text.slice(google.links![0]!.offset, google.links![0]!.offset + google.links![0]!.length), 'Подключить Google');
  const notion = await w.run(press(w.buttonFor(screen, /Подключить Notion/u).data));
  assert.doesNotMatch(notion.text, /https?:/u);
  assert.equal(notion.links?.length, 1);
  assert.equal(notion.links![0]!.url, 'https://api.notion.com/v1/oauth/authorize?client_id=fixture');
  assert.equal(notion.text.slice(notion.links![0]!.offset, notion.links![0]!.offset + notion.links![0]!.length), 'Connect Notion');
  assert.equal((await w.run(press(w.buttonFor(screen, /Показать, что вы помните/u).data))).text, 'Вот что я помню…');
  assert.equal(await settingsCommand(press(w.buttonFor(screen, /Продлить доступ/u).data), w.options), 'invoice-sent');
  assert.deepEqual(w.log.filter((entry) => /^(?:memory|buy):/u.test(entry)), ['memory:um:p:ru', 'buy:pay:buy']);
});

test('access is checked first: an inactive owner changes nothing', async () => {
  const w = world({ inactive: true, google: { connectedAt: now, reconnectRequired: false } });
  await assert.rejects(settingsCommand(textEvent('/settings'), w.options), /inactive/u);
  const active = world({ google: { connectedAt: now, reconnectRequired: false } });
  const ask = await active.run(press(active.buttonFor(await active.run(textEvent('/settings')), /Отключить Google/u).data));
  w.state.google = active.state.google;
  await assert.rejects(settingsCommand(press(ask.buttons![0]!.data), w.options), /inactive/u);
  assert.ok(w.state.google);
  assert.ok(!w.log.includes('google-disconnect'));
});

// ---------- Telegram plumbing ----------

test('a pressed button carries its message id, and forwarded settings buttons are ignored', () => {
  const callback = (extra: object = {}) => ({ update_id: 5, callback_query: { id: 'cb1', from: { id: 4242 }, data: 'st:c1:abcdefghijklmnop',
    message: { message_id: 321, chat: { id: 4242, type: 'private' }, ...extra } } });
  const parsed = parseTelegramUpdate(callback(), 'bot');
  assert.equal(parsed?.callbackMessageId, 321);
  assert.equal(parsed?.input.kind, 'decision');
  assert.equal(parseTelegramUpdate(callback({ forward_origin: { type: 'user' } }), 'bot'), null);
});

test('editing a message calls editMessageText for the same private chat with the new buttons', async () => {
  const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
  const bot = new TelegramBot('123:abc', async (url, init) => {
    sent.push({ url: String(url), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    return Response.json({ ok: true, result: true });
  });
  await bot.editText('4242', 321, 'Новый текст', [{ text: 'Отмена', data: 'st:h:abcdefghijklmnop' }]);
  assert.match(sent[0]!.url, /\/bot123:abc\/editMessageText$/u);
  assert.equal(sent[0]!.body.chat_id, '4242');
  assert.equal(sent[0]!.body.message_id, 321);
  assert.equal(sent[0]!.body.text, 'Новый текст');
  assert.deepEqual((sent[0]!.body.reply_markup as { inline_keyboard: unknown[] }).inline_keyboard, [[{ text: 'Отмена', callback_data: 'st:h:abcdefghijklmnop' }]]);
  await bot.editText('4242', 321, 'Без кнопок');
  assert.deepEqual(sent[1]!.body.reply_markup, { inline_keyboard: [] });
  await assert.rejects(bot.editText('-100', 321, 'x'), /private recipient/u);
  await assert.rejects(bot.editText('4242', 0, 'x'), /Invalid Telegram message/u);
});

// ---------- Google connection status (database) ----------

const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;
if (nativeUrl) {
  test('Google status reports the consent time and a refresh token that Google already rejected', async () => {
    const schema = `test_settings_${randomUUID().replaceAll('-', '')}`;
    const ownerPool = new pg.Pool({ connectionString: nativeUrl });
    const pool = new pg.Pool({ connectionString: nativeUrl, options: `-c search_path=${schema}` });
    const identity = { provider: 'telegram' as const, accountId: 'bot1', senderId: '81111' };
    let clock = Date.now();
    let revoked = false;
    const request: typeof fetch = async (_input, init) => {
      const form = new URLSearchParams(String(init?.body));
      if (form.get('grant_type') === 'refresh_token' && revoked) return Response.json({ error: 'invalid_grant' }, { status: 400 });
      return Response.json({ access_token: 'example_access', refresh_token: 'example_refresh', expires_in: 3600, token_type: 'Bearer',
        scope: 'https://www.googleapis.com/auth/calendar.events.owned https://www.googleapis.com/auth/tasks https://www.googleapis.com/auth/drive.file' });
    };
    const app = new GoogleOnboarding(pool, Buffer.alloc(32, 19), { clientId: 'test.apps.googleusercontent.com', clientSecret: 'dummySecret',
      redirectUri: 'http://127.0.0.1:3000/oauth/google/callback' }, request, () => clock);
    try {
      await ownerPool.query(`CREATE SCHEMA ${schema}`);
      await pool.query(await readFile(new URL('../../migrations/017_google_workspace.sql', import.meta.url), 'utf8'));
      await pool.query(await readFile(new URL('../../migrations/050_google_connected_at.sql', import.meta.url), 'utf8'));
      assert.equal(await app.status(identity), null, 'nothing connected');
      const start = await app.begin(identity);
      assert.equal(start.kind, 'authorize');
      const state = new URL((start as { url: string }).url).searchParams.get('state')!;
      const before = Date.now();
      const linked = await app.complete({ state, code: 'code-1' }, async () => true);
      await app.confirm(identity, linked.confirmationCode);
      const connected = await app.status(identity);
      assert.equal(connected?.reconnectRequired, false);
      assert.ok(connected?.connectedAt && connected.connectedAt.getTime() >= before - 5_000 && connected.connectedAt.getTime() <= Date.now() + 5_000);
      assert.equal(await app.status({ ...identity, senderId: '81112' }), null, 'another person has no connection');
      // Google rejects the refresh token once the access token has run out.
      revoked = true;
      clock += 2 * 3_600_000;
      assert.equal((await app.begin(identity)).kind, 'authorize');
      assert.equal((await app.status(identity))?.reconnectRequired, true);
      // A row that predates the column has no known consent time.
      await pool.query('UPDATE google_connections SET connected_at = NULL');
      assert.equal((await app.status(identity))?.connectedAt, undefined);
    } finally {
      await ownerPool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await Promise.all([pool.end(), ownerPool.end()]);
    }
  });
}

test('the notes line shows the style, its buttons reuse /note-style and the old /settings pointers are kept', async () => {
  const w = world({ noteStyle: 'clean' });
  const screen = await w.run(textEvent('/settings'));
  assert.match(screen.text, /Заметки — режим: чистка \(без слов-паразитов\)\./u);
  assert.ok(screen.buttons?.some(({ text }) => text === '✓ Заметки: чистка'));
  for (const pointer of ['/reminders', '/meet', '/reminder 15', '/briefing 08:30', '/timezone Asia/Almaty', '/language ru', '/note_style']) {
    assert.ok(screen.text.includes(pointer), pointer);
  }
  const changed = await w.run(press(w.buttonFor(screen, /Заметки: дословно/u).data));
  assert.equal(changed.edit, true);
  assert.equal(w.state.noteStyle, 'verbatim');
  assert.match(changed.text, /Режим заметок: verbatim\./u);
  assert.ok(changed.buttons?.some(({ text }) => text === '✓ Заметки: дословно'));
  const english = await world({ language: 'en', noteStyle: 'polished' }).run(textEvent('/settings'));
  assert.match(english.text, /Notes — style: polished \(clearer and structured\)/u);
  const kazakh = await world({ language: 'kk' }).run(textEvent('/settings'));
  assert.match(kazakh.text, /Жазбалар — режим: тазалау/u);
  const other = world({}, stranger);
  assert.match(((await settingsCommand(press(w.buttonFor(screen, /Заметки: дословно/u).data, stranger), other.options)) as SettingsReply).text, /больше не действует|no longer valid/u);
  assert.deepEqual(other.log, []);
});
