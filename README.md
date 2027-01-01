# `@adamblansett/ai-stream-guard`

Zero-dependency LLM streaming guard: outbound prompt PII/secret redaction and blocking, chunk-boundary-safe SSE parsing, incremental JSON repair, inter-chunk stall timeout recovery, telemetry, and adapters for Vanilla TypeScript, React, Next.js App Router, Vue 3, and Angular.

> **Important AI Egress Disclaimer (No Guarantee of Complete Redaction):**
> `ai-stream-guard` is an automated LLM streaming and egress-redaction utility provided **"as is"**, without warranty of any kind, under the MIT License. Pattern-based redaction and blocking **do not guarantee complete PII/secret detection, regulatory compliance, or production readiness**; validate egress controls and provider DPAs independently before processing sensitive data.
> **AI & Automated Output Notice:** AI models and automated tools can make mistakes—outputs may be inaccurate, incomplete, outdated, or hallucinated and do not constitute financial, investment, accounting, tax, legal, or other professional advice. Always verify results independently with a qualified professional before acting or relying on them.
> **No Liability (Use at Your Own Risk):** Neither the author nor any contributors shall be held liable for any direct, indirect, incidental, consequential, financial, or other damages, losses, penalties, or decisions arising from the use of or reliance on this software or its outputs.

---

## Features

- **Zero runtime dependencies** (`dependencies: {}`) — optional peer adapters for `react`, `next`, `vue`, and `@angular/core`.
- **Prompt Egress Guard (`redact` & `block` modes):** Detects and redacts/blocks emails, US SSNs, Luhn-validated credit cards, AWS keys (`AKIA...`), OpenAI keys (`sk-...`), Anthropic keys (`sk-ant-...`), Stripe keys (`sk_live_...`), GitHub tokens (`ghp_...`), Bearer JWTs, PEM private keys, and domain-specific rules via `createCustomRedactionRule` before outbound `fetch`.
- **Chunk-Boundary-Safe SSE Parser & Provider Extractors:** Handles UTF-8 multi-byte splits, `\r\n`/`\r`/`\n` line endings, multi-line `data:` blocks, `event:`/`id:`/`retry:` fields, `[DONE]`, and provider-aware delta extractors (`extractOpenAiDelta`, `extractAnthropicDelta`, `autoExtractDelta`).
- **Incremental JSON Repair (`IncrementalJsonParser`):** Safely closes unclosed braces, brackets, and strings on partial streaming JSON chunks so UIs render partial structured fields without `JSON.parse` crashes.
- **Stream Resilience, Token Circuit Breaker & Telemetry:** `AbortController` cancellation, inter-chunk stall timeout recovery (`stallTimeoutMs`), mid-stream `maxOutputTokens` circuit breaker (`abortedByBudget` / `budget_exceeded`), pre-first-token retry, and structured `StreamTelemetryEvent` (`ttftMs`, `totalDurationMs`, `inputTokensEst`, `outputTokensEst`, `estimatedCostUsd`, `redactionsCount`, `aborted`, `abortedByBudget`, `errorKind`).

---

## Installation

```bash
npm install @adamblansett/ai-stream-guard
```

---

## 60-Second Quickstart & Side-by-Side Examples

### 1. Vanilla TypeScript (Custom Redaction, Provider Extractors & Budget Cap)

```ts
import {
  autoExtractDelta,
  createAiStreamClient,
  createCustomRedactionRule,
} from '@adamblansett/ai-stream-guard';

const employeeIdRule = createCustomRedactionRule({
  name: 'employee_id',
  pattern: /\bEMP-\d{4,8}\b/,
  replacement: '[REDACTED:EMP_ID]',
});

const client = createAiStreamClient({
  endpoint: '/api/chat',
  model: 'gpt-4o-mini',
  egressMode: 'redact',
  egressOptions: { customRules: [employeeIdRule] },
  stallTimeoutMs: 10_000,
  maxOutputTokens: 2048,
  extractText: (ev) => autoExtractDelta(ev.data, ev.event) ?? '',
  onTelemetry: (ev) =>
    console.log('TTFT:', ev.ttftMs, 'Budget abort:', ev.abortedByBudget, 'Cost:', ev.estimatedCostUsd),
});

const result = await client.stream<{ summary: string }>({
  messages: [{ role: 'user', content: 'Summarize ticket EMP-48291 for alice@example.com' }],
  jsonMode: true,
  onJson: (partial) => console.log('Partial JSON:', partial.value),
});
```

See [examples/guarded-stream.ts](./examples/guarded-stream.ts) for a full runnable example covering `extractOpenAiDelta`, `extractAnthropicDelta`, `createCustomRedactionRule`, and `maxOutputTokens`.

### 2. React

```tsx
import { useGuardedAiStream } from '@adamblansett/ai-stream-guard/react';

export function AssistantPanel() {
  const { text, json, isStreaming, error, redactionsCount, start, stop } =
    useGuardedAiStream<{ summary: string }>({ endpoint: '/api/chat', jsonMode: true });

  return (
    <div>
      <button onClick={() => start({ prompt: 'Summarize report' })} disabled={isStreaming}>
        Run
      </button>
      <button onClick={stop} disabled={!isStreaming}>Stop</button>
      {redactionsCount > 0 && <small>Redacted {redactionsCount} secret(s)</small>}
      {error && <p>Error: {error.kind}</p>}
      <pre>{json?.summary ?? text}</pre>
    </div>
  );
}
```

### 3. Next.js App Router (`app/api/chat/route.ts`)

```ts
import { createGuardedStreamRoute } from '@adamblansett/ai-stream-guard/next';

export const POST = createGuardedStreamRoute({
  egressMode: 'block',
  stallTimeoutMs: 15_000,
  async handler({ messages, signal }) {
    const upstream = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ model: 'gpt-4o-mini', messages, stream: true }),
      signal,
    });
    return upstream;
  },
});
```

### 4. Vue 3 (Composition API)

```ts
import { useGuardedAiStream } from '@adamblansett/ai-stream-guard/vue';

const { text, json, isStreaming, start, stop } = useGuardedAiStream<{ answer: string }>({
  endpoint: '/api/chat',
  jsonMode: true,
});
// Automatically aborts in-flight stream onScopeDispose
```

### 5. Angular (Signals)

```ts
import { Component } from '@angular/core';
import { createGuardedAiStreamSignal } from '@adamblansett/ai-stream-guard/angular';

@Component({ selector: 'app-chat', template: '{{ stream.text() }}' })
export class ChatComponent {
  readonly stream = createGuardedAiStreamSignal<{ answer: string }>({
    endpoint: '/api/chat',
    jsonMode: true,
  });
}
```

---

## Subpath Exports

| Import Path | Exports |
| :--- | :--- |
| `@adamblansett/ai-stream-guard` | `createAiStreamClient`, `redactPromptSecrets`, `guardPromptEgress`, `createCustomRedactionRule`, `isValidLuhn`, `parseSseStream`, `extractOpenAiDelta`, `extractAnthropicDelta`, `autoExtractDelta`, `IncrementalJsonParser`, `repairPartialJson`, `wrapStreamWithStallGuard`, telemetry & error types |
| `@adamblansett/ai-stream-guard/react` | `useGuardedAiStream`, `GuardedAiStreamProvider` |
| `@adamblansett/ai-stream-guard/next` | `createGuardedStreamRoute` |
| `@adamblansett/ai-stream-guard/vue` | `useGuardedAiStream` |
| `@adamblansett/ai-stream-guard/angular` | `createGuardedAiStreamSignal` |

---

## Companion Tools

- [`llm-eval-toolkit`](https://github.com/adamblansett/llm-eval-toolkit) — Deterministic offline & CI evaluation harnesses for LLM prompts, structured outputs, and regression gates.
- [`ai-app-production-auditor`](https://github.com/adamblansett/ai-app-production-auditor) — Automated production-readiness auditing for AI applications (egress security, streaming reliability, observability, and cost guardrails).

---

## License

MIT © 2026 [Adam Blansett](https://github.com/adamblansett)
