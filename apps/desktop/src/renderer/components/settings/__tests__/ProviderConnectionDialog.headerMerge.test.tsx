// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  buildUserProvider,
  storedCustomProviderId,
  type AgentKind,
  type CustomProviderConfig,
  type ProviderView,
} from '@cindy/model-providers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { providerViewToCustomProviderConfig } from '@/lib/customProviders';
import {
  mergeStoredProbeHeaders,
  type ProviderConnectionTestRequest,
} from '../../../../shared/providerConnectionTest';
import { customProviderSecretStorageKey } from '../../../../shared/providerSecrets';
import { codexCustomProviderConfigSignature } from '../../../../main/maker-host/codex-custom-provider-route';
import { createCustomProviderHeaderService } from '../../../../main/maker-host/customProviderHeaderService';
import {
  createProviderMutationCore,
  parseCustomProviderUpdateOptions,
  type ProviderMutationDeps,
  type ProviderMutationEnvironment,
} from '../../../../main/maker-ipc/providerMutationCore';
import { ProviderConnectionDialog } from '../ProviderConnectionDialog';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => {
      if (key === 'settings.providers.custom.imageGenerationReload.interrupt') return '保存并停止';
      if (key === 'settings.providers.custom.imageGenerationReload.cancel') return '取消';
      return key;
    },
    i18n: { language: 'en' },
  }),
}));

const previousElectronApi = window.electronAPI;

function createIsolatedProviderHarness(
  initialConfig: CustomProviderConfig,
  initialHeaders: Partial<Record<AgentKind, Record<string, string>>>,
  options?: { busyCodexTasks?: string[]; headerOnly?: boolean },
) {
  let stored = structuredClone(initialConfig);
  const storedHeaders = new Map<AgentKind, Record<string, string>>();
  for (const [agent, value] of Object.entries(initialHeaders)) {
    if (value) storedHeaders.set(agent as AgentKind, { ...value });
  }
  const storedKeys = new Map<AgentKind, string>();
  if (!options?.headerOnly) {
    for (const agent of Object.keys(initialConfig.runtimes) as AgentKind[]) {
      storedKeys.set(agent, `fake-${agent}-key`);
    }
  }

  const headerService = createCustomProviderHeaderService({
    readCustomProviderHeadersForMutation: (_providerId: string, agent: string) => {
      const key = agent as AgentKind;
      return storedHeaders.has(key) ? { ...storedHeaders.get(key)! } : null;
    },
    removeCustomProviderHeaders: (_providerId: string, agent: string) => {
      storedHeaders.delete(agent as AgentKind);
      return { success: true };
    },
    storeCustomProviderHeaders: (_providerId: string, agent: string, value: Record<string, string>) => {
      storedHeaders.set(agent as AgentKind, { ...value });
      return true;
    },
    listCustomProviders: async () => [structuredClone(stored)],
    updateCustomProvider: async (_id: string, next: CustomProviderConfig) => {
      stored = structuredClone(next);
      return structuredClone(next);
    },
    getCurrentDbClientUserId: () => 'fixture-owner',
  });

  const core = createProviderMutationCore(
    {
      isOrganizationManagedProviderId: () => false,
      refreshCatalog: async () => {},
      beginRouteMutation: () => () => {},
      broadcastChanged: () => {},
      codexCustomProviderConfigSignature,
      listBusyLocalCodexSessionIds: () => options?.busyCodexTasks ?? [],
      prepareCodexCustomProviderHostChange: async () => {},
      finalizeCodexCustomProviderHostChange: async () => {},
      cancelCodexCustomProviderHostChange: () => {},
      readCustomProviderKeyForMutation: (_providerId: string, agent: AgentKind) =>
        storedKeys.get(agent) ?? null,
      storeCustomProviderKey: (_providerId: string, agent: AgentKind, value: string) => {
        storedKeys.set(agent, value);
        return true;
      },
      removeCustomProviderKey: (_providerId: string, agent: AgentKind) => {
        storedKeys.delete(agent);
        return { success: true };
      },
      readCustomProviderHeadersForMutation: (_providerId: string, agent: AgentKind) =>
        storedHeaders.has(agent) ? { ...storedHeaders.get(agent)! } : null,
      storeCustomProviderHeaders: (
        _providerId: string,
        agent: AgentKind,
        value: Record<string, string>,
      ) => {
        storedHeaders.set(agent, { ...value });
        return true;
      },
      removeCustomProviderHeaders: (_providerId: string, agent: AgentKind) => {
        storedHeaders.delete(agent);
        return { success: true };
      },
    } as unknown as ProviderMutationDeps,
    {
      store: {
        getCustomProvider: async () => structuredClone(stored),
        updateCustomProvider: async (_id: string, next: CustomProviderConfig) => {
          stored = structuredClone(next);
          return structuredClone(next);
        },
      },
      customProviderRuntimeAgents: headerService.CUSTOM_PROVIDER_RUNTIME_AGENTS,
      splitCustomProviderHeaders: headerService.splitCustomProviderHeaders,
      withAvailabilityPolicyMutation: (_id: string, work: () => Promise<unknown>) => work(),
      geminiImageConnectionId: () => null,
    } as unknown as ProviderMutationEnvironment,
  );

  const updateCustomProvider = vi.fn(
    (config: CustomProviderConfig, keys: Record<string, string>, rawOptions?: unknown) => {
      const parsedOptions = parseCustomProviderUpdateOptions(rawOptions);
      if (!parsedOptions) {
        return Promise.reject(new Error('[INVALID_PARAMS] invalid custom provider update options'));
      }
      return core.updateCustomProvider(structuredClone(config), { ...keys }, parsedOptions);
    },
  );

  const probedRequests: Array<{
    raw: ProviderConnectionTestRequest;
    effectiveHeaders?: Record<string, string>;
  }> = [];

  const testProviderConnection = vi.fn(async (input: ProviderConnectionTestRequest) => {
    let effectiveHeaders = input.kind === 'adhoc' ? input.spec.headers : undefined;
    if (input.kind === 'adhoc' && input.savedProviderId) {
      const savedRuntime = stored.runtimes[input.spec.agent];
      const savedAuthMethod = stored.auth?.method ?? 'apiKey';
      if (
        storedCustomProviderId(input.savedProviderId) === stored.id &&
        savedAuthMethod === 'apiKey' &&
        input.spec.authMethod === 'apiKey' &&
        savedRuntime &&
        savedRuntime.baseUrl.trim() === input.spec.baseUrl.trim() &&
        (savedRuntime.modelsUrl?.trim() || '') === (input.savedModelsUrl ?? '')
      ) {
        const snapshot = storedHeaders.has(input.spec.agent)
          ? { ...storedHeaders.get(input.spec.agent)! }
          : null;
        if (snapshot && Object.keys(snapshot).length > 0) {
          effectiveHeaders = mergeStoredProbeHeaders(snapshot, input.spec.headers, {
            retainCredentialHeaders:
              !input.spec.apiKey?.trim() && !storedKeys.get(input.spec.agent)?.trim(),
          });
        }
      }
    }
    probedRequests.push({
      raw: structuredClone(input),
      ...(effectiveHeaders ? { effectiveHeaders: { ...effectiveHeaders } } : {}),
    });
    return { ok: true, latencyMs: 1 };
  });

  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      safeStorageRead: vi.fn(async (key: string) => {
        for (const [agent, value] of storedKeys) {
          if (key === customProviderSecretStorageKey(stored.id, agent)) return value;
        }
        return null;
      }),
      maker: {
        listProviderPresets: vi.fn(async () => ({ presets: [] })),
        testProviderConnection,
        updateCustomProvider,
      },
    },
  });

  const buildInitialDialogConfig = (): CustomProviderConfig => {
    const hydrated = headerService.hydrateCustomProviderHeaders(structuredClone(stored));
    const provider = buildUserProvider(hydrated);
    const routing: ProviderView['routing'] = {};
    for (const [agent, route] of Object.entries(provider.routing)) {
      if (!route) continue;
      const { headerOverride: _omitted, ...safeRoute } = route;
      routing[agent as AgentKind] = safeRoute;
    }
    const rendererView: ProviderView = {
      ...provider,
      connected: true,
      routing,
    };
    return providerViewToCustomProviderConfig(rendererView);
  };

  return {
    core,
    updateCustomProvider,
    testProviderConnection,
    probedRequests,
    buildInitialDialogConfig,
    getStoredConfig: () => structuredClone(stored),
    getStoredHeaders: (agent: AgentKind) =>
      storedHeaders.has(agent) ? { ...storedHeaders.get(agent)! } : undefined,
  };
}

async function waitForDialogReady(): Promise<void> {
  const nameInput = screen.getByPlaceholderText('settings.providers.custom.fields.namePlaceholder');
  await waitFor(() => expect(document.activeElement).toBe(nameInput));
}

function openAdvancedSection(): void {
  fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.advanced.label' }));
}

describe('ProviderConnectionDialog incremental header editing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: previousElectronApi,
    });
  });

  it('validates, saves and clears the shared request image limit from advanced settings', async () => {
    const harness = createIsolatedProviderHarness({
      id: 'image-gateway', name: 'Images', auth: { method: 'apiKey' },
      runtimes: { pi: { baseUrl: 'https://gateway.example.test/v1', wireProtocol: 'openai-chat',
        models: [{ id: 'gpt-test', name: 'GPT Test', requestImageLimit: { maxImages: 8, safetyMargin: 1 } }] } },
    }, {});
    const user = userEvent.setup();
    const onSaved = vi.fn();
    const open = async () => {
      render(<ProviderConnectionDialog initial={harness.buildInitialDialogConfig()} focusAgent="pi"
        onSaved={onSaved} onClose={vi.fn()} />);
      await waitForDialogReady();
      openAdvancedSection();
      return ['imageMax', 'imageMargin'].map(key =>
        screen.getByLabelText('settings.providers.custom.fields.' + key) as HTMLInputElement);
    };
    const save = () => user.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
    const [max, margin] = await open();
    await user.type(max, '50');
    await user.type(margin, '50');
    await save();
    expect(harness.updateCustomProvider).not.toHaveBeenCalled();
    await user.clear(margin);
    await user.type(margin, '5');
    await save();
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    cleanup();
    const [restoredMax, restoredMargin] = await open();
    expect([restoredMax.value, restoredMargin.value]).toEqual(['50', '5']);
    await user.clear(restoredMax);
    await save();
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(2));
    const runtime = harness.getStoredConfig().runtimes.pi!;
    expect(runtime.requestImageLimit).toBeUndefined();
    expect(runtime.models[0].requestImageLimit).toEqual({ maxImages: 8, safetyMargin: 1 });
  });

  it('preserves existing X-Gateway-Auth and X-Org headers when adding X-Trace', async () => {
    const harness = createIsolatedProviderHarness(
      {
        id: 'gateway-conn',
        name: 'Gateway',
        auth: { method: 'apiKey' },
        runtimes: {
          pi: {
            baseUrl: 'https://gateway.example.test/v1',
            wireProtocol: 'openai-chat',
            models: [{ id: 'gpt-test', name: 'GPT Test' }],
          },
        },
      },
      {
        pi: { 'X-Gateway-Auth': 'fake-gateway-secret', 'X-Org': 'org-alpha' },
      },
    );

    const onSaved = vi.fn();
    const user = userEvent.setup();
    render(
      <ProviderConnectionDialog
        initial={harness.buildInitialDialogConfig()}
        focusAgent="pi"
        onSaved={onSaved}
        onClose={vi.fn()}
      />,
    );
    await waitForDialogReady();
    openAdvancedSection();

    await user.type(
      screen.getByPlaceholderText('settings.providers.custom.fields.headerNamePlaceholder'),
      'X-Trace',
    );
    await user.type(
      screen.getByPlaceholderText('settings.providers.custom.fields.headerValuePlaceholder'),
      'trace-123',
    );
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));

    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(harness.getStoredHeaders('pi')).toEqual({
      'X-Gateway-Auth': 'fake-gateway-secret',
      'X-Org': 'org-alpha',
      'X-Trace': 'trace-123',
    });
  });

  it('updates x-org case-insensitively without losing X-Gateway-Auth or creating duplicate keys', async () => {
    const harness = createIsolatedProviderHarness(
      {
        id: 'gateway-case',
        name: 'Gateway',
        auth: { method: 'apiKey' },
        runtimes: {
          pi: {
            baseUrl: 'https://gateway.example.test/v1',
            wireProtocol: 'openai-chat',
            models: [{ id: 'gpt-test', name: 'GPT Test' }],
          },
        },
      },
      {
        pi: { 'X-Gateway-Auth': 'fake-gateway-secret', 'X-Org': 'org-old' },
      },
    );

    const onSaved = vi.fn();
    const user = userEvent.setup();
    render(
      <ProviderConnectionDialog
        initial={harness.buildInitialDialogConfig()}
        focusAgent="pi"
        onSaved={onSaved}
        onClose={vi.fn()}
      />,
    );
    await waitForDialogReady();
    openAdvancedSection();

    await user.type(
      screen.getByPlaceholderText('settings.providers.custom.fields.headerNamePlaceholder'),
      'x-org',
    );
    await user.type(
      screen.getByPlaceholderText('settings.providers.custom.fields.headerValuePlaceholder'),
      'org-new',
    );
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));

    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    const savedHeaders = harness.getStoredHeaders('pi')!;
    expect(savedHeaders['X-Gateway-Auth']).toBe('fake-gateway-secret');
    const orgEntries = Object.entries(savedHeaders).filter(([key]) => key.toLowerCase() === 'x-org');
    expect(orgEntries).toHaveLength(1);
    expect(orgEntries[0]?.[1]).toBe('org-new');
    expect(Object.keys(savedHeaders)).toHaveLength(2);
  });

  it('keeps existing headers intact when only renaming the connection', async () => {
    const harness = createIsolatedProviderHarness(
      {
        id: 'gateway-rename',
        name: 'Gateway',
        auth: { method: 'apiKey' },
        runtimes: {
          pi: {
            baseUrl: 'https://gateway.example.test/v1',
            wireProtocol: 'openai-chat',
            models: [{ id: 'gpt-test', name: 'GPT Test' }],
          },
        },
      },
      {
        pi: { 'X-Gateway-Auth': 'fake-gateway-secret', 'X-Org': 'org-alpha' },
      },
    );

    const onSaved = vi.fn();
    const user = userEvent.setup();
    render(
      <ProviderConnectionDialog
        initial={harness.buildInitialDialogConfig()}
        focusAgent="pi"
        onSaved={onSaved}
        onClose={vi.fn()}
      />,
    );
    await waitForDialogReady();

    const nameInput = screen.getByPlaceholderText('settings.providers.custom.fields.namePlaceholder');
    await user.clear(nameInput);
    await user.type(nameInput, 'Gateway Renamed');
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));

    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(harness.getStoredConfig().name).toBe('Gateway Renamed');
    expect(harness.getStoredHeaders('pi')).toEqual({
      'X-Gateway-Auth': 'fake-gateway-secret',
      'X-Org': 'org-alpha',
    });
  });

  it('clears old headers and stores only new headers when changing the endpoint URL', async () => {
    const harness = createIsolatedProviderHarness(
      {
        id: 'gateway-endpoint-move',
        name: 'Gateway',
        auth: { method: 'apiKey' },
        runtimes: {
          pi: {
            baseUrl: 'https://old-gateway.example.test/v1',
            wireProtocol: 'openai-chat',
            models: [{ id: 'gpt-test', name: 'GPT Test' }],
          },
        },
      },
      {
        pi: { 'X-Gateway-Auth': 'fake-gateway-secret', 'X-Org': 'org-alpha' },
      },
    );

    const onSaved = vi.fn();
    const user = userEvent.setup();
    render(
      <ProviderConnectionDialog
        initial={harness.buildInitialDialogConfig()}
        focusAgent="pi"
        onSaved={onSaved}
        onClose={vi.fn()}
      />,
    );
    await waitForDialogReady();
    openAdvancedSection();

    const baseUrlInput = screen.getByPlaceholderText('settings.providers.custom.fields.baseUrlPlaceholder');
    await user.clear(baseUrlInput);
    await user.type(baseUrlInput, 'https://new-gateway.example.test/v1');
    await user.type(
      screen.getByPlaceholderText('settings.providers.custom.fields.headerNamePlaceholder'),
      'X-New-Host',
    );
    await user.type(
      screen.getByPlaceholderText('settings.providers.custom.fields.headerValuePlaceholder'),
      'host-v2',
    );
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));

    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(harness.getStoredHeaders('pi')).toEqual({
      'X-New-Host': 'host-v2',
    });
  });

  it('handles multi-runtime header merging and endpoint-change clearing independently per runtime', async () => {
    const harness = createIsolatedProviderHarness(
      {
        id: 'gateway-multi-runtime',
        name: 'Multi Runtime Gateway',
        auth: { method: 'apiKey' },
        runtimes: {
          'claude-code': {
            baseUrl: 'https://claude.example.test/v1',
            wireProtocol: 'anthropic-messages',
            models: [{ id: 'claude-test', name: 'Claude Test' }],
          },
          codex: {
            baseUrl: 'https://codex-old.example.test/v1',
            wireProtocol: 'openai-responses',
            models: [{ id: 'codex-test', name: 'Codex Test' }],
          },
        },
      },
      {
        'claude-code': { 'X-Claude-Auth': 'claude-secret', 'X-Org': 'claude-org' },
        codex: { 'X-Codex-Auth': 'codex-secret', 'X-Org': 'codex-org' },
      },
    );

    const onSaved = vi.fn();
    const user = userEvent.setup();
    render(
      <ProviderConnectionDialog
        initial={harness.buildInitialDialogConfig()}
        focusAgent="claude-code"
        onSaved={onSaved}
        onClose={vi.fn()}
      />,
    );
    await waitForDialogReady();
    openAdvancedSection();

    await user.type(
      screen.getByPlaceholderText('settings.providers.custom.fields.headerNamePlaceholder'),
      'X-Trace',
    );
    await user.type(
      screen.getByPlaceholderText('settings.providers.custom.fields.headerValuePlaceholder'),
      'claude-trace',
    );

    await user.click(screen.getByRole('tab', { name: 'settings.providers.custom.protocol.codex' }));
    const codexBaseUrl = screen.getByPlaceholderText('settings.providers.custom.fields.baseUrlPlaceholder');
    await user.clear(codexBaseUrl);
    await user.type(codexBaseUrl, 'https://codex-new.example.test/v1');
    await user.type(
      screen.getByPlaceholderText('settings.providers.custom.fields.headerNamePlaceholder'),
      'X-Codex-New',
    );
    await user.type(
      screen.getByPlaceholderText('settings.providers.custom.fields.headerValuePlaceholder'),
      'codex-v2',
    );

    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));

    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(harness.getStoredHeaders('claude-code')).toEqual({
      'X-Claude-Auth': 'claude-secret',
      'X-Org': 'claude-org',
      'X-Trace': 'claude-trace',
    });
    expect(harness.getStoredHeaders('codex')).toEqual({
      'X-Codex-New': 'codex-v2',
    });
  });

  it('replaces target headers after confirmed runtime-fill copy while still merging untouched configured runtimes', async () => {
    const harness = createIsolatedProviderHarness(
      {
        id: 'gateway-runtime-fill',
        name: 'Runtime Fill Gateway',
        auth: { method: 'apiKey' },
        runtimes: {
          pi: {
            baseUrl: 'https://shared.example.test/v1',
            wireProtocol: 'openai-chat',
            models: [{ id: 'model-a', name: 'Model A' }],
          },
          codex: {
            baseUrl: 'https://shared.example.test/v1',
            wireProtocol: 'openai-chat',
            models: [{ id: 'model-a', name: 'Model A' }],
          },
          'claude-code': {
            baseUrl: 'https://claude.example.test/v1',
            wireProtocol: 'anthropic-messages',
            models: [{ id: 'claude-a', name: 'Claude A' }],
          },
        },
      },
      {
        codex: { 'X-Codex-Old': 'should-be-overwritten' },
        'claude-code': { 'X-Claude-Old': 'should-stay' },
      },
    );

    const onSaved = vi.fn();
    const user = userEvent.setup();
    render(
      <ProviderConnectionDialog
        initial={harness.buildInitialDialogConfig()}
        focusAgent="pi"
        onSaved={onSaved}
        onClose={vi.fn()}
      />,
    );
    await waitForDialogReady();
    openAdvancedSection();

    await user.type(
      screen.getByPlaceholderText('settings.providers.custom.fields.headerNamePlaceholder'),
      'X-Copied-From-Pi',
    );
    await user.type(
      screen.getByPlaceholderText('settings.providers.custom.fields.headerValuePlaceholder'),
      'pi-value',
    );

    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.runtimeFill.action' }));
    const continueBtn = screen.getByRole('button', { name: 'settings.providers.custom.runtimeFill.continue' });
    await user.click(continueBtn);
    const claudeHeading = screen.getByRole('heading', { name: 'settings.providers.custom.protocol.claude' });
    const claudeSection = claudeHeading.closest('section')!;
    for (const checkbox of within(claudeSection).getAllByRole('checkbox')) {
      if ((checkbox as HTMLInputElement).checked) await user.click(checkbox);
    }
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.runtimeFill.applyOverwrite' }));

    await user.click(screen.getByRole('tab', { name: 'settings.providers.custom.protocol.claude' }));
    await user.type(
      screen.getByPlaceholderText('settings.providers.custom.fields.headerNamePlaceholder'),
      'X-Claude-Extra',
    );
    await user.type(
      screen.getByPlaceholderText('settings.providers.custom.fields.headerValuePlaceholder'),
      'extra-val',
    );

    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));

    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(harness.getStoredHeaders('codex')).toEqual({
      'X-Copied-From-Pi': 'pi-value',
    });
    expect(harness.getStoredHeaders('claude-code')).toEqual({
      'X-Claude-Old': 'should-stay',
      'X-Claude-Extra': 'extra-val',
    });
  });

  it('preserves mergeExistingHeaderAgents across Codex image-generation reload confirmation retry', async () => {
    const harness = createIsolatedProviderHarness(
      {
        id: 'gateway-codex-confirm',
        name: 'Codex Confirm Gateway',
        auth: { method: 'apiKey' },
        runtimes: {
          codex: {
            baseUrl: 'https://codex.example.test/v1',
            wireProtocol: 'openai-responses',
            supportsImageGeneration: true,
            models: [{ id: 'gpt-6', name: 'GPT-6' }],
          },
        },
      },
      {
        codex: { 'X-Gateway-Auth': 'codex-secret', 'X-Org': 'org-alpha' },
      },
      { busyCodexTasks: ['session-1'] },
    );

    const onSaved = vi.fn();
    const user = userEvent.setup();
    render(
      <ProviderConnectionDialog
        initial={harness.buildInitialDialogConfig()}
        focusAgent="codex"
        onSaved={onSaved}
        onClose={vi.fn()}
      />,
    );
    await waitForDialogReady();
    openAdvancedSection();

    await user.type(
      screen.getByPlaceholderText('settings.providers.custom.fields.headerNamePlaceholder'),
      'X-Trace',
    );
    await user.type(
      screen.getByPlaceholderText('settings.providers.custom.fields.headerValuePlaceholder'),
      'trace-after-confirm',
    );
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));

    const confirmation = await screen.findByRole('dialog', {
      name: 'settings.providers.custom.imageGenerationReload.title',
    });
    await user.click(within(confirmation).getByRole('button', { name: '保存并停止' }));

    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(harness.getStoredHeaders('codex')).toEqual({
      'X-Gateway-Auth': 'codex-secret',
      'X-Org': 'org-alpha',
      'X-Trace': 'trace-after-confirm',
    });
  });

  it('keeps whole-map replacement semantics when main-process update is called without merge flag', async () => {
    const config: CustomProviderConfig = {
      id: 'gateway-direct-replace',
      name: 'Direct Replace',
      auth: { method: 'apiKey' },
      runtimes: {
        pi: {
          baseUrl: 'https://gateway.example.test/v1',
          wireProtocol: 'openai-chat',
          models: [{ id: 'gpt-test', name: 'GPT Test' }],
        },
      },
    };
    const harness = createIsolatedProviderHarness(config, {
      pi: { 'X-Gateway-Auth': 'fake-gateway-secret', 'X-Org': 'org-alpha' },
    });

    await harness.core.updateCustomProvider(
      {
        ...config,
        id: storedCustomProviderId(config.id),
        runtimes: {
          pi: {
            ...config.runtimes.pi!,
            headers: { 'X-Trace': 'only-this' },
          },
        },
      },
      {},
      {},
    );

    expect(harness.getStoredHeaders('pi')).toEqual({
      'X-Trace': 'only-this',
    });
  });

  it('merges saved hidden headers with newly added and case-insensitively updated headers when testing connection on unchanged endpoint', async () => {
    const harness = createIsolatedProviderHarness(
      {
        id: 'gateway-test-merge',
        name: 'Gateway Test',
        auth: { method: 'apiKey' },
        runtimes: {
          pi: {
            baseUrl: 'https://gateway.example.test/v1',
            wireProtocol: 'openai-chat',
            models: [{ id: 'gpt-test', name: 'GPT Test' }],
          },
        },
      },
      {
        pi: { 'X-Gateway-Auth': 'fake-gateway-secret', 'X-Org': 'org-old' },
      },
    );

    const user = userEvent.setup();
    render(
      <ProviderConnectionDialog
        initial={harness.buildInitialDialogConfig()}
        focusAgent="pi"
        onSaved={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await waitForDialogReady();
    await screen.findByText('settings.providers.custom.fields.apiKeySaved');
    openAdvancedSection();

    await user.type(
      screen.getByPlaceholderText('settings.providers.custom.fields.headerNamePlaceholder'),
      'X-Trace',
    );
    await user.type(
      screen.getByPlaceholderText('settings.providers.custom.fields.headerValuePlaceholder'),
      'trace-probe',
    );
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.test.button' }));

    await waitFor(() => expect(harness.probedRequests).toHaveLength(1));
    expect(harness.probedRequests[0]?.raw).toMatchObject({
      kind: 'adhoc',
      savedProviderId: 'gateway-test-merge',
      spec: expect.objectContaining({
        agent: 'pi',
        baseUrl: 'https://gateway.example.test/v1',
        headers: { 'X-Trace': 'trace-probe' },
      }),
    });
    expect(harness.probedRequests[0]?.effectiveHeaders).toEqual({
      'X-Gateway-Auth': 'fake-gateway-secret',
      'X-Org': 'org-old',
      'X-Trace': 'trace-probe',
    });

    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.fields.addHeader' }));
    const nameInputs = screen.getAllByPlaceholderText('settings.providers.custom.fields.headerNamePlaceholder');
    const valueInputs = screen.getAllByPlaceholderText('settings.providers.custom.fields.headerValuePlaceholder');
    await user.type(nameInputs[1]!, 'x-org');
    await user.type(valueInputs[1]!, 'org-updated');
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.test.button' }));

    await waitFor(() => expect(harness.probedRequests).toHaveLength(2));
    expect(harness.probedRequests[1]?.effectiveHeaders).toEqual({
      'X-Gateway-Auth': 'fake-gateway-secret',
      'X-Trace': 'trace-probe',
      'x-org': 'org-updated',
    });
  });

  it('never reuses saved headers or savedProviderId when testing connection after changing endpoint or overwriting headers via runtime-fill', async () => {
    const harness = createIsolatedProviderHarness(
      {
        id: 'gateway-test-no-leak',
        name: 'Gateway No Leak',
        auth: { method: 'apiKey' },
        runtimes: {
          pi: {
            baseUrl: 'https://shared.example.test/v1',
            wireProtocol: 'openai-chat',
            models: [{ id: 'model-a', name: 'Model A' }],
          },
          codex: {
            baseUrl: 'https://shared.example.test/v1',
            wireProtocol: 'openai-chat',
            models: [{ id: 'model-a', name: 'Model A' }],
          },
        },
      },
      {
        pi: { 'X-Gateway-Auth': 'pi-secret' },
        codex: { 'X-Codex-Secret': 'codex-secret' },
      },
    );

    const user = userEvent.setup();
    render(
      <ProviderConnectionDialog
        initial={harness.buildInitialDialogConfig()}
        focusAgent="pi"
        onSaved={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await waitForDialogReady();
    await screen.findByText('settings.providers.custom.fields.apiKeySaved');
    openAdvancedSection();

    const baseUrlInput = screen.getByPlaceholderText('settings.providers.custom.fields.baseUrlPlaceholder');
    await user.clear(baseUrlInput);
    await user.type(baseUrlInput, 'https://other-host.example.test/v1');
    await user.type(
      screen.getByPlaceholderText('settings.providers.custom.fields.headerNamePlaceholder'),
      'X-New-Host',
    );
    await user.type(
      screen.getByPlaceholderText('settings.providers.custom.fields.headerValuePlaceholder'),
      'host-v2',
    );
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.test.button' }));

    await waitFor(() => expect(harness.probedRequests).toHaveLength(1));
    expect(harness.probedRequests[0]?.raw).not.toHaveProperty('savedProviderId');
    expect(harness.probedRequests[0]?.raw).toMatchObject({
      kind: 'adhoc',
      spec: expect.objectContaining({
        baseUrl: 'https://other-host.example.test/v1',
        apiKey: null,
        headers: { 'X-New-Host': 'host-v2' },
      }),
    });
    expect(harness.probedRequests[0]?.effectiveHeaders).toEqual({ 'X-New-Host': 'host-v2' });

    await user.clear(baseUrlInput);
    await user.type(baseUrlInput, 'https://shared.example.test/v1');
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.runtimeFill.action' }));
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.runtimeFill.continue' }));
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.runtimeFill.applyOverwrite' }));
    await user.click(screen.getByRole('tab', { name: 'settings.providers.custom.protocol.codex' }));
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.test.button' }));

    await waitFor(() => expect(harness.probedRequests).toHaveLength(2));
    expect(harness.probedRequests[1]?.raw).not.toHaveProperty('savedProviderId');
    expect(harness.probedRequests[1]?.effectiveHeaders).toEqual({ 'X-New-Host': 'host-v2' });
  });

  it('retains saved header-only credentials on incremental test connection until replaced by an explicit key or moved endpoint', async () => {
    const harness = createIsolatedProviderHarness(
      {
        id: 'gateway-header-only',
        name: 'Header Only Gateway',
        auth: { method: 'apiKey' },
        runtimes: {
          pi: {
            baseUrl: 'https://header-only.example.test/v1',
            wireProtocol: 'openai-chat',
            models: [{ id: 'gpt-test', name: 'GPT Test' }],
          },
        },
      },
      {
        pi: {
          Authorization: 'Bearer header-only-secret',
          'X-Gateway': 'gw-1',
        },
      },
      { headerOnly: true },
    );

    const user = userEvent.setup();
    render(
      <ProviderConnectionDialog
        initial={harness.buildInitialDialogConfig()}
        focusAgent="pi"
        onSaved={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await waitForDialogReady();
    openAdvancedSection();

    await user.type(
      screen.getByPlaceholderText('settings.providers.custom.fields.headerNamePlaceholder'),
      'X-Trace',
    );
    await user.type(
      screen.getByPlaceholderText('settings.providers.custom.fields.headerValuePlaceholder'),
      'trace-header-only',
    );
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.test.button' }));

    await waitFor(() => expect(harness.probedRequests).toHaveLength(1));
    expect(harness.probedRequests[0]?.raw).toMatchObject({
      kind: 'adhoc',
      savedProviderId: 'gateway-header-only',
      spec: expect.objectContaining({
        agent: 'pi',
        apiKey: null,
        headers: { 'X-Trace': 'trace-header-only' },
      }),
    });
    expect(harness.probedRequests[0]?.effectiveHeaders).toEqual({
      Authorization: 'Bearer header-only-secret',
      'X-Gateway': 'gw-1',
      'X-Trace': 'trace-header-only',
    });

    const apiKeyInput = screen.getByPlaceholderText('settings.providers.custom.fields.apiKeyPlaceholder');
    await user.type(apiKeyInput, 'explicit-replacement-key');
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.test.button' }));

    await waitFor(() => expect(harness.probedRequests).toHaveLength(2));
    expect(harness.probedRequests[1]?.effectiveHeaders).toEqual({
      'X-Gateway': 'gw-1',
      'X-Trace': 'trace-header-only',
    });

    await user.clear(apiKeyInput);
    const baseUrlInput = screen.getByPlaceholderText('settings.providers.custom.fields.baseUrlPlaceholder');
    await user.clear(baseUrlInput);
    await user.type(baseUrlInput, 'https://moved-header-only.example.test/v1');
    await user.click(screen.getByRole('button', { name: 'settings.providers.custom.test.button' }));

    await waitFor(() => expect(harness.probedRequests).toHaveLength(3));
    expect(harness.probedRequests[2]?.raw).not.toHaveProperty('savedProviderId');
    expect(harness.probedRequests[2]?.effectiveHeaders).toEqual({ 'X-Trace': 'trace-header-only' });
  });
});
