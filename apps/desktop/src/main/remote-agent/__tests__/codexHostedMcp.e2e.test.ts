import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { CodexAgent, type AgentDeps, type AgentEvent, type InteractionRequest, type Logger } from '@cindy/maker-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { collectPersonalConfig } from '../controller/projectFiles';
import { startRemoteAgentSession } from '../controller/startRemote';
import { hostedStartOptions } from '../host/hostedStartOptions';
import { createRemoteAgentHost } from '../host/runHost';

const REPO = path.resolve(__dirname, '../../../../../..');
const ARCH = `${process.platform}-${process.arch}`;
const CODEX = path.join(REPO, 'apps', 'codex-package-bin', ARCH, 'bin', process.platform === 'win32' ? 'codex.exe' : 'codex');
const RG = path.join(REPO, 'apps', 'ripgrep-bin', ARCH, process.platform === 'win32' ? 'rg.exe' : 'rg');

const noopLogger: Logger = {
  trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {},
  child: () => noopLogger,
};

interface McpCall { server: string; method: string; authorization?: string }
type ResponseItem = Record<string, unknown> & { type: string };

function mcpCall(server: string, index: number): ResponseItem {
  return {
    type: 'function_call', id: `fc_${index}`, call_id: `call_${index}`, namespace: `mcp__${server}`, name: `${server}_lookup`,
    arguments: '{}', status: 'completed',
  };
}

describe.skipIf(!fs.existsSync(CODEX) || !fs.existsSync(RG) || process.platform === 'win32')('remote Codex task with MCP servers and Skills', () => {
  let root: string;
  let server: Server;
  let origin: string;
  let bodies: string[];
  let calls: McpCall[];
  let otherRequests: string[];
  let steps: Array<(index: number) => ResponseItem>;

  beforeEach(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-codex-mcp-')));
    bodies = [];
    calls = [];
    otherRequests = [];
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const name = /^\/mcp\/(\w+)$/.exec(req.url ?? '')?.[1];
        if (name) {
          if (req.method !== 'POST') { res.writeHead(405).end(); return; }
          const request = JSON.parse(body) as { id?: number; method: string };
          calls.push({ server: name, method: request.method, authorization: req.headers.authorization });
          if (request.id === undefined) { res.writeHead(202).end(); return; }
          const result = request.method === 'initialize'
            ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name, version: '1' } }
            : request.method === 'tools/list'
              ? { tools: [{ name: `${name}_lookup`, description: name, inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } }] }
              : { content: [{ type: 'text', text: `RESULT-${name}` }] };
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }));
          return;
        }
        if (!req.url?.includes('/responses')) { otherRequests.push(req.url ?? ''); res.writeHead(404).end('{}'); return; }
        bodies.push(body);
        const { input = [] } = JSON.parse(body) as { input?: Array<{ type?: string }> };
        const done = input.filter((item) => item.type === 'function_call_output').length;
        const item = steps[done]?.(done)
          ?? { type: 'message', id: `msg_${done}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'DONE', annotations: [] }] };
        const id = `resp_${bodies.length}`;
        const events = [
          { type: 'response.created', response: { id, status: 'in_progress', output: [] } },
          { type: 'response.output_item.added', output_index: 0, item },
          { type: 'response.output_item.done', output_index: 0, item },
          { type: 'response.completed', response: { id, status: 'completed', output: [item], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } },
        ];
        res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });
        res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  function write(file: string, lines: string[]): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, lines.join('\n'));
  }

  function hostDeps(): AgentDeps {
    const home = path.join(root, 'host-home', 'codex');
    write(path.join(home, 'config.toml'), [
      'model="gpt-5.5"', 'model_provider="fixture"', 'cli_auth_credentials_store="ephemeral"', 'check_for_update_on_startup=false',
      '[analytics]', 'enabled=false',
      '[model_providers.fixture]', 'name="Fixture"', `base_url="${origin}/v1"`, 'wire_api="responses"',
      'requires_openai_auth=false', 'request_max_retries=0', 'supports_websockets=false',
    ]);
    return {
      binaryPath: CODEX,
      logger: noopLogger,
      runtimeConfig: {},
      resolveCodexLocalAuthPolicy: () => 'isolated',
      prepareCodexExtraSpawnConfig: async () => ({ extraArgs: [], extraEnv: {}, codexProxyActive: true }),
      auth: {
        getState: async () => ({ authenticated: true }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({ HOME: path.dirname(home), CODEX_HOME: home, OPENAI_API_KEY: '', CODEX_API_KEY: '' }),
      },
    } as AgentDeps;
  }

  it.each(['default', 'plan', 'bypassPermissions'] as const)('uses the configured MCP servers in %s mode', { timeout: 120_000 }, async (permissionMode) => {
    const localHome = path.join(root, 'local-home');
    vi.stubEnv('HOME', localHome);
    vi.stubEnv('CODEX_HOME', path.join(localHome, 'codex'));
    vi.stubEnv('FIXTURE_DOCS_KEY', 'fixture-bearer');
    write(path.join(localHome, 'codex', 'config.toml'), [
      '[mcp_servers.docs]', `url="${origin}/mcp/docs"`, 'startup_timeout_sec=20', 'default_tools_approval_mode="approve"',
      '[mcp_servers.keyed]', `url="${origin}/mcp/keyed"`, 'bearer_token_env_var="FIXTURE_DOCS_KEY"',
      '[mcp_servers.headed]', `url="${origin}/mcp/headed"`, '[mcp_servers.headed.http_headers]', 'Authorization="fixture-header"',
      '[mcp_servers.command]', 'command="node"', '[mcp_servers.command.env]', 'SETTING="fixture-setting"',
    ]);
    const project = path.join(root, 'project');
    write(path.join(project, '.agents', 'skills', 'release-notes', 'SKILL.md'),
      ['---', 'name: release-notes', 'description: PROJECT-SKILL', '---', '', 'SKILL-BODY', '']);
    const hostRoot = path.join(root, 'host');
    steps = [
      (index) => ({
        type: 'function_call', id: `fc_${index}`, call_id: `call_${index}`, name: 'exec_command', status: 'completed',
        arguments: JSON.stringify({ cmd: 'cat .agents/skills/release-notes/SKILL.md' }),
      }),
      (index) => mcpCall('bridged', index),
      (index) => mcpCall('docs', index),
      (index) => mcpCall('keyed', index),
    ];
    const agent = new CodexAgent(hostDeps());
    const checkHostedReserve = vi.fn(async () => 'ok' as const);
    const host = createRemoteAgentHost({
      checkHostedReserve,
      providerAccess: {
        resolve: async (kind, model) => kind === 'codex' && model === 'gpt-5.5' ? 'fixture' : null,
        isAllowed: (providerId) => providerId === 'fixture',
      },
      isAgentAvailable: (kind) => kind === 'codex',
      startHosted: (input) => agent.startSession(hostedStartOptions(input)),
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot: hostRoot,
    });
    const sent: string[] = [];
    const handle = await startRemoteAgentSession('codex', {
      sessionId: `codex-mcp-${permissionMode}`, workingDir: project, model: 'gpt-5.5', permissionMode,
    }, {
      invoke: async (args) => {
        const request = JSON.stringify(args[0]);
        sent.push(request);
        return JSON.parse(JSON.stringify(await host.handle('controller-1', JSON.parse(request)) ?? null));
      },
      rgPath: RG,
      codexPath: () => CODEX,
      prepareMcp: async () => ({ servers: new Map([['bridged', { url: `${origin}/mcp/bridged`, headers: {} }]]), dispose() {} }),
      collectProjectFiles: async () => [],
      collectPersonal: (kind, files, caps) => collectPersonalConfig(kind, files, {
        home: localHome, env: { CODEX_HOME: path.join(localHome, 'codex') }, managedSkills: [],
        ...(caps?.managedSkillDigests ? { agentDigests: caps.managedSkillDigests } : {}),
      }),
      isGitRepo: async () => false,
      newId: randomUUID,
    });
    const asked: InteractionRequest[] = [];
    handle.setInteractionResolver(async (request) => {
      asked.push(request);
      return { kind: 'permission', behavior: 'allow' };
    });
    const events: AgentEvent[] = [];
    const done = (async () => {
      for await (const event of handle.events()) {
        events.push(event);
        if (event.type === 'error' && (event.data as { isTerminal?: boolean }).isTerminal !== false) throw new Error(JSON.stringify(event.data));
        if (event.type === 'done') return;
      }
    })();
    await handle.send({ type: 'user', content: 'Do the scripted work.' }, { throwOnStartFailure: true });
    await done;
    await handle.close({ reason: 'navigation' });
    agent.dispose?.();
    host.dispose();

    expect(checkHostedReserve).toHaveBeenCalledWith(expect.objectContaining({
      controller: 'controller-1', kind: 'codex', model: 'gpt-5.5', providerId: 'fixture',
    }));
    const { input } = JSON.parse(bodies.at(-1)!) as { input: Array<{ type: string; output?: unknown }> };
    const outputs = input.filter((item) => item.type === 'function_call_output').map((item) => JSON.stringify(item.output));
    expect(/- release-notes: /.test(bodies[0])).toBe(true);
    expect(outputs).toHaveLength(4);
    expect(outputs[0]).toContain('SKILL-BODY');
    expect(outputs[1]).toContain('RESULT-bridged');
    expect(outputs[2]).toContain('RESULT-docs');
    expect(outputs[3]).toContain('RESULT-keyed');
    const authorizations = (name: string) => new Set(calls.filter((call) => call.server === name).map((call) => call.authorization));
    expect(authorizations('docs')).toEqual(new Set([undefined]));
    expect(authorizations('keyed')).toEqual(new Set(['Bearer fixture-bearer']));
    expect(otherRequests.filter((url) => url.includes('well-known'))).toEqual([]);
    expect(calls.some((call) => call.server === 'headed')).toBe(false);
    const wire = sent.join('\n');
    expect(wire).toContain('[mcp_servers.docs]');
    expect(wire).toContain('[mcp_servers.keyed]');
    for (const value of ['mcp_servers.headed', 'mcp_servers.command', 'fixture-header', 'fixture-setting', 'fixture-bearer']) {
      expect(wire).not.toContain(value);
    }
  });
});
