// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { resolveSessionInterruptCandidate } from '../../sessionInterruptBannerModel';

const getSessionTurnActiveOn =
  vi.fn<(sessionId: string, deviceId: string | null) => Promise<boolean>>();
vi.mock('@/lib/makerTransport', () => ({
  getSessionTurnActiveOn: (sessionId: string, deviceId: string | null) =>
    getSessionTurnActiveOn(sessionId, deviceId),
}));

const { useSessionTurnActiveTruth } = await import('../useSessionTurnActiveTruth');

type Props = Parameters<typeof useSessionTurnActiveTruth>[0];

const interrupted = {
  id: 'rs',
  status: 'active',
  activeTurnStartedAt: 2_000,
  interruptedTurnStartedAt: 2_000,
  lastTurnEndedAt: 1_000,
};

const REMOTE: Props = {
  session: interrupted,
  deviceId: 'dev-1',
  online: true,
};

function bannerShown(truth: boolean | null): boolean {
  return resolveSessionInterruptCandidate({
    acked: false,
    remoteTurnActive: false,
    mainTurnActive: truth,
    session: interrupted,
  });
}

beforeEach(() => {
  getSessionTurnActiveOn.mockReset();
});
afterEach(cleanup);

it('被控端答在跑:不显示中断横幅', async () => {
  getSessionTurnActiveOn.mockResolvedValue(true);
  const { result } = renderHook(() => useSessionTurnActiveTruth(REMOTE));
  await waitFor(() => expect(result.current).toBe(true));
  expect(getSessionTurnActiveOn).toHaveBeenCalledWith('rs', 'dev-1');
  expect(bannerShown(result.current)).toBe(false);
});

it('被控端已标明本轮中断并确认空闲，显示横幅', async () => {
  getSessionTurnActiveOn.mockResolvedValue(false);
  const { result } = renderHook(() => useSessionTurnActiveTruth(REMOTE));
  await waitFor(() => expect(result.current).toBe(false));
  expect(bannerShown(result.current)).toBe(true);
});

it('隧道失败按未确认:不显示横幅;链路恢复在线后重查并显示', async () => {
  getSessionTurnActiveOn.mockRejectedValueOnce(new Error('[DEVICE_OFFLINE]'));
  const { result, rerender } = renderHook((props: Props) => useSessionTurnActiveTruth(props), {
    initialProps: REMOTE,
  });
  await waitFor(() => expect(getSessionTurnActiveOn).toHaveBeenCalledTimes(1));
  expect(result.current).toBeNull();
  expect(bannerShown(result.current)).toBe(false);

  rerender({ ...REMOTE, online: false });
  expect(getSessionTurnActiveOn).toHaveBeenCalledTimes(1);
  expect(result.current).toBeNull();

  getSessionTurnActiveOn.mockResolvedValueOnce(false);
  rerender(REMOTE);
  await waitFor(() => expect(result.current).toBe(false));
  expect(getSessionTurnActiveOn).toHaveBeenCalledTimes(2);
  expect(bannerShown(result.current)).toBe(true);
});

it('切会话时旧会话的真值不串到新会话', async () => {
  getSessionTurnActiveOn.mockResolvedValueOnce(true);
  const { result, rerender } = renderHook((props: Props) => useSessionTurnActiveTruth(props), {
    initialProps: REMOTE,
  });
  await waitFor(() => expect(result.current).toBe(true));

  let resolveNext!: (v: boolean) => void;
  getSessionTurnActiveOn.mockReturnValueOnce(
    new Promise((r) => {
      resolveNext = r;
    }),
  );
  rerender({ ...REMOTE, session: { ...interrupted, id: 'rs-2' } });
  expect(result.current).toBeNull();
  await act(async () => resolveNext(false));
  expect(result.current).toBe(false);
});

it('没有在飞候选时不查询', () => {
  const { result } = renderHook(() =>
    useSessionTurnActiveTruth({ ...REMOTE, session: { ...interrupted, activeTurnStartedAt: null } }),
  );
  expect(result.current).toBeNull();
  expect(getSessionTurnActiveOn).not.toHaveBeenCalled();
});

it('远端普通快照不发起中断探测，收到本轮中断标记才查询，收尾后立即失效', async () => {
  getSessionTurnActiveOn.mockResolvedValue(false);
  const initialProps: Props = {
    ...REMOTE,
    session: { ...interrupted, interruptedTurnStartedAt: null },
  };
  const { result, rerender } = renderHook((props: Props) => useSessionTurnActiveTruth(props), {
    initialProps,
  });
  expect(result.current).toBeNull();
  expect(getSessionTurnActiveOn).not.toHaveBeenCalled();
  await act(async () => rerender(REMOTE));
  expect(result.current).toBe(false);
  rerender({ ...REMOTE, session: { ...interrupted, lastTurnEndedAt: 2_000 } });
  expect(result.current).toBeNull();
  expect(getSessionTurnActiveOn).toHaveBeenCalledTimes(1);
});

it('同名会话切换执行设备或轮次时，第一帧也不能沿用上一轮的空闲答复', async () => {
  const seen: (boolean | null)[] = [];
  getSessionTurnActiveOn.mockResolvedValue(false);
  const { result, rerender } = renderHook((props: Props) => {
    const value = useSessionTurnActiveTruth(props);
    seen.push(value);
    return value;
  }, { initialProps: REMOTE });
  await waitFor(() => expect(result.current).toBe(false));
  for (const props of [
    { ...REMOTE, deviceId: 'dev-2' },
    { ...REMOTE, deviceId: 'dev-2', session: { ...interrupted, activeTurnStartedAt: 3_000, interruptedTurnStartedAt: 3_000 } },
  ]) {
    seen.length = 0;
    await act(async () => rerender(props));
    expect(seen[0]).toBeNull();
    expect(result.current).toBe(false);
  }
});

it('本机工作区仍会检查没有中断标记的运行轮次', async () => {
  getSessionTurnActiveOn.mockResolvedValue(true);
  const { result } = renderHook(() => useSessionTurnActiveTruth({
    ...REMOTE, deviceId: null, session: { ...interrupted, interruptedTurnStartedAt: null },
  }));
  await waitFor(() => expect(result.current).toBe(true));
  expect(getSessionTurnActiveOn).toHaveBeenCalledWith('rs', null);
});
