import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { agentMessages } from '../src/agent-messages.js';
import type { ChannelEvent } from '../src/channels.js';
import {
  commandFromReply, commandPromptMac, commandPromptText, commandSpecs, maxCommandLength, nilUuid, normalizeCommandText, parseCommandPrompt,
  shortId, tap,
} from '../src/commands.js';
import { parseNoteCommand, SecondBrain } from '../src/second-brain.js';
import { finishTappedCommand, type PrefixResolver } from '../src/short-ids.js';
import { parseTelegramUpdate } from '../src/telegram.js';

const noteA = '322c609e-18d1-4db0-b161-f655d1e48cc3';
const noteB = '322c609e-77aa-4c11-8d22-0123456789ab';
const other = '0a1b2c3d-1111-4222-8333-444455556666';

test('every command name fits Telegram, with room for a short id', () => {
  for (const spec of commandSpecs) {
    assert.match(spec.name, /^[a-z0-9_]{1,32}$/u, spec.name);
    assert.ok(!spec.name.includes('-'));
    if (!spec.id) continue;
    // The 12-character form used in lists of ambiguous short ids must fit as well.
    assert.ok(spec.name.length + 1 + 12 <= maxCommandLength, `${spec.name} is too long for a 12-character id`);
    const tail = '_'.repeat(0) + Array.from({ length: spec.numbers }, () => '_99').join('');
    assert.ok(spec.name.length + 1 + 8 + tail.length <= maxCommandLength, `${spec.name} is too long with its numbers`);
    for (const word of spec.words) assert.ok(spec.name.length + 1 + 8 + 1 + word.length <= maxCommandLength, `${spec.name}_${word}`);
  }
});

test('the hyphen and the underscore forms reach the handlers as the same command, also with the bot name', () => {
  assert.equal(normalizeCommandText('/note-show 322c609e'), '/note-show 322c609e');
  assert.equal(normalizeCommandText('/note_show 322c609e'), '/note-show 322c609e');
  assert.equal(normalizeCommandText(`/note_show ${noteA}`), `/note-show ${noteA}`);
  assert.equal(normalizeCommandText(`/NOTE_SHOW@Brain_Bot ${noteA}`), `/note-show ${noteA}`);
  assert.equal(normalizeCommandText('/delete_my_data'), '/delete-my-data');
  assert.equal(normalizeCommandText('/delete-my-data@Brain_Bot'), '/delete-my-data');
  assert.equal(normalizeCommandText('/note@Brain_Bot hello\nthere'), '/note hello\nthere');
  assert.equal(normalizeCommandText('/event_send_request_322c609e'), '/event-send-request 322c609e');
  assert.equal(normalizeCommandText('/meet_group_cancel_322c609e@Brain_Bot'), '/meet-group-cancel 322c609e');
});

test('a tapped command carries its target and optional numbers or words inside the name', () => {
  assert.equal(normalizeCommandText('/note_show_322c609e'), '/note-show 322c609e');
  assert.equal(normalizeCommandText('/note_original_322c609e_2'), '/note-original 322c609e 2');
  assert.equal(normalizeCommandText('/note_show_322c609e18d1'), '/note-show 322c609e18d1');
  assert.equal(normalizeCommandText('/note_rewrite_322c609e_polished'), '/note-rewrite 322c609e polished');
  assert.equal(normalizeCommandText('/meet_group_book_322c609e_2_5'), '/meet-group-book 322c609e 2 5');
  assert.equal(normalizeCommandText('/event_issue_alerts_322c609e_off'), '/event-issue-alerts 322c609e off');
  assert.equal(normalizeCommandText('/note_show_322c609e text after'), '/note-show 322c609e text after');
  // Not a known target, number or word: the text is left alone and the handler answers as for any unknown command.
  for (const text of ['/note_show_322c609', '/note_show_322c609e_2_3', '/note_show_322c609e_polished', '/note_show_ZZZZZZZZ',
    '/event_run_plan_322c609e', '/note_style_322c609e']) assert.equal(normalizeCommandText(text), text);
});

test('group digest commands and ordinary text are never rewritten', () => {
  for (const text of ['/summary', '/digest_on', '/digest_off@Brain_Bot', '/access_add 123', '/notes', '/remind 2026-12-01 10:00 x',
    'note_show_322c609e', 'Say /note-show please', '/unknown_command_322c609e']) {
    assert.equal(normalizeCommandText(text), text);
  }
});

test('Telegram events carry the normalised command', () => {
  const message = (text: string) => ({ update_id: 1, message: { chat: { id: 5, type: 'private' }, from: { id: 5 }, date: 1_800_000_000, text } });
  assert.deepEqual(parseTelegramUpdate(message('/note_show_322c609e'), 'bot', '900')?.input, { kind: 'text', text: '/note-show 322c609e' });
  assert.deepEqual(parseTelegramUpdate(message('/note-show@Brain_Bot 322c609e'), 'bot', '900')?.input, { kind: 'text', text: '/note-show 322c609e' });
  assert.deepEqual(parseTelegramUpdate(message('/digest_on'), 'bot', '900')?.input, { kind: 'text', text: '/digest_on' });
});

test('a printed tappable command is exactly the canonical name plus the first eight lowercase hex characters', () => {
  assert.equal(shortId(noteA.toUpperCase()), '322c609e');
  assert.equal(tap('note_show', noteA), '/note_show_322c609e');
  assert.equal(tap('note_original', noteA, 2), '/note_original_322c609e_2');
  assert.equal(tap('note_show', 'not-a-uuid'), '/note_show not-a-uuid');
  for (const spec of commandSpecs.filter((candidate) => candidate.id)) assert.ok(tap(spec.name, noteA).length <= maxCommandLength + 1);
});

const sourceFiles = async () => (await readdir(new URL('../../src', import.meta.url))).filter((name) => name.endsWith('.ts') && name !== 'commands.ts');

test('no printed text offers a hyphenated command, and none is longer than Telegram allows', async () => {
  const hyphenated = commandSpecs.map((spec) => spec.legacy).filter((name) => name.includes('-')).sort((a, b) => b.length - a.length);
  const pattern = new RegExp(`(?:(?<![\\w/.:\\\\-])|(?<=\\\\n))/(${hyphenated.join('|')})(?![\\w-])`, 'u');
  const offenders: string[] = [];
  for (const name of await sourceFiles()) {
    const lines = (await readFile(new URL(`../../src/${name}`, import.meta.url), 'utf8')).split('\n');
    lines.forEach((line, index) => {
      // Matching code (a regular expression with an escaped slash) and commands built for a handler may keep the hyphen.
      if (/^\s*(import|export .* from)\b/u.test(line) || line.includes('\\/') || line.includes('// internal-command')) return;
      if (pattern.test(line)) offenders.push(`${name}:${index + 1}: ${line.trim().slice(0, 120)}`);
    });
  }
  assert.deepEqual(offenders, []);
  const tooLong = /(?<![\w/.:\\-])\/[A-Za-z0-9_]{33,}/u;
  for (const name of await sourceFiles()) {
    const text = await readFile(new URL(`../../src/${name}`, import.meta.url), 'utf8');
    assert.ok(!tooLong.test(text.split('\n').filter((line) => !/^\s*(import|export .* from)\b/u.test(line)).join('\n')), name);
  }
});

test('the message tables in every language hold no hyphenated command and no overlong command', () => {
  const found: string[] = [];
  const visit = (value: unknown, path: string, depth = 0) => {
    if (depth > 6 || value === null) return;
    if (typeof value === 'string') {
      for (const match of value.matchAll(/(?<![\w/.:\\-])\/([A-Za-z][A-Za-z0-9_-]*)/gu)) {
        const word = match[1]!;
        if (word.includes('-') || word.length > maxCommandLength) found.push(`${path}: /${word}`);
      }
    } else if (typeof value === 'function') {
      // Builders take a few arguments of known shapes; try the usual ones.
      for (const args of [['x'], ['x', 'y'], [{ kind: 'reminder', minutes: 10 }, 'UTC']]) {
        try { visit((value as (...input: unknown[]) => unknown)(...args), `${path}()`, depth + 1); } catch { /* wrong argument shape */ }
      }
    } else if (typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) visit(child, `${path}.${key}`, depth + 1);
    }
  };
  for (const language of ['en', 'ru', 'kk'] as const) visit(agentMessages(language), language);
  assert.deepEqual(found, []);
});

// Resolvers that behave like the stores: each is bound to one owner and sees only that owner's records.
const records: Record<string, string[]> = { alice: [noteA, noteB, other], bob: ['9f8e7d6c-1234-4abc-8def-000000000001'] };
const resolverFor = (owner: string): PrefixResolver => async (prefix, limit) =>
  (records[owner] ?? []).filter((id) => id.replaceAll('-', '').startsWith(prefix)).slice(0, limit);

const event = (text: string): ChannelEvent => ({ provider: 'telegram', accountId: 'bot', eventId: '1', receivedAt: '2026-12-10T10:00:00.000Z',
  chatId: '5', senderId: '5', provenance: 'direct', input: { kind: 'text', text } });
const testKey = Buffer.alloc(32, 7);
const finish = (text: string, owner: string, active = true) => finishTappedCommand(event(text), {
  language: async () => 'ru', active: async () => active, resolvers: { note: resolverFor(owner) }, promptKey: testKey });
const textOf = (result: Awaited<ReturnType<typeof finish>>) => 'event' in result && result.event.input.kind === 'text' ? result.event.input.text : null;

test('a short id resolves to the full id of the requester\'s own record', async () => {
  assert.equal(textOf(await finish('/note-show 0a1b2c3d', 'alice')), `/note-show ${other}`);
  assert.equal(textOf(await finish('/note-show 0a1b2c3d 2', 'alice')), `/note-show ${other} 2`);
  assert.equal(textOf(await finish('/note-show 0a1b2c3d', 'bob', true)), `/note-show ${nilUuid}`);
});

test('someone else\'s short id, an unknown one and a lookup without access all answer like a full id that does not exist', async () => {
  const missing = `/note-show ${nilUuid}`;
  assert.equal(textOf(await finish('/note-show 9f8e7d6c', 'alice')), missing);
  assert.equal(textOf(await finish('/note-show deadbeef', 'alice')), missing);
  let looked = false;
  const inactive = await finishTappedCommand(event('/note-show 0a1b2c3d'), { language: async () => 'ru', active: async () => false,
    resolvers: { note: async () => { looked = true; return [other]; } } });
  assert.equal(textOf(inactive), missing);
  assert.equal(looked, false);
});

test('an ambiguous short id lists longer tappable ids instead of guessing', async () => {
  const result = await finish('/note-show 322c609e', 'alice');
  assert.ok('reply' in result);
  const lines = result.reply.text.split('\n');
  assert.deepEqual(lines.slice(1), ['/note_show_322c609e18d1', '/note_show_322c609e77aa']);
  for (const line of lines.slice(1)) assert.ok(line.length <= 33);
  // The longer ids resolve to exactly one record each.
  assert.equal(textOf(await finish(normalizeCommandText(lines[1]!), 'alice')), `/note-show ${noteA}`);
  assert.equal(textOf(await finish(normalizeCommandText(lines[2]!), 'alice')), `/note-show ${noteB}`);
  // The page is kept in the list.
  const paged = await finish('/note-original 322c609e 3', 'alice');
  assert.ok('reply' in paged && paged.reply.text.includes('/note_original_322c609e18d1_3'));
});

test('the full uuid forms keep working', async () => {
  for (const form of [`/note-show ${noteA}`, normalizeCommandText(`/note_show ${noteA}`)]) {
    assert.equal(textOf(await finish(form, 'alice')), `/note-show ${noteA}`);
  }
});

test('a short id is resolved only within the owner scope of the database stores', { skip: !process.env.BRAIN_TEST_DATABASE_URL }, async () => {
  const url = process.env.BRAIN_TEST_DATABASE_URL!;
  const schema = `short_ids_${randomBytes(6).toString('hex')}`;
  const owner = new pg.Pool({ connectionString: url });
  const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  try {
    await owner.query(`CREATE SCHEMA ${schema}`);
    await pool.query(await readFile(new URL('../../migrations/018_second_brain.sql', import.meta.url), 'utf8'));
    const brain = new SecondBrain(pool, randomBytes(32));
    const insert = async (subject: string, id: string, status = 'open') => pool.query(`
      INSERT INTO second_brain_notes (subject_key, id, operation_key, sealed_note, search_keys, status, received_at)
      VALUES ($1, $2, $3, $4, '{}', $5, now())
    `, [subject, id, `op-${id}`, Buffer.from('sealed'), status]);
    await insert('alice', noteA);
    await insert('alice', noteB);
    await insert('alice', other, 'cancelled');
    await insert('bob', '0a1b2c3d-9999-4999-8999-999999999999');
    assert.deepEqual(await brain.idsByPrefix('alice', '0a1b2c3d'), []);
    assert.deepEqual(await brain.idsByPrefix('bob', '0a1b2c3d'), ['0a1b2c3d-9999-4999-8999-999999999999']);
    assert.deepEqual(await brain.idsByPrefix('alice', '322c609e18d1'), [noteA]);
    assert.deepEqual((await brain.idsByPrefix('alice', '322c609e')).sort(), [noteA, noteB]);
    assert.deepEqual(await brain.idsByPrefix('mallory', '322c609e'), []);
    // The prefix is plain hex: nothing else reaches the query pattern.
    assert.deepEqual(await brain.idsByPrefix('alice', '322c609%'), []);
    assert.deepEqual(await brain.idsByPrefix('alice', '%'), []);
    assert.equal((await brain.idsByPrefix('alice', '322c609e', 1)).length, 1);
  } finally {
    await pool.end();
    try { await owner.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); } finally { await owner.end(); }
  }
});

const who = { accountId: 'bot', senderId: '5', chatId: '5' };
const signed = (name: string, id: string | undefined, language: 'ru' | 'en' | 'kk' = 'ru', owner = who, key = testKey) =>
  commandPromptText(commandSpecs.find((spec) => spec.name === name)!, language, id, commandPromptMac(key, owner, name, id));

test('a bare /note is answered with a signed ForceReply prompt, and the reply is saved exactly like a typed note', async () => {
  const result = await finish('/note', 'alice');
  assert.ok('reply' in result);
  assert.ok(result.reply.bindReplyPrompt);
  assert.equal(result.reply.text, signed('note', undefined));
  assert.ok(result.reply.text.startsWith('Пришли текст заметки ответом на это сообщение\n\n↩ note '));
  // The same command with text, with a mode only or typed with a bot name is not prompted again.
  assert.equal(textOf(await finish('/note buy milk', 'alice')), '/note buy milk');
  const reply = replyTo(result.reply.text, { text: 'clean water is not a mode' });
  const typed = parseNoteCommand((reply?.input as { text: string }).text);
  assert.deepEqual(typed, { kind: 'capture', text: 'clean water is not a mode' });
  // Without the key no prompt is sent at all.
  const keyless = await finishTappedCommand(event('/note'), { language: async () => 'ru', active: async () => true, resolvers: {} });
  assert.deepEqual(keyless, { event: event('/note') });
});

test('a command that needs text after its target prompts with the target inside, and only for the owner\'s own record', async () => {
  const correct = await finish('/note-correct 322c609e18d1', 'alice');
  assert.ok('reply' in correct);
  assert.equal(correct.reply.text, signed('note_correct', '322c609e'));
  assert.ok(correct.reply.text.startsWith('Пришли исправленный текст ответом на это сообщение\n\n↩ note_correct_322c609e '));
  const full = await finish(`/note-correct ${noteA}`, 'alice');
  assert.ok('reply' in full && full.reply.text === signed('note_correct', '322c609e'));
  const english = await finishTappedCommand(event(`/note-correct ${noteA}`), { language: async () => 'en', active: async () => true, resolvers: { note: resolverFor('alice') }, promptKey: testKey });
  assert.ok('reply' in english && english.reply.text.startsWith('Send the corrected text'));
  // Someone else's id, an unknown id or no access: no prompt, so the handler answers "not found" as usual.
  assert.equal(textOf(await finish('/note-correct 9f8e7d6c', 'alice')), `/note-correct ${nilUuid}`);
  assert.equal(textOf(await finish(`/note-correct ${other.replace('0a1b', '0a1c')}`, 'alice')), `/note-correct ${other.replace('0a1b', '0a1c')}`);
  assert.equal(textOf(await finish('/note-correct 0a1b2c3d', 'alice', false)), `/note-correct ${nilUuid}`);
  // With text it runs as typed.
  assert.equal(textOf(await finish('/note-correct 0a1b2c3d fixed text', 'alice')), `/note-correct ${other} fixed text`);
  // A command whose text is optional runs directly.
  assert.equal(textOf(await finish('/note-rewrite 0a1b2c3d', 'alice')), `/note-rewrite ${other}`);
});

test('prompt texts round-trip, in every language, and are rejected when altered', () => {
  const correct = commandSpecs.find((spec) => spec.name === 'note_correct')!;
  for (const language of ['ru', 'en', 'kk'] as const) {
    const text = signed('note_correct', '322c609e', language);
    const parsed = parseCommandPrompt(text, testKey, who);
    assert.equal(parsed?.spec.name, 'note_correct');
    assert.equal(parsed?.id, '322c609e');
    assert.equal(commandFromReply(parsed!, '  new words '), '/note-correct 322c609e new words');
  }
  const good = signed('note_correct', '322c609e');
  const mac = good.split(' ').at(-1)!;
  assert.equal(mac.length, 16);
  for (const bad of ['↩ note_show_322c609e', '↩ note_correct', '↩ note_correct_zzzzzzzz', '↩ nonsense', 'plain text',
    `↩ note_correct_322c609e ${mac}`, `↩ note_correct_322c609f ${mac}`, good.replace(mac, 'A'.repeat(16)), `${good}\nextra`, `Hello\n${good}`, good.replace('Пришли', 'Пошли')]) {
    assert.equal(parseCommandPrompt(bad, testKey, who), null, bad);
  }
  assert.equal(parseCommandPrompt(good, Buffer.alloc(32, 8), who), null);
  const link = commandSpecs.find((spec) => spec.name === 'event_link')!;
  assert.equal(commandFromReply({ spec: link, id: '322c609e' }, 'Anna | https://example.test/a'), '/event-link 322c609e | Anna | https://example.test/a');
  assert.ok(correct.prompt);
});

const botId = '900';
const prompt = (text: string, extra: object = {}) => ({ from: { id: Number(botId), is_bot: true }, chat: { id: 5, type: 'private' }, message_id: 77,
  date: 1_800_000_000, text, ...extra });
const envelope = (message: object) => ({ update_id: 9, message });
function replyTo(promptText: string, content: object, options: { promptExtra?: object; message?: object; bot?: string; key?: Buffer | null; account?: string } = {}) {
  return parseTelegramUpdate(envelope({ chat: { id: 5, type: 'private' }, from: { id: 5 }, date: 1_800_000_060, ...content,
    reply_to_message: prompt(promptText, options.promptExtra), ...options.message }), options.account ?? 'bot', options.bot ?? botId,
  options.key === null ? undefined : options.key ?? testKey);
}
const noteText = signed('note', undefined);

test('a text reply to the bot\'s own prompt becomes the command', () => {
  assert.deepEqual(replyTo(noteText, { text: 'milk and eggs' })?.input, { kind: 'text', text: '/note -- milk and eggs' });
  assert.deepEqual(replyTo(signed('note_correct', '322c609e'), { text: 'fixed' })?.input, { kind: 'text', text: '/note-correct 322c609e fixed' });
  assert.deepEqual(replyTo(signed('event_move', '322c609e', 'en'), { text: '2026-12-20 10:00' })?.input,
    { kind: 'text', text: '/event-move 322c609e 2026-12-20 10:00' });
});

test('a reply from another user, to a non-bot message, to another bot, a forward or an old prompt is only ordinary text', () => {
  const plain = (event: ChannelEvent | null) => event?.input.kind === 'text' && event.input.text === 'milk and eggs';
  // To a message that is not from the bot, or from a different bot.
  assert.ok(plain(replyTo(noteText, { text: 'milk and eggs' }, { promptExtra: { from: { id: 5, is_bot: false } } })));
  assert.ok(plain(replyTo(noteText, { text: 'milk and eggs' }, { promptExtra: { from: { id: 901, is_bot: true } } })));
  assert.ok(plain(replyTo(noteText, { text: 'milk and eggs' }, { bot: '901' })));
  // The prompt belongs to a different chat, or the reply came from a different user than the chat's owner.
  assert.ok(plain(replyTo(noteText, { text: 'milk and eggs' }, { promptExtra: { chat: { id: 6, type: 'private' } } })));
  assert.ok(plain(replyTo(noteText, { text: 'milk and eggs' }, { message: { from: { id: 6 } } })));
  // A forwarded reply, a prompt older than 15 minutes, a prompt from the future and a text that is itself a command.
  assert.ok(plain(replyTo(noteText, { text: 'milk and eggs' }, { message: { forward_origin: { type: 'user' } } })));
  assert.ok(plain(replyTo(noteText, { text: 'milk and eggs' }, { promptExtra: { date: 1_800_000_060 - 15 * 60 - 1 } })));
  assert.ok(plain(replyTo(noteText, { text: 'milk and eggs' }, { promptExtra: { date: 1_800_000_120 } })));
  assert.deepEqual(replyTo(noteText, { text: '/notes milk' })?.input, { kind: 'text', text: '/notes milk' });
  // No key to verify with: a reply is only text.
  assert.ok(plain(replyTo(noteText, { text: 'milk and eggs' }, { key: null })));
  // Exactly 15 minutes is still fresh.
  assert.deepEqual(replyTo(noteText, { text: 'milk' }, { promptExtra: { date: 1_800_000_060 - 15 * 60 } })?.input, { kind: 'text', text: '/note -- milk' });
});

test('a forged mark in a bot message is ignored: wrong mac, text before a valid mark, or a mark made for someone else', () => {
  const plain = (event: ChannelEvent | null) => event?.input.kind === 'text' && event.input.text === '2026-12-20 10:00';
  const move = signed('event_move', '322c609e');
  const mac = move.split(' ').at(-1)!;
  // A relayed supplier reply that ends with a mark in the right format, but without a valid mac.
  const relayed = 'Поставщик пишет: перенесите на вечер\n\n↩ event_move_322c609e';
  assert.ok(plain(replyTo(relayed, { text: '2026-12-20 10:00' })));
  assert.ok(plain(replyTo(`${relayed} ${'A'.repeat(16)}`, { text: '2026-12-20 10:00' })));
  // The valid mark copied under extra text: the whole message must be exactly the prompt.
  assert.ok(plain(replyTo(`Поставщик пишет: перенесите на вечер\n${move}`, { text: '2026-12-20 10:00' })));
  assert.ok(plain(replyTo(`${move}\nещё строка`, { text: '2026-12-20 10:00' })));
  // The mac of another command, another target, another user or another chat does not carry over.
  assert.ok(plain(replyTo(move.replace('event_move_322c609e', 'event_move_322c609f'), { text: '2026-12-20 10:00' })));
  assert.ok(plain(replyTo(signed('meet_move', '322c609e').replace(/ [^ ]+$/u, ` ${mac}`), { text: '2026-12-20 10:00' })));
  assert.ok(plain(replyTo(signed('event_move', '322c609e', 'ru', { ...who, senderId: '6' }), { text: '2026-12-20 10:00' })));
  assert.ok(plain(replyTo(signed('event_move', '322c609e', 'ru', { ...who, chatId: '6' }), { text: '2026-12-20 10:00' })));
  assert.ok(plain(replyTo(signed('event_move', '322c609e', 'ru', { ...who, accountId: 'other-bot' }), { text: '2026-12-20 10:00' })));
  assert.ok(plain(replyTo(signed('event_move', '322c609e', 'ru', who, Buffer.alloc(32, 9)), { text: '2026-12-20 10:00' })));
  // The genuine one still works.
  assert.deepEqual(replyTo(move, { text: '2026-12-20 10:00' })?.input, { kind: 'text', text: '/event-move 322c609e 2026-12-20 10:00' });
});

test('a voice reply to the bot\'s own signed prompt carries that prompt, and only a genuine fresh one', () => {
  const voice = { voice: { file_id: 'fixture-voice', duration: 18 } };
  const reply = replyTo(noteText, voice);
  assert.deepEqual(reply?.input, { kind: 'voice', fileId: 'fixture-voice', durationSeconds: 18 });
  assert.deepEqual(reply?.promptReply, { command: 'note' });
  assert.deepEqual(replyTo(signed('note_correct', '322c609e', 'en'), voice)?.promptReply, { command: 'note_correct', id: '322c609e' });
  // A forged or foreign mark, an old prompt, another chat's prompt, a forward or no key: an ordinary voice message.
  const ordinary = (event: ChannelEvent | null) => event?.input.kind === 'voice' && event.promptReply === undefined;
  assert.ok(ordinary(replyTo(noteText.replace(/ [^ ]+$/u, ` ${'A'.repeat(16)}`), voice)));
  assert.ok(ordinary(replyTo(signed('note', undefined, 'ru', { ...who, senderId: '6' }), voice)));
  assert.ok(ordinary(replyTo(noteText, voice, { promptExtra: { date: 1_800_000_060 - 15 * 60 - 1 } })));
  assert.ok(ordinary(replyTo(noteText, voice, { promptExtra: { chat: { id: 6, type: 'private' } } })));
  assert.ok(ordinary(replyTo(noteText, voice, { message: { forward_origin: { type: 'user' } } })));
  assert.ok(ordinary(replyTo(noteText, voice, { key: null })));
  assert.ok(ordinary(parseTelegramUpdate(envelope({ chat: { id: 5, type: 'private' }, from: { id: 5 }, date: 1_800_000_060, ...voice }),
    'bot', botId, testKey)));
});

test('a photo sent in reply to a prompt is still only a photo', () => {
  const event = replyTo(noteText, { photo: [{ file_id: 'fixture-photo', width: 10, height: 10 }], caption: 'milk' });
  assert.equal(event?.input.kind, 'photo');
  assert.equal(event?.noteWorkPromptMessageId, undefined);
});
