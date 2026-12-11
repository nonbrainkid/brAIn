import { tap } from './commands.js';
import { z } from 'zod';
import type { AgentReply } from './agent.js';
import { agentMessages } from './agent-messages.js';
import type { ChannelEvent } from './channels.js';
import { GoogleApiError, type GoogleGroupInvitedMeetingTarget, type GoogleWorkspace } from './google-api.js';
import type { GroupInvitationSnapshot, GroupMeeting, GroupMeetingCalendarChange, GroupMeetingStore } from './group-meeting-store.js';
import { formatSlot, newMeetingSlot } from './meeting-coordination.js';
import type { BotLanguage } from './telegram-profiles.js';

type Options = {
  store: Pick<GroupMeetingStore, 'readInvitation' | 'prepareCalendarChange' | 'claimCalendarChange' | 'finishCalendarChange' | 'resetCalendarChange'>;
  google: (beforeWrite?: () => Promise<void>) => Promise<Pick<GoogleWorkspace, 'binding' | 'groupInvitedMeetingChanges'> | undefined>;
  checkLease: () => Promise<void>;
  isActive: () => Promise<boolean>;
  guestLanguage: () => Promise<BotLanguage | undefined>;
  now?: Date;
};

type Slot = { start: string; end: string };
type Request = { kind: 'move' | 'cancel' | 'change' | 'approve'; id: string; value?: string; version?: number };

const copy = {
  en: {
    usage: 'Use /meet_group_move ID YYYY-MM-DD HH:MM with a new local start, or /meet_group_cancel ID.',
    missing: 'This group meeting is unavailable.',
    inviteFirst: 'Calendar must verify the group invitations before changes here.',
    elapsed: 'Choose a valid future time before this meeting starts.',
    busy: 'The requested time is now busy in your Calendar. The meeting time has not changed.',
    stale: 'The meeting or approval has changed. Open a new preview.',
    calendar: 'Could not verify the original Calendar event. Check /google and try again.',
    pending: 'The group change is awaiting Calendar verification.',
    existing: 'Current verified time',
    before: 'Current time',
    after: 'Proposed time',
    previewMove: 'Check the new time before sending the update.',
    previewCancel: 'Check which meeting will be cancelled.',
    notify: 'Calendar will notify invited guests',
    move: 'Confirm move',
    cancel: 'Confirm cancellation',
    moved: 'Group meeting moved in Google Calendar',
    cancelled: 'Group meeting cancelled in Google Calendar',
  },
  ru: {
    usage: 'Укажи новое местное время через /meet_group_move ID ГГГГ-ММ-ДД ЧЧ:ММ или используй /meet_group_cancel ID.',
    missing: 'Эта групповая встреча недоступна.',
    inviteFirst: 'Сначала Google Calendar должен подтвердить групповые приглашения.',
    elapsed: 'Выбери точное новое время в будущем до начала встречи.',
    busy: 'Новое время уже занято в твоём календаре. Время встречи не изменилось.',
    stale: 'Встреча или подтверждение изменились. Открой новый просмотр.',
    calendar: 'Не удалось проверить исходное событие. Проверь подключение через /google и повтори запрос.',
    pending: 'Изменение встречи ещё проверяется в Google Calendar.',
    existing: 'Подтверждённое время',
    before: 'Текущее время',
    after: 'Предложенное время',
    previewMove: 'Проверь новое время перед отправкой обновления.',
    previewCancel: 'Проверь, какую встречу нужно отменить.',
    notify: 'Google Calendar уведомит приглашённых',
    move: 'Подтвердить перенос',
    cancel: 'Подтвердить отмену',
    moved: 'Групповая встреча перенесена в Google Calendar',
    cancelled: 'Групповая встреча отменена в Google Calendar',
  },
  kk: {
    usage: 'Жаңа жергілікті уақыт үшін /meet_group_move ID ЖЖЖЖ-АА-КК СС:ММ, ал тоқтату үшін /meet_group_cancel ID пәрменін қолдан.',
    missing: 'Бұл топтық кездесу қолжетімсіз.',
    inviteFirst: 'Алдымен Google Calendar топтық шақыруларды растауы керек.',
    elapsed: 'Кездесу басталмай тұрып болашақтағы нақты уақытты таңда.',
    busy: 'Жаңа уақытта күнтізбең бос емес. Кездесу уақыты өзгерген жоқ.',
    stale: 'Кездесу немесе растау өзгерді. Алдын ала қарауды қайта аш.',
    calendar: 'Бастапқы оқиғаны тексеру мүмкін болмады. /google арқылы байланысты тексеріп, қайтала.',
    pending: 'Google Calendar кездесу өзгерісін әлі тексеріп жатыр.',
    existing: 'Расталған уақыт',
    before: 'Ағымдағы уақыт',
    after: 'Ұсынылған уақыт',
    previewMove: 'Жаңартуды жібермей тұрып жаңа уақытты тексер.',
    previewCancel: 'Қай кездесу тоқтатылатынын тексер.',
    notify: 'Google Calendar шақырылған қонақтарға хабарлайды',
    move: 'Ауыстыруды растау',
    cancel: 'Тоқтатуды растау',
    moved: 'Топтық кездесу Google Calendar ішінде ауыстырылды',
    cancelled: 'Топтық кездесу Google Calendar ішінде тоқтатылды',
  },
};

type Copy = typeof copy[BotLanguage];
type Attempt = NonNullable<NonNullable<GroupMeeting['calendarChange']>['attempt']>;
class GroupCalendarApprovalChanged extends Error {}

function parse(event: ChannelEvent): Request | null {
  if (event.provider !== 'telegram' || event.provenance !== 'direct' || event.chatId !== event.senderId
    || !/^[1-9]\d{0,19}$/u.test(event.senderId)) return null;
  if (event.input.kind === 'decision') {
    const match = /^mgc:([^:]+):([1-9]\d{0,9})$/u.exec(event.input.data);
    return match ? { kind: 'approve', id: match[1]!, version: Number(match[2]) } : null;
  }
  if (event.input.kind !== 'text') return null;
  const match = /^\/meet-group-(move|cancel|change)(?:@\w+)?(?:\s+(\S+)(?:\s+([\s\S]+))?)?$/iu.exec(event.input.text.trim());
  return match ? { kind: match[1]!.toLowerCase() as 'move' | 'cancel' | 'change', id: match[2] ?? '', value: match[3] } : null;
}

function progress(id: string) { return `${tap('meet_group_change', id)}`; }

function lastSlot(proposal: GroupMeeting): Slot | undefined {
  const slot = proposal.calendarChange?.current;
  if (slot) return 'cancelled' in slot ? undefined : slot;
  return proposal.selectedSlot === undefined ? undefined : proposal.slots[proposal.selectedSlot];
}

function reply(snapshot: GroupInvitationSnapshot, messages: Copy): AgentReply {
  const { proposal } = snapshot;
  const current = proposal.calendarChange?.current;
  const slot = lastSlot(proposal);
  if (!slot) return { text: `${messages.cancelled} · ${proposal.title}` };
  return { text: [`${current ? messages.moved : messages.existing} · ${proposal.title}`, formatSlot(slot, proposal.timezone),
    `${tap('meet_group_move', proposal.id)}`, `${tap('meet_group_cancel', proposal.id)}`].join('\n') };
}

function preview(snapshot: GroupInvitationSnapshot, attempt: Attempt, messages: Copy): AgentReply {
  const { proposal } = snapshot;
  const change = attempt.change;
  const lines = [change.kind === 'move' ? messages.previewMove : messages.previewCancel, proposal.title,
    `${messages.before} · ${formatSlot(attempt.from, proposal.timezone)}`];
  if (change.kind === 'move') lines.push(`${messages.after} · ${formatSlot(change, proposal.timezone)}`);
  lines.push(`${messages.notify} · ${snapshot.attempt?.recipients.length ?? 0}`);
  return { text: lines.join('\n'), buttons: [{ text: messages[change.kind], data: `mgc:${proposal.id}:${attempt.approvalVersion}` }] };
}

function calendarFailure(error: GoogleApiError, messages: Copy): string {
  if (error.reason === 'busy') return messages.busy;
  if (error.status === 412) return messages.stale;
  return messages.calendar;
}

export async function groupMeetingChangeCommand(event: ChannelEvent, options: Options): Promise<AgentReply | null> {
  const request = parse(event);
  if (!request) return null;
  const { store, checkLease, isActive } = options;
  const language = await options.guestLanguage() ?? event.languageHint ?? 'en';
  const messages = copy[language];
  await checkLease();
  if (!await isActive()) return { text: agentMessages(language).inactive };
  if (!z.uuid().safeParse(request.id).success || (request.kind === 'move') !== (request.value !== undefined)) {
    return { text: messages.usage };
  }
  const id = request.id;
  const identity = { accountId: event.accountId, senderId: event.senderId };
  const status = (text: string) => ({ text: `${text}\n${progress(id)}` });
  const snapshot = await store.readInvitation(identity, id);
  if (!snapshot || snapshot.proposal.state !== 'booked') return { text: messages.missing };
  const { proposal, attempt: invitation } = snapshot;
  const original = proposal.selectedSlot === undefined ? undefined : proposal.slots[proposal.selectedSlot];
  if (!original || !proposal.booking || invitation?.stage !== 'verified') {
    return { text: `${messages.inviteFirst}\n${tap('meet_group_invite', id)}` };
  }

  const attempt = proposal.calendarChange?.attempt;
  if (request.version !== undefined && request.version !== attempt?.approvalVersion) return status(messages.stale);
  const reconciling = attempt?.stage === 'dispatching';
  const current = reconciling ? attempt.from : lastSlot(proposal);
  if (!current || (request.kind === 'approve' && attempt?.stage === 'verified')) return reply(snapshot, messages);
  if (request.kind === 'change' && !reconciling) {
    return attempt?.stage === 'preview' ? preview(snapshot, attempt, messages) : reply(snapshot, messages);
  }
  const now = options.now ?? new Date();
  let requested: GroupMeetingCalendarChange | undefined;
  if (request.kind === 'approve' || reconciling) requested = attempt?.change;
  else if (request.kind === 'cancel') requested = { kind: 'cancel' };
  else if (request.kind === 'move') {
    const to = newMeetingSlot(request.value!, proposal, current, now);
    if (to) requested = { kind: 'move', ...to };
  }
  if (!requested || (!reconciling && (Date.parse(current.start) <= now.getTime()
    || (requested.kind === 'move' && Date.parse(requested.start) <= now.getTime())))) return { text: messages.elapsed };

  const google = await options.google();
  const calendar = google?.groupInvitedMeetingChanges;
  if (!calendar || google.binding !== proposal.calendarBinding) return status(messages.calendar);
  const target: GoogleGroupInvitedMeetingTarget = { holdId: proposal.booking.id, holdOperationId: `meeting-group-hold:${id}`,
    title: proposal.title, ...current, timeZone: proposal.timezone, invitedStart: original.start, invitedEnd: original.end,
    emails: invitation.recipients, invitationId: invitation.id, invitationEtag: invitation.etag };

  if (!reconciling && request.kind !== 'approve') {
    let etag: string;
    try { etag = await calendar.prepare(target, requested); }
    catch (error) { if (error instanceof GoogleApiError) return status(calendarFailure(error, messages)); throw error; }
    await checkLease();
    if (!await isActive()) return { text: agentMessages(language).inactive };
    const prepared = await store.prepareCalendarChange(identity, id, proposal.version, etag, requested);
    const saved = prepared?.proposal.calendarChange?.attempt;
    return prepared && saved?.stage === 'preview' ? preview(prepared, saved, messages) : status(messages.stale);
  }

  if (!attempt) return status(messages.stale);
  if (!reconciling) {
    await checkLease();
    if (!await isActive()) return { text: agentMessages(language).inactive };
    const claim = await store.claimCalendarChange(identity, id, attempt.approvalVersion, event.receivedAt);
    if (!claim) return status(messages.stale);
    if (claim.snapshot.proposal.calendarChange?.attempt?.stage === 'verified') return reply(claim.snapshot, messages);
    if (claim.claimed) {
      const stillApproved = async () => {
        const latest = await store.readInvitation(identity, id);
        const active = latest?.proposal.calendarChange?.attempt;
        if (active?.id !== attempt.id || active.stage !== 'dispatching') throw new GroupCalendarApprovalChanged();
      };
      const writable = await options.google(stillApproved);
      if (!writable?.groupInvitedMeetingChanges || writable.binding !== google.binding) {
        await store.resetCalendarChange(identity, id, attempt.approvalVersion);
        return status(messages.calendar);
      }
      try { await writable.groupInvitedMeetingChanges.dispatch(target, requested, attempt.etag, attempt.id); }
      catch (error) {
        if (error instanceof GroupCalendarApprovalChanged) return status(messages.stale);
        if (!(error instanceof GoogleApiError)) throw error;
        if (error.reason === 'busy' || [400, 401, 403, 404, 410, 412, 422, 429].includes(error.status)) {
          await checkLease();
          await store.resetCalendarChange(identity, id, attempt.approvalVersion);
          return status(calendarFailure(error, messages));
        }
      }
    }
  }

  let verified = false;
  try { verified = await calendar.verify(target, requested, attempt.etag, attempt.id); }
  catch (error) { if (!(error instanceof GoogleApiError)) throw error; }
  if (!verified) return status(messages.pending);
  await checkLease();
  if (!await isActive()) return { text: agentMessages(language).inactive };
  const saved = await store.finishCalendarChange(identity, id, attempt.approvalVersion);
  return saved ? reply(saved, messages) : status(messages.pending);
}
