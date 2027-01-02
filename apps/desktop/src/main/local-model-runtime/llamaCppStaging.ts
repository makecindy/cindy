import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

const PREFIX = 'model-download-';
const OWNER = 'owner.json';
const CHECKPOINT = 'checkpoint.json';

interface StagedFile {
  name: string;
  size: number;
  sha256: string;
}

export interface StagingCheckpoint {
  model: string;
  repo: string;
  revision: string;
  files: StagedFile[];
}

function serialize({ model, repo, revision, files }: StagingCheckpoint): string {
  return JSON.stringify({
    version: 1,
    model,
    repo,
    revision,
    files: files.map(({ name, size, sha256 }) => ({ name, size, sha256 })),
  });
}

function writeOwner(directory: string, pid: number | null): Promise<void> {
  return writeFile(path.join(directory, OWNER), JSON.stringify({ version: 1, pid }));
}

async function ownerState(directory: string): Promise<'released' | 'ended' | 'possibly-active'> {
  let owner: { version?: unknown; pid?: unknown } | null;
  try {
    owner = JSON.parse(await readFile(path.join(directory, OWNER), 'utf8'));
  } catch {
    return 'possibly-active';
  }
  if (owner?.version !== 1) return 'possibly-active';
  if (owner.pid === null) return 'released';
  if (typeof owner.pid !== 'number' || !Number.isSafeInteger(owner.pid) || owner.pid <= 0)
    return 'possibly-active';
  if (owner.pid === process.pid) return 'ended';
  try {
    process.kill(owner.pid, 0);
    return 'possibly-active';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'ended' : 'possibly-active';
  }
}

async function readCheckpoint(directory: string): Promise<{ raw: string; model?: string }> {
  let raw = '';
  try {
    raw = await readFile(path.join(directory, CHECKPOINT), 'utf8');
    const model: unknown = JSON.parse(raw)?.model;
    return { raw, model: typeof model === 'string' ? model : undefined };
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT')
      return { raw };
    throw error;
  }
}

export async function hasModelStaging(root: string): Promise<boolean> {
  const names = await readdir(root).catch(() => []);
  return names.some((name) => name.startsWith(PREFIX));
}

export async function reclaimModelStagingLocked(
  root: string,
  wanted?: StagingCheckpoint,
): Promise<string | undefined> {
  let resumable: string | undefined;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(PREFIX)) continue;
    const directory = path.join(root, entry.name);
    const owner = await ownerState(directory);
    if (owner === 'possibly-active') continue;
    const saved = await readCheckpoint(directory).catch(() => null);
    if (!saved) continue;
    if (wanted && !resumable && saved.raw === serialize(wanted)) {
      resumable = directory;
      continue;
    }
    if (owner === 'ended' || !saved.model || saved.model === wanted?.model)
      await rm(directory, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
  return resumable;
}

export async function openModelStagingLocked(
  root: string,
  checkpoint: StagingCheckpoint,
): Promise<string> {
  const resumable = await reclaimModelStagingLocked(root, checkpoint);
  const directory = resumable ?? (await mkdtemp(path.join(root, PREFIX)));
  try {
    await writeOwner(directory, process.pid);
    if (!resumable) await writeFile(path.join(directory, CHECKPOINT), serialize(checkpoint));
    return directory;
  } catch (error) {
    if (!resumable) await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

export async function stagedBytes(directory: string, files: StagedFile[]): Promise<number> {
  let bytes = 0;
  for (const file of files) {
    const target = path.join(directory, path.basename(file.name));
    for (const candidate of [target, `${target}.part`])
      bytes += (await stat(candidate).catch(() => undefined))?.size ?? 0;
  }
  return bytes;
}

export async function releaseModelStaging(directory: string): Promise<void> {
  await writeOwner(directory, null).catch(() => {});
}

export async function removeStagingRecords(directory: string): Promise<void> {
  for (const name of [OWNER, CHECKPOINT])
    await rm(path.join(directory, name), { force: true }).catch(() => {});
}
