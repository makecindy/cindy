// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    i18n: { language: 'en', resolvedLanguage: 'en' },
    t: (key: string, options?: Record<string, unknown>) =>
      options && Object.keys(options).length > 0 ? `${key}:${JSON.stringify(options)}` : key,
  }),
}));
const toastError = vi.hoisted(() => vi.fn());
vi.mock('@/lib/toast', () => ({ toast: { error: toastError, success: vi.fn() } }));
vi.mock('@/lib/scrollbarAutoHide', () => ({ flashScrollbar: () => {} }));
const providerUse = vi.hoisted(() => ({ entryFor: null as string | null, asked: [] as Array<string | null | undefined> }));
vi.mock('@/hooks/useProviderUseView', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/useProviderUseView')>()),
  useProviderUseEntry: (providerId: string | null | undefined) => {
    providerUse.asked.push(providerId);
    return providerId && providerId === providerUse.entryFor
      ? { view: { selfDeviceId: 'studio' }, entry: { key: 'use-entry' } }
      : { view: null, entry: null };
  },
}));
vi.mock('../ProviderUsePanel', () => ({
  ProviderUseSection: ({ entry }: { entry: { key: string } }) => <div data-testid="provider-use-section">{entry.key}</div>,
}));

import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import type { PluginEngineView } from '../../../../shared/pluginEngines';
import { PluginEngineProviderDetail, PluginEngineProviderRows, pluginEngineRailGroup } from '../PluginEngineProviders';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

let engineIndex = 0;
const engine = (extra: Partial<PluginEngineView> = {}): PluginEngineView => {
  const key = extra.key ?? `dsh-plugin-${engineIndex += 1}:dsh`;
  return {
    key,
    providerId: `acp-plugin:${key}`,
    ghostId: key.split(':')[0]!,
    harnessId: key.split(':')[1]!,
    name: 'DeepSeek Harness',
    availability: { state: 'available' },
    models: [
      { id: 'deepseek-v4', displayName: 'DeepSeek-V4-Pro' },
      { id: 'deepseek-lite', displayName: 'DeepSeek Lite' },
    ],
    permissionModes: [{ id: 'ask', displayName: 'Ask' }],
    defaultPermissionMode: 'ask',
    remoteUse: { supported: true, enabled: false, shareSupported: true },
    ...extra,
  };
};

function stubApi(overrides: Record<string, unknown> = {}) {
  const api = {
    setPluginEnginePrefs: vi.fn(async () => null),
    setPluginEngineRemoteUse: vi.fn(async (_key: string, enabled: boolean) => ({ supported: true, enabled })),
    refreshPluginEngines: vi.fn(async () => undefined),
    getPluginEngineUsage: vi.fn(async () => null),
    ...overrides,
  };
  vi.stubGlobal('electronAPI', { maker: api });
  return api;
}

function Location() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname + location.search}</div>;
}

function renderDetail(view: PluginEngineView, props: {
  remoteControlEnabled?: boolean | null;
  pendingShareRequests?: number;
  onManageShare?: () => void;
} = {}) {
  const tree = (engine: PluginEngineView) => (
    <MemoryRouter initialEntries={['/settings?tab=providers']}>
      <ConfirmDialogProvider>
        <PluginEngineProviderDetail
          engine={engine}
          remoteControlEnabled={props.remoteControlEnabled === undefined ? true : props.remoteControlEnabled}
          pendingShareRequests={props.pendingShareRequests ?? 0}
          onManageShare={props.onManageShare ?? (() => {})}
        />
        <Location />
      </ConfirmDialogProvider>
    </MemoryRouter>
  );
  const result = render(tree(view));
  return { ...result, updateView: (engine: PluginEngineView) => result.rerender(tree(engine)) };
}

async function chooseFromMenu(item: string) {
  await userEvent.click(screen.getByRole('button', { name: 'settings.providers.detail.moreActionsAria' }));
  await userEvent.click(await screen.findByRole('menuitem', { name: item }));
}

afterEach(() => {
  cleanup();
  providerUse.entryFor = null;
  providerUse.asked = [];
  vi.unstubAllGlobals();
  toastError.mockReset();
});

describe('plugin providers in the provider list', () => {
  it('opens the cross-computer usage table from the plugin provider detail, unless the provider is turned off', () => {
    const view = engine({ name: 'Antigravity' });
    providerUse.entryFor = view.providerId;
    const shown = renderDetail(view);
    expect(screen.getByTestId('provider-use-section').textContent).toBe('use-entry');
    expect(providerUse.asked).toContain(view.providerId);
    shown.updateView({ ...view, suspended: true });
    expect(screen.queryByTestId('provider-use-section')).toBeNull();
  });

  it('manages reasoning and visibility in the Antigravity model settings', async () => {
    const api = stubApi();
    const engineView = engine({ name: 'Antigravity', models: [{ id: 'gemini', displayName: 'Gemini', efforts: ['low', 'high'], defaultEffort: 'high' }],
      modelEfforts: { gemini: 'high' } });
    const { updateView } = renderDetail(engineView);
    const trigger = screen.getByRole('button', { name: /advanced.openAria/ });
    trigger.focus();
    await userEvent.keyboard('{Enter}');
    const dialog = within(await screen.findByRole('dialog', { name: 'Gemini' }));
    expect(dialog.getByText('ACP')).toBeTruthy();
    expect(dialog.getByRole('radio', { name: 'effortLevels.high' }).getAttribute('aria-checked')).toBe('true');
    expect(dialog.queryByRole('radio', { name: 'effortLevels.medium' })).toBeNull();
    await userEvent.click(dialog.getByRole('radio', { name: 'effortLevels.low' }));
    const { dataOwnerId, generation } = getDataOwnerGeneration();
    const stamp = { dataOwnerId, ownerGeneration: generation };
    expect(api.setPluginEnginePrefs).toHaveBeenLastCalledWith({ key: engineView.key, modelEffort: { id: 'gemini', effort: 'low' }, ownerStamp: stamp });
    await userEvent.click(dialog.getByRole('button', { name: 'settings.providers.models.advanced.restoreDefault' }));
    expect(api.setPluginEnginePrefs).toHaveBeenLastCalledWith({ key: engineView.key, modelEffort: { id: 'gemini', effort: null }, ownerStamp: stamp });
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    await userEvent.keyboard('{Enter}');
    const reopened = within(await screen.findByRole('dialog', { name: 'Gemini' }));
    await userEvent.click(reopened.getByRole('button', { name: 'settings.providers.models.disableModel' }));
    expect(api.setPluginEnginePrefs).toHaveBeenLastCalledWith({
      key: engineView.key, models: { ids: ['gemini'], disabled: true }, ownerStamp: stamp,
    });
    updateView({ ...engineView, models: [], disabledModels: engineView.models });
    expect(reopened.getByRole('button', { name: 'settings.providers.models.enableModel' })).toBeTruthy();
    await userEvent.keyboard('{Escape}');
    const movedTrigger = within(screen.getByTestId('plugin-engine-models-off')).getByRole('button', { name: /advanced.openAria/ });
    await waitFor(() => expect(document.activeElement).toBe(movedTrigger));
  });

  it('shows missing advanced fields as dashes for a plugin model', async () => {
    const api = stubApi();
    renderDetail(engine({ models: [{ id: 'plugin-model', displayName: 'Plugin model' }] }));
    await userEvent.click(screen.getByRole('button', { name: /advanced.openAria/ }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Plugin model' }));

    for (const heading of ['defaultEffort', 'contextLimit', 'spec', 'capability', 'pricing', 'identity']) {
      expect(dialog.getByRole('heading', { name: 'settings.providers.models.advanced.' + heading })).toBeTruthy();
    }
    for (const label of [
      'settings.providers.models.advanced.compaction.title',
      'settings.providers.models.advanced.contextWindow',
      'settings.providers.models.advanced.maxOutput',
      'settings.providers.models.advanced.imageInput',
      'settings.providers.models.advanced.inputModalities',
      'settings.providers.models.advanced.outputModalities',
      'Fast',
      'newChat.modelSelector.speed.ultrafast',
      'settings.providers.models.priceOverride.currency',
      'settings.providers.models.priceOverride.input',
      'settings.providers.models.priceOverride.output',
      'settings.providers.models.priceOverride.cacheRead',
      'settings.providers.models.priceOverride.cacheWrite',
      'settings.providers.models.advanced.discount',
      'settings.providers.models.priceOverride.referenceDetails',
      'settings.providers.models.management.brand',
    ]) {
      const row = dialog.getByText(label).parentElement!;
      expect(within(row).getByText('-')).toBeTruthy();
    }
    expect(dialog.getByText('plugin-model')).toBeTruthy();
    expect(dialog.queryByRole('radio')).toBeNull();
    expect(dialog.queryByRole('textbox')).toBeNull();
    expect(api.setPluginEnginePrefs).not.toHaveBeenCalled();
  });

  it('shows reported Anti context and image support in the open model details', async () => {
    stubApi();
    const anti = engine({
      name: 'Antigravity',
      models: [{ id: 'gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen' }],
      reportedModelDetails: [{ modelId: 'gemini-4-hydrogen', imageInput: false, contextWindow: 524288 }],
    });
    const { updateView } = renderDetail(anti);
    await userEvent.click(screen.getByRole('button', { name: /advanced.openAria/ }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Gemini 4 Hydrogen' }));
    const row = (name: string) => within(dialog.getByText(name).parentElement!);
    expect(dialog.getByText(/524,288/)).toBeTruthy();
    expect(row('settings.providers.models.advanced.imageInput').getByText('settings.providers.models.advanced.unsupported')).toBeTruthy();
    expect(row('settings.providers.models.advanced.contextWindow').getByText('-')).toBeTruthy();
    expect(row('settings.providers.models.priceOverride.input').getByText('-')).toBeTruthy();

    updateView({ ...anti, reportedModelDetails: [{ modelId: 'gemini-4-hydrogen', imageInput: true }] });
    expect(row('settings.providers.models.advanced.imageInput').getByText('settings.providers.models.advanced.supported')).toBeTruthy();
    expect(dialog.queryByText(/524,288/)).toBeNull();
  });

  it.each(['market', 'local'] as const)('confirms the plugin name before uninstalling a %s provider', async source => {
    const { __resetInstalledGhostsStoreForTest } = await import('@/cindy-brain/useInstalledGhosts');
    __resetInstalledGhostsStoreForTest();
    const view = engine({ ghostId: '_root__sample', name: 'My provider', suspended: true });
    const uninstallLocal = vi.fn().mockResolvedValue(undefined);
    const uninstallMarket = vi.fn().mockResolvedValue(undefined);
    const ghost = { manifest: { id: 'sample', name: 'Sample plugin', version: '1' }, namespace: null,
      dir: '/plugins/_ns/_root/sample', approval: { state: 'approved', revision: 'a' },
      publishingSource: source === 'market' ? { kind: 'public-market', pluginId: 'market-sample' } : { kind: 'local' } };
    stubApi();
    Object.assign(window.electronAPI, { ghosts: { listSync: () => ({ ghosts: [ghost] }), onChanged: () => () => {}, uninstall: uninstallLocal },
      pluginMarket: { uninstall: uninstallMarket } });
    renderDetail(view);
    await chooseFromMenu('settings.ghosts.detail.dangerTitle');
    expect(await screen.findByText('settings.ghosts.uninstallConfirm.title:{"name":"Sample plugin"}')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'settings.ghosts.uninstallConfirm.cancel' }));
    expect(uninstallLocal).not.toHaveBeenCalled();
    expect(uninstallMarket).not.toHaveBeenCalled();
    await chooseFromMenu('settings.ghosts.detail.dangerTitle');
    await userEvent.click(await screen.findByRole('button', { name: 'settings.ghosts.uninstall' }));
    const { dataOwnerId, generation } = getDataOwnerGeneration();
    const confirmed = {
      owner: { dataOwnerId, ownerGeneration: generation },
      physicalId: '_ns/_root/sample', approval: 'approved:a', version: '1',
    };
    expect(uninstallMarket.mock.calls).toEqual(source === 'market' ? [['market-sample', confirmed]] : []);
    expect(uninstallLocal.mock.calls).toEqual(source === 'local' ? [['_root__sample', confirmed]] : []);
    __resetInstalledGhostsStoreForTest();
  });

  it('marks every row as coming from a plugin, shows whether it can run and opens the one clicked', async () => {
    stubApi();
    const ready = engine({ name: 'DeepSeek Harness' });
    const notSignedIn = engine({ name: 'Gemini CLI', availability: { state: 'unavailable', message: 'Sign in first' } });
    const onSelect = vi.fn();
    render(
      <ConfirmDialogProvider>
        <PluginEngineProviderRows engines={[ready, notSignedIn]} selectedKey={notSignedIn.key} onSelect={onSelect} />
      </ConfirmDialogProvider>,
    );
    const rows = screen.getAllByTestId('plugin-engine-provider-row');
    expect(rows.map((row) => within(row).getByTestId('plugin-engine-provider-tag').textContent))
      .toEqual(['settings.providers.plugin.badge', 'settings.providers.plugin.badge']);
    expect(rows.map((row) => row.getAttribute('aria-current'))).toEqual(['false', 'true']);
    expect(rows.map((row) => row.getAttribute('aria-label'))).toEqual([
      'settings.providers.plugin.rowTip:{"provider":"DeepSeek Harness"}',
      'settings.providers.plugin.rowTip:{"provider":"Gemini CLI"}',
    ]);
    fireEvent.click(rows[0]!);
    expect(onSelect).toHaveBeenCalledWith(ready.key);
    fireEvent.doubleClick(rows[1]!);
    expect((within(await screen.findByRole('alertdialog')).getByRole('textbox') as HTMLInputElement).value).toBe('Gemini CLI');
    expect([engine(), engine({ hidden: true }), engine({ hidden: true, suspended: true })].map(pluginEngineRailGroup))
      .toEqual(['active', 'hidden', 'suspended']);
  });

  it('hides and turns off through the provider menu, each as its own setting', async () => {
    const api = stubApi();
    const shown = engine();
    const view = renderDetail(shown);
    await chooseFromMenu('settings.providers.menu.hideProvider');
    expect(api.setPluginEnginePrefs).toHaveBeenLastCalledWith({ key: shown.key, hidden: true });
    await chooseFromMenu('settings.providers.menu.disableProvider');
    expect(api.setPluginEnginePrefs).toHaveBeenLastCalledWith({ key: shown.key, suspended: true });
    view.unmount();

    const hidden = engine({ hidden: true });
    renderDetail(hidden);
    expect(screen.getByRole('status').textContent).toBe('settings.providers.pill.hidden');
    expect(screen.getByTestId('plugin-engine-models')).toBeTruthy();
    fireEvent.click(within(screen.getByTestId('plugin-engine-hidden')).getByRole('button', { name: 'settings.providers.button.showProvider' }));
    expect(api.setPluginEnginePrefs).toHaveBeenLastCalledWith({ key: hidden.key, hidden: false });
    await chooseFromMenu('settings.providers.menu.showProvider');
    expect(api.setPluginEnginePrefs).toHaveBeenLastCalledWith({ key: hidden.key, hidden: false });
  });

  it('shows a turned-off provider without its models or remote switch, and restores it or hides it instead', async () => {
    const api = stubApi({ setPluginEnginePrefs: vi.fn(async () => { throw new Error('disk full'); }) });
    const suspended = engine({ suspended: true, availability: { state: 'unavailable', reason: 'suspended' }, reportsUsage: true });
    renderDetail(suspended);
    expect(screen.getByRole('status').textContent).toBe('settings.providers.pill.suspended');
    expect(screen.queryByTestId('plugin-engine-models')).toBeNull();
    expect(screen.queryByTestId('plugin-engine-remote-access')).toBeNull();
    expect(screen.queryByTestId('plugin-engine-unavailable')).toBeNull();
    expect(api.getPluginEngineUsage).not.toHaveBeenCalled();

    const banner = within(screen.getByTestId('plugin-engine-suspended'));
    fireEvent.click(banner.getByRole('button', { name: 'settings.providers.button.hideInstead' }));
    expect(api.setPluginEnginePrefs).toHaveBeenLastCalledWith({ key: suspended.key, hidden: true, suspended: false });
    fireEvent.click(banner.getByRole('button', { name: 'settings.providers.button.enableProvider' }));
    expect(api.setPluginEnginePrefs).toHaveBeenLastCalledWith({ key: suspended.key, suspended: false });
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('settings.providers.models.accessWriteFailed'));
    expect(screen.getByRole('status').textContent).toBe('settings.providers.pill.suspended');
  });

  it('turns single models off and on again, naming the engine and the model', async () => {
    const api = stubApi();
    const view = engine({
      models: [{ id: 'deepseek-v4', displayName: 'DeepSeek-V4-Pro' }],
      disabledModels: [{ id: 'deepseek-lite', displayName: 'DeepSeek Lite' }],
    });
    renderDetail(view);
    const on = within(screen.getByTestId('plugin-engine-models')).getByRole('switch');
    const off = within(screen.getByTestId('plugin-engine-models-off')).getByRole('switch');
    expect([on.getAttribute('aria-checked'), off.getAttribute('aria-checked')]).toEqual(['true', 'false']);
    expect(off.getAttribute('aria-label')).toBe('settings.providers.plugin.modelSwitchAria:{"model":"DeepSeek Lite"}');
    const { dataOwnerId, generation } = getDataOwnerGeneration();
    const ownerStamp = { dataOwnerId, ownerGeneration: generation };
    fireEvent.click(on);
    expect(api.setPluginEnginePrefs).toHaveBeenLastCalledWith({ key: view.key, models: { ids: ['deepseek-v4'], disabled: true }, ownerStamp });
    fireEvent.click(off);
    expect(api.setPluginEnginePrefs).toHaveBeenLastCalledWith({ key: view.key, models: { ids: ['deepseek-lite'], disabled: false }, ownerStamp });
    await waitFor(() => expect((on as HTMLButtonElement).disabled).toBe(false));
  });

  it('renames on this computer only and goes back to the plugin’s name without keeping one', async () => {
    const api = stubApi();
    const declared = engine();
    const view = renderDetail(declared);
    expect(screen.queryByRole('menuitem', { name: 'settings.providers.plugin.resetName' })).toBeNull();
    await chooseFromMenu('settings.providers.pill.rename');
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: '  Work DeepSeek  ' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'settings.providers.custom.save' }));
    await waitFor(() => expect(api.setPluginEnginePrefs).toHaveBeenLastCalledWith(expect.objectContaining({ key: declared.key, name: 'Work DeepSeek' })));
    view.unmount();

    const renamed = engine({ name: 'Work DeepSeek', declaredName: 'DeepSeek Harness' });
    renderDetail(renamed);
    expect(screen.getByText('settings.providers.plugin.declaredName:{"name":"DeepSeek Harness"}')).toBeTruthy();
    await chooseFromMenu('settings.providers.pill.rename');
    const again = await screen.findByRole('alertdialog');
    fireEvent.change(within(again).getByRole('textbox'), { target: { value: 'DeepSeek Harness' } });
    fireEvent.click(within(again).getByRole('button', { name: 'settings.providers.custom.save' }));
    await waitFor(() => expect(api.setPluginEnginePrefs).toHaveBeenLastCalledWith(expect.objectContaining({ key: renamed.key, name: null })));
    api.setPluginEnginePrefs.mockClear();
    await chooseFromMenu('settings.providers.plugin.resetName');
    expect(api.setPluginEnginePrefs).toHaveBeenLastCalledWith({ key: renamed.key, name: null });
  });

  it('drops a rename confirmed after switching accounts', async () => {
    const originalOwner = getDataOwnerGeneration();
    const api = stubApi();
    renderDetail(engine());
    await chooseFromMenu('settings.providers.pill.rename');
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'Work DeepSeek' } });
    try {
      act(() => setDataOwnerGeneration('other-account'));
      fireEvent.click(within(dialog).getByRole('button', { name: 'settings.providers.custom.save' }));
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      expect(api.setPluginEnginePrefs).not.toHaveBeenCalled();
    } finally {
      act(() => setDataOwnerGeneration(originalOwner.dataOwnerId, originalOwner.generation));
    }
  });

  it('offers the same remote-use switch and share entry as the plugin page, level by level', async () => {
    const api = stubApi();
    const onManageShare = vi.fn();
    const shareable = engine();
    const view = renderDetail(shareable, { onManageShare, pendingShareRequests: 2 });
    const row = () => within(screen.getByTestId('plugin-engine-remote-access'));
    fireEvent.click(row().getByRole('switch'));
    expect(api.setPluginEngineRemoteUse).toHaveBeenCalledWith(shareable.key, true);
    await waitFor(() => expect(row().getByRole('switch').getAttribute('aria-checked')).toBe('true'));
    fireEvent.click(row().getByRole('button', { name: /providerShare\.entry/ }));
    expect(onManageShare).toHaveBeenCalledTimes(1);
    view.unmount();

    const blocked = renderDetail(engine(), { remoteControlEnabled: false });
    expect((row().getByRole('switch') as HTMLButtonElement).disabled).toBe(true);
    expect(row().getByText(/settings\.ghosts\.detail\.engineRemoteUse\.remoteControlOff/)).toBeTruthy();
    blocked.unmount();

    const unsupported = renderDetail(engine({ remoteUse: { supported: false, enabled: false } }));
    expect((row().getByRole('switch') as HTMLButtonElement).disabled).toBe(true);
    expect(row().getByText('settings.ghosts.detail.engineRemoteUse.unsupported')).toBeTruthy();
    expect(row().queryByRole('button', { name: /providerShare\.entry/ })).toBeNull();
    unsupported.unmount();

    renderDetail(engine(), { remoteControlEnabled: null });
    expect(screen.queryByTestId('plugin-engine-remote-access')).toBeNull();
  });

  it('leaves sign-in to the plugin: says why it cannot run, opens the plugin and asks for its models', async () => {
    const api = stubApi();
    const notSignedIn = engine({
      key: 'gemini plugin:gemini',
      name: 'Gemini CLI',
      availability: { state: 'unavailable', message: ' Sign in with gemini auth ' },
      models: [],
    });
    renderDetail(notSignedIn);
    expect(api.refreshPluginEngines).toHaveBeenCalledExactlyOnceWith(notSignedIn.ghostId);
    expect(screen.getByRole('status').textContent).toBe('newChat.pluginEngines.unavailable');
    expect(screen.getByTestId('plugin-engine-unavailable').textContent)
      .toBe('settings.providers.plugin.unavailableBannerReason:{"reason":"Sign in with gemini auth"}');
    expect(screen.getByText('settings.providers.plugin.modelsEmpty')).toBeTruthy();
    expect(screen.queryByTestId('plugin-engine-models')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.plugin.openPlugin' }));
    expect(screen.getByTestId('location').textContent).toBe('/settings?tab=ghosts&ghost=gemini%20plugin');
  });

  it('shows the account usage only for an engine whose plugin reports it', async () => {
    const usage = { updatedAt: Date.now(), windows: [{ label: 'Weekly requests', remainingPercent: 64 }] };
    const api = stubApi({ getPluginEngineUsage: vi.fn(async () => usage) });
    const reporting = engine({ reportsUsage: true });
    const view = renderDetail(reporting);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(api.getPluginEngineUsage).toHaveBeenCalledWith(reporting.key);
    expect(within(await screen.findByTestId('provider-usage-module')).getByText('Weekly requests')).toBeTruthy();
    view.unmount();

    api.getPluginEngineUsage.mockClear();
    renderDetail(engine());
    await act(async () => { await Promise.resolve(); });
    expect(api.getPluginEngineUsage).not.toHaveBeenCalled();
    expect(screen.queryByTestId('provider-usage-module')).toBeNull();
  });

  it('shows Google Gemini as the provider and Antigravity as the harness tag for the Antigravity engine', () => {
    stubApi();
    const agy = engine({
      key: '_root__cindy-antigravity-acp:agy',
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
      ghostId: '_root__cindy-antigravity-acp',
      harnessId: 'agy',
      name: 'Google Gemini',
    });
    renderDetail(agy);
    expect(screen.getByText('Google Gemini')).toBeTruthy();
    expect(screen.getByTestId('plugin-engine-harness-tag').textContent).toBe('Antigravity');
  });
});
