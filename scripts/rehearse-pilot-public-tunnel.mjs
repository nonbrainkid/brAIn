import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import { checkPilotQuickTunnel } from './check-pilot-public.mjs';

const execute = promisify(execFile);
const imageIdPattern = /^sha256:[a-f0-9]{64}$/u;
const cloudflaredImage = /^cloudflare\/cloudflared@sha256:[a-f0-9]{64}$/u;
const resourceIdPattern = /^[a-f0-9]{64}$/u;
const tunnelLabel = 'org.brain.public-tunnel-rehearsal';

// Run the released callback handlers without any DB connection or usable OAuth provider.
const originCode = `
import { makeHttp } from './dist/src/webhook.js';
const disabled = async () => { throw new Error('Provider operations are disabled in this fixture'); };
const oauth = { complete: disabled, cancel: disabled, notify: disabled };
const app = makeHttp({ accountId: 'disposable-public-https-fixture', enqueue: disabled, google: oauth, notion: oauth });
const allowed = new Set(['/oauth/google/callback', '/oauth/notion/callback']);
app.addHook('onRequest', async (request, reply) => {
  if (request.method !== 'GET' || !allowed.has(request.raw.url)) return reply.code(404).send();
});
await app.listen({ host: '0.0.0.0', port: 8080 });
`;

async function docker(args) {
  return (await execute('docker', args, { timeout: 25_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true })).stdout.trim();
}

async function resolvesPublicly(hostname) {
  const url = new URL('https://cloudflare-dns.com/dns-query');
  url.search = new URLSearchParams({ name: hostname, type: 'A' });
  try {
    const response = await fetch(url, { headers: { accept: 'application/dns-json' }, redirect: 'error', signal: AbortSignal.timeout(4500) });
    if (!response.ok) return false;
    const publicAnswer = await response.json();
    if (publicAnswer.Status !== 0 || !publicAnswer.Answer?.some(({ type }) => type === 1)) return false;
    await lookup(hostname);
    return true;
  } catch {
    return false;
  }
}

async function rehearse(bundle, tunnelImage) {
  assert.match(tunnelImage, cloudflaredImage, 'Provide the installed official Cloudflare image by repository digest.');
  const release = JSON.parse(await readFile(resolve(bundle, 'release.json'), 'utf8'));
  assert.match(release.releaseId, /^[a-z0-9](?:[a-z0-9-]{0,47}[a-z0-9])?$/u);
  assert.equal(release.platform, 'linux/amd64');
  assert.equal(release.image, `brain-pilot-release:${release.releaseId}-amd64`);
  assert.match(release.imageId, imageIdPattern);
  assert.equal(await docker(['image', 'inspect', '--format', '{{.Id}}|{{.Os}}/{{.Architecture}}', release.image]),
    `${release.imageId}|${release.platform}`);
  const tunnelImageId = await docker(['image', 'inspect', '--format', '{{.Id}}', tunnelImage]);
  assert.match(tunnelImageId, imageIdPattern);

  const id = randomBytes(8).toString('hex');
  const name = `brain-public-tunnel-${id}`;
  const label = `${tunnelLabel}=${id}`;
  const containers = [];
  const networks = [];
  const abort = new AbortController();
  const cancel = () => abort.abort();
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);

  async function createNetwork(suffix, internal) {
    const network = await docker(['network', 'create', '--label', label, ...(internal ? ['--internal'] : []), `${name}-${suffix}`]);
    assert.match(network, resourceIdPattern);
    networks.push(network);
    return network;
  }

  async function create(role, args) {
    const container = await docker(['create', '--name', `${name}-${role}`, '--label', label, '--pull', 'never',
      '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', ...args]);
    assert.match(container, resourceIdPattern);
    containers.push(container);
    return container;
  }

  try {
    const privateNet = await createNetwork('origin', true);
    const egress = await createNetwork('cloudflare', false);
    const origin = await create('origin', ['--network', privateNet, '--network-alias', 'callback-fixture',
      '--entrypoint', 'node', release.imageId, '--input-type=module', '-e', originCode]);
    const tunnel = await create('edge', ['--network', egress, tunnelImageId, 'tunnel', '--no-autoupdate', '--protocol', 'http2',
      '--url', 'http://callback-fixture:8080']);
    await docker(['network', 'connect', privateNet, tunnel]);
    const [originInfo, tunnelInfo] = JSON.parse(await docker(['inspect', origin, tunnel]));
    assert.equal(originInfo.Image, release.imageId);
    assert.equal(tunnelInfo.Image, tunnelImageId);
    assert.deepEqual(Object.keys(originInfo.NetworkSettings.Networks), [`${name}-origin`]);
    assert.equal(await docker(['network', 'inspect', '--format', '{{.Internal}}', privateNet]), 'true');
    for (const service of [originInfo, tunnelInfo]) {
      assert.ok(!Object.keys(service.HostConfig.PortBindings ?? {}).length && !service.Mounts.length);
      assert.ok(service.Config.Env.every((entry) => !/^(?:DATABASE_URL|.*TOKEN|.*PASSWORD|.*SECRET|.*API_KEY)=/u.test(entry)));
    }
    await docker(['start', origin]);
    await docker(['start', tunnel]);

    const deadline = Date.now() + 65_000;
    let hostname;
    while (Date.now() < deadline) {
      abort.signal.throwIfAborted();
      const logs = await execute('docker', ['logs', tunnel], { timeout: 8_000, windowsHide: true });
      const combined = logs.stdout + logs.stderr;
      const offer = /https:\/\/([a-z0-9-]+\.trycloudflare\.com)\b/u.exec(combined)?.[1];
      if (offer && /Registered tunnel connection/iu.test(combined) && await resolvesPublicly(offer)) {
        hostname = offer;
        break;
      }
      const status = await docker(['inspect', '--format', '{{.State.Running}}', tunnel]);
      if (status !== 'true') throw new Error('The official tunnel connector did not stay running.');
      await wait(1000, undefined, { signal: abort.signal });
    }
    if (!hostname) throw new Error('Cloudflare did not register a DNS-resolvable Quick Tunnel before the timeout.');
    const edge = await checkPilotQuickTunnel(hostname);
    return { ...edge, release: release.releaseId, imageId: release.imageId, tunnelImageId,
      internalOrigin: true, publishedPorts: 0, providerCredentials: 0, databases: 0 };
  } finally {
    process.removeListener('SIGINT', cancel);
    process.removeListener('SIGTERM', cancel);
    const cleanup = await Promise.allSettled(containers.map((container) => docker(['container', 'rm', '--force', container])));
    const networkCleanup = await Promise.allSettled(networks.map((network) => docker(['network', 'rm', network])));
    if ([...cleanup, ...networkCleanup].some((result) => result.status === 'rejected')) {
      throw new Error(`Check disposal of resources labelled ${label}.`);
    }
  }
}

const [bundle, image, ...extra] = process.argv.slice(2);
try {
  assert.ok(bundle && image && !extra.length, 'Usage: node scripts/rehearse-pilot-public-tunnel.mjs <verified-amd64-release-folder> <cloudflared-repo-digest>');
  console.log(JSON.stringify({ ...await rehearse(bundle, image), fixtureRemoved: true }));
} catch (error) {
  console.error(error instanceof assert.AssertionError ? error.message : error?.code ? 'A Docker or network operation failed.' : error.message);
  process.exitCode = 1;
}
