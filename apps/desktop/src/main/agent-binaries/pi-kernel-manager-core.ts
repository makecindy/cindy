import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { PiKernelSource, PiKernelState, PiKernelRelease as PiKernelReleaseInfo, PiKernelInstallRequest } from '../../shared/piKernel.js';
import type { DownloadProgress } from '../../shared/downloadProgress.js';
import { readAtomicFileSync } from '../utils/atomicWriteFile.js';
import { PiKernelError, resolveSelectedPiBinary, type Selection } from './pi-kernel-selection.js';

export interface PiKernelRelease extends PiKernelReleaseInfo {
  sha256: string;
  url: string;
  format: 'tar.gz' | 'zip' | 'binary';
  executable: string;
}

export interface PiKernelManagerDeps {
  root: string;
  current: () => string | undefined;
  activate?: (binary: string) => void;
  lookup: (source: PiKernelSource, signal: AbortSignal) => Promise<PiKernelRelease>;
  probe: (binary: string, signal?: AbortSignal) => Promise<string | null>;
  install: (
    root: string,
    release: PiKernelRelease,
    signal: AbortSignal,
    onPhase?: (phase: 'download' | 'verify' | 'activate') => void,
    onDownloadProgress?: (progress: unknown) => void,
  ) => Promise<{ binaryPath: string; version: string }>;
  writeSelection: (path: string, data: string) => void;
  lock: <T>(operation: () => Promise<T>) => Promise<T>;
  beforePublish?: () => void;
  /** Optional legacy repair path used by the Desktop command which has no explicit version. */
  beforeInstall?: (request: PiKernelInstallRequest | { source: 'upstream'; force: boolean }, release: PiKernelRelease, signal: AbortSignal) => Promise<{ binaryPath: string; version: string } | null>;
  /** Desktop can keep its existing no-restart activation behavior; Host defaults to restart-required. */
  restartRequired?: (currentBinary: string | undefined) => boolean;
}

function project(release: PiKernelRelease): PiKernelReleaseInfo {
  return { version: release.version, size: release.size, publishedAt: release.publishedAt, releaseUrl: release.releaseUrl };
}

/** Electron-free Pi kernel manager shared by Desktop and Node Host. */
export class PiKernelManagerCore {
  private operation: PiKernelState['operation'] = null;
  private restartRequired = false;
  private checks: Pick<PiKernelState, 'official' | 'upstream'> = {
    official: { release: null, checkedAt: null, error: false },
    upstream: { release: null, checkedAt: null, error: false },
  };
  private checking: Promise<PiKernelState> | null = null;

  constructor(private readonly deps: PiKernelManagerDeps) {}

  private selectionFile(): string { return path.join(this.deps.root, 'selected.json'); }
  hasSelection(): boolean { return readAtomicFileSync(this.selectionFile()) !== null; }

  async selectedBinary(signal?: AbortSignal): Promise<string | null> {
    return resolveSelectedPiBinary(this.deps.root, (binary, probeSignal) => this.deps.probe(binary, probeSignal), signal);
  }

  async state(): Promise<PiKernelState> {
    // A standalone Host CLI has no running Agent graph to provide `current`.
    // Read the explicit selection in that case so `pi status` reports the
    // same installed version that the next Host process will use.
    let binary: string | null | undefined;
    let error: PiKernelState['error'];
    try {
      binary = this.deps.current() ?? await this.selectedBinary();
    } catch (cause) {
      if (!(cause instanceof PiKernelError) || cause.reason !== 'selection-invalid') throw cause;
      error = 'selection-invalid';
    }
    return {
      currentVersion: binary ? await this.deps.probe(binary) : null,
      ...(error ? { error } : {}),
      restartRequired: this.restartRequired,
      official: { ...this.checks.official },
      upstream: { ...this.checks.upstream },
      operation: this.operation ? { ...this.operation } : null,
    };
  }

  check(): Promise<PiKernelState> {
    if (this.checking) return this.checking;
    const task = (async () => {
      await Promise.all((['official', 'upstream'] as const).map(async source => {
        try {
          const release = await this.deps.lookup(source, AbortSignal.timeout(15_000));
          this.checks[source] = { release: project(release), checkedAt: Date.now(), error: false };
        } catch {
          this.checks[source] = { ...this.checks[source], error: true };
        }
      }));
      return this.state();
    })();
    this.checking = task;
    void task.finally(() => { if (this.checking === task) this.checking = null; }).catch(() => undefined);
    return task;
  }

  async install(request: PiKernelInstallRequest | { source: 'upstream'; force: boolean }, beforePublish?: () => void): Promise<string> {
    if (this.operation) throw new PiKernelError('busy');
    this.operation = { source: request.source, phase: 'lookup' };
    try {
      return await this.deps.lock(async () => {
        const signal = AbortSignal.timeout(180_000);
        const release = await this.deps.lookup(request.source, signal);
        this.checks[request.source] = { release: project(release), checkedAt: Date.now(), error: false };
        if ('version' in request && request.version !== release.version) throw new PiKernelError('version-changed');
        const repaired = await this.deps.beforeInstall?.(request, release, signal);
        if (repaired) {
          this.deps.activate?.(repaired.binaryPath);
          return repaired.version;
        }
        const installed = await this.deps.install(this.deps.root, release, signal,
          phase => { this.operation = { source: request.source, phase }; },
          download => { if (this.operation?.phase === 'download') this.operation = { ...this.operation, download: download as DownloadProgress }; });
        let activated = false;
        try {
          signal.throwIfAborted();
          this.operation = { source: request.source, phase: 'activate' };
          this.deps.beforePublish?.();
          beforePublish?.();
          const selection: Selection = { schema: 1, source: request.source, version: installed.version,
            directory: path.basename(path.dirname(installed.binaryPath)) };
          this.deps.writeSelection(this.selectionFile(), JSON.stringify(selection));
          activated = true;
          // A restart requirement is sticky for the lifetime of this manager. Desktop
          // may activate a newly installed binary for future work, but the running
          // Maker graph still uses the process-time registration until restart.
          this.restartRequired ||= this.deps.restartRequired?.(this.deps.current()) ?? true;
          this.deps.activate?.(installed.binaryPath);
          return installed.version;
        } finally {
          if (!activated) {
            const directory = path.dirname(installed.binaryPath);
            await fs.rm(path.join(directory, '.verified'), { force: true });
            await fs.rm(directory, { recursive: true, force: true });
          }
        }
      });
    } finally { this.operation = null; }
  }
}
