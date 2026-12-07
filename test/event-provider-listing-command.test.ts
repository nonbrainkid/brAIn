import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChannelEvent } from '../src/channels.js';
import { eventProviderListingCommand } from '../src/event-provider-listing-command.js';
import { SubscriptionInactiveError } from '../src/subscriptions.js';

type Options = Parameters<typeof eventProviderListingCommand>[1];
type Listing = NonNullable<Awaited<ReturnType<Options['store']['get']>>>;
type Overrides = Partial<Omit<Options, 'store'>> & { store?: Partial<Options['store']> };

const listing: Listing = {
  role: 'photographer',
  city: 'Алматы',
  name: 'Aida Photo',
  sourceUrl: 'https://example.com/fixture-portfolio',
  expiresAt: '2026-12-31T05:45:00.000Z',
};
const publish = `/provider-publish photographer | ${listing.city} | ${listing.name} | ${listing.sourceUrl}`;

function event(text: string, overrides: Partial<ChannelEvent> = {}): ChannelEvent {
  return { provider: 'telegram', accountId: 'pilot-fixture', chatId: '101', senderId: '101', eventId: '1',
    receivedAt: '2026-12-01T05:45:00.000Z', provenance: 'direct', input: { kind: 'text', text }, ...overrides };
}

function fixture({ store, ...overrides }: Overrides = {}): Options {
  return {
    store: {
      write: async () => assert.fail('Unexpected write'),
      get: async () => assert.fail('Unexpected read'),
      ...store,
    },
    language: async () => undefined,
    checkLease: async () => {},
    isActive: async () => assert.fail('Unexpected access check'),
    verifyJob: async () => assert.fail('Unexpected job verifier'),
    verifyActiveJob: async () => assert.fail('Unexpected active job verifier'),
    ...overrides,
  };
}

test('only private direct Telegram text can use provider listing commands', async () => {
  const reject = async () => assert.fail('Unexpected dependency call');
  const options = fixture({ checkLease: reject, language: reject });
  for (const input of [
    event('/provider-listings'),
    event('/provider-publish-extra'),
    event('/provider-listing', { chatId: '-22' }),
    event('/provider-listing', { chatId: 'zero', senderId: 'zero' }),
    event('/provider-listing', { provider: 'whatsapp' }),
    event('', { input: { kind: 'voice', fileId: 'voice', durationSeconds: 10 } }),
    event('', { input: { kind: 'decision', callbackId: 'callback', data: '/provider-unlist' } }),
  ]) assert.equal(await eventProviderListingCommand(input, options), null);

  for (const command of ['/provider-listing', publish, '/provider-unlist@brAIn_bot']) {
    assert.equal((await eventProviderListingCommand(event(command, { provenance: 'forwarded' }), options))?.text,
      'Send the provider listing command directly in your private chat with the bot.');
  }
});

test('listing help explains the audience and consent and remains available without access', async () => {
  const reply = await eventProviderListingCommand(event('/provider-listing'), fixture({ store: { get: async (identity) => {
    assert.deepEqual(identity, { accountId: 'pilot-fixture', senderId: '101' });
    return null;
  } } }));
  assert.match(reply?.text ?? '', /^No provider listing is published\./u);
  assert.match(reply?.text ?? '', /Active participants of this bot can see your role, city, display name and public link for 30 days\./u);
  assert.match(reply?.text ?? '', /Contact and availability for an event require separate consent\./u);
  assert.match(reply?.text ?? '', /\/provider-publish.*\/provider-unlist/su);
  assert.equal(reply?.buttons, undefined);
});

test('inspection shows only the owner profile and its explicit UTC expiration with the selected language', async () => {
  const options = fixture({ store: { get: async () => listing }, language: async () => 'ru', isActive: async () => true });
  const reply = await eventProviderListingCommand(event('/PROVIDER-LISTING@brAIn_bot', { languageHint: 'en' }), options);
  assert.match(reply?.text ?? '', /^Профиль исполнителя опубликован\./u);
  assert.match(reply?.text ?? '', /Aida Photo · Фотограф · Алматы\nhttps:\/\/example\.com\/fixture-portfolio/u);
  assert.match(reply?.text ?? '', /2026-12-31 05:45 UTC/u);
  assert.match(reply?.text ?? '', /участники этого бота/u);
  const hidden = await eventProviderListingCommand(event('/provider-listing'), { ...options, isActive: async () => false });
  assert.match(hidden?.text ?? '', /его не видно в поиске/u);
  const kazakh = await eventProviderListingCommand(event('/provider-listing', { languageHint: 'kk' }),
    fixture({ store: { get: async () => null } }));
  assert.match(kazakh?.text ?? '', /^Жарияланған орындаушы профилі жоқ\./u);
});

test('malformed fields and non-public links never inspect or mutate the profile', async () => {
  const options = fixture();
  for (const invalid of ['/provider-publish', publish + ' | extra', publish.replace('photographer', 'catering'),
    publish.replace('https://', 'http://'), publish.replace('example.com', '127.0.0.1'), publish + '?source=private']) {
    assert.match((await eventProviderListingCommand(event(invalid), options))?.text ?? '',
      /^Use four fields and a public HTTPS link\./u);
  }
  for (const invalid of ['/provider-listing someone', '/provider-unlist another']) {
    assert.match((await eventProviderListingCommand(event(invalid), options))?.text ?? '',
      /^Use \/provider-listing/u);
  }
});

test('typed publish normalizes fields and passes the active verifier to the store', async () => {
  const input = event('/PROVIDER-PUBLISH@brAIn_bot PHOTOGRAPHER | Алматы | Aida Photo | https://EXAMPLE.com/fixture-portfolio');
  const calls: string[] = [];
  const options = fixture({
    checkLease: async () => { calls.push('lease'); },
    isActive: async () => { calls.push('intake-access'); return true; },
    verifyActiveJob: async () => {},
    store: { write: async (job, publication, verify) => {
      calls.push('write');
      assert.equal(job, input);
      assert.deepEqual(publication, {
        role: listing.role, city: listing.city, name: listing.name, sourceUrl: listing.sourceUrl,
      });
      assert.equal(verify, options.verifyActiveJob);
      return 'published';
    } },
  });
  const reply = await eventProviderListingCommand(input, options);
  assert.deepEqual(calls, ['lease', 'intake-access', 'lease', 'write', 'lease']);
  assert.match(reply?.text ?? '', /^Provider listing published for 30 days\./u);
  assert.match(reply?.text ?? '', /Aida Photo · Photographer · Алматы\nhttps:\/\/example\.com\/fixture-portfolio/u);
  assert.match(reply?.text ?? '', /Active participants of this bot.*30 days\./u);
  assert.match(reply?.text ?? '', /separate consent.*\/provider-unlist/su);
  assert.equal(reply?.buttons, undefined);
});

test('publish denied at intake, after access revocation, or as an older operation never claims publication', async () => {
  const denied = 'Publishing a provider listing requires active brAIn access.';
  assert.equal((await eventProviderListingCommand(event(publish), fixture({ isActive: async () => false })))?.text, denied);
  const revoked = fixture({ isActive: async () => true, store: { write: async () => { throw new SubscriptionInactiveError(); } } });
  assert.equal((await eventProviderListingCommand(event(publish), revoked))?.text, denied);
  const stale = fixture({ isActive: async () => true, store: { write: async () => 'stale' } });
  assert.equal((await eventProviderListingCommand(event(publish), stale))?.text,
    'This listing change is no longer current. Check /provider-listing.');
});

test('withdrawal remains available and uses only the job verifier, including replay and stale results', async () => {
  const operations = ['unpublished', 'unpublished', 'stale'] as const;
  const messages = ['Provider listing removed.', 'Provider listing removed.', 'This listing change is no longer current. Check /provider-listing.'];
  const input = event('/provider-unlist@brAIn_bot');
  let count = 0;
  const options = fixture({
    verifyJob: async () => {},
    store: { write: async (job, publication, verify) => {
      assert.equal(job, input);
      assert.equal(publication, null);
      assert.equal(verify, options.verifyJob);
      const operation = operations[count++];
      assert.ok(operation);
      return operation;
    } },
  });
  for (const message of messages) assert.equal((await eventProviderListingCommand(input, options))?.text, message);
});
