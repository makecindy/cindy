import path from 'node:path';
import { pathToFileURL } from 'node:url';

import type { LiziMcpLogger } from '../../types.js';
import { LspMcpError } from '../errors.js';
import { NpmInstaller } from '../installer/npm-installer.js';
import type { LanguageServerLauncher } from '../launcher/base.js';
import { TypescriptLauncher } from '../launcher/typescript.js';
import type { LspServerProcess } from './lsp-server-process.js';

interface ServerEntry {
  proc: LspServerProcess;
  lastUsed: number;
}

interface ServerFailure {
  at: number;
  describe(): string;
}

const MAX_FAILURES = 3;
const FAILURE_WINDOW_MS = 5 * 60 * 1000;

export class LspServerPool {
  private readonly servers = new Map<string, ServerEntry>();
  private readonly startPromises = new Map<string, Promise<LspServerProcess>>();
  private readonly failures = new Map<string, ServerFailure[]>();
  private readonly installer: NpmInstaller;
  private readonly launchers: ReadonlyMap<string, LanguageServerLauncher>;
  private idleTimer: NodeJS.Timeout | null = null;
  private shuttingDown = false;

  constructor(
    private readonly deps: {
      userDataPath: string;
      logger: LiziMcpLogger;
      idleTimeoutMs?: number;
    },
  ) {
    this.installer = new NpmInstaller({
      userDataPath: deps.userDataPath,
      logger: deps.logger,
    });
    const tsLauncher = new TypescriptLauncher(deps.logger);
    this.launchers = new Map([[tsLauncher.language, tsLauncher]]);
  }

  async getOrSpawn(workdir: string, language: string): Promise<LspServerProcess> {
    if (this.shuttingDown) throw new LspMcpError('LSP_NOT_READY', 'LspServerPool is shutting down');
    const normalizedWorkdir = path.resolve(workdir);
    const key = this.key(normalizedWorkdir, language);
    const existing = this.servers.get(key);
    if (existing?.proc.isUsable()) {
      existing.lastUsed = Date.now();
      return existing.proc;
    }
    if (existing) {
      this.servers.delete(key);
      this.recordFailure(key, () => existing.proc.describeFailure('language server stopped accepting input'));
      this.deps.logger.warn('LSP server is gone', { workdir: normalizedWorkdir, language });
      void existing.proc.shutdown();
    }
    const inFlight = this.startPromises.get(key);
    if (inFlight) return inFlight;

    const launcher = this.launchers.get(language);
    if (!launcher) throw new LspMcpError('LSP_NOT_READY', `unsupported language: ${language}`);

    this.assertCanStart(key, language);
    const start = this.spawnAndInitialize(key, normalizedWorkdir, language, launcher)
      .then(async (proc) => {
        if (this.shuttingDown) {
          await proc.shutdown();
          throw new LspMcpError('LSP_NOT_READY', 'LspServerPool is shutting down');
        }
        if (!proc.isUsable()) {
          const reason = proc.describeFailure('language server stopped before becoming ready');
          this.recordFailure(key, () => reason);
          await proc.shutdown();
          throw new LspMcpError('LSP_NOT_READY', reason);
        }
        this.servers.set(key, { proc, lastUsed: Date.now() });
        this.scheduleIdleCheck();
        return proc;
      })
      .finally(() => this.startPromises.delete(key));
    this.startPromises.set(key, start);
    return start;
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }

    const inFlight = Array.from(this.startPromises.values());
    this.startPromises.clear();
    const settledStarts = await Promise.allSettled(inFlight);
    const entries = Array.from(this.servers.entries());
    this.servers.clear();
    this.failures.clear();
    const procs = new Set([
      ...entries.map(([, entry]) => entry.proc),
      ...settledStarts
        .filter((result): result is PromiseFulfilledResult<LspServerProcess> => result.status === 'fulfilled')
        .map((result) => result.value),
    ]);
    await Promise.allSettled(Array.from(procs, (proc) => proc.shutdown()));
  }

  private recordFailure(key: string, describe: () => string): void {
    this.failures.set(key, [...this.recentFailures(key), { at: Date.now(), describe }]);
  }

  private recentFailures(key: string): ServerFailure[] {
    const since = Date.now() - FAILURE_WINDOW_MS;
    return (this.failures.get(key) ?? []).filter((failure) => failure.at > since);
  }

  private assertCanStart(key: string, language: string): void {
    const failures = this.recentFailures(key);
    if (failures.length < MAX_FAILURES) return;
    const waitMinutes = Math.ceil((failures[0].at + FAILURE_WINDOW_MS - Date.now()) / 60_000);
    throw new LspMcpError(
      'LSP_NOT_READY',
      `${language} language server failed ${failures.length} times in the last ${FAILURE_WINDOW_MS / 60_000} minutes. `
        + `Not starting it again for about ${waitMinutes} min. Last failure: ${failures[failures.length - 1].describe()}`,
    );
  }

  private async spawnAndInitialize(
    key: string,
    workdir: string,
    language: string,
    launcher: LanguageServerLauncher,
  ): Promise<LspServerProcess> {
    this.deps.logger.info('starting LSP server', { workdir, language });
    const proc = await launcher.launch(workdir, this.installer);
    if (this.shuttingDown) {
      await proc.shutdown();
      throw new LspMcpError('LSP_NOT_READY', 'LspServerPool is shutting down');
    }
    try {
      await proc.initialize(pathToFileURL(workdir).toString());
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!this.shuttingDown) {
        this.recordFailure(key, () => proc.describeFailure(message));
      }
      await proc.shutdown();
      throw err;
    }
    this.deps.logger.info('LSP server initialized', { workdir, language });
    return proc;
  }

  private scheduleIdleCheck(): void {
    if (this.idleTimer) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      void this.reapIdleServers();
    }, this.deps.idleTimeoutMs ?? 10 * 60 * 1000);
    this.idleTimer.unref?.();
  }

  private async reapIdleServers(): Promise<void> {
    const timeoutMs = this.deps.idleTimeoutMs ?? 10 * 60 * 1000;
    const now = Date.now();
    const shutdowns: Promise<void>[] = [];

    for (const [key, entry] of this.servers) {
      if (now - entry.lastUsed < timeoutMs) continue;
      this.servers.delete(key);
      shutdowns.push(entry.proc.shutdown());
    }

    await Promise.allSettled(shutdowns);
    if (this.servers.size > 0) this.scheduleIdleCheck();
  }

  private key(workdir: string, language: string): string {
    return `${workdir}::${language}`;
  }
}
