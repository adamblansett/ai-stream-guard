// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import { createAiStreamClient } from '../src/index.js';
import {
  GuardedAiStreamProvider,
  useGuardedAiStream,
  type UseGuardedAiStreamState,
} from '../src/react/index.js';

(globalThis as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = true;

describe('React adapter (useGuardedAiStream)', () => {
  it('streams text and incremental JSON via GuardedAiStreamProvider and updates state', async () => {
    const encoder = new TextEncoder();
    const client = createAiStreamClient({
      endpoint: 'https://api.example.test/react',
      fetch: async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                'data: {"choices":[{"delta":{"content":"{\\"summary\\":\\"Re"}}]}\n\n',
              ),
            );
            controller.enqueue(
              encoder.encode(
                'data: {"choices":[{"delta":{"content":"ady\\"}"}}]}\n\n',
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

    let snapshot: UseGuardedAiStreamState<{ summary: string }> | undefined;

    function StreamWidget() {
      snapshot = useGuardedAiStream<{ summary: string }>({ jsonMode: true });
      return createElement(
        'div',
        null,
        snapshot.json?.summary ?? (snapshot.isStreaming ? 'streaming' : 'idle'),
      );
    }

    const container = document.createElement('div');
    const root = createRoot(container);

    await act(async () => {
      root.render(
        createElement(
          GuardedAiStreamProvider,
          { client },
          createElement(StreamWidget),
        ),
      );
    });

    expect(container.textContent).toBe('idle');

    await act(async () => {
      await snapshot!.start({
        messages: [{ role: 'user', content: 'Email me at dev@example.com' }],
        jsonMode: true,
      });
    });

    expect(snapshot?.isStreaming).toBe(false);
    expect(snapshot?.json).toEqual({ summary: 'Ready' });
    expect(snapshot?.jsonComplete).toBe(true);
    expect(snapshot?.redactionsCount).toBe(1);
    expect(snapshot?.telemetry?.errorKind).toBeNull();
    expect(container.textContent).toBe('Ready');

    await act(async () => {
      root.unmount();
    });
  });

  it('aborts in-flight stream when component unmounts', async () => {
    const encoder = new TextEncoder();
    let aborted = false;

    const client = createAiStreamClient({
      endpoint: 'https://api.example.test/react-abort',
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

    let snapshot: UseGuardedAiStreamState | undefined;
    function Harness() {
      snapshot = useGuardedAiStream({ client });
      return createElement('div', null, snapshot.text);
    }

    const container = document.createElement('div');
    const root = createRoot(container);

    await act(async () => {
      root.render(createElement(Harness));
    });

    let pendingPromise: Promise<unknown> | undefined;
    await act(async () => {
      pendingPromise = snapshot!.start({ prompt: 'Hello' });
      await new Promise((r) => setTimeout(r, 10));
    });

    await act(async () => {
      root.unmount();
    });

    await pendingPromise;
    expect(aborted).toBe(true);
  });
});
