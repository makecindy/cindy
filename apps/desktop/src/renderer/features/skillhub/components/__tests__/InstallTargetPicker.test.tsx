// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { InstallTargetPicker } from '../InstallTargetPicker';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
const projectMocks = vi.hoisted(() => ({ projects: [] as Array<{ projectRoot: string; displayName: string }> }));
vi.mock('../../hooks/useProjectsForPicker', () => ({ useProjectsForPicker: () => ({ projects: projectMocks.projects, loading: false }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: vi.fn() }) }));
beforeEach(() => { projectMocks.projects = []; });
afterEach(cleanup);

function Harness({
  runAction = vi.fn(),
  onInstallComplete = vi.fn(),
}: {
  runAction?: () => Promise<{ success: false }>;
  onInstallComplete?: () => void;
}) {
  const [open, setOpen] = useState(false);
  return <>
    <button onClick={() => setOpen(true)}>Open picker</button>
    <button>Background action</button>
    <InstallTargetPicker open={open} skill={{ name: 'demo' }} onClose={() => setOpen(false)} onInstallComplete={onInstallComplete} runAction={runAction} />
  </>;
}

// Unit regression for PR #8019 / discussion_r4420676333: render the real
// picker with one merged project and a registry entry under its other spelling.
// Prior picker coverage only tests focus/busy locks with no projects/installs.
it.each([
  { platform: 'win32', installed: true },
  { platform: 'linux', installed: false },
])('classifies the UNC registry install for $platform', async ({ platform, installed }) => {
  projectMocks.projects = [{ projectRoot: '//Server/Share/hf-parent', displayName: 'hf-parent' }];
  window.electronAPI = {
    platform,
    skillhub: { registry: { getByName: vi.fn().mockResolvedValue({
      success: true,
      manifest: { installs: { '//server/share/hf-parent/.agents/skills/demo': { version: '1.2.3' } } },
    }) } },
  } as never;
  const run = vi.fn().mockResolvedValue({ success: true });
  render(<Harness runAction={run} />);
  await userEvent.click(screen.getByText('Open picker'));
  await screen.findByText('v1.2.3');
  const projectRow = screen.getByRole('button', { name: /hf-parent/ }) as HTMLButtonElement;
  const globalRow = screen.getByRole('button', { name: /skillhub.installPicker.global/ }) as HTMLButtonElement;
  expect(projectRow.disabled).toBe(installed);
  expect(globalRow.disabled).toBe(!installed);
  expect(within(installed ? projectRow : globalRow).getByText('v1.2.3')).not.toBeNull();
  if (installed) {
    fireEvent.click(projectRow);
    expect(run).not.toHaveBeenCalled();
  }
});

// Unit regression: a POSIX registry stores path.posix.normalize, which turns a
// leading // into one slash. The real picker must classify that key as the
// project install and leave the global row installable.
it('classifies a POSIX double-slash project install by its registry key', async () => {
  projectMocks.projects = [{ projectRoot: '//home/me/repo', displayName: 'repo' }];
  window.electronAPI = {
    platform: 'linux',
    skillhub: { registry: { getByName: vi.fn().mockResolvedValue({
      success: true,
      manifest: { installs: { '/home/me/repo/.agents/skills/demo': { version: '1.2.3' } } },
    }) } },
  } as never;
  render(<Harness />);
  await userEvent.click(screen.getByText('Open picker'));
  await screen.findByText('v1.2.3');
  const projectRow = screen.getByRole('button', { name: /repo/ }) as HTMLButtonElement;
  const globalRow = screen.getByRole('button', { name: /skillhub.installPicker.global/ }) as HTMLButtonElement;
  expect(projectRow.disabled).toBe(true);
  expect(globalRow.disabled).toBe(false);
  expect(within(projectRow).getByText('v1.2.3')).not.toBeNull();
  expect(within(globalRow).queryByText('v1.2.3')).toBeNull();
});

it('focuses Cancel, contains Tab, closes on Escape and restores the opener', async () => {
  window.electronAPI = { skillhub: { registry: { getByName: vi.fn().mockResolvedValue({ success: false }) } } } as never;
  render(<Harness />);
  const opener = screen.getByRole('button', { name: 'Open picker' });
  await userEvent.click(opener);
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'skillhub.detail.cancel' })));
  for (let i = 0; i < 7; i++) {
    await userEvent.tab();
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true);
  }
  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(document.activeElement).toBe(opener);
});

it('does not dismiss or repeat installation while the selected operation is pending', async () => {
  window.electronAPI = { skillhub: { registry: { getByName: vi.fn().mockResolvedValue({ success: false }) } } } as never;
  const run = vi.fn(() => new Promise<{ success: false }>(() => {}));
  render(<Harness runAction={run} />);
  await userEvent.click(screen.getByText('Open picker'));
  const action = screen.getByRole('button', { name: /skillhub.installPicker.global/ });
  fireEvent.click(action);fireEvent.click(action);
  await userEvent.keyboard('{Escape}');
  expect(run).toHaveBeenCalledOnce();
  expect(screen.getByRole('dialog')).not.toBeNull();
  expect((screen.getByRole('button', { name: 'skillhub.detail.cancel' }) as HTMLButtonElement).disabled).toBe(true);
});

it('consumes Escape so an underlying window-level handler cannot close the host surface', async () => {
  window.electronAPI = { skillhub: { registry: { getByName: vi.fn().mockResolvedValue({ success: false }) } } } as never;
  // SkillhubMarketDetailView keeps a window-level Escape listener mounted
  // while the picker is stacked on top; the picker must consume the key
  // itself instead of letting it reach the host surface.
  const underlying = vi.fn();
  window.addEventListener('keydown', underlying);
  try {
    render(<Harness />);
    await userEvent.click(screen.getByText('Open picker'));
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(underlying).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener('keydown', underlying);
  }
});

it('keeps consuming Escape while installing, so the underlying close lock cannot be bypassed', async () => {
  window.electronAPI = { skillhub: { registry: { getByName: vi.fn().mockResolvedValue({ success: false }) } } } as never;
  const underlying = vi.fn();
  window.addEventListener('keydown', underlying);
  const run = vi.fn(() => new Promise<{ success: false }>(() => {}));
  try {
    render(<Harness runAction={run} />);
    await userEvent.click(screen.getByText('Open picker'));
    fireEvent.click(screen.getByRole('button', { name: /skillhub.installPicker.global/ }));
    await userEvent.keyboard('{Escape}');
    expect(screen.getByRole('dialog')).not.toBeNull();
    expect(underlying).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener('keydown', underlying);
  }
});

it('holds the busy lock across the other-directory flow, from selection to install completion', async () => {
  type Selection = Awaited<ReturnType<typeof window.electronAPI.skillhub.pickDestination>>;
  let resolvePick: (value: Selection) => void = () => {};
  const pickDestination = vi.fn(
    () => new Promise<Selection>((resolve) => { resolvePick = resolve; }),
  );
  window.electronAPI = {
    skillhub: { pickDestination, registry: { getByName: vi.fn().mockResolvedValue({ success: false }) } },
  } as never;
  const onInstallComplete = vi.fn();
  const run = vi.fn().mockResolvedValue({ success: true, absolutePath: '/tmp/skills/.agents/skills/demo' });
  render(<Harness runAction={run} onInstallComplete={onInstallComplete} />);
  await userEvent.click(screen.getByText('Open picker'));
  const other = screen.getByRole('button', { name: 'skillhub.installPicker.otherDirectory' });
  // Rapid double click: the lock is taken before the native dialog opens, so
  // only one selection request can ever start.
  fireEvent.click(other);fireEvent.click(other);
  expect(pickDestination).toHaveBeenCalledExactlyOnceWith('demo');
  expect((screen.getByRole('button', { name: 'skillhub.detail.cancel' }) as HTMLButtonElement).disabled).toBe(true);
  // Cancelling the native dialog releases the lock; the picker stays open.
  resolvePick({ success: true, canceled: true });
  await waitFor(() => expect((screen.getByRole('button', { name: 'skillhub.detail.cancel' }) as HTMLButtonElement).disabled).toBe(false));
  expect(screen.getByRole('dialog')).not.toBeNull();
  // A second round picks a directory and installs exactly once.
  fireEvent.click(other);
  resolvePick({ success: true, installPath: '/tmp/skills/.agents/skills/demo', destinationGrantToken: 'fixture-destination' });
  await waitFor(() => expect(onInstallComplete).toHaveBeenCalledOnce());
  expect(run).toHaveBeenCalledOnce();
  expect(run).toHaveBeenCalledWith({ name: 'demo', installPath: '/tmp/skills/.agents/skills/demo',
    destinationGrantToken: 'fixture-destination', catalogScope: undefined });
});

// Shared download progress (verified-downloads.md 「下载进度与界面」): a local install shows
// the standard meter, ignores other skills' events and moves to verifying without a frozen bar.
it('shows the shared download meter for this skill while installing', async () => {
  let push: (event: Record<string, unknown>) => void = () => {};
  window.electronAPI = {
    skillhub: {
      registry: { getByName: vi.fn().mockResolvedValue({ success: false }) },
      onInstallProgress: vi.fn((callback: typeof push) => {
        push = callback;
        return () => {};
      }),
    },
  } as never;
  const run = vi.fn(() => new Promise<{ success: false }>(() => {}));
  render(<Harness runAction={run} />);
  await userEvent.click(screen.getByText('Open picker'));
  fireEvent.click(screen.getByRole('button', { name: /skillhub.installPicker.global/ }));
  const download = {
    phase: 'downloading',
    loaded: 30,
    total: 100,
    percent: 30,
    speedBps: 0,
    etaSeconds: null,
  };
  act(() => push({ phase: 'downloading', name: 'other', download: { ...download, percent: 90 } }));
  expect(screen.queryByRole('progressbar')).toBeNull();
  act(() => push({ phase: 'downloading', name: 'demo', download }));
  expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('30');
  act(() => push({ phase: 'verifying', name: 'demo' }));
  expect(screen.getByText('downloadProgress.phase.verifying')).not.toBeNull();
});
