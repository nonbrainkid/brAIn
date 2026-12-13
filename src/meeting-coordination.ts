import { tap } from './commands.js';
import { z } from 'zod';
import type { AgentReply } from './agent.js';
import { agentMessages } from './agent-messages.js';
import { availabilityArguments, calendarAvailabilityIntent } from './calendar-availability-intent.js';
import type { ChannelEvent } from './channels.js';
import { GoogleApiError, type GoogleEvent, type GoogleInvitedMeetingChange, type GoogleInvitedMeetingTarget,
  type GoogleMeetingInvitationTarget, type GoogleWorkspace } from './google-api.js';
import type { MeetingCoordinationIdentity, MeetingCoordinationStore, MeetingGuestStatus, MeetingProposal } from './meeting-coordination-store.js';
import { localClock, localMinute, unambiguousLocalMinute } from './reminders.js';
import { joinReplyLines, titleLinkLine } from './reply-links.js';
import type { RsvpStore } from './rsvp-tracking.js';
import { allowsLocalSlot, hasSchedulingPreferences, type SchedulingPreferences } from './user-memory-rules.js';

type Slot = { start: string; end: string };
type Calendar = Pick<GoogleWorkspace, 'binding' | 'readPrimaryBusy' | 'createEvent' | 'findEventByOperation' | 'meetingInvitations'
  | 'invitedMeetingChanges'>;
type Options = {
  store: Pick<MeetingCoordinationStore, 'prepare' | 'findByRequest' | 'get' | 'cancel' | 'view' | 'guestStatus' | 'vote' | 'beginBooking' | 'finishBooking' | 'resetBooking'
    | 'setInvitationAddress' | 'prepareInvitation' | 'claimInvitation' | 'finishInvitation' | 'resetInvitation'
    | 'prepareMeetingChange' | 'claimMeetingChange' | 'finishMeetingChange' | 'resetMeetingChange'>;
  checkLease: () => Promise<void>;
  isActive: () => Promise<boolean>;
  settings: () => Promise<{ timezone: string; language?: 'en' | 'ru' | 'kk' }>;
  guestLanguage?: () => Promise<'en' | 'ru' | 'kk' | undefined>;
  google: () => Promise<Calendar | undefined>;
  /** Hard limits from the organizer's remembered preferences (day off, earliest or latest time). */
  schedulingPreferences?: () => Promise<SchedulingPreferences | null | undefined>;
  /** Starts tracking Google's answer to the invitation once Calendar has recorded it. */
  rsvp?: Pick<RsvpStore, 'watch'>;
  botUsername?: string;
  now?: Date;
};

const minute = 60_000;
const dayMs = 86_400_000;
const token = /^[A-Za-z0-9_-]{32}$/u;
const invitationAddress = z.email().max(254);
const clockTime = '(?:[01]\\d|2[0-3]):[0-5]\\d';
const availabilityForm = new RegExp(`^(\\d{4}-\\d{2}-\\d{2})\\s+(${clockTime})-(${clockTime})\\s+(\\d{2,3})(?:\\s+(.+))?$`, 'u');
const moveForm = new RegExp(`^(\\d{4}-\\d{2}-\\d{2})\\s+(${clockTime})$`, 'u');

const strings = {
  en: {
    help: 'Use /meet YYYY-MM-DD HH:MM-HH:MM minutes title. Choose a date within 14 days, a same-day window up to 12 hours, and a duration of 15–120 minutes in 15-minute steps.',
    freeHelp: 'Use /free YYYY-MM-DD HH:MM-HH:MM minutes. Choose a date within 14 days, a same-day window up to 12 hours, and a duration of 15–120 minutes in 15-minute steps.',
    free: 'Free times on your primary Google Calendar', checkedWindow: 'Checked window',
    google: 'Connect your Google Calendar with /google to check availability.', unavailable: 'Google Calendar availability could not be verified. Try again or check /google.',
    noSlots: 'There are no available slots of that length in this window. Try a wider window or another date.',
    memoryFiltered: 'I left out times that conflict with the preferences you asked me to remember (see /memory).',
    proposal: 'Proposed times from your primary Google Calendar', share: 'Share this with one participant', expires: 'Link expires',
    waiting: 'Waiting for a participant to choose a slot or pass.', picked: 'The participant chose', passed: 'The participant passed on these options.',
    missing: 'This proposal is unavailable. Open a current proposal from your chat.', cancelled: 'Proposal cancelled.', expired: 'Proposal expired.',
    book: 'Reserve this time on your Calendar', booked: 'Reserved on your Google Calendar', busy: 'That time is busy now. Offer a new set of times with /meet.',
    binding: 'This proposal was checked against a different Google connection. Start a new proposal using /meet.',
    pending: 'Calendar reservation is awaiting verification. Use the same book command to check the recorded event.',
    rejected: 'Google Calendar could not reserve that slot. Check the connection or try again.',
    awaiting: 'A participant needs to select a slot before you can reserve it.',
    guest: 'Choose one time or pass. Your reply is shared with the organizer.', guestSaved: 'Your selected time was recorded',
    guestPass: 'Your response was recorded. You passed on these options.', passButton: 'None work',
    guestUnavailable: 'These meeting options are unavailable. Ask the organizer for a new link.',
    shareAddress: 'To let the organizer see your email and invite you through Google Calendar, replace name@example.com with your address and send the command below. You can withdraw it before dispatch.',
    addressSaved: 'Your address is available to the organizer for this meeting. You can withdraw permission before dispatch.',
    addressWithdrawn: 'Your permission to send a Calendar invitation for this proposal was withdrawn.',
    addressLocked: 'The Calendar invitation reached dispatch. Ask the organizer to manage it in Google Calendar.',
    addressMissing: 'The participant can share an invitation address from the chat where they chose a time.',
    inviteNeedHold: 'Reserve the selected time on your Calendar before preparing an invitation.',
    invitePreview: 'Google Calendar will notify this address about the meeting', inviteConfirm: 'Send Calendar invitation',
    inviteVerified: 'Google Calendar recorded the invitation for',
    invitePending: 'The invitation is awaiting verification. Use /meet_invite again to check its status.',
    inviteStale: 'The address, approval or Calendar hold is no longer current. Use /meet_invite to review it again.',
    inviteUnavailable: 'The Calendar hold could not be checked for an invitation. Review the event in Google Calendar.',
    moveHelp: 'Use /meet_move <meeting ID> YYYY-MM-DD HH:MM. Pick a different, unambiguous time within the next 14 days.',
    needInvited: 'This action is available for a meeting with a verified Calendar invitation.',
    movePreview: 'Review meeting move', cancelPreview: 'Review meeting cancellation',
    before: 'Current time', after: 'New time', notify: 'Google Calendar will notify the guest.',
    confirmMove: 'Move meeting', confirmCancel: 'Cancel meeting', moved: 'Moved on Google Calendar', calendarCancelled: 'Cancelled on Google Calendar',
    changePending: 'Calendar change is awaiting verification.', changeStale: 'This approval or Calendar record changed. Open the meeting status and review a fresh change.',
    changeBusy: 'The new time conflicts with another event on your Google Calendar. Choose another time.',
    changeCheck: 'Could not verify this meeting or its availability in Google Calendar. Check the meeting and try again.',
    changeElapsed: 'The current meeting has already started. Open it in Google Calendar to manage it.',
  },
  ru: {
    help: 'Формат /meet ГГГГ-ММ-ДД ЧЧ:ММ-ЧЧ:ММ минуты название. Укажи дату в пределах 14 дней, окно до 12 часов и длительность 15–120 минут с шагом 15 минут.',
    freeHelp: 'Формат /free ГГГГ-ММ-ДД ЧЧ:ММ-ЧЧ:ММ минуты. Укажи дату в пределах 14 дней, окно до 12 часов и длительность 15–120 минут с шагом 15 минут.',
    free: 'Свободное время в основном Google Calendar', checkedWindow: 'Проверенный интервал',
    google: 'Подключи Google Calendar командой /google.', unavailable: 'Не удалось проверить доступность в Google Calendar. Попробуй ещё раз или проверь /google.',
    noSlots: 'В этом окне нет свободных интервалов такой длины. Укажи другое время или дату.',
    memoryFiltered: 'Учёл твои предпочтения из памяти и убрал неподходящее время (см. /memory).',
    proposal: 'Варианты по основному Google Calendar', share: 'Поделись с одним участником', expires: 'Ссылка действует до',
    waiting: 'Жду, пока участник выберет время или откажется.', picked: 'Участник выбрал', passed: 'Участнику не подошёл ни один вариант.',
    missing: 'Это предложение недоступно. Открой актуальные варианты в чате.', cancelled: 'Предложение отменено.', expired: 'Срок предложения истёк.',
    book: 'Зарезервировать время в своём календаре', booked: 'Время зарезервировано в твоём Google Calendar', busy: 'Сейчас это время занято. Предложи новое время через /meet.',
    binding: 'Варианты проверялись в другом аккаунте Google. Создай новое предложение через /meet.',
    pending: 'Бронь ещё проверяется. Повтори команду записи, чтобы проверить событие.',
    rejected: 'Не удалось зарезервировать время. Проверь подключение Google или попробуй ещё раз.',
    awaiting: 'Сначала участник должен выбрать время.', guest: 'Выбери один вариант или откажись. Организатор увидит ответ.',
    guestSaved: 'Твой выбор записан', guestPass: 'Ответ записан. Тебе не подошёл ни один вариант.', passButton: 'Не подходит',
    guestUnavailable: 'Эти варианты недоступны. Попроси организатора прислать новую ссылку.',
    shareAddress: 'Чтобы организатор увидел твой email и смог пригласить тебя через Google Calendar, замени name@example.com на свой адрес и отправь команду ниже. До отправки приглашения разрешение можно отозвать.',
    addressSaved: 'Организатору доступен твой адрес для этой встречи. Разрешение можно отозвать до отправки приглашения.',
    addressWithdrawn: 'Разрешение на приглашение в Google Calendar отозвано для этой встречи.',
    addressLocked: 'Приглашение уже передано на отправку. Попроси организатора проверить его в Google Calendar.',
    addressMissing: 'Участник может поделиться адресом в чате, где выбрал время.',
    inviteNeedHold: 'Сначала зарезервируй выбранное время в календаре.',
    invitePreview: 'Google Calendar отправит уведомление о встрече на этот адрес', inviteConfirm: 'Отправить приглашение',
    inviteVerified: 'Google Calendar сохранил приглашение для',
    invitePending: 'Приглашение проверяется. Повтори /meet_invite, чтобы узнать статус.',
    inviteStale: 'Адрес, подтверждение или запись в календаре изменились либо устарели. Проверь их через /meet_invite.',
    inviteUnavailable: 'Не удалось проверить встречу для приглашения. Проверь запись в Google Calendar.',
    moveHelp: 'Формат /meet_move <ID встречи> ГГГГ-ММ-ДД ЧЧ:ММ. Укажи другое однозначное время в ближайшие 14 дней.',
    needInvited: 'Действие доступно для встреч с проверенным приглашением Google Calendar.',
    movePreview: 'Проверь перенос встречи', cancelPreview: 'Проверь отмену встречи',
    before: 'Текущее время', after: 'Новое время', notify: 'Google Calendar уведомит участника.',
    confirmMove: 'Перенести встречу', confirmCancel: 'Отменить встречу', moved: 'Встреча перенесена в Google Calendar', calendarCancelled: 'Встреча отменена в Google Calendar',
    changePending: 'Изменение в календаре проверяется.', changeStale: 'Подтверждение или запись в календаре изменились. Открой статус встречи и проверь новое изменение.',
    changeBusy: 'В это время есть другая запись в твоём Google Calendar. Выбери другое время.',
    changeCheck: 'Не удалось проверить встречу или доступность времени в Google Calendar. Проверь запись и попробуй ещё раз.',
    changeElapsed: 'Встреча уже началась. Чтобы изменить её, открой Google Calendar.',
  },
  kk: {
    help: '/meet ЖЖЖЖ-АА-КК СС:ММ-СС:ММ минут атау. 14 күн ішіндегі күнді, 12 сағатқа дейінгі аралықты және 15 минуттық қадаммен 15–120 минут ұзақтықты көрсет.',
    freeHelp: '/free ЖЖЖЖ-АА-КК СС:ММ-СС:ММ минут. 14 күн ішіндегі күнді, 12 сағатқа дейінгі аралықты және 15 минуттық қадаммен 15–120 минут ұзақтықты көрсет.',
    free: 'Негізгі Google Calendar күнтізбесіндегі бос уақыт', checkedWindow: 'Тексерілген аралық',
    google: 'Google Calendar-ды /google арқылы қос.', unavailable: 'Google Calendar бос уақытты растамады. Қайталап көр немесе /google пәрменін тексер.',
    noSlots: 'Бұл аралықта осындай ұзақтықтағы бос уақыт жоқ. Басқа уақыт не күн таңда.',
    memoryFiltered: 'Есте сақталған қалауларыңды ескеріп, сәйкес келмейтін уақытты алып тастадым (/memory).',
    proposal: 'Негізгі Google Calendar бойынша ұсыныстар', share: 'Бір қатысушымен бөліс', expires: 'Сілтеменің мерзімі',
    waiting: 'Қатысушы уақытты таңдайды немесе бас тартады.', picked: 'Қатысушы таңдады', passed: 'Қатысушыға ешбір нұсқа сәйкес келмеді.',
    missing: 'Бұл ұсыныс қолжетімсіз. Чаттан белсенді ұсынысты аш.', cancelled: 'Ұсыныс тоқтатылды.', expired: 'Ұсыныстың мерзімі аяқталды.',
    book: 'Уақытты күнтізбеңде белгіле', booked: 'Уақыт Google Calendar-да белгіленді', busy: 'Бұл уақыт қазір бос емес. /meet арқылы жаңа уақыт ұсын.',
    binding: 'Ұсыныс басқа Google күнтізбесінде тексерілген. /meet арқылы жаңа ұсыныс жаса.',
    pending: 'Жазба тексеріліп жатыр. Тексеру үшін сол пәрменді қайта жібер.',
    rejected: 'Уақыт белгіленбеді. Google байланысын тексер немесе қайта көр.',
    awaiting: 'Алдымен қатысушы уақытты таңдауы керек.', guest: 'Бір уақытты таңда немесе бас тарт. Ұйымдастырушы жауабыңды көреді.',
    guestSaved: 'Таңдауың жазылды', guestPass: 'Жауабың жазылды. Ешбір нұсқа сәйкес келмеді.', passButton: 'Сәйкес келмейді',
    guestUnavailable: 'Бұл нұсқалар қолжетімсіз. Ұйымдастырушыдан жаңа сілтеме сұра.',
    shareAddress: 'Ұйымдастырушы email мекенжайыңды көріп, Google Calendar арқылы шақыру жібере алады. Төмендегі пәрмендегі name@example.com орнына өз мекенжайыңды жазып, жібер. Шақыру жіберілгенге дейін рұқсатты қайтарып алуға болады.',
    addressSaved: 'Осы кездесуге арналған мекенжайың ұйымдастырушыға қолжетімді. Шақыру жіберілгенге дейін рұқсатты қайтарып ала аласың.',
    addressWithdrawn: 'Осы кездесуге Google Calendar шақыруын жіберуге берілген рұқсат қайтарылды.',
    addressLocked: 'Шақыру жіберуге берілді. Ұйымдастырушыдан Google Calendar-да тексеруін сұра.',
    addressMissing: 'Қатысушы уақытты таңдаған чатында шақыруға арналған мекенжайын бере алады.',
    inviteNeedHold: 'Алдымен таңдалған уақытты күнтізбеңде белгіле.',
    invitePreview: 'Google Calendar кездесу туралы хабарламаны осы мекенжайға жібереді', inviteConfirm: 'Шақыру жіберу',
    inviteVerified: 'Google Calendar шақыруды мына мекенжайға тіркеді',
    invitePending: 'Шақыру тексеріліп жатыр. Күйін білу үшін /meet_invite пәрменін қайтала.',
    inviteStale: 'Мекенжай, растау немесе күнтізбедегі жазба өзгерген не ескірген. /meet_invite арқылы қайта тексер.',
    inviteUnavailable: 'Шақыру үшін кездесуді тексеру мүмкін болмады. Жазбаны Google Calendar-да тексер.',
    moveHelp: 'Пішімі /meet_move <кездесу ID> ЖЖЖЖ-АА-КК СС:ММ. Келесі 14 күн ішінен басқа анық уақытты таңда.',
    needInvited: 'Бұл әрекет Google Calendar шақыруы расталған кездесулер үшін қолжетімді.',
    movePreview: 'Кездесудің ауысуын тексер', cancelPreview: 'Кездесудің болдырылмауын тексер',
    before: 'Қазіргі уақыт', after: 'Жаңа уақыт', notify: 'Google Calendar қатысушыға хабарлайды.',
    confirmMove: 'Кездесуді ауыстыру', confirmCancel: 'Кездесуді болдырмау', moved: 'Кездесу Google Calendar-да ауыстырылды', calendarCancelled: 'Кездесу Google Calendar-да болдырылмады',
    changePending: 'Күнтізбедегі өзгеріс тексеріліп жатыр.', changeStale: 'Растау немесе жазба өзгерді. Кездесу күйін ашып, жаңа өзгерісті тексер.',
    changeBusy: 'Жаңа уақыт Google Calendar-дағы басқа жазбамен қабаттасады. Басқа уақытты таңда.',
    changeCheck: 'Google Calendar-дағы кездесуді немесе бос уақытты тексеру мүмкін болмады. Жазбаны қарап, қайта көр.',
    changeElapsed: 'Кездесу басталып кетті. Оны басқару үшін Google Calendar-ды аш.',
  },
};
type Copy = typeof strings.en;
type Language = keyof typeof strings;

const guestStatusCopy = {
  en: {
    'proposal-cancelled': 'The organizer cancelled this proposal.', 'proposal-expired': 'This proposal expired.',
    'reservation-pending': 'The reservation is awaiting verification.', 'reserved': 'The organizer reserved this time.',
    'invitation-pending': 'The Google Calendar invitation is awaiting verification.',
    'invitation-recorded': 'Google Calendar recorded the invitation.', 'change-pending': 'The Google Calendar change is awaiting verification.',
    moved: 'Google Calendar recorded the new time.', 'meeting-cancelled': 'The meeting was cancelled in Google Calendar.',
    lastVerified: 'Last verified time',
  },
  ru: {
    'proposal-cancelled': 'Организатор отменил предложение.', 'proposal-expired': 'Срок предложения истёк.',
    'reservation-pending': 'Бронь ещё проверяется.', reserved: 'Организатор зарезервировал это время.',
    'invitation-pending': 'Приглашение в Google Calendar ещё проверяется.',
    'invitation-recorded': 'Google Calendar зарегистрировал приглашение.', 'change-pending': 'Изменение в Google Calendar ещё проверяется.',
    moved: 'Встреча перенесена в Google Calendar.', 'meeting-cancelled': 'Встреча отменена в Google Calendar.',
    lastVerified: 'Последнее подтверждённое время',
  },
  kk: {
    'proposal-cancelled': 'Ұйымдастырушы ұсыныстан бас тартты.', 'proposal-expired': 'Ұсыныстың мерзімі аяқталды.',
    'reservation-pending': 'Бронь тексеріліп жатыр.', reserved: 'Ұйымдастырушы осы уақытты брондады.',
    'invitation-pending': 'Google Calendar шақыруы тексеріліп жатыр.',
    'invitation-recorded': 'Google Calendar шақыруды тіркеді.', 'change-pending': 'Google Calendar өзгерісі тексеріліп жатыр.',
    moved: 'Google Calendar кездесудің жаңа уақытын тіркеді.', 'meeting-cancelled': 'Кездесу Google Calendar-да болдырылмады.',
    lastVerified: 'Соңғы расталған уақыт',
  },
} satisfies Record<Language, Record<MeetingGuestStatus['state'] | 'lastVerified', string>>;

type Command = { kind: 'meet' | 'free' | 'meet-status' | 'meet-cancel' | 'meet-book' | 'meet-invite' | 'meet-move' | 'meet-change'
  | 'slot-view' | 'slot-vote' | 'slot-email' | 'slot-withdraw'; args: string; approvalVersion?: number;
  availability?: NonNullable<ReturnType<typeof calendarAvailabilityIntent>> };

function parseCommand(event: ChannelEvent): Command | null {
  if (event.provider !== 'telegram' || event.provenance !== 'direct' || event.chatId !== event.senderId
    || !/^[1-9]\d{0,19}$/u.test(event.senderId)) return null;
  if (event.input.kind === 'decision') {
    const vote = /^mv:([^:]+):([^:]+)$/u.exec(event.input.data);
    if (vote) return { kind: 'slot-vote', args: `${vote[1]} ${vote[2]}` };
    const invite = /^mi:([^:]+):([1-9]\d{0,9})$/u.exec(event.input.data);
    if (invite) return { kind: 'meet-invite', args: invite[1]!, approvalVersion: Number(invite[2]) };
    const change = /^mc:([^:]+):([1-9]\d{0,9})$/u.exec(event.input.data);
    if (change) return { kind: 'meet-change', args: change[1]!, approvalVersion: Number(change[2]) };
    const book = /^mb:([^:]+)$/u.exec(event.input.data);
    return book ? { kind: 'meet-book', args: book[1]! } : null;
  }
  if (event.input.kind !== 'text') return null;
  const text = event.input.text.trim();
  const deep = /^\/start(?:@\w+)?\s+slot_([^\s]*)$/iu.exec(text);
  if (deep) return { kind: 'slot-view', args: deep[1]! };
  const command = /^\/(free|meet(?:-status|-cancel|-book|-invite|-move)?|slot-(?:view|vote|email|withdraw))(?:@\w+)?(?=\s|$)/iu.exec(text);
  if (command) return { kind: command[1]!.toLowerCase() as Command['kind'], args: text.slice(command[0].length).trim() };
  const availability = calendarAvailabilityIntent(text);
  return availability ? { kind: availability.kind, args: '', availability } : null;
}

export function formatSlot(slot: Slot, timezone: string): string {
  const clock = localClock(timezone);
  const start = localMinute(clock, Date.parse(slot.start)).replace('T', ' ');
  const endLocal = localMinute(clock, Date.parse(slot.end));
  const end = endLocal.slice(0, 10) === start.slice(0, 10) ? endLocal.slice(11) : endLocal.replace('T', ' ');
  return `${start}–${end} ${timezone}`;
}

function formatOptions(proposal: { slots: Slot[]; timezone: string }): string {
  return proposal.slots.map((slot, index) => `${index + 1}. ${formatSlot(slot, proposal.timezone)}`).join('\n');
}

function guestTitleLanguage(title: string): Language {
  return /[әғқңөұүһі]/iu.test(title) ? 'kk' : /[а-яё]/iu.test(title) ? 'ru' : 'en';
}

function guestStatusReply(status: MeetingGuestStatus, language: Language): AgentReply {
  const copy = guestStatusCopy[language];
  const lines = [status.title, copy[status.state]];
  if (status.slot) {
    const time = formatSlot(status.slot, status.timezone);
    lines.push(status.state === 'change-pending' ? `${copy.lastVerified} · ${time}` : time);
  }
  return { text: lines.join('\n') };
}

function acceptedReply(proposal: { selectedSlot?: number | null; slots: Slot[]; timezone: string }, copy: Copy, capability: string): AgentReply {
  const slot = proposal.selectedSlot == null ? undefined : proposal.slots[proposal.selectedSlot];
  return { text: slot ? `${copy.guestSaved} · ${formatSlot(slot, proposal.timezone)}\n\n${copy.shareAddress}\n/slot_email ${capability} name@example.com`
    : copy.guestPass };
}

function parseWindow(text: string, kind: 'meet' | 'free', timezone: string, now: Date) {
  const match = availabilityForm.exec(text);
  if (!match || !z.iso.date().safeParse(match[1]).success) return null;
  const [, day, from, to, durationText, rawTitle] = match;
  if (!day || !from || !to || !durationText || (kind === 'meet') !== (rawTitle !== undefined)) return null;
  const title = rawTitle?.trim().normalize('NFC') ?? '';
  const duration = Number(durationText) * minute;
  const clock = localClock(timezone);
  const today = localMinute(clock, now.getTime()).slice(0, 10);
  if (day < today || Date.parse(day) - Date.parse(today) > 14 * dayMs || (kind === 'meet' && !title) || title.length > 120
    || /[\p{Cc}\p{Cf}]/u.test(title) || duration < 15 * minute || duration > 120 * minute || duration % (15 * minute)) return null;
  const fromLocal = Date.parse(`${day}T${from}:00Z`);
  const toLocal = Date.parse(`${day}T${to}:00Z`);
  const start = unambiguousLocalMinute(clock, `${day}T${from}`);
  const end = unambiguousLocalMinute(clock, `${day}T${to}`);
  if (start === null || end === null || !(end > start) || end <= now.getTime() || toLocal - fromLocal > 12 * 60 * minute) return null;
  return { title, duration, clock, fromLocal, toLocal, start, end };
}

function intervals(busy: Slot[]) {
  return busy.map(({ start, end }) => ({ start: Date.parse(start), end: Date.parse(end) }));
}

function overlaps(start: number, end: number, busy: ReturnType<typeof intervals>) {
  return busy.some((item) => start < item.end && end > item.start);
}

function availableSlots(window: NonNullable<ReturnType<typeof parseWindow>>, busy: ReturnType<typeof intervals>, now: Date,
  preferences?: SchedulingPreferences): Slot[] {
  const slots: Slot[] = [];
  let next = window.fromLocal;
  for (let offset = window.fromLocal; offset + window.duration <= window.toLocal && slots.length < 3; offset += 15 * minute) {
    if (offset < next) continue;
    if (preferences && !allowsLocalSlot(preferences, offset, window.duration / minute)) continue;
    const localStart = new Date(offset).toISOString().slice(0, 16);
    const localEnd = new Date(offset + window.duration).toISOString().slice(0, 16);
    const start = unambiguousLocalMinute(window.clock, localStart);
    const end = unambiguousLocalMinute(window.clock, localEnd);
    if (start === null || end === null || start <= now.getTime() || end - start !== window.duration || overlaps(start, end, busy)) continue;
    slots.push({ start: new Date(start).toISOString(), end: new Date(end).toISOString() });
    next = offset + window.duration;
  }
  return slots;
}

export function meetingAvailability(args: string, kind: 'meet' | 'free', timezone: string, now: Date) {
  const window = parseWindow(args, kind, timezone, now);
  if (!window) return null;
  return {
    title: window.title,
    checkedWindow: { start: new Date(window.start).toISOString(), end: new Date(window.end).toISOString() },
    slots: (busy: Slot[], checkedAt: Date, preferences?: SchedulingPreferences) => availableSlots(window, intervals(busy), checkedAt,
      hasSchedulingPreferences(preferences) ? preferences : undefined),
  };
}

function share(proposal: MeetingProposal, username?: string) {
  return username && /^[A-Za-z][A-Za-z0-9_]{4,31}$/u.test(username)
    ? `https://t.me/${username}?start=slot_${proposal.token}` : `/slot_view ${proposal.token}`;
}

function selectedSlot(proposal: MeetingProposal): Slot | undefined {
  return proposal.selectedSlot == null ? undefined : proposal.slots[proposal.selectedSlot];
}

function currentSlot(proposal: MeetingProposal): Slot | undefined {
  const current = proposal.meetingChange?.current;
  return current ? ('cancelled' in current ? undefined : current) : selectedSlot(proposal);
}

function organizerReply(proposal: MeetingProposal, copy: Copy, username?: string): AgentReply {
  const { id, timezone, state, booking } = proposal;
  const selected = currentSlot(proposal);
  if (state === 'cancelled' || state === 'expired') return { text: copy[state] };
  if (state === 'booked') {
    const lifecycle = proposal.meetingChange;
    if (lifecycle?.current && 'cancelled' in lifecycle.current) return { text: `${copy.calendarCancelled} · ${proposal.title}` };
    if (!selected || !booking) return { text: copy.missing };
    const invitation = proposal.invitation;
    const invited = invitation?.attempt?.stage === 'verified';
    const heading = titleLinkLine(`${lifecycle?.current ? copy.moved : copy.booked} · `, proposal.title, '', booking.url);
    return joinReplyLines([heading, formatSlot(selected, timezone),
      ...(invited ? [`${copy.inviteVerified} ${invitation.email}`] : []), ...(typeof heading === 'string' ? [booking.id] : []),
      invited ? `${tap('meet_move', id)}\n${tap('meet_cancel', id)}` : tap('meet_invite', id)]);
  }
  if (state === 'booking') return { text: `${copy.pending}\n${tap('meet_book', id)}` };
  if (state === 'answered') return selected
    ? { text: `${proposal.title}\n${copy.picked} · ${formatSlot(selected, timezone)}\n${tap('meet_book', id)}\n${tap('meet_cancel', id)}`,
      buttons: [{ text: copy.book, data: `mb:${id}` }] }
    : { text: `${proposal.title}\n${copy.passed}\n${tap('meet_cancel', id)}` };
  const expiry = localMinute(localClock(timezone), proposal.expiresAt.getTime()).replace('T', ' ');
  return { text: `${copy.proposal} · ${proposal.title}\n${formatOptions(proposal)}\n\n${copy.share}\n${share(proposal, username)}\n`
    + `${copy.expires} ${expiry} ${timezone}\n\n${copy.waiting}\n${tap('meet_status', id)}\n${tap('meet_cancel', id)}` };
}

function verifiedHold(found: GoogleEvent | null, proposal: { title: string }, slot: Slot): found is GoogleEvent {
  return Boolean(found && found.id && found.status !== 'cancelled' && !found.recurring && found.title === proposal.title
    && found.visibility === 'private' && Date.parse(found.start) === Date.parse(slot.start) && Date.parse(found.end) === Date.parse(slot.end));
}

export async function isMeetingSlotAvailable(google: Pick<Calendar, 'readPrimaryBusy'>, slot: Slot): Promise<boolean> {
  const busy = await google.readPrimaryBusy?.(slot.start, slot.end);
  return Boolean(busy && !overlaps(Date.parse(slot.start), Date.parse(slot.end), intervals(busy)));
}

export async function dispatchMeetingHold(google: Pick<Calendar, 'createEvent'>, target: { title: string; timezone: string },
  slot: Slot, operation: string, silent = false): Promise<boolean> {
  try {
    await google.createEvent({ title: target.title, start: slot.start, end: slot.end, timeZone: target.timezone,
      visibility: 'private', ...(silent ? { disableReminders: true } : {}) }, operation);
  } catch (error) {
    if (!(error instanceof GoogleApiError)) throw error;
    if ([400, 401, 403, 404, 410, 422, 429].includes(error.status)) return false;
  }
  return true;
}

export async function readMeetingHold(google: Pick<Calendar, 'findEventByOperation'>, target: { title: string },
  slot: Slot, operation: string, silent = false): Promise<GoogleEvent | null> {
  let found: GoogleEvent | null;
  try {
    found = silent ? await google.findEventByOperation(operation, { requirePrivateUninvited: true, requireRemindersDisabled: true })
      : await google.findEventByOperation(operation);
  } catch (error) {
    if (error instanceof GoogleApiError) return null;
    throw error;
  }
  return verifiedHold(found, target, slot) ? found : null;
}

async function reserve(proposal: MeetingProposal, identity: MeetingCoordinationIdentity, options: Options, copy: Copy, now: Date): Promise<AgentReply> {
  if (proposal.state === 'booked') return organizerReply(proposal, copy);
  if (proposal.state === 'cancelled' || proposal.state === 'expired') return { text: copy[proposal.state] };
  const slot = proposal.selectedSlot == null ? undefined : proposal.slots[proposal.selectedSlot];
  if (!slot) return { text: copy.awaiting };
  const { id } = proposal;
  const google = await options.google();
  if (!google?.readPrimaryBusy) return { text: copy.google };
  if (google.binding !== proposal.calendarBinding) return { text: copy.binding };
  const operation = `meeting-hold:${id}`;

  if (proposal.state === 'answered') {
    if (Date.parse(slot.start) <= now.getTime()) return { text: copy.expired };
    let available: boolean;
    try { available = await isMeetingSlotAvailable(google, slot); }
    catch (error) { if (error instanceof GoogleApiError) return { text: copy.unavailable }; throw error; }
    if (!available) return { text: copy.busy };
    await options.checkLease();
    if (!await options.isActive()) return { text: agentMessages().inactive };
    const claim = await options.store.beginBooking(identity, id);
    if (!claim) return { text: copy.missing };
    if (claim.proposal.state === 'booked') return organizerReply(claim.proposal, copy);
    if (claim.claimed) {
      await options.checkLease();
      if (!await dispatchMeetingHold(google, proposal, slot, operation)) {
        await options.checkLease();
        await options.store.resetBooking(identity, id);
        return { text: copy.rejected };
      }
    }
  }

  const found = await readMeetingHold(google, proposal, slot, operation);
  if (!found) return { text: `${copy.pending}\n${tap('meet_book', id)}` };
  await options.checkLease();
  const booked = await options.store.finishBooking(identity, id, { id: found.id, url: found.url });
  return booked ? organizerReply(booked, copy) : { text: copy.missing };
}

async function inviteMeeting(proposal: MeetingProposal, approvalVersion: number | undefined, identity: MeetingCoordinationIdentity,
  options: Options, copy: Copy, now: Date): Promise<AgentReply> {
  const { id, invitation, booking } = proposal;
  const command = `${tap('meet_invite', id)}`;
  const stale = { text: `${copy.inviteStale}\n${command}` };
  const pending = { text: `${copy.invitePending}\n${command}` };
  const slot = proposal.selectedSlot == null ? undefined : proposal.slots[proposal.selectedSlot];
  if (proposal.state !== 'booked' || !booking || !slot) return { text: copy.inviteNeedHold };
  const attempt = invitation?.attempt;
  if (approvalVersion !== undefined && approvalVersion !== attempt?.approvalVersion) return stale;
  if (!invitation) return { text: copy.addressMissing };
  const details = `${invitation.email}\n${proposal.title}\n${formatSlot(slot, proposal.timezone)}`;
  const heading = titleLinkLine(`${copy.inviteVerified} ${invitation.email}\n`, proposal.title, '', booking.url);
  const verified = joinReplyLines([heading, formatSlot(slot, proposal.timezone), ...(typeof heading === 'string' ? [booking.id] : [])]);
  const track = () => options.rsvp?.watch(identity, { kind: 'single', meetingId: id, eventId: booking.id, binding: proposal.calendarBinding,
    title: proposal.title, timezone: proposal.timezone, start: (currentSlot(proposal) ?? slot).start, end: (currentSlot(proposal) ?? slot).end,
    emails: [invitation.email] }).catch(() => undefined);
  if (attempt?.stage === 'verified') await track();
  if (attempt?.stage === 'verified') return proposal.meetingChange?.current ? organizerReply(proposal, copy) : verified;
  if (attempt?.stage !== 'dispatching' && (proposal.expiresAt <= now || Date.parse(slot.start) <= now.getTime())) return stale;
  const google = await options.google();
  if (!google?.meetingInvitations) return { text: copy.google };
  if (google.binding !== proposal.calendarBinding) return { text: copy.binding };

  const { meetingInvitations: invites } = google;
  const target: GoogleMeetingInvitationTarget = { holdId: booking.id, holdOperationId: `meeting-hold:${id}`,
    title: proposal.title, ...slot, timeZone: proposal.timezone, email: invitation.email };
  if (attempt?.stage !== 'dispatching') {
    let etag: string;
    try { etag = await invites.prepare(target); }
    catch (error) {
      if (error instanceof GoogleApiError) return approvalVersion === undefined ? { text: copy.inviteUnavailable } : stale;
      throw error;
    }
    await options.checkLease();
    if (!await options.isActive()) return { text: agentMessages().inactive };
    if (approvalVersion === undefined) {
      const prepared = await options.store.prepareInvitation(identity, id, proposal.version, etag);
      const preview = prepared?.invitation?.attempt;
      if (!preview || preview.stage !== 'preview') return stale;
      return { text: `${copy.invitePreview}\n${details}`, buttons: [{ text: copy.inviteConfirm, data: `mi:${id}:${preview.approvalVersion}` }] };
    }
    if (!attempt || etag !== attempt.etag) return stale;
    const claim = await options.store.claimInvitation(identity, id, approvalVersion);
    if (!claim) return stale;
    if (claim.proposal.invitation?.attempt?.stage === 'verified') return verified;
    if (claim.claimed) {
      await options.checkLease();
      try { await invites.dispatch(target, attempt.etag, attempt.id); }
      catch (error) {
        if (!(error instanceof GoogleApiError)) throw error;
        if ([400, 401, 403, 404, 410, 412, 422, 429].includes(error.status)) {
          await options.checkLease();
          await options.store.resetInvitation(identity, id, approvalVersion);
          return stale;
        }
      }
    }
  }

  if (!attempt) return stale;
  let found: GoogleEvent | null;
  try { found = await invites.verify(target, attempt.etag, attempt.id); }
  catch (error) { if (error instanceof GoogleApiError) found = null; else throw error; }
  if (found?.id !== booking.id || !verifiedHold(found, proposal, slot)) return pending;
  await options.checkLease();
  if (!await options.store.finishInvitation(identity, id, attempt.approvalVersion)) return pending;
  await track();
  return verified;
}

export function newMeetingSlot(value: string, proposal: { timezone: string }, slot: Slot, now: Date): Slot | null {
  const match = moveForm.exec(value);
  if (!match || !z.iso.date().safeParse(match[1]).success) return null;
  const [, day, time] = match;
  const clock = localClock(proposal.timezone);
  const today = localMinute(clock, now.getTime()).slice(0, 10);
  if (Date.parse(day!) - Date.parse(today) > 14 * dayMs) return null;
  const start = unambiguousLocalMinute(clock, `${day}T${time}`);
  const previousStart = Date.parse(slot.start);
  if (start === null || start <= now.getTime() || start === previousStart) return null;
  const duration = Date.parse(slot.end) - previousStart;
  return { start: new Date(start).toISOString(), end: new Date(start + duration).toISOString() };
}

async function changeMeeting(proposal: MeetingProposal, requested: GoogleInvitedMeetingChange | undefined,
  approvalVersion: number | undefined, identity: MeetingCoordinationIdentity, options: Options, copy: Copy, now: Date): Promise<AgentReply> {
  const { id, booking, invitation, meetingChange } = proposal;
  const invite = invitation?.attempt;
  const original = selectedSlot(proposal);
  if (proposal.state !== 'booked' || !booking || !invitation || invite?.stage !== 'verified' || !original) {
    return { text: copy.needInvited };
  }
  const attempt = meetingChange?.attempt;
  const progress = (message: string) => ({ text: `${message}\n${tap('meet_status', id)}` });
  if (approvalVersion !== undefined && approvalVersion !== attempt?.approvalVersion) return progress(copy.changeStale);
  if (approvalVersion !== undefined && attempt?.stage === 'verified') return organizerReply(proposal, copy);

  const reconciling = attempt?.stage === 'dispatching';
  const slot = reconciling ? attempt.from : currentSlot(proposal);
  if (!slot) return organizerReply(proposal, copy);
  const change = reconciling || approvalVersion !== undefined ? attempt?.change : requested;
  if (!change) return organizerReply(proposal, copy);
  if (!reconciling && Date.parse(slot.start) <= now.getTime()) return { text: copy.changeElapsed };
  if (!reconciling && change.kind === 'move' && Date.parse(change.start) <= now.getTime()) return progress(copy.changeStale);
  const google = await options.google();
  if (!google?.invitedMeetingChanges) return { text: copy.google };
  if (google.binding !== proposal.calendarBinding) return { text: copy.binding };
  const { invitedMeetingChanges: changes } = google;
  const target: GoogleInvitedMeetingTarget = { holdId: booking.id, holdOperationId: `meeting-hold:${id}`,
    title: proposal.title, ...slot, timeZone: proposal.timezone, email: invitation.email,
    invitedStart: original.start, invitedEnd: original.end, invitationEtag: invite.etag, invitationId: invite.id };

  if (!reconciling && approvalVersion === undefined) {
    let etag: string;
    try { etag = await changes.prepare(target, change); }
    catch (error) {
      if (error instanceof GoogleApiError) return { text: error.reason === 'busy' ? copy.changeBusy : copy.changeCheck };
      throw error;
    }
    await options.checkLease();
    if (!await options.isActive()) return { text: agentMessages().inactive };
    const prepared = await options.store.prepareMeetingChange(identity, id, proposal.version, etag, change);
    const preview = prepared?.meetingChange?.attempt;
    if (!preview || preview.stage !== 'preview') return progress(copy.changeStale);
    const moving = preview.change.kind === 'move';
    const text = [moving ? copy.movePreview : copy.cancelPreview, proposal.title, invitation.email,
      `${copy.before} · ${formatSlot(preview.from, proposal.timezone)}`];
    if (preview.change.kind === 'move') text.push(`${copy.after} · ${formatSlot(preview.change, proposal.timezone)}`);
    text.push(copy.notify);
    return { text: text.join('\n'), buttons: [{ text: moving ? copy.confirmMove : copy.confirmCancel,
      data: `mc:${id}:${preview.approvalVersion}` }] };
  }

  if (!attempt) return progress(copy.changeStale);
  if (!reconciling) {
    await options.checkLease();
    if (!await options.isActive()) return { text: agentMessages().inactive };
    const claim = await options.store.claimMeetingChange(identity, id, attempt.approvalVersion);
    if (!claim) return progress(copy.changeStale);
    if (claim.proposal.meetingChange?.attempt?.stage === 'verified') return organizerReply(claim.proposal, copy);
    if (claim.claimed) {
      await options.checkLease();
      try { await changes.dispatch(target, change, attempt.etag, attempt.id); }
      catch (error) {
        if (!(error instanceof GoogleApiError)) throw error;
        if (error.reason === 'busy' || [400, 401, 403, 404, 410, 412, 422, 429].includes(error.status)) {
          await options.checkLease();
          await options.store.resetMeetingChange(identity, id, attempt.approvalVersion);
          return progress(error.reason === 'busy' ? copy.changeBusy : copy.changeStale);
        }
      }
    }
  }

  let verified: boolean;
  try { verified = await changes.verify(target, change, attempt.etag, attempt.id); }
  catch (error) { if (error instanceof GoogleApiError) verified = false; else throw error; }
  if (!verified) return progress(copy.changePending);
  await options.checkLease();
  const applied = await options.store.finishMeetingChange(identity, id, attempt.approvalVersion);
  return applied ? organizerReply(applied, copy) : progress(copy.changePending);
}

export async function meetingCoordinationCommand(event: ChannelEvent, options: Options): Promise<AgentReply | null> {
  const command = parseCommand(event);
  if (!command) return null;
  const { store } = options;
  const identity = { accountId: event.accountId, senderId: event.senderId };
  if (command.kind === 'slot-email' || command.kind === 'slot-withdraw') {
    const [capability, value, extra] = command.args.split(/\s+/u);
    const withdrawal = command.kind === 'slot-withdraw';
    const address = invitationAddress.safeParse(value);
    const copy = strings[await options.guestLanguage?.() ?? 'en'];
    if (!capability || !token.test(capability) || extra !== undefined || (withdrawal ? value !== undefined
      : !address.success || address.data.toLowerCase() === 'name@example.com')) return { text: copy.guestUnavailable };
    await options.checkLease();
    const result = await store.setInvitationAddress(identity, capability, withdrawal ? null : address.data ?? null, event.receivedAt);
    if (result === 'saved') return { text: `${copy.addressSaved}\n/slot_withdraw ${capability}` };
    if (result === 'withdrawn') return { text: copy.addressWithdrawn };
    return { text: result === 'locked' ? copy.addressLocked : copy.guestUnavailable };
  }
  if (command.kind === 'slot-view' || command.kind === 'slot-vote') {
    const [capability, answer, extra] = command.args.split(/\s+/u);
    if (!token.test(capability ?? '') || extra !== undefined || (command.kind === 'slot-view' ? answer !== undefined : !/^(?:[123]|no)$/u.test(answer ?? ''))) {
      return { text: strings.en.guestUnavailable };
    }
    await options.checkLease();
    const proposal = command.kind === 'slot-view' ? await store.view(identity, capability!)
      : await store.vote(identity, capability!, answer === 'no' ? null : Number(answer) - 1, event.receivedAt);
    const status = !proposal && command.kind === 'slot-view' ? await store.guestStatus(identity, capability!) : null;
    const title = proposal?.title ?? status?.title ?? '';
    const language = await options.guestLanguage?.() ?? event.languageHint ?? guestTitleLanguage(title);
    await options.checkLease();
    if (status) return guestStatusReply(status, language);
    const copy = strings[language];
    if (!proposal) return { text: copy.guestUnavailable };
    if (proposal.state === 'answered') return acceptedReply(proposal, copy, capability!);
    return { text: `${proposal.title}\n${formatOptions(proposal)}\n\n${copy.guest}`,
      buttons: [...proposal.slots.map((_slot, index) => ({ text: String(index + 1), data: `mv:${capability}:${index + 1}` })),
        { text: copy.passButton, data: `mv:${capability}:no` }] };
  }

  if (!await options.isActive()) return { text: agentMessages(command.availability?.language).inactive };
  const { timezone, language = command.availability?.language ?? 'en' } = await options.settings();
  const copy = strings[language];
  const now = options.now ?? new Date();
  if (command.kind !== 'meet' && command.kind !== 'free') {
    const moveArgs = command.kind === 'meet-move' ? /^(\S+)\s+(.+)$/u.exec(command.args) : null;
    const id = command.kind === 'meet-move' ? moveArgs?.[1] : command.args;
    if (!id || !z.uuid().safeParse(id).success) return { text: command.kind === 'meet-move' ? copy.moveHelp : copy.missing };
    await options.checkLease();
    if (command.kind === 'meet-cancel') {
      const cancelled = await store.cancel(identity, id);
      if (cancelled) return { text: copy.cancelled };
    }
    const proposal = await store.get(identity, id);
    if (!proposal) return { text: copy.missing };
    if (command.kind === 'meet-change' || (command.kind === 'meet-status' && proposal.meetingChange?.attempt?.stage === 'dispatching')) {
      return changeMeeting(proposal, undefined, command.approvalVersion, identity, options, copy, now);
    }
    if (command.kind === 'meet-status' && proposal.invitation?.attempt?.stage === 'dispatching') {
      return inviteMeeting(proposal, undefined, identity, options, copy, now);
    }
    if (command.kind === 'meet-cancel') return changeMeeting(proposal, { kind: 'cancel' }, undefined, identity, options, copy, now);
    if (command.kind === 'meet-move') {
      if (proposal.meetingChange?.attempt?.stage === 'dispatching') {
        return changeMeeting(proposal, undefined, undefined, identity, options, copy, now);
      }
      const slot = currentSlot(proposal);
      if (!slot) return organizerReply(proposal, copy, options.botUsername);
      const moved = newMeetingSlot(moveArgs![2]!, proposal, slot, now);
      return moved ? changeMeeting(proposal, { kind: 'move', ...moved }, undefined, identity, options, copy, now) : { text: copy.moveHelp };
    }
    if (command.kind === 'meet-invite') return inviteMeeting(proposal, command.approvalVersion, identity, options, copy, now);
    return command.kind === 'meet-book' ? reserve(proposal, identity, options, copy, now)
      : organizerReply(proposal, copy, options.botUsername);
  }
  await options.checkLease();
  if (command.kind === 'meet') {
    const previous = await store.findByRequest(identity, event.eventId);
    if (previous) return organizerReply(previous, copy, options.botUsername);
  }
  const args = command.availability ? availabilityArguments(command.availability, event.receivedAt, timezone) : command.args;
  const window = args && meetingAvailability(args, command.kind, timezone, now);
  if (!window) return { text: command.kind === 'free' ? copy.freeHelp : copy.help };
  const google = await options.google();
  if (!google?.readPrimaryBusy) return { text: copy.google };
  const { checkedWindow } = window;
  let busy: Slot[];
  try { busy = await google.readPrimaryBusy(checkedWindow.start, checkedWindow.end); }
  catch (error) { if (error instanceof GoogleApiError) return { text: copy.unavailable }; throw error; }
  await options.checkLease();
  if (!await options.isActive()) return { text: agentMessages(language).inactive };
  const checkedAt = options.now ?? new Date();
  const unconstrained = window.slots(busy, checkedAt);
  if (command.kind === 'free') {
    const slots = unconstrained;
    const range = `${copy.checkedWindow} · ${formatSlot(checkedWindow, timezone)}`;
    return { text: slots.length ? `${copy.free}\n${range}\n${formatOptions({ slots, timezone })}` : `${range}\n${copy.noSlots}` };
  }
  // Slots offered to a guest respect the organizer's remembered day off and working hours.
  const preferences = await options.schedulingPreferences?.();
  const slots = hasSchedulingPreferences(preferences) ? window.slots(busy, checkedAt, preferences) : unconstrained;
  const filtered = slots.length !== unconstrained.length || slots.some((slot, index) => slot.start !== unconstrained[index]?.start);
  if (!slots.length) return { text: filtered ? `${copy.noSlots}\n${copy.memoryFiltered}` : copy.noSlots };
  const expiresAt = new Date(Math.min(checkedAt.getTime() + 7 * dayMs, Date.parse(slots[0]!.start)));
  const proposal = await store.prepare(identity, event.eventId, { title: window.title, timezone, slots, expiresAt, calendarBinding: google.binding }, event.receivedAt);
  if (!proposal) return { text: copy.missing };
  const reply = organizerReply(proposal, copy, options.botUsername);
  return filtered ? { ...reply, text: `${reply.text}\n\n${copy.memoryFiltered}` } : reply;
}
