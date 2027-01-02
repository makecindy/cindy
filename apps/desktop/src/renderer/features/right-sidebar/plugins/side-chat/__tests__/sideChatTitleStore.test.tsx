// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { emitAutoTitlePreview, emitAutoTitlePreviewCleared } from '@/lib/sessionsBus';

const mocks = vi.hoisted(() => ({
  readBatch: vi.fn(),
  patchMeta: vi.fn(),
  sessionsPatchLocal: vi.fn(),
  sessionsFindById: vi.fn(),
  remoteApplyPatch: vi.fn(),
  remoteGetDeviceSessions: vi.fn(),
  remoteListeners: new Set<() => void>(),
  localPatched: new Set<(payload: any, stamp?: any) => void>(),
  remotePush: new Set<(push: any, stamp?: any) => void>(),
  toastError: vi.fn(),
}));

vi.mock('@/lib/sessionBatchRead', () => ({ readSessionBatch: mocks.readBatch }));
vi.mock('@/lib/sessionService', () => ({ patchMeta: mocks.patchMeta }));
vi.mock('@/lib/sessionsStore', () => ({
  sessionsStore: {
    patchLocal: mocks.sessionsPatchLocal,
    findById: mocks.sessionsFindById,
  },
}));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  remoteProjectsStore: {
    applyPatch: mocks.remoteApplyPatch,
    getDeviceSessions: mocks.remoteGetDeviceSessions,
    subscribe: (listener: () => void) => {
      mocks.remoteListeners.add(listener);
      return () => {
        mocks.remoteListeners.delete(listener);
      };
    },
  },
}));
vi.mock('@/lib/toast', () => ({ toast: { error: mocks.toastError } }));
vi.mock('@/lib/remoteDataOwnerPushFence', () => ({ isDeviceLinkRemotePushCurrent: () => true }));

import {
  __resetSideChatTitleStoreForTest,
  consumeSideChatRenameRequest,
  renameSideChatSession,
  requestSideChatRename,
  seedSideChatTitle,
  subscribeSideChatRename,
  useSideChatEffectiveTitle,
} from '../sideChatTitleStore';

function TitleProbe({ sessionId, deviceId = null }: { sessionId: string | null; deviceId?: string | null }) {
  const title = useSideChatEffectiveTitle(sessionId, deviceId);
  return <div data-testid={`title-${sessionId ?? 'none'}`}>{title ?? '<null>'}</div>;
}

describe('sideChatTitleStore', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetSideChatTitleStoreForTest();
    setDataOwnerGeneration('owner-1', 1);
    mocks.localPatched.clear();
    mocks.remotePush.clear();
    mocks.remoteListeners.clear();
    mocks.sessionsFindById.mockReturnValue(null);
    mocks.remoteGetDeviceSessions.mockReturnValue([]);
    mocks.readBatch.mockResolvedValue([]);
    mocks.patchMeta.mockResolvedValue({});
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        localDb: {
          sessionsPush: {
            onPatched: (fn: (payload: any, stamp?: any) => void) => {
              mocks.localPatched.add(fn);
              return () => {
                mocks.localPatched.delete(fn);
              };
            },
          },
        },
        deviceLink: {
          onRemotePush: (fn: (push: any, stamp?: any) => void) => {
            mocks.remotePush.add(fn);
            return () => {
              mocks.remotePush.delete(fn);
            };
          },
        },
      },
    });
  });

  afterEach(() => {
    cleanup();
    __resetSideChatTitleStoreForTest();
  });

  it('batches multiple unseeded side-chat IDs per device into one readSessionBatch call', async () => {
    mocks.readBatch.mockResolvedValue([
      { sessionId: 'c1', value: { id: 'c1', title: '鉴权分析' } },
      { sessionId: 'c2', value: { id: 'c2', title: '[Fork] 主任务' } },
    ]);

    render(
      <>
        <TitleProbe sessionId="c1" />
        <TitleProbe sessionId="c2" />
      </>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mocks.readBatch).toHaveBeenCalledTimes(1);
    expect(mocks.readBatch).toHaveBeenCalledWith(['c1', 'c2'], undefined);
    expect(screen.getByTestId('title-c1').textContent).toBe('鉴权分析');
    expect(screen.getByTestId('title-c2').textContent).toBe('[Fork] 主任务');
  });

  it('updates live from local and remote patches and tears down listeners on unmount', async () => {
    seedSideChatTitle('local-1', '[Fork] 主任务', null);
    seedSideChatTitle('remote-1', '[Fork] 远端主任务', 'host-1');

    const { unmount } = render(
      <>
        <TitleProbe sessionId="local-1" />
        <TitleProbe sessionId="remote-1" deviceId="host-1" />
      </>,
    );

    expect(mocks.localPatched.size).toBe(1);
    expect(mocks.remotePush.size).toBe(1);
    expect(mocks.readBatch).not.toHaveBeenCalled();

    await act(async () => {
      for (const fn of mocks.localPatched) {
        fn({ sessionId: 'local-1', patch: { title: 'LLM 自动标题' } });
      }
      for (const fn of mocks.remotePush) {
        fn({
          deviceId: 'host-1',
          channel: 'local-db:sessions:patched',
          payload: { sessionId: 'remote-1', patch: { title: '远端自动标题' } },
        });
      }
    });

    expect(screen.getByTestId('title-local-1').textContent).toBe('LLM 自动标题');
    expect(screen.getByTestId('title-remote-1').textContent).toBe('远端自动标题');

    unmount();
    expect(mocks.localPatched.size).toBe(0);
    expect(mocks.remotePush.size).toBe(0);
    expect(mocks.remoteListeners.size).toBe(0);
  });

  it('overlays auto-title preview for placeholder side-chats only and ignores preview after manual rename', async () => {
    seedSideChatTitle('c-auto', '[Fork] 主任务', null);
    seedSideChatTitle('c-manual', '我的手动标题', null);

    render(
      <>
        <TitleProbe sessionId="c-auto" />
        <TitleProbe sessionId="c-manual" />
      </>,
    );

    await act(async () => {
      emitAutoTitlePreview('c-auto', '为什么这里报错');
      emitAutoTitlePreview('c-manual', '不应覆盖手动标题');
    });

    expect(screen.getByTestId('title-c-auto').textContent).toBe('为什么这里报错');
    expect(screen.getByTestId('title-c-manual').textContent).toBe('我的手动标题');

    await act(async () => {
      emitAutoTitlePreviewCleared('c-auto');
    });
    expect(screen.getByTestId('title-c-auto').textContent).toBe('[Fork] 主任务');
  });

  it('optimistically renames and rolls back with toast on patchMeta failure', async () => {
    seedSideChatTitle('c-rename', '旧标题', null);
    render(<TitleProbe sessionId="c-rename" />);

    mocks.patchMeta.mockRejectedValueOnce(new Error('network down'));
    let ok = true;
    await act(async () => {
      ok = await renameSideChatSession('c-rename', '新标题', null, 'ccAgent.sidebar.renameFailed');
    });

    expect(ok).toBe(false);
    expect(mocks.patchMeta).toHaveBeenCalledWith('c-rename', { title: '新标题' }, { kind: 'local' });
    expect(mocks.sessionsPatchLocal).toHaveBeenNthCalledWith(1, 'c-rename', { title: '新标题' });
    expect(mocks.sessionsPatchLocal).toHaveBeenNthCalledWith(2, 'c-rename', { title: '旧标题' });
    expect(screen.getByTestId('title-c-rename').textContent).toBe('旧标题');
    expect(mocks.toastError).toHaveBeenCalledWith('ccAgent.sidebar.renameFailed');
  });

  it('clears cached titles on data owner change and coordinates rename requests', async () => {
    seedSideChatTitle('c-owner', '账号一标题', null);
    render(<TitleProbe sessionId="c-owner" />);
    expect(screen.getByTestId('title-c-owner').textContent).toBe('账号一标题');

    await act(async () => {
      setDataOwnerGeneration('owner-2', 2);
    });
    expect(screen.getByTestId('title-c-owner').textContent).toBe('<null>');

    const notified = vi.fn();
    const off = subscribeSideChatRename('tab-9', notified);
    requestSideChatRename('tab-9');
    expect(notified).toHaveBeenCalledTimes(1);
    expect(consumeSideChatRenameRequest('tab-9')).toBe(true);
    expect(consumeSideChatRenameRequest('tab-9')).toBe(false);
    off();
  });
});
