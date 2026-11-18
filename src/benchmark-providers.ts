import { z } from 'zod';
import type { ModelUsage, Plan, Planner, PlannerInput } from './agent-contracts.js';
import {
  admitMemoryCandidates, forwardedInviteLabel, maxMemoryCandidates, maxMemoryReads, memoryResultText,
  parsePlannerProposal, PlannerContextError, proposalSchema, recentHistoryText, validateFinalReferences,
  validateMemorySearch, type MemoryCandidate, type MemoryRead,
} from './planner-context.js';

export const defaultBenchmarkModels = {
  deepseek: 'deepseek-flash',
  qwen: 'qwen3.7-flash-2026-07-15',
} as const;

export const qwenRegions = ['ap-southeast-1', 'us-east-1', 'cn-beijing', 'cn-hongkong', 'eu-central-1', 'ap-northeast-1'] as const;
export type QwenRegion = (typeof qwenRegions)[number];
export type BenchmarkProvider = keyof typeof defaultBenchmarkModels;

type Options = {
  provider: BenchmarkProvider;
  apiKey: string;
  buildPrompt: (input: PlannerInput) => string;
  responseSchema: object;
  model?: string;
  qwenWorkspaceId?: string;
  qwenRegion?: QwenRegion;
  request?: typeof fetch;
};

export class BenchmarkProviderError extends Error {
  constructor(message: string, public readonly status?: number, public readonly retryAfterSeconds?: number) {
    super(message);
    this.name = 'BenchmarkProviderError';
  }
}

const legacyQwenHosts: Partial<Record<QwenRegion, string>> = {
  'ap-southeast-1': 'dashscope-intl.aliyuncs.com',
  'cn-beijing': 'dashscope.aliyuncs.com',
  'cn-hongkong': 'cn-hongkong.dashscope.aliyuncs.com',
};

function providerUrl({ provider, qwenRegion = 'ap-southeast-1', qwenWorkspaceId }: Options): string {
  if (provider === 'deepseek') return 'https://api.deepseek.com/chat/completions';
  if (!qwenRegions.includes(qwenRegion)) throw new BenchmarkProviderError('Unsupported Qwen region');

  let host = legacyQwenHosts[qwenRegion];
  if (qwenWorkspaceId !== undefined) {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(qwenWorkspaceId)) {
      throw new BenchmarkProviderError('Invalid Qwen workspace ID');
    }
    host = `${qwenWorkspaceId}.${qwenRegion}.maas.aliyuncs.com`;
  }
  if (!host) throw new BenchmarkProviderError('This Qwen region requires a Model Studio workspace ID');
  return `https://${host}/compatible-mode/v1/chat/completions`;
}

const finishedPlan = z.object({ choices: z.tuple([z.object({
  finish_reason: z.literal('stop'),
  message: z.object({
    role: z.literal('assistant'),
    content: z.string().trim().min(1),
    tool_calls: z.array(z.unknown()).length(0).nullish(),
    refusal: z.literal('').nullish(),
  }),
})]) });

const count = z.number().int().nonnegative().max(2_147_483_647);
const usageResponse = z.object({ usage: z.object({
  prompt_tokens: count,
  completion_tokens: count,
  total_tokens: count,
  completion_tokens_details: z.object({ reasoning_tokens: count.nullish() }).nullish(),
}) });

function usageDetails(model: string, payload: unknown): ModelUsage | undefined {
  const parsed = usageResponse.safeParse(payload);
  if (!parsed.success) return undefined;
  const { prompt_tokens, completion_tokens, total_tokens, completion_tokens_details } = parsed.data.usage;
  const thinkingTokens = completion_tokens_details?.reasoning_tokens ?? 0;
  if (thinkingTokens > completion_tokens || prompt_tokens + completion_tokens !== total_tokens) return undefined;
  return {
    model,
    inputTokens: prompt_tokens,
    inputTextTokens: prompt_tokens,
    inputAudioTokens: 0,
    outputTokens: completion_tokens - thinkingTokens,
    thinkingTokens,
    totalTokens: total_tokens,
  };
}

export function createBenchmarkPlanner(options: Options): Planner {
  const { provider, apiKey, buildPrompt, responseSchema, request = globalThis.fetch } = options;
  if (provider !== 'deepseek' && provider !== 'qwen') throw new BenchmarkProviderError('Unsupported benchmark provider');
  const model = options.model ?? defaultBenchmarkModels[provider];
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(model) || !/^[\x21-\x7e]+$/.test(apiKey)) {
    throw new BenchmarkProviderError('Invalid benchmark provider configuration');
  }
  const url = providerUrl(options);
  return {
    async plan(input) {
      const { content, earlierTurn } = input;
      const earlierContent = earlierTurn?.content;
      if (content.kind !== 'text' || (earlierContent && earlierContent.kind !== 'text')) {
        throw new BenchmarkProviderError('This benchmark provider supports text only');
      }
      let prompt: string;
      try {
        prompt = buildPrompt(input);
      } catch {
        throw new BenchmarkProviderError('Invalid benchmark planner context');
      }
      const messages = [{ role: 'system', content: '' }];
      const history = recentHistoryText(input);
      if (history) messages.push({ role: 'user', content: history });
      if (earlierTurn && earlierContent) {
        messages.push({ role: 'user', content: earlierContent.text }, { role: 'assistant', content: earlierTurn.question });
      }
      const currentText = input.forwardedMeetingText === undefined ? content.text
        : content.text + '\n\n' + forwardedInviteLabel + JSON.stringify(input.forwardedMeetingText);
      messages.push({ role: 'user', content: currentText });
      let candidates = new Map<string, MemoryCandidate>();
      let readCount = 0;

      for (;;) {
        const canRead = !!input.searchMemory && readCount < maxMemoryReads && candidates.size < maxMemoryCandidates;
        messages[0]!.content = prompt + '\nReturn one JSON object matching this schema: '
          + JSON.stringify(proposalSchema(responseSchema, canRead, input.searchMemory ? candidates : undefined))
          + '\nExample JSON shape for a missing time: {"kind":"clarify","question":"What time should it be?"}';

        let response: Response;
        try {
          response = await request(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
            body: JSON.stringify({
              model, messages, response_format: { type: 'json_object' }, max_tokens: 4096, stream: false,
              ...(provider === 'deepseek' ? { thinking: { type: 'disabled' } } : { enable_thinking: false }),
            }),
            redirect: 'error',
            signal: AbortSignal.timeout(17_000),
          });
        } catch {
          throw new BenchmarkProviderError('Benchmark provider request failed', 503);
        }
        if (!response.ok) {
          const retryAfter = response.headers.get('retry-after');
          const seconds = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) : undefined;
          throw new BenchmarkProviderError('Benchmark provider returned an error', response.status,
            Number.isSafeInteger(seconds) ? seconds : undefined);
        }

        let encodedProposal: string;
        let decoded: Plan | MemoryRead;
        try {
          const payload: unknown = await response.json();
          const usage = usageDetails(model, payload);
          if (usage && input.reportUsage) await input.reportUsage(usage);
          const { choices: [result] } = finishedPlan.parse(payload);
          encodedProposal = result.message.content;
          decoded = parsePlannerProposal(JSON.parse(encodedProposal));
        } catch {
          throw new BenchmarkProviderError('Benchmark provider returned an invalid proposal');
        }

        if (decoded.kind === 'memory-search') {
          if (!input.searchMemory || !canRead) throw new BenchmarkProviderError('Benchmark planner exceeded memory read budget');
          try { validateMemorySearch(decoded.search, candidates); }
          catch (error) { throw new BenchmarkProviderError('Benchmark ' + (error as PlannerContextError).message); }
          let results: unknown;
          try { results = await input.searchMemory(decoded.search); }
          catch { throw new BenchmarkProviderError('Benchmark memory search failed', 503); }
          readCount++;
          let supplied: MemoryCandidate[];
          try {
            ({ candidates, supplied } = admitMemoryCandidates(results, candidates));
          } catch (error) {
            throw new BenchmarkProviderError('Benchmark ' + (error as PlannerContextError).message);
          }
          messages.push({ role: 'assistant', content: encodedProposal },
            { role: 'user', content: memoryResultText(decoded.search, supplied, readCount, candidates.size) });
          continue;
        }
        try { validateFinalReferences(decoded, candidates, !!input.searchMemory); }
        catch (error) { throw new BenchmarkProviderError('Benchmark ' + (error as PlannerContextError).message); }
        return decoded;
      }
    },
  };
}
