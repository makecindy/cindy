import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { extractToolArchive, MAX_ARCHIVE_BYTES } from '../../../desktop/src/main/managed-tools/archive.js';
import { download, createDownloadProgressReporter } from '../../../desktop/src/main/downloader/service.js';
import { atomicWriteFileSync } from '../../../desktop/src/main/utils/atomicWriteFile.js';
import { withSecurityBoundaryLock } from '../../../desktop/src/main/device-link/crossProcessLock.js';
import { probeBinaryVersion } from '../../../desktop/src/main/agent-binaries/binary-version-probe.js';
import { PiKernelError, VERSION } from '../../../desktop/src/main/agent-binaries/pi-kernel-selection.js';
import { PiKernelManagerCore, type PiKernelManagerDeps, type PiKernelRelease } from '../../../desktop/src/main/agent-binaries/pi-kernel-manager-core.js';
import type { PiKernelSource, PiKernelState } from '../../../desktop/src/shared/piKernel.js';
import type { DownloadProgress } from '../../../desktop/src/shared/downloadProgress.js';
import type { RemoteActionInvokeRequest, RemoteActionInvokeResponse, RemoteCollectionItem, RemoteResource } from '@cindy/device-link';
import type { RemoteResourceHostContext, RemoteResourceProvider } from '../../../desktop/src/main/device-link/remoteResourceRegistry.js';
import { RemoteResourceRegistryError } from '../../../desktop/src/main/device-link/remoteResourceRegistry.js';

type HostRelease = PiKernelRelease & { sha256: string; url: string; format: 'tar.gz' | 'zip'; executable: string };
type HostPiKernelDeps = Omit<PiKernelManagerDeps, 'root' | 'activate'>;

/** Host uses the same Electron-free manager core as Desktop. */
export { PiKernelManagerCore as HostPiKernelManager };
type HostPiKernelManager = PiKernelManagerCore;

function parseUpstreamRelease(value: unknown): HostRelease {
  const release = value as { draft?: unknown; prerelease?: unknown; tag_name?: unknown; published_at?: unknown; assets?: Array<{ name?: unknown; digest?: unknown; browser_download_url?: unknown; size?: unknown }> } | null;
  if (!release || release.draft === true || release.prerelease === true || typeof release.tag_name !== 'string' || !/^v\d+\.\d+\.\d+$/.test(release.tag_name)) throw new Error('Invalid Pi release version');
  const format = process.platform === 'win32' ? 'zip' : 'tar.gz';
  const arch = process.arch; const names = process.platform === 'win32' ? [`pi-windows-${arch}.${format}`, `pi-win32-${arch}.${format}`] : [`pi-${process.platform}-${arch}.${format}`];
  const name = names.find(candidate => release.assets?.some(asset => asset?.name === candidate)) ?? names[0];
  const asset = release.assets?.find(candidate => candidate?.name === name);
  if (!asset || asset.browser_download_url !== `https://github.com/earendil-works/pi/releases/download/${release.tag_name}/${name}` || typeof asset.digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(asset.digest)) throw new Error('Pi release has no verified asset for this platform');
  return { version: release.tag_name.slice(1), url: asset.browser_download_url, sha256: asset.digest.slice(7), format, executable: process.platform === 'win32' ? 'pi.exe' : 'pi', size: typeof asset.size === 'number' ? asset.size : undefined, publishedAt: typeof release.published_at === 'string' ? release.published_at : undefined, releaseUrl: `https://github.com/earendil-works/pi/releases/tag/${release.tag_name}` };
}

function parseOfficialRelease(value: unknown, base: string): HostRelease {
  const asset = (value as { pi?: Record<string, unknown> } | null)?.pi;
  if (!asset || typeof asset.version !== 'string' || !VERSION.test(asset.version) || typeof asset.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(asset.sha256) || typeof asset.file !== 'string' || !/^[a-zA-Z0-9._/-]+\.tar\.gz$/.test(asset.file) || asset.file.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('Invalid official Pi release');
  const root = new URL(base.endsWith('/') ? base : `${base}/`); const url = new URL(asset.file, root);
  if (url.origin !== root.origin || !url.pathname.startsWith(root.pathname) || url.username || url.password) throw new Error('Invalid official Pi asset URL');
  return { version: asset.version, url: url.href, sha256: asset.sha256, format: 'tar.gz', executable: process.platform === 'win32' ? 'pi.exe' : 'pi', size: typeof asset.size === 'number' ? asset.size : undefined };
}

async function fetchJson(url: string, signal: AbortSignal): Promise<unknown> { const response = await fetch(url, { signal, redirect: 'error', headers: { Accept: 'application/json' } }); if (!response.ok) throw new Error(`Pi release lookup failed (${response.status})`); return response.json(); }

async function installHostPiBinaryRelease(root: string, release: HostRelease, signal: AbortSignal, onPhase?: (phase: 'download' | 'verify' | 'activate') => void, onDownloadProgress?: (progress: DownloadProgress) => void) {
  await fs.mkdir(root, { recursive: true }); const stage = await fs.mkdtemp(path.join(path.dirname(root), '.pi-update-')); const destination = path.join(root, `${release.version}-${randomUUID()}`); let published = false;
  try { const archive = path.join(stage, `release.${release.format}`); const unpacked = path.join(stage, 'unpacked'); await fs.mkdir(unpacked); onPhase?.('download'); const progress = createDownloadProgressReporter({ total: release.size ?? null, emit: value => onDownloadProgress?.(value) }); const origin = new URL(release.url); const allowDownloadUrl = (value: string) => { try { const next = new URL(value); if (next.username || next.password || !['http:', 'https:'].includes(next.protocol)) return false; if (origin.hostname === 'github.com') return ['github.com', 'objects.githubusercontent.com', 'github-releases.githubusercontent.com'].includes(next.hostname); return next.origin === origin.origin && next.pathname.startsWith(origin.pathname.slice(0, origin.pathname.lastIndexOf('/') + 1)); } catch { return false; } }; await download({ url: release.url, targetPath: archive, sha256: release.sha256, expectedSize: release.size, maxBytes: MAX_ARCHIVE_BYTES, redirect: 'follow', isUrlAllowed: allowDownloadUrl, resume: false, signal, request: async (url, init) => ({ response: await fetch(url, { ...init, redirect: 'manual' }) }), ...progress.callbacks }); onPhase?.('verify'); await extractToolArchive(archive, unpacked, release, signal); const nested = path.join(unpacked, 'pi', release.executable); const distribution = await fs.stat(nested).then(stat => stat.isFile()).catch(() => false) ? path.join(unpacked, 'pi') : unpacked; const binary = path.join(distribution, release.executable); if (process.platform !== 'win32') await fs.chmod(binary, 0o755); await fs.rename(distribution, destination); const finalBinary = path.join(destination, release.executable); if (await probeBinaryVersion(finalBinary, signal) !== release.version) throw new Error('Installed Pi version verification failed'); await fs.writeFile(path.join(destination, '.verified'), release.sha256, { mode: 0o600 }); published = true; onPhase?.('activate'); return { binaryPath: finalBinary, version: release.version }; }
  finally { await fs.rm(stage, { recursive: true, force: true }); if (!published) await fs.rm(destination, { recursive: true, force: true }); }
}

export function createHostPiKernelManager(userDataDir: string, overrides?: Partial<HostPiKernelDeps> & { officialBaseUrl?: string }): HostPiKernelManager {
  const root = path.join(userDataDir, 'pi'); const base = overrides?.officialBaseUrl ?? process.env.XDT_CDN_BASE_URL ?? 'https://cdn.cindy.app/cindy';
  const deps: HostPiKernelDeps = {
    current: overrides?.current ?? (() => undefined), probe: overrides?.probe ?? probeBinaryVersion,
    lookup: overrides?.lookup ?? (async (source, signal) => source === 'upstream'
      ? parseUpstreamRelease(await fetchJson('https://api.github.com/repos/earendil-works/pi/releases/latest', signal))
      : parseOfficialRelease(await fetchJson(`${base.replace(/\/$/, '')}/manifest-${process.platform}-${process.arch}.json`, signal), base)),
    install: overrides?.install ?? ((root, release, signal, onPhase, onDownloadProgress) => installHostPiBinaryRelease(root, release as HostRelease, signal, onPhase, onDownloadProgress as (progress: DownloadProgress) => void)),
    writeSelection: overrides?.writeSelection ?? atomicWriteFileSync,
    lock: overrides?.lock ?? (async operation => withSecurityBoundaryLock(path.join(root, 'install.lock'), { label: 'pi-kernel-install', waitMs: 0 }, async status => { if (!status.held) throw new PiKernelError('busy'); return operation(); })),
  };
  return new PiKernelManagerCore({ root, ...deps });
}

function text(fallback: string) { return { fallback }; }
function item(state: PiKernelState): RemoteCollectionItem {
  const current = state.currentVersion ?? '未安装'; const busy = state.operation !== null;
  return { ref: { collectionId: 'pi-kernel', kind: 'pi-kernel', id: 'host' }, display: { title: text('Pi 版本'), subtitle: text(current), status: { label: text(state.restartRequired ? '已安装，重启 Host 后生效' : busy ? '正在处理' : '可用'), tone: state.restartRequired ? 'warning' : busy ? 'warning' : 'positive' } }, links: [], actions: [
    { id: 'check', label: text('检查更新'), disabled: busy },
    { id: 'install', label: text('安装或切换'), disabled: busy, fields: [{ id: 'source', label: text('来源'), kind: 'select', required: true, options: [{ value: 'official', label: text('Cindy 官方') }, { value: 'upstream', label: text('Pi 上游') }] }, { id: 'version', label: text('版本'), kind: 'text', required: true }] },
  ], revision: JSON.stringify([current, state.restartRequired, state.operation?.phase ?? null]) };
}

export function createHostPiKernelProvider(options: { manager: Pick<HostPiKernelManager, 'state' | 'check' | 'install'>; assertRead?: () => void; assertWrite?: () => void }): RemoteResourceProvider {
  const read = async () => { options.assertRead?.(); return options.manager.state(); };
  const resource = async (): Promise<RemoteResource> => { const state = await read(); const base = item(state); return { ...base, blocks: [{ id: 'state', primitive: 'status', title: text('Pi 版本状态'), fallbackMarkdown: `当前版本：${state.currentVersion ?? '未安装'}\n\n${state.restartRequired ? '重启 Host 后生效。' : '可从远程入口检查并安装。'}`, data: { state } }] }; };
  return { collection: { id: 'pi-kernel', resourceKind: 'pi-kernel', title: text('Pi 版本管理'), placement: 'home-scope', icon: { name: 'settings', fallbackText: 'Pi' } }, list: async () => { const state = await read(); return { collectionId: 'pi-kernel', revision: item(state).revision, items: [item(state)] }; }, get: async () => resource(), invoke: async (_context: RemoteResourceHostContext, request: RemoteActionInvokeRequest): Promise<RemoteActionInvokeResponse> => {
    options.assertWrite?.();
    if (request.actionId === 'check') { await options.manager.check(); return { effects: [{ kind: 'refresh-resource', ref: { collectionId: 'pi-kernel', kind: 'pi-kernel', id: 'host' } }] }; }
    if (request.actionId !== 'install') throw new RemoteResourceRegistryError('NOT_FOUND', 'Pi action is unavailable');
    const input = request.input ?? {}; const source = input.source; const version = input.version;
    if ((source !== 'official' && source !== 'upstream') || typeof version !== 'string' || !VERSION.test(version)) throw new RemoteResourceRegistryError('INVALID_PARAMS', 'source and version are required');
    await options.manager.install({ source, version }); return { effects: [{ kind: 'refresh-resource', ref: { collectionId: 'pi-kernel', kind: 'pi-kernel', id: 'host' } }] };
  } };
}
