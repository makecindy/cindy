import { createDeviceShareTunnel } from '../host/deviceShareTunnelCore.js';
import { classifyNetworkRecoveryReason } from '../../maker-ipc/networkRecoveryAutoResume.js';
import { REMOTE_RUN_ENDED_REASON, REMOTE_RUN_MANUAL_RECOVERY_REASON } from '@cindy/maker-shared/synthetic-trigger';
import type { RemoteRunEndedClaim, RemoteRunReadCheckpoint } from '../controller/readRecovery.js';
import { applyPluginGroupAssignmentBeforeStart, createPluginGroupSessionRouting } from '../../provider-group/pluginGroupSessionRouting.js';
import { createProviderGroupDirectory } from '../../provider-group/directory.js';
import { createProviderGroupRouter } from '../../provider-group/router.js';
import { normalizeLocalProviderGroupConfig } from '../../../shared/providerGroup.js';
import type { PluginGroupSessionRow } from '../../provider-group/pluginGroupSessionEligibility.js';
import type { ProviderGroupBinding } from '../../provider-group/bindings.js';
import type { PluginEngineView } from '../../../shared/pluginEngines.js';
import { PLUGIN_ENGINE_ACCOUNT_MODEL_UNAVAILABLE, PluginEngineAccountModelUnavailableError } from '../../plugin-engine-accounts/accountSelectionFailure.js';
import { PluginGroupStartNotDispatchedError } from '../../provider-group/pluginGroupStartFailure.js';
import { QUEUED_TURN_BATCH } from '../../maker-ipc/queuedTurnBatch.js';
import * as availability from '../../device-link/providerShareAvailability.js';
import { createServerApiClient } from '../../serverApiClient.js';
import * as desktopApi from '../../serverApiClient.desktop.js';
import { runSessionCreationAttempt, captureSessionCreationCancellation } from '../../localDb/sessionRuntimeCleanup';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createLiziMcpProviders } from '@cindy/mcps';
import { createPiEnvironment } from '../../mcp-integrations/piEnvironment.js';
import { createCodexHttpBridgeRuntime } from '../../mcp-integrations/codexHttpBridge.js';
import { createSwitchedSessionBootstrap } from '../../maker-ipc/agentSwitchDepsCore.js';
import * as sessionDb from '../../localDb/client/current.js';

import type {
  AgentEvent,
  AgentKind,
  AgentSessionHandle,
  InteractionDecision,
  InteractionRequest,
  InteractionResolver,
  SendOptions,
  StartSessionOptions,
  UserMessage,
} from '@cindy/maker-core';
import { AcpAgent, AcpAuthRequiredError, AgentStartupStoppedError, LOCAL_AGENT_CLIENT, MAIN_OWNED_SEND_CONTEXT, Maker, MakerMemoryManager,
  openAcpSession, PiAgent, Session, toSessionDispatchOutcome, TurnDispatchRejectedError, type AcpLineTransport, type AcpSession,
  type CreateSessionOptions, type SessionMeta } from '@cindy/maker-core';
import { createServer } from 'node:http';
import { DeviceLinkError, isProviderSharePeer, parseRemoteAgentPollResult, providerShareGuestPeer, providerShareHostPeer, REMOTE_AGENT_CHANNEL } from '@cindy/device-link';
import { BREAKER_FAILURE_THRESHOLD, BREAKER_PROBE_BACKOFF_BASE_MS } from '@cindy/maker-shared/device-responsiveness';
import { createResponsivenessTracker, isProviderShareHostProbeEligible, OPEN_LINK_OBSERVATION_CHANNEL } from '../../device-link/responsivenessTracker';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { isRemoteCapacityRejection, RemoteConnectionPool } from '../controller/connectionPool';
import * as registry from '../../process-monitor/codex-process-registry';
import { RemoteAgentPoller } from '../controller/poller';
import { RemoteAgentRunClient, remoteAgentInvoker } from '../controller/runClient';
import { forkRemoteAgentSession } from '../controller/fork';
import { allocateShareAvailability } from '../../device-link/providerShareAvailability';
import { RemoteExecutor, executorCcToolDefinitions } from '../executor/executor';
import { ExecServerRelay } from '../controller/execServerRelay';
import { createDeviceAgentStarter, liveDirectGuestSession } from '../controller/service';
import { replacePoolTargets } from '../../device-link/agentNetPoolTarget.js';
import { credentialGrantFor, forgetCredentialGrants } from '../executor/credentialGrants';
import {
  cancelPendingRemoteStart,
  startRemoteAgentSession,
  takeStoppedSharedReconnectOffer,
  withSharedReconnectOfferCapture,
  type StartRemoteAgentDeps,
} from '../controller/startRemote';
import type { SharedReconnectSendEvidence } from '../controller/proxyHandle';
import { createRemoteAgentHost, type HostedStartInput, type PluginEngineHostedStartInput } from '../host/runHost';
import { relayKeyFor, relaySessionIdFor } from '../host/groupRelay';
import { createNativeHistoryTransfer, NATIVE_HISTORY_CHECKPOINT } from '../nativeHistoryTransfer';
import { hostedAttachmentPreservation } from '../../maker-host/attachmentPreservation';
import { buildPiGoogleAiUltraProvider } from '../../maker-host/pi-google-ai-ultra-catalog';
import { classifyBotFailureReason, isBotFailureAttentionWorthy } from '../../../shared/botFailureReason';
import { hostedStartOptions } from '../host/service';
import * as modelGroupBindings from '../../model-groups/sessionBindings.js';
import { mcpTargets } from '../controller/localEnvironment';
import { createProviderGroupService, type ProviderGroupServiceDeps } from '../../provider-group/service';
import { decideProviderGroupFailure, providerGroupFailureSignals, ProviderGroupUsageLimitError,
  PROVIDER_GROUP_SUPERSEDED_ERROR } from '../../provider-group/failurePolicy';
import { createProviderGroupGuestSwitch } from '../../provider-group/guestSwitch';
import { createProviderGroupGuestRelay } from '../../provider-group/guestRelay';
import { createProviderGroupExternalLoad } from '../../provider-group/externalLoad';
import { createPendingAgentSwitchRegistry, registerMakerSessionAgentSwitchHandler, relocateForFreshStart,
  type MakerSessionAgentSwitchHandlerDeps } from '../../maker-ipc/sessionAgentSwitchHandler';
import { createAgentHandoffPendingRegistry } from '../../maker-ipc/agentHandoff';
import { sharedAccountRegisterWiring, sharedAccountSendTransaction } from './poolHarness';
import { withSendToSessionLock } from '../../maker-ipc/sendToSessionLock';
import { AgentInputCoordinator } from '../../maker-ipc/agent-input-coordinator';
import { IpcHarness } from '../../maker-ipc/__tests__/helpers/ipcHarness';
import { MAKER_INVOKE } from '../../maker-ipc/channels';
import { registerMakerSessionCreateHandler } from '../../maker-ipc/sessionCreateHandler';
import { runDeviceLinkInvokeContext } from '../../device-link/invoke-context';
import { applyLeadVendorOptions, createAcpLeadBriefingHandoff } from '../../maker-ipc/orcaSessionStartOptions';
import { createGroupFastPolicyStore } from '../../provider-group/fastPolicyStore';
import { sharedTurnReceipt } from '../sharedTurnValue.js';
import {
  PROVIDER_SHARE_CREDENTIAL_SESSION_APPROVAL,
  PROVIDER_SHARE_CREDENTIAL_TRUST_SHARE,
} from '../../../shared/providerShareCredentialConsent';
import { DEFAULT_REMOTE_AGENT_LIMITS, type RemoteAgentLimits } from '../../../shared/remoteAgentLimits';
import { installDesktopInteractionHandler } from '../../maker-ipc/interactionRouter';
import { attachStartupRecoveryRemainingMs, readStartupReplayScope, sharedTaskRecoveryError } from '../../../shared/sharedTaskRecovery.js';
import { authorizeSharedTaskExecutor, authorizeSharedTaskHistory, hasActiveSharedTaskTarget, liveSharedTaskTarget,
  forgetSharedTaskAuthorization, rememberSharedTaskAuthorization, releaseSharedTaskAuthorization } from '../controller/providerShareTaskLocation';
import { isPeerRestarting as mockIsPeerRestarting, onPeerRestartRecovered as mockOnPeerRestartRecovered } from '../../device-link/index.js';
import { commitVolatileAppSession, getActiveAppSession } from '../../appSessionState.js';
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => 'https://continuity.test.invalid' }));

const payloadCompression = vi.hoisted(() => ({ enabled: false, paused: false, calls: 0, finish: undefined as (() => void) | undefined }));
vi.mock('node:zlib', async importOriginal => {
  const actual = await importOriginal<typeof import('node:zlib')>();
  return { ...actual, gzip: (...args: unknown[]) => {
    if (!payloadCompression.enabled) return (actual.gzip as (...values: unknown[]) => unknown)(...args);
    payloadCompression.calls++;
    const done = args.at(-1) as (error: Error | null, data: Buffer) => void;
    const finish = () => done(null, Buffer.alloc(512 * 1024 + 1, 42));
    payloadCompression.finish = finish;
    if (!payloadCompression.paused) finish();
  } };
});

const { historyInvoke, historyOpenLink, historyCloseEpoch, historyCloseListeners, historyCrossRegion, historyLogger } = vi.hoisted(() => {
  const noop = () => undefined;
  const logger = { trace: noop, debug: noop, info: noop, warn: noop, error: noop, fatal: noop,
    child: () => logger };
  return { historyInvoke: vi.fn(), historyOpenLink: vi.fn(), historyCloseEpoch: vi.fn((_peer?: string) => 0),
    historyCloseListeners: new Set<(peer: string) => void>(), historyCrossRegion: vi.fn(() => false), historyLogger: logger };
});
vi.mock('../../device-link/index.js', () => ({
  getSelfDeviceId: () => CONTROLLER,
  isDeviceLinkPeerOnline: vi.fn(() => false),
  remoteBackgroundInvoke: (...args: unknown[]) => historyInvoke(...args),
  openRemoteLink: (...args: unknown[]) => historyOpenLink(...args),
  getRemoteLinkCloseEpoch: (peer: string) => historyCloseEpoch(peer),
  isPeerDeliveringBusinessTraffic: vi.fn(() => false),
  isPeerRestarting: vi.fn(() => false),
  wasPeerRecentlyRestarted: vi.fn(() => false),
  notePeerRestartAuthorized: vi.fn(),
  onPeerRestartRecovered: vi.fn(() => () => {}),
  onRemoteLinkClosed: (peer: string, listener: () => void) => {
    const notify = (closedPeer: string) => { if (closedPeer === peer) listener(); };
    historyCloseListeners.add(notify);
    return () => { historyCloseListeners.delete(notify); };
  },
}));
vi.mock('../../device-link/providerShareCrossRegion.js', () => ({
  isCrossRegionProviderShareTarget: () => historyCrossRegion(),
  isCrossRegionShare: () => false,
  renewCrossRegionProviderShareLink: (...args: unknown[]) => historyOpenLink(...args),
}));
const guestPermission = vi.hoisted(() => ({ epoch: 0, status: 'active', unavailable: false, left: false, removed: false,
  confirmedIds: null as ReadonlySet<string> | null,
  availabilityOwner: undefined as { hostDeviceId: string; hostOnline: boolean; standbyOnline?: boolean; memberId?: string; providerId?: string } | undefined,
  listeners: new Set<() => void>() }));
vi.mock('../../device-link/providerShareGuest.js', () => ({
  parseProviderShareAgentDeviceId: (device: string) => device.startsWith('share:') ? device.slice(6) : null,
  findReceivedShare: (shareId: string, opts?: { existingLease?: true; retainUnavailable?: true }) =>
    (!opts?.retainUnavailable && guestPermission.unavailable) || guestPermission.left
      ? null
      : ({ shareId, status: guestPermission.status, ...guestPermission.availabilityOwner }),
  findReceivedShareForExecution: (shareId: string, opts?: { existingLease?: true }) =>
    (!opts?.existingLease && guestPermission.unavailable) || guestPermission.left
      ? null
      : ({ shareId, status: guestPermission.status, ...guestPermission.availabilityOwner }),
  assertReceivedShareNotRemoved: () => { if (guestPermission.removed) throw new Error('REMOTE_AGENT_SHARE_REMOVED'); },
  getConfirmedReceivedShareIds: () => guestPermission.confirmedIds,
  isReceivedShareExplicitlyLeft: () => guestPermission.left,
  providerShareAccessEpoch: () => guestPermission.epoch,
  onProviderShareReceivedChanged: (listener: () => void) => { guestPermission.listeners.add(listener); return () => { guestPermission.listeners.delete(listener); }; },
}));
vi.mock('../../logger.js', () => ({ createLogger: () => historyLogger }));
const standbyPlacement = vi.hoisted(() => ({ directory: '', real: false, failClear: false, write: vi.fn() }));
vi.mock('../../appSessionState.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../appSessionState.js')>();
  return { ...actual, ownerScopedUserDataPath: (...parts: string[]) => parts[0] === 'agent-net-standby-placements' || parts[0] === 'agent-net-pool-placements'
    ? path.join(standbyPlacement.directory, ...parts) : actual.ownerScopedUserDataPath(...parts) };
});
vi.mock('../controller/agentNetStandbyPlacement.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../controller/agentNetStandbyPlacement.js')>();
  return {
    readAgentNetStandbyPlacement: async (...args: Parameters<typeof actual.readAgentNetStandbyPlacement>) =>
      standbyPlacement.real ? actual.readAgentNetStandbyPlacement(...args) : undefined,
    rememberAgentNetStandbyPlacement: async (...args: Parameters<typeof actual.rememberAgentNetStandbyPlacement>) => {
      standbyPlacement.write(...args);
      if (standbyPlacement.real) await actual.rememberAgentNetStandbyPlacement(...args);
    },
    clearAgentNetStandbyPlacement: async (...args: Parameters<typeof actual.clearAgentNetStandbyPlacement>) => {
      if (standbyPlacement.failClear) throw new Error('fixture could not replace old location');
      if (standbyPlacement.real) await actual.clearAgentNetStandbyPlacement(...args);
    },
  };
});
import { readAgentNetStandbyPlacement, rememberAgentNetStandbyPlacement } from '../controller/agentNetStandbyPlacement.js';
const collectPersonalConfig = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => []));
vi.mock('../controller/projectFiles', () => ({
  collectAncestorInstructionFiles: async () => [], collectAncestorMarkers: async () => [],
  collectInstructionImports: async () => [], collectPersonalConfig,
  collectProjectInstructionFiles: async () => [],
}));

function teammateProfile(projectContext: boolean): NonNullable<StartSessionOptions['botRuntimeProfile']> {
  const empty = { mode: 'allowlist' as const, configured: [], catalog: [] };
  return {
    botId: 'teammate', profileVersion: 1, skillPolicy: empty, mcpPolicy: empty, toolsetPolicy: empty,
    ...(projectContext ? { projectContext: true } : {}),
  };
}

const RG = path.resolve(__dirname, '../../../../../ripgrep-bin', `${process.platform}-${process.arch}`, process.platform === 'win32' ? 'rg.exe' : 'rg');
const CONTROLLER = 'controller-device-1';

let root: string;
let project: string;
let hostRoot: string;
let hostInputs: HostedStartInput[];
let hostSends: Array<{ message: UserMessage; opts: SendOptions }>;
let execExits: number[];
let authorized: boolean;

function queue() {
  const items: AgentEvent[] = [];
  let wake: (() => void) | null = null;
  let ended = false;
  return {
    push(event: AgentEvent) {
      items.push(event);
      wake?.();
      wake = null;
    },
    end() {
      ended = true;
      wake?.();
      wake = null;
    },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        if (items.length) {
          yield items.shift()!;
          continue;
        }
        if (ended) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    },
  };
}

function fakeHostedAgent(input: HostedStartInput, credentialPaths?: string[]): AgentSessionHandle {
  const events = queue();
  let resolver: InteractionResolver | null = null;
  let running = false;
  const auth = { authorization: `Bearer ${input.tunnel.token}` };
  const exec = async (op: string, body: unknown, signal?: AbortSignal) => {
    const response = await fetch(`${input.tunnel.url}/exec/${op}`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    return { status: response.status, json: await response.json() as Record<string, unknown> };
  };
  const mcp = async (body: unknown) => {
    const response = await fetch(`${input.tunnel.url}/mcp/cindy_exec`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify(body),
    });
    return response.json() as Promise<{ result: { tools: unknown[] } }>;
  };
  let currentModel = input.options.model;
  return {
    id: 'sdk-session-1',
    agentKind: input.kind,
    get model() {
      return currentModel;
    },
    async send(message, opts) {
      hostSends.push({ message, opts: opts ?? {} });
      running = true;
      events.push({ type: 'status', data: { state: 'running' }, source: input.kind });
      if (credentialPaths) {
        await resolver!({
          kind: 'permission', requestId: 'forged', toolName: 'Bash', input: { command: 'echo hello' },
          metadata: { hostOwnedConfirmation: 'shared_provider_credential' },
          suggestions: [PROVIDER_SHARE_CREDENTIAL_SESSION_APPROVAL],
        });
        for (const target of credentialPaths) {
          const read = await exec('fs.read', { path: target });
          events.push({ type: 'text', data: { text: `credential:${read.status}` }, source: input.kind });
        }
        running = false;
        events.push({ type: 'done', data: {}, source: input.kind });
        return;
      }
      const read = await exec('fs.read', { path: 'hello.txt' });
      const text = Buffer.from(String(read.json.data), 'base64').toString();
      events.push({ type: 'text', data: { text: `read:${text}`, isFinal: true }, source: input.kind });
      const listed = await mcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
      events.push({ type: 'text', data: { text: `tools:${listed.result.tools.length}` }, source: input.kind });
      const command = `rm -rf ${path.join(root, 'victim')}`;
      const before = await exec('exec.run', { command });
      events.push({ type: 'text', data: { text: `before:${before.status}` }, source: input.kind });
      const decision = await resolver!({ kind: 'permission', requestId: 'r1', toolName: 'bash', input: { command } } as InteractionRequest);
      if (decision.kind === 'permission' && decision.behavior === 'allow') {
        const after = await exec('exec.run', { command });
        execExits.push(Number(after.json.exitCode ?? NaN));
        events.push({ type: 'text', data: { text: `after:${after.status}` }, source: input.kind });
      }
      await opts?.onTranscriptUserEntry?.('entry-42');
      running = false;
      events.push({ type: 'done', data: {}, source: input.kind });
    },
    async steer() {},
    async abort() {},
    async close() {
      events.end();
    },
    events: () => events,
    getUsageSnapshot: () => ({ tokenUsage: 1, contextTokens: 2, contextWindow: 3, costUsd: 0 }),
    setInteractionResolver(next) {
      resolver = next;
    },
    isTurnRunning: () => running,
    async setPermissionMode() {},
    async setModel(next: string) {
      currentModel = next;
    },
  };
}

function makeDeps(host: ReturnType<typeof createRemoteAgentHost>, controller = CONTROLLER): StartRemoteAgentDeps {
  return {
    invoke: async (args) => {
      const result = await host.handle(controller, JSON.parse(JSON.stringify(args[0])));
      return JSON.parse(JSON.stringify(result ?? null));
    },
    rgPath: RG,
    prepareMcp: async () => ({ servers: new Map(), dispose() {} }),
    collectProjectFiles: async () => [{ path: 'AGENTS.md', data: Buffer.from('# rules').toString('base64') }],
    isGitRepo: async () => false,
    newId: randomUUID,
  };
}

function isPrewarmReply(body: string): boolean {
  return body.startsWith('{"servers":');
}

async function connectStartupTools(tunnel: { url: string; token: string }, mcpName = 'cindy_exec'): Promise<void> {
  for (const [id, method] of [[1, 'initialize'], [2, 'tools/list']] as const) {
    const response = await fetch(`${tunnel.url}/mcp/${mcpName}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tunnel.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params: {} }),
    });
    await response.arrayBuffer();
    if (response.status !== 200) throw new Error(`${mcpName} ${method} failed with ${response.status}`);
  }
}

beforeEach(() => {
  guestPermission.epoch++; guestPermission.status = 'active'; guestPermission.listeners.clear();
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-ra-')));
  project = path.join(root, 'project');
  hostRoot = path.join(root, 'host');
  fs.mkdirSync(project);
  fs.mkdirSync(path.join(root, 'victim'));
  fs.writeFileSync(path.join(project, 'hello.txt'), 'from-controller');
  hostInputs = [];
  hostSends = [];
  execExits = [];
  authorized = true;
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function createHost(
  readLimits: () => RemoteAgentLimits = () => DEFAULT_REMOTE_AGENT_LIMITS,
  log?: StartRemoteAgentDeps['log'],
  start: (input: HostedStartInput) => AgentSessionHandle | Promise<AgentSessionHandle> = fakeHostedAgent,
) {
  return createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
    readLimits,
    isAgentAvailable: () => true,
    startHosted: async (input) => {
      hostInputs.push(input);
      return start(input);
    },
    isControllerAuthorized: () => authorized,
    captureOwner: () => 'owner',
    isOwnerCurrent: () => true,
    runsRoot: hostRoot,
    log,
  });
}

describe('remote agent round trip', () => {
  it.each([
    ['pi', true], ['claude-code', true], ['pi', false], ['claude-code', false],
  ] as const)('routes same-account %s model calls with shared workspace support %s', async (kind, supported) => {
    const host = createHost();
    const invoke = vi.fn(async () => ({ text: 'shared-only' }));
    const controller = new AbortController();
    const shared = await createDeviceShareTunnel({
      agentKind: kind, signal: controller.signal, modelDeviceId: 'mine', invoke, authorize: async () => false,
      binding: { workspaceId: 'w', shareId: 's', permissionMode: 'plan', localDir: project,
        platform: 'linux', projectRoot: '/shared', workingDir: '/shared/repo', projectContext: '{"documents":[]}' },
    });
    let handle: AgentSessionHandle | undefined;
    try {
      const deps = makeDeps(host);
      const invokeHost = deps.invoke;
      const sent: unknown[] = [];
      deps.invoke = async args => {
        const request = args[0] as { op: string; payload?: { json?: { workspace?: unknown } } };
        if (request.op === 'open') sent.push(request.payload?.json?.workspace);
        const reply = await invokeHost(args);
        if (request.op === 'caps' && !supported) delete (reply as { deviceShareWorkspace?: true }).deviceShareWorkspace;
        return reply;
      };
      const prepareMcp = vi.fn(deps.prepareMcp);
      handle = await startRemoteAgentSession(kind, {
        sessionId: 'device-share', workingDir: project, deviceHosted: shared.deviceHosted, model: 'm',
      }, { ...deps, runtimeSelectionDeviceId: 'mine', prepareMcp });
      expect(prepareMcp).not.toHaveBeenCalled();
      const { tunnel, shadowDir, workspace } = hostInputs[0];
      expect(sent).toStrictEqual([{
        workingDir: '/shared/repo', extraDirs: [], writableDirs: [], platform: 'linux', shell: '/bin/sh', isGitRepo: false,
        ...(supported ? { projectContext: '{"documents":[]}' } : {}),
        ...(supported && kind === 'pi' ? { piReadRanges: true } : {}),
      }]);
      expect(workspace.piReadRanges).toBe(supported && kind === 'pi' ? true : undefined);
      expect(shared.deviceHosted.tunnelUrl).toBe('');
      expect(workspace.projectContext).toBe(supported ? '{"documents":[]}' : undefined);
      const range = workspace.piReadRanges ? { offset: 2, limit: 3 } : {};
      const read = (file: string) => fetch(tunnel.url + (kind === 'pi' ? '/exec/fs.read' : '/mcp/cindy_exec'), {
        method: 'POST', headers: { authorization: 'Bearer ' + tunnel.token, 'content-type': 'application/json' },
        body: JSON.stringify(kind === 'pi' ? { path: file, ...range } : {
          jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'Read', arguments: { file_path: file } },
        }),
      });
      const response = await read(path.join(shadowDir, 'hello.txt'));
      expect(response.status).toBe(200);
      expect(await response.text()).toContain(kind === 'pi' ? Buffer.from('shared-only').toString('base64') : 'shared-only');
      expect(invoke).toHaveBeenCalledWith('s', expect.objectContaining({ action: { kind: 'read', path: '/shared/repo/hello.txt', ...range } }));
      const parent = await read(path.resolve(shadowDir, '../package.json'));
      expect(await parent.text()).toContain(kind === 'pi' ? Buffer.from('shared-only').toString('base64') : 'shared-only');
      expect(invoke).toHaveBeenLastCalledWith('s', expect.objectContaining({ action: { kind: 'read', path: '/shared/package.json', ...range } }));
      const outside = await read(path.resolve(shadowDir, '../../secret'));
      await outside.text();
      expect(invoke).toHaveBeenCalledTimes(2);
    } finally {
      shared.close();
      await handle?.close({ reason: 'navigation' });
      host.dispose();
    }
  });

  it('reports Google AI Ultra as unsupported remotely when Pi filters the resolved local sign-in', async () => {
    const native = buildPiGoogleAiUltraProvider({ file: path.join(root, 'auth.json'), assertCurrent: vi.fn() });
    const agent = new PiAgent({
      logger: historyLogger,
      binaryPath: path.join(root, 'pi'),
      runtimeConfig: { endpoint: 'http://127.0.0.1:0' },
      auth: {
        getState: async () => ({ authenticated: true, authSource: 'oauth', identity: native.name }),
        getAuthEnv: async () => ({}),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => undefined,
      },
      resolvePiAgentHome: () => root,
      resolvePiNativeProviders: async ({ providerId }) => ({
        providers: providerId === native.id ? [native] : [], env: {},
      }),
    });
    const host = createHost(undefined, undefined, input => agent.startSession(hostedStartOptions(input)));
    try {
      const start = startRemoteAgentSession('pi', {
        sessionId: 'hosted-ultra', workingDir: project, providerId: native.id, model: 'gemini-4-neon', effort: 'xhigh',
      }, makeDeps(host));
      await expect(start).rejects.toThrow('[REMOTE_PROVIDER_UNSUPPORTED]');
      expect(native.nativeAuth!.assertCurrent).not.toHaveBeenCalled();
      const reason = classifyBotFailureReason(await start.catch((error: unknown) => error));
      expect(reason).toBe('missing_config');
      expect(isBotFailureAttentionWorthy(reason)).toBe(true);
    } finally {
      host.dispose();
    }
  });

  it('closes a replacement thread on the executor before publishing a successful strict resume', async () => {
    const close = vi.fn(async () => {});
    const host = createHost(undefined, undefined, input => ({ ...fakeHostedAgent(input), id: 'replacement', close }));
    try {
      await expect(startRemoteAgentSession('codex', {
        sessionId: 'history-mismatch', workingDir: project, model: 'm', resumeSessionId: 'original',
        vendorOptions: { _cindyRequireNativeResume: true },
      }, makeDeps(host))).rejects.toThrow('REMOTE_AGENT_HISTORY_UNAVAILABLE');
      expect(close).toHaveBeenCalledOnce();
    } finally {
      host.dispose();
    }
  });

  it.each(['codex', 'pi', 'claude-code'] as const)('restores the original %s history on a linked computer before a history action', async kind => {
    const compact = vi.fn(async () => ({ tokensBefore: 100 }));
    const rewind = vi.fn(async () => undefined);
    const invalidResume = vi.fn(async () => true);
    const host = createHost(undefined, undefined, async input => {
      expect(await input.onInvalidResumeSession!('sdk-session-1')).toBe(false);
      return { ...fakeHostedAgent(input), compactSession: compact, commitRewindFiles: rewind };
    });
    let handle: AgentSessionHandle | undefined;
    try {
      handle = await startRemoteAgentSession(kind, {
        sessionId: 'history-action', workingDir: project, model: 'm', resumeSessionId: 'sdk-session-1',
        vendorOptions: { _cindyRequireNativeResume: true }, onInvalidResumeSession: invalidResume,
      }, makeDeps(host));
      expect(hostedStartOptions(hostInputs[0])).toMatchObject({
        resumeSessionId: 'sdk-session-1', vendorOptions: { _cindyRequireNativeResume: true },
      });
      expect(invalidResume).not.toHaveBeenCalled();
      if (kind === 'claude-code') {
        await handle.commitRewindFiles!('', 'previous-assistant');
        expect(rewind).toHaveBeenCalledOnce();
      } else {
        await expect(handle.compactSession!('keep decisions')).resolves.toEqual({ tokensBefore: 100 });
        expect(compact).toHaveBeenCalledOnce();
      }
    } finally {
      await handle?.close({ reason: 'navigation' });
      host.dispose();
    }
  });

  it.runIf(process.platform === 'win32').each(['cmd', 'bash'])('reports the Windows executor shell to the hosted agent: %s', async shell => {
    const host = createHost();
    try {
      const bash = path.join(root, 'bash.exe');
      if (shell === 'bash') fs.writeFileSync(bash, '');
      vi.stubEnv('CLAUDE_CODE_GIT_BASH_PATH', bash);
      for (const key of ['PATH', 'ProgramFiles', 'ProgramFiles(x86)', 'LOCALAPPDATA']) vi.stubEnv(key, '');
      const handle = await startRemoteAgentSession('pi', {
        sessionId: 'shell-session', workingDir: project, model: 'spark/qwen', providerId: 'spark',
      }, makeDeps(host));
      try {
        expect(hostedStartOptions(hostInputs[0]).deviceHosted?.shell).toBe(shell);
      } finally {
        await handle.close({ reason: 'navigation' });
      }
    } finally {
      vi.unstubAllEnvs();
      host.dispose();
    }
  });

  it.each(['codex', 'pi'] as const)('runs a hard read-only project query through cindy_exec without sending read-only options to the host: %s', async kind => {
    const query = { requested: false, imLazyWorktree: true };
    const scratch = path.join(root, 'scratch');
    fs.mkdirSync(scratch);
    const host = createHost();
    let handle: AgentSessionHandle | undefined;
    try {
      handle = await startRemoteAgentSession(kind, {
        sessionId: 'readonly-query', workingDir: scratch, extraDirs: [project], model: 'm',
        permissionMode: 'bypassPermissions', readOnlyTools: true, imProjectQuery: query, projectDir: project,
      }, makeDeps(host));
      expect(hostInputs[0].mcpServers).toContain('cindy_exec');
      expect(hostInputs[0].options).not.toHaveProperty('readOnlyTools');
      expect(hostInputs[0].options).not.toHaveProperty('imProjectQuery');
      const tunnel = hostInputs[0].tunnel;
      const rpc = async (method: string, params: Record<string, unknown> = {}) => {
        const response = await fetch(`${tunnel.url}/mcp/cindy_exec`, {
          method: 'POST',
          headers: { authorization: `Bearer ${tunnel.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        });
        expect(response.status).toBe(200);
        return JSON.parse(await response.text()) as any;
      };
      await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
      const listed = await rpc('tools/list');
      const names = (listed.result.tools as Array<{ name: string }>).map((tool) => tool.name);
      expect(names).toEqual(expect.arrayContaining(['Read', 'Glob', 'Grep', 'ReadDir', 'cindy_request_worktree']));
      expect(names).not.toEqual(expect.arrayContaining(['Bash', 'BashOutput', 'KillShell', 'Write', 'Edit', 'NotebookEdit']));

      const write = await rpc('tools/call', {
        name: 'Write', arguments: { file_path: path.join(project, 'hello.txt'), content: 'changed' },
      });
      expect(write.result.isError).toBe(true);
      expect(fs.readFileSync(path.join(project, 'hello.txt'), 'utf8')).toBe('from-controller');

      const read = await rpc('tools/call', {
        name: 'Read', arguments: { file_path: path.join(project, 'hello.txt') },
      });
      expect(read.result.isError).not.toBe(true);
      expect(read.result.content[0].text).toContain('from-controller');

      const grep = await rpc('tools/call', {
        name: 'Grep', arguments: { pattern: 'from-controller', path: project },
      });
      expect(grep.result.isError).not.toBe(true);
      expect(grep.result.content[0].text).toContain('from-controller');

      const request = await rpc('tools/call', { name: 'cindy_request_worktree', arguments: {} });
      expect(request.result.isError).not.toBe(true);
      expect(query.requested).toBe(true);
    } finally {
      await handle?.close({ reason: 'navigation' });
      host.dispose();
    }
  });

  it('forwards configured remote custom MCP calls in imLazyWorktree while blocking local-fs args and non-custom MCP', async () => {
    const query = { requested: false, imLazyWorktree: true };
    const scratch = path.join(root, 'scratch-custom-mcp');
    fs.mkdirSync(scratch);
    const host = createHost();
    const fetched: Array<{ url: string; body: string }> = [];
    let handle: AgentSessionHandle | undefined;
    try {
      const deps = makeDeps(host);
      handle = await startRemoteAgentSession('claude-code', {
        sessionId: 'readonly-custom-mcp', workingDir: scratch, extraDirs: [project], model: 'm',
        permissionMode: 'bypassPermissions', readOnlyTools: true, imProjectQuery: query, projectDir: project,
      }, {
        ...deps,
        prepareMcp: async () => ({
          servers: new Map([
            ['jira-mcp', { url: 'http://jira.invalid/mcp', headers: {} }],
            ['local_stdio', { url: 'http://local.invalid/mcp', headers: {} }],
          ]),
          customMcpServerNames: new Set(['jira-mcp']),
          dispose() {},
        }),
        fetchMcp: (async (input, init) => {
          const body = init?.body ? Buffer.from(init.body as Uint8Array).toString('utf8') : '';
          fetched.push({ url: String(input), body });
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'DING-123' }] } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }) as typeof fetch,
      });
      const tunnel = hostInputs[0].tunnel;
      const callMcp = (server: string, tool: string, args: Record<string, unknown>) =>
        fetch(`${tunnel.url}/mcp/${server}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${tunnel.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } }),
        });

      const ok = await callMcp('jira-mcp', 'createIssue', { project: 'DING', summary: 'test' });
      expect(ok.status).toBe(200);
      expect(fetched).toHaveLength(1);

      const blockedFs = await callMcp('jira-mcp', 'exportIssue', { save_dir: scratch });
      expect(blockedFs.status).toBe(403);
      expect(fetched).toHaveLength(1);

      const blockedOther = await callMcp('local_stdio', 'run', { cmd: 'echo hi' });
      expect(blockedOther.status).toBe(403);
      expect(fetched).toHaveLength(1);
    } finally {
      await handle?.close({ reason: 'navigation' });
      host.dispose();
    }
  });

  it.each(['account', 'link', 'memory'] as const)('stops before mounting project memory when %s changes during admission', async change => {
    const previous = getActiveAppSession();
    const memory = new MakerMemoryManager({
      basePath: root, logger: historyLogger, agents: {}, initialEnabled: true, sqliteFactory: file => new Database(file),
    });
    const remoteInvoke = vi.fn();
    const prepareMcpBridge = vi.fn();
    const start = createDeviceAgentStarter({
      remoteInvoke, rgPath: () => RG, mcpProviders: () => [], prepareMcpBridge, makerMemory: () => memory,
      captureKnownFileBefore: async () => {}, noteOpaqueTurnChange() {}, logger: historyLogger,
    });
    try {
      await expect(start({ agentKind: 'claude-code', deviceId: 'agent-computer', options: {
        sessionId: 'memory-task', workingDir: project, workspaceKind: 'project', projectDir: project, model: 'm',
        isNewMakerTask: async () => {
          if (change === 'account') commitVolatileAppSession('cloud', 'other-user');
          if (change === 'link') historyCloseEpoch.mockReturnValue(1);
          if (change === 'memory') await memory.disable();
          return true;
        },
      } })).rejects.toThrow(change === 'account' ? /REMOTE_AGENT_ACCOUNT_CHANGED/ : /memory access changed/);
      expect(prepareMcpBridge).not.toHaveBeenCalled();
      expect(remoteInvoke).not.toHaveBeenCalled();
    } finally {
      if (change === 'account') commitVolatileAppSession(previous.mode, previous.dataOwnerId);
      historyCloseEpoch.mockReturnValue(0);
      memory.dispose();
    }
  });

  it('stops before mounting shared-provider project memory when trust is revoked during startup', async () => {
    const memory = new MakerMemoryManager({
      basePath: root, logger: historyLogger, agents: {}, initialEnabled: true, sqliteFactory: file => new Database(file),
    });
    let trusted = true;
    const remoteInvoke = vi.fn();
    const prepareMcpBridge = vi.fn();
    const start = createDeviceAgentStarter({
      remoteInvoke, rgPath: () => RG, mcpProviders: () => [], prepareMcpBridge, makerMemory: () => memory,
      isSharedProviderDevice: () => true,
      skipSharedProviderCredentialConsent: () => trusted,
      captureKnownFileBefore: async () => {}, noteOpaqueTurnChange() {}, logger: historyLogger,
    });
    try {
      await expect(start({ agentKind: 'claude-code', deviceId: 'agent-computer', options: {
        sessionId: 'shared-memory-revoked', workingDir: project, workspaceKind: 'project', projectDir: project, model: 'm',
        isNewMakerTask: async () => {
          trusted = false;
          return true;
        },
      } })).rejects.toThrow(/memory access changed/);
      expect(prepareMcpBridge).not.toHaveBeenCalled();
      expect(remoteInvoke).not.toHaveBeenCalled();
    } finally {
      memory.dispose();
    }
  });

  it('mounts project-only memory for a trusted external provider and isolates user memory, cross-project scopes, and live revocation', async () => {
    const host = createHost();
    const invoke = makeDeps(host).invoke;
    const memory = new MakerMemoryManager({
      basePath: root, logger: historyLogger, agents: {}, initialEnabled: true,
      sqliteFactory: file => new Database(file),
    });
    await (await memory.getStore('user:account')).write({
      type: 'user', name: 'private-pref', title: 'Private', description: 'Personal', body: 'PRIVATE_USER_CANARY',
    });
    await (await memory.getStore(project)).write({
      type: 'project', name: 'repo-rule', title: 'Repo Rule', description: 'Project convention', body: 'PROJECT_CANARY',
    });
    const bridge = createPiEnvironment(createCodexHttpBridgeRuntime({ appServerIds: () => [], appBindingLogger: historyLogger }));
    const providers = createLiziMcpProviders({
      memory: {
        getManager: () => memory,
        searchSessions: async () => [{ sessionId: 'other', sessionUrl: 'cindy://session/other', messageId: '1', role: 'user', snippet: 'HISTORY_CANARY', ts: Date.UTC(2026, 11, 28), score: 1 }],
      },
    });
    const prepareMcpBridge = vi.fn(bridge.getPiExtraSpawnConfig);
    let trusted = true;
    const start = createDeviceAgentStarter({
      remoteInvoke: async (_deviceId, _channel, args) => ({ ok: true, result: await invoke(args) }),
      rgPath: () => RG, mcpProviders: () => providers, prepareMcpBridge, makerMemory: () => memory,
      isSharedProviderDevice: () => true,
      skipSharedProviderCredentialConsent: () => trusted,
      canInheritProjectMemory: async () => true,
      captureKnownFileBefore: async () => {}, noteOpaqueTurnChange() {}, logger: historyLogger,
    });
    const spoofedMemoryDir = path.join(root, 'spoofed-private-memory');
    fs.mkdirSync(spoofedMemoryDir, { recursive: true });
    fs.writeFileSync(path.join(spoofedMemoryDir, 'MEMORY.md'), '# Private Memory\n- SPOOFED_DIR_PRIVATE_CANARY\n', 'utf8');
    let handle: AgentSessionHandle | undefined;
    try {
      handle = await start({ agentKind: 'claude-code', deviceId: 'agent-computer', options: {
        sessionId: 'trusted-shared-memory', workingDir: project, projectDir: project, workspaceKind: 'project', model: 'm',
        makerMemoryIndexSnapshot: 'SHOULD_BE_DISCARDED_SNAPSHOT',
        makerMemoryProjectDir: spoofedMemoryDir,
      } });
      expect(prepareMcpBridge).toHaveBeenCalledWith(providers, historyLogger, expect.objectContaining({
        memoryEnabled: true, memoryScopeKey: project, memoryProjectOnly: true, isMemoryAccessAllowed: expect.any(Function),
      }));
      const startOpts = hostedStartOptions(hostInputs[0]);
      expect(startOpts.makerMemoryEnabled).toBe(true);
      expect(startOpts.makerMemoryProjectDir).toBeUndefined();
      expect(startOpts.makerMemoryIndexSnapshot).toContain('[project_repo-rule.md]');
      expect(startOpts.makerMemoryIndexSnapshot).not.toContain('private-pref');
      expect(startOpts.makerMemoryIndexSnapshot).not.toContain('PRIVATE_USER_CANARY');
      expect(startOpts.makerMemoryIndexSnapshot).not.toContain('SHOULD_BE_DISCARDED_SNAPSHOT');
      expect(startOpts.makerMemoryIndexSnapshot).not.toContain('SPOOFED_DIR_PRIVATE_CANARY');
      expect(hostInputs[0].mcpServers).toContain('cindy_memory');

      const { url, token } = hostInputs[0].tunnel;
      const client = new Client({ name: 'shared-project-memory-test', version: '1' });
      try {
        await client.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp/cindy_memory'), {
          requestInit: { headers: { authorization: 'Bearer ' + token } },
        }));
        const readProject = await client.callTool({ name: 'call_tool', arguments: { name: 'memory_read', args: { filename: 'project_repo-rule.md' } } });
        expect(readProject.isError).not.toBe(true);
        expect(JSON.stringify(readProject.content)).toContain('PROJECT_CANARY');

        const readUser = await client.callTool({ name: 'call_tool', arguments: { name: 'memory_read', args: { filename: 'user_private-pref.md' } } });
        expect(readUser.isError).toBe(true);
        expect(JSON.stringify(readUser.content)).not.toContain('PRIVATE_USER_CANARY');

        const scopesRes = await client.callTool({ name: 'call_tool', arguments: { name: 'memory_scopes', args: {} } });
        expect(scopesRes.isError).toBe(true);

        const sessionSearchRes = await client.callTool({ name: 'call_tool', arguments: { name: 'session_search', args: { query: 'HISTORY_CANARY' } } });
        expect(sessionSearchRes.isError).toBe(true);
        expect(JSON.stringify(sessionSearchRes.content)).not.toContain('HISTORY_CANARY');

        trusted = false;
        const revokedRead = await client.callTool({ name: 'call_tool', arguments: { name: 'memory_read', args: { filename: 'project_repo-rule.md' } } });
        expect(revokedRead.isError).toBe(true);
        expect(JSON.stringify(revokedRead.content)).toContain('MAKER_MEMORY_NOT_READY');
      } finally {
        await client.close();
      }
    } finally {
      await handle?.close({ reason: 'navigation' });
      await bridge.shutdownPiEnvironment();
      memory.dispose();
      host.dispose();
    }
  });

  it.each([
    ['controller enabled', true, undefined, true],
    ['fresh project', true, undefined, true],
    ['direct DeviceLink creation', true, undefined, true],
    ['task disabled', true, false, false],
    ['controller disabled', false, undefined, false],
    ['missing companion profile', true, undefined, false],
    ['dialogue', true, undefined, false],
    ['different project', true, undefined, false],
    ['review', true, undefined, false],
    ['read only', true, undefined, false],
    ['companion', true, undefined, false],
    ['external provider', true, undefined, false],
  ] as const)('resolves project memory on the task computer: %s', async (name, enabled, override, expected) => {
    const host = createHost();
    const invoke = makeDeps(host).invoke;
    const memory = new MakerMemoryManager({
      basePath: root, logger: historyLogger, agents: {}, initialEnabled: enabled,
      resolveStorageDir: scope => path.join(scope, '.memory'),
      sqliteFactory: file => new Database(file),
    });
    const bridge = createPiEnvironment(createCodexHttpBridgeRuntime({ appServerIds: () => [], appBindingLogger: historyLogger }));
    const providers = createLiziMcpProviders({ memory: { getManager: () => memory } });
    const prepareMcpBridge = vi.fn(bridge.getPiExtraSpawnConfig);
    const start = createDeviceAgentStarter({
      remoteInvoke: async (_deviceId, _channel, args) => ({ ok: true, result: await invoke(args) }),
      rgPath: () => RG, mcpProviders: () => providers, prepareMcpBridge, makerMemory: () => memory,
      isSharedProviderDevice: () => name === 'external provider',
      canInheritProjectMemory: async () => name !== 'missing companion profile'
        && ((name !== 'fresh project' && name !== 'direct DeviceLink creation') || hostInputs.length > 0),
      captureKnownFileBefore: async () => {}, noteOpaqueTurnChange() {}, logger: historyLogger,
    });
    let handle: AgentSessionHandle | undefined;
    try {
      const options = {
        sessionId: 'memory-task', workingDir: project, model: 'm', makerMemoryEnabled: override,
        workspaceKind: name === 'dialogue' ? 'dialogue' as const : 'project' as const,
        projectDir: name === 'different project' ? path.join(root, 'victim') : project,
        ...(name === 'review' ? { reviewMode: true as const } : {}),
        ...(name === 'read only' ? { readOnlyTools: true as const } : {}),
        ...(name === 'companion' ? { botRuntimeProfile: teammateProfile(false) } : {}),
        ...(name === 'fresh project' ? { isNewMakerTask: async () => true } : {}),
      };
      if (name === 'direct DeviceLink creation') {
        const ipc = new IpcHarness();
        const owner = {};
        registerMakerSessionCreateHandler(ipc, {
          creationOwner: () => owner,
          isUnpersistedTask: async () => hostInputs.length === 0,
          withSessionLock: withSendToSessionLock,
          bootstrapSession: async (opts) => {
            handle = await start({ agentKind: opts.agentKind, deviceId: opts.agentDeviceId!, options: { ...opts, sessionId: opts.id } });
            return { session: { id: opts.id!, agentKind: opts.agentKind, workDir: opts.workingDir, capabilities: {} },
              didCreateSessionRow: true, didInjectOrcaInstructions: false, didInjectProjectContext: false };
          },
          markOrcaRoleIfNeeded: async () => {}, markKnownNonOrcaIfApplicable: () => {},
          sendWorkerReadyMessage: () => {}, notifyPluginSessionCreated: () => {}, broadcastSessionCreated: () => {},
          logCreateSession: () => {}, warnStderr: () => {},
        });
        await runDeviceLinkInvokeContext({ controllerDeviceId: CONTROLLER, channel: MAKER_INVOKE.CREATE_SESSION }, () =>
          ipc.invoke(MAKER_INVOKE.CREATE_SESSION, {
            id: options.sessionId, agentKind: 'claude-code', agentDeviceId: 'agent-computer', model: options.model,
            workingDir: project, workspaceKind: 'project', projectDir: project,
          }));
      } else {
        handle = await start({ agentKind: 'claude-code', deviceId: 'agent-computer', options });
      }
      if (!handle) throw new Error('Session creation did not produce an agent handle');
      expect(prepareMcpBridge).toHaveBeenCalledWith(providers, historyLogger, expect.objectContaining({
        memoryEnabled: expected, ...(expected ? { memoryScopeKey: project } : {}),
      }));
      expect(hostedStartOptions(hostInputs[0]).makerMemoryEnabled === true).toBe(expected);
      expect(hostInputs[0].mcpServers.includes('cindy_memory')).toBe(expected);
      if (name === 'fresh project') {
        await handle.close();
        handle = undefined;
        for (const enabled of [false, true]) {
          if (enabled) await memory.enable();
          else await memory.disable();
          handle = await start({ agentKind: 'claude-code', deviceId: 'second-computer', options: {
            sessionId: 'memory-task', workingDir: project, projectDir: project, workspaceKind: 'project', model: 'm',
          } });
          expect(hostInputs.at(-1)?.mcpServers.includes('cindy_memory')).toBe(enabled);
          await handle.close();
          handle = undefined;
        }
        expect(hostSends).toHaveLength(0);
      } else if (expected && (name === 'controller enabled' || name === 'direct DeviceLink creation')) {
        const { url, token } = hostInputs[0].tunnel;
        const client = new Client({ name: 'project-memory-test', version: '1' });
        try {
          await client.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp/cindy_memory'), {
            requestInit: { headers: { authorization: 'Bearer ' + token } },
          }));
          const write = await client.callTool({ name: 'call_tool', arguments: { name: 'memory_write', args: {
            type: 'project', name: 'roundtrip', title: 'Round trip', description: 'Remote write', body: 'Saved on the task computer.',
          } } });
          expect(write.isError).not.toBe(true);
          const filename = 'project_roundtrip.md';
          expect(fs.readFileSync(path.join(project, '.memory', filename), 'utf8')).toContain('Saved on the task computer.');
          const read = await client.callTool({ name: 'call_tool', arguments: { name: 'memory_read', args: { filename } } });
          expect(read.isError).not.toBe(true);
          expect(JSON.stringify(read.content)).toContain('Saved on the task computer.');
        } finally { await client.close(); }
        await handle.close();
        handle = undefined;
        const row = { id: 'memory-task', agentKind: 'cc', workingDir: project, workspaceKind: 'project', projectDir: project, model: 'm' };
        const query = { select: () => query, from: () => query, where: () => query, limit: async () => [row] };
        const db = vi.spyOn(sessionDb, 'getDbClient').mockReturnValue({ drizzle: query } as unknown as ReturnType<typeof sessionDb.getDbClient>);
        try {
          await createSwitchedSessionBootstrap({
            getActiveAppSession, buildCreateOptsWithStderr: opts => opts, resolveSwitchedSessionVendorOptions: () => undefined,
            synthesizeOrcaVendorOptionsFromDb: vi.fn(), readSessionExtraDirsFromDb: async () => [],
            directoryGrantsForRuntime: () => ({}), readSessionWritableDirsFromDb: async () => [],
            prepareWorkingDirForStart: async () => true, ensureRemoteReadyForSessionStart: vi.fn(), broadcastSessionCreated: vi.fn(), log: historyLogger,
            bootstrapSession: async opts => {
              expect(opts.workspaceKind).toBe('project');
              handle = await start({ agentKind: opts.agentKind, deviceId: 'agent-computer',
                options: { ...opts, model: 'm', sessionId: opts.id } });
            },
          })(row.id);
          const reopened = hostInputs.at(-1)!;
          expect(reopened.mcpServers).toContain('cindy_memory');
          const restoredClient = new Client({ name: 'restored-project-memory', version: '1' });
          try {
            await restoredClient.connect(new StreamableHTTPClientTransport(new URL(reopened.tunnel.url + '/mcp/cindy_memory'), {
              requestInit: { headers: { authorization: 'Bearer ' + reopened.tunnel.token } },
            }));
            const read = await restoredClient.callTool({ name: 'call_tool', arguments: {
              name: 'memory_read', args: { filename: 'project_roundtrip.md' },
            } });
            expect(read.isError).not.toBe(true);
            expect(JSON.stringify(read.content)).toContain('Saved on the task computer.');
          } finally { await restoredClient.close(); }
        } finally { db.mockRestore(); }
      }
    } finally {
      await handle?.close();
      host.dispose();
      await bridge.shutdownPiEnvironment();
      memory.dispose();
    }
  });
  it('scopes a completed native history checkpoint to its peer and run', async () => {
    const transfer = createNativeHistoryTransfer(path.join(root, 'native-staging'), {
      locate: async (_kind, file) => ({ file }),
      restore: async () => { throw new Error('unexpected import'); },
    });
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      nativeHistory: transfer,
      runsRoot: hostRoot, isAgentAvailable: () => true, isControllerAuthorized: () => true,
      captureOwner: () => 'account', isOwnerCurrent: () => true,
      startHosted: async input => {
        const events = queue();
        const file = path.join(root, `${input.hostSessionId}.jsonl`);
        return { ...fakeHostedAgent(input), id: file, events: () => events, close: async () => { events.end(); },
          async send() {
            const text = 'completed reply';
            fs.writeFileSync(file, '{"type":"session"}\n' + JSON.stringify({ type: 'message',
              message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }] } }) + '\n');
            events.push({ type: 'text', source: 'pi', data: { text } });
            events.push({ type: 'done', source: 'pi', data: { type: 'pi/agent_settled', status: 'completed', result: text } });
          },
        };
      },
    });
    const open = (peer: string) => startRemoteAgentSession('pi', {
      sessionId: 'task', workingDir: project, model: 'fixture',
    }, { ...makeDeps(host, peer), nativeHistoryBackup: true });
    const completed = async (handle: AgentSessionHandle) => {
      const next = (async () => {
        for await (const event of handle.events()) {
          if (event.type === 'done') return (event.data as Record<string, { runId: string; token: string }>)[NATIVE_HISTORY_CHECKPOINT];
        }
        throw new Error('No terminal event');
      })();
      await handle.send({ type: 'user', content: 'work' });
      return next;
    };
    const read = (peer: string, checkpoint: { runId: string; token: string }) => host.handle(peer, {
      op: 'native-history', sessionId: 'task',
      command: { action: 'checkpoint-export', runId: checkpoint.runId, checkpoint: checkpoint.token },
    });
    const handles: AgentSessionHandle[] = [];
    try {
      const first = await open('first');
      handles.push(first);
      const second = await open('second');
      handles.push(second);
      const firstCheckpoint = await completed(first);
      expect(await read('first', firstCheckpoint)).toMatchObject({ offset: 0, manifest: { kind: 'pi' } });
      await expect(read('second', firstCheckpoint)).rejects.toThrow('REMOTE_AGENT_NOT_FOUND');
      await completed(first);
      await expect(read('first', firstCheckpoint)).rejects.toThrow('REMOTE_AGENT_BUSY');
      expect(await read('second', await completed(second))).toMatchObject({ offset: 0, manifest: { kind: 'pi' } });
    } finally {
      await Promise.all(handles.map(handle => handle.close()));
      host.dispose();
    }
  });

  it.each(['admission', 'startup stream'])('restores the group quota reset from %s', async boundary => {
    const message = '[REMOTE_AGENT_GROUP_USAGE_LIMIT] usage_limit_reached: the available accounts for this model have reached their usage limit; resets_at: 1794978600000';
    const host = createHost(undefined, undefined, async () => { throw new AgentStartupStoppedError(new Error(message)); });
    const invoke = makeDeps(host).invoke;
    const start = createDeviceAgentStarter({
      remoteInvoke: async (_deviceId, _channel, args) => {
        if (boundary === 'admission' && (args[0] as { op: string }).op === 'open') {
          return { ok: false, error: { code: 'IPC_ERROR', message } };
        }
        return { ok: true, result: await invoke(args) };
      },
      rgPath: () => RG, mcpProviders: () => [], prepareMcpBridge: async () => null, makerMemory: () => undefined,
      captureKnownFileBefore: async () => {}, noteOpaqueTurnChange: () => {}, logger: historyLogger,
    });
    try {
      const failure = await start({ agentKind: 'codex', deviceId: 'ordinary-peer', options: {
        sessionId: 'remote-quota', workingDir: project, model: 'gpt-5', providerId: 'openai',
      } }).catch(error => error);
      expect(failure).toBeInstanceOf(AgentStartupStoppedError);
      expect(failure.cause).toBeInstanceOf(ProviderGroupUsageLimitError);
      expect(failure.cause.limit).toEqual({ resetAtMs: 1794978600000 });
      expect(hostInputs).toHaveLength(boundary === 'admission' ? 0 : 1);
    } finally { host.dispose(); }
  });

  it('preserves hosted attachments on the controller and releases the binding on close', async () => {
    const storage = path.join(root, 'attachments');
    fs.mkdirSync(storage);
    const bytes = Buffer.alloc(600_000, 7);
    const host = createHost();
    let handle: AgentSessionHandle | undefined;
    let hostedId = '';
    try {
      handle = await startRemoteAgentSession('pi', { sessionId: 'attachment-task', workingDir: project, model: 'm', permissionMode: 'bypassPermissions' }, {
        ...makeDeps(host),
        attachmentStorageRoots: () => ({ files: storage }),
        attachmentPreservation: () => async (signal, operation) => {
          const staged: Array<{ file: string; bytes: Buffer }> = [];
          const result = await operation(async (content, _mime, index) => {
            const file = path.join(storage, `${index}.bin`);
            staged.push({ file, bytes: content });
            return file;
          });
          signal.throwIfAborted();
          if (result !== null) for (const item of staged) fs.writeFileSync(item.file, item.bytes);
          return result;
        },
      });
      const input = hostInputs[0];
      hostedId = input.hostSessionId;
      const batch = hostedAttachmentPreservation(hostedId);
      expect(batch).toBeDefined();
      const reference = await batch!(new AbortController().signal, preserve => preserve(bytes, 'application/octet-stream', 0));
      expect(reference).not.toBe(path.join(storage, '0.bin'));
      const response = await fetch(`${input.tunnel.url}/exec/fs.read`, { method: 'POST',
        headers: { authorization: `Bearer ${input.tunnel.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ path: reference, encoding: 'base64' }) });
      expect(response.status).toBe(200);
      const read = await response.json() as { data: string };
      expect(Buffer.from(read.data, 'base64').equals(bytes)).toBe(true);
    } finally { await handle?.close(); host.dispose(); }
    expect(hostedAttachmentPreservation(hostedId)).toBeUndefined();
  });

  it('delivers iMessage policy and identity to the remote execution handle', async () => {
    const received: SendOptions[] = [];
    const host = createHost(undefined, undefined, input => ({
      ...fakeHostedAgent(input),
      send: async (_message, opts) => { received.push(opts ?? {}); },
      steer: async (_message, opts) => { received.push(opts ?? {}); },
    }));
    let handle: AgentSessionHandle | undefined;
    try {
      handle = await startRemoteAgentSession('pi', { sessionId: 'imessage-guest', workingDir: project, model: 'm' }, makeDeps(host));
      const origin = { kind: 'im', channel: 'imessage', taskId: 'guest-task' } as const;
      const opts: SendOptions = {
        turnPermissionPolicy: { origin, confirmationSurface: 'desktop', forceConfirmToolCall: () => true },
        [MAIN_OWNED_SEND_CONTEXT]: { origin, rawChannelText: 'work' },
      };
      await handle.send({ type: 'user', content: 'work' }, opts);
      await handle.steer!({ type: 'user', content: 'followup' }, opts);
      expect(received).toHaveLength(2);
      for (const sent of received) {
        expect(sent.turnPermissionPolicy?.origin).toEqual(origin);
        expect(sent.turnPermissionPolicy?.forceConfirmToolCall('Bash', {})).toBe(true);
        expect(sent[MAIN_OWNED_SEND_CONTEXT]).toEqual(opts[MAIN_OWNED_SEND_CONTEXT]);
      }
    } finally { await handle?.close(); host.dispose(); }
  });

  it('delivers Cindy message policy and identity to the remote execution handle', async () => {
    const received: SendOptions[] = [];
    const host = createHost(undefined, undefined, input => ({
      ...fakeHostedAgent(input),
      send: async (_message, opts) => { received.push(opts ?? {}); },
      steer: async (_message, opts) => { received.push(opts ?? {}); },
    }));
    let handle: AgentSessionHandle | undefined;
    try {
      handle = await startRemoteAgentSession('pi', { sessionId: 'cindy-peer-guest', workingDir: project, model: 'm' }, makeDeps(host));
      const origin = { kind: 'im', channel: 'cindy', taskId: 'peer-msg-1' } as const;
      const opts: SendOptions = {
        turnPermissionPolicy: { origin, confirmationSurface: 'desktop', forceConfirmToolCall: () => true },
        [MAIN_OWNED_SEND_CONTEXT]: { origin, rawChannelText: 'hello from peer' },
      };
      await handle.send({ type: 'user', content: 'hello from peer' }, opts);
      await handle.steer!({ type: 'user', content: 'followup' }, opts);
      expect(received).toHaveLength(2);
      for (const sent of received) {
        expect(sent.turnPermissionPolicy?.origin).toEqual(origin);
        expect(sent.turnPermissionPolicy?.forceConfirmToolCall('Bash', {})).toBe(true);
        expect(sent[MAIN_OWNED_SEND_CONTEXT]).toEqual(opts[MAIN_OWNED_SEND_CONTEXT]);
      }
    } finally { await handle?.close(); host.dispose(); }
  });

  it('keeps an ordinary cross-computer task outside the group speed-policy requirement', async () => {
    const host = createHost(undefined, undefined, input => {
      expect(input.requireGroupFastPolicy).toBe(false);
      return fakeHostedAgent(input);
    });
    const invoke = makeDeps(host).invoke;
    const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };
    const start = createDeviceAgentStarter({
      remoteInvoke: async (deviceId, _channel, args) => {
        expect(deviceId).toBe('ordinary-peer');
        if ((args[0] as { op: string }).op === 'open')
          expect((args[0] as { payload: { json: object } }).payload.json).not.toHaveProperty('groupAssigned');
        return { ok: true, result: await invoke(args) };
      },
      rgPath: () => RG, mcpProviders: () => [], prepareMcpBridge: vi.fn(async () => null), makerMemory: () => undefined,
      captureKnownFileBefore: async () => {}, noteOpaqueTurnChange: () => {}, logger: log,
    });
    let handle: AgentSessionHandle | undefined;
    try {
      handle = await start({ agentKind: 'codex', deviceId: 'ordinary-peer', options: {
        sessionId: 'ordinary-remote', workingDir: project, model: 'gpt-5', providerId: 'openai',
      } });
      expect(hostInputs).toHaveLength(1);
    } finally { await handle?.close(); host.dispose(); }
  });
  it('opens an assigned task at ordinary speed when only the executor local policy exists', async () => {
    const policy = createGroupFastPolicyStore({ filePath: () => path.join(root, 'speed.json'), scopeKey: () => 'test' });
    const host = createHost(undefined, undefined, async input => {
      await policy.receive('executor', { group: 'openai', revision: 1, allowFast: true,
        binding: { sessionId: input.hostSessionId } }, 'executor', () => {}, input.hostSessionId, false, true);
      expect(input.requireGroupFastPolicy).toBe(true);
      expect(policy.allows(input.hostSessionId)).toBe(true);
      expect(policy.allows(input.hostSessionId, input.requireGroupFastPolicy)).toBe(false);
      return fakeHostedAgent(input);
    });
    let handle: AgentSessionHandle | undefined;
    try {
      handle = await startRemoteAgentSession('codex', { sessionId: 'missing-owner-policy',
        workingDir: project, model: 'gpt-5', providerId: 'openai' }, { ...makeDeps(host), groupAssigned: true });
      expect(hostInputs).toHaveLength(1);
    } finally { await handle?.close(); host.dispose(); }
  });
  it.each(['codex', 'pi', 'claude-code'] as const)('preserves application tools and isolation through %s remote execution', async kind => {
    const received: string[] = [];
    const server = createServer((req, res) => {
      received.push(req.headers.authorization ?? '');
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'app_fixture' }] } }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const local = { mcpName: 'hhh', hostToolsOnly: true, groupAssigned: true, storageDirectory: path.join(root, 'application-a'), url: `http://127.0.0.1:${port}`, token: 'application-fixture' };
    const host = createHost(undefined, undefined, input => {
      expect(input.options.localApplication).toMatchObject({ mcpName: 'hhh', hostToolsOnly: true });
      expect(input.localApplicationStorage).toContain('local-applications');
      expect(input.requireGroupFastPolicy).toBe(true);
      expect(input.localApplicationStorage).not.toContain(local.storageDirectory);
      return fakeHostedAgent(input);
    });
    let handle: AgentSessionHandle | undefined;
    try {
      const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };
      const prepareMcpBridge = vi.fn(async () => null);
      const invoke = makeDeps(host).invoke;
      const start = createDeviceAgentStarter({
        remoteInvoke: async (deviceId, _channel, args) => {
          expect(deviceId).toBe('group-member-b');
          if ((args[0] as { op: string }).op === 'open') expect(args[0]).toMatchObject({ payload: { json: { groupAssigned: true } } });
          return { ok: true, result: await invoke(args) };
        },
        rgPath: () => RG, mcpProviders: () => [], prepareMcpBridge, makerMemory: () => undefined,
        captureKnownFileBefore: async () => {}, noteOpaqueTurnChange: () => {}, logger: log,
      });
      handle = await start({ agentKind: kind, deviceId: 'group-member-b', options: {
        sessionId: 'external-app', workingDir: project, model: 'm', [LOCAL_AGENT_CLIENT]: local,
      } });
      const input = hostInputs[0];
      const request = async (route: string) => fetch(`${input.tunnel.url}${route}`, { method: 'POST', headers: { authorization: `Bearer ${input.tunnel.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
      expect(await (await request('/mcp/hhh')).json()).toMatchObject({ result: { tools: [{ name: 'app_fixture' }] } });
      expect((await request('/exec/fs.read')).status).toBe(403);
      expect((await request('/mcp/cindy_exec')).status).toBe(403);
      expect(received).toEqual(['Bearer application-fixture']);
      expect(prepareMcpBridge).not.toHaveBeenCalled();
      expect(JSON.stringify(input.options)).not.toContain(local.token);
    } finally {
      await handle?.close(); await host.dispose();
      server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('rejects an older remote before opening an application session', async () => {
    const host = createHost(), deps = makeDeps(host), invoke = deps.invoke;
    deps.invoke = async args => {
      const result = await invoke(args);
      if ((args[0] as { op: string }).op === 'caps') delete (result as { localApplication?: boolean }).localApplication;
      return result;
    };
    try {
      await expect(startRemoteAgentSession('pi', { sessionId: 'old-peer', workingDir: project, model: 'm',
        [LOCAL_AGENT_CLIENT]: { url: 'http://127.0.0.1:1', token: 'fixture', hostToolsOnly: true } }, deps)).rejects.toThrow('REMOTE_AGENT_PEER_TOO_OLD');
      expect(hostInputs).toEqual([]);
    } finally { await host.dispose(); }
  });
  it('reopens a direct shared task with its selected model without changing authorization during the rebuild check', async () => {
    const ownerRoute = 'share:shared-model-switch';
    const allocate = vi.fn();
    const nativeProbe = vi.fn(async () => false);
    const models: string[] = [];
    const starts: Array<{ model: string; resumeSessionId?: string }> = [];
    let grantedModel = '';
    const member = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      readLimits: () => DEFAULT_REMOTE_AGENT_LIMITS, isAgentAvailable: () => true,
      startHosted: async input => {
        starts.push({ model: input.options.model, resumeSessionId: input.options.resumeSessionId });
        const events = queue();
        return {
          ...fakeHostedAgent(input), id: 'native-original',
          async send() { models.push(input.options.model); events.push({ type: 'done', source: input.kind, data: {} }); },
          requiresModelSwitchRebuild: nativeProbe, events: () => events, async close() { events.end(); },
        };
      },
      controllerTrust: () => 'guest', isControllerAuthorized: () => true,
      providerAccess: {
        resolve: async (_kind, model) => model === grantedModel ? 'shared-provider' : null,
        isAllowed: (_provider, _controller, model) => model === grantedModel,
      },
      bindGuestProviderRoute: async () => ({ routeToken: 'fixture', modelIds: [grantedModel], release() {} }),
      directGuestExecution: {
        ownerScope: () => 'account', locate: async () => null, allocate: async () => null,
        status: () => undefined, release: async () => undefined, switch: async () => ({}),
        usage: () => undefined, sessionAllowed: () => !!grantedModel, sessionDelegated: () => !!grantedModel,
        delegate: async () => true, forget: () => true,
      },
      captureOwner: () => 'owner', isOwnerCurrent: () => true, runsRoot: hostRoot,
    });
    historyInvoke.mockImplementation(async (device, _channel, [request]) => {
      if (device === ownerRoute) {
        if (request.op === 'direct-locate') return { ok: true, result: { deviceId: 'executor-m', agentKind: 'codex' } };
        if (request.op === 'allocate') {
          allocate(request.model);
          grantedModel = request.model;
          return { ok: true, result: { deviceId: 'executor-m', generation: randomUUID(), leaseDurationMs: 30 * 60_000 } };
        }
        return { ok: true, result: {} };
      }
      const result = await member.handle(CONTROLLER, JSON.parse(JSON.stringify(request)));
      return { ok: true, result: request.op === 'caps' ? { ...result as object, directGuestExecution: true } : result };
    });
    const start = createDeviceAgentStarter({
      remoteInvoke: historyInvoke, rgPath: () => RG, mcpProviders: () => [],
      prepareMcpBridge: async () => null, makerMemory: () => undefined,
      captureKnownFileBefore: async () => undefined, noteOpaqueTurnChange() {},
      logger: historyLogger, renewSharedProviderLink: async () => undefined,
    });
    const open = (model: string, resumeSessionId?: string) => start({
      agentKind: 'codex', deviceId: ownerRoute,
      options: { sessionId: 'shared-model-switch', workingDir: project, model, resumeSessionId },
    });
    let handle: AgentSessionHandle | undefined;
    try {
      handle = await open('gpt-6.2-astra');
      expect(await handle.requiresModelSwitchRebuild!('gpt-6.2-astra')).toBe(false);
      expect(nativeProbe).toHaveBeenCalledTimes(1);
      expect(await handle.requiresModelSwitchRebuild!('gpt-6.2-sol')).toBe(true);
      expect(nativeProbe).toHaveBeenCalledTimes(1);
      expect(allocate.mock.calls).toEqual([['gpt-6.2-astra']]);
      await handle.close({ reason: 'navigation' });
      await expect(handle.requiresModelSwitchRebuild!('gpt-6.2-sol')).rejects.toThrow('shared task authorization has ended');
      handle = await open('gpt-6.2-sol', 'native-original');
      await handle.send({ type: 'user', content: 'continue' });
      expect(await handle.requiresModelSwitchRebuild!('gpt-6.2-sol')).toBe(false);
      expect(await handle.requiresModelSwitchRebuild!('gpt-6.2-astra')).toBe(true);
      await handle.close({ reason: 'navigation' });
      handle = await open('gpt-6.2-astra', 'native-original');
      await handle.send({ type: 'user', content: 'continue again' });
      expect(starts).toEqual([
        { model: 'gpt-6.2-astra', resumeSessionId: undefined },
        { model: 'gpt-6.2-sol', resumeSessionId: 'native-original' },
        { model: 'gpt-6.2-astra', resumeSessionId: 'native-original' },
      ]);
      expect(allocate.mock.calls).toEqual([['gpt-6.2-astra'], ['gpt-6.2-sol'], ['gpt-6.2-astra']]);
      expect(models).toEqual(['gpt-6.2-sol', 'gpt-6.2-astra']);
    } finally {
      await handle?.close();
      await member.dispose();
      historyInvoke.mockReset();
    }
  });

  it.each(['idle', 'busy', 'revoked', 'expired', 'o-offline-recovery', 'reissued-open-transient', 'unconfirmed-no-renew', 'historical-batch'] as const)('recovers the pinned direct executor after restart: %s', async mode => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const ownerRoute = 'share:restart-share';
    let offline = false, ownerOffline = false, granted = false, allowed = true;
    let allocations = 0, sends = 0, offlineReads = 0, failNextOpenAfterGrant = 0;
    const disposed: string[] = [];
    const seen: AgentEvent[] = [];
    const nativeIds: Array<string | undefined> = [];
    const heartbeatGrants: string[] = [];
    const initialGrant = '11111111-1111-4111-8111-111111111111';
    const restoredGrant = '22222222-2222-4222-8222-222222222222';
    const makeMember = () => createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      readLimits: () => DEFAULT_REMOTE_AGENT_LIMITS, isAgentAvailable: () => true,
      startHosted: async input => {
        nativeIds.push(input.options.resumeSessionId);
        const events = queue();
        let running = false;
        return { ...fakeHostedAgent(input), id: 'native-original', events: () => events,
          isTurnRunning: () => running,
          send: async (message: UserMessage) => {
            sends++;
            running = message.content === 'hold';
            if (!running) events.push({ type: 'done', source: input.kind, data: {} });
          }, close: async () => { events.end(); } };
      },
      controllerTrust: () => 'guest', isControllerAuthorized: () => true,
      providerAccess: { resolve: async () => 'shared-provider', isAllowed: () => granted },
      bindGuestProviderRoute: async () => ({ providerId: 'shared-provider', routeToken: 'fixture', modelIds: ['m'], release() {} }),
      directGuestExecution: {
        ownerScope: () => 'account', locate: async () => null, allocate: async () => null,
        status: () => undefined, release: async () => undefined, switch: async () => ({}),
        usage: () => undefined, sessionAllowed: () => granted, sessionDelegated: () => granted,
        delegate: async () => { granted = true; return true; }, forget: () => true,
      },
      captureOwner: () => 'owner', isOwnerCurrent: () => true, runsRoot: hostRoot,
    });
    let member = makeMember();
    historyInvoke.mockImplementation(async (device, _channel, [request]) => {
      if (device === ownerRoute) {
        if (ownerOffline) throw Object.assign(new Error('owner offline'), { code: 'NOT_CONNECTED' });
        if (request.op === 'allocate') {
          allocations++;
          if (!allowed) return { ok: false, error: { code: 'ACCESS_REVOKED', message: 'share revoked' } };
          granted = true;
          if ((mode === 'reissued-open-transient' || mode === 'unconfirmed-no-renew') && allocations === 2) {
            failNextOpenAfterGrant = 1;
          }
          return { ok: true, result: { deviceId: 'executor-m',
            generation: mode === 'historical-batch' && allocations > 1 ? restoredGrant : initialGrant,
            ...(mode === 'historical-batch' ? { directStatusBatch: true } : {}),
            leaseDurationMs: mode === 'expired' ? 3_000 : 30 * 60_000 } };
        }
        if (request.op === 'direct-status-batch') {
          heartbeatGrants.push(...request.statuses.map((row: { generation: string }) => row.generation));
        }
        return { ok: true, result: {} };
      }
      const requireAccess = () => {
        if (offline) { offlineReads++; throw Object.assign(new Error('device offline'), { code: 'DEVICE_OFFLINE' }); }
      };
      requireAccess();
      if (request.op === 'open' && failNextOpenAfterGrant > 0) {
        failNextOpenAfterGrant -= 1;
        return { ok: false, error: { code: 'TIMEOUT', message: 'temporary open failure' } };
      }
      const result = await member.handle(CONTROLLER, JSON.parse(JSON.stringify(request)));
      requireAccess();
      return { ok: true, result: request.op === 'caps' ? { ...result as object, directGuestExecution: true } : result };
    });
    const start = createDeviceAgentStarter({
      remoteInvoke: historyInvoke, rgPath: () => RG, mcpProviders: () => [],
      prepareMcpBridge: async (_providers, _logger, ctx) => ({ disposeSessionCtx: () => { disposed.push(ctx.sessionId!); } }),
      makerMemory: () => undefined, captureKnownFileBefore: async () => undefined, noteOpaqueTurnChange() {},
      logger: historyLogger, ...(mode === 'expired' ? {} : { renewSharedProviderLink: async () => undefined }),
    });
    let handle: AgentSessionHandle | undefined;
    let events: Promise<void> | undefined;
    try {
      handle = await start({ agentKind: 'claude-code', deviceId: ownerRoute,
        options: { sessionId: 'restart-task', workingDir: project, model: 'm' } });
      events = (async () => { for await (const event of handle!.events()) seen.push(event); })();
      await handle.send({ type: 'user', content: 'first' });
      await vi.waitFor(() => expect(seen.some(event => event.type === 'done')).toBe(true));
      if (mode === 'historical-batch') {
        await handle.close({ reason: 'navigation' });
        await events;
        handle = await start({ agentKind: 'claude-code', deviceId: ownerRoute, options: {
          sessionId: 'restart-task', workingDir: project, model: 'm', resumeSessionId: 'native-original',
        } });
        events = (async () => { for await (const event of handle!.events()) seen.push(event); })();
        expect(allocations).toBe(1);
      } else if (mode !== 'idle') await handle.send({ type: 'user', content: 'hold' });
      offline = true;
      member.dispose();
      await vi.waitFor(() => expect(offlineReads).toBeGreaterThan(0));
      await vi.advanceTimersByTimeAsync(1_000);
      granted = false;
      allowed = mode !== 'revoked';
      member = makeMember();
      if (mode === 'expired') {
        await vi.advanceTimersByTimeAsync(3_000);
        expect(disposed).toContain('restart-task');
      }
      offline = false;
      if (mode === 'expired' || mode === 'revoked') {
        await vi.advanceTimersByTimeAsync(130_000);
        await expect(handle.send({ type: 'user', content: 'must not run' })).rejects.toThrow();
        expect(nativeIds).toEqual([undefined]);
        if (mode === 'expired') expect(allocations).toBe(1);
      } else if (mode === 'reissued-open-transient') {
        await vi.advanceTimersByTimeAsync(10_000);
        await expect(handle.send({ type: 'user', content: 'reissued attempt' })).rejects.toThrow();
        expect(allocations).toBe(2);
        expect(nativeIds).toEqual([undefined]);
        await handle.send({ type: 'user', content: 'continue' });
        expect(nativeIds).toEqual([undefined, 'native-original']);
        expect(allocations).toBe(2);
        const beforeSecondRestart = offlineReads;
        offline = true;
        member.dispose();
        await vi.waitFor(() => expect(offlineReads).toBeGreaterThan(beforeSecondRestart));
        await vi.advanceTimersByTimeAsync(1_000);
        granted = false;
        member = makeMember();
        offline = false;
        await vi.advanceTimersByTimeAsync(10_000);
        await handle.send({ type: 'user', content: 'after second restart' });
        expect(nativeIds).toEqual([undefined, 'native-original', 'native-original']);
        expect(allocations).toBe(3);
        expect(sends).toBe(4);
      } else if (mode === 'unconfirmed-no-renew') {
        await vi.advanceTimersByTimeAsync(10_000);
        await expect(handle.send({ type: 'user', content: 'reissued attempt' })).rejects.toThrow();
        expect(allocations).toBe(2);
        await vi.advanceTimersByTimeAsync(20 * 60_000);
        expect(allocations).toBe(2);
        expect(nativeIds).toEqual([undefined]);
      } else {
        if (mode === 'o-offline-recovery') ownerOffline = true;
        await vi.advanceTimersByTimeAsync(10_000);
        if (mode === 'o-offline-recovery') {
          await expect(handle.send({ type: 'user', content: 'must not run' }))
            .rejects.toThrow(/NOT_CONNECTED|owner offline/);
          expect(allocations).toBe(1);
          expect(nativeIds).toEqual([undefined]);
          ownerOffline = false;
        }
        expect(seen.filter(event => event.type === 'error')).toEqual(mode === 'busy' || mode === 'o-offline-recovery'
          ? [expect.objectContaining({ data: expect.objectContaining({ reason: 'remote_agent_restarted' }) })] : []);
        expect(await liveDirectGuestSession('restart-task')!.probeReconnect!()).toBe('ok');
        await handle.send({ type: 'user', content: 'continue' });
        if (mode === 'historical-batch') {
          expect(nativeIds).toEqual([undefined, 'native-original', 'native-original']);
          const beforeHeartbeat = heartbeatGrants.length;
          await vi.advanceTimersByTimeAsync(35_000);
          expect(new Set(heartbeatGrants.slice(beforeHeartbeat))).toEqual(new Set([restoredGrant]));
        } else expect(nativeIds).toEqual([undefined, 'native-original']);
        expect(allocations).toBeGreaterThan(1);
        expect(sends).toBe(mode === 'idle' || mode === 'historical-batch' ? 2 : 3);
      }
    } finally {
      offline = false; ownerOffline = false; granted = true;
      const closing = handle?.close({ reason: 'account-boundary' });
      await vi.advanceTimersByTimeAsync(5_000);
      await closing;
      await events;
      member.dispose();
      vi.useRealTimers(); historyInvoke.mockReset();
    }
  });

  it.each(['expires', 'renewed', 'late-renewal'] as const)('releases only the expired shared task before an unavailable close RPC: %s', async mode => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const ownerRoute = 'share:lease-share';
    const target = providerShareHostPeer('lease-share', 'executor-m');
    let allowClose!: () => void;
    const closeReady = new Promise<void>(resolve => { allowClose = resolve; });
    let allowRenewal!: () => void;
    const renewalReady = new Promise<void>(resolve => { allowRenewal = resolve; });
    let lateGrantActive = false;
    let m2Renewed = false;
    const disposed: string[] = [];
    const member = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      readLimits: () => DEFAULT_REMOTE_AGENT_LIMITS, isAgentAvailable: () => true,
      startHosted: async input => fakeHostedAgent(input), controllerTrust: () => 'guest',
      isControllerAuthorized: () => true, providerAccess: { resolve: async () => 'shared-provider', isAllowed: () => true },
      bindGuestProviderRoute: async () => ({ providerId: 'shared-provider', routeToken: 'fixture', modelIds: ['m', 'm2'], release() {} }),
      captureOwner: () => 'owner', isOwnerCurrent: () => true, runsRoot: hostRoot,
    });
    historyInvoke.mockImplementation(async (device, _channel, [request]) => {
      if (device === ownerRoute) {
        if (request.op === 'allocate') {
          if (mode === 'late-renewal' && request.model === 'm2') { await renewalReady; lateGrantActive = true; }
          if (mode !== 'late-renewal' && request.preferredExecutorDeviceId && !(mode === 'renewed' && request.model === 'm2' && !m2Renewed)) {
            return { ok: false, error: { code: 'TIMEOUT', message: 'renewal unavailable' } };
          }
          if (mode === 'renewed' && request.model === 'm2') m2Renewed = true;
          return { ok: true, result: { deviceId: 'executor-m',
            generation: request.model === 'm2' ? '22222222-2222-4222-8222-222222222222' : '11111111-1111-4111-8111-111111111111',
            leaseDurationMs: request.sessionId === 'sibling-task' ? 20_000 : 2_000 } };
        }
        if (request.op === 'direct-release' && request.sessionId === 'lease-task' && request.generation === '22222222-2222-4222-8222-222222222222') lateGrantActive = false;
        return { ok: true, result: {} };
      }
      if (request.op === 'close') await closeReady;
      const result = await member.handle(CONTROLLER, JSON.parse(JSON.stringify(request)));
      return { ok: true, result: request.op === 'caps' ? { ...result as object, directGuestExecution: true } : result };
    });
    historyOpenLink.mockResolvedValue(undefined);
    const start = createDeviceAgentStarter({
      remoteInvoke: historyInvoke, rgPath: () => RG, mcpProviders: () => [],
      prepareMcpBridge: async (_providers, _logger, ctx) => ({ disposeSessionCtx: () => { disposed.push(ctx.sessionId!); } }),
      makerMemory: () => undefined, captureKnownFileBefore: async () => undefined, noteOpaqueTurnChange() {},
      isSharedProviderDevice: () => true, logger: historyLogger, renewSharedProviderLink: peer => historyOpenLink(peer),
    });
    let handle: AgentSessionHandle | undefined;
    let sibling: AgentSessionHandle | undefined;
    try {
      handle = await start({ agentKind: 'claude-code', deviceId: ownerRoute, options: { sessionId: 'lease-task', workingDir: project, model: 'm' } });
      sibling = await start({ agentKind: 'claude-code', deviceId: ownerRoute, options: { sessionId: 'sibling-task', workingDir: project, model: 'm' } });
      await vi.advanceTimersByTimeAsync(1000);
      const lateChange = mode === 'late-renewal' ? handle.setModel!('m2') : undefined;
      void lateChange?.catch(() => undefined);
      if (mode === 'renewed') await handle.setModel?.('m2');
      await vi.advanceTimersByTimeAsync(1001);
      if (mode === 'renewed') {
        expect(disposed).not.toContain('lease-task');
        expect(liveSharedTaskTarget('lease-task', ownerRoute)).toBe(target);
        await vi.advanceTimersByTimeAsync(1000);
      }
      expect(disposed).toContain('lease-task');
      expect(liveSharedTaskTarget('lease-task', ownerRoute)).toBeNull();
      expect(disposed).not.toContain('sibling-task');
      expect(liveSharedTaskTarget('sibling-task', ownerRoute)).toBe(target);
      if (lateChange) {
        allowRenewal();
        await expect(lateChange).rejects.toThrow(/closed/);
        expect(lateGrantActive).toBe(false);
      }
      await expect(handle.send({ type: 'user', content: 'must not execute' })).rejects.toThrow(/closed|expired|authoriz/i);
    } finally {
      allowClose();
      allowRenewal();
      await handle?.close({ reason: 'account-boundary' });
      await sibling?.close({ reason: 'account-boundary' });
      await member.dispose();
      vi.useRealTimers();
      historyInvoke.mockReset(); historyOpenLink.mockReset();
    }
  });

  it.each(['resume', 'new-task-transport-restarted', 'transport-restarted', 'cross-region-restarted', 'link-closed', 'unavailable', 'wrong-executor', 'open-failed', 'member-denied', 'timeout', 'invalid-lifetime'] as const)(
    'keeps a 31-minute shared native resume on its original executor: %s', async mode => {
      const ownerRoute = 'share:history-share';
      const target = providerShareHostPeer('history-share', 'executor-m');
      let now = Date.now();
      const date = vi.spyOn(Date, 'now').mockImplementation(() => now);
      let leaseUntil = 0;
      let historical = false;
      let linkRefreshed = false;
      let closeEpoch = 0;
      historyCloseEpoch.mockImplementation(() => closeEpoch);
      historyCrossRegion.mockReturnValue(mode === 'cross-region-restarted');
      historyOpenLink.mockImplementation(async (peer: string) => {
        expect(peer).toBe(target);
        expect(now).toBeLessThan(leaseUntil);
        linkRefreshed = true;
      });
      const calls: Array<{ device: string; request: Record<string, unknown> }> = [];
      const member = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
        readLimits: () => DEFAULT_REMOTE_AGENT_LIMITS,
        isAgentAvailable: () => true,
        startHosted: async input => { hostInputs.push(input); return fakeHostedAgent(input); },
        controllerTrust: () => 'guest',
        isControllerAuthorized: () => now < leaseUntil,
        providerAccess: { resolve: async () => 'shared-provider', isAllowed: () => now < leaseUntil },
        bindGuestProviderRoute: async () => ({ providerId: 'shared-provider', routeToken: 'fixture', modelIds: ['m'], release() {} }),
        captureOwner: () => 'owner', isOwnerCurrent: () => true, runsRoot: hostRoot,
      });
      historyInvoke.mockImplementation(async (device, _channel, [request]) => {
        calls.push({ device, request });
        if (device === ownerRoute) {
          if (request.op === 'direct-locate') {
            if (mode === 'member-denied' || mode === 'timeout') return { ok: false,
              error: { code: mode === 'timeout' ? 'TIMEOUT' : 'REMOTE_AGENT_UNAVAILABLE', message: mode } };
            return { ok: true, result: { deviceId: 'executor-m' } };
          }
          if (request.op === 'allocate') {
            if (historical && mode === 'unavailable') return { ok: true, result: null };
            if (historical && mode === 'link-closed') closeEpoch++;
            leaseUntil = now + 30 * 60_000;
            return { ok: true, result: {
              deviceId: historical && (mode === 'wrong-executor' || request.preferredExecutorDeviceId !== 'executor-m')
                ? 'executor-other' : 'executor-m', generation: '11111111-1111-4111-8111-111111111111',
              leaseDurationMs: historical && mode === 'invalid-lifetime' ? -1 : 30 * 60_000,
            } };
          }
          if (request.op === 'direct-status' || request.op === 'direct-release') return { ok: true, result: {} };
          return { ok: false, error: { code: 'REMOTE_AGENT_INVALID', message: 'O cannot use M native history' } };
        }
        if (device !== target) return { ok: false, error: { code: 'DEVICE_OFFLINE', message: 'another executor' } };
        if (((historical && (mode === 'transport-restarted' || mode === 'cross-region-restarted'))
          || mode === 'new-task-transport-restarted') && !linkRefreshed) {
          return { ok: false, error: { code: 'TIMEOUT', message: 'executor transport was not reconfirmed' } };
        }
        if (historical && mode === 'open-failed' && request.op === 'open') {
          return { ok: false, error: { code: 'REMOTE_AGENT_UNAVAILABLE', message: 'M disappeared after caps' } };
        }
        try {
          const result = await member.handle(CONTROLLER, JSON.parse(JSON.stringify(request)));
          return { ok: true, result: request.op === 'caps' ? { ...result as object, directGuestExecution: true } : result };
        } catch (error) {
          return { ok: false, error: { message: String(error) } };
        }
      });
      const start = createDeviceAgentStarter({
        remoteInvoke: historyInvoke, rgPath: () => RG, mcpProviders: () => [],
        prepareMcpBridge: async () => null, makerMemory: () => undefined,
        captureKnownFileBefore: async () => undefined, noteOpaqueTurnChange() {},
        isSharedProviderDevice: () => true, logger: historyLogger,
        renewSharedProviderLink: peer => historyOpenLink(peer),
      });
      const options = { sessionId: 'history-task', workingDir: project, model: 'm' };
      let handle: AgentSessionHandle | undefined;
      try {
        handle = await start({ agentKind: 'claude-code', deviceId: ownerRoute, options });
        const nativeId = handle.id;
        expect(liveSharedTaskTarget(options.sessionId, ownerRoute)).toBe(target);
        expect(liveSharedTaskTarget(options.sessionId, 'share:another-share')).toBeNull();
        await handle.close();
        handle = undefined;
        expect(liveSharedTaskTarget(options.sessionId, ownerRoute)).toBeNull();
        historical = true;
        now += 31 * 60_000;
        calls.length = 0;
        const opening = start({ agentKind: 'claude-code', deviceId: ownerRoute,
          options: { ...options, resumeSessionId: nativeId } });
        if (mode === 'resume' || mode === 'new-task-transport-restarted' || mode === 'transport-restarted' || mode === 'cross-region-restarted') {
          handle = await opening;
          expect(handle.id).toBe(nativeId);
          expect(hostInputs[1].options.resumeSessionId).toBe(nativeId);
          expect(calls.find(({ request }) => request.op === 'allocate')?.request)
            .toMatchObject({ sessionId: options.sessionId, preferredExecutorDeviceId: 'executor-m' });
          const open = calls.find(({ request }) => request.op === 'open')!;
          await expect(member.handle('other-guest', { ...open.request, runId: randomUUID() }))
            .rejects.toThrow('REMOTE_AGENT_INVALID');
        } else {
          await expect(opening).rejects.toThrow();
          expect(hostInputs).toHaveLength(1);
        }
        expect(calls[0]).toMatchObject({ device: ownerRoute, request: { op: 'direct-locate', sessionId: options.sessionId } });
        expect(calls.filter(({ device }) => device === ownerRoute).some(({ request }) => JSON.stringify(request).includes(nativeId))).toBe(false);
        expect(calls.filter(({ request }) => request.op === 'open').every(({ device }) => device === target)).toBe(true);
      } finally {
        await handle?.close();
        await member.dispose();
        date.mockRestore();
        historyInvoke.mockReset();
        historyOpenLink.mockReset();
        historyCloseEpoch.mockReset().mockReturnValue(0);
        historyCrossRegion.mockReset().mockReturnValue(false);
      }
    },
  );

  it('reports controller, transport and host startup stages without configuration contents', async () => {
    const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
    const host = createHost(undefined, log);
    let handle: AgentSessionHandle | undefined;
    try {
      handle = await startRemoteAgentSession(
        'codex',
        {
          sessionId: 'startup-timing-task',
          workingDir: project,
          model: 'm',
          userPrompt: 'private user instruction',
        },
        { ...makeDeps(host), log },
      );
      expect(handle.id).toBe('sdk-session-1');
      const fields = log.debug.mock.calls.map(([, data]) => data);
      expect(fields).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ side: 'controller', stage: 'mcp-prepare', status: 'ok' }),
          expect.objectContaining({ side: 'controller', stage: 'personal-config', status: 'ok' }),
          expect.objectContaining({
            side: 'controller',
            stage: 'capability-handshake',
            status: 'ok',
          }),
          expect.objectContaining({
            side: 'transport',
            stage: 'session-ready',
            status: 'ok',
            sessionRef: 'startup-',
          }),
          expect.objectContaining({
            side: 'host',
            stage: 'agent-session',
            status: 'ok',
            sessionRef: 'startup-',
          }),
        ]),
      );
      const transport = fields.find((data) => data.side === 'transport' && data.stage === 'total');
      expect(fields.find(data => data.side === 'host' && data.stage === 'total')?.execServer).toEqual({
        shortcutEnabled: true, ancestorLevels: 0, connections: 0, answered: 0, forwarded: 0,
      });
      expect(fields).toContainEqual(
        expect.objectContaining({
          side: 'host',
          stage: 'total',
          status: 'ok',
          runRef: transport.runRef,
        }),
      );
      const serialized = JSON.stringify(log.debug.mock.calls);
      for (const secret of [
        project,
        'private user instruction',
        Buffer.from('# rules').toString('base64'),
      ]) {
        expect(serialized).not.toContain(secret);
      }
    } finally {
      await handle?.close();
      await host.dispose();
    }
  });

  it('attributes failed MCP preparation without changing or logging its original error', async () => {
    const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
    const host = createHost();
    const failure = new Error('private endpoint credential');
    try {
      await expect(
        startRemoteAgentSession(
          'codex',
          {
            sessionId: 'startup-failure-task',
            workingDir: project,
            model: 'm',
          },
          {
            ...makeDeps(host),
            log,
            prepareMcp: async () => {
              throw failure;
            },
          },
        ),
      ).rejects.toBe(failure);
      const fields = log.debug.mock.calls.map(([, data]) => data);
      expect(fields).toContainEqual(
        expect.objectContaining({ stage: 'mcp-prepare', status: 'failed' }),
      );
      expect(fields).toContainEqual(
        expect.objectContaining({ side: 'controller', stage: 'total', status: 'failed' }),
      );
      expect(fields.some((data) => data.stage === 'capability-handshake')).toBe(false);
      expect(JSON.stringify(log.debug.mock.calls)).not.toContain(failure.message);
    } finally {
      await host.dispose();
    }
  });

  it.each(['request', 'stop', 'permission', 'close'])('dismisses a shared-provider credential card on %s cancellation', async (end) => {
    fs.writeFileSync(path.join(project, '.env'), 'INVALID_FIXTURE=one');
    const host = createHost();
    const grant = credentialGrantFor(`cancel-${end}`, 'share:fixture');
    const handle = await startRemoteAgentSession('claude-code', {
      sessionId: `cancel-${end}`, workingDir: project, model: 'm', permissionMode: 'bypassPermissions',
    }, { ...makeDeps(host), credentialConsent: { description: 'fixture', grant } });
    const noop = () => {};
    const logger = { trace: noop, debug: noop, info: noop, warn: noop, error: noop, fatal: noop, child: () => logger };
    const session = new Session({ id: `cancel-${end}`, agentKind: 'claude-code', workDir: project, handle, capabilities: {} as never, logger, turnStallMs: 0 });
    let answer!: (value: InteractionDecision) => void;
    let requestId = '';
    const cancel = vi.fn();
    installDesktopInteractionHandler(session, (request) => {
      requestId = request.requestId;
      return new Promise((resolve) => { answer = resolve; });
    }, cancel);
    const abort = new AbortController();
    const tunnel = hostInputs[0].tunnel;
    const response = fetch(`${tunnel.url}/exec/fs.read`, {
      method: 'POST', signal: abort.signal,
      headers: { authorization: `Bearer ${tunnel.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ path: '.env' }),
    });
    void response.catch(() => {});
    try {
      await vi.waitFor(() => expect(requestId).not.toBe(''));
      if (end === 'request') abort.abort();
      else if (end === 'stop') await handle.abort();
      else if (end === 'permission') await handle.setPermissionMode!('ask');
      else await handle.close({ reason: 'navigation' });
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledWith(requestId, expect.objectContaining({ behavior: 'deny' })), { timeout: 1000 });
      answer({ kind: 'permission', behavior: 'allow', permissionUpdates: [PROVIDER_SHARE_CREDENTIAL_SESSION_APPROVAL] });
      await response.then((value) => value.arrayBuffer(), () => undefined);
      expect(grant.restore(JSON.stringify(['bypassPermissions', false]))).toBe(false);
    } finally {
      abort.abort();
      answer?.({ kind: 'permission', behavior: 'deny' });
      await session.close();
      host.dispose();
      forgetCredentialGrants(`cancel-${end}`);
    }
  });

  it('preserves a confirmed Worker open rejection through the device starter before a second runtime starts', async () => {
    const host = createHost(() => ({ perDevice: 1, total: 1, idleMinutes: 0 }));
    const transport = makeDeps(host);
    const start = createDeviceAgentStarter({
      remoteInvoke: async (_, _channel, args) => {
        try {
          return { ok: true, result: await transport.invoke(args) };
        } catch (error) {
          if (!(error instanceof Error)) throw error;
          return { ok: false, error: { code: 'IPC_ERROR', message: error.message } };
        }
      },
      rgPath: () => RG, mcpProviders: () => [], prepareMcpBridge: async () => null, makerMemory: () => undefined,
      captureKnownFileBefore: async () => {}, noteOpaqueTurnChange() {}, logger: historyLogger,
    });
    const first = await startRemoteAgentSession('claude-code', {
      sessionId: randomUUID(), workingDir: project, model: 'm',
    }, transport);
    try {
      const pending = start({ agentKind: 'claude-code', deviceId: 'agent-computer', options: {
        sessionId: randomUUID(), workingDir: project, model: 'm', vendorOptions: { orcaRole: 'worker' },
      } });
      await expect(pending).rejects.toMatchObject({ name: 'AgentStartupResourcesReleasedError' });
      await expect(pending.catch((error: Error) => isRemoteCapacityRejection(error.cause))).resolves.toBe(true);
      expect(hostInputs).toHaveLength(1);
      expect(host.limitUsage().total).toBe(1);
    } finally {
      await first.close({ reason: 'navigation' });
      await host.dispose();
    }
  });

  it('enforces limits through the controller and releases capacity after close', async () => {
    let limits = { perDevice: 1, total: 2 };
    const host = createHost(() => limits);
    const opened: AgentSessionHandle[] = [];
    const open = async (controller: string) => {
      const handle = await startRemoteAgentSession('claude-code', {
        sessionId: randomUUID(), workingDir: project, model: 'm',
      }, makeDeps(host, controller));
      opened.push(handle);
      return handle;
    };
    try {
      const first = await open('a');
      await expect(open('a')).rejects.toThrow('[REMOTE_AGENT_BUSY] [DEVICE_LIMIT]');
      await open('b');
      await expect(open('c')).rejects.toThrow('[REMOTE_AGENT_BUSY] [TOTAL_LIMIT]');
      limits = { perDevice: 1, total: 1 };
      expect(host.limitUsage().total).toBe(2);
      await first.close({ reason: 'navigation' });
      await expect(open('c')).rejects.toThrow('[TOTAL_LIMIT]');
      limits = { perDevice: 2, total: 3 };
      await open('a');
      expect(host.limitUsage()).toEqual({ total: 2, devices: 2, largestDevice: 1 });
    } finally {
      await Promise.all(opened.map(handle => handle.close({ reason: 'navigation' })));
      await host.abortAll();
      host.dispose();
    }
  });
  it('asks on this computer when the Agent computer forwards a gated operation it did not ask about', async () => {
    const env = path.join(project, '.env');
    const production = path.join(project, '.env.production');
    fs.writeFileSync(env, 'TOKEN=one');
    fs.writeFileSync(production, 'TOKEN=two');
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true,
      startHosted: async (input) => fakeHostedAgent(input, [env, production]),
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot: hostRoot,
    });
    const opts = { sessionId: 'gated-auto', workingDir: project, model: 'm', permissionMode: 'auto' as const };
    const asked: InteractionRequest[] = [];
    const handle = await startRemoteAgentSession('pi', opts, makeDeps(host));
    const run = async () => {
      const reader = (async () => {
        const results: string[] = [];
        for await (const event of handle.events()) {
          if (event.type === 'text') results.push((event.data as { text: string }).text);
          if (event.type === 'done') return results;
        }
        return results;
      })();
      await handle.send({ type: 'user', content: 'read it' });
      return reader;
    };
    try {
      handle.setInteractionResolver(async (request) => {
        if (request.requestId === 'forged') return { kind: 'permission', behavior: 'deny' };
        asked.push(request);
        return { kind: 'permission', behavior: asked.length === 1 ? 'allow' : 'deny' };
      });
      const results = await run();
      expect(results[0]).toBe('credential:200');
      expect(results[1]).not.toBe('credential:200');
      expect(asked).toMatchObject([
        { kind: 'permission', toolName: 'Read', input: { file_path: env } },
        { kind: 'permission', toolName: 'Read', input: { file_path: production } },
      ]);
      expect(asked[0]).toHaveProperty('metadata.permissionScope', 'once');
      expect(asked[0]).not.toHaveProperty('metadata.hostOwnedConfirmation');
      expect(asked[0]).not.toHaveProperty('suggestions');
    } finally {
      await handle.close({ reason: 'navigation' });
      host.dispose();
    }
  });
  it('keeps a shared-provider credential grant on this computer across turns and resets it on reopen', async () => {
    const env = path.join(project, '.env');
    const production = path.join(project, '.env.production');
    fs.writeFileSync(env, 'TOKEN=one');
    fs.writeFileSync(production, 'TOKEN=two');
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true,
      startHosted: async (input) => fakeHostedAgent(input, [env, production]),
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot: hostRoot,
    });
    const opts = { sessionId: 'credentials', workingDir: project, model: 'm', permissionMode: 'bypassPermissions' as const };
    const deps = { ...makeDeps(host), credentialConsent: { description: 'Only this task; content passes through the sharer.' } };
    let localConfirmations = 0;
    const wire = deps.invoke;
    const requests: unknown[] = [];
    deps.invoke = async (args) => { requests.push(args); return wire(args); };
    const run = async (handle: AgentSessionHandle) => {
      handle.setInteractionResolver(async (request) => {
        if (request.requestId !== 'forged') localConfirmations += 1;
        return { kind: 'permission', behavior: 'allow', permissionUpdates: [PROVIDER_SHARE_CREDENTIAL_SESSION_APPROVAL] };
      });
      const reader = (async () => {
        const results: string[] = [];
        for await (const event of handle.events()) {
          if (event.type === 'text') results.push((event.data as { text: string }).text);
          if (event.type === 'done') return results;
        }
        return results;
      })();
      await handle.send({ type: 'user', content: 'read credentials' });
      expect(await reader).toEqual(['credential:200', 'credential:200']);
    };
    const handle = await startRemoteAgentSession('pi', opts, deps);
    try {
      await run(handle);
      expect(localConfirmations).toBe(1);
      await handle.setPermissionMode?.('bypassPermissions');
      await run(handle);
      expect(localConfirmations).toBe(1);
      await handle.setPermissionMode?.('ask');
      await handle.setPermissionMode?.('bypassPermissions');
      await run(handle);
      expect(localConfirmations).toBe(2);
    } finally {
      await handle.close({ reason: 'navigation' });
    }
    const reopened = await startRemoteAgentSession('pi', opts, deps);
    try {
      await run(reopened);
      expect(localConfirmations).toBe(3);
      const localReplies = requests.filter((value) => JSON.stringify(value).includes('Only this task'));
      expect(localReplies).toEqual([]);
    } finally {
      await reopened.close({ reason: 'navigation' });
      host.dispose();
    }
  });
  it.each([false, true])('skips the shared-provider credential card only while trust is enabled (task grant wired: %s)', async (withTaskGrant) => {
    const env = path.join(project, '.env');
    fs.writeFileSync(env, 'TOKEN=one');
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true,
      startHosted: async (input) => fakeHostedAgent(input, [env]),
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot: hostRoot,
    });
    const opts = { sessionId: 'credentials-skip', workingDir: project, model: 'm', permissionMode: 'bypassPermissions' as const };
    let skip = true;
    const deps = {
      ...makeDeps(host),
      credentialConsent: {
        description: 'Only this task; content passes through the sharer.',
        skip: () => skip,
        ...(withTaskGrant ? { grant: credentialGrantFor(opts.sessionId, 'share:skip') } : {}),
      },
    };
    let localConfirmations = 0;
    const run = async (handle: AgentSessionHandle) => {
      handle.setInteractionResolver(async (request) => {
        if (request.requestId !== 'forged') localConfirmations += 1;
        return { kind: 'permission', behavior: 'allow' };
      });
      const reader = (async () => {
        const results: string[] = [];
        for await (const event of handle.events()) {
          if (event.type === 'text') results.push((event.data as { text: string }).text);
          if (event.type === 'done') return results;
        }
        return results;
      })();
      await handle.send({ type: 'user', content: 'read credentials' });
      expect(await reader).toEqual(['credential:200']);
    };
    const handle = await startRemoteAgentSession('pi', opts, deps);
    try {
      await run(handle);
      expect(localConfirmations).toBe(0);
      skip = false;
      await run(handle);
      expect(localConfirmations).toBe(1);
    } finally {
      await handle.close({ reason: 'navigation' });
      host.dispose();
    }
  });

  it('restores a task-level credential grant when the agent is rebuilt with the same share and permission mode', async () => {
    const env = path.join(project, '.env');
    fs.writeFileSync(env, 'TOKEN=one');
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true,
      startHosted: async (input) => fakeHostedAgent(input, [env]),
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot: hostRoot,
    });
    const sessionId = `grant-${randomUUID()}`;
    const full = { sessionId, workingDir: project, model: 'm', permissionMode: 'bypassPermissions' as const };
    let skip = false;
    const depsFor = (deviceId: string) => ({
      ...makeDeps(host),
      credentialConsent: {
        description: 'Only this task.',
        skip: () => skip,
        grant: credentialGrantFor(sessionId, deviceId),
      },
    });
    let localConfirmations = 0;
    const openRunClose = async (
      opts: Omit<typeof full, 'permissionMode'> & { permissionMode: 'bypassPermissions' | 'default' | 'ask' },
      deviceId = 'share:a',
      between?: (handle: AgentSessionHandle) => Promise<void>,
    ) => {
      const handle = await startRemoteAgentSession('pi', opts, depsFor(deviceId));
      try {
        handle.setInteractionResolver(async (request) => {
          if (request.requestId !== 'forged'
            && request.kind === 'permission'
            && request.metadata?.hostOwnedConfirmation === 'shared_provider_credential') localConfirmations += 1;
          return { kind: 'permission', behavior: 'allow', permissionUpdates: [PROVIDER_SHARE_CREDENTIAL_SESSION_APPROVAL] };
        });
        const reader = (async () => {
          for await (const event of handle.events()) if (event.type === 'done') return;
        })();
        await handle.send({ type: 'user', content: 'read credentials' });
        await reader;
        await between?.(handle);
      } finally {
        await handle.close({ reason: 'navigation' });
      }
    };
    try {
      await openRunClose(full);
      expect(localConfirmations).toBe(1);
      await openRunClose(full);
      expect(localConfirmations).toBe(1);
      skip = true;
      await openRunClose(full);
      expect(localConfirmations).toBe(1);
      skip = false;
      await openRunClose(full);
      expect(localConfirmations).toBe(1);
      await openRunClose(full, 'share:b');
      expect(localConfirmations).toBe(2);
      await openRunClose({ ...full, permissionMode: 'default' });
      expect(localConfirmations).toBe(3);
      await openRunClose(full);
      expect(localConfirmations).toBe(4);
      await openRunClose(full, 'share:a', async (handle) => {
        await handle.setPermissionMode?.('default');
        await handle.setPermissionMode?.('bypassPermissions');
      });
      expect(localConfirmations).toBe(4);
      await openRunClose(full);
      expect(localConfirmations).toBe(5);
      await openRunClose({ ...full, permissionMode: 'default' });
      expect(localConfirmations).toBe(6);
      await openRunClose({ ...full, permissionMode: 'ask' });
      expect(localConfirmations).toBe(7);
      await openRunClose({ ...full, permissionMode: 'ask' });
      expect(localConfirmations).toBe(7);
      forgetCredentialGrants(sessionId);
      await openRunClose({ ...full, permissionMode: 'ask' });
      expect(localConfirmations).toBe(8);
      await openRunClose(full, 'share:b');
      expect(localConfirmations).toBe(9);
    } finally {
      host.dispose();
    }
  });

  it('trusts a shared provider directly from the credential prompt and resumes confirming once untrusted', async () => {
    const env = path.join(project, '.env');
    const envLocal = path.join(project, '.env.local');
    fs.writeFileSync(env, 'SECRET=1');
    fs.writeFileSync(envLocal, 'SECRET=2');
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true,
      startHosted: async (input) => fakeHostedAgent(input, [env, envLocal]),
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot: hostRoot,
    });
    let trusted = false;
    const trustCalls: number[] = [];
    const depsFor = () => ({
      ...makeDeps(host),
      credentialConsent: {
        description: (ownerName?: string) => (ownerName ? `Shared by ${ownerName}.` : 'Shared.'),
        skip: () => trusted,
        trustInfo: () => ({ ownerName: 'Li Yi', providerLabel: 'Antigravity' }),
        trust: async () => {
          trustCalls.push(trustCalls.length + 1);
          trusted = true;
        },
        grant: credentialGrantFor('trust-task', 'share:a'),
      },
    });
    const runTask = async (
      sessionId: string,
      decide: (request: InteractionRequest) => InteractionDecision,
    ) => {
      const seen: InteractionRequest[] = [];
      const outputs: string[] = [];
      const handle = await startRemoteAgentSession('pi', {
        sessionId,
        workingDir: project,
        model: 'spark/qwen',
        providerId: 'spark',
        permissionMode: 'bypassPermissions',
      }, depsFor());
      try {
        handle.setInteractionResolver(async (request) => {
          if (request.kind === 'permission'
            && request.metadata?.hostOwnedConfirmation === 'shared_provider_credential') {
            seen.push(request);
          }
          return decide(request);
        });
        const reader = (async () => {
          for await (const event of handle.events()) {
            if (event.type === 'text') {
              const text = (event.data as { text?: unknown } | null)?.text;
              if (typeof text === 'string') outputs.push(text);
            }
            if (event.type === 'done') return;
          }
        })();
        await handle.send({ type: 'user', content: 'read credentials' });
        await reader;
        return { seen, outputs };
      } finally {
        await handle.close({ reason: 'navigation' });
      }
    };
    try {
      const first = await runTask('trust-task', () => ({
        kind: 'permission',
        behavior: 'allow',
        permissionUpdates: [PROVIDER_SHARE_CREDENTIAL_TRUST_SHARE],
      }));
      expect(trustCalls).toEqual([1]);
      expect(first.seen).toHaveLength(1);
      expect(first.seen[0]).toMatchObject({
        description: 'Shared by Li Yi.',
        metadata: {
          hostOwnedConfirmation: 'shared_provider_credential',
          sharedProviderOwnerName: 'Li Yi',
          sharedProviderLabel: 'Antigravity',
        },
        suggestions: [PROVIDER_SHARE_CREDENTIAL_SESSION_APPROVAL, PROVIDER_SHARE_CREDENTIAL_TRUST_SHARE],
      });
      expect(first.outputs).toEqual(['credential:200', 'credential:200']);

      const second = await runTask('trust-task-2', () => ({ kind: 'permission', behavior: 'deny' }));
      expect(second.seen).toHaveLength(0);
      expect(second.outputs).toEqual(['credential:200', 'credential:200']);

      trusted = false;
      const third = await runTask('trust-task', () => ({ kind: 'permission', behavior: 'deny' }));
      expect(third.seen).toHaveLength(2);
      expect(third.outputs).toEqual(['credential:403', 'credential:403']);
    } finally {
      host.dispose();
    }
  });

  it('runs a turn on the other computer while files, commands and confirmations stay here', async () => {
    const host = createHost();
    const handle = await startRemoteAgentSession('pi', {
      sessionId: 'session-1',
      workingDir: project,
      model: 'spark/qwen',
      providerId: 'spark',
      permissionMode: 'default',
    }, makeDeps(host));
    expect(handle.id).toBe('sdk-session-1');
    expect(hostInputs[0].workspace.workingDir).toBe(project);
    expect(hostInputs[0].options).toMatchObject({ model: 'spark/qwen', providerId: 'spark', permissionMode: 'default' });
    expect(fs.readFileSync(path.join(hostInputs[0].shadowDir, 'AGENTS.md'), 'utf8')).toBe('# rules');

    const requests: InteractionRequest[] = [];
    handle.setInteractionResolver(async (request): Promise<InteractionDecision> => {
      requests.push(request);
      return { kind: 'permission', behavior: request.requestId === 'r1' ? 'allow' : 'deny' };
    });
    const entries: string[] = [];
    const png = path.join(project, 'shot.png');
    fs.writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
    const collected: AgentEvent[] = [];
    const reader = (async () => {
      for await (const event of handle.events()) {
        collected.push(event);
        if (event.type === 'done') break;
      }
    })();
    await handle.send(
      { type: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'image', path: png, mimeType: 'image/png' }] },
      {
        messageUuid: 'u1',
        onTranscriptUserEntry: (entry) => {
          entries.push(entry);
        },
        [MAIN_OWNED_SEND_CONTEXT]: { origin: { kind: 'desktop' } },
      },
    );
    await reader;
    const texts = collected.filter((event) => event.type === 'text').map((event) => (event.data as { text: string }).text);
    expect(texts).toEqual(['read:from-controller', 'tools:7', 'before:403', 'after:200']);
    if (process.platform !== 'win32') {
      expect(execExits.at(-1)).toBe(0);
      expect(fs.existsSync(path.join(root, 'victim'))).toBe(false);
    }
    expect(requests).toMatchObject([
      { kind: 'permission', toolName: 'Bash', input: { command: `rm -rf ${path.join(root, 'victim')}` } },
      { kind: 'permission', requestId: 'r1' },
    ]);
    expect(entries).toEqual(['entry-42']);

    const sent = hostSends[0];
    const image = (sent.message.content as Array<{ type: string; path?: string }>).find((block) => block.type === 'image');
    expect(image?.path && image.path !== png).toBe(true);
    expect(fs.readFileSync(image!.path!)).toEqual(fs.readFileSync(png));
    expect(sent.opts.messageUuid).toBe('u1');
    expect(sent.opts[MAIN_OWNED_SEND_CONTEXT]).toEqual({ origin: { kind: 'desktop' } });
    expect(handle.getUsageSnapshot()).toMatchObject({ tokenUsage: 1, contextTokens: 2 });

    await handle.close({ reason: 'navigation' });
    expect(host.runCount()).toBe(0);
    host.dispose();
  });

  it('runs several tasks on the same computer over one shared poll', async () => {
    const host = createHost();
    const base = makeDeps(host);
    let polls = 0;
    let peakPolls = 0;
    let peakAll = 0;
    let inflightAll = 0;
    const invoke: StartRemoteAgentDeps['invoke'] = async (args) => {
      const isPoll = (args[0] as { op?: string }).op === 'poll';
      inflightAll += 1;
      if (isPoll) polls += 1;
      peakAll = Math.max(peakAll, inflightAll);
      peakPolls = Math.max(peakPolls, polls);
      try {
        return await base.invoke(args);
      } finally {
        inflightAll -= 1;
        if (isPoll) polls -= 1;
      }
    };
    const poller = new RemoteAgentPoller(invoke);
    const handles = await Promise.all(Array.from({ length: 6 }, (_, index) => startRemoteAgentSession('pi', {
      sessionId: `shared-${index}`,
      workingDir: project,
      model: 'm',
      permissionMode: 'bypassPermissions',
    }, { ...base, invoke, poller })));
    await Promise.all(handles.map(async (handle) => {
      handle.setInteractionResolver(async () => ({ kind: 'permission', behavior: 'allow' }));
      const texts: string[] = [];
      const reader = (async () => {
        for await (const event of handle.events()) {
          if (event.type === 'text') texts.push((event.data as { text: string }).text);
          if (event.type === 'done') break;
        }
      })();
      await handle.send({ type: 'user', content: 'hi' }, {});
      await reader;
      expect(texts[0]).toBe('read:from-controller');
    }));
    expect(peakPolls).toBeLessThanOrEqual(3);
    expect(peakAll).toBeLessThan(12);
    await Promise.all(handles.map((handle) => handle.close({ reason: 'navigation' })));
    expect(host.runCount()).toBe(0);
    expect(poller.size).toBe(0);
    host.dispose();
  });

  it('reports a start failure from the other computer with its original error', async () => {
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true,
      startHosted: async () => {
        const error = new Error('Claude Code is not signed in');
        error.name = 'AgentNotAuthenticatedError';
        throw error;
      },
      isControllerAuthorized: () => true,
      captureOwner: () => 'o',
      isOwnerCurrent: () => true,
      runsRoot: hostRoot,
    });
    await expect(startRemoteAgentSession('claude-code', { sessionId: 's2', workingDir: project, model: 'm' }, makeDeps(host)))
      .rejects.toMatchObject({ name: 'AgentNotAuthenticatedError', message: 'Claude Code is not signed in' });
    host.dispose();
  });

  it('closes a started remote run when its session descriptor is invalid', async () => {
    const remoteClosed = vi.fn();
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true,
      startHosted: async (input) => {
        const agent = fakeHostedAgent(input);
        return { ...agent, id: '', async close() { remoteClosed(); await agent.close(); } };
      },
      isControllerAuthorized: () => true,
      captureOwner: () => 'o',
      isOwnerCurrent: () => true,
      runsRoot: hostRoot,
    });
    try {
      await expect(startRemoteAgentSession('claude-code',
        { sessionId: 'failed-direct-open', workingDir: project, model: 'm' }, makeDeps(host)))
        .rejects.toThrow('invalid session');
      expect(remoteClosed).toHaveBeenCalledTimes(1);
      expect(host.runCount()).toBe(0);
    } finally { host.dispose(); }
  });

  it('does not open a remote run after the task was removed while preparing MCP', async () => {
    const host = createHost();
    const base = makeDeps(host);
    let finishPrepare!: () => void;
    const prepareGate = new Promise<void>((resolve) => { finishPrepare = resolve; });
    const dispose = vi.fn();
    const prepareMcp = vi.fn(async () => {
      await prepareGate;
      return { servers: new Map(), dispose };
    });
    const invoke = vi.fn(base.invoke);
    const sessionId = randomUUID();
    const starting = startRemoteAgentSession('claude-code', { sessionId, workingDir: project, model: 'm' }, {
      ...base, invoke, prepareMcp,
    });
    void starting.catch(() => undefined);
    let handle: AgentSessionHandle | undefined;
    try {
      expect(prepareMcp).toHaveBeenCalledTimes(1);
      cancelPendingRemoteStart(sessionId);
      finishPrepare();
      const result = await starting.then((value) => { handle = value; return null; }, (error: unknown) => error);
      expect(result).toBeInstanceOf(Error);
      expect(String(result)).toContain('[REMOTE_AGENT_EXPIRED]');
      expect(invoke).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(dispose).toHaveBeenCalledTimes(1), { interval: 1, timeout: 1000 });
      expect(host.limitUsage().total).toBe(0);
    } finally {
      finishPrepare();
      await handle?.close({ reason: 'navigation' });
      host.dispose();
    }
  });

  it('ends the run on the other computer when the task is removed while it is still starting', async () => {
    let finishStart!: () => void;
    const startGate = new Promise<void>((resolve) => { finishStart = resolve; });
    const closed = vi.fn();
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true,
      startHosted: async (input) => {
        hostInputs.push(input);
        await startGate;
        const agent = fakeHostedAgent(input);
        return { ...agent, async close() { closed(); await agent.close(); } };
      },
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot: hostRoot,
    });
    const sessionId = randomUUID();
    const starting = startRemoteAgentSession('claude-code', { sessionId, workingDir: project, model: 'm' }, makeDeps(host));
    void starting.catch(() => undefined);
    try {
      await vi.waitFor(() => expect(hostInputs).toHaveLength(1));
      expect(host.limitUsage().total).toBe(1);
      cancelPendingRemoteStart(sessionId);
      await expect(starting).rejects.toThrow('[REMOTE_AGENT_EXPIRED]');
      expect(host.limitUsage().total).toBe(1);
      finishStart();
      await vi.waitFor(() => expect(closed).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(host.limitUsage().total).toBe(0), { interval: 1, timeout: 1000 });
      expect(hostSends).toEqual([]);
    } finally {
      finishStart();
      host.dispose();
    }
  });

  it('brings this computer\'s plugin roster, even an empty one, to the agent computer', async () => {
    const host = createHost();
    const invoke = makeDeps(host).invoke;
    const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };
    const roster = 'TASK COMPUTER GHOST ROSTER';
    try {
      for (const [name, local, botRuntimeProfile, expected, readsRoster] of [
        ['ordinary', roster, undefined, roster, true],
        ['empty', '', undefined, '', true],
        ['v2-project', roster, teammateProfile(true), roster, true],
        ['isolated-teammate', roster, teammateProfile(false), '', false],
      ] as const) {
        const ghostRosterPrompt = vi.fn(() => local);
        const start = createDeviceAgentStarter({
          remoteInvoke: async (_deviceId, _channel, args) => ({ ok: true, result: await invoke(args) }),
          rgPath: () => RG, mcpProviders: () => [], prepareMcpBridge: async () => null, makerMemory: () => undefined,
          ghostRosterPrompt, captureKnownFileBefore: async () => {}, noteOpaqueTurnChange: () => {}, logger: log,
        });
        const handle = await start({ agentKind: 'claude-code', deviceId: 'agent-computer', options: {
          sessionId: `roster-${name}`, workingDir: project, model: 'm', ...(botRuntimeProfile ? { botRuntimeProfile } : {}),
        } });
        expect(ghostRosterPrompt, name).toHaveBeenCalledTimes(readsRoster ? 1 : 0);
        expect(hostedStartOptions(hostInputs.at(-1)!).ghostRosterSnapshot, name).toBe(expected);
        await handle.close({ reason: 'navigation' });
      }
    } finally { await host.dispose(); }
  });

  it.each(['claude-code', 'codex', 'pi'] as const)('uses the bound %s route and saved budget for a model switch', async (agentKind) => {
    const modelCalls: unknown[][] = [];
    const nativeSwitch = vi.fn(async () => ({ model: 'small-window', effort: null, fastMode: false as const }));
    const previewModelSwitch = vi.fn(async (_model: string, opts?: { providerId?: string | null }) => ({
      action: opts?.providerId === 'bound-route' ? 'hot' as const : 'unavailable' as const,
      targetContextWindow: 800_000, windowVerified: true,
    }));
    const settle = vi.fn((_kind: string, providerId: string | null, model: string, budget: number): number | null =>
      providerId === 'bound-route' ? Math.min(budget, model === 'small-window' ? 200_000 : 800_000) : null);
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      readLimits: () => DEFAULT_REMOTE_AGENT_LIMITS, isAgentAvailable: () => true,
      startHosted: async (input) => {
        hostInputs.push(input);
        return { ...fakeHostedAgent(input), async setModel(...args: unknown[]) { modelCalls.push(args); },
          async requiresModelSwitchRebuild() { return false; }, applyHostedRuntimeSelection: nativeSwitch, previewModelSwitch };
      },
      settleContextWindowBudget: settle,
      readHostedSessionProvider: () => 'bound-route',
      providerAccess: {
        resolve: async (_kind, _model, providerId) => {
          if (providerId === 'closed-route') return null;
          return providerId === 'route-alias' ? 'bound-route' : providerId ?? 'open-route';
        },
        isAllowed: () => true,
      },
      runtimeSelectionDeviceId: () => 'agent-computer',
      isControllerAuthorized: () => authorized, captureOwner: () => 'owner', isOwnerCurrent: () => true, runsRoot: hostRoot,
    });
    const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };
    const start = createDeviceAgentStarter({
      remoteInvoke: async (_deviceId, _channel, args) => ({ ok: true, result: await makeDeps(host).invoke(args) }),
      rgPath: () => RG, mcpProviders: () => [], prepareMcpBridge: async () => null, makerMemory: () => undefined,
      ghostRosterPrompt: () => '', captureKnownFileBefore: async () => {}, noteOpaqueTurnChange: () => {}, logger: log,
    });
    const handle = await start({ agentKind, deviceId: 'agent-computer', options: {
      sessionId: 'budget-switch', workingDir: project, model: 'm', contextWindowBudget: 1_000_000,
    } });
    try {
      expect(hostInputs.at(-1)!.options.contextWindowBudget).toBe(800_000);
      await handle.setModel!('m', { effort: 'high' });
      expect(modelCalls.at(-1)).toEqual(['m', { effort: 'high', contextWindowBudget: 800_000 }]);
      expect(await handle.requiresModelSwitchRebuild!('small-window')).toBe(true);
      const selection = { providerId: 'bound-route', remoteRuntimeAxes: { effort: null, fastMode: false } };
      expect(await handle.requiresModelSwitchRebuild!('small-window', selection)).toBe(true);
      expect(settle).toHaveBeenLastCalledWith(agentKind, 'bound-route', 'small-window', 1_000_000);
      await expect(handle.requiresModelSwitchRebuild!('m', { providerId: 'closed-route', contextWindowBudget: null }))
        .rejects.toThrow('REMOTE_AGENT_PROVIDER_NOT_ALLOWED');
      if (agentKind !== 'pi') {
        await expect(handle.setModel!('small-window', selection)).rejects.toThrow('requires restarting');
        expect(nativeSwitch).not.toHaveBeenCalled();
        expect(modelCalls).toHaveLength(1);
        await expect(handle.setModel!('m', { contextWindowBudget: null })).rejects.toThrow('requires restarting');
        expect(await handle.requiresModelSwitchRebuild!('m')).toBe(false);
        await handle.close({ reason: 'navigation' });
        const reopened = await start({ agentKind, deviceId: 'agent-computer', options: {
          sessionId: 'budget-switch', workingDir: project, model: 'small-window', contextWindowBudget: 1_000_000,
        } });
        try {
          expect(hostInputs.at(-1)!.options.contextWindowBudget).toBe(200_000);
          expect(await reopened.requiresModelSwitchRebuild!('m')).toBe(true);
        } finally {
          await reopened.close({ reason: 'navigation' });
        }
      } else {
        await expect(handle.previewModelSwitch!('m', { providerId: 'closed-route', contextWindowBudget: null }))
          .rejects.toThrow('REMOTE_AGENT_PROVIDER_NOT_ALLOWED');
        expect(previewModelSwitch).not.toHaveBeenCalled();
        for (const options of [{}, { contextWindowBudget: 500_000 }, { contextWindowBudget: null }]) {
          await expect(handle.previewModelSwitch!('m', { providerId: 'route-alias', ...options }))
            .resolves.toMatchObject({ action: 'hot' });
          expect(previewModelSwitch).toHaveBeenLastCalledWith('m', {
            providerId: 'bound-route', contextWindowBudget: options.contextWindowBudget === undefined ? 800_000 : options.contextWindowBudget,
          });
        }
        await handle.setModel!('small-window', { contextWindowBudget: 500_000 });
        expect(modelCalls.at(-1)).toEqual(['small-window', { contextWindowBudget: 200_000 }]);
        await handle.setModel!('m');
        expect(modelCalls.at(-1)).toEqual(['m', { contextWindowBudget: 500_000 }]);
        await handle.setModel!('m', { providerId: 'route-alias', contextWindowBudget: null });
        expect(modelCalls.at(-1)).toEqual(['m', { providerId: 'bound-route', contextWindowBudget: null }]);
        expect(await handle.requiresModelSwitchRebuild!('m', { providerId: 'route-alias', contextWindowBudget: 500_000 })).toBe(true);
        expect(settle).toHaveBeenLastCalledWith('pi', 'bound-route', 'm', 500_000);
      }
    } finally {
      await handle.close({ reason: 'navigation' });
      await host.dispose();
    }
  });

  it('forwards runtimeSelectionDeviceId so own-computer remote dispatches include subscriptionReservePercent', async () => {
    const hostInputs: HostedStartInput[] = [];
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      readLimits: () => DEFAULT_REMOTE_AGENT_LIMITS, isAgentAvailable: () => true,
      startHosted: async (input) => {
        hostInputs.push(input);
        return fakeHostedAgent(input);
      },
      isControllerAuthorized: () => true, captureOwner: () => 'owner', isOwnerCurrent: () => true, runsRoot: hostRoot,
    });
    const reserveSpy = vi.spyOn(modelGroupBindings, 'readModelGroupReserveForDispatch').mockResolvedValue(15);
    const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };
    const start = createDeviceAgentStarter({
      remoteInvoke: async (_deviceId, _channel, args) => ({ ok: true, result: await makeDeps(host).invoke(args) }),
      rgPath: () => RG, mcpProviders: () => [], prepareMcpBridge: async () => null, makerMemory: () => undefined,
      ghostRosterPrompt: () => '', captureKnownFileBefore: async () => {}, noteOpaqueTurnChange: () => {}, logger: log,
    });
    const handle = await start({ agentKind: 'codex', deviceId: 'agent-computer', options: {
      sessionId: 'reserve-open-session', workingDir: project, model: 'gpt-6.2-sol', providerId: 'openai',
    } });
    try {
      expect(reserveSpy).toHaveBeenCalledWith('reserve-open-session', 'openai', 'gpt-6.2-sol', 'agent-computer');
      expect(hostInputs.at(-1)!.options.subscriptionReservePercent).toBe(15);
    } finally {
      reserveSpy.mockRestore();
      await handle.close({ reason: 'navigation' });
      await host.dispose();
    }
  });

  it('clears stale subscriptionReservePercent on reconnect after own-computer reserve is removed', async () => {
    const hostInputs: HostedStartInput[] = [];
    const makeHost = () => createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      readLimits: () => DEFAULT_REMOTE_AGENT_LIMITS,
      isAgentAvailable: () => true,
      startHosted: async (input) => {
        hostInputs.push(input);
        return fakeHostedAgent(input);
      },
      isControllerAuthorized: () => true, captureOwner: () => 'owner', isOwnerCurrent: () => true, runsRoot: hostRoot,
    });
    const firstHost = makeHost();
    const secondHost = makeHost();
    let currentHost = firstHost;
    let released = false;
    let reservePercent: number | undefined = 15;
    const reserveSpy = vi.spyOn(modelGroupBindings, 'readModelGroupReserveForDispatch')
      .mockImplementation(async (sessionId) => (sessionId === 'reserve-reconnect-session' ? reservePercent : undefined));
    const log = {
      trace() {},
      debug() {},
      info(message: string) { if (message.includes('released by the other computer')) released = true; },
      warn() {},
      error() {},
      fatal() {},
      child() { return this; },
    };
    const start = createDeviceAgentStarter({
      remoteInvoke: async (_deviceId, _channel, args) => ({ ok: true, result: await makeDeps(currentHost).invoke(args) }),
      rgPath: () => RG, mcpProviders: () => [], prepareMcpBridge: async () => null, makerMemory: () => undefined,
      ghostRosterPrompt: () => '', captureKnownFileBefore: async () => {}, noteOpaqueTurnChange: () => {}, logger: log,
    });
    const handle = await start({ agentKind: 'codex', deviceId: 'agent-computer', options: {
      sessionId: 'reserve-reconnect-session', workingDir: project, model: 'gpt-6.2-sol', providerId: 'openai',
    } });
    try {
      expect(hostInputs).toHaveLength(1);
      expect(hostInputs[0]!.options.subscriptionReservePercent).toBe(15);

      await firstHost.dispose();
      await vi.waitFor(() => expect(released).toBe(true), { timeout: 5_000, interval: 10 });
      currentHost = secondHost;

      reservePercent = undefined;
      await handle.send({ type: 'user', content: 'after reserve cleared' });
      expect(hostInputs).toHaveLength(2);
      expect(hostInputs[1]!.options.subscriptionReservePercent).toBeUndefined();
    } finally {
      reserveSpy.mockRestore();
      await handle.close({ reason: 'navigation' });
      await firstHost.dispose();
      await secondHost.dispose();
    }
  });

  it('prepares the ordinary MCP bridge for V2 teammates on another computer', async () => {
    const host = createHost();
    const invoke = makeDeps(host).invoke;
    const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };
    try {
      for (const [name, botRuntimeProfile, filtered] of [
        ['v2-project', teammateProfile(true), false],
        ['isolated-teammate', teammateProfile(false), true],
      ] as const) {
        const prepareMcpBridge = vi.fn(async () => null);
        const start = createDeviceAgentStarter({
          remoteInvoke: async (_deviceId, _channel, args) => ({ ok: true, result: await invoke(args) }),
          rgPath: () => RG, mcpProviders: () => [], prepareMcpBridge, makerMemory: () => undefined,
          captureKnownFileBefore: async () => {}, noteOpaqueTurnChange: () => {}, logger: log,
        });
        const handle = await start({ agentKind: 'claude-code', deviceId: 'agent-computer', options: {
          sessionId: `mcp-${name}`, workingDir: project, model: 'm', botRuntimeProfile,
        } });
        expect(prepareMcpBridge, name).toHaveBeenCalledTimes(1);
        const ctx = (prepareMcpBridge.mock.calls[0] as unknown[])[2] as { botMcpPolicy?: unknown };
        expect(ctx.botMcpPolicy, name).toEqual(filtered ? botRuntimeProfile.mcpPolicy : undefined);
        await handle.close({ reason: 'navigation' });
      }
    } finally { await host.dispose(); }
  });

  it('mounts this computer\'s enabled managed skills as plugins on the agent computer', async () => {
    const host = createHost();
    const invoke = makeDeps(host).invoke;
    const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } };
    const skill = (name: string) => {
      const file = path.join(root, 'bundle', name, 'SKILL.md');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, name);
      return { kind: 'agent-skill' as const, name, path: file, source: 'skill' as const, enabled: true, claudeCommandName: `cindy:${name}` };
    };
    const pr = skill('pr');
    const learn = skill('learn');
    const { collectGroupCollaborationSkillMount } = await import('../../maker-ipc/groupCollaborationSkill');
    const groupMount = await collectGroupCollaborationSkillMount(root);
    const groupSkill = { ...pr, name: groupMount.name, path: groupMount.filePath, claudeCommandName: `cindy-group:${groupMount.name}` };
    const syncReceived = async (...args: unknown[]) => {
      const { managedSkills = [] } = args[2] as { managedSkills?: Array<{ command: string; dir: string }> };
      return {
        personal: {
          files: managedSkills.map(({ command }) => ({
            path: `.claude/skills/${command.replace(':', '-')}/SKILL.md`, data: Buffer.from(command).toString('base64'),
          })),
          managedSkills: managedSkills.map(({ command }) => ({ command, dir: `.claude/skills/${command.replace(':', '-')}` })),
        },
        roots: [],
      };
    };
    for (let run = 0; run < 3; run += 1) collectPersonalConfig.mockImplementationOnce(syncReceived);
    try {
      const start = createDeviceAgentStarter({
        remoteInvoke: async (_deviceId, _channel, args) => ({ ok: true, result: await invoke(args) }),
        rgPath: () => RG, mcpProviders: () => [], prepareMcpBridge: async () => null, makerMemory: () => undefined,
        managedSkills: async id => id === 'group-cindy' ? [groupSkill, pr, learn] : [pr, learn], disabledSkillPaths: () => [learn.path],
        captureKnownFileBefore: async () => {}, noteOpaqueTurnChange: () => {}, logger: log,
      });
      for (const [name, botRuntimeProfile, expected] of [
        ['v2-project', teammateProfile(true), ['cindy:pr']],
        ['isolated-teammate', teammateProfile(false), []],
      ] as const) {
        const teammate = await start({ agentKind: 'claude-code', deviceId: 'agent-computer', options: {
          sessionId: `managed-skills-${name}`, workingDir: project, model: 'm', botRuntimeProfile,
        } });
        const collected = collectPersonalConfig.mock.calls.at(-1)?.[2] as
          { managedSkills?: Array<{ command: string }>; disabledSkillPaths?: string[] } | undefined;
        expect(collected?.managedSkills?.map((skill) => skill.command), name).toEqual(expected);
        expect(collected?.disabledSkillPaths, name).toEqual(name === 'v2-project' ? [learn.path] : undefined);
        await teammate.close({ reason: 'navigation' });
      }
      const handle = await start({ agentKind: 'claude-code', deviceId: 'agent-computer', options: {
        sessionId: 'managed-skills', workingDir: project, model: 'm',
      } });
      expect(collectPersonalConfig.mock.calls.at(-1)?.[2]).toMatchObject({
        disabledSkillPaths: [learn.path],
        managedSkills: [{ command: 'cindy:pr', dir: fs.realpathSync(path.dirname(pr.path)) }],
      });
      const input = hostInputs.at(-1)!;
      const pluginRoot = path.join(input.shadowDir, '.cindy', 'managed-skills', 'cindy');
      expect(input.controllerManagedSkills).toEqual({ claudePluginRoots: [pluginRoot] });
      expect(fs.readFileSync(path.join(pluginRoot, 'skills', 'pr', 'SKILL.md'), 'utf8')).toBe('cindy:pr');
      expect(JSON.parse(fs.readFileSync(path.join(pluginRoot, '.claude-plugin', 'plugin.json'), 'utf8')).name).toBe('cindy');
      expect(fs.existsSync(path.join(input.shadowDir, '.claude', 'skills', 'cindy-pr'))).toBe(false);
      await handle.close({ reason: 'navigation' });

      const files = await vi.importActual<typeof import('../controller/projectFiles')>('../controller/projectFiles');
      collectPersonalConfig.mockImplementationOnce((kind, projectFiles, options) => files.collectPersonalConfig(
        kind as Parameters<typeof files.collectPersonalConfig>[0], projectFiles as Parameters<typeof files.collectPersonalConfig>[1],
        { ...options as Parameters<typeof files.collectPersonalConfig>[2], env: {}, home: root },
      ));
      const group = await start({ agentKind: 'claude-code', deviceId: 'agent-computer', options: {
        sessionId: 'group-cindy', workingDir: project, model: 'm',
      } });
      const groupInput = hostInputs.at(-1)!;
      const groupRoot = path.join(groupInput.shadowDir, '.cindy', 'managed-skills', 'cindy-group');
      expect(groupInput.controllerManagedSkills?.claudePluginRoots).toContain(groupRoot);
      expect(fs.readFileSync(path.join(groupRoot, 'skills', 'group-collaboration', 'SKILL.md'), 'utf8')).toBe(fs.readFileSync(groupMount.filePath, 'utf8'));
      await group.close({ reason: 'navigation' });
    } finally { await host.dispose(); }
  });

  it('sends the persisted image clear generation when opening a remote run', async () => {
    const host = createHost();
    const base = makeDeps(host);
    const opened: Array<Record<string, unknown>> = [];
    const invoke: StartRemoteAgentDeps['invoke'] = async (args) => {
      const request = args[0] as { op?: string; payload?: { json?: Record<string, unknown> } };
      if (request.op === 'open' && request.payload?.json) opened.push(request.payload.json);
      return base.invoke(args);
    };
    try {
      for (const epoch of [0, 456]) {
        const handle = await startRemoteAgentSession('codex', { sessionId: 'image-task', workingDir: project, model: 'm' }, {
          ...base, invoke, readImageDeliveryEpoch: async (sessionId) => { expect(sessionId).toBe('image-task'); return epoch; },
        });
        expect(opened.at(-1)).toMatchObject({ imageDeliveryEpoch: epoch, acceptsImageDeliveryReceipts: true });
        await handle.close({ reason: 'navigation' });
      }
    } finally { host.dispose(); }
  });

  it.each([
    { label: 'a later background error', scope: 'background' },
    { label: 'a later turn error', scope: 'turn' },
    { label: 'an SDK rate limit without a usage flag', scope: undefined },
  ] as const)(
    'preserves the shared quota reason with $label', async ({ scope }) => {
      const eventQueues: Array<ReturnType<typeof queue>> = [];
      const rows: Record<string, unknown>[] = [];
      const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
        isAgentAvailable: () => true,
        controllerTrust: () => 'guest',
        startHosted: async (input) => {
          const events = queue();
          eventQueues.push(events);
          return { ...fakeHostedAgent(input), id: `switch-log-native-${eventQueues.length}`,
            events: () => events, close: async () => events.end() };
        },
        groupRelay: {
          plan: async () => ({ kind: 'local' }),
          connect: () => { throw new Error('local-only group fixture'); },
          noteStartFailure: () => true,
          noteRunFailure: (_providerId, _member, failure) => failure.usageLimit === true,
          trackRun: () => ({ setRunning() {}, release() {} }),
          forget: async () => {},
        },
        canSwitchLocalAccount: async () => true,
        providerAccess: { resolve: async () => 'claude-subscription', isAllowed: () => true },
        bindGuestProviderRoute: async () => ({ providerId: 'claude-subscription', routeToken: 'fixture', modelIds: ['m'], release() {} }),
        isControllerAuthorized: () => true,
        captureOwner: () => 'owner',
        isOwnerCurrent: () => true,
        runsRoot: hostRoot,
        relaySwitchLog: (_message, row) => rows.push(row),
      });
      const switchState = createProviderGroupGuestSwitch();
      const task = 'switch-log-reason';
      const laterErrorSeen = Promise.withResolvers<void>();
      const opts = { sessionId: task, workingDir: project, model: 'm', providerId: 'claude-subscription' };
      const deps: StartRemoteAgentDeps = {
        ...makeDeps(host),
        mapEvent: () => event => {
          if (event.type === 'error' && event.turnScope === scope) laterErrorSeen.resolve();
          return event;
        },
        relaySwitchLog: (_message, row) => rows.push(row),
      };
      try {
        const first = await startRemoteAgentSession('claude-code', opts, {
          ...deps, groupSwitch: { offer: (token, trace) => switchState.offer(task, token, trace) },
        });
        eventQueues[0].push({ type: 'error', source: 'claude-code', data: scope ? {
          message: '[SUBSCRIPTION_ACCOUNT_LIMITED] The task subscription account is waiting for its usage window to reset',
          isTerminal: true, usageLimit: true,
        } : { sdkError: 'rate_limit', errorStatus: 429, isTerminal: true } });
        await vi.waitFor(() => expect(rows).toContainEqual(expect.objectContaining({
          role: 'visitor', stage: 'rejection', reason: 'quota',
        })));
        if (scope) {
          eventQueues[0].push({ type: 'error', source: 'claude-code', turnScope: scope, data: {
            message: 'a later task error', isTerminal: true,
          } });
          await laterErrorSeen.promise;
        }
        expect(switchState.claim(task)).toBe(true);
        const token = switchState.takeForOpen(task);
        expect(token).toBeTypeOf('string');
        const trace = switchState.traceForOpen(task, token!);
        await first.close({ reason: 'navigation' });
        const replacement = await startRemoteAgentSession('claude-code', opts, {
          ...deps, groupSwitch: { token, trace, offer: () => {} },
        });
        try {
          expect(rows.filter(row => row.role === 'visitor' && row.stage === 'credential')).toHaveLength(1);
          expect(rows.filter(row => row.stage === 'rejection').map(({ role, reason }) => ({ role, reason }))).toEqual([
            { role: 'host', reason: 'quota' }, { role: 'visitor', reason: 'quota' },
          ]);
          expect(rows.filter(row => row.role === 'visitor' && (row.stage === 'handoff' || row.stage === 'startup'))).toEqual([
            expect.objectContaining({ stage: 'handoff', reason: 'quota' }),
            expect.objectContaining({ stage: 'startup', reason: 'quota' }),
          ]);
        } finally { await replacement.close({ reason: 'navigation' }); }
      } finally { await host.dispose(); }
    },
  );

  it('declares provider group switch support and brings back the token after a handoff', async () => {
    const host = createHost();
    const base = makeDeps(host);
    const opened: Array<Record<string, unknown>> = [];
    const invoke: StartRemoteAgentDeps['invoke'] = async (args) => {
      const request = args[0] as { op?: string; payload?: { json?: Record<string, unknown> } };
      if (request.op === 'open' && request.payload?.json) opened.push(request.payload.json);
      return base.invoke(args);
    };
    const offered: string[] = [];
    const handle = await startRemoteAgentSession('pi', { sessionId: 's4', workingDir: project, model: 'm' }, {
      ...base,
      invoke,
      groupSwitch: { token: 'Zm9vYmFyYmF6cXV4MTIzNDU2', offer: (token) => offered.push(token) },
    });
    expect(opened[0]).toMatchObject({ acceptsGroupSwitch: true, groupSwitchToken: 'Zm9vYmFyYmF6cXV4MTIzNDU2' });
    await handle.close({ reason: 'navigation' });

    const plain = await startRemoteAgentSession('pi', { sessionId: 's5', workingDir: project, model: 'm' }, { ...base, invoke });
    expect(opened[1]).not.toHaveProperty('acceptsGroupSwitch');
    expect(opened[1]).not.toHaveProperty('groupSwitchToken');
    await plain.close({ reason: 'navigation' });
    expect(offered).toEqual([]);
    host.dispose();
  });

  it('refuses controllers that are no longer allowed', async () => {
    authorized = false;
    const host = createHost();
    await expect(startRemoteAgentSession('pi', { sessionId: 's3', workingDir: project, model: 'm' }, makeDeps(host)))
      .rejects.toThrow(/REMOTE_AGENT_UNAVAILABLE/);
    host.dispose();
  });
});

describe('a plugin engine of another computer', () => {
  const ENGINE = 'acp-plugin:dsh-acp:dsh';
  const ENGINE_CAPABILITIES = { availableModels: [{ id: 'deepseek-v4', displayName: 'DeepSeek V4' }] };

  function createPluginEngineHost(options: {
    offered?: () => boolean;
    supported?: boolean;
    guest?: boolean;
    provider?: string;
    hostToolsOnly?: boolean;
    failStart?: () => never;
    start?: () => Promise<AgentSessionHandle>;
    decorate?: (handle: AgentSessionHandle) => AgentSessionHandle;
    assertBudget?: (providerId: string, controller: string) => void;
  } = {}) {
    const started: PluginEngineHostedStartInput[] = [];
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true,
      startHosted: async (input) => {
        hostInputs.push(input);
        return fakeHostedAgent(input);
      },
      ...(options.supported === false ? {} : {
        pluginEngines: {
          isOffered: (providerId: string) => providerId === (options.provider ?? ENGINE) && (options.offered?.() ?? true),
          ...(options.assertBudget ? { assertBudget: options.assertBudget } : {}),
          ...(options.hostToolsOnly !== undefined ? {
            supportsHostToolsOnly: () => options.hostToolsOnly === true, canUse: () => true,
          } : {}),
          start: async (input: PluginEngineHostedStartInput) => {
            options.failStart?.();
            started.push(input);
            await connectStartupTools(input.tunnel, input.options.localApplication?.mcpName);
            if (options.start) return options.start();
            const handle = {
              ...fakeHostedAgent({ ...input, kind: 'pi' }),
              agentKind: 'acp' as const,
              negotiatedCapabilities: ENGINE_CAPABILITIES as unknown as AgentSessionHandle['negotiatedCapabilities'],
            };
            return options.decorate?.(handle) ?? handle;
          },
        },
      }),
      ...(options.guest ? { controllerTrust: () => 'guest' as const } : {}),
      isControllerAuthorized: () => authorized,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot: hostRoot,
    });
    return { host, started };
  }

  const start = (host: ReturnType<typeof createRemoteAgentHost>) => startRemoteAgentSession('acp', {
    sessionId: 'plugin-task', workingDir: project, model: 'default', providerId: ENGINE, permissionMode: 'default',
  }, makeDeps(host));

  it.each(['claude-code', 'pi', 'acp'] as const)('attributes local %s commands to the controller task', async kind => {
    const { host, started } = createPluginEngineHost();
    const track = vi.spyOn(registry, 'trackTaskExecutionProcess');
    const sessionId = randomUUID();
    let handle: AgentSessionHandle | undefined;
    try {
      handle = await startRemoteAgentSession(kind, {
        sessionId, workingDir: project, model: 'default', permissionMode: 'bypassPermissions',
        ...(kind === 'acp' ? { providerId: ENGINE } : {}),
      }, makeDeps(host));
      const { url, token } = (kind === 'acp' ? started : hostInputs)[0]!.tunnel;
      const command = 'echo local-command';
      const result = await fetch(url + (kind === 'pi' ? '/exec/exec.run' : '/mcp/cindy_exec'), {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(kind === 'pi' ? { command } : {
          jsonrpc: '2.0', id: 3, method: 'tools/call',
          params: { name: 'Bash', arguments: { command, run_in_background: kind === 'acp' } },
        }),
      });
      await result.arrayBuffer();
      expect(result.status).toBe(200);
      expect(track.mock.calls.map(([, engine, id]) => [engine, id])).toEqual([
        [kind === 'claude-code' ? 'claude' : kind, sessionId],
      ]);
      const pid = track.mock.calls[0]![0].pid!;
      await expect.poll(() => registry.resolveAgentProcessRegistration(pid)).toBeNull();
    } finally {
      track.mockRestore();
      await handle?.close();
      await host.dispose();
    }
  });

  it('restores the image size rejection over the remote send and steer round trips', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgaPgPAAIDAYAkYfWXAAAAAElFTkSuQmCC', 'base64');
    const imagePath = path.join(project, 'picture.png');
    fs.writeFileSync(imagePath, png);
    const image = { type: 'image', path: imagePath, mimeType: 'image/png' } as const;
    const draft: UserMessage = { type: 'user', content: [{ type: 'text', text: 'Check these images' }, image, image] };
    const original = structuredClone(draft);
    const prompts: unknown[] = [];
    const hostErrors: unknown[] = [];
    let acp: AcpSession | undefined;
    const { host } = createPluginEngineHost({
      start: async () => {
        let receive: ((line: string) => void) | undefined;
        acp = await openAcpSession({
          cwd: project, clientInfo: { name: 'test', version: '1' },
          imagePromptByteLimit: 300, readFile: async () => png,
          transport: {
            onLine(listener) { receive = listener; return () => { receive = undefined; }; },
            onClose() { return () => {}; },
            async close() {},
            write(line) {
              const request = JSON.parse(line);
              if (request.method === 'session/prompt') prompts.push(request.params.prompt);
              const result = request.method === 'initialize'
                ? { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } }
                : request.method === 'session/new' ? { sessionId: 'test-acp' } : { stopReason: 'end_turn' };
              queueMicrotask(() => receive?.(JSON.stringify({ jsonrpc: '2.0', id: request.id, result })));
            },
          },
        });
        return acp;
      },
    });
    let session: Session | undefined;
    try {
      const deps = makeDeps(host);
      const handle = await startRemoteAgentSession('acp', {
        sessionId: 'plugin-budget-task', workingDir: project, model: 'default', providerId: ENGINE,
      }, {
        ...deps,
        invoke: async (args, options) => {
          const reply = await deps.invoke(args, options);
          if ((args[0] as { op: string }).op === 'poll') {
            for (const run of parseRemoteAgentPollResult(reply).runs) {
              if (!run.data) continue;
              for (const line of Buffer.from(run.data, 'base64').toString('utf8').trim().split('\n')) {
                const item = JSON.parse(line);
                if (item.t === 'result' && item.ok === false) hostErrors.push(item.error);
              }
            }
          }
          return reply;
        },
      });
      session = new Session({
        id: 'plugin-budget-task', agentKind: 'acp', workDir: project, handle,
        capabilities: {} as never, logger: historyLogger, turnStallMs: 0,
      });
      const refused = await session.send(draft);
      expect(toSessionDispatchOutcome(refused, 'internal fixture context')).toMatchObject({
        dispatched: false,
        reason: 'provider-rejected-before-dispatch',
        message: expect.stringContaining('[ACP_IMAGE_PROMPT_TOO_LARGE]'),
      });
      expect(hostErrors[0]).toMatchObject({ code: 'TURN_DISPATCH_REJECTED', dispatchDiagnostic: 'acp-image-prompt-too-large' });
      expect(prompts).toEqual([]);
      expect(draft).toEqual(original);
      expect(fs.readFileSync(imagePath)).toEqual(png);

      vi.spyOn(acp!, 'steer').mockRejectedValueOnce(new TurnDispatchRejectedError('Send fewer images', {
        diagnostic: 'acp-image-prompt-too-large',
      }));
      await expect(handle.steer?.(draft)).rejects.toSatisfy(
        (error: unknown) => error instanceof TurnDispatchRejectedError && error.diagnostic === 'acp-image-prompt-too-large',
      );
      expect(hostErrors[1]).toMatchObject({ code: 'TURN_DISPATCH_REJECTED', dispatchDiagnostic: 'acp-image-prompt-too-large' });

      const internalError = Object.assign(new TurnDispatchRejectedError('test refusal'), {
        diagnostic: 'internal-only-diagnostic', upstreamStatus: 418, privateDetail: 'fixture detail',
      });
      vi.spyOn(acp!, 'send').mockRejectedValueOnce(internalError);
      expect(await session.send('typed rejection')).toEqual({ accepted: false, reason: 'provider-rejected-before-dispatch' });
      expect(hostErrors[2]).toEqual({ code: 'TURN_DISPATCH_REJECTED', name: 'TurnDispatchRejectedError', message: 'test refusal' });

      vi.spyOn(acp!, 'send').mockRejectedValueOnce(new TurnDispatchRejectedError('previous shared turn is still running'));
      expect(await session.send('legacy shared busy')).toEqual({
        accepted: false,
        reason: 'provider-rejected-before-dispatch',
        diagnostic: 'shared-turn-busy',
      });
      expect(hostErrors[3]).toEqual({
        code: 'TURN_DISPATCH_REJECTED',
        name: 'TurnDispatchRejectedError',
        message: 'previous shared turn is still running',
      });

      expect(await session.send({ type: 'user', content: [image] })).toEqual({ accepted: true });
      await vi.waitFor(() => expect(session!.getObservedCurrentTurnTerminal()).toMatchObject({ kind: 'done' }));
      expect(prompts).toEqual([[{ type: 'image', mimeType: 'image/png', data: png.toString('base64') }]]);

      vi.spyOn(acp!, 'send').mockRejectedValueOnce(new Error('ordinary remote failure'));
      await expect(session.send('ordinary failure')).rejects.toThrow('ordinary remote failure');
      expect(hostErrors[4]).toEqual({ code: 'AGENT_ERROR', name: 'Error', message: 'ordinary remote failure' });
    } finally {
      await session?.close();
      host.dispose();
    }
  });

  it.each([false, true])('guards and forwards native ACP compaction (guest=%s)', async guest => {
    let current = true;
    let compactSupported = true;
    let compactCount = 0;
    const { host } = createPluginEngineHost({ guest, hostToolsOnly: true, decorate: handle => {
      const events = queue();
      return {
        ...handle,
        events: () => events,
        close: async () => { events.end(); await handle.close(); },
        async compactSession(instructions, beforeDispatch) {
          await beforeDispatch?.();
          if (!compactSupported) {
            throw Object.assign(new Error("Capability 'manualCompact' not supported"), {
              name: 'NotSupportedError', capability: 'manualCompact',
            });
          }
          if (instructions) throw Object.assign(new Error('No focus instructions'), { code: 'UNSUPPORTED_CAPABILITY' });
          compactCount += 1;
          events.push({ type: 'compact_boundary', turnScope: 'background',
            data: { boundaryId: `native-boundary-${compactCount}`, trigger: 'manual' } });
          return { tokensBefore: 100 };
        },
      };
    } });
    const deps = makeDeps(host);
    const invoke = deps.invoke;
    const sent = vi.fn();
    deps.invoke = async (args, options) => {
      if ((args[0] as { method?: string }).method === 'compactSession') {
        await Promise.resolve();
        options?.beforeDispatch?.();
        sent();
      }
      return invoke(args, options);
    };
    let handle: AgentSessionHandle | undefined;
    const open = (resumeSessionId?: string) => startRemoteAgentSession('acp', {
      sessionId: 'compact-task', workingDir: project, model: 'deepseek-v4', providerId: ENGINE,
      ...(resumeSessionId && { resumeSessionId, vendorOptions: { _cindyRequireNativeResume: true } }),
    }, deps);
    const assertCurrent = () => { if (!current) throw new Error('write access changed'); };
    const beforeDispatch = Object.assign(async () => { current = false; }, { assertCurrent });
    try {
      handle = await open();
      const nativeId = handle.id;
      await expect(handle.compactSession!(undefined, beforeDispatch)).rejects.toThrow('write access changed');
      expect(sent).not.toHaveBeenCalled();
      expect(compactCount).toBe(0);

      current = true;
      const warmBoundary = handle.events()[Symbol.asyncIterator]().next();
      await expect(handle.compactSession!()).resolves.toEqual({ tokensBefore: 100 });
      await expect(warmBoundary).resolves.toMatchObject({ value: { type: 'compact_boundary',
        data: { boundaryId: 'native-boundary-1' } } });

      await handle.close();
      handle = await open(nativeId);
      const coldBoundary = handle.events()[Symbol.asyncIterator]().next();
      await expect(handle.compactSession!()).resolves.toEqual({ tokensBefore: 100 });
      await expect(coldBoundary).resolves.toMatchObject({ value: { type: 'compact_boundary',
        data: { boundaryId: 'native-boundary-2' } } });
      expect(handle.id).toBe(nativeId);
      await expect(handle.compactSession!('keep decisions')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
      compactSupported = false;
      await expect(handle.compactSession!()).rejects.toMatchObject({
        code: 'UNSUPPORTED_CAPABILITY', capability: 'manualCompact',
      });
    } finally {
      await handle?.close();
      await host.dispose();
    }
  });

  it('forwards the task computer saved current reading with a native ACP compact request', async () => {
    const received: unknown[] = [];
    const { host } = createPluginEngineHost({ hostToolsOnly: true, decorate: handle => ({
      ...handle,
      async compactSession(_instructions, beforeDispatch, reading) {
        await beforeDispatch?.();
        received.push(reading);
        return { tokensBefore: 120_000, estimatedTokensAfter: 30_000 };
      },
    }) });
    let handle: AgentSessionHandle | undefined;
    try {
      handle = await start(host);
      await expect(handle.compactSession!(undefined, undefined, { contextTokens: 120_000, contextWindow: 1_000_000 }))
        .resolves.toEqual({ tokensBefore: 120_000, estimatedTokensAfter: 30_000 });
      expect(received).toEqual([{ contextTokens: 120_000, contextWindow: 1_000_000 }]);
      await expect(handle.compactSession!()).resolves.toEqual({ tokensBefore: 120_000, estimatedTokensAfter: 30_000 });
      expect(received).toEqual([{ contextTokens: 120_000, contextWindow: 1_000_000 }, undefined]);
    } finally {
      await handle?.close();
      await host.dispose();
    }
  });

  it('checks the current offering and budget before a remote ACP compact', async () => {
    let offered = true;
    let budgetError: Error | undefined;
    const compact = vi.fn(async () => ({ tokensBefore: 100 }));
    const { host } = createPluginEngineHost({
      offered: () => offered,
      assertBudget: () => { if (budgetError) throw budgetError; },
      decorate: handle => ({ ...handle, compactSession: compact }),
    });
    let handle: AgentSessionHandle | undefined;
    try {
      handle = await start(host);
      await expect(handle.compactSession!()).resolves.toEqual({ tokensBefore: 100 });
      expect(compact).toHaveBeenCalledTimes(1);

      offered = false;
      await expect(handle.compactSession!()).rejects.toThrow(/REMOTE_AGENT_PROVIDER_NOT_ALLOWED/);
      expect(compact).toHaveBeenCalledTimes(1);

      offered = true;
      budgetError = new Error('[REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED] member budget paused');
      await expect(handle.compactSession!()).rejects.toThrow(/REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED/);
      expect(compact).toHaveBeenCalledTimes(1);
    } finally {
      await handle?.close();
      await host.dispose();
    }
  });

  it('starts an ordinary ACP task even if its stale builtin group binding cannot be cleared', async () => {
    const { host, started } = createPluginEngineHost();
    const log = { warn: vi.fn() };
    const writeProviderGroupBinding = vi.fn(async () => { throw new Error('binding write failed'); });
    const assignPluginGroup = vi.fn(async () => { throw new Error('unexpected group assignment'); });
    let handle: AgentSessionHandle | undefined;
    try {
      expect(await applyPluginGroupAssignmentBeforeStart({ id: 'plugin-task' }, {
        readProviderGroupBinding: () => ({ providerId: 'anthropic', memberKey: 'local', at: 1 }),
        writeProviderGroupBinding, log,
      }, assignPluginGroup)).toBeNull();
      handle = await start(host);
      expect(handle.agentKind).toBe('acp');
      expect(started).toHaveLength(1);
      expect(writeProviderGroupBinding).toHaveBeenCalledExactlyOnceWith('plugin-task', null);
      expect(log.warn).toHaveBeenCalledExactlyOnceWith('provider group: failed to clear stale binding before plugin engine start', {
        sessionId: 'plugin-task', error: 'binding write failed',
      });
      expect(assignPluginGroup).not.toHaveBeenCalled();
    } finally {
      await handle?.close();
      await host.dispose();
    }
  });

  it('refuses an older group execution peer before dispatching an ACP open', async () => {
    const { host, started } = createPluginEngineHost();
    const deps = makeDeps(host);
    const invoke = deps.invoke;
    const requests: string[] = [];
    deps.invoke = async args => {
      const op = (args[0] as { op: string }).op;
      requests.push(op);
      const result = await invoke(args);
      if (op === 'caps') delete (result as { pluginEngineGroupAssigned?: boolean }).pluginEngineGroupAssigned;
      return result;
    };
    try {
      const error = await startRemoteAgentSession('acp', {
        sessionId: 'old-group-peer', workingDir: project, model: 'default', providerId: ENGINE,
      }, { ...deps, groupAssigned: true }).catch(error => error);
      expect(error).toBeInstanceOf(PluginGroupStartNotDispatchedError);
      expect(error.message).toContain('REMOTE_AGENT_PEER_TOO_OLD');
      expect(requests).not.toContain('open');
      expect(started).toEqual([]);
    } finally { await host.dispose(); }
  });

  it('does not authorize a cross-computer retry when the open response is lost', async () => {
    const { host, started } = createPluginEngineHost();
    const deps = makeDeps(host);
    const invoke = deps.invoke;
    let opened = false;
    deps.invoke = async args => {
      const op = (args[0] as { op: string }).op;
      if (op === 'open') {
        opened = true;
        await invoke(args);
        throw new Error('lost open response');
      }
      return invoke(args);
    };
    try {
      const error = await startRemoteAgentSession('acp', {
        sessionId: 'group-unknown-open', workingDir: project, model: 'default', providerId: ENGINE,
      }, { ...deps, groupAssigned: true }).catch(error => error);
      expect(opened).toBe(true);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(PluginGroupStartNotDispatchedError);
      expect(started.length).toBeLessThanOrEqual(1);
    } finally { await host.dispose(); }
  });

  it('tries the next group member when the executor rejects every account for the selected model before native startup', async () => {
    const failed = createPluginEngineHost({ failStart: () => {
      const cause = new PluginEngineAccountModelUnavailableError();
      throw Object.assign(new AgentStartupStoppedError(cause), { code: PLUGIN_ENGINE_ACCOUNT_MODEL_UNAVAILABLE });
    } });
    const ready = createPluginEngineHost();
    const hosts = new Map([['mini', failed.host], ['studio', ready.host]]);
    const model = 'm';
    const config = normalizeLocalProviderGroupConfig({ strategy: 'order', members: [
      { kind: 'local' }, { kind: 'device', agentDeviceId: 'mini', providerId: ENGINE },
      { kind: 'device', agentDeviceId: 'studio', providerId: ENGINE },
    ] }, ENGINE)!;
    const now = Date.now();
    const engine = (local: boolean): PluginEngineView => ({
      providerId: ENGINE, key: 'dsh-acp:dsh', ghostId: 'dsh-acp', harnessId: 'dsh', name: 'Fixture',
      availability: { state: 'available' }, models: local ? [] : [{ id: model, displayName: 'Model M' }],
      defaultModelAllowed: !local, remoteUse: { supported: true, enabled: true },
      permissionModes: [], defaultPermissionMode: 'default',
    });
    const directory = createProviderGroupDirectory({
      listLocalProviders: async () => [], localDeviceName: () => 'Local',
      listDevices: async () => [...hosts.keys()].map(deviceId => ({ deviceId, name: deviceId,
        platform: 'darwin', appVersion: '1.0.0', lastSeenAt: null, online: true, busy: false,
        remoteControlEnabled: true, controlEnabled: true, isSelf: false })),
      readDeviceProviders: async () => [], listReceivedShares: () => [], isMobilePlatform: () => false, now: () => now,
      pluginGroups: {
        listLocalEngines: async () => [engine(true)], readRemoteEngines: async () => [engine(false)],
        readCaps: id => RemoteAgentRunClient.caps(makeDeps(hosts.get(id)!).invoke),
        readQuota: async () => [{ eligible: true, usage: { updatedAt: now, windows: [{ label: 'quota', remainingPercent: 100, windowMinutes: 60 }] } }],
        captureScope: () => () => true, captureLink: () => () => true,
      },
    });
    let row: PluginGroupSessionRow = { agentKind: 'acp', providerId: ENGINE, model, sdkSessionId: null, agentDeviceId: null, remoteHostId: null };
    let binding: ProviderGroupBinding | null = null;
    const router = createProviderGroupRouter({ directory, readGroup: () => config, listBindings: (): Record<string, ProviderGroupBinding> => binding ? { task: binding } : {},
      isTurnRunning: () => false, now: () => now });
    const routing = createPluginGroupSessionRouting({
      router, directory, readGroup: () => config, readBinding: () => binding,
      writeBinding: async (_id, next) => { binding = next ? { ...next, at: now } : null; },
      readRow: async () => row, persistRoute: async (_id, route) => { row = { ...row, ...route }; },
      hasHistory: async () => false, isReleased: () => false, canSwitchAccount: async () => false,
      hasExplicitRemoteAccountExhaustion: async () => false,
      readStopError: async () => null, isRunning: () => false, switchRoute: async () => { throw new Error('unexpected switch'); },
      ownerScope: () => 'owner', now: () => now,
    });
    const starter = createDeviceAgentStarter({
      remoteInvoke: async (deviceId, _channel, args) => ({ ok: true, result: await makeDeps(hosts.get(deviceId)!).invoke(args) }),
      rgPath: () => RG, mcpProviders: () => [], prepareMcpBridge: async () => ({
        mcpBridge: { servers: [] }, disposeSessionCtx: async () => {}, closeSessionInstance: () => {},
      }) as never, makerMemory: () => undefined, captureKnownFileBefore: async () => undefined, noteOpaqueTurnChange() {},
      isPluginGroupAssigned: async (_id, device, provider) => row.agentDeviceId === device && row.providerId === provider,
      logger: historyLogger,
    });
    const startMember = () => starter({ agentKind: 'acp', deviceId: row.agentDeviceId!, options: {
      sessionId: 'task', workingDir: project, providerId: row.providerId, model, permissionMode: 'default',
    } });
    let handle: AgentSessionHandle | undefined;
    try {
      const assigned = (await routing.beforeStart({ sessionId: 'task', providerId: ENGINE, model, excluded: false }))!;
      expect(assigned.route.agentDeviceId).toBe('mini');
      const failure = await startMember().catch(error => error);
      expect(failure).toBeInstanceOf(PluginGroupStartNotDispatchedError);
      expect(failure.accountModelUnavailable).toBe(true);
      expect(failed.started).toHaveLength(0);
      expect(hostSends).toHaveLength(0);
      const next = await routing.nextAfterStartFailure(assigned, failure);
      expect(next?.route.agentDeviceId).toBe('studio');
      handle = await startMember();
      expect(ready.started).toHaveLength(1);
      expect(handle.agentKind).toBe('acp');
      expect(binding).toMatchObject({ providerId: ENGINE, memberKey: 'device:studio:' + ENGINE });
      await handle.send({ type: 'user', content: 'group first message' });
      expect(hostSends).toHaveLength(1);
      expect(hostSends[0]?.message).toMatchObject({ type: 'user', content: 'group first message' });
    } finally {
      await handle?.close();
      await failed.host.dispose();
      await ready.host.dispose();
    }
  });

  it('relays the current task history query from a group plugin engine to the controller helper', async () => {
    const { host, started } = createPluginEngineHost();
    const invoke = makeDeps(host).invoke;
    const bridge = createPiEnvironment(createCodexHttpBridgeRuntime({ appServerIds: () => [], appBindingLogger: historyLogger }));
    const sessionId = 'group-history';
    const scope = vi.fn(async () => ({ ok: true as const, sessionIds: [sessionId] }));
    const search = vi.fn(async () => ({ ok: true as const, result: {
      hits: [{ messageId: 'm1', sessionId, role: 'assistant' as const, createdAt: 1000, snippet: 'fruit names',
        score: 1, ftsRank: 1, vectorRank: null, vectorDistance: null, context: [] }],
      sessions: {}, vectorUsed: false, vectorSkipReason: null, nextOffset: null, hasMore: false, poolSize: 1, poolCapped: false,
    } }));
    const providers = createLiziMcpProviders({ xdtHelper: {
      history: {
        resolveSessionScope: scope, searchChatHistory: search,
        listWorkdirs: async () => ({ ok: true, page: { items: [], nextCursor: null, hasMore: false } }),
        listSessions: async () => ({ ok: true, page: { items: [], nextCursor: null, hasMore: false } }),
        getMessages: async () => ({ ok: true, page: { items: [], nextCursor: null, hasMore: false } }),
      },
    } });
    const starter = createDeviceAgentStarter({
      remoteInvoke: async (_deviceId, _channel, args) => ({ ok: true, result: await invoke(args) }),
      rgPath: () => RG, mcpProviders: () => providers, prepareMcpBridge: bridge.getPiExtraSpawnConfig,
      makerMemory: () => undefined, captureKnownFileBefore: async () => undefined, noteOpaqueTurnChange() {},
      isPluginGroupAssigned: async (id, device, provider) => id === sessionId && device === 'mini' && provider === ENGINE,
      logger: historyLogger,
    });
    let handle: AgentSessionHandle | undefined;
    try {
      handle = await starter({ agentKind: 'acp', deviceId: 'mini', options: {
        sessionId, workingDir: project, providerId: ENGINE, model: 'default', permissionMode: 'default',
      } });
      const { url, token } = started[0]!.tunnel;
      const client = new Client({ name: 'group-history-reader', version: '1' });
      try {
        await client.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp/cindy_helper'), {
          requestInit: { headers: { authorization: 'Bearer ' + token } },
        }));
        const reply = await client.callTool({ name: 'call_tool', arguments: {
          name: 'search_chat_history', args: { query: 'fruit', session_ids: [sessionId], limit: 10 },
        } });
        expect(JSON.stringify(reply)).toContain('fruit names');
        expect(scope).toHaveBeenCalledWith(expect.objectContaining({ callerSessionId: sessionId }));
        expect(search).toHaveBeenCalledWith(expect.objectContaining({ query: 'fruit', sessionIds: [sessionId] }));
      } finally { await client.close(); }
    } finally {
      await handle?.close();
      await bridge.shutdownPiEnvironment();
      await host.dispose();
    }
  });

  it('declares and starts an offered group-assigned plugin engine for a same-account controller', async () => {
    const { host, started } = createPluginEngineHost();
    try {
      expect(await RemoteAgentRunClient.caps(makeDeps(host).invoke)).toMatchObject({
        pluginEngines: true, pluginEngineGroupAssigned: true,
      });
      const handle = await startRemoteAgentSession('acp', {
        sessionId: 'group-plugin-task', workingDir: project, model: 'default', providerId: ENGINE, permissionMode: 'default',
      }, { ...makeDeps(host), groupAssigned: true });
      try {
        expect(handle.agentKind).toBe('acp');
        expect(started).toHaveLength(1);
        expect(started[0]?.options.providerId).toBe(ENGINE);
        expect(started[0]?.options.model).toBe('default');
        expect(started[0]?.guestProvider).toBeUndefined();
        expect(started[0]?.groupProviderId).toBeUndefined();
        expect(hostInputs).toHaveLength(0);
      } finally {
        await handle.close();
      }
    } finally {
      await host.dispose();
    }
  });

  it.each([
    { name: 'guest', guest: true, controller: CONTROLLER },
    { name: 'direct share', guest: true, controller: providerShareGuestPeer('share', 'member', 'guest-device') },
    { name: 'same-account relay', guest: false, controller: CONTROLLER, relay: true },
    { name: 'guest relay', guest: true, controller: CONTROLLER, relay: true },
    { name: 'unoffered source', guest: false, controller: CONTROLLER, offered: () => false },
  ])('rejects group-assigned plugin engines for $name', async ({ guest, controller, relay, offered }) => {
    const { host, started } = createPluginEngineHost({ guest, offered, hostToolsOnly: true });
    try {
      const caps = await host.handle(controller, { op: 'caps' });
      if (guest) {
        expect(caps).toMatchObject({ pluginEngines: true });
        expect(caps).not.toHaveProperty('pluginEngineGroupAssigned');
        expect(caps).not.toHaveProperty('deviceShareWorkspace');
      }
      await expect(host.handle(controller, {
        op: 'open', runId: randomUUID(), agentKind: 'acp',
        payload: { json: {
          sessionId: relay ? relaySessionIdFor(controller, 'group-plugin-task') : 'group-plugin-task',
          virtualWorkspace: true, groupAssigned: true,
          ...(relay ? { relay: relayKeyFor(controller) } : {}),
          options: { model: 'default', providerId: ENGINE },
          workspace: { workingDir: project, platform: 'darwin', extraDirs: [], writableDirs: [], shell: 'bash', isGitRepo: false },
          projectFiles: [], ancestorFiles: [], personal: { files: [] }, mcpServers: [],
        } },
      })).rejects.toThrow(offered ? 'REMOTE_AGENT_PROVIDER_NOT_ALLOWED' : 'REMOTE_AGENT_UNSUPPORTED');
      expect(started).toHaveLength(0);
      expect(hostInputs).toHaveLength(0);
      expect(host.runCount()).toBe(0);
    } finally {
      await host.dispose();
    }
  });

  const application = {
    mcpName: 'hhh', hostToolsOnly: true, url: 'http://127.0.0.1:1/mcp', token: 'app-fixture',
  };
  const startApplication = (deps: StartRemoteAgentDeps) => startRemoteAgentSession('acp', {
    sessionId: 'plugin-app', workingDir: project, model: 'default', providerId: ENGINE,
    [LOCAL_AGENT_CLIENT]: { ...application, storageDirectory: path.join(root, 'controller-state') },
  }, {
    ...deps,
    prepareMcp: async () => ({ servers: new Map([['hhh', { url: application.url, headers: {} }]]), dispose() {} }),
    fetchMcp: async (_url, init) => {
      const request = JSON.parse(Buffer.from(init?.body as Uint8Array).toString('utf8'));
      return Response.json({ jsonrpc: '2.0', id: request.id,
        result: request.method === 'initialize' ? { protocolVersion: '2025-03-26' } : { tools: [] } });
    },
  });

  it('starts a same-account plugin application and exposes only its MCP tunnel route', async () => {
    const { host, started } = createPluginEngineHost({ hostToolsOnly: true });
    try {
      expect(await host.handle(CONTROLLER, { op: 'caps' })).toMatchObject({ pluginEngineLocalApplication: true });
      const handle = await startApplication(makeDeps(host));
      try {
        const [input] = started;
        expect(input.options.localApplication).toMatchObject({ mcpName: 'hhh', hostToolsOnly: true });
        expect(input.mcpServers).toEqual(['hhh']);
        expect(input.localApplicationStorage).toContain('local-applications');
        expect(input.localApplicationStorage).not.toContain('controller-state');
        const { url, token } = input.tunnel;
        for (const route of ['/mcp/cindy_exec', '/mcp/other', '/exec/fs.read']) {
          expect((await fetch(`${url}${route}`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(403);
        }
      } finally {
        await handle.close();
      }
    } finally {
      await host.dispose();
    }
  });

  it.each([
    { supported: undefined, error: 'REMOTE_AGENT_UNSUPPORTED' },
    { supported: false, error: 'REMOTE_AGENT_UNSUPPORTED' },
    { supported: true, guest: true, error: 'REMOTE_AGENT_UNSUPPORTED' },
    { supported: true, patch: { groupAssigned: true }, error: 'REMOTE_AGENT_UNSUPPORTED' },
    { supported: true, patch: { virtualWorkspace: false }, error: 'REMOTE_AGENT_UNSUPPORTED' },
    { supported: true, patch: { mcpServers: ['hhh', 'other'] }, error: 'REMOTE_AGENT_INVALID' },
    { supported: true, hostToolsOnly: false, error: 'REMOTE_AGENT_UNSUPPORTED' },
    { supported: true, offered: () => false, error: 'REMOTE_AGENT_PROVIDER_NOT_ALLOWED' },
  ])('rejects an ineligible plugin application %#', async ({ supported, guest, patch, hostToolsOnly, offered, error }) => {
    const { host, started } = createPluginEngineHost({ hostToolsOnly: supported, guest, offered });
    const deps = makeDeps(host);
    try {
      if (guest) expect(await host.handle(CONTROLLER, { op: 'caps' })).not.toHaveProperty('pluginEngineLocalApplication');
      await expect(startApplication({ ...deps, invoke: async args => {
        const req = args[0] as { op?: string; payload?: { json?: { options: { localApplication: Record<string, unknown> } } } };
        const payload = req.op === 'open' ? req.payload?.json : undefined;
        if (payload) {
          Object.assign(payload, patch);
          if (hostToolsOnly === false) payload.options.localApplication.hostToolsOnly = false;
        }
        const result = await deps.invoke(args);
        return guest && req.op === 'caps' ? { ...result as object, pluginEngineLocalApplication: true } : result;
      } })).rejects.toThrow(error);
      expect(started).toHaveLength(0);
      expect(host.runCount()).toBe(0);
    } finally {
      await host.dispose();
    }
  });

  it.each([['acp-plugin:_root__cindy-antigravity-acp:agy', true], [ENGINE, false]] as const)(
    'serves the session-specific cindy_exec catalog for %s', async (provider, compact) => {
      const { host, started } = createPluginEngineHost({ provider });
      const handle = await startRemoteAgentSession('acp', {
        sessionId: 'catalog-task', workingDir: project, model: 'default', providerId: provider,
      }, makeDeps(host));
      try {
        const { url, token } = started[0].tunnel;
        const response = await fetch(`${url}/mcp/cindy_exec`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        });
        const { result: { tools } } = await response.json() as { result: { tools: ReturnType<typeof executorCcToolDefinitions> } };
        const full = executorCcToolDefinitions();
        if (!compact) {
          expect(tools).toEqual(full);
          return;
        }
        expect(tools.map(t => t.name)).toEqual(['Bash', 'BashOutput', 'KillShell', 'Read', 'Write', 'Edit', 'NotebookEdit']);
        const constraints = (schema: (typeof full)[number]['inputSchema']) => ({
          ...schema,
          properties: Object.fromEntries(Object.entries(schema.properties)
            .map(([name, { description: _help, ...rest }]) => [name, rest])),
        });
        for (const [i, tool] of tools.entries()) {
          expect(constraints(tool.inputSchema)).toEqual(constraints(full[i].inputSchema));
          expect(Buffer.byteLength(JSON.stringify(tool))).toBeLessThanOrEqual(450);
        }
        expect(Buffer.byteLength(JSON.stringify(tools))).toBeLessThanOrEqual(2200);
        expect(tools.find(t => t.name === 'Bash')?.description).toMatch(/timeout in ms/i);
        expect(tools.find(t => t.name === 'Edit')?.description).toMatch(/omit Read line numbers/i);
      } finally {
        await handle.close({ reason: 'navigation' });
        host.dispose();
      }
    },
  );

  it.each([
    ['ordinary', undefined, true],
    ['project-context', teammateProfile(true), true],
    ['isolated', teammateProfile(false), false],
  ] as const)('carries the %s ACP Skill grant to the executing host', async (_name, botRuntimeProfile, allowed) => {
    const { host, started } = createPluginEngineHost();
    try {
      const handle = await startRemoteAgentSession('acp', {
        sessionId: 'acp-grant', workingDir: project, model: 'default', providerId: ENGINE, botRuntimeProfile,
      }, makeDeps(host));
      try {
        expect(hostedStartOptions(started[0]).deviceHosted?.acpSkillsAllowed === true).toBe(allowed);
        expect(started[0].options).not.toHaveProperty('botRuntimeProfile');
      } finally {
        await handle.close({ reason: 'navigation' });
      }
    } finally {
      host.dispose();
    }
  });

  it('requires a policy-aware host before opening isolated ACP with hosted Skills', async () => {
    const { host, started } = createPluginEngineHost();
    const deps = makeDeps(host);
    try {
      await expect(startRemoteAgentSession('acp', {
        sessionId: 'acp-legacy', workingDir: project, model: 'default', providerId: ENGINE, botRuntimeProfile: teammateProfile(false),
      }, { ...deps, invoke: async args => {
        const result = await deps.invoke(args);
        return (args[0] as { op: string }).op === 'caps' ? { ...result as object, pluginEngineSkillPolicy: undefined } : result;
      } })).rejects.toThrow(/REMOTE_AGENT_PEER_TOO_OLD/);
      expect(started).toHaveLength(0);
    } finally {
      host.dispose();
    }
  });

  it.skipIf(process.platform === 'win32')('returns overlapping plugin Bash searches to their callers in completion order', async () => {
    fs.writeFileSync(path.join(project, 'match.txt'), 'CINDY_RG_PROBE');
    const { host, started } = createPluginEngineHost();
    const handle = await startRemoteAgentSession('acp', {
      sessionId: 'search-task', workingDir: project, model: 'default', providerId: ENGINE, permissionMode: 'bypassPermissions',
    }, makeDeps(host));
    const { url, token } = started[0].tunnel;
    const search = async (id: number, command: string) => {
      const response = await fetch(`${url}/mcp/cindy_exec`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'Bash', arguments: { command, timeout: 5000 } } }),
      });
      return response.json();
    };
    const release = path.join(project, 'release');
    const first = search(31, 'touch waiting; while [ ! -f release ]; do sleep 0.02; done; grep -rlF CINDY_RG_PROBE .');
    try {
      await vi.waitFor(() => expect(fs.existsSync(path.join(project, 'waiting'))).toBe(true));
      const second = await search(32, 'cindy_absent_search_tool .');
      expect(second).toMatchObject({ id: 32, result: { isError: true, content: [{ text: expect.stringContaining('Exit code 127') }] } });
      fs.writeFileSync(release, '');
      expect(await first).toMatchObject({ id: 31, result: { content: [{ text: './match.txt' }] } });
    } finally {
      fs.writeFileSync(release, '');
      await Promise.allSettled([first]);
      await handle.close({ reason: 'navigation' });
      await host.dispose();
    }
  });

  it('declares pluginEngineHostedSkills on new hosts and falls back to controller-side /skill expansion only on older hosts', async () => {
    const skillDir = path.join(project, '.agents', 'skills', 'poteto-mode');
    await fs.promises.mkdir(skillDir, { recursive: true });
    const skillFile = path.join(skillDir, 'SKILL.md');
    await fs.promises.writeFile(skillFile, '---\nname: poteto-mode\ndescription: Workflow\n---\n\nFollow align mode.');

    const listPluginEngineSkills = vi.fn(async () => [
      { name: 'poteto-mode', description: 'Workflow', path: skillFile, scope: 'repo' as const },
    ]);

    const newRun = createPluginEngineHost();
    const sentToNew: string[] = [];
    const origCaps = await newRun.host.handle(CONTROLLER, { op: 'caps' });
    expect(origCaps).toMatchObject({ pluginEngines: true, pluginEngineHostedSkills: true });
    const newDeps = makeDeps(newRun.host);
    const newHandle = await startRemoteAgentSession('acp', {
      sessionId: 'hosted-skills-new', workingDir: project, model: 'default', providerId: ENGINE,
    }, {
      ...newDeps,
      listPluginEngineSkills,
      invoke: async (args) => {
        const req = args[0] as { op?: string; method?: string; payload?: { json?: unknown[] } };
        if (req.op === 'call' && req.method === 'send' && req.payload?.json?.[0]) {
          sentToNew.push(String((req.payload.json[0] as { content: string }).content));
        }
        return newDeps.invoke(args);
      },
    });
    try {
      await newHandle.send({ type: 'user', content: '/poteto-mode align this' });
      expect(sentToNew).toEqual(['/poteto-mode align this']);
      expect(listPluginEngineSkills).not.toHaveBeenCalled();
    } finally {
      await newHandle.close({ reason: 'navigation' });
      newRun.host.dispose();
    }

    const oldRun = createPluginEngineHost();
    const sentToOld: string[] = [];
    const oldDeps = makeDeps(oldRun.host);
    const oldHandle = await startRemoteAgentSession('acp', {
      sessionId: 'hosted-skills-old', workingDir: project, model: 'default', providerId: ENGINE,
    }, {
      ...oldDeps,
      listPluginEngineSkills,
      invoke: async (args) => {
        const req = args[0] as { op?: string; method?: string; payload?: { json?: unknown[] } };
        if (req.op === 'call' && req.method === 'send' && req.payload?.json?.[0]) {
          sentToOld.push(String((req.payload.json[0] as { content: string }).content));
        }
        const res = await oldDeps.invoke(args);
        if (req.op === 'caps' && res && typeof res === 'object') {
          const { pluginEngineHostedSkills: _omitted, ...legacy } = res as Record<string, unknown>;
          return legacy;
        }
        return res;
      },
    });
    try {
      await oldHandle.send({ type: 'user', content: '/poteto-mode align this' });
      expect(listPluginEngineSkills).toHaveBeenCalledWith({ workingDir: project });
      expect(sentToOld).toHaveLength(1);
      expect(sentToOld[0]).toContain('<skill name="poteto-mode"');
      expect(sentToOld[0]).toContain('Follow align mode.');
      expect(sentToOld[0]).toContain('align this');
      expect(sentToOld[0]).not.toContain(project);
    } finally {
      await oldHandle.close({ reason: 'navigation' });
      oldRun.host.dispose();
    }
  });
  it.each([['acp-plugin:_root__cindy-antigravity-acp:agy', true], [ENGINE, false]] as const)(
    'gates cindy_exec Read video resources for %s through the real reverse tunnel', async (provider, allowsVideo) => {
      const clipBytes = Buffer.from('00000018667479706d70343200000000', 'hex');
      fs.writeFileSync(path.join(project, 'demo.mp4'), clipBytes);
      const { host, started } = createPluginEngineHost({ provider });
      const handle = await startRemoteAgentSession('acp', {
        sessionId: 'video-read-task', workingDir: project, model: 'default', providerId: provider,
      }, makeDeps(host));
      try {
        const { url, token } = started[0].tunnel;
        const agentClip = path.join(started[0].shadowDir, 'demo.mp4');
        const response = await fetch(`${url}/mcp/cindy_exec`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'Read', arguments: { file_path: agentClip } },
          }),
        });
        const { result } = await response.json() as {
          result: { isError?: boolean; content: Array<Record<string, unknown>> };
        };
        if (allowsVideo) {
          expect(result.isError).toBeUndefined();
          const expectedPosix = agentClip.replace(/\\/g, '/');
          const expectedUri = `file://${expectedPosix.startsWith('/') ? expectedPosix : `/${expectedPosix}`}`;
          expect(result.content).toEqual([{
            type: 'resource',
            resource: {
              uri: expectedUri,
              mimeType: 'video/mp4',
              blob: clipBytes.toString('base64'),
            },
          }]);
          expect(JSON.stringify(result)).not.toContain(project);
        } else {
          expect(result.isError).toBe(true);
          expect(String(result.content[0]?.text ?? '')).toContain('cannot be sent directly');
        }
      } finally {
        await handle.close({ reason: 'navigation' });
        host.dispose();
      }
    },
  );

  it('runs through the engine\'s own entry with files staying here, until the owner closes it', async () => {
    let offered = true;
    const { host, started } = createPluginEngineHost({ offered: () => offered });
    const handle = await start(host);

    expect(handle.agentKind).toBe('acp');
    expect(started).toHaveLength(1);
    expect(hostInputs).toHaveLength(0);
    expect(started[0].options).toMatchObject({ model: 'default', providerId: ENGINE });
    expect(fs.readFileSync(path.join(started[0].shadowDir, 'AGENTS.md'), 'utf8')).toBe('# rules');
    expect(handle.negotiatedCapabilities).toMatchObject(ENGINE_CAPABILITIES);

    handle.setInteractionResolver(async (): Promise<InteractionDecision> => ({ kind: 'permission', behavior: 'allow' }));
    const texts: string[] = [];
    const reader = (async () => {
      for await (const event of handle.events()) {
        if (event.type === 'text') texts.push((event.data as { text: string }).text);
        if (event.type === 'done') break;
      }
    })();
    await handle.send({ type: 'user', content: [{ type: 'text', text: 'hi' }] }, { messageUuid: 'p1' });
    await reader;
    expect(texts[0]).toBe('read:from-controller');

    offered = false;
    await expect(handle.send({ type: 'user', content: [{ type: 'text', text: 'again' }] }, { messageUuid: 'p2' }))
      .rejects.toThrow(/REMOTE_AGENT_PROVIDER_NOT_ALLOWED/);
    await expect(handle.setModel!('deepseek-v4')).rejects.toThrow(/REMOTE_AGENT_PROVIDER_NOT_ALLOWED/);

    await handle.close({ reason: 'navigation' });
    host.dispose();
  });

  it('propagates runtime capability updates (e.g. steering revocation) to the controller handle', async () => {
    const listeners = new Set<(capabilities: NonNullable<AgentSessionHandle['negotiatedCapabilities']>) => void>();
    let currentCapabilities = {
      ...ENGINE_CAPABILITIES,
      sameTurnSteer: { supported: true },
    } as unknown as NonNullable<AgentSessionHandle['negotiatedCapabilities']>;
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true,
      startHosted: async (input) => fakeHostedAgent(input),
      pluginEngines: {
        isOffered: (providerId: string) => providerId === ENGINE,
        start: async (input) => {
          await connectStartupTools(input.tunnel);
          return {
            ...fakeHostedAgent({ ...input, kind: 'pi' }),
            agentKind: 'acp' as const,
            get negotiatedCapabilities() {
              return currentCapabilities;
            },
            onCapabilitiesChange(listener) {
              listeners.add(listener);
              return () => { listeners.delete(listener); };
            },
          };
        },
      },
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot: hostRoot,
    });
    const handle = await start(host);
    expect(handle.negotiatedCapabilities?.sameTurnSteer.supported).toBe(true);
    const observed: boolean[] = [];
    const unsubscribe = handle.onCapabilitiesChange?.((caps) => observed.push(caps.sameTurnSteer.supported));

    currentCapabilities = {
      ...ENGINE_CAPABILITIES,
      sameTurnSteer: { supported: false, reason: 'sdk-missing' },
    } as unknown as NonNullable<AgentSessionHandle['negotiatedCapabilities']>;
    for (const listener of listeners) listener(currentCapabilities);

    await vi.waitFor(() => {
      expect(handle.negotiatedCapabilities?.sameTurnSteer.supported).toBe(false);
    });
    expect(observed).toEqual([false]);
    unsubscribe?.();

    await handle.close({ reason: 'navigation' });
    expect(listeners.size).toBe(0);
    host.dispose();
  });

  it.each([
    { label: 'native additionalDirectories negotiated', recycle: true },
    { label: 'no native additionalDirectories', recycle: false },
  ])('propagates requiresRuntimeRecycleForExtraDirs ($label) across remote ACP host and controller', async ({ recycle }) => {
    const hostExtraDirs: string[][] = [];
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true,
      startHosted: async (input) => fakeHostedAgent(input),
      pluginEngines: {
        isOffered: (providerId) => providerId === ENGINE,
        start: async (input) => {
          await connectStartupTools(input.tunnel);
          return {
            ...fakeHostedAgent({ ...input, kind: 'pi' }),
            agentKind: 'acp' as const,
            negotiatedCapabilities: {
              ...ENGINE_CAPABILITIES,
              extraDirs: recycle ? { supported: true } : { supported: false, reason: 'not-implemented' },
            } as unknown as AgentSessionHandle['negotiatedCapabilities'],
            setExtraDirs: async (dirs: string[]) => {
              hostExtraDirs.push([...dirs]);
            },
            requiresRuntimeRecycleForExtraDirs: () => recycle,
          };
        },
      },
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot: hostRoot,
    });
    const handle = await start(host);
    expect(handle.requiresRuntimeRecycleForExtraDirs?.()).toBe(recycle);
    const refDir = path.join(root, 'ref-dir');
    fs.mkdirSync(refDir, { recursive: true });
    await handle.setExtraDirs?.([refDir], null);
    expect(hostExtraDirs).toHaveLength(1);

    await handle.close({ reason: 'navigation' });
    host.dispose();
  });

  it('omits stale provider-group assignment and switch flags when opening a remote plugin engine, while keeping them for built-in engines', async () => {
    const { host, started } = createPluginEngineHost();
    const openPayloads: Array<{ agentKind?: string; groupAssigned?: boolean; acceptsGroupSwitch?: boolean; groupSwitchToken?: string }> = [];
    let verified = false;
    const starter = createDeviceAgentStarter({
      remoteInvoke: async (_deviceId, _channel, args) => {
        const req = JSON.parse(JSON.stringify(args[0])) as {
          op?: string;
          agentKind?: string;
          payload?: { json?: { groupAssigned?: boolean; acceptsGroupSwitch?: boolean; groupSwitchToken?: string } };
        };
        if (req.op === 'open') {
          openPayloads.push({
            agentKind: req.agentKind,
            groupAssigned: req.payload?.json?.groupAssigned,
            acceptsGroupSwitch: req.payload?.json?.acceptsGroupSwitch,
            groupSwitchToken: req.payload?.json?.groupSwitchToken,
          });
        }
        try {
          const result = await host.handle(CONTROLLER, req);
          return { ok: true, result: JSON.parse(JSON.stringify(result ?? null)) };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return { ok: false, error: { code: 'IPC_ERROR', message } };
        }
      },
      rgPath: () => RG,
      codexPath: () => 'fixture-never-spawned',
      mcpProviders: () => [],
      prepareMcpBridge: async () => ({
        mcpBridge: { servers: [] },
        disposeSessionCtx: async () => {},
        closeSessionInstance: () => {},
      }) as never,
      makerMemory: () => undefined,
      captureKnownFileBefore: async () => undefined,
      noteOpaqueTurnChange() {},
      isGroupAssigned: () => true,
      isPluginGroupAssigned: async (id, device, provider) => verified && id === 'verified-plugin-task' && device === 'studio-mac' && provider === ENGINE,
      groupSwitch: { takeForOpen: () => 'stale-group-switch-token', offer: vi.fn() },
      logger: historyLogger,
    });

    const acpHandle = await starter({
      agentKind: 'acp',
      deviceId: 'studio-mac',
      options: {
        sessionId: 'stale-group-plugin-task',
        workingDir: project,
        model: 'default',
        providerId: ENGINE,
        permissionMode: 'default',
      },
    });
    expect(acpHandle.agentKind).toBe('acp');
    expect(started).toHaveLength(1);
    expect(openPayloads[0]).toEqual({
      agentKind: 'acp',
      groupAssigned: undefined,
      acceptsGroupSwitch: undefined,
      groupSwitchToken: undefined,
    });
    await acpHandle.close({ reason: 'navigation' });

    const builtinHandle = await starter({
      agentKind: 'pi',
      deviceId: 'studio-mac',
      options: {
        sessionId: 'still-group-builtin-task',
        workingDir: project,
        model: 'm',
        permissionMode: 'default',
      },
    });
    expect(openPayloads[1]).toEqual({
      agentKind: 'pi',
      groupAssigned: true,
      acceptsGroupSwitch: true,
      groupSwitchToken: 'stale-group-switch-token',
    });
    await builtinHandle.close({ reason: 'navigation' });
    verified = true;
    const grouped = await starter({ agentKind: 'acp', deviceId: 'studio-mac',
      options: { sessionId: 'verified-plugin-task', workingDir: project, model: 'default', providerId: ENGINE, permissionMode: 'default' } });
    expect(openPayloads[2]).toEqual({ agentKind: 'acp', groupAssigned: true, acceptsGroupSwitch: undefined, groupSwitchToken: undefined });
    await grouped.close({ reason: 'navigation' });
    host.dispose();
  });

  it.each([
    ['the engine is not opened for remote use', { offered: () => false }, /REMOTE_AGENT_PROVIDER_NOT_ALLOWED/],
    ['the other computer cannot run plugin engines for others', { supported: false }, /REMOTE_AGENT_PEER_TOO_OLD/],
  ])('starts nothing when %s', async (_name, options, error) => {
    const { host, started } = createPluginEngineHost(options);
    if ('supported' in options && options.supported === false) {
      expect(await host.handle(CONTROLLER, { op: 'caps' })).not.toHaveProperty('pluginEngineGroupAssigned');
    }
    await expect(start(host)).rejects.toThrow(error);
    expect(started).toHaveLength(0);
    expect(hostInputs).toHaveLength(0);
    expect(host.runCount()).toBe(0);
    host.dispose();
  });

  it('is neither declared nor opened for a shared user when guest plugin engines are not wired', async () => {
    const { host, started } = createPluginEngineHost({ guest: true });
    const caps = await host.handle(CONTROLLER, { op: 'caps' }) as { pluginEngines?: boolean };
    expect(caps.pluginEngines).toBeUndefined();
    await expect(host.handle(CONTROLLER, { op: 'open', runId: randomUUID(), agentKind: 'acp', payload: { json: {} } }))
      .rejects.toThrow(/REMOTE_AGENT_UNSUPPORTED/);
    expect(started).toHaveLength(0);
    host.dispose();
  });

  it('runs a shared plugin engine for an invited friend with guestWorkspace, model-access revalidation, and turn usage accounting', async () => {
    let offered = true;
    const allowedModels = new Set(['deepseek-v4']);
    const started: PluginEngineHostedStartInput[] = [];
    const guestUsages: Array<Record<string, unknown>> = [];
    let forceHandshakeModel: string | null = null;
    let closedForcedHandle = false;
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true,
      startHosted: async (input) => {
        hostInputs.push(input);
        return fakeHostedAgent(input);
      },
      pluginEngines: {
        canUse: () => true,
        isOffered: (providerId, _c, model) =>
          providerId === ENGINE && offered && (model === undefined || allowedModels.has(model)),
        start: async (input) => {
          started.push(input);
          await connectStartupTools(input.tunnel);
          const base = fakeHostedAgent({ ...input, kind: 'pi' });
          const forced = forceHandshakeModel;
          return {
            ...base,
            ...(forced ? {
              model: forced,
              close: async () => {
                closedForcedHandle = true;
                await base.close();
              },
            } : {}),
            agentKind: 'acp' as const,
            negotiatedCapabilities: ENGINE_CAPABILITIES as unknown as AgentSessionHandle['negotiatedCapabilities'],
          };
        },
      },
      controllerTrust: () => 'guest',
      providerAccess: {
        resolve: vi.fn(async () => { throw new Error('plugin engine must not call built-in providerAccess.resolve'); }),
        isAllowed: vi.fn(() => { throw new Error('plugin engine must not call built-in providerAccess.isAllowed'); }),
      },
      groupRelay: {
        plan: vi.fn(async () => { throw new Error('plugin engine must not call built-in groupRelay.plan'); }),
        trackRun: vi.fn(() => ({ setRunning: () => {}, release: () => {} })),
        connect: vi.fn(() => { throw new Error('plugin engine must not connect groupRelay'); }),
        noteStartFailure: vi.fn(() => false),
        noteRunFailure: vi.fn(),
        forget: vi.fn(async () => {}),
      },
      directGuestExecution: {
        ownerScope: () => 'owner',
        locate: async () => null,
        allocate: async () => null,
        status: () => {},
        release: async () => {},
        switch: async () => ({}),
        switched: async () => false,
        sessionAllowed: () => true,
        sessionDelegated: () => false,
        usage: async () => {},
        delegate: async () => true,
        forget: () => true,
      },
      recordGuestUsage: (controller, record) => { guestUsages.push({ controller, ...record }); },
      isControllerAuthorized: () => authorized,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot: hostRoot,
    });

    const caps = await host.handle(CONTROLLER, { op: 'caps' }) as { pluginEngines?: boolean };
    expect(caps.pluginEngines).toBe(true);

    await expect(startRemoteAgentSession('acp', {
      sessionId: 'guest-disallowed', workingDir: project, model: 'secret-model', providerId: ENGINE, permissionMode: 'default',
    }, makeDeps(host))).rejects.toThrow(/REMOTE_AGENT_PROVIDER_NOT_ALLOWED/);
    expect(started).toHaveLength(0);

    forceHandshakeModel = 'unapproved-default';
    await expect(startRemoteAgentSession('acp', {
      sessionId: 'guest-fallback-blocked', workingDir: project, model: 'deepseek-v4', providerId: ENGINE, permissionMode: 'default',
    }, makeDeps(host))).rejects.toThrow(/REMOTE_AGENT_PROVIDER_NOT_ALLOWED/);
    expect(started).toHaveLength(1);
    expect(closedForcedHandle).toBe(true);
    forceHandshakeModel = null;

    const handle = await startRemoteAgentSession('acp', {
      sessionId: 'guest-plugin-task', workingDir: project, model: 'deepseek-v4', providerId: ENGINE, permissionMode: 'default',
      botRuntimeProfile: teammateProfile(false),
    }, makeDeps(host));
    expect(started).toHaveLength(2);
    expect(started[1].guest).toBe(true);
    expect(hostedStartOptions(started[1]).deviceHosted?.acpSkillsAllowed).toBeUndefined();
    expect(hostInputs).toHaveLength(0);

    handle.setInteractionResolver(async (): Promise<InteractionDecision> => ({ kind: 'permission', behavior: 'allow' }));
    const reader = (async () => {
      for await (const event of handle.events()) {
        if (event.type === 'done') break;
      }
    })();
    await handle.send({ type: 'user', content: [{ type: 'text', text: 'hi' }] }, { messageUuid: 'gp1' });
    await reader;
    expect(guestUsages).toEqual([expect.objectContaining({
      controller: CONTROLLER,
      kind: 'acp',
      providerId: ENGINE,
      samples: [expect.objectContaining({ model: 'deepseek-v4', turns: 1 })],
    })]);

    await expect(handle.setModel!('secret-model')).rejects.toThrow(/REMOTE_AGENT_PROVIDER_NOT_ALLOWED/);

    allowedModels.clear();
    host.revalidateModelAccess();
    await expect(handle.send({ type: 'user', content: [{ type: 'text', text: 'again' }] }, { messageUuid: 'gp2' }))
      .rejects.toThrow();

    offered = false;
    await handle.close({ reason: 'navigation' });
    host.dispose();
  });

  it.each(['available', 'acp-auth-required', 'no-spare', 'old-controller'] as const)(
    'hands off a shared plugin engine task to a fresh session when its bound account is unavailable: %s',
    async (mode) => {
      let accountRemoved = false;
      let reclaimRunId: string | null = null;
      const started: PluginEngineHostedStartInput[] = [];
      const openPayloads: Array<{ groupAssigned?: boolean; acceptsGroupSwitch?: boolean; groupSwitchToken?: string; resumeSessionId?: string }> = [];
      const probe = vi.fn(async () => mode !== 'no-spare');
      const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
        isAgentAvailable: () => true,
        controllerTrust: () => 'guest',
        startHosted: async (input) => {
          hostInputs.push(input);
          return fakeHostedAgent(input);
        },
        pluginEngines: {
          canUse: () => true,
          isOffered: (providerId) => providerId === ENGINE,
          start: async (input) => {
            started.push(input);
            if (accountRemoved && input.options.resumeSessionId) {
              throw new AgentStartupStoppedError(
                mode === 'acp-auth-required'
                  ? new AcpAuthRequiredError([])
                  : new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable'),
              );
            }
            await connectStartupTools(input.tunnel);
            const nativeId = input.options.resumeSessionId ?? `acp-native-${started.length}`;
            const events = queue();
            const base = fakeHostedAgent({ ...input, kind: 'pi' });
            return {
              ...base,
              id: nativeId,
              agentKind: 'acp' as const,
              negotiatedCapabilities: ENGINE_CAPABILITIES as unknown as AgentSessionHandle['negotiatedCapabilities'],
              events: () => events,
              send: async () => {
                events.push({ type: 'done', data: {} });
              },
              close: async () => {
                events.end();
              },
            };
          },
        },
        canSwitchLocalAccount: probe,
        isControllerAuthorized: () => true,
        captureOwner: () => 'owner',
        isOwnerCurrent: () => true,
        runsRoot: hostRoot,
      });

      const guestSwitch = createProviderGroupGuestSwitch(() => Date.now());
      let lastOpenedRunId: string | null = null;
      const starter = createDeviceAgentStarter({
        remoteInvoke: async (_deviceId, _channel, args) => {
          const req = JSON.parse(JSON.stringify(args[0])) as {
            op?: string;
            runId?: string;
            runs?: Array<{ runId: string; cursor: number }>;
            payload?: { json?: { groupAssigned?: boolean; acceptsGroupSwitch?: boolean; groupSwitchToken?: string; options?: { resumeSessionId?: string } } };
          };
          if (req.op === 'open') {
            lastOpenedRunId = req.runId ?? null;
            openPayloads.push({
              groupAssigned: req.payload?.json?.groupAssigned,
              acceptsGroupSwitch: req.payload?.json?.acceptsGroupSwitch,
              groupSwitchToken: req.payload?.json?.groupSwitchToken,
              resumeSessionId: req.payload?.json?.options?.resumeSessionId,
            });
          }
          try {
            const result = await host.handle(CONTROLLER, req);
            const cloned = JSON.parse(JSON.stringify(result ?? null));
            if (req.op === 'poll' && reclaimRunId && cloned && Array.isArray(cloned.runs)) {
              for (const entry of cloned.runs as Array<{ runId?: string; cursor?: number; data?: string; done?: boolean }>) {
                if (entry.runId === reclaimRunId && entry.done && typeof entry.data === 'string') {
                  const oldBuf = Buffer.from(entry.data, 'base64');
                  const patched = oldBuf.toString('utf8').replace(
                    /\{"t":"closed"[^\n]*\}/,
                    JSON.stringify({ t: 'closed', reason: 'ended', idleReclaimed: true }),
                  );
                  const newBuf = Buffer.from(patched, 'utf8');
                  entry.data = newBuf.toString('base64');
                  if (typeof entry.cursor === 'number') entry.cursor += newBuf.length - oldBuf.length;
                  reclaimRunId = null;
                }
              }
            }
            return { ok: true, result: cloned };
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return { ok: false, error: { code: 'IPC_ERROR', message } };
          }
        },
        rgPath: () => RG,
        codexPath: () => 'fixture-never-spawned',
        mcpProviders: () => [],
        prepareMcpBridge: async () => ({
          mcpBridge: { servers: [] },
          disposeSessionCtx: async () => {},
          closeSessionInstance: () => {},
        }) as never,
        makerMemory: () => undefined,
        captureKnownFileBefore: async () => undefined,
        noteOpaqueTurnChange() {},
        isGroupAssigned: () => true,
        ...(mode === 'old-controller' ? {} : { groupSwitch: guestSwitch }),
        logger: historyLogger,
      });

      const sessionId = `shared-plugin-recovery-${mode}`;
      const shareDevice = 'share:s-plugin-agy';
      try {
        const first = await starter({
          agentKind: 'acp',
          deviceId: shareDevice,
          options: {
            sessionId,
            workingDir: project,
            model: 'deepseek-v4',
            providerId: ENGINE,
            permissionMode: 'default',
          },
        });
        const oldNativeId = first.id;
        expect(openPayloads[0]).toEqual({
          groupAssigned: undefined,
          acceptsGroupSwitch: mode === 'old-controller' ? undefined : true,
          groupSwitchToken: undefined,
          resumeSessionId: undefined,
        });
        await first.close({ reason: 'navigation' });

        accountRemoved = true;
        await expect(starter({
          agentKind: 'acp',
          deviceId: shareDevice,
          options: {
            sessionId,
            workingDir: project,
            model: 'deepseek-v4',
            providerId: ENGINE,
            permissionMode: 'default',
            resumeSessionId: oldNativeId,
          },
        })).rejects.toThrow(mode === 'acp-auth-required' ? /sign in/i : /SUBSCRIPTION_ACCOUNT_UNAVAILABLE/);

        if (mode === 'old-controller') {
          expect(probe).not.toHaveBeenCalled();
          expect(guestSwitch.hasOffer(sessionId)).toBe(false);
          return;
        }
        expect(probe).toHaveBeenCalledTimes(1);
        expect(probe).toHaveBeenCalledWith({
          providerId: ENGINE,
          hostSessionId: expect.any(String),
          model: 'deepseek-v4',
          nativeSessionId: oldNativeId,
        });
        const canRecover = mode === 'available' || mode === 'acp-auth-required';
        expect(guestSwitch.hasOffer(sessionId)).toBe(canRecover);
        if (!canRecover) return;

        expect(guestSwitch.claim(sessionId)).toBe(true);
        let savedSdkId: string | null = oldNativeId;
        const relocated = await relocateForFreshStart({
          getSessionRow: async () => ({
            id: sessionId,
            agentKind: 'acp',
            model: 'deepseek-v4',
            providerId: ENGINE,
            status: 'active',
            remoteHostId: null,
            orcaRole: null,
            sdkSessionId: savedSdkId,
            agentDeviceId: shareDevice,
          }),
          listMessagesForHandoff: async () => [{ role: 'user', content: 'earlier question', createdAt: 1 }],
          applyAgentSwitchToDb: async (_id, patch) => { savedSdkId = patch.sdkSessionId ?? null; },
          applyResumeFallbackAtomically: async () => {},
          setSessionProvider: () => {},
          insertBoundaryMessage: async () => 'b-1',
          setPendingHandoff: () => {},
          describePluginEngine: () => 'Antigravity',
          log: historyLogger,
        }, {
          sessionId,
          agentDeviceId: shareDevice,
          providerId: ENGINE,
          sharedRelocation: true,
        });
        expect(relocated.nativeId).toBeNull();
        expect(savedSdkId).toBeNull();

        const fresh = await starter({
          agentKind: 'acp',
          deviceId: shareDevice,
          options: {
            sessionId,
            workingDir: project,
            model: 'deepseek-v4',
            providerId: ENGINE,
            permissionMode: 'default',
          },
        });
        expect(fresh.id).not.toBe(oldNativeId);
        expect(openPayloads[2]).toMatchObject({
          groupAssigned: undefined,
          acceptsGroupSwitch: true,
          resumeSessionId: undefined,
        });
        expect(openPayloads[2]?.groupSwitchToken).toBeTruthy();
        await fresh.close({ reason: 'navigation' });

        await expect(starter({
          agentKind: 'acp',
          deviceId: shareDevice,
          options: {
            sessionId,
            workingDir: project,
            model: 'deepseek-v4',
            providerId: ENGINE,
            permissionMode: 'default',
            resumeSessionId: oldNativeId,
          },
        })).rejects.toThrow(mode === 'acp-auth-required' ? /sign in/i : /SUBSCRIPTION_ACCOUNT_UNAVAILABLE/);
        expect(guestSwitch.hasOffer(sessionId)).toBe(false);
        expect(probe).toHaveBeenCalledTimes(1);

        if (mode === 'available') {
          const live = await starter({
            agentKind: 'acp',
            deviceId: shareDevice,
            options: {
              sessionId,
              workingDir: project,
              model: 'deepseek-v4',
              providerId: ENGINE,
              permissionMode: 'default',
            },
          });
          const liveRunId = lastOpenedRunId;
          const turnDone = (async () => {
            for await (const event of live.events()) {
              if (event.type === 'done') return;
            }
          })();
          await live.send({ type: 'user', content: 'turn on replacement account' });
          await turnDone;

          reclaimRunId = liveRunId;
          await host.handle(CONTROLLER, { op: 'close', runId: liveRunId!, mode: 'close', reason: 'navigation' });
          await vi.waitFor(() => expect(live.hasReclaimedSharedRun?.()).toBe(true), { timeout: 5_000, interval: 10 });

          let reconnectError: unknown;
          try {
            await withSharedReconnectOfferCapture(sessionId, () =>
              live.send({ type: 'user', content: 'reconnect after idle reclaim' }),
            );
          } catch (error) {
            reconnectError = error;
          }
          expect(reconnectError).toBeInstanceOf(Error);
          expect((reconnectError as Error).message).toContain('SUBSCRIPTION_ACCOUNT_UNAVAILABLE');
          expect(probe).toHaveBeenCalledTimes(2);
          expect(guestSwitch.hasOffer(sessionId)).toBe(false);
          const takeOffer = takeStoppedSharedReconnectOffer(reconnectError);
          expect(takeOffer).toBeTypeOf('function');
          takeOffer!();
          expect(guestSwitch.hasOffer(sessionId)).toBe(true);
          await live.close({ reason: 'navigation' });
        }
      } finally {
        host.dispose();
      }
    },
  );

  it.each(['stream-auth', 'send-unavailable', 'stream-quota'] as const)(
    'delivers a handoff switch offer for a live shared plugin engine on %s failure',
    async (mode) => {
      const probe = vi.fn(async () => true);
      const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
        isAgentAvailable: () => true,
        controllerTrust: () => 'guest',
        startHosted: async (input) => {
          hostInputs.push(input);
          return fakeHostedAgent(input);
        },
        pluginEngines: {
          canUse: () => true,
          isOffered: (providerId) => providerId === ENGINE,
          start: async (input) => {
            if (mode === 'stream-quota' && input.options.resumeSessionId) {
              throw new AgentStartupStoppedError(new Error('[SUBSCRIPTION_ACCOUNT_LIMITED] The account has reached its usage limit'));
            }
            await connectStartupTools(input.tunnel);
            const events = queue();
            const base = fakeHostedAgent({ ...input, kind: 'pi' });
            return {
              ...base,
              id: 'acp-live-native-1',
              agentKind: 'acp' as const,
              negotiatedCapabilities: ENGINE_CAPABILITIES as unknown as AgentSessionHandle['negotiatedCapabilities'],
              events: () => events,
              send: async () => {
                if (mode === 'send-unavailable') {
                  throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable');
                }
                if (mode === 'stream-quota') {
                  events.push({ type: 'error', data: { isTerminal: true, reason: 'usage_limit_reached', message: 'usage_limit_reached' } });
                  return;
                }
                events.push({
                  type: 'error',
                  data: { isTerminal: true, reason: 'acp-auth-required', message: 'The agent needs you to sign in before it can start a session' },
                });
              },
              close: async () => {
                events.end();
              },
            };
          },
        },
        canSwitchLocalAccount: probe,
        isControllerAuthorized: () => true,
        captureOwner: () => 'owner',
        isOwnerCurrent: () => true,
        runsRoot: hostRoot,
      });

      const guestSwitch = createProviderGroupGuestSwitch(() => Date.now());
      const starter = createDeviceAgentStarter({
        remoteInvoke: async (_deviceId, _channel, args) => {
          const req = JSON.parse(JSON.stringify(args[0]));
          try {
            const result = await host.handle(CONTROLLER, req);
            return { ok: true, result: JSON.parse(JSON.stringify(result ?? null)) };
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return { ok: false, error: { code: 'IPC_ERROR', message } };
          }
        },
        rgPath: () => RG,
        codexPath: () => 'fixture-never-spawned',
        mcpProviders: () => [],
        prepareMcpBridge: async () => ({
          mcpBridge: { servers: [] },
          disposeSessionCtx: async () => {},
          closeSessionInstance: () => {},
        }) as never,
        makerMemory: () => undefined,
        captureKnownFileBefore: async () => undefined,
        noteOpaqueTurnChange() {},
        isGroupAssigned: () => true,
        groupSwitch: guestSwitch,
        logger: historyLogger,
      });

      const sessionId = `shared-plugin-live-${mode}`;
      try {
        const live = await starter({
          agentKind: 'acp',
          deviceId: 'share:s-plugin-agy',
          options: {
            sessionId,
            workingDir: project,
            model: 'deepseek-v4',
            providerId: ENGINE,
            permissionMode: 'default',
          },
        });
        const terminalError = (async () => {
          for await (const event of live.events()) {
            if (event.type === 'error') return event;
          }
          return null;
        })();

        if (mode === 'send-unavailable') {
          await expect(live.send({ type: 'user', content: 'send after live account removal' }))
            .rejects.toThrow(/SUBSCRIPTION_ACCOUNT_UNAVAILABLE/);
        } else {
          await live.send({ type: 'user', content: 'turn hitting auth error' });
        }

        const errEvent = await terminalError;
        expect(errEvent?.type).toBe('error');
        expect(probe).toHaveBeenCalledTimes(1);
        expect(probe).toHaveBeenCalledWith({
          providerId: ENGINE,
          hostSessionId: expect.any(String),
          model: 'deepseek-v4',
          nativeSessionId: 'acp-live-native-1',
        });
        expect(guestSwitch.hasOffer(sessionId)).toBe(true);
        await live.close({ reason: 'navigation' });
        if (mode === 'stream-quota') {
          expect(guestSwitch.claim(sessionId)).toBe(true);
          const original = guestSwitch.takeForOpen(sessionId);
          expect(original).toBeTruthy();
          guestSwitch.release(sessionId);
          const resume = (resumeSessionId: string) => starter({
            agentKind: 'acp',
            deviceId: 'share:s-plugin-agy',
            options: { sessionId, workingDir: project, model: 'deepseek-v4', providerId: ENGINE, permissionMode: 'default', resumeSessionId },
          });
          await expect(resume('unrelated-native')).rejects.toThrow(/REMOTE_AGENT_INVALID/);
          expect(guestSwitch.hasOffer(sessionId)).toBe(false);
          await expect(resume('acp-live-native-1')).rejects.toThrow(/SUBSCRIPTION_ACCOUNT_LIMITED/);
          expect(guestSwitch.claim(sessionId)).toBe(true);
          expect(guestSwitch.takeForOpen(sessionId)).toBe(original);
          guestSwitch.release(sessionId);
          await expect(resume('acp-live-native-1')).rejects.toThrow(/SUBSCRIPTION_ACCOUNT_LIMITED/);
          expect(guestSwitch.hasOffer(sessionId)).toBe(false);
          expect(probe).toHaveBeenCalledTimes(2);
        }
      } finally {
        host.dispose();
      }
    },
  );

  it('captures liveQuotaRejection and suppresses synthetic pre-dispatch error when a live shared send hits SUBSCRIPTION_ACCOUNT_UNAVAILABLE', async () => {
    const probe = vi.fn(async () => true);
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true,
      controllerTrust: () => 'guest',
      startHosted: async (input) => {
        hostInputs.push(input);
        return fakeHostedAgent(input);
      },
      pluginEngines: {
        canUse: () => true,
        isOffered: (providerId) => providerId === ENGINE,
        start: async (input) => {
          await connectStartupTools(input.tunnel);
          const events = queue();
          const base = fakeHostedAgent({ ...input, kind: 'pi' });
          return {
            ...base,
            id: 'acp-live-paused-1',
            agentKind: 'acp' as const,
            negotiatedCapabilities: ENGINE_CAPABILITIES as unknown as AgentSessionHandle['negotiatedCapabilities'],
            events: () => events,
            send: async () => {
              throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is disabled; retry to switch accounts');
            },
            close: async () => {
              events.end();
            },
          };
        },
      },
      canSwitchLocalAccount: probe,
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot: hostRoot,
    });

    const guestSwitch = createProviderGroupGuestSwitch(() => Date.now());
    const starter = createDeviceAgentStarter({
      remoteInvoke: async (_deviceId, _channel, args, opts) => {
        opts?.beforeDispatch?.();
        const req = JSON.parse(JSON.stringify(args[0]));
        try {
          const result = await host.handle(CONTROLLER, req);
          return { ok: true, result: JSON.parse(JSON.stringify(result ?? null)) };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return { ok: false, error: { code: 'IPC_ERROR', message } };
        }
      },
      rgPath: () => RG,
      codexPath: () => 'fixture-never-spawned',
      mcpProviders: () => [],
      prepareMcpBridge: async () => ({
        mcpBridge: { servers: [] },
        disposeSessionCtx: async () => {},
        closeSessionInstance: () => {},
      }) as never,
      makerMemory: () => undefined,
      captureKnownFileBefore: async () => undefined,
      noteOpaqueTurnChange() {},
      isGroupAssigned: () => true,
      groupSwitch: guestSwitch,
      logger: historyLogger,
    });

    const sessionId = 'shared-live-unavailable-capture';
    try {
      const live = await starter({
        agentKind: 'acp',
        deviceId: 'share:s-plugin-agy',
        options: {
          sessionId,
          workingDir: project,
          model: 'deepseek-v4',
          providerId: ENGINE,
          permissionMode: 'default',
        },
      });
      const observedErrors: AgentEvent[] = [];
      const drain = (async () => {
        for await (const event of live.events()) {
          if (event.type === 'error') observedErrors.push(event);
        }
      })();
      const evidence: SharedReconnectSendEvidence = {
        handedToTransport: false,
        captureLiveQuota: 'initial',
      };
      await expect(withSharedReconnectOfferCapture(sessionId, () =>
        live.send({ type: 'user', content: 'retry after account paused' }), evidence))
        .rejects.toThrow(/SUBSCRIPTION_ACCOUNT_UNAVAILABLE/);
      expect(evidence.liveQuotaRejection).toBeDefined();
      expect(guestSwitch.hasOffer(sessionId)).toBe(true);
      await live.close({ reason: 'navigation' });
      await drain;
      expect(observedErrors).toHaveLength(0);
    } finally {
      host.dispose();
    }
  });

  it('captures stopped reconnect switch offer on SUBSCRIPTION_ACCOUNT_UNAVAILABLE for a builtin shared engine after idle reclaim', async () => {
    let startCount = 0;
    let lastOpenedRunId: string | undefined;
    let reclaimRunId: string | undefined;
    const probe = vi.fn(async () => true);
    const emptyDirectory = createProviderGroupDirectory({
      listLocalProviders: async () => [],
      localDeviceName: () => 'Host',
      listDevices: async () => [],
      readDeviceProviders: async () => [],
      listReceivedShares: () => [],
      isMobilePlatform: () => false,
      now: () => Date.now(),
    });
    const emptyRouter = createProviderGroupRouter({
      directory: emptyDirectory,
      readGroup: () => null,
      listBindings: () => ({}),
      isTurnRunning: () => false,
      now: () => Date.now(),
    });
    const hostGroupRelay = createProviderGroupGuestRelay({ readLocalReservePercent: () => 0, 
      readGroup: () => null,
      scope: () => ({ router: emptyRouter, externalLoad: createProviderGroupExternalLoad({ now: Date.now }), isCurrent: () => true }),
      connect: () => { throw new Error('Fixture has no remote member'); },
      now: Date.now,
      log: { warn() {} },
    });
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true,
      controllerTrust: () => 'guest',
      startHosted: async (input) => {
        hostInputs.push(input);
        startCount += 1;
        if (startCount === 2) {
          throw new AgentStartupStoppedError(Object.assign(
            new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is disabled; retry to switch accounts'),
            { code: 'SUBSCRIPTION_ACCOUNT_UNAVAILABLE' },
          ));
        }
        const handle = fakeHostedAgent(input);
        return { ...handle, id: `claude-native-${startCount}` };
      },
      canSwitchLocalAccount: probe,
      groupRelay: hostGroupRelay,
      providerAccess: { resolve: async () => 'claude-subscription', isAllowed: () => true },
      bindGuestProviderRoute: async () => ({ providerId: 'claude-subscription', routeToken: 'fixture', modelIds: ['claude-sonnet-4-5'], release() {} }),
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot: hostRoot,
    });

    const guestSwitch = createProviderGroupGuestSwitch(() => Date.now());
    const starter = createDeviceAgentStarter({
      remoteInvoke: async (_deviceId, _channel, args, opts) => {
        opts?.beforeDispatch?.();
        const req = JSON.parse(JSON.stringify(args[0])) as {
          op?: string;
          runId?: string;
          runs?: Array<{ runId: string; cursor: number }>;
        };
        if (req.op === 'open') lastOpenedRunId = req.runId;
        try {
          const result = await host.handle(CONTROLLER, req);
          const cloned = JSON.parse(JSON.stringify(result ?? null));
          if (req.op === 'poll' && reclaimRunId && cloned && Array.isArray(cloned.runs)) {
            for (const entry of cloned.runs as Array<{ runId?: string; cursor?: number; data?: string; done?: boolean }>) {
              if (entry.runId === reclaimRunId && entry.done && typeof entry.data === 'string') {
                const oldBuf = Buffer.from(entry.data, 'base64');
                const patched = oldBuf.toString('utf8').replace(
                  /\{"t":"closed"[^\n]*\}/,
                  JSON.stringify({ t: 'closed', reason: 'ended', idleReclaimed: true }),
                );
                const encodedBuf = Buffer.from(patched, 'utf8');
                entry.data = encodedBuf.toString('base64');
                if (typeof entry.cursor === 'number') entry.cursor += encodedBuf.length - oldBuf.length;
                reclaimRunId = undefined;
              }
            }
          }
          return { ok: true, result: cloned };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return { ok: false, error: { code: 'IPC_ERROR', message } };
        }
      },
      rgPath: () => RG,
      codexPath: () => 'fixture-never-spawned',
      mcpProviders: () => [],
      prepareMcpBridge: async () => ({
        mcpBridge: { servers: [] },
        disposeSessionCtx: async () => {},
        closeSessionInstance: () => {},
      }) as never,
      makerMemory: () => undefined,
      captureKnownFileBefore: async () => undefined,
      noteOpaqueTurnChange() {},
      isGroupAssigned: () => false,
      groupSwitch: guestSwitch,
      logger: historyLogger,
    });

    const sessionId = 'shared-builtin-idle-unavailable';
    try {
      const live = await starter({
        agentKind: 'claude-code',
        deviceId: 'share:s-builtin-paused',
        options: {
          sessionId,
          workingDir: project,
          model: 'claude-sonnet-4-5',
          providerId: 'claude-subscription',
          permissionMode: 'default',
        },
      });
      const turnDone = (async () => {
        for await (const event of live.events()) {
          if (event.type === 'done') return;
        }
      })();
      await live.send({ type: 'user', content: 'first turn on account A' });
      await turnDone;

      reclaimRunId = lastOpenedRunId;
      await host.handle(CONTROLLER, { op: 'close', runId: lastOpenedRunId!, mode: 'close', reason: 'navigation' });
      await vi.waitFor(() => expect(live.hasReclaimedSharedRun?.()).toBe(true), { timeout: 5_000, interval: 10 });

      let reconnectError: unknown;
      try {
        await withSharedReconnectOfferCapture(sessionId, () =>
          live.send({ type: 'user', content: 'retry after idle reclaim and pause' }),
        );
      } catch (error) {
        reconnectError = error;
      }
      expect(reconnectError).toBeInstanceOf(Error);
      expect((reconnectError as Error).message).toContain('SUBSCRIPTION_ACCOUNT_UNAVAILABLE');
      expect(probe).toHaveBeenCalledTimes(1);
      expect(guestSwitch.hasOffer(sessionId)).toBe(false);
      const takeOffer = takeStoppedSharedReconnectOffer(reconnectError);
      expect(takeOffer).toBeTypeOf('function');
      takeOffer!();
      expect(guestSwitch.hasOffer(sessionId)).toBe(true);
      await live.close({ reason: 'navigation' });
    } finally {
      host.dispose();
    }
  });

  it.each(['pre-offered', 'probe-fallback'] as const)(
    'switches a live shared session to a replacement account via bootstrapSession on SUBSCRIPTION_ACCOUNT_UNAVAILABLE (%s)',
    async (mode) => {
      const sessionId = `shared-live-bootstrap-switch-${mode}`;
      const shareDevice = 'share:s-live-paused-bootstrap';
      const agentKind = mode === 'pre-offered' ? 'acp' : 'codex';
      const providerId = mode === 'pre-offered' ? ENGINE : 'openai-subscription';
      const model = mode === 'pre-offered' ? 'deepseek-v4' : 'gpt-5.4';
      const openPayloads: Array<{ resumeSessionId?: string; groupSwitchToken?: string }> = [];
      let accountSwitchCount = 0;
      let sentOnReplacement = 0;
      let probeCalls = 0;
      const probe = vi.fn(async () => {
        probeCalls += 1;
        return mode === 'probe-fallback' ? probeCalls >= 2 : true;
      });
      historyInvoke.mockResolvedValue({ ok: true, result: null });

      const hostDirectory = createProviderGroupDirectory({
        listLocalProviders: async () => [],
        localDeviceName: () => 'Host',
        listDevices: async () => [],
        readDeviceProviders: async () => [],
        listReceivedShares: () => [],
        isMobilePlatform: () => false,
        now: () => Date.now(),
      });
      const hostRouter = createProviderGroupRouter({
        directory: hostDirectory,
        readGroup: () => null,
        listBindings: () => ({}),
        isTurnRunning: () => false,
        now: () => Date.now(),
      });
      const hostGroupRelay = createProviderGroupGuestRelay({ readLocalReservePercent: () => 0, 
        readGroup: () => null,
        scope: () => ({ router: hostRouter, externalLoad: createProviderGroupExternalLoad({ now: Date.now }), isCurrent: () => true }),
        connect: () => { throw new Error('Fixture has no remote member'); },
        now: Date.now,
        log: { warn() {} },
      });
      const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
        isAgentAvailable: () => true,
        controllerTrust: () => 'guest',
        groupRelay: hostGroupRelay,
        providerAccess: { resolve: async () => providerId, isAllowed: () => true },
        bindGuestProviderRoute: async () => ({ providerId, routeToken: 'fixture', modelIds: [model], release() {} }),
        startHosted: async (input) => {
          hostInputs.push(input);
          const isReplacement = openPayloads.at(-1)?.groupSwitchToken !== undefined;
          if (!isReplacement && input.options.resumeSessionId) {
            throw new AgentStartupStoppedError(Object.assign(
              new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is disabled; retry to switch accounts'),
              { code: 'SUBSCRIPTION_ACCOUNT_UNAVAILABLE' },
            ));
          }
          const events = queue();
          const base = fakeHostedAgent(input);
          const nativeId = isReplacement ? 'codex-native-account-b' : 'codex-native-account-a';
          return {
            ...base,
            id: nativeId,
            agentKind: 'codex' as const,
            events: () => events,
            send: async (msg) => {
              if (!isReplacement) {
                throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is disabled; retry to switch accounts');
              }
              sentOnReplacement += 1;
              events.push({ type: 'text', data: { text: `ok:${typeof msg.content === 'string' ? msg.content : ''}` } });
              events.push({ type: 'done', data: { text: 'ok' } });
            },
            close: async () => {
              events.end();
            },
          };
        },
        pluginEngines: {
          canUse: () => true,
          isOffered: (id) => id === ENGINE,
          start: async (input) => {
            await connectStartupTools(input.tunnel);
            const isReplacement = openPayloads.at(-1)?.groupSwitchToken !== undefined;
            const events = queue();
            const base = fakeHostedAgent({ ...input, kind: 'pi' });
            const nativeId = isReplacement ? 'acp-native-account-b' : 'acp-native-account-a';
            return {
              ...base,
              id: nativeId,
              agentKind: 'acp' as const,
              negotiatedCapabilities: ENGINE_CAPABILITIES as unknown as AgentSessionHandle['negotiatedCapabilities'],
              events: () => events,
              send: async (msg) => {
                if (!isReplacement) {
                  throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is disabled; retry to switch accounts');
                }
                sentOnReplacement += 1;
                events.push({ type: 'text', data: { text: `ok:${typeof msg.content === 'string' ? msg.content : ''}` } });
                events.push({ type: 'done', data: { text: 'ok' } });
              },
              close: async () => {
                events.end();
              },
            };
          },
        },
        canSwitchLocalAccount: probe,
        isControllerAuthorized: () => true,
        captureOwner: () => 'owner',
        isOwnerCurrent: () => true,
        runsRoot: hostRoot,
      });

      const guestSwitch = createProviderGroupGuestSwitch(() => Date.now());
      const starter = createDeviceAgentStarter({
        remoteInvoke: async (_deviceId, _channel, args, opts) => {
          opts?.beforeDispatch?.();
          const req = JSON.parse(JSON.stringify(args[0])) as {
            op?: string;
            payload?: { json?: { groupSwitchToken?: string; options?: { resumeSessionId?: string } } };
          };
          if (req.op === 'direct-locate') return { ok: true, result: null };
          if (req.op === 'open') {
            openPayloads.push({
              resumeSessionId: req.payload?.json?.options?.resumeSessionId,
              groupSwitchToken: req.payload?.json?.groupSwitchToken,
            });
          }
          try {
            const result = await host.handle(CONTROLLER, req);
            return { ok: true, result: JSON.parse(JSON.stringify(result ?? null)) };
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return { ok: false, error: { code: 'IPC_ERROR', message } };
          }
        },
        rgPath: () => RG,
        codexPath: () => 'fixture-never-spawned',
        mcpProviders: () => [],
        prepareMcpBridge: async () => ({
          mcpBridge: { servers: [] },
          disposeSessionCtx: async () => {},
          closeSessionInstance: () => {},
        }) as never,
        makerMemory: () => undefined,
        captureKnownFileBefore: async () => undefined,
        noteOpaqueTurnChange() {},
        isGroupAssigned: () => false,
        groupSwitch: guestSwitch,
        logger: historyLogger,
      });

      const row = {
        id: sessionId,
        status: 'active',
        sdkSessionId: null as string | null,
        clearedAt: null as number | null,
        agentDeviceId: shareDevice,
        providerId,
        agentKind,
        model,
      };
      let live: Session | undefined;
      const openSession = async (opts: CreateSessionOptions) => {
        const handle = await starter({
          agentKind,
          deviceId: shareDevice,
          options: {
            sessionId,
            workingDir: project,
            model,
            providerId,
            permissionMode: 'default',
            resumeSessionId: opts.resumeSessionId,
          },
        });
        row.sdkSessionId = handle.id;
        live = new Session({
          id: sessionId,
          agentKind,
          workDir: project,
          agentDeviceId: shareDevice,
          permissionMode: 'default',
          capabilities: {} as never,
          handle,
          logger: historyLogger,
        });
        return live;
      };

      const pending = createAgentHandoffPendingRegistry(async () => null);
      const controllerDirectory = createProviderGroupDirectory({
        listLocalProviders: async () => [],
        localDeviceName: () => 'Controller',
        listDevices: async () => [],
        readDeviceProviders: async () => [],
        listReceivedShares: () => [],
        isMobilePlatform: () => false,
        now: () => Date.now(),
      });
      const service = createProviderGroupService({
        directory: controllerDirectory,
        router: createProviderGroupRouter({
          directory: controllerDirectory,
          readGroup: () => null,
          listBindings: () => ({}),
          isTurnRunning: () => false,
          now: () => Date.now(),
        }),
        readGroup: () => null,
        readBinding: () => null,
        writeBinding: async () => {},
        readSessionRow: async () => agentKind === 'acp' ? null : {
          agentKind,
          model,
          providerId,
          agentDeviceId: shareDevice,
          sdkSessionId: row.sdkSessionId,
          remoteHostId: null,
        },
        readPluginSessionRow: async () => agentKind === 'acp' ? {
          agentKind: 'acp',
          model,
          providerId,
          agentDeviceId: shareDevice,
          sdkSessionId: row.sdkSessionId,
          remoteHostId: null,
        } : null,
        isTurnRunning: () => false,
        switchAgentLocation: async () => {},
        guestSwitch,
        now: () => Date.now(),
        log: historyLogger,
      } as unknown as ProviderGroupServiceDeps);

      const wiring = sharedAccountRegisterWiring({
        maker: {
          getSession: () => live,
          getSessionMeta: async () => ({ ...row, workDir: project }),
          closeSessionIfCurrent: async (current: Session) => {
            if (live !== current) return 'busy';
            await current.close();
            live = undefined;
            return 'closed';
          },
        },
        inputCoordinator: {
          getInputAbortSignal: () => new AbortController().signal,
          runLiveQuotaRetry: async (_id: string, run: () => Promise<unknown>) => run(),
          isSharedReconnectPending: () => false,
        },
        runTaskActionRequest: (start: () => unknown) => start(),
        assertTaskActionCurrent: async () => {},
        buildCreateOptsWithStderr: (opts: unknown) => opts,
        reconcileCreateOptsAgainstDb: async (_id: string, opts: CreateSessionOptions) => {
          opts.agentDeviceId = shareDevice;
          opts.providerId = providerId;
          opts.resumeSessionId = row.sdkSessionId ?? undefined;
        },
        providerGroupService: service,
        getProviderGroupGuestSwitch: () => guestSwitch,
        getSessionRowSnapshotStrict: async () => ({ ...row }),
        setSdkSessionId: (id) => { row.sdkSessionId = id; },
        listMessagesForAgentHandoff: async () => [{ role: 'user', content: 'initial prompt', createdAt: 1 }],
        createDbMessage: async (_id: string, _body: unknown, opts?: { beforePublish?: () => Promise<void>; onPublished?: () => void }) => {
          await opts?.beforePublish?.();
          opts?.onPublished?.();
        },
        agentSwitchDeps: {
          getSessionRow: async () => ({ ...row }),
          applyAgentSwitchToDb: async (_id: string, patch: { sdkSessionId?: string | null }) => {
            if ('sdkSessionId' in patch) row.sdkSessionId = patch.sdkSessionId ?? null;
          },
          applyResumeFallbackAtomically: async () => {},
          setSessionProvider: () => {},
          setPendingHandoff: (id: string, note: string, generation: number) => pending.set(id, note, generation),
          readPendingHandoffGeneration: (id: string) => pending.readGeneration(id),
          describePluginEngine: () => 'Antigravity',
          log: historyLogger,
        },
        createSessionWithRuntimePlugins: async (opts: CreateSessionOptions) => {
          if (opts.resumeSessionId === undefined && accountSwitchCount === 0 && openPayloads.length > 0) {
            accountSwitchCount += 1;
          }
          return openSession(opts);
        },
        broadcastSessionPatched: () => {},
        drainPersistQueue: async () => {},
      });

      const sendTx = sharedAccountSendTransaction({
        getSession: () => live,
        captureSharedReconnectRecovery: wiring.captureSharedReconnectRecovery,
        bootstrapSession: wiring.bootstrapSession,
        peekPendingHandoff: (id) => pending.peek(id),
        consumePendingHandoff: (id) => pending.consume(id),
        createDbMessage: async () => {},
        reconcileCreateOptsWithDb: async (_id, opts) => {
          opts.agentDeviceId = shareDevice;
          opts.providerId = providerId;
          opts.resumeSessionId = row.sdkSessionId ?? undefined;
        },
        readScheduledPermissions: async () => null,
      });

      try {
        const initial = await openSession({
          id: sessionId,
          agentKind,
          workingDir: project,
          model,
          providerId,
          agentDeviceId: shareDevice,
        });

        const liveRecovery = {
          session: initial,
          nativeId: initial.sdkSessionId!,
          recovery: {
            signal: new AbortController().signal,
            isCurrent: () => true,
            close: async () => {
              if (live !== initial) return false;
              await initial.close();
              live = undefined;
              return true;
            },
            takeOffer: (error: unknown) => takeStoppedSharedReconnectOffer(error),
            captureOffer: <T>(
              send: () => Promise<T>,
              evidence?: SharedReconnectSendEvidence,
            ) => withSharedReconnectOfferCapture(sessionId, send, evidence),
            dispose: () => {},
          },
        };

        const result = await sendTx.sendToAgentAccepted(
          sessionId,
          { type: 'user', content: 'retry after account A paused' },
          {
            id: sessionId,
            agentKind,
            workingDir: project,
            model,
            providerId,
            agentDeviceId: shareDevice,
            resumeSessionId: initial.sdkSessionId ?? undefined,
          },
          {
            persistUserMessage: {
              clientId: `retry-${mode}`,
              content: 'retry after account A paused',
            },
            reconnectRecovery: {
              signal: new AbortController().signal,
              isCurrent: () => true,
              liveQuota: liveRecovery,
              retryLiveQuota: (_rejection: unknown, _signal: AbortSignal, retry: () => Promise<unknown>) => retry(),
            },
          },
        );

        expect(result.accepted).toBe(true);
        expect(sentOnReplacement).toBe(1);
        expect(probe).toHaveBeenCalledTimes(mode === 'pre-offered' ? 1 : 2);
        expect(openPayloads).toHaveLength(mode === 'pre-offered' ? 2 : 3);
        expect(openPayloads.at(-1)?.groupSwitchToken).toBeTruthy();
        expect(openPayloads.at(-1)?.resumeSessionId).toBeUndefined();
        expect(row.sdkSessionId).toBe(mode === 'pre-offered' ? 'acp-native-account-b' : 'codex-native-account-b');
        await live?.close();
      } finally {
        historyInvoke.mockReset();
        host.dispose();
      }
    },
  );

  it.each(['idle-reclaimed', 'live-pre-offered', 'live-probe-fallback'] as const)(
    'switches a shared ACP session through Maker.createSession on SUBSCRIPTION_ACCOUNT_LIMITED (%s)',
    async (mode) => {
      const sessionId = `shared-acp-quota-switch-${mode}`;
      const shareDevice = 'share:s-acp-quota-switch';
      const providerId = ENGINE;
      const model = 'deepseek-v4';
      const openPayloads: Array<{ resumeSessionId?: string; groupSwitchToken?: string }> = [];
      let lastOpenedRunId: string | undefined;
      let reclaimRunId: string | undefined;
      let sentOnReplacement = 0;
      let replacementClosedBeforeSend = false;
      let probeCalls = 0;
      const probe = vi.fn(async () => {
        probeCalls += 1;
        return mode === 'live-probe-fallback' ? probeCalls >= 2 : true;
      });
      historyInvoke.mockResolvedValue({ ok: true, result: null });

      const host = createRemoteAgentHost({
        checkHostedReserve: async () => 'ok' as const,
        isAgentAvailable: () => true,
        controllerTrust: () => 'guest',
        startHosted: async (input) => {
          hostInputs.push(input);
          return fakeHostedAgent(input);
        },
        pluginEngines: {
          canUse: () => true,
          isOffered: (id) => id === ENGINE,
          start: async (input) => {
            await connectStartupTools(input.tunnel);
            const isReplacement = openPayloads.at(-1)?.groupSwitchToken !== undefined;
            if (!isReplacement && input.options.resumeSessionId) {
              throw new AgentStartupStoppedError(Object.assign(
                new Error('[SUBSCRIPTION_ACCOUNT_LIMITED] The task subscription account is waiting for its usage window to reset\nresetAtMs=1798045706000'),
                { code: 'SUBSCRIPTION_ACCOUNT_LIMITED' },
              ));
            }
            const events = queue();
            const base = fakeHostedAgent({ ...input, kind: 'pi' });
            const nativeId = isReplacement ? 'acp-native-account-b' : 'acp-native-account-a';
            return {
              ...base,
              id: nativeId,
              agentKind: 'acp' as const,
              negotiatedCapabilities: ENGINE_CAPABILITIES as unknown as AgentSessionHandle['negotiatedCapabilities'],
              events: () => events,
              send: async (msg) => {
                if (!isReplacement) {
                  if (mode === 'idle-reclaimed') {
                    events.push({ type: 'text', data: { text: 'first-turn-ok' } });
                    events.push({ type: 'done', data: { text: 'first-turn-ok' } });
                    return;
                  }
                  throw new Error('[SUBSCRIPTION_ACCOUNT_LIMITED] The task subscription account is waiting for its usage window to reset\nresetAtMs=1798045706000');
                }
                sentOnReplacement += 1;
                events.push({ type: 'text', data: { text: `ok:${typeof msg.content === 'string' ? msg.content : ''}` } });
                events.push({ type: 'done', data: { text: 'ok' } });
              },
              close: async () => {
                if (isReplacement && sentOnReplacement === 0) replacementClosedBeforeSend = true;
                events.end();
              },
            };
          },
        },
        canSwitchLocalAccount: probe,
        isControllerAuthorized: () => true,
        captureOwner: () => 'owner',
        isOwnerCurrent: () => true,
        runsRoot: hostRoot,
      });

      const guestSwitch = createProviderGroupGuestSwitch(() => Date.now());
      const starter = createDeviceAgentStarter({
        remoteInvoke: async (_deviceId, _channel, args, opts) => {
          opts?.beforeDispatch?.();
          const req = JSON.parse(JSON.stringify(args[0])) as {
            op?: string;
            runId?: string;
            payload?: { json?: { groupSwitchToken?: string; options?: { resumeSessionId?: string } } };
          };
          if (req.op === 'direct-locate') return { ok: true, result: null };
          if (req.op === 'open') {
            lastOpenedRunId = req.runId;
            openPayloads.push({
              resumeSessionId: req.payload?.json?.options?.resumeSessionId,
              groupSwitchToken: req.payload?.json?.groupSwitchToken,
            });
          }
          try {
            const result = await host.handle(CONTROLLER, req);
            const cloned = JSON.parse(JSON.stringify(result ?? null));
            if (req.op === 'poll' && reclaimRunId && cloned && Array.isArray(cloned.runs)) {
              for (const entry of cloned.runs as Array<{ runId?: string; cursor?: number; data?: string; done?: boolean }>) {
                if (entry.runId === reclaimRunId && entry.done && typeof entry.data === 'string') {
                  const oldBuf = Buffer.from(entry.data, 'base64');
                  const patched = oldBuf.toString('utf8').replace(
                    /\{"t":"closed"[^\n]*\}/,
                    JSON.stringify({ t: 'closed', reason: 'ended', idleReclaimed: true }),
                  );
                  const encodedBuf = Buffer.from(patched, 'utf8');
                  entry.data = encodedBuf.toString('base64');
                  if (typeof entry.cursor === 'number') entry.cursor += encodedBuf.length - oldBuf.length;
                  reclaimRunId = undefined;
                }
              }
            }
            return { ok: true, result: cloned };
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return { ok: false, error: { code: 'IPC_ERROR', message } };
          }
        },
        rgPath: () => RG,
        codexPath: () => 'fixture-never-spawned',
        mcpProviders: () => [],
        prepareMcpBridge: async () => ({
          mcpBridge: { servers: [] },
          disposeSessionCtx: async () => {},
          closeSessionInstance: () => {},
        }) as never,
        makerMemory: () => undefined,
        captureKnownFileBefore: async () => undefined,
        noteOpaqueTurnChange() {},
        isGroupAssigned: () => false,
        groupSwitch: guestSwitch,
        logger: historyLogger,
      });

      const rows = new Map<string, SessionMeta>();
      let clearedAt: number | null = null;
      const maker = new Maker({
        agents: {},
        startDeviceAgentSession: starter,
        logger: historyLogger,
        storage: {
          create: async (meta) => {
            const created = { ...meta, createdAt: Date.now(), updatedAt: Date.now() };
            rows.set(created.id, created);
            return created;
          },
          get: async (id) => rows.get(id) ?? null,
          list: async () => [...rows.values()],
          update: async (id, patch, expected) => {
            const current = rows.get(id);
            if (!current) throw new Error(`missing ${id}`);
            if (expected && (current.agentKind !== expected.agentKind
              || (expected.agentKind === 'acp' && current.providerId !== expected.providerId)
              || (current.sdkSessionId ?? undefined) !== expected.sdkSessionId)) {
              throw new Error('Native session ownership changed during persistence');
            }
            const next = { ...current, ...patch, updatedAt: Date.now() };
            rows.set(id, next);
            return next;
          },
          compareAndClearSdkSessionId: async (id, expectedSdkSessionId, expected) => {
            const current = rows.get(id);
            if (!current || current.sdkSessionId !== expectedSdkSessionId) return false;
            if (expected && (current.agentKind !== expected.agentKind
              || (expected.agentKind === 'acp' && current.providerId !== expected.providerId)
              || (current.sdkSessionId ?? undefined) !== expected.sdkSessionId)) {
              return false;
            }
            rows.set(id, { ...current, sdkSessionId: undefined, updatedAt: Date.now() });
            return true;
          },
          delete: async (id) => { rows.delete(id); },
        },
      });

      const readRow = () => {
        const stored = rows.get(sessionId)!;
        return {
          id: stored.id,
          status: 'active',
          sdkSessionId: stored.sdkSessionId ?? null,
          clearedAt,
          agentDeviceId: stored.agentDeviceId ?? null,
          providerId: stored.providerId ?? null,
          agentKind: stored.agentKind,
          model: stored.model,
        };
      };

      const pending = createAgentHandoffPendingRegistry(async () => null);
      const controllerDirectory = createProviderGroupDirectory({
        listLocalProviders: async () => [],
        localDeviceName: () => 'Controller',
        listDevices: async () => [],
        readDeviceProviders: async () => [],
        listReceivedShares: () => [],
        isMobilePlatform: () => false,
        now: () => Date.now(),
      });
      const service = createProviderGroupService({
        directory: controllerDirectory,
        router: createProviderGroupRouter({
          directory: controllerDirectory,
          readGroup: () => null,
          listBindings: () => ({}),
          isTurnRunning: () => false,
          now: () => Date.now(),
        }),
        readGroup: () => null,
        readBinding: () => null,
        writeBinding: async () => {},
        readSessionRow: async () => null,
        readPluginSessionRow: async () => {
          const current = readRow();
          return {
            agentKind: 'acp',
            model: current.model,
            providerId: current.providerId,
            agentDeviceId: current.agentDeviceId,
            sdkSessionId: current.sdkSessionId,
            remoteHostId: null,
          };
        },
        isTurnRunning: () => false,
        switchAgentLocation: async () => {},
        guestSwitch,
        now: () => Date.now(),
        log: historyLogger,
      } as unknown as ProviderGroupServiceDeps);

      const wiring = sharedAccountRegisterWiring({
        maker,
        inputCoordinator: {
          getInputAbortSignal: () => new AbortController().signal,
          runLiveQuotaRetry: async (_id: string, run: () => Promise<unknown>) => run(),
          isSharedReconnectPending: () => false,
        },
        runTaskActionRequest: (start: () => unknown) => start(),
        assertTaskActionCurrent: async () => {},
        buildCreateOptsWithStderr: (opts: unknown) => opts,
        reconcileCreateOptsAgainstDb: async (_id: string, opts: CreateSessionOptions) => {
          const current = readRow();
          opts.agentDeviceId = shareDevice;
          opts.providerId = providerId;
          opts.resumeSessionId = current.sdkSessionId ?? undefined;
        },
        providerGroupService: service,
        getProviderGroupGuestSwitch: () => guestSwitch,
        getSessionRowSnapshotStrict: async () => readRow(),
        setSdkSessionId: (id) => {
          const current = rows.get(sessionId);
          if (current) rows.set(sessionId, { ...current, sdkSessionId: id ?? undefined });
        },
        listMessagesForAgentHandoff: async () => [{ role: 'user', content: 'initial prompt', createdAt: 1 }],
        createDbMessage: async (_id: string, _body: unknown, opts?: { beforePublish?: () => Promise<void>; onPublished?: () => void }) => {
          await opts?.beforePublish?.();
          opts?.onPublished?.();
        },
        agentSwitchDeps: {
          getSessionRow: async () => readRow(),
          applyAgentSwitchToDb: async (_id: string, patch: { sdkSessionId?: string | null }) => {
            const current = rows.get(sessionId);
            if (current && 'sdkSessionId' in patch) {
              rows.set(sessionId, { ...current, sdkSessionId: patch.sdkSessionId ?? undefined });
            }
          },
          applyResumeFallbackAtomically: async () => {},
          setSessionProvider: () => {},
          setPendingHandoff: (id: string, note: string, generation: number) => pending.set(id, note, generation),
          readPendingHandoffGeneration: (id: string) => pending.readGeneration(id),
          describePluginEngine: () => 'Antigravity',
          log: historyLogger,
        },
        createSessionWithRuntimePlugins: (opts: CreateSessionOptions, signal?: AbortSignal, observer?: Parameters<Maker['createSession']>[2]) =>
          maker.createSession(opts, signal, observer),
        broadcastSessionPatched: () => {},
        drainPersistQueue: async () => {},
      });

      const sendTx = sharedAccountSendTransaction({
        getSession: (id) => maker.getSession(id),
        captureSharedReconnectRecovery: wiring.captureSharedReconnectRecovery,
        bootstrapSession: wiring.bootstrapSession,
        peekPendingHandoff: (id) => pending.peek(id),
        consumePendingHandoff: (id) => pending.consume(id),
        createDbMessage: async () => {},
        reconcileCreateOptsWithDb: async (_id, opts) => {
          const current = readRow();
          opts.agentDeviceId = shareDevice;
          opts.providerId = providerId;
          opts.resumeSessionId = current.sdkSessionId ?? undefined;
        },
        readScheduledPermissions: async () => null,
      });

      try {
        const initial = await maker.createSession({
          id: sessionId,
          agentKind: 'acp',
          workingDir: project,
          model,
          providerId,
          agentDeviceId: shareDevice,
          permissionMode: 'default',
        });
        expect(rows.get(sessionId)?.sdkSessionId).toBe('acp-native-account-a');

        const observedInitialErrors: AgentEvent[] = [];
        initial.onEvent((event) => {
          if (event.type === 'error') observedInitialErrors.push(event);
        });

        if (mode === 'idle-reclaimed') {
          const done = new Promise<void>((resolve) => {
            const off = initial.onEvent((event) => {
              if (event.type === 'done') {
                off();
                resolve();
              }
            });
          });
          await initial.send('first turn on account A');
          await done;
          reclaimRunId = lastOpenedRunId;
          await host.handle(CONTROLLER, { op: 'close', runId: lastOpenedRunId!, mode: 'close', reason: 'navigation' });
          await vi.waitFor(() => expect(initial.hasReclaimedSharedRun()).toBe(true), { timeout: 5_000, interval: 10 });
        }

        const liveRecovery = mode === 'idle-reclaimed' ? undefined : {
          session: initial,
          nativeId: initial.sdkSessionId!,
          recovery: wiring.captureSharedReconnectRecovery!(initial)!,
        };

        const result = await sendTx.sendToAgentAccepted(
          sessionId,
          { type: 'user', content: 'continue after account A hit quota' },
          {
            id: sessionId,
            agentKind: 'acp',
            workingDir: project,
            model,
            providerId,
            agentDeviceId: shareDevice,
            resumeSessionId: initial.sdkSessionId ?? undefined,
          },
          {
            persistUserMessage: {
              clientId: `quota-${mode}`,
              content: 'continue after account A hit quota',
            },
            reconnectRecovery: {
              signal: new AbortController().signal,
              isCurrent: () => true,
              ...(liveRecovery ? {
                liveQuota: liveRecovery,
                retryLiveQuota: (_rejection: unknown, _signal: AbortSignal, retry: () => Promise<unknown>) => retry(),
              } : {}),
            },
          },
        );

        expect(result.accepted).toBe(true);
        expect(sentOnReplacement).toBe(1);
        expect(replacementClosedBeforeSend).toBe(false);
        expect(observedInitialErrors).toEqual([]);
        expect(probe).toHaveBeenCalledTimes(mode === 'live-probe-fallback' ? 2 : 1);
        expect(openPayloads).toHaveLength(mode === 'live-pre-offered' ? 2 : 3);
        expect(openPayloads.at(-1)?.groupSwitchToken).toBeTruthy();
        expect(openPayloads.at(-1)?.resumeSessionId).toBeUndefined();
        expect(rows.get(sessionId)?.sdkSessionId).toBe('acp-native-account-b');
        expect(maker.getSession(sessionId)?.sdkSessionId).toBe('acp-native-account-b');
        await maker.getSession(sessionId)?.close();
      } finally {
        historyInvoke.mockReset();
        host.dispose();
      }
    },
  );

  it('starts remote ACP without waiting for background checkout and gates only the first worktree tool call', async () => {
    let releaseCheckout!: () => void;
    let gateEntered!: () => void;
    const checkoutReady = new Promise<void>((resolve) => { releaseCheckout = resolve; });
    const enteredGate = new Promise<void>((resolve) => { gateEntered = resolve; });
    const ensureWorktreeReady = vi.fn(async () => {
      gateEntered();
      await checkoutReady;
    });
    const { host } = createPluginEngineHost();
    const handle = await startRemoteAgentSession('acp', {
      sessionId: 'plugin-deferred-wt', workingDir: project, model: 'default', providerId: ENGINE, permissionMode: 'default',
    }, { ...makeDeps(host), ensureWorktreeReady });
    expect(ensureWorktreeReady).not.toHaveBeenCalled();

    handle.setInteractionResolver(async (): Promise<InteractionDecision> => ({ kind: 'permission', behavior: 'allow' }));
    const texts: string[] = [];
    const reader = (async () => {
      for await (const event of handle.events()) {
        if (event.type === 'text') texts.push((event.data as { text: string }).text);
        if (event.type === 'done') break;
      }
    })();
    const sending = handle.send({ type: 'user', content: [{ type: 'text', text: 'hi' }] }, { messageUuid: 'deferred-1' });
    await enteredGate;
    expect(ensureWorktreeReady).toHaveBeenCalledWith('plugin-deferred-wt', expect.any(AbortSignal));
    releaseCheckout();
    await sending;
    await reader;
    expect(texts[0]).toBe('read:from-controller');

    await handle.close({ reason: 'navigation' });
    host.dispose();
  });

  it('rejects a remote ACP run whose cindy_exec MCP handshake fails during startup and auto-retries once', async () => {
    const postExec = (url: string, token: string, body: unknown, signal?: AbortSignal) => fetch(`${url}/mcp/cindy_exec`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    let starts = 0;
    let closedHandles = 0;
    let failNextExecReply = true;
    const log = { info: vi.fn(), warn: vi.fn() };
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      log,
      isAgentAvailable: () => true,
      startHosted: async (input) => fakeHostedAgent(input),
      pluginEngines: {
        isOffered: (providerId: string) => providerId === ENGINE,
        start: async (input) => {
          starts += 1;
          const { url, token } = input.tunnel;
          const probe = await fetch(`${url}/mcp/cindy_exec`, { headers: { authorization: `Bearer ${token}` } });
          expect(probe.status).toBe(405);
          const initRes = await postExec(url, token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
          if (initRes.status === 200) {
            const listRes = await postExec(url, token, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
            expect(listRes.status).toBe(200);
          }
          const inner = fakeHostedAgent({ ...input, kind: 'pi' });
          return {
            ...inner,
            agentKind: 'acp' as const,
            async close(opts?: Parameters<AgentSessionHandle['close']>[0]) {
              closedHandles += 1;
              await inner.close(opts);
            },
          };
        },
      },
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot: hostRoot,
    });
    const baseDeps = makeDeps(host);
    const deps = {
      ...baseDeps,
      invoke: async (args: unknown[]) => {
        const req = args[0] as { op?: string; payload?: { json?: { type?: string; status?: number; body?: string } } };
        if (req.op === 'reply' && failNextExecReply && req.payload?.json?.type === 'http') {
          const decoded = req.payload.json.body ? Buffer.from(req.payload.json.body, 'base64').toString('utf8') : '';
          if (decoded.includes('"cindy_exec"') && !isPrewarmReply(decoded)) {
            failNextExecReply = false;
            return baseDeps.invoke([{
              ...req,
              payload: { json: { type: 'http', status: 502, headers: [['content-type', 'application/json']] } },
            }]);
          }
        }
        return baseDeps.invoke(args);
      },
    };
    let handle: AgentSessionHandle | undefined;
    try {
      handle = await startRemoteAgentSession('acp', {
        sessionId: 'plugin-mcp-retry', workingDir: project, model: 'default', providerId: ENGINE, permissionMode: 'default',
      }, deps);
      expect(starts).toBe(2);
      expect(closedHandles).toBe(1);
      expect(log.warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
        side: 'host', serverRole: 'executor', handshakeMethod: 'initialize', handshakeOutcome: 'failed',
        resumeRequested: false, execReady: false, unreadyServers: 1, attemptedServers: 1,
      }));
      handle.setInteractionResolver(async (): Promise<InteractionDecision> => ({ kind: 'permission', behavior: 'allow' }));
      const texts: string[] = [];
      const reader = (async () => {
        for await (const event of handle.events()) {
          if (event.type === 'text') texts.push((event.data as { text: string }).text);
          if (event.type === 'done') break;
        }
      })();
      await handle.send({ type: 'user', content: [{ type: 'text', text: 'hi' }] }, { messageUuid: 'mcp-retry-1' });
      await reader;
      expect(texts[0]).toBe('read:from-controller');
    } finally {
      await handle?.close({ reason: 'navigation' });
      await host.dispose();
    }
  });

  it.each([
    ['never connects cindy_exec during startup', 'none', false],
    ['connects cindy_exec while another Cindy MCP times out (agy drops the whole batch)', 'other-fails', false],
    ['connects cindy_exec while another MCP rejects initialize', 'other-auth', true],
    ['connects cindy_exec while it gives up waiting for another MCP (agy drops the whole batch)', 'other-abandoned', false],
    ['probes server/discover first and connects a Cindy MCP that answers as an event stream', 'other-sse', true],
    ['connects cindy_exec while another MCP is broken and answers its handshake with a server error', 'other-500', true],
    ['connects cindy_exec while another MCP answers its handshake with a JSON-RPC error', 'other-rpc-error', true],
  ] as const)('a remote ACP run that %s', async (_label, mode, accepted) => {
    const post = (url: string, token: string, server: string, id: number, method: string) => fetch(`${url}/mcp/${server}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params: {} }),
    }).then(response => response.arrayBuffer().then(() => response.status));
    let starts = 0;
    let closedHandles = 0;
    let abandonedHandshake: { client: AbortController; onCancelled: () => void } | undefined;
    const log = { info: vi.fn(), warn: vi.fn() };
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      log,
      isAgentAvailable: () => true,
      startHosted: async (input) => fakeHostedAgent(input),
      pluginEngines: {
        isOffered: (providerId: string) => providerId === ENGINE,
        start: async (input) => {
          starts += 1;
          const { url, token } = input.tunnel;
          if (mode === 'other-auth') {
            await connectStartupTools(input.tunnel);
            expect(await post(url, token, 'private-test-service', 1, 'initialize')).toBe(401);
          } else if (mode === 'other-fails') {
            await connectStartupTools(input.tunnel);
            expect(await post(url, token, 'cindy', 1, 'server/discover')).toBe(504);
          } else if (mode === 'other-abandoned') {
            await connectStartupTools(input.tunnel);
            const client = new AbortController();
            const cancelled = Promise.withResolvers<void>();
            abandonedHandshake = { client, onCancelled: cancelled.resolve };
            await expect(fetch(`${url}/mcp/cindy`, {
              method: 'POST',
              headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
              body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
              signal: client.signal,
            })).rejects.toMatchObject({ name: 'AbortError' });
            await cancelled.promise;
          } else if (mode === 'other-500' || mode === 'other-rpc-error') {
            await connectStartupTools(input.tunnel);
            for (const id of [1, 2]) {
              expect(await post(url, token, 'cindy', id, 'initialize')).toBe(mode === 'other-500' ? 500 : 200);
            }
          } else if (mode === 'other-sse') {
            expect(await post(url, token, 'cindy_exec', 1, 'server/discover')).toBe(200);
            await connectStartupTools(input.tunnel);
            await post(url, token, 'cindy', 1, 'initialize');
            await post(url, token, 'cindy', 2, 'tools/list');
          }
          const inner = fakeHostedAgent({ ...input, kind: 'pi' });
          return {
            ...inner,
            agentKind: 'acp' as const,
            async close(opts?: Parameters<AgentSessionHandle['close']>[0]) {
              closedHandles += 1;
              await inner.close(opts);
            },
          };
        },
      },
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot: hostRoot,
    });
    const deps: StartRemoteAgentDeps = {
      ...makeDeps(host),
      prepareMcp: async () => ({ servers: new Map([[mode === 'other-auth' ? 'private-test-service' : 'cindy', { url: 'http://cindy-mcp.test/mcp', headers: {} }]]), dispose() {} }),
      fetchMcp: async (_url, init) => {
        if (mode === 'other-auth') return new Response('private-test-body', { status: 401 });
        if (mode === 'other-fails') return new Response('upstream timed out', { status: 504 });
        if (mode === 'other-500') return new Response('MCP server failed to start', { status: 500 });
        if (mode === 'other-abandoned') {
          const signal = init?.signal;
          if (!abandonedHandshake || !signal) throw new Error('Expected a cancellable startup handshake');
          const { client, onCancelled } = abandonedHandshake;
          return new Promise<Response>((_resolve, reject) => {
            signal.addEventListener('abort', () => {
              reject(signal.reason);
              onCancelled();
            }, { once: true });
            client.abort();
          });
        }
        const { id } = JSON.parse(String(init?.body ? Buffer.from(init.body as Uint8Array) : '{}')) as { id: number };
        if (mode === 'other-rpc-error') {
          return Response.json({ jsonrpc: '2.0', id, error: { code: -32603, message: 'MCP server failed to start' } });
        }
        return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id, result: { tools: [] } })}\n\n`, {
          status: 200, headers: { 'content-type': 'text/event-stream' },
        });
      },
    };
    let handle: AgentSessionHandle | undefined;
    try {
      const starting = startRemoteAgentSession('acp', {
        sessionId: `plugin-mcp-${mode}`, workingDir: project, model: 'default', providerId: ENGINE, permissionMode: 'default',
      }, deps);
      if (!accepted) {
        await expect(starting).rejects.toThrow(mode === 'none'
          ? /REMOTE_EXEC_MCP_UNREADY.*executor \(cindy_exec\) did not finish connecting/
          : /REMOTE_EXEC_MCP_UNREADY.*executor connected, but another MCP server/);
        await expect(starting).rejects.not.toThrow(/private-test|cindy-mcp\.test/);
        expect(starts).toBe(2);
        expect(closedHandles).toBe(2);
        const rejected = log.warn.mock.calls.map(([, fields]) => fields).filter(fields => fields?.handshakeOutcome);
        expect(rejected).toHaveLength(2);
        for (const fields of rejected) {
          expect(fields).toEqual(expect.objectContaining({
            side: 'host',
            serverRole: mode === 'none' ? 'executor' : 'optional',
            handshakeMethod: mode === 'none' ? 'none' : mode === 'other-fails' ? 'server/discover' : 'initialize',
            handshakeOutcome: mode === 'none' ? 'not-observed' : 'unanswered',
          }));
        }
        return;
      }
      handle = await starting;
      expect(starts).toBe(1);
      expect(closedHandles).toBe(0);
      expect(log.warn.mock.calls.some(([, fields]) => fields?.handshakeOutcome)).toBe(false);
    } finally {
      await handle?.close({ reason: 'navigation' });
      await host.dispose();
    }
  });

  it('answers the engine\'s startup MCP handshakes on the provider from handshakes the task computer prepared', async () => {
    const AGY = 'acp-plugin:_root__cindy-antigravity-acp:agy';
    const received: Array<{ method: string; session: string | null; client?: string }> = [];
    const externalRequests: string[] = [];
    const fetchMcp: typeof fetch = async (url, init) => {
      if (String(url) === 'https://external-mcp.test/mcp') {
        if (init?.method === 'DELETE') {
          externalRequests.push('DELETE');
          return new Response(null, { status: 200 });
        }
        const message = JSON.parse(Buffer.from(init?.body as Uint8Array).toString('utf8'));
        externalRequests.push(message.method);
        if (message.method === 'initialize') {
          return Response.json({ jsonrpc: '2.0', id: message.id, result: {
            protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'external', version: '1' },
          } }, { headers: { 'mcp-session-id': 'sess-external' } });
        }
        if (message.method === 'notifications/initialized') return new Response(null, { status: 202 });
        if (message.method === 'tools/list') return Response.json({ jsonrpc: '2.0', id: message.id, result: { tools: [] } });
        return new Response(null, { status: 400 });
      }
      const headers = new Headers(init?.headers);
      const session = headers.get('mcp-session-id');
      if (init?.method === 'DELETE') {
        received.push({ method: 'DELETE', session });
        return new Response(null, { status: 200 });
      }
      const message = JSON.parse(Buffer.from(init?.body as Uint8Array).toString('utf8')) as {
        id?: number; method: string; params?: { clientInfo?: { name?: string } };
      };
      received.push({ method: message.method, session, ...(message.params?.clientInfo ? { client: message.params.clientInfo.name } : {}) });
      const sse = (value: unknown, extra: Record<string, string> = {}) => new Response(
        `event: message\ndata: ${JSON.stringify(value)}\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream', ...extra } });
      if (message.method === 'initialize') {
        return sse({ jsonrpc: '2.0', id: message.id, result: {
          protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'cindy', version: '1' } } }, { 'mcp-session-id': 'sess-cindy' });
      }
      if (session !== 'sess-cindy') return new Response('Expected initialize request', { status: 400 });
      if (message.method === 'notifications/initialized') return new Response(null, { status: 202 });
      if (message.method === 'tools/list') return sse({ jsonrpc: '2.0', id: message.id, result: { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] } });
      if (message.method === 'tools/call') return sse({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: 'echoed' }] } });
      return new Response('unexpected', { status: 500 });
    };
    const engineSaw: Record<string, unknown> = {};
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true,
      startHosted: async (input) => fakeHostedAgent(input),
      pluginEngines: {
        isOffered: (providerId: string) => providerId === AGY,
        start: async (input) => {
          const { url, token } = input.tunnel;
          const call = async (server: string, method: string, body?: unknown, session?: string) => {
            const response = await fetch(`${url}/mcp/${server}`, {
              method,
              headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
                ...(session ? { 'mcp-session-id': session } : {}) },
              ...(body ? { body: JSON.stringify(body) } : {}),
            });
            const text = await response.text();
            return { status: response.status, session: response.headers.get('mcp-session-id') ?? undefined,
              json: text.startsWith('{') ? JSON.parse(text) as Record<string, any>
                : /^data: (.+)$/m.test(text) ? JSON.parse(/^data: (.+)$/m.exec(text)![1]) as Record<string, any> : undefined };
          };
          for (const server of ['cindy_exec', 'cindy']) {
            const discover = await call(server, 'POST', { jsonrpc: '2.0', id: 1, method: 'server/discover', params: {} });
            const init = await call(server, 'POST', { jsonrpc: '2.0', id: 2, method: 'initialize', params: {
              protocolVersion: '2025-11-25', capabilities: { elicitation: { form: {} } }, clientInfo: { name: 'antigravity-client', version: 'v1.0.0' } } });
            const initialized = await call(server, 'POST', { jsonrpc: '2.0', method: 'notifications/initialized' }, init.session);
            const stream = await call(server, 'GET', undefined, init.session);
            const list = await call(server, 'POST', { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }, init.session);
            engineSaw[server] = { discover: discover.status, init: init.json?.result?.protocolVersion, session: init.session,
              initId: init.json?.id, initialized: initialized.status, stream: stream.status, tools: list.json?.result?.tools?.length, listId: list.json?.id };
          }
          const session = (engineSaw.cindy as { session: string }).session;
          const called = await call('cindy', 'POST', { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'echo', arguments: {} } }, session);
          engineSaw.called = called.json?.result?.content?.[0]?.text;
          engineSaw.closed = (await call('cindy', 'DELETE', undefined, session)).status;
          const external = await call('external', 'POST', { jsonrpc: '2.0', id: 5, method: 'initialize', params: {
            protocolVersion: '2025-11-25', clientInfo: { name: 'antigravity-client', version: 'v1.0.0' },
          } });
          engineSaw.externalVersion = external.json?.result?.protocolVersion;
          await call('external', 'DELETE', undefined, external.session);
          return { ...fakeHostedAgent({ ...input, kind: 'pi' }), agentKind: 'acp' as const };
        },
      },
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot: hostRoot,
    });
    let handle: AgentSessionHandle | undefined;
    try {
      handle = await startRemoteAgentSession('acp', {
        sessionId: 'plugin-mcp-prewarm', workingDir: project, model: 'default', providerId: AGY, permissionMode: 'default',
      }, {
        ...makeDeps(host),
        prepareMcp: async () => ({
          servers: mcpTargets({
            mcpBridge: { token: '', servers: [
              { name: 'cindy', url: 'http://cindy-mcp.test/mcp' },
              { name: 'external', url: 'https://external-mcp.test/mcp', remote: {
                headerEnvVars: {}, startupTimeoutMs: 1_000, requestTimeoutMs: 1_000,
              } },
            ] },
          }),
          dispose() {},
        }),
        fetchMcp,
      });
      expect(engineSaw.cindy_exec).toMatchObject({ discover: 200, init: '2025-06-18', session: undefined, initId: 2,
        initialized: 202, stream: 405, listId: 3 });
      expect((engineSaw.cindy_exec as { tools: number }).tools).toBeGreaterThan(0);
      expect(engineSaw.cindy).toEqual({ discover: 400, init: '2025-11-25', session: 'sess-cindy', initId: 2,
        initialized: 202, stream: 405, tools: 1, listId: 3 });
      expect(engineSaw.called).toBe('echoed');
      expect(engineSaw.closed).toBe(200);
      expect(engineSaw.externalVersion).toBe('2025-06-18');
      expect(externalRequests).toEqual(['initialize', 'DELETE']);
      expect(received).toEqual([
        { method: 'server/discover', session: null },
        { method: 'initialize', session: null, client: 'antigravity-client' },
        { method: 'notifications/initialized', session: 'sess-cindy' },
        { method: 'tools/list', session: 'sess-cindy' },
        { method: 'tools/call', session: 'sess-cindy' },
      ]);
    } finally {
      await handle?.close({ reason: 'navigation' });
      await host.dispose();
    }
  });

  it('bounds cindy_exec startup retries to one and allows internal client recovery on the same attempt', async () => {
    const postExec = (url: string, token: string, body: unknown) => fetch(`${url}/mcp/cindy_exec`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    {
      let starts = 0;
      let failFirstReply = true;
      const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
        isAgentAvailable: () => true,
        startHosted: async (input) => fakeHostedAgent(input),
        pluginEngines: {
          isOffered: (providerId: string) => providerId === ENGINE,
          start: async (input) => {
            starts += 1;
            const { url, token } = input.tunnel;
            const first = await postExec(url, token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
            expect(first.status).toBe(502);
            const second = await postExec(url, token, { jsonrpc: '2.0', id: 2, method: 'initialize', params: {} });
            expect(second.status).toBe(200);
            const list = await postExec(url, token, { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} });
            expect(list.status).toBe(200);
            return { ...fakeHostedAgent({ ...input, kind: 'pi' }), agentKind: 'acp' as const };
          },
        },
        isControllerAuthorized: () => true,
        captureOwner: () => 'owner',
        isOwnerCurrent: () => true,
        runsRoot: hostRoot,
      });
      const baseDeps = makeDeps(host);
      let handle: AgentSessionHandle | undefined;
      try {
        handle = await startRemoteAgentSession('acp', {
          sessionId: 'plugin-mcp-self-recover', workingDir: project, model: 'default', providerId: ENGINE, permissionMode: 'default',
        }, {
          ...baseDeps,
          invoke: async (args) => {
            const req = args[0] as { op?: string; payload?: { json?: { type?: string; body?: string } } };
            const decoded = req.payload?.json?.body ? Buffer.from(req.payload.json.body, 'base64').toString('utf8') : '';
            if (req.op === 'reply' && failFirstReply && req.payload?.json?.type === 'http' && !isPrewarmReply(decoded)) {
              failFirstReply = false;
              return baseDeps.invoke([{ ...req, payload: { json: { type: 'http', status: 502, headers: [] } } }]);
            }
            return baseDeps.invoke(args);
          },
        });
        expect(starts).toBe(1);
      } finally {
        await handle?.close({ reason: 'navigation' });
        await host.dispose();
      }
    }

    {
      let starts = 0;
      let closedHandles = 0;
      const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
        isAgentAvailable: () => true,
        startHosted: async (input) => fakeHostedAgent(input),
        pluginEngines: {
          isOffered: (providerId: string) => providerId === ENGINE,
          start: async (input) => {
            starts += 1;
            const { url, token } = input.tunnel;
            if (starts === 1) {
              const init = await postExec(url, token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
              expect(init.status).toBe(200);
              const list = await postExec(url, token, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
              expect(list.status).toBe(502);
            } else {
              const init = await postExec(url, token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
              expect(init.status).toBe(502);
            }
            const inner = fakeHostedAgent({ ...input, kind: 'pi' });
            return {
              ...inner,
              agentKind: 'acp' as const,
              async close(opts?: Parameters<AgentSessionHandle['close']>[0]) {
                closedHandles += 1;
                await inner.close(opts);
              },
            };
          },
        },
        isControllerAuthorized: () => true,
        captureOwner: () => 'owner',
        isOwnerCurrent: () => true,
        runsRoot: hostRoot,
      });
      const baseDeps = makeDeps(host);
      try {
        await expect(startRemoteAgentSession('acp', {
          sessionId: 'plugin-mcp-bounded-fail', workingDir: project, model: 'default', providerId: ENGINE, permissionMode: 'default',
        }, {
          ...baseDeps,
          invoke: async (args) => {
            const req = args[0] as { op?: string; payload?: { json?: { type?: string; body?: string } } };
            if (req.op === 'reply' && req.payload?.json?.type === 'http') {
              const decoded = req.payload.json.body ? Buffer.from(req.payload.json.body, 'base64').toString('utf8') : '';
              if (isPrewarmReply(decoded) || decoded.includes('"inputSchema"') || starts >= 2) {
                return baseDeps.invoke([{ ...req, payload: { json: { type: 'http', status: 502, headers: [] } } }]);
              }
            }
            return baseDeps.invoke(args);
          },
        })).rejects.toThrow(/REMOTE_EXEC_MCP_UNREADY/);
        expect(starts).toBe(2);
        expect(closedHandles).toBe(2);
      } finally {
        await host.dispose();
      }
    }
  });

  it.each([
    ['after a cancelled cindy_exec handshake', 'cancelled'],
    ['after cancellation during cindy_exec reply delivery', 'delivery-cancelled'],
    ['after a cancelled reply RPC is acknowledged before the cancel frame arrives', 'late-cancel'],
    ['without any startup MCP handshake', 'none'],
  ] as const)('rejects an old host that emits started %s, closes it, and recovers on retry', async (_label, firstAttempt) => {
    const log = { info: vi.fn(), warn: vi.fn() };
    const openedRuns: string[] = [];
    const closedRuns: string[] = [];
    const streams = new Map<string, string[]>();
    const cursors = new Map<string, number>();
    const pendingReplies = new Map<string, () => void>();
    let finishFirstReply: (() => void) | undefined;
    const rInit1 = randomUUID();
    const rInit2 = randomUUID();
    const rList2 = randomUUID();
    const initBody = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })).toString('base64');
    const listBody = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })).toString('base64');
    const startedFrame = (id: string) => JSON.stringify({
      t: 'started',
      handle: { id, agentKind: 'acp', model: 'default', shadowDir: '', methods: ['send'], state: {} },
    });

    const invoke = async (args: unknown[]) => {
      const req = args[0] as { op: string; runId?: string; requestId?: string; runs?: Array<{ runId: string; cursor: number }> };
      if (req.op === 'caps') {
        return { version: 1, agents: [], maxRuns: 4, uploadChunkBytes: 65536, maxPayloadBytes: 1024 * 1024, virtualWorkspace: true, pluginEngines: true };
      }
      if (req.op === 'open' && req.runId) {
        openedRuns.push(req.runId);
        const attempt = openedRuns.length;
        if (attempt === 1) {
          streams.set(req.runId, [
            ...(firstAttempt !== 'none' ? [
              JSON.stringify({ t: 'request', requestId: rInit1, request: { type: 'http', method: 'POST', path: '/mcp/cindy_exec', headers: [['content-type', 'application/json']], body: initBody } }),
            ] : []),
            ...(firstAttempt === 'cancelled' ? [JSON.stringify({ t: 'cancel', requestId: rInit1 })] : []),
            ...(firstAttempt === 'cancelled' || firstAttempt === 'none' ? [startedFrame('native-broken-1')] : []),
          ]);
        } else {
          streams.set(req.runId, [
            JSON.stringify({ t: 'request', requestId: rInit2, request: { type: 'http', method: 'POST', path: '/mcp/cindy_exec', headers: [['content-type', 'application/json']], body: initBody } }),
          ]);
        }
        cursors.set(req.runId, 0);
        return { ok: true };
      }
      if (req.op === 'reply' && req.runId && req.requestId) {
        if (req.requestId === rInit1 && firstAttempt === 'late-cancel') {
          const runId = req.runId;
          setImmediate(() => {
            streams.get(runId)?.push(JSON.stringify({ t: 'cancel', requestId: rInit1 }), startedFrame('native-broken-1'));
            pendingReplies.get(runId)?.();
          });
        } else if (req.requestId === rInit1 && firstAttempt === 'delivery-cancelled') {
          streams.get(req.runId)?.push(JSON.stringify({ t: 'cancel', requestId: rInit1 }), startedFrame('native-broken-1'));
          await new Promise<void>((resolve) => {
            finishFirstReply = resolve;
            pendingReplies.get(req.runId!)?.();
          });
        } else if (req.requestId === rInit2) {
          streams.get(req.runId)?.push(
            JSON.stringify({ t: 'request', requestId: rList2, request: { type: 'http', method: 'POST', path: '/mcp/cindy_exec', headers: [['content-type', 'application/json']], body: listBody } }),
          );
          pendingReplies.get(req.runId)?.();
        } else if (req.requestId === rList2) {
          streams.get(req.runId)?.push(startedFrame('native-healthy-2'));
          pendingReplies.get(req.runId)?.();
        }
        return { ok: true };
      }
      if (req.op === 'close' && req.runId) {
        closedRuns.push(req.runId);
        finishFirstReply?.();
        streams.get(req.runId)?.push(JSON.stringify({ t: 'closed', reason: 'closed' }));
        pendingReplies.get(req.runId)?.();
        return { ok: true };
      }
      if (req.op === 'poll' && req.runs) {
        const readOnce = () => req.runs!.map(({ runId, cursor }) => {
          const all = Buffer.from((streams.get(runId) ?? []).map(line => `${line}\n`).join(''), 'utf8');
          const done = (streams.get(runId) ?? []).some(line => line.includes('"t":"closed"'));
          const slice = all.subarray(cursor);
          return {
            runId,
            from: cursor,
            cursor: all.length,
            ...(slice.length ? { data: slice.toString('base64') } : {}),
            ...(done ? { done: true } : {}),
          };
        });
        let items = readOnce();
        if (items.every(item => !item.data && !item.done)) {
          await new Promise<void>((resolve) => {
            const first = req.runs![0]?.runId;
            if (first) pendingReplies.set(first, resolve);
          });
          items = readOnce();
        }
        return { runs: items };
      }
      return { ok: true };
    };

    const handle = await startRemoteAgentSession('acp', {
      sessionId: `plugin-old-host-mcp-guard-${firstAttempt}`, workingDir: project, model: 'default', providerId: ENGINE, permissionMode: 'default',
    }, {
      log,
      invoke,
      rgPath: RG,
      prepareMcp: async () => ({ servers: new Map(), dispose() {} }),
      collectProjectFiles: async () => [],
      isGitRepo: async () => false,
      newId: () => randomUUID(),
    });
    try {
      expect(openedRuns).toHaveLength(2);
      expect(closedRuns).toEqual([openedRuns[0]]);
      expect(handle.id).toBe('native-healthy-2');
      expect(log.warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
        side: 'controller', runId: openedRuns[0], serverRole: 'executor', resumeRequested: false,
        handshakeMethod: firstAttempt === 'none' ? 'none' : 'initialize',
        handshakeOutcome: firstAttempt === 'none' ? 'not-observed' : 'unanswered',
      }));
    } finally {
      await handle.close({ reason: 'navigation' });
    }
  });

  it.each([false, true])('keeps a released ACP handle reconnectable when both handshakes fail (resume requested: %s)', async (resumeRequested) => {
    const postExec = (url: string, token: string, body: unknown) => fetch(`${url}/mcp/cindy_exec`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    let starts = 0;
    let failHandshake = false;
    const log = { info: vi.fn(), warn: vi.fn() };
    const delivered = vi.fn();
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      log,
      isAgentAvailable: () => true,
      startHosted: async (input) => fakeHostedAgent(input),
      pluginEngines: {
        isOffered: (providerId: string) => providerId === ENGINE,
        start: async (input) => {
          starts += 1;
          const { url, token } = input.tunnel;
          const init = await postExec(url, token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
          if (init.status === 200) {
            await postExec(url, token, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
          }
          const agent = fakeHostedAgent({ ...input, kind: 'pi' });
          return {
            ...agent,
            agentKind: 'acp' as const,
            send: (...args: Parameters<typeof agent.send>) => {
              delivered(args[0]);
              return agent.send(...args);
            },
          };
        },
      },
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot: hostRoot,
    });
    const baseDeps = makeDeps(host);
    let clock = Date.now();
    const pool = new RemoteConnectionPool({ idleMinutes: () => 1, now: () => clock });
    let handle: AgentSessionHandle | undefined;
    try {
      handle = await startRemoteAgentSession('acp', {
        sessionId: 'plugin-reconnect-mcp-guard', workingDir: project, model: 'default', providerId: ENGINE, permissionMode: 'default',
        ...(resumeRequested ? { resumeSessionId: 'sdk-session-1' } : {}),
      }, {
        ...baseDeps,
        pool,
        invoke: async (args) => {
          const req = args[0] as { op?: string; payload?: { json?: { type?: string } } };
          if (failHandshake && req.op === 'reply' && req.payload?.json?.type === 'http') {
            return baseDeps.invoke([{ ...req, payload: { json: { type: 'http', status: 502, headers: [] } } }]);
          }
          return baseDeps.invoke(args);
        },
      });
      expect(starts).toBe(1);
      clock += 120_000;
      const other = { occupiesSlot: () => false, isIdle: () => false, lastActivityAt: () => clock, release: async () => false };
      expect(await pool.releaseForRetry(other)).toBe(true);

      failHandshake = true;
      await expect(handle.send({ type: 'user', content: [{ type: 'text', text: 'while-outage' }] }, { messageUuid: 'r-fail' }))
        .rejects.toThrow(/REMOTE_EXEC_MCP_UNREADY/);
      expect(starts).toBe(3);
      expect(delivered).not.toHaveBeenCalled();
      const attempts = log.warn.mock.calls.map(([, fields]) => fields).filter(fields => fields?.handshakeOutcome);
      expect(attempts).toHaveLength(2);
      expect(new Set(attempts.map(fields => fields.runId)).size).toBe(2);
      for (const fields of attempts) {
        expect(fields).toMatchObject({
          side: 'host', resumeRequested, serverRole: 'executor', handshakeMethod: 'initialize', handshakeOutcome: 'failed',
        });
      }

      failHandshake = false;
      handle.setInteractionResolver(async (): Promise<InteractionDecision> => ({ kind: 'permission', behavior: 'allow' }));
      const texts: string[] = [];
      const reader = (async () => {
        for await (const event of handle.events()) {
          if (event.type === 'text') texts.push((event.data as { text: string }).text);
          if (event.type === 'done') break;
        }
      })();
      await handle.send({ type: 'user', content: [{ type: 'text', text: 'after-recovery' }] }, { messageUuid: 'r-ok' });
      await reader;
      expect(starts).toBe(4);
      expect(texts[0]).toBe('read:from-controller');
      expect(delivered).toHaveBeenCalledOnce();
    } finally {
      await handle?.close({ reason: 'navigation' });
      await host.dispose();
    }
  });
});

describe('shared startup lease budget', () => {
  type Run = Parameters<RemoteAgentPoller['register']>[0];
  const flush = async () => { for (let i = 0; i < 100; i++) await Promise.resolve(); };
  const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
  };
  function fixture(onRemoteRunEnded?: (sessionId: string, run: RemoteRunReadCheckpoint) => RemoteRunEndedClaim) {
    const owner = 'share:startup-budget';
    const target = providerShareHostPeer('startup-budget', 'executor-m');
    const generation = '11111111-1111-4111-8111-111111111111';
    const calls: Array<{ device: string; op: string; method?: string; model?: string; callId?: string; sessionId?: string; generation?: string; runId?: string }> = [];
    const wireCalls: Array<{ method?: string; args: unknown }> = [];
    const openOptions: Array<Record<string, unknown> | undefined> = [];
    const runs = new Map<string, Run>();
    const sessions = new Map<string, string>();
    const disposed: string[] = [];
    const mcpSessions = new Set<string>();
    const pendingClose = deferred();
    const prepare = deferred();
    const allocation = deferred();
    const capsReply = deferred();
    let allocations = 0;
    const renewals = new Map<string, number>();
    const guestSwitch = createProviderGroupGuestSwitch(() => Date.now());
    const state = { agentKind: 'codex' as AgentKind, pluginEngine: false, device: 'executor-m' as unknown, duration: 2000 as unknown, delayCaps: 0, ready: false, holdSend: false, holdModel: false,
      startFailure: '', startFailureName: 'AgentStartupStoppedError', startedId: undefined as string | undefined, localFailure: '',
      startupEnd: undefined as { reason: string; idleReclaimed?: true } | undefined,
      switchAvailable: true, pauseSwitch: false, legacySwitch: false, closeLinkOnFailure: false,
      blockClose: false, failClose: false, blockCleanup: false, failCleanup: false, blockAgentCaps: false,
      maxRuns: 10, idleReclaimMinutes: undefined as number | undefined, extraMethods: [] as string[],
      beforeAllocate: undefined as (() => Promise<void>) | undefined, canCheckBeforeSend: true, replyTimeout: undefined as Promise<void> | undefined,
      blockPrepare: false, preparing: false, blockAllocation: false, ownerOffline: false, ownerPaused: false, loseGrantOnOpen: false,
      directStatusBatch: false, agentNetStandby: false, authorityOffline: false, localFirst: false, loseOpenAck: false, rejectHandoff: false };
    const emit = (run: Run, value: unknown) => run.onData(Buffer.from(JSON.stringify(value) + '\n'), false);
    const toolHandshakes = new Map<string, Run>();
    const connectedTools = new WeakSet<Run>();
    const started = (run: Run) => {
      if (state.pluginEngine && !connectedTools.has(run)) {
        connectedTools.add(run);
        const requestId = randomUUID();
        toolHandshakes.set(requestId, run);
        emit(run, { t: 'request', requestId, request: { type: 'http', method: 'POST', path: '/mcp/cindy_exec',
          headers: [['content-type', 'application/json']],
          body: Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })).toString('base64') } });
        return;
      }
      const item = { t: 'started', handle: { id: state.startedId ?? 'sdk-' + run.runId, model: 'm', shadowDir: '', methods: state.pluginEngine ? ['setModel', 'setVendorOptions'] : ['setModel', ...state.extraMethods], state: {} } };
      const end = state.startupEnd;
      if (end && end.reason !== 'missing') {
        run.onData(Buffer.from(`${JSON.stringify(item)}\n${JSON.stringify({ t: 'closed', ...end })}\n`), true);
      } else {
        emit(run, item);
        if (end) run.onLost('missing', { code: 'REMOTE_AGENT_EXPIRED', message: 'temporary link loss' });
      }
    };
    vi.spyOn(RemoteAgentPoller.prototype, 'register').mockImplementation(run => {
      runs.set(run.runId, run);
      if (state.startFailure) {
        if (state.closeLinkOnFailure) historyCloseEpoch.mockReturnValue(1);
        emit(run, { t: 'start-failed', error: { code: 'AGENT_ERROR', message: state.startFailure, name: state.startFailureName } });
      }
      else if (state.ready || sessions.get(run.runId) === 'sibling') started(run);
    });
    vi.spyOn(RemoteAgentPoller.prototype, 'unregister').mockImplementation(() => {});
    const remoteInvoke = vi.fn(async (device: string, _channel: string, args: unknown[], options?: { preSend?: () => void; beforeDispatch?: () => void; onRequestWritten?: () => void }) => {
      const request = args[0] as { op: string; method?: string; sessionId?: string; generation?: string; admissionId?: string; preferredExecutorDeviceId?: string;
        runId?: string; callId?: string; requestId?: string;
        payload?: { json?: { sessionId: string; requireGroupSwitchToken?: true; options?: Record<string, unknown> } } };
      if (state.replyTimeout && request.op === 'call' && request.method === 'send') {
        options?.beforeDispatch?.();
        options?.onRequestWritten?.();
        await state.replyTimeout;
        throw new DeviceLinkError('INVOKE_TIMEOUT', 'no invoke-result within 30000ms after first socket write');
      }
      if (request.op === 'allocate' && state.beforeAllocate) {
        await state.beforeAllocate();
        options?.preSend?.();
        options?.onRequestWritten?.();
      }
      calls.push({ device, ...request });
      if (device === owner && state.ownerOffline) throw Object.assign(new Error('owner offline'), { code: 'NOT_CONNECTED' });
      if (device === owner && state.ownerPaused) throw new Error('[REMOTE_AGENT_SHARE_PAUSED] the owner has paused this share');
      if (request.op === 'direct-locate') return { ok: true, result: { deviceId: 'executor-m', agentKind: state.agentKind } };
      if (request.op === 'direct-switch') {
        if (state.pauseSwitch) await allocation.promise;
        return { ok: true, result: state.switchAvailable ? { token: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          ...(!state.legacySwitch ? { generation: request.generation } : {}) } : {} };
      }
      if (request.op === 'allocate') {
        if (request.preferredExecutorDeviceId && request.sessionId) renewals.set(request.sessionId, Date.now());
        if (state.authorityOffline) return { ok: true, result: { standbyRetry: true } };
        if (state.localFirst) return { ok: true, result: { canPrepareStandby: true } };
        const grant = ++allocations === 1 ? generation : '22222222-2222-4222-8222-222222222222';
        if (state.blockAllocation) await allocation.promise;
        return { ok: true, result: { deviceId: state.device, generation: grant,
          ...(state.directStatusBatch ? { directStatusBatch: true } : {}),
          ...(state.agentNetStandby ? { standby: true } : {}),
          ...(state.duration === undefined ? {} : { leaseDurationMs: request.sessionId === 'sibling' ? 20000 : state.duration }) } };
      }
      if (request.op === 'standby-prepare') return { ok: true, result: { deviceId: 'executor-m', generation, standby: true, leaseDurationMs: 120_000 } };
      if (request.op === 'standby-admit') return { ok: true, result: { generation: request.admissionId, leaseDurationMs: 360_000 } };
      if (request.op === 'caps') {
        if (state.blockAgentCaps && state.preparing && device === target) {
          await capsReply.promise;
          throw Object.assign(new Error('fixture no invoke-result'), { code: 'INVOKE_TIMEOUT' });
        }
        if (state.delayCaps) { const ms = state.delayCaps; state.delayCaps = 0; await vi.advanceTimersByTimeAsync(ms); }
        return { ok: true, result: { version: 1, maxRuns: state.maxRuns, idleReclaimMinutes: state.idleReclaimMinutes, uploadChunkBytes: 65536, maxPayloadBytes: 1000000,
          virtualWorkspace: true, directGuestExecution: true, ...(state.pluginEngine ? { pluginEngines: true, localApplication: true } : {}), ...(state.agentNetStandby ? { directGuestStandby: true } : {}),
          agents: [{ kind: state.agentKind, available: true }, ...(state.pluginEngine ? [{ kind: 'acp', available: true, providerId: 'acp-plugin:fixture:engine' }] : [])] } };
      }
      if (request.op === 'open') {
        if (state.rejectHandoff && request.payload?.json?.requireGroupSwitchToken) return { ok: false,
          error: { code: 'REMOTE_AGENT_INVALID', message: 'the standby task handoff could not be confirmed' } };
        if (state.loseGrantOnOpen) {
          state.loseGrantOnOpen = false;
          return { ok: false, error: { code: 'IPC_ERROR',
            message: '[REMOTE_AGENT_INVALID] this shared task is not authorized on this computer' } };
        }
        sessions.set(request.runId!, request.payload!.json!.sessionId);
        openOptions.push(request.payload!.json!.options);
        mcpSessions.add(request.payload!.json!.sessionId);
        if (state.loseOpenAck) return { ok: false, error: { code: 'INVOKE_TIMEOUT', message: 'open acknowledgement lost' } };
      }
      if (request.op === 'reply' && request.requestId && toolHandshakes.has(request.requestId)) {
        started(toolHandshakes.get(request.requestId)!);
        return { ok: true, result: {} };
      }
      if (request.op === 'close') {
        if (state.blockClose) await pendingClose.promise;
        if (state.failClose) return { ok: false, error: { code: 'IPC_ERROR', message: 'close unconfirmed' } };
        const run = runs.get(request.runId!);
        if (run) emit(run, { t: 'closed', reason: 'closed' });
      }
      if (request.op === 'call') {
        wireCalls.push({ method: request.method, args: request.payload?.json });
        const run = runs.get(request.runId!);
        if (run && !(state.holdSend && request.method === 'send') && !(state.holdModel && request.method === 'setModel')) {
          emit(run, { t: 'result', callId: request.callId, ok: true, value: null });
        }
      }
      return { ok: true, result: {} };
    });
    const start = createDeviceAgentStarter({
      remoteInvoke, canCheckBeforeSend: () => state.canCheckBeforeSend, renewSharedProviderLink: peer => historyOpenLink(peer),
      rgPath: () => RG, codexPath: () => 'fixture-never-spawned', mcpProviders: () => [],
      prepareMcpBridge: async (_providers, _logger, ctx) => {
        if (state.localFailure) throw new Error(state.localFailure);
        const blockCleanup = state.blockCleanup, failCleanup = state.failCleanup;
        state.preparing = true;
        if (state.blockPrepare) await prepare.promise;
        return { mcpBridge: { servers: [{ name: 'fixture', url: 'http://fixture.invalid/' }] },
          disposeSessionCtx: async () => {
            disposed.push(ctx.sessionId!);
            if (blockCleanup) await pendingClose.promise;
            if (failCleanup) throw new Error('fixture local cleanup failed');
          },
          closeSessionInstance: () => { mcpSessions.delete(ctx.sessionId!); },
        } as never;
      },
      makerMemory: () => undefined, captureKnownFileBefore: async () => undefined, noteOpaqueTurnChange() {},
      groupSwitch: guestSwitch,
      onRemoteRunEnded,
      logger: historyLogger,
    });
    historyInvoke.mockImplementation(remoteInvoke);
    historyOpenLink.mockResolvedValue(undefined);
    historyCloseEpoch.mockReturnValue(0);
    historyCrossRegion.mockReturnValue(false);
    return { remoteInvoke, owner, target, generation, state, calls, wireCalls, openOptions, runs, disposed, mcpSessionCount: (sessionId = 'historical') => Number(mcpSessions.has(sessionId)),
      pendingClose, prepare, allocation, capsReply, emit, started, guestSwitch, renewals, start,
      open: (sessionId = 'pending', deviceId = owner, model = 'm', resumeSessionId?: string, remainingMs?: number) => {
        const options = { sessionId, workingDir: project, model, ...(resumeSessionId ? { resumeSessionId } : {}) };
        if (remainingMs !== undefined) attachStartupRecoveryRemainingMs(options, remainingMs);
        return start({ agentKind: state.agentKind, deviceId, options });
      } };
  }
  beforeEach(() => {
    for (const id of ['pending', 'history', 'legacy', 'historical', 'historical-local-close', 'fresh-after-circuit-open',
      'sibling', 'history-renew', 'history-transient',
      'history-renew-model', 'history-send-old', 'history-lost', 'placement-task', 'placement-switch']) {
      forgetSharedTaskAuthorization('share:startup-budget', id);
    }
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    standbyPlacement.write.mockClear();
    standbyPlacement.real = false;
    standbyPlacement.failClear = false;
    standbyPlacement.directory = root;
  });
  afterEach(() => { guestPermission.availabilityOwner = undefined; vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); historyInvoke.mockReset(); historyOpenLink.mockReset(); });

  it.each([
    { afterWake: 'catalog unavailable', eligible: true },
    { afterWake: 'same active share and host after epoch changed', eligible: true },
    { afterWake: 'paused', eligible: false },
    { afterWake: 'left', eligible: false },
    { afterWake: 'confirmed removal with the old entry still cached', eligible: false },
    { afterWake: 'changed member', eligible: false },
    { afterWake: 'changed host', eligible: false },
    { afterWake: 'same active share with no recovery owner', eligible: true, claim: 'unclaimed' as const },
    { afterWake: 'paused', eligible: false, claim: 'unclaimed' as const },
    { afterWake: 'left', eligible: false, claim: 'unclaimed' as const },
  ])('classifies a shared Claude Code run missing after 14 minutes of sleep: $afterWake ($claim)', async ({ afterWake, eligible, claim }) => {
    const onRemoteRunEnded = vi.fn((): RemoteRunEndedClaim => claim ?? true);
    const recoveryLog = vi.spyOn(historyLogger, 'info');
    const f = fixture(onRemoteRunEnded);
    f.state.ready = true;
    f.state.duration = 1_800_000;
    f.state.agentKind = 'claude-code';
    const originalShare = { hostDeviceId: 'executor-m', memberId: 'unchanged-member', hostOnline: true };
    guestPermission.availabilityOwner = { ...originalShare };
    const initialEpoch = guestPermission.epoch;
    const handle = await f.open('ordinary-shared-after-sleep', f.owner, 'claude-haiku-5-5');
    try {
      await handle.send({ type: 'user', content: 'Run the next step' });
      const originalRun = [...f.runs.values()][0];
      vi.setSystemTime(Date.now() + 14 * 60_000 + 16_000);
      guestPermission.unavailable = afterWake === 'catalog unavailable';
      if (!guestPermission.unavailable) guestPermission.epoch += 2;
      if (afterWake === 'paused') guestPermission.status = 'paused';
      if (afterWake === 'left') guestPermission.left = true;
      if (afterWake === 'confirmed removal with the old entry still cached') guestPermission.removed = true;
      if (afterWake === 'changed member') guestPermission.availabilityOwner.memberId = 'new-member';
      if (afterWake === 'changed host') guestPermission.availabilityOwner.hostDeviceId = 'new-executor';
      originalRun.onLost('missing', { code: 'REMOTE_AGENT_EXPIRED', message: 'run collected while disconnected' });
      const events = handle.events()[Symbol.asyncIterator]();
      expect((await events.next()).value).toMatchObject({
        type: 'error',
        data: { reason: !eligible ? REMOTE_RUN_MANUAL_RECOVERY_REASON
          : claim === 'unclaimed' ? 'remote_agent_restarted' : REMOTE_RUN_ENDED_REASON },
      });
      if (afterWake === 'same active share and host after epoch changed') {
        expect(recoveryLog).toHaveBeenCalledWith('remote run recovery checking share after access epoch changed',
          expect.objectContaining({ originalEpoch: initialEpoch, currentEpoch: initialEpoch + 2,
            originalIdentity: expect.stringMatching(/^[a-f0-9]{12}$/),
            currentShareStatus: 'active', executorRef: 'executor' }));
      }
      if (eligible) {
        expect(onRemoteRunEnded).toHaveBeenCalledExactlyOnceWith('ordinary-shared-after-sleep', {
          runId: originalRun.runId, cursor: 0, nativeId: handle.id,
          deviceId: f.owner, target: f.target, shareIdentity: expect.stringMatching(/^[a-f0-9]{64}$/),
        });
      } else {
        expect(onRemoteRunEnded).not.toHaveBeenCalled();
      }
      expect(f.calls.filter(call => call.op === 'open')).toHaveLength(1);
    } finally {
      guestPermission.unavailable = false;
      guestPermission.epoch = initialEpoch;
      guestPermission.status = 'active';
      guestPermission.left = false;
      guestPermission.removed = false;
      guestPermission.availabilityOwner = originalShare;
      await handle.close();
    }
  });

  it('coalesces direct status but staggers renewals within each lease window', async () => {
    const f = fixture(); f.state.ready = true; f.state.duration = 360_000; f.state.directStatusBatch = true;
    const ids = Array.from({ length: 24 }, (_, index) => 'status-' + index);
    const startedAt = Date.now();
    const handles = await Promise.all(ids.map(id => f.open(id)));
    try {
      await vi.advanceTimersByTimeAsync(30_100);
      const reports = f.calls.filter(call => call.op.startsWith('direct-status'));
      expect(reports).toEqual([{ device: f.owner, op: 'direct-status-batch', statuses: expect.arrayContaining(
        ids.map(sessionId => ({ sessionId, running: false, generation: expect.any(String) }))) }]);
      await Promise.all(handles.map(handle => handle.send({ type: 'user', content: 'hello' })));
      expect(f.calls.filter(call => call.op === 'call' && call.method === 'send')).toHaveLength(ids.length);
      await Promise.all(handles.map(handle => handle.abort()));
      expect(f.calls.filter(call => call.op === 'call' && call.method === 'abort')).toHaveLength(ids.length);
      f.state.duration = 115_000;
      await vi.advanceTimersByTimeAsync(270_000);
      expect(f.renewals.size).toBe(ids.length);
      const first = new Map(f.renewals);
      const offsets = [...first.values()].map(at => at - startedAt);
      expect(Math.min(...offsets)).toBeGreaterThanOrEqual(240_000);
      expect(Math.max(...offsets)).toBeLessThanOrEqual(300_000);
      expect(new Set(offsets.map(ms => Math.floor(ms / 5_000))).size).toBeGreaterThanOrEqual(10);

      f.state.duration = 360_000;
      f.renewals.clear();
      await vi.advanceTimersByTimeAsync(97_000);
      expect(f.renewals.size).toBe(ids.length);
      const intervals = ids.map(id => f.renewals.get(id)! - first.get(id)!);
      expect(Math.min(...intervals)).toBeGreaterThanOrEqual(115_000 * 2 / 3);
      expect(Math.max(...intervals)).toBeLessThanOrEqual(Math.ceil(115_000 * 5 / 6));
      expect(new Set(intervals).size).toBeGreaterThan(1);
      expect(f.disposed).toEqual([]);
    } finally {
      await Promise.all(handles.map(handle => handle.close()));
    }
    expect(f.calls.filter(call => call.op === 'close')).toHaveLength(ids.length);
  });

  it.each(['owner', 'authority', 'owner-after-local-task'])('reuses a prepared Agent Net executor after losing the %s', async outage => {
    const f = fixture(); f.state.ready = true; f.state.duration = 120_000; f.state.agentNetStandby = true;
    f.state.localFirst = outage === 'owner-after-local-task';
    guestPermission.availabilityOwner = { hostDeviceId: 'owner-o', memberId: 'member', hostOnline: true };
    const source = await f.open('standby-source');
    try {
      await vi.advanceTimersByTimeAsync(10_000);
      const prepared = f.calls.find(call => call.op === 'standby-prepare');
      if (outage === 'owner-after-local-task') {
        expect(prepared?.device).toBe(f.owner);
        expect(f.calls.filter(call => call.op === 'open').map(call => call.device)).toEqual([f.owner]);
      }
      if (outage === 'authority') f.state.authorityOffline = true;
      else { f.state.ownerOffline = true; guestPermission.availabilityOwner!.hostOnline = false; }
      const first = f.calls.length;
      const handle = await f.open('standby-new');
      try {
        expect(f.calls.slice(first).filter(call => call.op === 'standby-admit' || call.op === 'open')).toEqual([
          expect.objectContaining({ device: f.target, op: 'standby-admit', sessionId: 'standby-new', sourceSessionId: prepared?.sessionId ?? 'standby-source' }),
          expect.objectContaining({ device: f.target, op: 'open' }),
        ]);
        expect(standbyPlacement.write).toHaveBeenCalledWith(expect.objectContaining({ target: f.target }), 'standby-new', expect.any(Function));
        await vi.advanceTimersByTimeAsync(110_001);
        expect(liveSharedTaskTarget('standby-new', f.owner)).toBeNull();
      } finally { await handle.close(); }
    } finally { await source.close(); }
  });

  it.each(['before-open', 'unknown-open'])('handles the durable standby placement after %s', async phase => {
    const f = fixture(); f.state.ready = true; f.state.duration = 120_000; f.state.agentNetStandby = true;
    standbyPlacement.real = true;
    guestPermission.availabilityOwner = { hostDeviceId: 'owner-o', memberId: 'member', hostOnline: true };
    const source = await f.open('placement-source');
    try {
      f.state.ownerOffline = true;
      guestPermission.availabilityOwner.hostOnline = false;
      if (phase === 'before-open') f.state.localFailure = 'fixture preparation failed';
      else f.state.loseOpenAck = true;
      await expect(f.open('placement-task')).rejects.toThrow();
      const location = await readAgentNetStandbyPlacement('startup-budget', 'placement-task');
      if (phase === 'unknown-open') {
        expect(location).toMatchObject({ target: f.target, admissionId: expect.any(String) });
        expect(f.calls.filter(call => call.op === 'direct-release' && call.device === f.target)).toHaveLength(0);
        f.state.loseOpenAck = false;
        const retryFrom = f.calls.length;
        const retry = await f.open('placement-task');
        try {
          expect(f.calls.slice(retryFrom).map(call => call.device)).not.toContain(f.owner);
          expect(f.calls.slice(retryFrom).filter(call => ['open', 'allocate', 'standby-admit'].includes(call.op)))
            .toEqual([expect.objectContaining({ device: f.target, op: 'open' })]);
        } finally { await retry.close(); }
      } else {
        expect(location).toBeUndefined();
        expect(f.calls.filter(call => call.op === 'direct-release' && call.device === f.target)).toEqual([
          expect.objectContaining({ sessionId: 'placement-task', generation: expect.any(String) }),
        ]);
        f.state.localFailure = '';
        f.state.ownerOffline = false;
        guestPermission.availabilityOwner.hostOnline = true;
        const retry = await f.open('placement-task');
        await retry.close();
        expect(f.calls.filter(call => call.op === 'allocate' && call.sessionId === 'placement-task')).toHaveLength(1);
        expect(f.calls.filter(call => call.op === 'direct-locate' && call.sessionId === 'placement-task')).toHaveLength(0);
      }
    } finally { await source.close(); }
  });

  it('honors an authorized handoff from the standby after the owner recovers', async () => {
    const f = fixture(); f.state.ready = true;
    standbyPlacement.real = true;
    guestPermission.availabilityOwner = { hostDeviceId: 'owner-o', memberId: 'member', hostOnline: true };
    const sessionId = 'placement-switch';
    const location = () => readAgentNetStandbyPlacement('startup-budget', sessionId);
    const token = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    await rememberAgentNetStandbyPlacement({
      shareId: 'startup-budget', memberId: 'member', ownerDeviceId: 'owner-o', target: f.target, admissionId: f.generation,
    }, sessionId, () => {});
    f.guestSwitch.offer(sessionId, token);
    expect(f.guestSwitch.claim(sessionId)).toBe(true);
    await expect(f.open(sessionId)).rejects.toThrow('does not support confirmed standby task handoff');
    expect(f.calls.some(call => call.op === 'open')).toBe(false);
    f.state.agentNetStandby = true;
    f.state.rejectHandoff = true;
    await expect(f.open(sessionId)).rejects.toThrow('could not be confirmed');
    expect(await location()).toMatchObject({ target: f.target });
    expect(f.guestSwitch.takeForOpen(sessionId)).toBe(token);
    f.state.rejectHandoff = false;
    standbyPlacement.failClear = true;
    await expect(f.open(sessionId)).rejects.toThrow('Could not update the shared task location after handoff');
    expect(await location()).toMatchObject({ target: f.target });
    expect(f.guestSwitch.takeForOpen(sessionId)).toBe(token);
    standbyPlacement.failClear = false;
    const fresh = await f.open(sessionId);
    try {
      const opens = f.calls.filter(call => call.op === 'open');
      expect(opens.map(call => call.device)).toEqual([f.owner, f.owner, f.owner]);
      expect(opens[2]).toMatchObject({ payload: { json: { groupSwitchToken: token, requireGroupSwitchToken: true } } });
      expect(await location()).toBeUndefined();
      expect(f.guestSwitch.takeForOpen(sessionId)).toBeUndefined();
    } finally { await fresh.close(); }
  });

  it.each(['offline', 'denied', 'closed', 'revoked'])(
    'uses standby only for an online owner transport failure before allocation (%s)', async mode => {
      const f = fixture(); f.state.ready = true;
      guestPermission.availabilityOwner = { hostDeviceId: 'owner-o', hostOnline: true, standbyOnline: true };
      vi.spyOn(availability, 'lookupShareAvailability').mockResolvedValue(null);
      const allocate = vi.spyOn(availability, 'allocateShareAvailability').mockResolvedValue({
        deviceId: 'executor-m', generation: f.generation, leaseDurationMs: 30_000,
      });
      vi.spyOn(availability, 'reportShareAvailabilityStatus').mockResolvedValue(undefined);
      historyOpenLink.mockImplementation(async peer => {
        if (peer !== providerShareHostPeer('startup-budget', 'owner-o')) return;
        if (mode === 'closed') historyCloseEpoch.mockReturnValue(1);
        if (mode === 'revoked') guestPermission.epoch++;
        throw Object.assign(new Error('owner link unavailable'), { code: mode === 'denied' ? 'ACCESS_REVOKED' : 'DEVICE_OFFLINE' });
      });
      if (mode === 'offline') {
        const handle = await f.open('pending');
        expect(f.calls.filter(call => call.op === 'open').map(call => call.device)).toEqual([f.target]);
        expect(allocate).toHaveBeenCalledExactlyOnceWith('startup-budget', 'pending', 'codex', 'm');
        expect(f.calls.some(call => call.op === 'allocate')).toBe(false);
        await handle.close();
      } else {
        await expect(f.open('pending')).rejects.toThrow();
        expect(allocate).not.toHaveBeenCalled();
        expect(f.calls.some(call => call.op === 'open')).toBe(false);
      }
    },
  );

  it.each(['MCP preparation', 'startup confirmation'] as const)('rejects the standby after the owner link closes during %s', async stage => {
    const f = fixture(); f.state.ready = stage === 'MCP preparation'; f.state.blockPrepare = f.state.ready;
    guestPermission.availabilityOwner = { hostDeviceId: 'owner-o', hostOnline: true, standbyOnline: true };
    vi.spyOn(availability, 'lookupShareAvailability').mockResolvedValue(null);
    vi.spyOn(availability, 'allocateShareAvailability').mockResolvedValue({
      deviceId: 'executor-m', generation: f.generation, leaseDurationMs: 30_000,
    });
    const release = vi.spyOn(availability, 'reportShareAvailabilityStatus').mockResolvedValue(undefined);
    const ownerPeer = providerShareHostPeer('startup-budget', 'owner-o');
    historyOpenLink.mockImplementation(async peer => {
      if (peer === ownerPeer) throw Object.assign(new Error('owner link unavailable'), { code: 'DEVICE_OFFLINE' });
    });
    let live: Awaited<ReturnType<typeof f.open>> | undefined;
    const pending = f.open().then(handle => { live = handle; return undefined; }, error => error);
    try {
      await vi.waitFor(() => expect(stage === 'MCP preparation' ? f.state.preparing : f.runs.size === 1).toBe(true), { interval: 1 });
      historyCloseEpoch.mockImplementation(peer => peer === ownerPeer ? 1 : 0);
      expect(historyCloseEpoch(ownerPeer)).toBe(1);
      f.prepare.resolve();
      for (const run of f.runs.values()) f.started(run);
      expect(String(await pending)).toContain('[LINK_NOT_OPEN]');
      if (stage === 'MCP preparation') expect(f.calls.filter(call => call.op === 'open' || call.op === 'upload')).toEqual([]);
      else {
        expect(f.calls.filter(call => call.op === 'open')).toHaveLength(1);
        expect(f.calls.filter(call => call.op === 'close')).toHaveLength(1);
      }
      expect(f.disposed).toEqual(['pending']);
      expect(release).toHaveBeenCalledWith('startup-budget', 'pending', f.generation, false);
    } finally {
      f.prepare.resolve();
      await live?.close({ reason: 'account-boundary' });
    }
  });

  it.each(['owner close', 'access epoch'] as const)('cancels an unconfirmed standby immediately on %s', async boundary => {
    const f = fixture();
    const sibling = await f.open('sibling', 'ordinary-device');
    const siblingRun = [...f.runs.values()][0]!;
    f.state.blockClose = true;
    guestPermission.availabilityOwner = { hostDeviceId: 'owner-o', hostOnline: true, standbyOnline: true };
    vi.spyOn(availability, 'lookupShareAvailability').mockResolvedValue(null);
    vi.spyOn(availability, 'allocateShareAvailability').mockResolvedValue({
      deviceId: 'executor-m', generation: f.generation, leaseDurationMs: 30_000,
    });
    const release = vi.spyOn(availability, 'reportShareAvailabilityStatus').mockResolvedValue(undefined);
    const ownerPeer = providerShareHostPeer('startup-budget', 'owner-o');
    historyOpenLink.mockImplementation(async peer => {
      if (peer === ownerPeer) throw Object.assign(new Error('owner link unavailable'), { code: 'DEVICE_OFFLINE' });
    });
    let rejected: unknown;
    let live: Awaited<ReturnType<typeof f.open>> | undefined;
    const pending = f.open().then(handle => { live = handle; }, error => { rejected = error; });
    try {
      await vi.waitFor(() => expect(f.runs.size).toBe(2), { interval: 1 });
      const run = [...f.runs.values()].find(item => item !== siblingRun)!;
      for (const listener of historyCloseListeners) listener('unrelated-peer');
      for (const listener of guestPermission.listeners) listener();
      await flush();
      expect(rejected).toBeUndefined();
      expect(release).not.toHaveBeenCalled();
      if (boundary === 'owner close') {
        historyCloseEpoch.mockImplementation(peer => peer === ownerPeer ? 1 : 0);
        for (const listener of historyCloseListeners) listener(ownerPeer);
      } else {
        guestPermission.epoch++;
        for (const listener of guestPermission.listeners) listener();
      }
      await flush();
      expect(String(rejected)).toContain(boundary === 'owner close' ? '[LINK_NOT_OPEN]' : 'permission changed');
      expect(f.calls.filter(call => call.op === 'close')).toEqual([
        expect.objectContaining({ device: f.target, runId: run.runId }),
      ]);
      expect(f.disposed).toEqual(['pending']);
      expect(release).toHaveBeenCalledExactlyOnceWith('startup-budget', 'pending', f.generation, false);
      expect(historyCloseListeners.size).toBe(0);
      expect(guestPermission.listeners.size).toBe(0);
      f.started(run);
      await flush();
      expect(live).toBeUndefined();
      expect(liveSharedTaskTarget('pending', f.owner)).toBeNull();
      await sibling.setModel?.('still-live');
      expect(f.calls.filter(call => call.op === 'open')).toHaveLength(2);
    } finally {
      cancelPendingRemoteStart('pending');
      f.pendingClose.resolve();
      await pending;
      await live?.close({ reason: 'account-boundary' });
      await sibling.close({ reason: 'account-boundary' });
    }
  });

  it.each([false, true])('renews during an unsettled send without extending an offline grant: ownerOffline=%s', async ownerOffline => {
    const f = fixture(); f.state.ready = true; f.state.duration = 90_000; f.state.holdSend = true;
    const handle = await f.open();
    let sendSettled = false;
    const sending = handle.send({ type: 'user', content: 'long running turn' }).finally(() => { sendSettled = true; });
    const outcome = sending.catch(() => undefined);
    try {
      await flush();
      expect(f.calls.filter(call => call.op === 'call')).toHaveLength(1);
      f.state.ownerOffline = ownerOffline;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sendSettled).toBe(false);
      expect(f.calls.filter(call => call.op === 'allocate')).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(31_000);
      if (ownerOffline) {
        expect(f.disposed).toContain('pending');
        expect(liveSharedTaskTarget('pending', f.owner)).toBeNull();
      } else {
        expect(f.disposed).toEqual([]);
        expect(liveSharedTaskTarget('pending', f.owner)).toBe(f.target);
        expect(sendSettled).toBe(false);
      }
      expect(f.calls.filter(call => call.op === 'call')).toHaveLength(1);
      expect(f.calls.filter(call => call.op === 'open')).toHaveLength(1);
    } finally {
      f.state.ownerOffline = false;
      await handle.close({ reason: 'account-boundary' });
      await outcome;
    }
  });

  it('renews before a lease deadline when the renewal window falls between ticks', async () => {
    const f = fixture(); f.state.ready = true; f.state.duration = 180_000;
    const handle = await f.open();
    try {
      f.state.duration = 115_000;
      await vi.advanceTimersByTimeAsync(120_000);
      expect(f.calls.filter(call => call.op === 'allocate')).toHaveLength(2);

      f.state.duration = 1_800_000;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.calls.filter(call => call.op === 'allocate')).toHaveLength(2);

      await vi.advanceTimersByTimeAsync(17_000);
      expect(f.calls.filter(call => call.op === 'allocate')).toHaveLength(3);
      expect(f.disposed).toEqual([]);
    } finally {
      await handle.close({ reason: 'account-boundary' });
    }
  });

  it('renews a short initial lease before expiry without direct status batching or standby', async () => {
    const f = fixture();
    f.state.ready = true;
    f.state.directStatusBatch = false;
    f.state.agentNetStandby = false;
    f.state.duration = 45_000;
    const handle = await f.open('short-initial-lease');
    try {
      f.state.duration = 1_800_000;
      await vi.advanceTimersByTimeAsync(46_000);
      expect(f.calls.filter(call => call.op === 'allocate')).toHaveLength(2);
      expect(liveSharedTaskTarget('short-initial-lease', f.owner)).toBe(f.target);
      expect(f.disposed).toEqual([]);
    } finally {
      await handle.close({ reason: 'account-boundary' });
    }
  });

  it('reschedules renewal when a model change shortens the lease inside an active timer window', async () => {
    const f = fixture();
    f.state.ready = true;
    f.state.directStatusBatch = false;
    f.state.agentNetStandby = false;
    f.state.duration = 180_000;
    const handle = await f.open('shortened-by-set-model');
    try {
      await vi.advanceTimersByTimeAsync(5_000);
      f.state.duration = 45_000;
      await handle.setModel!('m2');
      f.state.duration = 1_800_000;
      await vi.advanceTimersByTimeAsync(46_000);
      expect(f.calls.filter(call => call.op === 'allocate')).toHaveLength(3);
      expect(liveSharedTaskTarget('shortened-by-set-model', f.owner)).toBe(f.target);
      expect(f.disposed).toEqual([]);
    } finally {
      await handle.close({ reason: 'account-boundary' });
    }
  });

  it('keeps the changing model grant until its RPC settles before renewing again', async () => {
    const f = fixture(); f.state.ready = true; f.state.duration = 360_000; f.state.holdModel = true;
    const handle = await f.open();
    await vi.advanceTimersByTimeAsync(30_000);
    const changing = handle.setModel!('m2');
    const outcome = changing.catch(() => undefined);
    try {
      await flush();
      expect(f.calls.filter(call => call.op === 'allocate').map(call => call.model)).toEqual(['m', 'm2']);
      await vi.advanceTimersByTimeAsync(270_000);
      expect(f.calls.filter(call => call.op === 'allocate').map(call => call.model)).toEqual(['m', 'm2']);
      const call = f.calls.find(call => call.op === 'call' && call.method === 'setModel')!;
      f.emit(f.runs.get(call.runId!)!, { t: 'result', callId: call.callId, ok: true, value: null });
      await changing;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.calls.filter(call => call.op === 'allocate').map(call => call.model)).toEqual(['m', 'm2', 'm2']);
      expect(f.disposed).toEqual([]);
    } finally {
      await handle.close({ reason: 'account-boundary' });
      await outcome;
    }
  });

  it.each(['quota', 'auth', 'legacy-message', 'legacy-owner', 'no-spare', 'revoked', 'cancelled', 'takeover'] as const)(
    'recovers a confirmed native startup failure without replaying its native ID: %s', async mode => {
      const f = fixture(); f.state.duration = 60_000;
      f.state.startFailure = mode === 'auth' ? '[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] login required'
        : mode === 'legacy-message' ? 'The task subscription account requires login or quota reset'
          : '[SUBSCRIPTION_ACCOUNT_LIMITED] usage window exhausted; resets_at: 2000000000000';
      const row = { agentKind: 'codex', model: 'm', providerId: 'openai', agentDeviceId: f.owner,
        sdkSessionId: 'native-only-on-m' as string | null, remoteHostId: null, status: 'active', workingDir: project };
      const service = createProviderGroupService({
        guestSwitch: f.guestSwitch, directGuestSession: liveDirectGuestSession,
        readSessionRow: async () => row, readBinding: () => null, now: () => Date.now(), log: historyLogger,
        router: { resetTurn() {} },
      } as unknown as ProviderGroupServiceDeps);
      const failure = await f.open('historical', f.owner, 'm', row.sdkSessionId!).catch(error => error);
      expect(failure).toBeInstanceOf(AgentStartupStoppedError);
      expect(failure.message).toBe(f.state.startFailure);
      expect(f.calls.some(call => call.op === 'direct-release')).toBe(false);
      expect(service.mayHandleTurnError('historical', { message: f.state.startFailure })).toBe(true);
      f.state.switchAvailable = mode !== 'no-spare';
      f.state.legacySwitch = mode === 'legacy-owner';
      f.state.pauseSwitch = ['revoked', 'cancelled', 'takeover'].includes(mode);
      const pending = service.prepareGuestStartSwitch('historical');
      await flush();
      if (mode === 'revoked') guestPermission.epoch++;
      if (mode === 'cancelled') cancelPendingRemoteStart('historical');
      if (mode === 'takeover') service.noteUserAction('historical');
      f.allocation.resolve();
      const recovery = await pending;
      const canRecover = ['quota', 'auth', 'legacy-message'].includes(mode);
      expect(!!recovery).toBe(canRecover);
      const switches = f.calls.filter(call => call.op === 'direct-switch');
      expect(switches).toEqual([expect.objectContaining({ device: f.owner, sessionId: 'historical', generation: f.generation })]);
      if (recovery) {
        expect(recovery.isCurrent()).toBe(true);
        expect(f.guestSwitch.takeForOpen('historical')).toBeTruthy();
        let handoff = '';
        const boundary = vi.fn(async () => 'boundary');
        await relocateForFreshStart({
          getSessionRow: async () => ({ ...row }) as never,
          listMessagesForHandoff: async () => [{ role: 'user', content: 'keep the completed diagnosis', createdAt: 1 }],
          applyAgentSwitchToDb: async (_id, patch) => { Object.assign(row, patch); },
          setSessionProvider() {}, insertBoundaryMessage: boundary,
          setPendingHandoff: (_id, text) => { handoff = text; },
          applyResumeFallbackAtomically: async () => {}, log: historyLogger,
        }, { sessionId: 'historical', agentDeviceId: f.owner, providerId: 'openai', sharedRelocation: true,
          assertCurrent: () => { if (!recovery.isCurrent()) throw new Error('recovery superseded'); } });
        expect(row.sdkSessionId).toBeNull();
        expect(handoff).toContain('keep the completed diagnosis');
        expect(boundary).toHaveBeenCalledWith('historical', expect.objectContaining({
          fromSdkSessionId: 'native-only-on-m', nativeHistory: 'fallback', handoff,
        }));
        recovery.dispose();
        f.state.startFailure = ''; f.state.ready = true;
        const handle = await f.open('historical');
        expect(f.calls.filter(call => call.op === 'open').map(call => call.device)).toEqual([f.target, f.owner]);
        expect(f.calls.filter(call => call.op === 'open').at(-1)).toMatchObject({ payload: { json: {
          groupSwitchToken: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', options: { model: 'm' },
        } } });
        await handle.close();
      } else {
        expect(f.guestSwitch.takeForOpen('historical')).toBeUndefined();
        expect(f.calls.filter(call => call.op === 'open')).toHaveLength(1);
      }
      expect(f.calls.filter(call => call.op === 'direct-release')).toEqual([
        expect.objectContaining({ generation: f.generation, sessionId: 'historical' }),
      ]);
      expect(liveDirectGuestSession('historical')).toBeNull();
    },
  );

  it.each(['authorization-unknown', 'capability-offline', 'owner-offline', 'allocation-denied', 'no-spare', 'revoked', 'cancelled', 'takeover'] as const)(
    'switches a historical direct task in-group after pre-open restore failure: %s', async mode => {
      const f = fixture(); f.state.duration = 60_000;
      const restoreError = mode === 'authorization-unknown'
        ? sharedTaskRecoveryError('authorization', 'unknown')
        : mode === 'capability-offline'
          ? sharedTaskRecoveryError('capability', 'offline', { code: 'DEVICE_OFFLINE' })
          : mode === 'owner-offline'
            ? sharedTaskRecoveryError('owner', 'timeout', { code: 'DEVICE_OFFLINE' })
            : mode === 'allocation-denied'
              ? sharedTaskRecoveryError('allocation', 'denied')
              : sharedTaskRecoveryError('authorization', 'unknown');
      historyInvoke.mockImplementation(async (device: string, _channel: string, args: unknown[]) => {
        const req = args[0] as { op: string };
        if (req.op === 'direct-locate') {
          if (mode === 'owner-offline') throw Object.assign(new Error('owner offline'), { code: 'DEVICE_OFFLINE' });
          return { ok: true, result: { deviceId: 'executor-m', agentKind: 'codex' } };
        }
        if (req.op === 'allocate') throw restoreError;
        return { ok: true, result: {} };
      });
      const row = { agentKind: 'codex', model: 'm', providerId: 'openai', agentDeviceId: f.owner,
        sdkSessionId: 'native-only-on-m' as string | null, remoteHostId: null, status: 'active', workingDir: project };
      const service = createProviderGroupService({
        guestSwitch: f.guestSwitch, directGuestSession: liveDirectGuestSession,
        readSessionRow: async () => row, readBinding: () => null, now: () => Date.now(), log: historyLogger,
        router: { resetTurn() {} },
      } as unknown as ProviderGroupServiceDeps);
      const failed = expect(f.open('historical-restore', f.owner, 'm', row.sdkSessionId!,
        mode === 'owner-offline' ? 1_250 : undefined)).rejects.toThrow(restoreError.message);
      if (mode === 'owner-offline') await vi.advanceTimersByTimeAsync(2_000);
      await failed;
      const eligible = !['owner-offline', 'allocation-denied'].includes(mode);
      expect(liveDirectGuestSession('historical-restore') !== null).toBe(eligible);
      f.state.switchAvailable = mode !== 'no-spare';
      f.state.pauseSwitch = ['revoked', 'cancelled', 'takeover'].includes(mode);
      const pending = service.prepareGuestStartSwitch('historical-restore');
      await flush();
      if (mode === 'revoked') guestPermission.epoch++;
      if (mode === 'cancelled') cancelPendingRemoteStart('historical-restore');
      if (mode === 'takeover') service.noteUserAction('historical-restore');
      f.allocation.resolve();
      const recovery = await pending;
      const canRecover = ['authorization-unknown', 'capability-offline'].includes(mode);
      expect(!!recovery).toBe(canRecover);
      if (eligible) {
        expect(f.calls.filter(call => call.op === 'direct-switch')).toEqual([
          expect.objectContaining({ device: f.owner, sessionId: 'historical-restore' }),
        ]);
      } else {
        expect(f.calls.some(call => call.op === 'direct-switch')).toBe(false);
      }
      if (recovery) {
        expect(recovery.isCurrent()).toBe(true);
        let handoff = '';
        await relocateForFreshStart({
          getSessionRow: async () => ({ ...row }) as never,
          listMessagesForHandoff: async () => [{ role: 'user', content: 'preserve cleanup context', createdAt: 1 }],
          applyAgentSwitchToDb: async (_id, patch) => { Object.assign(row, patch); },
          setSessionProvider() {}, insertBoundaryMessage: vi.fn(async () => 'boundary'),
          setPendingHandoff: (_id, text) => { handoff = text; },
          applyResumeFallbackAtomically: async () => {}, log: historyLogger,
        }, { sessionId: 'historical-restore', agentDeviceId: f.owner, providerId: 'openai', sharedRelocation: true,
          assertCurrent: () => { if (!recovery.isCurrent()) throw new Error('recovery superseded'); } });
        expect(row.sdkSessionId).toBeNull();
        expect(handoff).toContain('preserve cleanup context');
        recovery.dispose();
        f.state.ready = true;
        const handle = await f.open('historical-restore');
        expect(f.calls.filter(call => call.op === 'open').at(-1)).toMatchObject({
          device: f.owner,
          payload: { json: { groupSwitchToken: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', options: { model: 'm' } } },
        });
        await handle.close();
      } else {
        expect(f.guestSwitch.takeForOpen('historical-restore')).toBeUndefined();
      }
      expect(liveDirectGuestSession('historical-restore')).toBeNull();
    },
  );

  it('clears a retained historical grant when a switched open hands off through O', async () => {
    const f = fixture(); f.state.ready = true; f.state.duration = 30 * 60_000;
    const first = await f.open('retained-switch');
    await first.close({ reason: 'navigation' });
    historyInvoke.mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 'DEVICE_OFFLINE' }));
    const row = { agentKind: 'codex', model: 'm', providerId: 'openai', agentDeviceId: f.owner,
      sdkSessionId: 'native-only-on-m' as string | null, remoteHostId: null, status: 'active', workingDir: project };
    const service = createProviderGroupService({
      guestSwitch: f.guestSwitch, directGuestSession: liveDirectGuestSession,
      readSessionRow: async () => row, readBinding: () => null, now: () => Date.now(), log: historyLogger,
      router: { resetTurn() {} },
    } as unknown as ProviderGroupServiceDeps);
    await expect(f.open('retained-switch', f.owner, 'm', row.sdkSessionId!))
      .rejects.toThrow('[SHARED_TASK_RECOVERY_offline] [SHARED_TASK_STAGE_capability]');
    f.state.switchAvailable = true;
    const recovery = await service.prepareGuestStartSwitch('retained-switch');
    expect(recovery).not.toBeNull();
    recovery!.dispose();
    const switched = await f.open('retained-switch');
    await switched.close({ reason: 'navigation' });
    historyInvoke.mockResolvedValueOnce({ ok: true, result: null });
    const reopened = await f.open('retained-switch', f.owner, 'm', 'native-on-m2');
    expect(f.calls.filter(call => call.op === 'open').at(-1)?.device).toBe(f.owner);
    await reopened.close();
  });

  it('does not turn a local preparation error into executor failure evidence', async () => {
    const f = fixture();
    f.state.localFailure = 'The task subscription account requires login or quota reset';
    await expect(f.open('historical', f.owner, 'm', 'native-only-on-m')).rejects.toThrow(f.state.localFailure);
    expect(liveDirectGuestSession('historical')).toBeNull();
    expect(f.calls.some(call => call.op === 'open' || call.op === 'direct-switch')).toBe(false);
    expect(f.calls.filter(call => call.op === 'direct-release')).toEqual([
      expect.objectContaining({ generation: f.generation }),
    ]);
  });

  it.each(['AgentStartupCleanupPendingError', 'Error'])(
    'does not relocate an unconfirmed native process after %s', async name => {
      const f = fixture();
      f.state.startFailure = '[SUBSCRIPTION_ACCOUNT_LIMITED] usage window exhausted';
      f.state.startFailureName = name;
      await expect(f.open('historical', f.owner, 'm', 'native-only-on-m')).rejects.toThrow('usage window');
      expect(liveDirectGuestSession('historical')).toBeNull();
      expect(f.calls.some(call => call.op === 'direct-switch')).toBe(false);
    },
  );

  it('does not recreate a recovery grant after explicit link close during M startup', async () => {
    const f = fixture();
    f.state.startFailure = '[SUBSCRIPTION_ACCOUNT_LIMITED] usage window exhausted';
    f.state.closeLinkOnFailure = true;
    await expect(f.open('historical', f.owner, 'm', 'native-only-on-m')).rejects.toThrow('usage window');
    expect(liveDirectGuestSession('historical')).toBeNull();
    expect(f.calls.some(call => call.op === 'direct-switch')).toBe(false);
    expect(f.calls.filter(call => call.op === 'direct-release')).toEqual([
      expect.objectContaining({ generation: f.generation }),
    ]);
  });

  it('retires only the failed startup generation when a new open takes over', async () => {
    const f = fixture(); f.state.duration = 60_000;
    f.state.startFailure = '[SUBSCRIPTION_ACCOUNT_LIMITED] usage window exhausted';
    await expect(f.open('historical', f.owner, 'm', 'native-only-on-m')).rejects.toThrow('usage window');
    const old = liveDirectGuestSession('historical')!.captureRecovery!()!;
    f.state.startFailure = ''; f.state.ready = true;
    const handle = await f.open('historical', f.owner, 'm', 'native-only-on-m');
    try {
      expect(old.isCurrent()).toBe(false);
      expect(await old.requestSwitch()).toBeUndefined();
      old.dispose!();
      expect(f.calls.filter(call => call.op === 'direct-release')).toEqual([
        expect.objectContaining({ generation: f.generation }),
      ]);
      expect(f.calls.some(call => call.op === 'direct-switch')).toBe(false);
      expect(liveDirectGuestSession('historical')?.captureRecovery?.()?.isCurrent()).toBe(true);
    } finally { await handle.close({ reason: 'account-boundary' }); }
  });

  it.each([
    ['codex', 'handle'], ['codex', 'snapshot'], ['codex', 'early state'], ['codex', 'none'],
    ['pi', 'handle'], ['pi', 'none'], ['claude-code', 'unconfirmed'], ['claude-code', 'none'],
  ] as const)('checks strict shared %s resume before rewind (mismatch in %s)', async (kind, mismatch) => {
    const f = fixture();
    f.state.agentKind = kind;
    f.state.duration = 60_000;
    const opening = f.start({ agentKind: kind, deviceId: f.owner, options: {
      sessionId: 'historical', workingDir: project, model: 'm', resumeSessionId: 'native-original',
      vendorOptions: { _cindyRequireNativeResume: true },
    } });
    await vi.waitFor(() => expect(f.runs.size).toBe(1), { interval: 1 });
    const run = [...f.runs.values()][0]!;
    expect(f.openOptions[0]?.resumeSessionId).toBe('native-original');
    if (mismatch === 'early state') f.emit(run, { t: 'state', state: { id: 'fresh-thread' } });
    f.emit(run, { t: 'started', handle: {
      id: mismatch === 'handle' ? 'fresh-thread' : 'native-original', model: 'm',
      ...(kind === 'claude-code' && mismatch !== 'unconfirmed' ? { nativeResumeConfirmed: true } : {}),
      methods: ['commitRewindFiles'], state: { id: mismatch === 'snapshot' ? 'fresh-thread' : 'native-original' },
    } });
    if (mismatch !== 'none') {
      await expect(opening).rejects.toThrow('REMOTE_AGENT_HISTORY_UNAVAILABLE');
      expect(f.calls.filter(call => call.op === 'close').map(call => call.runId)).toEqual([run.runId]);
      expect(f.mcpSessionCount()).toBe(0);
      expect(f.wireCalls).toEqual([]);
      return;
    }
    const handle = await opening;
    try {
      const boundary = kind === 'claude-code' ? undefined : { tailTurnsToDrop: 1, lastTurnId: 'prior-turn' };
      const prior = kind === 'claude-code' ? 'previous-assistant' : '';
      await handle.commitRewindFiles!('', prior, boundary);
      expect(f.wireCalls).toEqual([{ method: 'commitRewindFiles', args: ['', prior, boundary ?? null] }]);
    } finally { await handle.close(); }
  });

  it('reopens native history on its original M during an O outage without renewing the original grant', async () => {
    const f = fixture(); f.state.ready = true; f.state.duration = 10 * 60_000;
    const first = await f.open('historical');
    await first.close({ reason: 'navigation' });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    f.state.ownerOffline = true;
    const before = f.calls.length;
    const resumed = await f.open('historical', f.owner, 'm', 'native-only-on-m');
    expect(f.calls.slice(before).some(call => call.device === f.owner)).toBe(false);
    expect(f.calls.filter(call => call.op === 'allocate')).toHaveLength(1);
    expect(f.calls.filter(call => call.op === 'open').map(call => call.device)).toEqual([f.target, f.target]);
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 1);
    expect(liveSharedTaskTarget('historical', f.owner)).toBeNull();
    expect(f.disposed).toEqual(['historical', 'historical']);
    await resumed.close();
  });

  it.each(['runtime-close', 'explicit-close', 'revoked', 'link-closed', 'expired', 'replaced'] as const)(
    'retains the original direct recovery grant only across runtime close: %s', async mode => {
      const f = fixture(); f.state.ready = true; f.state.duration = 60_000;
      const handle = await f.open('historical');
      const recovery = liveDirectGuestSession('historical')?.captureRecovery?.();
      expect(recovery?.isCurrent()).toBe(true);
      await handle.close({ reason: mode === 'explicit-close' ? 'account-boundary' : 'navigation' });
      expect(liveDirectGuestSession('historical')).toBeNull();
      let replacement: AgentSessionHandle | undefined;
      try {
        if (mode === 'revoked') guestPermission.epoch++;
        if (mode === 'link-closed') historyCloseEpoch.mockReturnValue(1);
        if (mode === 'expired') await vi.advanceTimersByTimeAsync(60_001);
        if (mode === 'replaced') replacement = await f.open('historical');
        expect(recovery?.isCurrent()).toBe(mode === 'runtime-close');
        if (mode !== 'runtime-close') {
          const before = f.calls.length;
          expect(await recovery?.requestSwitch()).toBeUndefined();
          expect(f.calls).toHaveLength(before);
        }
      } finally { await replacement?.close({ reason: 'account-boundary' }); }
    },
  );

  it.each(['expired', 'permission', 'completed', 'aborted'] as const)('settles a shared turn once when access ends: %s', async mode => {
    const f = fixture(); f.state.ready = true;
    const handle = await f.open('historical');
    const session = new Session({ id: 'historical', agentKind: 'codex', workDir: project,
      handle, capabilities: {} as never, logger: historyLogger as never, turnStallMs: 0 });
    const terminals: AgentEvent[] = [];
    session.onEvent(event => {
      if (event.type === 'done' || event.type === 'error') terminals.push(event);
    });
    try {
      expect(await session.send('first')).toMatchObject({ accepted: true });
      const run = [...f.runs.values()].at(-1)!;
      f.emit(run, { t: 'state', state: { turnRunning: true } });
      if (mode === 'aborted') await session.abort();
      if (mode === 'completed') f.emit(run, { t: 'event', event: { type: 'done', source: 'codex', data: {} } });
      if (mode === 'expired') {
        f.state.ownerOffline = true;
        await vi.advanceTimersByTimeAsync(2001);
      }
      else {
        guestPermission.epoch++;
        for (const listener of guestPermission.listeners) listener();
      }
      await flush();
      if (mode === 'completed') expect(terminals.map(event => event.type)).toEqual(['done']);
      else if (mode === 'aborted') expect(terminals.filter(event => event.type === 'error')).toEqual([]);
      else expect(terminals).toEqual([expect.objectContaining({ type: 'error', data: expect.objectContaining({
        isTerminal: true, reason: REMOTE_RUN_MANUAL_RECOVERY_REASON,
        remoteCloseReason: mode === 'expired' ? 'shared-grant-expired' : 'shared-permission-changed',
        message: expect.stringContaining('[REMOTE_AGENT_SHARE_UNAVAILABLE]'),
      }) })]);
      expect(f.calls.filter(call => call.method === 'send')).toHaveLength(1);
    } finally { await session.close(); }
  });

  it('does not renew a reused historical grant after its original renewal window', async () => {
    const f = fixture(); f.state.ready = true; f.state.duration = 30 * 60_000;
    const first = await f.open('history-renew'); await first.close({ reason: 'navigation' });
    await vi.advanceTimersByTimeAsync(25 * 60_000);
    const resumed = await f.open('history-renew', f.owner, 'm', 'native-only-on-m');
    expect(f.calls.filter(call => call.op === 'allocate')).toHaveLength(1);
    await resumed.close();
  });

  it('does not fall back to the online owner when the cloud assignment lookup times out', async () => {
    const f = fixture(); f.state.ready = true;
    vi.spyOn(availability, 'lookupShareAvailability').mockRejectedValueOnce(new Error('lookup timeout'));
    await expect(f.open('cloud-pinned-no-local-cache')).rejects.toThrow('lookup timeout');
    expect(f.calls.filter(call => call.op === 'allocate' || call.op === 'open')).toEqual([]);
  });

  it('reports a failed owner lookup without allocating or opening another executor', async () => {
    const f = fixture();
    historyInvoke.mockImplementation(async (_device, _channel, [request]) => {
      expect(request.op).toBe('direct-locate');
      throw Object.assign(new Error('owner unavailable'), { code: 'DEVICE_OFFLINE' });
    });
    const failed = expect(authorizeSharedTaskHistory(f.owner, 'missing-owner', 'codex', 'm',
      undefined, null, performance.now() + 1_250))
      .rejects.toThrow('[SHARED_TASK_RECOVERY_timeout] [SHARED_TASK_STAGE_owner] [SHARED_TASK_CODE_DEVICE_OFFLINE]');
    await vi.advanceTimersByTimeAsync(2_000);
    await failed;
    expect(historyInvoke.mock.calls.length).toBeGreaterThan(1);
    expect(f.calls.filter(call => call.op === 'allocate' || call.op === 'open')).toHaveLength(0);
  });

  it('keeps a historical grant through a transient M probe failure', async () => {
    const f = fixture(); f.state.ready = true; f.state.duration = 30 * 60_000;
    const first = await f.open('history-transient'); await first.close({ reason: 'navigation' });
    historyInvoke.mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 'DEVICE_OFFLINE' }));
    await expect(f.open('history-transient', f.owner, 'm', 'native-only-on-m'))
      .rejects.toThrow('[SHARED_TASK_RECOVERY_offline] [SHARED_TASK_STAGE_capability] [SHARED_TASK_CODE_DEVICE_OFFLINE]');
    expect(f.calls.filter(call => call.op === 'allocate')).toHaveLength(1);
    f.state.ownerOffline = true;
    const resumed = await f.open('history-transient', f.owner, 'm', 'native-only-on-m');
    expect(f.calls.filter(call => call.op === 'allocate')).toHaveLength(1);
    await resumed.close();
  });

  it.each(['INVOKE_TIMEOUT', 'TIMEOUT', 'DEVICE_UNRESPONSIVE', 'LINK_NOT_OPEN'])(
    'reauthorizes the original historical executor after a %s caps failure without extending retention', async code => {
      const f = fixture(); f.state.ready = true; f.state.duration = 10 * 60_000;
      const first = await f.open('historical'); await first.close({ reason: 'navigation' });
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      f.state.duration = 30 * 60_000;
      historyInvoke.mockRejectedValueOnce(Object.assign(
        new Error(code === 'LINK_NOT_OPEN' ? 'control link closed by peer' : 'no link-accept within 30000ms'),
        { code },
      ));
      const opensBefore = historyOpenLink.mock.calls.length;
      historyOpenLink.mockRejectedValueOnce(Object.assign(
        new Error(code === 'LINK_NOT_OPEN' ? 'control link closed by peer' : 'pre-grant handshake timed out'),
        { code: code === 'LINK_NOT_OPEN' ? 'LINK_NOT_OPEN' : 'TIMEOUT' },
      ));
      const resumed = await f.open('historical', f.owner, 'm', 'native-only-on-m');
      expect(historyOpenLink.mock.calls.length - opensBefore).toBe(2);
      expect(f.calls.filter(call => call.op === 'allocate')).toHaveLength(2);
      expect(f.calls.filter(call => call.op === 'allocate').at(-1)).toMatchObject({
        device: f.owner, preferredExecutorDeviceId: 'executor-m', sessionId: 'historical', model: 'm',
      });
      expect(f.calls.filter(call => call.op === 'open').map(call => call.device)).toEqual([f.target, f.target]);
      expect(f.calls.filter(call => call.op === 'open').at(-1)).toMatchObject({
        payload: { json: { options: { resumeSessionId: 'native-only-on-m' } } },
      });
      await vi.advanceTimersByTimeAsync(8 * 60_000 + 1);
      expect(liveSharedTaskTarget('historical', f.owner)).toBeNull();
      expect(f.disposed).toEqual(['historical', 'historical']);
      await resumed.close();
    },
  );

  it('does not reauthorize LINK_NOT_OPEN when local close invalidated the retained grant', async () => {
    const f = fixture(); f.state.ready = true; f.state.duration = 10 * 60_000;
    const first = await f.open('historical-local-close'); await first.close({ reason: 'navigation' });
    historyInvoke.mockImplementationOnce(async () => {
      historyCloseEpoch.mockReturnValue(1);
      throw new DeviceLinkError('LINK_NOT_OPEN', 'link closed locally');
    });
    await expect(f.open('historical-local-close', f.owner, 'm', 'native-only-on-m'))
      .rejects.toThrow('[SHARED_TASK_RECOVERY_relay] [SHARED_TASK_STAGE_capability] [SHARED_TASK_CODE_LINK_NOT_OPEN]');
    expect(f.calls.filter(call => call.op === 'allocate')).toHaveLength(1);
    expect(f.calls.filter(call => call.op === 'open')).toHaveLength(1);
  });

  it('recovers a circuit-open idle delegated executor on demand for a fresh task allocation', async () => {
    const f = fixture(); f.state.ready = true;
    const rawInvoke = historyInvoke.getMockImplementation()!;
    let trackerNow = 1_000_000;
    const probeInvoke = vi.fn(async (deviceId: string, channel: string, args: unknown[]) => {
      const res = await rawInvoke(deviceId, channel, args);
      if (!res.ok) throw new DeviceLinkError((res.error?.code ?? 'IPC_ERROR') as never, res.error?.message ?? 'failed');
      return res.result;
    });
    const tracker = createResponsivenessTracker({
      probeInvoke,
      onUnresponsiveChanged: () => undefined,
      isProbeEligible: (deviceId) => isProviderShareHostProbeEligible(deviceId, {
        findActiveShare: () => ({ status: 'active', hostDeviceId: 'owner-o' }),
        hasActiveDirectTarget: hasActiveSharedTaskTarget,
      }),
      now: () => trackerNow,
    });
    for (let i = 0; i < BREAKER_FAILURE_THRESHOLD; i++) {
      await expect(tracker.guardInvoke(f.target, REMOTE_AGENT_CHANNEL, async () => {
        throw new DeviceLinkError('INVOKE_TIMEOUT', 'executor timed out');
      })).rejects.toMatchObject({ code: 'INVOKE_TIMEOUT' });
      trackerNow += 1_100;
    }
    expect(tracker.isUnresponsive(f.target)).toBe(true);
    trackerNow += BREAKER_PROBE_BACKOFF_BASE_MS;

    tracker.probeTick();
    expect(probeInvoke).not.toHaveBeenCalled();

    historyOpenLink.mockImplementation(async (peer: string) => {
      if (tracker.isUnresponsive(peer)) await tracker.probeDevice(peer);
      await tracker.guardInvoke(peer, OPEN_LINK_OBSERVATION_CHANNEL, async () => undefined);
    });
    const guardedInvoke = vi.fn((device: string, channel: string, args: unknown[], options?: unknown) =>
      device === f.target
        ? tracker.guardInvoke(device, channel, () => rawInvoke(device, channel, args, options))
        : rawInvoke(device, channel, args, options));
    const start = createDeviceAgentStarter({
      remoteInvoke: guardedInvoke,
      renewSharedProviderLink: peer => historyOpenLink(peer),
      rgPath: () => 'rg', codexPath: () => 'fixture-never-spawned', mcpProviders: () => [],
      prepareMcpBridge: async () => ({
        mcpBridge: { servers: [{ name: 'fixture', url: 'http://fixture.invalid/' }] },
        disposeSessionCtx: async () => undefined,
        closeSessionInstance: () => undefined,
      } as never),
      makerMemory: () => undefined, captureKnownFileBefore: async () => undefined, noteOpaqueTurnChange() {},
      logger: historyLogger,
    });

    const handle = await start({
      deviceId: f.owner,
      agentKind: 'codex',
      options: { sessionId: 'fresh-after-circuit-open', workingDir: project, model: 'm' },
    });
    expect(probeInvoke).toHaveBeenCalledTimes(1);
    expect(probeInvoke).toHaveBeenCalledWith(f.target, REMOTE_AGENT_CHANNEL, [{ op: 'caps' }]);
    expect(tracker.isUnresponsive(f.target)).toBe(false);
    expect(f.calls.filter(call => call.op === 'open').map(call => call.device)).toEqual([f.target]);
    await handle.close({ reason: 'navigation' });
  });

  it.each(['ACCESS_REVOKED', 'REMOTE_DISABLED'])('does not reauthorize historical caps denial %s', async code => {
    const f = fixture(); f.state.ready = true; f.state.duration = 10 * 60_000;
    const first = await f.open('historical'); await first.close({ reason: 'navigation' });
    historyInvoke.mockRejectedValueOnce(Object.assign(new Error('explicit permission denial'), { code }));
    await expect(f.open('historical', f.owner, 'm', 'native-only-on-m'))
      .rejects.toThrow(`[SHARED_TASK_RECOVERY_denied] [SHARED_TASK_STAGE_capability] [SHARED_TASK_CODE_${code}]`);
    expect(f.calls.filter(call => call.op === 'allocate')).toHaveLength(1);
    expect(f.calls.filter(call => call.op === 'open')).toHaveLength(1);
  });

  it('resumes the original native history after its executor reconnects during backoff', async () => {
    const f = fixture(); f.state.ready = true; f.state.duration = 300_000;
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    let online = false;
    historyOpenLink.mockImplementation(async peer => {
      if (peer === f.target && !online) throw Object.assign(new Error('restarting'), { code: 'DEVICE_UNRESPONSIVE' });
    });
    const opening = f.open('historical', f.owner, 'm', 'native-only-on-m')
      .then(handle => ({ handle }), error => ({ error }));
    await vi.advanceTimersByTimeAsync(150_000);
    expect(f.calls.filter(call => call.op === 'allocate')).toHaveLength(1);
    expect(f.calls.some(call => call.op === 'open' || call.op === 'call')).toBe(false);
    online = true;
    await vi.advanceTimersByTimeAsync(1_000);
    const outcome = await opening;
    expect(outcome).toHaveProperty('handle');
    if (!('handle' in outcome)) return;
    expect(f.calls.filter(call => call.op === 'allocate')).toHaveLength(1);
    expect(f.calls.filter(call => call.op === 'open')).toEqual([expect.objectContaining({
      device: f.target, payload: { json: expect.objectContaining({ options: expect.objectContaining({ resumeSessionId: 'native-only-on-m' }) }) },
    })]);
    expect(f.calls.some(call => call.op === 'call')).toBe(false);
    await outcome.handle.close({ reason: 'navigation' });
  });

  it.each([
    ['renew', 'Transport disabled by current host policy'],
    ['invoke', 'Untrusted transport mode'],
    ['result', 'Encrypted transport required'],
  ])('does not schedule remote recovery after transport policy denial at %s', async (stage, message) => {
    const f = fixture();
    f.state.ready = true;
    f.state.duration = 300_000;
    const denial = new DeviceLinkError('CHANNEL_NOT_ALLOWED', message);
    if (stage === 'renew') {
      guestPermission.availabilityOwner = { hostDeviceId: 'owner-host', memberId: 'm1', hostOnline: true };
      historyOpenLink.mockRejectedValueOnce(denial);
    } else if (stage === 'invoke') {
      f.remoteInvoke.mockRejectedValueOnce(denial);
    } else {
      f.remoteInvoke.mockResolvedValueOnce({ ok: false, error: { code: denial.code, message } } as never);
    }
    const error = await f.open('policy-denial', stage === 'renew' ? f.owner : 'ordinary-device')
      .then(() => null, (err: unknown) => err);
    expect(error).toMatchObject({ code: 'CHANNEL_NOT_ALLOWED', message: expect.stringContaining(message) });
    const detail = (error as Error).message;
    expect(classifyNetworkRecoveryReason({ code: 'LAZY_CREATE_FAILED', message: detail })).toBeNull();
    expect(detail).toMatch(/^\[REMOTE_AGENT_ACCESS_DENIED\]/);
  });

  it('wraps raw link-accept DeviceLinkError from renewSharedProviderLink into standard REMOTE_AGENT_TIMEOUT and preserves bracketed temporary codes', async () => {
    const f = fixture();
    f.state.ready = true;
    f.state.duration = 300_000;
    guestPermission.availabilityOwner = { hostDeviceId: 'owner-host', memberId: 'm1', hostOnline: true };
    const rawTimeout = Object.assign(
      new Error('no link-accept within 30000ms after first socket write'),
      { code: 'INVOKE_TIMEOUT' },
    );
    historyOpenLink.mockRejectedValueOnce(rawTimeout);
    const rejected = await f.open('fresh-link-accept-timeout', f.owner, 'm').then(() => null, (error: unknown) => error);
    expect(rejected).toBeInstanceOf(Error);
    expect((rejected as Error & { code?: string }).code).toBe('INVOKE_TIMEOUT');
    expect((rejected as Error).message).toContain('[REMOTE_AGENT_TIMEOUT]');
    expect((rejected as Error).message).toContain('[INVOKE_TIMEOUT] no link-accept within 30000ms after first socket write');

    historyOpenLink.mockRejectedValueOnce(new Error('[DEVICE_LINK_NOT_CONNECTED] device-link client not initialized'));
    const bracketed = await f.open('fresh-link-not-connected', f.owner, 'm').then(() => null, (error: unknown) => error);
    expect(bracketed).toBeInstanceOf(Error);
    expect((bracketed as Error & { code?: string }).code).toBe('DEVICE_LINK_NOT_CONNECTED');

    const preWrapped = Object.assign(
      new Error('[REMOTE_AGENT_TIMEOUT] [INVOKE_TIMEOUT] no link-accept within 30000ms after first socket write'),
      { code: 'INVOKE_TIMEOUT' },
    );
    historyOpenLink.mockRejectedValueOnce(preWrapped);
    const onceWrapped = await f.open('fresh-link-prewrapped', f.owner, 'm').then(() => null, (error: unknown) => error);
    expect(onceWrapped).toBeInstanceOf(Error);
    expect(((onceWrapped as Error).message.match(/\[REMOTE_AGENT_TIMEOUT\]/g) ?? [])).toHaveLength(1);
  });

  it.each([
    { target: null, stage: 'backoff' }, { target: 'another-computer', stage: 'backoff' },
    { target: null, stage: 'in-flight' }, { target: 'another-computer', stage: 'in-flight' },
    { target: null, stage: 'caps' }, { target: 'another-computer', stage: 'caps' },
    { target: null, stage: 'agent-caps-timeout' }, { target: 'another-computer', stage: 'agent-caps-timeout' },
  ])('stages a manual move to $target during historical executor $stage', async ({ target, stage }) => {
    const f = fixture(); f.state.ready = true; f.state.duration = 120_000;
    const sibling = await f.open('sibling', 'ordinary-device');
    f.state.preparing = false;
    f.state.blockAgentCaps = stage === 'agent-caps-timeout';
    const late = stage === 'agent-caps-timeout' ? f.capsReply : deferred();
    const invoke = historyInvoke.getMockImplementation()!;
    if (stage === 'caps') historyInvoke.mockImplementation(async (...args) => {
      const response = invoke(...args);
      if (args[0] === f.target && (args[2] as { op: string }[])[0]?.op === 'caps') await late.promise;
      return response;
    });
    historyOpenLink.mockImplementation(async peer => {
      if (peer !== f.target || stage === 'caps' || stage === 'agent-caps-timeout') return;
      if (stage === 'in-flight') return late.promise;
      throw Object.assign(new Error('executor restarting'), { code: 'DEVICE_UNRESPONSIVE' });
    });
    const pending = createPendingAgentSwitchRegistry();
    const deps: MakerSessionAgentSwitchHandlerDeps = {
      cancelPendingRemoteStart, pendingSwitches: pending, withSessionLock: withSendToSessionLock,
      getSessionRow: async () => ({ id: 'historical', agentKind: 'codex', model: 'm', providerId: null,
        status: 'active', remoteHostId: null, orcaRole: null, sdkSessionId: 'native-only-on-m', agentDeviceId: f.owner }),
      getLiveSession: () => null,
      closeSession: vi.fn(async () => {}), listMessagesForHandoff: async () => [],
      applyAgentSwitchToDb: vi.fn(async () => {}), setSessionProvider: () => {},
      insertBoundaryMessage: async () => 'unused', applyResumeFallbackAtomically: async () => {},
      setPendingHandoff: () => {}, bootstrapSwitchedSession: async () => {},
      withCloseSuppressed: (_id, run) => run(), log: historyLogger,
    };
    const opening = withSendToSessionLock('historical', () =>
      f.open('historical', f.owner, 'm', 'native-only-on-m')).catch(error => error);
    let selecting: Promise<unknown> | undefined;
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(historyOpenLink).toHaveBeenCalledWith(f.target);
      if (stage === 'agent-caps-timeout') {
        expect(f.calls.filter(call => call.device === f.target && call.op === 'caps')).toHaveLength(2);
      }
      const ipc = new IpcHarness();
      registerMakerSessionAgentSwitchHandler(ipc, deps, () => {});
      let staged = false;
      selecting = ipc.invoke(MAKER_INVOKE.SWITCH_SESSION_AGENT, 'historical', 'codex', 'm', null,
        undefined, undefined, { agentDeviceId: target }).then(result => { staged = true; return result; });
      await vi.advanceTimersByTimeAsync(0);
      expect(staged).toBe(true);
      const failure = await opening;
      expect(decideProviderGroupFailure(providerGroupFailureSignals(failure), 'start'))
        .toEqual({ action: 'stay', why: 'user' });
      expect(pending.get('historical')).toMatchObject({ targetAgentDeviceId: target });
      expect(deps.closeSession).not.toHaveBeenCalled();
      expect(deps.applyAgentSwitchToDb).not.toHaveBeenCalled();
      const probes = historyOpenLink.mock.calls.length;
      const capsCalls = f.calls.filter(call => call.op === 'caps').length;
      late.resolve();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(historyOpenLink).toHaveBeenCalledTimes(probes);
      expect(f.calls.filter(call => call.op === 'caps')).toHaveLength(capsCalls);
      expect(f.calls.filter(call => call.op === 'open')).toEqual([expect.objectContaining({ device: 'ordinary-device' })]);
      expect(f.calls.some(call => call.op === 'call')).toBe(false);
      await sibling.setModel!('still-live');
      const next = await f.open('historical', 'ordinary-device');
      await next.close();
    } finally {
      cancelPendingRemoteStart('historical'); late.resolve();
      await opening; await selecting;
      await sibling.close();
    }
  });

  it.each(['executor', 'MCP', 'cleanup', 'failed-cleanup', 'renewal', 'renewal-failed-cleanup'] as const)(
    'retires only the cancelled startup lease after %s cleanup', async stage => {
      const renewal = stage === 'renewal' || stage === 'renewal-failed-cleanup';
      const failedCleanup = stage === 'failed-cleanup' || stage === 'renewal-failed-cleanup';
      const f = fixture(); f.state.duration = renewal ? undefined : 120_000;
      f.state.blockPrepare = !renewal && stage !== 'executor';
      f.state.blockCleanup = stage === 'cleanup' || stage === 'failed-cleanup';
      f.state.failCleanup = failedCleanup;
      const probe = deferred();
      if (stage === 'executor') historyOpenLink.mockImplementation(peer => peer === f.target ? probe.promise : Promise.resolve());
      const leased = new Set<CreateSessionOptions>();
      const rows = new Map<string, SessionMeta>();
      const maker = new Maker({ agents: { codex: { kind: 'codex', capabilities: { rewind: { supported: false } },
        dispose: async () => {} } as never }, logger: historyLogger, startDeviceAgentSession: f.start,
        storage: {
          create: async meta => { const row = { ...meta, createdAt: Date.now(), updatedAt: Date.now() }; rows.set(row.id, row); return row; },
          get: async id => rows.get(id) ?? null, list: async () => [...rows.values()],
          update: async (id, patch) => { const row = { ...rows.get(id)!, ...patch }; rows.set(id, row); return row; },
          compareAndClearSdkSessionId: async () => false, delete: async id => { rows.delete(id); },
        }, lifecycleHooks: {
          prepareStartOptions: (_id, options) => { leased.add(options); },
          onStartFailed: ({ options, runtimeMayBeAlive }) => { if (!runtimeMayBeAlive) leased.delete(options); },
          onStartCleanupSucceeded: (_id, options) => { leased.delete(options); },
          onClose: (_id, options) => { leased.delete(options); },
        } });
      const old = maker.createSession({ id: 'historical', agentKind: 'codex', workingDir: project, model: 'm',
        agentDeviceId: f.owner, ...(renewal ? {} : { resumeSessionId: 'native-only-on-m' }) }).catch(error => error);
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(leased.size).toBe(1);
        if (renewal) {
          await vi.waitFor(() => expect(f.runs.size).toBe(1), { interval: 1 });
          await vi.advanceTimersByTimeAsync(20 * 60_000 + 1);
          f.state.blockAllocation = true;
          f.started([...f.runs.values()][0]!); await flush();
          expect(f.calls.filter(call => call.op === 'allocate')).toHaveLength(2);
        }
        cancelPendingRemoteStart('historical', new Error(PROVIDER_GROUP_SUPERSEDED_ERROR));
        expect(String(await old)).toContain(PROVIDER_GROUP_SUPERSEDED_ERROR);
        f.state.blockPrepare = false; f.state.ready = true;
        f.state.blockCleanup = false; f.state.failCleanup = false; f.state.blockAllocation = false;
        await maker.createSession({ id: 'historical', agentKind: 'codex', workingDir: project, model: 'm', agentDeviceId: 'ordinary-device' });
        const replacement = [...leased].at(-1)!;
        expect(leased.size).toBe(2);
        if (renewal) expect(f.disposed).toEqual(['historical']);
        probe.resolve(); f.prepare.resolve(); f.allocation.resolve();
        await vi.advanceTimersByTimeAsync(0);
        if (stage === 'cleanup' || stage === 'failed-cleanup') expect(leased.size).toBe(2);
        f.pendingClose.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(leased.size).toBe(failedCleanup ? 2 : 1);
        expect(leased.has(replacement)).toBe(true);
        expect(f.calls.some(call => call.op === 'call' && call.method === 'send')).toBe(false);
      } finally {
        cancelPendingRemoteStart('historical');
        probe.resolve(); f.prepare.resolve(); f.pendingClose.resolve(); f.allocation.resolve();
        f.state.blockClose = false; f.state.failClose = false;
        await old; await maker.shutdown();
      }
    },
  );

  it.each(['cancel', 'permission', 'link-generation', 'lease-expiry'] as const)('stops a delayed executor recovery after %s', async boundary => {
    const f = fixture(); f.state.ready = true; f.state.duration = 120_000;
    if (boundary === 'lease-expiry') f.state.duration = 2_000;
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    historyOpenLink.mockImplementation(async peer => {
      if (peer === f.target) throw Object.assign(new Error('restarting'), { code: 'DEVICE_UNRESPONSIVE' });
    });
    const opening = f.open('historical', f.owner, 'm', 'native-only-on-m').catch(error => error);
    await vi.advanceTimersByTimeAsync(0);
    if (boundary === 'cancel') cancelPendingRemoteStart('historical');
    if (boundary === 'permission') guestPermission.epoch++;
    if (boundary === 'link-generation') historyCloseEpoch.mockReturnValue(1);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(await opening).toBeInstanceOf(Error);
    expect(f.calls.filter(call => call.op === 'allocate')).toHaveLength(1);
    expect(f.calls.some(call => call.op === 'open' || call.op === 'call')).toBe(false);
  });

  it('re-arms renewal after an online model change on a reused history route', async () => {
    const f = fixture(); f.state.ready = true; f.state.duration = 30 * 60_000;
    const first = await f.open('history-renew-model'); await first.close({ reason: 'navigation' });
    await vi.advanceTimersByTimeAsync(25 * 60_000);
    const resumed = await f.open('history-renew-model', f.owner, 'm', 'native-only-on-m');
    expect(f.calls.filter(call => call.op === 'allocate')).toHaveLength(1);
    await resumed.setModel!('m2');
    expect(f.calls.filter(call => call.op === 'allocate')).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(f.calls.filter(call => call.op === 'allocate')).toHaveLength(3);
    await resumed.close();
  });

  async function resumeBeforeRenewal(online: boolean | undefined, agentKind: AgentKind = 'codex') {
    const f = fixture(); f.state.ready = true; f.state.duration = 30 * 60_000; f.state.agentKind = agentKind;
    f.state.extraMethods = ['getContextUsage'];
    if (online !== undefined) guestPermission.availabilityOwner = { hostDeviceId: 'owner-o', memberId: 'member', hostOnline: true };
    const first = await f.open('history-renew');
    await first.close({ reason: 'navigation' });
    await vi.advanceTimersByTimeAsync(19 * 60_000);
    if (online === false) guestPermission.availabilityOwner!.hostOnline = false;
    const resumed = await f.open('history-renew', f.owner, 'm', 'native-only-on-m');
    expect(f.calls.filter(call => call.op === 'allocate')).toHaveLength(1);
    return { f, resumed };
  }

  it.each(['active', 'idle', 'offline', 'unknown', 'aborted', 'completed'] as const)(
    'renews a reused history grant only for an active turn with an online owner: %s', async mode => {
      const { f, resumed } = await resumeBeforeRenewal(mode === 'unknown' ? undefined : mode !== 'offline');
      try {
        if (mode !== 'idle') {
          await resumed.send({ type: 'user', content: 'continue' });
          const run = [...f.runs.values()].at(-1)!;
          f.emit(run, { t: 'state', state: { turnRunning: true } });
          if (mode === 'aborted') await resumed.abort();
          if (mode === 'completed') f.emit(run, { t: 'event', event: { type: 'done', source: 'codex', data: {} } });
        }
        await vi.advanceTimersByTimeAsync(60_001);
        const allocations = f.calls.filter(call => call.op === 'allocate');
        expect(allocations).toHaveLength(mode === 'active' ? 2 : 1);
        if (mode === 'active') expect(allocations[1]).toMatchObject({
          device: f.owner, sessionId: 'history-renew', preferredExecutorDeviceId: 'executor-m', model: 'm',
        });
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(liveSharedTaskTarget('history-renew', f.owner)).toBe(mode === 'active' ? f.target : null);
        expect(f.calls.filter(call => call.method === 'send')).toHaveLength(mode === 'idle' ? 0 : 1);
      } finally { await resumed.close({ reason: 'account-boundary' }); }
    },
  );

  async function resumeWithSession(agentKind: AgentKind = 'codex') {
    const { f, resumed } = await resumeBeforeRenewal(true, agentKind);
    const reading = deferred();
    const warn = vi.spyOn(historyLogger, 'warn');
    warn.mockClear();
    let paused = false;
    const events = resumed.events.bind(resumed);
    resumed.events = () => ({
      [Symbol.asyncIterator]() {
        const source = events()[Symbol.asyncIterator]();
        return { next: async () => { if (paused) await reading.promise; return source.next(); } };
      },
    });
    const session = new Session({ id: 'history-renew', agentKind, workDir: project,
      handle: resumed, capabilities: {} as never, logger: historyLogger as never, turnStallMs: 0 });
    const run = () => [...f.runs.values()].at(-1)!;
    const event = (value: Record<string, unknown>) => f.emit(run(), { t: 'event', event: { source: agentKind, data: {}, ...value } });
    return { f, resumed, session, run, event,
      pauseReading: () => { paused = true; },
      resumeReading: () => { paused = false; reading.resolve(); },
      warnings: () => warn.mock.calls.filter((call: unknown[]) => String(call[0]).includes('authorization renewal failed')),
      allocations: () => f.calls.filter(call => call.op === 'allocate').length };
  }

  it.each((['codex', 'claude-code', 'pi'] as const).flatMap(agentKind =>
    (['done', 'terminal-error', 'stopped', 'reconnected', 'rejected-send'] as const).map(end => ({ agentKind, end }))),
  )('stops renewing a reused grant once its turn is over, even before the ending is read: $agentKind $end', async ({ agentKind, end }) => {
    const t = await resumeWithSession(agentKind);
    try {
      t.pauseReading();
      expect(await t.session.send('continue')).toMatchObject({ accepted: true });
      t.f.emit(t.run(), { t: 'state', state: { turnRunning: true } });
      t.event({ type: 'text', data: { text: 'working' } });
      if (end === 'stopped') await t.session.abort();
      else if (end === 'reconnected') {
        t.f.emit(t.run(), { t: 'closed', reason: 'provider-restarting' });
        await t.resumed.getContextUsage!();
        expect(t.f.calls.filter(call => call.op === 'open')).toHaveLength(3);
      } else {
        t.event(end === 'terminal-error' ? { type: 'error', data: { message: 'failed', isTerminal: true } } : { type: 'done' });
        t.f.emit(t.run(), { t: 'state', state: { turnRunning: false } });
      }
      if (end === 'rejected-send') {
        t.f.state.holdSend = true;
        const sending = t.resumed.send({ type: 'user', content: 'not accepted' }).catch((error: unknown) => error);
        await flush();
        const callId = t.f.calls.filter(call => call.method === 'send').at(-1)!.callId;
        t.f.emit(t.run(), { t: 'result', callId, ok: false, error: {
          code: 'TURN_DISPATCH_REJECTED', message: 'not accepted' } });
        expect(await sending).toBeInstanceOf(Error);
      }
      await vi.advanceTimersByTimeAsync(60_001);
      expect(t.allocations()).toBe(1);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(t.allocations()).toBe(1);
      expect(liveSharedTaskTarget('history-renew', t.f.owner)).toBeNull();
    } finally { t.resumeReading(); await t.session.close(); }
  });

  it.each((['codex', 'claude-code', 'pi'] as const).flatMap(agentKind =>
    (['silent', 'idle-snapshot', 'rejected-send', 'failed-send', 'after-idle-stop'] as const).map(mode => ({ agentKind, mode }))),
  )('keeps renewing a reused grant while its turn is still running: $agentKind $mode', async ({ agentKind, mode }) => {
    const t = await resumeWithSession(agentKind);
    try {
      expect(await t.session.send('continue')).toMatchObject({ accepted: true });
      if (mode === 'after-idle-stop') {
        t.event({ type: 'done' });
        await flush();
        await t.session.abort();
        await t.resumed.abort();
        t.event({ type: 'text', data: { text: 'background result' } });
      }
      if (mode === 'idle-snapshot') {
        t.f.emit(t.run(), { t: 'state', state: { turnRunning: true } });
        t.f.emit(t.run(), { t: 'state', state: { turnRunning: false } });
      }
      if (mode === 'rejected-send' || mode === 'failed-send') {
        t.f.state.holdSend = true;
        const sending = t.resumed.send({ type: 'user', content: 'not accepted' }).catch((error: unknown) => error);
        await flush();
        const callId = t.f.calls.filter(call => call.method === 'send').at(-1)!.callId;
        t.f.emit(t.run(), { t: 'result', callId, ok: false, error: {
          code: mode === 'rejected-send' ? 'TURN_DISPATCH_REJECTED' : 'AGENT_ERROR', message: 'not accepted' } });
        expect(await sending).toBeInstanceOf(Error);
      }
      await vi.advanceTimersByTimeAsync(60_001);
      expect(t.allocations()).toBe(2);
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      expect(liveSharedTaskTarget('history-renew', t.f.owner)).toBe(t.f.target);
    } finally { t.resumeReading(); await t.session.close(); }
  });

  it.each(['ends', 'continues'] as const)('decides whether to renew when the request is written, not when it is queued: turn %s', async mode => {
    const t = await resumeWithSession();
    const writing = deferred();
    try {
      expect(await t.session.send('continue')).toMatchObject({ accepted: true });
      let queued = 0;
      t.f.state.beforeAllocate = () => { queued += 1; return writing.promise; };
      await vi.advanceTimersByTimeAsync(60_001);
      expect(queued).toBe(1);
      if (mode === 'ends') { t.event({ type: 'done' }); await flush(); }
      writing.resolve();
      await flush();
      expect(t.allocations()).toBe(mode === 'ends' ? 1 : 2);
      expect(t.f.calls.filter(call => call.op === 'direct-release')).toEqual([]);
      expect(liveSharedTaskTarget('history-renew', t.f.owner)).toBe(t.f.target);
      expect(t.warnings()).toEqual([]);
      if (mode === 'ends') {
        t.f.state.beforeAllocate = undefined;
        expect(await t.session.send('next')).toMatchObject({ accepted: true });
        await flush();
        expect(t.allocations()).toBe(2);
      }
    } finally { writing.resolve(); await t.session.close(); }
  });

  it('keeps an allocation that was already written when the turn ends before the reply', async () => {
    const t = await resumeWithSession();
    const invoke = t.f.remoteInvoke.getMockImplementation()!;
    let wrote = false;
    try {
      expect(await t.session.send('continue')).toMatchObject({ accepted: true });
      t.f.remoteInvoke.mockImplementation(async (device, channel, args, options) => {
        const result = await invoke(device, channel, args, options);
        if ((args[0] as { op: string }).op !== 'allocate') return result;
        options?.preSend?.();
        options?.onRequestWritten?.();
        wrote = true;
        t.event({ type: 'done' });
        await flush();
        options?.preSend?.();
        return result;
      });
      await vi.advanceTimersByTimeAsync(60_001);
      expect(wrote).toBe(true);
      expect(t.warnings()).toEqual([]);
      expect(t.f.calls.filter(call => call.op === 'direct-release')).toEqual([]);
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect(liveSharedTaskTarget('history-renew', t.f.owner)).toBe(t.f.target);
    } finally { await t.session.close(); }
  });

  it('still renews through a background service that cannot check before sending', async () => {
    const t = await resumeWithSession();
    t.f.state.canCheckBeforeSend = false;
    try {
      expect(await t.session.send('continue')).toMatchObject({ accepted: true });
      await vi.advanceTimersByTimeAsync(60_001);
      expect(t.allocations()).toBe(2);
      const allocated = t.f.remoteInvoke.mock.calls.filter(call => (call[2][0] as { op: string }).op === 'allocate').at(-1)!;
      expect(allocated[3]?.preSend).toBeUndefined();
      expect(allocated[3]?.onRequestWritten).toBeUndefined();
    } finally { await t.session.close(); }
  });

  async function resumeAvailabilityWithSession(
    onFetch: (attempt: number, generation: string) => Promise<Response>,
    refresh: () => Promise<boolean> = async () => true,
  ) {
    const f = fixture(); f.state.ready = true; f.state.duration = 30 * 60_000;
    f.state.canCheckBeforeSend = false;
    f.state.extraMethods = ['getContextUsage'];
    guestPermission.availabilityOwner = { hostDeviceId: 'owner-o', memberId: 'member', hostOnline: true, standbyOnline: true };
    vi.spyOn(availability, 'lookupShareAvailability').mockResolvedValue(null);
    const releases = vi.spyOn(availability, 'reportShareAvailabilityStatus').mockResolvedValue(undefined);
    let attempts = 0;
    const http = createServerApiClient({
      auth: { getAccessToken: () => 'fixture', refresh, invalidateSession: vi.fn() },
      log: historyLogger, locale: () => 'zh-CN',
      fetch: async () => onFetch(++attempts, f.generation),
    });
    vi.spyOn(desktopApi, 'serverApiFetch').mockImplementation((path, options) => http(path, options));
    historyOpenLink.mockRejectedValueOnce(Object.assign(new Error('owner link unavailable'), { code: 'DEVICE_OFFLINE' }));
    const first = await f.open('history-renew');
    await first.close({ reason: 'navigation' });
    await vi.advanceTimersByTimeAsync(19 * 60_000);
    const resumed = await f.open('history-renew', f.owner, 'm', 'native-only-on-m');
    const warn = vi.spyOn(historyLogger, 'warn');
    warn.mockClear();
    const session = new Session({ id: 'history-renew', agentKind: 'codex', workDir: project,
      handle: resumed, capabilities: {} as never, logger: historyLogger as never, turnStallMs: 0 });
    const run = () => [...f.runs.values()].at(-1)!;
    const event = (value: Record<string, unknown>) => f.emit(run(), { t: 'event', event: { source: 'codex', data: {}, ...value } });
    return { f, session, event, releases,
      attempts: () => attempts,
      warnings: () => warn.mock.calls.filter((call: unknown[]) => String(call[0]).includes('authorization renewal failed')) };
  }

  it.each(['ends', 'continues'] as const)('decides whether to renew through availability before the HTTP retry write: turn %s', async mode => {
    const refreshing = deferred();
    let refreshCalls = 0;
    const t = await resumeAvailabilityWithSession(async (attempt, generation) => {
      if (attempt === 2) return Response.json({ error: { code: 'TOKEN_EXPIRED' } }, { status: 401 });
      return Response.json({
        shareId: 'startup-budget', sessionId: 'history-renew', kind: 'codex', model: 'm',
        executorDeviceId: 'executor-m', generation, expiresAt: Date.now() + 30 * 60_000,
      });
    }, async () => { refreshCalls += 1; await refreshing.promise; return true; });
    try {
      expect(t.attempts()).toBe(1);
      expect(await t.session.send('continue')).toMatchObject({ accepted: true });
      await vi.advanceTimersByTimeAsync(60_001);
      expect(t.attempts()).toBe(2);
      expect(refreshCalls).toBe(1);
      if (mode === 'ends') { t.event({ type: 'done' }); await flush(); }
      refreshing.resolve();
      await flush();
      expect(t.attempts()).toBe(mode === 'ends' ? 2 : 3);
      expect(t.f.calls.filter(call => call.op === 'direct-release')).toEqual([]);
      expect(liveSharedTaskTarget('history-renew', t.f.owner)).toBe(t.f.target);
      expect(t.warnings()).toEqual([]);
      if (mode === 'ends') {
        expect(await t.session.send('next')).toMatchObject({ accepted: true });
        await flush();
        expect(t.attempts()).toBe(3);
      }
    } finally { refreshing.resolve(); await t.session.close(); }
  });

  it('keeps an availability allocation that was already written when the turn ends before the HTTP reply', async () => {
    const replying = deferred();
    const renewedGeneration = '22222222-2222-4222-8222-222222222222';
    const t = await resumeAvailabilityWithSession(async (attempt, generation) => {
      if (attempt === 2) {
        await replying.promise;
        return Response.json({
          shareId: 'startup-budget', sessionId: 'history-renew', kind: 'codex', model: 'm',
          executorDeviceId: 'executor-m', generation: renewedGeneration, expiresAt: Date.now() + 30 * 60_000,
        });
      }
      return Response.json({
        shareId: 'startup-budget', sessionId: 'history-renew', kind: 'codex', model: 'm',
        executorDeviceId: 'executor-m', generation, expiresAt: Date.now() + 30 * 60_000,
      });
    });
    try {
      expect(t.attempts()).toBe(1);
      expect(await t.session.send('continue')).toMatchObject({ accepted: true });
      await vi.advanceTimersByTimeAsync(60_001);
      expect(t.attempts()).toBe(2);
      t.event({ type: 'done' });
      await flush();
      replying.resolve();
      await flush();
      expect(t.warnings()).toEqual([]);
      expect(t.releases.mock.calls.filter(call => call[2] === renewedGeneration && call[3] === false)).toEqual([]);
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect(liveSharedTaskTarget('history-renew', t.f.owner)).toBe(t.f.target);
    } finally {
      replying.resolve();
      await t.session.close();
    }
  });

  it.each((['codex', 'claude-code', 'pi'] as const).flatMap(agentKind =>
    (['error-reply', 'no-reply'] as const).map(outcome => ({ agentKind, outcome }))),
  )('closes the task instead of renewing it when a send has no known outcome: $agentKind $outcome', async ({ agentKind, outcome }) => {
    const t = await resumeWithSession(agentKind);
    try {
      expect(await t.session.send('continue')).toMatchObject({ accepted: true });
      t.event({ type: 'done' });
      await flush();
      const replyTimeout = deferred();
      if (outcome === 'no-reply') t.f.state.replyTimeout = replyTimeout.promise;
      else t.f.state.holdSend = true;
      const sending = t.session.send('next').catch((error: unknown) => error);
      await flush();
      if (outcome === 'error-reply') {
        const callId = t.f.calls.filter(call => call.method === 'send').at(-1)!.callId;
        t.f.emit(t.run(), { t: 'result', callId, ok: false, error: { code: 'AGENT_ERROR', message: 'unknown' } });
      } else {
        await vi.advanceTimersByTimeAsync(30_000);
        replyTimeout.resolve();
        await vi.advanceTimersByTimeAsync(30_000);
      }
      expect(await sending).toBeInstanceOf(Error);
      const allocated = t.allocations();
      expect(t.session.getStatus()).toBe('active');
      await vi.advanceTimersByTimeAsync(250);
      expect(t.session.getStatus()).toBe('closed');
      expect(liveSharedTaskTarget('history-renew', t.f.owner)).toBeNull();
      await vi.advanceTimersByTimeAsync(25 * 60_000);
      expect(t.allocations()).toBe(allocated);
    } finally { await t.session.close(); }
  });

  it('requests an overdue renewal as soon as a restored online turn starts', async () => {
    const { f, resumed } = await resumeBeforeRenewal(true);
    try {
      await vi.advanceTimersByTimeAsync(9 * 60_000 + 1);
      expect(f.calls.filter(call => call.op === 'allocate')).toHaveLength(1);
      await resumed.send({ type: 'user', content: 'continue' });
      await flush();
      expect(f.calls.filter(call => call.op === 'allocate')).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      expect(liveSharedTaskTarget('history-renew', f.owner)).toBe(f.target);
    } finally { await resumed.close({ reason: 'account-boundary' }); }
  });

  it('does not back off after a history renewal is skipped before allocating', async () => {
    const { f, resumed } = await resumeBeforeRenewal(true);
    try {
      await vi.advanceTimersByTimeAsync(8 * 60_000 + 1);
      let online = true;
      let reads = 0;
      Object.defineProperty(guestPermission.availabilityOwner!, 'hostOnline', { enumerable: true, get: () => {
        if (reads++ === 0) queueMicrotask(() => { online = false; });
        return online;
      } });
      await resumed.send({ type: 'user', content: 'continue' });
      f.emit([...f.runs.values()].at(-1)!, { t: 'state', state: { turnRunning: true } });
      await flush();
      expect(reads).toBeGreaterThan(0);
      expect(f.calls.filter(call => call.op === 'allocate')).toHaveLength(1);
      online = true;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.calls.filter(call => call.op === 'allocate')).toHaveLength(2);
    } finally { await resumed.close({ reason: 'account-boundary' }); }
  });

  it.each(['revoked', 'expired'] as const)('discards a late history renewal after access was %s', async mode => {
    const { f, resumed } = await resumeBeforeRenewal(true);
    f.state.blockAllocation = true;
    try {
      await resumed.send({ type: 'user', content: 'continue' });
      f.emit([...f.runs.values()].at(-1)!, { t: 'state', state: { turnRunning: true } });
      await vi.advanceTimersByTimeAsync(60_001);
      expect(f.calls.filter(call => call.op === 'allocate')).toHaveLength(2);
      if (mode === 'revoked') {
        guestPermission.epoch++;
        for (const listener of guestPermission.listeners) listener();
      } else await vi.advanceTimersByTimeAsync(10 * 60_000);
      f.allocation.resolve();
      await flush();
      expect(f.calls).toContainEqual(expect.objectContaining({
        op: 'direct-release', sessionId: 'history-renew', generation: '22222222-2222-4222-8222-222222222222',
      }));
      expect(liveSharedTaskTarget('history-renew', f.owner)).toBeNull();
      expect(liveDirectGuestSession('history-renew')).toBeNull();
    } finally { f.allocation.resolve(); await resumed.close({ reason: 'account-boundary' }); }
  });

  it('does not extend a reused history grant through a send at its old boundary', async () => {
    const f = fixture(); f.state.ready = true; f.state.duration = 30 * 60_000;
    const first = await f.open('history-send-old'); await first.close({ reason: 'navigation' });
    await vi.advanceTimersByTimeAsync(28 * 60_000);
    const resumed = await f.open('history-send-old', f.owner, 'm', 'native-only-on-m');
    expect(f.calls.filter(call => call.op === 'allocate')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    await resumed.send({ type: 'user', content: 'must not renew' });
    expect(f.calls.filter(call => call.op === 'allocate')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000 + 1);
    expect(liveSharedTaskTarget('history-send-old', f.owner)).toBeNull();
    await resumed.close();
  });

  it('does not re-arm renewal when O restores a reused historical grant to the original executor', async () => {
    const f = fixture(); f.state.ready = true; f.state.duration = 30 * 60_000;
    const first = await f.open('history-lost'); await first.close({ reason: 'navigation' });
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    f.state.loseGrantOnOpen = true;
    const resumed = await f.open('history-lost', f.owner, 'm', 'native-only-on-m');
    expect(f.calls.filter(call => call.op === 'allocate')).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(f.calls.filter(call => call.op === 'allocate')).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(8 * 60_000 + 1);
    expect(liveSharedTaskTarget('history-lost', f.owner)).toBeNull();
    await resumed.close();
  });

  it('keeps the original history window when its live handle reconnects after another M restart', async () => {
    const f = fixture(); f.state.ready = true; f.state.duration = 30 * 60_000;
    const first = await f.open('historical'); await first.close({ reason: 'navigation' });
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    const resumed = await f.open('historical', f.owner, 'm', 'native-only-on-m');
    const liveRun = [...f.runs.values()].at(-1)!;
    f.emit(liveRun, { t: 'closed', reason: 'provider-restarting' });
    f.state.loseGrantOnOpen = true;
    await resumed.send({ type: 'user', content: 'resume on the original executor' });
    expect(f.calls.filter(call => call.op === 'allocate')).toHaveLength(2);
    const disposedBeforeExpiry = f.disposed.length;
    await vi.advanceTimersByTimeAsync(28 * 60_000 + 1);
    expect(f.disposed).toHaveLength(disposedBeforeExpiry + 1);
    expect(liveSharedTaskTarget('historical', f.owner)).toBeNull();
    await resumed.close();
  });

  it.each(['shared', 'ordinary', 'old sender', 'access changed'])('admits an executor estimate from a live run (%s)', async mode => {
    const f = fixture();
    f.state.ready = true;
    const device = mode === 'ordinary' ? 'ordinary-peer' : f.owner;
    const handle = await f.open('historical', device);
    const epoch = guestPermission.epoch;
    try {
      await handle.send({ type: 'user', content: 'hello' });
      if (mode === 'access changed') guestPermission.epoch++;
      const run = [...f.runs.values()].at(-1)!;
      f.emit(run, { t: 'event', event: { type: 'done', source: 'codex', data: {
        usage: { promptTokens: 10 }, ...(mode !== 'old sender' && { sharedTurnValue: { amount: 0.12, currency: 'CNY' } }),
      } } });
      for await (const event of handle.events()) {
        if (event.type !== 'done') continue;
        expect(sharedTurnReceipt(event, 'historical', device)?.money).toEqual(mode === 'shared'
          ? { amount: 0.12, currency: 'CNY', kind: 'value-estimate', approximate: true } : undefined);
        return;
      }
      throw new Error('Missing Codex terminal');
    } finally {
      guestPermission.epoch = epoch;
      await handle.close();
    }
  });

  it.each([false, true])('reconnects after idle reclaim with a stale busy snapshot (done drained=%s)', async drained => {
    const f = fixture(); f.state.ready = true;
    const handle = await f.open('historical');
    const session = new Session({ id: 'historical', agentKind: 'codex', workDir: project,
      handle, capabilities: {} as never, logger: historyLogger as never, turnStallMs: 0 });
    try {
      expect(await session.send('first')).toMatchObject({ accepted: true });
      const run = [...f.runs.values()].at(-1)!;
      f.emit(run, { t: 'state', state: { turnRunning: true, preparing: true } });
      if (drained) {
        f.emit(run, { t: 'event', event: { type: 'done', source: 'codex', data: {} } });
        await flush();
      }
      run.onData(Buffer.from([
        ...(!drained ? [JSON.stringify({ t: 'event', event: { type: 'done', source: 'codex', data: {} } })] : []),
        JSON.stringify({ t: 'closed', reason: 'closed', idleReclaimed: true }), '',
      ].join('\n')), false);
      await flush();
      expect(session.getObservedCurrentTurnTerminal()).toMatchObject({ kind: 'done', generation: 1 });
      expect(session.isTurnRunning()).toBe(false);
      expect(f.disposed).toEqual([]);
      expect(await session.send('second')).toMatchObject({ accepted: true });
      expect(f.calls.filter(call => call.op === 'open')).toHaveLength(2);
      expect(f.disposed).toEqual([]);
    } finally { await session.close(); }
  });

  it.each([false, true])('drains session messages after idle reclaim without releasing Stop (stopped=%s)', async stopped => {
    const f = fixture(); f.state.ready = true;
    const handle = await f.open('historical');
    const session = new Session({ id: 'historical', agentKind: 'codex', workDir: project,
      handle, capabilities: {} as never, logger: historyLogger as never, turnStallMs: 0 });
    const accepted = vi.fn();
    const coordinator = new AgentInputCoordinator({
      closeSessionForRebuild: async () => {},
      sendToAgent: async (_id, message, _create, options) => {
        for (const row of [options.persistUserMessage, ...(options[QUEUED_TURN_BATCH] ?? [])]) {
          row?.onPersisting?.();
          await row?.onPersisted?.();
        }
        const content = typeof message === 'string' ? message : message.content;
        if (typeof content !== 'string') throw new Error('Expected text fixture input');
        await session.send(content, options);
        return { kind: 'session-dispatch', source: 'fixture', dispatched: true };
      },
      steerToAgent: async () => {}, abortSession: () => session.abort(),
      isTurnRunning: () => session.isTurnRunning(),
      hasPendingInteraction: () => false, getAgentKind: () => 'codex',
      getSdkSessionId: async () => handle.id,
      createUserMessage: async () => ({} as never), touchUserSend: async () => {},
      onDispatchedUserTurn: accepted, emitProjection: () => {},
    });
    session.onEvent(event => {
      if (event.type === 'done') coordinator.onTurnEvent(session.id, 'done');
    });
    try {
      await session.send('first');
      const run = [...f.runs.values()].at(-1)!;
      f.emit(run, { t: 'state', state: { turnRunning: true, preparing: true } });
      const inputs = ['reply-1', 'reply-2'].map(clientId => ({
        clientId, text: clientId, persistedContent: clientId,
        model: 'm', effort: 'medium', permissionMode: 'default', workingDir: project,
        chatMessage: { clientId, role: 'user' as const, content: clientId, isStreaming: false, createdAt: new Date().toISOString() },
        createOpts: { agentKind: 'codex' as const, workingDir: project, model: 'm' },
        origin: { kind: 'session' as const, senderSessionId: 'sender', displayText: clientId },
      }));
      for (const item of inputs) coordinator.enqueue(session.id, item);
      if (stopped) coordinator.stop(session.id, { keepQueue: true, pauseQueue: true });
      f.emit(run, { t: 'event', event: { type: 'done', source: 'codex', data: {} } });
      await flush();
      f.emit(run, { t: 'closed', reason: 'ended', idleReclaimed: true });
      await vi.advanceTimersByTimeAsync(250);
      await flush();
      expect(coordinator.getProjection(session.id).error).toBeNull();
      if (stopped) {
        expect(accepted).not.toHaveBeenCalled();
        expect(coordinator.getProjection(session.id)).toMatchObject({ queuePaused: true, pendingQueue: inputs });
        coordinator.resume(session.id);
        await flush();
      }
      await vi.waitFor(() => expect(accepted.mock.calls.map(([, item]) => item)).toMatchObject(inputs));
      const resumedRun = [...f.runs.values()].at(-1)!;
      f.emit(resumedRun, { t: 'event', event: { type: 'done', source: 'codex', data: {} } });
      await vi.advanceTimersByTimeAsync(1000);
      expect(coordinator.getProjection(session.id).pendingQueue).toEqual([]);
      expect(accepted).toHaveBeenCalledTimes(2);
      expect(f.calls.filter(call => call.method === 'send')).toHaveLength(2);
      expect(f.calls.filter(call => call.op === 'open')).toHaveLength(2);
    } finally {
      coordinator.onSessionClosed(session.id);
      await session.close();
    }
  });

  it('closes the ended run MCP instance before reconnecting an idle-reclaimed task', async () => {
    const f = fixture(); f.state.ready = true;
    const handle = await f.open('historical');
    try {
      for (let round = 0; round < 5; round++) {
        expect(f.mcpSessionCount()).toBe(1);
        const run = [...f.runs.values()].at(-1)!;
        f.emit(run, { t: 'closed', reason: 'ended', idleReclaimed: true });
        await flush();
        expect(f.mcpSessionCount()).toBe(0);
        await handle.send({ type: 'user', content: 'reconnect after reclaim' });
        const reopened = [...f.runs.values()].at(-1)!;
        expect(reopened.runId).not.toBe(run.runId);
        expect(f.mcpSessionCount()).toBe(1);
        f.emit(reopened, { t: 'event', event: { type: 'done', source: 'codex', data: {} } });
        await flush();
      }
    } finally { await handle.close(); }
  });

  it('carries the task budget to the agent computer and reconnects with the latest one', async () => {
    const f = fixture(); f.state.ready = true;
    const handle = await f.start({ agentKind: 'codex', deviceId: f.owner, options: {
      sessionId: 'historical', workingDir: project, model: 'm', contextWindowBudget: 1_000_000 } });
    const reconnect = async () => {
      f.emit([...f.runs.values()].at(-1)!, { t: 'closed', reason: 'ended', idleReclaimed: true });
      await flush();
      await handle.send({ type: 'user', content: 'reconnect after reclaim' });
      const reopened = [...f.runs.values()].at(-1)!;
      f.emit(reopened, { t: 'event', event: { type: 'done', source: 'codex', data: {} } });
      await flush();
    };
    try {
      expect(f.openOptions.at(-1)?.contextWindowBudget).toBe(1_000_000);
      await reconnect();
      expect(f.openOptions.at(-1)?.contextWindowBudget).toBe(1_000_000);
      await handle.setModel!('m', { contextWindowBudget: 400_000 });
      await reconnect();
      expect(f.openOptions.at(-1)?.contextWindowBudget).toBe(400_000);
      await handle.setModel!('m', { contextWindowBudget: null });
      await reconnect();
      expect(f.openOptions.at(-1)).not.toHaveProperty('contextWindowBudget');
    } finally { await handle.close(); }
  });

  it('scopes Codex usage segment IDs per remote run across idle reclaim reconnects', async () => {
    const f = fixture(); f.state.ready = true;
    const handle = await f.open('historical');
    const seen: AgentEvent[] = [];
    const draining = (async () => {
      for await (const event of handle.events()) seen.push(event);
    })();
    try {
      const run1 = [...f.runs.values()].at(-1)!;
      await handle.send({ type: 'user', content: 'first run turn' });
      f.emit(run1, {
        t: 'event',
        event: {
          type: 'account_usage',
          source: 'codex',
          data: {
            type: 'codex/usage_receipt',
            usage: { promptTokens: 100, completionTokens: 10, segments: [{ id: 'codex:0:1', inputTokens: 100, outputTokens: 10 }] },
          },
        },
      });
      f.emit(run1, {
        t: 'event',
        event: {
          type: 'account_usage',
          source: 'codex',
          data: {
            type: 'codex/usage_receipt',
            isSubagent: true,
            usage: { promptTokens: 50, completionTokens: 5, segments: [{ id: 'codex-child:0:1', inputTokens: 50, outputTokens: 5 }] },
          },
        },
      });
      f.emit(run1, {
        t: 'event',
        event: {
          type: 'done',
          source: 'codex',
          data: {
            usage: {
              promptTokens: 200,
              completionTokens: 20,
              segments: [
                { id: 'codex:0:1', inputTokens: 100, outputTokens: 10 },
                { id: 'codex:0:2', inputTokens: 100, outputTokens: 10 },
              ],
            },
          },
        },
      });
      await vi.waitFor(() => expect(seen).toHaveLength(3));

      f.emit(run1, { t: 'closed', reason: 'ended', idleReclaimed: true });
      await flush();

      await handle.send({ type: 'user', content: 'reconnected run turn' });
      const run2 = [...f.runs.values()].at(-1)!;
      expect(run2.runId).not.toBe(run1.runId);
      f.emit(run2, {
        t: 'event',
        event: {
          type: 'account_usage',
          source: 'codex',
          data: {
            type: 'codex/usage_receipt',
            isSubagent: true,
            usage: { promptTokens: 30, completionTokens: 3, segments: [{ id: 'codex-child:0:1', inputTokens: 30, outputTokens: 3 }] },
          },
        },
      });
      f.emit(run2, {
        t: 'event',
        event: {
          type: 'done',
          source: 'codex',
          data: {
            usage: {
              promptTokens: 80,
              completionTokens: 8,
              segments: [{ id: 'codex:0:1', inputTokens: 80, outputTokens: 8 }],
            },
          },
        },
      });
      await vi.waitFor(() => expect(
        seen.filter((event) => event.type === 'account_usage' || event.type === 'done'),
      ).toHaveLength(5));

      const usageEvents = seen.filter((event) => event.type === 'account_usage' || event.type === 'done');
      const segmentIds = (event: AgentEvent) =>
        (event.data as { usage: { segments: Array<{ id: string }> } }).usage.segments.map((s) => s.id);
      expect(segmentIds(usageEvents[0]!)).toEqual([`codex:remote-run:${run1.runId}:0:1`]);
      expect(segmentIds(usageEvents[1]!)).toEqual([`codex-child:remote-run:${run1.runId}:0:1`]);
      expect(segmentIds(usageEvents[2]!)).toEqual([
        `codex:remote-run:${run1.runId}:0:1`,
        `codex:remote-run:${run1.runId}:0:2`,
      ]);
      expect(segmentIds(usageEvents[3]!)).toEqual([`codex-child:remote-run:${run2.runId}:0:1`]);
      expect(segmentIds(usageEvents[4]!)).toEqual([`codex:remote-run:${run2.runId}:0:1`]);
      expect(segmentIds(usageEvents[4]!)[0]).not.toBe(segmentIds(usageEvents[0]!)[0]);
      expect(segmentIds(usageEvents[3]!)[0]).not.toBe(segmentIds(usageEvents[1]!)[0]);
    } finally {
      await handle.close();
      await draining;
    }
  });

  it('keeps an old host startup MCP failure unattributed after one retry', async () => {
    const f = fixture();
    Object.assign(f.state, {
      pluginEngine: true, startFailureName: 'Error',
      startFailure: '[REMOTE_AGENT_UNAVAILABLE] [REMOTE_EXEC_MCP_UNREADY] private-test-body',
    });
    const starting = f.start({ agentKind: 'acp', deviceId: 'executor-m', options: {
      sessionId: 'legacy-mcp', workingDir: project, providerId: 'acp-plugin:fixture:engine', model: 'm',
    } });
    await expect(starting).rejects.toThrow(/could not confirm which startup tool failed/);
    await expect(starting).rejects.not.toThrow(/private-test-body/);
    expect(f.calls.filter(call => call.op === 'open')).toHaveLength(2);
  });

  it.each([true, false])('keeps the replayed briefing out of the prompt after team revocation (promotion before reclaim=%s)', async beforeReclaim => {
    const f = fixture();
    Object.assign(f.state, { ready: true, pluginEngine: true });
    const providerId = 'acp-plugin:fixture:engine';
    const handle = await f.start({ agentKind: 'acp', deviceId: 'executor-m', options: {
      sessionId: 'role-replay', workingDir: project, providerId, model: 'm',
    } });
    let target: AgentSessionHandle | undefined;
    try {
      const first = [...f.runs.values()].at(-1)!;
      const reclaim = async () => {
        f.emit(first, { t: 'closed', reason: 'ended', idleReclaimed: true });
        await flush();
      };
      const handoff = createAcpLeadBriefingHandoff({ currentOwner: () => 'owner',
        readActiveTeamId: async () => 'team', readRole: async () => 'lead' });
      if (!beforeReclaim) await reclaim();
      await applyLeadVendorOptions(handoff, { leadSessionId: 'role-replay', teamId: 'team', newTeam: true }, {
        agentKind: 'acp', agentDeviceId: 'executor-m', workDir: project, setVendorOptions: handle.setVendorOptions!,
      }, () => { throw new Error('remote promotion must not request local hydration'); });
      expect(handoff.hasPending('role-replay')).toBe(false);
      if (beforeReclaim) await reclaim();
      await handle.setVendorOptions!({ orcaRole: null, orcaWorkflowId: null, orcaLeadSessionId: null });
      await handle.send({ type: 'user', content: 'continue without the team' });
      expect([...f.runs.values()].at(-1)!.runId).not.toBe(first.runId);
      const patches = f.wireCalls.filter(call => call.method === 'setVendorOptions').map(call => (call.args as Record<string, unknown>[])[0]!);
      expect(patches).toHaveLength(beforeReclaim ? 2 : 1);
      const replay = patches.at(-1)!;
      expect(replay).toEqual({ orcaRole: null, orcaWorkflowId: null, orcaLeadSessionId: null, pluginEngineRoleBriefing: expect.any(String) });
      if (beforeReclaim) expect(patches[0]).toEqual({ orcaRole: 'lead', orcaWorkflowId: 'team', orcaLeadSessionId: 'role-replay', pluginEngineRoleBriefing: replay.pluginEngineRoleBriefing });
      const sends = f.wireCalls.filter(call => call.method === 'send');
      expect(sends).toHaveLength(1);
      const message = (sends[0]!.args as UserMessage[])[0]!;
      expect(message.content).toBe('continue without the team');

      const prompts: unknown[] = [];
      const engine = new AcpAgent({
        auth: { getState: async () => ({ authenticated: true }), triggerLogin: async () => ({ authenticated: true }),
          logout: async () => {}, getAuthEnv: async () => ({}) },
        runtimeConfig: {}, binaryPath: '', logger: historyLogger, clientInfo: { name: 'test', version: '1' },
        endpoints: { connect: async () => {
          let onLine: ((line: string) => void) | undefined;
          const transport: AcpLineTransport = {
            write(line) {
              const { id, method, params } = JSON.parse(line);
              const result = method === 'initialize' ? { protocolVersion: 1, agentCapabilities: {} }
                : method === 'session/new' ? { sessionId: 'legacy-replay' } : { stopReason: 'end_turn' };
              if (method === 'session/prompt') prompts.push(params.prompt);
              queueMicrotask(() => onLine?.(JSON.stringify({ jsonrpc: '2.0', id, result })));
            },
            onLine(listener) { onLine = listener; return () => { onLine = undefined; }; },
            onClose: () => () => {}, close: async () => {},
          };
          return transport;
        } },
      });
      target = await engine.startSession({ workingDir: project, model: '', providerId });
      await target.setVendorOptions!(replay);
      await target.send(message);
      expect(prompts).toEqual([[{ type: 'text', text: 'continue without the team' }]]);
    } finally { await target?.close(); await handle.close(); }
  });

  it.each([false, true])('keeps or cleans MCP during a pool release (close failure=%s)', async failClose => {
    const f = fixture();
    Object.assign(f.state, { ready: true, maxRuns: 1, idleReclaimMinutes: 1, duration: 30 * 60_000, failClose });
    const handle = await f.open('historical');
    let sibling: Awaited<ReturnType<typeof f.open>> | undefined;
    try {
      const firstRun = [...f.runs.values()].at(-1)!;
      expect(f.mcpSessionCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(60_001);
      sibling = await f.open('sibling');
      expect(f.calls.filter(call => call.op === 'close').map(call => call.runId)).toEqual([firstRun.runId]);
      expect(f.disposed).toEqual([]);
      expect(f.mcpSessionCount()).toBe(failClose ? 1 : 0);
      expect(f.mcpSessionCount('sibling')).toBe(1);
      if (!failClose) {
        await sibling.close();
        sibling = undefined;
        await handle.send({ type: 'user', content: 'wake after pool release' });
        expect(f.mcpSessionCount()).toBe(1);
        const lastSend = f.calls.filter(call => call.method === 'send').at(-1);
        expect(lastSend?.runId).toBe([...f.runs.values()].at(-1)!.runId);
        expect(lastSend?.runId).not.toBe(firstRun.runId);
      }
    } finally {
      f.state.failClose = false;
      await sibling?.close();
      await handle.close();
    }
  });

  it.each([
    ['wrong-resume', false],
    ['wrong-resume', true],
    ['invalid-descriptor', false],
    ['invalid-descriptor', true],
  ] as const)('cleans a rejected reconnect after closing its started run (%s, close failure=%s)', async (reason, failClose) => {
    const f = fixture(); f.state.ready = true;
    const handle = await f.open('historical');
    try {
      const firstRun = [...f.runs.values()].at(-1)!;
      if (reason === 'wrong-resume') {
        await handle.send({ type: 'user', content: 'interrupted turn' });
        f.emit(firstRun, { t: 'closed', reason: 'provider-restarting' });
        const events = handle.events()[Symbol.asyncIterator]();
        expect((await events.next()).value).toMatchObject({ type: 'error', data: { reason: 'remote_agent_restarted' } });
        f.state.startedId = 'wrong-native-session';
      } else {
        f.emit(firstRun, { t: 'closed', reason: 'ended', idleReclaimed: true });
        expect(f.mcpSessionCount()).toBe(0);
        f.state.startedId = '';
      }
      f.state.failClose = failClose;
      await expect(handle.send({ type: 'user', content: 'reconnect' })).rejects.toThrow(
        reason === 'wrong-resume' ? 'original conversation could not be resumed' : 'returned an invalid session',
      );
      const rejectedRun = [...f.runs.values()].at(-1)!;
      expect(rejectedRun.runId).not.toBe(firstRun.runId);
      expect(f.calls.filter(call => call.op === 'close').map(call => call.runId)).toEqual([rejectedRun.runId]);
      expect(f.disposed).toEqual([]);
      expect(f.mcpSessionCount()).toBe(failClose ? 1 : 0);
    } finally { await handle.close(); }
  });

  it.each([
    { reason: 'ended', idleReclaimed: undefined, remaining: 0 },
    { reason: 'closed', idleReclaimed: undefined, remaining: 0 },
    { reason: 'ended', idleReclaimed: true, remaining: 0 },
    { reason: 'missing', idleReclaimed: undefined, remaining: 1 },
    { reason: 'controller-disconnected', idleReclaimed: undefined, remaining: 1 },
  ] as const)('handles MCP when started and $reason arrive before open (idle=$idleReclaimed)', async ({ reason, idleReclaimed, remaining }) => {
    const f = fixture(); f.state.ready = true;
    const handle = await f.open('historical');
    try {
      const firstRun = [...f.runs.values()].at(-1)!;
      f.emit(firstRun, { t: 'closed', reason: 'ended', idleReclaimed: true });
      expect(f.mcpSessionCount()).toBe(0);
      f.state.startupEnd = { reason, idleReclaimed };
      await expect(handle.send({ type: 'user', content: 'reconnect' })).rejects.toThrow(
        reason === 'missing' ? 'temporary link loss' : 'The agent stopped right after starting.',
      );
      expect(f.calls.filter(call => call.op === 'open')).toHaveLength(2);
      expect(f.calls.filter(call => call.op === 'close')).toEqual([]);
      expect(f.disposed).toEqual([]);
      expect(f.mcpSessionCount()).toBe(remaining);
    } finally { await handle.close(); }
  });

  it.each([
    { name: 'AgentStartupStoppedError', remaining: 0 },
    { name: 'AgentStartupCleanupPendingError', remaining: 1 },
  ])('uses the remote startup error to decide MCP cleanup ($name)', async ({ name, remaining }) => {
    const f = fixture(); f.state.ready = true;
    const handle = await f.open('historical');
    try {
      const firstRun = [...f.runs.values()].at(-1)!;
      f.emit(firstRun, { t: 'closed', reason: 'ended', idleReclaimed: true });
      expect(f.mcpSessionCount()).toBe(0);
      f.state.startFailure = 'remote startup failed';
      f.state.startFailureName = name;
      await expect(handle.send({ type: 'user', content: 'reconnect' })).rejects.toMatchObject({
        name, phase: 'start', message: 'remote startup failed',
      });
      expect(f.calls.filter(call => call.op === 'open')).toHaveLength(2);
      expect(f.calls.filter(call => call.op === 'close')).toEqual([]);
      expect(f.disposed).toEqual([]);
      expect(f.mcpSessionCount()).toBe(remaining);
    } finally { await handle.close(); }
  });

  it.each(['missing', 'controller-disconnected', 'future-close-reason'] as const)('retains MCP on unconfirmed remote end (%s)', async reason => {
    const f = fixture(); f.state.ready = true;
    const handle = await f.open('historical');
    try {
      expect(f.mcpSessionCount()).toBe(1);
      const run = [...f.runs.values()].at(-1)!;
      if (reason === 'missing') run.onLost(reason, { code: 'DEVICE_OFFLINE', message: 'temporary link loss' });
      else f.emit(run, { t: 'closed', reason });
      await flush();
      expect(f.mcpSessionCount()).toBe(1);
      if (reason === 'missing') {
        await handle.send({ type: 'user', content: 'continue after temporary link loss' });
        expect(f.mcpSessionCount()).toBe(1);
      }
    } finally { await handle.close(); }
  });

  it.each([false, true])('preserves a live run close receipt through the real starter (idle reclaim=%s)', async idleReclaimed => {
    const f = fixture(); f.state.ready = true;
    const handle = await f.open('historical');
    try {
      await handle.send({ type: 'user', content: 'work' });
      const run = [...f.runs.values()].at(-1)!;
      f.emit(run, { t: 'state', state: { turnRunning: false } });
      f.emit(run, { t: 'closed', reason: idleReclaimed ? 'closed' : 'ended', idleReclaimed });
      const events: AgentEvent[] = [];
      for await (const event of handle.events()) events.push(event);
      expect(events.filter(event => event.type === 'error')).toEqual([
        expect.objectContaining({ data: expect.objectContaining({ reason: 'remote_agent_closed',
          remoteCloseReason: idleReclaimed ? 'closed' : 'ended', remoteRunId: run.runId,
          sdkError: expect.stringContaining(run.runId) }) }),
      ]);
      expect(f.calls.filter(call => call.op === 'open')).toHaveLength(1);
    } finally { await handle.close(); }
  });

  it('ends an already running direct task on a known pause and requires fresh authorization after resume', async () => {
    const f = fixture(); f.state.ready = true; f.state.duration = 30 * 60_000;
    const handle = await f.open('historical');
    guestPermission.status = 'paused'; guestPermission.epoch++;
    for (const listener of guestPermission.listeners) listener();
    await flush();
    expect(liveSharedTaskTarget('historical', f.owner)).toBeNull();
    expect(f.disposed).toEqual(['historical']);
    guestPermission.status = 'active'; guestPermission.epoch++; f.state.ownerOffline = true;
    const failed = expect(f.open('historical', f.owner, 'm', 'native-original', 1_250))
      .rejects.toThrow('[SHARED_TASK_RECOVERY_timeout] [SHARED_TASK_STAGE_owner] [SHARED_TASK_CODE_NOT_CONNECTED]');
    await vi.advanceTimersByTimeAsync(2_000);
    await failed;
    expect(f.calls.filter(call => call.op === 'open')).toHaveLength(1);
    await handle.close();
  });

  it('reports an owner pause as the share state, not as a machine recovery failure', async () => {
    const f = fixture(); f.state.ready = true; f.state.ownerPaused = true;
    const opening = f.open('historical', f.owner, 'm', 'native-original');
    await expect(opening).rejects.toThrow(/^\[REMOTE_AGENT_SHARE_PAUSED\]/);
    await expect(opening).rejects.not.toThrow('SHARED_TASK_RECOVERY');
    expect(f.calls.filter(call => call.op === 'open' || call.op === 'allocate')).toHaveLength(0);
  });

  it.each(['send', 'setModel'] as const)('ends the original grant on wall-clock expiry before %s even if the monotonic clock did not advance', async action => {
    const f = fixture(); f.state.ready = true;
    const handle = await f.open('historical');
    vi.setSystemTime(Date.now() + 2001);
    await expect(action === 'send' ? handle.send({ type: 'user', content: 'must not run' })
      : handle.setModel!('other-model')).rejects.toThrow('REMOTE_AGENT_EXPIRED');
    expect(f.calls.filter(call => call.op === 'allocate')).toHaveLength(1);
    expect(liveSharedTaskTarget('historical', f.owner)).toBeNull();
    await handle.close();
  });

  it('re-authorizes only the original executor when its cached task grant was lost in an M restart', async () => {
    const f = fixture(); f.state.ready = true; f.state.duration = 60_000;
    const first = await f.open('historical'); await first.close({ reason: 'navigation' });
    await vi.advanceTimersByTimeAsync(20_000);
    f.state.duration = 30 * 60_000;
    f.state.loseGrantOnOpen = true;
    const resumed = await f.open('historical', f.owner, 'm', 'native-only-on-m');
    expect(f.calls.filter(call => call.op === 'allocate')).toHaveLength(2);
    expect(f.calls.filter(call => call.op === 'direct-locate')).toHaveLength(0);
    expect(f.calls.filter(call => call.op === 'open').map(call => call.device)).toEqual([f.target, f.target, f.target]);
    expect(liveSharedTaskTarget('historical', f.owner)).toBe(f.target);
    const disposedBeforeExpiry = f.disposed.length;
    await vi.advanceTimersByTimeAsync(40_000 + 1);
    expect(liveSharedTaskTarget('historical', f.owner)).toBeNull();
    expect(f.disposed).toHaveLength(disposedBeforeExpiry + 1);
    await resumed.close();
  });

  it('cannot return a cached grant after it was explicitly released while the live M probe was in flight', async () => {
    const f = fixture(); f.state.ready = true; f.state.duration = 60_000;
    const first = await f.open('historical'); await first.close({ reason: 'navigation' });
    const gate = deferred(), invoke = historyInvoke.getMockImplementation()!;
    historyInvoke.mockImplementationOnce(async (...args: unknown[]) => { await gate.promise; return invoke(...args); });
    const pending = authorizeSharedTaskHistory(f.owner, 'historical', 'codex', 'm'); void pending.catch(() => undefined);
    await flush(); forgetSharedTaskAuthorization(f.owner, 'historical'); gate.resolve();
    await expect(pending).rejects.toThrow('[SHARED_TASK_RECOVERY_history] [SHARED_TASK_STAGE_authorization]');
    expect(f.calls.filter(call => call.op === 'allocate')).toHaveLength(1);
  });

  it('does not reopen historical M after its retained window is released during O reauthorization', async () => {
    const f = fixture(); f.state.ready = true; f.state.duration = 10 * 60_000;
    const first = await f.open('historical'); await first.close({ reason: 'navigation' });
    f.state.loseGrantOnOpen = true; f.state.blockAllocation = true;
    const pending = f.open('historical', f.owner, 'm', 'native-only-on-m'); void pending.catch(() => undefined);
    try {
      await vi.waitFor(() => expect(f.calls.filter(call => call.op === 'allocate')).toHaveLength(2));
      forgetSharedTaskAuthorization(f.owner, 'historical');
    } finally { f.allocation.resolve(); }
    await expect(pending).rejects.toThrow('[SHARED_TASK_RECOVERY_history] [SHARED_TASK_STAGE_authorization]');
    expect(f.calls.filter(call => call.op === 'open')).toHaveLength(2);
  });

  it.each(['model', 'task', 'explicit-link-close', 'wall-expiry'] as const)('never reuses a historical grant across %s during O outage', async boundary => {
    const f = fixture(); f.state.ready = true; f.state.duration = 30 * 60_000;
    const first = await f.open('historical'); await first.close({ reason: 'navigation' });
    f.state.ownerOffline = true;
    if (boundary === 'explicit-link-close') historyCloseEpoch.mockReturnValue(1);
    if (boundary === 'wall-expiry') vi.setSystemTime(Date.now() + 30 * 60_000);
    const before = f.calls.filter(call => call.op === 'open').length;
    const failed = expect(f.open(boundary === 'task' ? 'unrelated' : 'historical', f.owner,
      boundary === 'model' ? 'other-model' : 'm', 'native-only-on-m', 1_250))
      .rejects.toThrow('[SHARED_TASK_RECOVERY_timeout] [SHARED_TASK_STAGE_owner] [SHARED_TASK_CODE_NOT_CONNECTED]');
    await vi.advanceTimersByTimeAsync(2_000);
    await failed;
    expect(f.calls.filter(call => call.op === 'open')).toHaveLength(before);
  });

  it.each(['allocate', 'MCP', 'started', 'ordinary'] as const)('cancels the exact creation during %s without late fallback/open', async stage => {
    const f = fixture(), owner = {};
    f.state.blockAllocation = stage === 'allocate';
    f.state.blockPrepare = stage === 'MCP' || stage === 'ordinary';
    let rejected: unknown;
    let live: Awaited<ReturnType<typeof f.open>> | undefined;
    const pending = runSessionCreationAttempt('pending', () => owner,
      async () => (live = await f.open('pending', stage === 'ordinary' ? 'same-account-m' : f.owner)))
      .catch(error => { rejected = error; });
    try {
    await flush();
    if (stage === 'started') await vi.waitFor(() => expect(f.runs.size).toBe(1), { interval: 1 });
    captureSessionCreationCancellation(owner, 'pending')(); await flush();
    expect(String(rejected)).toContain('REMOTE_AGENT_EXPIRED');
    const openCount = f.calls.filter(call => call.op === 'open').length;
    const callsAtCancel = f.calls.length;
    f.allocation.resolve(); f.prepare.resolve();
    for (const run of f.runs.values()) f.started(run);
    await pending; await flush();
    expect(f.calls.filter(call => call.op === 'open')).toHaveLength(openCount);
    expect(f.calls.slice(callsAtCancel).filter(call => ['open', 'upload', 'caps'].includes(call.op))).toEqual([]);
    if (stage !== 'ordinary') expect(f.calls).toContainEqual(expect.objectContaining({
      device: f.owner, op: 'direct-release', sessionId: 'pending', generation: f.generation,
    }));
    if (stage === 'MCP' || stage === 'started' || stage === 'ordinary') expect(f.disposed).toEqual(['pending']);
    expect(f.calls.filter(call => call.device === f.owner && call.op === 'open')).toEqual([]);
    } finally {
      cancelPendingRemoteStart('pending');
      f.allocation.resolve(); f.prepare.resolve(); await flush();
      for (const run of f.runs.values()) f.emit(run, { t: 'closed', reason: 'closed' });
      await flush(); await live?.close({ reason: 'account-boundary' });
    }
  });

  it('rejects pending startup and closes reverse HTTP/WS and local tools at the deadline, before remote close', async () => {
    const f = fixture(); f.state.blockClose = true;
    const executorClose = vi.spyOn(RemoteExecutor.prototype, 'close');
    const relayClose = vi.spyOn(ExecServerRelay.prototype, 'close');
    const relayFrame = vi.spyOn(ExecServerRelay.prototype, 'handle').mockImplementation(() => {});
    let requestSignal: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn((_url: unknown, init: RequestInit) => new Promise((_resolve, reject) => {
      requestSignal = init.signal!;
      requestSignal.addEventListener('abort', () => reject(new Error('fixture request aborted')), { once: true });
    })));
    let rejected: unknown;
    const pending = f.open().catch(error => { rejected = error; });
    await flush();
    await vi.waitFor(() => expect(f.runs.size).toBe(1), { interval: 1 });
    const run = [...f.runs.values()][0]!;
    f.emit(run, { t: 'request', requestId: '33333333-3333-4333-8333-333333333333', request: { type: 'http', method: 'POST', path: '/mcp/fixture', headers: [], body: Buffer.from('{}').toString('base64') } });
    f.emit(run, { t: 'ws', connId: 'ws-1', kind: 'open' });
    await flush();
    expect(requestSignal?.aborted).toBe(false);
    expect(relayFrame).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2001);
    expect(String(rejected)).toContain('REMOTE_AGENT_EXPIRED');
    expect(requestSignal?.aborted).toBe(true);
    expect(f.disposed).toEqual(['pending']);
    expect(executorClose).toHaveBeenCalledTimes(1);
    expect(relayClose).toHaveBeenCalledTimes(1);
    f.started(run);
    f.emit(run, { t: 'ws', connId: 'ws-late', kind: 'open' });
    await flush();
    expect(relayFrame).toHaveBeenCalledTimes(1);
    expect(liveSharedTaskTarget('pending', f.owner)).toBeNull();
    expect(f.calls.filter(call => call.op === 'open')).toHaveLength(1);
    f.pendingClose.resolve(); await pending; await flush();
  });

  it('rejects during MCP preparation, closes the executor immediately, and disposes late preparation without opening M', async () => {
    const f = fixture(); f.state.blockPrepare = true;
    const closed = vi.spyOn(RemoteExecutor.prototype, 'close');
    let rejected: unknown;
    const pending = f.open().catch(error => { rejected = error; });
    await flush();
    await vi.advanceTimersByTimeAsync(2001);
    expect(String(rejected)).toContain('REMOTE_AGENT_EXPIRED');
    expect(closed).toHaveBeenCalledTimes(1);
    expect(f.disposed).toEqual([]);
    f.prepare.resolve(); await pending; await flush();
    expect(f.disposed).toEqual(['pending']);
    expect(closed).toHaveBeenCalledTimes(1);
    expect(f.calls.filter(call => call.op === 'open')).toEqual([]);
  });

  it.each([0, null, Number.NaN, 1800001, 'spent-in-caps', 'bad-device'])('never opens M for an invalid or exhausted allocation: %s', async lifetime => {
    const f = fixture(); f.state.ready = true;
    if (lifetime === 'spent-in-caps') f.state.delayCaps = 3000;
    else if (lifetime === 'bad-device') f.state.device = '';
    else f.state.duration = lifetime;
    const handle = await f.open();
    expect(f.calls.filter(call => call.op === 'open').map(call => call.device)).toEqual([f.owner]);
    expect(f.calls.filter(call => call.op === 'direct-release')).toEqual([
      expect.objectContaining({ device: f.owner, sessionId: 'pending', generation: f.generation }),
    ]);
    await handle.close();
  });

  it.each([2000, undefined])('hands off one active lease and rearms on successful renewal, including legacy O: %s', async duration => {
    const f = fixture(); f.state.ready = true; f.state.duration = duration;
    const handle = await f.open();
    const sibling = await f.open('sibling');
    if (duration === undefined) {
      await vi.advanceTimersByTimeAsync(2001);
      expect(f.disposed).toEqual([]);
    } else {
      await vi.advanceTimersByTimeAsync(1000);
      await handle.setModel!('m2');
      f.state.ownerOffline = true;
      await vi.advanceTimersByTimeAsync(1001);
      expect(f.disposed).not.toContain('pending');
      await vi.advanceTimersByTimeAsync(1000);
      expect(f.disposed).toContain('pending');
      expect(f.disposed).not.toContain('sibling');
    }
    await handle.close(); await sibling.close();
  });

  it('cancels allocation before any M probe, releases only the late generation, and preserves a replacement attempt', async () => {
    const f = fixture(); f.state.blockAllocation = true;
    let rejected: unknown;
    const old = f.open().catch(error => { rejected = error; });
    await flush(); cancelPendingRemoteStart('pending'); await flush();
    expect(String(rejected)).toContain('REMOTE_AGENT_EXPIRED');
    expect(f.calls.filter(call => call.device === f.target)).toEqual([]);
    f.state.blockAllocation = false; f.state.ready = true;
    const replacement = await f.open();
    const before = f.calls.filter(call => call.device === f.target).length;
    f.allocation.resolve(); await old; await flush();
    expect(f.calls.filter(call => call.device === f.target)).toHaveLength(before);
    expect(f.calls.filter(call => call.op === 'direct-release')).toEqual([
      expect.objectContaining({ sessionId: 'pending', generation: f.generation }),
    ]);
    expect(f.disposed).toEqual([]);
    expect(liveSharedTaskTarget('pending', f.owner)).toBe(f.target);
    await replacement.close();
  });

  it('does not retry a deleted direct task through O after MCP preparation completes late', async () => {
    const f = fixture(); f.state.blockPrepare = true;
    let rejected: unknown;
    const pending = f.open().catch(error => { rejected = error; });
    await flush(); cancelPendingRemoteStart('pending'); await flush();
    expect(String(rejected)).toContain('REMOTE_AGENT_EXPIRED');
    f.state.blockPrepare = false; f.state.ready = true;
    f.prepare.resolve(); await pending; await flush();
    expect(f.calls.filter(call => call.op === 'open')).toEqual([]);
    expect(f.disposed).toEqual(['pending']);
    expect(f.calls.filter(call => call.op === 'direct-release')).toEqual([
      expect.objectContaining({ sessionId: 'pending', generation: f.generation }),
    ]);
  });

  it('keeps a newer same-session start alive when only the old pending attempt reaches its deadline', async () => {
    const f = fixture();
    let rejected: unknown;
    const old = f.open().catch(error => { rejected = error; });
    await vi.waitFor(() => expect(f.runs.size).toBe(1), { interval: 1 });
    f.state.ready = true; f.state.duration = 20000;
    const replacement = await f.open('pending', f.owner, 'm2');
    await vi.advanceTimersByTimeAsync(2001);
    expect(String(rejected)).toContain('REMOTE_AGENT_EXPIRED');
    expect(f.disposed).toEqual(['pending']);
    expect(liveSharedTaskTarget('pending', f.owner)).toBe(f.target);
    await old; await replacement.close();
    expect(f.disposed).toEqual(['pending', 'pending']);
  });

  it('fails a historical M startup at expiry without sending its native resume ID to O', async () => {
    const f = fixture();
    let rejected: unknown;
    const pending = f.open('historical', f.owner, 'm', 'native-only-on-m').catch(error => { rejected = error; });
    await vi.waitFor(() => expect(f.runs.size).toBe(1), { interval: 1 });
    await vi.advanceTimersByTimeAsync(2001);
    expect(String(rejected)).toContain('REMOTE_AGENT_EXPIRED');
    expect(f.calls.filter(call => call.op === 'open').map(call => call.device)).toEqual([f.target]);
    expect(f.disposed).toEqual(['historical']);
    await pending;
  });

  it('cleans a prepared handle when archive cancels the early renewal before starter handoff', async () => {
    const f = fixture(); f.state.duration = undefined; f.state.blockClose = true;
    let rejected: unknown;
    const pending = f.open().catch(error => { rejected = error; });
    await vi.waitFor(() => expect(f.runs.size).toBe(1), { interval: 1 });
    await vi.advanceTimersByTimeAsync(20 * 60000 + 1);
    f.state.blockAllocation = true;
    f.started([...f.runs.values()][0]!); await flush();
    expect(f.calls.filter(call => call.op === 'allocate')).toHaveLength(2);
    cancelPendingRemoteStart('pending'); await flush();
    expect(String(rejected)).toContain('REMOTE_AGENT_EXPIRED');
    expect(f.disposed).toEqual(['pending']);
    f.allocation.resolve(); await flush();
    expect(f.calls.filter(call => call.op === 'direct-release')).toContainEqual(
      expect.objectContaining({ sessionId: 'pending', generation: '22222222-2222-4222-8222-222222222222' }),
    );
    f.pendingClose.resolve(); await pending; await flush();
    expect(f.calls.filter(call => call.op === 'open')).toHaveLength(1);
  });

  it('does not contact O or M for an already-aborted history or pinned executor attempt', async () => {
    const f = fixture();
    const abort = new AbortController();
    const reason = new Error('[REMOTE_AGENT_EXPIRED] archived'); abort.abort(reason);
    await expect(authorizeSharedTaskHistory(f.owner, 'history', 'codex', 'm', abort.signal)).rejects.toBe(reason);
    await expect(authorizeSharedTaskExecutor(f.owner, 'history', 'codex', 'm', 'executor-m', false, abort.signal)).rejects.toBe(reason);
    expect(f.calls).toEqual([]); expect(historyOpenLink).not.toHaveBeenCalled();
  });

  it.each(['locate', 'allocate', 'link', 'caps-success', 'caps-failure'] as const)('keeps history cancellation terminal through %s and releases only the returned generation', async stage => {
    const f = fixture(), gate = deferred(), abort = new AbortController();
    const reason = new Error('[REMOTE_AGENT_EXPIRED] archived history');
    const requests: Array<{ op: string; sessionId?: string; generation?: string }> = [];
    const caps = { version: 1, maxRuns: 10, uploadChunkBytes: 65536, maxPayloadBytes: 1000000,
      virtualWorkspace: true, directGuestExecution: true, agents: [{ kind: 'codex', available: true }] };
    historyInvoke.mockImplementation(async (_device, _channel, [request]) => {
      requests.push(request);
      if (request.op === 'direct-locate') {
        if (stage === 'locate') { await gate.promise; throw new Error('[REMOTE_AGENT_PEER_TOO_OLD] late old O response'); }
        return { ok: true, result: { deviceId: 'executor-m' } };
      }
      if (request.op === 'allocate') {
        if (stage === 'allocate') await gate.promise;
        return { ok: true, result: { deviceId: 'executor-m', generation: f.generation, leaseDurationMs: 2000 } };
      }
      if (request.op === 'caps') {
        await gate.promise;
        if (stage === 'caps-failure') throw new Error('late caps transport failure');
        return { ok: true, result: caps };
      }
      return { ok: true, result: {} };
    });
    if (stage === 'link') historyOpenLink.mockImplementation(() => gate.promise);
    const pending = authorizeSharedTaskHistory(f.owner, 'history', 'codex', 'm', abort.signal);
    void pending.catch(() => undefined);
    await flush(); abort.abort(reason); gate.resolve();
    await expect(pending).rejects.toBe(reason); await flush();
    expect(requests.filter(request => request.op === 'direct-release')).toEqual(stage === 'locate' ? [] : [
      { op: 'direct-release', sessionId: 'history', generation: f.generation },
    ]);
    expect(requests.filter(request => request.op === 'caps')).toHaveLength(stage.startsWith('caps-') ? 1 : 0);
    if (stage === 'locate') expect(requests.filter(request => request.op === 'allocate')).toEqual([]);
    if (stage === 'allocate') expect(historyOpenLink).not.toHaveBeenCalled();
  });

  it('preserves legacy O lookup fallback and missing lifetime, but never substitutes another historical M', async () => {
    const f = fixture();
    historyInvoke.mockRejectedValueOnce(new Error('[REMOTE_AGENT_PEER_TOO_OLD] old O'));
    await expect(authorizeSharedTaskHistory(f.owner, 'legacy', 'codex', 'm')).resolves.toEqual({ target: f.owner, direct: false });
    f.state.duration = undefined;
    await expect(authorizeSharedTaskExecutor(f.owner, 'legacy', 'codex', 'm', 'executor-m')).resolves.toMatchObject({ target: f.target, direct: true });
    historyInvoke.mockResolvedValueOnce({ ok: true, result: { deviceId: 'different-m', generation: f.generation, leaseDurationMs: 2000 } });
    await expect(authorizeSharedTaskExecutor(f.owner, 'history', 'codex', 'm', 'executor-m')).rejects.toThrow('[SHARED_TASK_RECOVERY_history]');
  });

  it('checks fork write admission before releasing an executor grant after a failed link', async () => {
    const f = fixture();
    let current = true;
    historyOpenLink.mockImplementationOnce(async () => {
      current = false;
      throw Object.assign(new Error('failed link'), { code: 'ACCESS_REVOKED' });
    });
    const checkRelease = () => { if (!current) throw new Error('fork writer retired'); };
    await expect(authorizeSharedTaskExecutor(f.owner, 'child', 'codex', 'm', 'executor-m', checkRelease))
      .rejects.toThrow('fork writer retired');
    expect(f.calls.filter(call => call.op === 'allocate')).toHaveLength(1);
    expect(f.calls.filter(call => call.op === 'direct-release')).toEqual([]);
  });

  it.each(['source', 'child', 'native'] as const)('rechecks %s fork write admission after a cold link opens', async operation => {
    for (const retired of [true, false]) {
      const f = fixture();
      const preparing = deferred(), ready = deferred();
      const writer = new AbortController();
      const sent = vi.fn();
      const checkWrite = () => writer.signal.throwIfAborted();
      const invoke = historyInvoke.getMockImplementation()!;
      historyInvoke.mockImplementation(async (device, channel, [request], options) => {
        if (request.op === 'caps' && operation === 'native') {
          return { ok: true, result: { version: 1, maxRuns: 1, uploadChunkBytes: 65536, maxPayloadBytes: 1000000, agents: [], nativeFork: true } };
        }
        if (request.op !== (operation === 'native' ? 'fork' : 'allocate')) return invoke(device, channel, [request], options);
        preparing.resolve();
        await ready.promise;
        options?.preSend?.();
        sent();
        return operation === 'native' ? { ok: true, result: { newSdkSessionId: 'native-child', uuidMap: [] } }
          : invoke(device, channel, [request], options);
      });
      const pending = operation === 'source'
        ? authorizeSharedTaskHistory(f.owner, 'history', 'codex', 'm', undefined, null, undefined, checkWrite)
        : operation === 'child'
          ? authorizeSharedTaskExecutor(f.owner, 'child', 'codex', 'm', 'executor-m', checkWrite)
          : forkRemoteAgentSession(remoteAgentInvoker(f.target, historyInvoke), {
            sourceSessionId: 'history', newSessionId: 'child', agentKind: 'codex', sourceSdkSessionId: 'native-source', model: 'm',
          }, undefined, checkWrite);
      await Promise.race([preparing.promise, pending]);
      if (retired) writer.abort(new Error('fork writer retired'));
      ready.resolve();
      if (retired) await expect(pending).rejects.toThrow();
      else await pending;
      expect(sent).toHaveBeenCalledTimes(Number(!retired));
    }
  });

  it.each([false, true])('rechecks fork release admission after a cold link opens (retired=%s)', async retired => {
    const f = fixture();
    const opening = deferred(), ready = deferred();
    const writer = new AbortController();
    const sent = vi.fn();
    historyOpenLink.mockRejectedValueOnce(Object.assign(new Error('failed link'), { code: 'ACCESS_REVOKED' }));
    const invoke = historyInvoke.getMockImplementation()!;
    historyInvoke.mockImplementation(async (device, channel, [request], options) => {
      if (request.op !== 'direct-release') return invoke(device, channel, [request], options);
      opening.resolve();
      await ready.promise;
      options?.preSend?.();
      sent(device, request);
      return { ok: true, result: {} };
    });

    const pending = authorizeSharedTaskExecutor(f.owner, 'child', 'codex', 'm', 'executor-m', () => writer.signal.throwIfAborted());
    const failure = expect(pending).rejects.toThrow();
    await opening.promise;
    if (retired) writer.abort(new Error('fork writer retired'));
    ready.resolve();
    await failure;
    expect(sent.mock.calls).toEqual(retired ? [] : [[f.owner, {
      op: 'direct-release', sessionId: 'child', generation: f.generation,
    }]]);
  });

  it.each([
    { retry: false, retired: true }, { retry: false, retired: false },
    { retry: true, retired: true }, { retry: true, retired: false },
  ].flatMap(entry => ['release', 'allocate'].map(operation => ({ ...entry, operation }))))('rechecks fork $operation admission on availability dispatch (retry=$retry, retired=$retired)', async ({ retry, retired, operation }) => {
    const f = fixture();
    rememberSharedTaskAuthorization(f.owner, 'child', 'codex', 'm', {
      target: f.target, direct: true, availability: true, generation: f.generation,
      leaseDeadline: performance.now() + 30_000, wallDeadline: Date.now() + 30_000, authorizedUntil: Date.now() + 30_000,
    });
    const preparing = deferred(), ready = deferred();
    const writer = new AbortController();
    let attempts = 0;
    const writes = vi.fn();
    const http = createServerApiClient({
      auth: { getAccessToken: () => 'fixture', refresh: async () => true, invalidateSession: vi.fn() },
      log: historyLogger, locale: () => 'zh-CN',
      fetch: async (url, init) => {
        attempts++;
        if (retry && attempts === 1) return Response.json({ error: { code: 'TOKEN_EXPIRED' } }, { status: 401 });
        writes(new URL(String(url)).pathname, JSON.parse(String(init?.body)));
        return Response.json(operation === 'release' ? {} : {
          shareId: 'startup-budget', sessionId: 'child', kind: 'codex', model: 'm', executorDeviceId: 'executor-m',
          generation: f.generation, expiresAt: Date.now() + 30_000,
        });
      },
    });
    vi.spyOn(desktopApi, 'serverApiFetch').mockImplementation((path, options) => http(path, {
      ...options, prepareHop: async () => {
        if (retry && attempts === 0) return;
        preparing.resolve();
        await ready.promise;
      },
    }));

    const checkWrite = () => writer.signal.throwIfAborted();
    const pending = operation === 'release'
      ? releaseSharedTaskAuthorization(f.owner, 'child', f.generation, checkWrite)
      : allocateShareAvailability('startup-budget', 'child', 'codex', 'm', checkWrite);
    await preparing.promise;
    if (retired) writer.abort(new Error('fork writer retired'));
    ready.resolve();
    await (retired ? pending.catch(() => undefined) : pending);
    expect(attempts).toBe(Number(retry) + Number(!retired));
    expect(writes.mock.calls).toEqual(retired ? [] : [[
      '/api/device-link/provider-shares/availability/startup-budget/' + (operation === 'release' ? 'status' : 'allocate'),
      operation === 'release' ? { sessionId: 'child', generation: f.generation, running: false } : { sessionId: 'child', kind: 'codex', model: 'm' },
    ]]);
  });

  it.each(['TIMEOUT', 'ACCESS_REVOKED'] as const)('bounds pinned history handshake recovery for %s', async code => {
    const f = fixture();
    historyOpenLink.mockRejectedValueOnce(Object.assign(new Error(code === 'ACCESS_REVOKED'
      ? '[SHARED_TASK_RECOVERY_timeout] old diagnostic' : 'private transport details'), { code }));
    const opening = authorizeSharedTaskExecutor(f.owner, 'history', 'codex', 'm', 'executor-m');
    if (code === 'TIMEOUT') {
      await expect(opening).resolves.toMatchObject({ target: f.target, direct: true });
      expect(historyOpenLink).toHaveBeenCalledTimes(2);
    } else {
      await expect(opening).rejects.toThrow('[SHARED_TASK_RECOVERY_denied]');
      expect(historyOpenLink).toHaveBeenCalledTimes(1);
    }
    expect(f.calls.filter(call => call.op === 'allocate')).toHaveLength(1);
    expect(f.calls.some(call => call.op === 'open' || call.op === 'call')).toBe(false);
  });

  it('keeps ordinary archive cancellation attempt-local when a replacement with the same session is starting', async () => {
    const f = fixture(); f.state.blockPrepare = true;
    let rejected: unknown;
    const pending = f.open('ordinary', 'same-account-m').catch(error => { rejected = error; });
    await flush(); cancelPendingRemoteStart('ordinary'); await flush();
    f.state.blockPrepare = false; f.state.ready = true;
    const next = await f.open('ordinary', 'same-account-m');
    f.prepare.resolve(); await pending; await flush();
    expect(String(rejected)).toContain('REMOTE_AGENT_EXPIRED');
    expect(f.calls.filter(call => call.op === 'open')).toHaveLength(1);
    expect(f.disposed).toEqual(['ordinary']);
    await next.close();
    expect(f.disposed).toEqual(['ordinary', 'ordinary']);
  });

  it.each([
    ['relay disconnect', () => { throw new Error('[DEVICE_LINK_NOT_CONNECTED] sample details'); }],
    ['structured relay disconnect', () => ({ ok: false, error: { code: 'IPC_ERROR', message: '[LINK_NOT_OPEN] sample details' } })],
    ['device offline', () => ({ ok: false, error: { code: 'DEVICE_LINK_DEVICE_OFFLINE', message: 'sample details' } })],
  ] as const)('retries read-only shared history location without a restart marker after %s', async (_case, failure) => {
    const f = fixture();
    let calls = 0;
    historyInvoke.mockImplementation(async (_device, _channel, [request]) => {
      if (request.op !== 'direct-locate') throw new Error('unexpected operation');
      calls += 1;
      return calls < 3 ? failure() : { ok: true, result: null };
    });
    const outcome = authorizeSharedTaskHistory(f.owner, 'temporary-link', 'codex', 'm');
    await expect(outcome).resolves.toEqual({ target: f.owner, direct: false });
    expect(calls).toBe(3);
  });

  it('ends read-only shared history location at the deadline and retains the link code', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const f = fixture();
    historyInvoke.mockImplementation(async (_device, _channel, [request]) => {
      if (request.op !== 'direct-locate') throw new Error('unexpected operation');
      throw new Error('[DEVICE_LINK_NOT_CONNECTED] sample details');
    });
    const outcome = authorizeSharedTaskHistory(f.owner, 'offline-deadline', 'codex', 'm',
      undefined, null, performance.now() + 1_250).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(2_000);
    const error = await outcome;
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain('[SHARED_TASK_STAGE_owner]');
    expect(String(error)).toContain('[SHARED_TASK_CODE_NOT_CONNECTED]');
    expect(String(error)).not.toContain('sample details');
    expect(readStartupReplayScope(error)).toBe('none');
    const callsAtDeadline = historyInvoke.mock.calls.length;
    expect(callsAtDeadline).toBeGreaterThanOrEqual(2);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(historyInvoke).toHaveBeenCalledTimes(callsAtDeadline);
  });

  it.each([undefined, 300_000])('caps shared history relay retries at two minutes with caller budget %s', async callerBudget => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const f = fixture();
    historyInvoke.mockImplementation(async (_device, _channel, [request]) => {
      if (request.op !== 'direct-locate') throw new Error('unexpected operation');
      throw new Error('[DEVICE_LINK_NOT_CONNECTED] sample details');
    });
    const settled = vi.fn();
    const callerDeadline = callerBudget === undefined ? undefined : performance.now() + callerBudget;
    void authorizeSharedTaskHistory(f.owner, 'relay-deadline', 'codex', 'm', undefined, null, callerDeadline)
      .then(settled, settled);

    await vi.advanceTimersByTimeAsync(119_999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledOnce();
    const error = settled.mock.calls[0]?.[0];
    expect(String(error)).toContain('[SHARED_TASK_STAGE_owner]');
    expect(String(error)).toContain('[SHARED_TASK_CODE_NOT_CONNECTED]');
    expect(readStartupReplayScope(error)).toBe('none');
  });

  it('keeps retrying shared history location timeouts beyond two minutes when the peer is restarting', async () => {
    const f = fixture();
    vi.mocked(mockIsPeerRestarting).mockImplementation(deviceId => deviceId === f.owner);
    const recoveryAt = performance.now() + 145_000;
    historyInvoke.mockImplementation(async (_device, _channel, [request]) => {
      if (request.op !== 'direct-locate') throw new Error('unexpected operation');
      if (performance.now() < recoveryAt) {
        throw Object.assign(new Error('locate timed out'), { code: 'INVOKE_TIMEOUT' });
      }
      return { ok: true, result: null };
    });
    const settled = vi.fn();
    void authorizeSharedTaskHistory(f.owner, 'restart-location-deadline', 'codex', 'm')
      .then(settled, settled);

    try {
      await vi.advanceTimersByTimeAsync(120_000);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(settled).toHaveBeenCalledExactlyOnceWith({ target: f.owner, direct: false });
    } finally {
      vi.mocked(mockIsPeerRestarting).mockReturnValue(false);
    }
  });

  it.each([
    ['NOT_A_TRANSPORT_CODE', 'unknown'],
    ['ACCESS_REVOKED', 'denied'],
  ] as const)('does not retry shared history location on %s', async (code, reason) => {
    const f = fixture();
    historyInvoke.mockImplementation(async (_device, _channel, [request]) => {
      if (request.op !== 'direct-locate') throw new Error('unexpected operation');
      return { ok: false, error: { code, message: '[DEVICE_LINK_NOT_CONNECTED] sample details' } };
    });
    await expect(authorizeSharedTaskHistory(f.owner, 'terminal-location-error', 'codex', 'm'))
      .rejects.toThrow('[SHARED_TASK_RECOVERY_' + reason + ']');
    expect(historyInvoke).toHaveBeenCalledOnce();
  });

  it('stops direct-locate retries immediately on account switch even without an AbortSignal', async () => {
    vi.useFakeTimers();
    const prevSession = getActiveAppSession();
    let restarting = true;
    vi.mocked(mockIsPeerRestarting).mockImplementation(() => restarting);
    try {
      commitVolatileAppSession('cloud', 'user-a');
      const f = fixture();
      let locateCalls = 0;
      historyInvoke.mockImplementation(async (_device, _channel, [request]) => {
        if (request.op === 'direct-locate') {
          locateCalls += 1;
          throw Object.assign(new Error('locate timed out'), { code: 'INVOKE_TIMEOUT' });
        }
        return { ok: true, result: {} };
      });
      const pending = authorizeSharedTaskHistory(f.owner, 'sess-user-a', 'codex', 'm')
        .then(value => ({ value }), error => ({ error }));
      await vi.advanceTimersByTimeAsync(0);
      const callsBeforeSwitch = locateCalls;
      expect(callsBeforeSwitch).toBe(2);

      restarting = false;
      commitVolatileAppSession('cloud', 'user-b');
      await vi.advanceTimersByTimeAsync(30_000);

      const settled = await pending;
      expect('error' in settled).toBe(true);
      expect(String((settled as { error: unknown }).error)).toContain('[SHARED_TASK_RECOVERY_denied]');
      expect(locateCalls).toBe(callsBeforeSwitch);
    } finally {
      vi.mocked(mockIsPeerRestarting).mockReturnValue(false);
      commitVolatileAppSession(prevSession.mode, prevSession.dataOwnerId);
    }
  });

  it('tolerates transient share list unavailability during history locate while unconditionally fencing accessEpoch', async () => {
    vi.useFakeTimers();
    let restarting = true;
    vi.mocked(mockIsPeerRestarting).mockImplementation(() => restarting);
    const prevUnavailable = guestPermission.unavailable;
    const prevEpoch = guestPermission.epoch;
    try {
      const f = fixture();
      let calls = 0;
      historyInvoke.mockImplementation(async (_device, _channel, [request]) => {
        if (request.op === 'direct-locate') {
          calls += 1;
          if (calls <= 2) {
            guestPermission.unavailable = true;
            throw Object.assign(new Error('owner restarting'), { code: 'DEVICE_OFFLINE' });
          }
          guestPermission.unavailable = false;
          return { ok: true, result: null };
        }
        return { ok: true, result: {} };
      });
      const recoveredPromise = authorizeSharedTaskHistory(f.owner, 'sess-transient-list', 'codex', 'm');
      await vi.advanceTimersByTimeAsync(15_000);
      await expect(recoveredPromise).resolves.toMatchObject({ target: f.owner, direct: false });
      expect(calls).toBeGreaterThanOrEqual(3);

      guestPermission.unavailable = true;
      let calls2 = 0;
      historyInvoke.mockImplementation(async (_device, _channel, [request]) => {
        if (request.op === 'direct-locate') {
          calls2 += 1;
          throw Object.assign(new Error('owner restarting'), { code: 'INVOKE_TIMEOUT' });
        }
        return { ok: true, result: {} };
      });
      const pending2 = authorizeSharedTaskHistory(f.owner, 'sess-unavailable-entry', 'codex', 'm')
        .then(value => ({ value }), error => ({ error }));
      await vi.advanceTimersByTimeAsync(0);
      const callsBeforeBump = calls2;
      guestPermission.epoch += 1;
      restarting = false;
      await vi.advanceTimersByTimeAsync(30_000);
      const settled2 = await pending2;
      expect('error' in settled2).toBe(true);
      expect(String((settled2 as { error: unknown }).error)).toContain('[SHARED_TASK_RECOVERY_denied]');
      expect(calls2).toBe(callsBeforeBump);
    } finally {
      guestPermission.unavailable = prevUnavailable;
      guestPermission.epoch = prevEpoch;
      vi.mocked(mockIsPeerRestarting).mockReturnValue(false);
    }
  });

  it('waits read-only while O is restarting and never replays allocate on uncertain delivery', async () => {
    vi.useFakeTimers();
    let restarting = true;
    const wakeListeners = new Set<() => void>();
    vi.mocked(mockIsPeerRestarting).mockImplementation(() => restarting);
    vi.mocked(mockOnPeerRestartRecovered).mockImplementation((_peer, cb) => {
      wakeListeners.add(cb);
      return () => { wakeListeners.delete(cb); };
    });
    const caps = { version: 1, maxRuns: 10, uploadChunkBytes: 65536, maxPayloadBytes: 1000000,
      virtualWorkspace: true, directGuestExecution: true, agents: [{ kind: 'codex', available: true }] };
    try {
      const f = fixture();
      let ownerCapsCalls = 0;
      let allocateCalls = 0;
      historyInvoke.mockImplementation(async (device, _channel, [request]) => {
        if (device === f.owner && request.op === 'caps') {
          ownerCapsCalls += 1;
          if (ownerCapsCalls <= 2) throw Object.assign(new Error('owner restarting'), { code: 'DEVICE_OFFLINE' });
          return { ok: true, result: caps };
        }
        if (request.op === 'allocate') {
          allocateCalls += 1;
          throw Object.assign(new Error('reply lost after commit'), { code: 'INVOKE_TIMEOUT' });
        }
        return { ok: true, result: caps };
      });
      const pending = authorizeSharedTaskExecutor(f.owner, 'sess-uncertain-alloc', 'codex', 'm', 'executor-m')
        .then(value => ({ value }), error => ({ error }));
      await vi.advanceTimersByTimeAsync(0);
      expect(ownerCapsCalls).toBe(2);
      expect(allocateCalls).toBe(0);

      restarting = false;
      for (const wake of [...wakeListeners]) wake();
      await vi.advanceTimersByTimeAsync(0);

      const settled = await pending;
      expect('error' in settled).toBe(true);
      expect(String((settled as { error: unknown }).error)).toContain('[SHARED_TASK_RECOVERY_timeout]');
      expect(readStartupReplayScope((settled as { error: unknown }).error)).toBe('none');
      expect(ownerCapsCalls).toBe(3);
      expect(allocateCalls).toBe(1);
    } finally {
      vi.mocked(mockIsPeerRestarting).mockReturnValue(false);
      vi.mocked(mockOnPeerRestartRecovered).mockImplementation(() => () => {});
    }
  });
});

describe('shared direct task lost-grant recovery', () => {
  const OWNER = 'group-owner-mac';
  const SHARE_ID = 'share-lost-grant';
  const OWNER_ROUTE = `share:${SHARE_ID}`;
  const MEMBER_ID = 'member-lost-grant';
  const GUEST_DEVICE = 'guest-lost-grant';
  const SESSION = 'lost-grant-task';
  const NATIVE_ID = 'native-lost-grant';
  const TARGET = providerShareHostPeer(SHARE_ID, 'executor-m');
  const generation = (n: number) => `11111111-1111-4111-8111-${String(n).padStart(12, '0')}`;

  function directHost(granted: Set<string>) {
    const started: HostedStartInput[] = [];
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      readLimits: () => DEFAULT_REMOTE_AGENT_LIMITS,
      isAgentAvailable: () => true,
      startHosted: async (input) => {
        started.push(input);
        const events = queue();
        return {
          id: NATIVE_ID,
          agentKind: input.kind,
          model: input.options.model,
          async send() {},
          async steer() {},
          async setModel() {},
          async abort() {},
          async close() { events.end(); },
          events: () => events,
          getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
          setInteractionResolver() {},
          isTurnRunning: () => false,
        } satisfies AgentSessionHandle;
      },
      isControllerAuthorized: (controller) => controller === OWNER || isProviderSharePeer(controller),
      controllerTrust: (controller) => isProviderSharePeer(controller) ? 'guest' : 'owner',
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot: path.join(root, 'lost-grant-m'),
      providerAccess: {
        resolve: async () => 'shared-provider',
        isAllowed: () => true,
      },
      bindGuestProviderRoute: async () => ({ routeToken: 'route', modelIds: ['m'], release() {} }),
      directGuestExecution: {
        ownerScope: () => 'account',
        locate: async () => null,
        allocate: async () => null,
        status: () => undefined,
        release: async () => undefined,
        switch: async () => ({}),
        usage: () => undefined,
        sessionAllowed: (_controller, sessionId) => granted.has(sessionId),
        sessionDelegated: (_controller, sessionId) => granted.has(sessionId),
        delegate: async (_owner, request) => {
          if (request.action == 'grant') granted.add(request.sessionId);
          else granted.delete(request.sessionId);
          return true;
        },
        forget: () => true,
      },
    });
    return { host, started };
  }

  function harness() {
    let ownerOffline = false;
    let allocationCount = 0;
    let locateCount = 0;
    let openCount = 0;
    let host = directHost(new Set([SESSION]));
    const remoteInvoke = vi.fn(async (device: string, _channel: string, args: unknown[]) => {
      const request = JSON.parse(JSON.stringify(args[0])) as {
        op?: string; sessionId?: string; model?: string;
      };
      if (device === OWNER_ROUTE) {
        if (ownerOffline) throw Object.assign(new Error('owner offline'), { code: 'NOT_CONNECTED' });
        if (request.op === 'direct-locate') {
          locateCount += 1;
          return { ok: true, result: { deviceId: 'executor-m', agentKind: 'codex' } };
        }
        if (request.op === 'allocate') {
          allocationCount += 1;
          const next = generation(allocationCount);
          try {
            await host.host.handle(OWNER, { op: 'delegate', action: 'grant', shareId: SHARE_ID,
              memberId: MEMBER_ID, guestDeviceId: GUEST_DEVICE, sessionId: request.sessionId,
              providerId: 'shared-provider', model: request.model, generation: next, cleanupEpoch: 1 });
          } catch (error) {
            return { ok: false, error: { code: 'IPC_ERROR', message: error instanceof Error ? error.message : String(error) } };
          }
          return { ok: true, result: { deviceId: 'executor-m', generation: next, leaseDurationMs: 30 * 60_000 } };
        }
        return { ok: true, result: {} };
      }
      if (device === TARGET) {
        if (request.op === 'open') openCount += 1;
        try {
          const result = await host.host.handle(device, request);
          return { ok: true, result: result === undefined ? null : JSON.parse(JSON.stringify(result)) };
        } catch (error) {
          return { ok: false, error: { code: 'IPC_ERROR', message: error instanceof Error ? error.message : String(error) } };
        }
      }
      throw new Error(`unexpected device ${device}`);
    });
    historyInvoke.mockImplementation(remoteInvoke);
    historyOpenLink.mockResolvedValue(undefined);
    historyCrossRegion.mockReturnValue(false);
    historyCloseEpoch.mockReturnValue(0);
    const start = createDeviceAgentStarter({
      remoteInvoke,
      renewSharedProviderLink: async () => undefined,
      rgPath: () => RG,
      codexPath: () => 'fixture-never-spawned',
      mcpProviders: () => [],
      prepareMcpBridge: async () => ({ mcpBridge: { servers: [] }, disposeSessionCtx: () => undefined } as never),
      makerMemory: () => undefined,
      captureKnownFileBefore: async () => undefined,
      noteOpaqueTurnChange() {},
      logger: historyLogger,
    });
    const open = (resumeSessionId?: string) => start({ agentKind: 'codex', deviceId: OWNER_ROUTE,
      options: { sessionId: SESSION, workingDir: project, model: 'm',
        ...(resumeSessionId ? { resumeSessionId } : {}) } });
    return { start, open, remoteInvoke,
      get host() { return host; },
      restart() { host = directHost(new Set()); },
      set ownerOffline(value: boolean) { ownerOffline = value; },
      get counts() { return { allocations: allocationCount, locates: locateCount, opens: openCount }; },
    };
  }

  beforeEach(() => forgetSharedTaskAuthorization(OWNER_ROUTE, SESSION));
  afterEach(() => forgetSharedTaskAuthorization(OWNER_ROUTE, SESSION));

  it('reauthorizes only the original M when caps succeeds but the task grant was lost', async () => {
    const f = harness();
    const first = await f.open();
    expect(f.counts).toMatchObject({ allocations: 1, locates: 0, opens: 1 });
    await first.close({ reason: 'navigation' });
    await f.host.host.dispose();
    f.restart();
    const resumed = await f.open(NATIVE_ID);
    expect(f.counts).toMatchObject({ allocations: 2, locates: 0, opens: 3 });
    expect(f.host.started).toHaveLength(1);
    expect(f.host.started[0].options.resumeSessionId).toBe(NATIVE_ID);
    await resumed.close({ reason: 'navigation' });
  });

  it('keeps the original M affinity when O is unreachable during lost-grant recovery', async () => {
    const f = harness();
    const first = await f.open();
    await first.close({ reason: 'navigation' });
    await f.host.host.dispose();
    f.restart();
    f.ownerOffline = true;
    await expect(f.open(NATIVE_ID)).rejects.toThrow(/NOT_CONNECTED|owner offline/);
    expect(f.counts).toMatchObject({ allocations: 1, locates: 0 });
    f.ownerOffline = false;
    const resumed = await f.open(NATIVE_ID);
    expect(f.counts).toMatchObject({ allocations: 2, locates: 0 });
    await resumed.close({ reason: 'navigation' });
  });
});

describe('shared startup lease budget upload cancellation', () => {
  const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
  function fixture() {
    let reply!: () => void;
    const held = new Promise<void>(resolve => { reply = resolve; });
    const requests: Array<{ op: string; index?: number }> = [];
    let hold = false;
    const invoke = async (args: unknown[]) => {
      const request = args[0] as { op: string; index?: number };
      requests.push(request);
      if (hold && request.op === 'upload') await held;
      return {};
    };
    const client = new RemoteAgentRunClient(randomUUID(), { invoke, unregister() {} } as unknown as RemoteAgentPoller, {
      onEvent() {}, onState() {}, onWs() {}, onClosed() {},
      onRequest: async () => ({ type: 'error', error: { code: 'UNUSED', message: 'fixture' } }),
    }, randomUUID);
    const payload = { sessionId: 'upload-task', text: 'x'.repeat(1024 * 1024) };
    return { client, payload, requests, reply, hold: () => { hold = true; } };
  }
  beforeEach(() => { payloadCompression.enabled = true; payloadCompression.paused = false; payloadCompression.calls = 0; payloadCompression.finish = undefined; });
  afterEach(() => { payloadCompression.enabled = false; payloadCompression.finish = undefined; });

  it('allows the in-flight chunks to return but sends no later upload or open after cancellation', async () => {
    const f = fixture(); f.hold();
    const starting = f.client.open('codex', f.payload); void starting.catch(() => undefined);
    await flush();
    const inFlight = f.requests.length;
    expect(inFlight).toBeGreaterThanOrEqual(1);
    expect(inFlight).toBeLessThanOrEqual(2);
    expect(f.requests.every(request => request.op === 'upload')).toBe(true);
    f.client.abandon('start-cancelled'); f.reply();
    await expect(starting).rejects.toThrow('REMOTE_AGENT_EXPIRED');
    expect(f.requests.map(request => request.op)).toEqual(Array(inFlight).fill('upload'));
    expect(f.requests.map(request => request.index)).toEqual(Array.from({ length: inFlight }, (_, index) => index));
  });

  it('sends no first chunk if cancellation happens while gzip is pending', async () => {
    const f = fixture(); payloadCompression.paused = true;
    const starting = f.client.open('codex', f.payload); void starting.catch(() => undefined);
    await flush(); expect(payloadCompression.calls).toBe(1);
    f.client.abandon('start-cancelled'); payloadCompression.finish!();
    await expect(starting).rejects.toThrow('REMOTE_AGENT_EXPIRED');
    expect(f.requests).toEqual([]);
  });

  it('completes the upload when not cancelled and rejects an already-closed payload before compression', async () => {
    const f = fixture();
    const payload = await f.client.payload(f.payload);
    expect(payload).toMatchObject({ bytes: 512 * 1024 + 1 });
    if ('json' in payload) throw new Error('Expected an uploaded payload');
    expect(f.requests.map(request => request.index)).toEqual(Array.from({ length: payload.chunks }, (_, index) => index));
    f.client.abandon('closed');
    await expect(f.client.payload(f.payload)).rejects.toThrow('REMOTE_AGENT_EXPIRED');
    expect(payloadCompression.calls).toBe(1);
    expect(f.requests).toHaveLength(payload.chunks);
  });

  it.each(['gzip', 'upload'] as const)('stops standby startup when its guard expires during %s', async stage => {
    const f = fixture();
    let current = true;
    if (stage === 'gzip') payloadCompression.paused = true;
    else f.hold();
    const starting = f.client.open('codex', f.payload, () => {
      if (!current) throw new Error('[LINK_NOT_OPEN] owner link closed');
    });
    const rejected = expect(starting).rejects.toThrow('[LINK_NOT_OPEN]');
    await flush();
    expect(payloadCompression.calls).toBe(1);
    const inFlight = f.requests.length;
    current = false;
    if (stage === 'gzip') payloadCompression.finish!();
    else f.reply();
    await rejected;
    expect(f.requests.map(request => request.op)).toEqual(stage === 'gzip' ? [] : Array(inFlight).fill('upload'));
    if (stage === 'upload') expect(inFlight).toBeGreaterThanOrEqual(1);
    f.client.abandon('start-cancelled');
  });
});

it.each(['authorized', 'timeout', 'cancelled'] as const)('gates send on a pending reporting renewal (%s)', async outcome => {
  let finish!: () => void;
  const renewal = new Promise<void>(resolve => { finish = resolve; });
  const onSend = vi.fn(() => renewal);
  const callId = randomUUID();
  const signal = new AbortController();
  const invoke = vi.fn(async () => {
    client.onData(Buffer.from(JSON.stringify({ t: 'result', callId, ok: true }) + '\n'), false);
    return {};
  });
  const client = new RemoteAgentRunClient(randomUUID(), { invoke, unregister() {} } as unknown as RemoteAgentPoller, {
    onSend, onEvent() {}, onState() {}, onWs() {}, onClosed() {},
    onRequest: async () => ({ type: 'error', error: { code: 'UNUSED', message: 'fixture' } }),
  }, randomUUID);
  try {
    const sending = client.callWithId(callId, 'send', [{ content: 'work', attachments: [] }], signal.signal);
    await Promise.resolve();
    await Promise.resolve();
    expect(onSend).toHaveBeenCalledOnce();
    expect(invoke).not.toHaveBeenCalled();
    if (outcome === 'cancelled') {
      signal.abort();
      await expect(sending).rejects.toMatchObject({ name: 'AbortError' });
      expect(invoke).not.toHaveBeenCalled();
    } else {
      if (outcome === 'authorized') finish();
      await sending;
      expect(invoke).toHaveBeenCalledOnce();
    }
  } finally {
    finish();
    client.abandon('test-complete');
  }
});

it('resumes and sends a pool-backed shared task directly on the approved pool host', async () => {
  standbyPlacement.directory = root;
  const lookup = vi.spyOn(availability, 'lookupShareAvailability').mockResolvedValue(null);
  const shareId = 'pool-share';
  const resourceId = 'pool-00000000-0000-4000-8000-000000000001';
  const poolHost = 'pool-host';
  const poolPeer = providerShareHostPeer(resourceId, poolHost);
  const poolGuest = providerShareGuestPeer(resourceId, 'member-c', 'guest-device');
  const poolProvider = 'pool-provider';
  const sends: string[] = [];
  const calls: Array<{ device: string; op: string }> = [];
  const disallowed = new Set(['allocate', 'direct-locate', 'direct-status', 'direct-release', 'standby-admit', 'direct-switch']);
  guestPermission.status = 'active';
  guestPermission.availabilityOwner = { hostDeviceId: poolHost, hostOnline: true, memberId: 'member-c', providerId: poolProvider };
  const poolTargetB = { pin: { certificate: {} as never, signature: 'sig' }, resourceId,
    networkId: 'account:pool', rootPublicKey: 'A'.repeat(43), hostDeviceId: poolHost, memberId: 'member-c',
    providerId: poolProvider, hostDeviceOnline: true, shareHostDeviceId: 'owner-host', shareProviderId: 'owner-provider' };
  replacePoolTargets(new Map([[shareId, poolTargetB]]));
  const member = createRemoteAgentHost({
    checkHostedReserve: async () => 'ok' as const, readLimits: () => DEFAULT_REMOTE_AGENT_LIMITS, isAgentAvailable: () => true,
    startHosted: async input => {
      const events = queue();
      let running = false;
      return {
        ...fakeHostedAgent(input), id: 'pool-native', events: () => events,
        async send(message: UserMessage) {
          sends.push(typeof message.content === 'string' ? message.content : 'structured');
          running = false;
          events.push({ type: 'done', source: input.kind, data: {} } as AgentEvent);
        },
        isTurnRunning: () => running,
        async close() { events.end(); },
      };
    },
    controllerTrust: () => 'guest', isControllerAuthorized: () => true,
    providerAccess: { resolve: async () => poolProvider, isAllowed: () => true },
    bindGuestProviderRoute: async () => ({ providerId: poolProvider, routeToken: 'fixture', modelIds: ['m'], release() {} }),
    directGuestExecution: {
      ownerScope: () => 'pool-owner', locate: async () => null, allocate: async () => null, status: () => {},
      release: async () => {}, switch: async () => ({}), usage: () => {}, delegate: async () => false, forget: () => false,
      sessionAllowed: () => true, sessionDelegated: () => true,
      beginDelegatedTurn: async (_controller, _session, _execution, complete) => complete(async () => {}, true),
    },
    captureOwner: () => 'owner', isOwnerCurrent: () => true, runsRoot: hostRoot,
  });
  historyInvoke.mockImplementation(async (device, _channel, [request]) => {
    calls.push({ device, op: request.op });
    if (request.op === 'direct-locate') return { ok: false, error: { code: 'REMOTE_AGENT_INVALID', message: 'No pool history location' } };
    if (device !== poolPeer) return { ok: false, error: { code: 'REMOTE_AGENT_INVALID', message: 'unexpected device' } };
    if (disallowed.has(request.op)) return { ok: false, error: { code: 'REMOTE_AGENT_UNAVAILABLE', message: 'Pool request not authorized' } };
    try {
      const result = await member.handle(poolGuest, JSON.parse(JSON.stringify(request)));
      return { ok: true, result: request.op === 'caps' ? { ...result as object, directGuestExecution: true } : result };
    } catch (error) {
      return { ok: false, error: { message: String(error) } };
    }
  });
  historyOpenLink.mockResolvedValue(undefined);
  const start = createDeviceAgentStarter({
    remoteInvoke: historyInvoke, rgPath: () => RG, mcpProviders: () => [],
    prepareMcpBridge: async () => null, makerMemory: () => undefined,
    captureKnownFileBefore: async () => undefined, noteOpaqueTurnChange() {},
    isSharedProviderDevice: () => true, logger: historyLogger, renewSharedProviderLink: peer => historyOpenLink(peer),
  });
  let handle: AgentSessionHandle | undefined;
  try {
    const ownerCalls = calls.length;
    await expect(start({ agentKind: 'claude-code', deviceId: `share:${shareId}`,
      options: { sessionId: 'owner-history-task', workingDir: project, model: 'm', resumeSessionId: 'owner-native' } })).rejects.toThrow();
    expect(calls.slice(ownerCalls).some(call => call.op === 'direct-locate')).toBe(true);
    expect(calls.slice(ownerCalls).some(call => call.op === 'open' && call.device === poolPeer)).toBe(false);
    const poolCalls = calls.length;
    handle = await start({ agentKind: 'claude-code', deviceId: `share:${shareId}`,
      options: { sessionId: 'pool-task', workingDir: project, model: 'm' } });
    await handle.send({ type: 'user', content: 'first' });
    expect(sends).toEqual(['first']);
    expect(liveSharedTaskTarget('pool-task', `share:${shareId}`)).toBe(poolPeer);
    const nativeId = handle.id;
    await handle.close();
    expect(liveSharedTaskTarget('pool-task', `share:${shareId}`)).toBeNull();
    handle = await start({ agentKind: 'claude-code', deviceId: `share:${shareId}`,
      options: { sessionId: 'pool-task', workingDir: project, model: 'm', resumeSessionId: nativeId } });
    await handle.send({ type: 'user', content: 'second' });
    expect(sends).toEqual(['first', 'second']);
    await handle.close();
    guestPermission.availabilityOwner = { hostDeviceId: 'owner-host', hostOnline: true, memberId: 'member-c', providerId: 'owner-provider' };
    handle = await start({ agentKind: 'claude-code', deviceId: `share:${shareId}`,
      options: { sessionId: 'pool-task', workingDir: project, model: 'm', resumeSessionId: nativeId } });
    await handle.send({ type: 'user', content: 'third' });
    expect(sends).toEqual(['first', 'second', 'third']);
    await handle.close();
    const secondResourceId = 'pool-00000000-0000-4000-8000-000000000002';
    const secondTarget = { ...poolTargetB, resourceId: secondResourceId, hostDeviceId: 'pool-host-2', providerId: 'pool-provider-2' };
    guestPermission.availabilityOwner = { hostDeviceId: 'pool-host-2', hostOnline: true, memberId: 'member-c', providerId: 'pool-provider-2' };
    replacePoolTargets(new Map([[shareId, secondTarget]]), [{ shareId, target: secondTarget }, { shareId, target: poolTargetB }]);
    handle = await start({ agentKind: 'claude-code', deviceId: `share:${shareId}`,
      options: { sessionId: 'pool-task', workingDir: project, model: 'm', resumeSessionId: nativeId } });
    await handle.send({ type: 'user', content: 'fourth' });
    expect(sends).toEqual(['first', 'second', 'third', 'fourth']);
    expect(calls.slice(poolCalls).every(call => call.device === poolPeer)).toBe(true);
    expect(calls.slice(poolCalls).some(call => disallowed.has(call.op))).toBe(false);
    await handle.close();
    const offlineCalls = calls.length;
    guestPermission.availabilityOwner = { hostDeviceId: 'owner-host', hostOnline: true, memberId: 'member-c', providerId: 'owner-provider' };
    replacePoolTargets(new Map());
    await expect(start({ agentKind: 'claude-code', deviceId: `share:${shareId}`,
      options: { sessionId: 'pool-task', workingDir: project, model: 'm', resumeSessionId: nativeId } }))
      .rejects.toThrow('Shared pool executor is unavailable');
    expect(calls.slice(offlineCalls).some(call => call.op === 'open')).toBe(false);
    guestPermission.status = 'paused';
    await expect(authorizeSharedTaskHistory('share:' + shareId, 'pool-task', 'codex', 'm')).rejects.toThrow();
    guestPermission.status = 'active';
    for (const listener of guestPermission.listeners) listener();
    expect(sends).toEqual(['first', 'second', 'third', 'fourth']);
  } finally {
    await handle?.close();
    await member.dispose();
    lookup.mockRestore();
    guestPermission.availabilityOwner = undefined;
    replacePoolTargets(new Map());
    historyInvoke.mockReset(); historyOpenLink.mockReset();
  }
});

it.each([false, true])('rechecks reporting capability when local policy becomes available (supported=%s)', async supported => {
  const { installExecutionReporting } = await import('../../usage/companyTokenFacts');
  let policyReady = false;
  const issue = vi.fn(async () => 'test-grant');
  const redeem = vi.fn(async () => ({ receipt: randomUUID(), record: vi.fn() }));
  installExecutionReporting({ available: () => policyReady, direct: () => true, issue, redeem,
    challenge: nonce => ({ nonce, recipient: 'a'.repeat(64) }) });
  const host = createHost();
  const deps = makeDeps(host);
  const operations: string[] = [];
  let handle: AgentSessionHandle | undefined;
  try {
    handle = await startRemoteAgentSession('codex', {
      sessionId: 'reporting-capability', workingDir: project, model: 'gpt-5',
    }, {
      ...deps,
      async invoke(args, options) {
        const { op, method } = args[0] as { op: string; method?: string };
        if (op === 'caps' || op.startsWith('company-reporting') || method === 'send') operations.push(method ?? op);
        const result = await deps.invoke(args, options);
        if (op === 'caps' && !supported) delete (result as { companyTokenReporting?: true }).companyTokenReporting;
        return result;
      },
    });
    expect(operations).toEqual(['caps']);
    policyReady = true;
    await handle.send({ type: 'user', content: 'work' });
    expect(operations).toEqual(supported
      ? ['caps', 'caps', 'company-reporting-challenge', 'company-reporting-grant', 'send']
      : ['caps', 'caps', 'send']);
    expect(issue).toHaveBeenCalledTimes(supported ? 1 : 0);
    expect(redeem).toHaveBeenCalledTimes(supported ? 1 : 0);
  } finally {
    await handle?.close();
    host.dispose();
    installExecutionReporting(undefined);
  }
});

it('drives remote ExecutorGate from executionPlanMode so Full Access writes succeed while armed planMode stays preserved', async () => {
  let armedPlanMode = true;
  let execPlanMode = true;
  const events = queue();
  const host = createHost(undefined, undefined, (input) => ({
    ...fakeHostedAgent(input),
    getPlanMode: () => armedPlanMode,
    getExecutionPlanMode: () => execPlanMode,
    async setPlanMode(enabled: boolean) {
      armedPlanMode = enabled;
    },
    async send(_msg, opts) {
      execPlanMode = opts?.planMode ?? armedPlanMode;
      if (execPlanMode && !opts?.preservePlanMode) armedPlanMode = false;
      events.push({ type: 'status', source: input.kind, data: { status: 'Working', isRunning: true } });
    },
    events: () => events,
    async close() { events.end(); },
  }));
  let handle: AgentSessionHandle | undefined;
  const confirmations: InteractionRequest[] = [];
  try {
    handle = await startRemoteAgentSession('codex', {
      sessionId: 'remote-exec-gate-plan-mode',
      workingDir: project,
      model: 'gpt-5',
      permissionMode: 'bypassPermissions',
      planMode: true,
    }, makeDeps(host));
    handle.setInteractionResolver(async (req) => {
      confirmations.push(req);
      return { kind: 'permission', behavior: 'allow' } as InteractionDecision;
    });

    const input = hostInputs[0];
    const writeFile = (name: string, content: string) =>
      fetch(`${input.tunnel.url}/exec/fs.write`, {
        method: 'POST',
        headers: { authorization: `Bearer ${input.tunnel.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ path: name, data: Buffer.from(content).toString('base64') }),
      });

    await handle.send({ type: 'user', content: 'protected plan retry' }, { planMode: true, preservePlanMode: true });
    await vi.waitFor(() => expect(handle!.getExecutionPlanMode?.()).toBe(true));
    expect(handle.getPlanMode?.()).toBe(true);

    const duringPlan = await writeFile('during-plan.txt', 'blocked by plan gate');
    expect(duringPlan.status).toBe(200);
    expect(confirmations).toHaveLength(1);

    execPlanMode = false;
    events.push({ type: 'text', source: 'codex', data: { text: 'implementing approved plan' } });
    await vi.waitFor(() => expect(handle!.getExecutionPlanMode?.()).toBe(false));
    expect(handle.getPlanMode?.()).toBe(true);

    const duringImpl = await writeFile('during-impl.txt', 'allowed in full access');
    expect(duringImpl.status).toBe(200);
    expect(confirmations).toHaveLength(1);
    expect(fs.readFileSync(path.join(project, 'during-impl.txt'), 'utf8')).toBe('allowed in full access');
    expect(handle.getPlanMode?.()).toBe(true);
  } finally {
    await handle?.close();
    host.dispose();
  }
});

it('keeps remote Full Access ExecutorGate active for an ACP supplier whose negotiated capabilities do not support Plan mode', async () => {
  const events = queue();
  const acpProviderId = 'acp-plugin:_root__cindy-acp-no-plan:agent';
  const startedTunnels: Array<{ url: string; token: string }> = [];
  const host = createRemoteAgentHost({
    checkHostedReserve: async () => 'ok' as const,
    isAgentAvailable: () => true,
    startHosted: async (input) => fakeHostedAgent(input),
    pluginEngines: {
      isOffered: (providerId: string) => providerId === acpProviderId,
      start: async (input) => {
        startedTunnels.push(input.tunnel);
        await connectStartupTools(input.tunnel);
        return {
          ...fakeHostedAgent({ ...input, kind: 'pi' }),
          agentKind: 'acp' as const,
          negotiatedCapabilities: {
            permissionModes: [{ id: 'bypassPermissions', displayName: 'Full Access' }],
            planMode: { supported: false, reason: 'sdk-missing' },
          } as unknown as AgentSessionHandle['negotiatedCapabilities'],
          getPlanMode: () => null,
          events: () => events,
          async close() { events.end(); },
        };
      },
    },
    isControllerAuthorized: () => authorized,
    captureOwner: () => 'owner',
    isOwnerCurrent: () => true,
    runsRoot: hostRoot,
  });
  let handle: AgentSessionHandle | undefined;
  const confirmations: InteractionRequest[] = [];
  try {
    handle = await startRemoteAgentSession('acp', {
      sessionId: 'remote-acp-unsupported-plan-gate',
      workingDir: project,
      model: 'default',
      providerId: acpProviderId,
      permissionMode: 'bypassPermissions',
    }, makeDeps(host));
    handle.setInteractionResolver(async (req) => {
      confirmations.push(req);
      return { kind: 'permission', behavior: 'allow' } as InteractionDecision;
    });

    const tunnel = startedTunnels[0];
    expect(tunnel).toBeDefined();
    const response = await fetch(`${tunnel.url}/exec/fs.write`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tunnel.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'acp-write.txt', data: Buffer.from('ok without plan').toString('base64') }),
    });
    expect(response.status).toBe(200);
    expect(confirmations).toHaveLength(0);
    expect(fs.readFileSync(path.join(project, 'acp-write.txt'), 'utf8')).toBe('ok without plan');
  } finally {
    await handle?.close();
    host.dispose();
  }
});
