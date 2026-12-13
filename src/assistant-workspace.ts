import {
  type Entry, type EntryChanges, type EntryInput, type MeetingTimeChange, type MeetingTimeCheck, type MemorySearch, type Query,
  type RecordKind, type Workspace,
  NotionWorkspaceError,
} from './agent-contracts.js';
import { GoogleApiError, listGoogleTaskGroups, maxTasksPerListForLookup, type GoogleBusyExclusion, type GoogleEvent,
  type GoogleRecurringSeries, type GoogleTask, type GoogleWorkspace, type TaskListing } from './google-api.js';
import { boundNoteText, noteBodyHash, SecondBrainConflictError, SecondBrainForgottenError, type SecondBrain, type SecondBrainNote } from './second-brain.js';
import { JobLeaseLostError } from './job-lease.js';
import { expandedTaskMatches, matchingTaskContexts } from './task-reference.js';
import { localClock, unambiguousLocalMinute } from './reminders.js';

const day = 86_400_000;
const defaultMeetingMinutes = 60;
const dateAt = (instant: number) => new Date(instant).toISOString();
const words = (text: string) => text.normalize('NFKC').toLowerCase().replaceAll('ё', 'е').match(/[\p{L}\p{M}\p{N}]+/gu)?.join(' ') ?? '';
const noteQueryIdentifiers = (text: string) => [...new Set((text.normalize('NFKC').toLowerCase()
  .replace(/\p{Pd}/gu, '-')
  .match(/[\p{L}\p{N}]+(?:[-/][\p{L}\p{N}]+)*/gu) ?? []).filter((part) => /\p{N}/u.test(part)))].sort().join(' ');
const titleKey = (text: string) => text.normalize('NFKC').trim().toLowerCase().replaceAll('ё', 'е').replace(/\s+/gu, ' ');

const cyrillicToLatin: Readonly<Record<string, string>> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm',
  н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'x', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch',
  ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya', ә: 'a', ғ: 'g', қ: 'q', ң: 'ng', ө: 'o', ұ: 'u', ү: 'u', һ: 'h', і: 'i',
};

export function calendarTitleWords(title: string): Set<string> {
  const tokens = words(title).split(' ').filter(Boolean).map((token) => {
    if (/^(?:daily|дейли|ежедневн[а-я]*|күнделікті)$/u.test(token)) return 'daily';
    if (/^(?:weekly|викли|еженедельн[а-я]*|апталық)$/u.test(token)) return 'weekly';
    if (/^(?:meetings?|митинг[а-я]*|встреч[а-я]*|кездесу[а-яәғқңөұүһі]*|жиналыс[а-яәғқңөұүһі]*)$/u.test(token)) return 'meeting';
    if (/^(?:incubators?|инкубатор[а-я]*)$/u.test(token)) return 'incubator';
    return token.replace(/[а-яәғқңөұүһі]/gu, (letter) => cyrillicToLatin[letter] ?? letter);
  });
  return new Set(tokens.filter(Boolean));
}

function calendarRange(firstDay: string, lastDay: string, timezone: string): { timeMin: string; timeMax: string } {
  const first = Date.parse(`${firstDay}T00:00:00Z`);
  const last = Date.parse(`${lastDay}T00:00:00Z`);
  if (!Number.isFinite(first) || !Number.isFinite(last) || dateAt(first).slice(0, 10) !== firstDay
    || dateAt(last).slice(0, 10) !== lastDay || last < first || last - first >= 31 * day) {
    throw new NotionWorkspaceError('rejected');
  }
  const clock = localClock(timezone);
  const timeMin = unambiguousLocalMinute(clock, `${firstDay}T00:00`);
  const timeMax = unambiguousLocalMinute(clock, `${dateAt(last + day).slice(0, 10)}T00:00`);
  if (timeMin === null || timeMax === null || timeMax <= timeMin) throw new NotionWorkspaceError('rejected');
  return { timeMin: dateAt(timeMin), timeMax: dateAt(timeMax) };
}

export function mentionsExactTitle(title: string, source: string): boolean {
  const target = titleKey(title);
  if (!target) return false;
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  return new RegExp(`(?:^|[^\\p{L}\\p{M}\\p{N}])${escaped}(?=$|[^\\p{L}\\p{M}\\p{N}])`, 'u').test(titleKey(source));
}

export function savedNoteId(entry: Entry): string | undefined {
  if (entry.kind !== 'note') return undefined;
  return /^brain:([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})$/iu.exec(entry.id)?.[1];
}

export function localDate(value: string, timezone: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/u.test(value)) return value;
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, calendar: 'iso8601',
    year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(value));
  return ['year', 'month', 'day'].map((name) => parts.find((part) => part.type === name)!.value).join('-');
}

export interface NoteVault {
  store: Pick<SecondBrain, 'create' | 'get' | 'findByOperation' | 'search' | 'update' | 'attachDocument'>;
  subject: string;
}

interface WorkspaceOptions {
  notion?: Workspace;
  google?: GoogleWorkspace;
  vault?: NoteVault;
  timezone: string;
  now: string;
  googleAiGrounding?: boolean;
}

function eventEntry(binding: string, event: GoogleEvent): Entry {
  return {
    kind: 'meeting', id: `gcal:${binding}:${event.id}`, title: event.title, scheduledAt: event.start,
    body: event.description || null, status: event.status === 'cancelled' ? 'cancelled' : 'open',
    storageLabel: 'Google Calendar', lastEditedAt: event.etag, url: event.url,
    ...(event.recurring ? { recurring: event.recurring } : {}),
    // Google can return a reduced tombstone after cancellation. Its restore path is the Calendar Trash.
    undoUnavailable: event.status === 'cancelled',
  };
}

function meetingInterval(start: string, durationMs: number): { start: string; end: string } {
  const end = new Date(Date.parse(start) + durationMs);
  if (!start.includes('T') || !(durationMs > 0) || !Number.isFinite(end.getTime())) throw new NotionWorkspaceError('rejected');
  return { start, end: end.toISOString() };
}

export function seriesEntry(binding: string, event: GoogleRecurringSeries): Entry {
  return { ...eventEntry(binding, event), id: `gseries:${binding}:${event.id}`,
    series: { timeZone: event.timeZone, recurrence: event.recurrence,
      durationMillis: Date.parse(event.end) - Date.parse(event.start) } };
}

export function taskEntry(binding: string, task: GoogleTask): Entry {
  // The legacy shape addresses a task through the default list alias.
  const list = task.listId === '@default' ? '' : `${task.listId}:`;
  return {
    kind: 'task', id: `gtask:${binding}:${list}${task.id}`, title: task.title, scheduledAt: task.due || null,
    body: task.notes || null, status: task.status === 'completed' ? 'done' : 'open',
    storageLabel: 'Google Tasks', lastEditedAt: task.etag, url: task.url,
  };
}

const isGoogleTask = (entry: Entry) => entry.kind === 'task' && entry.storageLabel === 'Google Tasks' && entry.id.startsWith('gtask:');
const timed = (entry: Entry) => Boolean(entry.scheduledAt?.includes('T')) && Number.isFinite(Date.parse(entry.scheduledAt!));

/**
 * One line per real item in an agenda listing. The Google Tasks API keeps only a task's due day (the clock set in the
 * Google UI is not readable), so a task planned at a time usually also has a same-titled timed record: a Calendar
 * event such as a work block, or a Notion meeting. The listing shows that pair once, with the richer record's clock and
 * link, and keeps the Google task's ID and version so “mark it done” completes the task. The same record listed twice
 * collapses first; the title heuristic only joins exactly one date-only Google task with exactly one timed record of
 * the same title on the same local day, so different tasks, different days and ambiguous groups stay separate.
 * Display only: reminders and writes keep reading the unmerged records.
 */
export function mergeAgendaDuplicates(entries: readonly Entry[], timezone: string): Entry[] {
  const richer = (kept: Entry, other: Entry): Entry => timed(other) && !timed(kept)
    ? { ...kept, scheduledAt: other.scheduledAt, url: other.url ?? kept.url } : kept;
  let unique: Entry[] = [];
  const positions = new Map<string, number>();
  for (const entry of entries) {
    const index = positions.get(entry.id);
    if (index === undefined) {
      positions.set(entry.id, unique.length);
      unique.push(entry);
    } else unique[index] = richer(unique[index]!, entry);
  }
  // brAIn addresses a task it created through the '@default' alias, while a listing uses its list ID: the same task.
  const taskParts = (id: string) => /^gtask:([^:]+):(?:([^:]+):)?([^:]+)$/u.exec(id);
  const aliases = new Set<number>();
  unique.forEach((entry, index) => {
    const alias = taskParts(entry.id);
    if (!alias || alias[2] !== undefined) return;
    const scoped = unique.flatMap((item, position) => {
      const parts = taskParts(item.id);
      return parts?.[2] !== undefined && parts[1] === alias[1] && parts[3] === alias[3] ? [position] : [];
    });
    if (scoped.length !== 1) return;
    unique[scoped[0]!] = richer(unique[scoped[0]!]!, entry);
    aliases.add(index);
  });
  unique = unique.filter((_, index) => !aliases.has(index));
  const groups = new Map<string, { tasks: number[]; timed: number[] }>();
  unique.forEach((entry, index) => {
    if (entry.status !== 'open' || !entry.scheduledAt) return;
    let day: string;
    try { day = localDate(entry.scheduledAt, timezone); } catch { return; }
    const key = JSON.stringify([titleKey(entry.title), day]);
    const group = groups.get(key) ?? { tasks: [], timed: [] };
    if (isGoogleTask(entry) && !timed(entry)) group.tasks.push(index);
    else if (!isGoogleTask(entry) && timed(entry)) group.timed.push(index);
    groups.set(key, group);
  });
  const merged = [...unique];
  const dropped = new Set<number>();
  for (const group of groups.values()) {
    if (group.tasks.length !== 1 || group.timed.length !== 1) continue;
    const task = unique[group.tasks[0]!]!;
    const richer = unique[group.timed[0]!]!;
    merged[group.tasks[0]!] = { ...task, scheduledAt: richer.scheduledAt, url: richer.url ?? task.url };
    dropped.add(group.timed[0]!);
  }
  return merged.filter((_, index) => !dropped.has(index))
    .sort((left, right) => Date.parse(left.scheduledAt ?? '') - Date.parse(right.scheduledAt ?? ''));
}

function noteEntry(note: SecondBrainNote, noteSyncPending = false): Entry {
  return { kind: 'note', id: `brain:${note.id}`, title: note.title, scheduledAt: null, body: note.body,
    status: note.status, lastEditedAt: note.lastEditedAt, url: note.url, storageLabel: 'brAIn', noteSyncPending };
}

async function googleCall<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); }
  catch (error) {
    if (!(error instanceof GoogleApiError)) throw error;
    if (error.reason === 'stale' || [409, 412].includes(error.status)) throw new NotionWorkspaceError('conflict');
    if (error.reason === 'uncertain' || error.status === 0 || error.status >= 500) throw new NotionWorkspaceError('unknown');
    if (error.status === 429) throw new NotionWorkspaceError('unavailable');
    throw new NotionWorkspaceError('rejected');
  }
}

async function googleTasksWithLists(google: GoogleWorkspace, options: TaskListing): Promise<Array<GoogleTask & { listTitle: string }>> {
  const groups = await googleCall(() => listGoogleTaskGroups(google, options));
  return groups.flatMap(({ list, tasks }) => tasks.map((task) => ({ ...task, listTitle: list.title })));
}

function viaGoogle(kind: RecordKind): boolean {
  return kind === 'meeting' || kind === 'task';
}

export async function mirrorNote(vault: NoteVault, google: GoogleWorkspace, note: SecondBrainNote): Promise<SecondBrainNote> {
  if (note.status !== 'open') throw new NotionWorkspaceError('conflict');
  const desiredHash = noteBodyHash(note.body);
  if (note.documentId && note.documentBinding !== google.binding) throw new NotionWorkspaceError('conflict');
  const document = note.documentId
    ? await syncLinkedDocument(google, note, desiredHash)
    : await googleCall(() => google.createNote({ title: note.title, body: note.body }, note.id));
  if (document.body === undefined || noteBodyHash(document.body) !== desiredHash) throw new NotionWorkspaceError('conflict');
  const attached = await vault.store.attachDocument(vault.subject, note.id, {
    id: document.id, url: document.url, binding: google.binding, publishedBodyHash: desiredHash,
  }, note.lastEditedAt).catch((error: unknown) => {
    if (error instanceof SecondBrainConflictError) throw new NotionWorkspaceError('conflict');
    throw error;
  });
  if (!attached) throw new NotionWorkspaceError('conflict');
  return attached;
}

async function syncLinkedDocument(google: GoogleWorkspace, note: SecondBrainNote, desiredHash: string) {
  const id = note.documentId!;
  const document = await googleCall(() => google.getNote(id));
  if (!document || document.body === undefined) throw new NotionWorkspaceError('conflict');
  const currentHash = noteBodyHash(document.body);
  if (currentHash === desiredHash) return document;
  if (!document.revision || currentHash !== note.publishedBodyHash) throw new NotionWorkspaceError('conflict');
  return googleCall(() => google.updateNote(id, { body: note.body }, document.revision));
}

export class AssistantWorkspace implements Workspace {
  readonly findExact?: NonNullable<Workspace['findExact']>;
  readonly findOccurrence?: NonNullable<Workspace['findOccurrence']>;
  readonly recurringOccurrenceCancellation?: Workspace['recurringOccurrenceCancellation'];
  readonly findTaskReference?: NonNullable<Workspace['findTaskReference']>;
  readonly findExactTasks?: NonNullable<Workspace['findExactTasks']>;
  readonly listOpenTasks?: NonNullable<Workspace['listOpenTasks']>;
  readonly findGoogleTaskTargets?: NonNullable<Workspace['findGoogleTaskTargets']>;
  readonly findLegacyTaskTargets?: NonNullable<Workspace['findLegacyTaskTargets']>;
  readonly findUpcomingMeetingsByPerson?: NonNullable<Workspace['findUpcomingMeetingsByPerson']>;
  readonly findRecurringSeries?: NonNullable<Workspace['findRecurringSeries']>;
  readonly findGoogleMeetingsForCancellation?: NonNullable<Workspace['findGoogleMeetingsForCancellation']>;
  private readonly notion?: Workspace;
  private readonly google?: GoogleWorkspace;
  private readonly vault?: NoteVault;
  private readonly timezone: string;
  private readonly now: number;
  private readonly googleAiGrounding: boolean;

  constructor(options: WorkspaceOptions) {
    this.notion = options.notion;
    this.google = options.google;
    this.vault = options.vault;
    this.timezone = options.timezone;
    this.now = Date.parse(options.now);
    this.googleAiGrounding = options.googleAiGrounding === true;
    if (options.google) {
      const google = options.google;
      this.findExact = async (kind, title, source) => mentionsExactTitle(title, source)
        ? kind === 'task' ? this.findExactTasks!([title])
          : (await this.findByTitle(kind, title)).filter((entry) => entry.status === 'open')
        : [];
      this.findOccurrence = (title, localDay) => this.findDatedMeetings(google, title, localDay);
      const occurrenceCancellations = google.occurrenceCancellations;
      if (occurrenceCancellations) {
        const selected = (before: Entry) => {
          const route = this.googleRoute(before.kind, before.id);
          if (before.kind !== 'meeting' || before.status !== 'open' || route?.google !== google || route.series
            || !before.recurring || !before.scheduledAt || !before.lastEditedAt) return null;
          return { ...before.recurring, id: route.id, start: before.scheduledAt, etag: before.lastEditedAt };
        };
        this.recurringOccurrenceCancellation = {
          find: (title, localDay, lastDay) => this.findGoogleOccurrencesForCancellation(google, title, localDay, lastDay),
          inspect: async (before) => {
            const target = selected(before);
            return target ? googleCall(() => occurrenceCancellations.inspect(target)) : 'unavailable';
          },
          ...(occurrenceCancellations.reviewVersion ? {
            reviewVersion: async (before: Entry, approvedFingerprint?: string) => {
              const target = selected(before);
              return target ? googleCall(() => occurrenceCancellations.reviewVersion!(target, approvedFingerprint)) : null;
            },
          } : {}),
          cancel: async (before) => {
            const target = selected(before);
            if (!target) throw new NotionWorkspaceError('conflict');
            await googleCall(() => occurrenceCancellations.cancel(target));
          },
        };
      }
      this.findGoogleMeetingsForCancellation = (search) => this.findCalendarCancellationCandidates(google, search);
      if (google.listRecurringSeries && google.getRecurringSeries && google.moveRecurringSeries && google.findRecurringSeriesMove) {
        this.findRecurringSeries = async (title) => (await googleCall(() => google.listRecurringSeries!(title)))
          .map((event) => seriesEntry(google.binding, event));
      }
      const tasks = async (showCompleted: boolean) => (await googleTasksWithLists(google, {
        limit: maxTasksPerListForLookup, requireComplete: true, ...(showCompleted ? { showCompleted: true } : {}),
      })).filter((task) => task.status === (showCompleted ? 'completed' : 'needsAction'));
      this.findGoogleTaskTargets = async (title, mode, includeCompleted = false, expand) => {
        const expectedTitle = titleKey(title);
        const titleMatches = (task: GoogleTask) => titleKey(task.title) === expectedTitle;
        const open = await tasks(false);
        const exact = open.filter(titleMatches);
        const openReference = !exact.length && mode === 'reference' ? matchingTaskContexts(title, open) : [];
        let found = exact.length ? exact : openReference;
        let completedReference: typeof open = [];
        if (!exact.length && includeCompleted) {
          const completed = await tasks(true);
          const exactCompleted = completed.filter(titleMatches);
          if (exactCompleted.length) found = exactCompleted;
          else if (!found.length && mode === 'reference') completedReference = matchingTaskContexts(title, completed);
        }
        if (!found.length) found = completedReference;
        if (!found.length && mode === 'reference' && expand) found = await expandedTaskMatches(title, open, expand);
        return found.map((task) => ({ ...taskEntry(google.binding, task),
          ...(mode === 'reference' && found.length > 1 ? { taskListTitle: task.listTitle } : {}) }));
      };
      this.findTaskReference = (reference) => this.findGoogleTaskTargets!(reference, 'reference');
      this.findLegacyTaskTargets = async (title) => {
        const expectedTitle = titleKey(title);
        return (await this.notion?.findByTitle('task', title) ?? [])
          .filter((entry) => entry.kind === 'task' && entry.status === 'open' && titleKey(entry.title) === expectedTitle);
      };
      this.listOpenTasks = async () => {
        const [open, legacy] = await Promise.all([tasks(false), this.notion?.listOpenTasks?.().catch((error: unknown) => {
          // Notion is the legacy store: when it cannot be read, the Google tasks are still offered.
          if (error instanceof NotionWorkspaceError) return [];
          throw error;
        }) ?? []]);
        const seen = new Set<string>();
        return [...open.map((task) => ({ ...taskEntry(google.binding, task), taskListTitle: task.listTitle })),
          ...legacy.filter((entry) => entry.kind === 'task' && entry.status === 'open')]
          .filter((entry) => !seen.has(entry.id) && Boolean(seen.add(entry.id)));
      };
      this.findExactTasks = async (titles) => {
        const names = new Set(titles.map(titleKey));
        const [open, legacy] = await Promise.all([tasks(false), Promise.all(titles.map(this.findLegacyTaskTargets!))]);
        return [...open.filter((task) => names.has(titleKey(task.title))).map((task) => taskEntry(google.binding, task)), ...legacy.flat()];
      };
    }
    if (this.notion?.findUpcomingMeetingsByPerson) {
      this.findUpcomingMeetingsByPerson = this.notion.findUpcomingMeetingsByPerson.bind(this.notion);
    }
  }

  get localTimezone(): string { return this.timezone; }
  get seriesSplits(): Workspace['seriesSplits'] { return this.google?.seriesSplits; }

  destination(input: EntryInput): EntryInput {
    if (input.noteDraft && this.vault) return { ...input, destination: this.google ? `brain:${this.google.binding}` : 'brain' };
    if (!this.google || !viaGoogle(input.kind)) return input;
    const { peopleIds: _peopleIds, ...entry } = input;
    return { ...entry, destination: `google:${this.google.binding}`,
      scheduledAt: entry.kind === 'task' && entry.scheduledAt ? localDate(entry.scheduledAt, this.timezone) : entry.scheduledAt };
  }

  normalizeScheduledAt(entry: Entry, scheduledAt: string): string {
    return entry.storageLabel === 'Google Tasks' ? localDate(scheduledAt, this.timezone) : scheduledAt;
  }

  async searchMemory(search: MemorySearch): Promise<Entry[]> {
    const { alternateQueries, ...base } = search;
    const local = this.vault ? this.searchSavedNotes(this.vault, base, alternateQueries) : [];
    const google = this.google && this.googleAiGrounding && !base.personId ? this.googleMemory(this.google, base) : [];
    const [notes, legacy, remote] = await Promise.all([local, this.notion?.searchMemory?.(base) ?? [], google]);
    // Local notes are source-of-truth for Docs mirrors.
    const boundedRemote = remote.filter((entry) => entry.id.length <= 100).slice(0, 16).map((entry) => ({
      ...entry, title: boundNoteText(entry.title, 180), body: entry.body ? boundNoteText(entry.body, 1500) : null,
    }));
    return [...notes.slice(0, 12), ...boundedRemote, ...legacy].slice(0, 40);
  }

  private async searchSavedNotes(vault: NoteVault, base: MemorySearch, proposed: string[] = []): Promise<Entry[]> {
    const baseWords = words(base.query);
    const baseIds = noteQueryIdentifiers(base.query);
    const used = new Set([baseWords]);
    const alternates = baseWords && base.kinds?.length === 1 && base.kinds[0] === 'note' && !base.personId
      ? proposed.slice(0, 3).filter((query) => {
        const key = words(query);
        if (!key || used.has(key) || noteQueryIdentifiers(query) !== baseIds) return false;
        used.add(key);
        return true;
      }) : [];
    const [primary, ...groups] = await Promise.all([base.query, ...alternates].map((query) =>
      vault.store.search(vault.subject, { ...base, query })));
    const direct = primary ?? [];
    const directIds = new Set(direct.map(({ id }) => id));
    const added = new Map<string, Entry>();
    for (const entries of groups) {
      for (const entry of entries.slice(0, 4)) {
        if (!directIds.has(entry.id) && !added.has(entry.id)) added.set(entry.id, entry);
      }
    }
    // Retain the leading direct results and give translated matches room within the local-note limit.
    return [...direct.slice(0, 8), ...[...added.values()].slice(0, 4), ...direct.slice(8)].map(({ url, ...entry }) => ({
      ...entry, id: `brain:${entry.id}`, ...(this.googleAiGrounding && url ? { url } : {}),
    }));
  }

  async findByTitle(kind: RecordKind, title: string): Promise<Entry[]> {
    if (kind === 'task' && this.findExactTasks) return this.findExactTasks([title]);
    const [legacy, remote] = await Promise.all([
      this.notion?.findByTitle(kind, title) ?? [],
      this.google && viaGoogle(kind) ? this.googleMemory(this.google, { query: title, kinds: [kind] }) : [],
    ]);
    return [...legacy, ...remote].filter((entry) => titleKey(entry.title) === titleKey(title));
  }

  private async findDatedMeetings(google: GoogleWorkspace, title: string, localDay: string): Promise<Entry[]> {
    const midnight = Date.parse(`${localDay}T00:00:00Z`);
    if (!Number.isFinite(midnight) || dateAt(midnight).slice(0, 10) !== localDay) return [];
    // A wider UTC window covers the entire local day even on offset changes.
    // Apply the same title and local-day comparisons to both providers.
    const [events, notion] = await Promise.all([
      googleCall(() => google.listEvents({
        timeMin: dateAt(midnight - day), timeMax: dateAt(midnight + 2 * day), limit: 100, requireComplete: true,
      })),
      this.notion?.findByTitle('meeting', title) ?? [],
    ]);
    const matches = [...events.map((event) => eventEntry(google.binding, event)), ...notion];
    return matches.filter((entry) => entry.kind === 'meeting' && entry.status === 'open' && entry.scheduledAt
      && titleKey(entry.title) === titleKey(title) && localDate(entry.scheduledAt, this.timezone) === localDay);
  }

  private async findCalendarCancellationCandidates(google: GoogleWorkspace,
    { title, excludeWeekly, firstDay, lastDay }: Parameters<NonNullable<Workspace['findGoogleMeetingsForCancellation']>>[0],
  ): Promise<{ entries: Entry[]; blocked: Entry[] }> {
    const range = calendarRange(firstDay, lastDay, this.timezone);
    const required = calendarTitleWords(title);
    if (!required.size) throw new NotionWorkspaceError('rejected');
    const events = await googleCall(() => google.listEvents({
      ...range, limit: 100, requireComplete: true, checkStandaloneCancellation: true,
    }));
    if (new Set(events.map(({ id }) => id)).size !== events.length) throw new NotionWorkspaceError('conflict');
    const entries: Entry[] = [];
    const blocked: Entry[] = [];
    for (const event of events) {
      const startDay = localDate(event.start, this.timezone);
      if (event.status === 'cancelled' || startDay < firstDay || startDay > lastDay) continue;
      const tokens = calendarTitleWords(event.title);
      if (excludeWeekly && (tokens.has('weekly') || event.recurrence?.some((rule) => /^RRULE:(?:[^;]+;)*FREQ=WEEKLY(?:;|$)/iu.test(rule)))) continue;
      if ([...required].every((token) => tokens.has(token))) {
        (event.standaloneCancellationEligible ? entries : blocked).push(eventEntry(google.binding, event));
      }
    }
    return { entries, blocked };
  }

  private async findGoogleOccurrencesForCancellation(google: GoogleWorkspace, title: string, firstDay: string,
    lastDay = firstDay): Promise<Entry[]> {
    const range = calendarRange(firstDay, lastDay, this.timezone);
    const events = await googleCall(() => google.listEvents({ ...range, limit: 100, requireComplete: true }));
    if (new Set(events.map(({ id }) => id)).size !== events.length) throw new NotionWorkspaceError('conflict');
    const match = titleKey(title);
    return events.filter((event) => {
      if (event.status === 'cancelled' || titleKey(event.title) !== match) return false;
      const startDay = localDate(event.start, this.timezone);
      return startDay >= firstDay && startDay <= lastDay;
    }).map((event) => eventEntry(google.binding, event));
  }

  async findByAction(kind: RecordKind, actionId: string, input?: EntryInput): Promise<Entry | null> {
    if (input?.destination?.startsWith('brain')) {
      const vault = this.requireVault();
      const note = await vault.store.findByOperation(vault.subject, actionId);
      return note?.status === 'open' ? this.finishNote(note, input) : null;
    }
    if (input?.destination?.startsWith('google:')) {
      const google = this.requireGoogle(input.destination.slice(7));
      if (kind === 'meeting') {
        const event = await googleCall(() => google.findEventByOperation(actionId));
        return event ? eventEntry(google.binding, event) : null;
      }
      const task = await googleCall(() => google.findTaskByOperation(actionId));
      return task ? taskEntry(google.binding, task) : null;
    }
    return this.notion?.findByAction(kind, actionId) ?? null;
  }

  async verifyNoteWorkCreate(input: EntryInput, operationId: string): Promise<Entry | null> {
    if (!input.destination?.startsWith('google:') || !input.scheduledAt || input.body !== null || !viaGoogle(input.kind)) return null;
    if (input.kind === 'task') {
      const google = this.requireGoogle(input.destination.slice(7));
      const task = await googleCall(() => google.findTaskByOperation(operationId));
      return task?.status === 'needsAction' && task.title === input.title && task.due === input.scheduledAt && !task.notes && task.etag
        ? taskEntry(google.binding, task) : null;
    }
    return this.verifyPrivateCalendarCreate(input, operationId);
  }

  async verifyCalendarScheduleCreate(input: EntryInput, operationId: string): Promise<Entry | null> {
    if (!input.calendarSchedule) return null;
    const verified = await this.verifyPrivateCalendarCreate(input, operationId);
    return verified ? { ...verified, durationMinutes: input.durationMinutes, calendarSchedule: true } : null;
  }

  private async verifyPrivateCalendarCreate(input: EntryInput, operationId: string): Promise<Entry | null> {
    const { durationMinutes } = input;
    if (input.kind !== 'meeting' || !input.destination?.startsWith('google:') || !input.scheduledAt || !input.privateEvent
      || !durationMinutes || !Number.isSafeInteger(durationMinutes) || durationMinutes < 1) return null;
    const google = this.requireGoogle(input.destination.slice(7));
    const interval = meetingInterval(input.scheduledAt, durationMinutes * 60_000);
    const event = await googleCall(() => google.findEventByOperation(operationId, {
      requirePrivateUninvited: true, requireRemindersDisabled: true,
    }));
    return event?.status === 'confirmed' && event.title === input.title && event.visibility === 'private'
      && (event.description || null) === input.body
      && event.etag && Date.parse(event.start) === Date.parse(interval.start) && Date.parse(event.end) === Date.parse(interval.end)
      ? eventEntry(google.binding, event) : null;
  }

  async checkMeetingTime(change: MeetingTimeChange): Promise<MeetingTimeCheck> {
    let google: GoogleWorkspace;
    let interval: ReturnType<typeof meetingInterval>;
    let excluded: GoogleBusyExclusion | readonly GoogleBusyExclusion[] | undefined;
    try {
      if ('input' in change) {
        const { input } = change;
        if (input.kind !== 'meeting' || !input.scheduledAt || !input.destination?.startsWith('google:')) return 'unavailable';
        google = this.requireGoogle(input.destination.slice(7));
        interval = meetingInterval(input.scheduledAt, (input.durationMinutes ?? defaultMeetingMinutes) * 60_000);
        if (change.coScheduled?.length) {
          if (!input.privateEvent || !input.calendarSchedule || !input.durationMinutes) return 'conflict';
          const siblings: GoogleBusyExclusion[] = [];
          for (const sibling of change.coScheduled) {
            const route = this.googleRoute(sibling.kind, sibling.id);
            if (!route || route.google !== google || route.series || sibling.recurring || sibling.status !== 'open' || !sibling.calendarSchedule
              || !sibling.lastEditedAt || !sibling.scheduledAt || sibling.durationMinutes !== input.durationMinutes
              || Date.parse(sibling.scheduledAt) !== Date.parse(interval.start)) return 'conflict';
            siblings.push({ id: route.id, etag: sibling.lastEditedAt });
          }
          excluded = siblings;
        }
      } else {
        const { before, scheduledAt } = change;
        const route = this.googleRoute(before.kind, before.id);
        if (!route?.google || !before.lastEditedAt) return 'conflict';
        if (before.kind !== 'meeting' || route.series || !route.google.readPrimaryBusy) return 'unavailable';
        google = route.google;
        const current = await google.getEvent(route.id);
        if (!current || current.id !== route.id || current.status === 'cancelled' || current.etag !== before.lastEditedAt) return 'conflict';
        if (!current.start.includes('T') || !current.end.includes('T')) return 'unavailable';
        interval = meetingInterval(scheduledAt, Date.parse(current.end) - Date.parse(current.start));
        excluded = { id: current.id, etag: before.lastEditedAt };
      }
      if (!google.readPrimaryBusy) return 'unavailable';
      const busy = await google.readPrimaryBusy(interval.start, interval.end, excluded);
      return busy.length === 0 ? 'available' : 'busy';
    } catch (error) {
      if (error instanceof GoogleApiError) {
        if ('input' in change && change.input.calendarSchedule && error.reason === 'unlinked') return 'unlinked';
        return error.reason === 'stale' || error.reason === 'unlinked' ? 'conflict' : 'unavailable';
      }
      if (error instanceof NotionWorkspaceError) return error.code === 'conflict' ? 'conflict' : 'unavailable';
      throw error;
    }
  }

  async create(input: EntryInput, actionId: string): Promise<Entry> {
    if ((input.calendarSchedule && !input.privateEvent) || (input.privateEvent && (input.kind !== 'meeting' || !input.scheduledAt
      || !input.destination?.startsWith('google:') || (input.body !== null && !input.calendarSchedule)
      || !input.durationMinutes || !Number.isInteger(input.durationMinutes) || input.durationMinutes < 1))) {
      throw new NotionWorkspaceError('rejected');
    }
    if (input.destination?.startsWith('brain') && input.noteDraft) {
      const vault = this.requireVault();
      try {
        const note = await vault.store.create(vault.subject, actionId, input.noteDraft, undefined, input.noteCaptureSourceKey);
        return this.finishNote(note, input);
      } catch (error) {
        if (error instanceof SecondBrainForgottenError) throw new NotionWorkspaceError('rejected');
        throw error;
      }
    }
    if (input.destination?.startsWith('google:')) {
      const google = this.requireGoogle(input.destination.slice(7));
      if (input.kind === 'meeting' && input.scheduledAt) {
        const interval = meetingInterval(input.scheduledAt, (input.durationMinutes ?? defaultMeetingMinutes) * 60_000);
        const event = await googleCall(() => google.createEvent({ title: input.title, ...interval, timeZone: this.timezone,
          ...(input.privateEvent ? { visibility: 'private' as const, disableReminders: true as const } : {}),
          ...(input.body ? { description: input.body } : {}),
          ...(input.location && !input.privateEvent ? { location: input.location } : {}) }, actionId));
        return eventEntry(google.binding, event);
      }
      if (input.kind === 'task') {
        const task = await googleCall(() => google.createTask({ title: input.title, due: input.scheduledAt, notes: input.body }, undefined, actionId));
        return taskEntry(google.binding, task);
      }
    }
    if (!this.notion) throw new NotionWorkspaceError('rejected');
    return this.notion.create(input, actionId);
  }

  async get(kind: RecordKind, id: string): Promise<Entry | null> {
    if (id.startsWith('brain:')) {
      if (kind !== 'note' || !this.vault) return null;
      const note = await this.vault.store.get(this.vault.subject, id.slice(6));
      return note?.status === 'open' ? noteEntry(note) : null;
    }
    const route = this.googleRoute(kind, id);
    if (!route) return this.notion?.get(kind, id) ?? null;
    if (!route.google) return null;
    if (kind === 'meeting') {
      if (route.series) {
        const event = await googleCall(() => route.google!.getRecurringSeries?.(route.id) ?? Promise.resolve(null));
        return event ? seriesEntry(route.google.binding, event) : null;
      }
      const event = await googleCall(() => route.google!.getEvent(route.id));
      return event?.status !== 'cancelled' && event ? eventEntry(route.google.binding, event) : null;
    }
    const task = await googleCall(() => route.google!.getTask(route.id, route.listId));
    return task ? taskEntry(route.google.binding, task) : null;
  }

  async findRecurringSeriesMove(entry: Entry, start: string, operationId: string): Promise<Entry | null> {
    const route = this.googleRoute('meeting', entry.id);
    if (!entry.series || !route?.series || !route.google?.findRecurringSeriesMove) return null;
    const { google, id } = route;
    const found = await googleCall(() => google.findRecurringSeriesMove!(id, start, operationId));
    return found ? seriesEntry(google.binding, found) : null;
  }

  async update(entry: Entry, changes: EntryChanges, operationId?: string): Promise<Entry> {
    const route = this.googleRoute(entry.kind, entry.id);
    if (!route) {
      if (!this.notion || entry.id.startsWith('brain:')) throw new NotionWorkspaceError('rejected');
      return this.notion.update(entry, changes);
    }
    if (!route.google) throw new NotionWorkspaceError('conflict');
    const { google, id, listId } = route;
    if (route.series) {
      const { scheduledAt } = changes;
      if (!entry.series || !entry.lastEditedAt || !scheduledAt || !operationId || !google.moveRecurringSeries
        || Object.keys(changes).some((key) => key !== 'scheduledAt')) throw new NotionWorkspaceError('rejected');
      const updated = await googleCall(() => google.moveRecurringSeries!(id, scheduledAt, entry.lastEditedAt!, operationId));
      return seriesEntry(google.binding, updated);
    }
    if (entry.kind === 'task') {
      const task = await googleCall(() => google.updateTask(id, {
        ...(changes.title !== undefined ? { title: changes.title } : {}),
        ...(changes.body !== undefined ? { notes: changes.body } : {}),
        ...(changes.scheduledAt !== undefined ? { due: changes.scheduledAt ? localDate(changes.scheduledAt, this.timezone) : null } : {}),
        ...(changes.status !== undefined ? { status: changes.status === 'done' ? 'completed' : 'needsAction' } : {}),
      }, listId, entry.lastEditedAt));
      return taskEntry(google.binding, task);
    }
    const time = changes.scheduledAt;
    let dates: { start: string; end: string } | undefined;
    if (time !== undefined) {
      const current = await googleCall(() => google.getEvent(id));
      if (!time || !current || !current.start.includes('T') || !current.end.includes('T')) throw new NotionWorkspaceError('rejected');
      if (current.etag !== entry.lastEditedAt) throw new NotionWorkspaceError('conflict');
      dates = meetingInterval(time, Date.parse(current.end) - Date.parse(current.start));
    }
    const event = await googleCall(() => google.updateEvent(id, {
      ...dates,
      ...(changes.title !== undefined ? { title: changes.title } : {}),
      ...(changes.body !== undefined ? { description: changes.body ?? '' } : {}),
      ...(changes.status !== undefined ? { status: changes.status === 'cancelled' ? 'cancelled' : 'confirmed' } : {}),
    }, entry.lastEditedAt, entry.recurring));
    return eventEntry(google.binding, event);
  }

  async archive(entry: Entry): Promise<void> {
    if (entry.id.startsWith('brain:')) {
      const vault = this.requireVault();
      const note = await vault.store.get(vault.subject, entry.id.slice(6));
      if (!note || note.lastEditedAt !== entry.lastEditedAt) throw new NotionWorkspaceError('conflict');
      if (note.documentId) {
        if (!note.documentBinding) throw new NotionWorkspaceError('conflict');
        const google = this.requireGoogle(note.documentBinding);
        const document = await googleCall(() => google.getNote(note.documentId!));
        if (document && (document.title !== note.title || document.body === undefined
          || noteBodyHash(document.body) !== noteBodyHash(note.body))) {
          throw new NotionWorkspaceError('conflict');
        }
        if (document) await googleCall(() => google.deleteNote(document.id));
      }
      const updated = await vault.store.update(vault.subject, note.id, { status: 'cancelled' }, entry.lastEditedAt).catch((error: unknown) => {
        if (error instanceof SecondBrainConflictError) throw new NotionWorkspaceError('conflict');
        throw error;
      });
      if (!updated) throw new NotionWorkspaceError('conflict');
      return;
    }
    const route = this.googleRoute(entry.kind, entry.id);
    if (!route) {
      if (!this.notion) throw new NotionWorkspaceError('rejected');
      await this.notion.archive(entry);
      return;
    }
    if (!route.google) throw new NotionWorkspaceError('conflict');
    if (route.series) throw new NotionWorkspaceError('rejected');
    const { google, id, listId } = route;
    await googleCall(() => entry.kind === 'meeting' ? google.deleteEvent(id, entry.lastEditedAt)
      : google.deleteTask(id, listId, entry.lastEditedAt));
  }

  async query(query: Query): Promise<Entry[]> {
    const [legacy, remote] = await Promise.all([this.notion?.query(query) ?? [], this.google ? this.googleQuery(this.google, query) : []]);
    const result = [...remote, ...legacy].filter((entry) => entry.status === 'open')
      .sort((left, right) => Date.parse(left.scheduledAt ?? '') - Date.parse(right.scheduledAt ?? ''));
    return query.query === 'last-meeting' ? result.slice(-1) : result;
  }

  private async googleQuery(google: GoogleWorkspace, query: Query): Promise<Entry[]> {
    if (query.query === 'agenda') {
      // “What do I have today?” covers both Calendar and the open Google Tasks due in that range.
      // Tasks are a supplement: a Tasks failure must not hide the Calendar answer.
      const from = localDate(query.start, this.timezone);
      const through = localDate(new Date(Date.parse(query.end) - 1).toISOString(), this.timezone);
      const [events, groups] = await Promise.all([
        googleCall(() => google.listEvents({ timeMin: query.start, timeMax: query.end, limit: 40 })),
        typeof google.listTaskLists === 'function' && typeof google.listTasks === 'function'
          ? listGoogleTaskGroups(google, { limit: maxTasksPerListForLookup }).catch((error: unknown) => {
            if (error instanceof GoogleApiError) return [];
            throw error;
          }) : [],
      ]);
      const due = groups.flatMap(({ tasks }) => tasks.filter((task) => task.status === 'needsAction' && task.due
        && task.due >= from && task.due <= through).map((task) => taskEntry(google.binding, task)));
      return [...events.map((event) => eventEntry(google.binding, event)), ...due];
    }
    if (query.query === 'overdue') {
      const groups = await googleCall(() => listGoogleTaskGroups(google, { limit: maxTasksPerListForLookup }));
      const cutoff = localDate(query.before, this.timezone);
      return groups.flatMap(({ tasks }) => tasks.filter((task) => task.status === 'needsAction' && task.due && task.due < cutoff)
        .map((task) => taskEntry(google.binding, task)));
    }
    const events = await googleCall(() => google.listEvents({ timeMin: dateAt(Date.parse(query.before) - 365 * day),
      timeMax: query.before, query: query.title, limit: 100 }));
    return events.filter((event) => Date.parse(event.start) < Date.parse(query.before) && titleKey(event.title) === titleKey(query.title))
      .map((event) => eventEntry(google.binding, event));
  }

  private async googleMemory(google: GoogleWorkspace, search: MemorySearch): Promise<Entry[]> {
    const include = (kind: RecordKind) => !search.kinds || search.kinds.includes(kind);
    const needle = words(search.query);
    const matches = (title: string, body?: string) => !needle || words(title + ' ' + (body ?? '')).includes(needle);
    const [events, tasks] = await Promise.all([
      include('meeting') ? googleCall(() => google.listEvents({
        timeMin: search.start ?? dateAt(this.now - 90 * day), timeMax: search.end ?? dateAt(this.now + 365 * day),
        ...(search.query ? { query: search.query } : {}), limit: 50,
      })) : [],
      include('task') ? googleTasksWithLists(google, { limit: 100 }) : [],
    ]);
    const firstDay = search.start ? localDate(search.start, this.timezone) : undefined;
    const lastDay = search.end ? localDate(search.end, this.timezone) : undefined;
    const dated = tasks.filter(({ due }) => (!firstDay || Boolean(due && due >= firstDay))
      && (!lastDay || Boolean(due && due < lastDay)));
    const relevantTasks = needle ? matchingTaskContexts(search.query, dated, 'search') : dated;
    return [...events.filter((event) => matches(event.title, event.description)).map((event) => eventEntry(google.binding, event)),
      ...relevantTasks.map((task) => taskEntry(google.binding, task))];
  }

  private googleRoute(kind: RecordKind, scopedId: string): { google?: GoogleWorkspace; id: string; listId?: string; series?: boolean } | null {
    const match = /^(gcal|gseries|gtask):([^:]+):(.+)$/u.exec(scopedId);
    if (!match) return null;
    const containsTask = match[1] === 'gtask';
    const google = kind === (containsTask ? 'task' : 'meeting') && this.google?.binding === match[2] ? this.google : undefined;
    const scopedTask = containsTask ? /^([^:]+):([^:]+)$/u.exec(match[3]!) : null;
    return scopedTask ? { google, listId: scopedTask[1]!, id: scopedTask[2]! }
      : { google, id: match[3]!, ...(match[1] === 'gseries' ? { series: true } : {}) };
  }

  private requireGoogle(binding: string): GoogleWorkspace {
    if (!this.google || this.google.binding !== binding) throw new NotionWorkspaceError('conflict');
    return this.google;
  }

  private requireVault(): NoteVault {
    if (!this.vault) throw new NotionWorkspaceError('rejected');
    return this.vault;
  }

  private async finishNote(note: SecondBrainNote, input: EntryInput): Promise<Entry> {
    const expectedBinding = input.destination?.split(':')[1];
    if (!expectedBinding || note.documentId) return noteEntry(note);
    if (this.google?.binding !== expectedBinding) return noteEntry(note, true);
    try { return noteEntry(await mirrorNote(this.requireVault(), this.google!, note)); }
    catch (error) {
      if (error instanceof JobLeaseLostError) throw error;
      return noteEntry(note, true);
    }
  }
}
