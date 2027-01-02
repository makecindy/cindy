import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  resolveAllowedManagedSkills,
  resolveMemoryScopeKey,
  type AgentDeps,
  type MakerDeps,
  type MakerMemoryManager,
  type McpProvider,
  type PiExtraSpawnConfig,
  type PiExtraSpawnConfigContext,
  type StartSessionOptions,
} from '@cindy/maker-core';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { createAttachmentRecoveryService } from '../../../desktop/src/main/maker-host/oversizedAttachmentRecoveryCore.js';
import type { GuardedFetch } from '../../../desktop/src/main/remote-agent/executor/webFetch.js';
import { remoteAgentEventMapper } from '../../../desktop/src/main/remote-agent/controller/eventMap.js';
import { isGitRepo, mcpTargets, prepareRemoteMemorySnapshot } from '../../../desktop/src/main/remote-agent/controller/localEnvironment.js';
import {
  collectAncestorInstructionFiles,
  collectAncestorMarkers,
  collectInstructionImports,
  collectPersonalConfig,
  collectProjectInstructionFiles,
} from '../../../desktop/src/main/remote-agent/controller/projectFiles.js';
import { startRemoteAgentSession, type StartRemoteAgentDeps } from '../../../desktop/src/main/remote-agent/controller/startRemote.js';
import { captureKnownFileBefore, noteOpaqueTurnChange } from '../../../desktop/src/main/turn-change-set/store.js';
import { getUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { workingDirEquals } from '../../../desktop/src/shared/workingDir.js';
import { hostBlobStore, hostMediaIngest, hostMediaJournal } from '../media-store.js';
import { hostOutbound } from '../outbound.mjs';
import { isHostGroupAssigned } from '../agent/wave4/providerGroup/groupAssignedCore.js';
import {
  createProviderShareSessionStarterCore,
  type ProviderShareSessionStarterDeps,
  type ShareSessionDiagnostic,
  type ShareSessionOutboundPort,
  type ShareSessionRow,
  type ShareSessionTarget,
} from '../agent/wave4/providerShareSessionStarterCore.js';

export const HOST_SHARE_SESSION_STARTER_NOTES = {
  dormant: 'Host 共享对话启动器休眠装配：零生产导入者，不注册通道，不修改 main.ts、runtime.ts 与任何开关。',
  entry: '沿用 startDeviceAgentSession 入口与 startRemoteAgentSession 流程，可被分组 guardStarter 外包；非 share:<id> 原样转交既有同账号设备启动器，未注入分享出站时 share:<id> 直接拒绝不回退。',
  memberKey: '统一使用 providerGroupMemberKey(deviceId, providerId)；有分组绑定时必须与绑定 memberKey 一致，不一致直接拒绝，不猜也不回退。',
  safety: '共享对话禁用本机凭据收集（skipCredentials: true）、关闭 nativeHistoryBackup、不传 runtimeSelectionDeviceId，并要求凭据确认；在属主另派的电脑上固定 groupAssigned: true，在属主那台上只有本机分组已经选定成员时才带，否则由属主自己的分组决定去处；未信任分享源不继承本机记忆，信任后仅对普通项目开放当前项目记忆（projectOnly）并硬隔离账号级与跨项目记忆。',
  renewal: '通过共享出站租借传输并接入池子占用态（member.occupiesSlot）：活跃期间续租，池子释放空闲连接或换成员后停止续租，下次发送重新核对同一执行电脑授权。',
} as const;

const SHARED_PROVIDER_CREDENTIAL_NOTICE =
  "This task uses a shared provider, so what the agent reads passes through the sharer's computer or another computer they arrange. "
  + 'This may involve credentials, so it needs your confirmation.';

export interface HostShareSessionStarterDeps {
  readonly deviceStarter: NonNullable<MakerDeps['startDeviceAgentSession']>;
  readonly shareOutbound?: (() => ShareSessionOutboundPort | null) | ShareSessionOutboundPort | null;
  writable(): boolean;
  ownerScope?(): string | null;
  held?(): boolean;
  holdGeneration?(): number;
  readonly changes?: readonly ((listener: () => void) => () => void)[];
  readSession(sessionId: string): ShareSessionRow | null;
  readProviderGroupBinding: StartRemoteAgentDeps['readProviderGroupBinding'];
  rgPath(): string;
  codexPath?: () => string | undefined;
  readonly mcpProviders: McpProvider[];
  prepareMcpBridge(
    providers: McpProvider[],
    context: PiExtraSpawnConfigContext,
  ): Promise<PiExtraSpawnConfig | null>;
  makerMemory?: () => MakerMemoryManager | undefined;
  canInheritProjectMemory?: (sessionId: string) => Promise<boolean>;
  skipCredentialConsent?: (shareId: string) => boolean;
  managedSkills?: AgentDeps['getManagedSkills'];
  disabledSkillPaths(): readonly string[] | Promise<readonly string[]>;
  ghostRoster?: AgentDeps['getGhostRosterPrompt'];
  readonly webFetch?: GuardedFetch;
  readonly credentialConsent?: StartRemoteAgentDeps['credentialConsent'];
  createPool?: ProviderShareSessionStarterDeps['createPool'];
  onDiagnostic?: (diagnostic: ShareSessionDiagnostic) => void;
}

export type { ShareSessionDiagnostic, ShareSessionOutboundPort, ShareSessionRow, ShareSessionTarget };

export function createHostShareSessionStarter(deps: HostShareSessionStarterDeps) {
  const log = createLogger('host-share-remote-agent');
  const { attachmentPreservation, attachmentStorageRoots } = createAttachmentRecoveryService({
    getUserDataDir,
    media: { ...hostBlobStore, ...hostMediaIngest, ...hostMediaJournal },
  });
  const resolveCodexPath = () => {
    try { return deps.codexPath?.(); }
    catch { return undefined; }
  };
  const collect = { skipCredentials: true as const };

  return createProviderShareSessionStarterCore({
    deviceStarter: deps.deviceStarter,
    ...(deps.shareOutbound !== undefined ? { shareOutbound: deps.shareOutbound } : {}),
    writable: deps.writable,
    ...(deps.ownerScope ? { ownerScope: deps.ownerScope } : {}),
    ...(deps.held ? { held: deps.held } : {}),
    ...(deps.holdGeneration ? { holdGeneration: deps.holdGeneration } : {}),
    ...(deps.changes ? { changes: deps.changes } : {}),
    readSession: deps.readSession,
    readProviderGroupBinding: deps.readProviderGroupBinding,
    codexPath: resolveCodexPath,
    ...(deps.createPool ? { createPool: deps.createPool } : {}),
    ...(deps.onDiagnostic ? { onDiagnostic: deps.onDiagnostic } : {}),
    log,
    async startRemoteSession({
      shareId,
      agentKind,
      options,
      transport,
      pool,
      startupSignal,
      assertStartupCurrent,
      reconnectAuthorization,
      canRecoverAuthorization,
    }) {
      const {
        makerMemoryScopeKey: _makerMemoryScopeKey,
        makerMemoryIndexSnapshot: _makerMemoryIndexSnapshot,
        makerMemoryProjectDir: _makerMemoryProjectDir,
        makerMemorySwitchOwned: _makerMemorySwitchOwned,
        ...safeOptions
      } = options;
      const sharedTrusted = () => deps.skipCredentialConsent
        ? deps.skipCredentialConsent(shareId) === true
        : deps.credentialConsent?.skip?.() === true;
      let inheritsProjectMemory = false;
      const requireMemoryCurrent = () => {
        assertStartupCurrent();
        if (inheritsProjectMemory && (deps.makerMemory?.()?.isEnabled() !== true || !sharedTrusted())) {
          throw new Error('[REMOTE_AGENT_UNAVAILABLE] Project memory access changed during startup');
        }
      };
      const opts: StartSessionOptions = {
        ...safeOptions,
        makerMemoryEnabled: false,
      };
      if (
        options.makerMemoryEnabled !== false
        && options.sessionId
        && sharedTrusted()
        && !options.botRuntimeProfile
        && !options.makerMemorySwitchOwned
        && !options.makerMemoryScopeKey
        && !options.reviewMode
        && !options.readOnlyTools
        && !options.remoteHostId
        && options.workspaceKind !== 'dialogue'
        && deps.makerMemory?.()?.isEnabled() === true
      ) {
        const eligible = await options.isNewMakerTask?.() === true
          || await deps.canInheritProjectMemory?.(options.sessionId) === true;
        inheritsProjectMemory = eligible;
        opts.makerMemoryEnabled = eligible;
        requireMemoryCurrent();
        if (inheritsProjectMemory && opts.projectDir && !workingDirEquals(opts.workingDir, opts.projectDir)) {
          const [workScope, projectScope] = await Promise.all([
            resolveMemoryScopeKey(opts.workingDir),
            resolveMemoryScopeKey(opts.projectDir),
          ]);
          requireMemoryCurrent();
          inheritsProjectMemory = workingDirEquals(workScope, projectScope);
          opts.makerMemoryEnabled = inheritsProjectMemory;
          if (inheritsProjectMemory) opts.makerMemoryScopeKey = workScope;
        }
      }
      if (opts.makerMemoryEnabled === true && deps.makerMemory) {
        await prepareRemoteMemorySnapshot(
          opts,
          deps.makerMemory,
          requireMemoryCurrent,
          log,
          { projectOnly: true },
        );
      }
      opts.ghostRosterSnapshot ??= deps.ghostRoster?.({ workingDir: opts.workingDir }) ?? '';
      const groupAssigned = !transport.runsOnOwner || isHostGroupAssigned(deps.readProviderGroupBinding?.(transport.sessionId));
      return startRemoteAgentSession(agentKind, opts, {
        readProviderGroupBinding: deps.readProviderGroupBinding,
        ...(groupAssigned ? { groupAssigned: true } : {}),
        nativeHistoryBackup: false,
        sendDiagnosticHop: transport.runsOnOwner ? 'local-to-host' : 'local-to-executor',
        startupSignal,
        assertStartupCurrent: requireMemoryCurrent,
        reconnectAuthorization,
        canRecoverAuthorization,
        attachmentPreservation: sessionId => attachmentPreservation(sessionId, requireMemoryCurrent),
        attachmentStorageRoots,
        invoke: transport.invoke,
        poller: transport.poller,
        pool,
        rgPath: deps.rgPath(),
        codexPath: resolveCodexPath,
        fetchMcp: (url, init) => hostOutbound.outboundFetch(url, init),
        ...(deps.webFetch ? { webFetch: deps.webFetch } : {}),
        credentialConsent: deps.credentialConsent ?? {
          description: SHARED_PROVIDER_CREDENTIAL_NOTICE,
          ...(deps.skipCredentialConsent ? { skip: sharedTrusted } : {}),
        },
        prepareMcp: async ({ kind, opts: startOpts, vendorOptions }) => {
          const extra = await deps.prepareMcpBridge(deps.mcpProviders, {
            agentKind: kind,
            sessionId: startOpts.sessionId,
            sessionInstanceId: startOpts.sessionInstanceId,
            workingDir: startOpts.workingDir,
            ...(startOpts.makerMemoryScopeKey ? { memoryScopeKey: startOpts.makerMemoryScopeKey } : {}),
            memoryEnabled: startOpts.makerMemoryEnabled === true,
            memoryProjectOnly: true,
            isMemoryAccessAllowed: sharedTrusted,
            vendorOptions,
            mcpCallerKind: 'root',
            mcpCallerAttested: true,
          });
          return {
            servers: mcpTargets(extra),
            dispose: () => extra?.disposeSessionCtx?.(),
            closeSessionInstance: () => extra?.closeSessionInstance?.(),
          };
        },
        capture: ({ kind, opts: startOpts }) => {
          if (kind === 'codex' || !startOpts.sessionId) return undefined;
          const capture = { sessionId: startOpts.sessionId, provider: kind, cwd: startOpts.workingDir };
          return {
            beforeWrite: targetPath => captureKnownFileBefore({ ...capture, targetPath }),
            noteOpaqueWrite: () => noteOpaqueTurnChange(capture),
          };
        },
        collectProjectFiles: workingDir => collectProjectInstructionFiles(workingDir, { ...collect, kind: agentKind }),
        ...(agentKind === 'codex'
          ? { collectAncestorMarkers }
          : { collectAncestorFiles: workingDir => collectAncestorInstructionFiles(workingDir, collect) }),
        collectImports: imports => collectInstructionImports(imports, collect),
        collectPersonal: async (kind, projectFiles, agent) => {
          const disabledSkillPaths = await deps.disabledSkillPaths();
          const managedSkills = resolveAllowedManagedSkills(await deps.managedSkills?.() ?? [], undefined, disabledSkillPaths)
            .flatMap(skill => skill.path ? [{ command: skill.claudeCommandName, dir: path.dirname(skill.path) }] : []);
          return collectPersonalConfig(kind, projectFiles, {
            ...collect,
            disabledSkillPaths,
            managedSkills,
            ...(agent?.managedSkillDigests ? { agentDigests: agent.managedSkillDigests } : {}),
          });
        },
        isGitRepo,
        mapEvent: remoteAgentEventMapper,
        newId: randomUUID,
        log,
      });
    },
  });
}
