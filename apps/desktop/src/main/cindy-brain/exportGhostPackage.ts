import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import JSZip from 'jszip';
import { encodeLocalPluginShareContent } from '@cindy/plugin-protocol';

import { type InstalledGhost } from '../../shared/ghost.js';
import { findInstalledGhostByInstanceId, isGhostInstanceId } from '../../shared/pluginIdentity.js';
import {
  MAX_BASIC_CINDY_FILE_BYTES,
  MAX_BASIC_UNCOMPRESSED_BYTES,
  MAX_BASIC_ZIP_ENTRIES,
  MAX_NODE_CINDY_FILE_BYTES,
  MAX_NODE_UNCOMPRESSED_BYTES,
  MAX_NODE_ZIP_ENTRIES,
} from './GhostManager.js';
import { pinDirectory } from '../utils/pinnedDirectory.js';
import { readToLength } from '../utils/readBoundedFile.js';
import { sameStableFileState } from './ghostContentTree.js';
import { GHOST_SIGNATURE_FILE, MAX_SIGNATURE_FILE_BYTES } from './ghostSignature.js';
import { unixRegularFilePermissionsForArchive } from './ghostZipPermissions.js';

export type ExportGhostPackageResult =
  | { status: 'saved'; savedPath: string }
  | { status: 'canceled' }
  | { status: 'invalid_id' }
  | { status: 'not_installed' }
  | {
      status: 'error';
      code:
        | 'read_failed'
        | 'compress_failed'
        | 'dialog_failed'
        | 'write_failed'
        | 'too_large'
        | 'verify_failed';
    };

export interface ExportGhostPackageDeps {
  listInstalled: () => InstalledGhost[];
  showSaveDialog(opts: {
    defaultPath: string;
    filters: Array<{ name: string; extensions: string[] }>;
  }): Promise<{ canceled: boolean; filePath?: string }>;
  getDownloadsDir(): string;
  fileTypeLabel: string;
  writeFile(filePath: string, data: Buffer): Promise<void>;
  inspectPackage(filePath: string): Promise<boolean>;
}

const WINDOWS_RESERVED_BASENAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export function sanitizeExportFileNamePart(name: string): string {
  let cleaned = name
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .slice(0, 80)
    .trim()
    .replace(/[. ]+$/, '');
  const stem = cleaned.split('.', 1)[0] ?? cleaned;
  if (WINDOWS_RESERVED_BASENAME.test(stem)) cleaned = `_${cleaned}`;
  return cleaned;
}

function capToByteLength(s: string, maxBytes: number): string {
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  let out = '';
  let bytes = 0;
  for (const ch of s) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (bytes + b > maxBytes) break;
    out += ch;
    bytes += b;
  }
  return out;
}

const MAX_EXPORT_BASENAME_BYTES = 249;

interface PackageEntry {
  rel: string;
  data: Buffer;
  unixPermissions: number;
}

interface SignedDoc {
  raw: Buffer;
  unixPermissions: number;
  files: Array<{ path: string; sha256: string; bytes: number }>;
}

interface PackageReads {
  directory(path: string): void;
  read(file: string, maxBytes: number): Promise<{ bytes: Buffer; stat: fs.BigIntStats }>;
}

function pinnedPackage(root: string, extra?: PackageReads) {
  const pins = new Map<string, { pin: ReturnType<typeof pinDirectory>; refs: number }>();
  const stats = new Map<string, fs.BigIntStats>();
  const changed = () => { throw new Error('Installed plugin directory changed'); };
  const sameDir = (a: fs.BigIntStats, b: fs.BigIntStats) =>
    a.isDirectory() && b.isDirectory() && a.dev === b.dev && a.ino === b.ino &&
    a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs;
  function checkRelative(dir: string): void {
    const rel = path.relative(root, dir);
    if (rel.startsWith('..' + path.sep) || rel === '..' || path.isAbsolute(rel)) return changed();
  }
  function release(acquired: string[]): void {
    for (let i = acquired.length - 1; i >= 0; i--) {
      const dir = acquired[i]!;
      const entry = pins.get(dir);
      if (!entry) continue;
      entry.refs -= 1;
      if (dir !== root && entry.refs === 0) {
        pins.delete(dir);
        entry.pin.close();
      }
    }
  }
  function acquireChain(dir: string): { path: string; acquired: string[] } {
    checkRelative(dir);
    const acquired: string[] = [];
    try {
      const parent = dir === root ? undefined : acquireChain(path.dirname(dir));
      if (parent) acquired.push(...parent.acquired);
      const name = dir === root ? root : path.join(parent!.path, path.basename(dir));
      let entry = pins.get(dir);
      if (!entry) {
        const pin = pinDirectory(root, dir);
        const expected = stats.get(dir);
        if (expected && !sameDir(pin.stat, expected)) {
          pin.close();
          return changed();
        }
        stats.set(dir, pin.stat);
        entry = { pin, refs: 0 };
        pins.set(dir, entry);
      }
      entry.refs += 1;
      acquired.push(dir);
      extra?.directory(dir);
      const stat = fs.lstatSync(name, { bigint: true });
      if (!sameDir(stat, entry.pin.stat)) return changed();
      return { path: entry.pin.path, acquired };
    } catch (error) {
      release(acquired);
      throw error;
    }
  }
  function directory(dir: string): string {
    checkRelative(dir);
    const name = dir === root ? root : path.join(directory(path.dirname(dir)), path.basename(dir));
    const entry = pins.get(dir);
    if (!entry) return changed();
    extra?.directory(dir);
    const stat = fs.lstatSync(name, { bigint: true });
    if (!sameDir(stat, entry.pin.stat)) return changed();
    return entry.pin.path;
  }
  async function withDirectory<T>(dir: string, consume: (pinnedDir: string) => T | Promise<T>): Promise<T> {
    const held = acquireChain(dir);
    try {
      return await consume(held.path);
    } finally {
      release(held.acquired);
    }
  }
  return {
    directory,
    withDirectory,
    async read(file: string, limit: number, verifySize = false) {
      const parent = path.dirname(file);
      return withDirectory(parent, async (pinnedParent) => {
        const name = path.join(pinnedParent, path.basename(file));
        const named = fs.lstatSync(name, { bigint: true });
        if (!named.isFile() || named.nlink !== 1n) return changed();
        if (verifySize && named.size !== BigInt(limit)) return changed();
        if (named.size > BigInt(limit)) throw new ExportTooLargeError();
        const handle = await fs.promises.open(name, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
        try {
          const stat = await handle.stat({ bigint: true });
          if (stat.nlink !== 1n || !sameStableFileState(named, stat)) return changed();
          directory(parent);
          const expectedSize = Number(stat.size);
          const bytes = await readToLength(handle, expectedSize);
          const after = await handle.stat({ bigint: true });
          if (bytes.length !== expectedSize || after.nlink !== 1n || !sameStableFileState(stat, after)) return changed();
          if (extra) {
            const verification = await readToLength(handle, expectedSize);
            const verified = await handle.stat({ bigint: true });
            if (verification.length !== expectedSize || verified.nlink !== 1n || !bytes.equals(verification) ||
                !sameStableFileState(after, verified)) return changed();
          }
          directory(parent);
          if (!sameStableFileState(stat, fs.lstatSync(name, { bigint: true }))) return changed();
          return { bytes, stat };
        } finally { await handle.close(); }
      });
    },
    verify() {
      for (const dir of stats.keys()) {
        const held = acquireChain(dir);
        release(held.acquired);
      }
    },
    close() {
      for (const entry of [...pins.values()].reverse()) entry.pin.close();
      pins.clear();
    },
  };
}
type PinnedReads = ReturnType<typeof pinnedPackage>;

async function readSignedDoc(dir: string, reads: PinnedReads): Promise<SignedDoc | null> {
  const sigPath = path.join(dir, GHOST_SIGNATURE_FILE);
  let content: Awaited<ReturnType<PinnedReads['read']>>;
  try {
    content = await reads.read(sigPath, MAX_SIGNATURE_FILE_BYTES);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const { bytes: raw, stat } = content;
  const doc = JSON.parse(raw.toString('utf8')) as {
    statement?: { files?: Array<{ path?: unknown; sha256?: unknown; bytes?: unknown }> };
  };
  const files = doc?.statement?.files;
  if (!Array.isArray(files)) throw new Error('invalid signature statement');
  const parsed: SignedDoc['files'] = [];
  for (const item of files) {
    if (
      typeof item?.path !== 'string' ||
      typeof item?.sha256 !== 'string' ||
      typeof item?.bytes !== 'number'
    ) {
      throw new Error('invalid signature statement entry');
    }
    parsed.push({ path: item.path, sha256: item.sha256, bytes: item.bytes });
  }
  return {
    raw,
    unixPermissions: unixRegularFilePermissionsForArchive(stat.mode),
    files: parsed,
  };
}

function isSafeStatementPath(p: string): boolean {
  if (p.length === 0 || p.startsWith('/') || p.includes('\\')) return false;
  return !p.split('/').includes('..');
}

async function readSignedEntries(dir: string, doc: SignedDoc, reads: PinnedReads): Promise<PackageEntry[] | null> {
  const out: PackageEntry[] = [
    { rel: GHOST_SIGNATURE_FILE, data: doc.raw, unixPermissions: doc.unixPermissions },
  ];
  for (const item of doc.files) {
    if (!isSafeStatementPath(item.path)) return null;
    let data: Buffer;
    let unixPermissions: number;
    try {
      const read = await reads.read(path.join(dir, ...item.path.split('/')), item.bytes);
      if (read.stat.size !== BigInt(item.bytes)) return null;
      data = read.bytes;
      unixPermissions = unixRegularFilePermissionsForArchive(read.stat.mode);
    } catch {
      return null;
    }
    if (data.byteLength !== item.bytes) return null;
    if (crypto.createHash('sha256').update(data).digest('hex') !== item.sha256) return null;
    out.push({
      rel: item.path,
      data,
      unixPermissions,
    });
  }
  return out;
}

const EXPORT_SKIP_ROOT_FILES = new Set(['.disabled', '.cindy-trust.json', '.DS_Store']);
function shouldSkipExportEntry(name: string, relBase: string): boolean {
  return relBase === '' && EXPORT_SKIP_ROOT_FILES.has(name);
}

interface TreeFile extends PackageEntry {
  sha256: string;
}

type TreeMeta = Omit<TreeFile, 'data'>;

function sha256hex(data: Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

interface TreePass<T> {
  items: T[];
  emptyDirs: string[];
}

async function walkTree(
  dir: string,
  withData: true,
  budget: { entriesLeft: number; bytesLeft: number },
  reads: PinnedReads,
): Promise<TreePass<TreeFile>>;
async function walkTree(
  dir: string,
  withData: false,
  expect: Map<string, number>,
  reads: PinnedReads,
): Promise<TreePass<TreeMeta>>;
async function walkTree(
  dir: string,
  withData: boolean,
  limit: { entriesLeft: number; bytesLeft: number } | Map<string, number>,
  reads: PinnedReads,
): Promise<TreePass<TreeFile | TreeMeta>> {
  const items: Array<TreeFile | TreeMeta> = [];
  const emptyDirs: string[] = [];
  const walk = async (cur: string, relBase: string): Promise<boolean> =>
    reads.withDirectory(cur, async (pinnedDir) => {
      let hasContent = false;
      for await (const entry of await fs.promises.opendir(pinnedDir)) {
        reads.directory(cur);
        if (shouldSkipExportEntry(entry.name, relBase)) continue;
        if (entry.isSymbolicLink()) continue;
        const abs = path.join(cur, entry.name);
        const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (withData) {
            const budget = limit as { entriesLeft: number; bytesLeft: number };
            budget.entriesLeft -= 1;
            if (budget.entriesLeft < 0) throw new ExportTooLargeError();
          }
          const subHas = await walk(abs, rel);
          if (!subHas) emptyDirs.push(rel);
          hasContent = hasContent || subHas;
        } else if (entry.isFile()) {
          if (withData) {
            const budget = limit as { entriesLeft: number; bytesLeft: number };
            const { bytes: data, stat } = await reads.read(abs, budget.bytesLeft);
            budget.entriesLeft -= 1;
            budget.bytesLeft -= Math.max(Number(stat.size), data.byteLength);
            if (budget.entriesLeft < 0 || budget.bytesLeft < 0) {
              throw new ExportTooLargeError();
            }
            items.push({
              rel,
              data,
              sha256: sha256hex(data),
              unixPermissions: unixRegularFilePermissionsForArchive(stat.mode),
            });
          } else {
            const expect = limit as Map<string, number>;
            const expectedSize = expect.get(rel);
            const protectedRead = expectedSize !== undefined ? await reads.read(abs, expectedSize, true) : undefined;
            if (!protectedRead || Number(protectedRead.stat.size) !== expectedSize) {
              items.push({ rel, sha256: '', unixPermissions: 0 });
            } else {
              const { bytes: data, stat } = protectedRead;
              items.push({
                rel,
                sha256: sha256hex(data),
                unixPermissions: unixRegularFilePermissionsForArchive(stat.mode),
              });
            }
          }
          hasContent = true;
        }
      }
      reads.directory(cur);
      return hasContent;
    });
  await walk(dir, '');
  items.sort((a, b) => a.rel.localeCompare(b.rel));
  emptyDirs.sort();
  return { items, emptyDirs };
}

async function snapshotUnsignedTree(
  dir: string,
  budget: { entriesLeft: number; bytesLeft: number },
  reads: PinnedReads,
): Promise<{ files: TreeFile[]; emptyDirs: string[] } | null> {
  const first = await walkTree(dir, true, budget, reads);
  const expect = new Map(first.items.map((file) => [file.rel, file.data.byteLength]));
  const verify = await walkTree(dir, false, expect, reads);
  const filesConsistent =
    first.items.length === verify.items.length &&
    first.items.every(
      (file, i) =>
        file.rel === verify.items[i]!.rel &&
        file.sha256 === verify.items[i]!.sha256 &&
        file.unixPermissions === verify.items[i]!.unixPermissions,
    );
  const dirsConsistent =
    first.emptyDirs.length === verify.emptyDirs.length &&
    first.emptyDirs.every((rel, i) => rel === verify.emptyDirs[i]);
  return filesConsistent && dirsConsistent
    ? { files: first.items, emptyDirs: first.emptyDirs }
    : null;
}

const SNAPSHOT_MAX_ATTEMPTS = 3;

class ExportTooLargeError extends Error {}

interface SnapshotLimits {
  maxEntries: number;
  maxUncompressed: number;
}

interface PackageSnapshot {
  entries: PackageEntry[];
  emptyDirs: string[];
}

async function collectEmptyDirs(
  dir: string,
  keep: (rel: string) => boolean,
  budget: { entriesLeft: number },
  reads: PinnedReads,
): Promise<string[]> {
  const empty: string[] = [];
  const walk = async (cur: string, relBase: string): Promise<boolean> =>
    reads.withDirectory(cur, async (pinnedDir) => {
      let hasContent = false;
      for await (const entry of await fs.promises.opendir(pinnedDir)) {
        reads.directory(cur);
        if (shouldSkipExportEntry(entry.name, relBase)) continue;
        if (entry.isSymbolicLink()) continue;
        budget.entriesLeft -= 1;
        if (budget.entriesLeft < 0) throw new ExportTooLargeError();
        const abs = path.join(cur, entry.name);
        const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          const subHas = await walk(abs, rel);
          if (!subHas) empty.push(rel);
          hasContent = hasContent || subHas;
        } else if (entry.isFile()) {
          if (keep(rel)) hasContent = true;
        }
      }
      reads.directory(cur);
      return hasContent;
    });
  await walk(dir, '');
  return empty;
}

async function snapshotPackage(
  dir: string,
  limits: SnapshotLimits,
  reads: PinnedReads,
): Promise<PackageSnapshot | 'too_large' | null> {
  for (let attempt = 0; attempt < SNAPSHOT_MAX_ATTEMPTS; attempt++) {
    try {
      const doc = await readSignedDoc(dir, reads);
      if (doc) {
        const declaredBytes = doc.files.reduce((sum, file) => sum + file.bytes, 0);
        if (declaredBytes > limits.maxUncompressed || doc.files.length + 1 > limits.maxEntries) {
          return 'too_large';
        }
        const covered = new Set(doc.files.map((file) => file.path));
        const keep = (rel: string) => covered.has(rel);
        const dirsBefore = await collectEmptyDirs(dir, keep, { entriesLeft: limits.maxEntries }, reads);
        const entries = await readSignedEntries(dir, doc, reads);
        if (!entries) continue;
        const dirsAfter = await collectEmptyDirs(dir, keep, { entriesLeft: limits.maxEntries }, reads);
        const dirsStable =
          dirsBefore.length === dirsAfter.length &&
          [...dirsBefore].sort().every((rel, i) => rel === [...dirsAfter].sort()[i]);
        if (!dirsStable) continue;
        return { entries, emptyDirs: dirsAfter };
      } else {
        const budget = {
          entriesLeft: limits.maxEntries,
          bytesLeft: limits.maxUncompressed,
        };
        const tree = await snapshotUnsignedTree(dir, budget, reads);
        if (tree) {
          return {
            entries: tree.files.map(({ rel, data, unixPermissions }) => ({
              rel,
              data,
              unixPermissions,
            })),
            emptyDirs: tree.emptyDirs,
          };
        }
      }
    } catch (err) {
      if (err instanceof ExportTooLargeError) return 'too_large';
    }
  }
  return null;
}

type Content = { ghost: InstalledGhost; snapshot: PackageSnapshot; maxEntries: number; maxArchive: number };
async function withInstalledGhostContent<T>(
  id: unknown,
  deps: Pick<ExportGhostPackageDeps, 'listInstalled'> & { reads?: PackageReads },
  consume: (content: Content) => T | Promise<T>,
): Promise<T | Exclude<ExportGhostPackageResult, { status: 'saved' } | { status: 'canceled' }>> {
  if (typeof id !== 'string' || !isGhostInstanceId(id)) {
    return { status: 'invalid_id' };
  }
  const ghost = findInstalledGhostByInstanceId(deps.listInstalled(), id);
  if (!ghost) return { status: 'not_installed' };

  const reads = pinnedPackage(ghost.dir, deps.reads);
  try {
    return await reads.withDirectory(ghost.dir, async () => {
      const isNode = Boolean(ghost.manifest.node);
      const limits: SnapshotLimits = {
        maxEntries: isNode ? MAX_NODE_ZIP_ENTRIES : MAX_BASIC_ZIP_ENTRIES,
        maxUncompressed: isNode ? MAX_NODE_UNCOMPRESSED_BYTES : MAX_BASIC_UNCOMPRESSED_BYTES,
      };
      const maxArchive = isNode ? MAX_NODE_CINDY_FILE_BYTES : MAX_BASIC_CINDY_FILE_BYTES;
      const snapshot = await snapshotPackage(ghost.dir, limits, reads);
      if (snapshot === 'too_large') return { status: 'error', code: 'too_large' };
      if (!snapshot) return { status: 'error', code: 'read_failed' };
      const result = await consume({ ghost, snapshot, maxEntries: limits.maxEntries, maxArchive });
      reads.verify();
      return result;
    });
  } catch {
    return { status: 'error', code: 'read_failed' };
  } finally { reads.close(); }
}

function contentDigest(snapshot: PackageSnapshot): string {
  return crypto.createHash('sha256').update(encodeLocalPluginShareContent(snapshot.entries.map(file => ({
    path: file.rel, sha256: sha256hex(file.data), unixPermissions: file.unixPermissions,
  })), snapshot.emptyDirs)).digest('hex');
}

export async function inspectInstalledGhostPackageContent(
  id: unknown,
  deps: Pick<ExportGhostPackageDeps, 'listInstalled'> & { reads?: PackageReads },
) {
  return withInstalledGhostContent(id, deps, ({ ghost, snapshot }) => ({
    status: 'prepared' as const, ghost, contentSha256: contentDigest(snapshot),
  }));
}

export async function snapshotInstalledGhostPackage(
  id: unknown,
  deps: Pick<ExportGhostPackageDeps, 'listInstalled'> & { reads?: PackageReads },
) {
  return withInstalledGhostContent(id, deps, compressInstalledGhost);
}

async function compressInstalledGhost({ ghost, snapshot, maxEntries, maxArchive }: Content) {

  const zip = new JSZip();
  for (const rel of snapshot.emptyDirs) {
    zip.folder(rel);
  }
  for (const file of snapshot.entries) {
    zip.file(file.rel, file.data, { unixPermissions: file.unixPermissions });
  }
  if (Object.keys(zip.files).length > maxEntries) {
    return { status: 'error' as const, code: 'too_large' as const };
  }
  let buf: Buffer;
  try {
    buf = await zip.generateAsync({
      type: 'nodebuffer',
      compression: 'DEFLATE',
      platform: 'UNIX',
    });
  } catch {
    return { status: 'error' as const, code: 'compress_failed' as const };
  }
  if (buf.byteLength > maxArchive) return { status: 'error' as const, code: 'too_large' as const };
  const contentEntries = snapshot.entries.map(file => [
    file.rel, file.unixPermissions, sha256hex(file.data),
  ]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  const contentSha256 = crypto.createHash('sha256')
    .update(JSON.stringify([snapshot.emptyDirs.slice().sort(), contentEntries])).digest('hex');
  return { status: 'prepared' as const, bytes: buf, ghost, contentSha256, shareContentSha256: contentDigest(snapshot) };
}

export async function exportGhostPackage(
  id: unknown,
  deps: ExportGhostPackageDeps,
): Promise<ExportGhostPackageResult> {
  const prepared = await snapshotInstalledGhostPackage(id, deps);
  if (prepared.status !== 'prepared') return prepared;
  const { bytes: buf, ghost } = prepared;

  const baseName = sanitizeExportFileNamePart(ghost.manifest.name) || ghost.manifest.id;
  const versionPart = sanitizeExportFileNamePart(ghost.manifest.version);
  const baseComposed = capToByteLength(
    versionPart ? `${baseName}-${versionPart}` : baseName,
    MAX_EXPORT_BASENAME_BYTES,
  );
  const defaultFileName = `${baseComposed}.cindy`;

  let picked: { canceled: boolean; filePath?: string };
  try {
    picked = await deps.showSaveDialog({
      defaultPath: path.join(deps.getDownloadsDir(), defaultFileName),
      filters: [{ name: deps.fileTypeLabel, extensions: ['cindy'] }],
    });
  } catch {
    return { status: 'error', code: 'dialog_failed' };
  }
  if (picked.canceled || !picked.filePath) return { status: 'canceled' };

  const targetPath = picked.filePath;
  const tempPath = path.join(
    path.dirname(targetPath),
    `.cindy-export-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  try {
    await deps.writeFile(tempPath, buf);
  } catch {
    await fs.promises.rm(tempPath, { force: true }).catch(() => {});
    return { status: 'error', code: 'write_failed' };
  }

  let installable = false;
  try {
    installable = await deps.inspectPackage(tempPath);
  } catch {
    installable = false;
  }
  if (!installable) {
    await fs.promises.rm(tempPath, { force: true }).catch(() => {});
    return { status: 'error', code: 'verify_failed' };
  }

  try {
    await fs.promises.rename(tempPath, targetPath);
  } catch (renameErr) {
    const code = (renameErr as NodeJS.ErrnoException)?.code;
    const targetExists =
      code === 'EPERM' || code === 'EEXIST' || code === 'EACCES'
        ? await fs.promises.access(targetPath).then(() => true, () => false)
        : false;
    if (!targetExists) {
      await fs.promises.rm(tempPath, { force: true }).catch(() => {});
      return { status: 'error', code: 'write_failed' };
    }
    try {
      await fs.promises.rm(targetPath, { force: true });
      await fs.promises.rename(tempPath, targetPath);
    } catch {
      await fs.promises.rm(tempPath, { force: true }).catch(() => {});
      return { status: 'error', code: 'write_failed' };
    }
  }
  return { status: 'saved', savedPath: targetPath };
}
