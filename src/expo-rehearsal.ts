import { tap } from './commands.js';
import { z } from 'zod';
import type { AgentReply } from './agent.js';
import type { ChannelEvent } from './channels.js';
import type { SecondBrainNote } from './second-brain.js';

type GoogleSetup = 'unconfigured' | 'loopback' | 'public-https' | 'bound';
type NoteSummary = Pick<SecondBrainNote, 'id' | 'status' | 'format' | 'mode' | 'transcript' | 'tags'>;

interface ExpoRehearsalOptions {
  checkAccess(): Promise<void>;
  settings(): Promise<{ language?: ChannelEvent['languageHint']; timezone: string }>;
  google(): Promise<GoogleSetup>;
  note(noteId: string): Promise<NoteSummary | null>;
}

const command = /^\/expo(?:@\w+)?(?=\s|$)/iu;
const uuid = z.uuid();
const captureSample = '«Запиши заметку Expo. Айдана сказала 18 декабря send three slides, егер макет дайын болса».';

const copy = {
  en: {
    heading: 'Expo rehearsal',
    direct: 'Send /expo directly in this private chat.',
    usage: 'Use /expo or /expo <note ID>. Find the ID in /notes.',
    missing: 'That note is unavailable. Choose one from /notes.',
    capture: 'Set /note_style clean and record a voice note mixing Kazakh, Russian and English. Include a name, date, number and condition. For example, say',
    recall: 'Ask about your own note in your own words and open the source. For example, “How many slides did Aidana ask for?” Send /expo <note ID> to check that note.',
    voice: 'Voice note',
    text: 'Text note',
    transcript: 'Transcript saved',
    noTranscript: 'Transcript unavailable. /note_original opens the saved source text.',
    original: 'Original text',
    summary: (format: string, mode: string, tags: number, original: string) => `${format} · ${mode} · Tags ${tags}\n${original}`,
    compare: 'Compare both views with what you said. Check the name, date, number and condition.',
    record: 'Record a voice note to rehearse speech capture.',
    google: {
      unconfigured: 'Google setup is unavailable on this service.',
      loopback: 'To connect Google, open the /google link on the computer running brAIn.',
      'public-https': 'Use /google to connect Google Tasks and Calendar.',
      bound: 'A Google connection is saved. If it has expired, reconnect with /google.',
    },
    work: 'Review and confirm the plan, then open the actual Google Task and Calendar work block.',
    taskTitle: 'task title',
    reminder: (timezone: string) => `Set a test alert with /remind YYYY-MM-DD HH:MM <message> in ${timezone}. Check it on your phone and tap the acknowledgement button on the reminder.`,
  },
  ru: {
    heading: 'Репетиция Expo',
    direct: 'Отправь /expo напрямую в этом личном чате.',
    usage: 'Отправь /expo или /expo <ID заметки>. ID можно найти в /notes.',
    missing: 'Заметка недоступна. Выбери запись через /notes.',
    capture: 'Выбери /note_style clean и запиши голосовое, смешав казахский, русский и английский. Укажи имя, дату, число и условие. Например, скажи',
    recall: 'Спроси о своей заметке своими словами и открой источник. Например, «Сколько слайдов попросила Айдана?» Отправь /expo <ID заметки>, чтобы проверить запись.',
    voice: 'Голосовая заметка',
    text: 'Текстовая заметка',
    transcript: 'Расшифровка сохранена',
    noTranscript: 'Расшифровка недоступна. /note_original откроет сохранённый исходный текст.',
    original: 'Исходный текст',
    summary: (format: string, mode: string, tags: number, original: string) => `${format} · ${mode} · Тегов ${tags}\n${original}`,
    compare: 'Сравни обе версии заметки с голосовым. Проверь имя, дату, число и условие.',
    record: 'Запиши голосовое, чтобы проверить распознавание речи.',
    google: {
      unconfigured: 'Здесь пока недоступно подключение Google.',
      loopback: 'Чтобы подключить Google, открой ссылку из /google на компьютере, где запущен brAIn.',
      'public-https': 'Подключи Google Tasks и Calendar через /google.',
      bound: 'Подключение Google сохранено. Если доступ истёк, переподключись через /google.',
    },
    work: 'Проверь и подтверди план, затем открой созданную задачу и рабочий блок в Google.',
    taskTitle: 'название задачи',
    reminder: (timezone: string) => `Поставь тестовое напоминание через /remind YYYY-MM-DD HH:MM <текст>. Часовой пояс ${timezone}. Проверь, что оно появилось на телефоне, и нажми кнопку подтверждения в напоминании.`,
  },
  kk: {
    heading: 'Expo дайындығы',
    direct: 'Осы жеке чатқа /expo пәрменін тікелей жібер.',
    usage: '/expo немесе /expo <жазба ID> пәрменін жібер. ID нөмірін /notes тізімінен ал.',
    missing: 'Жазба қолжетімсіз. /notes тізімінен бір жазба таңда.',
    capture: '/note_style clean пәрменін таңда да, қазақша, орысша және ағылшынша араластырып дауыстық жазба жібер. Есімді, күнді, санды және шартты айт. Мысалы',
    recall: 'Өз жазбаң туралы өз сөзіңмен сұра да, дереккөзді аш. Мысалы, «Айдана қанша слайд сұрады?» Жазбаны тексеру үшін /expo <жазба ID> пәрменін жібер.',
    voice: 'Дауыстық жазба',
    text: 'Мәтіндік жазба',
    transcript: 'Сөйлеген сөздің мәтіні сақталған',
    noTranscript: 'Сөйлеген сөздің мәтіні қолжетімсіз. /note_original пәрмені сақталған бастапқы мәтінді ашады.',
    original: 'Бастапқы мәтін',
    summary: (format: string, mode: string, tags: number, original: string) => `${format} · ${mode} · Тег саны ${tags}\n${original}`,
    compare: 'Жазбаның екі нұсқасын дыбыспен салыстыр. Есімді, күнді, санды және шартты тексер.',
    record: 'Дауысты тануды тексеру үшін дауыстық жазба жібер.',
    google: {
      unconfigured: 'Бұл қызметте Google қосу әзірге қолжетімсіз.',
      loopback: 'Google қосу үшін /google сілтемесін brAIn жұмыс істеп тұрған компьютерден аш.',
      'public-https': 'Google Tasks пен Calendar қызметтерін /google пәрменімен қос.',
      bound: 'Google байланысы сақталған. Рұқсат мерзімі өтсе, /google арқылы қайта қос.',
    },
    work: 'Жоспарды тексеріп, раста. Содан кейін Google-дағы тапсырма мен күнтізбедегі жұмыс уақытын ашып тексер.',
    taskTitle: 'тапсырма атауы',
    reminder: (timezone: string) => `/remind YYYY-MM-DD HH:MM <мәтін> пәрменімен сынақ еске салғышын қой. Уақыт белдеуі ${timezone}. Хабарламаның телефоныңа келгенін тексеріп, еске салғыштағы растау түймесін бас.`,
  },
};

export async function expoRehearsalCommand(event: ChannelEvent, options: ExpoRehearsalOptions): Promise<AgentReply | null> {
  if (event.provider !== 'telegram' || event.chatId !== event.senderId || event.input.kind !== 'text') return null;
  const text = event.input.text.trim();
  const prefix = command.exec(text);
  if (!prefix) return null;
  if (event.provenance !== 'direct') return { text: copy[event.languageHint ?? 'en'].direct };

  const argument = text.slice(prefix[0].length).trim();
  const id = uuid.safeParse(argument);
  await options.checkAccess();
  const { language, timezone } = await options.settings();
  await options.checkAccess();
  const words = copy[language ?? event.languageHint ?? 'en'];
  if (argument && !id.success) return { text: words.usage };

  const note = id.success ? await options.note(id.data.toLowerCase()) : null;
  if (id.success) {
    await options.checkAccess();
    if (note?.status !== 'open') return { text: words.missing };
  }

  const google = await options.google();
  await options.checkAccess();
  if (!note) {
    return { text: [words.heading, words.google[google], `${words.capture}\n${captureSample}`,
      words.recall, ...(google === 'bound' ? [words.work] : []), words.reminder(timezone)].join('\n\n') };
  }

  const voice = note.format === 'audio';
  const original = note.transcript ? words.transcript : voice ? words.noTranscript : words.original;
  const views = `${tap('note_show', note.id)}\n${tap('note_original', note.id)}`;
  const work = google === 'bound'
    ? [`/note_work ${note.id} | ${words.taskTitle} | YYYY-MM-DD | YYYY-MM-DD HH:MM-HH:MM\n${words.work}`] : [];
  return { text: [
    words.summary(voice ? words.voice : words.text, note.mode, note.tags?.length ?? 0, original),
    `${views}\n${voice ? words.compare : words.record}`,
    words.google[google], ...work, words.reminder(timezone),
  ].join('\n\n') };
}
