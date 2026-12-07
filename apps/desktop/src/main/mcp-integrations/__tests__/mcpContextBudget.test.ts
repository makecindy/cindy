/**
 * CI MCP context budget & session-gating regression guard (Batch 0 + Batch 1).
 *
 * Uses real production server builders (`createLiziMcpProviders`,
 * `createCindyGhostsMcpServer`, `createOrcaWorkerBridgeMcpProvider`) and real
 * `tools/list` wire payloads to assert:
 *   1. `ghost_list` omits the duplicated `<ghost-roster>` for engines whose host
 *      injects `<ghost-roster>` in system/developer/briefing prompts, while
 *      preserving it for external / non-host-prompted callers.
 *   2. Codex & Pi session-level gating keeps `orca_worker_bridge` out of
 *      ordinary/Lead sessions and hides unbound `cindy_slack`.
 *   3. Total built-in ordinary-task MCP `tools/list` UTF-8 bytes stay within a
 *      tracked budget ceiling so future schema additions cannot silently bloat
 *      every session's context window.
 *   4. `CONTEXT_CAPABILITY_MATRIX` stays consistent with `sessionMcpGating`.
 */
import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createCindyGhostsMcpServer, type CindyGhostsMcpDeps } from 'cindy-tools';
import { createLiziMcpProviders, type OrcaMcpDeps, type SshMcpDeps } from '@cindy/mcps';
import { createOrcaWorkerBridgeMcpProvider } from '@cindy/orca-workflow';
import {
  CONTEXT_CAPABILITY_ENGINES,
  CONTEXT_CAPABILITY_MATRIX,
  lookupContextCapability,
  measureMcpToolListBytes,
  measureUtf8Bytes,
  type Logger,
} from '@cindy/maker-core';
import {
  engineInjectsSystemGhostRoster,
  isOrcaWorkerVendorOptions,
  isSlackSessionEnabled,
} from '../sessionMcpGating.js';

function noopLogger(): Logger {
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
  return logger;
}

async function listServerTools(server: McpServer) {
  const client = new Client({ name: 'mcp-context-budget-guard', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  try {
    const res = await client.listTools();
    return res.tools;
  } finally {
    await client.close();
    await server.close();
  }
}

function makeRealisticRoster(count: number) {
  return Array.from({ length: count }, (_, idx) => ({
    id: `plugin-${idx + 1}`,
    namespace: null,
    name: `Plugin ${idx + 1} (公开市场)`,
    command: `plugin-${idx + 1}`,
    recall: `用于演示场景 ${idx + 1} 的插件召回线索：查询、编辑、发布与同步业务数据，避免回落裸命令行直连。`,
  }));
}

function makeGhostDeps(rosterItems: ReturnType<typeof makeRealisticRoster>): CindyGhostsMcpDeps {
  return {
    getRosterItems: () => rosterItems,
    listAwakeGhosts: async () => [],
    getAwakeGhost: async () => ({ ok: false, errorCode: 'GHOST_NOT_FOUND', message: 'not found' }),
    readGhostManual: async () => ({ ok: false, errorCode: 'GHOST_NOT_FOUND', message: 'not found' }) as never,
    callGhostTool: async () => ({ ok: false, errorCode: 'GHOST_NOT_FOUND', message: 'not found' }),
    forgeGuide: async () => '',
    forgeScaffold: async () => ({ ok: false, errorCode: 'INTERNAL', message: 'unused' }) as never,
    forgePack: async () => ({ ok: false, errorCode: 'INTERNAL', message: 'unused' }) as never,
    forgeInstall: async () => ({ ok: false, errorCode: 'INTERNAL', message: 'unused' }) as never,
    forgePublish: async () => ({ ok: false, errorCode: 'INTERNAL', message: 'unused' }) as never,
    forgePublishStatus: async () => ({ ok: false, errorCode: 'INTERNAL', message: 'unused' }) as never,
  };
}

/**
 * Budget ceiling for core default-mounted built-in MCP servers in an ordinary
 * task (`cindy` without duplicated roster + `cindy_helper` + `cindy_scheduler`
 * + `cindy_ssh` + `cindy_docs` + `cindy_orca`).
 *
 * Tighten this ceiling downward as Batch 2/3 slims tool descriptions/schemas;
 * do not bump it casually without reviewing the measured per-server breakdown.
 */
const ORDINARY_TASK_CORE_MCP_TOOLS_MAX_BYTES = 120_000;
const GHOST_LIST_DESCRIPTION_WITHOUT_ROSTER_MAX_BYTES = 2_200;

describe('MCP context budget & capability matrix guard', () => {
  it('omits duplicated <ghost-roster> from ghost_list for host-prompted engines and keeps description compact', async () => {
    const realisticRoster = makeRealisticRoster(15);

    const externalServer = createCindyGhostsMcpServer(makeGhostDeps(realisticRoster));
    const externalTools = await listServerTools(externalServer);
    const externalGhostList = externalTools.find((tool) => tool.name === 'ghost_list');
    expect(externalGhostList?.description).toContain('<ghost-roster>');
    const withRosterBytes = measureUtf8Bytes(externalGhostList?.description);
    expect(withRosterBytes).toBeGreaterThan(2_500);

    for (const engine of CONTEXT_CAPABILITY_ENGINES) {
      expect(engineInjectsSystemGhostRoster(engine)).toBe(true);
      const conditionedServer = createCindyGhostsMcpServer(
        makeGhostDeps(engineInjectsSystemGhostRoster(engine) ? [] : realisticRoster),
      );
      const conditionedTools = await listServerTools(conditionedServer);
      const ghostList = conditionedTools.find((tool) => tool.name === 'ghost_list');
      expect(ghostList?.description).not.toContain('<ghost-roster>');
      const withoutRosterBytes = measureUtf8Bytes(ghostList?.description);
      expect(withoutRosterBytes).toBeLessThanOrEqual(GHOST_LIST_DESCRIPTION_WITHOUT_ROSTER_MAX_BYTES);
      expect(withRosterBytes - withoutRosterBytes).toBeGreaterThan(2_000);
    }
    expect(engineInjectsSystemGhostRoster('external-mcp-client')).toBe(false);
  });

  it('keeps ordinary-task core built-in MCP tools/list bytes within CI budget and excludes worker/unbound-slack servers', async () => {
    let slackBound = false;
    const logger = noopLogger();
    const providers = [
      ...createLiziMcpProviders({
        xdtHelper: {},
        scheduler: { getScheduler: () => null as never },
        ssh: {
          getPool: async () => null as never,
          ensureReady: async () => {},
          addHost: async () => ({ ok: false }) as never,
          reloadConfig: async () => {},
          redactSensitiveText: (text: string) => text,
        } as unknown as SshMcpDeps,
        docs: {},
        orca: {
          startTeam: vi.fn(),
          createWorker: vi.fn(),
          sendToWorker: vi.fn(),
          interruptWorker: vi.fn(),
          getWorkerStatus: vi.fn(),
          listWorkerQueue: vi.fn(),
          updateQueuedMessage: vi.fn(),
          cancelQueuedMessage: vi.fn(),
          mergeQueuedMessages: vi.fn(),
          steerQueuedMessage: vi.fn(),
          moveQueuedMessage: vi.fn(),
          listWorkers: vi.fn(),
          switchFocus: vi.fn(),
          idleWorker: vi.fn(),
          endTeam: vi.fn(),
          archiveWorker: vi.fn(),
          updateWorker: vi.fn(),
          setWorkerRuntime: vi.fn(),
          listAvailableModels: vi.fn(),
          getWorkspaceInfo: vi.fn(),
          readWorker: vi.fn(),
        } as unknown as OrcaMcpDeps,
        slackHook: {
          getBridge: () => ({
            availability: () => ({ connected: slackBound, bound: slackBound, serverSupportsTools: slackBound }),
            callTool: async () => ({ ok: true as const, result: {} }),
          }),
        },
      }),
      createOrcaWorkerBridgeMcpProvider({
        logger,
        getMaker: () => {
          throw new Error('not called during tool listing');
        },
        persistUserMessage: async () => {},
        wireSession: () => undefined,
      }),
    ];

    // Verify per-session gating decisions match ordinary vs worker vs bound-slack sessions.
    expect(isOrcaWorkerVendorOptions({})).toBe(false);
    expect(isOrcaWorkerVendorOptions({ orcaRole: 'lead' })).toBe(false);
    expect(isOrcaWorkerVendorOptions({ orcaRole: 'worker' })).toBe(true);
    expect(isOrcaWorkerVendorOptions({ orcaRemoteWorker: true })).toBe(true);
    expect(isSlackSessionEnabled(providers, 'codex', { workingDir: '/repo' })).toBe(false);
    expect(isSlackSessionEnabled(providers, 'pi', { workingDir: '/repo' })).toBe(false);
    slackBound = true;
    expect(isSlackSessionEnabled(providers, 'codex', { workingDir: '/repo' })).toBe(true);
    expect(isSlackSessionEnabled(providers, 'pi', { workingDir: '/repo' })).toBe(true);
    slackBound = false;

    const ordinaryCtx = {
      agentKind: 'codex' as const,
      workingDir: '/repo',
      sessionId: 'budget-ordinary',
      vendorOptions: {},
    };
    const breakdown: Record<string, { toolCount: number; totalBytes: number }> = {};
    let totalBytes = 0;

    // Include the conditioned `cindy` gateway server (as wired in Desktop/Host).
    const cindyServer = createCindyGhostsMcpServer(makeGhostDeps([]));
    const cindyTools = await listServerTools(cindyServer);
    const cindyFootprint = measureMcpToolListBytes(cindyTools);
    breakdown.cindy = { toolCount: cindyFootprint.toolCount, totalBytes: cindyFootprint.totalBytes };
    totalBytes += cindyFootprint.totalBytes;

    for (const provider of providers) {
      if (provider.name === 'orca_worker_bridge' && !isOrcaWorkerVendorOptions(ordinaryCtx.vendorOptions)) continue;
      if (provider.name === 'cindy_slack' && !isSlackSessionEnabled(providers, 'codex', ordinaryCtx)) continue;
      const sdk = await provider.toClaudeSdkConfig?.(ordinaryCtx) as { type?: string; instance?: McpServer } | null;
      if (!sdk || sdk.type !== 'sdk' || !sdk.instance) continue;
      const tools = await listServerTools(sdk.instance);
      const footprint = measureMcpToolListBytes(tools);
      breakdown[provider.name] = { toolCount: footprint.toolCount, totalBytes: footprint.totalBytes };
      totalBytes += footprint.totalBytes;
    }

    expect(Object.keys(breakdown).sort()).toEqual([
      'cindy',
      'cindy_docs',
      'cindy_helper',
      'cindy_orca',
      'cindy_scheduler',
      'cindy_ssh',
    ]);
    expect(
      totalBytes,
      `Ordinary-task core MCP tools/list exceeded budget (${totalBytes} > ${ORDINARY_TASK_CORE_MCP_TOOLS_MAX_BYTES}). Breakdown: ${JSON.stringify(breakdown)}`,
    ).toBeLessThanOrEqual(ORDINARY_TASK_CORE_MCP_TOOLS_MAX_BYTES);
  });

  it('aligns CONTEXT_CAPABILITY_MATRIX with runtime host-roster and worker-bridge helpers', () => {
    for (const row of CONTEXT_CAPABILITY_MATRIX) {
      if (row.sessionType === 'ordinary' || row.sessionType === 'orca-lead' || row.sessionType === 'orca-worker') {
        expect(row.systemPromptInjectsGhostRoster).toBe(engineInjectsSystemGhostRoster(row.engine));
      }
      expect(row.mountsOrcaWorkerBridge).toBe(
        row.sessionType === 'orca-worker' && isOrcaWorkerVendorOptions({ orcaRole: 'worker' }),
      );
    }
    expect(lookupContextCapability('codex', 'review').hasCindyHelper).toBe('no');
    expect(lookupContextCapability('codex', 'remote-ssh').hasCindyHelper).toBe('no');
    expect(lookupContextCapability('acp', 'ordinary').hasCindyHelper).toBe('conditional');
  });
});
