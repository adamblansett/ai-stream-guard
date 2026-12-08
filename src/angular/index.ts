import {
  DestroyRef,
  computed,
  inject,
  signal,
  type Signal,
} from '@angular/core';
import {
  createAiStreamClient,
  type AiStreamClient,
  type AiStreamClientOptions,
  type StreamGuardError,
  type StreamRequestOptions,
  type StreamResult,
} from '../core/client.js';
import type { SecretFinding } from '../core/egress.js';
import type { StreamTelemetryEvent } from '../core/telemetry.js';

export interface CreateGuardedAiStreamSignalOptions<TJson = unknown>
  extends AiStreamClientOptions {
  readonly client?: AiStreamClient;
  readonly defaultRequest?: Partial<StreamRequestOptions<TJson>>;
}

export interface GuardedAiStreamSignalResource<TJson = unknown> {
  readonly text: Signal<string>;
  readonly json: Signal<TJson | undefined>;
  readonly jsonComplete: Signal<boolean>;
  readonly isStreaming: Signal<boolean>;
  readonly error: Signal<StreamGuardError | null>;
  readonly telemetry: Signal<StreamTelemetryEvent | null>;
  readonly findings: Signal<readonly SecretFinding[]>;
  readonly redactionsCount: Signal<number>;
  readonly hasError: Signal<boolean>;
  readonly isDone: Signal<boolean>;
  readonly start: (
    request: StreamRequestOptions<TJson>,
  ) => Promise<StreamResult<TJson>>;
  readonly stop: () => void;
  readonly reset: () => void;
}

/**
 * Creates Angular Signals + computed state wrapping `createAiStreamClient`.
 * When invoked within an Angular injection context, automatically aborts
 * active streams when `DestroyRef` triggers.
 */
export function createGuardedAiStreamSignal<TJson = unknown>(
  options: CreateGuardedAiStreamSignalOptions<TJson> = {},
): GuardedAiStreamSignalResource<TJson> {
  const client = options.client ?? createAiStreamClient(options);

  const text = signal('');
  const json = signal<TJson | undefined>(undefined);
  const jsonComplete = signal(false);
  const isStreaming = signal(false);
  const error = signal<StreamGuardError | null>(null);
  const telemetry = signal<StreamTelemetryEvent | null>(null);
  const findings = signal<readonly SecretFinding[]>([]);
  const redactionsCount = signal(0);

  const hasError = computed(() => error() !== null);
  const isDone = computed(
    () => !isStreaming() && telemetry() !== null && error() === null,
  );

  let activeController: AbortController | null = null;
  let runId = 0;

  const stop = (): void => {
    activeController?.abort();
    activeController = null;
  };

  const reset = (): void => {
    runId += 1;
    stop();
    text.set('');
    json.set(undefined);
    jsonComplete.set(false);
    isStreaming.set(false);
    error.set(null);
    telemetry.set(null);
    findings.set([]);
    redactionsCount.set(0);
  };

  let destroyRef: DestroyRef | null = null;
  try {
    destroyRef = inject(DestroyRef, { optional: true });
  } catch {
    destroyRef = null;
  }

  destroyRef?.onDestroy(() => {
    runId += 1;
    stop();
  });

  const start = async (
    request: StreamRequestOptions<TJson>,
  ): Promise<StreamResult<TJson>> => {
    runId += 1;
    const currentRunId = runId;

    activeController?.abort();
    const controller = new AbortController();
    activeController = controller;

    const externalSignal = request.signal;
    const onExternalAbort = (): void => {
      controller.abort(externalSignal?.reason);
    };
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort(externalSignal.reason);
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    text.set('');
    json.set(undefined);
    jsonComplete.set(false);
    isStreaming.set(true);
    error.set(null);
    telemetry.set(null);
    findings.set([]);
    redactionsCount.set(0);

    try {
      const result = await client.stream<TJson>({
        ...options.defaultRequest,
        ...request,
        signal: controller.signal,
        onText: (fullText) => {
          if (runId === currentRunId) {
            text.set(fullText);
          }
          request.onText?.(fullText);
        },
        onJson: (jsonRes) => {
          if (runId === currentRunId) {
            json.set(jsonRes.value);
            jsonComplete.set(jsonRes.complete);
          }
          request.onJson?.(jsonRes);
        },
        onRedaction: (detected, count) => {
          if (runId === currentRunId) {
            findings.set(detected);
            redactionsCount.set(count);
          }
          request.onRedaction?.(detected, count);
        },
        onTelemetry: (event) => {
          if (runId === currentRunId) {
            telemetry.set(event);
          }
          request.onTelemetry?.(event);
        },
      });

      if (runId === currentRunId) {
        isStreaming.set(false);
        text.set(result.text);
        json.set(result.json);
        jsonComplete.set(result.jsonComplete);
        telemetry.set(result.telemetry);
        findings.set(result.findings);
        redactionsCount.set(result.redactionsCount);
        if (!result.ok) {
          error.set(result.error);
        }
      }

      return result;
    } finally {
      externalSignal?.removeEventListener('abort', onExternalAbort);
      if (activeController === controller) {
        activeController = null;
      }
    }
  };

  return {
    text: text.asReadonly(),
    json: json.asReadonly(),
    jsonComplete: jsonComplete.asReadonly(),
    isStreaming: isStreaming.asReadonly(),
    error: error.asReadonly(),
    telemetry: telemetry.asReadonly(),
    findings: findings.asReadonly(),
    redactionsCount: redactionsCount.asReadonly(),
    hasError,
    isDone,
    start,
    stop,
    reset,
  };
}
