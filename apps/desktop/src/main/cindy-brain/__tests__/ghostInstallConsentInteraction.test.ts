import { describe, expect, it, vi } from 'vitest';
import { PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE } from '@cindy/maker-shared/interaction';

import { ghostPermissionItems, type InstalledGhost, type GhostPermissionItem } from '../../../shared/ghost.js';
import type { GhostInstallConsentRequest } from '../../../shared/ghostInstallConsent.js';

vi.mock('../../i18n.desktop.js', () => ({ t: (key: string) => key }));

import {
  buildGhostInstallConsentInteraction,
  createTaskInstallConsentPrompt,
  renderGhostInstallConsentText,
} from '../ghostInstallConsentInteraction.js';

import { createPluginResourceProjection } from '../pluginResourceProjection.js';
import { createMainI18n } from '../../i18n.js';

const HOST: GhostPermissionItem = {
  key: 'network:host:api.weather.test',
  kind: 'network',
  labelKey: 'networkHost',
  labelArgs: { host: 'api.weather.test' },
};

const OAUTH: GhostPermissionItem = {
  key: 'network:secret:github',
  kind: 'network',
  labelKey: 'networkSecretOauth',
  labelArgs: { name: 'GitHub', host: 'github.com' },
  detailKey: 'networkSecretOauthDetail',
  detail: 'repo\nread:user',
};

const STRINGS: Record<string, string> = {
  'settings.ghosts.installConsent.installTitle': 'Install {{name}}?',
  'settings.ghosts.installConsent.updateTitle': 'Update {{name}}?',
  'settings.ghosts.installConsent.installMeta': 'v{{version}} · {{source}}',
  'settings.ghosts.installConsent.updateMeta': 'v{{from}} → v{{to}} · {{source}}',
  'settings.ghosts.installConsent.installDescription': 'Confirm to install.',
  'settings.ghosts.installConsent.updateDescription': 'Needs more permissions.',
  'settings.ghosts.installConsent.grantsTitle': 'It will have:',
  'settings.ghosts.installConsent.addedTitle': 'Added:',
  'settings.ghosts.installConsent.unchangedCount': 'Unchanged: {{count}}',
  'settings.ghosts.installConsent.originMarket': 'From market',
  'settings.ghosts.installConsent.originForge': 'Local plugin',
  'settings.ghosts.installConsent.initiatedByAgent': 'Agent · {{origin}}',
  'settings.ghosts.installConsent.originCustomMarket': 'From custom market {{name}}',
  'settings.ghosts.installConsent.originRepository': 'Repository {{repository}}',
  'settings.ghosts.installConsent.originRepositoryRef': 'Repository {{repository}} ({{ref}})',
  'settings.ghosts.installConsent.originLocalFolder': 'Local folder',
  'settings.ghosts.installConsent.runningEngineTasksWarning': 'Active engine tasks: {{count}}.',
  'settings.ghosts.perm.networkHost': 'Reach {{host}}',
  'settings.ghosts.perm.networkSecretOauth': 'Connect {{name}} ({{host}})',
  'settings.ghosts.perm.networkSecretOauthDetail': 'Requested scopes:',
};
const translate = (key: string) => STRINGS[key] ?? key;
const SOURCE_ID = 'AbCdEfGhIjKlMnOpQrStUv';

const INSTALL: Omit<GhostInstallConsentRequest, 'requestId'> = {
  initiator: 'agent',
  origin: 'market',
  facts: { kind: 'install', ghostId: 'weather-chip', name: 'Weather', version: '1.0.0', permissions: [HOST] },
};

describe('plugin install confirmation card', () => {
  it('keeps the exact permissions of declared native pages and notifications in consent and plugin details', async () => {
    const page = { title: 'Board', html: 'board.html' };
    const ghost: InstalledGhost = { dir: '/fixture/board', enabled: true, approval: { state: 'approved', revision: '1' },
      manifest: { schemaVersion: 3, id: 'board', kind: 'chip', name: 'Board', entry: 'main.js', version: '1',
        panel: page, mainView: page, taskView: page, notify: true } };
    const { t } = createMainI18n(() => ['en']);
    const projection = createPluginResourceProjection({ list: () => [ghost], find: () => ghost,
      revision: () => '1', unread: () => null, translate: t, pages: false, showLocation: false });
    const detail = await projection.get({ controllerDeviceId: 'viewer' }, {
      ref: { collectionId: 'plugins', kind: 'plugin', id: 'board' }, client: { protocolVersion: 1, primitives: [], locale: 'en' },
    });
    const consent = renderGhostInstallConsentText({ ...INSTALL, facts: {
      kind: 'install', ghostId: 'board', name: 'Board', version: '1', permissions: ghostPermissionItems(ghost.manifest),
    } }, key => t(key, 'en'));
    const expected = [
      ['Panel “Board” · shown in the sidebar', ''],
      ["Can add a “Board” entry to Cindy's left navigation", 'Opening it displays the main view in the plugin sandbox and does not grant file, network, or credential access.'],
      ["Session page “Board” · opens in the session's sidebar", 'The tab follows the session and opens in the plugin sandbox; it does not grant file, network, or credential access.'],
      ['Can show system tips (light banner at the top of the screen)', 'Tip text is provided by this plugin and labeled with its name; tips fade automatically and never block your work.'],
    ];
    const capabilities = detail.blocks?.find(block => block.id === 'capabilities')?.data;
    for (const [title, description] of expected) {
      expect(capabilities).toMatchObject({
        permissions: expect.arrayContaining([expect.objectContaining({ title, description })]),
      });
      expect(consent.description.split('• ').slice(1).map(section => section.trimEnd())).toContain(
        description ? title + '\n  ' + description : title);
    }
  });

  it.each([
    ['a public market plugin', { pluginScope: 'public' as const },
      'Uses your Cindy identity: gives the plugin\'s backend a fixed ID specific to this plugin', true],
    ['an organization market plugin', { pluginScope: 'organization' as const, installationSource: { kind: 'market' as const } },
      'Will use your Cindy organization identity as the credential “Cindy identity”', false],
    ['a market plugin from a sender that does not know scopes', { installationSource: { kind: 'market' as const } },
      'Will use your Cindy organization identity as the credential “Cindy identity”', false],
    ['a Forge copy into an enterprise space', { origin: 'forge' as const, pluginScope: 'organization' as const,
      installationSource: { kind: 'local' as const }, target: { namespace: 'acme', sourceChanged: false, otherCopies: 0 } },
    'Will use your Cindy organization identity as the credential “Cindy identity”', false],
    ['a personal Forge debug copy', { origin: 'forge' as const, pluginScope: 'public' as const,
      installationSource: { kind: 'local' as const }, target: { namespace: 'local', sourceChanged: false, otherCopies: 0 } },
    'Uses your Cindy identity: gives the plugin\'s backend a fixed ID specific to this plugin', true],
  ])('words the Cindy identity of %s by its scope in the task card', (_name, scope, wording, personalInfoClaim) => {
    const identity: GhostPermissionItem = { key: 'network:secret:cindy_identity:oidc-token', kind: 'network',
      labelKey: 'networkSecretOrganizationIdentity', labelArgs: { name: 'Cindy identity' },
      detailKey: 'networkSecretOrganizationIdentityDetail' };
    const { t } = createMainI18n(() => ['en']);
    const text = renderGhostInstallConsentText({ ...INSTALL, ...scope, facts: { ...INSTALL.facts, kind: 'install', permissions: [identity] } },
      key => t(key, 'en'));
    expect(text.description).toContain(wording);
    expect(text.description).not.toContain('api.example.com');
    expect(text.description.includes('does not include contact details')).toBe(personalInfoClaim);
  });

  it.each([
    ['a public market install', { installationSource: { kind: 'market' as const } }, 'a fixed ID specific to this plugin'],
    ['an organization install', { installationSource: { kind: 'organization' as const, namespace: 'acme' } },
      'Will use your Cindy organization identity as the credential “Cindy identity”'],
    ['a Forge copy whose account is unknown to the viewer', { installationSource: { kind: 'local' as const }, namespace: 'local',
      publishingSource: { kind: 'local' as const, source: 'agent-forge' as const } },
    'Will use your Cindy organization identity as the credential “Cindy identity”'],
    ['a Forge copy in an enterprise space', { installationSource: { kind: 'local' as const }, namespace: 'acme',
      publishingSource: { kind: 'local' as const, source: 'agent-forge' as const } },
    'Will use your Cindy organization identity as the credential “Cindy identity”'],
    ['an unverified install', { installationSource: { kind: 'unknown' as const } },
      'Will use your Cindy organization identity as the credential “Cindy identity”'],
  ])('words the Cindy identity in the remote plugin detail of %s', async (_name, source, wording) => {
    const ghost: InstalledGhost = { dir: '/fixture/identity', enabled: true, approval: { state: 'approved', revision: '1' }, ...source,
      manifest: { schemaVersion: 3, id: 'identity', kind: 'chip', name: 'Identity', entry: 'main.js', version: '1',
        network: { hosts: ['api.example.com'], secrets: [{ key: 'cindy_identity', label: 'Cindy identity', source: 'oidc-token',
          inject: { header: 'Authorization', format: 'Bearer {value}', hosts: ['api.example.com'] } }] } } };
    const { t } = createMainI18n(() => ['en']);
    const projection = createPluginResourceProjection({ list: () => [ghost], find: () => ghost,
      revision: () => '1', unread: () => null, translate: t, pages: false, showLocation: false });
    const detail = await projection.get({ controllerDeviceId: 'viewer' }, {
      ref: { collectionId: 'plugins', kind: 'plugin', id: 'identity' }, client: { protocolVersion: 1, primitives: [], locale: 'en' },
    });
    const capabilities = JSON.stringify(detail.blocks?.find(block => block.id === 'capabilities')?.data);
    expect(capabilities).toContain(wording);
    const permissions = (detail.blocks?.find(block => block.id === 'capabilities')?.data as
      { permissions: { title: string; description: string }[] }).permissions;
    const identityRow = permissions.find(permission => permission.title.includes(wording));
    expect(identityRow?.description).toBeTruthy();
    expect(identityRow?.description).not.toContain('api.example.com');
    expect(capabilities.includes('does not include contact details')).toBe(wording === 'a fixed ID specific to this plugin');
  });

  it('renders the enterprise identity row exactly as main did', () => {
    const identity: GhostPermissionItem = { key: 'network:secret:cindy_identity:oidc-token', kind: 'network',
      labelKey: 'networkSecretOrganizationIdentity', labelArgs: { name: 'Cindy 身份' },
      detailKey: 'networkSecretOrganizationIdentityDetail' };
    const { t } = createMainI18n(() => ['zh-CN']);
    const text = renderGhostInstallConsentText({ ...INSTALL, pluginScope: 'organization', facts: { ...INSTALL.facts, kind: 'install', permissions: [identity] } },
      key => t(key, 'zh-CN'));
    expect(text.description).toContain('• 将使用你的 Cindy 企业身份作为凭证「Cindy 身份」\n'
      + '  Cindy 会按需签发短时身份断言，仅由主机发送给明确列出的服务域名；插件代码无法读取或保存令牌。');
  });

  it('renders host permissions as readable text in task installation confirmation', () => {
    const permission: GhostPermissionItem = { key: 'ui:host:capability:draft', kind: 'panel', labelKey: 'uiHost',
      detailKey: 'uiHostAccess', detailArgs: { subject: 'capability:draft', access: 'draft' } };
    const before = JSON.stringify(permission);
    const text = renderGhostInstallConsentText({ ...INSTALL, facts: { ...INSTALL.facts,
      kind: 'install', permissions: [permission] } }, key => key === 'settings.ghosts.perm.hostUi.capabilities.draft'
      ? 'Read and edit the message draft' : translate(key));
    expect(text.description).toContain('Read and edit the message draft');
    expect(text.description).not.toContain('capability:draft');
    expect(JSON.stringify(permission)).toBe(before);
  });
  it('renders the source on the first line and the permission list below', () => {
    expect(renderGhostInstallConsentText(INSTALL, translate)).toEqual({
      title: 'Install Weather?',
      description: 'v1.0.0 · Agent · From market\nConfirm to install.\nIt will have:\n• Reach api.weather.test',
    });
  });

  it.each([
    [{ kind: 'git', repository: 'github.com/acme/plugins', sourceId: SOURCE_ID }, 'From custom market Acme · Repository github.com/acme/plugins'],
    [{ kind: 'git', repository: 'github.com/acme/plugins', ref: 'main', sourceId: SOURCE_ID }, 'From custom market Acme · Repository github.com/acme/plugins (main)'],
    [{ kind: 'local', sourceId: SOURCE_ID }, 'From custom market Acme · Local folder'],
    [undefined, 'From custom market Acme'],
    [{ kind: 'git', repository: 'https://ghp_SECRET@github.com/acme/plugins', sourceId: SOURCE_ID }, 'From custom market Acme'],
    [{ kind: 'git', repository: 'github.com/acme/plugins' }, 'From custom market Acme'],
  ] as const)('names the custom-market repository on the source line (%o)', (originSource, line) => {
    const request = { ...INSTALL, origin: 'custom-market' as const, originLabel: 'Acme',
      ...(originSource ? { originSource: originSource as GhostInstallConsentRequest['originSource'] } : {}) };
    expect(renderGhostInstallConsentText({ ...request, initiator: 'user' }, translate).description.split('\n')[0])
      .toBe(`v1.0.0 · ${line}`);
    expect(renderGhostInstallConsentText(request, translate).description.split('\n')[0]).toBe(`v1.0.0 · Agent · ${line}`);
  });

  it.each([
    ['custom-market', undefined, 'settings.ghosts.installConsent.customMarketSourceNotice'],
    ['local-file', undefined, 'settings.ghosts.installConsent.localFileSourceNotice'],
    ['market', true, 'settings.ghosts.market.communityDisclaimer'],
  ] as const)('puts the %s source notice before the permission list', (origin, communityMarket, key) => {
    const notice = 'Review the source before installing.';
    const text = renderGhostInstallConsentText({ ...INSTALL, origin, communityMarket }, name =>
      name === key ? notice : translate(name),
    );
    expect(text.description.split('\n').slice(1)).toEqual([
      'Confirm to install.', notice, 'It will have:', '• Reach api.weather.test',
    ]);
  });

  it('shows only what changes for an update', () => {
    const text = renderGhostInstallConsentText(
      {
        initiator: 'agent',
        origin: 'forge',
        facts: {
          kind: 'update', ghostId: 'weather-chip', name: 'Weather', version: '2.0.0',
          previousVersion: '1.0.0', added: [HOST], removed: [], unchangedCount: 2,
          builtinOauthClientChanged: false,
        },
      },
      translate,
    );
    expect(text.title).toBe('Update Weather?');
    expect(text.description.split('\n')).toEqual([
      'v1.0.0 → v2.0.0 · Agent · Local plugin',
      'Needs more permissions.',
      'Added:',
      '• Reach api.weather.test',
      'Unchanged: 2',
    ]);
  });

  it('says the source changed on a custom-market update confirmed for a source switch', () => {
    const text = renderGhostInstallConsentText({
      initiator: 'user', origin: 'custom-market', originLabel: 'Acme', originSourceChanged: true,
      originSource: { kind: 'git', repository: 'github.com/acme/plugins', sourceId: SOURCE_ID },
      facts: { kind: 'update', ghostId: 'weather-chip', name: 'Weather', version: '2.0.0', previousVersion: '1.0.0',
        added: [], removed: [], unchangedCount: 1, builtinOauthClientChanged: false },
    }, (key) => key === 'settings.ghosts.installConsent.originSourceChanged' ? 'Source changed.' : translate(key));
    expect(text.description.split('\n').slice(0, 3)).toEqual([
      'v1.0.0 → v2.0.0 · From custom market Acme · Repository github.com/acme/plugins',
      'Source changed.',
      'Needs more permissions.',
    ]);
  });

  it('includes host detail keys and author detail such as OAuth scopes', () => {
    const text = renderGhostInstallConsentText(
      {
        initiator: 'agent',
        origin: 'market',
        facts: {
          kind: 'update',
          ghostId: 'weather-chip',
          name: 'Weather',
          version: '2.0.0',
          previousVersion: '1.0.0',
          added: [OAUTH],
          removed: [],
          unchangedCount: 0,
          builtinOauthClientChanged: false,
        },
      },
      translate,
    );
    expect(text.description.split('\n')).toEqual([
      'v1.0.0 → v2.0.0 · Agent · From market',
      'Needs more permissions.',
      'Added:',
      '• Connect GitHub (github.com)',
      '  Requested scopes:',
      '  repo',
      '  read:user',
    ]);
  });

  it('is a host-owned permission request without session-wide allow suggestions', () => {
    const request = buildGhostInstallConsentInteraction('req-1', INSTALL, translate);
    expect(request).toMatchObject({
      kind: 'permission',
      requestId: 'req-1',
      toolName: 'cindy.plugin.install',
      input: { ghost_id: 'weather-chip', version: '1.0.0', operation: 'install', origin: 'market' },
      metadata: { hostOwnedConfirmation: 'plugin_install' },
    });
    expect(request.input).not.toHaveProperty('source');
    expect(request.suggestions).toBeUndefined();
  });

  it('carries the origin and the custom-market source identity in the task card input', () => {
    const source = { kind: 'git' as const, repository: 'github.com/acme/plugins', ref: 'main', sourceId: SOURCE_ID };
    const custom = buildGhostInstallConsentInteraction('req-2',
      { ...INSTALL, origin: 'custom-market', originLabel: 'Acme', originSource: source }, translate);
    expect(custom.input).toEqual({ ghost_id: 'weather-chip', version: '1.0.0', operation: 'install', origin: 'custom-market', source });
    const missing = buildGhostInstallConsentInteraction('req-3', { ...INSTALL, origin: 'custom-market', originLabel: 'Acme' }, translate);
    expect(missing.input).toEqual({ ghost_id: 'weather-chip', version: '1.0.0', operation: 'install', origin: 'custom-market' });
    const malformed = buildGhostInstallConsentInteraction('req-4', { ...INSTALL, origin: 'custom-market',
      originSource: { kind: 'git', repository: 'github.com/acme/plugins' } as unknown as GhostInstallConsentRequest['originSource'] }, translate);
    expect(malformed.input).not.toHaveProperty('source');
  });

  const SOURCE_SWITCH_CARD_INPUT_SAMPLE = {
    ghost_id: 'weather-chip',
    version: '2.0.0',
    operation: 'install',
    origin: 'custom-market',
    source: { kind: 'git', repository: 'github.com/acme/plugins', ref: 'main', sourceId: 'AbCdEfGhIjKlMnOpQrStUv' },
    originSourceChanged: true,
  };
  it('marks a custom-market update confirmed for a source change in the task card input', () => {
    const source = { kind: 'git' as const, repository: 'github.com/acme/plugins', ref: 'main', sourceId: 'AbCdEfGhIjKlMnOpQrStUv' };
    const update = {
      kind: 'update' as const, ghostId: 'weather-chip', name: 'Weather', version: '2.0.0', previousVersion: '1.0.0',
      added: [], removed: [], unchangedCount: 1, builtinOauthClientChanged: false,
    };
    const switched = { kind: 'install' as const, ghostId: 'weather-chip', name: 'Weather', version: '2.0.0', permissions: [] };
    const changed = buildGhostInstallConsentInteraction('req-5', { initiator: 'agent', origin: 'custom-market',
      originLabel: 'Acme', originSource: source, originSourceChanged: true, facts: switched }, translate);
    expect(changed.description).toContain(translate('settings.ghosts.installConsent.originSourceChanged'));
    expect(changed.input).toEqual(SOURCE_SWITCH_CARD_INPUT_SAMPLE);
    expect(JSON.stringify(changed.input)).toBe(JSON.stringify(SOURCE_SWITCH_CARD_INPUT_SAMPLE));
    const sameSource = buildGhostInstallConsentInteraction('req-6', { initiator: 'agent', origin: 'custom-market',
      originLabel: 'Acme', originSource: source, facts: update }, translate);
    expect(sameSource.input).not.toHaveProperty('originSourceChanged');
    const marketReplacement = buildGhostInstallConsentInteraction('req-7', { initiator: 'agent', origin: 'market',
      originSourceChanged: true, facts: switched }, translate);
    expect(marketReplacement.input).toMatchObject({ operation: 'install', origin: 'market', originSourceChanged: true });
    expect(marketReplacement.description).toContain(translate('settings.ghosts.installConsent.marketSourceChanged'));
    for (const originSource of [{ kind: 'local' as const, sourceId: SOURCE_ID }, undefined]) {
      const card = buildGhostInstallConsentInteraction('req-9', { initiator: 'agent', origin: 'custom-market',
        originLabel: 'Acme', ...(originSource ? { originSource } : {}), originSourceChanged: true, facts: switched }, translate);
      expect(card.input).toMatchObject({ originSourceChanged: true });
      expect(card.description).toContain(translate('settings.ghosts.installConsent.sourceChangedIsolated'));
      expect(card.description).not.toContain(translate('settings.ghosts.installConsent.originSourceChanged'));
    }
    const otherOrigin = buildGhostInstallConsentInteraction('req-8', { initiator: 'agent', origin: 'local-file',
      originSourceChanged: true, facts: update }, translate);
    expect(otherOrigin.input).not.toHaveProperty('originSourceChanged');
  });

  it('includes the running-engine-tasks warning in task card text when active turns exist', () => {
    const text = renderGhostInstallConsentText(
      {
        initiator: 'agent',
        origin: 'market',
        runningEngineTurnCount: 2,
        facts: {
          kind: 'update',
          ghostId: 'cindy-antigravity-acp',
          name: 'Antigravity',
          version: '0.7.13',
          previousVersion: '0.7.12',
          added: [],
          removed: [],
          unchangedCount: 1,
          builtinOauthClientChanged: false,
        },
      },
      translate,
    );
    expect(text.description).toContain('Active engine tasks: 2.');
  });
});

describe('createTaskInstallConsentPrompt', () => {
  const task = { sessionId: 'session-1', sessionInstanceId: 'instance-1' };

  it('maps allow and deny from the task card', async () => {
    const allow = createTaskInstallConsentPrompt(task, async () => ({ kind: 'permission', behavior: 'allow' }));
    await expect(allow(INSTALL)).resolves.toBe(true);
    const deny = createTaskInstallConsentPrompt(task, async () => ({
      kind: 'permission', behavior: 'deny', reason: 'User denied',
    }));
    await expect(deny(INSTALL)).resolves.toBe(false);
  });

  it('sends the confirmation card to the calling task', async () => {
    const requester = vi.fn(async () => ({ kind: 'permission' as const, behavior: 'allow' as const }));
    await createTaskInstallConsentPrompt(task, requester)(INSTALL);
    expect(requester).toHaveBeenCalledWith(
      'session-1',
      'instance-1',
      expect.objectContaining({ toolName: 'cindy.plugin.install' }),
      expect.any(AbortSignal),
    );
  });

  it('fails closed when the card never reached the user', async () => {
    await expect(createTaskInstallConsentPrompt(null, vi.fn())(INSTALL)).rejects.toThrow();
    await expect(createTaskInstallConsentPrompt(task, undefined)(INSTALL)).rejects.toThrow();
    await expect(createTaskInstallConsentPrompt(task, async () => null)(INSTALL)).rejects.toThrow();
    await expect(
      createTaskInstallConsentPrompt(task, async () => ({
        kind: 'permission', behavior: 'deny', reason: 'no_interaction_route',
      }))(INSTALL),
    ).rejects.toThrow();
  });

  it('attaches Forge always-allow suggestion only when requested and returns alwaysAllowForge or recheck', async () => {
    const forgeRequest: Omit<GhostInstallConsentRequest, 'requestId'> = {
      ...INSTALL,
      origin: 'forge',
      allowAlwaysForForge: true,
    };
    const interaction = buildGhostInstallConsentInteraction('req-1', forgeRequest, (k) => k);
    expect(interaction.suggestions).toEqual([PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE]);
    expect(buildGhostInstallConsentInteraction('req-2', { ...INSTALL, allowAlwaysForForge: true }, (k) => k).suggestions).toBeUndefined();

    const alwaysAllowPrompt = createTaskInstallConsentPrompt(task, async () => ({
      kind: 'permission',
      behavior: 'allow',
      permissionUpdates: [PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE],
    }));
    await expect(alwaysAllowPrompt.requestOutcome!(forgeRequest)).resolves.toEqual({
      approved: true,
      alwaysAllowForge: true,
    });
    await expect(alwaysAllowPrompt.requestOutcome!(INSTALL)).resolves.toBe(true);

    const recheckController = new AbortController();
    const pendingPrompt = createTaskInstallConsentPrompt(task, (_sid, _iid, _req, combinedSignal) =>
      new Promise((resolve) => {
        combinedSignal.addEventListener('abort', () => {
          resolve({ kind: 'permission', behavior: 'allow', reason: 'forge_always_allow_recheck' });
        }, { once: true });
      }));
    const pendingOutcome = pendingPrompt.requestOutcome!(forgeRequest, recheckController.signal);
    recheckController.abort('forge_always_allow_recheck');
    await expect(pendingOutcome).resolves.toBe('recheck');

    const deniedRecheckController = new AbortController();
    const deniedPrompt = createTaskInstallConsentPrompt(task, async () => {
      deniedRecheckController.abort('forge_always_allow_recheck');
      return { kind: 'permission', behavior: 'deny', reason: 'User denied' };
    });
    await expect(deniedPrompt.requestOutcome!(forgeRequest, deniedRecheckController.signal)).resolves.toBe(false);
  });
});
