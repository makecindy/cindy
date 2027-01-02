// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  bundleExport: vi.fn(),
  exportSessionMarkdown: vi.fn(),
  toast: {
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('@/lib/toast', () => ({
  toast: mocks.toast,
}));

vi.mock('@/lib/sessionMarkdownExport', () => ({
  exportSessionMarkdown: mocks.exportSessionMarkdown,
}));

import {
  setDataOwnerGeneration,
  __testing as dataOwnerTesting,
} from '@/contexts/dataOwnerGeneration';
import { SessionShareExportDialog } from '../SessionShareExportDialog';

describe('SessionShareExportDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dataOwnerTesting.reset();
    setDataOwnerGeneration('owner-1', 1);
    mocks.bundleExport.mockResolvedValue({
      status: 'ok',
      filePath: '/tmp/out.cshare',
      fidelity: 'full',
      missingTranscripts: [],
      mediaMissing: 0,
      orcaWorkers: 0,
    });
    mocks.exportSessionMarkdown.mockResolvedValue('ok');
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        localDb: {
          sessionShare: {
            export: mocks.bundleExport,
          },
        },
      },
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('defaults to session bundle format and preserves existing bundle export parameters', async () => {
    const onOpenChange = vi.fn();
    render(<SessionShareExportDialog open sessionId="sess-1" onOpenChange={onOpenChange} />);

    const radiogroup = screen.getByRole('radiogroup', { name: 'sessionShare.export.formatLabel' });
    expect(radiogroup).toBeTruthy();
    const [bundleRadio, markdownRadio] = screen.getAllByRole('radio');
    expect(bundleRadio.getAttribute('aria-checked')).toBe('true');
    expect(markdownRadio.getAttribute('aria-checked')).toBe('false');
    expect(screen.getByText('sessionShare.export.sensitiveWarning')).toBeTruthy();
    expect(screen.getByText('sessionShare.export.encryptLabel')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'sessionShare.export.confirm' }));

    await waitFor(() => {
      expect(mocks.bundleExport).toHaveBeenCalledExactlyOnceWith({ sessionId: 'sess-1' });
    });
    expect(mocks.exportSessionMarkdown).not.toHaveBeenCalled();
    expect(mocks.toast.success).toHaveBeenCalledWith('sessionShare.export.doneFull');
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('supports keyboard switching to Markdown, hides bundle options and oversize state, and keeps sensitive warning', async () => {
    mocks.bundleExport.mockResolvedValueOnce({
      status: 'oversize',
      totalBytes: 300 * 1024 * 1024,
      mediaBytes: 200 * 1024 * 1024,
      limitBytes: 256 * 1024 * 1024,
    });
    render(<SessionShareExportDialog open sessionId="sess-1" onOpenChange={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'sessionShare.export.confirm' }));
    await waitFor(() => {
      expect(screen.getByText('sessionShare.export.oversizeHint')).toBeTruthy();
    });
    expect(screen.getByRole('button', { name: 'sessionShare.export.confirmExcludeMedia' })).toBeTruthy();

    const [bundleRadio, markdownRadio] = screen.getAllByRole('radio');
    fireEvent.keyDown(bundleRadio, { key: 'ArrowRight' });

    expect(bundleRadio.getAttribute('aria-checked')).toBe('false');
    expect(markdownRadio.getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(markdownRadio);
    expect(screen.getByText('sessionShare.export.sensitiveWarning')).toBeTruthy();
    expect(screen.getByText('sessionShare.export.markdownHint')).toBeTruthy();
    expect(screen.queryByText('sessionShare.export.encryptLabel')).toBeNull();
    expect(screen.queryByText('sessionShare.export.oversizeHint')).toBeNull();
    expect(screen.getByRole('button', { name: 'sessionShare.export.confirm' })).toBeTruthy();
  });

  it('exports Markdown on confirm, shows success toast, and closes dialog', async () => {
    const onOpenChange = vi.fn();
    render(<SessionShareExportDialog open sessionId="sess-2" onOpenChange={onOpenChange} />);

    fireEvent.click(screen.getAllByRole('radio')[1]);
    fireEvent.click(screen.getByRole('button', { name: 'sessionShare.export.confirm' }));

    await waitFor(() => {
      expect(mocks.exportSessionMarkdown).toHaveBeenCalledTimes(1);
    });
    expect(mocks.exportSessionMarkdown.mock.calls[0][0]).toBe('sess-2');
    expect(mocks.bundleExport).not.toHaveBeenCalled();
    expect(mocks.toast.success).toHaveBeenCalledWith('sessionShare.export.doneMarkdown');
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('keeps dialog open without error when Markdown save is canceled', async () => {
    const onOpenChange = vi.fn();
    mocks.exportSessionMarkdown.mockResolvedValueOnce('canceled');
    render(<SessionShareExportDialog open sessionId="sess-2" onOpenChange={onOpenChange} />);

    fireEvent.click(screen.getAllByRole('radio')[1]);
    fireEvent.click(screen.getByRole('button', { name: 'sessionShare.export.confirm' }));

    await waitFor(() => {
      expect(mocks.exportSessionMarkdown).toHaveBeenCalledTimes(1);
    });
    expect(mocks.toast.error).not.toHaveBeenCalled();
    expect(mocks.toast.success).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });

  it('shows existing empty warning toast and keeps dialog open when session has no visible text', async () => {
    const onOpenChange = vi.fn();
    mocks.exportSessionMarkdown.mockResolvedValueOnce('empty');
    render(<SessionShareExportDialog open sessionId="sess-2" onOpenChange={onOpenChange} />);

    fireEvent.click(screen.getAllByRole('radio')[1]);
    fireEvent.click(screen.getByRole('button', { name: 'sessionShare.export.confirm' }));

    await waitFor(() => {
      expect(mocks.toast.warning).toHaveBeenCalledWith(
        'settings.shortcuts.workLouderCodex.commands.copyConversationMarkdown.empty',
      );
    });
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });

  it('shows error toast and keeps dialog open when Markdown export fails', async () => {
    const onOpenChange = vi.fn();
    mocks.exportSessionMarkdown.mockRejectedValueOnce(new Error('[NOT_FOUND] missing'));
    render(<SessionShareExportDialog open sessionId="sess-2" onOpenChange={onOpenChange} />);

    fireEvent.click(screen.getAllByRole('radio')[1]);
    fireEvent.click(screen.getByRole('button', { name: 'sessionShare.export.confirm' }));

    await waitFor(() => {
      expect(mocks.toast.error).toHaveBeenCalledWith('sessionShare.error.NOT_FOUND');
    });
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });

  it('closes quietly without toast when account switches mid-export', async () => {
    const onOpenChange = vi.fn();
    mocks.exportSessionMarkdown.mockImplementationOnce(async () => {
      setDataOwnerGeneration('owner-2', 2);
      return 'aborted';
    });
    render(<SessionShareExportDialog open sessionId="sess-2" onOpenChange={onOpenChange} />);

    fireEvent.click(screen.getAllByRole('radio')[1]);
    fireEvent.click(screen.getByRole('button', { name: 'sessionShare.export.confirm' }));

    await waitFor(() => {
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });
    expect(mocks.toast.error).not.toHaveBeenCalled();
    expect(mocks.toast.success).not.toHaveBeenCalled();
    expect(mocks.toast.warning).not.toHaveBeenCalled();
  });

  it('ignores stale Markdown export completion after switching to another session', async () => {
    let resolveExport!: (value: 'ok') => void;
    mocks.exportSessionMarkdown.mockImplementationOnce(
      () => new Promise<'ok'>((resolve) => { resolveExport = resolve; }),
    );
    const onOpenChange = vi.fn();
    const { rerender } = render(
      <SessionShareExportDialog open sessionId="sess-1" onOpenChange={onOpenChange} />,
    );

    fireEvent.click(screen.getAllByRole('radio')[1]);
    fireEvent.click(screen.getByRole('button', { name: 'sessionShare.export.confirm' }));

    rerender(<SessionShareExportDialog open sessionId="sess-2" onOpenChange={onOpenChange} />);
    resolveExport('ok');

    await Promise.resolve();
    await Promise.resolve();
    expect(mocks.toast.success).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });
});
