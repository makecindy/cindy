import { beforeEach, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({
  os: 'android',
  module: null as null | { saveFileAs?: (...args: unknown[]) => Promise<'saved' | 'cancelled'> },
  throws: false,
}));

vi.mock('react-native', () => ({ Platform: { get OS() { return mock.os; } } }));
vi.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: () => {
    if (mock.throws) throw new Error('native module unavailable');
    return mock.module;
  },
}));

import { nativeFileSave, safeSaveFileName } from '@/session/nativeFileSave';

beforeEach(() => {
  mock.os = 'android';
  mock.module = { saveFileAs: vi.fn().mockResolvedValue('saved') };
  mock.throws = false;
});

it('wraps the Android Save As bridge when it is present', async () => {
  const save = nativeFileSave();
  expect(save).toBeDefined();
  await expect(save!('file:///cache/remote-media-share/save-1/report.pdf', 'report.pdf', 'application/pdf'))
    .resolves.toBe('saved');
  expect(mock.module!.saveFileAs).toHaveBeenCalledExactlyOnceWith(
    'file:///cache/remote-media-share/save-1/report.pdf',
    'report.pdf',
    'application/pdf',
  );
});

it.each([
  { name: 'older Android bundles without saveFileAs', os: 'android', module: { shareFiles: vi.fn() } },
  { name: 'iOS regardless of module methods', os: 'ios', module: { saveFileAs: vi.fn() } },
  { name: 'unavailable native modules', os: 'android', module: null },
])('hides the entry for $name', ({ os, module }) => {
  mock.os = os;
  mock.module = module as typeof mock.module;
  expect(nativeFileSave()).toBeUndefined();
});

it('returns undefined when the optional module lookup throws', () => {
  mock.throws = true;
  expect(nativeFileSave()).toBeUndefined();
});

it('keeps the original visible file name while making it safe for SAF', () => {
  expect(safeSaveFileName('季度报告.pdf')).toBe('季度报告.pdf');
  expect(safeSaveFileName('a/b:c?.txt')).toBe('a_b_c_.txt');
  expect(safeSaveFileName('..')).toBe('file');
  expect(safeSaveFileName('   ')).toBe('file');
});
