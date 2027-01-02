// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

const mockUpdate = vi.fn();
const mockGetModelsForVendor = vi.fn();
const mockToastError = vi.fn();
const mockGatewayPricing = vi.fn();
const mockModelContextLimit = vi.fn();
const mockModelContextLimitTarget = vi.fn();
const mockNavigate = vi.fn();

vi.mock('react-router-dom', () => ({ useNavigate: () => mockNavigate }));

vi.mock('@/lib/sessionService', () => ({
  update: (...args: unknown[]) => mockUpdate(...args),
}));
vi.mock('@/lib/modelDefinitions', () => ({
  getModelsForVendor: (...args: unknown[]) => mockGetModelsForVendor(...args),
}));
vi.mock('@/lib/toast', () => ({
  toast: { error: (...args: unknown[]) => mockToastError(...args), success: vi.fn() },
}));
vi.mock('@/hooks/useModelPricing', () => ({
  useGatewayModelPricing: () => mockGatewayPricing(),
  useReferenceModelPricing: () => null,
}));
vi.mock('@/hooks/useModelContextLimit', () => ({
  useModelContextLimit: (target: unknown) => {
    mockModelContextLimitTarget(target);
    return mockModelContextLimit(target);
  },
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}#${JSON.stringify(opts)}` : key,
  }),
}));
vi.mock('@/components/ui/dropdown-menu', async () => {
  const React = await import('react');
  const RadioContext = React.createContext<(value: string) => void>(() => {});
  return {
    DropdownMenu: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    DropdownMenuTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    DropdownMenuContent: ({ children }: { children: React.ReactNode }) => (
      <div data-testid="budget-menu">{children}</div>
    ),
    DropdownMenuRadioGroup: ({
      children,
      onValueChange,
    }: {
      children: React.ReactNode;
      onValueChange?: (value: string) => void;
    }) => (
      <RadioContext.Provider value={onValueChange ?? (() => {})}>
        <div>{children}</div>
      </RadioContext.Provider>
    ),
    DropdownMenuRadioItem: ({
      children,
      value,
      disabled,
    }: {
      children: React.ReactNode;
      value: string;
      disabled?: boolean;
    }) => {
      const onValueChange = React.useContext(RadioContext);
      return (
        <button
          type="button"
          data-token={value}
          disabled={disabled}
          onClick={() => onValueChange(value)}
        >
          {children}
        </button>
      );
    },
  };
});

import { ContextWindowBudgetChip, isBoundsCacheEntryStale, resetRemoteContextWindowBoundsCache, __clearAllBoundsCachesForTest, __expireAllBoundsCachesForTest } from '../ContextWindowBudgetChip';
import { ContextCapacityRing } from '../ContextCapacityRing';

const SESSION_ID = 'session-1';

const tieredPricingCatalog = {
  xd: {
    'grok-4.6': {
      providerId: 'xd',
      modelId: 'grok-4.6',
      currency: 'USD' as const,
      source: 'gateway' as const,
      approximate: false,
      inputPerMtok: 0.4,
      outputPerMtok: 1.6,
      inputTokenPriceBands: [
        { minInputTokens: 0, maxInputTokens: 512_000, inputPerMtok: 0.4 },
        { minInputTokens: 512_000, inputPerMtok: 1.2 },
      ],
    },
  },
};

const routeCatalog = {
  providers: [
    {
      id: 'xd',
      routing: { 'claude-code': {} },
      models: {
        'claude-code': [
          { id: 'grok-4.6', name: 'Grok 4.6', contextWindow: 1_000_000, contextWindowVerified: true },
        ],
      },
    },
  ],
} as unknown as React.ComponentProps<typeof ContextWindowBudgetChip>['providers'];

function sharedCodexCatalog(
  override = 536_000,
  maximum = 1_000_000,
): React.ComponentProps<typeof ContextWindowBudgetChip>['providers'] {
  return { providers: [{
    id: 'xd', name: 'Shared', source: 'user', agents: ['codex'], auth: { method: 'apiKey' }, routing: {},
    models: { codex: [{
      id: 'gpt-6.3-astra', name: 'Astra', contextWindow: 272_000, contextWindowOverride: override,
      contextWindowMax: maximum, contextWindowVerified: true, efforts: [], defaultEffort: null,
    }] },
  }] };
}

function tierTokens(): Array<string | null> {
  return (screen.queryAllByRole('radio') as HTMLElement[]).map((el) => el.getAttribute('data-token'));
}

async function openTierCard(): Promise<HTMLElement[]> {
  const rows = (): HTMLElement[] => screen.queryAllByRole('radio') as HTMLElement[];
  if (rows().length > 0) return rows();
  const trigger = document.querySelector('[data-context-window-budget-chip]');
  if (!trigger) throw new Error('context window chip trigger is missing');
  fireEvent.click(trigger);
  expandWindowOptions();
  await waitFor(() => { expect(rows().length).toBeGreaterThan(0); });
  return rows();
}

function expandWindowOptions() {
  document.querySelectorAll<HTMLDetailsElement>('[data-context-window-options]').forEach((details) => {
    if (!details.open) fireEvent.click(details.querySelector('summary')!);
  });
}

function triggerLabel(chip: Element | null): string {
  return chip?.getAttribute('aria-label') ?? '';
}

function percentsIn(rows: HTMLElement[]): number[] {
  return rows.flatMap((row) => [...(row.textContent ?? '').matchAll(/"percent":(\d+)/g)]
    .map((match) => Number(match[1])));
}

function boundsView(
  over: Partial<
    Record<
      "budget" | "budgetCustomized" | "defaultWindow" | "maxWindow" | "modelLimit" | "defaultEffectiveWindow" | "maxEffectiveWindow" | "effectiveWindowsReported",
      unknown
    >
  > = {},
) {
  return {
    providerId: "xd",
    defaultWindow: 1_000_000,
    maxWindow: null,
    modelLimit: null,
    budget: null,
    budgetCustomized: false,
    defaultEffectiveWindow: null,
    maxEffectiveWindow: null,
    effectiveWindowsReported: true,
    ...over,
  };
}

function installElectronApi(getBounds: unknown): void {
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    deviceLink: { invoke: vi.fn().mockResolvedValue(null) },
    maker: { getSessionContextWindowBounds: getBounds },
  };
}


function checkedOf(container: HTMLElement | Document, tokens: string): boolean | null {
  const row = container.querySelector(`[role="radio"][data-token="${tokens}"]`);
  return row ? row.getAttribute('aria-checked') === 'true' : null;
}

function renderChip(
  overrides: Partial<React.ComponentProps<typeof ContextWindowBudgetChip>> & { budget?: number | null } = {},
) {
  const { budget, ...rest } = overrides;
  if (budget) {
    (
      window.electronAPI.maker.getSessionContextWindowBounds as unknown as {
        mockResolvedValue: (value: unknown) => void;
      }
    ).mockResolvedValue({
      providerId: 'xd',
      defaultWindow: 1_000_000,
      maxWindow: null,
      modelLimit: null,
      budget,
      budgetCustomized: true,
    });
  }
  return render(
    <ContextWindowBudgetChip children={<span>12%</span>}
      sessionId={SESSION_ID}
      contextTokens={0}
      model="grok-4.6"
      providerId="xd"
      agentKind="cc"
      providers={routeCatalog}
      {...rest}
    />,
  );
}

beforeEach(() => {
  setDataOwnerGeneration('test-owner');
  mockNavigate.mockReset();
  mockUpdate.mockReset();
  mockUpdate.mockResolvedValue({ id: SESSION_ID });
  mockGetModelsForVendor.mockReset();
  mockGetModelsForVendor.mockReturnValue([{ id: 'grok-4.6', contextWindow: 1_000_000 }]);
  mockToastError.mockReset();
  mockGatewayPricing.mockReset();
  mockGatewayPricing.mockReturnValue(null);
  mockModelContextLimit.mockReset();
  mockModelContextLimit.mockReturnValue({ limit: null, isCustomized: false });
  mockModelContextLimitTarget.mockReset();
  resetRemoteContextWindowBoundsCache();
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    deviceLink: { invoke: vi.fn().mockResolvedValue(null) },
    maker: { getSessionContextWindowBounds: vi.fn().mockResolvedValue(null) },
  };
});

afterEach(() => {
  cleanup();
  setDataOwnerGeneration(null);
});

describe('ContextWindowBudgetChip', () => {
  it('shows the saved local route and reloads its saved window when the card reopens', async () => {
    let budget = 436_000;
    const getBounds = vi.fn(async (_sessionId: string, route?: unknown) => boundsView({
      defaultWindow: 272_000,
      maxWindow: 436_000,
      defaultEffectiveWindow: route ? 272_000 : 436_000,
      maxEffectiveWindow: 436_000,
      budget: route ? null : budget,
    }));
    installElectronApi(getBounds);
    mockUpdate.mockImplementation(async (_sessionId, patch) => {
      budget = patch.contextWindowBudget;
      return { id: SESSION_ID };
    });
    const { unmount } = renderChip({ model: 'gpt-6.3-astra', agentKind: 'codex', useSavedTaskRoute: true });
    await openTierCard();
    await waitFor(() => expect(tierTokens()).toEqual(['218000', '436000']));
    expect(checkedOf(document, '436000')).toBe(true);
    expect(document.querySelector('[data-context-window-options] > summary')?.textContent).toContain('436K');

    fireEvent.click(document.querySelector('[role="radio"][data-token="218000"]')!);
    await waitFor(() => expect(checkedOf(document, '218000')).toBe(true));
    expect(mockUpdate).toHaveBeenCalledWith(SESSION_ID, { contextWindowBudget: 218_000 });
    await waitFor(() => expect(getBounds).toHaveBeenLastCalledWith(SESSION_ID, undefined));

    unmount();
    budget = 436_000;
    renderChip({ model: 'gpt-6.3-astra', agentKind: 'codex', useSavedTaskRoute: true });
    await openTierCard();
    await waitFor(() => expect(checkedOf(document, '436000')).toBe(true));
  });

  it.each([190_400, 244_800])('explains the native ceiling only when the task threshold reaches it: %i', async limit => {
    const codexContext = { contextWindow: 272_000, usableContextWindow: 258_400, autoCompactTokenLimit: limit };
    Object.assign(window.electronAPI.maker, { getModelContextLimit: vi.fn().mockResolvedValue({ codexContext }) });
    render(<ContextCapacityRing sessionId={SESSION_ID} contextTokens={27_200} model="gpt" providerId="xd"
      vendorKey="codex" sdkContextWindow={258_400} />);
    await screen.findByText('10%');
    fireEvent.click(document.querySelector('[data-context-window-budget-chip]')!);
    fireEvent.click(await screen.findByText('ccAgent.contextRingPanel.technical'));
    expect(screen.getByText(/advanced.codexContextValues/).textContent).toContain(limit.toLocaleString());
    expect(Boolean(screen.queryByText(/compaction.codexCeiling/))).toBe(limit === 244_800);
  });

  it.each([false, true])('shows the native task percentage for remote=%s', async remote => {
    const native = { contextWindow: 100_000, usableContextWindow: 95_000, autoCompactTokenLimit: 90_000 };
    const getModelContextLimit = vi.fn().mockResolvedValue({ codexContext: remote ? { ...native, contextWindow: 200_000 } : native });
    Object.assign(window.electronAPI.maker, { getModelContextLimit });
    const invoke = vi.mocked(window.electronAPI.deviceLink.invoke).mockImplementation(async (_device, channel) =>
      channel === 'maker:model-context-limit:get' ? { codexContext: native } : boundsView({ modelLimit: 800_000 }));
    render(<ContextCapacityRing sessionId={SESSION_ID} contextTokens={20_000} model="gpt" providerId="xd"
      vendorKey="codex" sdkContextWindow={95_000} deviceId={remote ? 'execution-device' : undefined} />);
    expect(await screen.findByText('20%')).toBeTruthy();
    if (remote) {
      expect(getModelContextLimit).not.toHaveBeenCalled();
      expect(invoke).toHaveBeenCalledWith('execution-device', 'maker:model-context-limit:get', [{
        agent: 'codex', providerId: 'xd', modelId: 'gpt', sessionId: SESSION_ID,
      }]);
    }
  });
  it('uses the shared provider window, allows raising to catalog max, reads share-scoped limit, and saves the tier on the local task', async () => {
    const getBounds = vi.fn().mockResolvedValue(boundsView({
      defaultWindow: 272_000, maxWindow: 1_000_000, modelLimit: 272_000,
      defaultEffectiveWindow: 272_000, maxEffectiveWindow: 1_000_000,
    }));
    installElectronApi(getBounds);
    const getModelContextLimit = vi.fn().mockResolvedValue({
      codexContext: { contextWindow: 536_000, usableContextWindow: 509_200, autoCompactTokenLimit: 482_400 },
    });
    Object.assign(window.electronAPI.maker, { getModelContextLimit });
    mockModelContextLimit.mockReturnValue({ limit: null, isCustomized: false });
    render(<ContextCapacityRing sessionId={SESSION_ID} contextTokens={53_600} model="gpt-6.3-astra"
      providerId="xd" vendorKey="codex" sdkContextWindow={509_200} agentDeviceId="share:team"
      providers={sharedCodexCatalog()} />);
    expect(await screen.findByText('10%')).toBeTruthy();
    const rows = await openTierCard();
    expect(tierTokens()).toEqual(['536000', '1000000']);
    expect(checkedOf(document, '536000')).toBe(true);
    expect(screen.getByRole('button', { name: 'ccAgent.contextRingPanel.modelSettings' })).toBeTruthy();
    expect(mockModelContextLimitTarget).toHaveBeenLastCalledWith({
      agent: 'codex', providerId: 'xd', modelId: 'gpt-6.3-astra', agentDeviceId: 'share:team',
    });
    expect(mockGetModelsForVendor).not.toHaveBeenCalled();
    getBounds.mockResolvedValue(boundsView({ defaultWindow: 272_000, budget: 1_000_000 }));
    fireEvent.click(rows[1]);
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledWith(SESSION_ID, { contextWindowBudget: 1_000_000 }));
    await waitFor(() => expect(checkedOf(document, '1000000')).toBe(true));
    expect(window.electronAPI.deviceLink.invoke).not.toHaveBeenCalled();
  });

  it('uses the shared catalog for the Claude ring until the executor reports the applied window', async () => {
    mockGetModelsForVendor.mockReturnValue([{ id: 'grok-4.6', contextWindow: 272_000 }]);
    const ring = (sdkContextWindow: number) => <ContextCapacityRing sessionId={SESSION_ID}
      contextTokens={100_000} model="grok-4.6" vendorKey="cc" providerId="xd" agentDeviceId="share:team"
      sdkContextWindow={sdkContextWindow} verifiedContextWindow={272_000} providers={routeCatalog} />;
    const view = render(ring(0));
    expect(await screen.findByText('10%')).toBeTruthy();
    view.rerender(ring(400_000));
    expect(screen.getByText('25%')).toBeTruthy();
    expect(mockGetModelsForVendor).not.toHaveBeenCalled();
  });

  it('uses the receiving share default for both displays until the applied window arrives', async () => {
    mockModelContextLimit.mockReturnValue({ limit: 600_000, isCustomized: true });
    const ring = (sdkContextWindow: number) => <ContextCapacityRing sessionId={SESSION_ID}
      contextTokens={120_000} model="grok-4.6" vendorKey="cc" providerId="xd" agentDeviceId="share:team"
      sdkContextWindow={sdkContextWindow} providers={routeCatalog} />;
    const view = render(ring(0));
    expect(await screen.findByText('20%')).toBeTruthy();
    await openTierCard();
    expect(checkedOf(document, '600000')).toBe(true);
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('20');
    view.rerender(ring(400_000));
    expect(screen.getByText('30%')).toBeTruthy();
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('30');
    expect(checkedOf(document, '600000')).toBe(true);
  });

  it('isolates the receiving preference when switching shares and task computers', async () => {
    mockModelContextLimit.mockImplementation((target) => ({
      limit: target?.agentDeviceId === 'share:first' ? 600_000 : null,
    }));
    const ring = (agentDeviceId: string, deviceId?: string) => <ContextCapacityRing sessionId={SESSION_ID}
      contextTokens={120_000} model="grok-4.6" vendorKey="cc" providerId="xd" agentDeviceId={agentDeviceId}
      sdkContextWindow={0} deviceId={deviceId} providers={routeCatalog} />;
    const view = render(ring('share:first'));
    expect(await screen.findByText('20%')).toBeTruthy();
    view.rerender(ring('share:second'));
    expect(screen.getByText('12%')).toBeTruthy();
    view.rerender(ring('share:first', 'task-computer'));
    expect(screen.getByText('12%')).toBeTruthy();
    view.rerender(ring('share:first'));
    expect(screen.getByText('20%')).toBeTruthy();
  });

  it.each([[800_000, '15%'], [1_200_000, '12%']] as const)(
    'uses the saved share tier %i within catalog capacity after reopening', async (budget, percent) => {
      mockModelContextLimit.mockReturnValue({ limit: 600_000, isCustomized: true });
      installElectronApi(vi.fn().mockResolvedValue(boundsView({ budget, budgetCustomized: true })));
      const ring = <ContextCapacityRing sessionId={SESSION_ID} contextTokens={120_000} model="grok-4.6"
        vendorKey="cc" providerId="xd" agentDeviceId="share:team" sdkContextWindow={0} providers={routeCatalog} />;
      const first = render(ring);
      await openTierCard();
      expect(checkedOf(document, String(Math.min(budget, 1_000_000)))).toBe(true);
      expect(screen.getByText(percent)).toBeTruthy();
      first.unmount();
      render(ring);
      expect(await screen.findByText(percent)).toBeTruthy();
    },
  );

  it.each([undefined, 'task-computer'])('keeps the saved tier without a matching model on task computer %s', async deviceId => {
    const budgetOnly = boundsView({ defaultWindow: null, maxWindow: null, budget: 268_000, budgetCustomized: true });
    const getBounds = vi.fn().mockResolvedValue(budgetOnly);
    installElectronApi(getBounds);
    const invoke = vi.mocked(window.electronAPI.deviceLink.invoke).mockResolvedValue(budgetOnly);
    renderChip({ deviceId, agentDeviceId: 'share:group', agentKind: 'codex', model: 'gpt-6.3-astra',
      providers: sharedCodexCatalog() });
    const rows = await openTierCard();
    await waitFor(() => expect(checkedOf(document, '268000')).toBe(true));
    expect(tierTokens()).toEqual(['268000', '536000', '1000000']);
    fireEvent.click(rows[1]);
    if (deviceId) {
      await waitFor(() => expect(invoke).toHaveBeenCalledWith(deviceId, 'maker:set-context-window-budget', [SESSION_ID, null]));
      expect(invoke.mock.calls.every(([target]) => target === deviceId)).toBe(true);
      expect(mockUpdate).not.toHaveBeenCalled();
      expect(getBounds).not.toHaveBeenCalled();
    } else {
      await waitFor(() => expect(mockUpdate).toHaveBeenCalledWith(SESSION_ID, { contextWindowBudget: null }));
      expect(invoke).not.toHaveBeenCalled();
    }
  });

  it('reloads the task tier when returning to a cached share after changing the budget on another share', async () => {
    const getBounds = vi.fn().mockResolvedValue(boundsView({ defaultWindow: null, budget: 400_000 }));
    installElectronApi(getBounds);
    const show = (agentDeviceId: string, limit: number) => renderChip({
      agentKind: 'codex', model: 'gpt-6.3-astra', agentDeviceId, providers: sharedCodexCatalog(limit),
    });
    const first = show('share:first', 800_000);
    await openTierCard();
    await waitFor(() => expect(checkedOf(document, '400000')).toBe(true));
    first.unmount();
    const second = show('share:second', 536_000);
    const rows = await openTierCard();
    await waitFor(() => expect(checkedOf(document, '400000')).toBe(true));
    getBounds.mockResolvedValue(boundsView({ defaultWindow: null, budget: 268_000 }));
    fireEvent.click(rows[0]);
    await waitFor(() => expect(checkedOf(document, '268000')).toBe(true));
    second.unmount();
    show('share:first', 800_000);
    await openTierCard();
    await waitFor(() => expect(checkedOf(document, '268000')).toBe(true));
    expect(checkedOf(document, '800000')).toBe(false);
  });

  it('can reselect a saved remote tier after another window cleared it on a task with no local model', async () => {
    const getBounds = vi.fn().mockResolvedValue(boundsView({ defaultWindow: null, budget: 268_000 }));
    installElectronApi(getBounds);
    renderChip({ agentDeviceId: 'share:team', agentKind: 'codex', model: 'gpt-6.3-astra', providers: sharedCodexCatalog() });
    const rows = await openTierCard();
    await waitFor(() => expect(checkedOf(document, '268000')).toBe(true));
    getBounds.mockResolvedValue(boundsView({ defaultWindow: null, budget: null }));
    fireEvent.click(rows[0]);
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledWith(SESSION_ID, { contextWindowBudget: 268_000 }));
  });

  it('never borrows local tiers while the execution catalog is missing, and respects its physical limit when it arrives', async () => {
    installElectronApi(vi.fn().mockResolvedValue(boundsView({ modelLimit: 272_000 })));
    const chip = (providers: React.ComponentProps<typeof ContextWindowBudgetChip>['providers']) => (
      <ContextWindowBudgetChip sessionId={SESSION_ID} contextTokens={0} model="gpt-6.3-astra"
        providerId="xd" agentKind="codex" agentDeviceId="other-computer" providers={providers}>
        <span>12%</span>
      </ContextWindowBudgetChip>
    );
    const view = render(chip({ providers: [] }));
    fireEvent.click(document.querySelector('[data-context-window-budget-chip]')!);
    await act(async () => {});
    expect(document.querySelector('[data-context-window-options]')).toBeNull();
    view.rerender(chip(sharedCodexCatalog(800_000, 536_000)));
    expandWindowOptions();
    expect(tierTokens()).toEqual(['268000', '536000']);
  });

  it('keeps a remote native window unknown even when adjustable budget tiers are known', async () => {
    vi.mocked(window.electronAPI.deviceLink.invoke).mockImplementation(async (_device, channel) =>
      channel === 'maker:model-context-limit:get' ? { codexContext: null } : boundsView({ modelLimit: 800_000 }));
    render(<ContextCapacityRing sessionId={SESSION_ID} contextTokens={20_000} model="gpt" providerId="xd"
      vendorKey="codex" sdkContextWindow={95_000} deviceId="execution-device" />);
    await act(async () => {});
    expect(screen.getByText('—')).toBeTruthy();
    expect(screen.queryByText('20%')).toBeNull();
  });

  it('keeps draft ContextCapacityRing capped on Provider Share custom user providers while showing the peer override', () => {
    const providers = {
      providers: [{
        id: 'basalt',
        name: 'Basalt',
        source: 'user',
        agents: ['pi'],
        auth: { method: 'apiKey' },
        routing: { pi: {} },
        models: {
          pi: [{
            id: 'Qwen3.8-FN-NVFP4-DQ6_K',
            name: 'Qwen3.8',
            contextWindow: 262_144,
            contextWindowMax: 262_144,
            contextWindowOverride: 524_288,
            contextWindowVerified: true,
            efforts: [],
            defaultEffort: null,
          }],
        },
      }],
    } as unknown as React.ComponentProps<typeof ContextWindowBudgetChip>['providers'];

    const shareView = render(
      <ContextCapacityRing
        contextTokens={262_144}
        model="Qwen3.8-FN-NVFP4-DQ6_K"
        providerId="basalt"
        vendorKey="pi"
        sdkContextWindow={0}
        agentDeviceId="share:team"
        providers={providers}
      />,
    );
    expect(shareView.getByText('100%')).toBeTruthy();
    shareView.unmount();

    const peerView = render(
      <ContextCapacityRing
        contextTokens={262_144}
        model="Qwen3.8-FN-NVFP4-DQ6_K"
        providerId="basalt"
        vendorKey="pi"
        sdkContextWindow={0}
        agentDeviceId="device-b"
        providers={providers}
      />,
    );
    expect(peerView.getByText('50%')).toBeTruthy();
  });
  it('opens the current model settings from the expanded window controls without changing the task budget', async () => {
    renderChip({ providerId: 'xd', agentKind: 'cc' });
    await openTierCard();
    const settings = screen.getByRole('button', { name: 'ccAgent.contextRingPanel.modelSettings' });
    expect(settings.closest('[data-context-window-options]')).not.toBeNull();
    fireEvent.click(settings);
    expect(mockNavigate).toHaveBeenCalledWith('/settings?tab=providers&connect=xd&model=grok-4.6&agent=claude-code');
    expect(mockUpdate).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole('radiogroup')).toBeNull());
  });

  it('does not open local model settings for a remote task', async () => {
    vi.mocked(window.electronAPI.deviceLink.invoke).mockResolvedValue(boundsView());
    renderChip({ providerId: 'xd', deviceId: 'remote-device' });
    await openTierCard();
    expect(await screen.findByText('ccAgent.contextRingPanel.remoteModelSettings')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'ccAgent.contextRingPanel.modelSettings' })).toBeNull();
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('never asks a shared-task host or this computer for the task window bounds', async () => {
    const invoke = vi.mocked(window.electronAPI.deviceLink.invoke).mockResolvedValue(boundsView());
    const local = vi.mocked(window.electronAPI.maker.getSessionContextWindowBounds);
    renderChip({ providerId: 'xd', deviceId: sharedTaskHostPeer('shared-task', 'host-device') });
    fireEvent.click(document.querySelector('[data-context-window-budget-chip]')!);
    expandWindowOptions();
    await act(async () => {});
    expect(invoke).not.toHaveBeenCalled();
    expect(local).not.toHaveBeenCalled();
    cleanup();
    renderChip({ providerId: 'xd', deviceId: 'remote-device' });
    await act(async () => {});
    expect(invoke).toHaveBeenCalledWith('remote-device', 'maker:get-context-window-bounds', [SESSION_ID, expect.anything()]);
  });

  it('renders the catalog default window when no budget is saved', () => {
    renderChip();
    const chip = document.querySelector('[data-context-window-budget-chip]');
    expect(triggerLabel(chip)).toContain('1M');
  });

  it('offers the ladder plus the model default, and reports an explicit tier', async () => {
    renderChip();
    const options = await openTierCard();
    expect(options.map((el) => el.getAttribute('data-token'))).toEqual([
      '250000',
      '500000',
      '1000000',
    ]);
    const defaultOption = options.find((el) => el.getAttribute('data-token') === '1000000');
    expect(defaultOption?.textContent).toContain('optionDefault');

    fireEvent.click(options.find((el) => el.getAttribute('data-token') === '500000')!);
    await waitFor(() => {
      expect(mockUpdate).toHaveBeenCalledWith(SESSION_ID, { contextWindowBudget: 500_000 });
    });
  });

  it.each([
    [70, 'msg-tool-card-chevron'], [71, 'warning-fg'],
    [90, 'warning-fg'], [91, 'error-flat'],
  ] as const)('renders the context ring at %s%% using %s', (pct, token) => {
    const { container } = render(<ContextCapacityRing
      contextTokens={pct * 10_000}
      sdkContextWindow={1_000_000}
      model="grok-4.6"
      vendorKey="cc"
    />);
    expect(container.querySelectorAll('circle')[1]?.getAttribute('stroke')).toBe(`var(--${token})`);
    expect(container.querySelector('span')?.textContent).toBe(`${pct}%`);
  });

  it('shows unknown before a sample and updates remaining local context per request', async () => {
    const ring = (contextTokens: number) => <ContextCapacityRing sessionId={SESSION_ID}
      model="local" vendorKey="pi" sdkContextWindow={40960} contextTokens={contextTokens} />;
    const view = render(ring(0));
    const trigger = document.querySelector('[data-context-window-budget-chip]')!;
    expect(trigger.textContent).toBe('—');
    fireEvent.click(trigger);
    expect(await screen.findByText('ccAgent.contextRingPanel.unknownHint')).toBeTruthy();
    expect(screen.queryByRole('progressbar')).toBeNull();
    for (const [used, remaining, percent] of [[33375, 7585, 81], [41007, 0, 100], [5200, 35760, 13]]) {
      view.rerender(ring(used));
      expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe(String(percent));
      const text = screen.getByText(/ccAgent.contextRingPanel.tokens#/).textContent!;
      expect(JSON.parse(text.slice(text.indexOf('#') + 1))).toMatchObject({
        used: used.toLocaleString(), remaining: remaining.toLocaleString(), total: (40960).toLocaleString(),
      });
    }
  });

  it('keeps budget choices inside the ring details and compacts only on explicit action', async () => {
    const compact = vi.fn();
    render(<ContextCapacityRing
      sessionId={SESSION_ID}
      contextTokens={120_000}
      sdkContextWindow={1_000_000}
      model="grok-4.6"
      providerId="xd"
      vendorKey="cc"
      providers={routeCatalog}
      onCompact={compact}
    />);
    const trigger = document.querySelector('[data-context-window-budget-chip]')!;
    expect(trigger.textContent).toBe('12%');
    expect(screen.queryByRole('radiogroup')).toBeNull();
    fireEvent.click(trigger);
    expect((await screen.findByRole('progressbar')).getAttribute('aria-valuenow')).toBe('12');
    expect(document.querySelector<HTMLDetailsElement>('[data-context-window-options]')?.open).toBe(false);
    expandWindowOptions();
    expect(screen.getByRole('radiogroup')).toBeTruthy();
    expect(compact).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'ccAgent.contextRingPanel.compact' }));
    expect(compact).toHaveBeenCalledOnce();
    await waitFor(() => expect(screen.queryByRole('radiogroup')).toBeNull());
  });

  it('keeps the card open when the trigger is clicked after hover opened it', async () => {
    renderChip();
    const trigger = document.querySelector('[data-context-window-budget-chip]')!;
    fireEvent.pointerEnter(trigger);
    await waitFor(() => {
      expandWindowOptions();
      expect(screen.queryAllByRole('radio').length).toBeGreaterThan(0);
    }, { timeout: 1500 });
    fireEvent.click(trigger);
    await waitFor(() => {
      expandWindowOptions();
      expect(screen.queryAllByRole('radio').length).toBeGreaterThan(0);
    }, { timeout: 400 });
  });

  it('keeps the trigger focusable when the task is read-only', async () => {
    installElectronApi(vi.fn(async () => boundsView({ budget: 500_000, budgetCustomized: true })));
    renderChip({ disabled: true, providers: null });
    const trigger = document.querySelector(
      '[data-context-window-budget-chip]',
    ) as HTMLButtonElement | null;
    expect(trigger).not.toBeNull();
    expect(trigger!.disabled).toBe(false);
    expect(trigger!.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(trigger!);
    expandWindowOptions();
    const rows = screen.queryAllByRole('radio') as HTMLButtonElement[];
    await waitFor(() => { expect(rows.length).toBeGreaterThan(0); });
    for (const row of rows) expect(row.disabled).toBe(true);
    expect(screen.getByText('ccAgent.contextWindowBudget.readOnlyHint')).toBeTruthy();
  });

  it('portals the card to document.body while keeping the bottom bar Tab-walkable', async () => {
    render(
      <div className="wallpaper-composer-zone">
        <ContextWindowBudgetChip
          sessionId={SESSION_ID}
          contextTokens={0}
          model="grok-4.6"
          providerId="xd"
          agentKind="cc"
          providers={routeCatalog}
        >
          <span>12%</span>
        </ContextWindowBudgetChip>
        <button type="button" id="after-ctx-chip">next</button>
      </div>,
    );
    const trigger = document.querySelector('[data-context-window-budget-chip]') as HTMLButtonElement;
    const afterChip = document.getElementById('after-ctx-chip') as HTMLButtonElement;
    await openTierCard();
    const wrapper = document.querySelector('[data-radix-popper-content-wrapper]');
    expect(wrapper).not.toBeNull();
    expect(wrapper!.parentElement).toBe(document.body);
    expect(trigger.closest('.wallpaper-composer-zone')!.contains(wrapper)).toBe(false);

    const card = wrapper!.querySelector('[role="dialog"]') as HTMLElement;
    const tabbables = Array.from(
      card.querySelectorAll<HTMLElement>('summary, button:not([disabled]), [tabindex]:not([tabindex="-1"])'),
    );
    expect(tabbables.length).toBeGreaterThan(0);

    tabbables[0]!.focus();
    fireEvent.keyDown(tabbables[0]!, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(trigger);

    fireEvent.keyDown(trigger, { key: 'Tab' });
    expect(document.activeElement).toBe(tabbables[0]);

    const last = tabbables[tabbables.length - 1]!;
    last.focus();
    fireEvent.keyDown(last, { key: 'Tab' });
    expect(document.activeElement).toBe(afterChip);
  });

  it('hands off Tab from the collapsed options summary to the control after the trigger', async () => {
    render(
      <div className="wallpaper-composer-zone">
        <ContextWindowBudgetChip
          sessionId={SESSION_ID}
          contextTokens={0}
          model="grok-4.6"
          providerId="xd"
          agentKind="cc"
          providers={routeCatalog}
        >
          <span>12%</span>
        </ContextWindowBudgetChip>
        <button type="button" id="after-collapsed-ctx-chip">next</button>
      </div>,
    );
    const trigger = document.querySelector('[data-context-window-budget-chip]') as HTMLButtonElement;
    const afterChip = document.getElementById('after-collapsed-ctx-chip') as HTMLButtonElement;

    fireEvent.click(trigger);
    await waitFor(() => {
      expect(document.querySelector('[data-context-window-options]')).not.toBeNull();
    });
    const details = document.querySelector('[data-context-window-options]') as HTMLDetailsElement;
    expect(details.open).toBe(false);

    const summary = details.querySelector('summary') as HTMLElement;
    summary.tabIndex = 0;
    summary.focus();
    expect(document.activeElement).toBe(summary);

    fireEvent.keyDown(summary, { key: 'Tab' });
    expect(document.activeElement).toBe(afterChip);
  });

  it('forwards data-rsb-territory only when hosted inside the right sidebar pane', async () => {
    const mainView = render(
      <main data-panel-drag-root="chat-main">
        <ContextWindowBudgetChip
          sessionId={SESSION_ID}
          contextTokens={0}
          model="grok-4.6"
          providerId="xd"
          agentKind="cc"
          providers={routeCatalog}
        >
          <span>12%</span>
        </ContextWindowBudgetChip>
      </main>,
    );
    fireEvent.click(mainView.container.querySelector('[data-context-window-budget-chip]')!);
    await waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    });
    expect(document.querySelector('[role="dialog"]')?.hasAttribute('data-rsb-territory')).toBe(false);
    mainView.unmount();

    const sidebarView = render(
      <aside data-panel-drag-root="right-tabs">
        <ContextWindowBudgetChip
          sessionId={SESSION_ID}
          contextTokens={0}
          model="grok-4.6"
          providerId="xd"
          agentKind="cc"
          providers={routeCatalog}
        >
          <span>12%</span>
        </ContextWindowBudgetChip>
      </aside>,
    );
    fireEvent.click(sidebarView.container.querySelector('[data-context-window-budget-chip]')!);
    await waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    });
    expect(document.querySelector('[role="dialog"]')?.hasAttribute('data-rsb-territory')).toBe(true);
  });

  it('closes the body-portaled card when ContextCapacityRing visible flips to false and stays closed on return', async () => {
    const ring = (visible: boolean) => (
      <ContextCapacityRing
        visible={visible}
        sessionId={SESSION_ID}
        contextTokens={20_000}
        model="grok-4.6"
        providerId="xd"
        vendorKey="cc"
        sdkContextWindow={1_000_000}
        providers={routeCatalog}
      />
    );
    const view = render(ring(true));
    await openTierCard();
    expect(document.querySelector('[data-radix-popper-content-wrapper]')).not.toBeNull();

    view.rerender(ring(false));
    expect(document.querySelector('[data-radix-popper-content-wrapper]')).toBeNull();

    view.rerender(ring(true));
    expect(document.querySelector('[data-radix-popper-content-wrapper]')).toBeNull();
  });

  it('shows the saved tier percentage inside the ring details', async () => {
    renderChip({ budget: 250_000 });
    await openTierCard();
    await waitFor(() => {
      expect(chipText()).toContain('optionPercent#{"percent":25}');
    });
  });

function chipText(): string {
  return document.querySelector('[role="radio"][aria-checked="true"]')?.textContent ?? '';
}

  it('keeps the saved tier while the post-save authoritative answer is still in flight', async () => {
    const getBounds = vi
      .fn()
      .mockResolvedValueOnce(boundsView({ budget: null }))
      .mockImplementation(() => new Promise(() => {}));
    installElectronApi(getBounds);

    renderChip();
    const options = await openTierCard();
    fireEvent.click(options.find((el) => el.getAttribute('data-token') === '250000')!);
    await waitFor(() => {
      expect(chipText()).toContain('optionPercent#{"percent":25}');
    });
  });

  it.each([true, false])('retains a local budget with only a cached window (saved route %s)', async (useSavedTaskRoute) => {
    let budget: number | null = null;
    const getBounds = vi.fn(async () => boundsView({
      defaultWindow: null, budget, budgetCustomized: budget !== null,
    }));
    installElectronApi(getBounds);
    mockUpdate.mockImplementation(async (_id, patch) => {
      budget = patch.contextWindowBudget;
    });
    const ring = <ContextCapacityRing sessionId={SESSION_ID} model="grok-4.6" vendorKey="cc"
      useSavedTaskRoute={useSavedTaskRoute} contextTokens={120_000} sdkContextWindow={1_000_000} />;
    const view = render(ring);
    const rows = await openTierCard();
    expect(checkedOf(document, '1000000')).toBe(true);
    getBounds.mockClear();
    await act(async () => { fireEvent.click(rows.find((row) => row.dataset.token === '500000')!); });
    expect(getBounds).toHaveBeenCalledTimes(1);
    expect(getBounds).toHaveBeenCalledWith(SESSION_ID, useSavedTaskRoute ? undefined : {
      agent: 'claude-code', providerId: null, model: 'grok-4.6',
    });
    expect(mockUpdate).toHaveBeenCalledWith(SESSION_ID, { contextWindowBudget: 500_000 });
    expect(checkedOf(document, '500000')).toBe(true);
    expect(document.querySelector('[data-context-window-options] summary')?.textContent).toContain('500K');
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('12');

    view.unmount();
    render(ring);
    const reopened = await openTierCard();
    expect(checkedOf(document, '500000')).toBe(true);
    expect(document.querySelector('[data-context-window-options] summary')?.textContent).toContain('500K');
    getBounds.mockClear();
    await act(async () => { fireEvent.click(reopened.find((row) => row.dataset.token === '1000000')!); });
    expect(getBounds).toHaveBeenCalledTimes(1);
    expect(mockUpdate).toHaveBeenLastCalledWith(SESSION_ID, { contextWindowBudget: null });
    expect(checkedOf(document, '1000000')).toBe(true);
    expect(document.querySelector('[data-context-window-options] summary')?.textContent).toContain('1M');
  });

  it('keeps the local budget separate from unverified limits and clamps it to the existing ceiling', async () => {
    installElectronApi(vi.fn(async () => boundsView({
      defaultWindow: null, budget: 900_000, budgetCustomized: true,
      modelLimit: 2_000_000, defaultEffectiveWindow: 2_000_000, maxEffectiveWindow: 2_000_000,
    })));
    mockModelContextLimit.mockReturnValue({ limit: 600_000, isCustomized: true });
    renderChip({ providers: null });
    await openTierCard();
    expect(tierTokens()).toEqual(['300000', '600000']);
    expect(checkedOf(document, '600000')).toBe(true);
  });

  it.each([[500_000, false], [999, true], [Number.NaN, true], [500_000.25, true], [100_000_001, true]])(
    'ignores an invalid local budget %s (customized %s) without model bounds',
    async (budget, budgetCustomized) => {
      installElectronApi(vi.fn(async () => boundsView({ defaultWindow: null, budget, budgetCustomized })));
      renderChip({ providers: null });
      await openTierCard();
      expect(checkedOf(document, '1000000')).toBe(true);
      expect(tierTokens()).toEqual(['250000', '500000', '1000000']);
    },
  );

  it('does not infer a window from a saved local budget when the model cache is empty', async () => {
    installElectronApi(vi.fn(async () => boundsView({
      defaultWindow: null, budget: 500_000, budgetCustomized: true,
    })));
    mockGetModelsForVendor.mockReturnValue([]);
    renderChip({ providers: null, details: 'Context usage' });
    fireEvent.click(document.querySelector('[data-context-window-budget-chip]')!);
    expect(await screen.findByText('Context usage')).toBeTruthy();
    expect(document.querySelector('[data-context-window-options]')).toBeNull();
  });

  it('uses the model-level limit as the effective default when the catalog only has a fallback window', async () => {
    installElectronApi(vi.fn(async () => boundsView({
      defaultWindow: 200_000,
      maxWindow: null,
      modelLimit: 1_048_000,
      defaultEffectiveWindow: 1_048_000,
    })));

    renderChip({ providers: null });
    const options = await openTierCard();
    const defaultOption = options.find((el) => el.getAttribute('data-token') === '1048000');
    expect(defaultOption?.textContent).toContain('optionDefault');
    await waitFor(() => {
      expect(chipText()).toContain('optionPercent#{"percent":100}');
    });
  });

  it('clamps the effective default to the physical max the way main does', async () => {
    installElectronApi(vi.fn(async () => boundsView({
      defaultWindow: 200_000,
      maxWindow: 200_000,
      modelLimit: 1_048_000,
      defaultEffectiveWindow: 200_000,
    })));

    renderChip({ providers: null });
    const options = await openTierCard();
    expect(tierTokens()).not.toContain('1048000');
    const defaultOption = options.find((el) => el.getAttribute('data-token') === '200000');
    expect(defaultOption?.textContent).toContain('optionDefault');
    await waitFor(() => {
      expect(chipText()).toContain('optionPercent#{"percent":100}');
    });
  });

  it('labels the model-default tier with the window after clearing the task budget', async () => {
    installElectronApi(vi.fn(async () => boundsView({
      defaultWindow: 200_000,
      maxWindow: null,
      modelLimit: 800_000,
      budget: 500_000,
      budgetCustomized: true,
      defaultEffectiveWindow: 800_000,
    })));

    renderChip({ providers: null });
    const options = await openTierCard();
    const defaultOption = options.find((el) => el.textContent?.includes('optionDefault'));
    expect(defaultOption?.getAttribute('data-token')).toBe('800000');
    expect(tierTokens()).toContain('500000');
    expect(options.find((el) => el.getAttribute('data-token') === '500000')?.textContent)
      .not.toContain('optionDefault');
  });

  it('caps the ladder by the physical max main applies even when the catalog omits contextWindowMax', async () => {
    installElectronApi(vi.fn(async () => boundsView({
      defaultWindow: 200_000,
      maxWindow: null,
      modelLimit: 800_000,
      maxEffectiveWindow: 200_000,
      defaultEffectiveWindow: 200_000,
    })));

    renderChip({ providers: null });
    const options = await openTierCard();
    expect(tierTokens()).not.toContain('800000');
    expect(options.find((el) => el.textContent?.includes('optionDefault'))?.getAttribute('data-token'))
      .toBe('200000');
  });

  it('falls back to the conservative (tighten-only) ladder when an old controlled device reports nothing', async () => {
    installElectronApi(vi.fn().mockResolvedValue({
      providerId: 'xd',
      defaultWindow: 200_000,
      maxWindow: null,
      modelLimit: 800_000,
      budget: null,
      budgetCustomized: false,
      effectiveWindowsReported: false,
    }));

    renderChip({ providers: null });
    const options = await openTierCard();
    expect(tierTokens()).not.toContain('800000');
    expect(options.find((el) => el.textContent?.includes('optionDefault'))?.getAttribute('data-token'))
      .toBe('200000');
  });

  it('lets a post-save authoritative answer override the optimistic tier', async () => {
    let calls = 0;
    const getBounds = vi.fn(async () => {
      calls += 1;
      return calls === 1
        ? boundsView({ budget: null })
        : boundsView({ budget: 500_000, budgetCustomized: true });
    });
    installElectronApi(getBounds);

    renderChip();
    const options = await openTierCard();
    fireEvent.click(options.find((el) => el.getAttribute('data-token') === '250000')!);
    await waitFor(() => {
      expect(chipText()).toContain('optionPercent#{"percent":50}');
    });
  });

  it('does not carry the optimistic tier into another task', async () => {
    installElectronApi(vi.fn(async () => boundsView({ budget: null })));

    const view = renderChip();
    const options = await openTierCard();
    fireEvent.click(options.find((el) => el.getAttribute('data-token') === '250000')!);
    await waitFor(() => {
      expect(chipText()).toContain('optionPercent#{"percent":25}');
    });

    view.rerender(
      <ContextWindowBudgetChip children={<span>12%</span>}
        sessionId="another-session"
        contextTokens={0}
        model="grok-4.6"
        providerId="xd"
        agentKind="cc"
        providers={routeCatalog}
      />,
    );
    await waitFor(() => {
      expect(chipText()).toContain('optionPercent#{"percent":100}');
    });
  });

  it('uses the quota-card caption gray for every secondary line in the menu', async () => {
    renderChip();
    await openTierCard();
    const hint = screen.getByText('ccAgent.contextWindowBudget.menuHint');
    const defaultTag = screen.getByText('ccAgent.contextWindowBudget.optionDefault');
    for (const el of [hint, defaultTag]) {
      expect(String(el.className)).toContain('text-[var(--text-secondary)]');
      expect(String(el.className)).not.toContain('text-[var(--text-tertiary)]');
      expect(String(el.className)).not.toContain('text-[var(--msg-tool-card-chevron)]');
    }
  });

  it('renders every row as「percentage · absolute」with the model default at 100%', async () => {
    renderChip();
    const options = await openTierCard();
    const textOf = (tokens: string): string =>
      options.find((el) => el.getAttribute('data-token') === tokens)?.textContent ?? '';
    expect(textOf('250000')).toContain('optionPercent#{"percent":25}');
    expect(textOf('250000')).toContain('250K');
    expect(textOf('500000')).toContain('optionPercent#{"percent":50}');
    expect(textOf('1000000')).toContain('optionPercent#{"percent":100}');
    expect(textOf('1000000')).toContain('1M');
    expect(textOf('1000000')).toContain('optionDefault');
    expect(textOf('1000000').indexOf('optionPercent')).toBeLessThan(textOf('1000000').indexOf('1M'));
    expect(String(textOf('250000'))).toBe(
      'ccAgent.contextWindowBudget.optionPercent#{"percent":25} · 250K',
    );
  });

  it('never renders the model-default tier above 100% when the route has no declared window', async () => {
    installElectronApi(vi.fn(async () => boundsView({
      defaultWindow: 200_000,
      maxWindow: null,
      modelLimit: 1_000_000,
      defaultEffectiveWindow: 1_000_000,
      budget: 200_000,
      budgetCustomized: true,
    })));

    renderChip({ providers: null });
    const options = await openTierCard();
    expect(tierTokens()).toEqual(['200000', '250000', '500000', '1000000']);
    expect(percentsIn(options)).toEqual([20, 25, 50, 100]);
    const textOf = (tokens: string): string =>
      options.find((el) => el.getAttribute('data-token') === tokens)?.textContent ?? '';
    expect(textOf('1000000')).toContain('optionDefault');
  });

  it('does not offer percent tiers above the ceiling main clamps explicit budgets to', async () => {
    installElectronApi(vi.fn(async () => boundsView({
      defaultWindow: 200_000,
      maxWindow: 200_000,
      modelLimit: 1_000_000,
      defaultEffectiveWindow: 1_000_000,
    })));

    renderChip({ providers: null });
    const options = await openTierCard();
    expect(tierTokens()).toEqual(['200000', '1000000']);
    expect(tierTokens()).not.toContain('250000');
    expect(tierTokens()).not.toContain('500000');
    expect(percentsIn(options)).toEqual([20, 100]);
    const defaultRow = options.find((el) => el.textContent?.includes('optionDefault'));
    expect(defaultRow?.getAttribute('data-token')).toBe('1000000');
  });

  it('shows absolute values only when the route has no known ceiling at all', async () => {
    installElectronApi(vi.fn(async () => boundsView({
      defaultWindow: 200_000,
      maxWindow: null,
      modelLimit: null,
      defaultEffectiveWindow: null,
      budget: 1_000_000,
      budgetCustomized: true,
    })));

    renderChip({ providers: null });
    const options = await openTierCard();
    expect(tierTokens()).toContain('1000000');
    for (const el of options) {
      expect(el.textContent).not.toContain('optionPercent');
    }
    expect(document.querySelector('[data-context-window-budget-chip]')?.textContent)
      .not.toContain('optionPercent');
  });

  it('gives the tier that came from a saved value its own percentage too', async () => {
    renderChip({ budget: 300_000 });
    const options = await openTierCard();
    const current = options.find((el) => el.getAttribute('data-token') === '300000');
    expect(current?.textContent).toContain('optionPercent#{"percent":30}');
    expect(current?.textContent).toContain('300K');
  });

  it('reports null when the model default tier is chosen again', async () => {
    renderChip({ budget: 300_000 });
    const options = await openTierCard();
    fireEvent.click(options.find((el) => el.getAttribute('data-token') === '1000000')!);
    await waitFor(() => {
      expect(mockUpdate).toHaveBeenCalledWith(SESSION_ID, { contextWindowBudget: null });
    });
  });

  it('does not re-submit the tier that is already saved', async () => {
    renderChip({ budget: 500_000 });
    const options = await openTierCard();
    fireEvent.click(options.find((el) => el.getAttribute('data-token') === '500000')!);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('warns when the chosen tier is below the current context usage', async () => {
    renderChip({ budget: 100_000, contextTokens: 400_000 });
    await openTierCard();
    expect(screen.getByText(/400K/)).toBeTruthy();
  });

  it('surfaces a save failure and keeps the previous selection', async () => {
    mockUpdate.mockRejectedValue(new Error('boom'));
    renderChip();
    const options = await openTierCard();
    fireEvent.click(options.find((el) => el.getAttribute('data-token') === '250000')!);
    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalled();
    });
    const chip = document.querySelector('[data-context-window-budget-chip]');
    expect(triggerLabel(chip)).toContain('1M');
  });

  it('keeps context details available without inventing tiers when the route window is unknown', async () => {
    mockGetModelsForVendor.mockReturnValue([]);
    renderChip({ providers: null, model: 'other-model', details: 'Context usage' });
    fireEvent.click(document.querySelector('[data-context-window-budget-chip]')!);
    expect(await screen.findByText('Context usage')).toBeTruthy();
    expect(screen.queryByRole('radiogroup')).toBeNull();
  });

  it('offers the route max tier so a session can raise the window again', async () => {
    const loweredRoute = {
      providers: [
        {
          id: 'xd',
          routing: { 'claude-code': {} },
          models: {
            'claude-code': [
              {
                id: 'grok-4.6',
                name: 'Grok 4.6',
                contextWindow: 200_000,
                contextWindowMax: 1_000_000,
                contextWindowVerified: true,
              },
            ],
          },
        },
      ],
    } as unknown as React.ComponentProps<typeof ContextWindowBudgetChip>['providers'];
    mockGetModelsForVendor.mockReturnValue([{ id: 'grok-4.6', contextWindow: 200_000 }]);
    renderChip({ providers: loweredRoute });
    const options = await openTierCard();
    expect(options.at(-1)?.getAttribute('data-token')).toBe('1000000');
    fireEvent.click(options.at(-1)!);
    await waitFor(() => {
      expect(mockUpdate).toHaveBeenCalledWith(SESSION_ID, { contextWindowBudget: 1_000_000 });
    });
  });

  it('keeps only the clamped default when a tight model-level limit is set', async () => {
    mockModelContextLimit.mockReturnValue({ limit: 100_000, isCustomized: true });
    renderChip();
    const options = await openTierCard();
    expect(options.map((el) => el.getAttribute('data-token'))).toEqual(['100000']);
  });

  it('omits the max tier when the route is ambiguous across providers', async () => {
    const ambiguousCatalog = {
      providers: [
        {
          id: 'xd',
          routing: { 'claude-code': {} },
          models: { 'claude-code': [{ id: 'grok-4.6', name: 'Grok', contextWindow: 300_000 }] },
        },
        {
          id: 'xai',
          routing: { 'claude-code': {} },
          models: { 'claude-code': [{ id: 'grok-4.6', name: 'Grok', contextWindow: 300_000 }] },
        },
      ],
    } as unknown as React.ComponentProps<typeof ContextWindowBudgetChip>['providers'];
    mockGetModelsForVendor.mockReturnValue([{ id: 'grok-4.6', contextWindow: 300_000 }]);
    renderChip({ providers: ambiguousCatalog, providerId: null });
    const options = await openTierCard();
    expect(options.map((el) => el.getAttribute('data-token'))).toEqual(['300000']);
  });

  it('takes the default from the route for Pi even though the flat table is the only fallback', () => {
    const piRoute = {
      providers: [
        {
          id: 'xd',
          routing: { pi: {} },
          models: { pi: [{ id: 'grok-4.6', name: 'Grok', contextWindow: 300_000 }] },
        },
      ],
    } as unknown as React.ComponentProps<typeof ContextWindowBudgetChip>['providers'];
    mockGetModelsForVendor.mockReturnValue([{ id: 'grok-4.6', contextWindow: 1_000_000 }]);
    renderChip({ agentKind: 'pi', providers: piRoute });
    const chip = document.querySelector('[data-context-window-budget-chip]');
    expect(triggerLabel(chip)).toContain('300K');
    expect(triggerLabel(chip)).not.toContain('1M');
  });

  it('takes the local ladder ceiling from main instead of the renderer-side route guess', async () => {
    const getBounds = vi.fn().mockResolvedValue({
      providerId: 'xd',
      defaultWindow: 200_000,
      maxWindow: 1_000_000,
      modelLimit: 100_000,
    });
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      deviceLink: { invoke: vi.fn().mockResolvedValue(null) },
      maker: { getSessionContextWindowBounds: getBounds },
    };
    const ambiguousCatalog = {
      providers: [
        {
          id: 'xd',
          routing: { 'claude-code': {} },
          models: { 'claude-code': [{ id: 'grok-4.6', name: 'Grok', contextWindow: 1_000_000 }] },
        },
        {
          id: 'xai',
          routing: { 'claude-code': {} },
          models: { 'claude-code': [{ id: 'grok-4.6', name: 'Grok', contextWindow: 1_000_000 }] },
        },
      ],
    } as unknown as React.ComponentProps<typeof ContextWindowBudgetChip>['providers'];
    mockGetModelsForVendor.mockReturnValue([{ id: 'grok-4.6', contextWindow: 1_000_000 }]);
    renderChip({ providerId: null, providers: ambiguousCatalog });
    await openTierCard();
    await waitFor(() => {
      expect(tierTokens()).toEqual(['100000']);
    });
    expect(getBounds).toHaveBeenCalledWith(SESSION_ID, {
      agent: 'claude-code', providerId: null, model: 'grok-4.6',
    });
  });

  it('normalizes a dirty saved budget instead of offering an unsavable tier', async () => {
    renderChip({ budget: 250_000.4 });
    const options = await openTierCard();
    const tokens = options.map((el) => el.getAttribute('data-token'));
    expect(tokens).toContain('250000');
    expect(tokens).not.toContain('250000.4');
  });

  it('falls back to tighten-only when the device answers a malformed bounds payload', async () => {
    const invoke = vi.fn().mockResolvedValue({ defaultWindow: '200000', maxWindow: -1 });
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      deviceLink: { invoke },
      maker: { getSessionContextWindowBounds: vi.fn().mockResolvedValue(null) },
    };
    mockGetModelsForVendor.mockReturnValue([{ id: 'grok-4.6', contextWindow: 200_000 }]);
    renderChip({ deviceId: 'device-1' });
    await waitFor(() => {
      expect(invoke).toHaveBeenCalled();
    });
    const options = await openTierCard();
    expect(options.at(-1)?.getAttribute('data-token')).toBe('200000');
    expect(screen.getByText('ccAgent.contextWindowBudget.remoteTightenOnly')).toBeTruthy();
  });

  it('offers the controlled device bounds when the device answers the read-only query', async () => {
    const invoke = vi.fn().mockResolvedValue({
      providerId: 'xd',
      defaultWindow: 200_000,
      maxWindow: 1_000_000,
      modelLimit: null,
    });
    (window as unknown as { electronAPI: { deviceLink: { invoke: unknown } } }).electronAPI = {
      deviceLink: { invoke },
    };
    const localCatalog = {
      providers: [
        {
          id: 'xd',
          routing: { 'claude-code': {} },
          models: {
            'claude-code': [
              { id: 'grok-4.6', name: 'Grok', contextWindow: 200_000, contextWindowMax: 1_000_000 },
            ],
          },
        },
      ],
    } as unknown as React.ComponentProps<typeof ContextWindowBudgetChip>['providers'];
    mockGetModelsForVendor.mockReturnValue([{ id: 'grok-4.6', contextWindow: 200_000 }]);
    renderChip({ deviceId: 'device-1', providers: localCatalog });
    await openTierCard();
    await waitFor(() => {
      expect(tierTokens().at(-1)).toBe('1000000');
    });
    expect(invoke).toHaveBeenCalledWith('device-1', 'maker:get-context-window-bounds', [
      SESSION_ID,
      { agent: 'claude-code', providerId: 'xd', model: 'grok-4.6' },
    ]);
    expect(screen.queryByText('ccAgent.contextWindowBudget.remoteTightenOnly')).toBeNull();
  });

  it('stays tighten-only on a remote task instead of trusting the local catalog', async () => {
    const localCatalog = {
      providers: [
        {
          id: 'xd',
          routing: { 'claude-code': {} },
          models: {
            'claude-code': [
              { id: 'grok-4.6', name: 'Grok', contextWindow: 200_000, contextWindowMax: 1_000_000 },
            ],
          },
        },
      ],
    } as unknown as React.ComponentProps<typeof ContextWindowBudgetChip>['providers'];
    mockGetModelsForVendor.mockReturnValue([{ id: 'grok-4.6', contextWindow: 200_000 }]);
    renderChip({ deviceId: 'device-1', providers: localCatalog });
    const options = await openTierCard();
    expect(options.at(-1)?.getAttribute('data-token')).toBe('200000');
    expect(mockModelContextLimitTarget).not.toHaveBeenCalledWith(expect.anything());
    expect(screen.getByText('ccAgent.contextWindowBudget.remoteTightenOnly')).toBeTruthy();
  });

  it('resolves the route provider so the model-level limit still applies without providerId', async () => {
    mockModelContextLimit.mockReturnValue({ limit: 100_000, isCustomized: true });
    const ambiguousFreeCatalog = {
      providers: [
        {
          id: 'xd',
          routing: { 'claude-code': {} },
          models: { 'claude-code': [{ id: 'grok-4.6', name: 'Grok', contextWindow: 1_000_000 }] },
        },
      ],
    } as unknown as React.ComponentProps<typeof ContextWindowBudgetChip>['providers'];
    renderChip({ providerId: null, providers: ambiguousFreeCatalog });
    expect(mockModelContextLimitTarget).toHaveBeenCalledWith({
      agent: 'claude-code',
      providerId: 'xd',
      modelId: 'grok-4.6',
    });
    const options = await openTierCard();
    expect(options.map((el) => el.getAttribute('data-token'))).toEqual(['100000']);
  });

  it('shows the price band each tier lands in', async () => {
    mockGatewayPricing.mockReturnValue(tieredPricingCatalog);
    renderChip();
    const options = await openTierCard();
    const cheap = options.find((el) => el.getAttribute('data-token') === '250000');
    const boundary = options.find((el) => el.getAttribute('data-token') === '1000000');
    expect(cheap?.textContent).toMatch(/\$0\.4/);
    expect(boundary?.textContent).toMatch(/\$1\.2/);
  });

  it('ships a remote (device-link) change through the tunnel command, not the local DB', async () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    (window as unknown as { electronAPI: { deviceLink: { invoke: typeof invoke } } }).electronAPI = {
      deviceLink: { invoke },
    };
    renderChip({ deviceId: 'device-a' });
    const options = await openTierCard();
    fireEvent.click(options.find((el) => el.getAttribute('data-token') === '500000')!);
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('device-a', 'maker:set-context-window-budget', [
        SESSION_ID,
        500_000,
      ]);
    });
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('tells the user when the controlled device is too old for the tunnel command', async () => {
    const invoke = vi.fn().mockRejectedValue(
      Object.assign(new Error('channel not allowed'), {
        code: 'DEVICE_LINK_CHANNEL_NOT_ALLOWED',
      }),
    );
    (window as unknown as { electronAPI: { deviceLink: { invoke: typeof invoke } } }).electronAPI = {
      deviceLink: { invoke },
    };
    renderChip({ deviceId: 'device-a' });
    const options = await openTierCard();
    fireEvent.click(options.find((el) => el.getAttribute('data-token') === '250000')!);
    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith(
        expect.stringContaining('remoteUnsupported'),
      );
    });
  });

  it('answers bounds for the route being displayed, not the lagging session row', async () => {
    const getBounds = vi.fn(async (_sessionId: string, route?: { model?: string }) =>
      route?.model === 'deepseek/deepseek-v4.1-flash'
        ? { providerId: 'commandcode', defaultWindow: 1_000_000, maxWindow: 1_000_000, modelLimit: null }
        : { providerId: 'commandcode', defaultWindow: 262_144, maxWindow: 262_144, modelLimit: null });
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      deviceLink: { invoke: vi.fn().mockResolvedValue(null) },
      maker: { getSessionContextWindowBounds: getBounds },
    };
    mockGetModelsForVendor.mockReturnValue([]);
    const view = renderChip({ model: 'Qwen/Qwen3.8-27B', providerId: 'commandcode', providers: null });
    const chip = () => document.querySelector('[data-context-window-budget-chip]');
    await waitFor(() => {
      expect(triggerLabel(chip())).toContain('262.1K');
    });

    view.rerender(
      <ContextWindowBudgetChip children={<span>12%</span>}
        sessionId={SESSION_ID}
        contextTokens={0}
        model="deepseek/deepseek-v4.1-flash"
        providerId="commandcode"
        agentKind="pi"
        providers={null}
      />,
    );
    await waitFor(() => {
      expect(triggerLabel(chip())).toContain('1M');
    });
    await openTierCard();
    await waitFor(() => {
      expect(tierTokens()).toEqual(['250000', '500000', '1000000']);
    });
    expect(getBounds).toHaveBeenLastCalledWith(SESSION_ID, {
      agent: 'pi', providerId: 'commandcode', model: 'deepseek/deepseek-v4.1-flash',
    });
  });

  it('gives the radio group a single tab stop, starting on the checked tier', async () => {
    renderChip({ budget: 500_000 });
    const options = await openTierCard();
    const stops = options.filter((row) => row.getAttribute('tabindex') === '0');
    expect(stops).toHaveLength(1);
    expect(stops[0]?.getAttribute('data-token')).toBe('500000');
  });

  it('moves focus with arrow keys without committing a new tier', async () => {
    renderChip();
    const options = await openTierCard();
    const [first, second] = options;
    first.focus();
    fireEvent.keyDown(first, { key: 'ArrowDown' });
    await waitFor(() => { expect(document.activeElement).toBe(second); });
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(second.getAttribute('tabindex')).toBe('0');
    expect(first.getAttribute('tabindex')).toBe('-1');
  });

  it('wraps around at both ends and honours Home / End', async () => {
    renderChip();
    const options = await openTierCard();
    const first = options[0];
    const last = options[options.length - 1];
    last.focus();
    fireEvent.keyDown(last, { key: 'ArrowDown' });
    await waitFor(() => { expect(document.activeElement).toBe(first); });
    fireEvent.keyDown(first, { key: 'ArrowUp' });
    await waitFor(() => { expect(document.activeElement).toBe(last); });
    fireEvent.keyDown(last, { key: 'Home' });
    await waitFor(() => { expect(document.activeElement).toBe(first); });
    fireEvent.keyDown(first, { key: 'End' });
    await waitFor(() => { expect(document.activeElement).toBe(last); });
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('still commits with click / Enter on a focused row', async () => {
    renderChip();
    const options = await openTierCard();
    const target = options[options.length - 2];
    fireEvent.click(target);
    await waitFor(() => { expect(mockUpdate).toHaveBeenCalledTimes(1); });
  });

  it('rekeys the bounds cache when only the provider changes', async () => {
    const getBounds = vi.fn(async (_sessionId: string, route?: { providerId?: string | null }) =>
      route?.providerId === 'xd'
        ? { providerId: 'xd', defaultWindow: 1_000_000, maxWindow: 1_000_000, modelLimit: null }
        : { providerId: 'cpa', defaultWindow: 200_000, maxWindow: 200_000, modelLimit: null });
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      deviceLink: { invoke: vi.fn().mockResolvedValue(null) },
      maker: { getSessionContextWindowBounds: getBounds },
    };
    mockGetModelsForVendor.mockReturnValue([]);
    const view = renderChip({ providers: null });
    await waitFor(() => {
      expect(triggerLabel(document.querySelector('[data-context-window-budget-chip]'))).toContain('1M');
    });

    view.rerender(
      <ContextWindowBudgetChip children={<span>12%</span>}
        sessionId={SESSION_ID}
        contextTokens={0}
        model="grok-4.6"
        providerId="cpa"
        agentKind="cc"
        providers={null}
      />,
    );
    await waitFor(() => {
      expect(triggerLabel(document.querySelector('[data-context-window-budget-chip]')))
        .toContain('200K');
    });
  });
});


describe('ContextWindowBudgetChip — Greptile 2026-10-17 三条 P2', () => {
  afterEach(() => {
    cleanup();
    __clearAllBoundsCachesForTest();
  });

  it('reopening the menu after the cache expires pulls fresh values (hover path)', async () => {
    let answer = boundsView({ budget: null, defaultEffectiveWindow: 1_000_000 });
    installElectronApi(vi.fn(async () => { const v = answer; return v; }));
    renderChip({ providers: null });
    const trigger = document.querySelector('[data-context-window-budget-chip]')!;
    fireEvent.pointerEnter(trigger);
    await waitFor(() => {
      expect(checkedOf(document, '1000000')).toBe(true);
    });
    fireEvent.pointerLeave(trigger);
    await waitFor(() => {
      expect(screen.queryAllByRole('radio').length).toBe(0);
    });
    __expireAllBoundsCachesForTest();
    answer = boundsView({ budget: 500_000, budgetCustomized: true, defaultEffectiveWindow: 1_000_000 });
    fireEvent.pointerEnter(trigger);
    await waitFor(() => {
      expect(checkedOf(document, '500000')).toBe(true);
    });
    expect(checkedOf(document, '1000000')).toBe(false);
  });

  it('a cancelled bounds query never writes the shared cache', async () => {
    let releaseOld: ((v: unknown) => void) | null = null;
    const oldPending = new Promise<unknown>((resolve) => { releaseOld = resolve; });
    installElectronApi(vi.fn()
      .mockImplementationOnce(() => oldPending)
      .mockResolvedValue(boundsView({ budget: 500_000, budgetCustomized: true })));
    const a = render(<ContextWindowBudgetChip children={<span>12%</span>} sessionId={SESSION_ID} contextTokens={0}
      model="grok-4.6" providerId="xd" agentKind="cc" providers={null} />);
    const shellB = render(<ContextWindowBudgetChip children={<span>12%</span>} sessionId={SESSION_ID} contextTokens={0}
      model="grok-4.6" providerId="xd" agentKind="cc" providers={null} />);
    const triggerB = shellB.container.querySelector('[data-context-window-budget-chip]')!;
    fireEvent.click(triggerB);
    expandWindowOptions();
    await waitFor(() => {
      const popoverB = document.getElementById(triggerB.getAttribute('aria-controls')!);
      const tokens = [...(popoverB?.querySelectorAll('[role=radio]') ?? [])]
        .map((el) => el.getAttribute('data-token'));
      expect(tokens).toContain('500000');
    });
    a.unmount();
    releaseOld!(boundsView({ budget: null }));
    await act(async () => { await Promise.resolve(); });
    const shellC = render(<ContextWindowBudgetChip children={<span>12%</span>} sessionId={SESSION_ID} contextTokens={0}
      model="grok-4.6" providerId="xd" agentKind="cc" providers={null} />);
    const triggerC = shellC.container.querySelector('[data-context-window-budget-chip]')!;
    fireEvent.click(triggerC);
    expandWindowOptions();
    await waitFor(() => {
      const popoverC = document.getElementById(triggerC.getAttribute('aria-controls')!);
      expect(popoverC).not.toBeNull();
      expect(checkedOf(popoverC!, '500000')).toBe(true);
    });
    const popoverC = document.getElementById(triggerC.getAttribute('aria-controls')!)!;
    expect(checkedOf(popoverC, '1000000')).not.toBe(true);
  });

  it('a budget commit in one instance syncs the other instance for the same session', async () => {
    let answer = boundsView({ budget: null, defaultEffectiveWindow: 1_000_000 });
    installElectronApi(vi.fn(async () => { const v = answer; return v; }));
    const shellA = render(<ContextWindowBudgetChip children={<span>12%</span>} sessionId={SESSION_ID} contextTokens={0}
      model="grok-4.6" providerId="xd" agentKind="cc" providers={null} />);
    const shellB = render(<ContextWindowBudgetChip children={<span>12%</span>} sessionId={SESSION_ID} contextTokens={0}
      model="grok-4.6" providerId="xd" agentKind="cc" providers={null} />);

    const triggerA = shellA.container.querySelector('[data-context-window-budget-chip]')!;
    fireEvent.click(triggerA);
    expandWindowOptions();
    await waitFor(() => {
      const popoverA = document.getElementById(triggerA.getAttribute('aria-controls')!);
      expect(popoverA?.querySelectorAll('[role=radio]').length ?? 0).toBeGreaterThan(0);
    });

    answer = boundsView({ budget: 500_000, budgetCustomized: true, defaultEffectiveWindow: 1_000_000 });
    const popoverA = document.getElementById(triggerA.getAttribute('aria-controls')!)!;
    const fiveHundred = popoverA.querySelector('[role="radio"][data-token="500000"]');
    expect(fiveHundred).not.toBeNull();
    fireEvent.click(fiveHundred!);
    await waitFor(() => {
      expect(mockUpdate).toHaveBeenCalledWith(SESSION_ID, { contextWindowBudget: 500_000 });
    });

    const triggerB = shellB.container.querySelector('[data-context-window-budget-chip]')!;
    fireEvent.click(triggerB);
    expandWindowOptions();
    await waitFor(() => {
      const popoverB = document.getElementById(triggerB.getAttribute('aria-controls')!);
      expect(popoverB).not.toBeNull();
      expect(checkedOf(popoverB!, '500000')).toBe(true);
    });
    const popoverB = document.getElementById(triggerB.getAttribute('aria-controls')!)!;
    expect(checkedOf(popoverB, '1000000')).not.toBe(true);
  });

  it('does not steal focus back to the superseded trigger when another status card takes over', async () => {
    installElectronApi(vi.fn(async () => boundsView({ budget: null, defaultEffectiveWindow: 1_000_000 })));
    const shellA = render(<ContextWindowBudgetChip children={<span>12%</span>} sessionId={SESSION_ID} contextTokens={0}
      model="grok-4.6" providerId="xd" agentKind="cc" providers={null} />);
    const shellB = render(<ContextWindowBudgetChip children={<span>12%</span>} sessionId={SESSION_ID} contextTokens={0}
      model="grok-4.6" providerId="xd" agentKind="cc" providers={null} />);

    const triggerA = shellA.container.querySelector('[data-context-window-budget-chip]') as HTMLElement;
    const triggerB = shellB.container.querySelector('[data-context-window-budget-chip]') as HTMLElement;

    fireEvent.click(triggerA);
    await waitFor(() => {
      expect(document.getElementById(triggerA.getAttribute('aria-controls')!)).not.toBeNull();
    });

    vi.useFakeTimers();
    try {
      await act(async () => {
        fireEvent.click(triggerB);
      });
      expect(document.getElementById(triggerA.getAttribute('aria-controls')!)).toBeNull();
      expect(document.getElementById(triggerB.getAttribute('aria-controls')!)).not.toBeNull();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(20);
      });
      expect(document.activeElement).not.toBe(triggerA);
      expect(document.getElementById(triggerB.getAttribute('aria-controls')!)).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});


describe('isBoundsCacheEntryStale（重开菜单刷新判定的纯函数）', () => {
  it('无条目 = 过期（必须拉新）', () => {
    expect(isBoundsCacheEntryStale(undefined, 1_000)).toBe(true);
    expect(isBoundsCacheEntryStale(null, 1_000)).toBe(true);
  });
  it('TTL 内新鲜、超过 TTL 过期（边界含等号取保守：满 60s 即过期）', () => {
    const entry = { fetchedAt: 10_000 };
    expect(isBoundsCacheEntryStale(entry, 10_000 + 59_999)).toBe(false);
    expect(isBoundsCacheEntryStale(entry, 10_000 + 60_000)).toBe(true);
    expect(isBoundsCacheEntryStale(entry, 10_000 + 61_000)).toBe(true);
  });
});


describe('ContextWindowBudgetChip — Greptile 2026-10-24 三条 P2', () => {
  afterEach(() => {
    cleanup();
    __clearAllBoundsCachesForTest();
  });

  it('re-checks the authoritative budget before skipping a no-op commit (stale cache from another window)', async () => {
    installElectronApi(vi.fn()
      .mockResolvedValueOnce(boundsView({ budget: null, defaultEffectiveWindow: 1_000_000 }))
      .mockResolvedValue(boundsView({ budget: 500_000, budgetCustomized: true, defaultEffectiveWindow: 1_000_000 })));
    renderChip({ providers: null });
    const options = await openTierCard();
    const defaultRow = options.find((el) => el.getAttribute('data-token') === '1000000')!;
    fireEvent.click(defaultRow);
    await waitFor(() => {
      expect(mockUpdate).toHaveBeenCalledWith(SESSION_ID, { contextWindowBudget: null });
    });
    expect(mockToastError).not.toHaveBeenCalled();
  });

  it('re-queries the authoritative bounds when the provider catalog changes', async () => {
    let answer: ReturnType<typeof boundsView> = boundsView({ defaultEffectiveWindow: 1_000_000, maxEffectiveWindow: 1_000_000 });
    let fireProvidersChanged: (() => void) | null = null;
    const getBounds = vi.fn(async () => answer);
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      deviceLink: { invoke: vi.fn().mockResolvedValue(null) },
      maker: {
        getSessionContextWindowBounds: getBounds,
        onProvidersChanged: (cb: () => void) => {
          fireProvidersChanged = cb;
          return () => { fireProvidersChanged = null; };
        },
      },
    };
    renderChip({ providers: null });
    const trigger = document.querySelector('[data-context-window-budget-chip]')!;
    fireEvent.pointerEnter(trigger);
    await waitFor(() => {
      expect(tierTokens()).toEqual(['250000', '500000', '1000000']);
    });
    answer = boundsView({ defaultEffectiveWindow: 200_000, maxEffectiveWindow: 200_000 });
    act(() => { fireProvidersChanged?.(); });
    await waitFor(() => {
      expect(tierTokens()).toEqual(['200000']);
    });
    expect(getBounds.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('hides the price band on remote tasks instead of showing local prices', async () => {
    mockGatewayPricing.mockReturnValue(tieredPricingCatalog);
    renderChip({ deviceId: 'device-a' });
    const options = await openTierCard();
    expect(options.length).toBeGreaterThan(0);
    expect(options.every((el) => !/\$\d/.test(el.textContent ?? ''))).toBe(true);

    cleanup();
    renderChip();
    const localOptions = await openTierCard();
    expect(localOptions.some((el) => /\$\d/.test(el.textContent ?? ''))).toBe(true);
  });

  it('does not lock a new task when the previous device reports the channel too late', async () => {
    let rejectSave: ((error: unknown) => void) | null = null;
    const invoke = vi.fn((_deviceId: string, channel: string) => {
      if (channel === 'maker:get-context-window-bounds') {
        return Promise.resolve(boundsView({
          budget: 150_000, budgetCustomized: true,
          defaultEffectiveWindow: 200_000, maxEffectiveWindow: 200_000,
        }));
      }
      return new Promise((_resolve, reject) => {
        rejectSave = reject;
      });
    });
    (window as unknown as { electronAPI: { deviceLink: { invoke: typeof invoke } } }).electronAPI = {
      deviceLink: { invoke },
    };
    const view = renderChip({ deviceId: 'device-a' });
    const options = await openTierCard();
    fireEvent.click(options.find((el) => el.getAttribute('data-token') === '200000')!);
    await waitFor(() => {
      expect(rejectSave).not.toBeNull();
    });

    view.rerender(
      <ContextWindowBudgetChip children={<span>12%</span>}
        sessionId={SESSION_ID}
        contextTokens={0}
        model="grok-4.6"
        providerId="xd"
        agentKind="cc"
        providers={routeCatalog}
      />,
    );
    await act(async () => {
      rejectSave!(Object.assign(new Error('channel not allowed'), {
        code: 'DEVICE_LINK_CHANNEL_NOT_ALLOWED',
      }));
    });

    expect(screen.queryByText('ccAgent.contextWindowBudget.remoteUnsupported')).toBeNull();
    expect(screen.queryAllByRole('radio').every((row) => !(row as HTMLButtonElement).disabled)).toBe(true);
  });

  it('locks the card read-only after the device rejects the budget channel', async () => {
    const invoke = vi.fn((deviceId: string, channel: string) =>
      channel === 'maker:get-context-window-bounds'
        ? Promise.resolve(boundsView({
          budget: 150_000, budgetCustomized: true,
          defaultEffectiveWindow: 200_000, maxEffectiveWindow: 200_000,
        }))
        : Promise.reject(Object.assign(new Error('channel not allowed'), {
          code: 'DEVICE_LINK_CHANNEL_NOT_ALLOWED',
        })));
    (window as unknown as { electronAPI: { deviceLink: { invoke: typeof invoke } } }).electronAPI = {
      deviceLink: { invoke },
    };
    renderChip({ deviceId: 'device-a', providers: null });
    const options = await openTierCard();
    expect(options.length).toBeGreaterThan(0);
    fireEvent.click(options.find((el) => el.getAttribute('data-token') === '200000')!);
    await waitFor(() => {
      expect(screen.getByText('ccAgent.contextWindowBudget.remoteUnsupported')).toBeTruthy();
    });
    await waitFor(() => {
      expect(screen.queryAllByRole('radio').every((row) => (row as HTMLButtonElement).disabled)).toBe(true);
    });
  });

  it('offers 400K default, 700K midpoint, and 1M tiers for Claude 1M models and lets users raise or restore default', async () => {
    const claudeCatalog = {
      providers: [
        {
          id: 'anthropic',
          routing: { 'claude-code': {} },
          models: {
            'claude-code': [
              {
                id: 'claude-opus-5-5',
                contextWindow: 400_000,
                contextWindowMax: 1_000_000,
                contextWindowVerified: true,
              },
            ],
          },
        },
      ],
    } as unknown as React.ComponentProps<typeof ContextWindowBudgetChip>['providers'];

    renderChip({
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      agentKind: 'cc',
      providers: claudeCatalog,
    });
    const options = await openTierCard();
    expect(options.map((el) => el.getAttribute('data-token'))).toEqual([
      '400000',
      '700000',
      '1000000',
    ]);
    const defaultRow = options.find((el) => el.getAttribute('data-token') === '400000')!;
    const midpointRow = options.find((el) => el.getAttribute('data-token') === '700000')!;
    expect(defaultRow.textContent).toContain('"percent":40');
    expect(defaultRow.textContent).toContain('400K');
    expect(defaultRow.textContent).toContain('optionDefault');
    expect(midpointRow.textContent).toContain('"percent":70');
    expect(midpointRow.textContent).toContain('700K');
    expect(defaultRow.getAttribute('aria-checked')).toBe('true');

    fireEvent.click(options.find((el) => el.getAttribute('data-token') === '1000000')!);
    await waitFor(() => {
      expect(mockUpdate).toHaveBeenCalledWith(SESSION_ID, { contextWindowBudget: 1_000_000 });
    });

    fireEvent.click(defaultRow);
    await waitFor(() => {
      expect(mockUpdate).toHaveBeenLastCalledWith(SESSION_ID, { contextWindowBudget: null });
    });
  });
});
