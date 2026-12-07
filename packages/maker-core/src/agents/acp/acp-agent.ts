/**
 * The `'acp'` engine: runs Cindy tasks on ACP agents provided by plugins.
 *
 * One AcpAgent serves every plugin harness. A task names its harness through
 * `StartSessionOptions.providerId = 'acp-plugin:<ghostId>:<harnessId>'`; the
 * host resolves that id to a freshly started endpoint process. The agent owns
 * its own model, login and tools; Cindy adds its MCP tools through the same
 * bridge Pi uses (same tool scope as Pi, see docs/plans/acp-plugin-bridge.md).
 *
 * A task whose files and commands are on another computer of the same account
 * (`StartSessionOptions.deviceHosted`) starts the endpoint in remote-workspace
 * mode: the plugin switches the agent's own file and command tools off for that
 * process, and every tool reaches the task's computer through the task tunnel.
 */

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
  renderPluginEngineCapabilityBriefing,
  type PluginEngineBriefingSkill,
} from './briefing.js';
import { loadMemoryContext } from '../../memory/context.js';
import { resolveMemoryScopeKey } from '../../memory/scope-resolver.js';
import { expandPluginEngineSkillInvocation } from './skill-invocation.js';
import type { AcpLineTransport } from './line-transport.js';
import type { AcpMcpServer } from './protocol.js';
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
  AcpAuthRequiredError,
  AcpModelCatalogUnavailableError,
  AcpNetworkError,
  AcpRequiredMcpUnavailableError,
  requiredOrcaMcpServers,
  openAcpSession,
  type AcpClientInfo,
  type AcpContextWatermarkStore,
  type AcpVerificationRecovery,
  type AcpSession,
  type AcpReportedModelDetails,
  type OpenAcpSessionOptions,
} from './session.js';

export const ACP_PLUGIN_PROVIDER_PREFIX = 'acp-plugin:';

/** Never executed: AcpAgent only talks to transports the host opens for plugin entries. */
const ACP_PLUGIN_BINARY_PLACEHOLDER = 'plugin-provided';

// eslint-disable-next-line no-control-regex
const HOST_PROVIDER_ID_RE = /^[^\s\u0000-\u001f\u007f@]{1,128}$/;

/**
 * `acp-plugin:<ghostId>:<harnessId>` → registry key `<ghostId>:<harnessId>`.
 * - Taken-out plugin account (`…:<harnessId>~<suffix>`) runs the same engine.
 * - Host-routed harness (`…:<harnessId>@<hostProviderId>`) pairs the harness with a Cindy host
 *   model provider and account pool through a single-session loopback proxy.
 * Harness ids never contain `~` or `@`.
 */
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

/** `acp-plugin:<ghostId>:<harnessId>@<hostProviderId>` → `<hostProviderId>`, else null. */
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
  /**
   * The task's files and commands are on another computer. The host starts the entry in the
   * mode where the agent's own file and command tools are off, and refuses an engine whose
   * plugin does not offer that mode.
   */
  remoteWorkspace?: boolean;
  /**
   * The task belongs to another Cindy account (provider sharing). The host starts the entry in
   * guest-workspace mode and refuses an engine whose plugin has not declared guest isolation.
   */
  guestWorkspace?: boolean;
  hostToolsOnly?: boolean;
  /**
   * The task runs on one of the accounts Cindy added for this engine (not the agent's original
   * login): the host starts the entry with that account's directory.
   */
  accountDir?: string;
  /**
   * The task pairs this plugin harness with one of Cindy's own model providers / account pools
   * through a single-session loopback proxy (`acp-plugin:<key>@<hostProviderId>`).
   */
  hostModelRoute?: { providerId: string; model?: string };
  /**
   * Local Cindy session id for this task (omitted for device-hosted tasks whose session lives on
   * another computer). Used by the host's process monitor to associate the ACP tree with its title.
   */
  sessionId?: string;
}

/** Host side: starts the endpoint process for one task and adapts it to a line transport. */
export interface AcpEndpointLauncher {
  /** Known failures carry startup exit proof or the failed process's cleanup receipt. */
  connect(harnessKey: string, options?: AcpEndpointConnectOptions): Promise<AcpLineTransport>;
  imagePromptByteLimit?(harnessKey: string): number | undefined;
}

export interface AcpAgentDeps extends AgentDeps {
  endpoints: AcpEndpointLauncher;
  verificationForTask?(key: string, sessionId: string): AcpVerificationRecovery | undefined;
  clientInfo: AcpClientInfo;
  /** Remembers what the agent offered so pickers can show it before the next start. */
  onSessionCapabilities?: (harnessKey: string, capabilities: Capabilities) => void;
  /** Captures the local settings owner before the endpoint starts. */
  observeModelDetails?: (providerId: string) => (details: AcpReportedModelDetails | undefined) => void;
  /** Scoped to the same local provider as the model details; never observes hosted tasks. */
  observeContextWindow?: (providerId: string) => (modelId: string, size: number) => void;
  observeTurnStart?: (harnessKey: string, sessionId?: string) => OpenAcpSessionOptions['onPromptSent'];
  /** Optional host persistence for ACP context watermarks across idle release / restarts. */
  contextWatermarkStore?: AcpContextWatermarkStore;
  /**
   * The Skills a task in this directory can use (the same discovery and enablement as the built-in Pi
   * engine): the briefing ahead of the first message, `/<skill>` expansion and the `/` menu. A failure
   * only leaves the list out of the briefing and leaves messages unexpanded.
   */
  listSessionSkills?: (ctx: { workingDir?: string }) => Promise<readonly PluginEngineBriefingSkill[]>;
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
  },
  [],
);

/** Records whether the host confirmed the endpoint exited, for Maker's startup-cleanup contract. */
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
  // Stays subscribed after the connection detaches, so a late exit still resolves it.
  const detach = transport.onClose((info) => {
    if (info.reason !== 'protocol-error') markStopped();
  });
  void whenStopped.then(detach);
  return {
    stopped: () => stopped,
    whenStopped,
    transport: {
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

/** A task hosted for another computer: every MCP server is that computer's, reached through the task tunnel. */
export function acpMcpServersForHostedTask(hosted: NonNullable<StartSessionOptions['deviceHosted']>): AcpMcpServer[] {
  return deviceHostedPluginEngineMcpServers(hosted).map((name) => ({
    type: 'http',
    name,
    url: deviceHostedMcpUrl(hosted, name),
    headers: [{ name: 'Authorization', value: `Bearer ${hosted.tunnelToken}` }],
  }));
}

/** Shares the task-scoped Cindy bridge through ACP. External MCP credentials stay in the host. */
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
  /** Per-session capabilities come from the handshake (`AgentSessionHandle.negotiatedCapabilities`). */
  readonly capabilities: Capabilities = NO_INIT;
  private readonly acpDeps: AcpAgentDeps;

  constructor(deps: AcpAgentDeps) {
    // Plugin engines have no Cindy-managed binary: each task starts the plugin's own
    // declared entry. BaseAgent requires a value, so name the source instead.
    super({ ...deps, binaryPath: deps.binaryPath || ACP_PLUGIN_BINARY_PLACEHOLDER });
    this.acpDeps = deps;
  }

  /**
   * The `/` menu of a plugin-engine task: the list its `/<skill>` messages are expanded from, so the menu
   * offers exactly the Skills that reach the engine as instructions, whether or not the built-in Pi engine
   * is available on this computer. SSH workspaces are not offered to plugin engines.
   */
  override async listAgentSkills(opts: ListAgentSkillsOptions): Promise<ListAgentSkillsResult> {
    if (opts.remoteHostId || !this.acpDeps.listSessionSkills) return { skills: [] };
    const skills = await this.acpDeps.listSessionSkills({ workingDir: opts.workingDir });
    return {
      skills: skills.flatMap((skill) => skill.path ? [{
        kind: 'agent-skill' as const,
        name: skill.name,
        ...(skill.description ? { description: skill.description } : {}),
        source: 'skill' as const,
        path: skill.path,
        scope: skill.scope ?? 'user',
        enabled: true,
      }] : []),
    };
  }

  async startSession(opts: StartSessionOptions): Promise<AgentSessionHandle> {
    if (opts.readOnlyTools) {
      throw new AgentStartupStoppedError(new Error('Read-only project access is not supported by plugin engines'));
    }
    // SSH workspaces are not offered. Shared-user tasks require guest-workspace support, enforced
    // by the endpoint launcher against the plugin's live published capabilities.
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
    // The base provider can rotate through managed logins. Their details belong only to a
    // separate account provider, never to the original login or a guest's settings. Host-routed
    // harnesses borrow Cindy's own model providers, so never cache their models as standalone.
    const observedProvider = !hosted && !hostProviderId && opts.providerId
      && (!managed || managed.defaultProfile || opts.providerId !== acpProviderIdForHarness(harnessKey))
      ? opts.providerId
      : undefined;
    const observeDetails = observedProvider ? this.acpDeps.observeModelDetails?.(observedProvider) : undefined;
    const observeContextWindow = observedProvider ? this.acpDeps.observeContextWindow?.(observedProvider) : undefined;
    const logger = this.deps.logger.child(`acp:${harnessKey}`);
    const botMcpPolicy = isolatedBotProfile(opts.botRuntimeProfile)?.mcpPolicy;
    // Mutable object shared by reference with the host MCP bridge so live
    // `setVendorOptions` calls (e.g. upgrading a live task to Orca Lead) take effect immediately.
    const liveVendorOptions: Record<string, unknown> = { ...(opts.vendorOptions ?? {}) };
    const initialOrcaRole = liveVendorOptions.orcaRole;
    const requiredRoleServers = requiredOrcaMcpServers(reviewMode || application ? undefined : liveVendorOptions.orcaRole);
    // A controller omits its memory switch when opening a project on this computer.
    // Hosted tasks and companion profiles receive their own owner's decision.
    const useProjectMemoryDefault = !hosted && !opts.botRuntimeProfile && !opts.makerMemorySwitchOwned && !opts.makerMemoryScopeKey;
    const memoryEnabled = !reviewMode && (opts.makerMemoryEnabled ?? this.deps.runtimeConfig.makerMemoryEnabled
      ?? (useProjectMemoryDefault && this.deps.makerMemory?.isEnabled())) === true;
    const memoryScopeProjectDir = opts.workspaceKind === 'dialogue' ? undefined : opts.projectDir;
    const memoryScopeKey = memoryEnabled && !hosted
      ? (opts.makerMemoryScopeKey ?? (await resolveMemoryScopeKey(
          opts.workingDir,
          opts.remoteHostId,
          memoryScopeProjectDir ? { projectDir: memoryScopeProjectDir } : undefined,
        )))
      : (opts.makerMemoryScopeKey ?? opts.workingDir);
    let extra: PiExtraSpawnConfig | null = null;
    // Hosted for another computer: Cindy tools are that computer's and arrive through the tunnel,
    // so this computer's own tool bridge (and its installed plugins, memory, sessions) stays out.
    // Read-only /review strips all MCP servers, matching claude-code and pi.
    if (!hosted && !reviewMode && this.deps.preparePiExtraSpawnConfig) {
      try {
        extra = await this.deps.preparePiExtraSpawnConfig(this.deps.mcpProviders ?? [], {
          // Same Cindy tool scope as the built-in Pi engine (product decision 2026-11-18).
          agentKind: 'pi',
          ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
          ...(opts.sessionInstanceId ? { sessionInstanceId: opts.sessionInstanceId } : {}),
          workingDir: opts.workingDir,
          ...((memoryEnabled || opts.makerMemoryScopeKey) ? { memoryScopeKey } : {}),
          memoryEnabled,
          ...(botMcpPolicy ? { botMcpPolicy } : {}),
          vendorOptions: liveVendorOptions,
          // The external agent's own sub-agents may call tools; Cindy cannot attest who called. A host
          // that trusts the engine as a whole treats every call as the task's own.
          mcpCallerKind: opts.pluginEngineTrustedCaller === true ? 'root' : 'unknown',
          mcpCallerAttested: opts.pluginEngineTrustedCaller === true,
          recordMcpToolResults: true,
        });
      } catch (error) {
        if (requiredRoleServers.length > 0) {
          throw new AgentStartupStoppedError(new AcpRequiredMcpUnavailableError(requiredRoleServers));
        }
        logger.error('acp: Cindy tool bridge unavailable; starting without Cindy tools', {
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    let bridgeDisposed = false;
    const disposeBridge = (): void => {
      if (bridgeDisposed) return;
      bridgeDisposed = true;
      try {
        extra?.closeSessionInstance?.();
      } catch (error) {
        logger.warn('acp: tool bridge instance close failed', { message: String(error) });
      }
      try {
        extra?.disposeSessionCtx?.();
      } catch (error) {
        logger.warn('acp: tool bridge dispose failed', { message: String(error) });
      }
    };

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
    // Only a host-provided companion profile supplies the identity for this chat.
    // Isolated legacy companions carry their own frozen `bot:` memory snapshot in
    // companionBriefing; V2 project-mode companions (`projectContext: true`) load
    // project + account memory via `loadMemoryContext`, matching Claude/Codex/Pi.
    const companionBriefing = !reviewMode && opts.botRuntimeProfile ? [
      opts.botProfilePrompt ?? '',
      opts.botProfileContextPrompt ?? '',
      memoryEnabled && isIsolatedCompanion && opts.makerMemoryIndexSnapshot?.trim()
        ? opts.makerMemoryIndexSnapshot
        : '',
      opts.botUserProfilePrompt ?? '',
    ].filter((part) => part.trim()).join('\n\n') : '';
    // Ordinary tasks and V2 project-context companions (local and remote-hosted) load
    // Cindy Maker Memory the same way built-in engines do (loadMemoryContext). Isolated
    // legacy companions already assemble their memory snapshot in companionBriefing;
    // resumed sessions defer reading unless compaction recovery runs.
    const memoryBriefingAvailable = memoryEnabled && !isIsolatedCompanion
      && (opts.makerMemoryIndexSnapshot !== undefined
        || opts.makerMemoryProjectDir !== undefined
        || (Boolean(this.deps.makerMemory) && !hosted));
    const loadMemoryForBriefing = async (): Promise<{ rules: string; index: string; projectDirectory?: string } | null> => {
      if (!memoryBriefingAvailable) return null;
      try {
        // Keep any explicit caller-supplied snapshot (e.g., shared-conversation
        // account-index withholding or device-hosted snapshot) even on compaction
        // refresh; dropping it to undefined would call getPromptIndex() live without
        // withholdUser and leak account memory into a shared conversation.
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
    const loadCapabilitiesForBriefing = async (): Promise<{ pluginRoster: string; skills: readonly PluginEngineBriefingSkill[] } | null> => {
      if (reviewMode || application || isolatedBotProfile(opts.botRuntimeProfile)) return null;
      if (hosted) {
        return { pluginRoster: deviceHostedGhostRoster(hosted, opts.ghostRosterSnapshot, () => ''), skills: [] };
      }
      return {
        pluginRoster: this.readPluginRoster(opts.workingDir, logger),
        skills: await this.readSessionSkills(opts.workingDir, logger),
      };
    };
    const renderMemoryText = (
      ctx: { rules: string; index: string; projectDirectory?: string } | null,
      acceptedMcpServers: readonly string[],
      names: readonly string[],
    ): string => {
      if (!ctx) return '';
      const includeRules = Boolean(ctx.projectDirectory) || acceptedMcpServers.includes('cindy_memory');
      const raw = [
        includeRules ? ctx.rules.trim() : '',
        ctx.index.trim(),
      ].filter(Boolean).join('\n\n');
      return raw ? defusePluginEngineSlashMentions(raw, names) : '';
    };
    const memoryContext = !opts.resumeSessionId ? await loadMemoryForBriefing() : null;
    // The built-in engines learn the installed plugins and Skills from their system prompt and native
    // Skill loading; a plugin engine is told in the briefing instead (user decision 2026-11-24). An
    // isolated companion keeps its own frozen capability set and gets neither, as on the built-in
    // engines (a project-context companion loads like any task). A task hosted for another computer
    // gets that computer's roster snapshot, exactly as the built-in engines inject it
    // (`deviceHostedGhostRoster`, only when the tunnel offers the gateway; this computer's plugins never
    // enter it), and no Skill list: there is no cross-computer source for one. A resumed session already
    // has the briefing, and resuming never falls back to a new session, so nothing is read for it
    // unless context compaction triggers a lazy durable-briefing refresh.
    // Read-only /review strips roster, skills, memory, companion profile and host briefings.
    const capabilities = !opts.resumeSessionId ? await loadCapabilitiesForBriefing() : null;
    const skillCommandNames = capabilities ? collectPluginEngineSkillNames(capabilities.skills) : [];
    // The workspace note comes first: without it the agent has no way to know where the project is.
    const briefing = (acceptedMcpServers: readonly string[]): string => reviewMode ? '' : [
      hosted && !application ? deviceHostedPluginEngineNote(hosted, opts.workingDir) : '',
      companionBriefing,
      renderMemoryText(memoryContext, acceptedMcpServers, skillCommandNames),
      capabilities ? renderPluginEngineCapabilityBriefing(capabilities, acceptedMcpServers) : '',
      application ? '' : opts.pluginEngineBriefing ?? '',
    ].filter((part) => part.trim()).join('\n\n');
    const refreshDurableBriefing = reviewMode ? undefined : async (acceptedMcpServers: readonly string[]) => {
      const [freshMemory, freshCapabilities] = await Promise.all([
        loadMemoryForBriefing(),
        loadCapabilitiesForBriefing(),
      ]);
      const freshSkillNames = freshCapabilities ? collectPluginEngineSkillNames(freshCapabilities.skills) : [];
      const body = [
        hosted && !application ? deviceHostedPluginEngineNote(hosted, opts.workingDir) : '',
        companionBriefing,
        renderMemoryText(freshMemory, acceptedMcpServers, freshSkillNames),
        freshCapabilities ? renderPluginEngineCapabilityBriefing(freshCapabilities, acceptedMcpServers) : '',
      ].filter((part) => part.trim()).join('\n\n');
      return {
        text: formatPluginEngineCompactionBriefing(body),
        skillCommandNames: freshSkillNames,
      };
    };
    const watermarkStore = !reviewMode && !hosted?.guest ? this.acpDeps.contextWatermarkStore : undefined;
    const initialContextWatermark = watermarkStore && opts.resumeSessionId
      ? watermarkStore.read(opts.resumeSessionId)
      : undefined;
    // `/<skill>` from the composer: the Skill is read from the same list as the briefing, on every
    // message that asks for one (resumed conversations included). Same exclusions as the Skill list:
    // an isolated companion keeps its frozen capability set, and a task of another computer has no
    // Skill source here.
    const expandSlashInvocation = reviewMode || isolatedBotProfile(opts.botRuntimeProfile) || hosted ? undefined
      : (text: string) => expandPluginEngineSkillInvocation(
          text,
          () => this.readSessionSkills(opts.workingDir, logger),
          (message) => logger.warn('acp: Skill invocation left unexpanded', { message }),
        );
    const extraDirs = reviewMode || hosted ? [] : (opts.extraDirs ?? []);
    const writableDirs = reviewMode || hosted ? [] : (opts.writableDirs ?? []);
    const libraryRoot = reviewMode || hosted ? undefined : opts[LIBRARY_READ_ROOT];
    // The host's account pool picked an account Cindy added (its own directory); the agent's
    // original login runs exactly as before.
    const account = opts[NATIVE_SUBSCRIPTION_ACCOUNT];
    const accountDir = account && !account.defaultProfile && account.configDir ? account.configDir : undefined;
    const connectOptions: AcpEndpointConnectOptions = {
      ...(hosted ? { remoteWorkspace: true } : {}),
      ...(hosted?.guest ? { guestWorkspace: true } : {}),
      ...(application ? { hostToolsOnly: true } : {}),
      ...(accountDir ? { accountDir } : {}),
      ...(hostProviderId ? { hostModelRoute: { providerId: hostProviderId, ...(opts.model ? { model: opts.model } : {}) } } : {}),
      ...(!hosted && opts.sessionId ? { sessionId: opts.sessionId } : {}),
    };
    // A task hosted for another computer (the same account's or a provider-share guest's) gets the
    // personal instructions that computer sent with the task (`userPrompt` of the remote-agent start
    // options), never this computer's own: hosted starts bypass this host's personalization.
    // A read-only /review runs without the user's own instructions, like it runs without memory:
    // the frozen start preferences can still carry them after review isolation cleared userPrompt.
    const personalSystemPrompt = reviewMode || isolatedBotProfile(opts.botRuntimeProfile)
      ? undefined
      : opts.userPrompt?.trim();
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
          ...(application ? { hostToolsOnly: application } : {}),
          // A role is not hydrated until the negotiated ACP transport can carry its tools.
          requiredMcpServers: [...(application ? [application.mcpName] : hosted ? [DEVICE_HOSTED_EXEC_MCP_SERVER] : []), ...requiredRoleServers],
          getOrcaRole: reviewMode || application ? undefined : () => liveVendorOptions.orcaRole,
          getPersistentRoleBriefing: reviewMode || application ? undefined : () =>
            initialOrcaRole && liveVendorOptions.orcaRole === initialOrcaRole ? opts.pluginEngineBriefing : undefined,
          ...(!reviewMode && opts.resumeSessionId ? { resumeSessionId: opts.resumeSessionId } : {}),
          ...(opts.model ? { model: opts.model } : {}),
          ...(!reviewMode && (opts.botRuntimeProfile || hosted) ? { requireSelectedModel: true } : {}),
          ...(opts.effort ? { effort: opts.effort } : {}),
          ...(reviewMode ? { permissionMode: 'ask' as const } : opts.permissionMode ? { permissionMode: opts.permissionMode } : {}),
          ...(!reviewMode && opts.planMode ? { planMode: true } : {}),
          ...(extraDirs.length > 0 ? { extraDirs } : {}),
          ...(writableDirs.length > 0 ? { writableDirs } : {}),
          ...(libraryRoot !== undefined ? { libraryRoot } : {}),
          ...(reviewMode ? { reviewMode: true, reviewReadGrants } : {}),
          // Device-hosted tasks mutate files on the controller computer through cindy_exec,
          // where RemoteExecutor captures pre-write snapshots on the real workspace.
          ...(!reviewMode && !hosted && opts.sessionId && this.deps.turnChangeCapture
            ? { captureSessionId: opts.sessionId, turnChangeCapture: this.deps.turnChangeCapture }
            : {}),
          ...(opts.sessionId ? { cindySessionId: opts.sessionId } : {}),
          ...(opts.providerId !== undefined ? { providerId: opts.providerId } : {}),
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
          ...(refreshDurableBriefing ? { refreshDurableBriefing } : {}),
          ...(initialContextWatermark ? { initialContextWatermark } : {}),
          ...(watermarkStore
            ? { onContextWatermarkChange: (nativeId: string, state) => watermarkStore.write(nativeId, state) }
            : {}),
          bindOrcaDiscoveryBriefing: !reviewMode && !hosted && !opts.botRuntimeProfile && !opts[LOCAL_AGENT_CLIENT] &&
            !opts.pluginEngineBriefing && !liveVendorOptions.orcaRemoteWorker ? opts.bindPluginEngineOrcaDiscoveryBriefing : undefined,
          readRoleBriefing: reviewMode || application ? undefined : opts.readPluginEngineRoleBriefing,
          ...(companionBriefing ? { resumedCompanionBriefing: companionBriefing } : {}),
          ...(skillCommandNames.length > 0 ? { skillCommandNames } : {}),
          ...(expandSlashInvocation ? { expandSlashInvocation } : {}),
          ...(extra?.takeMcpToolResult ? { takeMcpToolResult: extra.takeMcpToolResult } : {}),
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
        // The agent turned the session down because of its account, connectivity, or missing model
        // catalog: end this endpoint now so the host gets exit proof for failover or retry.
        if (!tracked.stopped() && (error instanceof AcpAuthRequiredError || error instanceof AcpAccountError
          || error instanceof AcpNetworkError || error instanceof AcpModelCatalogUnavailableError)) {
          await tracked.transport.close().catch(() => {});
        }
        if (tracked.stopped()) throw new AgentStartupStoppedError(error);
        // The next send must obtain exit proof before it can start another endpoint.
        throw new AgentStartupCleanupPendingError(error instanceof Error ? error.message : String(error), {
          cause: error,
          whenStopped: tracked.whenStopped,
          retryCleanup: () => tracked.transport.close(),
        });
      }
    };

    try {
      const session = await open();
      if (observeDetails) session.observeReportedModelDetails(observeDetails);
      this.acpDeps.onSessionCapabilities?.(harnessKey, session.capabilities);
      session.onCapabilitiesChange((capabilities) => this.acpDeps.onSessionCapabilities?.(harnessKey, capabilities));
      return session;
    } catch (error) {
      disposeBridge();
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

  private async readSessionSkills(workingDir: string, logger: AgentDeps['logger']): Promise<readonly PluginEngineBriefingSkill[]> {
    try {
      return await this.acpDeps.listSessionSkills?.({ workingDir }) ?? [];
    } catch (error) {
      logger.warn('acp: Skill list unavailable; starting without it', { message: error instanceof Error ? error.message : String(error) });
      return [];
    }
  }
}
