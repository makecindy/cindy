import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  spawn: vi.fn(),
  existsSync: vi.fn(() => true),
  isPackaged: true,
  getAppPath: vi.fn(() => '/tmp/app'),
}));

vi.mock('electron', () => ({
  app: {
    get isPackaged() {
      return h.isPackaged;
    },
    getAppPath: h.getAppPath,
  },
}));

vi.mock('node:child_process', () => ({
  spawn: h.spawn,
}));

vi.mock('node:fs', () => ({
  default: {
    existsSync: h.existsSync,
  },
  existsSync: h.existsSync,
}));

vi.mock('../../logger.js', () => ({
  createLogger: () => ({ warn: vi.fn() }),
}));

beforeEach(() => {
  h.spawn.mockReset();
  h.existsSync.mockReturnValue(true);
  h.spawn.mockReturnValue({ on: vi.fn(), unref: vi.fn() });
  Object.defineProperty(process, 'resourcesPath', {
    value: '/tmp/XDMaker.app/Contents/Resources',
    configurable: true,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('playAgentIslandSoundWithAfplay', () => {
  it('passes a configured volume to afplay once for local files', async () => {
    const { playAgentIslandSoundWithAfplay } = await import('../soundFallback.js');
    playAgentIslandSoundWithAfplay(
      { type: 'custom', path: '/tmp/custom.wav', name: 'custom.wav' },
      0.3,
    );
    expect(h.spawn).toHaveBeenCalledTimes(1);
    expect(h.spawn).toHaveBeenCalledWith(
      '/usr/bin/afplay',
      ['-v', '0.3', '/tmp/custom.wav'],
      { stdio: 'ignore' },
    );
  });

  it('keeps the 0.58 default volume and built-in resource path', async () => {
    const { playAgentIslandSoundWithAfplay } = await import('../soundFallback.js');
    playAgentIslandSoundWithAfplay({ type: 'builtin', id: 'startup-chime' });
    expect(h.spawn).toHaveBeenCalledWith(
      '/usr/bin/afplay',
      ['-v', '0.58', join('/tmp/XDMaker.app/Contents/Resources', 'tools', 'agent-island', 'sounds', 'startup-chime.mp3')],
      { stdio: 'ignore' },
    );
  });

  it('does not spawn afplay at zero volume', async () => {
    const { playAgentIslandSoundWithAfplay } = await import('../soundFallback.js');
    playAgentIslandSoundWithAfplay({ type: 'custom', path: '/tmp/custom.wav', name: 'custom.wav' }, 0);
    expect(h.spawn).not.toHaveBeenCalled();
  });
});
