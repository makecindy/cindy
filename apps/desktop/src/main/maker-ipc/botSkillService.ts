import path from 'node:path';
import { getUserDataDir } from '../userDataPath.js';
import { collectTeammateGuideMount } from './teammateGuideStore.js';
import { botSkillRuntimeSummary, projectBotSkillMounts } from './botSkillRuntimeProjection.js';
import { isStandardProjectSkill } from './botProjectSettingsGuide.js';
import { queryBotSkillIndex } from './botSkillQueryIndex.js';
import { cachedBotSkillRuntime } from './botSkillRuntimeCache.js';
import { iterateBotSkillRuntimeSummaries } from './botSkillRuntimeSource.js';
import { requestBotRuntimeEpochRefresh } from './botRuntimeEpochRefreshSignal.js';
import { and, eq, or } from 'drizzle-orm';

import { migrateBotSkillsIntoProfileFolder } from './botProfileFolder.js';
import { BotSkillMigrationAdmissionError } from './botSkillMigrationAdmission.js';
import { readTeammateProjectMode } from './botWorkspaceRuntime.js';
import { isSeparateSkillDirectory } from './botSkillDirectoryIdentity.js';
import {
  BotSkillStoreError,
  inspectSkillRestoreNames,
  type SkillRestorePlan,
  botSkillRootDir,
  botSkillsDir,
  setBotProjectSkillsDir,
  deleteBotSkill,
  listBotSkills,
  readBotSkill,
  readBotSkillSource,
  listBotSkillSources,
  applyBotSkillFiles,
  listBotSkillFiles,
  readBotSkillFiles,
  saveBotSkill,
  saveBotSkillSource,
  setBotSkillEnabled,
} from './botSkillStore.js';
import type { BotSkillFile, LocalBotSkillFile } from './botSkillFiles.js';
import { botSkillSettingsList } from './botSkillSettingsCore.js';
import type {
  BotSkillDetail,
  BotSkillListItem,
  BotSkillSummary as SharedBotSkillSummary,
} from '../../shared/botSkill.js';
import { getDbClient } from '../localDb/client/current.js';
import { botProfiles, botSessionLinks, sessions } from '../localDb/schema.js';
import {
  activeOwnerScopeKey,
  isAppSessionBoundaryPending,
  ownerScopedUserDataPath,
} from '../appSessionState.js';

export type BotSkillResult<T extends Record<string, unknown>> =
  | ({ ok: true } & T)
  | { ok: false; errorCode: string; message: string };

export type BotSkillWireSummary = SharedBotSkillSummary;

export interface BotSkillServiceDeps {
  userDataDir?: string;
  ownerScopeKey?: () => string;
  ownerBoundaryPending?: () => boolean;
  readProjectMode?: (botId: string) => Promise<boolean>;
  requestRefresh?: typeof requestBotRuntimeEpochRefresh;
  resolveBotId?: (callerSessionId: string, callerSessionInstanceId?: string) => Promise<
    | { ok: true; botId: string; canonicalSessionId?: string | null; refresh?: () => Promise<void> }
    | { ok: false; errorCode: string; message: string }
  >;
}

interface BotSkillOwnerBoundary {
  userDataDir: string;
  scopeKey: string | null;
}

function captureOwnerBoundary(deps: BotSkillServiceDeps): BotSkillOwnerBoundary {
  const scopeKey = deps.ownerScopeKey
    ? deps.ownerScopeKey()
    : deps.userDataDir
      ? null
      : activeOwnerScopeKey();
  if ((deps.ownerBoundaryPending ?? isAppSessionBoundaryPending)()) {
    throw new BotSkillStoreError('OWNER_SCOPE_CHANGED', '账号正在切换，请稍后重试');
  }
  return { userDataDir: deps.userDataDir ?? ownerScopedUserDataPath(), scopeKey };
}

function assertOwnerBoundary(deps: BotSkillServiceDeps, boundary: BotSkillOwnerBoundary): void {
  if (boundary.scopeKey === null) return;
  if (
    (deps.ownerBoundaryPending ?? isAppSessionBoundaryPending)()
    || (deps.ownerScopeKey ?? activeOwnerScopeKey)() !== boundary.scopeKey
  ) {
    throw new BotSkillStoreError('OWNER_SCOPE_CHANGED', '账号已切换，请重试');
  }
}

async function skillHomeOf(
  deps: BotSkillServiceDeps,
  botId: string,
  boundary: BotSkillOwnerBoundary,
  requireComplete = false,
): Promise<string> {
  assertOwnerBoundary(deps, boundary);
  const dir = boundary.userDataDir;
  await migrateBotSkillsIntoProfileFolder(
    dir,
    botId,
    deps.userDataDir ? undefined : getUserDataDir(),
    () => assertOwnerBoundary(deps, boundary),
  ).catch(error => {
    assertOwnerBoundary(deps, boundary);
    if (error instanceof BotSkillMigrationAdmissionError
      || (error instanceof Error && /^MIGRATION_(BUSY|LOCK_UNAVAILABLE)$/.test(error.message))) throw error;
    if (requireComplete) throw new BotSkillStoreError('READ_FAILED', 'Could not resolve personal skill storage');
  });
  const readProjectMode = deps.readProjectMode ?? (deps.userDataDir ? undefined : readTeammateProjectMode);
  if (readProjectMode) {
    const projectMode = await readProjectMode(botId).catch(() => {
      assertOwnerBoundary(deps, boundary);
      if (requireComplete) throw new BotSkillStoreError('READ_FAILED', 'Could not resolve personal skill storage');
      return null;
    });
    assertOwnerBoundary(deps, boundary);
    if (projectMode !== null) setBotProjectSkillsDir(dir, botId, projectMode);
  }
  assertOwnerBoundary(deps, boundary);
  return dir;
}

async function defaultResolveBotId(
  callerSessionId: string,
): Promise<
  { ok: true; botId: string; canonicalSessionId: string | null; refresh?: () => Promise<void> } | { ok: false; errorCode: string; message: string }
> {
  const db = getDbClient().drizzle;
  const [row] = await db
    .select({
      botId: botSessionLinks.botId,
      canonicalSessionId: botProfiles.canonicalSessionId,
      sessionStatus: sessions.status,
      remoteHostId: sessions.remoteHostId,
      profileStatus: botProfiles.status,
      linkArchivedAt: botSessionLinks.archivedAt,
    })
    .from(botSessionLinks)
    .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
    .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
    .where(and(eq(botSessionLinks.sessionId, callerSessionId), or(eq(sessions.source, 'bot'), eq(botSessionLinks.role, 'collab'))))
    .limit(1);
  if (!row) {
    return { ok: false, errorCode: 'NOT_A_BOT_SESSION', message: '当前任务不属于任何伙伴' };
  }
  if (row.sessionStatus !== 'active' || row.profileStatus !== 'active' || row.linkArchivedAt !== null) {
    return { ok: false, errorCode: 'BOT_SESSION_INACTIVE', message: '已归档的 Bot 任务不能沉淀技能' };
  }
  if (row.remoteHostId) {
    return { ok: false, errorCode: 'REMOTE_SKILLS_UNAVAILABLE', message: '当前远端任务尚未挂载伙伴自有 Skill 存储，不能读取或保存本机 Skill，也不能承诺远端生效' };
  }
  return { ok: true, botId: row.botId, canonicalSessionId: row.canonicalSessionId };
}

function storeError(cause: unknown): { ok: false; errorCode: string; message: string } {
  if (cause instanceof BotSkillStoreError) {
    return { ok: false, errorCode: cause.errorCode, message: cause.message };
  }
  return {
    ok: false,
    errorCode: 'INTERNAL',
    message: cause instanceof Error ? cause.message : String(cause),
  };
}

export async function saveBotSkillForSession(
  params: {
    callerSessionId: string;
    callerSessionInstanceId?: string;
    name: string;
    description: string;
    body: string;
    slug?: string;
    expectedUpdatedAt?: string | null;
  },
  deps: BotSkillServiceDeps = {},
): Promise<
  BotSkillResult<{
    skill: BotSkillWireSummary;
    created: boolean;
    effective: 'next-turn' | 'next-session';
  }>
> {
  try {
    const boundary = captureOwnerBoundary(deps);
    const owner = await (deps.resolveBotId
      ?? defaultResolveBotId)(
      params.callerSessionId, params.callerSessionInstanceId,
    );
    if (!owner.ok) return owner;
    assertOwnerBoundary(deps, boundary);
    const { record, created } = await saveBotSkill(await skillHomeOf(deps, owner.botId, boundary), owner.botId, {
      name: params.name,
      description: params.description,
      body: params.body,
      expectedUpdatedAt: params.expectedUpdatedAt,
      ...(params.slug ? { slug: params.slug } : {}),
    });
    assertOwnerBoundary(deps, boundary);
    const refreshed = await (deps.requestRefresh ?? requestBotRuntimeEpochRefresh)(
      owner.canonicalSessionId ?? params.callerSessionId, 'resource',
    );
    assertOwnerBoundary(deps, boundary);
    return {
      ok: true,
      created,
      effective: refreshed ? 'next-turn' : 'next-session',
      skill: {
        slug: record.slug,
        name: record.name,
        description: record.description,
        updatedAt: record.updatedAt,
      },
    };
  } catch (cause) {
    return storeError(cause);
  }
}

export async function listBotSkillsForSession(
  params: { callerSessionId: string; callerSessionInstanceId?: string; query?: string; offset?: number; limit?: number },
  deps: BotSkillServiceDeps = {},
): Promise<BotSkillResult<{ skills: ReturnType<typeof botSkillRuntimeSummary>[]; total: number; nextOffset?: number }>> {
  try {
    const boundary = captureOwnerBoundary(deps);
    const owner = await (deps.resolveBotId
      ?? defaultResolveBotId)(
      params.callerSessionId, params.callerSessionInstanceId,
    );
    if (!owner.ok) return owner;
    assertOwnerBoundary(deps, boundary);
    const home = await skillHomeOf(deps, owner.botId, boundary);
    assertOwnerBoundary(deps, boundary);
    const result = await queryBotSkillIndex(botSkillRootDir(home, owner.botId), home, owner.botId, params);
    assertOwnerBoundary(deps, boundary);
    await owner.refresh?.();
    assertOwnerBoundary(deps, boundary);
    const project = botSkillsDir(home, owner.botId) !== path.join(botSkillRootDir(home, owner.botId), 'skills');
    const skills = project ? result.skills.map(skill => ({ ...skill,
      ownership: isStandardProjectSkill(skill.slug) ? 'project-standard' : 'personal' })) : result.skills;
    return { ok: true, ...result, skills };
  } catch (cause) {
    return storeError(cause);
  }
}

export async function listBotSkillsForBot(
  botId: string,
  deps: BotSkillServiceDeps & { forConfigSync?: boolean } = {},
): Promise<BotSkillListItem[]> {
  const boundary = captureOwnerBoundary(deps);
  const home = await skillHomeOf(deps, botId, boundary, deps.forConfigSync);
  const unreadable = deps.forConfigSync ? new Set<string>() : undefined;
  const result = botSkillSettingsList(await listBotSkills(home, botId, true, true, undefined, unreadable), unreadable);
  assertOwnerBoundary(deps, boundary);
  return result;
}

export async function readBotSkillForBot(
  botId: string,
  slug: string,
  deps: BotSkillServiceDeps = {},
): Promise<BotSkillDetail | null> {
  const boundary = captureOwnerBoundary(deps);
  const record = await readBotSkill(await skillHomeOf(deps, botId, boundary), botId, slug);
  assertOwnerBoundary(deps, boundary);
  return record
    ? {
        slug: record.slug,
        name: record.name,
        description: record.description,
        updatedAt: record.updatedAt,
        body: record.body,
        ...(record.enabled === false ? { enabled: false } : {}),
      }
    : null;
}

export async function readBotSkillSourceForBot(botId: string, slug: string, deps: BotSkillServiceDeps = {}): Promise<string | null> {
  const boundary = captureOwnerBoundary(deps);
  const source = await readBotSkillSource(await skillHomeOf(deps, botId, boundary), botId, slug);
  assertOwnerBoundary(deps, boundary);
  return source;
}

export async function listBotSkillSourcesForBot(botId: string, deps: BotSkillServiceDeps = {}): Promise<Array<{ slug: string; source: string; enabled: boolean }>> {
  const boundary = captureOwnerBoundary(deps);
  const sources = await listBotSkillSources(await skillHomeOf(deps, botId, boundary), botId);
  assertOwnerBoundary(deps, boundary);
  return sources;
}

export async function checkSkillRestoreForBot(
  botId: string,
  liveNames: readonly string[],
  tombstoneNames: readonly string[] = [],
  skillFileTombstoneNames: readonly string[] = tombstoneNames,
  deps: BotSkillServiceDeps = {},
): Promise<SkillRestorePlan> {
  const boundary = captureOwnerBoundary(deps);
  const plan = await inspectSkillRestoreNames(
    await skillHomeOf(deps, botId, boundary),
    botId,
    liveNames,
    tombstoneNames,
    process.platform,
    skillFileTombstoneNames,
  );
  assertOwnerBoundary(deps, boundary);
  return plan;
}

export async function checkSkillSeparateForBot(botId: string, deleted: string, live: string,
  deps: BotSkillServiceDeps = {}): Promise<boolean> {
  const boundary = captureOwnerBoundary(deps);
  const separate = await isSeparateSkillDirectory(await skillHomeOf(deps, botId, boundary), botId, deleted, live);
  assertOwnerBoundary(deps, boundary);
  return separate;
}

export async function saveBotSkillSourceForBot(botId: string, slug: string, source: string,
  options: { enabled?: boolean; expectedUpdatedAt?: string; restore?: boolean } = {}, deps: BotSkillServiceDeps = {}): Promise<void> {
  const boundary = captureOwnerBoundary(deps);
  await saveBotSkillSource(await skillHomeOf(deps, botId, boundary), botId, slug, source, options);
  assertOwnerBoundary(deps, boundary);
}

export async function listBotSkillFilesForBot(botId: string, slug: string, enabled: boolean, deps: BotSkillServiceDeps = {}): Promise<LocalBotSkillFile[]> {
  const boundary = captureOwnerBoundary(deps);
  const files = await listBotSkillFiles(await skillHomeOf(deps, botId, boundary), botId, slug, enabled);
  assertOwnerBoundary(deps, boundary);
  return files;
}

export async function readBotSkillFilesForBot(botId: string, slug: string, deps: BotSkillServiceDeps = {}): Promise<LocalBotSkillFile[]> {
  const boundary = captureOwnerBoundary(deps);
  const files = await readBotSkillFiles(await skillHomeOf(deps, botId, boundary), botId, slug);
  assertOwnerBoundary(deps, boundary);
  return files;
}

export async function applyBotSkillFilesForBot(botId: string, slug: string, files: BotSkillFile[],
  fetch: (file: BotSkillFile) => Promise<string | null>, options: { removeOthers: boolean; keep?: string[] }, deps: BotSkillServiceDeps = {}): Promise<string[]> {
  const boundary = captureOwnerBoundary(deps);
  const missing = await applyBotSkillFiles(await skillHomeOf(deps, botId, boundary), botId, slug, files, fetch, options);
  assertOwnerBoundary(deps, boundary);
  return missing;
}

export async function setBotSkillEnabledForBot(botId: string, slug: string, enabled: boolean, deps: BotSkillServiceDeps = {}): Promise<void> {
  const boundary = captureOwnerBoundary(deps);
  await setBotSkillEnabled(await skillHomeOf(deps, botId, boundary), botId, slug, enabled);
  assertOwnerBoundary(deps, boundary);
}

export async function deleteBotSkillForBot(
  botId: string,
  slug: string,
  deps: BotSkillServiceDeps = {},
): Promise<boolean> {
  const boundary = captureOwnerBoundary(deps);
  const deleted = await deleteBotSkill(await skillHomeOf(deps, botId, boundary), botId, slug, undefined,
    () => assertOwnerBoundary(deps, boundary));
  assertOwnerBoundary(deps, boundary);
  return deleted;
}

export async function collectBotOwnSkillMounts(
  botId: string,
  deps: BotSkillServiceDeps = {},
): Promise<{
  pluginRoot: string;
  baseline: Awaited<ReturnType<typeof collectTeammateGuideMount>>;
  skills: { name: string; description: string; path: string; filePath: string; updatedAt?: string }[];
}> {
  const boundary = captureOwnerBoundary(deps);
  const userDataDir = await skillHomeOf(deps, botId, boundary);
  const baseline = await collectTeammateGuideMount(userDataDir);
  const root = botSkillRootDir(userDataDir, botId);
  const skillsDir = botSkillsDir(userDataDir, botId);
  const native = skillsDir === path.join(root, 'skills');
  const projected = await cachedBotSkillRuntime(native ? root : path.dirname(skillsDir), async () =>
    projectBotSkillMounts(root, iterateBotSkillRuntimeSummaries(userDataDir, botId), { native }));
  assertOwnerBoundary(deps, boundary);
  return { ...projected, baseline };
}
