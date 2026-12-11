import type { NotificationPreference, PlannerInput, RecordKind } from './agent-contracts.js';

/** What a receipt is about. `when` is already formatted for the reader; `storage` names the service, if any. */
export type ReceiptSubject = { kind: RecordKind; title: string; when?: string; storage?: string };

const en = {
  locale: 'en-GB',
  forwarded: 'Tell me directly what you want me to do with that message.',
  forwardedMeetingHelp: 'To add a meeting from this message, reply to it with “Add this to my calendar”.',
  forwardedMeetingClarify: 'What meeting title, date, or time should I use?',
  rateLimited: 'Too many requests. Wait a minute and try again.',
  inactive: 'Your brAIn access is inactive. Send /export for your Notion export instructions.',
  /** First reply to someone without access who pressed Start. `code` is their Telegram sender ID. */
  guestWelcome: (code: string) => 'Hello! I’m brAIn, an assistant in Telegram. Write or talk to me the way you would to a friend, '
    + 'in Kazakh, Russian or English, and I’ll remember it all, set tasks, block time in Google and remind you when it’s time.\n\n'
    + `brAIn is in a closed pilot right now. To join, message the founder, Daniyal, on Telegram at @code_enjoyer and send this code: ${code}`,
  /** Reply to any other message from someone without access. */
  guestAccess: (code: string) => 'brAIn is in a closed pilot right now, and you don’t have access yet. '
    + `To join, message the founder, Daniyal, on Telegram at @code_enjoyer and send this code: ${code}`,
  /** Same two replies when self-serve payment is on; the pay button is attached by the caller. */
  guestWelcomePaid: (code: string, price: number) => 'Hello! I’m brAIn, an assistant in Telegram. Write or talk to me the way you would to a friend, '
    + 'in Kazakh, Russian or English, and I’ll remember it all, set tasks, block time in Google and remind you when it’s time.\n\n'
    + `brAIn is in a pilot right now. You can join in one tap: 30 days of access is ${price} ⭐, paid right here in Telegram. `
    + `Or message the founder, Daniyal, at @code_enjoyer and send this code: ${code}`,
  guestAccessPaid: (code: string, price: number) => 'brAIn is in a pilot right now, and you don’t have access yet. '
    + `Tap the button to get 30 days for ${price} ⭐, or message the founder, Daniyal, at @code_enjoyer and send this code: ${code}`,
  /** Demo Day: first reply to a guest who pressed Start. `until` is the end of the open window in Almaty time. */
  demoWelcome: (until: string) => `Hello! I’m brAIn, an assistant in Telegram, and today I’m open to everyone until ${until} (Almaty time). `
    + 'Write or talk to me the way you would to a friend, in Kazakh, Russian or English. For example:\n'
    + '• “Remind me to call Aliya tomorrow at 10:00”\n• “Add a task: send the report by Friday”\n• “Plan my day for tomorrow”',
  /** Demo Day: a guest used up their own requests. `code` is their Telegram sender ID. */
  demoGuestLimit: (code: string) => 'Your Demo Day requests are used up. To keep using brAIn, '
    + `message the founder, Daniyal, on Telegram at @code_enjoyer and send this code: ${code}`,
  /** Demo Day: all guests together used up the shared quota. */
  demoBusy: 'brAIn’s demo access is very busy right now. Please try again a bit later.',
  inputUnavailable: 'I couldn’t process that request right now. Try again in a moment.',
  notificationUnsupported: 'Notification preferences are available in Telegram.',
  notificationSaved: 'Notification preference saved.',
  notificationPreview: (preference: NotificationPreference, timezone: string) => preference.kind === 'reminder'
    ? preference.minutes === null ? 'Turn off meeting reminders?' : `Remind you ${preference.minutes} min before each meeting?`
    : preference.time === null ? 'Turn off the morning briefing?' : `Send the morning briefing daily at ${preference.time} (${timezone})?`,
  welcome: (timezone: string) => `Your Notion workspace is configured. Send a text or voice note, such as “Add a call with Asan Friday at 15:00.” Times use ${timezone}.`,
  ambiguousContactQuery: 'Several contacts match. What is the exact contact name in Notion?',
  noRecords: 'I couldn’t find anything that matches. Tell me a word from the title or the date, and I’ll look again.',
  instructionNeeded: 'I need an exact instruction before changing anything: tell me which record and what should be different.',
  fullRequestNeeded: 'I still need a complete request. Please send the record name and any new date or time together.',
  pastMeeting: 'That meeting time is in the past. What date and time should I use?',
  meetingTimeNeeded: (title: string) => `What exact time should I use for “${title}”?`,
  meetingReferenceNeeded: 'Send the exact title of the meeting and the new date and time.',
  occurrenceNeeded: 'Send the exact meeting title, its current occurrence date, and the new date and time.',
  occurrenceCancelScope: 'Send the exact title in quotes and one date or a bounded range.\nCancel the occurrences “Weekly sync” from YYYY-MM-DD through YYYY-MM-DD',
  occurrenceCancelMissing: 'No matching occurrence on that date in Google Calendar.',
  occurrenceCancelAmbiguous: 'Several events have this title on that date. Open Google Calendar to select the exact occurrence.',
  occurrenceCancelUnavailable: 'The reviewed occurrence could not be verified as a future personal event you own. Review it in Google Calendar and send a new request if needed.',
  occurrenceCancelOne: 'Only this occurrence',
  occurrenceCancelListed: 'Only the occurrences listed below',
  occurrenceRangeAmbiguous: 'More than one series or a same-title standalone event matches a selected date. Narrow the date range or choose the exact occurrences in Google Calendar.',
  occurrenceCancelTooMany: 'Choose a shorter range. You can review up to eight occurrences at a time.',
  occurrenceCancelCheck: 'Check Calendar',
  occurrenceCancelPending: 'The cancellation is unverified. Check Calendar to read its current status.',
  occurrenceCancelQueued: 'Approved and waiting to run.',
  occurrenceCancelContinue: 'Continue approved cancellations',
  seriesScope: 'Entire series, including earlier occurrences',
  seriesMoveHelp: 'For an entire series, send Move the entire series “Exact title” to 16:30. For one occurrence, include its current date.',
  seriesUnsafe: 'This series needs review in Google Calendar. An exception, invitees, a complex repeat rule, or an incomplete search can block the whole-series change.',
  seriesOverlap: 'This request changes both a series and one of its occurrences. Send the series change first, then send the occurrence change after it is confirmed.',
  seriesFuture: 'Send the exact series title, an occurrence date and a new time. Example: Move this and following occurrences of “Weekly sync” from 2026-12-01 to 16:30.',
  splitScope: (day: string) => `This and following occurrences from ${day}`,
  splitChecking: 'Checking whether Google Calendar applied the series split.',
  splitPartial: 'Google Calendar shortened the original series. The replacement is unverified. Use Check Calendar to see the latest result.',
  splitRejected: 'Google Calendar shortened the original series and rejected the replacement. Use Restore series to put the original rule back.',
  splitUndoing: 'Google Calendar recovery is in progress. Use Check restore to continue.',
  splitCheckButton: 'Check Calendar', splitRestoreButton: 'Restore series', splitUndoCheckButton: 'Check restore',
  seriesUndoUnverified: 'Undo result is unverified. Check the series in Google Calendar before trying again.',
  compoundNeeded: 'I see several changes here but couldn’t safely match each one. Which one should I do first? Nothing has changed yet.',
  replacementNeeded: 'To replace a task, give its current title and the new title together.',
  taskGroupNeeded: 'Name the tasks you want to change and give the new date if you are moving them.',
  noPeople: 'The connected Notion workspace has no People database. Ask the owner to connect the brAIn template.',
  sharedAlias: (title: string) => `Two contacts share a name or alias. Which one is ${title}?`,
  ambiguousContact: (title: string) => `Several contacts match “${title}”. What is the exact name?`,
  ambiguousLink: (title: string) => `Several contacts match “${title}”. Which one should I link?`,
  contactsExist: 'Those contacts are already in Notion.',
  recordMissing: (title: string, source = 'Notion') => `I couldn't find “${title}”. What is the exact name in ${source}?`,
  ambiguousRecord: (title: string, source = 'Notion') => `Several records match “${title}”. What is the exact unique title in ${source}?`,
  taskSearchIncomplete: 'I couldn’t check every Google Tasks result. Open Google Tasks to locate the task.',
  taskQueryUnavailable: 'Search by description is temporarily unavailable. Try again or show the list with /tasks.',
  taskDescriptionMissing: (reference: string) => `I couldn’t find a Google Tasks match for “${reference}”. Can you name the list or give another detail?`,
  taskPick: 'Several records match in Google Tasks. Use the task number in your request, for example “complete the second” or “move #2 to Friday”.',
  timeUnchanged: 'That record already has the requested time.',
  editUnchanged: 'This record already has the requested title or details.',
  editNotionDirectly: 'Edit this field directly in Notion to preserve its formatting or original text.',
  taskComplete: 'That task is already complete.',
  taskMatchesComplete: 'The matching Google Tasks entries are already complete.',
  buttonExpired: 'This button is no longer available.',
  declined: 'Request declined.',
  alreadyApproved: 'This request has already been approved.',
  approvalExpired: 'Approval expired. Send the request again.',
  requestInProgress: 'This request is already being handled.',
  add: 'Add',
  cancel: 'Cancel',
  complete: 'Complete',
  update: 'Update',
  approvalPrompt: 'Confirm in Notion?',
  approvalTooLong: 'These details are too long to review in one message. Split the request into smaller parts.',
  aliases: 'Aliases',
  contacts: 'Contacts',
  details: 'Details',
  titleLabel: 'Title',
  detailsBefore: 'Previous details',
  detailsAfter: 'New details',
  emptyDetails: '(empty)',
  confirmButton: 'Confirm',
  declineButton: 'Decline',
  undone: (title: string) => `Undid the change to “${title}”.`,
  recordChanged: (title: string, source = 'Notion') => `“${title}” changed in ${source} in the meantime, so I left it alone. Send the request again.`,
  meetingTimeBusy: (title: string) => `I didn’t add “${title}”: that time is already busy in your primary Google Calendar. Ask “When am I free tomorrow?” and I’ll suggest open slots.`,
  meetingAvailabilityUnavailable: (title: string) => `I couldn’t check your primary Google Calendar for “${title}”. Try the request again.`,
  rejected: (title: string, source = 'Notion') => `${source} didn’t accept the change to “${title}”. Check the workspace setup.`,
  unverified: (title: string, source = 'Notion') => `I couldn’t confirm the result for “${title}”. Check ${source} before retrying.`,
  undoButton: 'Undo',
  undoItemButton: (position: number) => `Undo ${position}`,
  addedReceipt: ({ kind, title, when, storage }: ReceiptSubject) => kind === 'note' ? `Saved your note “${title}”.`
    : kind === 'person' ? `Added the contact “${title}”.`
    : storage === 'Google Calendar' ? `Added “${title}” to Google Calendar${when ? `: ${when}` : ''}.`
    : kind === 'task' ? `Added the task “${title}”${storage ? ` to ${storage}` : ''}${when ? `, due ${when}` : ''}.`
    : `Added the meeting “${title}”${storage ? ` to ${storage}` : ''}${when ? `: ${when}` : ''}.`,
  movedReceipt: ({ title, when, storage }: ReceiptSubject) => `Moved “${title}”${storage ? ` in ${storage}` : ''} to ${when}.`,
  updatedReceipt: ({ title, storage }: ReceiptSubject) => `Updated “${title}”${storage ? ` in ${storage}` : ''}.`,
  cancelledReceipt: ({ title, storage }: ReceiptSubject) => `Cancelled “${title}”${storage ? ` in ${storage}` : ''}.`,
  completedReceipt: ({ title, storage }: ReceiptSubject) => `Marked “${title}” as done${storage ? ` in ${storage}` : ''}.`,
  workBlockReceipt: (title: string, range: string) => `Blocked time in Google Calendar for “${title}”: ${range}.`,
  addedEventsHeader: (count: number) => `Added ${count} events to Google Calendar:`,
  addedTasksHeader: (count: number) => `Added ${count} tasks to Google Tasks:`,
  moreReceiptItems: (count: number) => `…and ${count} more.`,
  openLink: 'open',
  noteRewritePending: 'I kept your original wording: the edited version couldn’t be verified.',
  noteSyncPending: 'The Google Docs copy isn’t confirmed yet.',
  openNoteButton: 'Open note',
  noteItemButton: (position: number) => `Note ${position}`,
  noteOriginalButton: (transcript: boolean): string => transcript ? 'Transcript' : 'Original',
  added: 'Added',
  cancelled: 'Cancelled',
  completed: 'Completed',
  updated: 'Updated',
  alreadyUndone: 'Already undone.',
  undoUnavailable: 'Undo is unavailable.',
  undoDependentsFirst: 'Undo the linked records in this batch first.',
  unverifiedUndo: 'Undo result is unverified. Check Notion before trying again.',
  staleUndo: 'This record changed in Notion. Undo was skipped.',
  undoConflict: 'This record changed or is linked in Notion. Undo can be tried again after review.',
  undoRejected: 'Notion rejected the undo. Check access before trying again.',
  undoInProgress: 'Undo is already being handled.',
};

export type AgentMessages = typeof en;

const ru: AgentMessages = {
  locale: 'ru-RU',
  forwarded: 'Напишите, что нужно сделать с этим сообщением.',
  forwardedMeetingHelp: 'Чтобы добавить встречу, ответьте на пересланное сообщение: «Добавь эту встречу в календарь».',
  forwardedMeetingClarify: 'Какое название, дату или время встречи указать?',
  rateLimited: 'Слишком много запросов. Подождите минуту и попробуйте снова.',
  inactive: 'Доступ к brAIn неактивен. Отправьте /export, чтобы узнать, как выгрузить данные из Notion.',
  guestWelcome: (code: string) => 'Здравствуйте! Я brAIn — ассистент в Telegram. Пишите или наговаривайте мне, как другу, '
    + 'на казахском, русском или английском, а я всё запомню, поставлю задачи, выделю время в Google и напомню, когда нужно.\n\n'
    + `Сейчас brAIn работает в закрытом пилоте. Чтобы попасть, напишите основателю, Даниялу, в Telegram @code_enjoyer и пришлите код: ${code}`,
  guestAccess: (code: string) => 'Сейчас brAIn работает в закрытом пилоте, и у вас пока нет доступа. '
    + `Чтобы попасть, напишите основателю, Даниялу, в Telegram @code_enjoyer и пришлите код: ${code}`,
  guestWelcomePaid: (code: string, price: number) => 'Здравствуйте! Я brAIn — ассистент в Telegram. Пишите или наговаривайте мне, как другу, '
    + 'на казахском, русском или английском, а я всё запомню, поставлю задачи, выделю время в Google и напомню, когда нужно.\n\n'
    + `Сейчас brAIn работает в пилоте. Войти можно в одно касание: 30 дней доступа стоят ${price} ⭐, оплата прямо в Telegram. `
    + `Или напишите основателю, Даниялу, @code_enjoyer и пришлите код: ${code}`,
  guestAccessPaid: (code: string, price: number) => 'Сейчас brAIn работает в пилоте, и у вас пока нет доступа. '
    + `Нажмите кнопку, чтобы получить 30 дней за ${price} ⭐, или напишите основателю, Даниялу, @code_enjoyer и пришлите код: ${code}`,
  demoWelcome: (until: string) => `Здравствуйте! Я brAIn — ассистент в Telegram, и сегодня я открыт для всех до ${until} (время Алматы). `
    + 'Пишите или наговаривайте мне, как другу, на казахском, русском или английском. Например:\n'
    + '• «Напомни завтра в 10:00 позвонить Алие»\n• «Добавь задачу: отправить отчёт до пятницы»\n• «Составь план на завтра»',
  demoGuestLimit: (code: string) => 'Ваши запросы для Demo Day закончились. Чтобы пользоваться brAIn дальше, '
    + `напишите основателю, Даниялу, в Telegram @code_enjoyer и пришлите код: ${code}`,
  demoBusy: 'Демо-доступ к brAIn сейчас сильно загружен. Попробуйте чуть позже.',
  inputUnavailable: 'Сейчас не удалось обработать запрос. Попробуйте ещё раз чуть позже.',
  notificationUnsupported: 'Настройки уведомлений доступны в Telegram.',
  notificationSaved: 'Настройка уведомлений сохранена.',
  notificationPreview: (preference, timezone) => preference.kind === 'reminder'
    ? preference.minutes === null ? 'Отключить напоминания о встречах?' : `Напоминать за ${preference.minutes} мин до каждой встречи?`
    : preference.time === null ? 'Отключить утреннюю сводку?' : `Присылать утреннюю сводку ежедневно в ${preference.time} (${timezone})?`,
  welcome: (timezone) => `Рабочее пространство Notion подключено. Отправьте текст или голосовое сообщение. Например, «Добавь звонок с Асаном в пятницу в 15:00». Часовой пояс — ${timezone}.`,
  ambiguousContactQuery: 'Нашлось несколько контактов. Как точно указан нужный контакт в Notion?',
  noRecords: 'Ничего подходящего не нашёл. Подскажите слово из названия или дату — поищу ещё раз.',
  instructionNeeded: 'Не понял, что именно изменить. Напишите, какую запись и что в ней поменять.',
  fullRequestNeeded: 'Отправьте запрос целиком, указав название записи и новую дату или время, если их нужно изменить.',
  pastMeeting: 'Указанное время встречи уже прошло. На какую дату и время её назначить?',
  meetingTimeNeeded: (title) => `На какое точное время назначить «${title}»?`,
  meetingReferenceNeeded: 'Напишите точное название встречи, новую дату и время.',
  occurrenceNeeded: 'Напишите точное название встречи, текущую дату нужного повтора, новую дату и время.',
  occurrenceCancelScope: 'Укажите точное название в кавычках и дату или период. Например:\nОтмени повторы «Еженедельный синк» с YYYY-MM-DD по YYYY-MM-DD',
  occurrenceCancelMissing: 'На эту дату в Google Calendar нет подходящего повтора.',
  occurrenceCancelAmbiguous: 'На эту дату есть несколько встреч с таким названием. Выберите нужный повтор в Google Calendar.',
  occurrenceCancelUnavailable: 'Не удалось подтвердить, что это ваш будущий повтор. Проверьте его в Google Calendar и при необходимости отправьте новый запрос.',
  occurrenceCancelOne: 'Только этот повтор',
  occurrenceCancelListed: 'Только перечисленные ниже повторы',
  occurrenceRangeAmbiguous: 'На выбранную дату нашлось несколько серий или отдельная встреча с таким названием. Уточните период или выберите нужные повторы в Google Calendar.',
  occurrenceCancelTooMany: 'Укажите период покороче: за раз я могу проверить до восьми повторов.',
  occurrenceCancelCheck: 'Проверить календарь',
  occurrenceCancelPending: 'Отмена пока не подтверждена. Нажмите «Проверить календарь», чтобы узнать текущий статус.',
  occurrenceCancelQueued: 'Подтверждено и ожидает выполнения.',
  occurrenceCancelContinue: 'Продолжить подтверждённые отмены',
  seriesScope: 'Вся серия, включая прошедшие повторы',
  seriesMoveHelp: 'Для всей серии напишите: Перенеси всю серию «Точное название» на 16:30. Для одного повтора укажите его текущую дату.',
  seriesUnsafe: 'Проверьте серию в Google Calendar. Изменению всей серии могут мешать исключения, участники, сложное расписание или неполный поиск.',
  seriesOverlap: 'В запросе есть изменение всей серии и одного из её повторов. Сначала измените серию, а затем отправьте запрос на изменение повтора.',
  seriesFuture: 'Укажите точное название, дату повтора и новое время. Например: Перенеси этот и следующие повторы «Синк» с 2026-12-01 на 16:30.',
  splitScope: (day: string) => `Этот и следующие повторы с ${day}`,
  splitChecking: 'Проверяю, разделил ли Google Calendar серию.',
  splitPartial: 'Google Calendar сократил исходную серию, а новая пока не подтверждена. Нажмите «Проверить календарь».',
  splitRejected: 'Google Calendar сократил исходную серию и отклонил новую. Нажмите «Восстановить серию», чтобы вернуть расписание.',
  splitUndoing: 'Восстанавливаю серию. Нажмите «Проверить восстановление».',
  splitCheckButton: 'Проверить календарь', splitRestoreButton: 'Восстановить серию', splitUndoCheckButton: 'Проверить восстановление',
  seriesUndoUnverified: 'Отмена не подтверждена. Проверьте серию в Google Calendar, прежде чем повторять.',
  compoundNeeded: 'Вижу несколько изменений, но не смог надёжно сопоставить каждое. С какого начать? Пока ничего не менял.',
  replacementNeeded: 'Чтобы заменить задачу, напишите её текущее и новое название в одном сообщении.',
  taskGroupNeeded: 'Назовите задачи. Если их нужно перенести, добавьте новую дату.',
  noPeople: 'В подключённом пространстве Notion нет базы контактов. Попросите владельца подключить шаблон brAIn.',
  sharedAlias: (title) => `У двух контактов совпадает имя или псевдоним. Какой из них — ${title}?`,
  ambiguousContact: (title) => `По запросу «${title}» нашлось несколько контактов. Как точно указано имя?`,
  ambiguousLink: (title) => `По запросу «${title}» нашлось несколько контактов. Какой из них привязать?`,
  contactsExist: 'Эти контакты уже есть в Notion.',
  recordMissing: (title, source = 'Notion') => `Запись «${title}» не найдена. Как она точно называется в ${source}?`,
  ambiguousRecord: (title, source = 'Notion') => `По запросу «${title}» нашлось несколько записей. Как точно называется нужная запись в ${source}?`,
  taskSearchIncomplete: 'Не удалось проверить все результаты Google Tasks. Нужную задачу можно найти в самом Google Tasks.',
  taskQueryUnavailable: 'Поиск по описанию сейчас недоступен. Попробуйте ещё раз или откройте список через /tasks.',
  taskDescriptionMissing: (reference) => `Не нашёл в Google Tasks задачу по описанию «${reference}». В каком она списке или какую ещё деталь вы помните?`,
  taskPick: 'В Google Tasks нашлось несколько подходящих задач. Укажите номер, например «закрой вторую» или «перенеси №2 на пятницу».',
  timeUnchanged: 'У записи уже указано это время.',
  editUnchanged: 'У записи уже указано это название или описание.',
  editNotionDirectly: 'Измените это поле в Notion, чтобы сохранить его оформление или исходный текст.',
  taskComplete: 'Задача уже выполнена.',
  taskMatchesComplete: 'Подходящие задачи в Google Tasks уже выполнены.',
  buttonExpired: 'Эта кнопка больше не действует.',
  declined: 'Запрос отклонён.',
  alreadyApproved: 'Запрос уже подтверждён.',
  approvalExpired: 'Срок подтверждения истёк. Отправьте запрос ещё раз.',
  requestInProgress: 'Запрос уже обрабатывается.',
  add: 'Добавить',
  cancel: 'Отменить',
  complete: 'Завершить',
  update: 'Обновить',
  approvalPrompt: 'Подтвердить изменения в Notion?',
  approvalTooLong: 'Изменения не помещаются в одно сообщение. Разделите запрос на несколько частей.',
  aliases: 'Другие имена',
  contacts: 'Контакты',
  details: 'Подробности',
  titleLabel: 'Название',
  detailsBefore: 'Прежнее описание',
  detailsAfter: 'Новое описание',
  emptyDetails: '(пусто)',
  confirmButton: 'Подтвердить',
  declineButton: 'Отклонить',
  undone: (title) => `Отменил изменение: «${title}».`,
  recordChanged: (title, source = 'Notion') => `«${title}» успели изменить в ${source}, поэтому я ничего не трогал. Отправьте запрос ещё раз.`,
  meetingTimeBusy: (title) => `«${title}» не добавил: это время в вашем основном Google Calendar уже занято. Спросите, например, «Когда я свободен завтра?» — подскажу свободные окна.`,
  meetingAvailabilityUnavailable: (title) => `Не удалось проверить ваш основной Google Calendar для «${title}». Отправьте запрос ещё раз.`,
  rejected: (title, source = 'Notion') => `${source} не принял изменение «${title}». Проверьте настройки подключения.`,
  unverified: (title, source = 'Notion') => `Не удалось подтвердить результат для «${title}». Проверьте запись в ${source}, прежде чем повторять.`,
  undoButton: 'Отменить изменение',
  undoItemButton: (position) => `Отменить изменение ${position}`,
  addedReceipt: ({ kind, title, when, storage }) => kind === 'note' ? `Записал заметку «${title}».`
    : kind === 'person' ? `Добавил контакт «${title}».`
    : storage === 'Google Calendar' ? `Добавил в Google Calendar «${title}»${when ? `: ${when}` : ''}.`
    : kind === 'task' ? `Добавил задачу «${title}»${storage ? ` в ${storage}` : ''}${when ? `, срок — ${when}` : ''}.`
    : `Добавил встречу «${title}»${storage ? ` в ${storage}` : ''}${when ? `: ${when}` : ''}.`,
  movedReceipt: ({ title, when, storage }) => `Перенёс «${title}»${storage ? ` в ${storage}` : ''}: теперь ${when}.`,
  updatedReceipt: ({ title, storage }) => `Обновил «${title}»${storage ? ` в ${storage}` : ''}.`,
  cancelledReceipt: ({ title, storage }) => `Отменил «${title}»${storage ? ` в ${storage}` : ''}.`,
  completedReceipt: ({ kind, title, storage }) => kind === 'task'
    ? `Отметил задачу «${title}» выполненной${storage ? ` в ${storage}` : ''}.`
    : `Отметил «${title}» как выполненное${storage ? ` в ${storage}` : ''}.`,
  workBlockReceipt: (title, range) => `Выделил время на «${title}» в Google Calendar: ${range}.`,
  addedEventsHeader: (count) => `Добавил в Google Календарь ${count} ${new Intl.PluralRules('ru').select(count) === 'one' ? 'событие' : new Intl.PluralRules('ru').select(count) === 'few' ? 'события' : 'событий'}:`,
  addedTasksHeader: (count) => `Добавил в Google Tasks ${count} ${new Intl.PluralRules('ru').select(count) === 'one' ? 'задачу' : new Intl.PluralRules('ru').select(count) === 'few' ? 'задачи' : 'задач'}:`,
  moreReceiptItems: (count) => `…и ещё ${count}.`,
  openLink: 'открыть',
  noteRewritePending: 'Сохранил текст как есть: отредактированную версию подтвердить не удалось.',
  noteSyncPending: 'Копию в Google Docs пока не удалось подтвердить.',
  openNoteButton: 'Открыть заметку',
  noteItemButton: (position) => `Заметка ${position}`,
  noteOriginalButton: (transcript) => transcript ? 'Расшифровка' : 'Исходник',
  added: 'Добавлено',
  cancelled: 'Отменено',
  completed: 'Выполнено',
  updated: 'Обновлено',
  alreadyUndone: 'Изменение уже отменено.',
  undoUnavailable: 'Отменить это изменение нельзя.',
  undoDependentsFirst: 'Сначала отмените изменения связанных записей из этого запроса.',
  unverifiedUndo: 'Отмена не подтверждена. Проверьте запись в Notion перед повтором.',
  staleUndo: 'Запись изменилась в Notion. Отмена не выполнена.',
  undoConflict: 'Запись изменилась или связана с другими записями в Notion. Проверьте её и попробуйте отменить изменение ещё раз.',
  undoRejected: 'Notion отклонил отмену. Проверьте права доступа перед повтором.',
  undoInProgress: 'Отмена уже выполняется.',
};

const kk: AgentMessages = {
  locale: 'kk-KZ',
  forwarded: 'Бұл хабарламамен не істеу керегін жазыңыз.',
  forwardedMeetingHelp: 'Кездесуді қосу үшін қайта жіберілген хабарламаға «Осы кездесуді күнтізбеме қос» деп жауап беріңіз.',
  forwardedMeetingClarify: 'Кездесудің атауы, күні немесе уақыты қандай?',
  rateLimited: 'Сұрау тым көп. Бір минут күтіп, қайталап көріңіз.',
  inactive: 'brAIn қолжетімділігі белсенді емес. Notion деректерін экспорттау нұсқаулығын алу үшін /export жіберіңіз.',
  guestWelcome: (code: string) => 'Сәлеметсіз бе! Мен — brAIn, Telegram-дағы көмекші. Маған досыңызға жазғандай қазақша, орысша '
    + 'немесе ағылшынша жазыңыз не дауыспен айтыңыз: мен бәрін есте сақтаймын, тапсырма қойып, Google-да уақыт бөлемін және керек кезде еске саламын.\n\n'
    + `Қазір brAIn жабық пилот режимінде жұмыс істейді. Қосылу үшін негізін қалаушы Даниялға Telegram-да @code_enjoyer жазып, мына кодты жіберіңіз: ${code}`,
  guestAccess: (code: string) => 'Қазір brAIn жабық пилот режимінде жұмыс істейді, ал сізде әзірге қолжетімділік жоқ. '
    + `Қосылу үшін негізін қалаушы Даниялға Telegram-да @code_enjoyer жазып, мына кодты жіберіңіз: ${code}`,
  guestWelcomePaid: (code: string, price: number) => 'Сәлеметсіз бе! Мен — brAIn, Telegram-дағы көмекші. Маған досыңызға жазғандай қазақша, орысша '
    + 'немесе ағылшынша жазыңыз не дауыспен айтыңыз: мен бәрін есте сақтаймын, тапсырма қойып, Google-да уақыт бөлемін және керек кезде еске саламын.\n\n'
    + `Қазір brAIn пилот режимінде жұмыс істейді. Бір түртумен қосылуға болады: 30 күн қолжетімділік ${price} ⭐ тұрады, төлем Telegram ішінде өтеді. `
    + `Немесе негізін қалаушы Даниялға @code_enjoyer жазып, мына кодты жіберіңіз: ${code}`,
  guestAccessPaid: (code: string, price: number) => 'Қазір brAIn пилот режимінде жұмыс істейді, ал сізде әзірге қолжетімділік жоқ. '
    + `30 күнді ${price} ⭐ төлеп алу үшін батырманы басыңыз немесе негізін қалаушы Даниялға @code_enjoyer жазып, мына кодты жіберіңіз: ${code}`,
  demoWelcome: (until: string) => `Сәлеметсіз бе! Мен — brAIn, Telegram-дағы көмекші, бүгін мен ${until} дейін (Алматы уақыты) барлығына ашықпын. `
    + 'Маған досыңызға жазғандай қазақша, орысша немесе ағылшынша жазыңыз не дауыспен айтыңыз. Мысалы:\n'
    + '• «Ертең сағат 10:00-де Әлияға қоңырау шалуды еске сал»\n• «Тапсырма қос: есепті жұмаға дейін жіберу»\n• «Ертеңге жоспар құр»',
  demoGuestLimit: (code: string) => 'Demo Day сұраулары таусылды. brAIn-ды әрі қарай пайдалану үшін '
    + `негізін қалаушы Даниялға Telegram-да @code_enjoyer жазып, мына кодты жіберіңіз: ${code}`,
  demoBusy: 'brAIn-ның демо қолжетімділігі қазір өте жүктелген. Сәл кейінірек қайталап көріңіз.',
  inputUnavailable: 'Сұрауды қазір өңдей алмадым. Сәл кейінірек қайта көріңіз.',
  notificationUnsupported: 'Хабарландыру баптаулары Telegram-да қолжетімді.',
  notificationSaved: 'Хабарландыру баптауы сақталды.',
  notificationPreview: (preference, timezone) => preference.kind === 'reminder'
    ? preference.minutes === null ? 'Кездесу еске салғыштарын өшірейін бе?' : `Әр кездесуден ${preference.minutes} минут бұрын еске салайын ба?`
    : preference.time === null ? 'Таңғы шолуды өшірейін бе?' : `Таңғы шолуды күн сайын ${preference.time}-де (${timezone}) жіберейін бе?`,
  welcome: (timezone) => `Notion жұмыс кеңістігі қосылды. Мәтін немесе дауыстық хабарлама жіберіңіз. Мысалы, «Жұма күні 15:00-де Асанмен қоңырауды қос». Уақыт белдеуі — ${timezone}.`,
  ambiguousContactQuery: 'Бірнеше контакт табылды. Қажетті контакт Notion жүйесінде қалай жазылған?',
  noRecords: 'Сәйкес ештеңе таппадым. Атауынан бір сөз немесе күнін жазыңыз — қайта іздеймін.',
  instructionNeeded: 'Нені өзгерту керегін түсінбедім. Қай жазбаны және не өзгерту керегін жазыңыз.',
  fullRequestNeeded: 'Сұрауды толық жіберіңіз. Жазбаның атауын және өзгерту қажет болса, жаңа күнін немесе уақытын бірге көрсетіңіз.',
  pastMeeting: 'Кездесудің көрсетілген уақыты өтіп кеткен. Оны қай күнге және қай уақытқа қояйын?',
  meetingTimeNeeded: (title) => `«${title}» кездесуін нақты қай уақытқа қояйын?`,
  meetingReferenceNeeded: 'Кездесудің нақты атауын, жаңа күні мен уақытын жаз.',
  occurrenceNeeded: 'Кездесудің нақты атауын, осы қайталанудың күнін және жаңа күні мен уақытын жаз.',
  occurrenceCancelScope: 'Кездесудің нақты атауын тырнақшаға алып, күнін жаз. Аралық үшін «Апталық кездесу» кездесуінің YYYY-MM-DD мен YYYY-MM-DD аралығындағы қайталануларын болдырма деп жаз.',
  occurrenceCancelMissing: 'Сол күні Google Calendar күнтізбесінде сәйкес қайталану табылмады.',
  occurrenceCancelAmbiguous: 'Сол күні осы атаумен бірнеше кездесу бар. Нақты қайталануды Google Calendar ішінен таңда.',
  occurrenceCancelUnavailable: 'Бұл өзің ұйымдастыратын алдағы кездесу екені расталмады. Google Calendar ішінен тексеріп, қажет болса жаңа сұрау жібер.',
  occurrenceCancelOne: 'Тек осы қайталану',
  occurrenceCancelListed: 'Тек төменде көрсетілген қайталанулар',
  occurrenceRangeAmbiguous: 'Таңдалған күні осы атаумен бірнеше серия немесе бөлек кездесу бар. Күндер аралығын қысқарт немесе Google Calendar ішінен таңда.',
  occurrenceCancelTooMany: 'Күндер аралығын қысқарт. Бір ретте сегіз қайталануға дейін тексеруге болады.',
  occurrenceCancelCheck: 'Күнтізбені тексеру',
  occurrenceCancelPending: 'Бас тарту әлі расталмады. Ағымдағы күйді көру үшін күнтізбені тексер.',
  occurrenceCancelQueued: 'Расталды, орындалуын күтіп тұр.',
  occurrenceCancelContinue: 'Расталған бас тартуларды жалғастыру',
  seriesScope: 'Бүкіл серия, өткен кездесулерді қоса',
  seriesMoveHelp: 'Бүкіл серия үшін «Нақты атау» сериясының барлық қайталауын 16:30-ға ауыстыр деп жаз. Бір кездесу үшін қазіргі күнін көрсет.',
  seriesUnsafe: 'Серияны Google Calendar ішінде тексер. Ерекшеліктер, қатысушылар, күрделі қайталау ережесі немесе толық емес іздеу өзгеріске кедергі болуы мүмкін.',
  seriesOverlap: 'Бұл сұрауда бүкіл серия мен оның бір кездесуі өзгереді. Алдымен серияны, расталған соң жеке кездесуді өзгерт.',
  seriesFuture: 'Серияның нақты атауын, кездесу күнін және жаңа уақытты жаз. Мысалы: «Кездесу» сериясын 2026-12-01 күнінен бастап 16:30-ға ауыстыр.',
  splitScope: (day: string) => `${day} күнінен бастап осы және кейінгі кездесулер`,
  splitChecking: 'Серияның бөлінгенін Google Calendar арқылы тексеріп жатырмын.',
  splitPartial: 'Google Calendar бастапқы серияны қысқартты. Жаңа серия әлі расталмады. «Күнтізбені тексеру» түймесін бас.',
  splitRejected: 'Google Calendar бастапқы серияны қысқартты және жаңасын қабылдамады. Кестені қайтару үшін «Серияны қалпына келтіру» түймесін бас.',
  splitUndoing: 'Серияны қалпына келтіру жалғасып жатыр. «Қалпына келтіруді тексеру» түймесін бас.',
  splitCheckButton: 'Күнтізбені тексеру', splitRestoreButton: 'Серияны қалпына келтіру', splitUndoCheckButton: 'Қалпына келтіруді тексеру',
  seriesUndoUnverified: 'Кері қайтару расталмады. Қайта әрекет етпес бұрын серияны Google Calendar ішінде тексер.',
  compoundNeeded: 'Бірнеше өзгеріс бар, бірақ әрқайсысын сенімді сәйкестендіре алмадым. Қайсысынан бастайын? Әзірге ештеңе өзгерткен жоқпын.',
  replacementNeeded: 'Ауыстыру үшін тапсырманың қазіргі және жаңа атауын бірге жаз.',
  taskGroupNeeded: 'Тапсырмаларды ата. Орындарын ауыстырсаң, жаңа күнін де жаз.',
  noPeople: 'Қосылған Notion жұмыс кеңістігінде контактілер базасы жоқ. Иесінен brAIn үлгісін қосуды сұраңыз.',
  sharedAlias: (title) => `Екі контактінің аты немесе лақап аты бірдей. Қайсысы — ${title}?`,
  ambiguousContact: (title) => `«${title}» бойынша бірнеше контакт табылды. Қажетті контактінің нақты аты қандай?`,
  ambiguousLink: (title) => `«${title}» бойынша бірнеше контакт табылды. Қайсысын байланыстырайын?`,
  contactsExist: 'Бұл контактілер Notion жүйесінде бар.',
  recordMissing: (title, source = 'Notion') => `«${title}» жазбасы табылмады. Оның ${source} жүйесіндегі нақты атауы қандай?`,
  ambiguousRecord: (title, source = 'Notion') => `«${title}» бойынша бірнеше жазба табылды. Қажетті жазбаның ${source} жүйесіндегі нақты атауы қандай?`,
  taskSearchIncomplete: 'Google Tasks нәтижелерінің барлығын тексеру мүмкін болмады. Қажетті тапсырманы Google Tasks қызметінен ізде.',
  taskQueryUnavailable: 'Сипаттама бойынша іздеу уақытша қолжетімсіз. Қайталап көр немесе /tasks арқылы тізімді аш.',
  taskDescriptionMissing: (reference) => `Google Tasks ішінде «${reference}» сипаттамасына сай тапсырма табылмады. Тізімнің атауын немесе тағы бір белгісін айта аласың ба?`,
  taskPick: 'Google Tasks ішінде бірнеше тапсырма табылды. Нөмірін көрсет, мысалы «екінші тапсырманы аяқта».',
  timeUnchanged: 'Жазбада осы уақыт көрсетілген.',
  editUnchanged: 'Жазбада осы атау немесе сипаттама бұрыннан бар.',
  editNotionDirectly: 'Пішімін немесе бастапқы мәтінін сақтау үшін бұл өрісті Notion ішінде өңдеңіз.',
  taskComplete: 'Тапсырма орындалып қойған.',
  taskMatchesComplete: 'Google Tasks ішіндегі сәйкес тапсырмалар орындалып қойған.',
  buttonExpired: 'Бұл түйме енді жұмыс істемейді.',
  declined: 'Сұрау қабылданбады.',
  alreadyApproved: 'Бұл сұрау расталған.',
  approvalExpired: 'Растау мерзімі аяқталды. Сұрауды қайта жіберіңіз.',
  requestInProgress: 'Сұрау өңделіп жатыр.',
  add: 'Қосу',
  cancel: 'Болдырмау',
  complete: 'Аяқтау',
  update: 'Жаңарту',
  approvalPrompt: 'Notion жүйесіндегі өзгерістерді растайсыз ба?',
  approvalTooLong: 'Өзгерістер бір хабарламаға сыймайды. Сұрауды бірнеше бөлікке бөліңіз.',
  aliases: 'Басқа аттары',
  contacts: 'Контактілер',
  details: 'Толығырақ',
  titleLabel: 'Атауы',
  detailsBefore: 'Бұрынғы сипаттама',
  detailsAfter: 'Жаңа сипаттама',
  emptyDetails: '(бос)',
  confirmButton: 'Растау',
  declineButton: 'Бас тарту',
  undone: (title) => `«${title}» өзгерісін қайтардым.`,
  recordChanged: (title, source = 'Notion') => `«${title}» жазбасы ${source} жүйесінде өзгеріп кеткен, сондықтан оған тиіспедім. Сұрауды қайта жіберіңіз.`,
  meetingTimeBusy: (title) => `«${title}» қосылмады: негізгі Google Calendar күнтізбеңізде бұл уақыт бос емес. Қашан бос екеніңізді сұраңыз — бос уақытты ұсынамын.`,
  meetingAvailabilityUnavailable: (title) => `«${title}» үшін негізгі Google Calendar күнтізбеңізді тексере алмадым. Сұрауды қайта жіберіңіз.`,
  rejected: (title, source = 'Notion') => `${source} «${title}» өзгерісін қабылдамады. Қосылым параметрлерін тексеріңіз.`,
  unverified: (title, source = 'Notion') => `«${title}» нәтижесін растай алмадым. Қайталау алдында жазбаны ${source} жүйесінен тексеріңіз.`,
  undoButton: 'Өзгерісті қайтару',
  undoItemButton: (position) => `${position}-өзгерісті қайтару`,
  addedReceipt: ({ kind, title, when, storage }) => kind === 'note' ? `«${title}» жазбасын сақтадым.`
    : kind === 'person' ? `«${title}» контактісін қостым.`
    : storage === 'Google Calendar' ? `«${title}» оқиғасын Google Calendar күнтізбесіне қостым${when ? `: ${when}` : ''}.`
    : kind === 'task' ? `«${title}» тапсырмасын қостым${storage ? ` (${storage})` : ''}${when ? `, мерзімі — ${when}` : ''}.`
    : `«${title}» кездесуін қостым${storage ? ` (${storage})` : ''}${when ? `: ${when}` : ''}.`,
  movedReceipt: ({ title, when, storage }) => `«${title}» уақытын ауыстырдым${storage ? ` (${storage})` : ''}: енді ${when}.`,
  updatedReceipt: ({ title, storage }) => `«${title}» жазбасын жаңарттым${storage ? ` (${storage})` : ''}.`,
  cancelledReceipt: ({ title, storage }) => `«${title}» болдырылмады${storage ? ` (${storage})` : ''}.`,
  completedReceipt: ({ title, storage }) => `«${title}» орындалды деп белгіледім${storage ? ` (${storage})` : ''}.`,
  workBlockReceipt: (title, range) => `«${title}» үшін Google Calendar күнтізбесінде уақыт бөлдім: ${range}.`,
  addedEventsHeader: (count) => `Google Calendar күнтізбесіне ${count} оқиға қостым:`,
  addedTasksHeader: (count) => `Google Tasks жүйесіне ${count} тапсырма қостым:`,
  moreReceiptItems: (count) => `…және тағы ${count}.`,
  openLink: 'ашу',
  noteRewritePending: 'Мәтінді өзгертпей сақтадым: өңделген нұсқа расталмады.',
  noteSyncPending: 'Google Docs көшірмесі әлі расталмады.',
  openNoteButton: 'Жазбаны ашу',
  noteItemButton: (position) => `${position}-жазба`,
  noteOriginalButton: (transcript) => transcript ? 'Транскрипт' : 'Бастапқы мәтін',
  added: 'Қосылды',
  cancelled: 'Болдырылмады',
  completed: 'Орындалды',
  updated: 'Жаңартылды',
  alreadyUndone: 'Өзгеріс қайтарылған.',
  undoUnavailable: 'Бұл өзгерісті қайтару мүмкін емес.',
  undoDependentsFirst: 'Алдымен осы сұраудағы байланысты жазбалардың өзгерістерін қайтарыңыз.',
  unverifiedUndo: 'Өзгерістің қайтарылғаны расталмады. Қайталау алдында жазбаны Notion жүйесінен тексеріңіз.',
  staleUndo: 'Жазба Notion жүйесінде өзгерген. Өзгеріс қайтарылмады.',
  undoConflict: 'Жазба Notion жүйесінде өзгерген немесе басқа жазбалармен байланыстырылған. Тексергеннен кейін өзгерісті қайта қайтарып көріңіз.',
  undoRejected: 'Notion өзгерісті қайтаруға рұқсат бермеді. Қайталау алдында қолжетімділікті тексеріңіз.',
  undoInProgress: 'Өзгеріс қайтарылып жатыр.',
};

const messages: Record<NonNullable<PlannerInput['replyLanguage']>, AgentMessages> = { en, ru, kk };

export function agentMessages(language: PlannerInput['replyLanguage'] = 'en'): AgentMessages {
  return messages[language];
}

/** What someone without brAIn access sees. Russian unless Telegram reports another supported language. */
export function guestReply(language: PlannerInput['replyLanguage'], code: string, start: boolean, starsPrice?: number): string {
  const words = messages[language ?? 'ru'];
  if (starsPrice !== undefined) return start ? words.guestWelcomePaid(code, starsPrice) : words.guestAccessPaid(code, starsPrice);
  return start ? words.guestWelcome(code) : words.guestAccess(code);
}

export type DemoGuestNotice = { kind: 'welcome'; until: string } | { kind: 'limit'; code: string } | { kind: 'busy' };

/** What a Demo Day guest sees instead of the agent: the welcome, or why this request was not served. */
export function demoGuestReply(language: PlannerInput['replyLanguage'], notice: DemoGuestNotice): string {
  const words = messages[language ?? 'ru'];
  return notice.kind === 'welcome' ? words.demoWelcome(notice.until)
    : notice.kind === 'limit' ? words.demoGuestLimit(notice.code) : words.demoBusy;
}
