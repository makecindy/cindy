import type { BrowserWindow, WebContents } from 'electron';
import type {
  DirEntry,
  FileReadResult,
  FileStat,
  ListAllFilesResult,
  SearchEvent,
} from '@cindy/file-browser-core';

import { createLogger } from '../logger.js';
import { resolveFileServiceBundlePath } from '../file-browser/remote-deps.js';
import { RemoteFileBrowserManager } from '../file-browser/remote.js';
import { RemoteWatchRegistry } from '../file-browser/remote-watch.js';
import type { FileTreeEvent } from '../file-browser/watcher.js';
import { getWslDiscoveryService } from './wslDiscoveryCore.js';
import { createWslExecTransport, type WslExecTransport } from './wslExecTransportCore.js';
import {
  resolveWslFileTarget,
  runWithWslFallback,
  translateOptionalExpectedPathToPosix,
  translatePosixResolvedPathToUnc,
} from './wslFileOpsCore.js';
import {
  installWslFileServiceBundle,
  probeWslFileService,
} from './wslFileServiceBootstrapCore.js';
import {
  WslSearchCoordinator,
  type WslSearchStartArgs,
  type WslStartSearchResult,
} from './wslSearchCoordinatorCore.js';

const log = createLogger('wsl/file-service');

interface ActiveWslWatchEntry {
  readonly distro: string;
  readonly posixPath: string;
  readonly offClosed: () => void;
}

let manager: RemoteFileBrowserManager | null = null;
let watchRegistry: RemoteWatchRegistry | null = null;
const transports = new Map<string, WslExecTransport>();
const activeWslWatches = new Map<string, ActiveWslWatchEntry>();
const searchCoordinator = new WslSearchCoordinator({
  getManager: () => getWslFileBrowser(),
  logger: log,
});

function getOrCreateWslTransport(distro: string): WslExecTransport {
  const existing = transports.get(distro);
  if (existing) return existing;
  const created = createWslExecTransport(distro);
  transports.set(distro, created);
  return created;
}

export function getWslFileBrowser(): RemoteFileBrowserManager {
  if (manager) return manager;
  const discovery = getWslDiscoveryService();
  manager = new RemoteFileBrowserManager({
    logger: log,
    ensureHostReady: async (distro) => {
      await discovery.assertWsl2Distro(distro);
    },
    getHost: (distro) => getOrCreateWslTransport(distro),
    probe: async (distro) => {
      const readiness = await discovery.checkDistro(distro);
      const coldStart = readiness.ok && readiness.distro.state.toLowerCase() !== 'running';
      try {
        return await probeWslFileService(getOrCreateWslTransport(distro), { coldStart });
      } catch (err) {
        discovery.invalidateCache();
        throw err;
      }
    },
    install: async (distro) => {
      const bundlePath = resolveFileServiceBundlePath();
      log.info('installing wsl file-service bundle', { distro, bundlePath });
      const result = await installWslFileServiceBundle(getOrCreateWslTransport(distro), {
        bundlePath,
      });
      if (!result.ready) {
        discovery.invalidateCache();
      }
      return result;
    },
  });
  return manager;
}

export function getWslWatchRegistry(): RemoteWatchRegistry {
  if (!watchRegistry) {
    watchRegistry = new RemoteWatchRegistry(getWslFileBrowser());
  }
  return watchRegistry;
}

export async function disposeWslFileBrowser(): Promise<void> {
  for (const entry of activeWslWatches.values()) {
    entry.offClosed();
  }
  activeWslWatches.clear();
  searchCoordinator.dispose();
  watchRegistry = null;
  transports.clear();
  getWslDiscoveryService().invalidateCache();
  if (!manager) return;
  const current = manager;
  manager = null;
  await current.disposeAll();
}

export async function wslListDir(
  args: {
    remoteHostId?: string | null;
    workdir: string;
    relPath?: string;
    hideMetaFiles?: boolean;
    docMode?: boolean;
    includeIgnored?: boolean;
    showIgnoredDirs?: boolean;
  },
  fallback: () => Promise<DirEntry[]>,
): Promise<DirEntry[]> {
  const target = resolveWslFileTarget(args.workdir, { remoteHostId: args.remoteHostId });
  return runWithWslFallback(
    target,
    async (parsed) => {
      const { entries } = await getWslFileBrowser().request(parsed.distro, 'listDir', {
        workdir: parsed.posixPath,
        relPath: args.relPath ?? '',
        hideMetaFiles: args.hideMetaFiles ?? true,
        docMode: args.docMode,
        includeIgnored: args.includeIgnored,
        showIgnoredDirs: args.showIgnoredDirs === true,
      });
      return entries;
    },
    fallback,
    { op: 'listDir', logger: log },
  );
}

export async function wslListAllFiles(
  args: { remoteHostId?: string | null; workdir: string; cap?: number },
  fallback: () => Promise<ListAllFilesResult>,
): Promise<ListAllFilesResult> {
  const target = resolveWslFileTarget(args.workdir, { remoteHostId: args.remoteHostId });
  return runWithWslFallback(
    target,
    (parsed) =>
      getWslFileBrowser().request(parsed.distro, 'listAllFiles', {
        workdir: parsed.posixPath,
        cap: args.cap,
      }),
    fallback,
    { op: 'listAllFiles', logger: log },
  );
}

export async function wslReadFile(
  args: { remoteHostId?: string | null; workdir: string; relPath: string },
  fallback: () => Promise<FileReadResult>,
): Promise<FileReadResult> {
  const target = resolveWslFileTarget(args.workdir, { remoteHostId: args.remoteHostId });
  return runWithWslFallback(
    target,
    async (parsed) => {
      const result = await getWslFileBrowser().request(parsed.distro, 'readFile', {
        workdir: parsed.posixPath,
        relPath: args.relPath,
      });
      if (result.resolvedPath) {
        return {
          ...result,
          resolvedPath: translatePosixResolvedPathToUnc(parsed, result.resolvedPath),
        };
      }
      return result;
    },
    fallback,
    { op: 'readFile', logger: log },
  );
}

export async function wslStatEntry(
  args: { remoteHostId?: string | null; workdir: string; relPath: string },
  fallback: () => Promise<FileStat>,
): Promise<FileStat> {
  const target = resolveWslFileTarget(args.workdir, { remoteHostId: args.remoteHostId });
  return runWithWslFallback(
    target,
    (parsed) =>
      getWslFileBrowser().request(parsed.distro, 'stat', {
        workdir: parsed.posixPath,
        relPath: args.relPath,
      }),
    fallback,
    { op: 'stat', logger: log },
  );
}

export async function wslWriteFile(
  args: {
    remoteHostId?: string | null;
    workdir: string;
    relPath: string;
    content: string;
    expectedResolvedPath?: string;
  },
  fallback: () => Promise<{ size: number; mtimeMs: number; resolvedPath?: string }>,
): Promise<{ size: number; mtimeMs: number; resolvedPath?: string }> {
  const target = resolveWslFileTarget(args.workdir, { remoteHostId: args.remoteHostId });
  return runWithWslFallback(
    target,
    async (parsed, markDispatched) => {
      const result = await getWslFileBrowser().request(
        parsed.distro,
        'writeFile',
        {
          workdir: parsed.posixPath,
          relPath: args.relPath,
          content: args.content,
          expectedResolvedPath: translateOptionalExpectedPathToPosix(
            parsed,
            args.expectedResolvedPath,
          ),
        },
        { beforeSend: markDispatched },
      );
      if (result.resolvedPath) {
        return {
          ...result,
          resolvedPath: translatePosixResolvedPathToUnc(parsed, result.resolvedPath),
        };
      }
      return result;
    },
    fallback,
    { op: 'writeFile', mutating: true, logger: log },
  );
}

export async function wslCreateFile(
  args: { remoteHostId?: string | null; workdir: string; relPath: string },
  fallback: () => Promise<FileStat>,
): Promise<FileStat> {
  const target = resolveWslFileTarget(args.workdir, { remoteHostId: args.remoteHostId });
  return runWithWslFallback(
    target,
    (parsed, markDispatched) =>
      getWslFileBrowser().request(
        parsed.distro,
        'createFile',
        {
          workdir: parsed.posixPath,
          relPath: args.relPath,
        },
        { beforeSend: markDispatched },
      ),
    fallback,
    { op: 'createFile', mutating: true, logger: log },
  );
}

export async function wslCreateFolder(
  args: { remoteHostId?: string | null; workdir: string; relPath: string },
  fallback: () => Promise<FileStat>,
): Promise<FileStat> {
  const target = resolveWslFileTarget(args.workdir, { remoteHostId: args.remoteHostId });
  return runWithWslFallback(
    target,
    (parsed, markDispatched) =>
      getWslFileBrowser().request(
        parsed.distro,
        'createFolder',
        {
          workdir: parsed.posixPath,
          relPath: args.relPath,
        },
        { beforeSend: markDispatched },
      ),
    fallback,
    { op: 'createFolder', mutating: true, logger: log },
  );
}

export async function wslRenameEntry(
  args: { remoteHostId?: string | null; workdir: string; fromRel: string; toRel: string },
  fallback: () => Promise<FileStat>,
): Promise<FileStat> {
  const target = resolveWslFileTarget(args.workdir, { remoteHostId: args.remoteHostId });
  return runWithWslFallback(
    target,
    (parsed, markDispatched) =>
      getWslFileBrowser().request(
        parsed.distro,
        'renameEntry',
        {
          workdir: parsed.posixPath,
          fromRel: args.fromRel,
          toRel: args.toRel,
        },
        { beforeSend: markDispatched },
      ),
    fallback,
    { op: 'renameEntry', mutating: true, logger: log },
  );
}

export async function wslDeleteEntry(
  args: { remoteHostId?: string | null; workdir: string; relPath: string },
  fallback: () => Promise<void>,
): Promise<void> {
  const target = resolveWslFileTarget(args.workdir, { remoteHostId: args.remoteHostId });
  await runWithWslFallback(
    target,
    async (parsed, markDispatched) => {
      await getWslFileBrowser().request(
        parsed.distro,
        'deleteEntry',
        {
          workdir: parsed.posixPath,
          relPath: args.relPath,
        },
        { beforeSend: markDispatched },
      );
    },
    fallback,
    { op: 'deleteEntry', mutating: true, logger: log },
  );
}

export async function wslStartWatch(
  window: BrowserWindow,
  args: {
    remoteHostId?: string | null;
    workdir: string;
    hideMetaFiles?: boolean;
    showIgnoredDirs?: boolean;
  },
  onEvent: (event: FileTreeEvent) => void,
  fallback: () => Promise<void>,
): Promise<void> {
  const target = resolveWslFileTarget(args.workdir, { remoteHostId: args.remoteHostId });
  const watchKey = `${window.id}::${args.workdir}`;
  await runWithWslFallback(
    target,
    async (parsed) => {
      const previous = activeWslWatches.get(watchKey);
      if (previous) {
        previous.offClosed();
        activeWslWatches.delete(watchKey);
      }
      await getWslWatchRegistry().start(
        window,
        parsed.distro,
        parsed.posixPath,
        {
          hideMetaFiles: args.hideMetaFiles ?? true,
          showIgnoredDirs: args.showIgnoredDirs === true,
        },
        (fsEvent) => {
          onEvent({
            ...fsEvent,
            workdir: args.workdir,
          });
        },
      );
      const onClosed = () => {
        activeWslWatches.delete(watchKey);
      };
      window.once('closed', onClosed);
      activeWslWatches.set(watchKey, {
        distro: parsed.distro,
        posixPath: parsed.posixPath,
        offClosed: () => window.removeListener('closed', onClosed),
      });
    },
    fallback,
    { op: 'watchStart', logger: log },
  );
}

export async function wslStopWatch(
  windowId: number,
  args: { remoteHostId?: string | null; workdir: string },
  fallback: () => Promise<void>,
): Promise<void> {
  const watchKey = `${windowId}::${args.workdir}`;
  const active = activeWslWatches.get(watchKey);
  if (active) {
    active.offClosed();
    activeWslWatches.delete(watchKey);
    await getWslWatchRegistry().stop(windowId, active.distro, active.posixPath);
    return;
  }
  const target = resolveWslFileTarget(args.workdir, { remoteHostId: args.remoteHostId });
  if (target && watchRegistry) {
    await watchRegistry.stop(windowId, target.distro, target.posixPath);
  }
  await fallback();
}

export async function wslStartSearch(
  wc: WebContents,
  args: WslSearchStartArgs,
  onEvent: (event: SearchEvent) => void,
  fallback: () => Promise<WslStartSearchResult>,
  opts?: {
    readonly onCancelFallback?: (searchId: string) => void;
  },
): Promise<WslStartSearchResult> {
  return searchCoordinator.start(wc, args, onEvent, fallback, opts);
}

export async function wslCancelSearch(wc: WebContents, searchId: string): Promise<boolean> {
  return searchCoordinator.cancelSearch(wc, searchId);
}

export async function wslCancelSenderSearch(wc: WebContents): Promise<void> {
  return searchCoordinator.cancelSender(wc);
}
