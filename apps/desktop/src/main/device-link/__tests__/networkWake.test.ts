import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const execFile = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ execFile }));

import { isNetworkWakeDisabled } from '../networkWake';

const output = (current: string) => `System-wide power settings:\nCurrently in use:\n standby 1\n${current} sleep 1\n`;
const reply = (error: Error | null, stdout: string) => execFile.mockImplementation((_file, _args, _options, done) => done(error, stdout));

describe('isNetworkWakeDisabled', () => {
  beforeEach(() => { vi.useFakeTimers(); execFile.mockReset(); });
  afterEach(() => { vi.useRealTimers(); });

  it.each([
    ['disabled', null, output(' womp                 0\n'), true],
    ['enabled', null, output(' womp                 1\n'), false],
    ['missing', null, output(''), false],
    ['outside the settings in use', null, ' womp 0\nCurrently in use:\n sleep 1\n', false],
    ['repeated setting', null, output(' womp 0\n womp 1\n'), false],
    ['repeated settings in use', null, output(' womp 0\n') + output(' womp 0\n'), false],
    ['followed by another section', null, output(' womp 0\n') + 'AC Power:\n sleep 1\n', false],
    ['setting only in a later section', null, output('') + 'Battery Power:\n womp 0\n', false],
    ['unexpected number', null, output(' womp 2\n'), false],
    ['unexpected text', null, output(' womp 0 (unknown)\n'), false],
    ['empty value', null, output(' womp\n'), false],
    ['command failure', new Error('failed'), output(' womp 0\n'), false],
  ])('%s', async (_name, error, stdout, expected) => {
    reply(error, stdout);
    await expect(isNetworkWakeDisabled()).resolves.toBe(expected);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('treats a hung or unavailable command as unknown', async () => {
    execFile.mockImplementation(() => undefined);
    const hung = isNetworkWakeDisabled();
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(hung).resolves.toBe(false);
    execFile.mockImplementation(() => { throw new Error('unavailable'); });
    await expect(isNetworkWakeDisabled()).resolves.toBe(false);
  });
});
