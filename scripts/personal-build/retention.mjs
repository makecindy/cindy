import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { readJournal } from './recovery.mjs';

const MAX_LAUNCHER_BYTES = 64 * 1024;

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesPathBoundary(text, targetPath) {
  if (!text || !targetPath) return false;
  const escaped = escapeRegex(targetPath);
  return new RegExp(`(^|[\\s"'=])${escaped}(?:[\\s/"'\\\\]|$)`).test(text);
}

function canonicalPath(targetPath) {
  try { return fs.realpathSync(targetPath); } catch { return path.resolve(targetPath); }
}

function isInsideRoot(root, target) {
  const realRoot = canonicalPath(root);
  const realTarget = canonicalPath(target);
  const rel = path.relative(realRoot, realTarget);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function sameOrInside(parent, target) {
  const rel = path.relative(parent, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function findProtectedReason(directory, protectedDirs) {
  const resolvedDir = path.resolve(directory);
  const realDir = canonicalPath(directory);
  for (const [protectedPath, reason] of protectedDirs) {
    const resolvedProtected = path.resolve(protectedPath);
    const realProtected = canonicalPath(protectedPath);
    if (sameOrInside(resolvedDir, resolvedProtected) || sameOrInside(realDir, realProtected)) {
      return reason;
    }
  }
  return null;
}

function expandHomeReferences(content, homeDir) {
  if (!homeDir) return content;
  return content
    .replace(/\$\{HOME\}/g, homeDir)
    .replace(/\$HOME(?=[/"'\\\s]|$)/g, homeDir)
    .replace(/(^|[\s"'=])~(?=[/\\])/g, `$1${homeDir}`);
}

function readLauncherReferences(stateDir, candidateDirs, homeDir = os.homedir()) {
  const refs = new Map();
  const issues = [];
  if (!fs.existsSync(stateDir)) return { refs, issues };
  for (const item of fs.readdirSync(stateDir, { withFileTypes: true })) {
    if (!item.name.endsWith('.command')) continue;
    const full = path.join(stateDir, item.name);
    let stat;
    try {
      stat = fs.statSync(full);
    } catch {
      issues.push(`launcher script unreadable (${item.name})`);
      continue;
    }
    if (!stat.isFile()) {
      issues.push(`launcher script is not a regular file (${item.name})`);
      continue;
    }
    if (stat.size > MAX_LAUNCHER_BYTES) {
      issues.push(`launcher script exceeds size limit (${item.name})`);
      continue;
    }
    let content;
    try {
      content = expandHomeReferences(fs.readFileSync(full, 'utf8'), homeDir);
    } catch {
      issues.push(`launcher script unreadable (${item.name})`);
      continue;
    }
    const realLauncher = canonicalPath(full);
    for (const dir of candidateDirs) {
      const resolvedDir = path.resolve(dir);
      const realDir = canonicalPath(dir);
      if (sameOrInside(resolvedDir, realLauncher) || sameOrInside(realDir, realLauncher)) {
        refs.set(resolvedDir, `launcher script (${item.name})`);
        continue;
      }
      const candidates = new Set([dir, resolvedDir, realDir]);
      for (const probe of candidates) {
        if (matchesPathBoundary(content, probe)) {
          refs.set(resolvedDir, `launcher script (${item.name})`);
          break;
        }
      }
    }
  }
  return { refs, issues };
}

function resolveOptionalPath(baseDir, value) {
  return typeof value === 'string' && value.length ? path.resolve(baseDir, value) : value;
}

function collectProtectedPaths(c) {
  const protectedDirs = new Map();
  const add = (value, reason) => {
    if (typeof value === 'string' && value.length) {
      protectedDirs.set(path.resolve(value), reason);
    }
  };
  add(c.app?.checkout, 'source');
  add(c.plugins?.checkout, 'plugins source');
  add(c.localPluginSources, 'local plugin source registry');
  for (const source of Object.values(c.localPlugins || {})) {
    add(source, 'local plugin source');
  }
  const runtime = c.runtime || {};
  add(runtime.clientDir, 'configured client');
  add(runtime.stagingDir, 'configured staging');
  add(runtime.dataDir, 'configured dataDir');
  add(runtime.stateDir, 'configured state');
  add(runtime.personalApp, 'configured personalApp');
  add(runtime.installedApp, 'configured installedApp');
  add(runtime.node, 'configured node');
  for (const toolPath of runtime.toolPaths || []) {
    add(toolPath, 'configured toolPath');
  }
  add(c.mobile?.stateDir, 'configured mobile state');
  add(c.mobile?.regionConfigFile, 'configured mobile region config');
  return protectedDirs;
}

export async function retentionConfig(file) {
  const resolved = path.resolve(file);
  const raw = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  if (raw?.runtime?.mode) {
    const { managedConfig } = await import('./managed.mjs');
    return managedConfig(resolved);
  }
  const { configFrom } = await import('../personal-build.mjs');
  const c = configFrom(resolved);
  const baseDir = path.dirname(resolved);
  const rawRuntime = c.runtime || {};
  const runtime = {
    ...rawRuntime,
    stateDir: resolveOptionalPath(baseDir, rawRuntime.stateDir) || baseDir,
    dataDir: resolveOptionalPath(baseDir, rawRuntime.dataDir),
    clientDir: resolveOptionalPath(baseDir, rawRuntime.clientDir),
    stagingDir: resolveOptionalPath(baseDir, rawRuntime.stagingDir),
    personalApp: resolveOptionalPath(baseDir, rawRuntime.personalApp),
    installedApp: resolveOptionalPath(baseDir, rawRuntime.installedApp),
    node: resolveOptionalPath(baseDir, rawRuntime.node),
    toolPaths: Array.isArray(rawRuntime.toolPaths)
      ? rawRuntime.toolPaths.map(p => resolveOptionalPath(baseDir, p))
      : rawRuntime.toolPaths,
  };
  return { ...c, standalone: true, runtime };
}

export function retentionPlan(c) {
  const state = c.runtime.stateDir, roots = [state, path.join(state, 'automatic', 'versions')];
  const protectedDirs = collectProtectedPaths(c);
  const issues = [], entries = [];
  const protect = (release, reason) => { if (release?.directory) protectedDirs.set(path.resolve(release.directory), reason); };
  const automaticDir = path.join(state, 'automatic');
  const requireJournal = !c.standalone || fs.existsSync(automaticDir);
  if (requireJournal) {
    try {
      const journal = readJournal(path.join(automaticDir, 'journal.json'));
      if (journal.phase !== 'stable') issues.push(`journal is ${journal.phase}`);
      for (const key of ['good', 'selected', 'previous', 'failed']) protect(journal[key], `journal ${key}`);
    } catch { issues.push('journal unavailable; no cleanup candidates'); }
  }
  for (const name of ['candidate', 'known-good']) {
    const file = path.join(automaticDir, `${name}.json`);
    if (!fs.existsSync(file)) continue;
    try { protect(JSON.parse(fs.readFileSync(file, 'utf8')), name); }
    catch { issues.push(`${name} receipt unreadable`); }
  }
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    for (const item of fs.readdirSync(root, { withFileTypes: true })) {
      if (!item.isDirectory() || item.isSymbolicLink()) continue;
      const directory = path.join(root, item.name), file = path.join(directory, 'report.json');
      if (!fs.existsSync(file)) continue;
      try {
        const report = JSON.parse(fs.readFileSync(file, 'utf8')), checkout = path.join(directory, 'app');
        if (report.version !== 1 || path.resolve(report.directory || '') !== path.resolve(checkout)
          || report.name !== c.name || report.region !== c.region || !Number.isFinite(Date.parse(report.createdAt))) {
          entries.push({ directory, keep: true, reason: 'unrecognized receipt' }); continue;
        }
        entries.push({
          directory, checkout, createdAt: report.createdAt, state: report.state, keep: true,
          reason: findProtectedReason(directory, protectedDirs) || 'pending retention evaluation',
        });
      } catch { entries.push({ directory, keep: true, reason: 'unreadable receipt' }); }
    }
  }
  const recognized = entries.filter(e => e.checkout).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const launcherScan = readLauncherReferences(state, recognized.map(e => e.directory));
  issues.push(...launcherScan.issues);
  const recent = new Set(recognized.slice(0, 2).map(e => e.directory));
  const checked = recognized.find(e => e.state === 'checked');
  for (const entry of recognized) {
    if (findProtectedReason(entry.directory, protectedDirs)) continue;
    const launcherReason = launcherScan.refs.get(path.resolve(entry.directory));
    if (launcherReason) { entry.reason = launcherReason; continue; }
    if (issues.length) entry.reason = 'blocked by incomplete lifecycle evidence';
    else if (recent.has(entry.directory)) entry.reason = 'one of the two latest preparations';
    else if (entry === checked) entry.reason = 'latest checked preparation';
    else { entry.keep = false; entry.reason = 'review for cleanup; recheck live processes, dirty worktree and references before deletion'; }
  }
  return {
    version: 1, dryRun: true, deletionSupported: false, issues, entries,
    retainedOutsideInventory: ['runtime caches and install backups', 'tool versions', 'unrecognized directories and worktrees'],
  };
}

function defaultExec(command, args, cwd) {
  return execFileSync(command, args, {
    cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function defaultListProcesses() {
  if (process.platform === 'win32') {
    throw new Error('process inspection unavailable on win32');
  }
  const out = execFileSync('ps', ['-axo', 'command='], {
    encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  });
  return out.split(/\r?\n/).filter(Boolean);
}

function parseWorktreeList(porcelain) {
  const byPath = new Map();
  if (!porcelain.trim()) return byPath;
  for (const block of porcelain.trim().split(/\r?\n\r?\n/)) {
    const entry = { detached: false, branch: null, worktree: null };
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) entry.worktree = line.slice('worktree '.length).trim();
      else if (line === 'detached') entry.detached = true;
      else if (line.startsWith('branch ')) entry.branch = line.slice('branch '.length).trim();
    }
    if (entry.worktree) {
      byPath.set(path.resolve(entry.worktree), entry);
      byPath.set(canonicalPath(entry.worktree), entry);
    }
  }
  return byPath;
}

function isReferencedByProcess(processes, directory) {
  const probes = new Set([path.resolve(directory), canonicalPath(directory)]);
  for (const cmd of processes) {
    for (const probe of probes) {
      if (matchesPathBoundary(cmd, probe)) return true;
    }
  }
  return false;
}

function isDisposableSwiftPmCheckout(repoDir, relPath, gitEntry, allowedSlotNames, exec) {
  if (!gitEntry.isDirectory()) return false;
  const parts = relPath.split('/');
  if (!allowedSlotNames.has(parts[0])) return false;
  const buildIdx = parts.indexOf('.build', 1);
  if (buildIdx < 1) return false;
  const checkoutsIdx = parts.indexOf('checkouts', buildIdx + 1);
  if (checkoutsIdx < 0 || checkoutsIdx !== parts.length - 2) return false;
  try {
    const topLevel = exec('git', ['rev-parse', '--show-toplevel'], repoDir);
    if (canonicalPath(topLevel) !== canonicalPath(repoDir)) return false;
    if (exec('git', ['rev-parse', '--abbrev-ref', 'HEAD'], repoDir) !== 'HEAD') return false;
    return exec('git', ['status', '--porcelain'], repoDir) === '';
  } catch {
    return false;
  }
}

function findUnexpectedNestedCheckout(dir, validatedSlots, exec) {
  const allowedSlotRoots = new Set();
  const allowedSlotNames = new Set();
  for (const slot of validatedSlots) {
    if (!slot.registered) continue;
    allowedSlotRoots.add(path.resolve(slot.path));
    allowedSlotNames.add(slot.slot);
  }
  const stack = [{ current: path.resolve(dir), relPrefix: '' }];
  while (stack.length > 0) {
    const { current, relPrefix } = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return `unreadable directory (${relPrefix || '.'})`;
    }
    for (const item of entries) {
      const full = path.join(current, item.name);
      const rel = relPrefix ? `${relPrefix}/${item.name}` : item.name;
      if (item.name === '.git') {
        if (allowedSlotRoots.has(current)) continue;
        if (isDisposableSwiftPmCheckout(current, relPrefix, item, allowedSlotNames, exec)) continue;
        return `unexpected nested git checkout (${relPrefix || '.'})`;
      }
      if (item.isDirectory()) {
        stack.push({ current: full, relPrefix: rel });
      }
    }
  }
  return null;
}

function entryExists(targetPath) {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

function validateBuildWorktreeSlot(slot, worktreeCache, exec) {
  const slotPath = path.resolve(slot.path);
  if (!entryExists(slotPath)) {
    return { ok: true, slot: slot.slot, path: slotPath, ownerRepo: slot.ownerRepo, registered: false };
  }
  try {
    const stat = fs.lstatSync(slotPath);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      return { ok: false, reason: `unsafe ${slot.slot} checkout or symlink` };
    }
  } catch {
    return { ok: false, reason: `${slot.slot} checkout unreadable` };
  }

  const hasGitMarker = fs.existsSync(path.join(slotPath, '.git'));
  if (!slot.ownerRepo || !fs.existsSync(slot.ownerRepo)) {
    if (hasGitMarker) return { ok: false, reason: `${slot.slot} repository unavailable` };
    return { ok: true, slot: slot.slot, path: slotPath, ownerRepo: null, registered: false };
  }

  const ownerRepo = path.resolve(slot.ownerRepo);
  let worktrees = worktreeCache.get(ownerRepo);
  if (!worktrees) {
    try {
      worktrees = parseWorktreeList(exec('git', ['worktree', 'list', '--porcelain'], ownerRepo));
      worktreeCache.set(ownerRepo, worktrees);
    } catch (error) {
      return { ok: false, reason: `git worktree inventory unavailable (${slot.slot}): ${error?.message || 'unknown error'}` };
    }
  }

  const wt = worktrees.get(slotPath) || worktrees.get(canonicalPath(slotPath)) || null;
  if (wt) {
    if (!wt.detached || wt.branch) {
      return { ok: false, reason: `${slot.slot} worktree is not detached` };
    }
    try {
      const trackedDirty = exec('git', ['status', '--porcelain', '--untracked-files=no'], slotPath);
      if (trackedDirty) {
        return { ok: false, reason: `${slot.slot} worktree has tracked changes` };
      }
    } catch (error) {
      return { ok: false, reason: `${slot.slot} git status check failed: ${error?.message || 'unknown error'}` };
    }
    return { ok: true, slot: slot.slot, path: slotPath, ownerRepo, registered: true };
  }

  if (hasGitMarker) {
    return { ok: false, reason: `unregistered git checkout (${slot.slot})` };
  }
  return { ok: true, slot: slot.slot, path: slotPath, ownerRepo, registered: false };
}

export function prunePersonalBuilds(c, options = {}) {
  const apply = options.apply === true;
  const exec = options.exec || defaultExec;
  const listProcesses = options.listProcesses || defaultListProcesses;
  const plan = retentionPlan(c);
  const stateDir = path.resolve(c.runtime.stateDir);
  const allowedRoots = [stateDir, path.join(stateDir, 'automatic', 'versions')];
  const kept = plan.entries.filter(e => e.keep);
  const candidates = plan.entries.filter(e => !e.keep);
  const removed = [], skipped = [];

  if (plan.issues.length || candidates.length === 0) {
    return {
      version: 1, dryRun: !apply, applied: apply, issues: plan.issues,
      removed, skipped, kept, retainedOutsideInventory: plan.retainedOutsideInventory,
    };
  }

  let processes;
  try {
    processes = listProcesses();
    if (!Array.isArray(processes)) throw new Error('invalid process list');
  } catch (error) {
    const reason = `process inspection unavailable: ${error?.message || 'unknown error'}`;
    for (const entry of candidates) skipped.push({ directory: entry.directory, reason });
    return {
      version: 1, dryRun: !apply, applied: apply, issues: [...plan.issues, reason],
      removed, skipped, kept, retainedOutsideInventory: plan.retainedOutsideInventory,
    };
  }

  const worktreeCache = new Map();
  const appOwnerRepo = path.resolve(c.app.checkout);
  try {
    worktreeCache.set(appOwnerRepo, parseWorktreeList(exec('git', ['worktree', 'list', '--porcelain'], appOwnerRepo)));
  } catch (error) {
    const reason = `git worktree inventory unavailable: ${error?.message || 'unknown error'}`;
    for (const entry of candidates) skipped.push({ directory: entry.directory, reason });
    return {
      version: 1, dryRun: !apply, applied: apply, issues: [...plan.issues, reason],
      removed, skipped, kept, retainedOutsideInventory: plan.retainedOutsideInventory,
    };
  }

  const prunedRepos = new Set();
  for (const entry of candidates) {
    const dir = path.resolve(entry.directory);
    const checkout = path.resolve(entry.checkout);
    const parentRoot = allowedRoots.find(root => path.resolve(path.dirname(dir)) === path.resolve(root));
    if (!parentRoot || !fs.existsSync(dir)) {
      skipped.push({ directory: dir, reason: 'directory outside managed retention roots or missing' });
      continue;
    }
    let report;
    try {
      const stat = fs.lstatSync(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink() || !isInsideRoot(parentRoot, dir)) {
        skipped.push({ directory: dir, reason: 'unsafe directory or symlink' });
        continue;
      }
      report = JSON.parse(fs.readFileSync(path.join(dir, 'report.json'), 'utf8'));
      if (report.version !== 1 || path.resolve(report.directory || '') !== checkout
        || report.name !== c.name || report.region !== c.region) {
        skipped.push({ directory: dir, reason: 'receipt changed during revalidation' });
        continue;
      }
    } catch {
      skipped.push({ directory: dir, reason: 'receipt unreadable during revalidation' });
      continue;
    }

    if (isReferencedByProcess(processes, dir)) {
      skipped.push({ directory: dir, reason: 'referenced by live process' });
      continue;
    }

    const pluginsCheckout = path.join(dir, 'plugins');
    const rawPluginsOwner = c.plugins?.checkout || report.configuration?.plugins?.checkout || null;
    const pluginsOwnerRepo = rawPluginsOwner ? path.resolve(stateDir, rawPluginsOwner) : null;
    const slots = [{ slot: 'app', path: checkout, ownerRepo: appOwnerRepo }];
    if (entryExists(pluginsCheckout)) {
      slots.push({ slot: 'plugins', path: pluginsCheckout, ownerRepo: pluginsOwnerRepo });
    }

    const validatedSlots = [];
    let slotFailure = null;
    for (const slot of slots) {
      const checkResult = validateBuildWorktreeSlot(slot, worktreeCache, exec);
      if (!checkResult.ok) {
        slotFailure = checkResult.reason;
        break;
      }
      validatedSlots.push(checkResult);
    }
    if (slotFailure) {
      skipped.push({ directory: dir, reason: slotFailure });
      continue;
    }

    const nestedIssue = findUnexpectedNestedCheckout(dir, validatedSlots, exec);
    if (nestedIssue) {
      skipped.push({ directory: dir, reason: nestedIssue });
      continue;
    }

    const registeredWorktrees = validatedSlots.filter(s => s.registered);
    if (!apply) {
      removed.push({
        directory: dir,
        checkout,
        worktreeRegistered: registeredWorktrees.some(s => s.slot === 'app'),
        worktrees: registeredWorktrees.map(s => ({ slot: s.slot, path: s.path, ownerRepo: s.ownerRepo })),
        dryRun: true,
      });
      continue;
    }

    try {
      for (const wtSlot of registeredWorktrees) {
        exec('git', ['worktree', 'remove', '--force', wtSlot.path], wtSlot.ownerRepo);
        prunedRepos.add(wtSlot.ownerRepo);
      }
      fs.rmSync(dir, { recursive: true, force: true });
      const siblingFiles = [];
      if (path.resolve(parentRoot) === stateDir) {
        for (const suffix of ['.config.json', '.prepare.log']) {
          const sibling = `${dir}${suffix}`;
          if (entryExists(sibling) && fs.lstatSync(sibling).isFile()) {
            fs.rmSync(sibling, { force: true });
            siblingFiles.push(sibling);
          }
        }
      }
      removed.push({
        directory: dir,
        checkout,
        worktreeRegistered: registeredWorktrees.some(s => s.slot === 'app'),
        worktrees: registeredWorktrees.map(s => ({ slot: s.slot, path: s.path, ownerRepo: s.ownerRepo })),
        siblingFiles,
      });
    } catch (error) {
      skipped.push({ directory: dir, reason: `removal failed: ${error?.message || 'unknown error'}` });
    }
  }

  if (apply) {
    for (const repoCheckout of prunedRepos) {
      try {
        exec('git', ['worktree', 'prune'], repoCheckout);
      } catch {
        continue;
      }
    }
  }

  return {
    version: 1, dryRun: !apply, applied: apply, issues: plan.issues,
    removed, skipped, kept, retainedOutsideInventory: plan.retainedOutsideInventory,
  };
}
