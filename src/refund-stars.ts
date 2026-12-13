import { databasePool, inboxKey, requireEnv } from './config.js';
import { StarPayments } from './stars.js';
import { SubscriptionAccess } from './subscriptions.js';
import { TelegramBot } from './telegram.js';

// Owner-only: this script is run from a shell with the bot token and database access. There is no chat route to it.
const chargeId = process.argv.length === 3 ? process.argv[2] : undefined;
if (!chargeId || chargeId.length > 256 || !/^[\x21-\x7e]+$/u.test(chargeId)) {
  console.error('Use payments:refund -- <telegram_payment_charge_id>.');
  process.exitCode = 1;
} else {
  try {
    const accountId = requireEnv('TELEGRAM_ACCOUNT_ID');
    const bot = new TelegramBot(requireEnv('TELEGRAM_BOT_TOKEN'));
    const key = inboxKey();
    const pool = databasePool();
    try {
      const payments = new StarPayments(pool, key, new SubscriptionAccess(pool, key), { accountId });
      const result = await payments.refund(chargeId, (userId, charge) => bot.refundStarPayment(userId, charge));
      if (result.status === 'missing') {
        console.error('No payment with this charge ID for the configured bot account.');
        process.exitCode = 1;
      } else if (result.status === 'already-refunded') {
        console.log('This payment was already refunded.');
      } else {
        console.log(result.expiresAt ? `Refunded. Paid access now ends ${result.expiresAt.toISOString()} or is closed if that has passed.`
          : 'Refunded. Access that does not lapse was left unchanged.');
      }
    } finally {
      await pool.end();
    }
  } catch {
    console.error('Could not refund. Check the charge ID, bot token, encryption key and database migrations. Nothing was changed.');
    process.exitCode = 1;
  }
}
