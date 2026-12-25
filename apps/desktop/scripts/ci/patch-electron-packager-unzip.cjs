'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');

const ELECTRON_PACKAGER_UNZIP_RE = /[\\/]@electron[\\/]packager[\\/]dist[\\/]unzip(?:\.js)?$/i;
const UNZIP_REQUEST_HINT_RE = /(?:^|[\\/])unzip(?:\.js)?$/i;
const PATCHED_LOAD_MARKER = Symbol.for('cindy.electronPackagerUnzipPatch');
const MIN_PATCHED_NODE_MAJOR = 24;

function parseNodeMajor(nodeVersion) {
  const match = /^v?(\d+)/.exec(String(nodeVersion ?? '').trim());
  return match ? Number(match[1]) : Number.NaN;
}

function shouldPatchElectronPackagerUnzip(
  platform = process.platform,
  nodeVersion = process.versions.node,
) {
  if (platform !== 'win32') return false;
  const major = parseNodeMajor(nodeVersion);
  return Number.isFinite(major) && major >= MIN_PATCHED_NODE_MAJOR;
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

function resolveWindowsSystemTar(env = process.env, existsSync = fs.existsSync) {
  const candidate = path.win32.join(windowsSystemRoot(env), 'System32', 'tar.exe');
  return existsSync(candidate) ? candidate : null;
}

function isElectronPackagerUnzipPath(filePath) {
  return typeof filePath === 'string' && ELECTRON_PACKAGER_UNZIP_RE.test(filePath);
}

async function extractElectronZipWithSystemTar(zipPath, targetDir, options = {}) {
  const {
    env = process.env,
    existsSync = fs.existsSync,
    tarExecutable = resolveWindowsSystemTar(env, existsSync),
    spawnImpl = spawn,
    mkdirImpl = fs.promises.mkdir,
  } = options;

  if (!tarExecutable) {
    throw new Error('Windows System32 tar.exe was not found');
  }

  await mkdirImpl(targetDir, { recursive: true });

  await new Promise((resolve, reject) => {
    const child = spawnImpl(tarExecutable, ['-xf', zipPath, '-C', targetDir], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stderrChunks = [];
    const stdoutChunks = [];
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve();
    };
    if (child.stdout) {
      child.stdout.on('data', (chunk) => {
        stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
    }
    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
    }
    child.once('error', (error) => {
      finish(
        new Error(
          `Failed to spawn ${tarExecutable} to extract ${zipPath}: ${error.message}`,
          { cause: error },
        ),
      );
    });
    child.once('close', (code, signal) => {
      if (code === 0) {
        finish();
        return;
      }
      const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
      const stdout = Buffer.concat(stdoutChunks).toString('utf8').trim();
      const detail = stderr || stdout;
      const reason = signal ? `signal ${signal}` : `exit code ${code}`;
      finish(
        new Error(
          `${tarExecutable} failed to extract ${zipPath} (${reason})${detail ? `: ${detail}` : ''}`,
        ),
      );
    });
  });
}

function installElectronPackagerUnzipPatch(options = {}) {
  const {
    platform = process.platform,
    nodeVersion = process.versions.node,
    env = process.env,
    existsSync = fs.existsSync,
    moduleApi = Module,
    extractImpl = extractElectronZipWithSystemTar,
  } = options;

  if (!shouldPatchElectronPackagerUnzip(platform, nodeVersion)) {
    return { installed: false, reason: 'unsupported-runtime', tarExecutable: null, restore() {} };
  }

  const tarExecutable = resolveWindowsSystemTar(env, existsSync);
  if (!tarExecutable) {
    return { installed: false, reason: 'tar-missing', tarExecutable: null, restore() {} };
  }

  if (moduleApi._load && moduleApi._load[PATCHED_LOAD_MARKER]) {
    return { installed: true, reason: 'already-installed', tarExecutable, restore() {} };
  }

  const originalLoad = moduleApi._load;
  const originalExports = new Map();
  const extractElectronZip = (zipPath, targetDir) => extractImpl(zipPath, targetDir, {
    tarExecutable,
    env,
    existsSync,
  });

  const patchExports = (exportsObj) => {
    if (!exportsObj || typeof exportsObj !== 'object') return exportsObj;
    if (typeof exportsObj.extractElectronZip !== 'function') return exportsObj;
    if (exportsObj.extractElectronZip === extractElectronZip) return exportsObj;
    if (!originalExports.has(exportsObj)) {
      originalExports.set(exportsObj, exportsObj.extractElectronZip);
    }
    exportsObj.extractElectronZip = extractElectronZip;
    return exportsObj;
  };

  const cache = moduleApi._cache || require.cache;
  if (cache && typeof cache === 'object') {
    for (const [cacheKey, cachedModule] of Object.entries(cache)) {
      if (isElectronPackagerUnzipPath(cacheKey) && cachedModule && cachedModule.exports) {
        patchExports(cachedModule.exports);
      }
    }
  }

  const wrappedLoad = function patchedElectronPackagerUnzipLoad(request, parent, isMain) {
    const loaded = originalLoad.call(this, request, parent, isMain);
    if (typeof request !== 'string' || !UNZIP_REQUEST_HINT_RE.test(request)) {
      return loaded;
    }
    let resolvedPath = '';
    try {
      resolvedPath = moduleApi._resolveFilename(request, parent, isMain);
    } catch {
      return loaded;
    }
    if (isElectronPackagerUnzipPath(resolvedPath)) {
      return patchExports(loaded);
    }
    return loaded;
  };
  wrappedLoad[PATCHED_LOAD_MARKER] = true;
  moduleApi._load = wrappedLoad;

  const restore = () => {
    if (moduleApi._load === wrappedLoad) {
      moduleApi._load = originalLoad;
    }
    for (const [exportsObj, originalFn] of originalExports.entries()) {
      exportsObj.extractElectronZip = originalFn;
    }
    originalExports.clear();
  };

  return { installed: true, reason: 'installed', tarExecutable, restore };
}

if (module.parent && module.parent.id === 'internal/preload') {
  installElectronPackagerUnzipPatch();
}

module.exports = {
  ELECTRON_PACKAGER_UNZIP_RE,
  extractElectronZipWithSystemTar,
  installElectronPackagerUnzipPatch,
  isElectronPackagerUnzipPath,
  resolveWindowsSystemTar,
  shouldPatchElectronPackagerUnzip,
};
