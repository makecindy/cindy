// @vitest-environment jsdom
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BUNDLED_CATALOG, buildUserProvider, unifiedModelEntries, type ProviderView } from '@cindy/model-providers';
import dictionary from '../../../i18n/locales/zh-CN/common.json';
import { ModelConfigFlyout, type ModelConfigFlyoutProps } from '../ModelConfigFlyout';
import { resolveUnifiedRowConfig } from '../unifiedModelSelection';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, args?: Record<string, unknown>) => {
      const value =
        key
          .split('.')
          .reduce<unknown>((cur, part) => (cur as Record<string, unknown>)?.[part], dictionary) ?? key;
      return typeof value === 'string'
        ? value.replace(/{{(\w+)}}/g, (_, name) => String(args?.[name] ?? ''))
        : value;
    },
  }),
}));

beforeEach(() => {
  Object.assign(window, {
    electronAPI: {
      maker: {
        getModelContextLimit: vi.fn(() => new Promise(() => {})),
        onProvidersChanged: () => () => {},
      },
    },
  });
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'electronAPI');
});

const EFFORT_LABELS: Record<string, string> = {
  low: '低',
  medium: '中',
  high: '高',
  max: '最大',
};

function makeEntry(
  modelPatch: {
    id?: string;
    name?: string;
    efforts?: readonly ('low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent')[];
    defaultEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent' | null;
    effortsUnknown?: boolean;
    thinkingToggle?: boolean;
    supportsFastMode?: boolean;
  },
  agent: 'claude-code' | 'codex' | 'pi' = 'claude-code',
) {
  const model = {
    id: modelPatch.id ?? 'claude-fable-5-dd-artsa-2.6-tpg',
    name: modelPatch.name ?? 'GPT 6.2 Astra',
    contextWindow: 200_000,
    efforts: [...(modelPatch.efforts ?? [])],
    defaultEffort: modelPatch.defaultEffort ?? null,
    ...(modelPatch.effortsUnknown !== undefined ? { effortsUnknown: modelPatch.effortsUnknown } : {}),
    ...(modelPatch.thinkingToggle !== undefined ? { thinkingToggle: modelPatch.thinkingToggle } : {}),
    ...(modelPatch.supportsFastMode !== undefined ? { supportsFastMode: modelPatch.supportsFastMode } : {}),
  };
  const provider = {
    id: 'openai-local',
    name: 'OpenAI-Local',
    connected: true,
    source: 'user',
    agents: [agent],
    auth: { method: 'api-key' },
    routing: {
      [agent]: {
        wireProtocol: agent === 'claude-code' ? 'anthropic-messages' : 'openai-responses',
      },
    },
    models: {
      [agent]: [model],
    },
  } as unknown as ProviderView;
  return unifiedModelEntries({ providers: [provider], isVisible: () => true })[0]!;
}

function renderFlyout(
  entry: ReturnType<typeof makeEntry>,
  options: {
    harnessOnly?: boolean;
    thinking?: { enabled: boolean; onChange: (enabled: boolean) => void };
    pluginHarnesses?: ModelConfigFlyoutProps['pluginHarnesses'];
  } = {},
) {
  const config = resolveUnifiedRowConfig({ entry });
  return {
    config,
    ...render(
      <ModelConfigFlyout
        entry={entry}
        config={config}
        state="recommended"
        sourceLabel="OpenAI-Local"
        price={null}
        effortLabelOf={(_, effort) => EFFORT_LABELS[effort] ?? effort}
        harnessOnly={options.harnessOnly}
        pluginHarnesses={options.pluginHarnesses}
        thinking={options.thinking}
        onEngineChange={vi.fn()}
        onEffortChange={vi.fn()}
        onFastChange={vi.fn()}
        onResetToRecommended={vi.fn()}
        onAddFavorite={vi.fn()}
        onRemoveFavorite={vi.fn()}
      />,
    ),
  };
}

describe('ModelConfigFlyout non-slider effort status', () => {
  it('explains when a custom connection did not provide effort metadata without claiming unsupported', () => {
    const entry = makeEntry({ efforts: [], defaultEffort: null, effortsUnknown: true }, 'claude-code');
    const { container, config } = renderFlyout(entry);

    expect(config.capability?.effortsUnknown).toBe(true);
    const status = container.querySelector('[data-effort-status="unknown"]');
    expect(status).toBeTruthy();
    expect(screen.getByText('推理强度')).toBeTruthy();
    expect(screen.getByText('此连接未提供档位信息')).toBeTruthy();
    expect(screen.getByText('可在该模型的「高级设置」中手动选择推理强度。')).toBeTruthy();
    expect(status?.textContent).not.toContain('不支持');
    expect(container.querySelector('[data-effort-quick-menu]')).toBeNull();
  });

  it('displays the fixed level when the model exposes exactly one effort level', () => {
    const entry = makeEntry(
      { efforts: ['medium'], defaultEffort: 'medium', effortsUnknown: false },
      'claude-code',
    );
    const { container } = renderFlyout(entry);

    const status = container.querySelector('[data-effort-status="fixed"]');
    expect(status).toBeTruthy();
    expect(screen.getByText('推理强度')).toBeTruthy();
    expect(status?.textContent).toContain('中');
    expect(status?.textContent).toContain('固定');
    expect(container.querySelector('[data-effort-quick-menu]')).toBeNull();
  });

  it('states there are no adjustable levels when efforts is explicitly empty and not unknown', () => {
    const entry = makeEntry({ efforts: [], defaultEffort: null, effortsUnknown: false }, 'claude-code');
    const { container } = renderFlyout(entry);

    const status = container.querySelector('[data-effort-status="none"]');
    expect(status).toBeTruthy();
    expect(screen.getByText('推理强度')).toBeTruthy();
    expect(screen.getByText('没有可切换的档位')).toBeTruthy();
    expect(screen.queryByText('此连接未提供档位信息')).toBeNull();
    expect(container.querySelector('[data-effort-quick-menu]')).toBeNull();
  });

  it('keeps the multi-effort slider layout unchanged when more than one effort level exists', () => {
    const entry = makeEntry(
      { efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', effortsUnknown: false },
      'claude-code',
    );
    const { container } = renderFlyout(entry);

    expect(container.querySelector('[data-effort-quick-menu]')).toBeTruthy();
    expect(container.querySelector('[data-effort-status]')).toBeNull();
  });

  it('keeps Pi thinking-toggle layout unchanged without showing an effort status hint', () => {
    const entry = makeEntry(
      { efforts: [], defaultEffort: null, thinkingToggle: true, effortsUnknown: false },
      'pi',
    );
    const { container } = renderFlyout(entry, {
      thinking: { enabled: true, onChange: vi.fn() },
    });

    expect(screen.getByRole('switch', { name: '思考' })).toBeTruthy();
    expect(container.querySelector('[data-effort-status]')).toBeNull();
  });

  it('keeps harnessOnly mode unchanged without showing an effort status hint', () => {
    const entry = makeEntry({ efforts: [], defaultEffort: null, effortsUnknown: true }, 'claude-code');
    const { container } = renderFlyout(entry, { harnessOnly: true });

    expect(container.querySelector('[data-effort-status]')).toBeNull();
    expect(container.querySelector('[data-effort-quick-menu]')).toBeNull();
  });

  it('shows the effort status alongside the speed menu when fastCapable is enabled without a slider', () => {
    const entry = makeEntry(
      { efforts: [], defaultEffort: null, effortsUnknown: true, supportsFastMode: true },
      'codex',
    );
    const { container } = renderFlyout(entry);

    expect(container.querySelector('[data-effort-status="unknown"]')).toBeTruthy();
    expect(container.querySelector('[data-effort-quick-menu]')).toBeTruthy();
    expect(container.querySelector('[data-effort-quick-value]')).toBeNull();
  });

  it('defers to active enterprise BYOK plugin effort selector without showing a conflicting non-slider status row', () => {
    const entry = makeEntry({ efforts: [], defaultEffort: null, effortsUnknown: true }, 'claude-code');
    const { container } = renderFlyout(entry, {
      pluginHarnesses: [
        {
          engine: {
            key: 'org-plugin:byok-harness',
            providerId: 'acp-plugin:org-plugin:byok-harness@byok-org',
            ghostId: 'org-plugin',
            harnessId: 'byok-harness',
            name: 'BYOK Harness',
            availability: { state: 'available' },
            models: [],
            permissionModes: [{ id: 'ask', displayName: 'Ask' }],
            defaultPermissionMode: 'ask',
            boundByokModels: { 'byok-org': ['custom-model'] },
          },
          active: true,
          onSelect: vi.fn(),
          byokEffort: {
            efforts: ['low', 'medium', 'high'],
            effort: 'medium',
            defaultEffort: 'medium',
          },
          onSelectEffort: vi.fn(),
        },
      ],
    });

    expect(container.querySelector('[data-effort-status]')).toBeNull();
    expect(container.querySelector('[data-effort-quick-menu]')).toBeTruthy();
    expect(screen.getByRole('slider').getAttribute('aria-valuetext')).toBe('中');
  });

  it.each(['current', 'id-only'] as const)(
    'renders the Kimi K3.2 Flash effort slider with low/high/max and default high for %s connections',
    (version) => {
      const preset = BUNDLED_CATALOG.presets!.find((item) => item.id === 'moonshot-kimi-code')!;
      const agents = ['claude-code', 'codex', 'pi'] as const;
      const runtimes = Object.fromEntries(
        agents.map((agent) => {
          const runtime = preset.runtimes[agent]!;
          const model =
            version === 'id-only'
              ? { id: 'k3.2-flash', name: 'Kimi K3.2 Flash' }
              : { ...runtime.models.find((item) => item.id === 'k3.2-flash')! };
          return [agent, { ...runtime, catalogPresetId: preset.id, models: [model] }];
        }),
      );
      const provider = {
        ...buildUserProvider(
          { id: 'kimi-code-k32', name: preset.name, runtimes },
          { presets: BUNDLED_CATALOG.presets, modelRegistry: BUNDLED_CATALOG.modelRegistry },
        ),
        connected: true,
      } as unknown as ProviderView;
      const entry = unifiedModelEntries({ providers: [provider], isVisible: () => true })[0]!;
      for (const engine of ['cc', 'codex', 'pi'] as const) {
        const config = resolveUnifiedRowConfig({ entry, engineOverride: engine });
        expect(config.efforts, engine).toEqual(['low', 'high', 'max']);
        expect(config.effort, engine).toBe('high');
        expect(config.capability?.effortsUnknown, engine).toBeUndefined();
        const view = render(
          <ModelConfigFlyout
            entry={entry}
            config={config}
            state="recommended"
            sourceLabel={preset.name}
            price={null}
            effortLabelOf={(_, effort) => EFFORT_LABELS[effort] ?? effort}
            onEngineChange={vi.fn()}
            onEffortChange={vi.fn()}
            onFastChange={vi.fn()}
            onResetToRecommended={vi.fn()}
            onAddFavorite={vi.fn()}
            onRemoveFavorite={vi.fn()}
          />,
        );
        expect(view.container.querySelector('[data-effort-quick-menu]'), engine).toBeTruthy();
        expect(view.container.querySelector('[data-effort-status]'), engine).toBeNull();
        expect(screen.getByRole('slider').getAttribute('aria-valuetext')).toBe('高');
        view.unmount();
      }
    },
  );

  it('shows Codex effort descriptions distinguishing ultra parallel Subagents from max and persistent, and hides them for non-Codex or models without ultra', () => {
    const codexEfforts = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] as const;
    for (const [effort, expected] of [
      ['max', dictionary.effortLevelDescriptions.codex.max],
      ['ultra', dictionary.effortLevelDescriptions.codex.ultra],
      ['persistent', dictionary.effortLevelDescriptions.codex.persistent],
    ] as const) {
      const entry = makeEntry(
        { id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra', efforts: codexEfforts, defaultEffort: effort },
        'codex',
      );
      const view = renderFlyout(entry);
      expect(view.container.querySelector('[data-effort-quick-description]')?.textContent).toBe(expected);
      view.unmount();
    }

    const claudeEntry = makeEntry(
      { id: 'claude-opus-4-7', name: 'Claude Opus 4.7', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'max' },
      'claude-code',
    );
    const claudeView = renderFlyout(claudeEntry);
    expect(claudeView.container.querySelector('[data-effort-quick-description]')).toBeNull();
    claudeView.unmount();

    const codexNoUltraEntry = makeEntry(
      { id: 'gpt-6-luna', name: 'GPT-6-Luna', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'max' },
      'codex',
    );
    const codexNoUltraView = renderFlyout(codexNoUltraEntry);
    expect(codexNoUltraView.container.querySelector('[data-effort-quick-description]')).toBeNull();
    codexNoUltraView.unmount();
  });

  it('reserves description height across all effort stops in one shared grid cell without a fixed pixel floor', () => {
    const codexEfforts = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] as const;
    const expectedAll = new Set(codexEfforts.map((effort) => dictionary.effortLevelDescriptions.codex[effort]));

    for (const effort of ['low', 'max', 'ultra'] as const) {
      const entry = makeEntry(
        { id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra', efforts: codexEfforts, defaultEffort: effort },
        'codex',
      );
      const view = renderFlyout(entry);
      const slot = view.container.querySelector('[data-effort-quick-description-slot]');
      const active = view.container.querySelector('[data-effort-quick-description]');
      const sizers = Array.from(view.container.querySelectorAll('[data-effort-quick-description-sizer]'));

      expect(slot?.className).toContain('grid');
      expect(slot?.className).toContain('grid-cols-1');
      expect(slot?.className).not.toContain('min-h-[');
      expect(active?.className).toContain('col-start-1');
      expect(active?.className).toContain('row-start-1');
      expect(active?.textContent).toBe(dictionary.effortLevelDescriptions.codex[effort]);

      expect(sizers).toHaveLength(codexEfforts.length - 1);
      for (const sizer of sizers) {
        expect(sizer.getAttribute('aria-hidden')).toBe('true');
        expect(sizer.className).toContain('invisible');
        expect(sizer.className).toContain('col-start-1');
        expect(sizer.className).toContain('row-start-1');
      }

      const stackedTexts = new Set([active?.textContent ?? '', ...sizers.map((node) => node.textContent ?? '')]);
      expect(stackedTexts).toEqual(expectedAll);
      view.unmount();
    }
  });
});
