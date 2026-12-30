import { isOrcaWorkerVendorOptions } from '@cindy/maker-shared/session-identity';
import { measureContextBlocks } from '../shared/context-footprint.js';
import { randomUUID } from 'node:crypto';
import type { FastMode } from '@cindy/maker-shared/agent-capabilities';
import type { Effort } from '../../types/common.js';
import { NotSupportedError, type Capabilities } from '../../types/capabilities.js';
import {
  AgentStartupCleanupPendingError,
  AgentStartupStoppedError,
  BaseAgent,
  isolatedBotProfile,
  LOCAL_AGENT_CLIENT,
  type AgentDeps,
  type AgentSessionHandle,
  type PiExtraSpawnConfig,
  type StartSessionOptions,
} from '../base-agent.js';
import type { ListAgentSkillsOptions, ListAgentSkillsResult } from '../../types/palette.js';
import { buildAcpCapabilities } from './capabilities.js';
import {
  collectPluginEngineSkillNames,
  defusePluginEngineSlashMentions,
  formatPluginEngineCompactionBriefing,
  renderPluginEngineCapabilityBriefingWithFootprint,
  type PluginEngineBriefingSkill,
} from './briefing.js';
import { loadMemoryContext } from '../../memory/context.js';
import { resolveMemoryScopeKey } from '../../memory/scope-resolver.js';
import { expandPluginEngineSkillInvocation, formatPluginEngineAgentSkills } from './skill-invocation.js';
import { listHostedPluginEngineSkills } from './hosted-skills.js';
import type { AcpLineTransport } from './line-transport.js';
import type { AcpMcpServer } from './protocol.js';
import {
  attachAcpNativeSession,
  listAcpNativeSessions,
  type AcpAttachedNativeSession,
  type AcpNativeSessionList,
  type AttachNativeSessionInput,
  type ListNativeSessionsInput,
} from './native-sessions.js';
import {
  DEVICE_HOSTED_EXEC_MCP_SERVER,
  deviceHostedGhostRoster,
  deviceHostedMcpUrl,
  deviceHostedPluginEngineMcpServers,
  deviceHostedPluginEngineNote,
} from '../shared/device-hosted.js';
import { LIBRARY_READ_ROOT } from '../shared/library-native-read.js';
import { buildReviewReadGrants, type ReviewReadGrant } from '../shared/review-read-scope.js';
import { NATIVE_SUBSCRIPTION_ACCOUNT } from '../../interfaces/auth-adapter.js';
import {
  AcpAccountError,
  AcpActionRequiredError,
  AcpAuthRequiredError,
  AcpModelCatalogUnavailableError,
  AcpNetworkError,
  AcpRequiredMcpUnavailableError,
  AcpResumeUnavailableError,
  requiredOrcaMcpServers,
  openAcpSession,
  type AcpBriefingWithFootprint,
  type AcpClientInfo,
  type AcpContextSnapshot,
  type AcpContextWatermarkStore,
  type AcpStartupFootprintBlocks,
  type AcpMcpSyncResolution,
  type AcpVerificationRecovery,
  type AcpSession,
  type AcpReportedModelDetails,
  type OpenAcpSessionOptions,
} from './session.js';

export const ACP_PLUGIN_PROVIDER_PREFIX = 'acp-plugin:';

const ACP_PLUGIN_BINARY_PLACEHOLDER = 'plugin-provided';
const MAX_CONTEXT_SNAPSHOTS = 512;

interface RetainedContextSnapshot {
  snapshot: AcpContextSnapshot;
  mcpScope: string;
}

function retainContextEntry<T>(entries: Map<string, T>, key: string, entry: T): void {
  entries.delete(key);
  entries.set(key, entry);
  if (entries.size > MAX_CONTEXT_SNAPSHOTS) {
    const oldest = entries.keys().next().value;
    if (oldest !== undefined) entries.delete(oldest);
  }
}

// eslint-disable-next-line no-control-regex
const HOST_PROVIDER_ID_RE = /^[^\s\u0000-\u001f\u007f@]{1,128}$/;

export function acpHarnessKeyFromProviderId(providerId: string | null | undefined): string | null {
  if (!providerId || !providerId.startsWith(ACP_PLUGIN_PROVIDER_PREFIX)) return null;
  const raw = providerId.slice(ACP_PLUGIN_PROVIDER_PREFIX.length);
  const at = raw.indexOf('@');
  if (at >= 0) {
    const base = raw.slice(0, at);
    const hostProvider = raw.slice(at + 1);
    if (!HOST_PROVIDER_ID_RE.test(hostProvider)) return null;
    const separator = base.lastIndexOf(':');
    if (separator <= 0 || separator >= base.length - 1) return null;
    const harness = base.slice(separator + 1);
    return harness.includes('~') ? null : base;
  }
  const separator = raw.lastIndexOf(':');
  if (separator <= 0 || separator >= raw.length - 1) return null;
  const harness = raw.slice(separator + 1);
  const tilde = harness.indexOf('~');
  if (tilde < 0) return raw;
  return tilde > 0 && /^[a-z0-9]{8}$/.test(harness.slice(tilde + 1)) ? raw.slice(0, separator + 1 + tilde) : null;
}

export function acpHostProviderIdFromProviderId(providerId: string | null | undefined): string | null {
  if (!providerId || !providerId.startsWith(ACP_PLUGIN_PROVIDER_PREFIX)) return null;
  const raw = providerId.slice(ACP_PLUGIN_PROVIDER_PREFIX.length);
  const at = raw.indexOf('@');
  if (at <= 0) return null;
  const base = raw.slice(0, at);
  const hostProvider = raw.slice(at + 1);
  if (!HOST_PROVIDER_ID_RE.test(hostProvider)) return null;
  const separator = base.lastIndexOf(':');
  if (separator <= 0 || separator >= base.length - 1) return null;
  const harness = base.slice(separator + 1);
  return harness.includes('~') ? null : hostProvider;
}

export function acpProviderIdForHarness(key: string): string {
  return `${ACP_PLUGIN_PROVIDER_PREFIX}${key}`;
}

export function acpProviderIdForHostRoutedHarness(key: string, hostProviderId: string): string {
  return `${ACP_PLUGIN_PROVIDER_PREFIX}${key}@${hostProviderId}`;
}

export interface AcpEndpointConnectOptions {
  remoteWorkspace?: boolean;
  guestWorkspace?: boolean;
  hostToolsOnly?: boolean;
  accountDir?: string;
  workingDir?: string;
  hostModelRoute?: { providerId: string; model?: string; effort?: Effort };
  sessionId?: string;
}

export interface AcpEndpointLauncher {
  connect(harnessKey: string, options?: AcpEndpointConnectOptions): Promise<AcpLineTransport>;
  imagePromptByteLimit?(harnessKey: string): number | undefined;
}

export interface AcpAgentDeps extends AgentDeps {
  endpoints: AcpEndpointLauncher;
  verificationForTask?(key: string, sessionId: string): AcpVerificationRecovery | undefined;
  clientInfo: AcpClientInfo;
  resolveStartFastMode?(providerId: string, model: string | undefined, fastMode: FastMode): FastMode;
  onSessionCapabilities?: (harnessKey: string, capabilities: Capabilities) => void;
  observeResumeSupport?: (harnessKey: string, supported: boolean) => void;
  observeModelDetails?: (providerId: string) => (details: AcpReportedModelDetails | undefined) => void;
  observeContextWindow?: (providerId: string) => (modelId: string, size: number) => void;
  observeTurnStart?: (harnessKey: string, sessionId?: string) => OpenAcpSessionOptions['onPromptSent'];
  contextWatermarkStore?: AcpContextWatermarkStore;
  listSessionSkills?: (ctx: { workingDir?: string; disabledSkillPaths?: readonly string[] }) => Promise<readonly PluginEngineBriefingSkill[]>;
}

const NO_INIT = buildAcpCapabilities(
  {
    protocolVersion: 1,
    agentCapabilities: {
      loadSession: false,
      promptCapabilities: { image: false, audio: false, embeddedContext: false },
      mcpCapabilities: { http: false, sse: false },
      sessionCapabilities: { resume: false, close: false, list: false, additionalDirectories: false, systemPrompt: false },
    },
    authMethods: [],
    steering: false,
    permissionGate: false,
    mcpHotReload: false,
  },
  [],
);

function trackClose(transport: AcpLineTransport): {
  transport: AcpLineTransport;
  stopped: () => boolean;
  whenStopped: Promise<void>;
} {
  let stopped = false;
  let resolveStopped!: () => void;
  const whenStopped = new Promise<void>((resolve) => { resolveStopped = resolve; });
  const markStopped = () => {
    stopped = true;
    resolveStopped();
  };
  const detach = transport.onClose((info) => {
    if (info.reason !== 'protocol-error') markStopped();
  });
  void whenStopped.then(detach);
  return {
    stopped: () => stopped,
    whenStopped,
    transport: {
      ...(transport.byokModelEffort ? { byokModelEffort: transport.byokModelEffort } : {}),
      write: (line) => transport.write(line),
      onLine: (listener) => transport.onLine(listener),
      onClose: (listener) => transport.onClose(listener),
      close: async () => {
        if (stopped) return;
        try {
          await transport.close();
        } catch (error) {
          if (!stopped) throw error;
        }
        markStopped();
      },
    },
  };
}

export function acpMcpServersForHostedTask(hosted: NonNullable<StartSessionOptions['deviceHosted']>): AcpMcpServer[] {
  return deviceHostedPluginEngineMcpServers(hosted).map((name) => ({
    type: 'http',
    name,
    url: deviceHostedMcpUrl(hosted, name),
    headers: [{ name: 'Authorization', value: `Bearer ${hosted.tunnelToken}` }],
  }));
}

export function acpMcpServersFromBridge(extra: PiExtraSpawnConfig | null): AcpMcpServer[] {
  const bridge = extra?.mcpBridge;
  if (!bridge) return [];
  return bridge.servers.filter((server) => !server.remote).map((server) => ({
    type: 'http',
    name: server.name,
    url: server.url,
    headers: [{ name: 'Authorization', value: `Bearer ${bridge.token}` }],
  }));
}

export class AcpAgent extends BaseAgent {
  readonly kind = 'acp' as const;
  readonly capabilities: Capabilities = NO_INIT;
  private readonly acpDeps: AcpAgentDeps;
  private readonly contextSnapshots = new Map<string, RetainedContextSnapshot>();
  private readonly pendingLegacyBriefings = new Map<string, symbol>();

  constructor(deps: AcpAgentDeps) {
    super({ ...deps, binaryPath: deps.binaryPath || ACP_PLUGIN_BINARY_PLACEHOLDER });
    this.acpDeps = deps;
  }

  override async dispose(): Promise<void> {
    this.contextSnapshots.clear();
    this.pendingLegacyBriefings.clear();
  }

  override async listAgentSkills(opts: ListAgentSkillsOptions): Promise<ListAgentSkillsResult> {
    if (opts.remoteHostId || !this.acpDeps.listSessionSkills) return { skills: [] };
    return formatPluginEngineAgentSkills(await this.acpDeps.listSessionSkills({ workingDir: opts.workingDir, disabledSkillPaths: opts.disabledSkillPaths }));
  }

  override async listNativeSessions({ providerId, cwd }: ListNativeSessionsInput): Promise<AcpNativeSessionList> {
    return listAcpNativeSessions({ ...await this.connectNative(providerId), ...(cwd ? { cwd } : {}) });
  }

  override async attachNativeSession({ providerId, ...session }: AttachNativeSessionInput): Promise<AcpAttachedNativeSession> {
    return attachAcpNativeSession({ ...await this.connectNative(providerId, session.cwd), ...session });
  }

  private async connectNative(providerId: string, workingDir?: string) {
    const harnessKey = acpHarnessKeyFromProviderId(providerId);
    if (!harnessKey) throw new Error('A plugin engine needs its harness id (acp-plugin:<plugin>:<harness>)');
    return {
      transport: workingDir
        ? await this.acpDeps.endpoints.connect(harnessKey, { workingDir })
        : await this.acpDeps.endpoints.connect(harnessKey),
      clientInfo: this.acpDeps.clientInfo,
      logger: this.deps.logger.child(`acp:${harnessKey}`),
    };
  }

  async startSession(opts: StartSessionOptions): Promise<AgentSessionHandle> {
    if (opts.readOnlyTools) {
      throw new AgentStartupStoppedError(new Error('Read-only project access is not supported by plugin engines'));
    }
    if (opts.remoteHostId) {
      throw new AgentStartupStoppedError(new NotSupportedError('remoteSession', {
        supported: false,
        reason: 'not-implemented',
        message: 'Plugin engines do not run in SSH workspaces',
      }));
    }
    const hosted = opts.deviceHosted;
    const reviewMode = opts.reviewMode === true;
    const client = opts[LOCAL_AGENT_CLIENT];
    const application = client?.hostToolsOnly && client.mcpName && client.storageDirectory
      ? { mcpName: client.mcpName, storageDirectory: client.storageDirectory }
      : undefined;
    if (client && (!application || !hosted || hosted.guest || reviewMode
      || application.mcpName === DEVICE_HOSTED_EXEC_MCP_SERVER
      || hosted.mcpServers.length !== 1 || hosted.mcpServers[0] !== application.mcpName)) {
      throw new AgentStartupStoppedError(new Error('[REMOTE_AGENT_UNSUPPORTED] Plugin engines require an isolated remote application MCP server.'));
    }
    if (reviewMode && hosted) {
      throw new AgentStartupStoppedError(new NotSupportedError('reviewMode', {
        supported: false,
        reason: 'not-implemented',
        message: 'Review is not available for tasks whose agent runs on another computer',
      }));
    }
    const harnessKey = acpHarnessKeyFromProviderId(opts.providerId);
    if (!harnessKey) {
      throw new AgentStartupStoppedError(new Error('A plugin engine task needs its harness id (acp-plugin:<plugin>:<harness>)'));
    }
    const hostProviderId = acpHostProviderIdFromProviderId(opts.providerId);
    const onPromptSent = hosted?.guest ? undefined : this.acpDeps.observeTurnStart?.(harnessKey, opts.sessionId);

    let reviewReadGrants: ReviewReadGrant[] = [];
    if (reviewMode) {
      try {
        reviewReadGrants = await buildReviewReadGrants(opts.workingDir, opts.reviewReadPaths ?? []);
      } catch (error) {
        throw new AgentStartupStoppedError(error);
      }
    }

    const managed = opts[NATIVE_SUBSCRIPTION_ACCOUNT];
    const observedProvider = !hosted && !hostProviderId && opts.providerId
      && (!managed || managed.defaultProfile || opts.providerId !== acpProviderIdForHarness(harnessKey))
      ? opts.providerId
      : undefined;
    const observeDetails = observedProvider ? this.acpDeps.observeModelDetails?.(observedProvider) : undefined;
    const observeContextWindow = observedProvider ? this.acpDeps.observeContextWindow?.(observedProvider) : undefined;
    const logger = this.deps.logger.child(`acp:${harnessKey}`);
    const botMcpPolicy = isolatedBotProfile(opts.botRuntimeProfile)?.mcpPolicy;
    const liveVendorOptions: Record<string, unknown> = { ...(opts.vendorOptions ?? {}) };
    const initialOrcaRole = liveVendorOptions.orcaRole;
    const requiredRoleServers = requiredOrcaMcpServers(reviewMode || application ? undefined : liveVendorOptions.orcaRole);
    const useProjectMemoryDefault = !hosted && !opts.botRuntimeProfile && !opts.makerMemorySwitchOwned && !opts.makerMemoryScopeKey;
    const memoryEnabled = !reviewMode && (opts.makerMemoryEnabled ?? this.deps.runtimeConfig.makerMemoryEnabled
      ?? (useProjectMemoryDefault && this.deps.makerMemory?.isEnabled())) === true;
    const memoryScopeKey = memoryEnabled && !hosted
      ? (opts.makerMemoryScopeKey ?? (await resolveMemoryScopeKey(opts.workingDir, opts.remoteHostId)))
      : (opts.makerMemoryScopeKey ?? opts.workingDir);
    const collectAcpProviderFingerprints = (vendorOpts: Record<string, unknown>): Map<string, string> => {
      const out = new Map<string, string>();
      const ctx = {
        agentKind: 'pi' as const,
        workingDir: opts.workingDir,
        vendorOptions: vendorOpts,
        sessionId: opts.sessionId,
      };
      for (const provider of this.deps.mcpProviders ?? []) {
        const fp = provider.getConfigFingerprint?.(ctx);
        if (fp !== undefined && !out.has(provider.name)) out.set(provider.name, fp);
      }
      return out;
    };
    const prepareAcpBridge = (vendorOpts: Record<string, unknown>, previewOnly: boolean) =>
      this.deps.preparePiExtraSpawnConfig!(this.deps.mcpProviders ?? [], {
        agentKind: 'pi',
        ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
        ...(opts.sessionInstanceId ? { sessionInstanceId: opts.sessionInstanceId } : {}),
        workingDir: opts.workingDir,
        ...((memoryEnabled || opts.makerMemoryScopeKey) ? { memoryScopeKey } : {}),
        memoryEnabled,
        ...(botMcpPolicy ? { botMcpPolicy } : {}),
        vendorOptions: vendorOpts,
        mcpCallerKind: opts.pluginEngineTrustedCaller === true ? 'root' : 'unknown',
        mcpCallerAttested: opts.pluginEngineTrustedCaller === true,
        recordMcpToolResults: true,
        ...(previewOnly ? { previewOnly: true } : {}),
      });
    let extra: PiExtraSpawnConfig | null = null;
    if (!hosted && !reviewMode && this.deps.preparePiExtraSpawnConfig) {
      try {
        extra = await prepareAcpBridge(liveVendorOptions, false);
      } catch (error) {
        if (requiredRoleServers.length > 0) {
          throw new AgentStartupStoppedError(new AcpRequiredMcpUnavailableError(requiredRoleServers));
        }
        logger.error('acp: Cindy tool bridge unavailable; starting without Cindy tools', {
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const disposeExtraBridge = (target: PiExtraSpawnConfig | null): void => {
      if (!target) return;
      try {
        target.closeSessionInstance?.();
      } catch (error) {
        logger.warn('acp: tool bridge instance close failed', { message: String(error) });
      }
      try {
        target.disposeSessionCtx?.();
      } catch (error) {
        logger.warn('acp: tool bridge dispose failed', { message: String(error) });
      }
    };
    let bridgeDisposed = false;
    const disposeBridge = (): void => {
      if (bridgeDisposed) return;
      bridgeDisposed = true;
      disposeExtraBridge(extra);
    };
    try {
    const initialMcpProviderFingerprints = !hosted && !reviewMode && !application
      ? collectAcpProviderFingerprints(liveVendorOptions)
      : undefined;
    const resolveMcpServers: OpenAcpSessionOptions['resolveMcpServers'] =
      !hosted && !reviewMode && !application && this.deps.preparePiExtraSpawnConfig
        ? async (previewOnly): Promise<AcpMcpSyncResolution | null> => {
            const probeVendorOptions = { ...liveVendorOptions };
            if (!isolatedBotProfile(opts.botRuntimeProfile) && !Array.isArray(probeVendorOptions.__cindyAllowedBuiltinPluginIds)) {
              delete probeVendorOptions.__cindyDisabledBuiltinPluginIds;
            }
            const candidate = await prepareAcpBridge(probeVendorOptions, previewOnly);
            if (!candidate) return null;
            let settled = false;
            return {
              servers: acpMcpServersFromBridge(candidate),
              providerFingerprints: collectAcpProviderFingerprints(probeVendorOptions),
              commit: () => {
                if (settled) return;
                settled = true;
                const previous = extra;
                extra = candidate;
                if (Array.isArray(probeVendorOptions.cindyRuntimeMcpServerNames)) {
                  liveVendorOptions.cindyRuntimeMcpServerNames = probeVendorOptions.cindyRuntimeMcpServerNames;
                }
                if (Array.isArray(probeVendorOptions.__cindyDisabledBuiltinPluginIds)) {
                  liveVendorOptions.__cindyDisabledBuiltinPluginIds = probeVendorOptions.__cindyDisabledBuiltinPluginIds;
                }
                disposeExtraBridge(previous);
              },
              discard: () => {
                if (settled) return;
                settled = true;
                disposeExtraBridge(candidate);
              },
            };
          }
        : undefined;

    const mcpServers: AcpMcpServer[] = application && client ? [{
      type: 'http', name: application.mcpName, url: client.url,
      headers: [{ name: 'Authorization', value: `Bearer ${client.token}` }],
    }] : reviewMode ? [] : hosted ? acpMcpServersForHostedTask(hosted) : acpMcpServersFromBridge(extra);
    const missingRoleServers = requiredRoleServers.filter((name) => !mcpServers.some((server) => server.name === name));
    if (missingRoleServers.length > 0) {
      disposeBridge();
      throw new AgentStartupStoppedError(new AcpRequiredMcpUnavailableError(missingRoleServers));
    }

    const isIsolatedCompanion = Boolean(isolatedBotProfile(opts.botRuntimeProfile));
    const companionBriefing = !reviewMode && opts.botRuntimeProfile ? [
      opts.botProfilePrompt ?? '',
      opts.botProfileContextPrompt ?? '',
      memoryEnabled && isIsolatedCompanion && opts.makerMemoryIndexSnapshot?.trim()
        ? opts.makerMemoryIndexSnapshot
        : '',
      opts.botUserProfilePrompt ?? '',
    ].filter((part) => part.trim()).join('\n\n') : '';
    const memoryBriefingAvailable = memoryEnabled && !isIsolatedCompanion
      && (opts.makerMemoryIndexSnapshot !== undefined
        || opts.makerMemoryProjectDir !== undefined
        || (Boolean(this.deps.makerMemory) && !hosted));
    const loadMemoryForBriefing = async (): Promise<{ rules: string; index: string; projectDirectory?: string } | null> => {
      if (!memoryBriefingAvailable) return null;
      try {
        return await loadMemoryContext({
          manager: this.deps.makerMemory,
          scopeKey: memoryScopeKey,
          hosted: !!hosted,
          snapshot: opts.makerMemoryIndexSnapshot,
          projectDirectory: opts.makerMemoryProjectDir,
        });
      } catch (error) {
        logger.warn('acp: maker memory load failed (skipping injection)', {
          message: error instanceof Error ? error.message : String(error),
        });
        return null;
      }
    };
    const capabilitiesAllowed = !reviewMode && !application && !isolatedBotProfile(opts.botRuntimeProfile);
    const skillsAllowed = capabilitiesAllowed && (!hosted || hosted.acpSkillsAllowed === true);
    const disabledSkillPaths = skillsAllowed && !hosted && this.deps.getDisabledSkillPaths
      ? Object.freeze([...await this.launchDisabledSkills(opts)]) : undefined;
    const readSkills = () => this.readSessionSkills(opts.workingDir, hosted, logger, disabledSkillPaths);
    const loadCapabilitiesForBriefing = async (): Promise<{ pluginRoster: string; skills: readonly PluginEngineBriefingSkill[] } | null> => {
      if (!capabilitiesAllowed) return null;
      return {
        pluginRoster: hosted
          ? deviceHostedGhostRoster(hosted, opts.ghostRosterSnapshot, () => '')
          : this.readPluginRoster(opts.workingDir, logger),
        skills: skillsAllowed ? await readSkills() : [],
      };
    };
    const renderMemoryBriefing = (
      ctx: { rules: string; index: string; projectDirectory?: string } | null,
      acceptedMcpServers: readonly string[],
      names: readonly string[],
    ): { text: string; blocks: AcpStartupFootprintBlocks } => {
      if (!ctx) return { text: '', blocks: { memoryRules: '', memoryIndex: '' } };
      const includeRules = Boolean(ctx.projectDirectory) || acceptedMcpServers.includes('cindy_memory');
      const rules = includeRules ? ctx.rules.trim() : '';
      const index = ctx.index.trim();
      const raw = [rules, index].filter(Boolean).join('\n\n');
      return {
        text: raw ? defusePluginEngineSlashMentions(raw, names) : '',
        blocks: {
          memoryRules: rules ? defusePluginEngineSlashMentions(rules, names) : '',
          memoryIndex: index ? defusePluginEngineSlashMentions(index, names) : '',
        },
      };
    };
    const renderCapabilityBriefing = (
      input: { pluginRoster: string; skills: readonly PluginEngineBriefingSkill[] } | null,
      acceptedMcpServers: readonly string[],
    ) => input
      ? renderPluginEngineCapabilityBriefingWithFootprint(input, acceptedMcpServers)
      : { text: '', ghostRoster: '', skills: '', builtinDevSkillsBytes: 0, schedulerHint: '' };
    const assembleBriefing = (parts: ReadonlyArray<readonly [string, string]>) => ({
      text: parts.flatMap(([, text]) => text.trim() ? [text] : []).join('\n\n'),
      contextBytes: measureContextBlocks(parts).blocks,
    });
    const memoryContext = !opts.resumeSessionId ? await loadMemoryForBriefing() : null;
    const capabilities = !opts.resumeSessionId ? await loadCapabilitiesForBriefing() : null;
    const skillCommandNames = capabilities ? collectPluginEngineSkillNames(capabilities.skills) : [];
    const hostedBriefing = hosted && !application ? deviceHostedPluginEngineNote(hosted, opts.workingDir) : '';
    const initialRemoteWorker = liveVendorOptions.orcaRemoteWorker === true;
    const roleBriefing = application || initialRemoteWorker ? '' : opts.pluginEngineBriefing ?? '';
    const briefing = (acceptedMcpServers: readonly string[]): AcpBriefingWithFootprint => {
      if (reviewMode) return { text: '' };
      const memory = renderMemoryBriefing(memoryContext, acceptedMcpServers, skillCommandNames);
      const capability = renderCapabilityBriefing(capabilities, acceptedMcpServers);
      const body = assembleBriefing([
        ['host', hostedBriefing],
        ['profile', companionBriefing],
        ['memoryRules', memory.blocks.memoryRules ?? ''],
        ['memoryIndex', memory.blocks.memoryIndex ?? ''],
        ['plugins', capability.ghostRoster],
        ['skills', capability.skills],
        ['delivery', capability.schedulerHint],
        ['host', roleBriefing],
      ]);
      return {
        ...body,
        footprintBlocks: {
          memoryRules: memory.blocks.memoryRules,
          memoryIndex: memory.blocks.memoryIndex,
          ghostRoster: capability.ghostRoster,
          skills: capability.skills,
          builtinDevSkillsBytes: capability.builtinDevSkillsBytes,
          schedulerHint: capability.schedulerHint,
        },
      };
    };
    const refreshDurableBriefing: OpenAcpSessionOptions['refreshDurableBriefing'] = reviewMode ? undefined : async (acceptedMcpServers, reason) => {
      const [freshMemory, freshCapabilities] = await Promise.all([
        loadMemoryForBriefing(),
        loadCapabilitiesForBriefing(),
      ]);
      const freshSkillNames = freshCapabilities ? collectPluginEngineSkillNames(freshCapabilities.skills) : [];
      const memory = renderMemoryBriefing(freshMemory, acceptedMcpServers, freshSkillNames);
      const capability = renderCapabilityBriefing(freshCapabilities, acceptedMcpServers);
      const body = assembleBriefing([
        ['host', hostedBriefing],
        ['profile', companionBriefing],
        ['memoryRules', memory.blocks.memoryRules ?? ''],
        ['memoryIndex', memory.blocks.memoryIndex ?? ''],
        ['plugins', capability.ghostRoster],
        ['skills', capability.skills],
        ['delivery', capability.schedulerHint],
      ]);
      return {
        ...body,
        text: reason === 'compaction' ? formatPluginEngineCompactionBriefing(body.text) : body.text,
        skillCommandNames: freshSkillNames,
        footprintBlocks: {
          memoryRules: memory.blocks.memoryRules,
          memoryIndex: memory.blocks.memoryIndex,
          ghostRoster: capability.ghostRoster,
          skills: capability.skills,
          builtinDevSkillsBytes: capability.builtinDevSkillsBytes,
          schedulerHint: capability.schedulerHint,
        },
      };
    };
    const watermarkStore = !reviewMode && !hosted?.guest ? this.acpDeps.contextWatermarkStore : undefined;
    const initialContextWatermark = watermarkStore && opts.resumeSessionId
      ? watermarkStore.read(opts.resumeSessionId)
      : undefined;
    const expandSlashInvocation = !skillsAllowed ? undefined
      : (text: string) => expandPluginEngineSkillInvocation(
          text,
          readSkills,
          (message) => logger.warn('acp: Skill invocation left unexpanded', { message }),
        );
    const extraDirs = reviewMode || hosted ? [] : (opts.extraDirs ?? []);
    const writableDirs = reviewMode || hosted ? [] : (opts.writableDirs ?? []);
    const libraryRoot = reviewMode || hosted ? undefined : opts[LIBRARY_READ_ROOT];
    const account = opts[NATIVE_SUBSCRIPTION_ACCOUNT];
    const accountDir = account && !account.defaultProfile && account.configDir ? account.configDir : undefined;
    const localWorkingDir = !hosted && !application && !reviewMode && opts.workingDir && opts.workingDir.trim().length > 0
      ? opts.workingDir
      : undefined;
    const connectOptions: AcpEndpointConnectOptions = {
      ...(hosted ? { remoteWorkspace: true } : {}),
      ...(hosted?.guest ? { guestWorkspace: true } : {}),
      ...(application ? { hostToolsOnly: true } : {}),
      ...(accountDir ? { accountDir } : {}),
      ...(localWorkingDir ? { workingDir: localWorkingDir } : {}),
      ...(hostProviderId ? { hostModelRoute: {
        providerId: hostProviderId,
        ...(opts.model ? { model: opts.model } : {}),
        ...(hostProviderId.startsWith('byok-') && opts.effort ? { effort: opts.effort } : {}),
      } } : {}),
      ...(!hosted && opts.sessionId ? { sessionId: opts.sessionId } : {}),
    };
    const personalSystemPrompt = reviewMode || isolatedBotProfile(opts.botRuntimeProfile)
      ? undefined
      : opts.userPrompt?.trim();
    const contextSnapshot = !reviewMode && !application && !opts.botRuntimeProfile && opts.sessionId
      ? (() => {
        const sessionScope = [opts.sessionId, harnessKey, accountDir, Boolean(hosted), hosted?.guest];
        const sessionKey = (nativeId: string) => JSON.stringify([...sessionScope, nativeId]);
        const snapshotKey = (nativeId: string) => JSON.stringify([
          ...sessionScope, nativeId, opts.workingDir, hosted?.workingDir,
          memoryScopeKey, memoryEnabled, opts.makerMemoryProjectDir,
        ]);
        const resumeKey = opts.resumeSessionId ? snapshotKey(opts.resumeSessionId) : undefined;
        const retained = resumeKey ? this.contextSnapshots.get(resumeKey) : undefined;
        const legacyKey = opts.resumeSessionId ? sessionKey(opts.resumeSessionId) : undefined;
        let pendingDelivery: symbol | undefined;
        let mcpScope = '';
        return {
          read: async (acceptedMcpServers) => {
            mcpScope = JSON.stringify([...new Set(acceptedMcpServers)].sort());
            if (retained?.mcpScope === mcpScope) return retained.snapshot;
            const [memory, currentCapabilities] = opts.resumeSessionId
              ? await Promise.all([loadMemoryForBriefing(), loadCapabilitiesForBriefing()])
              : [memoryContext, capabilities];
            const names = currentCapabilities ? collectPluginEngineSkillNames(currentCapabilities.skills) : [];
            const memoryBriefing = renderMemoryBriefing(memory, acceptedMcpServers, names);
            const capability = renderCapabilityBriefing(currentCapabilities, acceptedMcpServers);
            const context = assembleBriefing([
              ['memoryRules', memoryBriefing.blocks.memoryRules ?? ''],
              ['memoryIndex', memoryBriefing.blocks.memoryIndex ?? ''],
              ['plugins', capability.ghostRoster],
              ['skills', capability.skills],
              ['delivery', capability.schedulerHint],
              ['user', personalSystemPrompt ?? ''],
            ]);
            return {
              snapshotId: randomUUID(),
              ...context,
              skillCommandNames: names,
              footprintBlocks: {
                memoryRules: memoryBriefing.blocks.memoryRules,
                memoryIndex: memoryBriefing.blocks.memoryIndex,
                ghostRoster: capability.ghostRoster,
                skills: capability.skills,
                builtinDevSkillsBytes: capability.builtinDevSkillsBytes,
                schedulerHint: capability.schedulerHint,
                userPrompt: personalSystemPrompt ?? '',
              },
            };
          },
          onApplied: (nativeId, snapshot) => {
            retainContextEntry(this.contextSnapshots, snapshotKey(nativeId), { snapshot, mcpScope });
            retainContextEntry(this.pendingLegacyBriefings, sessionKey(nativeId), Symbol());
          },
          legacyBriefingPending: () => {
            if (!legacyKey) return false;
            pendingDelivery = this.pendingLegacyBriefings.get(legacyKey);
            if (!pendingDelivery) return false;
            return true;
          },
          onLegacyBriefingSent: () => {
            if (legacyKey && pendingDelivery && this.pendingLegacyBriefings.get(legacyKey) === pendingDelivery) {
              this.pendingLegacyBriefings.delete(legacyKey);
            }
          },
        } satisfies NonNullable<OpenAcpSessionOptions['contextSnapshot']>;
      })()
      : undefined;
    const startFastMode = opts.fastMode && opts.providerId && this.acpDeps.resolveStartFastMode
      ? this.acpDeps.resolveStartFastMode(opts.providerId, opts.model, opts.fastMode) : opts.fastMode;
    const open = async (): Promise<AcpSession> => {
      const tracked = trackClose(Object.keys(connectOptions).length
        ? await this.acpDeps.endpoints.connect(harnessKey, connectOptions)
        : await this.acpDeps.endpoints.connect(harnessKey));
      try {
        return await openAcpSession({
          transport: tracked.transport,
          imagePromptByteLimit: this.acpDeps.endpoints.imagePromptByteLimit?.(harnessKey),
          cwd: opts.workingDir,
          clientInfo: this.acpDeps.clientInfo,
          ...(!hosted && opts.sessionId ? { recoverVerification: this.acpDeps.verificationForTask?.(harnessKey, opts.sessionId) } : {}),
          mcpServers,
          ...(!hosted && !application && !reviewMode ? {
            mcpServerDisplayNames: new Map(extra?.mcpBridge?.servers.flatMap(server =>
              server.displayName ? [[server.name, server.displayName] as const] : []) ?? []),
          } : {}),
          ...(initialMcpProviderFingerprints ? { initialMcpProviderFingerprints } : {}),
          ...(resolveMcpServers ? { resolveMcpServers } : {}),
          ...(application ? { hostToolsOnly: application } : {}),
          requiredMcpServers: [...(application ? [application.mcpName] : hosted ? [DEVICE_HOSTED_EXEC_MCP_SERVER] : []), ...requiredRoleServers],
          isOrcaWorker: () => isOrcaWorkerVendorOptions(liveVendorOptions),
          getOrcaRole: reviewMode || application ? undefined : () => liveVendorOptions.orcaRole,
          getPersistentRoleBriefing: reviewMode || application ? undefined : () =>
            (initialOrcaRole && liveVendorOptions.orcaRole === initialOrcaRole) || liveVendorOptions.orcaRemoteWorker === true
              ? opts.pluginEngineBriefing : undefined,
          ...(!reviewMode && opts.resumeSessionId ? { resumeSessionId: opts.resumeSessionId } : {}),
          ...(opts.model ? { model: opts.model } : {}),
          ...(!reviewMode && (opts.botRuntimeProfile || hosted) ? { requireSelectedModel: true } : {}),
          ...(opts.effort ? { effort: opts.effort } : {}),
          ...(startFastMode !== undefined ? { fastMode: startFastMode } : {}),
          ...(reviewMode ? { permissionMode: 'ask' as const } : opts.permissionMode ? { permissionMode: opts.permissionMode } : {}),
          ...(!reviewMode && opts.planMode ? { planMode: true } : {}),
          ...(extraDirs.length > 0 ? { extraDirs } : {}),
          ...(writableDirs.length > 0 ? { writableDirs } : {}),
          ...(libraryRoot !== undefined ? { libraryRoot } : {}),
          ...(reviewMode ? { reviewMode: true, reviewReadGrants } : {}),
          ...(!reviewMode && !hosted && opts.sessionId && this.deps.turnChangeCapture
            ? { captureSessionId: opts.sessionId, turnChangeCapture: this.deps.turnChangeCapture }
            : {}),
          ...(opts.sessionId ? { cindySessionId: opts.sessionId } : {}),
          ...(opts.providerId !== undefined ? { providerId: opts.providerId } : {}),
          ...(!reviewMode && !application ? { pluginId: harnessKey.slice(0, harnessKey.lastIndexOf(':')) } : {}),
          ...(hosted?.workingDir ? { deviceHostedWorkingDir: hosted.workingDir } : {}),
          ...(this.deps.reviewAutoPermissionAction
            ? { reviewAutoPermissionAction: this.deps.reviewAutoPermissionAction }
            : {}),
          ...(this.deps.getMcpToolApprovalPolicy
            ? { getMcpToolApprovalPolicy: this.deps.getMcpToolApprovalPolicy }
            : {}),
          ...(this.deps.getMcpToolApprovalEvidence
            ? { getMcpToolApprovalEvidence: this.deps.getMcpToolApprovalEvidence }
            : {}),
          ...(personalSystemPrompt ? { personalSystemPrompt } : {}),
          briefing,
          ...(contextSnapshot ? {
            contextSnapshot,
            dynamicBriefing: [hostedBriefing, roleBriefing].filter((part) => part.trim()).join('\n\n'),
            compactionDynamicBriefing: hostedBriefing,
          } : {}),
          ...(refreshDurableBriefing ? { refreshDurableBriefing } : {}),
          ...(initialContextWatermark ? { initialContextWatermark } : {}),
          ...(watermarkStore
            ? { onContextWatermarkChange: (nativeId: string, state) => watermarkStore.write(nativeId, state) }
            : {}),
          bindOrcaDiscoveryBriefing: !reviewMode && !hosted && !opts.botRuntimeProfile && !opts[LOCAL_AGENT_CLIENT] &&
            !opts.pluginEngineBriefing && !liveVendorOptions.orcaRemoteWorker ? opts.bindPluginEngineOrcaDiscoveryBriefing : undefined,
          readRoleBriefing: reviewMode || application ? undefined : opts.readPluginEngineRoleBriefing,
          initialRemoteWorkerBriefing: reviewMode || application || !initialRemoteWorker ? undefined : opts.pluginEngineBriefing,
          ...(companionBriefing ? { resumedCompanionBriefing: companionBriefing } : {}),
          ...(skillCommandNames.length > 0 ? { skillCommandNames } : {}),
          ...(expandSlashInvocation ? { expandSlashInvocation } : {}),
          ...(extra?.readMcpCatalogFootprint ? { readMcpCatalogFootprint: (names) => extra?.readMcpCatalogFootprint?.(names) } : {}),
          ...(extra?.takeMcpToolResult ? { takeMcpToolResult: (query) => extra?.takeMcpToolResult?.(query) ?? null } : {}),
          ...(observeContextWindow ? { observeContextWindow } : {}),
          ...(onPromptSent ? { onPromptSent } : {}),
          logger,
          onVendorOptionsChange: (patch) => {
            for (const [key, value] of Object.entries(patch)) {
              if (key === 'pluginEngineRoleBriefing') continue;
              if (value === null || value === undefined) delete liveVendorOptions[key];
              else liveVendorOptions[key] = value;
            }
          },
          onEnded: disposeBridge,
        });
      } catch (error) {
        if (!tracked.stopped() && (error instanceof AcpAuthRequiredError || error instanceof AcpAccountError || error instanceof AcpActionRequiredError
          || error instanceof AcpNetworkError || error instanceof AcpModelCatalogUnavailableError)) {
          await tracked.transport.close().catch(() => {});
        }
        if (tracked.stopped()) throw new AgentStartupStoppedError(error);
        throw new AgentStartupCleanupPendingError(error instanceof Error ? error.message : String(error), {
          cause: error,
          whenStopped: tracked.whenStopped,
          retryCleanup: () => tracked.transport.close(),
        });
      }
    };

      const session = await open();
      if (observeDetails) session.observeReportedModelDetails(observeDetails);
      this.acpDeps.observeResumeSupport?.(harnessKey, session.canResumeAfterClose());
      if (!hostProviderId) {
        this.acpDeps.onSessionCapabilities?.(harnessKey, session.capabilities);
        session.onCapabilitiesChange((capabilities) => this.acpDeps.onSessionCapabilities?.(harnessKey, capabilities));
      }
      return Object.assign(session, { disabledSkillPaths });
    } catch (error) {
      disposeBridge();
      const cause = error instanceof AgentStartupCleanupPendingError || error instanceof AgentStartupStoppedError
        ? error.cause
        : error;
      if (cause instanceof AcpResumeUnavailableError && cause.why === 'unsupported') {
        this.acpDeps.observeResumeSupport?.(harnessKey, false);
      }
      throw error;
    }
  }

  private readPluginRoster(workingDir: string, logger: AgentDeps['logger']): string {
    try {
      return this.deps.getGhostRosterPrompt?.({ workingDir }) ?? '';
    } catch (error) {
      logger.warn('acp: plugin roster unavailable; starting without it', { message: String(error) });
      return '';
    }
  }

  private async readSessionSkills(
    workingDir: string,
    hosted: StartSessionOptions['deviceHosted'],
    logger: AgentDeps['logger'],
    disabledSkillPaths?: readonly string[],
  ): Promise<readonly PluginEngineBriefingSkill[]> {
    try {
      return hosted
        ? await listHostedPluginEngineSkills(workingDir, {
            managedSkillDirs: hosted.controllerManagedSkills?.hostedManagedSkillDirs,
          })
        : await this.acpDeps.listSessionSkills?.({ workingDir, disabledSkillPaths }) ?? [];
    } catch (error) {
      logger.warn('acp: Skill list unavailable; starting without it', { message: error instanceof Error ? error.message : String(error) });
      return [];
    }
  }
}
