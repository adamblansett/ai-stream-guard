// @vitest-environment jsdom
import { createApp, defineComponent, h } from 'vue';
import { describe, expect, it } from 'vitest';
import { createAiStreamClient } from '../src/index.js';
import { useGuardedAiStream } from '../src/vue/index.js';

describe('Vue 3 adapter (useGuardedAiStream)', () => {
  it('updates reactive refs during streaming and parses incremental JSON', async () => {
    const encoder = new TextEncoder();
    const client = createAiStreamClient({
      endpoint: 'https://api.example.test/vue',
      fetch: async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                'data: {"choices":[{"delta":{"content":"{\\"city\\":\\"Aus"}}]}\n\n',
              ),
            );
            controller.enqueue(
              encoder.encode(
                'data: {"choices":[{"delta":{"content":"tin\\"}"}}]}\n\n',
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

    let streamState: ReturnType<typeof useGuardedAiStream<{ city: string }>> | undefined;

    const App = defineComponent({
      setup() {
        streamState = useGuardedAiStream<{ city: string }>({ client, jsonMode: true });
        return () => h('div', streamState?.json.value?.city ?? 'idle');
      },
    });

    const target = document.createElement('div');
    const app = createApp(App);
    app.mount(target);

    const res = await streamState!.start({
      messages: [{ role: 'user', content: 'User email user@vue.dev' }],
    });

    expect(res.ok).toBe(true);
    expect(streamState?.isStreaming.value).toBe(false);
    expect(streamState?.json.value).toEqual({ city: 'Austin' });
    expect(streamState?.jsonComplete.value).toBe(true);
    expect(streamState?.redactionsCount.value).toBe(1);

    app.unmount();
  });

  it('aborts active stream when Vue scope is disposed on unmount', async () => {
    const encoder = new TextEncoder();
    let aborted = false;

    const client = createAiStreamClient({
      endpoint: 'https://api.example.test/vue-abort',
      maxRetries: 0,
      fetch: async (_url, init) => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode('data: {"choices":[{"delta":{"content":"chunk"}}]}\n\n'),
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

    let streamState: ReturnType<typeof useGuardedAiStream> | undefined;
    const App = defineComponent({
      setup() {
        streamState = useGuardedAiStream({ client });
        return () => h('div', streamState?.text.value);
      },
    });

    const target = document.createElement('div');
    const app = createApp(App);
    app.mount(target);

    const pending = streamState!.start({ prompt: 'Hello' });
    await new Promise((r) => setTimeout(r, 10));
    app.unmount();

    const result = await pending;
    expect(aborted).toBe(true);
    expect(result.ok).toBe(false);
    expect(result.telemetry.aborted).toBe(true);
  });
});
