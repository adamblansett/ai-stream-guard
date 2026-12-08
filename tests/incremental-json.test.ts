import { describe, expect, it } from 'vitest';
import { IncrementalJsonParser } from '../src/index.js';

describe('IncrementalJsonParser', () => {
  it('closes unclosed strings, objects, and nested arrays on partial chunks', () => {
    const parser = new IncrementalJsonParser<{
      title: string;
      tags: string[];
      meta?: { score: number };
    }>();

    const r1 = parser.feed('{"title": "Hel');
    expect(r1.ok).toBe(true);
    expect(r1.complete).toBe(false);
    expect(r1.value).toEqual({ title: 'Hel' });

    const r2 = parser.feed('lo", "tags": ["alpha", "be');
    expect(r2.ok).toBe(true);
    expect(r2.complete).toBe(false);
    expect(r2.value).toEqual({ title: 'Hello', tags: ['alpha', 'be'] });

    const r3 = parser.feed('ta"], "meta": {"score": 9');
    expect(r3.ok).toBe(true);
    expect(r3.complete).toBe(false);
    expect(r3.value).toEqual({
      title: 'Hello',
      tags: ['alpha', 'beta'],
      meta: { score: 9 },
    });

    const r4 = parser.feed('5}}');
    expect(r4.ok).toBe(true);
    expect(r4.complete).toBe(true);
    expect(r4.value).toEqual({
      title: 'Hello',
      tags: ['alpha', 'beta'],
      meta: { score: 95 },
    });
  });

  it('safely handles dangling keys, colons, trailing commas, and trailing escapes without throwing', () => {
    const parser = new IncrementalJsonParser();

    expect(parser.parse('{"a": 1, "b"').value).toEqual({ a: 1 });
    expect(parser.parse('{"a": 1, "b": ').value).toEqual({ a: 1 });
    expect(parser.parse('{"a": 1, ').value).toEqual({ a: 1 });
    expect(parser.parse('{"a": "line\\').value).toEqual({ a: 'line' });
    expect(parser.parse('{"a": "uni\\u00').value).toEqual({ a: 'uni' });
    expect(parser.parse('{"n": 42.').value).toEqual({ n: 42 });
    expect(parser.parse('{"a": 1, "flag": tr').value).toEqual({ a: 1 });
  });

  it('strips markdown json code fences and supports reset()', () => {
    const parser = new IncrementalJsonParser<{ status: string }>();

    const r1 = parser.feed('```json\n{"status": "ru');
    expect(r1.ok).toBe(true);
    expect(r1.value).toEqual({ status: 'ru' });

    const r2 = parser.feed('nning"}\n```');
    expect(r2.ok).toBe(true);
    expect(r2.complete).toBe(true);
    expect(r2.value).toEqual({ status: 'running' });

    parser.reset();
    expect(parser.getValue()).toBeUndefined();
    expect(parser.isComplete()).toBe(false);
  });
});
