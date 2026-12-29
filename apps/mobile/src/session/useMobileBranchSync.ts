import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isWorktreeChannelNotAllowedError } from './newSessionWorktree';
import {
  captureWorktreeRepoCacheScope,
  getCachedBranchSyncStatus,
  invalidateWorktreeRepoCache,
  putCachedBranchSyncStatus,
} from './worktreeRepoCache';

export const BRANCH_SYNC_ERROR_PREFIX = 'branch-sync:';

export interface MobileBranchSyncRequest {
  baseRepo: string;
  branch: string;
  waitForResult?: boolean;
  operationId?: string;
}

export interface MobileBranchSyncStatus {
  branch: string;
  remote?: string;
  remoteBranch?: string;
  remoteRef?: string;
  remoteOnly: boolean;
  ahead: number;
  behind: number;
  dirtyFiles: number;
  checkoutPath?: string;
  blocked?:
    | 'no-remote'
    | 'missing-remote'
    | 'diverged'
    | 'conflict'
    | 'not-local'
    | 'multiple-checkouts'
    | 'changed';
}

export interface MobileBranchSyncResult {
  status: MobileBranchSyncStatus;
  updated: number;
}

export type MobileBranchSyncReply =
  | MobileBranchSyncResult
  | { pending: true; operationId: string };

type DeviceInvoke = <T = unknown>(deviceId: string, channel: string, args: unknown[]) => Promise<T>;

function extractErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object' && 'message' in error && typeof (error as { message?: unknown }).message === 'string') {
    return (error as { message: string }).message;
  }
  return String(error);
}

export interface MobileBranchSyncState {
  status?: MobileBranchSyncStatus;
  busy: boolean;
  unsupported: boolean;
  disabled: boolean;
  details: string;
  hint: string;
  error?: string;
  resultNotice?: string;
  refresh: () => Promise<void>;
  sync: () => Promise<void>;
}

export function useMobileBranchSync(input: {
  invoke: DeviceInvoke;
  deviceId: string;
  baseRepo: string | null;
  branch: string;
  enabled: boolean;
  connectionEpoch?: string | number;
}): MobileBranchSyncState {
  const { invoke, deviceId, baseRepo, branch, connectionEpoch } = input;
  const unsupportedRemote = branch.startsWith('refs/remotes/') && !branch.startsWith('refs/remotes/origin/');
  const enabled = input.enabled && !unsupportedRemote;
  const { t } = useTranslation();
  const key = JSON.stringify([deviceId, baseRepo, branch]);
  const unsupportedScope = JSON.stringify([deviceId, connectionEpoch ?? '']);
  const currentKey = useRef(key);
  currentKey.current = key;

  const [snapshot, setSnapshot] = useState<{
    key: string;
    status?: MobileBranchSyncStatus;
    busy?: boolean;
    result?: MobileBranchSyncResult;
    error?: string;
    missingRemote?: boolean;
    unsupported?: boolean;
  }>(() => ({
    key,
    status: getCachedBranchSyncStatus(deviceId, baseRepo, branch) ?? undefined,
  }));

  const requestRef = useRef(0);
  const busyRef = useRef(false);
  const unsupportedScopeRef = useRef<string | null>(null);
  const continuationRef = useRef<{ key: string; operationId: string } | undefined>(undefined);
  const doneTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const call = useCallback(
    (syncAction: boolean, operationId?: string) => {
      const req: MobileBranchSyncRequest = {
        baseRepo: baseRepo!,
        branch,
        ...(syncAction ? { waitForResult: true, ...(operationId ? { operationId } : {}) } : {}),
      };
      return invoke<MobileBranchSyncStatus | MobileBranchSyncReply>(
        deviceId,
        syncAction ? 'worktree:sync-branch' : 'worktree:branch-sync-status',
        [req],
      );
    },
    [baseRepo, branch, deviceId, invoke],
  );

  const refresh = useCallback(async () => {
    if (!enabled || !deviceId || !baseRepo || !branch || busyRef.current) return;
    if (unsupportedScopeRef.current === unsupportedScope) {
      setSnapshot({ key, unsupported: true });
      return;
    }
    const id = ++requestRef.current;
    const cacheScope = captureWorktreeRepoCacheScope();
    try {
      const status = (await call(false)) as MobileBranchSyncStatus;
      if (id === requestRef.current) putCachedBranchSyncStatus(cacheScope, deviceId, baseRepo, branch, status);
      if (currentKey.current === key && id === requestRef.current) {
        unsupportedScopeRef.current = null;
        setSnapshot((old) => ({
          ...old,
          key,
          error: undefined,
          unsupported: false,
          status:
            old.key === key && old.missingRemote
              ? { ...status, blocked: 'missing-remote' }
              : status,
        }));
      }
    } catch (error) {
      if (currentKey.current !== key || id !== requestRef.current) return;
      if (isWorktreeChannelNotAllowedError(error)) {
        unsupportedScopeRef.current = unsupportedScope;
        setSnapshot({ key, unsupported: true });
        return;
      }
      setSnapshot((old) =>
        old.key === key && old.missingRemote
          ? { ...old, busy: false }
          : { key, error: extractErrorMessage(error) },
      );
    }
  }, [baseRepo, branch, call, deviceId, enabled, key, unsupportedScope]);

  useEffect(() => {
    busyRef.current = false;
    if (continuationRef.current && continuationRef.current.key !== key) {
      continuationRef.current = undefined;
    }
    setSnapshot((old) => (
      old.key === key
        ? { ...old, busy: false }
        : { key, status: getCachedBranchSyncStatus(deviceId, baseRepo, branch) ?? undefined }
    ));
    if (enabled && deviceId && baseRepo && branch) {
      void refresh();
    }
    return () => {
      ++requestRef.current;
      clearTimeout(doneTimerRef.current);
    };
  }, [baseRepo, branch, deviceId, enabled, key, refresh]);

  const blockedHint = useCallback(
    (status: MobileBranchSyncStatus) =>
      t(`session.branchSync.${status.blocked}`, {
        branch,
        remote: status.remote ?? 'origin',
        remoteBranch: status.remoteBranch ?? branch,
      }),
    [branch, t],
  );

  const sync = useCallback(async () => {
    if (!enabled || !deviceId || !baseRepo || !branch || busyRef.current) return;
    busyRef.current = true;
    const id = ++requestRef.current;
    const cacheScope = captureWorktreeRepoCacheScope();
    setSnapshot((old) => ({ ...old, key, busy: true, error: undefined, result: undefined }));
    try {
      let reply = (await call(
        true,
        continuationRef.current?.key === key ? continuationRef.current.operationId : undefined,
      )) as MobileBranchSyncReply;
      while ('pending' in reply) {
        if (currentKey.current !== key || id !== requestRef.current) return;
        continuationRef.current = { key, operationId: reply.operationId };
        reply = (await call(true, reply.operationId)) as MobileBranchSyncReply;
      }
      invalidateWorktreeRepoCache(deviceId, baseRepo);
      putCachedBranchSyncStatus(cacheScope, deviceId, baseRepo, branch, reply.status);
      if (currentKey.current !== key || id !== requestRef.current) return;
      continuationRef.current = undefined;
      setSnapshot({
        key,
        status: reply.status,
        result: reply,
        missingRemote: reply.status.blocked === 'missing-remote',
      });
      clearTimeout(doneTimerRef.current);
      doneTimerRef.current = setTimeout(() => {
        if (currentKey.current === key) {
          setSnapshot((old) => ({ ...old, result: undefined }));
        }
      }, 3_500);
    } catch (error) {
      if (currentKey.current !== key || id !== requestRef.current) return;
      if (isWorktreeChannelNotAllowedError(error)) {
        continuationRef.current = undefined;
        unsupportedScopeRef.current = unsupportedScope;
        setSnapshot({ key, unsupported: true });
        return;
      }
      const message = extractErrorMessage(error);
      if (message.startsWith(BRANCH_SYNC_ERROR_PREFIX)) {
        continuationRef.current = undefined;
      }
      setSnapshot((old) => ({ ...old, busy: false, error: message }));
    } finally {
      if (currentKey.current === key && id === requestRef.current) {
        busyRef.current = false;
      }
    }
  }, [baseRepo, branch, call, deviceId, enabled, key, unsupportedScope]);

  const state = snapshot.key === key
    ? snapshot
    : { key, status: getCachedBranchSyncStatus(deviceId, baseRepo, branch) ?? undefined };
  const status = state.status;
  const vars = {
    branch,
    remote: status?.remote ?? 'origin',
    remoteBranch: status?.remoteBranch ?? branch,
  };

  const errorText = state.error?.startsWith(BRANCH_SYNC_ERROR_PREFIX)
    ? t(`session.branchSync.errors.${state.error.slice(BRANCH_SYNC_ERROR_PREFIX.length)}`)
    : state.error;

  let hint = t('session.branchSync.action', vars);
  if (status?.remoteOnly) hint = t('session.branchSync.remoteAction', vars);
  if (status?.blocked) hint = blockedHint(status);

  let resultNotice: string | undefined;
  if (state.result && !status?.blocked) {
    resultNotice = state.result.updated
      ? t('session.branchSync.updated', { count: state.result.updated })
      : status?.ahead
        ? t('session.branchSync.keptAhead', { count: status.ahead })
        : t('session.branchSync.current');
    hint = resultNotice;
  }

  const formattedError = state.error
    ? t('session.branchSync.failed', { reason: errorText })
    : undefined;
  if (formattedError) hint = formattedError;
  if (state.busy) hint = t('session.branchSync.fetching', vars);

  const ahead = status?.ahead ?? 0;
  const behind = status?.behind ?? 0;
  const diverging = ahead > 0 && behind > 0;
  const details = [
    diverging
      ? t('session.branchSync.diverging', {
          remote: `${vars.remote}/${vars.remoteBranch}`,
          ahead,
          behind,
          count: ahead,
        })
      : ahead > 0
        ? t('session.branchSync.ahead', {
            ...vars,
            remote: `${vars.remote}/${vars.remoteBranch}`,
            count: ahead,
          })
        : '',
    !diverging && behind > 0
      ? t('session.branchSync.behind', {
          ...vars,
          remote: `${vars.remote}/${vars.remoteBranch}`,
          count: behind,
        })
      : '',
    status?.dirtyFiles
      ? t('session.branchSync.dirty', { count: status.dirtyFiles })
      : '',
  ]
    .filter(Boolean)
    .join(' · ');

  const disabled = Boolean(
    !enabled
    || !baseRepo
    || !branch
    || state.busy
    || state.unsupported
    || (!status && !state.error)
    || (status?.blocked && status.blocked !== 'changed'),
  );

  return {
    status,
    busy: Boolean(state.busy),
    unsupported: unsupportedRemote || Boolean(state.unsupported),
    disabled,
    details,
    hint,
    error: formattedError ?? (status?.blocked ? blockedHint(status) : undefined),
    resultNotice,
    refresh,
    sync,
  };
}
