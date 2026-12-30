/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MyPluginView, PreparedPluginContribution } from '../../../../shared/pluginContributions';
import type { GhostPluginListItem } from '../lib/ghostPluginViewModel';
import { PluginPublishDialog, type PluginSubmitOptions } from '../PluginPublishDialog';
import enCommon from '../../../i18n/locales/en/common.json';
import zhCnCommon from '../../../i18n/locales/zh-CN/common.json';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { version?: string; defaultValue?: string }) =>
      options?.version ? `${key} ${options.version}` : key,
    i18n: { language: 'en', resolvedLanguage: 'en' },
  }),
}));

afterEach(cleanup);

const copy = 'settings.ghosts.contribution';
const at = '2026-10-21T00:00:00.000Z';

function preparedFixture(instanceId = 'host-ui-example', version = '1.2.5'): PreparedPluginContribution {
  return {
    preparedId: `prepared-${instanceId}-${version}`,
    instanceId,
    pluginId: null,
    ghostId: instanceId,
    name: 'Host UI Example',
    description: 'Example plugin',
    version,
    releaseNotes: 'Fix submission feedback',
    sha256: 'a'.repeat(64),
    sizeBytes: 2048,
    expiresAt: '2099-01-01T00:00:00.000Z',
    preflight: {
      subject: { authority: 'https://issuer.test', membershipId: 'member-A' },
      queriedAt: at,
      policyVersion: 2,
      target: { pluginId: null, ghostId: instanceId, version, expectedRelease: null },
      pendingRelease: null,
      blockers: [],
      actions: { canSubmit: true },
    },
  };
}

function localPluginFixture(id = 'host-ui-example', version = '1.2.5', name = 'Host UI Example'): GhostPluginListItem {
  return {
    id,
    ghostId: id,
    name,
    version,
    description: 'Example plugin',
  } as GhostPluginListItem;
}

describe('PluginPublishDialog public submission error feedback (#18561)', () => {
  it.each([
    'CONTRIBUTION_RESULT_UNCONFIRMED',
    'CONTRIBUTION_PENDING_OTHER_PACKAGE',
  ] as const)(
    'keeps inline role="alert" visible for %s even after post-failure online refresh succeeds',
    async (code) => {
      const local = localPluginFixture();
      const list = vi.fn().mockResolvedValue({ plugins: [] as MyPluginView[], nextCursor: null, queriedAt: at });
      const prepare = vi.fn(async () => preparedFixture(local.id, local.version));
      const discard = vi.fn().mockResolvedValue(undefined);
      const onSubmitUpdate = vi.fn(async (_instanceId: string, options?: PluginSubmitOptions) => {
        options?.onError?.(`${copy}.errors.${code}`);
        return false;
      });

      render(
        <MemoryRouter>
          <PluginPublishDialog
            open
            ownerKey="owner-a"
            initialInstanceId={local.id}
            onOpenChange={vi.fn()}
            onClosed={vi.fn()}
            reader={{ list, prepare, discard }}
            localPlugins={[local]}
            installedPluginCount={1}
            onSubmitUpdate={onSubmitUpdate}
          />
        </MemoryRouter>,
      );

      const dialog = screen.getByRole('dialog');
      const submitButton = await within(dialog).findByRole('button', {
        name: `${copy}.submitVersion ${local.version}`,
      });
      fireEvent.click(submitButton);

      await waitFor(() => expect(onSubmitUpdate).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(prepare).toHaveBeenCalledTimes(2));

      const alert = await within(dialog).findByRole('alert');
      expect(alert.textContent).toBe(`${copy}.errors.${code}`);
      expect(within(dialog).getByRole('button', { name: `${copy}.submitVersion ${local.version}` })).toBeTruthy();
    },
  );

  it('falls back to generic submitFailed alert when onSubmitUpdate returns false without onError', async () => {
    const local = localPluginFixture();
    const list = vi.fn().mockResolvedValue({ plugins: [] as MyPluginView[], nextCursor: null, queriedAt: at });
    const prepare = vi.fn(async () => preparedFixture(local.id, local.version));
    const discard = vi.fn().mockResolvedValue(undefined);
    const onSubmitUpdate = vi.fn().mockResolvedValue(false);

    render(
      <MemoryRouter>
        <PluginPublishDialog
          open
          ownerKey="owner-a"
          initialInstanceId={local.id}
          onOpenChange={vi.fn()}
          onClosed={vi.fn()}
          reader={{ list, prepare, discard }}
          localPlugins={[local]}
          installedPluginCount={1}
          onSubmitUpdate={onSubmitUpdate}
        />
      </MemoryRouter>,
    );

    const dialog = screen.getByRole('dialog');
    fireEvent.click(await within(dialog).findByRole('button', {
      name: `${copy}.submitVersion ${local.version}`,
    }));

    await waitFor(() => expect(prepare).toHaveBeenCalledTimes(2));
    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toBe(`${copy}.submitFailed`);
  });

  it('clears the inline submit alert permanently across A -> B -> A plugin switches and close -> reopen', async () => {
    const first = localPluginFixture('plugin-a', '1.0.0', 'Plugin A');
    const second = localPluginFixture('plugin-b', '2.0.0', 'Plugin B');
    const list = vi.fn().mockResolvedValue({ plugins: [] as MyPluginView[], nextCursor: null, queriedAt: at });
    const prepare = vi.fn(async (id: string) =>
      preparedFixture(id, id === first.id ? first.version : second.version),
    );
    const discard = vi.fn().mockResolvedValue(undefined);
    const onSubmitUpdate = vi.fn(async (_instanceId: string, options?: PluginSubmitOptions) => {
      options?.onError?.(`${copy}.errors.CONTRIBUTION_RESULT_UNCONFIRMED`);
      return false;
    });

    const renderDialog = (open: boolean) => (
      <MemoryRouter>
        <PluginPublishDialog
          open={open}
          ownerKey="owner-a"
          initialInstanceId={first.id}
          onOpenChange={vi.fn()}
          onClosed={vi.fn()}
          reader={{ list, prepare, discard }}
          localPlugins={[first, second]}
          installedPluginCount={2}
          onSubmitUpdate={onSubmitUpdate}
        />
      </MemoryRouter>
    );

    const { rerender } = render(renderDialog(true));

    const dialog = screen.getByRole('dialog');
    fireEvent.click(await within(dialog).findByRole('button', { name: `${copy}.submitVersion 1.0.0` }));
    await waitFor(() => expect(prepare).toHaveBeenCalledTimes(2));
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      `${copy}.errors.CONTRIBUTION_RESULT_UNCONFIRMED`,
    );

    fireEvent.click(within(dialog).getByRole('button', { name: 'Plugin B · 2.0.0 · plugin-b' }));
    await waitFor(() => expect(within(dialog).queryByRole('alert')).toBeNull());
    await within(dialog).findByRole('button', { name: `${copy}.submitVersion 2.0.0` });

    fireEvent.click(within(dialog).getByRole('button', { name: 'Plugin A · 1.0.0 · plugin-a' }));
    await within(dialog).findByRole('button', { name: `${copy}.submitVersion 1.0.0` });
    expect(within(dialog).queryByRole('alert')).toBeNull();

    fireEvent.click(within(dialog).getByRole('button', { name: `${copy}.submitVersion 1.0.0` }));
    await waitFor(() => expect(onSubmitUpdate).toHaveBeenCalledTimes(2));
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      `${copy}.errors.CONTRIBUTION_RESULT_UNCONFIRMED`,
    );

    rerender(renderDialog(false));
    rerender(renderDialog(true));
    const reopenedDialog = screen.getByRole('dialog');
    await within(reopenedDialog).findByRole('button', { name: `${copy}.submitVersion 1.0.0` });
    expect(within(reopenedDialog).queryByRole('alert')).toBeNull();
  });

  it('ignores a synchronous double-click and replaces submit alert with authoritative server state on refresh', async () => {
    const local = localPluginFixture();
    const pendingPlugin: MyPluginView = {
      pluginId: 'plugin-1',
      name: local.name,
      iconUrl: null,
      updatedAt: at,
      market: { state: 'not_listed', version: null, releaseId: null, reason: null },
      latestSubmission: {
        releaseId: 'rel-1',
        version: local.version,
        sha256: 'a'.repeat(64),
        revision: at,
        reviewStatus: 'pending',
        revisionState: 'current',
        submissionId: 'sub-1',
        submittedAt: at,
        reviewedAt: null,
        reason: null,
        source: 'manual',
        content: null,
      },
      actions: { submitUpdate: true, viewMarket: false },
      localInstanceId: local.id,
      localVersion: local.version,
    };
    const list = vi.fn()
      .mockResolvedValueOnce({ plugins: [] as MyPluginView[], nextCursor: null, queriedAt: at })
      .mockResolvedValueOnce({ plugins: [pendingPlugin], nextCursor: null, queriedAt: at });
    const prepare = vi.fn(async () => preparedFixture(local.id, local.version));
    const discard = vi.fn().mockResolvedValue(undefined);
    let resolveSubmit!: (ok: boolean) => void;
    const onSubmitUpdate = vi.fn((_id: string, options?: PluginSubmitOptions) => new Promise<boolean>((resolve) => {
      resolveSubmit = (ok) => {
        if (!ok) options?.onError?.(`${copy}.errors.CONTRIBUTION_RESULT_UNCONFIRMED`);
        resolve(ok);
      };
    }));

    render(
      <MemoryRouter>
        <PluginPublishDialog
          open
          ownerKey="owner-a"
          initialInstanceId={local.id}
          onOpenChange={vi.fn()}
          onClosed={vi.fn()}
          reader={{ list, prepare, discard }}
          localPlugins={[local]}
          installedPluginCount={1}
          onSubmitUpdate={onSubmitUpdate}
        />
      </MemoryRouter>,
    );

    const dialog = screen.getByRole('dialog');
    const submitButton = await within(dialog).findByRole('button', {
      name: `${copy}.submitVersion ${local.version}`,
    });
    fireEvent.click(submitButton);
    fireEvent.click(submitButton);
    expect(onSubmitUpdate).toHaveBeenCalledTimes(1);

    resolveSubmit(false);
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(within(dialog).queryByRole('alert')).toBeNull());
    expect(within(dialog).getByRole('status').textContent).toBe(`${copy}.errors.PLUGIN_PENDING_RELEASE_EXISTS`);
  });

  it('defines distinct user-facing strings for both new error codes in zh-CN and en', () => {
    const zhErrors = zhCnCommon.settings.ghosts.contribution.errors as Record<string, string>;
    const enErrors = enCommon.settings.ghosts.contribution.errors as Record<string, string>;
    for (const code of ['CONTRIBUTION_RESULT_UNCONFIRMED', 'CONTRIBUTION_PENDING_OTHER_PACKAGE'] as const) {
      expect(zhErrors[code]).toBeTruthy();
      expect(enErrors[code]).toBeTruthy();
      expect(zhErrors[code]).not.toBe(zhErrors.INTERNAL);
      expect(enErrors[code]).not.toBe(enErrors.INTERNAL);
    }
    expect(zhErrors.CONTRIBUTION_RESULT_UNCONFIRMED).not.toBe(zhErrors.CONTRIBUTION_PENDING_OTHER_PACKAGE);
    expect(enErrors.CONTRIBUTION_RESULT_UNCONFIRMED).not.toBe(enErrors.CONTRIBUTION_PENDING_OTHER_PACKAGE);
  });
});
