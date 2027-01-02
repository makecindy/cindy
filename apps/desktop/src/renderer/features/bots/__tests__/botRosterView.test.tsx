// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LIVE_BLACK_CAT_AVATAR } from '../botAvatarIdentity';

const translate = (key: string, opts?: Record<string, unknown>) =>
  opts ? `${key}:${JSON.stringify(opts)}` : key;
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ dataOwnerId: 'fixture-owner' }), useOptionalAuthDeviceId: () => null }));
vi.mock('@/hooks/useModelRouteDevices', () => ({
  useModelRouteDevices: () => ({ devices: [], leadAgentDeviceId: null }),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: translate, i18n: { language: 'en' } }) }));

vi.mock('@/features/device-link/useDeviceLinkDeviceList', async importOriginal => ({
  ...await importOriginal<typeof import('@/features/device-link/useDeviceLinkDeviceList')>(),
  useDeviceLinkDeviceList: () => mocks.devices,
}));

const mocks = vi.hoisted(() => ({
  devices: [] as Array<{ deviceId: string; name: string; online: boolean; controlEnabled: boolean; remoteControlEnabled: boolean }>,
  BotModelSelectionRequiredError: class extends Error {},
  addBotProfileAndWait: vi.fn(),
  generateDraft: vi.fn(),
  galleryPortrait: vi.fn(async (_index: number) => 'data:image/png;base64,cG9ydHJhaXQ='),
  defaultModel: 'cindy-selected-model',
  defaultHarness: 'codex',
  defaultModelGroup: undefined as string | undefined,
  withDefaultBackup: false,
  navigate: vi.fn(),
  search: '',
  onboarding: false,
  availableVendors: new Set(['cc', 'codex', 'pi']),
  profiles: [] as Array<{ id: string; name: string; invitation: { stage: string } }>,
}));
vi.mock('@/state/newMakerDraft', () => ({
  getNewBotDefaultPermissionPreference: () => 'auto',
  getDraftForPreferenceSync: () => ({
    vendor: 'codex',
    lastByVendor: { codex: { providerId: 'openai', model: mocks.defaultModel } },
  }),
}));
vi.mock('@/hooks/useProviderOnboarding', () => ({
  useProviderOnboarding: () => ({ visible: mocks.onboarding }),
}));
vi.mock('@/hooks/useAvailableAgents', () => ({
  useAvailableAgents: () => ({ availableVendors: mocks.availableVendors, loaded: true }),
}));
vi.mock('@/components/onboarding/ConnectProviderCard', () => ({
  ConnectProviderCard: () => <div>Shared provider setup</div>,
}));
vi.mock('../botStore', () => ({
  BotModelSelectionRequiredError: mocks.BotModelSelectionRequiredError,
  addBotProfileAndWait: mocks.addBotProfileAndWait,
  useBotProfiles: () => mocks.profiles,
  subscribeBotGlobalModel: () => () => {},
  getEffectiveBotModelChain: () => mocks.defaultModel ? [{ harness: mocks.defaultHarness, model: mocks.defaultModel, providerId: 'openai', effort: 'high', fastMode: false, ...(mocks.defaultModelGroup ? { modelGroup: mocks.defaultModelGroup } : {}) }, ...(mocks.withDefaultBackup ? [{ harness: 'pi', model: 'hidden-backup', providerId: 'backup-provider', effort: 'high', fastMode: false }] : [])] : [],
  refreshBotProfiles: vi.fn(),
  retryBotInvitation: vi.fn(),
  getEffectiveBotModelSettings: () => ({
    model: 'custom-model',
    providerId: 'custom',
    effort: 'high',
    fastMode: false,
  }),
}));
vi.mock('@/components/new-chat/ModelSelector', async () => {
  const { Popover, PopoverContent, PopoverTrigger } = await import('@/components/ui/popover');
  return {
    ModelSelector: ({
      unifiedAgents,
      onUnifiedSelect,
      disabled,
      vendorKey,
      onNavigateToProviders,
    }: {
      onNavigateToProviders?: () => void;
      disabled: boolean;
      vendorKey: string;
      unifiedAgents: string[];
      onUnifiedSelect: (selection: unknown) => void;
    }) => (
      <>
        {onNavigateToProviders && (
          <button type="button" onClick={onNavigateToProviders}>
            connect-source
          </button>
        )}
        <span data-testid="selected-engine">{vendorKey}</span>
        {(['pi', 'codex'] as const)
          .filter((engine) => unifiedAgents.includes(engine))
          .map((engine) => (
            <button
              key={engine}
              disabled={disabled}
              type="button"
              onClick={() =>
                onUnifiedSelect({
                  engine,
                  providerId: 'custom',
                  modelId: 'custom-model',
                  effort: 'high',
                  fast: false,
                })
              }
            >
              {engine === 'pi' ? 'choose-custom-model' : 'choose-custom-codex-model'}
            </button>
          ))}
        <Popover>
          <PopoverTrigger>open-model-panel</PopoverTrigger>
          <PopoverContent>
            <div data-testid="provider-list" style={{ overflowY: 'auto', height: 100 }}>
              <button type="button">Provider row</button>
            </div>
            <div data-testid="model-list" style={{ overflowY: 'auto', height: 100 }}>
              <button type="button">Model row</button>
            </div>
          </PopoverContent>
        </Popover>
      </>
    ),
  };
});
vi.mock('react-router-dom', () => ({ useNavigate: () => mocks.navigate, useSearchParams: () => [new URLSearchParams(mocks.search), vi.fn()] as const }));

vi.mock('../BotPortraitPicker', () => ({
  BOT_PORTRAIT_COUNT: 26,
  BotPortraitPicker: ({ value, onChange, allowLiveAvatar }: { value?: string; onChange: (value: string) => void; allowLiveAvatar: boolean }) => <>
    <button type="button" data-testid="portrait" onClick={() => onChange('data:image/png;base64,bWFudWFs')}>{value}</button>
    {allowLiveAvatar && <button type="button" onClick={() => onChange(LIVE_BLACK_CAT_AVATAR)}>Black cat</button>}
  </>,
  galleryPortrait: mocks.galleryPortrait,
}));

import { BotRosterView } from '../BotRosterView';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

beforeEach(() => {
  setDataOwnerGeneration('fixture-owner');
  mocks.devices = [];
  mocks.galleryPortrait.mockClear();
  mocks.defaultModel = 'cindy-selected-model';
  mocks.defaultHarness = 'codex';
  mocks.defaultModelGroup = undefined;
  mocks.withDefaultBackup = false;
  mocks.generateDraft.mockReset();
  mocks.generateDraft.mockResolvedValue({
    token: 'draft-1',
    name: 'Mika',
    description: 'Practice English together.',
    skills: [],
  });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { localDb: { bots: { generateDraft: mocks.generateDraft } } },
  });
  mocks.addBotProfileAndWait.mockReset();
  mocks.addBotProfileAndWait.mockResolvedValue({ id: 'bot-new', name: 'Ops buddy' });
  mocks.navigate.mockReset();
  mocks.search = '';
  mocks.profiles = [];
  mocks.onboarding = false;
  mocks.availableVendors = new Set(['cc', 'codex', 'pi']);
});

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('name-only creation', () => {
  it.each([false, true])('restores the provider-setup draft after unmount (inline=%s), then discards it on cancel', async inline => {
    const first = render(<BotRosterView inline={inline} />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Keep me' } });
    fireEvent.click(screen.getByTestId('portrait'));
    fireEvent.click(screen.getByRole('button', { name: 'choose-custom-model' }));
    fireEvent.click(screen.getByRole('button', { name: 'connect-source' }));
    expect(mocks.navigate).toHaveBeenCalledWith('/settings?tab=providers');
    first.unmount();
    const returned = render(<BotRosterView />);
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('Keep me');
    expect(screen.getByTestId('portrait').textContent).toBe('data:image/png;base64,bWFudWFs');
    expect(screen.getByTestId('selected-engine').textContent).toBe('pi');
    fireEvent.click(screen.getByRole('button', { name: 'commonUi.confirmDialog.cancel' }));
    returned.unmount();
    render(<BotRosterView />);
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('');
  });

  it('does not restore a setup draft across an account transition', () => {
    const first = render(<BotRosterView />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Private draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'connect-source' }));
    first.unmount();
    setDataOwnerGeneration('another-owner');
    render(<BotRosterView />);
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('');
  });

  it('randomizes across all 26 portraits per new form, not by roster length', async () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    const first = render(<BotRosterView inline />);
    await waitFor(() => expect(mocks.galleryPortrait).toHaveBeenCalledWith(0));
    random.mockReturnValue(0.9999);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Cindy' } });
    first.rerender(<BotRosterView inline />);
    expect(mocks.galleryPortrait).toHaveBeenCalledTimes(1);
    first.unmount();
    render(<BotRosterView inline />);
    await waitFor(() => expect(mocks.galleryPortrait).toHaveBeenLastCalledWith(25));
  });

  it('does not replace a manual choice when the initial random image arrives late', async () => {
    let complete!: (value: string) => void;
    mocks.galleryPortrait.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    render(<BotRosterView inline />);
    fireEvent.click(screen.getByTestId('portrait'));
    await act(async () => complete('data:image/png;base64,cmFuZG9t'));
    expect(screen.getByTestId('portrait').textContent).toBe('data:image/png;base64,bWFudWFs');
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Cindy' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.guided.generate' }));
    await waitFor(() => expect(mocks.addBotProfileAndWait).toHaveBeenCalledWith({ name: 'Cindy', description: '', avatarImageBase64: 'bWFudWFs', prepareInvitation: true }));
  });

  it('creates immediately with the chosen portrait and without a draft/model override', async () => {
    render(<BotRosterView />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Mika' } });
    await waitFor(() => expect((screen.getByRole('button', { name: 'bots.guided.generate' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'bots.guided.generate' }));
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/bots/bot-new'));
    expect(mocks.addBotProfileAndWait).toHaveBeenCalledWith({ name: 'Mika', description: '', avatarImageBase64: 'cG9ydHJhaXQ=', prepareInvitation: true });
    expect(mocks.generateDraft).not.toHaveBeenCalled();
  });

  it.each(['success', 'failure'] as const)('does not report its pending profile as a duplicate: %s', async outcome => {
    let resolve!: (value: unknown) => void;
    let reject!: (error: Error) => void;
    const pending = new Promise((yes, no) => { resolve = yes; reject = no; });
    const profile = { id: 'bot-pending', name: 'Mika', invitation: { stage: 'ready' } };
    mocks.addBotProfileAndWait.mockImplementationOnce(() => {
      mocks.profiles = [profile];
      return pending;
    });
    render(<BotRosterView />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Mika' } });
    const submit = screen.getByRole('button', { name: 'bots.guided.generate' }) as HTMLButtonElement;
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(submit);
    expect(submit.disabled).toBe(true);
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.submit(submit.closest('form')!);
    expect(mocks.addBotProfileAndWait).toHaveBeenCalledTimes(1);
    await act(async () => {
      if (outcome === 'success') resolve(profile);
      else {
        mocks.profiles = [];
        reject(new Error('Create failed'));
      }
    });
    if (outcome === 'success') {
      expect(mocks.navigate).toHaveBeenCalledWith('/bots/bot-pending');
    } else {
      expect(screen.getByRole('alert').textContent).toBe('bots.createWizard.createFailed');
      expect(mocks.navigate).not.toHaveBeenCalled();
      expect(submit.disabled).toBe(false);
      expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('Mika');
      fireEvent.click(submit);
      await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/bots/bot-new'));
      expect(mocks.addBotProfileAndWait).toHaveBeenCalledTimes(2);
    }
  });

  it.each([false, true])('keeps default-chain inheritance but saves only the visible explicit model: selected=%s', async selected => {
    mocks.withDefaultBackup = true;
    render(<BotRosterView />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Mika' } });
    if (selected) fireEvent.click(screen.getByRole('button', { name: 'choose-custom-model' }));
    await waitFor(() => expect((screen.getByRole('button', { name: 'bots.guided.generate' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'bots.guided.generate' }));
    await waitFor(() => expect(mocks.addBotProfileAndWait).toHaveBeenCalledTimes(1));
    const input = mocks.addBotProfileAndWait.mock.calls[0][0];
    if (selected) {
      expect(input.capabilities.modelChainOverride).toEqual([
        { harness: 'pi', model: 'custom-model', providerId: 'custom', effort: 'high', fastMode: false },
      ]);
      expect(input.capabilities.modelChain).toEqual(input.capabilities.modelChainOverride);
    } else expect(input.capabilities).toBeUndefined();
  });

  it('preserves the name when the configured model is unavailable', async () => {
    mocks.addBotProfileAndWait.mockRejectedValueOnce(new mocks.BotModelSelectionRequiredError());
    render(<BotRosterView />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Mika' } });
    await waitFor(() => expect((screen.getByRole('button', { name: 'bots.guided.generate' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'bots.guided.generate' }));
    await screen.findByRole('alert');
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('Mika');
    expect(mocks.navigate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'choose-custom-codex-model' }));
    fireEvent.click(screen.getByRole('button', { name: 'bots.guided.generate' }));
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/bots/bot-new'));
    expect(mocks.addBotProfileAndWait).toHaveBeenLastCalledWith(expect.objectContaining({
      name: 'Mika', avatarImageBase64: 'cG9ydHJhaXQ=',
      capabilities: expect.objectContaining({ modelChainOverride: [{ harness: 'codex', model: 'custom-model', providerId: 'custom', effort: 'high', fastMode: false }] }),
    }));
  });

  it('allows selecting a model before creating when there is no usable default', async () => {
    mocks.defaultModel = '';
    render(<BotRosterView inline />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Mika' } });
    fireEvent.click(screen.getByRole('button', { name: 'choose-custom-model' }));
    await waitFor(() => expect((screen.getByRole('button', { name: 'bots.guided.generate' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'bots.guided.generate' }));
    await waitFor(() => expect(mocks.addBotProfileAndWait).toHaveBeenCalledWith(expect.objectContaining({
      capabilities: expect.objectContaining({ harness: 'pi', model: 'custom-model', providerId: 'custom' }),
    })));
  });

  it('requires an explicit supported model when the Host client inherits an ACP model', async () => {
    Object.assign(window.electronAPI, { hostClientMode: true });
    mocks.defaultHarness = 'acp';
    render(<BotRosterView inline />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Host buddy' } });
    const submit = screen.getByRole('button', { name: 'bots.guided.generate' });
    await waitFor(() => expect((submit as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(submit);
    expect(screen.getByRole('alert').textContent).toBe('bots.guided.modelRequired');
    expect(mocks.addBotProfileAndWait).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'choose-custom-codex-model' }));
    fireEvent.click(submit);
    await waitFor(() => expect(mocks.addBotProfileAndWait).toHaveBeenCalledWith(expect.objectContaining({
      capabilities: expect.objectContaining({ harness: 'codex', model: 'custom-model' }),
    })));
  });

  it('passes a grouped ACP default to Host resolution in client mode', async () => {
    Object.assign(window.electronAPI, { hostClientMode: true });
    mocks.defaultHarness = 'acp';
    mocks.defaultModelGroup = 'local-fallback';
    render(<BotRosterView inline />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Grouped buddy' } });
    const submit = screen.getByRole('button', { name: 'bots.guided.generate' });
    await waitFor(() => expect((submit as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(submit);
    await waitFor(() => expect(mocks.addBotProfileAndWait).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Grouped buddy', prepareInvitation: true,
    })));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('renders creation directly in the empty state and prevents duplicate names', async () => {
    mocks.profiles = [{ id: 'existing', name: 'Mika', invitation: { stage: 'ready' } }];
    render(<BotRosterView inline />);
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Another buddy' } });
    const submit = screen.getByRole('button', { name: 'bots.guided.generate' }) as HTMLButtonElement;
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: ' Mika ' } });
    expect(submit.disabled).toBe(true);
    expect(screen.getByRole('alert').textContent).toBe('bots.guided.duplicateName');
    fireEvent.submit(submit.closest('form')!);
    expect(mocks.addBotProfileAndWait).not.toHaveBeenCalled();
  });

  it('allows wheel events in the portaled provider and model lists while locking the background', async () => {
    render(<BotRosterView />);
    await waitFor(() => expect(mocks.galleryPortrait).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: 'open-model-panel' }));
    for (const id of ['provider-list', 'model-list']) {
      const list = screen.getByTestId(id);
      Object.defineProperties(list, {
        scrollHeight: { value: 1000 },
        clientHeight: { value: 100 },
        scrollTop: { value: 400, writable: true },
      });
      expect(
        screen.getByRole('button', { name: 'open-model-panel' }).closest('[role="dialog"]')?.contains(list),
      ).toBe(false);
    }
    for (const name of ['Provider row', 'Model row']) {
      for (const deltaY of [-50, 50]) {
        const wheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY });
        fireEvent(screen.getByRole('button', { name }), wheel);
        expect(wheel.defaultPrevented).toBe(false);
      }
    }
    const backgroundWheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 50 });
    fireEvent(document.body, backgroundWheel);
    expect(backgroundWheel.defaultPrevented).toBe(true);
    expect(screen.getByRole('dialog', { name: 'bots.guided.title' })).toBeTruthy();
  });

  it('opens the companion import form directly when ?import=1 is present in the route search', async () => {
    mocks.search = '?import=1&source=openclaw%3Amain';
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        localDb: { bots: { generateDraft: mocks.generateDraft } },
        companionImport: {
          sources: vi.fn(async () => [{ id: 'openclaw:main', name: 'Atlas', kind: 'openclaw' as const }]),
          preview: vi.fn(async () => ({ id: 'p1', name: 'Atlas', source: { id: 'openclaw:main', name: 'Atlas', kind: 'openclaw' as const }, entries: [] })),
          status: vi.fn(async () => undefined),
          start: vi.fn(),
        },
      },
    });
    render(<BotRosterView />);
    expect(screen.getByRole('dialog', { name: 'bots.import.title' })).toBeTruthy();
    await waitFor(() => expect(screen.getByRole('button', { name: 'bots.import.submit' })).toBeTruthy());
  });
});


describe('creating on another computer', () => {
  const peer = { deviceId: 'desk-b', name: 'Desk B', online: true, remoteControlEnabled: true, controlEnabled: true };
  function open() {
    mocks.devices = [{ ...peer }];
    const view = render(<BotRosterView inline />);
    const selector = screen.getByRole('combobox', { name: 'bots.cloud.homeLabel' });
    expect(selector.textContent).toContain('bots.cloud.thisComputer');
    fireEvent.keyDown(selector, { key: 'ArrowDown' });
    fireEvent.click(screen.getByRole('option', { name: 'Desk B' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Writer' } });
    return view;
  }
  it.each(['offline', 'revoked', 'removed'])('keeps the chosen computer when it becomes %s', async state => {
    const view = open();
    mocks.devices = state === 'removed' ? [] : [{ ...peer, online: state !== 'offline', controlEnabled: state !== 'revoked' }];
    view.rerender(<BotRosterView inline />);
    const button = screen.getByRole('button', { name: 'bots.guided.generate' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.submit(button.closest('form')!);
    expect(mocks.addBotProfileAndWait).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain(state === 'revoked' ? 'homeControlOff' : 'homeOffline');
  });
  const ref = { collectionId: 'teammates', kind: 'bot', id: 'create' };
  const getEditor = (grant: string, creationModelChain?: string) => ({
      ref, revision: '1', display: { title: 'Create' }, actions: [{ id: grant, label: 'Create' }],
      blocks: [{ id: 'create', primitive: 'form', fallbackMarkdown: 'Create', data: { actionId: grant, ...(creationModelChain === undefined ? {} : { creationModelChain }) } }],
    });

  it.each([
    ['DEVICE_LINK_ACCESS_REVOKED', 'homeControlOff'],
    ['DEVICE_LINK_DEVICE_OFFLINE', 'homeOffline'],
  ])('shows the host refusal %s without creating locally', async (code, reason) => {
    const invoke = vi.fn();
    const openLink = vi.fn().mockRejectedValue(new Error(`[${code}] unavailable`));
    Object.defineProperty(window.electronAPI, 'deviceLink', { configurable: true, value: { invoke, openLink } });
    open();
    const button = screen.getByRole('button', { name: 'bots.guided.generate' }) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(button);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain(reason));
    expect(openLink).toHaveBeenCalledWith('desk-b');
    expect(invoke).not.toHaveBeenCalled();
    expect(mocks.addBotProfileAndWait).not.toHaveBeenCalled();
  });
  it.each(['remote', 'local'])('submits the previewed portrait after switching the cat to %s', async destination => {
    const invoke = vi.fn().mockResolvedValueOnce(getEditor('grant'))
      .mockResolvedValueOnce({ effects: [{ kind: 'navigate', target: { kind: 'resource', ref: { ...ref, id: 'bot_writer' } } }] });
    Object.defineProperty(window.electronAPI, 'deviceLink', { configurable: true, value: { invoke, openLink: vi.fn().mockResolvedValue({}) } });
    mocks.devices = [{ ...peer }];
    render(<BotRosterView inline />);
    fireEvent.click(screen.getByRole('button', { name: 'Black cat' }));
    const preview = screen.getByTestId('portrait');
    expect(preview.textContent).toBe(LIVE_BLACK_CAT_AVATAR);
    const selectHome = (name: string) => {
      fireEvent.keyDown(screen.getByRole('combobox', { name: 'bots.cloud.homeLabel' }), { key: 'ArrowDown' });
      fireEvent.click(screen.getByRole('option', { name }));
    };
    selectHome('Desk B');
    expect(screen.queryByRole('button', { name: 'Black cat' })).toBeNull();
    await waitFor(() => expect(preview.textContent).toBe('data:image/png;base64,cG9ydHJhaXQ='));
    if (destination === 'local') {
      selectHome('bots.cloud.thisComputer');
      expect(preview.textContent).toBe(LIVE_BLACK_CAT_AVATAR);
    }
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Writer' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.guided.generate' }));
    if (destination === 'remote') {
      await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/bots/remote/desk-b/bot_writer'));
      expect(invoke.mock.calls[1][2][0].input.avatarImageBase64).toBe(preview.textContent!.split(',')[1]);
    } else {
      await waitFor(() => expect(mocks.addBotProfileAndWait).toHaveBeenCalledWith(expect.objectContaining({ avatar: preview.textContent })));
    }
  });

  it('opens the confirmed buddy on the selected host on first submission', async () => {
    const invoke = vi.fn().mockResolvedValueOnce(getEditor('grant'))
      .mockResolvedValueOnce({ effects: [{ kind: 'navigate', target: { kind: 'resource', ref: { ...ref, id: 'bot_writer' } } }] });
    Object.defineProperty(window.electronAPI, 'deviceLink', { configurable: true, value: { invoke, openLink: vi.fn().mockResolvedValue({}) } });
    open();
    const button = screen.getByRole('button', { name: 'bots.guided.generate' }) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(button);
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/bots/remote/desk-b/bot_writer'));
    expect(invoke.mock.calls.map(call => call[0])).toEqual(['desk-b', 'desk-b']);
    expect(mocks.addBotProfileAndWait).not.toHaveBeenCalled();
  });
  it.each([false, true])('unlocks a confirmed name conflict so a renamed submission gets a new intent (prior uncertainty: %s)', async uncertain => {
    const invoke = vi.fn();
    if (uncertain) invoke.mockResolvedValueOnce(getEditor('lost-grant')).mockRejectedValueOnce(new Error('Connection lost'));
    invoke.mockResolvedValueOnce(getEditor('name-grant')).mockRejectedValueOnce(new Error('[ALREADY_EXISTS] Buddy name already exists'))
      .mockResolvedValueOnce(getEditor('renamed-grant')).mockResolvedValueOnce({
        effects: [{ kind: 'navigate', target: { kind: 'resource', ref: { ...ref, id: 'bot_renamed' } } }],
      });
    Object.defineProperty(window.electronAPI, 'deviceLink', { configurable: true, value: { invoke, openLink: vi.fn().mockResolvedValue({}) } });
    open();
    const button = screen.getByRole('button', { name: 'bots.guided.generate' }) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(button);
    const name = screen.getByRole('textbox') as HTMLInputElement;
    if (uncertain) {
      await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('remoteCreateUnconfirmed'));
      expect(name.disabled).toBe(true);
      fireEvent.click(button);
    }
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('duplicateName'));
    expect(name.disabled).toBe(false);
    fireEvent.change(name, { target: { value: 'Editor' } });
    fireEvent.click(button);
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/bots/remote/desk-b/bot_renamed'));
    const submits = invoke.mock.calls.filter(([, channel]) => channel === 'maker:remote-resources:invoke');
    expect(submits.map(([host, , [req]]) => [host, req.input.name])).toEqual([
      ...(uncertain ? [['desk-b', 'Writer']] : []), ['desk-b', 'Writer'], ['desk-b', 'Editor'],
    ]);
    const ids = submits.map(([, , [req]]) => req.input.requestId);
    if (uncertain) expect(ids[0]).toBe(ids[1]);
    expect(ids.at(-1)).not.toBe(ids[0]);
    expect(mocks.addBotProfileAndWait).not.toHaveBeenCalled();
  });
  it('keeps the form editable without writing when B has no default model', async () => {
    const invoke = vi.fn().mockResolvedValue(getEditor('grant', '[]'));
    Object.defineProperty(window.electronAPI, 'deviceLink', { configurable: true, value: { invoke, openLink: vi.fn().mockResolvedValue({}) } });
    open();
    const button = screen.getByRole('button', { name: 'bots.guided.generate' }) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(button);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('remoteDefaultModelRequired'));
    expect((screen.getByRole('textbox') as HTMLInputElement).disabled).toBe(false);
    expect((screen.getByRole('combobox') as HTMLButtonElement).disabled).toBe(false);
    expect(invoke.mock.calls.map(([, channel]) => channel)).toEqual(['maker:remote-resources:get']);
    expect(mocks.addBotProfileAndWait).not.toHaveBeenCalled();
  });
  it.each([false, true])('distinguishes a model sync rejection from a missing earlier receipt (prior uncertainty: %s)', async uncertain => {
    const invoke = vi.fn();
    if (uncertain) invoke.mockResolvedValueOnce(getEditor('first')).mockRejectedValueOnce(new Error('Disconnected'));
    invoke.mockResolvedValueOnce(getEditor('waiting')).mockRejectedValueOnce(new Error('[MODEL_VISIBILITY_NOT_READY] Model settings have not synced'))
      .mockResolvedValueOnce(getEditor('synced')).mockResolvedValueOnce({
        effects: [{ kind: 'navigate', target: { kind: 'resource', ref: { ...ref, id: 'bot_writer' } } }],
      });
    Object.defineProperty(window.electronAPI, 'deviceLink', { configurable: true, value: { invoke, openLink: vi.fn().mockResolvedValue({}) } });
    open();
    const button = screen.getByRole('button', { name: 'bots.guided.generate' });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    if (uncertain) {
      fireEvent.click(button);
      await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('remoteCreateUnconfirmed'));
    }
    fireEvent.click(button);
    await waitFor(() => expect(invoke).toHaveBeenCalledTimes(uncertain ? 4 : 2));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain(uncertain ? 'remoteCreateUnconfirmed' : 'remoteModelSyncRequired'));
    expect((screen.getByRole('textbox') as HTMLInputElement).disabled).toBe(uncertain);
    expect((screen.getByRole('combobox') as HTMLButtonElement).disabled).toBe(uncertain);
    expect(mocks.navigate).not.toHaveBeenCalled();
    if (!uncertain) fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Editor' } });
    fireEvent.click(button);
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/bots/remote/desk-b/bot_writer'));
    const inputs = invoke.mock.calls.filter(([, channel]) => channel === 'maker:remote-resources:invoke').map(([, , [req]]) => req.input);
    expect(inputs).toHaveLength(uncertain ? 3 : 2);
    if (uncertain) expect(inputs).toEqual([inputs[0], inputs[0], inputs[0]]);
    else {
      expect(inputs[1].name).toBe('Editor');
      expect(inputs[1].requestId).not.toBe(inputs[0].requestId);
    }
    expect(mocks.addBotProfileAndWait).not.toHaveBeenCalled();
  });
  it('reopens the same buddy on B after an interrupted creation receipt', async () => {
    const invoke = vi.fn().mockResolvedValueOnce(getEditor('grant-1')).mockRejectedValueOnce(new Error('Disconnected'))
      .mockResolvedValueOnce(getEditor('grant-2', '[]')).mockResolvedValueOnce({
        effects: [{ kind: 'navigate', target: { kind: 'resource', ref: { ...ref, id: 'bot_writer' } } }],
      });
    Object.defineProperty(window.electronAPI, 'deviceLink', { configurable: true, value: { invoke, openLink: vi.fn().mockResolvedValue({}) } });
    open();
    const button = screen.getByRole('button', { name: 'bots.guided.generate' }) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(button);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('remoteCreateUnconfirmed'));
    expect(mocks.navigate).not.toHaveBeenCalled();
    fireEvent.click(button);
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/bots/remote/desk-b/bot_writer'));
    const sends = invoke.mock.calls.filter(([, channel]) => channel === 'maker:remote-resources:invoke');
    expect(sends.map(([host, , [req]]) => [host, req.actionId])).toEqual([['desk-b', 'grant-1'], ['desk-b', 'grant-2']]);
    expect(sends[0][2][0].input).toEqual({ name: 'Writer', avatarImageBase64: 'cG9ydHJhaXQ=', requestId: expect.any(String) });
    expect(sends[1][2][0].input).toEqual(sends[0][2][0].input);
    expect(mocks.addBotProfileAndWait).not.toHaveBeenCalled();
  });
  it('hides the target computer selector when other computers are offline or have remote control disabled', () => {
    mocks.devices = [
      { ...peer, deviceId: 'desk-off', name: 'Offline Desk', online: false },
      { ...peer, deviceId: 'desk-ctrl', name: 'No Control Desk', remoteControlEnabled: false },
    ];
    render(<BotRosterView inline />);
    expect(screen.queryByRole('combobox', { name: 'bots.cloud.homeLabel' })).toBeNull();
  });
  it('explains when the selected remote host does not support remote buddy creation', async () => {
    const invoke = vi.fn().mockRejectedValueOnce(new Error('[UNSUPPORTED_CAPABILITY] Unsupported'));
    Object.defineProperty(window.electronAPI, 'deviceLink', { configurable: true, value: { invoke, openLink: vi.fn().mockResolvedValue({}) } });
    open();
    const button = screen.getByRole('button', { name: 'bots.guided.generate' }) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(button);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('remoteCreateUnsupported'));
    expect(mocks.addBotProfileAndWait).not.toHaveBeenCalled();
  });
});
