// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProviderView, UnifiedModelEntry } from '@cindy/model-providers';

vi.mock('@/hooks/useCodexRateLimits', () => ({ useCodexRateLimits: vi.fn() }));
vi.mock('@/hooks/useClaudeSubscriptionUsage', () => ({ useClaudeSubscriptionUsage: vi.fn() }));
vi.mock('@/hooks/useXaiSubscriptionUsage', () => ({ useXaiSubscriptionUsage: vi.fn() }));
vi.mock('@/hooks/useRemoteDeviceUsage', () => ({
  useRemoteCodexAccountUsage: vi.fn(),
  useRemoteXaiSubscriptionUsage: vi.fn(),
}));
vi.mock('@/hooks/useRemoteClaudeSubscriptionUsage', () => ({
  useRemoteClaudeSubscriptionUsage: vi.fn(),
}));
vi.mock('@/contexts/AuthContext', () => ({ useOptionalAuthUser: () => null, useOptionalAuthDeviceId: () => null }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

import { UnifiedModelRail } from '@/components/new-chat/UnifiedModelRail';
import { OWN_ROUTES_PROVIDER_ID } from '../../shared/auxiliaryModelSettings';
import {
  buildUnifiedListSections,
  railItemKey,
  railProviderFilterId,
  remoteAgentProviders,
  type UnifiedRailItem,
} from '@/components/new-chat/unifiedModelSelection';

const provider = (id: string, name = id): ProviderView => ({
  id,
  name,
  source: 'builtin',
  auth: { method: 'oauth' },
  access: { kind: 'subscription', product: 'test' },
  connected: true,
  agents: [],
  routing: {},
  models: {},
});

function entryOf(providerId: string, modelId: string): UnifiedModelEntry {
  return {
    providerId,
    modelId,
    displayName: modelId,
    candidates: ['claude-code'],
    recommended: 'claude-code',
    nativeAgent: 'claude-code',
    capabilities: {
      'claude-code': {
        agent: 'claude-code',
        wireModelId: modelId,
        efforts: ['high'],
        defaultEffort: 'high',
        defaultEffortSource: 'catalog',
        supportsFastMode: false,
        contextWindow: 200_000,
        contextWindowVerified: false,
      },
    },
  };
}

afterEach(() => {
  cleanup();
});

describe('providers another computer allows for remote use', () => {
  it('lists only providers that computer opened; missing flags count as closed', () => {
    const views = [
      { ...provider('shared'), remoteInvocationEnabled: true },
      { ...provider('private'), remoteInvocationEnabled: false },
      provider('legacy'),
    ];
    expect(remoteAgentProviders(views).map((view) => view.id)).toEqual(['shared']);
  });
});

describe('remote provider rail items', () => {
  it('keeps the same provider on this computer and on two others as distinct cells', () => {
    const keys = [
      railItemKey({ kind: 'provider', providerId: 'anthropic' }),
      railItemKey({ kind: 'remote-provider', deviceId: 'office', providerId: 'anthropic' }),
      railItemKey({ kind: 'remote-provider', deviceId: 'studio', providerId: 'anthropic' }),
    ];
    expect(new Set(keys).size).toBe(3);
    expect(
      railProviderFilterId({ kind: 'remote-provider', deviceId: 'office', providerId: 'openai' }),
    ).toBe('openai');
    expect(railProviderFilterId({ kind: 'all' })).toBeNull();
  });

  it('filters the list by provider when a remote provider cell is active', () => {
    const sections = buildUnifiedListSections({
      entries: [entryOf('anthropic', 'claude-opus-5'), entryOf('openai', 'gpt-5.5')],
      favorites: [],
      query: '',
      rail: { kind: 'remote-provider', deviceId: 'office', providerId: 'openai' },
    });
    expect(sections.map((section) => section.group)).toEqual([
      { type: 'provider', providerId: 'openai' },
    ]);
  });

  it('renders remote cells with the remote mark, one segment per computer', () => {
    const items: UnifiedRailItem[] = [
      { kind: 'favorites' },
      { kind: 'all' },
      { kind: 'provider', providerId: 'anthropic' },
      { kind: 'remote-provider', deviceId: 'office', providerId: 'anthropic' },
      { kind: 'remote-provider', deviceId: 'office', providerId: 'openai' },
      { kind: 'remote-provider', deviceId: 'studio', providerId: 'anthropic' },
    ];
    const onSelect = vi.fn();
    const devices: Record<string, string> = { office: 'Office Mac', studio: 'Studio PC' };
    const { container } = render(
      <UnifiedModelRail
        items={items}
        active={{ kind: 'remote-provider', deviceId: 'office', providerId: 'openai' }}
        onSelect={onSelect}
        providers={[provider('anthropic', 'Office catalog')]}
        providerLabel={(id) => `current ${id}`}
        remoteSources={{
          localProviders: [provider('anthropic', 'Anthropic')],
          localProviderLabel: (id) => `local ${id}`,
          providersOf: () => [provider('anthropic'), provider('openai')],
          labelOf: (deviceId, providerId) => `${providerId} · ${devices[deviceId]}`,
        }}
      />,
    );

    const local = screen.getByRole('button', { name: 'local anthropic' });
    expect(local.querySelector('[data-remote-source-mark]')).toBeNull();
    const remote = screen.getByRole('button', { name: 'openai · Office Mac' });
    expect(remote.querySelector('[data-remote-source-mark]')).not.toBeNull();
    expect(remote.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: 'anthropic · Studio PC' })).toBeTruthy();
    expect(container.querySelectorAll('div[aria-hidden].border-t').length).toBe(3);

    fireEvent.click(screen.getByRole('button', { name: 'anthropic · Studio PC' }));
    expect(onSelect).toHaveBeenCalledWith({
      kind: 'remote-provider',
      deviceId: 'studio',
      providerId: 'anthropic',
    });
  });
});

describe('route cells in the rail', () => {
  it('marks only the merged-provider route with the route badge, not the own-routes cell', () => {
    render(
      <UnifiedModelRail
        items={[{ kind: 'all' }, { kind: 'provider', providerId: OWN_ROUTES_PROVIDER_ID }, { kind: 'provider', providerId: 'sroute:openai' }, { kind: 'provider', providerId: 'openai' }]}
        active={{ kind: 'all' }}
        onSelect={vi.fn()}
        providers={[provider('openai', 'OpenAI')]}
        providerLabel={(id) => (id === OWN_ROUTES_PROVIDER_ID ? 'own routes' : id)}
      />,
    );
    const own = screen.getByRole('button', { name: 'own routes' });
    expect(own.querySelector('[data-route-source-mark]')).toBeNull();
    expect(own.querySelectorAll('svg')).toHaveLength(1);
    const route = screen.getByRole('button', { name: 'sroute:openai' }).querySelector('[data-route-source-mark]');
    expect(route).not.toBeNull();
    expect(route?.querySelector('svg:last-child')?.getAttribute('width')).toBe('10');
    expect(screen.getByRole('button', { name: 'openai' }).querySelector('[data-route-source-mark]')).toBeNull();
  });
});

describe('blocked sources in the rail', () => {
  it('dims a blocked cell, names the reason, and still opens it so the reason can be read', () => {
    const onSelect = vi.fn();
    const blocked = { kind: 'remote-provider', deviceId: 'office', providerId: 'openai' } as const;
    render(
      <UnifiedModelRail
        items={[{ kind: 'all' }, { kind: 'provider', providerId: 'anthropic' }, blocked]}
        active={{ kind: 'all' }}
        onSelect={onSelect}
        providers={[provider('anthropic', 'Anthropic')]}
        providerLabel={(id) => id}
        blockedNoteOf={(item) => item.kind === 'remote-provider' ? 'hostClient.remoteTarget.device' : undefined}
        remoteSources={{
          localProviders: [provider('anthropic', 'Anthropic')],
          localProviderLabel: (id) => `local ${id}`,
          providersOf: () => [provider('openai')],
          labelOf: (_deviceId, providerId) => `${providerId} · Office Mac`,
        }}
      />,
    );
    const cell = screen.getByRole('button', { name: 'openai · Office Mac' });
    expect(cell.getAttribute('data-blocked')).toBe('true');
    expect(cell.getAttribute('aria-description')).toContain('hostClient.remoteTarget.device');
    expect((cell as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByRole('button', { name: 'local anthropic' }).hasAttribute('data-blocked')).toBe(false);
    fireEvent.click(cell);
    expect(onSelect).toHaveBeenCalledWith(blocked);
  });
});
