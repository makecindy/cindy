import path from 'node:path';
import { pathToFileURL } from 'node:url';

import type { WebContents } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ openExternal: vi.fn(async () => undefined), warn: vi.fn() }));

vi.mock('electron', () => ({ BrowserWindow: {}, shell: { openExternal: mocks.openExternal } }));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: mocks.warn, error: vi.fn() }),
}));

import { guardAppWindowNavigation, openExternalLink } from '../appWindowNavigation';

const packagedPage = pathToFileURL(path.resolve(__dirname, '../../renderer/main_window/index.html')).toString();

function navigator() {
  let listener: ((event: { preventDefault(): void }, url: string) => void) | undefined;
  guardAppWindowNavigation({
    on: (name: string, handler: typeof listener) => { if (name === 'will-navigate') listener = handler; },
  } as unknown as WebContents);
  return (url: string) => {
    const preventDefault = vi.fn();
    listener!({ preventDefault }, url);
    return preventDefault.mock.calls.length ? 'blocked' : 'allowed';
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('MAIN_WINDOW_VITE_NAME', 'main_window');
  vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', undefined);
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('app window navigation', () => {
  it('allows the packaged app page with any query or route, including reloads', () => {
    const navigate = navigator();
    for (const suffix of ['', '?oomRecovery=1#/cc-agent/new', '?secondaryWindow=1#/cc-agent/boot']) {
      expect(navigate(packagedPage + suffix)).toBe('allowed');
    }
    expect(mocks.openExternal).not.toHaveBeenCalled();
  });

  it('allows only the configured origin in development', () => {
    vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', 'http://localhost:5173/');
    const navigate = navigator();
    expect(navigate('http://localhost:5173/?spare=1#/cc-agent')).toBe('allowed');
    expect(navigate(packagedPage)).toBe('blocked');
    expect(mocks.openExternal).not.toHaveBeenCalled();
    expect(navigate('http://localhost:5174/')).toBe('blocked');
    expect(mocks.openExternal).toHaveBeenCalledExactlyOnceWith('http://localhost:5174/');
  });

  it.each([
    new URL('report.html', packagedPage).toString(),
    'file://server/share/index.html',
    'data:text/html,hello',
    'blob:null/1',
    'about:blank',
    'custom-app://open',
    'not a url',
  ])('keeps the window in place for %s', (url) => {
    expect(navigator()(url)).toBe('blocked');
    expect(mocks.openExternal).not.toHaveBeenCalled();
  });

  it.each(['http://example.com/', 'https://example.com/docs?q=1', 'mailto:help@example.com'])(
    'hands %s to the system', (url) => {
      expect(navigator()(url)).toBe('blocked');
      expect(mocks.openExternal).toHaveBeenCalledExactlyOnceWith(url);
    },
  );

  it('reports a failed system handoff without the address', async () => {
    mocks.openExternal.mockRejectedValueOnce(new Error('no app for mailto:help@example.com'));
    openExternalLink('mailto:help@example.com');
    await vi.waitFor(() => expect(mocks.warn).toHaveBeenCalledOnce());
    expect(JSON.stringify(mocks.warn.mock.calls)).not.toContain('help@example.com');
  });
});
