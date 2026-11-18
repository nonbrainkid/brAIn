import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { databasePool, inboxKey } from './config.js';
import { UsageLedger, type UsageOwner, type UsageTotals } from './usage-ledger.js';

const rate = z.number().finite().nonnegative().optional();
const rateTableSchema = z.record(z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/), z.strictObject({
  inputTextPerMillion: rate,
  inputAudioPerMillion: rate,
  inputUnclassifiedPerMillion: rate,
  outputPerMillion: rate,
}));
type ModelRates = z.infer<typeof rateTableSchema>[string];
type RateTable = ReadonlyMap<string, ModelRates>;

export function parseModelRates(raw?: string): RateTable {
  if (!raw) return new Map();
  try {
    return new Map(Object.entries(rateTableSchema.parse(JSON.parse(raw))));
  } catch {
    throw new Error('MODEL_COST_RATES_JSON must map model names to nonnegative numeric USD-per-million-token rates.');
  }
}

interface Selection extends UsageOwner {
  from: Date;
  to: Date;
}

const dateParameter = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);
const whatsappSenderPattern = /^(?:user:[^\s\x00-\x1f\x7f]{1,256}|\d{1,128}@(?:c\.us|lid))$/u;

export function parseUsageSelection(args: string[]): Selection | null {
  const { values } = parseArgs({ args, options: {
    provider: { type: 'string' }, account: { type: 'string' }, sender: { type: 'string' },
    from: { type: 'string' }, to: { type: 'string' }, help: { type: 'boolean' },
  } });
  if (values.help) return null;
  const { provider, account, sender } = values;
  const fromValue = dateParameter.parse(values.from);
  const toValue = dateParameter.parse(values.to);
  const senderPattern = provider === 'telegram' ? /^[1-9]\d{0,19}$/u : whatsappSenderPattern;
  if ((provider !== 'telegram' && provider !== 'whatsapp') || !account?.trim() || !sender
    || account.length > 128 || /[\x00-\x1f\x7f]/u.test(account) || /[\s\x00-\x1f\x7f]/u.test(sender) || !senderPattern.test(sender)) {
    throw new Error('Invalid channel account or sender');
  }
  const from = new Date(fromValue);
  const to = new Date(toValue);
  if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || from >= to) throw new Error('Invalid date range');
  return { provider, accountId: account.trim(), senderId: sender, from, to };
}

function roundUsd(value: number): number {
  if (!Number.isFinite(value)) throw new Error('Estimated charge exceeds the report range');
  return Number(value.toFixed(9));
}

function priceUsage(row: UsageTotals, rates?: ModelRates) {
  const inputUnclassifiedTokens = row.inputTokens - row.inputTextTokens - row.inputAudioTokens;
  if (inputUnclassifiedTokens < 0) throw new Error('Invalid recorded input token breakdown');
  const outputIncludingThinkingTokens = row.outputTokens + row.thinkingTokens;
  const flatInput = rates?.inputTextPerMillion === rates?.inputAudioPerMillion ? rates?.inputTextPerMillion : undefined;
  const buckets = [
    [row.inputTextTokens, rates?.inputTextPerMillion],
    [row.inputAudioTokens, rates?.inputAudioPerMillion],
    [inputUnclassifiedTokens, rates?.inputUnclassifiedPerMillion ?? flatInput],
    [outputIncludingThinkingTokens, rates?.outputPerMillion],
  ] as const;
  let supported = 0;
  let unpricedTokens = 0;
  let subtotalUsd = 0;
  for (const [tokens, rate] of buckets) {
    if (!tokens) continue;
    if (rate === undefined) {
      unpricedTokens += tokens;
    } else {
      supported += tokens;
      subtotalUsd += tokens * (rate / 1_000_000);
    }
  }
  return {
    ...row,
    inputUnclassifiedTokens,
    outputIncludingThinkingTokens,
    unpricedTokens,
    estimatedUsd: supported > 0 && unpricedTokens === 0 ? roundUsd(subtotalUsd) : null,
    pricedSubtotalUsd: supported > 0 ? roundUsd(subtotalUsd) : null,
  };
}

export function buildUsageReport(selection: Selection, rows: UsageTotals[], rates: RateTable) {
  const models = rows.map((row) => priceUsage(row, rates.get(row.model)));
  const subtotals = models.flatMap(({ pricedSubtotalUsd }) => pricedSubtotalUsd === null ? [] : [pricedSubtotalUsd]);
  const subtotalUsd = subtotals.length ? roundUsd(subtotals.reduce((sum, value) => sum + value, 0)) : null;
  return {
    scope: 'model generation',
    currency: 'USD',
    provider: selection.provider,
    fromInclusive: selection.from.toISOString(),
    toExclusive: selection.to.toISOString(),
    requests: models.reduce((sum, model) => sum + model.requests, 0),
    estimatedUsd: models.length > 0 && models.every(({ estimatedUsd }) => estimatedUsd !== null) ? subtotalUsd : null,
    pricedSubtotalUsd: subtotalUsd,
    models,
    notes: [
      'Estimates apply the configured rates to retained token counters. These figures exclude credits, caching discounts, taxes, messaging fees, and infrastructure.',
      'requests counts recorded model generation calls. voiceRequests counts calls associated with an incoming voice event, and recordedVoiceSeconds sums that event duration for each call. Reusing one recording across calls repeats its count and duration.',
      'Voice generation uses model token rates. The duration counters describe recorded call inputs and do not determine the model charge.',
      'A null estimate indicates unavailable usage or incomplete pricing. Empty results can also reflect retention or erased records.',
    ],
  };
}

const command = 'npm run report:usage -- --provider <telegram|whatsapp> --account <id> --sender <id> --from <UTC date or ISO timestamp> --to <UTC date or ISO timestamp>';

async function main(): Promise<void> {
  let selection: Selection | null;
  try {
    selection = parseUsageSelection(process.argv.slice(2));
  } catch {
    console.error(`Usage\n${command}`);
    process.exitCode = 1;
    return;
  }
  if (!selection) {
    console.log(command);
    return;
  }
  let rates: RateTable;
  try {
    rates = parseModelRates(process.env.MODEL_COST_RATES_JSON);
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
    return;
  }
  try {
    const key = inboxKey();
    const pool = databasePool();
    try {
      const rows = await new UsageLedger(pool, key).totals(selection, selection.from, selection.to);
      console.log(JSON.stringify(buildUsageReport(selection, rows, rates), null, 2));
    } finally {
      await pool.end();
    }
  } catch {
    console.error('Could not read usage. Check DATABASE_URL, INBOX_ENCRYPTION_KEY, and the applied database migrations.');
    process.exitCode = 1;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main();
