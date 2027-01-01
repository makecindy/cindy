import assert from 'node:assert/strict';

const REASONS = [
  'HOST_PROFILE_IN_USE_BY_DESKTOP',
  'HOST_ACCOUNT_MISMATCH',
  'HOST_DATABASE_LOCKED',
  'HOST_DATABASE_UNAVAILABLE',
  'HOST_SIGN_IN_SERVICE_UNREACHABLE',
  'HOST_SIGN_IN_UNREADABLE',
  'HOST_START_FAILED',
];

export default {
  name: 'login-host-unavailable',
  entry: './fixture.tsx',
  viewport: { width: 1040, height: 760 },
  real: 'LoginPage, LoginStage, the error panel for a Host that did not start, and its localized reasons',
  notCovered: 'The Host auth state and the window refusal are replaced by a synthetic reason; their behaviour is covered by vitest',
  stubs: {
    'src/renderer/hooks/useLogin': `export const useLogin = () => ({
      isLoading: false, errorCode: null, loginState: { step: 'entry' },
      hostUnavailableReason: window.__uiPage.ctx.data.reason,
      hostUnavailableHasMultipleAccounts: window.__uiPage.ctx.data.hasMultipleAccounts === true,
      dispatch: async () => false, dispatchWithResult: async () => ({ success: false, code: null }),
      clearError: () => {},
    });`,
  },
  cases: {
    ...Object.fromEntries(REASONS.map(reason => [
      reason === 'HOST_DATABASE_UNAVAILABLE' ? 'default' : reason.toLowerCase().replaceAll('_', '-'),
      { about: `The Host did not start: ${reason}`, data: { reason } },
    ])),
    'host-sign-in-unreadable-multi': {
      about: 'The Host could not read the saved sign-in with multiple saved accounts',
      data: { reason: 'HOST_SIGN_IN_UNREADABLE', hasMultipleAccounts: true },
    },
  },
  async check(page, ui) {
    const panel = page.getByTestId('login-panel-host-unavailable');
    await panel.waitFor();
    const isUnreadable = ui.case === 'host-sign-in-unreadable' || ui.case === 'host-sign-in-unreadable-multi';
    const waitsForNetwork = ui.case === 'host-sign-in-service-unreachable';
    const titleKey = isUnreadable
      ? 'login.hostUnavailable.reasons.HOST_SIGN_IN_UNREADABLE.title'
      : waitsForNetwork ? 'login.recoveringTitle' : 'login.hostUnavailable.title';
    await page.getByText(await ui.t(titleKey), { exact: true }).waitFor();
    if (waitsForNetwork) await panel.getByText(await ui.t('login.recoveringSubtitle')).waitFor();
    if (ui.case === 'host-sign-in-unreadable-multi') {
      await page.getByText(await ui.t('login.hostUnavailable.reasons.HOST_SIGN_IN_UNREADABLE.multipleAccounts')).waitFor();
    }
    assert.equal(await page.getByTestId('login-skip-entry').count(), 0);
    assert.equal(await page.getByTestId('login-local-mode').count(), 0);
    const expectedButtons = ui.case === 'host-profile-in-use-by-desktop' ? 0 : 1;
    assert.equal(await panel.getByRole('button').count(), expectedButtons);
    await ui.capture('panel', { locator: panel });
  },
};
