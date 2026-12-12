const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CACHE_SCHEMA_VERSION = 1;
const DEFAULT_MAX_CACHE_ENTRIES = 8;
const CACHE_KEY_DIR_RE = /^[a-f0-9]{64}$/i;
const NO_CACHE_ENV = 'CINDY_WINDOWS_DIRECTORY_PIN_NO_CACHE';
const CACHE_DIR_ENV = 'CINDY_WINDOWS_DIRECTORY_PIN_CACHE_DIR';
const ADDON_FILENAME = 'directory_pin.node';
const SHA256_FILENAME = `${ADDON_FILENAME}.sha256`;
const SOURCE_FILES = Object.freeze(['binding.gyp', 'pin.cc']);
const PE_MACHINE_BY_ARCH = Object.freeze({
  arm64: 0xaa64,
  x64: 0x8664,
  ia32: 0x014c,
});
const DEFAULT_CACHE_DIR = path.join(
  __dirname,
  '../../node_modules/.cache/cindy-windows-directory-pin',
);
const FALLBACK_CACHE_DIR = path.join(os.tmpdir(), 'cindy-windows-directory-pin-cache');

function normalizeArch(arch) {
  return String(arch ?? process.arch).trim().toLowerCase();
}

function sha256Buffer(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function isCacheDisabled(env = process.env) {
  const raw = String(env?.[NO_CACHE_ENV] ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

function resolveNodeGypVersion() {
  try {
    const manifestPath = require.resolve('node-gyp/package.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    return typeof manifest.version === 'string' && manifest.version ? manifest.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

function resolveMaxCacheEntries(options = {}) {
  const raw = options.maxCacheEntries;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 1) {
    return Math.floor(raw);
  }
  return DEFAULT_MAX_CACHE_ENTRIES;
}

function resolveCacheRootCandidates(options = {}) {
  const env = options.env ?? process.env;
  const explicitOption = typeof options.cacheDir === 'string' ? options.cacheDir.trim() : '';
  if (explicitOption) return [explicitOption];
  const explicitEnv = typeof env?.[CACHE_DIR_ENV] === 'string' ? env[CACHE_DIR_ENV].trim() : '';
  if (explicitEnv) return [explicitEnv];
  const primary = options.defaultCacheDir ?? DEFAULT_CACHE_DIR;
  const fallback = options.fallbackCacheDir ?? FALLBACK_CACHE_DIR;
  return primary === fallback ? [primary] : [primary, fallback];
}

function assertWindowsPeAddon(target, arch = process.arch) {
  const normalizedArch = normalizeArch(arch);
  const expectedMachine = PE_MACHINE_BY_ARCH[normalizedArch];
  if (expectedMachine === undefined) {
    throw new Error(`Unsupported Windows PE architecture: ${arch}`);
  }
  const bytes = Buffer.isBuffer(target) ? target : fs.readFileSync(target);
  if (bytes.length < 0x40 || bytes[0] !== 0x4d || bytes[1] !== 0x5a) {
    throw new Error('Invalid Windows PE addon: missing MZ header');
  }
  const peOffset = bytes.readUInt32LE(0x3c);
  if (peOffset < 0x40 || peOffset + 24 > bytes.length) {
    throw new Error(`Invalid Windows PE addon: truncated PE header at offset ${peOffset}`);
  }
  if (bytes.readUInt32LE(peOffset) !== 0x00004550) {
    throw new Error('Invalid Windows PE addon: missing PE signature');
  }
  const machine = bytes.readUInt16LE(peOffset + 4);
  if (machine !== expectedMachine) {
    throw new Error(
      `Windows PE machine mismatch for ${normalizedArch}: expected 0x${expectedMachine.toString(16)}, got 0x${machine.toString(16)}`,
    );
  }
  return { arch: normalizedArch, machine };
}

function computeWindowsDirectoryPinCacheKey(options = {}) {
  const normalizedArch = normalizeArch(options.arch ?? process.arch);
  const platform = String(options.platform ?? process.platform);
  const versions = options.versions ?? process.versions;
  const sourceDir = options.sourceDir ?? __dirname;
  const nodeGypVersion = String(options.nodeGypVersion ?? resolveNodeGypVersion());
  const bindingGypBytes = fs.readFileSync(path.join(sourceDir, 'binding.gyp'));
  const pinCcBytes = fs.readFileSync(path.join(sourceDir, 'pin.cc'));
  const hash = crypto.createHash('sha256');
  hash.update(
    JSON.stringify({
      schemaVersion: CACHE_SCHEMA_VERSION,
      platform,
      arch: normalizedArch,
      napi: String(versions?.napi ?? ''),
      modules: String(versions?.modules ?? ''),
      nodeGypVersion,
    }),
  );
  hash.update('\0binding.gyp\0');
  hash.update(String(bindingGypBytes.byteLength));
  hash.update('\0');
  hash.update(bindingGypBytes);
  hash.update('\0pin.cc\0');
  hash.update(String(pinCcBytes.byteLength));
  hash.update('\0');
  hash.update(pinCcBytes);
  return hash.digest('hex');
}

function writeBufferAtomically(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  try {
    fs.writeFileSync(tmpPath, content);
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
    }
    throw error;
  }
}

function purgeCacheEntryFiles(binaryPath, shaPath) {
  for (const filePath of [binaryPath, shaPath]) {
    try {
      fs.rmSync(filePath, { recursive: true, force: true });
    } catch {
    }
  }
  try {
    fs.rmdirSync(path.dirname(binaryPath));
  } catch {
  }
}

function touchCacheEntry(entryDir, binaryPath, shaPath) {
  const now = new Date();
  for (const target of [binaryPath, shaPath, entryDir]) {
    try {
      fs.utimesSync(target, now, now);
    } catch {
    }
  }
}

function readCacheEntryMtimeMs(entryDir) {
  let latest = -1;
  for (const target of [
    entryDir,
    path.join(entryDir, ADDON_FILENAME),
    path.join(entryDir, SHA256_FILENAME),
  ]) {
    try {
      const stat = fs.statSync(target);
      if (stat.mtimeMs > latest) latest = stat.mtimeMs;
    } catch {
    }
  }
  return latest;
}

function pruneCacheEntries(cacheRoot, activeCacheKey, maxEntries) {
  let dirents;
  try {
    dirents = fs.readdirSync(cacheRoot, { withFileTypes: true });
  } catch {
    return;
  }
  const normalizedActive = String(activeCacheKey).toLowerCase();
  const candidates = [];
  for (const dirent of dirents) {
    if (!dirent.isDirectory()) continue;
    if (!CACHE_KEY_DIR_RE.test(dirent.name)) continue;
    if (dirent.name.toLowerCase() === normalizedActive) continue;
    const entryDir = path.join(cacheRoot, dirent.name);
    candidates.push({
      name: dirent.name,
      entryDir,
      mtimeMs: readCacheEntryMtimeMs(entryDir),
    });
  }
  const keepOtherCount = Math.max(0, maxEntries - 1);
  if (candidates.length <= keepOtherCount) return;
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
  for (const stale of candidates.slice(keepOtherCount)) {
    try {
      fs.rmSync(stale.entryDir, { recursive: true, force: true });
    } catch {
    }
  }
}

function readValidatedCacheEntry(cacheRoot, cacheKey, normalizedArch) {
  const entryDir = path.join(cacheRoot, cacheKey);
  const binaryPath = path.join(entryDir, ADDON_FILENAME);
  const shaPath = path.join(entryDir, SHA256_FILENAME);
  const hasBinary = fs.existsSync(binaryPath);
  const hasSha = fs.existsSync(shaPath);
  if (!hasBinary && !hasSha) return null;
  if (!hasBinary || !hasSha) {
    purgeCacheEntryFiles(binaryPath, shaPath);
    return null;
  }
  try {
    const expectedDigest = fs.readFileSync(shaPath, 'utf8').trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(expectedDigest)) {
      purgeCacheEntryFiles(binaryPath, shaPath);
      return null;
    }
    const bytes = fs.readFileSync(binaryPath);
    if (sha256Buffer(bytes) !== expectedDigest) {
      purgeCacheEntryFiles(binaryPath, shaPath);
      return null;
    }
    assertWindowsPeAddon(bytes, normalizedArch);
    touchCacheEntry(entryDir, binaryPath, shaPath);
    return { bytes, binaryPath };
  } catch {
    purgeCacheEntryFiles(binaryPath, shaPath);
    return null;
  }
}

function persistCacheEntry(cacheRoots, cacheKey, bytes, logger, maxEntries = DEFAULT_MAX_CACHE_ENTRIES) {
  const digest = sha256Buffer(bytes);
  let lastError = null;
  for (const cacheRoot of cacheRoots) {
    const entryDir = path.join(cacheRoot, cacheKey);
    const binaryPath = path.join(entryDir, ADDON_FILENAME);
    const shaPath = path.join(entryDir, SHA256_FILENAME);
    try {
      writeBufferAtomically(binaryPath, bytes);
      try {
        writeBufferAtomically(shaPath, `${digest}\n`);
      } catch (shaError) {
        purgeCacheEntryFiles(binaryPath, shaPath);
        throw shaError;
      }
      pruneCacheEntries(cacheRoot, cacheKey, maxEntries);
      return binaryPath;
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError && logger && typeof logger.warn === 'function') {
    const message = lastError instanceof Error ? lastError.message : String(lastError);
    logger.warn(`[windows-directory-pin] cache write skipped (${message})`);
  }
  return null;
}

function buildWindowsDirectoryPin(destination, arch = process.arch, options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return;
  const normalizedArch = normalizeArch(arch);
  const env = options.env ?? process.env;
  const sourceDir = options.sourceDir ?? __dirname;
  const logger = options.logger ?? console;
  const cacheDisabled = isCacheDisabled(env);
  const cacheKey = computeWindowsDirectoryPinCacheKey({
    arch: normalizedArch,
    platform,
    versions: options.versions ?? process.versions,
    sourceDir,
    nodeGypVersion: options.nodeGypVersion,
  });
  const cacheRoots = cacheDisabled ? [] : resolveCacheRootCandidates(options);

  if (!cacheDisabled) {
    for (const cacheRoot of cacheRoots) {
      const cached = readValidatedCacheEntry(cacheRoot, cacheKey, normalizedArch);
      if (cached) {
        writeBufferAtomically(destination, cached.bytes);
        return {
          cacheHit: true,
          cacheKey,
          cachePath: cached.binaryPath,
          destination,
          arch: normalizedArch,
        };
      }
    }
  }

  const build = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-directory-pin-'));
  let builtBytes;
  try {
    for (const source of SOURCE_FILES) {
      fs.copyFileSync(path.join(sourceDir, source), path.join(build, source));
    }
    if (typeof options.runBuild === 'function') {
      options.runBuild(build, normalizedArch);
    } else {
      execFileSync(
        process.execPath,
        [require.resolve('node-gyp/bin/node-gyp.js'), 'rebuild', '--arch', normalizedArch],
        {
          cwd: build,
          windowsHide: true,
          stdio: 'inherit',
        },
      );
    }
    builtBytes = fs.readFileSync(path.join(build, 'build', 'Release', ADDON_FILENAME));
    assertWindowsPeAddon(builtBytes, normalizedArch);
    writeBufferAtomically(destination, builtBytes);
  } finally {
    fs.rmSync(build, { recursive: true, force: true });
  }

  const cachePath = cacheDisabled
    ? null
    : persistCacheEntry(
        cacheRoots,
        cacheKey,
        builtBytes,
        logger,
        resolveMaxCacheEntries(options),
      );

  return {
    cacheHit: false,
    cacheKey,
    cachePath,
    destination,
    arch: normalizedArch,
  };
}

module.exports = {
  CACHE_SCHEMA_VERSION,
  DEFAULT_MAX_CACHE_ENTRIES,
  NO_CACHE_ENV,
  CACHE_DIR_ENV,
  DEFAULT_CACHE_DIR,
  FALLBACK_CACHE_DIR,
  PE_MACHINE_BY_ARCH,
  assertWindowsPeAddon,
  buildWindowsDirectoryPin,
  computeWindowsDirectoryPinCacheKey,
};

if (require.main === module) {
  buildWindowsDirectoryPin(
    path.join(__dirname, '../../resources/tools/windows-directory-pin/directory_pin.node'),
  );
}
