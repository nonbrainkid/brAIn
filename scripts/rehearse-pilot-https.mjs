import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { createServer } from 'node:net';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const root = fileURLToPath(new URL('../', import.meta.url));
const flags = process.argv.slice(2);
assert.ok(new Set(flags).size === flags.length
  && flags.every((flag) => ['--note-work', '--voice-note-work', '--expo-guide', '--ack-reminder', '--task-reminder-link',
    '--google-recovery', '--google-preflight'].includes(flag)),
  'Usage: node scripts/rehearse-pilot-https.mjs [--note-work [--voice-note-work [--expo-guide]] [--ack-reminder] [--task-reminder-link]] [--google-recovery] [--google-preflight]');
const includeNoteWork = flags.includes('--note-work');
const includeReminderAcknowledgement = flags.includes('--ack-reminder');
assert.ok(!includeReminderAcknowledgement || includeNoteWork, '--ack-reminder requires --note-work.');
const includeTaskReminderLink = flags.includes('--task-reminder-link');
assert.ok(!includeTaskReminderLink || includeNoteWork, '--task-reminder-link requires --note-work.');
const includeVoiceNoteWork = flags.includes('--voice-note-work');
assert.ok(!includeVoiceNoteWork || includeNoteWork, '--voice-note-work requires --note-work.');
const includeExpoGuide = flags.includes('--expo-guide');
assert.ok(!includeExpoGuide || includeVoiceNoteWork, '--expo-guide requires --voice-note-work.');
const includeGoogleRecovery = flags.includes('--google-recovery');
const includeGooglePreflight = flags.includes('--google-preflight');
const dayAt = (reference, offset) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Almaty', dateStyle: 'short' })
  .format(reference + offset * 86_400_000);
const voiceTime = Date.now();
const voiceDeadline = includeVoiceNoteWork ? dayAt(voiceTime, 12) : undefined;
const voiceWorkEnvironment = includeVoiceNoteWork ? `BRAIN_HTTPS_VOICE_NOTE_WORK_DAY: "${voiceDeadline}"` : '';
const appRoles = ['migrate', 'http', 'poller', 'worker', 'reminders'];
const bundledFiles = [
  'app-image.tar.gz', 'release.env', 'release.json', 'compose.pilot.yaml', 'compose.pilot.https.yaml',
  'compose.pilot.release.yaml', 'deploy/Caddyfile', 'deploy/PILOT-RELEASE.md',
  'deploy/pilot-settings.env.example', 'deploy/verify-pilot-release.sh',
];
const bundledHelpers = ['scripts/check-pilot-config.mjs', 'scripts/check-pilot-public.mjs'];
const bundledAdmission = 'scripts/check-pilot-admission.mjs';

async function checkedBundle(path) {
  if (!path) return undefined;
  const directory = await realpath(path);
  assert.ok((await lstat(join(directory, 'deploy'))).isDirectory(), 'Expected a regular deploy directory.');
  const checksums = join(directory, 'SHA256SUMS');
  assert.ok((await lstat(checksums)).isFile(), 'Expected a regular checksum file.');
  const lines = (await readFile(checksums, 'utf8')).trimEnd().split(/\r?\n/u);
  const expected = [...bundledFiles];
  if (lines.length > bundledFiles.length) {
    expected.push(...bundledHelpers);
    assert.ok((await lstat(join(directory, 'scripts'))).isDirectory(), 'Expected a regular scripts directory.');
  }
  if (lines.length > expected.length) expected.push(bundledAdmission);
  assert.equal(lines.length, expected.length, 'Expected exactly the release bundle checksums.');
  const pending = new Set(expected);
  for (const line of lines) {
    const match = /^([a-f0-9]{64})  ([A-Za-z0-9./_-]+)$/u.exec(line);
    assert.ok(match && pending.delete(match[2]), 'A checksum entry is missing, duplicated or unexpected.');
    const file = join(directory, match[2]);
    assert.ok((await lstat(file)).isFile(), `Expected a regular file for ${match[2]}.`);
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    assert.equal(hash.digest('hex'), match[1], `Checksum mismatch for ${match[2]}.`);
  }
  const { releaseId, platform, image, imageId, sourceFingerprint } = JSON.parse(await readFile(join(directory, 'release.json'), 'utf8'));
  assert.match(releaseId, /^[a-z0-9](?:[a-z0-9-]{0,47}[a-z0-9])?$/u);
  assert.match(platform, /^linux\/(amd64|arm64)$/u);
  assert.equal(image, `brain-pilot-release:${releaseId}-${platform.split('/')[1]}`);
  assert.match(imageId, /^sha256:[a-f0-9]{64}$/u);
  assert.match(sourceFingerprint, /^[a-f0-9]{64}$/u);
  const settings = (await readFile(join(directory, 'release.env'), 'utf8')).trimEnd().split(/\r?\n/u);
  assert.deepEqual(settings.sort(), [`PILOT_RELEASE_APP_IMAGE=${image}`, `PILOT_RELEASE_PLATFORM=${platform}`,
    `PILOT_RELEASE_IMAGE_ID=${imageId}`].sort(), 'The release environment does not match the image receipt.');
  return { directory, releaseId, platform, image, imageId, sourceFingerprint };
}

const bundle = await checkedBundle(process.env.BRAIN_PILOT_BUNDLE_DIR);
const scratch = new URL('../.runtime/', import.meta.url);
await mkdir(scratch, { recursive: true });
const folder = await mkdtemp(fileURLToPath(new URL('pilot-https-', scratch)));
const runId = randomBytes(5).toString('hex');
const project = 'brain-https-qa-' + runId;
const users = [606001, 606002];

async function hostPorts(count) {
  const reservations = Array.from({ length: count }, () => createServer());
  try {
    return await Promise.all(reservations.map((server) => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    })));
  } finally {
    await Promise.all(reservations.map((server) => new Promise((resolve) => server.close(resolve))));
  }
}

const [httpPort, edgeHttpPort, tlsPort, fixturePort] = await hostPorts(4);
const environmentFile = folder + '/fixture.env';
const overrideFile = folder + '/fixture.yaml';
const redirectUri = `https://localhost:${tlsPort}/oauth/google/callback`;
const password = randomBytes(24).toString('hex');
const edgeVariables = {
  PILOT_HTTP_PORT: String(httpPort), PILOT_HTTPS_HTTP_PORT: String(edgeHttpPort),
  PILOT_HTTPS_PORT: String(tlsPort), PILOT_HTTPS_BIND: '127.0.0.1', PILOT_HTTPS_HOST: 'localhost',
};
await writeFile(environmentFile, Object.entries({
  ...edgeVariables,
  POSTGRES_PASSWORD: password,
  DATABASE_URL: `postgresql://brain:${password}@db:5432/brain`,
  INBOX_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  TELEGRAM_ACCOUNT_ID: project,
  TELEGRAM_BOT_TOKEN: '99110:fixture',
  TELEGRAM_ACTIVE_USER_IDS: users.join(','),
  GOOGLE_OAUTH_CLIENT_ID: 'fixture-client',
  GOOGLE_OAUTH_CLIENT_SECRET: 'fixture-secret',
  GOOGLE_OAUTH_REDIRECT_URI: redirectUri,
  NOTION_OAUTH_CLIENT_ID: 'fixture-notion-client',
  NOTION_OAUTH_CLIENT_SECRET: 'fixture-notion-secret',
  NOTION_OAUTH_REDIRECT_URI: `https://localhost:${tlsPort}/oauth/notion/callback`,
  ...(includeNoteWork ? { GEMINI_API_KEY: 'fixture-note-work', GEMINI_MODEL: 'gemini-fixture-note-work', GEMINI_FALLBACK_MODEL: '' } : {}),
}).map(([name, value]) => `${name}=${value}`).join('\n') + '\n', { mode: 0o600 });
const image = bundle?.image ?? project + ':fixture';
const fixtureScript = (name) => JSON.stringify(join(root, 'scripts', name));
// The app's provider requests are redirected in the fixture-only Compose override.
await writeFile(overrideFile, `x-fixture-app: &fixture-app
${bundle ? '' : `  image: ${image}\n`}  environment:
    NODE_OPTIONS: --import /fixtures/pilot-https-preload.mjs
${voiceWorkEnvironment ? `    ${voiceWorkEnvironment}\n` : ''}  volumes:
    - type: bind
      source: ${fixtureScript('pilot-https-preload.mjs')}
      target: /fixtures/pilot-https-preload.mjs
      read_only: true
services:
${bundle ? '' : `  migrate:\n    image: ${image}\n`}  http: *fixture-app
  poller: *fixture-app
  worker: *fixture-app
  reminders: *fixture-app
  fixture:
    image: node:24-bookworm-slim
    command: [node, /fixtures/pilot-https-fixture.mjs]
${voiceWorkEnvironment ? `    environment:\n      ${voiceWorkEnvironment}\n` : ''}    volumes:
      - type: bind
        source: ${fixtureScript('pilot-https-fixture.mjs')}
        target: /fixtures/pilot-https-fixture.mjs
        read_only: true
    ports:
      - "127.0.0.1:${fixturePort}:8080"
`, { mode: 0o600 });

const environment = { ...process.env, ...edgeVariables, POSTGRES_PASSWORD: password, STAGING_ENV_FILE: environmentFile,
  ...(bundle ? { PILOT_RELEASE_APP_IMAGE: bundle.image, PILOT_RELEASE_PLATFORM: bundle.platform } : {}) };
const composeDirectory = bundle?.directory ?? root;
const composeArgs = ['compose', '--project-directory', composeDirectory,
  ...(bundle ? ['--env-file', join(composeDirectory, 'release.env')] : []), '--env-file', environmentFile, '-p', project,
  '-f', join(composeDirectory, 'compose.pilot.yaml'), '-f', join(composeDirectory, 'compose.pilot.https.yaml'),
  ...(bundle ? ['-f', join(composeDirectory, 'compose.pilot.release.yaml')] : []), '-f', overrideFile, '--profile', 'telegram'];
function docker(args, timeout = 90_000) {
  const result = spawnSync('docker', args, { cwd: root, env: environment, encoding: 'utf8', timeout, windowsHide: true });
  if (result.error || result.status !== 0) {
    throw new Error(`Docker ${args[0]} did not finish successfully. See the rehearsal logs.`, { cause: result.error });
  }
  return result.stdout.trim();
}
const compose = (...args) => docker([...composeArgs, ...args]);
const postgres = (sql) => compose('exec', '-T', 'db', 'psql', '-U', 'brain', '-d', 'brain', '-qAt', '-v', 'ON_ERROR_STOP=1', '-c', sql);

function verifyLoadedImage() {
  const expected = [bundle.imageId, bundle.platform].join(' ');
  const inspect = () => docker(['image', 'inspect', '--format', '{{.Id}} {{.Os}}/{{.Architecture}}', bundle.image]);
  const existing = docker(['image', 'ls', '--filter', `reference=${bundle.image}`, '--format', '{{.Repository}}:{{.Tag}}']);
  if (existing) assert.equal(inspect(), expected, 'The release tag already refers to a different image.');
  docker(['image', 'load', '--input', join(bundle.directory, 'app-image.tar.gz')], 240_000);
  assert.equal(inspect(), expected, 'The imported image does not match the release receipt.');
}

function verifyReleaseRoles() {
  const ids = compose('ps', '--all', '-q', ...appRoles).split(/\s+/u);
  assert.equal(ids.length, appRoles.length);
  const containers = JSON.parse(docker(['inspect', ...ids]));
  assert.deepEqual(containers.map(({ Config }) => Config.Labels['com.docker.compose.service']).sort(), [...appRoles].sort());
  for (const { Image, Config } of containers) {
    assert.equal(Image, bundle.imageId, `${Config.Labels['com.docker.compose.service']} is not using the imported image.`);
  }
}

async function until(label, operation, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await operation();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
    await delay(200);
  }
}

async function fixture(path, body) {
  const response = await fetch(`http://127.0.0.1:${fixturePort}/fixture/${path}`, {
    // Docker recreation can outlast an idle socket while this process waits for Compose.
    headers: { connection: 'close', ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(4_000),
  });
  assert.equal(response.ok, true, `Fixture action ${path} failed`);
  return response.json();
}

let ca;
function https(path, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: 'localhost', servername: 'localhost', family: 4, port: tlsPort, ca, method, path, headers }, (res) => {
      res.setEncoding('utf8');
      let body = '';
      for (const event of ['error', 'aborted']) res.once(event, () => reject(new Error('HTTPS response interrupted')));
      res.on('data', (data) => { body += data; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.setTimeout(5_000, () => req.destroy(new Error('HTTPS request timed out')));
    req.once('error', reject);
    req.end();
  });
}

const snapshot = () => fixture('snapshot');
async function chat(chatId, input, { waitForSetup = false } = {}) {
  const start = (await snapshot()).messages.length;
  const { updateId } = await fixture('update', { chatId, ...(typeof input === 'string' ? { text: input } : input) });
  const reply = await until('a reply from the real Telegram worker', async () => (await snapshot()).messages.slice(start)
    .find((message) => Number(message.chat_id) === chatId));
  if (waitForSetup) {
    assert.ok(Number.isSafeInteger(updateId) && updateId > 0);
    await until('the accepted setup reply in PostgreSQL', () => postgres(`
      SELECT reply_kind FROM ingress_inbox
      WHERE provider = 'telegram' AND event_id = '99110:${updateId}'
        AND sealed_event IS NULL AND reply_accepted_at IS NOT NULL
    `) === 'setup');
  }
  return reply;
}
async function begin(chatId, replacing = false) {
  const reply = await chat(chatId, '/google');
  if (replacing) assert.match(reply.text, /Новое подключение Google заменит сохранённый доступ после подтверждения/u);
  const url = new URL(reply.text.split('\n').at(-1));
  assert.equal(url.origin, 'https://accounts.google.com');
  assert.equal(url.searchParams.get('redirect_uri'), redirectUri);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  const state = url.searchParams.get('state');
  const challenge = url.searchParams.get('code_challenge');
  assert.match(state ?? '', /^[A-Za-z0-9_-]{43}$/u);
  assert.match(challenge ?? '', /^[A-Za-z0-9_-]{43}$/u);
  return { chatId, state, challenge };
}
const callbackPath = (state, code) => '/oauth/google/callback?' + new URLSearchParams({ state, code });
async function authorization(link) {
  const code = 'qa-' + randomBytes(12).toString('hex');
  await fixture('grant', { code, owner: link.chatId, challenge: link.challenge, redirectUri });
  return callbackPath(link.state, code);
}
function protectedResponse(response, status) {
  assert.equal(response.status, status);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(response.headers['referrer-policy'], 'no-referrer');
  assert.match(response.headers['content-security-policy'], /frame-ancestors 'none'/u);
}
async function callback(link, path) {
  const before = await snapshot();
  const response = await https(path);
  protectedResponse(response, 200);
  const code = /\/google ([A-Za-z0-9_-]{16})/u.exec(response.body)?.[1];
  assert.ok(code);
  const after = await snapshot();
  const confirmations = after.messages.slice(before.messages.length);
  assert.equal(confirmations.length, 1);
  assert.equal(Number(confirmations[0].chat_id), link.chatId);
  assert.ok(confirmations[0].text.includes(code));
  assert.equal(after.tokenExchanges, before.tokenExchanges + 1);
  return code;
}
async function confirm(owner, code) {
  assert.match((await chat(owner, '/google ' + code)).text, /^Google подключён/u);
}
async function verifyTasks(owner, other) {
  const reply = await chat(owner, '/tasks');
  assert.ok(reply.text.includes('Task for ' + owner));
  assert.ok(!reply.text.includes('Task for ' + other));
}

const bindings = () => postgres('SELECT binding FROM google_connections ORDER BY binding').split(/\r?\n/u).filter(Boolean);

async function checkGooglePreflight({ args, status, availability, owner, refreshes = 0, availabilityRequests = 0, hostMismatch = false }) {
  const before = await snapshot();
  const command = [...composeArgs, 'exec', '-T', 'worker', 'node', 'dist/src/check-pilot-google.js', ...args];
  const result = spawnSync('docker', command, { cwd: root, env: environment, encoding: 'utf8', timeout: 45_000, windowsHide: true });
  if (result.error || result.status !== status) {
    throw new Error(`Unexpected exit status for Google preflight (${availability ?? 'sender selection'}).`, { cause: result.error });
  }
  if (availability === undefined) {
    assert.ok(!result.stdout.trim() && result.stderr.includes('--sender'), 'Preflight must require a selected active sender');
  } else {
    let receipt;
    try { receipt = JSON.parse(result.stdout); }
    catch { assert.fail('Google preflight did not return a JSON receipt'); }
    assert.equal(receipt.availability, availability);
    assert.equal(receipt.callback, 'loopback');
    assert.equal(receipt.callbackMatchesHost, hostMismatch ? false : null);
    const allowedFields = ['availability', 'callback', 'callbackMatchesHost'];
    if (!hostMismatch) {
      allowedFields.push('checkedAt', 'refreshRequests', 'availabilityRequests');
      assert.equal(receipt.refreshRequests, refreshes);
      assert.equal(receipt.availabilityRequests, availabilityRequests);
      assert.ok(Number.isFinite(Date.parse(receipt.checkedAt)));
    }
    assert.ok(Object.keys(receipt).sort().join(',') === allowedFields.sort().join(','), 'Preflight receipt cannot expose account data');
  }
  const after = await snapshot();
  assert.equal(after.refreshes - before.refreshes, refreshes);
  assert.equal(after.tokenExchanges, before.tokenExchanges);
  assert.equal(after.taskWrites + after.taskDeletes + after.eventWrites + after.eventDeletes,
    before.taskWrites + before.taskDeletes + before.eventWrites + before.eventDeletes);
  assert.equal(after.messages.length, before.messages.length);
  const successfulRead = availability === 'verified';
  const observed = Object.entries(after.availabilityReads).filter(([id, count]) => count !== (before.availabilityReads[id] ?? 0));
  assert.ok(successfulRead ? observed.length === 1 && observed[0][0] === String(owner)
    && observed[0][1] === (before.availabilityReads[owner] ?? 0) + 1 : observed.length === 0,
  'Preflight availability reads must be isolated to the selected consenting account');
}

const googleSender = (owner) => ['--sender', String(owner)];
const verifyGooglePreflight = (owner) => checkGooglePreflight({ args: googleSender(owner), status: 0,
  availability: 'verified', owner, availabilityRequests: 1 });
const revokedGooglePreflight = (owner) => checkGooglePreflight({ args: googleSender(owner), status: 1,
  availability: 'reconnect-required', refreshes: 1, availabilityRequests: 1 });

async function recoverGoogle(owner, other, originalBinding) {
  const initialBindings = bindings();
  assert.equal(initialBindings.length, 2);
  assert.ok(initialBindings.includes(originalBinding));
  const otherBinding = initialBindings.find((binding) => binding !== originalBinding);
  assert.ok(otherBinding);
  const before = await snapshot();

  await fixture('revoke', { owner });
  if (includeGooglePreflight) await revokedGooglePreflight(owner);
  const afterRevoke = await chat(owner, '/tasks');
  assert.ok(!afterRevoke.text.includes('Task for '), 'The revoked account must not receive any task rows');
  const rejected = await snapshot();
  assert.ok((rejected.rejectedRefreshes[owner] ?? 0) > (before.rejectedRefreshes[owner] ?? 0),
    'The fixture must return invalid_grant for the revoked owner');
  await verifyTasks(other, owner);

  const replacement = await begin(owner, true);
  assert.deepEqual(await begin(owner, true), replacement, 'Retrying /google should reuse the pending consent');
  assert.ok(bindings().join('\n') === initialBindings.join('\n'), 'Both bindings must remain until Telegram confirmation');
  const path = await authorization(replacement);
  const code = await callback(replacement, path);
  const afterCallback = await snapshot();
  protectedResponse(await https(path), 200);
  assert.equal((await snapshot()).tokenExchanges, afterCallback.tokenExchanges);
  assert.match((await chat(other, '/google ' + code)).text, /код уже использован или истёк/u);
  assert.ok(!(await chat(owner, '/tasks')).text.includes('Task for '), 'The replacement token requires owner confirmation');
  await verifyTasks(other, owner);
  assert.ok(bindings().join('\n') === initialBindings.join('\n'), 'The callback must not replace a binding by itself');

  await confirm(owner, code);
  assert.match((await chat(owner, '/google ' + code)).text, /код уже использован или истёк/u);
  const recoveredBindings = bindings();
  assert.equal(recoveredBindings.length, 2);
  assert.ok(recoveredBindings.includes(otherBinding) && !recoveredBindings.includes(originalBinding),
    'Only the revoked owner should get a different binding');
  await verifyTasks(owner, other);
  await verifyTasks(other, owner);
  const after = await snapshot();
  assert.equal(after.rejectedRefreshes[owner], rejected.rejectedRefreshes[owner], 'A definitive revocation should not retry refresh');
  assert.equal(after.rejectedRefreshes[other], before.rejectedRefreshes[other]);
  assert.equal(after.tokenExchanges, before.tokenExchanges + 1);
  assert.deepEqual([after.taskWrites, after.eventWrites], [before.taskWrites, before.eventWrites]);
  return { invalidGrantObserved: true, recoveredWithoutDisconnect: true, oldBindingRetired: true,
    otherBindingUnchanged: true, sameChatConfirmation: true, recoveryCallbackReplayDeduplicated: true };
}

function verifyNotePublicationSchema() {
  const schema = postgres(`SELECT string_agg(column_name || ':' || data_type, ',' ORDER BY column_name)
    FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'second_brain_github_grants'`);
  assert.equal(schema, 'binding_key:text,generation:uuid,subject_key:text', 'Migration 040 is missing its GitHub note grants schema');
}

function button(reply, prefix) {
  const selected = reply.reply_markup?.inline_keyboard?.flat().find(({ callback_data }) => callback_data.startsWith(prefix));
  assert.ok(selected, `Expected Telegram button ${prefix}`);
  return { callbackData: selected.callback_data };
}

const noteSource = 'PILOT-HTTPS-NOTE-SOURCE private rehearsal';
const noteTaskTitle = 'Expo-ға slides дайындау';
const voiceNoteBody = `Айдана айтты: deadline ${voiceDeadline}, 3 slides дайындау, егер prototype дайын болса.`;
const expectedVoiceTranscript = `Запиши заметку: «Э-э, ${voiceNoteBody}».`;

async function saveWorkNote(owner) {
  const capture = await chat(owner, `/note verbatim ${noteSource}`);
  const noteId = /\/note-show ([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})/u.exec(capture.text)?.[1];
  assert.ok(noteId, 'The worker did not return a saved note card');
  return noteId;
}

async function saveVoiceWorkNote(owner, other) {
  const before = await snapshot();
  assert.deepEqual([before.modelCalls, before.tokenExchanges, before.taskWrites, before.eventWrites], [0, 0, 0, 0]);
  assert.equal(postgres('SELECT count(*) FROM second_brain_notes'), '0');
  const capture = await chat(owner, { voiceFile: 'pilot-fixture-voice-note' });
  const noteId = /\/note-show ([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})/u.exec(capture.text)?.[1];
  assert.ok(noteId && capture.text.includes(noteTaskTitle), 'Expected a saved note card from the voice update');
  assert.equal(postgres('SELECT count(*) FROM second_brain_notes'), '1');

  const recall = await chat(owner, '/notes Айдана');
  assert.ok(recall.text.includes(`/note-show ${noteId}`) && recall.text.includes(noteTaskTitle)
    && recall.text.includes('Теги · Айдана · slides'), 'Expected one tagged note with its source link');
  const source = await chat(owner, `/note-show ${noteId}`);
  assert.ok(source.text.includes(`\n\n${voiceNoteBody}\n\n`) && !source.text.includes('Э-э,'), 'Expected a cleaned, factual note');
  const transcript = await chat(owner, button(source, 'n:o:'));
  assert.equal(transcript.text, `${noteTaskTitle} · расшифровка\n\n${expectedVoiceTranscript}`);
  for (const input of ['/notes Айдана', `/note-show ${noteId}`, `/note-original ${noteId}`]) {
    const denied = await chat(other, input);
    assert.match(denied.text, /Заметк(?:а не найдена|и не найдены)\./u);
    for (const privateValue of [noteId, noteTaskTitle, voiceNoteBody, expectedVoiceTranscript]) assert.ok(!denied.text.includes(privateValue));
  }
  const after = await snapshot();
  assert.deepEqual([after.voiceFileLookups, after.voiceDownloads, after.voicePlannerCalls, after.voiceEditorCalls], [1, 1, 1, 1]);
  assert.deepEqual([after.modelCalls, after.tokenExchanges, after.taskWrites, after.eventWrites], [2, 0, 0, 0]);
  assert.deepEqual(after.violations, []);
  return noteId;
}

async function expoGuideState() {
  const { googleRequests, modelCalls, tokenExchanges, refreshes, violations } = await snapshot();
  const records = postgres(`
    SELECT json_build_object(
      'notes', (SELECT md5(coalesce(jsonb_agg(note ORDER BY note.id)::text, '')) FROM second_brain_notes note),
      'actions', (SELECT count(*) FROM notion_actions),
      'reminders', (SELECT count(*) FROM one_off_reminders),
      'activity', (SELECT count(*) FROM pilot_activity_days),
      'oauth_links', (SELECT count(*) FROM google_oauth_links),
      'google_connections', (SELECT count(*) FROM google_connections),
      'google_creates', (SELECT count(*) FROM google_creates))
  `);
  return { googleRequests, modelCalls, tokenExchanges, refreshes, violations, records };
}

async function verifyExpoGuide(connected, noteId) {
  const before = await expoGuideState();
  const readGuide = (user, command = '/expo') => chat(user, command, { waitForSetup: true });
  for (const [index, user] of users.entries()) {
    const { text, reply_markup } = await readGuide(user);
    assert.match(text, /\/note-style clean/u);
    assert.match(text, /\/remind YYYY-MM-DD HH:MM/u);
    assert.equal(reply_markup, undefined);
    if (connected[index]) {
      assert.match(text, /Google connection is saved/u);
      assert.doesNotMatch(text, /computer running brAIn/u);
    } else {
      assert.match(text, /computer running brAIn/u);
      assert.doesNotMatch(text, /Google connection is saved/u);
    }
  }

  if (noteId) {
    const card = await readGuide(users[0], `/expo ${noteId}`);
    assert.match(card.text, /Voice note · clean · Tags 2\nTranscript saved/u);
    for (const command of ['/note-show', '/note-original', '/note-work']) assert.ok(card.text.includes(`${command} ${noteId}`));
    assert.equal(card.reply_markup, undefined);
    for (const value of [noteTaskTitle, voiceNoteBody, expectedVoiceTranscript]) assert.ok(!card.text.includes(value));

    const denied = await readGuide(users[1], `/expo ${noteId}`);
    const missing = await readGuide(users[1], `/expo ${randomUUID()}`);
    assert.equal(denied.text, missing.text);
    assert.match(denied.text, /note is unavailable/u);
    assert.doesNotMatch(denied.text, /\/note-(?:show|original|work)\b/u);
    for (const value of [noteId, noteTaskTitle, voiceNoteBody, expectedVoiceTranscript]) assert.ok(!denied.text.includes(value));
    assert.equal(denied.reply_markup, undefined);
  }
  assert.deepEqual(await expoGuideState(), before, '/expo calls must leave provider and product state unchanged');
}

async function openWorkPrompt(owner, noteId) {
  const card = await chat(owner, `/note-show ${noteId}`);
  assert.ok(card.text.includes(includeVoiceNoteWork ? voiceNoteBody : noteSource));
  const prompt = await chat(owner, button(card, 'n:w:'));
  assert.deepEqual(prompt.reply_markup, { force_reply: true });
  assert.match(prompt.text, /^Задача и рабочий блок\n/u);
  assert.ok(Number.isSafeInteger(prompt.message_id) && prompt.message_id > 0);
  return prompt.message_id;
}

async function verifyNoteWork(owner, other, noteId, promptId) {
  const now = Date.now();
  const deadline = voiceDeadline ?? new Date(now + 12 * 86_400_000).toISOString().slice(0, 10);
  const blockDay = includeVoiceNoteWork ? dayAt(voiceTime, 11) : new Date(now + 11 * 86_400_000).toISOString().slice(0, 10);
  const snapshotBefore = await snapshot();
  const writeCounts = ({ taskWrites, eventWrites }) => [taskWrites, eventWrites];
  assert.deepEqual(writeCounts(snapshotBefore), [0, 0]);
  const preview = await chat(owner, {
    text: `Дай задачу «${noteTaskTitle}», дедлайн ${deadline}, work block ${blockDay} с 14:30 до 15:15.`,
    replyToMessageId: promptId,
  });
  for (const item of ['Google Tasks', 'Google Calendar', noteTaskTitle, `/note-show ${noteId}`]) {
    assert.ok(preview.text.includes(item), `The note work preview did not contain ${item}`);
  }
  assert.match(preview.text, /14:30.*15:15/u);
  assert.ok(!preview.text.includes(includeVoiceNoteWork ? voiceNoteBody : noteSource));
  const afterPreview = await snapshot();
  assert.equal(afterPreview.modelCalls, snapshotBefore.modelCalls + 1);
  assert.deepEqual(writeCounts(afterPreview), [0, 0]);

  const approval = button(preview, 'c:');
  const wrongOwner = await chat(other, approval);
  assert.ok(!wrongOwner.text.includes(noteTaskTitle) && !wrongOwner.text.includes(noteId));
  const beforeApproval = await snapshot();
  assert.deepEqual(writeCounts(beforeApproval), [0, 0]);

  const applied = await chat(owner, approval);
  const afterApply = await snapshot();
  assert.deepEqual(writeCounts(afterApply), [1, 1]);
  assert.ok(afterApply.taskReads > beforeApproval.taskReads, 'The worker did not re-read the task by ID');
  assert.ok(afterApply.eventReads > beforeApproval.eventReads, 'The worker did not re-read the block by ID');
  const [task] = afterApply.tasks;
  const [block] = afterApply.events;
  assert.equal(afterApply.tasks.length, 1);
  assert.equal(afterApply.events.length, 1);
  assert.equal(task.owner, owner);
  assert.equal(task.title, noteTaskTitle);
  assert.equal(task.status, 'needsAction');
  assert.equal(new Date(task.due).toISOString(), `${deadline}T00:00:00.000Z`);
  assert.equal(task.notes ?? '', '');
  assert.equal(block.owner, owner);
  assert.equal(block.summary, noteTaskTitle);
  assert.equal(block.visibility, 'private');
  assert.equal(block.organizer.self, true);
  assert.deepEqual(block.reminders, { useDefault: false });
  assert.ok(!block.attendees?.length && !block.description);
  assert.equal(new Date(block.start.dateTime).toISOString(), `${blockDay}T09:30:00.000Z`);
  assert.equal(new Date(block.end.dateTime).toISOString(), `${blockDay}T10:15:00.000Z`);
  const planId = approval.callbackData.slice(2);
  await chat(owner, approval);
  assert.deepEqual(writeCounts(await snapshot()), [1, 1]);

  assert.equal(postgres('SELECT count(*) FROM one_off_reminders'), '0');
  const queued = await chat(owner, `/note-work-remind ${planId} 1 19:00`);
  const reminderId = /\/remind-cancel ([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})/u.exec(queued.text)?.[1];
  assert.ok(reminderId && queued.text.includes(noteTaskTitle), 'The worker did not schedule the exact task reminder');
  const reminderRow = () => postgres(`SELECT state || ':' || attempts || ':' ||
    to_char(scheduled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI') FROM one_off_reminders WHERE id = '${reminderId}'`);
  assert.equal(reminderRow(), `pending:0:${blockDay}T14:00`);
  const freshTaskLink = includeTaskReminderLink
    ? (await fixture('task-reminder-link', { owner, id: task.id })).webViewLink
    : undefined;
  const beforeReminder = await snapshot();
  // Advance only this fixture's delivery timestamp, after verifying the original due-relative schedule.
  assert.equal(postgres(`UPDATE one_off_reminders SET scheduled_at = statement_timestamp(), next_attempt_at = statement_timestamp()
    WHERE id = '${reminderId}' AND state = 'pending' AND attempts = 0 RETURNING id`), reminderId);
  await until('the imported scheduler to send the explicit reminder', () => reminderRow().startsWith('sent:1:'), 55_000);
  const afterReminder = await snapshot();
  const alarm = afterReminder.messages.slice(beforeReminder.messages.length);
  assert.equal(alarm.length, 1);
  assert.equal(Number(alarm[0].chat_id), owner);
  assert.ok(alarm[0].text.includes(noteTaskTitle));
  assert.ok(afterReminder.taskReads > beforeReminder.taskReads, 'The scheduler did not re-read the task by ID');

  if (includeTaskReminderLink) {
    assert.ok(typeof freshTaskLink === 'string' && freshTaskLink !== task.webViewLink);
    assert.ok(alarm[0].text.split('\n').includes(freshTaskLink), 'The reminder must show the current provider link');
    assert.ok(!alarm[0].text.split('\n').includes(task.webViewLink), 'The reminder retained the old provider link');
    assert.equal(alarm[0].link_preview_options?.is_disabled, true);
    assert.equal(afterReminder.taskReads, beforeReminder.taskReads + 1);
    assert.equal(afterReminder.googleRequests, beforeReminder.googleRequests + 1, 'The link must reuse the scheduled task check');
    for (const key of ['tokenExchanges', 'refreshes', 'modelCalls', 'taskWrites', 'taskDeletes', 'eventWrites', 'eventDeletes']) {
      assert.equal(afterReminder[key], beforeReminder[key], `Unexpected ${key} while dispatching the reminder`);
    }
  }

  if (includeReminderAcknowledgement) {
    const sent = reminderRow();
    const acknowledgement = button(alarm[0], 'ra:');
    assert.match(acknowledgement.callbackData, new RegExp(`^ra:${reminderId}:[A-Za-z0-9_-]{22}$`, 'u'));
    const acknowledgedAt = () => postgres(`SELECT acknowledged_at::text FROM one_off_reminders WHERE id = '${reminderId}'`);
    assert.equal(acknowledgedAt(), '');
    assert.match((await chat(other, acknowledgement)).text, /^This reminder acknowledgement is unavailable\.$/u);
    assert.equal(acknowledgedAt(), '');
    assert.match((await chat(owner, acknowledgement)).text, /^Reminder acknowledged\.$/u);
    const first = acknowledgedAt();
    assert.ok(Number.isFinite(Date.parse(first)));
    assert.match((await chat(owner, acknowledgement)).text, /^Reminder acknowledged\.$/u);
    assert.equal(acknowledgedAt(), first, 'A repeat tap must preserve the first acknowledgement');
    assert.equal(reminderRow(), sent, 'Acknowledgement must preserve the delivery outcome and attempt count');
    assert.match((await chat(owner, '/reminders')).text, /Acknowledged by you/u);
    const afterAcknowledgement = await snapshot();
    assert.equal(afterAcknowledgement.messages.filter(({ chat_id, text }) => Number(chat_id) === owner && text === alarm[0].text).length, 1);
  }

  for (const index of [0, 1]) await chat(owner, button(applied, `u:${planId}:${index}`));
  const afterUndo = await snapshot();
  assert.deepEqual(writeCounts(afterUndo), [1, 1]);
  assert.deepEqual([afterUndo.taskDeletes, afterUndo.eventDeletes], [1, 1]);
  assert.deepEqual(afterUndo.tasks, []);
  assert.equal(afterUndo.events.find(({ id }) => id === block.id)?.status, 'cancelled');
  assert.deepEqual(afterUndo.violations, []);
  return { mixedText: true, promptSurvivedRestart: true, wrongOwnerDidNotWrite: true, writesBeforeConfirmation: 0,
    taskAndCalendarReadById: true, approvalReplayDidNotWrite: true, explicitTaskReminderSentOnce: true,
    reminderFixtureDeliveryTimeAdvanced: true, cleanupVerified: true,
    ...(includeReminderAcknowledgement ? { reminderAcknowledgementVerified: true } : {}),
    ...(includeTaskReminderLink ? { taskReminderSourceLinkVerified: true } : {}) };
}

let verified = false;
let launchAttempted = false;
try {
  compose('config', '--quiet');
  if (bundle) {
    const { services } = JSON.parse(compose('config', '--format', 'json'));
    assert.deepEqual(Object.keys(services).sort(), [...appRoles, 'db', 'edge', 'fixture'].sort());
    for (const role of appRoles) {
      assert.equal(services[role].image, bundle.image);
      assert.equal(services[role].platform, bundle.platform);
      assert.equal(services[role].pull_policy, 'never');
      assert.equal(services[role].build, undefined);
    }
    verifyLoadedImage();
  } else {
    // Build just once because the application roles share the same image.
    docker([...composeArgs, 'build', 'migrate'], 240_000);
  }
  launchAttempted = true;
  compose('up', '-d', '--no-build', '--wait', '--wait-timeout', '75');
  if (bundle) verifyReleaseRoles();
  if (includeNoteWork) verifyNotePublicationSchema();
  await until('the fixture', () => snapshot().catch(() => undefined));
  ca = await until('the local Caddy certificate authority', () => {
    try { return compose('exec', '-T', 'edge', 'cat', '/data/caddy/pki/authorities/local/root.crt'); }
    catch { /* Caddy may still be generating its local CA. */ }
  });
  assert.match(ca, /BEGIN CERTIFICATE/u);
  // Compose can return once Caddy is running even before it has a leaf certificate.
  protectedResponse(await until('the first HTTPS callback', async () => {
    const response = await https('/oauth/google/callback').catch(() => undefined);
    return response?.status === 400 ? response : undefined;
  }), 400);

  for (const path of ['/healthz', '/', '/webhooks/telegram', '/oauth/google/callback/extra', '/oauth/google/CALLBACK']) {
    assert.equal((await https(path)).status, 404, path);
  }
  assert.equal((await https('/webhooks/telegram', { method: 'POST' })).status, 404);
  assert.equal((await https('/oauth/google/callback', { method: 'POST' })).status, 404);
  assert.equal((await https('/oauth/google/callback', { headers: { Host: 'unrelated.invalid' } })).status, 421);
  protectedResponse(await https('/oauth/notion/callback'), 400);

  if (includeGooglePreflight) {
    await checkGooglePreflight({ args: [], status: 2 });
    await checkGooglePreflight({ args: googleSender(users[0]), status: 1, availability: 'not-connected' });
  }

  // Save before linking Google so the test exercises the local note without an optional Docs mirror.
  const noteId = includeVoiceNoteWork ? await saveVoiceWorkNote(users[0], users[1])
    : includeNoteWork ? await saveWorkNote(users[0]) : undefined;
  if (includeExpoGuide) await verifyExpoGuide([false, false]);

  const [first, second] = [await begin(users[0]), await begin(users[1])];
  assert.notEqual(first.state, second.state);
  assert.notEqual(first.challenge, second.challenge);
  assert.match(postgres("UPDATE google_oauth_links SET expires_at = clock_timestamp() - interval '1 second' WHERE stage = 'awaiting_oauth' RETURNING stage"),
    /^awaiting_oauth\r?\nawaiting_oauth$/u);
  protectedResponse(await https(await authorization(first)), 400);
  assert.equal((await snapshot()).tokenExchanges, 0);

  const liveLinks = [await begin(users[0]), await begin(users[1])];
  assert.notEqual(first.state, liveLinks[0].state);
  const paths = [await authorization(liveLinks[0]), await authorization(liveLinks[1])];
  protectedResponse(await https(paths[0] + '&state=duplicate'), 400);
  assert.equal((await snapshot()).tokenExchanges, 0);
  const codes = [await callback(liveLinks[0], paths[0]), await callback(liveLinks[1], paths[1])];
  const beforeReplay = await snapshot();
  const replay = await https(paths[0]);
  protectedResponse(replay, 200);
  assert.ok(replay.body.includes(codes[0]));
  const afterReplay = await snapshot();
  assert.equal(afterReplay.tokenExchanges, beforeReplay.tokenExchanges);
  assert.equal(afterReplay.messages.length, beforeReplay.messages.length);
  assert.match((await chat(users[0], '/tasks')).text, /^Подключи Google/u);
  assert.match((await chat(users[1], '/google ' + codes[0])).text, /код уже использован или истёк/u);
  assert.equal(postgres('SELECT count(*) FROM google_connections'), '0');
  if (includeGooglePreflight) {
    await checkGooglePreflight({ args: googleSender(users[0]), status: 1, availability: 'not-connected' });
  }
  await confirm(users[0], codes[0]);
  const originalBinding = includeGoogleRecovery ? bindings()[0] : undefined;
  if (includeExpoGuide) await verifyExpoGuide([true, false]);
  await confirm(users[1], codes[1]);
  assert.equal(postgres('SELECT count(DISTINCT binding) FROM google_connections'), '2');
  if (includeExpoGuide) await verifyExpoGuide([true, true], noteId);
  await verifyTasks(users[0], users[1]);
  await verifyTasks(users[1], users[0]);
  if (includeGooglePreflight) {
    await verifyGooglePreflight(users[0]);
    await verifyGooglePreflight(users[1]);
    await checkGooglePreflight({ args: [...googleSender(users[0]), '--public-hostname', 'pilot.fixture.brain.kz'],
      status: 1, availability: 'skipped', hostMismatch: true });
  }

  let googleRecovery;
  if (includeGoogleRecovery) {
    googleRecovery = await recoverGoogle(users[0], users[1], originalBinding);
  } else {
    await fixture('revoke', { owner: users[0] });
    if (includeGooglePreflight) await revokedGooglePreflight(users[0]);
    assert.match((await chat(users[0], '/tasks')).text, /^Google Tasks пока недоступен/u);
    assert.ok((await snapshot()).refreshes >= 1);
    await verifyTasks(users[1], users[0]);
    assert.match((await chat(users[0], '/google-disconnect')).text, /отключена/u);
    const reassigned = await begin(users[0]);
    await confirm(users[0], await callback(reassigned, await authorization(reassigned)));
    await verifyTasks(users[0], users[1]);
  }
  if (includeGooglePreflight) await verifyGooglePreflight(users[0]);
  const promptId = includeNoteWork ? await openWorkPrompt(users[0], noteId) : undefined;

  // Caddy runtime errors can attach the complete request even without access logs.
  compose('stop', 'http');
  const logState = 'qa-state-' + randomBytes(12).toString('hex');
  const logCode = 'qa-code-' + randomBytes(12).toString('hex');
  assert.equal((await https(callbackPath(logState, logCode))).status, 502);
  const edgeLogs = compose('logs', '--no-color', 'edge');
  assert.match(edgeLogs, /http\.log\.error/u);
  assert.ok(!edgeLogs.includes(logState) && !edgeLogs.includes(logCode));
  const restartStartedAt = new Date().toISOString();
  compose('up', '-d', '--no-deps', '--no-build', '--force-recreate', '--wait', '--wait-timeout', '60',
    'http', 'poller', 'worker', 'reminders', 'edge');
  protectedResponse(await until('the HTTPS callback after restart', async () => {
    const response = await https('/oauth/google/callback').catch(() => undefined);
    return response?.status === 400 ? response : undefined;
  }), 400);
  assert.equal(compose('exec', '-T', 'edge', 'cat', '/data/caddy/pki/authorities/local/root.crt'), ca);
  if (includeNoteWork) verifyNotePublicationSchema();
  await verifyTasks(users[0], users[1]);
  await verifyTasks(users[1], users[0]);
  assert.equal(postgres('SELECT count(DISTINCT binding) FROM google_connections'), '2');
  const noteWork = includeNoteWork ? await verifyNoteWork(users[0], users[1], noteId, promptId) : undefined;

  if (bundle) verifyReleaseRoles();
  const readiness = await until('Telegram component readiness after restart', () => {
    try {
      const ready = JSON.parse(compose('exec', '-T', 'worker', 'node', 'dist/src/check-pilot.js', '--since', restartStartedAt));
      if (ready.ready && ready.readyInbox.count === 0 && ready.overdueReminders.count === 0) return ready;
    } catch { /* Components may still be starting. */ }
  }, 50_000);

  const final = await snapshot();
  const result = {
    verified: true, scope: includeNoteWork ? 'localhost HTTPS, simulated Telegram, Google, and Gemini' : 'localhost HTTPS, simulated Telegram and Google',
    connectedAccounts: 2, tokenExchanges: final.tokenExchanges,
    callbackReplayDeduplicated: true, expiredCallbackRejected: true, credentialLogsRedacted: true,
    accountIsolation: true, grantRevocationAndReconnect: true, serverAndCertificateRestart: true,
    readiness,
    ...(googleRecovery ? { googleRecovery } : {}),
    ...(includeGooglePreflight ? { googlePreflight: { multipleAccountsRequireSender: true, unlinkedAndPendingReported: true,
      verifiedBothConfirmedAccounts: true, hostnameMismatchSkippedProviderCalls: true, revokedGrantReported: true,
      recoveredGrantVerified: true, providerWritesAndTelegramMessages: 0 } } : {}),
    ...(noteWork ? { noteWork, migration040BeforeAndAfterRestart: true } : {}),
    ...(includeVoiceNoteWork ? { voiceNoteWork: { syntheticOggOpusHeader: true, fixtureTranscriptRU_KK_EN: true,
      capturedBeforeGoogleConnection: true, groundedTagsAndExactRecallSource: true, nameDateCountAndConditionPreserved: true,
      originalTranscriptExact: true, secondAccountDenied: true, sameNoteTaskBlockReminderAndUndo: true } } : {}),
    ...(includeExpoGuide ? { expoGuide: { loopbackBeforeConsent: true, firstConfirmationScoped: true,
      bothConfirmedShown: true, ownerSourceAndWorkRoutes: true, foreignNoteMatchesUnknown: true,
      zeroGoogleOrModelCallsAndProductChanges: true, continuedToLinkedWork: Boolean(noteWork) } } : {}),
    ...(bundle ? { bundle: { releaseId: bundle.releaseId, platform: bundle.platform, imageId: bundle.imageId,
      sourceFingerprint: bundle.sourceFingerprint, importedRoles: appRoles } } : {}),
  };
  await writeFile(folder + '/result.json', JSON.stringify(result, null, 2) + '\n', { mode: 0o600 });
  console.log(JSON.stringify({ ...result, evidence: relative(root, folder + '/result.json') }));
  verified = true;
} finally {
  if (!verified) {
    try { await writeFile(folder + '/services.log', compose('logs', '--no-color'), { mode: 0o600 }); }
    catch { /* Keep the original failure. */ }
    console.error(`Fixture logs: ${relative(root, folder)}`);
  }
  if (launchAttempted) {
    try { compose('down', '--volumes', '--remove-orphans'); }
    catch (error) {
      if (verified) throw error;
      console.error(`Check cleanup of disposable Compose project ${project}.`);
    }
  }
  // Preserve the shared Docker image cache while dropping the throwaway tag.
  if (!bundle) {
    try { docker(['image', 'rm', image]); }
    catch { /* Build may have failed before it created the tag. */ }
  }
}
