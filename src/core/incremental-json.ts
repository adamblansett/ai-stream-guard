export interface IncrementalJsonOptions {
  /** Strip leading/trailing markdown code fences like ```json ... ```. Defaults to `true`. */
  readonly stripCodeFence?: boolean;
}

export interface IncrementalJsonResult<T = unknown> {
  readonly ok: boolean;
  readonly complete: boolean;
  readonly value: T | undefined;
  readonly rawText: string;
  readonly repairedJson: string | null;
}

interface ContainerFrame {
  readonly type: '{' | '[';
  /** Index in output buffer right after the last valid/committed element or opening delimiter. */
  lastSafeLen: number;
  /** True when inside `{...}` after a key string and expecting `:` or value. */
  expectingValue: boolean;
  /** True when a key has been read inside `{...}` and `:` has not been seen yet. */
  afterKeyNoColon: boolean;
  /** True when at least one element/property has been committed in this container. */
  hasEntries: boolean;
  /** Index in output buffer before an uncommitted key/comma started. */
  entryStartLen: number;
}

function stripMarkdownFence(input: string): string {
  const trimmed = input.trimStart();
  if (!trimmed.startsWith('```')) {
    return input;
  }

  const firstNewline = trimmed.indexOf('\n');
  if (firstNewline === -1) {
    return '';
  }

  let body = trimmed.slice(firstNewline + 1);
  const trimmedEnd = body.trimEnd();
  if (trimmedEnd.endsWith('```')) {
    const fenceIdx = trimmedEnd.lastIndexOf('```');
    body = trimmedEnd.slice(0, fenceIdx);
  }
  return body;
}

function isValidNumberPrefixComplete(numText: string): string | null {
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(numText)) {
    return numText;
  }
  // Handle trailing decimal point like `12.` -> `12`
  if (/^-?(?:0|[1-9]\d*)\.$/.test(numText)) {
    return numText.slice(0, -1);
  }
  return null;
}

/**
 * Repairs incomplete streaming JSON by closing unclosed strings, objects, and arrays,
 * and trimming dangling keys, colons, commas, or incomplete primitives.
 * Returns `null` if no JSON value has started yet.
 */
export function repairPartialJson(input: string, stripCodeFence = true): string | null {
  const source = (stripCodeFence ? stripMarkdownFence(input) : input).trimStart();
  if (source.length === 0) {
    return null;
  }

  const stack: ContainerFrame[] = [];
  let out = '';
  let i = 0;

  const currentFrame = (): ContainerFrame | undefined =>
    stack.length > 0 ? stack[stack.length - 1] : undefined;

  const markSafe = (): void => {
    const top = currentFrame();
    if (top) {
      top.lastSafeLen = out.length;
      top.expectingValue = false;
      top.afterKeyNoColon = false;
      top.hasEntries = true;
    }
  };

  while (i < source.length) {
    const ch = source[i];
    if (ch === undefined) {
      break;
    }

    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '{' || ch === '[') {
      const top = currentFrame();
      if (top && top.type === '{' && !top.expectingValue) {
        // Unexpected container where key expected; stop cleanly
        break;
      }
      out += ch;
      stack.push({
        type: ch,
        lastSafeLen: out.length,
        expectingValue: ch === '[',
        afterKeyNoColon: false,
        hasEntries: false,
        entryStartLen: out.length,
      });
      i += 1;
      continue;
    }

    if (ch === '}' || ch === ']') {
      const top = currentFrame();
      if (!top) {
        break;
      }
      const expectedClose = top.type === '{' ? '}' : ']';
      if (ch !== expectedClose) {
        break;
      }

      if (out.length > top.lastSafeLen) {
        out = out.slice(0, top.lastSafeLen);
      }
      out += ch;
      stack.pop();
      markSafe();
      i += 1;
      continue;
    }

    if (ch === ':') {
      const top = currentFrame();
      if (top && top.type === '{' && top.afterKeyNoColon) {
        top.afterKeyNoColon = false;
        top.expectingValue = true;
        out += ':';
        i += 1;
        continue;
      }
      break;
    }

    if (ch === ',') {
      const top = currentFrame();
      if (!top) {
        break;
      }
      top.lastSafeLen = out.length;
      out += ',';
      top.entryStartLen = out.length;
      top.expectingValue = top.type === '[';
      top.afterKeyNoColon = false;
      i += 1;
      continue;
    }

    if (ch === '"') {
      const top = currentFrame();
      const isObjectKey = Boolean(top && top.type === '{' && !top.expectingValue && !top.afterKeyNoColon);
      if (isObjectKey && top) {
        top.entryStartLen = top.hasEntries ? top.lastSafeLen : top.entryStartLen;
      }

      let strOut = '"';
      let j = i + 1;
      let closed = false;
      let escaped = false;

      while (j < source.length) {
        const sc = source[j];
        if (sc === undefined) {
          break;
        }
        if (escaped) {
          strOut += sc;
          escaped = false;
          j += 1;
          continue;
        }
        if (sc === '\\') {
          strOut += sc;
          escaped = true;
          j += 1;
          continue;
        }
        if (sc === '"') {
          strOut += '"';
          closed = true;
          j += 1;
          break;
        }
        // Escape raw control characters inside partial strings if any
        const code = sc.charCodeAt(0);
        if (code < 0x20) {
          if (sc === '\n') strOut += '\\n';
          else if (sc === '\r') strOut += '\\r';
          else if (sc === '\t') strOut += '\\t';
          else strOut += `\\u${code.toString(16).padStart(4, '0')}`;
        } else {
          strOut += sc;
        }
        j += 1;
      }

      if (!closed) {
        // Strip trailing incomplete escape (`\` or `\uXXX`)
        if (escaped && strOut.endsWith('\\')) {
          strOut = strOut.slice(0, -1);
        } else {
          const incompleteUnicode = /\\u[0-9a-fA-F]{0,3}$/.exec(strOut);
          if (incompleteUnicode) {
            strOut = strOut.slice(0, incompleteUnicode.index);
          }
        }
        strOut += '"';

        if (isObjectKey && top) {
          // Dangling incomplete key without colon/value: rewind to lastSafeLen
          out = out.slice(0, top.lastSafeLen);
        } else {
          out += strOut;
          markSafe();
        }
        i = source.length;
        break;
      }

      out += strOut;
      if (isObjectKey && top) {
        top.afterKeyNoColon = true;
      } else {
        markSafe();
      }
      i = j;
      continue;
    }

    // Numbers or literals (true, false, null)
    const tokenMatch = /^(?:-?(?:0|[1-9]\d*)(?:\.\d*)?(?:[eE][+-]?\d*)?|-\.?|[a-zA-Z]+)/.exec(
      source.slice(i),
    );
    if (!tokenMatch) {
      break;
    }

    const token = tokenMatch[0];
    const tokenEnd = i + token.length;
    const atEnd = tokenEnd >= source.length;

    if (token === 'true' || token === 'false' || token === 'null') {
      out += token;
      markSafe();
      i = tokenEnd;
      continue;
    }

    const validNum = isValidNumberPrefixComplete(token);
    if (validNum !== null && (atEnd || /[\s,}\]]/.test(source[tokenEnd] ?? ''))) {
      out += validNum;
      markSafe();
      i = tokenEnd;
      continue;
    }

    if (atEnd) {
      // Incomplete literal/number at EOF (e.g. `tr`, `-`, `1e+`): drop the incomplete entry
      const top = currentFrame();
      if (top) {
        out = out.slice(0, top.lastSafeLen);
      } else {
        return null;
      }
      i = source.length;
      break;
    }

    // Invalid token mid-stream
    break;
  }

  // Rewind any uncommitted trailing key/comma/colon in open containers and close them
  while (stack.length > 0) {
    const top = stack.pop();
    if (!top) {
      break;
    }
    if (out.length > top.lastSafeLen) {
      out = out.slice(0, top.lastSafeLen);
    }
    out += top.type === '{' ? '}' : ']';

    const parent = stack[stack.length - 1];
    if (parent) {
      parent.lastSafeLen = out.length;
      parent.expectingValue = false;
      parent.afterKeyNoColon = false;
      parent.hasEntries = true;
    }
  }

  const finalTrimmed = out.trim();
  return finalTrimmed.length > 0 ? finalTrimmed : null;
}

/**
 * Stateful incremental JSON parser for streaming LLM structured outputs.
 * Safely closes unclosed braces, brackets, and strings so UIs can render
 * partial structured fields without `JSON.parse` crashes.
 */
export class IncrementalJsonParser<T = Record<string, unknown>> {
  private buffer = '';
  private lastResult: IncrementalJsonResult<T> = {
    ok: false,
    complete: false,
    value: undefined,
    rawText: '',
    repairedJson: null,
  };
  private readonly stripCodeFence: boolean;

  constructor(options?: IncrementalJsonOptions) {
    this.stripCodeFence = options?.stripCodeFence ?? true;
  }

  /**
   * Appends a chunk to the internal buffer and returns the latest parse result.
   */
  feed(chunk: string): IncrementalJsonResult<T> {
    this.buffer += chunk;
    this.lastResult = this.parse(this.buffer);
    return this.lastResult;
  }

  /**
   * Statelessly parses (and repairs if needed) a complete or partial JSON string.
   */
  parse(text: string): IncrementalJsonResult<T> {
    const cleaned = (this.stripCodeFence ? stripMarkdownFence(text) : text).trim();
    if (cleaned.length > 0) {
      try {
        const parsed = JSON.parse(cleaned) as T;
        return {
          ok: true,
          complete: true,
          value: parsed,
          rawText: text,
          repairedJson: cleaned,
        };
      } catch {
        // Fall through to partial JSON repair
      }
    }

    const repaired = repairPartialJson(text, this.stripCodeFence);
    if (repaired === null) {
      return {
        ok: false,
        complete: false,
        value: undefined,
        rawText: text,
        repairedJson: null,
      };
    }

    try {
      const parsed = JSON.parse(repaired) as T;
      return {
        ok: true,
        complete: false,
        value: parsed,
        rawText: text,
        repairedJson: repaired,
      };
    } catch {
      return {
        ok: false,
        complete: false,
        value: undefined,
        rawText: text,
        repairedJson: repaired,
      };
    }
  }

  /** Returns the latest parsed value (or `undefined` if not yet parseable). */
  getValue(): T | undefined {
    return this.lastResult.value;
  }

  /** Returns the latest full parse result. */
  getResult(): IncrementalJsonResult<T> {
    return this.lastResult;
  }

  /** Returns true when the accumulated buffer is valid complete JSON without repair. */
  isComplete(): boolean {
    return this.lastResult.complete;
  }

  /** Returns the accumulated raw text buffer. */
  getRawText(): string {
    return this.buffer;
  }

  /** Resets the parser buffer and state. */
  reset(): void {
    this.buffer = '';
    this.lastResult = {
      ok: false,
      complete: false,
      value: undefined,
      rawText: '',
      repairedJson: null,
    };
  }
}
