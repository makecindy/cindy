// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createInstance } from 'i18next';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BetaRecoveryAction, BetaRecoveryResult } from '../../shared/betaRecovery';
import { BetaRecoveryStartup } from '@/components/beta-recovery/BetaRecoveryHistory';
import { LocalDbFatalScreen } from '@/components/error/LocalDbFatalScreen';
import { BetaChannelCell } from '@/components/settings/BetaChannelCell';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import zh from '@/i18n/locales/zh-CN/common.json';

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  prependCreated: vi.fn(),
  sendMessage: vi.fn(),
  setSessionRuntime: vi.fn(),
  error: vi.fn(),
  success: vi.fn(),
}));

vi.mock('@/lib/toast', () => ({ toast: mocks }));
vi.mock('@/lib/sessionService', () => ({ create: mocks.create }));
vi.mock('@/lib/sessionsStore', () => ({ sessionsStore: mocks }));
vi.mock('@/lib/makerChatStore', () => ({ makerChatStore: mocks }));
vi.mock('@/state/newMakerDraft', () => ({
  getDraft: () => ({ vendor: 'cc', localBuiltinVendor: 'codex' }),
}));
vi.mock('@/features/cc-agent/lib/directLocalSessionDefaults', () => ({
  resolveDirectLocalSessionDefaults: () => ({
    model: 'local-model', providerId: 'local-provider', effort: 'high', permissionMode: 'ask', fastMode: false,
  }),
}));

const i18n = createInstance();
const copy = zh.settings.betaChannel.recovery;
const date = Date.UTC(2026, 8, 10, 3, 4);
const report = 'D:\\Reports & Files\\beta.txt';
const betaRecovery = vi.fn<(action: BetaRecoveryAction) => Promise<BetaRecoveryResult>>();
const setChannel = vi.fn(async (payload: { enableBeta: boolean }) => payload);
const original = Object.getOwnPropertyDescriptor(window, 'electronAPI');
let status: BetaRecoveryResult;
let plan: BetaRecoveryResult['plan'];

function mount(content: ReactNode) {
  return render(
    <I18nextProvider i18n={i18n}>
      <MemoryRouter>
        <ConfirmDialogProvider>
          <Routes>
            <Route path="/" element={content} />
            <Route path="/cc-agent/new-session" element={<span>opened</span>} />
          </Routes>
        </ConfirmDialogProvider>
      </MemoryRouter>
    </I18nextProvider>,
  );
}

async function click(name: string) {
  const button = await screen.findByRole('button', { name });
  await act(async () => { fireEvent.click(button); });
}

beforeAll(async () => {
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zh } }, interpolation: { escapeValue: false } });
});

beforeEach(() => {
  vi.clearAllMocks();
  setDataOwnerGeneration('first');
  status = { available: true };
  plan = { mode: 'backup', version: '1.2.3', restoredAt: date, multiple: true };
  betaRecovery.mockImplementation(async (action) => {
    if (action === 'preview') return { available: true, plan };
    if (action === 'export') return { available: false, report };
    return status;
  });
  mocks.create.mockResolvedValue({ id: 'new-session', workingDir: 'D:\\Session' });
  mocks.sendMessage.mockResolvedValue(true);
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      betaRecovery,
      getUpdateChannelSettings: vi.fn().mockResolvedValue({ enableBeta: true }),
      onUpdateChannelSettings: vi.fn(() => vi.fn()),
      setUpdateChannelSettings: setChannel,
    },
  });
});

afterEach(() => {
  cleanup();
  setDataOwnerGeneration(null);
  if (original) Object.defineProperty(window, 'electronAPI', original);
  else Reflect.deleteProperty(window, 'electronAPI');
});

describe('returning from Beta', () => {
  it('stops Beta updates without a downgrade and offers recovery again with the switch off', async () => {
    mount(<BetaChannelCell />);
    await screen.findByText(copy.preview);
    fireEvent.click(screen.getByRole('switch'));
    await click(copy.wait);
    expect(setChannel).toHaveBeenCalledWith({ enableBeta: false });
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false');
    expect(betaRecovery).not.toHaveBeenCalledWith('preview');
    await click(copy.preview);
    expect(await screen.findByText(copy.backup.replace('{{date}}', new Date(date).toLocaleString('zh-CN')))).toBeTruthy();
    expect(screen.getByText(copy.multiple)).toBeTruthy();
    expect(screen.getByText(copy.restart)).toBeTruthy();
    await click(zh.commonUi.confirmDialog.cancel);
    expect(betaRecovery).not.toHaveBeenCalledWith('install');
  });

  it('shows the empty-history warning before installation, blocks double clicks and can retry after failure', async () => {
    plan = { mode: 'empty', version: '1.2.3', restoredAt: null, multiple: false };
    mount(<BetaChannelCell />);
    await screen.findByText(copy.preview);
    fireEvent.click(screen.getByRole('switch'));
    await screen.findByText(copy.switchTitle);
    await click(copy.preview);
    expect(await screen.findByText(copy.empty)).toBeTruthy();
    expect(screen.queryByText(copy.multiple)).toBeNull();
    expect(betaRecovery).not.toHaveBeenCalledWith('install');
    let reject!: (error: Error) => void;
    betaRecovery.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
    const button = screen.getByRole('button', { name: copy.install });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(screen.getByRole('status').textContent).toBe(copy.installing);
    expect(betaRecovery.mock.calls.filter(([action]) => action === 'install')).toHaveLength(1);
    await act(async () => reject(new Error('private details')));
    expect(mocks.error).toHaveBeenCalledWith(copy.installFailed);
    await click(copy.preview);
    expect(await screen.findByText(copy.empty)).toBeTruthy();
  });

  it('offers the same plan and keeps the original fatal screen after cancellation', async () => {
    plan = { mode: 'current', version: '1.2.3', restoredAt: null, multiple: false };
    mount(<LocalDbFatalScreen code="DB_INIT_FAILED" />);
    await click(copy.preview);
    expect(await screen.findByText(copy.current)).toBeTruthy();
    expect(screen.getByText(copy.title.replace('{{version}}', '1.2.3'))).toBeTruthy();
    await click(zh.commonUi.confirmDialog.cancel);
    expect(screen.getByText(zh.localDbFatal.initFailed.title)).toBeTruthy();
    await click(copy.preview);
    await click(copy.install);
    expect(betaRecovery).toHaveBeenCalledWith('install');
  });

  it('leaves the original fatal screen usable if recovery is unavailable', async () => {
    status = { available: false };
    const retry = vi.fn();
    await act(async () => { mount(<LocalDbFatalScreen code="DB_SCHEMA_LOCKED" onRetry={retry} />); });
    expect(screen.queryByText(copy.preview)).toBeNull();
    await click(zh.localDbFatal.schemaLease.retry);
    expect(retry).toHaveBeenCalledOnce();
  });

  it('does not install or change the channel when the recovery plan cannot be loaded', async () => {
    mount(<BetaChannelCell />);
    await screen.findByText(copy.preview);
    betaRecovery.mockRejectedValueOnce(new Error('private details'));
    await click(copy.preview);
    expect(mocks.error).toHaveBeenCalledWith(copy.previewFailed);
    expect(screen.queryByText(copy.install)).toBeNull();
    expect(setChannel).not.toHaveBeenCalled();
    expect(betaRecovery.mock.calls).toEqual([['status'], ['preview']]);
  });

  it('allows a fresh visit with Beta already off and still running a Beta build', async () => {
    vi.mocked(window.electronAPI.getUpdateChannelSettings).mockResolvedValue({
      enableBeta: false, isCustomized: true,
    });
    mount(<BetaChannelCell />);
    await click(copy.preview);
    expect(await screen.findByText(copy.title.replace('{{version}}', '1.2.3'))).toBeTruthy();
    expect(setChannel).not.toHaveBeenCalled();
    expect(betaRecovery.mock.calls).toEqual([['status'], ['preview']]);
  });
});

describe('archived Beta messages', () => {
  beforeEach(() => {
    status = { available: false, history: { restoredAt: null, prompt: true } };
  });

  it('dismisses the reminder without exporting or deleting and allows a later request from Settings', async () => {
    const view = mount(<BetaRecoveryStartup />);
    expect(await screen.findByText(copy.fresh)).toBeTruthy();
    expect(screen.getByText(copy.explain)).toBeTruthy();
    await click(zh.settings.betaChannel.restartLater);
    expect(betaRecovery.mock.calls).toEqual([['status'], ['dismiss']]);
    view.unmount();
    status = { available: false, history: { restoredAt: date, prompt: false } };
    mount(<><BetaRecoveryStartup /><BetaChannelCell /></>);
    await click(copy.recover);
    expect(await screen.findByText('opened')).toBeTruthy();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(betaRecovery).toHaveBeenCalledWith('export');
    expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({
      agentKind: 'codex', workspaceKind: 'dialogue', providerId: 'local-provider',
    }));
    expect(mocks.sendMessage).toHaveBeenCalledWith(
      'new-session', copy.request.replace('{{path}}', report), 'local-model', 'high', 'ask', 'D:\\Session',
    );
  });

  it('starts one ordinary session from the reminder, dismissing it even if the send fails', async () => {
    mocks.sendMessage.mockResolvedValue(false);
    mount(<BetaRecoveryStartup />);
    await click(copy.recover);
    await waitFor(() => expect(mocks.error).toHaveBeenCalledWith(copy.recoverFailed));
    expect(betaRecovery.mock.calls).toEqual([['status'], ['export'], ['dismiss']]);
    expect(mocks.sendMessage).toHaveBeenCalledOnce();
    expect(screen.queryByText('opened')).toBeNull();
  });

  it('does not send an exported path after switching accounts', async () => {
    mount(<BetaRecoveryStartup />);
    await screen.findByText(copy.recover);
    betaRecovery.mockImplementationOnce(async () => {
      setDataOwnerGeneration('second');
      return { available: false, report };
    });
    await click(copy.recover);
    await waitFor(() => expect(screen.queryByText(copy.recover)).toBeNull());
    expect(mocks.create).not.toHaveBeenCalled();
    expect(betaRecovery).not.toHaveBeenCalledWith('dismiss');
  });

  it('keeps the archive available after an export failure and does not create an empty session', async () => {
    mount(<BetaChannelCell />);
    await screen.findByText(copy.recover);
    betaRecovery.mockRejectedValueOnce(new Error('private details'));
    await click(copy.recover);
    expect(mocks.error).toHaveBeenCalledWith(copy.recoverFailed);
    expect(mocks.create).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: copy.recover }).hasAttribute('disabled')).toBe(false);
    expect(betaRecovery.mock.calls).toEqual([['status'], ['export']]);
  });

  it('does not add a session or send the report if the account changes while creating a session', async () => {
    mocks.create.mockImplementationOnce(async () => {
      setDataOwnerGeneration('second');
      return { id: 'new-session', workingDir: 'D:\\Session' };
    });
    mount(<BetaRecoveryStartup />);
    await click(copy.recover);
    await waitFor(() => expect(mocks.create).toHaveBeenCalledOnce());
    expect(mocks.prependCreated).not.toHaveBeenCalled();
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    expect(betaRecovery.mock.calls).toEqual([['status'], ['export']]);
  });

  it('keeps the archive and recovery action available after canceling deletion', async () => {
    mount(<BetaChannelCell />);
    await click(copy.discard);
    await click(zh.commonUi.confirmDialog.cancel);
    expect(screen.getByText(copy.recover)).toBeTruthy();
    expect(betaRecovery.mock.calls).toEqual([['status']]);
  });

  it('does not apply an old deletion confirmation to a different account', async () => {
    mount(<BetaChannelCell />);
    await click(copy.discard);
    setDataOwnerGeneration('second');
    await click(copy.discardConfirm);
    expect(betaRecovery.mock.calls).toEqual([['status']]);
  });

  it('requires an explicit destructive confirmation before removing the archive', async () => {
    mount(<BetaChannelCell />);
    await click(copy.discard);
    expect(await screen.findByText(copy.discardDescription)).toBeTruthy();
    expect(betaRecovery).not.toHaveBeenCalledWith('discard');
    await click(copy.discardConfirm);
    await waitFor(() => expect(screen.queryByText(copy.recover)).toBeNull());
    expect(betaRecovery.mock.calls).toEqual([['status'], ['discard']]);
  });
});
