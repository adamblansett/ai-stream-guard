import {
  getCurrentScope,
  onScopeDispose,
  readonly,
  ref,
  shallowRef,
  type DeepReadonly,
  type Ref,
} from 'vue';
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

export interface UseGuardedAiStreamOptions<TJson = unknown>
  extends AiStreamClientOptions {
  readonly client?: AiStreamClient;
  readonly defaultRequest?: Partial<StreamRequestOptions<TJson>>;
}

export interface UseGuardedAiStreamVueReturn<TJson = unknown> {
  readonly text: DeepReadonly<Ref<string>>;
  readonly json: DeepReadonly<Ref<TJson | undefined>>;
  readonly jsonComplete: DeepReadonly<Ref<boolean>>;
  readonly isStreaming: DeepReadonly<Ref<boolean>>;
  readonly error: DeepReadonly<Ref<StreamGuardError | null>>;
  readonly telemetry: DeepReadonly<Ref<StreamTelemetryEvent | null>>;
  readonly findings: DeepReadonly<Ref<readonly SecretFinding[]>>;
  readonly redactionsCount: DeepReadonly<Ref<number>>;
  readonly start: (
    request: StreamRequestOptions<TJson>,
  ) => Promise<StreamResult<TJson>>;
  readonly stop: () => void;
  readonly reset: () => void;
}

/**
 * Vue 3 composable wrapping `createAiStreamClient` with reactive refs
 * and automatic stream abort via `onScopeDispose`.
 */
export function useGuardedAiStream<TJson = unknown>(
  options: UseGuardedAiStreamOptions<TJson> = {},
): UseGuardedAiStreamVueReturn<TJson> {
  const client = options.client ?? createAiStreamClient(options);

  const text = ref('');
  const json = shallowRef<TJson | undefined>(undefined);
  const jsonComplete = ref(false);
  const isStreaming = ref(false);
  const error = shallowRef<StreamGuardError | null>(null);
  const telemetry = shallowRef<StreamTelemetryEvent | null>(null);
  const findings = shallowRef<readonly SecretFinding[]>([]);
  const redactionsCount = ref(0);

  let activeController: AbortController | null = null;
  let runId = 0;

  const stop = (): void => {
    activeController?.abort();
    activeController = null;
  };

  const reset = (): void => {
    runId += 1;
    stop();
    text.value = '';
    json.value = undefined;
    jsonComplete.value = false;
    isStreaming.value = false;
    error.value = null;
    telemetry.value = null;
    findings.value = [];
    redactionsCount.value = 0;
  };

  if (getCurrentScope()) {
    onScopeDispose(() => {
      runId += 1;
      stop();
    });
  }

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

    text.value = '';
    json.value = undefined;
    jsonComplete.value = false;
    isStreaming.value = true;
    error.value = null;
    telemetry.value = null;
    findings.value = [];
    redactionsCount.value = 0;

    try {
      const result = await client.stream<TJson>({
        ...options.defaultRequest,
        ...request,
        signal: controller.signal,
        onText: (fullText) => {
          if (runId === currentRunId) {
            text.value = fullText;
          }
          request.onText?.(fullText);
        },
        onJson: (jsonRes) => {
          if (runId === currentRunId) {
            json.value = jsonRes.value;
            jsonComplete.value = jsonRes.complete;
          }
          request.onJson?.(jsonRes);
        },
        onRedaction: (detected, count) => {
          if (runId === currentRunId) {
            findings.value = detected;
            redactionsCount.value = count;
          }
          request.onRedaction?.(detected, count);
        },
        onTelemetry: (event) => {
          if (runId === currentRunId) {
            telemetry.value = event;
          }
          request.onTelemetry?.(event);
        },
      });

      if (runId === currentRunId) {
        isStreaming.value = false;
        text.value = result.text;
        json.value = result.json;
        jsonComplete.value = result.jsonComplete;
        telemetry.value = result.telemetry;
        findings.value = result.findings;
        redactionsCount.value = result.redactionsCount;
        if (!result.ok) {
          error.value = result.error;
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
    text: readonly(text),
    json: readonly(json),
    jsonComplete: readonly(jsonComplete),
    isStreaming: readonly(isStreaming),
    error: readonly(error),
    telemetry: readonly(telemetry),
    findings: readonly(findings),
    redactionsCount: readonly(redactionsCount),
    start,
    stop,
    reset,
  };
}
