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

/**
 * A release prepared outside the install root's scan. `publish` runs `step` synchronously
 * (retrying the whole step only after a transient rename failure); `step` must call the
 * `publish` it receives to move the staged directory into place before saving the selection.
 * `discard` removes whatever was not published.
 */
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
    // One probe per executable per read: the running kernel is usually the selected one.
    const probes = new Map<string, Promise<string | null>>();
    const probe = (binary: string, signal?: AbortSignal) => {
      let version = probes.get(binary);
      if (!version) probes.set(binary, version = this.deps.probe(binary, signal));
      return version;
    };
    // A standalone Host CLI has no running Agent graph to provide `current`; the explicit
    // selection then names the version, so `pi status` reports what the next Host process uses.
    const running = this.deps.current();
    let selected: string | null = null;
    let selection: Selection | null = null;
    let error: PiKernelState['error'];
    try {
      // A read: a selection left only as `.bak` is read in memory, never renamed back here.
      // The next selection write (atomicWriteFileSync) restores it under the install lock.
      // Read once: the binary and the reported version come from the same selection.
      selection = readPiKernelSelection(this.deps.root, { repair: false });
      selected = await resolveSelectedPiBinary(this.deps.root, probe, undefined, { repair: false, selection });
    } catch (cause) {
      const invalid = cause instanceof PiKernelError && cause.reason === 'selection-invalid';
      if (!invalid && !running) throw cause;
      // Reported while an older kernel keeps running too: the next start cannot use it.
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

  /**
   * What the next start runs: the selected executable's own version (a native in-place update
   * counts), else the running kernel's; null when there is no kernel at all. Each executable is
   * probed once and that answer is used throughout. An executable whose version cannot be read
   * is `version-unknown`: an update is refused rather than judged without it. `admitted` runs
   * first, so a call that was aborted or lost its admission (a hold, an account switch) while
   * the probe ran answers with that refusal instead.
   */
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
      // A busy file or exhausted descriptor table can hide a still-valid selection. On Windows,
      // sharing violations can also surface as EPERM/EACCES. Missing or malformed selections
      // keep their existing fallback; only an explicit upstream update uses this check.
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

  /**
   * `beforePublish` and `options.signal` are the caller's admission: both are checked in the same
   * synchronous step that makes a staged release visible and selects it, so a refused or abandoned
   * install never shows a selectable directory.
   */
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
        // An upstream update never moves the next start back: after a native in-place update the
        // saved selection names an older version than the executable runs. Restoring the official
        // release is the explicit way back to a lower version.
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
              // One synchronous step: final admission, moving the release and saving its selection.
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
    } finally {
      this.completedInstalls += 1;
      this.operation = null;
    }
  }
}
