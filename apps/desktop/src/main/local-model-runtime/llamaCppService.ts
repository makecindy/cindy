import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import type { WindowsListenerIdentity } from './windowsLlamaListener.js';
import type { createWindowsLlamaRecovery } from './windowsLlamaRecovery.js';
import { llamaCppProcessCommand } from './llamaCppProcess.js';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  statfs,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  LLAMACPP_DEFAULT_CONTEXT,
  llamaCppModelPreset,
  LLAMACPP_MANAGED_PORT,
  validLlamaCppRepo,
  validLlamaCppFile,
  type LlamaCppDownloadInput,
  type LlamaCppModel,
  type LlamaCppSnapshot,
} from '../../shared/llamaCpp.js';
import {
  downloadLlamaCppAsset,
  type LlamaCppDownloadPorts,
  LlamaCppResumeReadError,
  hfDownloadUrl,
  llamaCppPlatform,
  resolveHfRepository,
  resolveLlamaCppRelease,
  selectGgufShards,
} from './llamaCppDownloads.js';
import { windowsTarBin } from './windowsTarBin.js';
import { localRuntimeArch, machineArch, readPeMachine } from './runtimeArch.js';
import { createLogger } from '../logger.js';
import { replaceFile } from '../utils/replaceFile.js';
import {
  createDownloadProgressReporter,
  type DownloadProgressReporter,
} from '../downloader/service.js';
import { readModelContextLimits } from '../maker-host/model-context-limit-store.js';
import { assertManagedLlamaCppProvider } from './managedLlamaCppProvider.js';
import { killProcessTree } from '../scheduler-host/proc-util.js';
import { withCrossProcessLock } from '../device-link/crossProcessLock.js';
import {
  startReviewOwnerLiveness,
  probeReviewOwnerLiveness,
  type ReviewOwnerLivenessHandle,
} from '../reviewer/reviewOwnerLiveness.js';

type Writer = <T>(operation: () => Promise<T>) => Promise<T>;
const direct: Writer = operation => operation();
const exec = promisify(execFile);
const log = createLogger('llamacpp-runtime');
const RETIRABLE_RUNTIME_DIR = /^[A-Za-z0-9.]+-install-[A-Za-z0-9]+$/;
const LLAMACPP_START_DEADLINE_MS = 120_000;

export interface LlamaCppRuntimeHost {
  platform: NodeJS.Platform;
  arch: () => string;
  binaryArch: (binary: string) => Promise<string | null>;
}

const defaultRuntimeHost: LlamaCppRuntimeHost = {
  platform: process.platform,
  arch: localRuntimeArch,
  binaryArch: async (binary) => machineArch(await readPeMachine(binary)),
};
function isMissingOrCorruptRecord(error: unknown): boolean {
  return error instanceof SyntaxError || (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}
export function managedModelId(repo: string, file: string): string {
  return `model-${createHash('sha256')
    .update(`${repo}/${file.replace(/-\d{5}-of-\d{5}\.gguf$/, '.gguf')}`)
    .digest('hex')
    .slice(0, 24)}`;
}

export async function findLlamaServer(root: string, depth = 0): Promise<string | undefined> {
  if (depth > 4) return;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const file = path.join(root, entry.name);
    if (
      entry.isFile() &&
      entry.name === (process.platform === 'win32' ? 'llama-server.exe' : 'llama-server')
    )
      return file;
    if (entry.isDirectory()) {
      const found = await findLlamaServer(file, depth + 1);
      if (found) return found;
    }
  }
}

export function createLlamaCppService(
  userDataDir: string,
  contextLimits: () => Record<string, number> = () => ({}),
  validateConnection: () => Promise<void> = async () => {},
  port: number = LLAMACPP_MANAGED_PORT,
  windowsRecovery?: ReturnType<typeof createWindowsLlamaRecovery>,
  runtimeHost: LlamaCppRuntimeHost = defaultRuntimeHost,
) {
  const origin = `http://127.0.0.1:${port}`;
  const root = path.join(userDataDir, 'llamacpp-runtime');
  const modelsRoot = path.join(root, 'models');
  let child: ChildProcess | undefined;
  let operation: LlamaCppSnapshot['operation'];
  let controller: AbortController | undefined;
  let ready = false;
  let starting: Promise<void> | undefined;
  let transfer: AbortController | undefined;
  let progress: DownloadProgressReporter | undefined;
  let wakeDownload: (() => void) | undefined;
  let settled: Promise<void> | undefined;
  let ownerProof: ReviewOwnerLivenessHandle | undefined;
  let disposing = false;
  let stopping: Promise<void> | undefined;
  const binaryArchProbes = new Map<string, Promise<string | null>>();

  async function installed(): Promise<{ binary: string; version: string; backend?: string } | undefined> {
    try {
      const saved = JSON.parse(await readFile(path.join(root, 'current.json'), 'utf8'));
      if (typeof saved?.binary !== 'string' || typeof saved?.version !== 'string') return;
      const binary = path.resolve(root, saved.binary);
      if (!binary.startsWith(`${root}${path.sep}`) || !(await stat(binary)).isFile()) return;
      const physicalRoot = await realpath(root);
      const target = await realpath(binary);
      if (!target.startsWith(physicalRoot + path.sep)) throw new Error('RUNTIME_OWNED_ELSEWHERE');
      const backend = typeof saved.backend === 'string' && /^[a-z0-9.-]{1,32}$/.test(saved.backend)
        ? saved.backend
        : undefined;
      return { binary, version: saved.version, ...(backend ? { backend } : {}) };
    } catch (error) {
      if (isMissingOrCorruptRecord(error)) return;
      throw error;
    }
  }
  async function runtimeUpgrade(binary: string): Promise<'nativeArch' | undefined> {
    if (runtimeHost.platform !== 'win32' || runtimeHost.arch() !== 'arm64') return;
    let probe = binaryArchProbes.get(binary);
    if (!probe) {
      probe = runtimeHost.binaryArch(binary).catch((error: unknown) => {
        log.warn('llama.cpp runtime architecture probe failed', {
          code: (error as NodeJS.ErrnoException)?.code ?? 'UNKNOWN',
        });
        return null;
      });
      binaryArchProbes.set(binary, probe);
    }
    return (await probe) === 'x64' ? 'nativeArch' : undefined;
  }
  async function retireRuntime(binary: string, keep: string): Promise<void> {
    const dir = path.relative(root, binary).split(path.sep)[0];
    if (!dir || dir === keep || !RETIRABLE_RUNTIME_DIR.test(dir)) return;
    try {
      await rm(path.join(root, dir), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (error) {
      log.warn('retiring previous llama.cpp runtime failed', {
        code: (error as NodeJS.ErrnoException)?.code ?? 'UNKNOWN',
      });
    }
  }
  async function models(): Promise<LlamaCppModel[]> {
    let dirs;
    try {
      dirs = await readdir(modelsRoot, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const result: LlamaCppModel[] = [];
    for (const dir of dirs) {
      if (!dir.isDirectory() || !/^model-[a-f0-9]{24}$/.test(dir.name)) continue;
      try {
        const record = JSON.parse(
          await readFile(path.join(modelsRoot, dir.name, 'model.json'), 'utf8'),
        ) as LlamaCppModel;
        if (
          record?.id === dir.name &&
          validLlamaCppRepo(record.repo) &&
          validLlamaCppFile(record.file) &&
          Number.isSafeInteger(record.size) &&
          record.size > 0 &&
          managedModelId(record.repo, record.file) === dir.name
        )
          result.push(record);
      } catch (error) {
        if (!isMissingOrCorruptRecord(error)) throw error;
      }
    }
    return result;
  }
  async function snapshot(): Promise<LlamaCppSnapshot> {
    const runtime = await installed();
    const installedModels = await models();
    const externalOwner = child ? 'ended' : await externalOwnerStatus();
    let externalHealthy = false;
    if (externalOwner === 'alive') {
      try {
        const health = await fetch(`${origin}/health`, {
          signal: AbortSignal.timeout(3000),
          redirect: 'error',
        });
        await health.body?.cancel();
        externalHealthy = health.ok;
      } catch {
      }
    }
    const upgrade = runtime ? await runtimeUpgrade(runtime.binary) : undefined;
    return {
      installed: !!runtime,
      supported: !!llamaCppPlatform(process.platform, runtimeHost.arch()),
      ...(upgrade ? { runtimeUpgrade: upgrade } : {}),
      running: child ? ready : externalHealthy,
      canManageRuntime: ready && !!child,
      canConfigure: !!child || externalOwner === 'ended',
      canPauseDownload: true,
      version: runtime?.version,
      models: installedModels,
      ...(operation ? { operation: { ...operation } } : {}),
    };
  }
  async function externalOwnerStatus(): Promise<'alive' | 'ended' | 'unknown'> {
    try {
      const owner = JSON.parse(await readFile(path.join(root, 'server-owner.json'), 'utf8'));
      return await probeReviewOwnerLiveness(owner.identity);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'ended' : 'unknown';
    }
  }
  async function hasExternalOwner(): Promise<boolean> {
    return !child && (await externalOwnerStatus()) !== 'ended';
  }
  async function mutateConfiguration<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
    await mkdir(root, { recursive: true });
    return withCrossProcessLock(
      path.join(root, 'server-start.lock'),
      { label: 'llamacpp operation', waitMs: 0 },
      async (lock) => {
        if (!lock.held) throw new Error('BUSY');
        if (await hasExternalOwner()) throw new Error('RUNTIME_OWNED_ELSEWHERE');
        signal.throwIfAborted();
        await validateConnection();
        signal.throwIfAborted();
        return fn();
      },
      signal,
    );
  }
  async function exclusive<T>(
    kind: NonNullable<LlamaCppSnapshot['operation']>['kind'],
    fn: (signal: AbortSignal) => Promise<T>,
    writer: Writer = direct,
    lifetime?: AbortSignal,
  ): Promise<T> {
    lifetime?.throwIfAborted();
    if (operation || disposing || stopping) throw new Error('BUSY');
    const current = new AbortController();
    controller = current;
    lifetime?.addEventListener('abort', cancel, { once: true });
    operation = { kind, completed: 0, total: 0 };
    const owned = operation;
    progress =
      kind === 'start'
        ? undefined
        : createDownloadProgressReporter({
            throttleMs: 0,
            emit: (next) => {
              owned.download = next;
            },
          });
    let resolveSettled!: () => void;
    settled = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    try {
      if (kind === 'start') return await writer(() => fn(current.signal));
      return await mutateConfiguration(current.signal, () => fn(current.signal));
    } finally {
      lifetime?.removeEventListener('abort', cancel);
      controller = undefined;
      operation = undefined;
      progress = undefined;
      resolveSettled();
      settled = undefined;
    }
  }
  function cancel() {
    controller?.abort();
    wakeDownload?.();
  }
  function pause() {
    if (operation?.kind !== 'download') return;
    operation.paused = true;
    operation.bytesPerSecond = 0;
    progress?.setPhase('paused');
    transfer?.abort('DOWNLOAD_PAUSED');
  }
  function resume() {
    if (operation?.kind !== 'download') return;
    operation.paused = false;
    progress?.setPhase('queued');
    wakeDownload?.();
  }
  function closeOwnerProof() {
    const proof = ownerProof;
    ownerProof = undefined;
    return proof?.close().catch(() => {});
  }
  async function stopAndWait(): Promise<void> {
    ready = false;
    const proof = ownerProof;
    const previous = child;
    if (!previous) return;
    await new Promise<void>((resolve, reject) => {
      const windows = process.platform === 'win32';
      let exited = false;
      let treeSettled = !windows;
      const timeout = setTimeout(() => {
        clearTimeout(force);
        reject(new Error('STOP_TIMEOUT'));
      }, 4_000);
      const force = windows
        ? undefined
        : setTimeout(() => {
            if (child === previous) killProcessTree(previous.pid, previous);
          }, 1_500);
      const done = () => {
        if (!exited || !treeSettled) return;
        cleanup();
        void Promise.resolve(ownerProof === proof ? closeOwnerProof() : undefined).then(resolve);
      };
      const onExit = () => {
        exited = true;
        done();
      };
      const cleanup = () => {
        clearTimeout(timeout);
        clearTimeout(force);
        previous.off('exit', onExit);
      };
      previous.once('exit', onExit);
      if (windows) {
        killProcessTree(previous.pid, previous, (treeTerminated) => {
          if (!treeTerminated) return;
          treeSettled = true;
          done();
        });
      } else previous.kill('SIGTERM');
    });
  }
  function commitTransfer(signal: AbortSignal, check?: () => void) {
    signal.throwIfAborted();
    check?.();
  }
  async function install(ports: LlamaCppDownloadPorts, check?: () => void, lifetime?: AbortSignal): Promise<void> {
    return exclusive('install', async (signal) => {
      const previous = await installed();
      if (previous && !(await runtimeUpgrade(previous.binary))) return;
      const asset = await resolveLlamaCppRelease(signal, ports, {
        platform: process.platform,
        arch: runtimeHost.arch(),
      });
      await mkdir(root, { recursive: true });
      const staging = await mkdtemp(path.join(root, 'install-'));
      let unpublished: string | undefined;
      try {
        const archives = [asset, ...(asset.companions ?? [])];
        const totalSize = archives.reduce((sum, item) => sum + item.size, 0);
        operation!.total = totalSize;
        const reporter = progress!;
        reporter.reset('downloading', totalSize);
        let completedBytes = 0;
        const archivePaths: string[] = [];
        for (const item of archives) {
          const archive = path.join(staging, path.basename(item.name));
          await downloadLlamaCppAsset(
            item,
            archive,
            'github',
            signal,
            (n, event) => {
              operation!.completed = completedBytes + n;
              operation!.bytesPerSecond = event?.speedBps ?? 0;
              reporter.setBytes(completedBytes + n, totalSize, event?.speedBps);
            },
            false,
            { onRetry: reporter.callbacks.onRetry, onVerifying: reporter.callbacks.onVerifying },
            ports,
          );
          completedBytes += item.size;
          archivePaths.push(archive);
        }
        reporter.setPhase('installing');
        const unpacked = path.join(staging, 'unpacked');
        await mkdir(unpacked);
        const tar = process.platform === 'win32' ? windowsTarBin() : '/usr/bin/tar';
        const extractTimeoutMs = process.platform === 'win32' ? 300_000 : 120_000;
        await exec(tar, ['-xf', archivePaths[0]!, '-C', unpacked], {
          signal,
          timeout: extractTimeoutMs,
          windowsHide: true,
        });
        const executable = await findLlamaServer(unpacked);
        if (!executable) throw new Error('INSTALL_FAILED');
        const companionDir = path.dirname(executable);
        for (const companionArchive of archivePaths.slice(1)) {
          await exec(tar, ['-xf', companionArchive, '-C', companionDir], {
            signal,
            timeout: extractTimeoutMs,
            windowsHide: true,
          });
        }
        if (process.platform !== 'win32') await chmod(executable, 0o755);
        const relative = path.relative(unpacked, executable);
        const destination = path.join(root, `${asset.version}-${path.basename(staging)}`);
        commitTransfer(signal, check);
        await rename(unpacked, destination);
        unpublished = destination;
        if (previous) {
          commitTransfer(signal, check);
          await stopAndWait();
        }
        const manifest = path.join(root, 'current.json');
        await writeFile(
          path.join(staging, 'current.json'),
          JSON.stringify({
            version: asset.version,
            binary: path.relative(root, path.join(destination, relative)),
            ...(asset.backend ? { backend: asset.backend } : {}),
          }),
        );
        const staged = path.join(staging, 'current.json');
        commitTransfer(signal, check);
        if (previous) {
          await replaceFile(staged, manifest);
        } else {
          await rm(manifest, { force: true });
          commitTransfer(signal, check);
          await rename(staged, manifest);
        }
        unpublished = undefined;
        if (previous) await retireRuntime(previous.binary, path.basename(destination));
      } finally {
        try {
          if (unpublished) await rm(unpublished, { recursive: true, force: true });
        } finally {
          await rm(staging, { recursive: true, force: true });
        }
      }
    }, direct, lifetime);
  }
  async function download(input: LlamaCppDownloadInput, ports: LlamaCppDownloadPorts, check?: () => void, lifetime?: AbortSignal): Promise<void> {
    return exclusive('download', async (signal) => {
      operation!.model = input;
      const repository = await resolveHfRepository(input.repo, signal, ports);
      const shards = selectGgufShards(repository.files, input.file);
      const id = managedModelId(input.repo, shards[0]!.name);
      if ((await models()).some((m) => m.id === id)) return;
      await mkdir(root, { recursive: true });
      await mkdir(modelsRoot, { recursive: true });
      const staging = await mkdtemp(path.join(root, 'model-download-'));
      try {
        const total = shards.reduce((sum, f) => sum + f.size, 0);
        const disk = await statfs(root);
        if (disk.bavail * disk.bsize < total + 512 * 1024 * 1024) throw new Error('DISK_SPACE');
        operation!.total = total;
        const reporter = progress!;
        reporter.reset('downloading', total);
        let completed = 0;
        for (const shard of shards) {
          for (;;) {
            if (operation!.paused && !signal.aborted)
              await new Promise<void>((resolve) => {
                wakeDownload = resolve;
              });
            wakeDownload = undefined;
            signal.throwIfAborted();
            const attempt = new AbortController();
            transfer = attempt;
            try {
              await downloadLlamaCppAsset(
                {
                  url: hfDownloadUrl(input.repo, repository.revision, shard.name),
                  size: shard.size,
                  sha256: shard.sha256,
                },
                path.join(staging, path.basename(shard.name)),
                'hf',
                AbortSignal.any([signal, attempt.signal]),
                (n, event) => {
                  if (operation!.paused) return;
                  operation!.completed = completed + n;
                  operation!.bytesPerSecond = event?.speedBps ?? 0;
                  reporter.setBytes(completed + n, total, event?.speedBps);
                },
                true,
                {
                  onRetry: reporter.callbacks.onRetry,
                  onVerifying: reporter.callbacks.onVerifying,
                },
                ports,
              );
              break;
            } catch (error) {
              if (!signal.aborted && error instanceof LlamaCppResumeReadError) pause();
              if (signal.aborted || attempt.signal.reason !== 'DOWNLOAD_PAUSED') throw error;
            } finally {
              transfer = undefined;
            }
          }
          completed += shard.size;
        }
        signal.throwIfAborted();
        const model: LlamaCppModel = { id, repo: input.repo, file: shards[0]!.name, size: total };
        await writeFile(path.join(staging, 'model.json'), JSON.stringify(model));
        commitTransfer(signal, check);
        try {
          await rename(staging, path.join(modelsRoot, id));
        } catch (error) {
          if (
            !['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(
              (error as NodeJS.ErrnoException).code ?? '',
            ) ||
            !(await models()).some((m) => m.id === id)
          )
            throw error;
        }
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    }, direct, lifetime);
  }
  async function currentPreset(signal: AbortSignal): Promise<string> {
    const installedModels = await models();
    signal.throwIfAborted();
    const limits = contextLimits();
    return [
      'version = 1',
      '[*]',
      `ctx-size = ${LLAMACPP_DEFAULT_CONTEXT}`,
      ...installedModels.flatMap((model) => llamaCppModelPreset(model, limits)),
      '',
    ].join('\n');
  }
  async function reuseRuntime(reload: boolean, signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();
    if (child) return ready && !reload;
    let owner;
    try {
      owner = JSON.parse(await readFile(path.join(root, 'server-owner.json'), 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw new Error('BUSY');
    }
    if (
      owner?.identity?.version !== 1 ||
      !Number.isInteger(owner.identity.port) ||
      owner.identity.port <= 0 ||
      owner.identity.port >= 65536 ||
      typeof owner.identity.token !== 'string'
    )
      throw new Error('BUSY');
    const status = await probeReviewOwnerLiveness(owner.identity);
    if (status === 'ended') return false;
    if (status !== 'alive') throw new Error('BUSY');
    if (reload) throw new Error('BUSY');
    const health = await fetch(`${origin}/health`, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
      redirect: 'error',
    });
    await health.body?.cancel();
    signal.throwIfAborted();
    if (!health.ok) throw new Error('BUSY');
    return true;
  }
  async function start(reload = false, assertWritable: () => void = () => {}, writer: Writer = direct, lifetime?: AbortSignal): Promise<void> {
    if (disposing || stopping) throw new Error('BUSY');
    if ((operation?.kind === 'download' || operation?.kind === 'install') && child && controller) {
      const signal = controller.signal;
      const running = child;
      if (child === running && (await reuseRuntime(reload, signal))) return;
      throw new Error('BUSY');
    }
    if (starting) {
      await starting;
      return start(reload, assertWritable, writer, lifetime);
    }
    starting = exclusive('start', async (signal) => {
      signal.throwIfAborted();
      assertWritable();
      if (await reuseRuntime(reload, signal)) return;
      signal.throwIfAborted();
      assertWritable();
      await mkdir(root, { recursive: true });
      return withCrossProcessLock(
        path.join(root, 'server-start.lock'),
        { label: 'llamacpp startup', waitMs: 35_000, beforeAttempt: assertWritable },
        async (lock) => {
          if (!lock.held) throw new Error('BUSY');
          signal.throwIfAborted();
          await validateConnection();
          signal.throwIfAborted();
          if (await reuseRuntime(reload, signal)) return;
          const preset = await currentPreset(signal);
          const runtime = await installed();
          if (!runtime) throw new Error('NOT_INSTALLED');
          assertWritable();
          await stopAndWait();
          assertWritable();
          await mkdir(modelsRoot, { recursive: true });
          const presets = path.join(root, 'models.ini');
          assertWritable();
          await writeFile(presets, preset);
          const checkPort = () => new Promise<void>((resolve, reject) => {
            const probe = createServer();
            probe.once('error', reject);
            probe.listen(port, '127.0.0.1', () => probe.close(() => resolve()));
          });
          try {
            await checkPort();
          } catch (error) {
            if (!windowsRecovery || (error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw new Error('PORT_CONFLICT');
            const record = await readFile(path.join(root, 'server-owner.json'), 'utf8').then(text => JSON.parse(text)).catch(() => null);
            await windowsRecovery.reclaim(port, record, signal, assertWritable);
            await checkPort().catch(() => { throw new Error('PORT_CONFLICT'); });
          }
          signal.throwIfAborted();
          const env = Object.fromEntries(
            Object.entries(process.env).filter(([key]) => {
              const normalized = key.toUpperCase();
              return (
                !normalized.startsWith('LLAMA_') &&
                !['HF_TOKEN', 'ENV', 'BASH_ENV'].includes(normalized)
              );
            }),
          );
          const command = llamaCppProcessCommand(runtime.binary, [
            '--host',
            '127.0.0.1',
            '--port',
            String(port),
            '--models-dir',
            modelsRoot,
            '--models-max',
            '1',
            '--models-preset',
            presets,
            '--parallel',
            '1',
            '--jinja',
          ]);
          assertWritable();
          const running = spawn(command.binary, command.args, {
            cwd: path.dirname(runtime.binary),
            env: { ...env, LLAMA_CACHE: path.join(root, 'cache') },
            stdio: ['pipe', 'ignore', 'ignore'],
            windowsHide: true,
            detached: process.platform !== 'win32',
          });
          child = running;
          let failed = false;
          running.once('error', () => {
            failed = true;
            if (child === running) {
              child = undefined;
              if (ready) closeOwnerProof();
              ready = false;
            }
          });
          running.once('exit', () => {
            failed = true;
            if (child === running) {
              child = undefined;
              if (ready) closeOwnerProof();
              ready = false;
            }
          });
          const startedAt = Date.now();
          let lastHealth: number | 'unreachable' = 'unreachable';
          try {
            while (Date.now() - startedAt < LLAMACPP_START_DEADLINE_MS) {
              signal.throwIfAborted();
              if (failed) throw new Error('START_FAILED');
              let healthy = false;
              try {
                const res = await fetch(`${origin}/health`, {
                  signal: AbortSignal.any([signal, AbortSignal.timeout(500)]),
                  redirect: 'error',
                });
                await res.body?.cancel();
                lastHealth = res.status;
                healthy = res.ok;
              } catch {
                lastHealth = 'unreachable';
              }
              signal.throwIfAborted();
              if (failed || child !== running) throw new Error('START_FAILED');
              if (healthy) {
                const proof = await startReviewOwnerLiveness();
                try {
                  signal.throwIfAborted();
                  if (failed || child !== running) throw new Error('START_FAILED');
                  const ownerFile = path.join(root, 'server-owner.json');
                  const publishOwner = async (windowsListener?: WindowsListenerIdentity) => {
                    const temporary = ownerFile + '.' + randomUUID() + '.tmp';
                    try {
                      signal.throwIfAborted();
                      if (failed || child !== running) throw new Error('START_FAILED');
                      assertWritable();
                      await writeFile(temporary, JSON.stringify({ identity: proof.identity, preset, windowsListener }), { mode: 0o600, flag: 'wx' });
                      signal.throwIfAborted();
                      if (failed || child !== running) throw new Error('START_FAILED');
                      assertWritable();
                      await rename(temporary, ownerFile);
                    } finally {
                      await rm(temporary, { force: true });
                    }
                  };
                  await publishOwner();
                  if (windowsRecovery) {
                    const identity = await windowsRecovery.capture(port, running.pid, signal);
                    if (identity) await publishOwner(identity);
                  }
                  signal.throwIfAborted();
                  if (failed || child !== running) throw new Error('START_FAILED');
                  ownerProof = proof;
                  ready = true;
                  log.info('llama.cpp server ready', {
                    elapsedMs: Date.now() - startedAt,
                    backend: runtime.backend ?? 'unknown',
                  });
                  return;
                } finally {
                  if (ownerProof !== proof) await proof.close();
                }
              }
              await new Promise((resolve) => setTimeout(resolve, 250));
            }
            log.warn('llama.cpp server did not become healthy before the start deadline', {
              elapsedMs: Date.now() - startedAt,
              lastHealth,
              backend: runtime.backend ?? 'unknown',
            });
            throw new Error('START_TIMEOUT');
          } catch (error) {
            await stopAndWait();
            throw error;
          }
        },
        signal,
      );
    }, writer, lifetime);
    try {
      await starting;
    } finally {
      starting = undefined;
    }
  }
  async function stopRequested(afterStop?: () => Promise<void>, assertWritable?: () => void, writer: Writer = direct): Promise<void> {
    if (stopping) {
      await stopping;
      if (afterStop) return stopRequested(afterStop, assertWritable, writer);
      return;
    }
    stopping = (async () => {
      assertWritable?.();
      cancel();
      await settled;
      await starting?.catch(() => {});
      await writer(async () => {
        assertWritable?.();
        await stopAndWait();
        await afterStop?.();
      });
    })();
    try {
      await stopping;
    } finally {
      stopping = undefined;
    }
  }
  return {
    configure: <T>(fn: () => Promise<T>) =>
      exclusive('start', (signal) => mutateConfiguration(signal, fn)),
    remove: (deleteConnection: () => Promise<void>) =>
      stopRequested(async () => {
        await mkdir(root, { recursive: true });
        await withCrossProcessLock(
          path.join(root, 'server-start.lock'),
          { label: 'llamacpp removal', waitMs: 0 },
          async (lock) => {
            if (!lock.held) throw new Error('BUSY');
            let owner;
            try {
              owner = JSON.parse(await readFile(path.join(root, 'server-owner.json'), 'utf8'));
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('BUSY');
            }
            if (owner && (await probeReviewOwnerLiveness(owner.identity)) !== 'ended')
              throw new Error('BUSY');
            await deleteConnection();
          },
        );
      }),
    snapshot,
    install,
    download,
    start,
    stop: stopRequested,
    cancel,
    pause,
    resume,
    dispose: async () => {
      disposing = true;
      cancel();
      await settled;
      await stopRequested();
      if (!child) {
        ready = false;
      }
    },
  };
}
export type LlamaCppService = ReturnType<typeof createLlamaCppService>;
let current: LlamaCppService | undefined;
export function getManagedLlamaCppService(userDataDir: string): LlamaCppService {
  return (current ??= createLlamaCppService(
    userDataDir,
    readModelContextLimits,
    assertManagedLlamaCppProvider,
  ));
}
export async function stopManagedLlamaCppService(
  deleteConnection: () => Promise<void>,
): Promise<void> {
  if (!current) throw new Error('BUSY');
  await current.remove(deleteConnection);
}
