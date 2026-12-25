// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import { useSessionHardwareTaskActions } from '../sessionHardwareTaskActions';

const { warning, archive, preflight } = vi.hoisted(() => ({
  warning: vi.fn(), archive: vi.fn(), preflight: vi.fn(async () => 'clean'),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../../hooks/useConfirmTaskArchive', () => ({ useConfirmTaskArchive: () => async () => true }));
vi.mock('@/features/scheduler/lib/archiveScheduleWarning', () => ({ loadActiveBoundSchedules: async () => new Map() }));
vi.mock('@/hooks/useSessionRunningStatus', () => ({ useSessionRunningStatus: () => ({ runningSessionIds: new Set() }) }));
vi.mock('@/lib/toast', () => ({ toast: { warning } }));
vi.mock('@/lib/worktreeRemovalWarning', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/worktreeRemovalWarning')>(),
  resolveWorktreeRemovalPreflight: preflight,
}));
vi.mock('@/lib/sessionService', () => ({}));
vi.mock('../../hooks/useSessionLifecycleActions', () => ({
  useSessionLifecycleActions: () => ({
    async runSessionAction(id: string, action: string, options: { prepareArchive(isCurrent: () => boolean): Promise<boolean> }) {
      if (await options.prepareArchive(() => true)) archive(id, action);
    },
  }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it.each(['unsupported', 'read-error', 'unbound', 'ssh-read-error'] as const)('hardware archive handles a %s binding result before preflight', async mode => {
  const read = vi.fn();
  if (mode === 'unbound') read.mockResolvedValue({ attached: false });
  else read.mockRejectedValue(Object.assign(new Error(mode), { code: mode === 'unsupported' ? 'UNSUPPORTED_CAPABILITY' : 'INTERNAL' }));
  vi.stubGlobal('electronAPI', { hostClientMode: true, binding: { resolveSession: read } });
  const { result } = renderHook(() => useSessionHardwareTaskActions({
    session: { id: 'local-task', remoteHostId: mode === 'ssh-read-error' ? 'ssh-host' : undefined } as Session,
    remoteWritesBlocked: false,
    onRemoteWriteBlocked: vi.fn(),
  }));
  await act(() => result.current.archive());
  expect(read).toHaveBeenCalledExactlyOnceWith('local-task');
  if (mode === 'unbound') {
    expect(preflight).toHaveBeenCalledTimes(1);
    expect(archive).toHaveBeenCalledExactlyOnceWith('local-task', 'archive');
  } else {
    expect(warning).toHaveBeenCalledWith('newChat.takeoverMask.bindingUnavailable');
    expect(preflight).not.toHaveBeenCalled();
    expect(archive).not.toHaveBeenCalled();
  }
});
