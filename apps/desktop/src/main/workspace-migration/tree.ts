import { constants, lstatSync, promises as fs, statSync, type BigIntStats } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';

import { resolveApprovedUserDataRoot } from '../utils/approvedUserDataRoot.js';

export function inside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
  );
}

export async function entry(file: string) {
  return fs.lstat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

export function workspaceEntryIdentity(info: BigIntStats): string {
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}

export function samePersistedWorkspaceIdentity(live: string, recorded: string | undefined): boolean {
  if (!recorded) return false;
  if (live === recorded) return true;
  if (process.platform === 'win32') return false;
  const liveParts = live.split(':');
  const recParts = recorded.split(':');
  if (liveParts.length !== 3 || recParts.length !== 3) return false;
  return /^\d+$/.test(recParts[0]!) && /^[1-9]\d*$/.test(liveParts[1]!) &&
    liveParts[1] === recParts[1] && liveParts[2] === recParts[2];
}

export async function directoryIdentity(dir: string): Promise<string> {
  const info = await entry(dir);
  if (!info?.isDirectory() || info.isSymbolicLink()) throw new Error('DIRECTORY_CHANGED');
  return workspaceEntryIdentity(info);
}

export function directoryDeviceInode(dir: string, follow = false): string | null {
  try {
    const info = (follow ? statSync : lstatSync)(dir, { bigint: true });
    return info.isDirectory() && info.ino !== 0n ? `${info.dev}:${info.ino}` : null;
  } catch {
    return null;
  }
}

function relocatedLink(link: string, relativeFile: string, logicalRoot: string): string {
  if (path.isAbsolute(link)) return link;
  const resolved = path.resolve(logicalRoot, path.dirname(relativeFile), link);
  return inside(logicalRoot, resolved) ? link : resolved;
}

const pathSeparatorPattern = process.platform === 'win32' ? /[\\/]+/ : /\/+/;

function samePathSegment(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function samePathPrefix(a: string, b: string): boolean {
  if (process.platform === 'win32') {
    return a.replace(/\\/g, '/').toLowerCase() === b.replace(/\\/g, '/').toLowerCase();
  }
  return a === b;
}

function splitRawPath(raw: string): { prefix: string; segments: string[] } {
  const prefix = path.parse(raw).root;
  const segments = raw.slice(prefix.length).split(pathSeparatorPattern).filter(Boolean);
  return { prefix, segments };
}

function stripRawPrefix(raw: string, base: string): string[] | null {
  const rawParts = splitRawPath(raw);
  const baseParts = splitRawPath(base);
  if (!samePathPrefix(rawParts.prefix, baseParts.prefix)) return null;
  if (rawParts.segments.length < baseParts.segments.length) return null;
  for (let i = 0; i < baseParts.segments.length; i += 1) {
    if (!samePathSegment(rawParts.segments[i]!, baseParts.segments[i]!)) return null;
  }
  return rawParts.segments.slice(baseParts.segments.length);
}

function findApprovedAlias(raw: string, logicalRoot: string): string[] | null {
  const { prefix, segments } = splitRawPath(raw);
  const name = path.basename(logicalRoot);
  const logicalParent = path.dirname(logicalRoot);
  let dir = prefix;
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!;
    if (segment === '..') break;
    dir = path.join(dir, segment);
    if (!samePathSegment(segment, name)) continue;
    const home = resolveApprovedUserDataRoot(path.dirname(dir));
    if (home.status === 'approved' && path.relative(home.physicalPath, logicalParent) === '') {
      return segments.slice(i + 1);
    }
  }
  return null;
}

async function realpathSegments(base: string, segments: string[]): Promise<string | null> {
  if (segments.length === 0) return fs.realpath(base).catch(() => null);
  const parentParts = segments.slice(0, -1);
  const leaf = segments[segments.length - 1]!;
  const parentPath = parentParts.length > 0
    ? `${base.endsWith(path.sep) ? base : `${base}${path.sep}`}${parentParts.join(path.sep)}`
    : base;
  const parent = await fs.realpath(parentPath).catch(() => null);
  return parent && path.join(parent, leaf);
}

async function resolveAliasedPath(
  root: string,
  realRoot: string,
  logicalRoot: string,
  initial: string[],
): Promise<string | undefined> {
  if (initial.length === 0) return undefined;
  let current = realRoot;
  const queue = [...initial];
  let hops = 0;
  while (queue.length > 1) {
    const segment = queue.shift()!;
    if (segment === '.') continue;
    if (segment === '..') {
      const parent = path.dirname(current);
      if (parent === current || !inside(realRoot, parent)) {
        const physical = await realpathSegments(parent, queue);
        return physical && inside(realRoot, physical) ? path.relative(realRoot, physical) : undefined;
      }
      current = parent;
      continue;
    }
    const next = path.join(current, segment);
    const info = await entry(next);
    if (!info) return undefined;
    if (info.isSymbolicLink()) {
      if (++hops > 40) return undefined;
      const target = await fs.readlink(next);
      if (path.isAbsolute(target)) {
        const aliasRest = findApprovedAlias(target, logicalRoot);
        if (aliasRest) {
          current = realRoot;
          queue.unshift(...aliasRest);
          continue;
        }
        const rootRest = [root, realRoot, logicalRoot]
          .map((base) => stripRawPrefix(target, base))
          .find((value) => value !== null);
        if (rootRest) {
          current = realRoot;
          queue.unshift(...rootRest);
          continue;
        }
        const physical = await realpathSegments(target, queue);
        return physical && inside(realRoot, physical) ? path.relative(realRoot, physical) : undefined;
      }
      queue.unshift(...splitRawPath(target).segments);
      continue;
    }
    if (!info.isDirectory()) return undefined;
    current = next;
  }
  const leaf = queue[0];
  if (leaf === undefined) return '';
  const physical = path.resolve(current, leaf);
  return inside(realRoot, physical) ? path.relative(realRoot, physical) : undefined;
}

async function internalAbsoluteLink(
  root: string,
  realRoot: string,
  logicalRoot: string,
  raw: string,
): Promise<string | undefined> {
  if (!path.isAbsolute(raw)) return undefined;
  if (inside(root, raw)) return path.relative(root, raw);
  if (inside(realRoot, raw)) return path.relative(realRoot, raw);
  if (inside(logicalRoot, raw)) return undefined;
  const aliasRest = findApprovedAlias(raw, logicalRoot);
  if (aliasRest) {
    return resolveAliasedPath(root, realRoot, logicalRoot, aliasRest);
  }
  const parent = await fs.realpath(path.dirname(raw)).catch(() => null);
  const physical = parent && path.join(parent, path.basename(raw));
  return physical && inside(realRoot, physical) ? path.relative(realRoot, physical) : undefined;
}

async function linkSemantic(
  root: string, realRoot: string, logicalRoot: string, relative: string, raw: string,
): Promise<string> {
  const resolved = path.resolve(root, path.dirname(relative), raw);
  const internal = path.isAbsolute(raw)
    ? await internalAbsoluteLink(root, realRoot, logicalRoot, raw)
    : inside(root, resolved) ? path.relative(root, resolved) : undefined;
  const semantic = internal === undefined ? resolved : path.resolve(logicalRoot, internal);
  return process.platform === 'win32' ? path.toNamespacedPath(semantic).toLowerCase() : semantic;
}

async function openRegular(file: string, realRoot: string) {
  const handle = await fs.open(
    file,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const before = await handle.stat({ bigint: true });
    const named = await entry(file);
    if (
      !before.isFile() ||
      before.nlink !== 1n ||
      !named?.isFile() ||
      named.isSymbolicLink() ||
      named.dev !== before.dev ||
      named.ino !== before.ino ||
      !inside(realRoot, await fs.realpath(file))
    )
      throw new Error('FILE_CHANGED_OR_OUTSIDE_WORKSPACE');
    return { handle, before };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function fileHash(file: string, realRoot: string): Promise<string> {
  const hash = createHash('sha256');
  const { handle, before } = await openRegular(file, realRoot);
  try {
    const stream = handle.createReadStream({ autoClose: false });
    for await (const bytes of stream) hash.update(bytes);
    const after = await handle.stat({ bigint: true });
    if (
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs
    ) {
      throw new Error('WORKSPACE_CHANGED');
    }
    const current = await entry(file);
    if (!current || current.dev !== before.dev || current.ino !== before.ino)
      throw new Error('WORKSPACE_CHANGED');
    return hash.digest('hex');
  } finally {
    await handle.close();
  }
}

export async function inspectTree(
  root: string,
  logicalRoot = root,
  hashContents = true,
  signal?: AbortSignal,
) {
  const realRoot = await fs.realpath(root);
  const hash = createHash('sha256');
  let bytes = 0n;
  let files = 0;
  let links = 0;
  const visit = async (relative: string): Promise<void> => {
    signal?.throwIfAborted();
    const file = path.join(root, relative);
    const info = await entry(file);
    if (!info) throw new Error('WORKSPACE_CHANGED');
    const mode = Number(info.mode & 0o777n);
    if (info.isSymbolicLink()) {
      const link = await linkSemantic(root, realRoot, logicalRoot, relative, await fs.readlink(file));
      hash.update(JSON.stringify([relative, 'link', link]));
      links += 1;
    } else if (info.isDirectory()) {
      hash.update(JSON.stringify([relative, 'directory', mode]));
      for (const name of (await fs.readdir(file)).sort()) await visit(path.join(relative, name));
    } else if (info.isFile() && info.nlink === 1n) {
      hash.update(
        JSON.stringify([
          relative,
          'file',
          mode,
          info.size.toString(),
          hashContents ? await fileHash(file, realRoot) : '',
        ]),
      );
      bytes += info.size;
      files += 1;
    } else {
      throw new Error('UNSUPPORTED_FILE_OR_HARD_LINK');
    }
  };
  await visit('');
  return { digest: hash.digest('hex'), bytes: bytes.toString(), files, links };
}

export async function copyTree(
  source: string,
  destination: string,
  resume = false,
  onCopiedBytes?: (copiedBytes: number) => void,
  logicalRoot = source,
  installedAt = destination,
): Promise<void> {
  const realSource = await fs.realpath(source);
  let realDestination = resume ? await fs.realpath(destination) : '';
  let copiedBytes = 0;
  const reportBytes = (delta: number) => {
    if (delta <= 0 || !onCopiedBytes) return;
    copiedBytes += delta;
    onCopiedBytes(copiedBytes);
  };
  const visit = async (relative: string): Promise<void> => {
    const from = path.join(source, relative);
    const to = path.join(destination, relative);
    const info = await entry(from);
    if (!info) throw new Error('WORKSPACE_CHANGED');
    const existing = resume ? await entry(to) : null;
    if (info.isSymbolicLink()) {
      if (existing) {
        if (
          !existing.isSymbolicLink() ||
          (await linkSemantic(destination, realDestination, logicalRoot, relative, await fs.readlink(to))) !==
            (await linkSemantic(source, realSource, logicalRoot, relative, await fs.readlink(from)))
        )
          throw new Error('TARGET_CONTENT_CHANGED');
        return;
      }
      const rawLink = await fs.readlink(from);
      let link = relocatedLink(rawLink, relative, source);
      const internal = await internalAbsoluteLink(source, realSource, logicalRoot, rawLink);
      if (internal !== undefined) link = path.resolve(logicalRoot, internal);
      const directory = await fs.stat(from).then(
        (value) => value.isDirectory(),
        (error: NodeJS.ErrnoException) => {
          if (process.platform === 'win32') throw error;
          return false;
        },
      );
      if (process.platform === 'win32' && directory) {
        const base = path.dirname(path.join(installedAt, relative));
        link = path.resolve(base, link);
      }
      await fs.symlink(
        link,
        to,
        process.platform === 'win32' && directory ? 'junction' : directory ? 'dir' : 'file',
      );
    } else if (info.isDirectory()) {
      if (existing) {
        if (!existing.isDirectory() || existing.isSymbolicLink())
          throw new Error('TARGET_CONTENT_CHANGED');
      } else await fs.mkdir(to, { mode: 0o700 });
      if (relative === '') realDestination = await fs.realpath(to);
      for (const name of (await fs.readdir(from)).sort()) await visit(path.join(relative, name));
      await fs.chmod(to, Number(info.mode & 0o777n));
      if (!resume || relative !== '')
        await fs.utimes(to, Number(info.atimeMs) / 1000, Number(info.mtimeMs) / 1000);
      if (process.platform !== 'win32') {
        const handle = await fs.open(to, 'r');
        try {
          await handle.sync();
        } finally {
          await handle.close();
        }
      }
    } else if (info.isFile() && info.nlink === 1n) {
      if (existing) {
        if (
          !existing.isFile() ||
          existing.nlink !== 1n ||
          (await fileHash(from, realSource)) !== (await fileHash(to, realDestination))
        )
          throw new Error('TARGET_CONTENT_CHANGED');
        reportBytes(Number(info.size));
        return;
      }
      const { handle: input, before } = await openRegular(from, realSource);
      const output = await fs.open(to, 'wx', 0o600).catch(async (error) => {
        await input.close();
        throw error;
      });
      try {
        if (!inside(realDestination, await fs.realpath(to))) throw new Error('TARGET_PATH_CHANGED');
        for await (const bytes of input.createReadStream({ autoClose: false })) {
          await output.writeFile(bytes);
          reportBytes(bytes.length);
        }
        const after = await input.stat({ bigint: true });
        if (
          before.size !== after.size ||
          before.mtimeNs !== after.mtimeNs ||
          before.ctimeNs !== after.ctimeNs
        )
          throw new Error('WORKSPACE_CHANGED');
        await output.chmod(Number(info.mode & 0o777n));
        await output.utimes(Number(info.atimeMs) / 1000, Number(info.mtimeMs) / 1000);
        await output.sync();
      } finally {
        await input.close();
        await output.close();
      }
    } else {
      throw new Error('UNSUPPORTED_FILE_OR_HARD_LINK');
    }
  };
  await visit('');
}
