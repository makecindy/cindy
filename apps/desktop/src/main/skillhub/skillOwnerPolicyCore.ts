import path from 'node:path';
import fs from 'node:fs';
import { stripWindowsLongPathPrefix } from '../../shared/workingDir.js';
import { ownerScopedPath } from '../dataOwnerPath.js';
import { getUserDataDir } from '../userDataPath.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { isPathWithin } from './skillPathPolicy.js';
import type { Skill } from './scanner.js';

export function ownerPathPolicy(ownerId: string | null) {
  if (!ownerId) throwIpcError('OWNER_CHANGED', 'Skill request belongs to an inactive account');
  const normalized = (source: string) => path.resolve(process.platform === 'win32' ? stripWindowsLongPathPrefix(source) : source);
  const ownerRoot = normalized(ownerScopedPath(getUserDataDir(), ownerId));
  const namespace = path.dirname(ownerRoot);
  function isMissingPath(error: unknown) {
    return error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
  }
  function inode(source: string, follow: boolean) {
    try {
      const stat = follow ? fs.statSync(source, { bigint: true }) : fs.lstatSync(source, { bigint: true });
      return stat.dev.toString() + ':' + stat.ino.toString();
    } catch (error) {
      if (isMissingPath(error)) return null;
      throw error;
    }
  }
  const namespaceIdentity = inode(namespace, true);
  const ownerIdentity = inode(ownerRoot, false);
  const ownerKey = path.basename(ownerRoot);
  const prefixIdentities = new Map<string, string | null>([[namespace, namespaceIdentity]]);
  function prefixIdentity(prefix: string) {
    const known = prefixIdentities.get(prefix);
    if (known !== undefined) return known;
    const identity = inode(prefix, true);
    prefixIdentities.set(prefix, identity);
    return identity;
  }

  function crossesForeignOwner(candidate: string) {
    if (!namespaceIdentity) {
      return isPathWithin(namespace, candidate) && !isPathWithin(ownerRoot, candidate);
    }
    let child: string | undefined;
    let prefix = candidate;
    for (;;) {
      if (prefixIdentity(prefix) === namespaceIdentity) {
        if (!child) return true;
        const entry = inode(child, false);
        const belongsToOwner = ownerIdentity && entry ? entry === ownerIdentity : path.basename(child) === ownerKey;
        if (!belongsToOwner) return true;
      }
      const parent = path.dirname(prefix);
      if (parent === prefix) return false;
      child = prefix;
      prefix = parent;
    }
  }

  function foreign(source: string) {
    const lexical = normalized(source);
    if (crossesForeignOwner(lexical)) return true;
    let physical: string;
    try { physical = normalized(fs.realpathSync.native(source)); }
    catch (error) { return !isMissingPath(error); }
    return physical !== lexical && crossesForeignOwner(physical);
  }
  const foreignSkill = (skill: Skill) => [skill.absolutePath, skill.mdPath, ...(skill.discoveryPaths ?? [skill.discoveredPath])].some(foreign);
  return { foreign, foreignSkill };
}
