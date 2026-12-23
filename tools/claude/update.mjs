#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { fetchJsonWithTimeout, downloadToFileWithTimeout, createDownloadProgressLogger } from '../shared/fetch-with-timeout.mjs';
import { verifyFileSha256OrRemove, normalizeExpectedSha256 } from '../shared/verify-sha256.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '../..');

const NPM_URL = 'https://registry.npmjs.org/@anthropic-ai/claude-code/latest';
const MANIFEST_URL = (version) => `https://downloads.claude.ai/claude-code-releases/${version}/manifest.json`;
const CACHE_FILE = path.join(__dirname, 'latest.json');
const UPDATES_DIR = path.join(__dirname, 'updates');
const BIN_DIR = path.join(PROJECT_ROOT, 'apps', 'claude-code-bin');

export const PLATFORMS = [
  { key: 'darwin-arm64', file: 'claude' },
  { key: 'darwin-x64', file: 'claude' },
  { key: 'linux-x64', file: 'claude' },
  { key: 'linux-arm64', file: 'claude' },
  { key: 'win32-x64', file: 'claude.exe' },
  { key: 'win32-arm64', file: 'claude.exe' },
];

async function fetchLatestMeta() {
  return fetchJsonWithTimeout(NPM_URL);
}

async function fetchMetaForVersion(version) {
  return fetchJsonWithTimeout(`https://registry.npmjs.org/@anthropic-ai/claude-code/${version}`);
}

async function fetchReleaseManifest(version) {
  return fetchJsonWithTimeout(MANIFEST_URL(version));
}

function checksumForPlatform(manifest, platformKey) {
  return normalizeExpectedSha256(manifest?.platforms?.[platformKey]?.checksum);
}

function makeChecksumResolver(version) {
  let manifestPromise = null;
  return async (platformKey) => {
    if (!manifestPromise) manifestPromise = fetchReleaseManifest(version);
    return checksumForPlatform(await manifestPromise, platformKey);
  };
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

async function saveCache(meta) {
  const version = meta.version;
  if (!version) throw new Error('Cannot pin Claude runtime assets without a version');
  const manifest = await fetchReleaseManifest(version);
  const runtimeAssets = Object.fromEntries(PLATFORMS.map(({ key, file }) => {
    const entry = manifest?.platforms?.[key];
    const sha256 = normalizeExpectedSha256(entry?.checksum);
    if (!sha256) throw new Error(`Cannot pin Claude ${version} ${key}: manifest checksum is missing`);
    return [key, {
      url: `https://downloads.claude.ai/claude-code-releases/${version}/${key}/${file}`,
      sha256,
      ...(typeof entry?.size === 'number' && entry.size > 0 ? { size: entry.size } : {}),
    }];
  }));
  fs.writeFileSync(CACHE_FILE, JSON.stringify({ ...meta, runtimeAssets }, null, 2) + '\n');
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
  return targets.every(({ key, file }) => isUsableCache(path.join(UPDATES_DIR, version, key, file)));
}

async function downloadBinary(version, platformKey, fileName, { force = false, throughputGuard = false, resolveExpectedSha256 = null } = {}) {
  const url = `https://downloads.claude.ai/claude-code-releases/${version}/${platformKey}/${fileName}`;
  const destDir = path.join(UPDATES_DIR, version, platformKey);
  const destPath = path.join(destDir, fileName);

  fs.mkdirSync(destDir, { recursive: true });

  if (!force && isUsableCache(destPath)) {
    if (resolveExpectedSha256) {
      const cachedHash = await resolveExpectedSha256(platformKey);
      if (!cachedHash) {
        throw new Error(`[${platformKey}] trusted sha256 not available for claude ${platformKey} v${version}: cannot verify cached binary (fail-closed)`);
      }
      verifyFileSha256OrRemove(destPath, cachedHash, `claude ${platformKey} binary v${version} (cached)`);
      const size = fs.statSync(destPath).size;
      console.log(`  [${platformKey}] skip (cached, sha256 ok, ${formatMB(size)})`);
      return;
    }
    const size = fs.statSync(destPath).size;
    console.log(`  [${platformKey}] skip (already exists, ${formatMB(size)})`);
    return;
  }

  if (!resolveExpectedSha256) {
    throw new Error(`[${platformKey}] no sha256 resolver — cannot download without trusted checksum source`);
  }
  const expectedSha256 = await resolveExpectedSha256(platformKey);
  if (!expectedSha256) {
    throw new Error(`[${platformKey}] trusted sha256 not available for claude ${platformKey} v${version}: manifest missing this platform. Refusing download (fail-closed).`);
  }

  console.log(`  [${platformKey}] ${url}`);
  const progress = createDownloadProgressLogger(platformKey);
  try {
    await downloadToFileWithTimeout(url, destPath, {}, {
      onProgress: progress.onProgress,
      minThroughputBytesPerSec: throughputGuard ? undefined : 0,
    });
  } finally {
    progress.finish();
  }

  verifyFileSha256OrRemove(destPath, expectedSha256, `claude ${platformKey} binary v${version}`);
  console.log(`    [${platformKey}] sha256 ok`);

  if (!fileName.endsWith('.exe')) {
    try { fs.chmodSync(destPath, 0o755); } catch { }
  }

  const size = fs.statSync(destPath).size;
  console.log(`    → ${destPath} (${formatMB(size)})`);
}

function promoteOnePlatform(version, key, file) {
  const srcPath = path.join(UPDATES_DIR, version, key, file);
  const destDir = path.join(BIN_DIR, key);
  const destPath = path.join(destDir, file);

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
  if (!file.endsWith('.exe')) {
    try { fs.chmodSync(destPath, 0o755); } catch { }
  }

  try { fs.writeFileSync(path.join(destDir, '.version'), version + '\n'); } catch { }

  const size = fs.statSync(destPath).size;
  console.log(`  [${key}] → ${destPath} (${formatMB(size)})`);
}

function promoteToVendorBin(version, platforms = PLATFORMS) {
  console.log('');
  console.log(`==> Promoting to apps/claude-code-bin/ ...`);
  for (const { key, file } of platforms) {
    promoteOnePlatform(version, key, file);
  }
}

export function readPinnedVersion() {
  return readCachedVersion();
}

export async function ensurePlatform({ version, platformKey, force = false }) {
  const entry = PLATFORMS.find((p) => p.key === platformKey);
  if (!entry) throw new Error(`Unknown platform key for claude: ${platformKey}`);
  await downloadBinary(version, platformKey, entry.file, {
    force,
    throughputGuard: true,
    resolveExpectedSha256: makeChecksumResolver(version),
  });
  promoteOnePlatform(version, platformKey, entry.file);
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
    console.log(`==> Pinning claude-code to ${requestedVersion} (specified)...`);
    const resolveExpectedSha256 = makeChecksumResolver(requestedVersion);
    for (const { key, file } of targets) {
      await downloadBinary(requestedVersion, key, file, { force, resolveExpectedSha256 });
    }
    promoteToVendorBin(requestedVersion, targets);
    await saveCache(await fetchMetaForVersion(requestedVersion));
    console.log('');
    console.log('=== Done ===');
    console.log(`Version: ${requestedVersion}`);
    console.log(`Output:  ${path.join(UPDATES_DIR, requestedVersion)}`);
    console.log(`Bin:     ${BIN_DIR}`);
    return;
  }

  console.log('==> Fetching latest version from npm registry...');
  const meta = await fetchLatestMeta();
  const latestVersion = meta.version;
  if (!latestVersion) throw new Error('No "version" field in npm metadata');

  const cachedVersion = readCachedVersion();
  console.log(`    Latest: ${latestVersion}`);
  console.log(`    Cached: ${cachedVersion ?? '(none)'}`);

  if (cachedVersion === latestVersion && !force && targetsExist(latestVersion, targets)) {
    await saveCache(meta);
    promoteToVendorBin(latestVersion, targets);
    console.log('==> Already up to date.');
    return;
  }

  console.log(`==> New version detected (${cachedVersion ?? 'none'} → ${latestVersion}), downloading...`);
  const resolveExpectedSha256 = makeChecksumResolver(latestVersion);
  for (const { key, file } of targets) {
    await downloadBinary(latestVersion, key, file, { force, resolveExpectedSha256 });
  }

  await saveCache(meta);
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
