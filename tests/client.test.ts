import { describe, expect, it, vi } from 'vitest';
import {
  createAiStreamClient,
  extractAnthropicDelta,
  type StreamTelemetryEvent,
} from '../src/index.js';

function createSseResponse(chunks: readonly string[], delayMs = 0): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const chunk of chunks) {
        if (delayMs > 0) {
          await new Promise((r) => setTimeout(r, delayMs));
        }
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

describe('createAiStreamClient', () => {
  it('redacts outbound prompt secrets, streams SSE text + incremental JSON, and computes deterministic telemetry', async () => {
    let tick = 1000;
    const now = () => tick;
    let capturedBody: Record<string, unknown> | undefined;

    const client = createAiStreamClient({
      endpoint: 'https://api.example.test/stream',
      model: 'gpt-4o-mini',
      now,
      fetch: async (_url, init) => {
        capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        tick = 1120; // TTFT = 120ms
        return createSseResponse([
          'data: {"choices":[{"delta":{"content":"{\\"answer\\":"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"\\"ok\\"}"}}]}\n\n',
          'data: [DONE]\n\n',
        ]);
      },
    });

    const partialJsonSnapshots: Array<Record<string, unknown> | undefined> = [];
    let telemetryEvent: StreamTelemetryEvent | undefined;

    const result = await client.stream<{ answer: string }>({
      messages: [
        { role: 'user', content: 'Summarize for alice@example.com with sk-test0123456789abcdefghij' },
      ],
      jsonMode: true,
      onTextDelta: () => {
        tick += 30;
      },
      onJson: (res) => {
        partialJsonSnapshots.push(res.value);
      },
      onTelemetry: (ev) => {
        telemetryEvent = ev;
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // Secrets were redacted before fetch was invoked
    const sentMessages = capturedBody?.['messages'] as Array<{ content: string }>;
    expect(sentMessages[0]?.content).toContain('[REDACTED:EMAIL]');
    expect(sentMessages[0]?.content).toContain('[REDACTED:OPENAI_KEY]');
    expect(sentMessages[0]?.content).not.toContain('alice@example.com');

    expect(result.redactionsCount).toBe(2);
    expect(result.text).toBe('{"answer":"ok"}');
    expect(result.json).toEqual({ answer: 'ok' });
    expect(result.jsonComplete).toBe(true);
    expect(partialJsonSnapshots.length).toBeGreaterThanOrEqual(2);

    expect(telemetryEvent).toBeDefined();
    expect(telemetryEvent?.ttftMs).toBe(120);
    expect(telemetryEvent?.totalDurationMs).toBeGreaterThanOrEqual(120);
    expect(telemetryEvent?.redactionsCount).toBe(2);
    expect(telemetryEvent?.inputTokensEst).toBeGreaterThan(0);
    expect(telemetryEvent?.outputTokensEst).toBeGreaterThan(0);
    expect(telemetryEvent?.estimatedCostUsd).toBeGreaterThan(0);
    expect(telemetryEvent?.aborted).toBe(false);
    expect(telemetryEvent?.errorKind).toBeNull();
  });

  it('blocks outbound request in block mode without calling fetch', async () => {
    const fetchSpy = vi.fn();
    const client = createAiStreamClient({
      endpoint: 'https://api.example.test/stream',
      egressMode: 'block',
      fetch: fetchSpy,
    });

    const result = await client.stream({
      messages: [{ role: 'user', content: 'My AWS key is AKIAIOSFODNN7EXAMPLE' }],
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe('egress_blocked');
      expect(result.telemetry.errorKind).toBe('egress_blocked');
      expect(result.findings).toHaveLength(1);
    }
  });

  it('retries transient pre-first-token 503 responses and succeeds', async () => {
    let calls = 0;
    const client = createAiStreamClient({
      endpoint: 'https://api.example.test/stream',
      maxRetries: 2,
      retryDelayMs: 5,
      fetch: async () => {
        calls += 1;
        if (calls === 1) {
          return new Response('Service Unavailable', { status: 503 });
        }
        return createSseResponse([
          'data: {"choices":[{"delta":{"content":"recovered"}}]}\n\n',
          'data: [DONE]\n\n',
        ]);
      },
    });

    const result = await client.stream({ prompt: 'Hello' });

    expect(calls).toBe(2);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.text).toBe('recovered');
      expect(result.telemetry.retryCount).toBe(1);
    }
  });

  it('triggers stall_timeout recovery when an upstream chunk stalls beyond stallTimeoutMs', async () => {
    const encoder = new TextEncoder();
    let cancelled = false;

    const client = createAiStreamClient({
      endpoint: 'https://api.example.test/stream',
      maxRetries: 0,
      stallTimeoutMs: 25,
      fetch: async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode('data: {"choices":[{"delta":{"content":"part1"}}]}\n\n'),
            );
            // Never close or send second chunk -> triggers inter-chunk stall
          },
          cancel() {
            cancelled = true;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      },
    });

    const result = await client.stream({ prompt: 'Stream something' });

    expect(result.ok).toBe(false);
    expect(cancelled).toBe(true);
    if (!result.ok) {
      expect(result.error.kind).toBe('stall_timeout');
      expect(result.text).toBe('part1');
      expect(result.telemetry.errorKind).toBe('stall_timeout');
    }
  });

  it('aborts cleanly via AbortController and reports aborted telemetry', async () => {
    const controller = new AbortController();
    const encoder = new TextEncoder();

    const client = createAiStreamClient({
      endpoint: 'https://api.example.test/stream',
      maxRetries: 0,
      fetch: async (_url, init) => {
        const stream = new ReadableStream<Uint8Array>({
          start(ctrl) {
            ctrl.enqueue(
              encoder.encode('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n'),
            );
            init?.signal?.addEventListener('abort', () => {
              ctrl.error(new DOMException('Aborted', 'AbortError'));
            });
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      },
    });

    const result = await client.stream({
      prompt: 'Hi',
      signal: controller.signal,
      onTextDelta: () => {
        controller.abort();
      },
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe('aborted');
      expect(result.telemetry.aborted).toBe(true);
      expect(result.telemetry.errorKind).toBe('aborted');
    }
  });

  it('aborts SSE stream mid-flight when output token estimate exceeds maxOutputTokens', async () => {
    const encoder = new TextEncoder();
    let streamCancelled = false;
    let emittedTelemetry: StreamTelemetryEvent | undefined;
    let chunksPulled = 0;

    const client = createAiStreamClient({
      endpoint: 'https://api.example.test/budget',
      maxOutputTokens: 5, // ~20 chars
      maxRetries: 2,
      fetch: async () => {
        const frames = [
          'data: {"choices":[{"delta":{"content":"Short "}}]}\n\n', // 6 chars (~2 tokens)
          'data: {"choices":[{"delta":{"content":"exceeding twenty characters now"}}]}\n\n', // 37 chars (~10 tokens)
          'data: {"choices":[{"delta":{"content":" should never arrive 1"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":" should never arrive 2"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":" should never arrive 3"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":" should never arrive 4"}}]}\n\n',
        ];
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (chunksPulled < frames.length) {
              controller.enqueue(encoder.encode(frames[chunksPulled]!));
              chunksPulled += 1;
            } else {
              controller.close();
            }
          },
          cancel() {
            streamCancelled = true;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      },
    });

    const result = await client.stream({
      prompt: 'Write a story',
      onTelemetry: (ev) => {
        emittedTelemetry = ev;
      },
    });

    expect(result.ok).toBe(false);
    expect(streamCancelled).toBe(true);
    expect(chunksPulled).toBeLessThan(6);
    if (!result.ok) {
      expect(result.error.kind).toBe('budget_exceeded');
      expect(result.error.retryable).toBe(false);
      expect(result.text).not.toContain('should never arrive');
      expect(result.telemetry.aborted).toBe(true);
      expect(result.telemetry.abortedByBudget).toBe(true);
      expect(result.telemetry.errorKind).toBe('budget_exceeded');
      expect(result.telemetry.outputTokensEst).toBeGreaterThan(5);
      expect(result.telemetry.retryCount).toBe(0);
    }
    expect(emittedTelemetry?.abortedByBudget).toBe(true);
  });

  it('allows per-request maxOutputTokens override and sets abortedByBudget false when within budget', async () => {
    const client = createAiStreamClient({
      endpoint: 'https://api.example.test/budget-override',
      maxOutputTokens: 2,
      fetch: async () =>
        createSseResponse([
          'data: {"choices":[{"delta":{"content":"Hello world!"}}]}\n\n', // 12 chars = 3 tokens
          'data: [DONE]\n\n',
        ]),
    });

    const result = await client.stream({
      prompt: 'Hi',
      maxOutputTokens: 10,
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.text).toBe('Hello world!');
      expect(result.telemetry.aborted).toBe(false);
      expect(result.telemetry.abortedByBudget).toBe(false);
      expect(result.telemetry.errorKind).toBeNull();
    }
  });

  it('enforces maxOutputTokens mid-stream circuit breaker in plain-text stream format', async () => {
    const encoder = new TextEncoder();
    let cancelled = false;

    const client = createAiStreamClient({
      endpoint: 'https://api.example.test/text-budget',
      format: 'text',
      fetch: async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('Alpha beta ')); // 11 chars (~3 tokens)
            controller.enqueue(encoder.encode('gamma delta epsilon zeta ')); // 36 chars (~9 tokens)
            controller.enqueue(encoder.encode('should-not-appear'));
          },
          cancel() {
            cancelled = true;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/plain' },
        });
      },
    });

    const result = await client.stream({
      prompt: 'List Greek letters',
      maxOutputTokens: 4,
    });

    expect(result.ok).toBe(false);
    expect(cancelled).toBe(true);
    if (!result.ok) {
      expect(result.error.kind).toBe('budget_exceeded');
      expect(result.telemetry.abortedByBudget).toBe(true);
      expect(result.text).not.toContain('should-not-appear');
    }
  });

  it('streams Anthropic SSE payloads using extractAnthropicDelta', async () => {
    const client = createAiStreamClient({
      endpoint: 'https://api.example.test/anthropic',
      extractText: (ev) => extractAnthropicDelta(ev.data, ev.event) ?? '',
      fetch: async () =>
        createSseResponse([
          'event: message_start\ndata: {"type":"message_start"}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Claude "}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ready"}}\n\n',
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ]),
    });

    const result = await client.stream({ prompt: 'Ping' });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.text).toBe('Claude ready');
      expect(result.telemetry.abortedByBudget).toBe(false);
      expect(result.telemetry.chunkCount).toBe(2);
    }
  });

  it('does not retry when aborted by maxOutputTokens even if maxRetries > 0', async () => {
    const fetchSpy = vi.fn(async () =>
      createSseResponse([
        'data: {"choices":[{"delta":{"content":"Way too many tokens here for budget"}}]}\n\n',
        'data: [DONE]\n\n',
      ]),
    );

    const client = createAiStreamClient({
      endpoint: 'https://api.example.test/no-retry-budget',
      maxRetries: 3,
      maxOutputTokens: 2,
      fetch: fetchSpy,
    });

    const result = await client.stream({ prompt: 'Go' });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe('budget_exceeded');
      expect(result.telemetry.abortedByBudget).toBe(true);
    }
  });
});
