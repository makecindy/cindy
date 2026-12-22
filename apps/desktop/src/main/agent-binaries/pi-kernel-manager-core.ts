import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { PiKernelSource, PiKernelState, PiKernelRelease as PiKernelReleaseInfo, PiKernelInstallRequest } from '../../shared/piKernel.js';
import type { DownloadProgress } from '../../shared/downloadProgress.js';
import { createLogger } from '../logger.js';
import { readAtomicFileSync } from '../utils/atomicWriteFile.js';
import { isBinaryVersionNotOlder } from './binary-version-probe.js';
import { PiKernelError, readPiKernelSelection, resolveSelectedPiBinary, type Selection } from './pi-kernel-selection.js';

const log = createLogger('pi-kernel-manager');
const TRANSIENT_SELECTION_READ_CODES = new Set(['EBUSY', 'EAGAIN', 'EMFILE', 'ENFILE']);

export interface PiKernelRelease extends PiKernelReleaseInfo {
  sha256: string;
  url: string;
  format: 'tar.gz' | 'zip' | 'binary';
  executable: string;
}

export interface PiKernelStagedInstall {
  binaryPath: string;
  version: string;
  publish(step: (publish: () => void) => void): Promise<void>;
  discard(): Promise<void>;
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
  ) => Promise<{ binaryPath: string; version: string } | PiKernelStagedInstall>;
  writeSelection: (path: string, data: string) => void;
  lock: <T>(operation: () => Promise<T>) => Promise<T>;
  beforePublish?: () => void;
  beforeInstall?: (request: PiKernelInstallRequest | { source: 'upstream'; force: boolean }, release: PiKernelRelease, signal: AbortSignal) => Promise<{ binaryPath: string; version: string } | null>;
  restartRequired?: (currentBinary: string | undefined) => boolean;
}

function project(release: PiKernelRelease): PiKernelReleaseInfo {
  return { version: release.version, size: release.size, publishedAt: release.publishedAt, releaseUrl: release.releaseUrl };
}

export class PiKernelManagerCore {
  private operation: PiKernelState['operation'] = null;
  private completedInstalls = 0;
  private restartRequired = false;
  private checks: Pick<PiKernelState, 'official' | 'upstream'> = {
    official: { release: null, checkedAt: null, error: false },
    upstream: { release: null, checkedAt: null, error: false },
  };
  private checking: Promise<PiKernelState> | null = null;

  constructor(private readonly deps: PiKernelManagerDeps) {}

  private selectionFile(): string { return path.join(this.deps.root, 'selected.json'); }
  hasSelection(): boolean { return readAtomicFileSync(this.selectionFile()) !== null; }

  async selectedBinary(signal?: AbortSignal, options?: { repair?: boolean }): Promise<string | null> {
    return resolveSelectedPiBinary(this.deps.root, (binary, probeSignal) => this.deps.probe(binary, probeSignal), signal, options);
  }

  async state(): Promise<PiKernelState> {
    for (;;) {
      const completedInstalls = this.completedInstalls;
      const state = await this.readState();
      if (completedInstalls === this.completedInstalls) return state;
    }
  }

  private async readState(): Promise<PiKernelState> {
    const probes = new Map<string, Promise<string | null>>();
    const probe = (binary: string, signal?: AbortSignal) => {
      let version = probes.get(binary);
      if (!version) probes.set(binary, version = this.deps.probe(binary, signal));
      return version;
    };
    const running = this.deps.current();
    let selected: string | null = null;
    let selection: Selection | null = null;
    let error: PiKernelState['error'];
    try {
      selection = readPiKernelSelection(this.deps.root, { repair: false });
      selected = await resolveSelectedPiBinary(this.deps.root, probe, undefined, { repair: false, selection });
    } catch (cause) {
      const invalid = cause instanceof PiKernelError && cause.reason === 'selection-invalid';
      if (!invalid && !running) throw cause;
      error = 'selection-invalid';
    }
    const selectedVersion = selection?.version;
    const binary = running ?? selected;
    const nextVersion = selected ? await probe(selected) : null;
    return {
      currentVersion: binary ? await probe(binary) : null,
      ...(selectedVersion ? { selectedVersion } : {}),
      ...(nextVersion ? { nextVersion } : {}),
      ...(error ? { error } : {}),
      restartRequired: this.restartRequired,
      official: { ...this.checks.official },
      upstream: { ...this.checks.upstream },
      operation: this.operation ? { ...this.operation } : null,
    };
  }

  private async nextVersion(signal: AbortSignal, admitted: () => void): Promise<string | null> {
    const unknown = (): never => {
      admitted();
      throw new PiKernelError('version-unknown');
    };
    const probes = new Map<string, Promise<string | null>>();
    const probe = (binary: string, probeSignal?: AbortSignal) => {
      let version = probes.get(binary);
      if (!version) probes.set(binary, version = this.deps.probe(binary, probeSignal).catch(() => null));
      return version;
    };
    let binary: string | null | undefined = null;
    try {
      binary = await resolveSelectedPiBinary(this.deps.root, probe, signal, { repair: false });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code && (TRANSIENT_SELECTION_READ_CODES.has(code)
        || (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')))) unknown();
    }
    for (const version of probes.values()) if (!await version) unknown();
    binary ??= this.deps.current();
    if (!binary) return null;
    const version = await probe(binary, signal);
    return version ?? unknown();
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

  async install(
    request: PiKernelInstallRequest | { source: 'upstream'; force: boolean },
    beforePublish?: () => void,
    options?: { signal?: AbortSignal },
  ): Promise<string> {
    if (this.operation) throw new PiKernelError('busy');
    this.operation = { source: request.source, phase: 'lookup' };
    try {
      return await this.deps.lock(async () => {
        const budget = AbortSignal.timeout(180_000);
        const signal = options?.signal ? AbortSignal.any([budget, options.signal]) : budget;
        signal.throwIfAborted();
        if ('version' in request && request.source === 'upstream') {
          const floor = await this.nextVersion(signal, () => {
            signal.throwIfAborted();
            this.deps.beforePublish?.();
            beforePublish?.();
          });
          if (floor && !isBinaryVersionNotOlder(request.version, floor)) throw new PiKernelError('not-newer');
        }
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
        const selectionFor = (binaryPath: string): Selection => ({ schema: 1, source: request.source,
          version: installed.version, directory: path.basename(path.dirname(binaryPath)) });
        if ('publish' in installed) {
          try {
            signal.throwIfAborted();
            this.operation = { source: request.source, phase: 'activate' };
            await installed.publish(publish => {
              this.deps.beforePublish?.();
              beforePublish?.();
              signal.throwIfAborted();
              publish();
              this.deps.writeSelection(this.selectionFile(), JSON.stringify(selectionFor(installed.binaryPath)));
            });
          } finally {
            await installed.discard().catch(() => log.warn('Could not remove Pi install staging files'));
          }
          this.restartRequired ||= this.deps.restartRequired?.(this.deps.current()) ?? true;
          this.deps.activate?.(installed.binaryPath);
          return installed.version;
        }
        let activated = false;
        try {
          signal.throwIfAborted();
          this.operation = { source: request.source, phase: 'activate' };
          this.deps.beforePublish?.();
          beforePublish?.();
          this.deps.writeSelection(this.selectionFile(), JSON.stringify(selectionFor(installed.binaryPath)));
          activated = true;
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
    } finally {
      this.completedInstalls += 1;
      this.operation = null;
    }
  }
}
