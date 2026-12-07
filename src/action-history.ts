import type { JournalAction } from './action-journal.js';
import type { ChannelEvent } from './channels.js';

export function isActionHistoryCommand(event: ChannelEvent): boolean {
  if (event.provenance !== 'direct' || event.input.kind !== 'text') return false;
  const command = event.input.text.trim();
  return event.provider === 'telegram' ? /^\/history(?:@[\w_]+)?$/u.test(command) : command === '/history';
}

export function formatActionHistory(actions: readonly JournalAction[]): string {
  const lines = actions.flatMap((action) => action.mutations.map((mutation, index) => {
    const record = mutation.kind === 'create' ? mutation.input : mutation.before;
    const stage = action.results[index]?.stage;
    const state = action.approval === 'declined' ? 'Declined' : action.approval === 'pending' ? 'Awaiting approval'
      : stage === 'applied' ? 'Done' : stage === 'undone' ? 'Undone' : stage === 'prepared' ? 'Queued'
        : stage === 'conflict' || stage === 'rejected' ? 'Skipped' : 'Unverified';
    const kind = mutation.kind === 'create' ? 'Added' : mutation.changes.status === 'cancelled' ? 'Cancelled'
      : mutation.changes.status === 'done' ? 'Completed' : 'Updated';
    const scope = mutation.kind === 'change' && mutation.split ? ' · This and following'
      : mutation.kind === 'change' && mutation.before.series ? ' · Entire series' : '';
    return `• ${state} · ${kind} · ${record.title.replace(/[\r\n]+/g, ' ')}${scope}`;
  })).slice(0, 10);
  return lines.length ? `Last 24 hours\n${lines.join('\n')}` : 'No recent Notion actions.';
}
