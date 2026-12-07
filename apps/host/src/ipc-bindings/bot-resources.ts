import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { resolveMemoryScopeKey, type MakerMemoryManager } from '@cindy/maker-core';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { botProfiles } from '../../../desktop/src/main/localDb/schema.js';
import { createBotMemoryService } from '../../../desktop/src/main/maker-ipc/botMemoryService.js';
import { assertBotSkillDirectory, BotSkillStoreError, deleteBotSkill, listBotSkills, listBotSkillsInDirectory, readBotSkill,
  parseBotSkillFile, readCompatibleBotSkillSource, saveBotSkillSettings, setBotProjectSkillsDir, setBotSkillEnabled,
  withBotSkillWrite } from '../../../desktop/src/main/maker-ipc/botSkillStore.js';
import { botSkillSettingsDetail, botSkillSettingsSummary, patchBotSkillForSettings, readBotCoreSkill } from '../../../desktop/src/main/maker-ipc/botSkillSettingsCore.js';
import { botProfileDir, migrateHostBotSkillHome, migrateLegacyBotProfileFolder, readLegacyBotSkillHomes } from '../../../desktop/src/main/maker-ipc/botProfileFolder.js';
import { resolveBotCanonicalSession } from '../../../desktop/src/main/maker-ipc/botCanonicalSessionRegistry.js';
import { migrateHostTeammateProjectMemory, teammateMemoryDirs, teammateWorkspaceDir } from '../../../desktop/src/main/maker-ipc/botProjectMemory.js';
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
    if (projectMode) assertBotSkillDirectory(scope.root, teammateWorkspaceDir(scope.root, botId));
    return { botId, sessionId: canonical.sessionId, projectMode, home };
  }

  async function migrate(scope: ReturnType<typeof capture>, bot: Awaited<ReturnType<typeof readBot>>) {
    return withBotSkillWrite(bot.home, async () => {
      scope.assertWritable();
      const check = () => {
        scope.assertWritable();
        assertBotSkillDirectory(scope.root, bot.home);
        if (bot.projectMode) assertBotSkillDirectory(scope.root, path.join(bot.home, 'workspace', '.agents', 'skills'));
      };
      const homeMigration = await migrateLegacyBotProfileFolder(scope.root, ports.profileDir, bot.botId, scope.assertWritable, bot.projectMode);
      const skillMigration = await migrateHostBotSkillHome(scope.root, ports.profileDir, bot.botId, bot.projectMode, check);
      if (bot.projectMode) await migrateHostTeammateProjectMemory(scope.root, bot.botId, scope.assertWritable);
      await recoverMisplacedBotMemory(ports.legacyHostCwds(), scope.root, bot.botId, bot.projectMode, scope.assertWritable);
      return homeMigration === 'deferred' || skillMigration === 'deferred';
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
      try { await migrate(scope, await readBot(scope, id)); }
      catch (error) { errors.push(error); }
    }
    scope.assertWritable();
    if (errors.length) throw new AggregateError(errors, 'Companion resource migration could not finish');
  }

  // The service stays shared across calls. Ports forward to the request's captured DB and manager.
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
      // A committed edit can still queue its runtime refresh after the caller closes.
      return { canonicalSessionId: bot.sessionId, scopeKey, assertCurrent: scope.assertOwner, deferIndexWrites: scope.deferIndexWrites };
    },
    async getStore(scopeKey) {
      const { scope, bot, manager } = call.getStore()!;
      for (const dir of await teammateMemoryDirs(scope.root, bot.botId, bot.projectMode)) assertBotSkillDirectory(scope.root, dir);
      scope.assertWritable();
      return manager.getStore(scopeKey, { skipDisabledCheck: true });
    },
    async getReadStore(scopeKey) {
      const { scope, bot, manager } = call.getStore()!;
      const dirs = await teammateMemoryDirs(scope.root, bot.botId, bot.projectMode);
      const previous = await misplacedBotMemory(ports.legacyHostCwds(), scope.root, bot.botId);
      scope.assertCurrent();
      for (const dir of dirs) assertBotSkillDirectory(scope.root, dir);
      return manager.readStore(scopeKey, bot.projectMode ? dirs : undefined, previous);
    },
    async requestRefresh(id) { ports.refreshRuntime(id); },
  });

  async function withMemory<T>(ctx: HostIpcHandlerContext, id: string, write: boolean, work: () => Promise<T>) {
    const scope = capture(ctx, write);
    const bot = await readBot(scope, id.trim());
    const manager = ports.memory();
    if (!manager) throwIpcError('PRECONDITION_FAILED', 'Companion memory is not ready');
    if (write) await migrate(scope, bot);
    const run = () => call.run({ scope, bot, manager }, work);
    const result = await (write ? manager.withWriteAdmission(scope.assertWritable, run) : run());
    scope.assertCurrent();
    return result;
  }

  async function skills<T>(ctx: HostIpcHandlerContext, botId: string, write: boolean,
    work: (scope: ReturnType<typeof capture>, bot: Awaited<ReturnType<typeof readBot>>) => Promise<T>) {
    const scope = capture(ctx, write);
    try {
      const bot = await readBot(scope, botId.trim());
      if (write && await migrate(scope, bot)) {
        throwIpcError('PRECONDITION_FAILED', 'Could not verify ownership of older skills. Your requested change was not applied. Please retry shortly.');
      }
      const result = await work(scope, bot);
      if (write) {
        scope.assertOwner();
        setBotProjectSkillsDir(scope.root, bot.botId, bot.projectMode);
        if (bot.sessionId) ports.refreshRuntime(bot.sessionId);
      }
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
        for (const item of await listBotSkillsInDirectory(dir, enabled, true)) {
          if (!bySlug.has(item.slug)) bySlug.set(item.slug, item);
        }
      }
    }
    if (requestedSlug !== undefined && !bySlug.has(requestedSlug)) requireKnownOwnership();
    return [...bySlug.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  const bindings: Record<string, HostIpcBinding> = {
    [base + 'memory:list']: ([id, query], ctx) => withMemory(ctx, id as string, false, () => memory.list((id as string).trim(), query)),
    [base + 'memory:read']: ([id, filename], ctx) => withMemory(ctx, id as string, false, () => memory.read((id as string).trim(), filename)),
    [base + 'memory:update']: ([args], ctx) => {
      const input = args as BotMemoryUpdateInput;
      return withMemory(ctx, input.botId, true, () => memory.update({ ...input, botId: input.botId.trim() }));
    },
    [base + 'memory:delete']: ([args], ctx) => {
      const input = args as BotMemoryDeleteInput;
      return withMemory(ctx, input.botId, true, () => memory.delete({ ...input, botId: input.botId.trim() }));
    },
    [base + 'skills:core']: (_args, ctx) => { capture(ctx, false); return readBotCoreSkill(); },
    [base + 'skills:list']: ([id], ctx) => skills(ctx, id as string, false, async ({ root }, bot) =>
      (await listSkills(root, bot)).map(botSkillSettingsSummary)),
    [base + 'skills:read']: ([id, slug], ctx) => skills(ctx, id as string, false, async ({ root }, bot) => {
      const name = (slug as string).trim();
      const current = await readBotSkill(root, bot.botId, name, bot);
      if (current) return botSkillSettingsDetail(current);
      const legacy = (await listSkills(root, bot, name)).find(item => item.slug === name);
      if (!legacy) return null;
      const { body } = parseBotSkillFile(await readCompatibleBotSkillSource(legacy.filePath, name, false));
      return botSkillSettingsDetail({ ...legacy, body });
    }),
    [base + 'skills:save']: ([id, args], ctx) => skills(ctx, id as string, true, async (scope, bot) => {
      if (!bot.sessionId) throwIpcError('PRECONDITION_FAILED', 'Buddy unavailable');
      const { slug, name, description, ...input } = args as BotSkillSaveInput;
      const edit = { ...input, slug: slug.trim(), name: name.trim(), description: description.trim() };
      await saveBotSkillSettings(scope.root, bot.botId, edit, { ...bot, assertWritable: scope.assertWritable },
        (source, updatedAt) => patchBotSkillForSettings(source, edit, updatedAt));
    }),
    [base + 'skills:set-enabled']: ([id, slug, enabled], ctx) => skills(ctx, id as string, true, (scope, bot) =>
      setBotSkillEnabled(scope.root, bot.botId, (slug as string).trim(), enabled as boolean, { ...bot, assertWritable: scope.assertWritable })),
    [base + 'skills:delete']: ([id, slug], ctx) => skills(ctx, id as string, true, async (scope, bot) => {
      await deleteBotSkill(scope.root, bot.botId, (slug as string).trim(), { ...bot, assertWritable: scope.assertWritable });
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
