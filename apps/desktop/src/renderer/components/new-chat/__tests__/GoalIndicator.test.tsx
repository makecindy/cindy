// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import i18next from 'i18next';
import { afterEach, expect, it, vi } from 'vitest';
import enCommon from '../../../i18n/locales/en/common.json';
import { createIpcError } from '../../../../shared/ipc-errors';
import { useGoalStatus } from '@/hooks/useGoalStatus';
import { goalApiFor } from '@/lib/makerTransport';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { resolveGoalIpcErrorMessage } from '@/lib/remoteCapabilityNotices';
import { toast } from '@/lib/toast';
import { GoalIndicator } from '../GoalIndicator';

vi.mock('react-i18next', async () => {
  const { default: locale } = await import('../../../i18n/locales/en/common.json');
  const hasLocaleKey = (key: string): boolean => {
    let cursor: unknown = locale;
    for (const part of key.split('.')) {
      if (!cursor || typeof cursor !== 'object' || !(part in cursor)) return false;
      cursor = (cursor as Record<string, unknown>)[part];
    }
    return typeof cursor === 'string';
  };
  return {
    useTranslation: () => ({
      t: (key: string, options?: { defaultValue?: string }) =>
        hasLocaleKey(key)
          ? key
          : key.startsWith('ipcError.') && key !== 'ipcError.INTERNAL'
            ? 'ipcError.INTERNAL'
            : (options?.defaultValue ?? key),
      i18n: { exists: hasLocaleKey },
    }),
  };
});
vi.mock('@/hooks/useGoalStatus', () => ({ useGoalStatus: vi.fn() }));
vi.mock('@/lib/makerTransport', () => ({ goalApiFor: vi.fn(), readBackgroundTaskOutputTailFor: vi.fn() }));
vi.mock('@/features/device-link/stickySessionOrigin', () => ({ getStickySessionDeviceId: vi.fn() }));
vi.mock('@/lib/toast', () => ({
  toast: {
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
  },
}));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

function sampleGoal(status: GoalStatusPayload['status'] = 'active'): GoalStatusPayload {
  return {
    sessionId: 'goal-session',
    objective: 'Finish Batch 4F checks',
    status,
    turnsUsed: 1,
    tokensUsed: 100,
    maxTurns: 10,
    noProgressLimit: 3,
    budgetTokens: null,
    usageResetAt: null,
    startedAt: Date.now() - 5_000,
    lastReason: null,
  };
}

function mockGoalApi(overrides: Partial<ReturnType<typeof goalApiFor>> = {}) {
  const api = {
    setGoal: vi.fn().mockResolvedValue({ ok: true }),
    clearGoal: vi.fn().mockResolvedValue({ ok: true }),
    pauseGoal: vi.fn().mockResolvedValue({ ok: true }),
    resumeGoal: vi.fn().mockResolvedValue({ ok: true }),
    updateGoal: vi.fn().mockResolvedValue({ ok: true }),
    getGoalStatus: vi.fn().mockResolvedValue(null),
    ...overrides,
  };
  vi.mocked(goalApiFor).mockReturnValue(api);
  return api;
}

// #15924 Batch 4F-1: GoalIndicator renders in Host client mode while maker:goal:update
// remains an unsupported fallback; GoalEditor previously exposed raw Electron/IPC strings.
// Minimal input: open editor and submit against typed IPC errors; component/unit tier.
it.each([
  [
    'local client mode unsupported',
    undefined,
    new Error("Error invoking remote method 'maker:goal:update': Error: [UNSUPPORTED_CAPABILITY] Capability 'maker:goal:update' is not available in Host client mode"),
    'logic.errors.remoteCapabilityUnavailable',
    /Error invoking remote method|\[UNSUPPORTED_CAPABILITY\]|Host client mode/,
  ],
  [
    'remote channel not allowed',
    'remote-device',
    createIpcError('DEVICE_LINK_CHANNEL_NOT_ALLOWED', "channel 'maker:goal:update' not allowed remotely"),
    'logic.errors.remoteCapabilityUnavailable',
    /DEVICE_LINK_CHANNEL_NOT_ALLOWED|not allowed remotely/,
  ],
  [
    'local precondition failed',
    undefined,
    new Error("Error invoking remote method 'maker:goal:update': Error: [PRECONDITION_FAILED] goal changed"),
    'ipcError.PRECONDITION_FAILED',
    /Error invoking remote method|\[PRECONDITION_FAILED\]|goal changed/,
  ],
  [
    'local unmapped ipc error falls back to editGoal.failed rather than ipcError.INTERNAL',
    undefined,
    new Error("Error invoking remote method 'maker:goal:update': Error: [GOAL_NOT_FOUND] goal not found"),
    'goal.editGoal.failed',
    /ipcError\.GOAL_NOT_FOUND|ipcError\.INTERNAL|Error invoking remote method|goal not found/,
  ],
])('localizes GoalEditor update failures: %s', async (_label, remoteDevice, error, expected, forbidden) => {
  vi.mocked(useGoalStatus).mockReturnValue(sampleGoal('active'));
  vi.mocked(getStickySessionDeviceId).mockReturnValue(remoteDevice);
  const api = mockGoalApi({ updateGoal: vi.fn().mockRejectedValue(error) });

  render(<GoalIndicator sessionId="goal-session" />);
  fireEvent.click(screen.getByRole('button', { name: 'goal.editGoal.trigger' }));
  fireEvent.click(await screen.findByRole('button', { name: 'goal.editGoal.save' }));

  expect(await screen.findByText(expected)).toBeTruthy();
  expect(screen.queryByText(forbidden)).toBeNull();
  expect(api.updateGoal).toHaveBeenCalledOnce();
});

// #15924 Batch 4F-1: pause/resume/clear buttons previously ignored rejections with bare
// `void goalApiFor(...)`, causing unhandled Promise rejections and silent failures when
// Host client mode returns UNSUPPORTED_CAPABILITY or remote devices reject the channel.
// Minimal input: one rejected action per button; component/unit tier.
it.each([
  [
    'pause in client mode',
    'active' as const,
    'goal.pause',
    'pauseGoal' as const,
    undefined,
    new Error("Error invoking remote method 'maker:goal:pause': Error: [UNSUPPORTED_CAPABILITY] Capability 'maker:goal:pause' is not available in Host client mode"),
    'logic.errors.remoteCapabilityUnavailable',
  ],
  [
    'resume in client mode',
    'paused' as const,
    'goal.resume',
    'resumeGoal' as const,
    undefined,
    new Error("Error invoking remote method 'maker:goal:resume': Error: [UNSUPPORTED_CAPABILITY] Capability 'maker:goal:resume' is not available in Host client mode"),
    'logic.errors.remoteCapabilityUnavailable',
  ],
  [
    'clear in client mode',
    'active' as const,
    'goal.clear',
    'clearGoal' as const,
    undefined,
    new Error("Error invoking remote method 'maker:goal:clear': Error: [UNSUPPORTED_CAPABILITY] Capability 'maker:goal:clear' is not available in Host client mode"),
    'logic.errors.remoteCapabilityUnavailable',
  ],
  [
    'remote clear not allowed',
    'active' as const,
    'goal.clear',
    'clearGoal' as const,
    'remote-device',
    createIpcError('DEVICE_LINK_CHANNEL_NOT_ALLOWED', "channel 'maker:goal:clear' not allowed remotely"),
    'logic.errors.remoteCapabilityUnavailable',
  ],
  [
    'local resume profile hold',
    'paused' as const,
    'goal.resume',
    'resumeGoal' as const,
    undefined,
    new Error("Error invoking remote method 'maker:goal:resume': Error: [PRECONDITION_FAILED] HOST_PROFILE_IN_USE_BY_DESKTOP: desktop holds profile"),
    'logic.errors.hostProfileInUseByDesktopRetry',
  ],
  [
    'local pause unmapped ipc code falls back to ipcError.INTERNAL',
    'active' as const,
    'goal.pause',
    'pauseGoal' as const,
    undefined,
    new Error("Error invoking remote method 'maker:goal:pause': Error: [GOAL_NOT_FOUND] goal not found"),
    'ipcError.INTERNAL',
  ],
])('catches GoalIndicator action rejection and shows localized toast: %s', async (
  _label,
  status,
  buttonLabel,
  method,
  remoteDevice,
  error,
  expectedToast,
) => {
  vi.mocked(useGoalStatus).mockReturnValue(sampleGoal(status));
  vi.mocked(getStickySessionDeviceId).mockReturnValue(remoteDevice);
  const action = vi.fn().mockRejectedValue(error);
  mockGoalApi({ [method]: action });

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    render(<GoalIndicator sessionId="goal-session" />);
    fireEvent.click(screen.getByRole('button', { name: buttonLabel }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expectedToast));
    expect(action).toHaveBeenCalledWith('goal-session');
    expect(unhandled).toEqual([]);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

// Verify against a real i18next instance configured with desktop's parseMissingKeyHandler:
// an unmapped `ipcError.<CODE>` must still resolve to the caller's scene fallback instead of
// being hijacked into `ipcError.INTERNAL` when defaultValue is ignored by parseMissingKeyHandler.
it('uses scene fallback instead of parseMissingKeyHandler ipcError.INTERNAL for unmapped codes', async () => {
  const instance = i18next.createInstance();
  await instance.init({
    lng: 'en',
    fallbackLng: 'en',
    defaultNS: 'common',
    ns: ['common'],
    resources: { en: { common: enCommon } },
    parseMissingKeyHandler(key: string, defaultValue?: string) {
      if ((key.startsWith('ipcError.') || key.startsWith('chat.remoteError.')) && key !== 'ipcError.INTERNAL') {
        const lng = instance.resolvedLanguage || instance.language;
        const fallback =
          instance.getResource(lng, 'common', 'ipcError.INTERNAL') ??
          instance.getResource('en', 'common', 'ipcError.INTERNAL');
        if (typeof fallback === 'string') return fallback;
      }
      return defaultValue ?? key;
    },
    returnNull: false,
  });

  // Prove the production parseMissingKeyHandler trap exists when calling t() directly:
  expect(
    instance.t('ipcError.DEVICE_LINK_TIMEOUT', { defaultValue: instance.t('goal.newGoalDialog.failed') }),
  ).toBe(enCommon.ipcError.INTERNAL);

  // resolveGoalIpcErrorMessage checks exists() first, so it preserves the scene fallback:
  expect(
    resolveGoalIpcErrorMessage(
      new Error("Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_TIMEOUT] invoke timed out"),
      {
        channel: 'maker:goal:set',
        fallbackKey: 'goal.newGoalDialog.failed',
        t: (key) => instance.t(key),
        exists: (key) => instance.exists(key),
      },
    ),
  ).toBe(enCommon.goal.newGoalDialog.failed);

  expect(
    resolveGoalIpcErrorMessage(
      new Error("Error invoking remote method 'maker:goal:set': Error: [PRECONDITION_FAILED] goal changed"),
      {
        channel: 'maker:goal:set',
        fallbackKey: 'goal.newGoalDialog.failed',
        t: (key) => instance.t(key),
        exists: (key) => instance.exists(key),
      },
    ),
  ).toBe(enCommon.ipcError.PRECONDITION_FAILED);
});
