import type { ChannelEvent } from './channels.js';
import { demoEndLabel, isDemoOpen, type DemoGuestUsage, type DemoLimits, type DemoWindow } from './demo-access.js';
import type { SubscriptionAccess } from './subscriptions.js';

const commandPattern = /^\/(access_add|access_remove|access_status|access_list)(?:@[\w_]+)?(?:\s+(\S.*))?$/u;
const telegramId = /^[1-9]\d{0,19}$/u;
const listLimit = 150;

export interface OwnerAccessOptions {
  /** Numeric Telegram ID of the owner. Null disables the commands. */
  ownerId: string | null;
  accountId: string;
  subscriptions: SubscriptionAccess;
  bootstrap: Iterable<string>;
  usage?: DemoGuestUsage;
  limits: DemoLimits;
  now?: () => Date;
  /** Called before every write so a lost job lease stops the change. */
  checkLease?: () => Promise<void>;
  log?: (message: string) => void;
}

/**
 * Whitelist commands for the owner. Returns null for everyone else so the message takes the normal path
 * and the commands stay invisible. The owner is matched by the numeric sender ID only, never by username,
 * and only in the owner's own private chat.
 */
export async function ownerAccessCommand(event: ChannelEvent, options: OwnerAccessOptions): Promise<{ text: string } | null> {
  const { ownerId } = options;
  if (!ownerId || event.provider !== 'telegram' || event.provenance !== 'direct' || event.input.kind !== 'text'
    || event.senderId !== ownerId || event.chatId !== event.senderId) return null;
  const match = commandPattern.exec(event.input.text.trim());
  if (!match) return null;
  const [, name, argument] = match;
  const { subscriptions, accountId } = options;
  const log = options.log ?? ((message: string) => console.log(message));

  if (name === 'access_list') {
    if (argument) return { text: 'Use /access_list without arguments.' };
    return { text: await accessList(options) };
  }
  if (!argument || !telegramId.test(argument)) {
    return { text: `Use /${name} <Telegram ID>. The ID is a number such as 100000001.` };
  }
  const identity = { provider: 'telegram' as const, accountId, senderId: argument };
  if (name === 'access_status') {
    const tier = await subscriptions.tier(identity);
    return { text: tier === 'member' ? 'Member: access is active.'
      : tier === 'guest' ? 'Not a member. Right now they can use the demo as a guest.' : 'No access.' };
  }
  if (name === 'access_remove' && argument === ownerId) return { text: 'The owner cannot be removed.' };
  await options.checkLease?.();
  const grant = name === 'access_add';
  await subscriptions.set(identity, grant);
  log(`Telegram access changed by the owner: ${grant ? 'granted' : 'revoked'}`);
  return { text: grant ? 'Done: permanent member access granted.' : 'Done: access removed.' };
}

async function accessList(options: OwnerAccessOptions): Promise<string> {
  const { accountId, subscriptions } = options;
  const members = (await subscriptions.activeSenders('telegram', accountId, options.bootstrap)).sort((a, b) => a.localeCompare(b));
  const shown = members.slice(0, listLimit);
  const lines = [`Members: ${members.length}`, ...shown, ...(members.length > shown.length ? [`… and ${members.length - shown.length} more`] : [])];
  const window = subscriptions.demo;
  if (window) lines.push('', await demoStatus(window, options));
  return lines.join('\n');
}

async function demoStatus(window: DemoWindow, options: OwnerAccessOptions): Promise<string> {
  const open = isDemoOpen(window, (options.now ?? (() => new Date()))());
  const usage = await options.usage?.summary(window) ?? { guests: 0, requests: 0 };
  return [`Demo window: ${open ? 'open' : 'closed'}`,
    `${open ? 'Ends' : 'Ended'}: ${demoEndLabel(window, 'en')} (Asia/Almaty)`,
    `Guests: ${usage.guests}`,
    `Guest requests: ${usage.requests} / ${options.limits.total}`].join('\n');
}
