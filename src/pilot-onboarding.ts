import type { PoolClient } from 'pg';
import type { AgentReply } from './agent.js';
import type { ChannelEvent } from './channels.js';
import type { PilotEnrollmentStore } from './pilot-enrollment.js';

interface PilotOnboardingOptions {
  store: Pick<PilotEnrollmentStore, 'preview' | 'claim'>;
  checkLease(): Promise<void>;
  verifyJob(client: Pick<PoolClient, 'query'>): Promise<void>;
}

const senderIdPattern = /^[1-9]\d{0,19}$/u;
const pilotStart = /^\/start(?:@\w+)?\s+pilot(?:[_-]|(?=\s|$))/iu;
const validPilotStart = /^\/start(?:@\w+)?\s+pilot_([A-Za-z0-9_-]{32})$/iu;
const pilotDecision = /^pi(?::|\s|$)/u;
const validPilotDecision = /^pi:([A-Za-z0-9_-]{32})$/u;

const copy = {
  en: {
    unavailable: 'This brAIn pilot invitation is unavailable. Ask the pilot owner for a new invitation for your Telegram account.',
    consent: [
      'Join the brAIn pilot with this Telegram account.',
      'If you join, brAIn records the dates when it completes a note, task or calendar action and Telegram accepts the reply. The pilot report shows group-level counts and dates.',
      'Use /delete-my-data to remove your stored data.',
    ],
    button: 'Join pilot',
    joined: 'Welcome to the brAIn pilot.',
    alreadyJoined: 'This Telegram account has joined the brAIn pilot.',
    guidance: [
      'Use /google to connect Google for tasks and calendar events.',
      'Open /expo for the guided voice note, Google task, calendar block, and reminder rehearsal.',
      'Choose your reply language with /language kk, /language ru or /language en.',
    ],
  },
  ru: {
    unavailable: 'Это приглашение в пилот brAIn недоступно. Попросите организатора прислать новое приглашение для вашего аккаунта Telegram.',
    consent: [
      'Присоединяйтесь к пилоту brAIn с этого аккаунта Telegram.',
      'Если вы присоединитесь, brAIn будет отмечать дни, когда он сохранил заметку или выполнил действие с задачей либо календарём и Telegram принял ответ. В отчёте будут сводные числа и даты по группам.',
      'Чтобы удалить сохранённые данные, отправьте /delete-my-data.',
    ],
    button: 'Присоединиться',
    joined: 'Добро пожаловать в пилот brAIn.',
    alreadyJoined: 'Этот аккаунт Telegram уже участвует в пилоте brAIn.',
    guidance: [
      'Подключите Google через /google, чтобы работать с задачами и календарём.',
      'Откройте /expo, чтобы пройти сценарий с голосовой заметкой, задачей, блоком в календаре и напоминанием.',
      'Язык ответов можно выбрать командами /language kk, /language ru или /language en.',
    ],
  },
  kk: {
    unavailable: 'Бұл brAIn пилотына шақыру қолжетімсіз. Ұйымдастырушыдан өз Telegram аккаунтыңызға жаңа шақыру жіберуін сұраңыз.',
    consent: [
      'Осы Telegram аккаунтымен brAIn пилотына қосылыңыз.',
      'Қосылсаңыз, brAIn жазба сақтап немесе тапсырма не күнтізбемен жұмыс істеп, Telegram жауапты қабылдаған күндерді белгілейді. Есепте әр топ бойынша жиынтық сандар мен күндер көрсетіледі.',
      'Сақталған деректеріңізді өшіру үшін /delete-my-data пәрменін жіберіңіз.',
    ],
    button: 'Пилотқа қосылу',
    joined: 'brAIn пилотына қош келдіңіз.',
    alreadyJoined: 'Бұл Telegram аккаунты brAIn пилотына қосылған.',
    guidance: [
      'Тапсырмалармен және күнтізбемен жұмыс істеу үшін Google аккаунтыңызды /google пәрменімен қосыңыз.',
      'Дауыстық жазба, тапсырма, күнтізбедегі уақыт және еске салғыш сценарийін /expo пәрменімен ашыңыз.',
      'Жауап тілін /language kk, /language ru немесе /language en пәрменімен таңдаңыз.',
    ],
  },
};

export async function pilotOnboardingCommand(event: ChannelEvent, options: PilotOnboardingOptions): Promise<AgentReply | null> {
  if (event.provider !== 'telegram' || event.senderId !== event.chatId || !senderIdPattern.test(event.senderId)) return null;
  const input = event.input;
  const identity = { accountId: event.accountId, senderId: event.senderId };
  const words = copy[event.languageHint ?? 'en'];
  const welcome = (heading: string) => [heading, '', ...words.guidance].join('\n');

  if (input.kind === 'text') {
    const text = input.text.trim();
    if (!pilotStart.test(text)) return null;
    const token = validPilotStart.exec(text)?.[1];
    if (!token || event.provenance !== 'direct') return { text: words.unavailable };
    await options.checkLease();
    const preview = await options.store.preview(identity, token);
    await options.checkLease();
    if (preview === 'available') return { text: words.consent.join('\n\n'), buttons: [{ text: words.button, data: `pi:${token}` }] };
    return { text: preview === 'already-joined' ? welcome(words.alreadyJoined) : words.unavailable };
  }

  if (input.kind !== 'decision' || !pilotDecision.test(input.data)) return null;
  const token = validPilotDecision.exec(input.data)?.[1];
  if (!token || event.provenance !== 'direct') return { text: words.unavailable };
  await options.checkLease();
  const result = await options.store.claim(identity, token, event.receivedAt, options.verifyJob);
  await options.checkLease();
  if (result === 'joined') return { text: welcome(words.joined) };
  return { text: result === 'already-joined' ? welcome(words.alreadyJoined) : words.unavailable };
}
