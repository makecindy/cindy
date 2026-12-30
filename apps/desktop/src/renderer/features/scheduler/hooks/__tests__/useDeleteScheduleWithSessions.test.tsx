// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDeleteScheduleWithSessions } from '../useDeleteScheduleWithSessions';
import { discardDraft, getDraft, plainTextToTiptapDoc, saveDraft } from '@/lib/composerDraftStore';
import * as sessionService from '@/lib/sessionService';
import { toast } from '@/lib/toast';

const { logError, logWarn } = vi.hoisted(() => ({ logError: vi.fn(), logWarn: vi.fn() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/sessionService', () => ({ update: vi.fn(), patchMeta: vi.fn() }));
vi.mock('@/lib/makerChatStore', () => ({ makerChatStore: { closeSessionQuery: vi.fn(), purgeSession: vi.fn() } }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ error: logError, warn: logWarn, info: vi.fn(), debug: vi.fn(), trace: vi.fn(), fatal: vi.fn() }),
}));
const cleanupAttachments = vi.fn();
const deleteSchedule = vi.fn();
const listSchedules = vi.fn();
const listRuns = vi.fn();
const getInflightCount = vi.fn();
const localGet = vi.fn();
const localGetMany = vi.fn();
const deviceLinkInvoke = vi.fn();
const stagedPath = 'synthetic-9794-schedule.bin';
const draft = { text: plainTextToTiptapDoc('unsent schedule text'), attachments: [{
  id: 'attachment', name: 'notes.txt', path: stagedPath, ext: 'txt', size: 5,
  category: 'text' as const, mimeType: 'text/plain',
}] };

function makeSession(
  id: string,
  overrides: Partial<{
    title: string;
    source: string;
    status: 'active' | 'archived' | 'deleted';
  }> = {},
) {
  return {
    id,
    title: overrides.title ?? '[Schedule] Daily check',
    workingDir: null,
    model: 'claude-sonnet-4-6',
    status: overrides.status ?? 'active',
    agentKind: 'cc',
    source: overrides.source ?? 'scheduler',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    _count: { messages: 2 },
  };
}

let nowMs = 1_700_000_000_000;

beforeEach(() => {
  vi.clearAllMocks();
  nowMs += 60_000;
  vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
  listSchedules.mockResolvedValue([]);
  listRuns.mockResolvedValue([{ sessionId: 'generated' }]);
  getInflightCount.mockResolvedValue(0);
  deleteSchedule.mockResolvedValue(undefined);
  localGetMany.mockImplementation(async (ids: string[]) =>
    ids.filter((id) => id === 'generated').map((id) => makeSession(id)),
  );
  localGet.mockRejectedValue(new Error('[NOT_FOUND] missing'));
  deviceLinkInvoke.mockResolvedValue([]);
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    cleanupStagedChatAttachments: cleanupAttachments.mockResolvedValue(undefined),
    cleanupSessionImages: vi.fn(async () => undefined),
    localDb: { sessions: { get: localGet, getMany: localGetMany } },
    deviceLink: { invoke: deviceLinkInvoke },
    maker: { schedule: {
      list: listSchedules, listRuns,
      getInflightCount, delete: deleteSchedule,
    } },
  } });
  discardDraft('generated');
  cleanupAttachments.mockClear();
  vi.mocked(sessionService.update).mockResolvedValue(undefined as never);
  vi.mocked(sessionService.patchMeta).mockResolvedValue(undefined as never);
});
afterEach(() => { discardDraft('generated'); vi.restoreAllMocks(); cleanup(); });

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

describe('filtering generated sessions before archive or delete', () => {
  it.each(['archive', 'delete'] as const)(
    'excludes formerly bound user sessions and already-deleted sessions while keeping confirmed generated ones: %s',
    async (disposition) => {
      listRuns.mockResolvedValue([
        { sessionId: 'user-former' },
        { sessionId: 'gen-renamed' },
        { sessionId: 'gen-legacy' },
        { sessionId: 'gen-deleted' },
      ]);
      const rows = new Map([
        ['user-former', makeSession('user-former', { source: 'desktop', title: 'My feature task' })],
        ['gen-renamed', makeSession('gen-renamed', { source: 'scheduler', title: 'Renamed automation' })],
        ['gen-legacy', makeSession('gen-legacy', { source: 'desktop', title: '[Schedule] Legacy run' })],
        ['gen-deleted', makeSession('gen-deleted', { source: 'scheduler', status: 'deleted' })],
      ]);
      localGetMany.mockImplementation(async (ids: string[]) =>
        ids.map((id) => rows.get(id)).filter((row): row is ReturnType<typeof makeSession> => Boolean(row)),
      );
      const onDeleted = vi.fn();
      const { result } = renderHook(() => useDeleteScheduleWithSessions({ onDeleted }));
      await act(async () => {
        result.current.requestDeleteSchedule({ id: 'schedule', name: 'test', targetSessionId: '' });
      });
      expect(result.current.deleteScheduleDialog.props.sessionCount).toBe(2);
      await act(async () => {
        result.current.deleteScheduleDialog.props.onDispositionChange(disposition);
      });
      await act(async () => {
        await result.current.deleteScheduleDialog.props.onConfirm();
      });
      const expectedPatch = disposition === 'archive'
        ? { status: 'archived', pinnedAt: null }
        : { status: 'deleted' };
      expect(sessionService.update).toHaveBeenCalledTimes(2);
      expect(sessionService.update).toHaveBeenCalledWith('gen-renamed', expectedPatch);
      expect(sessionService.update).toHaveBeenCalledWith('gen-legacy', expectedPatch);
      expect(sessionService.update).not.toHaveBeenCalledWith('user-former', expect.anything());
      expect(sessionService.update).not.toHaveBeenCalledWith('gen-deleted', expect.anything());
      expect(onDeleted).toHaveBeenCalledWith(expect.objectContaining({
        disposition,
        sessionIds: ['gen-renamed', 'gen-legacy'],
        affectedSessionIds: ['gen-renamed', 'gen-legacy'],
        failedSessionIds: [],
      }));
    },
  );

  it.each(['archive', 'delete'] as const)(
    'protects a bound user session when deleting from sidebar and listing schedules fails: %s',
    async (disposition) => {
      listSchedules.mockRejectedValue(new Error('schedule list unavailable'));
      listRuns.mockResolvedValue([
        { sessionId: 'user-bound' },
        { sessionId: 'gen-1' },
      ]);
      const rows = new Map([
        ['user-bound', makeSession('user-bound', { source: 'desktop', title: 'User bound task' })],
        ['gen-1', makeSession('gen-1', { source: 'scheduler' })],
      ]);
      localGetMany.mockImplementation(async (ids: string[]) =>
        ids.map((id) => rows.get(id)).filter((row): row is ReturnType<typeof makeSession> => Boolean(row)),
      );
      const { result } = renderHook(() => useDeleteScheduleWithSessions());
      await act(async () => {
        result.current.requestDeleteSchedule({
          id: 'schedule',
          name: 'test',
          knownSessionIds: ['gen-1'],
        });
      });
      expect(result.current.deleteScheduleDialog.props.sessionCount).toBe(1);
      await act(async () => {
        result.current.deleteScheduleDialog.props.onDispositionChange(disposition);
      });
      await act(async () => {
        await result.current.deleteScheduleDialog.props.onConfirm();
      });
      expect(sessionService.update).toHaveBeenCalledTimes(1);
      expect(sessionService.update).toHaveBeenCalledWith(
        'gen-1',
        disposition === 'archive' ? { status: 'archived', pinnedAt: null } : { status: 'deleted' },
      );
      expect(sessionService.update).not.toHaveBeenCalledWith('user-bound', expect.anything());
    },
  );

  it('fails closed when session metadata lookup fails or a session is missing', async () => {
    listRuns.mockResolvedValue([{ sessionId: 'unknown-1' }, { sessionId: 'unknown-2' }]);
    localGetMany.mockRejectedValue(new Error('db read failed: secret-session-body-token'));
    const { result } = renderHook(() => useDeleteScheduleWithSessions());
    await act(async () => {
      result.current.requestDeleteSchedule({ id: 'schedule', name: 'test' });
    });
    expect(result.current.deleteScheduleDialog.props.sessionCount).toBe(0);
    await act(async () => {
      result.current.deleteScheduleDialog.props.onDispositionChange('delete');
    });
    await act(async () => {
      await result.current.deleteScheduleDialog.props.onConfirm();
    });
    expect(sessionService.update).not.toHaveBeenCalled();
    expect(logWarn).toHaveBeenCalledTimes(1);
    expect(logWarn).toHaveBeenCalledWith(
      '[delete schedule] generated session filter degraded',
      {
        operation: 'delete_schedule_filter_generated_sessions',
        phase: 'metadata_read',
        code: 'METADATA_READ_FAILED',
        remote: false,
        candidateCount: 2,
        skippedCount: 2,
      },
    );
    expect(JSON.stringify(logWarn.mock.calls)).not.toContain('secret-session-body-token');

    logWarn.mockClear();
    vi.mocked(sessionService.update).mockClear();
    listRuns.mockResolvedValue([{ sessionId: 'missing-1' }, { sessionId: 'gen-1' }]);
    localGetMany.mockResolvedValue([makeSession('gen-1', { source: 'scheduler' })]);
    await act(async () => {
      result.current.requestDeleteSchedule({ id: 'schedule', name: 'test' });
    });
    expect(result.current.deleteScheduleDialog.props.sessionCount).toBe(1);
    await act(async () => {
      result.current.deleteScheduleDialog.props.onDispositionChange('delete');
    });
    await act(async () => {
      await result.current.deleteScheduleDialog.props.onConfirm();
    });
    expect(sessionService.update).toHaveBeenCalledTimes(1);
    expect(sessionService.update).toHaveBeenCalledWith('gen-1', { status: 'deleted' });
    expect(logWarn).not.toHaveBeenCalled();
  });

  it.each(['archive', 'delete'] as const)(
    'filters remote device sessions by confirmed automation origin and fails closed on unknown ones: %s',
    async (disposition) => {
      deviceLinkInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === 'maker:schedule:list-runs') {
          return [
            { sessionId: 'remote-user' },
            { sessionId: 'remote-gen' },
            { sessionId: 'remote-missing' },
          ];
        }
        if (channel === 'maker:schedule:get-inflight-count') return 0;
        if (channel === 'maker:schedule:delete') return undefined;
        if (channel === 'local-db:sessions:get-many') {
          const ids = args[0] as string[];
          const rows = new Map([
            ['remote-user', makeSession('remote-user', { source: 'desktop', title: 'Remote user task' })],
            ['remote-gen', makeSession('remote-gen', { source: 'scheduler' })],
          ]);
          return ids.map((id) => rows.get(id)).filter((row): row is ReturnType<typeof makeSession> => Boolean(row));
        }
        return [];
      });
      const onDeleted = vi.fn();
      const { result } = renderHook(() => useDeleteScheduleWithSessions({ onDeleted }));
      await act(async () => {
        result.current.requestDeleteSchedule({
          id: 'remote-schedule',
          name: 'remote',
          deviceId: 'dev-remote',
          targetSessionId: '',
        });
      });
      expect(result.current.deleteScheduleDialog.props.sessionCount).toBe(1);
      await act(async () => {
        result.current.deleteScheduleDialog.props.onDispositionChange(disposition);
      });
      await act(async () => {
        await result.current.deleteScheduleDialog.props.onConfirm();
      });
      const expectedPatch = disposition === 'archive'
        ? { status: 'archived', pinnedAt: null }
        : { status: 'deleted' };
      expect(sessionService.patchMeta).toHaveBeenCalledTimes(1);
      expect(sessionService.patchMeta).toHaveBeenCalledWith(
        'remote-gen',
        expectedPatch,
        { kind: 'device-link', deviceId: 'dev-remote' },
      );
      expect(sessionService.patchMeta).not.toHaveBeenCalledWith('remote-user', expect.anything(), expect.anything());
      expect(sessionService.patchMeta).not.toHaveBeenCalledWith('remote-missing', expect.anything(), expect.anything());
      expect(onDeleted).toHaveBeenCalledWith(expect.objectContaining({
        disposition,
        sessionIds: ['remote-gen'],
        affectedSessionIds: ['remote-gen'],
      }));
    },
  );

  it('fails closed when remote session metadata lookup errors', async () => {
    deviceLinkInvoke.mockImplementation(async (_deviceId: string, channel: string) => {
      if (channel === 'maker:schedule:list-runs') return [{ sessionId: 'remote-unknown' }];
      if (channel === 'maker:schedule:get-inflight-count') return 0;
      if (channel === 'maker:schedule:delete') return undefined;
      if (channel === 'local-db:sessions:get-many') {
        throw new Error('[DEVICE_LINK_UNAVAILABLE] device link down raw-remote-payload');
      }
      return [];
    });
    const { result } = renderHook(() => useDeleteScheduleWithSessions());
    await act(async () => {
      result.current.requestDeleteSchedule({
        id: 'remote-schedule',
        name: 'remote',
        deviceId: 'dev-remote',
        targetSessionId: '',
      });
    });
    expect(result.current.deleteScheduleDialog.props.sessionCount).toBe(0);
    await act(async () => {
      result.current.deleteScheduleDialog.props.onDispositionChange('delete');
    });
    await act(async () => {
      await result.current.deleteScheduleDialog.props.onConfirm();
    });
    expect(sessionService.patchMeta).not.toHaveBeenCalled();
    expect(logWarn).toHaveBeenCalledTimes(1);
    expect(logWarn).toHaveBeenCalledWith(
      '[delete schedule] generated session filter degraded',
      {
        operation: 'delete_schedule_filter_generated_sessions',
        phase: 'metadata_read',
        code: 'DEVICE_LINK_UNAVAILABLE',
        remote: true,
        candidateCount: 1,
        skippedCount: 1,
      },
    );
    expect(JSON.stringify(logWarn.mock.calls)).not.toContain('raw-remote-payload');
    expect(JSON.stringify(logWarn.mock.calls)).not.toContain('dev-remote');
  });

  it('logs controlled diagnostics and throttles repeated filter exceptions without leaking raw error text', async () => {
    listRuns.mockResolvedValue([{ sessionId: 'gen-1' }]);
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        cleanupStagedChatAttachments: cleanupAttachments,
        cleanupSessionImages: vi.fn(async () => undefined),
        get localDb() {
          throw new Error('[INTERNAL] raw-secret-title-and-payload');
        },
        deviceLink: { invoke: deviceLinkInvoke },
        maker: {
          schedule: {
            list: listSchedules,
            listRuns,
            getInflightCount,
            delete: deleteSchedule,
          },
        },
      },
    });
    const { result } = renderHook(() => useDeleteScheduleWithSessions());
    await act(async () => {
      result.current.requestDeleteSchedule({ id: 'schedule', name: 'test', targetSessionId: '' });
    });
    expect(result.current.deleteScheduleDialog.props.sessionCount).toBe(0);
    await act(async () => {
      result.current.deleteScheduleDialog.props.onDispositionChange('delete');
    });
    await act(async () => {
      await result.current.deleteScheduleDialog.props.onConfirm();
    });
    expect(sessionService.update).not.toHaveBeenCalled();
    expect(logWarn).toHaveBeenCalledTimes(1);
    expect(logWarn).toHaveBeenCalledWith(
      '[delete schedule] generated session filter degraded',
      {
        operation: 'delete_schedule_filter_generated_sessions',
        phase: 'filter_exception',
        code: 'INTERNAL',
        remote: false,
        candidateCount: 1,
        skippedCount: 1,
      },
    );
    expect(JSON.stringify(logWarn.mock.calls)).not.toContain('raw-secret-title-and-payload');

    nowMs += 31_000;
    await act(async () => {
      result.current.requestDeleteSchedule({ id: 'schedule', name: 'test', targetSessionId: '' });
    });
    expect(result.current.deleteScheduleDialog.props.sessionCount).toBe(0);
    expect(logWarn).toHaveBeenCalledTimes(2);
  });

  it('still excludes the currently bound session even when its source is scheduler', async () => {
    listRuns.mockResolvedValue([
      { sessionId: 'bound-persistent' },
      { sessionId: 'gen-other' },
    ]);
    const rows = new Map([
      ['bound-persistent', makeSession('bound-persistent', { source: 'scheduler' })],
      ['gen-other', makeSession('gen-other', { source: 'scheduler' })],
    ]);
    localGetMany.mockImplementation(async (ids: string[]) =>
      ids.map((id) => rows.get(id)).filter((row): row is ReturnType<typeof makeSession> => Boolean(row)),
    );
    const { result } = renderHook(() => useDeleteScheduleWithSessions());
    await act(async () => {
      result.current.requestDeleteSchedule({
        id: 'schedule',
        name: 'test',
        targetSessionId: 'bound-persistent',
      });
    });
    expect(result.current.deleteScheduleDialog.props.sessionCount).toBe(1);
    await act(async () => {
      result.current.deleteScheduleDialog.props.onDispositionChange('delete');
    });
    await act(async () => {
      await result.current.deleteScheduleDialog.props.onConfirm();
    });
    expect(sessionService.update).toHaveBeenCalledTimes(1);
    expect(sessionService.update).toHaveBeenCalledWith('gen-other', { status: 'deleted' });
    expect(sessionService.update).not.toHaveBeenCalledWith('bound-persistent', expect.anything());
  });
});
