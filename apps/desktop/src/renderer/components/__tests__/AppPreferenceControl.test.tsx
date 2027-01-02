// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppPreferenceRequest } from '../../../shared/appPreferenceControl';

const state = vi.hoisted(() => ({ current: true, families: ['old-local'], refresh: vi.fn(), reply: vi.fn(), runAction: vi.fn(), loadingAction: false, brokenAction: false }));
vi.mock('@/appActions', () => {
  if (state.loadingAction) state.current = false;
  if (state.brokenAction) throw new Error('chunk failed');
  return { runAppAction: state.runAction, previewAppAction: state.runAction };
});
vi.mock('@/contexts/dataOwnerGeneration', () => ({ isDataOwnerPushStampCurrent: () => state.current }));
vi.mock('@/state/modelVisibilityPrefs', () => ({ setModelVisibility: vi.fn(), resetModelVisibilities: vi.fn(), isModelEnabled: vi.fn(), isModelVisibilityCustomized: vi.fn() }));
vi.mock('@/hooks/useLocale', () => ({ useLocale: () => ({ locale: 'zh-CN' }) }));
vi.mock('@/hooks/useNotificationSettings', () => ({ useNotificationSettings: () => ({ enabled: true }) }));
vi.mock('@/hooks/useComposerSendShortcutPreference', () => ({ useComposerSendShortcutPreference: () => ({ preference: 'enter' }) }));
vi.mock('@/hooks/useLinkOpenPreference', () => ({ useLinkOpenPreference: () => ({ preference: 'external' }) }));
vi.mock('@/hooks/useStreamFadePreference', () => ({ useStreamFadePreference: () => ({ preference: 'on' }) }));
vi.mock('@/hooks/useMessageNavRailPreference', () => ({ useMessageNavRailPreference: () => ({ enabled: true }) }));
vi.mock('@/hooks/useFileBrowserPreference', () => ({ useFileBrowserPreference: () => ({ showIgnoredDirs: false }) }));
vi.mock('@/hooks/useHomeUsageDashboardPreference', () => ({ useHomeUsageDashboardPreference: () => ({ enabled: true }) }));
vi.mock('@/hooks/usePromptRecommendationPreference', () => ({ usePromptRecommendationPreference: () => ({ enabled: true }) }));

import { AppPreferenceControl } from '../AppPreferenceControl';
import { ThemeProvider, __resetLoginFirstLaunchLightGateForTest } from '../../hooks/useTheme';
import { bootstrapLocalThemesSync } from '../../themes/local-themes';
import { getThemeFamilies } from '../../themes/families';
import { themeService } from '../../themes/theme-service';
import { DEFAULT_APPEARANCE_SETTINGS } from '../../../shared/appearanceSettings';

vi.mock('../../lib/toast', () => ({ toast: { error: vi.fn() } }));
vi.mock('../../i18n', () => ({ default: { t: (key: string) => key } }));

let receive: (request: AppPreferenceRequest) => Promise<void>;
const request = (): AppPreferenceRequest => ({ requestId: 'refresh', operation: 'refresh-themes',
  ownerStamp: {} as AppPreferenceRequest['ownerStamp'], expiresAt: Date.now() + 5000 });
const payload = () => ({ success: true as const, diagnostics: [], themes: state.families.map(id => ({
  id, name: id, type: 'light' as const, colors: {},
})) });
beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('theme', 'system');
  localStorage.setItem('theme.familyId', 'old-local');
  __resetLoginFirstLaunchLightGateForTest();
  state.current = true;
  state.loadingAction = false;
  state.brokenAction = false;
  state.runAction.mockReset();
  state.families = ['old-local'];
  state.reply.mockReset();
  state.refresh.mockReset();
  window.electronAPI = { localThemes: {
    listSync: payload, list: state.refresh, onChanged: () => () => {},
  }, appPreferenceControl: {
    onSettingsChanged: () => () => {},
    onRequest: (listener: typeof receive) => { receive = listener; return () => {}; }, reply: state.reply,
  } } as never;
  bootstrapLocalThemesSync();
  render(<ThemeProvider syncWindowVibrancy={false}><AppPreferenceControl /></ThemeProvider>);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('theme refresh confirmation', () => {
  it('applies an Agent selection through the original setters and confirms browser storage', async () => {
    const input = { ...request(), operation: 'update' as const, patch: { theme: 'dark' as const, themeFamily: 'default' } };
    let pending!: Promise<void>;
    act(() => { pending = receive(input); });
    expect(state.reply).toHaveBeenCalledTimes(1);
    await pending;
    expect(state.reply).toHaveBeenCalledWith(expect.objectContaining({ ok: true,
      state: expect.objectContaining({ theme: 'dark', themeFamily: 'default' }) }));
    expect(localStorage.getItem('theme')).toBe('dark');
    expect(localStorage.getItem('theme.familyId')).toBe('default');
  });

  it('applies nothing from a change read before this window saved a newer value', async () => {
    await act(async () => { await receive({ ...request(), requestId: 'read', operation: 'get' }); });
    const read = state.reply.mock.calls[0]![0].state.theme as 'system' | 'light' | 'dark';
    const stale = read === 'light' ? 'dark' as const : 'light' as const;
    state.reply.mockClear();
    await act(async () => { await receive({ ...request(), requestId: 'stale', operation: 'update', patch: { theme: 'dark' }, expected: { theme: stale } }); });
    expect(state.reply).toHaveBeenCalledExactlyOnceWith({ requestId: 'stale', ok: false, code: 'CONFLICT' });
    expect(localStorage.getItem('theme')).not.toBe('dark');
    await act(async () => { await receive({ ...request(), requestId: 'current', operation: 'update', patch: { theme: 'dark' }, expected: { theme: read } }); });
    expect(state.reply).toHaveBeenLastCalledWith(expect.objectContaining({ requestId: 'current', ok: true }));
    expect(localStorage.getItem('theme')).toBe('dark');
  });

  it.each(['success', 'failure', 'owner', 'deadline', 'superseded'] as const)(
    'confirms package preparation before committing an Agent update (%s)', async outcome => {
      const selectTheme = vi.fn().mockResolvedValue(DEFAULT_APPEARANCE_SETTINGS);
      let complete!: (value: typeof DEFAULT_APPEARANCE_SETTINGS) => void;
      let reject!: (error: Error) => void;
      selectTheme.mockImplementationOnce(() => new Promise((resolve, fail) => { complete = resolve; reject = fail; }));
      Object.assign(window.electronAPI, { appearanceSettings: { selectTheme,
        getSync: () => DEFAULT_APPEARANCE_SETTINGS, onChanged: () => () => {},
      } });
      window.electronAPI.localThemes.listSync = () => ({ ...payload(), themes: [
        ...payload().themes,
        ...(['light', 'dark'] as const).map(type => ({ id: `paper-${type}-local`, family: 'paper',
          name: 'Paper', type, colors: {}, packageSha256: 'a'.repeat(64), appearance: { density: 0.9 } })),
      ] });
      bootstrapLocalThemesSync();
      const originalTheme = themeService.getCurrentTheme();
      const writes = vi.spyOn(Storage.prototype, 'setItem');
      const input = { ...request(), operation: 'update' as const,
        patch: { theme: 'dark' as const, themeFamily: 'paper-local' } };
      let pending!: Promise<void>;
      act(() => { pending = receive(input); });
      expect(state.reply).not.toHaveBeenCalled();
      expect(writes).not.toHaveBeenCalled();
      expect(localStorage.getItem('theme')).toBe('system');
      expect(localStorage.getItem('theme.familyId')).toBe('old-local');
      expect(themeService.getCurrentTheme()).toBe(originalTheme);
      if (outcome === 'owner') state.current = false;
      if (outcome === 'deadline') vi.spyOn(Date, 'now').mockReturnValue(input.expiresAt + 1);
      if (outcome === 'superseded') {
        await act(async () => { await receive({ ...request(), requestId: 'newer', operation: 'update',
          patch: { themeFamily: 'default' } }); });
        state.reply.mockClear();
      }
      await act(async () => {
        if (outcome === 'failure') reject(new Error('Invalid theme resource'));
        else complete(DEFAULT_APPEARANCE_SETTINGS);
        await pending;
      });
      const success = outcome === 'success';
      expect(state.reply).toHaveBeenCalledExactlyOnceWith(success ? expect.objectContaining({
        requestId: input.requestId, ok: true,
        state: expect.objectContaining({ theme: 'dark', themeFamily: 'paper-local' }),
      }) : { requestId: input.requestId, ok: false });
      expect(localStorage.getItem('theme')).toBe(success ? 'dark' : 'system');
      expect(localStorage.getItem('theme.familyId')).toBe(success ? 'paper-local' : outcome === 'superseded' ? 'default' : 'old-local');
      if (!success && outcome !== 'superseded') expect(writes).not.toHaveBeenCalled();
      if (outcome === 'owner' || outcome === 'deadline') expect(selectTheme).toHaveBeenLastCalledWith(null);
      if (outcome === 'failure') expect(themeService.getCurrentTheme()).toBe(originalTheme);
    },
  );

  it('does not confirm a theme write when original browser storage rejects it', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Quota exceeded'); });
    const input = { ...request(), operation: 'update' as const, patch: { theme: 'dark' as const } };
    await act(async () => { await receive(input); });
    expect(state.reply).toHaveBeenCalledExactlyOnceWith({ requestId: input.requestId, ok: false });
    expect(localStorage.getItem('theme')).toBe('system');
  });

  it('waits for the cache and returns fresh families while retaining the selection', async () => {
    state.refresh.mockImplementationOnce(async () => { state.families.push('new-local'); return payload(); });
    await act(async () => { await receive(request()); });
    expect(state.reply).toHaveBeenCalledWith(expect.objectContaining({ ok: true,
      state: expect.objectContaining({ theme: 'system', themeFamily: 'old-local' }),
      themeFamilies: getThemeFamilies().map(family => family.id) }));
    expect(getThemeFamilies().map(family => family.id)).toEqual(expect.arrayContaining(['old-local', 'new-local']));
  });

  it('does not confirm a failed refresh as installed in the current view', async () => {
    state.refresh.mockResolvedValueOnce({ success: false });
    await act(async () => { await receive(request()); });
    expect(state.reply).toHaveBeenCalledWith({ requestId: 'refresh', ok: false });
  });

  it.each(['owner', 'deadline'] as const)('rejects a %s change while refresh is pending', async changed => {
    let finish!: (result: ReturnType<typeof payload>) => void;
    state.refresh.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const input = request();
    const pending = receive(input);
    if (changed === 'owner') state.current = false;
    else vi.spyOn(Date, 'now').mockReturnValue(input.expiresAt + 1);
    await act(async () => { finish(payload()); await pending; });
    expect(state.reply).toHaveBeenCalledWith({ requestId: 'refresh', ok: false });
  });
});

describe('an action loaded for another account', () => {
  const action = (requestId: string) => ({ ...request(), requestId, operation: 'app-action' as const, appAction: { id: 'account.rename', args: {} } });

  it('answers that nothing ran when the action code cannot be loaded', async () => {
    state.brokenAction = true;
    await act(async () => { await receive(action('broken')); });
    expect(state.reply).toHaveBeenCalledExactlyOnceWith({ requestId: 'broken', ok: false });
    expect(state.runAction).not.toHaveBeenCalled();
  });

  it('runs nothing when the account changed while the action code was loading', async () => {
    state.loadingAction = true;
    await act(async () => { await receive(action('action')); });
    expect(state.reply).toHaveBeenCalledExactlyOnceWith({ requestId: 'action', ok: false });
    expect(state.runAction).not.toHaveBeenCalled();
  });

  it('runs nothing once the task that asked for it was stopped', async () => {
    await act(async () => { await receive({ ...request(), requestId: 'stop-note', operation: 'cancel', cancelRequestId: 'stopped' }); });
    expect(state.reply).not.toHaveBeenCalled();
    await act(async () => { await receive(action('stopped')); });
    expect(state.reply).toHaveBeenCalledExactlyOnceWith({ requestId: 'stopped', ok: false });
    expect(state.runAction).not.toHaveBeenCalled();
  });
});
