import { mkdirSync, readdirSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  DEFAULT_GROUP_BOT_RUNTIME_STATE,
  DEFAULT_GROUP_BOT_SETTINGS,
  GROUP_BOT_IDLE_LIMIT_MAX,
  GROUP_BOT_IDLE_LIMIT_MIN,
  GROUP_BOT_SYSTEM_PROMPT_MAX_CHARS,
  normalizeGroupBotRuntimeState,
  normalizeGroupBotSettings,
  type GroupBotProfileFallback,
  type GroupBotRuntimeState,
  type GroupBotSettings,
  type GroupBotSettingsEntry,
  type GroupBotSettingsPatch,
  type GroupBotSettingsView,
} from '../../shared/groupBotSettings.js';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { validateGroupProjectDir } from '../mcp-integrations/projectManagementCore.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { readBotLinkedProjects } from './botLinkedProjectStoreCore.js';

const groupIdSchema = z.string().uuid();
export const groupBotGroupIdSchema = groupIdSchema;
export const groupBotKeySchema = z.object({
  groupId: groupIdSchema,
  botId: z.string().trim().min(1).max(128),
});

const modelRouteSchema = z.object({
  agentKind: z.enum(['claude-code', 'codex', 'pi', 'acp']),
  model: z.string().min(1),
  providerId: z.string().nullable().optional(),
  effort: z.string().nullable().optional(),
  fastMode: z.boolean().optional(),
  modelGroup: z.string().nullable().optional(),
  agentDeviceId: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/).nullable().optional(),
}).nullable();

const settingsSchema = z.object({
  projectMode: z.enum(['follow', 'project', 'none']).optional(),
  projectDir: z.string().nullable().optional(),
  modelRoute: modelRouteSchema.optional(),
  systemPrompt: z.string().max(GROUP_BOT_SYSTEM_PROMPT_MAX_CHARS).optional(),
  allowGuestMemory: z.boolean().optional(),
  whoCanAsk: z.enum(['all', 'trusted']).optional(),
  trustedMemberIds: z.array(z.string()).optional(),
  guestPermission: z.enum(['chat', 'read-only-project', 'auto', 'same-as-owner']).optional(),
  idleGuestLimitEnabled: z.boolean().optional(),
  idleGuestLimitMax: z.number().int().min(GROUP_BOT_IDLE_LIMIT_MIN).max(GROUP_BOT_IDLE_LIMIT_MAX).optional(),
});

const runtimeSchema = z.object({
  consecutiveGuestReplies: z.number().int().min(0).optional(),
  guestPaused: z.boolean().optional(),
  lastOwnerSeq: z.string().regex(/^\d+$/).nullable().optional(),
});

const fileSchema = z.object({
  version: z.literal(1).optional(),
  bots: z.record(z.string(), z.object({
    settings: settingsSchema.optional(),
    runtime: runtimeSchema.optional(),
  })),
});

function settingsRoot(ownerRoot?: string): string {
  return ownerRoot
    ? path.join(ownerRoot, 'chat-group-bot-settings')
    : ownerScopedUserDataPath('chat-group-bot-settings');
}

function groupFilePath(groupId: string, ownerRoot?: string): string {
  return path.join(settingsRoot(ownerRoot), `${groupIdSchema.parse(groupId)}.json`);
}

function readGroupFile(groupId: string, ownerRoot?: string): Record<string, GroupBotSettingsEntry> {
  const parsedId = groupIdSchema.safeParse(groupId);
  if (!parsedId.success) return {};
  const raw = readAtomicFileSync(path.join(settingsRoot(ownerRoot), `${parsedId.data}.json`));
  if (!raw) return {};
  try {
    const parsed = fileSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return {};
    const result: Record<string, GroupBotSettingsEntry> = {};
    for (const [botId, entry] of Object.entries(parsed.data.bots)) {
      result[botId] = {
        settings: normalizeGroupBotSettings(entry.settings),
        runtime: normalizeGroupBotRuntimeState(entry.runtime),
      };
    }
    return result;
  } catch {
    return {};
  }
}

function writeGroupFile(groupId: string, bots: Record<string, GroupBotSettingsEntry>, ownerRoot?: string): void {
  const root = settingsRoot(ownerRoot);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  atomicWriteFileSync(groupFilePath(groupId, ownerRoot), JSON.stringify({ version: 1, bots }, null, 2));
}

export function readGroupBotSettingsEntry(
  groupId: string,
  botId: string,
  ownerRoot?: string,
): GroupBotSettingsEntry {
  const bots = readGroupFile(groupId, ownerRoot);
  const entry = bots[botId];
  if (!entry) {
    return {
      settings: { ...DEFAULT_GROUP_BOT_SETTINGS, trustedMemberIds: [] },
      runtime: { ...DEFAULT_GROUP_BOT_RUNTIME_STATE },
    };
  }
  return entry;
}

export function readAllGroupBotSettings(
  groupId: string,
  ownerRoot?: string,
): Record<string, GroupBotSettingsEntry> {
  return readGroupFile(groupId, ownerRoot);
}

export function listGroupBotSettingsForBot(
  botId: string,
  ownerRoot?: string,
): Array<{ groupId: string; settings: GroupBotSettings }> {
  let names: string[];
  try {
    names = readdirSync(settingsRoot(ownerRoot));
  } catch {
    return [];
  }
  const result: Array<{ groupId: string; settings: GroupBotSettings }> = [];
  for (const name of names.sort()) {
    if (!name.endsWith('.json')) continue;
    const groupId = name.slice(0, -'.json'.length);
    if (!groupIdSchema.safeParse(groupId).success) continue;
    const entry = readGroupFile(groupId, ownerRoot)[botId];
    if (entry) result.push({ groupId, settings: entry.settings });
  }
  return result;
}

export function saveGroupBotSettingsPatch(
  groupId: string,
  botId: string,
  patch: GroupBotSettingsPatch,
  ownerRoot?: string,
): GroupBotSettingsEntry {
  const bots = readGroupFile(groupId, ownerRoot);
  const current = bots[botId] ?? {
    settings: { ...DEFAULT_GROUP_BOT_SETTINGS, trustedMemberIds: [] },
    runtime: { ...DEFAULT_GROUP_BOT_RUNTIME_STATE },
  };
  const nextSettings = normalizeGroupBotSettings({ ...current.settings, ...patch });
  const clearPause = patch.idleGuestLimitEnabled === false
    || (patch.idleGuestLimitEnabled === true && !current.settings.idleGuestLimitEnabled)
    || (typeof patch.idleGuestLimitMax === 'number' && patch.idleGuestLimitMax !== current.settings.idleGuestLimitMax);
  const nextRuntime: GroupBotRuntimeState = clearPause
    ? { ...current.runtime, consecutiveGuestReplies: 0, guestPaused: false }
    : current.runtime;
  const nextEntry: GroupBotSettingsEntry = { settings: nextSettings, runtime: nextRuntime };
  bots[botId] = nextEntry;
  writeGroupFile(groupId, bots, ownerRoot);
  return nextEntry;
}

export function resumeGroupBotGuests(
  groupId: string,
  botId: string,
  ownerRoot?: string,
): GroupBotSettingsEntry {
  const bots = readGroupFile(groupId, ownerRoot);
  const current = bots[botId] ?? {
    settings: { ...DEFAULT_GROUP_BOT_SETTINGS, trustedMemberIds: [] },
    runtime: { ...DEFAULT_GROUP_BOT_RUNTIME_STATE },
  };
  const nextEntry: GroupBotSettingsEntry = {
    settings: current.settings,
    runtime: { ...current.runtime, consecutiveGuestReplies: 0, guestPaused: false },
  };
  bots[botId] = nextEntry;
  writeGroupFile(groupId, bots, ownerRoot);
  return nextEntry;
}

export function noteGroupBotOwnerActivity(
  groupId: string,
  botId: string,
  ownerSeq: string,
  ownerRoot?: string,
): GroupBotSettingsEntry {
  const bots = readGroupFile(groupId, ownerRoot);
  const current = bots[botId];
  if (!current) {
    return {
      settings: { ...DEFAULT_GROUP_BOT_SETTINGS, trustedMemberIds: [] },
      runtime: { consecutiveGuestReplies: 0, guestPaused: false, lastOwnerSeq: ownerSeq },
    };
  }
  const prev = current.runtime.lastOwnerSeq;
  if (prev && BigInt(ownerSeq) <= BigInt(prev)) {
    return current;
  }
  const nextEntry: GroupBotSettingsEntry = {
    settings: current.settings,
    runtime: { consecutiveGuestReplies: 0, guestPaused: false, lastOwnerSeq: ownerSeq },
  };
  bots[botId] = nextEntry;
  writeGroupFile(groupId, bots, ownerRoot);
  return nextEntry;
}

export function recordGroupBotGuestReply(
  groupId: string,
  botId: string,
  ownerRoot?: string,
): GroupBotSettingsEntry {
  const bots = readGroupFile(groupId, ownerRoot);
  const current = bots[botId] ?? {
    settings: { ...DEFAULT_GROUP_BOT_SETTINGS, trustedMemberIds: [] },
    runtime: { ...DEFAULT_GROUP_BOT_RUNTIME_STATE },
  };
  if (!current.settings.idleGuestLimitEnabled) return current;
  const count = current.runtime.consecutiveGuestReplies + 1;
  const paused = count >= current.settings.idleGuestLimitMax;
  const nextEntry: GroupBotSettingsEntry = {
    settings: current.settings,
    runtime: {
      ...current.runtime,
      consecutiveGuestReplies: count,
      guestPaused: paused,
    },
  };
  bots[botId] = nextEntry;
  writeGroupFile(groupId, bots, ownerRoot);
  return nextEntry;
}

export const groupBotSettingsPatchSchema = settingsSchema.strict();

export async function firstLocalLinkedProjectDir(botId: string, ownerRoot?: string): Promise<string | null> {
  const root = ownerRoot ?? ownerScopedUserDataPath();
  const linked = await readBotLinkedProjects(root, botId).catch(() => []);
  for (const project of linked) {
    if (project.deviceId) continue;
    const isDir = await stat(project.path).then((s) => s.isDirectory(), () => false);
    if (isDir) return project.path;
  }
  return null;
}

export function createGroupBotSettingsPort(getOwnerRoot?: () => string) {
  const root = () => getOwnerRoot?.();
  return {
    read: (roomId: string, botId: string) => readGroupBotSettingsEntry(roomId, botId, root()),
    noteOwnerActivity: (roomId: string, botId: string, ownerSeq: string) =>
      noteGroupBotOwnerActivity(roomId, botId, ownerSeq, root()),
    recordGuestReply: (roomId: string, botId: string) =>
      recordGroupBotGuestReply(roomId, botId, root()),
    firstLinkedProjectDir: (botId: string) => firstLocalLinkedProjectDir(botId, root()),
    validateProjectDir: (dir: string) => validateGroupProjectDir(dir),
  };
}

export interface GroupBotSettingsServicePorts {
  ownerRoot?: () => string;
  getGroupProjectDir(groupId: string): Promise<string | null>;
  listVisibleProjectPaths(): Promise<readonly string[]>;
  validateProjectDir?: (dir: string) => Promise<{ ok: true; dir: string } | { ok: false; errorCode?: string }>;
  readBotProfileFallback?(botId: string): Promise<GroupBotProfileFallback | undefined>;
}

export function createGroupBotSettingsService(ports: GroupBotSettingsServicePorts) {
  const root = () => ports.ownerRoot?.();
  const validateDir = ports.validateProjectDir ?? validateGroupProjectDir;

  const resolveView = async (
    groupId: string,
    botId: string,
    entry?: GroupBotSettingsEntry,
    assertCurrent?: () => void,
  ): Promise<GroupBotSettingsView> => {
    const ownerRoot = root();
    const current = entry ?? readGroupBotSettingsEntry(groupId, botId, ownerRoot);
    let effectiveProjectDir: string | null = null;
    if (current.settings.projectMode === 'project' && current.settings.projectDir) {
      effectiveProjectDir = current.settings.projectDir;
    } else if (current.settings.projectMode === 'follow') {
      effectiveProjectDir = await ports.getGroupProjectDir(groupId).catch(() => null)
        ?? await firstLocalLinkedProjectDir(botId, ownerRoot).catch(() => null);
    }
    const rawPaths = await ports.listVisibleProjectPaths().catch(() => [] as string[]);
    const availableProjects = rawPaths.map((dir) => ({
      path: dir,
      name: path.basename(dir) || dir,
    }));
    const botProfile = ports.readBotProfileFallback
      ? await ports.readBotProfileFallback(botId).catch(() => undefined)
      : undefined;
    assertCurrent?.();
    return {
      ...current,
      effectiveProjectDir,
      availableProjects,
      ...(botProfile ? { botProfile } : {}),
    };
  };

  return {
    list: (groupId: string) => readAllGroupBotSettings(groupId, root()),
    get: (groupId: string, botId: string, assertCurrent?: () => void) =>
      resolveView(groupId, botId, undefined, assertCurrent),
    async set(
      groupId: string,
      botId: string,
      rawPatch: GroupBotSettingsPatch,
      assertCurrent?: () => void,
    ): Promise<GroupBotSettingsView> {
      const patch = { ...rawPatch };
      if (patch.projectMode !== undefined || patch.projectDir !== undefined) {
        const current = readGroupBotSettingsEntry(groupId, botId, root());
        const merged = normalizeGroupBotSettings({ ...current.settings, ...patch });
        if (merged.projectMode === 'project' && merged.projectDir) {
          const checked = await validateDir(merged.projectDir);
          assertCurrent?.();
          if (!checked.ok) throwIpcError('INVALID_PARAMS', '所选项目目录不可用');
          patch.projectDir = checked.dir;
        }
      }
      assertCurrent?.();
      const entry = saveGroupBotSettingsPatch(groupId, botId, patch, root());
      return resolveView(groupId, botId, entry, assertCurrent);
    },
    resumeGuests(groupId: string, botId: string, assertCurrent?: () => void): Promise<GroupBotSettingsView> {
      assertCurrent?.();
      const entry = resumeGroupBotGuests(groupId, botId, root());
      return resolveView(groupId, botId, entry, assertCurrent);
    },
  };
}
