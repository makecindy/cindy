import { expect, it, vi } from 'vitest';

import type { ControlCommit } from '../controlCommitCore.js';
import { createDesktopSettingsObservationSource, type DesktopObservedCommits } from '../settingsObservationSourceCore.js';

function fakeSource() {
  let live = true;
  const commit = { observer: 'synthetic-observer', seq: 0, version: 'v', counts: {} } as ControlCommit;
  const source: DesktopObservedCommits & { retire(): void } = {
    latest: () => live ? commit : undefined,
    attest: async () => undefined,
    subscribe: () => () => {},
    dispose: vi.fn(),
    retire() { live = false; },
  };
  return source;
}

it('never observes unless explicitly enabled', () => {
  const observe = vi.fn(fakeSource);
  expect(createDesktopSettingsObservationSource({ profile: () => '/profile', observe }).commits()).toBeNull();
  expect(createDesktopSettingsObservationSource({ enabled: false, profile: () => '/profile', observe }).commits()).toBeNull();
  expect(observe).not.toHaveBeenCalled();
});

it('reuses one live observer per profile and replaces it after profile change, retirement or disposal', () => {
  const made: ReturnType<typeof fakeSource>[] = [];
  let profile: string | null = '/a';
  const source = createDesktopSettingsObservationSource({
    enabled: true, profile: () => profile, observe: vi.fn(() => { const next = fakeSource(); made.push(next); return next; }),
  });
  const first = source.commits();
  expect(source.commits()).toBe(first);
  expect(made).toHaveLength(1);

  profile = '/b';
  const second = source.commits();
  expect(second).not.toBe(first);
  expect(made[0]!.dispose).toHaveBeenCalledTimes(1);

  made[1]!.retire();
  const third = source.commits();
  expect(third).not.toBe(second);
  expect(made[1]!.dispose).toHaveBeenCalledTimes(1);

  profile = null;
  expect(source.commits()).toBeNull();
  expect(made[2]!.dispose).toHaveBeenCalledTimes(1);

  profile = '/a';
  source.commits();
  source.dispose();
  expect(made[3]!.dispose).toHaveBeenCalledTimes(1);
  expect(source.commits()).toBeNull();
  expect(made).toHaveLength(4);
});

it('propagates an observer that cannot open and keeps nothing cached', () => {
  const observe = vi.fn((): DesktopObservedCommits => { throw new Error('Desktop settings owner unavailable'); });
  const source = createDesktopSettingsObservationSource({ enabled: true, profile: () => '/a', observe });
  expect(() => source.commits()).toThrow(/owner unavailable/);
  expect(() => source.commits()).toThrow(/owner unavailable/);
  expect(observe).toHaveBeenCalledTimes(2);
});
