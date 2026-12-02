/** SQLite and Bot Home side of the companion runtime. Platform services enter through ports. */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, lte, ne, or, sql } from 'drizzle-orm';
import type { DeviceLinkDeviceView } from '../../shared/deviceLinkIpc.js';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { getDbClient } from '../localDb/client/current.js';
import type { RestoredBotOrigin } from '../localDb/ipc/botProfileWriterCore.js';
import type { RestoredCloudAvatar } from './avatarRestore.js';
import type { BotModelRoute } from '../../shared/botModelChain.js';
import type { CompanionProjectIo } from './project.js';
import { backupTeammateProject, teammateStoreMemoryDirs } from './projectHostCore.js';
import { botProfileVersions, botProfiles, botSessionLinks, messages, schedules, sessions } from '../localDb/schema.js';
import { sessionCanRead } from '../cindy-media/ledger.js';
import { taskImageRoots } from '../cindy-media/taskImageDeliveryCore.js';
import { inferBotTemplatePresetId } from '../../shared/botTemplatePreset.js';
import { resolveBotCanonicalSession } from '../maker-ipc/botCanonicalSessionRegistry.js';
import { botProfileDir, readBotProfileFolder, writeBotProfileFolder } from '../maker-ipc/botProfileFolder.js';
import { readBotProjectMode } from '../../shared/botProjectMode.js';
import { applyBotSkillFilesForBot, deleteBotSkillForBot, listBotSkillFilesForBot, listBotSkillSourcesForBot, readBotSkillFilesForBot, readBotSkillSourceForBot, saveBotSkillSourceForBot } from '../maker-ipc/botSkillService.js';
import { mergeCompanionWorkbench, readCompanionWorkbench } from '../maker-ipc/botLinkedProjectStoreCore.js';
import { assertCompanionIdentity, type CompanionMaterializeHost } from './materialize.js';
import { applyProjectAutomations, applyProjectCarryover, applyProjectRules, mergeProjectRules, readProjectValues } from './project.js';
import { readTeammateMemories, readTeammateMemory, teammateMemoryDirs } from '../maker-ipc/botProjectMemory.js';
import { assertWorkspaceMoveReady } from '../workspace-migration/service.js';
import { companionHomes, inactiveCompanionCopyIds } from './homes.js';
import { createMcpServerNamesReader } from './mcpServerNames.js';
import { companionHasLocalData } from './localData.js';
import { companionCapabilitiesPatch, portableCompanionCapabilities, type CompanionArrivalNotice } from './capabilities.js';
import { MIRROR_ATTACHMENT_MAX_BYTES, type CompanionMirrorCursor, type CompanionMirrorRow } from './mirror.js';
import { replyArtifactAttachments, replyTextWithFiles } from './replyArtifacts.js';
import { mirrorColumns, readTurnImageUrls, visibleRows } from './turnImages.js';
import type { CompanionCloudHost } from './runtime.js';
import { companionInstallationId, companionShadowStore, createCompanionCloudState } from './state.js';
import { CompanionProfileRepairError } from './profileRepair.js';
import type { CompanionLog } from './types.js';
import type { CompanionWriteFence } from './materialize.js';
import {
  COMPANION_AUTOMATION_PREFIX,
  COMPANION_CAPABILITIES_KEY,
  COMPANION_MEMORY_PREFIX,
  COMPANION_PROJECT_CARRYOVER_KEY,
  COMPANION_PROJECT_RULES_KEY,
  COMPANION_PROFILE_KEY,
  COMPANION_SKILL_PREFIX,
  COMPANION_SKILL_FILES_PREFIX,
  COMPANION_WORKBENCH_KEY,
  type CompanionPreferenceValue,
} from './uploader.js';

function profileTemplateId(capabilitiesJson: string | null, identitySource: string): string | null {
  try {
    const value = (JSON.parse(capabilitiesJson ?? '{}') as { templateId?: unknown }).templateId;
    if (typeof value === 'string' && value) return value;
  } catch { /* fall back to the identity */ }
  return inferBotTemplatePresetId(identitySource);
}

/** Same effective-local singleton predicate as the profile transaction. */
async function findConflictingCindy(botId: string): Promise<string | null> {
  const rows = await getDbClient().drizzle
    .select({ id: botProfiles.id, status: botProfiles.status, config: botProfileVersions.capabilitiesJson, identity: botProfileVersions.identitySource })
    .from(botProfiles).innerJoin(botProfileVersions,
      and(eq(botProfileVersions.botId, botProfiles.id), eq(botProfileVersions.version, botProfiles.currentVersion)))
    .where(and(ne(botProfiles.id, botId), ne(botProfiles.status, 'archived')));
  const inactive = new Set(inactiveCompanionCopyIds(companionHomes.snapshot()));
  return rows.find(row => (row.status === 'deleting' || !inactive.has(row.id))
    && (JSON.parse(row.config).templateId === 'cindy' || inferBotTemplatePresetId(row.identity) === 'cindy'))?.id ?? null;
}

type Writer = (raw: unknown, restored?: RestoredBotOrigin) => Promise<unknown>;

export interface CompanionCloudHostPorts {
  createProfile: Writer;
  updateProfile: (raw: unknown, expectedVersion?: number, validate?: () => Promise<void>, restored?: RestoredBotOrigin) => Promise<unknown>;
  restoreAvatar: (avatar: string | null, signal?: AbortSignal, options?: { fallbackOnTransient?: boolean }) => Promise<RestoredCloudAvatar>;
  setAvatar: (id: string, base64: string, assertCurrent: () => void) => Promise<void>;
  readModelChain(config: Record<string, unknown>): BotModelRoute[] | null;
  listMcpServers(): Promise<Array<{ id: string; name: string }>>;
  projectIo: CompanionProjectIo;
  restoreMemory: CompanionMaterializeHost['restoreMemory'];
  removeMemory: CompanionMaterializeHost['removeMemory'];
  applyRoutines?: CompanionMaterializeHost['applyRoutines'];
  applyLegacyTodos?: CompanionMaterializeHost['applyLegacyTodos'];
  upgradeArrived?: CompanionCloudHost['upgradeArrived'];
  commitImages(sessionId: string, urls: string[], fence: CompanionWriteFence): Promise<{ failed: number }>;
  insertHistory(sessionId: string, body: { clientId: string; role: 'user' | 'assistant'; createdAt: number; content: unknown }, fence: CompanionWriteFence): Promise<unknown>;
  flushAssistantSamplingMetadata(sessionId: string): Promise<boolean>;
  getAssistantSamplingRuntimeId(sessionId: string): string | null;
  onProfileChanged(botId: string): void;
  onWorkbenchChanged?(botId: string): void;
  onLocalChange?: CompanionCloudHost['onLocalChange'];
  resolveBlob(url: string): { absPath: string; mimeType: string };
  parseBlobUrl(url: string): { hash: string } | null;
  deliverToCanonical: CompanionCloudHost['deliverToCanonical'];
  ensureCanonicalSession: CompanionMaterializeHost['ensureCanonicalSession'];
  discardInvitationWelcome?: (sessionId: string) => Promise<boolean>;
  rebuildContext: CompanionMaterializeHost['rebuildContext'];
  isTurnActive?: (sessionId: string) => boolean | Promise<boolean>;
  listDevices: () => Promise<DeviceLinkDeviceView[]>;
  readDeviceDirectory?: CompanionCloudHost['readDeviceDirectory'];
  probeCompanionCloud?: (deviceId: string) => Promise<boolean>;
  receiveCompanionVersion?: CompanionCloudHost['receiveCompanionVersion'];
  hasClaimedInput?: (botId: string) => boolean;
  homeLink?: CompanionCloudHost['homeLink'];
  selfDeviceId?: () => string | null;
  stopTurn?: (sessionId: string) => Promise<void>;
  log?: CompanionLog;
}

export function createCompanionValuesReader(ports: Pick<CompanionCloudHostPorts, 'listMcpServers' | 'readModelChain' | 'projectIo'>) {
  const readMcpServerNames = createMcpServerNamesReader(ports.listMcpServers, activeOwnerScopeKey);
  return async function readCompanionValues(botId: string, selfDeviceId: string | null = null): Promise<CompanionPreferenceValue[]> {
    const userDataDir = ownerScopedUserDataPath();
    const [row] = await getDbClient().drizzle
      .select({ displayName: botProfiles.displayName, description: botProfiles.description, capabilities: botProfileVersions.capabilitiesJson })
      .from(botProfiles)
      .leftJoin(botProfileVersions, and(eq(botProfileVersions.botId, botProfiles.id), eq(botProfileVersions.version, botProfiles.currentVersion)))
      .where(eq(botProfiles.id, botId)).limit(1);
    if (!row) return [];
    await assertWorkspaceMoveReady(userDataDir, botId);
    // Strict: an unreadable SOUL/USER/prompt file aborts the cycle instead of uploading it as empty.
    const folder = await readBotProfileFolder(userDataDir, botId, { strict: true });
    // Which preset it was made from: every computer can then tell the copies of Cindy apart from a
    // teammate that is only named Cindy (the merge never goes by name).
    const templateId = profileTemplateId(row.capabilities, folder.identitySource);
    const values: CompanionPreferenceValue[] = [{ key: COMPANION_PROFILE_KEY, value: {
      name: row.displayName, description: row.description, soul: folder.identitySource,
      systemPrompt: folder.systemPromptOverride, user: folder.userContextSource, ...(templateId ? { templateId } : {}),
    } }];
    // The setup that means the same on any computer. A record that cannot be read keeps its cloud
    // value (the uploader never tombstones what was merely unreadable).
    // Whether it is a V2 teammate decides where its memories and skills are: unknown, they are not read.
    let projectMode: boolean | null = null;
    try {
      const config = JSON.parse(row.capabilities ?? '{}') as unknown;
      if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('CAPABILITIES_UNREADABLE');
      projectMode = readBotProjectMode(config as Record<string, unknown>);
      // Names of this computer's own MCP servers, so a computer without them can still say which one it is.
      const mcpNames = await readMcpServerNames();
      values.push({ key: COMPANION_CAPABILITIES_KEY, value: portableCompanionCapabilities(
        config as Record<string, unknown>, ports.readModelChain(config as Record<string, unknown>), mcpNames) });
    } catch { values.push({ key: COMPANION_CAPABILITIES_KEY, value: null, unread: true }); }
    if (projectMode === null) {
      // Read from the wrong place they would look deleted: their cloud values stay until it is known.
      for (const key of [COMPANION_MEMORY_PREFIX, COMPANION_SKILL_PREFIX, COMPANION_SKILL_FILES_PREFIX, COMPANION_PROJECT_RULES_KEY, COMPANION_PROJECT_CARRYOVER_KEY, COMPANION_AUTOMATION_PREFIX]) {
        values.push({ key, value: null, unread: true });
      }
    } else await readMemoriesAndSkills(values, userDataDir, botId, projectMode);
    // The workbench moves with the companion too (cloud-companions.md §2). It is read separately:
    // when it cannot be read now its cloud value stays untouched instead of stopping the profile and
    // memories. Routines no longer go up: a teammate's scheduled work is its project's automations.
    // This computer's earlier routine rows are tombstoned by the uploader (the prefix stays owned).
    const part = async (prefix: string, read: () => Promise<CompanionPreferenceValue[]>) => {
      try { values.push(...await read()); } catch { values.push({ key: prefix, value: null, unread: true }); }
    };
    if (selfDeviceId) await part(COMPANION_WORKBENCH_KEY, async () => {
      const workbench = await readCompanionWorkbench(userDataDir, botId, selfDeviceId);
      return workbench.directories.length || Object.keys(workbench.tasks).length ? [{ key: COMPANION_WORKBENCH_KEY, value: workbench }] : [];
    });
    // A V2 teammate's project rules and automations (project.ts); its other project files stay here.
    if (projectMode !== null) {
      const workspace = path.join(botProfileDir(userDataDir, botId), 'workspace');
      const isProject = projectMode;
      values.push(...await readProjectValues(botId, { ...ports.projectIo, projectDir: async () => isProject ? workspace : null }, selfDeviceId));
    }
    // Readers may return empty on ENOENT. A lost volume during the read must not
    // turn the snapshot into deletion requests for this companion's cloud data.
    await assertWorkspaceMoveReady(userDataDir, botId);
    return values;
  }
}

function skillSourceValue(skill: { slug: string; source: string; enabled: boolean }): CompanionPreferenceValue {
  return { key: `${COMPANION_SKILL_PREFIX}${skill.slug}`, value: {
    slug: skill.slug, content: skill.source, ...(skill.enabled ? {} : { enabled: false }),
  } };
}

async function readMemoriesAndSkills(values: CompanionPreferenceValue[], userDataDir: string, botId: string, projectMode: boolean): Promise<void> {
  // A V2 teammate's memories are its project's (the same keys, so older computers still read them).
  // A read error aborts this cycle, so the uploader never tombstones memories it failed to read.
  for (const { filename, content } of await readTeammateMemories(await teammateMemoryDirs(userDataDir, botId, projectMode))) {
    values.push({ key: `${COMPANION_MEMORY_PREFIX}${filename}`, value: { filename, content } });
  }
  // Strict too: a skill that cannot be read must not look deleted (the uploader would tombstone it).
  for (const skill of await listBotSkillSourcesForBot(botId)) {
    values.push(skillSourceValue(skill));
    const files = await listBotSkillFilesForBot(botId, skill.slug, skill.enabled);
    if (files.length) values.push({ key: `${COMPANION_SKILL_FILES_PREFIX}${skill.slug}`, value: null, localFiles: files });
  }
}

/** The SKILL.md as stored, so native frontmatter (tools, invocation, …) moves with the companion. */
async function readSkillContent(botId: string, slug: string): Promise<string | null> {
  return readBotSkillSourceForBot(botId, slug);
}

type MaterializeLocal = Omit<CompanionMaterializeHost, 'latestRows'>;

function createMaterializer(input: CompanionCloudHostPorts): MaterializeLocal {
  return {
    applyRoutines: input.applyRoutines,
    applyLegacyTodos: input.applyLegacyTodos,
    applyProjectRules: async (botId, content, fence) => {
      fence.assertCurrent();
      await applyProjectRules({ botId, content, io: input.projectIo, assertCurrent: fence.assertCurrent, ...(input.log ? { log: input.log } : {}) });
    },
    applyProjectCarryover: async (botId, content, fence) => {
      fence.assertCurrent();
      await applyProjectCarryover({ botId, content, io: input.projectIo, assertCurrent: fence.assertCurrent });
    },
    mergeProjectRules: async (botId, from, content, fence) => {
      fence.assertCurrent();
      await mergeProjectRules({ botId, from, content, io: input.projectIo, assertCurrent: fence.assertCurrent, ...(input.log ? { log: input.log } : {}) });
    },
    applyAutomations: async (botId, rows, fence) => {
      fence.assertCurrent();
      return applyProjectAutomations({ botId, rows, io: input.projectIo, selfDeviceId: input.selfDeviceId?.() ?? null,
        assertCurrent: fence.assertCurrent, ...(input.log ? { log: input.log } : {}) });
    },
    applyWorkbench: async (botId, value, fence, options) => {
      const self = input.selfDeviceId?.();
      if (!self) throw new Error('DEVICE_UNKNOWN');
      fence.assertCurrent();
      await mergeCompanionWorkbench(ownerScopedUserDataPath(), botId, self, value, { ...options, assertCurrent: fence.assertCurrent });
      fence.assertCurrent();
      input.onWorkbenchChanged?.(botId);
    },
    readProfile: async botId => {
      const [row] = await getDbClient().drizzle
        .select({ status: botProfiles.status, displayName: botProfiles.displayName, description: botProfiles.description })
        .from(botProfiles).where(eq(botProfiles.id, botId)).limit(1);
      return row ?? null;
    },
    findConflictingCindy,
    // Normal creation path: no invitation, no generated persona, the new home's default model.
    createProfile: async ({ id, name, description, identitySource, userContextSource, avatar, templateId, fallbackOnTransient }, fence) => {
      await assertCompanionIdentity({ findConflictingCindy }, id, templateId, fence);
      const restored = await input.restoreAvatar(avatar, fence.signal, { fallbackOnTransient });
      fence.assertCurrent();
      try {
        await input.createProfile({ id, name: name.slice(0, 200), description, identitySource, userContextSource,
          ...('portable' in restored ? { avatar: restored.portable } : { avatarImageBase64: restored.imageBase64 }) },
        { templateId, allowSameName: true, assertCurrent: fence.assertCurrent, avatarFallback: 'fallback' in restored && restored.fallback === true });
      } catch (error) {
        // A Cindy may have been created while the avatar was downloading. The transaction
        // still rejects it atomically; translate that conflict without weakening its guard.
        if ((error as { code?: unknown })?.code === 'ALREADY_EXISTS') {
          await assertCompanionIdentity({ findConflictingCindy }, id, templateId, fence);
        }
        throw error;
      }
    },
    updateProfile: async ({ id, name, description, identitySource, userContextSource, avatar, templateId, fallbackOnTransient }, fence) => {
      await assertCompanionIdentity({ findConflictingCindy }, id, templateId, fence);
      const restored = await input.restoreAvatar(avatar, fence.signal, { fallbackOnTransient });
      fence.assertCurrent();
      try {
        await input.updateProfile({ id, name: name.slice(0, 200), enabled: true,
          ...(description !== undefined ? { description } : {}),
          ...(identitySource !== undefined ? { identitySource } : {}),
          ...(userContextSource !== undefined ? { userContextSource } : {}),
          ...('portable' in restored ? { avatar: restored.portable } : {}) }, undefined, undefined,
        { templateId, replacesUnfinishedMeeting: true, allowSameName: true, assertCurrent: fence.assertCurrent,
          avatarFallback: 'portable' in restored ? restored.fallback === true : undefined });
      } catch (error) {
        if ((error as { code?: unknown })?.code === 'ALREADY_EXISTS') {
          await assertCompanionIdentity({ findConflictingCindy }, id, templateId, fence);
        }
        throw error;
      }
      if ('imageBase64' in restored) {
        await input.setAvatar(id, restored.imageBase64, fence.assertCurrent);
      }
      // The meeting record is gone, so no new greeting can be queued; one an unfinished meeting
      // already queued (even one restored from the crash snapshot) must not go out on the owner's
      // first message. Not tied to the record, so a retry that finds it already gone still clears it.
      if (input.discardInvitationWelcome) {
        const [row] = await getDbClient().drizzle.select({ sessionId: botProfiles.canonicalSessionId })
          .from(botProfiles).where(eq(botProfiles.id, id)).limit(1);
        fence.assertCurrent();
        if (row?.sessionId) {
          // Best effort: an unreadable queue must not fail a take-over that otherwise works.
          const cleared = await input.discardInvitationWelcome(row.sessionId).catch(() => false);
          fence.assertCurrent();
          if (!cleared) input.log?.warn('Queued invitation welcome could not be cleared', { sessionId: row.sessionId });
        }
      }
    },
    applyCapabilities: async (botId, value, fence) => {
      // The companion follows this computer's default model (companionCapabilitiesPatch).
      fence.assertCurrent();
      const patch = companionCapabilitiesPatch(value);
      if (Object.keys(patch).length || value.gender) {
        await input.updateProfile({ id: botId, capabilities: patch, ...(value.gender ? { gender: value.gender } : {}) }, undefined, undefined, { assertCurrent: fence.assertCurrent });
      }
      // No 'model' notice any more: the companion is not losing a model it could have kept, it follows the default.
      const notices: CompanionArrivalNotice[] = [];
      return notices;
    },
    writeSystemPrompt: async (botId, text, fence) => {
      const root = ownerScopedUserDataPath();
      fence.assertCurrent();
      await writeBotProfileFolder(root, botId, { systemPromptOverride: text }, { assertCurrent: fence.assertCurrent });
    },
    backupProfileSource: async (botId, value, fence) => {
      const target = ownerScopedUserDataPath('companion-cloud-backups', `profile-repair-${randomUUID()}`);
      fence.assertCurrent();
      await fs.mkdir(target, { recursive: true, mode: 0o700 });
      fence.assertCurrent();
      await fs.writeFile(path.join(target, 'profile.json'), JSON.stringify({ botId, profile: value }), { flag: 'wx', mode: 0o600 });
      fence.assertCurrent();
    },
    backupHome: async (botId, fence) => {
      const source = botProfileDir(ownerScopedUserDataPath(), botId);
      const target = ownerScopedUserDataPath('companion-cloud-backups', `${path.basename(source)}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
      fence.assertCurrent();
      // Only a missing folder means "nothing to back up"; any other error stops the take-over.
      try { await fs.access(source); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
      fence.assertCurrent();
      try {
        // Identity, prompt, user file, memories and skills; the work folder stays where it is.
        await fs.cp(source, target, { recursive: true, filter: from => path.relative(source, from).split(path.sep)[0] !== 'workspace' });
        fence.assertCurrent();
        // A V2 teammate's memories, skills and rules live in its project: they are replaced too.
        await backupTeammateProject(ownerScopedUserDataPath(), botId, target, fence.assertCurrent);
        fence.assertCurrent();
      } catch (error) {
        await fs.rm(target, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
      return target;
    },
    readMemory: async (botId, filename) => {
      if (path.basename(filename) !== filename) return null;
      // Where the memory service writes it (a V2 teammate's project memory), so a restore compares
      // with what it would replace. Only a missing file is "no memory"; other errors keep the
      // take-over demoted for a retry.
      return readTeammateMemory(await teammateStoreMemoryDirs(ownerScopedUserDataPath(), botId), filename);
    },
    restoreMemory: input.restoreMemory,
    removeMemory: input.removeMemory,
    readSkill: readSkillContent,
    saveSkill: async (botId, slug, content, enabled, fence) => {
      fence.assertCurrent();
      await saveBotSkillSourceForBot(botId, slug, content, { enabled, assertCurrent: fence.assertCurrent });
    },
    removeSkill: async (botId, slug, fence) => {
      fence.assertCurrent();
      await deleteBotSkillForBot(botId, slug, { assertCurrent: fence.assertCurrent });
    },
    readSkillFiles: (botId, slug) => readBotSkillFilesForBot(botId, slug),
    applySkillFiles: (botId, slug, files, fetch, options, fence) => {
      fence.assertCurrent();
      return applyBotSkillFilesForBot(botId, slug, files, fetch, { ...options, assertCurrent: fence.assertCurrent });
    },
    ensureCanonicalSession: input.ensureCanonicalSession,
    // Rewound and deleted rows are included (`removed`): removed here means never re-imported.
    localMessageTimes: async (sessionId, fromMs) => (await getDbClient().drizzle
      .select({ role: messages.role, createdAt: messages.createdAt, clientId: messages.clientId, rewindAt: messages.rewindAt }).from(messages)
      .where(and(eq(messages.sessionId, sessionId), inArray(messages.role, ['user', 'assistant', 'message_tombstone']), gte(messages.createdAt, fromMs))))
      .map(row => ({ role: row.role, createdAt: row.createdAt, clientId: row.clientId,
        ...(row.rewindAt !== null || row.role === 'message_tombstone' ? { removed: true } : {}) })),
    // Same row shape as ordinary messages; the client id keeps it out of the mirror.
    insertHistory: async (sessionId, row, fence) => {
      fence.assertCurrent();
      // Files brought from the room open like any attachment of the message.
      const files = row.attachments ?? [];
      const images = files.flatMap(file => file.url ? [{ url: file.url, mimeType: file.mimeType, originalName: file.name, size: file.size }] : []);
      const others = files.flatMap(file => !file.url && file.path ? [{ name: file.name, path: file.path }] : []);
      // The room's image copies were cached only: they belong to this task before the message is
      // written. A failed commit fails the import while the message is still absent, so the retry
      // downloads and commits again instead of treating it as imported with recyclable images.
      if (images.length) {
        const commit = await input.commitImages(sessionId, images.map(image => image.url), fence);
        if (commit.failed > 0) throw new Error('HISTORY_IMAGE_COMMIT_FAILED');
        fence.assertCurrent();
      }
      await input.insertHistory(sessionId, { clientId: row.clientId, role: row.role, createdAt: row.createdAt,
        // An assistant row holds its reply as a plain string, like every other reply the chat shows.
        content: row.role === 'user' ? { text: row.text, images, files: others } : replyTextWithFiles(row.text, files) }, fence);
    },
    rebuildContext: input.rebuildContext,
  };
}

/** The folders a task's own files live in (its work folder); none for a deleted or remote task. */
async function readTaskFileRoots(sessionId: string): Promise<string[]> {
  const [session] = await getDbClient().drizzle
    .select({ id: sessions.id, workingDir: sessions.workingDir, sdkSessionId: sessions.sdkSessionId, agentKind: sessions.agentKind,
      remoteHostId: sessions.remoteHostId, status: sessions.status, clearedAt: sessions.clearedAt })
    .from(sessions).where(eq(sessions.id, sessionId)).limit(1);
  return session ? taskImageRoots(session) : [];
}

/** A media blob this task may read and this computer still has (the reply only names its address). */
async function readReplyBlob(input: CompanionCloudHostPorts, url: string, sessionId: string): Promise<{ mimeType: string; size: number } | null> {
  const blob = input.parseBlobUrl(url);
  if (!blob || !await sessionCanRead(blob.hash, sessionId, getDbClient().drizzle)) return null;
  const { absPath, mimeType } = input.resolveBlob(url);
  const stat = await fs.stat(absPath);
  return stat.isFile() ? { mimeType, size: stat.size } : null;
}

export async function readMirrorRowsAfter(sessionId: string, cursor: CompanionMirrorCursor, limit: number): Promise<CompanionMirrorRow[]> {
  return getDbClient().drizzle.select(mirrorColumns).from(messages)
    .where(and(visibleRows(sessionId), or(gt(messages.createdAt, cursor.createdAt),
      and(eq(messages.createdAt, cursor.createdAt), gt(messages.id, cursor.id)))))
    .orderBy(asc(messages.createdAt), asc(messages.id)).limit(limit);
}

/** Rows older than `cursor`, newest first: walking a conversation back a page at a time. */
export async function readMirrorRowsBefore(sessionId: string, cursor: CompanionMirrorCursor, limit: number): Promise<CompanionMirrorRow[]> {
  return getDbClient().drizzle.select(mirrorColumns).from(messages)
    .where(and(visibleRows(sessionId), or(lt(messages.createdAt, cursor.createdAt),
      and(eq(messages.createdAt, cursor.createdAt), lt(messages.id, cursor.id)))))
    .orderBy(desc(messages.createdAt), desc(messages.id)).limit(limit);
}

export async function readLatestMirrorRows(sessionId: string, limit: number,
  options: { excludeClientIdPrefix?: string } = {}): Promise<CompanionMirrorRow[]> {
  const prefix = options.excludeClientIdPrefix;
  return getDbClient().drizzle.select(mirrorColumns).from(messages)
    .where(prefix ? and(visibleRows(sessionId), or(isNull(messages.clientId), sql`substr(${messages.clientId}, 1, ${prefix.length}) <> ${prefix}`)) : visibleRows(sessionId))
    .orderBy(desc(messages.createdAt), desc(messages.id)).limit(limit);
}

/** Every live task the companion runs in: its main task, group lanes and delegations. */
async function companionSessionIds(botId: string): Promise<string[]> {
  const rows = await getDbClient().drizzle.select({ sessionId: botSessionLinks.sessionId }).from(botSessionLinks)
    .where(and(eq(botSessionLinks.botId, botId), isNull(botSessionLinks.archivedAt)));
  return rows.map(row => row.sessionId);
}

export function createCompanionCloudHostCore(input: CompanionCloudHostPorts): CompanionCloudHost {
  const readCompanionValues = createCompanionValuesReader(input);
  // Every reader (send guards, routines, lists) sees only the active owner's homes, and that
  // owner's persisted demotion, even before its Chat Server instance has started.
  companionHomes.bindOwner(activeOwnerScopeKey, () => companionShadowStore().read());
  const samplingRows = async (sessionId: string, read: () => Promise<CompanionMirrorRow[]>) => {
    if (!await input.flushAssistantSamplingMetadata(sessionId)) throw new Error('COMPANION_STILL_CHANGING');
    const samplingRuntimeId = input.getAssistantSamplingRuntimeId(sessionId);
    const rows = await read();
    if (input.getAssistantSamplingRuntimeId(sessionId) !== samplingRuntimeId) throw new Error('COMPANION_STILL_CHANGING');
    return rows.map(row => ({ ...row, samplingRuntimeId }));
  };
  return {
    homes: companionHomes,
    retireLocalCopy: async (botId, current) => {
      if (!current()) throw new Error('OWNER_CHANGED');
      const client = getDbClient();
      const { changed } = await client.tx<{ changed: boolean }>('bots.retireCloudCopy', { botId, at: Date.now() });
      if (current() && changed) input.onProfileChanged(botId);
    },
    openState: (endpoint, humanActorId, current) => createCompanionCloudState({
      filePath: ownerScopedUserDataPath('companion-cloud',
        `${createHash('sha256').update(`${endpoint}\n${humanActorId}`).digest('hex')}.json`),
      current, log: input.log,
    }),
    async hasProjectAutomations(botId) {
      const owner = activeOwnerScopeKey();
      const db = getDbClient().drizzle;
      const workingDir = await input.projectIo.projectDir(botId);
      if (!workingDir || activeOwnerScopeKey() !== owner) return false;
      const [plan] = await db.select({ id: schedules.id }).from(schedules)
        .where(and(eq(schedules.source, 'project'), eq(schedules.workingDir, workingDir))).limit(1);
      return !!plan && activeOwnerScopeKey() === owner;
    },
    readValues: async (botId, scope) => {
      if (scope !== 'skills') return readCompanionValues(botId, input.selfDeviceId?.() ?? null);
      const userDataDir = ownerScopedUserDataPath();
      await assertWorkspaceMoveReady(userDataDir, botId);
      const skills = await listBotSkillSourcesForBot(botId);
      await assertWorkspaceMoveReady(userDataDir, botId);
      return skills.map(skillSourceValue);
    },
    repairProfileSources: async (botId, fields, values, fence) => {
      fence.assertCurrent();
      const userDataDir = ownerScopedUserDataPath();
      const corrections = fields.map(({ field, source }) => {
        const value = values[field];
        if (typeof value !== 'string') throw new CompanionProfileRepairError('invalid');
        return { field, source, value: value.trim() };
      });
      const readUnchanged = async () => {
        fence.assertCurrent();
        const folder = await readBotProfileFolder(userDataDir, botId, { strict: true });
        fence.assertCurrent();
        // A failed save may already have written the other field. Accept only the original
        // or this approved correction, never a newer edit made while the draft was open.
        if (corrections.some(({ field, source, value }) => folder[field] !== source && folder[field] !== value))
          throw new CompanionProfileRepairError('changed');
        return folder;
      };
      // Reuse the normal writer's profile-version CAS. Only the rejected fields are in the
      // patch; later name/avatar/capability changes and all memory/skill files stay untouched.
      await input.updateProfile({ id: botId, ...values }, undefined, async () => { await readUnchanged(); }, { assertCurrent: fence.assertCurrent });
      const saved = await readUnchanged();
      // The normal writer tolerates folder I/O errors after committing the DB. On retry its
      // DB diff can be empty, so finish only the missing file writes and propagate any error.
      const pending = corrections.filter(({ field, value }) => saved[field] !== value);
      if (pending.length) {
        await writeBotProfileFolder(
          userDataDir,
          botId,
          Object.fromEntries(pending.map(({ field, value }) => [field, value])),
          { assertCurrent: fence.assertCurrent },
        );
        const verified = await readUnchanged();
        if (corrections.some(({ field, value }) => verified[field] !== value)) throw new Error('PROFILE_REPAIR_WRITE_FAILED');
      }
      fence.assertCurrent();
    },
    hasLocalData: async botId => {
      const db = getDbClient().drizzle;
      return companionHasLocalData({
        hasProfile: async () => (await db.select({ id: botProfiles.id }).from(botProfiles)
          .where(eq(botProfiles.id, botId)).limit(1)).length > 0,
        // No status filter: archived links count.
        hasTaskLink: async () => (await db.select({ id: botSessionLinks.id }).from(botSessionLinks)
          .where(eq(botSessionLinks.botId, botId)).limit(1)).length > 0,
        directory: botProfileDir(ownerScopedUserDataPath(), botId),
        owner: activeOwnerScopeKey,
      });
    },
    // No main task yet is nothing to sync; conflicting ones are not: syncing, a hand-over and a merge
    // must stop rather than count this computer's history as sent.
    canonicalSession: async botId => {
      const resolved = await resolveBotCanonicalSession(botId);
      if (resolved.status === 'conflict') throw new Error('COMPANION_TASK_CONFLICT');
      return resolved.status === 'resolved' ? resolved.sessionId : null;
    },
    rowsAfter: (sessionId, cursor, limit) => samplingRows(sessionId, () => readMirrorRowsAfter(sessionId, cursor, limit)),
    latestRows: (sessionId, limit, options) => samplingRows(sessionId, () => readLatestMirrorRows(sessionId, limit, options)),
    replyAttachments: (_botId, sessionId, row, text) => replyArtifactAttachments(row, text, sessionId, {
      roots: readTaskFileRoots,
      blob: (url, sessionId) => readReplyBlob(input, url, sessionId),
      turnImages: (sessionId, row) => readTurnImageUrls(getDbClient().drizzle, sessionId, row),
      maxBytes: MIRROR_ATTACHMENT_MAX_BYTES,
      ...(input.log ? { log: input.log } : {}),
    }),
    deliverToCanonical: input.deliverToCanonical,
    ...(input.onLocalChange ? { onLocalChange: input.onLocalChange } : {}),
    materializer: createMaterializer(input),
    upgradeArrived: input.upgradeArrived,
    listDevices: input.listDevices,
    ...(input.readDeviceDirectory ? { readDeviceDirectory: input.readDeviceDirectory } : {}),
    ...(input.isTurnActive || input.hasClaimedInput ? { isBotBusy: async (botId: string) => {
      if (input.hasClaimedInput?.(botId)) return true;
      const active = input.isTurnActive;
      return !!active && (await Promise.all((await companionSessionIds(botId)).map(active))).some(Boolean);
    } } : {}),
    ...(input.isTurnActive && input.stopTurn ? { stopBotTurns: async (botId: string, shouldContinue?: () => boolean) => {
      if (shouldContinue && !shouldContinue()) return;
      await Promise.all((await companionSessionIds(botId)).map(async sessionId => {
        if (shouldContinue && !shouldContinue()) return;
        if (await input.isTurnActive!(sessionId)) {
          if (shouldContinue && !shouldContinue()) return;
          await input.stopTurn!(sessionId);
        }
      }));
    } } : {}),
    ...(input.probeCompanionCloud ? { probeCompanionCloud: input.probeCompanionCloud } : {}),
    ...(input.receiveCompanionVersion ? { receiveCompanionVersion: input.receiveCompanionVersion } : {}),
    ...(input.homeLink ? { homeLink: input.homeLink } : {}),
    installationId: companionInstallationId,
    shadows: companionShadowStore(),
  };
}
