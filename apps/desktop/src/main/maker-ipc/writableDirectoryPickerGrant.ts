import { assertDisjointProjectPaths } from '../projectDirectoryValidation.js';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { WritableDirectoryGrantErrorCode } from '../../shared/writableDirectoryGrantError.js';

const GRANT_TTL_MS = 5 * 60_000;

export class WritableDirectoryPickerGrantError extends Error {
  constructor(
    readonly code: WritableDirectoryGrantErrorCode,
    message: string,
  ) {
    super(message);
  }
}

type WritableDirectoryPickerGrant = {
  scopeId: string;
  senderId: number;
  lexicalPath: string;
  realPath: string;
  expiresAt: number;
};

const grants = new Map<string, WritableDirectoryPickerGrant>();

function normalizeLexicalPath(value: string): string {
  return path.resolve(value.trim());
}

function grantKey(senderId: number, scopeId: string, directory: string, project = false): string {
  return JSON.stringify([project, senderId, scopeId, directory]);
}

function purgeExpired(now: number): void {
  for (const [key, grant] of grants) {
    if (grant.expiresAt <= now) grants.delete(key);
  }
}

export async function issueWritableDirectoryPickerGrant(input: {
  scopeId: string;
  senderId: number;
  directory: string;
  useCanonicalPath?: boolean;
  now?: number;
}): Promise<string> {
  const now = input.now ?? Date.now();
  purgeExpired(now);
  const lexicalPath = input.useCanonicalPath
    ? path.resolve(input.directory)
    : normalizeLexicalPath(input.directory);
  const realPath = await fs.realpath(lexicalPath);
  if (input.useCanonicalPath && realPath !== realPath.trim())
    throw new WritableDirectoryPickerGrantError(
      'WRITABLE_DIRECTORY_UNAVAILABLE',
      'Project path cannot end in whitespace',
    );
  grants.set(
    grantKey(
      input.senderId,
      input.scopeId,
      input.useCanonicalPath ? realPath : lexicalPath,
      input.useCanonicalPath,
    ),
    {
      scopeId: input.scopeId,
      senderId: input.senderId,
      lexicalPath,
      realPath,
      expiresAt: now + GRANT_TTL_MS,
    },
  );
  return realPath;
}

export async function issueWritableDirectoryRecentGrant(input: {
  scopeId: string;
  senderId: number;
  directory: string;
  isRecentProject: (directory: string) => Promise<boolean>;
  now?: number;
}): Promise<void> {
  if (!(await input.isRecentProject(input.directory))) {
    throw new WritableDirectoryPickerGrantError(
      'WRITABLE_DIRECTORY_AUTHORIZATION_REQUIRED',
      'Writable directory is not a recent project',
    );
  }
  const isDirectory = await fs
    .stat(input.directory)
    .then((stat) => stat.isDirectory())
    .catch(() => false);
  if (!isDirectory) {
    throw new WritableDirectoryPickerGrantError(
      'WRITABLE_DIRECTORY_UNAVAILABLE',
      'Writable directory is unavailable',
    );
  }
  try {
    await issueWritableDirectoryPickerGrant(input);
  } catch {
    throw new WritableDirectoryPickerGrantError(
      'WRITABLE_DIRECTORY_UNAVAILABLE',
      'Writable directory is unavailable',
    );
  }
}

export async function consumeWritableDirectoryPickerGrants(input: {
  scopeId: string;
  senderId: number;
  requestedDirs: readonly string[];
  previousDirs: readonly string[];
  checkOnly?: boolean;
  projectPaths?: readonly string[];
  now?: number;
}): Promise<void> {
  const now = input.now ?? Date.now();
  purgeExpired(now);
  const previous = new Set(input.previousDirs.map(normalizeLexicalPath));
  const additions = input.requestedDirs
    .map(normalizeLexicalPath)
    .filter((directory) => !previous.has(directory));
  const matched = new Map<string, WritableDirectoryPickerGrant>();

  for (const directory of additions) {
    const key = grantKey(input.senderId, input.scopeId, directory, !!input.projectPaths);
    const grant = grants.get(key);
    if (!grant) {
      throw new WritableDirectoryPickerGrantError(
        'WRITABLE_DIRECTORY_AUTHORIZATION_REQUIRED',
        'Writable directory was not authorized by the system picker',
      );
    }
    const currentRealPath = await fs.realpath(directory).catch(() => null);
    if (currentRealPath === null) {
      throw new WritableDirectoryPickerGrantError(
        'WRITABLE_DIRECTORY_UNAVAILABLE',
        'Writable directory is unavailable',
      );
    }
    if (
      currentRealPath !== grant.realPath ||
      (directory !== grant.lexicalPath &&
        (await fs.realpath(grant.lexicalPath).catch(() => null)) !== grant.realPath)
    ) {
      throw new WritableDirectoryPickerGrantError(
        'WRITABLE_DIRECTORY_TARGET_CHANGED',
        'Writable directory changed after it was selected',
      );
    }
    matched.set(key, grant);
  }

  if (input.projectPaths) {
    const selections = [...new Set(input.projectPaths.map(normalizeLexicalPath))].map(
      (directory) => {
        const selected = matched.get(grantKey(input.senderId, input.scopeId, directory, true));
        return selected ? [directory, selected.lexicalPath] : [directory];
      },
    );
    assertDisjointProjectPaths(selections, false);
  }
  for (const [key, grant] of matched) {
    if (grants.get(key) !== grant)
      throw new WritableDirectoryPickerGrantError(
        'WRITABLE_DIRECTORY_AUTHORIZATION_REQUIRED',
        'Picker selection has expired',
      );
  }
  if (!input.checkOnly) for (const key of matched.keys()) grants.delete(key);
}

export function clearWritableDirectoryPickerGrantsForTesting(): void {
  grants.clear();
}
