import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { checkPilotConfig } from './check-pilot-config.mjs';
import { checkPilotPublic } from './check-pilot-public.mjs';

const run = promisify(execFile);
const appRoles = ['http', 'poller', 'worker', 'reminders'];
const roles = [...appRoles, 'db', 'edge'];
const heartbeatRoles = ['poller', 'worker', 'reminders'];
const identifier = /^[a-f0-9]{64}$/u;
const imageId = /^sha256:[a-f0-9]{64}$/u;
const senderId = /^[1-9]\d{0,19}$/u;
const inspectFormat = [
  '{{.Id}}', '{{.Image}}', '{{index .Config.Labels "com.docker.compose.project"}}',
  '{{index .Config.Labels "com.docker.compose.service"}}', '{{.State.Running}}', '{{.State.StartedAt}}',
  '{{.RestartCount}}', '{{index .Config.Labels "com.docker.compose.config-hash"}}',
  '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}',
].join(' ');

const failure = {
  arguments: 'Supply a release directory, settings file, project and two different Telegram sender IDs.',
  configuration: 'The effective Compose configuration failed verification.',
  containers: 'The running containers do not match the configured pilot.',
  telegram: 'The private Telegram components are not ready.',
  public: 'The public HTTPS routes failed verification from this network.',
  google: 'One or both Telegram bindings failed the Google Calendar check.',
  stability: 'The running pilot or its effective configuration changed during verification.',
};

async function executeDocker(args, { cwd, env, timeout = 30_000 }) {
  try {
    const { stdout } = await run('docker', args, { cwd, env, timeout, maxBuffer: 128 * 1024, windowsHide: true });
    return { code: 0, stdout };
  } catch (error) {
    return { code: Number.isInteger(error.code) ? error.code : null, stdout: error.stdout ?? '' };
  }
}

function readArguments(args) {
  const [bundle, settings, project, firstFlag, first, secondFlag, second] = args;
  if (args.length !== 7 || !bundle || !settings || !/^[a-z0-9][a-z0-9_-]*$/u.test(project)
    || firstFlag !== '--sender' || secondFlag !== '--sender' || !senderId.test(first) || !senderId.test(second)
    || first === second) throw new Error();
  return { cwd: resolve(bundle), settingsFile: resolve(settings), project, senders: [first, second] };
}

function checkedOutput(result) {
  if (result.code !== 0) throw new Error();
  return result.stdout.trim();
}

async function snapshot(docker, compose, config) {
  const hashLines = checkedOutput(await compose('config', '--hash', '*')).split(/\r?\n/u);
  const hashes = new Map();
  for (const line of hashLines) {
    const [role, hash, ...extra] = line.trim().split(/\s+/u);
    if (!identifier.test(hash) || extra.length || hashes.has(role)) throw new Error();
    hashes.set(role, hash);
  }
  const ids = checkedOutput(await compose('ps', '-q', ...roles)).split(/\s+/u);
  if (ids.length !== roles.length || new Set(ids).size !== roles.length || ids.some((id) => !identifier.test(id))) throw new Error();
  const rows = checkedOutput(await docker(['container', 'inspect', '--format', inspectFormat, ...ids])).split(/\r?\n/u);
  if (rows.length !== roles.length) throw new Error();
  const containers = new Map();
  for (const row of rows) {
    const [id, image, project, role, running, startedAt, restarts, hash, health, ...extra] = row.trim().split(/\s+/u);
    if (extra.length || !ids.includes(id) || !imageId.test(image) || project !== config.project
      || !roles.includes(role) || containers.has(role) || running !== 'true' || !startedAt
      || !Number.isFinite(Date.parse(startedAt)) || !/^\d+$/u.test(restarts)
      || !hashes.has(role) || hashes.get(role) !== hash
      || (appRoles.includes(role) && image !== config.imageId)
      || (['http', 'db'].includes(role) && health !== 'healthy')) throw new Error();
    containers.set(role, { id, image, startedAt, restarts, hash });
  }
  if (new Set([...containers.values()].map(({ id }) => id)).size !== roles.length) throw new Error();
  return roles.map((role) => containers.get(role));
}

function privateHeartbeatEvidence(report) {
  if (report?.ready !== true || !Array.isArray(report.components) || report.components.length !== heartbeatRoles.length
    || !heartbeatRoles.every((role) => report.components.some((entry) => entry?.component === role
      && entry.status === 'ok' && entry.loopErrors === 0 && Number.isInteger(entry.ageSeconds)
      && entry.ageSeconds >= 0))) throw new Error();
  return heartbeatRoles;
}

function googleEvidence(result) {
  try {
    const report = JSON.parse(result.stdout);
    if (report?.callback !== 'https' || report.callbackMatchesHost !== true) return 'unverified';
    const { availability, refreshRequests, availabilityRequests } = report;
    if (!Number.isInteger(refreshRequests) || refreshRequests < 0 || refreshRequests > 3
      || !Number.isInteger(availabilityRequests) || availabilityRequests < 0 || availabilityRequests > 6) return 'unverified';
    if (result.code === 0 && availability === 'verified' && availabilityRequests > 0) return 'verified';
    if (result.code === 1 && ['not-connected', 'reconnect-required', 'provider-unavailable'].includes(availability)) return availability;
  } catch {}
  return 'unverified';
}

export async function checkPilotAdmission(args, {
  configCheck = checkPilotConfig, publicCheck = checkPilotPublic, docker = executeDocker, now = () => new Date(),
} = {}) {
  let stage = 'arguments';
  const evidence = {};
  try {
    const { cwd, settingsFile, project, senders } = readArguments(args);
    const env = { ...process.env, STAGING_ENV_FILE: settingsFile };
    const call = (parameters, timeout) => docker(parameters, { cwd, env, timeout });
    const composeArgs = ['compose', '--env-file', 'release.env', '--env-file', settingsFile,
      '-f', 'compose.pilot.yaml', '-f', 'compose.pilot.https.yaml', '-f', 'compose.pilot.release.yaml',
      '-p', project, '--profile', 'telegram'];
    const compose = (...parameters) => call([...composeArgs, ...parameters]);

    stage = 'configuration';
    const config = await configCheck(cwd, settingsFile, project);
    if (config.project !== project || !imageId.test(config.imageId) || config.google !== true) throw new Error();
    evidence.release = config.release;
    evidence.platform = config.platform;

    stage = 'containers';
    const before = await snapshot(call, compose, config);
    const worker = before[roles.indexOf('worker')];
    const cutoff = new Date(Math.max(...heartbeatRoles.map((role) => Date.parse(before[roles.indexOf(role)].startedAt))));
    evidence.runningConfigMatches = true;

    stage = 'telegram';
    const privateStatus = await call(['exec', worker.id, 'node', 'dist/src/check-pilot.js', '--since', cutoff.toISOString()]);
    evidence.healthyTelegramComponents = privateHeartbeatEvidence(JSON.parse(checkedOutput(privateStatus)));

    stage = 'public';
    const edge = await publicCheck(config.host, { notion: config.notion });
    if (edge?.verified !== true || edge.hostname !== config.host || edge.protectedCallbacks !== true
      || edge.httpRedirect !== 308 || edge.googleCallback !== 400 || (config.notion && edge.notionCallback !== 400)
      || edge.closedRoutes !== 7) throw new Error();
    evidence.publicHttps = { verifiedFrom: 'this-network', closedRoutes: edge.closedRoutes };

    stage = 'google';
    evidence.telegramBindings = [];
    for (const [index, id] of senders.entries()) {
      const result = await call(['exec', worker.id, 'node', 'dist/src/check-pilot-google.js',
        '--sender', id, '--public-hostname', config.host], 100_000).catch(() => ({ code: null, stdout: '' }));
      evidence.telegramBindings.push({ participant: index + 1, calendarAvailability: googleEvidence(result) });
    }
    if (evidence.telegramBindings.some((entry) => entry.calendarAvailability !== 'verified')) throw new Error();

    stage = 'stability';
    const after = await snapshot(call, compose, config);
    if (JSON.stringify(after) !== JSON.stringify(before)) throw new Error();
    evidence.containersStable = true;

    return { ready: true, stage: 'checks-passed', checkedAt: now().toISOString(), evidence };
  } catch {
    return { ready: false, stage, reason: failure[stage], checkedAt: now().toISOString(), evidence };
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const result = await checkPilotAdmission(process.argv.slice(2));
  console.log(JSON.stringify(result));
  if (!result.ready) process.exitCode = result.stage === 'arguments' ? 2 : 1;
}
