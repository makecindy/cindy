// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }));
vi.mock('@/lib/modelDefinitions', () => ({ getModelsForVendor: () => [] }));
vi.mock('@/hooks/useModelPricing', () => ({
  useGatewayModelPricing: () => ({}),
  useReferenceModelPricing: () => null,
}));
vi.mock('@/hooks/useModelContextLimit', () => ({
  useModelContextLimit: () => ({ limit: null, isCustomized: false }),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}#${JSON.stringify(opts)}` : key,
  }),
}));

import {
  ANTIGRAVITY_NEON_AUTO_COMPACT_ESTIMATE,
  computeContextRingMetrics,
  resolvePluginCompactionThreshold,
} from '@/lib/contextWindow';
import { ContextCapacityRing } from '../ContextCapacityRing';

const AGY_PROVIDER = 'acp-plugin:_root__cindy-antigravity-acp:agy';
const AGY_ACCOUNT_PROVIDER = 'acp-plugin:_root__cindy-antigravity-acp:agy~ab12cd34';
const GENERIC_PLUGIN_PROVIDER = 'acp-plugin:custom-engine:cli';
const AGY_WINDOW = 1_048_576;

describe('resolvePluginCompactionThreshold', () => {
  it('resolves the estimated 512K threshold for Antigravity Gemini 4 Neon when runtime reports 1M', () => {
    for (const providerId of [AGY_PROVIDER, AGY_ACCOUNT_PROVIDER]) {
      for (const model of ['gemini-4-neon', 'google/gemini-4-neon', 'GEMINI-4-NEON']) {
        expect(resolvePluginCompactionThreshold({
          reportedOnly: true,
          providerId,
          model,
          contextWindow: AGY_WINDOW,
          contextTokens: 480_000,
        })).toEqual({
          tokens: ANTIGRAVITY_NEON_AUTO_COMPACT_ESTIMATE,
          percentOfWindow: 50,
          source: 'estimated',
        });
      }
    }
  });

  it('retires the Antigravity Neon estimate if upstream fixes the window or usage passes it cleanly', () => {
    expect(resolvePluginCompactionThreshold({
      reportedOnly: true,
      providerId: AGY_PROVIDER,
      model: 'gemini-4-neon',
      contextWindow: 524_288,
      contextTokens: 200_000,
    })).toBeNull();

    expect(resolvePluginCompactionThreshold({
      reportedOnly: true,
      providerId: AGY_PROVIDER,
      model: 'gemini-4-neon',
      contextWindow: AGY_WINDOW,
      contextTokens: 650_000,
    })).toBeNull();
  });

  it('prioritizes reported over observed over estimated thresholds', () => {
    const base = {
      reportedOnly: true,
      providerId: AGY_PROVIDER,
      model: 'gemini-4-neon',
      contextWindow: AGY_WINDOW,
      contextTokens: 300_000,
    };

    expect(resolvePluginCompactionThreshold({
      ...base,
      reportedThreshold: 600_000,
      observedThreshold: { tokens: 526_900, contextWindow: AGY_WINDOW },
    })).toEqual({ tokens: 600_000, percentOfWindow: 57, source: 'reported' });

    expect(resolvePluginCompactionThreshold({
      ...base,
      observedThreshold: { tokens: 526_900, contextWindow: AGY_WINDOW },
    })).toEqual({ tokens: 526_900, percentOfWindow: 50, source: 'observed' });

    expect(resolvePluginCompactionThreshold({
      ...base,
      observedThreshold: { tokens: 180_000, contextWindow: 200_000 },
    })).toEqual({
      tokens: ANTIGRAVITY_NEON_AUTO_COMPACT_ESTIMATE,
      percentOfWindow: 50,
      source: 'estimated',
    });
  });

  it('applies observed thresholds to any plugin engine and returns null for built-in engines', () => {
    expect(resolvePluginCompactionThreshold({
      reportedOnly: true,
      providerId: GENERIC_PLUGIN_PROVIDER,
      model: 'custom-1m',
      contextWindow: 1_000_000,
      contextTokens: 420_000,
      observedThreshold: { tokens: 500_000, contextWindow: 1_000_000 },
    })).toEqual({ tokens: 500_000, percentOfWindow: 50, source: 'observed' });

    expect(resolvePluginCompactionThreshold({
      reportedOnly: true,
      providerId: GENERIC_PLUGIN_PROVIDER,
      model: 'custom-1m',
      contextWindow: 1_000_000,
      contextTokens: 420_000,
      observedThreshold: { tokens: 500_000, contextWindow: 1_000_000, model: 'other-1m' },
    })).toBeNull();

    expect(resolvePluginCompactionThreshold({
      reportedOnly: false,
      providerId: AGY_PROVIDER,
      model: 'gemini-4-neon',
      contextWindow: AGY_WINDOW,
      contextTokens: 480_000,
      reportedThreshold: 524_288,
    })).toBeNull();
  });
});

describe('computeContextRingMetrics', () => {
  it('escalates warning color and status against the early compaction threshold while keeping truthful window pct', () => {
    const threshold = { tokens: 524_288, percentOfWindow: 50, source: 'estimated' as const };

    expect(computeContextRingMetrics({
      hasUsage: true,
      usedTokens: 100_000,
      contextWindow: AGY_WINDOW,
      compactionThreshold: threshold,
    })).toEqual({
      pct: 10,
      warningPct: 19,
      fillColor: 'var(--msg-tool-card-chevron)',
      statusKey: 'available',
    });

    expect(computeContextRingMetrics({
      hasUsage: true,
      usedTokens: 400_000,
      contextWindow: AGY_WINDOW,
      compactionThreshold: threshold,
    })).toEqual({
      pct: 38,
      warningPct: 76,
      fillColor: 'var(--warning-fg)',
      statusKey: 'nearCompaction',
    });

    expect(computeContextRingMetrics({
      hasUsage: true,
      usedTokens: 480_000,
      contextWindow: AGY_WINDOW,
      compactionThreshold: threshold,
    })).toEqual({
      pct: 46,
      warningPct: 92,
      fillColor: 'var(--error-flat)',
      statusKey: 'imminentCompaction',
    });
  });
});

describe('ContextCapacityRing for plugin engines', () => {
  beforeEach(() => {
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        maker: {
          getSessionContextWindowBounds: vi.fn(),
          getModelContextLimit: vi.fn(),
          getContextBreakdown: vi.fn(),
        },
        deviceLink: {
          invoke: vi.fn(),
        },
      },
    });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('shows a 50% threshold tick, red warning at 480K/1M, and estimated compaction details in the popover for Antigravity Neon', async () => {
    const onCompact = vi.fn();
    const { container } = render(
      <ContextCapacityRing
        reportedOnly
        sessionId="agy-session-1"
        providerId={AGY_PROVIDER}
        model="gemini-4-neon"
        vendorKey="cc"
        contextTokens={480_000}
        sdkContextWindow={AGY_WINDOW}
        onCompact={onCompact}
      />,
    );

    expect(document.querySelector('[data-context-window-budget-chip]')).toBeNull();
    const trigger = screen.getByTestId('context-capacity-ring-trigger');
    expect(trigger.textContent).toBe('46%');
    expect(container.querySelectorAll('circle')[1]?.getAttribute('stroke')).toBe('var(--error-flat)');
    const tick = container.querySelector('[data-compaction-threshold-tick="50"]');
    expect(tick).not.toBeNull();
    expect(tick?.getAttribute('stroke')).toBe('var(--error-flat)');

    fireEvent.click(trigger);
    expect(onCompact).not.toHaveBeenCalled();

    expect(await screen.findByText('ccAgent.contextRingPanel.imminentCompaction')).toBeTruthy();
    expect(screen.queryByText('ccAgent.contextRingPanel.continueHint')).toBeNull();
    expect(document.querySelector('[data-compaction-threshold-marker="50"]')).not.toBeNull();
    expect(screen.getByTestId('plugin-compaction-section')).toBeTruthy();
    expect(screen.getByText('ccAgent.contextRingPanel.compactionEstimatedBadge')).toBeTruthy();
    expect(screen.getByText(/ccAgent\.contextRingPanel\.pluginAutoEstimatedHelp#/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'ccAgent.contextRingPanel.compact' }));
    expect(onCompact).toHaveBeenCalledOnce();
    await waitFor(() => expect(screen.queryByTestId('plugin-compaction-section')).toBeNull());
    expect(window.electronAPI.maker.getSessionContextWindowBounds).not.toHaveBeenCalled();
    expect(window.electronAPI.maker.getModelContextLimit).not.toHaveBeenCalled();
  });

  it('renders observed and reported thresholds with matching badges and generic plugin fallback without ticks', async () => {
    const { rerender, container } = render(
      <ContextCapacityRing
        reportedOnly
        sessionId="plugin-session-2"
        providerId={GENERIC_PLUGIN_PROVIDER}
        model="custom-1m"
        vendorKey="cc"
        contextTokens={300_000}
        sdkContextWindow={1_000_000}
      />,
    );

    expect(container.querySelector('[data-compaction-threshold-tick]')).toBeNull();
    fireEvent.click(screen.getByTestId('context-capacity-ring-trigger'));
    expect(await screen.findByText('ccAgent.contextRingPanel.pluginAutoUnknownHelp')).toBeTruthy();
    expect(screen.queryByText('ccAgent.contextRingPanel.compactionEstimatedBadge')).toBeNull();
    expect(screen.queryByText('ccAgent.contextRingPanel.compactionObservedBadge')).toBeNull();

    rerender(
      <ContextCapacityRing
        reportedOnly
        sessionId="plugin-session-2"
        providerId={GENERIC_PLUGIN_PROVIDER}
        model="custom-1m"
        vendorKey="cc"
        contextTokens={420_000}
        sdkContextWindow={1_000_000}
        observedAutoCompactThreshold={{ tokens: 500_000, contextWindow: 1_000_000 }}
      />,
    );
    expect(container.querySelector('[data-compaction-threshold-tick="50"]')).not.toBeNull();
    expect(screen.getByText('ccAgent.contextRingPanel.compactionObservedBadge')).toBeTruthy();
    expect(screen.getByText(/ccAgent\.contextRingPanel\.pluginAutoObservedHelp#/)).toBeTruthy();
    expect(screen.getByText('ccAgent.contextRingPanel.nearCompaction')).toBeTruthy();

    rerender(
      <ContextCapacityRing
        reportedOnly
        sessionId="plugin-session-2"
        providerId={GENERIC_PLUGIN_PROVIDER}
        model="custom-1m"
        vendorKey="cc"
        contextTokens={420_000}
        sdkContextWindow={1_000_000}
        autoCompactThreshold={600_000}
        observedAutoCompactThreshold={{ tokens: 500_000, contextWindow: 1_000_000 }}
      />,
    );
    expect(container.querySelector('[data-compaction-threshold-tick="60"]')).not.toBeNull();
    expect(screen.queryByText('ccAgent.contextRingPanel.compactionObservedBadge')).toBeNull();
    expect(screen.queryByText('ccAgent.contextRingPanel.compactionEstimatedBadge')).toBeNull();
    expect(screen.getByText(/ccAgent\.contextRingPanel\.pluginAutoReportedHelp#/)).toBeTruthy();
  });
});
