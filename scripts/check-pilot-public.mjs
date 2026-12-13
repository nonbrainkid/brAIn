import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';

const googleCallback = '/oauth/google/callback';
const notionCallback = '/oauth/notion/callback';
const requestTimeoutMs = 5_000;
const retryDelaysMs = [1_000, 2_000, 4_000, 8_000];
const transientStatus = new Set([502, 503, 504]);
const transientError = new Set([
  'ABORT_ERR', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT',
  'ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE', 'ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR',
]);

function pilotHostname(hostname) {
  const labels = typeof hostname === 'string' ? hostname.split('.') : [];
  if (labels.length < 2 || hostname.length > 253
    || labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
    || !/^[a-z]/i.test(labels.at(-1)) || /\.(?:localhost|local)$/i.test(hostname)) {
    throw new Error('Provide a bare DNS hostname without a scheme, port, or path.');
  }
  return hostname.toLowerCase();
}

export function readPilotEdge(url, { method, signal }) {
  const secure = url.protocol === 'https:';
  const request = secure ? httpsRequest : httpRequest;
  const options = { method, signal, agent: false, ...(secure ? { rejectUnauthorized: true } : {}) };
  return new Promise((resolve, reject) => {
    const outgoing = request(url, options, (response) => {
      resolve({ status: response.statusCode, headers: response.headers });
      response.destroy();
    });
    outgoing.once('error', reject);
    outgoing.end();
  });
}

async function inspectRoute(url, method, label, request, retry, pause) {
  for (let attempt = 0; ; attempt += 1) {
    const delay = retry ? retryDelaysMs[attempt] : undefined;
    let response;
    try {
      response = await request(url, { method, signal: AbortSignal.timeout(requestTimeoutMs) });
    } catch (error) {
      const candidate = error?.code;
      const code = typeof candidate === 'string' && /^[A-Z0-9_]{1,80}$/.test(candidate) ? candidate : 'NETWORK_ERROR';
      if (delay === undefined || !transientError.has(code)) throw new Error(`${label} failed (${code}).`);
    }
    if (response && (delay === undefined || !transientStatus.has(response.status))) return response;
    await pause(delay);
  }
}

function expectStatus(response, expected, label) {
  if (response.status !== expected) throw new Error(`${label} returned HTTP ${response.status}. Expected ${expected}.`);
}

async function checkHttpsRoutes(host, { notion, request, pause, extraClosedRoutes = [] }) {
  const origin = `https://${host}`;
  async function checkCallback(path, label, retry = false) {
    const response = await inspectRoute(new URL(path, origin), 'GET', label, request, retry, pause);
    expectStatus(response, 400, label);
    if (response.headers['cache-control'] !== 'no-store' || response.headers['referrer-policy'] !== 'no-referrer') {
      throw new Error(`${label} did not set no-store and no-referrer.`);
    }
  }

  await checkCallback(googleCallback, 'Google callback', true);
  const closedRoutes = [
    ['/healthz', 'GET'], ['/', 'GET'], ['/webhooks/telegram', 'GET'],
    [`${googleCallback}/extra`, 'GET'], ['/webhooks/telegram', 'POST'], [googleCallback, 'POST'], [notionCallback, 'POST'],
    ...extraClosedRoutes,
  ];
  await Promise.all([
    ...(notion ? [checkCallback(notionCallback, 'Notion callback')] : []),
    ...closedRoutes.map(async ([path, method]) => {
      const label = `${method} ${path}`;
      const response = await inspectRoute(new URL(path, origin), method, label, request, false, pause);
      expectStatus(response, 404, label);
    }),
  ]);
  return { verified: true, hostname: host, googleCallback: 400,
    ...(notion ? { notionCallback: 400 } : {}), protectedCallbacks: true, closedRoutes: closedRoutes.length };
}

export async function checkPilotPublic(hostname, { notion = false, request = readPilotEdge, pause = wait } = {}) {
  const host = pilotHostname(hostname);
  const redirect = await inspectRoute(new URL(`http://${host}${googleCallback}`), 'GET', 'HTTP redirect', request, true, pause);
  expectStatus(redirect, 308, 'HTTP redirect');
  if (redirect.headers.location !== `https://${host}${googleCallback}`) {
    throw new Error('HTTP redirect did not give the exact HTTPS callback URL.');
  }

  const { verified, hostname: checkedHost, ...routes } = await checkHttpsRoutes(host, { notion, request, pause });
  return { verified, hostname: checkedHost, httpRedirect: 308, ...routes };
}

export async function checkPilotQuickTunnel(hostname, { request = readPilotEdge, pause = wait } = {}) {
  const host = pilotHostname(hostname);
  if (!/^[^.]+\.trycloudflare\.com$/u.test(host)) {
    throw new Error('Provide the hostname of a disposable Cloudflare Quick Tunnel.');
  }
  return checkHttpsRoutes(host, { notion: true, request, pause, extraClosedRoutes: [
    [`${googleCallback}?fixture=blocked`, 'GET'], [`${notionCallback}?fixture=blocked`, 'GET'],
  ] });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [hostname, flag, ...extra] = process.argv.slice(2);
  try {
    if (!hostname || (flag !== undefined && flag !== '--notion') || extra.length) {
      throw new Error('Usage: node scripts/check-pilot-public.mjs HOSTNAME [--notion]');
    }
    console.log(JSON.stringify(await checkPilotPublic(hostname, { notion: flag === '--notion' })));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
