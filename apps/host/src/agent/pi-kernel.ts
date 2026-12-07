import { randomUUID } from 'node:crypto';
import fsSync, { promises as fs } from 'node:fs';
import path from 'node:path';
import timers from 'node:timers/promises';
import { extractToolArchive, MAX_ARCHIVE_BYTES } from '../../../desktop/src/main/managed-tools/archive.js';
import { download, createDownloadProgressReporter } from '../../../desktop/src/main/downloader/service.js';
import { atomicWriteFileSync } from '../../../desktop/src/main/utils/atomicWriteFile.js';
import { withSecurityBoundaryLock } from '../../../desktop/src/main/device-link/crossProcessLock.js';
import { probeBinaryVersion } from '../../../desktop/src/main/agent-binaries/binary-version-probe.js';
import { publishRenameRetryDelay } from '../../../desktop/src/main/agent-binaries/pi-publish-rename.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { PiKernelError, VERSION } from '../../../desktop/src/main/agent-binaries/pi-kernel-selection.js';
import { PiKernelManagerCore, type PiKernelManagerDeps, type PiKernelRelease, type PiKernelStagedInstall } from '../../../desktop/src/main/agent-binaries/pi-kernel-manager-core.js';
import type { PiKernelSource, PiKernelState } from '../../../desktop/src/shared/piKernel.js';
import { readAuthEndpoints } from '../auth/endpoints.mjs';
import { resolveHostRegion } from '../profile-path.mjs';
import { hostOutbound } from '../outbound.mjs';
import type { DownloadProgress } from '../../../desktop/src/shared/downloadProgress.js';
import type { RemoteActionInvokeRequest, RemoteActionInvokeResponse, RemoteCollectionItem, RemoteLocalizedText, RemoteResource } from '@cindy/device-link';
import type { RemoteResourceHostContext, RemoteResourceProvider } from '../../../desktop/src/main/device-link/remoteResourceRegistry.js';
import { RemoteResourceRegistryError } from '../../../desktop/src/main/device-link/remoteResourceRegistry.js';

type HostRelease = PiKernelRelease & { sha256: string; url: string; format: 'tar.gz' | 'zip'; executable: string };
type HostPiKernelDeps = Omit<PiKernelManagerDeps, 'root' | 'activate'>;
const log = createLogger('host-pi-kernel');

/** Host uses the same Electron-free manager core as Desktop. */
export { PiKernelManagerCore as HostPiKernelManager };
type HostPiKernelManager = PiKernelManagerCore;

function defaultOfficialBaseUrl(): string {
  const override = process.env.XDT_CDN_BASE_URL?.trim();
  if (override) return override;
  try { return readAuthEndpoints(resolveHostRegion()).cdnBaseUrl ?? 'https://cdn.cindy.app/cindy'; }
  catch { return 'https://cdn.cindy.app/cindy'; }
}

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

async function fetchJson(url: string, signal: AbortSignal): Promise<unknown> { const response = await hostOutbound.outboundFetch(url, { signal, redirect: 'error', headers: { Accept: 'application/json' } }); if (!response.ok) throw new Error(`Pi release lookup failed (${response.status})`); return response.json(); }

/**
 * Download, unpack, probe and mark a release inside a staging directory beside the install root
 * (outside every scan of `<root>/<version>-*`), then hand back a synchronous `publish`. Nothing
 * here is visible to a selector: the manager runs its final admission, `publish` (one rename that
 * makes the verified directory appear whole) and the selection write in one synchronous step, and
 * `discard` removes whatever was not published.
 */
async function installHostPiBinaryRelease(
  root: string, release: HostRelease,
  { platform, probe }: { platform: NodeJS.Platform; probe: typeof probeBinaryVersion },
  signal: AbortSignal,
  onPhase?: (phase: 'download' | 'verify' | 'activate') => void,
  onDownloadProgress?: (progress: DownloadProgress) => void,
) {
  await fs.mkdir(root, { recursive: true });
  const stage = await fs.mkdtemp(path.join(path.dirname(root), '.pi-update-'));
  const destination = path.join(root, `${release.version}-${randomUUID()}`);
  let published = false;
  const discard = async () => {
    await fs.rm(stage, { recursive: true, force: true, maxRetries: platform === 'win32' ? 3 : 0 });
  };
  const rollBack = async (distribution: string) => {
    const marker = path.join(destination, '.verified');
    for (let attempt = 0; ; attempt += 1) {
      try {
        fsSync.rmSync(marker, { force: true });
        break;
      } catch (error) {
        try {
          fsSync.renameSync(destination, distribution);
          return;
        } catch {
          const delay = publishRenameRetryDelay(platform, attempt, error);
          if (delay === null) throw error;
          await timers.setTimeout(delay);
        }
      }
    }
    await fs.rm(destination, { recursive: true, force: true, maxRetries: platform === 'win32' ? 3 : 0 });
  };
  try {
    const archive = path.join(stage, `release.${release.format}`);
    const unpacked = path.join(stage, 'unpacked');
    await fs.mkdir(unpacked);
    onPhase?.('download');
    const progress = createDownloadProgressReporter({
      total: release.size ?? null,
      emit: value => onDownloadProgress?.(value),
    });
    const origin = new URL(release.url);
    const allowDownloadUrl = (value: string) => {
      try {
        const next = new URL(value);
        if (next.username || next.password || next.protocol !== 'https:') return false;
        if (origin.hostname === 'github.com') {
          return ['github.com', 'objects.githubusercontent.com', 'github-releases.githubusercontent.com', 'release-assets.githubusercontent.com'].includes(next.hostname);
        }
        return next.origin === origin.origin && next.pathname.startsWith(origin.pathname.slice(0, origin.pathname.lastIndexOf('/') + 1));
      } catch {
        return false;
      }
    };
    await download({
      url: release.url, targetPath: archive, sha256: release.sha256, expectedSize: release.size,
      maxBytes: MAX_ARCHIVE_BYTES, redirect: 'follow', isUrlAllowed: allowDownloadUrl, resume: false, signal,
      request: async (url, init) => ({ response: await hostOutbound.outboundFetch(url, { ...init, redirect: 'manual' }) }),
      ...progress.callbacks,
    });
    onPhase?.('verify');
    await extractToolArchive(archive, unpacked, release, signal);
    const nested = path.join(unpacked, 'pi', release.executable);
    const distribution = await fs.stat(nested).then(stat => stat.isFile()).catch(() => false)
      ? path.join(unpacked, 'pi') : unpacked;
    const binary = path.join(distribution, release.executable);
    if (platform !== 'win32') await fs.chmod(binary, 0o755);
    // Probe where it was unpacked: the version authority is the executable itself.
    if (await probe(binary, signal) !== release.version) throw new Error('Installed Pi version verification failed');
    // The marker travels with the directory, so the publish rename shows it verified or not at all.
    await fs.writeFile(path.join(distribution, '.verified'), release.sha256, { mode: 0o600 });
    signal.throwIfAborted();
    return {
      binaryPath: path.join(destination, release.executable),
      version: release.version,
      publish: async step => {
        for (let attempt = 0; ; attempt += 1) {
          try {
            // `step` is synchronous: the manager's admission, this rename and its selection write.
            step(() => { fsSync.renameSync(distribution, destination); published = true; });
            return;
          } catch (error) {
            if (published) {
              // The selection write failed after the rename: hide the directory again at once.
              await rollBack(distribution).catch(() => log.warn('Could not finish rolling back a Pi install'));
              throw error;
            }
            const delay = publishRenameRetryDelay(platform, attempt, error);
            if (delay === null) throw error;
            // The next attempt runs the whole step again, admission included.
            await timers.setTimeout(delay, undefined, { signal });
          }
        }
      },
      discard,
    } satisfies PiKernelStagedInstall;
  } catch (error) {
    await discard().catch(() => log.warn('Could not remove Pi install staging files'));
    throw error;
  }
}

export function createHostPiKernelManager(userDataDir: string, overrides?: Partial<HostPiKernelDeps> & { officialBaseUrl?: string; platform?: NodeJS.Platform }): HostPiKernelManager {
  const root = path.join(userDataDir, 'pi'); const base = overrides?.officialBaseUrl ?? defaultOfficialBaseUrl();
  const platform = overrides?.platform ?? process.platform;
  const probe = overrides?.probe ?? probeBinaryVersion;
  const deps: HostPiKernelDeps = {
    current: overrides?.current ?? (() => undefined), probe,
    lookup: overrides?.lookup ?? (async (source, signal) => source === 'upstream'
      ? parseUpstreamRelease(await fetchJson('https://api.github.com/repos/earendil-works/pi/releases/latest', signal))
      : parseOfficialRelease(await fetchJson(`${base.replace(/\/$/, '')}/manifest-${process.platform}-${process.arch}.json`, signal), base)),
    install: overrides?.install ?? ((root, release, signal, onPhase, onDownloadProgress) => installHostPiBinaryRelease(root, release as HostRelease, { platform, probe }, signal, onPhase, onDownloadProgress as (progress: DownloadProgress) => void)),
    writeSelection: overrides?.writeSelection ?? atomicWriteFileSync,
    beforePublish: overrides?.beforePublish,
    lock: overrides?.lock ?? (async operation => { await fs.mkdir(root, { recursive: true }); return withSecurityBoundaryLock(path.join(root, 'install.lock'), { label: 'pi-kernel-install', waitMs: 0 }, async status => { if (!status.held) throw new PiKernelError('busy'); return operation(); }); }),
  };
  return new PiKernelManagerCore({ root, ...deps });
}

type Copy = {
  en: string;
  'zh-CN': string;
  'zh-TW': string;
  ja: string;
  ko: string;
  es: string;
  fr: string;
  de: string;
  'pt-PT': string;
  'pt-BR': string;
  'zh-Hant-x-lzh': string;
  'zh-Hans-x-lzh': string;
};

function localized(copy: Copy, vars: Record<string, string | number> = {}): RemoteLocalizedText {
  const fill = (template: string) => template.replace(/\{(\w+)\}/g, (match, key: string) => key in vars ? String(vars[key]) : match);
  const { en, ...translations } = copy;
  return { fallback: fill(en), translations: Object.fromEntries(Object.entries(translations).map(([locale, value]) => [locale, fill(value)])) };
}

const COPY = {
  collection: { en: 'Pi version management', 'zh-CN': 'Pi 版本管理', 'zh-TW': 'Pi 版本管理', ja: 'Pi バージョン管理', ko: 'Pi 버전 관리', es: 'Gestión de versiones de Pi', fr: 'Gestion des versions de Pi', de: 'Pi-Versionsverwaltung', 'pt-PT': 'Gestão de versões do Pi', 'pt-BR': 'Gerenciamento de versões do Pi', 'zh-Hant-x-lzh': 'Pi 版本管理', 'zh-Hans-x-lzh': 'Pi 版本管理' },
  item: { en: 'Pi version', 'zh-CN': 'Pi 版本', 'zh-TW': 'Pi 版本', ja: 'Pi バージョン', ko: 'Pi 버전', es: 'Versión de Pi', fr: 'Version de Pi', de: 'Pi-Version', 'pt-PT': 'Versão do Pi', 'pt-BR': 'Versão do Pi', 'zh-Hant-x-lzh': 'Pi 版本', 'zh-Hans-x-lzh': 'Pi 版本' },
  current: { en: 'Current version: {version}', 'zh-CN': '当前版本：{version}', 'zh-TW': '目前版本：{version}', ja: '現在のバージョン：{version}', ko: '현재 버전: {version}', es: 'Versión actual: {version}', fr: 'Version actuelle : {version}', de: 'Aktuelle Version: {version}', 'pt-PT': 'Versão atual: {version}', 'pt-BR': 'Versão atual: {version}', 'zh-Hant-x-lzh': '今版本：{version}', 'zh-Hans-x-lzh': '当前版本：{version}' },
  notInstalled: { en: 'Not installed', 'zh-CN': '未安装', 'zh-TW': '未安裝', ja: '未インストール', ko: '설치되지 않음', es: 'No instalada', fr: 'Non installée', de: 'Nicht installiert', 'pt-PT': 'Não instalado', 'pt-BR': 'Não instalado', 'zh-Hant-x-lzh': '未安裝', 'zh-Hans-x-lzh': '未安装' },
  invalid: { en: 'Selected version unavailable. Install a version to recover.', 'zh-CN': '选定的 Pi 版本不可用，请安装一个版本来恢复。', 'zh-TW': '選定的 Pi 版本不可用，請安裝一個版本來恢復。', ja: '選択したバージョンを利用できません。復旧するにはバージョンをインストールしてください。', ko: '선택한 버전을 사용할 수 없습니다. 복구하려면 버전을 설치하세요.', es: 'La versión seleccionada no está disponible. Instala una versión para recuperarla.', fr: 'La version sélectionnée est indisponible. Installez une version pour récupérer.', de: 'Die ausgewählte Version ist nicht verfügbar. Installieren Sie eine Version zur Wiederherstellung.', 'pt-PT': 'A versão selecionada não está disponível. Instale uma versão para recuperar.', 'pt-BR': 'A versão selecionada não está disponível. Instale uma versão para recuperar.', 'zh-Hant-x-lzh': '所選 Pi 版本不可用，請安裝一版以復原。', 'zh-Hans-x-lzh': '所选 Pi 版本不可用，请安装一版以恢复。' },
  installedRestart: {
    en: 'Installed. Restart the Cindy background service to apply.',
    'zh-CN': '已安装，重启 Cindy 后台服务后生效',
    'zh-TW': '已安裝，重新啟動 Cindy 後台服務後生效',
    ja: 'インストール済み。Cindy バックグラウンドサービスを再起動すると適用されます',
    ko: '설치됨. Cindy 백그라운드 서비스를 다시 시작하면 적용됩니다',
    es: 'Instalada. Reinicia el servicio en segundo plano de Cindy para aplicarla.',
    fr: 'Installée. Redémarrez le service d’arrière-plan Cindy pour l’appliquer.',
    de: 'Installiert. Starten Sie den Cindy-Hintergrunddienst neu, um die Version zu verwenden.',
    'pt-PT': 'Instalado. Reinicia o serviço em segundo plano da Cindy para aplicar.',
    'pt-BR': 'Instalado. Reinicie o serviço em segundo plano da Cindy para aplicar.',
    'zh-Hant-x-lzh': '已安裝，重啟 Cindy 後臺服務後生效',
    'zh-Hans-x-lzh': '已安装，重启 Cindy 后台服务后生效',
  },
  busy: { en: 'Working', 'zh-CN': '正在处理', 'zh-TW': '正在處理', ja: '処理中', ko: '처리 중', es: 'Procesando', fr: 'Traitement en cours', de: 'Wird verarbeitet', 'pt-PT': 'A processar', 'pt-BR': 'Processando', 'zh-Hant-x-lzh': '方處理', 'zh-Hans-x-lzh': '正在处理' },
  available: { en: 'Available', 'zh-CN': '可用', 'zh-TW': '可用', ja: '利用可能', ko: '사용 가능', es: 'Disponible', fr: 'Disponible', de: 'Verfügbar', 'pt-PT': 'Disponível', 'pt-BR': 'Disponível', 'zh-Hant-x-lzh': '可用', 'zh-Hans-x-lzh': '可用' },
  check: { en: 'Check for updates', 'zh-CN': '检查更新', 'zh-TW': '檢查更新', ja: '更新を確認', ko: '업데이트 확인', es: 'Buscar actualizaciones', fr: 'Rechercher des mises à jour', de: 'Nach Updates suchen', 'pt-PT': 'Procurar atualizações', 'pt-BR': 'Verificar atualizações', 'zh-Hant-x-lzh': '查更新', 'zh-Hans-x-lzh': '查更新' },
  install: { en: 'Install or switch', 'zh-CN': '安装或切换', 'zh-TW': '安裝或切換', ja: 'インストールまたは切り替え', ko: '설치 또는 전환', es: 'Instalar o cambiar', fr: 'Installer ou changer', de: 'Installieren oder wechseln', 'pt-PT': 'Instalar ou mudar', 'pt-BR': 'Instalar ou trocar', 'zh-Hant-x-lzh': '安裝或切換', 'zh-Hans-x-lzh': '安装或切换' },
  source: { en: 'Source', 'zh-CN': '来源', 'zh-TW': '來源', ja: 'ソース', ko: '소스', es: 'Origen', fr: 'Source', de: 'Quelle', 'pt-PT': 'Origem', 'pt-BR': 'Origem', 'zh-Hant-x-lzh': '來源', 'zh-Hans-x-lzh': '来源' },
  version: { en: 'Version', 'zh-CN': '版本', 'zh-TW': '版本', ja: 'バージョン', ko: '버전', es: 'Versión', fr: 'Version', de: 'Version', 'pt-PT': 'Versão', 'pt-BR': 'Versão', 'zh-Hant-x-lzh': '版本', 'zh-Hans-x-lzh': '版本' },
  official: { en: 'Cindy official', 'zh-CN': 'Cindy 官方', 'zh-TW': 'Cindy 官方', ja: 'Cindy 公式', ko: 'Cindy 공식', es: 'Oficial de Cindy', fr: 'Officiel Cindy', de: 'Cindy offiziell', 'pt-PT': 'Oficial da Cindy', 'pt-BR': 'Oficial da Cindy', 'zh-Hant-x-lzh': 'Cindy 官方', 'zh-Hans-x-lzh': 'Cindy 官方' },
  upstream: { en: 'Pi upstream', 'zh-CN': 'Pi 上游', 'zh-TW': 'Pi 上游', ja: 'Pi upstream', ko: 'Pi 업스트림', es: 'Upstream de Pi', fr: 'Upstream de Pi', de: 'Pi-Upstream', 'pt-PT': 'Upstream do Pi', 'pt-BR': 'Upstream do Pi', 'zh-Hant-x-lzh': 'Pi 上游', 'zh-Hans-x-lzh': 'Pi 上游' },
  status: { en: 'Pi version status', 'zh-CN': 'Pi 版本状态', 'zh-TW': 'Pi 版本狀態', ja: 'Pi バージョンの状態', ko: 'Pi 버전 상태', es: 'Estado de la versión de Pi', fr: 'État de la version de Pi', de: 'Pi-Versionsstatus', 'pt-PT': 'Estado da versão do Pi', 'pt-BR': 'Status da versão do Pi', 'zh-Hant-x-lzh': 'Pi 版本狀態', 'zh-Hans-x-lzh': 'Pi 版本状态' },
  manage: {
    en: 'Check and install a Pi version on the remote computer.',
    'zh-CN': '在远程电脑上检查并安装 Pi 版本。',
    'zh-TW': '在遠端電腦上檢查並安裝 Pi 版本。',
    ja: 'リモートのコンピューターで Pi のバージョンを確認してインストールします。',
    ko: '원격 컴퓨터에서 Pi 버전을 확인하고 설치합니다.',
    es: 'Comprueba e instala una versión de Pi en el ordenador remoto.',
    fr: 'Vérifiez et installez une version de Pi sur l’ordinateur distant.',
    de: 'Pi-Versionen auf dem entfernten Computer prüfen und installieren.',
    'pt-PT': 'Verifica e instala uma versão do Pi no computador remoto.',
    'pt-BR': 'Verifique e instale uma versão do Pi no computador remoto.',
    'zh-Hant-x-lzh': '於遠端電腦查驗並安裝 Pi 版本。',
    'zh-Hans-x-lzh': '于远端电脑查验并安装 Pi 版本。',
  },
} satisfies Record<string, Copy>;

function item(state: PiKernelState): RemoteCollectionItem {
  const current = state.currentVersion; const busy = state.operation !== null;
  return { ref: { collectionId: 'pi-kernel', kind: 'pi-kernel', id: 'host' }, display: { title: localized(COPY.item), subtitle: current ? localized(COPY.current, { version: current }) : localized(COPY.notInstalled), status: { label: localized(state.error ? COPY.invalid : state.restartRequired ? COPY.installedRestart : busy ? COPY.busy : COPY.available), tone: state.error ? 'critical' : state.restartRequired ? 'warning' : busy ? 'warning' : 'positive' } }, links: [], actions: [
    { id: 'check', label: localized(COPY.check), disabled: busy },
    { id: 'install', label: localized(COPY.install), disabled: busy, fields: [{ id: 'source', label: localized(COPY.source), kind: 'select', required: true, options: [{ value: 'official', label: localized(COPY.official) }, { value: 'upstream', label: localized(COPY.upstream) }] }, { id: 'version', label: localized(COPY.version), kind: 'text', required: true }] },
  ], revision: JSON.stringify([current, state.restartRequired, state.operation?.phase ?? null]) };
}

export function createHostPiKernelProvider(options: { manager: Pick<HostPiKernelManager, 'state' | 'check' | 'install'>; assertRead?: () => void; assertWrite?: () => void }): RemoteResourceProvider {
  const read = async () => { options.assertRead?.(); return options.manager.state(); };
  const resource = async (): Promise<RemoteResource> => { const state = await read(); const base = item(state); return { ...base, blocks: [{ id: 'state', primitive: 'status', title: localized(COPY.status), fallbackMarkdown: state.error ? COPY.invalid.en : `${state.currentVersion ? `Current version: ${state.currentVersion}` : 'Not installed'}\n\n${state.restartRequired ? 'Restart the Cindy background service to apply.' : COPY.manage.en}`, data: { state } }] }; };
  return { collection: { id: 'pi-kernel', resourceKind: 'pi-kernel', title: localized(COPY.collection), placement: 'home-scope', icon: { name: 'settings', fallbackText: 'Pi' } }, list: async () => { const state = await read(); return { collectionId: 'pi-kernel', revision: item(state).revision, items: [item(state)] }; }, get: async () => resource(), invoke: async (context: RemoteResourceHostContext, request: RemoteActionInvokeRequest): Promise<RemoteActionInvokeResponse> => {
    options.assertWrite?.();
    if (request.actionId === 'check') { await options.manager.check(); return { effects: [{ kind: 'refresh-resource', ref: { collectionId: 'pi-kernel', kind: 'pi-kernel', id: 'host' } }] }; }
    if (request.actionId !== 'install') throw new RemoteResourceRegistryError('NOT_FOUND', 'Pi action is unavailable');
    const input = request.input ?? {}; const source = input.source; const version = input.version;
    if ((source !== 'official' && source !== 'upstream') || typeof version !== 'string' || !VERSION.test(version)) throw new RemoteResourceRegistryError('INVALID_PARAMS', 'source and version are required');
    await options.manager.install({ source, version }, () => { options.assertWrite?.(); context.assertWrite?.(); }); return { effects: [{ kind: 'refresh-resource', ref: { collectionId: 'pi-kernel', kind: 'pi-kernel', id: 'host' } }] };
  } };
}
