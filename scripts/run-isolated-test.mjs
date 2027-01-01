#!/usr/bin/env node

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { withNodeTestBudget } from "./shared/node-test-budget.mjs";
import { resolvePnpmInvocation, resolveWindowsPnpmThroughCmd } from "./shared/pnpm-invocation.mjs";

export const EXIT_ISOLATION_STOP = 78;
export const EXIT_CLEANUP_INCOMPLETE = 79;
export const SANDBOX_MARKER_FILENAME = ".cindy-isolated-sandbox.json";
export const HEAVY_DIR_NAMES = new Set(["node_modules", "offline-deps"]);
export const HEAVY_FILE_NAMES = new Set(["deps.tar"]);
const SANDBOX_MARKER_SCHEMA = "cindy-isolated-sandbox";
const SANDBOX_MARKER_VERSION = 1;
const SANDBOX_MARKER_MAX_BYTES = 4096;
const SANDBOX_MARKER_PAYLOAD = `${JSON.stringify({
  schema: SANDBOX_MARKER_SCHEMA,
  version: SANDBOX_MARKER_VERSION,
})}\n`;
const SANDBOX_ISOLATION_ERROR_CODES = new Set([
  "ISOLATION_INVALID_SANDBOX",
  "ISOLATION_UNOWNED_SANDBOX",
]);
const COMPILE_CACHE_PATH = path.join("tmp", "node-compile-cache");
export const TSX_CACHE_DIR_NAME = `tsx-${process.geteuid ? process.geteuid() : os.userInfo().username}`;
export const STRIPPED_ENV_KEYS = new Set([
  "LC_ALL",
  "LC_CTYPE",
  "SSH_AUTH_SOCK",
  "XDT_OFFICIAL_SHARED_PROFILE",
]);
const RESERVED_ISOLATION_ENV_KEYS = new Set([
  "HOME",
  "USERPROFILE",
  "TMPDIR",
  "TEMP",
  "TMP",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "NODE_COMPILE_CACHE",
  "TSX_DISABLE_CACHE",
]);
const WINDOWS_SHIM_EXTENSIONS = new Set([".cmd", ".bat"]);
const WINDOWS_CORE_ENV_KEYS = new Set(["SYSTEMROOT", "COMSPEC", "PATHEXT", "WINDIR"]);

function isGitEnvKey(key, platform = process.platform) {
  return platform === "win32" ? key.toUpperCase().startsWith("GIT_") : key.startsWith("GIT_");
}

function isStrippedEnvKey(key, platform = process.platform) {
  return platform === "win32"
    ? STRIPPED_ENV_KEYS.has(key.toUpperCase())
    : STRIPPED_ENV_KEYS.has(key);
}

function isReservedIsolationEnvKey(key, platform = process.platform) {
  return platform === "win32"
    ? RESERVED_ISOLATION_ENV_KEYS.has(key.toUpperCase())
    : RESERVED_ISOLATION_ENV_KEYS.has(key);
}

export function findInheritedGitEnvKeys(env = process.env, { platform = process.platform } = {}) {
  return Object.keys(env)
    .filter((key) => isGitEnvKey(key, platform))
    .sort();
}

export function buildIsolatedEnv({
  sandboxRoot,
  baseEnv = process.env,
  strictGitEnv = true,
  extraPath = [],
  extraEnv = {},
  tsxCache = false,
  platform = process.platform,
}) {
  const inheritedGitKeys = findInheritedGitEnvKeys(baseEnv, { platform });
  if (strictGitEnv && inheritedGitKeys.length > 0) {
    const err = new Error(`inherited GIT_* variables: ${inheritedGitKeys.join(", ")}`);
    err.code = "ISOLATION_GIT_ENV";
    throw err;
  }

  const root = path.resolve(sandboxRoot);
  const homeDir = path.join(root, "home");
  const tmpDir = path.join(root, "tmp");
  const xdgCache = path.join(root, "xdg-cache");
  const xdgConfig = path.join(root, "xdg-config");
  const xdgData = path.join(root, "xdg-data");
  const compileCache = path.join(root, COMPILE_CACHE_PATH);

  const pathSep = platform === "win32" ? ";" : ":";
  const defaultPath = platform === "win32" ? "" : "/usr/bin:/bin";
  const inheritedPath = baseEnv.PATH || baseEnv.Path || defaultPath;
  const pathParts = [];
  for (const dir of [...extraPath, ...inheritedPath.split(pathSep)]) {
    if (dir && !pathParts.includes(dir)) pathParts.push(dir);
  }

  const nextEnv = {
    PATH: pathParts.join(pathSep),
    HOME: homeDir,
    USERPROFILE: homeDir,
    TMPDIR: tmpDir,
    TEMP: tmpDir,
    TMP: tmpDir,
    XDG_CACHE_HOME: xdgCache,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_DATA_HOME: xdgData,
    NODE_COMPILE_CACHE: compileCache,
    ...(tsxCache ? {} : { TSX_DISABLE_CACHE: "1" }),
    LANG: baseEnv.LANG || "C.UTF-8",
    CI: "1",
  };

  if (platform === "win32") {
    for (const [key, value] of Object.entries(baseEnv)) {
      if (value && WINDOWS_CORE_ENV_KEYS.has(key.toUpperCase())) {
        nextEnv[key] = value;
      }
    }
  }

  for (const [key, value] of Object.entries(extraEnv)) {
    if (isGitEnvKey(key, platform)) {
      const err = new Error(`forbidden GIT_* override: ${key}`);
      err.code = "ISOLATION_GIT_ENV";
      throw err;
    }
    if (isStrippedEnvKey(key, platform)) {
      const err = new Error(`forbidden environment override: ${key}`);
      err.code = "ISOLATION_FORBIDDEN_ENV";
      throw err;
    }
    if (isReservedIsolationEnvKey(key, platform)) {
      const err = new Error(`reserved isolation variable cannot be overridden: ${key}`);
      err.code = "ISOLATION_FORBIDDEN_ENV";
      throw err;
    }
    nextEnv[key] = String(value);
  }

  return {
    env: nextEnv,
    dirs: [homeDir, tmpDir, xdgCache, xdgConfig, xdgData, compileCache],
  };
}

function makeWritableNoFollow(targetPath) {
  let st;
  try {
    st = fs.lstatSync(targetPath);
  } catch {
    return;
  }
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    try {
      fs.chmodSync(targetPath, st.mode | 0o700);
    } catch {}
    let entries = [];
    try {
      entries = fs.readdirSync(targetPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      makeWritableNoFollow(path.join(targetPath, entry.name));
    }
    return;
  }
  try {
    fs.chmodSync(targetPath, st.mode | 0o600);
  } catch {}
}

function removeNoFollow(targetPath) {
  let st;
  try {
    st = fs.lstatSync(targetPath);
  } catch (err) {
    if (err?.code === "ENOENT") return;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new Error(`refusing to follow symlink during cleanup: ${targetPath}`);
  }
  const parentDir = path.dirname(targetPath);
  try {
    const pst = fs.lstatSync(parentDir);
    if ((pst.mode & 0o200) === 0) fs.chmodSync(parentDir, pst.mode | 0o700);
  } catch {}
  try {
    fs.rmSync(targetPath, { recursive: true, force: true });
  } catch {
    makeWritableNoFollow(targetPath);
    fs.rmSync(targetPath, { recursive: true, force: true, maxRetries: 3 });
  }
}

function readDirectoryRestoringAccess(dirPath, { restore = true } = {}) {
  if (restore) {
    const st = fs.lstatSync(dirPath);
    if (!st.isSymbolicLink() && st.isDirectory() && (st.mode & 0o700) !== 0o700) {
      fs.chmodSync(dirPath, st.mode | 0o700);
    }
  }
  return fs.readdirSync(dirPath, { withFileTypes: true });
}

function createIsolationError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

export function isFilesystemRoot(targetPath, pathImpl = path) {
  const resolved = pathImpl.resolve(targetPath);
  return pathImpl.parse(resolved).root === resolved;
}

function sameResolvedPath(a, b, platform = process.platform) {
  return platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function resolvePhysicalPath(targetPath, platform = process.platform) {
  const pathImpl = platform === "win32" ? path.win32 : path;
  const resolved = pathImpl.resolve(targetPath);
  const tail = [];
  let cursor = resolved;
  for (;;) {
    try {
      const real = fs.realpathSync(cursor);
      return tail.length > 0 ? pathImpl.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = pathImpl.dirname(cursor);
      if (parent === cursor) return resolved;
      tail.push(pathImpl.basename(cursor));
      cursor = parent;
    }
  }
}

function isPathWithinDirectory(targetPath, dirPath, platform = process.platform) {
  const pathImpl = platform === "win32" ? path.win32 : path;
  const resolvedTarget = resolvePhysicalPath(targetPath, platform);
  const resolvedDir = resolvePhysicalPath(dirPath, platform);
  const comparableTarget = platform === "win32" ? resolvedTarget.toLowerCase() : resolvedTarget;
  const comparableDir = platform === "win32" ? resolvedDir.toLowerCase() : resolvedDir;
  const rel = pathImpl.relative(comparableDir, comparableTarget);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${pathImpl.sep}`) && !pathImpl.isAbsolute(rel))
  );
}

function readBigIntLstat(targetPath) {
  try {
    return fs.lstatSync(targetPath, { bigint: true });
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
}

function hasReliableFileIdentity(stat) {
  return Boolean(
    stat &&
      typeof stat.dev === "bigint" &&
      stat.dev !== 0n &&
      typeof stat.ino === "bigint" &&
      stat.ino !== 0n,
  );
}

function sameFileIdentity(a, b) {
  return (
    hasReliableFileIdentity(a) &&
    hasReliableFileIdentity(b) &&
    a.dev === b.dev &&
    a.ino === b.ino
  );
}

function isProtectedHostDirectory(resolvedPath, existingStat = null, platform = process.platform) {
  const protectedDirs = [];
  for (const candidate of [os.tmpdir(), os.homedir()]) {
    if (!candidate) continue;
    const resolvedCandidate = path.resolve(candidate);
    if (sameResolvedPath(resolvedPath, resolvedCandidate, platform)) return true;
    protectedDirs.push(resolvedCandidate);
  }
  if (!existingStat || existingStat.isSymbolicLink() || !existingStat.isDirectory()) return false;
  if (!hasReliableFileIdentity(existingStat)) return false;
  for (const candidate of protectedDirs) {
    try {
      const candidateStat = fs.statSync(candidate, { bigint: true });
      if (sameFileIdentity(candidateStat, existingStat)) {
        return true;
      }
    } catch {}
  }
  return false;
}

function inspectSandboxMarker(root) {
  const markerPath = path.join(root, SANDBOX_MARKER_FILENAME);
  let st;
  try {
    st = fs.lstatSync(markerPath);
  } catch (err) {
    if (err?.code === "ENOENT") return { valid: false, reason: "missing" };
    throw createIsolationError(
      "ISOLATION_INVALID_SANDBOX",
      `cannot inspect sandbox marker in ${root} (${err?.code ?? "UNKNOWN"})`,
    );
  }
  if (st.isSymbolicLink() || !st.isFile() || st.size === 0 || st.size > SANDBOX_MARKER_MAX_BYTES) {
    return { valid: false, reason: "invalid" };
  }
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd;
  let raw;
  try {
    fd = fs.openSync(markerPath, openFlags);
    if (!fs.fstatSync(fd).isFile()) return { valid: false, reason: "invalid" };
    raw = fs.readFileSync(fd, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return { valid: false, reason: "missing" };
    if (err?.code === "ELOOP") return { valid: false, reason: "invalid" };
    throw createIsolationError(
      "ISOLATION_INVALID_SANDBOX",
      `cannot read sandbox marker in ${root} (${err?.code ?? "UNKNOWN"})`,
    );
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
  try {
    const parsed = JSON.parse(raw);
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      parsed.schema === SANDBOX_MARKER_SCHEMA &&
      parsed.version === SANDBOX_MARKER_VERSION
    ) {
      return { valid: true, reason: "ok" };
    }
  } catch {}
  return { valid: false, reason: "invalid" };
}

function hasValidSandboxMarker(root) {
  return inspectSandboxMarker(root).valid;
}

function writeSandboxMarker(root) {
  const markerPath = path.join(root, SANDBOX_MARKER_FILENAME);
  const openFlags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);
  let fd;
  try {
    fd = fs.openSync(markerPath, openFlags, 0o600);
    fs.writeFileSync(fd, SANDBOX_MARKER_PAYLOAD, "utf8");
  } catch (err) {
    throw createIsolationError(
      "ISOLATION_INVALID_SANDBOX",
      `cannot initialize sandbox marker in ${root}: ${err?.message ?? err}`,
    );
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function inspectSandboxForPrepare(sandboxRoot) {
  const root = path.resolve(sandboxRoot);
  if (isFilesystemRoot(root)) {
    throw createIsolationError(
      "ISOLATION_INVALID_SANDBOX",
      `refusing to use filesystem root as sandbox: ${root}`,
    );
  }
  let st;
  try {
    st = readBigIntLstat(root);
  } catch (err) {
    throw createIsolationError(
      "ISOLATION_INVALID_SANDBOX",
      `cannot inspect sandbox path ${root}: ${err?.message ?? err}`,
    );
  }
  if (isProtectedHostDirectory(root, st)) {
    throw createIsolationError(
      "ISOLATION_INVALID_SANDBOX",
      `refusing to use host directory as sandbox: ${root}`,
    );
  }
  if (!st) return { root, state: "missing" };
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw createIsolationError(
      "ISOLATION_INVALID_SANDBOX",
      `sandbox root must be a physical directory: ${root}`,
    );
  }
  if (hasValidSandboxMarker(root)) return { root, state: "reused" };
  let entries;
  try {
    entries = fs.readdirSync(root);
  } catch (err) {
    throw createIsolationError(
      "ISOLATION_INVALID_SANDBOX",
      `cannot read sandbox directory ${root}: ${err?.message ?? err}`,
    );
  }
  if (entries.length === 0) return { root, state: "empty" };
  throw createIsolationError(
    "ISOLATION_UNOWNED_SANDBOX",
    `refusing to use existing non-empty directory without sandbox marker (${SANDBOX_MARKER_FILENAME}): ${root}`,
  );
}

export function prepareSandboxDirectory(sandboxRoot) {
  const inspected = inspectSandboxForPrepare(sandboxRoot);
  if (inspected.state === "missing") {
    try {
      fs.mkdirSync(path.dirname(inspected.root), { recursive: true });
      fs.mkdirSync(inspected.root, { mode: 0o700 });
    } catch (err) {
      throw createIsolationError(
        "ISOLATION_INVALID_SANDBOX",
        `cannot create sandbox directory ${inspected.root}: ${err?.message ?? err}`,
      );
    }
    writeSandboxMarker(inspected.root);
    return { root: inspected.root, status: "created" };
  }
  if (inspected.state === "empty") {
    writeSandboxMarker(inspected.root);
    return { root: inspected.root, status: "adopted" };
  }
  return { root: inspected.root, status: "reused" };
}

function assertOwnedSandboxDirectory(sandboxRoot, expectedIdentity = null) {
  const root = path.resolve(sandboxRoot);
  if (isFilesystemRoot(root)) {
    throw createIsolationError(
      "ISOLATION_INVALID_SANDBOX",
      `refusing to clean filesystem root: ${root}`,
    );
  }
  let st;
  try {
    st = fs.lstatSync(root, { bigint: true });
  } catch (err) {
    throw createIsolationError(
      "ISOLATION_INVALID_SANDBOX",
      `sandbox root is unavailable for cleanup: ${root} (${err?.code ?? "UNKNOWN"})`,
    );
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw createIsolationError(
      "ISOLATION_INVALID_SANDBOX",
      `sandbox root must be a physical directory: ${root}`,
    );
  }
  if (isProtectedHostDirectory(root, st)) {
    throw createIsolationError(
      "ISOLATION_INVALID_SANDBOX",
      `refusing to clean host directory: ${root}`,
    );
  }
  if (
    expectedIdentity &&
    hasReliableFileIdentity(expectedIdentity) &&
    !sameFileIdentity(st, expectedIdentity)
  ) {
    throw createIsolationError(
      "ISOLATION_INVALID_SANDBOX",
      `sandbox root identity changed during execution: ${root}`,
    );
  }
  if (!hasValidSandboxMarker(root)) {
    throw createIsolationError(
      "ISOLATION_UNOWNED_SANDBOX",
      `refusing to clean directory without sandbox marker (${SANDBOX_MARKER_FILENAME}): ${root}`,
    );
  }
  return root;
}

function removeOwnedSandboxDirectory(sandboxRoot, { expectedIdentity = null } = {}) {
  const root = path.resolve(sandboxRoot);
  let st;
  try {
    st = readBigIntLstat(root);
  } catch (err) {
    throw createIsolationError(
      "ISOLATION_INVALID_SANDBOX",
      `cannot inspect sandbox for removal: ${root} (${err?.code ?? "UNKNOWN"})`,
    );
  }
  if (!st) return { removedRoot: root, alreadyMissing: true };
  assertOwnedSandboxDirectory(root, expectedIdentity);
  removeNoFollow(root);
  return { removedRoot: root };
}

function assertSafeReceiptPath(receiptPath, sandboxRoot, cleanup) {
  let st;
  try {
    st = readBigIntLstat(receiptPath);
  } catch (err) {
    throw createIsolationError(
      "ISOLATION_INVALID_SANDBOX",
      `cannot inspect --receipt path ${receiptPath}: ${err?.message ?? err}`,
    );
  }
  if (st?.isSymbolicLink()) {
    throw createIsolationError(
      "ISOLATION_INVALID_SANDBOX",
      `--receipt cannot be a symbolic link: ${receiptPath}`,
    );
  }
  const markerPath = path.join(sandboxRoot, SANDBOX_MARKER_FILENAME);
  if (
    sameResolvedPath(
      resolvePhysicalPath(receiptPath),
      resolvePhysicalPath(markerPath),
    )
  ) {
    throw createIsolationError(
      "ISOLATION_INVALID_SANDBOX",
      `--receipt cannot overwrite sandbox marker: ${receiptPath}`,
    );
  }
  if (st) {
    let markerStat = null;
    try {
      markerStat = readBigIntLstat(markerPath);
    } catch {}
    if (sameFileIdentity(st, markerStat)) {
      throw createIsolationError(
        "ISOLATION_INVALID_SANDBOX",
        `--receipt cannot overwrite sandbox marker: ${receiptPath}`,
      );
    }
  }
  if (cleanup === "all" && isPathWithinDirectory(receiptPath, sandboxRoot)) {
    throw createIsolationError(
      "ISOLATION_INVALID_SANDBOX",
      `--receipt cannot be inside sandbox when --cleanup all is used: ${receiptPath}`,
    );
  }
}

function writeReceiptNoFollow(receiptPath, payload, sandboxRoot) {
  fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
  const openFlags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    (fs.constants.O_NOFOLLOW ?? 0);
  const markerPath = path.join(sandboxRoot, SANDBOX_MARKER_FILENAME);
  let fd;
  try {
    fd = fs.openSync(receiptPath, openFlags, 0o600);
    const receiptStat = fs.fstatSync(fd, { bigint: true });
    if (!receiptStat.isFile()) {
      throw createIsolationError(
        "ISOLATION_INVALID_SANDBOX",
        `--receipt must be a regular file: ${receiptPath}`,
      );
    }
    let markerStat = null;
    try {
      markerStat = readBigIntLstat(markerPath);
    } catch {}
    if (sameFileIdentity(receiptStat, markerStat)) {
      throw createIsolationError(
        "ISOLATION_INVALID_SANDBOX",
        `--receipt cannot overwrite sandbox marker: ${receiptPath}`,
      );
    }
    fs.ftruncateSync(fd, 0);
    fs.writeFileSync(fd, payload, "utf8");
  } catch (err) {
    if (err?.code === "ELOOP") {
      throw createIsolationError(
        "ISOLATION_INVALID_SANDBOX",
        `--receipt cannot be a symbolic link: ${receiptPath}`,
      );
    }
    throw err;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

export function slimSandboxDirectory(
  sandboxRoot,
  { dryRun = false, tsxCacheOnly = false, expectedIdentity = null } = {},
) {
  const root = assertOwnedSandboxDirectory(sandboxRoot, expectedIdentity);
  const compileCache = path.join(root, COMPILE_CACHE_PATH);
  const removed = [];
  const failed = [];
  const stack = [root];
  const tryRemove = (target) => {
    if (dryRun) return true;
    try {
      removeNoFollow(target);
      return true;
    } catch (err) {
      failed.push({ path: target, code: err?.code ?? "UNKNOWN" });
      return false;
    }
  };

  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = readDirectoryRestoringAccess(current, { restore: !dryRun && !tsxCacheOnly });
    } catch (err) {
      if (!tsxCacheOnly) failed.push({ path: current, code: err?.code ?? "UNKNOWN" });
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        const heavy = HEAVY_DIR_NAMES.has(entry.name) || fullPath === compileCache;
        if (entry.name === TSX_CACHE_DIR_NAME || (heavy && !tsxCacheOnly)) {
          if (!tryRemove(fullPath)) continue;
          removed.push({ kind: "dir", path: fullPath });
          continue;
        }
        if (heavy || entry.name === ".git") continue;
        stack.push(fullPath);
      } else if (!tsxCacheOnly && entry.isFile() && HEAVY_FILE_NAMES.has(entry.name)) {
        if (!tryRemove(fullPath)) continue;
        removed.push({ kind: "file", path: fullPath });
      }
    }
  }

  removed.sort((a, b) => a.path.localeCompare(b.path));
  failed.sort((a, b) => a.path.localeCompare(b.path));
  return { root, dryRun, removed, failed };
}

function dropTsxCaches(sandboxRoot, { expectedIdentity = null } = {}) {
  return slimSandboxDirectory(sandboxRoot, { tsxCacheOnly: true, expectedIdentity });
}

export function cloneDirectoryCow(sourceDir, destDir, { platform = process.platform } = {}) {
  if (platform !== "darwin") {
    throw new Error(`strict APFS copy-on-write clone requires macOS (current: ${platform})`);
  }
  const src = path.resolve(sourceDir);
  const dst = path.resolve(destDir);
  if (fs.existsSync(dst)) {
    throw new Error(`clone destination already exists: ${dst}`);
  }
  const srcStat = fs.lstatSync(src);
  if (srcStat.isSymbolicLink() || !srcStat.isDirectory()) {
    throw new Error(`clone source must be a physical directory: ${src}`);
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  execFileSync("/bin/cp", ["-cR", src, dst], { stdio: "pipe" });
  return dst;
}

function findWindowsExecutable(bin, env, cwd, exists) {
  const extension = path.win32.extname(bin).toLowerCase();
  const pathExt = (env.PATHEXT || ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map((ext) => ext.toLowerCase())
    .filter(Boolean);
  const hasSeparator = /[\\/]/.test(bin);
  const directories = hasSeparator
    ? [""]
    : [cwd, ...(env.PATH || env.Path || "").split(";").filter(Boolean)];
  const suffixes = extension ? [""] : pathExt;
  for (const dir of directories) {
    for (const suffix of suffixes) {
      const candidate = path.win32.resolve(dir || cwd, `${bin}${suffix}`);
      if (exists(candidate)) return candidate;
    }
  }
  return null;
}

export function resolveSpawnInvocation(
  command,
  {
    platform = process.platform,
    env = process.env,
    npmExecPath,
    cwd = process.cwd(),
    exists = fs.existsSync,
  } = {},
) {
  const [bin, ...args] = command;
  if (platform !== "win32") return { command: bin, args, env: {}, options: {} };

  const stem = path.win32.basename(bin).replace(/\.(cmd|bat|exe|com|js|cjs|mjs)$/i, "").toLowerCase();
  if (stem === "pnpm" && !/[\\/]/.test(bin)) {
    const invocation = resolvePnpmInvocation(args, {
      platform,
      npmExecPath,
      comSpec: env.COMSPEC || env.ComSpec,
    });
    return {
      command: invocation.command,
      args: invocation.args,
      env: invocation.env ?? {},
      options: invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {},
    };
  }

  const resolved = findWindowsExecutable(bin, env, cwd, exists) ?? bin;
  if (WINDOWS_SHIM_EXTENSIONS.has(path.win32.extname(resolved).toLowerCase())) {
    const invocation = resolveWindowsPnpmThroughCmd(resolved, args, env.COMSPEC || env.ComSpec);
    return {
      command: invocation.command,
      args: invocation.args,
      env: invocation.env,
      options: { windowsVerbatimArguments: true },
    };
  }
  return { command: resolved, args, env: {}, options: {} };
}

export function parseCliArgs(argv) {
  const options = {
    sandbox: null,
    cwd: null,
    cleanup: "slim",
    strictGitEnv: true,
    extraPath: [],
    extraEnv: {},
    receipt: null,
    help: false,
    command: [],
  };

  let i = 0;
  while (i < argv.length) {
    const arg = argv[i];
    if (arg === "--") {
      options.command = argv.slice(i + 1);
      break;
    }
    if (arg === "-h" || arg === "--help") {
      options.help = true;
      i += 1;
      continue;
    }
    if (arg === "--scrub-git-env") {
      options.strictGitEnv = false;
      i += 1;
      continue;
    }
    if (arg === "--strict-git-env") {
      options.strictGitEnv = true;
      i += 1;
      continue;
    }
    if (arg === "--sandbox" && argv[i + 1]) {
      options.sandbox = argv[i + 1];
      i += 2;
      continue;
    }
    if (arg === "--cwd" && argv[i + 1]) {
      options.cwd = argv[i + 1];
      i += 2;
      continue;
    }
    if (arg === "--cleanup" && argv[i + 1]) {
      const mode = argv[i + 1];
      if (!["all", "slim", "none"].includes(mode)) {
        throw new Error(`invalid --cleanup mode: ${mode}`);
      }
      options.cleanup = mode;
      i += 2;
      continue;
    }
    if (arg === "--extra-path" && argv[i + 1]) {
      options.extraPath.push(argv[i + 1]);
      i += 2;
      continue;
    }
    if (arg === "--env" && argv[i + 1]) {
      const idx = argv[i + 1].indexOf("=");
      if (idx <= 0) throw new Error(`invalid --env pair: ${argv[i + 1]}`);
      options.extraEnv[argv[i + 1].slice(0, idx)] = argv[i + 1].slice(idx + 1);
      i += 2;
      continue;
    }
    if (arg === "--receipt" && argv[i + 1]) {
      options.receipt = argv[i + 1];
      i += 2;
      continue;
    }
    throw new Error(`unknown argument: ${arg}`);
  }

  return options;
}

const HELP_TEXT = `Usage: node scripts/run-isolated-test.mjs [options] -- <command> [args...]

Runs a test command in an isolated environment:
  - Fails closed (exit 78) if any GIT_* variable is inherited (use --scrub-git-env to strip instead)
  - Fails closed (exit 78) if --sandbox points to an existing non-empty directory without ${SANDBOX_MARKER_FILENAME}
  - Isolates HOME, TMPDIR, XDG_*, and NODE_COMPILE_CACHE under the sandbox directory
  - Shares local node --test worker capacity with other tests and builds (CI and watch mode exempt)
  - Keeps tsx out of the shared /tmp/tsx-<uid>: sets TSX_DISABLE_CACHE=1 unless test files start in
    batches, that is node --test with more files than workers (or globs), or a package script such as
    pnpm test that names no test file. Such a run gets its own tsx cache inside the sandbox TMPDIR,
    deleted on exit in every cleanup mode
  - Strips rebuildable assets (node_modules, offline-deps, deps.tar, tsx and node compile caches) on exit
    while keeping logs

Options:
  --sandbox <dir>         Sandbox root: new, empty, or previously marked directory (auto-created under os.tmpdir() if omitted)
  --cwd <dir>             Working directory for the command (default: current directory)
  --cleanup <mode>        slim (default): drop the rebuildable assets above; all: drop the whole sandbox;
                          none: drop only the tsx cache, so the next run in the same --sandbox can reuse
                          the node compile cache
  --strict-git-env        Reject inherited GIT_* variables with exit 78 (default)
  --scrub-git-env         Drop inherited GIT_* variables instead of failing
  --extra-path <dir>      Prepend directory to PATH (repeatable)
  --env KEY=VALUE         Pass extra environment variable (repeatable; GIT_* and isolation keys such as HOME/TMPDIR/XDG_*/NODE_COMPILE_CACHE/TSX_DISABLE_CACHE are rejected)
  --receipt <file>        Write JSON execution and cleanup summary

Exit codes: the command's own code; 78 on isolation violation; 79 when the command passed but cleanup
could not read or remove some directories (reported on stderr and in the receipt)
`;

export async function runIsolatedCli(argv = process.argv.slice(2), baseEnv = process.env) {
  const options = parseCliArgs(argv);
  if (options.help) {
    process.stdout.write(HELP_TEXT);
    return 0;
  }
  if (options.command.length === 0) {
    process.stderr.write("ISOLATION STOP missing command after '--'\n");
    return EXIT_ISOLATION_STOP;
  }

  if (options.strictGitEnv && findInheritedGitEnvKeys(baseEnv).length) {
    return runSandbox(options, baseEnv);
  }
  return withNodeTestBudget(options.command, baseEnv, (command, { batched }) =>
    runSandbox({ ...options, command, tsxCache: batched }, baseEnv),
  );
}

function runSandbox(options, baseEnv) {
  let autoCreated = false;
  let sandboxRoot;
  let built;
  try {
    if (options.sandbox) {
      sandboxRoot = inspectSandboxForPrepare(options.sandbox).root;
    } else {
      sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cindy-isolated-test-"));
      autoCreated = true;
    }
    if (options.receipt) {
      assertSafeReceiptPath(path.resolve(options.receipt), sandboxRoot, options.cleanup);
    }
    built = buildIsolatedEnv({
      sandboxRoot,
      baseEnv,
      strictGitEnv: options.strictGitEnv,
      extraPath: options.extraPath,
      extraEnv: options.extraEnv,
      tsxCache: options.tsxCache,
    });
    prepareSandboxDirectory(sandboxRoot);
    if (options.receipt) {
      assertSafeReceiptPath(path.resolve(options.receipt), sandboxRoot, options.cleanup);
    }
  } catch (err) {
    if (autoCreated && sandboxRoot) removeNoFollow(sandboxRoot);
    process.stderr.write(`ISOLATION STOP ${err.message}\n`);
    return EXIT_ISOLATION_STOP;
  }

  const rootStat = fs.lstatSync(sandboxRoot, { bigint: true });
  const sandboxIdentity = { dev: rootStat.dev, ino: rootStat.ino };

  dropTsxCaches(sandboxRoot, { expectedIdentity: sandboxIdentity });
  for (const dir of built.dirs) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  const startedAt = Date.now();
  const childCwd = options.cwd ? path.resolve(options.cwd) : process.cwd();
  const invocation = resolveSpawnInvocation(options.command, {
    env: built.env,
    npmExecPath: baseEnv.npm_execpath,
    cwd: childCwd,
  });
  const ignoreInterrupt = () => {};
  process.on("SIGINT", ignoreInterrupt);
  const child = spawnSync(invocation.command, invocation.args, {
    cwd: childCwd,
    env: { ...built.env, ...invocation.env },
    stdio: "inherit",
    ...invocation.options,
  });
  process.off("SIGINT", ignoreInterrupt);
  if (child.error) {
    process.stderr.write(`ISOLATION STOP failed to start command: ${child.error.message}\n`);
  }
  const signalNumber = child.signal ? os.constants.signals[child.signal] : undefined;
  const exitCode = child.status ?? (signalNumber ? 128 + signalNumber : 1);
  const durationMs = Date.now() - startedAt;

  let cleanupSummary = { mode: options.cleanup, removed: [] };
  let cleanupBlocked = false;
  try {
    if (options.cleanup === "all") {
      cleanupSummary = {
        mode: "all",
        ...removeOwnedSandboxDirectory(sandboxRoot, { expectedIdentity: sandboxIdentity }),
      };
    } else if (options.cleanup === "slim") {
      cleanupSummary = {
        mode: "slim",
        ...slimSandboxDirectory(sandboxRoot, { expectedIdentity: sandboxIdentity }),
      };
    } else if (readBigIntLstat(sandboxRoot)) {
      cleanupSummary = {
        mode: "none",
        ...dropTsxCaches(sandboxRoot, { expectedIdentity: sandboxIdentity }),
      };
    }
  } catch (err) {
    if (SANDBOX_ISOLATION_ERROR_CODES.has(err?.code)) {
      cleanupBlocked = true;
      cleanupSummary = {
        mode: options.cleanup,
        blocked: true,
        error: err.message,
        removed: [],
      };
      process.stderr.write(`ISOLATION STOP ${err.message}\n`);
    } else {
      throw err;
    }
  }

  const cleanupIncomplete = (cleanupSummary.failed?.length ?? 0) > 0;
  if (cleanupIncomplete) {
    const sample = cleanupSummary.failed
      .slice(0, 5)
      .map((item) => `${item.path} (${item.code})`)
      .join(", ");
    process.stderr.write(
      `ISOLATION CLEANUP INCOMPLETE ${cleanupSummary.failed.length} unreadable director${
        cleanupSummary.failed.length === 1 ? "y" : "ies"
      } skipped: ${sample}\n`,
    );
  }

  if (options.receipt) {
    const receiptPath = path.resolve(options.receipt);
    const receiptInsideSandbox = isPathWithinDirectory(receiptPath, sandboxRoot);
    let receiptUnsafe = false;
    try {
      assertSafeReceiptPath(receiptPath, sandboxRoot, options.cleanup);
    } catch (err) {
      if (SANDBOX_ISOLATION_ERROR_CODES.has(err?.code)) {
        cleanupBlocked = true;
        receiptUnsafe = true;
        process.stderr.write(`ISOLATION STOP ${err.message}\n`);
      } else {
        throw err;
      }
    }
    if (receiptInsideSandbox && !cleanupBlocked) {
      try {
        assertOwnedSandboxDirectory(sandboxRoot, sandboxIdentity);
      } catch (err) {
        if (SANDBOX_ISOLATION_ERROR_CODES.has(err?.code)) {
          cleanupBlocked = true;
          process.stderr.write(`ISOLATION STOP ${err.message}\n`);
        } else {
          throw err;
        }
      }
    }
    if (receiptUnsafe || (cleanupBlocked && receiptInsideSandbox)) {
      process.stderr.write(
        `ISOLATION STOP skipping receipt write inside rejected sandbox: ${receiptPath}\n`,
      );
    } else {
      const receiptPayload = `${JSON.stringify(
        {
          sandboxRoot,
          command: options.command,
          exitCode,
          durationMs,
          tsxDisableCache: built.env.TSX_DISABLE_CACHE,
          cleanupIncomplete,
          cleanupBlocked,
          cleanup: cleanupSummary,
        },
        null,
        2,
      )}\n`;
      try {
        writeReceiptNoFollow(receiptPath, receiptPayload, sandboxRoot);
      } catch (err) {
        if (SANDBOX_ISOLATION_ERROR_CODES.has(err?.code)) {
          cleanupBlocked = true;
          process.stderr.write(`ISOLATION STOP ${err.message}\n`);
        } else {
          throw err;
        }
      }
    }
  }

  if (cleanupBlocked) return EXIT_ISOLATION_STOP;
  if (cleanupIncomplete && exitCode === 0) return EXIT_CLEANUP_INCOMPLETE;
  return exitCode;
}

function isDirectInvocation() {
  if (!process.argv[1]) return false;
  const invoked = path.resolve(process.argv[1]);
  const current = fileURLToPath(import.meta.url);
  return process.platform === "win32"
    ? invoked.toLowerCase() === current.toLowerCase()
    : invoked === current;
}

if (isDirectInvocation()) {
  process.exit(await runIsolatedCli());
}
