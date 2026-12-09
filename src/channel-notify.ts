import { isChannelAccountSender, type ChannelAccounts } from './channel-accounts.js';
import { ReminderSkipError } from './reminder-errors.js';
import { inlineReplyLinks, type ReplyLink } from './reply-links.js';
import { withinServiceWindow, type WhatsAppButtonBinder, type WhatsAppCloudSender, type WhatsAppLanguage } from './whatsapp-cloud.js';
import { deliverWhatsAppReply } from './whatsapp-cloud-job.js';

export interface ChannelNotifierWhatsApp {
  accounts: Pick<ChannelAccounts, 'notificationRoute' | 'setMenu'>;
  sender: WhatsAppCloudSender;
  binder: WhatsAppButtonBinder;
  language: (senderId: string) => Promise<WhatsAppLanguage | undefined>;
  now?: () => Date;
}

/**
 * Proactive messages (reminders, briefs, answers to invitations) for a canonical sender. Telegram unless the account
 * chose its linked WhatsApp (/notify-via whatsapp) or is WhatsApp-only. WhatsApp free-form messages need the 24-hour
 * customer service window: outside it a linked account falls back to Telegram and a WhatsApp-only account is skipped
 * with a logged reason (message templates are not used).
 */
export class ChannelNotifier {
  constructor(private readonly telegram: { sendText(chatId: string, text: string, buttons?: readonly { text: string; data: string }[],
    links?: readonly ReplyLink[]): Promise<void> },
    private readonly whatsapp?: ChannelNotifierWhatsApp) {}

  async sendText(senderId: string, text: string, buttons: readonly { text: string; data: string }[] = [], links?: readonly ReplyLink[]): Promise<void> {
    if (!this.whatsapp) {
      // Never call Telegram with a synthetic id: it is not a chat.
      if (isChannelAccountSender(senderId)) throw new ReminderSkipError('whatsapp-unavailable');
      await this.telegram.sendText(senderId, text, buttons, links);
      return;
    }
    const route = await this.whatsapp.accounts.notificationRoute(senderId);
    if (route.channel === 'telegram') {
      await this.telegram.sendText(senderId, text, buttons, links);
      return;
    }
    if (route.channel === 'none') throw new ReminderSkipError('whatsapp-unavailable');
    if (withinServiceWindow(route.lastInboundAt, (this.whatsapp.now ?? (() => new Date()))())) {
      const language = (await this.whatsapp.language(senderId)) ?? 'ru';
      await deliverWhatsAppReply(this.whatsapp, { identityKey: route.identityKey, address: route.address },
        [{ text: inlineReplyLinks(text, links), ...(buttons.length ? { buttons } : {}) }], language);
      return;
    }
    if (route.telegramFallback) {
      await this.telegram.sendText(senderId, text, buttons, links);
      return;
    }
    console.warn('WhatsApp notification skipped: the customer service window is closed');
    throw new ReminderSkipError('whatsapp-window-closed');
  }
}
