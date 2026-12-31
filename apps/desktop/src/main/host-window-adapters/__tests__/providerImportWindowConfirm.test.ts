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
import {
  invokeProviderImport,
  observeProviderImportChannel,
} from '../../provider-import/providerImportWindowCore.js';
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

  it('uses preview display name for update and preserves it across cancel and interrupt retry', async () => {
    const confirm = vi.fn<typeof confirmInWindow>(async () => false);
    installProviderImportDialog(confirm);
    const event = makeEvent();
    const doc = { id: 'doc-update', signal: new AbortController().signal };

    await observeProviderImportChannel(
      doc,
      'maker:provider:import:preview',
      ['draft-update', 'example-ai-08558eef'],
      async () => ({
        importId: 'draft-update',
        kind: 'custom',
        name: 'Draft File Name',
        existingProviderName: 'Example AI',
        providerId: 'example-ai-08558eef',
        action: 'update',
      }),
    );

    await expect(
      invokeProviderImport(
        event,
        doc,
        'maker:provider:import:confirm',
        ['draft-update', 'example-ai-08558eef'],
        async () => ({ ticket: 't-update-1', providerId: 'example-ai-08558eef', action: 'update' }),
      ),
    ).rejects.toThrow(/Import not confirmed/);

    const firstOptions = confirm.mock.calls.at(-1)![1];
    const expectedMessage = state.mainI18n!
      .t('settings.providers.import.action.update')
      .replace('{{name}}', () => 'Example AI');
    expect(firstOptions.title).toBe(expectedMessage);
    expect(firstOptions.message).toBe(expectedMessage);
    expect(firstOptions.detail).toBe('Example AI');
    expect(firstOptions.confirmText).toBe(state.mainI18n!.t('settings.providers.import.update'));
    expect(firstOptions.confirmVariant).toBeUndefined();

    confirm.mockResolvedValueOnce(true);
    const call = vi
      .fn()
      .mockResolvedValueOnce({ ticket: 't-update-2', providerId: 'example-ai-08558eef', action: 'update' })
      .mockResolvedValueOnce({
        ok: false,
        confirmationRequired: 'codex-image-generation-reload',
        busyCount: 1,
      });
    await expect(
      invokeProviderImport(event, doc, 'maker:provider:import:confirm', ['draft-update', 'example-ai-08558eef'], call),
    ).resolves.toEqual({
      ok: false,
      confirmationRequired: 'codex-image-generation-reload',
      busyCount: 1,
    });

    await expect(
      invokeProviderImport(
        event,
        doc,
        'maker:provider:import:confirm',
        ['draft-update', 'example-ai-08558eef', true],
        async () => ({ ticket: 't-update-3', providerId: 'example-ai-08558eef', action: 'update' }),
      ),
    ).rejects.toThrow(/Import not confirmed/);

    const interruptOptions = confirm.mock.calls.at(-1)![1];
    expect(interruptOptions.title).toBe(expectedMessage);
    expect(interruptOptions.message).toBe(expectedMessage);
    expect(interruptOptions.detail).toBe(
      `Example AI\n\n${state.mainI18n!.t('settings.providers.custom.imageGenerationReload.description')}`,
    );
    expect(interruptOptions.confirmText).toBe(
      state.mainI18n!.t('settings.providers.custom.imageGenerationReload.interrupt'),
    );
    expect(interruptOptions.confirmVariant).toBe('destructive');
  });

  it('clears cached preview display name on cancel, local-edit, success, and target mismatch', async () => {
    const confirm = vi.fn<typeof confirmInWindow>(async () => false);
    installProviderImportDialog(confirm);
    const event = makeEvent();
    const doc = { id: 'doc-clear', signal: new AbortController().signal };

    await observeProviderImportChannel(
      doc,
      'maker:provider:import:preview',
      ['draft-clear', 'conn-a'],
      async () => ({
        importId: 'draft-clear',
        kind: 'custom',
        name: 'Draft Name',
        existingProviderName: 'Alpha AI',
        providerId: 'conn-a',
        action: 'update',
      }),
    );

    await expect(
      invokeProviderImport(
        event,
        doc,
        'maker:provider:import:confirm',
        ['draft-clear', 'conn-b'],
        async () => ({ ticket: 't-mismatch', providerId: 'conn-a', action: 'update' }),
      ),
    ).rejects.toThrow(/Import not confirmed/);
    expect(confirm.mock.calls.at(-1)![1].detail).toBe('conn-a');

    await observeProviderImportChannel(doc, 'maker:provider:import:local-edit', ['draft-clear', {}], async () => ({}));
    await expect(
      invokeProviderImport(
        event,
        doc,
        'maker:provider:import:confirm',
        ['draft-clear', 'conn-a'],
        async () => ({ ticket: 't-after-edit', providerId: 'conn-a', action: 'update' }),
      ),
    ).rejects.toThrow(/Import not confirmed/);
    expect(confirm.mock.calls.at(-1)![1].detail).toBe('conn-a');

    await observeProviderImportChannel(
      doc,
      'maker:provider:import:preview',
      ['draft-clear', 'conn-a'],
      async () => ({
        importId: 'draft-clear',
        kind: 'custom',
        name: 'Draft Name',
        existingProviderName: 'Alpha AI',
        providerId: 'conn-a',
        action: 'update',
      }),
    );
    await observeProviderImportChannel(doc, 'maker:provider:import:cancel', ['draft-clear'], async () => ({ ok: true }));
    await expect(
      invokeProviderImport(
        event,
        doc,
        'maker:provider:import:confirm',
        ['draft-clear', 'conn-a'],
        async () => ({ ticket: 't-after-cancel', providerId: 'conn-a', action: 'update' }),
      ),
    ).rejects.toThrow(/Import not confirmed/);
    expect(confirm.mock.calls.at(-1)![1].detail).toBe('conn-a');

    await observeProviderImportChannel(
      doc,
      'maker:provider:import:preview',
      ['draft-clear', 'conn-a'],
      async () => ({
        importId: 'draft-clear',
        kind: 'custom',
        name: 'Draft Name',
        existingProviderName: 'Alpha AI',
        providerId: 'conn-a',
        action: 'update',
      }),
    );
    confirm.mockResolvedValueOnce(true);
    const succeed = vi
      .fn()
      .mockResolvedValueOnce({ ticket: 't-ok', providerId: 'conn-a', action: 'update' })
      .mockResolvedValueOnce({ ok: true, providerId: 'conn-a', authMethod: 'apiKey' });
    await expect(
      invokeProviderImport(event, doc, 'maker:provider:import:confirm', ['draft-clear', 'conn-a'], succeed),
    ).resolves.toEqual({ ok: true, providerId: 'conn-a', authMethod: 'apiKey' });
    await expect(
      invokeProviderImport(
        event,
        doc,
        'maker:provider:import:confirm',
        ['draft-clear', 'conn-a'],
        async () => ({ ticket: 't-after-ok', providerId: 'conn-a', action: 'update' }),
      ),
    ).rejects.toThrow(/Import not confirmed/);
    expect(confirm.mock.calls.at(-1)![1].detail).toBe('conn-a');
  });

  it('ignores out-of-order preview responses for the same draft', async () => {
    const confirm = vi.fn<typeof confirmInWindow>(async () => false);
    installProviderImportDialog(confirm);
    const event = makeEvent();
    const doc = { id: 'doc-race', signal: new AbortController().signal };
    const first = Promise.withResolvers<unknown>();
    const second = Promise.withResolvers<unknown>();

    const p1 = observeProviderImportChannel(doc, 'maker:provider:import:preview', ['draft-race', 'conn-a'], () => first.promise);
    const p2 = observeProviderImportChannel(doc, 'maker:provider:import:preview', ['draft-race', 'conn-b'], () => second.promise);
    second.resolve({
      importId: 'draft-race',
      kind: 'custom',
      name: 'Second',
      existingProviderName: 'Beta AI',
      providerId: 'conn-b',
      action: 'update',
    });
    await p2;
    first.resolve({
      importId: 'draft-race',
      kind: 'custom',
      name: 'First',
      existingProviderName: 'Alpha AI',
      providerId: 'conn-a',
      action: 'update',
    });
    await p1;

    await expect(
      invokeProviderImport(
        event,
        doc,
        'maker:provider:import:confirm',
        ['draft-race', 'conn-b'],
        async () => ({ ticket: 't-race', providerId: 'conn-b', action: 'update' }),
      ),
    ).rejects.toThrow(/Import not confirmed/);
    expect(confirm.mock.calls.at(-1)![1].detail).toBe('Beta AI');
  });

  it('uses preview display name for create interrupt confirmation', async () => {
    const confirm = vi.fn<typeof confirmInWindow>(async () => false);
    installProviderImportDialog(confirm);
    const event = makeEvent();
    const doc = { id: 'doc-create', signal: new AbortController().signal };

    await observeProviderImportChannel(
      doc,
      'maker:provider:import:preview',
      ['draft-create', null],
      async () => ({
        importId: 'draft-create',
        kind: 'custom',
        name: 'Example AI',
        providerId: 'example-ai-08558eef',
        action: 'create',
      }),
    );

    await expect(
      invokeProviderImport(
        event,
        doc,
        'maker:provider:import:confirm',
        ['draft-create', undefined, true],
        async () => ({ ticket: 't-create', providerId: 'example-ai-08558eef', action: 'create' }),
      ),
    ).rejects.toThrow(/Import not confirmed/);

    const options = confirm.mock.calls.at(-1)![1];
    const expectedMessage = state.mainI18n!
      .t('settings.providers.import.action.create')
      .replace('{{name}}', () => 'Example AI');
    expect(options.title).toBe(expectedMessage);
    expect(options.message).toBe(expectedMessage);
    expect(options.detail).toBe(
      `Example AI\n\n${state.mainI18n!.t('settings.providers.custom.imageGenerationReload.description')}`,
    );
    expect(options.confirmText).toBe(
      state.mainI18n!.t('settings.providers.custom.imageGenerationReload.interrupt'),
    );
    expect(options.confirmVariant).toBe('destructive');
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
