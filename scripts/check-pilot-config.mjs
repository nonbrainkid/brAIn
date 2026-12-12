import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { isIP } from 'node:net';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const appRoles = ['migrate', 'http', 'poller', 'worker', 'reminders'];
const launchKeys = [
  'DATABASE_URL', 'INBOX_ENCRYPTION_KEY', 'TELEGRAM_ACCOUNT_ID', 'TELEGRAM_BOT_TOKEN',
  'TELEGRAM_BOT_USERNAME', 'TELEGRAM_ACTIVE_USER_IDS', 'GOOGLE_OAUTH_CLIENT_ID',
  'GOOGLE_OAUTH_CLIENT_SECRET', 'GOOGLE_OAUTH_REDIRECT_URI', 'NOTION_OAUTH_CLIENT_ID',
  'NOTION_OAUTH_CLIENT_SECRET', 'NOTION_OAUTH_REDIRECT_URI',
];

class LaunchCheckError extends Error {}

function requireCheck(passed, message) {
  if (!passed) throw new LaunchCheckError(message);
}

async function docker(args, cwd, env = process.env) {
  try {
    return (await run('docker', args, { cwd, env, timeout: 30_000, maxBuffer: 4 * 1024 * 1024 })).stdout.trim();
  } catch {
    throw new LaunchCheckError('Docker validation failed. Check the active context and the release and settings files.');
  }
}

function validateRelease(release) {
  const { releaseId, platform, imageId, image } = release;
  requireCheck(/^[a-z0-9](?:[a-z0-9-]{0,47}[a-z0-9])?$/u.test(releaseId) &&
    ['linux/amd64', 'linux/arm64'].includes(platform) && /^sha256:[0-9a-f]{64}$/u.test(imageId) &&
    image === `brain-pilot-release:${releaseId}-${platform.split('/')[1]}`, 'The release receipt is invalid.');
}

function validateIngress(services) {
  const { db, edge, http } = services;
  const httpPort = http.ports?.[0];
  requireCheck(!db.ports?.length && http.ports?.length === 1 && httpPort.host_ip === '127.0.0.1' &&
    httpPort.target === 3000 && httpPort.protocol === 'tcp', 'PostgreSQL must stay private and HTTP must use the loopback binding.');
  requireCheck(edge.ports?.length === 2 && [80, 443].every(port =>
    edge.ports.some(binding => binding.target === port && Number(binding.published) === port &&
      binding.host_ip === '0.0.0.0' && binding.protocol === 'tcp')), 'Caddy must publish TCP ports 80 and 443.');
  const host = edge.environment?.PILOT_HTTPS_HOST;
  requireCheck(typeof host === 'string' && host.length <= 253 && !isIP(host) &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(host) &&
    !/(?:^|\.)(?:example\.(?:com|org|net)|test|local|localhost|invalid|example)$/u.test(host),
  'Set PILOT_HTTPS_HOST to the public DNS hostname, using lowercase ASCII without a scheme or port.');
  return host;
}

function validateSettings(env, dbEnv, host) {
  const password = dbEnv?.POSTGRES_PASSWORD;
  requireCheck(/^[a-f0-9]{48,}$/iu.test(password) &&
    env.DATABASE_URL === `postgresql://brain:${password}@db:5432/brain`,
  'Use the same generated hex password in PostgreSQL and the application database URL.');
  const key = env.INBOX_ENCRYPTION_KEY;
  requireCheck(typeof key === 'string' && /^[A-Za-z0-9+/]{43}=$/u.test(key) &&
    Buffer.from(key, 'base64').toString('base64') === key, 'Set a valid 32-byte inbox encryption key.');
  requireCheck(/^[1-9]\d+:[A-Za-z0-9_-]{30,}$/u.test(env.TELEGRAM_BOT_TOKEN ?? '') &&
    /^[a-z][a-z0-9_]{1,28}bot$/iu.test(env.TELEGRAM_BOT_USERNAME ?? '') &&
    Boolean(env.TELEGRAM_ACCOUNT_ID?.trim()) && /^\s*[1-9]\d*(?:\s*,\s*[1-9]\d*)*\s*$/u.test(env.TELEGRAM_ACTIVE_USER_IDS ?? ''),
  'Set the dedicated Telegram bot, logical account ID and staging user IDs.');
  requireCheck(Boolean(env.GOOGLE_OAUTH_CLIENT_ID?.trim() && env.GOOGLE_OAUTH_CLIENT_SECRET?.trim()) &&
    env.GOOGLE_OAUTH_REDIRECT_URI === `https://${host}/oauth/google/callback`,
  'Google OAuth needs credentials and the exact HTTPS callback on the configured Caddy hostname.');
  const notion = Boolean(env.NOTION_OAUTH_CLIENT_ID || env.NOTION_OAUTH_CLIENT_SECRET || env.NOTION_OAUTH_REDIRECT_URI);
  if (notion) {
    requireCheck(Boolean(env.NOTION_OAUTH_CLIENT_ID?.trim() && env.NOTION_OAUTH_CLIENT_SECRET?.trim()) &&
      env.NOTION_OAUTH_REDIRECT_URI === `https://${host}/oauth/notion/callback`,
    'Configure all three Notion OAuth settings with the exact HTTPS callback on the configured Caddy hostname.');
  }
  return notion;
}

export async function checkPilotConfig(bundle, settings, project) {
  const release = JSON.parse(await readFile(resolve(bundle, 'release.json'), 'utf8'));
  validateRelease(release);
  const file = await stat(settings);
  requireCheck(file.isFile() && (process.platform === 'win32' || (file.mode & 0o077) === 0),
    'Keep the pilot settings in a regular file with owner-only access.');
  const resolved = await docker(['compose', '--env-file', 'release.env', '--env-file', settings,
    '-f', 'compose.pilot.yaml', '-f', 'compose.pilot.https.yaml', '-f', 'compose.pilot.release.yaml',
    '-p', project, '--profile', 'telegram', 'config', '--format', 'json'], bundle,
  { ...process.env, STAGING_ENV_FILE: settings });
  const { services } = JSON.parse(resolved);
  requireCheck(services && Object.keys(services).sort().join(',') === [...appRoles, 'db', 'edge'].sort().join(',') &&
    Object.values(services).every(service => !service.network_mode && !service.privileged),
  'The effective Compose services do not match the pilot topology.');
  const env = services.http.environment;
  requireCheck(env && appRoles.every(role => {
    const service = services[role];
    return service.image === release.image && service.platform === release.platform && service.pull_policy === 'never' &&
      !service.build && (role === 'http' || !service.ports?.length) &&
      launchKeys.every(key => service.environment?.[key] === env[key]);
  }), 'The application roles must share the pinned release image, platform and pilot settings.');
  const host = validateIngress(services);
  const notion = validateSettings(env, services.db.environment, host);
  const [installed, engine] = await Promise.all([
    docker(['image', 'inspect', '--format', '{{.Id}} {{.Os}}/{{.Architecture}}', release.image], bundle),
    docker(['info', '--format', '{{.OSType}}/{{.Architecture}}'], bundle),
  ]);
  requireCheck(installed === `${release.imageId} ${release.platform}`, 'The installed image differs from the release receipt.');
  const nativePlatform = engine.replace(/\/x86_64$/u, '/amd64').replace(/\/aarch64$/u, '/arm64');
  requireCheck(nativePlatform === release.platform, 'The bundle must match the target Docker engine architecture.');
  return { release: release.releaseId, platform: release.platform, imageId: release.imageId, project, host, google: true, notion };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [bundle, settings, project = 'brain-staging', ...extra] = process.argv.slice(2);
  try {
    requireCheck(bundle && settings && /^[a-z0-9][a-z0-9_-]*$/u.test(project) && !extra.length,
      'Usage: node scripts/check-pilot-config.mjs <release-directory> <settings-file> [compose-project]');
    const { imageId, ...receipt } = await checkPilotConfig(resolve(bundle), resolve(settings), project);
    console.log(JSON.stringify(receipt));
  } catch (error) {
    console.error(error instanceof LaunchCheckError ? error.message : 'Unable to read or validate the pilot configuration.');
    process.exitCode = 1;
  }
}
