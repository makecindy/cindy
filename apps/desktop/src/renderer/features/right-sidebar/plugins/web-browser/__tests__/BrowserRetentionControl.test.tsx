// @vitest-environment jsdom
// #16277 unit: explicit UI control goes through the same-source production bridge;
// unknown acknowledgements are not rendered as success or retried as writes.
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { BrowserRetentionControl } from '../BrowserRetentionControl';
import { browserWebviewPool } from '../../../lib/browserWebviewPool';
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
const originalApi = window.electronAPI;
afterEach(() => {
  cleanup();
  browserWebviewPool.releaseAll();
  Object.assign(window, { electronAPI: originalApi });
});
it('retains and releases only the displayed session/tab/guest without editing the page', async () => {
  const retention = vi.fn(async (input) => ({ retained: input.retained, webContentsId: 71 }));
  Object.assign(window, { electronAPI: { rsbBrowserBridge: { retention } } });
  const entry = browserWebviewPool.acquire('editor');
  Object.assign(entry.webview, { getWebContentsId: () => 71 });
  render(<BrowserRetentionControl sessionId="source" tabId="editor" />);
  fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.browser.retention.keep' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'rightSidebar.browser.retention.release' }).getAttribute('aria-pressed')).toBe('true'));
  expect(retention).toHaveBeenCalledWith({ sessionId: 'source', tabId: 'editor', webContentsId: 71, retained: true });
  fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.browser.retention.release' }));
  await waitFor(() => expect(browserWebviewPool.isRetained('editor')).toBe(false));
  expect(browserWebviewPool.peek('editor')).toBe(entry);
});
it('preserves unknown across task unmount/remount and offers a readback rather than claiming protection', async () => {
  const retention = vi.fn().mockRejectedValueOnce(new Error('delivery unknown')).mockResolvedValueOnce({ retained: true, webContentsId: 71 });
  Object.assign(window, { electronAPI: { rsbBrowserBridge: { retention } } });
  const entry = browserWebviewPool.acquire('editor');
  Object.assign(entry.webview, { getWebContentsId: () => 71 });
  const view = render(<BrowserRetentionControl sessionId="source" tabId="editor" />);
  fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.browser.retention.keep' }));
  await screen.findByText('rightSidebar.browser.retention.unknown');
  view.unmount();
  render(<BrowserRetentionControl sessionId="source" tabId="editor" />);
  expect(screen.getByText('rightSidebar.browser.retention.unknown')).toBeTruthy();
  expect(screen.getByRole('button').getAttribute('aria-pressed')).toBe('false');
  fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.browser.retention.check' }));
  await screen.findByText('rightSidebar.browser.retention.kept');
  expect(retention).toHaveBeenLastCalledWith({ sessionId: 'source', tabId: 'editor', webContentsId: 71, retained: undefined });
});
