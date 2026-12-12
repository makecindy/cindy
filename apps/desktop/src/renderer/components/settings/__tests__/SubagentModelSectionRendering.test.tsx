// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SubagentModelSettingsState } from '../../../../shared/subagentModelSettings';
import { SubagentModelSection } from '../SubagentModelSection';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => vi.fn(),
}));

const toastMock = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock('@/lib/toast', () => ({ toast: toastMock }));

vi.mock('@/state/modelVisibilityPrefs', () => ({
  isModelEnabled: () => false,
}));

const providersMock = vi.hoisted(() => ({
  loading: false,
  claudeModels: [{ id: 'claude-opus-5' }, { id: 'claude-haiku-4-5' }] as Array<{
    id: string;
    mode?: string;
  }>,
}));
vi.mock('@/hooks/useProviders', () => ({
  useProviders: () => ({
    providers: [
      {
        id: 'anthropic',
        name: 'Anthropic',
        connected: true,
        agents: ['claude-code'],
        routing: { 'claude-code': {} },
        models: {
          'claude-code': providersMock.claudeModels,
          codex: [],
        },
      },
    ],
    loading: providersMock.loading,
  }),
}));

vi.mock('../DefaultOverrideControls', () => ({
  DefaultOverrideControls: (props: {
    isCustomized: boolean;
    disabled?: boolean;
    alwaysVisible?: boolean;
    onReset: () => void;
  }) => (
    <button
      type="button"
      data-testid="override-reset"
      data-customized={String(props.isCustomized)}
      data-always-visible={String(props.alwaysVisible === true)}
      disabled={props.disabled || !props.isCustomized}
      onClick={props.onReset}
    />
  ),
}));

vi.mock('@/components/new-chat/ModelSelector', () => ({
  ModelSelector: (props: {
    modelId: string;
    effort?: string;
    vendorKey?: string;
    currentProviderId?: string | null;
    sourceDisconnected?: boolean;
    reselectEmitsChange?: boolean;
    onNavigateToProviders?: () => void;
    onProviderChange?: (providerId: string | null, modelId?: string, effort?: string) => void;
    onModelChange: (modelId: string) => void;
    onEffortChange?: (effort: string) => void;
    modelMemory?: {
      getEffort: (agent: string, providerId: string, modelId: string) => string | undefined;
      setEffort: (agent: string, providerId: string, modelId: string, effort: string) => void;
    };
    configurationEnabled?: boolean;
    disabled?: boolean;
    excludeChatBridgedCodex?: boolean;
    unknownModelLabel?: (modelId: string) => string;
    fallbackOption?: { active: boolean; label: string; onSelect: () => void };
  }) => {
    const vendor = props.vendorKey ?? 'cc';
    const providerId = 'anthropic';
    const modelId = 'claude-opus-5';
    const flatModelId = 'claude-haiku-4-5';
    return (
      <div
        data-testid={`model-selector-${vendor}`}
        data-model={props.modelId}
        data-effort={props.effort ?? ''}
        data-current-provider={props.currentProviderId ?? ''}
        data-source-disconnected={String(props.sourceDisconnected === true)}
        data-reselect-emits={String(props.reselectEmitsChange === true)}
        data-connect-cta={String(props.onNavigateToProviders !== undefined)}
        data-sources-enabled={String(props.onProviderChange !== undefined)}
        data-configuration-enabled={String(props.configurationEnabled !== false)}
        data-model-memory={String(props.modelMemory !== undefined)}
        data-disabled={String(props.disabled === true)}
        data-exclude-bridged={String(props.excludeChatBridgedCodex === true)}
        data-unknown-label={props.unknownModelLabel?.('ghost-model-1') ?? ''}
      >
        <button
          type="button"
          data-testid={`${vendor}:pick-provider-row`}
          onClick={() => props.onProviderChange?.(providerId, modelId)}
        />
        <button
          type="button"
          data-testid={`${vendor}:pick-stale-provider-row`}
          onClick={() => props.onProviderChange?.('ghost-provider', modelId)}
        />
        <button
          type="button"
          data-testid={`${vendor}:pick-unspecified`}
          onClick={() => props.fallbackOption?.onSelect()}
        />
        <button
          type="button"
          data-testid={`${vendor}:reselect-current-row`}
          onClick={() => props.onProviderChange?.(props.currentProviderId ?? null, undefined)}
        />
        <button
          type="button"
          data-testid={`${vendor}:pick-model-flat`}
          onClick={() => props.onModelChange(flatModelId)}
        />
      </div>
    );
  },
}));

const DEFAULTS = {
  claudeCode: null,
  claudeCodeProviderId: null,
  codexSmartSubagentRouting: false,
} as const;

function makeState(
  overrides: Partial<SubagentModelSettingsState> = {},
): SubagentModelSettingsState {
  return {
    ...DEFAULTS,
    isCustomized: false,
    customizedKeys: [],
    defaults: { ...DEFAULTS },
    ...overrides,
  };
}

const settingsGet = vi.fn();
const settingsSet = vi.fn();
const settingsReset = vi.fn();

beforeEach(() => {
  settingsGet.mockResolvedValue(makeState());
  settingsSet.mockImplementation(async (patch: Record<string, unknown>) => ({
    ...makeState({ isCustomized: true }),
    ...patch,
    codexRestartDeferred: false,
  }));
  settingsReset.mockResolvedValue({ ...makeState(), codexRestartDeferred: false });
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    maker: {
      subagentModelSettingsGet: settingsGet,
      subagentModelSettingsSet: settingsSet,
      subagentModelSettingsReset: settingsReset,
    },
  };
});

afterEach(() => {
  cleanup();
  providersMock.loading = false;
  providersMock.claudeModels = [{ id: 'claude-opus-5' }, { id: 'claude-haiku-4-5' }];
  vi.clearAllMocks();
});

describe('SubagentModelSection standard panel contract (Claude row)', () => {
  it('mounts the standard selector with provider sections enabled', async () => {
    render(<SubagentModelSection />);
    const selector = await screen.findByTestId('model-selector-cc');
    expect(selector.dataset.sourcesEnabled).toBe('true');
    expect(selector.dataset.configurationEnabled).toBe('false');
    expect(selector.dataset.unknownLabel).toBe('ghost-model-1');
  });

  it('echoes the persisted provider back into the panel', async () => {
    settingsGet.mockResolvedValue(
      makeState({ claudeCode: 'claude-opus-5', claudeCodeProviderId: 'anthropic' }),
    );
    render(<SubagentModelSection />);
    const selector = await screen.findByTestId('model-selector-cc');
    expect(selector.dataset.currentProvider).toBe('anthropic');
    expect(selector.dataset.model).toBe('claude-opus-5');
  });

  it('persists (model, providerId) atomically in one patch', async () => {
    render(<SubagentModelSection />);
    fireEvent.click(await screen.findByTestId('cc:pick-provider-row'));
    await waitFor(() => expect(settingsSet).toHaveBeenCalledTimes(1));
    expect(settingsSet).toHaveBeenCalledWith({
      claudeCode: 'claude-opus-5',
      claudeCodeProviderId: 'anthropic',
    });
  });

  it('narrows an unavailable explicit provider to null instead of persisting it', async () => {
    render(<SubagentModelSection />);
    fireEvent.click(await screen.findByTestId('cc:pick-stale-provider-row'));
    await waitFor(() => expect(settingsSet).toHaveBeenCalledTimes(1));
    expect(settingsSet).toHaveBeenCalledWith({
      claudeCode: 'claude-opus-5',
      claudeCodeProviderId: null,
    });
  });

  it('narrows to null when the picked provider only offers a non-chat copy of the model id (issue #882 第 3 点, 2026-07 review 第 18 轮)', async () => {
    providersMock.claudeModels = [
      { id: 'claude-opus-5', mode: 'embedding' },
      { id: 'claude-haiku-4-5' },
    ];
    render(<SubagentModelSection />);
    fireEvent.click(await screen.findByTestId('cc:pick-provider-row'));
    await waitFor(() => expect(settingsSet).toHaveBeenCalledTimes(1));
    expect(settingsSet).toHaveBeenCalledWith({
      claudeCode: 'claude-opus-5',
      claudeCodeProviderId: null,
    });
  });

  it('flags a connected provider as disconnected when its model entry is non-chat (issue #882 第 3 点, 2026-07 review 第 18 轮)', async () => {
    providersMock.claudeModels = [{ id: 'claude-opus-5', mode: 'embedding' }];
    settingsGet.mockResolvedValue(
      makeState({ claudeCode: 'claude-opus-5', claudeCodeProviderId: 'anthropic' }),
    );
    render(<SubagentModelSection />);
    const selector = await screen.findByTestId('model-selector-cc');
    expect(selector.dataset.sourceDisconnected).toBe('true');
  });

  it('clears both model and providerId when returning to unspecified', async () => {
    settingsGet.mockResolvedValue(
      makeState({ claudeCode: 'claude-opus-5', claudeCodeProviderId: 'anthropic' }),
    );
    render(<SubagentModelSection />);
    fireEvent.click(await screen.findByTestId('cc:pick-unspecified'));
    await waitFor(() => expect(settingsSet).toHaveBeenCalledTimes(1));
    expect(settingsSet).toHaveBeenCalledWith({
      claudeCode: null,
      claudeCodeProviderId: null,
    });
  });

  it('disables the selector while the provider catalog is loading', async () => {
    providersMock.loading = true;
    render(<SubagentModelSection />);
    const selector = await screen.findByTestId('model-selector-cc');
    expect(selector.dataset.disabled).toBe('true');
    expect(selector.dataset.connectCta).toBe('false');
  });

  it('flags a connected provider that dropped the stored model as disconnected', async () => {
    settingsGet.mockResolvedValue(
      makeState({ claudeCode: 'claude-ghost-model', claudeCodeProviderId: 'anthropic' }),
    );
    render(<SubagentModelSection />);
    const selector = await screen.findByTestId('model-selector-cc');
    expect(selector.dataset.sourceDisconnected).toBe('true');
  });

  it('flags the stored provider as disconnected instead of silently falling back', async () => {
    settingsGet.mockResolvedValue(
      makeState({ claudeCode: 'claude-opus-5', claudeCodeProviderId: 'ghost-provider' }),
    );
    render(<SubagentModelSection />);
    const selector = await screen.findByTestId('model-selector-cc');
    expect(selector.dataset.sourceDisconnected).toBe('true');
    expect(selector.dataset.reselectEmits).toBe('true');
  });

  it('skips the write when reselecting the exact persisted (model, provider) pair', async () => {
    settingsGet.mockResolvedValue(
      makeState({ claudeCode: 'claude-opus-5', claudeCodeProviderId: 'anthropic' }),
    );
    render(<SubagentModelSection />);
    fireEvent.click(await screen.findByTestId('cc:reselect-current-row'));
    await waitFor(() => expect(settingsSet).not.toHaveBeenCalled());
  });

  it('keeps the stored provider untouched when only the model changes', async () => {
    settingsGet.mockResolvedValue(
      makeState({ claudeCode: 'claude-opus-5', claudeCodeProviderId: 'stale-cache-provider' }),
    );
    render(<SubagentModelSection />);
    fireEvent.click(await screen.findByTestId('cc:pick-model-flat'));
    await waitFor(() => expect(settingsSet).toHaveBeenCalledTimes(1));
    expect(settingsSet).toHaveBeenCalledWith({
      claudeCode: 'claude-haiku-4-5',
      claudeCodeProviderId: 'stale-cache-provider',
    });
  });

  it('keeps the connect CTA off while any source is connected, preserving stale diagnostics', async () => {
    settingsGet.mockResolvedValue(
      makeState({ claudeCode: 'claude-ghost-model', claudeCodeProviderId: 'anthropic' }),
    );
    render(<SubagentModelSection />);
    const selector = await screen.findByTestId('model-selector-cc');
    expect(selector.dataset.connectCta).toBe('false');
    expect(selector.dataset.sourceDisconnected).toBe('true');
  });

  it('never advertises an effort dimension on the Claude trigger', async () => {
    render(<SubagentModelSection />);
    const selector = await screen.findByTestId('model-selector-cc');
    expect(selector.dataset.effort).toBe('');
  });

  it('wires the connect CTA when connected providers expose zero selectable models', async () => {
    providersMock.claudeModels = [];
    render(<SubagentModelSection />);
    const selector = await screen.findByTestId('model-selector-cc');
    expect(selector.dataset.connectCta).toBe('true');
  });

  it('keeps the connect CTA off when all catalog models are hidden by visibility prefs', async () => {
    settingsGet.mockResolvedValue(
      makeState({ claudeCode: 'claude-ghost-model', claudeCodeProviderId: 'anthropic' }),
    );
    render(<SubagentModelSection />);
    const selector = await screen.findByTestId('model-selector-cc');
    expect(selector.dataset.connectCta).toBe('false');
    expect(selector.dataset.sourceDisconnected).toBe('true');
  });
});

describe('SubagentModelSection Codex smart routing', () => {
  it('shows one smart-routing switch and no fixed Codex model selector', async () => {
    render(<SubagentModelSection />);
    const toggle = await screen.findByRole('switch', {
      name: 'settings.subagentModels.smartRouting.aria',
    });
    expect(toggle.getAttribute('data-state')).toBe('unchecked');
    expect(screen.queryByTestId('model-selector-codex')).toBeNull();
    expect(screen.getByText('settings.subagentModels.smartRouting.nativeHint')).toBeTruthy();
  });

  it('persists only the smart-routing boolean', async () => {
    render(<SubagentModelSection />);
    fireEvent.click(
      await screen.findByRole('switch', {
        name: 'settings.subagentModels.smartRouting.aria',
      }),
    );
    await waitFor(() =>
      expect(settingsSet).toHaveBeenCalledWith({
        codexSmartSubagentRouting: true,
      }),
    );
  });

  it('restores only the smart-routing key', async () => {
    settingsGet.mockResolvedValue(
      makeState({
        codexSmartSubagentRouting: true,
        customizedKeys: ['codexSmartSubagentRouting'],
        isCustomized: true,
      }),
    );
    render(<SubagentModelSection />);
    const controls = await screen.findAllByTestId('override-reset');
    fireEvent.click(controls[1] as HTMLElement);
    await waitFor(() =>
      expect(settingsSet).toHaveBeenCalledWith({
        codexSmartSubagentRouting: false,
      }),
    );
  });
});
