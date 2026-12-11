import { tap } from './commands.js';
import { z } from 'zod';
import type { AgentReply } from './agent.js';
import { agentMessages } from './agent-messages.js';
import type { ChannelEvent } from './channels.js';
import { GoogleApiError, type GoogleGroupMeetingInvitationTarget, type GoogleWorkspace } from './google-api.js';
import type { GroupMeetingIdentity, GroupInvitationSnapshot, GroupMeetingStore } from './group-meeting-store.js';
import { formatSlot } from './meeting-coordination.js';
import type { RsvpStore } from './rsvp-tracking.js';
import type { BotLanguage } from './telegram-profiles.js';

type Options = {
  store: Pick<GroupMeetingStore, 'readInvitation' | 'setInvitationConsent' | 'prepareInvitation'
    | 'claimInvitation' | 'finishInvitation' | 'resetInvitation'>;
  google: (beforeWrite?: () => Promise<void>) => Promise<Pick<GoogleWorkspace, 'binding' | 'groupMeetingInvitations'> | undefined>;
  checkLease: () => Promise<void>;
  isActive: () => Promise<boolean>;
  guestLanguage: () => Promise<BotLanguage | undefined>;
  /** Starts tracking Google's answers to these invitations once Calendar has recorded them. */
  rsvp?: Pick<RsvpStore, 'watch'>;
};

const email = z.email().max(254);
const token = /^[A-Za-z0-9_-]{32}$/u;
const copy = {
  en: {
    saved: 'Your consent is saved. The organizer can share your address with Google Calendar for this invitation.',
    withdrawn: 'Your invitation consent was withdrawn.',
    locked: 'This invitation round has already started. Contact the organizer for changes.',
    duplicate: 'That address has already been shared for this meeting. Use your own address.',
    guestUnavailable: 'Use your own booked meeting link and a valid email address.',
    unavailable: 'The booked meeting is unavailable.',
    noConsent: 'No guests have shared an email for this invitation yet.',
    preview: 'Check the consenting recipients. Confirm to ask Google Calendar to notify only these addresses.',
    send: 'Send invitations',
    stale: 'The approval has changed or expired. Open a new preview.',
    calendar: 'Reconnect the original Google Calendar or check the booked event, then try again.',
    pending: 'Calendar has not verified the invitation yet. Check again to read its status.',
    verified: 'Google Calendar recorded these invitations',
  },
  ru: {
    saved: 'Согласие сохранено. Организатор может передать твой адрес в Google Calendar для этого приглашения.',
    withdrawn: 'Согласие на приглашение отозвано.',
    locked: 'Отправка приглашений уже началась. По изменениям обратись к организатору.',
    duplicate: 'Этот адрес уже указан для встречи. Введи свой адрес.',
    guestUnavailable: 'Используй свою ссылку на забронированную встречу и действующий email.',
    unavailable: 'Забронированная встреча недоступна.',
    noConsent: 'Пока никто из гостей не указал email для этого приглашения.',
    preview: 'Проверь список согласившихся. После подтверждения Google Calendar уведомит указанные адреса.',
    send: 'Отправить приглашения',
    stale: 'Подтверждение изменилось или истекло. Открой новый просмотр.',
    calendar: 'Переподключи исходный Google Calendar или проверь забронированную встречу и повтори запрос.',
    pending: 'Google Calendar ещё не подтвердил приглашения. Повтори команду, чтобы проверить статус.',
    verified: 'Google Calendar зарегистрировал приглашения',
  },
  kk: {
    saved: 'Келісім сақталды. Ұйымдастырушы осы шақыру үшін мекенжайыңды Google Calendar-ға бере алады.',
    withdrawn: 'Шақыруға берген келісімің қайтарылды.',
    locked: 'Шақыру жіберу басталып кетті. Өзгеріс керек болса, ұйымдастырушыға хабарлас.',
    duplicate: 'Бұл мекенжай осы кездесуге берілген. Өз мекенжайыңды енгіз.',
    guestUnavailable: 'Брондалған кездесуге арналған өз сілтемеңді және жарамды email қолдан.',
    unavailable: 'Брондалған кездесу қолжетімсіз.',
    noConsent: 'Бұл шақыру үшін қонақтар әзірше email жібермеді.',
    preview: 'Келісім берген алушыларды тексер. Растасаң, Google Calendar осы мекенжайларға шақыру жібереді.',
    send: 'Шақыру жіберу',
    stale: 'Растау өзгерді немесе мерзімі өтті. Алдын ала қарауды қайта аш.',
    calendar: 'Бастапқы Google Calendar-ды қайта қос немесе броньды тексеріп, қайта көр.',
    pending: 'Google Calendar шақыруларды әлі растаған жоқ. Күйін білу үшін пәрменді қайтала.',
    verified: 'Google Calendar шақыруларды тіркеді',
  },
};

class GroupInvitationChanged extends Error {}

async function trackAnswers(options: Options, identity: GroupMeetingIdentity, snapshot: GroupInvitationSnapshot): Promise<void> {
  const { proposal, attempt } = snapshot;
  const current = proposal.calendarChange?.current;
  const slot = current ? ('cancelled' in current ? undefined : current)
    : proposal.selectedSlot === undefined ? undefined : proposal.slots[proposal.selectedSlot];
  if (!options.rsvp || attempt?.stage !== 'verified' || !proposal.booking || !slot) return;
  // Best effort: a tracking failure must never turn a verified invitation into an error for the organizer.
  await options.rsvp.watch(identity, { kind: 'group', meetingId: proposal.id, eventId: proposal.booking.id,
    binding: proposal.calendarBinding, title: proposal.title, timezone: proposal.timezone, start: slot.start, end: slot.end,
    emails: attempt.recipients }).catch(() => undefined);
}

function parse(event: ChannelEvent) {
  if (event.provider !== 'telegram' || event.provenance !== 'direct' || event.chatId !== event.senderId
    || !/^[1-9]\d{0,19}$/u.test(event.senderId)) return null;
  if (event.input.kind === 'decision') {
    const approval = /^mgi:([^:]+):([1-9]\d{0,9})$/u.exec(event.input.data);
    return approval ? { kind: 'invite' as const, args: approval[1]!, approval: Number(approval[2]) } : null;
  }
  if (event.input.kind !== 'text') return null;
  const text = event.input.text.trim();
  const command = /^\/meet-group-(email|withdraw|invite)(?:@\w+)?(?=\s|$)/iu.exec(text);
  return command ? { kind: command[1]!.toLowerCase() as 'email' | 'withdraw' | 'invite', args: text.slice(command[0].length).trim() } : null;
}

function target(snapshot: GroupInvitationSnapshot, recipients: string[]): GoogleGroupMeetingInvitationTarget | null {
  const { proposal } = snapshot;
  const slot = proposal.selectedSlot === undefined ? undefined : proposal.slots[proposal.selectedSlot];
  return proposal.state === 'booked' && proposal.booking && slot ? {
    holdId: proposal.booking.id, holdOperationId: `meeting-group-hold:${proposal.id}`, title: proposal.title,
    ...slot, timeZone: proposal.timezone, emails: recipients,
  } : null;
}

function receipt(snapshot: GroupInvitationSnapshot, message: string, version?: number, buttonText?: string): AgentReply {
  const { proposal, attempt } = snapshot;
  const recipients = attempt?.recipients ?? snapshot.recipients;
  const current = proposal.calendarChange?.current;
  const date = current && !('cancelled' in current) ? current
    : proposal.selectedSlot === undefined ? undefined : proposal.slots[proposal.selectedSlot];
  const followUp = attempt?.stage === 'verified' ? [`${tap('meet_group_move', proposal.id)}`, `${tap('meet_group_cancel', proposal.id)}`] : [];
  return { text: [message, proposal.title, ...(date ? [formatSlot(date, proposal.timezone)] : []), ...recipients, ...followUp].join('\n'),
    ...(version !== undefined && buttonText ? { buttons: [{ text: buttonText, data: `mgi:${proposal.id}:${version}` }] } : {}) };
}

export async function groupMeetingInvitationCommand(event: ChannelEvent, options: Options): Promise<AgentReply | null> {
  const command = parse(event);
  if (!command) return null;
  const { store, checkLease, isActive } = options;
  const identity = { accountId: event.accountId, senderId: event.senderId };
  const language = await options.guestLanguage() ?? event.languageHint ?? 'en';
  const messages = copy[language];
  await checkLease();
  if (command.kind !== 'invite') {
    const [capability, address, extra] = command.args.split(/\s+/u);
    const parsed = email.safeParse(address);
    if (!capability || !token.test(capability) || extra !== undefined || (command.kind === 'withdraw' ? address !== undefined
      : !parsed.success || address?.toLowerCase() === 'name@example.com')) return { text: messages.guestUnavailable };
    const update = await store.setInvitationConsent(identity, capability, command.kind === 'withdraw' ? null : parsed.data!, event.receivedAt);
    return { text: update === 'saved' ? `${messages.saved}\n/meet_group_withdraw ${capability}`
      : update === 'unavailable' ? messages.guestUnavailable : messages[update] };
  }

  if (!await isActive()) return { text: agentMessages(language).inactive };
  if (!z.uuid().safeParse(command.args).success) return { text: messages.unavailable };
  const id = command.args;
  const status = (text: string) => ({ text: `${text}\n${tap('meet_group_invite', id)}` });
  const current = await store.readInvitation(identity, id);
  if (!current || current.proposal.state !== 'booked') return { text: messages.unavailable };
  const verifiedTime = current.proposal.calendarChange?.current;
  if (verifiedTime && 'cancelled' in verifiedTime) return { text: `${messages.unavailable}\n${tap('meet_group_change', id)}` };
  const { approval } = command;
  const attempt = current.attempt;
  if (approval !== undefined && approval !== attempt?.approvalVersion) return status(messages.stale);
  if (attempt?.stage === 'verified') {
    await trackAnswers(options, identity, current);
    return receipt(current, messages.verified);
  }
  const hold = target(current, attempt?.stage === 'dispatching' || approval !== undefined ? attempt?.recipients ?? [] : current.recipients);
  if (!hold || !hold.emails.length) return { text: messages.noConsent };
  const google = await options.google();
  const invitations = google?.groupMeetingInvitations;
  if (!invitations || google.binding !== current.proposal.calendarBinding) return status(messages.calendar);

  if (approval === undefined && attempt?.stage !== 'dispatching') {
    let etag: string;
    try { etag = await invitations.prepare(hold); }
    catch (error) { if (error instanceof GoogleApiError) return status(messages.calendar); throw error; }
    await checkLease();
    if (!await isActive()) return { text: agentMessages(language).inactive };
    const preview = await store.prepareInvitation(identity, id, current.proposal.version, etag);
    return preview?.attempt?.stage === 'preview' ? receipt(preview, messages.preview, preview.attempt.approvalVersion, messages.send)
      : status(messages.stale);
  }

  if (!attempt) return status(messages.stale);
  if (attempt.stage !== 'dispatching') {
    await checkLease();
    if (!await isActive()) return { text: agentMessages(language).inactive };
    const claimed = await store.claimInvitation(identity, id, attempt.approvalVersion, event.receivedAt);
    if (!claimed) return status(messages.stale);
    if (claimed.snapshot.attempt?.stage === 'verified') {
      await trackAnswers(options, identity, claimed.snapshot);
      return receipt(claimed.snapshot, messages.verified);
    }
    if (claimed.claimed) {
      const stillConsented = async () => {
        const stored = await store.readInvitation(identity, id);
        if (stored?.attempt?.id !== attempt.id || stored.attempt.stage !== 'dispatching') throw new GroupInvitationChanged();
      };
      const writable = await options.google(stillConsented);
      if (!writable?.groupMeetingInvitations || writable.binding !== google.binding) {
        await store.resetInvitation(identity, id, attempt.approvalVersion);
        return status(messages.calendar);
      }
      try { await writable.groupMeetingInvitations.dispatch(hold, attempt.etag, attempt.id); }
      catch (error) {
        if (error instanceof GroupInvitationChanged) return status(messages.stale);
        if (!(error instanceof GoogleApiError)) throw error;
        if ([400, 401, 403, 404, 410, 412, 422, 429].includes(error.status)) {
          await checkLease();
          await store.resetInvitation(identity, id, attempt.approvalVersion);
          return status(messages.calendar);
        }
      }
    }
  }

  let found = null;
  try { found = await invitations.verify(hold, attempt.etag, attempt.id); }
  catch (error) { if (!(error instanceof GoogleApiError)) throw error; }
  if (found?.id !== hold.holdId) return status(messages.pending);
  await checkLease();
  if (!await isActive()) return { text: agentMessages(language).inactive };
  const verified = await store.finishInvitation(identity, id, attempt.approvalVersion);
  if (verified) await trackAnswers(options, identity, verified);
  return verified ? receipt(verified, messages.verified) : status(messages.pending);
}
