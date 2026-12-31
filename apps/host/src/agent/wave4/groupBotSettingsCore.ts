import { mkdirSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  DEFAULT_GROUP_BOT_RUNTIME_STATE,
  DEFAULT_GROUP_BOT_SETTINGS,
  GROUP_BOT_IDLE_LIMIT_MAX,
  GROUP_BOT_IDLE_LIMIT_MIN,
  GROUP_BOT_SYSTEM_PROMPT_MAX_CHARS,
  extractGroupBotProfileFallback,
  normalizeGroupBotRuntimeState,
  normalizeGroupBotSettings,
  type GroupBotModelRouteOverride,
  type GroupBotProfileFallback,
  type GroupBotSettingsEntry,
  type GroupBotSettingsView,
} from '../../../../desktop/src/shared/groupBotSettings.js';
import type { BotModelRoute } from '../../../../desktop/src/shared/botModelChain.js';
import { getActiveAppSession, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { withCrossProcessLock } from '../../../../desktop/src/main/device-link/crossProcessLock.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { isBotVisibleRemotely } from '../../../../desktop/src/main/localDb/ipc/botRemoteVisibility.js';
import { botProfiles, botProfileVersions } from '../../../../desktop/src/main/localDb/schema.js';
import { readBotLinkedProjects } from '../../../../desktop/src/main/maker-ipc/botLinkedProjectStoreCore.js';
import { botProfileDir } from '../../../../desktop/src/main/maker-ipc/botProfileFolder.js';
import { captureBotResourceRoot } from '../../../../desktop/src/main/maker-ipc/botReadStateCore.js';
import {
  groupBotKeySchema,
  groupBotSettingsPatchSchema,
  resumeGroupBotGuests,
  saveGroupBotSettingsPatch,
} from '../../../../desktop/src/main/maker-ipc/groupBotSettingsStore.js';
import {
  listVisibleRegisteredProjectPaths,
  validateGroupProjectDir,
} from '../../../../desktop/src/main/mcp-integrations/projectManagementCore.js';
import { readAtomicFileSync } from '../../../../desktop/src/main/utils/atomicWriteFile.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';

export const GROUP_BOT_SETTINGS_CHANNELS = [
  'maker:group-bot-settings:get',
  'maker:group-bot-settings:set',
  'maker:group-bot-settings:resume-guests',
] as const;

export type GroupBotSettingsChannel = typeof GROUP_BOT_SETTINGS_CHANNELS[number];

export interface GroupBotSettingsCallScope {
  readonly signal: AbortSignal;
  assertDeliveryCurrent(): void;
  assertWritable(): void;
  registerReplyCheck?(check: () => boolean): void;
}

export interface GroupBotSettingsCorePorts {
  profileDir: string;
  getGroupProjectDir(groupId: string): Promise<string | null>;
  readEffectiveBotModelChain(config: Record<string, unknown>): Promise<BotModelRoute[]>;
  fillModelGroupRoute?: (route: GroupBotModelRouteOverride) => Promise<GroupBotModelRouteOverride>;
  listVisibleProjectPaths?: () => Promise<readonly string[]>;
  validateProjectDir?: (dir: string) => Promise<{ ok: true; dir: string } | { ok: false; errorCode?: string }>;
  lockWaitMs?: number;
}

const DEFAULT_LOCK_WAIT_MS = 10_000;
const setInputSchema = groupBotKeySchema.extend({ patch: groupBotSettingsPatchSchema });

const storedFileSchema = z.object({
  version: z.literal(1).optional(),
  bots: z.record(z.string(), z.object({
    settings: z.object({
      projectMode: z.enum(['follow', 'project', 'none']).optional(),
      projectDir: z.string().nullable().optional(),
      modelRoute: z.object({
        agentKind: z.enum(['claude-code', 'codex', 'pi', 'acp']),
        model: z.string().min(1),
        providerId: z.string().nullable().optional(),
        effort: z.string().nullable().optional(),
        fastMode: z.boolean().optional(),
        modelGroup: z.string().nullable().optional(),
        agentDeviceId: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/).nullable().optional(),
      }).nullable().optional(),
      systemPrompt: z.string().max(GROUP_BOT_SYSTEM_PROMPT_MAX_CHARS).optional(),
      allowGuestMemory: z.boolean().optional(),
      whoCanAsk: z.enum(['all', 'trusted']).optional(),
      trustedMemberIds: z.array(z.string()).optional(),
      guestPermission: z.enum(['chat', 'read-only-project', 'auto', 'same-as-owner']).optional(),
      idleGuestLimitEnabled: z.boolean().optional(),
      idleGuestLimitMax: z.number().int().min(GROUP_BOT_IDLE_LIMIT_MIN).max(GROUP_BOT_IDLE_LIMIT_MAX).optional(),
    }).optional(),
    runtime: z.object({
      consecutiveGuestReplies: z.number().int().min(0).optional(),
      guestPaused: z.boolean().optional(),
      lastOwnerSeq: z.string().regex(/^\d+$/).nullable().optional(),
    }).optional(),
  })),
});

function defaultEntry(): GroupBotSettingsEntry {
  return {
    settings: { ...DEFAULT_GROUP_BOT_SETTINGS, trustedMemberIds: [] },
    runtime: { ...DEFAULT_GROUP_BOT_RUNTIME_STATE },
  };
}

function readEntryReadOnly(file: string, botId: string): GroupBotSettingsEntry {
  const raw = readAtomicFileSync(file, { repair: false });
  if (!raw) return defaultEntry();
  try {
    const parsed = storedFileSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return defaultEntry();
    const entry = parsed.data.bots[botId];
    if (!entry) return defaultEntry();
    return {
      settings: normalizeGroupBotSettings(entry.settings),
      runtime: normalizeGroupBotRuntimeState(entry.runtime),
    };
  } catch {
    return defaultEntry();
  }
}

export function createGroupBotSettingsCore(ports: GroupBotSettingsCorePorts) {
  const lockWaitMs = ports.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS;
  const listVisible = ports.listVisibleProjectPaths ?? (async () => {
    const listed = await listVisibleRegisteredProjectPaths().catch(() => ({ ok: false as const, paths: [] as string[] }));
    return listed.ok ? listed.paths : [];
  });
  const validateDir = ports.validateProjectDir ?? validateGroupProjectDir;

  function captureScope(scope: GroupBotSettingsCallScope, groupId: string, botId: string) {
    const session = getActiveAppSession();
    const ownerId = session.dataOwnerId;
    const dbSnapshot = getCurrentDbClientSnapshot();
    if (!ownerId || !dbSnapshot || dbSnapshot.userId !== ownerId || isAppSessionBoundaryPending()) {
      throwIpcError('OWNER_CHANGED', 'Active account required');
    }
    const ownerDir = ownerScopedPath(ports.profileDir, ownerId);
    const settingsDir = path.join(ownerDir, 'chat-group-bot-settings');
    const file = path.join(settingsDir, `${groupId}.json`);
    const backup = `${file}.bak`;
    const lockFile = path.join(settingsDir, '.group-bot-settings.lock');
    const profileHome = botProfileDir(ownerDir, botId);
    const workbenchFile = path.join(profileHome, 'workbench.json');
    const checkPath = captureBotResourceRoot(ports.profileDir);

    const assertPaths = () => {
      checkPath(ownerDir);
      checkPath(settingsDir);
      checkPath(file, true);
      checkPath(backup, true);
      checkPath(profileHome);
      checkPath(workbenchFile, true);
    };

    const deliver = () => {
      scope.signal.throwIfAborted();
      scope.assertDeliveryCurrent();
      if (isAppSessionBoundaryPending()) {
        throwIpcError('OWNER_CHANGED', 'Account session is switching');
      }
      const latest = getActiveAppSession();
      if (latest.mode !== session.mode || latest.dataOwnerId !== ownerId || latest.generation !== session.generation) {
        throwIpcError('OWNER_CHANGED', 'Active account changed');
      }
      if (getCurrentDbClientSnapshot() !== dbSnapshot) {
        throwIpcError('OWNER_CHANGED', 'Active database changed');
      }
      assertPaths();
    };

    const admitWrite = () => {
      deliver();
      scope.assertWritable();
    };

    deliver();
    scope.registerReplyCheck?.(() => {
      try {
        deliver();
        return true;
      } catch {
        return false;
      }
    });

    async function readBotProfileFallback(check: () => void): Promise<GroupBotProfileFallback | undefined> {
      check();
      const [profile] = await dbSnapshot!.client.drizzle
        .select({ currentVersion: botProfiles.currentVersion, hiddenAt: botProfiles.hiddenAt, status: botProfiles.status })
        .from(botProfiles)
        .where(eq(botProfiles.id, botId))
        .limit(1);
      check();
      if (!profile || !isBotVisibleRemotely(profile)) return undefined;
      const [version] = await dbSnapshot!.client.drizzle
        .select({ capabilitiesJson: botProfileVersions.capabilitiesJson })
        .from(botProfileVersions)
        .where(and(eq(botProfileVersions.botId, botId), eq(botProfileVersions.version, profile.currentVersion)))
        .limit(1);
      check();
      let parsed: Record<string, unknown> = {};
      if (version?.capabilitiesJson) {
        try {
          const decoded = JSON.parse(version.capabilitiesJson);
          if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) {
            parsed = decoded as Record<string, unknown>;
          }
        } catch {
          return undefined;
        }
      }
      const [primary] = await ports.readEffectiveBotModelChain(parsed).catch(() => [] as BotModelRoute[]);
      check();
      const fallback = extractGroupBotProfileFallback(primary ? { ...parsed, modelChain: [primary] } : parsed);
      if (!fallback) return undefined;
      return {
        agentKind: fallback.agentKind,
        model: fallback.model,
        providerId: fallback.providerId ?? null,
        agentDeviceId: fallback.agentDeviceId ?? null,
        effort: fallback.effort ?? null,
      };
    }

    async function firstLinkedProjectDir(check: () => void): Promise<string | null> {
      check();
      const linked = await readBotLinkedProjects(ownerDir, botId).catch(() => []);
      check();
      for (const project of linked) {
        if (project.deviceId) continue;
        const isDir = await stat(project.path).then(info => info.isDirectory(), () => false);
        check();
        if (isDir) return project.path;
      }
      return null;
    }

    async function resolveView(entry: GroupBotSettingsEntry, check: () => void): Promise<GroupBotSettingsView> {
      check();
      let effectiveProjectDir: string | null = null;
      if (entry.settings.projectMode === 'project' && entry.settings.projectDir) {
        effectiveProjectDir = entry.settings.projectDir;
      } else if (entry.settings.projectMode === 'follow') {
        const groupDir = await ports.getGroupProjectDir(groupId).catch(() => null);
        check();
        effectiveProjectDir = groupDir ?? await firstLinkedProjectDir(check);
      }
      const rawPaths = await listVisible();
      check();
      const availableProjects = rawPaths.map(dir => ({
        path: dir,
        name: path.basename(dir) || dir,
      }));
      const botProfile = await readBotProfileFallback(check).catch(() => undefined);
      check();
      return {
        ...entry,
        effectiveProjectDir,
        availableProjects,
        ...(botProfile ? { botProfile } : {}),
      };
    }

    return { ownerDir, settingsDir, file, lockFile, checkPath, deliver, admitWrite, resolveView };
  }

  async function withWriteLock<T>(
    captured: ReturnType<typeof captureScope>,
    work: () => Promise<T>,
  ): Promise<T> {
    captured.admitWrite();
    mkdirSync(captured.settingsDir, { recursive: true, mode: 0o700 });
    captured.checkPath(captured.lockFile, true, true);
    captured.admitWrite();
    return withCrossProcessLock(
      captured.lockFile,
      { label: 'group-bot-settings', waitMs: lockWaitMs, beforeAttempt: captured.admitWrite },
      async status => {
        if (!status.held) throwIpcError('PRECONDITION_FAILED', 'Group bot settings writer busy');
        captured.admitWrite();
        return work();
      },
    );
  }

  return {
    async get(raw: unknown, scope: GroupBotSettingsCallScope): Promise<GroupBotSettingsView> {
      const parsed = groupBotKeySchema.safeParse(raw);
      if (!parsed.success) throwIpcError('INVALID_PARAMS', 'Invalid group bot settings request');
      const captured = captureScope(scope, parsed.data.groupId, parsed.data.botId);
      const entry = readEntryReadOnly(captured.file, parsed.data.botId);
      const view = await captured.resolveView(entry, captured.deliver);
      captured.deliver();
      return view;
    },

    async set(raw: unknown, scope: GroupBotSettingsCallScope): Promise<GroupBotSettingsView> {
      const parsed = setInputSchema.safeParse(raw);
      if (!parsed.success) throwIpcError('INVALID_PARAMS', 'Invalid group bot settings update');
      const captured = captureScope(scope, parsed.data.groupId, parsed.data.botId);
      const view = await withWriteLock(captured, async () => {
        const patch = { ...parsed.data.patch };
        if (patch.projectMode !== undefined || patch.projectDir !== undefined) {
          const current = readEntryReadOnly(captured.file, parsed.data.botId);
          const merged = normalizeGroupBotSettings({ ...current.settings, ...patch });
          if (merged.projectMode === 'project' && merged.projectDir) {
            captured.admitWrite();
            const checked = await validateDir(merged.projectDir);
            captured.admitWrite();
            if (!checked.ok) throwIpcError('INVALID_PARAMS', '所选项目目录不可用');
            patch.projectDir = checked.dir;
          }
        }
        if (patch.modelRoute?.modelGroup && ports.fillModelGroupRoute) {
          captured.admitWrite();
          patch.modelRoute = await ports.fillModelGroupRoute(patch.modelRoute).catch(() => patch.modelRoute!);
        }
        captured.admitWrite();
        const saved = saveGroupBotSettingsPatch(parsed.data.groupId, parsed.data.botId, patch, captured.ownerDir);
        captured.deliver();
        return captured.resolveView(saved, captured.deliver);
      });
      captured.deliver();
      return view;
    },

    async resumeGuests(raw: unknown, scope: GroupBotSettingsCallScope): Promise<GroupBotSettingsView> {
      const parsed = groupBotKeySchema.safeParse(raw);
      if (!parsed.success) throwIpcError('INVALID_PARAMS', 'Invalid group bot settings request');
      const captured = captureScope(scope, parsed.data.groupId, parsed.data.botId);
      const view = await withWriteLock(captured, async () => {
        captured.admitWrite();
        const saved = resumeGroupBotGuests(parsed.data.groupId, parsed.data.botId, captured.ownerDir);
        captured.deliver();
        return captured.resolveView(saved, captured.deliver);
      });
      captured.deliver();
      return view;
    },
  };
}
