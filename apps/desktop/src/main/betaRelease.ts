import fs from 'node:fs';
import path from 'node:path';
import { getBundledEndpointManifest } from '@cindy/maker-shared/client-endpoints';
import { CURRENT_CINDY_REGION } from '../shared/brandRegion';
import { ENDPOINT_MANIFEST_BASE_URL } from '../shared/endpoints';
import { readBetaReleaseSchema } from './betaReleaseMetadata';
import { cleanup, download, DownloadError } from './downloader/index';
import { requestResponse } from './downloader/http';
import { computeHash } from './downloader/integrity';
import type { Manifest } from './manifestService';
import { parseAppUpdateVersion } from './updateVersionPolicy';

interface ReleaseAsset {
  version: string;
  url: string;
  sha256: string;
  size: number;
}

export interface PreparedBetaRelease extends ReleaseAsset {
  file: string;
  schema: number;
}

async function fetchReleaseAsset(): Promise<ReleaseAsset> {
  const base = ENDPOINT_MANIFEST_BASE_URL;
  if (CURRENT_CINDY_REGION === 'dev'
    || !getBundledEndpointManifest(CURRENT_CINDY_REGION, `${base}/endpoint.json`)) {
    throw new Error('release_source_unavailable');
  }
  const key = `${process.platform}-${process.arch}`;
  const url = `${base}/manifest-${key}.json?t=${Date.now()}`;
  const response = await requestResponse(url, { signal: AbortSignal.timeout(30_000) });
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw new Error('release_manifest_unavailable');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 8 * 1024 * 1024) {
      await reader.cancel();
      throw new Error('release_manifest_invalid');
    }
    chunks.push(value);
  }
  const manifest = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Manifest;
  const version = manifest?.app?.version;
  if (!version || parseAppUpdateVersion(version) !== version || version.includes('-') || version === '0.0.0') {
    throw new Error('release_version_invalid');
  }
  const linux = process.platform === 'linux';
  const asset = linux ? manifest.app.installer : manifest.app.hotfix;
  const arch = process.platform === 'darwin' ? `-${process.arch}` : '';
  const file = linux
    ? `app/${key}/cindy-${version}-${process.arch === 'x64' ? 'amd64' : process.arch}.deb`
    : `hotfix/${key}/cindy-${version}${arch}-hotfix.zip`;
  if (!asset || asset.file !== file || !Number.isSafeInteger(asset.size) || asset.size <= 0
    || typeof asset.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(asset.sha256)) {
    throw new Error('release_asset_invalid');
  }
  return { version, url: `${base}/${file}`, size: asset.size, sha256: asset.sha256.toLowerCase() };
}

function checkReleaseFile(file: string, size: number): () => void {
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || stat.size !== BigInt(size)) {
    throw new Error('release_file_invalid');
  }
  return () => {
    const current = fs.lstatSync(file, { bigint: true });
    if (!current.isFile() || current.dev !== stat.dev || current.ino !== stat.ino
      || current.size !== stat.size || current.ctimeNs !== stat.ctimeNs || current.mtimeNs !== stat.mtimeNs) {
      throw new Error('release_file_changed');
    }
  };
}

export async function stageBetaRelease(updatesDir: string): Promise<PreparedBetaRelease> {
  const asset = await fetchReleaseAsset();
  const dir = path.join(updatesDir, 'beta-release');
  const file = path.join(dir, process.platform === 'linux' ? 'installer.deb' : 'hotfix.zip');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const assertBeforeWrite = () => {
    if (!fs.lstatSync(dir, { bigint: true }).isDirectory()) throw new Error('release_directory_invalid');
    for (const suffix of ['', '.part', '.meta.json', '.meta.json.tmp']) {
      const stat = fs.lstatSync(file + suffix, { bigint: true, throwIfNoEntry: false });
      if (stat && (!stat.isFile() || stat.nlink !== 1n)) throw new Error('release_file_invalid');
    }
  };
  assertBeforeWrite();
  const fetchPackage = () => download({
    url: asset.url,
    targetPath: file,
    sha256: asset.sha256,
    expectedSize: asset.size,
    maxBytes: asset.size,
    redirect: 'error',
    assertBeforeWrite,
  });
  const result = await fetchPackage().catch(async (error) => {
    if (!(error instanceof DownloadError) || error.code !== 'EXISTS') throw error;
    assertBeforeWrite();
    await cleanup(file);
    return fetchPackage();
  });
  if (result.sha256 !== asset.sha256 || result.size !== asset.size || result.path !== file) {
    throw new Error('release_download_invalid');
  }
  const assertUnchanged = checkReleaseFile(file, asset.size);
  const schema = await readBetaReleaseSchema(file, process.platform);
  assertUnchanged();
  return { ...asset, file, schema };
}

export async function verifyBetaRelease(release: PreparedBetaRelease): Promise<() => void> {
  const asset = await fetchReleaseAsset();
  if (release.version !== asset.version || release.url !== asset.url || release.sha256 !== asset.sha256
    || release.size !== asset.size) throw new Error('release_target_changed');
  const assertUnchanged = checkReleaseFile(release.file, asset.size);
  if (await computeHash(release.file) !== asset.sha256) throw new Error('release_checksum_failed');
  assertUnchanged();
  return assertUnchanged;
}
