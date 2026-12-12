import { validLlamaCppFile, type LlamaCppFile } from '../../shared/llamaCpp.js';

const GITHUB_HOSTS = new Set([
  'github.com',
  'release-assets.githubusercontent.com',
  'objects.githubusercontent.com',
]);
const HF_HOSTS = new Set([
  'huggingface.co',
  'cdn-lfs.huggingface.co',
  'cdn-lfs-us-1.huggingface.co',
  'cdn-lfs-eu-1.huggingface.co',
  'cas-bridge.xethub.hf.co',
  'us.aws.cdn.hf.co',
  'eu.aws.cdn.hf.co',
]);

export interface DownloadAsset {
  url: string;
  sha256: string;
  size: number;
}
export interface LlamaCppCompanionAsset extends DownloadAsset {
  name: string;
}
export interface CudaVersion {
  major: number;
  minor: number;
}
export interface LlamaCppAcceleration {
  cuda?: CudaVersion | null;
  vulkan?: boolean;
}
export type LlamaCppBackend = 'cpu' | 'cuda' | 'vulkan';
export interface LlamaCppRelease extends DownloadAsset {
  version: string;
  name: string;
  backend?: LlamaCppBackend;
  companions?: LlamaCppCompanionAsset[];
}
export function llamaCppPlatform(platform: NodeJS.Platform, arch: string): string | null {
  if (!['arm64', 'x64'].includes(arch)) return null;
  if (platform === 'darwin') return `macos-${arch}.tar.gz`;
  if (platform === 'win32') return `win-cpu-${arch}.zip`;
  if (platform === 'linux') return `ubuntu-${arch}.tar.gz`;
  return null;
}

export function isCompatibleCudaVersion(driver: CudaVersion, build: CudaVersion): boolean {
  if (
    !Number.isInteger(driver.major) ||
    !Number.isInteger(driver.minor) ||
    !Number.isInteger(build.major) ||
    !Number.isInteger(build.minor) ||
    driver.major <= 0 ||
    driver.minor < 0 ||
    build.major <= 0 ||
    build.minor < 0
  )
    return false;
  if (driver.major > build.major) return true;
  if (driver.major < build.major) return false;
  return driver.major >= 11 || driver.minor >= build.minor;
}

export function allowedDownloadUrl(value: string, source: 'github' | 'hf'): boolean {
  try {
    const u = new URL(value);
    if (u.protocol !== 'https:' || u.username || u.password || u.port) return false;
    if (!(source === 'github' ? GITHUB_HOSTS : HF_HOSTS).has(u.hostname)) return false;
    return (
      source !== 'github' ||
      u.hostname !== 'github.com' ||
      (!u.pathname.includes('..') &&
        /^\/ggml-org\/llama\.cpp\/releases\/download\/(?:b\d+|v\d+\.\d+\.\d+)\/(?:cudart-)?llama-[a-zA-Z0-9._-]+$/.test(
          u.pathname,
        ))
    );
  } catch {
    return false;
  }
}

interface RawGithubAsset {
  name?: unknown;
  browser_download_url?: unknown;
  digest?: unknown;
  size?: unknown;
}

interface RawGithubRelease {
  draft?: unknown;
  tag_name?: unknown;
  assets?: unknown;
}

function parseGithubReleaseAsset(raw: unknown): LlamaCppCompanionAsset | null {
  if (!raw || typeof raw !== 'object') return null;
  const asset = raw as RawGithubAsset;
  if (
    typeof asset.name !== 'string' ||
    asset.name.includes('..') ||
    !/^(?:cudart-)?llama-[a-zA-Z0-9._-]+$/.test(asset.name)
  )
    return null;
  if (typeof asset.browser_download_url !== 'string') return null;
  if (!allowedDownloadUrl(asset.browser_download_url, 'github')) return null;
  const digest = /^sha256:([a-f0-9]{64})$/i.exec(
    typeof asset.digest === 'string' ? asset.digest : '',
  );
  if (
    !digest ||
    typeof asset.size !== 'number' ||
    !Number.isSafeInteger(asset.size) ||
    asset.size <= 0
  )
    return null;
  return {
    name: asset.name,
    url: asset.browser_download_url,
    sha256: digest[1]!.toLowerCase(),
    size: asset.size,
  };
}

function findNamedGithubAsset(
  assets: readonly unknown[],
  name: string,
): LlamaCppCompanionAsset | null {
  for (const item of assets) {
    if (item && typeof item === 'object' && (item as RawGithubAsset).name === name) {
      return parseGithubReleaseAsset(item);
    }
  }
  return null;
}

function pickWindowsArm64CudaAsset(
  tag: string,
  assets: readonly unknown[],
  driverCuda: CudaVersion,
): LlamaCppRelease | null {
  const prefix = `llama-${tag}-bin-win-cuda-`;
  const candidates: Array<{
    major: number;
    minor: number;
    main: LlamaCppCompanionAsset;
    companion: LlamaCppCompanionAsset;
  }> = [];
  for (const item of assets) {
    if (!item || typeof item !== 'object') continue;
    const rawName = (item as RawGithubAsset).name;
    if (typeof rawName !== 'string' || !rawName.startsWith(prefix)) continue;
    const match = /^(\d+)\.(\d+)-arm64\.zip$/.exec(rawName.slice(prefix.length));
    if (!match) continue;
    const build: CudaVersion = { major: Number(match[1]), minor: Number(match[2]) };
    if (!isCompatibleCudaVersion(driverCuda, build)) continue;
    const main = parseGithubReleaseAsset(item);
    if (!main) continue;
    const cudaTag = `${match[1]}.${match[2]}`;
    const companion =
      findNamedGithubAsset(assets, `cudart-llama-bin-win-cuda-${cudaTag}-arm64.zip`) ??
      findNamedGithubAsset(assets, `cudart-llama-${tag}-bin-win-cuda-${cudaTag}-arm64.zip`);
    if (!companion) continue;
    candidates.push({ major: build.major, minor: build.minor, main, companion });
  }
  candidates.sort((left, right) => right.major - left.major || right.minor - left.minor);
  const best = candidates[0];
  if (!best) return null;
  return {
    version: tag,
    ...best.main,
    backend: 'cuda',
    companions: [best.companion],
  };
}

function validGithubReleases(data: readonly unknown[]): Array<{ tag: string; assets: unknown[] }> {
  const releases: Array<{ tag: string; assets: unknown[] }> = [];
  for (const item of data) {
    if (!item || typeof item !== 'object') continue;
    const release = item as RawGithubRelease;
    if (release.draft) continue;
    if (typeof release.tag_name !== 'string' || !/^(b\d+|v\d+\.\d+\.\d+)$/.test(release.tag_name))
      continue;
    if (!Array.isArray(release.assets)) continue;
    releases.push({ tag: release.tag_name, assets: release.assets });
  }
  return releases;
}

export function pickLlamaCppRelease(
  data: unknown,
  platform: NodeJS.Platform,
  arch: string,
  acceleration?: LlamaCppAcceleration,
): LlamaCppRelease {
  const suffix = llamaCppPlatform(platform, arch);
  if (!suffix || !Array.isArray(data)) throw new Error('UNSUPPORTED');
  const releases = validGithubReleases(data);
  if (platform === 'win32' && arch === 'arm64' && acceleration) {
    if (acceleration.cuda) {
      for (const release of releases) {
        const picked = pickWindowsArm64CudaAsset(release.tag, release.assets, acceleration.cuda);
        if (picked) return picked;
      }
    }
    if (acceleration.vulkan) {
      for (const release of releases) {
        const picked = findNamedGithubAsset(
          release.assets,
          `llama-${release.tag}-bin-win-vulkan-arm64.zip`,
        );
        if (picked) return { version: release.tag, ...picked, backend: 'vulkan' };
      }
    }
    for (const release of releases) {
      const picked = findNamedGithubAsset(release.assets, `llama-${release.tag}-bin-${suffix}`);
      if (picked) return { version: release.tag, ...picked, backend: 'cpu' };
    }
    throw new Error('RELEASE_UNAVAILABLE');
  }
  for (const release of releases) {
    const picked = findNamedGithubAsset(release.assets, `llama-${release.tag}-bin-${suffix}`);
    if (picked) return { version: release.tag, ...picked };
  }
  throw new Error('RELEASE_UNAVAILABLE');
}

export interface HfFile extends LlamaCppFile {
  sha256: string;
}
export interface HfRepository {
  revision: string;
  files: HfFile[];
}
export function selectGgufShards(files: HfFile[], name: string): HfFile[] {
  if (!validLlamaCppFile(name)) throw new Error('INVALID_MODEL');
  const selected = files.find((f) => f.name === name);
  if (!selected) throw new Error('MODEL_NOT_FOUND');
  const split = /^(.*)-\d{5}-of-(\d{5})\.gguf$/.exec(name);
  if (!split) return [selected];
  const count = Number(split[2]);
  if (count < 1 || count > 256) throw new Error('INVALID_MODEL');
  return Array.from({ length: count }, (_, i) => {
    const shard = files.find(
      (f) => f.name === `${split[1]}-${String(i + 1).padStart(5, '0')}-of-${split[2]}.gguf`,
    );
    if (!shard) throw new Error('MODEL_INCOMPLETE');
    return shard;
  });
}

export function hfDownloadUrl(repo: string, revision: string, file: string): string {
  return `https://huggingface.co/${repo}/resolve/${revision}/${file.split('/').map(encodeURIComponent).join('/')}`;
}

export function parseHfRepository(input: unknown): HfRepository {
  const data = input as {
    sha?: string;
    siblings?: { rfilename: string; lfs?: { size: number; sha256: string } }[];
  };
  if (!data || !/^[a-f0-9]{40}$/.test(data.sha ?? '') || !Array.isArray(data.siblings))
    throw new Error('MODEL_NOT_FOUND');
  const files = data.siblings
    .filter(
      (f) =>
        f && validLlamaCppFile(f.rfilename) &&
        f.lfs &&
        /^[a-f0-9]{64}$/.test(f.lfs.sha256) &&
        Number.isSafeInteger(f.lfs.size) &&
        f.lfs.size > 0,
    )
    .map((f) => ({ name: f.rfilename, size: f.lfs!.size, sha256: f.lfs!.sha256 }));
  return { revision: data.sha!, files };
}
