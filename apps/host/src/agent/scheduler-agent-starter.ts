import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  resolveAllowedManagedSkills,
  type AgentDeps, type MakerDeps, type MakerMemoryManager, type McpProvider, type PiExtraSpawnConfigContext,
  type PiExtraSpawnConfig,
} from '@cindy/maker-core';
import { RemoteConnectionPool } from '../../../desktop/src/main/remote-agent/controller/connectionPool.js';
import { ControllerPersonalFileCache } from '../../../desktop/src/main/remote-agent/controller/personalFileCache.js';
import { remoteAgentEventMapper } from '../../../desktop/src/main/remote-agent/controller/eventMap.js';
import { isGitRepo, mcpTargets, prepareRemoteMemorySnapshot } from '../../../desktop/src/main/remote-agent/controller/localEnvironment.js';
import {
  collectAncestorInstructionFiles, collectAncestorMarkers, collectInstructionImports,
  collectPersonalConfig, collectProjectInstructionFiles,
} from '../../../desktop/src/main/remote-agent/controller/projectFiles.js';
import { RemoteAgentPoller, RemoteAgentRunClient, remoteAgentInvoker } from '../../../desktop/src/main/remote-agent/controller/runClient.js';
import { startRemoteAgentSession, type StartRemoteAgentDeps } from '../../../desktop/src/main/remote-agent/controller/startRemote.js';
import { createAttachmentRecoveryService } from '../../../desktop/src/main/maker-host/oversizedAttachmentRecoveryCore.js';
import { captureKnownFileBefore, noteOpaqueTurnChange } from '../../../desktop/src/main/turn-change-set/store.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { getUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { createHostDeviceLink } from '../device-link.js';
import { hostBlobStore, hostMediaIngest, hostMediaJournal } from '../media-store.js';
import { hostOutbound } from '../outbound.mjs';

type Link = Pick<ReturnType<typeof createHostDeviceLink>, 'captureRemoteAgentAccess' | 'invokeRemoteAgent'>;

export function createHostScheduleAgentStarter(deps: {
  link(): Link | null;
  readProviderGroupBinding: StartRemoteAgentDeps['readProviderGroupBinding'];
  isGroupAssigned?(sessionId: string): boolean;
  rgPath(): string;
  codexPath?: () => string | undefined;
  mcpProviders: McpProvider[];
  prepareMcpBridge(providers: McpProvider[],
    context: PiExtraSpawnConfigContext): Promise<PiExtraSpawnConfig | null>;
  makerMemory?: MakerMemoryManager;
  managedSkills?: AgentDeps['getManagedSkills'];
  disabledSkillPaths(): readonly string[] | Promise<readonly string[]>;
  ghostRoster?: AgentDeps['getGhostRosterPrompt'];
}): NonNullable<MakerDeps['startDeviceAgentSession']> {
  const log = createLogger('host-remote-agent');
  const { attachmentPreservation, attachmentStorageRoots } = createAttachmentRecoveryService({
    getUserDataDir,
    media: { ...hostBlobStore, ...hostMediaIngest, ...hostMediaJournal },
  });
  const peers = new Map<string, ReturnType<typeof connect>>();
  function connect(deviceId: string, link: Link) {
    const assertAccess = link.captureRemoteAgentAccess(deviceId);
    const invoke = remoteAgentInvoker(deviceId, (peer, channel, args, options) => {
      const beforeDispatch = () => {
        assertAccess();
        options?.beforeDispatch?.();
      };
      return link.invokeRemoteAgent(peer, channel, args, { beforeDispatch, cancelBeforeWrite: options?.cancelBeforeWrite });
    });
    const poller = new RemoteAgentPoller(invoke, log);
    const pool = new RemoteConnectionPool({ log, readCaps: () => RemoteAgentRunClient.caps(invoke) });
    const personalFileCache = new ControllerPersonalFileCache();
    return { link, assertAccess, poller, pool, personalFileCache };
  }

  return async ({ deviceId, agentKind, options }) => {
    const link = deps.link();
    if (!link) throw new Error('[REMOTE_AGENT_UNAVAILABLE] The Host Device Link is unavailable.');
    if (agentKind === 'acp') throw new Error('[REMOTE_AGENT_UNSUPPORTED] Scheduled plugin engines are unavailable.');
    const resolveCodexPath = () => {
      try { return deps.codexPath?.(); }
      catch { return undefined; }
    };
    if (agentKind === 'codex' && !resolveCodexPath()) {
      throw new Error('[REMOTE_AGENT_UNSUPPORTED] The Host Codex workspace executor is unavailable.');
    }
    let peer = peers.get(deviceId);
    if (peer?.link === link) {
      try { peer.assertAccess(); } catch { peer = undefined; }
    }
    if (!peer || peer.link !== link) {
      peer = connect(deviceId, link);
      peers.set(deviceId, peer);
    }
    const { assertAccess, poller, pool, personalFileCache } = peer;
    const opts = { ...options, makerMemoryEnabled: options.makerMemoryEnabled ?? deps.makerMemory?.isEnabled() ?? false };
    await prepareRemoteMemorySnapshot(opts, () => deps.makerMemory, assertAccess, log);
    assertAccess();
    opts.ghostRosterSnapshot ??= deps.ghostRoster?.({ workingDir: opts.workingDir }) ?? '';
    const groupAssigned = !!opts.sessionId && deps.isGroupAssigned?.(opts.sessionId) === true;
    return startRemoteAgentSession(agentKind, opts, {
      runtimeSelectionDeviceId: deviceId,
      readProviderGroupBinding: deps.readProviderGroupBinding,
      ...(groupAssigned ? { groupAssigned: true } : {}),
      startupSignal: options.startupSignal,
      assertStartupCurrent: assertAccess,
      attachmentPreservation: sessionId => attachmentPreservation(sessionId, assertAccess),
      attachmentStorageRoots,
      invoke: poller.invoke,
      poller,
      pool,
      personalFileCache,
      rgPath: deps.rgPath(),
      codexPath: resolveCodexPath,
      nativeHistoryBackup: true,
      fetchMcp: (url, init) => hostOutbound.outboundFetch(url, init),
      prepareMcp: async ({ kind, opts: startOpts, vendorOptions }) => {
        const extra = await deps.prepareMcpBridge(deps.mcpProviders, {
          agentKind: kind,
          sessionId: startOpts.sessionId,
          sessionInstanceId: startOpts.sessionInstanceId,
          workingDir: startOpts.workingDir,
          memoryScopeKey: startOpts.makerMemoryScopeKey,
          memoryEnabled: startOpts.makerMemoryEnabled === true,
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
      collectProjectFiles: collectProjectInstructionFiles,
      ...(agentKind === 'codex' ? { collectAncestorMarkers } : { collectAncestorFiles: collectAncestorInstructionFiles }),
      collectImports: collectInstructionImports,
      collectPersonal: async (kind, projectFiles, agent) => {
        const disabledSkillPaths = await deps.disabledSkillPaths();
        const managedSkills = resolveAllowedManagedSkills(await deps.managedSkills?.() ?? [], undefined, disabledSkillPaths)
          .flatMap(skill => skill.path ? [{ command: skill.claudeCommandName, dir: path.dirname(skill.path) }] : []);
        return collectPersonalConfig(kind, projectFiles, {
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
  };
}
