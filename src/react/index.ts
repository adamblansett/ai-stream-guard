import {
  createElement,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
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

const AiStreamClientContext = createContext<AiStreamClient | null>(null);

export interface GuardedAiStreamProviderProps {
  readonly client?: AiStreamClient;
  readonly options?: AiStreamClientOptions;
  readonly children?: ReactNode;
}

/**
 * Optional React Context provider supplying a shared `AiStreamClient`.
 */
export function GuardedAiStreamProvider(props: GuardedAiStreamProviderProps) {
  const client = useMemo(
    () => props.client ?? createAiStreamClient(props.options),
    [props.client, props.options],
  );
  return createElement(
    AiStreamClientContext.Provider,
    { value: client },
    props.children,
  );
}

export interface UseGuardedAiStreamOptions<TJson = unknown>
  extends AiStreamClientOptions {
  readonly client?: AiStreamClient;
  readonly defaultRequest?: Partial<StreamRequestOptions<TJson>>;
}

export interface UseGuardedAiStreamState<TJson = unknown> {
  readonly text: string;
  readonly json: TJson | undefined;
  readonly jsonComplete: boolean;
  readonly isStreaming: boolean;
  readonly error: StreamGuardError | null;
  readonly telemetry: StreamTelemetryEvent | null;
  readonly findings: readonly SecretFinding[];
  readonly redactionsCount: number;
  readonly start: (
    request: StreamRequestOptions<TJson>,
  ) => Promise<StreamResult<TJson>>;
  readonly stop: () => void;
  readonly reset: () => void;
}

/**
 * React hook wrapping `createAiStreamClient` with live text/incremental-JSON state,
 * telemetry updates, manual stop/reset controls, and automatic abort on unmount.
 */
export function useGuardedAiStream<TJson = unknown>(
  options: UseGuardedAiStreamOptions<TJson> = {},
): UseGuardedAiStreamState<TJson> {
  const contextClient = useContext(AiStreamClientContext);

  const clientRef = useRef<AiStreamClient | null>(null);
  if (options.client) {
    clientRef.current = options.client;
  } else if (contextClient) {
    clientRef.current = contextClient;
  } else if (!clientRef.current) {
    clientRef.current = createAiStreamClient(options);
  }

  const [text, setText] = useState('');
  const [json, setJson] = useState<TJson | undefined>(undefined);
  const [jsonComplete, setJsonComplete] = useState(false);
  const [isStreaming, setIsStreaming] = useState(false);
  const [error, setError] = useState<StreamGuardError | null>(null);
  const [telemetry, setTelemetry] = useState<StreamTelemetryEvent | null>(null);
  const [findings, setFindings] = useState<readonly SecretFinding[]>([]);
  const [redactionsCount, setRedactionsCount] = useState(0);

  const controllerRef = useRef<AbortController | null>(null);
  const runIdRef = useRef(0);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const stop = useCallback(() => {
    controllerRef.current?.abort();
    controllerRef.current = null;
  }, []);

  const reset = useCallback(() => {
    runIdRef.current += 1;
    controllerRef.current?.abort();
    controllerRef.current = null;
    setText('');
    setJson(undefined);
    setJsonComplete(false);
    setIsStreaming(false);
    setError(null);
    setTelemetry(null);
    setFindings([]);
    setRedactionsCount(0);
  }, []);

  useEffect(() => {
    return () => {
      runIdRef.current += 1;
      controllerRef.current?.abort();
      controllerRef.current = null;
    };
  }, []);

  const start = useCallback(
    async (request: StreamRequestOptions<TJson>): Promise<StreamResult<TJson>> => {
      runIdRef.current += 1;
      const runId = runIdRef.current;

      controllerRef.current?.abort();
      const controller = new AbortController();
      controllerRef.current = controller;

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

      setText('');
      setJson(undefined);
      setJsonComplete(false);
      setIsStreaming(true);
      setError(null);
      setTelemetry(null);
      setFindings([]);
      setRedactionsCount(0);

      const defaults = optionsRef.current.defaultRequest;
      const activeClient =
        optionsRef.current.client ??
        contextClient ??
        clientRef.current ??
        createAiStreamClient(optionsRef.current);

      try {
        const result = await activeClient.stream<TJson>({
          ...defaults,
          ...request,
          signal: controller.signal,
          onText: (fullText) => {
            if (runIdRef.current === runId) {
              setText(fullText);
            }
            request.onText?.(fullText);
          },
          onJson: (jsonRes) => {
            if (runIdRef.current === runId) {
              setJson(jsonRes.value);
              setJsonComplete(jsonRes.complete);
            }
            request.onJson?.(jsonRes);
          },
          onRedaction: (detected, count) => {
            if (runIdRef.current === runId) {
              setFindings(detected);
              setRedactionsCount(count);
            }
            request.onRedaction?.(detected, count);
          },
          onTelemetry: (event) => {
            if (runIdRef.current === runId) {
              setTelemetry(event);
            }
            request.onTelemetry?.(event);
          },
        });

        if (runIdRef.current === runId) {
          setIsStreaming(false);
          setText(result.text);
          setJson(result.json);
          setJsonComplete(result.jsonComplete);
          setTelemetry(result.telemetry);
          setFindings(result.findings);
          setRedactionsCount(result.redactionsCount);
          if (!result.ok) {
            setError(result.error);
          }
        }

        return result;
      } finally {
        externalSignal?.removeEventListener('abort', onExternalAbort);
        if (controllerRef.current === controller) {
          controllerRef.current = null;
        }
      }
    },
    [contextClient],
  );

  return {
    text,
    json,
    jsonComplete,
    isStreaming,
    error,
    telemetry,
    findings,
    redactionsCount,
    start,
    stop,
    reset,
  };
}
