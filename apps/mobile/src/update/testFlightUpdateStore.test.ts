import { beforeEach, describe, expect, it, vi } from 'vitest';

const storage = vi.hoisted(() => new Map<string, string>());

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => storage.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => {
      storage.set(key, value);
    }),
  },
}));

import {
  DISMISSED_TESTFLIGHT_BUILD_KEY,
  isTestFlightBuildDismissed,
  readDismissedTestFlightBuild,
  writeDismissedTestFlightBuild,
} from './testFlightUpdateStorage';
import {
  formatTestFlightTargetVersion,
  hasAvailableTestFlightUpdate,
  shouldShowTestFlightDrawerCard,
  shouldShowTestFlightSettingsDot,
  TestFlightUpdateStore,
} from './testFlightUpdateStore';
import type { TestFlightUpdateEvaluation } from './testFlightUpdate';

describe('testFlightUpdateStorage', () => {
  beforeEach(() => {
    storage.clear();
  });

  it('persists dismissed build numbers monotonically without downgrading', async () => {
    expect(await readDismissedTestFlightBuild()).toBeNull();
    expect(await writeDismissedTestFlightBuild('2026120901')).toBe(true);
    expect(storage.get(DISMISSED_TESTFLIGHT_BUILD_KEY)).toBe('2026120901');
    expect(await readDismissedTestFlightBuild()).toBe('2026120901');

    expect(await writeDismissedTestFlightBuild('2026120801')).toBe(true);
    expect(await readDismissedTestFlightBuild()).toBe('2026120901');

    expect(await writeDismissedTestFlightBuild('2026121001')).toBe(true);
    expect(await readDismissedTestFlightBuild()).toBe('2026121001');

    expect(await writeDismissedTestFlightBuild('invalid')).toBe(false);
    expect(isTestFlightBuildDismissed('2026120901', '2026121001')).toBe(true);
    expect(isTestFlightBuildDismissed('2026121001', '2026121001')).toBe(true);
    expect(isTestFlightBuildDismissed('2026121101', '2026121001')).toBe(false);
  });
});

describe('TestFlightUpdateStore', () => {
  const recommendedEval = (buildNumber: string, nativeShellChanged = true): TestFlightUpdateEvaluation => ({
    needsUpdate: true,
    forced: false,
    tier: 'recommended',
    nativeShellChanged,
    target: {
      tfVersion: '0.999.0',
      buildNumber,
      formalVersion: '0.1.57',
      nativeShellChanged,
      testflightUrl: 'https://testflight.apple.com/join/Nt5eWFqx',
    },
  });

  it('shows drawer card for undismissed L2 updates, collapses to settings dot on dismiss, and restores on newer build', () => {
    const persisted: string[] = [];
    const store = new TestFlightUpdateStore({
      persistDismissed: async (build) => {
        persisted.push(build);
        return true;
      },
    });

    expect(hasAvailableTestFlightUpdate(store.getSnapshot())).toBe(false);
    expect(shouldShowTestFlightDrawerCard(store.getSnapshot())).toBe(false);
    expect(shouldShowTestFlightSettingsDot(store.getSnapshot())).toBe(false);

    store.applyEvaluation(recommendedEval('2026120901'), null);
    expect(hasAvailableTestFlightUpdate(store.getSnapshot())).toBe(true);
    expect(shouldShowTestFlightDrawerCard(store.getSnapshot())).toBe(true);
    expect(shouldShowTestFlightSettingsDot(store.getSnapshot())).toBe(false);

    store.dismiss();
    expect(persisted).toEqual(['2026120901']);
    expect(hasAvailableTestFlightUpdate(store.getSnapshot())).toBe(true);
    expect(shouldShowTestFlightDrawerCard(store.getSnapshot())).toBe(false);
    expect(shouldShowTestFlightSettingsDot(store.getSnapshot())).toBe(true);

    store.applyEvaluation(recommendedEval('2026121001'), '2026120901');
    expect(shouldShowTestFlightDrawerCard(store.getSnapshot())).toBe(true);
    expect(shouldShowTestFlightSettingsDot(store.getSnapshot())).toBe(false);
  });

  it('keeps drawer completely quiet for L1 silent updates while keeping About badge available', () => {
    const store = new TestFlightUpdateStore({ persistDismissed: async () => true });
    store.applyEvaluation({
      needsUpdate: true,
      forced: false,
      tier: 'silent',
      nativeShellChanged: false,
      target: {
        tfVersion: '0.999.0',
        buildNumber: '2026120901',
        formalVersion: '0.1.57',
        nativeShellChanged: false,
        testflightUrl: 'https://testflight.apple.com/join/Nt5eWFqx',
      },
    }, null);

    expect(hasAvailableTestFlightUpdate(store.getSnapshot())).toBe(true);
    expect(shouldShowTestFlightDrawerCard(store.getSnapshot())).toBe(false);
    expect(shouldShowTestFlightSettingsDot(store.getSnapshot())).toBe(false);
    expect(formatTestFlightTargetVersion(store.getSnapshot().available!)).toBe('0.1.57 (2026120901)');
  });
});
