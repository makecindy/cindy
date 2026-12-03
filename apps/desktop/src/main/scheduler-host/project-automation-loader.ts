import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

import { and, eq, isNotNull } from 'drizzle-orm';

import type {
  CreateScheduleInput,
  Logger,
  Schedule,
  ScheduleNotifyConfig,
  ScheduleRunner,
  Scheduler,
  UpdateScheduleInput,
} from '@cindy/maker-scheduler';

import { projectAutomationConsents, schedules, sessions } from '../localDb/schema';
import { projectAutomationConsentToRow } from '../localDb/mapper';
import { PROJECT_AUTOMATION_REL_SEGMENTS } from '../../shared/projectAutomationPaths';
import { withCrossProcessLock } from '../device-link/crossProcessLock.js';
import { migrateLegacyXdmakerDir } from '../utils/legacyXdmakerMigration';
import type { DrizzleScheduleStorage, SchedulerDrizzleDb } from './storage.desktop';
import type { TeammateProjectState } from './ownTeammateProject';
import {
  createProjectAutomationGuardStore,
  withProjectAutomationGuard,
  type ProjectAutomationDispatchBlockReason,
  type ProjectAutomationGuardStateConfig,
  type ProjectAutomationGuardStore,
} from './projectAutomationGuards';

/**
 * ProjectAutomationLoader reads .cindy/automations/schedules.json and syncs it
 * into the scheduler DB.
 *
 * Repository changes are previews until the user confirms that exact snapshot.
 * Explicit editor writes apply only the selected schedule, never import siblings.
 * Existing schedules keep their saved definition; repository contents cannot
 * mutate it in the background. The legacy consent table is toast bookkeeping,
 * not evidence that the user approved an import.
 */
const AUTOMATIONS_REL_PATH = path.join(...PROJECT_AUTOMATION_REL_SEGMENTS);
const CACHE_TTL_MS = 5_000;
const PROJECT_SCHEDULE_ID_RE = /^[a-z0-9][a-z0-9-]*$/;

export interface ProjectAutomationsFile {
  version: 1;
  schedules: ProjectScheduleConfig[];
}

export interface ProjectScheduleConfig {
  id: string;
  name: string;
  prompt: string;
  cronExpr: string;
  timezone?: string;
  recurring?: boolean;
  manual?: boolean;
  intervalMs?: number;
  expireAt?: number;
  agentKind?: 'claude-code' | 'codex' | 'pi' | 'acp';
  /** 显式模型选择的 Harness；省略时保留旧配置的跟随绑定任务语义。 */
  modelAgentKind?: 'claude-code' | 'codex' | 'pi' | 'acp';
  modelAgentDeviceId?: string;
  /** Bot project model inheritance; new supplied tasks opt in, explicit models take precedence. Stored in the project file only. */
  followTeammateModel?: boolean;
  model?: string;
  /** 可选：显式来源(供应商)id。省略 → 走原生默认来源（与旧配置字节级一致）。详见 Schedule.providerId。 */
  providerId?: string;
  /** Agent 运行位置，相对项目自动化所在电脑；省略 = 本机。 */
  agentDeviceId?: string;
  effort?: string;
  /**
   * 模型组(模式)id，每台电脑按自己的 model-groups.json 解析；这台电脑没有这个模式时按上面的具体模型运行。
   * 详见 Schedule.modelGroup。
   */
  modelGroup?: string;
  /** Codex Fast 模式开关，仅 Codex 有意义。详见 Schedule.fastMode。 */
  fastMode?: boolean | 'ultrafast';
  useWorktree?: boolean;
  persistentSession?: boolean;
  silentWhenIdle?: boolean;
  /**
   * 前置检查脚本(Pre-run Hook)。省略 = 未启用;reconcile 恒带 key,配置文件里
   * 删掉即清空 DB 里的 hook。与 renderer projectAutomationConfig.ts 同形。
   */
  preRunHook?: { command: string; timeoutMs?: number };
  notify?: { desktop?: boolean; feishu?: boolean; wecomGroup?: boolean };
}

export interface ReconcileResult {
  workingDir: string;
  inserted: number;
  updated: number;
  deleted: number;
  skipped: 'no-file' | 'parse-error' | 'migration-incomplete' | null;
  pendingImport?: ProjectAutomationImport;
}

export interface ProjectAutomationImport {
  workingDir: string;
  configHash: string;
  schedules: ProjectScheduleConfig[];
  removedNames: string[];
}

export type ProjectAutomationEvent = {
  type: 'reconciled';
  workingDir: string;
  inserted: number;
  updated: number;
  deleted: number;
  isFirstTime: boolean;
  hashChanged: boolean;
} | { type: 'import-required'; pendingImport: ProjectAutomationImport };

type CachedRead =
  | { kind: 'loaded'; content: string; configHash: string; schedules: ProjectScheduleConfig[] }
  | { kind: 'missing' }
  | { kind: 'parse-error' }
  | { kind: 'read-error'; error: unknown }
  | { kind: 'migration-incomplete' };

type Listener = (event: ProjectAutomationEvent) => void;

// Shared across all ProjectAutomationLoader instances in this process so concurrent loaders
// operating on the same physical project serialize strictly (with cross-process lock when guardState is configured).
const sharedProjectMutationTails = new Map<string, Promise<void>>();
const PROJECT_LOCK_WAIT_MS = 12_000;

export class ProjectAutomationLoader {
  private readonly cache = new Map<string, { value: CachedRead; ts: number }>();
  private readonly inflight = new Map<string, Promise<CachedRead>>();
  private readonly listeners = new Set<Listener>();
  private readonly guards: ProjectAutomationGuardStore;

  constructor(
    private readonly deps: {
      scheduler: Scheduler;
      storage: DrizzleScheduleStorage;
      getDb: () => SchedulerDrizzleDb;
      logger: Logger;
      /** null for ordinary projects; deleted teammate folders must never be imported again. */
      getTeammateProjectState?: (workingDir: string) => Promise<TeammateProjectState | null>;
      supportsDesktopNotification?: boolean;
      validateSchedule?: (schedule: ProjectCreateScheduleInput, config: ProjectScheduleConfig) => Promise<void>;
      /** Optional owner-scoped guard file (`owners/<owner-key>/project-automation-guards.json`); omits to in-memory map in standalone tests. */
      guardState?: ProjectAutomationGuardStateConfig;
    },
  ) {
    this.guards = createProjectAutomationGuardStore(deps.guardState);
  }

  onEvent(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async loadProjectSchedules(workingDir: string): Promise<ProjectScheduleConfig[] | null> {
    const result = await this.readProjectAutomations(workingDir);
    return result.kind === 'loaded' ? result.schedules : null;
  }

  /** Read the opt-in fresh at dispatch; stale/unreadable data must not pick another model. */
  async followsTeammateModel(workingDir: string, id: string): Promise<boolean> {
    const read = await this.readProjectAutomationsFromDisk(workingDir);
    if (read.kind !== 'loaded') throw new Error('schedule route unavailable: project automation config unreadable');
    const config = read.schedules.find(item => item.id === id);
    if (!config) throw new Error('schedule route unavailable: project automation was removed');
    return config.followTeammateModel === true && !config.model?.trim();
  }

  computeHash(content: string): string {
    return createHash('sha256').update(content).digest('hex');
  }

  async hasConsent(workingDir: string, configHash: string): Promise<boolean> {
    return (await this.getLastHash(workingDir)) === configHash;
  }

  async saveConsent(workingDir: string, configHash: string): Promise<void> {
    const now = Date.now();
    const row = projectAutomationConsentToRow({
      workingDir,
      consentedAt: now,
      configHash,
    });
    await this.deps.getDb()
      .insert(projectAutomationConsents)
      .values(row)
      .onConflictDoUpdate({
        target: projectAutomationConsents.workingDir,
        set: { consentedAt: now, configHash },
      });
  }

  async listPendingImports(): Promise<ProjectAutomationImport[]> {
    const pending: ProjectAutomationImport[] = [];
    for (const workingDir of await this.listKnownWorkingDirs()) {
      const result = await this.reconcile(workingDir);
      if (result.pendingImport) pending.push(result.pendingImport);
    }
    return pending;
  }

  async reconcile(workingDir: string, approvedHash?: string): Promise<ReconcileResult> {
    return this.serializeProjectMutation(workingDir, () => this.reconcileUnlocked(workingDir, approvedHash));
  }

  /** Config IDs currently guarded (`pendingDelete` or `restoreBlocked`) for this physical project. */
  async listGuardedConfigIds(workingDir: string): Promise<ReadonlySet<string>> {
    const physicalDir = await physicalWorkingDir(workingDir);
    const state = this.guards.readProject(physicalDir);
    if (state.status === 'unreadable') {
      const err = new Error('Project automation guard file is unreadable');
      (err as { code?: string }).code = 'PROJECT_AUTOMATION_GUARDS_UNREADABLE';
      throw err;
    }
    return new Set([...state.pendingDelete, ...state.restoreBlocked]);
  }

  /**
   * Pause any still-active/reactivatable schedules whose persisted guard (`pendingDelete` or
   * `restoreBlocked`) was written before a crash/abort could pause them. Called before
   * `scheduler.start()` so guarded rows never enter active scheduling on startup.
   */
  async enforcePersistedGuards(): Promise<number> {
    const all = this.guards.readAll();
    if (all.status === 'unreadable') {
      this.deps.logger.warn?.('[project-automation] guard file unreadable at startup; dispatch guard stays fail-closed');
      return 0;
    }
    let paused = 0;
    for (const [physicalDir, entry] of Object.entries(all.projects)) {
      const suppressed = new Set<string>([...entry.pendingDelete, ...entry.restoreBlocked]);
      if (suppressed.size === 0) continue;
      paused += await this.serializeProjectMutation(physicalDir, async () => {
        const currentGuard = this.guards.readProject(physicalDir);
        if (currentGuard.status !== 'ready') return 0;
        const currentSuppressed = new Set<string>([
          ...currentGuard.pendingDelete,
          ...currentGuard.restoreBlocked,
        ]);
        if (currentSuppressed.size === 0) return 0;
        return this.pauseGuardedSchedulesUnlocked(physicalDir, currentSuppressed);
      });
    }
    return paused;
  }

  /**
   * Re-checks persisted guards and the current schedule row INSIDE the per-project cross-process
   * lock before pausing a schedule whose dispatch was intercepted by a persisted guard.
   * Ensures a late dispatch-triggered pause can never overwrite a concurrent valid restore.
   */
  async pauseIfStillGuarded(
    workingDir: string,
    configId: string,
    scheduleId: string,
    opts?: { exemptRunId?: string },
  ): Promise<boolean> {
    return this.serializeProjectMutation(workingDir, async () => {
      const physicalDir = await physicalWorkingDir(workingDir);
      const currentGuard = this.guards.readProject(physicalDir);
      if (currentGuard.status !== 'ready') return false;
      if (!currentGuard.pendingDelete.has(configId) && !currentGuard.restoreBlocked.has(configId)) {
        return false;
      }
      const current = await this.deps.storage.get(scheduleId);
      if (!current || current.source !== 'project' || current.projectConfigId !== configId) {
        return false;
      }
      if (!current.workingDir || (await physicalWorkingDir(current.workingDir)) !== physicalDir) {
        return false;
      }
      if (current.status === 'active'
        || (current.status === 'expired' && (current.recurring || current.lastFiredAt === undefined))) {
        await this.deps.scheduler.pause(current.id, opts);
        return true;
      }
      return false;
    });
  }

  /**
   * Pause or resume one project schedule inside the same per-project cross-process lock used by
   * upsert/block/remove/reconcile and dispatch-triggered guard convergence.
   */
  async setSchedulePaused(
    workingDir: string,
    configId: string,
    paused: boolean,
    options: { assertCurrent?: () => void } = {},
  ): Promise<void> {
    options.assertCurrent?.();
    return this.serializeProjectMutation(workingDir, async () => {
      options.assertCurrent?.();
      const target = (await this.projectSchedulesIn(workingDir))
        .find((schedule) => schedule.projectConfigId === configId);
      options.assertCurrent?.();
      if (!target) throw new Error(`AUTOMATION_NOT_FOUND:${configId}`);
      const canPause = target.status === 'active'
        || (target.status === 'expired' && (target.recurring || target.lastFiredAt === undefined));
      if (paused && canPause) await this.deps.scheduler.pause(target.id);
      else if (!paused && target.status === 'paused') await this.deps.scheduler.resume(target.id);
    });
  }

  private async pauseGuardedSchedulesUnlocked(
    workingDir: string,
    suppressedIds: ReadonlySet<string>,
    existing?: readonly Schedule[],
  ): Promise<number> {
    if (suppressedIds.size === 0) return 0;
    const rows = existing ?? await this.projectSchedulesIn(workingDir);
    let paused = 0;
    for (const schedule of rows) {
      if (!schedule.projectConfigId || !suppressedIds.has(schedule.projectConfigId)) continue;
      if (schedule.status === 'active'
        || (schedule.status === 'expired' && (schedule.recurring || schedule.lastFiredAt === undefined))) {
        await this.deps.scheduler.pause(schedule.id);
        paused += 1;
      }
    }
    return paused;
  }

  private async reconcileUnlocked(workingDir: string, approvedHash?: string): Promise<ReconcileResult> {
    const teammateState = await this.deps.getTeammateProjectState?.(workingDirKey(workingDir));
    // The profile is removed before its directory. A queued discovery must not
    // recreate schedules from a file that cleanup has not removed yet.
    if (teammateState === 'deleted') {
      return { workingDir, inserted: 0, updated: 0, deleted: 0, skipped: null };
    }
    const physicalDir = await physicalWorkingDir(workingDir);
    const guardState = this.guards.readProject(physicalDir);
    if (guardState.status === 'unreadable') {
      this.deps.logger.warn?.('[project-automation] guard file unreadable; skipping reconcile fail-closed', {
        workingDir,
      });
      return { workingDir, inserted: 0, updated: 0, deleted: 0, skipped: 'parse-error' };
    }
    const suppressedIds = new Set<string>([
      ...guardState.pendingDelete,
      ...guardState.restoreBlocked,
    ]);

    // Never accept a cached snapshot for an approval: the file may have changed
    // while its confirmation was visible.
    const read = await this.readProjectAutomations(workingDir, { force: true });
    if (read.kind === 'migration-incomplete') {
      if (suppressedIds.size > 0) await this.pauseGuardedSchedulesUnlocked(workingDir, suppressedIds);
      return { workingDir, inserted: 0, updated: 0, deleted: 0, skipped: 'migration-incomplete' };
    }
    if (read.kind !== 'loaded') {
      if (suppressedIds.size > 0) await this.pauseGuardedSchedulesUnlocked(workingDir, suppressedIds);
      return {
        workingDir,
        inserted: 0,
        updated: 0,
        deleted: 0,
        skipped: read.kind === 'missing' ? 'no-file' : 'parse-error',
      };
    }

    const lastReconciledHash = await this.getLastHash(workingDir);
    const hashChanged = lastReconciledHash !== read.configHash;

    const existing = await this.projectSchedulesIn(workingDir);
    // Converge any guarded schedule that is still active (e.g. aborted after guard persist, before pause).
    if (suppressedIds.size > 0) {
      await this.pauseGuardedSchedulesUnlocked(workingDir, suppressedIds, existing);
    }
    const byConfigId = new Map(
      existing
        .filter((schedule) => typeof schedule.projectConfigId === 'string')
        .map((schedule) => [schedule.projectConfigId as string, schedule]),
    );
    const configIds = new Set(read.schedules.map((config) => config.id));

    const removed = existing.filter((s) => !s.projectConfigId || !configIds.has(s.projectConfigId));
    const changed = removed.length > 0 || read.schedules.some((config) => {
      if (suppressedIds.has(config.id)) return false;
      const current = byConfigId.get(config.id);
      // Same physical folder by construction; compare against the row's own spelling so an
      // alias path does not look like a config change.
      return !current || schedulesDiffer(current, config, current.workingDir ?? workingDir,
        this.deps.supportsDesktopNotification);
    });
    // A teammate's project is Cindy's own folder, not something brought in from elsewhere: sync it
    // directly. Only a real teammate project of this account: a folder that merely looks like one asks.
    if (changed && approvedHash !== read.configHash
      && !teammateState) {
      const pendingImport = {
        workingDir, configHash: read.configHash, schedules: read.schedules,
        removedNames: removed.map((s) => s.name),
      };
      this.emit({ type: 'import-required', pendingImport });
      return { workingDir, inserted: 0, updated: 0, deleted: 0, skipped: null, pendingImport };
    }

    let inserted = 0;
    let updated = 0;
    let deleted = 0;

    const isStillGuarded = (configId: string): boolean => {
      const latest = this.guards.readProject(physicalDir);
      return latest.status === 'unreadable'
        || latest.pendingDelete.has(configId)
        || latest.restoreBlocked.has(configId);
    };

    for (const config of read.schedules) {
      if (suppressedIds.has(config.id)) continue;
      const current = byConfigId.get(config.id);
      if (!current) {
        const input = scheduleConfigToCreateInput(config, workingDir, this.deps.supportsDesktopNotification);
        if (this.deps.validateSchedule) await this.deps.validateSchedule(input, config);
        if (isStillGuarded(config.id)) continue;
        await this.deps.scheduler.create(input);
        inserted += 1;
        continue;
      }
      if (schedulesDiffer(current, config, current.workingDir ?? workingDir,
        this.deps.supportsDesktopNotification)) {
        if (this.deps.validateSchedule) {
          const input = scheduleConfigToCreateInput(config, workingDir, this.deps.supportsDesktopNotification);
          await this.deps.validateSchedule(input, config);
        }
        if (isStillGuarded(config.id)) continue;
        await this.deps.scheduler.update(
          current.id,
          scheduleConfigToUpdateInput(config, workingDir, this.deps.supportsDesktopNotification),
        );
        updated += 1;
      }
    }

    for (const schedule of existing) {
      if (!schedule.projectConfigId || !configIds.has(schedule.projectConfigId)) {
        await this.deps.scheduler.delete(schedule.id);
        deleted += 1;
      }
    }

    const resolvedPendingDeletes = [...guardState.pendingDelete].filter((id) => !configIds.has(id));
    if (resolvedPendingDeletes.length > 0) {
      await this.guards.clearPendingDeletes(physicalDir, resolvedPendingDeletes);
    }

    const result: ReconcileResult = {
      workingDir,
      inserted,
      updated,
      deleted,
      skipped: null,
    };
    await this.saveConsent(workingDir, read.configHash);
    this.emit({
      type: 'reconciled',
      workingDir,
      inserted,
      updated,
      deleted,
      isFirstTime: lastReconciledHash === null,
      hashChanged,
    });
    return result;
  }

  async upsertSchedule(
    workingDir: string,
    config: ProjectScheduleConfig,
    /** Host writers (a teammate's own automations) must not replace a file they cannot read whole. */
    options: { keepUnreadable?: boolean; assertCurrent?: () => void; paused?: boolean } = {},
  ): Promise<ReconcileResult> {
    options.assertCurrent?.();
    return this.serializeProjectMutation(workingDir, () => this.upsertScheduleUnlocked(workingDir, config, options));
  }

  private async upsertScheduleUnlocked(
    workingDir: string,
    config: ProjectScheduleConfig,
    options: { keepUnreadable?: boolean; assertCurrent?: () => void; paused?: boolean },
  ): Promise<ReconcileResult> {
    options.assertCurrent?.();
    if (await this.deps.getTeammateProjectState?.(workingDirKey(workingDir)) === 'deleted') {
      const err = new Error('project automations belong to a deleted teammate');
      (err as { code?: string }).code = 'PRECONDITION_FAILED';
      throw err;
    }
    options.assertCurrent?.();
    if (!isProjectScheduleConfig(config)) {
      throwInvalidParams('invalid project schedule config');
    }
    if (!PROJECT_SCHEDULE_ID_RE.test(config.id)) {
      throwInvalidParams('project schedule id must be kebab-case ascii');
    }
    const read = await this.readProjectAutomationsFromDisk(workingDir);
    options.assertCurrent?.();
    if (options.keepUnreadable && read.kind !== 'loaded' && read.kind !== 'missing') {
      const err = new Error(`project automations unreadable (${read.kind}); left as it is`);
      (err as { code?: string }).code = 'PRECONDITION_FAILED';
      throw err;
    }
    const schedules = read.kind === 'loaded' ? read.schedules : [];
    const previous = schedules.find(item => item.id === config.id);
    // Editors rebuild the config. Ordinary edits retain the opt-in; selecting a model ends it.
    config = { ...config, followTeammateModel: config.model?.trim() ? undefined
      : config.followTeammateModel ?? previous?.followTeammateModel };
    const input = scheduleConfigToCreateInput(config, workingDir, this.deps.supportsDesktopNotification);
    if (this.deps.validateSchedule) await this.deps.validateSchedule(input, config);
    options.assertCurrent?.();
    // Look up the current scheduler record first so that an existing active schedule that must
    // arrive paused is paused BEFORE its definition is updated (safe direction first).
    const current = (await this.projectSchedulesIn(workingDir))
      .find((s) => s.projectConfigId === config.id);
    options.assertCurrent?.();
    const shouldPrePause = current !== undefined && (
      current.status === 'active'
      || (current.status === 'expired' && (config.recurring !== false || current.lastFiredAt === undefined))
    );
    if (options.paused === true && shouldPrePause) {
      await this.deps.scheduler.pause(current.id);
      options.assertCurrent?.();
    }
    const next: ProjectAutomationsFile = {
      version: 1,
      schedules: [
        ...schedules.filter((item) => item.id !== config.id),
        config,
      ],
    };
    const writtenContent = await this.writeProjectAutomationsFile(workingDir, next, options.assertCurrent);
    // The save action approves this one definition, not unrelated repository data.
    const physicalDir = await physicalWorkingDir(workingDir);
    const guardBefore = this.guards.readProject(physicalDir);
    const wasGuarded = guardBefore.status === 'ready'
      && (guardBefore.pendingDelete.has(config.id) || guardBefore.restoreBlocked.has(config.id));
    const inserted = current ? 0 : 1;
    const updated = current && schedulesDiffer(current, config, current.workingDir ?? workingDir,
      this.deps.supportsDesktopNotification) ? 1 : 0;
    let persistedSchedule: Schedule | undefined = current;
    try {
      options.assertCurrent?.();
      if (!current) {
        persistedSchedule = await this.deps.scheduler.create(options.paused ? { ...input, initialPaused: true } : input);
      } else if (updated || wasGuarded) {
        const updateInput = scheduleConfigToUpdateInput(config, workingDir, this.deps.supportsDesktopNotification);
        persistedSchedule = await this.deps.scheduler.update(
          current.id,
          options.paused ? { ...updateInput, initialPaused: true } : updateInput,
        );
      }
    } catch (err) {
      // A rejected save (e.g. a model its computer cannot run) must not leave the rejected
      // choice in the project file while the saved automation keeps its old configuration.
      await this.restoreProjectAutomationsFile(workingDir, read, writtenContent);
      throw err;
    }
    // Clear any prior pending-delete or restore-blocked guard only after both file and scheduler succeed.
    await this.guards.clearConfig(physicalDir, config.id);
    // If a concurrent dispatch-triggered pause converged the row to 'paused' right before this
    // valid active restore acquired the per-project lock, resume it inside the same lock.
    if (options.paused === false && persistedSchedule && persistedSchedule.status === 'paused') {
      options.assertCurrent?.();
      await this.deps.scheduler.resume(persistedSchedule.id);
    }
    this.emit({ type: 'reconciled', workingDir, inserted, updated, deleted: 0,
      isFirstTime: !current, hashChanged: true });
    return { workingDir, inserted, updated, deleted: 0, skipped: null };
  }

  /**
   * Keep a local `schedules.json` definition for repair while blocking project `reconcile` from
   * auto-importing or activating it (even when no scheduler row exists yet), and pause any live row.
   */
  async blockSchedule(
    workingDir: string,
    id: string,
    options: { assertCurrent?: () => void } = {},
  ): Promise<void> {
    options.assertCurrent?.();
    return this.serializeProjectMutation(workingDir, () => this.blockScheduleUnlocked(workingDir, id, options));
  }

  private async blockScheduleUnlocked(
    workingDir: string,
    id: string,
    options: { assertCurrent?: () => void },
  ): Promise<void> {
    options.assertCurrent?.();
    if (!id.trim()) {
      throwInvalidParams('project schedule id is required');
    }
    const physicalDir = await physicalWorkingDir(workingDir);
    options.assertCurrent?.();
    await this.guards.addRestoreBlocked(physicalDir, id, options.assertCurrent);
    options.assertCurrent?.();
    const selected = (await this.projectSchedulesIn(workingDir))
      .filter((s) => s.projectConfigId === id);
    for (const schedule of selected) {
      options.assertCurrent?.();
      if (schedule.status === 'active'
        || (schedule.status === 'expired' && (schedule.recurring || schedule.lastFiredAt === undefined))) {
        await this.deps.scheduler.pause(schedule.id);
      }
    }
  }

  async removeSchedule(
    workingDir: string,
    id: string,
    options: { assertCurrent?: () => void } = {},
  ): Promise<ReconcileResult> {
    options.assertCurrent?.();
    return this.serializeProjectMutation(workingDir, () => this.removeScheduleUnlocked(workingDir, id, options));
  }

  private async removeScheduleUnlocked(
    workingDir: string,
    id: string,
    options: { assertCurrent?: () => void },
  ): Promise<ReconcileResult> {
    options.assertCurrent?.();
    if (!id.trim()) {
      throwInvalidParams('project schedule id is required');
    }
    const physicalDir = await physicalWorkingDir(workingDir);
    options.assertCurrent?.();
    // Step 1: persist pendingDelete guard BEFORE pausing or touching schedules.json so even when
    // the scheduler table has no row yet, an interrupted deletion never lets project reconcile
    // import the lingering file entry as active.
    await this.guards.addPendingDelete(physicalDir, id, options.assertCurrent);
    options.assertCurrent?.();
    // Step 2 (safe direction first): pause live/expired scheduler records BEFORE editing
    // schedules.json so active runs stop immediately and the schedule cannot fire.
    const selected = (await this.projectSchedulesIn(workingDir))
      .filter((s) => s.projectConfigId === id);
    for (const schedule of selected) {
      options.assertCurrent?.();
      if (schedule.status === 'active'
        || (schedule.status === 'expired' && (schedule.recurring || schedule.lastFiredAt === undefined))) {
        await this.deps.scheduler.pause(schedule.id);
      }
    }
    options.assertCurrent?.();
    // Step 3: re-read and strip the entry from schedules.json. On transient I/O or unreadable file
    // errors, preserve both paused scheduler rows and the pendingDelete guard and throw a retryable
    // error instead of deleting the paused rows and claiming success.
    const read = await this.readProjectAutomationsFromDisk(workingDir);
    options.assertCurrent?.();
    if (read.kind === 'read-error') {
      throw read.error instanceof Error ? read.error : new Error(String(read.error));
    }
    if (read.kind === 'migration-incomplete' || read.kind === 'parse-error') {
      throwPreconditionFailed(
        read.kind === 'migration-incomplete'
          ? 'project automations migration is incomplete; retry removal later'
          : 'project automations file is unreadable; retry removal later',
      );
    }
    if (read.kind === 'loaded' && read.schedules.some((item) => item.id === id)) {
      await this.writeProjectAutomationsFile(workingDir, {
        version: 1, schedules: read.schedules.filter((item) => item.id !== id),
      }, options.assertCurrent);
    }
    // Step 4: delete the (already paused) scheduler records.
    for (const schedule of selected) {
      options.assertCurrent?.();
      await this.deps.scheduler.delete(schedule.id);
    }
    // Step 5: clear pendingDelete / restoreBlocked only after both file and scheduler are clean.
    await this.guards.clearConfig(physicalDir, id);
    return { workingDir, inserted: 0, updated: 0, deleted: selected.length, skipped: null };
  }

  async reconcileAll(): Promise<void> {
    for (const workingDir of await this.listKnownWorkingDirs()) {
      try {
        await this.reconcile(workingDir);
      } catch (err) {
        this.deps.logger.warn?.('[project-automation] reconcile failed', {
          workingDir,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  async deleteProjectSchedules(workingDir: string, cleanup?: {
    assertCurrent(): void;
    /** Retire the definition before releasing the same lock used by imports. */
    finish(): Promise<void>;
  }): Promise<number> {
    return this.serializeProjectMutation(workingDir, async () => {
      cleanup?.assertCurrent();
      const existing = await this.projectSchedulesIn(workingDir);
      for (const schedule of existing) {
        cleanup?.assertCurrent();
        await this.deps.scheduler.delete(schedule.id);
      }
      cleanup?.assertCurrent();
      await cleanup?.finish();
      const physicalDir = await physicalWorkingDir(workingDir);
      await this.guards.clearProject(physicalDir);
      if (cleanup) this.cache.delete(physicalDir);
      return existing.length;
    });
  }

  /** Keep file snapshots, validation, DB writes and deletion in the same project order across instances/processes. */
  private async serializeProjectMutation<T>(workingDir: string, mutation: () => Promise<T>): Promise<T> {
    const key = await physicalWorkingDir(workingDir);
    const previous = sharedProjectMutationTails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => gate);
    sharedProjectMutationTails.set(key, tail);
    await previous;
    try {
      if (!this.deps.guardState) {
        return await mutation();
      }
      const guardFile = this.deps.guardState.filePath();
      const lockDir = path.dirname(guardFile);
      const lockHash = createHash('sha256').update(key).digest('hex').slice(0, 24);
      const lockPath = path.join(lockDir, `project-automation-${lockHash}.lock`);
      await fs.mkdir(lockDir, { recursive: true });
      return await withCrossProcessLock(
        lockPath,
        { label: 'project-automation-project', waitMs: PROJECT_LOCK_WAIT_MS },
        async (lock) => {
          if (!lock.held) {
            const err = new Error('Project automation lock is busy in another process');
            (err as { code?: string }).code = 'PROJECT_AUTOMATION_BUSY';
            throw err;
          }
          return await mutation();
        },
      );
    } finally {
      release();
      if (sharedProjectMutationTails.get(key) === tail) sharedProjectMutationTails.delete(key);
    }
  }

  private async readProjectAutomations(
    workingDir: string,
    options: { force?: boolean } = {},
  ): Promise<CachedRead> {
    if (!workingDir) return { kind: 'missing' };
    const key = await physicalWorkingDir(workingDir);
    const now = Date.now();
    const cached = this.cache.get(key);
    if (!options.force && cached && now - cached.ts < CACHE_TTL_MS) {
      this.deps.logger.debug?.('[project-automation] cache hit', { workingDir });
      return cached.value;
    }

    let pending = this.inflight.get(key);
    if (!pending || options.force) {
      pending = this.readProjectAutomationsFromDisk(workingDir);
      this.inflight.set(key, pending);
      pending.finally(() => this.inflight.delete(key));
    }
    const value = await pending;
    if (value.kind !== 'read-error') {
      this.cache.set(key, { value, ts: Date.now() });
    }
    return value;
  }

  private async readProjectAutomationsFromDisk(workingDir: string): Promise<CachedRead> {
    const migration = await migrateLegacyXdmakerDir(workingDir);
    if (!migration.complete) return { kind: 'migration-incomplete' };
    const filePath = path.join(workingDir, AUTOMATIONS_REL_PATH);
    let content: string;
    try {
      content = await fs.readFile(filePath, 'utf8');
    } catch (err) {
      if (isNodeError(err) && err.code === 'ENOENT') return { kind: 'missing' };
      this.deps.logger.warn?.('[project-automation] read failed', {
        workingDir,
        error: err instanceof Error ? err.message : String(err),
      });
      return { kind: 'read-error', error: err };
    }

    try {
      const parsed = JSON.parse(content) as unknown;
      if (!isProjectAutomationsFile(parsed)) {
        this.deps.logger.warn?.('[project-automation] invalid schedules.json schema', {
          workingDir,
        });
        return { kind: 'parse-error' };
      }
      return {
        kind: 'loaded',
        content,
        configHash: this.computeHash(content),
        schedules: parsed.schedules,
      };
    } catch (err) {
      this.deps.logger.warn?.('[project-automation] parse failed', {
        workingDir,
        error: err instanceof Error ? err.message : String(err),
      });
      return { kind: 'parse-error' };
    }
  }

  /** Best effort: restore only our own write, never a later edit seen after validation settles. */
  private async restoreProjectAutomationsFile(
    workingDir: string, read: CachedRead, writtenContent: string,
  ): Promise<void> {
    const filePath = path.join(workingDir, AUTOMATIONS_REL_PATH);
    let tmpPath: string | undefined;
    try {
      if (read.kind !== 'loaded' && read.kind !== 'missing') return;
      if (read.kind === 'loaded') {
        tmpPath = `${filePath}.tmp.${randomUUID()}`;
        await fs.writeFile(tmpPath, read.content, 'utf8');
      }
      // Compare raw bytes, not parsed configs: even a partial external edit must survive.
      // Stage the restoration before this check so its I/O cannot hide a newer write.
      if (await fs.readFile(filePath, 'utf8') !== writtenContent) return;
      if (tmpPath) {
        await fs.rename(tmpPath, filePath);
      } else {
        await fs.rm(filePath, { force: true });
      }
    } catch (restoreErr) {
      // Deleting the file while validation was pending is also a later user decision.
      if ((restoreErr as NodeJS.ErrnoException).code === 'ENOENT') return;
      this.deps.logger.warn?.('[project-automation] restore after rejected save failed', {
        workingDir,
        error: restoreErr instanceof Error ? restoreErr.message : String(restoreErr),
      });
    } finally {
      this.cache.delete(await physicalWorkingDir(workingDir));
      if (tmpPath) await fs.rm(tmpPath, { force: true }).catch((cleanupErr: unknown) => {
        this.deps.logger.warn?.('[project-automation] restore temp cleanup failed', {
          workingDir,
          error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
        });
      });
    }
  }

  private async writeProjectAutomationsFile(
    workingDir: string,
    file: ProjectAutomationsFile,
    assertCurrent?: () => void,
  ): Promise<string> {
    assertCurrent?.();
    const filePath = path.join(workingDir, AUTOMATIONS_REL_PATH);
    const dir = path.dirname(filePath);
    await fs.mkdir(dir, { recursive: true });
    assertCurrent?.();
    const tmpPath = path.join(dir, `schedules.json.tmp.${randomUUID()}`);
    const content = `${JSON.stringify(file, null, 2)}\n`;
    await fs.writeFile(tmpPath, content, 'utf8');
    try {
      assertCurrent?.();
      await fs.rename(tmpPath, filePath);
    } catch (error) {
      await fs.rm(tmpPath, { force: true }).catch(() => {});
      throw error;
    }
    // A read cached before this write (e.g. "no file yet") must not hide it.
    this.cache.delete(await physicalWorkingDir(workingDir));
    return content;
  }

  /**
   * Stored project schedules that mean the same physical folder as `workingDir`. One project can
   * be reached through several spellings (a symlinked or junctioned app-data root), so discovery
   * and comparisons resolve aliases instead of treating each spelling as its own project (#13669).
   */
  private async projectSchedulesIn(workingDir: string): Promise<Schedule[]> {
    return listProjectSchedulesIn(workingDir, await this.deps.storage.list());
  }

  private async listKnownWorkingDirs(): Promise<string[]> {
    const found = new Map<string, string>();
    const add = async (workingDir: string | null | undefined) => {
      if (!workingDir) return;
      const key = await physicalWorkingDir(workingDir);
      if (!found.has(key)) found.set(key, workingDir);
    };

    const projectSchedules = await this.deps.getDb()
      .select({ workingDir: schedules.workingDir })
      .from(schedules)
      .where(and(eq(schedules.source, 'project'), isNotNull(schedules.workingDir)));
    for (const row of projectSchedules) await add(row.workingDir);

    const projectSessions = await this.deps.getDb()
      .select({ workingDir: sessions.workingDir })
      .from(sessions)
      .where(isNotNull(sessions.workingDir));
    for (const row of projectSessions) await add(row.workingDir);

    return [...found.values()];
  }

  private async getLastHash(workingDir: string): Promise<string | null> {
    const [row] = await this.deps.getDb()
      .select({ configHash: projectAutomationConsents.configHash })
      .from(projectAutomationConsents)
      .where(eq(projectAutomationConsents.workingDir, workingDir))
      .limit(1);
    return row?.configHash ?? null;
  }

  private emit(event: ProjectAutomationEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (err) {
        this.deps.logger.warn?.('[project-automation] event listener failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
}

export type ProjectCreateScheduleInput = CreateScheduleInput & {
  source: 'project';
  projectConfigId: string;
};

type ProjectUpdateScheduleInput = UpdateScheduleInput & {
  source: 'project';
  projectConfigId: string;
};

function scheduleConfigToCreateInput(
  config: ProjectScheduleConfig,
  workingDir: string,
  supportsDesktopNotification = true,
): ProjectCreateScheduleInput {
  return {
    name: config.name,
    prompt: config.prompt,
    source: 'project',
    projectConfigId: config.id,
    kind: 'cron',
    cronExpr: config.cronExpr,
    timezone: config.timezone ?? 'Asia/Shanghai',
    recurring: config.recurring ?? true,
    manual: config.manual ?? false,
    intervalMs: config.intervalMs,
    expireAt: config.expireAt,
    agentKind: config.agentKind ?? 'claude-code',
    // 恒带 key：配置删除显式选择后，reconcile 清除已保存的标记。
    modelAgentKind: config.modelAgentKind,
    modelAgentDeviceId: config.modelAgentDeviceId,
    model: config.model,
    providerId: config.providerId,
    // 恒带 key：配置删掉运行位置时清除已保存的位置。
    agentDeviceId: config.agentDeviceId,
    effort: config.effort,
    // 恒带 key：配置删掉模式时清除已保存的模式。
    modelGroup: config.modelGroup?.trim() || undefined,
    fastMode: config.fastMode,
    workspaceKind: 'project',
    workingDir,
    useWorktree: config.useWorktree ?? false,
    persistentSession: config.persistentSession ?? false,
    silentWhenIdle: config.silentWhenIdle ?? false,
    // 恒带 key:配置省略 → undefined → update patch 双列写 NULL(清空既有 hook),
    // 与表单 buildScheduleInput 的「关闭前置检查」落库通道同一契约。
    preRunHook: config.preRunHook?.command?.trim()
      ? { command: config.preRunHook.command, timeoutMs: config.preRunHook.timeoutMs }
      : undefined,
    notify: normalizeNotify(config.notify, supportsDesktopNotification),
  };
}

function scheduleConfigToUpdateInput(
  config: ProjectScheduleConfig,
  workingDir: string,
  supportsDesktopNotification?: boolean,
): ProjectUpdateScheduleInput {
  const input = scheduleConfigToCreateInput(config, workingDir, supportsDesktopNotification);
  // Project declarations cannot explicitly bind an existing task. Turning off
  // persistence must clear the runner's saved binding; keeping it enabled must
  // leave that binding intact so subsequent runs reuse the same task.
  return input.persistentSession ? input : { ...input, targetSessionId: undefined };
}

export function schedulesDiffer(
  schedule: Schedule,
  config: ProjectScheduleConfig,
  workingDir: string,
  supportsDesktopNotification?: boolean,
): boolean {
  const expected = scheduleConfigToUpdateInput(config, workingDir, supportsDesktopNotification);
  return (
    schedule.name !== expected.name ||
    schedule.prompt !== expected.prompt ||
    schedule.cronExpr !== expected.cronExpr ||
    schedule.timezone !== expected.timezone ||
    schedule.recurring !== expected.recurring ||
    schedule.manual !== expected.manual ||
    schedule.intervalMs !== expected.intervalMs ||
    schedule.expireAt !== expected.expireAt ||
    schedule.agentKind !== expected.agentKind ||
    schedule.modelAgentKind !== expected.modelAgentKind ||
    schedule.modelAgentDeviceId !== expected.modelAgentDeviceId ||
    schedule.model !== expected.model ||
    (schedule.providerId ?? undefined) !== (expected.providerId ?? undefined) ||
    (schedule.agentDeviceId ?? undefined) !== (expected.agentDeviceId ?? undefined) ||
    schedule.effort !== expected.effort ||
    (schedule.modelGroup ?? undefined) !== (expected.modelGroup ?? undefined) ||
    (schedule.fastMode ?? false) !== (expected.fastMode ?? false) ||
    schedule.workspaceKind !== expected.workspaceKind ||
    !sameWorkingDir(schedule.workingDir, workingDir) ||
    schedule.useWorktree !== expected.useWorktree ||
    schedule.persistentSession !== expected.persistentSession ||
    (!expected.persistentSession && !!schedule.targetSessionId) ||
    schedule.silentWhenIdle !== expected.silentWhenIdle ||
    (schedule.preRunHook?.command ?? '') !== (expected.preRunHook?.command ?? '') ||
    (schedule.preRunHook?.timeoutMs ?? undefined) !== (expected.preRunHook?.timeoutMs ?? undefined) ||
    schedule.notify.desktop !== expected.notify?.desktop ||
    schedule.notify.feishu !== expected.notify?.feishu ||
    !!schedule.notify.wecomGroup !== !!expected.notify?.wecomGroup
  );
}

function normalizeNotify(
  notify: ProjectScheduleConfig['notify'] | undefined,
  supportsDesktopNotification: boolean,
): ScheduleNotifyConfig {
  return {
    // The project declaration travels unchanged. Only its local execution row
    // reflects which notification routes this device can deliver.
    desktop: supportsDesktopNotification && (notify?.desktop ?? true),
    feishu: notify?.feishu ?? false,
    wecomGroup: notify?.wecomGroup ?? false,
  };
}

/**
 * Production dispatch-guard wrapper: intercepts guarded project schedules before execution and
 * converges any still-guarded active row to `paused` through `loader.pauseIfStillGuarded(...)`
 * under the same per-project cross-process lock used by restores and deletes.
 */
export function wrapWithProjectAutomationGuard(
  runner: ScheduleRunner,
  guardStore: ProjectAutomationGuardStore,
  getLoader: () => Pick<ProjectAutomationLoader, 'pauseIfStillGuarded'> | null,
  onGuardEvent?: (
    schedule: Schedule,
    reason: ProjectAutomationDispatchBlockReason,
    runId: string,
  ) => void,
): ScheduleRunner {
  return withProjectAutomationGuard(runner, guardStore, (schedule, reason, runId) => {
    onGuardEvent?.(schedule, reason, runId);
    if (reason !== 'unreadable' && schedule.workingDir && schedule.projectConfigId) {
      const loader = getLoader();
      if (loader) {
        void loader.pauseIfStillGuarded(
          schedule.workingDir,
          schedule.projectConfigId,
          schedule.id,
          { exemptRunId: runId },
        ).catch(() => {});
      }
    }
  });
}

export const __testing = {
  scheduleConfigToUpdateInput,
};

function sameWorkingDir(a: string | undefined, b: string): boolean {
  return !!a && workingDirKey(a) === workingDirKey(b);
}

/**
 * Stored project schedules that mean the same physical folder as `workingDir`. Shared across the
 * loader, companion project host, and routine migrators so symlink/junction aliases resolve to the
 * same project record (#13669).
 */
export async function listProjectSchedulesIn(
  workingDir: string,
  allSchedules: readonly Schedule[],
): Promise<Schedule[]> {
  const target = await physicalWorkingDir(workingDir);
  const bySpelling = new Map<string, string>();
  const matches: Schedule[] = [];
  for (const schedule of allSchedules) {
    if (schedule.source !== 'project' || !schedule.workingDir) continue;
    let physical = bySpelling.get(schedule.workingDir);
    if (physical === undefined) {
      physical = await physicalWorkingDir(schedule.workingDir);
      bySpelling.set(schedule.workingDir, physical);
    }
    if (physical === target) matches.push(schedule);
  }
  return matches;
}

/**
 * The same folder once aliases are resolved. Called once per distinct folder per operation, so
 * the result is not cached: a retargeted link or a folder that appears later must not stay stale.
 * Missing folders keep their resolved spelling.
 */
export async function physicalWorkingDir(workingDir: string): Promise<string> {
  let physical: string;
  try {
    physical = await fs.realpath(workingDir);
  } catch {
    // Unreadable or already gone: the resolved spelling is the best identity we have.
    physical = path.resolve(workingDir);
  }
  return process.platform === 'win32' ? physical.toLowerCase() : physical;
}

function workingDirKey(workingDir: string): string {
  const resolved = path.resolve(workingDir);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isProjectAutomationsFile(value: unknown): value is ProjectAutomationsFile {
  if (!value || typeof value !== 'object') return false;
  const file = value as { version?: unknown; schedules?: unknown };
  if (file.version !== 1 || !Array.isArray(file.schedules)) return false;
  const ids = new Set<string>();
  for (const schedule of file.schedules) {
    if (!isProjectScheduleConfig(schedule) || ids.has(schedule.id)) return false;
    ids.add(schedule.id);
  }
  return true;
}

function isProjectScheduleConfig(value: unknown): value is ProjectScheduleConfig {
  if (!value || typeof value !== 'object') return false;
  const config = value as ProjectScheduleConfig;
  return (
    typeof config.id === 'string' &&
    config.id.trim() !== '' &&
    typeof config.name === 'string' &&
    config.name.trim() !== '' &&
    typeof config.prompt === 'string' &&
    typeof config.cronExpr === 'string' &&
    config.cronExpr.trim() !== '' &&
    optionalBoolean(config.followTeammateModel) &&
    optionalString(config.timezone) &&
    optionalBoolean(config.recurring) &&
    optionalBoolean(config.manual) &&
    optionalNumber(config.intervalMs) &&
    optionalNumber(config.expireAt) &&
    optionalAgentKind(config.agentKind) &&
    optionalAgentKind(config.modelAgentKind) &&
    ((config.agentKind !== 'acp' && config.modelAgentKind !== 'acp') || (
      typeof config.providerId === 'string' &&
      config.providerId.startsWith('acp-plugin:') &&
      config.providerId.length > 'acp-plugin:'.length
    )) &&
    (config.modelAgentDeviceId === undefined || (typeof config.modelAgentDeviceId === 'string' &&
      (config.modelAgentDeviceId === '' || (config.modelAgentDeviceId.trim() !== '' &&
        !!config.modelAgentKind && typeof config.providerId === 'string' && config.providerId.trim() !== '')))) &&
    (config.modelAgentKind === undefined || (typeof config.model === 'string' && config.model.trim() !== '')) &&
    optionalString(config.model) &&
    optionalString(config.providerId) &&
    (config.agentDeviceId === undefined || (
      typeof config.agentDeviceId === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(config.agentDeviceId) &&
      typeof config.model === 'string' && config.model.trim() !== ''
    )) &&
    optionalString(config.effort) &&
    (config.modelGroup === undefined || (typeof config.modelGroup === 'string' && config.modelGroup.trim().length <= 64)) &&
    (optionalBoolean(config.fastMode) || config.fastMode === 'ultrafast') &&
    optionalBoolean(config.useWorktree) &&
    optionalBoolean(config.persistentSession) &&
    optionalBoolean(config.silentWhenIdle) &&
    optionalPreRunHook(config.preRunHook) &&
    optionalNotify(config.notify)
  );
}

function optionalPreRunHook(value: unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object') return false;
  const hook = value as { command?: unknown; timeoutMs?: unknown };
  return (
    typeof hook.command === 'string' &&
    hook.command.trim() !== '' &&
    optionalNumber(hook.timeoutMs)
  );
}

function optionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}

function optionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === 'boolean';
}

function optionalNumber(value: unknown): boolean {
  return value === undefined || (typeof value === 'number' && Number.isFinite(value));
}

function optionalAgentKind(value: unknown): boolean {
  return value === undefined || value === 'claude-code' || value === 'codex' || value === 'pi' || value === 'acp';
}

function optionalNotify(value: unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object') return false;
  const notify = value as { desktop?: unknown; feishu?: unknown; wecomGroup?: unknown };
  return (
    optionalBoolean(notify.desktop) &&
    optionalBoolean(notify.feishu) &&
    optionalBoolean(notify.wecomGroup)
  );
}

function isNodeError(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}

function throwInvalidParams(message: string): never {
  const err = new Error(message);
  (err as { code?: string }).code = 'INVALID_PARAMS';
  throw err;
}

function throwPreconditionFailed(message: string): never {
  const err = new Error(message);
  (err as { code?: string }).code = 'PRECONDITION_FAILED';
  throw err;
}
