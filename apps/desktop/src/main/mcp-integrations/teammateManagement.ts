import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { TeammateManagementCallbacks } from '@cindy/mcps';
import { openBlobFile, parseBlobUrl } from '../cindy-media/blobStore.desktop.js';
import { sessionCanRead } from '../cindy-media/ledger.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../appSessionState.js';
import { broadcastCompanionWallpapers } from '../appearance-settings-ipc.js';
import { patchCompanionWallpaper, readCompanionWallpapers, resetCompanionWallpaper } from '../companion-wallpaper-settings.js';
import { parseCompanionWallpaperPatch, wallpaperRequests } from '../companionWallpaperCommandsCore.js';
import { companionHomes } from '../companion-cloud/homes.js';
import { activeCompanionCloud } from '../companion-cloud/runtime.js';
import { changeXCompanionBinding, readXCompanionSummary } from '../hook-control/ipc.js';
import { getWechatSettingsApi } from '../im/index.js';
import {
  buildBotImConnectionListPayload,
  listBotImConnectionGroups,
  listBotImConnectionLanesForSettings,
  listBotImDiscordChannels,
  removeBotImConnection,
  resetBotImConnectionLaneForSettings,
  setBotImConnectionGroupMode,
  setBotImDiscordChannelAccess,
} from '../im/shared/botImConnectionRuntime.js';
import { adoptPersonalBot, listAdoptablePersonalBots } from '../im/shared/botImPersonalAdoption.js';
import { readChannelToolScope } from '../im/shared/channelToolScope.js';
import { getDbClient } from '../localDb/client/current.js';
import {
  botProjectRepository,
  getBotMemoryService,
  readBotSettingsProfile,
  setBotProfileAvatar,
  updateBotProfile,
} from '../localDb/ipc/bots.js';
import { validateBotAvatarBuffer } from '../localDb/ipc/botAvatarBytes.js';
import {
  deleteBotSkillForSettings,
  readBotSkillForSettings,
  saveBotSkillForSettings,
  setBotSkillEnabledForSettings,
} from '../localDb/ipc/botSkillSettingsIpc.js';
import { botSessionLinks } from '../localDb/schema.js';
import { readEffectiveBotModelChain, readExplicitBotModelChain } from '../maker-host/bot-model-chain-settings-store.js';
import { BOT_BASELINE_PLUGIN_IDS } from '../maker-host/plugins/types.js';
import { inspectTeammateModelChoices, resolveTeammateModelSelections } from '../maker-ipc/appDefaultModelControl.js';
import type { BotCapabilityUpdate, createBotCapabilityService } from '../maker-ipc/botCapabilityService.js';
import { authorizeGroupTool } from '../maker-ipc/botGroupToolAuthorization.js';
import { runRegisteredBotLifecycleAction } from '../maker-ipc/botLifecycleService.js';
import { botLinkedProjectAccess } from '../maker-ipc/botLinkedProjects.js';
import { ensureTeammateTemplate } from '../maker-ipc/botProjectMode.js';
import { teammateWorkspaceDir } from '../maker-ipc/botProjectMemory.js';
import { listBotSkillsForBot } from '../maker-ipc/botSkillService.js';
import { assertTaskActionCurrent, captureTaskActionSyncGuard } from '../maker-ipc/taskActionAuthorization.js';
import { getVoiceSettingsHostApi } from '../voice-conversation/index.js';
import { extractIpcError } from '../../shared/ipcError.js';
import { parseRemoteBotModelChain } from '../../shared/botModelChain.js';
import { BOT_AVATAR_MAX_BYTES } from '../../shared/botAvatarValue.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import {
  createTeammateManagementCore,
  type TeammateManagementCorePorts,
  type TeammateProfileRecord,
} from './teammateManagementCore.js';

export interface DesktopTeammateManagementDeps {
  withAccountDataAccess: TeammateManagementCorePorts['withAccountDataAccess'];
  isSharedTask: (callerSessionId: string) => boolean;
  isCurrentLocalSessionInstance?: (callerSessionId: string, callerSessionInstanceId?: string) => boolean;
  forSettingsCapabilities?: ReturnType<typeof createBotCapabilityService>['forSettings'];
  validateCapabilityAdditions?: (update: BotCapabilityUpdate) => Promise<void>;
}

export function createDesktopTeammateManagementCallbacks(
  deps: DesktopTeammateManagementDeps,
): TeammateManagementCallbacks {
  const ports: TeammateManagementCorePorts = {
    withAccountDataAccess: deps.withAccountDataAccess,
    isSharedTask: deps.isSharedTask,
    isCurrentLocalSessionInstance: deps.isCurrentLocalSessionInstance,
    isChannelLaneNonOwner(callerSessionId, callerSessionInstanceId) {
      const lane = readChannelToolScope({
        sessionId: callerSessionId,
        ...(callerSessionInstanceId ? { sessionInstanceId: callerSessionInstanceId } : {}),
      });
      return Boolean(lane && !lane.requesterIsOwner);
    },
    async readCallerBotLink(callerSessionId) {
      const [row] = await getDbClient()
        .drizzle.select({ botId: botSessionLinks.botId, role: botSessionLinks.role })
        .from(botSessionLinks)
        .where(eq(botSessionLinks.sessionId, callerSessionId))
        .limit(1);
      return row ? { botId: row.botId, role: row.role } : null;
    },
    authorizeGroupOwner: (callerSessionId, botId) => authorizeGroupTool(callerSessionId, botId, 'owner-action'),
    assertTaskActionCurrent: () => assertTaskActionCurrent(),
    captureTaskActionSyncGuard: () => captureTaskActionSyncGuard(),

    async readProfile(botId) {
      try {
        const profile = await readBotSettingsProfile(botId);
        return profile as unknown as TeammateProfileRecord;
      } catch (error) {
        if (extractIpcError(error)?.code === 'NOT_FOUND') return null;
        throw error;
      }
    },
    async updateProfile(input, expectedVersion) {
      const updated = await updateBotProfile(input, expectedVersion, deps.validateCapabilityAdditions);
      return updated as unknown as TeammateProfileRecord;
    },
    async setAvatarFromMedia({ callerSessionId, botId, avatarUrl, expectedVersion, expectedAvatar, assertCurrent }) {
      const parsed = parseBlobUrl(avatarUrl);
      if (!parsed) {
        throwIpcError('INVALID_PARAMS', 'avatar 必须是有效的 cindy-media://blobs/ 图片地址');
      }
      const readable = await sessionCanRead(parsed.hash, callerSessionId, getDbClient().drizzle);
      await assertCurrent();
      if (!readable) {
        throwIpcError('PERMISSION_DENIED', '当前会话无权读取该图片，请先通过导入或上传将图片加入当前任务');
      }
      let opened: Awaited<ReturnType<typeof openBlobFile>>;
      try {
        opened = await openBlobFile(avatarUrl);
      } catch {
        throwIpcError('INVALID_PARAMS', '图片文件不存在或无法读取');
      }
      let buffer: Buffer;
      try {
        await assertCurrent();
        if (opened.totalSize <= 0 || opened.totalSize > BOT_AVATAR_MAX_BYTES) {
          throwIpcError('INVALID_PARAMS', '头像图片必须小于 5 MB');
        }
        const data = Buffer.alloc(opened.totalSize);
        let offset = 0;
        while (offset < data.length) {
          await assertCurrent();
          const { bytesRead } = await opened.file.read(data, offset, data.length - offset, offset);
          if (!bytesRead) throwIpcError('INVALID_PARAMS', '图片文件不存在或无法读取');
          offset += bytesRead;
        }
        buffer = data;
      } finally {
        await opened.file.close().catch(() => {});
      }
      await assertCurrent();
      if (createHash('sha256').update(buffer).digest('hex') !== parsed.hash) {
        throwIpcError('INVALID_PARAMS', '图片校验失败，请重新导入后重试');
      }
      const mimeType = validateBotAvatarBuffer(buffer);
      const updated = await setBotProfileAvatar(botId, { buffer, mimeType }, expectedVersion, expectedAvatar);
      return updated as unknown as TeammateProfileRecord;
    },
    async retryInvitation(botId) {
      await updateBotProfile({ id: botId, retryInvitation: true });
    },
    runLifecycle: (request, beforeRun) => runRegisteredBotLifecycleAction(request, beforeRun),
    projectRepository: (botId, retry, assertCurrent) => botProjectRepository(botId, retry, assertCurrent),

    readEffectiveModelChain: (config) => readEffectiveBotModelChain(config),
    readExplicitModelChain: (config) => readExplicitBotModelChain(config),
    async resolveModelSelections(selections, assertCurrent) {
      const owner = activeOwnerScopeKey();
      const assertOwner = () => {
        assertCurrent();
        if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner) {
          throw new Error('OWNER_SCOPE_CHANGED');
        }
      };
      const resolved = await resolveTeammateModelSelections(selections, {
        assertOwner,
        preSend: assertOwner,
        inspect: inspectTeammateModelChoices,
      });
      if (!resolved.ok) return { ok: false, message: resolved.message };
      const parsed = parseRemoteBotModelChain(resolved.routes);
      if (!parsed) return { ok: false, message: '所选模型路由无效，请重新读取可用模型列表。' };
      return { ok: true, routes: parsed };
    },

    cloud: {
      snapshot: () => companionHomes.snapshot(),
      isShadowed: (botId) => activeCompanionCloud()?.isShadowed(botId) ?? companionHomes.isShadowed(botId),
      localOnly: (botId) => activeCompanionCloud()?.localOnly().find((entry) => entry.botId === botId) ?? null,
      async deleteCompanion(botId, options) {
        const runtime = activeCompanionCloud();
        if (!runtime) return { ok: false, code: 'NOT_ENABLED' };
        return runtime.deleteCompanion(botId, options);
      },
      async setCloudSync(botId, enabled, options) {
        const runtime = activeCompanionCloud();
        if (!runtime) return { ok: false, code: 'NOT_ENABLED' };
        return runtime.setCloudSync(botId, enabled, options);
      },
    },

    wallpaper: {
      read: (botId) => readCompanionWallpapers()[botId] ?? null,
      async patch(botId, patch, assertCurrent) {
        const parsed = parseCompanionWallpaperPatch(patch);
        const map = await wallpaperRequests.run(assertCurrent, () => patchCompanionWallpaper(botId, parsed));
        assertCurrent();
        broadcastCompanionWallpapers(map);
        return map;
      },
      async reset(botId, assertCurrent) {
        const map = await wallpaperRequests.run(assertCurrent, () => resetCompanionWallpaper(botId));
        assertCurrent();
        broadcastCompanionWallpapers(map);
        return map;
      },
    },

    capabilities: {
      async list(canonicalSessionId, kind) {
        if (!deps.forSettingsCapabilities) {
          throw new Error('Capability service unavailable');
        }
        return deps.forSettingsCapabilities({ callerSessionId: canonicalSessionId, kind });
      },
      baselineToolsets: BOT_BASELINE_PLUGIN_IDS,
    },

    skills: {
      list: (botId) => listBotSkillsForBot(botId),
      read: (botId, slug) => readBotSkillForSettings(botId, slug),
      save: (botId, input) => saveBotSkillForSettings(botId, input),
      setEnabled: (botId, slug, enabled) => setBotSkillEnabledForSettings(botId, slug, enabled),
      delete: (botId, slug) => deleteBotSkillForSettings(botId, slug),
      async restoreStandard(botId, displayName, assertCurrent) {
        assertCurrent();
        const workspace = teammateWorkspaceDir(ownerScopedUserDataPath(), botId);
        const changed = await ensureTeammateTemplate({ workspace, botId, displayName });
        assertCurrent();
        return changed;
      },
    },

    projects: {
      async list(botId) {
        return (await botLinkedProjectAccess(botId)).read();
      },
      async set(botId, projectId, linked, assertCurrent) {
        return (await botLinkedProjectAccess(botId)).set(projectId, linked, assertCurrent);
      },
    },

    memory: {
      list: (botId, query) => getBotMemoryService().list(botId, query),
      read: (botId, filename) => getBotMemoryService().read(botId, filename),
      update: (input) => getBotMemoryService().update(input),
      delete: (input) => getBotMemoryService().delete(input),
    },

    voice: {
      available: () => getVoiceSettingsHostApi() !== null,
      models: () => getVoiceSettingsHostApi()!.models(),
      voices: (route) => getVoiceSettingsHostApi()!.voices(route),
      selfPreference: (botId) => getVoiceSettingsHostApi()!.selfPreference(botId),
      setPreference: (botId, selection, sentencePlayback, expectedRevision) =>
        getVoiceSettingsHostApi()!.setPreference(botId, selection, sentencePlayback, expectedRevision),
    },

    channels: {
      im: {
        list: async () => buildBotImConnectionListPayload(),
        remove: (id) => removeBotImConnection(id),
        listGroups: (id) => listBotImConnectionGroups(id),
        setGroupActivation: (id, chatId, mode) => setBotImConnectionGroupMode(id, chatId, mode),
        listDiscordChannels: async (id) => listBotImDiscordChannels(id),
        setDiscordChannelAccess: (id, access) => setBotImDiscordChannelAccess(id, access),
        listLanes: (id) => listBotImConnectionLanesForSettings(id),
        resetLane: (id, sessionId) => resetBotImConnectionLaneForSettings(id, sessionId),
        listAdoptable: async () => listAdoptablePersonalBots(),
        adopt: (input) => adoptPersonalBot(input),
      },
      wechat() {
        const api = getWechatSettingsApi();
        if (!api) return null;
        return {
          getState: () => api.getState(),
          getChannelSettings: () => {
            const raw = api.getChannelSettings();
            return raw && typeof raw === 'object' ? (raw as { companionBotId?: string | null }) : {};
          },
          setCompanion: (botId) => api.setCompanion(botId),
        };
      },
      x: {
        summary: () => readXCompanionSummary(),
        setCompanion: (botId, expectedBotId) => changeXCompanionBinding(botId, expectedBotId),
      },
    },
  };

  return createTeammateManagementCore(ports);
}
