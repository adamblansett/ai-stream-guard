export type SecretCategory =
  | 'email'
  | 'us_ssn'
  | 'credit_card'
  | 'aws_access_key'
  | 'openai_key'
  | 'anthropic_key'
  | 'stripe_key'
  | 'github_token'
  | 'bearer_jwt'
  | 'pem_private_key'
  | 'custom';

export type EgressGuardMode = 'redact' | 'block';

export interface SecretFinding {
  readonly category: SecretCategory;
  readonly ruleName: string;
  readonly start: number;
  readonly end: number;
  readonly length: number;
  readonly preview: string;
  readonly replacement: string;
  readonly messageIndex?: number;
}

export interface CustomSecretRule {
  readonly name: string;
  readonly pattern: RegExp;
  readonly category?: SecretCategory;
  readonly replacement?: string;
  readonly validate?: (match: string) => boolean;
}

export interface CreateCustomRedactionRuleOptions {
  readonly name: string;
  readonly pattern: RegExp;
  readonly replacement?: string;
  readonly category?: SecretCategory;
  readonly validate?: (match: string) => boolean;
}

export interface RedactOptions {
  readonly enabledCategories?: readonly SecretCategory[];
  readonly disabledCategories?: readonly SecretCategory[];
  readonly replacement?: string | ((category: SecretCategory, ruleName: string) => string);
  readonly customRules?: readonly CustomSecretRule[];
}

export interface RedactionResult {
  readonly redactedText: string;
  readonly findings: readonly SecretFinding[];
  readonly redactionsCount: number;
}

export interface EgressContentPart {
  readonly type: string;
  readonly text?: string;
  readonly [key: string]: unknown;
}

export interface EgressMessage {
  readonly role: string;
  readonly content: string | readonly EgressContentPart[];
  readonly [key: string]: unknown;
}

export interface GuardEgressOptions extends RedactOptions {
  readonly throwOnBlock?: boolean;
}

export class PromptEgressBlockedError extends Error {
  readonly code = 'PROMPT_EGRESS_BLOCKED' as const;
  readonly findings: readonly SecretFinding[];

  constructor(findings: readonly SecretFinding[], message?: string) {
    const categories = Array.from(new Set(findings.map((f) => f.category))).join(', ');
    super(
      message ??
        `Prompt egress blocked: detected ${findings.length} sensitive item(s) (${categories}).`,
    );
    this.name = 'PromptEgressBlockedError';
    this.findings = findings;
  }
}

export interface GuardEgressResult<T extends EgressMessage> {
  readonly allowed: boolean;
  readonly blocked: boolean;
  readonly mode: EgressGuardMode;
  readonly messages: T[];
  readonly findings: readonly SecretFinding[];
  readonly redactionsCount: number;
  readonly error?: PromptEgressBlockedError;
}

interface InternalRule {
  readonly category: SecretCategory;
  readonly ruleName: string;
  readonly pattern: RegExp;
  readonly priority: number;
  readonly validate?: (match: string) => boolean;
  readonly customReplacement?: string;
}

interface CandidateMatch {
  readonly category: SecretCategory;
  readonly ruleName: string;
  readonly start: number;
  readonly end: number;
  readonly raw: string;
  readonly priority: number;
  readonly customReplacement?: string;
}

/**
 * Validates a sequence of digits (or formatted card string) with the Luhn checksum.
 */
export function isValidLuhn(input: string): boolean {
  const digits = input.replace(/\D/g, '');
  if (digits.length < 13 || digits.length > 19) {
    return false;
  }
  if (/^(\d)\1+$/.test(digits)) {
    return false;
  }

  let sum = 0;
  let shouldDouble = false;

  for (let i = digits.length - 1; i >= 0; i--) {
    const ch = digits.charCodeAt(i);
    if (ch < 48 || ch > 57) {
      return false;
    }
    let digit = ch - 48;
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) {
        digit -= 9;
      }
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }

  return sum % 10 === 0;
}

const BUILT_IN_RULES: readonly InternalRule[] = [
  {
    category: 'pem_private_key',
    ruleName: 'pem_private_key',
    pattern:
      /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|$)/g,
    priority: 100,
  },
  {
    category: 'anthropic_key',
    ruleName: 'anthropic_key',
    pattern: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g,
    priority: 95,
  },
  {
    category: 'stripe_key',
    ruleName: 'stripe_key',
    pattern: /\bsk_live_[A-Za-z0-9]{16,}\b/g,
    priority: 95,
  },
  {
    category: 'openai_key',
    ruleName: 'openai_key',
    pattern: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}\b/g,
    priority: 90,
  },
  {
    category: 'aws_access_key',
    ruleName: 'aws_access_key',
    pattern: /\bAKIA[0-9A-Z]{16}\b/g,
    priority: 90,
  },
  {
    category: 'github_token',
    ruleName: 'github_token',
    pattern: /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    priority: 90,
  },
  {
    category: 'bearer_jwt',
    ruleName: 'bearer_jwt',
    pattern: /\b[Bb]earer\s+eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,
    priority: 85,
  },
  {
    category: 'credit_card',
    ruleName: 'credit_card',
    pattern: /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g,
    priority: 80,
    validate: (match) => isValidLuhn(match),
  },
  {
    category: 'us_ssn',
    ruleName: 'us_ssn',
    pattern: /\b(?!000|666|9\d{2})\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/g,
    priority: 75,
  },
  {
    category: 'email',
    ruleName: 'email',
    pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    priority: 70,
  },
];

function createGlobalRegex(pattern: RegExp): RegExp {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  return new RegExp(pattern.source, flags);
}

/**
 * Creates a validated custom redaction rule for domain-specific secrets or PII
 * (such as internal employee IDs or medical record numbers).
 */
export function createCustomRedactionRule(
  options: CreateCustomRedactionRuleOptions,
): CustomSecretRule {
  const trimmedName = options.name.trim();
  if (trimmedName.length === 0) {
    throw new Error('Custom redaction rule name must be a non-empty string.');
  }
  if (!(options.pattern instanceof RegExp)) {
    throw new TypeError('Custom redaction rule pattern must be a RegExp.');
  }

  return {
    name: trimmedName,
    pattern: createGlobalRegex(options.pattern),
    category: options.category ?? 'custom',
    ...(options.replacement !== undefined ? { replacement: options.replacement } : {}),
    ...(options.validate !== undefined ? { validate: options.validate } : {}),
  };
}

function maskPreview(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length <= 6) {
    return '***';
  }
  return `${trimmed.slice(0, 3)}***${trimmed.slice(-2)}`;
}

function resolveReplacement(
  category: SecretCategory,
  ruleName: string,
  customReplacement: string | undefined,
  options?: RedactOptions,
): string {
  if (customReplacement !== undefined) {
    return customReplacement;
  }
  if (typeof options?.replacement === 'function') {
    return options.replacement(category, ruleName);
  }
  if (typeof options?.replacement === 'string') {
    return options.replacement;
  }
  return `[REDACTED:${category.toUpperCase()}]`;
}

function isCategoryActive(category: SecretCategory, options?: RedactOptions): boolean {
  if (options?.enabledCategories && !options.enabledCategories.includes(category)) {
    return false;
  }
  if (options?.disabledCategories && options.disabledCategories.includes(category)) {
    return false;
  }
  return true;
}

/**
 * Scans and redacts secrets and PII from a text string.
 */
export function redactPromptSecrets(
  text: string,
  options?: RedactOptions,
): RedactionResult {
  if (text.length === 0) {
    return { redactedText: '', findings: [], redactionsCount: 0 };
  }

  const rules: InternalRule[] = [...BUILT_IN_RULES];
  if (options?.customRules) {
    for (const custom of options.customRules) {
      rules.push({
        category: custom.category ?? 'custom',
        ruleName: custom.name,
        pattern: custom.pattern,
        priority: 92,
        validate: custom.validate,
        customReplacement: custom.replacement,
      });
    }
  }

  const candidates: CandidateMatch[] = [];

  for (const rule of rules) {
    if (!isCategoryActive(rule.category, options)) {
      continue;
    }
    const regex = createGlobalRegex(rule.pattern);
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      const raw = match[0];
      if (raw.length === 0) {
        regex.lastIndex += 1;
        continue;
      }
      if (rule.validate && !rule.validate(raw)) {
        continue;
      }
      candidates.push({
        category: rule.category,
        ruleName: rule.ruleName,
        start: match.index,
        end: match.index + raw.length,
        raw,
        priority: rule.priority,
        customReplacement: rule.customReplacement,
      });
    }
  }

  if (candidates.length === 0) {
    return { redactedText: text, findings: [], redactionsCount: 0 };
  }

  candidates.sort((a, b) => {
    if (a.start !== b.start) {
      return a.start - b.start;
    }
    if (a.priority !== b.priority) {
      return b.priority - a.priority;
    }
    return b.end - a.end;
  });

  const accepted: CandidateMatch[] = [];
  let cursor = 0;
  for (const candidate of candidates) {
    if (candidate.start < cursor) {
      continue;
    }
    accepted.push(candidate);
    cursor = candidate.end;
  }

  let output = '';
  let lastIndex = 0;
  const findings: SecretFinding[] = [];

  for (const item of accepted) {
    output += text.slice(lastIndex, item.start);
    const replacement = resolveReplacement(
      item.category,
      item.ruleName,
      item.customReplacement,
      options,
    );
    output += replacement;
    lastIndex = item.end;
    findings.push({
      category: item.category,
      ruleName: item.ruleName,
      start: item.start,
      end: item.end,
      length: item.raw.length,
      preview: maskPreview(item.raw),
      replacement,
    });
  }

  output += text.slice(lastIndex);

  return {
    redactedText: output,
    findings,
    redactionsCount: findings.length,
  };
}

/**
 * Guards an array of chat/prompt messages before outbound transmission.
 * In `'redact'` mode, secrets/PII are replaced in a cloned message array.
 * In `'block'` mode, any detected secret/PII marks the payload as blocked (and optionally throws).
 */
export function guardPromptEgress<T extends EgressMessage>(
  messages: readonly T[],
  mode: EgressGuardMode,
  options?: GuardEgressOptions,
): GuardEgressResult<T> {
  const allFindings: SecretFinding[] = [];
  const sanitizedMessages: T[] = [];

  for (let msgIdx = 0; msgIdx < messages.length; msgIdx++) {
    const message = messages[msgIdx];
    if (!message) {
      continue;
    }

    if (typeof message.content === 'string') {
      const result = redactPromptSecrets(message.content, options);
      for (const finding of result.findings) {
        allFindings.push({ ...finding, messageIndex: msgIdx });
      }
      if (mode === 'redact' && result.redactionsCount > 0) {
        sanitizedMessages.push({
          ...message,
          content: result.redactedText,
        });
      } else {
        sanitizedMessages.push({ ...message });
      }
      continue;
    }

    if (Array.isArray(message.content)) {
      let partChanged = false;
      const sanitizedParts: EgressContentPart[] = message.content.map((part) => {
        if (typeof part.text === 'string') {
          const result = redactPromptSecrets(part.text, options);
          for (const finding of result.findings) {
            allFindings.push({ ...finding, messageIndex: msgIdx });
          }
          if (mode === 'redact' && result.redactionsCount > 0) {
            partChanged = true;
            return { ...part, text: result.redactedText };
          }
        }
        return { ...part };
      });

      if (mode === 'redact' && partChanged) {
        sanitizedMessages.push({
          ...message,
          content: sanitizedParts,
        });
      } else {
        sanitizedMessages.push({ ...message });
      }
      continue;
    }

    sanitizedMessages.push({ ...message });
  }

  if (mode === 'block' && allFindings.length > 0) {
    const error = new PromptEgressBlockedError(allFindings);
    if (options?.throwOnBlock) {
      throw error;
    }
    return {
      allowed: false,
      blocked: true,
      mode,
      messages: messages.map((m) => ({ ...m })),
      findings: allFindings,
      redactionsCount: 0,
      error,
    };
  }

  return {
    allowed: true,
    blocked: false,
    mode,
    messages: sanitizedMessages,
    findings: allFindings,
    redactionsCount: mode === 'redact' ? allFindings.length : 0,
  };
}
