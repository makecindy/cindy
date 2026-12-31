// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, within, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ProviderView } from '@cindy/model-providers';
import { beginProvidersRefresh, commitProvidersSnapshot, invalidateProvidersSnapshot } from '@/lib/providersSnapshotStore';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { evictDeviceProviders } from '@/hooks/useDeviceProviders';
import { OpenAIMark } from '@/components/icons/OpenAIMark';
import type { WorkerInfo } from '../hooks/useWorkers';
import { RolePillDropdown, WorkerListToolbar } from '../RolePillDropdown';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (key: string) => {
      if (key === 'orca.createWorker.templates.developer.name') return '开发';
      if (key === 'effortLevels.high') return '高';
      return key === 'effortLevels.xhigh' ? 'Extra high' : key;
    },
  }),
}));

vi.mock('@/hooks/useAppShortcut', () => ({
  useAppShortcutDisplay: () => '',
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(async () => false) }),
}));

function worker(overrides: Partial<WorkerInfo> = {}): WorkerInfo {
  return {
    workerId: 'worker-a',
    sessionId: 'session-a',
    role: 'developer',
    agent: 'codex',
    model: 'gpt-5.6-sol',
    effort: 'xhigh',
    label: null,
    status: 'idle',
    focused: true,
    idleSince: null,
    ...overrides,
  };
}

describe('RolePillDropdown worker effort label', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    invalidateProvidersSnapshot();
    evictDeviceProviders('mac-mini');
    vi.unstubAllGlobals();
  });

  it.each(
    (['detail card', 'tabs menu', 'dropdown list'] as const).flatMap((surface) =>
      (['local', 'remote', 'offline remote'] as const).map((kind) => ({ surface, kind })),
    ),
  )('shows the right metadata for a $kind worker in the $surface', async ({ surface, kind }) => {
    const current = worker({
      executionDevice: kind === 'local' ? undefined : {
        deviceId: 'mac-mini',
        remoteSessionId: 'remote-a',
        deviceName: 'Mac mini',
        reachable: kind !== 'offline remote',
        workingDir: null,
      },
    });
    const props = {
      worker: current,
      workers: [current],
      selectedWorkerId: current.workerId,
      activeWorkerCount: 1,
      onSwitchFocus: vi.fn(),
      onArchiveWorker: vi.fn(),
    };
    render(
      surface === 'dropdown list'
        ? createElement(RolePillDropdown, props)
        : createElement(WorkerListToolbar, {
            ...props,
            softLimit: 5,
            hardLimit: 8,
            onOpenCreate: vi.fn(),
          }),
    );

    if (surface === 'tabs menu') {
      fireEvent.click(screen.getByRole('button', { name: 'orca.rolePill.layoutMenuLabel' }));
    } else if (surface === 'detail card') {
      vi.useFakeTimers();
      try {
        const hover = Object.assign(new MouseEvent('pointerover', { bubbles: true }), { pointerType: 'mouse' });
        fireEvent(screen.getByRole('button', { name: '开发' }), hover);
        act(() => vi.advanceTimersByTime(250));
      } finally {
        vi.useRealTimers();
      }
    } else {
      fireEvent.click(screen.getByRole('button', { name: '开发' }));
    }

    const entry = surface === 'detail card'
      ? await screen.findByRole('dialog', { name: '开发' })
      : screen.getByRole('button', { name: /^开发\s*(?:Mac mini|GPT-5\.6-Sol)/ });
    const rendered = within(entry);
    if (kind === 'local') {
      expect(rendered.queryByText('Mac mini')).toBeNull();
    } else {
      expect(rendered.getByText('Mac mini')).toBeTruthy();
    }
    if (kind === 'offline remote') {
      expect(rendered.getByText('orca.rolePill.deviceUnreachable')).toBeTruthy();
      expect(entry.textContent).not.toMatch(/GPT-5\.6-Sol|Extra high/);
    } else {
      if (surface === 'detail card') {
        expect(entry.textContent?.replace(/\s+/g, ' ')).toContain('GPT-5.6-Sol · Extra high');
        expect(rendered.getByText('Codex')).toBeTruthy();
      } else {
        expect(entry.textContent?.replace(/\s+/g, ' ')).toContain('GPT-5.6-Sol Extra high');
        expect(rendered.getByRole('img', { name: 'Codex' })).toBeTruthy();
      }
      expect(rendered.queryByText('orca.rolePill.deviceUnreachable')).toBeNull();
    }
    expect(rendered.queryByLabelText(/^effort /)).toBeNull();
  });

  it.each(['managed', 'remote', 'ordinary', 'known-source-no-catalog', 'unknown'] as const)('uses the %s model source identity', async mode => {
    const owner = getDataOwnerGeneration();
    const providers = [{ id: 'source', name: 'Source', logoKind: 'anthropic', source: 'builtin', connected: true,
      agents: ['codex'], auth: { method: 'oauth' }, routing: { codex: {} }, models: {
        codex: [{ id: 'gpt-5.6-sol', name: 'GPT', icon: 'openai', contextWindow: 272000, efforts: [], defaultEffort: null }],
      } }] as unknown as ProviderView[];
    commitProvidersSnapshot(beginProvidersRefresh(), {
      dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation, providerOrder: ['source'], providers,
    });
    vi.stubGlobal('electronAPI', { deviceLink: { invoke: vi.fn(async () => ({ providers })) } });
    renderDropdown(worker({
      providerId: mode === 'unknown' ? undefined : mode === 'known-source-no-catalog' ? 'openai' : 'source',
      agentDeviceId: mode === 'managed' || mode === 'remote' ? 'mac-mini' : undefined,
      modelGroupRouteName: mode === 'managed' ? 'QA route' : undefined,
    }));
    const modelName = 'GPT';
    const row = await screen.findByRole('button', { name: new RegExp(`^开发\\s*${modelName}`) });
    expect(within(row).getByText(modelName, { selector: '[data-worker-model-name]' })).toBeTruthy();
    const source = row.querySelector('[data-worker-source-mark]')!;
    const triggerSource = screen.getByRole('button', { name: '开发' }).querySelector('[data-worker-source-mark]')!;
    const reference = render(createElement(OpenAIMark, { size: 13 }));
    const expectedPath = reference.container.querySelector('svg path')?.getAttribute('d');
    await waitFor(() => {
      expect(source.querySelector('[data-route-source-mark]') !== null).toBe(mode === 'managed');
      expect(source.querySelector('[data-remote-source-mark]') !== null).toBe(mode === 'remote');
      const actualPath = source.querySelector('svg path')?.getAttribute('d');
      expect(actualPath === expectedPath).toBe(mode !== 'unknown');
      expect(Number(triggerSource.querySelector('svg')?.getAttribute('width'))).toBeCloseTo(12.3);
      expect(Number(source.querySelector('svg')?.getAttribute('width'))).toBe(13);
      if (mode === 'managed') {
        expect(Number(triggerSource.querySelector('[data-route-source-mark] > svg:last-child')?.getAttribute('width'))).toBe(8);
        expect(Number(source.querySelector('[data-route-source-mark] > svg:last-child')?.getAttribute('width'))).toBe(9);
      } else if (mode === 'remote') {
        expect(Number(triggerSource.querySelector('[data-remote-source-mark] > svg:last-child')?.getAttribute('width'))).toBeCloseTo(15.744);
        expect(Number(source.querySelector('[data-remote-source-mark] > svg:last-child')?.getAttribute('width'))).toBeCloseTo(16.64);
      }
    });
  });

  it.each([
    { kind: 'merged route', model: 'byok-openai-codex/gpt-6.2-sol', route: 'OpenAI', name: 'GPT-6.2 Sol' },
    { kind: 'custom route', model: 'gpt-6.2-sol', route: '专家', name: 'GPT-6.2 Sol' },
    { kind: 'direct model', model: 'gpt-6.2-sol', route: undefined, name: 'GPT-6.2 Sol' },
    { kind: 'uncatalogued model', model: 'custom-provider/review-v2', route: '专家', name: 'custom-provider/review-v2' },
    { kind: 'unresolved route', model: undefined, route: '专家', name: '专家' },
  ])('shows the model and source in the dropdown and tooltip for a $kind', async ({ model, route, name }) => {
    const current = worker({ model, modelGroupRouteName: route, effort: 'high' });
    const menu = renderDropdown(current);
    const row = screen.getAllByRole('button').find(button => button.querySelector('[data-worker-model-name]'))!;
    expect(within(row).getByText(name, { selector: '[data-worker-model-name]' })).toBeTruthy();
    expect(within(row).getByText('高')).toBeTruthy();
    expect(Boolean(row.querySelector('[data-route-source-mark]'))).toBe(Boolean(route));
    if (route && route !== name) expect(within(row).queryByText(route)).toBeNull();
    menu.unmount();

    render(createElement(WorkerListToolbar, {
      worker: current, workers: [current], selectedWorkerId: current.workerId, activeWorkerCount: 1,
      softLimit: 5, hardLimit: 8, onSwitchFocus: vi.fn(), onArchiveWorker: vi.fn(), onOpenCreate: vi.fn(),
    }));
    const tab = screen.getByRole('button', { name: '开发' });
    expect(Boolean(tab.querySelector('[data-route-source-mark]'))).toBe(Boolean(route));
    vi.useFakeTimers();
    try {
      fireEvent(tab, Object.assign(new MouseEvent('pointerover', { bubbles: true }), { pointerType: 'mouse' }));
      act(() => vi.advanceTimersByTime(250));
    } finally {
      vi.useRealTimers();
    }
    const detail = await screen.findByRole('dialog', { name: '开发' });
    expect(detail.textContent?.replace(/\s+/g, ' ')).toContain(`${name} · 高`);
    if (route && route !== name) expect(within(detail).queryByText(route)).toBeNull();
  });

  it('preserves a custom provider name for a known model in the sidebar', async () => {
    const owner = getDataOwnerGeneration();
    const providerId = 'custom-astra';
    const modelId = 'gpt-6.3-astra';
    const customName = 'Astra Review Gateway';
    const providers = [{
      id: providerId, name: 'Review Gateway', source: 'user', connected: true,
      agents: ['codex'], auth: { method: 'none' }, routing: { codex: {} },
      models: { codex: [{ id: modelId, name: customName, contextWindow: 272000, efforts: [], defaultEffort: null }] },
    }] as unknown as ProviderView[];
    commitProvidersSnapshot(beginProvidersRefresh(), {
      dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation, providerOrder: [providerId], providers,
    });
    renderDropdown(worker({ model: modelId, providerId }));
    const row = await screen.findByRole('button', { name: /^开发\s*Astra Review Gateway\s*Codex\s*Extra high$/ });
    expect(within(row).getByText(customName, { selector: '[data-worker-model-name]' })).toBeTruthy();
  });

  it.each([null, 'unknown'])('shows the model without a fallback effort for %s', (effort) => {
    const current = worker({ effort });
    renderDropdown(current);
    const row = screen.getByRole('button', { name: /^开发\s*GPT-5\.6-Sol\s*Codex$/ });
    expect(within(row).getByText('GPT-5.6-Sol')).toBeTruthy();
    expect(within(row).queryByLabelText(/^effort /)).toBeNull();
  });

  it('keeps the full model and effort available to assistive technology in the list', () => {
    renderDropdown(worker({ model: 'custom-provider/an-unreasonably-long-model-identifier-that-would-overflow' }));
    expect(screen.getByRole('button', {
      name: /^开发\s*custom-provider\/an-unreasonably-long-model-identifier-that-would-overflow\s*Codex\s*Extra high$/,
    })).toBeTruthy();
  });
});

function renderDropdown(current: WorkerInfo) {
  const menu = render(createElement(RolePillDropdown, {
    worker: current,
    workers: [current],
    selectedWorkerId: null,
    activeWorkerCount: 1,
    onSwitchFocus: vi.fn(),
    onArchiveWorker: vi.fn(),
  }));
  fireEvent.click(screen.getByRole('button', { name: '开发' }));
  return menu;
}
