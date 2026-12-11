import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { ownerAccessCommand, type OwnerAccessOptions } from '../src/access-commands.js';
import { demoGuestReply, guestReply } from '../src/agent-messages.js';
import type { ChannelEvent } from '../src/channels.js';
import { telegramOwnerId } from '../src/config.js';
import { configuredGroupDigest } from '../src/group-digest-runtime.js';
import { notMemberText } from '../src/group-digest.js';
import { countsAsGuestRequest, demoEndLabel, DemoGuestUsage, demoLimitsFromEnv, demoWindowFromEnv, isDemoOpen, type DemoWindow }
  from '../src/demo-access.js';
import { SubscriptionAccess } from '../src/subscriptions.js';
import { privacySubject } from '../src/telegram-privacy.js';

const key = Buffer.alloc(32, 7);
const account = 'demo-bot';
const owner = '100000001';
const aliya = '100000002';
const timur = '100000003';
const window: DemoWindow = { from: new Date('2026-12-14T00:00:00+05:00'), until: new Date('2026-12-14T23:59:00+05:00') };
const inside = new Date('2026-12-14T12:00:00+05:00');
const outside = new Date('2026-12-15T12:00:00+05:00');
const identity = (senderId: string) => ({ provider: 'telegram' as const, accountId: account, senderId });

function textEvent(senderId: string, text: string, extra: Partial<ChannelEvent> = {}): ChannelEvent {
  return { provider: 'telegram', accountId: account, eventId: `e-${randomUUID()}`, receivedAt: inside.toISOString(), chatId: senderId,
    senderId, provenance: 'direct', input: { kind: 'text', text }, ...extra };
}

test('the demo window parses only strict, consistent configuration', () => {
  assert.equal(demoWindowFromEnv({}), null);
  assert.equal(demoWindowFromEnv({ DEMO_ACCESS_FROM: ' ', DEMO_ACCESS_UNTIL: '' }), null);
  const parsed = demoWindowFromEnv({ DEMO_ACCESS_FROM: '2026-12-14T00:00:00+05:00', DEMO_ACCESS_UNTIL: '2026-12-14T23:59:00+05:00' })!;
  assert.equal(parsed.from.toISOString(), '2026-12-13T19:00:00.000Z');
  assert.equal(parsed.until.toISOString(), '2026-12-14T18:59:00.000Z');
  assert.ok(demoWindowFromEnv({ DEMO_ACCESS_FROM: '2026-12-14T00:00Z', DEMO_ACCESS_UNTIL: '2026-12-16T23:59:59Z' }));
  const bad = (from: string | undefined, until: string | undefined) => assert.throws(() => demoWindowFromEnv({
    ...(from === undefined ? {} : { DEMO_ACCESS_FROM: from }), ...(until === undefined ? {} : { DEMO_ACCESS_UNTIL: until }) }));
  bad('2026-12-14T00:00:00+05:00', undefined);
  bad(undefined, '2026-12-14T00:00:00+05:00');
  bad('tomorrow', '2026-12-14T00:00:00+05:00');
  bad('2026-12-14T00:00:00', '2026-12-14T10:00:00+05:00'); // no offset
  bad('2026-12-14', '2026-12-15T10:00:00+05:00');
  bad('2026-02-31T00:00:00+05:00', '2026-03-02T00:00:00+05:00'); // impossible date
  bad('2026-12-14T10:00:00+05:00', '2026-12-14T10:00:00+05:00'); // empty
  bad('2026-12-14T10:00:00+05:00', '2026-12-14T09:00:00+05:00'); // until before from
  bad('2026-12-14T00:00:00+05:00', '2026-12-17T00:00:01+05:00'); // longer than 72 hours
  assert.ok(demoWindowFromEnv({ DEMO_ACCESS_FROM: '2026-12-14T00:00:00+05:00', DEMO_ACCESS_UNTIL: '2026-12-17T00:00:00+05:00' }));
});

test('limits have defaults and reject nonsense; the owner ID must be numeric', () => {
  assert.deepEqual(demoLimitsFromEnv({}), { perGuest: 25, total: 400 });
  assert.deepEqual(demoLimitsFromEnv({ DEMO_GUEST_LIMIT: '5', DEMO_TOTAL_LIMIT: '50' }), { perGuest: 5, total: 50 });
  for (const value of ['0', '-1', 'many', '2.5']) assert.throws(() => demoLimitsFromEnv({ DEMO_GUEST_LIMIT: value }));
  assert.throws(() => demoLimitsFromEnv({ DEMO_TOTAL_LIMIT: '0' }));
  assert.equal(telegramOwnerId({}), null);
  assert.equal(telegramOwnerId({ TELEGRAM_OWNER_ID: ' 100000001 ' }), '100000001');
  for (const value of ['@owner', '0', '12ab', '-5']) assert.throws(() => telegramOwnerId({ TELEGRAM_OWNER_ID: value }));
});

test('the window is half-open and its end is shown in Almaty time in every language', () => {
  assert.equal(isDemoOpen(window, new Date(window.from)), true);
  assert.equal(isDemoOpen(window, new Date(window.until)), false);
  assert.equal(isDemoOpen(window, new Date(window.from.getTime() - 1)), false);
  assert.equal(isDemoOpen(null, inside), false);
  assert.match(demoEndLabel(window, 'ru'), /^23:59 14 декабря$/u);
  assert.match(demoEndLabel(window, 'en'), /^23:59 on 14 December$/u);
  assert.match(demoEndLabel(window, 'kk'), /^23:59 14 желтоқсан$/u);
});

test('guest replies exist in ru, en and kk; the closed-pilot reply is unchanged outside the window', () => {
  const until = demoEndLabel(window, 'ru');
  for (const language of ['ru', 'en', 'kk'] as const) {
    const welcome = demoGuestReply(language, { kind: 'welcome', until: demoEndLabel(window, language) });
    assert.ok(welcome.includes('23:59'));
    assert.equal(welcome.split('•').length, 4, 'three examples');
    assert.ok(demoGuestReply(language, { kind: 'limit', code: aliya }).includes(aliya));
    assert.ok(demoGuestReply(language, { kind: 'limit', code: aliya }).includes('@code_enjoyer'));
    assert.ok(demoGuestReply(language, { kind: 'busy' }).length > 10);
    assert.ok(!demoGuestReply(language, { kind: 'busy' }).includes('@code_enjoyer'));
    assert.ok(guestReply(language, aliya, false).includes(aliya));
  }
  assert.match(until, /14 декабря/u);
  assert.match(demoGuestReply('ru', { kind: 'welcome', until }), /до 23:59 14 декабря/u);
});

test('only messages that can reach the model count as guest requests', () => {
  const text = (value: string) => textEvent(aliya, value);
  assert.equal(countsAsGuestRequest(text('Напомни завтра в 10 позвонить Тимуру')), true);
  assert.equal(countsAsGuestRequest(text('/note купить воду')), true);
  assert.equal(countsAsGuestRequest(textEvent(aliya, '', { input: { kind: 'voice', fileId: 'f', durationSeconds: 3 } })), true);
  for (const free of ['/start', '/privacy', '/delete-my-data', '/export', '/whoami', '/help', '/settings', '/reminders', '   ']) {
    assert.equal(countsAsGuestRequest(text(free)), false, free);
  }
  assert.equal(countsAsGuestRequest(textEvent(aliya, 'x', { input: { kind: 'decision', callbackId: 'c', data: 'erase:abc' } })), false);
  assert.equal(countsAsGuestRequest(textEvent(aliya, 'Привет', { provenance: 'forwarded' })), false);
});

test('the worker answers privacy and data commands before the access gate, so former guests keep them', async () => {
  const source = await readFile(new URL('../../src/worker.ts', import.meta.url), 'utf8');
  const gate = source.indexOf('subscriptions.tier(entitlement)');
  assert.ok(gate > 0);
  for (const marker of ['/^\\/whoami', '/^\\/export', '/^\\/delete-my-data', "startsWith('erase:')"]) {
    const at = source.indexOf(marker);
    assert.ok(at > 0 && at < gate, `${marker} must be handled before the access gate`);
  }
  // Nothing in the privacy path asks about membership.
  const privacySource = await readFile(new URL('../../src/telegram-privacy.ts', import.meta.url), 'utf8');
  assert.ok(!privacySource.includes('isActive') && !privacySource.includes('.tier('));
});

async function withSchema(nativeUrl: string, run: (pool: pg.Pool) => Promise<void>): Promise<void> {
  const schema = `test_demo_access_${randomUUID().replaceAll('-', '')}`;
  const db = new pg.Pool({ connectionString: nativeUrl });
  const pool = new pg.Pool({ connectionString: nativeUrl, options: `-c search_path=${schema}`, max: 20 });
  try {
    await db.query(`CREATE SCHEMA ${schema}`);
    // Paid periods (expires_at) exist only on the line that has Telegram Stars.
    const stars = existsSync(new URL('../../migrations/048_telegram_stars.sql', import.meta.url)) ? ['048_telegram_stars.sql'] : [];
    for (const file of ['012_subscriptions.sql', ...stars, '060_telegram_group_digests.sql', '061_demo_guest_usage.sql']) {
      const sql = await readFile(new URL(`../../migrations/${file}`, import.meta.url), 'utf8');
      await pool.query(sql);
      await pool.query(sql); // migrations are re-applied on every run
    }
    await run(pool);
  } finally {
    await pool.end();
    await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await db.end();
  }
}

const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;
if (nativeUrl) {
  const access = (pool: pg.Pool, now: () => Date, demo: DemoWindow | null = window) =>
    new SubscriptionAccess(pool, key, (who) => who.senderId === owner, demo, now);

  test('tiers: member, guest inside the window, none outside, and isActive never lies', async () => {
    await withSchema(nativeUrl, async (pool) => {
      let now = inside;
      const subscriptions = access(pool, () => now);
      await subscriptions.set(identity(timur), true);
      assert.equal(await subscriptions.tier(identity(owner)), 'member', 'bootstrap member');
      assert.equal(await subscriptions.tier(identity(timur)), 'member');
      assert.equal(await subscriptions.tier(identity(aliya)), 'guest');
      assert.equal(await subscriptions.isActive(identity(aliya)), false, 'a guest is not a member');
      assert.equal(await subscriptions.hasAgentAccess(identity(aliya)), true);
      assert.equal(await subscriptions.tier({ provider: 'whatsapp', accountId: account, senderId: aliya }), 'none');
      await subscriptions.set(identity(timur), false);
      assert.equal(await subscriptions.tier(identity(timur)), 'guest', 'a removed member is just a guest during the window');
      assert.equal(await subscriptions.isActive(identity(timur)), false);
      now = outside;
      assert.equal(await subscriptions.tier(identity(aliya)), 'none');
      assert.equal(await subscriptions.hasAgentAccess(identity(aliya)), false);
      assert.equal(await subscriptions.tier(identity(owner)), 'member');
      assert.equal(await access(pool, () => inside, null).tier(identity(aliya)), 'none', 'feature off');
    });
  });

  test('/digest_on in a group stays members-only: a demo guest cannot switch a digest on', async () => {
    await withSchema(nativeUrl, async (pool) => {
      const subscriptions = access(pool, () => inside);
      await subscriptions.set(identity(timur), true);
      const sent: string[] = [];
      const { service } = configuredGroupDigest({ pool, key, token: '777:disposable', accountId: account, subscriptions,
        bot: { botUsername: async () => 'demo_bot', sendGroupText: async (_chat: string, text: string) => { sent.push(text); } } as never });
      const chat = { id: -1001234500002, type: 'supergroup', title: 'Тестовая группа' };
      let next = 5000;
      const say = async (from: string, text: string) => {
        const id = next++;
        await service.handleUpdate({ update_id: id, message: { message_id: id, chat, from: { id: Number(from), is_bot: false, first_name: 'Алия' },
          date: Math.floor(inside.getTime() / 1000), text } });
        await service.idle();
      };
      const digests = async () => Number((await pool.query('SELECT count(*) FROM telegram_group_digests')).rows[0].count);
      assert.equal(await subscriptions.tier(identity(aliya)), 'guest');
      await say(aliya, '/digest_on');
      assert.equal(await digests(), 0);
      assert.deepEqual(sent, [notMemberText], 'a guest is told it is members-only and nothing is switched on');
      await say(timur, '/digest_on');
      assert.equal(await digests(), 1);
      assert.equal(sent.length, 2);
    });
  });

  test('a guest is limited per guest and in total, members are never counted, and replays do not double count', async () => {
    await withSchema(nativeUrl, async (pool) => {
      const usage = new DemoGuestUsage(pool, key);
      const limits = { perGuest: 3, total: 5 };
      const subject = (id: string) => privacySubject(key, 'telegram', account, id);
      const consume = (id: string, n: string) => usage.consume(window, subject(id), usage.eventKey(account, n), limits);
      assert.equal(await consume(aliya, '1'), 'ok');
      assert.equal(await consume(aliya, '1'), 'ok', 'the same event again is a replay');
      assert.equal((await usage.summary(window)).requests, 1);
      assert.equal(await consume(aliya, '2'), 'ok');
      assert.equal(await consume(aliya, '3'), 'ok');
      assert.equal(await consume(aliya, '4'), 'guest-limit');
      assert.equal(await consume(aliya, '4'), 'guest-limit', 'a refused event is not recorded');
      assert.equal(await consume(timur, '5'), 'ok');
      assert.equal(await consume(timur, '6'), 'ok');
      assert.equal(await consume(timur, '7'), 'total-limit');
      assert.deepEqual(await usage.summary(window), { guests: 2, requests: 5 });
      // A new window starts from zero.
      const next = { from: new Date('2026-12-20T00:00:00+05:00'), until: new Date('2026-12-20T20:00:00+05:00') };
      assert.equal(await usage.consume(next, subject(aliya), usage.eventKey(account, '8'), limits), 'ok');
      const { rows } = await pool.query('SELECT * FROM demo_guest_usage');
      assert.ok(JSON.stringify(rows).indexOf(aliya) < 0 && JSON.stringify(rows).indexOf(timur) < 0, 'no raw Telegram ID is stored');
      assert.ok(rows.every((row) => /^[0-9a-f]{64}$/u.test(row.subject_key)));
      await usage.purge(new Date('2027-01-01T00:00:00Z'));
      assert.equal(Number((await pool.query('SELECT count(*) FROM demo_guest_usage')).rows[0].count), 0);
    });
  });

  test('concurrent requests cannot overshoot the per-guest or the total cap', async () => {
    await withSchema(nativeUrl, async (pool) => {
      const usage = new DemoGuestUsage(pool, key);
      const limits = { perGuest: 4, total: 10 };
      const guests = Array.from({ length: 6 }, (_, index) => String(100000100 + index));
      const jobs = guests.flatMap((id) => Array.from({ length: 8 }, (_, n) =>
        usage.consume(window, privacySubject(key, 'telegram', account, id), usage.eventKey(account, `${id}:${n}`), limits)));
      const results = await Promise.all(jobs);
      assert.equal(results.filter((result) => result === 'ok').length, 10);
      const summary = await usage.summary(window);
      assert.equal(summary.requests, 10);
      const { rows } = await pool.query('SELECT requests FROM demo_guest_usage');
      assert.ok(rows.every((row) => row.requests <= 4));
      assert.equal(rows.reduce((sum, row) => sum + row.requests, 0), 10);

      // One guest hammering alone stops exactly at their cap.
      const solo = Array.from({ length: 30 }, (_, n) => usage.consume(
        { from: new Date('2026-12-21T00:00:00+05:00'), until: new Date('2026-12-21T12:00:00+05:00') },
        privacySubject(key, 'telegram', account, aliya), usage.eventKey(account, `solo:${n}`), { perGuest: 7, total: 100 }));
      assert.equal((await Promise.all(solo)).filter((result) => result === 'ok').length, 7);
    });
  });

  test('owner commands: the owner can manage access, everyone else falls through', async () => {
    await withSchema(nativeUrl, async (pool) => {
      let now = inside;
      const subscriptions = access(pool, () => now);
      const usage = new DemoGuestUsage(pool, key);
      const logs: string[] = [];
      const options: OwnerAccessOptions = { ownerId: owner, accountId: account, subscriptions, bootstrap: [owner], usage,
        limits: { perGuest: 25, total: 400 }, now: () => now, log: (message) => logs.push(message) };
      const run = (senderId: string, text: string, extra: Partial<ChannelEvent> = {}) =>
        ownerAccessCommand(textEvent(senderId, text, extra), options);

      assert.match((await run(owner, `/access_add ${aliya}`))!.text, /granted/u);
      assert.equal(await subscriptions.isActive(identity(aliya)), true);
      assert.match((await run(owner, `/access_status ${aliya}`))!.text, /Member/u);
      assert.match((await run(owner, `/access_status ${timur}`))!.text, /guest/u);
      now = outside;
      assert.equal((await run(owner, `/access_status ${timur}`))!.text, 'No access.');
      now = inside;
      assert.match((await run(owner, `/access_remove ${aliya}`))!.text, /removed/u);
      assert.equal(await subscriptions.isActive(identity(aliya)), false);
      await run(owner, `/access_add@demo_bot ${timur}`);
      assert.equal(await subscriptions.isActive(identity(timur)), true);
      assert.ok(logs.length === 3 && logs.every((line) => !/\d{6,}/u.test(line)), 'access changes are logged without IDs');

      const list = (await run(owner, '/access_list'))!.text;
      assert.ok(list.startsWith('Members: 2'));
      assert.ok(list.includes(owner) && list.includes(timur) && !list.includes(aliya));
      assert.match(list, /Demo window: open/u);
      assert.match(list, /Ends: 23:59 on 14 December \(Asia\/Almaty\)/u);
      assert.match(list, /Guest requests: 0 \/ 400/u);

      // Owner cannot lock themselves out, and bad IDs change nothing.
      assert.match((await run(owner, `/access_remove ${owner}`))!.text, /cannot be removed/u);
      assert.equal(await subscriptions.isActive(identity(owner)), true);
      for (const bad of ['/access_add', '/access_add abc', '/access_add 0', '/access_add 012', '/access_add -5', '/access_add @aliya',
        `/access_add ${'9'.repeat(21)}`, `/access_add ${aliya} ${timur}`, '/access_remove 1; DROP TABLE x']) {
        assert.match((await run(owner, bad))!.text, /Use \/access_(add|remove)/u, bad);
      }
      assert.equal(await subscriptions.isActive(identity(aliya)), false);

      // Anyone else: no reply, no change, nothing revealed. A forged name or another chat does not help either.
      for (const sender of [aliya, timur, '100000999']) {
        assert.equal(await run(sender, `/access_add ${sender}`), null);
        assert.equal(await run(sender, '/access_list'), null);
        assert.equal(await run(sender, `/access_status ${owner}`), null);
      }
      assert.equal(await subscriptions.isActive(identity('100000999')), false);
      assert.equal(await run(owner, `/access_add ${aliya}`, { chatId: '-100123' }), null, 'only the private chat');
      assert.equal(await run(owner, `/access_add ${aliya}`, { provenance: 'forwarded' }), null);
      assert.equal(await run(owner, 'hello'), null);
      assert.equal(await ownerAccessCommand(textEvent(owner, '/access_list'), { ...options, ownerId: null }), null, 'unset owner disables the commands');
    });
  });
}
