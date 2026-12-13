import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Journal, JournalAction } from '../src/action-journal.js';
import type { ConversationTurn, Entry, Plan, PlannerInput, Workspace } from '../src/agent-contracts.js';
import { BrainAgent, type AgentAccount } from '../src/agent.js';
import type { ChannelEvent } from '../src/channels.js';
import type { Conversations } from '../src/conversation-memory.js';
import { conversationLanguage, detectLanguage, resolveReplyLanguage } from '../src/reply-language.js';
import { profileLanguage } from '../src/telegram-profiles.js';

// Stage 0 bug 4 from docs/SMART_PLANNER.md: language-neutral messages never switch the reply language.
const russian: ConversationTurn[] = [
  { role: 'user', text: 'Добавь встречу с другой группой на завтра', receivedAt: '2026-12-12T08:00:00.000Z' },
  { role: 'assistant', text: 'На какое время?', receivedAt: '2026-12-12T08:00:00.000Z' },
];
const paragraph = 'Please remind me to send the report to the whole team after the lecture, and add it to my calendar for tomorrow.';

test('times, numbers, emoji, slang and empty input say no language', () => {
  for (const neutral of ['14:00', '23.12', '15', 'ok', 'neegy', '👍', '', '   ', '14:00 👍']) {
    assert.equal(detectLanguage(neutral), undefined, neutral);
    assert.equal(detectLanguage(neutral, 'ru'), undefined, neutral);
  }
  assert.equal(detectLanguage('Добавь на завтра'), 'ru');
  assert.equal(detectLanguage('Ертең кездесу қос'), 'kk');
  assert.equal(detectLanguage(paragraph, 'ru'), 'en');
  assert.equal(detectLanguage('add it to exactly that time neegy', 'ru'), undefined, 'a short English line is not enough to switch');
});

test('in a Russian conversation neutral messages keep Russian and a real English paragraph switches', () => {
  assert.equal(conversationLanguage(russian), 'ru');
  for (const neutral of ['14:00', 'ok', 'neegy', '👍', 'add it to exactly that time neegy']) {
    assert.equal(resolveReplyLanguage({ text: neutral, turns: russian, hint: 'en' }), 'ru', neutral);
  }
  assert.equal(resolveReplyLanguage({ text: paragraph, turns: russian }), 'en');
  // A chosen language wins; with no conversation the Telegram hint, then English, apply.
  assert.equal(resolveReplyLanguage({ configured: 'kk', text: paragraph, turns: russian }), 'kk');
  assert.equal(resolveReplyLanguage({ text: '14:00', hint: 'ru' }), 'ru');
  assert.equal(resolveReplyLanguage({ text: '14:00' }), 'en');
});

test('the planner is asked to answer in the conversation language, and clear messages are remembered for reminders', async () => {
  const actions: JournalAction[] = [];
  const journal: Journal = {
    find: async () => null,
    get: async () => null,
    prepare: async (_event, data) => { const action = { ...structuredClone(data), id: randomUUID(), ownerKey: 'o', version: 0 }; actions.push(action); return action; },
    save: async (previous, data) => ({ ...structuredClone(data), id: previous.id, ownerKey: previous.ownerKey, version: previous.version + 1 }),
  };
  const conversations: Conversations = { recent: async () => structuredClone(russian), save: async () => {}, purge: async () => {} };
  const workspace = { findByTitle: async () => [] } as unknown as Workspace;
  const asked: (PlannerInput['replyLanguage'])[] = [];
  const agent = new BrainAgent({ plan: async (input): Promise<Plan> => { asked.push(input.replyLanguage); throw new Error('stop'); } }, journal,
    () => Date.parse('2026-12-12T08:05:00.000Z'), undefined, conversations);
  const observed: string[] = [];
  const account: AgentAccount = { workspace: workspace as Workspace, timezone: 'Asia/Almaty', observeLanguage: async (language) => { observed.push(language); } };
  const send = (id: string, words: string) => agent.respond({ provider: 'telegram', accountId: 'lang-test', senderId: '701', chatId: '701',
    eventId: id, receivedAt: '2026-12-12T08:05:00.000Z', provenance: 'direct', input: { kind: 'text', text: words } }, account,
  async () => { throw new Error('No voice'); }).catch(() => undefined);
  for (const [index, words] of ['14:00', 'neegy', '👍'].entries()) await send(String(index), words);
  assert.deepEqual(asked, ['ru', 'ru', 'ru']);
  assert.deepEqual(observed, [], 'neutral messages are not remembered as a language');
  await send('3', paragraph);
  assert.equal(asked[3], 'en');
  await send('4', 'Добавь это на завтра');
  assert.deepEqual(observed, ['en', 'ru']);
  void ({} as Entry);
});

test('reminders and briefings use the chosen language, else the one last written in', () => {
  assert.equal(profileLanguage({ language: 'kk', observedLanguage: 'ru' }), 'kk');
  assert.equal(profileLanguage({ observedLanguage: 'ru' }), 'ru');
  assert.equal(profileLanguage({}), undefined);
});
