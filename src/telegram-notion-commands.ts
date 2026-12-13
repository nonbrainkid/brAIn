import type { ChannelEvent } from './channels.js';
import { NotionOAuthError, type NotionConnectionIdentity, type NotionOnboarding } from './notion-oauth.js';
import { safeReplyUrl, type ReplyLink } from './reply-links.js';
import type { TelegramButton } from './telegram.js';

interface NotionReply { text: string; buttons?: TelegramButton[]; links?: ReplyLink[] }
interface NotionCommandOptions {
  accountId: string;
  onboarding?: Pick<NotionOnboarding, 'begin' | 'confirm'>;
  manuallyLinked(senderId: string): boolean;
  manualSources(): readonly string[];
  isActive(identity: NotionConnectionIdentity): Promise<boolean>;
  checkLease(): Promise<void>;
  connected(identity: NotionConnectionIdentity): Promise<string | undefined>;
}

export function notionConfirmationReply(code: string): NotionReply {
  return {
    text: `Notion authorization is ready. Tap the button to finish connecting within the original 10-minute window.\nIf needed, send /connect ${code}`,
    buttons: [{ text: 'Подтвердить Notion', data: `nc:${code}` }],
  };
}

// Kept separate from the executable worker so authorization routing can be tested without starting services.
export async function telegramNotionCommand(event: ChannelEvent, options: NotionCommandOptions): Promise<NotionReply | null> {
  const command = event.input.kind === 'text' ? /^\/connect(?:@[\w_]+)?(?:\s+(\S+))?$/u.exec(event.input.text.trim()) : null;
  const callback = event.input.kind === 'decision' && event.input.data.startsWith('nc:') ? event.input.data.slice(3) : undefined;
  if (!command && callback === undefined) return null;
  if (event.provider !== 'telegram' || event.accountId !== options.accountId || event.provenance !== 'direct'
    || !/^[1-9]\d{0,19}$/u.test(event.senderId) || event.chatId !== event.senderId) {
    return { text: 'That Notion request is not available in this chat.' };
  }
  if (options.manuallyLinked(event.senderId)) return { text: 'Your Notion workspace already has an operator-managed connection.' };
  if (!options.onboarding) return { text: 'Notion self-serve setup is unavailable. Ask the owner to enable it.' };
  const identity = { accountId: event.accountId, senderId: event.senderId };
  if (!await options.isActive(identity)) return { text: 'Your brAIn access is inactive.' };
  const code = callback ?? command?.[1];
  if (code !== undefined) {
    try {
      await options.checkLease();
      await options.onboarding.confirm(identity, code, options.manualSources());
      await options.checkLease();
      const timezone = await options.connected(identity);
      return { text: `Notion connected. Time zone: ${timezone ?? 'Asia/Almaty'}. Send /settings to change preferences or start with a text or voice note.` };
    } catch (error) {
      if (!(error instanceof NotionOAuthError)) throw error;
      return { text: error.reason === 'overlap' ? 'That workspace is already bound to another account. Send /connect for a separate copy.'
        : 'That confirmation is invalid, expired or already used. Send /connect to check your connection or resume setup.' };
    }
  }
  await options.checkLease();
  const result = await options.onboarding.begin(identity);
  switch (result.kind) {
    case 'connected': return { text: 'Notion is already connected. Send /settings to view preferences. To connect a different workspace, send /disconnect first, then /connect.' };
    case 'exchanging': return { text: 'Notion authorization is still being processed. Wait for the confirmation button, then send /connect again if needed.' };
    case 'awaiting_confirmation': return result.confirmationCode ? notionConfirmationReply(result.confirmationCode)
      : { text: 'Notion authorization is ready. Send the /connect command from the authorization page before it expires. To restart setup, send /disconnect, then /connect.' };
    case 'authorize': {
      const sentences = [
        'Choose the brAIn template. brAIn reads the connected Meetings, Tasks, Notes and People databases and changes supported records when you ask.',
        'Send /disconnect to unlink this chat. To revoke the Notion grant, remove the integration from Notion settings.',
        'Return here after authorizing and tap “Подтвердить Notion”. The authorization page also shows a fallback command.',
    ].join('\n\n');
      // The authorize link is a short tappable label that may only point at Notion's authorize endpoint.
      const label = 'Connect Notion';
      const url = safeReplyUrl(result.url, 'notion-oauth');
      return url ? { text: `${sentences}\n\n${label}`, links: [{ offset: sentences.length + 2, length: label.length, url, policy: 'notion-oauth' }] }
        : { text: sentences };
    }
  }
}
