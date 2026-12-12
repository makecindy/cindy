import { lstatSync, statSync } from 'node:fs';
import { ownerScopedPath } from '../dataOwnerPath.js';
import { workspaceEntryIdentity } from './tree.js';

interface ProfileAlias {
  owner: string;
  physicalOwner: string;
  profile: string;
  physical: string;
  identity: string;
}

let alias: ProfileAlias | undefined;

function profileIdentity(profile: string, physical: string) {
  const selected = statSync(profile, { bigint: true, throwIfNoEntry: false });
  const root = lstatSync(physical, { bigint: true, throwIfNoEntry: false });
  if (!selected?.isDirectory() || !root?.isDirectory() || !root.ino ||
      workspaceEntryIdentity(selected) !== workspaceEntryIdentity(root)) throw new Error('Workspace profile changed');
  return workspaceEntryIdentity(root);
}

export function clearWorkspaceProfile() {
  alias = undefined;
}

export function bindWorkspaceProfile(profile: string, physical: string, userId: string) {
  alias = profile === physical ? undefined : {
    owner: ownerScopedPath(profile, userId),
    physicalOwner: ownerScopedPath(physical, userId),
    profile,
    physical,
    identity: profileIdentity(profile, physical),
  };
}

export function workspaceOwnerRoot(ownerRoot: string): string {
  if (!alias || alias.owner !== ownerRoot) return ownerRoot;
  if (profileIdentity(alias.profile, alias.physical) !== alias.identity) throw new Error('Workspace profile changed');
  return alias.physicalOwner;
}
