import { requireEnv, telegramAllowedUpdates, telegramWebhookSecret } from './config.js';

try {
  const token = requireEnv('TELEGRAM_BOT_TOKEN');
  const webhook = new URL('/webhooks/telegram', requireEnv('PUBLIC_ORIGIN'));
  if (webhook.protocol !== 'https:' || webhook.username || webhook.password) {
    throw new Error('PUBLIC_ORIGIN must be an HTTPS origin');
  }
  const response = await fetch(`https://api.telegram.org/bot${token}/setWebhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      url: webhook.toString(),
      secret_token: telegramWebhookSecret(),
      allowed_updates: telegramAllowedUpdates(),
    }),
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok || !(await response.json() as { ok?: boolean }).ok) {
    throw new Error('Telegram rejected webhook registration');
  }
  console.log('Telegram webhook registered');
} catch {
  console.error('Registration failed. Check the Telegram token, HTTPS origin and webhook secret.');
  process.exitCode = 1;
}
