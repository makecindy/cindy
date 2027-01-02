// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  confirm: vi.fn(async () => true),
  overview: vi.fn(),
  pickLocation: vi.fn(),
  relocate: vi.fn(),
  revertDefault: vi.fn(),
  unbind: vi.fn(),
  delete: vi.fn(),
  reattach: vi.fn(),
}));

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: h.confirm }) }));
vi.mock('@/components/ui/tooltip', () => ({ Tip: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../PluginDetailRecord', () => ({
  PluginDetailRecordRow: ({ title, open, onOpenChange, children }: {
    title: string; open: boolean; onOpenChange: (value: boolean) => void; children: React.ReactNode;
  }) => <section><button type="button" onClick={() => onOpenChange(!open)}>{title}</button>{open ? children : null}</section>,
}));

import { GhostLibrarySection } from '../GhostLibrarySection';

function overview(overrides: Record<string, unknown> = {}) {
  return {
    supported: true,
    state: 'ready',
    reason: null,
    location: 'custom',
    customCandidate: '/library',
    usedBytes: 0,
    fileCount: 0,
    diskFreeBytes: null,
    softLimitBytes: 1,
    softLimitExceeded: false,
    orphaned: false,
    legacyLibrary: { provenance: 'uninstalled', usedBytes: 1, fileCount: 1 },
    legacyLibraryInUse: false,
    ...overrides,
  };
}

function renderSection(enabled: boolean) {
  render(<GhostLibrarySection ghostId="demo" enabled={enabled} />);
  fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.library.title' }));
}

beforeEach(() => {
  h.confirm.mockReset().mockResolvedValue(true);
  h.overview.mockReset().mockResolvedValue(overview());
  h.pickLocation.mockReset().mockResolvedValue({ ok: false, cancelled: true });
  h.relocate.mockReset().mockResolvedValue({ ok: true });
  h.revertDefault.mockReset().mockResolvedValue({ ok: true });
  h.unbind.mockReset().mockResolvedValue({ ok: true });
  h.delete.mockReset().mockResolvedValue({ ok: true });
  h.reattach.mockReset().mockResolvedValue({ ok: true });
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    hostClientMode: true,
    ghosts: {
      libraryOverview: h.overview,
      libraryPickLocation: h.pickLocation,
      libraryRelocate: h.relocate,
      libraryRevertDefault: h.revertDefault,
      libraryUnbind: h.unbind,
      libraryDelete: h.delete,
      libraryReattachLegacy: h.reattach,
    },
  };
});

afterEach(() => {
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('GhostLibrarySection mutation availability', () => {
  it('keeps Host-client reads visible but disables every mutation while the plugin is disabled', async () => {
    renderSection(false);
    const change = await screen.findByRole('button', { name: 'settings.ghosts.library.changeLocation' });
    const remove = screen.getByRole('button', { name: 'settings.ghosts.library.deleteData' });
    const reattach = screen.getByRole('button', { name: 'settings.ghosts.library.legacyReattach' });
    const revert = screen.getByRole('button', { name: 'settings.ghosts.library.revertDefault' });
    expect(change).toHaveProperty('disabled', true);
    expect(remove).toHaveProperty('disabled', true);
    expect(reattach).toHaveProperty('disabled', true);
    expect(revert).toHaveProperty('disabled', true);
    fireEvent.click(remove);
    fireEvent.click(reattach);
    expect(h.delete).not.toHaveBeenCalled();
    expect(h.reattach).not.toHaveBeenCalled();
    expect(h.overview).toHaveBeenCalledWith('demo');
  });

  it('disables the drift recovery mutation while keeping refresh available in Host-client mode', async () => {
    h.overview.mockResolvedValue(overview({ state: 'unavailable', legacyLibrary: null }));
    renderSection(false);
    expect(await screen.findByRole('button', { name: 'settings.ghosts.library.unbind' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('button', { name: 'settings.ghosts.library.refresh' })).toHaveProperty('disabled', false);
  });

  it('leaves enabled Host-client operations available', async () => {
    renderSection(true);
    expect(await screen.findByRole('button', { name: 'settings.ghosts.library.changeLocation' })).toHaveProperty('disabled', false);
    expect(screen.getByRole('button', { name: 'settings.ghosts.library.deleteData' })).toHaveProperty('disabled', false);
    expect(screen.getByRole('button', { name: 'settings.ghosts.library.legacyReattach' })).toHaveProperty('disabled', false);
  });

  it('preserves disabled-plugin mutation behavior in embedded desktop mode', async () => {
    (window.electronAPI as { hostClientMode: boolean }).hostClientMode = false;
    renderSection(false);
    const remove = await screen.findByRole('button', { name: 'settings.ghosts.library.deleteData' });
    expect(remove).toHaveProperty('disabled', false);
    fireEvent.click(remove);
    await waitFor(() => expect(h.delete).toHaveBeenCalledWith('demo'));
  });
});
