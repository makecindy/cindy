/* global process */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const MIGRATION_PATH_RE = /^apps\/desktop\/drizzle\/\d{4}_.+\.sql$/;
const MIGRATION_SCRIPT_PATH_RE = /^apps\/desktop\/drizzle\/scripts\/\d{4}_.+\.ts$/;
const BASELINE_GIT_PATH = 'apps/desktop/drizzle/migration-baseline.json';
const BASELINE_FILE = path.join('apps', 'desktop', 'drizzle', 'migration-baseline.json');

function runGit(repoRoot, args, input) {
  const result = spawnSync('git', args, {
    cwd: repoRoot,
    input,
    maxBuffer: 32 * 1024 * 1024,
    stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
  if (result.status !== 0) {
    const detail = result.error?.message ?? result.stderr?.toString().trim();
    throw new Error(`git ${args.join(' ')} failed${detail ? `: ${detail}` : ''}`);
  }
  return input ? result.stdout : result.stdout.toString();
}

function migrationTree(repoRoot, commit, dir) {
  const tree = new Map();
  const entries = runGit(repoRoot, ['ls-tree', '-rz', commit, '--', dir]);
  for (const entry of entries.split('\0')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t');
    const [, type, oid] = entry.slice(0, tab).split(' ');
    const name = entry.slice(tab + 1);
    if (name !== BASELINE_GIT_PATH && !MIGRATION_PATH_RE.test(name) && !MIGRATION_SCRIPT_PATH_RE.test(name)) continue;
    if (type !== 'blob' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid)) {
      throw new Error('Invalid frozen migration entry: ' + name);
    }
    tree.set(name, oid);
  }
  return tree;
}

function readFrozenBlobs(repoRoot, tree) {
  const objects = new Map();
  if (!tree.size) return objects;
  const bytes = runGit(repoRoot, ['cat-file', '--batch'], [...tree.values()].join('\n') + '\n');
  let offset = 0;
  for (const [name, oid] of tree) {
    const headerEnd = bytes.indexOf(10, offset);
    const header = bytes.toString('ascii', offset, headerEnd);
    const match = /^([0-9a-f]+) blob (\d+)$/.exec(header);
    if (headerEnd === -1 || match?.[1] !== oid) throw new Error('Missing frozen migration blob: ' + name);
    const start = headerEnd + 1;
    const end = start + Number(match[2]);
    if (bytes[end] !== 10) throw new Error('Truncated frozen migration blob: ' + name);
    objects.set(name, bytes.toString('utf8', start, end));
    offset = end + 1;
  }
  if (offset !== bytes.length) throw new Error('Unexpected trailing migration data');
  return objects;
}

export function normalizedSha256(content) {
  return crypto.createHash('sha256').update(content.replace(/\r\n/g, '\n')).digest('hex');
}

export function readMigrationBaseline(repoRoot) {
  const baselinePath = path.join(repoRoot, BASELINE_FILE);
  let baseline;
  try {
    baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf-8'));
  } catch (error) {
    throw new Error(
      `${BASELINE_FILE} 无法读取: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (
    baseline?.version !== 2 ||
    baseline.algorithm !== 'sha256' ||
    baseline.lineEndings !== 'lf' ||
    typeof baseline.sourceCommit !== 'string' ||
    !/^[0-9a-f]{40}$/i.test(baseline.sourceCommit) ||
    typeof baseline.runtimeSourceCommit !== 'string' ||
    !/^[0-9a-f]{40}$/i.test(baseline.runtimeSourceCommit) ||
    !baseline.migrations ||
    typeof baseline.migrations !== 'object' ||
    Array.isArray(baseline.migrations) ||
    !baseline.runtimeScripts ||
    typeof baseline.runtimeScripts !== 'object' ||
    Array.isArray(baseline.runtimeScripts)
  ) {
    throw new Error(`${BASELINE_FILE} 格式不合法`);
  }
  const entries = Object.entries(baseline.migrations);
  if (entries.length === 0) throw new Error(`${BASELINE_FILE} 没有 migration 条目`);
  for (const [fileName, hash] of entries) {
    const gitPath = `apps/desktop/drizzle/${fileName}`;
    if (
      !MIGRATION_PATH_RE.test(gitPath) ||
      typeof hash !== 'string' ||
      !/^[0-9a-f]{64}$/i.test(hash)
    ) {
      throw new Error(`${BASELINE_FILE} 条目不合法: ${fileName}`);
    }
  }
  const runtimeEntries = Object.entries(baseline.runtimeScripts);
  if (runtimeEntries.length === 0) throw new Error(`${BASELINE_FILE} 没有 runtime script 条目`);
  for (const [fileName, hash] of runtimeEntries) {
    const gitPath = `apps/desktop/drizzle/scripts/${fileName}`;
    const sqlFileName = fileName.replace(/\.ts$/, '.sql');
    if (
      !MIGRATION_SCRIPT_PATH_RE.test(gitPath) ||
      typeof hash !== 'string' ||
      !/^[0-9a-f]{64}$/i.test(hash) ||
      !(sqlFileName in baseline.migrations)
    ) {
      throw new Error(`${BASELINE_FILE} runtime script 条目不合法: ${fileName}`);
    }
  }
  const runtimeSourceCommit = resolveCommit(repoRoot, baseline.runtimeSourceCommit);
  const sourceTree = migrationTree(repoRoot, runtimeSourceCommit, 'apps/desktop/drizzle/scripts');
  const sourceScriptPaths = [...sourceTree.keys()].filter(name => MIGRATION_SCRIPT_PATH_RE.test(name)).sort();
  const declaredScriptPaths = runtimeEntries
    .map(([fileName]) => `apps/desktop/drizzle/scripts/${fileName}`)
    .sort();
  if (JSON.stringify(sourceScriptPaths) !== JSON.stringify(declaredScriptPaths)) {
    throw new Error(
      `${BASELINE_FILE} runtime script 集合与 ${runtimeSourceCommit.slice(0, 10)} 不一致`,
    );
  }
  const scripts = readFrozenBlobs(repoRoot, sourceTree);
  for (const [fileName, expectedHash] of runtimeEntries) {
    const gitPath = `apps/desktop/drizzle/scripts/${fileName}`;
    const sourceHash = normalizedSha256(scripts.get(gitPath));
    if (sourceHash !== expectedHash) {
      throw new Error(
        `${BASELINE_FILE} runtime script 指纹与 ${runtimeSourceCommit.slice(0, 10)} 不一致: ${fileName}`,
      );
    }
  }
  return baseline;
}

export function findBaselineMigrationChanges(repoRoot) {
  const baseline = readMigrationBaseline(repoRoot);
  const violations = [];
  for (const [fileName, expectedHash] of Object.entries(baseline.migrations)) {
    const gitPath = `apps/desktop/drizzle/${fileName}`;
    const currentPath = path.join(repoRoot, ...gitPath.split('/'));
    if (!fs.existsSync(currentPath)) {
      violations.push({ path: gitPath, kind: 'deleted' });
      continue;
    }
    const currentHash = normalizedSha256(fs.readFileSync(currentPath, 'utf-8'));
    if (currentHash !== expectedHash) {
      violations.push({ path: gitPath, kind: 'modified' });
    }
  }
  const runtimeScriptPaths = [];
  for (const [fileName, expectedHash] of Object.entries(baseline.runtimeScripts)) {
    const gitPath = `apps/desktop/drizzle/scripts/${fileName}`;
    runtimeScriptPaths.push(gitPath);
    const currentPath = path.join(repoRoot, ...gitPath.split('/'));
    if (!fs.existsSync(currentPath)) {
      violations.push({ path: gitPath, kind: 'deleted' });
      continue;
    }
    const currentHash = normalizedSha256(fs.readFileSync(currentPath, 'utf-8'));
    if (currentHash !== expectedHash) {
      violations.push({ path: gitPath, kind: 'modified' });
    }
  }
  return {
    sourceCommit: baseline.sourceCommit,
    runtimeSourceCommit: baseline.runtimeSourceCommit,
    migrationCount: Object.keys(baseline.migrations).length,
    runtimeScriptCount: runtimeScriptPaths.length,
    runtimeScriptPaths,
    violations,
  };
}

export function resolveCommit(repoRoot, ref) {
  if (!ref || typeof ref !== 'string') throw new Error('migration freeze ref is empty');
  return runGit(repoRoot, ['rev-parse', '--verify', `${ref}^{commit}`]).trim();
}

function companionScriptPath(sqlPath) {
  const fileName = path.posix.basename(sqlPath).replace(/\.sql$/, '.ts');
  return `apps/desktop/drizzle/scripts/${fileName}`;
}

export function findFrozenMigrationChanges(repoRoot, ref, authoritativeRuntimePaths = new Set()) {
  const commit = resolveCommit(repoRoot, ref);
  const tree = migrationTree(repoRoot, commit, 'apps/desktop/drizzle');
  const treePaths = [...tree.keys()];
  const blobs = readFrozenBlobs(repoRoot, tree);
  const migrationPaths = treePaths.filter((gitPath) => MIGRATION_PATH_RE.test(gitPath));
  const frozenScriptPaths = new Set(
    treePaths.filter((gitPath) => MIGRATION_SCRIPT_PATH_RE.test(gitPath)),
  );

  const violations = [];
  try {
    const frozenBaseline = JSON.parse(blobs.get(BASELINE_GIT_PATH));
    if (frozenBaseline.version >= 2) {
      const currentBaseline = JSON.parse(
        fs.readFileSync(path.join(repoRoot, BASELINE_FILE), 'utf-8'),
      );
      const frozenRuntimeBaseline = {
        version: frozenBaseline.version,
        runtimeSourceCommit: frozenBaseline.runtimeSourceCommit,
        runtimeScripts: frozenBaseline.runtimeScripts,
      };
      const currentRuntimeBaseline = {
        version: currentBaseline.version,
        runtimeSourceCommit: currentBaseline.runtimeSourceCommit,
        runtimeScripts: currentBaseline.runtimeScripts,
      };
      if (JSON.stringify(frozenRuntimeBaseline) !== JSON.stringify(currentRuntimeBaseline)) {
        violations.push({ path: BASELINE_GIT_PATH, kind: 'modified-runtime-baseline' });
      }
    }
  } catch (error) {
    throw new Error(
      `无法核对 ${commit.slice(0, 10)} 的 runtime baseline: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  for (const gitPath of migrationPaths) {
    const currentPath = path.join(repoRoot, ...gitPath.split('/'));
    if (!fs.existsSync(currentPath)) {
      violations.push({ path: gitPath, kind: 'deleted' });
      continue;
    }
    const frozenContent = blobs.get(gitPath);
    const currentContent = fs.readFileSync(currentPath, 'utf-8');
    if (normalizedSha256(frozenContent) !== normalizedSha256(currentContent)) {
      violations.push({ path: gitPath, kind: 'modified' });
    }

    const scriptPath = companionScriptPath(gitPath);
    if (authoritativeRuntimePaths.has(scriptPath)) continue;
    const scriptExistsAtBaseline = frozenScriptPaths.has(scriptPath);
    const currentScriptPath = path.join(repoRoot, ...scriptPath.split('/'));
    const scriptExistsNow = fs.existsSync(currentScriptPath);
    if (!scriptExistsAtBaseline && scriptExistsNow) {
      violations.push({ path: scriptPath, kind: 'added-runtime-script' });
      continue;
    }
    if (scriptExistsAtBaseline && !scriptExistsNow) {
      violations.push({ path: scriptPath, kind: 'deleted' });
      continue;
    }
    if (scriptExistsAtBaseline) {
      const frozenScript = blobs.get(scriptPath);
      const currentScript = fs.readFileSync(currentScriptPath, 'utf-8');
      if (normalizedSha256(frozenScript) !== normalizedSha256(currentScript)) {
        violations.push({ path: scriptPath, kind: 'modified' });
      }
    }
  }
  return {
    commit,
    migrationCount: migrationPaths.length,
    runtimeScriptCount: frozenScriptPaths.size,
    violations,
  };
}

function githubPullRequestBase(env) {
  const eventPath = env.GITHUB_EVENT_PATH;
  if (!eventPath || !fs.existsSync(eventPath)) return null;
  try {
    const event = JSON.parse(fs.readFileSync(eventPath, 'utf-8'));
    const sha = event?.pull_request?.base?.sha;
    return typeof sha === 'string' && sha ? sha : null;
  } catch {
    return null;
  }
}

export function resolveMainBaseline(repoRoot, env = process.env) {
  const candidates = [
    env.XDT_MIGRATION_BASE_REF,
    githubPullRequestBase(env),
    'origin/main',
    'main',
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      return { ref: candidate, commit: resolveCommit(repoRoot, candidate) };
    } catch {
    }
  }
  return null;
}

export function validateMigrationFreeze(repoRoot, env = process.env) {
  const fixedCheck = findBaselineMigrationChanges(repoRoot);
  const baseline = resolveMainBaseline(repoRoot, env);
  const mainCheck = baseline
    ? findFrozenMigrationChanges(repoRoot, baseline.commit, new Set(fixedCheck.runtimeScriptPaths))
    : null;
  return { fixedCheck, baseline, mainCheck };
}
