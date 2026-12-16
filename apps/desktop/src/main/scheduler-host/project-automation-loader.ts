import { lstatSync, promises as fs } from 'node:fs';
import { pinDirectory } from '../utils/pinnedDirectory.js';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';

import { and, eq, isNotNull } from 'drizzle-orm';

import type {
  CreateScheduleInput,
  Logger,
  Schedule,
  ScheduleNotifyConfig,
  ScheduleMutationGuard,
  Scheduler,
  UpdateScheduleInput,
} from '@cindy/maker-scheduler';
import { sessionProjectDirectory } from '@cindy/maker-shared/worktree-paths';

import { projectAutomationConsents, schedules, sessions } from '../localDb/schema';
import { projectAutomationConsentToRow } from '../localDb/mapper';
import { getManagedWorktreeBasePath } from '../../shared/managedWorktreePaths';
import { normalizeWorkingDirForStorage } from '../../shared/workingDir';
import { PROJECT_AUTOMATION_REL_SEGMENTS } from '../../shared/projectAutomationPaths';
import { migrateLegacyXdmakerDir } from '../utils/legacyXdmakerMigration';
import type { DrizzleScheduleStorage, SchedulerDrizzleDb } from './storage';
import { assertProjectWrite, projectHasResource, projectOperationPath } from '../utils/importProjectOperationLease.js';
import type { TeammateProjectState } from './ownTeammateProject';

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
  modelAgentKind?: 'claude-code' | 'codex' | 'pi' | 'acp';
  modelAgentDeviceId?: string;
  followTeammateModel?: boolean;
  model?: string;
  providerId?: string;
  agentDeviceId?: string;
  effort?: string;
  modelGroup?: string;
  fastMode?: boolean | 'ultrafast';
  useWorktree?: boolean;
  persistentSession?: boolean;
  silentWhenIdle?: boolean;
  preRunHook?: { command: string; timeoutMs?: number };
  notify?: { desktop?: boolean; feishu?: boolean; wecomGroup?: boolean };
}

export type ProjectRunModelRoute =
  | { kind: 'explicit'; route: ReturnType<typeof scheduleModelFields> }
  | { kind: 'follow' | 'default' }
  | { kind: 'group'; modelGroup: string };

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
  | { kind: 'migration-incomplete' };

type Listener = (event: ProjectAutomationEvent) => void;

export class ProjectAutomationLoader {
  private readonly cache = new Map<string, { value: CachedRead; ts: number }>();
  private readonly inflight = new Map<string, Promise<CachedRead>>();
  private readonly listeners = new Set<Listener>();
  private readonly mutationTails = new Map<string, Promise<void>>();

  constructor(
    private readonly deps: {
      scheduler: Scheduler;
      storage: Pick<DrizzleScheduleStorage, 'list'>;
      runProjectMutation?<T>(workingDir: string, mutation: () => Promise<T>): Promise<T>;
      getDb: () => SchedulerDrizzleDb;
      logger: Logger;
      getTeammateProjectState?: (workingDir: string) => Promise<TeammateProjectState | null>;
      supportsDesktopNotification?: boolean;
      validateSchedule?: (schedule: ProjectCreateScheduleInput, config: ProjectScheduleConfig) => Promise<void>;
    },
  ) {}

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

  async followsTeammateModel(workingDir: string, id: string): Promise<boolean> {
    const config = await this.readProjectScheduleConfig(workingDir, id);
    return config.followTeammateModel === true && !config.model?.trim();
  }

  async readModelRouteForRun(schedule: Schedule, signal?: AbortSignal): Promise<ProjectRunModelRoute> {
    const { workingDir, projectConfigId } = schedule;
    if (schedule.source !== 'project' || !workingDir || !projectConfigId) return { kind: 'default' };
    return this.serializeProjectMutation(workingDir, async () => {
      const current = await this.deps.scheduler.get(schedule.id);
      signal?.throwIfAborted();
      if (current?.source !== 'project' || current.workingDir !== workingDir ||
          current.projectConfigId !== projectConfigId || current.targetSessionId !== schedule.targetSessionId ||
          current.persistentSession !== schedule.persistentSession || current.executionMode !== schedule.executionMode) {
        throw new Error('schedule route unavailable: project automation changed before model resolution');
      }
      if (current.model?.trim()) return { kind: 'explicit', route: scheduleModelFields(current) };
      const config = await this.readProjectScheduleConfig(workingDir, projectConfigId);
      signal?.throwIfAborted();
      if (config.model?.trim()) {
        throw new Error('schedule route unavailable: project model has not been synchronized');
      }
      const modelGroup = current.modelGroup?.trim();
      if (modelGroup) {
        return config.followTeammateModel === true ? { kind: 'group', modelGroup } : { kind: 'default' };
      }
      return { kind: config.followTeammateModel === true ? 'follow' : 'default' };
    }, signal);
  }

  private async readProjectScheduleConfig(workingDir: string, id: string): Promise<ProjectScheduleConfig> {
    const read = await this.readProjectAutomationsFromDisk(workingDir);
    if (read.kind !== 'loaded') throw new Error('schedule route unavailable: project automation config unreadable');
    const config = read.schedules.find(item => item.id === id);
    if (!config) throw new Error('schedule route unavailable: project automation was removed');
    return config;
  }

  computeHash(content: string): string {
    return createHash('sha256').update(content).digest('hex');
  }

  async hasConsent(workingDir: string, configHash: string): Promise<boolean> {
    return (await this.getLastHash(workingDir)) === configHash;
  }

  async saveConsent(workingDir: string, configHash: string): Promise<void> {
    assertProjectWrite();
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

  private async reconcileUnlocked(workingDir: string, approvedHash?: string): Promise<ReconcileResult> {
    const workingDirSpelling = workingDirStoragePath(workingDir);
    const workingDirKeyValue = workingDirKey(workingDir);
    if (getManagedWorktreeBasePath(workingDirSpelling)
      || getManagedWorktreeBasePath(await physicalWorkingDir(workingDir, true))) {
      return { workingDir, inserted: 0, updated: 0, deleted: 0, skipped: null };
    }
    const teammateState = await this.deps.getTeammateProjectState?.(workingDirKeyValue);
    if (teammateState === 'deleted') {
      return { workingDir, inserted: 0, updated: 0, deleted: 0, skipped: null };
    }
    const read = await this.readProjectAutomations(workingDir, { force: true });
    if (read.kind === 'migration-incomplete') {
      return { workingDir, inserted: 0, updated: 0, deleted: 0, skipped: 'migration-incomplete' };
    }
    if (read.kind !== 'loaded') {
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
    const byConfigId = new Map(
      existing
        .filter((schedule) => typeof schedule.projectConfigId === 'string')
        .map((schedule) => [schedule.projectConfigId as string, schedule]),
    );
    const configIds = new Set(read.schedules.map((config) => config.id));

    const removed = existing.filter((s) => !s.projectConfigId || !configIds.has(s.projectConfigId));
    const changed = removed.length > 0 || read.schedules.some((config) => {
      const current = byConfigId.get(config.id);
      return !current || schedulesDiffer(current, config, current.workingDir ?? workingDir,
        this.deps.supportsDesktopNotification);
    });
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

    for (const config of read.schedules) {
      const current = byConfigId.get(config.id);
      if (!current) {
        const input = scheduleConfigToCreateInput(config, workingDir, this.deps.supportsDesktopNotification);
        if (this.deps.validateSchedule) await this.deps.validateSchedule(input, config);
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
    options: { keepUnreadable?: boolean } = {},
  ): Promise<ReconcileResult> {
    return this.serializeProjectMutation(workingDir, () => this.upsertScheduleUnlocked(workingDir, config, options));
  }

  private async upsertScheduleUnlocked(
    workingDir: string,
    config: ProjectScheduleConfig,
    options: { keepUnreadable?: boolean },
  ): Promise<ReconcileResult> {
    if (await this.deps.getTeammateProjectState?.(workingDirKey(workingDir)) === 'deleted') {
      const err = new Error('project automations belong to a deleted teammate');
      (err as { code?: string }).code = 'PRECONDITION_FAILED';
      throw err;
    }
    if (!isProjectScheduleConfig(config)) {
      throwInvalidParams('invalid project schedule config');
    }
    if (!PROJECT_SCHEDULE_ID_RE.test(config.id)) {
      throwInvalidParams('project schedule id must be kebab-case ascii');
    }
    const read = await this.readProjectAutomationsFromDisk(workingDir);
    if (options.keepUnreadable && read.kind !== 'loaded' && read.kind !== 'missing') {
      const err = new Error(`project automations unreadable (${read.kind}); left as it is`);
      (err as { code?: string }).code = 'PRECONDITION_FAILED';
      throw err;
    }
    const schedules = read.kind === 'loaded' ? read.schedules : [];
    const previous = schedules.find(item => item.id === config.id);
    config = { ...config, followTeammateModel: config.model?.trim() ? undefined
      : config.followTeammateModel ?? previous?.followTeammateModel };
    const input = scheduleConfigToCreateInput(config, workingDir, this.deps.supportsDesktopNotification);
    if (this.deps.validateSchedule) await this.deps.validateSchedule(input, config);
    const next: ProjectAutomationsFile = {
      version: 1,
      schedules: [
        ...schedules.filter((item) => item.id !== config.id),
        config,
      ],
    };
    const current = (await this.projectSchedulesIn(workingDir))
      .find((s) => s.projectConfigId === config.id);
    const inserted = current ? 0 : 1;
    const updated = current && schedulesDiffer(current, config, current.workingDir ?? workingDir,
      this.deps.supportsDesktopNotification) ? 1 : 0;
    const writtenContent = await this.writeProjectAutomationsFile(workingDir, next);
    try {
      if (!current) await this.deps.scheduler.create(input);
      else if (updated) await this.deps.scheduler.update(
        current.id, scheduleConfigToUpdateInput(config, workingDir, this.deps.supportsDesktopNotification),
      );
    } catch (err) {
      await this.restoreProjectAutomationsFile(workingDir, read, writtenContent);
      throw err;
    }
    this.emit({ type: 'reconciled', workingDir, inserted, updated, deleted: 0,
      isFirstTime: !current, hashChanged: true });
    return { workingDir, inserted, updated, deleted: 0, skipped: null };
  }

  async updateScheduleModelRoute(
    id: string,
    buildPatch: (current: Schedule) => Promise<UpdateScheduleInput>,
    expected: ScheduleMutationGuard | undefined,
    assertCurrent: () => void,
  ): Promise<Schedule> {
    const scheduler = this.deps.scheduler;
    assertCurrent();
    const initial = await scheduler.get(id);
    assertCurrent();
    const guardedPatch = async (current: Schedule) => {
      assertCurrent();
      const patch = await buildPatch(current);
      assertCurrent();
      return patch;
    };
    if (initial?.source !== 'project' || !initial.workingDir || !initial.projectConfigId) {
      return scheduler.updateFromCurrent(id, guardedPatch, expected);
    }
    const { workingDir, projectConfigId } = initial;
    return this.serializeProjectMutation(workingDir, () => scheduler.updateFromCurrent(id, guardedPatch, expected,
      async (candidate, current) => {
        assertCurrent();
        if (current.source !== 'project' || current.workingDir !== workingDir || current.projectConfigId !== projectConfigId) {
          throw new Error('Project automation changed; retry the model update');
        }
        if (candidate.workingDir !== workingDir || candidate.projectConfigId !== projectConfigId) return;
        const modelChanged = (candidate.model?.trim() ?? '') !== (current.model?.trim() ?? '');
        const groupChanged = (candidate.modelGroup?.trim() ?? '') !== (current.modelGroup?.trim() ?? '');
        if (!modelChanged && !groupChanged) return;
        const read = await this.readProjectAutomationsFromDisk(workingDir);
        const previous = read.kind === 'loaded' && read.schedules.find(item => item.id === projectConfigId);
        if (!previous || read.kind !== 'loaded') {
          throw new Error('Project automation config is unreadable or missing');
        }
        const projectAgentKind = candidate.modelAgentKind === 'acp' || candidate.agentKind === 'acp'
          ? candidate.modelAgentKind ?? 'claude-code'
          : candidate.agentKind;
        const config: ProjectScheduleConfig = {
          ...previous,
          ...scheduleModelFields(candidate),
          ...(candidate.model?.trim() ? { followTeammateModel: undefined } : {}),
          agentKind: projectAgentKind,
        };
        if (!isProjectScheduleConfig(config)) {
          throwInvalidParams('model route cannot be saved in project automation config');
        }
        assertCurrent();
        if (JSON.stringify(previous) === JSON.stringify(config)) return;
        const written = await this.writeProjectAutomationsFile(workingDir, {
          version: 1,
          schedules: read.schedules.map(item => item.id === projectConfigId ? config : item),
        }, assertCurrent);
        const rollback = () => this.restoreProjectAutomationsFile(workingDir, read, written);
        try {
          assertCurrent();
        } catch (err) {
          await rollback();
          throw err;
        }
        return rollback;
      }));
  }

  async removeSchedule(workingDir: string, id: string): Promise<ReconcileResult> {
    return this.serializeProjectMutation(workingDir, () => this.removeScheduleUnlocked(workingDir, id));
  }

  private async removeScheduleUnlocked(workingDir: string, id: string): Promise<ReconcileResult> {
    if (!id.trim()) {
      throwInvalidParams('project schedule id is required');
    }
    const read = await this.readProjectAutomationsFromDisk(workingDir);
    const selected = (await this.projectSchedulesIn(workingDir)).filter(s => s.projectConfigId === id);
    const published = read.kind === 'loaded' ? await this.writeProjectAutomationsFile(workingDir, {
      version: 1, schedules: read.schedules.filter(item => item.id !== id),
    }) : null;
    try {
      for (const schedule of selected) await this.deps.scheduler.delete(schedule.id);
    } catch (error) {
      if (published) await this.restoreProjectAutomationsFile(workingDir, read, published);
      throw error;
    }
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
      if (cleanup) this.cache.delete(path.resolve(workingDir));
      return existing.length;
    });
  }

  async migrateProjectSchedules(
    fromWorkingDir: string,
    toWorkingDir: string,
    assertCurrent?: () => void,
  ): Promise<number> {
    if (sameWorkingDir(fromWorkingDir, toWorkingDir)) return 0;
    const oldSpelling = workingDirStoragePath(fromWorkingDir);
    return this.serializeProjectMutation(fromWorkingDir, async () => {
      assertCurrent?.();
      const allSchedules = await this.deps.storage.list();
      const moving = allSchedules.filter(schedule => sameWorkingDir(schedule.workingDir, fromWorkingDir));
      for (const schedule of moving) {
        assertCurrent?.();
        await this.deps.scheduler.update(schedule.id, { workingDir: toWorkingDir });
      }
      assertCurrent?.();
      const db = this.deps.getDb();
      if (typeof db?.delete === 'function') {
        await db.delete(projectAutomationConsents).where(eq(projectAutomationConsents.workingDir, oldSpelling));
      }
      this.cache.delete(path.resolve(fromWorkingDir));
      this.cache.delete(path.resolve(toWorkingDir));
      return moving.length;
    });
  }

  private async serializeProjectMutation<T>(workingDir: string, mutation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    const run = () => this.enqueueProjectMutation(workingDir, mutation, signal);
    return this.deps.runProjectMutation ? this.deps.runProjectMutation(workingDir, run) : run();
  }

  private async enqueueProjectMutation<T>(workingDir: string, mutation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const key = workingDirKey(workingDir);
    const previous = this.mutationTails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => gate);
    this.mutationTails.set(key, tail);
    void tail.then(() => {
      if (this.mutationTails.get(key) === tail) this.mutationTails.delete(key);
    });
    try {
      await waitForProjectTurn(previous, signal);
      signal?.throwIfAborted();
      assertProjectWrite();
      return await mutation();
    } finally {
      release();
    }
  }

  private async readProjectAutomations(
    workingDir: string,
    options: { force?: boolean } = {},
  ): Promise<CachedRead> {
    if (!workingDir) return { kind: 'missing' };
    const key = path.resolve(workingDir);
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
      const release = () => { if (this.inflight.get(key) === pending) this.inflight.delete(key); };
      void pending.then(release, release);
    }
    const value = await pending;
    this.cache.set(key, { value, ts: Date.now() });
    return value;
  }

  private async readProjectAutomationsFromDisk(workingDir: string): Promise<CachedRead> {
    const migration = await migrateLegacyXdmakerDir(workingDir, projectHasResource() ? projectOperationPath : undefined);
    if (!migration.complete) return { kind: 'migration-incomplete' };
    const filePath = projectOperationPath(path.join(workingDir, AUTOMATIONS_REL_PATH));
    let content: string;
    try {
      content = await fs.readFile(filePath, 'utf8');
    } catch (err) {
      if (isNodeError(err) && err.code === 'ENOENT') return { kind: 'missing' };
      this.deps.logger.warn?.('[project-automation] read failed', {
        workingDir,
        error: err instanceof Error ? err.message : String(err),
      });
      return { kind: 'parse-error' };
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

  private async restoreProjectAutomationsFile(
    workingDir: string, read: CachedRead, written: { content: string; identity: { dev: bigint; ino: bigint } | null },
  ): Promise<void> {
    const filePath = projectOperationPath(path.join(workingDir, AUTOMATIONS_REL_PATH), true);
    let tmpPath: string | undefined;
    try {
      if (read.kind !== 'loaded' && read.kind !== 'missing') return;
      if (read.kind === 'loaded') {
        tmpPath = `${filePath}.tmp.${randomUUID()}`;
        await fs.writeFile(tmpPath, read.content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      }
      if (written.identity) {
        const stat = await fs.lstat(filePath, { bigint: true });
        if (!stat.isFile() || !stat.ino || stat.ino !== written.identity.ino || stat.dev !== written.identity.dev) return;
      }
      if (await fs.readFile(filePath, 'utf8') !== written.content) return;
      projectOperationPath(path.join(workingDir, AUTOMATIONS_REL_PATH), true);
      if (tmpPath) {
        await fs.rename(tmpPath, filePath);
      } else {
        await fs.rm(filePath, { force: true });
      }
    } catch (restoreErr) {
      if ((restoreErr as NodeJS.ErrnoException).code === 'ENOENT') return;
      this.deps.logger.warn?.('[project-automation] restore after rejected save failed', {
        workingDir,
        error: restoreErr instanceof Error ? restoreErr.message : String(restoreErr),
      });
    } finally {
      this.cache.delete(path.resolve(workingDir));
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
  ): Promise<{ content: string; identity: { dev: bigint; ino: bigint } | null }> {
    const logical = path.join(workingDir, AUTOMATIONS_REL_PATH);
    let filePath = projectOperationPath(logical);
    const content = `${JSON.stringify(file, null, 2)}\n`;
    const scoped = projectHasResource();
    const pins: ReturnType<typeof pinDirectory>[] = [];
    const verify = () => {
      assertProjectWrite();
      if (!pins.length) return;
      const named = lstatSync(path.dirname(projectOperationPath(logical)), { bigint: true });
      const pin = pins[pins.length - 1];
      if (!named.isDirectory() || !named.ino || named.dev !== pin.stat.dev || named.ino !== pin.stat.ino) {
        throw new Error('Project automation directory changed');
      }
    };
    try {
      if (scoped) {
        let directory = workingDir;
        let parent = pinDirectory(workingDir, directory, { allowChildChanges: true });
        pins.push(parent);
        for (const component of PROJECT_AUTOMATION_REL_SEGMENTS.slice(0, -1)) {
          directory = path.join(directory, component);
          const anchored = path.join(parent.path, component);
          assertProjectWrite();
          if (!lstatSync(anchored, { bigint: true, throwIfNoEntry: false })) {
            try { await fs.mkdir(anchored); } catch (error) { if (!isNodeError(error) || error.code !== 'EEXIST') throw error; }
          }
          assertProjectWrite();
          const next = pinDirectory(workingDir, directory, { allowChildChanges: true });
          pins.push(next);
          const named = lstatSync(anchored, { bigint: true });
          if (!named.isDirectory() || !named.ino || named.dev !== next.stat.dev || named.ino !== next.stat.ino) {
            throw new Error('Project automation directory changed');
          }
          parent = next;
        }
        filePath = path.join(parent.path, path.basename(logical));
      } else {
        await fs.mkdir(path.dirname(filePath), { recursive: true });
      }
      const tmpPath = path.join(path.dirname(filePath), `schedules.json.tmp.${randomUUID()}`);
      verify();
      await fs.writeFile(tmpPath, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      try {
        const identity = scoped ? await fs.lstat(tmpPath, { bigint: true }) : null;
        verify();
        assertCurrent?.();
        await fs.rename(tmpPath, filePath);
        this.cache.delete(path.resolve(workingDir));
        return { content, identity };
      } finally { await fs.rm(tmpPath, { force: true }); }
    } finally { for (const pin of pins.reverse()) pin.close(); }
  }

  private async projectSchedulesIn(workingDir: string): Promise<Schedule[]> {
    const target = await physicalWorkingDir(workingDir);
    const bySpelling = new Map<string, string>();
    const matches: Schedule[] = [];
    for (const schedule of await this.deps.storage.list()) {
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

  private async listKnownWorkingDirs(): Promise<string[]> {
    const found = new Map<string, string>();
    const seenSpellings = new Set<string>();
    const add = async (workingDir: string | null | undefined) => {
      if (!workingDir) return;
      const spelling = workingDirStoragePath(workingDir);
      if (seenSpellings.has(spelling)) return;
      seenSpellings.add(spelling);
      const physicalPath = await physicalWorkingDir(workingDir, true);
      if (getManagedWorktreeBasePath(physicalPath)
        || getManagedWorktreeBasePath(spelling)) return;
      const key = process.platform === 'win32' ? physicalPath.toLowerCase() : physicalPath;
      if (!found.has(key)) found.set(key, workingDir);
    };

    const projectSchedules = await this.deps.getDb()
      .select({ workingDir: schedules.workingDir })
      .from(schedules)
      .where(and(eq(schedules.source, 'project'), isNotNull(schedules.workingDir)));
    for (const row of projectSchedules) await add(row.workingDir);

    const projectSessions = await this.deps.getDb()
      .select({
        workingDir: sessions.workingDir,
        projectDir: sessions.projectDir,
        remoteHostId: sessions.remoteHostId,
      })
      .from(sessions)
      .where(isNotNull(sessions.workingDir));
    for (const row of projectSessions) {
      if (row.remoteHostId) continue;
      await add(row.workingDir);
      await add(sessionProjectDirectory(row));
    }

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

function scheduleModelFields(schedule: Schedule) {
  const { agentKind, modelAgentKind, modelAgentDeviceId, model, providerId, agentDeviceId, effort, fastMode, modelGroup } = schedule;
  return { agentKind, modelAgentKind, modelAgentDeviceId, model, providerId, agentDeviceId, effort, fastMode, modelGroup };
}

async function waitForProjectTurn(previous: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return previous;
  let abort: ReturnType<typeof addAbortListener> | undefined;
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = addAbortListener(signal, () => reject(signal.reason));
  });
  try {
    await Promise.race([previous, cancelled]);
  } finally {
    abort?.[Symbol.dispose]();
  }
}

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
    modelAgentKind: config.modelAgentKind,
    modelAgentDeviceId: config.modelAgentDeviceId,
    model: config.model,
    providerId: config.providerId,
    agentDeviceId: config.agentDeviceId,
    effort: config.effort,
    modelGroup: config.modelGroup?.trim() || undefined,
    fastMode: config.fastMode,
    workspaceKind: 'project',
    workingDir,
    useWorktree: config.useWorktree ?? false,
    persistentSession: config.persistentSession ?? false,
    silentWhenIdle: config.silentWhenIdle ?? false,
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
    desktop: supportsDesktopNotification && (notify?.desktop ?? true),
    feishu: notify?.feishu ?? false,
    wecomGroup: notify?.wecomGroup ?? false,
  };
}

export const __testing = {
  scheduleConfigToUpdateInput,
};

function sameWorkingDir(a: string | undefined, b: string): boolean {
  return !!a && workingDirKey(a) === workingDirKey(b);
}

async function physicalWorkingDir(workingDir: string, preserveCase = false): Promise<string> {
  let physical: string;
  try {
    physical = await fs.realpath(workingDir);
  } catch {
    physical = path.resolve(workingDir);
  }
  const normalized = normalizeWorkingDirForStorage(physical) ?? physical;
  return process.platform === 'win32' && !preserveCase ? normalized.toLowerCase() : normalized;
}

function workingDirStoragePath(workingDir: string): string {
  return normalizeWorkingDirForStorage(path.resolve(workingDir)) ?? path.resolve(workingDir);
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
