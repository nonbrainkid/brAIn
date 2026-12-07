import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { test } from 'node:test';
import { checkPilotPublic, checkPilotQuickTunnel, readPilotEdge } from './check-pilot-public.mjs';

const hostname = 'pilot.example.test';
const google = '/oauth/google/callback';
const notion = '/oauth/notion/callback';
const privacy = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };
const openssl = ['openssl', ...(process.platform === 'win32' ? ['C:/Program Files/Git/usr/bin/openssl.exe'] : [])]
  .find((candidate) => spawnSync(candidate, ['version'], { windowsHide: true }).status === 0);

function normalResponse(url, { method }) {
  if (url.protocol === 'http:') {
    return { status: 308, headers: { location: `https://${hostname}${google}` } };
  }
  if (method === 'GET' && [google, notion].includes(url.pathname)) return { status: 400, headers: privacy };
  return { status: 404, headers: {} };
}

test('rejects schemes, ports, paths, credentials, controls, IPs and local names before dialing', async () => {
  for (const invalid of [undefined, 'localhost', 'pilot.localhost', 'pilot.local', 'https://pilot.test',
    '127.0.0.1', '[::1]', '127.1', 'pilot.test:443', 'pilot.test/', 'user@pilot.test', 'pilot.test?k=q',
    'pilot.test\n', ' /pilot.test', 'pilot%2etest', 'pilot.test.']) {
    await assert.rejects(checkPilotPublic(invalid, { request: () => assert.fail('Unexpected network request') }), /bare DNS hostname/);
  }
});

test('retries transient certificate startup and upstream startup errors with no OAuth data', async () => {
  const pauses = [];
  let callbackChecks = 0;
  const visited = [];
  const receipt = await checkPilotPublic(hostname.toUpperCase(), { notion: true, pause: async (delay) => pauses.push(delay),
    request: async (url, options) => {
      visited.push(`${options.method} ${url.protocol} ${url.pathname}`);
      assert.equal(url.hostname, hostname);
      assert.equal(url.search, '');
      assert.equal(url.hash, '');
      assert.ok(options.signal instanceof AbortSignal);
      if (url.protocol === 'https:' && options.method === 'GET' && url.pathname === google) {
        callbackChecks += 1;
        if (callbackChecks === 1) throw Object.assign(new Error('TLS setup in progress'), { code: 'ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR' });
        if (callbackChecks === 2) return { status: 502, headers: {} };
      }
      return normalResponse(url, options);
    },
  });
  assert.deepEqual(pauses, [1_000, 2_000]);
  assert.deepEqual(receipt, { verified: true, hostname, httpRedirect: 308, googleCallback: 400,
    notionCallback: 400, protectedCallbacks: true, closedRoutes: 7 });
  assert.ok(visited.includes(`GET https: ${notion}`));
  assert.ok(visited.includes(`POST https: ${notion}`));
  assert.ok(visited.includes('POST https: /webhooks/telegram'));
});

test('fails for wrong redirects, privacy headers, exposed routes, and a disabled expected Notion callback', async () => {
  const cases = [
    [(url) => url.protocol === 'http:', { status: 308, headers: { location: 'https://other.example.test/' } }, /exact HTTPS callback/],
    [(url, { method }) => url.protocol === 'https:' && method === 'GET' && url.pathname === google,
      { status: 400, headers: { 'cache-control': 'no-store' } }, /no-store and no-referrer/],
    [(url) => url.pathname === '/healthz', { status: 200, headers: {} }, /GET \/healthz returned HTTP 200/],
    [(url, { method }) => method === 'POST' && url.pathname === google, { status: 200, headers: {} }, /POST .* HTTP 200/],
    [(url, { method }) => method === 'GET' && url.pathname === notion, { status: 404, headers: {} }, /Notion callback returned HTTP 404/],
  ];
  for (const [matches, response, error] of cases) {
    await assert.rejects(checkPilotPublic(hostname, { notion: true, pause: () => assert.fail('Unexpected retry'),
      request: async (url, options) => matches(url, options) ? response : normalResponse(url, options),
    }), error);
  }
});

test('stops after five transient failures and keeps transport details out of receipt output', async () => {
  let requests = 0;
  const pauses = [];
  await assert.rejects(checkPilotPublic(hostname, {
    pause: async (delay) => pauses.push(delay),
    request: async () => {
      requests += 1;
      throw Object.assign(new Error('secret transport detail'), { code: 'ECONNREFUSED' });
    },
  }), { message: 'HTTP redirect failed (ECONNREFUSED).' });
  assert.equal(requests, 5);
  assert.deepEqual(pauses, [1_000, 2_000, 4_000, 8_000]);
});

test('the Quick Tunnel probe checks only HTTPS and rejects queries on both callbacks', async () => {
  const tunnel = 'disposable.trycloudflare.com';
  const requests = [];
  const receipt = await checkPilotQuickTunnel(tunnel, { request: async (url, options) => {
    assert.equal(url.protocol, 'https:');
    assert.equal(url.hostname, tunnel);
    assert.ok(options.signal instanceof AbortSignal);
    requests.push(`${options.method} ${url.pathname}${url.search}`);
    return url.search ? { status: 404, headers: {} } : normalResponse(url, options);
  } });
  assert.deepEqual(receipt, { verified: true, hostname: tunnel, googleCallback: 400, notionCallback: 400,
    protectedCallbacks: true, closedRoutes: 9 });
  for (const path of [google, notion]) {
    assert.ok(requests.includes(`GET ${path}`));
    assert.ok(requests.includes(`GET ${path}?fixture=blocked`));
  }

  await assert.rejects(checkPilotQuickTunnel(tunnel, { request: async (url, options) => normalResponse(url, options) }),
    /fixture=blocked returned HTTP 400/);
});

test('the Quick Tunnel probe rejects other hosts before dialing', async () => {
  for (const hostname of ['pilot.example.test', 'trycloudflare.com', 'nested.disposable.trycloudflare.com',
    'disposable.trycloudflare.com.example.test']) {
    await assert.rejects(checkPilotQuickTunnel(hostname, { request: () => assert.fail('Unexpected network request') }),
      /disposable Cloudflare Quick Tunnel/);
  }
});

test('uses verified TLS and rejects an untrusted local certificate', { skip: !openssl }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'brain-public-tls-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const keyPath = join(directory, 'fixture.key');
  const certPath = join(directory, 'fixture.pem');
  const generation = spawnSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-days', '1', '-keyout', keyPath, '-out', certPath], { windowsHide: true });
  assert.equal(generation.status, 0, generation.stderr?.toString());
  const [key, cert] = await Promise.all([readFile(keyPath), readFile(certPath, 'utf8')]);

  const http = createHttpServer((request, response) => {
    const result = normalResponse(new URL(request.url, `http://${hostname}`), request);
    response.writeHead(result.status, result.headers).end();
  });
  const https = createHttpsServer({ key, cert }, (request, response) => {
    const result = normalResponse(new URL(request.url, `https://${hostname}`), request);
    response.writeHead(result.status, result.headers).end();
  });
  t.after(() => Promise.all([http, https].map((server) => new Promise((resolve) => server.close(resolve)))));
  await Promise.all([http, https].map((server) => once(server.listen(0, '127.0.0.1'), 'listening')));
  const request = (url, options) => {
    const server = url.protocol === 'https:' ? https : http;
    return readPilotEdge(new URL(`${url.protocol}//127.0.0.1:${server.address().port}${url.pathname}`), options);
  };

  await assert.rejects(checkPilotPublic(hostname, { request, pause: () => assert.fail('Untrusted certificates are final') }),
    /Google callback failed \(DEPTH_ZERO_SELF_SIGNED_CERT\)/);
  const defaults = getCACertificates('default');
  setDefaultCACertificates([...defaults, cert]);
  try {
    assert.equal((await checkPilotPublic(hostname, { notion: true, request })).verified, true);
  } finally {
    setDefaultCACertificates(defaults);
  }
});
