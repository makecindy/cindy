import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

import { and, eq, isNotNull } from 'drizzle-orm';

import type {
  CreateScheduleInput,
  Logger,
  Schedule,
  ScheduleNotifyConfig,
  Scheduler,
  UpdateScheduleInput,
} from '@cindy/maker-scheduler';

import { projectAutomationConsents, schedules, sessions } from '../localDb/schema';
import { projectAutomationConsentToRow } from '../localDb/mapper';
import { listRegisteredProjectPaths } from '../localDb/ipc/recentWorkdirsCore';
import { PROJECT_AUTOMATION_REL_SEGMENTS } from '../../shared/projectAutomationPaths';
import { isTempPath, tempPathClassification } from '../session-import/classify';
import { migrateLegacyXdmakerDir } from '../utils/legacyXdmakerMigration';
import { realpathAutomationDirectory } from '../workdir-probe-host';
import { MainProcessWorkdirProbeError } from '../workdir-probe-host/MainProcessWorkdirProbeClient';
import { detectAutomationWorktree } from '../worktree/detectCwd';
import type { DrizzleScheduleStorage, SchedulerDrizzleDb } from './storage.desktop';
import type { TeammateProjectState } from './ownTeammateProject';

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
  | { kind: 'migration-incomplete' };

type Listener = (event: ProjectAutomationEvent) => void;

export class ProjectAutomationLoader {
  private nextAliasProbe?: string;
  private readonly cache = new Map<string, { value: CachedRead; ts: number }>();
  private readonly inflight = new Map<string, Promise<CachedRead>>();
  private readonly listeners = new Set<Listener>();
  private readonly mutationTails = new Map<string, Promise<void>>();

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

  private async reconcileUnlocked(workingDir: string, approvedHash?: string): Promise<ReconcileResult> {
    const teammateState = await this.deps.getTeammateProjectState?.(workingDirKey(workingDir));
    // The profile is removed before its directory. A queued discovery must not
    // recreate schedules from a file that cleanup has not removed yet.
    if (teammateState === 'deleted') {
      return { workingDir, inserted: 0, updated: 0, deleted: 0, skipped: null };
    }
    // Never accept a cached snapshot for an approval: the file may have changed
    // while its confirmation was visible.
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
    /** Host writers (a teammate's own automations) must not replace a file they cannot read whole. */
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
    // Editors rebuild the config. Ordinary edits retain the opt-in; selecting a model ends it.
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
    const writtenContent = await this.writeProjectAutomationsFile(workingDir, next);
    // The save action approves this one definition, not unrelated repository data.
    const current = (await this.projectSchedulesIn(workingDir))
      .find((s) => s.projectConfigId === config.id);
    const inserted = current ? 0 : 1;
    const updated = current && schedulesDiffer(current, config, current.workingDir ?? workingDir,
      this.deps.supportsDesktopNotification) ? 1 : 0;
    try {
      if (!current) await this.deps.scheduler.create(input);
      else if (updated) await this.deps.scheduler.update(
        current.id, scheduleConfigToUpdateInput(config, workingDir, this.deps.supportsDesktopNotification),
      );
    } catch (err) {
      // A rejected save (e.g. a model its computer cannot run) must not leave the rejected
      // choice in the project file while the saved automation keeps its old configuration.
      await this.restoreProjectAutomationsFile(workingDir, read, writtenContent);
      throw err;
    }
    this.emit({ type: 'reconciled', workingDir, inserted, updated, deleted: 0,
      isFirstTime: !current, hashChanged: true });
    return { workingDir, inserted, updated, deleted: 0, skipped: null };
  }

  async removeSchedule(workingDir: string, id: string): Promise<ReconcileResult> {
    return this.serializeProjectMutation(workingDir, () => this.removeScheduleUnlocked(workingDir, id));
  }

  private async removeScheduleUnlocked(workingDir: string, id: string): Promise<ReconcileResult> {
    if (!id.trim()) {
      throwInvalidParams('project schedule id is required');
    }
    const read = await this.readProjectAutomationsFromDisk(workingDir);
    if (read.kind === 'loaded') {
      await this.writeProjectAutomationsFile(workingDir, {
        version: 1, schedules: read.schedules.filter((item) => item.id !== id),
      });
    }
    const selected = (await this.projectSchedulesIn(workingDir))
      .filter((s) => s.projectConfigId === id);
    for (const schedule of selected) await this.deps.scheduler.delete(schedule.id);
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
      if (cleanup) this.cache.delete(path.resolve(workingDir));
      return existing.length;
    });
  }

  /** Keep file snapshots, validation, DB writes and deletion in the same project order. */
  private async serializeProjectMutation<T>(workingDir: string, mutation: () => Promise<T>): Promise<T> {
    const key = workingDirKey(workingDir);
    const previous = this.mutationTails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => gate);
    this.mutationTails.set(key, tail);
    await previous;
    try {
      return await mutation();
    } finally {
      release();
      if (this.mutationTails.get(key) === tail) this.mutationTails.delete(key);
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
      pending.finally(() => this.inflight.delete(key));
    }
    const value = await pending;
    this.cache.set(key, { value, ts: Date.now() });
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
  ): Promise<string> {
    const filePath = path.join(workingDir, AUTOMATIONS_REL_PATH);
    const dir = path.dirname(filePath);
    await fs.mkdir(dir, { recursive: true });
    const tmpPath = path.join(dir, `schedules.json.tmp.${randomUUID()}`);
    const content = `${JSON.stringify(file, null, 2)}\n`;
    await fs.writeFile(tmpPath, content, 'utf8');
    await fs.rename(tmpPath, filePath);
    // A read cached before this write (e.g. "no file yet") must not hide it.
    this.cache.delete(path.resolve(workingDir));
    return content;
  }

  /**
   * Stored project schedules that mean the same physical folder as `workingDir`. One project can
   * be reached through several spellings (a symlinked or junctioned app-data root), so discovery
   * and comparisons resolve aliases instead of treating each spelling as its own project (#13669).
   */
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
    const db = this.deps.getDb();
    const found = new Map<string, string>();
    let discoveryQueueBlocked = false;
    const add = async (workingDir: string | null | undefined) => {
      if (!workingDir) return;
      let key = workingDirKey(workingDir);
      if (!discoveryQueueBlocked) {
        try {
          key = workingDirKey(await realpathAutomationDirectory(workingDir));
        } catch (error) {
          discoveryQueueBlocked = error instanceof MainProcessWorkdirProbeError && error.waitingForSlot;
        }
      }
      if (!found.has(key)) found.set(key, workingDir);
    };

    const projectSchedules = await db
      .select({ workingDir: schedules.workingDir })
      .from(schedules)
      .where(and(eq(schedules.source, 'project'), isNotNull(schedules.workingDir)));
    for (const row of projectSchedules) await add(row.workingDir);

    const projectSessions = await db
      .select({ workingDir: sessions.workingDir })
      .from(sessions)
      .where(isNotNull(sessions.workingDir));
    for (const row of projectSessions) await add(row.workingDir);

    // Once the background pool is full, later paths would each wait for the
    // same unavailable slot. Keep the unverified candidates for the next scan.
    if (!found.size || discoveryQueueBlocked) return [...found.values()];
    const tempRoot = tmpdir();
    const resolvedTempRoot = await realpathAutomationDirectory(tempRoot).catch(() => null);
    const classification = tempPathClassification(tempRoot, resolvedTempRoot);
    const temporaryDirs = [...found.keys()].filter(key => isTempPath(key, classification));
    if (!temporaryDirs.length) return [...found.values()];

    const protectedPaths = new Set(await listRegisteredProjectPaths({ drizzle: db }));
    for (const { workingDir } of projectSchedules) {
      if (workingDir) protectedPaths.add(workingDir);
    }
    const protectedKeys = new Set([...protectedPaths].map(workingDirKey));
    const linkedCandidates = new Map<string, string>();
    let queueBlocked = false;
    for (const key of temporaryDirs) {
      if (protectedKeys.has(workingDirKey(key))) continue;
      if (queueBlocked) {
        continue;
      }
      try {
        const physical = await realpathAutomationDirectory(key);
        const identity = workingDirKey(physical);
        if (protectedKeys.has(identity) || !isTempPath(physical, classification)) continue;
        if ((await detectAutomationWorktree(physical)).isInsideWorktree) {
          linkedCandidates.set(key, identity);
        }
      } catch (error) {
        // Keep candidates whose identity could not be determined.
        queueBlocked = error instanceof MainProcessWorkdirProbeError && error.waitingForSlot;
      }
    }

    if (linkedCandidates.size) {
      let incomplete = queueBlocked;
      const retry = this.nextAliasProbe;
      // Give the first path that missed a slot priority on a later discovery.
      const aliasPaths = retry && protectedPaths.has(retry) ? new Set([retry, ...protectedPaths]) : protectedPaths;
      for (const dir of queueBlocked ? [] : aliasPaths) {
        try {
          protectedKeys.add(workingDirKey(await realpathAutomationDirectory(dir)));
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== 'ENOENT' && code !== 'ENOTDIR') incomplete = true;
          if (error instanceof MainProcessWorkdirProbeError && error.waitingForSlot) {
            this.nextAliasProbe = dir;
            break;
          }
        }
        if (this.nextAliasProbe === dir) this.nextAliasProbe = undefined;
      }
      let deferred = 0;
      for (const [key, identity] of linkedCandidates) {
        if (protectedKeys.has(identity)) continue;
        if (incomplete) deferred++;
        else found.delete(key);
      }
      if (deferred) this.deps.logger.debug?.('[project-automation] candidate ownership pending next scan', { count: deferred });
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

export const __testing = {
  scheduleConfigToUpdateInput,
};

function sameWorkingDir(a: string | undefined, b: string): boolean {
  return !!a && workingDirKey(a) === workingDirKey(b);
}

/**
 * The same folder once aliases are resolved. Called once per distinct folder per operation, so
 * the result is not cached: a retargeted link or a folder that appears later must not stay stale.
 * Missing folders keep their resolved spelling.
 */
async function physicalWorkingDir(workingDir: string): Promise<string> {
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
