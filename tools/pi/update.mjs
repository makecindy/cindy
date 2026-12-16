#!/usr/bin/env node

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { fetchJsonWithTimeout, downloadToFileWithTimeout, createDownloadProgressLogger } from '../shared/fetch-with-timeout.mjs';
import { normalizeExpectedSha256, verifyFileSha256OrRemove, sha256File } from '../shared/verify-sha256.mjs';
import { missingDirDistFile, writeDirDistManifest, verifyDirDistManifest } from '../shared/dir-dist-manifest.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '../..');

const RELEASES_LATEST_URL = 'https://api.github.com/repos/earendil-works/pi/releases/latest';
const RELEASES_BY_TAG_URL = (tag) => `https://api.github.com/repos/earendil-works/pi/releases/tags/${tag}`;
const CACHE_FILE = path.join(__dirname, 'latest.json');
const UPDATES_DIR = path.join(__dirname, 'updates');
const BIN_DIR = path.join(PROJECT_ROOT, 'apps', 'pi-bin');
const THEME_SOURCE_DIR = path.join(__dirname, 'theme');
const REQUIRED_THEME_FILES = Object.freeze([
  'theme/dark.json',
  'theme/light.json',
  'theme/theme-schema.json',
]);
export const requiredDirDistFiles = Object.freeze(['photon_rs_bg.wasm', ...REQUIRED_THEME_FILES]);

const ASSET_DIGEST_FILE = '.asset-digest.bin';

const PLATFORMS = [
  { key: 'darwin-arm64', asset: 'pi-darwin-arm64.tar.gz', binFile: 'pi' },
  { key: 'darwin-x64', asset: 'pi-darwin-x64.tar.gz', binFile: 'pi' },
  { key: 'linux-x64', asset: 'pi-linux-x64.tar.gz', binFile: 'pi' },
  { key: 'linux-arm64', asset: 'pi-linux-arm64.tar.gz', binFile: 'pi' },
  { key: 'win32-x64', asset: 'pi-windows-x64.zip', binFile: 'pi.exe' },
  { key: 'win32-arm64', asset: 'pi-windows-arm64.zip', binFile: 'pi.exe' },
];

function ghHeaders() {
  const headers = { 'User-Agent': 'cindy-pi-update' };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  return headers;
}

async function fetchReleaseMeta(tag) {
  const url = tag ? RELEASES_BY_TAG_URL(tag) : RELEASES_LATEST_URL;
  return fetchJsonWithTimeout(url, { headers: ghHeaders() });
}

function versionFromTag(tag) {
  const m = tag.match(/^v(\d+\.\d+\.\d+)$/);
  if (!m) throw new Error(`Unexpected tag format: ${tag} (expected vX.Y.Z)`);
  return m[1];
}

function readCachedVersion() {
  if (!fs.existsSync(CACHE_FILE)) return null;
  try {
    const json = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    return json.version || null;
  } catch {
    return null;
  }
}

function readCache() {
  try {
    return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
  } catch {
    return null;
  }
}

export function assertPinnedRuntimeAsset(cache, meta, version, platformKey, assetName) {
  if (!cache || cache.version !== version) {
    throw new Error(`Pi runtime pin missing for ${platformKey}@${version}`);
  }
  const pin = cache.runtimeAssets?.[platformKey];
  const asset = (meta.assets || []).find((candidate) => candidate.name === assetName);
  const liveSha256 = normalizeExpectedSha256(asset?.digest);
  if (!pin || !asset || !liveSha256 || liveSha256 !== pin.sha256) {
    throw new Error(`Pi runtime asset digest does not match pin for ${platformKey}@${version}`);
  }
  if (asset.browser_download_url !== pin.url) {
    throw new Error(`Pi runtime asset URL does not match pin for ${platformKey}@${version}`);
  }
  return asset;
}

function runtimeAssetPins(meta, version) {
  return Object.fromEntries(PLATFORMS.map(({ key, asset: assetName }) => {
    const asset = (meta.assets || []).find((candidate) => candidate.name === assetName);
    const sha256 = normalizeExpectedSha256(asset?.digest);
    if (!asset || typeof asset.browser_download_url !== 'string' || !sha256) {
      throw new Error(`Cannot pin pi ${version} ${key}: release asset metadata is incomplete`);
    }
    return [key, {
      url: asset.browser_download_url,
      sha256,
      ...(typeof asset.size === 'number' && asset.size > 0 ? { size: asset.size } : {}),
    }];
  }));
}

function saveCache(meta, version) {
  const cache = {
    version,
    tag_name: meta.tag_name,
    name: meta.name,
    published_at: meta.published_at,
    runtimeAssets: runtimeAssetPins(meta, version),
  };
  fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2) + '\n');
}

function formatMB(bytes) {
  return (bytes / 1024 / 1024).toFixed(1) + ' MB';
}

export function readCachedAssetDigest(destDir) {
  try {
    return normalizeExpectedSha256(fs.readFileSync(path.join(destDir, ASSET_DIGEST_FILE), 'utf8'));
  } catch {
    return null;
  }
}

export function assetDigestMatchesUpstream(recordedDigest, asset) {
  const upstream = normalizeExpectedSha256(asset?.digest);
  const recorded = normalizeExpectedSha256(recordedDigest);
  return !!upstream && !!recorded && recorded === upstream;
}

export function ensurePiThemeAssets(destDir) {
  for (const relativePath of REQUIRED_THEME_FILES) {
    const destination = path.join(destDir, relativePath);
    if (fs.existsSync(destination)) continue;
    const source = path.join(THEME_SOURCE_DIR, path.basename(relativePath));
    if (!fs.existsSync(source)) {
      throw new Error(`Pi fallback theme asset missing: ${source}`);
    }
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(source, destination);
  }
}

export function hasPiThemeAssets(destDir) {
  return !missingDirDistFile(destDir, REQUIRED_THEME_FILES);
}

function assertPiDistAssets(destDir) {
  const missing = missingDirDistFile(destDir, requiredDirDistFiles);
  if (missing) throw new Error(`Pi distribution missing required file: ${path.join(destDir, missing)}`);
}

export function prepareExtractedPiDist(destDir, binFile) {
  flattenExtractedDir(destDir, binFile);
  ensurePiThemeAssets(destDir);
  assertPiDistAssets(destDir);
}

function targetsMatchUpstreamDigest(meta, version, targets) {
  return targets.every(({ key, asset: assetName }) => {
    const asset = (meta.assets || []).find((candidate) => candidate.name === assetName);
    return assetDigestMatchesUpstream(
      readCachedAssetDigest(path.join(UPDATES_DIR, version, key)),
      asset,
    );
  });
}

const LFS_POINTER_HEADER = 'version https://git-lfs.github.com/spec/v1';

function isUsableCache(filePath) {
  try {
    if (fs.statSync(filePath).size < 1024) return false;
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(64);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      if (buf.subarray(0, n).toString('utf8').startsWith(LFS_POINTER_HEADER)) return false;
    } finally {
      fs.closeSync(fd);
    }
    return true;
  } catch {
    return false;
  }
}

function targetsExist(version, targets) {
  return targets.every(({ key, binFile }) => {
    const dir = path.join(UPDATES_DIR, version, key);
    return isUsableCache(path.join(dir, binFile))
      && !missingDirDistFile(dir, requiredDirDistFiles)
      && verifyDirDistManifest(dir);
  });
}

function windowsSystemRoot(env = process.env) {
  const source = env && typeof env === 'object' ? env : {};
  const candidates = [
    source.SystemRoot,
    source.SYSTEMROOT,
    source.windir,
    source.WINDIR,
    ...Object.entries(source)
      .filter(([key]) => key.toLowerCase() === 'systemroot')
      .map(([, value]) => value),
  ];
  for (const value of candidates) {
    const trimmed = typeof value === 'string' ? value.trim() : '';
    if (trimmed) return trimmed;
  }
  return 'C:\\Windows';
}

export function resolveTarExecutable(
  platform = process.platform,
  env = process.env,
  existsSync = fs.existsSync,
) {
  if (platform !== 'win32') return 'tar';
  const candidate = path.win32.join(windowsSystemRoot(env), 'System32', 'tar.exe');
  return existsSync(candidate) ? candidate : 'tar';
}

export async function extractArchive(archivePath, destDir) {
  const isZip = archivePath.endsWith('.zip');
  const args = isZip ? ['-xf', archivePath] : ['-xzf', '-'];
  const child = spawn(resolveTarExecutable(), args, {
    cwd: destDir,
    stdio: isZip ? ['ignore', 'inherit', 'inherit'] : ['pipe', 'inherit', 'inherit'],
  });
  const exit = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => (code === 0 ? resolve() : reject(new Error(`tar exited with code ${code}`))));
  });
  const input = isZip ? Promise.resolve() : pipeline(fs.createReadStream(archivePath), child.stdin);
  try {
    await Promise.all([input, exit]);
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await Promise.allSettled([input, exit]);
    throw error;
  }
}

export function flattenExtractedDir(extractDir, expectedBinName) {
  const alreadyFlatBin = path.join(extractDir, expectedBinName);
  if (fs.existsSync(alreadyFlatBin) && fs.statSync(alreadyFlatBin).isFile()) {
    return alreadyFlatBin;
  }
  const innerOriginal = path.join(extractDir, 'pi');
  if (!fs.existsSync(innerOriginal) || !fs.statSync(innerOriginal).isDirectory()) {
    const entries = fs.readdirSync(extractDir);
    throw new Error(`No pi/ directory found after extracting to ${extractDir}; got: ${entries.join(', ')}`);
  }
  const inner = path.join(extractDir, '.pi-extract-tmp');
  fs.renameSync(innerOriginal, inner);
  for (const name of fs.readdirSync(inner)) {
    fs.renameSync(path.join(inner, name), path.join(extractDir, name));
  }
  fs.rmdirSync(inner);
  const binPath = path.join(extractDir, expectedBinName);
  if (!fs.existsSync(binPath)) {
    throw new Error(`Extracted pi dist missing main executable: ${binPath}`);
  }
  return binPath;
}

async function downloadAsset(meta, version, platformKey, assetName, finalBinName, { force = false, throughputGuard = false } = {}) {
  const asset = (meta.assets || []).find((a) => a.name === assetName);
  if (!asset) throw new Error(`Asset not found in release: ${assetName} (tag ${meta.tag_name})`);

  const destDir = path.join(UPDATES_DIR, version, platformKey);
  const finalBinPath = path.join(destDir, finalBinName);

  if (!force && isUsableCache(finalBinPath)) {
    const sha256Path = finalBinPath + '.sha256.bin';
    const missing = missingDirDistFile(destDir, requiredDirDistFiles);
    if (
      fs.existsSync(sha256Path)
      && !missing
      && verifyDirDistManifest(destDir)
      && assetDigestMatchesUpstream(readCachedAssetDigest(destDir), asset)
    ) {
      const storedHash = fs.readFileSync(sha256Path, 'utf8').trim();
      verifyFileSha256OrRemove(finalBinPath, storedHash, `pi ${platformKey} binary v${version} (cached)`);
      const size = fs.statSync(finalBinPath).size;
      console.log(`  [${platformKey}] skip (cached, sha256 ok, manifest complete, digest pinned, ${formatMB(size)})`);
      return;
    }
    const reason = missing ? `missing required file: ${missing}` : 'missing sha256 marker / incomplete manifest / upstream digest changed';
    console.log(`  [${platformKey}] cache stale (${reason}), re-downloading for verification...`);
  }

  fs.rmSync(destDir, { recursive: true, force: true });
  fs.mkdirSync(destDir, { recursive: true });

  const url = asset.browser_download_url;
  const expectedDigest = asset.digest;
  if (!expectedDigest) {
    throw new Error(
      `pi ${platformKey} asset ${assetName}@${version}: digest field absent — ` +
      `GitHub only provides asset digests for releases published after 2025-06-03.`,
    );
  }
  console.log(`  [${platformKey}] ${url}`);

  const archiveExt = assetName.endsWith('.zip') ? 'zip' : 'tar.gz';
  const tmpArchive = path.join(os.tmpdir(), `pi-${version}-${platformKey}-${Date.now()}.${archiveExt}`);
  const progress = createDownloadProgressLogger(platformKey);
  try {
    await downloadToFileWithTimeout(url, tmpArchive, { headers: ghHeaders() }, {
      onProgress: progress.onProgress,
      minThroughputBytesPerSec: throughputGuard ? undefined : 0,
    });
  } finally {
    progress.finish();
  }

  try {
    const verifiedDigest = verifyFileSha256OrRemove(
      tmpArchive,
      expectedDigest,
      `pi ${platformKey} asset ${assetName}@${version}`,
    );
    console.log(`    [${platformKey}] sha256 ok`);

    await extractArchive(tmpArchive, destDir);
    prepareExtractedPiDist(destDir, finalBinName);
    fs.writeFileSync(finalBinPath + '.sha256.bin', sha256File(finalBinPath) + '\n');
    fs.writeFileSync(path.join(destDir, ASSET_DIGEST_FILE), verifiedDigest + '\n');
    writeDirDistManifest(destDir);

    if (!finalBinName.endsWith('.exe')) {
      try { fs.chmodSync(finalBinPath, 0o755); } catch { }
    }

    const size = fs.statSync(finalBinPath).size;
    console.log(`    → ${finalBinPath} (${formatMB(size)})`);
  } finally {
    try { fs.unlinkSync(tmpArchive); } catch { }
  }
}

function promoteOnePlatform(version, key, binFile) {
  const srcDir = path.join(UPDATES_DIR, version, key);
  const srcBin = path.join(srcDir, binFile);
  const destDir = path.join(BIN_DIR, key);
  const destBin = path.join(destDir, binFile);

  if (!fs.existsSync(srcBin)) {
    console.warn(`  [${key}] WARN: source missing, skipping (${srcBin})`);
    return;
  }

  try {
    fs.rmSync(destDir, { recursive: true, force: true });
    fs.mkdirSync(destDir, { recursive: true });
    fs.cpSync(srcDir, destDir, { recursive: true });
  } catch (err) {
    if (err.code === 'EBUSY' || err.code === 'ETXTBSY' || err.code === 'EPERM') {
      console.warn(`  [${key}] WARN: target locked (probably running). Close the app and re-run, or copy manually:`);
      console.warn(`         cp -R "${srcDir}/" "${destDir}/"`);
      return;
    }
    throw err;
  }
  if (!binFile.endsWith('.exe')) {
    try { fs.chmodSync(destBin, 0o755); } catch { }
  }

  assertPiDistAssets(destDir);
  writeDirDistManifest(destDir);
  try { fs.writeFileSync(path.join(destDir, '.version'), version + '\n'); } catch { }

  const size = fs.statSync(destBin).size;
  console.log(`  [${key}] → ${destBin} (${formatMB(size)})`);
}

function promoteToVendorBin(version, platforms = PLATFORMS) {
  console.log('');
  console.log(`==> Promoting to apps/pi-bin/ ...`);
  for (const { key, binFile } of platforms) {
    promoteOnePlatform(version, key, binFile);
  }
}

export function readPinnedVersion() {
  return readCachedVersion();
}

export async function ensurePlatform({ version, platformKey, force = false }) {
  const entry = PLATFORMS.find((p) => p.key === platformKey);
  if (!entry) throw new Error(`Unknown platform key for pi: ${platformKey}`);
  const meta = await fetchReleaseMeta(`v${version}`);
  assertPinnedRuntimeAsset(readCache(), meta, version, platformKey, entry.asset);
  await downloadAsset(meta, version, platformKey, entry.asset, entry.binFile, { force, throughputGuard: true });
  promoteOnePlatform(version, platformKey, entry.binFile);
}

export async function unpackCdnDist({ archivePath, destDir, platformKey }) {
  const entry = PLATFORMS.find((p) => p.key === platformKey);
  if (!entry) throw new Error(`Unknown platform key for pi: ${platformKey}`);
  fs.mkdirSync(destDir, { recursive: true });
  await extractArchive(archivePath, destDir);
  prepareExtractedPiDist(destDir, entry.binFile);
  if (!entry.binFile.endsWith('.exe')) fs.chmodSync(path.join(destDir, entry.binFile), 0o755);
}

function parseArgs(argv) {
  const args = { version: null, force: false, platform: null };
  for (const a of argv) {
    if (a === '--force' || a === '-f') args.force = true;
    else if (a.startsWith('--platform=')) args.platform = a.slice('--platform='.length);
    else if (a.startsWith('--version=')) args.version = a.slice('--version='.length);
    else if (!a.startsWith('-')) args.version = a;
  }
  return args;
}

function resolvePlatforms(platformKey) {
  if (!platformKey) return PLATFORMS;
  const entry = PLATFORMS.find((p) => p.key === platformKey);
  if (!entry) throw new Error(`Unknown --platform=${platformKey} (known: ${PLATFORMS.map((p) => p.key).join(', ')})`);
  return [entry];
}

async function main() {
  const { version: requestedVersion, force, platform } = parseArgs(process.argv.slice(2));
  const targets = resolvePlatforms(platform);

  if (requestedVersion) {
    const tag = `v${requestedVersion}`;
    console.log(`==> Pinning pi to ${requestedVersion} (specified, tag=${tag})...`);
    const meta = await fetchReleaseMeta(tag);
    for (const { key, asset, binFile } of targets) {
      await downloadAsset(meta, requestedVersion, key, asset, binFile, { force });
    }
    promoteToVendorBin(requestedVersion, targets);
    saveCache(meta, requestedVersion);
    console.log('');
    console.log('=== Done ===');
    console.log(`Version: ${requestedVersion}`);
    console.log(`Output:  ${path.join(UPDATES_DIR, requestedVersion)}`);
    console.log(`Bin:     ${BIN_DIR}`);
    return;
  }

  console.log('==> Fetching latest release from GitHub (earendil-works/pi)...');
  const meta = await fetchReleaseMeta(null);
  const latestVersion = versionFromTag(meta.tag_name);

  const cachedVersion = readCachedVersion();
  console.log(`    Latest: ${latestVersion} (${meta.tag_name})`);
  console.log(`    Cached: ${cachedVersion ?? '(none)'}`);

  if (
    cachedVersion === latestVersion
    && !force
    && targetsExist(latestVersion, targets)
    && targetsMatchUpstreamDigest(meta, latestVersion, targets)
  ) {
    saveCache(meta, latestVersion);
    promoteToVendorBin(latestVersion, targets);
    console.log('==> Already up to date.');
    return;
  }

  console.log(`==> New version detected (${cachedVersion ?? 'none'} → ${latestVersion}), downloading...`);
  for (const { key, asset, binFile } of targets) {
    await downloadAsset(meta, latestVersion, key, asset, binFile, { force });
  }

  saveCache(meta, latestVersion);
  promoteToVendorBin(latestVersion, targets);

  console.log('');
  console.log('=== Done ===');
  console.log(`Version: ${latestVersion}`);
  console.log(`Output:  ${path.join(UPDATES_DIR, latestVersion)}`);
  console.log(`Bin:     ${BIN_DIR}`);
}

const isMain = import.meta.url === pathToFileURL(process.argv[1] ?? '').href;
if (isMain) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
