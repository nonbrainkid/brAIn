/** Short replies in the assistant's own voice. Every reply says what was understood and offers one next step. */
export type AssistantLanguage = 'en' | 'ru' | 'kk';
export type Connections = { google: boolean; notion: boolean };

/** Telegram callback data for “Connect Google”. The Google connection command treats it like /google. */
export const connectGoogleData = 'g:connect';
/** Telegram callback data that drops the pending clarification. */
export const cancelQuestionData = 'q:x';

const capabilitiesRequest = new RegExp('^(?:(?:а|ну|и|hey|hi|привет|сәлем)[,!]?\\s+)?(?:'
  + 'что (?:ты )?(?:умеешь|можешь)(?: делать)?|чем (?:ты )?(?:можешь )?(?:мне )?(?:помочь|полезен|занимаешься)|что ты такое|кто ты|'
  + 'what (?:can|do) you do|what are you(?: able to do)?|how can you help(?: me)?|what can i ask(?: you)?|who are you|'
  + 'не істей аласың|сен не істей аласың|қалай көмектесе аласың|сен кімсің'
  + ')[\\s?!.]*$', 'iu');

export function isCapabilitiesRequest(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length <= 80 && capabilitiesRequest.test(trimmed.replace(/\s+/gu, ' '));
}

function plural(count: number, one: string, few: string, many: string): string {
  const tens = count % 100;
  const units = count % 10;
  if (tens >= 11 && tens <= 14) return many;
  return units === 1 ? one : units >= 2 && units <= 4 ? few : many;
}

/** A lead time such as “1 day”, “за 2 часа” or “1 күн бұрын”. */
export function leadTime(minutes: number, language: AssistantLanguage): string {
  const [count, unit] = minutes % 1440 === 0 ? [minutes / 1440, 'day'] : minutes % 60 === 0 ? [minutes / 60, 'hour'] : [minutes, 'minute'];
  if (language === 'ru') {
    const word = unit === 'day' ? plural(count, 'день', 'дня', 'дней') : unit === 'hour' ? plural(count, 'час', 'часа', 'часов')
      : plural(count, 'минуту', 'минуты', 'минут');
    return `за ${count === 1 && unit !== 'minute' ? '' : `${count} `}${word}`;
  }
  if (language === 'kk') return `${count} ${unit === 'day' ? 'күн' : unit === 'hour' ? 'сағат' : 'минут'} бұрын`;
  return `${count === 1 ? (unit === 'hour' ? 'an' : 'a') : count} ${unit}${count === 1 ? '' : 's'} before`;
}

export const assistantCopy = {
  en: {
    capabilities: (connections?: Connections) => [
      'I’m your assistant for plans, tasks and notes. Just write or send a voice note the way you’d tell a friend:',
      '• “Lunch with Asan tomorrow at 13:00”',
      '• “What do I have today?”',
      '• “Remind me on Friday at 18:00 to pay rent”',
      '• “Save an idea: a bot for exam schedules”',
      '• Paste an exam or class schedule and say “add it to my calendar”',
      ...(!connections ? [] : connections.google ? ['I add meetings to Google Calendar and tasks to Google Tasks.']
        : [`Connect Google and I’ll keep your Calendar and Tasks up to date${connections.notion ? '; Notion is already connected' : ''}.`]),
    ].join('\n'),
    connectButton: 'Connect Google',
    cancelButton: 'Cancel this request',
    repeat: (question: string) => `I still can’t fill in one detail. ${question} Answer in any words — or tap “Cancel” and send the request again.`,
    giveUp: 'I keep missing one detail, so I’ve set this request aside and changed nothing. Send it again in one message with the date and time, and I’ll take it from there.',
    cancelled: 'Okay, I’ve dropped that request. Nothing was changed.',
    nothingPending: 'There’s nothing waiting for an answer.',
    agendaNoGoogle: 'Google isn’t connected, so I can’t see your Calendar or Google Tasks yet. Connect it and ask again.',
    agendaNotionOnly: 'This is from Notion only: Google Calendar and Tasks aren’t connected.',
    agendaEmpty: 'Nothing is scheduled for that time.',
    overdueEmpty: 'No overdue tasks.',
    lastMeetingEmpty: 'I didn’t find a past meeting with that name.',
    schedule: {
      date: (line: string) => `I couldn’t read the date in “${line}”. Write it as “18 Dec” or “18.12”, and I’ll add the whole list.`,
      time: (line: string) => `I couldn’t read the time in “${line}”. Write it as “08:00-10:00”, and I’ll add the whole list.`,
      past: (line: string) => `“${line}” is already in the past. Remove it or fix the date, and I’ll add the rest.`,
      overlap: 'Two events share a time slot. Should I keep both in that slot for now?',
      clash: (line: string) => `“${line}” overlaps another event. Fix one of the times, and I’ll add the whole list.`,
      rows: 'I can add up to 8 events from one message, each with a date, a time range and a title. Send the list in smaller parts.',
      row: (line: string) => `I couldn’t read “${line}”: each row needs a date, a time range like “08:00-10:00” and a title.`,
      notion: 'Google isn’t connected, so these will go to Notion.',
      connect: 'To add this schedule to your calendar, connect Google with the button below or /google, then send the list again.',
      reminders: (minutes: number) => `I’ll also remind you here ${leadTime(minutes, 'en')} each one starts.`,
      reminderUnclear: 'How long before each event should I remind you? For example, “a day before”.',
      weekday: (lines: string[]) => `Check the weekday: ${lines.join('; ')}. I went by the date.`,
      reminderSet: (count: number, minutes: number) => `I’ll remind you ${leadTime(minutes, 'en')} ${count === 1 ? 'it' : `each of these ${count}`}.`,
      reminderMissed: (title: string) => `I couldn’t set a reminder for “${title}”: that time has already passed or the reminder list is full (/reminders).`,
      reminderText: (title: string, when: string) => `${title} — ${when}`,
    },
  },
  ru: {
    capabilities: (connections?: Connections) => [
      'Я ваш помощник для планов, задач и заметок. Пишите или надиктуйте как другу, например:',
      '• «Обед с Асаном завтра в 13:00»',
      '• «Что у меня сегодня?»',
      '• «Напомни в пятницу в 18:00 оплатить аренду»',
      '• «Запиши идею: бот для расписания экзаменов»',
      '• Пришлите расписание экзаменов или пар и скажите «добавь в календарь»',
      ...(!connections ? [] : connections.google ? ['Встречи добавляю в Google Calendar, задачи — в Google Tasks.']
        : [`Подключите Google, и я буду вести ваш календарь и задачи${connections.notion ? '. Notion уже подключён' : ''}.`]),
    ].join('\n'),
    connectButton: 'Подключить Google',
    cancelButton: 'Отменить запрос',
    repeat: (question: string) => `Мне всё ещё не хватает одной детали. ${question} Ответьте своими словами — или нажмите «Отменить» и отправьте запрос заново.`,
    giveUp: 'Никак не получается уточнить одну деталь, поэтому я отложил этот запрос и ничего не менял. Пришлите его одним сообщением с датой и временем — и я всё сделаю.',
    cancelled: 'Хорошо, отменил этот запрос. Ничего не менял.',
    nothingPending: 'Сейчас нет вопроса, который ждёт ответа.',
    agendaNoGoogle: 'Google не подключён, поэтому я пока не вижу ваш календарь и Google Tasks. Подключите его и спросите ещё раз.',
    agendaNotionOnly: 'Это только из Notion: Google Calendar и Tasks не подключены.',
    agendaEmpty: 'На это время ничего не запланировано.',
    overdueEmpty: 'Просроченных задач нет.',
    lastMeetingEmpty: 'Прошедшей встречи с таким названием не нашёл.',
    schedule: {
      date: (line: string) => `Не понял дату в строке «${line}». Напишите её как «18 дек» или «18.12» — и я добавлю весь список.`,
      time: (line: string) => `Не понял время в строке «${line}». Напишите его как «08:00-10:00» — и я добавлю весь список.`,
      past: (line: string) => `«${line}» уже в прошлом. Уберите эту строку или исправьте дату — остальное добавлю.`,
      overlap: 'Два события стоят на одно время. Оставить пока оба в этом слоте?',
      clash: (line: string) => `«${line}» пересекается с другим событием. Поправьте время одного из них — и я добавлю весь список.`,
      rows: 'За одно сообщение могу добавить до 8 событий — у каждого дата, время начала и конца и название. Пришлите список частями.',
      row: (line: string) => `Не смог разобрать «${line}»: в строке нужны дата, время вроде «08:00-10:00» и название.`,
      notion: 'Google не подключён, поэтому добавлю это в Notion.',
      connect: 'Чтобы добавить расписание в календарь, подключите Google кнопкой ниже или командой /google — и пришлите список ещё раз.',
      reminders: (minutes: number) => `И напомню здесь ${leadTime(minutes, 'ru')} до начала каждого.`,
      reminderUnclear: 'За сколько до каждого события напомнить? Например, «за день».',
      weekday: (lines: string[]) => `Проверьте день недели: ${lines.join('; ')}. Я ориентировался на дату.`,
      reminderSet: (count: number, minutes: number) => `Напомню ${leadTime(minutes, 'ru')} до ${count === 1 ? 'начала' : `каждого из ${count} событий`}.`,
      reminderMissed: (title: string) => `Не смог поставить напоминание для «${title}»: это время уже прошло или список напоминаний заполнен (/reminders).`,
      reminderText: (title: string, when: string) => `${title} — ${when}`,
    },
  },
  kk: {
    capabilities: (connections?: Connections) => [
      'Мен жоспарларға, тапсырмаларға және жазбаларға көмектесемін. Досыңызға айтқандай жазыңыз немесе айтыңыз, мысалы:',
      '• «Ертең 13:00-де Асанмен түскі ас»',
      '• «Бүгін менде не бар?»',
      '• «Жұма күні 18:00-де жалдау ақысын төлеуді еске сал»',
      '• «Идеяны жаз: емтихан кестесіне арналған бот»',
      '• Емтихан не сабақ кестесін жіберіп, «күнтізбеге қос» деңіз',
      ...(!connections ? [] : connections.google ? ['Кездесулерді Google Calendar-ға, тапсырмаларды Google Tasks-қа қосамын.']
        : [`Google-ды қоссаңыз, күнтізбе мен тапсырмаларыңызды жүргіземін${connections.notion ? '. Notion қосылған' : ''}.`]),
    ].join('\n'),
    connectButton: 'Google-ды қосу',
    cancelButton: 'Сұрауды тоқтату',
    repeat: (question: string) => `Әлі бір мәлімет жетпей тұр. ${question} Өз сөзіңізбен жауап беріңіз немесе «Тоқтату» басып, сұрауды қайта жіберіңіз.`,
    giveUp: 'Бір мәліметті нақтылай алмадым, сондықтан бұл сұрауды тоқтаттым, ештеңе өзгерткен жоқпын. Оны күні мен уақытымен бір хабарламада қайта жіберіңіз.',
    cancelled: 'Жарайды, бұл сұрауды тоқтаттым. Ештеңе өзгерген жоқ.',
    nothingPending: 'Жауап күтіп тұрған сұрақ жоқ.',
    agendaNoGoogle: 'Google қосылмаған, сондықтан күнтізбеңіз бен Google Tasks әзірге көрінбейді. Қосып, қайта сұраңыз.',
    agendaNotionOnly: 'Бұл тек Notion-нан: Google Calendar мен Tasks қосылмаған.',
    agendaEmpty: 'Бұл уақытқа ештеңе жоспарланбаған.',
    overdueEmpty: 'Мерзімі өткен тапсырма жоқ.',
    lastMeetingEmpty: 'Осындай атаумен өткен кездесу табылмады.',
    schedule: {
      date: (line: string) => `«${line}» жолындағы күнді түсінбедім. Оны «18 желтоқсан» немесе «18.12» деп жазыңыз — бүкіл тізімді қосамын.`,
      time: (line: string) => `«${line}» жолындағы уақытты түсінбедім. Оны «08:00-10:00» деп жазыңыз — бүкіл тізімді қосамын.`,
      past: (line: string) => `«${line}» өтіп кеткен. Бұл жолды алып тастаңыз не күнін түзетіңіз — қалғанын қосамын.`,
      overlap: 'Екі іс-шара бір уақытта тұр. Әзірге екеуін де сол уақытта қалдырайын ба?',
      clash: (line: string) => `«${line}» басқа іс-шарамен қабаттасады. Біреуінің уақытын түзетіңіз — бүкіл тізімді қосамын.`,
      rows: 'Бір хабарламадан 8 іс-шараға дейін қоса аламын, әрқайсысында күні, уақыт аралығы және атауы болсын. Тізімді бөліп жіберіңіз.',
      row: (line: string) => `«${line}» жолын түсінбедім: онда күн, «08:00-10:00» сияқты уақыт және атау болуы керек.`,
      notion: 'Google қосылмаған, сондықтан бұларды Notion-ға қосамын.',
      connect: 'Кестені күнтізбеге қосу үшін төмендегі түймемен немесе /google арқылы Google-ды қосып, тізімді қайта жіберіңіз.',
      reminders: (minutes: number) => `Әрқайсысының басталуынан ${leadTime(minutes, 'kk')} осында еске саламын.`,
      reminderUnclear: 'Әр іс-шарадан қанша уақыт бұрын еске салайын? Мысалы, «бір күн бұрын».',
      weekday: (lines: string[]) => `Апта күнін тексеріңіз: ${lines.join('; ')}. Күнге сүйендім.`,
      reminderSet: (count: number, minutes: number) => `${count === 1 ? 'Басталуынан' : `${count} іс-шараның әрқайсысынан`} ${leadTime(minutes, 'kk')} еске саламын.`,
      reminderMissed: (title: string) => `«${title}» үшін еске салғыш қою мүмкін болмады: уақыты өтіп кеткен немесе тізім толы (/reminders).`,
      reminderText: (title: string, when: string) => `${title} — ${when}`,
    },
  },
} as const;
