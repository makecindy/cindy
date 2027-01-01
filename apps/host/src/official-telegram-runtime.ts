import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { getActiveDataOwnerPushStamp } from '../../desktop/src/main/appSessionState.js';
import { RECENT_WORKDIRS_CHANGED_CHANNEL } from './agent/session-move.js';
import { listHookAgentModels } from '../../desktop/src/main/hook-control/agentModels.js';
import { createHookBindingStore } from '../../desktop/src/main/hook-control/bindings.js';
import { createHookDispatcher, type HookDispatcherDeps } from '../../desktop/src/main/hook-control/dispatcher.js';
import { collectOfficialGroupHistoryImages } from '../../desktop/src/main/hook-control/groupHistoryImages.js';
import { registerGroupImageReader } from '../../desktop/src/main/hook-control/groupImageBridge.js';
import { readImProjectCatalog, withoutRemovedProjects } from '../../desktop/src/main/hook-control/projectCatalogCore.js';
import { createProjectWorkspaceSync, type ProjectWorkspaceSync } from '../../desktop/src/main/hook-control/projectWorkspaceSync.js';
import { lookupWorkspaces } from '../../desktop/src/main/hook-control/projectWorkspaces.js';
import type { HookConnectionConfig, SlackHookConfigState } from '../../desktop/src/main/hook-control/store.js';
import { buildOfficialBotCommandMenus } from '../../desktop/src/main/im/shared/botCommands.js';
import { imAttachmentsRoot } from '../../desktop/src/main/im/shared/inboundFileStaging.js';
import { buildGroupContextPrefix } from '../../desktop/src/main/hook-control/groupWindow.js';
import { resolveHookInteraction } from '../../desktop/src/main/hook-control/interactions.js';
import { listRecentHookSessions } from '../../desktop/src/main/hook-control/recentSessions.js';
import { createHookRequestLedger } from '../../desktop/src/main/hook-control/requestLedger.js';
import { getSharedProjectPref } from '../../desktop/src/main/hook-control/sharedProjectPrefs.js';
import {
  createMakerHookSessionRunner, type HookSessionRunnerPorts,
} from '../../desktop/src/main/hook-control/session-runner.js';
import { createHookMediaStoreWith } from '../../desktop/src/main/cindy-media/hookOutboxCore.js';
import { createIntegrationCache } from '../../desktop/src/main/cindy-media/integrationCacheCore.js';
import { resolveGroupHistoryImageFile } from '../../desktop/src/main/im/shared/groupHistoryImages.js';
import { createTaskImageDelivery } from '../../desktop/src/main/cindy-media/taskImageDeliveryCore.js';
import {
  dialogueWorkspaceRootDir, dialogueWorkspaceRoots, ensureDialogueWorkspaceDir,
} from '../../desktop/src/main/localDb/dialogueWorkspace.js';
import type { CurrentDbClientSnapshot } from '../../desktop/src/main/localDb/client/current.js';
import { registrationGeneration, upsertRecentWorkdir } from '../../desktop/src/main/localDb/ipc/recentWorkdirsCore.js';
import { validateExistingLocalProjectDirectory, validateLocalProjectDirectory } from '../../desktop/src/main/projectDirectoryRoot.js';
import { projectKeyComparisonKey } from '../../desktop/src/shared/projectKeys.js';
import { sessions } from '../../desktop/src/main/localDb/schema.js';
import { createMainI18n } from '../../desktop/src/main/i18n.js';
import { createLogger } from '../../desktop/src/main/logger.js';
import { beginHeadlessGhostSetupTurn } from '../../desktop/src/main/mcp-integrations/ghostSetupInteractionSurface.js';
import { getForSession, listAll, revParseCommit } from '../../desktop/src/main/worktree/WorktreeManager.js';
import { hostHandoffSourceResolvers } from './agent/handoff-source-resolvers.js';
import { prepareHandoffWorktree } from '../../desktop/src/main/maker-ipc/handoffWorktree.js';
import type { HostWorktreeLifecycle } from './agent/worktree-lifecycle.js';
import { BRAND_NAME } from '@cindy/maker-shared/branding';
import { throwIpcError } from '../../desktop/src/main/utils/ipcValidate.js';
import { assertTaskNotBusyForArchive } from '../../desktop/src/main/localDb/archiveBusyGuard.js';
import type { createInputQueue } from './agent/input-queue.mjs';
import { hostBlobStore, hostMediaIngest, hostMediaJournal } from './media-store.js';
import type { createHostMessageStore } from './message-store.js';
import { createHostOfficialTelegramConnection } from './official-telegram-connection.js';
import { createHostImProjectPorts, installHostImProjectPorts } from './agent/imProjectPortsCore.js';
import { HOST_OFFICIAL_COMPANION_PROVIDERS } from './feishu-companion-routes.js';

interface OfficialTelegramRuntimePorts extends Omit<Parameters<typeof createHostOfficialTelegramConnection>[0],
  'assemble' | 'listAgentModels'> {
  owner: CurrentDbClientSnapshot;
  resolveCompanionTarget?: HookDispatcherDeps['resolveCompanionTarget'];
  input: ReturnType<typeof createInputQueue>;
  createDraft: HookSessionRunnerPorts['createDraft'];
  createMessage: ReturnType<typeof createHostMessageStore>;
  worktree?(): HostWorktreeLifecycle;
  ensureImWorktreeReady?: HookSessionRunnerPorts['ensureImWorktreeReady'];
  touchUserSendInDb: HookSessionRunnerPorts['touchUserSendInDb'];
  emitSessionCreated: HookSessionRunnerPorts['emitSessionCreated'];
  isBusyForArchive(id: string): boolean;
  publish(event: Record<string, unknown>): void;
  readHiddenProjects(): readonly string[];
  subscribeProjectsChanged?(notify: () => void): () => void;
  listProviders: Parameters<typeof createHostImProjectPorts>[0]['listProviders'];
}

export function hostOfficialHookConnection(
  id: string, config: SlackHookConfigState,
  urls: Pick<OfficialTelegramRuntimePorts, 'getTelegramUrl' | 'getSlackUrl' | 'getXUrl' | 'getFeishuUrl' | 'getDiscordUrl' | 'getWecomUrl' | 'getDingtalkUrl' | 'getTaptapUrl'>,
): HookConnectionConfig | null {
  let channel: { name: string; url: string; enabled: boolean };
  if (id.endsWith(':discord')) {
    channel = { name: 'Discord', url: urls.getDiscordUrl?.() ?? '', enabled: config.discordEnabled };
  } else if (id.endsWith(':wecom')) {
    channel = { name: 'WeCom', url: urls.getWecomUrl?.() ?? '', enabled: config.wecomEnabled };
  } else if (id.endsWith(':dingtalk')) {
    channel = { name: 'DingTalk', url: urls.getDingtalkUrl?.() ?? '', enabled: config.dingtalkEnabled };
  } else if (id.endsWith(':taptap')) {
    channel = { name: 'TapTap', url: urls.getTaptapUrl?.() ?? '', enabled: config.taptapEnabled };
  } else if (id.endsWith(':feishu')) {
    channel = { name: 'Feishu', url: urls.getFeishuUrl?.() ?? '', enabled: config.feishuEnabled };
  } else if (id.endsWith(':telegram')) {
    channel = { name: 'Telegram', url: urls.getTelegramUrl(), enabled: config.telegramEnabled };
  } else if (id.endsWith(':slack')) {
    channel = { name: 'Slack', url: urls.getSlackUrl?.() ?? '', enabled: config.enabled };
  } else if (id.endsWith(':x')) {
    channel = { name: 'X', url: urls.getXUrl?.() ?? '', enabled: config.xEnabled };
  } else {
    return null;
  }
  const companion = HOST_OFFICIAL_COMPANION_PROVIDERS.find(provider => id.endsWith(`:${provider}`));
  return {
    id, ...channel, name: `${BRAND_NAME} ${channel.name}`,
    ...(companion ? { companionBotId: config.companionBotIds?.[companion] ?? null } : {}),
    workspaces: lookupWorkspaces(config.workspaces, config.retiredWorkspaces ?? {}),
    retiredWorkspaceNames: Object.keys(config.retiredWorkspaces ?? {}).filter(
      name => !Object.hasOwn(config.workspaces, name),
    ),
    removedProjectRoots: Object.values(config.removedProjects ?? {}),
    createdAt: 0,
  };
}

export function createHostOfficialTelegramRuntime(ports: OfficialTelegramRuntimePorts) {
  const admission = ports.admission;
  const localLog = createLogger('host:official-hook-dispatch');
  const log = { info() {}, warn() { localLog.warn('Official hook dispatch operation failed'); } };
  const assertCurrent = () => {
    if (!ports.isCurrent()) throwIpcError('NOT_FOUND', 'Account changed');
    ports.assertWritable();
  };
  const i18n = createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]);
  const cache = createIntegrationCache({ blobStore: hostBlobStore, ingestMedia: hostMediaIngest.ingestMedia });
  const delivery = createTaskImageDelivery({ ...hostMediaJournal, ingestMedia: hostMediaIngest.ingestMedia });
  const attachmentRoot = path.join(imAttachmentsRoot(), 'telegram-official', 'sessions');
  const writeTaskColumns = async (id: string, patch: Partial<typeof sessions.$inferInsert>) => {
    assertCurrent();
    await ports.owner.client.drizzle.update(sessions).set(patch).where(eq(sessions.id, id));
  };
  const unsupportedRemote = async (): Promise<never> => {
    throwIpcError('UNSUPPORTED_CAPABILITY', 'Remote execution is unavailable');
  };
  let migrationStart: ReturnType<typeof registrationGeneration> | undefined = registrationGeneration(ports.owner.client);
  let projectSync: ProjectWorkspaceSync | undefined;
  let initialProjectsSynced = false;
  let runtimeClosed = false;
  let projectSyncPaused = false;
  let started = false;
  let projectPorts: ReturnType<typeof createHostImProjectPorts> | undefined;
  let uninstallProjectPorts: (() => void) | undefined;
  let releaseGroupImages: (() => void) | undefined;
  const syncProjectPorts = () => {
    uninstallProjectPorts?.();
    uninstallProjectPorts = projectPorts && started && !runtimeClosed && !projectSyncPaused
      ? installHostImProjectPorts(projectPorts) : undefined;
  };
  const projectPortsCurrent = () => {
    if (runtimeClosed || projectSyncPaused || !started) throwIpcError('PRECONDITION_FAILED', 'Official IM runtime paused');
    assertCurrent();
  };
  const routePorts = {
    readImRemoteAutomaticDefaults: unsupportedRemote,
    readImRemotePermissionModes: unsupportedRemote,
    readImRemoteProviderRoute: unsupportedRemote,
  };
  let closing: Promise<void> | null = null;
  const activeProjectSyncs = new Set<Promise<void>>();
  const trackProjectSync = <T>(op: Promise<T>): Promise<T> => {
    const settled = op.then(() => undefined, () => undefined);
    activeProjectSyncs.add(settled);
    void settled.finally(() => activeProjectSyncs.delete(settled));
    return op;
  };
  const connection: ReturnType<typeof createHostOfficialTelegramConnection> = createHostOfficialTelegramConnection({
    ...ports,
    async getAuthToken() {
      if (!initialProjectsSynced && !runtimeClosed && !projectSyncPaused) {
        if (projectSync) await trackProjectSync(projectSync.run());
        initialProjectsSynced = ports.isCurrent();
      }
      return ports.getAuthToken();
    },
    listAgentModels: listHookAgentModels,
    assemble: store => {
      const activeStore = () => {
        if (runtimeClosed || projectSyncPaused) return null;
        try {
          assertCurrent();
          return store;
        } catch { return null; }
      };
      const currentStore = () => {
        const active = activeStore();
        if (!active) return null;
        const config = active.get();
        return config.enabled || config.xEnabled || config.telegramEnabled || config.feishuEnabled || config.discordEnabled || config.wecomEnabled ||
          config.dingtalkEnabled || config.taptapEnabled ? active : null;
      };
      const workspaceSync = createProjectWorkspaceSync({
        getStore: activeStore,
        loadCatalog: () => trackProjectSync(readImProjectCatalog(ports.readHiddenProjects)),
        async registerDirectory(directory) {
          const lexical = validateLocalProjectDirectory(directory);
          if (!lexical.ok) return;
          const catalog = await trackProjectSync(readImProjectCatalog(ports.readHiddenProjects));
          if (!catalog || !catalog.isCurrent() || !activeStore()) {
            throwIpcError('NOT_FOUND', 'Account changed');
          }
          if (catalog.isRemoved(lexical.workingDir)) return;
          const keyOf = (dir: string) => projectKeyComparisonKey(`local:${dir}`, process.platform) ?? dir;
          const key = keyOf(lexical.workingDir);
          const removedSinceStart = () => {
            let generation = migrationStart;
            while (generation?.removal) {
              if (keyOf(generation.removal.path) === key) return true;
              generation = generation.removal.next;
            }
            return false;
          };
          if (removedSinceStart()) return;
          if (catalog.projects.some(project => keyOf(project.path) === key)) return;
          try {
            const physical = await validateExistingLocalProjectDirectory(lexical.workingDir);
            if (!physical.ok) return;
          } catch (error) {
            const code = (error as NodeJS.ErrnoException)?.code;
            if (typeof code !== 'string') throw error;
            localLog.warn('Skipping directory check during legacy IM project registration', { code });
          }
          const check = () => {
            admission?.assertCurrent();
            if (removedSinceStart()) throwIpcError('NOT_FOUND', 'Project removed');
            if (!catalog.isCurrent() || !activeStore()) throwIpcError('NOT_FOUND', 'Account changed');
          };
          if (removedSinceStart()) return;
          check();
          const ownerStamp = getActiveDataOwnerPushStamp();
          if (!await upsertRecentWorkdir(lexical.workingDir, Date.now(), process.platform, ports.owner.client, check)) {
            throw new Error('Could not register the configured IM project');
          }
          if (catalog.isCurrent() && ports.isCurrent()) {
            ports.publish({ type: 'plugin_push', channel: RECENT_WORKDIRS_CHANGED_CHANNEL, ownerStamp, payload: {} });
          }
        },
        onSynced: result => {
          migrationStart = undefined;
          if (!activeStore()) return;
          connection.projectsChanged(result, { notify: Boolean(currentStore()) });
        },
        log,
      });
      projectSync = workspaceSync;
      const ownerScope = `${ports.owner.userId}:${ports.owner.clientEpoch}`;
      const mediaStore = createHookMediaStoreWith({
        ...hostBlobStore, ...hostMediaJournal, ingestMedia: hostMediaIngest.ingestMedia,
        owner: ownerScope, activeOwnerScopeKey: () => { assertCurrent(); return ownerScope; },
      });
      projectPorts = createHostImProjectPorts({
        workspaces: () => store.get().workspaces,
        removedProjects: () => store.get().removedProjects ?? {},
        syncWorkspaces: () => trackProjectSync(workspaceSync.run()),
        async loadCatalog() {
          const catalog = await readImProjectCatalog(ports.readHiddenProjects);
          return catalog && withoutRemovedProjects(catalog, store.get().removedProjects ?? {});
        },
        routePorts,
        listProviders: allowSideEffects => ports.listProviders(allowSideEffects),
        isCurrent: () => { try { projectPortsCurrent(); return true; } catch { return false; } },
        assertCurrent: projectPortsCurrent,
        log,
      });
      syncProjectPorts();
      return {
        syncProjectWorkspaces: () => trackProjectSync(workspaceSync.run()),
        listRecentSessions: () => { assertCurrent(); const { workspaces, removedProjects } = store.get(); return listRecentHookSessions(workspaces, removedProjects); },
        dispatcher: createHookDispatcher({
          resolveCompanionTarget: ports.resolveCompanionTarget,
          getConnection: id => ports.isCurrent() ? hostOfficialHookConnection(id, store.get(), ports) : null,
          bindings: createHookBindingStore({ filePath: path.join(ports.ownerRoot, 'hook-bindings.json'), log }),
          terminalLedger: createHookRequestLedger({ filePath: path.join(ports.ownerRoot, 'hook-request-ledger.json'), releaseMedia: mediaStore.release, log }),
          mediaStore,
          onDemandWorktree: true,
          isDirectWorkspace: (alias) => (ports.isCurrent() ? getSharedProjectPref(alias).worktreeMode === 'direct' : false),
          runner: createMakerHookSessionRunner({
            ensureImWorktreeReady: ports.ensureImWorktreeReady,
            updateQueuedWorkingDir: (id, directory) => ports.input.updateQueuedWorkingDir(id, directory),
            log, assertCurrent,
            attachmentRoot: () => attachmentRoot,
            async prepareNewSession(options) {
              assertCurrent();
              const id = options.id;
              if (!id) throwIpcError('INVALID_PARAMS', 'Task id is required');
              const [row] = await ports.owner.client.drizzle.select({ id: sessions.id }).from(sessions)
                .where(eq(sessions.id, id)).limit(1);
              assertCurrent();
              if (!row) await ports.createDraft({
                id, agentKind: options.agentKind, workDir: options.workingDir,
                title: options.title ?? 'New task', model: options.model,
                workspaceKind: options.workspaceKind, projectDir: options.projectDir,
                effort: options.effort, fastMode: options.fastMode,
                permissionMode: options.permissionMode, providerId: options.providerId,
              });
            },
            createDraft: draft => { assertCurrent(); return ports.createDraft(draft); },
            createMessage: (id, body) => {
              assertCurrent();
              return ports.createMessage(id, body, { beforePublish: async () => assertCurrent(), shouldBroadcast: ports.isCurrent });
            },
            touchUserSendInDb: (...args) => { assertCurrent(); return ports.touchUserSendInDb(...args); },
            setSessionProviderIdInDb: (id, providerId) => writeTaskColumns(id, { providerId }),
            setSessionSourceInDb: (id, source) => writeTaskColumns(id, { source }),
            setSessionImChannelInDb: (id, imChannel) => writeTaskColumns(id, { imChannel }),
            setWorktreePathInDb: (id, worktreePath) => writeTaskColumns(id, { worktreePath }),
            emitSessionCreated: id => { assertCurrent(); ports.emitSessionCreated(id); },
            getWorktree: getForSession,
            async removeWorktree(id) {
              assertCurrent();
              const entry = getForSession(id);
              if (entry) await ports.worktree?.().discardPrecreatedWorktree(id, entry.path, {
                canRemove: async () => { assertCurrent(); return true; },
              });
            },
            beginHeadlessGhostSetupTurn,
            ...routePorts,
            resolveCindyMediaUrl: hostBlobStore.resolveSafe,
            ingestMedia: (...args) => { assertCurrent(); return hostMediaIngest.ingestMedia(...args); },
            isCindyMediaMime: hostMediaIngest.supportedMime,
            materializeTaskImageTextResult: (...args) => { assertCurrent(); return delivery.materializeTaskImageTextResult(...args); },
            locale: i18n.getResolvedMainLocale,
            translate: i18n.t,
          }),
          async prepareWorktree(workingDir, options) {
            assertCurrent();
            const worktree = ports.worktree?.();
            if (!worktree) return { ok: false, message: 'Worktree support is unavailable' };
            const generation = ports.input.profileHoldGeneration();
            const assertWriteAllowed = () => {
              assertCurrent();
              if (generation !== ports.input.profileHoldGeneration()) {
                throwIpcError('PRECONDITION_FAILED', 'Host profile ownership changed');
              }
            };
            const prepOptions =
              options?.signal || options?.onProgress
                ? {
                    ...(options.signal ? { signal: options.signal } : {}),
                    ...(options.onProgress ? { onProgress: options.onProgress } : {}),
                  }
                : undefined;
            const prepared = await prepareHandoffWorktree({
              getForSession, listAll, resolveCommit: revParseCommit, ...hostHandoffSourceResolvers,
              detectCwd: worktree.detect, listBranches: worktree.listBranches, suggestName: worktree.suggestName,
              createId: () => options?.sessionId ?? randomUUID(),
              createWorktree: (request, createOptions) =>
                worktree.createWorktree(request, { ...createOptions, awaitFullCheckout: true, deferDbSync: true, assertWriteAllowed }),
            }, undefined, workingDir, prepOptions);
            if (!prepared.ok) return { ok: false, message: prepared.message };
            return {
              ok: true, sessionId: prepared.sessionId, path: prepared.meta.path,
              async cleanup() {
                await worktree.discardPrecreatedWorktree(prepared.sessionId, prepared.meta.path, {
                  canRemove: async () => { assertWriteAllowed(); return true; },
                });
              },
            };
          },
          dialogue: {
            rootDir: dialogueWorkspaceRootDir, rootDirs: dialogueWorkspaceRoots,
            async allocateDir(id) { assertCurrent(); return ensureDialogueWorkspaceDir(id, Date.now()); },
          },
          buildContextPrefix: payload => {
            assertCurrent();
            return buildGroupContextPrefix(payload, true, {
              ownerName: connection.ownerDisplayName(payload.externalKey),
            });
          },
          collectGroupHistoryImages: (...args) => collectOfficialGroupHistoryImages({
            warn: log.warn,
            resolveGroupHistoryImageFile: request => resolveGroupHistoryImageFile({
              ...cache, resolveSafe: hostBlobStore.resolveSafe, readOfficialGroupImage: connection.readGroupImage,
            }, request),
          }, ...args),
          telegramCommandMenus: () => buildOfficialBotCommandMenus((key, locale) => i18n.t(key, locale)),
          resolveOwnerDisplayName: (_connectionId, externalKey) => connection.ownerDisplayName(externalKey),
          getLocale: i18n.getResolvedMainLocale,
          abortSession: async id => { await ports.input.stop(id, { keepQueue: true, pauseQueue: true }); },
          stopSessionExplicitly: async id => {
            assertCurrent();
            await ports.input.stop(id, { keepQueue: false, pauseQueue: true });
          },
          async archiveSessionRow(id) {
            assertCurrent();
            assertTaskNotBusyForArchive(id, ports.isBusyForArchive);
            await ports.owner.client.tx('sessions.setStatus', { sessionIds: [id], status: 'archived' });
            if (ports.isCurrent()) ports.publish({ type: 'session_changed', action: 'update', sessionId: id, patch: { status: 'archived' } });
          },
          resolveInteraction: resolveHookInteraction,
          accountInitiallyActive: false,
          log,
        }),
      };
    },
  });
  const unsubscribeProjects = ports.subscribeProjectsChanged?.(() => {
    if (!runtimeClosed && !projectSyncPaused) projectSync?.schedule();
  });
  return {
    ...connection,
    async setProjectRemoved(directory: string, removed: boolean, assertRequest?: () => void) {
      if (!projectSync) throwIpcError('PRECONDITION_FAILED', 'Official IM projects are not ready');
      await trackProjectSync(projectSync.setProjectRemoved(directory, removed, assertRequest));
    },
    start() {
      if (runtimeClosed) return;
      projectSyncPaused = false;
      started = true;
      connection.start();
      releaseGroupImages ??= registerGroupImageReader(connection.readGroupImage);
      syncProjectPorts();
    },
    async pause() {
      if (closing) return closing;
      projectSyncPaused = true;
      syncProjectPorts();
      const pendingSyncs = [...activeProjectSyncs];
      try {
        await connection.pause();
      } finally {
        await Promise.allSettled(pendingSyncs);
      }
    },
    close() {
      if (closing) return closing;
      runtimeClosed = true;
      projectSyncPaused = true;
      releaseGroupImages?.();
      syncProjectPorts();
      unsubscribeProjects?.();
      projectSync?.dispose();
      const pendingSyncs = [...activeProjectSyncs];
      closing = Promise.allSettled([connection.close(), ...pendingSyncs]).then(() => undefined);
      return closing;
    },
  };
}
