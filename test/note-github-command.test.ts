import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChannelEvent } from '../src/channels.js';
import { GitHubNotesError, type GitHubNotesDestination } from '../src/note-github-api.js';
import { noteGitHubCommand } from '../src/note-github-command.js';
import { githubNotePath, GitHubNoteFileLimitError } from '../src/note-github-files.js';
import type { NoteExportSnapshot, SecondBrainNote } from '../src/second-brain.js';
import { SubscriptionInactiveError } from '../src/subscriptions.js';

const first = 'f6109043-33a5-4fca-97c5-3270a4724a23';
const second = 'a3720667-a4c8-465c-a009-d7892dfa8ed6';
const revision = '2026-11-25T10:00:01.000Z';
const headSha = 'a'.repeat(40);
const savedSha = 'b'.repeat(40);
const branchId = 'test-ref';
const destination: GitHubNotesDestination = { owner: 'Founder', repo: 'PrivateVault', branch: 'main', repositoryId: 42, installationId: 81 };
const target = `${destination.owner}/${destination.repo}`;
const connect = `/note-github-connect ${target}`;
const disconnect = '/note-github-disconnect';
const publish = `/note-github ${target} ${first} ${second}`;

const note: SecondBrainNote = {
  id: first, title: 'Подготовка к Expo', body: 'Собрать слайды.', tags: ['Экспо'], source: 'Исходник.',
  transcript: 'Отдельная расшифровка.', format: 'audio', mode: 'clean', status: 'open', receivedAt: revision, lastEditedAt: revision,
};
const pair: NoteExportSnapshot = { notes: [note, { ...note, id: second, body: 'Проверить демо.' }], links: [{ from: first, to: second }] };
const files = new Map(pair.notes.map(({ id, body }) => [githubNotePath(id), Buffer.from(body)]));

const event = (text: string, extras: Partial<ChannelEvent> = {}): ChannelEvent => ({
  provider: 'telegram', accountId: 'test', eventId: '42', chatId: '123', senderId: '123', receivedAt: revision,
  provenance: 'direct', input: { kind: 'text', text }, ...extras,
});

type Options = Parameters<typeof noteGitHubCommand>[1];
type Client = ReturnType<Options['createClient']>;

function fixture() {
  let grant: string | null = 'generation-1';
  let snapshot: NoteExportSnapshot | null = pair;
  let onRead: (paths: readonly string[]) => void = () => {};
  let onCommit: () => void = () => {};
  let afterCommit: () => void = () => {};
  let head = headSha;
  let ref = branchId;
  let active = true;
  let guard: () => Promise<void> = async () => {};
  const remote = new Map<string, Uint8Array>();
  const reads: string[][] = [];
  const writes: Parameters<Client['commit']>[] = [];
  const snapshotReads: string[][] = [];
  let grantChecks = 0;
  let consent = 0;
  let disabled = 0;

  const client: Client = {
    read: async (paths) => {
      onRead(paths);
      await guard();
      reads.push([...paths]);
      return { oid: head, branchId: ref, files: new Map([...remote].filter(([path]) => paths.includes(path))) };
    },
    commit: async (base, additions) => {
      onCommit();
      await guard();
      writes.push([base, additions]);
      assert.deepEqual(base, { oid: head, branchId: ref });
      for (const [path, bytes] of additions) remote.set(path, bytes);
      head = savedSha;
      afterCommit();
    },
  };
  const options: Options = {
    subject: 'fixture-owner', destination,
    checkAccess: async () => { if (!active) throw new SubscriptionInactiveError(); },
    grants: {
      current: async () => { grantChecks++; return grant; },
      enable: async () => { consent++; grant = `new-consent-${consent}`; },
      disable: async () => { disabled++; grant = null; },
    },
    store: { exportNotes: async (subject, ids) => {
      assert.equal(subject, 'fixture-owner');
      snapshotReads.push([...ids]);
      if (!snapshot || ids.some((id) => !snapshot?.notes.some((item) => item.id === id))) return null;
      return { notes: snapshot.notes.filter(({ id }) => ids.includes(id)), links: snapshot.links.filter(({ from, to }) => ids.includes(from) && ids.includes(to)) };
    } },
    createClient: (beforeDispatch) => { guard = beforeDispatch; return client; },
    renderer: { prepare: (selection, existing, scope) => {
      assert.deepEqual(scope, { subject: 'fixture-owner', repositoryId: 42, branch: 'main' });
      const proposed = new Map(selection.notes.map(({ id, body }) => [githubNotePath(id), Buffer.from(body)]));
      const conflicts = selection.notes.filter(({ id }) => Buffer.from(existing.get(githubNotePath(id)) ?? []).toString() === 'edited').map(({ id }) => id);
      return { files: conflicts.length ? new Map() : proposed, conflicts };
    } },
  };
  return { options, reads, writes, remote, snapshotReads,
    get grantChecks() { return grantChecks; }, get consent() { return consent; }, get disabled() { return disabled; },
    grant: (value: string | null) => { grant = value; }, snapshot: (value: NoteExportSnapshot | null) => { snapshot = value; },
    head: (oid: string) => { head = oid; }, ref: (id: string) => { ref = id; }, inactive: () => { active = false; },
    onRead: (hook: typeof onRead) => { onRead = hook; }, onCommit: (hook: typeof onCommit) => { onCommit = hook; },
    afterCommit: (hook: typeof afterCommit) => { afterCommit = hook; },
  };
}

test('GitHub commands accept only direct private text and a named, unique, explicit note selection', async () => {
  const f = fixture();
  assert.equal(await noteGitHubCommand(event(publish, { chatId: '-1' }), f.options), null);
  assert.equal(await noteGitHubCommand(event(publish, { provider: 'whatsapp' }), f.options), null);
  assert.equal(await noteGitHubCommand(event('/note-githubish'), f.options), null);
  assert.equal(await noteGitHubCommand(event('/note-notion'), f.options), null);
  const forwarded = await noteGitHubCommand(event(publish, { provenance: 'forwarded' }), f.options);
  assert.match(forwarded!.text, /напрямую/u);
  assert.doesNotMatch(forwarded!.text, /PrivateVault/u);
  for (const input of [`/note-github Other/repo ${first}`, `/note-github ${target} ${first} ${first.toUpperCase()}`, `/note-github ${target} ${first} --original`]) {
    const result = await noteGitHubCommand(event(input), f.options);
    assert.match(result!.text, /Выбери до 10 заметок/u);
  }
  assert.equal(f.grantChecks, 0);
  assert.deepEqual(f.snapshotReads, []);
  assert.deepEqual(f.reads, []);
});

test('status stays local and consent checks the assigned GitHub destination before enabling publication', async () => {
  const f = fixture();
  f.grant(null);
  const before = await noteGitHubCommand(event('/note-github'), f.options);
  assert.match(before!.text, /Founder\/PrivateVault/u);
  assert.match(before!.text, /Ветка · main/u);
  assert.deepEqual(f.reads, []);
  assert.match((await noteGitHubCommand(event(publish), f.options))!.text, /Сначала разреши/u);
  assert.deepEqual(f.snapshotReads, []);
  f.onRead(() => { throw new GitHubNotesError('denied'); });
  assert.match((await noteGitHubCommand(event(connect), f.options))!.text, /доступ к приватному/u);
  assert.equal(f.consent, 0);
  f.onRead(() => {});
  assert.match((await noteGitHubCommand(event('/note-github-connect@fixture_bot founder/privatevault'), f.options))!.text, /Разрешена публикация/u);
  assert.deepEqual(f.reads, [[]]);
  assert.equal(f.consent, 1);
  assert.match((await noteGitHubCommand(event('/note-github'), f.options))!.text, /разрешена в brAIn/u);
  assert.deepEqual(f.writes, []);
});

test('an inactive user can locally disconnect without reading the repository or learning its target', async () => {
  const f = fixture();
  f.inactive();
  await assert.rejects(noteGitHubCommand(event('/note-github'), f.options), SubscriptionInactiveError);
  await assert.rejects(noteGitHubCommand(event(connect), f.options), SubscriptionInactiveError);
  assert.equal((await noteGitHubCommand(event(disconnect + ' extra'), f.options))!.text, '/note_github_disconnect');
  assert.match((await noteGitHubCommand(event(disconnect, { provenance: 'forwarded' }), f.options))!.text, /напрямую/u);
  assert.match((await noteGitHubCommand(event(disconnect + '@FixtureBot'), f.options))!.text, /отключена/u);
  assert.equal(f.disabled, 1);
  assert.equal(f.grantChecks, 0);
  assert.deepEqual(f.reads, []);
});

test('one expected-head commit carries the selected set and an independently read exact replay is a no-op', async () => {
  const f = fixture();
  const reply = await noteGitHubCommand(event(publish), f.options);
  assert.match(reply!.text, /Подтверждено в GitHub · заметок 2/u);
  assert.ok(reply!.text.endsWith('Открыть коммит'));
  assert.doesNotMatch(reply!.text, /https?:/u);
  assert.deepEqual(reply!.links, [{ offset: reply!.text.length - 'Открыть коммит'.length, length: 'Открыть коммит'.length,
    url: `https://github.com/${target}/commit/${savedSha}`, policy: 'github-commit' }]);
  assert.deepEqual(f.writes, [[{ oid: headSha, branchId }, files]]);
  assert.deepEqual(f.reads, [[...files.keys()], [...files.keys()]]);
  const replay = await noteGitHubCommand(event(publish), f.options);
  assert.match(replay!.text, /уже на этой ветке/u);
  assert.equal(f.writes.length, 1);
});

test('a foreign ID stops before provider work, and a conflicting remote file prevents any batch mutation', async () => {
  const f = fixture();
  const foreign = 'd51d4a44-ffff-4db3-8b1d-72c4cf9e240e';
  assert.match((await noteGitHubCommand(event(`${publish} ${foreign}`), f.options))!.text, /недоступны/u);
  assert.deepEqual(f.reads, []);
  f.remote.set(githubNotePath(first), Buffer.from('edited'));
  const reply = await noteGitHubCommand(event(publish), f.options);
  assert.match(reply!.text, /Весь набор оставлен без изменений/u);
  assert.ok(reply!.text.endsWith(githubNotePath(first)));
  assert.equal(f.remote.has(githubNotePath(second)), false);
  assert.deepEqual(f.writes, []);
});

test('publication verifies an accepted but lost result and reconciles a moved branch without an automatic write retry', async () => {
  const accepted = fixture();
  accepted.afterCommit(() => { throw new GitHubNotesError('uncertain'); });
  assert.match((await noteGitHubCommand(event(publish), accepted.options))!.text, /Подтверждено в GitHub/u);
  assert.equal(accepted.writes.length, 1);
  assert.equal(accepted.reads.length, 2);

  const moved = fixture();
  let attempts = 0;
  moved.onCommit(() => { attempts++; moved.head('c'.repeat(40)); throw new GitHubNotesError('conflict'); });
  const reply = await noteGitHubCommand(event(publish), moved.options);
  assert.match(reply!.text, /Ветка GitHub изменилась.*Повтори команду/u);
  assert.equal(attempts, 1);
  assert.equal(moved.reads.length, 2);
  assert.deepEqual(moved.writes, []);
});

test('a stale directed edge or changed grant stops the write at the final dispatch check', async () => {
  const selectionChanged = fixture();
  selectionChanged.onCommit(() => selectionChanged.snapshot({ ...pair, links: [] }));
  assert.match((await noteGitHubCommand(event(publish), selectionChanged.options))!.text, /заметки или связи изменились/u);
  assert.deepEqual(selectionChanged.writes, []);
  const grantChanged = fixture();
  grantChanged.onCommit(() => grantChanged.grant('new-grant-generation'));
  assert.match((await noteGitHubCommand(event(publish), grantChanged.options))!.text, /Разрешение на публикацию в GitHub изменилось/u);
  assert.deepEqual(grantChanged.writes, []);
});

test('a commit response alone cannot prove the branch or its selected bytes, and render errors explain the next step', async () => {
  const f = fixture();
  f.afterCommit(() => { f.remote.delete(githubNotePath(first)); });
  const reply = await noteGitHubCommand(event(publish), f.options);
  assert.match(reply!.text, /пока не подтверждены/u);
  assert.doesNotMatch(reply!.text, /\/commit\//u);
  assert.equal(f.writes.length, 1);
  const replaced = fixture();
  replaced.afterCommit(() => { replaced.ref('different-ref'); });
  assert.match((await noteGitHubCommand(event(publish), replaced.options))!.text, /Ветка GitHub изменилась/u);
  const oversized = fixture();
  oversized.options.renderer.prepare = () => { throw new GitHubNoteFileLimitError(); };
  assert.match((await noteGitHubCommand(event(publish), oversized.options))!.text, /превышает лимит размера/u);
  assert.deepEqual(oversized.writes, []);
});
