import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeCodeAgent, type Logger } from '@cindy/maker-core';
import { createLiziMcpProviders, createOrcaMcpServer, type OrcaMcpDeps } from '@cindy/mcps';
import { renderOrcaLeadSystemPrompt } from '@cindy/orca-workflow';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { knownNonOrcaSessionIds } from '../../maker-ipc/orcaMcpHydrationCache.js';
import { preparePersistedOrcaSessionStart } from '../../maker-ipc/orcaSessionStartOptions.js';
import type { MakerSessionCreateOpts } from '../../maker-ipc/sessionRequest.js';
import { getDesktopMcpToolApprovalPolicy } from '../mcp-tool-approval-policy.js';
import { createAgentRuntimeConfigs } from '../runtimeConfigsCore.js';

const sdk = vi.hoisted(() => ({ query: vi.fn(), override: vi.fn() }));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: sdk.query, forkSession: vi.fn() }));
vi.mock('../claude-user-tool-search.js', () => ({ readUserToolSearchOverride: sdk.override }));
vi.mock('../active-catalog.js', () => ({ getActiveCatalog: () => ({ providers: [
  { id: 'compatible', auth: {}, routing: { 'claude-code': { supportsDeferredTools: true } } },
] }) }));
vi.mock('../claude-native-auth.js', () => ({ hasClaudeNativeLogin: () => false }));
vi.mock('../subagent-model-settings-store.js', () => ({ readSubagentModelSettings: () => ({}) }));

const workingDir = mkdtempSync(join(tmpdir(), 'orca-discovery-'));
afterAll(() => rmSync(workingDir, { recursive: true, force: true }));
afterEach(() => {
  knownNonOrcaSessionIds.clear();
  vi.unstubAllEnvs();
  sdk.override.mockReset();
  sdk.query.mockReset();
});
const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => logger };
const configs = createAgentRuntimeConfigs({
  readMemorySettings: () => ({ maker: false, codex: false, claudeCode: false }),
  userDataPath: () => workingDir, ripgrepCandidates: () => [], codexBinaryPath: () => undefined,
});
const runtime = configs.buildClaudeRuntimeConfig(() => 'http://localhost');
const discovery = configs.buildCodexRuntimeConfig().systemPrompt!.split('\n')
  .find(line => line.startsWith('When instructions mention cindy_orca'))!;
const lead = renderOrcaLeadSystemPrompt();
const direct = ['update_worker', 'save_team', 'delete_saved_team'];
const compact = ['list_tools', 'call_tool', ...direct];

async function tools(server: McpServer) {
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'orca-discovery', version: '1' });
  await Promise.all([client.connect(ct), server.connect(st)]);
  try {
    return (await client.listTools()).tools;
  } finally {
    await client.close();
    await server.close();
  }
}

function fixture(saved = true, runtimeConfig = runtime, progressiveDisclosure?: boolean) {
  const orca = { progressiveDisclosure, savedTeams: vi.fn(), isSavedTeamsSupported: () => saved, readReport: vi.fn() } as unknown as OrcaMcpDeps;
  const providers = createLiziMcpProviders({ orca });
  const model = 'claude-sonnet-4-6';
  const sessionId = 'same-task';
  const agent = new ClaudeCodeAgent({
    logger, runtimeConfig, binaryPath: process.execPath, mcpProviders: providers,
    auth: {
      getState: async () => ({ authenticated: true }), getAuthEnv: async () => ({ CLAUDE_CONFIG_DIR: workingDir }),
      logout: async () => {}, triggerLogin: async () => ({ authenticated: true }),
    },
  });
  const opts: MakerSessionCreateOpts = { id: sessionId, agentKind: 'claude-code', workingDir, model };
  async function start(providerId: string, role: 'lead' | 'worker' | null = 'lead', next?: string) {
    delete opts.vendorOptions;
    delete opts.orcaRole;
    await preparePersistedOrcaSessionStart(sessionId, opts, {
      getSessionRole: async () => role, getWorkerLink: async () => ({ workerId: 'w', teamId: 't', leadSessionId: 'l' }),
      warn: vi.fn(),
    });
    const closed = Promise.withResolvers<void>();
    const setMcpServers = vi.fn(async (_servers: Record<string, { instance: McpServer }>) => ({ errors: {} }));
    sdk.query.mockReturnValue({
      setMcpServers,
      async *[Symbol.asyncIterator]() { await closed.promise; },
      close: () => closed.resolve(),
    });
    const handle = await agent.startSession({
      sessionId, workingDir, model, providerId, userPrompt: opts.userPrompt, vendorOptions: opts.vendorOptions,
      botRuntimeProfile: opts.botRuntimeProfile, botProfileContextPrompt: opts.botProfileContextPrompt,
      resumeSessionId: opts.resumeSessionId, permissionMode: 'default',
    });
    try {
      const { options } = sdk.query.mock.calls.at(-1)![0];
      if (opts.resumeSessionId) expect(options.resume).toBe(opts.resumeSessionId);
      opts.resumeSessionId = 'previous-history';
      if (next) {
        expect(await handle.requiresModelSwitchRebuild!(model, { providerId: next })).toBe(true);
      }
      const search = options.env.ENABLE_TOOL_SEARCH;
      const list = await tools(options.mcpServers.cindy_orca.instance);
      if (next) {
        options.env.ENABLE_TOOL_SEARCH = search === 'false' ? 'true' : 'false';
        await handle.syncMcpServers!();
        const synced = setMcpServers.mock.calls.at(-1)?.[0].cindy_orca;
        expect(synced).toBeDefined();
        const updated = await tools(synced!.instance);
        expect(updated).toHaveLength(search === 'false' ? (saved ? 28 : 25) : (saved ? 5 : 3));
      }
      return { prompt: options.systemPrompt, list, search };
    } finally {
      await handle.close();
    }
  }
  return { start, orca, providers, opts };
}

function expectedPrompt(userPrompt: string) {
  return { type: 'preset', preset: 'claude_code', append: [
    runtime.answerDeliveryPrompt, runtime.systemPrompt, userPrompt,
  ].join('\n\n') };
}

it.each([true, false])('switches both ways on resume and preserves every approval (saved teams %s)', async saved => {
  const { start, orca } = fixture(saved);
  const flat = await tools(createOrcaMcpServer(orca, { agentKind: 'claude-code', workingDir }));
  expect(flat).toHaveLength(saved ? 28 : 25);
  const first = await start('anthropic', 'lead', 'custom');
  expect(first.prompt).toEqual(expectedPrompt(lead));
  expect(JSON.stringify(first.list)).toBe(JSON.stringify(flat));
  const second = await start('custom', 'lead', 'compatible');
  expect(second.search).toBe('false');
  const names = second.list.map(tool => tool.name);
  expect(names).toEqual(saved ? compact : compact.slice(0, 3));
  expect(second.prompt).toEqual(expectedPrompt(lead + '\n' + discovery));
  const policy = (toolName: string, toolParams: Record<string, unknown>) =>
    getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_orca', toolName, toolParams });
  for (const { name } of flat) {
    const actual = names.includes(name) ? policy(name, {}) : policy('call_tool', { name, args: {} });
    expect(actual, name).toBe(policy(name, {}));
  }
  expect(await start('compatible')).toEqual(first);
});

it('uses the final override in both directions and adds guidance only to the Lead on promotion', async () => {
  const { start, orca } = fixture();
  const flat = await tools(createOrcaMcpServer(orca, { agentKind: 'claude-code', workingDir }));
  sdk.override.mockReturnValue('false');
  const worker = await start('compatible', 'worker');
  expect(worker.prompt.append).not.toContain(discovery);
  const promoted = await start('compatible');
  expect(promoted.prompt).toEqual(expectedPrompt(lead + '\n' + discovery));
  expect(promoted.list.map(tool => tool.name)).toEqual(compact);
  for (const mode of ['auto', 'auto:10', 'true']) {
    sdk.override.mockReturnValue(mode);
    const full = await start('custom');
    expect(full.prompt).toEqual(expectedPrompt(lead));
    expect(JSON.stringify(full.list)).toBe(JSON.stringify(flat));
  }
});

it('guides companion Leads on compact routes without exposing isolated project instructions', async () => {
  const { start, opts } = fixture();
  const context = 'Invite a teammate with create_worker or create_workers on server cindy_orca.';
  opts.botProfileContextPrompt = context;
  opts.botRuntimeProfile = {
    botId: 'companion', profileVersion: 1,
    skillPolicy: { mode: 'allowlist', configured: [], catalog: [] },
    mcpPolicy: { mode: 'allowlist', configured: ['cindy_orca'], catalog: [{ name: 'cindy_orca', source: 'builtin' }] },
    toolsetPolicy: { mode: 'allowlist', configured: [], catalog: [] },
  };
  const isolated = await start('custom');
  expect(isolated.list.map(tool => tool.name)).toEqual(compact);
  expect(isolated.prompt.append).toBe([runtime.answerDeliveryPrompt, context, discovery].join('\n\n'));
  const full = await start('anthropic');
  expect(full.list).toHaveLength(28);
  expect(full.prompt.append).toBe([runtime.answerDeliveryPrompt, context].join('\n\n'));
  opts.botRuntimeProfile.projectContext = true;
  const project = await start('custom');
  expect(project.list.map(tool => tool.name)).toEqual(compact);
  expect(project.prompt.append).toBe([runtime.answerDeliveryPrompt, context, runtime.systemPrompt, lead + '\n' + discovery].join('\n\n'));
});

it('keeps an ordinary session compact without adding Lead instructions', async () => {
  const result = await fixture().start('custom', null);
  expect(result.list.map(tool => tool.name)).toEqual(compact);
  expect(result.prompt.append).not.toContain(discovery);
});

it('does not advertise discovery if the provider explicitly requires the full list', async () => {
  const result = await fixture(true, runtime, false).start('custom');
  expect(result.list).toHaveLength(28);
  expect(result.prompt).toEqual(expectedPrompt(lead));
});

it('retains the original prompt and tools when Tool Search is unset or unknown', async () => {
  const { start, orca } = fixture(true, {
    systemPrompt: runtime.systemPrompt, answerDeliveryPrompt: runtime.answerDeliveryPrompt,
  });
  const flat = await tools(createOrcaMcpServer(orca, { agentKind: 'claude-code', workingDir }));
  for (const mode of [undefined, 'unknown']) {
    vi.stubEnv('ENABLE_TOOL_SEARCH', mode);
    const result = await start('custom');
    expect(result.prompt).toEqual(expectedPrompt(lead));
    expect(result.list).toEqual(flat);
  }
});

it.each(['codex', 'pi', 'acp'] as const)('preserves %s Orca definitions and role instructions', async agentKind => {
  const { orca, providers } = fixture();
  const opts: MakerSessionCreateOpts = { id: 'original', agentKind, workingDir, model: 'model', vendorOptions: { orcaRole: 'lead' } };
  await preparePersistedOrcaSessionStart('original', opts, { getSessionRole: vi.fn(), getWorkerLink: vi.fn(), warn: vi.fn() });
  const pi = '\nFor a named Orca tool, inspect its schema once with cindy_mcp_list_tools using both server and tool, then invoke it with cindy_mcp_call_tool.';
  expect(opts.userPrompt).toBe(lead + (agentKind === 'pi' ? pi : ''));
  const ctx = { agentKind, workingDir, vendorOptions: opts.vendorOptions, claudeToolSearch: 'false' };
  const config = providers[0]!.toClaudeSdkConfig(ctx) as { instance: McpServer };
  const original = createOrcaMcpServer(orca, { ...ctx, agentKind: agentKind === 'acp' ? 'claude-code' : agentKind },
    agentKind === 'codex' ? { progressiveDisclosure: true, directTools: direct } : {});
  expect(JSON.stringify(await tools(config.instance))).toBe(JSON.stringify(await tools(original)));
});
