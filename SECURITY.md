# Security Policy

## Supported Versions

Security fixes are provided for the latest minor release on the `0.1.x` line:

| Version | Supported |
| :--- | :--- |
| `0.1.x` | Yes |
| `< 0.1.0` | No |

## Scope

`@adamblansett/ai-stream-guard` implements client-side and route-handler guardrails for LLM streaming applications, including:

- Outbound prompt PII and secret detection/redaction/blocking (`redactPromptSecrets`, `guardPromptEgress`, `createCustomRedactionRule`)
- Chunk-boundary-safe SSE parsing (`parseSseStream`)
- Inter-chunk stall timeouts (`stallTimeoutMs`) and mid-stream output token budget caps (`maxOutputTokens`)

> **Defense-in-Depth Note:** Pattern-based prompt redaction reduces accidental secret/PII leakage, but should always be paired with server-side secret management, least-privilege credentials, and domain-specific custom rules (`createCustomRedactionRule`).

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues.

Instead, please report them privately using GitHub Security Advisories on [`adamblansett/ai-stream-guard`](https://github.com/adamblansett/ai-stream-guard/security/advisories/new) (or by contacting the maintainer directly if advisories are unavailable).

Please include:

- A clear description of the vulnerability and potential impact
- Minimal reproduction steps or a failing test case (with synthetic/dummy secrets only)
- Any suggested remediation or affected versions

You can expect an initial acknowledgment within 72 hours and coordinated disclosure once a patch is verified.
