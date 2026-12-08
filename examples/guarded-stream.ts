import {
  autoExtractDelta,
  createAiStreamClient,
  createCustomRedactionRule,
  extractAnthropicDelta,
  extractOpenAiDelta,
  parseSseStream,
} from '../src/index.js';

function sseResponse(frames: readonly string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(encoder.encode(frame));
      }
      controller.close();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

async function main(): Promise<void> {
  // 1. Define domain-specific redaction rules alongside built-in PII/secret rules
  const employeeIdRule = createCustomRedactionRule({
    name: 'employee_id',
    pattern: /\bEMP-\d{4,8}\b/,
    replacement: '[REDACTED:EMP_ID]',
  });

  const mrnRule = createCustomRedactionRule({
    name: 'medical_record_number',
    pattern: /\bMRN-\d{6,10}\b/,
    replacement: '[REDACTED:MRN]',
  });

  // 2. Standalone OpenAI & Anthropic SSE delta extraction
  const openAiSample = new ReadableStream<Uint8Array>({
    start(controller) {
      const enc = new TextEncoder();
      controller.enqueue(
        enc.encode('data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n'),
      );
      controller.enqueue(
        enc.encode('data: {"choices":[{"delta":{"content":"OpenAI!"}}]}\n\n'),
      );
      controller.enqueue(enc.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });

  let openAiText = '';
  for await (const frame of parseSseStream(openAiSample)) {
    openAiText += extractOpenAiDelta(frame.data) ?? '';
  }
  console.log('OpenAI extracted:', openAiText);

  const anthropicSample = new ReadableStream<Uint8Array>({
    start(controller) {
      const enc = new TextEncoder();
      controller.enqueue(
        enc.encode('event: message_start\ndata: {"type":"message_start"}\n\n'),
      );
      controller.enqueue(
        enc.encode(
          'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hello Anthropic!"}}\n\n',
        ),
      );
      controller.close();
    },
  });

  let anthropicText = '';
  for await (const frame of parseSseStream(anthropicSample)) {
    anthropicText += extractAnthropicDelta(frame.data, frame.event) ?? '';
  }
  console.log('Anthropic extracted:', anthropicText);

  // 3. Guarded client with custom redaction rules + maxOutputTokens circuit breaker
  const client = createAiStreamClient({
    endpoint: 'https://api.example.test/v1/chat/completions',
    model: 'gpt-4o-mini',
    egressMode: 'redact',
    egressOptions: {
      customRules: [employeeIdRule, mrnRule],
    },
    maxOutputTokens: 8,
    extractText: (ev) => autoExtractDelta(ev.data, ev.event) ?? '',
    fetch: async (_url, init) => {
      const sent = JSON.parse(String(init?.body ?? '{}')) as {
        messages: Array<{ content: string }>;
      };
      console.log('Sanitized outbound message:', sent.messages[0]?.content);

      return sseResponse([
        'data: {"choices":[{"delta":{"content":"Discharge summary for "}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"patient approved. Follow up in 14 days with extra instructions."}}]}\n\n',
        'data: {"choices":[{"delta":{"content":" This chunk will never be read."}}]}\n\n',
        'data: [DONE]\n\n',
      ]);
    },
  });

  const result = await client.stream({
    messages: [
      {
        role: 'user',
        content:
          'Prepare discharge summary for EMP-48291 / MRN-9941203 (contact nurse@clinic.org).',
      },
    ],
  });

  console.log('Stream ok:', result.ok);
  if (!result.ok) {
    console.log('Circuit breaker error:', result.error.kind, result.error.message);
  }
  console.log('Redactions applied:', result.redactionsCount);
  console.log('Aborted by budget:', result.telemetry.abortedByBudget);
  console.log('Partial text preserved:', result.text);
}

void main();
