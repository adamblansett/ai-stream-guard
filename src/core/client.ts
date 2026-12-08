import {
  guardPromptEgress,
  type EgressGuardMode,
  type EgressMessage,
  type GuardEgressOptions,
  type SecretFinding,
} from './egress.js';
import {
  IncrementalJsonParser,
  type IncrementalJsonOptions,
  type IncrementalJsonResult,
} from './incremental-json.js';
import { parseSseStream, type SseEvent } from './sse.js';
import {
  buildStreamTelemetryEvent,
  estimateMessagesTokens,
  estimateTokens,
  type ModelPricing,
  type StreamErrorKind,
  type StreamTelemetryEvent,
} from './telemetry.js';

export type StreamFormat = 'auto' | 'sse' | 'text';

export class StreamGuardError extends Error {
  readonly kind: StreamErrorKind;
  readonly status?: number;
  readonly retryable: boolean;
  readonly causeError?: unknown;

  constructor(
    kind: StreamErrorKind,
    message: string,
    options?: { status?: number; retryable?: boolean; cause?: unknown },
  ) {
    super(message);
    this.name = 'StreamGuardError';
    this.kind = kind;
    this.status = options?.status;
    this.retryable = options?.retryable ?? false;
    this.causeError = options?.cause;
  }
}

export interface StreamSuccessResult<TJson = unknown> {
  readonly ok: true;
  readonly text: string;
  readonly json: TJson | undefined;
  readonly jsonComplete: boolean;
  readonly telemetry: StreamTelemetryEvent;
  readonly findings: readonly SecretFinding[];
  readonly redactionsCount: number;
  readonly messages: EgressMessage[];
}

export interface StreamFailureResult<TJson = unknown> {
  readonly ok: false;
  readonly error: StreamGuardError;
  readonly text: string;
  readonly json: TJson | undefined;
  readonly jsonComplete: boolean;
  readonly telemetry: StreamTelemetryEvent;
  readonly findings: readonly SecretFinding[];
  readonly redactionsCount: number;
}

export type StreamResult<TJson = unknown> =
  | StreamSuccessResult<TJson>
  | StreamFailureResult<TJson>;

export type FetchLike = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

export interface AiStreamClientOptions {
  readonly endpoint?: string;
  readonly fetch?: FetchLike;
  readonly headers?: Readonly<Record<string, string>>;
  readonly egressMode?: EgressGuardMode;
  readonly egressOptions?: GuardEgressOptions;
  readonly stallTimeoutMs?: number;
  readonly maxRetries?: number;
  readonly retryDelayMs?: number;
  readonly backoffFactor?: number;
  readonly model?: string;
  readonly pricing?: ModelPricing;
  readonly pricingMap?: Readonly<Record<string, ModelPricing>>;
  readonly format?: StreamFormat;
  readonly jsonMode?: boolean;
  readonly jsonOptions?: IncrementalJsonOptions;
  readonly extractText?: (event: SseEvent) => string;
  readonly buildBody?: (
    messages: readonly EgressMessage[],
    request: StreamRequestOptions<unknown>,
  ) => unknown;
  readonly onTelemetry?: (event: StreamTelemetryEvent) => void;
  readonly onRedaction?: (
    findings: readonly SecretFinding[],
    redactionsCount: number,
  ) => void;
  readonly now?: () => number;
}

export interface StreamRequestOptions<TJson = unknown> {
  readonly messages?: readonly EgressMessage[];
  readonly prompt?: string;
  readonly endpoint?: string;
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: Readonly<Record<string, unknown>>;
  readonly signal?: AbortSignal;
  readonly egressMode?: EgressGuardMode;
  readonly egressOptions?: GuardEgressOptions;
  readonly stallTimeoutMs?: number;
  readonly maxRetries?: number;
  readonly retryDelayMs?: number;
  readonly model?: string;
  readonly pricing?: ModelPricing;
  readonly format?: StreamFormat;
  readonly jsonMode?: boolean;
  readonly extractText?: (event: SseEvent) => string;
  readonly onTextDelta?: (delta: string, fullText: string) => void;
  readonly onText?: (fullText: string) => void;
  readonly onJson?: (result: IncrementalJsonResult<TJson>) => void;
  readonly onSseEvent?: (event: SseEvent) => void;
  readonly onRedaction?: (
    findings: readonly SecretFinding[],
    redactionsCount: number,
  ) => void;
  readonly onTelemetry?: (event: StreamTelemetryEvent) => void;
  readonly onError?: (error: StreamGuardError) => void;
  readonly onComplete?: (result: StreamSuccessResult<TJson>) => void;
}

export interface AiStreamClient {
  stream<TJson = unknown>(
    options: StreamRequestOptions<TJson>,
  ): Promise<StreamResult<TJson>>;
}

/**
 * Default text extractor supporting OpenAI, Anthropic, and plain-text SSE payloads.
 */
export function defaultExtractSseText(event: SseEvent): string {
  if (event.isDone) {
    return '';
  }
  const trimmed = event.data.trim();
  if (trimmed.length === 0) {
    return '';
  }

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') {
        const record = parsed as Record<string, unknown>;

        // OpenAI chat completions: choices[0].delta.content
        if (Array.isArray(record['choices']) && record['choices'].length > 0) {
          const first = record['choices'][0];
          if (first && typeof first === 'object') {
            const firstObj = first as Record<string, unknown>;
            const delta = firstObj['delta'];
            if (delta && typeof delta === 'object') {
              const content = (delta as Record<string, unknown>)['content'];
              if (typeof content === 'string') {
                return content;
              }
            }
            if (typeof firstObj['text'] === 'string') {
              return firstObj['text'];
            }
          }
        }

        // Anthropic content_block_delta: delta.text
        const deltaField = record['delta'];
        if (deltaField && typeof deltaField === 'object') {
          const deltaText = (deltaField as Record<string, unknown>)['text'];
          if (typeof deltaText === 'string') {
            return deltaText;
          }
        }
        if (typeof deltaField === 'string') {
          return deltaField;
        }

        if (typeof record['text'] === 'string') {
          return record['text'];
        }
        if (typeof record['content'] === 'string') {
          return record['content'];
        }
      }
      return '';
    } catch {
      return event.data;
    }
  }

  return event.data;
}

/**
 * Wraps a `ReadableStream<Uint8Array>` with inter-chunk stall timeout protection.
 * If no chunk arrives within `stallTimeoutMs`, the upstream reader is cancelled
 * and the wrapped stream errors with `StreamGuardError('stall_timeout')`.
 */
export function wrapStreamWithStallGuard(
  source: ReadableStream<Uint8Array>,
  stallTimeoutMs: number,
  signal?: AbortSignal,
  onStall?: () => void,
): ReadableStream<Uint8Array> {
  if (stallTimeoutMs <= 0 || !Number.isFinite(stallTimeoutMs)) {
    return source;
  }

  const reader = source.getReader();
  let activeTimer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  let terminalError: Error | null = null;
  let rejectInFlight: ((err: Error) => void) | undefined;

  const clearTimer = (): void => {
    if (activeTimer !== undefined) {
      clearTimeout(activeTimer);
      activeTimer = undefined;
    }
  };

  const onExternalAbort = (): void => {
    if (settled) {
      return;
    }
    settled = true;
    clearTimer();
    const abortErr = new StreamGuardError('aborted', 'Stream aborted by signal.');
    terminalError = abortErr;
    rejectInFlight?.(abortErr);
    void reader.cancel(abortErr).catch(() => undefined);
  };

  if (signal) {
    if (signal.aborted) {
      settled = true;
      terminalError = new StreamGuardError('aborted', 'Stream aborted by signal.');
      void reader.cancel(terminalError).catch(() => undefined);
    } else {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (terminalError) {
        clearTimer();
        signal?.removeEventListener('abort', onExternalAbort);
        controller.error(terminalError);
        return;
      }

      if (signal?.aborted) {
        clearTimer();
        signal.removeEventListener('abort', onExternalAbort);
        const abortErr = new StreamGuardError('aborted', 'Stream aborted by signal.');
        controller.error(abortErr);
        return;
      }

      const raceErrorPromise = new Promise<never>((_resolve, reject) => {
        rejectInFlight = reject;
      });

      activeTimer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        const stallErr = new StreamGuardError(
          'stall_timeout',
          `Stream stalled: no chunk received within ${stallTimeoutMs}ms.`,
          { retryable: true },
        );
        terminalError = stallErr;
        rejectInFlight?.(stallErr);
        onStall?.();
        void reader.cancel(stallErr).catch(() => undefined);
      }, stallTimeoutMs);

      try {
        const result = await Promise.race([reader.read(), raceErrorPromise]);
        clearTimer();
        rejectInFlight = undefined;

        if (terminalError) {
          throw terminalError;
        }

        if (result.done) {
          settled = true;
          signal?.removeEventListener('abort', onExternalAbort);
          reader.releaseLock();
          controller.close();
          return;
        }

        controller.enqueue(result.value);
      } catch (err) {
        clearTimer();
        rejectInFlight = undefined;
        settled = true;
        signal?.removeEventListener('abort', onExternalAbort);
        try {
          reader.releaseLock();
        } catch {
          // Ignore if already locked/released
        }
        controller.error(terminalError ?? err);
      }
    },
    async cancel(reason) {
      settled = true;
      clearTimer();
      rejectInFlight = undefined;
      signal?.removeEventListener('abort', onExternalAbort);
      await reader.cancel(reason).catch(() => undefined);
      try {
        reader.releaseLock();
      } catch {
        // Ignore
      }
    },
  });
}

function isAbortError(err: unknown): boolean {
  if (err instanceof StreamGuardError && err.kind === 'aborted') {
    return true;
  }
  return (
    err instanceof Error &&
    (err.name === 'AbortError' || err.message.toLowerCase().includes('aborted'))
  );
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new StreamGuardError('aborted', 'Stream aborted during retry backoff.'));
      return;
    }

    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);

    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new StreamGuardError('aborted', 'Stream aborted during retry backoff.'));
    };

    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function mergeAbortSignals(
  external?: AbortSignal,
  internal?: AbortController,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = internal ?? new AbortController();
  if (!external) {
    return { signal: controller.signal, cleanup: () => undefined };
  }

  if (external.aborted) {
    controller.abort(external.reason);
    return { signal: controller.signal, cleanup: () => undefined };
  }

  const onAbort = (): void => {
    controller.abort(external.reason);
  };
  external.addEventListener('abort', onAbort, { once: true });

  return {
    signal: controller.signal,
    cleanup: () => {
      external.removeEventListener('abort', onAbort);
    },
  };
}

/**
 * Creates a guarded AI streaming client with prompt egress redaction/blocking,
 * chunk-safe SSE parsing, incremental JSON repair, stall timeout recovery,
 * pre-first-token retries, and stream telemetry.
 */
export function createAiStreamClient(
  clientOptions: AiStreamClientOptions = {},
): AiStreamClient {
  const defaultFetch: FetchLike =
    clientOptions.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const now = clientOptions.now ?? (() => Date.now());

  return {
    async stream<TJson = unknown>(
      request: StreamRequestOptions<TJson>,
    ): Promise<StreamResult<TJson>> {
      const startedAtMs = now();
      const egressMode = request.egressMode ?? clientOptions.egressMode ?? 'redact';
      const egressOptions = request.egressOptions ?? clientOptions.egressOptions;
      const stallTimeoutMs =
        request.stallTimeoutMs ?? clientOptions.stallTimeoutMs ?? 15_000;
      const maxRetries = Math.max(0, request.maxRetries ?? clientOptions.maxRetries ?? 1);
      const retryDelayMs = Math.max(
        0,
        request.retryDelayMs ?? clientOptions.retryDelayMs ?? 200,
      );
      const backoffFactor = clientOptions.backoffFactor ?? 2;
      const model = request.model ?? clientOptions.model;
      const pricing = request.pricing ?? clientOptions.pricing;
      const format = request.format ?? clientOptions.format ?? 'auto';
      const useJsonMode =
        request.jsonMode ?? clientOptions.jsonMode ?? Boolean(request.onJson);
      const extractText =
        request.extractText ?? clientOptions.extractText ?? defaultExtractSseText;

      const rawMessages: readonly EgressMessage[] = request.messages
        ? request.messages
        : [{ role: 'user', content: request.prompt ?? '' }];

      const egressResult = guardPromptEgress(rawMessages, egressMode, {
        ...egressOptions,
        throwOnBlock: false,
      });

      const inputTokensEst = estimateMessagesTokens(egressResult.messages);

      if (egressResult.redactionsCount > 0) {
        request.onRedaction?.(egressResult.findings, egressResult.redactionsCount);
        clientOptions.onRedaction?.(egressResult.findings, egressResult.redactionsCount);
      }

      if (egressResult.blocked) {
        const blockedError = new StreamGuardError(
          'egress_blocked',
          egressResult.error?.message ?? 'Prompt egress blocked due to detected secrets.',
          { retryable: false, cause: egressResult.error },
        );
        const telemetry = buildStreamTelemetryEvent({
          startedAtMs,
          firstTokenAtMs: null,
          finishedAtMs: now(),
          inputTokensEst,
          outputTokensEst: 0,
          redactionsCount: egressResult.redactionsCount,
          aborted: false,
          errorKind: 'egress_blocked',
          model,
          pricing,
          pricingMap: clientOptions.pricingMap,
          retryCount: 0,
          chunkCount: 0,
        });
        request.onTelemetry?.(telemetry);
        clientOptions.onTelemetry?.(telemetry);
        request.onError?.(blockedError);

        return {
          ok: false,
          error: blockedError,
          text: '',
          json: undefined,
          jsonComplete: false,
          telemetry,
          findings: egressResult.findings,
          redactionsCount: egressResult.redactionsCount,
        };
      }

      const jsonParser = useJsonMode
        ? new IncrementalJsonParser<TJson>(clientOptions.jsonOptions)
        : null;

      let fullText = '';
      let firstTokenAtMs: number | null = null;
      let chunkCount = 0;
      let retryCount = 0;

      const emitTelemetry = (
        aborted: boolean,
        errorKind: StreamErrorKind | null,
      ): StreamTelemetryEvent => {
        const telemetry = buildStreamTelemetryEvent({
          startedAtMs,
          firstTokenAtMs,
          finishedAtMs: now(),
          inputTokensEst,
          outputTokensEst: estimateTokens(fullText),
          redactionsCount: egressResult.redactionsCount,
          aborted,
          errorKind,
          model,
          pricing,
          pricingMap: clientOptions.pricingMap,
          retryCount,
          chunkCount,
        });
        request.onTelemetry?.(telemetry);
        clientOptions.onTelemetry?.(telemetry);
        return telemetry;
      };

      const failWith = (
        error: StreamGuardError,
        aborted: boolean,
      ): StreamFailureResult<TJson> => {
        const telemetry = emitTelemetry(aborted, error.kind);
        request.onError?.(error);
        return {
          ok: false,
          error,
          text: fullText,
          json: jsonParser?.getValue(),
          jsonComplete: jsonParser?.isComplete() ?? false,
          telemetry,
          findings: egressResult.findings,
          redactionsCount: egressResult.redactionsCount,
        };
      };

      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        if (request.signal?.aborted) {
          return failWith(
            new StreamGuardError('aborted', 'Stream aborted before start.'),
            true,
          );
        }

        const attemptController = new AbortController();
        const { signal: attemptSignal, cleanup } = mergeAbortSignals(
          request.signal,
          attemptController,
        );

        try {
          const endpoint = request.endpoint ?? clientOptions.endpoint ?? '/api/chat';
          const method = request.method ?? 'POST';
          const headers: Record<string, string> = {
            'Content-Type': 'application/json',
            ...clientOptions.headers,
            ...request.headers,
          };

          const payload = clientOptions.buildBody
            ? clientOptions.buildBody(
                egressResult.messages,
                request as StreamRequestOptions<unknown>,
              )
            : {
                ...(model !== undefined ? { model } : {}),
                messages: egressResult.messages,
                stream: true,
                ...request.body,
              };

          const response = await defaultFetch(endpoint, {
            method,
            headers,
            body: method === 'GET' || method === 'HEAD' ? undefined : JSON.stringify(payload),
            signal: attemptSignal,
          });

          if (!response.ok) {
            const retryable = isRetryableStatus(response.status);
            const httpErr = new StreamGuardError(
              'http_error',
              `Stream request failed with HTTP ${response.status}.`,
              { status: response.status, retryable },
            );

            if (retryable && attempt < maxRetries && firstTokenAtMs === null) {
              retryCount += 1;
              cleanup();
              await sleepWithSignal(
                retryDelayMs * Math.pow(backoffFactor, attempt),
                request.signal,
              );
              continue;
            }
            cleanup();
            return failWith(httpErr, false);
          }

          if (!response.body) {
            cleanup();
            return failWith(
              new StreamGuardError('network_error', 'Response body is empty.'),
              false,
            );
          }

          const guardedStream = wrapStreamWithStallGuard(
            response.body,
            stallTimeoutMs,
            attemptSignal,
            () => {
              attemptController.abort('stall_timeout');
            },
          );

          const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
          const shouldParseSse =
            format === 'sse' ||
            (format === 'auto' &&
              (contentType.includes('text/event-stream') ||
                !contentType.includes('text/plain')));

          const appendDelta = (delta: string): void => {
            if (delta.length === 0) {
              return;
            }
            if (firstTokenAtMs === null) {
              firstTokenAtMs = now();
            }
            chunkCount += 1;
            fullText += delta;
            request.onTextDelta?.(delta, fullText);
            request.onText?.(fullText);

            if (jsonParser) {
              const jsonRes = jsonParser.feed(delta);
              request.onJson?.(jsonRes);
            }
          };

          if (shouldParseSse) {
            for await (const sseEvent of parseSseStream(guardedStream, {
              signal: attemptSignal,
            })) {
              request.onSseEvent?.(sseEvent);
              if (sseEvent.isDone) {
                break;
              }
              const delta = extractText(sseEvent);
              appendDelta(delta);
            }
          } else {
            const reader = guardedStream.getReader();
            const decoder = new TextDecoder('utf-8');
            try {
              while (true) {
                if (attemptSignal.aborted) {
                  throw new StreamGuardError('aborted', 'Stream aborted.');
                }
                const { done, value } = await reader.read();
                if (done) {
                  const flushed = decoder.decode();
                  if (flushed.length > 0) {
                    appendDelta(flushed);
                  }
                  break;
                }
                const chunkText = decoder.decode(value, { stream: true });
                appendDelta(chunkText);
              }
            } finally {
              reader.releaseLock();
            }
          }

          if (request.signal?.aborted) {
            cleanup();
            return failWith(
              new StreamGuardError('aborted', 'Stream aborted by caller.'),
              true,
            );
          }

          cleanup();
          const telemetry = emitTelemetry(false, null);
          const success: StreamSuccessResult<TJson> = {
            ok: true,
            text: fullText,
            json: jsonParser?.getValue(),
            jsonComplete: jsonParser?.isComplete() ?? false,
            telemetry,
            findings: egressResult.findings,
            redactionsCount: egressResult.redactionsCount,
            messages: egressResult.messages,
          };
          request.onComplete?.(success);
          return success;
        } catch (err) {
          cleanup();

          if (request.signal?.aborted) {
            return failWith(
              new StreamGuardError('aborted', 'Stream aborted by caller.', {
                cause: err,
              }),
              true,
            );
          }

          const guardErr =
            err instanceof StreamGuardError
              ? err
              : isAbortError(err)
                ? new StreamGuardError('aborted', 'Stream aborted.', { cause: err })
                : new StreamGuardError(
                    'network_error',
                    err instanceof Error ? err.message : 'Stream network failure.',
                    { retryable: true, cause: err },
                  );

          const canRetryPreFirstToken =
            firstTokenAtMs === null &&
            attempt < maxRetries &&
            (guardErr.kind === 'stall_timeout' ||
              guardErr.kind === 'network_error' ||
              guardErr.retryable);

          if (canRetryPreFirstToken) {
            retryCount += 1;
            try {
              await sleepWithSignal(
                retryDelayMs * Math.pow(backoffFactor, attempt),
                request.signal,
              );
              continue;
            } catch (sleepErr) {
              return failWith(
                sleepErr instanceof StreamGuardError
                  ? sleepErr
                  : new StreamGuardError('aborted', 'Stream aborted during retry.', {
                      cause: sleepErr,
                    }),
                true,
              );
            }
          }

          return failWith(guardErr, guardErr.kind === 'aborted');
        }
      }

      return failWith(
        new StreamGuardError('unknown', 'Exhausted stream attempts.'),
        false,
      );
    },
  };
}
