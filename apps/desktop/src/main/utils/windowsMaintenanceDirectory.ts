import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { toUint64StatId } from './pinnedDirectory.js';

export interface ApprovedWindowsMaintenanceTarget {
  configuredPhysicalPath: string;
  configuredPhysicalStat: fs.BigIntStats;
  physicalPath: string;
  physicalStat: fs.BigIntStats;
  missingSegments: string[];
  assertCurrent(): void;
  assertCreatedSegment(segment: string, identity: string): void;
}

type Handle = number | bigint;
const liveDirectories = new WeakMap<object, Handle>();
type ForeignType = string | object;
type NativeCall = (...args: unknown[]) => Handle;
interface NativeLibrary {
  func(signature: string): NativeCall;
  func(name: string, result: ForeignType, params: ForeignType[]): NativeCall;
}
interface Win32Binding {
  load(name: string): NativeLibrary;
  struct(fields: Record<string, ForeignType>): object;
  pointer(type: ForeignType): object;
}

function loadWindowsApi() {
  const filename = typeof __filename === 'string' ? __filename : fileURLToPath(import.meta.url);
  const ffi: Win32Binding = createRequire(filename)('koffi');
  const kernel = ffi.load('kernel32.dll');
  const unicode = ffi.struct({ length: 'uint16_t', capacity: 'uint16_t', buffer: 'str16' });
  const attributes = ffi.struct({
    length: 'uint32_t', parent: 'uintptr_t', name: ffi.pointer(unicode),
    flags: 'uint32_t', securityDescriptor: 'void *', securityQualityOfService: 'void *',
  });
  return {
    root: kernel.func('intptr_t CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, intptr_t)'),
    child: ffi.load('ntdll.dll').func('NtCreateFile', 'int32_t', [
      'void *', 'uint32_t', ffi.pointer(attributes), 'void *', 'void *', 'uint32_t',
      'uint32_t', 'uint32_t', 'uint32_t', 'void *', 'uint32_t',
    ]),
    info: kernel.func('int GetFileInformationByHandle(intptr_t, void *)'),
    finalPath: kernel.func('uint32_t GetFinalPathNameByHandleW(intptr_t, void *, uint32_t, uint32_t)'),
    close: kernel.func('int CloseHandle(intptr_t)'),
  };
}
let api: ReturnType<typeof loadWindowsApi> | undefined;

const directoryAccess = 0x00100081;
const shareRead = 1;
const shareReadWrite = 3;
const openDirectoryNoFollow = 0x00200021;
const createFileDeleteOnClose = 0x00201060;
const openExisting = 1;
const createNew = 2;
const ntNameMissing = [0xc0000034, 0xc000003a];

function openChild(native: ReturnType<typeof loadWindowsApi>, parent: Handle, segment: string,
  access: number, share: number, disposition: number, options: number): Handle {
  const length = Buffer.byteLength(segment, 'utf16le');
  const attributes = { length: 48, parent, name: { length, capacity: length + 2, buffer: segment }, flags: 0x1040 };
  const output = Buffer.alloc(8);
  const status = Number(native.child(output, access, attributes, Buffer.alloc(16), null, 0, share, disposition, options, null, 0));
  if (status < 0) {
    const code = ntNameMissing.includes(status >>> 0) ? 'ENOENT' : 'PRECONDITION_FAILED';
    throw Object.assign(new Error('Cannot open maintenance entry (' + (status >>> 0).toString(16) + ')'), { code });
  }
  return output.readBigUInt64LE();
}

function directoryIdentity(native: ReturnType<typeof loadWindowsApi>, handle: Handle) {
  const info = Buffer.alloc(52);
  if (!native.info(handle, info) || (info.readUInt32LE() & 0x410) !== 0x10) throw Error('Directory is redirected');
  const inode = (BigInt(info.readUInt32LE(44)) << 32n) | BigInt(info.readUInt32LE(48));
  if (!inode) throw Error('Directory has no file identity');
  return info.readUInt32LE(28) + ':' + inode;
}

function volumePath(native: ReturnType<typeof loadWindowsApi>, handle: Handle) {
  const buffer = Buffer.alloc(65536);
  for (const flag of [1, 0]) {
    const length = Number(native.finalPath(handle, buffer, buffer.length / 2, flag));
    if (length > 0 && length < buffer.length / 2) {
      const name = buffer.toString('utf16le', 0, length * 2);
      if (flag === 1 || name.toUpperCase().startsWith('\\\\?\\UNC\\')) return name;
    }
  }
  throw Error('Cannot identify maintenance volume');
}

function normalizeWindowsPath(value: string) {
  return path.toNamespacedPath(path.resolve(value)).toLowerCase();
}

export function openWindowsMaintenanceDirectory(
  directory: string,
  createFrom: number,
  writable: boolean,
  expected?: string,
  parent?: { path: string },
  approved?: ApprovedWindowsMaintenanceTarget,
  verifyParent?: () => void,
  verifyChildSegment?: (segment: string, identity: string) => void,
) {
  const native = api ??= loadWindowsApi();
  const handles: Handle[] = [];
  const close = () => { liveDirectories.delete(directoryPin); while (handles.length) native.close(handles.pop()!); };
  const directoryPin = { path: '', identity: '', close };
  try {
    const target = approved
      ? (approved.missingSegments.length ? path.join(approved.physicalPath, ...approved.missingSegments) : approved.physicalPath)
      : directory;
    const root = path.parse(target).root;
    const segments = path.relative(root, target).split(path.sep).filter(Boolean);
    const effectiveCreateFrom = approved ? approved.missingSegments.length : createFrom;
    const firstCreatedIndex = segments.length - effectiveCreateFrom;
    const expectedRootPath = approved ? normalizeWindowsPath(approved.configuredPhysicalPath) : undefined;
    const expectedRootIdentity = approved
      ? approved.configuredPhysicalStat.dev + ':' + toUint64StatId(approved.configuredPhysicalStat.ino)
      : undefined;
    const expectedProbePath = approved ? normalizeWindowsPath(approved.physicalPath) : undefined;
    const expectedProbeIdentity = approved
      ? approved.physicalStat.dev + ':' + toUint64StatId(approved.physicalStat.ino)
      : undefined;
    let matchedRoot = !approved;
    let matchedProbe = !approved;
    let current: Handle;
    let logical = parent?.path ?? root;
    if (parent) {
      const existing = liveDirectories.get(parent);
      if (existing === undefined) throw Error('Maintenance parent has closed');
      current = existing;
    } else {
      current = native.root(path.toNamespacedPath(root), directoryAccess, shareReadWrite, null, 3, 0x02200000, 0);
      if (BigInt(current) === -1n) throw Error('Cannot open maintenance volume');
      handles.push(current);
    }
    const verify = () => {
      verifyParent?.();
      approved?.assertCurrent();
      const stat = fs.lstatSync(logical, { bigint: true });
      const currentIdentity = directoryIdentity(native, current);
      if (!stat.isDirectory() || currentIdentity !== stat.dev + ':' + toUint64StatId(stat.ino)) throw Error('Directory changed');
      if (approved) {
        const normalized = normalizeWindowsPath(logical);
        if (normalized === expectedRootPath) {
          if (currentIdentity !== expectedRootIdentity) throw Error('Directory changed');
          matchedRoot = true;
        }
        if (normalized === expectedProbePath) {
          if (currentIdentity !== expectedProbeIdentity) throw Error('Directory changed');
          matchedProbe = true;
        }
      }
    };
    verify();
    for (const [index, segment] of segments.entries()) {
      const leaf = index === segments.length - 1;
      const share = leaf && !writable ? shareRead : shareReadWrite;
      let child: Handle;
      try {
        child = openChild(native, current, segment, directoryAccess, share, openExisting, openDirectoryNoFollow);
      } catch (error) {
        if (index < segments.length - effectiveCreateFrom || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        verify();
        child = openChild(native, current, segment, directoryAccess, share, createNew, openDirectoryNoFollow);
      }
      handles.push(child);
      verify();
      current = child;
      logical = path.join(logical, segment);
      verify();
      const currentIdentity = directoryIdentity(native, current);
      if (approved && index >= firstCreatedIndex) {
        approved.assertCreatedSegment(segment, currentIdentity);
      } else if (verifyChildSegment) {
        verifyChildSegment(segment, currentIdentity);
      }
    }
    if (!matchedRoot || !matchedProbe) throw Error('Directory changed');
    const identity = directoryIdentity(native, current);
    if (expected !== undefined && identity !== expected) throw Error('Backup directory authorization changed');
    if (writable) {
      const witness = openChild(native, current, '.cindy-maintenance-' + randomUUID(), 0x00110080, shareRead, createNew, createFileDeleteOnClose);
      handles.push(witness);
      verify();
    }
    directoryPin.path = volumePath(native, current);
    directoryPin.identity = identity;
    liveDirectories.set(directoryPin, current);
    return directoryPin;
  } catch (error) {
    close();
    throw error;
  }
}
