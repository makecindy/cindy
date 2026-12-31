// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';

import { HostServiceRestartButton } from '@/components/HostServiceRestartButton';
import { HostServiceRestartCell } from '@/components/settings/HostServiceRestartCell';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { PluginRestartRequiredNotice } from '@/features/plugin/PluginRestartRequiredNotice';
import zh from '@/i18n/locales/zh-CN/common.json';

const drafts = vi.hoisted(() => ({ flush: vi.fn() }));
vi.mock('@/lib/composerDraftStore', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/composerDraftStore')>()),
  flushComposerDraftsAndWait: drafts.flush,
}));

const i18n = createInstance();
const copy = zh.settings.hostServiceRestart;
const original = Object.getOwnPropertyDescriptor(window, 'electronAPI');
const hostServiceRestart = { restart: vi.fn() };

function show(node: ReactNode) {
  render(<I18nextProvider i18n={i18n}><MemoryRouter><ConfirmDialogProvider>{node}</ConfirmDialogProvider></MemoryRouter></I18nextProvider>);
}
async function click(name: string) {
  const button = await screen.findByRole('button', { name });
  await act(async () => { fireEvent.click(button); });
}
function offer(offered: boolean) {
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { hostClientMode: true, ...(offered ? { hostServiceRestart } : {}) },
  });
}

beforeAll(async () => {
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zh } }, interpolation: { escapeValue: false } });
});
beforeEach(() => {
  vi.resetAllMocks();
  offer(true);
});
afterEach(() => {
  cleanup();
  if (original) Object.defineProperty(window, 'electronAPI', original);
  else Reflect.deleteProperty(window, 'electronAPI');
});

describe('restart background service button', () => {
  it('restarts an idle background service at once and stays busy while Cindy reopens', async () => {
    hostServiceRestart.restart.mockResolvedValue({ status: 'reopening' });
    show(<HostServiceRestartButton />);
    await click(copy.action);
    expect(hostServiceRestart.restart).toHaveBeenCalledExactlyOnceWith('if-idle');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    const button = screen.getByRole('button', { name: copy.pending });
    expect(button.hasAttribute('disabled')).toBe(true);
    await act(async () => { fireEvent.click(button); });
    expect(hostServiceRestart.restart).toHaveBeenCalledOnce();
  });

  it('saves unsent drafts before it stops the background service', async () => {
    let saved!: () => void;
    drafts.flush.mockImplementation(() => new Promise<void>(resolve => { saved = resolve; }));
    hostServiceRestart.restart.mockResolvedValue({ status: 'reopening' });
    show(<HostServiceRestartButton />);
    await click(copy.action);
    expect(drafts.flush).toHaveBeenCalledOnce();
    expect(hostServiceRestart.restart).not.toHaveBeenCalled();
    await act(async () => { saved(); });
    await waitFor(() => expect(hostServiceRestart.restart).toHaveBeenCalledExactlyOnceWith('if-idle'));
  });

  it('does nothing more when the user keeps the running tasks', async () => {
    hostServiceRestart.restart.mockResolvedValue({ status: 'busy' });
    show(<HostServiceRestartButton />);
    await click(copy.action);
    expect(await screen.findByText(copy.busyDescription)).toBeTruthy();
    await click(copy.cancel);
    await waitFor(() => expect(screen.getByRole('button', { name: copy.action }).hasAttribute('disabled')).toBe(false));
    expect(hostServiceRestart.restart).toHaveBeenCalledExactlyOnceWith('if-idle');
  });

  it('interrupts the running tasks only after the user agrees', async () => {
    hostServiceRestart.restart
      .mockResolvedValueOnce({ status: 'busy' })
      .mockResolvedValueOnce({ status: 'reopening' });
    show(<HostServiceRestartButton />);
    await click(copy.action);
    await click(copy.busyConfirm);
    await waitFor(() => expect(hostServiceRestart.restart.mock.calls).toEqual([['if-idle'], ['drain']]));
  });

  it('explains in the open window when the background service would not stop', async () => {
    hostServiceRestart.restart.mockResolvedValue({ status: 'not-stopped' });
    show(<HostServiceRestartButton />);
    await click(copy.action);
    expect(await screen.findByText(copy.notStoppedDescription)).toBeTruthy();
    expect(screen.queryByRole('button', { name: copy.cancel })).toBeNull();
    expect(screen.queryByRole('button', { name: zh.commonUi.confirmDialog.cancel })).toBeNull();
    await click(copy.acknowledge);
    await waitFor(() => expect(screen.getByRole('button', { name: copy.action }).hasAttribute('disabled')).toBe(false));
  });

  it('explains the same way when interrupting the running tasks did not stop it either', async () => {
    hostServiceRestart.restart
      .mockResolvedValueOnce({ status: 'busy' })
      .mockResolvedValueOnce({ status: 'not-stopped' });
    show(<HostServiceRestartButton />);
    await click(copy.action);
    await click(copy.busyConfirm);
    expect(await screen.findByText(copy.notStoppedDescription)).toBeTruthy();
  });

  it('says Cindy could not reopen when the old background service stopped but reopening failed', async () => {
    hostServiceRestart.restart.mockResolvedValue({ status: 'reopen-failed' });
    show(<HostServiceRestartButton />);
    await click(copy.action);
    expect(await screen.findByText(copy.reopenFailedDescription)).toBeTruthy();
    expect(screen.queryByText(copy.notStoppedDescription)).toBeNull();
    await click(copy.acknowledge);
    await waitFor(() => expect(screen.getByRole('button', { name: copy.action }).hasAttribute('disabled')).toBe(false));
  });

  it('stays quiet when Cindy is already quitting or updating', async () => {
    hostServiceRestart.restart.mockResolvedValue({ status: 'unavailable' });
    show(<HostServiceRestartButton />);
    await click(copy.action);
    await waitFor(() => expect(screen.getByRole('button', { name: copy.action }).hasAttribute('disabled')).toBe(false));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('treats a broken connection to the restart like a stop that did not finish', async () => {
    hostServiceRestart.restart.mockRejectedValue(new Error('IPC closed'));
    show(<HostServiceRestartButton />);
    await click(copy.action);
    expect(await screen.findByText(copy.notStoppedDescription)).toBeTruthy();
  });

  it('is not shown for a background service the desktop did not start', () => {
    offer(false);
    show(<HostServiceRestartButton />);
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('where the restart is offered', () => {
  it('puts the restart next to the plugin hint for a desktop-started background service', async () => {
    hostServiceRestart.restart.mockResolvedValue({ status: 'reopening' });
    show(<PluginRestartRequiredNotice />);
    expect(screen.getByText(zh.settings.ghosts.errors.restartRequiredHostService)).toBeTruthy();
    await click(copy.action);
    expect(hostServiceRestart.restart).toHaveBeenCalledExactlyOnceWith('if-idle');
  });

  it('keeps the computer restart hint without a button for other background services', () => {
    offer(false);
    show(<PluginRestartRequiredNotice />);
    expect(screen.getByText(zh.settings.ghosts.errors.restartRequiredHost)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('adds a settings row that restarts the background service', async () => {
    hostServiceRestart.restart.mockResolvedValue({ status: 'reopening' });
    show(<HostServiceRestartCell />);
    expect(screen.getByText(copy.title)).toBeTruthy();
    expect(screen.getByText(copy.description)).toBeTruthy();
    await click(copy.title);
    expect(hostServiceRestart.restart).toHaveBeenCalledExactlyOnceWith('if-idle');
  });
});
