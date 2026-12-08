import { describe, expect, it } from 'vitest';
import {
  autoExtractDelta,
  extractAnthropicDelta,
  extractOpenAiDelta,
  parseSseStream,
  type SseEvent,
} from '../src/index.js';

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

  it('extractOpenAiDelta extracts choices[0].delta.content and ignores control/invalid frames', () => {
    expect(
      extractOpenAiDelta('{"choices":[{"index":0,"delta":{"content":"Hello"}}]}'),
    ).toBe('Hello');
    expect(
      extractOpenAiDelta('{"choices":[{"index":0,"delta":{"role":"assistant"}}]}'),
    ).toBeNull();
    expect(
      extractOpenAiDelta('{"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}'),
    ).toBeNull();
    expect(extractOpenAiDelta('[DONE]')).toBeNull();
    expect(extractOpenAiDelta('not-json')).toBeNull();
  });

  it('extractAnthropicDelta extracts content_block_delta text and ignores non-delta events', () => {
    const deltaPayload =
      '{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"World"}}';
    expect(extractAnthropicDelta(deltaPayload, 'content_block_delta')).toBe('World');
    expect(extractAnthropicDelta(deltaPayload)).toBe('World');

    expect(
      extractAnthropicDelta('{"type":"message_start","message":{"id":"msg_1"}}', 'message_start'),
    ).toBeNull();
    expect(
      extractAnthropicDelta('{"type":"content_block_delta","delta":{"type":"text_delta","text":"x"}}', 'ping'),
    ).toBeNull();
    expect(
      extractAnthropicDelta('{"type":"content_block_delta","delta":{"type":"input_json_delta","partial_json":"{}"}}', 'content_block_delta'),
    ).toBeNull();
    expect(extractAnthropicDelta('[DONE]')).toBeNull();
  });

  it('autoExtractDelta handles OpenAI, Anthropic, and plain text fallback cleanly', () => {
    expect(
      autoExtractDelta('{"choices":[{"delta":{"content":"OpenAI token"}}]}'),
    ).toBe('OpenAI token');
    expect(
      autoExtractDelta(
        '{"type":"content_block_delta","delta":{"type":"text_delta","text":"Claude token"}}',
        'content_block_delta',
      ),
    ).toBe('Claude token');
    expect(autoExtractDelta('plain text chunk')).toBe('plain text chunk');
  });

  it('autoExtractDelta returns null for [DONE] and control JSON frames, falling back on malformed JSON', () => {
    expect(autoExtractDelta('[DONE]')).toBeNull();
    expect(autoExtractDelta('   ')).toBeNull();
    expect(autoExtractDelta('{"type":"ping"}', 'ping')).toBeNull();
    expect(autoExtractDelta('{"choices":[{"delta":{},"finish_reason":"stop"}]}')).toBeNull();
    expect(autoExtractDelta('{malformed-json')).toBe('{malformed-json');
  });

  it('reconstructs an Anthropic SSE stream end-to-end with parseSseStream and extractAnthropicDelta', async () => {
    const encoder = new TextEncoder();
    const payload =
      'event: message_start\ndata: {"type":"message_start"}\n\n' +
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hi "}}\n\n' +
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"there!"}}\n\n' +
      'event: message_stop\ndata: {"type":"message_stop"}\n\n';

    let text = '';
    for await (const frame of parseSseStream(streamFromChunks([encoder.encode(payload)]))) {
      text += extractAnthropicDelta(frame.data, frame.event) ?? '';
    }

    expect(text).toBe('Hi there!');
  });
});
