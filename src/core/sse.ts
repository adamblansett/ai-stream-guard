export interface SseEvent {
  readonly event: string;
  readonly data: string;
  readonly id?: string;
  readonly retry?: number;
  readonly isDone: boolean;
}

export interface ParseSseOptions {
  /** Emit the `[DONE]` sentinel frame before stopping. Defaults to `true`. */
  readonly emitDone?: boolean;
  /** Stop reading once `[DONE]` is received. Defaults to `true`. */
  readonly stopOnDone?: boolean;
  /** Optional abort signal to cancel stream reading cleanly. */
  readonly signal?: AbortSignal;
}

/**
 * Chunk-boundary-safe Server-Sent Events (SSE) parser.
 * Handles arbitrary UTF-8 chunk splits, `\r\n`/`\r`/`\n` line endings,
 * multi-line `data:` payloads, `event:`/`id:`/`retry:` fields, and `[DONE]`.
 */
export async function* parseSseStream(
  readableStream: ReadableStream<Uint8Array>,
  options?: ParseSseOptions,
): AsyncGenerator<SseEvent, void, undefined> {
  const emitDone = options?.emitDone ?? true;
  const stopOnDone = options?.stopOnDone ?? true;
  const signal = options?.signal;

  const reader = readableStream.getReader();
  const decoder = new TextDecoder('utf-8');

  let lineBuffer = '';
  let isFirstChunk = true;
  let pendingCr = false;

  let eventName = '';
  let dataLines: string[] = [];
  let lastEventId: string | undefined;
  let retryMs: number | undefined;

  const dispatchEvent = (): SseEvent | null => {
    if (dataLines.length === 0) {
      eventName = '';
      retryMs = undefined;
      return null;
    }

    const data = dataLines.join('\n');
    const event = eventName.length > 0 ? eventName : 'message';
    const isDone = data.trim() === '[DONE]';

    const frame: SseEvent = {
      event,
      data,
      isDone,
      ...(lastEventId !== undefined ? { id: lastEventId } : {}),
      ...(retryMs !== undefined ? { retry: retryMs } : {}),
    };

    eventName = '';
    dataLines = [];
    retryMs = undefined;

    return frame;
  };

  const processLine = (rawLine: string): SseEvent | null => {
    if (rawLine.length === 0) {
      return dispatchEvent();
    }

    if (rawLine.startsWith(':')) {
      return null;
    }

    const colonIdx = rawLine.indexOf(':');
    let field: string;
    let value: string;

    if (colonIdx === -1) {
      field = rawLine;
      value = '';
    } else {
      field = rawLine.slice(0, colonIdx);
      value = rawLine.slice(colonIdx + 1);
      if (value.startsWith(' ')) {
        value = value.slice(1);
      }
    }

    switch (field) {
      case 'event':
        eventName = value;
        break;
      case 'data':
        dataLines.push(value);
        break;
      case 'id':
        if (!value.includes('\0')) {
          lastEventId = value;
        }
        break;
      case 'retry':
        if (/^\d+$/.test(value)) {
          retryMs = Number.parseInt(value, 10);
        }
        break;
      default:
        break;
    }

    return null;
  };

  const extractLines = (textChunk: string): SseEvent[] => {
    const emitted: SseEvent[] = [];
    let start = 0;

    for (let i = 0; i < textChunk.length; i++) {
      const ch = textChunk[i];
      if (pendingCr) {
        pendingCr = false;
        if (ch === '\n') {
          start = i + 1;
          continue;
        }
      }

      if (ch === '\r') {
        lineBuffer += textChunk.slice(start, i);
        const frame = processLine(lineBuffer);
        lineBuffer = '';
        if (frame) {
          emitted.push(frame);
        }
        if (i + 1 < textChunk.length && textChunk[i + 1] === '\n') {
          i += 1;
        } else if (i + 1 === textChunk.length) {
          pendingCr = true;
        }
        start = i + 1;
      } else if (ch === '\n') {
        lineBuffer += textChunk.slice(start, i);
        const frame = processLine(lineBuffer);
        lineBuffer = '';
        if (frame) {
          emitted.push(frame);
        }
        start = i + 1;
      }
    }

    if (start < textChunk.length) {
      lineBuffer += textChunk.slice(start);
    }

    return emitted;
  };

  let completed = false;

  try {
    while (true) {
      if (signal?.aborted) {
        completed = true;
        await reader.cancel(signal.reason).catch(() => undefined);
        return;
      }

      const { done, value } = await reader.read();
      if (done) {
        break;
      }

      let decoded = decoder.decode(value, { stream: true });
      if (isFirstChunk) {
        isFirstChunk = false;
        if (decoded.startsWith('\uFEFF')) {
          decoded = decoded.slice(1);
        }
      }

      if (decoded.length === 0) {
        continue;
      }

      const frames = extractLines(decoded);
      for (const frame of frames) {
        if (frame.isDone) {
          if (emitDone) {
            yield frame;
          }
          if (stopOnDone) {
            completed = true;
            await reader.cancel().catch(() => undefined);
            return;
          }
        } else {
          yield frame;
        }
      }
    }

    const flushed = decoder.decode();
    if (flushed.length > 0) {
      const frames = extractLines(flushed);
      for (const frame of frames) {
        if (frame.isDone) {
          if (emitDone) {
            yield frame;
          }
          if (stopOnDone) {
            completed = true;
            return;
          }
        } else {
          yield frame;
        }
      }
    }

    if (lineBuffer.length > 0) {
      const frame = processLine(lineBuffer);
      lineBuffer = '';
      if (frame) {
        if (frame.isDone) {
          if (emitDone) {
            yield frame;
          }
          if (stopOnDone) {
            completed = true;
            return;
          }
        } else {
          yield frame;
        }
      }
    }

    const trailing = dispatchEvent();
    if (trailing) {
      if (trailing.isDone) {
        if (emitDone) {
          yield trailing;
        }
      } else {
        yield trailing;
      }
    }
    completed = true;
  } finally {
    if (!completed) {
      await reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
  }
}

function parseJsonRecord(trimmed: string): Record<string, unknown> | null {
  if (!trimmed.startsWith('{')) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Extracts text delta content from an OpenAI Chat Completions SSE `data` payload
 * (`choices[0].delta.content`). Returns `null` for `[DONE]`, non-OpenAI payloads,
 * or frames without string delta content.
 */
export function extractOpenAiDelta(data: string): string | null {
  const trimmed = data.trim();
  if (trimmed.length === 0 || trimmed === '[DONE]') {
    return null;
  }

  const record = parseJsonRecord(trimmed);
  if (!record) {
    return null;
  }

  const choices = record['choices'];
  if (!Array.isArray(choices) || choices.length === 0) {
    return null;
  }

  const first = choices[0];
  if (!first || typeof first !== 'object') {
    return null;
  }

  const delta = (first as Record<string, unknown>)['delta'];
  if (!delta || typeof delta !== 'object') {
    return null;
  }

  const content = (delta as Record<string, unknown>)['content'];
  return typeof content === 'string' ? content : null;
}

/**
 * Extracts text delta content from an Anthropic Messages SSE payload
 * (`content_block_delta` / `delta.text`). Returns `null` for non-delta events,
 * `[DONE]`, or invalid payloads.
 */
export function extractAnthropicDelta(data: string, event?: string): string | null {
  const trimmed = data.trim();
  if (trimmed.length === 0 || trimmed === '[DONE]') {
    return null;
  }

  if (
    event !== undefined &&
    event.length > 0 &&
    event !== 'message' &&
    event !== 'content_block_delta'
  ) {
    return null;
  }

  const record = parseJsonRecord(trimmed);
  if (!record) {
    return null;
  }

  const payloadType = record['type'];
  if (typeof payloadType === 'string' && payloadType !== 'content_block_delta') {
    return null;
  }

  const delta = record['delta'];
  if (!delta || typeof delta !== 'object') {
    return null;
  }

  const text = (delta as Record<string, unknown>)['text'];
  return typeof text === 'string' ? text : null;
}

/**
 * Extracts a text delta from OpenAI, Anthropic, generic JSON delta/text payloads,
 * or plain-text SSE payloads. Returns `null` for `[DONE]`, empty payloads, or
 * structured control events without text.
 */
export function autoExtractDelta(data: string, event?: string): string | null {
  const trimmed = data.trim();
  if (trimmed.length === 0 || trimmed === '[DONE]') {
    return null;
  }

  const openAi = extractOpenAiDelta(data);
  if (openAi !== null) {
    return openAi;
  }

  const anthropic = extractAnthropicDelta(data, event);
  if (anthropic !== null) {
    return anthropic;
  }

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;

        if (Array.isArray(record['choices']) && record['choices'].length > 0) {
          const first = record['choices'][0];
          if (first && typeof first === 'object') {
            const firstText = (first as Record<string, unknown>)['text'];
            if (typeof firstText === 'string') {
              return firstText;
            }
          }
        }

        if (typeof record['delta'] === 'string') {
          return record['delta'];
        }
        if (typeof record['text'] === 'string') {
          return record['text'];
        }
        if (typeof record['content'] === 'string') {
          return record['content'];
        }
      }
      return null;
    } catch {
      return data;
    }
  }

  return data;
}
