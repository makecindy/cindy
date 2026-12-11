import { opendir } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { shell } from 'electron';

import { createLogger } from '../logger.js';

const log = createLogger('file-access-permissions');

export type ProtectedFolderKind = 'Desktop' | 'Documents' | 'Downloads';

const PROTECTED_PATHS: Record<ProtectedFolderKind, string> = {
  Desktop: path.join(homedir(), 'Desktop'),
  Documents: path.join(homedir(), 'Documents'),
  Downloads: path.join(homedir(), 'Downloads'),
};

const FILES_AND_FOLDERS_SETTINGS_URL =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders';

const EPERM_PATTERN_SOURCE = 'operation not permitted|eperm';

const EPERM_PROXIMITY_CHARS = 200;

function findEpermPhraseIndices(text: string): number[] {
  const pattern = new RegExp(EPERM_PATTERN_SOURCE, 'gi');
  const indices: number[] = [];
  for (const match of text.matchAll(pattern)) {
    if (match.index !== undefined) indices.push(match.index);
  }
  return indices;
}

function findPathOrDescendantIndices(text: string, folderPath: string): number[] {
  const indices: number[] = [];
  let index = text.indexOf(folderPath);
  while (index !== -1) {
    const nextCharacter = text[index + folderPath.length];
    if (
      nextCharacter === undefined ||
      nextCharacter === '/' ||
      nextCharacter === '\\' ||
      nextCharacter === "'" ||
      nextCharacter === '"'
    ) {
      indices.push(index);
    }
    index = text.indexOf(folderPath, index + folderPath.length);
  }
  return indices;
}

function hasNearbyIndex(ascendingA: number[], ascendingB: number[], maxDistance: number): boolean {
  let a = 0;
  let b = 0;
  while (a < ascendingA.length && b < ascendingB.length) {
    const delta = ascendingA[a]! - ascendingB[b]!;
    if (Math.abs(delta) <= maxDistance) return true;
    if (delta < 0) a += 1;
    else b += 1;
  }
  return false;
}

export function detectProtectedFolderEperm(
  text: string,
  platform: NodeJS.Platform = process.platform,
): ProtectedFolderKind | null {
  if (platform !== 'darwin') return null;
  const phraseIndices = findEpermPhraseIndices(text);
  if (phraseIndices.length === 0) return null;
  for (const [kind, folderPath] of Object.entries(PROTECTED_PATHS) as [ProtectedFolderKind, string][]) {
    const pathIndices = findPathOrDescendantIndices(text, folderPath);
    if (hasNearbyIndex(phraseIndices, pathIndices, EPERM_PROXIMITY_CHARS)) return kind;
  }
  return null;
}

export type ProtectedFolderAccess = 'granted' | 'denied' | 'unknown';

export async function probeProtectedFolderAccess(
  kind: ProtectedFolderKind,
  platform: NodeJS.Platform = process.platform,
): Promise<ProtectedFolderAccess> {
  if (platform !== 'darwin') return 'granted';
  try {
    const directory = await opendir(PROTECTED_PATHS[kind], { bufferSize: 1 });
    try {
      await directory.read();
    } finally {
      await directory.close();
    }
    return 'granted';
  } catch (error) {
    const code = (error as { code?: unknown } | null | undefined)?.code;
    if (code === 'EPERM' || code === 'EACCES') return 'denied';
    log.warn('protected folder access probe failed', { kind, code });
    return 'unknown';
  }
}

const guidanceShownFor = new Set<ProtectedFolderKind>();
let checkInFlightKind: ProtectedFolderKind | null = null;

export async function openFolderPrivacySettings(
  kind: ProtectedFolderKind,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  if (platform !== 'darwin') return;
  log.info('opening folder privacy settings', { kind });
  await shell.openExternal(FILES_AND_FOLDERS_SETTINGS_URL);
}

export function beginProtectedFolderCheck(kind: ProtectedFolderKind): boolean {
  if (guidanceShownFor.has(kind) || checkInFlightKind !== null) return false;
  checkInFlightKind = kind;
  return true;
}

export function endProtectedFolderCheck(kind: ProtectedFolderKind): void {
  if (checkInFlightKind === kind) checkInFlightKind = null;
}

export function markEpermGuidanceShown(kind: ProtectedFolderKind): void {
  guidanceShownFor.add(kind);
}

export function releaseEpermGuidance(kind: ProtectedFolderKind): void {
  guidanceShownFor.delete(kind);
}

export function resetEpermGuidanceForTest(): void {
  guidanceShownFor.clear();
  checkInFlightKind = null;
}
