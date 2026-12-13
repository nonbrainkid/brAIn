import type { JournalAction } from './action-journal.js';
import type { ConversationTurn, Entry } from './agent-contracts.js';
import { mentionsExactTitle } from './assistant-workspace.js';

interface MeetingClock { hour: number; minute: number }

const time = '([01]\\d|2[0-3]):([0-5]\\d)';
const move = new RegExp(
  '^(?:(?:please\\s+)?(?:move|reschedule)\\s+it\\s+to|(?:перенеси|передвинь|сдвинь)\\s+(?:е[её]|его)\\s+на)\\s+' + time + '[.!]?$',
  'iu',
);
const moveKazakh = new RegExp('^оны\\s+(?:сағат\\s+)?' + time + '-(?:ға|ге|қа|ке)\\s+(?:ауыстыр|жылжыт)[.!]?$', 'iu');
const timedInstant = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/u;
const recentWindow = 10 * 60_000;
const day = 86_400_000;

export function parseGoogleMeetingFollowup(text: string): MeetingClock | null {
  const command = text.trim();
  if (command.length > 100 || /[\r\n]/u.test(command)) return null;
  const match = move.exec(command) ?? moveKazakh.exec(command);
  return match ? { hour: Number(match[1]), minute: Number(match[2]) } : null;
}

function localMinute(clock: Intl.DateTimeFormat, instant: number): string {
  const parts = Object.fromEntries(clock.formatToParts(instant).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

export function googleFollowupTarget(time: MeetingClock, latest: JournalAction | undefined, previousUser: ConversationTurn | undefined,
  receivedAt: string, timezone: string): { before: Entry; scheduledAt: string } | null {
  if (!Number.isInteger(time.hour) || time.hour < 0 || time.hour > 23
    || !Number.isInteger(time.minute) || time.minute < 0 || time.minute > 59) return null;
  if (!latest || latest.approval !== 'accepted' || latest.mutations.length !== 1 || latest.results.length !== 1
    || previousUser?.role !== 'user') return null;

  const result = latest.results[0];
  const before = result?.after;
  if (result?.stage !== 'applied' || before?.status !== 'open' || before.kind !== 'meeting'
    || !/^gcal:[^:]+:.+$/u.test(before.id) || !before.scheduledAt || !timedInstant.test(before.scheduledAt)
    || !mentionsExactTitle(before.title, previousUser.text)) return null;

  const now = Date.parse(receivedAt);
  const lastRequest = Date.parse(previousUser.receivedAt);
  const previousStart = Date.parse(before.scheduledAt);
  if (!Number.isFinite(lastRequest) || !Number.isFinite(now) || !(previousStart >= now) || lastRequest > now
    || now - lastRequest > recentWindow || lastRequest !== Date.parse(latest.requestReceivedAt ?? '')) return null;

  try {
    const clock = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone, calendar: 'iso8601', numberingSystem: 'latn', hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    });
    const pad = (value: number) => String(value).padStart(2, '0');
    const local = localMinute(clock, previousStart).slice(0, 10) + 'T' + pad(time.hour) + ':' + pad(time.minute);
    const nominal = Date.parse(local + ':00Z');
    // Probe offsets from both sides of a possible transition. A gap has no exact
    // match. A repeated wall time has two, so a clock alone cannot choose it.
    const instants = new Set([-day, 0, day].map((delta) => {
      const sample = nominal + delta;
      const offset = Date.parse(localMinute(clock, sample) + ':00Z') - sample;
      return nominal - offset;
    }).filter((instant) => localMinute(clock, instant) === local));
    const [scheduled] = instants;
    if (instants.size !== 1 || scheduled === undefined || scheduled < now) return null;
    return { before, scheduledAt: new Date(scheduled).toISOString() };
  } catch {
    return null;
  }
}
