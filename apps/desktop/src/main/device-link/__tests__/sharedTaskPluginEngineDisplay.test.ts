import { describe, expect, it, vi } from 'vitest';
import { parseSessionPluginEngineDisplay, parseSessionRemoteModelDisplay } from '@cindy/maker-shared';
import { GOOGLE_GEMINI_PROVIDER_NAME } from '@cindy/maker-shared/branding';
import type { Provider, ProviderView } from '@cindy/model-providers';
import type { PluginEngineView } from '../../../shared/pluginEngines.js';
import {
  enrichSharedGuestSessionPush,
  enrichSharedGuestSessionRow,
  resolveSharedTaskPluginEngineDisplay,
  resolveSharedTaskRemoteModelDisplay,
  shouldEnrichSharedGuestSessionPush,
  type SharedTaskPluginEngineDisplayDeps,
} from '../sharedTaskPluginEngineDisplayCore.js';

function engineView(overrides: Partial<PluginEngineView> = {}): PluginEngineView {
  return {
    key: 'demo-plugin:engine',
    providerId: 'acp-plugin:demo-plugin:engine',
    ghostId: 'demo-plugin',
    harnessId: 'engine',
    name: 'Demo Engine',
    iconDataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
    availability: { state: 'available' },
    models: [
      {
        id: 'demo-pro',
        displayName: 'Demo Pro',
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
      },
    ],
    permissionModes: [{ id: 'ask', displayName: 'Ask' }],
    defaultPermissionMode: 'ask',
    ...overrides,
  };
}

function makeDeps(overrides: Partial<SharedTaskPluginEngineDisplayDeps> = {}): SharedTaskPluginEngineDisplayDeps {
  return {
    listLocalPluginEngines: () => [engineView()],
    ...overrides,
  };
}

describe('parseSessionPluginEngineDisplay', () => {
  it('sanitizes fields and drops invalid icons or efforts', () => {
    expect(parseSessionPluginEngineDisplay({
      engineName: '  Demo Engine  ',
      modelName: '  Demo Pro ',
      effort: 'high',
      harnessBrand: 'antigravity',
      iconDataUrl: 'javascript:alert(1)',
    })).toEqual({
      engineName: 'Demo Engine',
      modelName: 'Demo Pro',
      effort: 'high',
      harnessBrand: 'antigravity',
    });

    expect(parseSessionPluginEngineDisplay({
      effort: 'invalid',
      iconDataUrl: 'https://example.com/icon.png',
    })).toBeNull();
  });
});

describe('resolveSharedTaskPluginEngineDisplay', () => {
  it('resolves local plugin engine name, model display name, icon, and effort', async () => {
    const display = await resolveSharedTaskPluginEngineDisplay(
      {
        agentKind: 'acp',
        providerId: 'acp-plugin:demo-plugin:engine',
        model: 'demo-pro',
        effort: 'high',
      },
      makeDeps(),
    );

    expect(display).toEqual({
      engineName: 'Demo Engine',
      modelName: 'Demo Pro',
      effort: 'high',
      iconDataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
    });
  });

  it('requests the session model when only the static catalog is fresh', async () => {
    const display = await resolveSharedTaskPluginEngineDisplay(
      { agentKind: 'acp', providerId: 'acp-plugin:demo-plugin:engine', model: 'demo-pro', effort: 'high' },
      makeDeps({
        listLocalPluginEngines: async (_providerId, model) =>
          [model === 'demo-pro' ? engineView() : engineView({ models: [] })],
      }),
    );
    expect(display).toMatchObject({ modelName: 'Demo Pro', effort: 'high' });
  });

  it('uses base engine name for single-account pool providers without leaking account identity', async () => {
    const base = engineView({
      key: 'cindy-antigravity-acp:agy',
      providerId: 'acp-plugin:cindy-antigravity-acp:agy',
      ghostId: 'cindy-antigravity-acp',
      harnessId: 'agy',
      name: 'Google Gemini',
      harnessBrand: 'antigravity',
      models: [],
    });
    const accountProvider = engineView({
      key: 'cindy-antigravity-acp:agy~a1b2c3d4',
      providerId: 'acp-plugin:cindy-antigravity-acp:agy~a1b2c3d4',
      ghostId: 'cindy-antigravity-acp',
      harnessId: 'agy',
      name: 'Google Gemini · private-owner@example.com',
      declaredName: 'Google Gemini · private-owner@example.com',
      harnessBrand: 'antigravity',
      accountProviderOf: base.key,
      models: [
        {
          id: 'gemini-neon',
          displayName: 'Gemini Neon',
          efforts: ['low', 'high'],
          defaultEffort: 'high',
        },
      ],
    });

    const display = await resolveSharedTaskPluginEngineDisplay(
      {
        agentKind: 'acp',
        providerId: accountProvider.providerId,
        model: 'gemini-neon',
        effort: 'low',
      },
      makeDeps({ listLocalPluginEngines: () => [base, accountProvider] }),
    );

    expect(display).toEqual({
      engineName: GOOGLE_GEMINI_PROVIDER_NAME,
      modelName: 'Gemini Neon',
      effort: 'low',
      harnessBrand: 'antigravity',
    });
    expect(JSON.stringify(display)).not.toContain('private-owner@example.com');
  });

  it('omits modelName and effort for default model while keeping engine identity', async () => {
    const display = await resolveSharedTaskPluginEngineDisplay(
      {
        agentKind: 'acp',
        providerId: 'acp-plugin:demo-plugin:engine',
        model: 'default',
        effort: 'high',
      },
      makeDeps(),
    );

    expect(display).toEqual({
      engineName: 'Demo Engine',
      iconDataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
    });
  });

  it('resolves model names from disabledModels when a session model was later disabled', async () => {
    const engine = engineView({
      models: [],
      disabledModels: [
        { id: 'legacy-model', displayName: 'Legacy Model', efforts: ['medium', 'high'], defaultEffort: 'medium' },
      ],
    });

    const display = await resolveSharedTaskPluginEngineDisplay(
      {
        agentKind: 'acp',
        providerId: engine.providerId,
        model: 'legacy-model',
        effort: '',
      },
      makeDeps({ listLocalPluginEngines: () => [engine] }),
    );

    expect(display).toEqual({
      engineName: 'Demo Engine',
      modelName: 'Legacy Model',
      effort: 'medium',
      iconDataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
    });
  });

  it('resolves enterprise BYOK host-routed plugin engine model name and effort', async () => {
    const droid = engineView({
      key: 'org-plugin:droid',
      providerId: 'acp-plugin:org-plugin:droid',
      ghostId: 'org-plugin',
      harnessId: 'droid',
      name: 'Droid',
      models: [],
      boundByokModels: { 'byok-org': ['claude-sonnet-4-6'] },
    });
    const byokProvider = {
      id: 'byok-org',
      name: 'Org BYOK',
      source: 'organization',
      models: {},
      byokPluginModels: [
        {
          id: 'claude-sonnet-4-6',
          name: 'Sonnet 4.6',
          efforts: ['low', 'medium', 'high'],
          defaultEffort: 'medium',
        },
      ],
    } as unknown as Provider;

    const display = await resolveSharedTaskPluginEngineDisplay(
      {
        agentKind: 'acp',
        providerId: 'acp-plugin:org-plugin:droid@byok-org',
        model: 'claude-sonnet-4-6',
        effort: 'high',
      },
      makeDeps({
        listLocalPluginEngines: () => [droid],
        findHostProvider: (id) => (id === 'byok-org' ? byokProvider : undefined),
      }),
    );

    expect(display).toEqual({
      engineName: 'Droid',
      modelName: 'Sonnet 4.6',
      effort: 'high',
      iconDataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
    });
  });

  it('resolves remote agentDeviceId plugin engines and degrades safely when unreachable', async () => {
    const remoteEngine = engineView({
      key: 'remote:eng',
      providerId: 'acp-plugin:remote:eng',
      name: 'Remote Engine',
      models: [{ id: 'r-1', displayName: 'Remote One' }],
    });
    const listLocal = vi.fn(() => []);
    const listRemote = vi.fn(async () => [remoteEngine]);

    const resolved = await resolveSharedTaskPluginEngineDisplay(
      {
        agentKind: 'acp',
        providerId: remoteEngine.providerId,
        model: 'r-1',
        agentDeviceId: 'studio-mac',
      },
      makeDeps({ listLocalPluginEngines: listLocal, listRemotePluginEngines: listRemote, selfDeviceId: () => 'host-mac' }),
    );
    expect(listLocal).not.toHaveBeenCalled();
    expect(listRemote).toHaveBeenCalledWith('studio-mac');
    expect(resolved).toMatchObject({ engineName: 'Remote Engine', modelName: 'Remote One' });

    const offline = await resolveSharedTaskPluginEngineDisplay(
      {
        agentKind: 'acp',
        providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
        model: 'gemini-neon',
        agentDeviceId: 'offline-mac',
      },
      makeDeps({
        listLocalPluginEngines: listLocal,
        listRemotePluginEngines: async () => { throw new Error('offline'); },
        selfDeviceId: () => 'host-mac',
      }),
    );
    expect(offline).toEqual({
      engineName: GOOGLE_GEMINI_PROVIDER_NAME,
      harnessBrand: 'antigravity',
    });
  });
});

describe('shared guest session enrichment', () => {
  it('attaches pluginEngineDisplay on session get and updates or clears it on route patches', async () => {
    const deps = makeDeps({
      readSessionRoute: async () => ({
        agentKind: 'acp',
        providerId: 'acp-plugin:demo-plugin:engine',
        model: 'demo-pro',
        effort: 'medium',
        agentDeviceId: null,
      }),
    });

    expect(shouldEnrichSharedGuestSessionPush('local-db:sessions:patched', {
      sessionId: 's1',
      patch: { title: 'Renamed' },
    })).toBe(false);
    expect(shouldEnrichSharedGuestSessionPush('local-db:sessions:patched', {
      sessionId: 's1',
      patch: { effort: 'high' },
    })).toBe(true);

    const row = await enrichSharedGuestSessionRow(
      { id: 's1', agentKind: 'acp', providerId: 'acp-plugin:demo-plugin:engine', model: 'demo-pro', effort: 'medium' },
      deps,
    );
    expect(row).toMatchObject({
      pluginEngineDisplay: { engineName: 'Demo Engine', modelName: 'Demo Pro', effort: 'medium' },
    });

    const effortPatch = await enrichSharedGuestSessionPush(
      'local-db:sessions:patched',
      { sessionId: 's1', patch: { effort: 'high' } },
      deps,
    );
    expect(effortPatch).toEqual({
      sessionId: 's1',
      patch: {
        effort: 'high',
        pluginEngineDisplay: {
          engineName: 'Demo Engine',
          modelName: 'Demo Pro',
          effort: 'high',
          iconDataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
        },
        remoteModelDisplay: null,
      },
    });

    const switchedBuiltin = await enrichSharedGuestSessionPush(
      'local-db:sessions:patched',
      { sessionId: 's1', patch: { agentKind: 'claude-code', providerId: 'anthropic', model: 'claude-sonnet-4-6' } },
      deps,
    );
    expect(switchedBuiltin).toEqual({
      sessionId: 's1',
      patch: {
        agentKind: 'claude-code',
        providerId: 'anthropic',
        model: 'claude-sonnet-4-6',
        pluginEngineDisplay: null,
        remoteModelDisplay: null,
      },
    });
  });

  it('resolves and enriches remoteModelDisplay for shared tasks on remote or provider-shared built-in engines', async () => {
    expect(parseSessionRemoteModelDisplay({
      modelName: '  Qwen3 32B  ',
      effort: 'high',
      modelIcon: 'javascript:bad',
      providerLogoKind: 'ollama',
    })).toEqual({
      modelName: 'Qwen3 32B',
      effort: 'high',
      providerLogoKind: 'ollama',
    });

    const remoteProvider = {
      id: 'byok-shared',
      name: 'Private Share Name',
      logoKind: 'anthropic',
      models: {
        'claude-code': [
          {
            id: 'custom-opus-remote',
            name: 'Remote Opus',
            icon: 'claude',
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'medium',
          },
        ],
        pi: [
          {
            id: 'pi-think',
            name: 'Pi Think',
            thinkingToggle: true,
            efforts: ['high'],
          },
        ],
      },
    } as unknown as ProviderView;
    const listRemoteProviders = vi.fn(async () => [remoteProvider]);
    const deps = makeDeps({
      listRemoteProviders,
      selfDeviceId: () => 'host-mac',
      readSessionRoute: async () => ({
        agentKind: 'cc',
        providerId: 'byok-shared',
        model: 'custom-opus-remote',
        effort: 'high',
        agentDeviceId: 'share:s1',
      }),
    });

    expect(await resolveSharedTaskRemoteModelDisplay(
      { agentKind: 'cc', providerId: 'byok-shared', model: 'custom-opus-remote', effort: 'high', agentDeviceId: null },
      deps,
    )).toBeNull();
    expect(listRemoteProviders).not.toHaveBeenCalled();

    const row = await enrichSharedGuestSessionRow(
      {
        id: 's-remote',
        agentKind: 'cc',
        providerId: 'byok-shared',
        model: 'custom-opus-remote',
        effort: 'high',
        agentDeviceId: 'share:s1',
      },
      deps,
    );
    expect(row).toMatchObject({
      remoteModelDisplay: {
        modelName: 'Remote Opus',
        effort: 'high',
        modelIcon: 'claude',
        providerLogoKind: 'anthropic',
      },
    });
    expect(JSON.stringify(row)).not.toContain('Private Share Name');

    const piDisplay = await resolveSharedTaskRemoteModelDisplay(
      { agentKind: 'pi', providerId: 'byok-shared', model: 'pi-think', effort: 'high', agentDeviceId: 'share:s1' },
      deps,
    );
    expect(piDisplay).toEqual({
      modelName: 'Pi Think',
      providerLogoKind: 'anthropic',
    });

    const clearedPatch = await enrichSharedGuestSessionPush(
      'local-db:sessions:patched',
      { sessionId: 's-remote', patch: { agentDeviceId: null, providerId: 'anthropic', model: 'claude-sonnet-4-6' } },
      deps,
    );
    expect(clearedPatch).toEqual({
      sessionId: 's-remote',
      patch: {
        agentDeviceId: null,
        providerId: 'anthropic',
        model: 'claude-sonnet-4-6',
        pluginEngineDisplay: null,
        remoteModelDisplay: null,
      },
    });
  });
});
