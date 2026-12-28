// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { BUNDLED_CATALOG, buildUserProvider } from '@cindy/model-providers';
import type { CustomProviderConfig, ProviderView } from '@cindy/model-providers';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@/hooks/useModelContextLimit', () => ({
  useModelContextLimit: () => ({
    limit: null, isCustomized: false, mixed: false, loading: false, error: false,
    setLimit: async () => {}, reset: async () => {},
  }),
}));
vi.mock('@/hooks/useModelImageInputOverride', () => ({
  useModelImageInputOverride: () => ({
    value: null, mixed: false, loading: false, error: false, setValue: async () => {},
  }),
}));
vi.mock('../ModelPriceOverrideDialog', () => ({ ModelPriceOverrideDialog: () => null }));

import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { ToastContainer } from '@/components/ui/toast';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import i18n from '@/i18n';
import { codexCustomProviderConfigSignature } from '../../../../main/maker-host/codex-custom-provider-route';
import {
  createProviderMutationCore,
  parseCustomProviderUpdateOptions,
  type ProviderMutationDeps,
  type ProviderMutationEnvironment,
} from '../../../../main/maker-ipc/providerMutationCore';
import { ModelAdvancedDrawer } from '../ModelAdvancedDrawer';

const SAVE_FAILED = '保存失败';
const CONFIRM_TITLE = '重新加载 Codex';
const previousElectronApi = window.electronAPI;
const initialOwner = getDataOwnerGeneration();
const originalScroll = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');
let stored: CustomProviderConfig;
let hostReloads: number;

function installProviderIpc(busyCodexTasks: string[]) {
  stored = {
    id: 'fixture',
    name: 'Fixture',
    runtimes: {
      codex: {
        baseUrl: 'https://supplier.example/v1',
        wireProtocol: 'openai-responses',
        supportsImageGeneration: true,
        models: [{ id: 'gpt-6', name: 'GPT-6' }, { id: 'other', name: 'Other' }],
      },
    },
  };
  hostReloads = 0;
  const core = createProviderMutationCore({
    isOrganizationManagedProviderId: () => false,
    listPresets: () => BUNDLED_CATALOG.presets!,
    refreshCatalog: async () => {},
    beginRouteMutation: () => () => {},
    broadcastChanged: () => {},
    codexCustomProviderConfigSignature,
    listBusyLocalCodexSessionIds: () => busyCodexTasks,
    prepareCodexCustomProviderHostChange: async () => { hostReloads += 1; },
    finalizeCodexCustomProviderHostChange: async () => {},
    cancelCodexCustomProviderHostChange: () => {},
    readCustomProviderKeyForMutation: () => null,
    readCustomProviderHeadersForMutation: () => null,
  } as unknown as ProviderMutationDeps, {
    store: {
      getCustomProvider: async () => structuredClone(stored),
      updateCustomProvider: async (_id: string, next: CustomProviderConfig) => {
        stored = structuredClone(next);
        return structuredClone(next);
      },
    },
    customProviderRuntimeAgents: ['claude-code', 'codex', 'pi'],
    splitCustomProviderHeaders: (config: CustomProviderConfig) => ({ config, headers: {} }),
    withAvailabilityPolicyMutation: (_id: string, work: () => Promise<unknown>) => work(),
    geminiImageConnectionId: () => null,
  } as unknown as ProviderMutationEnvironment);
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      maker: {
        updateCustomProvider: (config: CustomProviderConfig, keys: Record<string, string>, options: unknown) =>
          core.updateCustomProvider(structuredClone(config), { ...keys }, parseCustomProviderUpdateOptions(options)!),
      },
    },
  });
}

async function chooseChatCompletions(shownModelsUrl?: string) {
  const provider = { ...buildUserProvider(stored, { presets: BUNDLED_CATALOG.presets }), connected: true } as ProviderView;
  if (shownModelsUrl) provider.routing.codex!.modelsUrl = shownModelsUrl;
  const model = provider.models.codex![0]!;
  render(
    <MemoryRouter>
      <ConfirmDialogProvider>
        <ModelAdvancedDrawer
          provider={provider}
          row={{ id: model.id, name: model.name, avail: ['codex'], byAgent: { codex: model } }}
          open
          onOpenChange={() => {}}
          pricePresentationOf={() => null}
          onDisable={() => {}}
          disabled={false}
          paymentRequired={false}
        />
        <ToastContainer />
      </ConfirmDialogProvider>
    </MemoryRouter>,
  );
  const label = `Codex · ${i18n.t('settings.providers.custom.fields.wireProtocol')}`;
  fireEvent.keyDown(screen.getByRole('combobox', { name: label }), { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('option', { name: 'Chat Completions' }));
}

async function visibleOutcome() {
  const notices = await screen.findAllByText(
    (text) => text === SAVE_FAILED || text === CONFIRM_TITLE,
  );
  return [...new Set(notices.map((notice) => notice.textContent))];
}

const savedProtocol = () => stored.runtimes.codex!.models[0]!.api;

beforeEach(async () => {
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: () => {} });
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network is disabled'); }));
  await i18n.changeLanguage('zh-CN');
});
afterEach(() => {
  cleanup();
  setDataOwnerGeneration(initialOwner.dataOwnerId, initialOwner.generation);
  if (originalScroll) Object.defineProperty(Element.prototype, 'scrollIntoView', originalScroll);
  else Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
  vi.unstubAllGlobals();
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: previousElectronApi });
});

it('saves the protocol without asking when no Codex task is running', async () => {
  installProviderIpc([]);
  await chooseChatCompletions();
  await waitFor(() => expect(savedProtocol()).toBe('openai-completions'));
  expect(hostReloads).toBe(1);
  expect(screen.queryByText(CONFIRM_TITLE)).toBeNull();
  expect(screen.queryByText(SAVE_FAILED)).toBeNull();
});

it('keeps a saved models URL that the view showed differently', async () => {
  installProviderIpc([]);
  stored.runtimes.codex!.modelsUrl = 'https://relay.example/v1/models';
  stored.runtimes.codex!.catalogPresetId = 'deepseek';
  stored.runtimes.codex!.models[0]!.api = 'openai-responses';
  const view = buildUserProvider(stored, { presets: BUNDLED_CATALOG.presets });
  expect(view.routing.codex!.modelsUrl).toBe(BUNDLED_CATALOG.presets!.find(p => p.id === 'deepseek')!.runtimes.codex!.modelsUrl);
  expect(view.routing.codex!.modelsUrl).not.toBe(stored.runtimes.codex!.modelsUrl);
  await chooseChatCompletions();
  await waitFor(() => expect(savedProtocol()).toBe('openai-completions'));
  expect(stored.runtimes.codex!.modelsUrl).toBe('https://relay.example/v1/models');
});

it('keeps the saved connection when a protocol edit conflicts with a new models URL', async () => {
  installProviderIpc([]);
  stored.runtimes.codex!.modelsUrl = 'https://relay.example/v1/models';
  const before = structuredClone(stored);
  await chooseChatCompletions('https://supplier.example/v1/models');
  expect((await screen.findAllByText(i18n.t('settings.providers.custom.toast.connectionChanged'))).length).toBeGreaterThan(0);
  expect(stored).toEqual(before);
  expect(hostReloads).toBe(0);
});

it.each([
  { choice: '继续并停止任务', protocol: 'openai-completions', reloads: 1 },
  { choice: '取消', protocol: undefined, reloads: 0 },
])('asks before reloading Codex while a task is running: $choice', async ({ choice, protocol, reloads }) => {
  installProviderIpc(['running-codex-task']);
  await chooseChatCompletions();
  expect(await visibleOutcome()).toEqual([CONFIRM_TITLE]);
  expect(savedProtocol()).toBeUndefined();
  expect(hostReloads).toBe(0);
  fireEvent.click(screen.getByRole('button', { name: choice }));
  await waitFor(() => expect(screen.queryByRole('button', { name: choice })).toBeNull());
  await waitFor(() => expect(savedProtocol()).toBe(protocol));
  expect(hostReloads).toBe(reloads);
  expect(screen.queryByText(SAVE_FAILED)).toBeNull();
});

it('does not interrupt tasks after switching accounts while confirmation is open', async () => {
  installProviderIpc(['running-codex-task']);
  await chooseChatCompletions();
  expect(await visibleOutcome()).toEqual([CONFIRM_TITLE]);
  setDataOwnerGeneration('next-account');
  fireEvent.click(screen.getByRole('button', { name: '继续并停止任务' }));
  await waitFor(() => expect(screen.queryByText(CONFIRM_TITLE)).toBeNull());
  expect(savedProtocol()).toBeUndefined();
  expect(hostReloads).toBe(0);
  expect(screen.queryByText(SAVE_FAILED)).toBeNull();
});
