import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';

import { createAnthropicCompatProxy } from './server.js';
import {
  closeTestConnections,
  fetchOverTestConnections as fetch,
  listenOnAvailableLoopbackPort,
} from './test-loopback-server.js';
import type { ProxyHandle } from './types.js';

type SseEvent = Record<string, unknown>;

function sse(events: SseEvent[]): string {
  return events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}

const MESSAGE_START = {
  type: 'message_start',
  message: {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-4-6',
    content: [],
    stop_reason: null,
    usage: { input_tokens: 10, output_tokens: 0 },
  },
};

function unparsedToolEvents(): SseEvent[] {
  return [
    MESSAGE_START,
    {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use', id: 'toolu_bad', name: 'Bash', input: {} },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: '{"command":"echo hi' },
    },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 7 } },
  ];
}

const UPSTREAM_ERROR = {
  type: 'error',
  error: { type: 'api_error', message: 'Server error' },
};

function completeToolEvents(input: Record<string, unknown>): SseEvent[] {
  return [
    MESSAGE_START,
    {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use', id: 'toolu_ok', name: 'Bash', input: {} },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) },
    },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 7 } },
    { type: 'message_stop' },
  ];
}

let proxy: ProxyHandle | null = null;
let closeUpstream: (() => Promise<void>) | null = null;

afterEach(async () => {
  if (proxy) {
    await proxy.dispose();
    proxy = null;
  }
  await closeTestConnections();
  if (closeUpstream) {
    await closeUpstream();
    closeUpstream = null;
  }
});

async function startStreamingScenario(
  chunks: Buffer[],
): Promise<{ responseText: string; acceptEncoding: string | undefined }> {
  let acceptEncoding: string | undefined;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    req.on('end', () => {
      acceptEncoding = req.headers['accept-encoding'];
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      let index = 0;
      const writeNext = () => {
        const chunk = chunks[index++];
        if (!chunk) {
          res.end();
          return;
        }
        res.write(chunk);
        setImmediate(writeNext);
      };
      writeNext();
    });
  });
  const port = await listenOnAvailableLoopbackPort(server);
  closeUpstream = () => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
  proxy = await createAnthropicCompatProxy({ upstream: `http://127.0.0.1:${port}` });
  const response = await fetch(`${proxy.url}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'accept-encoding': 'gzip' },
    body: JSON.stringify({ model: 'claude-opus-4-6', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  });
  expect(response.status).toBe(200);
  return { responseText: await response.text(), acceptEncoding };
}

describe('SSE unparsed tool input sanitization', () => {
  it('replaces an unclosed tool input plus tool_use stop and upstream error with a retryable stream error', async () => {
    const { responseText, acceptEncoding } = await startStreamingScenario([
      Buffer.from(sse([...unparsedToolEvents(), UPSTREAM_ERROR])),
    ]);
    expect(acceptEncoding).toBe('identity');
    expect(responseText).toContain('"type":"message_start"');
    expect(responseText).not.toContain('toolu_bad');
    expect(responseText).not.toContain('content_block_start');
    expect(responseText).not.toContain('content_block_stop');
    expect(responseText).not.toContain('input_json_delta');
    expect(responseText).toContain('event: error');
    expect(responseText).toContain('"type":"api_error"');
  });

  it('replaces an unclosed tool input even when the upstream stream completes without an error frame', async () => {
    const { responseText } = await startStreamingScenario([
      Buffer.from(sse([...unparsedToolEvents(), { type: 'message_stop' }])),
    ]);
    expect(responseText).toContain('"type":"message_start"');
    expect(responseText).not.toContain('toolu_bad');
    expect(responseText).not.toContain('content_block_start');
    expect(responseText).not.toContain('message_delta');
    expect(responseText).toContain('event: error');
    expect(responseText).toContain('"type":"api_error"');
  });

  it('passes a complete tool call through unchanged across arbitrary chunk boundaries', async () => {
    const original = sse(completeToolEvents({ command: 'echo ok' }));
    const bytes = Buffer.from(original, 'utf8');
    const chunks = Array.from(bytes, (byte) => Buffer.from([byte]));
    const { responseText } = await startStreamingScenario(chunks);
    expect(responseText).toBe(original);
  });

  it('ignores comment heartbeats within a complete tool call across chunk boundaries', async () => {
    const events = completeToolEvents({ command: 'echo ok' });
    const comment = ': keepalive\r\n: second heartbeat\r\n\r\n';
    const original = sse(events.slice(0, 2)) + comment + sse(events.slice(2));
    const { responseText } = await startStreamingScenario(
      Array.from(Buffer.from(original), (byte) => Buffer.from([byte])),
    );
    expect(responseText).toContain(comment);
    expect(responseText.replace(comment, '')).toBe(sse(events));
    expect(responseText).not.toContain('event: error');
  });

  it('still rejects an incomplete tool call after a comment heartbeat', async () => {
    const events = unparsedToolEvents();
    const original = sse(events.slice(0, 2)) + ': keepalive\n\n' + sse(events.slice(2));
    const { responseText } = await startStreamingScenario([Buffer.from(original)]);
    expect(responseText).toContain('event: error');
    expect(responseText).not.toContain('toolu_bad');
    expect(responseText).not.toContain('input_json_delta');
  });

  it('still rejects malformed data mixed with a comment during a tool call', async () => {
    const events = completeToolEvents({ command: 'echo ok' });
    const original = sse(events.slice(0, 2)) + ': keepalive\ndata: invalid\n\n' + sse(events.slice(2));
    const { responseText } = await startStreamingScenario([Buffer.from(original)]);
    expect(responseText).toContain('event: error');
    expect(responseText).not.toContain('toolu_ok');
  });

  it('passes syntactically valid tool input with schema errors through for normal validation', async () => {
    const original = sse(completeToolEvents({ command: 123 }));
    const { responseText } = await startStreamingScenario([Buffer.from(original)]);
    expect(responseText).toBe(original);
  });

  it('keeps an error frame without a tool block stop and does not leak an incomplete block', async () => {
    const original = sse([
      MESSAGE_START,
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'toolu_partial', name: 'Bash', input: {} },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{"command":"echo' },
      },
      UPSTREAM_ERROR,
    ]);
    const { responseText } = await startStreamingScenario([Buffer.from(original)]);
    expect(responseText).toContain('"type":"message_start"');
    expect(responseText).toContain('event: error');
    expect(responseText).toContain('"type":"api_error"');
    expect(responseText).not.toContain('toolu_partial');
  });

  it('replaces an incomplete tool block when the upstream stream ends without a stop or error event', async () => {
    const original = sse([
      MESSAGE_START,
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'toolu_cut', name: 'Bash', input: {} },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{"command":"echo' },
      },
    ]);
    const { responseText } = await startStreamingScenario([Buffer.from(original)]);
    expect(responseText).toContain('"type":"message_start"');
    expect(responseText).toContain('event: error');
    expect(responseText).toContain('"type":"api_error"');
    expect(responseText).not.toContain('toolu_cut');
    expect(responseText).not.toContain('input_json_delta');
  });
});
