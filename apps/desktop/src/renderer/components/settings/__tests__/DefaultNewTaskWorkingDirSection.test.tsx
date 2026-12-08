// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { getDefaultNewTaskWorkingDir, setDefaultNewTaskWorkingDir } from '@/state/defaultNewTaskWorkingDir';
import { resolveVisibleLocalDefaultWorkingDir } from '@/state/removedProjectWorkspace';
import { DefaultNewTaskWorkingDirSection } from '../DefaultNewTaskWorkingDirSection';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }));

beforeEach(() => {
  localStorage.clear();
  setDataOwnerGeneration('owner-a');
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setDataOwnerGeneration(null);
});

describe('default working directory setting', () => {
  it('cancels without saving, then selects and clears a local directory', async () => {
    let cancel!: () => void;
    const choose = vi
      .fn()
      .mockImplementationOnce(() => new Promise((resolve) => {
        cancel = () => resolve({ canceled: true });
      }))
      .mockResolvedValueOnce({ canceled: false, path: '/projects/cindy' });
    const unhide = vi.fn(async () => false);
    vi.stubGlobal('electronAPI', {
      showOpenDirectoryDialog: choose,
      sidebarSettings: { setProjectHidden: unhide },
    });
    render(<DefaultNewTaskWorkingDirSection ownerId="owner-a" />);

    fireEvent.click(
      screen.getByRole('button', { name: 'settings.defaultNewTaskWorkingDir.choose' }),
    );
    await waitFor(() => expect(choose).toHaveBeenCalledOnce());
    cancel();
    await waitFor(() =>
      expect(
        screen
          .getByRole('button', {
            name: 'settings.defaultNewTaskWorkingDir.choose',
          })
          .hasAttribute('disabled'),
      ).toBe(false),
    );
    expect(getDefaultNewTaskWorkingDir('owner-a')).toBeNull();
    expect(unhide).not.toHaveBeenCalled();

    fireEvent.click(
      screen.getByRole('button', { name: 'settings.defaultNewTaskWorkingDir.choose' }),
    );
    await screen.findByText('/projects/cindy');
    expect(getDefaultNewTaskWorkingDir('owner-a')).toBe('/projects/cindy');
    expect(unhide).toHaveBeenCalledOnce();

    fireEvent.click(
      screen.getByRole('button', { name: 'settings.defaultNewTaskWorkingDir.clear' }),
    );
    await waitFor(() => expect(getDefaultNewTaskWorkingDir('owner-a')).toBeNull());
    expect(unhide).toHaveBeenCalledOnce();
  });

  it('allows an explicitly reselected removed project to become the default again', async () => {
    const owner = getDataOwnerGeneration();
    const path = 'D:/Work/Cindy';
    const hidden = new Set(['local:d:/work/CINDY/']);
    setDefaultNewTaskWorkingDir('owner-a', path);
    expect(resolveVisibleLocalDefaultWorkingDir('owner-a', hidden, 'win32')).toBeNull();
    const unhide = vi.fn(async () => {
      hidden.clear();
      return true;
    });
    vi.stubGlobal('electronAPI', {
      platform: 'win32',
      showOpenDirectoryDialog: vi.fn(async () => ({ canceled: false, path })),
      sidebarSettings: { setProjectHidden: unhide },
    });
    render(<DefaultNewTaskWorkingDirSection ownerId="owner-a" />);

    fireEvent.click(screen.getByRole('button', { name: 'settings.defaultNewTaskWorkingDir.choose' }));

    await waitFor(() => expect(unhide).toHaveBeenCalledExactlyOnceWith('local:D:/Work/Cindy', false, {
      dataOwnerId: owner.dataOwnerId,
      ownerGeneration: owner.generation,
    }));
    expect(resolveVisibleLocalDefaultWorkingDir('owner-a', hidden, 'win32')).toBe(path);
  });

  it('does not save a default when the account changes while restoring project visibility', async () => {
    let finish!: (changed: boolean) => void;
    const unhide = vi.fn(() => new Promise<boolean>(resolve => { finish = resolve; }));
    vi.stubGlobal('electronAPI', {
      showOpenDirectoryDialog: vi.fn(async () => ({ canceled: false, path: '/projects/private-a' })),
      sidebarSettings: { setProjectHidden: unhide },
    });
    render(<DefaultNewTaskWorkingDirSection ownerId="owner-a" />);
    const choose = screen.getByRole('button', { name: 'settings.defaultNewTaskWorkingDir.choose' });

    fireEvent.click(choose);
    await waitFor(() => expect(unhide).toHaveBeenCalledOnce());
    setDataOwnerGeneration('owner-b');
    finish(true);

    await waitFor(() => expect(choose.hasAttribute('disabled')).toBe(false));
    expect(getDefaultNewTaskWorkingDir('owner-a')).toBeNull();
    expect(getDefaultNewTaskWorkingDir('owner-b')).toBeNull();
  });

  it('discards a directory selection completed after switching accounts', async () => {
    let finish!: (value: { canceled: boolean; path: string }) => void;
    vi.stubGlobal('electronAPI', {
      showOpenDirectoryDialog: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    });
    render(<DefaultNewTaskWorkingDirSection ownerId="owner-a" />);
    fireEvent.click(
      screen.getByRole('button', { name: 'settings.defaultNewTaskWorkingDir.choose' }),
    );
    setDataOwnerGeneration('owner-b');
    finish({ canceled: false, path: '/projects/private-a' });
    await waitFor(() =>
      expect(
        screen
          .getByRole('button', {
            name: 'settings.defaultNewTaskWorkingDir.choose',
          })
          .hasAttribute('disabled'),
      ).toBe(false),
    );
    expect(getDefaultNewTaskWorkingDir('owner-a')).toBeNull();
    expect(getDefaultNewTaskWorkingDir('owner-b')).toBeNull();
  });
});
