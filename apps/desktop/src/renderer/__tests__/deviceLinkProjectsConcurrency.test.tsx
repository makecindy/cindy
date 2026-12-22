// @vitest-environment jsdom

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import React from 'react';

import type { ExistingRemoteProject } from '@/components/new-chat/remoteExistingProjects';

const loadMock = vi.fn<(deviceId: string) => Promise<ExistingRemoteProject[]>>();
const removeMock = vi.fn<(deviceId: string, path: string) => Promise<void>>();

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const row = (path: string): ExistingRemoteProject => ({
  path,
  name: path.split('/').pop() ?? path,
});

interface Harness {
  projects: { path: string; deviceId: string }[];
  loading: boolean;
  status: 'idle' | 'loading' | 'ready' | 'error';
  error: string | null;
  retry: () => void;
  remove: (path: string, deviceId: string) => Promise<void>;
  frames: { path: string; deviceId: string }[][];
}

function mountHook() {
  const seen: Harness = {
    projects: [],
    loading: false,
    status: 'idle',
    error: null,
    retry: () => {},
    remove: async () => {},
    frames: [],
  };
  let setDevice!: (id: string) => void;
  let setEnabled!: (v: boolean) => void;

  function Probe({ initialDevice }: { initialDevice: string }) {
    const [deviceId, setDeviceId] = React.useState(initialDevice);
    const [enabled, setEnabledState] = React.useState(true);
    setDevice = setDeviceId;
    setEnabled = setEnabledState;
    const { useDeviceLinkProjects } = hookModule;
    const { projects, loading, status, error, retry, removeProject } = useDeviceLinkProjects(
      deviceId,
      'Peer',
      enabled,
    );
    seen.projects = projects.map((p) => ({
      path: p.path,
      deviceId: p.remoteDevice?.deviceId ?? '',
    }));
    seen.frames.push(seen.projects);
    seen.loading = loading;
    seen.status = status;
    seen.error = error;
    seen.retry = retry;
    seen.remove = (path, dId) =>
      removeProject({ path, name: path, remoteDevice: { deviceId: dId, deviceName: 'Peer' } });
    return null;
  }

  const { unmount } = render(<Probe initialDevice="dev-a" />);
  return {
    seen,
    unmount,
    setDevice: (id: string) => setDevice(id),
    setEnabled: (v: boolean) => setEnabled(v),
  };
}

let hookModule: typeof import('@/hooks/useDeviceLinkProjects');

beforeEach(async () => {
  vi.resetModules();
  loadMock.mockReset();
  removeMock.mockReset();
  Object.assign(window, { electronAPI: { deviceLink: {
    invoke: async (id: string, channel: string, args: { path: string }[]) => {
      if (channel === 'local-db:recent-workdirs:remove') return removeMock(id, args[0].path);
      return (await loadMock(id)).map(project => ({ ...project, lastUsedAt: '2026-01-01' }));
    },
  } } });
  hookModule = await import('@/hooks/useDeviceLinkProjects');
});

describe('useDeviceLinkProjects 取数 / 删除并发', () => {
  it('连接恢复后重新读取，断线期间不发起注定失败的读取', async () => {
    const { remoteProjectsStore: store } = await import('@/features/device-link/remoteProjectsStore');
    store.setDeviceSessions('dev-a', 'Peer', []);
    loadMock.mockResolvedValueOnce([row('/a/project')]);
    const { seen, unmount } = mountHook();
    await act(async () => {});
    expect(seen.projects).toHaveLength(1);
    await act(async () => store.markDeviceDisconnected('dev-a'));
    expect(loadMock).toHaveBeenCalledTimes(1);
    loadMock.mockResolvedValueOnce([row('/a/reconnected')]);
    await act(async () => store.setDeviceSessions('dev-a', 'Peer', []));
    expect(loadMock).toHaveBeenCalledTimes(2);
    expect(seen.status).toBe('ready');
    expect(seen.projects.map(p => p.path)).toEqual(['/a/reconnected']);
    unmount();
  });

  it('新草稿第一帧复用同设备项目，后台失败保留列表，切换设备只展示目标的项目', async () => {
    loadMock.mockResolvedValueOnce([row('/a/project')]);
    const first = mountHook();
    await act(async () => {});
    first.unmount();

    const refresh = deferred<ExistingRemoteProject[]>();
    loadMock.mockReturnValueOnce(refresh.promise);
    const second = mountHook();
    expect(second.seen.frames[0]).toEqual([{ path: '/a/project', deviceId: 'dev-a' }]);
    expect(second.seen.status).toBe('ready');
    await act(async () => refresh.reject(new Error('DEVICE_LINK_TIMEOUT')));
    expect(second.seen.status).toBe('error');
    expect(second.seen.projects).toHaveLength(1);
    loadMock.mockResolvedValueOnce([row('/b/project')]);
    await act(async () => second.setDevice('dev-b'));
    expect(second.seen.projects).toEqual([{ path: '/b/project', deviceId: 'dev-b' }]);
  });

  it('删除失败的兜底回读不得作废「新设备」的取数(否则 picker 永久 loading 且列表为空)', async () => {
    const aLoad = deferred<ExistingRemoteProject[]>();
    loadMock.mockImplementationOnce(() => aLoad.promise);
    const { seen, setDevice } = mountHook();
    await act(async () => {
      aLoad.resolve([row('/a/one'), row('/a/two')]);
    });
    expect(seen.projects.map((p) => p.path)).toEqual(['/a/one', '/a/two']);

    const removeCall = deferred<void>();
    removeMock.mockImplementationOnce(() => removeCall.promise);
    const aReadback = deferred<ExistingRemoteProject[]>();
    const bLoad = deferred<ExistingRemoteProject[]>();
    loadMock
      .mockImplementationOnce(() => bLoad.promise)
      .mockImplementationOnce(() => aReadback.promise);

    let removePromise!: Promise<void>;
    act(() => {
      removePromise = seen.remove('/a/one', 'dev-a');
    });
    expect(seen.projects.map((p) => p.path)).toEqual(['/a/two']);

    await act(async () => {
      setDevice('dev-b');
    });
    expect(seen.loading).toBe(true);

    await act(async () => {
      removeCall.reject(new Error('CHANNEL_NOT_ALLOWED'));
      await Promise.resolve();
    });

    await act(async () => {
      bLoad.resolve([row('/b/only')]);
    });
    await act(async () => {
      aReadback.reject(new Error('offline'));
      await removePromise.catch(() => undefined);
    });

    expect(seen.loading).toBe(false);
    expect(seen.projects).toEqual([{ path: '/b/only', deviceId: 'dev-b' }]);
  });

  it('取数在某次乐观删除进行中返回时,不把已被删掉的行贴回来', async () => {
    const first = deferred<ExistingRemoteProject[]>();
    loadMock.mockImplementationOnce(() => first.promise);
    const { seen, setEnabled } = mountHook();
    await act(async () => {
      first.resolve([row('/a/one'), row('/a/two')]);
    });
    expect(seen.projects.map((p) => p.path)).toEqual(['/a/one', '/a/two']);

    const removeCall = deferred<void>();
    removeMock.mockImplementationOnce(() => removeCall.promise);
    let removePromise!: Promise<void>;
    act(() => {
      removePromise = seen.remove('/a/one', 'dev-a');
    });
    expect(seen.projects.map((p) => p.path)).toEqual(['/a/two']);

    const reload = deferred<ExistingRemoteProject[]>();
    loadMock.mockImplementationOnce(() => reload.promise);
    await act(async () => {
      setEnabled(false);
    });
    await act(async () => {
      setEnabled(true);
    });
    await act(async () => {
      reload.resolve([row('/a/one'), row('/a/two')]);
    });

    expect(seen.projects.map((p) => p.path)).toEqual(['/a/two']);

    await act(async () => {
      removeCall.resolve();
      await removePromise;
    });
    const after = deferred<ExistingRemoteProject[]>();
    loadMock.mockImplementationOnce(() => after.promise);
    await act(async () => {
      setEnabled(false);
    });
    await act(async () => {
      setEnabled(true);
    });
    await act(async () => {
      after.resolve([row('/a/two')]);
    });
    expect(seen.projects.map((p) => p.path)).toEqual(['/a/two']);
  });

  it('切设备的任何一帧都不会把上一台的路径标成新设备的(结构性,不靠 effect 先后顺序)', async () => {
    const aLoad = deferred<ExistingRemoteProject[]>();
    loadMock.mockImplementationOnce(() => aLoad.promise);
    const { seen, setDevice } = mountHook();
    await act(async () => {
      aLoad.resolve([row('/a/one'), row('/a/two')]);
    });
    expect(seen.projects).toEqual([
      { path: '/a/one', deviceId: 'dev-a' },
      { path: '/a/two', deviceId: 'dev-a' },
    ]);

    const bLoad = deferred<ExistingRemoteProject[]>();
    loadMock.mockImplementationOnce(() => bLoad.promise);
    const framesBefore = seen.frames.length;
    await act(async () => {
      setDevice('dev-b');
    });

    const framesAfter = seen.frames.slice(framesBefore);
    expect(framesAfter.length).toBeGreaterThan(0);
    for (const frame of framesAfter) {
      for (const opt of frame) {
        if (opt.deviceId === 'dev-b') expect(opt.path.startsWith('/a/')).toBe(false);
      }
    }
    expect(seen.projects).toEqual([]);
    expect(seen.loading).toBe(true);

    await act(async () => {
      bLoad.resolve([row('/b/only')]);
    });
    expect(seen.projects).toEqual([{ path: '/b/only', deviceId: 'dev-b' }]);
    expect(seen.loading).toBe(false);
  });

  it('同设备三个删除全部失败、回读交错完成时,所有项目都要回到列表(不互相抹掉)', async () => {
    const first = deferred<ExistingRemoteProject[]>();
    loadMock.mockImplementationOnce(() => first.promise);
    const { seen } = mountHook();
    await act(async () => {
      first.resolve([row('/a/one'), row('/a/two'), row('/a/three')]);
    });
    expect(seen.projects.map((p) => p.path)).toEqual(['/a/one', '/a/two', '/a/three']);

    const del1 = deferred<void>();
    const del2 = deferred<void>();
    const del3 = deferred<void>();
    removeMock
      .mockImplementationOnce(() => del1.promise)
      .mockImplementationOnce(() => del2.promise)
      .mockImplementationOnce(() => del3.promise);
    const rb1 = deferred<ExistingRemoteProject[]>();
    const rb2 = deferred<ExistingRemoteProject[]>();
    const rb3 = deferred<ExistingRemoteProject[]>();
    loadMock
      .mockImplementationOnce(() => rb1.promise)
      .mockImplementationOnce(() => rb2.promise)
      .mockImplementationOnce(() => rb3.promise);

    const promises: Promise<void>[] = [];
    act(() => {
      promises.push(seen.remove('/a/one', 'dev-a'));
      promises.push(seen.remove('/a/two', 'dev-a'));
      promises.push(seen.remove('/a/three', 'dev-a'));
    });
    expect(seen.projects.map((p) => p.path)).toEqual([]);

    await act(async () => {
      del1.reject(new Error('CHANNEL_NOT_ALLOWED'));
      del2.reject(new Error('CHANNEL_NOT_ALLOWED'));
      del3.reject(new Error('CHANNEL_NOT_ALLOWED'));
      await Promise.resolve();
    });

    const truth = [row('/a/one'), row('/a/two'), row('/a/three')];
    await act(async () => {
      rb1.resolve(truth);
    });
    await act(async () => {
      rb3.resolve(truth);
    });
    await act(async () => {
      rb2.resolve(truth);
      await Promise.all(promises.map((pr) => pr.catch(() => undefined)));
    });

    expect(seen.projects.map((p) => p.path).sort()).toEqual(['/a/one', '/a/three', '/a/two']);
  });

  it('回读之间又发起新删除(pending 集合增长)时仍逐步收敛,不会永久丢项目', async () => {
    const first = deferred<ExistingRemoteProject[]>();
    loadMock.mockImplementationOnce(() => first.promise);
    const { seen } = mountHook();
    await act(async () => {
      first.resolve([row('/a/one'), row('/a/two'), row('/a/three')]);
    });

    const del1 = deferred<void>();
    const rb1 = deferred<ExistingRemoteProject[]>();
    removeMock.mockImplementationOnce(() => del1.promise);
    loadMock.mockImplementationOnce(() => rb1.promise);
    const pending: Promise<void>[] = [];
    act(() => {
      pending.push(seen.remove('/a/one', 'dev-a'));
    });
    await act(async () => {
      del1.reject(new Error('CHANNEL_NOT_ALLOWED'));
      await Promise.resolve();
    });

    const del2 = deferred<void>();
    const del3 = deferred<void>();
    const rb2 = deferred<ExistingRemoteProject[]>();
    const rb3 = deferred<ExistingRemoteProject[]>();
    removeMock
      .mockImplementationOnce(() => del2.promise)
      .mockImplementationOnce(() => del3.promise);
    loadMock.mockImplementationOnce(() => rb2.promise).mockImplementationOnce(() => rb3.promise);
    act(() => {
      pending.push(seen.remove('/a/two', 'dev-a'));
      pending.push(seen.remove('/a/three', 'dev-a'));
    });

    const truth = [row('/a/one'), row('/a/two'), row('/a/three')];
    await act(async () => {
      rb1.resolve(truth);
    });
    expect(seen.projects.map((p) => p.path)).toEqual(['/a/one']);

    await act(async () => {
      del2.reject(new Error('CHANNEL_NOT_ALLOWED'));
      del3.reject(new Error('CHANNEL_NOT_ALLOWED'));
      await Promise.resolve();
    });
    await act(async () => {
      rb2.resolve(truth);
    });
    expect(seen.projects.map((p) => p.path).sort()).toEqual(['/a/one', '/a/two']);
    await act(async () => {
      rb3.resolve(truth);
      await Promise.all(pending.map((pr) => pr.catch(() => undefined)));
    });
    expect(seen.projects.map((p) => p.path).sort()).toEqual(['/a/one', '/a/three', '/a/two']);
  });

  it('已在对端删除成功的项目,不会被更旧的失败回读快照复活', async () => {
    const first = deferred<ExistingRemoteProject[]>();
    loadMock.mockImplementationOnce(() => first.promise);
    const { seen } = mountHook();
    await act(async () => {
      first.resolve([row('/a/keep'), row('/a/gone'), row('/a/fails')]);
    });

    const delGone = deferred<void>();
    const delFails = deferred<void>();
    removeMock
      .mockImplementationOnce(() => delGone.promise)
      .mockImplementationOnce(() => delFails.promise);
    const readback = deferred<ExistingRemoteProject[]>();
    loadMock.mockImplementationOnce(() => readback.promise);

    const pending: Promise<void>[] = [];
    act(() => {
      pending.push(seen.remove('/a/gone', 'dev-a'));
      pending.push(seen.remove('/a/fails', 'dev-a'));
    });
    expect(seen.projects.map((p) => p.path)).toEqual(['/a/keep']);

    await act(async () => {
      delFails.reject(new Error('CHANNEL_NOT_ALLOWED'));
      await Promise.resolve();
    });
    await act(async () => {
      delGone.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      readback.resolve([row('/a/keep'), row('/a/gone'), row('/a/fails')]);
      await Promise.all(pending.map((pr) => pr.catch(() => undefined)));
    });

    expect(seen.projects.map((p) => p.path).sort()).toEqual(['/a/fails', '/a/keep']);
  });

  it('墓碑在更新的快照落库后退休,不会永久隐藏对端重新出现的同名项目', async () => {
    const first = deferred<ExistingRemoteProject[]>();
    loadMock.mockImplementationOnce(() => first.promise);
    const { seen, setEnabled } = mountHook();
    await act(async () => {
      first.resolve([row('/a/one'), row('/a/two')]);
    });

    const del = deferred<void>();
    removeMock.mockImplementationOnce(() => del.promise);
    let removal!: Promise<void>;
    act(() => {
      removal = seen.remove('/a/one', 'dev-a');
    });
    await act(async () => {
      del.resolve();
      await removal;
    });
    expect(seen.projects.map((p) => p.path)).toEqual(['/a/two']);

    const reload = deferred<ExistingRemoteProject[]>();
    loadMock.mockImplementationOnce(() => reload.promise);
    await act(async () => {
      setEnabled(false);
    });
    await act(async () => {
      setEnabled(true);
    });
    await act(async () => {
      reload.resolve([row('/a/one'), row('/a/two')]);
    });
    expect(seen.projects.map((p) => p.path).sort()).toEqual(['/a/one', '/a/two']);
  });

  it('删除失败的回读晚于更新的取数返回时被丢弃,不抹掉期间对端新增的项目', async () => {
    const first = deferred<ExistingRemoteProject[]>();
    loadMock.mockImplementationOnce(() => first.promise);
    const { seen, setEnabled } = mountHook();
    await act(async () => {
      first.resolve([row('/a/one'), row('/a/two')]);
    });
    expect(seen.projects.map((p) => p.path)).toEqual(['/a/one', '/a/two']);

    const removeCall = deferred<void>();
    removeMock.mockImplementationOnce(() => removeCall.promise);
    const readback = deferred<ExistingRemoteProject[]>();
    loadMock.mockImplementationOnce(() => readback.promise);
    let removal!: Promise<void>;
    act(() => {
      removal = seen.remove('/a/one', 'dev-a');
    });
    await act(async () => {
      removeCall.reject(new Error('CHANNEL_NOT_ALLOWED'));
    });

    const reopen = deferred<ExistingRemoteProject[]>();
    loadMock.mockImplementationOnce(() => reopen.promise);
    await act(async () => {
      setEnabled(false);
    });
    await act(async () => {
      setEnabled(true);
    });
    await act(async () => {
      reopen.resolve([row('/a/one'), row('/a/two'), row('/a/three')]);
    });
    expect(seen.projects.map((p) => p.path).sort()).toEqual(['/a/three', '/a/two']);

    await act(async () => {
      readback.resolve([row('/a/one'), row('/a/two')]);
      await removal;
    });

    expect(seen.projects.map((p) => p.path).sort()).toEqual(['/a/one', '/a/three', '/a/two']);
  });

  it('回读被丢弃时仍按行恢复,并发失败删除依旧全部收敛', async () => {
    const first = deferred<ExistingRemoteProject[]>();
    loadMock.mockImplementationOnce(() => first.promise);
    const { seen, setEnabled } = mountHook();
    await act(async () => {
      first.resolve([row('/a/one'), row('/a/two'), row('/a/three')]);
    });

    const del1 = deferred<void>();
    const del2 = deferred<void>();
    removeMock
      .mockImplementationOnce(() => del1.promise)
      .mockImplementationOnce(() => del2.promise);
    const rb1 = deferred<ExistingRemoteProject[]>();
    const rb2 = deferred<ExistingRemoteProject[]>();
    loadMock.mockImplementationOnce(() => rb1.promise).mockImplementationOnce(() => rb2.promise);
    let r1!: Promise<void>;
    let r2!: Promise<void>;
    act(() => {
      r1 = seen.remove('/a/one', 'dev-a');
    });
    act(() => {
      r2 = seen.remove('/a/two', 'dev-a');
    });
    await act(async () => {
      del1.reject(new Error('boom'));
      del2.reject(new Error('boom'));
    });

    await act(async () => {
      rb2.resolve([row('/a/one'), row('/a/two'), row('/a/three')]);
      await r2;
    });
    await act(async () => {
      rb1.resolve([row('/a/one'), row('/a/two'), row('/a/three')]);
      await r1;
    });

    expect(seen.projects.map((p) => p.path).sort()).toEqual(['/a/one', '/a/three', '/a/two']);
    void setEnabled;
  });

  it('取数瞬时失败时保留上一次已应用的快照,不提交权威空列表', async () => {
    const first = deferred<ExistingRemoteProject[]>();
    loadMock.mockImplementationOnce(() => first.promise);
    const { seen, setEnabled } = mountHook();
    await act(async () => {
      first.resolve([row('/a/one'), row('/a/two')]);
    });

    const removeCall = deferred<void>();
    removeMock.mockImplementationOnce(() => removeCall.promise);
    const readback = deferred<ExistingRemoteProject[]>();
    loadMock.mockImplementationOnce(() => readback.promise);
    let removal!: Promise<void>;
    act(() => {
      removal = seen.remove('/a/one', 'dev-a');
    });
    await act(async () => {
      removeCall.reject(new Error('CHANNEL_NOT_ALLOWED'));
    });

    const reopen = deferred<ExistingRemoteProject[]>();
    loadMock.mockImplementationOnce(() => reopen.promise);
    await act(async () => {
      setEnabled(false);
    });
    await act(async () => {
      setEnabled(true);
    });

    await act(async () => {
      readback.resolve([row('/a/one'), row('/a/two')]);
      await removal;
    });
    expect(seen.projects.map((p) => p.path).sort()).toEqual(['/a/one', '/a/two']);

    await act(async () => {
      reopen.reject(new Error('DEVICE_LINK_TIMEOUT'));
    });

    expect(seen.projects.map((p) => p.path).sort()).toEqual(['/a/one', '/a/two']);
    expect(seen.loading).toBe(false);
  });

  it('更新快照已否证该项目时,过期回读不得把它恢复回列表', async () => {
    const first = deferred<ExistingRemoteProject[]>();
    loadMock.mockImplementationOnce(() => first.promise);
    const { seen, setEnabled } = mountHook();
    await act(async () => {
      first.resolve([row('/a/one'), row('/a/two')]);
    });

    const removeCall = deferred<void>();
    removeMock.mockImplementationOnce(() => removeCall.promise);
    const readback = deferred<ExistingRemoteProject[]>();
    loadMock.mockImplementationOnce(() => readback.promise);
    let removal!: Promise<void>;
    act(() => {
      removal = seen.remove('/a/one', 'dev-a');
    });
    await act(async () => {
      removeCall.reject(new Error('CHANNEL_NOT_ALLOWED'));
    });

    const reopen = deferred<ExistingRemoteProject[]>();
    loadMock.mockImplementationOnce(() => reopen.promise);
    await act(async () => {
      setEnabled(false);
    });
    await act(async () => {
      setEnabled(true);
    });
    await act(async () => {
      reopen.resolve([row('/a/two')]);
    });
    expect(seen.projects.map((p) => p.path)).toEqual(['/a/two']);

    await act(async () => {
      readback.resolve([row('/a/one'), row('/a/two')]);
      await removal;
    });

    expect(seen.projects.map((p) => p.path)).toEqual(['/a/two']);
  });

  it('首次取数失败进入错误态，不把未知结果伪装成权威空列表', async () => {
    const first = deferred<ExistingRemoteProject[]>();
    loadMock.mockImplementationOnce(() => first.promise);
    const { seen } = mountHook();
    await act(async () => {
      first.reject(new Error('DEVICE_OFFLINE'));
    });
    expect(seen.projects).toEqual([]);
    expect(seen.loading).toBe(false);
    expect(seen.status).toBe('error');
    expect(seen.error).toContain('DEVICE_OFFLINE');
  });

  it('错误态点击重试后立即回到 loading，成功空数组才进入权威空态', async () => {
    const first = deferred<ExistingRemoteProject[]>();
    const retryLoad = deferred<ExistingRemoteProject[]>();
    loadMock
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => retryLoad.promise);
    const { seen } = mountHook();

    await act(async () => {
      first.reject(new Error('DEVICE_LINK_TIMEOUT'));
    });
    expect(seen.status).toBe('error');

    act(() => {
      seen.retry();
    });
    expect(seen.status).toBe('loading');
    expect(seen.error).toBeNull();

    await act(async () => {
      retryLoad.resolve([]);
    });
    expect(seen.projects).toEqual([]);
    expect(seen.status).toBe('ready');
    expect(seen.loading).toBe(false);
  });
});
