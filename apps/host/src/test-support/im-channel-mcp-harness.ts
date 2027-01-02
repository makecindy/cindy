import os from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { LiziMcpProvider, LiziMcpSessionContext } from '@cindy/mcps';
import type { CurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import type { PluginRegistry } from '../../../desktop/src/main/maker-host/plugins/plugin-registry.js';
import type { ProfileHold } from '../agent/profile-hold.js';
import type { HostImCallerPorts, HostImInputState, HostImSessionRow } from '../assembly/im-channel-caller.js';

export function createFakePluginRegistry(disabledIds: ReadonlySet<string> = new Set()): PluginRegistry {
  return {
    getPlugins: () => [
      { id: 'wechat', name: 'Personal WeChat', description: 'Send proactive messages to known personal WeChat contacts' },
    ],
    isEnabled: (id: string) => !disabledIds.has(id),
  } as unknown as PluginRegistry;
}

export interface CallerHarnessOptions {
  row?: HostImSessionRow | null;
  workingDir?: string;
  remoteHostId?: string;
  vendorOptions?: Record<string, unknown>;
  authorizePath?: HostImCallerPorts['authorizePath'];
  disabledPlugins?: ReadonlySet<string>;
}

export function createHarness(options: CallerHarnessOptions = {}) {
  let hostCurrent = true;
  let boundaryPending = false;
  let ownerScope = 'owner-1:gen-1';
  let hold: ProfileHold | null = null;
  let holdGen = 1;
  let dbSnapshot: CurrentDbClientSnapshot | null = {
    client: {} as DbClient,
    clientEpoch: 1,
    userId: 'owner-1',
  } as unknown as CurrentDbClientSnapshot;
  let sessionInstanceId = 'inst-1';
  let inputState: HostImInputState = {
    boundary: 'b-1',
    key: 'k-1',
    ownerInput: true,
    accountScoped: true,
    groupInput: false,
  };
  let accountScoped = true;
  let sharedGuest = false;
  let sharedTaskActive = false;
  let sessionRow: HostImSessionRow | null = options.row === undefined
    ? {
        source: 'desktop',
        status: 'active',
        botId: null,
        botRole: null,
        botRouteKey: null,
        botArchivedAt: null,
        botStatus: null,
      }
    : options.row;

  const authorizePathCalls: Array<{ path: string; toolName: string; operation: string }> = [];
  let authorizePathDecision: { allowed: boolean; isCurrent?: () => boolean; onAuthorize?: () => void | Promise<void> } = { allowed: true };

  const context: LiziMcpSessionContext = {
    agentKind: 'claude-code',
    workingDir: options.workingDir ?? os.tmpdir(),
    sessionId: 'sess-1',
    sessionInstanceId: 'inst-1',
    ...(options.remoteHostId ? { remoteHostId: options.remoteHostId } : {}),
    ...(options.vendorOptions ? { vendorOptions: options.vendorOptions } : {}),
  };

  const ports: HostImCallerPorts = {
    current: () => hostCurrent,
    profileHold: () => hold,
    holdGeneration: () => holdGen,
    getSession: (id) => (id === 'sess-1' ? { instanceId: sessionInstanceId } : undefined),
    getInputState: () => ({ ...inputState }),
    isActiveInputAccountScoped: () => accountScoped,
    isSharedGuestTurnActive: () => sharedGuest,
    isSessionSharedTaskActive: () => sharedTaskActive,
    getDb: () => dbSnapshot,
    getActiveOwnerScopeKey: () => ownerScope,
    isBoundaryPending: () => boundaryPending,
    loadSessionRow: async () => sessionRow,
    authorizePath: options.authorizePath ?? (async (req) => {
      authorizePathCalls.push({ path: req.path, toolName: req.toolName, operation: req.operation });
      await authorizePathDecision.onAuthorize?.();
      return authorizePathDecision.allowed
        ? { allowed: true, isCurrent: authorizePathDecision.isCurrent }
        : { allowed: false, reason: 'denied-by-fixture' };
    }),
  };

  return {
    ports,
    context,
    authorizePathCalls,
    setHostCurrent: (v: boolean) => { hostCurrent = v; },
    setBoundaryPending: (v: boolean) => { boundaryPending = v; },
    setOwnerScope: (v: string) => { ownerScope = v; },
    setHold: (v: ProfileHold | null) => { hold = v; if (v) holdGen += 1; },
    bumpHoldGen: () => { holdGen += 1; },
    rotateDb: () => {
      dbSnapshot = { client: {} as DbClient, clientEpoch: 2, userId: 'owner-1' } as unknown as CurrentDbClientSnapshot;
    },
    setSessionInstanceId: (v: string) => { sessionInstanceId = v; },
    setInputState: (patch: Partial<HostImInputState>) => { inputState = { ...inputState, ...patch }; },
    setAccountScoped: (v: boolean) => { accountScoped = v; },
    setSharedGuest: (v: boolean) => { sharedGuest = v; },
    setSharedTaskActive: (v: boolean) => { sharedTaskActive = v; },
    setSessionRow: (v: HostImSessionRow | null) => { sessionRow = v; },
    setAuthorizePathDecision: (v: { allowed: boolean; isCurrent?: () => boolean; onAuthorize?: () => void | Promise<void> }) => {
      authorizePathDecision = v;
    },
    pluginRegistry: () => createFakePluginRegistry(options.disabledPlugins),
  };
}

export async function connectProvider(provider: LiziMcpProvider, ctx: LiziMcpSessionContext) {
  const sdk = provider.toClaudeSdkConfig(ctx) as { type: 'sdk'; instance: import('@modelcontextprotocol/sdk/server/mcp.js').McpServer };
  const client = new Client({ name: 'im-channel-test', version: '0.0.0' });
  const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
  await Promise.all([sdk.instance.connect(serverTx), client.connect(clientTx)]);
  return {
    client,
    listTools: async () => (await client.listTools()).tools.map((tool) => tool.name),
    callTool: async (name: string, args: Record<string, unknown> = {}) => {
      const output = await client.callTool({ name, arguments: args });
      const raw = (output.content as Array<{ type: string; text: string }>)[0]?.text ?? '{}';
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        body = { raw };
      }
      return { isError: output.isError === true, body, raw };
    },
    close: async () => {
      await client.close();
      await sdk.instance.close();
    },
  };
}
