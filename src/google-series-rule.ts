import { z } from 'zod';

const weekdays = new Set(['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']);
const cutoffDateTime = z.iso.datetime({ offset: true });

function parseSimpleSeriesRule(recurrence: readonly string[], anchorDay?: string): Map<string, string> | null {
  const [rule] = recurrence;
  if (recurrence.length !== 1 || !rule?.startsWith('RRULE:')) return null;
  const fields = new Map<string, string>();
  for (const part of rule.slice('RRULE:'.length).split(';')) {
    const match = /^([A-Z]+)=([A-Z0-9,]+)$/u.exec(part);
    if (!match || fields.has(match[1]!)) return null;
    fields.set(match[1]!, match[2]!);
  }
  const frequency = fields.get('FREQ');
  if (frequency !== 'DAILY' && frequency !== 'WEEKLY') return null;
  for (const [key, value] of fields) {
    if (key === 'FREQ') continue;
    if ((key === 'COUNT' || key === 'INTERVAL') && /^[1-9]\d{0,8}$/u.test(value)) continue;
    if (key === 'WKST' && weekdays.has(value)) continue;
    if (key === 'BYDAY' && frequency === 'WEEKLY') {
      const days = value.split(',');
      if (new Set(days).size === days.length && days.every((day) => weekdays.has(day))
        && (anchorDay === undefined || days.includes(anchorDay))) continue;
    }
    return null;
  }
  return fields;
}

export function simpleSeriesRule(recurrence: readonly string[], anchorDay?: string): boolean {
  return parseSimpleSeriesRule(recurrence, anchorDay) !== null;
}

function formatRule(fields: ReadonlyMap<string, string>): string[] {
  return ['RRULE:' + [...fields].map(([key, value]) => `${key}=${value}`).join(';')];
}

export function splitSeriesRule(recurrence: readonly string[], beforeCount: number, cutoffInstant: string):
  { original: string[]; future: string[] } | null {
  if (!Number.isSafeInteger(beforeCount) || beforeCount < 1 || !cutoffDateTime.safeParse(cutoffInstant).success) return null;
  const cutoff = Date.parse(cutoffInstant);
  const fields = parseSimpleSeriesRule(recurrence);
  if (!Number.isFinite(cutoff) || !fields) return null;

  // COUNT includes DTSTART and the confirmed split occurrence starts the successor.
  const count = fields.get('COUNT');
  if (count !== undefined) {
    const remaining = Number(count) - beforeCount;
    if (remaining < 1) return null;
    fields.set('COUNT', String(beforeCount));
    const original = formatRule(fields);
    fields.set('COUNT', String(remaining));
    return { original, future: formatRule(fields) };
  }

  // UNTIL is inclusive in iCalendar. Use the largest whole UTC second before the cutoff.
  const until = new Date((Math.ceil(cutoff / 1_000) - 1) * 1_000).toISOString();
  if (!/^\d{4}-/u.test(until)) return null;
  fields.set('UNTIL', until.replace(/[-:]/gu, '').replace('.000Z', 'Z'));
  return { original: formatRule(fields), future: [...recurrence] };
}
