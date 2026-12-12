import type { GroupDigestStore } from './group-digest-store.js';
import { neutralizeMentions, summarizeMessages, type GroupSummarizer } from './group-digest-summary.js';
import { localClock, localMinute } from './reminders.js';

export const dailyDigestTime = '21:00';
export const defaultDigestTimezone = 'Asia/Almaty';

export interface DailyDigestDeps {
  store: GroupDigestStore;
  summarizer?: GroupSummarizer;
  now: Date;
  /** Pilot access of the owner. A group whose owner lost access gets no digest. */
  ownerAllowed(ownerId: string): Promise<boolean>;
  timezoneOf(ownerId: string): Promise<string | undefined>;
  sendPrivate(ownerId: string, text: string): Promise<void>;
  time?: string;
}

function localParts(timezone: string, now: Date): { date: string; time: string } {
  const [date = '', time = ''] = localMinute(localClock(timezone), now.getTime()).split('T');
  return { date, time };
}

/**
 * Sends each owner a private digest of every active group once per local day after 21:00.
 * The day is claimed in the database before sending, so a restart cannot send it twice.
 */
export async function dispatchDailyDigests(deps: DailyDigestDeps): Promise<{ sent: number; failed: number }> {
  let sent = 0;
  let failed = 0;
  for (const group of await deps.store.activeGroups()) {
    let timezone = await deps.timezoneOf(group.ownerId).catch(() => undefined) ?? defaultDigestTimezone;
    let local: { date: string; time: string };
    try {
      local = localParts(timezone, deps.now);
    } catch {
      timezone = defaultDigestTimezone;
      local = localParts(timezone, deps.now);
    }
    if (local.time < (deps.time ?? dailyDigestTime)) continue;
    if (!await deps.ownerAllowed(group.ownerId)) continue;
    const claim = await deps.store.claimDaily(group.chatKey, local.date, deps.now);
    if (!claim) continue;
    try {
      if (!deps.summarizer) throw new Error('No summarizer configured');
      const result = await summarizeMessages(deps.summarizer, await deps.store.recentByKey(group.chatKey, deps.now));
      if (result.kind === 'ok') {
        const title = neutralizeMentions(group.title.replace(/\s+/gu, ' ').trim().slice(0, 60)) || 'группа';
        await deps.sendPrivate(group.ownerId, `Сводка за сутки · ${title}\n\n${result.text}`.slice(0, 4096));
        sent += 1;
      }
    } catch {
      await deps.store.releaseDaily(group.chatKey, claim.previousDay);
      failed += 1;
    }
  }
  return { sent, failed };
}
