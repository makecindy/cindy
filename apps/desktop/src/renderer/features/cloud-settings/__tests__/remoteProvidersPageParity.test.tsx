// @vitest-environment jsdom

// 测试价值
// - 生产入口与可观察结果：另一台设备的供应商页(RemoteProvidersPage)按那台设备的顺序列出供应商、显示它的
//   模型开关，开关、排序、删除、断开、模型面板、CLI 建议与收到的共享都发到那台设备；列表读不到时只重读列表；
//   组织连接状态在窗口隐藏时不读、慢回复不叠加、配置稳定后放慢。
// - Bug 依据：旧远程页(CloudProvidersSettings)删除时，它的测试守着的这些行为要在新页上逐条有用例接住，
//   否则换页后回退无人发现。
// - 现有覆盖缺口：remoteProvidersPage.test.tsx 守读取与入口，remoteProvidersPageWrites.test.tsx 守 op 映射，
//   cloud-provider-setup.test.tsx 守添加与登录；这里补点击后的完整路径。
// - 最小失败输入与 tier：一台带自定义网关、OpenAI、组织供应商与一份收到的共享的实例；unit。

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';

import { HIDDEN_ANIMATION_ATTR } from '@/lib/hiddenAnimationGate';
import {
  CLOUD_PROVIDER_SETTINGS_CHANNEL,
  CLOUD_PROVIDER_SETTINGS_OPS,
} from '../../../../shared/cloudProviderSettings';
import type { ManagementItem } from '../../../../shared/settingsManagement';
import type { CloudSettingsClient } from '../client';
import { RemoteProvidersPage } from '../RemoteProvidersPage';

vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en', resolvedLanguage: 'en' },
  }),
}));
vi.mock('@/contexts/AuthContext', async (original) => ({
  ...(await original<typeof import('@/contexts/AuthContext')>()),
  useAuth: () => ({ mode: 'cloud', user: { membershipKind: 'personal' }, dataOwnerId: 'account-1', exitLocalMode: vi.fn() }),
}));
const dialogs = vi.hoisted(() => ({
  confirm: vi.fn<(options: unknown) => Promise<boolean>>(async () => true),
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: dialogs.confirm }),
}));
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }));
vi.mock('@/lib/toast', () => ({ toast: toasts }));
vi.mock('@/hooks/useModelPricing', () => ({
  useGatewayModelPricing: () => null,
  useReferenceModelPricing: () => null,
}));
vi.mock('@/hooks/useDeviceProviders', async (original) => ({
  ...(await original<typeof import('@/hooks/useDeviceProviders')>()),
  useDeviceProviders: () => ({ providers: [], loading: false, error: null, unsupported: false }),
}));
vi.mock('@/components/settings/useProviderSubscriptionCard', () => ({
  useDeviceProviderSubscriptionCard: () => null,
}));
vi.mock('@/features/provider-share/providerShareStore', () => ({
  useProviderSharePendingRequests: () => [],
  // This computer's list; the page shows the instance's instead.
  useProviderShareReceived: () => ({ received: [], loaded: true }),
  ensureProviderShareReceivedStarted: () => undefined,
  requestProviderShareJoin: () => undefined,
}));
vi.mock('@/components/icons/ProviderLogoMark', () => ({
  hasProviderLogo: () => false,
  ProviderLogoMark: () => null,
}));

const OWNER = 3;
const visibilityKey = (agent: string, providerId: string, modelId: string) => `${agent}:${providerId}:${modelId}`;
const model = (id: string) => ({ id, name: id, contextWindow: 200_000, efforts: [], defaultEffort: null });
const providers = [
  {
    id: 'openai', name: 'OpenAI', source: 'builtin', agents: ['codex'], auth: { method: 'oauth', native: 'codex' },
    routing: {}, models: { codex: [model('gpt-a')] }, connected: true, remoteInvocationEnabled: false,
  },
  {
    id: 'web-1', name: 'My gateway', source: 'user', agents: ['codex'], auth: { method: 'apiKey' },
    routing: { codex: { upstream: 'https://gateway.example.test/v1', wireProtocol: 'openai-chat' } },
    models: { codex: [model('m-1'), model('m-2')] }, connected: true,
  },
  {
    id: 'anthropic', name: 'Anthropic', source: 'builtin', agents: ['claude-code'], auth: { method: 'oauth', native: 'claude' },
    routing: {}, models: { 'claude-code': [model('opus')] }, connected: false,
  },
] as unknown as ProviderView[];
const organization = {
  id: 'org-1', name: 'Org pool', source: 'organization', agents: ['codex'], auth: { method: 'apiKey' },
  routing: {}, models: { codex: [model('o-1')] }, connected: true,
} as unknown as ProviderView;
const proxy = {
  id: 'proxy-1', name: 'Open proxy', source: 'user', agents: ['pi'], auth: { method: 'none' },
  routing: { pi: { upstream: 'https://proxy.example.test/v1' } }, models: { pi: [model('p-1')] }, connected: true,
} as unknown as ProviderView;
const share = {
  shareId: 'share-1', memberId: 'member-1', providerId: 'anthropic', providerLabel: 'Shared Claude',
  hostDeviceId: 'host', deviceName: 'Host', status: 'active', hostOnline: true, hostCapable: true,
  owner: { displayName: 'Ada', avatarUrl: null, region: 'cn' },
};

type Request = Record<string, unknown> & { op: string };

function setup(options: {
  /** The instance runtime predates the channel. */
  unsupported?: boolean;
  extraProviders?: ProviderView[];
  /** The list cannot be read until this returns false. */
  listFails?: () => boolean;
  /** The instance's organization connection status. */
  byok?: () => Promise<unknown>;
  detections?: unknown[];
  received?: unknown[];
  /** The instance's management tickets. */
  items?: ManagementItem[];
} = {}) {
  let listed = [...providers, ...(options.extraProviders ?? [])];
  let revision = 1;
  let overrides: Record<string, boolean> = { [visibilityKey('codex', 'web-1', 'm-2')]: false };
  const visibility = () => ({ status: 'ready', revision: `r${revision}`, overrides: { ...overrides } });
  const receipt = (value: unknown, catalogChanged = false) => ({ ok: true, ownerGeneration: OWNER, catalogChanged, value });
  const invoke = vi.fn(async (_deviceId: string, channel: string, [request]: [Request]) => {
    if (channel !== CLOUD_PROVIDER_SETTINGS_CHANNEL) throw Error(`UNEXPECTED ${channel}`);
    if (options.unsupported) throw Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] not allowed');
    switch (request.op) {
      case 'list':
        if (options.listFails?.()) throw Error('[DEVICE_LINK_TIMEOUT] timeout');
        return {
          version: 1, ownerGeneration: OWNER, providers: listed,
          providerOrder: ['web-1', 'openai'], visibility: visibility(), supportedOps: [...CLOUD_PROVIDER_SETTINGS_OPS],
          shareActions: ['received', 'get-credential-consent', 'set-credential-consent', 'leave', 'insights'],
        };
      // As the instance answers: the receipt carries the new visibility and no catalog change.
      case 'visibility-set':
      case 'visibility-reset': {
        const { targets, enabled } = request as unknown as { targets: Array<{ agent: string; modelId: string }>; enabled?: boolean };
        overrides = { ...overrides };
        for (const target of targets) {
          const key = visibilityKey(target.agent, request.providerId as string, target.modelId);
          if (request.op === 'visibility-set') overrides[key] = enabled!;
          else delete overrides[key];
        }
        revision += 1;
        return { ok: true, ownerGeneration: OWNER, catalogChanged: false, visibility: visibility() };
      }
      case 'xd':
        return receipt({ state: 'ok', source: 'server', endpoint: null, accountTier: null });
      case 'byok':
        return receipt(options.byok ? await options.byok() : { state: 'ready', providers: [] });
      case 'cli-scan':
        return receipt({ detections: options.detections ?? [] });
      case 'share': {
        const command = request.command as { action: string; skip?: boolean };
        return receipt(command.action === 'received' ? (options.received ?? []) : { skip: command.skip === true });
      }
      case 'model-call':
        return receipt({ limit: null, isCustomized: false }, false);
      case 'codex-limits':
      case 'account-usage':
        return receipt(null);
      case 'provider-view':
        return receipt(listed.find((p) => p.id === request.providerId));
      case 'setup-stage':
        return receipt({ stageId: '00000000-0000-4000-8000-0000000000aa' });
      case 'setup-result':
        return receipt({ status: 'done', value: { ok: true } });
      default:
        return receipt(null, true);
    }
  });
  Object.assign(window, {
    electronAPI: new Proxy(
      { deviceLink: { invoke }, openExternal: async () => ({ success: true }) },
      {
        get(target, key) {
          if (key in target) return target[key as keyof typeof target];
          // This computer's share store only listens; the list shown is the instance's.
          if (key === 'providerShare') return { command: async () => [], onReceivedChanged: () => () => undefined };
          throw Error(`LOCAL_API_FORBIDDEN ${String(key)}`);
        },
      },
    ),
  });
  const manage = vi.fn(async (request: { operation: string; actionId?: string; operationId?: string }) => {
    if (request.operation === 'list') return { kind: 'page', section: 'providers', items: options.items ?? [] };
    // The instance drops the connection whose ticket ran.
    const item = options.items?.find((entry) => entry.actions.some((action) => action.id === request.actionId));
    if (request.operation === 'run' && item)
      listed = listed.map((p) => (`provider:${p.id}` === item.id ? ({ ...p, connected: false } as ProviderView) : p));
    return { kind: 'operation', operationId: request.operationId, phase: 'succeeded' };
  });
  render(
    <MemoryRouter>
      <RemoteProvidersPage client={{ manage } as unknown as CloudSettingsClient} online active name="Cloud one"
        deviceId="cloud-device-000000000000000000000001" />
    </MemoryRouter>,
  );
  const sent = () => invoke.mock.calls.map((call) => call[2][0]);
  const lists = () => sent().filter((request) => request.op === 'list').length;
  return { invoke, manage, sent, lists };
}

const select = async (name: string | RegExp) => {
  const row = (await screen.findAllByText(name)).find((node) => node.closest('.provider-settings-sortable-row'));
  fireEvent.click(row!);
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  dialogs.confirm.mockImplementation(async () => true);
});

describe('the instance list on its page', () => {
  it('lists the instance providers in its own order with its own model visibility', async () => {
    setup();
    expect(await screen.findByRole('switch', { name: 'm-1' })).toBeTruthy();
    const names = screen
      .getAllByText(/^(My gateway|OpenAI)$/)
      .filter((node) => node.closest('.provider-settings-sortable-row'))
      .map((node) => node.textContent);
    expect(names).toEqual(['My gateway', 'OpenAI']);
    expect(screen.getByRole('switch', { name: 'm-1' }).getAttribute('aria-checked')).toBe('true');
    // The instance's own override, not this computer's, hides m-2.
    expect(screen.getByRole('switch', { name: 'm-2' }).getAttribute('aria-checked')).toBe('false');
  });

  it('writes model visibility with the owner generation and revision, and takes the receipt without rereading', async () => {
    const { sent, lists } = setup();
    const toggle = await screen.findByRole('switch', { name: 'm-1' });
    const before = lists();
    fireEvent.click(toggle);
    await waitFor(() => expect(sent()).toContainEqual({
      op: 'visibility-set', providerId: 'web-1', targets: [{ agent: 'codex', modelId: 'm-1' }], enabled: false,
      ownerGeneration: OWNER, revision: 'r1',
    }));
    await waitFor(() => expect(screen.getByRole('switch', { name: 'm-1' }).getAttribute('aria-checked')).toBe('false'));
    expect(lists()).toBe(before);
  });

  it('reorders providers on the instance from the keyboard', async () => {
    const { sent } = setup();
    const [handle] = await screen.findAllByRole('button', { name: 'settings.providers.order.handle' });
    fireEvent.keyDown(handle!, { key: 'ArrowDown' });
    await waitFor(() => expect(sent()).toContainEqual(
      expect.objectContaining({ op: 'order', providerIds: ['openai', 'web-1'], ownerGeneration: OWNER }),
    ));
  });

  it('keeps the sign-in list on a runtime without the channel', async () => {
    setup({ unsupported: true });
    expect(await screen.findByText('cloudSettings.authScope')).toBeTruthy();
    expect(screen.queryByText('settings.providers.subtitle')).toBeNull();
    expect(screen.queryByRole('button', { name: 'settings.providers.addProvider' })).toBeNull();
  });

  it('says a list it cannot read under the title and reloads only the list', async () => {
    let fails = true;
    const { lists, manage } = setup({ listFails: () => fails });
    const section = await screen.findByRole('region', { name: 'settings.providers.title' });
    const retry = await within(section).findByRole('button', { name: 'settings.providers.catalogRecovery.retry' });
    const before = lists();
    const manages = manage.mock.calls.length;
    fails = false;
    fireEvent.click(retry);
    expect(await screen.findByRole('switch', { name: 'm-1' })).toBeTruthy();
    expect(lists()).toBe(before + 1);
    // The sign-in tickets are read once, when the page first shows its content; nothing else is reread.
    expect(manages).toBe(0);
    expect(manage.mock.calls.filter(([request]) => request.operation === 'list')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'settings.providers.catalogRecovery.retry' })).toBeNull();
  });
});

describe('deleting a provider on the instance', () => {
  const remove = async (name: string) => {
    await select(name);
    fireEvent.keyDown(await screen.findByRole('button', { name: 'settings.providers.detail.moreActionsAria' }), { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'settings.providers.custom.deleteAria' }));
  };
  const removals = (sent: () => Request[]) =>
    sent().filter((request) => request.op === 'presentation' || request.op === 'custom-delete');

  it.each(['OpenAI', 'My gateway'])('asks first and keeps %s when cancelled', async (name) => {
    dialogs.confirm.mockImplementation(async () => false);
    const { sent, manage } = setup();
    await remove(name);
    await waitFor(() => expect(dialogs.confirm).toHaveBeenCalled());
    expect(dialogs.confirm.mock.calls.at(-1)![0]).toMatchObject({
      title: 'settings.providers.custom.deleteConfirm.title',
      confirmText: 'settings.providers.custom.deleteConfirm.confirm',
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(removals(sent)).toEqual([]);
    expect(manage.mock.calls.filter(([request]) => request.operation === 'run')).toEqual([]);
  });

  // The local page's order: keep the entry for a reconnect, sign out on the instance, then remove it.
  it('removes a built-in provider after confirmation, signing it out first like the local page', async () => {
    const disconnect = {
      id: 'provider:openai', label: 'OpenAI', status: 'connected', group: 'management.currentProviders',
      actions: [{ id: 'x-openai', label: 'management.actions.disconnect', intent: 'disconnect', fields: [], expiresAt: 9e15 }],
    } as unknown as ManagementItem;
    const { sent, manage } = setup({ items: [disconnect] });
    await remove('OpenAI');
    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith('settings.providers.custom.toast.deleted'));
    expect(removals(sent)).toEqual([
      { op: 'presentation', providerId: 'openai', action: 'restore', ownerGeneration: OWNER },
      { op: 'presentation', providerId: 'openai', action: 'remove', ownerGeneration: OWNER },
    ]);
    expect(manage).toHaveBeenCalledWith(expect.objectContaining({ operation: 'run', actionId: 'x-openai' }));
  });
});

describe('custom connection header on the instance', () => {
  it('offers disconnect only for a key-based endpoint, like the local header', async () => {
    setup({ extraProviders: [proxy] });
    await select('My gateway');
    expect(await screen.findByRole('button', { name: 'settings.providers.button.disconnect' })).toBeTruthy();
    await select('Open proxy');
    await waitFor(() => expect(screen.queryByRole('button', { name: 'settings.providers.button.disconnect' })).toBeNull());
    expect(screen.getByText('settings.providers.pill.configured')).toBeTruthy();
  });
});

describe('organization connection status on the instance', () => {
  const status = (state: string) => ({ state: 'ready', providers: [{ providerId: 'org-1', state }] });
  const statusReads = (sent: () => Request[]) => sent().filter((request) => request.op === 'byok').length;
  afterEach(() => {
    document.documentElement.removeAttribute(HIDDEN_ANIMATION_ATTR);
    vi.useRealTimers();
  });

  it('stops while the window is hidden and reads again within one ask once it is back', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { sent } = setup({ extraProviders: [organization], byok: async () => status('pending') });
    await select('Org pool');
    await waitFor(() => expect(statusReads(sent)).toBe(1));
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(statusReads(sent)).toBe(2);
    await act(async () => document.documentElement.setAttribute(HIDDEN_ANIMATION_ATTR, 'true'));
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(statusReads(sent)).toBe(2);
    await act(async () => document.documentElement.removeAttribute(HIDDEN_ANIMATION_ATTR));
    // The page asks every 5 s; the first ask after the window is back reads.
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(statusReads(sent)).toBe(3);
  });

  it('waits for a slow reply and reads a settled configuration less often', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let answer!: () => void;
    const slow = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const { sent } = setup({
      extraProviders: [organization],
      byok: async () => {
        await slow;
        return status('ready');
      },
    });
    await select('Org pool');
    await waitFor(() => expect(statusReads(sent)).toBe(1));
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(statusReads(sent)).toBe(1);
    await act(async () => answer());
    // Settled: the next read is 15 s after the reply, on the page's next 5 s ask.
    await act(() => vi.advanceTimersByTimeAsync(14_000));
    expect(statusReads(sent)).toBe(1);
    await act(() => vi.advanceTimersByTimeAsync(6_000));
    expect(statusReads(sent)).toBe(2);
  });
});

describe('model panel on the instance', () => {
  it('opens the local model panel and reads the instance context limit', async () => {
    const { sent } = setup();
    const open = await screen.findAllByRole('button', { name: 'settings.providers.models.advanced.openAria' });
    fireEvent.click(open[0]!);
    expect(await screen.findByRole('dialog')).toBeTruthy();
    await waitFor(() => expect(sent()).toContainEqual(expect.objectContaining({
      op: 'model-call', call: 'context-get', ownerGeneration: OWNER,
      target: expect.objectContaining({ providerId: 'web-1', agent: 'codex' }),
    })));
  });

  it('restores a customized model display to the instance default from the panel', async () => {
    const { sent } = setup();
    await screen.findByRole('switch', { name: 'm-2' });
    fireEvent.click(screen.getAllByRole('button', { name: 'settings.providers.models.advanced.openAria' })[1]!);
    const panel = await screen.findByRole('dialog');
    fireEvent.click(await within(panel).findByRole('button', { name: 'settings.providers.models.advanced.restoreDefault' }));
    await waitFor(() => expect(sent()).toContainEqual(expect.objectContaining({
      op: 'visibility-reset', providerId: 'web-1', targets: [{ agent: 'codex', modelId: 'm-2' }], ownerGeneration: OWNER,
    })));
  });

  it('offers the restore right after the switch is turned off and back on', async () => {
    setup();
    await screen.findByRole('switch', { name: 'm-1' });
    fireEvent.click(screen.getAllByRole('button', { name: 'settings.providers.models.advanced.openAria' })[0]!);
    const panel = await screen.findByRole('dialog');
    const restore = () => within(panel).queryByRole('button', { name: 'settings.providers.models.advanced.restoreDefault' });
    expect(restore()).toBeNull();
    const toggle = await within(panel).findByRole('switch', { name: /m-1/ });
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('false'));
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'));
    // Turned back on, the instance keeps an explicit override.
    await waitFor(() => expect(restore()).toBeTruthy());
  });
});

describe('CLI suggestions on the instance', () => {
  it("suggests the instance's signed-in CLI provider and opens its setup", async () => {
    const { sent } = setup({
      detections: [{ cli: 'claude-cli', providerId: 'anthropic', installed: true, loggedIn: true, sharedWithCindy: false }],
    });
    const suggestion = await screen.findByRole('button', { name: /settings\.providers\.detect\.action/ });
    expect(sent()).toContainEqual(expect.objectContaining({ op: 'cli-scan' }));
    expect(suggestion.title).toBe('settings.providers.detect.hintLoggedIn');
    fireEvent.click(suggestion);
    const wizard = await screen.findByRole('dialog');
    expect(within(wizard).getAllByText('Anthropic').length).toBeGreaterThan(0);
  });
});

describe('shares on the instance', () => {
  it('lists the instance received shares and writes trust on the instance', async () => {
    const { sent } = setup({ received: [share] });
    fireEvent.click(await screen.findByRole('button', { name: /Shared Claude/ }));
    const detail = await screen.findByTestId('provider-share-received-detail');
    await waitFor(() => expect(sent()).toContainEqual(expect.objectContaining({
      op: 'share', command: { action: 'get-credential-consent', shareId: 'share-1' },
    })));
    const trust = within(detail).getByRole('switch');
    await waitFor(() => expect((trust as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(trust);
    await waitFor(() => expect(sent()).toContainEqual(expect.objectContaining({
      op: 'share', command: { action: 'set-credential-consent', shareId: 'share-1', skip: true },
    })));
  });
});
