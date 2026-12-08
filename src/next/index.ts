import {
  StreamGuardError,
  wrapStreamWithStallGuard,
} from '../core/client.js';
import {
  guardPromptEgress,
  type EgressGuardMode,
  type EgressMessage,
  type GuardEgressOptions,
  type SecretFinding,
} from '../core/egress.js';
import {
  buildStreamTelemetryEvent,
  estimateMessagesTokens,
  estimateTokens,
  type ModelPricing,
  type StreamErrorKind,
  type StreamTelemetryEvent,
} from '../core/telemetry.js';

export type GuardedRouteOutput =
  | ReadableStream<Uint8Array>
  | Response
  | AsyncIterable<string | Uint8Array>;

export interface GuardedRouteContext {
  readonly req: Request;
  readonly body: Record<string, unknown>;
  readonly messages: EgressMessage[];
  readonly findings: readonly SecretFinding[];
  readonly redactionsCount: number;
  readonly signal: AbortSignal;
}

export interface CreateGuardedStreamRouteOptions {
  readonly egressMode?: EgressGuardMode;
  readonly egressOptions?: GuardEgressOptions;
  readonly stallTimeoutMs?: number;
  readonly blockedStatus?: number;
  readonly model?: string;
  readonly pricing?: ModelPricing;
  readonly pricingMap?: Readonly<Record<string, ModelPricing>>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly extractMessages?: (
    body: Record<string, unknown>,
  ) => readonly EgressMessage[];
  readonly onBlocked?: (ctx: {
    req: Request;
    findings: readonly SecretFinding[];
  }) => Response | Promise<Response>;
  readonly onRedaction?: (
    findings: readonly SecretFinding[],
    redactionsCount: number,
  ) => void;
  readonly onTelemetry?: (event: StreamTelemetryEvent) => void;
  readonly now?: () => number;
  readonly handler: (
    ctx: GuardedRouteContext,
  ) => Promise<GuardedRouteOutput> | GuardedRouteOutput;
}

function isReadableStream(value: unknown): value is ReadableStream<Uint8Array> {
  return (
    typeof ReadableStream !== 'undefined' && value instanceof ReadableStream
  );
}

function isResponse(value: unknown): value is Response {
  return typeof Response !== 'undefined' && value instanceof Response;
}

function defaultExtractMessages(
  body: Record<string, unknown>,
): readonly EgressMessage[] {
  const rawMessages = body['messages'];
  if (Array.isArray(rawMessages)) {
    return rawMessages.filter(
      (item): item is EgressMessage =>
        Boolean(item) &&
        typeof item === 'object' &&
        typeof (item as Record<string, unknown>)['role'] === 'string',
    );
  }
  const prompt = body['prompt'];
  if (typeof prompt === 'string') {
    return [{ role: 'user', content: prompt }];
  }
  return [];
}

function asyncIterableToByteStream(
  iterable: AsyncIterable<string | Uint8Array>,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const iterator = iterable[Symbol.asyncIterator]();

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { value, done } = await iterator.next();
      if (done) {
        controller.close();
        return;
      }
      if (typeof value === 'string') {
        const formatted = value.startsWith('data:') ? value : `data: ${value}\n\n`;
        controller.enqueue(encoder.encode(formatted));
      } else {
        controller.enqueue(value);
      }
    },
    async cancel() {
      await iterator.return?.().catch(() => undefined);
    },
  });
}

/**
 * Wraps a Next.js App Router `POST` handler with server-side prompt egress
 * redaction/blocking, inter-chunk stall protection, SSE response headers,
 * and telemetry reporting.
 */
export function createGuardedStreamRoute(
  options: CreateGuardedStreamRouteOptions,
): (req: Request) => Promise<Response> {
  const egressMode = options.egressMode ?? 'redact';
  const stallTimeoutMs = options.stallTimeoutMs ?? 15_000;
  const blockedStatus = options.blockedStatus ?? 400;
  const now = options.now ?? (() => Date.now());
  const extractMessages = options.extractMessages ?? defaultExtractMessages;

  return async function POST(req: Request): Promise<Response> {
    const startedAtMs = now();
    let parsedBody: Record<string, unknown> = {};

    try {
      const rawJson: unknown = await req.json();
      if (rawJson && typeof rawJson === 'object' && !Array.isArray(rawJson)) {
        parsedBody = rawJson as Record<string, unknown>;
      }
    } catch {
      return new Response(
        JSON.stringify({ error: 'invalid_json', message: 'Invalid JSON request body.' }),
        {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        },
      );
    }

    const rawMessages = extractMessages(parsedBody);
    const egressResult = guardPromptEgress(rawMessages, egressMode, {
      ...options.egressOptions,
      throwOnBlock: false,
    });

    const model =
      typeof parsedBody['model'] === 'string' ? parsedBody['model'] : options.model;
    const inputTokensEst = estimateMessagesTokens(egressResult.messages);

    if (egressResult.redactionsCount > 0) {
      options.onRedaction?.(egressResult.findings, egressResult.redactionsCount);
    }

    if (egressResult.blocked) {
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
        pricing: options.pricing,
        pricingMap: options.pricingMap,
        chunkCount: 0,
      });
      options.onTelemetry?.(telemetry);

      if (options.onBlocked) {
        return options.onBlocked({ req, findings: egressResult.findings });
      }

      return new Response(
        JSON.stringify({
          error: 'egress_blocked',
          message:
            egressResult.error?.message ??
            'Prompt egress blocked due to detected sensitive data.',
          findings: egressResult.findings,
        }),
        {
          status: blockedStatus,
          headers: { 'Content-Type': 'application/json' },
        },
      );
    }

    const sanitizedBody: Record<string, unknown> = {
      ...parsedBody,
      messages: egressResult.messages,
    };

    const output = await options.handler({
      req,
      body: sanitizedBody,
      messages: egressResult.messages,
      findings: egressResult.findings,
      redactionsCount: egressResult.redactionsCount,
      signal: req.signal,
    });

    let sourceStream: ReadableStream<Uint8Array>;
    let status = 200;
    const responseHeaders = new Headers({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Stream-Redactions': String(egressResult.redactionsCount),
      ...options.headers,
    });

    if (isResponse(output)) {
      if (!output.ok || !output.body) {
        return output;
      }
      status = output.status;
      output.headers.forEach((val, key) => {
        if (key.toLowerCase() !== 'content-length') {
          responseHeaders.set(key, val);
        }
      });
      if (!responseHeaders.has('Content-Type')) {
        responseHeaders.set('Content-Type', 'text/event-stream; charset=utf-8');
      }
      sourceStream = output.body;
    } else if (isReadableStream(output)) {
      sourceStream = output;
    } else {
      sourceStream = asyncIterableToByteStream(output);
    }

    const guardedSource = wrapStreamWithStallGuard(
      sourceStream,
      stallTimeoutMs,
      req.signal,
    );

    const reader = guardedSource.getReader();
    const decoder = new TextDecoder('utf-8');
    let firstTokenAtMs: number | null = null;
    let outputText = '';
    let chunkCount = 0;
    let telemetryEmitted = false;
    let sawDoneSentinel = false;

    const emitOnce = (aborted: boolean, errorKind: StreamErrorKind | null): void => {
      if (telemetryEmitted) {
        return;
      }
      telemetryEmitted = true;
      const telemetry = buildStreamTelemetryEvent({
        startedAtMs,
        firstTokenAtMs,
        finishedAtMs: now(),
        inputTokensEst,
        outputTokensEst: estimateTokens(outputText),
        redactionsCount: egressResult.redactionsCount,
        aborted,
        errorKind,
        model,
        pricing: options.pricing,
        pricingMap: options.pricingMap,
        chunkCount,
      });
      options.onTelemetry?.(telemetry);
    };

    const monitoredStream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            outputText += decoder.decode();
            emitOnce(req.signal.aborted, req.signal.aborted ? 'aborted' : null);
            reader.releaseLock();
            controller.close();
            return;
          }

          if (firstTokenAtMs === null) {
            firstTokenAtMs = now();
          }
          chunkCount += 1;
          const decodedChunk = decoder.decode(value, { stream: true });
          outputText += decodedChunk;
          if (outputText.includes('[DONE]')) {
            sawDoneSentinel = true;
          }
          controller.enqueue(value);
        } catch (err) {
          const errorKind: StreamErrorKind =
            err instanceof StreamGuardError
              ? err.kind
              : req.signal.aborted
                ? 'aborted'
                : 'unknown';
          emitOnce(req.signal.aborted || errorKind === 'aborted', errorKind);
          try {
            reader.releaseLock();
          } catch {
            // Ignore
          }
          controller.error(err);
        }
      },
      async cancel(reason) {
        if (sawDoneSentinel && !req.signal.aborted) {
          emitOnce(false, null);
        } else {
          emitOnce(true, 'aborted');
        }
        await reader.cancel(reason).catch(() => undefined);
        try {
          reader.releaseLock();
        } catch {
          // Ignore
        }
      },
    });

    return new Response(monitoredStream, {
      status,
      headers: responseHeaders,
    });
  };
}
