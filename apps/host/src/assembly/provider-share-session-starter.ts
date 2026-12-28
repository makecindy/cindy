import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  resolveAllowedManagedSkills,
  type AgentDeps,
  type MakerDeps,
  type McpProvider,
  type PiExtraSpawnConfig,
  type PiExtraSpawnConfigContext,
  type StartSessionOptions,
} from '@cindy/maker-core';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { createAttachmentRecoveryService } from '../../../desktop/src/main/maker-host/oversizedAttachmentRecoveryCore.js';
import type { GuardedFetch } from '../../../desktop/src/main/remote-agent/executor/webFetch.js';
import { remoteAgentEventMapper } from '../../../desktop/src/main/remote-agent/controller/eventMap.js';
import { isGitRepo, mcpTargets } from '../../../desktop/src/main/remote-agent/controller/localEnvironment.js';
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
import { hostBlobStore, hostMediaIngest, hostMediaJournal } from '../media-store.js';
import { hostOutbound } from '../outbound.mjs';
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
  safety: '共享对话禁用本机凭据收集（skipCredentials: true）、关闭 nativeHistoryBackup、不传 runtimeSelectionDeviceId、不自动继承本机项目记忆，并固定 groupAssigned: true 与凭据确认。',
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
  codexPath?: string | (() => string | undefined);
  readonly mcpProviders: McpProvider[];
  prepareMcpBridge(
    providers: McpProvider[],
    context: PiExtraSpawnConfigContext,
  ): Promise<PiExtraSpawnConfig | null>;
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
  const resolveCodexPath = () => (typeof deps.codexPath === 'function' ? deps.codexPath() : deps.codexPath);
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
      const opts: StartSessionOptions = {
        ...safeOptions,
        makerMemoryEnabled: false,
      };
      opts.ghostRosterSnapshot ??= deps.ghostRoster?.({ workingDir: opts.workingDir }) ?? '';
      return startRemoteAgentSession(agentKind, opts, {
        readProviderGroupBinding: deps.readProviderGroupBinding,
        groupAssigned: true,
        nativeHistoryBackup: false,
        sendDiagnosticHop: 'local-to-executor',
        startupSignal,
        assertStartupCurrent,
        reconnectAuthorization,
        canRecoverAuthorization,
        attachmentPreservation: sessionId => attachmentPreservation(sessionId, assertStartupCurrent),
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
        },
        prepareMcp: async ({ kind, opts: startOpts, vendorOptions }) => {
          const extra = await deps.prepareMcpBridge(deps.mcpProviders, {
            agentKind: kind,
            sessionId: startOpts.sessionId,
            sessionInstanceId: startOpts.sessionInstanceId,
            workingDir: startOpts.workingDir,
            memoryEnabled: false,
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
