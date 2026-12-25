// @vitest-environment jsdom
import React, { type ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';

const getSessionDeviceId = vi.hoisted(() => vi.fn());
const subscribe = vi.hoisted(() => vi.fn());
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  getSessionDeviceId,
  remoteProjectsStore: { subscribe },
}));

import { useRemoteMediaUrl } from '../hooks/useRemoteMediaUrl';
import {
  ChatSessionFileProvider,
  useChatSessionFileValue,
} from '../components/chat/ChatSessionFileContext';

let storeListener: (() => void) | null = null;

beforeEach(() => {
  vi.clearAllMocks();
  storeListener = null;
  subscribe.mockImplementation((cb: () => void) => {
    storeListener = cb;
    return () => {
      storeListener = null;
    };
  });
});

function Provider({ children }: { children: ReactNode }) {
  const value = useChatSessionFileValue('sess-1', '/wd', null);
  return React.createElement(ChatSessionFileProvider, { value, children });
}

function SshProvider({ children }: { children: ReactNode }) {
  const value = useChatSessionFileValue('sess-1', '/remote/wd', 'host-1');
  return React.createElement(ChatSessionFileProvider, { value, children });
}

describe('useRemoteMediaUrl', () => {
  it('远程会话 + 媒体 URL → 改写到 cindy-remote-media://', () => {
    getSessionDeviceId.mockReturnValue('dev-1');
    const { result } = renderHook(() => useRemoteMediaUrl('xdt-image://s/a.png', 'sess-1'), {
      wrapper: Provider,
    });
    expect(result.current.startsWith('cindy-remote-media://')).toBe(true);
    expect(getSessionDeviceId).toHaveBeenCalledWith('sess-1');
  });

  it('本地会话(getSessionDeviceId → undefined)→ 原样', () => {
    getSessionDeviceId.mockReturnValue(undefined);
    const { result } = renderHook(() => useRemoteMediaUrl('xdt-image://s/a.png', 'sess-1'), {
      wrapper: Provider,
    });
    expect(result.current).toBe('xdt-image://s/a.png');
  });

  it('无 sessionId 参数 → 即便 context 是远程会话也原样(调用方未声明会话归属)', () => {
    getSessionDeviceId.mockReturnValue('dev-1');
    const { result } = renderHook(() => useRemoteMediaUrl('xdt-image://s/a.png', undefined), {
      wrapper: Provider,
    });
    expect(result.current).toBe('xdt-image://s/a.png');
  });

  it('provider 之外(聊天流外复用)→ 不查 store,原样', () => {
    const { result } = renderHook(() => useRemoteMediaUrl('xdt-image://s/a.png', 'sess-1'));
    expect(result.current).toBe('xdt-image://s/a.png');
    expect(getSessionDeviceId).not.toHaveBeenCalled();
  });

  it('远程会话但非媒体 URL(http)→ 原样', () => {
    getSessionDeviceId.mockReturnValue('dev-1');
    const { result } = renderHook(() => useRemoteMediaUrl('https://x/y.png', 'sess-1'), {
      wrapper: Provider,
    });
    expect(result.current).toBe('https://x/y.png');
  });

  it('ssh 会话:workdir 内 xdt-file path URL → 改写;cache-id xdt-image → 原样(占位语义)', () => {
    getSessionDeviceId.mockReturnValue(undefined);
    const fileUrl = 'xdt-file://local/?path=%2Fremote%2Fwd%2Fout%2Fa.bin';
    const { result: fileRes } = renderHook(() => useRemoteMediaUrl(fileUrl, 'sess-1'), {
      wrapper: SshProvider,
    });
    expect(fileRes.current.startsWith('cindy-remote-media://')).toBe(true);

    const { result: imgRes } = renderHook(
      () => useRemoteMediaUrl('xdt-image://s/a.png', 'sess-1'),
      { wrapper: SshProvider },
    );
    expect(imgRes.current).toBe('xdt-image://s/a.png');
  });

  it('origin-injection race:首渲 deviceId 未就位(原样)→ store 补上 deviceId 后重算改写', () => {
    getSessionDeviceId.mockReturnValue(undefined);
    const { result } = renderHook(() => useRemoteMediaUrl('xdt-image://s/a.png', 'sess-1'), {
      wrapper: Provider,
    });
    expect(result.current).toBe('xdt-image://s/a.png');

    act(() => {
      getSessionDeviceId.mockReturnValue('dev-1');
      storeListener?.();
    });
    expect(result.current.startsWith('cindy-remote-media://')).toBe(true);
  });
});
