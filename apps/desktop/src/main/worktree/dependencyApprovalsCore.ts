import fs from 'node:fs/promises';
import path from 'node:path';

import { ownerScopedUserDataPath } from '../appSessionState.js';
import { ProfileJsonStore } from './profileJsonStoreCore.js';

const FILE_NAME = 'worktree-dependency-approvals.json';
const PROJECTS_KEY = 'projects';
const MAX_PROJECTS = 200;
const MAX_FINGERPRINTS = 20;

type Approvals = Record<string, string[]>;

function store(): ProfileJsonStore {
  return new ProfileJsonStore(ownerScopedUserDataPath(FILE_NAME), true, { repairReads: false });
}

function readAll(): Approvals {
  const value = store().getValue(PROJECTS_KEY, {});
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).flatMap(([project, fingerprints]) => {
    if (!Array.isArray(fingerprints)) return [];
    const valid = fingerprints.filter((entry): entry is string => typeof entry === 'string' && /^[a-f0-9]{64}$/.test(entry));
    return valid.length > 0 ? [[project, valid]] : [];
  }));
}

export async function dependencyProjectKey(baseRepo: string): Promise<string> {
  const physical = await fs.realpath(baseRepo).catch(() => path.resolve(baseRepo));
  return process.platform === 'win32' ? physical.toLowerCase() : physical;
}

export function readDependencyApproval(project: string, fingerprint: string): 'approved' | 'changed' | 'first' {
  const approvals = readAll();
  if (!Object.hasOwn(approvals, project)) return 'first';
  return approvals[project]!.includes(fingerprint) ? 'approved' : 'changed';
}

export function recordDependencyApproval(project: string, fingerprint: string, beforeWrite?: () => void): void {
  const { [project]: previous = [], ...others } = readAll();
  const entries = Object.entries(others).slice(-(MAX_PROJECTS - 1));
  entries.push([project, [...previous.filter((entry) => entry !== fingerprint), fingerprint].slice(-MAX_FINGERPRINTS)]);
  store().setValue(PROJECTS_KEY, Object.fromEntries(entries), beforeWrite);
}
