import assert from 'node:assert/strict';
import { isAbsolute } from 'node:path';
import { test } from 'node:test';
import { checkPilotAdmission } from './check-pilot-admission.mjs';

const roles = ['http', 'poller', 'worker', 'reminders', 'db', 'edge'];
const senders = ['826514207638419', '824705183296502'];
const secret = 'sensitive-fixture-password';
const project = 'brain-staging-fixture';
const hostname = 'pilot.brain-fixture.kz';
const appImage = `sha256:${'a'.repeat(64)}`;
const otherImage = `sha256:${'b'.repeat(64)}`;
const checkedAt = '2026-12-01T04:10:00.000Z';
const args = ['test-release', 'test-settings.env', project, '--sender', senders[0], '--sender', senders[1]];
const workerPath = 'dist/src/check-pilot.js';
const googlePath = 'dist/src/check-pilot-google.js';
const idFor = (index) => String(index + 1).repeat(64);
const hashFor = (index) => ((index + 1).toString(16) + 'c').repeat(32);
const runningContainers = () => roles.map((role, index) => {
  const image = index < 4 ? appImage : otherImage;
  const startedAt = `2026-12-01T04:0${index}:00.234567891Z`;
  return [idFor(index), image, project, role, 'true', startedAt, 0, hashFor(index), ['http', 'db'].includes(role) ? 'healthy' : 'none'];
});
const output = (body, code = 0) => ({ code, stdout: JSON.stringify(body), stderr: secret });
const healthy = {
  ready: true,
  components: ['poller', 'worker', 'reminders'].map((component) => ({ component, status: 'ok', ageSeconds: 15, loopErrors: 0 })),
};
const goodGoogle = { callback: 'https', callbackMatchesHost: true, availability: 'verified', refreshRequests: 1, availabilityRequests: 2 };
const goodEdge = {
  verified: true, hostname, protectedCallbacks: true, httpRedirect: 308, googleCallback: 400, notionCallback: 400, closedRoutes: 7,
};

function fixture({
  initial = runningContainers(), final = initial, hashSnapshots = [initial, initial],
  privateStatus = healthy, edgeStatus = goodEdge, google = [output(goodGoogle), output(goodGoogle)],
} = {}) {
  const calls = [];
  let hashRun = 0;
  let runtimeRun = 0;
  const options = {
    now: () => new Date(checkedAt),
    async configCheck(bundle, settings, effectiveProject) {
      calls.push(['configuration']);
      assert.ok(isAbsolute(bundle) && isAbsolute(settings));
      assert.equal(effectiveProject, project);
      return { release: 'pilot-fixture', platform: 'linux/amd64', project, host: hostname, google: true, notion: true,
        imageId: appImage, ignored: secret };
    },
    async publicCheck(host, options) {
      assert.equal(host, hostname);
      assert.deepEqual(options, { notion: true });
      calls.push(['public']);
      return { ...edgeStatus, ignored: secret };
    },
    async docker(parameters, { cwd, env, timeout }) {
      assert.ok(isAbsolute(cwd));
      assert.ok(isAbsolute(env.STAGING_ENV_FILE));
      if (parameters[0] === 'compose') {
        assert.deepEqual(parameters.slice(1, 15), ['--env-file', 'release.env', '--env-file', env.STAGING_ENV_FILE,
          '-f', 'compose.pilot.yaml', '-f', 'compose.pilot.https.yaml', '-f', 'compose.pilot.release.yaml',
          '-p', project, '--profile', 'telegram']);
        const tail = parameters.slice(15);
        if (tail[0] === 'config') {
          assert.deepEqual(tail, ['config', '--hash', '*']);
          calls.push(['hash']);
          return { code: 0, stdout: [...hashSnapshots[hashRun++].map((row) => `${row[3]} ${row[7]}`),
            `migrate ${'f'.repeat(64)}`].join('\n') };
        }
        assert.deepEqual(tail, ['ps', '-q', ...roles]);
        calls.push(['project-containers']);
        const rows = runtimeRun === 0 ? initial : final;
        return { code: 0, stdout: rows.map(([id]) => id).join('\n') };
      }
      if (parameters[0] === 'container') {
        assert.deepEqual(parameters.slice(1, 3), ['inspect', '--format']);
        assert.match(parameters[3], /com\.docker\.compose\.config-hash/u);
        assert.doesNotMatch(parameters[3], /\.Config\.Env|json \./u);
        calls.push(['inspect']);
        const rows = runtimeRun++ === 0 ? initial : final;
        assert.deepEqual(parameters.slice(4), rows.map(([id]) => id));
        return { code: 0, stdout: rows.map((row) => row.join(' ')).join('\n') };
      }
      assert.deepEqual(parameters.slice(0, 3), ['exec', idFor(2), 'node']);
      if (parameters[3] === workerPath) {
        calls.push(['heartbeat']);
        assert.deepEqual(parameters.slice(4), ['--since', '2026-12-01T04:03:00.234Z']);
        return output({ ...privateStatus, raw: secret }, Number(!privateStatus.ready));
      }
      assert.equal(parameters[3], googlePath);
      assert.equal(timeout, 100_000);
      const [senderFlag, sender, hostFlag, host] = parameters.slice(4);
      assert.deepEqual([senderFlag, hostFlag, host], ['--sender', '--public-hostname', hostname]);
      const index = senders.indexOf(sender);
      assert.ok(index >= 0);
      calls.push(['google', index]);
      return google[index];
    },
  };
  return { calls, options };
}

test('rejects malformed, duplicate and non-explicit sender selection before any checks', async () => {
  const invalid = [[], args.slice(0, 5), [...args.slice(0, -1), senders[0]],
    [...args.slice(0, -1), '0111'], [...args.slice(0, -1), '1'.repeat(21)],
    [...args.slice(0, 5), '--unknown', senders[1]], [...args.slice(0, 2), '../wrong', ...args.slice(3)],
    [...args, '--extra']];
  for (const attempt of invalid) {
    const { calls, options } = fixture();
    const receipt = await checkPilotAdmission(attempt, options);
    assert.equal(receipt.ready, false);
    assert.equal(receipt.stage, 'arguments');
    assert.deepEqual(calls, []);
  }
});

test('checks both bindings in one matching, stable worker and returns a status-only receipt', async () => {
  const { options, calls } = fixture();
  const receipt = await checkPilotAdmission(args, options);
  assert.deepEqual(receipt, {
    ready: true, stage: 'checks-passed', checkedAt,
    evidence: { release: 'pilot-fixture', platform: 'linux/amd64', runningConfigMatches: true,
      healthyTelegramComponents: ['poller', 'worker', 'reminders'], publicHttps: { verifiedFrom: 'this-network', closedRoutes: 7 },
      telegramBindings: [{ participant: 1, calendarAvailability: 'verified' }, { participant: 2, calendarAvailability: 'verified' }],
      containersStable: true },
  });
  assert.deepEqual(calls, [['configuration'], ['hash'], ['project-containers'], ['inspect'], ['heartbeat'],
    ['public'], ['google', 0], ['google', 1], ['hash'], ['project-containers'], ['inspect']]);
  const serialized = JSON.stringify(receipt);
  for (const id of [...senders, secret, idFor(2), appImage, hashFor(2), project, hostname]) assert.ok(!serialized.includes(id));
});

test('rejects the wrong project, stale effective settings, stopped roles and wrong running image', async () => {
  for (const [field, value] of [[1, otherImage], [2, 'different-project'], [4, 'false'], [7, '0'.repeat(64)]]) {
    const initial = runningContainers();
    initial[2][field] = value;
    const expectedHashes = runningContainers();
    const { calls, options } = fixture({ initial, hashSnapshots: [expectedHashes, expectedHashes] });
    const receipt = await checkPilotAdmission(args, options);
    assert.equal(receipt.ready, false);
    assert.equal(receipt.stage, 'containers');
    assert.ok(!calls.some(([stage]) => ['heartbeat', 'google', 'public'].includes(stage)));
  }
});

test('rejects stale Telegram readiness and reports failed HTTPS without running Google checks', async () => {
  for (const [overrides, expectedStage] of [
    [{ privateStatus: { ...healthy, ready: false } }, 'telegram'],
    [{ edgeStatus: { ...goodEdge, hostname: 'different-host.example.org' } }, 'public'],
    [{ edgeStatus: { ...goodEdge, notionCallback: undefined } }, 'public'],
  ]) {
    const { calls, options } = fixture(overrides);
    const receipt = await checkPilotAdmission(args, options);
    assert.equal(receipt.ready, false);
    assert.equal(receipt.stage, expectedStage);
    assert.ok(!calls.some(([stage]) => stage === 'google'));
  }
});

test('checks both senders and distinguishes redacted recovery states from malformed Google results', async () => {
  for (const [result, expected] of [
    [output({ ...goodGoogle, availability: 'not-connected', availabilityRequests: 0 }, 1), 'not-connected'],
    [output({ ...goodGoogle, availability: 'reconnect-required' }, 1), 'reconnect-required'],
    [output({ ...goodGoogle, availability: 'provider-unavailable' }, 1), 'provider-unavailable'],
    [output({ ...goodGoogle, callbackMatchesHost: false }), 'unverified'],
    [output({ ...goodGoogle, availabilityRequests: 0 }), 'unverified'],
    [output(goodGoogle, 1), 'unverified'],
    [{ code: null, stdout: secret }, 'unverified'],
  ]) {
    const { calls, options } = fixture({ google: [result, output(goodGoogle)] });
    const receipt = await checkPilotAdmission(args, options);
    assert.equal(receipt.ready, false);
    assert.equal(receipt.stage, 'google');
    assert.deepEqual(receipt.evidence.telegramBindings, [
      { participant: 1, calendarAvailability: expected }, { participant: 2, calendarAvailability: 'verified' },
    ]);
    assert.deepEqual(calls.filter(([stage]) => stage === 'google'), [['google', 0], ['google', 1]]);
    assert.ok(!JSON.stringify(receipt).includes(secret));
  }
});

test('withholds admission if a Compose role or live configuration changes during the probes', async () => {
  for (const [field, value] of [
    [0, '9'.repeat(64)], [1, otherImage], [5, '2026-12-01T04:05:00.234567891Z'], [6, 1], [7, '0'.repeat(64)],
  ]) {
    const initial = runningContainers();
    const final = runningContainers();
    final[2][field] = value;
    const { options } = fixture({ initial, final, hashSnapshots: [initial, final] });
    const receipt = await checkPilotAdmission(args, options);
    assert.equal(receipt.ready, false);
    assert.equal(receipt.stage, 'stability');
    assert.ok(!Object.hasOwn(receipt.evidence, 'containersStable'));
  }
});

test('discards raw dependency errors that can include command arguments or environment values', async () => {
  const receipt = await checkPilotAdmission(args, { now: () => new Date(checkedAt), configCheck: async () => {
    throw new Error(`Unexpected ${senders[0]} ${secret}`);
  } });
  assert.equal(receipt.ready, false);
  assert.equal(receipt.stage, 'configuration');
  assert.ok(!JSON.stringify(receipt).includes(secret));
  assert.ok(!JSON.stringify(receipt).includes(senders[0]));
});
