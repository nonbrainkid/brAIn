/**
 * Telegram side of the voice agent (docs/VOICE.md), run by the worker:
 * - /call_me and «позвони мне»: brAIn calls the owner's VERIFIED number (request_contact) for a spoken conversation;
 * - /call_to and «позвони в … +7… и узнай …»: a card with the masked number, the goal and the exact opening; nothing is
 *   dialled until the owner presses a button (1 hour);
 * - the buttons of a screened call: call back (a new card), block, unblock, ignore;
 * - the Telegram summary after every call.
 * Each part does nothing while its flag is off, so ordinary routing continues unchanged.
 */
import { randomInt } from 'node:crypto';
import type { AgentReply } from './agent.js';
import type { VoiceCallPlan } from './agent-contracts.js';
import type { ChannelEvent } from './channels.js';
import type { VoiceAgentSettings } from './config.js';
import { checkThirdPartyNumber, disclosureLine, goalQuestion, maskNumber, numberTypedIn, parseVoiceRequest, screeningSummary,
  textLanguage, thirdPartyCallAllowedAt, thirdPartyHours, validSpokenName, type NumberDenial, type RequestLanguage } from './voice-rules.js';
import { voiceRequestId, type ScreeningBrief, type ThirdPartyBrief, type VoiceCaps, type VoiceOwner, type VoiceSession,
  type VoiceSessionStore } from './voice-session-store.js';
import { speakable, type VoiceCallStarter, type VoiceLanguage } from './voice-twilio.js';

type CopyLanguage = 'ru' | 'en';
type Button = { text: string; data: string };

const copy = {
  ru: {
    needNumber: 'Чтобы позвонить, мне нужен ваш подтверждённый номер. Нажмите кнопку ниже и поделитесь контактом — чужой номер я не приму.',
    shareButton: 'Поделиться номером',
    calling: (masked: string, minutes: number) => `Звоню на ваш подтверждённый номер ${masked}. Разговор до ${minutes} мин. Всё, что меняет данные, подтверждайте голосом («да»), итог пришлю сюда.`,
    callCode: (code: string) => `Код для звонка: ${code}. Когда я позвоню, назовите его или наберите на клавиатуре телефона (действует 10 минут, один раз). Пока код не назван, я ничего не читаю и не делаю. Никому его не сообщайте.`,
    dailyCap: 'Лимит звонков на сегодня исчерпан. Попробуйте завтра.',
    minutesCap: 'Достигнут общий лимит минут звонков brAIn. Звонки снова станут доступны позже.',
    duplicate: 'По этому запросу уже звоню.',
    placeFailed: 'Не получилось позвонить. Попробуйте позже.',
    unavailable: 'Звонки сейчас недоступны.',
    thirdUsage: 'Напишите так: /call_to +7 701 123 45 67 узнай, свободен ли зал на 14 декабря на 30 человек и сколько стоит. Можно добавить «язык: en».',
    denied: (reason: NumberDenial, prefixes: string) => ({
      invalid: 'Не получилось прочитать номер. Напишите его полностью, например +7 701 123 45 67.',
      emergency: 'Экстренные и служебные номера (112, 101–104 и другие короткие) brAIn не набирает. Если нужна помощь — звоните сами.',
      short: 'Короткие и неполные номера brAIn не набирает. Нужен полный номер с кодом страны.',
      premium: 'Платные номера (8-801…8-809 и подобные) brAIn не набирает.',
      country: `Звоню только на номера с кодом ${prefixes}.`,
      'own-line': 'Это номер самого brAIn.',
    })[reason],
    typedOnly: 'Номер для звонка напишите текстом в этом же сообщении: из голосового, истории или заметок я его не беру.',
    needName: 'Как вас представить собеседнику? Отправьте /voice_name и имя, например: /voice_name Егор. Потом повторите запрос.',
    badName: 'Имя — только буквы, пробел или дефис, до 30 символов.',
    nameSaved: (name: string) => `Буду представлять вас так: «${name}».`,
    nameShow: (name: string | null) => name ? `Представляю вас так: «${name}». Изменить: /voice_name Имя. Удалить: /voice_name -`
      : 'Имя для звонков не задано. Задать: /voice_name Имя.',
    nameDeleted: 'Имя для звонков удалено.',
    kazakhGoal: 'Голос звонка — русский или английский: казахского голоса у телефонии пока нет. Напишите, что узнать, по-русски.',
    languageMismatch: 'Напишите, что узнать, на том языке, на котором говорить с собеседником (русский или английский).',
    badGoal: 'Не понял, что узнать. Пример: «узнай, свободен ли зал на 14 декабря на 30 человек и сколько стоит».',
    hours: `Организациям звоню только с ${String(thirdPartyHours.start).padStart(2, '0')}:00 до ${thirdPartyHours.end}:00 по вашему времени. Повторите запрос позже.`,
    card: (options: { masked: string; callee?: string; goal: string; opening: string; minutes: number; turns: number; kazakh: boolean }) => [
      `Позвонить${options.callee ? ` (${options.callee})` : ''} на ${options.masked}?`,
      `Цель: ${options.goal}`,
      `Скажу: «${options.opening}»`,
      'Могу: задавать вопросы, узнавать цену, даты, наличие мест.',
      'Не могу: соглашаться, бронировать, платить, сообщать ваш номер, адрес, почту и другие личные данные.',
      `До ${options.minutes} мин. и ${options.turns} реплик, только с ${String(thirdPartyHours.start).padStart(2, '0')}:00 до ${thirdPartyHours.end}:00. Итог пришлю сюда со слов собеседника; расшифровку — только если выберете «Позвонить + расшифровка».`,
      ...(options.kazakh ? ['Казахского голоса нет: разговор будет на русском.'] : []),
      'Кнопка действует 1 час.',
    ].join('\n'),
    callButton: '📞 Позвонить',
    transcriptButton: '📞 Позвонить + расшифровка',
    cancelButton: 'Отмена',
    expired: 'Эта кнопка устарела (действует 1 час). Повторите запрос.',
    used: 'Этот звонок уже запущен или отменён.',
    callingThird: (masked: string) => `Звоню на ${masked}. Итог пришлю сюда.`,
    cancelled: 'Звонок отменён.',
    thirdOff: 'Звонки третьим лицам выключены.',
    blocked: (masked: string) => `Номер ${masked} заблокирован: его звонки на линию brAIn будут сбрасываться.`,
    unblockButton: 'Разблокировать',
    unblocked: (masked: string) => `Номер ${masked} разблокирован.`,
    ignored: 'Хорошо, ничего не делаю.',
    noCaller: 'Номер звонившего скрыт: перезвонить или заблокировать нельзя.',
    callbackOff: (number: string) => `Звонки третьим лицам выключены. Перезвоните сами: ${number}`,
    callbackGoal: (purpose?: string) => purpose ? `перезвонить и уточнить по поводу: ${purpose}` : 'перезвонить и узнать, по какому вопросу звонили',
    callbackQuestion: (purpose?: string) => purpose ? `Вы недавно звонили по поводу: ${purpose}. Подскажите, пожалуйста, подробности?`
      : 'Вы недавно звонили на этот номер. Подскажите, пожалуйста, по какому вопросу?',
    blockedList: (numbers: string[]) => numbers.length ? `Заблокированные номера:\n${numbers.map((number) => `• ${maskNumber(number)}`).join('\n')}\nРазблокировать — кнопкой под сообщением о звонке.`
      : 'Заблокированных номеров нет.',
  },
  en: {
    needNumber: 'To call you I need your verified number. Tap the button below to share your contact — I only accept your own.',
    shareButton: 'Share my number',
    calling: (masked: string, minutes: number) => `Calling your verified number ${masked}. The call lasts up to ${minutes} min. Confirm any change by saying “yes”; I’ll send a summary here.`,
    callCode: (code: string) => `Call code: ${code}. When I call, say it or key it in on the phone keypad (valid for 10 minutes, once). Until the code is given I read and do nothing. Don’t share it with anyone.`,
    dailyCap: 'Today’s call limit is used up. Try again tomorrow.',
    minutesCap: 'brAIn’s overall call-minute limit is reached. Calls will be available again later.',
    duplicate: 'I’m already calling for this request.',
    placeFailed: 'I couldn’t place the call. Try again later.',
    unavailable: 'Calls are not available right now.',
    thirdUsage: 'Write it like this: /call_to +7 701 123 45 67 ask whether the hall is free on December 14 for 30 people and how much it costs. You can add “language: ru”.',
    denied: (reason: NumberDenial, prefixes: string) => ({
      invalid: 'I couldn’t read the number. Write it in full, for example +7 701 123 45 67.',
      emergency: 'brAIn never dials emergency or service numbers (112, 101–104 and other short numbers). If you need help, call them yourself.',
      short: 'brAIn doesn’t dial short or incomplete numbers. Write the full number with the country code.',
      premium: 'brAIn doesn’t dial premium-rate numbers.',
      country: `I only call numbers starting with ${prefixes}.`,
      'own-line': 'That is brAIn’s own number.',
    })[reason],
    typedOnly: 'Type the number in this same message: I don’t take numbers from voice notes, history or notes.',
    needName: 'How should I introduce you? Send /voice_name and a first name, for example: /voice_name Egor. Then repeat the request.',
    badName: 'A name can only have letters, a space or a hyphen, up to 30 characters.',
    nameSaved: (name: string) => `I’ll introduce you as “${name}”.`,
    nameShow: (name: string | null) => name ? `I introduce you as “${name}”. Change: /voice_name Name. Delete: /voice_name -`
      : 'No name for calls yet. Set one: /voice_name Name.',
    nameDeleted: 'The name for calls is deleted.',
    kazakhGoal: 'Calls speak Russian or English: there is no Kazakh phone voice yet. Write what to ask in Russian or English.',
    languageMismatch: 'Write what to ask in the language I should speak with them (Russian or English).',
    badGoal: 'I didn’t get what to ask. Example: “ask whether the hall is free on December 14 for 30 people and how much it costs”.',
    hours: `I call businesses only between ${String(thirdPartyHours.start).padStart(2, '0')}:00 and ${thirdPartyHours.end}:00 your time. Try again later.`,
    card: (options: { masked: string; callee?: string; goal: string; opening: string; minutes: number; turns: number; kazakh: boolean }) => [
      `Call${options.callee ? ` ${options.callee}` : ''} at ${options.masked}?`,
      `Goal: ${options.goal}`,
      `I’ll say: “${options.opening}”`,
      'I can: ask questions, find out prices, dates and availability.',
      'I can’t: agree, book, pay, or share your number, address, e-mail or other personal data.',
      `Up to ${options.minutes} min and ${options.turns} turns, only between ${String(thirdPartyHours.start).padStart(2, '0')}:00 and ${thirdPartyHours.end}:00. The summary comes here, as the other person said it; the transcript only if you choose “Call + transcript”.`,
      ...(options.kazakh ? ['There is no Kazakh voice: the call will be in Russian.'] : []),
      'The button works for 1 hour.',
    ].join('\n'),
    callButton: '📞 Call',
    transcriptButton: '📞 Call + transcript',
    cancelButton: 'Cancel',
    expired: 'This button has expired (it works for 1 hour). Repeat the request.',
    used: 'This call was already started or cancelled.',
    callingThird: (masked: string) => `Calling ${masked}. I’ll send the summary here.`,
    cancelled: 'Call cancelled.',
    thirdOff: 'Calls to other people are switched off.',
    blocked: (masked: string) => `Number ${masked} is blocked: its calls to the brAIn line will be rejected.`,
    unblockButton: 'Unblock',
    unblocked: (masked: string) => `Number ${masked} is unblocked.`,
    ignored: 'Okay, nothing to do.',
    noCaller: 'The caller’s number is hidden: I can’t call back or block it.',
    callbackOff: (number: string) => `Calls to other people are switched off. Call back yourself: ${number}`,
    callbackGoal: (purpose?: string) => purpose ? `call back about: ${purpose}` : 'call back and ask what the call was about',
    callbackQuestion: (purpose?: string) => purpose ? `You called recently about: ${purpose}. Could you tell me more?`
      : 'You called this number recently. Could you tell me what it was about?',
    blockedList: (numbers: string[]) => numbers.length ? `Blocked numbers:\n${numbers.map((number) => `• ${maskNumber(number)}`).join('\n')}\nUnblock with the button under the call message.`
      : 'No blocked numbers.',
  },
} as const;

function copyLanguage(language: RequestLanguage | undefined): CopyLanguage {
  return language === 'en' ? 'en' : 'ru';
}

export type VoiceCommandStore = Pick<VoiceSessionStore, 'createDraft' | 'takeDraft' | 'cancelDraft' | 'createLive' | 'bindCall'
  | 'failPlacement' | 'session' | 'block' | 'unblock' | 'blocked' | 'name' | 'setName'>;

export interface VoiceCommandOptions {
  /** The inbox key: request ids are derived from it so a retried job never places a second call. */
  key: Buffer;
  subject: string;
  identity: { accountId: string; senderId: string };
  settings: VoiceAgentSettings;
  store: VoiceCommandStore;
  /** The owner's number verified through Telegram's request_contact (contact.user_id === sender). The only number /call_me dials. */
  verifiedNumber(): Promise<string | undefined>;
  starter: VoiceCallStarter | null;
  /** Lease and access check; throws SubscriptionInactiveError for a lapsed owner. Called before anything is dialled. */
  checkAccess(): Promise<void>;
  profile(): Promise<{ language?: RequestLanguage; timezone: string }>;
  now?: () => Date;
}

export interface VoiceCallPlanning {
  run(plan: VoiceCallPlan, context: { authored?: string; audio: boolean; language: RequestLanguage }): Promise<AgentReply>;
}

type Request = { number: string; goal: string; callee?: string; calleeLanguage?: RequestLanguage; name?: string };

const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const draftButton = new RegExp(`^(vc|vt|vx):(${uuid})$`, 'u');
const screeningButton = new RegExp(`^vs:([cbiu]):(${uuid})$`, 'u');

function privateDirect(event: ChannelEvent): boolean {
  return event.provider === 'telegram' && event.provenance === 'direct' && event.chatId === event.senderId && event.channel !== 'voice';
}

function caps(settings: Extract<VoiceAgentSettings, { enabled: true }>, kind: 'live' | 'thirdParty'): VoiceCaps {
  return { dailyCalls: settings[kind].dailyCalls, dailyMinutes: settings.minutes.daily, monthlyMinutes: settings.minutes.monthly };
}

class VoiceRequests {
  readonly #settings: Extract<VoiceAgentSettings, { enabled: true }>;
  readonly #now: () => Date;

  constructor(private readonly event: ChannelEvent, private readonly options: VoiceCommandOptions) {
    if (!options.settings.enabled) throw new Error('The voice agent is disabled');
    this.#settings = options.settings;
    this.#now = options.now ?? (() => new Date());
  }

  async #language(hint?: RequestLanguage): Promise<{ words: (typeof copy)[CopyLanguage]; language: RequestLanguage; timezone: string }> {
    const profile = await this.options.profile();
    const language = profile.language ?? hint ?? this.event.languageHint ?? 'ru';
    return { words: copy[copyLanguage(language)], language, timezone: profile.timezone };
  }

  #owner(language: RequestLanguage, timezone: string): VoiceOwner {
    return { accountId: this.options.identity.accountId, senderId: this.options.identity.senderId, language, timezone };
  }

  #url(path: string): string {
    return `${this.#settings.baseUrl}${path}`;
  }

  async callMe(hint?: RequestLanguage): Promise<AgentReply> {
    await this.options.checkAccess();
    const { words, language, timezone } = await this.#language(hint);
    if (!this.options.starter) return { text: words.unavailable };
    // Only the number proven through request_contact. A number typed in chat is never used for the owner's own call.
    const number = await this.options.verifiedNumber();
    if (!number) return { text: words.needNumber, contactRequest: { button: words.shareButton } };
    const id = voiceRequestId(this.options.key, this.options.subject, this.event.eventId, 'live');
    // Whoever answers the owner's phone must also know this code, which only the owner's Telegram chat has seen.
    const pin = String(randomInt(0, 10_000)).padStart(4, '0');
    const created = await this.options.store.createLive(this.options.subject, this.#owner(language, timezone), { number }, this.#now(),
      this.#settings.live.maxSeconds, caps(this.#settings, 'live'), id, pin);
    if (!created.ok) {
      return { text: created.reason === 'duplicate' ? words.duplicate : created.reason === 'daily-cap' ? words.dailyCap : words.minutesCap };
    }
    await this.options.checkAccess();
    const result = await this.options.starter.startCall({ to: number, url: this.#url(`/voice/live/answer?s=${id}`),
      statusCallback: this.#url(`/voice/status?s=${id}`), timeLimitSeconds: this.#settings.live.maxSeconds });
    if (!result.ok) {
      await this.options.store.failPlacement(id, result.reason, this.#now());
      return { text: words.placeFailed };
    }
    await this.options.store.bindCall(id, result.callSid);
    return { text: `${words.calling(maskNumber(number), Math.ceil(this.#settings.live.maxSeconds / 60))}
${words.callCode(pin)}` };
  }

  /** A card for a call to someone else. Nothing is dialled here. */
  async draft(request: Request, authored: string | undefined, hint?: RequestLanguage, source: ThirdPartyBrief['source'] = 'typed',
    question?: string): Promise<AgentReply> {
    await this.options.checkAccess();
    const { words, language, timezone } = await this.#language(hint);
    const check = checkThirdPartyNumber(request.number, {
      allowedPrefixes: this.#settings.allowedPrefixes, ownLines: [this.#settings.fromNumber, ...this.#settings.screening.lines.keys()] });
    if (!check.ok) return { text: words.denied(check.reason, this.#settings.allowedPrefixes.join(', ')) };
    // The number must be one the owner typed in this very message (or the caller of a screened call).
    if (source === 'typed' && (!authored || !numberTypedIn(check.number, authored))) return { text: words.typedOnly };
    let name: string | null = null;
    if (request.name !== undefined) {
      name = validSpokenName(request.name);
      if (!name) return { text: words.badName };
      await this.options.store.setName(this.options.subject, name);
    }
    name ??= await this.options.store.name(this.options.subject);
    if (!name) return { text: words.needName };
    const goal = speakable(request.goal, 300);
    const goalLanguage = textLanguage(goal);
    if (goalLanguage === 'kk') return { text: words.kazakhGoal };
    const requested = request.calleeLanguage;
    if (requested && requested !== goalLanguage && !(requested === 'kk' && goalLanguage === 'ru')) return { text: words.languageMismatch };
    const calleeLanguage: VoiceLanguage = goalLanguage === 'en' ? 'en' : 'ru';
    const spokenQuestion = question ?? goalQuestion(goal, calleeLanguage);
    if (!spokenQuestion) return { text: words.badGoal };
    if (!thirdPartyCallAllowedAt(this.#now(), timezone)) return { text: words.hours };
    const callee = request.callee ? speakable(request.callee, 80) : undefined;
    const brief: ThirdPartyBrief = { number: check.number, goal, question: spokenQuestion, name, calleeLanguage, source,
      ...(callee ? { callee } : {}) };
    const id = voiceRequestId(this.options.key, this.options.subject, this.event.eventId, `third-party:${source}`);
    await this.options.store.createDraft(this.options.subject, this.#owner(language, timezone), brief, this.#now(),
      this.#settings.thirdParty.maxSeconds, id);
    return {
      text: words.card({ masked: maskNumber(check.number), ...(callee ? { callee } : {}), goal,
        opening: `${disclosureLine(name, calleeLanguage)} ${spokenQuestion}`, minutes: Math.ceil(this.#settings.thirdParty.maxSeconds / 60),
        turns: this.#settings.thirdParty.maxTurns, kazakh: requested === 'kk' }),
      buttons: [{ text: words.callButton, data: `vc:${id}` }, { text: words.transcriptButton, data: `vt:${id}` },
        { text: words.cancelButton, data: `vx:${id}` }],
    };
  }

  /** The owner pressed a card button. This is the only place a third-party call is dialled. */
  async press(action: 'vc' | 'vt' | 'vx', id: string): Promise<AgentReply> {
    await this.options.checkAccess();
    const { words, timezone } = await this.#language();
    if (action === 'vx') return { text: await this.options.store.cancelDraft(this.options.subject, id) ? words.cancelled : words.used };
    if (!this.options.starter) return { text: words.unavailable };
    if (!thirdPartyCallAllowedAt(this.#now(), timezone)) return { text: words.hours };
    const taken = await this.options.store.takeDraft(this.options.subject, id, this.#now(), caps(this.#settings, 'thirdParty'), action === 'vt');
    if (!taken.ok) {
      return { text: taken.reason === 'expired' ? words.expired : taken.reason === 'used' ? words.used
        : taken.reason === 'daily-cap' ? words.dailyCap : words.minutesCap };
    }
    await this.options.checkAccess();
    const result = await this.options.starter.startCall({ to: taken.brief.number, url: this.#url(`/voice/third/answer?s=${id}`),
      statusCallback: this.#url(`/voice/status?s=${id}`), timeLimitSeconds: taken.maxSeconds, machineDetection: true });
    if (!result.ok) {
      await this.options.store.failPlacement(id, result.reason, this.#now());
      return { text: words.placeFailed };
    }
    await this.options.store.bindCall(id, result.callSid);
    return { text: words.callingThird(maskNumber(taken.brief.number)) };
  }

  async screening(action: string, id: string): Promise<AgentReply> {
    await this.options.checkAccess();
    const { words } = await this.#language();
    const session = await this.options.store.session(id);
    if (!session || session.kind !== 'screening' || session.subject !== this.options.subject) return { text: words.expired };
    const caller = (session.brief as ScreeningBrief | null)?.caller ?? null;
    if (action === 'i') return { text: words.ignored };
    if (!caller) return { text: words.noCaller };
    if (action === 'b') {
      await this.options.store.block(this.options.subject, caller);
      return { text: words.blocked(maskNumber(caller)), buttons: [{ text: words.unblockButton, data: `vs:u:${id}` }] };
    }
    if (action === 'u') {
      await this.options.store.unblock(this.options.subject, caller);
      return { text: words.unblocked(maskNumber(caller)) };
    }
    if (!this.#settings.flows.thirdParty) return { text: words.callbackOff(caller) };
    const { purpose } = screeningSummary(session.transcript.filter(({ speaker }) => speaker === 'other').map(({ text }) => text));
    const language = session.owner.language === 'en' ? 'en' : 'ru';
    const lines = copy[language];
    return this.draft({ number: caller, goal: lines.callbackGoal(purpose) }, undefined, session.owner.language, 'screening',
      lines.callbackQuestion(purpose));
  }

  async name(value: string | null, hint?: RequestLanguage): Promise<AgentReply> {
    await this.options.checkAccess();
    const { words } = await this.#language(hint);
    if (value === null) return { text: words.nameShow(await this.options.store.name(this.options.subject)) };
    if (value === '') {
      await this.options.store.setName(this.options.subject, null);
      return { text: words.nameDeleted };
    }
    const name = validSpokenName(value);
    if (!name) return { text: words.badName };
    await this.options.store.setName(this.options.subject, name);
    return { text: words.nameSaved(name) };
  }

  async blockedList(hint?: RequestLanguage): Promise<AgentReply> {
    await this.options.checkAccess();
    const { words } = await this.#language(hint);
    return { text: words.blockedList(await this.options.store.blocked(this.options.subject)) };
  }

  async usage(hint?: RequestLanguage): Promise<AgentReply> {
    await this.options.checkAccess();
    return { text: (await this.#language(hint)).words.thirdUsage };
  }

  async off(): Promise<AgentReply> {
    return { text: (await this.#language()).words.thirdOff };
  }
}

/** Commands, phrases and buttons of the voice agent, or null so ordinary routing continues (always null with every flag off). */
export async function voiceCommand(event: ChannelEvent, options: VoiceCommandOptions): Promise<AgentReply | null> {
  const settings = options.settings;
  if (!settings.enabled || !privateDirect(event)) return null;
  const requests = new VoiceRequests(event, options);
  if (event.input.kind === 'decision') {
    const draft = draftButton.exec(event.input.data);
    if (draft) return settings.flows.thirdParty ? requests.press(draft[1] as 'vc' | 'vt' | 'vx', draft[2]!) : requests.off();
    const screened = screeningButton.exec(event.input.data);
    if (screened && settings.flows.screening) return requests.screening(screened[1]!, screened[2]!);
    return null;
  }
  if (event.input.kind !== 'text') return null;
  const request = parseVoiceRequest(event.input.text);
  if (!request) return null;
  switch (request.kind) {
    case 'call-me':
      return settings.flows.live ? requests.callMe(request.language) : null;
    case 'third-party':
      return settings.flows.thirdParty ? requests.draft(request, event.input.text, request.language) : null;
    case 'third-party-usage':
      return settings.flows.thirdParty ? requests.usage(request.language) : null;
    case 'name':
      return settings.flows.thirdParty ? requests.name(request.name, request.language) : null;
    case 'blocked':
      return settings.flows.screening ? requests.blockedList(request.language) : null;
  }
}

const goalWords = (text: string) => text.normalize('NFKC').toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word.length >= 3);

/** A model-written goal must be the author's own words, mostly: at least 60% of its words appear in the message. */
export function groundedGoal(goal: string, authored: string | undefined): boolean {
  if (!authored) return false;
  const own = new Set(goalWords(authored));
  const words = goalWords(goal);
  return words.length > 0 && words.filter((word) => own.has(word)).length / words.length >= 0.6;
}

/**
 * The planner's voice-call intent (offered only while a flow is on). The plan is only a proposal: the number must be typed
 * in the current text message, the goal must be the author's words, and the same card and button follow.
 */
export function voiceCallPlanning(event: ChannelEvent, options: VoiceCommandOptions): VoiceCallPlanning | undefined {
  const settings = options.settings;
  if (!settings.enabled || (!settings.flows.live && !settings.flows.thirdParty)) return undefined;
  return {
    run: async (plan, context) => {
      const requests = new VoiceRequests(event, options);
      if (plan.mode === 'call-me') {
        return settings.flows.live ? requests.callMe(context.language) : { text: copy[copyLanguage(context.language)].unavailable };
      }
      if (!settings.flows.thirdParty) return requests.off();
      if (context.audio) return { text: copy[copyLanguage(context.language)].typedOnly };
      if (!plan.phone || !plan.goal || !groundedGoal(plan.goal, context.authored)) return requests.usage(context.language);
      return requests.draft({ number: plan.phone, goal: plan.goal, ...(plan.callee ? { callee: plan.callee } : {}),
        ...(plan.calleeLanguage ? { calleeLanguage: plan.calleeLanguage } : {}) }, context.authored, context.language);
    },
  };
}

// ---------- summaries ----------

const summaryCopy = {
  ru: {
    outcome: (outcome: string | null) => ({ completed: 'разговор состоялся', voicemail: 'ответил автоответчик, сообщение не оставлял',
      busy: 'занято', 'no-answer': 'не ответили' } as Record<string, string>)[outcome ?? ''] ?? 'звонок не прошёл',
    live: (minutes: number, turns: number, confirmed: number) => `📞 Разговор с brAIn завершён: ${minutes} мин., ваших реплик: ${turns}, подтверждено голосом: ${confirmed}.${confirmed ? ' Подтверждённые действия — в сообщениях выше, там же кнопки отмены.' : ''}`,
    liveMissed: (outcome: string) => `📞 Не дозвонился до вас: ${outcome}. Повторить: /call_me`,
    livePinFailed: '📞 На звонок brAIn ответили, но код из Telegram не назвали или назвали неверно: звонок завершён. Ничего не читалось и не выполнялось. Если трубку брали не вы, ваш телефон мог попасть к другому человеку.',
    third: (target: string, outcome: string, minutes: number) => `📞 Звонок на ${target}: ${outcome}, ${minutes} мин.`,
    goal: (goal: string) => `Цель: ${goal}`,
    heard: 'Со слов собеседника (не проверено):',
    price: 'Цена', date: 'Дата', availability: 'Свободно', yes: 'да', no: 'нет', conditions: 'Условия',
    nothing: 'Конкретики не прозвучало.',
    noCommitment: 'brAIn ничего не подтверждал, не бронировал и не оплачивал.',
    transcript: 'Расшифровка:', brain: 'brAIn', other: 'Собеседник',
    screened: (who: string, from: string, about: string) => `📞 Звонил(а) ${who} ${from} по поводу: «${about}» (со слов звонившего, не проверено).`,
    unnamed: 'человек, не назвавший имя,', from: (masked: string) => `с ${masked}`, hidden: 'со скрытого номера',
    silent: 'не сказал(а), зачем звонит',
    callback: 'Перезвонить', block: 'Заблокировать номер', ignore: 'Игнорировать',
  },
  en: {
    outcome: (outcome: string | null) => ({ completed: 'the call took place', voicemail: 'an answering machine picked up, no message left',
      busy: 'busy', 'no-answer': 'no answer' } as Record<string, string>)[outcome ?? ''] ?? 'the call did not go through',
    live: (minutes: number, turns: number, confirmed: number) => `📞 Your call with brAIn has ended: ${minutes} min, your turns: ${turns}, confirmed by voice: ${confirmed}.${confirmed ? ' The confirmed actions, with undo buttons, are in the messages above.' : ''}`,
    liveMissed: (outcome: string) => `📞 I couldn’t reach you: ${outcome}. Try again: /call_me`,
    livePinFailed: '📞 Someone answered the brAIn call but did not give the code from Telegram, or gave a wrong one: the call was ended. Nothing was read and nothing was done. If it was not you who picked up, your phone may be in someone else’s hands.',
    third: (target: string, outcome: string, minutes: number) => `📞 Call to ${target}: ${outcome}, ${minutes} min.`,
    goal: (goal: string) => `Goal: ${goal}`,
    heard: 'As the other person said (not verified):',
    price: 'Price', date: 'Date', availability: 'Available', yes: 'yes', no: 'no', conditions: 'Conditions',
    nothing: 'Nothing specific was said.',
    noCommitment: 'brAIn did not confirm, book or pay for anything.',
    transcript: 'Transcript:', brain: 'brAIn', other: 'Other person',
    screened: (who: string, from: string, about: string) => `📞 ${who} called ${from} about: “${about}” (as the caller said, not verified).`,
    unnamed: 'Someone who gave no name', from: (masked: string) => `from ${masked}`, hidden: 'from a hidden number',
    silent: 'they did not say why they called',
    callback: 'Call back', block: 'Block number', ignore: 'Ignore',
  },
} as const;

/** The Telegram message after a call. Other people's words are quoted as theirs and never treated as instructions. */
export function voiceSummary(session: VoiceSession): { text: string; buttons: Button[] } {
  const language = session.owner.language === 'en' ? 'en' : 'ru';
  const words = summaryCopy[language];
  const minutes = Math.ceil((session.durationSeconds ?? 0) / 60);
  const outcome = words.outcome(session.outcome);
  const reached = session.outcome === 'completed' && session.answeredAt !== null;
  if (session.kind === 'live') {
    // Answered but the code never came: whoever picked up got nothing, and the owner should know.
    if (session.outcome === 'pin-failed' || (session.answeredAt !== null && !session.pinAccepted)) return { text: words.livePinFailed, buttons: [] };
    return { text: reached ? words.live(minutes, session.turns, session.confirmedActions) : words.liveMissed(outcome), buttons: [] };
  }
  const others = session.transcript.filter(({ speaker }) => speaker === 'other').map(({ text }) => text);
  if (session.kind === 'screening') {
    const brief = session.brief as ScreeningBrief | null;
    const summary = screeningSummary(others);
    const about = speakable(summary.purpose ?? summary.said, 200) || words.silent;
    const caller = brief?.caller ?? null;
    const buttons: Button[] = caller
      ? [{ text: words.callback, data: `vs:c:${session.id}` }, { text: words.block, data: `vs:b:${session.id}` }, { text: words.ignore, data: `vs:i:${session.id}` }]
      : [{ text: words.ignore, data: `vs:i:${session.id}` }];
    return { text: words.screened(summary.name ?? words.unnamed, caller ? words.from(maskNumber(caller)) : words.hidden, about), buttons };
  }
  const brief = session.brief as ThirdPartyBrief | null;
  const target = brief ? `${brief.callee ? `${brief.callee}, ` : ''}${maskNumber(brief.number)}` : '—';
  const lines = [words.third(target, outcome, minutes)];
  if (brief) lines.push(words.goal(brief.goal));
  if (reached) {
    const facts = [
      session.facts.price ? `• ${words.price}: ${session.facts.price}` : null,
      session.facts.date ? `• ${words.date}: ${session.facts.date}` : null,
      session.facts.availability ? `• ${words.availability}: ${session.facts.availability === 'available' ? words.yes : words.no}` : null,
      session.facts.conditions ? `• ${words.conditions}: ${session.facts.conditions}` : null,
    ].filter((line): line is string => line !== null);
    lines.push(...(facts.length ? [words.heard, ...facts] : [words.nothing]));
  }
  lines.push(words.noCommitment);
  if (session.transcriptOptIn && session.transcript.length) {
    lines.push('', words.transcript, ...session.transcript.map(({ speaker, text }) => `— ${speaker === 'brain' ? words.brain : words.other}: ${text}`));
  }
  const text = lines.join('\n');
  return { text: text.length > 3900 ? `${text.slice(0, 3899)}…` : text, buttons: [] };
}

/** Sends the summary of every finished call once. Returns how many were sent. */
export async function sendVoiceSummaries(options: {
  store: Pick<VoiceSessionStore, 'unsummarized' | 'summarized'>;
  send(chatId: string, text: string, buttons: readonly Button[]): Promise<void>;
  /** True when a delivery error will never succeed (blocked bot, bad chat): the summary is then dropped. */
  permanent(error: unknown): boolean;
  now?: () => Date;
}): Promise<number> {
  const now = options.now ?? (() => new Date());
  let sent = 0;
  for (const session of await options.store.unsummarized(now())) {
    const summary = voiceSummary(session);
    try {
      await options.send(session.owner.senderId, summary.text, summary.buttons);
      sent += 1;
    } catch (error) {
      if (!options.permanent(error)) continue;
    }
    await options.store.summarized(session.id, now());
  }
  return sent;
}
