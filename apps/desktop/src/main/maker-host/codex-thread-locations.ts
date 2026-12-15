import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { renameSync } from 'node:fs';
import { withCrossProcessLock } from '../device-link/crossProcessLock.js';

interface ThreadLocation {
  threadId: string;
  path: string;
  sqliteHome?: string;
}

class DamagedLocation extends Error {
  constructor(readonly contents: Buffer, options?: ErrorOptions) {
    super('The Codex history location index is damaged. Cindy could not safely rebuild it from the original history.', options);
  }
}

export class CodexThreadLocations {
  constructor(
    private readonly directory: string,
    private readonly repairRollout?: (threadId: string, rolloutPath: string, sqliteHome: string) => string | Promise<string>,
    private readonly recovery?: {
      locate(threadId: string): Promise<ThreadLocation | undefined>;
      check(): void;
      checkDirectory(): void;
    },
  ) {}

  private async prepareLocation(value: ThreadLocation): Promise<ThreadLocation> {
    if (!this.repairRollout) return value;
    const sqliteHome = value.sqliteHome ?? historyHomeForRollout(value.path);
    const repaired = await this.repairRollout(value.threadId, value.path, sqliteHome);
    const current = await this.readLocation(value.threadId);
    if (current?.path !== value.path || current.sqliteHome !== value.sqliteHome) {
      throw new Error('Codex thread location changed during history repair');
    }
    return { ...value, path: repaired };
  }

  private file(threadId: string): string {
    if (!/^[a-zA-Z0-9-]{1,100}$/.test(threadId)) throw new Error('Invalid Codex thread id');
    return path.join(this.directory, `${threadId}.json`);
  }

  private async readLocation(threadId: string): Promise<ThreadLocation | undefined> {
    let raw: Buffer;
    try {
      raw = await fs.readFile(this.file(threadId));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    let value;
    try { value = JSON.parse(raw.toString('utf8')); }
    catch (cause) { throw new DamagedLocation(raw, { cause }); }
    if (value && typeof value.threadId === 'string' && value.threadId !== threadId) {
      throw new Error('The Codex history location index is damaged. It points to a different thread.');
    }
    if (
      !value || value.threadId !== threadId ||
      typeof value.path !== 'string' ||
      !path.isAbsolute(value.path) ||
      (value.sqliteHome !== undefined &&
        (typeof value.sqliteHome !== 'string' || !path.isAbsolute(value.sqliteHome)))
    ) {
      throw new DamagedLocation(raw);
    }
    return value;
  }

  private async readForResume(threadId: string): Promise<ThreadLocation | undefined> {
    try { return await this.readLocation(threadId); }
    catch (error) {
      if (!(error instanceof DamagedLocation) || !this.recovery) throw error;
      try {
        this.recovery.checkDirectory();
        const location = await this.recovery.locate(threadId);
        if (!location) throw error;
        this.recovery.check();
        await this.writeLocation(location, error);
        return location;
      } catch (cause) {
        if (cause === error) throw error;
        throw new DamagedLocation(error.contents, { cause });
      }
    }
  }

  private async rolloutExists(rollout: string): Promise<boolean> {
    try {
      const stat = await fs.lstat(rollout);
      if (!stat.isFile()) throw new Error('Codex thread history is unavailable');
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  async read(threadId: string): Promise<string | undefined> {
    const value = await this.readLocation(threadId);
    if (!value) return;
    if (!await this.rolloutExists(value.path)) throw new Error('Codex thread history is unavailable');
    return value.path;
  }

  async prepareResume(
    threadId: string,
    prepareLegacy: (threadId: string) => Promise<string | undefined>,
  ): Promise<string | undefined> {
    const value = await this.readForResume(threadId);
    this.recovery?.check();
    const rollout = value
      ? await this.rolloutExists(value.path) ? (await this.prepareLocation(value)).path : undefined
      : await prepareLegacy(threadId);
    this.recovery?.check();
    return rollout;
  }

  async readStorage(
    threadId: string,
    legacy?: { home: string; prepare: (threadId: string) => Promise<string | undefined> },
  ): Promise<{ historyHome: string; sqliteHome: string; rolloutPath?: string } | undefined> {
    let value = legacy ? await this.readForResume(threadId) : await this.readLocation(threadId);
    if (!value) {
      const legacyRollout = await legacy?.prepare(threadId);
      if (!legacy || !legacyRollout) return;
      await this.record(threadId, legacyRollout, legacy.home);
      return { historyHome: historyHomeForRollout(legacyRollout), sqliteHome: legacy.home, rolloutPath: legacyRollout };
    }
    if (legacy) value = await this.prepareLocation(value);
    const historyHome = historyHomeForRollout(value.path);
    return {
      historyHome,
      sqliteHome: value.sqliteHome ?? historyHome,
      rolloutPath: value.path,
    };
  }

  async record(threadId: string, rolloutPath: string, sqliteHome?: string): Promise<void> {
    if (!path.isAbsolute(rolloutPath)) throw new Error('Invalid Codex rollout path');
    await this.writeLocation({ threadId, path: rolloutPath, sqliteHome });
  }

  private async writeLocation(value: ThreadLocation, expected?: DamagedLocation): Promise<void> {
    const file = this.file(value.threadId);
    if (expected) this.recovery?.checkDirectory();
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx', flush: true });
      await withCrossProcessLock(file + '.lock', { label: 'codex-thread-location' }, async lock => {
        if (!lock.held) throw new Error('Codex history location is busy');
        if (expected) {
          const verified = await this.recovery?.locate(value.threadId);
          if (verified?.path !== value.path || verified.sqliteHome !== value.sqliteHome ||
              !(await fs.lstat(file)).isFile() || !(await fs.readFile(file)).equals(expected.contents)) {
            throw new Error('Codex thread location changed during history repair');
          }
        }
        this.recovery?.check();
        if (expected) this.recovery?.checkDirectory();
        renameSync(temporary, file);
      });
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }
}

export function historyHomeForRollout(rollout: string): string {
  for (let dir = path.dirname(rollout); path.dirname(dir) !== dir; dir = path.dirname(dir)) {
    if (['sessions', 'archived_sessions'].includes(path.basename(dir))) return path.dirname(dir);
  }
  throw new Error('Codex history storage is unavailable');
}
