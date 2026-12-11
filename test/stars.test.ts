import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { guestReply } from '../src/agent-messages.js';
import type { ChannelEvent } from '../src/channels.js';
import { telegramAllowedUpdates, telegramStarsSettings } from '../src/config.js';
import { StarPayments } from '../src/stars.js';
import { isBuyRequest, starsBuyData, starsCommand, type StarsCommandOptions } from '../src/stars-command.js';
import { starsCopy } from '../src/stars-messages.js';
import { StarsUpdateHandler } from '../src/stars-updates.js';
import { SubscriptionAccess } from '../src/subscriptions.js';
import { TelegramBot } from '../src/telegram.js';
import { pollTelegramBatch } from '../src/telegram-updates.js';
import { publicTermsUrl } from '../src/stars-config.js';

const key = Buffer.alloc(32, 48);
const account = 'stars-test';
const alice = '1001';
const bob = '1002';
const day = 86_400_000;
const price = 250;
const start = new Date('2026-12-07T10:00:00.000Z');

// --- configuration and flag-off behaviour (no database) ---

test('Stars payments are off unless the flag is exactly true, and the guest welcome is then unchanged', () => {
  assert.deepEqual(telegramStarsSettings({}), { enabled: false });
  assert.deepEqual(telegramStarsSettings({ TELEGRAM_STARS_ENABLED: 'TRUE', TELEGRAM_STARS_PRICE: '100' }), { enabled: false });
  assert.deepEqual(telegramAllowedUpdates({ TELEGRAM_STARS_ENABLED: 'false' }), ['message', 'callback_query', 'my_chat_member']);
  assert.ok(guestReply('en', '77', true).includes('closed pilot'));
  assert.ok(!guestReply('ru', '77', true).includes('⭐'));
  assert.ok(!guestReply('ru', '77', false).includes('⭐'));
});

test('enabling Stars needs a sane price and then asks Telegram for pre_checkout_query', () => {
  assert.deepEqual(telegramStarsSettings({ TELEGRAM_STARS_ENABLED: 'true', TELEGRAM_STARS_PRICE: '250' }),
    { enabled: true, price: 250, periodDays: 30 });
  for (const bad of [undefined, '', '0', '-5', '1.5', 'abc', '10001']) {
    assert.throws(() => telegramStarsSettings({ TELEGRAM_STARS_ENABLED: 'true', TELEGRAM_STARS_PRICE: bad }));
  }
  assert.ok(telegramAllowedUpdates({ TELEGRAM_STARS_ENABLED: 'true' }).includes('pre_checkout_query'));
});

test('guest replies carry the price in every language only when payment is on', () => {
  for (const language of ['en', 'ru', 'kk'] as const) {
    assert.ok(guestReply(language, '77', true, price).includes('250 ⭐'));
    assert.ok(guestReply(language, '77', false, price).includes('250 ⭐'));
    assert.ok(guestReply(language, '77', true, price).includes('77'));
  }
});

test('terms link needs an HTTPS public origin', () => {
  assert.equal(publicTermsUrl({ PUBLIC_ORIGIN: 'https://brain.example.org' }), 'https://brain.example.org/terms');
  assert.equal(publicTermsUrl({ PUBLIC_ORIGIN: 'http://brain.example.org' }), null);
  assert.equal(publicTermsUrl({}), null);
});

test('polling asks for payment updates and consumes them before the inbox', async () => {
  const handled: unknown[] = [];
  const enqueued: string[] = [];
  const previous = process.env.TELEGRAM_STARS_ENABLED;
  process.env.TELEGRAM_STARS_ENABLED = 'true';
  try {
    const next = await pollTelegramBatch({ token: '123:fake', account: 'sandbox',
      enqueue: async (event) => { enqueued.push(event.eventId); },
      payments: { handle: async (update) => { handled.push(update); return Reflect.has(update as object, 'pre_checkout_query'); } },
      request: async (_url, init) => {
        assert.deepEqual(JSON.parse(String(init?.body)).allowed_updates, ['message', 'callback_query', 'pre_checkout_query', 'my_chat_member']);
        return Response.json({ ok: true, result: [
          { update_id: 1, pre_checkout_query: { id: 'q' } },
          { update_id: 2, message: { chat: { id: 5, type: 'private' }, from: { id: 5 }, date: 1_800_000_000, text: 'hi' } },
        ] });
      } });
    assert.equal(next, 3);
    assert.equal(handled.length, 2);
    assert.deepEqual(enqueued, ['123:2']);
  } finally {
    if (previous === undefined) delete process.env.TELEGRAM_STARS_ENABLED; else process.env.TELEGRAM_STARS_ENABLED = previous;
  }
});

test('a payment handler failure stops the batch so Telegram redelivers the update', async () => {
  await assert.rejects(pollTelegramBatch({ token: '123:fake', account: 'sandbox', enqueue: async () => undefined,
    payments: { handle: async () => { throw new Error('database down'); } },
    request: async () => Response.json({ ok: true, result: [{ update_id: 9, message: { successful_payment: {} } }] }) }));
});

test('TelegramBot builds a Stars invoice with XTR, an empty provider token and one price line', async () => {
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  const bot = new TelegramBot('123:fake', async (url, init) => {
    calls.push({ method: new URL(String(url)).pathname.split('/').pop()!, body: JSON.parse(String(init?.body)) });
    return Response.json({ ok: true, result: true });
  });
  await bot.sendInvoice('1001', { title: 'brAIn access', description: 'desc', payload: 'p'.repeat(32), label: 'Access', amount: 250 });
  await bot.answerPreCheckoutQuery('q1', { ok: false, errorMessage: 'No' });
  await bot.answerPreCheckoutQuery('q2', { ok: true });
  await bot.refundStarPayment('1001', 'charge-1');
  assert.deepEqual(calls[0], { method: 'sendInvoice', body: { chat_id: '1001', title: 'brAIn access', description: 'desc',
    payload: 'p'.repeat(32), provider_token: '', currency: 'XTR', prices: [{ label: 'Access', amount: 250 }] } });
  assert.deepEqual(calls[1]!.body, { pre_checkout_query_id: 'q1', ok: false, error_message: 'No' });
  assert.deepEqual(calls[2]!.body, { pre_checkout_query_id: 'q2', ok: true });
  assert.deepEqual(calls[3], { method: 'refundStarPayment', body: { user_id: 1001, telegram_payment_charge_id: 'charge-1' } });
  await assert.rejects(bot.sendInvoice('1001', { title: 'x', description: 'd', payload: 'p', label: 'l', amount: 0 }));
});

// --- chat commands (fakes) ---

const text = (body: string, overrides: Partial<ChannelEvent> = {}): ChannelEvent => ({
  provider: 'telegram', accountId: account, eventId: randomUUID(), receivedAt: start.toISOString(),
  chatId: alice, senderId: alice, provenance: 'direct', input: { kind: 'text', text: body }, ...overrides,
});

function commandFixture(state: { active?: boolean; until?: Date | null } = {}) {
  const sent: string[] = [];
  const invoices: Array<{ payload: string; amount: number; title: string }> = [];
  const options: StarsCommandOptions = {
    price, periodDays: 30, termsUrl: 'https://brain.example.org/terms',
    payments: { createInvoice: async (senderId) => ({ payload: `payload-for-${senderId}`.padEnd(32, 'x'), amount: price }) },
    access: { isActive: async () => state.active ?? false, paidUntil: async () => state.until ?? null },
    language: async () => undefined, checkLease: async () => undefined,
    send: { text: async (_chat, body) => { sent.push(body); }, invoice: async (_chat, invoice) => { invoices.push(invoice); } },
  };
  return { options, sent, invoices };
}

test('/buy, the pay button and plain phrases send the terms and then the invoice', async () => {
  for (const event of [text('/buy'), text('/buy@brain_bot'), text('Как оплатить?'), text('how do I pay'),
    text('', { input: { kind: 'decision', callbackId: 'c', data: starsBuyData } })]) {
    const { options, sent, invoices } = commandFixture();
    assert.equal(await starsCommand(event, options), 'invoice-sent');
    assert.equal(sent.length, 1);
    assert.ok(sent[0]!.includes('https://brain.example.org/terms') && sent[0]!.includes('250 ⭐'));
    assert.equal(invoices.length, 1);
    assert.equal(invoices[0]!.amount, price);
  }
});

test('payment phrases inside longer requests still reach the assistant', async () => {
  assert.equal(isBuyRequest('Как оплатить?'), true);
  assert.equal(isBuyRequest('Напомни мне завтра, как оплатить интернет, в 10:00'), false);
  const { options } = commandFixture();
  assert.equal(await starsCommand(text('Напомни завтра оплатить доступ к спортзалу в 10'), options), null);
});

test('people with access that never lapses are told nothing is due, renewers get a note', async () => {
  const permanent = commandFixture({ active: true });
  assert.deepEqual(await starsCommand(text('/buy'), permanent.options), { text: starsCopy('ru').alreadyOpen });
  assert.equal(permanent.invoices.length, 0);
  const renewer = commandFixture({ active: true, until: new Date(start.getTime() + 2 * day) });
  assert.equal(await starsCommand(text('/buy'), renewer.options), 'invoice-sent');
  assert.ok(renewer.sent[0]!.includes('2026'));
});

test('/paysupport and /terms answer anyone, in their language, and say Telegram support cannot help', async () => {
  const { options } = commandFixture();
  const support = await starsCommand(text('/paysupport', { languageHint: 'en' }), options);
  assert.ok(support && support !== 'invoice-sent' && support.text.includes('1001') && support.text.includes('Telegram support cannot help'));
  const terms = await starsCommand(text('/terms'), options);
  assert.ok(terms && terms !== 'invoice-sent' && terms.text.includes('https://brain.example.org/terms') && terms.text.includes('250 ⭐'));
});

test('payment commands are private-chat, direct-message only', async () => {
  const { options } = commandFixture();
  assert.equal(await starsCommand(text('/buy', { chatId: '-100' }), options), null);
  assert.equal(await starsCommand(text('/buy', { provenance: 'forwarded' }), options), null);
  assert.equal(await starsCommand(text('/buy', { provider: 'whatsapp' }), options), null);
  assert.equal(await starsCommand(text('/pay 1 star to bob'), options), null);
});

// --- PostgreSQL store, handler and refund ---

const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;

async function withSchema(run: (ctx: Context) => Promise<void>) {
  const schema = 'test_stars_' + randomUUID().replaceAll('-', '');
  const owner = new pg.Pool({ connectionString: nativeUrl });
  const pool = new pg.Pool({ connectionString: nativeUrl, options: '-c search_path=' + schema });
  try {
    await owner.query(`CREATE SCHEMA ${schema}`);
    await pool.query(await readFile('migrations/012_subscriptions.sql', 'utf8'));
    const migration = await readFile('migrations/048_telegram_stars.sql', 'utf8');
    await pool.query(migration);
    await pool.query(migration);
    const clock = { now: new Date(start) };
    const bootstrap = new Set(['3003']);
    const subscriptions = new SubscriptionAccess(pool, key, (identity) => bootstrap.has(identity.senderId));
    const payments = new StarPayments(pool, key, subscriptions, { accountId: account, price, periodDays: 30 }, () => clock.now);
    await run({ pool, clock, subscriptions, payments });
  } finally {
    await pool.end();
    try { await owner.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); } finally { await owner.end(); }
  }
}

interface Context { pool: pg.Pool; clock: { now: Date }; subscriptions: SubscriptionAccess; payments: StarPayments }
const identity = (senderId: string) => ({ provider: 'telegram' as const, accountId: account, senderId });
const charge = () => `charge-${randomBytes(6).toString('hex')}`;
async function pay(ctx: Context, senderId: string, chargeId = charge(), overrides: { amount?: number; payload?: string } = {}) {
  const invoice = await ctx.payments.createInvoice(senderId);
  return { invoice, chargeId, result: await ctx.payments.recordPayment({ fromId: senderId, currency: 'XTR',
    totalAmount: overrides.amount ?? invoice.amount, payload: overrides.payload ?? invoice.payload, chargeId }) };
}

test('invoices are random, bound to one user and priced by the server', { skip: !nativeUrl }, async () => {
  await withSchema(async (ctx) => {
    const first = await ctx.payments.createInvoice(alice);
    const other = await ctx.payments.createInvoice(bob);
    assert.match(first.payload, /^[A-Za-z0-9_-]{32}$/u);
    assert.notEqual(first.payload, other.payload);
    assert.equal(first.amount, price);
    assert.equal((await ctx.payments.createInvoice(alice)).payload, first.payload, 'a fresh unpaid invoice is shown again');
    ctx.clock.now = new Date(start.getTime() + 2 * 3_600_000);
    assert.notEqual((await ctx.payments.createInvoice(alice)).payload, first.payload);
    const { rows } = await ctx.pool.query("SELECT currency, amount, period_days FROM star_invoices WHERE payload = $1", [first.payload]);
    assert.deepEqual(rows, [{ currency: 'XTR', amount: price, period_days: 30 }]);
    await assert.rejects(ctx.pool.query("UPDATE star_invoices SET amount = 0 WHERE payload = $1", [first.payload]));
    await assert.rejects(ctx.pool.query("UPDATE star_invoices SET currency = 'USD' WHERE payload = $1", [first.payload]));
  });
});

test('pre-checkout accepts only the payer’s own, unpaid, unexpired invoice at the stored price', { skip: !nativeUrl }, async () => {
  await withSchema(async (ctx) => {
    const invoice = await ctx.payments.createInvoice(alice);
    const query = { fromId: alice, currency: 'XTR', totalAmount: price, payload: invoice.payload };
    assert.deepEqual(await ctx.payments.checkPreCheckout(query), { ok: true });
    assert.deepEqual(await ctx.payments.checkPreCheckout({ ...query, fromId: bob }), { ok: false, reason: 'unknown' });
    assert.deepEqual(await ctx.payments.checkPreCheckout({ ...query, totalAmount: 1 }), { ok: false, reason: 'other' });
    assert.deepEqual(await ctx.payments.checkPreCheckout({ ...query, currency: 'USD' }), { ok: false, reason: 'other' });
    assert.deepEqual(await ctx.payments.checkPreCheckout({ ...query, payload: 'A'.repeat(32) }), { ok: false, reason: 'unknown' });
    assert.deepEqual(await ctx.payments.checkPreCheckout({ ...query, payload: "x'; DROP TABLE star_invoices;--" }), { ok: false, reason: 'unknown' });
    ctx.clock.now = new Date(start.getTime() + 25 * 3_600_000);
    assert.deepEqual(await ctx.payments.checkPreCheckout(query), { ok: false, reason: 'expired' });
    ctx.clock.now = start;
    await ctx.payments.recordPayment({ fromId: alice, currency: 'XTR', totalAmount: price, payload: invoice.payload, chargeId: charge() });
    assert.deepEqual(await ctx.payments.checkPreCheckout(query), { ok: false, reason: 'paid' });
  });
});

test('a successful payment opens 30 days; the same update twice changes nothing', { skip: !nativeUrl }, async () => {
  await withSchema(async (ctx) => {
    assert.equal(await ctx.subscriptions.isActive(identity(alice)), false);
    const { invoice, chargeId, result } = await pay(ctx, alice);
    const end = new Date(start.getTime() + 30 * day);
    assert.deepEqual(result, { status: 'granted', expiresAt: end, notify: true });
    assert.equal(await ctx.subscriptions.isActive(identity(alice)), true);
    assert.deepEqual(await ctx.subscriptions.paidUntil(identity(alice)), end);
    // Telegram redelivers the update, even a day later.
    ctx.clock.now = new Date(start.getTime() + day);
    const again = await ctx.payments.recordPayment({ fromId: alice, currency: 'XTR', totalAmount: price, payload: invoice.payload, chargeId });
    assert.deepEqual(again, { status: 'duplicate', expiresAt: end, notify: true, matched: true });
    assert.deepEqual(await ctx.subscriptions.paidUntil(identity(alice)), end);
    assert.equal((await ctx.pool.query('SELECT 1 FROM star_payments')).rowCount, 1);
    await ctx.payments.markNotified(chargeId);
    const quiet = await ctx.payments.recordPayment({ fromId: alice, currency: 'XTR', totalAmount: price, payload: invoice.payload, chargeId });
    assert.equal(quiet.status === 'duplicate' && quiet.notify, false);
  });
});

test('renewing early extends from the current end, renewing after a lapse starts from now', { skip: !nativeUrl }, async () => {
  await withSchema(async (ctx) => {
    await pay(ctx, alice);
    ctx.clock.now = new Date(start.getTime() + 10 * day);
    const renewal = await pay(ctx, alice);
    assert.deepEqual(renewal.result, { status: 'granted', expiresAt: new Date(start.getTime() + 60 * day), notify: true });
    // Access lapses by itself: the database clock passes the end.
    await ctx.pool.query("UPDATE subscription_access SET expires_at = statement_timestamp() - interval '1 minute'");
    assert.equal(await ctx.subscriptions.isActive(identity(alice)), false);
    assert.deepEqual(await ctx.subscriptions.activeSenders('telegram', account, []), []);
    assert.equal(await ctx.subscriptions.paidUntil(identity(alice)), null);
    ctx.clock.now = new Date(start.getTime() + 100 * day);
    const late = await pay(ctx, alice);
    assert.deepEqual(late.result, { status: 'granted', expiresAt: new Date(start.getTime() + 130 * day), notify: true });
  });
});

test('another person’s invoice or a wrong amount never opens access and is parked for the owner', { skip: !nativeUrl }, async () => {
  await withSchema(async (ctx) => {
    const bobInvoice = await ctx.payments.createInvoice(bob);
    const stolen = await ctx.payments.recordPayment({ fromId: alice, currency: 'XTR', totalAmount: price, payload: bobInvoice.payload, chargeId: charge() });
    assert.deepEqual(stolen, { status: 'unmatched', notify: false });
    const cheap = await pay(ctx, alice, charge(), { amount: 1 });
    assert.equal(cheap.result.status, 'unmatched');
    const unknown = await ctx.payments.recordPayment({ fromId: alice, currency: 'XTR', totalAmount: price, payload: 'not-ours', chargeId: charge() });
    assert.equal(unknown.status, 'unmatched');
    assert.equal(await ctx.subscriptions.isActive(identity(alice)), false);
    assert.equal(await ctx.subscriptions.isActive(identity(bob)), false);
    assert.equal((await ctx.pool.query("SELECT 1 FROM star_invoices WHERE paid_at IS NOT NULL")).rowCount, 0);
  });
});

test('invited, owner-granted and env-listed people keep access without paying and are not shortened by payment', { skip: !nativeUrl }, async () => {
  await withSchema(async (ctx) => {
    await ctx.subscriptions.set(identity(alice), true);
    assert.equal(await ctx.subscriptions.isActive(identity('3003')), true);
    assert.equal(await ctx.subscriptions.paidUntil(identity(alice)), null);
    const invited = await ctx.pool.connect();
    try {
      assert.equal(await ctx.subscriptions.grantPilotAccess(identity(bob), invited), true);
    } finally { invited.release(); }
    ctx.clock.now = new Date(start.getTime() + 400 * day);
    await ctx.pool.query("UPDATE subscription_access SET updated_at = now() - interval '400 days'");
    for (const sender of [alice, bob, '3003']) assert.equal(await ctx.subscriptions.isActive(identity(sender)), true);
    for (const sender of [alice, '3003']) {
      const paid = await pay(ctx, sender);
      assert.deepEqual(paid.result, { status: 'granted', expiresAt: null, notify: true });
      assert.equal(await ctx.subscriptions.isActive(identity(sender)), true);
    }
    assert.deepEqual(await ctx.subscriptions.renewalCandidates('telegram', account, ctx.clock.now, 3), []);
    // Deactivating by hand wins over a paid period.
    await pay(ctx, '4004');
    await ctx.subscriptions.set(identity('4004'), false);
    assert.equal(await ctx.subscriptions.isActive(identity('4004')), false);
  });
});

test('the renewal offer is due three days before the end and only once per period', { skip: !nativeUrl }, async () => {
  await withSchema(async (ctx) => {
    await pay(ctx, alice);
    const sooner = new Date(start.getTime() + 20 * day);
    assert.deepEqual(await ctx.subscriptions.renewalCandidates('telegram', account, sooner, 3), []);
    const due = new Date(start.getTime() + 27.5 * day);
    const [candidate] = await ctx.subscriptions.renewalCandidates('telegram', account, due, 3);
    assert.equal(candidate?.senderId, alice);
    assert.equal(await ctx.subscriptions.claimRenewalOffer(identity(alice), candidate!.expiresAt), true);
    assert.equal(await ctx.subscriptions.claimRenewalOffer(identity(alice), candidate!.expiresAt), false);
    assert.deepEqual(await ctx.subscriptions.renewalCandidates('telegram', account, due, 3), []);
    await ctx.subscriptions.releaseRenewalOffer(identity(alice));
    assert.equal((await ctx.subscriptions.renewalCandidates('telegram', account, due, 3)).length, 1);
    await ctx.subscriptions.claimRenewalOffer(identity(alice), candidate!.expiresAt);
    // Paying again moves the end, so the next period gets its own offer.
    ctx.clock.now = due;
    await pay(ctx, alice);
    assert.deepEqual(await ctx.subscriptions.renewalCandidates('telegram', account, new Date(start.getTime() + 58 * day), 3)
      .then((rows) => rows.map((row) => row.senderId)), [alice]);
  });
});

test('refund takes the paid period back through Telegram, once, and never from a failed Telegram call', { skip: !nativeUrl }, async () => {
  await withSchema(async (ctx) => {
    const first = await pay(ctx, alice);
    const second = await pay(ctx, alice);
    assert.equal(second.result.status === 'granted' && second.result.expiresAt?.getTime(), start.getTime() + 60 * day);
    const calls: string[][] = [];
    const failing = await ctx.payments.refund(first.chargeId, async () => { throw new Error('Telegram down'); }).catch((error: Error) => error.message);
    assert.equal(failing, 'Telegram down');
    assert.equal((await ctx.pool.query("SELECT status FROM star_payments WHERE charge_id = $1", [first.chargeId])).rows[0].status, 'paid');
    assert.deepEqual(await ctx.subscriptions.paidUntil(identity(alice)), new Date(start.getTime() + 60 * day));
    const done = await ctx.payments.refund(first.chargeId, async (userId, id) => { calls.push([userId, id]); });
    assert.deepEqual(done, { status: 'refunded', expiresAt: new Date(start.getTime() + 30 * day) });
    assert.deepEqual(calls, [[alice, first.chargeId]]);
    assert.equal(await ctx.subscriptions.isActive(identity(alice)), true);
    assert.deepEqual(await ctx.payments.refund(first.chargeId, async () => assert.fail('no second refund')), { status: 'already-refunded' });
    assert.deepEqual(await ctx.payments.refund('nope', async () => assert.fail('unknown')), { status: 'missing' });
    await ctx.payments.refund(second.chargeId, async () => undefined);
    assert.equal(await ctx.subscriptions.isActive(identity(alice)), false);
    // A duplicate delivery of a refunded payment does not reopen access.
    const replay = await ctx.payments.recordPayment({ fromId: alice, currency: 'XTR', totalAmount: price, payload: first.invoice.payload, chargeId: first.chargeId });
    assert.equal(replay.status === 'duplicate' && replay.notify, false);
    assert.equal(await ctx.subscriptions.isActive(identity(alice)), false);
  });
});

test('a refund leaves access that never lapses alone', { skip: !nativeUrl }, async () => {
  await withSchema(async (ctx) => {
    await ctx.subscriptions.set(identity(alice), true);
    const paid = await pay(ctx, alice);
    assert.deepEqual(await ctx.payments.refund(paid.chargeId, async () => undefined), { status: 'refunded', expiresAt: null });
    assert.equal(await ctx.subscriptions.isActive(identity(alice)), true);
  });
});

test('the update handler answers pre-checkout, confirms a payment once and survives a redelivery', { skip: !nativeUrl }, async () => {
  await withSchema(async (ctx) => {
    const answers: Array<{ id: string; ok: boolean; message?: string }> = [];
    const messages: Array<[string, string]> = [];
    const handler = new StarsUpdateHandler(ctx.payments, {
      answerPreCheckoutQuery: async (id, answer) => { answers.push({ id, ok: answer.ok, message: answer.ok ? undefined : answer.errorMessage }); },
      sendText: async (chat, body) => { messages.push([chat, body]); },
    });
    const invoice = await ctx.payments.createInvoice(alice);
    const query = (from: number, payload = invoice.payload, amount = price) => ({ update_id: 1, pre_checkout_query: {
      id: `q${from}${amount}`, from: { id: from, language_code: 'en' }, currency: 'XTR', total_amount: amount, invoice_payload: payload } });
    assert.equal(await handler.handle(query(1001)), true);
    assert.equal(await handler.handle(query(1002)), true);
    assert.equal(await handler.handle(query(1001, invoice.payload, 5)), true);
    assert.deepEqual(answers.map(({ ok }) => ok), [true, false, false]);
    assert.ok(answers[1]!.message!.includes('No Stars were taken'));
    const success = { update_id: 2, message: { chat: { id: 1001, type: 'private' }, from: { id: 1001, language_code: 'ru' }, date: 1_800_000_000,
      successful_payment: { currency: 'XTR', total_amount: price, invoice_payload: invoice.payload, telegram_payment_charge_id: 'tg-charge-1',
        provider_payment_charge_id: '' } } };
    assert.equal(await handler.handle(success), true);
    assert.equal(await handler.handle(success), true);
    assert.equal(messages.length, 1);
    assert.equal(messages[0]![0], alice);
    assert.ok(messages[0]![1].startsWith('Готово, доступ открыт до'));
    assert.deepEqual(await ctx.subscriptions.paidUntil(identity(alice)), new Date(start.getTime() + 30 * day));
    // Ordinary messages are not payment updates.
    assert.equal(await handler.handle({ update_id: 3, message: { chat: { id: 1, type: 'private' }, from: { id: 1 }, date: 1, text: 'hi' } }), false);
    // A payment message sent from a group is ignored.
    assert.equal(await handler.handle({ ...success, message: { ...success.message, chat: { id: -5, type: 'supergroup' } } }), true);
  });
});

test('the handler rejects when the store cannot answer in time', async () => {
  const answers: boolean[] = [];
  const handler = new StarsUpdateHandler({
    checkPreCheckout: async () => { throw new Error('database unavailable'); },
    recordPayment: async () => assert.fail('unused'), markNotified: async () => undefined,
  }, { answerPreCheckoutQuery: async (_id, answer) => { answers.push(answer.ok); }, sendText: async () => undefined });
  await handler.handle({ update_id: 1, pre_checkout_query: { id: 'q', from: { id: 1 }, currency: 'XTR', total_amount: 1, invoice_payload: 'x' } });
  assert.deepEqual(answers, [false]);
});
