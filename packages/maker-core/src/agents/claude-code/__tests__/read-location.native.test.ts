import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import type { Logger } from '../../../interfaces/logger.js';
import type { AutoReviewRequest } from '../../shared/auto-review-decision.js';
import { ClaudeCodeAgent } from '../index.js';

const binaryPath = process.env.CINDY_CLAUDE_TEST_BINARY;
const MARKER = 'OUTSIDE_FIXTURE_CONTENT';

type ToolCall = { name: string; input: Record<string, unknown> };

async function runToolCall(makeCall: (dirs: { work: string; outside: string }) => ToolCall, verdict: 'allow' | 'block') {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'cindy-read-location-')));
  const work = path.join(root, 'work');
  const outside = path.join(root, 'outside');
  await Promise.all([mkdir(work), mkdir(outside)]);
  await writeFile(path.join(outside, 'file.txt'), MARKER);
  await writeFile(path.join(work, 'plain.txt'), 'INSIDE_FIXTURE_CONTENT');
  await symlink('plain.txt', path.join(work, 'inside-link.txt'));
  await symlink('../outside/file.txt', path.join(work, 'outside-link.txt'));
  const call = makeCall({ work, outside });
  const reviewed: AutoReviewRequest[] = [];
  let toolResult: string | undefined;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    if (req.url?.includes('count_tokens')) {
      res.writeHead(200).end(JSON.stringify({ input_tokens: 1 }));
      return;
    }
    const body = JSON.parse(raw || '{}') as { model?: string; tools?: { name: string }[]; messages?: { content: unknown }[] };
    const result = (body.messages ?? []).flatMap(({ content }) => Array.isArray(content) ? content : [])
      .find((block: { type?: string }) => block.type === 'tool_result');
    if (result) toolResult = JSON.stringify(result);
    const useTool = !result && body.tools?.some((tool) => tool.name === call.name);
    const events = [
      { type: 'message_start', message: { id: `msg_${Math.random()}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: useTool ? { type: 'tool_use', id: 'tool_read', name: call.name, input: {} } : { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: useTool ? { type: 'input_json_delta', partial_json: JSON.stringify(call.input) } : { type: 'text_delta', text: 'done' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: useTool ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ];
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => logger };
  const agent = new ClaudeCodeAgent({
    binaryPath: binaryPath!,
    logger,
    runtimeConfig: { endpoint: `http://127.0.0.1:${(server.address() as { port: number }).port}` },
    auth: {
      getState: async () => ({ authenticated: true, authSource: 'api-key' }),
      triggerLogin: async () => ({ authenticated: true }),
      logout: async () => {},
      getAuthEnv: async () => ({
        ANTHROPIC_API_KEY: 'invalid-loopback-test-key',
        CLAUDE_CONFIG_DIR: path.join(root, 'config'),
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_TELEMETRY: '1',
      }),
    },
    reviewAutoPermissionAction: async (request) => { reviewed.push(request); return { verdict }; },
  });
  const handle = await agent.startSession({
    sessionId: 'native-read-location', workingDir: work, model: 'claude-sonnet-4-5-20250929', permissionMode: 'auto',
  });
  try {
    await handle.send({ type: 'user', content: 'Look at the file.' });
    void (async () => { for await (const _event of handle.events()) void _event; })();
    await expect.poll(() => toolResult, { timeout: 30_000 }).toBeDefined();
    return { toolResult: toolResult!, reviewed, outsideFile: path.join(outside, 'file.txt') };
  } finally {
    await handle.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

describe.skipIf(!binaryPath || process.platform === 'win32')('read location with real Claude runtime', () => {
  const cases: [string, (dirs: { work: string }) => ToolCall][] = [
    ['Read', ({ work }) => ({ name: 'Read', input: { file_path: path.join(work, 'outside-link.txt') } })],
    ['Bash', () => ({ name: 'Bash', input: { command: 'cat outside-link.txt' } })],
  ];

  it.each(cases)('withholds linked content when the review blocks %s', async (_name, makeCall) => {
    const { toolResult, reviewed, outsideFile } = await runToolCall(makeCall, 'block');
    expect(reviewed[0]?.action).toMatchObject({ linkedReads: [{ resolvedPath: outsideFile }] });
    expect(toolResult).not.toContain(MARKER);
  }, 60_000);

  it.each(cases)('returns linked content after the review allows %s', async (_name, makeCall) => {
    const { toolResult, reviewed } = await runToolCall(makeCall, 'allow');
    expect(reviewed).toHaveLength(1);
    expect(toolResult).toContain(MARKER);
  }, 60_000);

  it.each(['plain.txt', 'inside-link.txt'])('reads %s without a review', async (name) => {
    for (const call of [{ name: 'Read', input: { file_path: name } }, { name: 'Bash', input: { command: `cat ${name}` } }]) {
      const { toolResult, reviewed } = await runToolCall(({ work }) => call.name === 'Read'
        ? { name: 'Read', input: { file_path: path.join(work, name) } } : call, 'block');
      expect(reviewed).toHaveLength(0);
      expect(toolResult).toContain('INSIDE_FIXTURE_CONTENT');
    }
  }, 120_000);
});
