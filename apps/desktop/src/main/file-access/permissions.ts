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

interface TextSpan {
  start: number;
  end: number;
}

function findEpermPhraseSpans(text: string): TextSpan[] {
  const pattern = new RegExp(EPERM_PATTERN_SOURCE, 'gi');
  const spans: TextSpan[] = [];
  for (const match of text.matchAll(pattern)) {
    if (match.index !== undefined) {
      spans.push({ start: match.index, end: match.index + match[0].length });
    }
  }
  return spans;
}

const PATH_END = /[/\\'"`:,;)\]}\r\n\t]/;

function findPathOrDescendantIndices(text: string, folderPath: string): number[] {
  const indices: number[] = [];
  let index = text.indexOf(folderPath);
  while (index !== -1) {
    const nextCharacter = text[index + folderPath.length];
    if (nextCharacter === undefined || PATH_END.test(nextCharacter)) {
      indices.push(index);
    }
    index = text.indexOf(folderPath, index + folderPath.length);
  }
  return indices;
}

function hasLineBreakBetween(text: string, a: number, b: number): boolean {
  const start = Math.min(a, b);
  const end = Math.max(a, b);
  for (let i = start; i < end; i += 1) {
    const ch = text.charCodeAt(i);
    if (ch === 10 || ch === 13) return true;
  }
  return false;
}

function spanGap(a: TextSpan, b: TextSpan): number {
  return Math.max(0, a.start - b.end, b.start - a.end);
}

interface CandidateRank {
  sameLine: boolean;
  gap: number;
  firstIndex: number;
}

function isBetterCandidateRank(next: CandidateRank, current: CandidateRank): boolean {
  if (next.sameLine !== current.sameLine) return next.sameLine;
  if (next.gap !== current.gap) return next.gap < current.gap;
  return next.firstIndex < current.firstIndex;
}

export function detectProtectedFolderEperms(
  text: string,
  platform: NodeJS.Platform = process.platform,
): ProtectedFolderKind[] {
  if (platform !== 'darwin') return [];
  const phrases = findEpermPhraseSpans(text);
  if (phrases.length === 0) return [];
  const lowerText = text.toLowerCase();
  const pathSpans: Array<{ kind: ProtectedFolderKind; start: number; end: number }> = [];
  for (const [kind, folderPath] of Object.entries(PROTECTED_PATHS) as [ProtectedFolderKind, string][]) {
    const lowerFolder = folderPath.toLowerCase();
    for (const start of findPathOrDescendantIndices(lowerText, lowerFolder)) {
      pathSpans.push({ kind, start, end: start + lowerFolder.length });
    }
  }
  if (pathSpans.length === 0) return [];
  pathSpans.sort((a, b) => a.start - b.start);

  const bestByKind = new Map<ProtectedFolderKind, CandidateRank>();
  let windowStart = 0;
  for (const phrase of phrases) {
    while (
      windowStart < pathSpans.length &&
      pathSpans[windowStart]!.start < phrase.start - EPERM_PROXIMITY_CHARS
    ) {
      windowStart += 1;
    }
    let windowEnd = windowStart;
    while (
      windowEnd < pathSpans.length &&
      pathSpans[windowEnd]!.start <= phrase.start + EPERM_PROXIMITY_CHARS
    ) {
      windowEnd += 1;
    }
    for (let i = windowStart; i < windowEnd; i += 1) {
      const span = pathSpans[i]!;
      const rank: CandidateRank = {
        sameLine: !hasLineBreakBetween(lowerText, phrase.start, span.start),
        gap: spanGap(phrase, span),
        firstIndex: span.start,
      };
      const prev = bestByKind.get(span.kind);
      if (!prev || isBetterCandidateRank(rank, prev)) {
        bestByKind.set(span.kind, rank);
      }
    }
  }

  return [...bestByKind.entries()]
    .sort(([, a], [, b]) => {
      if (a.sameLine !== b.sameLine) return a.sameLine ? -1 : 1;
      if (a.gap !== b.gap) return a.gap - b.gap;
      return a.firstIndex - b.firstIndex;
    })
    .map(([kind]) => kind);
}

export function detectProtectedFolderEperm(
  text: string,
  platform: NodeJS.Platform = process.platform,
): ProtectedFolderKind | null {
  return detectProtectedFolderEperms(text, platform)[0] ?? null;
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
