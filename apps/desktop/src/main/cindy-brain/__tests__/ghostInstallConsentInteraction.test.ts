import { describe, expect, it, vi } from 'vitest';

import type { GhostPermissionItem } from '../../../shared/ghost.js';
import type { GhostInstallConsentRequest } from '../../../shared/ghostInstallConsent.js';

vi.mock('../../i18n.desktop.js', () => ({ t: (key: string) => key }));

import {
  buildGhostInstallConsentInteraction,
  createTaskInstallConsentPrompt,
  renderGhostInstallConsentText,
} from '../ghostInstallConsentInteraction.js';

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
  // #9496: task/IM installation confirmation uses a separate text presenter.
  // Unit: one Host capability must be readable without changing its projection.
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

  // PR #12684 maintainer review (2026-11-25): task and IM cards name the repository a custom-market
  // package comes from. Before this change the line only had the market name. A malformed identity
  // never prints partial values; the line falls back to the market name.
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

  // PR #12731 maintainer review (06:33, item 2): an update whose actual source changed is confirmed
  // explicitly; the task / IM card says so even when no permission was added.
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

  // PR #12684 maintainer review (2026-11-25, item 2): an Agent-started custom-market install reaches the
  // phone as this task card; its input must carry the Host's structured source identity so the controller
  // can show the repository and refuse approval when it is missing. Before this change the input held only
  // ghost_id / version / operation.
  it('carries the origin and the custom-market source identity in the task card input', () => {
    const source = { kind: 'git' as const, repository: 'github.com/acme/plugins', ref: 'main', sourceId: SOURCE_ID };
    const custom = buildGhostInstallConsentInteraction('req-2',
      { ...INSTALL, origin: 'custom-market', originLabel: 'Acme', originSource: source }, translate);
    expect(custom.input).toEqual({ ghost_id: 'weather-chip', version: '1.0.0', operation: 'install', origin: 'custom-market', source });
    // Without a verifiable identity the card says so by omission; a malformed one never passes through.
    const missing = buildGhostInstallConsentInteraction('req-3', { ...INSTALL, origin: 'custom-market', originLabel: 'Acme' }, translate);
    expect(missing.input).toEqual({ ghost_id: 'weather-chip', version: '1.0.0', operation: 'install', origin: 'custom-market' });
    const malformed = buildGhostInstallConsentInteraction('req-4', { ...INSTALL, origin: 'custom-market',
      originSource: { kind: 'git', repository: 'github.com/acme/plugins' } as unknown as GhostInstallConsentRequest['originSource'] }, translate);
    expect(malformed.input).not.toHaveProperty('source');
  });

  // Phone request relayed for PR #12731: a collapsed task card shows only the first description line, so the
  // controller needs the source change as a field to show it without scrolling. Only a custom-market update
  // confirmed for a source change carries it; everything else omits it.
  // The phone uses this exact sample (byte for byte) in its own test of how it shows a Host-built card.
  // A source switch is confirmed like a first install (full permissions, contract V2.4b), hence operation 'install'.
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
    // A replacement with the Cindy market version (review 6055952481) carries it too, with wording that names no
    // repository; other origins never do.
    const marketReplacement = buildGhostInstallConsentInteraction('req-7', { initiator: 'agent', origin: 'market',
      originSourceChanged: true, facts: switched }, translate);
    expect(marketReplacement.input).toMatchObject({ operation: 'install', origin: 'market', originSourceChanged: true });
    expect(marketReplacement.description).toContain(translate('settings.ghosts.installConsent.marketSourceChanged'));
    // Review 6057084746: a local-folder market (or a missing identity) shows no repository, so the card text must
    // not ask to trust one; the input still flags the switch.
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

  // 生产入口与可观察结果：renderGhostInstallConsentText 在带 runningEngineTurnCount 的更新确认中输出运行中任务警告。
  // Bug／规则依据：2026-12-02 实机故障（任务确认卡与远端通道需与桌面弹窗同步提示活跃引擎任务会被中断）。
  // 现有覆盖缺口：既有测试未覆盖 runningEngineTurnCount 字段的文本渲染。
  // 最小失败输入与 tier：unit，带 runningEngineTurnCount: 2 的更新请求。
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
});
