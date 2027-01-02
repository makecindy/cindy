import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';
import { modelGroupCandidateKey, type ModelGroupCandidate, type ModelGroupsConfig } from '../../../shared/modelGroups.js';

const state = vi.hoisted(() => ({ dir: '' }));

vi.mock('../../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) },
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock(import('../../ownerContext.js'), async (original) => ({
  ...await original(),
  activeDataOwnerId: () => 'owner-reserve-test',
  ownerScopedPath: (name: string) => path.join(state.dir, name),
}));

import {
  bindModelGroupSession,
  readModelGroupReserveForDispatch,
  readModelGroupReservePolicyForDispatch,
} from '../sessionBindings.js';
import { pluginEngineFamily } from '../sourceRoutes.js';
import {
  readModelGroupsConfig,
  setModelGroupSourceCatalog,
  writeModelGroupsConfig,
} from '../store.js';

function codexView(id: string, name: string, accountKeys: string[], models = ['gpt-6.2-sol']): ProviderView {
  return {
    id,
    name,
    source: 'builtin',
    agents: ['codex'],
    auth: { method: 'oauth' },
    connected: true,
    logoKind: 'openai',
    routing: { codex: {} },
    subscriptionAccountKeys: accountKeys,
    models: {
      codex: models.map((modelId, sortOrder) => ({
        id: modelId,
        name: modelId.toUpperCase(),
        group: 'gpt',
        sortOrder,
        contextWindow: 200_000,
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
        supportsFastMode: true,
      })),
    },
  } as unknown as ProviderView;
}

describe('readModelGroupReservePolicyForDispatch with dynamic same-account remote failovers', () => {
  beforeEach(() => {
    state.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-reserve-dispatch-'));
  });

  afterEach(() => {
    if (state.dir) fs.rmSync(state.dir, { recursive: true, force: true });
    state.dir = '';
  });

  it('preserves route-level and merged reserve policies for bound dynamic remote failovers and skips disabled remotes', async () => {
    const localView = codexView('openai', 'OpenAI Local', ['acct-shared', 'acct-two']);
    const remoteView = codexView('openai', 'OpenAI Studio', ['acct-shared']);
    setModelGroupSourceCatalog({
      views: [localView],
      agents: ['codex'],
      available: () => true,
      localAccounts: new Map([['openai', [
        { id: 'default', label: 'Shared', accountKey: 'acct-shared', usable: true },
        { id: 'acct-2', label: 'Second', accountKey: 'acct-two', usable: true },
        { id: 'plain-acct', label: 'Plain', accountKey: 'acct-shared', usable: true },
      ]]]),
      remote: new Map([['company-studio', [remoteView]]]),
    });

    const mergedRow: ModelGroupCandidate = {
      agentKind: 'codex',
      providerId: 'openai',
      model: 'gpt-6.2-sol',
      merged: { id: 'auto:openai', model: 'gpt-6.2-sol' },
    };
    const stored: ModelGroupsConfig = {
      routes: [
        { id: 'custom-merged', name: 'Custom Merged', strategy: 'order', candidates: [mergedRow] },
        {
          id: 'custom-outer',
          name: 'Custom Outer',
          strategy: 'order',
          reservePercent: 20,
          candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-6.2-sol' }],
        },
        {
          id: 'custom-mixed',
          name: 'Custom Mixed',
          strategy: 'order',
          candidates: [
            { agentKind: 'codex', providerId: 'openai', accountId: 'plain-acct', model: 'gpt-6.2-sol' },
            mergedRow,
          ],
        },
      ],
      autoReservePercent: { 'auto:openai': 15 },
    };
    writeModelGroupsConfig(stored);

    const effective = readModelGroupsConfig();
    const autoRoute = effective.routes.find((r) => r.parent?.id === 'auto:openai')!;
    expect(autoRoute).toBeDefined();

    const remoteKey = modelGroupCandidateKey({
      agentKind: 'codex',
      providerId: 'openai',
      model: 'gpt-6.2-sol',
      agentDeviceId: 'company-studio',
    });

    bindModelGroupSession('sess-auto', { type: 'route', id: autoRoute.id }, remoteKey);
    expect(await readModelGroupReservePolicyForDispatch('sess-auto', 'openai', 'gpt-6.2-sol', 'company-studio'))
      .toEqual({ percent: 15, autoSwitch: true });
    expect(await readModelGroupReserveForDispatch('sess-auto', 'openai', 'gpt-6.2-sol', 'company-studio'))
      .toBe(15);

    bindModelGroupSession('sess-merged', { type: 'route', id: 'custom-merged' }, remoteKey);
    expect(await readModelGroupReservePolicyForDispatch('sess-merged', 'openai', 'gpt-6.2-sol', 'company-studio'))
      .toEqual({ percent: 15, autoSwitch: true });

    bindModelGroupSession('sess-outer', { type: 'route', id: 'custom-outer' }, remoteKey);
    expect(await readModelGroupReservePolicyForDispatch('sess-outer', 'openai', 'gpt-6.2-sol', 'company-studio'))
      .toEqual({ percent: 20, autoSwitch: true });

    bindModelGroupSession('sess-mixed', { type: 'route', id: 'custom-mixed' }, remoteKey);
    expect(await readModelGroupReservePolicyForDispatch('sess-mixed', 'openai', 'gpt-6.2-sol', 'company-studio'))
      .toEqual({ percent: 15, autoSwitch: true });

    writeModelGroupsConfig({
      ...stored,
      autoSources: {
        'auto:openai': [{ providerId: 'openai', agentDeviceId: 'company-studio', off: true }],
      },
    });
    expect(await readModelGroupReservePolicyForDispatch('sess-auto', 'openai', 'gpt-6.2-sol', 'company-studio'))
      .toBeUndefined();
    expect(await readModelGroupReservePolicyForDispatch('sess-merged', 'openai', 'gpt-6.2-sol', 'company-studio'))
      .toBeUndefined();
    expect(await readModelGroupReservePolicyForDispatch('sess-outer', 'openai', 'gpt-6.2-sol', 'company-studio'))
      .toEqual({ percent: 20, autoSwitch: true });
  });

  it('applies each family auto reserve to tasks that picked its model directly on this computer', async () => {
    const claude = { ...codexView('anthropic', 'Claude', ['claude-one']), agents: ['claude-code'], logoKind: undefined } as unknown as ProviderView;
    setModelGroupSourceCatalog({
      views: [claude, codexView('openai', 'OpenAI', ['acct'])], agents: ['claude-code', 'codex'], available: () => true,
      localAccounts: new Map(), remote: new Map(),
    });
    writeModelGroupsConfig({ routes: [], autoReservePercent: { 'auto:anthropic': 5, 'auto:openai': 15 } });
    expect(await readModelGroupReservePolicyForDispatch('direct', 'anthropic', 'claude-sonnet-5')).toEqual({ percent: 5, autoSwitch: true });
    expect(await readModelGroupReservePolicyForDispatch('direct', 'anthropic', 'claude-sonnet-5', 'studio')).toBeUndefined();
    expect(await readModelGroupReservePolicyForDispatch('direct', 'openai', 'gpt-6.2-sol')).toEqual({ percent: 15, autoSwitch: true });
    expect(await readModelGroupReserveForDispatch('direct', 'openai', 'gpt-6.2-sol')).toBeUndefined();
    expect(await readModelGroupReservePolicyForDispatch('direct', 'openai', 'gpt-6.2-sol', 'studio')).toBeUndefined();
    expect(await readModelGroupReservePolicyForDispatch('direct', 'my-api-key', 'gpt-6.2-sol')).toBeUndefined();
    writeModelGroupsConfig({ routes: [], autoReservePercent: { 'auto:openai': 15 } });
    expect(await readModelGroupReservePolicyForDispatch('direct', 'anthropic', 'claude-sonnet-5')).toBeUndefined();
  });

  it('applies the auto reserve of a plugin subscription model picked directly on this computer', async () => {
    const providerId = 'acp-plugin:antigravity:agy';
    setModelGroupSourceCatalog({
      views: [], agents: ['acp'], available: () => true, localAccounts: new Map(), remote: new Map(),
      pluginEngines: [{ key: 'antigravity:agy', providerId, ghostId: 'antigravity', harnessId: 'agy', name: 'Antigravity',
        availability: { state: 'available' }, models: [{ id: 'gemini-3-pro' }] }],
    } as unknown as Parameters<typeof setModelGroupSourceCatalog>[0]);
    const family = pluginEngineFamily({ providerId, ghostId: 'antigravity', name: 'Antigravity' });
    writeModelGroupsConfig({ routes: [], autoReservePercent: { [`auto:${family}`]: 12 } });
    expect(await readModelGroupReservePolicyForDispatch('direct', providerId, 'gemini-3-pro')).toEqual({ percent: 12, autoSwitch: true });
    expect(await readModelGroupReservePolicyForDispatch('direct', providerId, 'gemini-3-pro', 'studio')).toBeUndefined();
    writeModelGroupsConfig({ routes: [], autoReservePercent: {} });
    expect(await readModelGroupReservePolicyForDispatch('direct', providerId, 'gemini-3-pro')).toBeUndefined();
  });

  it.each([
    ['off', undefined, undefined],
    ['1%', 1, { percent: 1, autoSwitch: true }],
  ] as const)('keeps the reserve of a chosen route (%s) instead of the Claude auto reserve', async (_name, reservePercent, expected) => {
    const model = 'claude-sonnet-5';
    const claude = { ...codexView('anthropic', 'Claude', ['claude-one'], [model]), agents: ['claude-code'], logoKind: undefined } as unknown as ProviderView;
    setModelGroupSourceCatalog({
      views: [claude], agents: ['claude-code'], available: () => true, localAccounts: new Map(), remote: new Map(),
    });
    const candidate: ModelGroupCandidate = { agentKind: 'cc', providerId: 'anthropic', model };
    writeModelGroupsConfig({
      routes: [{ id: 'mine', name: 'Mine', strategy: 'order', candidates: [candidate], ...(reservePercent ? { reservePercent } : {}) }],
      autoReservePercent: { 'auto:anthropic': 20 },
    });
    bindModelGroupSession('routed', { type: 'route', id: 'mine' }, modelGroupCandidateKey(candidate));
    expect(await readModelGroupReservePolicyForDispatch('routed', 'anthropic', model)).toEqual(expected);
    expect(await readModelGroupReservePolicyForDispatch('routed', 'anthropic', 'claude-opus-5-6')).toEqual({ percent: 20, autoSwitch: true });
  });
});
