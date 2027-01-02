import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeCodeAgent, type Logger } from '@cindy/maker-core';
import { createLiziMcpProviders, createOrcaMcpServer, type OrcaMcpDeps } from '@cindy/mcps';
import { renderOrcaLeadSystemPrompt } from '@cindy/orca-workflow';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { hydrateBotProfileRuntime } from '../../maker-ipc/botProfileRuntime.js';
import { knownNonOrcaSessionIds } from '../../maker-ipc/orcaMcpHydrationCache.js';
import { appendOrcaDiscoveryPrompt, preparePersistedOrcaSessionStart } from '../../maker-ipc/orcaSessionStartOptions.js';
import type { MakerSessionCreateOpts } from '../../maker-ipc/sessionRequest.js';
import { getDesktopMcpToolApprovalPolicy } from '../mcp-tool-approval-policy.js';
import { createAgentRuntimeConfigs } from '../runtimeConfigsCore.js';

const sdk = vi.hoisted(() => ({ query: vi.fn(), override: vi.fn() }));
const botDb = vi.hoisted(() => ({ rows: [] as unknown[][] }));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: sdk.query, forkSession: vi.fn() }));
vi.mock('../claude-user-tool-search.js', () => ({ readUserToolSearchOverride: sdk.override }));
vi.mock('../active-catalog.js', () => ({ getActiveCatalog: () => ({ providers: [
  { id: 'compatible', auth: {}, routing: { 'claude-code': { supportsDeferredTools: true } } },
] }) }));
vi.mock('../claude-native-auth.js', () => ({ hasClaudeNativeLogin: () => false }));
vi.mock('../subagent-model-settings-store.js', () => ({ readSubagentModelSettings: () => ({}) }));
vi.mock('../../localDb/client/current.js', () => ({ getDbClient: () => ({ drizzle: { select: () => {
  const q: Record<string, unknown> = {};
  for (const method of ['from', 'innerJoin', 'leftJoin', 'where', 'orderBy']) q[method] = () => q;
  q.limit = async () => botDb.rows.shift() ?? [];
  return q;
} }, tx: async () => undefined }) }));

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

type InspectOrca = (client: Client, list: Tool[]) => Promise<void>;

async function tools(server: McpServer, inspect?: InspectOrca) {
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'orca-discovery', version: '1' });
  await Promise.all([client.connect(ct), server.connect(st)]);
  try {
    const list = (await client.listTools()).tools;
    await inspect?.(client, list);
    return list;
  } finally {
    await client.close();
    await server.close();
  }
}

async function callOrca(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError, name).not.toBe(true);
  const content = (result.content as Array<{ type: string; text?: string }>).find(item => item.type === 'text');
  if (!content?.text) throw new Error(`No text returned by ${name}`);
  return JSON.parse(content.text);
}

function explainsOrcaDiscovery(prompt: string): boolean {
  const orca = prompt.split(/\n\s*\n/).filter(paragraph => /cindy_orca|\borca\b/i.test(paragraph)).join('\n\n');
  return orca.includes('list_tools') && orca.includes('call_tool');
}

function seedCompanionWorkerProfile() {
  botDb.rows = [
    [{ botId: 'companion', role: 'collab', routeKey: null, profileVersion: 1 }],
    [{ displayName: '同伴', description: '协同伙伴', status: 'active' }],
    [{ identitySource: '', capabilitiesJson: JSON.stringify({
      memory: false, mcpMode: 'allowlist', mcpServers: ['cindy_orca', 'orca_worker_bridge'],
      toolsetMode: 'allowlist', toolsets: [],
    }) }],
    [],
  ];
}

function fixture(saved = true, runtimeConfig = runtime, progressiveDisclosure?: boolean) {
  const authorizeCall = vi.fn<NonNullable<OrcaMcpDeps['authorizeCall']>>(async () => ({ ok: true }));
  const orca = {
    progressiveDisclosure,
    savedTeams: vi.fn(),
    isSavedTeamsSupported: () => saved,
    readReport: vi.fn(),
    authorizeCall,
    startTeam: async () => ({ ok: true, teamId: 'team-1', workerPermissionMode: 'auto', reused: false }),
    steerWorkerQueuedMessage: async ({ queuedMessageId }) => ({
      ok: true, workerId: 'w', queuedMessageId, delivery: 'steered',
    }),
  } satisfies Partial<OrcaMcpDeps>;
  const orcaDeps = orca as unknown as OrcaMcpDeps;
  const providers = createLiziMcpProviders({ orca: orcaDeps });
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
  async function start(
    providerId: string,
    role: 'lead' | 'worker' | null = 'lead',
    { next, collab = false, botWorker = false, inspect }: {
      next?: string; collab?: boolean; botWorker?: boolean; inspect?: InspectOrca;
    } = {},
  ) {
    delete opts.vendorOptions;
    delete opts.orcaRole;
    await preparePersistedOrcaSessionStart(sessionId, opts, {
      getSessionRole: async () => role, getWorkerLink: async () => ({ workerId: 'w', teamId: 't', leadSessionId: 'l' }),
      warn: vi.fn(),
    });
    if (collab) {
      appendOrcaDiscoveryPrompt(opts, { workingDir, workspaceKind: 'project', source: 'desktop' },
        () => true, () => false);
    }
    if (botWorker) {
      seedCompanionWorkerProfile();
      await hydrateBotProfileRuntime(opts, {
        listMcpServers: async () => [
          { name: 'cindy_orca', source: 'builtin' as const },
          { name: 'orca_worker_bridge', source: 'builtin' as const },
        ],
        listToolsets: async () => [],
      }, { persistSnapshot: false });
    }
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
      const list = await tools(options.mcpServers.cindy_orca.instance, inspect);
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
  return { start, orca: orcaDeps, providers, opts, authorizeCall };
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
  const first = await start('anthropic', 'lead', { next: 'custom' });
  expect(first.prompt).toEqual(expectedPrompt(lead));
  expect(JSON.stringify(first.list)).toBe(JSON.stringify(flat));
  const second = await start('custom', 'lead', { next: 'compatible' });
  expect(second.search).toBe('false');
  const names = second.list.map(tool => tool.name);
  expect(names).toEqual(saved ? compact : compact.slice(0, 3));
  expect(JSON.stringify(second.list)).not.toMatch(/defer_loading|tool_reference/);
  expect(second.prompt).toEqual(expectedPrompt(lead + '\n' + discovery));
  const policy = (toolName: string, toolParams: Record<string, unknown>) =>
    getDesktopMcpToolApprovalPolicy({ serverName: 'cindy_orca', toolName, toolParams });
  for (const { name } of flat) {
    const actual = names.includes(name) ? policy(name, {}) : policy('call_tool', { name, args: {} });
    expect(actual, name).toBe(policy(name, {}));
  }
  expect(await start('compatible')).toEqual(first);
});

it('uses the final override in both directions and provides Lead guidance on promotion', async () => {
  const { start, orca } = fixture();
  const flat = await tools(createOrcaMcpServer(orca, { agentKind: 'claude-code', workingDir }));
  sdk.override.mockReturnValue('false');
  const worker = await start('compatible', 'worker');
  expect(worker.prompt.append).toContain('orca_worker_bridge');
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

it('shows ordinary Claude tasks how to discover and call start_team when collaboration is available', async () => {
  const { start, authorizeCall, opts } = fixture();
  const result = await start('custom', null, {
    collab: true,
    inspect: async client => {
      const overview = await callOrca(client, 'list_tools', {});
      expect(overview).toMatchObject({
        ok: true,
        common_tools: expect.arrayContaining([
          expect.objectContaining({ name: 'start_team', inputSchema: expect.any(Object) }),
        ]),
      });
      expect(await callOrca(client, 'call_tool', { name: 'start_team', args: { worker_permission_mode: 'auto' } }))
        .toMatchObject({ ok: true, team_id: 'team-1' });
    },
  });
  expect(result.search).toBe('false');
  expect(result.list.map(tool => tool.name)).toEqual(expect.arrayContaining(['list_tools', 'call_tool']));
  expect(result.list.map(tool => tool.name)).not.toContain('start_team');
  expect(authorizeCall).toHaveBeenCalledWith(expect.objectContaining({
    sessionId: opts.id, server: 'cindy_orca', tool: 'start_team', args: { worker_permission_mode: 'auto' },
  }));
  expect(result.prompt.append).toContain('start_team');
  expect(explainsOrcaDiscovery(result.prompt.append), 'ordinary prompt explains Orca discovery for start_team').toBe(true);
});

it('shows compact Claude Workers how to steer their queued Lead messages', async () => {
  const { start, authorizeCall, opts } = fixture();
  const tool = 'steer_queued_message';
  const args = { queued_message_id: 'q-1' };
  const result = await start('custom', 'worker', {
    inspect: async (client, list) => {
      const direct = list.some(entry => entry.name === tool);
      if (!direct) {
        expect(await callOrca(client, 'list_tools', { name: tool }))
          .toMatchObject({ ok: true, tool: { name: tool, inputSchema: expect.any(Object) } });
      }
      const steered = direct
        ? await callOrca(client, tool, args)
        : await callOrca(client, 'call_tool', { name: tool, args });
      expect(steered).toMatchObject({ ok: true, queued_message_id: 'q-1', delivery: 'steered' });
    },
  });
  expect(result.search).toBe('false');
  expect(authorizeCall).toHaveBeenCalledWith(expect.objectContaining({
    sessionId: opts.id, server: 'cindy_orca', tool, args,
  }));
  expect(result.prompt.append).toContain(tool);
  expect(result.prompt.append).toContain('send_to_lead');
  expect(result.list.length).toBeLessThanOrEqual(compact.length);
  if (!result.list.some(entry => entry.name === tool)) {
    expect(explainsOrcaDiscovery(result.prompt.append), 'Worker prompt explains Orca discovery for queue steering').toBe(true);
  }
});

it('shows compact companion Workers without project mode how to steer queued Lead messages', async () => {
  const { start, authorizeCall, opts } = fixture();
  const tool = 'steer_queued_message';
  const args = { queued_message_id: 'q-1' };
  const compactWorker = await start('custom', 'worker', {
    botWorker: true,
    inspect: async (client, list) => {
      const direct = list.some(entry => entry.name === tool);
      if (!direct) {
        expect(await callOrca(client, 'list_tools', { name: tool }))
          .toMatchObject({ ok: true, tool: { name: tool, inputSchema: expect.any(Object) } });
      }
      const steered = direct
        ? await callOrca(client, tool, args)
        : await callOrca(client, 'call_tool', { name: tool, args });
      expect(steered).toMatchObject({ ok: true, queued_message_id: 'q-1', delivery: 'steered' });
    },
  });
  expect(opts.botRuntimeProfile?.projectContext).toBeUndefined();
  expect(opts.botRuntimeProfile?.mcpPolicy.configured).toEqual(expect.arrayContaining(['cindy_orca', 'orca_worker_bridge']));
  expect(compactWorker.search).toBe('false');
  expect(compactWorker.list.length).toBeLessThanOrEqual(compact.length);
  expect(authorizeCall).toHaveBeenCalledWith(expect.objectContaining({
    sessionId: opts.id, server: 'cindy_orca', tool, args,
  }));
  expect(compactWorker.prompt.append).not.toContain('worker_id=w');
  expect(compactWorker.prompt.append).toContain('send_to_lead');
  expect(compactWorker.prompt.append).toContain(tool);
  expect(explainsOrcaDiscovery(compactWorker.prompt.append),
    'companion Worker prompt explains Orca discovery for queue steering').toBe(true);
  const nativeWorker = await start('anthropic', 'worker', { botWorker: true });
  expect(nativeWorker.list).toHaveLength(28);
  expect(nativeWorker.list.map(tool => tool.name)).toContain(tool);
  expect(explainsOrcaDiscovery(nativeWorker.prompt.append)).toBe(false);
});

it('keeps the ordinary collaboration prompt and direct start_team on native routes', async () => {
  const { start, opts } = fixture();
  const result = await start('compatible', null, { collab: true });
  expect(result.search).toBe('true');
  expect(result.prompt).toEqual(expectedPrompt(opts.userPrompt!));
  expect(result.prompt.append).toContain('start_team');
  expect(result.list).toHaveLength(28);
  expect(result.list.map(tool => tool.name)).toContain('start_team');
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
