#!/usr/bin/env node

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { fetchJsonWithTimeout, downloadToFileWithTimeout, createDownloadProgressLogger } from '../shared/fetch-with-timeout.mjs';
import { normalizeExpectedSha256, verifyFileSha256OrRemove, sha256File } from '../shared/verify-sha256.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '../..');

const RELEASES_LATEST_URL = 'https://api.github.com/repos/openai/codex/releases/latest';
const RELEASES_BY_TAG_URL = (tag) => `https://api.github.com/repos/openai/codex/releases/tags/${tag}`;
const CACHE_FILE = path.join(__dirname, 'latest.json');
const UPDATES_DIR = path.join(__dirname, 'updates');
const BIN_DIR = path.join(PROJECT_ROOT, 'apps', 'codex-bin');

export const PLATFORMS = [
  {
    key: 'darwin-arm64',
    asset: 'codex-aarch64-apple-darwin.tar.gz',
    binFile: 'codex',
  },
  {
    key: 'darwin-x64',
    asset: 'codex-x86_64-apple-darwin.tar.gz',
    binFile: 'codex',
  },
  {
    key: 'linux-x64',
    asset: 'codex-x86_64-unknown-linux-musl.tar.gz',
    binFile: 'codex',
  },
  {
    key: 'linux-arm64',
    asset: 'codex-aarch64-unknown-linux-musl.tar.gz',
    binFile: 'codex',
  },
  {
    key: 'win32-x64',
    asset: 'codex-x86_64-pc-windows-msvc.exe.tar.gz',
    binFile: 'codex.exe',
  },
  {
    key: 'win32-arm64',
    asset: 'codex-aarch64-pc-windows-msvc.exe.tar.gz',
    binFile: 'codex.exe',
  },
];

function ghHeaders() {
  const headers = { 'User-Agent': 'cindy-codex-update' };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  return headers;
}

async function fetchReleaseMeta(tag) {
  const url = tag ? RELEASES_BY_TAG_URL(tag) : RELEASES_LATEST_URL;
  return fetchJsonWithTimeout(url, { headers: ghHeaders() });
}

function versionFromTag(tag) {
  const m = tag.match(/^rust-v(\d+\.\d+\.\d+)$/);
  if (!m) throw new Error(`Unexpected tag format: ${tag} (expected rust-vX.Y.Z)`);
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
    throw new Error(`Codex runtime pin missing for ${platformKey}@${version}`);
  }
  const pin = cache.runtimeAssets?.[platformKey];
  const asset = (meta.assets || []).find((candidate) => candidate.name === assetName);
  const liveSha256 = normalizeExpectedSha256(asset?.digest);
  if (!pin || !asset || !liveSha256 || liveSha256 !== pin.sha256) {
    throw new Error(`Codex runtime asset digest does not match pin for ${platformKey}@${version}`);
  }
  if (asset.browser_download_url !== pin.url) {
    throw new Error(`Codex runtime asset URL does not match pin for ${platformKey}@${version}`);
  }
  if (pin.size != null && asset.size !== pin.size) {
    throw new Error(`Codex runtime asset size does not match pin for ${platformKey}@${version}`);
  }
  return asset;
}

function runtimeAssetPins(meta, version) {
  return Object.fromEntries(PLATFORMS.map(({ key, asset: assetName }) => {
    const asset = (meta.assets || []).find((candidate) => candidate.name === assetName);
    const sha256 = normalizeExpectedSha256(asset?.digest);
    if (!asset || typeof asset.browser_download_url !== 'string' || !sha256) {
      throw new Error(`Cannot pin codex ${version} ${key}: release asset metadata is incomplete`);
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
  return targets.every(({ key, binFile }) => isUsableCache(path.join(UPDATES_DIR, version, key, binFile)));
}

async function extractTarGz(archivePath, destDir) {
  const child = spawn('tar', ['-xzf', '-'], { cwd: destDir, stdio: ['pipe', 'inherit', 'inherit'] });
  const exit = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => (code === 0 ? resolve() : reject(new Error(`tar exited with code ${code}`))));
  });
  const input = pipeline(fs.createReadStream(archivePath), child.stdin);
  try {
    await Promise.all([input, exit]);
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await Promise.allSettled([input, exit]);
    throw error;
  }
}

function findAndRenameBinary(extractDir, expectedFinalName) {
  const entries = fs.readdirSync(extractDir);
  const binCandidate = entries.find((name) => name.startsWith('codex-') && !name.endsWith('.tar.gz'));
  if (!binCandidate) {
    throw new Error(`No codex-* binary found after extracting to ${extractDir}; got: ${entries.join(', ')}`);
  }
  const srcPath = path.join(extractDir, binCandidate);
  const destPath = path.join(extractDir, expectedFinalName);
  if (srcPath !== destPath) {
    fs.renameSync(srcPath, destPath);
  }
  return destPath;
}

async function downloadAsset(meta, version, platformKey, assetName, finalBinName, { force = false, throughputGuard = false } = {}) {
  const asset = (meta.assets || []).find((a) => a.name === assetName);
  if (!asset) throw new Error(`Asset not found in release: ${assetName} (tag ${meta.tag_name})`);

  const destDir = path.join(UPDATES_DIR, version, platformKey);
  const finalBinPath = path.join(destDir, finalBinName);

  fs.mkdirSync(destDir, { recursive: true });

  if (!force && isUsableCache(finalBinPath)) {
    const sha256Path = finalBinPath + '.sha256.bin';
    if (fs.existsSync(sha256Path)) {
      const storedHash = fs.readFileSync(sha256Path, 'utf8').trim();
      verifyFileSha256OrRemove(finalBinPath, storedHash, `codex ${platformKey} binary v${version} (cached)`);
      const size = fs.statSync(finalBinPath).size;
      console.log(`  [${platformKey}] skip (cached, sha256 ok, ${formatMB(size)})`);
      return;
    }
    console.log(`  [${platformKey}] cached binary missing sha256 marker, re-downloading for verification...`);
    try { fs.rmSync(finalBinPath); } catch { }
  }

  const url = asset.browser_download_url;
  const expectedDigest = asset.digest;
  if (!expectedDigest) {
    throw new Error(
      `codex ${platformKey} asset ${assetName}@${version}: digest field absent — ` +
      `GitHub only provides asset digests for releases published after 2025-06-03; ` +
      `this release predates that support. Pin to a newer codex release.`,
    );
  }
  console.log(`  [${platformKey}] ${url}`);

  const tmpArchive = path.join(os.tmpdir(), `codex-${version}-${platformKey}-${Date.now()}.tar.gz`);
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
    verifyFileSha256OrRemove(tmpArchive, expectedDigest, `codex ${platformKey} asset ${assetName}@${version}`);
    console.log(`    [${platformKey}] sha256 ok`);

    await extractTarGz(tmpArchive, destDir);
    findAndRenameBinary(destDir, finalBinName);
    fs.writeFileSync(finalBinPath + '.sha256.bin', sha256File(finalBinPath) + '\n');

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
  const srcPath = path.join(UPDATES_DIR, version, key, binFile);
  const destDir = path.join(BIN_DIR, key);
  const destPath = path.join(destDir, binFile);

  if (!fs.existsSync(srcPath)) {
    console.warn(`  [${key}] WARN: source missing, skipping (${srcPath})`);
    return;
  }

  fs.mkdirSync(destDir, { recursive: true });
  try {
    fs.copyFileSync(srcPath, destPath);
  } catch (err) {
    if (err.code === 'EBUSY' || err.code === 'ETXTBSY') {
      console.warn(`  [${key}] WARN: target locked (probably running). Close the app and re-run, or copy manually:`);
      console.warn(`         cp "${srcPath}" "${destPath}"`);
      return;
    }
    throw err;
  }
  if (!binFile.endsWith('.exe')) {
    try { fs.chmodSync(destPath, 0o755); } catch { }
  }

  try { fs.writeFileSync(path.join(destDir, '.version'), version + '\n'); } catch { }

  const size = fs.statSync(destPath).size;
  console.log(`  [${key}] → ${destPath} (${formatMB(size)})`);
}

function promoteToVendorBin(version, platforms = PLATFORMS) {
  console.log('');
  console.log(`==> Promoting to apps/codex-bin/ ...`);
  for (const { key, binFile } of platforms) {
    promoteOnePlatform(version, key, binFile);
  }
}

export function readPinnedVersion() {
  return readCachedVersion();
}

export async function ensurePlatform({ version, platformKey, force = false }) {
  const entry = PLATFORMS.find((p) => p.key === platformKey);
  if (!entry) throw new Error(`Unknown platform key for codex: ${platformKey}`);
  const meta = await fetchReleaseMeta(`rust-v${version}`);
  const cache = readCache();
  for (const { key, asset } of PLATFORMS) assertPinnedRuntimeAsset(cache, meta, version, key, asset);
  await downloadAsset(meta, version, platformKey, entry.asset, entry.binFile, { force });
  promoteOnePlatform(version, platformKey, entry.binFile);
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
    const tag = `rust-v${requestedVersion}`;
    console.log(`==> Pinning codex to ${requestedVersion} (specified, tag=${tag})...`);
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

  console.log('==> Fetching latest release from GitHub (openai/codex)...');
  const meta = await fetchReleaseMeta(null);
  const latestVersion = versionFromTag(meta.tag_name);

  const cachedVersion = readCachedVersion();
  console.log(`    Latest: ${latestVersion} (${meta.tag_name})`);
  console.log(`    Cached: ${cachedVersion ?? '(none)'}`);

  if (cachedVersion === latestVersion && !force && targetsExist(latestVersion, targets)) {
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
