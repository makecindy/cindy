/* global process */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const MIGRATION_PATH_RE = /^apps\/desktop\/drizzle\/\d{4}_.+\.sql$/;
const MIGRATION_SCRIPT_PATH_RE = /^apps\/desktop\/drizzle\/scripts\/\d{4}_.+\.ts$/;
const BASELINE_GIT_PATH = 'apps/desktop/drizzle/migration-baseline.json';
const BASELINE_FILE = path.join('apps', 'desktop', 'drizzle', 'migration-baseline.json');

function runGit(repoRoot, args) {
  const result = spawnSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim();
    throw new Error(`git ${args.join(' ')} failed${detail ? `: ${detail}` : ''}`);
  }
  return result.stdout;
}

export function readGitBlobsBatch(repoRoot, commit, gitPaths) {
  const uniquePaths = [...new Set(gitPaths)];
  if (uniquePaths.length === 0) return new Map();
  for (const gitPath of uniquePaths) {
    if (typeof gitPath !== 'string' || gitPath.length === 0 || /[\r\n]/.test(gitPath)) {
      throw new Error(`git cat-file --batch invalid path: ${String(gitPath)}`);
    }
  }
  const input = uniquePaths.map((gitPath) => `${commit}:${gitPath}\n`).join('');
  const result = spawnSync('git', ['cat-file', '--batch'], {
    cwd: repoRoot,
    input,
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  if (result.error) {
    throw new Error(`git cat-file --batch failed: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = (
      result.stderr?.toString('utf-8') ||
      result.stdout?.toString('utf-8') ||
      ''
    ).trim();
    throw new Error(`git cat-file --batch failed${detail ? `: ${detail}` : ''}`);
  }
  const stdout = Buffer.isBuffer(result.stdout)
    ? result.stdout
    : Buffer.from(result.stdout ?? '');
  const blobs = new Map();
  let offset = 0;
  for (const gitPath of uniquePaths) {
    const spec = `${commit}:${gitPath}`;
    if (offset >= stdout.length) {
      throw new Error(`git cat-file --batch truncated before ${spec}`);
    }
    const headerEnd = stdout.indexOf(0x0a, offset);
    if (headerEnd === -1) {
      throw new Error(`git cat-file --batch truncated header for ${spec}`);
    }
    const headerLine = stdout.subarray(offset, headerEnd).toString('utf-8');
    offset = headerEnd + 1;

    const match = /^[0-9a-f]{40,64} (\S+) (\d+)$/.exec(headerLine);
    if (!match) {
      throw new Error(`git cat-file --batch failed for ${spec}: ${headerLine}`);
    }
    const [, objectType, sizeText] = match;
    const byteLength = Number(sizeText);
    if (!Number.isSafeInteger(byteLength) || byteLength < 0) {
      throw new Error(`git cat-file --batch invalid size for ${spec}: ${headerLine}`);
    }
    if (offset + byteLength + 1 > stdout.length) {
      throw new Error(`git cat-file --batch truncated body for ${spec}`);
    }
    const content = stdout.subarray(offset, offset + byteLength);
    offset += byteLength;
    if (stdout[offset] !== 0x0a) {
      throw new Error(`git cat-file --batch missing delimiter after ${spec}`);
    }
    offset += 1;

    if (objectType !== 'blob') {
      throw new Error(`git cat-file --batch expected blob for ${spec}, got ${objectType}`);
    }
    blobs.set(gitPath, content.toString('utf-8'));
  }
  if (offset !== stdout.length) {
    throw new Error(
      `git cat-file --batch returned ${stdout.length - offset} unexpected trailing bytes`,
    );
  }
  return blobs;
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
  const runtimeSourceCommit = baseline.runtimeSourceCommit.toLowerCase();
  const sourceScriptPaths = runGit(repoRoot, [
    'ls-tree',
    '-r',
    '--name-only',
    `${runtimeSourceCommit}^{commit}`,
    '--',
    'apps/desktop/drizzle/scripts',
  ])
    .split(/\r?\n/)
    .filter((gitPath) => MIGRATION_SCRIPT_PATH_RE.test(gitPath))
    .sort();
  const declaredScriptPaths = runtimeEntries
    .map(([fileName]) => `apps/desktop/drizzle/scripts/${fileName}`)
    .sort();
  if (JSON.stringify(sourceScriptPaths) !== JSON.stringify(declaredScriptPaths)) {
    throw new Error(
      `${BASELINE_FILE} runtime script 集合与 ${runtimeSourceCommit.slice(0, 10)} 不一致`,
    );
  }
  const runtimeGitPaths = runtimeEntries.map(
    ([fileName]) => `apps/desktop/drizzle/scripts/${fileName}`,
  );
  const runtimeBlobs = readGitBlobsBatch(repoRoot, runtimeSourceCommit, runtimeGitPaths);
  for (const [fileName, expectedHash] of runtimeEntries) {
    const gitPath = `apps/desktop/drizzle/scripts/${fileName}`;
    const sourceContent = runtimeBlobs.get(gitPath);
    if (sourceContent === undefined) {
      throw new Error(`git cat-file --batch missing blob: ${runtimeSourceCommit}:${gitPath}`);
    }
    const sourceHash = normalizedSha256(sourceContent);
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

function findFrozenMigrationChangesForCommit(
  repoRoot,
  commit,
  authoritativeRuntimePaths = new Set(),
) {
  const treePaths = runGit(repoRoot, [
    'ls-tree',
    '-r',
    '--name-only',
    commit,
    '--',
    'apps/desktop/drizzle',
  ])
    .split(/\r?\n/)
    .filter(Boolean);
  const migrationPaths = treePaths.filter((gitPath) => MIGRATION_PATH_RE.test(gitPath));
  const frozenScriptPaths = new Set(
    treePaths.filter((gitPath) => MIGRATION_SCRIPT_PATH_RE.test(gitPath)),
  );
  const hasFrozenBaseline = treePaths.includes(BASELINE_GIT_PATH);

  const migrationChecks = [];
  const batchPaths = [];
  if (hasFrozenBaseline) {
    batchPaths.push(BASELINE_GIT_PATH);
  }
  for (const gitPath of migrationPaths) {
    const currentPath = path.join(repoRoot, ...gitPath.split('/'));
    const existsNow = fs.existsSync(currentPath);
    if (!existsNow) {
      migrationChecks.push({ gitPath, currentPath, existsNow: false });
      continue;
    }
    batchPaths.push(gitPath);
    const scriptPath = companionScriptPath(gitPath);
    const skipScript = authoritativeRuntimePaths.has(scriptPath);
    if (skipScript) {
      migrationChecks.push({ gitPath, currentPath, existsNow: true, skipScript: true });
      continue;
    }
    const scriptExistsAtBaseline = frozenScriptPaths.has(scriptPath);
    const currentScriptPath = path.join(repoRoot, ...scriptPath.split('/'));
    const scriptExistsNow = fs.existsSync(currentScriptPath);
    if (scriptExistsAtBaseline && scriptExistsNow) {
      batchPaths.push(scriptPath);
    }
    migrationChecks.push({
      gitPath,
      currentPath,
      existsNow: true,
      skipScript: false,
      scriptPath,
      currentScriptPath,
      scriptExistsAtBaseline,
      scriptExistsNow,
    });
  }

  const frozenBlobs = hasFrozenBaseline
    ? readGitBlobsBatch(repoRoot, commit, batchPaths)
    : new Map();

  const violations = [];
  try {
    const frozenBaselineContent = hasFrozenBaseline
      ? frozenBlobs.get(BASELINE_GIT_PATH)
      : readGitBlobsBatch(repoRoot, commit, [BASELINE_GIT_PATH]).get(BASELINE_GIT_PATH);
    const frozenBaseline = JSON.parse(frozenBaselineContent);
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
  for (const check of migrationChecks) {
    if (!check.existsNow) {
      violations.push({ path: check.gitPath, kind: 'deleted' });
      continue;
    }
    const frozenContent = frozenBlobs.get(check.gitPath);
    const currentContent = fs.readFileSync(check.currentPath, 'utf-8');
    if (normalizedSha256(frozenContent) !== normalizedSha256(currentContent)) {
      violations.push({ path: check.gitPath, kind: 'modified' });
    }

    if (check.skipScript) continue;
    if (!check.scriptExistsAtBaseline && check.scriptExistsNow) {
      violations.push({ path: check.scriptPath, kind: 'added-runtime-script' });
      continue;
    }
    if (check.scriptExistsAtBaseline && !check.scriptExistsNow) {
      violations.push({ path: check.scriptPath, kind: 'deleted' });
      continue;
    }
    if (check.scriptExistsAtBaseline) {
      const frozenScript = frozenBlobs.get(check.scriptPath);
      const currentScript = fs.readFileSync(check.currentScriptPath, 'utf-8');
      if (normalizedSha256(frozenScript) !== normalizedSha256(currentScript)) {
        violations.push({ path: check.scriptPath, kind: 'modified' });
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

export function findFrozenMigrationChanges(repoRoot, ref, authoritativeRuntimePaths = new Set()) {
  const commit = resolveCommit(repoRoot, ref);
  return findFrozenMigrationChangesForCommit(repoRoot, commit, authoritativeRuntimePaths);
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
    ? findFrozenMigrationChangesForCommit(
        repoRoot,
        baseline.commit,
        new Set(fixedCheck.runtimeScriptPaths),
      )
    : null;
  return { fixedCheck, baseline, mainCheck };
}
