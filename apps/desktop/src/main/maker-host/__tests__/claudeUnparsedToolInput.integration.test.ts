import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createAnthropicCompatProxy, type ProxyHandle } from '@cindy/anthropic-compat-proxy';
import { ClaudeCodeAgent } from '../../../../../../packages/maker-core/src/agents/claude-code/index.js';
import { Session } from '../../../../../../packages/maker-core/src/session.js';
import type { Logger } from '../../../../../../packages/maker-core/src/interfaces/logger.js';
import type { AgentEvent } from '../../../../../../packages/maker-core/src/types/events.js';

const repoRoot = fileURLToPath(new URL('../../../../../..', import.meta.url));
const suffix = process.platform === 'win32' ? '.exe' : '';
const binaryCandidates = [
  process.env.CINDY_TEST_CLAUDE_BINARY,
  path.join(repoRoot, 'apps', 'claude-code-bin', `${process.platform}-${process.arch}`, `claude${suffix}`),
  path.join(
    repoRoot,
    'node_modules',
    '@anthropic-ai',
    `claude-agent-sdk-${process.platform}-${process.arch}`,
    `claude${suffix}`,
  ),
].filter((candidate): candidate is string => Boolean(candidate));
const binary = binaryCandidates.find((candidate) => existsSync(candidate)) ?? binaryCandidates[0]!;

const logger: Logger = {
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
  fatal() {},
  child() {
    return logger;
  },
};

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup().catch(() => undefined);
  }
});

type Scenario = 'target' | 'normal' | 'in_stream_error' | 'disconnect' | 'resume';

function sse(events: Record<string, unknown>[]): string {
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}

function messageStart(model: string, id: string): Record<string, unknown> {
  return {
    type: 'message_start',
    message: {
      id,
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      stop_reason: null,
      usage: { input_tokens: 10, output_tokens: 0 },
    },
  };
}

function textReply(model: string, id: string, text: string): Record<string, unknown>[] {
  return [
    messageStart(model, id),
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } },
    { type: 'message_stop' },
  ];
}

function unparsedToolStart(model: string, id: string): Record<string, unknown>[] {
  return [
    messageStart(model, id),
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_bad', name: 'Bash', input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"command":"echo hi' } },
  ];
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

async function waitForDone(seen: AgentEvent[], timeout = 30_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (seen.some((event) => event.type === 'done')) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for done; events: ${JSON.stringify(seen.map((event) => event.type))}`);
}

async function readSessionTranscript(configDir: string): Promise<string> {
  const transcriptDir = path.join(configDir, 'projects');
  const entries = await fs.readdir(transcriptDir, { recursive: true });
  const jsonlName = entries.find((name) => String(name).endsWith('.jsonl'));
  expect(jsonlName).toBeDefined();
  return await fs.readFile(path.join(transcriptDir, String(jsonlName)), 'utf8');
}

async function runScenario(
  scenario: Scenario,
): Promise<{
  seen: AgentEvent[];
  bodies: Array<Record<string, unknown>>;
  rawBodies: string[];
  configDir: string;
  workingDir: string;
  sdkSessionId: string | undefined;
}> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `cindy-cc-unparsed-${scenario}-`));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const configDir = path.join(root, 'config');
  const workingDir = path.join(root, 'work');
  await fs.mkdir(configDir, { recursive: true });
  await fs.mkdir(workingDir, { recursive: true });

  const bodies: Array<Record<string, unknown>> = [];
  const rawBodies: string[] = [];
  let upstreamRequestCount = 0;
  const upstream = createServer((req, res) => {
    void (async () => {
      const raw = await readBody(req);
      if (req.url?.includes('count_tokens')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ input_tokens: 100 }));
        return;
      }
      const body = JSON.parse(raw) as Record<string, unknown>;
      bodies.push(body);
      rawBodies.push(raw);
      const index = ++upstreamRequestCount;
      const model = typeof body.model === 'string' ? body.model : 'claude-opus-4-6';
      if (body.stream === false) {
        const fallbackText = scenario === 'target' || scenario === 'resume'
          ? 'RECOVERED_AFTER_STREAM'
          : scenario === 'normal'
            ? 'NORMAL_DONE'
            : scenario === 'disconnect'
              ? 'CONTROL_DISCONNECT_OK'
              : 'CONTROL_STREAM_ERROR_OK';
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'msg_control',
          type: 'message',
          role: 'assistant',
          model,
          content: [{ type: 'text', text: fallbackText }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 3 },
        }));
        return;
      }
      if (scenario === 'target' || scenario === 'resume') {
        if (index === 1) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(sse([
            ...unparsedToolStart(model, 'msg_1'),
            { type: 'content_block_stop', index: 0 },
            { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 7 } },
          ]));
          res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'Server error' } })}\n\n`);
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(sse(textReply(model, `msg_${index}`, index === 2 ? 'RECOVERED_AFTER_STREAM' : 'RESUMED_OK')));
        return;
      }
      if (scenario === 'normal') {
        if (index === 1) {
          const events = [
            messageStart(model, 'msg_1'),
            { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_ok', name: 'Bash', input: {} } },
            {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'input_json_delta', partial_json: JSON.stringify({ command: 'printf NORMAL_OK' }) },
            },
            { type: 'content_block_stop', index: 0 },
            { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 7 } },
            { type: 'message_stop' },
          ];
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(sse(events));
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(sse(textReply(model, `msg_${index}`, 'NORMAL_DONE')));
        return;
      }
      if (scenario === 'in_stream_error') {
        if (index === 1) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(sse(unparsedToolStart(model, 'msg_1')));
          res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'Server error' } })}\n\n`);
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(sse(textReply(model, `msg_${index}`, 'CONTROL_STREAM_ERROR_OK')));
        return;
      }
      if (scenario === 'disconnect') {
        if (index === 1) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(sse(unparsedToolStart(model, 'msg_1')));
          res.destroy();
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(sse(textReply(model, `msg_${index}`, 'CONTROL_DISCONNECT_OK')));
      }
    })();
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  cleanups.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())));

  const proxy: ProxyHandle = await createAnthropicCompatProxy({ upstream: upstreamUrl });
  cleanups.push(() => proxy.dispose());

  const makeAgent = () => new ClaudeCodeAgent({
    binaryPath: binary,
    logger,
    runtimeConfig: { endpoint: proxy.url, systemPrompt: 'Unparsed tool input replay test' },
    auth: {
      async getState() {
        return { authenticated: true };
      },
      async triggerLogin() {
        return { authenticated: true };
      },
      async logout() {},
      async getAuthEnv() {
        return {
          ANTHROPIC_API_KEY: 'invalid-loopback-test-key',
          CLAUDE_CONFIG_DIR: configDir,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          DISABLE_TELEMETRY: '1',
        };
      },
    },
  });

  const seen: AgentEvent[] = [];
  const agent = makeAgent();
  const handle = await agent.startSession({
    sessionId: `unparsed-${scenario}`,
    workingDir,
    model: 'claude-opus-4-6',
    permissionMode: 'bypassPermissions',
  });
  const session = new Session({
    id: `unparsed-${scenario}`,
    agentKind: 'claude-code',
    workDir: workingDir,
    handle,
    capabilities: agent.capabilities,
    logger,
    turnStallMs: 0,
  });
  session.onEvent((event) => seen.push(event));
  cleanups.push(async () => {
    await session.close().catch(() => undefined);
    await handle.close().catch(() => undefined);
  });

  await session.send('RUN_IT', { messageUuid: 'initial' });
  await waitForDone(seen);
  await new Promise((resolve) => setTimeout(resolve, 150));
  const sdkSessionIdEvent = seen.find((event) => event.type === 'session_id');
  const sdkSessionId = typeof sdkSessionIdEvent?.data === 'string'
    ? sdkSessionIdEvent.data
    : (sdkSessionIdEvent?.data as { sessionId?: string } | undefined)?.sessionId;

  if (scenario === 'resume') {
    await session.close();
    await handle.close();
    const transcriptAfterFirstTurn = await readSessionTranscript(configDir);
    expect(transcriptAfterFirstTurn).not.toContain('__unparsedToolInput');
    expect(transcriptAfterFirstTurn).not.toContain('could not be parsed as JSON');

    seen.length = 0;
    const resumedAgent = makeAgent();
    const resumedHandle = await resumedAgent.startSession({
      sessionId: 'unparsed-resume-2',
      workingDir,
      model: 'claude-opus-4-6',
      permissionMode: 'bypassPermissions',
      ...(sdkSessionId ? { resumeSessionId: sdkSessionId } : {}),
    });
    const resumedSession = new Session({
      id: 'unparsed-resume-2',
      agentKind: 'claude-code',
      workDir: workingDir,
      handle: resumedHandle,
      capabilities: resumedAgent.capabilities,
      logger,
      turnStallMs: 0,
    });
    resumedSession.onEvent((event) => seen.push(event));
    cleanups.push(async () => {
      await resumedSession.close().catch(() => undefined);
      await resumedHandle.close().catch(() => undefined);
    });
    await resumedSession.send('CONTINUE', { messageUuid: 'resume-turn' });
    await waitForDone(seen);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const transcriptAfterResume = await readSessionTranscript(configDir);
    expect(transcriptAfterResume).not.toContain('__unparsedToolInput');
    expect(transcriptAfterResume).not.toContain('could not be parsed as JSON');
  }

  return { seen, bodies, rawBodies, configDir, workingDir, sdkSessionId };
}

describe.skipIf(!existsSync(binary))('Claude Code unparsed tool input replay through compat proxy', () => {
  it('keeps the first-turn transcript free of unparsed tool blocks after an unclosed tool input plus tool_use stop and error frame', { timeout: 60_000 }, async () => {
    const { seen, bodies, configDir } = await runScenario('target');
    expect(bodies.length).toBeGreaterThanOrEqual(2);
    for (const body of bodies) {
      const messages = JSON.stringify(body.messages);
      expect(messages).not.toContain('__unparsedToolInput');
      expect(messages).not.toContain('could not be parsed as JSON');
      const toolResults = ((body.messages as Array<{ content?: unknown }> | undefined) ?? [])
        .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
        .filter((block): block is { type?: string; content?: unknown } =>
          typeof block === 'object' && block !== null && (block as { type?: string }).type === 'tool_result');
      for (const result of toolResults) {
        expect(JSON.stringify(result.content)).not.toContain('InputValidationError');
      }
    }
    const transcript = await readSessionTranscript(configDir);
    expect(transcript).not.toContain('__unparsedToolInput');
    expect(transcript).not.toContain('could not be parsed as JSON');
    expect(seen.some((event) => event.type === 'tool_use')).toBe(false);
    expect(
      seen.some((event) => event.type === 'tool_result_full' && (event.data as { toolUseId?: string }).toolUseId === 'toolu_bad'),
    ).toBe(false);
    expect(seen.filter((event) => event.type === 'text').map((event) => (event.data as { text?: string }).text))
      .toContain('RECOVERED_AFTER_STREAM');
    expect(seen.some((event) => event.type === 'error')).toBe(false);
  });

  it('keeps a complete tool call executable', { timeout: 60_000 }, async () => {
    const { seen, bodies } = await runScenario('normal');
    expect(bodies.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(bodies[1])).toContain('toolu_ok');
    expect(JSON.stringify(bodies[1])).toContain('NORMAL_OK');
    for (const body of bodies) expect(JSON.stringify(body.messages)).not.toContain('__unparsedToolInput');
    expect(seen.some((event) => event.type === 'tool_use' && (event.data as { toolUseId?: string }).toolUseId === 'toolu_ok')).toBe(true);
    expect(
      seen.some((event) =>
        event.type === 'tool_result_full'
        && (event.data as { toolUseId?: string }).toolUseId === 'toolu_ok'
        && String((event.data as { fullText?: string }).fullText).includes('NORMAL_OK')),
    ).toBe(true);
    expect(seen.filter((event) => event.type === 'text').map((event) => (event.data as { text?: string }).text))
      .toContain('NORMAL_DONE');
  });

  it('keeps recovering from an in-stream error frame without tool block stop', { timeout: 60_000 }, async () => {
    const { seen, bodies } = await runScenario('in_stream_error');
    for (const body of bodies) {
      const messages = JSON.stringify(body.messages);
      expect(messages).not.toContain('__unparsedToolInput');
      expect(messages).not.toContain('could not be parsed as JSON');
    }
    expect(seen.filter((event) => event.type === 'text').map((event) => (event.data as { text?: string }).text))
      .toContain('CONTROL_STREAM_ERROR_OK');
  });

  it('keeps cleanly retrying a directly disconnected stream', { timeout: 60_000 }, async () => {
    const { seen, bodies } = await runScenario('disconnect');
    expect(bodies.length).toBeGreaterThanOrEqual(2);
    for (const body of bodies) {
      const messages = JSON.stringify(body.messages);
      expect(messages).not.toContain('__unparsedToolInput');
      expect(messages).not.toContain('could not be parsed as JSON');
    }
    expect(seen.filter((event) => event.type === 'text').map((event) => (event.data as { text?: string }).text))
      .toContain('CONTROL_DISCONNECT_OK');
  });

  it('keeps the resumed session transcript clean after the interrupted first turn', { timeout: 60_000 }, async () => {
    const { seen, bodies, sdkSessionId } = await runScenario('resume');
    expect(sdkSessionId).toBeTruthy();
    expect(bodies.length).toBeGreaterThanOrEqual(3);
    for (const body of bodies) {
      const messages = JSON.stringify(body.messages);
      expect(messages).not.toContain('__unparsedToolInput');
      expect(messages).not.toContain('could not be parsed as JSON');
    }
    expect(seen.filter((event) => event.type === 'text').map((event) => (event.data as { text?: string }).text))
      .toContain('RESUMED_OK');
  });
});
