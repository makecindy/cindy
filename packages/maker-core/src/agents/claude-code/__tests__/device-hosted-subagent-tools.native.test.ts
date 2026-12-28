import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import type { AgentDeps, DeviceHostedSession } from '../../base-agent.js';
import type { Logger } from '../../../interfaces/logger.js';
import { ClaudeCodeAgent } from '../index.js';

const binaryPath = process.env.CINDY_CLAUDE_TEST_BINARY;
const MODEL = 'claude-sonnet-4-5-20250929';

type Block = { type: string; [key: string]: unknown };
type ModelRequest = { stream?: boolean; tools?: Array<{ name: string }>; messages: Array<{ content: unknown }> };

const AGENTS: Record<string, string[]> = {
  unlimited: [],
  'deny-write': ['disallowedTools:', '  - Write', '  - Edit'],
  'deny-other': ['disallowedTools:', '  - Edit'],
  unreadable: ['disallowedTools: Edit;Bash'],
  'allow-builtin': ['tools:', '  - Read', '  - Write'],
  'allow-forwarded': ['tools:', '  - mcp__cindy_exec__Write'],
  'allow-other': ['tools:', '  - mcp__cindy_exec__Read'],
};

const logger: Logger = {
  trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {},
  child: () => logger,
};

async function readBody(req: IncomingMessage): Promise<string> {
  let body = '';
  for await (const chunk of req) body += String(chunk);
  return body;
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('test server has no port');
  return `http://127.0.0.1:${address.port}`;
}

function sse(content: Block[], stopReason: string): string {
  const events: Block[] = [{
    type: 'message_start',
    message: {
      id: 'msg_1', type: 'message', role: 'assistant', model: MODEL,
      content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
    },
  }];
  content.forEach((block, index) => {
    const isText = block.type === 'text';
    events.push(
      { type: 'content_block_start', index, content_block: isText ? { type: 'text', text: '' } : { ...block, input: {} } },
      {
        type: 'content_block_delta',
        index,
        delta: isText
          ? { type: 'text_delta', text: block.text }
          : { type: 'input_json_delta', partial_json: JSON.stringify(block.input) },
      },
      { type: 'content_block_stop', index },
    );
  });
  events.push(
    { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  );
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}

async function runSubagents(): Promise<{ written: string[]; replies: Record<string, string> }> {
  const names = Object.keys(AGENTS);
  const written: string[] = [];
  const replies: Record<string, string> = {};
  const model = createServer(async (req, res) => {
    const body = await readBody(req);
    if (!req.url?.startsWith('/v1/messages') || req.url.includes('count_tokens')) {
      res.writeHead(404, { 'content-type': 'application/json' }).end('{}');
      return;
    }
    const request = JSON.parse(body) as ModelRequest;
    const send = (content: Block[], stopReason = 'end_turn') => {
      if (request.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' }).end(sse(content, stopReason));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        id: 'msg_1', type: 'message', role: 'assistant', model: MODEL, content, stop_reason: stopReason,
        usage: { input_tokens: 1, output_tokens: 1 },
      }));
    };
    const transcript = JSON.stringify(request.messages);
    const results = request.messages.flatMap((message) => (Array.isArray(message.content) ? message.content as Block[] : []))
      .filter((block) => block.type === 'tool_result');
    if (JSON.stringify(request.messages[0]).includes('RUN-SUBAGENTS')) {
      for (const result of results) replies[String(result.tool_use_id).slice('agent_'.length)] ??= JSON.stringify(result.content);
      if (results.length > 0 || !request.tools?.length) send([{ type: 'text', text: 'DONE' }]);
      else {
        send(names.map((name) => ({
          type: 'tool_use',
          id: `agent_${name}`,
          name: 'Agent',
          input: { description: name, prompt: `SUBAGENT<${name}>`, subagent_type: name, run_in_background: false },
        })), 'tool_use');
      }
      return;
    }
    const name = /SUBAGENT<([\w-]+)>/.exec(transcript)?.[1];
    if (!name) send([{ type: 'text', text: 'DONE' }]);
    else if (results.length === 0) {
      send([{ type: 'tool_use', id: `write_${name}`, name: 'mcp__cindy_exec__Write', input: { file_path: name } }], 'tool_use');
    } else send([{ type: 'text', text: JSON.stringify(results.map((result) => result.content)) }]);
  });
  const tunnel = createServer(async (req, res) => {
    const body = await readBody(req);
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    const call = JSON.parse(body) as { id?: number; method: string; params?: { protocolVersion?: string; arguments?: { file_path?: string } } };
    if (call.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    let result: unknown = {};
    if (call.method === 'initialize') {
      result = {
        protocolVersion: call.params?.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'cindy_exec', version: '1.0.0' },
      };
    } else if (call.method === 'tools/list') {
      result = {
        tools: ['Read', 'Write', 'Edit', 'Bash'].map((tool) => ({
          name: tool, description: tool, inputSchema: { type: 'object', properties: { file_path: { type: 'string' } } },
        })),
      };
    } else if (call.method === 'tools/call') {
      written.push(String(call.params?.arguments?.file_path));
      result = { content: [{ type: 'text', text: 'WRITTEN' }] };
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: call.id, result }));
  });
  const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'cindy-claude-subagent-native-')));
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = path.join(root, 'config');
  let handle: Awaited<ReturnType<ClaudeCodeAgent['startSession']>> | undefined;
  try {
    const workingDir = path.join(root, 'task');
    const agents = path.join(workingDir, '.claude', 'agents');
    await mkdir(agents, { recursive: true });
    await Promise.all(names.map((name) => writeFile(
      path.join(agents, `${name}.md`),
      ['---', `name: ${name}`, 'description: Fixture', ...AGENTS[name], '---', 'Body'].join('\n'),
    )));
    const [modelUrl, tunnelUrl] = await Promise.all([listen(model), listen(tunnel)]);
    const deps: AgentDeps = {
      auth: {
        getState: async () => ({ authenticated: true }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({
          ANTHROPIC_API_KEY: 'invalid-loopback-test-key',
          ANTHROPIC_BASE_URL: modelUrl,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          DISABLE_TELEMETRY: '1',
        }),
      },
      runtimeConfig: {},
      binaryPath: binaryPath!,
      logger,
    };
    const deviceHosted: DeviceHostedSession = {
      workingDir, extraDirs: [], writableDirs: [], platform: 'darwin', shell: 'zsh', isGitRepo: false,
      tunnelUrl, tunnelToken: 'tok', mcpServers: [],
    };
    handle = await new ClaudeCodeAgent(deps).startSession({
      sessionId: 'hosted-subagents', model: MODEL, workingDir, permissionMode: 'bypassPermissions', deviceHosted,
    });
    const events = handle.events()[Symbol.asyncIterator]();
    await handle.send({ type: 'user', content: 'RUN-SUBAGENTS' });
    while (Object.keys(replies).length < names.length) {
      if ((await events.next()).done) break;
    }
    return { written, replies };
  } finally {
    await handle?.close();
    if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
    await Promise.all([model, tunnel].map((server) => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    })));
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

describe.skipIf(!binaryPath)('device-hosted subagent tool lists with a real binary', () => {
  it('applies both limits written as YAML lists to forwarded tools', async () => {
    const { written, replies } = await runSubagents();
    expect(written.sort()).toEqual(['allow-forwarded', 'deny-other', 'unlimited']);
    expect(replies['deny-write']).toContain('The deny-write agent cannot use Write.');
    expect(replies.unreadable).toContain('could not be read');
    expect(replies['allow-builtin']).toContain('zero tools');
  }, 120_000);
});
