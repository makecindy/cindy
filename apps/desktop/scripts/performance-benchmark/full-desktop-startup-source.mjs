import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const sourceExtension = /\.(?:ts|tsx|js|jsx|mjs|cjs|json|css|scss|html|yaml|yml|toml|md|txt|proto|graphql|wasm|node|rs|py|ps1|c|cc|cpp|h|hpp|svg|png|jpg|jpeg|webp|ico|woff2?|ttf)$/i;

/** Dirty runtime/build inputs only; HEAD covers every unchanged tracked file. */
export function isStartupSourcePath(file) {
  const name = file.replaceAll('\\', '/');
  if (name.includes('/node_modules/') || name.includes('/logs/') || name.includes('/.vite/')) return false;
  if (['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'].includes(name)) return true;
  if (name.startsWith('config/')) return sourceExtension.test(name);
  if (name.startsWith('scripts/')) return sourceExtension.test(name);
  if (name.startsWith('packages/')) return sourceExtension.test(name);
  if (name.startsWith('apps/desktop/src/') || name.startsWith('apps/desktop/scripts/')
    || name.startsWith('apps/desktop/resources/')) return sourceExtension.test(name);
  if (name.startsWith('apps/desktop/') && !name.slice('apps/desktop/'.length).includes('/'))
    return sourceExtension.test(name);
  return false;
}

function gitList(repoRoot, args, runGit) {
  const result = runGit(args, repoRoot);
  const output = Buffer.isBuffer(result) ? result : Buffer.from(result);
  return output.toString('utf8').split('\0').filter(Boolean);
}

async function sourceEntry(repoRoot, file, origin) {
  const fullPath = path.join(repoRoot, file);
  const relative = path.relative(repoRoot, fullPath);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative))
    throw new Error('source-path-outside-repository');
  let kind = 'missing';
  let digest = null;
  let size = 0;
  let mode = null;
  try {
    const info = await lstat(fullPath);
    mode = info.mode & 0o777;
    if (info.isSymbolicLink()) {
      // A link target can change outside Git's view while this digest stays
      // constant. Refuse the sample instead of calling that state reproducible.
      throw new Error('source-symlink-unsupported');
    } else if (info.isFile()) {
      if (info.size > 64 * 1024 * 1024) throw new Error('source-file-too-large');
      kind = 'file';
      const contents = await readFile(fullPath);
      digest = sha256(contents);
      size = contents.length;
    } else {
      throw new Error('source-path-not-file');
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  if (kind === 'missing' && origin === 'untracked-source')
    throw new Error('untracked-source-changed-during-snapshot');
  return { path: file.replaceAll('\\', '/'), origin, kind, mode, size, digest };
}

/** Does not save source text or ignored files. Caller also records the exact HEAD. */
export async function collectStartupSourceFingerprint(repoRoot, {
  runGit = (args, cwd) => execFileSync('git', args, { cwd, maxBuffer: 32 * 1024 * 1024 }),
} = {}) {
  const tracked = gitList(repoRoot, ['diff', '--name-only', '--no-renames', '-z', 'HEAD', '--'], runGit)
    .filter(isStartupSourcePath);
  const untracked = gitList(repoRoot, ['ls-files', '--others', '--exclude-standard', '-z', '--'], runGit)
    .filter(isStartupSourcePath);
  const byPath = new Map();
  for (const file of tracked) byPath.set(file, 'tracked-diff');
  for (const file of untracked) byPath.set(file, 'untracked-source');
  const entries = [];
  for (const [file, origin] of [...byPath.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
    entries.push(await sourceEntry(repoRoot, file, origin));
  const digest = sha256(JSON.stringify({ version: 1, entries }));
  return {
    schemaVersion: 1,
    scope: 'head-plus-dirty-runtime-source',
    digest,
    trackedDiffCount: entries.filter((entry) => entry.origin === 'tracked-diff').length,
    untrackedSourceCount: entries.filter((entry) => entry.origin === 'untracked-source').length,
    entries,
  };
}
