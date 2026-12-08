import {
  type EnvironmentInjector,
  createEnvironmentInjector,
  runInInjectionContext,
} from '@angular/core';
import { describe, expect, it } from 'vitest';
import { createAiStreamClient } from '../src/index.js';
import { createGuardedAiStreamSignal } from '../src/angular/index.js';

describe('Angular adapter (createGuardedAiStreamSignal)', () => {
  it('updates Angular signals and computed properties while streaming', async () => {
    const encoder = new TextEncoder();
    const client = createAiStreamClient({
      endpoint: 'https://api.example.test/angular',
      fetch: async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                'data: {"choices":[{"delta":{"content":"{\\"tier\\":\\"pro\\"}"}}]}\n\n',
              ),
            );
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      },
    });

    const envInjector = createEnvironmentInjector(
      [],
      null as unknown as EnvironmentInjector,
    );

    const resource = runInInjectionContext(envInjector, () =>
      createGuardedAiStreamSignal<{ tier: string }>({ client, jsonMode: true }),
    );

    expect(resource.isStreaming()).toBe(false);
    expect(resource.isDone()).toBe(false);

    const result = await resource.start({
      messages: [{ role: 'user', content: 'Check account owner@angular.dev' }],
    });

    expect(result.ok).toBe(true);
    expect(resource.json()).toEqual({ tier: 'pro' });
    expect(resource.jsonComplete()).toBe(true);
    expect(resource.redactionsCount()).toBe(1);
    expect(resource.hasError()).toBe(false);
    expect(resource.isDone()).toBe(true);

    envInjector.destroy();
  });

  it('aborts active stream when Angular EnvironmentInjector is destroyed', async () => {
    const encoder = new TextEncoder();
    let aborted = false;

    const client = createAiStreamClient({
      endpoint: 'https://api.example.test/angular-destroy',
      maxRetries: 0,
      fetch: async (_url, init) => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'),
            );
            init?.signal?.addEventListener('abort', () => {
              aborted = true;
              controller.error(new DOMException('Aborted', 'AbortError'));
            });
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      },
    });

    const envInjector = createEnvironmentInjector(
      [],
      null as unknown as EnvironmentInjector,
    );

    const resource = runInInjectionContext(envInjector, () =>
      createGuardedAiStreamSignal({ client }),
    );

    const pending = resource.start({ prompt: 'Hold stream' });
    await new Promise((r) => setTimeout(r, 10));

    envInjector.destroy();

    const res = await pending;
    expect(aborted).toBe(true);
    expect(res.ok).toBe(false);
    expect(res.telemetry.aborted).toBe(true);
  });
});
