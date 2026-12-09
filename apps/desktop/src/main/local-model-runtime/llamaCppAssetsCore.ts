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
export interface LlamaCppRelease extends DownloadAsset {
  version: string;
  name: string;
}
export function llamaCppPlatform(platform: NodeJS.Platform, arch: string): string | null {
  if (!['arm64', 'x64'].includes(arch)) return null;
  if (platform === 'darwin') return `macos-${arch}.tar.gz`;
  if (platform === 'win32') return `win-cpu-${arch}.zip`;
  if (platform === 'linux') return `ubuntu-${arch}.tar.gz`;
  return null;
}

export function allowedDownloadUrl(value: string, source: 'github' | 'hf'): boolean {
  try {
    const u = new URL(value);
    if (u.protocol !== 'https:' || u.username || u.password || u.port) return false;
    if (!(source === 'github' ? GITHUB_HOSTS : HF_HOSTS).has(u.hostname)) return false;
    return (
      source !== 'github' ||
      u.hostname !== 'github.com' ||
      /^\/ggml-org\/llama\.cpp\/releases\/download\/(?:b\d+|v\d+\.\d+\.\d+)\/llama-[a-zA-Z0-9._-]+$/.test(
        u.pathname,
      )
    );
  } catch {
    return false;
  }
}

export function pickLlamaCppRelease(
  data: unknown,
  platform: NodeJS.Platform,
  arch: string,
): LlamaCppRelease {
  const suffix = llamaCppPlatform(platform, arch);
  if (!suffix || !Array.isArray(data)) throw new Error('UNSUPPORTED');
  for (const release of data) {
    if (release.draft || !/^(b\d+|v\d+\.\d+\.\d+)$/.test(release.tag_name ?? '')) continue;
    const name = `llama-${release.tag_name}-bin-${suffix}`;
    const asset = release.assets?.find((a: { name?: string }) => a.name === name);
    if (!asset || !allowedDownloadUrl(asset.browser_download_url, 'github')) continue;
    const digest = /^sha256:([a-f0-9]{64})$/i.exec(asset.digest ?? '');
    if (!digest || !Number.isSafeInteger(asset.size) || asset.size <= 0) continue;
    return {
      version: release.tag_name,
      name,
      url: asset.browser_download_url,
      sha256: digest[1]!.toLowerCase(),
      size: asset.size,
    };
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
