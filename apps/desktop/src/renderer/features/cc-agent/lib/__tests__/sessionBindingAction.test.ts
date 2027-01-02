import { afterEach, describe, expect, it, vi } from 'vitest';
import { readBindingActionState } from '../sessionBindingAction';

const resolveSession = vi.fn();
const getSession = vi.fn();

function connect(client: 'browser' | 'desktop', hostClientMode: unknown) {
  vi.stubGlobal('window', {
    electronAPI: {
      hostClientMode,
      hostConnection: { client },
      binding: { resolveSession },
      localDb: { sessions: { get: getSession } },
    },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe('readBindingActionState', () => {
  it.each([
    [{ imAttached: false }, 'unbound'],
    [{ imAttached: true }, 'attached'],
    [{}, 'unavailable'],
    [null, 'unavailable'],
  ])('reads the Host task projection in the browser: %j is %s', async (row, expected) => {
    connect('browser', () => undefined);
    resolveSession.mockResolvedValue(null);
    getSession.mockResolvedValue(row);
    await expect(readBindingActionState('task')).resolves.toBe(expected);
    expect(getSession).toHaveBeenCalledExactlyOnceWith('task');
  });

  it('keeps blocking in the browser when the Host read fails', async () => {
    connect('browser', () => undefined);
    resolveSession.mockResolvedValue(null);
    getSession.mockRejectedValue(new Error('offline'));
    await expect(readBindingActionState('task')).resolves.toBe('unavailable');
  });

  it('keeps an attached desktop on the native binding read without a fallback', async () => {
    connect('desktop', true);
    resolveSession.mockRejectedValue(new Error('not ready'));
    getSession.mockResolvedValue({ imAttached: false });
    await expect(readBindingActionState('task')).resolves.toBe('unavailable');
    expect(getSession).not.toHaveBeenCalled();
  });
});
