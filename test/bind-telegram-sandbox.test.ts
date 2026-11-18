import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parseEnv } from 'node:util';
import { bindTelegramSandbox } from '../src/bind-telegram-sandbox.js';
import { telegramWorkspaces } from '../src/config.js';
import type { provisionNotionWorkspace } from '../src/provision-notion.js';

const sender = '9007199254740993';
const timezone = 'Asia/Almaty';
const root = '180cb6d5-8453-49f8-b381-ec8f652ea03e';
const token = 'sandbox-only-test-token';
const account = 'telegram-sandbox';
const ids = {
  meeting: '4c04b334-46ef-478d-a3ed-ec5f4cd157aa', task: 'ea83d094-c438-4f2c-b735-b8a5406deb27',
  note: 'cbbb0930-8a3f-4884-8304-cfbb0e684220', person: '23456c58-939b-4e5b-885e-cf70fc70d63e',
};
const newIds = Object.fromEntries(Object.entries(ids).map(([kind, id]) => [kind, id.replace(/^./u, '7')])) as typeof ids;
const original = `# Test copy\r\nTELEGRAM_ACCOUNT_ID=${account}\r\nNOTION_TOKEN=${token}\r\nNOTION_PARENT_PAGE_ID=${root}\r\nSOME_SECRET='same value # and equals='\r\n`;
const options = { sender, timezone };
const neverProvision = async (): Promise<never> => assert.fail('The provisioner must remain idle');

async function fixture(t: TestContext, contents: string) {
  const directory = await mkdtemp(join(tmpdir(), 'brain-bind-sandbox-test-'));
  const ignored = join(directory, 'node_modules');
  await mkdir(ignored);
  const filename = join(directory, '.env');
  await writeFile(filename, contents);
  t.after(async () => {
    await unlink(filename);
    await rmdir(ignored);
    await rmdir(directory);
  });
  return { filename, ignored, env: {} };
}

test('checks an authorized sandbox without writing the local configuration or provisioning schema', async (t) => {
  const deps = await fixture(t, original);
  let calls = 0;
  const provision: typeof provisionNotionWorkspace = async (configuration) => {
    calls += 1;
    assert.deepEqual(configuration, { token, rootPageId: root, includePeople: true, checkOnly: true });
    return ids;
  };
  assert.equal(await bindTelegramSandbox(options, { ...deps, provision }), 'checked');
  assert.equal(await readFile(deps.filename, 'utf8'), original);
  assert.deepEqual(await readdir(deps.ignored), []);
  assert.equal(calls, 1);
});

test('creates a canonical binding, preserves unrelated secrets and mappings, and verifies idempotently', async (t) => {
  const other = { token: 'other-sandbox-token', timezone: 'UTC', dataSourceIds: newIds, optionalSetting: 'Keep me' };
  const existingLine = `export TELEGRAM_WORKSPACES_JSON = '${JSON.stringify({ 12439: other })}' # Keep mapping comment\r\n`;
  const deps = await fixture(t, `${original}${existingLine}AFTER=untouched\r\n`);
  const calls: boolean[] = [];
  const provision: typeof provisionNotionWorkspace = async (configuration) => {
    calls.push(Boolean(configuration.checkOnly));
    return { ...ids, meeting: ids.meeting.toUpperCase().replaceAll('-', '') };
  };
  assert.equal(await bindTelegramSandbox({ ...options, apply: true }, { ...deps, provision }), 'saved');
  const output = await readFile(deps.filename, 'utf8');
  assert.ok(output.startsWith(original));
  assert.ok(output.includes("export TELEGRAM_WORKSPACES_JSON = '"));
  assert.ok(output.includes("' # Keep mapping comment\r\n"));
  assert.ok(output.endsWith('AFTER=untouched\r\n'));
  const env = parseEnv(output);
  const encoded = env.TELEGRAM_WORKSPACES_JSON!;
  assert.deepEqual(JSON.parse(encoded)['12439'], other);
  assert.deepEqual(telegramWorkspaces(encoded).get(sender), { timezone, token, dataSourceIds: ids });
  assert.equal(env.TELEGRAM_ACTIVE_USER_IDS, undefined);
  assert.equal(await bindTelegramSandbox({ ...options, apply: true }, { ...deps, provision }), 'unchanged');
  assert.deepEqual(calls, [false, true]);
  assert.equal(await readFile(deps.filename, 'utf8'), output);
  assert.deepEqual(await readdir(deps.ignored), []);
});

test('fails before any provider write when the selected root already uses another sender’s source', async (t) => {
  const existing = `${original}TELEGRAM_WORKSPACES_JSON='${JSON.stringify({ 12439: { token, timezone, dataSourceIds: ids } })}'\n`;
  const deps = await fixture(t, existing);
  let passedGuardian = false;
  const provision: typeof provisionNotionWorkspace = async (_options, request) => {
    assert.ok(request);
    await request(`https://api.notion.com/v1/data_sources/${ids.meeting}`);
    passedGuardian = true;
    return ids;
  };
  const request: typeof fetch = async () => assert.fail('The reserved source request must remain local');
  await assert.rejects(bindTelegramSandbox({ ...options, apply: true }, { ...deps, provision, request }), /already bound to another Telegram sender/);
  assert.equal(passedGuardian, false);
  assert.equal(await readFile(deps.filename, 'utf8'), existing);
});

test('refuses different bindings and runs check-only against a previously bound sender', async (t) => {
  const existing = `${original}TELEGRAM_WORKSPACES_JSON='${JSON.stringify({ [sender]: { token, timezone, dataSourceIds: newIds } })}'\n`;
  const deps = await fixture(t, existing);
  const apply = { ...options, apply: true };
  await assert.rejects(bindTelegramSandbox({ ...apply, timezone: 'UTC' }, { ...deps, provision: neverProvision }), /different manual binding/);
  const provision: typeof provisionNotionWorkspace = async (configuration) => {
    assert.equal(configuration.checkOnly, true);
    return ids;
  };
  await assert.rejects(bindTelegramSandbox(apply, { ...deps, provision }), /different manual binding/);
  assert.equal(await readFile(deps.filename, 'utf8'), existing);
});

test('rejects malformed or shadowed dotenv values before touching Notion', async (t) => {
  const deps = await fixture(t, original);
  const apply = { ...options, apply: true };
  const call = (env: NodeJS.ProcessEnv = {}) => bindTelegramSandbox(apply, { ...deps, env, provision: neverProvision });
  const duplicate = `${original}notion_token=duplicate\n`;
  await writeFile(deps.filename, duplicate);
  await assert.rejects(call(), /duplicate variable names/);
  assert.equal(await readFile(deps.filename, 'utf8'), duplicate);
  const multiline = `${original}PRIVATE_KEY='line one\nline two'\n`;
  await writeFile(deps.filename, multiline);
  await assert.rejects(call(), /multiline quoted value/);
  assert.equal(await readFile(deps.filename, 'utf8'), multiline);
  await writeFile(deps.filename, original);
  await assert.rejects(call({ TELEGRAM_ACCOUNT_ID: 'another-bot' }), /ACCOUNT_ID in the shell differs/);
  await assert.rejects(call({ TELEGRAM_WORKSPACES_JSON: JSON.stringify({ [sender]: { token, timezone, dataSourceIds: ids } }) }), /shell differs/);
  await assert.rejects(call({ NOTION_OAUTH_CLIENT_ID: 'local-only' }), /manual-only sandbox/);
  assert.equal(await readFile(deps.filename, 'utf8'), original);
});

test('leaves concurrent operator changes in place and removes the temporary files', async (t) => {
  const deps = await fixture(t, original);
  const changed = `${original}OPERATOR_EDIT=keep\r\n`;
  const provision: typeof provisionNotionWorkspace = async () => {
    await writeFile(deps.filename, changed);
    return ids;
  };
  await assert.rejects(bindTelegramSandbox({ ...options, apply: true }, { ...deps, provision }), /file changed during setup/);
  assert.equal(await readFile(deps.filename, 'utf8'), changed);
  assert.deepEqual(await readdir(deps.ignored), []);
});
