// @vitest-environment jsdom
import { StrictMode } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { usePendingWorkdirRestore } from '../hooks/usePendingWorkdirRestore';

afterEach(() => {
  cleanup();
  setDataOwnerGeneration(null);
});

function open(workdir = '/work', host: string | null = 'studio') {
  return renderHook(() => usePendingWorkdirRestore(workdir, host), { wrapper: StrictMode });
}

function leaveWhileLoading(host: string | null = 'studio') {
  const page = open('/work', host);
  const pending = {
    workdirKey: '/work', remoteHostId: host, ownerGeneration: getDataOwnerGeneration(),
    choice: { kind: 'builtin', vendor: 'pi', model: 'remote-model', providerId: 'source-pi', effort: 'high' },
  } as const;
  act(() => {
    page.result.current.pendingWorkdirRestoreRef.current = pending;
    page.result.current.setPendingWorkdirModelRestore(true);
  });
  page.unmount();
  return pending;
}

describe('pending SSH workdir restore', () => {
  it('keeps the choice and the send guard when returning, until the selection is resolved or cancelled', () => {
    const pending = leaveWhileLoading();
    const page = open();
    expect(page.result.current.pendingWorkdirModelRestore).toBe(true);
    expect(page.result.current.pendingWorkdirRestoreRef.current).toEqual(pending);
    act(() => {
      page.result.current.pendingWorkdirRestoreRef.current = null;
      page.result.current.setPendingWorkdirModelRestore(false);
    });
    page.unmount();
    expect(open().result.current.pendingWorkdirModelRestore).toBe(false);
  });

  it.each([['/work', 'other'], ['/other', 'studio'], ['/work', null]])(
    'discards the pending choice on a different target %s %s', (workdir, host) => {
      leaveWhileLoading();
      const page = open(workdir, host);
      expect(page.result.current.pendingWorkdirModelRestore).toBe(false);
      expect(page.result.current.pendingWorkdirRestoreRef.current).toBeNull();
      page.unmount();
      expect(open().result.current.pendingWorkdirRestoreRef.current).toBeNull();
    },
  );

  it('never picks up a former login or a pending local selection', () => {
    setDataOwnerGeneration('owner');
    leaveWhileLoading();
    setDataOwnerGeneration('owner');
    const page = open();
    expect(page.result.current.pendingWorkdirRestoreRef.current).toBeNull();
    page.unmount();
    leaveWhileLoading(null);
    expect(open('/work', null).result.current.pendingWorkdirRestoreRef.current).toBeNull();
  });
});
