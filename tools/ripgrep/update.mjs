#!/usr/bin/env node

import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  TimeoutError,
  downloadToFileWithTimeout,
  fetchJsonWithTimeout,
  resolveTimeouts,
} from '../shared/fetch-with-timeout.mjs';
import { normalizeExpectedSha256, verifyFileSha256OrRemove } from '../shared/verify-sha256.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '../..');

const REPO = 'BurntSushi/ripgrep';
const RELEASES_LATEST_URL = `https://api.github.com/repos/${REPO}/releases/latest`;
const RELEASES_BY_TAG_URL = (tag) => `https://api.github.com/repos/${REPO}/releases/tags/${tag}`;
const CACHE_FILE = path.join(__dirname, 'latest.json');
const UPDATES_DIR = path.join(__dirname, 'updates');
const BIN_DIR = path.join(PROJECT_ROOT, 'apps', 'ripgrep-bin');

const PLATFORMS = [
  {
    key: 'darwin-arm64',
    triple: 'aarch64-apple-darwin',
    archiveExt: 'tar.gz',
    binFile: 'rg',
  },
  {
    key: 'darwin-x64',
    triple: 'x86_64-apple-darwin',
    archiveExt: 'tar.gz',
    binFile: 'rg',
  },
  {
    key: 'linux-x64',
    triple: 'x86_64-unknown-linux-musl',
    archiveExt: 'tar.gz',
    binFile: 'rg',
  },
  {
    key: 'linux-arm64',
    triple: 'aarch64-unknown-linux-gnu',
    archiveExt: 'tar.gz',
    binFile: 'rg',
  },
  {
    key: 'win32-x64',
    triple: 'x86_64-pc-windows-msvc',
    archiveExt: 'zip',
    binFile: 'rg.exe',
  },
];

function ghHeaders() {
  const headers = {
    'Accept': 'application/vnd.github+json',
    'User-Agent': 'cindy-ripgrep-update',
  };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  return headers;
}

function usage() {
  console.log(`Usage:
  pnpm update:ripgrep
  pnpm update:ripgrep 15.1.0
  pnpm update:ripgrep --version=15.1.0 --force

Downloads official stable ripgrep binaries from https://github.com/${REPO}/releases
and verifies every archive with the matching official .sha256 asset.`);
}

function parseArgs(argv) {
  const args = { version: null, force: false, help: false, platform: null };
  for (const a of argv) {
    if (a === '--help' || a === '-h') args.help = true;
    else if (a === '--force' || a === '-f') args.force = true;
    else if (a.startsWith('--platform=')) args.platform = a.slice('--platform='.length);
    else if (a.startsWith('--version=')) args.version = a.slice('--version='.length);
    else if (!a.startsWith('-')) args.version = a;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return args;
}

function resolvePlatforms(platformKey) {
  if (!platformKey) return PLATFORMS;
  const platform = PLATFORMS.find((p) => p.key === platformKey);
  if (!platform) throw new Error(`Unknown --platform=${platformKey} (known: ${PLATFORMS.map((p) => p.key).join(', ')})`);
  return [platform];
}

function normalizeVersion(version) {
  const v = version.trim().replace(/^v/, '');
  if (!/^\d+\.\d+\.\d+$/.test(v)) {
    throw new Error(`Invalid ripgrep version: ${version} (expected X.Y.Z)`);
  }
  return v;
}

function versionFromTag(tag) {
  return normalizeVersion(String(tag));
}

function assertStableRelease(meta) {
  if (!meta || typeof meta !== 'object') throw new Error('Malformed GitHub release metadata');
  if (meta.draft) throw new Error(`Refusing draft release: ${meta.tag_name}`);
  if (meta.prerelease) throw new Error(`Refusing prerelease: ${meta.tag_name}`);
  if (!Array.isArray(meta.assets)) throw new Error(`Release ${meta.tag_name} has no assets array`);
}

async function fetchReleaseMeta(tag) {
  const url = tag ? RELEASES_BY_TAG_URL(tag) : RELEASES_LATEST_URL;
  const meta = await fetchJsonWithTimeout(url, { headers: ghHeaders() });
  assertStableRelease(meta);
  return meta;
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

function saveCache(meta, version) {
  const cache = {
    version,
    tag_name: meta.tag_name,
    name: meta.name,
    html_url: meta.html_url,
    prerelease: meta.prerelease,
    draft: meta.draft,
    published_at: meta.published_at,
    runtimeAssets: Object.fromEntries(PLATFORMS.flatMap((platform) => {
      const asset = meta.assets?.find((a) => a.name === archiveName(version, platform));
      const sha256 = /^sha256:([0-9a-f]{64})$/.exec(asset?.digest ?? '')?.[1];
      return asset && sha256 ? [[platform.key, { url: asset.browser_download_url, sha256, size: asset.size }]] : [];
    })),
  };
  fs.mkdirSync(__dirname, { recursive: true });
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

function archiveName(version, platform) {
  return `ripgrep-${version}-${platform.triple}.${platform.archiveExt}`;
}

function findAsset(meta, name) {
  const asset = meta.assets.find((a) => a.name === name);
  if (!asset?.browser_download_url) {
    throw new Error(`Asset not found in ${meta.tag_name}: ${name}`);
  }
  return asset;
}

export async function fetchReleaseAsset(url, { fetchImpl = fetch, wait = delay, signal } = {}) {
  const { totalTimeoutMs } = resolveTimeouts();
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new TimeoutError(`total timeout ${totalTimeoutMs}ms: ${url}`, 'total')),
    totalTimeoutMs,
  );
  const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  try {
    for (let attempt = 1; ; attempt++) {
      const res = await fetchImpl(url, { headers: ghHeaders(), signal: requestSignal });
      if (res.ok) return res;
      await res.body?.cancel();
      if (res.status < 500 || res.status >= 600 || attempt >= 3) {
        throw new Error(`Download failed ${res.status}: ${url}`);
      }
      await wait(attempt * 1_000, undefined, { signal: requestSignal });
    }
  } catch (err) {
    if (controller.signal.reason instanceof TimeoutError) throw controller.signal.reason;
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function downloadFile(url, destPath, { throughputGuard = false, fetchImpl = fetch } = {}) {
  return downloadToFileWithTimeout(url, destPath, {}, {
    minThroughputBytesPerSec: throughputGuard ? undefined : 0,
    fetchImpl: (target, { signal }) => fetchReleaseAsset(target, { fetchImpl, signal }),
  });
}

async function fetchText(url, destPath, options) {
  await downloadFile(url, destPath, options);
  return fs.readFileSync(destPath, 'utf8');
}

function sha256File(filePath) {
  const hash = createHash('sha256');
  const bytes = fs.readFileSync(filePath);
  hash.update(bytes);
  return hash.digest('hex');
}

function parseSha256(text, name) {
  const match = text.match(/\b[a-fA-F0-9]{64}\b/);
  if (!match) throw new Error(`No SHA256 hash found in ${name}`);
  return match[0].toLowerCase();
}

function runCommand(command, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      ...opts,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      const suffix = stderr.trim() ? `\n${stderr.trim()}` : '';
      reject(new Error(`${command} ${args.join(' ')} exited with code ${code}${suffix}`));
    });
  });
}

async function extractTarGz(archivePath, destDir) {
  await new Promise((resolve, reject) => {
    const child = spawn('tar', ['-xzf', '-'], {
      cwd: destDir,
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      const suffix = stderr.trim() ? `\n${stderr.trim()}` : '';
      reject(new Error(`tar exited with code ${code}${suffix}`));
    });
    fs.createReadStream(archivePath).pipe(child.stdin);
  });
}

async function extractZip(archivePath, destDir) {
  const errors = [];

  try {
    await runCommand('tar', ['-xf', archivePath, '-C', destDir]);
    return;
  } catch (err) {
    errors.push(`tar: ${err.message}`);
  }

  if (process.platform === 'win32') {
    try {
      await runCommand('powershell.exe', [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        '$ErrorActionPreference = "Stop"; Expand-Archive -LiteralPath $args[0] -DestinationPath $args[1] -Force',
        archivePath,
        destDir,
      ]);
      return;
    } catch (err) {
      errors.push(`powershell Expand-Archive: ${err.message}`);
    }
  }

  try {
    await runCommand('unzip', ['-q', archivePath, '-d', destDir]);
    return;
  } catch (err) {
    errors.push(`unzip: ${err.message}`);
  }

  throw new Error(`Failed to extract zip archive ${archivePath}\n${errors.join('\n')}`);
}

async function extractArchive(archivePath, archiveExt, destDir) {
  if (archiveExt === 'tar.gz') {
    await extractTarGz(archivePath, destDir);
    return;
  }
  if (archiveExt === 'zip') {
    await extractZip(archivePath, destDir);
    return;
  }
  throw new Error(`Unsupported archive extension: ${archiveExt}`);
}

function findFileRecursive(root, fileName) {
  const entries = fs.readdirSync(root, { withFileTypes: true });
  for (const entry of entries) {
    const p = path.join(root, entry.name);
    if (entry.isFile() && entry.name === fileName) return p;
    if (entry.isDirectory()) {
      const nested = findFileRecursive(p, fileName);
      if (nested) return nested;
    }
  }
  return null;
}

function hasVerifiedCache(binPath) {
  if (!isUsableCache(binPath)) return false;
  let storedHash = null;
  try {
    storedHash = normalizeExpectedSha256(fs.readFileSync(`${binPath}.sha256.bin`, 'utf8'));
  } catch {
  }
  return storedHash !== null && sha256File(binPath) === storedHash;
}

function allUpdateBinariesExist(version) {
  return PLATFORMS.every((platform) => (
    hasVerifiedCache(path.join(UPDATES_DIR, version, platform.key, platform.binFile))
  ));
}

async function downloadPlatform(meta, version, platform, { force = false, throughputGuard = false } = {}) {
  const name = archiveName(version, platform);
  const shaName = `${name}.sha256`;
  const archiveAsset = findAsset(meta, name);
  const shaAsset = findAsset(meta, shaName);
  const destDir = path.join(UPDATES_DIR, version, platform.key);
  const finalBinPath = path.join(destDir, platform.binFile);

  fs.mkdirSync(destDir, { recursive: true });
  if (!force && hasVerifiedCache(finalBinPath)) {
    const size = fs.statSync(finalBinPath).size;
    console.log(`  [${platform.key}] skip (cached, sha256 ok, ${formatMB(size)})`);
    return;
  }

  console.log(`  [${platform.key}] ${archiveAsset.browser_download_url}`);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `ripgrep-${version}-${platform.key}-`));
  const tmpArchive = path.join(tmpRoot, name);
  const extractDir = path.join(tmpRoot, 'extract');
  fs.mkdirSync(extractDir, { recursive: true });

  try {
    const shaText = await fetchText(shaAsset.browser_download_url, path.join(tmpRoot, shaName), { throughputGuard });
    const expectedHash = parseSha256(shaText, shaName);

    await downloadFile(archiveAsset.browser_download_url, tmpArchive, { throughputGuard });
    const actualHash = sha256File(tmpArchive);
    if (actualHash !== expectedHash) {
      throw new Error(`SHA256 mismatch for ${name}: expected ${expectedHash}, got ${actualHash}`);
    }

    await extractArchive(tmpArchive, platform.archiveExt, extractDir);
    const extractedBin = findFileRecursive(extractDir, platform.binFile);
    if (!extractedBin) {
      throw new Error(`No ${platform.binFile} found in ${name}`);
    }

    fs.copyFileSync(extractedBin, finalBinPath);
    if (!platform.binFile.endsWith('.exe')) {
      try { fs.chmodSync(finalBinPath, 0o755); } catch { }
    }
    fs.writeFileSync(`${finalBinPath}.sha256.bin`, sha256File(finalBinPath) + '\n');

    const size = fs.statSync(finalBinPath).size;
    console.log(`    -> ${finalBinPath} (${formatMB(size)}, sha256 ok)`);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

function promoteOnePlatform(version, platform) {
  const srcPath = path.join(UPDATES_DIR, version, platform.key, platform.binFile);
  const destDir = path.join(BIN_DIR, platform.key);
  const destPath = path.join(destDir, platform.binFile);

  if (!fs.existsSync(srcPath)) {
    console.warn(`  [${platform.key}] WARN: source missing, skipping (${srcPath})`);
    return;
  }

  fs.mkdirSync(destDir, { recursive: true });
  try {
    fs.copyFileSync(srcPath, destPath);
  } catch (err) {
    if (err.code === 'EBUSY' || err.code === 'ETXTBSY') {
      console.warn(`  [${platform.key}] WARN: target locked (probably running). Close the app and re-run, or copy manually:`);
      console.warn(`         cp "${srcPath}" "${destPath}"`);
      return;
    }
    throw err;
  }
  if (!platform.binFile.endsWith('.exe')) {
    try { fs.chmodSync(destPath, 0o755); } catch { }
  }

  try { fs.writeFileSync(path.join(destDir, '.version'), version + '\n'); } catch { }

  const size = fs.statSync(destPath).size;
  console.log(`  [${platform.key}] -> ${destPath} (${formatMB(size)})`);
}

function promoteToVendorBin(version, platforms = PLATFORMS) {
  console.log('');
  console.log('==> Promoting to apps/ripgrep-bin/ ...');
  for (const platform of platforms) {
    promoteOnePlatform(version, platform);
  }
}

async function downloadAll(meta, version, force, platforms = PLATFORMS) {
  for (const platform of platforms) {
    await downloadPlatform(meta, version, platform, { force });
  }
}

export function readPinnedVersion() {
  return readCachedVersion();
}

export async function ensurePlatform({ version, platformKey, force = false }) {
  const v = normalizeVersion(version);
  const platform = PLATFORMS.find((p) => p.key === platformKey);
  if (!platform) throw new Error(`Unknown platform key for ripgrep: ${platformKey}`);
  const meta = await fetchReleaseMeta(v);
  await downloadPlatform(meta, v, platform, { force, throughputGuard: true });
  promoteOnePlatform(v, platform);
}

export async function installPinnedPlatform(platformKey, { pin = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')), fetchImpl = fetch, platforms = PLATFORMS } = {}) {
  const version = normalizeVersion(pin.version ?? '');
  const platform = platforms.find((p) => p.key === platformKey);
  if (!platform) throw new Error(`Unknown platform key for ripgrep: ${platformKey}`);
  const asset = pin.runtimeAssets?.[platformKey];
  const label = `ripgrep ${version} ${platformKey} pinned archive`;
  const officialUrl = `https://github.com/${REPO}/releases/download/${version}/${archiveName(version, platform)}`;
  if (asset?.url !== officialUrl) throw new Error(`${label}: pin url ${asset?.url ?? '(none)'} is not ${officialUrl}`);

  const destDir = path.join(BIN_DIR, platformKey);
  if (fs.lstatSync(destDir, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`${destDir} is a symlink; refusing to stage ripgrep into it`);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `ripgrep-pinned-${platformKey}-`));
  const tmpArchive = path.join(tmpRoot, archiveName(version, platform));
  const extractDir = path.join(tmpRoot, 'extract');
  const tmpSuffix = `.pinned-${randomUUID()}`;
  const writes = [];
  try {
    await downloadFile(asset.url, tmpArchive, { fetchImpl });
    verifyFileSha256OrRemove(tmpArchive, asset.sha256, label);
    const size = fs.statSync(tmpArchive).size;
    if (asset.size != null && size !== asset.size) throw new Error(`Size mismatch for ${label}: expected ${asset.size}, got ${size}`);

    fs.mkdirSync(extractDir);
    await extractArchive(tmpArchive, platform.archiveExt, extractDir);
    const extractedBin = findFileRecursive(extractDir, platform.binFile);
    if (!extractedBin) throw new Error(`No ${platform.binFile} found in ${label}`);

    fs.mkdirSync(destDir, { recursive: true });
    const stagedBin = path.join(destDir, platform.binFile);
    const tmpBin = `${stagedBin}${tmpSuffix}`;
    const tmpMarker = path.join(destDir, `.version${tmpSuffix}`);
    writes.push(tmpBin, tmpMarker);
    fs.copyFileSync(extractedBin, tmpBin, fs.constants.COPYFILE_EXCL);
    if (!platform.binFile.endsWith('.exe')) fs.chmodSync(tmpBin, 0o755);
    fs.writeFileSync(tmpMarker, `${version}\n`, { flag: 'wx' });
    fs.renameSync(tmpBin, stagedBin);
    fs.renameSync(tmpMarker, path.join(destDir, '.version'));
    if (sha256File(stagedBin) !== sha256File(extractedBin)) throw new Error(`Staged ${stagedBin} differs from ${label}`);
    console.log(`  [${platformKey}] -> ${stagedBin} (${formatMB(fs.statSync(stagedBin).size)}, pinned sha256 ok)`);
    return stagedBin;
  } finally {
    for (const file of writes) fs.rmSync(file, { force: true });
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

async function main() {
  const { version: requestedVersion, force, help, platform } = parseArgs(process.argv.slice(2));
  if (help) {
    usage();
    return;
  }
  const targets = resolvePlatforms(platform);

  if (requestedVersion) {
    const version = normalizeVersion(requestedVersion);
    console.log(`==> Pinning ripgrep to ${version} (specified)...`);
    const meta = await fetchReleaseMeta(version);
    const releaseVersion = versionFromTag(meta.tag_name);
    if (releaseVersion !== version) {
      throw new Error(`Release tag mismatch: requested ${version}, got ${meta.tag_name}`);
    }
    await downloadAll(meta, version, force, targets);
    promoteToVendorBin(version, targets);
    saveCache(meta, version);
    console.log('');
    console.log('=== Done ===');
    console.log(`Version: ${version}`);
    console.log(`Output:  ${path.join(UPDATES_DIR, version)}`);
    console.log(`Bin:     ${BIN_DIR}`);
    return;
  }

  console.log(`==> Fetching latest stable release from GitHub (${REPO})...`);
  const meta = await fetchReleaseMeta(null);
  const latestVersion = versionFromTag(meta.tag_name);
  const cachedVersion = readCachedVersion();
  console.log(`    Latest: ${latestVersion} (${meta.tag_name})`);
  console.log(`    Stable: prerelease=${meta.prerelease}, draft=${meta.draft}`);
  console.log(`    Cached: ${cachedVersion ?? '(none)'}`);

  if (cachedVersion === latestVersion && !force && allUpdateBinariesExist(latestVersion)) {
    saveCache(meta, latestVersion);
    promoteToVendorBin(latestVersion, targets);
    console.log('==> Already up to date.');
    return;
  }

  console.log(`==> Downloading ${latestVersion}...`);
  await downloadAll(meta, latestVersion, force, targets);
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
