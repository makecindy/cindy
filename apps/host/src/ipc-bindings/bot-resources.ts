import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { botProfiles } from '../../../desktop/src/main/localDb/schema.js';
import { assertBotSkillDirectory, BotSkillStoreError, deleteBotSkill, listBotSkills, listBotSkillsInDirectory, readBotSkill,
  parseBotSkillFile, readCompatibleBotSkillSource, saveBotSkillSettings, setBotProjectSkillsDir, setBotSkillEnabled,
  withBotSkillWrite } from '../../../desktop/src/main/maker-ipc/botSkillStore.js';
import { botSkillSettingsDetail, botSkillSettingsList, patchBotSkillForSettings, readBotCoreSkill } from '../../../desktop/src/main/maker-ipc/botSkillSettingsCore.js';
import { captureWorkspaceResources, WorkspaceResourceError } from '../../../desktop/src/main/workspace-migration/service.js';
import { botProfileDir, isRealSkillSlot, migrateHostBotSkillHomeExclusively, readLegacyBotSkillHomes } from '../../../desktop/src/main/maker-ipc/botProfileFolder.js';
import { BotSkillMigrationAdmissionError } from '../../../desktop/src/main/maker-ipc/botSkillMigrationAdmission.js';
import { BOT_SKILL_SLOTS, isBotSkillTouched } from '../../../desktop/src/main/maker-ipc/botSkillMigrationState.js';
import { resolveBotCanonicalSession } from '../../../desktop/src/main/maker-ipc/botCanonicalSessionRegistry.js';
import { readTeammateProjectMode } from '../../../desktop/src/main/maker-ipc/botWorkspaceRuntime.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { BotCoreSkill, BotSkillDetail, BotSkillListItem, BotSkillSaveInput, BotSkillSummary } from '../../../desktop/src/shared/botSkill.js';
import { captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../agent/provisional-session-commit.js';
import { HostIpcOwnerScopeChangedError } from '../typed-error.mjs';
import type { HostIpcBinding, ResultFields } from './index.js';

import { listBotProjectOptions } from '../../../desktop/src/main/maker-ipc/botProjectOptionsCore.js';
import { listBotDelegationHistory } from '../../../desktop/src/main/maker-ipc/botDelegationHistory.js';
import { normalizeLinkedProjectStore } from '../../../desktop/src/main/maker-ipc/botLinkedProjectStoreCore.js';
import { isBotVisibleRemotely } from '../../../desktop/src/main/localDb/ipc/botRemoteVisibility.js';
import { listProjectAliases } from '../../../desktop/src/main/localDb/ipc/projectAliasesCore.js';
import { listRecentWorkdirs } from '../../../desktop/src/main/localDb/ipc/recentWorkdirsCore.js';
import { inspectSidebarHiddenProjectKeys } from '../../../desktop/src/main/sidebarSettingsStoreCore.js';

import { setTaskBotAttachment } from '../../../desktop/src/main/maker-ipc/botTaskAttachmentCore.js';
import { MAKER_PUSH } from '../../../desktop/src/main/maker-ipc/channels.js';
import { readBoundedFileNoFollow } from '../../../desktop/src/main/utils/readBoundedFile.js';

const base = 'local-db:bots:';
const MAX_WORKBENCH_BYTES = 8 * 1024 * 1024;

async function readOwnerLinkedProjects(profileDir: string, ownerId: string, botId: string) {
  const profile = await realpath(profileDir);
  const directory = botProfileDir(ownerScopedPath(profile, ownerId), botId);
  const name = 'workbench.json';
  const parts = [...path.relative(profile, directory).split(path.sep), name];
  const flags = constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0);
  const profileHandle = await open(profile, flags);
  try {
    const originalBuddyHandle = await open(directory, flags);
    try {
      const { attestOpenFileWithinDirectory } = await import('../../../../packages/lizi-im/src/feishu/outbound.js');
      const bytes = await readBoundedFileNoFollow(path.join(directory, name), MAX_WORKBENCH_BYTES, {
        nonBlocking: true, rejectHardLinks: true,
        attestOpenFile: async fileDescriptor => await attestOpenFileWithinDirectory(fileDescriptor, profileHandle.fd, parts)
          && await attestOpenFileWithinDirectory(fileDescriptor, originalBuddyHandle.fd, [name]),
      });
      const store = bytes && normalizeLinkedProjectStore(JSON.parse(bytes.toString('utf8')));
      if (store) return store.directories;
    } finally { await originalBuddyHandle.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
  } finally { await profileHandle.close(); }
  throwIpcError('PRECONDITION_FAILED', 'Buddy project metadata could not be safely read');
}

export interface HostBotResourcePorts extends HostTaskWriteAdmissionDeps {
  profileDir: string;
  refreshRuntime(sessionId: string): void;
  publish?(event: {
    type: 'plugin_push';
    channel: typeof MAKER_PUSH.BOT_WORKBENCH_CHANGED;
    payload: { botId: string };
    ownerStamp?: HostIpcHandlerContext['owner'];
  }): void;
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
    const admission = write ? captureHostTaskWriteAdmission(ports, ctx) : null;
    const assertWritable = () => { assertCurrent(); admission?.(); };
    if (write) assertWritable();
    return { database, root: ownerScopedPath(ports.profileDir, database.userId), assertOwner, assertCurrent, assertWritable };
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
      await migrateHostBotSkillHomeExclusively({
        ownerRoot: scope.root, profileRoot: ports.profileDir, ownerId: scope.database.userId, botId: bot.botId,
        async readProjectMode() {
          const mode = await readTeammateProjectMode(bot.botId, scope.database.client);
          if (mode !== bot.projectMode) throwIpcError('PRECONDITION_FAILED', 'Buddy project mode changed; retry');
          return mode;
        },
        assertWritable: check,
        async verifyBot() {
          const [row] = await scope.database.client.drizzle.select({ status: botProfiles.status })
            .from(botProfiles).where(eq(botProfiles.id, bot.botId)).limit(1);
          check();
          if (!row || row.status === 'deleting') throwIpcError('NOT_FOUND', 'Buddy not found');
        },
      }).catch(error => {
        if (error instanceof BotSkillMigrationAdmissionError
          || (error instanceof Error && /^MIGRATION_(BUSY|LOCK_UNAVAILABLE)$/.test(error.message))) {
          throwIpcError('PRECONDITION_FAILED', 'Legacy skills are being migrated; retry shortly');
        }
        throw error;
      });
    });
  }

  async function migrateOwner() {
    const ctx = { owner: ports.readOwnerStamp(), signal: new AbortController().signal };
    if (!ctx.owner.dataOwnerId) return;
    const scope = capture(ctx, true);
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
      if (error.errorCode === 'READ_FAILED') throwIpcError('PRECONDITION_FAILED', 'Could not list personal skills');
      throwIpcError(write ? 'PRECONDITION_FAILED' : 'INVALID_PARAMS', 'Skill is unavailable; refresh before retrying');
    }
  }

  async function listSkills(root: string, bot: Awaited<ReturnType<typeof readBot>>, requestedSlug?: string, unreadable?: Set<string>) {
    const { homes, pendingOwnerClaim } = await readLegacyBotSkillHomes(root, ports.profileDir, bot.botId);
    const requireKnownOwnership = () => {
      if (pendingOwnerClaim) throwIpcError('PRECONDITION_FAILED', 'Legacy skills are awaiting owner confirmation and migration');
    };
    if (requestedSlug === undefined) requireKnownOwnership();
    const list = await listBotSkills(root, bot.botId, true, true, bot, unreadable);
    const bySlug = new Map(list.map(item => [item.slug, item]));
    for (const legacy of homes) {
      assertBotSkillDirectory(ports.profileDir, legacy);
      for (const slot of BOT_SKILL_SLOTS) {
        if (!bot.projectMode && slot.startsWith('workspace/')) continue;
        if (!isRealSkillSlot(legacy, slot)) continue;
        const dir = path.join(legacy, slot);
        for (const item of await listBotSkillsInDirectory(dir, slot !== 'disabled-skills', true, slug =>
          !bySlug.has(slug) && !unreadable?.has(slug) && !isBotSkillTouched(bot.home, slug, bot.workspace), unreadable)) {
          if (!bySlug.has(item.slug)) bySlug.set(item.slug, item);
        }
      }
    }
    if (requestedSlug !== undefined && !bySlug.has(requestedSlug)) requireKnownOwnership();
    return [...bySlug.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  const bindings: Record<string, HostIpcBinding> = {
    [base + 'projects:list']: async ([rawId], ctx) => {
      const scope = capture(ctx, false);
      const botId = (rawId as string).trim();
      const db = scope.database.client;
      const [profile] = await db.drizzle.select({ status: botProfiles.status, hiddenAt: botProfiles.hiddenAt })
        .from(botProfiles).where(eq(botProfiles.id, botId)).limit(1);
      scope.assertCurrent();
      if (!profile || !isBotVisibleRemotely(profile)) throwIpcError('NOT_FOUND', 'Buddy not found');
      const hiddenKeys = inspectSidebarHiddenProjectKeys(ports.profileDir);
      if (!hiddenKeys) throwIpcError('PRECONDITION_FAILED', 'Sidebar settings are unavailable');
      const [linked, registered, aliases] = await Promise.all([
        readOwnerLinkedProjects(ports.profileDir, scope.database.userId, botId), listRecentWorkdirs(db, hiddenKeys), listProjectAliases(db),
      ]);
      const result = await listBotProjectOptions(linked, registered, aliases,
        () => hiddenKeys, scope.assertCurrent);
      scope.assertCurrent();
      return result;
    },
    'maker:bot-delegations:list': async ([sessionId], ctx) => {
      const scope = capture(ctx, false);
      const result = await listBotDelegationHistory(sessionId as string, scope.database.client);
      scope.assertCurrent();
      return result;
    },
    [base + 'skills:core']: (_args, ctx) => { capture(ctx, false); return readBotCoreSkill(); },
    [base + 'skills:list']: ([id], ctx) => skills(ctx, id as string, false, async ({ root }, bot) =>
      botSkillSettingsList(await listSkills(root, bot))),
    [base + 'skills:list-for-sync']: ([id], ctx) => skills(ctx, id as string, false, async ({ root }, bot) => {
      const unreadable = new Set<string>();
      return botSkillSettingsList(await listSkills(root, bot, undefined, unreadable), unreadable);
    }),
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
    [base + 'tasks:set-owner']: async ([rawSessionId, rawBotId], ctx) => {
      const scope = capture(ctx, true);
      const res = await setTaskBotAttachment(
        {
          client: scope.database.client,
          userDataDir: scope.root,
          assertCurrent: scope.assertWritable,
          notifyBotChanged: (botId) => {
            ports.publish?.({
              type: 'plugin_push',
              channel: MAKER_PUSH.BOT_WORKBENCH_CHANGED,
              payload: { botId },
              ownerStamp: ctx.owner,
            });
          },
        },
        {
          sessionIds: [String(rawSessionId)],
          botId: rawBotId === null ? null : String(rawBotId),
        },
      );
      scope.assertCurrent();
      if (!res.ok) {
        if (res.errorCode === 'NOT_FOUND') throwIpcError('NOT_FOUND', res.message);
        if (res.errorCode === 'INVALID_ARGS' || res.errorCode === 'REMOTE_UNSUPPORTED') {
          throwIpcError('INVALID_PARAMS', res.message);
        }
        throwIpcError('PRECONDITION_FAILED', res.message);
      }
      return {
        botId: res.botId,
        updatedSessionIds: res.updatedSessionIds,
        unchangedSessionIds: res.unchangedSessionIds,
      };
    },
  };
  return { bindings, migrateOwner };
}

const skillFields = { slug: 'required', name: 'required', description: 'required', updatedAt: 'required', enabled: 'optional' } satisfies ResultFields<BotSkillSummary>;
export const BOT_RESOURCES_RESULT_FIELDS = {
  [`${base}projects:list`]: { 'result[]': { id: 'required', name: 'required', path: 'required', deviceId: 'optional', linked: 'required', available: 'required' } },
  'maker:bot-delegations:list': {
    'result|0': { ok: 'required', delegations: 'required' },
    'result|0.delegations[]': {
      id: 'required', requestingBotId: 'required', targetBotId: 'required', targetBotName: 'required', parentSessionId: 'required',
      childSessionId: 'required', title: 'required', objective: 'required', contextRefs: 'required', permissionSnapshot: 'required',
      lineage: 'required', targetProfileVersion: 'required', depth: 'required', status: 'required', pendingInteraction: 'required',
      resultSummary: 'required', artifacts: 'required', lastError: 'required', createdAt: 'required', acceptedAt: 'required',
      completedAt: 'required', updatedAt: 'required',
    },
    'result|0.delegations[].artifacts[]': { path: 'required', absolutePath: 'optional', status: 'required' },
    'result|0.delegations[].pendingInteraction': { requestId: 'required', kind: 'required', summary: 'required', raisedAt: 'required' },
    'result|1': { ok: 'required', errorCode: 'required', message: 'required' },
  },
  [`${base}skills:core`]: { result: { name: 'required', description: 'required', body: 'required' } satisfies ResultFields<BotCoreSkill> },
  [`${base}skills:list`]: { 'result[]': skillFields },
  [`${base}skills:list-for-sync`]: { 'result[]': { ...skillFields, unreadable: 'optional' } satisfies ResultFields<BotSkillListItem> },
  [`${base}skills:read`]: { result: { ...skillFields, body: 'required' } satisfies ResultFields<BotSkillDetail> },
  [`${base}tasks:set-owner`]: { result: { botId: 'required', updatedSessionIds: 'required', unchangedSessionIds: 'required' } },
} as const;
