import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { resolveApprovedUserDataRoot } from './approvedUserDataRoot.js';

interface WindowsPins {
  profileWindow(profile: string, pid: number): bigint;
  open(directory: string, leaf: boolean, parent?: object): object;
  verify(pin: object, device: bigint, inode: bigint): void;
  replaceSibling(source: string, name: string, inode: bigint, replaceIfExists?: boolean): void;
  close(pin: object): void;
}

let windowsPinBinary: string | undefined;
let windowsPins: WindowsPins | undefined;
export function configureWindowsDirectoryPin(binary: string): void {
  windowsPinBinary = binary;
  windowsPins = undefined;
}

function nativePins(): WindowsPins {
  if (!windowsPins) {
    const moduleFile = typeof __filename === 'string' ? __filename : fileURLToPath(import.meta.url);
    const filename = windowsPinBinary ?? path.resolve(path.dirname(moduleFile), '../../../resources/tools/windows-directory-pin/directory_pin.node');
    windowsPins = createRequire(moduleFile)(filename) as WindowsPins;
  }
  return windowsPins;
}

export function windowsProfileWindow(profile: string, pid: number): bigint {
  return nativePins().profileWindow(profile, pid);
}

const MIN_INT64 = -(1n << 63n);
const MAX_UINT64 = (1n << 64n) - 1n;

export function toUint64StatId(value: bigint): bigint {
  if (value < MIN_INT64 || value > MAX_UINT64) changed();
  return value < 0n ? BigInt.asUintN(64, value) : value;
}

export function replacePinnedSibling(source: string, destination: string, inode: bigint, synchronous: boolean): void | Promise<void> {
  if (path.dirname(source) !== path.dirname(destination)) changed();
  if (process.platform === 'win32') {
    return nativePins().replaceSibling(path.toNamespacedPath(source), path.basename(destination), toUint64StatId(inode));
  }
  if (synchronous) return fs.renameSync(source, destination);
  return fs.promises.rename(source, destination);
}

export async function publishPinnedSibling(source: string, destination: string, inode: bigint): Promise<void> {
  if (process.platform === 'win32') return publishPinnedSiblingSync(source, destination, inode);
  if (path.dirname(source) !== path.dirname(destination)) changed();
  await fs.promises.link(source, destination);
}

export function publishPinnedSiblingSync(source: string, destination: string, inode: bigint): void {
  if (path.dirname(source) !== path.dirname(destination)) changed();
  if (process.platform !== 'win32') return fs.linkSync(source, destination);
  nativePins().replaceSibling(path.toNamespacedPath(source), path.basename(destination), toUint64StatId(inode), false);
}

function changed(): never {
  throw Object.assign(new Error('Physical directory changed'), { code: 'PRECONDITION_FAILED' });
}

function missing(): never {
  throw Object.assign(new Error('Physical directory does not exist'), { code: 'ENOENT' });
}

function sameFile(a: fs.BigIntStats, b: fs.BigIntStats) {
  return a.ino !== 0n && a.dev === b.dev && a.ino === b.ino;
}

function pinWindowsDirectory(
  directory: string,
  allowChildChanges: boolean,
  expectedRoot?: { path: string; stat: fs.BigIntStats },
  checkpoint?: { path: string; assertRoot: (stat: fs.BigIntStats) => void },
) {
  const volume = path.parse(directory).root;
  const segments = path.relative(volume, directory).split(path.sep).filter(Boolean);
  const expectedPath = expectedRoot ? path.resolve(expectedRoot.path).toLowerCase() : undefined;
  const includeVolumeRoot = segments.length === 0
    || (checkpoint && !path.relative(volume, checkpoint.path))
    || (expectedPath !== undefined && path.resolve(volume).toLowerCase() === expectedPath);
  const pins = nativePins();
  const chain: { name: string; pin: object }[] = [];
  const close = () => { while (chain.length) pins.close(chain.pop()!.pin); };
  try {
    let checked = !checkpoint;
    const verifyCheckpoint = (name: string, pin: object) => {
      if (!checkpoint || path.relative(name, checkpoint.path)) return;
      const stat = fs.lstatSync(name, { bigint: true });
      if (!stat.isDirectory()) changed();
      pins.verify(pin, toUint64StatId(stat.dev), toUint64StatId(stat.ino));
      checkpoint.assertRoot(stat);
      checked = true;
    };
    if (includeVolumeRoot) {
      const leaf = !allowChildChanges && segments.length === 0;
      const rootOpenPath = volume.startsWith('\\\\?\\') ? volume : path.toNamespacedPath(volume);
      const pin = pins.open(rootOpenPath, leaf);
      chain.push({ name: volume, pin });
      verifyCheckpoint(volume, pin);
    }
    let current = volume;
    for (const [index, segment] of segments.entries()) {
      current = path.join(current, segment);
      const parent = chain.at(-1);
      const leaf = !allowChildChanges && index === segments.length - 1;
      const pin = parent ? pins.open(segment, leaf, parent.pin) : pins.open(path.toNamespacedPath(current), leaf);
      chain.push({ name: current, pin });
      verifyCheckpoint(current, pin);
    }
    if (!checked) changed();
    let matchedRoot = expectedPath === undefined;
    let stat: fs.BigIntStats | undefined;
    for (const entry of chain) {
      stat = fs.lstatSync(entry.name, { bigint: true });
      if (!stat.isDirectory()) changed();
      pins.verify(entry.pin, toUint64StatId(stat.dev), toUint64StatId(stat.ino));
      if (expectedPath !== undefined && path.resolve(entry.name).toLowerCase() === expectedPath) {
        if (!sameFile(stat, expectedRoot!.stat)) changed();
        matchedRoot = true;
      }
    }
    if (!stat || !matchedRoot) changed();
    return { path: directory, stat, close };
  } catch (error) {
    close();
    throw error;
  }
}

function sameApprovedResolution(
  before: Extract<ReturnType<typeof resolveApprovedUserDataRoot>, { status: 'approved' }>,
  after: ReturnType<typeof resolveApprovedUserDataRoot>,
): boolean {
  return after.status === 'approved'
    && after.configuredPhysicalPath === before.configuredPhysicalPath
    && sameFile(after.configuredPhysicalStat, before.configuredPhysicalStat)
    && after.physicalPath === before.physicalPath
    && sameFile(after.physicalStat, before.physicalStat);
}

export function pinDirectory(root: string, directory: string, options?: { allowChildChanges?: boolean; assertRoot?: (stat: fs.BigIntStats) => void }) {
  const relative = path.relative(root, directory);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) changed();
  if (process.platform === 'win32') {
    const resolution = resolveApprovedUserDataRoot(root);
    if (resolution.status === 'invalidated') changed();
    if (resolution.status === 'missing') missing();
    const target = resolution.status === 'approved' ? path.join(resolution.physicalPath, relative) : directory;
    const pinned = pinWindowsDirectory(
      target,
      options?.allowChildChanges === true,
      resolution.status === 'approved'
        ? { path: resolution.configuredPhysicalPath, stat: resolution.configuredPhysicalStat }
        : undefined,
      options?.assertRoot
        ? { path: resolution.status === 'approved' ? resolution.physicalPath : root, assertRoot: options.assertRoot }
        : undefined,
    );
    if (resolution.status === 'approved' && !sameApprovedResolution(resolution, resolveApprovedUserDataRoot(root))) {
      pinned.close();
      changed();
    }
    return pinned;
  }
  if (process.platform !== 'linux' && process.platform !== 'darwin') changed();
  const descriptors: number[] = [];
  const close = () => { while (descriptors.length) fs.closeSync(descriptors.pop()!); };
  try {
    const resolution = resolveApprovedUserDataRoot(root);
    if (resolution.status === 'invalidated') changed();
    if (resolution.status === 'missing') missing();
    const resolvePhysicalRoot = () => path.join(fs.realpathSync.native(path.dirname(root)), path.basename(root));
    const physicalRoot = resolution.status === 'approved' ? resolution.configuredPhysicalPath : resolvePhysicalRoot();
    let pinned = physicalRoot;
    let traversalOnlyAncestors = 0;
    function openDirectory(name: string) {
      const entry = fs.lstatSync(name, { bigint: true });
      if (!entry.isDirectory()) changed();
      const flags = fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
      const linuxOPath = 0o10000000;
      const access = descriptors.length < traversalOnlyAncestors ? linuxOPath : fs.constants.O_RDONLY;
      const fd = fs.openSync(name, access | flags);
      descriptors.push(fd);
      const stat = fs.fstatSync(fd, { bigint: true });
      if (!stat.isDirectory() || !sameFile(entry, stat) || !sameFile(fs.lstatSync(name, { bigint: true }), stat)) changed();
      const anchor = process.platform === 'darwin'
        ? `/.vol/${toUint64StatId(stat.dev)}/${toUint64StatId(stat.ino)}`
        : `/proc/self/fd/${fd}`;
      if (!sameFile(fs.statSync(anchor, { bigint: true }), stat)) changed();
      return anchor;
    }
    if (options?.assertRoot) {
      const volume = path.parse(physicalRoot).root;
      if (process.platform === 'linux' && (process.arch === 'x64' || process.arch === 'arm64')) {
        const workspaceRoot = resolution.status === 'approved' ? resolution.physicalPath : physicalRoot;
        traversalOnlyAncestors = path.relative(volume, workspaceRoot).split(path.sep).filter(Boolean).length;
      }
      pinned = openDirectory(volume);
      for (const segment of path.relative(volume, physicalRoot).split(path.sep).filter(Boolean)) {
        pinned = openDirectory(path.join(pinned, segment));
      }
      if (resolution.status !== 'approved' && resolvePhysicalRoot() !== physicalRoot) changed();
    } else {
      pinned = openDirectory(physicalRoot);
    }
    if (resolution.status === 'approved') {
      if (!sameFile(fs.fstatSync(descriptors[descriptors.length - 1], { bigint: true }), resolution.configuredPhysicalStat)
        || !sameApprovedResolution(resolution, resolveApprovedUserDataRoot(root))) {
        changed();
      }
      for (const segment of resolution.relativeFromConfigured.split(path.sep).filter(Boolean)) {
        pinned = openDirectory(path.join(pinned, segment));
      }
    }
    options?.assertRoot?.(fs.fstatSync(descriptors[descriptors.length - 1], { bigint: true }));
    for (const segment of relative.split(path.sep).filter(Boolean)) pinned = openDirectory(path.join(pinned, segment));
    if (!descriptors.length) changed();
    return { path: pinned, stat: fs.fstatSync(descriptors[descriptors.length - 1], { bigint: true }), close };
  } catch (error) {
    close();
    throw error;
  }
}

export async function readPinnedFile(root: string, file: string, limit: number) {
  const parent = pinDirectory(root, path.dirname(file));
  try {
    const name = path.join(parent.path, path.basename(file));
    const before = fs.lstatSync(name, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(limit)) changed();
    const handle = await fs.promises.open(name, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    try {
      const stat = await handle.stat({ bigint: true });
      if (!sameFile(before, stat) || !stat.isFile() || before.size !== stat.size) changed();
      const bytes = Buffer.alloc(Number(stat.size));
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) changed();
        offset += bytesRead;
      }
      const after = await handle.stat({ bigint: true });
      const current = fs.lstatSync(name, { bigint: true });
      if (after.nlink !== 1n || after.ctimeNs !== stat.ctimeNs || !current.isFile() || !sameFile(current, stat)) changed();
      return bytes;
    } finally { await handle.close(); }
  } finally { parent.close(); }
}
