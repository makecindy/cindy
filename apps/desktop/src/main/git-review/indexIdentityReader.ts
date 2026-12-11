import { runGit } from './gitRunner.js';

function literalPathspec(gitPath: string): string {
  return `:(top,literal)${gitPath}`;
}

const MAX_BATCH_PATHSPEC_BYTES = 12_000;
const MAX_BATCH_PATHS = 500;

export interface IndexIdentityBatchLimits {
  maxBatchPathspecBytes?: number;
  maxBatchPaths?: number;
}

export function splitIntoBatches(
  paths: readonly string[],
  limits?: IndexIdentityBatchLimits,
): string[][] {
  const maxBytes = limits?.maxBatchPathspecBytes ?? MAX_BATCH_PATHSPEC_BYTES;
  const maxPaths = limits?.maxBatchPaths ?? MAX_BATCH_PATHS;
  const batches: string[][] = [];
  let current: string[] = [];
  let currentBytes = 0;
  for (const p of paths) {
    const bytes = Buffer.byteLength(p, 'utf8') + 20;
    if (current.length > 0 && (currentBytes + bytes > maxBytes || current.length >= maxPaths)) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(p);
    currentBytes += bytes;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

export async function readStagedIndexIdentity(
  repoRoot: string,
  rawPaths: readonly string[],
  limits?: IndexIdentityBatchLimits,
): Promise<string[]> {
  const paths = [...new Set(rawPaths)]
    .filter((p) => p.length > 0)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (paths.length === 0) return [];

  const entriesByPath = new Map<string, string[]>();
  for (const batch of splitIntoBatches(paths, limits)) {
    const budget = batch.reduce((n, p) => n + (Buffer.byteLength(p, 'utf8') + 128) * 3, 0);
    const { stdout } = await runGit(
      ['ls-files', '--stage', '-z', '--', ...batch.map(literalPathspec)],
      { cwd: repoRoot, maxStdoutBytes: Math.max(1024 * 1024, budget) },
    );
    for (const record of stdout.split('\0')) {
      if (!record) continue;
      const tab = record.indexOf('\t');
      if (tab < 0) continue;
      const [mode, oid, stage] = record.slice(0, tab).trim().split(/\s+/);
      const filePath = record.slice(tab + 1);
      if (!mode || !oid || !stage || !filePath) continue;
      const rows = entriesByPath.get(filePath) ?? [];
      rows.push(`${mode} ${stage} ${oid}\t${filePath}`);
      entriesByPath.set(filePath, rows);
    }
  }

  const records: string[] = [];
  for (const p of paths) {
    const rows = entriesByPath.get(p);
    if (rows && rows.length > 0) {
      records.push(...rows.sort());
    } else {
      records.push(`absent\t${p}`);
    }
  }
  return records;
}
