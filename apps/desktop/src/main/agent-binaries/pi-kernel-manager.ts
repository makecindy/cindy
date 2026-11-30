import { promises as fs } from 'node:fs';
import path from 'node:path';
import { net } from 'electron';
import type { PiKernelSource } from '../../shared/piKernel.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';
import { withSecurityBoundaryLock } from '../device-link/crossProcessLock.js';
import { getBaseUrl, getPlatformKey } from '../manifestService.js';
import { probeBinaryVersion, isBinaryVersionNotOlder } from './binary-version-probe.js';
import { installPiBinaryRelease, parsePiRelease, piBinaryUpdateDefaults, piBinaryUpdateError, type PiBinaryRelease } from './pi-self-update.js';
import { PiKernelError, resolveSelectedPiBinary, VERSION } from './pi-kernel-selection.js';
import { PiKernelManagerCore, type PiKernelRelease as PiKernelReleaseCore } from './pi-kernel-manager-core.js';

// Moved to pi-kernel-selection.ts (no Electron); the Settings, IPC and MCP callers import it from here.
export { PiKernelError };

interface Release extends PiBinaryRelease { size?: number; publishedAt?: string; releaseUrl?: string }

export function parseOfficialPiRelease(value: unknown, base: string, platform = process.platform): Release {
  const asset = (value as { pi?: Record<string, unknown> } | null)?.pi;
  if (!asset || typeof asset.version !== 'string' || !VERSION.test(asset.version)
    || typeof asset.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(asset.sha256)
    || typeof asset.file !== 'string' || !/^[a-zA-Z0-9._/-]+\.tar\.gz$/.test(asset.file)
    || asset.file.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error('Invalid official Pi release');
  }
  const root = new URL(base.endsWith('/') ? base : `${base}/`);
  const url = new URL(asset.file, root);
  if (url.origin !== root.origin || !url.pathname.startsWith(root.pathname) || url.username || url.password) {
    throw new Error('Invalid official Pi asset URL');
  }
  return { version: asset.version, url: url.href, sha256: asset.sha256, format: 'tar.gz',
    executable: platform === 'win32' ? 'pi.exe' : 'pi',
    ...(typeof asset.size === 'number' && Number.isFinite(asset.size) && asset.size > 0 ? { size: asset.size } : {}) };
}

async function lookupRelease(source: PiKernelSource, signal: AbortSignal): Promise<Release> {
  if (source === 'upstream') {
    const data = await piBinaryUpdateDefaults.fetchRelease(signal);
    let release: PiBinaryRelease;
    try { release = parsePiRelease(data, process.platform, process.arch); }
    catch (error) { throw piBinaryUpdateError(error, 'asset-validation'); }
    const raw = data as { published_at?: unknown; assets?: Array<{ browser_download_url?: string; size?: number }> };
    return { ...release, size: raw.assets?.find(a => a?.browser_download_url === release.url)?.size,
      ...(typeof raw.published_at === 'string' && Number.isFinite(Date.parse(raw.published_at)) ? { publishedAt: raw.published_at } : {}),
      releaseUrl: `https://github.com/earendil-works/pi/releases/tag/v${release.version}` };
  }
  // Explicit recovery always uses release, never the user's app beta/canary channel.
  const base = getBaseUrl();
  const response = await net.fetch(`${base}/manifest-${getPlatformKey()}.json?t=${Date.now()}`, { signal });
  if (!response.ok) throw new Error('Official Pi release unavailable');
  const data: unknown = await response.json();
  try { return parseOfficialPiRelease(data, base); }
  catch (error) { throw piBinaryUpdateError(error, 'asset-validation'); }
}
async function lookup(source: PiKernelSource, signal: AbortSignal): Promise<Release> {
  try { return await lookupRelease(source, signal); }
  catch (error) { throw piBinaryUpdateError(error, 'release-lookup'); }
}

export interface PiKernelManagerDeps {
  root: string;
  current: () => string | undefined;
  activate: (binary: string) => void;
  lookup: typeof lookup;
  probe: typeof probeBinaryVersion;
  install: typeof installPiBinaryRelease;
  writeSelection: typeof atomicWriteFileSync;
  lock: <T>(operation: () => Promise<T>) => Promise<T>;
}

/** Desktop compatibility wrapper over the Electron-free manager core. */
export class PiKernelManager extends PiKernelManagerCore {
  constructor(private readonly desktopDeps: PiKernelManagerDeps) {
    super({
      root: desktopDeps.root,
      current: desktopDeps.current,
      activate: desktopDeps.activate,
      lookup: async (source, signal) => desktopDeps.lookup(source, signal) as Promise<PiKernelReleaseCore>,
      probe: desktopDeps.probe,
      install: (root, release, signal, onPhase, onDownloadProgress) => desktopDeps.install(
        root, release as PiBinaryRelease, undefined, process.platform, signal, onPhase,
        onDownloadProgress as Parameters<typeof installPiBinaryRelease>[6],
      ),
      writeSelection: (file, data) => {
        try { desktopDeps.writeSelection(file, data); }
        catch (error) { throw piBinaryUpdateError(error, 'publish'); }
      },
      lock: operation => desktopDeps.lock(operation),
      restartRequired: current => !current,
      beforeInstall: async (request, release, signal) => {
        if (!('force' in request) || request.force) return null;
        const selected = await resolveSelectedPiBinary(desktopDeps.root,
          (binary, probeSignal) => desktopDeps.probe(binary, probeSignal), signal).catch(() => null);
        const binary = selected ?? desktopDeps.current();
        const current = binary ? await desktopDeps.probe(binary, signal) : null;
        if (current && isBinaryVersionNotOlder(current, release.version) && (selected || current !== release.version)) {
          return { binaryPath: binary!, version: current };
        }
        return null;
      },
    });
  }

  override hasSelection(): boolean {
    return readAtomicFileSync(path.join(this.desktopDeps.root, 'selected.json')) !== null;
  }
}

export function createPiKernelManager(root: string, current: () => string | undefined, activate: (binary: string) => void): PiKernelManager {
  return new PiKernelManager({ root, current, activate, lookup, probe: probeBinaryVersion,
    install: installPiBinaryRelease, writeSelection: atomicWriteFileSync,
    lock: async operation => {
      await fs.mkdir(root, { recursive: true });
      return withSecurityBoundaryLock(path.join(root, 'install.lock'), { label: 'pi-kernel-install', waitMs: 0 }, async status => {
        if (!status.held) throw new PiKernelError('busy');
        return operation();
      });
    },
  });
}
