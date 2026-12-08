import { describe, expect, it } from 'vitest';
import {
  PromptEgressBlockedError,
  guardPromptEgress,
  isValidLuhn,
  redactPromptSecrets,
} from '../src/index.js';

describe('Prompt egress secret and PII guard', () => {
  it('redacts emails, US SSNs, AWS keys, OpenAI, Anthropic, Stripe, GitHub, Bearer JWT, and PEM keys', () => {
    const pem = [
      '-----BEGIN PRIVATE KEY-----',
      'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7',
      '-----END PRIVATE KEY-----',
    ].join('\n');

    const input = [
      'Contact alice.smith@example.com or SSN 123-45-6789.',
      'AWS=AKIAIOSFODNN7EXAMPLE',
      'OAI=sk-test0123456789abcdefghij',
      'ANT=sk-ant-api03-test0123456789abcdef',
      'STR=sk_live_51TestKey0123456789abcd',
      'GH=ghp_0123456789abcdef0123456789abcdef',
      'Auth: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.signaturePart123',
      pem,
    ].join('\n');

    const res = redactPromptSecrets(input);

    expect(res.redactionsCount).toBe(9);
    expect(res.redactedText).not.toContain('alice.smith@example.com');
    expect(res.redactedText).not.toContain('123-45-6789');
    expect(res.redactedText).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(res.redactedText).not.toContain('sk-test0123456789abcdefghij');
    expect(res.redactedText).not.toContain('sk-ant-api03-test0123456789abcdef');
    expect(res.redactedText).not.toContain('sk_live_51TestKey0123456789abcd');
    expect(res.redactedText).not.toContain('ghp_0123456789abcdef0123456789abcdef');
    expect(res.redactedText).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(res.redactedText).not.toContain('BEGIN PRIVATE KEY');

    const categories = res.findings.map((f) => f.category);
    expect(categories).toContain('email');
    expect(categories).toContain('us_ssn');
    expect(categories).toContain('aws_access_key');
    expect(categories).toContain('openai_key');
    expect(categories).toContain('anthropic_key');
    expect(categories).toContain('stripe_key');
    expect(categories).toContain('github_token');
    expect(categories).toContain('bearer_jwt');
    expect(categories).toContain('pem_private_key');
  });

  it('validates credit card numbers with Luhn checksum and ignores non-Luhn digit sequences', () => {
    expect(isValidLuhn('4242-4242-4242-4242')).toBe(true);
    expect(isValidLuhn('4242-4242-4242-4243')).toBe(false);

    const text = 'Valid card 4242 4242 4242 4242 and order id 4242 4242 4242 4243.';
    const res = redactPromptSecrets(text);

    expect(res.redactionsCount).toBe(1);
    expect(res.findings[0]?.category).toBe('credit_card');
    expect(res.redactedText).toContain('[REDACTED:CREDIT_CARD]');
    expect(res.redactedText).toContain('4242 4242 4242 4243');
  });

  it('sanitizes multi-message and multimodal payloads in redact mode without mutating inputs', () => {
    const messages = [
      { role: 'system', content: 'You are helpful.' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Send receipt to bob@acme.io' },
          { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
        ],
      },
    ] as const;

    const result = guardPromptEgress(messages, 'redact');
    expect(result.allowed).toBe(true);
    expect(result.blocked).toBe(false);
    expect(result.redactionsCount).toBe(1);
    expect((result.messages[1]?.content as readonly { text?: string }[])[0]?.text).toBe(
      'Send receipt to [REDACTED:EMAIL]',
    );
    // Original object untouched
    expect((messages[1].content[0] as { text: string }).text).toBe(
      'Send receipt to bob@acme.io',
    );
  });

  it('blocks outbound messages in block mode and optionally throws PromptEgressBlockedError', () => {
    const messages = [
      { role: 'user', content: 'Here is my token ghp_0123456789abcdef0123456789abcdef' },
    ];

    const blocked = guardPromptEgress(messages, 'block');
    expect(blocked.allowed).toBe(false);
    expect(blocked.blocked).toBe(true);
    expect(blocked.findings).toHaveLength(1);
    expect(blocked.error).toBeInstanceOf(PromptEgressBlockedError);

    expect(() =>
      guardPromptEgress(messages, 'block', { throwOnBlock: true }),
    ).toThrow(PromptEgressBlockedError);
  });
});
