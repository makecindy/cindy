import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isIgnoredSkillPackagePath } from './packageIgnore';

async function streamSha256(filePath: string, strict: boolean): Promise<string> {
  const handle = strict ? await fs.promises.open(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)) : undefined;
  try {
    const stream = handle ? handle.createReadStream({ autoClose: false }) : fs.createReadStream(filePath);
    const hash = crypto.createHash('sha256');
    for await (const chunk of stream) hash.update(chunk);
    return hash.digest('hex');
  } finally {
    await handle?.close();
  }
}

async function entryStamp(file: string, directory: boolean): Promise<string> {
  const stat = await fs.promises.lstat(file, { bigint: true });
  if ((directory ? !stat.isDirectory() : !stat.isFile()) || await fs.promises.realpath(file) !== file) {
    throw new Error('Skill entry changed during hashing');
  }
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(':');
}

async function walk(dir: string, rootDir: string, lines: string[], strict: boolean): Promise<void> {
  const directoryStamp = strict ? await entryStamp(dir, true) : null;
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (strict) throw error;
    return;
  }

  for (const e of entries) {
    const fullPath = path.join(dir, e.name);
    const rel = path.relative(rootDir, fullPath).split(path.sep).join('/');
    if (isIgnoredSkillPackagePath(rel)) continue;

    if (e.isDirectory()) {
      await walk(fullPath, rootDir, lines, strict);
      continue;
    }

    if (!e.isFile()) continue;

    const fileStamp = strict ? await entryStamp(fullPath, false) : null;
    const contentHash = await streamSha256(fullPath, strict);
    if (fileStamp !== null && await entryStamp(fullPath, false) !== fileStamp) throw new Error('Skill file changed during hashing');
    lines.push(`${rel}:${contentHash}`);
  }
  if (directoryStamp !== null && await entryStamp(dir, true) !== directoryStamp) throw new Error('Skill directory changed during hashing');
}

export interface FolderHashEntry {
  path: string;
  sha256: string;
}

export interface FolderHashDetailed {
  hash: string;
  manifest: FolderHashEntry[];
}

function hashLines(lines: string[]): string {
  return crypto.createHash('sha256').update(lines.sort().join('\n')).digest('hex');
}

export function hashFolderManifest(files: readonly FolderHashEntry[]): string {
  return hashLines(files.map(file => `${file.path}:${file.sha256}`));
}

export async function computeFolderHashDetailed(
  absolutePath: string,
  { strict = false }: { strict?: boolean } = {},
): Promise<FolderHashDetailed> {
  const lines: string[] = [];
  const root = strict ? await fs.promises.realpath(absolutePath) : absolutePath;
  await walk(root, root, lines, strict);
  const finalHash = hashLines(lines);

  const manifest: FolderHashEntry[] = lines.map((l) => {
    const colonIdx = l.length - 65;
    return { path: l.slice(0, colonIdx), sha256: l.slice(colonIdx + 1) };
  });

  return { hash: finalHash, manifest };
}

export async function computeFolderHash(absolutePath: string, options?: { strict?: boolean }): Promise<string> {
  const { hash } = await computeFolderHashDetailed(absolutePath, options);
  return hash;
}
