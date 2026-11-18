const maxBodyBytes = 8 * 1024;
const maxRetrySeconds = 86_400;
const maxDetails = 32;
const maxViolations = 8;
const retryInfoType = 'type.googleapis.com/google.rpc.RetryInfo';
const quotaFailureType = 'type.googleapis.com/google.rpc.QuotaFailure';
const metricPattern = /^(?:generativelanguage\.googleapis\.com\/)?generate_content_(?:(?:free|paid)_tier_)?(?:requests|(?:input|output|total)_token_count)$/u;
const quotaIdPattern = /^Generate(?:Content)?(?:(?:Free|Paid)Tier)?(?:Requests|(?:Input|Output|Total)?Tokens)(?:Per(?:Day|Minute|Project|Model))+(?:-(?:Free|Paid)Tier)?$/u;

export interface GeminiQuotaViolation {
  window: 'day' | 'minute' | 'unknown';
  unit: 'requests' | 'tokens' | 'unknown';
  quotaMetric?: string;
  quotaId?: string;
  limit?: number;
}

export interface GeminiProviderErrorInfo {
  retryAfterSeconds?: number;
  quota?: { violations: GeminiQuotaViolation[] };
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function boundedDelay(seconds: number): number | undefined {
  return Number.isFinite(seconds) && seconds >= 0 ? Math.min(maxRetrySeconds, Math.ceil(seconds)) : undefined;
}

function retryHeader(value: string | null, now: number): number | undefined {
  if (value === null) return undefined;
  const header = value.trim();
  if (/^\d{1,20}$/u.test(header)) return boundedDelay(Number(header));
  if (!Number.isFinite(now)) return undefined;
  // Accept the standard HTTP date serialization and reject Date.parse's looser inputs.
  if (!/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/u.test(header)) {
    return undefined;
  }
  const instant = Date.parse(header);
  if (!Number.isFinite(instant) || new Date(instant).toUTCString() !== header) return undefined;
  return boundedDelay(Math.max(0, (instant - now) / 1000));
}

function retryDuration(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^\d{1,12}(?:\.\d{1,9})?s$/u.test(value)) return undefined;
  return boundedDelay(Number(value.slice(0, -1)));
}

async function readBody(response: Response): Promise<unknown> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let finished = false;
  try {
    if (!response.body) return undefined;
    reader = response.body.getReader();
    const declared = response.headers.get('content-length');
    if (declared && /^\d+$/u.test(declared) && Number(declared) > maxBodyBytes) return undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Provider error body timed out')), 1_000);
    });
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const next = await Promise.race([reader.read(), deadline]);
      if (next.done) {
        finished = true;
        break;
      }
      size += next.value.byteLength;
      if (size > maxBodyBytes) return undefined;
      chunks.push(next.value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
  } catch {
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
    if (reader) {
      if (!finished) void reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }
}

function numericLimit(value: unknown): number | undefined {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d{1,16}$/u.test(value))) return undefined;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : undefined;
}

function quotaViolation(raw: Record<string, unknown>): GeminiQuotaViolation {
  const metric = typeof raw.quotaMetric === 'string' && raw.quotaMetric.trim() === raw.quotaMetric && metricPattern.test(raw.quotaMetric)
    ? raw.quotaMetric : undefined;
  const id = typeof raw.quotaId === 'string' && raw.quotaId.trim() === raw.quotaId && quotaIdPattern.test(raw.quotaId)
    ? raw.quotaId : undefined;
  const perDay = id?.includes('PerDay') ?? false;
  const perMinute = id?.includes('PerMinute') ?? false;
  const requests = Boolean(metric?.endsWith('_requests') || id?.includes('Requests'));
  const tokens = Boolean(metric?.endsWith('_token_count') || id?.includes('Tokens'));
  const limit = numericLimit(raw.quotaValue);
  return {
    window: perDay === perMinute ? 'unknown' : perDay ? 'day' : 'minute',
    unit: requests === tokens ? 'unknown' : requests ? 'requests' : 'tokens',
    ...(metric ? { quotaMetric: metric } : {}),
    ...(id ? { quotaId: id } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
}

/** Consume one error response, retaining only retry timing and allowlisted quota metadata. */
export async function readGeminiProviderError(response: Response, nowMs = Date.now()): Promise<GeminiProviderErrorInfo> {
  const headerDelay = retryHeader(response.headers.get('retry-after'), nowMs);
  const payload = object(await readBody(response));
  const details = object(payload?.error)?.details;
  let bodyDelay: number | undefined;
  let hasQuota = false;
  const violations: GeminiQuotaViolation[] = [];
  for (const raw of Array.isArray(details) ? details.slice(0, maxDetails) : []) {
    const detail = object(raw);
    if (detail?.['@type'] === retryInfoType) {
      const delay = retryDuration(detail.retryDelay);
      if (delay !== undefined) bodyDelay = Math.max(bodyDelay ?? 0, delay);
    }
    if (detail?.['@type'] === quotaFailureType) {
      hasQuota = true;
      for (const rawViolation of Array.isArray(detail.violations) ? detail.violations : []) {
        if (violations.length >= maxViolations) break;
        const violation = object(rawViolation);
        if (violation) violations.push(quotaViolation(violation));
      }
    }
  }
  const retryAfterSeconds = headerDelay ?? bodyDelay;
  return {
    ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
    ...(hasQuota ? { quota: { violations } } : {}),
  };
}
