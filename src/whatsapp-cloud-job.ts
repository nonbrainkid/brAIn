import type { AgentReply } from './agent.js';
import { inboxIdentityKey, parseLinkCode, type ChannelAccounts, type ResolvedIdentity } from './channel-accounts.js';
import { channelLinkCopy, linkConfirmationPrompt, linkLapsedNotice } from './channel-link-command.js';
import type { ChannelEvent } from './channels.js';
import { emergencyLocationReply } from './emergency-reply.js';
import type { AcceptedReplyKind, Inbox, InboxJob } from './inbox.js';
import { JobLease, JobLeaseLostError } from './job-lease.js';
import { inlineReplyLinks } from './reply-links.js';
import { isBuyRequest, starsBuyData } from './stars-command.js';
import type { TelegramPrivacy } from './telegram-privacy.js';
import {
  renderWhatsAppCloudReply, retryableWhatsAppError, whatsappErrorClass, whatsappLanguage, withinServiceWindow,
  type CloudRenderable, type WhatsAppAddress, type WhatsAppButtonBinder, type WhatsAppCloudSender, type WhatsAppLanguage,
} from './whatsapp-cloud.js';

/**
 * Worker side of the WhatsApp Cloud API channel. Each queued WhatsApp message is resolved to its account (linked
 * Telegram account or WhatsApp-only account), WhatsApp-specific inputs are answered here (link codes, unlink, numbered
 * menus, erasure of a WhatsApp-only account, unsupported media), and everything else runs through the same replyFor as
 * Telegram, as the canonical account. Replies go back to WhatsApp.
 */

export interface CloudJobReply extends AgentReply {
  document?: unknown;
  followUp?: AgentReply;
  afterAccepted?: () => Promise<void>;
  measuredAs?: AcceptedReplyKind;
  edit?: true;
}

export interface WhatsAppCloudJobOptions {
  /** Inbox account of the Cloud API channel (wacloud:<phone-number-id>). */
  accountId: string;
  telegramAccount: string;
  key: Buffer;
  inbox: Pick<Inbox, 'renew' | 'retry' | 'complete' | 'completeWithReply' | 'reserveReplyDispatch'>;
  accounts: Pick<ChannelAccounts, 'resolve' | 'redeemCode' | 'unlinkIdentity' | 'setMenu'>;
  privacy: Pick<TelegramPrivacy, 'begin' | 'erase'>;
  sender: WhatsAppCloudSender;
  binder: WhatsAppButtonBinder;
  /** The code owner's Telegram chat, where a link must be confirmed. */
  telegram: { sendText(chatId: string, text: string, buttons?: readonly { text: string; data: string }[]): Promise<void> };
  /** Emergency help marker, when EMERGENCY_HELP_ENABLED: a shared location is answered only while it is active. */
  emergency?: { active(senderId: string): Promise<{ language: WhatsAppLanguage } | null> };
  /** Saved reply language of a canonical sender. */
  language?: (senderId: string) => Promise<WhatsAppLanguage | undefined>;
  replyFor: (job: InboxJob, lease: JobLease) => Promise<CloudJobReply | 'retry' | null>;
  now?: () => Date;
}

const copy: Record<WhatsAppLanguage, {
  unsupported: string; staleButton: string; location: string; codeAccepted: string; codeInvalid: string; codeExpired: string;
  codeUsed: string; codeLimited: string; alreadyLinked: string; unlinked: string; notLinked: string; eraseLinked: string;
  eraseConfirm: string; eraseButton: string; erased: string; eraseExpired: string; starsOnly: string; exportOnly: string;
  whoamiLinked: string; whoamiOwn: (code: string) => string; promptFailed: string;
}> = {
  ru: {
    unsupported: 'В WhatsApp я пока читаю текст, голосовые, кнопки и геолокацию. Фото, видео, файлы и стикеры не открываю.',
    staleButton: 'Эта кнопка устарела. Повторите запрос сообщением.',
    location: 'Геолокацию не сохраняю: она нужна только для экстренной помощи. Если нужна помощь, звоните 112. Адрес для встречи напишите текстом.',
    codeAccepted: 'Код принят. Подтвердите привязку в Telegram: туда пришёл вопрос с этим номером.',
    codeInvalid: 'Код не подошёл. Проверьте его или получите новый в Telegram: /link_whatsapp.',
    codeExpired: 'Срок кода истёк. Получите новый в Telegram: /link_whatsapp.',
    codeUsed: 'Этот код уже использован. Получите новый в Telegram: /link_whatsapp.',
    codeLimited: 'Слишком много неверных кодов. Попробуйте через час.',
    alreadyLinked: 'Этот WhatsApp уже привязан к аккаунту brAIn. Отвязать: /unlink.',
    unlinked: 'Этот WhatsApp отвязан от Telegram-аккаунта. Здесь снова отдельный аккаунт brAIn.',
    notLinked: 'Этот WhatsApp не привязан к Telegram. Чтобы привязать, отправьте /link_whatsapp в Telegram-боте brAIn.',
    eraseLinked: 'Этот WhatsApp привязан к Telegram-аккаунту. Удалить все данные можно в Telegram командой /delete_my_data. Отвязать только этот номер: /unlink.',
    eraseConfirm: 'Удалить все данные brAIn этого WhatsApp-аккаунта: заметки, память, напоминания, историю и доступ к Google и Notion? Подтвердите в течение 10 минут.',
    eraseButton: 'Удалить данные',
    erased: 'Данные brAIn этого WhatsApp-аккаунта удалены. Копии в Google и Notion остаются там; доступ brAIn можно отозвать в настройках этих сервисов.',
    eraseExpired: 'Это подтверждение больше не действует. Отправьте /delete_my_data ещё раз.',
    starsOnly: 'Оплата через Telegram Stars доступна только в Telegram-боте brAIn.',
    exportOnly: 'Файл с заметками пока отправляю только в Telegram. Откройте бота brAIn там и повторите команду.',
    whoamiLinked: 'Этот WhatsApp привязан к вашему Telegram-аккаунту brAIn.',
    whoamiOwn: (code) => `Это отдельный WhatsApp-аккаунт brAIn. Код аккаунта: ${code}`,
    promptFailed: 'Не удалось отправить вопрос о привязке в Telegram. Получите новый код там: /link_whatsapp.',
  },
  kk: {
    unsupported: 'WhatsApp-та әзірге мәтін, дауыстық хабар, батырма және геолокацияны ғана оқимын.',
    staleButton: 'Бұл батырма ескірген. Сұрауды хабармен қайталаңыз.',
    location: 'Геолокацияны сақтамаймын: ол тек төтенше көмек үшін керек. Көмек керек болса, 112-ге қоңырау шалыңыз.',
    codeAccepted: 'Код қабылданды. Байланыстыруды Telegram-да растаңыз: сұрақ сонда жіберілді.',
    codeInvalid: 'Код сәйкес келмеді. Telegram-да жаңасын алыңыз: /link_whatsapp.',
    codeExpired: 'Кодтың мерзімі өтті. Telegram-да жаңасын алыңыз: /link_whatsapp.',
    codeUsed: 'Бұл код қолданылған. Telegram-да жаңасын алыңыз: /link_whatsapp.',
    codeLimited: 'Қате код тым көп. Бір сағаттан кейін көріңіз.',
    alreadyLinked: 'Бұл WhatsApp brAIn аккаунтына байланыстырылған. Ажырату: /unlink.',
    unlinked: 'Бұл WhatsApp Telegram аккаунтынан ажыратылды.',
    notLinked: 'Бұл WhatsApp Telegram-ға байланыстырылмаған. brAIn Telegram-ботына /link_whatsapp жіберіңіз.',
    eraseLinked: 'Бұл WhatsApp Telegram аккаунтына байланыстырылған. Барлық деректерді Telegram-да /delete_my_data арқылы өшіруге болады. Тек осы нөмірді ажырату: /unlink.',
    eraseConfirm: 'Осы WhatsApp аккаунтының барлық brAIn деректерін өшіру керек пе? 10 минут ішінде растаңыз.',
    eraseButton: 'Деректерді өшіру',
    erased: 'Осы WhatsApp аккаунтының brAIn деректері өшірілді.',
    eraseExpired: 'Бұл растау енді жарамсыз. /delete_my_data қайта жіберіңіз.',
    starsOnly: 'Telegram Stars арқылы төлем тек brAIn Telegram-ботында қолжетімді.',
    exportOnly: 'Жазбалар файлын әзірге тек Telegram-ға жіберемін.',
    whoamiLinked: 'Бұл WhatsApp brAIn Telegram аккаунтыңызға байланыстырылған.',
    whoamiOwn: (code) => `Бұл бөлек brAIn WhatsApp аккаунты. Аккаунт коды: ${code}`,
    promptFailed: 'Telegram-ға растау сұрағын жіберу мүмкін болмады. Сонда жаңа код алыңыз: /link_whatsapp.',
  },
  en: {
    unsupported: 'In WhatsApp I read text, voice notes, buttons and locations for now. I do not open photos, videos, files or stickers.',
    staleButton: 'This button has expired. Send the request as a message again.',
    location: 'I do not keep locations: they are used only for emergency help. If you need help, call 112. Type a meeting address as text.',
    codeAccepted: 'Code accepted. Confirm the link in Telegram: a question with this number was sent there.',
    codeInvalid: 'That code did not match. Check it or get a new one in Telegram: /link_whatsapp.',
    codeExpired: 'That code has expired. Get a new one in Telegram: /link_whatsapp.',
    codeUsed: 'That code was already used. Get a new one in Telegram: /link_whatsapp.',
    codeLimited: 'Too many wrong codes. Try again in an hour.',
    alreadyLinked: 'This WhatsApp is already linked to a brAIn account. Unlink: /unlink.',
    unlinked: 'This WhatsApp was unlinked from the Telegram account. It is a separate brAIn account again.',
    notLinked: 'This WhatsApp is not linked to Telegram. To link it, send /link_whatsapp to the brAIn Telegram bot.',
    eraseLinked: 'This WhatsApp is linked to a Telegram account. Delete all data with /delete_my_data in Telegram, or unlink only this number with /unlink.',
    eraseConfirm: 'Delete all brAIn data of this WhatsApp account: notes, memory, reminders, history and Google and Notion access? Confirm within 10 minutes.',
    eraseButton: 'Delete my data',
    erased: 'The brAIn data of this WhatsApp account was deleted. Copies in Google and Notion stay there; you can revoke brAIn in those services.',
    eraseExpired: 'This confirmation is no longer valid. Send /delete_my_data again.',
    starsOnly: 'Telegram Stars payment is available only in the brAIn Telegram bot.',
    exportOnly: 'For now the notes file is sent only in Telegram. Open the brAIn bot there and repeat the command.',
    whoamiLinked: 'This WhatsApp is linked to your brAIn Telegram account.',
    whoamiOwn: (code) => `This is a separate brAIn WhatsApp account. Account code: ${code}`,
    promptFailed: 'The link question could not be sent to Telegram. Get a new code there: /link_whatsapp.',
  },
};

const eraseCommand = /^\/delete-my-data$/u;
const unlinkHere = /^(?:\/unlink(?:[-_]telegram)?|отвяжи(?:\s+(?:telegram|телеграм|этот\s+номер))?|unlink(?:\s+telegram)?)[\s.!]*$/iu;
const linkHere = /^(?:\/link[-_]whatsapp|\/link[-_]telegram|\/link)$/iu;
const whoami = /^\/whoami$/u;

/** A queued Cloud API message: the configured account, a 1:1 chat with a known sender address. */
export function validCloudEvent(event: ChannelEvent, accountId: string): boolean {
  return event.provider === 'whatsapp' && event.accountId === accountId && event.chatId === event.senderId
    && event.channel === undefined && Boolean(event.whatsapp?.phone || event.whatsapp?.userId);
}

/** The event as its canonical account: Telegram-shaped owner keys, WhatsApp-only fields removed, replies marked for WhatsApp. */
export function canonicalEvent(event: ChannelEvent, identity: Pick<ResolvedIdentity, 'canonicalSenderId'>, telegramAccount: string): ChannelEvent {
  const { whatsapp: _address, sharedLocation: _location, unsupportedMessage: _unsupported, callbackMessageId: _message,
    noteWorkPromptMessageId: _prompt, groupGuestCountPromptMessageId: _guests, promptReply: _reply, forwardedMeetingText: _meeting,
    forwardedQuoteText: _quote, sharedContact: _contact, subjectKey: _subject, ...rest } = event;
  return { ...rest, provider: 'telegram', accountId: telegramAccount, eventId: `wa:${event.eventId}`,
    chatId: identity.canonicalSenderId, senderId: identity.canonicalSenderId, channel: 'whatsapp' };
}

type PreRouted = { reply: CloudJobReply } | { event: ChannelEvent };

async function preRoute(raw: ChannelEvent, identity: ResolvedIdentity, job: InboxJob, lease: JobLease, language: WhatsAppLanguage,
  options: WhatsAppCloudJobOptions): Promise<PreRouted> {
  const words = copy[language];
  if (raw.unsupportedMessage) return { reply: { text: words.unsupported } };
  let event = raw;
  if (raw.input.kind === 'decision') {
    const data = options.binder.verify(identity.identityKey, raw.input.data);
    if (!data) return { reply: { text: words.staleButton } };
    event = { ...raw, input: { kind: 'decision', callbackId: raw.eventId, data } };
  }
  const text = event.input.kind === 'text' && event.provenance === 'direct' ? event.input.text.trim() : '';
  if (identity.menu && /^\d{1,3}$/u.test(text)) {
    const choice = identity.menu[Number(text) - 1];
    if (choice) event = { ...event, input: { kind: 'decision', callbackId: raw.eventId, data: choice } };
  }
  if (raw.sharedLocation) {
    const active = await options.emergency?.active(identity.canonicalSenderId);
    const help = active ? emergencyLocationReply(raw.sharedLocation.latitude, raw.sharedLocation.longitude, active.language) : null;
    return { reply: { text: help ?? words.location } };
  }
  const code = event.provenance === 'direct' && text ? parseLinkCode(text) : null;
  if (code) {
    await lease.check();
    const result = await options.accounts.redeemCode(identity, code);
    if (result.status === 'pending') {
      // The owner must answer in Telegram, where the code was issued, seeing which number asked.
      const ownerLanguage = await options.language?.(result.ownerSenderId);
      const prompt = linkConfirmationPrompt(identity.address, result.token, ownerLanguage);
      try {
        await options.telegram.sendText(result.ownerSenderId, prompt.text, prompt.buttons);
      } catch {
        // The pending code stays unconfirmable and expires; nothing is linked.
        console.warn('WhatsApp link confirmation could not be sent to Telegram');
        return { reply: { text: words.promptFailed } };
      }
      return { reply: { text: words.codeAccepted } };
    }
    const replies = { limited: words.codeLimited, invalid: words.codeInvalid, expired: words.codeExpired, used: words.codeUsed,
      'already-linked': words.alreadyLinked } as const;
    return { reply: { text: replies[result.status] } };
  }
  if (unlinkHere.test(text)) {
    await lease.check();
    return { reply: { text: await options.accounts.unlinkIdentity(identity.identityKey) ? words.unlinked : words.notLinked } };
  }
  if (linkHere.test(text)) return { reply: { text: identity.linked ? words.alreadyLinked : channelLinkCopy(language).fromWhatsApp } };
  if (whoami.test(text)) return { reply: { text: identity.linked ? words.whoamiLinked : words.whoamiOwn(identity.canonicalSenderId) } };
  const canonical = canonicalEvent(event, identity, options.telegramAccount);
  if (eraseCommand.test(text)) {
    if (identity.linked) return { reply: { text: words.eraseLinked } };
    await lease.check();
    const pending = await options.privacy.begin(canonical);
    return { reply: { text: words.eraseConfirm, buttons: [{ text: words.eraseButton, data: pending.data }] } };
  }
  if (event.input.kind === 'decision' && event.input.data.startsWith('erase:')) {
    if (identity.linked) return { reply: { text: words.eraseLinked } };
    await lease.check();
    const erased = await options.privacy.erase(canonical, event.input.data, job.id,
      { provider: raw.provider, accountId: raw.accountId, eventId: raw.eventId, senderId: raw.senderId });
    return { reply: { text: erased ? words.erased : words.eraseExpired } };
  }
  if ((event.input.kind === 'decision' && event.input.data === starsBuyData) || (text && isBuyRequest(text))) {
    return { reply: { text: words.starsOnly } };
  }
  return { event: canonical };
}

/** Renders and sends one reply to a WhatsApp identity, then stores or clears its numbered menu. */
export async function deliverWhatsAppReply(options: { accounts: Pick<ChannelAccounts, 'setMenu'>; sender: WhatsAppCloudSender;
  binder: WhatsAppButtonBinder },
  identity: { identityKey: string; address: WhatsAppAddress }, replies: readonly CloudRenderable[], language: WhatsAppLanguage,
  onFirstSent?: () => void): Promise<void> {
  let menu: string[] | null = null;
  let sent = 0;
  for (const reply of replies) {
    const rendered = renderWhatsAppCloudReply(reply, (data) => options.binder.bind(identity.identityKey, data), language);
    for (const message of rendered.messages) {
      await options.sender.send(identity.address, message);
      if (sent++ === 0) onFirstSent?.();
    }
    menu = rendered.menu ?? menu;
  }
  await options.accounts.setMenu(identity.identityKey, menu).catch(() => console.warn('WhatsApp menu could not be recorded'));
}

function forWhatsApp(reply: CloudJobReply, language: WhatsAppLanguage): CloudRenderable[] {
  if (reply.document) return [{ text: copy[language].exportOnly }];
  const main: CloudRenderable = { text: inlineReplyLinks(reply.text, reply.links), ...(reply.buttons?.length ? { buttons: reply.buttons } : {}),
    ...(reply.locationRequest ? { locationRequest: reply.locationRequest } : {}),
    ...(reply.contactRequest ? { contactRequest: reply.contactRequest } : {}) };
  const follow = reply.followUp ? [{ text: inlineReplyLinks(reply.followUp.text, reply.followUp.links), ...(reply.followUp.buttons?.length ? { buttons: reply.followUp.buttons } : {}),
    ...(reply.followUp.contactRequest ? { contactRequest: reply.followUp.contactRequest } : {}) }] : [];
  return [main, ...follow];
}

export async function processWhatsAppCloudJob(job: InboxJob, options: WhatsAppCloudJobOptions): Promise<void> {
  const { id, leaseId, event: raw } = job;
  const { inbox } = options;
  const now = options.now ?? (() => new Date());
  const lease = new JobLease(() => inbox.renew(id, leaseId));
  const heartbeat = setInterval(() => { void lease.check().catch(() => clearInterval(heartbeat)); }, 20_000);
  heartbeat.unref();
  try {
    if (!validCloudEvent(raw, options.accountId)) {
      await inbox.complete(id, leaseId);
      return;
    }
    await lease.check();
    const identity = await options.accounts.resolve({
      senderRef: raw.senderId, address: raw.whatsapp!, receivedAt: raw.receivedAt,
      queueIdentity: inboxIdentityKey(options.key, raw.provider, raw.accountId, raw.senderId),
    });
    if (identity.linkLapsed) {
      // The number is a guest from this message on; the owner hears about it where the link was made.
      const { ownerSenderId, reason } = identity.linkLapsed;
      const ownerLanguage = await options.language?.(ownerSenderId).catch(() => undefined);
      await options.telegram.sendText(ownerSenderId, linkLapsedNotice(identity.address, reason, ownerLanguage))
        .catch(() => console.warn('WhatsApp link notice could not be sent to Telegram'));
    }
    const language = (await options.language?.(identity.canonicalSenderId)) ?? whatsappLanguage(raw);
    const routed = await preRoute(raw, identity, job, lease, language, options);
    let reply: CloudJobReply | null;
    if ('reply' in routed) reply = routed.reply;
    else {
      const result = await lease.run(() => options.replyFor({ ...job, event: routed.event }, lease));
      if (result === 'retry') return;
      reply = result;
    }
    await lease.check();
    if (!reply) {
      await inbox.complete(id, leaseId);
      return;
    }
    if (!withinServiceWindow(raw.receivedAt, now())) {
      // Free-form messages need an open customer service window; templates are not used.
      console.warn('WhatsApp reply skipped: the customer service window is closed');
      await inbox.complete(id, leaseId);
      return;
    }
    if (!await inbox.reserveReplyDispatch(id, leaseId)) return;
    let anySent = false;
    try {
      await deliverWhatsAppReply(options, identity, forWhatsApp(reply, language), language, () => { anySent = true; });
    } catch (error) {
      try { lease.assertOwned(); } catch { return; }
      if (!anySent && retryableWhatsAppError(error)) {
        // Meta definitely rejected the first message for rate or availability: the whole reply may be sent again later.
        await inbox.retry(id, leaseId, error.retryAfterSeconds);
        return;
      }
      console.error(`WhatsApp reply could not be delivered (${whatsappErrorClass(error)}). It will not be resent.`);
      await inbox.complete(id, leaseId);
      return;
    }
    await reply.afterAccepted?.().catch(() => console.warn('Accepted WhatsApp reply context could not be recorded'));
    await lease.check();
    const kind = reply.measuredAs ?? 'setup';
    await inbox.completeWithReply(id, leaseId, kind, kind === 'agent-text' || kind === 'agent-voice' || kind === 'note-lookup'
      ? raw.receivedAt : undefined);
  } catch (error) {
    if (error instanceof JobLeaseLostError) return;
    try {
      await lease.check();
    } catch (leaseError) {
      if (leaseError instanceof JobLeaseLostError) return;
      throw leaseError;
    }
    const retryAfter = (error as { retryAfterSeconds?: unknown }).retryAfterSeconds;
    await inbox.retry(id, leaseId, typeof retryAfter === 'number' ? retryAfter : undefined);
  } finally {
    clearInterval(heartbeat);
  }
}
