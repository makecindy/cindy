import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSelfHostRegions } from './self-host-region.mjs';

const defaultMobileDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export function parseGitWorktreeEntries(text) {
  const entries = [];
  let current = null;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      current = { path: line.slice('worktree '.length), branch: null };
      entries.push(current);
    } else if (current && line.startsWith('branch ')) {
      current.branch = line.slice('branch '.length);
    }
  }
  return entries;
}

export function ensureMobileLocalRegionConfig(options = {}) {
  const mobileDir = path.resolve(options.mobileDir ?? defaultMobileDir);
  const worktreeRoot = path.resolve(mobileDir, '../..');
  const configPath = path.join(mobileDir, 'scripts', 'self-host-regions.json');
  const validateConfig = options.validateConfig ?? ((candidate) => loadSelfHostRegions({ filePath: candidate, mode: 'local' }));

  if (fs.existsSync(configPath)) {
    validateConfig(configPath);
    return { configPath, copiedFrom: null };
  }

  const entries = options.worktreeEntries ?? readWorktreeEntries(worktreeRoot);
  const candidates = entries
    .filter((entry) => path.resolve(entry.path) !== worktreeRoot)
    .sort((a, b) => candidateRank(a) - candidateRank(b));
  const invalidCandidates = [];

  for (const candidate of candidates) {
    const sourcePath = path.join(candidate.path, 'apps', 'mobile', 'scripts', 'self-host-regions.json');
    if (!fs.existsSync(sourcePath)) continue;
    try {
      validateConfig(sourcePath);
    } catch {
      invalidCandidates.push(sourcePath);
      continue;
    }
    const published = publishValidatedConfig(sourcePath, configPath, validateConfig);
    validateConfig(configPath);
    return { configPath, copiedFrom: published ? sourcePath : null };
  }

  const invalidHint = invalidCandidates.length > 0
    ? ` Found ${invalidCandidates.length} invalid config candidate(s); values were not copied.`
    : '';

  const examplePath = path.join(mobileDir, 'scripts', 'self-host-regions.json.example');
  if (fs.existsSync(examplePath)) {
    validateConfig(examplePath);
    const published = publishValidatedConfig(examplePath, configPath, validateConfig);
    validateConfig(configPath);
    console.warn(
      `[cindy] Missing ${configPath}; created it from the blank template ` +
        '(built-in app identity, analytics/Google sign-in disabled). ' +
        `Edit the file to customize.${invalidHint}`,
    );
    return { configPath, copiedFrom: published ? examplePath : null, createdFromExample: true };
  }

  throw new Error(
    `Missing mobile local region config: ${configPath}. Copy self-host-regions.json from a configured Cindy worktree or fill self-host-regions.json.example.${invalidHint}`,
  );
}

function publishValidatedConfig(sourcePath, configPath, validateConfig) {
  const tempPath = `${configPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.copyFileSync(sourcePath, tempPath, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(tempPath, 0o600);
    validateConfig(tempPath);
    try {
      fs.linkSync(tempPath, configPath);
      return true;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      return false;
    }
  } finally {
    fs.rmSync(tempPath, { force: true });
  }
}

export function formatMobileLocalConfigStatus(result, worktreeRoot) {
  if (result.createdFromExample) {
    return '==> Created mobile local config from the blank template (built-in app identity, analytics/Google sign-in disabled); edit apps/mobile/scripts/self-host-regions.json to customize';
  }
  if (!result.copiedFrom) return null;
  return `==> Reused validated mobile local config from ${path.relative(path.dirname(worktreeRoot), result.copiedFrom)} (values hidden)`;
}

function readWorktreeEntries(worktreeRoot) {
  try {
    const text = execFileSync('git', ['worktree', 'list', '--porcelain'], {
      cwd: worktreeRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return parseGitWorktreeEntries(text);
  } catch {
    return [];
  }
}

function candidateRank(entry) {
  const basename = path.basename(entry.path);
  if (basename.endsWith('personal-client')) return 0;
  if (entry.branch === 'refs/heads/main' || entry.branch === 'refs/heads/master') return 1;
  return 2;
}
