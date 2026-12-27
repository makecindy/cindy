// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDeleteScheduleWithSessions } from '../useDeleteScheduleWithSessions';
import { discardDraft, getDraft, plainTextToTiptapDoc, saveDraft } from '@/lib/composerDraftStore';
import * as sessionService from '@/lib/sessionService';
import { toast } from '@/lib/toast';

const { logError } = vi.hoisted(() => ({ logError: vi.fn() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/sessionService', () => ({ update: vi.fn() }));
vi.mock('@/lib/makerChatStore', () => ({ makerChatStore: { closeSessionQuery: vi.fn(), purgeSession: vi.fn() } }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ error: logError, warn: vi.fn(), info: vi.fn(), debug: vi.fn(), trace: vi.fn(), fatal: vi.fn() }),
}));
const cleanupAttachments = vi.fn();
const deleteSchedule = vi.fn();
const stagedPath = 'synthetic-9794-schedule.bin';
const draft = { text: plainTextToTiptapDoc('unsent schedule text'), attachments: [{
  id: 'attachment', name: 'notes.txt', path: stagedPath, ext: 'txt', size: 5,
  category: 'text' as const, mimeType: 'text/plain',
}] };

beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    cleanupStagedChatAttachments: cleanupAttachments.mockResolvedValue(undefined),
    cleanupSessionImages: vi.fn(async () => undefined),
    maker: { schedule: {
      list: vi.fn(async () => []), listRuns: vi.fn(async () => [{ sessionId: 'generated' }]),
      getInflightCount: vi.fn(async () => 0), delete: deleteSchedule.mockResolvedValue(undefined),
    } },
  } });
  discardDraft('generated');
  cleanupAttachments.mockClear();
  vi.mocked(sessionService.update).mockResolvedValue(undefined as never);
});
afterEach(() => { discardDraft('generated'); cleanup(); });

describe('deleting automation with generated drafts', () => {
  it.each(['archive', 'delete', 'keep', 'failed archive'] as const)(
    'preserves drafts except on confirmed session deletion: %s', async (choice) => {
      saveDraft('generated', draft);
      const onDeleted = vi.fn();
      const { result } = renderHook(() => useDeleteScheduleWithSessions({ onDeleted }));
      await act(async () => { result.current.requestDeleteSchedule({ id: 'schedule', name: 'test' }); });
      const disposition = choice === 'failed archive' ? 'archive' : choice;
      await act(async () => { result.current.deleteScheduleDialog.props.onDispositionChange(disposition); });
      if (choice === 'failed archive') vi.mocked(sessionService.update).mockRejectedValueOnce(new Error('write failed'));
      await act(async () => { await result.current.deleteScheduleDialog.props.onConfirm(); });
      expect(deleteSchedule).toHaveBeenCalledWith('schedule');
      expect(onDeleted).toHaveBeenCalledWith(expect.objectContaining({
        disposition, failedSessionIds: choice === 'failed archive' ? ['generated'] : [],
      }));
      if (choice === 'delete') {
        expect(getDraft('generated')).toBeUndefined();
        expect(cleanupAttachments).toHaveBeenCalledWith([stagedPath]);
      } else {
        expect(getDraft('generated')).toEqual(draft);
        expect(cleanupAttachments).not.toHaveBeenCalled();
      }
      if (disposition === 'keep') expect(sessionService.update).not.toHaveBeenCalled();
      else expect(sessionService.update).toHaveBeenCalledWith('generated',
        disposition === 'archive' ? { status: 'archived', pinnedAt: null } : { status: 'deleted' });
      if (choice === 'failed archive') {
        expect(toast.error).toHaveBeenCalledWith('scheduler.deleteDialog.sessionUpdatePartial');
        expect(toast.success).not.toHaveBeenCalled();
      } else {
        expect(toast.success).toHaveBeenCalledWith('scheduler.toast.deleted');
      }
    },
  );
  it('keeps deletion success when onDeleted rejects after the record is removed', async () => {
    const onDeleted = vi.fn().mockRejectedValueOnce(new Error('refresh failed'));
    const { result } = renderHook(() => useDeleteScheduleWithSessions({ onDeleted }));
    await act(async () => { result.current.requestDeleteSchedule({ id: 'schedule', name: 'test' }); });
    await act(async () => { await result.current.deleteScheduleDialog.props.onConfirm(); });
    expect(deleteSchedule).toHaveBeenCalledWith('schedule');
    expect(onDeleted).toHaveBeenCalledTimes(1);
    expect(result.current.deleteScheduleDialog.props.open).toBe(false);
    expect(toast.success).toHaveBeenCalledWith('scheduler.toast.deleted');
    expect(toast.error).not.toHaveBeenCalled();
    expect(logError).toHaveBeenCalled();
  });
  it('reports failure and keeps the dialog open when deleting the record fails', async () => {
    deleteSchedule.mockRejectedValueOnce(new Error('delete failed'));
    const onDeleted = vi.fn();
    const { result } = renderHook(() => useDeleteScheduleWithSessions({ onDeleted }));
    await act(async () => { result.current.requestDeleteSchedule({ id: 'schedule', name: 'test' }); });
    await act(async () => { await result.current.deleteScheduleDialog.props.onConfirm(); });
    expect(toast.error).toHaveBeenCalledWith('scheduler.toast.deleteFailed');
    expect(toast.success).not.toHaveBeenCalled();
    expect(result.current.deleteScheduleDialog.props.open).toBe(true);
    expect(onDeleted).not.toHaveBeenCalled();
  });
  it('cancel leaves the automation and draft intact', async () => {
    saveDraft('generated', draft);
    const { result } = renderHook(() => useDeleteScheduleWithSessions());
    await act(async () => { result.current.requestDeleteSchedule({ id: 'schedule', name: 'test' }); });
    await act(async () => { result.current.deleteScheduleDialog.props.onCancel(); });
    expect(getDraft('generated')).toEqual(draft);
    expect(deleteSchedule).not.toHaveBeenCalled();
    expect(cleanupAttachments).not.toHaveBeenCalled();
  });
});
