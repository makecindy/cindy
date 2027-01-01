// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';

import { ForgeOidcInstallConfirmHost } from '../ForgeOidcInstallConfirmHost';
import enCommon from '../../i18n/locales/en/common.json';
import jaCommon from '../../i18n/locales/ja/common.json';
import koCommon from '../../i18n/locales/ko/common.json';
import zhCNCommon from '../../i18n/locales/zh-CN/common.json';
import zhTWCommon from '../../i18n/locales/zh-TW/common.json';

const mocks = vi.hoisted(() => ({ confirm: vi.fn() }));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: mocks.confirm }),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { id?: string }) => (options?.id ? `${key}:${options.id}` : key),
  }),
}));

describe('ForgeOidcInstallConfirmHost', () => {
  let push:
    | ((payload: {
        requestId: string;
        ghostId: string;
        ghostName: string;
        hosts: string[];
        purpose?: 'debug';
      }) => void)
    | undefined;
  let dismiss: ((payload: { requestId: string }) => void) | undefined;
  const resolveConfirm = vi.fn();

  beforeEach(() => {
    mocks.confirm.mockReset().mockResolvedValue(true);
    resolveConfirm.mockReset().mockResolvedValue({ handled: true });
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      ghosts: {
        onForgeOidcInstallConfirmRequest: (callback: typeof push) => {
          push = callback;
          return () => {};
        },
        onForgeOidcInstallConfirmDismissed: (callback: typeof dismiss) => {
          dismiss = callback;
          return () => {};
        },
        resolveForgeOidcInstallConfirm: resolveConfirm,
      },
    };
  });

  afterEach(() => {
    cleanup();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it('shows selectable plugin facts and hosts without requiring typed plugin id', async () => {
    render(<ForgeOidcInstallConfirmHost />);
    await act(async () => {
      push?.({
        requestId: 'request-1',
        ghostId: 'acme-tool',
        ghostName: 'Acme Tool',
        hosts: ['api.acme.test', 'files.acme.test'],
      });
    });

    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
    const options = mocks.confirm.mock.calls[0][0] as {
      title: string;
      description: string;
      content: ReactNode;
      maxWidth: number;
      contentSelectable: boolean;
      describeContent: boolean;
      confirmText: string;
      cancelText: string;
      requireTypedConfirmation?: unknown;
    };
    expect(options.maxWidth).toBe(460);
    expect(options.contentSelectable).toBe(true);
    expect(options.describeContent).toBe(true);
    expect(options.requireTypedConfirmation).toBeUndefined();
    expect('requireTypedConfirmation' in options).toBe(false);

    render(<>{options.content}</>);
    expect(screen.getByText('Acme Tool')).toBeTruthy();
    expect(screen.getByText('acme-tool')).toBeTruthy();
    expect(screen.getByText('api.acme.test')).toBeTruthy();
    expect(screen.getByText('files.acme.test')).toBeTruthy();
    expect(screen.getByText('settings.ghosts.forgeOidcInstallConfirm.hostsLabel')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(resolveConfirm).toHaveBeenCalledWith('request-1', true);
    expect(options).toMatchObject({
      title: 'settings.ghosts.forgeOidcInstallConfirm.title',
      description: 'settings.ghosts.forgeOidcInstallConfirm.description',
      confirmText: 'settings.ghosts.forgeOidcInstallConfirm.confirm',
      cancelText: 'settings.ghosts.forgeOidcInstallConfirm.cancel',
    });
  });

  it('resolves false when the user cancels confirmation', async () => {
    mocks.confirm.mockResolvedValueOnce(false);
    render(<ForgeOidcInstallConfirmHost />);
    await act(async () => {
      push?.({
        requestId: 'request-cancel',
        ghostId: 'acme-tool',
        ghostName: 'Acme Tool',
        hosts: ['api.acme.test'],
      });
    });

    await waitFor(() => expect(resolveConfirm).toHaveBeenCalledWith('request-cancel', false));
  });

  it('closes the pending dialog and answers false when Main dismisses the request', async () => {
    let seenSignal: AbortSignal | undefined;
    mocks.confirm.mockImplementation(
      (_options: unknown, signal: AbortSignal) =>
        new Promise<boolean>((resolve) => {
          seenSignal = signal;
          signal?.addEventListener('abort', () => resolve(false));
        }),
    );
    render(<ForgeOidcInstallConfirmHost />);
    await act(async () => {
      push?.({
        requestId: 'request-dismissed',
        ghostId: 'acme-tool',
        ghostName: 'Acme Tool',
        hosts: ['api.acme.test'],
      });
    });
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
    await act(async () => {
      dismiss?.({ requestId: 'request-dismissed' });
    });
    expect(seenSignal?.aborted).toBe(true);
    await waitFor(() => expect(resolveConfirm).toHaveBeenCalledWith('request-dismissed', false));
  });

  it.each([
    ['zh-CN', zhCNCommon, '仅安装', /照常安装/],
    ['zh-TW', zhTWCommon, '僅安裝', /照常安裝/],
    ['en', enCommon, 'Install only', /still installs/],
  ])('%s debug copy says skipping still installs and the domains receive the token', (_locale, common, cancel, installsAnyway) => {
    const copy = common.settings.ghosts.forgeOidcInstallConfirm;
    expect(copy.debugCancel).toBe(cancel);
    expect(copy.debugDescription).toMatch(installsAnyway);
    expect(copy.debugDescription).not.toMatch(/向下列域名请求|向下列網域請求|to request debug tokens/);
  });

  it('uses the debug copy for a local development copy without requiring typed plugin id', async () => {
    render(<ForgeOidcInstallConfirmHost />);
    await act(async () => {
      push?.({
        requestId: 'request-2',
        ghostId: 'acme-tool',
        ghostName: 'Acme Tool',
        hosts: ['api.acme.test'],
        purpose: 'debug',
      });
    });

    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
    const options = mocks.confirm.mock.calls[0][0] as {
      title: string;
      description: string;
      content: ReactNode;
      maxWidth: number;
      contentSelectable: boolean;
      describeContent: boolean;
      confirmText: string;
      cancelText: string;
      requireTypedConfirmation?: unknown;
    };
    expect(options.title).toBe('settings.ghosts.forgeOidcInstallConfirm.debugTitle');
    expect(options.description).toBe('settings.ghosts.forgeOidcInstallConfirm.debugDescription');
    expect(options.confirmText).toBe('settings.ghosts.forgeOidcInstallConfirm.debugConfirm');
    expect(options.cancelText).toBe('settings.ghosts.forgeOidcInstallConfirm.debugCancel');
    expect(options.maxWidth).toBe(460);
    expect(options.contentSelectable).toBe(true);
    expect(options.describeContent).toBe(true);
    expect(options.requireTypedConfirmation).toBeUndefined();
    expect('requireTypedConfirmation' in options).toBe(false);
    render(<>{options.content}</>);
    expect(screen.getByText('Acme Tool')).toBeTruthy();
    expect(screen.getByText('acme-tool')).toBeTruthy();
    expect(screen.getByText('api.acme.test')).toBeTruthy();
    expect(screen.getByText('settings.ghosts.forgeOidcInstallConfirm.debugHostsLabel')).toBeTruthy();
    expect(resolveConfirm).toHaveBeenCalledWith('request-2', true);
  });

  it.each([
    ['zh-CN', zhCNCommon],
    ['zh-TW', zhTWCommon],
    ['en', enCommon],
    ['ja', jaCommon],
    ['ko', koCommon],
  ])('%s does not keep the unused typedIdLabel key', (_locale, common) => {
    expect('typedIdLabel' in common.settings.ghosts.forgeOidcInstallConfirm).toBe(false);
  });
});
