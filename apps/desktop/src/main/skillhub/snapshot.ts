import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { getUserDataDir } from '../userDataPath';
import { ownerScopedPath } from '../dataOwnerPath';

import { createLogger, maskPath } from '../logger';
import { isIgnoredSkillPackagePath } from './packageIgnore';
import { isPathWithin } from './skillPathPolicy';

const log = createLogger('skillhub:snapshot');

function safeDirName(name: string): string {
  return Buffer.from(name, 'utf8').toString('base64url');
}

export function getSnapshotPath(name: string, ownerId?: string | null): string {
  const profile = getUserDataDir();
  const root = ownerId ? ownerScopedPath(profile, ownerId) : profile;
  return path.join(root, 'skillhub-snapshots', safeDirName(name));
}

function readableSnapshotPath(name: string, ownerId?: string | null): string | null {
  try {
    if (ownerId !== undefined && !ownerId) return null;
    const snapshot = getSnapshotPath(name, ownerId);
    const profile = getUserDataDir();
    const physical = path.join(fs.realpathSync.native(profile), path.relative(profile, snapshot));
    return fs.realpathSync.native(snapshot) === physical && fs.lstatSync(snapshot, { bigint: true }).isDirectory()
      ? physical : null;
  } catch { return null; }
}

export function snapshotExists(name: string, ownerId?: string | null): boolean {
  return readableSnapshotPath(name, ownerId) !== null;
}

async function copyDir(src: string, dst: string, rootDir = src): Promise<void> {
  await fs.promises.mkdir(dst, { recursive: true });
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(src, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const srcPath = path.join(src, e.name);
    const rel = path.relative(rootDir, srcPath).split(path.sep).join('/');
    if (isIgnoredSkillPackagePath(rel)) continue;
    const dstPath = path.join(dst, e.name);
    if (e.isDirectory()) {
      await copyDir(srcPath, dstPath, rootDir);
    } else if (e.isFile()) {
      await fs.promises.copyFile(srcPath, dstPath);
    }
  }
}

export function readPublishFile(root: string, file: string, remaining = 50 * 1024 * 1024): Buffer {
  const resolved = fs.realpathSync.native(file);
  if (!isPathWithin(root, resolved)) throw new Error('Skill file moved outside its source');
  const entry = fs.lstatSync(file, { bigint: true });
  if (!entry.isFile() || entry.ino === 0n || entry.size > BigInt(remaining)) throw new Error('Invalid Skill file');
  const fd = fs.openSync(resolved, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (opened.ino !== entry.ino || opened.dev !== entry.dev || !opened.isFile()) throw new Error('Skill file changed');
    const data = Buffer.alloc(Number(entry.size));
    let offset = 0;
    while (offset < data.length) {
      const count = fs.readSync(fd, data, offset, data.length - offset, offset);
      if (!count) throw new Error('Skill file changed');
      offset += count;
    }
    const end = fs.fstatSync(fd, { bigint: true });
    if (end.size !== entry.size || end.ctimeNs !== entry.ctimeNs || end.mtimeNs !== entry.mtimeNs
      || fs.realpathSync.native(file) !== resolved) throw new Error('Skill file changed');
    return data;
  } finally { fs.closeSync(fd); }
}

export function stagePublishSnapshot(source: string, destination: string, check: () => void): void {
  const canonical = fs.realpathSync.native(source);
  let files = 0, bytes = 0;
  const walk = (dir: string, target: string): void => {
    if (!isPathWithin(canonical, fs.realpathSync.native(dir))) throw new Error('Skill directory changed');
    check();
    fs.mkdirSync(target, { mode: 0o700 });
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (isIgnoredSkillPackagePath(path.relative(canonical, file).split(path.sep).join('/'))) continue;
      const out = path.join(target, entry.name);
      if (entry.isDirectory()) walk(file, out);
      if (!entry.isFile()) continue;
      if (++files > 2_000) throw new Error('Skill has too many files');
      const data = readPublishFile(canonical, file, 50 * 1024 * 1024 - bytes);
      bytes += data.length;
      check();
      fs.writeFileSync(out, data, { mode: 0o600, flag: 'wx' });
    }
  };
  walk(canonical, destination);
}

async function rmDir(dir: string): Promise<void> {
  try {
    await fs.promises.rm(dir, { recursive: true, force: true });
  } catch (err) {
    log.warn(`rmDir failed for ${maskPath(dir)}:`, err);
  }
}

export async function writeSnapshot(absolutePath: string, name: string, ownerId?: string | null): Promise<void> {
  const dst = getSnapshotPath(name, ownerId);
  await rmDir(dst);
  await copyDir(absolutePath, dst);
  log.info(`wrote snapshot for ${name} → ${dst}`);
}

export type ChangeKind = 'added' | 'removed' | 'modified';

export interface FileChange {
  path: string;
  kind: ChangeKind;
  isBinary: boolean;
  oldContent: string;
  newContent: string;
  oldSize: number;
  newSize: number;
}

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.tiff',
  '.ttf', '.otf', '.woff', '.woff2', '.eot',
  '.mp3', '.mp4', '.wav', '.ogg', '.webm', '.avi', '.mov',
  '.zip', '.gz', '.tar', '.7z', '.bin', '.exe', '.dll', '.so', '.dylib',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.psd', '.ai', '.sketch', '.fig',
]);

const TEXT_READ_MAX = 1024 * 1024;

function looksBinary(filePath: string, fileSize: number): boolean {
  const ext = path.extname(filePath).toLowerCase();
  if (BINARY_EXTENSIONS.has(ext)) return true;
  if (fileSize > TEXT_READ_MAX) return true;
  return false;
}

function streamSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(filePath)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')))
      .on('error', reject);
  });
}

interface FileEntry {
  relPath: string;
  size: number;
  sha256: string;
}

async function listFiles(
  rootDir: string,
  skip?: (rel: string, size: number | null) => boolean,
  strictRead = false,
): Promise<Map<string, FileEntry>> {
  const map = new Map<string, FileEntry>();

  async function walk(dir: string): Promise<void> {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (strictRead) throw error;
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      const rel = path.relative(rootDir, full).split(path.sep).join('/');
      if (isIgnoredSkillPackagePath(rel)) continue;
      if (e.isDirectory()) {
        if (skip?.(rel, null)) continue;
        await walk(full);
        continue;
      }
      if (!e.isFile()) continue;
      const { size: byteSize } = await fs.promises.stat(full, { bigint: true });
      const size = Number(byteSize);
      if (skip?.(rel, size)) continue;
      const sha256 = await streamSha256(full);
      map.set(rel, { relPath: rel, size, sha256 });
    }
  }

  await walk(rootDir);
  return map;
}

async function readText(filePath: string, strictRead = false): Promise<string> {
  try {
    const buf = await fs.promises.readFile(filePath);
    return buf.toString('utf8');
  } catch (error) {
    if (strictRead) throw error;
    return '';
  }
}

export interface SnapshotDiffResult {
  hasSnapshot: boolean;
  changes: FileChange[];
}

export async function computeTwoDirDiff(
  oldDir: string | null,
  newDir: string,
  opts?: {
    strictRead?: boolean;
    skipOld?: (rel: string, size: number | null) => boolean;
    skipNew?: (rel: string, size: number | null) => boolean;
  },
): Promise<FileChange[]> {
  const [oldMap, newMap] = await Promise.all([
    oldDir ? listFiles(oldDir, opts?.skipOld, opts?.strictRead) : Promise.resolve(new Map<string, FileEntry>()),
    listFiles(newDir, opts?.skipNew, opts?.strictRead),
  ]);

  const changes: FileChange[] = [];
  const allPaths = new Set<string>([...oldMap.keys(), ...newMap.keys()]);

  for (const rel of allPaths) {
    const oldEntry = oldMap.get(rel);
    const newEntry = newMap.get(rel);

    let kind: ChangeKind;
    if (oldEntry && !newEntry) kind = 'removed';
    else if (!oldEntry && newEntry) kind = 'added';
    else if (oldEntry && newEntry) {
      if (oldEntry.sha256 === newEntry.sha256) continue;
      kind = 'modified';
    } else continue;

    const oldPath = oldEntry && oldDir ? path.join(oldDir, rel.split('/').join(path.sep)) : '';
    const newPath = newEntry ? path.join(newDir, rel.split('/').join(path.sep)) : '';
    const isBinary =
      looksBinary(rel, Math.max(oldEntry?.size ?? 0, newEntry?.size ?? 0));

    const change: FileChange = {
      path: rel,
      kind,
      isBinary,
      oldContent: '',
      newContent: '',
      oldSize: oldEntry?.size ?? 0,
      newSize: newEntry?.size ?? 0,
    };

    if (!isBinary) {
      if (oldEntry) change.oldContent = await readText(oldPath, opts?.strictRead);
      if (newEntry) change.newContent = await readText(newPath, opts?.strictRead);
    }

    changes.push(change);
  }

  changes.sort((a, b) => a.path.localeCompare(b.path));
  return changes;
}

export async function computeSnapshotDiff(
  absolutePath: string,
  name: string,
  ownerId?: string | null,
): Promise<SnapshotDiffResult> {
  const snapshotDir = readableSnapshotPath(name, ownerId);
  if (!snapshotDir) {
    log.info(`no snapshot for ${name}`);
    return { hasSnapshot: false, changes: [] };
  }
  const changes = await computeTwoDirDiff(snapshotDir, absolutePath);

  log.info(
    `diff for ${name}: ${changes.length} changes ` +
      `(M=${changes.filter((c) => c.kind === 'modified').length} ` +
      `A=${changes.filter((c) => c.kind === 'added').length} ` +
      `R=${changes.filter((c) => c.kind === 'removed').length})`,
  );

  return { hasSnapshot: true, changes };
}
