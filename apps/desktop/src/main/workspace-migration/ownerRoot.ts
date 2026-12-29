import { lstatSync, statSync } from 'node:fs';
import { ownerScopedPath } from '../dataOwnerPath.js';
import { workspaceEntryIdentity } from './tree.js';

interface WorkspaceProfile {
  userId: string;
  owner: string;
  physicalOwner: string;
  profile: string;
  physical: string;
  identity: string;
}

let active: WorkspaceProfile | undefined;

function profileIdentity(profile: string, physical: string) {
  const root = lstatSync(physical, { bigint: true, throwIfNoEntry: false });
  const selected = profile === physical ? root : statSync(profile, { bigint: true, throwIfNoEntry: false });
  if (!selected?.isDirectory() || !root?.isDirectory() || !root.ino ||
      workspaceEntryIdentity(selected) !== workspaceEntryIdentity(root)) throw new Error('Workspace profile changed');
  return workspaceEntryIdentity(root);
}

export function clearWorkspaceProfile() {
  active = undefined;
}

export function prepareWorkspaceProfile(profile: string, physical: string, userId: string) {
  const previous = active?.userId === userId ? active : undefined;
  const binding = previous ?? {
    userId,
    owner: ownerScopedPath(profile, userId),
    physicalOwner: ownerScopedPath(physical, userId),
    profile,
    physical,
    identity: profileIdentity(profile, physical),
  };
  const assertCurrent = () => {
    if (binding.profile !== profile || binding.physical !== physical ||
        profileIdentity(profile, physical) !== binding.identity) throw new Error('Workspace profile changed');
  };
  if (previous) assertCurrent();
  return {
    isBound: () => active === binding,
    bind() {
      assertCurrent();
      active = binding;
    },
    discard() {
      if (!previous && active === binding) clearWorkspaceProfile();
    },
  };
}

export function workspaceOwnerRoot(ownerRoot: string): string {
  if (!active || active.owner !== ownerRoot) return ownerRoot;
  if (profileIdentity(active.profile, active.physical) !== active.identity) throw new Error('Workspace profile changed');
  return active.physicalOwner;
}
