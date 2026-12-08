import type { EgressMessage } from './egress.js';

export type StreamErrorKind =
  | 'egress_blocked'
  | 'stall_timeout'
  | 'budget_exceeded'
  | 'aborted'
  | 'http_error'
  | 'network_error'
  | 'parse_error'
  | 'unknown';

export interface StreamTelemetryEvent {
  readonly ttftMs: number | null;
  readonly totalDurationMs: number;
  readonly inputTokensEst: number;
  readonly outputTokensEst: number;
  readonly estimatedCostUsd: number;
  readonly redactionsCount: number;
  readonly aborted: boolean;
  readonly abortedByBudget: boolean;
  readonly errorKind: StreamErrorKind | null;
  readonly model?: string;
  readonly retryCount?: number;
  readonly chunkCount?: number;
}

export interface ModelPricing {
  readonly inputPer1MTokensUsd: number;
  readonly outputPer1MTokensUsd: number;
}

export const DEFAULT_MODEL_PRICING: Readonly<Record<string, ModelPricing>> = {
  'gpt-4o': { inputPer1MTokensUsd: 2.5, outputPer1MTokensUsd: 10.0 },
  'gpt-4o-mini': { inputPer1MTokensUsd: 0.15, outputPer1MTokensUsd: 0.6 },
  'gpt-4.1': { inputPer1MTokensUsd: 2.0, outputPer1MTokensUsd: 8.0 },
  'gpt-4.1-mini': { inputPer1MTokensUsd: 0.4, outputPer1MTokensUsd: 1.6 },
  'claude-3-5-sonnet': { inputPer1MTokensUsd: 3.0, outputPer1MTokensUsd: 15.0 },
  'claude-3-7-sonnet': { inputPer1MTokensUsd: 3.0, outputPer1MTokensUsd: 15.0 },
  'claude-3-5-haiku': { inputPer1MTokensUsd: 0.8, outputPer1MTokensUsd: 4.0 },
  'gemini-2.5-pro': { inputPer1MTokensUsd: 1.25, outputPer1MTokensUsd: 10.0 },
  'gemini-2.5-flash': { inputPer1MTokensUsd: 0.15, outputPer1MTokensUsd: 0.6 },
};

const FALLBACK_PRICING: ModelPricing = {
  inputPer1MTokensUsd: 1.0,
  outputPer1MTokensUsd: 3.0,
};

/**
 * Deterministic lightweight token estimator (~4 characters per token, plus framing overhead).
 */
export function estimateTokens(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  return Math.ceil(text.length / 4);
}

/**
 * Estimates total input tokens across an array of chat messages.
 */
export function estimateMessagesTokens(messages: readonly EgressMessage[]): number {
  let total = 0;
  for (const msg of messages) {
    // Per-message role/framing overhead (~4 tokens)
    total += 4 + estimateTokens(msg.role);
    if (typeof msg.content === 'string') {
      total += estimateTokens(msg.content);
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (typeof part.text === 'string') {
          total += estimateTokens(part.text);
        }
      }
    }
  }
  return total;
}

/**
 * Resolves pricing for a model name using exact or prefix match, falling back to `defaultPricing`.
 */
export function resolveModelPricing(
  model?: string,
  pricingOverrides?: Readonly<Record<string, ModelPricing>>,
  fallbackPricing: ModelPricing = FALLBACK_PRICING,
): ModelPricing {
  if (!model) {
    return fallbackPricing;
  }

  if (pricingOverrides) {
    const exact = pricingOverrides[model];
    if (exact) {
      return exact;
    }
    for (const [key, value] of Object.entries(pricingOverrides)) {
      if (model.startsWith(key)) {
        return value;
      }
    }
  }

  const builtInExact = DEFAULT_MODEL_PRICING[model];
  if (builtInExact) {
    return builtInExact;
  }
  for (const [key, value] of Object.entries(DEFAULT_MODEL_PRICING)) {
    if (model.startsWith(key)) {
      return value;
    }
  }

  return fallbackPricing;
}

/**
 * Calculates estimated USD cost rounded to 8 decimal places.
 */
export function estimateStreamCostUsd(
  inputTokensEst: number,
  outputTokensEst: number,
  pricing: ModelPricing,
): number {
  const inputCost = (inputTokensEst / 1_000_000) * pricing.inputPer1MTokensUsd;
  const outputCost = (outputTokensEst / 1_000_000) * pricing.outputPer1MTokensUsd;
  return Number((inputCost + outputCost).toFixed(8));
}

export interface BuildTelemetryInput {
  readonly startedAtMs: number;
  readonly firstTokenAtMs: number | null;
  readonly finishedAtMs: number;
  readonly inputTokensEst: number;
  readonly outputTokensEst: number;
  readonly redactionsCount: number;
  readonly aborted: boolean;
  readonly abortedByBudget?: boolean;
  readonly errorKind: StreamErrorKind | null;
  readonly model?: string;
  readonly pricing?: ModelPricing;
  readonly pricingMap?: Readonly<Record<string, ModelPricing>>;
  readonly retryCount?: number;
  readonly chunkCount?: number;
}

export function buildStreamTelemetryEvent(
  input: BuildTelemetryInput,
): StreamTelemetryEvent {
  const pricing = input.pricing ?? resolveModelPricing(input.model, input.pricingMap);
  const ttftMs =
    input.firstTokenAtMs !== null
      ? Math.max(0, input.firstTokenAtMs - input.startedAtMs)
      : null;
  const totalDurationMs = Math.max(0, input.finishedAtMs - input.startedAtMs);
  const estimatedCostUsd = estimateStreamCostUsd(
    input.inputTokensEst,
    input.outputTokensEst,
    pricing,
  );

  return {
    ttftMs,
    totalDurationMs,
    inputTokensEst: input.inputTokensEst,
    outputTokensEst: input.outputTokensEst,
    estimatedCostUsd,
    redactionsCount: input.redactionsCount,
    aborted: input.aborted,
    abortedByBudget: input.abortedByBudget ?? false,
    errorKind: input.errorKind,
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(input.retryCount !== undefined ? { retryCount: input.retryCount } : {}),
    ...(input.chunkCount !== undefined ? { chunkCount: input.chunkCount } : {}),
  };
}
