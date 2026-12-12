import { tap } from './commands.js';
import { z } from 'zod';
import type { AgentReply } from './agent.js';
import { agentMessages } from './agent-messages.js';
import { groupAvailabilityArguments, groupCalendarAvailabilityIntent, groupGuestCountAnswer,
  missingGroupGuestCountWindow } from './calendar-availability-intent.js';
import { groupGuestCountPromptHeader, type ChannelEvent } from './channels.js';
import type { ClarificationStore } from './clarifications.js';
import { GoogleApiError, type GoogleWorkspace } from './google-api.js';
import type { GroupMeeting, GroupMeetingGuestView, GroupMeetingIdentity, GroupMeetingStore } from './group-meeting-store.js';
import { colleagueSummary, commonSlots, lookupColleagues, extractColleagueEmails, maxColleagues, sharedFreeBusyLimiter,
  type ColleagueLookup } from './colleague-availability.js';
import { formatSlot, meetingAvailability } from './meeting-coordination.js';
import { localClock, localMinute } from './reminders.js';
import { joinReplyLines, titleLinkLine } from './reply-links.js';
import type { BotLanguage } from './telegram-profiles.js';
import { hasSchedulingPreferences, type SchedulingPreferences } from './user-memory-rules.js';

export type GroupHoldApproval = { slot: number; version: number };
export type GroupHoldResult = { kind: 'booked'; proposal: GroupMeeting }
  | { kind: 'pending' | 'busy' | 'stale' | 'calendar' | 'inactive' | 'rejected' };

type Options = {
  store: Pick<GroupMeetingStore, 'prepare' | 'findByRequest' | 'get' | 'close' | 'view' | 'vote'>;
  checkLease(): Promise<void>;
  isActive(): Promise<boolean>;
  settings(): Promise<{ timezone: string; language?: BotLanguage }>;
  guestLanguage?(): Promise<BotLanguage | undefined>;
  google(): Promise<Pick<GoogleWorkspace, 'binding' | 'readPrimaryBusy' | 'queryFreeBusy' | 'hasScope'> | undefined>;
  /** Hard limits from the organizer's remembered preferences (day off, earliest or latest time). */
  schedulingPreferences?(): Promise<SchedulingPreferences | null | undefined>;
  /** Overrides the shared FreeBusy rate limit (tests). */
  freeBusyLimiter?: { allow(subject: string): boolean };
  reserve(identity: GroupMeetingIdentity, proposal: GroupMeeting, approval: GroupHoldApproval | undefined,
    receivedAt: string): Promise<GroupHoldResult>;
  botUsername?: string;
  now?: Date;
  voiceTranscript?: string;
  guestCountPrompts?: Pick<ClarificationStore, 'saveGroupGuestCountPrompt' | 'readGroupGuestCountPrompt' | 'claimGroupGuestCountPrompt'>;
  checkPromptAccess?(): Promise<void>;
};

const tokenPattern = /^[A-Za-z0-9_-]{32}$/u;
const dayMs = 86_400_000;
const availabilityChoices = ['1', '2', '3', '1,2', '1,3', '2,3', '1,2,3'];

const copy = {
  en: {
    memoryFiltered: 'Times outside your remembered preferences (days off, working hours) were left out.',
    allChecked: 'Everyone’s free time was checked in Google, so no links are needed. These times work for all of you; create the event with the usual request.',
    tooManyColleagues: 'Give at most 5 e-mail addresses, and no more than the number of guests.',
    usage: 'Start with /meet_group 2 YYYY-MM-DD 09:00-12:00 30 Team meeting. Give the guest count (2–5), date, time window, minutes, and a title.',
    guestCount: 'How many guests should get links? Repeat the request with 2–5 guests, excluding yourself.',
    guestCountPrompt: 'How many guests should get links? Reply to this message with a number from 2 to 5, excluding yourself.',
    guestCountAnswer: 'Reply to the original question with a short text answer, like “three” or “3”.',
    guestCountUnavailable: 'This question has expired or was already answered. Send a new request to start another poll.',
    guestCountRetry: 'Send the full meeting request again to retry.',
    windowNeeded: 'Give one date, time window, duration, and meeting title.',
    ownerMissing: 'This group poll is unavailable.',
    guestMissing: 'This link is unavailable. Ask the organizer for your own link.',
    calendar: 'Connect the organizer’s original Google Calendar with /google and try again.',
    readFailed: 'Could not read Calendar availability. Try again in a moment.',
    noSlots: 'Your Calendar has no free slots in that window.',
    noOverlap: 'There is no common time. Close this poll and try another window.',
    shared: 'Share one distinct link per guest. The first answer binds each link to that account.',
    expires: 'Poll closes at',
    responses: 'Guest responses',
    book: 'Reserve option',
    privateHold: 'One private block in your Calendar. Guests will see the result on their own link.',
    booked: 'Calendar block verified',
    guestBooked: 'The organizer reserved this time.',
    guestMove: 'The organizer moved this meeting.',
    guestCancel: 'The organizer cancelled this meeting.',
    changePending: 'The change is awaiting Calendar verification. The time below is the last verified time.',
    inviteConsent: 'To receive a Calendar invitation, share your email with the organizer and Google Calendar for this meeting.',
    consented: 'You gave consent for a Calendar invitation. You can withdraw it before sending starts.',
    dispatching: 'Your Calendar invitation is awaiting verification.',
    recorded: 'Google Calendar recorded your invitation.',
    closed: 'The Calendar invitation round is closed.',
    pending: 'Calendar booking is awaiting verification.',
    busy: 'That slot is now busy in your Calendar. No block was added.',
    stale: 'The poll or its responses changed. Open the current status before choosing a time.',
    rejected: 'Calendar did not accept the block. Open the poll status to try again.',
    expired: 'The poll has expired.',
    cancelled: 'The poll is closed.',
    closeFailed: 'Only an open poll can be closed here. Manage an existing block in Calendar.',
    choose: 'Choose all the options that work for you. You can change your answer while the poll is open.',
    answer: 'Your answer',
    none: 'None of these times',
    textVote: 'To answer by text, send',
  },
  ru: {
    memoryFiltered: 'Время вне твоих сохранённых предпочтений (выходные, рабочие часы) я не предлагал.',
    allChecked: 'Свободное время всех я проверил в Google, ссылки не нужны. Эти времена подходят всем; создай встречу обычным запросом.',
    tooManyColleagues: 'Укажи не больше 5 адресов и не больше, чем гостей.',
    usage: 'Отправь /meet_group 2 ГГГГ-ММ-ДД 09:00-12:00 30 Встреча команды. Укажи число участников (2–5), дату, окно, длительность в минутах и название.',
    guestCount: 'Скольким гостям нужны ссылки? Повтори запрос и укажи от 2 до 5 гостей, без учёта себя.',
    guestCountPrompt: 'Скольким гостям нужны ссылки? Ответь на это сообщение числом от 2 до 5, без учёта себя.',
    guestCountAnswer: 'Ответь на исходный вопрос коротким текстом, например «трое» или «3».',
    guestCountUnavailable: 'Вопрос устарел или на него уже ответили. Для нового опроса отправь новый запрос.',
    guestCountRetry: 'Для повторной попытки отправь запрос на встречу целиком.',
    windowNeeded: 'Укажи одну дату, интервал времени, длительность и название встречи.',
    ownerMissing: 'Этот групповой опрос недоступен.',
    guestMissing: 'Ссылка недоступна. Попроси организатора прислать твою ссылку.',
    calendar: 'Подключи исходный Google Calendar организатора через /google и попробуй снова.',
    readFailed: 'Не удалось проверить свободное время в календаре. Попробуй чуть позже.',
    noSlots: 'В этом окне нет свободного времени в твоём календаре.',
    noOverlap: 'Общего времени нет. Закрой опрос и попробуй другое окно.',
    shared: 'Отправь каждому участнику отдельную ссылку. Первый ответ привяжет ссылку к этому аккаунту.',
    expires: 'Опрос открыт до',
    responses: 'Ответы участников',
    book: 'Забронировать вариант',
    privateHold: 'В твоём календаре появится один приватный блок. Участники увидят результат по своим ссылкам.',
    booked: 'Бронь в календаре подтверждена',
    guestBooked: 'Организатор забронировал это время.',
    guestMove: 'Организатор перенёс встречу.',
    guestCancel: 'Организатор отменил встречу.',
    changePending: 'Изменение ещё проверяется в Google Calendar. Ниже указано последнее подтверждённое время.',
    inviteConsent: 'Чтобы получить приглашение для этой встречи, передай свой email организатору и Google Calendar.',
    consented: 'Ты дал согласие на приглашение. Его можно отозвать до начала отправки.',
    dispatching: 'Твоё приглашение проверяется в Google Calendar.',
    recorded: 'Google Calendar зарегистрировал твоё приглашение.',
    closed: 'Отправка приглашений на эту встречу закрыта.',
    pending: 'Бронь ещё проверяется в календаре.',
    busy: 'Этот слот уже занят в твоём календаре. Бронь не добавлена.',
    stale: 'Опрос или ответы изменились. Открой актуальный статус перед выбором времени.',
    rejected: 'Календарь не принял бронь. Открой статус опроса, чтобы попробовать снова.',
    expired: 'Срок опроса истёк.',
    cancelled: 'Опрос закрыт.',
    closeFailed: 'Здесь можно закрыть открытый опрос. Уже созданной бронью управляй в календаре.',
    choose: 'Выбери все подходящие варианты. Ответ можно изменить, пока открыт опрос.',
    answer: 'Твой ответ',
    none: 'Ни один вариант',
    textVote: 'Чтобы ответить текстом, отправь',
  },
  kk: {
    memoryFiltered: 'Сақталған қалауларыңнан тыс уақыттар (демалыс, жұмыс сағаттары) ұсынылмады.',
    allChecked: 'Барлығының бос уақытын Google-да тексердім, сілтеме қажет емес. Бұл уақыттар бәріне қолайлы; кездесуді әдеттегі сұраумен жаса.',
    tooManyColleagues: '5 мекенжайдан артық емес және қонақ санынан көп емес етіп көрсет.',
    usage: '/meet_group 2 ЖЖЖЖ-АА-КК 09:00-12:00 30 Топ кездесуі пәрменін жібер. Қонақ санын (2–5), күнді, уақыт аралығын, ұзақтығын минутпен және атауын көрсет.',
    guestCount: 'Сілтеме неше қонаққа керек? Өзіңді қоспай, 2–5 қонақ санын айтып, сұрауды қайтала.',
    guestCountPrompt: 'Сілтеме неше қонаққа керек? Өзіңді қоспай, осы хабарламаға 2 мен 5 аралығындағы санмен жауап бер.',
    guestCountAnswer: 'Бастапқы сұраққа «үш» немесе «3» сияқты қысқа мәтінмен жауап бер.',
    guestCountUnavailable: 'Сұрақтың мерзімі өткен немесе оған жауап берілген. Жаңа сауалнама үшін сұрауды қайта жібер.',
    guestCountRetry: 'Қайталап көру үшін кездесу туралы сұрауды толық жібер.',
    windowNeeded: 'Бір күнді, уақыт аралығын, ұзақтығын және кездесу атауын көрсет.',
    ownerMissing: 'Бұл топтық сауалнама қолжетімсіз.',
    guestMissing: 'Сілтеме қолжетімсіз. Ұйымдастырушыдан өз сілтемеңді сұра.',
    calendar: 'Ұйымдастырушының бастапқы Google Calendar күнтізбесін /google арқылы қосып, қайта көр.',
    readFailed: 'Күнтізбедегі бос уақытты тексеру мүмкін болмады. Сәл кейінірек қайталап көр.',
    noSlots: 'Күнтізбеңде бұл аралықта бос уақыт жоқ.',
    noOverlap: 'Ортақ уақыт табылмады. Сауалнаманы жауып, басқа аралықты байқап көр.',
    shared: 'Әр қатысушыға жеке сілтеме жібер. Алғашқы жауап сілтемені сол аккаунтқа бекітеді.',
    expires: 'Сауалнама мына уақытқа дейін ашық',
    responses: 'Қатысушылардың жауаптары',
    book: 'Нұсқаны брондау',
    privateHold: 'Күнтізбеңде бір жеке жазба пайда болады. Қатысушылар нәтижені өз сілтемесінен көреді.',
    booked: 'Күнтізбедегі бронь расталды',
    guestBooked: 'Ұйымдастырушы осы уақытты брондады.',
    guestMove: 'Ұйымдастырушы кездесу уақытын ауыстырды.',
    guestCancel: 'Ұйымдастырушы кездесуді тоқтатты.',
    changePending: 'Өзгеріс Google Calendar ішінде тексеріліп жатыр. Төменде соңғы расталған уақыт берілген.',
    inviteConsent: 'Осы кездесуге шақыру алу үшін email мекенжайыңды ұйымдастырушыға және Google Calendar-ға бер.',
    consented: 'Шақыруға келісім бердің. Жіберу басталғанға дейін келісіміңді қайтарып ала аласың.',
    dispatching: 'Google Calendar шақыруыңды тексеріп жатыр.',
    recorded: 'Google Calendar шақыруыңды тіркеді.',
    closed: 'Бұл кездесуге шақыру жіберу жабылды.',
    pending: 'Күнтізбедегі бронь әлі тексеріліп жатыр.',
    busy: 'Бұл уақыт күнтізбеңде бос емес. Бронь қосылған жоқ.',
    stale: 'Сауалнама немесе жауаптар өзгерді. Уақытты таңдамас бұрын ағымдағы күйін аш.',
    rejected: 'Күнтізбе броньды қабылдамады. Қайталау үшін сауалнаманың күйін аш.',
    expired: 'Сауалнама мерзімі аяқталды.',
    cancelled: 'Сауалнама жабылды.',
    closeFailed: 'Мұнда ашық сауалнаманы жабуға болады. Жасалған броньды күнтізбеде басқар.',
    choose: 'Өзіңе қолайлы барлық нұсқаны таңда. Сауалнама ашық тұрғанда жауабыңды өзгерте аласың.',
    answer: 'Жауабың',
    none: 'Ешбір нұсқа қолайлы емес',
    textVote: 'Мәтінмен жауап беру үшін мына пәрменді жібер',
  },
} satisfies Record<BotLanguage, Record<string, string>>;

type Copy = (typeof copy)[BotLanguage];
type GroupAvailability = NonNullable<ReturnType<typeof groupCalendarAvailabilityIntent>>;
type Command = { kind: 'create' | 'guest-count' | 'status' | 'close' | 'book' | 'view' | 'vote' | 'voice-replay' | 'voice-command'; args: string;
  availability?: GroupAvailability };
const textCommands = {
  '/meet_group': 'create', '/meet_group_status': 'status', '/meet_group_close': 'close',
  '/meet_group_book': 'book', '/meet_group_view': 'view', '/meet_group_vote': 'vote',
} as const;

function parseCommand(event: ChannelEvent, transcript?: string): Command | null {
  if (event.provider !== 'telegram' || event.provenance !== 'direct' || event.chatId !== event.senderId
    || !/^[1-9]\d{0,19}$/u.test(event.senderId)) return null;
  if (event.input.kind === 'decision') {
    const vote = /^mgv:([^:]+):([^:]+)$/u.exec(event.input.data);
    if (vote) return { kind: 'vote', args: `${vote[1]} ${vote[2]}` };
    const book = /^mgb:([^:]+):([^:]+):([^:]+)$/u.exec(event.input.data);
    return book ? { kind: 'book', args: `${book[1]} ${book[2]} ${book[3]}` } : null;
  }
  if (event.groupGuestCountPromptMessageId !== undefined
    && (event.input.kind === 'voice' || (event.input.kind === 'text' && !event.input.text.trim().startsWith('/')))) {
    return { kind: 'guest-count', args: event.input.kind === 'text' ? event.input.text : '' };
  }
  if (event.input.kind === 'voice') {
    if (transcript === undefined) return { kind: 'voice-replay', args: '' };
    if (/^\/meet-group(?:-[\w-]+)?(?:@\w+)?(?=\s|$)/iu.test(transcript.trim())) return { kind: 'voice-command', args: '' };
    const availability = groupCalendarAvailabilityIntent(transcript);
    return availability ? { kind: 'create', args: '', availability } : null;
  }
  if (event.input.kind !== 'text') return null;
  const text = event.input.text.trim();
  const deepLink = /^\/start(?:@\w+)?\s+group_(.*)$/iu.exec(text);
  if (deepLink) return { kind: 'view', args: deepLink[1]! };
  const command = /^(\/meet-group(?:-(?:status|close|book|view|vote))?)(?:@\w+)?(?=\s|$)/iu.exec(text);
  if (command) return { kind: textCommands[command[1]!.toLowerCase().replaceAll('-', '_') as keyof typeof textCommands], args: text.slice(command[0].length).trim() };
  const availability = groupCalendarAvailabilityIntent(text);
  return availability ? { kind: 'create', args: '', availability } : null;
}

function statusCommand(id: string): string {
  return `${tap('meet_group_status', id)}`;
}

function shareLink(token: string, username?: string): string {
  return username && /^[A-Za-z][A-Za-z0-9_]{4,31}$/u.test(username)
    ? `https://t.me/${username}?start=group_${token}` : `/meet_group_view ${token}`;
}

function unanimous(proposal: GroupMeeting, slot: number): boolean {
  return slot >= 0 && slot < proposal.slots.length && proposal.replied === proposal.size
    && proposal.availableBySlot[slot] === proposal.size;
}

function ownerReply(proposal: GroupMeeting, messages: Copy, username?: string): AgentReply {
  const { id, state, title, slots, timezone } = proposal;
  if (state === 'expired' || state === 'cancelled' || state === 'booking') {
    return { text: `${title}\n${messages[state === 'booking' ? 'pending' : state]}\n${statusCommand(id)}` };
  }
  if (state === 'booked') {
    const current = proposal.calendarChange?.current;
    if (current && 'cancelled' in current) return { text: `${title}\n${messages.guestCancel}` };
    const selected = current ?? (proposal.selectedSlot === undefined ? undefined : slots[proposal.selectedSlot]);
    if (!selected || !proposal.booking) return { text: messages.ownerMissing };
    const label = proposal.calendarChange?.attempt?.stage === 'dispatching' ? messages.changePending
      : current ? messages.guestMove : messages.booked;
    // The Calendar event is the tappable title; its raw URL is never printed.
    const heading = titleLinkLine(`${label} · `, title, '', proposal.booking.url);
    return joinReplyLines([heading, formatSlot(selected, timezone), ...(typeof heading === 'string' ? [proposal.booking.id] : []),
      `${tap('meet_group_invite', id)}`, `${tap('meet_group_change', id)}`, statusCommand(id)]);
  }
  const candidates = slots.map((_slot, index) => index).filter((index) => unanimous(proposal, index));
  const lines = [title, `${messages.responses} · ${proposal.replied}/${proposal.size}`,
    ...slots.map((slot, index) => `${index + 1}. ${formatSlot(slot, timezone)} · ${proposal.availableBySlot[index]}/${proposal.size}`)];
  if (candidates.length) {
    lines.push('', messages.privateHold, ...candidates.map((index) => tap('meet_group_book', id, index + 1, proposal.version)));
  } else if (proposal.replied === proposal.size) {
    lines.push('', messages.noOverlap);
  }
  const expires = localMinute(localClock(timezone), proposal.expiresAt.getTime()).replace('T', ' ');
  lines.push('', messages.shared, ...proposal.tokens.map((token, index) => `${index + 1}. ${shareLink(token, username)}`),
    `${messages.expires} ${expires} ${timezone}`, '', statusCommand(id), `${tap('meet_group_close', id)}`);
  return { text: lines.join('\n'), ...(candidates.length ? { buttons: candidates.map((index) => ({
    text: `${messages.book} ${index + 1}`, data: `mgb:${id}:${index + 1}:${proposal.version}`,
  })) } : {}) };
}

function guestReply(guest: GroupMeetingGuestView, token: string, messages: Copy): AgentReply {
  const { title, state, slots, timezone } = guest;
  if (state === 'expired' || state === 'cancelled' || state === 'booking') {
    return { text: `${title}\n${messages[state === 'booking' ? 'pending' : state]}` };
  }
  if (state === 'booked') {
    if (guest.calendarCancelled) return { text: `${title}\n${messages.guestCancel}` };
    const slot = guest.currentSlot ?? (guest.selectedSlot === undefined ? undefined : slots[guest.selectedSlot]);
    if (!slot) return { text: messages.guestMissing };
    const label = guest.changePending ? messages.changePending : guest.currentSlot ? messages.guestMove : messages.guestBooked;
    const lines = [title, label, formatSlot(slot, timezone)];
    if (guest.invitationStatus) {
      lines.push(messages[guest.invitationStatus]);
      if (guest.invitationStatus === 'consented' && Date.parse(slot.start) > Date.now()) lines.push(`/meet_group_withdraw ${token}`);
    } else if (Date.parse(slot.start) > Date.now()) {
      lines.push(messages.inviteConsent, `/meet_group_email ${token} name@example.com`);
    }
    return { text: lines.join('\n') };
  }

  const lines = [title, ...slots.map((slot, index) => `${index + 1}. ${formatSlot(slot, timezone)}`), '', messages.choose];
  if (guest.choices) {
    const selection = guest.choices.map((index) => index + 1).join(', ') || messages.none;
    lines.push(`${messages.answer} · ${selection}`);
  }
  const sample = slots.length > 1 ? '1,2' : '1';
  lines.push('', `${messages.textVote} /meet_group_vote ${token} ${sample}`);
  const buttons = availabilityChoices.filter((choices) => Number(choices.at(-1)) <= slots.length)
    .map((choices) => ({ text: choices.replaceAll(',', ' + '), data: `mgv:${token}:${choices}` }));
  buttons.push({ text: messages.none, data: `mgv:${token}:no` });
  return { text: lines.join('\n'), buttons };
}

function reservationReply(result: GroupHoldResult, id: string, language: BotLanguage, username?: string): AgentReply {
  if (result.kind === 'booked') return ownerReply(result.proposal, copy[language], username);
  const text = result.kind === 'inactive' ? agentMessages(language).inactive : copy[language][result.kind];
  return { text: `${text}\n${statusCommand(id)}` };
}

export async function groupMeetingCommand(event: ChannelEvent, options: Options): Promise<AgentReply | null> {
  const command = parseCommand(event, options.voiceTranscript);
  if (!command) return null;
  const { store, checkLease, isActive, botUsername } = options;
  const identity = { accountId: event.accountId, senderId: event.senderId };
  await checkLease();
  if (command.kind === 'voice-replay') {
    if (!await isActive()) return null;
    const previous = await store.findByRequest(identity, event.eventId);
    if (!previous) return null;
    const language = await options.guestLanguage?.() ?? event.languageHint ?? 'en';
    await checkLease();
    return await isActive() ? ownerReply(previous, copy[language], botUsername) : { text: agentMessages(language).inactive };
  }
  if (command.kind === 'view' || command.kind === 'vote') {
    const language = await options.guestLanguage?.() ?? event.languageHint ?? 'en';
    const messages = copy[language];
    const [token, answer, extra] = command.args.split(/\s+/u);
    if (!token || !tokenPattern.test(token) || extra !== undefined || (command.kind === 'view' ? answer !== undefined
      : answer !== 'no' && !availabilityChoices.includes(answer ?? ''))) return { text: messages.guestMissing };
    await checkLease();
    const guest = command.kind === 'view' ? await store.view(identity, token)
      : await store.vote(identity, token, answer === 'no' ? [] : answer!.split(',').map((index) => Number(index) - 1), event.receivedAt);
    await checkLease();
    return guest ? guestReply(guest, token, messages) : { text: messages.guestMissing };
  }

  const fallbackLanguage = command.availability?.language ?? event.languageHint;
  if (!await isActive()) return { text: agentMessages(fallbackLanguage).inactive };
  const settings = await options.settings();
  const language = settings.language ?? fallbackLanguage ?? 'en';
  const messages = copy[language];
  if (command.kind === 'voice-command') return { text: messages.usage };
  const now = options.now ?? new Date();
  await checkLease();

  if (command.kind === 'create' || command.kind === 'guest-count') {
    const prompts = options.guestCountPrompts;
    const continuing = command.kind === 'guest-count';
    const count = continuing ? groupGuestCountAnswer(command.args) : null;
    const prompt = continuing && prompts ? await (count === null
      ? prompts.readGroupGuestCountPrompt(event) : prompts.claimGroupGuestCountPrompt(event)) : null;
    const localCopy = prompt ? copy[prompt.language] : messages;
    if (continuing && !prompt) return { text: messages.guestCountUnavailable };
    if (prompt && count === null) return { text: localCopy.guestCountAnswer };

    const sourceEventId = prompt?.sourceEventId ?? event.eventId;
    const timezone = prompt?.timezone ?? settings.timezone;
    const groupWindow = /^([2-5])\s+(.+)$/u;
    if (!continuing && !command.availability && !groupWindow.test(command.args)) return { text: messages.usage };
    const previous = await store.findByRequest(identity, sourceEventId);
    if (previous) return ownerReply(previous, localCopy, botUsername);
    if (command.availability?.guestCount === null) {
      const window = missingGroupGuestCountWindow(command.availability, event.receivedAt, timezone);
      if (!prompts || !event.subjectKey || !window || !meetingAvailability(window, 'meet', timezone, now)) {
        return { text: messages.guestCount };
      }
      return { text: groupGuestCountPromptHeader + messages.guestCountPrompt,
        bindReplyPrompt: async (messageId) => {
          await options.checkPromptAccess?.();
          await prompts.saveGroupGuestCountPrompt(event, messageId, { sourceEventId, window, timezone, language });
        } };
    }
    const args = prompt ? `${count} ${prompt.window}` : command.availability
      ? groupAvailabilityArguments(command.availability, event.receivedAt, timezone) : command.args;
    const invalid = { text: continuing ? localCopy.guestCountUnavailable
      : command.availability ? `${messages.windowNeeded}\n${messages.usage}` : messages.usage };
    const retry = (text: string) => ({ text: continuing ? `${text}\n${localCopy.guestCountRetry}` : text });
    const windowCommand = args && groupWindow.exec(args);
    if (!windowCommand) return invalid;
    const guests = Number(windowCommand[1]);
    const extracted = extractColleagueEmails(windowCommand[2]!);
    if (extracted.tooMany || extracted.emails.length > Math.min(guests, maxColleagues)) return { text: localCopy.tooManyColleagues };
    const window = meetingAvailability(extracted.text, 'meet', timezone, now);
    if (!window) return invalid;
    const google = await options.google();
    if (!google?.readPrimaryBusy) return retry(localCopy.calendar);
    const { start, end } = window.checkedWindow;
    let busy: Awaited<ReturnType<NonNullable<GoogleWorkspace['readPrimaryBusy']>>>;
    try { busy = await google.readPrimaryBusy(start, end); }
    catch (error) {
      if (error instanceof GoogleApiError) return retry(localCopy.readFailed);
      throw error;
    }
    // Colleagues whose Google address was given are checked through FreeBusy; the others keep the link/vote flow.
    const limiterKey = `${event.accountId}:${event.senderId}`;
    const limiter = options.freeBusyLimiter ?? sharedFreeBusyLimiter;
    const lookup: ColleagueLookup = await lookupColleagues(google, extracted.emails, window.checkedWindow,
      { allow: () => limiter.allow(limiterKey) });
    const checked = lookup.kind === 'ok' ? lookup.checked : [];
    const seats = guests - checked.length;
    const preferences = await options.schedulingPreferences?.();
    await checkLease();
    if (!await isActive()) return { text: agentMessages(prompt?.language ?? language).inactive };
    const checkedAt = options.now ?? new Date();
    const unconstrained = commonSlots(window, busy, lookup, checkedAt);
    const slots = hasSchedulingPreferences(preferences) ? commonSlots(window, busy, lookup, checkedAt, preferences) : unconstrained;
    const filtered = slots.length !== unconstrained.length || slots.some((slot, index) => slot.start !== unconstrained[index]?.start);
    const notes = [extracted.emails.length ? colleagueSummary(prompt?.language ?? language, lookup, seats) : '',
      filtered ? localCopy.memoryFiltered : ''].filter(Boolean);
    const withNotes = (reply: AgentReply): AgentReply => notes.length ? { ...reply, text: `${reply.text}\n\n${notes.join('\n')}` } : reply;
    if (!slots.length) return withNotes({ text: localCopy.noSlots });
    if (seats === 0) {
      return withNotes({ text: [window.title, ...slots.map((slot, index) => `${index + 1}. ${formatSlot(slot, timezone)}`), '', localCopy.allChecked].join('\n') });
    }
    const expiresAt = new Date(Math.min(checkedAt.getTime() + 7 * dayMs, Date.parse(slots[0]!.start)));
    const proposal = await store.prepare(identity, sourceEventId, { title: window.title, timezone, slots, expiresAt,
      size: seats, calendarBinding: google.binding, ...(checked.length ? { colleagues: checked.map(({ email }) => email) } : {}) },
    event.receivedAt);
    return proposal ? withNotes(ownerReply(proposal, localCopy, botUsername)) : { text: localCopy.ownerMissing };
  }

  const [id, slot, version, extra] = command.args.split(/\s+/u);
  if (!z.uuid().safeParse(id).success || extra !== undefined || (command.kind === 'book'
    ? !/^[1-3]$/u.test(slot ?? '') || !/^[1-9]\d{0,9}$/u.test(version ?? '') : slot !== undefined)) {
    return { text: messages.ownerMissing };
  }
  if (command.kind === 'close') {
    const closed = await store.close(identity, id!);
    return closed ? ownerReply(closed, messages, botUsername) : { text: `${messages.closeFailed}\n${statusCommand(id!)}` };
  }

  const proposal = await store.get(identity, id!);
  if (!proposal) return { text: messages.ownerMissing };
  if (command.kind === 'status') {
    if (proposal.state !== 'booking') return ownerReply(proposal, messages, botUsername);
    return reservationReply(await options.reserve(identity, proposal, undefined, event.receivedAt), proposal.id, language, botUsername);
  }
  const approval = { slot: Number(slot) - 1, version: Number(version) };
  if ((proposal.state === 'booking' || proposal.state === 'booked') && proposal.selectedSlot === approval.slot) {
    return ownerReply(proposal, messages, botUsername);
  }
  if (proposal.state !== 'open' || proposal.version !== approval.version || !unanimous(proposal, approval.slot)) {
    return reservationReply({ kind: 'stale' }, proposal.id, language, botUsername);
  }
  return reservationReply(await options.reserve(identity, proposal, approval, event.receivedAt), proposal.id, language, botUsername);
}
