#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { downloadDirDistFromCdn, downloadFromCdn } from './agent-binary-cdn-fallback.mjs';
import { missingDirDistFile, verifyDirDistManifest, writeDirDistManifest } from '../tools/shared/dir-dist-manifest.mjs';
import { sha256File } from '../tools/shared/verify-sha256.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const LFS_POINTER_HEADER = 'version https://git-lfs.github.com/spec/v1';
const MIN_EXPECTED_BYTES = 1024;

const KINDS = {
  claude: { binDir: 'claude-code-bin', base: 'claude', module: '../tools/claude/update.mjs' },
  codex: {
    binDir: 'codex-package-bin',
    base: 'codex',
    module: '../tools/codex-package/update.mjs',
    pinDir: 'codex-package',
    updateScript: 'codex-package',
    dirDist: true,
    relativeBinaryPath: (platformKey) => path.join('bin', binFileFor('codex', platformKey)),
    requiredDirDistFiles: (platformKey) => [
      'codex-package.json',
      path.join('bin', binFileFor('codex-code-mode-host', platformKey)),
      path.join('codex-path', binFileFor('rg', platformKey)),
    ],
  },
  ripgrep: { binDir: 'ripgrep-bin', base: 'rg', module: '../tools/ripgrep/update.mjs' },
  pi: {
    binDir: 'pi-bin',
    base: 'pi',
    module: '../tools/pi/update.mjs',
    dirDist: true,
  },
};

export const SUPPORTED_BINARY_KINDS = Object.freeze(Object.keys(KINDS));

const log = (msg) => console.log(`\x1b[36m[ensure-agent-binaries]\x1b[0m ${msg}`);
const warn = (msg) => console.log(`\x1b[33m[ensure-agent-binaries]\x1b[0m ${msg}`);

export function supportsCdnFallback(kind) {
  return KINDS[kind]?.dirDist !== true;
}

export function updateScriptForKind(kind) {
  const cfg = KINDS[kind];
  if (!cfg) throw new Error(`Unknown kind: ${kind} (known: ${Object.keys(KINDS).join(', ')})`);
  return cfg.updateScript ?? kind;
}

export function currentPlatformKey() {
  return `${process.platform}-${process.arch}`;
}

export function binFileFor(base, platformKey) {
  return platformKey.startsWith('win32') ? `${base}.exe` : base;
}

export function binaryRelativePathFor(kind, platformKey) {
  const cfg = KINDS[kind];
  if (!cfg) throw new Error(`Unknown kind: ${kind} (known: ${Object.keys(KINDS).join(', ')})`);
  return cfg.relativeBinaryPath?.(platformKey) ?? binFileFor(cfg.base, platformKey);
}

function requiredDirDistFilesFor(cfg, platformKey) {
  return typeof cfg.requiredDirDistFiles === 'function'
    ? cfg.requiredDirDistFiles(platformKey)
    : (cfg.requiredDirDistFiles ?? []);
}

export function readInstalledVersion(markerPath) {
  try {
    return fs.readFileSync(markerPath, 'utf8').trim() || null;
  } catch {
    return null;
  }
}

export function isValidBinary(absPath) {
  if (!fs.existsSync(absPath)) return false;
  let prefix = '';
  try {
    const fd = fs.openSync(absPath, 'r');
    try {
      const buffer = Buffer.alloc(64);
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0);
      prefix = buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
  if (prefix.startsWith(LFS_POINTER_HEADER)) return false;
  return fs.statSync(absPath).size >= MIN_EXPECTED_BYTES;
}

export function isValidDirDist(binDirPath, binPath, requiredFiles = []) {
  return isValidBinary(binPath)
    && missingDirDistFile(binDirPath, requiredFiles) === undefined
    && verifyDirDistManifest(binDirPath);
}

export function listSiblingWorktreeRoots(rootDir) {
  let out = '';
  try {
    out = execFileSync('git', ['-C', rootDir, 'worktree', 'list', '--porcelain'], {
      encoding: 'utf8',
      timeout: 10_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return [];
  }
  let selfReal = rootDir;
  try {
    selfReal = fs.realpathSync.native(rootDir);
  } catch {
  }
  const roots = [];
  for (const line of out.split('\n')) {
    if (!line.startsWith('worktree ')) continue;
    const raw = line.slice('worktree '.length).trim();
    if (!raw) continue;
    let real;
    try {
      real = fs.realpathSync.native(raw);
    } catch {
      continue;
    }
    if (real === selfReal) continue;
    roots.push(real);
  }
  return roots;
}

export function pinnedBinarySha256(kind, platformKey, binFile) {
  const cfg = KINDS[kind];
  if (!cfg) throw new Error(`Unknown kind: ${kind} (known: ${Object.keys(KINDS).join(', ')})`);
  try {
    const pin = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools', cfg.pinDir ?? kind, 'latest.json'), 'utf8'));
    const asset = pin.runtimeAssets?.[platformKey];
    if (!/^[0-9a-f]{64}$/.test(asset?.sha256 ?? '')) return null;
    return path.posix.basename(new URL(asset.url).pathname) === binFile ? asset.sha256 : null;
  } catch {
    return null;
  }
}

export function tryReuseFromSiblingWorktree({ candidates, binFile, version, destDir, expectedSha256 = null }) {
  for (const candidateDir of candidates) {
    const srcBin = path.join(candidateDir, binFile);
    if (readInstalledVersion(path.join(candidateDir, '.version')) !== version) continue;
    if (!isValidBinary(srcBin)) continue;
    const destBin = path.join(destDir, binFile);
    const tmpBin = `${destBin}.reuse-tmp`;
    try {
      fs.mkdirSync(destDir, { recursive: true });
      fs.copyFileSync(srcBin, tmpBin, fs.constants.COPYFILE_FICLONE);
      if (expectedSha256 && sha256File(tmpBin) !== expectedSha256) {
        fs.rmSync(tmpBin, { force: true });
        warn(`local copy does not match the pinned sha256, skipping: ${candidateDir}`);
        continue;
      }
      if (process.platform !== 'win32') fs.chmodSync(tmpBin, 0o755);
      fs.renameSync(tmpBin, destBin);
      fs.writeFileSync(path.join(destDir, '.version'), `${version}\n`);
      return candidateDir;
    } catch {
      try {
        fs.rmSync(tmpBin, { force: true });
      } catch {
      }
    }
  }
  return null;
}

export function tryReuseDirDistFromSiblingWorktree({
  candidates, binaryRelativePath, requiredFiles, version, destDir,
}) {
  for (const candidateDir of candidates) {
    let staging;
    let previous;
    try {
      if (readInstalledVersion(path.join(candidateDir, '.version')) !== version) continue;
      if (!isValidDirDist(candidateDir, path.join(candidateDir, binaryRelativePath), requiredFiles)) {
        warn(`local directory cache invalid, skipping: ${candidateDir}`);
        continue;
      }
      fs.mkdirSync(path.dirname(destDir), { recursive: true });
      staging = fs.mkdtempSync(`${destDir}.reuse-`);
      const next = path.join(staging, 'next');
      fs.cpSync(candidateDir, next, { recursive: true, mode: fs.constants.COPYFILE_FICLONE });
      if (readInstalledVersion(path.join(next, '.version')) !== version
        || !isValidDirDist(next, path.join(next, binaryRelativePath), requiredFiles)) {
        throw new Error('copied directory failed validation');
      }
      if (fs.existsSync(destDir)) {
        const backup = path.join(staging, 'previous');
        fs.renameSync(destDir, backup);
        previous = backup;
      }
      try {
        fs.renameSync(next, destDir);
      } catch (err) {
        if (previous) {
          fs.renameSync(previous, destDir);
          previous = undefined;
        }
        throw err;
      }
      previous = undefined;
      return candidateDir;
    } catch (err) {
      if (previous && fs.existsSync(previous)) {
        throw new Error(`Cannot restore previous runtime at ${previous}: ${err.message}`);
      }
      warn(`local directory reuse failed from ${candidateDir}: ${err.message}`);
    } finally {
      if (staging && !previous) {
        try { fs.rmSync(staging, { recursive: true, force: true }); } catch { }
      }
    }
  }
  return null;
}

export function ensureCodexPackageLauncher(packageDir, platformKey) {
  if (platformKey.startsWith('win32')) return;
  const launcher = fs.readFileSync(new URL('../tools/codex-package/codex-path-launcher.sh', import.meta.url), 'utf8');
  const destination = path.join(packageDir, 'codex-path', 'codex');
  if (fs.existsSync(destination)) {
    const existing = fs.readFileSync(destination, 'utf8');
    if (existing === launcher || existing.split(/\r?\n/)[1] !== launcher.split('\n')[1]) return;
  }
  const tempPath = `${destination}.launcher-${randomUUID()}`;
  try {
    fs.writeFileSync(tempPath, launcher, { encoding: 'utf8', mode: 0o755 });
    fs.chmodSync(tempPath, 0o755);
    fs.renameSync(tempPath, destination);
  } finally {
    fs.rmSync(tempPath, { force: true });
  }
  writeDirDistManifest(packageDir);
}

export async function ensureBinary(
  kind,
  platformKey = currentPlatformKey(),
  { force = false, dirDistCdnFallback = false } = {},
) {
  const cfg = KINDS[kind];
  if (!cfg) throw new Error(`Unknown kind: ${kind} (known: ${Object.keys(KINDS).join(', ')})`);

  const binaryRelativePath = binaryRelativePathFor(kind, platformKey);
  const binFile = path.basename(binaryRelativePath);
  const binDirPath = path.join(ROOT, 'apps', cfg.binDir, platformKey);
  const binPath = path.join(binDirPath, binaryRelativePath);
  const markerPath = path.join(binDirPath, '.version');
  const updateScript = updateScriptForKind(kind);

  const mod = await import(cfg.module);
  const requiredFiles = mod.requiredDirDistFiles ?? requiredDirDistFilesFor(cfg, platformKey);
  const version = mod.readPinnedVersion();
  if (!version) {
    throw new Error(
      `No pinned version found for ${kind} (tools/${cfg.pinDir ?? kind}/latest.json). ` +
        `Run "pnpm update:${updateScript}" first to pin a version.`,
    );
  }

  const presentAndValid = cfg.dirDist
    ? isValidDirDist(binDirPath, binPath, requiredFiles)
    : isValidBinary(binPath);
  if (!force && presentAndValid && readInstalledVersion(markerPath) === version) {
    if (kind === 'codex') ensureCodexPackageLauncher(binDirPath, platformKey);
    log(`${kind} ${platformKey}: already present @ ${version}, skip`);
    return binPath;
  }
  if (!presentAndValid && cfg.dirDist && fs.existsSync(binPath)) {
    const missing = missingDirDistFile(binDirPath, requiredFiles);
    if (missing) warn(`${kind} ${platformKey}: missing required file: ${path.join(binDirPath, missing)}; repairing`);
  }

  let reusedFrom = null;
  if (!force) {
    const reuseOptions = {
      candidates: listSiblingWorktreeRoots(ROOT).map((root) =>
        path.join(root, 'apps', cfg.binDir, platformKey),
      ),
      binFile,
      version,
      destDir: binDirPath,
    };
    reusedFrom = cfg.dirDist
      ? tryReuseDirDistFromSiblingWorktree({
        ...reuseOptions,
        binaryRelativePath,
        requiredFiles,
      })
      : tryReuseFromSiblingWorktree({
        ...reuseOptions,
        expectedSha256: pinnedBinarySha256(kind, platformKey, binFile),
      });
    if (reusedFrom) {
      log(`${kind} ${platformKey}: reused local copy @ ${version} from ${reusedFrom}`);
    }
  }

  if (!reusedFrom) {
    log(`${kind} ${platformKey}: ensuring pinned version ${version}...`);
    try {
      await mod.ensurePlatform({ version, platformKey, force });
    } catch (upstreamErr) {
      const useDirDistCdn = cfg.dirDist === true && dirDistCdnFallback;
      if (!supportsCdnFallback(kind) && !useDirDistCdn) {
        throw new Error(
          `Failed to download ${kind} ${platformKey}@${version} from upstream: ${upstreamErr.message}. ` +
            `This runtime is a directory distribution, so the single-binary CDN fallback is unsafe. ` +
            `Run "pnpm update:${updateScript}" manually or check network availability.`,
        );
      }
      warn(`${kind} ${platformKey}: upstream failed/slow (${upstreamErr.message}); falling back to CDN...`);
      try {
        if (useDirDistCdn) {
          await downloadDirDistFromCdn({
            kind,
            version,
            platformKey,
            destDir: binDirPath,
            unpack: mod.unpackCdnDist,
            validate: (dir) => isValidDirDist(dir, path.join(dir, binaryRelativePath), requiredFiles),
          });
          log(`${kind} ${platformKey}: CDN fallback ok @ ${version} (archive sha256 verified)`);
        } else {
          const r = await downloadFromCdn({ kind, version, platformKey, binPath });
          try { fs.writeFileSync(markerPath, version + '\n'); } catch { }
          log(`${kind} ${platformKey}: CDN fallback ok @ ${version} (gzVerified=${r.gzVerified}, binaryVerified=${r.binaryVerified})`);
        }
      } catch (cdnErr) {
        throw new Error(
          `Failed to download ${kind} ${platformKey}@${version} from both upstream and CDN fallback:\n` +
            `  upstream: ${upstreamErr.message}\n` +
            `  CDN:      ${cdnErr.message}\n` +
            `  Fix: run "pnpm update:${updateScript}" manually, or check network / CDN availability.`,
        );
      }
    }
  }

  const installed = readInstalledVersion(markerPath);
  const finalValid = cfg.dirDist
    ? isValidDirDist(binDirPath, binPath, requiredFiles)
    : isValidBinary(binPath);
  if (!finalValid || installed !== version) {
    throw new Error(
      `${kind} ${platformKey}: ensure failed — expected ${version} at ${binPath} but installed marker is ${installed ?? '(none)'}. ` +
        `The previous binary may be locked (app running); close it and retry, or run "pnpm update:${updateScript}".`,
    );
  }
  if (kind === 'codex') ensureCodexPackageLauncher(binDirPath, platformKey);
  return binPath;
}

function parseArgs(argv) {
  const args = { kinds: null, platform: null, force: false, bestEffort: false };
  for (const a of argv) {
    if (a === '--force' || a === '-f') args.force = true;
    else if (a === '--best-effort') args.bestEffort = true;
    else if (a.startsWith('--kinds=')) args.kinds = a.slice('--kinds='.length);
    else if (a.startsWith('--platform=')) args.platform = a.slice('--platform='.length);
  }
  return args;
}

async function main() {
  const { kinds, platform, force, bestEffort } = parseArgs(process.argv.slice(2));
  const kindList = kinds
    ? kinds.split(',').map((k) => k.trim()).filter(Boolean)
    : SUPPORTED_BINARY_KINDS;
  const platformKey = !platform || platform === 'current' ? currentPlatformKey() : platform;

  if (bestEffort && process.env.XDT_SKIP_AGENT_BIN_INSTALL) {
    log(`skipped via XDT_SKIP_AGENT_BIN_INSTALL (${kindList.join(', ')}).`);
    return;
  }

  let failures = 0;
  for (const kind of kindList) {
    if (bestEffort) {
      try {
        await ensureBinary(kind, platformKey, { force });
      } catch (err) {
        failures++;
        warn(`${kind} ${platformKey}: ${err.message}`);
      }
    } else {
      await ensureBinary(kind, platformKey, { force });
    }
  }

  if (bestEffort && failures > 0) {
    warn(
      `${failures}/${kindList.length} agent 二进制未就位（best-effort，不阻断）。` +
        `首次桌面端 dev 启动会在 ensure-dev-runtime-assets 里重试，或手动 pnpm install:<kind>。`,
    );
    return;
  }
  log(`done (${kindList.join(', ')} @ ${platformKey}).`);
}

const isMain = import.meta.url === pathToFileURL(process.argv[1] ?? '').href;
if (isMain) {
  main().catch((err) => {
    console.error(`\x1b[31m[ensure-agent-binaries]\x1b[0m ${err.message ?? err}`);
    process.exit(1);
  });
}
