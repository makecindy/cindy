// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { FileBodyView } from '../FileBodyView';

const openPath = vi.fn();
const showItemInFolder = vi.fn();
const openLabel = i18n.t('ccAgent.workdirBrowse.unrenderable.openInSystem');
const revealLabel = i18n.t('ccAgent.workdirBrowse.unrenderable.revealFolder');

beforeEach(() => {
  openPath.mockReset().mockResolvedValue({ success: true });
  showItemInFolder.mockReset().mockResolvedValue({ success: true });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      platform: 'win32',
      openPath,
      showItemInFolder,
      openSystemPreview: vi.fn(),
      fileBrowser: {
        onEvent: () => () => {},
        readCached: async () => ({ ok: true, kind: 'binary' }),
      },
    },
  });
});

afterEach(cleanup);

function renderRemote(name: string, cachePath = `/cache/copy-${name}`) {
  const stat = { relPath: name, type: 'file' as const, size: 99, mtimeMs: 1 };
  render(<FileBodyView workdir="/remote" relPath={name} deviceId="device-1" content={{ kind: 'cached', stat, cachePath }} />);
}

it.each([
  ['setup.exe', '/cache/copy-setup.exe'],
  ['setup.exe.', '/cache/copy-setup.exe'],
  ['start.terminal', '/cache/copy-start.terminal'],
  ['data.bin', '/cache/copy-data.exe'],
])('only shows the fetched copy of remote %s in its folder', async (name, cachePath) => {
  renderRemote(name, cachePath);
  fireEvent.click(await screen.findByRole('button', { name: revealLabel }));
  expect(screen.queryByRole('button', { name: openLabel })).toBeNull();
  expect(screen.getByText(i18n.t('ccAgent.workdirBrowse.unrenderable.cachedProgram'))).toBeTruthy();
  await waitFor(() => expect(showItemInFolder).toHaveBeenCalledExactlyOnceWith({ filePath: cachePath }));
  expect(openPath).not.toHaveBeenCalled();
});

it('still opens other fetched files in the system app', async () => {
  renderRemote('data.bin');
  fireEvent.click(await screen.findByRole('button', { name: openLabel }));
  await waitFor(() => expect(openPath).toHaveBeenCalledExactlyOnceWith('/cache/copy-data.bin'));
  expect(screen.getByText(i18n.t('ccAgent.workdirBrowse.unrenderable.cachedLocally'))).toBeTruthy();
});

it.each(['setup.exe', 'website.webloc'])('still opens %s from a local task', async (name) => {
  const stat = { relPath: name, type: 'file' as const, size: 99, mtimeMs: 1 };
  render(<FileBodyView workdir="/local" relPath={name} content={{ kind: 'binary', stat }} />);
  fireEvent.click(await screen.findByRole('button', { name: openLabel }));
  await waitFor(() => expect(openPath).toHaveBeenCalledExactlyOnceWith(`/local/${name}`));
});
