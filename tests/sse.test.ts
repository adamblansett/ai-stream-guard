import { describe, expect, it } from 'vitest';
import { parseSseStream, type SseEvent } from '../src/index.js';

function streamFromChunks(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
}

describe('Chunk-boundary-safe SSE parser', () => {
  it('reassembles frames split across arbitrary byte boundaries including multi-byte UTF-8 and CRLF', async () => {
    const payload =
      ': keep-alive\r\n' +
      'id: evt-1\r\n' +
      'event: token\r\n' +
      'data: {"text":"héllo"}\r\n' +
      '\r\n' +
      'id: evt-2\r\n' +
      'data: line one\r\n' +
      'data: line two\r\n' +
      '\r\n' +
      'data: [DONE]\r\n\r\n';

    const bytes = new TextEncoder().encode(payload);
    // Split every 3 bytes to cut mid-CRLF and mid-UTF-8 characters
    const chunks: Uint8Array[] = [];
    for (let i = 0; i < bytes.length; i += 3) {
      chunks.push(bytes.subarray(i, i + 3));
    }

    const events: SseEvent[] = [];
    for await (const ev of parseSseStream(streamFromChunks(chunks))) {
      events.push(ev);
    }

    expect(events).toHaveLength(3);
    expect(events[0]).toEqual({
      event: 'token',
      data: '{"text":"héllo"}',
      id: 'evt-1',
      isDone: false,
    });
    expect(events[1]).toEqual({
      event: 'message',
      data: 'line one\nline two',
      id: 'evt-2',
      isDone: false,
    });
    expect(events[2]).toEqual({
      event: 'message',
      data: '[DONE]',
      id: 'evt-2',
      isDone: true,
    });
  });

  it('stops on [DONE] and omits done event when emitDone is false', async () => {
    const encoder = new TextEncoder();
    const stream = streamFromChunks([
      encoder.encode('data: first\n\ndata: [DONE]\n\ndata: after-done\n\n'),
    ]);

    const events: SseEvent[] = [];
    for await (const ev of parseSseStream(stream, { emitDone: false })) {
      events.push(ev);
    }

    expect(events).toHaveLength(1);
    expect(events[0]?.data).toBe('first');
  });

  it('flushes a trailing SSE event at EOF without a final blank line and handles retry field', async () => {
    const encoder = new TextEncoder();
    const stream = streamFromChunks([
      encoder.encode('retry: 2500\nevent: delta\ndata: final-chunk'),
    ]);

    const events: SseEvent[] = [];
    for await (const ev of parseSseStream(stream)) {
      events.push(ev);
    }

    expect(events).toEqual([
      {
        event: 'delta',
        data: 'final-chunk',
        retry: 2500,
        isDone: false,
      },
    ]);
  });
});
