import { chatWorkdirKey, MissingChatWorkdirs, type ChatFileStatResult } from '../../shared/chatFileStat';
import { shouldShowOpenPathError } from '../../shared/openPathResult';
import { isDangerousAttachmentName } from '../../shared/attachmentSafety';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { i18n } from '@/i18n';
import { createFileTransferToast } from './fileTransferProgress';
import { toast } from './toast';
import type { SessionFileOrigin } from './sessionFileOrigin';

export type RemoteFileOrigin = Exclude<SessionFileOrigin, { kind: 'local' }>;

export type ChatFileFetchOutcome =
  | { ok: true; cachePath: string; stale: boolean; size: number }
  | {
      ok: false;
      code: 'BAD_ARGS' | 'OUTSIDE_WORKDIR' | 'FORBIDDEN' | 'NOT_FOUND' | 'FETCH_FAILED';
      message?: string;
    };

export function chatFileErrorText(
  code: Exclude<ChatFileFetchOutcome, { ok: true }>['code'],
): string {
  if (code === 'FORBIDDEN') return i18n.t('chat.remoteFile.forbidden');
  if (code === 'OUTSIDE_WORKDIR') return i18n.t('chat.remoteFile.outsideWorkdir');
  if (code === 'NOT_FOUND') return i18n.t('chat.remoteFile.notFound');
  return i18n.t('chat.remoteFile.fetchFailed');
}

function toWireOrigin(origin: RemoteFileOrigin) {
  return origin.kind === 'device'
    ? ({ kind: 'device', deviceId: origin.deviceId, ...(origin.ssh ? { ssh: origin.ssh } : {}) } as const)
    : ({ kind: 'ssh', remoteHostId: origin.remoteHostId } as const);
}

export async function fetchChatFileToCache(
  origin: RemoteFileOrigin,
  workdir: string,
  absPath: string,
  requestId?: string,
): Promise<ChatFileFetchOutcome> {
  const wireOrigin = toWireOrigin(origin);
  try {
    return await window.electronAPI.fileBrowser.chatFetch({
      origin: wireOrigin,
      workdir,
      absPath,
      ...(requestId ? { requestId } : {}),
    });
  } catch (err) {
    return { ok: false, code: 'FETCH_FAILED', message: String(err) };
  }
}

export async function fetchChatFileWithToasts(
  origin: RemoteFileOrigin,
  workdir: string,
  absPath: string,
): Promise<string | null> {
  const owner = getDataOwnerGeneration();
  const progress = createFileTransferToast(absPath);
  try {
    const res = await fetchChatFileToCache(origin, workdir, absPath, progress.requestId);
    if (progress.cancelled || !isDataOwnerGenerationCurrent(owner)) return null;
    if (!res.ok) {
      toast.error(chatFileErrorText(res.code));
      return null;
    }
    if (res.stale) toast.warning(i18n.t('chat.remoteFile.staleCopy'));
    return res.cachePath;
  } finally {
    progress.dispose();
  }
}

export async function openRemoteChatFile(
  origin: RemoteFileOrigin,
  workdir: string,
  absPath: string,
): Promise<void> {
  if (isDangerousAttachmentName(absPath)) {
    await downloadRemoteChatEntry(origin, workdir, absPath);
    return;
  }
  const cachePath = await fetchChatFileWithToasts(origin, workdir, absPath);
  if (!cachePath) return;
  if (isDangerousAttachmentName(cachePath)) {
    await downloadRemoteChatEntry(origin, workdir, absPath);
    return;
  }
  const res = await window.electronAPI.openPath(cachePath);
  if (shouldShowOpenPathError(res)) toast.error(res.error || i18n.t('logic.errors.openFileFailed'));
}

type ChatDownloadFailureCode = Extract<
  Awaited<ReturnType<typeof window.electronAPI.fileBrowser.chatDownload>>,
  { ok: false }
>['code'];

function chatDownloadErrorText(code: ChatDownloadFailureCode): string {
  if (code === 'REMOTE_UNSUPPORTED') return i18n.t('chat.remoteFile.downloadUnsupported');
  if (code === 'NO_SPACE') return i18n.t('chat.remoteFile.downloadNoSpace');
  return chatFileErrorText(code);
}

export async function downloadRemoteChatEntry(
  origin: RemoteFileOrigin,
  workdir: string,
  absPath: string,
): Promise<void> {
  const progress = createFileTransferToast(absPath);
  const wireOrigin = toWireOrigin(origin);
  try {
    const res = await window.electronAPI.fileBrowser
      .chatDownload({ origin: wireOrigin, workdir, absPath, requestId: progress.requestId })
      .catch((err: unknown) => ({
        ok: false as const,
        code: 'FETCH_FAILED' as const,
        message: String(err),
      }));
    if (progress.cancelled) return;
    if (!res.ok) {
      toast.error(chatDownloadErrorText(res.code));
      return;
    }
    if (res.stale) toast.warning(i18n.t('chat.remoteFile.staleCopy'));
    if (res.skipped > 0) toast.warning(i18n.t('chat.remoteFile.downloadSkipped'));
    const shown = await window.electronAPI.showItemInFolder({ filePath: res.path });
    if (!shown.success) toast.error(shown.error ?? i18n.t('chat.media.openFolderFailed'));
  } finally {
    progress.dispose();
  }
}

export type RemotePathVerdict = ChatFileStatResult['verdict'];
export type RemoteModifiedWindow = { startMs: number; endMs: number | null };

const VERDICT_CACHE_CAP = 1000;
const UNKNOWN_TTL_MS = 30_000;
const TEMPORARY_CACHE_CAP = 1000;
export const MAX_CONCURRENT_REMOTE_STATS = 4;
const verdictCache = new Map<string, RemotePathVerdict>();
const verdictInflight = new Map<string, Promise<RemotePathVerdict>>();
const temporaryVerdicts = new Map<string, { verdict: RemotePathVerdict; until: number }>();
const missingWorkdirs = new MissingChatWorkdirs();
const statQueues = new Map<string, { active: number; waiting: Array<() => void> }>();

function statQueueKey(origin: RemoteFileOrigin): string {
  return origin.kind === 'device' ? `device:${origin.deviceId}` : `ssh:${origin.remoteHostId}`;
}

function enqueueStat<T>(queueKey: string, run: () => Promise<T>): Promise<T> {
  let state = statQueues.get(queueKey);
  if (!state) {
    state = { active: 0, waiting: [] };
    statQueues.set(queueKey, state);
  }
  const start = (): Promise<T> => {
    state.active += 1;
    let result: Promise<T>;
    try {
      result = run();
    } catch (error) {
      result = Promise.reject(error);
    }
    return result.finally(() => {
      state.active -= 1;
      const next = state.waiting.shift();
      if (next) next();
      else if (state.active === 0 && statQueues.get(queueKey) === state) statQueues.delete(queueKey);
    });
  };
  if (state.active < MAX_CONCURRENT_REMOTE_STATS) return start();
  return new Promise<T>((resolve, reject) => {
    state.waiting.push(() => {
      void start().then(resolve, reject);
    });
  });
}

function capMapSize(map: Map<string, unknown>, cap: number): void {
  if (map.size < cap) return;
  const oldest = map.keys().next().value;
  if (oldest !== undefined) map.delete(oldest);
}

const changeListeners = new Set<(key: string) => void>();
let staleDeadline = 0;
let staleTimer: ReturnType<typeof setTimeout> | null = null;

export function subscribeRemotePathVerdictChange(listener: (key: string) => void): () => void {
  changeListeners.add(listener);
  return () => {
    changeListeners.delete(listener);
  };
}

function notifyVerdictChange(key: string): void {
  for (const listener of [...changeListeners]) listener(key);
}

function scheduleStaleSweep(deadline: number): void {
  if (staleTimer !== null) {
    if (staleDeadline <= deadline) return;
    clearTimeout(staleTimer);
  }
  staleDeadline = deadline;
  staleTimer = setTimeout(
    () => {
      staleTimer = null;
      const now = Date.now();
      let earliest = Number.POSITIVE_INFINITY;
      const expired: string[] = [];
      for (const [key, { until }] of temporaryVerdicts) {
        if (until <= now) expired.push(key);
        else if (until < earliest) earliest = until;
      }
      for (const key of expired) temporaryVerdicts.delete(key);
      if (earliest !== Number.POSITIVE_INFINITY) scheduleStaleSweep(earliest);
      for (const key of expired) notifyVerdictChange(key);
    },
    Math.max(1, deadline - Date.now()),
  );
}

function verdictKey(
  origin: RemoteFileOrigin,
  workdir: string,
  absPath: string,
  modifiedWindow?: RemoteModifiedWindow,
): string {
  const endpoint = origin.kind === 'ssh'
    ? ['ssh', origin.remoteHostId]
    : origin.ssh
      ? ['device-ssh', origin.deviceId, origin.ssh.remoteHostId, origin.ssh.sessionId]
      : ['device', origin.deviceId];
  const windowKey = modifiedWindow ? [modifiedWindow.startMs, modifiedWindow.endMs] : null;
  return JSON.stringify([endpoint, workdir, absPath, windowKey]);
}

export function remotePathVerdictKey(
  origin: RemoteFileOrigin,
  workdir: string,
  absPath: string,
  modifiedWindow?: RemoteModifiedWindow,
): string {
  return verdictKey(origin, workdir, absPath, modifiedWindow);
}

export function peekRemotePathVerdict(
  origin: RemoteFileOrigin,
  workdir: string,
  absPath: string,
): RemotePathVerdict | undefined {
  return verdictCache.get(verdictKey(origin, workdir, absPath));
}

export function peekRemotePathVerdictForRender(
  origin: RemoteFileOrigin,
  workdir: string,
  absPath: string,
): RemotePathVerdict | undefined {
  const key = verdictKey(origin, workdir, absPath);
  const definitive = verdictCache.get(key);
  if (definitive) return definitive;
  const temporary = temporaryVerdicts.get(key);
  return temporary && temporary.until > Date.now() ? temporary.verdict : undefined;
}

export function verifyRemotePathCached(
  origin: RemoteFileOrigin,
  workdir: string,
  absPath: string,
  modifiedWindow?: RemoteModifiedWindow,
): Promise<RemotePathVerdict> {
  const key = verdictKey(origin, workdir, absPath, modifiedWindow);
  const hit = verdictCache.get(key);
  if (hit) return Promise.resolve(hit);
  const pending = verdictInflight.get(key);
  if (pending) return pending;
  const temporary = temporaryVerdicts.get(key);
  if (temporary && temporary.until > Date.now()) return Promise.resolve(temporary.verdict);
  temporaryVerdicts.delete(key);
  const owner = getDataOwnerGeneration();
  const root = chatWorkdirKey(origin, workdir, absPath);
  const cached = missingWorkdirs.get(root);
  const run = async (): Promise<ChatFileStatResult> => {
    if (owner !== getDataOwnerGeneration()) return { verdict: 'unknown' };
    const missing = missingWorkdirs.get(root);
    if (missing) return missing;
    const result = await window.electronAPI.fileBrowser.chatStat({
      origin: toWireOrigin(origin),
      workdir,
      absPath,
      ...(modifiedWindow ? { modifiedWindow } : {}),
    });
    if (owner === getDataOwnerGeneration() && root && result.workdirMissingUntil !== undefined) {
      missingWorkdirs.remember(root, result.workdirMissingUntil);
    }
    return result;
  };
  const p = (cached ? Promise.resolve(cached) : enqueueStat(statQueueKey(origin), run))
    .catch((): ChatFileStatResult => ({ verdict: 'unknown' }))
    .then(({ verdict, workdirMissingUntil }) => {
      if (owner !== getDataOwnerGeneration()) return 'unknown' as const;
      if (verdict === 'unknown' || workdirMissingUntil !== undefined) {
        const until = workdirMissingUntil ?? Date.now() + UNKNOWN_TTL_MS;
        capMapSize(temporaryVerdicts, TEMPORARY_CACHE_CAP);
        temporaryVerdicts.set(key, { verdict, until });
        scheduleStaleSweep(until);
      } else {
        capMapSize(verdictCache, VERDICT_CACHE_CAP);
        verdictCache.set(key, verdict);
      }
      notifyVerdictChange(key);
      return verdict;
    })
    .finally(() => {
      if (verdictInflight.get(key) === p) verdictInflight.delete(key);
    });
  verdictInflight.set(key, p);
  return p;
}

function clearRemotePathVerdicts(): void {
  verdictCache.clear();
  verdictInflight.clear();
  temporaryVerdicts.clear();
  missingWorkdirs.clear();
  statQueues.clear();
  if (staleTimer !== null) {
    clearTimeout(staleTimer);
    staleTimer = null;
  }
}

subscribeDataOwnerGeneration(clearRemotePathVerdicts);

export function _clearRemotePathVerdictCache(): void {
  clearRemotePathVerdicts();
  changeListeners.clear();
}

export async function copyRemoteChatFile(
  origin: RemoteFileOrigin,
  workdir: string,
  absPath: string,
): Promise<void> {
  const cachePath = await fetchChatFileWithToasts(origin, workdir, absPath);
  if (!cachePath) return;
  const res = await window.electronAPI.copyMediaToClipboard({ filePath: cachePath });
  if (res.success) toast.success(i18n.t('chat.markdownRenderer.fileCopied'));
  else toast.error(res.error ?? i18n.t('chat.media.copyFailed'));
}
