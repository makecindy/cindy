import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { isWorktreeChannelNotAllowedError } from './newSessionWorktree';
import {
  captureWorktreeRepoCacheScope,
  getCachedCheckoutStatus,
  invalidateWorktreeRepoCache,
  putCachedCheckoutStatus,
} from './worktreeRepoCache';

export interface MobileCheckoutSession {
  id: string;
  name: string;
  running: boolean;
}

export type MobileCheckoutBlock =
  | 'busy'
  | 'operation'
  | 'occupied'
  | 'changed'
  | 'conflict'
  | 'dirty'
  | 'dirtySubmodule'
  | 'diverged'
  | 'missing'
  | 'git';

export interface MobileCheckoutStatus {
  current: string;
  head: string;
  files: string[];
  fileDetails?: Record<string, { kind?: 'new' | 'deleted'; added?: number; removed?: number }>;
  fingerprint: string;
  sessions: MobileCheckoutSession[];
  occupied: string[];
  blocked?: MobileCheckoutBlock;
  carryAllowed: boolean;
  ignoredCollision?: { branch: string; paths: string[] };
  stashes: Array<{ id: string; branch: string }>;
}

export interface MobileCheckoutReceipt {
  id: string;
  from: string;
  to: string;
  strategy: 'carry' | 'stash';
  hadChanges: boolean;
  fetchedCommits?: number;
  sessions: MobileCheckoutSession[];
}

export type MobileCheckoutRequest =
  | { baseRepo: string; action: 'status'; branch?: string }
  | {
      baseRepo: string;
      action: 'switch';
      branch: string;
      expected: string;
      fingerprint: string;
      strategy: 'carry' | 'stash';
      operationId: string;
    }
  | { baseRepo: string; action: 'undo'; receiptId: string; operationId: string }
  | { baseRepo: string; action: 'restore'; stashId: string; expected: string; operationId: string }
  | { baseRepo: string; action: 'result'; operationId: string };

export type MobileCheckoutResult = {
  status: MobileCheckoutStatus;
  receipt?: MobileCheckoutReceipt;
  undoApplied?: boolean;
  blocked?: MobileCheckoutBlock;
};

export type MobileCheckoutReply = MobileCheckoutResult | { pending: true; operationId: string };

type DeviceInvoke = <T = unknown>(deviceId: string, channel: string, args: unknown[]) => Promise<T>;

export function createMobileCheckoutOperationId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID().toLowerCase();
  }
  const bytes = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const CHECKOUT_TIMEOUT_CODES = new Set([
  'DEVICE_LINK_TIMEOUT',
  'INVOKE_TIMEOUT',
  'REQUEST_TIMEOUT',
]);

function resolveCheckoutErrorCode(error: unknown): 'timeout' | 'changed' | 'git' {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (
    (typeof code === 'string' && CHECKOUT_TIMEOUT_CODES.has(code))
    || /\[(?:DEVICE_LINK_TIMEOUT|INVOKE_TIMEOUT|REQUEST_TIMEOUT)\]/.test(message)
    || message.includes('checkout:timeout')
  ) {
    return 'timeout';
  }
  if (message.includes('checkout:changed')) return 'changed';
  return 'git';
}

function isDeterministicCheckoutError(error: unknown): boolean {
  if (isWorktreeChannelNotAllowedError(error)) return true;
  const code = (error as { code?: unknown } | null | undefined)?.code;
  const message = error instanceof Error ? error.message : String(error ?? '');
  return (
    code === 'INVALID_PARAMS'
    || message.includes('INVALID_PARAMS')
    || message.includes('checkout:changed')
  );
}

function normalizeCheckoutBranch(status: MobileCheckoutStatus): string {
  return status.current === status.head ? 'HEAD' : status.current;
}

function isHardCheckoutBlock(
  blocked: MobileCheckoutBlock,
  status: MobileCheckoutStatus,
): boolean {
  if (
    blocked === 'busy'
    || blocked === 'operation'
    || blocked === 'occupied'
    || blocked === 'missing'
    || blocked === 'diverged'
    || blocked === 'git'
  ) {
    return true;
  }
  if (blocked === 'conflict' && Boolean(status.ignoredCollision)) {
    return true;
  }
  return Boolean(
    status.blocked
    && status.blocked !== blocked
    && isHardCheckoutBlock(status.blocked, status),
  );
}

export function formatMobileCheckoutError(
  t: TFunction,
  code: string,
  status?: MobileCheckoutStatus,
  branch?: string,
): string {
  if (code === 'occupied') {
    return t('session.checkout.errors.occupied', {
      branch: branch?.replace(/^refs\/remotes\//, ''),
    });
  }
  const collision = code === 'conflict' ? status?.ignoredCollision : undefined;
  return collision
    ? t('session.checkout.errors.ignored', {
        branch: collision.branch,
        file: collision.paths[0],
        count: collision.paths.length,
      })
    : t(`session.checkout.errors.${code}`);
}

export interface MobileCheckoutController {
  status?: MobileCheckoutStatus;
  busy: boolean;
  error?: string;
  errorMessage?: string;
  notice?: { message: string; undoReceiptId?: string };
  dialog?: { branch: string; status: MobileCheckoutStatus };
  refresh: (branch?: string) => Promise<MobileCheckoutStatus | undefined>;
  pick: (branch: string) => Promise<void>;
  confirmSwitch: (strategy: 'carry' | 'stash') => Promise<void>;
  closeDialog: () => void;
  undo: (receiptId: string) => Promise<void>;
  restoreStash: (stashId: string) => Promise<void>;
  dismissNotice: () => void;
  usedWorktree: () => void;
}

export function useMobileCheckout(input: {
  invoke: DeviceInvoke;
  deviceId: string;
  baseRepo: string | null;
  supported: boolean;
  autoRefresh?: boolean;
  onBranchSwitched?: (branch: string) => void;
}): MobileCheckoutController {
  const { invoke, deviceId, baseRepo, supported, autoRefresh = true, onBranchSwitched } = input;
  const { t } = useTranslation();
  const key = JSON.stringify([deviceId, baseRepo]);
  const currentKey = useRef(key);
  currentKey.current = key;

  const [state, setState] = useState<{
    key: string;
    status?: MobileCheckoutStatus;
    busy?: boolean;
    error?: string;
    errorMessage?: string;
    dialog?: { branch: string; status: MobileCheckoutStatus };
    receipt?: MobileCheckoutReceipt;
    notice?: { message: string; undoReceiptId?: string };
  }>(() => ({
    key,
    status: getCachedCheckoutStatus(deviceId, baseRepo) ?? undefined,
  }));

  const stateRef = useRef(state);
  stateRef.current = state;
  const activeRef = useRef(false);
  const pickingRef = useRef(false);
  const mountedRef = useRef(true);
  const serialRef = useRef(0);
  const scope = useMemo(() => ({ active: true }), [key]);

  const isCurrent = useCallback(
    () => scope.active && mountedRef.current && currentKey.current === key,
    [key, scope],
  );

  useEffect(() => {
    mountedRef.current = true;
    scope.active = true;
    activeRef.current = false;
    pickingRef.current = false;
    setState({ key, status: getCachedCheckoutStatus(deviceId, baseRepo) ?? undefined });
    return () => {
      mountedRef.current = false;
      scope.active = false;
    };
  }, [baseRepo, deviceId, key, scope]);

  const call = useCallback(
    (req: MobileCheckoutRequest) =>
      invoke<MobileCheckoutReply>(deviceId, 'worktree:checkout', [req]),
    [deviceId, invoke],
  );

  const update = useCallback(
    (patch: Partial<typeof state>) => {
      if (isCurrent()) {
        setState((old) => ({ ...(old.key === key ? old : { key }), ...patch }));
      }
    },
    [isCurrent, key],
  );

  const reportError = useCallback(
    (code: string, status?: MobileCheckoutStatus, branch?: string) => {
      if (!isCurrent()) return;
      update({
        error: code,
        errorMessage: formatMobileCheckoutError(t, code, status, branch),
      });
    },
    [isCurrent, t, update],
  );

  const refresh = useCallback(
    async (branch?: string) => {
      if (!isCurrent() || !deviceId || !baseRepo || !supported || activeRef.current) return undefined;
      const reqId = ++serialRef.current;
      const cacheScope = captureWorktreeRepoCacheScope();
      try {
        const reply = await call({ action: 'status', baseRepo, branch });
        if ('status' in reply && reqId === serialRef.current) {
          putCachedCheckoutStatus(cacheScope, deviceId, baseRepo, reply.status);
        }
        if ('status' in reply && isCurrent() && reqId === serialRef.current) {
          const prevReceipt = stateRef.current.key === key ? stateRef.current.receipt : undefined;
          const receiptStale = Boolean(prevReceipt && reply.status.current !== prevReceipt.to);
          update({
            status: reply.status,
            error: undefined,
            errorMessage: undefined,
            ...(receiptStale ? { receipt: undefined, notice: undefined } : {}),
          });
          return reply.status;
        }
      } catch (error) {
        if (reqId === serialRef.current && !isWorktreeChannelNotAllowedError(error)) {
          update({ status: undefined });
          reportError(resolveCheckoutErrorCode(error));
        }
      }
      return undefined;
    },
    [baseRepo, call, deviceId, isCurrent, key, reportError, supported, update],
  );

  useEffect(() => {
    if (autoRefresh && supported && deviceId && baseRepo) {
      void refresh();
    }
  }, [autoRefresh, baseRepo, deviceId, refresh, supported]);

  const mutate = useCallback(
    async (req: MobileCheckoutRequest): Promise<MobileCheckoutResult | undefined> => {
      if (!isCurrent() || !baseRepo || activeRef.current) return undefined;
      activeRef.current = true;
      ++serialRef.current;
      const cacheScope = captureWorktreeRepoCacheScope();
      update({ busy: true, error: undefined, errorMessage: undefined });
      try {
        let reply: MobileCheckoutReply | undefined;
        try {
          reply = await call(req);
          while ('pending' in reply && isCurrent()) {
            reply = await call({
              action: 'result',
              baseRepo,
              operationId: reply.operationId,
            });
          }
        } catch (error) {
          if (!isDeterministicCheckoutError(error)) {
            for (let attempt = 0; attempt < 2 && isCurrent(); attempt++) {
              if (!('operationId' in req)) break;
              try {
                const recovered = await call({
                  action: 'result',
                  baseRepo: req.baseRepo,
                  operationId: req.operationId,
                });
                if (!('pending' in recovered)) {
                  reply = recovered;
                  break;
                }
              } catch {
              }
            }
          }
          if (!reply || 'pending' in reply) throw error;
        }
        if ('pending' in reply || !isCurrent()) return undefined;
        if (req.action === 'switch' || req.action === 'undo' || req.action === 'restore') {
          invalidateWorktreeRepoCache(deviceId, baseRepo);
        }
        putCachedCheckoutStatus(cacheScope, deviceId, baseRepo, reply.status);
        let errorCode: string | undefined = reply.blocked;
        if (reply.blocked === 'changed') {
          if (req.action === 'restore') {
            errorCode =
              reply.status.current === req.expected
              && !reply.status.stashes.some((stash) => stash.id === req.stashId)
                ? 'savedMissing'
                : 'restoreChanged';
          } else if (req.action === 'undo') {
            errorCode = 'undoChanged';
          }
        }
        update({
          status: reply.status,
          error: errorCode,
          ...(errorCode === 'undoChanged' ? { receipt: undefined, notice: undefined } : {}),
        });
        if (errorCode) {
          reportError(
            errorCode,
            reply.status,
            req.action === 'switch'
              ? req.branch
              : req.action === 'undo'
                ? stateRef.current.receipt?.from
                : undefined,
          );
        }
        return reply;
      } catch (error) {
        reportError(resolveCheckoutErrorCode(error));
        if (isCurrent() && !isWorktreeChannelNotAllowedError(error)) {
          try {
            const fresh = await call({ action: 'status', baseRepo });
            if ('status' in fresh) {
              putCachedCheckoutStatus(cacheScope, deviceId, baseRepo, fresh.status);
              update({ status: fresh.status });
            }
          } catch {
          }
        }
        return undefined;
      } finally {
        if (isCurrent()) {
          activeRef.current = false;
          update({ busy: false });
        }
      }
    },
    [baseRepo, call, deviceId, isCurrent, reportError, update],
  );

  const performSwitch = useCallback(
    async (
      branch: string,
      status: MobileCheckoutStatus,
      strategy: 'carry' | 'stash',
      opts?: { fromDialog?: boolean },
    ) => {
      if (!baseRepo) return;
      const reply = await mutate({
        action: 'switch',
        baseRepo,
        branch,
        expected: status.current,
        fingerprint: status.fingerprint,
        strategy,
        operationId: createMobileCheckoutOperationId(),
      });
      if (!reply) return;
      if (reply.blocked && !reply.receipt) {
        if (isHardCheckoutBlock(reply.blocked, reply.status) || !reply.status.files.length) {
          update({ dialog: undefined });
        } else if (!opts?.fromDialog && reply.blocked === 'changed' && !reply.status.blocked) {
          update({
            dialog: { branch, status: reply.status },
            error: undefined,
            errorMessage: undefined,
          });
        } else {
          update({ dialog: { branch, status: reply.status } });
        }
        return;
      }
      const receipt = reply.receipt;
      let notice: { message: string; undoReceiptId?: string } | undefined;
      if (receipt) {
        onBranchSwitched?.(receipt.to);
        const idle = receipt.sessions
          .filter((s) => !s.running)
          .map((s) => s.name)
          .join(', ');
        const fetched = receipt.fetchedCommits ?? 0;
        const message =
          t('session.checkout.switched', { branch: receipt.to })
          + (receipt.hadChanges
            ? t(`session.checkout.${receipt.strategy === 'stash' ? 'stashed' : 'carried'}`)
            : '')
          + (fetched
            ? `\n${t('session.checkout.fetched', {
                branch: branch.replace(/^refs\/remotes\//, ''),
                count: fetched,
              })}`
            : '')
          + (idle
            ? `\n${t('session.checkout.sessionsContinue', { names: idle, branch: receipt.to })}`
            : '');
        notice = { message, undoReceiptId: receipt.id };
      } else if (reply.status.current) {
        onBranchSwitched?.(normalizeCheckoutBranch(reply.status));
      }
      update({ dialog: undefined, receipt, notice });
    },
    [baseRepo, mutate, onBranchSwitched, t, update],
  );

  const pick = useCallback(
    async (branch: string) => {
      if (!isCurrent() || pickingRef.current || activeRef.current) return;
      pickingRef.current = true;
      update({ busy: true, error: undefined, errorMessage: undefined });
      try {
        const status = await refresh(branch);
        if (!status || !isCurrent()) return;
        if (status.blocked) {
          reportError(status.blocked, status, branch);
          return;
        }
        if (status.files.length > 0) {
          update({ dialog: { branch, status } });
          return;
        }
        pickingRef.current = false;
        await performSwitch(branch, status, 'carry', { fromDialog: false });
      } finally {
        if (isCurrent()) {
          pickingRef.current = false;
          if (!activeRef.current) update({ busy: false });
        }
      }
    },
    [isCurrent, performSwitch, refresh, reportError, update],
  );

  const confirmSwitch = useCallback(
    async (strategy: 'carry' | 'stash') => {
      const dialog = stateRef.current.key === key ? stateRef.current.dialog : undefined;
      if (!dialog) return;
      await performSwitch(dialog.branch, dialog.status, strategy, { fromDialog: true });
    },
    [key, performSwitch],
  );

  const undo = useCallback(
    async (receiptId: string) => {
      if (!isCurrent() || !baseRepo || pickingRef.current || activeRef.current) return;
      const reply = await mutate({
        action: 'undo',
        baseRepo,
        receiptId,
        operationId: createMobileCheckoutOperationId(),
      });
      if (!reply) return;
      if (!reply.blocked || reply.undoApplied) {
        if (reply.status.current) onBranchSwitched?.(normalizeCheckoutBranch(reply.status));
        update({
          receipt: undefined,
          notice: reply.blocked ? undefined : { message: t('session.checkout.undone') },
        });
      }
    },
    [baseRepo, isCurrent, mutate, onBranchSwitched, t, update],
  );

  const restoreStash = useCallback(
    async (stashId: string) => {
      const currentStatus = stateRef.current.key === key ? stateRef.current.status : undefined;
      if (!isCurrent() || !baseRepo || !currentStatus || pickingRef.current || activeRef.current) return;
      const reply = await mutate({
        action: 'restore',
        baseRepo,
        stashId,
        expected: currentStatus.current,
        operationId: createMobileCheckoutOperationId(),
      });
      if (!reply || reply.blocked) return;
      update({ notice: { message: t('session.checkout.restored') } });
    },
    [baseRepo, isCurrent, key, mutate, t, update],
  );

  const scoped = state.key === key
    ? state
    : { key, status: getCachedCheckoutStatus(deviceId, baseRepo) ?? undefined };

  return {
    status: scoped.status,
    busy: Boolean(scoped.busy),
    error: scoped.error,
    errorMessage: scoped.errorMessage,
    notice: scoped.notice,
    dialog: scoped.dialog,
    refresh,
    pick,
    confirmSwitch,
    closeDialog: () => update({ dialog: undefined }),
    undo,
    restoreStash,
    dismissNotice: () => update({ notice: undefined }),
    usedWorktree: () => update({ dialog: undefined, error: undefined, errorMessage: undefined }),
  };
}
