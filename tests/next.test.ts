import { describe, expect, it, vi } from 'vitest';
import { createGuardedStreamRoute } from '../src/next/index.js';
import { parseSseStream, type StreamTelemetryEvent } from '../src/index.js';

describe('Next.js App Router adapter (createGuardedStreamRoute)', () => {
  it('redacts secrets server-side before invoking handler and returns text/event-stream Response', async () => {
    let seenPrompt = '';
    let capturedTelemetry: StreamTelemetryEvent | undefined;

    const POST = createGuardedStreamRoute({
      egressMode: 'redact',
      model: 'gpt-4o-mini',
      onTelemetry: (ev) => {
        capturedTelemetry = ev;
      },
      handler: async ({ messages }) => {
        seenPrompt = String(messages[0]?.content ?? '');
        async function* generate() {
          yield '{"choices":[{"delta":{"content":"Hello"}}]}';
          yield '{"choices":[{"delta":{"content":" world"}}]}';
          yield '[DONE]';
        }
        return generate();
      },
    });

    const req = new Request('https://app.example.test/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages: [
          { role: 'user', content: 'Use Stripe key sk_live_51TestKey0123456789abcd' },
        ],
      }),
    });

    const res = await POST(req);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(res.headers.get('x-stream-redactions')).toBe('1');
    expect(seenPrompt).toBe('Use Stripe key [REDACTED:STRIPE_KEY]');

    const events = [];
    for await (const ev of parseSseStream(res.body!)) {
      events.push(ev);
    }

    expect(events).toHaveLength(3);
    expect(events[2]?.isDone).toBe(true);
    expect(capturedTelemetry?.redactionsCount).toBe(1);
    expect(capturedTelemetry?.errorKind).toBeNull();
  });

  it('blocks requests containing secrets in block mode without invoking upstream handler', async () => {
    const handlerSpy = vi.fn();

    const POST = createGuardedStreamRoute({
      egressMode: 'block',
      blockedStatus: 400,
      handler: handlerSpy,
    });

    const req = new Request('https://app.example.test/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages: [{ role: 'user', content: 'SSN 123-45-6789' }],
      }),
    });

    const res = await POST(req);
    expect(res.status).toBe(400);
    expect(handlerSpy).not.toHaveBeenCalled();

    const json = (await res.json()) as { error: string; findings: unknown[] };
    expect(json.error).toBe('egress_blocked');
    expect(json.findings).toHaveLength(1);
  });

  it('aborts stalled upstream streams and records stall_timeout telemetry', async () => {
    let capturedTelemetry: StreamTelemetryEvent | undefined;
    const encoder = new TextEncoder();

    const POST = createGuardedStreamRoute({
      stallTimeoutMs: 25,
      onTelemetry: (ev) => {
        capturedTelemetry = ev;
      },
      handler: () =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('data: chunk1\n\n'));
            // Stall before next chunk or close
          },
        }),
    });

    const req = new Request('https://app.example.test/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'Hello' }),
    });

    const res = await POST(req);
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);

    await expect(reader.read()).rejects.toThrow(/stalled/i);
    expect(capturedTelemetry?.errorKind).toBe('stall_timeout');
  });
});
