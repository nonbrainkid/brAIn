import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  brainButtonData, brainLabelRef, brainPageRich, brainPageText, brainViewCommand, deliverRichPage, notePage, verifyBrainButton,
  type BrainPageContext, type BrainViewOptions, type RichPageSender,
} from '../src/brain-pages.js';
import {
  brainNoteLimit, buildBrainSnapshot, canonicalFolder, loadBrainSnapshot, maxSharedTagRelations, notesInFolder, notesWithTag,
  sharedTagPairing,
} from '../src/brain-view.js';
import type { ChannelEvent } from '../src/channels.js';
import {
  availableCommandSpecs, commandFromReply, commandPromptFor, commandSpecs, normalizeCommandText, parseCommandPrompt, parseKnownCommand,
} from '../src/commands.js';
import { noteLabelKey, SecondBrainConflictError, type SecondBrainNote } from '../src/second-brain.js';
import { parseTelegramUpdate, TelegramBot, TelegramBotApiError, type TelegramRichMessage } from '../src/telegram.js';

// Fictitious data only: made-up ids, names and notes.
const key = Buffer.alloc(32, 7);
const owner = { accountId: 'bot', senderId: '4242' };
const stranger = { accountId: 'bot', senderId: '5151' };

function id(index: number): string {
  return `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

function hex(value: string): string {
  return value.replaceAll('-', '');
}

function note(index: number, extra: Partial<SecondBrainNote> = {}): SecondBrainNote {
  const minute = String(index % 60).padStart(2, '0');
  const hour = String(10 + Math.floor(index / 60)).padStart(2, '0');
  return {
    id: id(index), status: 'open', title: `Заметка ${index}`, source: `Текст заметки ${index}`, body: `Текст заметки ${index}`,
    mode: 'verbatim', format: 'text', receivedAt: `2026-12-01T${hour}:${minute}:00.000Z`, lastEditedAt: `2026-12-01T${hour}:${minute}:00.000Z`,
    ...extra,
  };
}

test('the snapshot groups folders and tags by their comparison key and keeps only open notes of the source', () => {
  const notes = [
    note(1, { folder: 'учеба', tags: ['SQL', 'экзамен'] }),
    note(2, { folder: 'Учёба', tags: ['sql'] }),
    note(3, { folder: 'Работа', tags: ['экзамен'] }),
    note(4),
    note(5, { status: 'cancelled', folder: 'Секрет' }),
    note(2, { title: 'duplicate' }),
  ];
  const snapshot = buildBrainSnapshot({ notes, truncated: false, links: [
    { from: id(1), to: id(3) }, { from: id(3), to: id(99) }, { from: id(2), to: id(2) }, { from: id(1), to: id(3) },
  ] });
  assert.deepEqual(snapshot.notes.map((item) => item.id), [id(4), id(3), id(2), id(1)]);
  // The newest note names the folder; «учеба» and «Учёба» are one folder.
  assert.deepEqual(snapshot.folders, [{ key: 'учеба', name: 'Учёба', count: 2 }, { key: 'работа', name: 'Работа', count: 1 }]);
  assert.equal(snapshot.unfiled, 1);
  assert.deepEqual(snapshot.tags.map(({ name, count }) => [name, count]), [['sql', 2], ['экзамен', 2]]);
  // A link to a note outside the snapshot, a self-link and a repeat are dropped.
  assert.deepEqual(snapshot.links, [{ from: id(1), to: id(3) }]);
  // Equally strong relations: the pair of newer notes first.
  assert.deepEqual(snapshot.sharedTags.map(({ a, b, tags }) => [a, b, tags]), [[id(3), id(1), ['экзамен']], [id(2), id(1), ['sql']]]);
  assert.equal(snapshot.truncated, false);
  assert.ok(!JSON.stringify(snapshot).includes('Секрет'));
  assert.deepEqual(notesInFolder(snapshot, 'учеба').map((item) => item.id), [id(2), id(1)]);
  assert.deepEqual(notesInFolder(snapshot, null).map((item) => item.id), [id(4)]);
  assert.deepEqual(notesWithTag(snapshot, noteLabelKey('ЭКЗАМЕН')).map((item) => item.id), [id(3), id(1)]);
  assert.equal(canonicalFolder(snapshot, 'УЧЕБА'), 'Учёба');
  assert.equal(canonicalFolder(snapshot, 'Хобби'), 'Хобби');
});

test('snippets are one bounded line and the snapshot marks truncation and capped relations', async () => {
  const long = note(1, { body: `Первая строка\n\nвторая\u0007 строка ${'слово '.repeat(100)}` });
  const [summary] = buildBrainSnapshot({ notes: [long], links: [], truncated: false }).notes;
  assert.ok(summary!.snippet.startsWith('Первая строка вторая строка'));
  assert.ok(summary!.snippet.length <= 160 && summary!.snippet.endsWith('…'));

  const many = Array.from({ length: sharedTagPairing + 5 }, (_, index) => note(index + 1, { tags: ['общий'] }));
  const crowded = buildBrainSnapshot({ notes: many, links: [], truncated: false });
  assert.equal(crowded.relationsTruncated, true);
  assert.equal(crowded.sharedTags.length, Math.min(maxSharedTagRelations, sharedTagPairing * (sharedTagPairing - 1) / 2));
  assert.equal(buildBrainSnapshot({ notes: many, links: [], truncated: false }, 10).truncated, true);
  assert.equal(buildBrainSnapshot({ notes: [note(1)], links: [], truncated: true }).truncated, true);

  let limit = 0;
  const loaded = await loadBrainSnapshot({ brainNotes: async (subject, requested) => {
    assert.equal(subject, 'subject-a');
    limit = requested;
    return { notes: [note(1)], links: [], truncated: false };
  } }, 'subject-a');
  assert.equal(limit, brainNoteLimit);
  assert.equal(loaded.notes.length, 1);
});

test('brain buttons are bound to their owner, action and target, and fit Telegram', () => {
  const noteRef = hex(id(1));
  const folderRef = brainLabelRef(key, owner, 'folder', 'учеба');
  assert.match(folderRef, /^[A-Za-z0-9_-]{8}$/u);
  assert.notEqual(brainLabelRef(key, stranger, 'folder', 'учеба'), folderRef);
  assert.notEqual(brainLabelRef(key, owner, 'tag', 'учеба'), folderRef);
  const buttons = [
    ['o', '-'], ['F', '12'], ['T', '0'], ['f', `${folderRef}.3`], ['f', '-.0'], ['t', `${folderRef}.0`], ['n', noteRef],
    ['m', `${noteRef}.999`], ['s', `${noteRef}.${folderRef}`], ['s', `${noteRef}.-`], ['p', noteRef],
  ] as const;
  for (const [action, ref] of buttons) {
    const data = brainButtonData(key, owner, action, ref);
    assert.ok(Buffer.byteLength(data) <= 64, data);
    assert.deepEqual(verifyBrainButton(key, owner, data), { action, ref });
    // Another user, another bot account or another key cannot use it.
    assert.equal(verifyBrainButton(key, stranger, data), null);
    assert.equal(verifyBrainButton(key, { ...owner, accountId: 'other-bot' }, data), null);
    assert.equal(verifyBrainButton(Buffer.alloc(32, 8), owner, data), null);
  }
  const open = brainButtonData(key, owner, 'n', noteRef);
  // A forged action or target with the original MAC is refused.
  assert.equal(verifyBrainButton(key, owner, open.replace('bw:n:', 'bw:m:')), null);
  assert.equal(verifyBrainButton(key, owner, open.replace(noteRef, hex(id(2)))), null);
  assert.equal(verifyBrainButton(key, owner, open.slice(0, -1) + (open.endsWith('A') ? 'B' : 'A')), null);
  // Malformed refs never reach the MAC check.
  for (const ref of ['', 'x', '1000', `${noteRef}.`, noteRef.slice(1), `${noteRef}.abc`, '../../etc', id(1)]) {
    assert.equal(verifyBrainButton(key, owner, brainButtonData(key, owner, 'n', ref)), null, ref);
  }
  assert.equal(verifyBrainButton(key, owner, 'bw:n'), null);
  assert.equal(verifyBrainButton(key, owner, `sp:c:${id(1)}:${'A'.repeat(16)}`), null);
});

type StoredNote = SecondBrainNote & { subject: string };

/** An owner-scoped fake of the store: every method looks only at the given subject's notes. */
function fakeStore(notes: StoredNote[], links: { from: string; to: string }[] = []) {
  const calls: string[] = [];
  const own = (subject: string) => notes.filter((item) => item.subject === subject);
  const plain = ({ subject: _subject, ...rest }: StoredNote): SecondBrainNote => rest;
  const store: BrainViewOptions['store'] & { conflict?: boolean } = {
    brainNotes: async (subject, limit) => {
      calls.push(`brainNotes:${subject}`);
      const open = own(subject).filter((item) => item.status === 'open');
      return { notes: open.slice(0, limit).map(plain), links, truncated: open.length > limit };
    },
    get: async (subject, noteId) => {
      calls.push(`get:${subject}`);
      const found = own(subject).find((item) => item.id === noteId);
      return found ? plain(found) : null;
    },
    linkedNotes: async (subject, noteId) => {
      calls.push(`linkedNotes:${subject}`);
      const mine = own(subject);
      const title = (target: string) => ({ id: target, title: mine.find((item) => item.id === target)?.title ?? '?' });
      return { outgoing: links.filter((link) => link.from === noteId).map((link) => title(link.to)),
        incoming: links.filter((link) => link.to === noteId).map((link) => title(link.from)), related: [], truncated: false };
    },
    setFolder: async (subject, noteId, folder, expected) => {
      calls.push(`setFolder:${subject}:${folder ?? 'none'}:${expected ?? ''}`);
      if (store.conflict) throw new SecondBrainConflictError();
      const found = own(subject).find((item) => item.id === noteId && item.status === 'open');
      if (!found) return null;
      if (folder === null) delete found.folder;
      else found.folder = folder;
      return plain(found);
    },
  };
  return { store, calls };
}

function options(store: BrainViewOptions['store'], extra: Partial<BrainViewOptions> = {}): BrainViewOptions {
  return { enabled: true, key, subject: 'subject-a', store, language: async () => 'ru', timezone: async () => 'Asia/Almaty',
    checkAccess: async () => {}, ...extra };
}

function event(input: ChannelEvent['input'], extra: Partial<ChannelEvent> = {}): ChannelEvent {
  return { provider: 'telegram', accountId: owner.accountId, eventId: 'e1', receivedAt: '2026-12-02T10:00:00.000Z', chatId: owner.senderId,
    senderId: owner.senderId, provenance: 'direct', input, ...extra };
}

const press = (data: string, extra: Partial<ChannelEvent> = {}) => event({ kind: 'decision', callbackId: 'cb', data }, extra);
const typed = (text: string, extra: Partial<ChannelEvent> = {}) => event({ kind: 'text', text }, extra);

function library(): StoredNote[] {
  return [
    ...Array.from({ length: 20 }, (_, index) => ({ ...note(index + 1, { folder: 'Учёба', tags: ['лекции'] }), subject: 'subject-a' })),
    { ...note(30, { folder: 'Работа', tags: ['отчёт', 'лекции'], title: 'Квартальный отчёт' }), subject: 'subject-a' },
    { ...note(31, { title: 'Список покупок' }), subject: 'subject-a' },
    { ...note(40, { folder: 'Чужая папка', title: 'Чужая заметка' }), subject: 'subject-b' },
  ];
}

test('/brain opens the overview with folders, tags and recent notes, in Russian and English', async () => {
  const { store, calls } = fakeStore(library());
  const reply = await brainViewCommand(typed('/brain'), options(store));
  assert.ok(reply && !reply.edit);
  assert.match(reply.text, /^Второй мозг\nЗаметок: 22 · папок: 2 · тегов: 2/u);
  assert.match(reply.text, /• Учёба · 20\n• Работа · 1\n• Без папки · 1/u);
  assert.match(reply.text, /Недавние\n1\. Список покупок · 01\.12\.2026/u);
  assert.ok(!reply.text.includes('Чужая'));
  assert.deepEqual(calls, ['brainNotes:subject-a']);
  const labels = reply.buttons!.map((item) => item.text);
  assert.deepEqual(labels.slice(0, 3), ['📁 Учёба · 20', '📁 Работа · 1', 'Без папки · 1']);
  assert.ok(labels.includes('# лекции · 21'));
  assert.ok(labels.includes('1. Список покупок'));
  for (const item of reply.buttons!) {
    assert.ok(Buffer.byteLength(item.data) <= 64);
    assert.ok(verifyBrainButton(key, owner, item.data));
    assert.ok(!item.data.includes('Учёба') && !item.data.includes('лекции'));
  }
  // The rich form carries the same page as plain-string blocks.
  assert.equal(reply.rich?.blocks[0]?.type, 'heading');
  assert.ok(reply.rich!.blocks.every((block) => block.type === 'divider' || block.type === 'list'
    || typeof (block as { text: unknown }).text === 'string'));
  assert.ok(JSON.stringify(reply.rich).includes('Учёба · 20'));

  const english = await brainViewCommand(typed('/brain@brain_test_bot'), options(store, { language: async () => 'en' }));
  assert.match(english!.text, /^Second brain\nNotes: 22 · folders: 2 · tags: 2/u);
  assert.match(english!.text, /No folder · 1/u);
  const kazakh = await brainViewCommand(typed('/brain'), options(store, { language: async () => 'kk' }));
  assert.match(kazakh!.text, /^Второй мозг/u);

  const empty = await brainViewCommand(typed('/brain'), options(fakeStore([]).store));
  assert.match(empty!.text, /Заметок пока нет/u);
  assert.deepEqual(empty!.buttons, []);
});

test('a folder page lists eight notes per page with previous and next buttons', async () => {
  const { store } = fakeStore(library());
  const folder = brainLabelRef(key, owner, 'folder', 'учеба');
  const first = await brainViewCommand(press(brainButtonData(key, owner, 'f', `${folder}.0`)), options(store));
  assert.equal(first?.edit, true);
  assert.match(first!.text, /^Папка «Учёба»\nЗаметок: 20 · Страница 1 из 3/u);
  const noteButtons = first!.buttons!.filter((item) => verifyBrainButton(key, owner, item.data)?.action === 'n');
  assert.equal(noteButtons.length, 8);
  assert.deepEqual(first!.buttons!.slice(8).map((item) => [item.text, item.sameRow ?? false]), [['▶', false], ['🧠 Обзор', false]]);

  const middle = await brainViewCommand(press(brainButtonData(key, owner, 'f', `${folder}.1`)), options(store));
  assert.match(middle!.text, /Страница 2 из 3/u);
  assert.match(middle!.text, /^9\. /mu);
  assert.deepEqual(middle!.buttons!.slice(8, 10).map((item) => [item.text, item.sameRow ?? false]), [['◀', false], ['▶', true]]);
  const next = verifyBrainButton(key, owner, middle!.buttons![9]!.data);
  assert.deepEqual(next, { action: 'f', ref: `${folder}.2` });

  // A page past the end shows the last page.
  const last = await brainViewCommand(press(brainButtonData(key, owner, 'f', `${folder}.999`)), options(store));
  assert.match(last!.text, /Страница 3 из 3/u);
  assert.equal(last!.buttons!.filter((item) => verifyBrainButton(key, owner, item.data)?.action === 'n').length, 4);

  const tag = brainLabelRef(key, owner, 'tag', 'лекции');
  const tagPage = await brainViewCommand(press(brainButtonData(key, owner, 't', `${tag}.0`)), options(store));
  assert.match(tagPage!.text, /^Тег «лекции»\nЗаметок: 21/u);
  const unfiled = await brainViewCommand(press(brainButtonData(key, owner, 'f', '-.0')), options(store));
  assert.match(unfiled!.text, /^Без папки\nЗаметок: 1[\s\S]*Список покупок/u);
});

test('a forged, foreign or stale button gets one neutral answer and reads nothing', async () => {
  const { store, calls } = fakeStore(library());
  const expired = 'Эта кнопка больше не действует.';
  const foreign = brainButtonData(key, stranger, 'n', hex(id(40)));
  assert.deepEqual(await brainViewCommand(press(foreign), options(store)), { text: expired });
  const forged = brainButtonData(key, owner, 'n', hex(id(1))).replace('bw:n:', 'bw:m:');
  assert.deepEqual(await brainViewCommand(press(forged), options(store)), { text: expired });
  assert.deepEqual(await brainViewCommand(press('bw:n:not-a-note:AAAAAAAAAAAAAAAA'), options(store)), { text: expired });
  // A real button from a forwarded message, a group or another channel does nothing either.
  const genuine = brainButtonData(key, owner, 'o', '-');
  for (const extra of [{ provenance: 'forwarded' as const }, { chatId: '-1001' }, { channel: 'whatsapp' as const }]) {
    assert.deepEqual(await brainViewCommand(press(genuine, extra), options(store)), { text: expired });
  }
  assert.equal(calls.length, 0);

  // Signed for this owner, but the note is gone, closed or belongs to someone else: still the same neutral answer.
  const gone = await brainViewCommand(press(brainButtonData(key, owner, 'n', hex(id(77)))), options(store));
  assert.deepEqual(gone, { text: expired });
  const otherOwnersNote = await brainViewCommand(press(brainButtonData(key, owner, 'n', hex(id(40)))), options(store));
  assert.deepEqual(otherOwnersNote, { text: expired });
  const emptiedFolder = brainLabelRef(key, owner, 'folder', 'архив');
  assert.deepEqual(await brainViewCommand(press(brainButtonData(key, owner, 'f', `${emptiedFolder}.0`)), options(store)), { text: expired });
  assert.ok(calls.every((call) => call.endsWith(':subject-a')));
  const english = await brainViewCommand(press(forged), options(store, { language: async () => 'en' }));
  assert.deepEqual(english, { text: 'This button is no longer available.' });
});

test('the note page shows folder, tags, snippet and links, and its buttons lead on', async () => {
  const notes = library();
  const { store } = fakeStore(notes, [{ from: id(30), to: id(1) }, { from: id(31), to: id(30) }]);
  const reply = await brainViewCommand(press(brainButtonData(key, owner, 'n', hex(id(30)))), options(store));
  assert.ok(reply?.edit);
  assert.match(reply.text, /^Квартальный отчёт\nПапка: Работа\nТеги: отчёт · лекции\n\nТекст заметки 30/u);
  assert.match(reply.text, /Ссылается на\n• Заметка 1/u);
  assert.match(reply.text, /На неё ссылаются\n• Список покупок/u);
  const actions = reply.buttons!.map((item) => verifyBrainButton(key, owner, item.data)?.action ?? item.data);
  assert.deepEqual(actions, ['n', 'n', `n:s:${id(30)}`, 'm', 'f', 'o']);
  assert.deepEqual(verifyBrainButton(key, owner, reply.buttons![4]!.data),
    { action: 'f', ref: `${brainLabelRef(key, owner, 'folder', 'работа')}.0` });

  const unfiled = await brainViewCommand(press(brainButtonData(key, owner, 'n', hex(id(31)))), options(store, { language: async () => 'en' }));
  assert.match(unfiled!.text, /^Список покупок\nFolder: none/u);
  assert.deepEqual(verifyBrainButton(key, owner, unfiled!.buttons!.find((item) => item.text === '↩ Back')!.data), { action: 'f', ref: '-.0' });
});

test('moving a note: pick a folder, take it out, or name a new one through the signed prompt', async () => {
  const notes = library();
  const { store, calls } = fakeStore(notes);
  const target = notes.find((item) => item.id === id(31))!;
  const menu = await brainViewCommand(press(brainButtonData(key, owner, 'm', `${hex(id(31))}.0`)), options(store));
  assert.match(menu!.text, /^Куда положить «Список покупок»\?\nПапка: нет/u);
  assert.deepEqual(menu!.buttons!.map((item) => item.text), ['📁 Учёба', '📁 Работа', '➕ Новая папка', '↩ Назад']);

  // Into an existing folder: the store gets the owner's subject, the folder's own spelling and the note's revision.
  const study = menu!.buttons![0]!.data;
  const moved = await brainViewCommand(press(study), options(store));
  assert.ok(moved?.edit);
  assert.match(moved.text, /^Заметка теперь в папке «Учёба»\.\n\nСписок покупок\nПапка: Учёба/u);
  assert.ok(calls.includes(`setFolder:subject-a:Учёба:${target.lastEditedAt}`));
  assert.equal(target.folder, 'Учёба');

  const again = await brainViewCommand(press(brainButtonData(key, owner, 'm', `${hex(id(31))}.0`)), options(store));
  assert.deepEqual(again!.buttons!.map((item) => item.text), ['✓ Учёба', '📁 Работа', '➕ Новая папка', 'Без папки', '↩ Назад']);
  const out = await brainViewCommand(press(again!.buttons![3]!.data), options(store));
  assert.match(out!.text, /^Заметка теперь без папки\./u);
  assert.equal(target.folder, undefined);

  // A note edited in the meantime is not moved.
  store.conflict = true;
  const conflict = await brainViewCommand(press(study), options(store));
  assert.match(conflict!.text, /Заметка изменилась/u);
  store.conflict = false;

  // «Новая папка» sends a ForceReply prompt whose signed mark turns the answer into the note_folder command.
  const prompt = await brainViewCommand(press(menu!.buttons![2]!.data), options(store));
  assert.ok(prompt?.bindReplyPrompt && !prompt.edit);
  const promptOwner = { ...owner, chatId: owner.senderId };
  const parsed = parseCommandPrompt(prompt.text, key, promptOwner);
  assert.equal(parsed?.spec.name, 'note_folder');
  assert.equal(parsed?.id, hex(id(31)).slice(0, 8));
  assert.equal(parseCommandPrompt(prompt.text, key, { ...stranger, chatId: stranger.senderId }), null);
  assert.equal(commandFromReply(parsed!, '  Хобби  '), `/note-folder ${hex(id(31)).slice(0, 8)} Хобби`); // internal-command

  // The answer (with the short id already resolved to the owner's note) files the note, joining an existing spelling.
  const answered = await brainViewCommand(typed(`/note-folder ${id(31)} учеба`), options(store)); // internal-command
  assert.ok(answered && !answered.edit);
  assert.match(answered.text, /^Заметка теперь в папке «Учёба»\./u);
  const created = await brainViewCommand(typed(`/note-folder ${id(31)} Хобби и спорт`), options(store)); // internal-command
  assert.match(created!.text, /в папке «Хобби и спорт»/u);
  const cleared = await brainViewCommand(typed(`/note-folder ${id(31)} clear`), options(store)); // internal-command
  assert.match(cleared!.text, /без папки/u);
  for (const bad of ['Папка!', 'a'.repeat(61), '/delete_my_data']) {
    const refused = await brainViewCommand(typed(`/note-folder ${id(31)} ${bad}`), options(store)); // internal-command
    assert.match(refused!.text, /^Название папки: до 60 символов/u, bad);
  }
  // Another owner's note, the nil id of an unknown short id, or no name at all.
  const before = calls.length;
  assert.match((await brainViewCommand(typed(`/note-folder ${id(40)} Учёба`), options(store)))!.text, /не найдена/u); // internal-command
  assert.match((await brainViewCommand(typed('/note-folder 00000000-0000-0000-0000-000000000000 Учёба'), options(store)))!.text, /не найдена/u); // internal-command
  assert.match((await brainViewCommand(typed('/note-folder'), options(store)))!.text, /нажми «📁 Папка»/u); // internal-command
  assert.ok(calls.slice(before).every((call) => !call.startsWith('setFolder')));
  assert.equal(notes.find((item) => item.id === id(40))!.folder, 'Чужая папка');
});

test('without access the brain view answers inactive, and with the flag off it stays out of the way', async () => {
  const { store, calls } = fakeStore(library());
  const inactive = new Error('inactive');
  await assert.rejects(brainViewCommand(typed('/brain'), options(store, { checkAccess: async () => { throw inactive; } })), inactive);
  await assert.rejects(brainViewCommand(press(brainButtonData(key, owner, 'o', '-')),
    options(store, { checkAccess: async () => { throw inactive; } })), inactive);
  assert.equal(calls.length, 0);

  const off = options(store, { enabled: false });
  assert.equal(await brainViewCommand(typed('/brain'), off), null);
  assert.equal(await brainViewCommand(typed('/notes'), options(store)), null);
  assert.equal(await brainViewCommand(typed('/brainstorm'), options(store)), null);
  assert.deepEqual(await brainViewCommand(press(brainButtonData(key, owner, 'o', '-')), off), { text: 'Эта кнопка больше не действует.' });
  assert.deepEqual(await brainViewCommand(typed(`/note-folder ${id(1)} Учёба`), options(store, { enabled: false, language: async () => 'en' })), // internal-command
    { text: 'This command is not available right now.' });
  assert.equal(calls.length, 0);
  assert.equal(await brainViewCommand(press('sp:c:x'), options(store)), null);
});

test('page text stays readable and bounded, and the rich form uses only plain-string blocks', () => {
  const context: BrainPageContext = { key, owner, language: 'en', timezone: 'Not/AZone' };
  const huge = note(1, { title: 'T'.repeat(500), body: '<b>bold</b> **x** [link](https://example.org) '.repeat(200), folder: 'Учёба',
    tags: ['a', 'b'] });
  const titles = Array.from({ length: 5 }, (_, index) => ({ id: id(index + 2), title: 'L'.repeat(300) }));
  const page = notePage(huge, { outgoing: titles, incoming: titles, related: titles.map((item) => ({ note: item, tags: ['a'] })), truncated: true },
    context, 'Moved.');
  const text = brainPageText(page);
  assert.ok(text.length <= 4000);
  assert.match(text, /^Moved\.\n\nT{179}…\nFolder: Учёба\nTags: a · b/u);
  assert.match(text, /01\/12\/2026$/u);
  const rich: TelegramRichMessage = brainPageRich(page);
  assert.deepEqual([...new Set(rich.blocks.map((block) => block.type))].sort(), ['footer', 'heading', 'list', 'paragraph']);
  assert.ok(!JSON.stringify(rich).includes('"html"') && !JSON.stringify(rich).includes('"markdown"'));
  // At most five link buttons per kind plus three related, eight in all, and never the note's own text in a button.
  assert.equal(page.buttons.filter((item) => verifyBrainButton(key, owner, item.data)?.action === 'n').length, 5);
  assert.ok(page.buttons.every((item) => Buffer.byteLength(item.data) <= 64 && !item.data.includes('bold')));
});

class FakeSender implements RichPageSender {
  calls: string[] = [];
  constructor(private readonly failure?: unknown) {}
  async sendRich(): Promise<void> {
    this.calls.push('send');
    if (this.failure) throw this.failure;
  }
  async editRich(_chat: string, messageId: number): Promise<void> {
    this.calls.push(`edit:${messageId}`);
    if (this.failure) throw this.failure;
  }
}

test('a refused rich page falls back to plain text and turns rich pages off for the process', async () => {
  const rich: TelegramRichMessage = { blocks: [{ type: 'heading', text: 'Second brain', size: 2 }] };
  const warnings: string[] = [];
  const warn = (message: string) => { warnings.push(message); };
  const state = { enabled: true };
  const ok = new FakeSender();
  assert.equal(await deliverRichPage(ok, '4242', undefined, rich, [], state, warn), true);
  assert.equal(await deliverRichPage(ok, '4242', 9, rich, [], state, warn), true);
  assert.deepEqual(ok.calls, ['send', 'edit:9']);

  assert.equal(await deliverRichPage(new FakeSender(new TelegramBotApiError('x', 400, undefined, true)), '4242', 9, rich, [], state, warn), true);
  assert.equal(state.enabled, true);
  await assert.rejects(deliverRichPage(new FakeSender(new TelegramBotApiError('x', 429, 3)), '4242', undefined, rich, [], state, warn), { status: 429 });
  await assert.rejects(deliverRichPage(new FakeSender(new Error('network')), '4242', undefined, rich, [], state, warn), /network/u);
  assert.equal(state.enabled, true);

  for (const status of [400, 404]) {
    const local = { enabled: true };
    assert.equal(await deliverRichPage(new FakeSender(new TelegramBotApiError('x', status)), '4242', undefined, rich, [], local, warn), false);
    assert.equal(local.enabled, false);
    const after = new FakeSender();
    assert.equal(await deliverRichPage(after, '4242', undefined, rich, [], local, warn), false);
    assert.deepEqual(after.calls, []);
  }
  assert.equal(warnings.length, 2);
  assert.ok(warnings.every((message) => !message.includes('Second brain')));
});

test('the Telegram client sends rich pages as blocks with grouped buttons, and spots an unchanged edit', async () => {
  const sent: { method: string; body: Record<string, unknown> }[] = [];
  let answer: Record<string, unknown> = { ok: true, result: { message_id: 8 } };
  const bot = new TelegramBot('12345:fake_token', async (url, init) => {
    sent.push({ method: String(url).split('/').at(-1)!, body: JSON.parse(String(init?.body)) });
    return Response.json(answer, { status: answer.ok ? 200 : 400 });
  });
  const rich: TelegramRichMessage = { blocks: [{ type: 'heading', text: 'Second brain', size: 2 },
    { type: 'list', items: [{ blocks: [{ type: 'paragraph', text: 'Study · 2' }] }] }] };
  const buttons = [{ text: 'A', data: 'bw:a' }, { text: 'B', data: 'bw:b', sameRow: true }, { text: 'C', data: 'bw:c' }];
  await bot.sendRich('4242', rich, buttons);
  await bot.editRich('4242', 9, rich, buttons);
  assert.deepEqual(sent[0], { method: 'sendRichMessage', body: { chat_id: '4242', rich_message: { ...rich, skip_entity_detection: true },
    reply_markup: { inline_keyboard: [[{ text: 'A', callback_data: 'bw:a' }, { text: 'B', callback_data: 'bw:b' }], [{ text: 'C', callback_data: 'bw:c' }]] } } });
  assert.equal(sent[1]?.method, 'editMessageText');
  assert.equal(sent[1]?.body.text, undefined);
  assert.equal(sent[1]?.body.message_id, 9);
  assert.deepEqual(sent[1]?.body.rich_message, { ...rich, skip_entity_detection: true });

  await assert.rejects(bot.sendRich('-100123', rich), { status: 400 });
  await assert.rejects(bot.sendRich('4242', { blocks: [] }), { status: 400 });
  await assert.rejects(bot.sendRich('4242', { blocks: [{ type: 'paragraph', text: 'x'.repeat(4097) }] }), { status: 400 });
  answer = { ok: false, error_code: 400, description: 'Bad Request: message is not modified: specified new message content and reply markup are exactly the same' };
  await assert.rejects(bot.editRich('4242', 9, rich), (error: unknown) => error instanceof TelegramBotApiError && error.notModified);
  await assert.rejects(bot.editText('4242', 9, 'same'), (error: unknown) => error instanceof TelegramBotApiError && error.notModified);
  answer = { ok: false, error_code: 400, description: 'Bad Request: unknown method' };
  await assert.rejects(bot.sendRich('4242', rich), (error: unknown) => error instanceof TelegramBotApiError && !error.notModified && error.status === 400);
  // Plain buttons without sameRow keep one per row.
  answer = { ok: true, result: { message_id: 8 } };
  await bot.sendText('4242', 'x', [{ text: 'A', data: 'a' }, { text: 'B', data: 'b' }]);
  assert.deepEqual((sent.at(-1)!.body.reply_markup as { inline_keyboard: unknown[] }).inline_keyboard.length, 2);
});

test('a brain button inside a forwarded message is ignored at ingress', () => {
  const data = brainButtonData(key, owner, 'o', '-');
  const callback = (extra: object = {}) => ({ update_id: 5, callback_query: { id: 'cb1', from: { id: 4242 }, data,
    message: { message_id: 321, chat: { id: 4242, type: 'private' }, ...extra } } });
  assert.equal(parseTelegramUpdate(callback(), 'bot')?.input.kind, 'decision');
  assert.equal(parseTelegramUpdate(callback({ forward_origin: { type: 'user' } }), 'bot'), null);
});

/** A sender whose edit and send can fail differently. */
class SplitSender implements RichPageSender {
  calls: string[] = [];
  constructor(private readonly editFailure?: unknown, private readonly sendFailure?: unknown) {}
  async sendRich(): Promise<void> {
    this.calls.push('send');
    if (this.sendFailure) throw this.sendFailure;
  }
  async editRich(_chat: string, messageId: number): Promise<void> {
    this.calls.push(`edit:${messageId}`);
    if (this.editFailure) throw this.editFailure;
  }
}

test('a refused EDIT sends the page as a new rich message and keeps rich pages on', async () => {
  const rich: TelegramRichMessage = { blocks: [{ type: 'heading', text: 'Второй мозг', size: 2 }] };
  const warnings: string[] = [];
  const warn = (message: string) => { warnings.push(message); };

  // The message is too old to edit (400) or gone (404): the page arrives as a new rich message, rich stays on.
  for (const status of [400, 404]) {
    const state = { enabled: true };
    const sender = new SplitSender(new TelegramBotApiError('x', status));
    assert.equal(await deliverRichPage(sender, '4242', 9, rich, [], state, warn), true);
    assert.deepEqual(sender.calls, ['edit:9', 'send']);
    assert.equal(state.enabled, true);
  }
  assert.equal(warnings.length, 0);

  // Telegram says rich messages themselves are unsupported: off, plain text from now on, nothing re-sent.
  const unsupported = { enabled: true };
  const refusedEdit = new SplitSender(new TelegramBotApiError('x', 400, undefined, false, true));
  assert.equal(await deliverRichPage(refusedEdit, '4242', 9, rich, [], unsupported, warn), false);
  assert.deepEqual(refusedEdit.calls, ['edit:9']);
  assert.equal(unsupported.enabled, false);

  // The edit fails and the new rich message is refused too: that is a sendRichMessage refusal, so rich pages go off.
  const both = { enabled: true };
  const refusedBoth = new SplitSender(new TelegramBotApiError('x', 400), new TelegramBotApiError('x', 404));
  assert.equal(await deliverRichPage(refusedBoth, '4242', 9, rich, [], both, warn), false);
  assert.deepEqual(refusedBoth.calls, ['edit:9', 'send']);
  assert.equal(both.enabled, false);
  assert.equal(warnings.length, 2);

  // A rate limit or a network error is thrown (the job retries) and never switches rich pages off.
  const busy = { enabled: true };
  await assert.rejects(deliverRichPage(new SplitSender(new TelegramBotApiError('x', 429, 3)), '4242', 9, rich, [], busy, warn), { status: 429 });
  await assert.rejects(deliverRichPage(new SplitSender(new TelegramBotApiError('x', 400), new Error('network')), '4242', 9, rich, [], busy, warn),
    /network/u);
  assert.equal(busy.enabled, true);
});

test('the Telegram client marks an error that says rich messages are unsupported', async () => {
  let description = '';
  const bot = new TelegramBot('12345:fake_token', async () => Response.json({ ok: false, error_code: 400, description }, { status: 400 }));
  const rich: TelegramRichMessage = { blocks: [{ type: 'heading', text: 'Second brain', size: 2 }] };
  const refusal = async () => {
    try {
      await bot.editRich('4242', 9, rich);
    } catch (error) {
      assert.ok(error instanceof TelegramBotApiError);
      return error.richRefused;
    }
    assert.fail('expected a refusal');
  };
  for (const text of ['Bad Request: rich messages are not supported', 'Bad Request: RICH_MESSAGE_UNSUPPORTED',
    'Bad Request: rich_message is not available for this chat']) {
    description = text;
    assert.equal(await refusal(), true, text);
  }
  for (const text of ["Bad Request: message can't be edited", 'Bad Request: message to edit not found', 'Bad Request: rich message is too long']) {
    description = text;
    assert.equal(await refusal(), false, text);
  }
});

test('with BRAIN_VIEW_ENABLED off the brain commands are not known commands', () => {
  const saved = process.env.BRAIN_VIEW_ENABLED;
  const brainCommands = (specs: readonly { name: string }[]) => specs.map(({ name }) => name).filter((name) => name === 'brain' || name === 'note_folder');
  try {
    for (const off of [undefined, 'false', 'TRUE', '1']) {
      if (off === undefined) delete process.env.BRAIN_VIEW_ENABLED;
      else process.env.BRAIN_VIEW_ENABLED = off;
      // A tapped or typed note_folder command is plain text: no ForceReply prompt, no rewrite for a handler.
      assert.equal(normalizeCommandText('/note_folder_322c609e'), '/note_folder_322c609e', String(off));
      assert.equal(normalizeCommandText('/note_folder@brain_test_bot 322c609e'), '/note_folder@brain_test_bot 322c609e');
      assert.equal(parseKnownCommand('/note-folder 322c609e'), null); // internal-command
      assert.equal(commandPromptFor('/note-folder 322c609e'), null); // internal-command
      assert.equal(parseKnownCommand('/brain'), null);
      assert.deepEqual(brainCommands(availableCommandSpecs()), []);
    }
    process.env.BRAIN_VIEW_ENABLED = 'true';
    assert.equal(normalizeCommandText('/note_folder_322c609e'), '/note-folder 322c609e'); // internal-command
    assert.equal(commandPromptFor('/note-folder 322c609e')?.spec.name, 'note_folder'); // internal-command
    assert.equal(parseKnownCommand('/brain')?.spec.name, 'brain');
    assert.deepEqual(brainCommands(availableCommandSpecs()), ['brain', 'note_folder']);
    // The registry itself is complete, so name checks and signed prompts issued while the flag was on keep working.
    assert.deepEqual(brainCommands(commandSpecs), ['brain', 'note_folder']);
    assert.equal(availableCommandSpecs().length, commandSpecs.length);
  } finally {
    if (saved === undefined) delete process.env.BRAIN_VIEW_ENABLED;
    else process.env.BRAIN_VIEW_ENABLED = saved;
  }
});

test('the overview opens the brain map Mini App with a web_app button only while it is enabled', async () => {
  const url = 'https://bot.example.com/app/brain';
  const { store } = fakeStore(library());
  const withMap = await brainViewCommand(typed('/brain'), options(store, { webAppUrl: url }));
  assert.deepEqual(withMap!.buttons![0], { text: '🧠 Карта мозга', data: '', webApp: url });
  // Every other button is still an owner-bound bw: button; only the first one is a web_app button.
  assert.ok(withMap!.buttons!.slice(1).every((item) => item.webApp === undefined && verifyBrainButton(key, owner, item.data)));
  const english = await brainViewCommand(typed('/brain'), options(store, { webAppUrl: url, language: async () => 'en' }));
  assert.deepEqual(english!.buttons![0], { text: '🧠 Brain map', data: '', webApp: url });
  // Back to the overview from a page (an edit) shows it too, and so does an empty brain.
  const back = await brainViewCommand(press(brainButtonData(key, owner, 'o', '-')), options(store, { webAppUrl: url }));
  assert.ok(back!.edit);
  assert.equal(back!.buttons![0]!.webApp, url);
  const empty = await brainViewCommand(typed('/brain'), options(fakeStore([]).store, { webAppUrl: url }));
  assert.deepEqual(empty!.buttons, [{ text: '🧠 Карта мозга', data: '', webApp: url }]);
  // Disabled (no URL): no web_app button anywhere.
  const plain = await brainViewCommand(typed('/brain'), options(store));
  assert.ok(plain!.buttons!.every((item) => item.webApp === undefined));
  const folder = await brainViewCommand(press(brainButtonData(key, owner, 'F', '0')), options(store, { webAppUrl: url }));
  assert.ok(folder!.buttons!.every((item) => item.webApp === undefined));
});

test('the Telegram client sends a web_app button in plain and rich pages and refuses an unsafe URL', async () => {
  const sent: Record<string, unknown>[] = [];
  const bot = new TelegramBot('12345:fake_token', async (_url, init) => {
    sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return Response.json({ ok: true, result: { message_id: 8 } });
  });
  const url = 'https://bot.example.com/app/brain';
  const buttons = [{ text: '🧠 Карта мозга', data: '', webApp: url }, { text: 'A', data: 'bw:a' }];
  const keyboard = [[{ text: '🧠 Карта мозга', web_app: { url } }], [{ text: 'A', callback_data: 'bw:a' }]];
  await bot.sendText('4242', 'Второй мозг', buttons);
  await bot.sendRich('4242', { blocks: [{ type: 'heading', text: 'Второй мозг', size: 2 }] }, buttons);
  await bot.editText('4242', 9, 'Второй мозг', buttons);
  for (const body of sent) assert.deepEqual((body.reply_markup as { inline_keyboard: unknown }).inline_keyboard, keyboard);
  for (const bad of ['http://bot.example.com/app/brain', 'https://user:pass@bot.example.com/app/brain', 'https://bot.example.com/app/brain#x',
    'javascript:alert(1)', 'not a url', `https://bot.example.com/${'a'.repeat(600)}`]) {
    await assert.rejects(bot.sendText('4242', 'x', [{ text: 'map', data: '', webApp: bad }]), { status: 400 }, bad);
  }
  assert.equal(sent.length, 3);
});
