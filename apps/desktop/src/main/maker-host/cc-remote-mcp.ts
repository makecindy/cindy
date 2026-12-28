import fs from 'node:fs';
import path from 'node:path';

import { app } from 'electron';
import type { RemoteHost } from '@cindy/maker-remote-ssh';

import type { CodexHttpBridge } from '../mcp-integrations/codexHttpBridge.desktop.js';
import {
  computeRemoteMcpFingerprint,
  selectRemoteInjectableServerNames,
  withMcpRouteIdentity,
} from '../mcp-integrations/codexHttpBridge.desktop.js';
import { getRemoteMcpBridgeToken } from '../mcp-integrations/remoteMcpBridgeToken.js';
import { isFrozenBuiltinPluginAllowed } from '../mcp-integrations/codexBuiltinToolPolicy.js';
import { getRemoteOrcaSession, getSessionOrcaRole, getWorkerLink } from '../localDb/orcaTeamStore.js';

export async function synthesizeCcRemoteVendorOptions(
  sessionId: string,
): Promise<Record<string, unknown>> {
  try {
    const role = await getSessionOrcaRole(sessionId);
    if (role === 'lead') {
      return { orcaRole: 'lead', orcaLeadSessionId: sessionId };
    }
    if (role === 'worker') {
      const link = await getWorkerLink({ workerSessionId: sessionId });
      if (link) {
        return {
          orcaRole: 'worker',
          orcaWorkflowId: link.teamId,
          orcaLeadSessionId: link.leadSessionId,
          orcaWorkerId: link.workerId,
          orcaWorkerSessionId: sessionId,
        };
      }
      return { orcaRole: 'worker' };
    }
    const lead = (await getRemoteOrcaSession(sessionId))?.orcaRemoteLead;
    if (lead && lead.releasedAt == null) return { orcaRemoteWorker: true, orcaRemoteLead: lead };
  } catch {
  }
  return {};
}

export interface CcRemoteHttpMcpDeps {
  ensureBridgeStarted: () => Promise<{
    port: number;
    serverNames: string[];
    bridge: CodexHttpBridge;
  } | null>;
  ensureForward: (host: RemoteHost, localBridgePort: number) => Promise<number>;
  synthesizeVendorOptions?: (sessionId: string) => Promise<Record<string, unknown>>;
  isCollabEnabled?: () => boolean;
  getBridgeToken?: () => Promise<string | null> | string | null;
}

export interface CcRemoteHttpMcpServerConfig {
  type: 'http';
  url: string;
  headers: Record<string, string>;
}

export async function prepareCcRemoteQueryMcp(
  args: Parameters<typeof buildCcRemoteHttpMcpServers>[0],
  deps: CcRemoteHttpMcpDeps & { onOptionalInjectionError?: (error: unknown) => void },
): Promise<Awaited<ReturnType<typeof buildCcRemoteHttpMcpServers>>> {
  let injected: Awaited<ReturnType<typeof buildCcRemoteHttpMcpServers>> | undefined;
  try {
    injected = await buildCcRemoteHttpMcpServers(args, deps);
    if (args.botSession && !injected.servers.cindy_helper) {
      throw new Error('Remote Claude Code Bot tools are not ready: cindy_helper was not injected.');
    }
    return injected;
  } catch (error) {
    try { injected?.cleanup(); } catch { }
    if (args.botSession) throw error;
    deps.onOptionalInjectionError?.(error);
    return { servers: {}, cleanup: () => {} };
  }
}

export async function buildCcRemoteHttpMcpServers(
  args: {
    host: RemoteHost;
    sessionId: string;
    sessionInstanceId?: string;
    workingDir: string;
    botSession?: boolean;
    vendorOptions?: Record<string, unknown>;
    makerMemoryEnabled?: boolean;
    makerMemoryScopeKey?: string;
  },
  deps: CcRemoteHttpMcpDeps,
): Promise<{
  servers: Record<string, CcRemoteHttpMcpServerConfig>;
  cleanup: () => void;
  needsFreshStart?: boolean;
  fingerprint?: string;
}> {
  const empty: {
    servers: Record<string, CcRemoteHttpMcpServerConfig>;
    cleanup: () => void;
    needsFreshStart?: boolean;
  } = {
    servers: {},
    cleanup: () => {},
  };
  const started = await deps.ensureBridgeStarted();
  if (!started) return empty;
  const synthesize = deps.synthesizeVendorOptions ?? synthesizeCcRemoteVendorOptions;
  const vendorOptions = args.vendorOptions ?? (await synthesize(args.sessionId));
  const mounted = vendorOptions?.cindyRuntimeMcpServerNames;
  const names = selectRemoteInjectableServerNames(started.serverNames, {
    appServerNames: args.botSession ? (Array.isArray(mounted) ? mounted.filter((name): name is string => typeof name === 'string') : []) : undefined,
    collabEnabled:
      (deps.isCollabEnabled?.() ?? true) && isFrozenBuiltinPluginAllowed(vendorOptions, 'collab'),
    memoryEnabled: args.makerMemoryEnabled === true,
    botHelperEnabled: !!args.sessionInstanceId
      && isFrozenBuiltinPluginAllowed(vendorOptions, 'xdt_helper'),
  });
  if (names.length === 0) {
    started.bridge.unregisterSessionCtx(args.sessionId);
    return { ...empty, fingerprint: CC_MCP_DISABLED_FINGERPRINT };
  }
  const remotePort = await deps.ensureForward(args.host, started.port);
  const bridgeToken = await (deps.getBridgeToken ?? getRemoteMcpBridgeToken)();
  if (!bridgeToken) {
    return { ...empty, needsFreshStart: names.length > 0 };
  }
  const ctx = {
    agentKind: 'claude-code' as const,
    sessionId: args.sessionId,
    mcpCallerKind: 'root' as const,
    mcpCallerAttested: true,
    ...(args.sessionInstanceId ? { sessionInstanceId: args.sessionInstanceId } : {}),
    workingDir: args.workingDir,
    ...(args.makerMemoryScopeKey ? { memoryScopeKey: args.makerMemoryScopeKey } : {}),
    remoteHostId: args.host.id,
    vendorOptions,
  };
  started.bridge.registerSessionCtx(args.sessionId, ctx);
  try {
    const servers = Object.fromEntries(
      names.map((name) => [
        name,
        {
          type: 'http' as const,
          url: withMcpRouteIdentity(`http://127.0.0.1:${remotePort}/mcp/${name}`, {
            sessionId: args.sessionId,
            sessionInstanceId: args.sessionInstanceId,
          }),
          headers: { Authorization: `Bearer ${bridgeToken}` },
        },
      ]),
    );
    return {
      servers,
      cleanup: () => {
        started.bridge.unregisterSessionCtx(args.sessionId, ctx);
        if (args.sessionInstanceId && typeof started.bridge.closeSessionInstance === 'function') {
          started.bridge.closeSessionInstance(args.sessionInstanceId, 'task');
        }
      },
      fingerprint: computeRemoteMcpFingerprint({
        token: bridgeToken,
        bridgeInstanceId: started.bridge.instanceId,
        remotePort,
        serverNames: names,
        sessionInstanceId: args.sessionInstanceId,
      }),
    };
  } catch (err) {
    started.bridge.unregisterSessionCtx(args.sessionId, ctx);
    throw err;
  }
}

const CC_DISABLED_GENERATION = 'disabled';

export const CC_MCP_DISABLED_FINGERPRINT = CC_DISABLED_GENERATION;

type CcFreshPrefs = Record<string, string>;

function ccFreshPrefsPath(): string {
  return path.join(app.getPath('userData'), 'remote-cc-mcp-fresh.json');
}

let ccFreshPrefsCache: CcFreshPrefs | null = null;

function readCcFreshPrefs(): CcFreshPrefs {
  if (ccFreshPrefsCache) return ccFreshPrefsCache;
  const file = ccFreshPrefsPath();
  try {
    if (fs.existsSync(file)) {
      const raw = JSON.parse(fs.readFileSync(file, 'utf-8')) as unknown;
      const out: CcFreshPrefs = {};
      if (raw && typeof raw === 'object') {
        for (const [sessionId, fp] of Object.entries(raw as Record<string, unknown>)) {
          if (typeof fp === 'string' && fp.length > 0) out[sessionId] = fp;
        }
      }
      ccFreshPrefsCache = out;
      return out;
    }
  } catch {
  }
  ccFreshPrefsCache = {};
  return ccFreshPrefsCache;
}

export function readCcAppliedFingerprint(sessionId: string): string | null {
  return readCcFreshPrefs()[sessionId] ?? null;
}

export function writeCcAppliedFingerprint(sessionId: string, fingerprint: string): void {
  const next = { ...readCcFreshPrefs(), [sessionId]: fingerprint };
  const file = ccFreshPrefsPath();
  const tmp = `${file}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf-8');
  fs.renameSync(tmp, file);
  ccFreshPrefsCache = next;
}
