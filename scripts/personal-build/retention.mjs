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

function expandHomeReferences(content, homeDir) {
  if (!homeDir) return content;
  return content
    .replace(/\$\{HOME\}/g, homeDir)
    .replace(/\$HOME(?=[/"'\\\s]|$)/g, homeDir);
}

function readLauncherReferences(stateDir, candidateDirs, homeDir = os.homedir()) {
  const refs = new Map();
  if (!fs.existsSync(stateDir)) return refs;
  for (const item of fs.readdirSync(stateDir, { withFileTypes: true })) {
    if (!item.isFile() || item.isSymbolicLink() || !item.name.endsWith('.command')) continue;
    const full = path.join(stateDir, item.name);
    try {
      const stat = fs.statSync(full);
      if (stat.size > MAX_LAUNCHER_BYTES) continue;
      const content = expandHomeReferences(fs.readFileSync(full, 'utf8'), homeDir);
      for (const dir of candidateDirs) {
        const candidates = new Set([dir, canonicalPath(dir)]);
        for (const probe of candidates) {
          if (matchesPathBoundary(content, probe)) {
            refs.set(path.resolve(dir), `launcher script (${item.name})`);
            break;
          }
        }
      }
    } catch {
      continue;
    }
  }
  return refs;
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
  const stateDir = c.runtime?.stateDir ? path.resolve(c.runtime.stateDir) : path.dirname(resolved);
  return { ...c, standalone: true, runtime: { ...(c.runtime || {}), stateDir } };
}

export function retentionPlan(c) {
  const state = c.runtime.stateDir, roots = [state, path.join(state, 'automatic', 'versions')];
  const protectedDirs = new Map([[path.resolve(c.app.checkout), 'source']]);
  if (c.runtime.clientDir) protectedDirs.set(path.resolve(c.runtime.clientDir), 'configured client');
  if (c.runtime.stagingDir) protectedDirs.set(path.resolve(c.runtime.stagingDir), 'configured staging');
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
          reason: protectedDirs.get(path.resolve(checkout)) || 'pending retention evaluation',
        });
      } catch { entries.push({ directory, keep: true, reason: 'unreadable receipt' }); }
    }
  }
  const recognized = entries.filter(e => e.checkout).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const launcherRefs = readLauncherReferences(state, recognized.map(e => e.directory));
  const recent = new Set(recognized.slice(0, 2).map(e => e.directory));
  const checked = recognized.find(e => e.state === 'checked');
  for (const entry of recognized) {
    if (protectedDirs.has(path.resolve(entry.checkout))) continue;
    const launcherReason = launcherRefs.get(path.resolve(entry.directory));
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

  let worktrees;
  try {
    worktrees = parseWorktreeList(exec('git', ['worktree', 'list', '--porcelain'], c.app.checkout));
  } catch (error) {
    const reason = `git worktree inventory unavailable: ${error?.message || 'unknown error'}`;
    for (const entry of candidates) skipped.push({ directory: entry.directory, reason });
    return {
      version: 1, dryRun: !apply, applied: apply, issues: [...plan.issues, reason],
      removed, skipped, kept, retainedOutsideInventory: plan.retainedOutsideInventory,
    };
  }

  let removedAnyWorktree = false;
  for (const entry of candidates) {
    const dir = path.resolve(entry.directory);
    const checkout = path.resolve(entry.checkout);
    const parentRoot = allowedRoots.find(root => path.resolve(path.dirname(dir)) === path.resolve(root));
    if (!parentRoot || !fs.existsSync(dir)) {
      skipped.push({ directory: dir, reason: 'directory outside managed retention roots or missing' });
      continue;
    }
    try {
      const stat = fs.lstatSync(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink() || !isInsideRoot(parentRoot, dir)) {
        skipped.push({ directory: dir, reason: 'unsafe directory or symlink' });
        continue;
      }
      const report = JSON.parse(fs.readFileSync(path.join(dir, 'report.json'), 'utf8'));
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

    const wt = worktrees.get(checkout) || worktrees.get(canonicalPath(checkout)) || null;
    if (wt) {
      if (!wt.detached || wt.branch) {
        skipped.push({ directory: dir, reason: 'branch worktree is not detached' });
        continue;
      }
      try {
        const trackedDirty = exec('git', ['status', '--porcelain', '--untracked-files=no'], checkout);
        if (trackedDirty) {
          skipped.push({ directory: dir, reason: 'worktree has tracked changes' });
          continue;
        }
      } catch (error) {
        skipped.push({ directory: dir, reason: `git status check failed: ${error?.message || 'unknown error'}` });
        continue;
      }
    } else if (fs.existsSync(path.join(checkout, '.git'))) {
      skipped.push({ directory: dir, reason: 'unregistered git checkout' });
      continue;
    }

    if (!apply) {
      removed.push({ directory: dir, checkout, worktreeRegistered: Boolean(wt), dryRun: true });
      continue;
    }

    try {
      if (wt) {
        exec('git', ['worktree', 'remove', '--force', checkout], c.app.checkout);
        removedAnyWorktree = true;
      }
      fs.rmSync(dir, { recursive: true, force: true });
      const siblingFiles = [];
      if (path.resolve(parentRoot) === stateDir) {
        for (const suffix of ['.config.json', '.prepare.log']) {
          const sibling = `${dir}${suffix}`;
          if (fs.existsSync(sibling) && !fs.lstatSync(sibling).isSymbolicLink()) {
            fs.rmSync(sibling, { force: true });
            siblingFiles.push(sibling);
          }
        }
      }
      removed.push({ directory: dir, checkout, worktreeRegistered: Boolean(wt), siblingFiles });
    } catch (error) {
      skipped.push({ directory: dir, reason: `removal failed: ${error?.message || 'unknown error'}` });
    }
  }

  if (apply && removedAnyWorktree) {
    try {
      exec('git', ['worktree', 'prune'], c.app.checkout);
    } catch {
      return {
        version: 1, dryRun: !apply, applied: apply, issues: plan.issues,
        removed, skipped, kept, retainedOutsideInventory: plan.retainedOutsideInventory,
      };
    }
  }

  return {
    version: 1, dryRun: !apply, applied: apply, issues: plan.issues,
    removed, skipped, kept, retainedOutsideInventory: plan.retainedOutsideInventory,
  };
}
