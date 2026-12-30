import { eq } from 'drizzle-orm';
import { prepareCompanionImportDeletion } from '../../../desktop/src/main/bot-import/companionImportCore.js';
import { readBotMemoryOwner } from '../../../desktop/src/main/maker-ipc/botMemoryOwnerCore.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { botProfiles } from '../../../desktop/src/main/localDb/schema.js';
import { createBotProfileWriter } from '../../../desktop/src/main/localDb/ipc/botProfileWriterCore.js';
import { createBotCanonicalSessionCore } from '../../../desktop/src/main/localDb/ipc/botCanonicalSessionCore.js';
import { reconcileBotProfileFolderCore } from '../../../desktop/src/main/localDb/ipc/botProfileFromFolderCore.js';
import { setBotProfileAvatarCore } from '../../../desktop/src/main/localDb/ipc/botAvatarProfileCore.js';
import { decodeBotAvatarImage, validateBotAvatarBuffer } from '../../../desktop/src/main/localDb/ipc/botAvatarBytes.js';
import { recordBlob } from '../../../desktop/src/main/cindy-media/ledger.js';
import { createBotMemoryService } from '../../../desktop/src/main/maker-ipc/botMemoryService.js';
import { createBotProjectNamer, prepareBotProjectWorkspace } from '../../../desktop/src/main/maker-ipc/botProjectMode.js';
import { listProjectAliases, upsertProjectAlias } from '../../../desktop/src/main/localDb/ipc/projectAliasesCore.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import type { BotDirectoryOwner } from '../../../desktop/src/main/localDb/ipc/botDirectoryCore.js';
import { emitProjectCatalogChanged } from '../../../desktop/src/main/projectCatalogEvents.js';
import { ensureBotWorkspaceDir } from '../../../desktop/src/main/maker-ipc/botProfileFolder.js';
import { ensureBotCanonicalSessionCore } from '../../../desktop/src/main/maker-ipc/botCanonicalSessionEnsureCore.js';
import { resolveBotCanonicalSession } from '../../../desktop/src/main/maker-ipc/botCanonicalSessionRegistry.js';
import { coordinateBotModelSelection } from '../../../desktop/src/main/maker-ipc/botModelSelectionCoordinator.js';
import { withSessionPermissionChange } from '../../../desktop/src/main/maker-ipc/sessionPermissionChange.js';
import { withBotPermissionChangeForBot } from '../../../desktop/src/main/maker-ipc/botPermissionDispatch.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createCompanionCloudHostCore, type CompanionCloudHostPorts } from '../../../desktop/src/main/companion-cloud/hostCore.js';
import { restoreCloudAvatar } from '../../../desktop/src/main/companion-cloud/avatarRestore.js';
import { readExplicitBotModelChain } from '../../../desktop/src/main/maker-host/bot-model-chain-settingsCore.js';
import type { BotModelRoute } from '../../../desktop/src/shared/botModelChain.js';
import type { BotGroupAttachment } from '../../../desktop/src/shared/botGroupChat.js';
import type { createHostMemoryManager } from './memory.ts';
import { hostBlobStore, hostChatAttachments } from '../media-store.js';
import type { HostCompanionHome } from './companion-entry.js';
import { createAvatarWarning, publishCompanionActorProfile, readCompanionActorProfile } from '../../../desktop/src/main/companion-cloud/actorProfile.js';
import type { CompanionRuntimeActor } from '../../../desktop/src/main/companion-cloud/runtime.js';
import { finishCompanionEnvironmentRemoval } from './companion-connections.js';
import { createHostCompanionRemoval } from './companion-removal.js';
import type { CompanionApi } from '../../../desktop/src/main/companion-cloud/types.js';
import type { SupportedLocale } from '../../../desktop/src/shared/locale.js';

type InputOptions = { clientId: string; text: string; files?: Array<{ name: string; mimeType: string; path?: string; url?: string }> };

export function createHostCompanionProjectNamer(owner: { client: DbClient; assertCurrent(): void }, changed: () => void) {
  return createBotProjectNamer({
    list: async () => {
      owner.assertCurrent();
      return listProjectAliases(owner.client);
    },
    upsert: async (key, alias) => {
      await upsertProjectAlias(key, alias, process.platform, owner);
      owner.assertCurrent();
      emitProjectCatalogChanged();
      changed();
    },
  });
}

interface HostCompanionLocalPorts {
  current(): boolean;
  profileDir: string;
  readEffectiveBotModelChain(config: Record<string, unknown>): Promise<BotModelRoute[]>;
  validateTaskModel(route: BotModelRoute): Promise<boolean>;
  listMcpServers: CompanionCloudHostPorts['listMcpServers'];
  projectIo: CompanionCloudHostPorts['projectIo'];
  deleteProjectSchedules: Parameters<typeof createHostCompanionRemoval>[0]['deleteProjectSchedules'];
  migrateProjectSchedules?: Parameters<typeof createHostCompanionRemoval>[0]['migrateProjectSchedules'];
  stopRetiredTask: Parameters<typeof createHostCompanionRemoval>[0]['stopTask'];
  withTaskInputSuspended: Parameters<typeof createHostCompanionRemoval>[0]['withTaskInputSuspended'];
  onRetiredTasksChanged: Parameters<typeof createHostCompanionRemoval>[0]['tasksChanged'];
  cleanupIm?: Parameters<typeof createHostCompanionRemoval>[0]['cleanupIm'];
  memory(): ReturnType<typeof createHostMemoryManager> | null;
  remoteControlEnabled(): boolean;
  captureDelivery(botId: string): Promise<HostCompanionHome | null>;
  enqueue(id: string, item: InputOptions, assertHome: () => void): Promise<{ ok: true } | { ok: false; errorCode: string }>;
  readDelivery(id: string, clientId: string): Promise<boolean>;
  isTurnActive: NonNullable<CompanionCloudHostPorts['isTurnActive']>;
  coordination?: {
    hasClaimedInput(botId: string): boolean;
    stopTurn(sessionId: string): Promise<void>;
    listDevices: CompanionCloudHostPorts['listDevices'];
    receiveVersion: NonNullable<CompanionCloudHostPorts['receiveCompanionVersion']>;
    homeLink?: CompanionCloudHostPorts['homeLink'];
    uploadAvatar(image: { buffer: Buffer; mimeType: string }, assertCurrent: () => void, settle?: () => Promise<void>): Promise<string>;
  };
  rebuildContext: CompanionCloudHostPorts['rebuildContext'];
  applySessionClearedAt?: CompanionCloudHostPorts['applySessionClearedAt'];
  closeSession(id: string): Promise<unknown>;
  onSessionCreated(id: string): void;
  onChanged(botId: string): void;
  onProjectAliasesChanged(): void;
  localChanges?: CompanionCloudHostPorts['onLocalChange'];
  insertHistory: CompanionCloudHostPorts['insertHistory'];
  log: NonNullable<CompanionCloudHostPorts['log']>;
  selfDeviceId: () => string | null;
  servicePath?: Promise<void>;
}

const storeAvatar: NonNullable<Parameters<typeof setBotProfileAvatarCore>[2]['store']> = async (image, db, check) => {
  const mimeType = validateBotAvatarBuffer(image.buffer);
  check();
  const written = await hostBlobStore.writeBlob({ buffer: image.buffer, mimeType });
  check();
  await recordBlob({ hash: written.hash, ext: written.ext, mimeType: written.mimeType, bytes: written.bytes, isCache: false }, db);
  check();
  return written;
};

export type HostCompanionProfilePorts = Pick<HostCompanionLocalPorts,
  'profileDir' | 'readEffectiveBotModelChain' | 'validateTaskModel' | 'closeSession' | 'onChanged' | 'onProjectAliasesChanged' | 'log'
>;

export function createHostCompanionProfileWriter<T = undefined>(ports: HostCompanionProfilePorts & {
  captureOwner(): BotDirectoryOwner;
  readProfile?(client: DbClient, botId: string): Promise<T>;
  readBotCreationDraft?: Parameters<typeof createBotProfileWriter>[0]['readBotCreationDraft'];
  queueBotInvitation?(botId: string): void;
  assertCommittedInvitationWritable?: () => void;
  readBotInvitationLocale?(raw: unknown): SupportedLocale;
}) {
  return createBotProfileWriter<T | undefined>({
    captureOwner: ports.captureOwner, legacyUserDataDir: () => ports.profileDir,
    readProfile: ports.readProfile ?? (async () => undefined),
    readBotCreationDraft: ports.readBotCreationDraft,
    queueBotInvitation: ports.queueBotInvitation,
    assertCommittedInvitationWritable: ports.assertCommittedInvitationWritable,
    readBotInvitationLocale: ports.readBotInvitationLocale,
    decodeBotAvatarImage, storeTeammateAvatarImage: storeAvatar,
    defaultNewBotCapabilities: async () => ({ projectMode: true }),
    validateTaskModel: ports.validateTaskModel,
    readEffectiveBotModelChain: ports.readEffectiveBotModelChain,
    async onNewTeammate(id, owner) {
      const [profile] = await owner.client.drizzle.select({ name: botProfiles.displayName })
        .from(botProfiles).where(eq(botProfiles.id, id)).limit(1);
      owner.assertCurrent();
      if (profile) await prepareBotProjectWorkspace({
        botId: id, displayName: profile.name, ownerRoot: owner.userDataDir, assertWritable: owner.assertCurrent,
      }, createHostCompanionProjectNamer(owner, ports.onProjectAliasesChanged));
    },
    async onProjectModeChanged(id, displayName, _config, owner) {
      owner.assertCurrent();
      await prepareBotProjectWorkspace({
        botId: id, displayName, ownerRoot: owner.userDataDir, assertWritable: owner.assertCurrent,
      }, createHostCompanionProjectNamer(owner, ports.onProjectAliasesChanged));
    },
    async onProjectRenamed(id, name, oldName, owner) {
      owner.assertCurrent();
      const dir = await ensureBotWorkspaceDir(owner.userDataDir, id);
      owner.assertCurrent();
      await createHostCompanionProjectNamer(owner, ports.onProjectAliasesChanged)(id, dir, name, oldName);
    },
    coordinateBotModelSelection,
    withPermissionChange: (id, sessionId, commit) => withBotPermissionChangeForBot(id, () =>
      sessionId ? withSessionPermissionChange(sessionId, commit) : commit()),
    async onPermissionChanged(_id, canonical, assertCurrent) {
      assertCurrent();
      if (canonical) await ports.closeSession(canonical.sessionId);
    },
    requestRuntimeRefresh: () => {},
    onChanged: ports.onChanged,
    warn: ports.log.warn,
  });
}

export function createHostCompanionMemory(captureOwner: () => BotDirectoryOwner,
  memory: () => Pick<ReturnType<typeof createHostMemoryManager>, 'getStore'> | null | undefined) {
  return createBotMemoryService({
    async readBot(botId) {
      const owner = captureOwner();
      return readBotMemoryOwner(botId, owner.client, owner.assertCurrent,
        () => ensureBotWorkspaceDir(owner.userDataDir, botId));
    },
    async getStore(scopeKey) {
      const manager = memory();
      if (!manager) throwIpcError('MAKER_MEMORY_NOT_READY', 'Memory is not ready');
      return manager.getStore(scopeKey, { skipDisabledCheck: true });
    },
    requestRefresh: async () => {},
  });
}

export function createHostCompanionLocal(ports: HostCompanionLocalPorts) {
  const warnAvatar = createAvatarWarning(ports.log);
  const captureOwner = () => {
    const scope = activeOwnerScopeKey();
    const owner = getCurrentDbClientSnapshot();
    if (!owner) throw new Error('OWNER_CHANGED');
    const assertCurrent = () => {
      if (!ports.current() || getCurrentDbClientSnapshot() !== owner || activeOwnerScopeKey() !== scope || isAppSessionBoundaryPending())
        throw new Error('OWNER_CHANGED');
    };
    assertCurrent();
    return { client: owner.client, userDataDir: ownerScopedUserDataPath(), assertCurrent };
  };
  const readPrimaryRoute = async (config: Record<string, unknown>) => {
    const [route] = await ports.readEffectiveBotModelChain(config);
    return route ?? null;
  };
  const reconcile = (botId: string, assertCurrent: () => void) => {
    const owner = captureOwner();
    return reconcileBotProfileFolderCore(botId, { ...owner, assertCurrent() { owner.assertCurrent(); assertCurrent(); } },
      ports.profileDir, ports.log.warn);
  };
  const createCanonical = createBotCanonicalSessionCore({
    captureOwner, readPrimaryRoute, reconcileProfileFolder: reconcile,
    closeSession: ports.closeSession, warn: ports.log.warn, onChanged: ports.onChanged,
  });

  async function ensureCanonical(botId: string, assertCurrent: () => void, allowMissingModel?: boolean) {
    const result = await ensureBotCanonicalSessionCore({ create: createCanonical, readPrimaryRoute }, botId, {
      beforeRecovery: async () => { assertCurrent(); },
      onCreated: ports.onSessionCreated,
      allowMissingModel,
    });
    if (!result.ok) throw Object.assign(new Error(result.errorCode), { code: result.errorCode });
    return result;
  }

  const writer = createHostCompanionProfileWriter({ ...ports, captureOwner });

  const memory = createHostCompanionMemory(captureOwner, ports.memory);

  async function deliverToCanonical(botId: string, message: string, clientId: string, attachments?: BotGroupAttachment[], home?: HostCompanionHome) {
    if (!ports.remoteControlEnabled()) return { ok: false as const, errorCode: 'REMOTE_CONTROL_DISABLED' };
    let proof = home ?? await ports.captureDelivery(botId);
    if (!proof) return { ok: false as const, errorCode: 'MEMBER_UNAVAILABLE' };
    proof.assertCurrent();
    const ensure = await ensureCanonical(botId, proof.assertCurrent);
    if (!proof.isFresh()) proof = await ports.captureDelivery(botId);
    if (!proof) return { ok: false as const, errorCode: 'MEMBER_UNAVAILABLE' };
    const authorize = proof.assertCurrent;
    authorize();
    const files = attachments?.map(file => ({ name: file.name, mimeType: file.mimeType, path: file.path ?? undefined, url: file.url ?? undefined }));
    return ports.enqueue(ensure.sessionId, { clientId, text: message, files }, () => {
      authorize();
      if (!ports.remoteControlEnabled()) throwIpcError('PRECONDITION_FAILED', 'Remote control is disabled');
    });
  }

  const host = createCompanionCloudHostCore({
    repairStateOnRead: false,
    createProfile: writer.createBotProfile,
    updateProfile: writer.updateBotProfile,
    restoreAvatar: restoreCloudAvatar,
    async setAvatar(id, base64, assertCurrent) {
      const image = decodeBotAvatarImage(base64);
      if (!image) return;
      const owner = captureOwner();
      const check = () => { owner.assertCurrent(); assertCurrent(); };
      await setBotProfileAvatarCore(id, image, { client: owner.client, store: storeAvatar, assertCurrent: check });
      check();
      ports.onChanged(id);
    },
    readModelChain: readExplicitBotModelChain,
    listMcpServers: ports.listMcpServers,
    projectIo: ports.projectIo,
    restoreMemory: (botId, filename, raw, fence) => {
      fence.assertCurrent();
      return memory.restoreRaw(botId, filename, raw);
    },
    removeMemory: (botId, filename, fence) => {
      fence.assertCurrent();
      return memory.removeRaw(botId, filename);
    },
    commitImages: (sessionId, urls, fence) => hostChatAttachments.commitChatImageUrls({ sessionId, urls,
      assertStillValid: async () => { fence.assertCurrent(); } }),
    insertHistory: ports.insertHistory,
    flushAssistantSamplingMetadata: async () => true,
    getAssistantSamplingRuntimeId: () => null,
    onProfileChanged: ports.onChanged,
    onLocalChange: ports.localChanges,
    resolveBlob: hostBlobStore.resolveSafe,
    parseBlobUrl: hostBlobStore.parseBlobUrl,
    deliverToCanonical,
    ensureCanonicalSession: async (botId, fence, opts) => ensureCanonical(botId, fence.assertCurrent, opts?.allowMissingModel),
    ...(ports.applySessionClearedAt ? { applySessionClearedAt: ports.applySessionClearedAt } : {}),
    rebuildContext: ports.rebuildContext,
    isTurnActive: ports.isTurnActive,
    hasClaimedInput: ports.coordination?.hasClaimedInput,
    stopTurn: ports.coordination?.stopTurn,
    listDevices: ports.coordination?.listDevices ?? (async () => []),
    receiveCompanionVersion: ports.coordination?.receiveVersion,
    homeLink: ports.coordination?.homeLink,
    selfDeviceId: ports.selfDeviceId,
    log: ports.log,
  });

  const removeRetired = createHostCompanionRemoval({
    captureOwner, deleteProjectSchedules: ports.deleteProjectSchedules,
    ...(ports.migrateProjectSchedules ? { migrateProjectSchedules: ports.migrateProjectSchedules } : {}),
    stopTask: ports.stopRetiredTask, closeTask: ports.closeSession, withTaskInputSuspended: ports.withTaskInputSuspended,
    tasksChanged: ports.onRetiredTasksChanged,
    onProjectChanged: ports.onProjectAliasesChanged,
    closeMemory: directory => ports.memory()?.closeStoresUnder(directory),
    ...(ports.cleanupIm ? { cleanupIm: ports.cleanupIm } : {}),
    imports: {
      prepare: botId => prepareCompanionImportDeletion(botId, code => ports.log.warn('imported automation could not be restored', { code })),
      finish: finishCompanionEnvironmentRemoval,
    },
  });

  return {
    host, ensureCanonical,
    async removeRetired(...args: Parameters<typeof removeRetired>) {
      await ports.servicePath;
      return removeRetired(...args);
    },
    async readEffectiveBotModelChain(config: Record<string, unknown>) {
      const owner = captureOwner();
      const chain = await ports.readEffectiveBotModelChain(config);
      owner.assertCurrent();
      return chain;
    },
    syncProfile: ports.coordination ? async (actor: CompanionRuntimeActor, api: CompanionApi, assertCurrent: () => void, settle?: () => Promise<void>) => {
      const saved = await readCompanionActorProfile(actor.externalId);
      await settle?.();
      assertCurrent();
      if (saved.profile.status !== 'active') throw new Error('PROFILE_UNAVAILABLE');
      const failure = await publishCompanionActorProfile({ warnAvatar, actor, ...saved, api, assertCurrent, ...(settle ? { settle } : {}),
        readAvatar: async url => url.startsWith('cindy-media://') ? hostBlobStore.readFile(url) : null,
        uploadAvatar: async image => {
          await settle?.();
          assertCurrent();
          return ports.coordination!.uploadAvatar(image, assertCurrent, settle);
        } });
      if (failure) throw failure;
    } : undefined,
    deliverClaimed: (home: HostCompanionHome, botId: string, message: string, clientId: string, files?: BotGroupAttachment[]) =>
      deliverToCanonical(botId, message, clientId, files, home),
    reconcile,
    async setPinned(botId: string, pinned: boolean, assertAccess: () => void): Promise<number | null> {
      const owner = captureOwner();
      const check = () => { owner.assertCurrent(); assertAccess(); };
      check();
      const [profile] = await owner.client.drizzle.select({
        id: botProfiles.id, status: botProfiles.status, hiddenAt: botProfiles.hiddenAt, pinnedAt: botProfiles.pinnedAt,
      }).from(botProfiles).where(eq(botProfiles.id, botId)).limit(1);
      check();
      if (!profile || profile.hiddenAt != null || profile.status === 'archived' || profile.status === 'deleting') {
        throwIpcError('NOT_FOUND', 'Buddy unavailable');
      }
      if (Boolean(profile.pinnedAt) === pinned) return profile.pinnedAt ?? null;
      const now = Date.now();
      const nextPinnedAt = pinned ? now : null;
      await owner.client.drizzle.update(botProfiles)
        .set({ pinnedAt: nextPinnedAt })
        .where(eq(botProfiles.id, botId));
      check();
      ports.onChanged(botId);
      return nextPinnedAt;
    },
    async readDelivery(botId: string, clientId: string) {
      const canonical = await resolveBotCanonicalSession(botId);
      return canonical.status === 'resolved' && ports.readDelivery(canonical.sessionId, clientId);
    },
  };
}
