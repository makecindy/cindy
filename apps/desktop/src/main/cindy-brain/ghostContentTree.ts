import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type GhostDirEntryKind = 'file' | 'directory' | 'link' | 'other';

function kindOfStat(stat: fs.Stats): GhostDirEntryKind {
  if (stat.isSymbolicLink()) return 'link';
  if (stat.isDirectory()) return 'directory';
  if (stat.isFile()) return 'file';
  return 'other';
}

export async function classifyGhostDirEntry(absPath: string): Promise<GhostDirEntryKind> {
  return kindOfStat(await fs.promises.lstat(absPath));
}

export function classifyGhostDirEntrySync(absPath: string): GhostDirEntryKind {
  return kindOfStat(fs.lstatSync(absPath));
}

export function isRegularGhostDirEntry(kind: GhostDirEntryKind): boolean {
  return kind === 'file' || kind === 'directory';
}

export interface ResolveGhostContentPathOptions {
  expect: 'directory' | 'file';
  label: string;
}

export async function resolveGhostContentPath(
  baseDir: string,
  relPath: string,
  options: ResolveGhostContentPathOptions,
): Promise<string> {
  const segments = relPath.split('/').filter((segment) => segment.length > 0);
  let current = baseDir;
  for (const [index, segment] of segments.entries()) {
    current = path.join(current, segment);
    assertSegment(
      await classifyGhostDirEntry(current),
      index === segments.length - 1 ? options.expect : 'directory',
      relPath,
      options.label,
    );
  }
  return current;
}

export function resolveGhostContentPathSync(
  baseDir: string,
  relPath: string,
  options: ResolveGhostContentPathOptions,
): string {
  const segments = relPath.split('/').filter((segment) => segment.length > 0);
  let current = baseDir;
  for (const [index, segment] of segments.entries()) {
    current = path.join(current, segment);
    assertSegment(
      classifyGhostDirEntrySync(current),
      index === segments.length - 1 ? options.expect : 'directory',
      relPath,
      options.label,
    );
  }
  return current;
}

function assertSegment(
  kind: GhostDirEntryKind,
  expect: 'directory' | 'file',
  relPath: string,
  label: string,
): void {
  if (kind === 'link') {
    throw new Error(`${label} path segment is a link: ${relPath}`);
  }
  if (kind !== expect) {
    throw new Error(
      `${label} path segment is not a ${expect === 'directory' ? 'directory' : 'regular file'}: ${relPath}`,
    );
  }
}

export interface CollectGhostContentOptions {
  dotEntries: 'include' | 'skip';
  nonRegular: 'throw' | 'flag';
  label: string;
}

export interface GhostContentTree {
  files: string[];
  hasNonRegularEntry: boolean;
  rootIdentity: GhostContentRootIdentity;
}

export interface GhostContentRootIdentity {
  realPath: string;
  dev: bigint;
  ino: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

interface GhostContentAncestorIdentity {
  relativePath: string;
  dev: bigint;
  ino: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

function sameFileIdentity(
  a: Pick<fs.BigIntStats, 'dev' | 'ino'>,
  b: Pick<fs.BigIntStats, 'dev' | 'ino'>,
): boolean {
  if (a.dev === 0n || a.ino === 0n || b.dev === 0n || b.ino === 0n) return false;
  return a.dev === b.dev && a.ino === b.ino;
}

export function sameStableFileState(before: fs.BigIntStats, after: fs.BigIntStats): boolean {
  return after.isFile() &&
    sameFileIdentity(before, after) &&
    before.size === after.size &&
    before.mtimeNs === after.mtimeNs &&
    before.ctimeNs === after.ctimeNs;
}

function sameStableDirectoryState(before: fs.BigIntStats, after: fs.BigIntStats): boolean {
  return after.isDirectory() &&
    sameFileIdentity(before, after) &&
    before.mtimeNs === after.mtimeNs &&
    before.ctimeNs === after.ctimeNs;
}

async function captureGhostContentRootIdentity(rootDir: string): Promise<GhostContentRootIdentity> {
  const lexicalBefore = await fs.promises.lstat(rootDir, { bigint: true });
  if (lexicalBefore.isSymbolicLink() || !lexicalBefore.isDirectory()) {
    throw new Error(`ghost content root is not a real directory: ${rootDir}`);
  }
  const realPath = await fs.promises.realpath(rootDir);
  const [pathStat, realStat, lexicalAfter] = await Promise.all([
    fs.promises.stat(rootDir, { bigint: true }),
    fs.promises.stat(realPath, { bigint: true }),
    fs.promises.lstat(rootDir, { bigint: true }),
  ]);
  if (
    !sameStableDirectoryState(lexicalBefore, pathStat) ||
    !sameStableDirectoryState(pathStat, realStat) ||
    !sameStableDirectoryState(pathStat, lexicalAfter) ||
    lexicalAfter.isSymbolicLink()
  ) {
    throw new Error(`ghost content root is not a stable directory: ${rootDir}`);
  }
  return {
    realPath,
    dev: realStat.dev,
    ino: realStat.ino,
    mtimeNs: realStat.mtimeNs,
    ctimeNs: realStat.ctimeNs,
  };
}

async function assertGhostContentRootIdentity(
  rootDir: string,
  expected: GhostContentRootIdentity,
): Promise<void> {
  let current: GhostContentRootIdentity;
  try {
    current = await captureGhostContentRootIdentity(rootDir);
  } catch (error) {
    throw new Error(`ghost content root changed while reading: ${rootDir}`, { cause: error });
  }
  if (
    current.realPath !== expected.realPath ||
    current.dev !== expected.dev ||
    current.ino !== expected.ino ||
    current.mtimeNs !== expected.mtimeNs ||
    current.ctimeNs !== expected.ctimeNs
  ) {
    throw new Error(`ghost content root changed while reading: ${rootDir}`);
  }
}

async function captureGhostContentAncestorIdentities(
  rootRealPath: string,
  relativePath: string,
): Promise<GhostContentAncestorIdentity[]> {
  const identities: GhostContentAncestorIdentity[] = [];
  const segments = relativePath.split('/').slice(0, -1);
  let absolutePath = rootRealPath;
  let currentRelativePath = '';
  for (const segment of segments) {
    absolutePath = path.join(absolutePath, segment);
    currentRelativePath = currentRelativePath ? `${currentRelativePath}/${segment}` : segment;
    const stat = await fs.promises.lstat(absolutePath, { bigint: true });
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`ghost content ancestor changed into a link: ${currentRelativePath}`);
    }
    identities.push({
      relativePath: currentRelativePath,
      dev: stat.dev,
      ino: stat.ino,
      mtimeNs: stat.mtimeNs,
      ctimeNs: stat.ctimeNs,
    });
  }
  return identities;
}

function assertGhostContentAncestorIdentities(
  expected: readonly GhostContentAncestorIdentity[],
  current: readonly GhostContentAncestorIdentity[],
): void {
  if (
    current.length !== expected.length ||
    current.some(
      (identity, index) =>
        identity.relativePath !== expected[index]?.relativePath ||
        identity.dev !== expected[index]?.dev ||
        identity.ino !== expected[index]?.ino ||
        identity.mtimeNs !== expected[index]?.mtimeNs ||
        identity.ctimeNs !== expected[index]?.ctimeNs,
    )
  ) {
    throw new Error('ghost content ancestor changed while reading');
  }
}

export async function collectGhostContentFiles(
  rootDir: string,
  options: CollectGhostContentOptions,
): Promise<GhostContentTree> {
  const rootIdentity = await captureGhostContentRootIdentity(rootDir);
  const files: string[] = [];
  let hasNonRegularEntry = false;

  const collect = async (relativeDir: string): Promise<void> => {
    const absoluteDir = path.join(rootIdentity.realPath, ...relativeDir.split('/').filter(Boolean));
    for (const entry of await fs.promises.readdir(absoluteDir, { withFileTypes: true })) {
      const isDotEntry = entry.name.startsWith('.');
      const relativePath = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      const kind = await classifyGhostDirEntry(path.join(absoluteDir, entry.name));
      if (!isRegularGhostDirEntry(kind)) {
        if (options.nonRegular === 'throw') {
          throw new Error(
            `${options.label} rejects ${kind === 'link' ? 'link' : 'non-regular'} entry: ${relativePath}`,
          );
        }
        hasNonRegularEntry = true;
        continue;
      }
      if (isDotEntry && options.dotEntries === 'skip') continue;
      if (kind === 'directory') {
        await collect(relativePath);
      } else {
        files.push(relativePath);
      }
    }
  };

  await collect('');
  await assertGhostContentRootIdentity(rootDir, rootIdentity);
  files.sort();
  return { files, hasNonRegularEntry, rootIdentity };
}

export function hashGhostContentBuffers(files: readonly { path: string; bytes: Buffer }[]): string {
  const hash = crypto.createHash('sha256');
  hash.update('cindy-ghost-content-v2\0');
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const file of sorted) {
    const pathBytes = Buffer.from(file.path, 'utf8');
    const pathLength = Buffer.allocUnsafe(8);
    pathLength.writeBigUInt64BE(BigInt(pathBytes.byteLength));
    hash.update(pathLength);
    hash.update(pathBytes);
    hash.update(crypto.createHash('sha256').update(file.bytes).digest());
  }
  return hash.digest('hex');
}

export async function hashGhostContentFiles(
  rootDir: string,
  files: readonly string[],
  collectedRootIdentity?: GhostContentRootIdentity,
): Promise<string> {
  const rootIdentity = collectedRootIdentity ?? (await captureGhostContentRootIdentity(rootDir));
  await assertGhostContentRootIdentity(rootDir, rootIdentity);
  const hash = crypto.createHash('sha256');
  hash.update('cindy-ghost-content-v2\0');
  for (const relativePath of files) {
    await assertGhostContentRootIdentity(rootDir, rootIdentity);
    const pathBytes = Buffer.from(relativePath, 'utf8');
    const pathLength = Buffer.allocUnsafe(8);
    pathLength.writeBigUInt64BE(BigInt(pathBytes.byteLength));
    hash.update(pathLength);
    hash.update(pathBytes);

    const fileHash = crypto.createHash('sha256');
    const filePath = path.join(rootIdentity.realPath, ...relativePath.split('/'));
    const ancestorIdentities = await captureGhostContentAncestorIdentities(
      rootIdentity.realPath,
      relativePath,
    );
    const noFollow = fs.constants.O_NOFOLLOW ?? null;
    const handle = await fs.promises.open(
      filePath,
      fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (noFollow ?? 0),
    );
    let handleStat: fs.BigIntStats;
    let initialRealFilePath: string | undefined;
    try {
      handleStat = await handle.stat({ bigint: true });
      if (!handleStat.isFile()) {
        throw new Error(`ghost content entry is not a regular file: ${relativePath}`);
      }
      assertGhostContentAncestorIdentities(
        ancestorIdentities,
        await captureGhostContentAncestorIdentities(rootIdentity.realPath, relativePath),
      );
      if (noFollow === null) {
        const linkStat = await fs.promises.lstat(filePath, { bigint: true });
        if (linkStat.isSymbolicLink() || !sameFileIdentity(linkStat, handleStat)) {
          throw new Error(`ghost content entry changed into a link: ${relativePath}`);
        }
      }
      const [pathStat, realFilePath] = await Promise.all([
        fs.promises.stat(filePath, { bigint: true }),
        fs.promises.realpath(filePath),
      ]);
      initialRealFilePath = realFilePath;
      const relativeRealPath = path.relative(rootIdentity.realPath, realFilePath);
      const outsideRoot =
        relativeRealPath === '..' ||
        relativeRealPath.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relativeRealPath);
      if (!sameFileIdentity(pathStat, handleStat) || outsideRoot) {
        throw new Error(`ghost content entry escaped its root: ${relativePath}`);
      }

      const stream = handle.createReadStream({ autoClose: false });
      for await (const chunk of stream) fileHash.update(chunk as Buffer);
      const afterReadStat = await handle.stat({ bigint: true });
      if (!sameStableFileState(handleStat, afterReadStat)) {
        throw new Error(`ghost content entry changed while reading: ${relativePath}`);
      }
    } finally {
      await handle.close();
    }
    const fileDigest = fileHash.digest();
    const verificationHandle = await fs.promises.open(
      filePath,
      fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (noFollow ?? 0),
    );
    try {
      const verificationStat = await verificationHandle.stat({ bigint: true });
      if (!sameStableFileState(handleStat, verificationStat)) {
        throw new Error(`ghost content entry changed while reading: ${relativePath}`);
      }
      const verificationFileHash = crypto.createHash('sha256');
      const verificationStream = verificationHandle.createReadStream({ autoClose: false });
      for await (const chunk of verificationStream) verificationFileHash.update(chunk as Buffer);
      const afterVerificationReadStat = await verificationHandle.stat({ bigint: true });
      if (!sameStableFileState(verificationStat, afterVerificationReadStat)) {
        throw new Error(`ghost content entry changed while reading: ${relativePath}`);
      }
      if (!crypto.timingSafeEqual(fileDigest, verificationFileHash.digest())) {
        throw new Error(`ghost content entry changed while reading: ${relativePath}`);
      }
      const [afterReadPathStat, afterReadRealFilePath] = await Promise.all([
        fs.promises.lstat(filePath, { bigint: true }),
        fs.promises.realpath(filePath),
      ]);
      if (
        initialRealFilePath === undefined ||
        afterReadPathStat.isSymbolicLink() ||
        !afterReadPathStat.isFile() ||
        !sameFileIdentity(afterReadPathStat, afterVerificationReadStat) ||
        afterReadRealFilePath !== initialRealFilePath
      ) {
        throw new Error(`ghost content entry path changed while reading: ${relativePath}`);
      }
      if (!sameStableFileState(afterVerificationReadStat, afterReadPathStat)) {
        throw new Error(`ghost content entry changed while reading: ${relativePath}`);
      }
      assertGhostContentAncestorIdentities(
        ancestorIdentities,
        await captureGhostContentAncestorIdentities(rootIdentity.realPath, relativePath),
      );
    } finally {
      await verificationHandle.close();
    }
    hash.update(fileDigest);
  }
  await assertGhostContentRootIdentity(rootDir, rootIdentity);
  return hash.digest('hex');
}
