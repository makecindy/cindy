import { beforeEach, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({
  os: 'android',
  module: null as null | { saveFileAs?: (...args: unknown[]) => Promise<'saved' | 'cancelled'> },
  throws: false,
  log: vi.fn(),
}));

vi.mock('react-native', () => ({ Platform: { get OS() { return mock.os; } } }));
vi.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: () => {
    if (mock.throws) throw new Error('native module unavailable');
    return mock.module;
  },
}));
vi.mock('@/debug/mobileDebugLog', () => ({ mobileDebugLog: mock.log }));

import { nativeFileSave, safeSaveFileName } from '@/session/nativeFileSave';

beforeEach(() => {
  mock.os = 'android';
  mock.module = { saveFileAs: vi.fn().mockResolvedValue('saved') };
  mock.throws = false;
  mock.log.mockReset();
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

it.each([
  { raw: 'ERR_FILE_SAVE_OPEN', stage: 'open' },
  { raw: 'ERR_FILE_SAVE_FAILED', stage: 'write' },
  { raw: 'ERR_FILE_SAVE_BUSY', stage: 'start' },
  { raw: 'ERR_FILE_SAVE_CLOSED', stage: 'closed' },
])('logs the controlled failure code and stage for $raw without leaking save inputs', async ({ raw, stage }) => {
  const error = Object.assign(new Error('/cache/remote-media-share/secret-name.pdf disk full'), { code: raw });
  mock.module = { saveFileAs: vi.fn().mockRejectedValue(error) };
  const save = nativeFileSave()!;
  await expect(save('file:///cache/remote-media-share/save-1/secret-name.pdf', 'secret-name.pdf', 'application/pdf'))
    .rejects.toBe(error);
  expect(mock.log).toHaveBeenCalledExactlyOnceWith('warn', 'files', 'file save failed', {
    operation: 'file-save', stage, code: raw,
  });
  expect(JSON.stringify(mock.log.mock.calls)).not.toContain('secret-name');
});

it('logs an unknown native failure under a controlled code instead of the raw error', async () => {
  mock.module = { saveFileAs: vi.fn().mockRejectedValue(Object.assign(new Error('raw detail'), { code: 'UNEXPECTED_RAW' })) };
  await expect(nativeFileSave()!('file:///cache/a/b.pdf', 'b.pdf', 'application/pdf')).rejects.toThrow('raw detail');
  expect(mock.log).toHaveBeenCalledExactlyOnceWith('warn', 'files', 'file save failed', {
    operation: 'file-save', stage: 'native', code: 'ERR_FILE_SAVE_UNKNOWN',
  });
});

it('logs an unexpected native outcome as a failure', async () => {
  mock.module = { saveFileAs: vi.fn().mockResolvedValue('weird') };
  await expect(nativeFileSave()!('file:///cache/a/b.pdf', 'b.pdf', 'application/pdf')).resolves.toBe('weird');
  expect(mock.log).toHaveBeenCalledExactlyOnceWith('warn', 'files', 'file save failed', {
    operation: 'file-save', stage: 'result', code: 'ERR_FILE_SAVE_UNEXPECTED_OUTCOME',
  });
});

it('does not log saved or cancelled outcomes', async () => {
  for (const outcome of ['saved', 'cancelled'] as const) {
    mock.module = { saveFileAs: vi.fn().mockResolvedValue(outcome) };
    await expect(nativeFileSave()!('file:///cache/a/b.pdf', 'b.pdf', 'application/pdf')).resolves.toBe(outcome);
  }
  expect(mock.log).not.toHaveBeenCalled();
});
