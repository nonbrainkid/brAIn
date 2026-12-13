import type { AgentReply } from './agent.js';
import { parseCallRequest, type CallLanguage } from './call-rules.js';
import { defaultCallDelayMinutes, maskPhone, maxCallsPerDay, normalizePhone, type CallSettings } from './call-store.js';

export const callContactCommand = '/calls-contact'; // internal-command: never printed

const copy = {
  en: {
    unavailable: 'Phone calls for missed reminders are not available yet. For now I’ll keep reminding you here in the chat.',
    status: (s: CallSettings) => [
      `Calls for missed reminders: ${s.callByDefault ? `on — I call if you haven’t tapped “Seen” within ${s.delayMinutes} min` : 'off'}.`,
      s.phone ? `Verified number: ${maskPhone(s.phone)}.` : 'No verified number yet.',
      `Limits: at most ${maxCallsPerDay} calls a day, one per reminder, never at night (23:00–08:00) unless you asked for that specific reminder.`,
    ].join('\n'),
    help: 'Say “call me if I miss a reminder”, “stop calling me”, “delete my number”, or /calls 30 to change the wait (5–120 min). You can also end a reminder with “and call me if I don’t read it”.',
    needNumber: 'To call you I need your own number. Tap the button below to share your contact — I only accept your own.',
    button: 'Share my number',
    saved: (phone: string) => `Number ${maskPhone(phone)} is verified.`,
    savedRule: (minutes: number) => `I’ll call if you haven’t tapped “Seen” within ${minutes} min.`,
    foreign: 'That contact isn’t yours. I only accept your own number, so nobody else can be called.',
    badNumber: 'I couldn’t read that number. Try again with the button.',
    enabled: (minutes: number) => `Done. If you haven’t tapped “Seen” within ${minutes} min, I’ll call you.`,
    disabled: 'Okay, I won’t call you. I’ll only message you here.',
    delay: (minutes: number) => `Okay, I’ll wait ${minutes} min before calling.`,
    removed: 'Your number is deleted and calls are off.',
    noNumber: 'I don’t have a number saved.',
    badDelay: 'Choose a wait between 5 and 120 minutes.',
  },
  ru: {
    unavailable: 'Звонки при пропущенных напоминаниях пока недоступны. Пока напоминаю только здесь, в чате.',
    status: (s: CallSettings) => [
      `Звонки при пропущенных напоминаниях: ${s.callByDefault ? `включены — позвоню, если не нажмёте «Прочитано» в течение ${s.delayMinutes} мин.` : 'выключены'}.`,
      s.phone ? `Подтверждённый номер: ${maskPhone(s.phone)}.` : 'Подтверждённого номера пока нет.',
      `Ограничения: не больше ${maxCallsPerDay} звонков в сутки, один на напоминание, ночью (23:00–08:00) не звоню — кроме напоминания, о котором вы просили позвонить отдельно.`,
    ].join('\n'),
    help: 'Скажите «звони мне, если я не прочитаю напоминание», «не звони мне», «удали мой номер» или /calls 30, чтобы изменить ожидание (5–120 мин.). Можно и в конце напоминания: «…и позвони, если не прочитаю».',
    needNumber: 'Чтобы позвонить, мне нужен ваш собственный номер. Нажмите кнопку ниже и поделитесь контактом — чужой номер я не приму.',
    button: 'Поделиться номером',
    saved: (phone: string) => `Номер ${maskPhone(phone)} подтверждён.`,
    savedRule: (minutes: number) => `Позвоню, если не нажмёте «Прочитано» в течение ${minutes} мин.`,
    foreign: 'Это не ваш контакт. Я принимаю только ваш собственный номер, чтобы нельзя было позвонить кому-то другому.',
    badNumber: 'Не получилось прочитать номер. Попробуйте ещё раз кнопкой.',
    enabled: (minutes: number) => `Готово. Если не нажмёте «Прочитано» в течение ${minutes} мин., я позвоню.`,
    disabled: 'Хорошо, звонить не буду. Буду писать только здесь.',
    delay: (minutes: number) => `Хорошо, буду ждать ${minutes} мин. перед звонком.`,
    removed: 'Номер удалён, звонки выключены.',
    noNumber: 'Сохранённого номера нет.',
    badDelay: 'Выберите ожидание от 5 до 120 минут.',
  },
  kk: {
    unavailable: 'Өткізіп алынған еске салғыштар үшін қоңыраулар әзірге қолжетімсіз. Әзірге осы чатта еске салып отырамын.',
    status: (s: CallSettings) => [
      `Өткізіліп алынған еске салғыштар үшін қоңыраулар: ${s.callByDefault ? `қосулы — ${s.delayMinutes} минут ішінде «Оқыдым» баспасаң, қоңырау шаламын` : 'өшірулі'}.`,
      s.phone ? `Расталған нөмір: ${maskPhone(s.phone)}.` : 'Расталған нөмір әзірге жоқ.',
      `Шектеулер: тәулігіне ${maxCallsPerDay} қоңыраудан артық емес, әр еске салғышқа біреу, түнде (23:00–08:00) шалмаймын, тек өзің нақты сұраған еске салғыш болса ғана.`,
    ].join('\n'),
    help: '«Еске салғышты оқымасам, маған қоңырау шал», «қоңырау шалма», «нөмірімді жой» деп жаз немесе /calls 30 (5–120 мин).',
    needNumber: 'Қоңырау шалу үшін өз нөмірің керек. Төмендегі батырманы басып, контактіңмен бөліс — басқаның нөмірін қабылдамаймын.',
    button: 'Нөмірімді жіберу',
    saved: (phone: string) => `${maskPhone(phone)} нөмірі расталды.`,
    savedRule: (minutes: number) => `${minutes} минут ішінде «Оқыдым» баспасаң, қоңырау шаламын.`,
    foreign: 'Бұл сенің контактің емес. Тек өз нөміріңді қабылдаймын, басқа адамға қоңырау шалынбауы үшін.',
    badNumber: 'Нөмірді оқи алмадым. Батырма арқылы қайталап көр.',
    enabled: (minutes: number) => `Дайын. ${minutes} минут ішінде «Оқыдым» баспасаң, қоңырау шаламын.`,
    disabled: 'Жақсы, қоңырау шалмаймын. Тек осы чатқа жазамын.',
    delay: (minutes: number) => `Жақсы, қоңырау алдында ${minutes} минут күтемін.`,
    removed: 'Нөмір жойылды, қоңыраулар өшірулі.',
    noNumber: 'Сақталған нөмір жоқ.',
    badDelay: '5 пен 120 минут арасында таңда.',
  },
} satisfies Record<CallLanguage, Record<string, unknown>>;

export interface CallCommandStore {
  get(subject: string): Promise<CallSettings>;
  setPhone(subject: string, phone: string): Promise<void>;
  removePhone(subject: string): Promise<boolean>;
  setRule(subject: string, rule: { callByDefault?: boolean; delayMinutes?: number }): Promise<void>;
}

export type CallCommandOptions = {
  subject: string;
  store: CallCommandStore;
  /** True when VOICE_CALLS_ENABLED and the provider credentials are configured. */
  available: boolean;
  /** Accept a shared contact even with reminder calls off: the voice agent (VOICE_LIVE_ENABLED) calls only this verified number. */
  acceptContact?: boolean;
  checkAccess(): Promise<void>;
  language?: () => Promise<CallLanguage | undefined>;
};

function direct(event: { provenance: string; chatId: string; senderId: string }): boolean {
  return event.provenance === 'direct' && event.chatId === event.senderId;
}

/**
 * Settings, the shared contact and the number removal. Only direct private messages from the owner.
 * A shared contact is accepted only when its user_id is the sender's own Telegram ID, so brAIn can
 * never be pointed at somebody else's phone.
 */
export async function callCommand(event: import('./channels.js').ChannelEvent, options: CallCommandOptions): Promise<AgentReply | null> {
  if (!direct(event)) return null;
  const configured = await options.language?.();

  if (event.sharedContact) {
    const words = copy[configured ?? event.languageHint ?? 'en'];
    await options.checkAccess();
    if (!options.available && !options.acceptContact) return { text: words.unavailable };
    if (event.sharedContact.userId !== event.senderId) return { text: words.foreign };
    const phone = normalizePhone(event.sharedContact.phoneNumber);
    if (!phone) return { text: words.badNumber };
    await options.store.setPhone(options.subject, phone);
    const settings = await options.store.get(options.subject);
    return { text: settings.callByDefault ? `${words.saved(phone)} ${words.savedRule(settings.delayMinutes)}` : words.saved(phone) };
  }

  if (event.input.kind !== 'text') return null;
  const request = parseCallRequest(event.input.text);
  if (!request) return null;
  const language: CallLanguage = configured ?? ('language' in request ? request.language : undefined) ?? event.languageHint ?? 'en';
  const words = copy[language];
  await options.checkAccess();
  if (request.kind === 'remove-number') {
    // Removal always works, even with calls switched off: stored data must be deletable.
    return { text: await options.store.removePhone(options.subject) ? words.removed : words.noNumber };
  }
  if (!options.available) return { text: words.unavailable };
  const settings = await options.store.get(options.subject);
  switch (request.kind) {
    case 'status':
      return { text: `${words.status(settings)}\n${words.help}` };
    case 'disable':
      await options.store.setRule(options.subject, { callByDefault: false });
      return { text: words.disabled };
    case 'delay':
      await options.store.setRule(options.subject, { delayMinutes: request.minutes });
      return { text: words.delay(request.minutes) };
    case 'enable': {
      const delayMinutes = request.delayMinutes ?? settings.delayMinutes ?? defaultCallDelayMinutes;
      await options.store.setRule(options.subject, { callByDefault: true, delayMinutes });
      if (!settings.phone) {
        return { text: `${words.enabled(delayMinutes)}\n${words.needNumber}`, contactRequest: { button: words.button } };
      }
      return { text: words.enabled(delayMinutes) };
    }
  }
}
