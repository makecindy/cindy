// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';

const mockUseModelContextLimit = vi.fn();

vi.mock('@/hooks/useModelContextLimit', () => ({
  useModelContextLimit: (target: unknown) => mockUseModelContextLimit(target),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}#${JSON.stringify(opts)}` : key,
    i18n: { resolvedLanguage: 'en', language: 'en' },
  }),
}));

const { ProviderShareModelSettingsDialog } = await import('../ProviderShareModelSettingsDialog');

const SHARED_PROVIDER: ProviderView = {
  id: 'anthropic',
  name: 'Anthropic',
  kind: 'builtin',
  routing: { 'claude-code': {}, pi: {} },
  models: {
    'claude-code': [
      {
        id: 'claude-opus-4-7',
        name: 'Claude Opus 4.7',
        contextWindow: 400_000,
        contextWindowMax: 1_000_000,
        contextWindowVerified: true,
        maxOutput: 64_000,
      },
    ],
    pi: [
      {
        id: 'claude-opus-4-7',
        name: 'Claude Opus 4.7',
        contextWindow: 400_000,
        contextWindowMax: 1_000_000,
        contextWindowVerified: true,
        maxOutput: 64_000,
      },
    ],
  },
} as unknown as ProviderView;

describe('ProviderShareModelSettingsDialog', () => {
  const setLimit = vi.fn(async () => {});
  const reset = vi.fn(async () => {});
  const setCompaction = vi.fn(async () => {});

  beforeEach(() => {
    if (!globalThis.ResizeObserver) {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
    setLimit.mockClear();
    reset.mockClear();
    setCompaction.mockClear();
    mockUseModelContextLimit.mockReset();
    mockUseModelContextLimit.mockReturnValue({
      limit: null,
      isCustomized: false,
      mixed: false,
      loading: false,
      error: false,
      compaction: { pct: 90, isCustomized: false },
      setLimit,
      reset,
      setCompaction,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('passes agentDeviceId to useModelContextLimit, offers 400K/700K/1M presets, and shows engine-native compaction', () => {
    render(
      <ProviderShareModelSettingsDialog
        open
        onOpenChange={() => {}}
        provider={SHARED_PROVIDER}
        providerLabel="Alice's Anthropic"
        agentDeviceId="share:team-1"
        modelId="claude-opus-4-7"
        modelName="Claude Opus 4.7"
      />,
    );

    expect(mockUseModelContextLimit).toHaveBeenCalledWith({
      agent: 'claude-code',
      providerId: 'anthropic',
      modelId: 'claude-opus-4-7',
      agentDeviceId: 'share:team-1',
      relatedTargets: [
        { agent: 'pi', providerId: 'anthropic', modelId: 'claude-opus-4-7' },
      ],
    });

    expect(screen.getByText('settings.providers.models.advanced.compaction.nativeValue')).toBeTruthy();

    const preset1M = screen.getByRole('button', { name: '1M' });
    fireEvent.click(preset1M);
    expect(setLimit).toHaveBeenCalledWith(1_000_000);
  });

  it.each([true, false])('scopes the ceiling to shared models with a Codex route: %s', (withCodex) => {
    mockUseModelContextLimit.mockReturnValue({
      limit: null, isCustomized: false, loading: false, error: false,
      compaction: { pct: 95, isCustomized: true }, setCompaction,
    });
    const provider = withCodex ? {
      ...SHARED_PROVIDER,
      models: { ...SHARED_PROVIDER.models, codex: SHARED_PROVIDER.models.pi },
    } : SHARED_PROVIDER;
    render(
      <ProviderShareModelSettingsDialog open onOpenChange={() => {}} provider={provider}
        providerLabel="Shared" agentDeviceId="share:team-1" modelId="claude-opus-4-7"
        modelName="Claude Opus 4.7" />,
    );
    expect(screen.getByRole('slider').getAttribute('aria-valuenow')).toBe('95');
    expect(Boolean(screen.queryByText(/compaction.codexCeiling/))).toBe(withCodex);
  });

  it('dashes the current window while saved engine limits differ', () => {
    mockUseModelContextLimit.mockReturnValue({
      limit: 525_000,
      isCustomized: true,
      mixed: true,
      loading: false,
      error: false,
      compaction: { pct: 90, isCustomized: false },
      setLimit,
      reset,
      setCompaction,
    });

    render(
      <ProviderShareModelSettingsDialog
        open
        onOpenChange={() => {}}
        provider={SHARED_PROVIDER}
        providerLabel="Alice's Anthropic"
        agentDeviceId="share:team-1"
        modelId="claude-opus-4-7"
        modelName="Claude Opus 4.7"
      />,
    );

    const currentLine = () => screen.getByText(/contextLimitRoute/).textContent;
    expect(currentLine()).toBe('settings.providers.models.advanced.contextLimitRoute#{"tokens":"—"}');
    const input = screen.getByLabelText('settings.providers.models.advanced.contextLimitAria');
    fireEvent.change(input, { target: { value: 'invalid' } });
    expect(currentLine()).toBe('settings.providers.models.advanced.contextLimitRoute#{"tokens":"—"}');
    fireEvent.change(input, { target: { value: '600K' } });
    expect(currentLine()).toBe('settings.providers.models.advanced.contextLimitRoute#{"tokens":"600,000"}');
    fireEvent.blur(input);
    expect(setLimit).toHaveBeenCalledWith(600_000);
  });

  it('saves custom token input on Enter and resets custom limit', () => {
    mockUseModelContextLimit.mockReturnValue({
      limit: 700_000,
      isCustomized: true,
      mixed: false,
      loading: false,
      error: false,
      compaction: { pct: 80, isCustomized: true },
      setLimit,
      reset,
      setCompaction,
    });

    render(
      <ProviderShareModelSettingsDialog
        open
        onOpenChange={() => {}}
        provider={SHARED_PROVIDER}
        providerLabel="Alice's Anthropic"
        agentDeviceId="share:team-1"
        modelId="claude-opus-4-7"
        modelName="Claude Opus 4.7"
      />,
    );

    expect(screen.getByText('80%')).toBeTruthy();
    const input = screen.getByLabelText('settings.providers.models.advanced.contextLimitAria');
    fireEvent.change(input, { target: { value: '850k' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(setLimit).toHaveBeenCalledWith(850_000);

    const resetButtons = screen.getAllByRole('button', {
      name: 'settings.providers.models.advanced.restoreDefault',
    });
    fireEvent.click(resetButtons[0]);
    expect(reset).toHaveBeenCalledOnce();
  });
});
