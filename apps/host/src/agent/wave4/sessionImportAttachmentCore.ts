import fs from 'node:fs';
import path from 'node:path';
import {
  assertProjectRootSync,
  resolvePersistedProjectRootSync,
  sameProjectRootIdentity,
  type ProjectRootIdentity,
} from '@cindy/maker-core/at-resources';
import { readAtResourceRootGrants } from '../../../../desktop/src/main/projectDirectoryStore.js';
import type { BoundImportAttachment } from '../../../../desktop/src/main/session-import/sessionImportOwnership.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { pinDirectory } from '../../../../desktop/src/main/utils/pinnedDirectory.js';

const SKIPPABLE_FS_CODES = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP', 'EISDIR']);

function authorityError(message = 'Session import attachment authority changed'): never {
  throwIpcError('PRECONDITION_FAILED', message);
}

function isSkippableFsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && SKIPPABLE_FS_CODES.has(code);
}

function sameStatIdentity(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
  return a.ino !== 0n && a.dev === b.dev && a.ino === b.ino;
}

function findRegisteredRoot(dir: string): { root: ProjectRootIdentity; project: string } | undefined {
  return readAtResourceRootGrants([dir]).find(entry => !entry.attachmentScope);
}

export function bindSessionImportAttachment(file: string, assertWrite: () => void): BoundImportAttachment | null {
  assertWrite();
  if (!file || file.includes('\0') || !path.isAbsolute(file) || path.resolve(file) !== file) return null;
  const parent = path.dirname(file);
  if (parent === file) return null;
  const ancestors: string[] = [];
  for (let dir = parent; dir !== path.dirname(dir); dir = path.dirname(dir)) ancestors.push(dir);
  const grant = readAtResourceRootGrants(ancestors).find(entry => !entry.attachmentScope);
  if (!grant) return null;
  let liveRoot: ProjectRootIdentity;
  try {
    liveRoot = resolvePersistedProjectRootSync(grant.root);
  } catch {
    assertWrite();
    return null;
  }
  const relative = path.relative(liveRoot.path, parent);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return null;
  const physicalParent = relative ? path.join(liveRoot.canonical, relative) : liveRoot.canonical;
  let pin: ReturnType<typeof pinDirectory>;
  try {
    pin = pinDirectory(liveRoot.canonical, physicalParent);
  } catch {
    assertWrite();
    return null;
  }
  let closed = false;
  const close = () => {
    if (!closed) {
      closed = true;
      pin.close();
    }
  };
  try {
    const initialDir = fs.lstatSync(physicalParent, { bigint: true });
    if (fs.realpathSync.native(physicalParent) !== physicalParent || !sameStatIdentity(initialDir, pin.stat)) {
      close();
      return null;
    }
    const name = path.join(pin.path, path.basename(file));
    let original: fs.BigIntStats;
    try {
      original = fs.lstatSync(name, { bigint: true });
    } catch (error) {
      assertWrite();
      if (isSkippableFsError(error)) {
        close();
        return null;
      }
      throw error;
    }
    if (!original.isFile() || original.nlink !== 1n || !original.ino) {
      close();
      return null;
    }
    const assertAuthorized = () => {
      assertWrite();
      if (closed) authorityError();
      const activeGrant = findRegisteredRoot(grant.project);
      if (!activeGrant || !sameProjectRootIdentity(activeGrant.root, grant.root)) authorityError();
      try {
        assertProjectRootSync(liveRoot);
        const directory = fs.lstatSync(physicalParent, { bigint: true });
        if (fs.realpathSync.native(physicalParent) !== physicalParent || !sameStatIdentity(directory, pin.stat)) {
          authorityError();
        }
      } catch (error) {
        if ((error as { code?: unknown })?.code === 'PRECONDITION_FAILED') throw error;
        authorityError();
      }
    };
    const checkedPath = () => {
      assertAuthorized();
      let current: fs.BigIntStats;
      try {
        current = fs.lstatSync(name, { bigint: true });
      } catch (error) {
        assertAuthorized();
        throw error;
      }
      if (!current.isFile() || current.nlink !== 1n || !sameStatIdentity(current, original) || current.ctimeNs !== original.ctimeNs) {
        authorityError('Session import attachment identity changed');
      }
      return name;
    };
    checkedPath();
    return { path: checkedPath, assertAuthorized, close };
  } catch (error) {
    close();
    throw error;
  }
}
