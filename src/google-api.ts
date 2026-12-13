import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { localClock, localMinute, unambiguousLocalMinute } from './reminders.js';
import { simpleSeriesRule, splitSeriesRule } from './google-series-rule.js';

const calendar = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';
const gmailSendUrl = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send';
const gmailThreadUrl = 'https://gmail.googleapis.com/gmail/v1/users/me/threads';
const userInfoUrl = 'https://openidconnect.googleapis.com/v1/userinfo';
const gmailSendScope = 'https://www.googleapis.com/auth/gmail.send';
const gmailEmailScope = 'https://www.googleapis.com/auth/userinfo.email';
const gmailReadScope = 'https://www.googleapis.com/auth/gmail.readonly';
const freeBusyUrl = 'https://www.googleapis.com/calendar/v3/freeBusy';
const freeBusyScope = 'https://www.googleapis.com/auth/calendar.freebusy';
const tasks = 'https://tasks.googleapis.com/tasks/v1';
const drive = 'https://www.googleapis.com/drive/v3/files';
const driveUpload = 'https://www.googleapis.com/upload/drive/v3/files';
const docs = 'https://docs.googleapis.com/v1/documents';
const googleDocMimeType = 'application/vnd.google-apps.document';
const noteFields = 'id,name,mimeType,trashed,appProperties';
const date = z.iso.date();
const timestamp = z.iso.datetime({ offset: true });
const recordId = z.string().regex(/^[A-Za-z0-9_.@=+~-]{1,1024}$/u).refine((id) => id !== '.' && id !== '..');
const timezone = z.string().min(1).max(100).refine((value) => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
});
const taskStatus = z.enum(['needsAction', 'completed']);
const taskTitle = z.string().trim().min(1).max(1024);
const noteTitle = z.string().trim().min(1).max(300);
const briefTitle = z.string().trim().min(1).max(1000);
const noteBody = z.string().max(60_000);
const eventLocation = z.string().trim().min(1).max(200);
const eventEndpoint = z.object({ date: date.optional(), dateTime: timestamp.optional(), timeZone: z.string().optional() });
const rawEvent = z.object({
  id: z.string(),
  summary: z.string().optional(),
  description: z.string().optional(),
  start: eventEndpoint.optional(),
  end: eventEndpoint.optional(),
  endTimeUnspecified: z.boolean().optional(),
  htmlLink: z.string().optional(),
  etag: z.string().optional(),
  organizer: z.object({ self: z.boolean().optional() }).optional(),
  attendees: z.array(z.object({ self: z.boolean().optional() })).optional(),
  attendeesOmitted: z.boolean().optional(),
  locked: z.boolean().optional(),
  status: z.string().optional(),
  recurrence: z.array(z.string()).optional(),
  recurringEventId: z.string().optional(),
  originalStartTime: eventEndpoint.optional(),
  eventType: z.string().optional(),
  location: z.string().optional(), colorId: z.string().optional(),
  visibility: z.string().optional(), transparency: z.string().optional(), reminders: z.unknown().optional(),
  attachments: z.array(z.unknown()).optional(), conferenceData: z.unknown().optional(), source: z.unknown().optional(),
  hangoutLink: z.string().optional(),
  extendedProperties: z.object({ private: z.record(z.string(), z.string()).optional(),
    shared: z.record(z.string(), z.string()).optional() }).optional(),
});
const invitationEmail = z.email().max(254);
const invitationEtag = z.string().max(1024).regex(/^"[\x21\x23-\x7e]+"$/u);
const groupInvitationEmails = z.array(invitationEmail).min(1).max(5)
  .refine((emails) => new Set(emails.map(calendarInviteAddressKey)).size === emails.length);
const bookingOperationId = z.templateLiteral(['event-booking:', z.uuid()]);
const calendarOperationRequestId = z.string().min(1).max(512);
const invitationAttendee = z.object({
  email: invitationEmail, self: z.boolean().optional(), organizer: z.boolean().optional(), resource: z.boolean().optional(),
  asyncOperation: z.boolean().optional(), additionalGuests: z.number().int().nonnegative().optional(),
});
const rawInvitationEvent = rawEvent.extend({
  organizer: z.object({ email: invitationEmail.optional(), self: z.boolean().optional() }).optional(),
  attendees: z.array(invitationAttendee).optional(),
  guestsCanInviteOthers: z.boolean().optional(), guestsCanModify: z.boolean().optional(),
  guestsCanSeeOtherGuests: z.boolean().optional(),
  anyoneCanAddSelf: z.boolean().optional(), privateCopy: z.boolean().optional(), gadget: z.unknown().optional(),
  eventLabelId: z.string().optional(), focusTimeProperties: z.unknown().optional(),
  outOfOfficeProperties: z.unknown().optional(), workingLocationProperties: z.unknown().optional(),
});
const rawGmailSent = z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u), threadId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u) });
const rawUserInfo = z.object({ email: z.email().max(254), email_verified: z.boolean().optional() });
type RawGmailPart = { mimeType?: string; body?: { data?: string }; parts?: RawGmailPart[]; headers?: Array<{ name: string; value: string }> };
const rawGmailPart: z.ZodType<RawGmailPart> = z.lazy(() => z.object({
  mimeType: z.string().optional(), body: z.object({ data: z.string().optional() }).optional(),
  parts: z.array(rawGmailPart).optional(), headers: z.array(z.object({ name: z.string(), value: z.string() })).optional(),
}));
const rawGmailThread = z.object({ messages: z.array(z.object({
  id: z.string(), labelIds: z.array(z.string()).optional(), internalDate: z.string().optional(), payload: rawGmailPart.optional(),
})).max(100).optional() });
const rawFreeBusy = z.object({
  calendars: z.record(z.string(), z.object({
    busy: z.array(z.object({ start: timestamp, end: timestamp })).max(500).optional(),
    errors: z.array(z.object({ domain: z.string().optional(), reason: z.string().max(100).optional() })).max(10).optional(),
  })),
});
const rawRsvpEvent = z.object({
  id: z.string(), status: z.string().optional(), start: eventEndpoint.optional(), end: eventEndpoint.optional(),
  attendees: z.array(z.object({
    email: invitationEmail, self: z.boolean().optional(), organizer: z.boolean().optional(), resource: z.boolean().optional(),
    displayName: z.string().max(100).optional(),
    responseStatus: z.enum(['needsAction', 'declined', 'tentative', 'accepted']).optional(),
  })).max(100).optional(),
});
const rawOccurrenceCancellationEvent = rawEvent.extend({
  attendees: z.array(invitationAttendee.pick({ self: true, resource: true, asyncOperation: true, additionalGuests: true })).optional(),
});
const fullOccurrenceEvent = z.custom<Record<string, unknown>>((value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value));
const rawSeriesListing = rawEvent.pick({ id: true, summary: true, status: true, recurrence: true, recurringEventId: true });
const busyEndpoint = eventEndpoint.pick({ date: true, dateTime: true });
const rawBusyEvent = z.object({
  id: z.string().min(1).max(1024), start: busyEndpoint.optional(), end: busyEndpoint.optional(),
  etag: z.string().optional(),
  status: z.enum(['confirmed', 'tentative', 'cancelled']).optional(),
  transparency: z.enum(['opaque', 'transparent']).optional(),
  attendees: z.array(z.object({
    self: z.boolean().optional(), responseStatus: z.enum(['needsAction', 'declined', 'tentative', 'accepted']).optional(),
  })).optional(),
  attendeesOmitted: z.boolean().optional(),
});
const busyPageSize = 100;
const rawBusyPage = z.object({
  accessRole: z.literal('owner'), timeZone: timezone, items: z.array(rawBusyEvent).max(busyPageSize),
  nextPageToken: z.string().min(1).max(4096).optional(), error: z.never().optional(),
});
const studyBusyPageSize = 250;
const rawStudyBusyEvent = rawBusyEvent.extend({
  summary: z.string().optional(),
  extendedProperties: z.object({ private: z.record(z.string(), z.string()).optional() }).optional(),
});
const rawStudyBusyPage = rawBusyPage.extend({ items: z.array(rawStudyBusyEvent).max(studyBusyPageSize) });
const rawActiveHoldPage = z.object({
  accessRole: z.literal('owner'), items: z.array(rawEvent.pick({ id: true })).max(2),
  nextPageToken: z.string().min(1).max(4096).optional(), error: z.never().optional(),
});
const rawTask = z.object({
  id: recordId,
  title: z.string().optional(),
  notes: z.string().optional(),
  due: timestamp.optional(),
  status: taskStatus,
  webViewLink: z.string().optional(),
  etag: z.string().optional(),
  deleted: z.boolean().optional(),
  assignmentInfo: z.object({}).optional(),
});
const rawFile = z.object({
  id: z.string(), name: z.string(), mimeType: z.string().optional(), trashed: z.boolean().optional(),
  appProperties: z.record(z.string(), z.string()).optional(),
});
const rawTaskList = z.object({ id: recordId, title: z.string() });
const docsElement = z.object({ endIndex: z.number().optional(), paragraph: z.object({
  elements: z.array(z.object({ textRun: z.object({ content: z.string() }).optional() })).optional(),
}).optional() });
const rawDocument = z.object({
  documentId: z.string(), revisionId: z.string().optional(),
  body: z.object({ content: z.array(docsElement) }),
});

type EventData = z.infer<typeof rawEvent>;
type InvitationEventData = z.infer<typeof rawInvitationEvent>;
type ShareableInvitationEvent = InvitationEventData & { etag: string; organizer: { email: string; self: true } };
type SeriesListing = z.infer<typeof rawSeriesListing>;
type TaskData = z.infer<typeof rawTask>;
type DocumentData = z.infer<typeof rawDocument>;

export interface GoogleEventOccurrence {
  seriesId: string;
  originalStart: string;
}

export interface GoogleOccurrenceCancellationTarget extends GoogleEventOccurrence {
  id: string;
  etag: string;
  start: string;
}

const occurrenceCancellationTarget = z.strictObject({
  id: recordId, seriesId: recordId, etag: invitationEtag, start: timestamp, originalStart: timestamp,
}).refine(({ id, seriesId }) => id !== seriesId);

export interface GoogleOccurrenceCancellations {
  inspect(target: GoogleOccurrenceCancellationTarget): Promise<'eligible' | 'cancelled' | 'unavailable'>;
  reviewVersion?(target: GoogleOccurrenceCancellationTarget, approvedFingerprint?: string): Promise<{ etag: string; fingerprint: string } | null>;
  cancel(target: GoogleOccurrenceCancellationTarget): Promise<void>;
}

export interface GoogleEvent {
  id: string;
  title: string;
  start: string;
  end: string;
  timeZone?: string;
  description?: string;
  url?: string;
  etag?: string;
  status?: 'confirmed' | 'cancelled' | 'tentative';
  visibility?: string;
  recurring?: GoogleEventOccurrence;
  recurrence?: string[];
  standaloneCancellationEligible?: boolean;
}

export interface GoogleMeetingInvitationTarget {
  holdId: string;
  holdOperationId: string;
  title: string;
  start: string;
  end: string;
  timeZone: string;
  email: string;
}

export interface GoogleMeetingInvitations {
  prepare(target: GoogleMeetingInvitationTarget): Promise<string>;
  dispatch(target: GoogleMeetingInvitationTarget, expectedEtag: string, operationId: string): Promise<void>;
  verify(target: GoogleMeetingInvitationTarget, expectedEtag: string, operationId: string): Promise<GoogleEvent | null>;
}

export interface GoogleGroupMeetingInvitationTarget extends Omit<GoogleMeetingInvitationTarget, 'email'> {
  emails: string[];
}

export interface GoogleGroupMeetingInvitations {
  prepare(target: GoogleGroupMeetingInvitationTarget): Promise<string>;
  dispatch(target: GoogleGroupMeetingInvitationTarget, expectedEtag: string, operationId: string): Promise<void>;
  verify(target: GoogleGroupMeetingInvitationTarget, expectedEtag: string, operationId: string): Promise<GoogleEvent | null>;
}

type MeetingInvitationVersion = {
  invitedStart: string;
  invitedEnd: string;
  invitationEtag: string;
  invitationId: string;
};

export type GoogleInvitedMeetingTarget = GoogleMeetingInvitationTarget & MeetingInvitationVersion;
export type GoogleGroupInvitedMeetingTarget = GoogleGroupMeetingInvitationTarget & MeetingInvitationVersion;

export type GoogleInvitedMeetingChange = { kind: 'move'; start: string; end: string } | { kind: 'cancel' };

export interface GoogleInvitedMeetingChanges {
  prepare(target: GoogleInvitedMeetingTarget, change: GoogleInvitedMeetingChange): Promise<string>;
  dispatch(target: GoogleInvitedMeetingTarget, change: GoogleInvitedMeetingChange, etag: string, operationId: string): Promise<void>;
  verify(target: GoogleInvitedMeetingTarget, change: GoogleInvitedMeetingChange, etag: string, operationId: string): Promise<boolean>;
}

export interface GoogleGroupInvitedMeetingChanges {
  prepare(target: GoogleGroupInvitedMeetingTarget, change: GoogleInvitedMeetingChange): Promise<string>;
  dispatch(target: GoogleGroupInvitedMeetingTarget, change: GoogleInvitedMeetingChange, etag: string, operationId: string): Promise<void>;
  verify(target: GoogleGroupInvitedMeetingTarget, change: GoogleInvitedMeetingChange, etag: string, operationId: string): Promise<boolean>;
}

export type GoogleBookingCancellationRead = { state: 'active'; event: GoogleEvent }
  | { state: 'cancelled' } | { state: 'unavailable' };

export interface GoogleBookingCancellations {
  read(operationId: string, id: string): Promise<GoogleBookingCancellationRead>;
  cancel(operationId: string, id: string, etag: string, beforeDelete?: () => Promise<boolean>): Promise<boolean>;
}

const bookingRescheduleTarget = z.strictObject({
  operationId: bookingOperationId, id: recordId, etag: invitationEtag, timeZone: timezone, title: briefTitle,
  fromStart: timestamp, fromEnd: timestamp, toStart: timestamp, toEnd: timestamp,
});
export type GoogleBookingRescheduleTarget = z.infer<typeof bookingRescheduleTarget>;

export interface GoogleBookingReschedules {
  available(target: GoogleBookingRescheduleTarget): Promise<boolean>;
  move(target: GoogleBookingRescheduleTarget, requestId: string, beforeWrite?: () => Promise<boolean>): Promise<boolean>;
  verify(target: GoogleBookingRescheduleTarget, requestId: string): Promise<boolean>;
}

const bookingWriteNotClaimed = Symbol('booking write not claimed');

export interface GoogleRecurringSeries extends GoogleEvent {
  timeZone: string;
  recurrence: string[];
}

export interface GoogleSeriesSplitPlan {
  binding: string;
  operationId: string;
  original: GoogleRecurringSeries;
  cutoff: string;
  trimmedRecurrence: string[];
  future: GoogleRecurringSeries;
  metadata: ReturnType<typeof splitMetadata>;
}

export interface GoogleSeriesSplitState {
  source: 'original' | 'trimmed' | 'restored';
  sourceEtag: string;
  future: GoogleRecurringSeries | null;
}

export interface GoogleSeriesSplits {
  prepare(title: string, day: string, time: string, operationId: string): Promise<GoogleSeriesSplitPlan | null>;
  inspect(plan: GoogleSeriesSplitPlan): Promise<GoogleSeriesSplitState>;
  trim(plan: GoogleSeriesSplitPlan): Promise<void>;
  create(plan: GoogleSeriesSplitPlan, trimmedEtag: string): Promise<void>;
  remove(plan: GoogleSeriesSplitPlan, trimmedEtag: string, futureEtag: string): Promise<void>;
  restore(plan: GoogleSeriesSplitPlan, trimmedEtag: string): Promise<void>;
}
export interface GoogleTask {
  id: string;
  listId: string;
  title: string;
  status: 'needsAction' | 'completed';
  due?: string;
  notes?: string;
  url?: string;
  etag?: string;
}
export interface GoogleTaskList { id: string; title: string }
export interface GoogleNote { id: string; title: string; body?: string; url: string; revision?: string }

export interface GoogleEventInput {
  title: string; start: string; end: string; timeZone?: string; description?: string;
  /** Where the event takes place, such as a room. */
  location?: string;
  visibility?: 'private'; disableReminders?: true;
}
export type GoogleEventPatch = Partial<Omit<GoogleEventInput, 'visibility' | 'disableReminders' | 'location'>> & { status?: 'confirmed' | 'cancelled' };
interface GoogleEventProofOptions { requirePrivateUninvited?: true; requireRemindersDisabled?: true }
export interface GoogleTaskInput { title: string; notes?: string | null; due?: string | null }
export interface GoogleNoteInput { title: string; body: string }
export interface GoogleBusyInterval { start: string; end: string }
/** One person's answer to FreeBusy. An error (notFound, no sharing, other domain) means "unknown", never "free". */
export type GoogleFreeBusyEntry = { kind: 'busy'; busy: GoogleBusyInterval[] } | { kind: 'unknown'; reason: string };
export type GoogleRsvpStatus = 'accepted' | 'declined' | 'tentative' | 'needsAction';
export type GoogleEventRsvp =
  | { state: 'gone' | 'cancelled' }
  | { state: 'active'; start: string; end: string; attendees: Array<{ email: string; status: GoogleRsvpStatus; name?: string }> };
export interface GmailSendReceipt { id: string; threadId: string }
export interface GmailThreadMessage { id: string; from: string; subject: string; messageId: string; text: string; receivedAt: string }
export interface GoogleBusyExclusion { id: string; etag: string }
type GoogleBusyExclusions = GoogleBusyExclusion | readonly GoogleBusyExclusion[];

export function googleAvailabilityFields(withVersion = false): string {
  return `nextPageToken,accessRole,timeZone,items(id${withVersion ? ',etag' : ''},start(date,dateTime),end(date,dateTime),status,transparency,attendees(self,responseStatus),attendeesOmitted)`;
}

/** One study block that brAIn wrote for a study plan (docs/SMART_PLANNER.md). */
export interface GoogleStudyBlock { id: string; planId: string; index: number; title: string; start: string; end: string }
export interface GoogleStudyBlockInput {
  planId: string; index: number; title: string; description?: string; start: string; end: string; timeZone: string;
}
/** A busy period of the primary calendar; `block` is set when the event is one of brAIn's own study blocks. */
export interface GoogleStudyBusy { start: string; end: string; block?: GoogleStudyBlock }
/**
 * The study planner's only calendar access. It creates events tagged `brAInPlan=<plan id>` and `brAInPlanBlock=<n>` with an
 * id derived from the plan and block, and it deletes only such events: an event without this plan's tag and derived id is
 * never changed, whatever a course text or a model says.
 */
export interface GoogleStudyBlocks {
  /** Busy periods over the window (at most 190 days), in the same way as the free-time check, with study blocks marked. */
  busy(timeMin: string, timeMax: string): Promise<GoogleStudyBusy[]>;
  /** Every live event of the plan in the window. */
  list(planId: string, timeMin: string, timeMax: string): Promise<GoogleStudyBlock[]>;
  /** Creates one block. Retry-safe: a block that already exists is returned instead of a duplicate. */
  create(input: GoogleStudyBlockInput): Promise<GoogleStudyBlock>;
  /**
   * Deletes one block of the plan. `kept` when the event is not this plan's own block, cannot be written, or (with
   * `expected`) no longer has the stored title and times because the owner edited it; `gone` when it was already deleted.
   */
  remove(block: Pick<GoogleStudyBlock, 'id' | 'planId' | 'index'>, expected?: Pick<GoogleStudyBlock, 'title' | 'start' | 'end'>):
    Promise<'deleted' | 'gone' | 'kept'>;
}

export interface EventListing {
  timeMin: string;
  timeMax: string;
  query?: string;
  limit?: number;
  requireComplete?: boolean;
  checkStandaloneCancellation?: boolean;
}
export interface TaskListing { limit?: number; showCompleted?: boolean; requireComplete?: boolean }
export interface NoteListing { query?: string; limit?: number }

const maxTaskListsPerRead = 32;
export const maxTasksPerListForLookup = 500;
const maxTasksPerPage = 100;
const taskListConcurrency = 4;
const seriesScanLimit = 5_000;
const seriesScanPageSize = 1_000;
const seriesMarkerKey = 'brAInSeriesMove';
const splitMarkerKey = 'brAInSeriesSplit';
const invitationMarkerKey = 'brAInInvite';
const groupInvitationMarkerKey = 'brAInGroupInvite';
const bookingMoveMarkerKey = 'brAInBookingMove';
const invitedMeetingMoveKey = 'brAInMeetingMove';
const groupInvitedMeetingMoveKey = 'brAInGroupMove';
const studyPlanKey = 'brAInPlan';
const studyBlockKey = 'brAInPlanBlock';
const studyPlanId = z.uuid().transform((value) => value.toLowerCase());
const studyBlockIndex = z.number().int().min(0).max(499);
const studyBusyFields = 'nextPageToken,accessRole,timeZone,items(id,summary,start(date,dateTime),end(date,dateTime),status,transparency,'
  + 'attendees(self,responseStatus),attendeesOmitted,extendedProperties(private))';
type StudyEventData = {
  id: string; status?: string; summary?: string; start?: { dateTime?: string }; end?: { dateTime?: string };
  extendedProperties?: { private?: Record<string, string> };
};

export interface GoogleWorkspace {
  readonly binding: string;
  listEvents(options: EventListing): Promise<GoogleEvent[]>;
  readPrimaryBusy?(timeMin: string, timeMax: string, excluded?: GoogleBusyExclusions): Promise<GoogleBusyInterval[]>;
  /** Whether this connection was granted the given optional scope (incremental authorization). */
  hasScope?(scope: string): Promise<boolean>;
  /** users.messages.send. Needs gmail.send; throws GoogleApiError(403, 'scope') without it. `raw` is the base64url message. */
  sendGmail?(raw: string, threadId?: string): Promise<GmailSendReceipt>;
  /** The person's own Google address (userinfo, scope userinfo.email) or null when that scope was not granted. */
  readAccountEmail?(): Promise<string | null>;
  /** Latest messages of one thread that the person did not send. Needs gmail.readonly (restricted). */
  readGmailThread?(threadId: string): Promise<GmailThreadMessage[]>;
  /** freebusy.query for up to five other people. Keys are the lower-cased requested addresses. */
  queryFreeBusy?(emails: readonly string[], timeMin: string, timeMax: string): Promise<Map<string, GoogleFreeBusyEntry>>;
  /** events.get reduced to what answer tracking needs: attendee response statuses and the event window. */
  readEventRsvp?(id: string): Promise<GoogleEventRsvp>;
  createEvent(input: GoogleEventInput, operationId?: string): Promise<GoogleEvent>;
  getEvent(id: string): Promise<GoogleEvent | null>;
  findEventByOperation(operationId: string, options?: GoogleEventProofOptions): Promise<GoogleEvent | null>;
  readonly meetingInvitations?: GoogleMeetingInvitations;
  readonly groupMeetingInvitations?: GoogleGroupMeetingInvitations;
  readonly invitedMeetingChanges?: GoogleInvitedMeetingChanges;
  readonly groupInvitedMeetingChanges?: GoogleGroupInvitedMeetingChanges;
  readonly bookingCancellations?: GoogleBookingCancellations;
  readonly studyBlocks?: GoogleStudyBlocks;
  readonly bookingReschedules?: GoogleBookingReschedules;
  readonly occurrenceCancellations?: GoogleOccurrenceCancellations;
  updateEvent(id: string, patch: GoogleEventPatch, expectedEtag?: string, occurrence?: GoogleEventOccurrence): Promise<GoogleEvent>;
  deleteEvent(id: string, expectedEtag?: string): Promise<void>;
  listRecurringSeries?(title: string): Promise<GoogleRecurringSeries[]>;
  getRecurringSeries?(id: string): Promise<GoogleRecurringSeries | null>;
  moveRecurringSeries?(id: string, start: string, expectedEtag: string, operationId: string): Promise<GoogleRecurringSeries>;
  findRecurringSeriesMove?(id: string, start: string, operationId: string): Promise<GoogleRecurringSeries | null>;
  readonly seriesSplits?: GoogleSeriesSplits;
  listTaskLists(limit?: number, requireComplete?: boolean): Promise<GoogleTaskList[]>;
  listTasks(listId?: string, options?: TaskListing): Promise<GoogleTask[]>;
  createTask(input: GoogleTaskInput, listId?: string, operationId?: string): Promise<GoogleTask>;
  getTask(id: string, listId?: string): Promise<GoogleTask | null>;
  findTaskByOperation(operationId: string, listId?: string): Promise<GoogleTask | null>;
  updateTask(id: string, patch: Partial<GoogleTaskInput> & { status?: GoogleTask['status'] }, listId?: string, expectedEtag?: string): Promise<GoogleTask>;
  deleteTask(id: string, listId?: string, expectedEtag?: string): Promise<void>;
  listNotes(options?: NoteListing): Promise<GoogleNote[]>;
  createNote(input: GoogleNoteInput, operationId?: string): Promise<GoogleNote>;
  getNote(id: string): Promise<GoogleNote | null>;
  findNoteByOperation(operationId: string): Promise<GoogleNote | null>;
  updateNote(id: string, patch: Partial<GoogleNoteInput>, expectedRevision?: string): Promise<GoogleNote>;
  deleteNote(id: string): Promise<void>;
}

export async function listGoogleTaskGroups(workspace: Pick<GoogleWorkspace, 'listTaskLists' | 'listTasks'>,
  options: TaskListing): Promise<Array<{ list: GoogleTaskList; tasks: GoogleTask[] }>> {
  const lists = await workspace.listTaskLists(maxTaskListsPerRead, true);
  if (lists.length > maxTaskListsPerRead || new Set(lists.map(({ id }) => id)).size !== lists.length) {
    throw new GoogleApiError(409, 'uncertain');
  }
  const groups: Array<{ list: GoogleTaskList; tasks: GoogleTask[] }> = [];
  for (let index = 0; index < lists.length; index += taskListConcurrency) {
    const batch = lists.slice(index, index + taskListConcurrency);
    groups.push(...await Promise.all(batch.map(async (list) => ({ list, tasks: await workspace.listTasks(list.id, options) }))));
  }
  return groups;
}

export class GoogleApiError extends Error {
  constructor(readonly status: number,
    readonly reason: 'provider' | 'invalid' | 'unlinked' | 'stale' | 'read-only' | 'uncertain' | 'busy' | 'scope' = 'provider') {
    super(`Google workspace ${reason}`);
    this.name = 'GoogleApiError';
  }
}

interface GoogleApiOptions {
  accessToken(rejectedToken?: string): Promise<string | null>;
  binding?: string;
  journal?: GoogleWriteJournal;
  request?: typeof fetch;
  beforeDispatch?(): Promise<void>;
  /** Scopes recorded for the connection; absent means the caller cannot tell and optional scopes count as missing. */
  scopes?(): Promise<readonly string[]>;
}

export interface GoogleWriteJournal {
  readResult(kind: 'task' | 'note', operationKey: string): Promise<string | null>;
  create<T extends { id: string }>(kind: 'task' | 'note', operationKey: string, write: () => Promise<T>,
    read: (id: string) => Promise<T | null>, recover?: () => Promise<T | null>): Promise<T>;
}

function invalid(): never { throw new GoogleApiError(400, 'invalid'); }
function validated<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) invalid();
  return result.data;
}
function limitFor(limit?: number): number {
  return limit === undefined ? 20 : validated(z.number().int().min(1).max(100), limit);
}
function encodedId(id: string): string { return encodeURIComponent(validated(recordId, id)); }
function withQuery(url: string, query: Record<string, string>): string { return `${url}?${new URLSearchParams(query)}`; }
function isMissing(error: unknown): boolean { return error instanceof GoogleApiError && [404, 410].includes(error.status); }

function safeGoogleLink(value: string | undefined, host: string): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === host && !url.username && !url.password && !url.port ? url.href : undefined;
  } catch {
    return undefined;
  }
}

export function googleTaskWebLink(value: string | undefined): string | undefined {
  if (!value || value.length > 2048) return undefined;
  const url = safeGoogleLink(value, 'tasks.google.com');
  return url && url.length <= 2048 ? url : undefined;
}

function eventEndpointWrite(value: string, timeZone?: string): object {
  if (date.safeParse(value).success) return { date: value };
  return { dateTime: validated(timestamp, value), ...(timeZone ? { timeZone: validated(timezone, timeZone) } : {}) };
}

function eventOccurrence(event: EventData): GoogleEventOccurrence | undefined {
  const originalStart = event.originalStartTime?.dateTime ?? event.originalStartTime?.date;
  return event.recurringEventId && originalStart ? { seriesId: event.recurringEventId, originalStart } : undefined;
}

function sameOccurrence(left: GoogleEventOccurrence | undefined, right: GoogleEventOccurrence): boolean {
  if (!left || left.seriesId !== right.seriesId) return false;
  if (left.originalStart === right.originalStart) return true;
  return timestamp.safeParse(left.originalStart).success && timestamp.safeParse(right.originalStart).success
    && Date.parse(left.originalStart) === Date.parse(right.originalStart);
}

function sortJsonKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJsonKeys);
  if (value === null || typeof value !== 'object') return value;
  const fields = value as Record<string, unknown>;
  return Object.fromEntries(Object.keys(fields).sort().map((key) => [key, sortJsonKeys(fields[key])]));
}

function occurrenceFingerprint(raw: Record<string, unknown>): string {
  // Retain every calendar field except the top-level version and modification time.
  const { etag: _etag, updated: _updated, ...stable } = raw;
  return createHash('sha256').update(JSON.stringify(sortJsonKeys(stable))).digest('hex');
}

function allowsCalendarEventWrite(event: EventData): boolean {
  return !event.locked && (!event.organizer || event.organizer.self === true) && !event.attendeesOmitted
    && !event.attendees?.some((person) => !person.self) && !event.recurrence?.length
    && (event.eventType === undefined || event.eventType === 'default');
}

function asEvent(event: EventData): GoogleEvent {
  const start = event.start?.dateTime ?? event.start?.date;
  const end = event.end?.dateTime ?? event.end?.date;
  if (!start || !end) throw new GoogleApiError(502);
  const recurring = eventOccurrence(event);
  return {
    id: event.id, title: event.summary ?? '', start, end, timeZone: event.start?.timeZone,
    status: z.enum(['confirmed', 'cancelled', 'tentative']).safeParse(event.status).data,
    ...(event.visibility ? { visibility: event.visibility } : {}),
    description: event.description, etag: event.etag, url: safeGoogleLink(event.htmlLink, 'calendar.google.com')
      ?? safeGoogleLink(event.htmlLink, 'www.google.com'),
    ...(recurring ? { recurring } : {}),
    ...(event.recurrence?.length ? { recurrence: event.recurrence } : {}),
  };
}

function busyInterval(event: z.infer<typeof rawBusyEvent>, clock: Intl.DateTimeFormat): [number, number] | null {
  if (event.status === 'cancelled' || event.transparency === 'transparent') return null;
  const self = event.attendees?.filter((attendee) => attendee.self) ?? [];
  if (!event.attendeesOmitted && self.length === 1 && self[0]?.responseStatus === 'declined') return null;
  const { start, end } = event;
  let from: number | null = null;
  let to: number | null = null;
  if (start?.dateTime && end?.dateTime && !start.date && !end.date) {
    from = Date.parse(start.dateTime);
    to = Date.parse(end.dateTime);
  } else if (start?.date && end?.date && !start.dateTime && !end.dateTime) {
    from = unambiguousLocalMinute(clock, `${start.date}T00:00`);
    to = unambiguousLocalMinute(clock, `${end.date}T00:00`);
  }
  if (from === null || to === null || !Number.isFinite(from) || !Number.isFinite(to) || from >= to) {
    throw new GoogleApiError(502, 'uncertain');
  }
  return [from, to];
}

function mergeBusyIntervals(intervals: [number, number][]): GoogleBusyInterval[] {
  const merged: [number, number][] = [];
  for (const interval of intervals.sort((a, b) => a[0] - b[0])) {
    const previous = merged.at(-1);
    if (previous && previous[1] >= interval[0]) previous[1] = Math.max(previous[1], interval[1]);
    else merged.push(interval);
  }
  return merged.map(([start, end]) => ({ start: new Date(start).toISOString(), end: new Date(end).toISOString() }));
}

function seriesTitleKey(title: string): string {
  return title.normalize('NFKC').trim().toLowerCase().replaceAll('ё', 'е').replace(/\s+/gu, ' ');
}

const weekDays = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

function asRecurringSeries(event: EventData): GoogleRecurringSeries {
  const timeZone = timezone.safeParse(event.start?.timeZone);
  if (!event.etag || !event.organizer?.self || event.attendeesOmitted || event.locked || event.attendees?.some((person) => !person.self)
    || (event.eventType !== undefined && event.eventType !== 'default') || event.endTimeUnspecified
    || (event.status !== undefined && event.status !== 'confirmed' && event.status !== 'tentative')
    || event.recurringEventId !== undefined || event.originalStartTime !== undefined
    || !event.recurrence || !timeZone.success || !event.start?.dateTime || !event.end?.dateTime
    || !(Date.parse(event.end.dateTime) > Date.parse(event.start.dateTime))
    || (event.end.timeZone !== undefined && event.end.timeZone !== timeZone.data)) {
    throw new GoogleApiError(403, 'read-only');
  }
  const clock = localClock(timeZone.data);
  const anchor = localMinute(clock, Date.parse(event.start.dateTime));
  const anchorDay = weekDays[new Date(`${anchor.slice(0, 10)}T00:00:00Z`).getUTCDay()];
  if (!anchorDay || !simpleSeriesRule(event.recurrence, anchorDay) || unambiguousLocalMinute(clock, anchor) === null) {
    throw new GoogleApiError(403, 'read-only');
  }
  return { ...asEvent(event), timeZone: timeZone.data, recurrence: event.recurrence };
}

const eventReminders = z.object({ useDefault: z.boolean(), overrides: z.array(z.object({
  method: z.enum(['email', 'popup']), minutes: z.number().int().min(0).max(40320),
})).max(5).optional() });

function sortedProperties(properties: Record<string, string> | undefined) {
  return Object.fromEntries(Object.entries(properties ?? {}).sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1));
}

function splitMetadata(event: EventData) {
  if (event.attachments?.length || event.conferenceData || event.hangoutLink || event.source) throw new GoogleApiError(403, 'read-only');
  const reminders = eventReminders.safeParse(event.reminders ?? { useDefault: true });
  if (!reminders.success) throw new GoogleApiError(403, 'read-only');
  const properties = sortedProperties(event.extendedProperties?.private);
  for (const key of ['brAInOperation', seriesMarkerKey, splitMarkerKey]) delete properties[key];
  return {
    ...(event.location ? { location: event.location } : {}), ...(event.colorId ? { colorId: event.colorId } : {}),
    visibility: event.visibility ?? 'default', transparency: event.transparency ?? 'opaque',
    reminders: reminders.data, extendedProperties: { private: properties, shared: sortedProperties(event.extendedProperties?.shared) },
  };
}

function sameSeriesShape(actual: GoogleRecurringSeries, expected: GoogleRecurringSeries): boolean {
  return actual.id === expected.id && actual.title === expected.title
    && (actual.description ?? '') === (expected.description ?? '') && (actual.status ?? 'confirmed') === (expected.status ?? 'confirmed')
    && Date.parse(actual.start) === Date.parse(expected.start) && Date.parse(actual.end) === Date.parse(expected.end)
    && actual.timeZone === expected.timeZone && JSON.stringify(actual.recurrence) === JSON.stringify(expected.recurrence);
}

function asTask(task: TaskData, listId: string): GoogleTask {
  return {
    id: task.id, listId, title: task.title ?? '', status: task.status, due: task.due?.slice(0, 10),
    notes: task.notes, etag: task.etag, url: googleTaskWebLink(task.webViewLink),
  };
}

function asNote(file: z.infer<typeof rawFile>, document?: DocumentData): GoogleNote {
  const body = document?.body.content.flatMap((el) => el.paragraph?.elements?.map((entry) => entry.textRun?.content ?? '') ?? [])
    .join('').replace(/\n$/u, '');
  return {
    id: file.id, title: file.name, url: `https://docs.google.com/document/d/${encodedId(file.id)}/edit`,
    ...(body !== undefined ? { body } : {}), ...(document?.revisionId ? { revision: document.revisionId } : {}),
  };
}

function driveQuote(value: string): string { return value.replaceAll('\\', '\\\\').replaceAll("'", "\\'"); }
function taskUrl(listId: string, id?: string): string {
  return `${tasks}/lists/${encodedId(listId)}/tasks${id === undefined ? '' : `/${encodedId(id)}`}`;
}

function taskBody(input: Partial<GoogleTaskInput> & { status?: GoogleTask['status'] }) {
  return {
    ...(input.title === undefined ? {} : { title: validated(taskTitle, input.title) }),
    ...(input.notes === undefined ? {} : { notes: input.notes === null ? '' : validated(z.string().max(8192), input.notes) }),
    ...(input.due === undefined ? {} : { due: input.due === null ? null : `${validated(date, input.due)}T00:00:00.000Z` }),
    ...(input.status === undefined ? {} : { status: validated(taskStatus, input.status) }),
  };
}

function checkVersion(expected: string | undefined, received: string | undefined): void {
  if (expected !== undefined && expected !== received) throw new GoogleApiError(412, 'stale');
}

function matchesInvitationHold(event: InvitationEventData, target: Omit<GoogleMeetingInvitationTarget, 'email'>): boolean {
  return event.id === target.holdId && event.extendedProperties?.private?.brAInOperation === target.holdId
    && event.summary === target.title && event.status === 'confirmed' && event.visibility === 'private'
    && event.start?.date === undefined && event.end?.date === undefined
    && Date.parse(event.start?.dateTime ?? '') === Date.parse(target.start)
    && Date.parse(event.end?.dateTime ?? '') === Date.parse(target.end)
    && event.start?.timeZone === target.timeZone
    && (event.end?.timeZone === undefined || event.end.timeZone === target.timeZone);
}

function isActivePrivateEvent(event: EventData): boolean {
  return event.status === 'confirmed' && event.extendedProperties?.private?.brAInOperation === event.id
    && event.organizer?.self === true && event.visibility === 'private' && !event.locked && !event.endTimeUnspecified
    && invitationEtag.safeParse(event.etag).success && event.start?.date === undefined && event.end?.date === undefined
    && Boolean(event.start?.dateTime && event.end?.dateTime && Date.parse(event.start.dateTime) < Date.parse(event.end.dateTime));
}

function matchesBookingSlot(event: EventData, start: string, end: string, timeZone: string): boolean {
  return Date.parse(event.start?.dateTime ?? '') === Date.parse(start) && Date.parse(event.end?.dateTime ?? '') === Date.parse(end)
    && (event.start?.timeZone === undefined || event.start.timeZone === timeZone)
    && (event.end?.timeZone === undefined || event.end.timeZone === timeZone);
}

function addressKey(email: string): string {
  const separator = email.lastIndexOf('@');
  return `${email.slice(0, separator)}@${email.slice(separator + 1).toLowerCase()}`;
}

export function calendarInviteAddressKey(email: string): string {
  const normalized = email.toLowerCase();
  const [local, domain] = normalized.split('@');
  return local && (domain === 'gmail.com' || domain === 'googlemail.com')
    ? `${local.split('+')[0]!.replaceAll('.', '')}@gmail.com` : normalized;
}

function canShareInvitationHold(event: InvitationEventData, emails: readonly string[]): event is ShareableInvitationEvent {
  const organizer = event.organizer;
  return organizer?.self === true && organizer.email !== undefined
    && !emails.map(calendarInviteAddressKey).includes(calendarInviteAddressKey(organizer.email))
    && invitationEtag.safeParse(event.etag).success && !event.endTimeUnspecified && !event.locked && !event.attendeesOmitted
    && !event.privateCopy && !event.anyoneCanAddSelf && event.guestsCanModify !== true
    && (event.eventType === undefined || event.eventType === 'default')
    && (event.transparency === undefined || event.transparency === 'opaque')
    && event.recurrence === undefined && event.recurringEventId === undefined && event.originalStartTime === undefined
    && !event.description && !event.location && !event.attachments?.length && !event.conferenceData && !event.hangoutLink
    && !event.source && !event.gadget && !event.eventLabelId && !event.workingLocationProperties && !event.focusTimeProperties
    && !event.outOfOfficeProperties && Object.keys(event.extendedProperties?.shared ?? {}).length === 0;
}

function hasInvitationRecipients(attendees: InvitationEventData['attendees'], owner: string, emails: readonly string[]): boolean {
  const guests = attendees?.filter((attendee) => !attendee.self && !attendee.organizer) ?? [];
  const organizerEntries = attendees?.filter((attendee) => attendee.self || attendee.organizer) ?? [];
  const expected = emails.map(addressKey).sort();
  const recorded = guests.map(({ email }) => addressKey(email)).sort();
  return recorded.length === expected.length && recorded.every((email, index) => email === expected[index])
    && guests.every((guest) => !guest.resource && !guest.asyncOperation && !guest.additionalGuests)
    && organizerEntries.length <= 1
    && organizerEntries.every((attendee) => addressKey(attendee.email) === addressKey(owner)
      && !attendee.resource && !attendee.asyncOperation && !attendee.additionalGuests);
}

function provesMeetingInvitation(event: InvitationEventData, target: GoogleMeetingInvitationTarget,
  previousEtag: string, marker: string): event is ShareableInvitationEvent {
  return matchesInvitationHold(event, target) && canShareInvitationHold(event, [target.email]) && event.etag !== previousEtag
    && event.extendedProperties?.private?.[invitationMarkerKey] === marker && event.guestsCanInviteOthers === false
    && hasInvitationRecipients(event.attendees, event.organizer.email, [target.email]);
}

function canShareGroupInvitationHold(event: InvitationEventData, emails: readonly string[], allowMove = false): event is ShareableInvitationEvent {
  const reminders = eventReminders.safeParse(event.reminders);
  const properties = event.extendedProperties?.private ?? {};
  return canShareInvitationHold(event, emails) && reminders.success && reminders.data.useDefault === false
    && !reminders.data.overrides?.length && Object.entries(properties).every(([key, value]) => key === 'brAInOperation'
      || key === groupInvitationMarkerKey || (allowMove && key === groupInvitedMeetingMoveKey && /^[0-9a-f]{64}$/u.test(value)));
}

function matchesInvitedGroupHold(event: InvitationEventData, target: GoogleGroupMeetingInvitationTarget,
  allowMove = false): event is ShareableInvitationEvent {
  return matchesInvitationHold(event, target) && canShareGroupInvitationHold(event, target.emails, allowMove)
    && event.guestsCanSeeOtherGuests === false && event.guestsCanInviteOthers === false && event.guestsCanModify === false
    && hasInvitationRecipients(event.attendees, event.organizer.email, target.emails);
}

function isCancelledInvitationHold(event: InvitationEventData, holdId: string, approvedEtag: string): boolean {
  const holdMarker = event.extendedProperties?.private?.brAInOperation;
  return event.id === holdId && event.status === 'cancelled' && event.etag !== approvedEtag
    && event.recurringEventId === undefined && event.originalStartTime === undefined && !event.recurrence?.length
    && (holdMarker === undefined || holdMarker === holdId);
}

export class GoogleApi implements GoogleWorkspace {
  readonly binding: string;
  readonly #fetch: typeof fetch;
  constructor(private readonly options: GoogleApiOptions) {
    this.binding = options.binding ?? randomBytes(16).toString('base64url');
    this.#fetch = options.request ?? fetch;
  }

  async listEvents(options: EventListing): Promise<GoogleEvent[]> {
    const { timeMin, timeMax } = options;
    validated(timestamp, timeMin);
    validated(timestamp, timeMax);
    if (Date.parse(timeMin) >= Date.parse(timeMax)) invalid();
    const records = await this.#list(calendar, 'items', rawEvent, limitFor(options.limit), 'maxResults', {
      timeMin, timeMax, orderBy: 'startTime', singleEvents: 'true', showDeleted: 'false',
      ...(options.query ? { q: validated(z.string().max(300), options.query) } : {}),
    }, options.requireComplete);
    return records.filter((event) => event.status !== 'cancelled').map((event) => {
      const entry = asEvent(event);
      if (!options.checkStandaloneCancellation) return entry;
      return { ...entry, standaloneCancellationEligible: Boolean(event.etag && event.organizer?.self
        && allowsCalendarEventWrite(event) && event.recurringEventId === undefined && event.originalStartTime === undefined) };
    });
  }

  async readPrimaryBusy(timeMin: string, timeMax: string, excluded?: GoogleBusyExclusions): Promise<GoogleBusyInterval[]> {
    return this.#readPrimaryBusy(timeMin, timeMax, excluded);
  }

  async #readPrimaryBusy(timeMin: string, timeMax: string, excluded?: GoogleBusyExclusions): Promise<GoogleBusyInterval[]> {
    const from = Date.parse(validated(timestamp, timeMin));
    const until = Date.parse(validated(timestamp, timeMax));
    if (!Number.isFinite(from) || !Number.isFinite(until) || from >= until || until - from > 8 * 86_400_000) invalid();
    const requireExclusions = excluded !== undefined && !('id' in excluded);
    const exclusions = excluded === undefined ? [] : 'id' in excluded ? [excluded] : excluded;
    const versions = new Map<string, string>();
    for (const { id, etag } of exclusions) {
      if (versions.has(id)) invalid();
      versions.set(validated(recordId, id), validated(z.string().min(1), etag));
    }
    const range = {
      timeMin: new Date(Math.floor(from / 1000) * 1000).toISOString(),
      timeMax: new Date(Math.ceil(until / 1000) * 1000).toISOString(),
      singleEvents: 'true', showDeleted: 'false', showHiddenInvitations: 'true', maxResults: String(busyPageSize),
      fields: googleAvailabilityFields(versions.size > 0),
    };
    const eventIds = new Set<string>();
    const pageTokens = new Set<string>();
    const intervals: [number, number][] = [];
    let pageToken: string | undefined;
    let calendarTimezone: string | undefined;
    for (let pageNumber = 0; pageNumber < 5; pageNumber += 1) {
      const page = await this.#json(withQuery(calendar, { ...range, ...(pageToken ? { pageToken } : {}) }), rawBusyPage);
      if (calendarTimezone !== undefined && calendarTimezone !== page.timeZone) throw new GoogleApiError(502, 'uncertain');
      calendarTimezone = page.timeZone;
      const clock = localClock(calendarTimezone);
      for (const event of page.items) {
        if (eventIds.has(event.id)) throw new GoogleApiError(502, 'uncertain');
        eventIds.add(event.id);
        const etag = versions.get(event.id);
        if (etag !== undefined) {
          checkVersion(etag, event.etag);
          continue;
        }
        const interval = busyInterval(event, clock);
        if (interval && interval[0] < until && interval[1] > from) {
          intervals.push([Math.max(from, interval[0]), Math.min(until, interval[1])]);
        }
      }
      pageToken = page.nextPageToken;
      if (!pageToken) {
        // An overlap in a batch requires proof of every already-created sibling.
        // A moved event can legitimately be outside the query for a single exclusion.
        if (requireExclusions && exclusions.some(({ id }) => !eventIds.has(id))) throw new GoogleApiError(412, 'stale');
        return mergeBusyIntervals(intervals);
      }
      if (pageTokens.has(pageToken)) break;
      pageTokens.add(pageToken);
    }
    throw new GoogleApiError(502, 'uncertain');
  }

  async hasScope(scope: string): Promise<boolean> {
    return (await this.options.scopes?.())?.includes(scope) ?? false;
  }

  async sendGmail(raw: string, threadId?: string): Promise<GmailSendReceipt> {
    validated(z.string().min(20).max(1_000_000).regex(/^[A-Za-z0-9_-]+$/u), raw);
    if (threadId !== undefined) validated(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u), threadId);
    if (!await this.hasScope(gmailSendScope)) throw new GoogleApiError(403, 'scope');
    return this.#json(gmailSendUrl, rawGmailSent, this.#write('POST', { raw, ...(threadId ? { threadId } : {}) }));
  }

  async readAccountEmail(): Promise<string | null> {
    if (!await this.hasScope(gmailEmailScope)) return null;
    try {
      return (await this.#json(userInfoUrl, rawUserInfo)).email.toLowerCase();
    } catch (error) {
      if (error instanceof GoogleApiError) return null;
      throw error;
    }
  }

  async readGmailThread(threadId: string): Promise<GmailThreadMessage[]> {
    validated(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u), threadId);
    if (!await this.hasScope(gmailReadScope)) throw new GoogleApiError(403, 'scope');
    const thread = await this.#json(withQuery(`${gmailThreadUrl}/${encodeURIComponent(threadId)}`, { format: 'full' }), rawGmailThread);
    const decode = (data: string) => Buffer.from(data, 'base64url').toString('utf8');
    const plain = (part: RawGmailPart | undefined): string => {
      if (!part) return '';
      if (part.mimeType === 'text/plain' && part.body?.data) return decode(part.body.data);
      for (const child of part.parts ?? []) {
        const found = plain(child);
        if (found) return found;
      }
      return '';
    };
    return (thread.messages ?? []).filter((message) => !message.labelIds?.includes('SENT')).slice(-5).map((message) => {
      const header = (name: string) => message.payload?.headers?.find((entry) => entry.name.toLowerCase() === name)?.value ?? '';
      const received = Number(message.internalDate);
      return { id: message.id, from: header('from').slice(0, 320), subject: header('subject').slice(0, 300),
        messageId: header('message-id').slice(0, 300), text: plain(message.payload).slice(0, 20_000),
        receivedAt: new Date(Number.isFinite(received) ? received : 0).toISOString() };
    });
  }

  async queryFreeBusy(emails: readonly string[], timeMin: string, timeMax: string): Promise<Map<string, GoogleFreeBusyEntry>> {
    const from = Date.parse(validated(timestamp, timeMin));
    const until = Date.parse(validated(timestamp, timeMax));
    if (!Number.isFinite(from) || !Number.isFinite(until) || from >= until || until - from > 14 * 86_400_000) invalid();
    const addresses = [...new Set(emails.map((email) => validated(invitationEmail, email).toLowerCase()))];
    if (!addresses.length || addresses.length > 5) invalid();
    if (!await this.hasScope(freeBusyScope)) throw new GoogleApiError(403, 'scope');
    const answer = await this.#json(freeBusyUrl, rawFreeBusy, this.#write('POST', {
      timeMin: new Date(from).toISOString(), timeMax: new Date(until).toISOString(), timeZone: 'UTC',
      items: addresses.map((id) => ({ id })), groupExpansionMax: 1, calendarExpansionMax: 5,
    }));
    const byAddress = new Map(Object.entries(answer.calendars).map(([id, value]) => [id.toLowerCase(), value]));
    return new Map(addresses.map((address): [string, GoogleFreeBusyEntry] => {
      const entry = byAddress.get(address);
      if (!entry) return [address, { kind: 'unknown', reason: 'missing' }];
      if (entry.errors?.length) return [address, { kind: 'unknown', reason: entry.errors[0]?.reason ?? 'error' }];
      const busy = (entry.busy ?? []).filter(({ start, end }) => Date.parse(start) < Date.parse(end))
        .map(({ start, end }) => ({ start: new Date(start).toISOString(), end: new Date(end).toISOString() }));
      return [address, { kind: 'busy', busy }];
    }));
  }

  async readEventRsvp(id: string): Promise<GoogleEventRsvp> {
    const event = await this.#readCalendarEvent(id, rawRsvpEvent);
    if (!event) return { state: 'gone' };
    if (event.status === 'cancelled') return { state: 'cancelled' };
    const start = event.start?.dateTime;
    const end = event.end?.dateTime;
    if (!start || !end) return { state: 'gone' };
    // Attendee data is Google's text about other people: keep only what a status line needs.
    const attendees = (event.attendees ?? []).filter((person) => !person.self && !person.organizer && !person.resource)
      .map((person) => ({ email: person.email.toLowerCase(), status: person.responseStatus ?? 'needsAction' as const,
        ...(person.displayName ? { name: person.displayName } : {}) }));
    return { state: 'active', start, end, attendees };
  }

  async createEvent(input: GoogleEventInput, operationId?: string): Promise<GoogleEvent> {
    const start = eventEndpointWrite(input.start, input.timeZone);
    const end = eventEndpointWrite(input.end, input.timeZone);
    this.#validateInterval(input.start, input.end);
    const id = operationId ? this.#operation('event', operationId) : undefined;
    const body = {
      summary: validated(briefTitle, input.title), start, end,
      ...(input.description === undefined ? {} : { description: validated(noteBody, input.description) }),
      ...(input.location === undefined ? {} : { location: validated(eventLocation, input.location) }),
      ...(input.visibility === undefined ? {} : { visibility: validated(z.literal('private'), input.visibility) }),
      ...(input.disableReminders ? { reminders: { useDefault: false } } : {}),
      ...(id ? { id, extendedProperties: { private: { brAInOperation: id } } } : {}),
    };
    try {
      return asEvent(await this.#json(withQuery(calendar, { sendUpdates: 'none' }), rawEvent, this.#write('POST', body)));
    } catch (error) {
      if (!id || !(error instanceof GoogleApiError) || !([0, 409].includes(error.status) || error.status >= 500)) throw error;
      const existing = await this.#readEvent(id).catch((readError: unknown) => {
        if (readError instanceof GoogleApiError) return null;
        throw readError;
      });
      if (existing?.status !== 'cancelled' && existing?.extendedProperties?.private?.brAInOperation === id) return asEvent(existing);
      throw error;
    }
  }

  async getEvent(id: string): Promise<GoogleEvent | null> {
    const event = await this.#readEvent(id);
    return event && (event.status !== 'cancelled' || (event.start && event.end)) ? asEvent(event) : null;
  }

  async findEventByOperation(operationId: string, options?: GoogleEventProofOptions): Promise<GoogleEvent | null> {
    const id = this.#operation('event', operationId);
    const event = await this.#readEvent(id);
    if (!event || event.id !== id || event.status === 'cancelled' || event.extendedProperties?.private?.brAInOperation !== id) return null;
    if (options?.requirePrivateUninvited && (!isActivePrivateEvent(event) || !allowsCalendarEventWrite(event)
      || event.attendees?.length || event.recurringEventId || event.originalStartTime || event.location
      || event.attachments?.length || event.conferenceData || event.hangoutLink || event.source)) return null;
    if (options?.requireRemindersDisabled) {
      const reminders = eventReminders.safeParse(event.reminders);
      if (!reminders.success || reminders.data.useDefault || reminders.data.overrides?.length) return null;
    }
    return asEvent(event);
  }

  readonly studyBlocks: GoogleStudyBlocks = {
    busy: (timeMin, timeMax) => this.#studyBusy(timeMin, timeMax),
    list: async (planId, timeMin, timeMax) => {
      const plan = validated(studyPlanId, planId);
      validated(timestamp, timeMin);
      validated(timestamp, timeMax);
      if (Date.parse(timeMin) >= Date.parse(timeMax)) invalid();
      const records = await this.#list(calendar, 'items', rawEvent, 500, 'maxResults', {
        timeMin, timeMax, singleEvents: 'true', showDeleted: 'false', privateExtendedProperty: `${studyPlanKey}=${plan}`,
      }, true, 250);
      return records.map((event) => this.#studyBlock(event, plan)).filter((block): block is GoogleStudyBlock => block !== null);
    },
    create: async (input) => {
      const plan = validated(studyPlanId, input.planId);
      const index = validated(studyBlockIndex, input.index);
      this.#validateInterval(validated(timestamp, input.start), validated(timestamp, input.end));
      const id = this.#studyBlockId(plan, index);
      const body = {
        id, summary: validated(briefTitle, input.title),
        start: eventEndpointWrite(input.start, input.timeZone), end: eventEndpointWrite(input.end, input.timeZone),
        ...(input.description === undefined ? {} : { description: validated(noteBody, input.description) }),
        extendedProperties: { private: { brAInOperation: id, [studyPlanKey]: plan, [studyBlockKey]: String(index) } },
      };
      try {
        const created = this.#studyBlock(await this.#json(withQuery(calendar, { sendUpdates: 'none' }), rawEvent, this.#write('POST', body)), plan);
        if (!created || created.index !== index) throw new GoogleApiError(502, 'uncertain');
        return created;
      } catch (error) {
        // A retried write finds the block it already created under the same derived id.
        if (!(error instanceof GoogleApiError) || !([0, 409].includes(error.status) || error.status >= 500)) throw error;
        const existing = await this.#readEvent(id).catch((readError: unknown) => {
          if (readError instanceof GoogleApiError) return null;
          throw readError;
        });
        const block = existing ? this.#studyBlock(existing, plan) : null;
        if (block?.index === index) return block;
        throw error;
      }
    },
    remove: async (target, expected) => {
      const plan = validated(studyPlanId, target.planId);
      const index = validated(studyBlockIndex, target.index);
      const id = this.#studyBlockId(plan, index);
      // Only the block's own derived id is ever read or deleted.
      if (target.id !== id) return 'kept';
      const event = await this.#readEvent(id);
      if (!event || event.status === 'cancelled') return 'gone';
      const block = this.#studyBlock(event, plan);
      if (!block || block.index !== index || !allowsCalendarEventWrite(event) || event.recurringEventId !== undefined) return 'kept';
      if (expected && (block.title !== expected.title || Date.parse(block.start) !== Date.parse(expected.start)
        || Date.parse(block.end) !== Date.parse(expected.end))) return 'kept';
      try {
        // The version read above: an edit made in between makes Google refuse the delete (412) instead of losing it.
        const response = await this.#send(withQuery(`${calendar}/${encodedId(id)}`, { sendUpdates: 'none' }),
          this.#write('DELETE', undefined, event.etag));
        await response.body?.cancel().catch(() => undefined);
        return 'deleted';
      } catch (error) {
        if (isMissing(error)) return 'gone';
        if (error instanceof GoogleApiError && error.status === 412) return 'kept';
        throw error;
      }
    },
  };

  #studyBlockId(planId: string, index: number): string {
    return this.#operation('event', `study-plan:${planId}:${index}`);
  }

  /** The event as one of this plan's blocks, or null when its tag, block number or derived id does not match. */
  #studyBlock(event: StudyEventData, planId?: string): GoogleStudyBlock | null {
    const properties = event.extendedProperties?.private;
    const plan = studyPlanId.safeParse(properties?.[studyPlanKey]);
    const marker = properties?.[studyBlockKey];
    if (!plan.success || (planId !== undefined && plan.data !== planId) || !marker || !/^(?:0|[1-9][0-9]{0,2})$/u.test(marker)) return null;
    const index = Number(marker);
    const start = event.start?.dateTime;
    const end = event.end?.dateTime;
    if (index > 499 || event.status === 'cancelled' || !start || !end || event.id !== this.#studyBlockId(plan.data, index)) return null;
    return { id: event.id, planId: plan.data, index, title: event.summary ?? '', start, end };
  }

  async #studyBusy(timeMin: string, timeMax: string): Promise<GoogleStudyBusy[]> {
    const from = Date.parse(validated(timestamp, timeMin));
    const until = Date.parse(validated(timestamp, timeMax));
    if (!Number.isFinite(from) || !Number.isFinite(until) || from >= until || until - from > 190 * 86_400_000) invalid();
    const range = {
      timeMin: new Date(Math.floor(from / 1000) * 1000).toISOString(),
      timeMax: new Date(Math.ceil(until / 1000) * 1000).toISOString(),
      singleEvents: 'true', showDeleted: 'false', showHiddenInvitations: 'true', maxResults: String(studyBusyPageSize), fields: studyBusyFields,
    };
    const eventIds = new Set<string>();
    const pageTokens = new Set<string>();
    const busy: GoogleStudyBusy[] = [];
    let pageToken: string | undefined;
    let calendarTimezone: string | undefined;
    for (let pageNumber = 0; pageNumber < 20; pageNumber += 1) {
      const page = await this.#json(withQuery(calendar, { ...range, ...(pageToken ? { pageToken } : {}) }), rawStudyBusyPage);
      if (calendarTimezone !== undefined && calendarTimezone !== page.timeZone) throw new GoogleApiError(502, 'uncertain');
      calendarTimezone = page.timeZone;
      const clock = localClock(calendarTimezone);
      for (const event of page.items) {
        if (eventIds.has(event.id)) throw new GoogleApiError(502, 'uncertain');
        eventIds.add(event.id);
        const interval = busyInterval(event, clock);
        if (!interval || interval[0] >= until || interval[1] <= from) continue;
        const block = this.#studyBlock(event);
        busy.push({ start: new Date(interval[0]).toISOString(), end: new Date(interval[1]).toISOString(), ...(block ? { block } : {}) });
      }
      pageToken = page.nextPageToken;
      if (!pageToken) return busy.sort((left, right) => Date.parse(left.start) - Date.parse(right.start));
      if (pageTokens.has(pageToken)) break;
      pageTokens.add(pageToken);
    }
    throw new GoogleApiError(502, 'uncertain');
  }

  readonly bookingCancellations: GoogleBookingCancellations = {
    read: (operationId, id) => this.#readBookingCancellation(operationId, id),
    cancel: async (operationId, id, expectedEtag, beforeDelete) => {
      const etag = validated(invitationEtag, expectedEtag);
      const target = await this.#readBookingCancellation(operationId, id);
      if (target.state !== 'active' || Date.parse(target.event.start) <= Date.now()) throw new GoogleApiError(412, 'stale');
      checkVersion(etag, target.event.etag);
      try {
        const result = await this.#send(withQuery(`${calendar}/${encodedId(id)}`, { sendUpdates: 'none' }),
          this.#write('DELETE', undefined, etag), {
            retryUnauthorized: false,
            beforeFirstRequest: async () => {
              if (beforeDelete && !await beforeDelete()) throw bookingWriteNotClaimed;
            },
          });
        await result.body?.cancel().catch(() => undefined);
        return true;
      } catch (error) {
        if (error === bookingWriteNotClaimed) return false;
        throw error;
      }
    },
  };

  readonly bookingReschedules: GoogleBookingReschedules = {
    available: async (input) => {
      const target = this.#validateBookingReschedule(input);
      return (await this.#preflightBookingReschedule(target)).free;
    },
    move: async (input, requestId, beforeWrite) => {
      const target = this.#validateBookingReschedule(input);
      const marker = this.#bookingMoveMarker(target, requestId);
      const { event, free } = await this.#preflightBookingReschedule(target);
      if (!free) throw new GoogleApiError(409, 'busy');
      try {
        const result = await this.#send(withQuery(`${calendar}/${encodedId(target.id)}`, { sendUpdates: 'none' }), this.#write('PATCH', {
          start: eventEndpointWrite(target.toStart, target.timeZone), end: eventEndpointWrite(target.toEnd, target.timeZone),
          extendedProperties: { private: { ...event.extendedProperties?.private, [bookingMoveMarkerKey]: marker } },
        }, target.etag), {
          retryUnauthorized: false,
          beforeFirstRequest: async () => {
            this.#assertFutureBookingReschedule(target);
            if (beforeWrite && !await beforeWrite()) throw bookingWriteNotClaimed;
          },
        });
        await result.body?.cancel().catch(() => undefined);
        return true;
      } catch (error) {
        if (error === bookingWriteNotClaimed) return false;
        throw error;
      }
    },
    verify: async (input, requestId) => {
      const target = this.#validateBookingReschedule(input);
      const marker = this.#bookingMoveMarker(target, requestId);
      const event = await this.#readBookingEvent(target.operationId, target.id);
      return Boolean(event && isActivePrivateEvent(event) && event.summary === target.title && event.etag !== target.etag
        && matchesBookingSlot(event, target.toStart, target.toEnd, target.timeZone)
        && event.extendedProperties?.private?.[bookingMoveMarkerKey] === marker);
    },
  };

  readonly meetingInvitations: GoogleMeetingInvitations = {
    prepare: async (target) => (await this.#requireUninvitedHold({ ...target })).etag,
    dispatch: async (input, expectedEtag, operationId) => {
      const target = { ...input };
      const etag = validated(invitationEtag, expectedEtag);
      const event = await this.#requireUninvitedHold(target);
      checkVersion(etag, event.etag);
      const marker = this.#meetingInviteMarker(target, etag, operationId);
      const result = await this.#send(withQuery(`${calendar}/${encodedId(target.holdId)}`, { sendUpdates: 'all' }), this.#write('PATCH', {
        attendees: [{ email: target.email }], guestsCanInviteOthers: false, guestsCanModify: false,
        extendedProperties: { private: { [invitationMarkerKey]: marker } },
      }, etag));
      // Verification uses a separate GET, even when the PATCH returns a representation.
      await result.body?.cancel().catch(() => undefined);
    },
    verify: async (input, expectedEtag, operationId) => {
      const target = { ...input };
      const etag = validated(invitationEtag, expectedEtag);
      const event = await this.#readInvitationHold(target);
      const marker = this.#meetingInviteMarker(target, etag, operationId);
      return event && provesMeetingInvitation(event, target, etag, marker) ? asEvent(event) : null;
    },
  };

  readonly groupMeetingInvitations: GoogleGroupMeetingInvitations = {
    prepare: async (input) => {
      const target = { ...input, emails: validated(groupInvitationEmails, input.emails) };
      return (await this.#requireUninvitedGroupHold(target)).etag;
    },
    dispatch: async (input, expectedEtag, operationId) => {
      const target = { ...input, emails: validated(groupInvitationEmails, input.emails) };
      const etag = validated(invitationEtag, expectedEtag);
      const event = await this.#requireUninvitedGroupHold(target);
      checkVersion(etag, event.etag);
      const marker = this.#groupInvitationMarker(target, event.organizer.email, etag, operationId);
      const update = this.#write('PATCH', {
        attendees: target.emails.map((email) => ({ email })),
        guestsCanSeeOtherGuests: false, guestsCanInviteOthers: false, guestsCanModify: false,
        extendedProperties: { private: { [groupInvitationMarkerKey]: marker } },
      }, etag);
      const result = await this.#send(withQuery(`${calendar}/${encodedId(target.holdId)}`, { sendUpdates: 'all' }), update,
        { retryUnauthorized: false });
      await result.body?.cancel().catch(() => undefined);
    },
    verify: async (input, expectedEtag, operationId) => {
      const target = { ...input, emails: validated(groupInvitationEmails, input.emails) };
      const etag = validated(invitationEtag, expectedEtag);
      const event = await this.#readInvitationHold(target, 'group');
      if (!event || !matchesInvitedGroupHold(event, target) || event.etag === etag) return null;
      const marker = this.#groupInvitationMarker(target, event.organizer.email, etag, operationId);
      return event.extendedProperties?.private?.[groupInvitationMarkerKey] === marker ? asEvent(event) : null;
    },
  };

  readonly invitedMeetingChanges: GoogleInvitedMeetingChanges = {
    prepare: (target, change) => this.#preflightInvitedMeetingChange({ ...target }, { ...change }),
    dispatch: async (input, requested, approvedEtag, operationId) => {
      const target = { ...input };
      const change = { ...requested };
      const etag = validated(invitationEtag, approvedEtag);
      const operation = this.#operation('invited-meeting-change', operationId);
      await this.#preflightInvitedMeetingChange(target, change, etag);
      const update = change.kind === 'move' ? this.#write('PATCH', {
        start: eventEndpointWrite(change.start, target.timeZone), end: eventEndpointWrite(change.end, target.timeZone),
        extendedProperties: { private: { [invitedMeetingMoveKey]: this.#invitedMeetingMoveMarker(target, change, etag, operation) } },
      }, etag) : this.#write('DELETE', undefined, etag);
      const result = await this.#send(withQuery(`${calendar}/${encodedId(target.holdId)}`, { sendUpdates: 'all' }), update);
      await result.body?.cancel().catch(() => undefined);
    },
    verify: async (input, requested, approvedEtag, operationId) => {
      const target = { ...input };
      const change = { ...requested };
      const etag = validated(invitationEtag, approvedEtag);
      const operation = this.#operation('invited-meeting-change', operationId);
      const invitationMarker = this.#invitedMeetingChangeInvitation(target, change);
      const event = await this.#readInvitationHold(target);
      if (change.kind === 'cancel') {
        if (!event) return this.#hasNoActiveHold(target.holdId);
        const inviteMarker = event.extendedProperties?.private?.[invitationMarkerKey];
        return isCancelledInvitationHold(event, target.holdId, etag)
          && (inviteMarker === undefined || inviteMarker === invitationMarker);
      }
      return event !== null && event.etag !== etag
        && provesMeetingInvitation(event, { ...target, start: change.start, end: change.end }, target.invitationEtag, invitationMarker)
        && event.extendedProperties?.private?.[invitedMeetingMoveKey] === this.#invitedMeetingMoveMarker(target, change, etag, operation);
    },
  };

  readonly groupInvitedMeetingChanges: GoogleGroupInvitedMeetingChanges = {
    prepare: async (input, change) => this.#preflightGroupInvitedMeetingChange({
      ...input, emails: validated(groupInvitationEmails, input.emails),
    }, { ...change }),
    dispatch: async (input, requested, approvedEtag, operationId) => {
      const target = { ...input, emails: validated(groupInvitationEmails, input.emails) };
      const change = { ...requested };
      const etag = validated(invitationEtag, approvedEtag);
      const operation = this.#operation('group-invited-meeting-change', operationId);
      await this.#preflightGroupInvitedMeetingChange(target, change, etag);
      const update = change.kind === 'move' ? this.#write('PATCH', {
        start: eventEndpointWrite(change.start, target.timeZone), end: eventEndpointWrite(change.end, target.timeZone),
        extendedProperties: { private: { [groupInvitedMeetingMoveKey]: this.#invitedMeetingMoveMarker(target, change, etag, operation) } },
      }, etag) : this.#write('DELETE', undefined, etag);
      const result = await this.#send(withQuery(`${calendar}/${encodedId(target.holdId)}`, { sendUpdates: 'all' }), update,
        { retryUnauthorized: false });
      await result.body?.cancel().catch(() => undefined);
    },
    verify: async (input, requested, approvedEtag, operationId) => {
      const target = { ...input, emails: validated(groupInvitationEmails, input.emails) };
      const change = { ...requested };
      const etag = validated(invitationEtag, approvedEtag);
      const operation = this.#operation('group-invited-meeting-change', operationId);
      this.#validateInvitedMeetingChange(target, change);
      const event = await this.#readInvitationHold(target, 'group');
      if (change.kind === 'cancel') {
        if (!event) return this.#hasNoActiveHold(target.holdId);
        const inviteMarker = event.extendedProperties?.private?.[groupInvitationMarkerKey];
        return isCancelledInvitationHold(event, target.holdId, etag) && event.organizer?.self !== false
          && (inviteMarker === undefined || (event.organizer?.email !== undefined && event.organizer.self === true
            && inviteMarker === this.#originalGroupInvitationMarker(target, event.organizer.email)));
      }
      return event !== null && event.etag !== etag && event.etag !== target.invitationEtag
        && matchesInvitedGroupHold(event, { ...target, start: change.start, end: change.end }, true)
        && event.extendedProperties?.private?.[groupInvitationMarkerKey] === this.#originalGroupInvitationMarker(target, event.organizer.email)
        && event.extendedProperties?.private?.[groupInvitedMeetingMoveKey] === this.#invitedMeetingMoveMarker(target, change, etag, operation);
    },
  };

  readonly occurrenceCancellations: GoogleOccurrenceCancellations = {
    inspect: async (input) => {
      const target = validated(occurrenceCancellationTarget, input);
      const event = await this.#readCalendarEvent(target.id, rawOccurrenceCancellationEvent);
      if (event?.status === 'cancelled') {
        return event.id === target.id && !event.recurrence?.length && sameOccurrence(eventOccurrence(event), target)
          && event.etag !== target.etag ? 'cancelled' : 'unavailable';
      }
      try {
        this.#requireOccurrenceCancellation(event, target);
        return 'eligible';
      } catch (error) {
        if (error instanceof GoogleApiError && (error.reason === 'read-only' || error.reason === 'stale')) return 'unavailable';
        throw error;
      }
    },
    reviewVersion: async (input, approvedFingerprint) => {
      const target = validated(occurrenceCancellationTarget, input);
      const raw = await this.#readCalendarEvent(target.id, fullOccurrenceEvent);
      if (!raw) return null;
      const event = rawOccurrenceCancellationEvent.safeParse(raw);
      if (!event.success) throw new GoogleApiError(502);
      const currentEtag = invitationEtag.safeParse(event.data.etag);
      if (!currentEtag.success) return null;
      const etag = currentEtag.data;
      try {
        this.#requireOccurrenceCancellation(event.data, approvedFingerprint === undefined ? target : { ...target, etag });
      } catch (error) {
        if (error instanceof GoogleApiError && (error.reason === 'read-only' || error.reason === 'stale')) return null;
        throw error;
      }
      const fingerprint = occurrenceFingerprint(raw);
      if (approvedFingerprint !== undefined && fingerprint !== approvedFingerprint) return null;
      return { etag, fingerprint };
    },
    cancel: async (input) => {
      const target = validated(occurrenceCancellationTarget, input);
      this.#requireOccurrenceCancellation(await this.#readCalendarEvent(target.id, rawOccurrenceCancellationEvent), target);
      const result = await this.#send(withQuery(`${calendar}/${encodedId(target.id)}`, { sendUpdates: 'none' }),
        this.#write('PATCH', { status: 'cancelled' }, target.etag), {
          retryUnauthorized: false,
          beforeFirstRequest: async () => {
            if (Date.parse(target.start) <= Date.now()) throw new GoogleApiError(412, 'stale');
          },
        });
      await result.body?.cancel().catch(() => undefined);
    },
  };

  async updateEvent(id: string, patch: GoogleEventPatch, expectedEtag?: string, occurrence?: GoogleEventOccurrence): Promise<GoogleEvent> {
    const previous = await this.#readEvent(id);
    if (!previous || (previous.status === 'cancelled' && (!previous.start || !previous.end))) throw new GoogleApiError(404);
    if (previous.id !== id) throw new GoogleApiError(412, 'stale');
    this.#eventWritable(previous, occurrence);
    checkVersion(expectedEtag, previous.etag);
    const current = asEvent(previous);
    const start = patch.start ?? current.start;
    const end = patch.end ?? current.end;
    if (occurrence && (!expectedEtag || patch.status !== undefined || patch.timeZone !== undefined
      || !timestamp.safeParse(start).success || !timestamp.safeParse(end).success)) throw new GoogleApiError(403, 'read-only');
    this.#validateInterval(start, end);
    const body = {
      ...(patch.title === undefined ? {} : { summary: validated(briefTitle, patch.title) }),
      ...(patch.description === undefined ? {} : { description: validated(noteBody, patch.description) }),
      ...(patch.status === undefined ? {} : { status: validated(z.enum(['confirmed', 'cancelled']), patch.status) }),
      ...(patch.start === undefined && patch.timeZone === undefined ? {} : { start: eventEndpointWrite(start, patch.timeZone ?? current.timeZone) }),
      ...(patch.end === undefined && patch.timeZone === undefined ? {} : { end: eventEndpointWrite(end, patch.timeZone ?? current.timeZone) }),
    };
    if (!Object.keys(body).length) return current;
    const updated = await this.#json(withQuery(`${calendar}/${encodedId(id)}`, { sendUpdates: 'none' }), rawEvent,
      this.#write('PATCH', body, previous.etag));
    if (occurrence && (updated.id !== id || !updated.etag || updated.status === 'cancelled'
      || !sameOccurrence(eventOccurrence(updated), occurrence))) {
      throw new GoogleApiError(502, 'uncertain');
    }
    if (updated.status === 'cancelled' && (!updated.start || !updated.end)) return { ...current, status: 'cancelled', etag: updated.etag };
    return asEvent(updated);
  }

  async deleteEvent(id: string, expectedEtag?: string): Promise<void> {
    const previous = await this.#readEvent(id);
    if (!previous || previous.status === 'cancelled') return;
    this.#eventWritable(previous);
    checkVersion(expectedEtag, previous.etag);
    await this.#send(withQuery(`${calendar}/${encodedId(id)}`, { sendUpdates: 'none' }), this.#write('DELETE', undefined, previous.etag));
  }

  async listRecurringSeries(title: string): Promise<GoogleRecurringSeries[]> {
    const key = seriesTitleKey(validated(briefTitle, title));
    const records = await this.#calendarSeriesRecords();
    const matches = records.filter((entry) => entry.status !== 'cancelled' && !entry.recurringEventId
      && entry.recurrence?.length && seriesTitleKey(entry.summary ?? '') === key);
    if (matches.length > 1) throw new GoogleApiError(409, 'stale');
    if (!matches.length) return [];
    const id = matches[0]!.id;
    const event = await this.#readEvent(id);
    if (!event || event.id !== id || seriesTitleKey(event.summary ?? '') !== key) throw new GoogleApiError(412, 'stale');
    const series = asRecurringSeries(event);
    this.#checkSeriesRecords(id, records);
    return [series];
  }

  async getRecurringSeries(id: string): Promise<GoogleRecurringSeries | null> {
    const event = await this.#readEvent(id);
    if (!event) return null;
    if (event.id !== id) throw new GoogleApiError(412, 'stale');
    const series = asRecurringSeries(event);
    this.#checkSeriesRecords(id, await this.#calendarSeriesRecords());
    return series;
  }

  async moveRecurringSeries(id: string, start: string, expectedEtag: string, operationId: string): Promise<GoogleRecurringSeries> {
    const requestedStart = Date.parse(validated(timestamp, start));
    if (!expectedEtag || !Number.isFinite(requestedStart)) invalid();
    const before = await this.getRecurringSeries(id);
    if (!before) throw new GoogleApiError(404);
    checkVersion(expectedEtag, before.etag);
    const oldStart = Date.parse(before.start);
    const clock = localClock(before.timeZone);
    const original = localMinute(clock, oldStart);
    const requested = localMinute(clock, requestedStart);
    if (original.slice(0, 10) !== requested.slice(0, 10) || unambiguousLocalMinute(clock, requested) === null
      || oldStart === requestedStart) invalid();
    const end = new Date(requestedStart + Date.parse(before.end) - oldStart).toISOString();
    const marker = this.#seriesMoveMarker({ ...before, start, end }, operationId);
    const response = await this.#send(withQuery(`${calendar}/${encodedId(id)}`, { sendUpdates: 'none' }), this.#write('PATCH', {
      start: eventEndpointWrite(start, before.timeZone), end: eventEndpointWrite(end, before.timeZone),
      extendedProperties: { private: { [seriesMarkerKey]: marker } },
    }, expectedEtag));
    // Independently verify the stored resource. The PATCH body is not sufficient evidence of the result.
    await response.body?.cancel().catch(() => undefined);
    try {
      const after = await this.findRecurringSeriesMove(id, start, operationId);
      if (after && after.etag !== expectedEtag && this.#seriesMoveMarker(after, operationId) === marker) return after;
    } catch (error) {
      if (!(error instanceof GoogleApiError)) throw error;
    }
    throw new GoogleApiError(502, 'uncertain');
  }

  async findRecurringSeriesMove(id: string, start: string, operationId: string): Promise<GoogleRecurringSeries | null> {
    const requestedStart = Date.parse(validated(timestamp, start));
    const event = await this.#readEvent(id);
    if (!event || event.id !== id || !event.start?.dateTime || Date.parse(event.start.dateTime) !== requestedStart) return null;
    const series = asRecurringSeries(event);
    if (event.extendedProperties?.private?.[seriesMarkerKey] !== this.#seriesMoveMarker(series, operationId)) return null;
    this.#checkSeriesRecords(id, await this.#calendarSeriesRecords());
    return series;
  }

  readonly seriesSplits: GoogleSeriesSplits = {
    prepare: (title, day, time, operationId) => this.#prepareSeriesSplit(title, day, time, operationId),
    inspect: (plan) => this.#inspectSeriesSplit(plan),
    trim: async (plan) => {
      const state = await this.#inspectSeriesSplit(plan);
      if (state.source !== 'original' || state.future) throw new GoogleApiError(412, 'stale');
      await this.#patchSplitRule(plan, 'trimmed', state.sourceEtag, plan.trimmedRecurrence);
    },
    create: async (plan, trimmedEtag) => {
      const state = await this.#inspectSeriesSplit(plan);
      if (state.source !== 'trimmed' || state.sourceEtag !== trimmedEtag || state.future) throw new GoogleApiError(412, 'stale');
      const { future } = plan;
      const result = await this.#send(withQuery(calendar, { sendUpdates: 'none' }), this.#write('POST', {
        ...plan.metadata, id: future.id, summary: future.title, description: future.description,
        status: future.status ?? 'confirmed', recurrence: future.recurrence,
        start: eventEndpointWrite(future.start, future.timeZone), end: eventEndpointWrite(future.end, future.timeZone),
        extendedProperties: { ...plan.metadata.extendedProperties, private: {
          ...plan.metadata.extendedProperties.private, [splitMarkerKey]: this.#splitMarker(plan, 'future'),
        } },
      }));
      await result.body?.cancel().catch(() => undefined);
    },
    remove: async (plan, trimmedEtag, futureEtag) => {
      const state = await this.#inspectSeriesSplit(plan);
      if (state.source !== 'trimmed' || state.sourceEtag !== trimmedEtag || state.future?.etag !== futureEtag) {
        throw new GoogleApiError(412, 'stale');
      }
      const result = await this.#send(withQuery(`${calendar}/${encodedId(plan.future.id)}`, { sendUpdates: 'none' }),
        this.#write('DELETE', undefined, futureEtag));
      await result.body?.cancel().catch(() => undefined);
    },
    restore: async (plan, trimmedEtag) => {
      const state = await this.#inspectSeriesSplit(plan);
      if (state.source !== 'trimmed' || state.sourceEtag !== trimmedEtag || state.future) throw new GoogleApiError(412, 'stale');
      await this.#patchSplitRule(plan, 'restored', trimmedEtag, plan.original.recurrence);
    },
  };

  async #prepareSeriesSplit(title: string, day: string, time: string, operationId: string): Promise<GoogleSeriesSplitPlan | null> {
    validated(date, day);
    if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(time)) invalid();
    const records = await this.#calendarSeriesRecords();
    const candidates = records.filter((record) => !record.recurringEventId && record.status !== 'cancelled'
      && record.recurrence?.length && seriesTitleKey(record.summary ?? '') === seriesTitleKey(title));
    if (candidates.length > 5) throw new GoogleApiError(409, 'stale');
    const matches = [];
    for (const { id } of candidates) {
      const event = await this.#readEvent(id);
      if (!event || event.id !== id || seriesTitleKey(event.summary ?? '') !== seriesTitleKey(title)) throw new GoogleApiError(412, 'stale');
      const zone = timezone.safeParse(event.start?.timeZone);
      if (!zone.success) throw new GoogleApiError(403, 'read-only');
      const clock = localClock(zone.data);
      const tomorrow = new Date(Date.parse(day) + 86_400_000).toISOString().slice(0, 10);
      const dayStart = unambiguousLocalMinute(clock, `${day}T00:00`);
      const dayEnd = unambiguousLocalMinute(clock, `${tomorrow}T00:00`);
      if (dayStart === null || dayEnd === null) throw new GoogleApiError(403, 'read-only');
      const found = (await this.#seriesInstances(id, dayEnd, dayStart)).filter((instance) => {
        const original = instance.originalStartTime?.dateTime;
        return original && localMinute(clock, Date.parse(original)).slice(0, 10) === day;
      });
      if (found.length > 1) throw new GoogleApiError(409, 'stale');
      if (found[0]) matches.push({ event, selected: found[0], clock });
    }
    if (matches.length > 1) throw new GoogleApiError(409, 'stale');
    const match = matches[0];
    if (!match) return null;
    const { event, selected, clock } = match;
    this.#checkSeriesRecords(event.id, records);
    const original = asRecurringSeries(event);
    const cutoff = selected.originalStartTime?.dateTime;
    const destination = unambiguousLocalMinute(clock, `${day}T${time}`);
    if (!cutoff || destination === null || Date.parse(cutoff) <= Date.parse(original.start)
      || destination === Date.parse(cutoff) || selected.recurringEventId !== original.id || selected.status === 'cancelled'
      || !selected.start?.dateTime || Date.parse(selected.start.dateTime) !== Date.parse(cutoff)) throw new GoogleApiError(403, 'read-only');
    const count = /(?:^|;)COUNT=/u.test(original.recurrence[0]!.slice('RRULE:'.length));
    let earlier = 1;
    if (count) {
      const instances = await this.#seriesInstances(original.id, Date.parse(cutoff));
      if (instances.some((item) => item.recurringEventId !== original.id || item.status === 'cancelled'
        || !item.originalStartTime?.dateTime || !item.start?.dateTime
        || Date.parse(item.start.dateTime) !== Date.parse(item.originalStartTime.dateTime)
        || Date.parse(item.start.dateTime) >= Date.parse(cutoff))
        || new Set(instances.map((item) => Date.parse(item.originalStartTime!.dateTime!))).size !== instances.length) {
        throw new GoogleApiError(502, 'uncertain');
      }
      earlier = instances.length;
    }
    const rules = splitSeriesRule(original.recurrence, earlier, cutoff);
    if (!rules) throw new GoogleApiError(403, 'read-only');
    const metadata = splitMetadata(event);
    const start = new Date(destination).toISOString();
    const end = new Date(destination + Date.parse(original.end) - Date.parse(original.start)).toISOString();
    return { binding: this.binding, operationId, original, cutoff, trimmedRecurrence: rules.original, metadata,
      future: { id: this.#operation('series-split-future', operationId), title: original.title, description: original.description,
        status: original.status, timeZone: original.timeZone, start, end, recurrence: rules.future } };
  }

  async #seriesInstances(id: string, before: number, after?: number): Promise<EventData[]> {
    return this.#list(`${calendar}/${encodedId(id)}/instances`, 'items', rawEvent, seriesScanLimit, 'maxResults', {
      timeMax: new Date(before).toISOString(), showDeleted: 'true',
      ...(after === undefined ? {} : { timeMin: new Date(after).toISOString() }),
    }, true, seriesScanPageSize).catch((error: unknown) => {
      if (error instanceof GoogleApiError && error.reason === 'uncertain') throw new GoogleApiError(502, 'uncertain');
      throw error;
    });
  }

  #splitMarker(plan: GoogleSeriesSplitPlan, phase: 'trimmed' | 'future' | 'restored'): string {
    return this.#operation(`series-split-${phase}`, plan.operationId);
  }

  async #inspectSeriesSplit(plan: GoogleSeriesSplitPlan): Promise<GoogleSeriesSplitState> {
    if (plan.binding !== this.binding || plan.future.id !== this.#operation('series-split-future', plan.operationId)) {
      throw new GoogleApiError(412, 'stale');
    }
    const [original, replacement, records] = await Promise.all([
      this.#readEvent(plan.original.id), this.#readEvent(plan.future.id), this.#calendarSeriesRecords(),
    ]);
    if (!original?.etag) throw new GoogleApiError(412, 'stale');
    this.#checkSeriesRecords(plan.original.id, records);
    const marker = original.extendedProperties?.private?.[splitMarkerKey];
    const source = marker === this.#splitMarker(plan, 'trimmed') ? 'trimmed'
      : marker === this.#splitMarker(plan, 'restored') ? 'restored' : 'original';
    const rule = source === 'trimmed' ? plan.trimmedRecurrence : plan.original.recurrence;
    const baseline = asRecurringSeries({ ...original, recurrence: plan.original.recurrence });
    if ((source === 'original' && original.etag !== plan.original.etag)
      || JSON.stringify(original.recurrence) !== JSON.stringify(rule) || !sameSeriesShape(baseline, plan.original)
      || JSON.stringify(splitMetadata(original)) !== JSON.stringify(plan.metadata)) throw new GoogleApiError(412, 'stale');
    let future: GoogleRecurringSeries | null = null;
    if (replacement && replacement.status !== 'cancelled') {
      this.#checkSeriesRecords(plan.future.id, records);
      future = asRecurringSeries(replacement);
      if (source !== 'trimmed' || replacement.extendedProperties?.private?.[splitMarkerKey] !== this.#splitMarker(plan, 'future')
        || !sameSeriesShape(future, plan.future) || JSON.stringify(splitMetadata(replacement)) !== JSON.stringify(plan.metadata)) {
        throw new GoogleApiError(412, 'stale');
      }
    }
    return { source, sourceEtag: original.etag, future };
  }

  async #patchSplitRule(plan: GoogleSeriesSplitPlan, phase: 'trimmed' | 'restored', etag: string, recurrence: string[]) {
    const result = await this.#send(withQuery(`${calendar}/${encodedId(plan.original.id)}`, { sendUpdates: 'none' }), this.#write('PATCH', {
      recurrence, extendedProperties: { private: { [splitMarkerKey]: this.#splitMarker(plan, phase) } },
    }, etag));
    await result.body?.cancel().catch(() => undefined);
  }

  async listTaskLists(limit?: number, requireComplete = false): Promise<GoogleTaskList[]> {
    return this.#list(`${tasks}/users/@me/lists`, 'items', rawTaskList, limitFor(limit), 'maxResults', {}, requireComplete);
  }

  async listTasks(listId = '@default', options: TaskListing = {}): Promise<GoogleTask[]> {
    const limit = options.limit === undefined ? 20 : validated(z.number().int().min(1).max(maxTasksPerListForLookup), options.limit);
    const records = await this.#list(taskUrl(listId), 'items', rawTask, limit, 'maxResults', {
      showCompleted: options.showCompleted ? 'true' : 'false', showHidden: options.showCompleted ? 'true' : 'false', showDeleted: 'false',
    }, options.requireComplete, maxTasksPerPage);
    return records.filter((task) => !task.deleted).map((task) => asTask(task, listId));
  }

  async createTask(input: GoogleTaskInput, listId = '@default', operationId?: string): Promise<GoogleTask> {
    const url = taskUrl(listId);
    const body = taskBody({ ...input, title: validated(taskTitle, input.title) });
    const create = async () => asTask(await this.#json(url, rawTask, this.#write('POST', body)), listId);
    if (!operationId || !this.options.journal) return create();
    return this.options.journal.create('task', this.#operation('task', operationId), create, (id) => this.getTask(id, listId));
  }

  async getTask(id: string, listId = '@default'): Promise<GoogleTask | null> {
    const task = await this.#readTask(listId, id);
    return task ? asTask(task, listId) : null;
  }

  async findTaskByOperation(operationId: string, listId = '@default'): Promise<GoogleTask | null> {
    const id = await this.options.journal?.readResult('task', this.#operation('task', operationId));
    const task = id ? await this.getTask(id, listId) : null;
    return task?.id === id ? task : null;
  }

  async updateTask(id: string, patch: Partial<GoogleTaskInput> & { status?: GoogleTask['status'] }, listId = '@default',
    expectedEtag?: string): Promise<GoogleTask> {
    const previous = await this.#readTask(listId, id);
    if (!previous) throw new GoogleApiError(404);
    if (previous.assignmentInfo) throw new GoogleApiError(403, 'read-only');
    checkVersion(expectedEtag, previous.etag);
    const body = taskBody(patch);
    if (!Object.keys(body).length) return asTask(previous, listId);
    return asTask(await this.#json(taskUrl(listId, id), rawTask, this.#write('PATCH', body, previous.etag)), listId);
  }

  async deleteTask(id: string, listId = '@default', expectedEtag?: string): Promise<void> {
    const previous = await this.#readTask(listId, id);
    if (!previous) return;
    if (previous.assignmentInfo) throw new GoogleApiError(403, 'read-only');
    checkVersion(expectedEtag, previous.etag);
    await this.#send(taskUrl(listId, id), this.#write('DELETE', undefined, previous.etag));
  }

  async listNotes(options: NoteListing = {}): Promise<GoogleNote[]> {
    const filter = [
      'trashed = false',
      `mimeType = '${googleDocMimeType}'`,
      "appProperties has { key='brAInNote' and value='1' }",
    ];
    if (options.query) {
      const value = driveQuote(validated(z.string().max(300), options.query));
      filter.push(`(name contains '${value}' or fullText contains '${value}')`);
    }
    const files = await this.#list(drive, 'files', rawFile, limitFor(options.limit), 'pageSize', {
      q: filter.join(' and '), fields: `nextPageToken,files(${noteFields})`, orderBy: 'modifiedTime desc',
    });
    return files.filter((file) => this.#isNote(file)).map((file) => asNote(file));
  }

  async createNote(input: GoogleNoteInput, operationId?: string): Promise<GoogleNote> {
    const title = validated(noteTitle, input.title);
    const body = validated(noteBody, input.body);
    const operationKey = operationId ? this.#operation('note', operationId) : undefined;
    if (operationKey) {
      const previous = await this.#findNoteByOperation(operationKey);
      if (previous) return previous;
    }
    const create = async () => {
      const boundary = randomBytes(18).toString('hex');
      const metadata = {
        name: title,
        mimeType: googleDocMimeType,
        appProperties: { brAInNote: '1', ...(operationKey ? { brAInOperation: operationKey } : {}) },
      };
      // Drive imports plain text and metadata together. No second content write or orphan blank doc is needed.
      const multipart = [
        `--${boundary}`, 'Content-Type: application/json; charset=UTF-8', '', JSON.stringify(metadata),
        `--${boundary}`, 'Content-Type: text/plain; charset=UTF-8', '', body, `--${boundary}--`, '',
      ].join('\r\n');
      const result = await this.#json(withQuery(driveUpload, { fields: noteFields, uploadType: 'multipart' }), rawFile, {
        method: 'POST', headers: { 'content-type': `multipart/related; boundary=${boundary}` }, body: multipart,
      });
      if (!this.#isNote(result)) throw new GoogleApiError(502);
      return { ...asNote(result), body };
    };
    if (!operationKey || !this.options.journal) return create();
    return this.options.journal.create('note', operationKey, create, (id) => this.getNote(id), () => this.#findNoteByOperation(operationKey));
  }

  async getNote(id: string): Promise<GoogleNote | null> {
    const file = await this.#readFile(id);
    if (!file) return null;
    return asNote(file, await this.#json(`${docs}/${encodedId(id)}`, rawDocument));
  }

  findNoteByOperation(operationId: string): Promise<GoogleNote | null> {
    return this.#findNoteByOperation(this.#operation('note', operationId));
  }

  async updateNote(id: string, patch: Partial<GoogleNoteInput>, expectedRevision?: string): Promise<GoogleNote> {
    const file = await this.#readFile(id);
    if (!file) throw new GoogleApiError(404);
    const document = await this.#json(`${docs}/${encodedId(id)}`, rawDocument);
    checkVersion(expectedRevision, document.revisionId);
    const title = patch.title === undefined ? undefined : validated(noteTitle, patch.title);
    const body = patch.body === undefined ? undefined : validated(noteBody, patch.body);
    if (title !== undefined && body !== undefined) invalid();
    if (body !== undefined && body !== asNote(file, document).body) {
      if (!document.revisionId || document.body.content.some((element, index) =>
        (index > 0 && !element.paragraph) || element.paragraph?.elements?.some((part) => !part.textRun))) {
        throw new GoogleApiError(403, 'read-only');
      }
      const endIndex = (document.body.content.at(-1)?.endIndex ?? 2) - 1;
      const requests = [
        ...(endIndex > 1 ? [{ deleteContentRange: { range: { startIndex: 1, endIndex } } }] : []),
        ...(body ? [{ insertText: { location: { index: 1 }, text: body } }] : []),
      ];
      if (requests.length) {
        await this.#send(`${docs}/${encodedId(id)}:batchUpdate`, this.#write('POST', {
          writeControl: { requiredRevisionId: document.revisionId }, requests,
        }));
      }
    }
    if (title !== undefined && title !== file.name) {
      await this.#send(`${drive}/${encodedId(id)}`, this.#write('PATCH', { name: title }));
    }
    const updated = await this.getNote(id);
    if (!updated) throw new GoogleApiError(404);
    return updated;
  }

  async deleteNote(id: string): Promise<void> {
    if (!await this.#readFile(id)) return;
    await this.#send(`${drive}/${encodedId(id)}`, this.#write('PATCH', { trashed: true }));
  }

  #operation(kind: string, operationId: string): string {
    const value = validated(calendarOperationRequestId, operationId);
    return createHash('sha256').update(JSON.stringify([this.binding, kind, value])).digest('hex');
  }

  async #readBookingCancellation(operationId: string, id: string): Promise<GoogleBookingCancellationRead> {
    const event = await this.#readBookingEvent(operationId, id);
    if (!event) return { state: 'unavailable' };
    const marker = event.extendedProperties?.private?.brAInOperation;
    // Google can omit the operation marker and times from a cancelled event. An absent record leaves the outcome unknown.
    if (event.status === 'cancelled' && (marker === id || marker === undefined)) return { state: 'cancelled' };
    return isActivePrivateEvent(event) ? { state: 'active', event: asEvent(event) } : { state: 'unavailable' };
  }

  async #readBookingEvent(operationId: string, id: string): Promise<EventData | null> {
    if (!bookingOperationId.safeParse(operationId).success || id !== this.#operation('event', operationId)) {
      return null;
    }
    const event = await this.#readEvent(id);
    if (!event || event.id !== id || event.recurringEventId !== undefined || event.originalStartTime !== undefined
      || event.recurrence?.length || event.attendees?.length || event.attendeesOmitted
      || event.organizer?.self === false || (event.visibility !== undefined && event.visibility !== 'private')
      || (event.eventType !== undefined && event.eventType !== 'default')) return null;
    return event;
  }

  #validateBookingReschedule(input: GoogleBookingRescheduleTarget): GoogleBookingRescheduleTarget {
    const target = validated(bookingRescheduleTarget, input);
    const oldStart = Date.parse(target.fromStart);
    const newStart = Date.parse(target.toStart);
    const duration = Date.parse(target.fromEnd) - oldStart;
    if (duration <= 0 || duration !== Date.parse(target.toEnd) - newStart || oldStart === newStart) invalid();
    return target;
  }

  #assertFutureBookingReschedule(target: GoogleBookingRescheduleTarget): void {
    if (Math.min(Date.parse(target.fromStart), Date.parse(target.toStart)) <= Date.now()) throw new GoogleApiError(412, 'stale');
  }

  async #preflightBookingReschedule(target: GoogleBookingRescheduleTarget): Promise<{ event: EventData; free: boolean }> {
    this.#assertFutureBookingReschedule(target);
    const event = await this.#readBookingEvent(target.operationId, target.id);
    if (!event || !isActivePrivateEvent(event) || event.summary !== target.title
      || !matchesBookingSlot(event, target.fromStart, target.fromEnd, target.timeZone)) {
      throw new GoogleApiError(412, 'stale');
    }
    checkVersion(target.etag, event.etag);
    const busy = await this.#readPrimaryBusy(target.toStart, target.toEnd, target);
    this.#assertFutureBookingReschedule(target);
    return { event, free: busy.length === 0 };
  }

  #bookingMoveMarker(target: GoogleBookingRescheduleTarget, requestId: string): string {
    return createHash('sha256').update(JSON.stringify([
      this.#operation('booking-reschedule', validated(z.uuid(), requestId)), target.operationId, target.id, target.etag, target.title,
      Date.parse(target.fromStart), Date.parse(target.fromEnd), Date.parse(target.toStart), Date.parse(target.toEnd), target.timeZone,
    ])).digest('hex');
  }

  async #readInvitationHold(target: GoogleMeetingInvitationTarget | GoogleGroupMeetingInvitationTarget,
    kind: 'single' | 'group' = 'single'): Promise<InvitationEventData | null> {
    const operation = kind === 'group' ? /^meeting-group-hold:[\w-]+$/u : /^meeting-hold:[\w-]+$/u;
    if (!operation.test(target.holdOperationId)
      || target.holdId !== this.#operation('event', target.holdOperationId)) throw new GoogleApiError(412, 'stale');
    if (validated(briefTitle, target.title) !== target.title) invalid();
    validated(timezone, target.timeZone);
    if ('email' in target) validated(invitationEmail, target.email);
    this.#validateInterval(validated(timestamp, target.start), validated(timestamp, target.end));
    return this.#readCalendarEvent(target.holdId, rawInvitationEvent);
  }

  async #requireUninvitedHold(target: GoogleMeetingInvitationTarget) {
    const event = await this.#readInvitationHold(target);
    if (!event) throw new GoogleApiError(404);
    if (!matchesInvitationHold(event, target)) throw new GoogleApiError(412, 'stale');
    if (!canShareInvitationHold(event, [target.email]) || event.attendees?.length
      || event.extendedProperties?.private?.[invitationMarkerKey] !== undefined) throw new GoogleApiError(403, 'read-only');
    return event;
  }

  #meetingInviteMarker(target: GoogleMeetingInvitationTarget, etag: string, operationId: string): string {
    return createHash('sha256').update(JSON.stringify([
      this.#operation('meeting-invite', operationId), target.holdId, target.title, Date.parse(target.start), Date.parse(target.end),
      target.timeZone, addressKey(target.email), etag,
    ])).digest('hex');
  }

  async #requireUninvitedGroupHold(target: GoogleGroupMeetingInvitationTarget) {
    const event = await this.#readInvitationHold(target, 'group');
    if (!event) throw new GoogleApiError(404);
    if (!matchesInvitationHold(event, target) || Date.parse(target.start) <= Date.now()) throw new GoogleApiError(412, 'stale');
    if (!canShareGroupInvitationHold(event, target.emails) || event.attendees?.length
      || event.extendedProperties?.private?.[groupInvitationMarkerKey] !== undefined) throw new GoogleApiError(403, 'read-only');
    return event;
  }

  #groupInvitationMarker(target: GoogleGroupMeetingInvitationTarget, organizer: string, etag: string, operationId: string): string {
    return createHash('sha256').update(JSON.stringify([
      this.#operation('meeting-group-invite', operationId), target.holdId, target.title, Date.parse(target.start), Date.parse(target.end),
      target.timeZone, addressKey(organizer), target.emails.map(addressKey).sort(), etag,
    ])).digest('hex');
  }

  #validateInvitedMeetingChange(target: MeetingInvitationVersion & { start: string; end: string }, change: GoogleInvitedMeetingChange): void {
    const { invitedStart, invitedEnd, invitationEtag: etag, invitationId } = target;
    this.#validateInterval(validated(timestamp, invitedStart), validated(timestamp, invitedEnd));
    const currentStart = Date.parse(validated(timestamp, target.start));
    const duration = Date.parse(validated(timestamp, target.end)) - currentStart;
    if (duration !== Date.parse(invitedEnd) - Date.parse(invitedStart)) invalid();
    if (change.kind === 'move') {
      this.#validateInterval(validated(timestamp, change.start), validated(timestamp, change.end));
      if (Date.parse(change.start) === currentStart || Date.parse(change.end) - Date.parse(change.start) !== duration) invalid();
    } else if (change.kind !== 'cancel') invalid();
    validated(invitationEtag, etag);
    validated(calendarOperationRequestId, invitationId);
  }

  #invitedMeetingChangeInvitation(target: GoogleInvitedMeetingTarget, change: GoogleInvitedMeetingChange): string {
    this.#validateInvitedMeetingChange(target, change);
    const { invitedStart, invitedEnd, invitationEtag: etag, invitationId } = target;
    return this.#meetingInviteMarker({ ...target, start: invitedStart, end: invitedEnd }, etag, invitationId);
  }

  #originalGroupInvitationMarker(target: GoogleGroupInvitedMeetingTarget, organizer: string): string {
    const { invitedStart, invitedEnd, invitationEtag: etag, invitationId } = target;
    return this.#groupInvitationMarker({ ...target, start: invitedStart, end: invitedEnd }, organizer, etag, invitationId);
  }

  async #preflightGroupInvitedMeetingChange(target: GoogleGroupInvitedMeetingTarget, change: GoogleInvitedMeetingChange,
    etag?: string): Promise<string> {
    this.#validateInvitedMeetingChange(target, change);
    const now = Date.now();
    if (Date.parse(target.start) <= now || (change.kind === 'move' && Date.parse(change.start) <= now)) {
      throw new GoogleApiError(412, 'stale');
    }
    const event = await this.#readInvitationHold(target, 'group');
    if (!event) throw new GoogleApiError(404);
    checkVersion(etag, event.etag);
    const properties = event.extendedProperties?.private;
    const organizer = event.organizer?.email;
    if (!matchesInvitationHold(event, target)
      || (organizer !== undefined && properties?.[groupInvitationMarkerKey] !== this.#originalGroupInvitationMarker(target, organizer))
      || (Date.parse(target.start) !== Date.parse(target.invitedStart) && properties?.[groupInvitedMeetingMoveKey] === undefined)) {
      throw new GoogleApiError(412, 'stale');
    }
    if (!matchesInvitedGroupHold(event, target, true) || event.etag === target.invitationEtag) {
      throw new GoogleApiError(403, 'read-only');
    }
    if (change.kind === 'move' && (await this.#readPrimaryBusy(change.start, change.end, event)).length) {
      throw new GoogleApiError(409, 'busy');
    }
    return event.etag;
  }

  async #preflightInvitedMeetingChange(target: GoogleInvitedMeetingTarget, change: GoogleInvitedMeetingChange, etag?: string): Promise<string> {
    const invitationMarker = this.#invitedMeetingChangeInvitation(target, change);
    const event = await this.#readInvitationHold(target);
    if (!event) throw new GoogleApiError(404);
    checkVersion(etag, event.etag);
    if (!matchesInvitationHold(event, target) || event.extendedProperties?.private?.[invitationMarkerKey] !== invitationMarker) {
      throw new GoogleApiError(412, 'stale');
    }
    if (!provesMeetingInvitation(event, target, target.invitationEtag, invitationMarker)) throw new GoogleApiError(403, 'read-only');
    if (change.kind === 'move' && (await this.#readPrimaryBusy(change.start, change.end, event)).length) {
      throw new GoogleApiError(409, 'busy');
    }
    return event.etag;
  }

  #invitedMeetingMoveMarker(target: MeetingInvitationVersion & { holdId: string; start: string; end: string },
    change: Extract<GoogleInvitedMeetingChange, { kind: 'move' }>,
    etag: string, operation: string): string {
    return createHash('sha256').update(JSON.stringify([
      operation, target.holdId, target.invitationId, target.invitationEtag, etag, Date.parse(target.start), Date.parse(target.end),
      Date.parse(change.start), Date.parse(change.end),
    ])).digest('hex');
  }

  async #hasNoActiveHold(id: string): Promise<boolean> {
    // A single event GET's 404 can also mean that the calendar is inaccessible.
    const result = await this.#json(withQuery(calendar, {
      privateExtendedProperty: `brAInOperation=${id}`, showDeleted: 'false', showHiddenInvitations: 'true', maxResults: '2',
      fields: 'nextPageToken,accessRole,items(id)',
    }), rawActiveHoldPage);
    return !result.nextPageToken && result.items.length === 0;
  }

  #seriesMoveMarker(series: GoogleRecurringSeries, operationId: string): string {
    return createHash('sha256').update(JSON.stringify([
      this.#operation('recurring-series-move', operationId), series.id, Date.parse(series.start), Date.parse(series.end),
      series.timeZone, series.recurrence, series.title, series.description, series.status,
    ])).digest('hex');
  }

  async #calendarSeriesRecords(): Promise<SeriesListing[]> {
    // Renamed, moved and cancelled exceptions can be outside any search or date filter.
    const records = await this.#list(calendar, 'items', rawSeriesListing, seriesScanLimit, 'maxResults', {
      singleEvents: 'false', showDeleted: 'true', showHiddenInvitations: 'true',
      fields: 'nextPageToken,items(id,summary,status,recurrence,recurringEventId)',
    }, true, seriesScanPageSize).catch((error: unknown) => {
      if (error instanceof GoogleApiError && error.reason === 'uncertain') throw new GoogleApiError(502, 'uncertain');
      throw error;
    });
    if (new Set(records.map(({ id }) => id)).size !== records.length) throw new GoogleApiError(502, 'uncertain');
    return records;
  }

  #checkSeriesRecords(id: string, records: SeriesListing[]): void {
    if (records.some((record) => record.recurringEventId === id)) throw new GoogleApiError(403, 'read-only');
    if (!records.some((record) => record.id === id && !record.recurringEventId && record.status !== 'cancelled' && record.recurrence?.length)) {
      throw new GoogleApiError(412, 'stale');
    }
  }

  #validateInterval(start: string, end: string): void {
    const allDay = date.safeParse(start).success;
    if (allDay !== date.safeParse(end).success || Date.parse(start) >= Date.parse(end)) invalid();
  }

  #eventWritable(event: EventData, occurrence?: GoogleEventOccurrence): void {
    if (!allowsCalendarEventWrite(event)) throw new GoogleApiError(403, 'read-only');
    if (event.recurringEventId !== undefined || event.originalStartTime !== undefined) {
      if (!occurrence || !event.organizer?.self || !event.start?.dateTime || !event.end?.dateTime
        || !event.originalStartTime?.dateTime || event.status === 'cancelled') throw new GoogleApiError(403, 'read-only');
    }
    if (occurrence && !sameOccurrence(eventOccurrence(event), occurrence)) throw new GoogleApiError(412, 'stale');
  }

  #requireOccurrenceCancellation(event: z.infer<typeof rawOccurrenceCancellationEvent> | null, target: GoogleOccurrenceCancellationTarget): void {
    if (!event || event.id !== target.id || event.status === 'cancelled' || Date.parse(target.start) <= Date.now()) {
      throw new GoogleApiError(412, 'stale');
    }
    this.#eventWritable(event, target);
    if (event.attendees?.some((guest) => guest.resource || guest.asyncOperation || guest.additionalGuests)) {
      throw new GoogleApiError(403, 'read-only');
    }
    const start = Date.parse(event.start?.dateTime ?? '');
    const end = Date.parse(event.end?.dateTime ?? '');
    if (start !== Date.parse(target.start) || !(end > start)) throw new GoogleApiError(412, 'stale');
    checkVersion(target.etag, event.etag);
  }

  #isNote(file: z.infer<typeof rawFile>): boolean {
    return !file.trashed && file.mimeType === googleDocMimeType && file.appProperties?.brAInNote === '1';
  }

  async #findNoteByOperation(operationKey: string): Promise<GoogleNote | null> {
    const files = await this.#list(drive, 'files', rawFile, 2, 'pageSize', {
      q: `trashed = false and mimeType = '${googleDocMimeType}' and appProperties has { key='brAInOperation' and value='${operationKey}' }`,
      fields: `nextPageToken,files(${noteFields})`,
    });
    const matching = files.filter((file) => this.#isNote(file) && file.appProperties?.brAInOperation === operationKey);
    if (matching.length > 1) throw new GoogleApiError(409, 'uncertain');
    return matching[0] ? this.getNote(matching[0].id) : null;
  }

  async #readFile(id: string) {
    try {
      const file = await this.#json(withQuery(`${drive}/${encodedId(id)}`, { fields: noteFields }), rawFile);
      return this.#isNote(file) ? file : null;
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  async #readEvent(id: string) {
    return this.#readCalendarEvent(id, rawEvent);
  }

  async #readCalendarEvent<T>(id: string, schema: z.ZodType<T>): Promise<T | null> {
    try {
      return await this.#json(`${calendar}/${encodedId(id)}`, schema);
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  async #readTask(listId: string, id: string) {
    try {
      const task = await this.#json(taskUrl(listId, id), rawTask);
      return task.deleted ? null : task;
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  async #list<T>(url: string, itemsKey: 'items' | 'files', schema: z.ZodType<T>, limit: number, sizeKey: string,
    query: Record<string, string> = {}, requireComplete = false, maxPageSize = limit): Promise<T[]> {
    const items: T[] = [];
    const seenPageTokens = new Set<string>();
    let pageToken: string | undefined;
    const recordList = z.array(schema).optional();
    const responseSchema = z.object({ nextPageToken: z.string().optional(), items: recordList, files: recordList });
    for (let page = 0; page < 5 && items.length < limit; page += 1) {
      const result = await this.#json(withQuery(url, {
        ...query, [sizeKey]: String(Math.min(maxPageSize, limit - items.length)), ...(pageToken ? { pageToken } : {}),
      }), responseSchema);
      items.push(...(result[itemsKey] ?? []));
      pageToken = result.nextPageToken;
      if (!pageToken || seenPageTokens.has(pageToken)) break;
      seenPageTokens.add(pageToken);
    }
    if (requireComplete && (pageToken || items.length > limit)) throw new GoogleApiError(409, 'uncertain');
    return items.slice(0, limit);
  }

  #write(method: 'POST' | 'PATCH' | 'DELETE', data?: object, etag?: string): RequestInit {
    return {
      method,
      headers: { ...(data ? { 'content-type': 'application/json' } : {}), ...(etag ? { 'if-match': etag } : {}) },
      ...(data ? { body: JSON.stringify(data) } : {}),
    };
  }

  async #json<T>(url: string, schema: z.ZodType<T>, init?: RequestInit): Promise<T> {
    const response = await this.#send(url, init);
    try {
      return schema.parse(await response.json());
    } catch {
      throw new GoogleApiError(502);
    }
  }

  async #send(url: string, init: RequestInit = {}, options: {
    beforeFirstRequest?: () => Promise<void>;
    retryUnauthorized?: boolean;
  } = {}): Promise<Response> {
    let token = await this.options.accessToken();
    if (!token) throw new GoogleApiError(401, 'unlinked');
    const run = async (accessToken: string, prepare?: () => Promise<void>): Promise<Response> => {
      await this.options.beforeDispatch?.();
      await prepare?.();
      try {
        const headers = new Headers(init.headers);
        headers.set('authorization', `Bearer ${accessToken}`);
        return await this.#fetch(url, { ...init, headers, redirect: 'error', signal: AbortSignal.timeout(9_000) });
      } catch {
        throw new GoogleApiError(0);
      }
    };
    let response = await run(token, options.beforeFirstRequest);
    if (response.status === 401 && options.retryUnauthorized !== false) {
      await response.body?.cancel().catch(() => undefined);
      token = await this.options.accessToken(token);
      if (!token) throw new GoogleApiError(401, 'unlinked');
      response = await run(token);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new GoogleApiError(response.status, response.status === 412 ? 'stale' : response.status === 401 ? 'unlinked' : 'provider');
    }
    return response;
  }
}
