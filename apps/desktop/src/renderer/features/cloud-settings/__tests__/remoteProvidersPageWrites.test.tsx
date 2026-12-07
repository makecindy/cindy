// @vitest-environment jsdom

// 测试价值
// - 生产入口与可观察结果：另一台设备的供应商页里，每个改动都按那台设备的通道发出对应的 op 与参数，
//   带上它列表的 ownerGeneration；列表已换代时不发；Key 只进管理工单，从不进通道；对方要求确认的
//   删除不会被当成成功。
// - Bug 依据：远程页复用本机页面(PR2c)，映射错的 op 会改错那台设备的设置，漏掉代际会覆盖别的窗口
//   刚做的改动，Key 进通道会落进对方日志。
// - 现有覆盖缺口：2b 只证明只读，没有任何写操作经过远程来源。
// - 最小失败输入与 tier：真实的目录、工单与来源，假的设备通道与工单接口，各写操作调用一次；unit。

import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { storedCustomProviderId, type ProviderView } from '@cindy/model-providers';

const captured = vi.hoisted(() => ({
  page: null as null | import('@/components/settings/providersPageSource').ProvidersPageSource,
  models: null as null | import('@/components/settings/modelSettingsSource').ModelSettingsSource,
  share: null as null | import('@/features/provider-share/providerShareSource').ProviderShareSource,
  setup: null as null | import('@/components/settings/providerSetupSource').ProviderSetupSource,
  rows: null as null | { refetch: () => Promise<unknown> },
}));

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en', resolvedLanguage: 'en' } }),
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: vi.fn(async () => true) }) }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() } }));
// The page itself is covered by remoteProvidersPage.test.tsx; here it only hands over its sources.
vi.mock('@/components/settings/ProvidersSection', async () => {
  const { useProvidersPageSource } = await import('@/components/settings/providersPageSource');
  const { useModelSettingsSource } = await import('@/components/settings/modelSettingsSource');
  const { useProviderShareSource } = await import('@/features/provider-share/providerShareSource');
  const { useProviderSetupSource } = await import('@/components/settings/providerSetupSource');
  return {
    ProvidersSection: () => {
      captured.page = useProvidersPageSource();
      captured.rows = captured.page.hooks.useProviders();
      captured.models = useModelSettingsSource();
      captured.share = useProviderShareSource();
      captured.setup = useProviderSetupSource();
      return null;
    },
  };
});

import { RemoteProvidersPage } from '../RemoteProvidersPage';
import type { CloudSettingsClient } from '../client';
import { CLOUD_PROVIDER_SETTINGS_CHANNEL, CLOUD_PROVIDER_SETTINGS_OPS } from '../../../../shared/cloudProviderSettings';
import type { ManagementItem } from '../../../../shared/settingsManagement';

const DEVICE = 'cloud-device-1';
const GENERATION = 3;
const KEY = 'typed-by-user';

const custom = {
  id: 'custom-1', name: 'My endpoint', source: 'user', agents: ['pi'], auth: { method: 'apiKey' },
  routing: { pi: { upstream: 'https://example.test/v1' } }, models: { pi: [{ id: 'm1', name: 'Model one' }] }, connected: true,
} as unknown as ProviderView;
const anthropic = {
  id: 'anthropic', name: 'Anthropic', source: 'builtin', agents: ['claude-code'], auth: { method: 'oauth', native: 'claude' },
  routing: {}, models: { 'claude-code': [] }, connected: true,
} as unknown as ProviderView;

const ticket = (id: string, intent: string) => ({
  id, label: intent, intent, expiresAt: 9e15,
  fields: [
    { name: 'stage', label: 'stage', kind: 'text', required: false, maxLength: 64 },
    { name: 'secrets', label: 'secrets', kind: 'password', required: false, maxLength: 16384 },
  ],
});
const items = [
  { id: 'setup:apply', label: 'Provider setup', status: 'available', group: 'management.providerSetup',
    actions: [ticket('00000000-0000-4000-8000-000000000001', 'connect')] },
  { id: 'provider:anthropic', label: 'Anthropic', status: 'connected', group: 'management.providers',
    actions: [ticket('00000000-0000-4000-8000-000000000002', 'disconnect')] },
] as unknown as ManagementItem[];

let requests: Array<Record<string, unknown>>;
let runs: Array<{ actionId: string; values: Record<string, string> }>;
let answers: Record<string, unknown>;
let providers: ProviderView[];
// The instance's list arrives a moment later, as over the device link.
let listLatency: boolean;
let listsInFlight = 0;

function mount({ supportedOps = [...CLOUD_PROVIDER_SETTINGS_OPS] as string[], online = true } = {}) {
  const invoke = vi.fn(async (deviceId: string, channel: string, [request]: [Record<string, unknown>]) => {
    if (deviceId !== DEVICE || channel !== CLOUD_PROVIDER_SETTINGS_CHANNEL) return new Promise(() => undefined);
    requests.push(request);
    const receipt = (value: unknown, catalogChanged = false) => ({ ok: true, ownerGeneration: GENERATION, catalogChanged, value });
    const name = [request.op, (request.command as { action?: string } | undefined)?.action ?? request.action]
      .filter(Boolean).join(':');
    if (name in answers) return receipt(answers[name], true);
    switch (request.op) {
      case 'list':
        if (listLatency) {
          listsInFlight++;
          await new Promise((resolve) => setTimeout(resolve, 0));
          listsInFlight--;
        }
        return {
          version: 1, ownerGeneration: GENERATION, providers, providerOrder: providers.map((p) => p.id),
          visibility: { status: 'ready', revision: 'r1', overrides: {} }, supportedOps,
          shareActions: ['received', 'get-credential-consent', 'set-credential-consent', 'leave', 'insights'],
        };
      case 'xd':
        return receipt({ state: 'ok', source: 'server', endpoint: null, accountTier: null });
      case 'byok':
        return receipt({ state: 'ok', providers: [] });
      case 'share':
        return receipt(request.command && (request.command as { action: string }).action === 'received' ? [] : null);
      case 'setup-stage':
        return receipt({ stageId: '00000000-0000-4000-8000-0000000000aa' });
      case 'setup-result':
        return receipt({ status: 'done', value: { ok: true } });
      default:
        return receipt(null, true);
    }
  });
  const manage = vi.fn(async (request: { operation: string; actionId?: string; operationId?: string; values?: Record<string, string> }) => {
    if (request.operation === 'list') return { kind: 'page', section: 'providers', items };
    if (request.operation === 'run') {
      runs.push({ actionId: request.actionId!, values: request.values ?? {} });
      // The instance drops the connection it was asked to.
      if (request.actionId === items[1]!.actions[0]!.id)
        providers = providers.map((p) => (p.id === 'anthropic' ? { ...p, connected: false } : p));
    }
    return { kind: 'operation', operationId: request.operationId, phase: 'succeeded' };
  });
  Object.assign(window, {
    electronAPI: new Proxy({ deviceLink: { invoke } } as Record<string, unknown>, {
      get(target, key) {
        if (key in target) return target[key as string];
        if (key === 'providerShare') return { command: async () => [], onReceivedChanged: () => () => undefined };
        // Nothing of this computer is read or changed.
        throw Error(`LOCAL_API_FORBIDDEN ${String(key)}`);
      },
    }),
  });
  render(
    <RemoteProvidersPage client={{ manage } as unknown as CloudSettingsClient} name="Cloud" online={online} active deviceId={DEVICE} />,
  );
  return { invoke, manage };
}

async function ready() {
  await waitFor(() => expect(captured.page).not.toBeNull());
  // Tickets and the instance's Cindy AI state are read on mount; writes start after.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** The requests a call sends, without the reads the page repeats on its own. */
async function sent(call: () => Promise<unknown>) {
  const before = requests.length;
  await act(async () => {
    await call();
  });
  // Leaving a share rereads the instance's received list, as a change rereads its list.
  return requests.slice(before).filter((request) => request.op !== 'list'
    && (request.command as { action?: string } | undefined)?.action !== 'received');
}

beforeEach(() => {
  requests = [];
  runs = [];
  answers = {};
  providers = [custom, anthropic];
  listLatency = false;
  captured.page = captured.models = captured.share = captured.setup = null;
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

/** Every change the page makes, with the request it sends. */
function changes(): Array<[string, () => Promise<unknown>, Record<string, unknown>]> {
  const { api } = captured.page!;
  const stamp = { ownerGeneration: GENERATION };
  return [
    ['order', () => api.maker.setProviderOrder(null, GENERATION, ['anthropic', 'custom-1']),
      { op: 'order', providerIds: ['anthropic', 'custom-1'] }],
    ['rename', () => api.maker.setProviderPresentation({ providerId: 'custom-1', action: 'rename', name: 'Lab', ...stamp } as never),
      { op: 'presentation', providerId: 'custom-1', action: 'rename', name: 'Lab' }],
    ['remove', () => api.maker.setProviderPresentation({ providerId: 'anthropic', action: 'remove', ...stamp } as never),
      { op: 'presentation', providerId: 'anthropic', action: 'remove' }],
    ['restore', () => api.maker.setProviderPresentation({ providerId: 'anthropic', action: 'restore', ...stamp } as never),
      { op: 'presentation', providerId: 'anthropic', action: 'restore' }],
    ['remote access', () => api.maker.setProviderRemoteAccess({ providerId: 'custom-1', enabled: false } as never),
      { op: 'remote-access', providerId: 'custom-1', enabled: false }],
    ['provider off', () => api.maker.setModelDisable({ kind: 'provider', providerId: 'custom-1', disabled: true } as never),
      { op: 'model-disable', kind: 'provider', providerId: 'custom-1', disabled: true }],
    ['refresh', () => api.maker.refreshBuiltinProviderModels('anthropic'), { op: 'refresh', providerId: 'anthropic' }],
    ['rediscover', () => api.maker.rediscoverModels('custom-1'), { op: 'rediscover', providerId: 'custom-1' }],
    ['cli scan', () => api.maker.scanLocalCli(), { op: 'cli-scan' }],
    ['byok refresh', () => api.modelAccess.retryByok(), { op: 'byok', action: 'retry' }],
    ['Cindy AI retry', () => api.modelAccess.retry(), { op: 'xd', action: 'retry' }],
    ['Cindy AI rotate', () => api.modelAccess.rotate(), { op: 'xd', action: 'rotate' }],
    ['custom save', () => api.customProviders.update({ id: 'custom-1', name: 'Lab', runtimes: {} } as never, {},
      { codexImageGenerationRestartPolicy: 'interrupt' }),
      { op: 'custom-update', config: expect.objectContaining({ name: 'Lab' }), options: { codexImageGenerationRestartPolicy: 'interrupt' } }],
    ['custom delete', () => api.customProviders.delete('custom-1', stamp as never),
      { op: 'custom-delete', providerId: storedCustomProviderId('custom-1') }],
    ['model visibility', async () => captured.models!.setModelVisibilities('custom-1', [{ agent: 'pi', modelId: 'm1' }] as never, false),
      { op: 'visibility-set', providerId: 'custom-1', targets: [{ agent: 'pi', modelId: 'm1' }], enabled: false, revision: 'r1' }],
    ['effort', async () => captured.models!.setEffort('pi', 'custom-1', 'm1', 'high' as never),
      { op: 'effort', agent: 'pi', providerId: 'custom-1', modelId: 'm1', effort: 'high' }],
    ['leave share', () => captured.share!.command({ action: 'leave', memberId: 'mem-1' } as never),
      { op: 'share', command: { action: 'leave', memberId: 'mem-1' } }],
    ['share trust', () => captured.share!.command({ action: 'set-credential-consent', shareId: 'share-1', skip: true } as never),
      { op: 'share', command: { action: 'set-credential-consent', shareId: 'share-1', skip: true } }],
  ];
}

describe('remote providers page writes', () => {
  it('sends each change as its op with the instance list generation', async () => {
    mount();
    await ready();
    for (const [name, call, expected] of changes()) {
      const out = await sent(call);
      expect(out, name).toEqual([{ ...expected, ownerGeneration: GENERATION }]);
    }
  });

  it("reads the instance list once per change, the page's reread joining the change's own", async () => {
    listLatency = true;
    // Every change answers that the instance list changed.
    Object.assign(answers, Object.fromEntries(
      ['byok:retry', 'xd:retry', 'xd:rotate', 'share:leave', 'share:set-credential-consent'].map((name) => [name, null])));
    mount();
    await ready();
    const lists = async (call: () => Promise<unknown>) => {
      const before = requests.filter((request) => request.op === 'list').length;
      await act(async () => {
        await call().catch(() => undefined);
        // Let rereads started in the background begin, then finish.
        do await new Promise((resolve) => setTimeout(resolve, 0));
        while (listsInFlight > 0);
      });
      return requests.filter((request) => request.op === 'list').length - before;
    };
    for (const [name, call] of changes()) expect(await lists(call), name).toBe(1);
    // The page rereads its list after most changes; effort saves without waiting and is not reread.
    for (const [name, call] of changes().filter(([name]) => name !== 'effort')) {
      expect(await lists(async () => {
        await call();
        await captured.rows!.refetch();
      }), `${name}, then the page's reread`).toBe(1);
    }
    // A reread with no change in between still reads.
    expect(await lists(() => captured.rows!.refetch())).toBe(1);
  });
  it('sends nothing once the instance list moved to another generation', async () => {
    mount();
    await ready();
    const { api } = captured.page!;
    let failure: unknown;
    const out = await sent(() => api.maker.setProviderOrder(null, GENERATION - 1, ['anthropic']).catch((error) => {
      failure = error;
    }));
    expect(String(failure)).toContain('OWNER_CHANGED');
    expect(out).toEqual([]);
  });

  it('refuses what the instance does not run, without asking it', async () => {
    mount();
    await ready();
    const { api } = captured.page!;
    const refused: Array<() => Promise<unknown>> = [
      () => api.maker.setProviderPresentation({ providerId: 'custom-1', action: 'appearance', icon: 'x' } as never),
      () => api.maker.setModelDisable({ kind: 'provider-hidden', providerId: 'custom-1', hidden: true } as never),
      // Options only this computer's save takes.
      () => api.customProviders.update({ id: 'custom-1', name: 'Lab', runtimes: {} } as never, {}, { appendSpeechModelsOnly: true }),
      () => (api.customProviders.readKey as (...args: unknown[]) => Promise<unknown>)('custom-1', 'pi'),
    ];
    for (const call of refused) {
      const out = await sent(async () => {
        await expect(Promise.resolve().then(call)).rejects.toThrow(/UNSUPPORTED/);
      });
      expect(out).toEqual([]);
    }
  });

  it('sends keys only in the management ticket, never over the channel', async () => {
    const { manage } = mount();
    await ready();
    const { api } = captured.page!;
    await act(async () => {
      await api.builtinApiKeyStore('deepseek', KEY);
    });
    expect(JSON.stringify(requests)).not.toContain(KEY);
    expect(runs.some((run) => JSON.stringify(run.values).includes(KEY))).toBe(true);
    expect(manage).toHaveBeenCalledWith(expect.objectContaining({ operation: 'run', actionId: items[0]!.actions[0]!.id }));
    // A save that carries a key is not sent as a plain change.
    const out = await sent(async () => {
      await expect(api.customProviders.update({ id: 'custom-1', name: 'Lab', runtimes: {} } as never, { pi: KEY } as never))
        .rejects.toThrow(/UNSUPPORTED/);
    });
    expect(out).toEqual([]);
    expect(JSON.stringify(requests)).not.toContain(KEY);
  });

  it('disconnects through the instance ticket and checks its list afterwards', async () => {
    mount();
    await ready();
    await act(async () => {
      await captured.page!.api.maker.claudeOAuthLogout();
    });
    expect(runs).toEqual([{ actionId: items[1]!.actions[0]!.id, values: {} }]);
    expect(requests.filter((request) => request.op !== 'list' && request.op !== 'xd' && request.op !== 'byok'
      && request.op !== 'share')).toEqual([]);
  });

  it('reports a change the instance holds for confirmation instead of a success', async () => {
    mount();
    await ready();
    const { api } = captured.page!;
    const held = { ok: false, confirmationRequired: 'codex-image-generation-reload', busyCount: 1 };
    answers['custom-update'] = held;
    answers['custom-delete'] = held;
    // A save returns it, so the page asks and saves again with the restart choice.
    await act(async () => {
      await expect(api.customProviders.update({ id: 'custom-1', name: 'Lab', runtimes: {} } as never, {})).resolves.toEqual(held);
    });
    // A removal has no restart choice to send: it fails instead of passing as removed.
    await act(async () => {
      await expect(api.customProviders.delete('custom-1', { ownerGeneration: GENERATION } as never)).rejects.toThrow(/PRECONDITION_FAILED/);
    });
  });
});

describe('remote providers page capabilities', () => {
  it('offers each change only when the instance runs its op', async () => {
    mount({ supportedOps: [...CLOUD_PROVIDER_SETTINGS_OPS].filter((op) => !['presentation', 'order', 'model-call', 'setup-stage'].includes(op)) });
    await ready();
    const { can } = captured.page!;
    expect(['rename', 'remove', 'order', 'modelPanel', 'setup', 'disconnect'].filter((feature) => can(feature as never))).toEqual([]);
    expect(['disable', 'remoteAccess', 'refreshModels', 'cliScan', 'cindyAccess', 'byokRefresh', 'modelSettings', 'deviceCredit']
      .filter((feature) => !can(feature as never))).toEqual([]);
    // Without setup tickets there is nothing to sign in or store a key with.
    expect(captured.setup).toBeNull();
    // Picker hiding and this computer's own parts stay local.
    expect(['pickerHide', 'resetName', 'shareJoin', 'cindyCredit'].filter((feature) => can(feature as never))).toEqual([]);
  });

  it.each(['effort', 'model-edit'])('keeps the model panel closed when the instance cannot save %s', async (missing) => {
    mount({ supportedOps: [...CLOUD_PROVIDER_SETTINGS_OPS].filter((op) => op !== missing) });
    await ready();
    expect(captured.page!.can('modelPanel' as never)).toBe(false);
  });

  it('leaves the share actions the instance does not list', async () => {
    mount();
    await ready();
    expect(captured.share!.allows!('leave')).toBe(true);
    // The note on a share is this computer's and stays off another device's page.
    expect(captured.share!.readOnly).toBe(true);
  });
});
