import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { isSafeMemoryMarkdownFilename, resolveExistingMemoryFilename, resolveMemoryScopeKey, type MakerMemoryManager } from '@cindy/maker-core';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { botProfiles } from '../../../desktop/src/main/localDb/schema.js';
import { createBotMemoryService } from '../../../desktop/src/main/maker-ipc/botMemoryService.js';
import { assertBotSkillDirectory, BotSkillStoreError, deleteBotSkill, listBotSkills, listBotSkillsInDirectory, readBotSkill,
  parseBotSkillFile, readCompatibleBotSkillSource, saveBotSkillSettings, setBotProjectSkillsDir, setBotSkillEnabled,
  withBotSkillWrite } from '../../../desktop/src/main/maker-ipc/botSkillStore.js';
import { botSkillSettingsDetail, botSkillSettingsSummary, patchBotSkillForSettings, readBotCoreSkill } from '../../../desktop/src/main/maker-ipc/botSkillSettingsCore.js';
import { captureWorkspaceResources, WorkspaceResourceError } from '../../../desktop/src/main/workspace-migration/service.js';
import { botProfileDir, migrateHostBotSkillHome, migrateLegacyBotProfileFolder, readLegacyBotSkillHomes } from '../../../desktop/src/main/maker-ipc/botProfileFolder.js';
import { isBotSkillTouched } from '../../../desktop/src/main/maker-ipc/botSkillMigrationState.js';
import { resolveBotCanonicalSession } from '../../../desktop/src/main/maker-ipc/botCanonicalSessionRegistry.js';
import { migrateHostTeammateProjectMemory, teammateMemoryDirs, teammateWorkspaceDir } from '../../../desktop/src/main/maker-ipc/botProjectMemory.js';
import { hasPendingLegacyMemoryPublication, validateLegacyMemoryRead } from '../../../desktop/src/main/maker-ipc/legacyBotFilePublication.js';
import { readTeammateProjectMode } from '../../../desktop/src/main/maker-ipc/botWorkspaceRuntime.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { BotMemoryDeleteInput, BotMemoryDetail, BotMemorySummary, BotMemoryUpdateInput } from '../../../desktop/src/shared/botMemory.js';
import type { BotCoreSkill, BotSkillDetail, BotSkillSaveInput, BotSkillSummary } from '../../../desktop/src/shared/botSkill.js';
import { captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../agent/provisional-session-commit.js';
import { misplacedBotMemory, recoverMisplacedBotMemory } from '../agent/bot-memory-upgrade.js';
import { HostIpcOwnerScopeChangedError } from '../typed-error.mjs';
import type { HostIpcBinding, ResultFields } from './index.js';

const base = 'local-db:bots:';
export interface HostBotResourcePorts extends HostTaskWriteAdmissionDeps {
  profileDir: string;
  legacyHostCwds(): readonly string[];
  memory(): MakerMemoryManager | null;
  refreshRuntime(sessionId: string): void;
}

export function createHostBotResources(ports: HostBotResourcePorts) {
  function capture(ctx: Pick<HostIpcHandlerContext, 'owner' | 'signal'>, write: boolean) {
    const database = getCurrentDbClientSnapshot();
    const assertOwner = () => {
      if (ports.isOwnerBoundaryPending() || !matchesHostIpcOwnerStamp(ctx.owner, ports.readOwnerStamp())
        || database !== getCurrentDbClientSnapshot() || (database && database.userId !== ctx.owner.dataOwnerId)) {
        throw new HostIpcOwnerScopeChangedError();
      }
    };
    const assertCurrent = () => { ctx.signal.throwIfAborted(); assertOwner(); };
    assertCurrent();
    if (!database) throwIpcError('PRECONDITION_FAILED', 'Companion database is not ready');
    const holdGeneration = ports.profileHoldGeneration();
    const admission = write ? captureHostTaskWriteAdmission(ports, ctx) : null;
    let holdRefusal: unknown;
    const assertWritable = () => {
      assertCurrent();
      try { admission?.(); }
      catch (error) {
        if (holdGeneration !== ports.profileHoldGeneration()
          && (error as { reason?: string })?.reason !== 'HOST_OWNER_WRITE_DRAINING') holdRefusal = error;
        throw error;
      }
    };
    const deferIndexWrites = (error: unknown) => {
      assertCurrent();
      return holdRefusal !== undefined && error === holdRefusal;
    };
    if (write) assertWritable();
    return { database, root: ownerScopedPath(ports.profileDir, database.userId), assertOwner, assertCurrent, assertWritable, deferIndexWrites };
  }

  async function readBot(scope: ReturnType<typeof capture>, botId: string) {
    const db = scope.database.client;
    const [row] = await db.drizzle.select({ status: botProfiles.status })
      .from(botProfiles).where(eq(botProfiles.id, botId)).limit(1);
    scope.assertCurrent();
    if (!row || row.status === 'deleting') throwIpcError('NOT_FOUND', 'Buddy not found');
    const [projectMode, canonical] = await Promise.all([readTeammateProjectMode(botId, db), resolveBotCanonicalSession(botId, db)]);
    scope.assertCurrent();
    const home = botProfileDir(scope.root, botId);
    assertBotSkillDirectory(ports.profileDir, home);
    let workspace: string | undefined;
    let assertWorkspaceCurrent: (() => void) | undefined;
    if (projectMode) {
      try {
        const captured = await captureWorkspaceResources(scope.root, botId);
        workspace = captured.directory;
        assertWorkspaceCurrent = () => {
          try { captured.assertCurrent(); }
          catch (error) {
            if (error instanceof WorkspaceResourceError) throwIpcError('PRECONDITION_FAILED', error.message);
            throw error;
          }
        };
      }
      catch (error) {
        if (error instanceof WorkspaceResourceError) throwIpcError('PRECONDITION_FAILED', error.message);
        throw error;
      }
    }
    return { botId, sessionId: canonical.sessionId, projectMode, home, workspace, assertWorkspaceCurrent,
      assertWritable: () => { scope.assertWritable(); assertWorkspaceCurrent?.(); } };
  }

  function assertResourceDirectory(scope: ReturnType<typeof capture>, bot: Awaited<ReturnType<typeof readBot>>, directory: string) {
    const relative = bot.workspace ? path.relative(bot.workspace, directory) : '';
    const inWorkspace = !!bot.workspace && !!relative && !relative.startsWith('..') && !path.isAbsolute(relative);
    assertBotSkillDirectory(inWorkspace ? bot.workspace! : scope.root, directory);
  }

  async function migrate(scope: ReturnType<typeof capture>, bot: Awaited<ReturnType<typeof readBot>>) {
    return withBotSkillWrite(bot.home, async () => {
      bot.assertWritable();
      const check = () => {
        bot.assertWritable();
        assertBotSkillDirectory(scope.root, bot.home);
        if (bot.projectMode) assertResourceDirectory(scope, bot, path.join(bot.workspace!, '.agents', 'skills'));
      };
      const movedWorkspace = bot.workspace === teammateWorkspaceDir(scope.root, bot.botId) ? undefined : bot.workspace;
      await migrateLegacyBotProfileFolder(scope.root, ports.profileDir, bot.botId, bot.assertWritable, bot.projectMode, movedWorkspace);
      await migrateHostBotSkillHome(scope.root, ports.profileDir, bot.botId, bot.projectMode, check, movedWorkspace);
      const projectMigration = bot.projectMode
        ? await migrateHostTeammateProjectMemory(scope.root, bot.botId, bot.assertWritable, bot.workspace) : undefined;
      const misplacedMigration = await recoverMisplacedBotMemory(ports.legacyHostCwds(), scope.root, bot.botId,
        bot.projectMode, bot.assertWritable, bot.workspace);
      const pending = projectMigration ?? new Map<string, Error | undefined>();
      for (const [filename, error] of misplacedMigration ?? []) {
        if (error || !pending.has(filename)) pending.set(filename, error);
      }
      return pending;
    });
  }

  async function migrateOwner() {
    const ctx = { owner: ports.readOwnerStamp(), signal: new AbortController().signal };
    if (!ctx.owner.dataOwnerId) return;
    const scope = capture(ctx, true);
    await ports.memory()?.repairDeferredIndexes(scope.assertWritable);
    const rows = await scope.database.client.drizzle.select({ id: botProfiles.id, status: botProfiles.status }).from(botProfiles);
    const errors: unknown[] = [];
    for (const { id, status } of rows) {
      scope.assertWritable();
      if (status === 'deleting') continue;
      try {
        for (const error of (await migrate(scope, await readBot(scope, id))).values()) {
          if (error) errors.push(error);
        }
      }
      catch (error) { errors.push(error); }
    }
    scope.assertWritable();
    if (errors.length) throw new AggregateError(errors, 'Companion resource migration could not finish');
  }

  const call = new AsyncLocalStorage<{
    scope: ReturnType<typeof capture>;
    bot: Awaited<ReturnType<typeof readBot>>;
    manager: MakerMemoryManager;
  }>();
  const memory = createBotMemoryService({
    async readBot() {
      const { scope, bot } = call.getStore()!;
      const scopeKey = bot.projectMode ? await resolveMemoryScopeKey(teammateWorkspaceDir(scope.root, bot.botId)) : undefined;
      scope.assertCurrent();
      return { canonicalSessionId: bot.sessionId, scopeKey, assertCurrent: scope.assertOwner, deferIndexWrites: scope.deferIndexWrites };
    },
    async getStore(scopeKey) {
      const { scope, bot, manager } = call.getStore()!;
      const dirs = await teammateMemoryDirs(scope.root, bot.botId, bot.projectMode, bot.workspace);
      for (const dir of dirs) assertResourceDirectory(scope, bot, dir);
      bot.assertWritable();
      return manager.getStore(scopeKey, { skipDisabledCheck: true, projectMemoryDir: bot.projectMode ? dirs[0] : undefined });
    },
    async getReadStore(scopeKey) {
      const { scope, bot, manager } = call.getStore()!;
      const dirs = await teammateMemoryDirs(scope.root, bot.botId, bot.projectMode, bot.workspace);
      const previous = await misplacedBotMemory(ports.legacyHostCwds(), scope.root, bot.botId);
      scope.assertCurrent();
      bot.assertWorkspaceCurrent?.();
      for (const dir of dirs) assertResourceDirectory(scope, bot, dir);
      return manager.readStore(scopeKey, bot.projectMode ? dirs : undefined, previous,
        (file, opened) => validateLegacyMemoryRead(scope.root, file, opened));
    },
    async requestRefresh(id) { ports.refreshRuntime(id); },
  }, 'immediate');

  async function withMemory<T>(ctx: HostIpcHandlerContext, id: string, mutation: { filename: string } | null,
    work: (filename?: string) => Promise<T>) {
    const scope = capture(ctx, !!mutation);
    const bot = await readBot(scope, id.trim());
    const manager = ports.memory();
    if (!manager) throwIpcError('PRECONDITION_FAILED', 'Companion memory is not ready');
    let filename = mutation?.filename;
    if (mutation) {
      const pending = await migrate(scope, bot);
      const [directory] = await teammateMemoryDirs(scope.root, bot.botId, bot.projectMode, bot.workspace);
      assertResourceDirectory(scope, bot, directory);
      const existing = await resolveExistingMemoryFilename(directory, mutation.filename);
      bot.assertWritable();
      const name = existing ?? mutation.filename;
      let unresolved = pending.has(name) || pending.has(mutation.filename);
      for (const key of pending.keys()) {
        if (unresolved || !existing) break;
        unresolved = await resolveExistingMemoryFilename(directory, key) === existing;
      }
      bot.assertWritable();
      if (unresolved || (existing && hasPendingLegacyMemoryPublication(scope.root, path.join(directory, existing)))) {
        throwIpcError('PRECONDITION_FAILED', 'Legacy memory could not be safely imported; check the destination and retry');
      }
      if (!existing && bot.projectMode && isSafeMemoryMarkdownFilename(mutation.filename, { allowIndex: true })) {
        throwIpcError('NOT_FOUND', 'Memory not found');
      }
      filename = name;
    }
    const run = () => call.run({ scope, bot, manager }, () => work(filename));
    const result = await (mutation ? manager.withWriteAdmission(bot.assertWritable, run) : run());
    if (!mutation) bot.assertWorkspaceCurrent?.();
    scope.assertCurrent();
    return result;
  }

  async function skills<T>(ctx: HostIpcHandlerContext, botId: string, write: boolean,
    work: (scope: ReturnType<typeof capture>, bot: Awaited<ReturnType<typeof readBot>>) => Promise<T>) {
    const scope = capture(ctx, write);
    try {
      const bot = await readBot(scope, botId.trim());
      if (write) await migrate(scope, bot);
      const result = await work(scope, bot);
      if (write) {
        scope.assertOwner();
        setBotProjectSkillsDir(scope.root, bot.botId, bot.projectMode);
        if (bot.sessionId) ports.refreshRuntime(bot.sessionId);
      } else bot.assertWorkspaceCurrent?.();
      scope.assertCurrent();
      return result;
    } catch (error) {
      if (!(error instanceof BotSkillStoreError)) throw error;
      if (error.errorCode === 'NOT_FOUND') throwIpcError('NOT_FOUND', 'Skill does not exist');
      throwIpcError(write ? 'PRECONDITION_FAILED' : 'INVALID_PARAMS', 'Skill is unavailable; refresh before retrying');
    }
  }

  async function listSkills(root: string, bot: Awaited<ReturnType<typeof readBot>>, requestedSlug?: string) {
    const { homes, pendingOwnerClaim } = await readLegacyBotSkillHomes(root, ports.profileDir, bot.botId);
    const requireKnownOwnership = () => {
      if (pendingOwnerClaim) throwIpcError('PRECONDITION_FAILED', 'Legacy skills are awaiting owner confirmation and migration');
    };
    if (requestedSlug === undefined) requireKnownOwnership();
    const list = await listBotSkills(root, bot.botId, true, true, bot);
    const bySlug = new Map(list.map(item => [item.slug, item]));
    for (const legacy of homes) {
      for (const enabled of [true, false]) {
        const dir = path.join(legacy, enabled ? 'skills' : 'disabled-skills');
        assertBotSkillDirectory(ports.profileDir, dir);
        for (const item of await listBotSkillsInDirectory(dir, enabled, true, slug =>
          !bySlug.has(slug) && !isBotSkillTouched(bot.home, slug, bot.workspace))) {
          if (!bySlug.has(item.slug)) bySlug.set(item.slug, item);
        }
      }
    }
    if (requestedSlug !== undefined && !bySlug.has(requestedSlug)) requireKnownOwnership();
    return [...bySlug.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  const bindings: Record<string, HostIpcBinding> = {
    [base + 'memory:list']: ([id, query], ctx) => withMemory(ctx, id as string, null, () => memory.list((id as string).trim(), query)),
    [base + 'memory:read']: ([id, filename], ctx) => withMemory(ctx, id as string, null, () => memory.read((id as string).trim(), filename)),
    [base + 'memory:update']: ([args], ctx) => {
      const input = args as BotMemoryUpdateInput;
      return withMemory(ctx, input.botId, input, (filename = input.filename) =>
        memory.update({ ...input, filename, botId: input.botId.trim() }));
    },
    [base + 'memory:delete']: ([args], ctx) => {
      const input = args as BotMemoryDeleteInput;
      return withMemory(ctx, input.botId, input, (filename = input.filename) =>
        memory.delete({ ...input, filename, botId: input.botId.trim() }));
    },
    [base + 'skills:core']: (_args, ctx) => { capture(ctx, false); return readBotCoreSkill(); },
    [base + 'skills:list']: ([id], ctx) => skills(ctx, id as string, false, async ({ root }, bot) =>
      (await listSkills(root, bot)).map(botSkillSettingsSummary)),
    [base + 'skills:read']: ([id, slug], ctx) => skills(ctx, id as string, false, async ({ root }, bot) => {
      const name = (slug as string).trim();
      const current = await readBotSkill(root, bot.botId, name, bot);
      if (current) return botSkillSettingsDetail(current);
      if (isBotSkillTouched(bot.home, name, bot.workspace)) return null;
      const legacy = (await listSkills(root, bot, name)).find(item => item.slug === name);
      if (!legacy) return null;
      const { body } = parseBotSkillFile(await readCompatibleBotSkillSource(legacy.filePath, name, false));
      return botSkillSettingsDetail({ ...legacy, body });
    }),
    [base + 'skills:save']: ([id, args], ctx) => skills(ctx, id as string, true, async (scope, bot) => {
      if (!bot.sessionId) throwIpcError('PRECONDITION_FAILED', 'Buddy unavailable');
      const { slug, name, description, ...input } = args as BotSkillSaveInput;
      const edit = { ...input, slug: slug.trim(), name: name.trim(), description: description.trim() };
      await saveBotSkillSettings(scope.root, bot.botId, edit, bot,
        (source, updatedAt) => patchBotSkillForSettings(source, edit, updatedAt));
    }),
    [base + 'skills:set-enabled']: ([id, slug, enabled], ctx) => skills(ctx, id as string, true, (scope, bot) =>
      setBotSkillEnabled(scope.root, bot.botId, (slug as string).trim(), enabled as boolean, bot)),
    [base + 'skills:delete']: ([id, slug], ctx) => skills(ctx, id as string, true, async (scope, bot) => {
      await deleteBotSkill(scope.root, bot.botId, (slug as string).trim(), bot);
    }),
  };
  return { bindings, migrateOwner };
}

const memoryFields = { filename: 'required', type: 'required', title: 'required', updatedAt: 'required' } as const;
const memoryDetail = { ...memoryFields, body: 'required' } satisfies ResultFields<BotMemoryDetail>;
const skillFields = { slug: 'required', name: 'required', description: 'required', updatedAt: 'required', enabled: 'optional' } satisfies ResultFields<BotSkillSummary>;
export const BOT_RESOURCES_RESULT_FIELDS = {
  [`${base}memory:list`]: { 'result[]': { ...memoryFields, preview: 'required' } satisfies ResultFields<BotMemorySummary> },
  [`${base}memory:read`]: { result: memoryDetail },
  [`${base}memory:update`]: { result: memoryDetail },
  [`${base}skills:core`]: { result: { name: 'required', description: 'required', body: 'required' } satisfies ResultFields<BotCoreSkill> },
  [`${base}skills:list`]: { 'result[]': skillFields },
  [`${base}skills:read`]: { result: { ...skillFields, body: 'required' } satisfies ResultFields<BotSkillDetail> },
} as const;
