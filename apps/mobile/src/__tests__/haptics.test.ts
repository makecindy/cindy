// Unit: unsupported/older builds and native failures must not break the user's action.
// Covers the optional haptics bridge, legacy-binary fallback when supportedKinds is absent
// (cold-update compatibility in mobile-development.md), and direct dispatch on new builds.
// Minimal failure: passing 'success' to an older native binary without supportedKinds would
// be rejected silently unless resolved to 'commit'.
import { beforeEach, expect, it, vi } from 'vitest';
const bridge = vi.hoisted(() => ({
  missing: false,
  supportedKinds: undefined as readonly string[] | undefined,
  play: vi.fn(),
}));
vi.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: () =>
    bridge.missing
      ? null
      : {
          ...(bridge.supportedKinds ? { supportedKinds: bridge.supportedKinds } : {}),
          play: bridge.play,
        },
}));
import { playHaptic } from '@/platform/haptics';

beforeEach(() => {
  bridge.missing = false;
  bridge.supportedKinds = undefined;
  bridge.play.mockReset().mockResolvedValue(true);
});
it('keeps older native builds and web silent', () => {
  bridge.missing = true;
  expect(() => playHaptic('commit')).not.toThrow();
  expect(() => playHaptic('success')).not.toThrow();
  expect(bridge.play).not.toHaveBeenCalled();
});
it('passes legacy kinds and falls back extended kinds to commit on older binaries', () => {
  playHaptic('selection');
  playHaptic('commit');
  playHaptic('read');
  playHaptic('archive');
  playHaptic('success');
  expect(bridge.play.mock.calls).toEqual([
    ['selection'],
    ['commit'],
    ['commit'],
    ['commit'],
    ['commit'],
  ]);
});
it('dispatches declared extended kinds directly on updated native binaries', () => {
  bridge.supportedKinds = ['selection', 'commit', 'read', 'archive', 'success'];
  playHaptic('read');
  playHaptic('archive');
  playHaptic('success');
  expect(bridge.play.mock.calls).toEqual([['read'], ['archive'], ['success']]);
});
it('falls back only undeclared kinds when a binary advertises a partial capability list', () => {
  bridge.supportedKinds = ['selection', 'commit', 'success'];
  playHaptic('success');
  playHaptic('archive');
  expect(bridge.play.mock.calls).toEqual([['success'], ['commit']]);
});
it('does not retry or substitute a vibration when the native gate declines', async () => {
  bridge.supportedKinds = ['selection', 'commit', 'read', 'archive', 'success'];
  bridge.play.mockResolvedValue(false);
  playHaptic('success');
  await Promise.resolve();
  expect(bridge.play).toHaveBeenCalledTimes(1);
});
it('contains synchronous and asynchronous native failures', async () => {
  bridge.play.mockImplementationOnce(() => { throw new Error('bridge unavailable'); });
  expect(() => playHaptic('selection')).not.toThrow();
  bridge.play.mockRejectedValueOnce(new Error('hardware unavailable'));
  playHaptic('commit');
  await Promise.resolve();
  expect(bridge.play).toHaveBeenCalledTimes(2);
});
