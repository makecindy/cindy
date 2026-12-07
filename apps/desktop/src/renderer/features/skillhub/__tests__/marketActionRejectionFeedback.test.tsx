/** @vitest-environment jsdom */
// Test value: a Host that refuses destructive SkillHub management must surface the
// localized failure in the window, not reject silently. The real hook/dialog callbacks
// and the real market error mapping run; only IPC, confirm, auth and toasts are faked.
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n, SUPPORTED_LOCALES } from '@/i18n';
import { createIpcError } from '../../../../shared/ipc-errors';

const io = vi.hoisted(() => ({
  error: vi.fn(),
  success: vi.fn(),
  confirm: vi.fn(),
  reload: vi.fn(),
  refreshed: vi.fn(),
}));

vi.mock('@/lib/toast', () => ({ toast: { error: io.error, success: io.success } }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: io.confirm }),
}));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'fixture-user', membershipKind: 'personal', orgSlug: null } }),
}));
vi.mock('../hooks/useSkillhub', () => ({ refresh: io.refreshed }));
vi.mock('../hooks/useSkillhubIdentityPolicy', () => ({
  useSkillhubIdentityPolicy: () => ({
    canWrite: true,
    ownerType: 'personal',
    allowedVisibilities: ['PUBLIC', 'PRIVATE'],
    readOnlyReason: null,
  }),
}));
vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return { ...actual, useTranslation: () => ({ t: (key: string) => i18n.t(key) }) };
});

import { useMarketManagement } from '../hooks/useMarketManagement';
import { VisibilityEditorDialog } from '../components/VisibilityEditorDialog';

const skill = {
  name: 'fixture-skill',
  displayName: 'Fixture Skill',
  canManage: true,
} as never;

beforeAll(async () => {
  await i18n.loadLanguages([...SUPPORTED_LOCALES]);
  await i18n.changeLanguage('zh-CN');
});

beforeEach(() => {
  io.error.mockReset();
  io.success.mockReset();
  io.confirm.mockReset();
  io.reload.mockReset();
  io.confirm.mockResolvedValue(true);
});

describe('SkillHub management IPC rejections', () => {
  it('shows one localized toast when delete rejects and ignores a double click', async () => {
    const pending = Promise.withResolvers<never>();
    const deletePublished = vi.fn(() => pending.promise);
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { skillhub: { deletePublished } },
    });

    const { result } = renderHook(() => useMarketManagement({ active: true, reload: io.reload, onClone: vi.fn() }));
    render(
      <button type="button" onClick={() => result.current.handleManageAction(skill, 'delete')}>
        delete
      </button>,
    );
    const trigger = screen.getByRole('button', { name: 'delete' });
    fireEvent.click(trigger);
    fireEvent.click(trigger);
    await waitFor(() => expect(deletePublished).toHaveBeenCalledTimes(1));
    await act(async () => {
      pending.reject(createIpcError('UNSUPPORTED_CAPABILITY', 'Client mode does not support deleting published Skills yet'));
    });

    await waitFor(() => expect(io.error).toHaveBeenCalledTimes(1));
    expect(io.error).toHaveBeenCalledWith(i18n.t('skillhub.marketErrors.unsupportedCapability'));
    expect(io.success).not.toHaveBeenCalled();
  });

  it('shows one localized toast when visibility save rejects and ignores a double click', async () => {
    const setPublishedVisibility = vi.fn(() => Promise.reject(
      createIpcError('UNSUPPORTED_CAPABILITY', 'Client mode does not support changing Skill visibility yet'),
    ));
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { skillhub: { setPublishedVisibility } },
    });

    render(
      <VisibilityEditorDialog
        open
        skillName="fixture-skill"
        currentTier="private"
        onOpenChange={() => {}}
        onSaved={() => {}}
        onUnconfirmed={() => {}}
      />,
    );
    const save = await screen.findByRole('button', { name: i18n.t('skillhub.visibilityEditor.save') });
    fireEvent.click(save);
    fireEvent.click(save);

    await waitFor(() => expect(io.error).toHaveBeenCalledTimes(1));
    expect(io.error).toHaveBeenCalledWith(i18n.t('skillhub.marketErrors.unsupportedCapability'));
  });

  it('shows the unconfirmed-result copy when the Host cannot prove the deletion', async () => {
    const deletePublished = vi.fn().mockResolvedValue({
      success: false,
      error: 'The deletion result is unknown; refresh the market before retrying',
      errorCode: 'REMOTE_RESULT_UNKNOWN',
    });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { skillhub: { deletePublished } },
    });

    const { result } = renderHook(() => useMarketManagement({ active: true, reload: io.reload, onClone: vi.fn() }));
    await act(async () => { result.current.handleManageAction(skill, 'delete'); });

    await waitFor(() => expect(io.error).toHaveBeenCalledTimes(1));
    expect(io.error).toHaveBeenCalledWith(i18n.t('skillhub.marketErrors.resultUnknown'));
    expect(io.success).not.toHaveBeenCalled();
    expect(io.reload).toHaveBeenCalledTimes(1);
    expect(deletePublished).toHaveBeenCalledTimes(1);
  });

  it('refreshes an unconfirmed visibility save without reporting success or sending it again', async () => {
    const onUnconfirmed = vi.fn();
    const onSaved = vi.fn();
    const setPublishedVisibility = vi.fn().mockRejectedValue(createIpcError('RESULT_UNKNOWN', 'Reply missing'));
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { skillhub: { setPublishedVisibility } },
    });
    render(<VisibilityEditorDialog open skillName="fixture-skill" currentTier="private"
      onOpenChange={() => {}} onSaved={onSaved} onUnconfirmed={onUnconfirmed} />);
    fireEvent.click(await screen.findByRole('button', { name: i18n.t('skillhub.visibilityEditor.save') }));
    await waitFor(() => expect(onUnconfirmed).toHaveBeenCalledOnce());
    expect(io.error).toHaveBeenCalledWith(i18n.t('skillhub.marketErrors.resultUnknown'));
    expect(onSaved).not.toHaveBeenCalled();
    expect(setPublishedVisibility).toHaveBeenCalledOnce();
  });

  it('keeps the standalone success path unchanged', async () => {
    const deletePublished = vi.fn().mockResolvedValue({ success: true, result: {} });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { skillhub: { deletePublished } },
    });

    const { result } = renderHook(() => useMarketManagement({ active: true, reload: io.reload, onClone: vi.fn() }));
    await act(async () => { result.current.handleManageAction(skill, 'delete'); });

    await waitFor(() => expect(io.success).toHaveBeenCalledTimes(1));
    expect(io.error).not.toHaveBeenCalled();
    expect(io.reload).toHaveBeenCalled();
  });
});
