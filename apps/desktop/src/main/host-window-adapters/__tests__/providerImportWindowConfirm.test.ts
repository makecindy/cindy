import { EventEmitter } from 'node:events';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SUPPORTED_LOCALES } from '../../../shared/locale.js';
import { createMainI18n } from '../../i18n.js';

const state = vi.hoisted(() => ({
  mainI18n: null as ReturnType<typeof createMainI18n> | null,
}));

vi.mock('electron', () => ({
  BrowserWindow: {
    fromWebContents: (sender: { __win?: BrowserWindow }) => sender.__win ?? null,
  },
  dialog: {},
  shell: { openExternal: vi.fn() },
}));
vi.mock('../../appSessionState.js', () => ({
  getActiveDataOwnerPushStamp: () => ({ dataOwnerId: 'owner-1', ownerGeneration: 1 }),
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: vi.fn(),
}));
vi.mock('../../i18n.desktop.js', () => ({
  t: (key: string) => state.mainI18n!.t(key),
}));

import type { confirmInWindow } from '../../mainConfirmation.js';
import { invokeProviderImport } from '../../provider-import/providerImportWindowCore.js';
import { installProviderImportDialog } from '../providerImport.desktop.js';

function makeEvent(): IpcMainInvokeEvent {
  const frame = { parent: null, detached: false, isDestroyed: () => false, url: 'file:///index.html' };
  const sender = Object.assign(new EventEmitter(), {
    mainFrame: frame,
    isDestroyed: () => false,
  }) as unknown as IpcMainInvokeEvent['sender'] & { __win?: BrowserWindow };
  const win = { webContents: sender, isDestroyed: () => false } as unknown as BrowserWindow;
  sender.__win = win;
  return { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
}

describe('providerImport window confirmation flow', () => {
  beforeEach(() => {
    state.mainI18n = createMainI18n(() => ['zh-CN']);
    state.mainI18n.setMainLocale('zh-CN');
  });

  it('shows built-in provider display names in every supported locale when replacing keys', async () => {
    const confirm = vi.fn<typeof confirmInWindow>(async () => false);
    installProviderImportDialog(confirm);
    const event = makeEvent();

    for (const locale of SUPPORTED_LOCALES) {
      state.mainI18n!.setMainLocale(locale);
      for (const [providerId, displayName] of [
        ['gemini', 'Google Gemini'],
        ['openai-images', 'OpenAI Images'],
      ] as const) {
        const call = vi.fn(async () => ({ ticket: 't-1', providerId, action: 'replace-key' }));
        await expect(
          invokeProviderImport(
            event,
            { id: 'doc-1', signal: new AbortController().signal },
            'maker:provider:import:confirm',
            ['draft-1'],
            call,
          ),
        ).rejects.toThrow(/Import not confirmed/);
        expect(call).toHaveBeenCalledTimes(1);
        const options = confirm.mock.calls.at(-1)![1];
        expect(options.title, `${locale} ${providerId}`).toContain(displayName);
        expect(options.title, `${locale} ${providerId}`).not.toContain('{{name}}');
        expect(options.message).toBe(options.title);
        expect(options.detail).toBe(displayName);
        expect(options.confirmText).toBe(state.mainI18n!.t('settings.providers.import.replaceKey'));
        expect(options.confirmVariant).toBeUndefined();
      }
    }
  });

  it.each(['create', 'update'] as const)(
    'uses interrupt confirmation copy and destructive style for %s when interrupt is requested',
    async (action) => {
      const confirm = vi.fn<typeof confirmInWindow>(async () => false);
      installProviderImportDialog(confirm);
      const event = makeEvent();
      const call = vi.fn(async () => ({ ticket: 't-interrupt', providerId: 'acme', action }));

      await expect(
        invokeProviderImport(
          event,
          { id: 'doc-1', signal: new AbortController().signal },
          'maker:provider:import:confirm',
          ['draft-1', action === 'update' ? 'acme' : undefined, true],
          call,
        ),
      ).rejects.toThrow(/Import not confirmed/);

      expect(call).toHaveBeenCalledTimes(1);
      const options = confirm.mock.calls.at(-1)![1];
      const expectedMessage = state.mainI18n!
        .t(`settings.providers.import.action.${action}`)
        .replace('{{name}}', () => 'acme');
      expect(options.title).toBe(expectedMessage);
      expect(options.message).toBe(expectedMessage);
      expect(options.detail).toBe(
        `acme\n\n${state.mainI18n!.t('settings.providers.custom.imageGenerationReload.description')}`,
      );
      expect(options.confirmText).toBe(
        state.mainI18n!.t('settings.providers.custom.imageGenerationReload.interrupt'),
      );
      expect(options.confirmVariant).toBe('destructive');
      expect(options.cancelText).toBe(state.mainI18n!.t('commonUi.confirmDialog.cancel'));
    },
  );

  it('keeps update confirmation copy when interrupt is not requested, even if response adds interrupt', async () => {
    const confirm = vi.fn<typeof confirmInWindow>(async () => false);
    installProviderImportDialog(confirm);
    const event = makeEvent();
    const call = vi.fn(async () => ({
      ticket: 't-update',
      providerId: 'acme',
      action: 'update',
      interrupt: true,
    }));

    await expect(
      invokeProviderImport(
        event,
        { id: 'doc-1', signal: new AbortController().signal },
        'maker:provider:import:confirm',
        ['draft-1', 'acme'],
        call,
      ),
    ).rejects.toThrow(/Import not confirmed/);

    const options = confirm.mock.calls.at(-1)![1];
    expect(options.detail).toBe('acme');
    expect(options.confirmText).toBe(state.mainI18n!.t('settings.providers.import.update'));
    expect(options.confirmVariant).toBeUndefined();
  });

  it('keeps destination confirmation copy when destination is returned alongside interrupt', async () => {
    const confirm = vi.fn<typeof confirmInWindow>(async () => false);
    installProviderImportDialog(confirm);
    const event = makeEvent();
    const call = vi.fn(async () => ({
      ticket: 't-dest',
      providerId: 'acme',
      action: 'create',
      destination: 'https://example.invalid/v1',
    }));

    await expect(
      invokeProviderImport(
        event,
        { id: 'doc-1', signal: new AbortController().signal },
        'maker:provider:import:confirm',
        ['draft-1', undefined, true],
        call,
      ),
    ).rejects.toThrow(/Import not confirmed/);

    const options = confirm.mock.calls.at(-1)![1];
    expect(options.title).toBe(state.mainI18n!.t('settings.providers.import.local.confirmDestination'));
    expect(options.detail).toBe('https://example.invalid\n\nhttps://example.invalid/v1');
    expect(options.confirmText).toBe(
      state.mainI18n!.t('settings.providers.import.local.useSavedCredential'),
    );
    expect(options.confirmVariant).toBeUndefined();
  });
});
