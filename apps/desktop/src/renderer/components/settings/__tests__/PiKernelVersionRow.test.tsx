// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PiKernelState } from '../../../../shared/piKernel';
import { initialDownloadProgress } from '../../../../shared/downloadProgress';
import { PiKernelVersionRow } from '../PiKernelVersionRow';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'zh-CN' }, t: (key: string, values?: { version?: string }) => key + (values?.version ? ` ${values.version}` : '') }) }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
const getState = vi.fn();
const install = vi.fn();
const baseline: PiKernelState = { currentVersion: '0.85.1', restartRequired: false, official: { release: { version: '0.84.4' }, checkedAt: 123, error: false }, upstream: { release: { version: '0.87.1', releaseUrl: 'https://github.com/earendil-works/pi/releases/tag/v0.87.1' }, checkedAt: 123, error: false }, operation: null };
const key = (suffix: string) => `settings.about.piKernel.${suffix}`;
beforeEach(() => {
  vi.clearAllMocks();
  getState.mockResolvedValue(baseline);
  install.mockResolvedValue({ ...baseline, currentVersion: '0.87.1' });
  window.electronAPI = { maker: { piKernel: { getState, install } }, openExternal: vi.fn(async () => ({ success: true })) } as never;
  HTMLElement.prototype.scrollIntoView = vi.fn();
});
afterEach(() => { cleanup(); Reflect.deleteProperty(window, 'electronAPI'); });
async function menu() {
  await screen.findByText('0.85.1');
  await waitFor(() => expect(screen.queryByText(key('checking'))).toBeNull());
  fireEvent.keyDown(screen.getByRole('button', { name: key('manage') }), { key: 'ArrowDown' });
  await screen.findByRole('menu');
}

describe('Pi compact version management', () => {
  it('checks real bridge data while keeping sources and actions out of the collapsed row', async () => {
    render(<PiKernelVersionRow />);
    await screen.findByText(key('available'));
    expect(getState).toHaveBeenCalledWith(true);
    expect(screen.queryByText('0.84.4')).toBeNull();
    expect(screen.queryByText('0.87.1')).toBeNull();
    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.getAllByTestId('pi-kernel-row')).toHaveLength(1);
  });
  it('installs exactly the upstream version confirmed in the risk dialog', async () => {
    render(<PiKernelVersionRow />); await menu();
    fireEvent.click(screen.getByRole('menuitem', { name: /update.*0.87.1/ }));
    await screen.findByRole('alertdialog');
    expect(screen.getByText(key('updateDescription'))).toBeTruthy();
    expect(install).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: key('updateConfirm') }));
    await waitFor(() => expect(install).toHaveBeenCalledWith({ source: 'upstream', version: '0.87.1' }));
  });
  it('offers the older Cindy formal version for an explicit restore', async () => {
    render(<PiKernelVersionRow />); await menu();
    fireEvent.click(screen.getByRole('menuitem', { name: /restore.*0.84.4/ }));
    await screen.findByRole('alertdialog');
    fireEvent.click(screen.getByRole('button', { name: key('restoreConfirm') }));
    await waitFor(() => expect(install).toHaveBeenCalledWith({ source: 'official', version: '0.84.4' }));
  });
  it('offers the stable release when a native prerelease has the same core version', async () => {
    getState.mockResolvedValue({ ...baseline, currentVersion: '0.87.1-beta.1' });
    render(<PiKernelVersionRow />);
    await screen.findByText(key('available'));
  });
  it('does not mistake build metadata for an older prerelease', async () => {
    getState.mockResolvedValue({ ...baseline, currentVersion: '0.87.1+custom-build' });
    render(<PiKernelVersionRow />);
    await screen.findByText('0.87.1+custom-build');
    await waitFor(() => expect(screen.queryByText(key('checking'))).toBeNull());
    expect(screen.queryByText(key('available'))).toBeNull();
  });
  it('preserves the current version and reports failed checks inline', async () => {
    getState.mockResolvedValue({ ...baseline, upstream: { ...baseline.upstream, error: true } });
    render(<PiKernelVersionRow />);
    await screen.findByText(key('checkFailed'));
    expect(screen.getByText('0.85.1')).toBeTruthy();
    expect(screen.queryByText(key('available'))).toBeNull();
  });
  it('shows managed-command progress and prevents a concurrent UI install', async () => {
    getState.mockResolvedValue({ ...baseline, operation: { source: 'upstream', phase: 'download' } });
    render(<PiKernelVersionRow />); await menu();
    expect(screen.getByText(key('download'))).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: /restore.*0.84.4/ }).getAttribute('aria-disabled')).toBe('true');
  });

  // Review 4G-5b r2: the Host saved the selection, then the reply was lost on the way back.
  async function confirmUpdate() {
    render(<PiKernelVersionRow />); await menu();
    fireEvent.click(screen.getByRole('menuitem', { name: /update.*0.87.1/ }));
    await screen.findByRole('alertdialog');
    fireEvent.click(screen.getByRole('button', { name: key('updateConfirm') }));
  }
  const loseReplyThen = (after: PiKernelState) => install.mockImplementationOnce(async () => {
    getState.mockResolvedValue(after);
    throw new Error('[RESULT_UNKNOWN] The Host took the request; its answer never arrived');
  });
  it('settles a lost install reply from the Host selection instead of reporting a failure', async () => {
    const { toast } = await import('@/lib/toast');
    loseReplyThen({ ...baseline, selectedVersion: '0.87.1', restartRequired: true });
    await confirmUpdate();
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(`${key('restartRequired')} 0.87.1`));
    expect(toast.error).not.toHaveBeenCalled();
    expect(install).toHaveBeenCalledTimes(1);
    // The old kernel still runs: the row says what is selected, not that the update failed.
    expect(await screen.findByText(`${key('selectedRestart')} 0.87.1`)).toBeTruthy();
    expect(screen.getByText('0.85.1')).toBeTruthy();
    expect(screen.queryByText(key('available'))).toBeNull();
    // The selected version is not offered again as an update.
    fireEvent.keyDown(screen.getByRole('button', { name: key('manage') }), { key: 'ArrowDown' });
    expect((await screen.findByRole('menuitem', { name: /update.*0.87.1/ })).getAttribute('aria-disabled')).toBe('true');
  });
  it('says the previous version stays only after the Host confirms the selection did not change', async () => {
    const { toast } = await import('@/lib/toast');
    loseReplyThen({ ...baseline, selectedVersion: '0.85.1' });
    await confirmUpdate();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(`${key('notApplied')} 0.87.1`));
    expect(toast.error).not.toHaveBeenCalledWith(key('installFailed'));
    expect(toast.success).not.toHaveBeenCalled();
  });
  it('keeps checking while the Host cannot be read yet, and never reports a failure meanwhile', async () => {
    const { toast } = await import('@/lib/toast');
    install.mockImplementationOnce(async () => {
      getState.mockRejectedValue(new Error('[CONNECTION_FAILED] Host is not reachable'));
      throw new Error('[RESULT_UNKNOWN] The Host took the request; its answer never arrived');
    });
    await confirmUpdate();
    expect(await screen.findByText(key('verifying'))).toBeTruthy();
    expect(toast.error).not.toHaveBeenCalled();
    getState.mockResolvedValue({ ...baseline, selectedVersion: '0.87.1', currentVersion: '0.87.1' });
    window.dispatchEvent(new Event('focus'));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(`${key('installed')} 0.87.1`));
    expect(toast.error).not.toHaveBeenCalled();
  });
  it('still reports a definite failure when the request never reached the Host', async () => {
    const { toast } = await import('@/lib/toast');
    install.mockRejectedValueOnce(new Error('[CONNECTION_FAILED] Host is not reachable'));
    await confirmUpdate();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(key('installFailed')));
  });

  // Review 4G-5b r3: a native in-place update leaves the saved selection older than what runs.
  // These states are the ones the Host reports (batch4g5b-agent-binaries.test.mjs).
  const nativeUpdate: PiKernelState = { ...baseline, currentVersion: '1.2.4', selectedVersion: '1.2.1', nextVersion: '1.2.4',
    upstream: { release: { version: '1.2.3' }, checkedAt: 123, error: false } };
  async function openMenu(version: string) {
    await screen.findByText(version);
    await waitFor(() => expect(screen.queryByText(key('checking'))).toBeNull());
    fireEvent.keyDown(screen.getByRole('button', { name: key('manage') }), { key: 'ArrowDown' });
    await screen.findByRole('menu');
  }
  it('never offers an older upstream release as an update after a native in-place update', async () => {
    getState.mockResolvedValue(nativeUpdate);
    render(<PiKernelVersionRow />); await openMenu('1.2.4');
    const item = screen.getByRole('menuitem', { name: /update.*1.2.3/ });
    expect(item.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(item);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(install).not.toHaveBeenCalled();
    expect(screen.queryByText(key('available'))).toBeNull();
    expect(screen.queryByText(/selectedRestart/)).toBeNull();
  });
  it('judges the update by what the next start runs, not by the saved selection', async () => {
    // The saved selection says 1.2.3 while its executable reports 1.2.2: 1.2.3 is a real update.
    getState.mockResolvedValue({ ...nativeUpdate, currentVersion: '1.2.2', selectedVersion: '1.2.3', nextVersion: '1.2.2' });
    render(<PiKernelVersionRow />); await openMenu('1.2.2');
    expect(screen.getByRole('menuitem', { name: /update.*1.2.3/ }).getAttribute('aria-disabled')).toBeNull();
    expect(screen.queryByText(/selectedRestart/)).toBeNull();
  });
  it('keeps a new selection that waits for a restart from being installed again', async () => {
    getState.mockResolvedValue({ ...nativeUpdate, currentVersion: '1.1.0', selectedVersion: '1.2.3', nextVersion: '1.2.3' });
    render(<PiKernelVersionRow />); await openMenu('1.1.0');
    expect(screen.getByText(`${key('selectedRestart')} 1.2.3`)).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: /update.*1.2.3/ }).getAttribute('aria-disabled')).toBe('true');
  });
  it('says the selection is unusable, also while an older kernel keeps running', async () => {
    getState.mockResolvedValue({ ...baseline, error: 'selection-invalid' });
    render(<PiKernelVersionRow />);
    expect(await screen.findByText(key('selectionInvalid'))).toBeTruthy();
    expect(screen.getByText('0.85.1')).toBeTruthy();
  });
  it('keeps checking a lost install while the Host cannot read the selection, and settles it from the next readable state', async () => {
    const { toast } = await import('@/lib/toast');
    loseReplyThen({ ...baseline, error: 'selection-invalid' });
    await confirmUpdate();
    expect(await screen.findByText(key('verifying'))).toBeTruthy();
    window.dispatchEvent(new Event('focus'));
    await waitFor(() => expect(getState.mock.calls.length).toBeGreaterThan(3));
    expect(screen.getByText(key('verifying'))).toBeTruthy();
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    getState.mockResolvedValue({ ...baseline, selectedVersion: '0.87.1', nextVersion: '0.87.1' });
    window.dispatchEvent(new Event('focus'));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(`${key('restartRequired')} 0.87.1`));
    expect(toast.error).not.toHaveBeenCalled();
    expect(install).toHaveBeenCalledTimes(1);
  });
  it('reports a lost install whose selected directory cannot run as unusable, not as installed', async () => {
    const { toast } = await import('@/lib/toast');
    loseReplyThen({ ...baseline, selectedVersion: '0.87.1', error: 'selection-invalid', restartRequired: true });
    await confirmUpdate();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(key('selectionInvalid')));
    expect(toast.success).not.toHaveBeenCalled();
    expect(await screen.findByText(key('selectionInvalid'))).toBeTruthy();
  });
  it('explains a Host refusal of an update the next start already runs', async () => {
    const { toast } = await import('@/lib/toast');
    install.mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] not-newer'));
    await confirmUpdate();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(key('notNewer')));
  });
  it('asks to retry when the Host could not confirm the current Pi version', async () => {
    const { toast } = await import('@/lib/toast');
    install.mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] version-unknown'));
    await confirmUpdate();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(key('versionUnknown')));
  });

  // Regression (2026-11-17): the Pi download showed only a phase word, never bytes or retries.
  it('shows the standard download progress while the kernel downloads', async () => {
    const download = { ...initialDownloadProgress('retrying', 100), loaded: 40, percent: 40, attempt: 2, retryReason: 'slow' as const };
    getState.mockResolvedValue({ ...baseline, operation: { source: 'upstream', phase: 'download', download } });
    render(<PiKernelVersionRow />);
    const meter = await screen.findByTestId('pi-kernel-download');
    expect(meter.textContent).toContain('40%');
    expect(meter.textContent).toContain('downloadProgress.retry.slow');
  });
});
