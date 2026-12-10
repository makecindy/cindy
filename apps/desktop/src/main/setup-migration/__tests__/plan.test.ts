import { describe, expect, it } from 'vitest';

import { buildSetupPlan, isLocalProvider, splitSettingsValues } from '../plan.js';
import { installFacts, planInputs, plugin, snapshot } from './fixtures.js';

describe('buildSetupPlan', () => {
  it('installs market plugins this computer offers and asks for their permissions once', () => {
    const plan = buildSetupPlan(
      planInputs({
        snapshot: snapshot({
          plugins: [
            plugin({ ghostId: 'gmail', setupReady: true }),
            plugin({ ghostId: 'gone' }),
            plugin({ ghostId: 'local-tool', pluginId: null, source: 'manual' }),
            plugin({ ghostId: 'cindy-github', pluginId: null, source: 'builtin', enabled: true }),
          ],
        }),
        ghosts: [{ ghostId: 'cindy-github', namespace: null, instanceKey: '_root__cindy-github', enabled: true, builtin: true }],
        catalog: new Map([
          ['plg_gmail', { pluginId: 'plg_gmail', releaseId: 'r2', version: '2.0.0', consent: installFacts('gmail') }],
        ]),
      }),
    );
    expect(plan.plugins.map((item) => [item.ghostId, item.state, item.reason ?? null])).toEqual([
      ['gmail', 'ready', null],
      ['gone', 'unavailable', 'not-in-catalog'],
      ['local-tool', 'unavailable', 'local-only'],
      ['cindy-github', 'present', null],
    ]);
    const gmail = plan.plugins[0];
    expect(gmail.consent?.ghostId).toBe('gmail');
    expect(gmail.version).toBe('2.0.0');
    expect(plan.checklist.map((item) => item.kind)).toContain('plugin-manual');
  });

  it('copies an on/off difference for a plugin that is already installed here', () => {
    const plan = buildSetupPlan(
      planInputs({
        snapshot: snapshot({ plugins: [plugin({ ghostId: 'x', enabled: false })] }),
        ghosts: [{ ghostId: 'x', namespace: null, instanceKey: '_root__x', enabled: true, builtin: false }],
      }),
    );
    expect(plan.plugins[0]).toMatchObject({ state: 'ready', consent: null, enabledOnSource: false });
  });

  it('marks turning a public Cindy identity plugin back on so it is not selected by default', () => {
    const plan = buildSetupPlan(
      planInputs({
        snapshot: snapshot({ plugins: [plugin({ ghostId: 'x', enabled: true }), plugin({ ghostId: 'y', enabled: true }),
          plugin({ ghostId: 'z', enabled: false })] }),
        ghosts: [
          { ghostId: 'x', namespace: null, instanceKey: '_root__x', enabled: false, builtin: false, publicIdentity: true },
          { ghostId: 'y', namespace: null, instanceKey: '_root__y', enabled: false, builtin: false, publicIdentity: false },
          { ghostId: 'z', namespace: null, instanceKey: '_root__z', enabled: true, builtin: false, publicIdentity: true },
        ],
      }),
    );
    expect(plan.plugins[0]).toMatchObject({ state: 'ready', enabledOnSource: true, reenablesIdentity: true });
    expect(plan.plugins[1]).toMatchObject({ state: 'ready', enabledOnSource: true });
    expect(plan.plugins[1]).not.toHaveProperty('reenablesIdentity');
    expect(plan.plugins[2]).toMatchObject({ state: 'ready', enabledOnSource: false });
    expect(plan.plugins[2]).not.toHaveProperty('reenablesIdentity');
  });

  it('carries the public identity mark of a catalog plugin into its install item only', () => {
    const plan = buildSetupPlan(
      planInputs({
        snapshot: snapshot({ plugins: [plugin({ ghostId: 'pub', pluginId: 'plg_pub' }), plugin({ ghostId: 'org', pluginId: 'plg_org' })] }),
        catalog: new Map([
          ['plg_pub', { pluginId: 'plg_pub', releaseId: 'r', version: '1.0.0', consent: installFacts('pub'), publicIdentity: true as const }],
          ['plg_org', { pluginId: 'plg_org', releaseId: 'r', version: '1.0.0', consent: installFacts('org') }],
        ]),
      }),
    );
    expect(plan.plugins[0]).toMatchObject({ state: 'ready', publicIdentity: true });
    expect(plan.plugins[1]).toMatchObject({ state: 'ready' });
    expect(plan.plugins[1]).not.toHaveProperty('publicIdentity');
  });

  it('turns an enterprise Cindy identity plugin back on exactly as before', () => {
    const plan = buildSetupPlan(
      planInputs({
        snapshot: snapshot({ plugins: [plugin({ ghostId: 'x', namespace: 'acme', enabled: true })] }),
        ghosts: [{ ghostId: 'x', namespace: 'acme', instanceKey: '_ns__acme__x', enabled: false, builtin: false, publicIdentity: false }],
      }),
    );
    expect(plan.plugins[0]).toMatchObject({ state: 'ready', enabledOnSource: true });
    expect(plan.plugins[0]).not.toHaveProperty('reenablesIdentity');
  });


  it('keeps root and organization installs with the same id apart', () => {
    const plan = buildSetupPlan(
      planInputs({
        snapshot: snapshot({ plugins: [plugin({ ghostId: 'mivo', namespace: 'xd', pluginId: 'plg_org' })] }),
        ghosts: [{ ghostId: 'mivo', namespace: null, instanceKey: '_root__mivo', enabled: true, builtin: false }],
        catalog: new Map([['plg_org', { pluginId: 'plg_org', releaseId: 'r', version: '1.0.0', consent: installFacts('mivo') }]]),
      }),
    );
    expect(plan.plugins[0]).toMatchObject({ key: 'plugin:xd:mivo', state: 'ready' });
  });

  it('compares on/off with the copy in the source namespace when this computer has several', () => {
    const plan = buildSetupPlan(
      planInputs({
        snapshot: snapshot({ plugins: [plugin({ ghostId: 'mivo', namespace: 'xd', enabled: false })] }),
        ghosts: [
          { ghostId: 'mivo', namespace: null, instanceKey: '_root__mivo', enabled: false, builtin: false },
          { ghostId: 'mivo', namespace: 'xd', instanceKey: 'xd__mivo', enabled: true, builtin: false },
        ],
      }),
    );
    expect(plan.plugins[0]).toMatchObject({ key: 'plugin:xd:mivo', state: 'ready', consent: null, enabledOnSource: false });
  });

  it('installs custom-market plugins only when their marketplace is portable or already here', () => {
    const plan = buildSetupPlan(
      planInputs({
        snapshot: snapshot({
          plugins: [
            plugin({ ghostId: 'a', source: 'custom-market', marketName: 'acme', pluginId: 'custom:acme/a' }),
            plugin({ ghostId: 'b', source: 'custom-market', marketName: 'private', pluginId: 'custom:private/b' }),
          ],
          marketSources: [{ name: 'acme', url: 'https://github.com/acme/market.git', ref: null, sparsePaths: [] }],
        }),
      }),
    );
    expect(plan.plugins.map((item) => [item.ghostId, item.state, item.consent])).toEqual([
      ['a', 'ready', null],
      ['b', 'unavailable', null],
    ]);
    expect(plan.checklist.find((item) => item.kind === 'market-source')?.label).toBe('private');
  });

  it('never overwrites settings the user already changed on this computer', () => {
    const plan = buildSetupPlan(
      planInputs({
        snapshot: snapshot({
          settings: [
            { id: 'collaboration', values: { workerSoftLimit: 3, workerHardLimit: 6 } },
            { id: 'gitSafety', values: { mode: 'all-projects' } },
            { id: 'menubar', values: { enabled: true } },
            { id: 'unknownToThisVersion', values: { x: 1 } },
          ],
        }),
        platform: 'win32',
        settings: [
          { id: 'collaboration', customized: { workerSoftLimit: 4 } },
          { id: 'gitSafety', customized: { mode: 'all-projects' } },
          { id: 'menubar', platforms: ['darwin'], customized: {} },
        ],
      }),
    );
    expect(plan.settings).toEqual([
      { key: 'settings:collaboration', id: 'collaboration', changeCount: 1, keptCount: 1, state: 'ready' },
      { key: 'settings:gitSafety', id: 'gitSafety', changeCount: 0, keptCount: 0, state: 'present' },
    ]);
  });

  it('copies providers and MCP without credentials and lists what must be entered again', () => {
    const plan = buildSetupPlan(
      planInputs({
        snapshot: snapshot({
          providers: [
            { id: 'openrouter', name: 'OpenRouter', auth: 'apiKey', config: { id: 'openrouter', runtimes: { codex: { baseUrl: 'https://openrouter.ai/api/v1' } } } },
            { id: 'ollama', name: 'My Ollama', auth: 'none', config: { id: 'ollama', runtimes: { pi: { baseUrl: 'http://127.0.0.1:11434/v1' } } } },
            { id: 'existing', name: 'Existing', auth: 'oauth', config: { id: 'existing', runtimes: {} } },
            { id: 'gateway', name: 'Gateway', auth: 'none', urlSecretsRemoved: true, config: { id: 'gateway', runtimes: { codex: { baseUrl: 'https://gw.example.com/v1' } } } },
          ],
          mcpServers: [
            { id: 'docs', name: 'Docs', transport: 'http', url: 'https://mcp.example.com', headers: {}, hasToken: true },
          ],
        }),
        providerIds: new Set(['existing']),
      }),
    );
    expect(plan.providers.map((item) => [item.provider.id, item.state, item.reason ?? null])).toEqual([
      ['openrouter', 'ready', null],
      ['ollama', 'unavailable', 'local-only'],
      ['existing', 'present', null],
      ['gateway', 'ready', null],
    ]);
    expect(plan.checklist.map((item) => item.id)).toEqual(
      expect.arrayContaining(['provider-key:openrouter', 'local-model:ollama', 'mcp-token:docs', 'provider-connection:gateway']),
    );
    expect(plan.checklist.some((item) => item.id.includes('existing'))).toBe(false);
  });

  it('turns OS-permission tools into checklist items instead of switching them on', () => {
    const plan = buildSetupPlan(
      planInputs({
        snapshot: snapshot({
          builtinTools: [
            { id: 'computer', enabled: true },
            { id: 'browser', enabled: false },
            { id: 'docs', enabled: true },
          ],
        }),
        builtinTools: new Map([
          ['browser', { enabled: true, userSet: false }],
          ['docs', { enabled: false, userSet: true }],
        ]),
      }),
    );
    expect(plan.builtinTools.map((item) => [item.id, item.state])).toEqual([
      ['browser', 'ready'],
      ['docs', 'kept'],
    ]);
    expect(plan.checklist.find((item) => item.kind === 'computer-use')).toBeDefined();
  });

  it('only offers to turn access switches on, never off', () => {
    const plan = buildSetupPlan(
      planInputs({
        snapshot: snapshot({
          access: { remoteControlEnabled: true, remoteDesktopEnabled: true, keepAwake: false },
          hints: { builtinKeys: ['brave'], imChannels: ['telegram'], sshHostCount: 2 },
        }),
        access: { remoteControlEnabled: false, keepAwake: true },
      }),
    );
    expect(plan.access).toEqual([{ key: 'access:remote-control', id: 'remote-control', state: 'ready' }]);
    expect(plan.checklist.map((item) => item.id)).toEqual(
      expect.arrayContaining(['remote-desktop', 'builtin-key:brave', 'im-channel:telegram', 'ssh']),
    );
  });

  it('offers SSH servers only from computers that can authorize a new key, and never twice', () => {
    const hosts = [
      { id: 'web', displayName: 'Web', hostname: 'web.example.com', port: 22, user: 'deploy', hostKey: null },
      { id: 'db', displayName: 'DB', hostname: 'db.example.com', port: 2222, user: 'root', hostKey: null },
    ];
    const current = buildSetupPlan(
      planInputs({ snapshot: snapshot({ transfer: 1, sshHosts: hosts }), sshHostIds: new Set(['db']) }),
    );
    expect(current.sshHosts.map((item) => [item.key, item.state])).toEqual([
      ['ssh:web', 'ready'],
      ['ssh:db', 'present'],
    ]);
    expect(current.checklist.some((item) => item.kind === 'ssh')).toBe(false);
    const older = buildSetupPlan(
      planInputs({ snapshot: snapshot({ sshHosts: hosts, hints: { builtinKeys: [], imChannels: [], sshHostCount: 2 } }) }),
    );
    expect(older.sshHosts).toEqual([]);
    expect(older.secrets).toBeNull();
    expect(older.checklist.map((item) => item.id)).toContain('ssh');
  });

  it('counts saved plugin keys, including incomplete setup, but not setup readiness', () => {
    const plugins = [
      plugin({ ghostId: 'oauth', setupReady: true, hasUserSecrets: false }),
      plugin({ ghostId: 'key', setupReady: false, hasUserSecrets: true }),
      plugin({ ghostId: 'old', setupReady: true }),
    ];
    const plan = buildSetupPlan(planInputs({
      snapshot: snapshot({ transfer: 1, plugins }),
      ghosts: plugins.map((p) => ({ ghostId: p.ghostId, namespace: null, enabled: true, instanceKey: p.ghostId, builtin: false })),
    }));
    expect(plan.secrets?.items.map((item) => item.name)).toEqual(['key']);
  });

  it('drops interface preferences outside the portable whitelist', () => {
    const plan = buildSetupPlan(
      planInputs({
        snapshot: snapshot({ rendererPrefs: {
          theme: 'dark', 'sidebar-collapsed': 'true', 'experimental.x': '1',
          'notifications.agentIslandSubtleReminders': 'true',
        } }),
      }),
    );
    expect(plan.rendererPrefs).toEqual({
      key: 'renderer-prefs',
      state: 'ready',
      values: { theme: 'dark', 'experimental.x': '1', 'notifications.agentIslandSubtleReminders': 'true' },
    });
  });
});

describe('splitSettingsValues', () => {
  it('compares nested values without caring about key order', () => {
    expect(
      splitSettingsValues({ a: { x: 1, y: 2 }, b: 1 }, { a: { y: 2, x: 1 } }),
    ).toEqual({ apply: { b: 1 }, kept: [] });
  });
});

describe('isLocalProvider', () => {
  it('treats any loopback runtime as local to that computer', () => {
    expect(
      isLocalProvider({ id: 'x', name: 'x', auth: 'none', config: { runtimes: { codex: { baseUrl: 'http://localhost:1234/v1' } } } }),
    ).toBe(true);
    expect(
      isLocalProvider({ id: 'x', name: 'x', auth: 'apiKey', config: { runtimes: { codex: { baseUrl: 'https://api.example.com' } } } }),
    ).toBe(false);
  });
});


describe('MCP kind facts do not authorize overwrites', () => {
  it('keeps known and old unknown facts, but never offers credentials for an existing MCP', () => {
    const known = { id: 'known', name: 'Known', transport: 'http' as const, url: 'https://example.test', headers: {}, hasToken: true, credentialKinds: { bearer: false, headers: true, url: false } };
    const legacy = { id: 'legacy', name: 'Legacy', transport: 'http' as const, url: 'https://example.test', headers: {}, hasToken: true };
    const existing = { ...known, id: 'existing' };
    const plan = buildSetupPlan(planInputs({ snapshot: snapshot({ transfer: 1, mcpServers: [known, legacy, existing] }), mcpIds: new Set(['existing']) }));
    expect(plan.mcpServers.find((item) => item.server.id === 'known')?.server.credentialKinds).toEqual(known.credentialKinds);
    expect(plan.mcpServers.find((item) => item.server.id === 'legacy')?.server.credentialKinds).toBeUndefined();
    expect(plan.mcpServers.find((item) => item.server.id === 'existing')?.state).toBe('present');
    expect(plan.checklist.filter((item) => item.kind === 'mcp-token').map((item) => item.ref)).toEqual(['known', 'legacy']);
    expect(plan.secrets?.items.filter((item) => item.kind === 'mcp').map((item) => item.ref)).toEqual(['known', 'legacy']);
  });
});

describe('optimization regressions: loopback MCP, same-platform settings, plugin key completeness, v2 local skills', () => {
  it('marks loopback custom MCP servers as local-only with a local-mcp checklist item and excludes them from secrets', () => {
    const plan = buildSetupPlan(
      planInputs({
        snapshot: snapshot({
          transfer: 2,
          mcpServers: [
            { id: 'blender', name: 'Blender MCP', transport: 'http', url: 'http://127.0.0.1:9877', headers: {}, hasToken: true },
            { id: 'remote', name: 'Remote MCP', transport: 'http', url: 'https://mcp.example.com', headers: {}, hasToken: false },
          ],
        }),
      }),
    );
    expect(plan.mcpServers.map((item) => [item.server.id, item.state, item.reason ?? null])).toEqual([
      ['blender', 'unavailable', 'local-only'],
      ['remote', 'ready', null],
    ]);
    expect(plan.checklist).toContainEqual({
      id: 'local-mcp:blender',
      kind: 'local-mcp',
      label: 'Blender MCP',
      ref: 'blender',
    });
    expect(plan.secrets).toBeNull();
  });

  it('excludes already-complete target plugins from plan.secrets', () => {
    const plugins = [
      plugin({ ghostId: 'done-plugin', hasUserSecrets: true }),
      plugin({ ghostId: 'missing-plugin', hasUserSecrets: true }),
    ];
    const plan = buildSetupPlan(
      planInputs({
        snapshot: snapshot({ transfer: 2, plugins }),
        ghosts: plugins.map((p) => ({
          ghostId: p.ghostId,
          namespace: null,
          instanceKey: `_root__${p.ghostId}`,
          enabled: true,
          builtin: false,
        })),
        pluginSecretsComplete: new Set(['plugin:_root:done-plugin']),
      }),
    );
    expect(plan.secrets?.items.map((item) => item.ref)).toEqual(['plugin:_root:missing-plugin']);
  });

  it('copies samePlatformOnly settings groups only between matching OS platforms', () => {
    const src = snapshot({
      platform: 'darwin',
      settings: [{ id: 'appShortcuts', values: { 'new-maker': { key: 'n', meta: true } } }],
    });
    const same = buildSetupPlan(
      planInputs({
        platform: 'darwin',
        snapshot: src,
        settings: [{ id: 'appShortcuts', samePlatformOnly: true, customized: {} }],
      }),
    );
    expect(same.settings).toEqual([
      { key: 'settings:appShortcuts', id: 'appShortcuts', changeCount: 1, keptCount: 0, state: 'ready' },
    ]);
    const cross = buildSetupPlan(
      planInputs({
        platform: 'win32',
        snapshot: src,
        settings: [{ id: 'appShortcuts', samePlatformOnly: true, customized: {} }],
      }),
    );
    expect(cross.settings).toEqual([]);
  });

  it('offers encrypted localTransfer for manual skills on v2 peers and falls back to checklist on v1 peers', () => {
    const manualSkill = { name: 'handwritten', version: null, catalogScope: null, origin: null, enabled: true };
    const v2 = buildSetupPlan(planInputs({ snapshot: snapshot({ transfer: 2, skills: [manualSkill] }) }));
    expect(v2.skills).toEqual([
      { key: 'skill:handwritten', name: 'handwritten', version: null, catalogScope: null, enabledOnSource: true, state: 'ready', localTransfer: true },
    ]);
    expect(v2.checklist.some((item) => item.kind === 'skill-manual')).toBe(false);

    const v1 = buildSetupPlan(planInputs({ snapshot: snapshot({ transfer: 1, skills: [manualSkill] }) }));
    expect(v1.skills).toEqual([
      { key: 'skill:handwritten', name: 'handwritten', version: null, catalogScope: null, enabledOnSource: true, state: 'unavailable', reason: 'local-only' },
    ]);
    expect(v1.checklist).toContainEqual({
      id: 'skill-manual:handwritten',
      kind: 'skill-manual',
      label: 'handwritten',
      ref: 'handwritten',
    });
  });

  it('accepts newly added portable renderer prefs while still dropping hardware/display ids', () => {
    const plan = buildSetupPlan(
      planInputs({
        snapshot: snapshot({
          rendererPrefs: {
            'sidebar.cardMode': 'compact',
            'notifications.agentIslandLiveActivity': 'true',
            'notifications.agentIslandDisplayTarget': 'display-1234',
          },
        }),
      }),
    );
    expect(plan.rendererPrefs?.values).toEqual({
      'sidebar.cardMode': 'compact',
      'notifications.agentIslandLiveActivity': 'true',
    });
  });

  it('emits provider-sign-in for unconnected builtinOAuthProviders, routes legacy xai to sign-in, and separates android-automation', () => {
    const plan = buildSetupPlan(
      planInputs({
        snapshot: snapshot({
          builtinTools: [
            { id: 'computer', enabled: true },
            { id: 'android', enabled: true },
          ],
          hints: {
            builtinKeys: ['xai', 'gemini'],
            builtinOAuthProviders: [
              { id: 'anthropic', name: 'Claude' },
              { id: 'openai', name: 'OpenAI' },
            ],
            imChannels: [],
            sshHostCount: 0,
          },
        }),
        connectedBuiltinOAuthIds: new Set(['openai']),
      }),
    );
    expect(plan.checklist).toContainEqual({
      id: 'android-automation',
      kind: 'android-automation',
      label: 'android',
      ref: 'android',
    });
    expect(plan.checklist).toContainEqual({
      id: 'computer-use',
      kind: 'computer-use',
      label: 'computer',
      ref: 'computer',
    });
    expect(plan.checklist).toContainEqual({
      id: 'provider-sign-in:anthropic',
      kind: 'provider-sign-in',
      label: 'Claude',
      ref: 'anthropic',
    });
    expect(plan.checklist).toContainEqual({
      id: 'provider-sign-in:xai',
      kind: 'provider-sign-in',
      label: 'xAI',
      ref: 'xai',
    });
    expect(plan.checklist.some((item) => item.id === 'provider-sign-in:openai')).toBe(false);
    expect(plan.checklist.some((item) => item.id === 'builtin-key:xai')).toBe(false);
  });
});
