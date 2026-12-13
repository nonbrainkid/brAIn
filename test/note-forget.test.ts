import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChannelEvent } from '../src/channels.js';
import { JobLeaseLostError } from '../src/job-lease.js';
import { noteForgetCommand } from '../src/note-forget.js';

const noteId = 'f6109043-33a5-4fca-97c5-3270a4724a23';
const token = '354a53fa-b575-415f-93fa-d57aea30aaf3';
const unexpected = async (): Promise<never> => assert.fail('Unexpected note forget operation');

function event(input: ChannelEvent['input'], overrides: Partial<ChannelEvent> = {}): ChannelEvent {
  return { provider: 'telegram', accountId: 'test', eventId: '100', receivedAt: '2026-11-25T00:00:00.000Z',
    chatId: '10', senderId: '10', provenance: 'direct', input, ...overrides };
}

const preview = (text = `/note-forget ${noteId}`) => event({ kind: 'text', text });
const callback = (data = `nf:${token}`) => event({ kind: 'decision', data, callbackId: 'test-callback' });

const options: Parameters<typeof noteForgetCommand>[1] = {
  subject: 'owner', store: { beginForget: unexpected, confirmForget: unexpected },
  checkLease: unexpected, verifyJob: unexpected, scrub: unexpected,
};

test('note forget command previews the owner-scoped note and emits a bounded opaque callback', async () => {
  const order: string[] = [];
  const reply = await noteForgetCommand(preview(`/note-forget@Brain_Bot ${noteId.toUpperCase()}`), {
    ...options,
    store: { ...options.store, beginForget: async (subject, id) => {
      assert.deepEqual([subject, id], ['owner', noteId]);
      order.push('preview');
      return { token, title: 'План\nдоставки' };
    } },
    checkLease: async () => { order.push('lease'); },
  });
  assert.deepEqual(order, ['lease', 'preview', 'lease']);
  assert.match(reply?.text ?? '', /«План доставки»/u);
  assert.match(reply?.text ?? '', /Telegram.*Google Docs останутся/u);
  assert.match(reply?.text ?? '', /10 минут/u);
  assert.deepEqual(reply?.buttons, [{ text: 'Удалить заметку', data: `nf:${token}` }]);
  assert.ok(Buffer.byteLength(reply!.buttons![0]!.data, 'utf8') <= 64);
});

test('note forget rejects forwarded, cross-chat, WhatsApp, unrelated, or malformed requests before storage', async () => {
  for (const input of [preview(), callback()]) {
    for (const overrides of [{ provenance: 'forwarded' as const }, { chatId: '11' },
      { provider: 'whatsapp' as const }, { chatId: 'group', senderId: 'group' }]) {
      assert.equal(await noteForgetCommand({ ...input, ...overrides }, options), null);
    }
  }
  assert.equal(await noteForgetCommand(preview('/note-forget-other'), options), null);
  assert.equal(await noteForgetCommand(callback(`n:o:${noteId}`), options), null);
  assert.match((await noteForgetCommand(preview(`/note-forget ${noteId} extra`), options))?.text ?? '', /Формат/u);
  for (const data of ['nf:', 'nf:wrong', `nf:${token.toUpperCase()}`, `nf:${token}:1`]) {
    assert.match((await noteForgetCommand(callback(data), options))?.text ?? '', /недоступно/u);
  }
});

test('note forget consumes only a current owner confirmation through the lease-checked store', async () => {
  for (const [outcome, pattern] of [['forgotten', /удалена/u], ['changed', /изменилась/u], ['unavailable', /недоступно/u]] as const) {
    const order: string[] = [];
    const response = await noteForgetCommand(callback(), {
      ...options,
      checkLease: async () => { order.push('lease'); },
      store: { ...options.store, confirmForget: async (subject, received, hooks) => {
        assert.equal(subject, options.subject);
        assert.equal(received, token);
        assert.equal(hooks.verifyJob, options.verifyJob);
        assert.equal(hooks.scrub, options.scrub);
        order.push('confirmation');
        return outcome;
      } },
    });
    assert.deepEqual(order, ['lease', 'confirmation', 'lease']);
    assert.match(response?.text ?? '', pattern);
    assert.equal(response?.buttons, undefined);
  }
});

test('note forget withholds previews and replies across lease loss', async () => {
  for (const request of [preview(), callback()]) {
    for (const loseAt of [1, 2]) {
      let checks = 0;
      let calls = 0;
      await assert.rejects(noteForgetCommand(request, {
        ...options,
        checkLease: async () => { if (++checks === loseAt) throw new JobLeaseLostError(); },
        store: {
          beginForget: async () => { calls++; return null; },
          confirmForget: async () => { calls++; return 'forgotten'; },
        },
      }), JobLeaseLostError);
      assert.equal(calls, loseAt - 1);
    }
  }
});
