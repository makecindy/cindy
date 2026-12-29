import type { CompanionMirrorCursor, CompanionMirrorRow } from './mirror.js';
import { correctedProfile, CompanionProfileRepairError, type ProfileCorrection } from './profileRepair.js';
import { validateCompanionProfileSources } from '../../shared/botProfileSources.js';
import { missingBotModelError } from '../../shared/ipc-errors.js';
import { BOT_TEMPLATE_PRESET_AVATARS, CINDY_DEFAULT_IDENTITY } from '../../shared/botTemplatePreset.js';
import { COMPANION_HISTORY_CLIENT_PREFIX } from './mirror.js';
import { parseCompanionCapabilities, type CompanionArrivalNotice, type CompanionCapabilitiesValue } from './capabilities.js';
import { directRoomSourceId } from './directRoom.js';
import { isCindyCompanion } from './merge.js';
import { readAllRoomMessages, readRecentRoomMessages } from './room.js';
import { isRemovableSkillName, isRestorableSkillName, type SkillRestorePlan } from '../maker-ipc/botSkillStore.js';
import type { BotSkillFile } from '../maker-ipc/botSkillFiles.js';
import { companionSkillFileFetch, parseCompanionSkillFiles } from './skillFiles.js';
import type { CompanionBotState, CompanionCloudState } from './state.js';
import { readCompanionRowsWithVersions, storedValueHash, type CompanionCloudKeyVersion, type CompanionStore } from './store.js';
import { errorCode, isOversizedMemoryRestoreError, isTransientAttachmentFailure, type CompanionApi, type CompanionAutomationRestoreResult, type CompanionLog, structuredErrorCode } from './types.js';
import {
  COMPANION_AUTOMATION_PREFIX, COMPANION_CAPABILITIES_KEY, COMPANION_MEMORY_PREFIX, COMPANION_PROFILE_KEY, COMPANION_PROJECT_CARRYOVER_KEY,
  COMPANION_PROJECT_RULES_KEY, COMPANION_ROUTINE_PREFIX, COMPANION_SESSION_CLEAR_KEY, COMPANION_SKILL_FILES_PREFIX, COMPANION_SKILL_PREFIX,
  COMPANION_TODO_PREFIX, COMPANION_WORKBENCH_KEY, TOMBSTONE_HASH, isCompanionProfileSnapshot, parseCompanionSessionClear, valueHash,
} from './uploader.js';

export interface CompanionLocalProfile { status: string; displayName: string; description: string }

export class CompanionRestoreBlockedError extends Error {
  override readonly name = 'CompanionRestoreBlockedError';
  constructor(readonly versions: ReadonlyMap<string, CompanionCloudKeyVersion>) {
    super('RESTORE_BLOCKED_OVERSIZED_MEMORY');
  }
}

export interface CompanionWriteFence {
  assertCurrent: () => void;
  signal?: AbortSignal;
}

export interface CompanionMaterializeHost {
  readProfile: (botId: string) => Promise<CompanionLocalProfile | null>;
  findConflictingCindy?: (botId: string) => Promise<string | null>;
  createProfile: (input: {
    id: string; name: string; description: string; identitySource: string; userContextSource: string; avatar: string | null;
    templateId?: string;
    fallbackOnTransient?: boolean;
  }, fence: CompanionWriteFence) => Promise<void>;
  updateProfile: (input: {
    id: string; name: string; description?: string; identitySource?: string; userContextSource?: string; avatar: string | null;
    templateId?: string;
    fallbackOnTransient?: boolean;
  }, fence: CompanionWriteFence) => Promise<void>;
  applyCapabilities?: (botId: string, value: CompanionCapabilitiesValue, fence: CompanionWriteFence) => Promise<CompanionArrivalNotice[]>;
  writeSystemPrompt: (botId: string, text: string, fence: CompanionWriteFence) => Promise<void>;
  backupHome?: (botId: string, fence: CompanionWriteFence) => Promise<string | null>;
  backupProfileSource?: (botId: string, value: unknown, fence: CompanionWriteFence) => Promise<void>;
  readMemory: (botId: string, filename: string) => Promise<string | null>;
  restoreMemory: (botId: string, filename: string, raw: string, fence: CompanionWriteFence) => Promise<void>;
  removeMemory: (botId: string, filename: string, fence: CompanionWriteFence) => Promise<void>;
  checkSkillRestore?: (
    botId: string,
    liveNames: readonly string[],
    tombstoneNames: readonly string[],
    skillFileTombstoneNames?: readonly string[],
  ) => Promise<SkillRestorePlan>;
  checkSkillSeparate?: (botId: string, deleted: string, live: string) => Promise<boolean>;
  readSkill: (botId: string, slug: string) => Promise<string | null>;
  saveSkill: (botId: string, slug: string, content: string, enabled: boolean, fence: CompanionWriteFence, restore?: boolean) => Promise<void>;
  removeSkill: (botId: string, slug: string, fence: CompanionWriteFence) => Promise<void>;
  readSkillFiles?: (botId: string, slug: string) => Promise<BotSkillFile[]>;
  applySkillFiles?: (botId: string, slug: string, files: BotSkillFile[], fetch: (file: BotSkillFile) => Promise<string | null>,
    options: { removeOthers: boolean; keep?: string[] }, fence: CompanionWriteFence) => Promise<string[]>;
  applyRoutines?: (botId: string, routines: unknown[], remove: string[], fence: CompanionWriteFence) => Promise<void>;
  applyWorkbench?: (botId: string, value: unknown, fence: CompanionWriteFence, options?: { replace?: boolean }) => Promise<void>;
  applyProjectRules?: (botId: string, content: string, fence: CompanionWriteFence) => Promise<void>;
  applyAutomations?: (botId: string, rows: Array<{ id: string; value: unknown }>, fence: CompanionWriteFence) =>
    Promise<ReadonlyMap<string, CompanionAutomationRestoreResult> | void>;
  mergeProjectRules?: (botId: string, from: string, content: string, fence: CompanionWriteFence) => Promise<void>;
  applyProjectCarryover?: (botId: string, content: string, fence: CompanionWriteFence) => Promise<void>;
  applyLegacyTodos?: (botId: string, todos: unknown[], fence: CompanionWriteFence) => Promise<void>;
  ensureCanonicalSession: (
    botId: string,
    fence: CompanionWriteFence,
    options?: { allowMissingModel?: boolean },
  ) => Promise<string | { sessionId: string; missingModel?: boolean }>;
  localMessageTimes: (sessionId: string, fromMs: number) => Promise<Array<{ role: string; createdAt: number; clientId: string; removed?: boolean }>>;
  sessionClearedAt?: (sessionId: string) => Promise<number | null>;
  applySessionClearedAt?: (sessionId: string, clearedAtMs: number, fence: CompanionWriteFence) => Promise<boolean>;
  latestContextRebuildAt?: (sessionId: string) => Promise<number | null>;
  insertHistory: (sessionId: string, row: {
    clientId: string; role: 'user' | 'assistant'; text: string; createdAt: number;
    attachments?: CompanionHistoryAttachment[];
    expectedClearBoundaryMs?: number | null;
  }, fence: CompanionWriteFence) => Promise<void>;
  rebuildContext: (sessionId: string, fence: CompanionWriteFence) => Promise<'rebuilt' | 'busy'>;
  latestRows: (sessionId: string, limit: number, options?: { excludeClientIdPrefix?: string }) => Promise<CompanionMirrorRow[]>;
}

export interface CompanionHistoryAttachment {
  name: string; category: string; mimeType: string; size: number; url: string | null; path: string | null;
}

export type CompanionRoomDownload = (roomId: string, mediaId: string, options?: { assertWritable(): void }) => Promise<CompanionHistoryAttachment>;

export interface CompanionMaterializeActor { id: string; externalId: string; name: string; avatar: string | null }

export interface CompanionMaterializeResult {
  created: boolean;
  inserted: number;
  rebuild: 'rebuilt' | 'skipped';
  backup?: string | null;
  notices: CompanionArrivalNotice[];
}

const text = (value: unknown) => typeof value === 'string' ? value : undefined;
const record = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const noFence: CompanionWriteFence = { assertCurrent: () => undefined };

export class CompanionIdentityConflict extends Error {
  constructor(readonly conflictingBotId: string) { super('LOCAL_CINDY_CONFLICT'); }
}

export async function assertCompanionIdentity(
  host: Pick<CompanionMaterializeHost, 'findConflictingCindy'>,
  botId: string, templateId: unknown, fence: CompanionWriteFence,
): Promise<void> {
  fence.assertCurrent();
  if (templateId !== 'cindy' || !host.findConflictingCindy) return;
  const conflict = await host.findConflictingCindy(botId);
  fence.assertCurrent();
  if (conflict) throw new CompanionIdentityConflict(conflict);
}

export async function materializeCompanion(input: {
  api: CompanionApi;
  store?: CompanionStore;
  state: CompanionCloudState;
  host: CompanionMaterializeHost;
  actor: CompanionMaterializeActor;
  roomId: () => Promise<string>;
  fence?: CompanionWriteFence;
  log?: CompanionLog;
  onDemoted?: () => void;
  correction?: ProfileCorrection;
  allowMissingProfile?: boolean;
  resilient?: boolean;
  allowMissingModel?: boolean;
  download?: CompanionRoomDownload;
}): Promise<CompanionMaterializeResult> {
  const { api, state, host, actor, log } = input;
  const fence = input.fence ?? noFence;
  const step = async <T>(run: () => Promise<T>): Promise<T> => {
    fence.assertCurrent();
    const value = await run();
    fence.assertCurrent();
    return value;
  };
  const botId = actor.externalId;
  const { rows, versions: snapshotVersions } = await step(() => readCompanionRowsWithVersions(api, input.store, actor.id));
  const prefs = new Map(rows.map(row => [row.key, row]));
  const profileValue = prefs.get(COMPANION_PROFILE_KEY)?.value;
  const profileRowForRepair = prefs.get(COMPANION_PROFILE_KEY);
  let profile = isCompanionProfileSnapshot(profileValue) ? profileValue : null;
  const remember = (entry: CompanionBotState, key: string, value: { hash: string; revision: number }) => {
    const row = prefs.get(key);
    if (row?.fromStore) {
      const hash = value.hash === TOMBSTONE_HASH ? value.hash : storedValueHash(row.value, row.prefRevision ?? 0);
      entry.stored = { ...entry.stored, [key]: { hash, revision: value.revision, local: true, ...(row.prefRevision !== undefined ? { prefRevision: row.prefRevision } : {}) } };
      delete entry.prefs[key];
    } else {
      entry.prefs[key] = { ...value, local: true };
      if (entry.stored?.[key]) { const { [key]: _old, ...rest } = entry.stored; entry.stored = rest; }
    }
  };
  const known = state.bot(botId);
  const knownPrefs = known?.actorId === actor.id ? known.prefs : {};

  const local = await step(() => host.readProfile(botId));
  if (local?.status === 'deleting') throw new Error('PROFILE_DELETING');
  fence.assertCurrent();
  state.update(botId, actor.id, entry => {
    entry.demoted = true;
    delete entry.restoreReport;
  });
  input.onDemoted?.();
  const missingProfileFallback = !profile && input.allowMissingProfile === true;
  if (!profile && !missingProfileFallback) throw new Error('PROFILE_SNAPSHOT_MISSING');
  if (profile && input.correction && profileRowForRepair) profile = correctedProfile(profileRowForRepair, input.correction);
  if (profile) validateCompanionProfileSources(profile);
  const inferredCindy = missingProfileFallback && isCindyCompanion(botId, null);
  const templateId = profile ? text(record(profile)?.templateId) : (inferredCindy ? 'cindy' : undefined);
  await assertCompanionIdentity(host, botId, templateId, fence);
  if (input.correction && profile) {
    if (!host.backupProfileSource) throw new CompanionProfileRepairError('backup');
    try { await step(() => host.backupProfileSource!(botId, profileValue, fence)); }
    catch (error) {
      fence.assertCurrent();
      throw new CompanionProfileRepairError('backup');
    }
  }
  let backup: string | null | undefined;
  if (local && !(known?.actorId === actor.id && known.backedUp) && host.backupHome) {
    backup = await step(() => host.backupHome!(botId, fence));
    if (backup) log?.info?.('Companion local copy backed up before take-over', { actorId: actor.id, backup });
    state.update(botId, actor.id, entry => { entry.backedUp = true; });
  }
  const name = text(profile?.name)?.trim() || actor.name || local?.displayName || '伙伴';
  const fallbackOnTransient = input.resilient === true;
  const allowMissingModel = input.resilient === true || input.allowMissingModel === true;
  const restoredAvatar = actor.avatar ?? (isCindyCompanion(botId, profile) ? BOT_TEMPLATE_PRESET_AVATARS.cindy : null);
  if (!local) {
    await step(() => host.createProfile({ id: botId, name, description: text(profile?.description) ?? '',
      identitySource: profile ? (text(profile.soul) ?? '') : (inferredCindy ? CINDY_DEFAULT_IDENTITY : ''),
      userContextSource: text(profile?.user) ?? '', avatar: restoredAvatar,
      ...(templateId ? { templateId } : {}), ...(fallbackOnTransient ? { fallbackOnTransient: true } : {}) }, fence));
    state.update(botId, actor.id, entry => { entry.arrivalNotices = [...new Set([...(entry.arrivalNotices ?? []), 'permissions' as const])]; });
  } else {
    await step(() => host.updateProfile({ id: botId, name,
      ...(profile ? {
        description: text(profile.description),
        identitySource: text(profile.soul),
        userContextSource: text(profile.user),
      } : {}),
      avatar: restoredAvatar,
      ...(templateId ? { templateId } : {}), ...(fallbackOnTransient ? { fallbackOnTransient: true } : {}) }, fence));
  }
  const systemPrompt = text(profile?.systemPrompt);
  if (systemPrompt !== undefined) await step(() => host.writeSystemPrompt(botId, systemPrompt, fence));

  const applied = new Map<string, { hash: string; revision: number; clearedAtMs?: number }>();
  const profileRow = prefs.get(COMPANION_PROFILE_KEY);
  if (profileRow && profile) applied.set(COMPANION_PROFILE_KEY, { hash: valueHash(profileRow.value), revision: profileRow.revision });
  const failedKeys = new Set<string>();
  const permanentBlockedKeys = new Set<string>();
  const skippedAutomationKeys = new Map<string, CompanionAutomationRestoreResult>();
  const apply = async (kind: string, keys: readonly string[], run: () => Promise<void>) => {
    try { await run(); } catch (error) {
      if (errorCode(error) === 'OWNER_CHANGED') throw error;
      for (const key of keys) {
        failedKeys.add(key);
        if (kind === 'memory' && isOversizedMemoryRestoreError(error)) {
          permanentBlockedKeys.add(key);
        }
      }
      log?.warn('Companion content could not be restored', { actorId: actor.id, kind, code: errorCode(error) });
    }
  };
  const liveSkillNames = new Set<string>();
  const tombstoneSkillNames = new Set<string>();
  const tombstoneSkillFileNames = new Set<string>();
  for (const [key, row] of prefs) {
    if (key.startsWith(COMPANION_SKILL_PREFIX)) {
      const slug = key.slice(COMPANION_SKILL_PREFIX.length);
      if (row.value === null) tombstoneSkillNames.add(slug);
      else if (text(record(row.value)?.content) !== undefined) liveSkillNames.add(slug);
    } else if (key.startsWith(COMPANION_SKILL_FILES_PREFIX)) {
      const slug = key.slice(COMPANION_SKILL_FILES_PREFIX.length);
      if (row.value === null) tombstoneSkillFileNames.add(slug);
      else if (parseCompanionSkillFiles(row.value)) liveSkillNames.add(slug);
    }
  }
  let skillRestorePlanFailed = false;
  const isOwnerChange = (error: unknown) => ['OWNER_CHANGED', 'MIGRATION_OWNER_CHANGED'].includes(errorCode(error))
    || (error as { errorCode?: unknown } | null)?.errorCode === 'OWNER_SCOPE_CHANGED';
  const logSkillCheckFailure = (error: unknown) =>
    log?.warn('Companion skill directories could not be checked', { actorId: actor.id, code: structuredErrorCode(error) ?? 'READ_FAILED' });
  const skillRestorePlan: SkillRestorePlan = host.checkSkillRestore
    && (liveSkillNames.size || tombstoneSkillNames.size || tombstoneSkillFileNames.size)
    ? await step(() => host.checkSkillRestore!(
      botId,
      [...liveSkillNames],
      [...tombstoneSkillNames],
      [...tombstoneSkillFileNames],
    )).catch(error => {
      if (isOwnerChange(error)) throw error;
      skillRestorePlanFailed = true;
      logSkillCheckFailure(error);
      return { conflicts: new Set<string>(), skipTombstones: new Set<string>(), skipSkillFileTombstones: new Set<string>() };
    })
    : { conflicts: new Set<string>(), skipTombstones: new Set<string>(), skipSkillFileTombstones: new Set<string>() };
  const skillEntries: Array<[string, { value: unknown; revision: number }]> = [];
  for (const [key, row] of prefs) {
    const value = row.value;
    if (key.startsWith(COMPANION_MEMORY_PREFIX)) {
      const filename = key.slice(COMPANION_MEMORY_PREFIX.length);
      const content = text(record(value)?.content);
      await apply('memory', [key], async () => {
        const current = await host.readMemory(botId, filename);
        if (value === null) {
          if (current !== null) await step(() => host.removeMemory(botId, filename, fence));
          applied.set(key, { hash: TOMBSTONE_HASH, revision: row.revision });
          return;
        }
        if (content === undefined) return;
        if (content !== current) await step(() => host.restoreMemory(botId, filename, content, fence));
        applied.set(key, { hash: valueHash(value), revision: row.revision });
      });
    } else if (key.startsWith(COMPANION_SKILL_PREFIX)) {
      skillEntries.push([key, row]);
    }
  }
  const failedSkillTombstones: string[] = [];
  let separationCheckFailed = false;
  const blockedByFailedDeletion = async (slug: string) => {
    for (const deleted of failedSkillTombstones) {
      if (deleted.toLowerCase() !== slug.toLowerCase()) continue;
      try {
        if (!host.checkSkillSeparate || !await step(() => host.checkSkillSeparate!(botId, deleted, slug))) return true;
      } catch (error) {
        if (isOwnerChange(error)) throw error;
        if (!separationCheckFailed) logSkillCheckFailure(error);
        separationCheckFailed = true;
        return true;
      }
    }
    return false;
  };
  for (const [key, row] of skillEntries) {
    if (row.value !== null) continue;
    const slug = key.slice(COMPANION_SKILL_PREFIX.length);
    const failedBefore = failedKeys.has(key);
    await apply('skill', [key], async () => {
      if (!isRemovableSkillName(slug)) throw new Error('INVALID_SKILL_DIRECTORY');
      if (skillRestorePlanFailed) { failedKeys.add(key); return; }
      if (skillRestorePlan.skipTombstones.has(slug)) {
        applied.set(key, { hash: TOMBSTONE_HASH, revision: row.revision });
        return;
      }
      const current = await host.readSkill(botId, slug);
      if (current !== null) await step(() => host.removeSkill(botId, slug, fence));
      applied.set(key, { hash: TOMBSTONE_HASH, revision: row.revision });
    });
    if (!failedBefore && failedKeys.has(key)) failedSkillTombstones.push(slug);
  }
  for (const [key, row] of skillEntries) {
    if (row.value === null) continue;
    const slug = key.slice(COMPANION_SKILL_PREFIX.length);
    const content = text(record(row.value)?.content);
    await apply('skill', [key], async () => {
      if (!isRestorableSkillName(slug)) throw new Error('INVALID_SKILL_DIRECTORY');
      if (content === undefined) return;
      if (skillRestorePlanFailed) { failedKeys.add(key); return; }
      if (skillRestorePlan.conflicts.has(slug) || await blockedByFailedDeletion(slug)) throw new Error('SKILL_DIRECTORY_CASE_CONFLICT');
      await host.readSkill(botId, slug);
      if (await blockedByFailedDeletion(slug)) throw new Error('SKILL_DIRECTORY_CASE_CONFLICT');
      await step(() => host.saveSkill(botId, slug, content, record(row.value)?.enabled !== false, fence, true));
      applied.set(key, { hash: valueHash(row.value), revision: row.revision });
    });
  }

  if (host.applySkillFiles && input.download) {
    for (const [key, row] of prefs) {
      if (!key.startsWith(COMPANION_SKILL_FILES_PREFIX)) continue;
      const slug = key.slice(COMPANION_SKILL_FILES_PREFIX.length);
      const list = row.value === null ? { files: [], omitted: [], truncated: false } : parseCompanionSkillFiles(row.value);
      if (!list) continue;
      await apply('skill-files', [key], async () => {
        if (row.value === null ? !isRemovableSkillName(slug) : !isRestorableSkillName(slug)) throw new Error('INVALID_SKILL_DIRECTORY');
        if (skillRestorePlanFailed) { failedKeys.add(key); return; }
        if (row.value === null && skillRestorePlan.skipSkillFileTombstones.has(slug)) {
          applied.set(key, { hash: TOMBSTONE_HASH, revision: row.revision });
          return;
        }
        if (row.value !== null && (skillRestorePlan.conflicts.has(slug) ||
            failedKeys.has(COMPANION_SKILL_PREFIX + slug))) throw new Error('SKILL_DIRECTORY_CASE_CONFLICT');
        const fetch = companionSkillFileFetch(await step(() => input.roomId()), list.files, input.download!, log);
        if (row.value !== null && await blockedByFailedDeletion(slug)) throw new Error('SKILL_DIRECTORY_CASE_CONFLICT');
        const missing = await step(() => host.applySkillFiles!(botId, slug, list.files, fetch, { removeOthers: !list.truncated, keep: list.omitted }, fence));
        const held = missing.length && host.readSkillFiles ? await step(() => host.readSkillFiles!(botId, slug)) : [];
        const stale = Object.fromEntries(held.filter(file => missing.includes(file.path)).map(file => [file.path, file.sha256]));
        state.update(botId, actor.id, entry => {
          entry.skillFileMedia = { ...entry.skillFileMedia, ...Object.fromEntries(list.files.filter(file => file.mediaId).map(file => [file.sha256, file.mediaId])) };
          const { [slug]: _previous, ...gaps } = entry.skillFileGaps ?? {};
          const omitted = [...list.omitted, ...missing];
          entry.skillFileGaps = omitted.length || list.truncated ? { ...gaps, [slug]: { omitted, ...(list.truncated ? { truncated: true } : {}), ...(Object.keys(stale).length ? { stale } : {}) } } : gaps;
        });
        applied.set(key, { hash: row.value === null ? TOMBSTONE_HASH : valueHash(row.value), revision: row.revision });
      });
    }
  }

  const notices: CompanionArrivalNotice[] = known?.actorId === actor.id ? [...(known.arrivalNotices ?? [])] : [];
  if (!local && !notices.includes('permissions')) notices.push('permissions');
  const capabilitiesRow = prefs.get(COMPANION_CAPABILITIES_KEY);
  const capabilities = capabilitiesRow ? parseCompanionCapabilities(capabilitiesRow.value) : null;
  let waitingForDefaultModel = false;
  if (capabilitiesRow && capabilities && host.applyCapabilities) {
    await apply('capabilities', [COMPANION_CAPABILITIES_KEY], async () => {
      for (const notice of await step(() => host.applyCapabilities!(botId, capabilities, fence))) {
        if (notice === 'model_setup' && !allowMissingModel) {
          waitingForDefaultModel = true;
          continue;
        }
        if (!notices.includes(notice)) notices.push(notice);
      }
      applied.set(COMPANION_CAPABILITIES_KEY, { hash: valueHash(capabilitiesRow.value), revision: capabilitiesRow.revision });
    });
  }

  const applyTodos = host.applyLegacyTodos;
  const batches = [
    { prefix: COMPANION_TODO_PREFIX, kind: 'todo', removes: false,
      run: applyTodos ? (id: string, values: unknown[], _removed: string[], writeFence: CompanionWriteFence) => applyTodos(id, values, writeFence) : undefined },
    { prefix: COMPANION_ROUTINE_PREFIX, kind: 'routine', run: host.applyRoutines, removes: true },
  ] as const;
  for (const batch of batches) {
    const rows = [...prefs].filter(([key]) => key.startsWith(batch.prefix));
    if (!rows.length || !batch.run) continue;
    await apply(batch.kind, rows.map(([key]) => key), async () => {
      const values = rows.flatMap(([, row]) => (row.value === null ? [] : [row.value]));
      const removed = batch.removes ? rows.flatMap(([key, row]) => (row.value === null ? [key.slice(batch.prefix.length)] : [])) : [];
      await step(() => batch.run!(botId, values, removed, fence));
      for (const [key, row] of rows) applied.set(key, { hash: row.value === null ? TOMBSTONE_HASH : valueHash(row.value), revision: row.revision });
    });
  }
  const rulesRow = prefs.get(COMPANION_PROJECT_RULES_KEY);
  const rules = rulesRow ? text(record(rulesRow.value)?.content) : undefined;
  if (rulesRow && host.applyProjectRules && (rules !== undefined || rulesRow.value === null)) {
    await apply('project-rules', [COMPANION_PROJECT_RULES_KEY], async () => {
      if (rules !== undefined) await step(() => host.applyProjectRules!(botId, rules, fence));
      applied.set(COMPANION_PROJECT_RULES_KEY, { hash: rulesRow.value === null ? TOMBSTONE_HASH : valueHash(rulesRow.value), revision: rulesRow.revision });
    });
  }
  const carryoverRow = prefs.get(COMPANION_PROJECT_CARRYOVER_KEY);
  const carryover = carryoverRow ? text(record(carryoverRow.value)?.content) : undefined;
  if (carryoverRow && host.applyProjectCarryover && (carryover !== undefined || carryoverRow.value === null)) {
    await apply('project-carryover', [COMPANION_PROJECT_CARRYOVER_KEY], async () => {
      if (carryover !== undefined) await step(() => host.applyProjectCarryover!(botId, carryover, fence));
      applied.set(COMPANION_PROJECT_CARRYOVER_KEY, { hash: carryoverRow.value === null ? TOMBSTONE_HASH : valueHash(carryoverRow.value), revision: carryoverRow.revision });
    });
  }
  const automationRows = [...prefs].filter(([key]) => key.startsWith(COMPANION_AUTOMATION_PREFIX));
  if (automationRows.length && host.applyAutomations) {
    await apply('automation', automationRows.map(([key]) => key), async () => {
      const skipped = await step(() => host.applyAutomations!(botId,
        automationRows.map(([key, row]) => ({ id: key.slice(COMPANION_AUTOMATION_PREFIX.length), value: row.value })), fence));
      for (const [key, row] of automationRows) {
        const issue = skipped?.get(key.slice(COMPANION_AUTOMATION_PREFIX.length));
        if (issue) {
          skippedAutomationKeys.set(key, issue);
        } else {
          applied.set(key, { hash: row.value === null ? TOMBSTONE_HASH : valueHash(row.value), revision: row.revision });
        }
      }
    });
  }
  const workbench = prefs.get(COMPANION_WORKBENCH_KEY);
  const replaceWorkbench = !!knownPrefs[COMPANION_WORKBENCH_KEY] || (known?.actorId === actor.id && !!known.stored?.[COMPANION_WORKBENCH_KEY]);
  if (workbench && host.applyWorkbench && (workbench.value !== null || replaceWorkbench)) {
    await apply('workbench', [COMPANION_WORKBENCH_KEY], async () => {
      await step(() => host.applyWorkbench!(botId, workbench.value, fence, { replace: replaceWorkbench }));
      applied.set(COMPANION_WORKBENCH_KEY, { hash: workbench.value === null ? TOMBSTONE_HASH : valueHash(workbench.value), revision: workbench.revision });
    });
  }

  const persistRestoredContent = (entry: CompanionBotState, phase: 'checkpoint' | 'restored') => {
    for (const [key, value] of applied) {
      if (phase === 'checkpoint' && key === COMPANION_WORKBENCH_KEY && !replaceWorkbench) continue;
      remember(entry, key, value);
    }
    const blocked = new Set(entry.restoreBlockedKeys);
    for (const key of applied.keys()) blocked.delete(key);
    for (const key of failedKeys) blocked.add(key);
    for (const key of skippedAutomationKeys.keys()) blocked.add(key);
    if (skippedAutomationKeys.size) entry.automationRestoreIssues = Object.fromEntries(skippedAutomationKeys);
    else delete entry.automationRestoreIssues;
    if (blocked.size) entry.restoreBlockedKeys = [...blocked]; else delete entry.restoreBlockedKeys;
    if (notices.length) entry.arrivalNotices = notices; else delete entry.arrivalNotices;
  };

  if (failedKeys.size > 0) {
    if (!input.resilient) {
      state.update(botId, actor.id, entry => {
        for (const [key, value] of applied) remember(entry, key, value);
        if (permanentBlockedKeys.size > 0) {
          const blocked = new Set(entry.restoreBlockedKeys);
          for (const key of applied.keys()) blocked.delete(key);
          for (const key of permanentBlockedKeys) blocked.add(key);
          entry.restoreBlockedKeys = [...blocked];
        }
        if (notices.length) entry.arrivalNotices = notices;
      });
      if (permanentBlockedKeys.size === failedKeys.size) {
        const versions = new Map<string, CompanionCloudKeyVersion>();
        for (const key of permanentBlockedKeys) {
          versions.set(key, snapshotVersions.get(key) ?? { prefRevision: 0, storeRevision: 0 });
        }
        throw new CompanionRestoreBlockedError(versions);
      }
      throw new Error('RESTORE_INCOMPLETE');
    }
    if (!notices.includes('partial_content')) notices.push('partial_content');
  }

  if (input.resilient) {
    fence.assertCurrent();
    state.update(botId, actor.id, entry => persistRestoredContent(entry, 'checkpoint'));
  }

  if (waitingForDefaultModel) {
    fence.assertCurrent();
    throw missingBotModelError();
  }
  const ensured = await step(() => host.ensureCanonicalSession(botId, fence,
    allowMissingModel ? { allowMissingModel: true } : undefined));
  const sessionId = typeof ensured === 'string' ? ensured : ensured.sessionId;
  if (typeof ensured === 'object' && ensured.missingModel && !notices.includes('model_setup')) {
    notices.push('model_setup');
  }
  const clearRow = prefs.get(COMPANION_SESSION_CLEAR_KEY);
  const cloudClearedAt = clearRow ? parseCompanionSessionClear(clearRow.value) : null;
  let appliedClear = false;
  if (cloudClearedAt !== null && host.applySessionClearedAt) {
    const localClearedAt = host.sessionClearedAt ? await step(() => host.sessionClearedAt!(sessionId)) : null;
    if (cloudClearedAt > (localClearedAt ?? 0)) {
      if (cloudClearedAt > Date.now()) throw new Error('COMPANION_STILL_CHANGING');
      state.update(botId, actor.id, entry => { entry.pendingRebuild = true; }, { required: true });
      appliedClear = await step(() => host.applySessionClearedAt!(sessionId, cloudClearedAt, fence));
    }
    applied.set(COMPANION_SESSION_CLEAR_KEY, { hash: valueHash(clearRow!.value), revision: clearRow!.revision, clearedAtMs: cloudClearedAt });
  }
  const roomId = await step(() => input.roomId());
  const imported = await importCloudHistoryDetailed({
    api,
    host,
    sessionId,
    botActorId: actor.id,
    roomId,
    fence,
    mode: 'hot-window',
    historyState: { state, botId },
    ...(cloudClearedAt !== null ? { minClearedAtMs: cloudClearedAt } : {}),
    ...(input.download ? { download: input.download } : {}),
    ...(log ? { log } : {}),
  });
  const inserted = imported.inserted;
  const keepCursor = known?.actorId === actor.id && known.mirror?.sessionId === sessionId;
  const [latest] = keepCursor ? [] : await host.latestRows(sessionId, 1, { excludeClientIdPrefix: COMPANION_HISTORY_CLIENT_PREFIX });
  const cursor: CompanionMirrorCursor = latest ? { createdAt: latest.createdAt, id: latest.id } : { createdAt: 0, id: '' };
  const needsRebuild = appliedClear || inserted > 0 || state.bot(botId)?.pendingRebuild === true;
  fence.assertCurrent();
  state.update(botId, actor.id, entry => {
    entry.prefsSeeded = false;
    entry.storeSeeded = false;
    persistRestoredContent(entry, 'restored');
    if (!keepCursor) entry.mirror = { sessionId, ...cursor };
    if (needsRebuild) entry.pendingRebuild = true;
    if (!imported.hasMoreOlder || (cloudClearedAt !== null && entry.localPrunedBefore !== undefined && entry.localPrunedBefore <= cloudClearedAt)) {
      delete entry.localPrunedBefore;
    }
  });
  const rebuild = needsRebuild ? await rebuildPending({ state, host, botId, actorId: actor.id, sessionId, fence }) : 'skipped';
  if (rebuild === 'busy') throw new Error('CONTEXT_REBUILD_PENDING');
  const liveKeys = [...prefs].filter(([, row]) => row.value !== null).map(([key]) => key);
  const memories = liveKeys.filter(key => key.startsWith(COMPANION_MEMORY_PREFIX));
  const skills = liveKeys.filter(key => key.startsWith(COMPANION_SKILL_PREFIX));
  const restoredMemories = memories.filter(key => applied.has(key)).length;
  const missingAttachments = imported.missingAttachments ?? 0;
  fence.assertCurrent();
  state.update(botId, actor.id, entry => {
    const restoredSkills = skills.filter(key => {
      const slug = key.slice(COMPANION_SKILL_PREFIX.length);
      const fileKey = COMPANION_SKILL_FILES_PREFIX + slug;
      return applied.has(key) && !entry.skillFileGaps?.[slug] &&
        (prefs.get(fileKey)?.value == null || applied.has(fileKey));
    }).length;
    const incomplete = !profile || restoredMemories !== memories.length || restoredSkills !== skills.length ||
      missingAttachments > 0 || !!entry.restoreBlockedKeys?.length || !!Object.keys(entry.skillFileGaps ?? {}).length;
    entry.restoreReport = {
      completedAt: Date.now(), profile: !!profile, memories: memories.length, restoredMemories,
      skills: skills.length, restoredSkills, inserted, hasMoreOlder: imported.hasMoreOlder, missingAttachments, incomplete,
      ...(typeof ensured === 'object' && ensured.missingModel && { missingModelAtArrival: true as const }),
    };
    delete entry.demoted;
    delete entry.backedUp;

  });
  return { created: !local, inserted, rebuild, notices, ...(backup !== undefined ? { backup } : {}) };
}

export const CLOUD_HISTORY_HOT_WINDOW_MESSAGES = 300;
export const CLOUD_HISTORY_HOT_WINDOW_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const CLOUD_HISTORY_HOT_WINDOW_MAX_PAGES = 10;
export const CLOUD_HISTORY_INCREMENTAL_MESSAGES = 200;
export const CLOUD_HISTORY_INCREMENTAL_MAX_PAGES = 5;
export const CLOUD_HISTORY_INCREMENTAL_OVERLAP_MS = 10 * 60_000;

export type CloudHistoryImportMode = 'hot-window' | 'incremental' | 'full';

export interface CloudHistoryImportInput {
  api: CompanionApi;
  host: Pick<CompanionMaterializeHost, 'localMessageTimes' | 'insertHistory' | 'sessionClearedAt'>;
  sessionId: string;
  botActorId: string;
  roomId: string;
  fence?: CompanionWriteFence;
  download?: CompanionRoomDownload;
  log?: CompanionLog;
  historyState?: { state: CompanionCloudState; botId: string };
  mode?: CloudHistoryImportMode;
  maxMessages?: number;
  maxAgeMs?: number;
  maxPages?: number;
  sinceCreatedAt?: number;
  minClearedAtMs?: number | null;
  now?: number;
  collectSeenIds?: boolean;
  exactIds?: ReadonlySet<string>;
}

export interface CloudHistoryImportOutcome {
  inserted: number;
  missingAttachments?: number;
  hasMoreOlder: boolean;
  maxInsertedCreatedAt: number | null;
  seenIds?: ReadonlySet<string>;
}

function historyRoomId(clientId: string): string | null {
  return clientId.startsWith(COMPANION_HISTORY_CLIENT_PREFIX)
    ? clientId.slice(COMPANION_HISTORY_CLIENT_PREFIX.length) || null
    : directRoomSourceId(clientId);
}

export function removedCloudHistoryIds(
  localRows: Awaited<ReturnType<CompanionMaterializeHost['localMessageTimes']>>,
  messages: ReadonlyArray<{ id: string; createdAt: number; role: 'user' | 'assistant' }>,
  incompleteTimes: ReadonlySet<number>,
): Set<string> {
  const removedIds = new Set<string>();
  const legacyRows = localRows.filter(row => {
    if (!row.removed) return false;
    const id = historyRoomId(row.clientId);
    if (id) removedIds.add(id);
    return !id && !incompleteTimes.has(row.createdAt);
  });
  if (legacyRows.length === 0) return removedIds;

  const byTime = new Map<number, typeof messages[number][]>();
  for (const message of messages) {
    const atTime = byTime.get(message.createdAt);
    if (atTime) atTime.push(message);
    else byTime.set(message.createdAt, [message]);
  }

  for (const row of legacyRows) {
    const matches = byTime.get(row.createdAt)?.filter(message =>
      row.role === 'message_tombstone' || row.role === message.role,
    );
    if (matches?.length === 1) removedIds.add(matches[0]!.id);
  }
  return removedIds;
}

type CloudHistoryMessageItem = {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  createdAt: number;
  attachments?: Array<{ mediaId: string; name: string }>;
};

function resolveClearFloor(minClearedAtMs: number | null | undefined): number | null {
  return typeof minClearedAtMs === 'number' && Number.isSafeInteger(minClearedAtMs) && minClearedAtMs > 0
    ? minClearedAtMs
    : null;
}

function mergeClearBoundary(dbBoundary: number | null, clearFloor: number | null): number | null {
  if (dbBoundary === null) return clearFloor;
  return clearFloor === null ? dbBoundary : Math.max(dbBoundary, clearFloor);
}

export async function hasLocalCloudMessage(
  host: Pick<CompanionMaterializeHost, 'localMessageTimes'>,
  sessionId: string,
  messageId: string,
): Promise<boolean> {
  const local = await host.localMessageTimes(sessionId, 0);
  return local.some(row => historyRoomId(row.clientId) === messageId);
}

async function writeCloudHistoryMessages(input: {
  host: Pick<CompanionMaterializeHost, 'localMessageTimes' | 'insertHistory' | 'sessionClearedAt'>;
  sessionId: string;
  roomId: string;
  messages: ReadonlyArray<CloudHistoryMessageItem>;
  local: Awaited<ReturnType<CompanionMaterializeHost['localMessageTimes']>>;
  initialClearBoundary: number | null;
  clearFloor: number | null;
  incompleteTimes: ReadonlySet<number>;
  exactIds?: ReadonlySet<string>;
  fence: CompanionWriteFence;
  download?: CompanionRoomDownload;
  log?: CompanionLog;
}): Promise<{ inserted: number; missingAttachments?: number; maxInsertedCreatedAt: number | null }> {
  const readClearBoundary = () => input.host.sessionClearedAt?.(input.sessionId) ?? Promise.resolve(null);
  let dbClearedAt = input.initialClearBoundary;
  let clearedAt = mergeClearBoundary(dbClearedAt, input.clearFloor);
  const isCleared = (createdAt: number) => clearedAt !== null && createdAt <= clearedAt;
  const known = new Set(input.local.flatMap(row => historyRoomId(row.clientId) ?? []));
  const present = new Set(input.local.flatMap(row => row.removed || historyRoomId(row.clientId) ? [] : [`${row.role}:${row.createdAt}`]));
  const explicitRemoved = new Set(input.local.flatMap(row => row.removed ? (historyRoomId(row.clientId) ?? []) : []));
  const removed = removedCloudHistoryIds(input.local, input.messages, input.incompleteTimes);
  let inserted = 0;
  let missingAttachments = 0;
  let maxInsertedCreatedAt: number | null = null;
  for (const message of input.messages) {
    const exact = input.exactIds?.has(message.id) === true;
    if (isCleared(message.createdAt) || known.has(message.id)
      || (exact ? explicitRemoved.has(message.id) : (removed.has(message.id) || present.has(`${message.role}:${message.createdAt}`)))) continue;
    input.fence.assertCurrent();
    const attachments: CompanionHistoryAttachment[] = [];
    const missing: string[] = [];
    for (const file of message.attachments ?? []) {
      try {
        if (!input.download) throw new Error('DOWNLOAD_UNAVAILABLE');
        attachments.push(await input.download(input.roomId, file.mediaId));
      } catch (error) {
        if (isTransientAttachmentFailure(error)) throw error;
        missing.push(file.name);
        const rawCode = errorCode(error);
        const code = structuredErrorCode(error)
          ?? (/^[A-Z][A-Z0-9_]{0,79}$/.test(rawCode) ? rawCode : 'ATTACHMENT_DOWNLOAD_FAILED');
        input.log?.warn('Companion history attachment not brought over', { code });
      }
      input.fence.assertCurrent();
    }
    if (message.attachments?.length && input.host.sessionClearedAt) {
      dbClearedAt = await readClearBoundary();
      clearedAt = mergeClearBoundary(dbClearedAt, input.clearFloor);
      input.fence.assertCurrent();
      if (isCleared(message.createdAt)) continue;
    }
    const text = [message.text, ...missing.map(name => `[附件: ${name}]`)].filter(Boolean).join('\n');
    let skipCleared = false;
    for (let attempt = 0; ; attempt += 1) {
      try {
        await input.host.insertHistory(input.sessionId, { clientId: `${COMPANION_HISTORY_CLIENT_PREFIX}${message.id}`,
          role: message.role, text, createdAt: message.createdAt, ...(attachments.length ? { attachments } : {}),
          ...(input.host.sessionClearedAt ? { expectedClearBoundaryMs: dbClearedAt } : {}) }, input.fence);
        break;
      } catch (error) {
        if (structuredErrorCode(error) !== 'REMOTE_OPTIMISTIC_INPUT_CLEARED') throw error;
        const previousClearedAt = dbClearedAt;
        dbClearedAt = await readClearBoundary();
        clearedAt = mergeClearBoundary(dbClearedAt, input.clearFloor);
        input.fence.assertCurrent();
        if (isCleared(message.createdAt)) {
          skipCleared = true;
          break;
        }
        if (attempt >= 2 || dbClearedAt === previousClearedAt) throw error;
      }
    }
    if (skipCleared) continue;
    missingAttachments += missing.length;
    inserted += 1;
    maxInsertedCreatedAt = maxInsertedCreatedAt === null
      ? message.createdAt
      : Math.max(maxInsertedCreatedAt, message.createdAt);
  }
  input.fence.assertCurrent();
  return { inserted, maxInsertedCreatedAt, ...(missingAttachments && { missingAttachments }) };
}

export async function importCloudHistoryMessages(input: {
  host: Pick<CompanionMaterializeHost, 'localMessageTimes' | 'insertHistory' | 'sessionClearedAt'>;
  sessionId: string;
  roomId: string;
  messages: ReadonlyArray<CloudHistoryMessageItem>;
  fence?: CompanionWriteFence;
  download?: CompanionRoomDownload;
  log?: CompanionLog;
  minClearedAtMs?: number | null;
  incompleteTimes?: ReadonlySet<number>;
  exactIds?: ReadonlySet<string>;
}): Promise<number> {
  const fence = input.fence ?? noFence;
  if (!input.messages.length) return 0;
  const minCreatedAt = input.messages.reduce((min, message) => Math.min(min, message.createdAt), input.messages[0]!.createdAt);
  const [local, initialClearBoundary] = await Promise.all([
    input.host.localMessageTimes(input.sessionId, minCreatedAt),
    input.host.sessionClearedAt?.(input.sessionId) ?? Promise.resolve(null),
  ]);
  fence.assertCurrent();
  const { inserted } = await writeCloudHistoryMessages({
    host: input.host,
    sessionId: input.sessionId,
    roomId: input.roomId,
    messages: input.messages,
    local,
    initialClearBoundary,
    clearFloor: resolveClearFloor(input.minClearedAtMs),
    incompleteTimes: input.incompleteTimes ?? new Set(input.messages.map(message => message.createdAt)),
    ...(input.exactIds ? { exactIds: input.exactIds } : {}),
    fence,
    ...(input.download ? { download: input.download } : {}),
    ...(input.log ? { log: input.log } : {}),
  });
  return inserted;
}

export async function importCloudHistoryDetailed(input: CloudHistoryImportInput): Promise<CloudHistoryImportOutcome> {
  const fence = input.fence ?? noFence;
  const mode = input.mode ?? 'hot-window';
  let messages;
  let hasMoreOlder = false;
  let gapBefore: number | undefined;
  if (mode === 'full') {
    messages = await readAllRoomMessages(input.api, input.roomId, input.botActorId, { complete: true });
  } else if (mode === 'incremental') {
    const recent = await readRecentRoomMessages(input.api, input.roomId, input.botActorId, {
      maxMessages: input.maxMessages ?? CLOUD_HISTORY_INCREMENTAL_MESSAGES,
      maxPages: input.maxPages ?? CLOUD_HISTORY_INCREMENTAL_MAX_PAGES,
      ...(input.sinceCreatedAt !== undefined ? { sinceCreatedAt: input.sinceCreatedAt } : {}),
    });
    messages = recent.messages;
    hasMoreOlder = recent.hasMoreOlder;
    if (recent.truncated) gapBefore = messages[0]?.createdAt ?? input.sinceCreatedAt ?? 0;
  } else {
    const now = input.now ?? Date.now();
    const minCreatedAt = now - (input.maxAgeMs ?? CLOUD_HISTORY_HOT_WINDOW_AGE_MS);
    const maxMessages = Math.max(1, input.maxMessages ?? CLOUD_HISTORY_HOT_WINDOW_MESSAGES);
    const maxWindow = Math.max(1, input.maxPages ?? CLOUD_HISTORY_HOT_WINDOW_MAX_PAGES) * 100;
    const all = await readAllRoomMessages(input.api, input.roomId, input.botActorId, { complete: true });
    const firstRecent = all.findIndex(message => message.createdAt >= minCreatedAt);
    const start = Math.max(Math.min(firstRecent < 0 ? all.length : firstRecent, all.length - maxMessages), all.length - maxWindow, 0);
    messages = all.slice(start);
    hasMoreOlder = start > 0;
    if (hasMoreOlder) gapBefore = messages[0]?.createdAt;
  }
  const readClearBoundary = () => input.host.sessionClearedAt?.(input.sessionId) ?? Promise.resolve(null);
  const clearFloor = resolveClearFloor(input.minClearedAtMs);
  if (!messages.length) {
    const initialClearBoundary = await readClearBoundary();
    fence.assertCurrent();
    const effectiveClear = mergeClearBoundary(initialClearBoundary, clearFloor);
    if (effectiveClear !== null && mode !== 'incremental' && gapBefore !== undefined && gapBefore <= effectiveClear) {
      hasMoreOlder = false;
      gapBefore = undefined;
    }
    if (gapBefore !== undefined && input.historyState) {
      const { state, botId } = input.historyState;
      const boundary = gapBefore;
      state.update(botId, input.botActorId, entry => {
        entry.localPrunedBefore = Math.max(entry.localPrunedBefore ?? boundary, boundary);
      }, { required: true });
    }
    return {
      inserted: 0,
      hasMoreOlder,
      maxInsertedCreatedAt: null,
      ...(input.collectSeenIds ? { seenIds: new Set<string>() } : {}),
    };
  }
  const [local, initialClearBoundary] = await Promise.all([
    input.host.localMessageTimes(input.sessionId, messages[0]!.createdAt),
    readClearBoundary(),
  ]);
  fence.assertCurrent();
  const clearedAt = mergeClearBoundary(initialClearBoundary, clearFloor);
  if (clearedAt !== null && mode !== 'incremental' && messages[0]!.createdAt <= clearedAt) {
    hasMoreOlder = false;
    if (gapBefore !== undefined && gapBefore <= clearedAt) gapBefore = undefined;
  }
  if (gapBefore !== undefined && input.historyState) {
    const { state, botId } = input.historyState;
    const boundary = gapBefore;
    state.update(botId, input.botActorId, entry => {
      entry.localPrunedBefore = Math.max(entry.localPrunedBefore ?? boundary, boundary);
    }, { required: true });
  }
  const { inserted, maxInsertedCreatedAt, missingAttachments } = await writeCloudHistoryMessages({
    host: input.host,
    sessionId: input.sessionId,
    roomId: input.roomId,
    messages,
    local,
    initialClearBoundary,
    clearFloor,
    incompleteTimes: new Set(hasMoreOlder ? [messages[0]!.createdAt] : []),
    ...(input.exactIds ? { exactIds: input.exactIds } : {}),
    fence,
    ...(input.download ? { download: input.download } : {}),
    ...(input.log ? { log: input.log } : {}),
  });
  return {
    inserted,
    hasMoreOlder,
    maxInsertedCreatedAt,
    ...(missingAttachments && { missingAttachments }),
    ...(input.collectSeenIds ? { seenIds: new Set(messages.map(message => message.id)) } : {}),
  };
}

export async function importCloudHistory(input: CloudHistoryImportInput): Promise<number> {
  return (await importCloudHistoryDetailed(input)).inserted;
}

export async function rebuildPending(input: {
  state: CompanionCloudState;
  host: Pick<CompanionMaterializeHost, 'rebuildContext'>;
  botId: string;
  actorId: string;
  sessionId: string;
  fence?: CompanionWriteFence;
}): Promise<'rebuilt' | 'busy'> {
  const fence = input.fence ?? noFence;
  fence.assertCurrent();
  const outcome = await input.host.rebuildContext(input.sessionId, fence);
  fence.assertCurrent();
  if (outcome === 'rebuilt') input.state.update(input.botId, input.actorId, entry => { delete entry.pendingRebuild; });
  return outcome;
}
