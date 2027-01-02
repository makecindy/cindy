// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  useMobileCheckout,
  type MobileCheckoutRequest,
  type MobileCheckoutStatus,
} from '@/session/useMobileCheckout';
import { useMobileBranchSync } from '@/session/useMobileBranchSync';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { getCachedBranchSyncStatus } from '@/session/worktreeRepoCache';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
  }),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const cleanups: Array<() => void> = [];
afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup());
});

function renderHook<T, P>(hook: (props: P) => T, initialProps: P) {
  const root = createRoot(document.createElement('div'));
  const result = {} as { current: T };
  let mounted = true;
  function Harness({ value }: { value: P }) {
    result.current = hook(value);
    return null;
  }
  const rerender = (value: P) => act(() => root.render(<Harness value={value} />));
  const unmount = () => {
    if (mounted) {
      act(() => root.unmount());
      mounted = false;
    }
  };
  cleanups.push(unmount);
  rerender(initialProps);
  return { result, rerender, unmount };
}

function makeStatus(overrides: Partial<MobileCheckoutStatus> = {}): MobileCheckoutStatus {
  return {
    current: 'main',
    head: 'abc1234',
    files: [],
    fingerprint: 'fp-1',
    sessions: [],
    occupied: [],
    carryAllowed: true,
    stashes: [],
    ...overrides,
  };
}

describe('useMobileCheckout', () => {
  it('skips automatic status probe when autoRefresh is false', async () => {
    const invoke = vi.fn(async () => ({ status: makeStatus() }));
    renderHook(
      (props: { autoRefresh: boolean }) =>
        useMobileCheckout({
          deviceId: 'dev-1',
          baseRepo: '/repo/a',
          supported: true,
          autoRefresh: props.autoRefresh,
          invoke: invoke as never,
        }),
      { autoRefresh: false },
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(invoke).not.toHaveBeenCalled();
  });

  it('keeps the dialog and reports dirtySubmodule when Save and switch is refused', async () => {
    const dirtyStatus = makeStatus({
      files: ['src/app.ts'],
      carryAllowed: true,
    });
    const invoke = vi.fn(async (_d: string, _c: string, args: unknown[]) => {
      const req = args[0] as MobileCheckoutRequest;
      if (req.action === 'status') return { status: dirtyStatus };
      if (req.action === 'switch') {
        return { status: dirtyStatus, blocked: 'dirtySubmodule' };
      }
      return { status: dirtyStatus };
    });
    const { result } = renderHook(
      () =>
        useMobileCheckout({
          deviceId: 'dev-1',
          baseRepo: '/repo/a',
          supported: true,
          autoRefresh: false,
          invoke: invoke as never,
        }),
      undefined,
    );

    await act(async () => {
      await result.current.pick('feature');
    });
    expect(result.current.dialog?.branch).toBe('feature');

    await act(async () => {
      await result.current.confirmSwitch('stash');
    });
    expect(result.current.error).toBe('dirtySubmodule');
    expect(result.current.errorMessage).toBe('session.checkout.errors.dirtySubmodule');
    expect(result.current.dialog?.branch).toBe('feature');
  });

  it('closes dialog and keeps errorMessage on hard block (occupied), but keeps dialog + errorMessage on retryable conflict', async () => {
    const dirtyStatus = makeStatus({
      files: ['src/app.ts'],
      carryAllowed: true,
    });
    const invoke = vi.fn(async (_d: string, _c: string, args: unknown[]) => {
      const req = args[0] as MobileCheckoutRequest;
      if (req.action === 'status') return { status: dirtyStatus };
      if (req.action === 'switch' && req.branch === 'feat-conflict') {
        return {
          status: makeStatus({ files: ['src/app.ts'], carryAllowed: false }),
          blocked: 'conflict',
        };
      }
      if (req.action === 'switch' && req.branch === 'feat-occupied') {
        return {
          status: makeStatus({ files: ['src/app.ts'], occupied: ['feat-occupied'] }),
          blocked: 'occupied',
        };
      }
      if (req.action === 'switch' && req.branch === 'feat-changed-busy') {
        return {
          status: makeStatus({ files: ['src/app.ts'], blocked: 'busy' }),
          blocked: 'changed',
        };
      }
      return { status: dirtyStatus };
    });

    const { result } = renderHook(
      () =>
        useMobileCheckout({
          deviceId: 'dev-1',
          baseRepo: '/repo/a',
          supported: true,
          autoRefresh: false,
          invoke: invoke as never,
        }),
      undefined,
    );

    await act(async () => {
      await result.current.pick('feat-conflict');
    });
    expect(result.current.dialog?.branch).toBe('feat-conflict');

    await act(async () => {
      await result.current.confirmSwitch('carry');
    });
    expect(result.current.dialog?.branch).toBe('feat-conflict');
    expect(result.current.error).toBe('conflict');
    expect(result.current.errorMessage).toContain('session.checkout.errors.conflict');

    await act(async () => {
      await result.current.pick('feat-occupied');
    });
    expect(result.current.dialog?.branch).toBe('feat-occupied');

    await act(async () => {
      await result.current.confirmSwitch('stash');
    });
    expect(result.current.dialog).toBeUndefined();
    expect(result.current.error).toBe('occupied');
    expect(result.current.errorMessage).toContain('session.checkout.errors.occupied');

    await act(async () => {
      await result.current.pick('feat-changed-busy');
    });
    expect(result.current.dialog?.branch).toBe('feat-changed-busy');

    await act(async () => {
      await result.current.confirmSwitch('stash');
    });
    expect(result.current.dialog).toBeUndefined();
    expect(result.current.error).toBe('changed');
  });

  it('skips action:result recovery calls on deterministic INVALID_PARAMS errors', async () => {
    const actions: string[] = [];
    const invoke = vi.fn(async (_d: string, _c: string, args: unknown[]) => {
      const req = args[0] as MobileCheckoutRequest;
      actions.push(req.action);
      if (req.action === 'status') return { status: makeStatus() };
      if (req.action === 'switch') {
        throw Object.assign(new Error('INVALID_PARAMS'), { code: 'INVALID_PARAMS' });
      }
      return { status: makeStatus() };
    });

    const { result } = renderHook(
      () =>
        useMobileCheckout({
          deviceId: 'dev-1',
          baseRepo: '/repo/a',
          supported: true,
          autoRefresh: false,
          invoke: invoke as never,
        }),
      undefined,
    );

    await act(async () => {
      await result.current.pick('feature');
    });
    expect(actions).not.toContain('result');
    expect(result.current.error).toBe('git');
  });

  it('clears receipt and notice when undo returns blocked:changed and normalizes detached HEAD on undoApplied', async () => {
    const onBranchSwitched = vi.fn();
    let undoCount = 0;
    const invoke = vi.fn(async (_d: string, _c: string, args: unknown[]) => {
      const req = args[0] as MobileCheckoutRequest;
      if (req.action === 'status') {
        return { status: makeStatus({ current: 'main', head: 'deadbeef' }) };
      }
      if (req.action === 'switch') {
        return {
          status: makeStatus({ current: 'feature', head: 'cafebabe' }),
          receipt: {
            id: 'rcpt-1',
            from: 'HEAD',
            to: 'feature',
            strategy: 'carry',
            hadChanges: false,
            sessions: [],
          },
        };
      }
      if (req.action === 'undo') {
        undoCount += 1;
        if (undoCount === 1) {
          return {
            status: makeStatus({ current: 'deadbeef', head: 'deadbeef' }),
            undoApplied: true,
          };
        }
        return {
          status: makeStatus({ current: 'other' }),
          blocked: 'changed',
        };
      }
      return { status: makeStatus() };
    });

    const { result } = renderHook(
      () =>
        useMobileCheckout({
          deviceId: 'dev-1',
          baseRepo: '/repo/a',
          supported: true,
          autoRefresh: false,
          invoke: invoke as never,
          onBranchSwitched,
        }),
      undefined,
    );

    await act(async () => {
      await result.current.pick('feature');
    });
    expect(onBranchSwitched).toHaveBeenCalledWith('feature');
    expect(result.current.notice?.undoReceiptId).toBe('rcpt-1');

    await act(async () => {
      await result.current.undo('rcpt-1');
    });
    expect(onBranchSwitched).toHaveBeenLastCalledWith('HEAD');

    await act(async () => {
      await result.current.pick('feature');
    });
    expect(result.current.notice?.undoReceiptId).toBe('rcpt-1');

    await act(async () => {
      await result.current.undo('rcpt-1');
    });
    expect(result.current.notice).toBeUndefined();
    expect(result.current.error).toBe('undoChanged');
  });

  it('does not let a stale repo pick finally block clear busy state for the newly selected repo', async () => {
    let resolveRepoA!: (v: unknown) => void;
    let resolveRepoB!: (v: unknown) => void;
    const invoke = vi.fn((_d: string, _c: string, args: unknown[]) => {
      const req = args[0] as MobileCheckoutRequest;
      if (req.baseRepo === '/repo/a') {
        return new Promise((r) => {
          resolveRepoA = r;
        });
      }
      if (req.action === 'status') {
        return new Promise((r) => {
          resolveRepoB = r;
        });
      }
      return Promise.resolve({ status: makeStatus({ current: 'feat-b' }) });
    });

    const { result, rerender } = renderHook(
      (props: { baseRepo: string }) =>
        useMobileCheckout({
          deviceId: 'dev-1',
          baseRepo: props.baseRepo,
          supported: true,
          autoRefresh: false,
          invoke: invoke as never,
        }),
      { baseRepo: '/repo/a' },
    );

    let pickA!: Promise<void>;
    act(() => {
      pickA = result.current.pick('feat-a');
    });
    expect(result.current.busy).toBe(true);

    rerender({ baseRepo: '/repo/b' });
    expect(result.current.busy).toBe(false);

    let pickB!: Promise<void>;
    act(() => {
      pickB = result.current.pick('feat-b');
    });
    expect(result.current.busy).toBe(true);

    await act(async () => {
      resolveRepoA({ status: makeStatus({ files: ['dirty.ts'] }) });
      await pickA;
    });
    expect(result.current.busy).toBe(true);

    await act(async () => {
      resolveRepoB({ status: makeStatus({ files: ['dirty-b.ts'] }) });
      await pickB;
    });
    expect(result.current.busy).toBe(false);
    expect(result.current.dialog?.branch).toBe('feat-b');
  });

  it('classifies device-link timeout message prefixes and INVOKE_TIMEOUT codes as timeout errors', async () => {
    const invoke = vi.fn((_deviceId: string, _channel: string, [req]: [MobileCheckoutRequest]) => {
      if (req.action === 'status') {
        return Promise.resolve({ status: makeStatus() });
      }
      if (req.action === 'switch' && req.branch === 'feat-prefix') {
        return Promise.reject(new Error('[DEVICE_LINK_TIMEOUT] invoke timed out'));
      }
      if (req.action === 'switch' && req.branch === 'feat-code') {
        return Promise.reject(Object.assign(new Error('timed out'), { code: 'INVOKE_TIMEOUT' }));
      }
      return Promise.reject(new Error('[DEVICE_LINK_TIMEOUT] result lookup timed out'));
    });

    const { result } = renderHook(
      () =>
        useMobileCheckout({
          deviceId: 'dev-1',
          baseRepo: '/repo/a',
          supported: true,
          autoRefresh: false,
          invoke: invoke as never,
        }),
      undefined,
    );

    await act(async () => {
      await result.current.pick('feat-prefix');
    });
    expect(result.current.error).toBe('timeout');
    expect(result.current.errorMessage).toBe('session.checkout.errors.timeout');

    await act(async () => {
      await result.current.pick('feat-code');
    });
    expect(result.current.error).toBe('timeout');
    expect(result.current.errorMessage).toBe('session.checkout.errors.timeout');
  });
});

describe('useMobileBranchSync sheet close/reopen lifecycle', () => {
  it('clears busy state when closing and reopening the branch sheet mid-sync instead of stranding the button disabled', async () => {
    let resolveSync!: (v: unknown) => void;
    const invoke = vi.fn((_deviceId: string, channel: string) => {
      if (channel === 'worktree:branch-sync-status') {
        return Promise.resolve({
          branch: 'main',
          remote: 'origin',
          remoteBranch: 'main',
          ahead: 0,
          behind: 1,
          dirtyFiles: 0,
          remoteOnly: false,
        });
      }
      return new Promise((resolve) => {
        resolveSync = resolve;
      });
    });

    const { result, rerender } = renderHook(
      (props: { enabled: boolean }) =>
        useMobileBranchSync({
          deviceId: 'dev-1',
          baseRepo: '/repo/a',
          branch: 'main',
          enabled: props.enabled,
          invoke: invoke as never,
        }),
      { enabled: true },
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.disabled).toBe(false);

    let syncPromise!: Promise<void>;
    act(() => {
      syncPromise = result.current.sync();
    });
    expect(result.current.busy).toBe(true);
    expect(result.current.disabled).toBe(true);

    rerender({ enabled: false });
    expect(result.current.busy).toBe(false);

    await act(async () => {
      rerender({ enabled: true });
      await Promise.resolve();
    });
    expect(result.current.busy).toBe(false);
    expect(result.current.disabled).toBe(false);

    await act(async () => {
      resolveSync({
        status: {
          branch: 'main',
          remote: 'origin',
          remoteBranch: 'main',
          ahead: 0,
          behind: 0,
          dirtyFiles: 0,
          remoteOnly: false,
        },
        updated: 1,
      });
      await syncPromise;
    });
  });

  it('re-probes branch-sync capability when connectionEpoch advances after a host upgrade/reconnect', async () => {
    let allowChannel = false;
    const invoke = vi.fn((_deviceId: string, channel: string) => {
      if (channel === 'worktree:branch-sync-status') {
        if (!allowChannel) {
          return Promise.reject(Object.assign(new Error('not allowed'), { code: 'CHANNEL_NOT_ALLOWED' }));
        }
        return Promise.resolve({
          branch: 'main',
          remote: 'origin',
          remoteBranch: 'main',
          ahead: 0,
          behind: 2,
          dirtyFiles: 0,
          remoteOnly: false,
        });
      }
      return Promise.reject(new Error(`unexpected channel: ${channel}`));
    });

    const { result, rerender } = renderHook(
      (props: { enabled: boolean; connectionEpoch: string }) =>
        useMobileBranchSync({
          deviceId: 'dev-1',
          baseRepo: '/repo/a',
          branch: 'main',
          enabled: props.enabled,
          connectionEpoch: props.connectionEpoch,
          invoke: invoke as never,
        }),
      { enabled: true, connectionEpoch: '1\u00001' },
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.unsupported).toBe(true);
    expect(result.current.disabled).toBe(true);
    expect(invoke).toHaveBeenCalledTimes(1);

    rerender({ enabled: false, connectionEpoch: '1\u00001' });
    await act(async () => {
      rerender({ enabled: true, connectionEpoch: '1\u00001' });
      await Promise.resolve();
    });
    expect(result.current.unsupported).toBe(true);
    expect(invoke).toHaveBeenCalledTimes(1);

    allowChannel = true;
    await act(async () => {
      rerender({ enabled: true, connectionEpoch: '1\u00002' });
      await Promise.resolve();
    });
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(result.current.unsupported).toBe(false);
    expect(result.current.disabled).toBe(false);
    expect(result.current.status?.behind).toBe(2);
  });

  it('keeps the newest branch-sync status in the cache when an older request answers last', async () => {
    setMobileAuthOwner('owner');
    const status = (behind: number) => ({
      branch: 'main', remote: 'origin', remoteBranch: 'main', ahead: 0, behind, dirtyFiles: 0, remoteOnly: false,
    });
    const answers: Array<(value: unknown) => void> = [];
    const invoke = vi.fn(() => new Promise((resolve) => { answers.push(resolve); }));
    const { result } = renderHook(
      () => useMobileBranchSync({
        deviceId: 'dev-order', baseRepo: '/repo/order', branch: 'main', enabled: true,
        connectionEpoch: '1\u00001', invoke: invoke as never,
      }),
      undefined,
    );
    await act(async () => { await Promise.resolve(); });
    expect(answers).toHaveLength(1);
    await act(async () => { void result.current.refresh(); await Promise.resolve(); });
    expect(answers).toHaveLength(2);

    await act(async () => { answers[1](status(5)); await Promise.resolve(); });
    await act(async () => { answers[0](status(1)); await Promise.resolve(); });
    expect(getCachedBranchSyncStatus('dev-order', '/repo/order', 'main')?.behind).toBe(5);
    expect(result.current.status?.behind).toBe(5);
    setMobileAuthOwner(null);
  });
});
