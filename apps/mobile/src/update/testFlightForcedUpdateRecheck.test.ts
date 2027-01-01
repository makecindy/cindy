import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  __testing,
  clearForcedUpdate,
  enterForcedUpdate,
  getForcedUpdateRevision,
  getForcedUpdateTarget,
} from './forcedUpdateStore';
import { createTestFlightForcedRechecker } from './testFlightForcedUpdateRecheck';
import { DEDICATED_TESTFLIGHT_VERSION } from './testFlightUpdate';

const heldTarget = {
  version: DEDICATED_TESTFLIGHT_VERSION,
  runtimeVersion: 'new-runtime',
  installUrl: 'itms-beta://',
  itmsUrl: '',
  source: 'testflight' as const,
  buildNumber: '120',
};

const release = {
  tfVersion: DEDICATED_TESTFLIGHT_VERSION,
  buildNumber: '120',
  minBuildNumber: '110',
  runtimeVersion: 'new-runtime',
};

function setup(fetchLatest: () => Promise<unknown>, installedBuild = '100') {
  let clock = 0;
  enterForcedUpdate(heldTarget);
  const rechecker = createTestFlightForcedRechecker({
    fetchLatest,
    getCurrentVersion: () => DEDICATED_TESTFLIGHT_VERSION,
    getCurrentBuildNumber: () => installedBuild,
    getCurrentRuntimeVersion: () => 'old-runtime',
    getLocale: () => 'zh-CN',
    onCleared: clearForcedUpdate,
    onStillForced: enterForcedUpdate,
    getRevision: getForcedUpdateRevision,
    getHeldTarget: getForcedUpdateTarget,
    now: () => clock,
    isCurrent: () => true,
    getAppState: () => 'active',
  });
  return {
    rechecker,
    advance: (ms: number) => { clock += ms; },
  };
}

afterEach(() => __testing.reset());

describe('createTestFlightForcedRechecker', () => {
  it('clears the gate on resume when the same build withdraws the minimum', async () => {
    const fetchLatest = vi.fn(async () => ({ ...release, minBuildNumber: undefined }));
    const { rechecker, advance } = setup(fetchLatest);
    advance(29_999);
    expect(rechecker.handleTick()).toBeNull();
    expect(fetchLatest).not.toHaveBeenCalled();

    advance(1);
    rechecker.handleAppStateChange('background');
    await rechecker.handleAppStateChange('active');

    expect(fetchLatest).toHaveBeenCalledOnce();
    expect(getForcedUpdateTarget()).toBeNull();
  });

  it('clears the gate when a newer release lowers the minimum to the installed build', async () => {
    const { rechecker, advance } = setup(async () => ({
      ...release,
      buildNumber: '121',
      minBuildNumber: '100',
    }));
    advance(30_000);
    await rechecker.handleTick();
    expect(getForcedUpdateTarget()).toBeNull();
  });

  it('clears the gate when the release manifest is removed (404)', async () => {
    const { rechecker, advance } = setup(async () => null);
    advance(30_000);
    await rechecker.handleTick();
    expect(getForcedUpdateTarget()).toBeNull();
  });

  it.each([
    { ...release, buildNumber: '99', minBuildNumber: undefined },
    { ...release, buildNumber: '119', minBuildNumber: undefined },
    { ...release, buildNumber: '119' },
    { ...release, tfVersion: '1.0.0' },
    { ...release, minBuildNumber: 'bad' },
    { ...release, minBuildNumber: '121' },
  ])('preserves the gate for an older or invalid manifest (%j)', async (latest) => {
    const { rechecker, advance } = setup(async () => latest);
    advance(30_000);
    await rechecker.handleTick();
    expect(getForcedUpdateTarget()).toEqual(heldTarget);
  });

  it('preserves the gate when the installed build cannot be determined', async () => {
    const { rechecker, advance } = setup(async () => release, '');
    advance(30_000);
    await rechecker.handleTick();
    expect(getForcedUpdateTarget()).toEqual(heldTarget);
  });

  it('preserves the gate when the request fails', async () => {
    const { rechecker, advance } = setup(async () => { throw new Error('network offline'); });
    advance(30_000);
    await rechecker.handleTick();
    expect(getForcedUpdateTarget()).toEqual(heldTarget);
  });

  it('updates the gate target when a newer build still requires an update', async () => {
    const { rechecker, advance } = setup(async () => ({ ...release, buildNumber: '121' }));
    advance(30_000);
    await rechecker.handleTick();
    expect(getForcedUpdateTarget()).toMatchObject({ source: 'testflight', buildNumber: '121' });
  });

  it('does not clear a newer gate when an older request finishes', async () => {
    const deferred = Promise.withResolvers<unknown>();
    const { rechecker, advance } = setup(() => deferred.promise);
    advance(30_000);
    const pending = rechecker.handleTick();
    expect(pending).not.toBeNull();
    enterForcedUpdate({ ...heldTarget, buildNumber: '121' });
    deferred.resolve(null);
    await pending;
    expect(getForcedUpdateTarget()).toMatchObject({ source: 'testflight', buildNumber: '121' });
  });
});
