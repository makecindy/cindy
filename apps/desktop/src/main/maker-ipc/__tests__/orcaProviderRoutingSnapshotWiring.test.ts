import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { BUNDLED_CATALOG, buildRegistry, isModelVisible, visibleModelUnion, type Catalog } from '@cindy/model-providers';
import { describe, expect, it, vi } from 'vitest';

import {
  deviceAvailableModels,
  visibleDiscoveryProviders,
  localAvailableModels,
  readOrcaWorkerProviderRoutingContext,
  readOrcaWorkerProviderRoutingContextSnapshot,
} from '../orcaProviderRoutingContext.js';

const registerSource = readFileSync(resolve(__dirname, '..', 'register.ts'), 'utf8').replace(
  /\r\n?/g,
  '\n',
);
const routingSource = readFileSync(
  resolve(__dirname, '..', 'orcaProviderRoutingContext.ts'),
  'utf8',
).replace(/\r\n?/g, '\n');

describe('Orca provider routing snapshot wiring', () => {
  it('delegates routing snapshot construction to the post-claim full-catalog reader', () => {
    const start = registerSource.indexOf('const getProviderRoutingContext = () =>');
    const end = registerSource.indexOf('const orcaWorkerCreationService', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const wiring = registerSource.slice(start, end);

    expect(wiring).toContain('readOrcaWorkerProviderRoutingContext');
    expect(wiring).toContain('providerService: getDesktopProviderService()');
    expect(wiring).toContain('getCatalog: getActiveCatalog');
    expect(routingSource).toContain('waitForDiscovery: true');
    expect(registerSource).toContain('getProviderRoutingContext: async (agent, remoteHostId, agentDeviceId) => agentDeviceId && !remoteHostId');
    expect(registerSource).toContain("deviceWorkerRoutingContext(await readDeviceProviderViews(remoteBackgroundInvoke, agentDeviceId), agent ?? 'claude-code')");
    expect(registerSource).toContain('sshCodexWorkerRoutingContext(await readSshCodexModelList({ id: remoteHostId }, listSshCodexProviders))');
  });

  it('resumes an idle parent with the stored provider so Bot completions can wake it', () => {
    const start = registerSource.indexOf('async function sendToSessionInternal(params: {');
    const resume = registerSource.indexOf('const createOpts = buildCreateOptsWithStderr({',
      registerSource.indexOf('const persistUserMessage = async (): Promise<void> => {', start),
    );
    const end = registerSource.indexOf('await synthesizeOrcaVendorOptionsFromDb(targetSessionId, createOpts);', resume);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(resume).toBeGreaterThan(start);
    expect(end).toBeGreaterThan(resume);
    const lazyResume = registerSource.slice(resume, end);
    expect(lazyResume).toContain('resumeSessionId: meta.sdkSessionId');
    expect(lazyResume).toContain('...(dbRow.providerId ? { providerId: dbRow.providerId } : {})');
  });

  it('validates explicit execution config and agent location before allocating a handoff worktree', () => {
    const start = registerSource.indexOf('async function sendToSessionInternal(params: {');
    const end = registerSource.indexOf('const newTitle =', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const createSetup = registerSource.slice(start, end);
    const validation = createSetup.indexOf(
      'const route = await resolveSendToSessionCreateRoute({',
    );
    const worktreeAllocation = createSetup.indexOf(
      'const prep = await prepareHandoffWorktree(',
    );
    expect(validation).toBeGreaterThanOrEqual(0);
    expect(worktreeAllocation).toBeGreaterThan(validation);
  });

  it.each([['openai', 'codex']] as const)('marks %s accounts local-only for Pi before SSH worker creation', async (brand, native) => {
    const builtin = BUNDLED_CATALOG.providers.find((provider) => provider.id === brand)!;
    const account = { ...builtin, id: 'user-account', auth: { method: 'oauth' as const, native } };
    const catalog = { ...BUNDLED_CATALOG, providers: [account, builtin] };
    const routing = await readOrcaWorkerProviderRoutingContext({
      providerService: {
        listProviders: vi.fn(async () => buildRegistry(catalog, { [account.id]: true, [brand]: true })),
      },
      getCatalog: () => catalog,
    });
    expect(routing.availability.pi.find((provider) => provider.id === account.id)?.localOnlyForSsh).toBe(true);
    const nativeAgent = brand === 'openai' ? 'codex' : 'claude-code';
    expect(routing.availability[nativeAgent].find((provider) => provider.id === brand)?.localOnlyForSsh).toBe(false);
  });

  it('never offers the Claude subscription (builtin or retired account) to Pi Orca workers', async () => {
    const builtin = BUNDLED_CATALOG.providers.find((provider) => provider.id === 'anthropic')!;
    const account = { ...builtin, id: 'user-account', agents: [], auth: { method: 'oauth' as const, native: 'claude' as const } };
    const catalog = { ...BUNDLED_CATALOG, providers: [account, builtin] };
    const routing = await readOrcaWorkerProviderRoutingContext({
      providerService: {
        listProviders: vi.fn(async () => buildRegistry(catalog, { [account.id]: true, anthropic: true })),
      },
      getCatalog: () => catalog,
    });
    for (const agent of ['pi', 'codex'] as const) {
      expect(routing.availability[agent].some((provider) => provider.id === 'anthropic' || provider.id === account.id)).toBe(false);
    }
    expect(routing.availability['claude-code'].find((provider) => provider.id === 'anthropic')?.localOnlyForSsh).toBe(true);
  });

  it('waits for the first Anthropic claim and routes the discovered model from the same full snapshot', async () => {
    const anthropic = BUNDLED_CATALOG.providers.find((provider) => provider.id === 'anthropic')!;
    const seed = BUNDLED_CATALOG.providers.find((provider) => provider.id === 'xd')!.models[
      'claude-code'
    ]![0]!;
    const discoveredModel = { ...seed, id: 'claude-first-fire', name: 'Claude First Fire' };
    const freshCatalog: Catalog = {
      ...BUNDLED_CATALOG,
      providers: BUNDLED_CATALOG.providers.map((provider) =>
        provider.id === anthropic.id
          ? {
              ...provider,
              models: { ...provider.models, 'claude-code': [discoveredModel] },
            }
          : provider,
      ),
    };
    let catalog: Catalog = BUNDLED_CATALOG;
    let releaseDiscovery!: () => void;
    const discoveryGate = new Promise<void>((resolveGate) => {
      releaseDiscovery = resolveGate;
    });
    let getterCalled = false;
    const providerService = {
      listProviders: vi.fn(
        async (opts: {
          allowSideEffects?: boolean;
          waitForDiscovery?: boolean;
          getCatalog?: () => Catalog;
        }) => {
          expect(opts.allowSideEffects).toBe(true);
          expect(opts.waitForDiscovery).toBe(true);
          await discoveryGate;
          catalog = freshCatalog;
          const postClaimCatalog = opts.getCatalog?.();
          getterCalled = true;
          expect(postClaimCatalog).toBe(freshCatalog);
          return buildRegistry(postClaimCatalog!, {
            xd: false,
            anthropic: true,
            openai: false,
            xai: false,
          });
        },
      ),
    };

    const routingPromise = readOrcaWorkerProviderRoutingContext({
      providerService,
      getCatalog: () => catalog,
    });
    await Promise.resolve();
    expect(getterCalled).toBe(false);
    releaseDiscovery();

    const routing = await routingPromise;
    const anthropicSnapshot = routing.availability['claude-code'].find(
      (provider) => provider.id === 'anthropic',
    );
    expect(anthropicSnapshot?.models).toContain('claude-first-fire');
    expect(routing.resolveDefaultProviderIdForModel('claude-code', 'claude-first-fire')).toBe(
      'anthropic',
    );
  });
});

describe('localAvailableModels (#6970)', () => {
  it.each(['claude-code', 'codex', 'pi'] as const)('preserves source-specific prices and known/unknown efforts for %s automation discovery', async (agent) => {
    const base = BUNDLED_CATALOG.providers.find(p => p.id === 'xd')!;
    const seed = base.models.pi![0]!;
    const catalog: Catalog = { ...BUNDLED_CATALOG, providers: [
      { ...base, id: 'first', access: agent === 'pi' ? { kind: 'subscription', product: 'test' } : { kind: 'api' }, models: { [agent]: [{ ...seed, id: 'same',
        ...(agent === 'pi' ? { membershipSource: 'public-catalog' as const } : {}),
        cost: { input: 0, output: 0.5 }, currency: 'USD', efforts: ['low'], defaultEffort: 'low',
        route: { baseUrl: 'https://private.invalid', wireProtocol: 'openai-chat' },
      }] } },
      { ...base, id: 'second', access: { kind: 'subscription', product: 'test' }, models: { [agent]: [{ ...seed, id: 'same',
        ...(agent === 'pi' ? { membershipSource: 'account-catalog' as const } : {}),
        cost: undefined, currency: undefined, efforts: [], defaultEffort: null, effortsUnknown: true,
      }] } },
    ] };
    const views = buildRegistry(catalog, { first: true, second: true });
    const routing = await readOrcaWorkerProviderRoutingContext({
      providerService: { listProviders: vi.fn(async () => views) }, getCatalog: () => catalog,
    });
    const local = localAvailableModels([{ id: 'same', displayName: 'Same' }], routing.availability[agent],
      routing.resolveDefaultProviderIdForModel, agent);
    for (const models of [local, deviceAvailableModels(views, agent)]) {
      expect(models[0]?.providers).toMatchObject([
        { id: 'first', access: { kind: agent === 'pi' ? 'subscription' : 'api' }, modelDetails: { cost: { input: 0, output: 0.5 }, currency: 'USD', efforts: ['low'] } },
        { id: 'second', access: { kind: 'subscription' }, modelDetails: { cost: undefined, efforts: [], defaultEffort: null, effortsUnknown: true } },
      ]);
      expect(models[0]?.providers.map(provider => provider.modelDetails?.membershipSource))
        .toEqual(agent === 'pi' ? ['public-catalog', 'account-catalog'] : [undefined, undefined]);
      expect(JSON.stringify(models)).not.toContain('private.invalid');
    }
  });

  it('reads snapshot-only provider views without side effects or discovery waits for hot session admission', async () => {
    const listProviders = vi.fn(async (opts?: { allowSideEffects?: boolean; snapshotOnly?: boolean; getCatalog?: () => Catalog }) => {
      opts?.getCatalog?.();
      return buildRegistry(BUNDLED_CATALOG, { openai: true });
    });
    const routing = await readOrcaWorkerProviderRoutingContextSnapshot({
      providerService: { listProviders },
      getCatalog: () => BUNDLED_CATALOG,
    });
    expect(listProviders).toHaveBeenCalledWith(expect.objectContaining({
      allowSideEffects: false,
      snapshotOnly: true,
    }));
    expect(routing.availability.codex.some((p) => p.id === 'openai')).toBe(true);
  });

  it('matches picker visibility per connected source and preserves existing routes', async () => {
    const agent = 'claude-code';
    const base = BUNDLED_CATALOG.providers.find(provider => provider.id === 'anthropic')!;
    const seed = base.models[agent]![0]!;
    const models = ['hidden', 'shared', 'default-off', 'explicit-on'].map(id => ({
      ...seed, id, defaultEnabled: id === 'shared' || id === 'hidden',
    }));
    const catalog = { ...BUNDLED_CATALOG, providers: ['whole-hidden', 'anthropic', 'alternate', 'disconnected'].map(id => ({
      ...base, id, models: { [agent]: models },
    })) };
    const views = buildRegistry(catalog, { 'whole-hidden': true, anthropic: true, alternate: true, disconnected: false })
      .map(provider => ({ ...provider, hidden: provider.id === 'whole-hidden' }));
    const override = (_agent: string, provider: string, id: string) => {
      if (id === 'hidden' || (provider === 'anthropic' && id === 'shared')) return false;
      if (id === 'explicit-on') return true;
      return undefined;
    };
    const deps = { providerService: { listProviders: vi.fn(async () => views) }, getCatalog: () => catalog };
    const full = await readOrcaWorkerProviderRoutingContext({
      ...deps, prepareImplicitProviderViews: async entries => visibleDiscoveryProviders(entries, override),
    });
    const visible = await readOrcaWorkerProviderRoutingContext({ ...deps, discoveryVisibility: override });
    const orca = localAvailableModels(models.map(m => ({ id: m.id, displayName: m.id })),
      visible.availability[agent], visible.resolveDefaultProviderIdForModel, agent);
    const scheduler = deviceAvailableModels(visibleDiscoveryProviders(views, override), agent);
    const picker = visibleModelUnion(views, agent, (provider, model) =>
      isModelVisible(override(agent, provider, model.id), model.defaultEnabled));
    expect(picker.map(m => m.id).sort()).toEqual(['explicit-on', 'shared']);
    for (const catalog of [orca, scheduler]) {
      expect(catalog.map(m => m.id).sort()).toEqual(['explicit-on', 'shared']);
      const shared = catalog.find(m => m.id === 'shared')!;
      expect(shared.providers.map(p => p.id)).toEqual(['alternate']);
      expect(shared.defaultProviderId).toBe('alternate');
    }
    const visibleProvider = await full.getVisibleProviderResolver!(agent);
    expect(visibleProvider('shared')).toBe('alternate');
    expect(visibleProvider('hidden')).toBeNull();
    expect(deviceAvailableModels(views, agent).flatMap(m => m.providers.map(p => p.id))).not.toContain('whole-hidden');
    expect(full.availability[agent].find(p => p.id === 'whole-hidden')?.models).toContain('explicit-on');
    expect(full.availability[agent].find(p => p.id === 'anthropic')?.models).toContain('hidden');
  });

  it('drops catalog models that no enabled provider offers', () => {
    const models = localAvailableModels(
      [
        { id: 'codex/gpt-6.1-sol', displayName: 'GPT 6.1 Sol' },
        { id: 'anthropic/claude-opus-5-5', displayName: 'Opus 5.5' },
      ],
      [{ id: 'chatgpt', name: 'ChatGPT', models: ['codex/gpt-6.1-sol'] }],
      (_agent, model) => (model === 'codex/gpt-6.1-sol' ? 'chatgpt' : null),
      'claude-code',
    );
    expect(models).toEqual([
      {
        id: 'codex/gpt-6.1-sol',
        label: 'GPT 6.1 Sol',
        providers: [{ id: 'chatgpt', name: 'ChatGPT' }],
        defaultProviderId: 'chatgpt',
      },
    ]);
  });
});
