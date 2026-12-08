# Contributing to `@adamblansett/ai-stream-guard`

Thank you for your interest in contributing to `@adamblansett/ai-stream-guard`!

## Prerequisites

- **Node.js** `>= 20.0.0`
- **npm** (comes with Node.js)

## Local Setup

```bash
git clone https://github.com/adamblansett/ai-stream-guard.git
cd ai-stream-guard
npm install
```

## Verification Workflow

Before opening a pull request, run the full verification suite:

```bash
npm run lint
npm run typecheck
npm run build
npm test
```

You can also inspect the publishable package contents locally with:

```bash
npm pack --dry-run
```

## Coding Standards

- **Zero runtime dependencies:** Keep `dependencies` in `package.json` empty (`{}`). Framework integrations belong in optional peer dependencies (`react`, `next`, `vue`, `@angular/core`) under their own subpath exports.
- **Strict TypeScript:** `strict: true` and `noUncheckedIndexedAccess: true` are enabled. Avoid `any` (`@typescript-eslint/no-explicit-any` is an error) and use inline `type` imports (`@typescript-eslint/consistent-type-imports`).
- **ESM relative imports:** Use `.js` extensions on relative imports inside `src/` and `tests/` (e.g., `import { ... } from './sse.js'`).
- **Tests:** Add Vitest unit tests under `tests/` covering edge cases, chunk boundaries, abort/cleanup paths, and error telemetry.

## Pull Requests

1. Create a focused branch from `main`.
2. Update documentation (`README.md` / `CHANGELOG.md`) when adding or changing public APIs.
3. Ensure `npm run lint`, `npm run typecheck`, `npm run build`, and `npm test` all pass with zero warnings or errors.
