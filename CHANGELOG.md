# Changelog

All notable changes to `@adamblansett/ai-stream-guard` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0] - 2026-12-29

### Added

- Added `.github/workflows/publish-npm.yml` for Node 24 npm release publishing with OIDC Trusted Publishing (`id-token: write`, `npm >= 11.5.1` check), SLSA `--provenance` attestations, idempotent version checks, and optional `NPM_TOKEN` fallback.

### Changed

- Bumped package version to `0.2.0`.

## [0.1.0] - 2026-12-08

### Added

- **Prompt Egress Guard (`src/core/egress.ts`)**:
  - `redactPromptSecrets` and `guardPromptEgress` supporting `'redact'` and `'block'` modes (with `PromptEgressBlockedError`).
  - Built-in detection for emails, US SSNs, Luhn-validated credit cards (`isValidLuhn`), AWS access keys, OpenAI keys, Anthropic keys, Stripe keys, GitHub tokens, Bearer JWTs, and PEM private keys.
  - `createCustomRedactionRule({ name, pattern, replacement })` helper for registering domain-specific redactors (such as employee IDs or MRNs) alongside built-in rules.
- **Chunk-Boundary-Safe SSE Parser & Provider Extractors (`src/core/sse.ts`)**:
  - `parseSseStream` handling arbitrary UTF-8 byte splits, `\r\n`/`\r`/`\n` line endings, multi-line `data:` blocks, `event:`/`id:`/`retry:` fields, and `[DONE]` termination.
  - Provider-aware delta extractors: `extractOpenAiDelta`, `extractAnthropicDelta`, and `autoExtractDelta`.
- **Incremental JSON Repair (`src/core/incremental-json.ts`)**:
  - `IncrementalJsonParser` and `repairPartialJson` for safely parsing incomplete streaming JSON payloads.
- **Guarded Streaming Client & Budget Circuit Breaker (`src/core/client.ts`, `src/core/telemetry.ts`)**:
  - `createAiStreamClient` with `AbortController` support, `wrapStreamWithStallGuard` (`stallTimeoutMs`), pre-first-token retry with exponential backoff, and structured `StreamTelemetryEvent` (`ttftMs`, `totalDurationMs`, `inputTokensEst`, `outputTokensEst`, `estimatedCostUsd`, `redactionsCount`, `aborted`, `abortedByBudget`, `errorKind`).
  - `maxOutputTokens` mid-stream circuit breaker on `createAiStreamClient` and `client.stream(...)` that aborts streams cleanly with `StreamGuardError('budget_exceeded')` and `telemetry.abortedByBudget: true`.
- **Framework Adapters**:
  - `@adamblansett/ai-stream-guard/react` (`useGuardedAiStream`, `GuardedAiStreamProvider`)
  - `@adamblansett/ai-stream-guard/next` (`createGuardedStreamRoute`)
  - `@adamblansett/ai-stream-guard/vue` (`useGuardedAiStream`)
  - `@adamblansett/ai-stream-guard/angular` (`createGuardedAiStreamSignal`)
- **Documentation & Examples**:
  - Added `examples/guarded-stream.ts`, `CONTRIBUTING.md`, `SECURITY.md`, and `CHANGELOG.md`.
