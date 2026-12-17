import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const bridge = vi.hoisted(() => ({
  platform: { OS: 'android' },
  lookup: vi.fn(),
  boost: vi.fn(),
}));

vi.mock('react-native', () => ({ Platform: bridge.platform }));

import { createAndroidFrameRateBridge } from '@/platform/androidFrameRate';

describe('boostAndroidWindowFrameRate', () => {
  let boostAndroidWindowFrameRate: () => void;

  beforeEach(() => {
    boostAndroidWindowFrameRate = createAndroidFrameRateBridge(bridge.lookup);
    bridge.platform.OS = 'android';
    bridge.boost.mockReset();
    bridge.lookup.mockReset().mockReturnValue({ boostWindowFrameRate: bridge.boost });
    vi.stubGlobal('requestAnimationFrame', undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('requests a boost immediately without a frame scheduler', () => {
    boostAndroidWindowFrameRate();
    expect(bridge.lookup).toHaveBeenCalledWith('CindyWindowLayout');
    expect(bridge.boost).toHaveBeenCalledTimes(1);
  });

  it('coalesces requests until the next frame while native retries run', () => {
    const schedule = vi.fn((_callback: FrameRequestCallback) => 1);
    vi.stubGlobal('requestAnimationFrame', schedule);
    boostAndroidWindowFrameRate();
    boostAndroidWindowFrameRate();
    expect(bridge.boost).toHaveBeenCalledTimes(1);
    expect(schedule).toHaveBeenCalledTimes(1);
    schedule.mock.calls[0]![0](0);
    expect(bridge.boost).toHaveBeenCalledTimes(1);
    boostAndroidWindowFrameRate();
    expect(bridge.boost).toHaveBeenCalledTimes(2);
  });

  it.each([null, {}])('supports older binaries with module %j', (native) => {
    bridge.lookup.mockReturnValue(native);
    expect(boostAndroidWindowFrameRate).not.toThrow();
    expect(bridge.boost).not.toHaveBeenCalled();
  });

  it.each(['ios', 'web'])('skips native lookup on %s', (os) => {
    bridge.platform.OS = os;
    boostAndroidWindowFrameRate();
    expect(bridge.lookup).not.toHaveBeenCalled();
  });

  it('contains lookup and native failures', () => {
    bridge.lookup.mockImplementationOnce(() => { throw new Error('unavailable'); });
    bridge.boost.mockImplementationOnce(() => { throw new Error('detached'); });
    expect(boostAndroidWindowFrameRate).not.toThrow();
    expect(boostAndroidWindowFrameRate).not.toThrow();
    expect(bridge.boost).toHaveBeenCalledTimes(1);
  });
});
