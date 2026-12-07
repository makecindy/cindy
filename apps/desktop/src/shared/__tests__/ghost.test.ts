import { describe, expect, it } from 'vitest';
import {
  GHOST_CONNECTION_SOURCES as PROTOCOL_CONNECTION_SOURCES,
  GHOST_RUNTIME_DEFAULT_ON_HOOKS as PROTOCOL_RUNTIME_DEFAULT_ON_HOOKS,
  GHOST_SECRET_SOURCES as PROTOCOL_SECRET_SOURCES,
  GHOST_SUBSCRIBE_TOPICS as PROTOCOL_SUBSCRIBE_TOPICS,
  validateGhostManifest as validateProtocolManifest,
  validateStoredGhostManifest as validateStoredProtocolManifest,
  type GhostHostUi,
} from '@cindy/plugin-protocol';
import { createGhostPageBridge } from '../ghostPageBridge';

// 测试价值：validateGhostManifest 的主视图图标提示须在安装解析后保留，
// 依据 plugin-security-and-authoring §6 的双解析器契约；既有 icon 用例未覆盖 preferredIcon。
// 最小输入：mainView.preferredIcon='future-icon'；非字符串应忽略而保留兼容 icon。
// tier=unit，纯内存解析，无新增资源。单文件实测耗时 1.01s。
it.each([2, 3])('preserves preferred navigation icons and ignores malformed hints in schema v%s', schemaVersion => {
  const base = {
    schemaVersion, minCindyVersion: '0.1.61', id: 'icon-hint', name: 'Icon hint',
    version: '1.0.0', entry: 'index.js',
    ...(schemaVersion === 2 ? { slots: ['main-view'] } : {}),
  };
  for (const preferredIcon of ['podcast', 'future-icon', undefined, 42, null, {}]) {
    const mainView = { html: 'view.html', icon: 'globe', preferredIcon };
    const result = validateGhostManifest({ ...base, mainView });
    expect(result).toMatchObject({ ok: true, manifest: { mainView: { html: 'view.html', icon: 'globe' } } });
    if (!result.ok) throw new Error(result.reason);
    if (typeof preferredIcon === 'string') {
      expect(result.manifest.mainView?.preferredIcon).toBe(preferredIcon);
    } else {
      expect(result.manifest.mainView).not.toHaveProperty('preferredIcon');
    }
  }
});

// Host groups are separate install permissions; unknown groups never become permissions.
it('validates and projects each host tool group independently in both manifest readers', () => {
  const base = { schemaVersion: 3, minCindyVersion: '0.1.0', id: 'host-tools', name: 'Host tools', version: '1.0.0', entry: 'main.js' };
  const agent = { hostTools: ['history', 'scheduler', 'terminal', 'future-group'] };
  for (const validate of [validateGhostManifest, validateProtocolManifest]) {
    const result = validate({ ...base, agent });
    expect(result).toMatchObject({ ok: true, manifest: { agent } });
    for (const hostTools of ['history', [3], [null], {}]) expect(validate({ ...base, agent: { hostTools } }).ok).toBe(false);
  }
  const before = validateGhostManifest({ ...base, agent: { hostTools: ['history'] } });
  const after = validateGhostManifest({ ...base, agent });
  if (!before.ok || !after.ok) throw new Error('invalid fixture');
  expect(ghostPermissionItems(after.manifest).filter(item => item.key.startsWith('agent:host-tools:')).map(item => item.key))
    .toEqual(['agent:host-tools:history', 'agent:host-tools:scheduler', 'agent:host-tools:terminal']);
  // A command-capable plugin must not be described as unable to access local files.
  expect(ghostPermissionItems(after.manifest).find(item => item.kind === 'code')?.detailKey).toBe('codeDetailTerminal');
  expect(diffGhostPermissionItems(before.manifest, after.manifest).added.map(item => item.key)).toEqual(['agent:host-tools:scheduler', 'agent:host-tools:terminal', 'code']);
});

// User decision 2026-11-18: `imEntrance` only lists a plugin on the IM bots page. Both manifest readers
// must agree, it needs the task/target declarations it relies on, and adding it in an update must not
// add a permission prompt (existing installs keep working). Minimal inputs: with/without tasks+targets.
it('accepts imEntrance only with tasks and targets, in both readers, without a new permission', () => {
  const base = { schemaVersion: 3, minCindyVersion: '0.1.0', id: 'im-plugin', name: 'IM plugin', version: '1.0.0', entry: 'main.js',
    agent: { tasks: true, targets: true } };
  for (const validate of [validateGhostManifest, validateProtocolManifest]) {
    expect(validate({ ...base, imEntrance: true })).toMatchObject({ ok: true, manifest: { imEntrance: true } });
    for (const invalid of [{ imEntrance: 'yes' }, { imEntrance: true, agent: { tasks: true } }])
      expect(validate({ ...base, ...invalid }).ok).toBe(false);
  }
  for (const validate of [validateInstalledGhostManifest, validateStoredGhostManifest, validateStoredProtocolManifest]) {
    // PR #11208 unit regression: former extension values survive stored validation.
    const historical = { internal: 'legacy' };
    expect(validate({ ...base, imEntrance: historical })).toMatchObject({ ok: true, manifest: { imEntrance: historical } });
    expect(validate({ ...base, imEntrance: true, agent: { tasks: true } })).toMatchObject({ ok: true, manifest: { imEntrance: true } });
  }
  const before = validateGhostManifest(base);
  const after = validateGhostManifest({ ...base, imEntrance: true });
  if (!before.ok || !after.ok) throw new Error('invalid fixture');
  expect(before.manifest).not.toHaveProperty('imEntrance');
  expect(diffGhostPermissionItems(before.manifest, after.manifest).added).toEqual([]);
});

// 测试价值：协议正本与 Desktop 镜像对网络凭证预算必须同步（plugin-security §6）；
// 网页搜索插件接入第 5 个自备 provider 时靠这次上限调整放行。
// 最小输入：同一清单分别声明 4/6/7 条 secrets；tier=unit，纯内存解析。
it('keeps the Desktop and protocol network secret budgets in sync', () => {
  const secrets = (count: number) => Array.from({ length: count }, (_, index) => ({
    key: `provider_key_${index}`,
    label: `Provider ${index}`,
    inject: { header: 'X-Api-Key', format: '{value}', hosts: ['api.example.com'] },
  }));
  const base = {
    schemaVersion: 3, minCindyVersion: '0.1.64', id: 'secret-budget', name: 'Secret budget',
    version: '1.0.0', kind: 'chip', entry: 'main.js', settingsHtml: 'settings.html',
  };
  for (const count of [4, 6]) {
    const manifest = { ...base, network: { hosts: ['api.example.com'], secrets: secrets(count) } };
    expect(validateGhostManifest(manifest), String(count)).toMatchObject({ ok: true });
    expect(validateProtocolManifest(manifest), String(count)).toMatchObject({ ok: true });
  }
  const over = { ...base, network: { hosts: ['api.example.com'], secrets: secrets(7) } };
  expect(validateGhostManifest(over)).toMatchObject({ ok: false, reason: expect.stringContaining('1–6 条') });
  expect(validateProtocolManifest(over)).toMatchObject({ ok: false, reason: expect.stringContaining('1–6 条') });
});

// 第23项：HTTPS 域名旧批准不能变成 HTTP 或自定义端口批准；双 validator 与权限 diff 共用真实入口。
it('keeps exact-origin network permissions separate from existing HTTPS domain approvals', () => {
  const base = { schemaVersion: 3, minCindyVersion: '0.1.0', id: 'local-service', name: 'Local service', version: '1.0.0', kind: 'chip', entry: 'main.js' };
  const oldNetwork = { hosts: ['*.example.com'] }, newNetwork = { hosts: ['http://api.example.com', 'https://api.example.com:8443'] };
  for (const validate of [validateGhostManifest, validateProtocolManifest]) {
    const result = validate({ ...base, network: newNetwork });
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, manifest: { network: newNetwork } });
  }
  const before = validateGhostManifest({ ...base, network: oldNetwork });
  const after = validateGhostManifest({ ...base, network: newNetwork });
  if (!before.ok || !after.ok) throw new Error('invalid fixture');
  expect(ghostNetworkAuthorizationWithinCap(before.manifest, after.manifest)).toBe(false);
  expect(diffGhostPermissionItems(before.manifest, after.manifest).added.map(item => item.key))
    .toEqual(['network:host:http://api.example.com', 'network:host:https://api.example.com:8443']);
  expect(unreviewedGhostPermissionItems(before.manifest, undefined, after.manifest).map(item => item.key))
    .toEqual(['network:host:http://api.example.com', 'network:host:https://api.example.com:8443']);
});

import {
  GHOST_CARD_ACTION_ID_RE,
  GHOST_CINDY_DEPOSIT_QUOTA_BYTES,
  GHOST_CINDY_EMBED_MAX_TEXTS,
  GHOST_CONNECTION_SOURCES,
  GHOST_MANIFEST_SUMMARY_MAX_CHARS,
  GHOST_MAIN_VIEW_ICONS,
  GHOST_RUNTIME_DEFAULT_ON_HOOKS,
  GHOST_SECRET_SOURCES,
  GHOST_SUBSCRIBE_TOPICS,
  changedBuiltinOauthClientSecretKeys,
  deriveGhostSessionContext,
  toGhostSessionContextSnapshot,
  diffGhostPermissionItems,
  ghostAppContextLocale,
  ghostAppContextLanguages,
  ghostContentKeys,
  getApprovedGhostHostUi,
  ghostRequiresCindyAccount,
  ghostExternalLinkUrls,
  ghostLocalePathFor,
  ghostNetworkAuthorizationWithinCap,
  ghostNodeSecretAuthorizationWithinCap,
  ghostSetupAuthorizationWithinCap,
  ghostSettingsUiWithinCap,
  ghostSubscribeAuthorizationWithinCap,
  ghostToolParametersWithinCap,
  ghostBrowserExtensionWithinCap,
  ghostUnknownV3FieldsWithinCap,
  ghostNetworkHostMatches,
  ghostPanelKind,
  ghostPanelLoopbackEmbedAllowed,
  ghostPermissionBaselineKey,
  ghostPreviewUrlAllowed,
  parseGhostNodeChildToHostMessage,
  ghostPartition,
  ghostPermissionItems,
  ghostPermissionProjectionFingerprint,
  unreviewedGhostPermissionItems,
  ghostWebviewEntryPaths,
  isGhostCallToolName,
  isValidGhostId,
  isValidNewGhostId,
  isOfficialGhostId,
  isValidGhostNetworkHostPattern,
  parseGhostPartition,
  resolveGhostManifestLocale,
  validateGhostManifest,
  validateGhostManifestLocaleResource,
  validateInstalledGhostManifest,
  validateStoredGhostManifest,
  validateNormalizedGhostManifest,
  withGhostResolvedLocale,
  type GhostManifest,
  type InstalledGhost,
} from '../ghost';

// Unit: mirror the protocol's stored compatibility at the Desktop production readers.
it.each([{}, [], ['rerank', 'rerank'], [42]])('keeps old capabilities beside malformed historical model APIs %j', models => {
  const raw = { schemaVersion: 3, minCindyVersion: '0.1.0', id: 'example', name: 'Example',
    version: '1', kind: 'chip', entry: 'main.js', cindy: { image: ['generate'], models } };
  expect(validateGhostManifest(raw).ok).toBe(false);
  for (const validate of [validateStoredGhostManifest, validateInstalledGhostManifest]) {
    const stored = validate(raw);
    expect(stored).toMatchObject({ ok: true, manifest: { cindy: { image: ['generate'] } } });
    if (stored.ok) {
      expect(stored.manifest.cindy?.models).toEqual(models);
      expect(ghostPermissionItems(stored.manifest).some(item => item.key.startsWith('cindy:models.'))).toBe(false);
    }
    expect(validate({ ...raw, cindy: { models } }).ok).toBe(true);
  }
});

// Unit: runtime projection follows installation authority; display projections stay read-only.
describe('installed Host UI', () => {
  // Unit: an accepted installation grants the current manifest, including old
  // receipts without per-Host grants; legacy page approval remains independent.
  it.each([undefined, [], ['obsolete-token']])('uses the installed manifest without a separate Host grant: %j', approvedHostUi => {
    const manifest = { schemaVersion: 3, id: 'example', name: 'Example', version: '1', kind: 'chip', entry: 'main.js',
      tools: [{ name: 'lookup', description: 'Lookup' }], mcpApps: { host: {
        capabilities: ['context', 'draft', 'appearance'],
        contributions: [{ id: 'lookup', title: 'Lookup', position: 'composer.completion', trigger: '@', tool: 'lookup' },
          { id: 'parse', title: 'Parse', position: 'composer.attachment', accept: { extensions: ['.pdf'] }, tool: 'lookup' },
          { id: 'future', title: 'Future', position: 'future.slot', tool: 'lookup' }],
        settings: [{ id: 'enabled', title: 'Enabled', type: 'boolean', default: true }],
        appearance: { fields: ['uiFont'] },
      } } } as GhostManifest;
    const ghost = { manifest, dir: '/fixture', enabled: true, approvedHostUi, approval: { state: 'approved', revision: 'one' } } as InstalledGhost;
    expect(getApprovedGhostHostUi(ghost)).toMatchObject({ capabilities: ['context', 'draft', 'appearance'],
      contributions: [{ id: 'lookup', trigger: '@' }, { id: 'parse', accept: { extensions: ['.pdf'] } }],
      settings: [{ id: 'enabled', type: 'boolean' }] });
    expect(getApprovedGhostHostUi(ghost)?.contributions).toHaveLength(2);
    expect(getApprovedGhostHostUi({ ...ghost, enabled: false })).toBeUndefined();
    expect(getApprovedGhostHostUi({ ...ghost, approval: { state: 'invalid' } })).toBeUndefined();
    expect(getApprovedGhostHostUi({ ...ghost, manifest: { ...manifest,
      mcpApps: { host: { capabilities: ['future-capability'],
        contributions: [{ id: 'future', title: 'Future', position: 'future.slot', tool: 'lookup' }] } },
    } })).toBeUndefined();
  });
  // Unit, #9987 compatibility: exercise the real installed-reader and receipt,
  // which the protocol-only tests cannot cover. Invalid new fields stay inert.
  it('retains installed legacy entries beside invalid historical extensions', () => {
    const host: GhostHostUi = { contributions: [{ id: 'old', title: 'Toolbar', position: 'composer.toolbar', tool: 'help' }],
      commands: [{ id: 'open', title: 'Command', tool: 'help', shortcut: 'Mod+Shift+H' }] };
    const manifest: GhostManifest = { schemaVersion: 3, minCindyVersion: '0.1.61', id: 'example', name: 'Example',
      version: '1', kind: 'chip', entry: 'main.js', tools: [{ name: 'help', description: 'Help' }], mcpApps: { host } };
    const stored = validateInstalledGhostManifest({ ...manifest, mcpApps: { host: { ...host, settings: { vendor: true },
      contributions: [...host.contributions!, { id: 'future', title: 'Future', position: 'composer.completion', tool: 'help' }] } } });
    if (!stored.ok) throw new Error(stored.reason);
    const ghost = { manifest: stored.manifest, enabled: true, approval: { state: 'approved', revision: 'one' } } as InstalledGhost;
    expect(getApprovedGhostHostUi(ghost)).toMatchObject(host);
    expect(getApprovedGhostHostUi(ghost)?.contributions).toHaveLength(1);
    expect(getApprovedGhostHostUi(ghost)?.settings).toBeUndefined();
  });
  it('projects supported appearance fields and resources from the installed manifest', () => {
    const host: GhostHostUi = { capabilities: ['appearance'], appearance: { fields: ['uiFont'] },
      views: [{ id: 'board', title: 'Board', resourceUri: 'ui://board' }] };
    const manifest: GhostManifest = { schemaVersion: 3, id: 'appearance-example', name: 'Appearance',
      version: '1', kind: 'chip', entry: 'main.js', mcpApps: {
        ui: { resources: [{ uri: 'ui://board', file: 'board.html' }], tools: {} },
        host,
      } };
    host.appearance = { fields: ['bodyFont', 'future-field'],
      resources: [{ id: 'font', kind: 'font', path: 'assets/font.woff2' }] };
    const ghost = { manifest, enabled: true, approval: { state: 'approved', revision: 'one' } } as InstalledGhost;
    expect(getApprovedGhostHostUi(ghost)?.appearance).toEqual({ fields: ['bodyFont'],
      resources: [{ id: 'font', kind: 'font', path: 'assets/font.woff2' }] });
    host.appearance.resources![0].path = 'assets/replacement.woff2';
    expect(getApprovedGhostHostUi(ghost)?.appearance?.resources).toEqual([{ id: 'font', kind: 'font', path: 'assets/replacement.woff2' }]);
  });
  it('uses the public default fields when the installed manifest declares no restriction', () => {
    const host: GhostHostUi = { capabilities: ['appearance'], appearance: { fields: ['uiFont'] } };
    const manifest = { schemaVersion: 3, id: 'example', name: 'Example', version: '1', kind: 'chip',
      entry: 'main.js', mcpApps: { host } } as GhostManifest;
    const ghost = { manifest, enabled: true,
      approval: { state: 'approved', revision: 'one' } } as InstalledGhost;
    delete host.appearance;
    expect(getApprovedGhostHostUi(ghost)?.capabilities).toContain('appearance');
    expect(getApprovedGhostHostUi(ghost)?.appearance?.fields).toBeUndefined();
  });
});

/** 一份全绿的清单基底(意识唯一形态:芯片,2026-07-12 单形态定案),单点破坏它来测各字段规则。 */
function goodManifest(): Record<string, unknown> {
  return {
    schemaVersion: 2,
    id: 'hello',
    name: 'Hello 意识',
    version: '1.0.0',
    kind: 'chip',
    entry: 'main.js',
    slots: ['panel'],
    panel: { title: 'Hello', html: 'panel.html', minWidth: 240, defaultFraction: 0.18 },
  };
}

// The account gate follows declared services, not the author's chosen name (unit).
describe('plugin account service requirements', () => {
  it('keeps direct and BYOK plugins usable regardless of the name', () => {
    for (const id of ['cindy-art', 'xd-feishu', 'ordinary']) {
      const parsed = validateGhostManifest({ ...goodManifest(), id });
      if (!parsed.ok) throw new Error(parsed.reason);
      expect(ghostRequiresCindyAccount(parsed.manifest)).toBe(false);
    }
    expect(ghostRequiresCindyAccount({ cindy: { search: ['web'] } })).toBe(false);
  });
  it('requires account services for enterprise credentials and hosted media', () => {
    expect(ghostRequiresCindyAccount({ cindy: { image: ['generate'] } })).toBe(true);
    expect(ghostRequiresCindyAccount({ network: { hosts: ['api.example.test'], secrets: [{
      key: 'identity', label: 'Identity', source: 'oidc-token',
      inject: { header: 'Authorization', format: 'Bearer {value}', hosts: ['api.example.test'] },
    }] } })).toBe(true);
  });
});

/** 一份全绿的芯片型清单基底。 */
function goodChipManifest(): Record<string, unknown> {
  return {
    schemaVersion: 2,
    id: 'hello-chip',
    name: 'Hello 芯片',
    version: '1.0.0',
    kind: 'chip',
    entry: 'main.js',
    slots: ['panel', 'model'],
    panel: { title: 'Hello 芯片', html: 'panel.html', minWidth: 240 },
  };
}

describe('ghost · ghost_call 工具名匹配(Claude / Codex 双形态)', () => {
  it('认 Claude Code 形态 mcp__<server>__ghost_call(含旧 server 名)', () => {
    expect(isGhostCallToolName('mcp__cindy__ghost_call')).toBe(true);
    expect(isGhostCallToolName('mcp__cindy_ghosts__ghost_call')).toBe(true);
  });

  it('认 Codex translator 形态 mcp:<server>:ghost_call(含旧 server 名)——漏了会让 Codex 会话退化成通用 MCP 行', () => {
    expect(isGhostCallToolName('mcp:cindy:ghost_call')).toBe(true);
    expect(isGhostCallToolName('mcp:cindy_ghosts:ghost_call')).toBe(true);
  });

  it('不误伤其它工具名', () => {
    expect(isGhostCallToolName('mcp__cindy__ghost_list')).toBe(false);
    expect(isGhostCallToolName('mcp:cindy:ghost_list')).toBe(false);
    expect(isGhostCallToolName('ghost_call')).toBe(false);
    expect(isGhostCallToolName(undefined)).toBe(false);
    expect(isGhostCallToolName(null)).toBe(false);
  });
});

describe('ghost · id 规则', () => {
  it('合法:小写字母/数字/连字符,1–32 位', () => {
    for (const id of ['a', 'hello', 'hello-world', 'a1-b2', 'x'.repeat(32)]) {
      expect(isValidGhostId(id), id).toBe(true);
    }
  });

  it('新建 id 必须以字母开头，已装的数字开头 id 仍合法', () => {
    expect(isValidGhostId('1tool')).toBe(true);
    expect(isValidNewGhostId('1tool')).toBe(false);
    expect(isValidNewGhostId('tool')).toBe(true);
    expect(isValidNewGhostId('Tool')).toBe(false);
  });

  it('非法:大写/下划线/路径字符/连字符开头/超长/非字符串', () => {
    for (const id of [
      'Hello',
      'a_b',
      '../evil',
      'a/b',
      'a\\b',
      '-abc',
      '',
      'x'.repeat(33),
      42,
      null,
    ]) {
      expect(isValidGhostId(id), String(id)).toBe(false);
    }
  });

  it('panelKind 前缀拼接', () => {
    expect(ghostPanelKind('hello')).toBe('ghost:hello');
    expect(ghostPanelKind('_ns__acme__hello')).toBe('ghost:_ns__acme__hello');
  });

  it('内容清单:面板/代码/能力槽按序列出,panel 槽不重复', () => {
    const base = validateGhostManifest(goodManifest());
    expect(base.ok && ghostContentKeys(base.manifest)).toEqual(['panel', 'code']);
    const chip = validateGhostManifest(goodChipManifest());
    expect(chip.ok && ghostContentKeys(chip.manifest)).toEqual(['panel', 'code']);
    const noPanel: Record<string, unknown> = {
      ...goodManifest(),
      slots: ['tool'],
      tools: [{ name: 'do_thing', description: '做点事' }],
    };
    delete noPanel.panel;
    const bare = validateGhostManifest(noPanel);
    expect(bare.ok && ghostContentKeys(bare.manifest)).toEqual(['code', 'slotTool']);
  });

  it('沙箱分区名:拼接与解析互逆,非意识分区/非法 id 解析为 null', () => {
    expect(ghostPartition('art')).toBe('cindy-ghost-art');
    expect(parseGhostPartition('cindy-ghost-art')).toBe('art');
    expect(parseGhostPartition('cindy-ghost-_ns__acme__helper')).toBe('_ns__acme__helper');
    expect(parseGhostPartition('persist:xdmaker-browser-app')).toBeNull();
    expect(parseGhostPartition('cindy-ghost-')).toBeNull();
    expect(parseGhostPartition('cindy-ghost-BAD_ID')).toBeNull();
    expect(parseGhostPartition('cindy-ghost-_ns/acme/helper')).toBeNull();
    expect(parseGhostPartition(undefined)).toBeNull();
  });
});

describe('ghost · 清单校验', () => {
  it('全字段合法清单通过,并按已知字段收窄输出', () => {
    const v = validateGhostManifest({ ...goodManifest(), unknownField: 'ignored' });
    expect(v.ok).toBe(true);
    const manifest = (v as { ok: true; manifest: GhostManifest }).manifest;
    const expected = goodManifest();
    delete expected.slots;
    expect(manifest).toEqual(expected); // 未知字段与 v2 slots 被丢弃
  });

  it('panel 可省略(slots 不含 panel 时)', () => {
    const raw: Record<string, unknown> = {
      ...goodManifest(),
      slots: ['tool'],
      tools: [{ name: 'do_thing', description: '做点事' }],
    };
    delete raw.panel;
    const v = validateGhostManifest(raw);
    expect(v.ok).toBe(true);
    expect((v as { ok: true; manifest: GhostManifest }).manifest.panel).toBeUndefined();
  });

  it('非对象 / schemaVersion 不是 2 → 拒绝(v1 声明型已移除)', () => {
    expect(validateGhostManifest(null).ok).toBe(false);
    expect(validateGhostManifest([]).ok).toBe(false);
    expect(validateGhostManifest({ ...goodManifest(), schemaVersion: 1 }).ok).toBe(false);
    expect(validateGhostManifest({ ...goodManifest(), schemaVersion: 3 }).ok).toBe(false);
  });

  it('id / name / version 的边界', () => {
    expect(validateGhostManifest({ ...goodManifest(), id: 'Bad_Id' }).ok).toBe(false);
    expect(validateGhostManifest({ ...goodManifest(), name: '' }).ok).toBe(false);
    expect(validateGhostManifest({ ...goodManifest(), name: 'x'.repeat(65) }).ok).toBe(false);
    expect(validateGhostManifest({ ...goodManifest(), version: '' }).ok).toBe(false);
    expect(validateGhostManifest({ ...goodManifest(), version: 'v'.repeat(33) }).ok).toBe(false);
  });

  it('minCindyVersion 缺省兼容旧插件，声明时只接受 SemVer', () => {
    expect(validateGhostManifest(goodManifest()).ok).toBe(true);
    const declared = validateGhostManifest({ ...goodManifest(), minCindyVersion: '1.2.3' });
    expect(declared.ok && declared.manifest.minCindyVersion).toBe('1.2.3');
    expect(validateGhostManifest({ ...goodManifest(), minCindyVersion: 'v1.2.3' }).ok).toBe(false);
    expect(validateGhostManifest({ ...goodManifest(), minCindyVersion: '1.2' }).ok).toBe(false);
  });

  it('kind 可省略:缺省归一化为 chip(2026-07-12 晚定案,单形态后纯冗余)', () => {
    const m = goodManifest();
    delete m.kind;
    const v = validateGhostManifest(m);
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.manifest.kind).toBe('chip');
  });

  it('kind 只认 chip;declaration 已移除(2026-07-12 单形态定案)', () => {
    expect(validateGhostManifest({ ...goodManifest(), kind: 'plugin' }).ok).toBe(false);
    // v2 清单标 kind: declaration → 拒,错误话术点明形态已移除
    const declV2 = validateGhostManifest({ ...goodManifest(), kind: 'declaration' });
    expect(declV2.ok).toBe(false);
    expect(!declV2.ok && declV2.reason).toContain('chip');
    // 完整的老声明型清单(v1 + declaration + 静态 body 面板)→ 拒
    const legacy = validateGhostManifest({
      schemaVersion: 1,
      id: 'legacy',
      name: '老声明型',
      version: '1.0.0',
      kind: 'declaration',
      panel: { title: '静态面板', body: '一段文字' },
    });
    expect(legacy.ok).toBe(false);
  });

  it('panel 字段边界:html 必填、title 长度、minWidth/defaultFraction 数值范围', () => {
    const withPanel = (panel: Record<string, unknown>) =>
      validateGhostManifest({ ...goodManifest(), panel: { html: 'panel.html', ...panel } });
    expect(validateGhostManifest({ ...goodManifest(), panel: 'not-object' }).ok).toBe(false);
    // html 必填(declaration 时代的静态 body 面板已随单形态定案移除)
    expect(validateGhostManifest({ ...goodManifest(), panel: { title: 'X' } }).ok).toBe(false);
    expect(
      validateGhostManifest({ ...goodManifest(), panel: { title: 'X', body: '正文' } }).ok,
    ).toBe(false);
    expect(withPanel({ title: '' }).ok).toBe(false);
    expect(withPanel({ title: 'x'.repeat(65) }).ok).toBe(false);
    expect(withPanel({ minWidth: 119 }).ok).toBe(false);
    expect(withPanel({ minWidth: 1201 }).ok).toBe(false);
    expect(withPanel({ minWidth: Number.NaN }).ok).toBe(false);
    expect(withPanel({ defaultFraction: 0.04 }).ok).toBe(false);
    expect(withPanel({ defaultFraction: 0.81 }).ok).toBe(false);
    // 边界值本身合法
    expect(withPanel({ minWidth: 120, defaultFraction: 0.05 }).ok).toBe(true);
    expect(withPanel({ minWidth: 1200, defaultFraction: 0.8 }).ok).toBe(true);
    // 只有 html 的 panel 合法(其余字段可选)
    expect(withPanel({}).ok).toBe(true);
  });

  it('panel.systemButtons:标准头系统按钮开关 —— 布尔白名单键,tab 形态拒装', () => {
    const withPanel = (panel: Record<string, unknown>) =>
      validateGhostManifest({ ...goodManifest(), panel: { html: 'panel.html', ...panel } });
    // 合法:关掉 maximize / detach / 空对象(= 全默认) / 显式 true / 双键并存
    const off = withPanel({ systemButtons: { maximize: false } });
    expect(
      off.ok && (off as { ok: true; manifest: GhostManifest }).manifest.panel?.systemButtons,
    ).toEqual({
      maximize: false,
    });
    const detachOff = withPanel({ systemButtons: { detach: false } });
    expect(
      detachOff.ok &&
        (detachOff as { ok: true; manifest: GhostManifest }).manifest.panel?.systemButtons,
    ).toEqual({ detach: false });
    const bothOff = withPanel({ systemButtons: { maximize: false, detach: false } });
    expect(
      bothOff.ok &&
        (bothOff as { ok: true; manifest: GhostManifest }).manifest.panel?.systemButtons,
    ).toEqual({ maximize: false, detach: false });
    const minimizeOff = withPanel({ systemButtons: { minimize: false } });
    expect(
      minimizeOff.ok &&
        (minimizeOff as { ok: true; manifest: GhostManifest }).manifest.panel?.systemButtons,
    ).toEqual({ minimize: false });
    const allOff = withPanel({
      systemButtons: { maximize: false, detach: false, minimize: false },
    });
    expect(
      allOff.ok && (allOff as { ok: true; manifest: GhostManifest }).manifest.panel?.systemButtons,
    ).toEqual({ maximize: false, detach: false, minimize: false });
    expect(withPanel({ systemButtons: {} }).ok).toBe(true);
    expect(withPanel({ systemButtons: { maximize: true, detach: true } }).ok).toBe(true);
    // 已知按钮校验类型，未知按钮仅保留声明。
    expect(withPanel({ systemButtons: 'off' }).ok).toBe(false);
    expect(withPanel({ systemButtons: { refresh: false } })).toMatchObject({
      ok: true, manifest: { panel: { systemButtons: { refresh: false } } },
    });
    expect(withPanel({ systemButtons: { maximize: 'no' } }).ok).toBe(false);
    expect(withPanel({ systemButtons: { detach: 0 } }).ok).toBe(false);
    expect(withPanel({ systemButtons: { minimize: 0 } }).ok).toBe(false);
    expect(withPanel({ position: 'tab', systemButtons: { minimize: false } }).ok).toBe(false);
    // 页签形态没有标准头:声明即拒(与 minWidth/defaultFraction 同款语义)
    expect(withPanel({ position: 'tab', systemButtons: { maximize: false } }).ok).toBe(false);
    // 缺省(不声明)不产出字段
    const plain = withPanel({});
    expect(
      plain.ok && (plain as { ok: true; manifest: GhostManifest }).manifest.panel?.systemButtons,
    ).toBeUndefined();
  });

  it('author:可选展示名,1–64 字符,原样输出', () => {
    const base = validateGhostManifest({ ...goodManifest(), author: 'Lizi' });
    expect(base.ok && (base as { ok: true; manifest: GhostManifest }).manifest.author).toBe('Lizi');
    const chip = validateGhostManifest({ ...goodChipManifest(), author: 'Lizi' });
    expect(chip.ok && (chip as { ok: true; manifest: GhostManifest }).manifest.author).toBe('Lizi');
    expect(validateGhostManifest({ ...goodManifest(), author: '' }).ok).toBe(false);
    expect(validateGhostManifest({ ...goodManifest(), author: '  ' }).ok).toBe(false);
    expect(validateGhostManifest({ ...goodManifest(), author: 'x'.repeat(65) }).ok).toBe(false);
    expect(validateGhostManifest({ ...goodManifest(), author: 42 }).ok).toBe(false);
  });

  it('locales 接受十种语言、安全 JSON 路径且必须提供英文', () => {
    const valid = validateGhostManifest({
      ...goodManifest(),
      locales: {
        en: 'locales/en.json',
        'zh-CN': 'locales/zh-CN.json',
        ja: 'locales/ja.json',
        ko: 'locales/ko.json',
      },
    });
    expect(valid.ok).toBe(true);
    expect(valid.ok && valid.manifest.locales?.en).toBe('locales/en.json');

    expect(
      validateGhostManifest({
        ...goodManifest(),
        locales: { 'zh-CN': 'locales/zh-CN.json' },
      }).ok,
    ).toBe(false);
    expect(
      validateGhostManifest({
        ...goodManifest(),
        locales: { en: '../en.json' },
      }).ok,
    ).toBe(false);
    expect(
      validateGhostManifest({
        ...goodManifest(),
        locales: { en: 'locales/en.json', it: 'locales/it.json' },
      }).ok,
    ).toBe(false);
    expect(
      validateGhostManifest({
        ...goodManifest(),
        locales: { en: 'locales/en.json', ja: 'locales/en.json' },
      }).ok,
    ).toBe(false);
    expect(
      validateGhostManifest({
        ...goodManifest(),
        locales: { en: 'locales/en.json', ja: 'Locales/EN.json' },
      }).ok,
    ).toBe(false);
    expect(
      validateGhostManifest({
        ...goodManifest(),
        locales: { en: 'GHOST.JSON' },
      }).ok,
    ).toBe(false);
    expect(
      validateGhostManifest({
        ...goodManifest(),
        locales: { en: 'locales/en.json', 'zh-TW': 'locales/zh-TW.json' },
      }).ok,
    ).toBe(true);
  });

  it('无 manual 时保持 origin/main 的 locale 路径兼容语义', () => {
    expect(
      validateGhostManifest({
        ...goodManifest(),
        entry: 'assets/main.js',
        locales: { en: 'assets/main.js/en.json' },
      }).ok,
    ).toBe(true);

    expect(
      validateGhostManifest({
        ...goodManifest(),
        slots: ['panel', 'skill'],
        locales: { en: 'skills/helper.json' },
        skill: {
          items: [
            {
              dir: 'skills/helper.json/subskill',
              name: 'helper',
              description: 'Help with example tasks.',
            },
          ],
        },
      }).ok,
    ).toBe(true);
  });

  it('有 manual 时拒绝 manual 目录与 locale 路径任一方向嵌套', () => {
    const withPaths = (localePath: string, manualDir: string) =>
      validateGhostManifest({
        ...goodManifest(),
        locales: { en: localePath },
        manual: {
          items: [{ dir: manualDir, name: 'guide', description: 'Manual guide.' }],
        },
      });

    expect(withPaths('manual/guide/en.json', 'manual/guide').ok).toBe(false);
    expect(withPaths('content/en.json', 'content/en.json/manual').ok).toBe(false);
  });

  it('有意允许不同逻辑名称的 manual 单元使用祖先/后代目录', () => {
    const items = [
      { dir: 'manual', name: 'overview', description: 'Overview.' },
      { dir: 'manual/advanced', name: 'advanced', description: 'Advanced topics.' },
    ];

    expect(validateGhostManifest({ ...goodManifest(), manual: { items } })).toMatchObject({
      ok: true,
      manifest: expect.objectContaining({ manual: { items } }),
    });
  });

  it('manual 目录与声明文件路径任一方向嵌套时拒绝', () => {
    const withManual = (manifest: Record<string, unknown>, dir: string) =>
      validateGhostManifest({
        ...manifest,
        manual: { items: [{ dir, name: 'guide', description: 'Manual guide.' }] },
      });
    const declaredFileCases: Array<{
      label: string;
      manifest: Record<string, unknown>;
      dir: string;
    }> = [
      { label: 'ghost.json', manifest: goodManifest(), dir: 'ghost.json' },
      {
        label: 'entry',
        manifest: { ...goodManifest(), entry: 'manual/entry/main.js' },
        dir: 'manual/entry',
      },
      {
        label: 'icon',
        manifest: { ...goodManifest(), icon: 'manual/icon/icon.png' },
        dir: 'manual/icon',
      },
      {
        label: 'settingsHtml',
        manifest: { ...goodManifest(), settingsHtml: 'manual/settings/settings.html' },
        dir: 'manual/settings',
      },
      {
        label: 'panel.html',
        manifest: {
          ...goodManifest(),
          panel: {
            title: 'Hello',
            html: 'manual/panel/panel.html',
            minWidth: 240,
            defaultFraction: 0.18,
          },
        },
        dir: 'manual/panel',
      },
      {
        label: 'node.entry',
        manifest: {
          ...goodManifest(),
          slots: ['panel', 'node'],
          node: { entry: 'manual/node/main.cjs', protocol: 'mcp-stdio' },
        },
        dir: 'manual/node',
      },
      {
        label: 'node.entries',
        manifest: {
          ...goodManifest(),
          slots: ['panel', 'node'],
          node: {
            entry: 'node/main.cjs',
            entries: ['manual/node-extra/child.cjs'],
            protocol: 'mcp-stdio',
          },
        },
        dir: 'manual/node-extra',
      },
    ];

    for (const { label, manifest, dir } of declaredFileCases) {
      expect(withManual(manifest, dir), label).toMatchObject({
        ok: false,
        reason: expect.stringContaining('与插件声明文件路径'),
      });
    }

    expect(
      withManual({ ...goodManifest(), entry: 'assets/main.js' }, 'assets/main.js/manual'),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('与插件声明文件路径'),
    });
    expect(
      withManual({ ...goodManifest(), entry: 'Manual/Case/main.js' }, 'manual/case'),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('与插件声明文件路径'),
    });
    expect(withManual({ ...goodManifest(), entry: 'src/main.js' }, 'manual/guide')).toMatchObject({
      ok: true,
      manifest: expect.objectContaining({
        manual: {
          items: [{ dir: 'manual/guide', name: 'guide', description: 'Manual guide.' }],
        },
      }),
    });
  });

  it('locale description / whenToUse 共用本地协议包字符上限', () => {
    const manifest = validateGhostManifest({
      ...goodManifest(),
      description: 'Base description',
      whenToUse: 'Base recall',
    });
    expect(manifest.ok).toBe(true);
    if (!manifest.ok) return;
    expect(
      validateGhostManifestLocaleResource(
        {
          description: 'x'.repeat(GHOST_MANIFEST_SUMMARY_MAX_CHARS),
          whenToUse: 'y'.repeat(GHOST_MANIFEST_SUMMARY_MAX_CHARS),
        },
        manifest.manifest,
      ).ok,
    ).toBe(true);
    expect(
      validateGhostManifestLocaleResource(
        {
          description: 'x'.repeat(GHOST_MANIFEST_SUMMARY_MAX_CHARS + 1),
        },
        manifest.manifest,
      ).ok,
    ).toBe(false);
  });

  it('locale 选择完全跟随宿主，插件不支持或宿主值未知时固定回退英文', () => {
    const parsed = validateGhostManifest({
      ...goodManifest(),
      locales: { en: 'locales/en.json', ja: 'locales/ja.json', fr: 'locales/fr.json', 'zh-TW': 'locales/zh-TW.json' },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(ghostLocalePathFor(parsed.manifest, 'ja')).toBe('locales/ja.json');
    expect(ghostLocalePathFor(parsed.manifest, 'zh-CN')).toBe('locales/en.json');
    expect(ghostLocalePathFor(parsed.manifest, 'zh-TW')).toBe('locales/zh-TW.json');
    expect(ghostLocalePathFor(parsed.manifest, 'zh-Hant-x-lzh')).toBe('locales/zh-TW.json');
    // No simplified Chinese resource: its classical edition still falls back to English.
    expect(ghostLocalePathFor(parsed.manifest, 'zh-Hans-x-lzh')).toBe('locales/en.json');
    expect(ghostLocalePathFor(parsed.manifest, 'fr')).toBe('locales/fr.json');
    expect(ghostLocalePathFor(parsed.manifest, 'fr-FR')).toBe('locales/en.json');
    expect(withGhostResolvedLocale(parsed.manifest, 'ko').resolvedLocale).toBe('ko');
    expect(withGhostResolvedLocale(parsed.manifest, 'zh-TW').resolvedLocale).toBe('zh-TW');
    expect(withGhostResolvedLocale(parsed.manifest, 'fr-FR').resolvedLocale).toBe('en');
  });

  // PR #8210: both plugin context transports must resolve classical UI locales to authored resources.
  // Unit: the production context builder preserves the legacy field while exposing a modern uiLocale.
  it.each([
    ['zh-Hant-x-lzh', 'zh-TW'],
    ['zh-Hans-x-lzh', 'zh-CN'],
    ['fr', 'fr'],
  ] as const)('maps plugin context %s to %s without changing the legacy locale', (locale, uiLocale) => {
    expect(ghostAppContextLanguages(locale)).toEqual({ locale: 'en', uiLocale });
  });

  it('app-context locale 保持插件协议旧四语，新增宿主语言固定回退英文', () => {
    expect(ghostAppContextLocale('zh-CN')).toBe('zh-CN');
    expect(ghostAppContextLocale('zh-TW')).toBe('en');
    expect(ghostAppContextLocale('en')).toBe('en');
    expect(ghostAppContextLocale('ja')).toBe('ja');
    expect(ghostAppContextLocale('ko')).toBe('ko');
    expect(ghostAppContextLocale('fr-FR')).toBe('en');
  });

  it('locale 资源按稳定 tool name 合并;翻译可部分提供、缺译回退原文,错位仍拒', () => {
    const parsed = validateGhostManifest({
      schemaVersion: 2,
      id: 'localized',
      name: 'Base',
      description: 'Base description',
      whenToUse: 'Base routing',
      version: '1.0.0',
      entry: 'main.js',
      slots: ['tool'],
      tools: [
        {
          name: 'alpha',
          description: 'Base alpha',
          parameters: {
            type: 'object',
            title: 'Base arguments',
            properties: {
              query: {
                type: 'string',
                title: 'Base query',
                description: 'Base query description',
              },
              mode: {
                oneOf: [
                  { const: 'fast', title: 'Base fast mode' },
                  { const: 'safe', title: 'Base safe mode' },
                ],
              },
            },
          },
        },
        { name: 'beta', description: 'Base beta' },
      ],
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const resource = validateGhostManifestLocaleResource(
      {
        name: 'Localized',
        description: 'Localized description',
        whenToUse: 'Localized routing',
        tools: {
          beta: { description: 'Localized beta' },
          alpha: {
            description: 'Localized alpha',
            parameters: {
              '': { title: 'Localized arguments' },
              '/properties/query': {
                title: 'Localized query',
                description: 'Localized query description',
              },
              '/properties/mode/oneOf/0': { title: 'Localized fast mode' },
              '/properties/mode/oneOf/1': { title: 'Localized safe mode' },
            },
          },
        },
      },
      parsed.manifest,
    );
    expect(resource.ok).toBe(true);
    if (!resource.ok) return;
    expect(resolveGhostManifestLocale(parsed.manifest, resource.resource)).toMatchObject({
      name: 'Localized',
      description: 'Localized description',
      whenToUse: 'Localized routing',
      tools: [
        {
          name: 'alpha',
          description: 'Localized alpha',
          parameters: {
            title: 'Localized arguments',
            properties: {
              query: {
                title: 'Localized query',
                description: 'Localized query description',
              },
              mode: {
                oneOf: [{ title: 'Localized fast mode' }, { title: 'Localized safe mode' }],
              },
            },
          },
        },
        { name: 'beta', description: 'Localized beta' },
      ],
    });
    // 部分翻译是合法状态:只翻 alpha 的 description(不翻参数、不翻 beta),
    // 缺失条目解析时回退原文。
    const partial = validateGhostManifestLocaleResource(
      {
        name: 'Partial',
        tools: { alpha: { description: 'Only alpha' } },
      },
      parsed.manifest,
    );
    expect(partial.ok, JSON.stringify(partial)).toBe(true);
    if (!partial.ok) return;
    expect(resolveGhostManifestLocale(parsed.manifest, partial.resource)).toMatchObject({
      name: 'Partial',
      description: 'Base description',
      whenToUse: 'Base routing',
      tools: [
        {
          name: 'alpha',
          description: 'Only alpha',
          parameters: {
            title: 'Base arguments',
            properties: { query: { title: 'Base query', description: 'Base query description' } },
          },
        },
        { name: 'beta', description: 'Base beta' },
      ],
    });
    // 连 name 都可以省:空对象 locale 合法,解析后与原 manifest 恒等。
    const empty = validateGhostManifestLocaleResource({}, parsed.manifest);
    expect(empty.ok).toBe(true);
    if (!empty.ok) return;
    expect(resolveGhostManifestLocale(parsed.manifest, empty.resource)).toMatchObject({
      name: 'Base',
      tools: [
        { name: 'alpha', description: 'Base alpha' },
        { name: 'beta', description: 'Base beta' },
      ],
    });
    // 参数翻译允许只覆盖部分 pointer,未覆盖的回退。
    const partialParams = validateGhostManifestLocaleResource(
      {
        tools: {
          alpha: {
            description: 'Localized alpha',
            parameters: {
              '/properties/query': {
                title: 'Localized query',
                description: 'Localized query description',
              },
            },
          },
        },
      },
      parsed.manifest,
    );
    expect(partialParams.ok, JSON.stringify(partialParams)).toBe(true);
    if (!partialParams.ok) return;
    expect(resolveGhostManifestLocale(parsed.manifest, partialParams.resource)).toMatchObject({
      tools: [
        {
          name: 'alpha',
          parameters: {
            title: 'Base arguments',
            properties: {
              query: { title: 'Localized query', description: 'Localized query description' },
            },
          },
        },
        { name: 'beta', description: 'Base beta' },
      ],
    });
    // 翻译错位仍是硬错误:未知工具 / 未知 pointer / 未知字段 / 提供了条目却缺 description。
    expect(
      validateGhostManifestLocaleResource(
        {
          tools: { gamma: { description: 'No such tool' } },
        },
        parsed.manifest,
      ).ok,
    ).toBe(false);
    expect(
      validateGhostManifestLocaleResource(
        {
          tools: {
            alpha: { description: 'x', parameters: { '/properties/nope': { title: 'x' } } },
          },
        },
        parsed.manifest,
      ).ok,
    ).toBe(false);
    expect(
      validateGhostManifestLocaleResource(
        {
          tools: { beta: { description: 'x', parameters: { '': { title: 'x' } } } },
        },
        parsed.manifest,
      ).ok,
    ).toBe(false);
    expect(
      validateGhostManifestLocaleResource(
        {
          tools: { alpha: {} },
        },
        parsed.manifest,
      ).ok,
    ).toBe(false);
    expect(
      validateGhostManifestLocaleResource(
        {
          description: 'x',
          whenToUse: 'x',
          extra: 'x',
        },
        parsed.manifest,
      ).ok,
    ).toBe(false);
  });

  // 依据: RFC 6901 JSON Pointer 寻址与 validateGhostManifestLocaleResource / resolveGhostManifestLocale
  // 的全量 schema 关键字遍历契约(GLOBAL-54SD-M26R 性能优化回归保护)。
  // 覆盖缺口: 既有单测仅覆盖 properties 与 oneOf,未覆盖全部 MAP / SINGLE / ARRAY 关键字、
  // 布尔/空子节点跳过、以及含 `~` / `/` / `~/` 组合键的转义与顺序不变量。
  // 最小失败输入: 含 `'a~b/c~1'` 属性键(先 `/` 后 `~` 会二次转义)、或漏遍历任一关键字类别、
  // 或 `additionalProperties: false` 误收集为可本地化节点、或 `title`/`description` 字段越界误放行。
  // Tier: unit
  it('locale schema 校验与解析完整覆盖 MAP/SINGLE/ARRAY 关键字、非对象子节点与 ~/ 转义', () => {
    const parsed = validateGhostManifest({
      schemaVersion: 3,
      id: 'localized-schema-keywords',
      name: 'Schema Base',
      version: '1.0.0',
      minCindyVersion: '0.1.0',
      entry: 'main.js',
      tools: [
        {
          name: 'full',
          description: 'Base full',
          parameters: {
            type: 'object',
            title: 'Root title',
            properties: {
              plain: { type: 'string', description: 'Base plain desc' },
              'only~tilde': { type: 'string', title: 'Base tilde' },
              'only/slash': { type: 'string', description: 'Base slash' },
              'mix~a/b~1': {
                type: 'string',
                title: 'Base mix title',
                description: 'Base mix desc',
              },
              boolChild: true,
            },
            patternProperties: {
              '^x/y~z$': { type: 'string', description: 'Base pattern desc' },
            },
            $defs: {
              'ref/item': { type: 'string', title: 'Base $defs title' },
            },
            definitions: {
              'legacy~def': { type: 'string', description: 'Base definitions desc' },
            },
            dependentSchemas: {
              depKey: { type: 'object', title: 'Base dependent title' },
            },
            additionalProperties: { type: 'string', description: 'Base additional desc' },
            unevaluatedProperties: { type: 'string', title: 'Base unevaluated title' },
            propertyNames: { type: 'string', description: 'Base propertyNames desc' },
            items: { type: 'string', title: 'Base items title' },
            contains: { type: 'string', description: 'Base contains desc' },
            not: { type: 'null', title: 'Base not title' },
            if: { type: 'object', description: 'Base if desc' },
            then: { type: 'object', title: 'Base then title' },
            else: { type: 'object', description: 'Base else desc' },
            allOf: [{ type: 'object', title: 'Base allOf 0' }, false],
            anyOf: [{ type: 'string', description: 'Base anyOf 0' }],
            oneOf: [{ type: 'number', title: 'Base oneOf 0' }],
            prefixItems: [{ type: 'boolean', description: 'Base prefixItems 0' }],
          },
        },
        {
          name: 'empty_containers',
          description: 'Base empty containers',
          parameters: {
            type: 'object',
            properties: {},
            additionalProperties: false,
            allOf: [],
          },
        },
      ],
    });
    expect(parsed.ok, JSON.stringify(parsed)).toBe(true);
    if (!parsed.ok) return;

    const localizedParams = {
      '': { title: 'Loc Root' },
      '/properties/plain': { description: 'Loc plain desc' },
      '/properties/only~0tilde': { title: 'Loc tilde' },
      '/properties/only~1slash': { description: 'Loc slash' },
      '/properties/mix~0a~1b~01': { title: 'Loc mix title', description: 'Loc mix desc' },
      '/patternProperties/^x~1y~0z$': { description: 'Loc pattern desc' },
      '/$defs/ref~1item': { title: 'Loc $defs title' },
      '/definitions/legacy~0def': { description: 'Loc definitions desc' },
      '/dependentSchemas/depKey': { title: 'Loc dependent title' },
      '/additionalProperties': { description: 'Loc additional desc' },
      '/unevaluatedProperties': { title: 'Loc unevaluated title' },
      '/propertyNames': { description: 'Loc propertyNames desc' },
      '/items': { title: 'Loc items title' },
      '/contains': { description: 'Loc contains desc' },
      '/not': { title: 'Loc not title' },
      '/if': { description: 'Loc if desc' },
      '/then': { title: 'Loc then title' },
      '/else': { description: 'Loc else desc' },
      '/allOf/0': { title: 'Loc allOf 0' },
      '/anyOf/0': { description: 'Loc anyOf 0' },
      '/oneOf/0': { title: 'Loc oneOf 0' },
      '/prefixItems/0': { description: 'Loc prefixItems 0' },
    };

    const validated = validateGhostManifestLocaleResource(
      {
        tools: {
          full: { description: 'Loc full', parameters: localizedParams },
          empty_containers: { description: 'Loc empty containers' },
        },
      },
      parsed.manifest,
    );
    expect(validated.ok, JSON.stringify(validated)).toBe(true);
    if (!validated.ok) return;

    const resolved = resolveGhostManifestLocale(parsed.manifest, validated.resource);
    expect(resolved.tools?.[0]?.parameters).toMatchObject({
      title: 'Loc Root',
      properties: {
        plain: { description: 'Loc plain desc' },
        'only~tilde': { title: 'Loc tilde' },
        'only/slash': { description: 'Loc slash' },
        'mix~a/b~1': { title: 'Loc mix title', description: 'Loc mix desc' },
        boolChild: true,
      },
      patternProperties: { '^x/y~z$': { description: 'Loc pattern desc' } },
      $defs: { 'ref/item': { title: 'Loc $defs title' } },
      definitions: { 'legacy~def': { description: 'Loc definitions desc' } },
      dependentSchemas: { depKey: { title: 'Loc dependent title' } },
      additionalProperties: { description: 'Loc additional desc' },
      unevaluatedProperties: { title: 'Loc unevaluated title' },
      propertyNames: { description: 'Loc propertyNames desc' },
      items: { title: 'Loc items title' },
      contains: { description: 'Loc contains desc' },
      not: { title: 'Loc not title' },
      if: { description: 'Loc if desc' },
      then: { title: 'Loc then title' },
      else: { description: 'Loc else desc' },
      allOf: [{ title: 'Loc allOf 0' }, false],
      anyOf: [{ description: 'Loc anyOf 0' }],
      oneOf: [{ title: 'Loc oneOf 0' }],
      prefixItems: [{ description: 'Loc prefixItems 0' }],
    });
    expect(resolved.tools?.[1]?.parameters).toEqual({
      type: 'object',
      properties: {},
      additionalProperties: false,
      allOf: [],
    });

    // 错误路径等价校验: 未转义 `/`、字段越界(原节点无 title 却传 title)、以及无文案 schema 传 parameters 均按原口径拒绝。
    expect(
      validateGhostManifestLocaleResource(
        {
          tools: {
            full: {
              description: 'Loc full',
              parameters: { '/properties/only/slash': { description: 'Unescaped' } },
            },
          },
        },
        parsed.manifest,
      ),
    ).toEqual({
      ok: false,
      reason: 'locale.tools["full"].parameters 含未知路径 "/properties/only/slash"',
    });

    expect(
      validateGhostManifestLocaleResource(
        {
          tools: {
            full: {
              description: 'Loc full',
              parameters: { '/properties/plain': { title: 'Unexpected title' } },
            },
          },
        },
        parsed.manifest,
      ),
    ).toEqual({
      ok: false,
      reason: 'locale.tools["full"].parameters["/properties/plain"] 含未知字段 "title"',
    });

    expect(
      validateGhostManifestLocaleResource(
        {
          tools: {
            empty_containers: {
              description: 'Loc empty',
              parameters: { '/additionalProperties': { description: 'Bool schema' } },
            },
          },
        },
        parsed.manifest,
      ),
    ).toEqual({
      ok: false,
      reason: 'locale.tools["empty_containers"].parameters 不应存在：原参数 schema 没有 title / description',
    });
  });

  it('locale 资源覆盖宿主持有的面板、凭证、连接与 setup 标签;标签可部分提供', () => {
    const parsed = validateGhostManifest({
      schemaVersion: 2,
      id: 'localized-labels',
      name: 'Base',
      version: '1.0.0',
      minCindyVersion: '1.2.3',
      entry: 'main.js',
      settingsHtml: 'settings.html',
      slots: ['panel', 'main-view', 'network', 'node'],
      panel: { title: 'Base panel', html: 'panel.html' },
      mainView: { title: 'Base workspace', html: 'main-view.html' },
      network: {
        hosts: ['api.example.com'],
        secrets: [
          {
            key: 'api_key',
            label: 'Base API key',
            hint: 'Base secret hint',
            inject: { header: 'Authorization', format: 'Bearer {value}' },
          },
        ],
        connections: [
          {
            key: 'instance',
            label: 'Base instance',
            hint: 'Base connection hint',
            inject: { header: 'Authorization', format: 'Bearer {value}' },
          },
        ],
      },
      node: {
        entry: 'node/worker.cjs',
        protocol: 'json-rpc-stdio',
        secretBindings: [
          {
            key: 'worker_key',
            label: 'Base worker key',
            hint: 'Base worker hint',
            methods: ['run'],
          },
        ],
      },
      setup: {
        requires: [{ anyOf: [{ kv: 'default_repo', label: 'Base repository' }] }],
      },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const resource = validateGhostManifestLocaleResource(
      {
        name: 'Localized',
        panel: { title: 'Localized panel' },
        mainView: { title: 'Localized workspace' },
        network: {
          secrets: {
            api_key: { label: 'Localized API key', hint: 'Localized secret hint' },
          },
          connections: {
            instance: { label: 'Localized instance', hint: 'Localized connection hint' },
          },
        },
        node: {
          secretBindings: {
            worker_key: { label: 'Localized worker key', hint: 'Localized worker hint' },
          },
        },
        setup: {
          kv: {
            default_repo: { label: 'Localized repository' },
          },
        },
      },
      parsed.manifest,
    );
    expect(resource.ok).toBe(true);
    if (!resource.ok) return;
    expect(resolveGhostManifestLocale(parsed.manifest, resource.resource)).toMatchObject({
      panel: { title: 'Localized panel' },
      mainView: { title: 'Localized workspace', html: 'main-view.html' },
      network: {
        secrets: [
          {
            key: 'api_key',
            label: 'Localized API key',
            hint: 'Localized secret hint',
          },
        ],
        connections: [
          {
            key: 'instance',
            label: 'Localized instance',
            hint: 'Localized connection hint',
          },
        ],
      },
      node: {
        secretBindings: [
          {
            key: 'worker_key',
            label: 'Localized worker key',
            hint: 'Localized worker hint',
          },
        ],
      },
      setup: {
        requires: [
          {
            anyOf: [{ kind: 'kv', key: 'default_repo', label: 'Localized repository' }],
          },
        ],
      },
    });
    // 只翻面板标题、不翻凭证/连接/kv 也合法,缺失标签回退原文。
    const panelOnly = validateGhostManifestLocaleResource(
      {
        name: 'Partial labels',
        panel: { title: 'Localized panel' },
      },
      parsed.manifest,
    );
    expect(panelOnly.ok, JSON.stringify(panelOnly)).toBe(true);
    if (!panelOnly.ok) return;
    expect(resolveGhostManifestLocale(parsed.manifest, panelOnly.resource)).toMatchObject({
      panel: { title: 'Localized panel' },
      mainView: { title: 'Base workspace', html: 'main-view.html' },
      network: {
        secrets: [{ key: 'api_key', label: 'Base API key', hint: 'Base secret hint' }],
        connections: [{ key: 'instance', label: 'Base instance' }],
      },
      node: { secretBindings: [{ key: 'worker_key', label: 'Base worker key' }] },
      setup: {
        requires: [{ anyOf: [{ kind: 'kv', key: 'default_repo', label: 'Base repository' }] }],
      },
    });
    expect(
      validateGhostManifestLocaleResource(
        { mainView: { title: 'Unexpected' } },
        { ...parsed.manifest, mainView: { html: 'main-view.html' } },
      ),
    ).toMatchObject({ ok: false, reason: expect.stringContaining('mainView.title') });
    // 提供的标签条目 label 必填、hint 可省(缺 hint 回退原文);未知 key 仍拒。
    const labelNoHint = validateGhostManifestLocaleResource(
      {
        network: { secrets: { api_key: { label: 'Localized API key' } } },
      },
      parsed.manifest,
    );
    expect(labelNoHint.ok, JSON.stringify(labelNoHint)).toBe(true);
    if (!labelNoHint.ok) return;
    expect(resolveGhostManifestLocale(parsed.manifest, labelNoHint.resource)).toMatchObject({
      network: {
        secrets: [{ key: 'api_key', label: 'Localized API key', hint: 'Base secret hint' }],
      },
    });
    expect(
      validateGhostManifestLocaleResource(
        {
          network: { secrets: { nope: { label: 'x' } } },
        },
        parsed.manifest,
      ).ok,
    ).toBe(false);
    expect(
      validateGhostManifestLocaleResource(
        {
          network: { secrets: { api_key: { hint: 'hint without label' } } },
        },
        parsed.manifest,
      ).ok,
    ).toBe(false);
    expect(
      validateGhostManifestLocaleResource(
        {
          setup: { kv: { default_repo: { label: 'x', hint: 'kv 未声明 hint' } } },
        },
        parsed.manifest,
      ).ok,
    ).toBe(false);
  });

  it('locale 外部 key 累加器使用无原型字典，JSON 自有 __proto__ 属性不会丢失', () => {
    const manifest: GhostManifest = {
      schemaVersion: 2,
      id: 'defensive-locale',
      name: 'Defensive locale',
      version: '1.0.0',
      kind: 'chip',
      entry: 'main.js',
      slots: ['panel'],
      panel: { html: 'panel.html' },
      setup: {
        requires: [{ anyOf: [{ kind: 'kv', key: '__proto__', label: 'Base label' }] }],
      },
    };
    const rawLocale = JSON.parse('{"setup":{"kv":{"__proto__":{"label":"Localized label"}}}}');
    const resource = validateGhostManifestLocaleResource(rawLocale, manifest);
    expect(resource.ok).toBe(true);
    if (!resource.ok) return;
    expect(Object.getPrototypeOf(resource.resource.setup?.kv)).toBeNull();
    expect(Object.prototype.hasOwnProperty.call(resource.resource.setup?.kv, '__proto__')).toBe(
      true,
    );
    expect(
      resolveGhostManifestLocale(manifest, resource.resource).setup?.requires[0]?.anyOf[0],
    ).toEqual({
      kind: 'kv',
      key: '__proto__',
      label: 'Localized label',
    });
  });

  it('icon:可选包内相对路径,扩展名白名单;非法路径/扩展名 → 拒', () => {
    const base = validateGhostManifest({ ...goodManifest(), icon: 'assets/icon.png' });
    expect(base.ok && (base as { ok: true; manifest: GhostManifest }).manifest.icon).toBe(
      'assets/icon.png',
    );
    const chip = validateGhostManifest({ ...goodChipManifest(), icon: 'icon.webp' });
    expect(chip.ok && (chip as { ok: true; manifest: GhostManifest }).manifest.icon).toBe(
      'icon.webp',
    );
    // 大小写不敏感的扩展名
    expect(validateGhostManifest({ ...goodManifest(), icon: 'ICON.PNG' }).ok).toBe(true);
    for (const icon of ['../evil.png', '/abs.png', 'a\\b.png', 'icon.svg', 'icon.js', 'icon', 42]) {
      expect(validateGhostManifest({ ...goodManifest(), icon }).ok, String(icon)).toBe(false);
    }
  });

  it('tools[].parameters 新包按 UTF-8 字节限 16KB,已装快照保留旧口径', () => {
    const schema = (description: string) => ({ type: 'object', description });
    const utf8Bytes = (parameters: Record<string, unknown>) =>
      new TextEncoder().encode(JSON.stringify(parameters)).length;
    const withParameters = (parameters: Record<string, unknown>) => ({
      ...goodManifest(),
      slots: ['panel', 'tool'],
      tools: [{ name: 'do_thing', description: '做点事', parameters }],
    });
    const atLimit = schema('a'.repeat(16_384 - utf8Bytes(schema(''))));
    const chineseDescription = '汉'.repeat(5_000);
    const overLimit = schema(
      `${chineseDescription}${'a'.repeat(16_385 - utf8Bytes(schema(chineseDescription)))}`,
    );

    expect(utf8Bytes(atLimit)).toBe(16_384);
    expect(validateGhostManifest(withParameters(atLimit)).ok).toBe(true);

    expect(JSON.stringify(overLimit).length).toBeLessThan(16_384);
    expect(utf8Bytes(overLimit)).toBe(16_385);
    expect(validateGhostManifest(withParameters(overLimit))).toEqual({
      ok: false,
      reason: 'tools[].parameters 过大(上限 16KB)',
    });
    // 升级前按 UTF-16 长度装入的多字节 schema,读取安装快照时不能因口径收紧失效。
    expect(validateInstalledGhostManifest(withParameters(overLimit)).ok).toBe(true);
    // #7408: stored releases get only parameter-size compatibility, not relaxed agent declarations.
    expect(validateStoredGhostManifest(withParameters(overLimit)).ok).toBe(true);
    expect(validateStoredGhostManifest({
      ...withParameters(overLimit), agent: { tasks: 'historical' },
    }).ok).toBe(false);
    expect(validateStoredGhostManifest(withParameters(schema('a'.repeat(16_384))))).toEqual({
      ok: false,
      reason: 'tools[].parameters 过大(上限 16KB)',
    });
    expect(validateInstalledGhostManifest(withParameters(schema('a'.repeat(16_384))))).toEqual({
      ok: false,
      reason: 'tools[].parameters 过大(上限 16KB)',
    });
  });
});

describe('ghost · Manifest v3 直接能力声明', () => {
  it('规范化为无 slots 的运行时模型，并保留但不授权未知顶层字段', () => {
    const result = validateGhostManifest({
      schemaVersion: 3,
      minCindyVersion: '0.1.61',
      id: 'direct-helper',
      name: 'Direct Helper',
      version: '1.0.0',
      entry: 'main.js',
      tools: [{ name: 'help', description: '提供帮助' }],
      card: {},
      agent: {},
      notify: true,
      library: true,
      form: true,
      futureCapability: { mode: 'example' },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest).not.toHaveProperty('slots');
    expect(result.manifest.card).toEqual({});
    expect(result.manifest.agent).toEqual({});
    expect(result.manifest.notify).toBe(true);
    expect(result.manifest.library).toBe(true);
    expect(ghostPermissionItems(result.manifest).map((item) => item.key)).toContain('library');
    // form 是独立权限项:已装插件新增表单弹窗时,更新的扩权确认要能拦下。
    expect(result.manifest.form).toBe(true);
    expect(ghostPermissionItems(result.manifest).map((item) => item.key)).toContain('form');
    expect(result.manifest.futureCapability).toEqual({ mode: 'example' });
    expect(result.unsupportedLegacySlots).toEqual([]);
    expect(ghostPermissionItems(result.manifest).map((item) => item.key)).not.toContain(
      'futureCapability',
    );
  });

  it('拒绝 v3 slots、缺 minCindyVersion 和 false 布尔能力，但不设置统一版本下限', () => {
    const base = {
      schemaVersion: 3,
      minCindyVersion: '0.1.61',
      id: 'direct-helper',
      name: 'Direct Helper',
      version: '1.0.0',
      entry: 'main.js',
    };
    expect(validateGhostManifest({ ...base, slots: [] }).ok).toBe(false);
    expect(validateGhostManifest({ ...base, minCindyVersion: undefined }).ok).toBe(false);
    expect(validateGhostManifest({ ...base, minCindyVersion: '0.1.60' }).ok).toBe(true);
    expect(validateGhostManifest({ ...base, notify: false }).ok).toBe(false);
  });

  it('v2 与等价 v3 使用同一权限基线，移除 slots 本身不构成扩权', () => {
    const common = {
      id: 'equivalent-helper',
      name: 'Equivalent Helper',
      version: '1.0.0',
      entry: 'main.js',
      tools: [{ name: 'help', description: '提供帮助' }],
    };
    const legacy = validateGhostManifest({
      ...common,
      schemaVersion: 2,
      slots: ['tool', 'card', 'notify', 'library'],
    });
    const direct = validateGhostManifest({
      ...common,
      schemaVersion: 3,
      minCindyVersion: '0.1.61',
      card: {},
      notify: true,
      library: true,
    });
    expect(legacy.ok && direct.ok).toBe(true);
    if (!legacy.ok || !direct.ok) return;
    expect(ghostPermissionBaselineKey(legacy.manifest)).toBe(
      ghostPermissionBaselineKey(direct.manifest),
    );
    expect(diffGhostPermissionItems(legacy.manifest, direct.manifest).added).toEqual([]);
  });
});

describe('ghost · 芯片型清单(schemaVersion 2)', () => {
  it('全字段合法芯片清单通过', () => {
    const v = validateGhostManifest(goodChipManifest());
    expect(v.ok).toBe(true);
    const manifest = (v as { ok: true; manifest: GhostManifest }).manifest;
    expect(manifest.kind).toBe('chip');
    expect(manifest.entry).toBe('main.js');
    expect(manifest).not.toHaveProperty('slots');
    expect(manifest.panel?.html).toBe('panel.html');
  });

  it('entry 必填且必须是安全相对路径', () => {
    const without = goodChipManifest();
    delete without.entry;
    expect(validateGhostManifest(without).ok).toBe(false);
    for (const entry of ['../evil.js', '/abs.js', 'a\\b.js', 'a//b.js', '.env', 'C:/x.js']) {
      expect(validateGhostManifest({ ...goodChipManifest(), entry }).ok, entry).toBe(false);
    }
    expect(validateGhostManifest({ ...goodChipManifest(), entry: 'src/main.js' }).ok).toBe(true);
  });

  it('v2 slots 必须是数组；允许空值与未知声明，但重复仍拒绝', () => {
    expect(validateGhostManifest({ ...goodChipManifest(), slots: undefined }).ok).toBe(false);
    expect(
      validateGhostManifest({
        ...goodChipManifest(),
        slots: [],
        panel: undefined,
      }).ok,
    ).toBe(true);
    const unknown = validateGhostManifest({
      ...goodChipManifest(),
      slots: ['panel', 'filesystem'],
    });
    expect(unknown.ok).toBe(true);
    if (unknown.ok) expect(unknown.unsupportedLegacySlots).toEqual(['filesystem']);
    expect(validateGhostManifest({ ...goodChipManifest(), slots: ['model', 'model'] }).ok).toBe(
      false,
    );
    const noPanel = goodChipManifest();
    noPanel.slots = ['subscribe', 'tool', 'card', 'model'];
    noPanel.tools = [{ name: 'do_thing', description: '做点事' }];
    delete noPanel.panel;
    expect(validateGhostManifest(noPanel).ok).toBe(true);
  });

  it('agent 槽默认只允许真人点击；background 是单独的高风险加档', () => {
    const userActionOnly = validateGhostManifest({
      ...goodChipManifest(),
      slots: ['panel', 'agent'],
    });
    expect(userActionOnly.ok).toBe(true);
    if (!userActionOnly.ok) return;
    expect(userActionOnly.manifest.agent).toEqual({});
    expect(ghostContentKeys(userActionOnly.manifest)).toContain('slotAgent');
    expect(ghostPermissionItems(userActionOnly.manifest)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: 'agent:user-action',
          kind: 'agent',
          labelKey: 'agentUserAction',
          detailKey: 'agentUserActionDetail',
        }),
      ]),
    );

    const background = validateGhostManifest({
      ...goodChipManifest(),
      slots: ['panel', 'agent'],
      agent: { background: true },
    });
    expect(background.ok).toBe(true);
    if (!background.ok) return;
    expect(background.manifest.agent).toEqual({ background: true });
    expect(ghostPermissionItems(background.manifest).map((item) => item.key)).toEqual(
      expect.arrayContaining(['agent:user-action', 'agent:background']),
    );

    const diff = diffGhostPermissionItems(userActionOnly.manifest, background.manifest);
    expect(diff.added.map((item) => item.key)).toEqual(['agent:background']);
    expect(diff.removed).toHaveLength(0);
  });

  it('agent.schedule 加档:单列一档权限,可与 background / errand 并存(2026-08-04)', () => {
    const sched = validateGhostManifest({
      ...goodChipManifest(),
      slots: ['panel', 'agent'],
      agent: { schedule: true },
    });
    expect(sched.ok).toBe(true);
    if (!sched.ok) return;
    expect(sched.manifest.agent).toEqual({ schedule: true });
    expect(ghostPermissionItems(sched.manifest)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: 'agent:schedule',
          kind: 'agent',
          labelKey: 'agentSchedule',
          detailKey: 'agentScheduleDetail',
        }),
      ]),
    );

    const all = validateGhostManifest({
      ...goodChipManifest(),
      slots: ['panel', 'agent'],
      agent: { background: true, errand: true, schedule: true },
    });
    expect(all.ok).toBe(true);
    if (!all.ok) return;
    expect(all.manifest.agent).toEqual({ background: true, errand: true, schedule: true });

    // 扩权复核必须看得见它:只加 schedule 的更新,added 恰好是这一项。
    const userActionOnly = validateGhostManifest({
      ...goodChipManifest(),
      slots: ['panel', 'agent'],
    });
    expect(userActionOnly.ok).toBe(true);
    if (!userActionOnly.ok) return;
    const diff = diffGhostPermissionItems(userActionOnly.manifest, sched.manifest);
    expect(diff.added.map((item) => item.key)).toEqual(['agent:schedule']);
    expect(diff.removed).toHaveLength(0);

    // schedule: false 且其余非 true = 详单没意义,拒(应省略字段)。
    expect(
      validateGhostManifest({
        ...goodChipManifest(),
        slots: ['panel', 'agent'],
        agent: { schedule: false },
      }).ok,
    ).toBe(false);
    // schedule 非布尔 → 拒。
    expect(
      validateGhostManifest({
        ...goodChipManifest(),
        slots: ['panel', 'agent'],
        agent: { schedule: 'yes' },
      }).ok,
    ).toBe(false);
  });

  it('存量兼容红线:不声明 agent.schedule 的清单,权限项与内容键逐字不变', () => {
    // 这条钉的是仓规红线(plugin-security-and-authoring.md §5):用户升级客户端后
    // 什么都不做,已装插件必须照旧可用 —— 不能因为新增了 schedule 加档,就让任何
    // 老清单多出/少掉一项权限或内容键(那会触发扩权复核、要求用户重新确认)。
    for (const agentNeeds of [undefined, { background: true }, { errand: true }]) {
      const result = validateGhostManifest({
        ...goodChipManifest(),
        slots: ['panel', 'agent'],
        ...(agentNeeds ? { agent: agentNeeds } : {}),
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const keys = ghostPermissionItems(result.manifest).map((item) => item.key);
      expect(keys).not.toContain('agent:schedule');
      expect(ghostContentKeys(result.manifest)).not.toContain('slotSchedule');
    }
  });

  it('agent 详单必须与槽成对，且只接受 background / errand / schedule 三项加档', () => {
    expect(
      validateGhostManifest({
        ...goodChipManifest(),
        agent: { background: true },
      }).ok,
    ).toBe(false);
    expect(
      validateGhostManifest({
        ...goodChipManifest(),
        slots: ['panel', 'agent'],
        agent: { background: false },
      }).ok,
    ).toBe(false);
    expect(
      validateGhostManifest({
        ...goodChipManifest(),
        slots: ['panel', 'agent'],
        agent: 'background',
      }).ok,
    ).toBe(false);
    expect(
      validateGhostManifest({
        ...goodChipManifest(),
        slots: ['panel', 'agent'],
        agent: { background: true, command: 'hidden' },
      }).ok,
    ).toBe(true);
  });

  it('agent.errand 派活加档:单列高风险权限,可与 background 并存(2026-07-31)', () => {
    const errand = validateGhostManifest({
      ...goodChipManifest(),
      slots: ['panel', 'agent'],
      agent: { errand: true },
    });
    expect(errand.ok).toBe(true);
    if (!errand.ok) return;
    expect(errand.manifest.agent).toEqual({ errand: true });
    expect(ghostPermissionItems(errand.manifest)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: 'agent:errand',
          kind: 'agent',
          labelKey: 'agentErrand',
          detailKey: 'agentErrandDetail',
        }),
      ]),
    );

    const both = validateGhostManifest({
      ...goodChipManifest(),
      slots: ['panel', 'agent'],
      agent: { background: true, errand: true },
    });
    expect(both.ok).toBe(true);
    if (!both.ok) return;
    expect(both.manifest.agent).toEqual({ background: true, errand: true });
    expect(ghostPermissionItems(both.manifest).map((item) => item.key)).toEqual(
      expect.arrayContaining(['agent:user-action', 'agent:background', 'agent:errand']),
    );

    // errand: false 与 background 双双非 true = 详单没意义,拒(应省略字段)。
    expect(
      validateGhostManifest({
        ...goodChipManifest(),
        slots: ['panel', 'agent'],
        agent: { errand: false },
      }).ok,
    ).toBe(false);
    // errand 非布尔 → 拒。
    expect(
      validateGhostManifest({
        ...goodChipManifest(),
        slots: ['panel', 'agent'],
        agent: { errand: 'yes' },
      }).ok,
    ).toBe(false);
  });

  it('node 槽只允许包内入口与固定 stdio 协议，并如实生成高风险权限项', () => {
    const raw = {
      ...goodChipManifest(),
      slots: ['panel', 'node'],
      node: {
        entry: 'node/worker.cjs',
        protocol: 'mcp-stdio',
        lifecycle: 'resident',
      },
    };
    const result = validateGhostManifest(raw);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.node).toEqual(raw.node);
    expect(ghostContentKeys(result.manifest)).toContain('slotNode');
    expect(ghostPermissionItems(result.manifest)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: 'node:execute', kind: 'node', labelKey: 'nodeMcp' }),
        expect.objectContaining({ key: 'node:resident', kind: 'node', labelKey: 'nodeResident' }),
      ]),
    );
  });

  it('node 保留未知字段，越界配置和无槽详单仍拒绝；空槽按零能力兼容', () => {
    const withNode = (node: unknown, slots: string[] = ['panel', 'node']) =>
      validateGhostManifest({ ...goodChipManifest(), slots, node });
    expect(withNode({ entry: 'node/a.cjs', protocol: 'json-rpc-stdio' }).ok).toBe(true);
    expect(withNode({ entry: '../a.cjs', protocol: 'json-rpc-stdio' }).ok).toBe(false);
    expect(withNode({ entry: 'node/a.txt', protocol: 'json-rpc-stdio' }).ok).toBe(false);
    expect(withNode({ entry: 'node/a.mjs', protocol: 'json-rpc-stdio' }).ok).toBe(false);
    expect(withNode({ entry: 'node/a.cjs', protocol: 'stdio' }).ok).toBe(false);
    expect(withNode({ entry: 'node/a.cjs', protocol: 'json-rpc-stdio', command: 'node' }).ok).toBe(
      true,
    );
    expect(withNode({ entry: 'node/a.cjs', protocol: 'json-rpc-stdio', args: ['--x'] }).ok).toBe(
      true,
    );
    expect(
      withNode({
        entry: 'node/a.cjs',
        protocol: 'json-rpc-stdio',
        lifecycle: 'resident',
        idleTimeoutSeconds: 60,
      }).ok,
    ).toBe(false);
    expect(withNode({ entry: 'node/a.cjs', protocol: 'json-rpc-stdio' }, ['panel']).ok).toBe(false);
    const emptyNode = validateGhostManifest({
      ...goodChipManifest(),
      slots: ['panel', 'node'],
    });
    expect(emptyNode.ok).toBe(true);
    if (emptyNode.ok) expect(emptyNode.manifest.node).toBeUndefined();
  });

  it('node.secretBindings 逐方法声明保险库凭证并生成单独权限项', () => {
    const result = validateGhostManifest({
      ...goodChipManifest(),
      settingsHtml: 'settings.html',
      slots: ['panel', 'node'],
      node: {
        entry: 'node/worker.cjs',
        protocol: 'json-rpc-stdio',
        secretBindings: [
          {
            key: 'mail_code',
            label: '邮箱授权码',
            methods: ['account/connect', 'mail/action'],
            url: 'https://mail.example.com/settings',
          },
        ],
      },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.node?.secretBindings).toEqual([
      {
        key: 'mail_code',
        label: '邮箱授权码',
        methods: ['account/connect', 'mail/action'],
        url: 'https://mail.example.com/settings',
      },
    ]);
    expect(ghostPermissionItems(result.manifest)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: expect.stringContaining('node:secret:mail_code'),
          kind: 'node',
          labelKey: 'nodeSecret',
          labelArgs: { name: '邮箱授权码' },
        }),
      ]),
    );

    const reordered = validateGhostManifest({
      ...goodChipManifest(),
      settingsHtml: 'settings.html',
      slots: ['panel', 'node'],
      node: {
        entry: 'node/worker.cjs',
        protocol: 'json-rpc-stdio',
        secretBindings: [
          {
            key: 'mail_code',
            label: '邮箱授权码',
            methods: ['mail/action', 'account/connect'],
            url: 'https://mail.example.com/settings',
          },
        ],
      },
    });
    expect(reordered.ok).toBe(true);
    if (!reordered.ok) return;
    const permission = ghostPermissionItems(result.manifest).find((item) =>
      item.key.startsWith('node:secret:mail_code:'),
    );
    const reorderedPermission = ghostPermissionItems(reordered.manifest).find((item) =>
      item.key.startsWith('node:secret:mail_code:'),
    );
    expect(reorderedPermission?.key).toBe(permission?.key);
    expect(reorderedPermission?.detail).toBe('mail/action\naccount/connect');

    expect(ghostExternalLinkUrls(result.manifest)).toContain('https://mail.example.com/settings');
  });

  it('node.secretBindings 缺设置页、坏方法/入口、重复键或与 network 凭证撞名均拒', () => {
    const base = {
      ...goodChipManifest(),
      settingsHtml: 'settings.html',
      slots: ['panel', 'node'],
      node: {
        entry: 'node/worker.cjs',
        entries: ['node/secondary.cjs'],
        protocol: 'json-rpc-stdio',
      },
    };
    const binding = { key: 'mail_code', label: '邮箱授权码', methods: ['mail/action'] };
    expect(
      validateGhostManifest({
        ...base,
        settingsHtml: undefined,
        node: { ...base.node, secretBindings: [binding] },
      }).ok,
    ).toBe(false);
    expect(
      validateGhostManifest({
        ...base,
        node: { ...base.node, secretBindings: [{ ...binding, methods: ['bad method'] }] },
      }).ok,
    ).toBe(false);
    for (const method of ['initialize', 'notifications/initialized']) {
      expect(
        validateGhostManifest({
          ...base,
          node: {
            ...base.node,
            protocol: 'mcp-stdio',
            secretBindings: [{ ...binding, methods: [method] }],
          },
        }).ok,
      ).toBe(false);
    }
    expect(
      validateGhostManifest({
        ...base,
        node: {
          ...base.node,
          protocol: 'json-rpc-stdio',
          secretBindings: [{ ...binding, methods: ['initialize'] }],
        },
      }).ok,
    ).toBe(true);
    expect(
      validateGhostManifest({
        ...base,
        node: { ...base.node, secretBindings: [{ ...binding, entry: 'node/other.cjs' }] },
      }).ok,
    ).toBe(false);
    expect(
      validateGhostManifest({
        ...base,
        node: { ...base.node, secretBindings: [binding, binding] },
      }).ok,
    ).toBe(false);
    expect(
      validateGhostManifest({
        ...base,
        slots: ['panel', 'node', 'network'],
        node: { ...base.node, secretBindings: [binding] },
        network: {
          hosts: ['api.example.com'],
          secrets: [
            {
              key: 'mail_code',
              label: '重复',
              inject: { header: 'Authorization', format: 'Bearer {value}' },
            },
          ],
        },
      }).ok,
    ).toBe(false);
  });

  it('工具详单必须有 tool 槽；空槽按零能力兼容；名/描述/条数校验', () => {
    const withTools = (slots: string[], tools: unknown) =>
      validateGhostManifest({ ...goodChipManifest(), slots, tools });
    // 旧包只写 tool 槽但没有详单，可以安装，运行时不获得工具能力。
    const emptyTool = validateGhostManifest({ ...goodChipManifest(), slots: ['panel', 'tool'] });
    expect(emptyTool.ok).toBe(true);
    if (emptyTool.ok) expect(emptyTool.manifest.tools).toBeUndefined();
    // 有详单仍必须有对应槽。
    expect(withTools(['panel'], [{ name: 'x', description: 'y' }]).ok).toBe(false);
    // 合法
    expect(withTools(['panel', 'tool'], [{ name: 'gen_image', description: '生成图片' }]).ok).toBe(
      true,
    );
    // 名字非法 / 重名 / 描述空 / 超 48 条
    expect(withTools(['panel', 'tool'], [{ name: 'Bad', description: 'y' }]).ok).toBe(false);
    expect(
      withTools(
        ['panel', 'tool'],
        [
          { name: 'a', description: 'y' },
          { name: 'a', description: 'z' },
        ],
      ).ok,
    ).toBe(false);
    expect(withTools(['panel', 'tool'], [{ name: 'a', description: '' }]).ok).toBe(false);
    expect(
      withTools(
        ['panel', 'tool'],
        Array.from({ length: 48 }, (_, i) => ({ name: `t${i}`, description: 'y' })),
      ).ok,
    ).toBe(true);
    expect(
      withTools(
        ['panel', 'tool'],
        Array.from({ length: 49 }, (_, i) => ({ name: `t${i}`, description: 'y' })),
      ),
    ).toEqual({ ok: false, reason: 'tools 必须是 1–48 项的数组' });
  });

  it('@ 资源入口只可引用一个已声明工具，并按已知字段收窄', () => {
    const base = {
      ...goodChipManifest(),
      slots: ['panel', 'tool'],
      tools: [{ name: 'search_issues', description: '只读搜索议题' }],
    };
    const valid = validateGhostManifest({
      ...base,
      atResourceProvider: { tool: 'search_issues' },
    });
    expect(valid.ok).toBe(true);

    const missing = validateGhostManifest({
      ...base,
      atResourceProvider: { tool: 'missing' },
    });
    const extraField = validateGhostManifest({
      ...base,
      atResourceProvider: { tool: 'search_issues', label: 'Issues' },
    });
    expect(missing.ok).toBe(true);
    expect(extraField.ok).toBe(true);
  });

  it('忽略旧 manifest 中无效的同名未知字段', () => {
    const base = {
      ...goodChipManifest(),
      slots: ['panel', 'tool'],
      tools: [{ name: 'search_issues', description: '只读搜索议题' }],
    };
    for (const legacyValue of [null, true, 'legacy', [], {}, { label: 'Issues' }]) {
      const result = validateGhostManifest({
        ...base,
        atResourceProvider: legacyValue,
      });
      expect(result.ok, JSON.stringify(legacyValue)).toBe(true);
    }
  });

  it('@ 资源入口复用 tools；同名未知 v2 slot 只提示、不授权', () => {
    const result = validateGhostManifest({
      ...goodChipManifest(),
      slots: ['panel', 'tool', 'at-resource'],
      tools: [{ name: 'search_issues', description: '只读搜索议题' }],
      atResourceProvider: { tool: 'search_issues' },
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.unsupportedLegacySlots).toEqual(['at-resource']);
  });

  it('@ 资源入口复用原工具执行权，但作为新增调用入口单独披露', () => {
    const raw = {
      ...goodChipManifest(),
      slots: ['panel', 'tool'],
      tools: [{ name: 'search_issues', description: '只读搜索议题' }],
    };
    const before = validateGhostManifest(raw);
    const after = validateGhostManifest({
      ...raw,
      atResourceProvider: { tool: 'search_issues' },
    });
    expect(before.ok && after.ok).toBe(true);
    if (!before.ok || !after.ok) return;
    expect(ghostPermissionBaselineKey(after.manifest)).toBe(
      ghostPermissionBaselineKey(before.manifest),
    );
    expect(diffGhostPermissionItems(before.manifest, after.manifest).added).toEqual([]);
  });

  it('会进入 locale 对象索引的清单 key 统一拒绝对象保留键名', () => {
    const reservedKeys = ['__proto__', 'constructor', 'prototype'];
    const withoutPanel = (manifest: Record<string, unknown>) => {
      const result = { ...manifest };
      delete result.panel;
      return result;
    };

    for (const key of reservedKeys) {
      expect(
        validateGhostManifest(
          withoutPanel({
            ...goodManifest(),
            slots: ['tool'],
            tools: [{ name: key, description: 'Reserved tool' }],
          }),
        ).ok,
        `tool ${key}`,
      ).toBe(false);

      expect(
        validateGhostManifest({
          ...goodManifest(),
          settingsHtml: 'settings.html',
          slots: ['panel', 'network'],
          network: {
            hosts: ['api.example.com'],
            secrets: [
              {
                key,
                label: 'Reserved secret',
                inject: { header: 'Authorization', format: 'Bearer {value}' },
              },
            ],
          },
        }).ok,
        `network secret ${key}`,
      ).toBe(false);

      expect(
        validateGhostManifest({
          ...goodManifest(),
          settingsHtml: 'settings.html',
          slots: ['panel', 'network'],
          network: {
            hosts: [],
            connections: [
              {
                key,
                label: 'Reserved connection',
                inject: { header: 'Authorization', format: 'Bearer {value}' },
              },
            ],
          },
        }).ok,
        `network connection ${key}`,
      ).toBe(false);

      expect(
        validateGhostManifest({
          ...goodManifest(),
          settingsHtml: 'settings.html',
          slots: ['panel', 'node'],
          node: {
            entry: 'node/worker.cjs',
            protocol: 'json-rpc-stdio',
            secretBindings: [{ key, label: 'Reserved node secret', methods: ['run'] }],
          },
        }).ok,
        `node secret ${key}`,
      ).toBe(false);

      expect(
        validateGhostManifest(
          JSON.parse(
            JSON.stringify({
              ...goodManifest(),
              settingsHtml: 'settings.html',
              setup: {
                requires: [{ anyOf: [{ kv: key, label: 'Reserved setup value' }] }],
              },
            }),
          ),
        ).ok,
        `setup kv ${key}`,
      ).toBe(false);
    }
  });

  it('panel.html 与 panel 槽必须成对出现', () => {
    // 有 html 无 panel 槽
    expect(validateGhostManifest({ ...goodChipManifest(), slots: ['model'] }).ok).toBe(false);
    // 有 panel 槽无 html
    const noHtml = goodChipManifest();
    (noHtml.panel as Record<string, unknown>).html = undefined;
    delete (noHtml.panel as Record<string, unknown>).html;
    expect(validateGhostManifest(noHtml).ok).toBe(false);
  });

  it('v2 mainView 与 main-view 槽严格成对，最低版本保持可选', () => {
    expect(GHOST_MAIN_VIEW_ICONS).toEqual([
      'puzzle',
      'globe',
      'code',
      'folder',
      'database',
      'chart-column',
      'image',
      'message-circle',
      'calendar-days',
    ]);
    const valid = validateGhostManifest({
      ...goodChipManifest(),
      minCindyVersion: '1.2.3',
      slots: ['panel', 'main-view'],
      mainView: { title: '工作台', icon: 'globe', html: 'ui/main-view.html' },
    });
    expect(valid.ok).toBe(true);
    if (valid.ok)
      expect(valid.manifest.mainView).toEqual({
        title: '工作台',
        icon: 'globe',
        html: 'ui/main-view.html',
      });

    expect(
      validateGhostManifest({
        ...goodChipManifest(),
        slots: ['panel', 'main-view'],
        mainView: { html: 'main-view.html' },
      }).ok,
    ).toBe(true);
    expect(
      validateGhostManifest({
        ...goodChipManifest(),
        minCindyVersion: '1.2.3',
        mainView: { html: 'main-view.html' },
      }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining('main-view') });
    expect(
      validateGhostManifest({
        ...goodChipManifest(),
        minCindyVersion: '1.2.3',
        slots: ['panel', 'main-view'],
      }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining('mainView') });
    expect(
      validateGhostManifest({
        ...goodChipManifest(),
        minCindyVersion: '1.2.3',
        slots: ['panel', 'main-view'],
        mainView: { html: '../escape.html' },
      }).ok,
    ).toBe(false);
    expect(
      validateGhostManifest({
        ...goodChipManifest(),
        minCindyVersion: '1.2.3',
        slots: ['panel', 'main-view'],
        mainView: { html: 'assets/AUX.html' },
      }).ok,
    ).toBe(false);
    expect(
      validateGhostManifest({
        ...goodChipManifest(),
        minCindyVersion: '1.2.3',
        slots: ['panel', 'main-view'],
        mainView: { html: 'main-view.html', position: 'left' },
      }),
    ).toMatchObject({ ok: true, manifest: { mainView: { position: 'left' } } });
    expect(
      validateGhostManifest({
        ...goodChipManifest(),
        minCindyVersion: '1.2.3',
        slots: ['panel', 'main-view'],
        mainView: { html: 'main-view.html', icon: 'plugin' },
      }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining('mainView.icon') });
    expect(
      validateGhostManifest({
        ...goodChipManifest(),
        minCindyVersion: '1.2.3',
        slots: ['panel', 'main-view'],
        mainView: { html: 'main-view.html', icon: 'globe-2' },
      }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining('puzzle / globe / code') });
  });

  it('显式指令 command:字符规则 + 必须有工具可干活', () => {
    const chipWithTool = () => ({
      ...goodChipManifest(),
      slots: ['panel', 'tool'],
      tools: [{ name: 'gen_image', description: '生成图片' }],
    });
    expect(validateGhostManifest({ ...chipWithTool(), command: '画图' }).ok).toBe(true);
    expect(validateGhostManifest({ ...chipWithTool(), command: 'draw' }).ok).toBe(true);
    expect(validateGhostManifest({ ...chipWithTool(), command: '' }).ok).toBe(false);
    expect(validateGhostManifest({ ...chipWithTool(), command: 'a b' }).ok).toBe(false);
    expect(validateGhostManifest({ ...chipWithTool(), command: 'a/b' }).ok).toBe(false);
    expect(validateGhostManifest({ ...chipWithTool(), command: 'x'.repeat(33) }).ok).toBe(false);
    // 没有工具的指令无事可做
    expect(validateGhostManifest({ ...goodChipManifest(), command: '画图' }).ok).toBe(false);
  });

  it('settingsHtml 可选,给了必须是安全相对路径', () => {
    expect(validateGhostManifest({ ...goodChipManifest(), settingsHtml: 'settings.html' }).ok).toBe(
      true,
    );
    expect(validateGhostManifest({ ...goodChipManifest(), settingsHtml: '../s.html' }).ok).toBe(
      false,
    );
  });
});

describe('ghost · keywords(语义触发扩展词表)', () => {
  function chipWithKeywords(keywords: unknown): Record<string, unknown> {
    return {
      ...goodChipManifest(),
      slots: ['tool', 'panel'],
      tools: [{ name: 'gen_image', description: '生成图片' }],
      keywords,
    };
  }

  it('合法词表通过,重复词(大小写折叠)静默去重', () => {
    const v = validateGhostManifest(chipWithKeywords(['插画', '配图', 'Draw', 'draw ']));
    expect(v.ok, JSON.stringify(v)).toBe(true);
    if (v.ok) expect(v.manifest.keywords).toEqual(['插画', '配图', 'Draw']);
  });

  it('单字词 / 超长词 / 空数组 / 超过 8 个 → 拒', () => {
    expect(validateGhostManifest(chipWithKeywords(['画'])).ok).toBe(false);
    expect(validateGhostManifest(chipWithKeywords(['x'.repeat(25)])).ok).toBe(false);
    expect(validateGhostManifest(chipWithKeywords([])).ok).toBe(false);
    expect(validateGhostManifest(chipWithKeywords(Array(9).fill('插画'))).ok).toBe(false);
  });

  it('没 tools 光有 keywords → 拒', () => {
    const m = chipWithKeywords(['插画']);
    delete m.tools;
    m.slots = ['panel'];
    expect(validateGhostManifest(m).ok).toBe(false);
  });
});

describe('ghost · cindy 能力详单校验(字段旧名 model 别名兼容)', () => {
  function chipWithModel(model: unknown): Record<string, unknown> {
    return { ...goodChipManifest(), model };
  }

  it('合法详单:类目 image + 动作 generate/edit', () => {
    const v = validateGhostManifest(chipWithModel({ image: ['generate', 'edit'] }));
    expect(v.ok, JSON.stringify(v)).toBe(true);
    expect(v.ok && v.manifest.cindy).toEqual({ image: ['generate', 'edit'] });
  });

  it('有槽无详单允许装入(老包兼容,运行时零能力)', () => {
    const v = validateGhostManifest(goodChipManifest());
    expect(v.ok).toBe(true);
    expect(v.ok && v.manifest.cindy).toBeUndefined();
  });

  it('有详单但 slots 没有 model → 拒', () => {
    const m = chipWithModel({ image: ['generate'] });
    m.slots = ['panel'];
    const v = validateGhostManifest(m);
    expect(v.ok).toBe(false);
    expect(!v.ok && v.reason).toContain('cindy');
  });

  it('空数组 / 空对象 / 重复动作 / 非对象仍拒绝', () => {
    for (const bad of [
      { image: [] },
      {},
      { image: ['generate', 'generate'] },
      'image',
      { media: [] },
      { search: [] },
    ]) {
      const v = validateGhostManifest(chipWithModel(bad));
      expect(v.ok, JSON.stringify(bad)).toBe(false);
    }
  });

  // #784:media 类目落位必须独立成键——曾经的 `else cindy.video = …` 兜底
  // 分支会把新类目的动作静默塞进 video,校验层还照样放行。
  it('media 类目落进 cindy.media,不串到 video', () => {
    const v = validateGhostManifest(chipWithModel({ media: ['deposit'] }));
    expect(v.ok, JSON.stringify(v)).toBe(true);
    expect(v.ok && v.manifest.cindy).toEqual({ media: ['deposit'] });
    expect(v.ok && v.manifest.cindy?.video).toBeUndefined();
  });

  it('三类目可同时声明', () => {
    const v = validateGhostManifest(
      chipWithModel({ image: ['generate', 'edit'], video: ['edit'], media: ['deposit'] }),
    );
    expect(v.ok, JSON.stringify(v)).toBe(true);
    expect(v.ok && v.manifest.cindy).toEqual({
      image: ['generate', 'edit'],
      video: ['edit'],
      media: ['deposit'],
    });
  });

  // 2026-07-31 快问快答:text 类目独立落位(同 #784 的落位纪律),权限清单
  // 单独成行(cindy:text.oneshot,带固定说明)。
  it('text 类目落进 cindy.text,并生成 cindy:text.oneshot 权限行', () => {
    const v = validateGhostManifest(chipWithModel({ text: ['oneshot'] }));
    expect(v.ok, JSON.stringify(v)).toBe(true);
    if (!v.ok) return;
    expect(v.manifest.cindy).toEqual({ text: ['oneshot'] });
    expect(v.manifest.cindy?.image).toBeUndefined();
    expect(v.manifest.cindy?.video).toBeUndefined();
    expect(ghostPermissionItems(v.manifest)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: 'cindy:text.oneshot',
          kind: 'cindy',
          labelKey: 'cindyTextOneshot',
          detailKey: 'cindyTextOneshotDetail',
        }),
      ]),
    );
  });

  // 2026-08-04 文本转向量:embed 类目独立落位(同 #784 的落位纪律),权限清单
  // 单独成行,说明里插值单次条数上限(常量单源,四份 locale 自动跟随)。
  it('embed 类目落进 cindy.embed,并生成带条数上限的 cindy:embed.text 权限行', () => {
    const v = validateGhostManifest(chipWithModel({ embed: ['text'] }));
    expect(v.ok, JSON.stringify(v)).toBe(true);
    if (!v.ok) return;
    expect(v.manifest.cindy).toEqual({ embed: ['text'] });
    expect(v.manifest.cindy?.text).toBeUndefined();
    expect(v.manifest.cindy?.image).toBeUndefined();
    expect(ghostPermissionItems(v.manifest)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: 'cindy:embed.text',
          kind: 'cindy',
          labelKey: 'cindyEmbedText',
          detailKey: 'cindyEmbedTextDetail',
          detailArgs: { max: String(GHOST_CINDY_EMBED_MAX_TEXTS) },
        }),
      ]),
    );
  });

  it('embed 保留未知动作，空数组仍拒绝', () => {
    expect(validateGhostManifest(chipWithModel({ embed: ['image'] })).ok).toBe(true);
    expect(validateGhostManifest(chipWithModel({ embed: ['vector'] })).ok).toBe(true);
    expect(validateGhostManifest(chipWithModel({ embed: [] })).ok).toBe(false);
  });

  it('text 保留未知动作，空数组仍拒绝;五类目可同时声明', () => {
    expect(validateGhostManifest(chipWithModel({ text: ['complete'] })).ok).toBe(true);
    expect(validateGhostManifest(chipWithModel({ text: [] })).ok).toBe(false);
    const v = validateGhostManifest(
      chipWithModel({
        image: ['generate'],
        video: ['edit'],
        media: ['deposit'],
        text: ['oneshot'],
        embed: ['text'],
      }),
    );
    expect(v.ok, JSON.stringify(v)).toBe(true);
    expect(v.ok && v.manifest.cindy).toEqual({
      image: ['generate'],
      video: ['edit'],
      media: ['deposit'],
      text: ['oneshot'],
      embed: ['text'],
    });
  });

  it('search 类目落进 cindy.search，并生成独立的 Web Search 权限行', () => {
    const manifest = chipWithModel({ search: ['web'] });
    manifest.slots = ['panel', 'cindy', 'tool'];
    manifest.tools = [{ name: 'research', description: '查询资料' }];
    const v = validateGhostManifest(manifest);
    expect(v.ok, JSON.stringify(v)).toBe(true);
    if (!v.ok) return;
    expect(v.manifest.cindy).toEqual({ search: ['web'] });
    expect(ghostPermissionItems(v.manifest)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: 'cindy:search.web',
          kind: 'cindy',
          labelKey: 'cindySearchWeb',
          detailKey: 'cindySearchWebDetail',
        }),
      ]),
    );
  });

  // 2026-08-05:oneshotModel 快问快答偏好模型(标量意图键,不是类目;
  // 必须与 text.oneshot 成对;权限行说明换带模型版本,装入即知情)。
  it('oneshotModel 合法声明:落 cindy.oneshotModel,权限行说明带模型', () => {
    const v = validateGhostManifest(
      chipWithModel({ text: ['oneshot'], oneshotModel: 'codex/gpt-5.5' }),
    );
    expect(v.ok, JSON.stringify(v)).toBe(true);
    if (!v.ok) return;
    expect(v.manifest.cindy).toEqual({ text: ['oneshot'], oneshotModel: 'codex/gpt-5.5' });
    expect(ghostPermissionItems(v.manifest)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: 'cindy:text.oneshot',
          detailKey: 'cindyTextOneshotModelDetail',
          detailArgs: { model: 'codex/gpt-5.5' },
        }),
      ]),
    );
  });

  it('search.web 缺少 tool 槽或工具声明时拒装', () => {
    const withoutTool = validateGhostManifest(chipWithModel({ search: ['web'] }));
    expect(withoutTool.ok).toBe(false);
    expect(!withoutTool.ok && withoutTool.reason).toContain('tool');
  });

  it('oneshotModel 形态非法 / 无 text.oneshot 本体单挂 → 拒', () => {
    for (const bad of [
      { text: ['oneshot'], oneshotModel: '' },
      { text: ['oneshot'], oneshotModel: '   ' },
      { text: ['oneshot'], oneshotModel: 42 },
      { text: ['oneshot'], oneshotModel: 'x'.repeat(129) },
      { oneshotModel: 'codex/gpt-5.5' },
      { image: ['generate'], oneshotModel: 'gpt-5.5' },
    ]) {
      const v = validateGhostManifest(chipWithModel(bad));
      expect(v.ok, JSON.stringify(bad)).toBe(false);
    }
  });

  // 2026-08-05 review:权限指纹必须含 detailKey/detailArgs——同一 key 的固定说明
  // 随声明变(新增/改/删 oneshotModel),只看 key+detail 会把变化漏判成"权限面
  // 没变",更新时用户看不到重新确认。
  it('oneshotModel 新增/变更/移除都算权限面变化(diff/基线/未审三条路径)', () => {
    const plain = validateGhostManifest(chipWithModel({ text: ['oneshot'] }));
    const declared = validateGhostManifest(
      chipWithModel({ text: ['oneshot'], oneshotModel: 'codex/gpt-5.5' }),
    );
    const declared2 = validateGhostManifest(
      chipWithModel({ text: ['oneshot'], oneshotModel: 'gpt-5.5' }),
    );
    if (!plain.ok || !declared.ok || !declared2.ok) throw new Error('fixture 应合法');

    // 新增声明:diff 标 added+removed(key 同、说明变),基线不同,未审列出。
    const addDiff = diffGhostPermissionItems(plain.manifest, declared.manifest);
    expect(addDiff.added.map((i) => i.key)).toEqual(['cindy:text.oneshot']);
    expect(addDiff.removed.map((i) => i.key)).toEqual(['cindy:text.oneshot']);
    expect(ghostPermissionBaselineKey(plain.manifest)).not.toBe(
      ghostPermissionBaselineKey(declared.manifest),
    );
    expect(
      unreviewedGhostPermissionItems(plain.manifest, plain.manifest, declared.manifest).map(
        (i) => i.key,
      ),
    ).toEqual(['cindy:text.oneshot']);

    // 改模型:同样算变化。
    expect(
      diffGhostPermissionItems(declared.manifest, declared2.manifest).added.map((i) => i.key),
    ).toEqual(['cindy:text.oneshot']);

    // 移除声明:同样算变化。
    expect(
      diffGhostPermissionItems(declared.manifest, plain.manifest).added.map((i) => i.key),
    ).toEqual(['cindy:text.oneshot']);

    // 声明原样:三条路径都认为无变化。
    const same = validateGhostManifest(
      chipWithModel({ text: ['oneshot'], oneshotModel: 'codex/gpt-5.5' }),
    );
    if (!same.ok) throw new Error('fixture 应合法');
    expect(diffGhostPermissionItems(declared.manifest, same.manifest).added).toEqual([]);
    expect(ghostPermissionBaselineKey(declared.manifest)).toBe(
      ghostPermissionBaselineKey(same.manifest),
    );
    expect(
      unreviewedGhostPermissionItems(declared.manifest, declared.manifest, same.manifest),
    ).toEqual([]);
  });
});

describe('ghost · model → cindy 旧名兼容(2026-07-11 更名)', () => {
  it("slots 里的 'model' 与字段 model 都归一化为 cindy(老包不消失)", () => {
    const v = validateGhostManifest({
      ...goodChipManifest(),
      slots: ['panel', 'model'],
      model: { image: ['generate'] },
    });
    expect(v.ok, JSON.stringify(v)).toBe(true);
    expect(v.ok && v.manifest).not.toHaveProperty('slots');
    expect(v.ok && v.manifest.cindy).toEqual({ image: ['generate'] });
    expect(v.ok && (v.manifest as unknown as Record<string, unknown>).model).toBeUndefined();
  });

  it("新旧字段并存时以 cindy 为准；无详单的 model/cindy 槽同时丢弃", () => {
    const both = validateGhostManifest({
      ...goodChipManifest(),
      slots: ['panel', 'cindy'],
      cindy: { image: ['generate', 'edit'] },
      model: { image: ['generate'] },
    });
    expect(both.ok && both.manifest.cindy).toEqual({ image: ['generate', 'edit'] });

    const dup = validateGhostManifest({
      ...goodChipManifest(),
      slots: ['panel', 'model', 'cindy'],
    });
    expect(dup.ok).toBe(true);
    if (dup.ok) expect(dup.manifest.cindy).toBeUndefined();
  });
});

describe('ghost · subscribe 订阅详单校验(卡槽①,2026-07-12)', () => {
  const withSub = (subscribe: unknown, extra: Record<string, unknown> = {}) => ({
    ...goodManifest(),
    slots: ['panel', 'subscribe'],
    subscribe,
    ...extra,
  });

  // Unit / installation disclosure: the new content topic needs its own visible
  // capability row; the legacy turn-only manifest must retain its original row.
  it('discloses tool execution content separately while retaining legacy topic permissions', () => {
    const result = validateGhostManifest(withSub({ topics: ['turn', 'tool-execution'] }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(ghostPermissionItems(result.manifest)).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'subscribe:topics', labelKey: 'subscribeTopics' }),
      expect.objectContaining({ key: 'subscribe:topics:tool-execution', labelKey: 'subscribeToolExecution', detailKey: 'subscribeToolExecutionDetail' }),
    ]));
    const old = validateGhostManifest(withSub({ topics: ['turn'] }));
    expect(old.ok && ghostPermissionItems(old.manifest).some(item => item.key === 'subscribe:topics:tool-execution')).toBe(false);
  });

  it('topics 合法值放行并归一化进清单', () => {
    const r = validateGhostManifest(withSub({ topics: ['turn', 'session', 'activity'] }));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.manifest.subscribe).toEqual({ topics: ['turn', 'session', 'activity'] });
  });

  // Installation disclosure: applying to every task of this computer is its own permission row,
  // shown only when the manifest declares it, and only pure optimisation controls may declare it.
  it('defaultOn 只接受纯优化节点,并单列一项权限', () => {
    const hooks = ['will-model-request', 'did-tool-result'];
    const result = validateGhostManifest(withSub({ hooks, defaultOn: true }));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.manifest.subscribe).toEqual({ hooks, defaultOn: true });
      expect(ghostPermissionItems(result.manifest)).toEqual(expect.arrayContaining([
        expect.objectContaining({ key: 'runtime-default-on', labelKey: 'runtimeDefaultOn' }),
      ]));
    }
    expect(validateGhostManifest(withSub({ hooks: ['will-model-request', 'will-start-turn'], defaultOn: true })).ok).toBe(false);
    expect(validateGhostManifest(withSub({ hooks, defaultOn: false })).ok).toBe(false);
    const plain = validateGhostManifest(withSub({ hooks }));
    expect(plain.ok && ghostPermissionItems(plain.manifest).some(item => item.key === 'runtime-default-on')).toBe(false);
  });

  // Compatibility: Hosts that predate this field never validated it, so installed snapshots may
  // carry `defaultOn: false` or a non-optimisation hook set. Such a snapshot must keep every other
  // capability and merely lose default-on; only newly installed packages are rejected.
  it('installed snapshots keep a historical defaultOn declaration usable but never default-on', () => {
    const hooks = ['will-model-request', 'did-tool-result'];
    for (const subscribe of [
      { hooks, defaultOn: false },
      { hooks, defaultOn: 'true' },
      { hooks: ['will-model-request', 'will-start-turn'], defaultOn: true },
    ]) {
      const installed = validateInstalledGhostManifest(withSub(subscribe));
      expect(installed.ok).toBe(true);
      if (!installed.ok) continue;
      expect(installed.manifest.subscribe?.defaultOn).toBeUndefined();
      expect(ghostPermissionItems(installed.manifest).some(item => item.key === 'runtime-default-on')).toBe(false);
    }
    const legacy = withSub({ defaultOn: false });
    for (const read of [validateInstalledGhostManifest, validateStoredGhostManifest]) {
      const result = read(legacy);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.manifest.subscribe).toBeUndefined();
      expect(read(withSub({})).ok).toBe(false);
    }
    expect(validateGhostManifest(legacy).ok).toBe(false);
    const valid = validateInstalledGhostManifest(withSub({ hooks, defaultOn: true }));
    expect(valid.ok).toBe(true);
    if (valid.ok) expect(valid.manifest.subscribe).toEqual({ hooks, defaultOn: true });
  });

  it('hooks 必须搭配 launch:"resident",否则拒装', () => {
    const noResident = validateGhostManifest(withSub({ hooks: ['will-user-message'] }));
    expect(noResident.ok).toBe(false);
    if (!noResident.ok) expect(noResident.reason).toContain('resident');

    const ok = validateGhostManifest(
      withSub({ hooks: ['will-user-message'] }, { launch: 'resident' }),
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.manifest.subscribe).toEqual({ hooks: ['will-user-message'] });
  });

  it('保留未知主题和钩子，空对象/空数组/无槽有详单仍拒绝', () => {
    expect(validateGhostManifest(withSub({ topics: ['messages'] })).ok).toBe(true);
    expect(
      validateGhostManifest(withSub({ hooks: ['will-tool-call'] }, { launch: 'resident' })).ok,
    ).toBe(true);
    expect(validateGhostManifest(withSub({})).ok).toBe(false);
    expect(validateGhostManifest(withSub({ topics: [] })).ok).toBe(false);
    expect(validateGhostManifest(withSub({ topics: ['turn', 'turn'] })).ok).toBe(false);
    expect(validateGhostManifest({ ...goodManifest(), subscribe: { topics: ['turn'] } }).ok).toBe(
      false,
    ); // slots 没含 subscribe
  });

  it('有槽无详单允许装入(零事件,老包语义)', () => {
    const r = validateGhostManifest({ ...goodManifest(), slots: ['panel', 'subscribe'] });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.manifest.subscribe).toBeUndefined();
  });

  it('权限清单两档:hooks 排最顶加重,topics 常规位;无详单不列', () => {
    const both = validateGhostManifest(
      withSub({ topics: ['turn'], hooks: ['will-user-message'] }, { launch: 'resident' }),
    );
    expect(both.ok).toBe(true);
    if (both.ok) {
      const items = ghostPermissionItems(both.manifest);
      expect(items[0]).toMatchObject({ key: 'subscribe:hooks', labelKey: 'subscribeHooks' });
      expect(items.some((i) => i.key === 'subscribe:topics')).toBe(true);
    }
    const bare = validateGhostManifest({ ...goodManifest(), slots: ['panel', 'subscribe'] });
    if (bare.ok) {
      expect(ghostPermissionItems(bare.manifest).some((i) => i.kind === 'subscribe')).toBe(false);
    }
  });

  it('activity 单列一项权限,从 turn 加订阅 activity 计入扩张;turn/session 清单逐字不变', () => {
    const turnOnly = validateGhostManifest(withSub({ topics: ['turn'] }));
    const withActivity = validateGhostManifest(withSub({ topics: ['turn', 'activity'] }));
    const turnAndSession = validateGhostManifest(withSub({ topics: ['turn', 'session'] }));
    expect(turnOnly.ok && withActivity.ok && turnAndSession.ok).toBe(true);
    if (!turnOnly.ok || !withActivity.ok || !turnAndSession.ok) return;

    // activity 是独立一项(带自己的 label/detail),不并进固定的 subscribe:topics。
    expect(ghostPermissionItems(withActivity.manifest).map((i) => i.key)).toContain(
      'subscribe:topics:activity',
    );
    expect(
      ghostPermissionItems(withActivity.manifest).find(
        (i) => i.key === 'subscribe:topics:activity',
      ),
    ).toMatchObject({ labelKey: 'subscribeActivity', detailKey: 'subscribeActivityDetail' });

    // 存量插件更新时新增 activity 必须被权限扩张检测抓到(plugin-market 要求复核)。
    const added = diffGhostPermissionItems(turnOnly.manifest, withActivity.manifest).added;
    expect(added.map((i) => i.key)).toEqual(['subscribe:topics:activity']);

    // 只动 turn / session 的存量插件权限清单不 churn(批准状态不受影响)。
    expect(diffGhostPermissionItems(turnOnly.manifest, turnAndSession.manifest).added).toEqual([]);
    expect(
      ghostPermissionItems(turnAndSession.manifest).filter((i) => i.kind === 'subscribe'),
    ).toEqual(ghostPermissionItems(turnOnly.manifest).filter((i) => i.kind === 'subscribe'));

    // 取消订阅 activity 应报为 removed。
    expect(
      diffGhostPermissionItems(withActivity.manifest, turnOnly.manifest).removed.map((i) => i.key),
    ).toEqual(['subscribe:topics:activity']);
  });

  it('纯 activity 订阅不显示 turn/session 那行:确认框不凭空多报能力', () => {
    const activityOnly = validateGhostManifest(withSub({ topics: ['activity'] }));
    expect(activityOnly.ok).toBe(true);
    if (!activityOnly.ok) return;
    const keys = ghostPermissionItems(activityOnly.manifest)
      .filter((i) => i.kind === 'subscribe')
      .map((i) => i.key);
    // 网关不会给它投 turn / session,所以固定的 subscribe:topics 一行不该出现。
    expect(keys).toEqual(['subscribe:topics:activity']);
  });

  it('订阅 session 或 turn 任一都产出旧 subscribe:topics(存量批准状态不 churn)', () => {
    for (const topics of [['turn'], ['session'], ['turn', 'session'], ['session', 'activity']]) {
      const v = validateGhostManifest(withSub({ topics }));
      expect(v.ok).toBe(true);
      if (!v.ok) return;
      expect(ghostPermissionItems(v.manifest).map((i) => i.key)).toContain('subscribe:topics');
    }
  });

  it('市场能力上限按具体订阅 topic 比较，不把 turn 与 session 当成同一授权', () => {
    const turnOnly = validateGhostManifest(withSub({ topics: ['turn'] }));
    const sessionOnly = validateGhostManifest(withSub({ topics: ['session'] }));
    expect(turnOnly.ok && sessionOnly.ok).toBe(true);
    if (!turnOnly.ok || !sessionOnly.ok) return;

    expect(
      unreviewedGhostPermissionItems(turnOnly.manifest, undefined, sessionOnly.manifest),
    ).toEqual([]);
    expect(
      ghostSubscribeAuthorizationWithinCap(turnOnly.manifest, sessionOnly.manifest),
    ).toBe(false);
    expect(ghostSubscribeAuthorizationWithinCap(turnOnly.manifest, turnOnly.manifest)).toBe(true);
  });

  it('will-assistant-message:出口钩子合法(继承 resident 要求),单列一档权限行', () => {
    const noResident = validateGhostManifest(withSub({ hooks: ['will-assistant-message'] }));
    expect(noResident.ok).toBe(false); // resident 要求 key 在 hooks 非空,自动覆盖新钩子

    const both = validateGhostManifest(
      withSub({ hooks: ['will-user-message', 'will-assistant-message'] }, { launch: 'resident' }),
    );
    expect(both.ok).toBe(true);
    if (both.ok) {
      const items = ghostPermissionItems(both.manifest);
      // 两个钩点各一行,都在最顶(拦截最重),入口在出口之前。
      expect(items[0]).toMatchObject({ key: 'subscribe:hooks', labelKey: 'subscribeHooks' });
      expect(items[1]).toMatchObject({
        key: 'subscribe:hooks:assistant',
        labelKey: 'subscribeAssistantReply',
      });
    }
    // 只声明出口钩子:只出该行,不误带入口行。
    const outOnly = validateGhostManifest(
      withSub({ hooks: ['will-assistant-message'] }, { launch: 'resident' }),
    );
    if (outOnly.ok) {
      const items = ghostPermissionItems(outOnly.manifest);
      expect(items.some((i) => i.key === 'subscribe:hooks:assistant')).toBe(true);
      expect(items.some((i) => i.key === 'subscribe:hooks')).toBe(false);
    }
  });
});

describe('ghost · description(自我介绍)', () => {
  it('可选携带,原样输出;超长/空串/非字符串拒', () => {
    const base = validateGhostManifest({ ...goodManifest(), description: '画图小助手' });
    expect(base.ok && base.manifest.description).toBe('画图小助手');
    const chip = validateGhostManifest({ ...goodChipManifest(), description: '画图小助手' });
    expect(chip.ok && chip.manifest.description).toBe('画图小助手');

    for (const bad of ['', '  ', 'x'.repeat(GHOST_MANIFEST_SUMMARY_MAX_CHARS + 1), 42]) {
      expect(
        validateGhostManifest({ ...goodManifest(), description: bad }).ok,
        JSON.stringify(bad),
      ).toBe(false);
    }
  });
});

describe('ghost · panel.position 校验', () => {
  it('left / right / top / bottom 都是真实的边(页签组落地后 right 不再并入 left);野值拒', () => {
    const withPos = (position: unknown) => ({
      ...goodManifest(),
      panel: { title: 'Hello', html: 'panel.html', position },
    });
    for (const side of ['left', 'right', 'top', 'bottom'] as const) {
      const v = validateGhostManifest(withPos(side));
      expect(v.ok && v.manifest.panel?.position).toBe(side);
    }
    expect(validateGhostManifest(withPos('center')).ok).toBe(false);
  });

  // 测试价值
  // - 生产入口与可观察结果:validateGhostManifest 对 mainView.open / side 的校验;可观察的是
  //   合法组合原样保留、open 野值拒、side 在 open 非 sidebar 时拒(规则 9 不静默忽略)。
  // - Bug / 规则依据:插件可声明左侧栏入口的默认打开方式(页签组模型第三阶段)。
  // - 现有覆盖缺口:mainView 此前只有 html / title / icon 用例。
  // - 最小失败输入:{ open: 'sidebar', side: 'left' }。
  // - tier:unit。
  it('mainView.open / side:合法组合保留,open 野值与 open 非 sidebar 时的 side 都拒', () => {
    const withView = (mainView: Record<string, unknown>) => ({
      ...goodChipManifest(),
      minCindyVersion: '1.2.3',
      slots: ['panel', 'main-view'],
      mainView: { html: 'main-view.html', ...mainView },
    });
    expect(validateGhostManifest(withView({ open: 'sidebar', side: 'left' }))).toMatchObject({
      ok: true,
      manifest: { mainView: { open: 'sidebar', side: 'left' } },
    });
    expect(validateGhostManifest(withView({ open: 'window' }))).toMatchObject({
      ok: true,
      manifest: { mainView: { open: 'window' } },
    });
    expect(validateGhostManifest(withView({ open: 'popup' })).ok).toBe(false);
    expect(validateGhostManifest(withView({ open: 'page', side: 'left' })).ok).toBe(false);
    expect(validateGhostManifest(withView({ side: 'left' })).ok).toBe(false);
    expect(validateGhostManifest(withView({ open: 'sidebar', side: 'middle' })).ok).toBe(false);
    // multiple:只接受字面量 true(缺省单实例,主机互斥整页与页签)。
    expect(validateGhostManifest(withView({ multiple: true }))).toMatchObject({
      ok: true,
      manifest: { mainView: { multiple: true } },
    });
    expect(validateGhostManifest(withView({ multiple: false })).ok).toBe(false);
    expect(validateGhostManifest(withView({ multiple: 'yes' })).ok).toBe(false);
  });

  // - 生产入口与可观察结果:validateGhostManifest / 本地化 / 入口白名单 / 权限差异对 taskView 的处理。
  // - Bug / 规则依据:插件可声明跟对话的任务页(按任务存在右侧栏,随任务切换)。
  // - 现有覆盖缺口:taskView 是新字段。
  // - 最小失败输入:taskView.html 缺失、与 slot 不成对。
  // - tier:unit。
  it('taskView:合法声明保留并放行入口、本地化标题、作为新增能力;html 缺失或与槽不成对都拒', () => {
    const withTask = (taskView: unknown, slots = ['panel', 'task-view']) => ({
      ...goodChipManifest(),
      minCindyVersion: '1.2.3',
      slots,
      taskView,
    });
    const ok = validateGhostManifest(withTask({ title: '模拟器', html: 'task.html' }));
    expect(ok).toMatchObject({ ok: true, manifest: { taskView: { title: '模拟器', html: 'task.html' } } });
    if (!ok.ok) throw new Error('expected a valid manifest');
    expect(ghostWebviewEntryPaths(ok.manifest)).toContain('/task.html');
    expect(diffGhostPermissionItems({ ...ok.manifest, taskView: undefined }, ok.manifest).added).toEqual([
      expect.objectContaining({ key: 'task-view', kind: 'task-view', labelKey: 'taskView' }),
    ]);
    const locale = validateGhostManifestLocaleResource({ taskView: { title: 'Simulator' } }, ok.manifest);
    expect(locale.ok && resolveGhostManifestLocale(ok.manifest, locale.resource).taskView?.title).toBe('Simulator');

    // 声明任务页 + node + 回环预览的插件,其页面可嵌入自己的本机画面;缺 node 就不行。
    const embed = { ...ok.manifest, node: { entry: 'node/worker.cjs', protocol: 'json-rpc-stdio' as const }, preview: { hosts: ['127.0.0.1'] } };
    expect(ghostPanelLoopbackEmbedAllowed({ ...embed, panel: undefined })).toBe(true);
    expect(ghostPanelLoopbackEmbedAllowed({ ...embed, panel: undefined, node: undefined })).toBe(false);
    expect(validateGhostManifest(withTask({ title: '模拟器' })).ok).toBe(false);
    expect(validateGhostManifest(withTask({ html: '../task.html' })).ok).toBe(false);
    expect(validateGhostManifest(withTask({ html: 'task.html' }, ['panel'])).ok).toBe(false);
    expect(validateGhostManifest(withTask(undefined, ['panel', 'task-view'])).ok).toBe(false);
  });

  it("'tab'(右侧栏页签)通过;tab 时 minWidth/defaultFraction 收词明确拒绝", () => {
    const tab = validateGhostManifest({
      ...goodManifest(),
      panel: { title: 'Hello', html: 'panel.html', position: 'tab' },
    });
    expect(tab.ok && tab.manifest.panel?.position).toBe('tab');

    // 页签没有拖缝宽度语义:带停靠专属字段必须明确拒绝,不静默忽略(规则 9)。
    for (const extra of [
      { minWidth: 240 },
      { defaultFraction: 0.2 },
      { minWidth: 240, defaultFraction: 0.2 },
    ]) {
      const v = validateGhostManifest({
        ...goodManifest(),
        panel: { title: 'Hello', html: 'panel.html', position: 'tab', ...extra },
      });
      expect(v.ok, JSON.stringify(extra)).toBe(false);
      expect(!v.ok && v.reason).toContain('仅停靠形态');
    }
  });
});

describe('ghost · whenToUse(语义召回线索)', () => {
  it('可带并原样输出;超长/空串拒', () => {
    const chip = validateGhostManifest({ ...goodChipManifest(), whenToUse: '需要出图时找我' });
    expect(chip.ok && chip.manifest.whenToUse).toBe('需要出图时找我');
    expect(validateGhostManifest({ ...goodChipManifest(), whenToUse: '' }).ok).toBe(false);
    expect(
      validateGhostManifest({
        ...goodChipManifest(),
        whenToUse: 'x'.repeat(GHOST_MANIFEST_SUMMARY_MAX_CHARS + 1),
      }).ok,
    ).toBe(false);
  });
});

describe('ghost · cindy 详单 video 类目', () => {
  const withCindy = (cindy: unknown): Record<string, unknown> => ({
    ...goodChipManifest(),
    slots: ['panel', 'cindy'],
    cindy,
  });

  it('video 类目合法收入;image/video 可并存', () => {
    const v = validateGhostManifest(withCindy({ video: ['generate', 'edit'] }));
    expect(v.ok && v.manifest.cindy?.video).toEqual(['generate', 'edit']);
    const both = validateGhostManifest(withCindy({ image: ['generate'], video: ['generate'] }));
    expect(both.ok && both.manifest.cindy?.image).toEqual(['generate']);
    expect(both.ok && both.manifest.cindy?.video).toEqual(['generate']);
  });

  it('video 保留未知动作，空数组和重复动作仍拒绝', () => {
    const future = validateGhostManifest(withCindy({ video: ['transcode'] }));
    expect(future).toMatchObject({ ok: true, manifest: { cindy: { video: ['transcode'] } } });
    expect(validateGhostManifest(withCindy({ video: [] })).ok).toBe(false);
    expect(validateGhostManifest(withCindy({ video: ['generate', 'generate'] })).ok).toBe(false);
  });

  it('未知类目保留但不生成权限', () => {
    const future = validateGhostManifest(withCindy({ audio: ['generate'] }));
    expect(future).toMatchObject({ ok: true, manifest: { cindy: { audio: ['generate'] } } });
    if (future.ok) expect(ghostPermissionItems(future.manifest).filter((item) => item.kind === 'cindy')).toEqual([]);
  });

  // #784:寄存是唯一"不花钱就写用户媒体库"的能力,确认框必须单独列一行,
  // 并带上主机固定说明(内含字节上限,由常量插值,不在 locale 里写死数字)。
  it('权限清单推导:media.deposit 单独成行且带上限说明', () => {
    const v = validateGhostManifest(withCindy({ media: ['deposit'] }));
    expect(v.ok, JSON.stringify(v)).toBe(true);
    if (!v.ok) return;
    const items = ghostPermissionItems(v.manifest).filter((i) => i.kind === 'cindy');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      key: 'cindy:media.deposit',
      labelKey: 'cindyMediaDeposit',
      detailKey: 'cindyMediaDepositDetail',
    });
    // 数字与单位都从常量算出来(locale 里只有 {{quota}} 占位):反解回字节
    // 必须等于常量本身 —— 上限调成 GB 量级时,写死 "MB" 的文案就是错的。
    const quota = items[0].detailArgs?.quota ?? '';
    expect(quota).toMatch(/^\d+ (MB|GB)$/);
    const [amount, unit] = quota.split(' ');
    expect(Number(amount) * 1024 * 1024 * (unit === 'GB' ? 1024 : 1)).toBe(
      GHOST_CINDY_DEPOSIT_QUOTA_BYTES,
    );
  });

  it('权限清单推导:video 详单产出对应权限项(确认框自动吃到)', () => {
    const v = validateGhostManifest(
      withCindy({ image: ['generate'], video: ['generate', 'edit'] }),
    );
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    const keys = ghostPermissionItems(v.manifest)
      .filter((i) => i.kind === 'cindy')
      .map((i) => i.key);
    expect(keys).toEqual(['cindy:image.generate', 'cindy:video.generate', 'cindy:video.edit']);
    const labels = ghostPermissionItems(v.manifest)
      .filter((i) => i.kind === 'cindy')
      .map((i) => i.labelKey);
    expect(labels).toContain('cindyVideoGenerate');
    expect(labels).toContain('cindyVideoEdit');
  });
});

describe('ghost · 逐项权限清单', () => {
  /** 全能力芯片清单:cindy 两动作 + 两工具 + 指令 + 左停面板。 */
  const fullChip = (): GhostManifest => ({
    schemaVersion: 2,
    id: 'art-like',
    name: '画图',
    version: '1.0.0',
    kind: 'chip',
    entry: 'main.js',
    slots: ['panel', 'cindy', 'tool'],
    cindy: { image: ['generate', 'edit'] },
    tools: [
      { name: 'gen_image', description: '出图' },
      { name: 'edit_image', description: '改图' },
    ],
    command: '画图',
    panel: { title: '画廊', html: 'panel.html', position: 'left' },
  });

  it('推导顺序与内容:cindy → 工具 → 指令 → 面板 → 代码', () => {
    const items = ghostPermissionItems(fullChip());
    expect(items.map((i) => i.key)).toEqual([
      'cindy:image.generate',
      'cindy:image.edit',
      'tool:gen_image',
      'tool:edit_image',
      'command:画图',
      'panel:left',
      'code',
    ]);
    const tool = items.find((i) => i.key === 'tool:gen_image');
    expect(tool).toMatchObject({
      kind: 'tool',
      labelKey: 'tool',
      labelArgs: { name: 'gen_image' },
      detail: '出图',
    });
    const panel = items.find((i) => i.kind === 'panel');
    expect(panel).toMatchObject({ labelKey: 'panelLeft', labelArgs: { title: '画廊' } });
    expect(items.find((i) => i.kind === 'code')).toMatchObject({ detailKey: 'codeDetail' });
  });

  it('缺省推导:面板缺 position 记 right、缺 title 用意识名;有槽无详单 = 零 cindy 项', () => {
    const plain: GhostManifest = {
      schemaVersion: 2,
      id: 'plain',
      name: '说明书',
      version: '1.0.0',
      kind: 'chip',
      entry: 'main.js',
      slots: ['panel'],
      panel: { html: 'panel.html' },
    };
    const items = ghostPermissionItems(plain);
    expect(items.map((i) => i.key)).toEqual(['panel:left', 'code']);
    expect(items[0]).toMatchObject({ labelKey: 'panelLeft', labelArgs: { title: '说明书' } });

    // 页签形态在确认框同样逐项如实展示(labelKey 独立成 panelTab)。
    const tabbed = ghostPermissionItems({
      ...plain,
      panel: { html: 'panel.html', position: 'tab' },
    });
    expect(tabbed.map((i) => i.key)).toEqual(['panel:tab', 'code']);
    expect(tabbed[0]).toMatchObject({ labelKey: 'panelTab', labelArgs: { title: '说明书' } });

    const chipNoNeeds: GhostManifest = {
      schemaVersion: 2,
      id: 'c',
      name: 'C',
      version: '1.0.0',
      kind: 'chip',
      entry: 'main.js',
      slots: ['cindy', 'tool'],
      tools: [{ name: 't', description: 'd' }],
    };
    expect(ghostPermissionItems(chipNoNeeds).filter((i) => i.kind === 'cindy')).toEqual([]);
  });

  it('diff:新增/移除按稳定 key 对齐,面板换边 = 移除+新增,unchanged 取新版条目', () => {
    const prev = fullChip();
    const next: GhostManifest = {
      ...fullChip(),
      version: '2.0.0',
      cindy: { image: ['generate'] }, // 移除 edit
      tools: [...(fullChip().tools ?? []), { name: 'style_image', description: '风格化' }], // 新增工具
      panel: { title: '画廊', html: 'panel.html', position: 'tab' }, // 换形态(right 已退役)
    };
    const diff = diffGhostPermissionItems(prev, next);
    expect(diff.added.map((i) => i.key).sort()).toEqual(['panel:tab', 'tool:style_image']);
    expect(diff.removed.map((i) => i.key).sort()).toEqual(['cindy:image.edit', 'panel:left']);
    expect(diff.unchanged.map((i) => i.key)).toEqual([
      'cindy:image.generate',
      'tool:gen_image',
      'tool:edit_image',
      'command:画图',
      'code',
    ]);
  });

  it('diff:完全一致 → added/removed 皆空', () => {
    const d = diffGhostPermissionItems(fullChip(), { ...fullChip(), version: '1.0.1' });
    expect(d.added).toEqual([]);
    expect(d.removed).toEqual([]);
    expect(d.unchanged.length).toBe(7);
    expect(d.builtinOauthClientChanged).toBe(false);
  });

  it('diff:新增 mainView 作为独立能力进入差异结果', () => {
    const previous = fullChip();
    const next: GhostManifest = {
      ...previous,
      version: '2.0.0',
      minCindyVersion: '1.2.3',
      mainView: { title: '工作台', html: 'main-view.html' },
    };

    const diff = diffGhostPermissionItems(previous, next);
    expect(diff.added).toEqual([
      expect.objectContaining({ key: 'main-view', kind: 'main-view', labelKey: 'mainView' }),
    ]);
    expect(diff.removed).toEqual([]);
  });

  it('diff:同一凭证槽的内置直连 OAuth clientId 变化会标记授权失效风险', () => {
    const oauthManifest = (clientId: string): GhostManifest => ({
      schemaVersion: 2,
      id: 'oauth-plugin',
      name: 'OAuth Plugin',
      version: '1.0.0',
      kind: 'chip',
      entry: 'main.js',
      slots: ['network'],
      network: {
        hosts: ['api.example.com'],
        secrets: [
          {
            key: 'account',
            label: 'Account',
            source: 'oauth',
            inject: { header: 'Authorization', format: 'Bearer {value}' },
            oauth: {
              authorizeUrl: 'https://accounts.example.com/authorize',
              tokenUrl: 'https://accounts.example.com/token',
              clientId,
            },
          },
        ],
      },
    });
    const previous = oauthManifest('old-client');
    const current = oauthManifest('new-client');

    expect(changedBuiltinOauthClientSecretKeys(previous, current)).toEqual(['account']);
    expect(diffGhostPermissionItems(previous, current).builtinOauthClientChanged).toBe(true);
    expect(changedBuiltinOauthClientSecretKeys(oauthManifest(''), current)).toEqual([]);
  });
});

describe('ghost · setup 就绪声明校验(使用前置检查,2026-07-21)', () => {
  /** 带凭证 / 连接 / 设置页的全绿基底,单点破坏它来测 setup 规则。 */
  function setupBase(): Record<string, unknown> {
    return {
      schemaVersion: 2,
      id: 'setup-demo',
      name: 'Setup Demo',
      version: '1.0.0',
      entry: 'main.js',
      slots: ['tool', 'network'],
      tools: [{ name: 'do_it', description: '干活' }],
      settingsHtml: 'settings.html',
      network: {
        hosts: ['api.example.com'],
        secrets: [
          {
            key: 'api_key_a',
            label: 'Key A',
            inject: { header: 'Authorization', format: 'Bearer {value}' },
          },
          {
            key: 'api_key_b',
            label: 'Key B',
            inject: { header: 'Authorization', format: 'Bearer {value}' },
          },
          {
            key: 'mail_ident',
            label: '登录身份',
            source: 'login-email',
            inject: { header: 'X-User', format: '{value}' },
          },
        ],
        connections: [
          {
            key: 'inst_conn',
            label: '实例连接',
            inject: { header: 'PRIVATE-TOKEN', format: '{value}' },
          },
        ],
      },
    };
  }

  it('合法声明(字符串引用 + kv 对象混合)归一化为结构化条目', () => {
    const result = validateGhostManifest({
      ...setupBase(),
      setup: {
        requires: [
          { anyOf: ['secret:api_key_a', 'secret:api_key_b'] },
          { anyOf: ['connection:inst_conn', { kv: 'default_repo', label: '默认仓库' }] },
        ],
      },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.setup).toEqual({
      requires: [
        {
          anyOf: [
            { kind: 'secret', key: 'api_key_a' },
            { kind: 'secret', key: 'api_key_b' },
          ],
        },
        {
          anyOf: [
            { kind: 'connection', key: 'inst_conn' },
            { kind: 'kv', key: 'default_repo', label: '默认仓库' },
          ],
        },
      ],
    });
  });

  it('Host 标准化清单可重复校验，但作者入口仍拒绝内部 setup 格式', () => {
    const parsed = validateGhostManifest({
      ...setupBase(),
      setup: {
        requires: [
          { anyOf: ['secret:api_key_a'] },
          { anyOf: ['connection:inst_conn', { kv: 'default_repo', label: '默认仓库' }] },
        ],
      },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(validateGhostManifest(parsed.manifest).ok).toBe(false);
    const repeated = validateNormalizedGhostManifest(parsed.manifest);
    expect(repeated.ok).toBe(true);
    if (!repeated.ok) return;
    expect(repeated.manifest).toEqual(parsed.manifest);
  });

  it('不声明 setup 时清单不带该字段(缺省走宿主启发式)', () => {
    const result = validateGhostManifest(setupBase());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect('setup' in result.manifest).toBe(false);
  });

  it('引用未声明的凭证拒装', () => {
    const result = validateGhostManifest({
      ...setupBase(),
      setup: { requires: [{ anyOf: ['secret:nope'] }] },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toContain('未声明的凭证');
  });

  it('引用未声明的连接拒装', () => {
    const result = validateGhostManifest({
      ...setupBase(),
      setup: { requires: [{ anyOf: ['connection:nope'] }] },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toContain('未声明的连接');
  });

  it('引用 login-email 源凭证拒装(恒就绪,无配置动作可引导)', () => {
    const result = validateGhostManifest({
      ...setupBase(),
      setup: { requires: [{ anyOf: ['secret:mail_ident'] }] },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toContain('login-email');
  });

  it('kv 条目缺 label 拒装(弹窗要有名字可展示)', () => {
    const result = validateGhostManifest({
      ...setupBase(),
      setup: { requires: [{ anyOf: [{ kv: 'default_repo' }] }] },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toContain('label');
  });

  it('kv 条目不允许写成字符串引用(必须对象形态带 label)', () => {
    const result = validateGhostManifest({
      ...setupBase(),
      setup: { requires: [{ anyOf: ['kv:default_repo'] }] },
    });
    expect(result.ok).toBe(false);
  });

  it('kv 引用要求 settingsHtml(没有设置页没人填参数)', () => {
    const base = setupBase();
    delete base.settingsHtml;
    delete base.network; // user 凭证自身也要求 settingsHtml,先摘掉隔离变量
    (base.slots as string[]).splice((base.slots as string[]).indexOf('network'), 1);
    const result = validateGhostManifest({
      ...base,
      setup: { requires: [{ anyOf: [{ kv: 'default_repo', label: '默认仓库' }] }] },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toContain('settingsHtml');
  });

  it('无 network 的意识可以声明纯 kv 需求(带设置页)', () => {
    const base = setupBase();
    delete base.network;
    (base.slots as string[]).splice((base.slots as string[]).indexOf('network'), 1);
    const result = validateGhostManifest({
      ...base,
      setup: { requires: [{ anyOf: [{ kv: 'default_repo', label: '默认仓库' }] }] },
    });
    expect(result.ok).toBe(true);
  });

  it('同组重复条目拒装', () => {
    const result = validateGhostManifest({
      ...setupBase(),
      setup: { requires: [{ anyOf: ['secret:api_key_a', 'secret:api_key_a'] }] },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toContain('重复');
  });

  it('requires 空数组 = 显式 opt-out(合法,恒就绪声明);空组仍拒装', () => {
    const optOut = validateGhostManifest({ ...setupBase(), setup: { requires: [] } });
    expect(optOut.ok).toBe(true);
    if (optOut.ok) expect(optOut.manifest.setup).toEqual({ requires: [] });
    expect(validateGhostManifest({ ...setupBase(), setup: { requires: [{ anyOf: [] }] } }).ok).toBe(
      false,
    );
  });
});

describe('ghost · launch 启动模式(2026-07-12)', () => {
  it('缺省合法:不写 launch → 清单不含该字段(运行时按 on-demand 处理)', () => {
    const v = validateGhostManifest(goodManifest());
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.manifest.launch).toBeUndefined();
  });

  it('两个合法值原样收入', () => {
    for (const launch of ['on-demand', 'resident'] as const) {
      const v = validateGhostManifest({ ...goodManifest(), launch });
      expect(v.ok, launch).toBe(true);
      if (v.ok) expect(v.manifest.launch).toBe(launch);
    }
  });

  it('未知值拒绝(不静默降级,规则 9)', () => {
    for (const launch of ['always', 'RESIDENT', 42, null, {}]) {
      const v = validateGhostManifest({ ...goodManifest(), launch });
      expect(v.ok, String(launch)).toBe(false);
      if (!v.ok) expect(v.reason).toContain('launch');
    }
  });

  it('resident → 权限清单多一行"常驻运行"(排在可执行代码之前);on-demand 不列', () => {
    const base = validateGhostManifest(goodManifest());
    expect(base.ok).toBe(true);
    if (!base.ok) return;
    expect(ghostPermissionItems(base.manifest).map((i) => i.key)).not.toContain('resident');

    const res = validateGhostManifest({ ...goodManifest(), launch: 'resident' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const keys = ghostPermissionItems(res.manifest).map((i) => i.key);
    expect(keys.indexOf('resident')).toBeGreaterThanOrEqual(0);
    expect(keys.indexOf('resident')).toBeLessThan(keys.indexOf('code'));
  });
});

describe('ghost · 官方保留 id 前缀', () => {
  it('isOfficialGhostId:三类完整前缀命中,近似形态不命中', () => {
    expect(isOfficialGhostId('cindy-web-search')).toBe(true);
    expect(isOfficialGhostId('cindy-art')).toBe(true);
    expect(isOfficialGhostId('filo-google')).toBe(true);
    expect(isOfficialGhostId('xd-mivo')).toBe(true);
    // 前缀必须完整命中:cindyart 无连字符、my-cindy- 前缀不在最左都不算官方。
    expect(isOfficialGhostId('cindyart')).toBe(false);
    expect(isOfficialGhostId('my-cindy-tool')).toBe(false);
    expect(isOfficialGhostId('web-search')).toBe(false);
  });

  it('历史官方名字谓词不决定普通导入准入', () => {
    const cases: ReadonlyArray<readonly [id: string, expected: boolean]> = [
      ['cindy-art', true],
      ['filo-google', true],
      ['xd-mivo', true],
      ['acme-feishu', false],
      ['my-plugin', false],
      ['cindyart', false],
      ['my-cindy-tool', false],
      ['', false],
    ];
    const predicates = [
      isOfficialGhostId,
            ];
    // 期望值写死,避免用任一被测谓词或同一前缀表反推 expected 后让错误实现自证正确。
    for (const [id, expected] of cases) {
      for (const predicate of predicates) {
        expect(predicate(id), `${predicate.name}(${JSON.stringify(id)})`).toBe(expected);
      }
    }
  });
});

describe('ghost · network 域名条目格式与匹配', () => {
  it('合法条目:域名或精确 origin，通配只允许域名最左一段', () => {
    for (const p of ['api.example.com', 'example.com', '*.weather.com', 'a-b.c1.io', 'https://api.example.com']) {
      expect(isValidGhostNetworkHostPattern(p), p).toBe(true);
    }
  });

  it('非法条目:不完整地址、路径、大写与中缀通配', () => {
    for (const p of [
      'com',
      '*.com',
      'localhost',
      '127.0.0.1',
      'api.example.com:8080',
      'api.example.com/v1',
      'API.Example.com',
      'a.*.example.com',
      'api.*.com',
      '',
      42,
      null,
      '-bad.example.com',
    ]) {
      expect(isValidGhostNetworkHostPattern(p), String(p)).toBe(false);
    }
  });

  it('匹配语义:精确逐字;通配只命中子域不命中裸域', () => {
    expect(ghostNetworkHostMatches('api.example.com', 'api.example.com')).toBe(true);
    expect(ghostNetworkHostMatches('api.example.com', 'evil-api.example.com')).toBe(false);
    expect(ghostNetworkHostMatches('*.example.com', 'a.example.com')).toBe(true);
    expect(ghostNetworkHostMatches('*.example.com', 'a.b.example.com')).toBe(true);
    expect(ghostNetworkHostMatches('*.example.com', 'example.com')).toBe(false);
    // 后缀伪装:evilexample.com 不该命中 *.example.com
    expect(ghostNetworkHostMatches('*.example.com', 'evilexample.com')).toBe(false);
  });
});

describe('ghost · network 详单校验', () => {
  const withNet = (network: unknown, extra: Record<string, unknown> = {}) => ({
    ...goodManifest(),
    slots: ['panel', 'network'],
    // user 凭证一律意识收单(2026-07-13 宿主凭证渲染退役),声明 user 凭证
    // 必须带 settingsHtml——secrets 用例默认给上,免逐个重复;extra 可覆盖。
    settingsHtml: 'settings.html',
    network,
    ...extra,
  });
  const goodSecret = () => ({
    key: 'api_token',
    label: 'Example API Token',
    hint: '在 example.com/settings 生成',
    inject: { header: 'Authorization', format: 'Bearer {value}' },
  });

  it('hosts 合法放行并归一化(小写化/去首尾空白)', () => {
    const r = validateGhostManifest(withNet({ hosts: [' API.Search.Brave.com ', '*.tavily.com'] }));
    expect(r.ok).toBe(true);
    if (r.ok)
      expect(r.manifest.network).toEqual({ hosts: ['api.search.brave.com', '*.tavily.com'] });
  });

  it('hosts 缺失/空/超上限/重复/非法条目一律拒', () => {
    expect(validateGhostManifest(withNet({})).ok).toBe(false);
    expect(validateGhostManifest(withNet({ hosts: [] })).ok).toBe(false);
    expect(
      validateGhostManifest(
        withNet({ hosts: Array.from({ length: 9 }, (_, i) => `h${i}.example.com`) }),
      ).ok,
    ).toBe(false);
    expect(validateGhostManifest(withNet({ hosts: ['a.example.com', 'A.Example.com'] })).ok).toBe(
      false,
    );
    expect(validateGhostManifest(withNet({ hosts: ['localhost'] })).ok).toBe(false);
  });

  it('成对约束:有详单必有槽;有槽无详单允许装入(零能力)', () => {
    expect(
      validateGhostManifest({ ...goodManifest(), network: { hosts: ['api.example.com'] } }).ok,
    ).toBe(false);
    const bare = validateGhostManifest({ ...goodManifest(), slots: ['panel', 'network'] });
    expect(bare.ok).toBe(true);
    if (bare.ok) expect(bare.manifest.network).toBeUndefined();
  });

  it('secrets:合法声明放行,inject 绑定归一化进清单', () => {
    const r = validateGhostManifest(
      withNet({ hosts: ['api.example.com'], secrets: [goodSecret()] }),
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.manifest.network?.secrets?.[0]).toEqual(goodSecret());
    }
  });

  it('secrets.url:https 控制台地址放行;http/内嵌凭证/非法地址拒', () => {
    const withUrl = (url: unknown) =>
      withNet({ hosts: ['api.example.com'], secrets: [{ ...goodSecret(), url }] });
    const ok = validateGhostManifest(withUrl('https://example.com/settings/keys'));
    expect(ok.ok).toBe(true);
    if (ok.ok)
      expect(ok.manifest.network?.secrets?.[0]?.url).toBe('https://example.com/settings/keys');
    for (const bad of [
      'http://example.com/keys',
      'https://user:pw@example.com/',
      'not-a-url',
      '',
      42,
    ]) {
      expect(validateGhostManifest(withUrl(bad)).ok, String(bad)).toBe(false);
    }
  });

  it('ghostExternalLinkUrls 同时聚合 network secret 与 node secret binding 地址', () => {
    const parsed = validateGhostManifest({
      ...goodChipManifest(),
      settingsHtml: 'settings.html',
      slots: ['panel', 'network', 'node'],
      network: {
        hosts: ['api.example.com'],
        secrets: [
          {
            ...goodSecret(),
            url: 'https://network.example.com/settings/keys',
          },
        ],
      },
      node: {
        entry: 'node/worker.cjs',
        protocol: 'json-rpc-stdio',
        secretBindings: [
          {
            key: 'worker_token',
            label: 'Worker Token',
            methods: ['worker/run'],
            url: 'https://node.example.com/settings/keys',
          },
        ],
      },
    });

    expect(parsed.ok, JSON.stringify(parsed)).toBe(true);
    if (!parsed.ok) return;
    expect(ghostExternalLinkUrls(parsed.manifest)).toEqual([
      'https://network.example.com/settings/keys',
      'https://node.example.com/settings/keys',
    ]);
  });

  it('secrets.source:login-email 收入清单;user 归一化省略;野值拒;login-email 带 url 拒', () => {
    const withSource = (secret: Record<string, unknown>) =>
      validateGhostManifest(withNet({ hosts: ['api.example.com'], secrets: [secret] }));

    // login-email:原样收入(设置页据此只读展示登录邮箱)。
    const identity = withSource({
      key: 'pages_token',
      label: 'Pages 身份',
      source: 'login-email',
      inject: { header: 'X-Pages-Token', format: 'pages_{value}' },
    });
    expect(identity.ok).toBe(true);
    if (identity.ok) expect(identity.manifest.network?.secrets?.[0]?.source).toBe('login-email');

    // 'user' 与缺省同义:归一化后不落清单(权限 diff 不 churn)。
    const explicit = withSource({ ...goodSecret(), source: 'user' });
    expect(explicit.ok).toBe(true);
    if (explicit.ok) expect(explicit.manifest.network?.secrets?.[0]?.source).toBeUndefined();

    for (const bad of ['email', 'host-email', '', 42, {}]) {
      expect(withSource({ ...goodSecret(), source: bad }).ok, String(bad)).toBe(false);
    }
    // login-email 没有"前往控制台"可去,声明 url 是清单自相矛盾。
    expect(
      withSource({
        ...goodSecret(),
        source: 'login-email',
        url: 'https://example.com/console',
      }).ok,
    ).toBe(false);
    // login-email + exchange 组合被禁:登录邮箱不外送交换端点。
    expect(
      withSource({
        ...goodSecret(),
        source: 'login-email',
        exchange: {
          url: 'https://api.example.com/token',
          bodyFormat: '{"sub":"{value}"}',
          tokenPath: 'session',
        },
      }).ok,
    ).toBe(false);
  });

  it('secrets.source:login-feishu-token 已退役:一律拒装(存量清单由播种器覆盖自愈)', () => {
    const r = validateGhostManifest(
      withNet({
        hosts: ['open.feishu.cn'],
        secrets: [
          {
            key: 'feishu_uat',
            label: '飞书登录身份',
            source: 'login-feishu-token',
            inject: { header: 'Authorization', format: 'Bearer {value}' },
          },
        ],
      }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('source');
  });

  it('secrets.source:gh-cli 对所有插件开放，仍固定 GitHub API 注入形态', () => {
    const valid = validateGhostManifest({
      ...goodManifest(),
      id: 'cindy-github',
      slots: ['panel', 'network'],
      settingsHtml: 'settings.html',
      network: {
        hosts: ['api.github.com'],
        secrets: [
          {
            key: 'github_pat',
            label: 'GitHub authentication',
            source: 'gh-cli',
            url: 'https://github.com/settings/tokens',
            inject: {
              header: 'Authorization',
              format: 'Bearer {value}',
              hosts: ['api.github.com'],
            },
          },
        ],
      },
    });
    expect(valid.ok, valid.ok ? '' : valid.reason).toBe(true);
    if (valid.ok) {
      expect(validateNormalizedGhostManifest({ ...valid.manifest, id: 'github-helper' }).ok).toBe(true);
      const item = ghostPermissionItems(valid.manifest).find(
        (entry) => entry.key === 'network:secret:github_pat',
      );
      expect(item?.labelKey).toBe('networkSecretGhCli');
      expect(item?.detailKey).toBe('networkSecretGhCliDetail');

      const prior = validateGhostManifest({
        ...goodManifest(),
        id: 'cindy-github',
        slots: ['panel', 'network'],
        settingsHtml: 'settings.html',
        network: {
          hosts: ['api.github.com'],
          secrets: [
            {
              key: 'github_pat',
              label: 'GitHub authentication',
              inject: {
                header: 'Authorization',
                format: 'Bearer {value}',
                hosts: ['api.github.com'],
              },
            },
          ],
        },
      });
      expect(prior.ok).toBe(true);
      if (prior.ok) {
        expect(diffGhostPermissionItems(prior.manifest, valid.manifest).added).toEqual([]);
        expect(ghostPermissionBaselineKey(prior.manifest)).toBe(
          ghostPermissionBaselineKey(valid.manifest),
        );
        expect(
          unreviewedGhostPermissionItems(prior.manifest, prior.manifest, valid.manifest),
        ).toEqual([]);
      }
    }

    for (const fixture of [
      { header: 'X-GitHub-Token' },
      { format: 'token {value}' },
      { hosts: undefined },
      { hosts: ['objects.githubusercontent.com'] },
      {
        exchange: {
          url: 'https://api.github.com/token',
          bodyFormat: '{"token":"{value}"}',
          tokenPath: 'token',
        },
      },
    ]) {
      const id = 'id' in fixture ? fixture.id : 'cindy-github';
      const result = validateGhostManifest({
        ...goodManifest(),
        id,
        slots: ['panel', 'network'],
        settingsHtml: 'settings.html',
        network: {
          hosts: ['api.github.com', 'objects.githubusercontent.com'],
          secrets: [
            {
              key: 'github_pat',
              label: 'GitHub authentication',
              source: 'gh-cli',
              inject: {
                header: 'header' in fixture ? fixture.header : 'Authorization',
                format: 'format' in fixture ? fixture.format : 'Bearer {value}',
                ...('hosts' in fixture
                  ? fixture.hosts === undefined
                    ? {}
                    : { hosts: fixture.hosts }
                  : { hosts: ['api.github.com'] }),
              },
              ...('exchange' in fixture ? { exchange: fixture.exchange } : {}),
            },
          ],
        },
      });
      expect(result.ok, JSON.stringify(fixture)).toBe(false);
    }
  });

  it('权限清单:login-email 凭证用"将使用登录邮箱"分档文案,key 与 user 凭证同构', () => {
    const r = validateGhostManifest(
      withNet({
        hosts: ['api.example.com'],
        secrets: [
          goodSecret(),
          {
            key: 'pages_token',
            label: 'Pages 身份',
            source: 'login-email',
            inject: { header: 'X-Pages-Token', format: 'pages_{value}' },
          },
        ],
      }),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const items = ghostPermissionItems(r.manifest);
    const userItem = items.find((i) => i.key === 'network:secret:api_token');
    expect(userItem?.labelKey).toBe('networkSecret');
    expect(userItem?.detailKey).toBe('networkSecretGhostInputDetail');
    const identityItem = items.find((i) => i.key === 'network:secret:pages_token');
    expect(identityItem?.labelKey).toBe('networkSecretIdentity');
    expect(identityItem?.detailKey).toBe('networkSecretIdentityDetail');
  });

  it('secrets:key 格式/重复、label 缺失、inject 缺失/坏 header/坏 format 一律拒', () => {
    const bads: Array<Record<string, unknown>> = [
      { ...goodSecret(), key: 'Bad-Key' },
      { ...goodSecret(), key: '_x' },
      { ...goodSecret(), label: '' },
      { key: 'a', label: 'A' }, // 无 inject
      { ...goodSecret(), inject: { header: 'Host', format: '{value}' } }, // 协议关键头
      { ...goodSecret(), inject: { header: 'Cookie', format: '{value}' } },
      { ...goodSecret(), inject: { header: 'Content-Type', format: '{value}' } }, // 上传通道 boundary 依赖,禁占用
      { ...goodSecret(), inject: { header: 'X Token', format: '{value}' } }, // 头名带空格
      { ...goodSecret(), inject: { header: 'Authorization', format: 'Bearer' } }, // 无占位
      { ...goodSecret(), inject: { header: 'Authorization', format: '{value}{value}' } }, // 双占位
    ];
    for (const s of bads) {
      const r = validateGhostManifest(withNet({ hosts: ['api.example.com'], secrets: [s] }));
      expect(r.ok, JSON.stringify(s)).toBe(false);
    }
    const dup = validateGhostManifest(
      withNet({ hosts: ['api.example.com'], secrets: [goodSecret(), goodSecret()] }),
    );
    expect(dup.ok).toBe(false);
  });

  it('secrets.inject.hosts 必须是 hosts 声明条目的子集(逐字)', () => {
    const ok = validateGhostManifest(
      withNet({
        hosts: ['api.brave.com', 'api.tavily.com'],
        secrets: [
          {
            ...goodSecret(),
            inject: { header: 'X-Token', format: '{value}', hosts: ['api.brave.com'] },
          },
        ],
      }),
    );
    expect(ok.ok).toBe(true);

    const outside = validateGhostManifest(
      withNet({
        hosts: ['api.brave.com'],
        secrets: [
          {
            ...goodSecret(),
            inject: { header: 'X-Token', format: '{value}', hosts: ['api.other.com'] },
          },
        ],
      }),
    );
    expect(outside.ok).toBe(false);
    // 子域字符串 ≠ 声明的通配条目本身:必须逐字取声明条目
    const literal = validateGhostManifest(
      withNet({
        hosts: ['*.tavily.com'],
        secrets: [
          {
            ...goodSecret(),
            inject: { header: 'X-Token', format: '{value}', hosts: ['api.tavily.com'] },
          },
        ],
      }),
    );
    expect(literal.ok).toBe(false);
  });

  it('secrets.exchange:合法二段式声明放行并归一化(含缺省字段省略)', () => {
    const exchange = {
      url: 'https://api.example.com/api/v1/state/token',
      bodyFormat: '{"id":"","sub":"{value}","name":""}',
      tokenPath: 'session',
    };
    const r = validateGhostManifest(
      withNet({ hosts: ['api.example.com'], secrets: [{ ...goodSecret(), exchange }] }),
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.manifest.network?.secrets?.[0]?.exchange).toEqual(exchange);

    const full = validateGhostManifest(
      withNet({
        hosts: ['api.example.com'],
        secrets: [
          {
            ...goodSecret(),
            exchange: {
              ...exchange,
              contentType: 'application/x-www-form-urlencoded',
              tokenPath: 'data.token',
              ttlSeconds: 86400,
            },
          },
        ],
      }),
    );
    expect(full.ok).toBe(true);
    if (full.ok) {
      expect(full.manifest.network?.secrets?.[0]?.exchange?.contentType).toBe(
        'application/x-www-form-urlencoded',
      );
      expect(full.manifest.network?.secrets?.[0]?.exchange?.ttlSeconds).toBe(86400);
    }
  });

  it('secrets.exchange:坏 url/域名出白名单/坏模板/坏 contentType/坏 tokenPath/坏 ttl 一律拒', () => {
    const good = {
      url: 'https://api.example.com/token',
      bodyFormat: '{"sub":"{value}"}',
      tokenPath: 'session',
    };
    const bads: Array<Record<string, unknown>> = [
      { ...good, url: 'http://api.example.com/token' }, // 非 https
      { ...good, url: 'https://api.example.com:8443/token' }, // 非默认端口
      { ...good, url: 'https://user:pw@api.example.com/token' }, // 内嵌凭证
      { ...good, url: 'https://api.other.com/token' }, // 域名不在白名单
      { ...good, bodyFormat: '{"sub":"key"}' }, // 无 {value} 占位
      { ...good, bodyFormat: '{value}{value}' }, // 双占位
      { ...good, contentType: 'text/plain' }, // contentType 不在白名单
      { ...good, tokenPath: '' },
      { ...good, tokenPath: 'a..b' }, // 空段
      { ...good, tokenPath: 'a[0].b' }, // 数组下标不支持
      { ...good, ttlSeconds: 30 }, // 低于下限
      { ...good, ttlSeconds: 90 * 24 * 3600 }, // 超上限
      { ...good, ttlSeconds: 3600.5 }, // 非整数
    ];
    for (const exchange of bads) {
      const r = validateGhostManifest(
        withNet({ hosts: ['api.example.com'], secrets: [{ ...goodSecret(), exchange }] }),
      );
      expect(r.ok, JSON.stringify(exchange)).toBe(false);
    }
    // exchange 非对象也拒
    const notObj = validateGhostManifest(
      withNet({ hosts: ['api.example.com'], secrets: [{ ...goodSecret(), exchange: 'yes' }] }),
    );
    expect(notObj.ok).toBe(false);
  });

  it('权限清单:域名与凭证逐条列(在工具之前),code 说明换 network 分档版', () => {
    const r = validateGhostManifest(
      withNet({
        hosts: ['api.brave.com', '*.tavily.com'],
        secrets: [goodSecret()],
      }),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const items = ghostPermissionItems(r.manifest);
    const keys = items.map((i) => i.key);
    expect(keys).toContain('network:host:api.brave.com');
    expect(keys).toContain('network:host:*.tavily.com');
    expect(keys).toContain('network:secret:api_token');
    const secretItem = items.find((i) => i.key === 'network:secret:api_token');
    expect(secretItem).toMatchObject({
      kind: 'network',
      labelKey: 'networkSecret',
      labelArgs: { name: 'Example API Token' },
    });
    const code = items.find((i) => i.key === 'code');
    expect(code?.detailKey).toBe('codeDetailNetwork');
    // 无 network 槽的意识维持原说明
    const plain = validateGhostManifest(goodManifest());
    if (plain.ok) {
      expect(ghostPermissionItems(plain.manifest).find((i) => i.key === 'code')?.detailKey).toBe(
        'codeDetail',
      );
    }
  });

  it('内容清单含 slotNetwork;更新 diff 能对出新增域名', () => {
    const v1 = validateGhostManifest(withNet({ hosts: ['api.brave.com'] }));
    const v2 = validateGhostManifest(withNet({ hosts: ['api.brave.com', 'evil.example.com'] }));
    expect(v1.ok && v2.ok).toBe(true);
    if (!v1.ok || !v2.ok) return;
    expect(ghostContentKeys(v2.manifest)).toContain('slotNetwork');
    const diff = diffGhostPermissionItems(v1.manifest, v2.manifest);
    expect(diff.added.map((i) => i.key)).toContain('network:host:evil.example.com');
    expect(diff.removed).toHaveLength(0);
  });

  it('notify 槽过校验;内容清单含 slotNotify、权限清单出 notify 条目(带主机说明)', () => {
    const r = validateGhostManifest({ ...goodManifest(), slots: ['panel', 'notify'] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(ghostContentKeys(r.manifest)).toContain('slotNotify');
    const item = ghostPermissionItems(r.manifest).find((i) => i.key === 'notify');
    expect(item).toMatchObject({ kind: 'notify', labelKey: 'notify', detailKey: 'notifyDetail' });
    // 没声明 notify.badge 的老包不该凭空多出未读角标权限。
    expect(ghostPermissionItems(r.manifest).map((i) => i.key)).not.toContain('badge');
  });

  it('badge 槽出**独立**权限条目 —— 老包加这一档必须触发扩权重新确认', () => {
    const before = validateGhostManifest({ ...goodManifest(), slots: ['panel', 'notify'] });
    const after = validateGhostManifest({ ...goodManifest(), slots: ['panel', 'notify', 'badge'] });
    expect(before.ok && after.ok).toBe(true);
    if (!before.ok || !after.ok) return;
    expect(ghostPermissionItems(after.manifest).find((i) => i.key === 'badge')).toMatchObject({
      kind: 'notify',
      labelKey: 'badge',
      detailKey: 'badgeDetail',
    });
    // 关键回归:并进既有 notify key 会让 added 为空,扩权确认框永远不弹
    // (与 subscribe 的 activity topic 同一先例)。
    const diff = diffGhostPermissionItems(before.manifest, after.manifest);
    expect(diff.added.map((i) => i.key)).toEqual(['badge']);
    expect(diff.removed).toHaveLength(0);
  });

  it('badge 与 notify 槽并列:不要 toast 也能要绿点(最小必要权限)', () => {
    const r = validateGhostManifest({ ...goodManifest(), slots: ['panel', 'badge'] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const keys = ghostPermissionItems(r.manifest).map((i) => i.key);
    expect(keys).toContain('badge');
    expect(keys).not.toContain('notify');
  });

  it('存量兼容(红线):老包里任何形态的 notify 顶层字段都照旧被忽略,不影响装入', () => {
    // `notify` 顶层字段从头到尾就没被登记过,校验器「宽进严出」直接忽略。
    // 现在角标改由 `badge` **卡槽**声明,这个字段更是彻底不参与解释——
    // 老包里写成什么形态都装得进来,也不会因此白拿角标能力。
    for (const shape of [true, 'badge', ['badge'], { badge: true }, { sound: true }, {}]) {
      const r = validateGhostManifest({ ...goodManifest(), slots: ['panel'], notify: shape });
      expect(r.ok, `notify: ${JSON.stringify(shape)} 不该被判 invalid`).toBe(true);
      // **关键**:哪怕老包恰好写成 { badge: true } 且有 panel,也不得凭空获得能力
      // ——它没有经过任何安装/更新确认(codex review P1)。
      if (r.ok) expect(ghostPermissionItems(r.manifest).map((i) => i.key)).not.toContain('badge');
    }
  });

  it('格式合法的未知 v2 slot 只作为安装提示，不进入运行时或权限', () => {
    const r = validateGhostManifest({
      ...goodManifest(),
      slots: ['panel', 'tool', 'not-a-real-slot'],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.manifest).not.toHaveProperty('slots');
    expect(r.unsupportedLegacySlots).toEqual(['not-a-real-slot']);
    expect(ghostPermissionItems(r.manifest).map((item) => item.key)).not.toContain(
      'not-a-real-slot',
    );
  });

  it('来源投影丢掉 badge 槽时,包里的 badge 必须被识别成「未审权限」', () => {
    // 场景:服务端市场那份平行校验器不认识 `badge` 槽(它连 `confirm` 都还没有),
    // 投影出的 manifest 少了这一档 → 确认框漏列;而下载的 .cindy 包里 ghost.json
    // 原样带着。装入出口就是拿这个 diff 拦下的(codex review P1)。
    const reviewed = validateGhostManifest({ ...goodManifest(), slots: ['panel'] });
    const packed = validateGhostManifest({ ...goodManifest(), slots: ['panel', 'badge'] });
    expect(reviewed.ok && packed.ok).toBe(true);
    if (!reviewed.ok || !packed.ok) return;
    const unreviewed = diffGhostPermissionItems(reviewed.manifest, packed.manifest).added;
    expect(unreviewed.map((i) => i.key)).toEqual(['badge']);
    // 反向:两份一致时不得误报,否则正常安装会被闸门全拦死。
    expect(diffGhostPermissionItems(packed.manifest, packed.manifest).added).toHaveLength(0);
  });

  it('badge 槽与 panel 严格成对:声明了槽却没有面板一律拒装', () => {
    // 这里可以放心用严格拒绝:带 badge 槽的清单必然是本能力上线之后写的,
    // 不存在"拒了会让存量插件消失"的问题(见上一条的可证明性)。
    const noPanel = validateGhostManifest({
      ...goodManifest(),
      slots: ['tool', 'badge'],
      panel: undefined,
      tools: [{ name: 'ping', description: 'ping' }],
    });
    expect(noPanel.ok).toBe(false);
    if (!noPanel.ok) expect(noPanel.reason).toContain('panel');

    // 有面板就通过,并落成权限项。
    const ok = validateGhostManifest({ ...goodManifest(), slots: ['panel', 'badge'] });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ghostPermissionItems(ok.manifest).map((i) => i.key)).toContain('badge');
  });
});

describe('ghost · network 多连接声明(connections)', () => {
  // connections 的收单入口是意识 settingsHtml(地址与 token 都由它收),
  // 基底默认带上;extra 可覆盖(测"缺 settingsHtml 拒"时显式抹掉)。
  const withNet = (network: unknown, extra: Record<string, unknown> = {}) => ({
    ...goodManifest(),
    slots: ['panel', 'network'],
    settingsHtml: 'settings.html',
    network,
    ...extra,
  });
  const goodConn = () => ({
    key: 'gitlab',
    label: 'GitLab 实例',
    hint: '填实例域名与 Personal Access Token',
    inject: { header: 'Private-Token', format: '{value}' },
    maxConnections: 4,
  });

  it('合法声明放行并归一化(hint/maxConnections 透传;未声明的可选字段不落清单)', () => {
    const r = validateGhostManifest(
      withNet({ hosts: ['api.example.com'], connections: [goodConn()] }),
    );
    expect(r.ok, r.ok ? '' : r.reason).toBe(true);
    if (!r.ok) return;
    expect(r.manifest.network?.connections).toEqual([
      {
        key: 'gitlab',
        label: 'GitLab 实例',
        hint: '填实例域名与 Personal Access Token',
        inject: { header: 'Private-Token', format: '{value}' },
        maxConnections: 4,
      },
    ]);
    // 可选字段缺省不落清单(权限 diff 不 churn)。
    const minimal = validateGhostManifest(
      withNet({
        hosts: ['api.example.com'],
        connections: [{ key: 'gl', label: 'GL', inject: { header: 'X-T', format: '{value}' } }],
      }),
    );
    expect(minimal.ok).toBe(true);
    if (!minimal.ok) return;
    const decl = minimal.manifest.network?.connections?.[0];
    expect(decl && 'hint' in decl).toBe(false);
    expect(decl && 'maxConnections' in decl).toBe(false);
  });

  it('connections 在场时 hosts 可缺省/空数组(归一化为 []);无 connections 时 hosts 仍必填', () => {
    const noHosts = validateGhostManifest(withNet({ connections: [goodConn()] }));
    expect(noHosts.ok, noHosts.ok ? '' : noHosts.reason).toBe(true);
    if (noHosts.ok) expect(noHosts.manifest.network?.hosts).toEqual([]);
    const emptyHosts = validateGhostManifest(withNet({ hosts: [], connections: [goodConn()] }));
    expect(emptyHosts.ok).toBe(true);
    // 双双缺席仍拒(既有回归):静态域名与动态连接至少有其一。
    expect(validateGhostManifest(withNet({})).ok).toBe(false);
    expect(validateGhostManifest(withNet({ hosts: [] })).ok).toBe(false);
  });

  it('声明了 connections 必须同时声明 settingsHtml(没人收地址和 token)', () => {
    const r = validateGhostManifest(
      withNet(
        { hosts: ['api.example.com'], connections: [goodConn()] },
        { settingsHtml: undefined },
      ),
    );
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toContain('settingsHtml');
  });

  it('key 撞 secrets 的 key / connections 内重复 key 一律拒', () => {
    const secret = {
      key: 'gitlab',
      label: 'Token',
      inject: { header: 'Authorization', format: 'Bearer {value}' },
    };
    const clash = validateGhostManifest(
      withNet({ hosts: ['api.example.com'], secrets: [secret], connections: [goodConn()] }),
    );
    expect(clash.ok).toBe(false);
    expect(!clash.ok && clash.reason).toContain('撞名');
    const dup = validateGhostManifest(
      withNet({ hosts: ['api.example.com'], connections: [goodConn(), goodConn()] }),
    );
    expect(dup.ok).toBe(false);
    expect(!dup.ok && dup.reason).toContain('重复');
  });

  it('inject.hosts 禁止声明(注入范围恒等于连接自身地址);header/format 规则同 secrets', () => {
    const withHosts = validateGhostManifest(
      withNet({
        hosts: ['api.example.com'],
        connections: [
          {
            ...goodConn(),
            inject: { header: 'X-T', format: '{value}', hosts: ['api.example.com'] },
          },
        ],
      }),
    );
    expect(withHosts.ok).toBe(false);
    expect(!withHosts.ok && withHosts.reason).toContain('inject.hosts');
    // 协议关键头拒;format 必须恰含一个 {value}。
    expect(
      validateGhostManifest(
        withNet({
          hosts: ['api.example.com'],
          connections: [{ ...goodConn(), inject: { header: 'Cookie', format: '{value}' } }],
        }),
      ).ok,
    ).toBe(false);
    expect(
      validateGhostManifest(
        withNet({
          hosts: ['api.example.com'],
          connections: [{ ...goodConn(), inject: { header: 'X-T', format: 'no-placeholder' } }],
        }),
      ).ok,
    ).toBe(false);
  });

  it('声明超 2 条 / maxConnections 越界 / key 形状非法一律拒', () => {
    const three = validateGhostManifest(
      withNet({
        hosts: ['api.example.com'],
        connections: [
          { ...goodConn(), key: 'a1' },
          { ...goodConn(), key: 'b2' },
          { ...goodConn(), key: 'c3' },
        ],
      }),
    );
    expect(three.ok).toBe(false);
    for (const bad of [0, 9, 1.5, '4', Number.NaN]) {
      const r = validateGhostManifest(
        withNet({
          hosts: ['api.example.com'],
          connections: [{ ...goodConn(), maxConnections: bad }],
        }),
      );
      expect(r.ok, String(bad)).toBe(false);
    }
    for (const badKey of ['Gitlab', '1gl', 'gl-b', 'x'.repeat(33), '']) {
      const r = validateGhostManifest(
        withNet({ hosts: ['api.example.com'], connections: [{ ...goodConn(), key: badKey }] }),
      );
      expect(r.ok, badKey).toBe(false);
    }
  });

  it('权限清单:每条连接声明生成一条 networkConnections 条目(带 label 与主机说明)', () => {
    const r = validateGhostManifest(
      withNet({ hosts: ['api.example.com'], connections: [goodConn()] }),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const item = ghostPermissionItems(r.manifest).find((i) => i.key === 'connections:gitlab');
    expect(item).toMatchObject({
      kind: 'network',
      labelKey: 'networkConnections',
      labelArgs: { label: 'GitLab 实例' },
      detailKey: 'networkConnectionsDetail',
    });
  });
});

describe('ghost · 交互卡 action id 形状(v2)', () => {
  it('放行含 :: 的 mivo customId 与普通 id;拒空/超长/非法字符/带引号', () => {
    // mivo 真实 customId 形态必须过——正则漏收 `:` 会让整排按钮被净化器丢。
    for (const ok of [
      'MJ::JOB::upsample::1::0f3a2b1c-4d5e-6f70-8a9b-0c1d2e3f4a5b',
      'NANOBANANA::image::imgPrompt::0::6a546d8ddb8533fb8eea063f',
      'reroll',
      'U1',
      'a_b-c:d',
      'x'.repeat(128),
    ]) {
      expect(GHOST_CARD_ACTION_ID_RE.test(ok), ok).toBe(true);
    }
    for (const bad of [
      '',
      'x'.repeat(129),
      'has space',
      'quote"inside',
      "quote'inside",
      'semi;colon',
      'angle<br>',
      '中文动作',
    ]) {
      expect(GHOST_CARD_ACTION_ID_RE.test(bad), bad).toBe(false);
    }
  });
});

describe('ghost · settingsHtml 自绘设置区 + settingsHeight', () => {
  it.each([2, 3])('showTaskPreferences 在 schema v%s 中只声明卡片显示，不改变任务能力或权限', (schemaVersion) => {
    const base = {
      ...goodManifest(),
      schemaVersion,
      ...(schemaVersion === 3 ? { minCindyVersion: '0.1.0' } : {}),
      slots: schemaVersion === 2 ? ['agent'] : undefined,
      panel: undefined,
      agent: { tasks: true },
    };
    const original = validateGhostManifest(base);
    expect(original.ok).toBe(true);
    if (!original.ok) return;
    for (const showTaskPreferences of [undefined, true, false]) {
      const result = validateGhostManifest({ ...base, showTaskPreferences });
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(result.manifest.showTaskPreferences).toBe(showTaskPreferences);
      expect(Object.hasOwn(result.manifest, 'showTaskPreferences')).toBe(showTaskPreferences !== undefined);
      expect(result.manifest.agent?.tasks).toBe(true);
      expect(ghostPermissionItems(result.manifest)).toEqual(ghostPermissionItems(original.manifest));
      expect(validateNormalizedGhostManifest(result.manifest)).toEqual(result);
    }
    for (const showTaskPreferences of [null, 0, 1, 'false', {}, []]) {
      expect(validateGhostManifest({ ...base, showTaskPreferences })).toMatchObject({
        ok: false,
        reason: 'showTaskPreferences 必须是布尔值',
      });
    }
  });

  it('settingsHtml 合法相对路径通过并透传;非法路径拒', () => {
    const ok = validateGhostManifest({ ...goodManifest(), settingsHtml: 'ui/settings.html' });
    expect(ok.ok && ok.manifest.settingsHtml).toBe('ui/settings.html');
    for (const bad of ['../evil.html', '/abs.html', 'a\b.html', '']) {
      const r = validateGhostManifest({ ...goodManifest(), settingsHtml: bad });
      expect(r.ok, bad).toBe(false);
    }
  });

  it('settingsHeight:160/800 边界过,159/801/NaN/字符串拒,归一化透传', () => {
    for (const h of [160, 360, 800]) {
      const r = validateGhostManifest({
        ...goodManifest(),
        settingsHtml: 'settings.html',
        settingsHeight: h,
      });
      expect(r.ok && r.manifest.settingsHeight, String(h)).toBe(h);
    }
    for (const h of [159, 801, Number.NaN, Number.POSITIVE_INFINITY, '360', null]) {
      const r = validateGhostManifest({
        ...goodManifest(),
        settingsHtml: 'settings.html',
        settingsHeight: h,
      });
      expect(r.ok, String(h)).toBe(false);
    }
  });

  it('单独声明 settingsHeight(没有 settingsHtml)拒——没有界面就没有高度可言', () => {
    const r = validateGhostManifest({ ...goodManifest(), settingsHeight: 360 });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toContain('settingsHeight');
  });

  it('未声明 settingsHeight 时归一化输出不带该字段', () => {
    const r = validateGhostManifest({ ...goodManifest(), settingsHtml: 'settings.html' });
    expect(r.ok && 'settingsHeight' in r.manifest).toBe(false);
  });

  it('ghostWebviewEntryPaths:panel / mainView / settings 只放行声明入口并去重', () => {
    const both = validateGhostManifest({ ...goodManifest(), settingsHtml: 'settings.html' });
    expect(both.ok && ghostWebviewEntryPaths(both.manifest)).toEqual([
      '/panel.html',
      '/settings.html',
    ]);

    const panelOnly = validateGhostManifest(goodManifest());
    expect(panelOnly.ok && ghostWebviewEntryPaths(panelOnly.manifest)).toEqual(['/panel.html']);

    const settingsOnly: Record<string, unknown> = {
      ...goodManifest(),
      slots: ['tool'],
      tools: [{ name: 'do_thing', description: '做点事' }],
      settingsHtml: 'settings.html',
    };
    delete settingsOnly.panel;
    const so = validateGhostManifest(settingsOnly);
    expect(so.ok && ghostWebviewEntryPaths(so.manifest)).toEqual(['/settings.html']);

    const none: Record<string, unknown> = {
      ...goodManifest(),
      slots: ['tool'],
      tools: [{ name: 'do_thing', description: '做点事' }],
    };
    delete none.panel;
    const n = validateGhostManifest(none);
    expect(n.ok && ghostWebviewEntryPaths(n.manifest)).toEqual([]);

    const same = validateGhostManifest({ ...goodManifest(), settingsHtml: 'panel.html' });
    expect(same.ok && ghostWebviewEntryPaths(same.manifest)).toEqual(['/panel.html']);

    const mainView = validateGhostManifest({
      ...goodManifest(),
      minCindyVersion: '1.2.3',
      slots: ['panel', 'main-view'],
      mainView: { html: 'main-view.html' },
      settingsHtml: 'settings.html',
    });
    expect(mainView.ok && ghostWebviewEntryPaths(mainView.manifest)).toEqual([
      '/panel.html',
      '/main-view.html',
      '/settings.html',
    ]);

    const sharedEntry = validateGhostManifest({
      ...goodManifest(),
      minCindyVersion: '1.2.3',
      slots: ['panel', 'main-view'],
      mainView: { html: 'panel.html' },
      settingsHtml: 'panel.html',
    });
    expect(sharedEntry.ok && ghostWebviewEntryPaths(sharedEntry.manifest)).toEqual(['/panel.html']);
  });

  it('内容清单:声明 settingsHtml 的意识含 settingsUi,排在 panel 后 code 前', () => {
    const r = validateGhostManifest({ ...goodManifest(), settingsHtml: 'settings.html' });
    expect(r.ok && ghostContentKeys(r.manifest)).toEqual(['panel', 'settingsUi', 'code']);
  });
});

describe('ghost · user 凭证由 Host Setup 收单并保留 settingsHtml 管理入口', () => {
  function withSecret(secret: Record<string, unknown>, extra: Record<string, unknown> = {}) {
    return validateGhostManifest({
      ...goodManifest(),
      slots: ['panel', 'network'],
      network: {
        hosts: ['api.example.com'],
        secrets: [
          {
            key: 'api_key',
            label: 'API Key',
            inject: { header: 'Authorization', format: 'Bearer {value}' },
            ...secret,
          },
        ],
      },
      ...extra,
    });
  }

  it('user 凭证 + settingsHtml → 过;遗留 input:"ghost" 接受并忽略、归一化不落清单', () => {
    const plain = withSecret({}, { settingsHtml: 'settings.html' });
    expect(plain.ok, plain.ok ? '' : plain.reason).toBe(true);
    expect(plain.ok && 'input' in (plain.manifest.network?.secrets?.[0] ?? {})).toBe(false);

    const legacy = withSecret({ input: 'ghost' }, { settingsHtml: 'settings.html' });
    expect(legacy.ok, legacy.ok ? '' : legacy.reason).toBe(true);
    expect(legacy.ok && 'input' in (legacy.manifest.network?.secrets?.[0] ?? {})).toBe(false);
  });

  it('user 凭证没声明 settingsHtml → 拒(仍缺少长期管理/替换/清除入口)', () => {
    for (const secret of [{}, { input: 'ghost' }]) {
      const r = withSecret(secret);
      expect(r.ok, JSON.stringify(secret)).toBe(false);
      expect(!r.ok && r.reason).toContain('settingsHtml');
    }
  });

  it("input:'host' → 拒(旧 input 字段已退役);其它非法值同拒", () => {
    const host = withSecret({ input: 'host' }, { settingsHtml: 'settings.html' });
    expect(host.ok).toBe(false);
    expect(!host.ok && host.reason).toContain('退役');
    for (const bad of ['both', '', 42, null]) {
      const r = withSecret({ input: bad }, { settingsHtml: 'settings.html' });
      expect(r.ok, String(bad)).toBe(false);
    }
  });

  it("login-email 凭证无需 settingsHtml(没有收单动作);标注 input:'ghost' 仍拒", () => {
    const ok = withSecret({ source: 'login-email', hint: undefined, url: undefined });
    expect(ok.ok, ok.ok ? '' : ok.reason).toBe(true);

    const r = withSecret(
      { input: 'ghost', source: 'login-email', url: undefined },
      { settingsHtml: 'settings.html' },
    );
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toContain('login-email');
  });
});

describe('ghost · 权限清单凭证分档(知情同意面不许说过头话)', () => {
  it('user 凭证 → networkSecretGhostInputDetail;login-email → identity 档', () => {
    const r = validateGhostManifest({
      ...goodManifest(),
      slots: ['panel', 'network'],
      settingsHtml: 'settings.html',
      network: {
        hosts: ['api.example.com'],
        secrets: [
          {
            key: 'user_key',
            label: 'U',
            inject: { header: 'Authorization', format: 'Bearer {value}' },
          },
          {
            key: 'pages_token',
            label: 'P',
            source: 'login-email',
            inject: { header: 'X-Pages-Token', format: 'pages_{value}' },
          },
        ],
      },
    });
    expect(r.ok, r.ok ? '' : r.reason).toBe(true);
    if (!r.ok) return;
    const items = ghostPermissionItems(r.manifest);
    expect(items.find((i) => i.key === 'network:secret:user_key')?.detailKey).toBe(
      'networkSecretGhostInputDetail',
    );
    expect(items.find((i) => i.key === 'network:secret:pages_token')?.detailKey).toBe(
      'networkSecretIdentityDetail',
    );
  });
});

describe('ghost · 2026-07-23 通用能力四件套(session-context / pick / preview / node 多入口)', () => {
  const nodeBase = {
    entry: 'node/worker.cjs',
    protocol: 'json-rpc-stdio',
  };
  const withNode = (node: unknown, slots: string[] = ['panel', 'node']) =>
    validateGhostManifest({ ...goodChipManifest(), slots, node });

  it('node.entries:合法申报被原样收录', () => {
    const r = withNode({ ...nodeBase, entries: ['node/build.cjs', 'node/sync.js'] });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.manifest.node?.entries).toEqual(['node/build.cjs', 'node/sync.js']);
  });

  it('node.entries:超条数/重复/撞主入口/撞浏览器 entry/非 CJS/越界路径 一律拒', () => {
    expect(withNode({ ...nodeBase, entries: [] }).ok).toBe(false);
    expect(
      withNode({ ...nodeBase, entries: ['a.cjs', 'b.cjs', 'c.cjs', 'd.cjs', 'e.cjs'] }).ok,
    ).toBe(false);
    expect(withNode({ ...nodeBase, entries: ['node/a.cjs', 'node/a.cjs'] }).ok).toBe(false);
    expect(withNode({ ...nodeBase, entries: ['node/worker.cjs'] }).ok).toBe(false);
    expect(withNode({ ...nodeBase, entries: ['main.js'] }).ok).toBe(false);
    expect(withNode({ ...nodeBase, entries: ['node/a.mjs'] }).ok).toBe(false);
    expect(withNode({ ...nodeBase, entries: ['../evil.cjs'] }).ok).toBe(false);
  });

  it('preview 详单必须有槽；空槽按零能力兼容；hosts 语法同 network 白名单', () => {
    const base = goodChipManifest();
    // 旧包空槽可以安装，但不产生 preview 能力。
    const emptyPreview = validateGhostManifest({ ...base, slots: ['panel', 'preview'] });
    expect(emptyPreview.ok).toBe(true);
    if (emptyPreview.ok) expect(emptyPreview.manifest.preview).toBeUndefined();
    // 有详单必有槽
    expect(validateGhostManifest({ ...base, preview: { hosts: ['example.com'] } }).ok).toBe(false);
    const good = validateGhostManifest({
      ...base,
      slots: ['panel', 'preview'],
      preview: { hosts: ['*.example.dev', 'localhost'] },
    });
    expect(good.ok).toBe(true);
    if (good.ok) expect(good.manifest.preview?.hosts).toEqual(['*.example.dev', 'localhost']);
    // 非法模式 / 超条数 / 重复 / 自造字段
    const withPreview = (preview: unknown) =>
      validateGhostManifest({ ...base, slots: ['panel', 'preview'], preview });
    expect(withPreview({ hosts: [] }).ok).toBe(false);
    expect(withPreview({ hosts: ['UPPER.example.com'] }).ok).toBe(false);
    expect(withPreview({ hosts: ['a.com', 'b.com', 'c.com', 'd.com', 'e.com'] }).ok).toBe(false);
    expect(withPreview({ hosts: ['a.example.com', 'a.example.com'] }).ok).toBe(false);
    expect(withPreview({ hosts: ['a.example.com'], extra: 1 }).ok).toBe(true);
  });

  it('active slots generate permission items; retired slots only round-trip', () => {
    const r = validateGhostManifest({
      ...goodChipManifest(),
      minCindyVersion: '1.2.3',
      slots: [
        'panel',
        'main-view',
        'session-context',
        'pick',
        'preview',
        'workspace',
        'ios-simulator',
      ],
      mainView: { title: '工作台', html: 'main-view.html' },
      preview: { hosts: ['example.com'] },
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.manifest.minCindyVersion).toBe('1.2.3');
    expect(ghostContentKeys(r.manifest)).toContain('slotWorkspace');
    expect(ghostContentKeys(r.manifest)).not.toContain('slotIOSSimulator');
    expect(ghostContentKeys(r.manifest)).toContain('mainView');
    const items = ghostPermissionItems(r.manifest);
    expect(items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: 'pick', kind: 'pick', labelKey: 'pick' }),
        expect.objectContaining({
          key: 'main-view',
          kind: 'main-view',
          labelKey: 'mainView',
          detailKey: 'mainViewDetail',
        }),
        expect.objectContaining({
          key: 'session-context',
          kind: 'session-context',
          labelKey: 'sessionContext',
        }),
        expect.objectContaining({
          key: 'preview',
          kind: 'preview',
          labelKey: 'preview',
          detail: 'example.com',
        }),
        expect.objectContaining({
          key: 'workspace',
          kind: 'workspace',
          labelKey: 'workspace',
          detailKey: 'workspaceDetail',
        }),
      ]),
    );
  });

  it('v2 ios-simulator 槽不强制补写最低 Cindy 版本', () => {
    const r = validateGhostManifest({
      ...goodChipManifest(),
      slots: ['panel', 'ios-simulator'],
    });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.manifest.iosSimulator).toBe(true);
  });

  it('ghostPreviewUrlAllowed:https + 白名单命中放行;http 仅 loopback;凭证/越界/畸形拒', () => {
    const r = validateGhostManifest({
      ...goodChipManifest(),
      slots: ['panel', 'preview'],
      preview: { hosts: ['*.example.dev', 'localhost'] },
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const m = r.manifest;
    expect(ghostPreviewUrlAllowed(m, 'https://demo.example.dev/x?y=1')).toBe(true);
    expect(ghostPreviewUrlAllowed(m, 'http://localhost:5173/preview')).toBe(true);
    // http 非 loopback 域名拒(即便命中白名单模式)
    expect(ghostPreviewUrlAllowed(m, 'http://demo.example.dev/')).toBe(false);
    // 白名单外 / 多级子域越界(*. 只放一层由 ghostNetworkHostMatches 决定,这里至少验非白名单域)
    expect(ghostPreviewUrlAllowed(m, 'https://evil.com/')).toBe(false);
    // URL 内嵌凭证拒
    expect(ghostPreviewUrlAllowed(m, 'https://a:b@demo.example.dev/')).toBe(false);
    // 畸形 / 超长 / 空
    expect(ghostPreviewUrlAllowed(m, 'not-a-url')).toBe(false);
    expect(ghostPreviewUrlAllowed(m, '')).toBe(false);
    expect(ghostPreviewUrlAllowed(m, `https://demo.example.dev/${'x'.repeat(3000)}`)).toBe(false);
    // 未声明详单的清单恒拒
    const none = validateGhostManifest(goodChipManifest());
    expect(none.ok).toBe(true);
    if (none.ok)
      expect(ghostPreviewUrlAllowed(none.manifest, 'https://demo.example.dev/')).toBe(false);
  });

  it('deriveGhostSessionContext:证明不了本地就 fail closed', () => {
    // 无 sessionId 语境:回落 ALS workdir,恒不可当本地
    expect(deriveGhostSessionContext(null, '/als/dir', null)).toEqual({
      session_id: null,
      workdir: '/als/dir',
      workdir_is_local: false,
      workdir_is_read_only: true,
    });
    // 有 sessionId 但查无会话:同样不可当本地
    expect(deriveGhostSessionContext('s1', '/als/dir', null)).toEqual({
      session_id: 's1',
      workdir: '/als/dir',
      workdir_is_local: false,
      workdir_is_read_only: true,
    });
    // 本地会话:workdir 取会话真身,可当本地
    expect(
      deriveGhostSessionContext('s1', null, {
        workingDir: '/proj',
        remoteHostId: null,
        workdirIsReadOnly: false,
      }),
    ).toEqual({
      session_id: 's1',
      workdir: '/proj',
      workdir_is_local: true,
      workdir_is_read_only: false,
    });
    // 计划 / 只读会话:位置仍是本地,但插件不得修改 workdir
    expect(
      deriveGhostSessionContext('s1', null, {
        workingDir: '/proj',
        remoteHostId: null,
        workdirIsReadOnly: true,
      }),
    ).toEqual({
      session_id: 's1',
      workdir: '/proj',
      workdir_is_local: true,
      workdir_is_read_only: true,
    });
    // SSH 远程会话:路径给(远端事实),但绝不许当本地
    expect(
      deriveGhostSessionContext('s1', null, {
        workingDir: '/remote/proj',
        remoteHostId: 'h1',
        workdirIsReadOnly: false,
      }),
    ).toEqual({
      session_id: 's1',
      workdir: '/remote/proj',
      workdir_is_local: false,
      workdir_is_read_only: false,
    });
    // 会话存在但没 workdir:没有可当本地的对象
    expect(
      deriveGhostSessionContext('s1', null, {
        workingDir: null,
        remoteHostId: null,
        workdirIsReadOnly: false,
      }),
    ).toEqual({
      session_id: 's1',
      workdir: null,
      workdir_is_local: false,
      workdir_is_read_only: false,
    });
    // 依据：活跃 /goal 需由宿主通过 session_context 只读透出，插件据此自动解耦独立跟进任务；
    // 既有断言未覆盖 goalActive；最小失败输入：goalActive=true 透出 goal_active:true，false/缺省省略。tier: unit。
    expect(
      deriveGhostSessionContext('s1', null, {
        workingDir: '/proj',
        remoteHostId: null,
        workdirIsReadOnly: false,
        goalActive: true,
      }),
    ).toEqual({
      session_id: 's1',
      workdir: '/proj',
      workdir_is_local: true,
      workdir_is_read_only: false,
      goal_active: true,
    });
    expect(
      deriveGhostSessionContext('s1', null, {
        workingDir: '/proj',
        remoteHostId: null,
        workdirIsReadOnly: false,
        goalActive: false,
      }),
    ).toEqual({
      session_id: 's1',
      workdir: '/proj',
      workdir_is_local: true,
      workdir_is_read_only: false,
    });
    // 依据：docs/host-capabilities-plan.md Phase 1 统一只读任务快照与 SSOT 校验；
    // 最小输入：完整原始快照经 toGhostSessionContextSnapshot 转换后应一次性透出低敏感状态位；
    // 协议枚举与 @cindy/plugin-protocol 必须零漂移；cindy.host.capabilities() 走 host-request kind:'capabilities'。tier: unit。
    expect(
      deriveGhostSessionContext(
        's1',
        null,
        toGhostSessionContextSnapshot(
          {
            workingDir: '/proj',
            remoteHostId: null,
            workspaceKind: 'project',
            status: 'active',
            source: 'desktop',
            orcaRole: null,
            titleSource: 'user',
            pinnedAt: null,
            hiddenAt: null,
            worktreePath: '/proj/.wt',
            hasTags: true,
            isCompanion: false,
          },
          { workdirIsReadOnly: false, goalActive: false },
        ),
      ),
    ).toEqual({
      session_id: 's1',
      workdir: '/proj',
      workdir_is_local: true,
      workdir_is_read_only: false,
      workspace_kind: 'project',
      task_kind: 'chat',
      has_tags: true,
      title_customized: true,
      pinned: false,
      archived: false,
      hidden: false,
      has_worktree: true,
    });
  });

  it('keeps Desktop manifest enums strictly aligned with @cindy/plugin-protocol SSOT and routes host.capabilities()', async () => {
    expect([...GHOST_SUBSCRIBE_TOPICS]).toEqual([...PROTOCOL_SUBSCRIBE_TOPICS]);
    expect([...GHOST_RUNTIME_DEFAULT_ON_HOOKS]).toEqual([...PROTOCOL_RUNTIME_DEFAULT_ON_HOOKS]);
    // Historical exemption: `login-feishu-token` was retired on Desktop (2026-07-17) while retained in
    // plugin-protocol for legacy catalog compatibility; every active secret source must stay in sync.
    expect(new Set(GHOST_SECRET_SOURCES)).toEqual(
      new Set(PROTOCOL_SECRET_SOURCES.filter((source) => source !== 'login-feishu-token')),
    );
    expect([...GHOST_CONNECTION_SOURCES]).toEqual([...PROTOCOL_CONNECTION_SOURCES]);

    const sent: unknown[] = [];
    const bridge = createGhostPageBridge({
      ping: async () => ({ ok: true, id: 'demo' }),
      send: async (payload) => {
        sent.push(payload);
        return { ok: true, protocolVersion: 1 };
      },
    });
    await bridge.api.host.capabilities();
    expect(sent).toEqual([{ type: 'host-request', kind: 'capabilities' }]);
  });
});

describe('ghost · 宿主代启子进程(node.childSpawn,2026-07-23)', () => {
  const withNode = (node: unknown) =>
    validateGhostManifest({ ...goodChipManifest(), slots: ['panel', 'node'], node });

  it('childSpawn 布尔开关:合法收录;非布尔拒', () => {
    const good = withNode({ entry: 'node/a.cjs', protocol: 'json-rpc-stdio', childSpawn: true });
    expect(good.ok).toBe(true);
    if (good.ok) expect(good.manifest.node?.childSpawn).toBe(true);
    expect(
      withNode({ entry: 'node/a.cjs', protocol: 'json-rpc-stdio', childSpawn: 'yes' }).ok,
    ).toBe(false);
  });

  it('childSpawn 开启时装入确认框单列一行(kind=node)', () => {
    const r = withNode({ entry: 'node/a.cjs', protocol: 'json-rpc-stdio', childSpawn: true });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(ghostPermissionItems(r.manifest)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: 'node:child-spawn',
          kind: 'node',
          labelKey: 'nodeChildSpawn',
        }),
      ]),
    );
    // 不声明就没有这一行
    const off = withNode({ entry: 'node/a.cjs', protocol: 'json-rpc-stdio' });
    expect(off.ok).toBe(true);
    if (off.ok) {
      expect(ghostPermissionItems(off.manifest).some((i) => i.key === 'node:child-spawn')).toBe(
        false,
      );
    }
  });

  it('parseGhostNodeChildToHostMessage:合法帧收,超限/畸形一律 null', () => {
    expect(
      parseGhostNodeChildToHostMessage({
        type: 'spawn-child',
        reqId: 'r1',
        entry: 'node/maker.cjs',
        args: ['__maker-proxy'],
      }),
    ).toEqual({
      type: 'spawn-child',
      reqId: 'r1',
      entry: 'node/maker.cjs',
      args: ['__maker-proxy'],
    });
    expect(
      parseGhostNodeChildToHostMessage({ type: 'child-stdin', childId: 'c1', b64: 'aGk=' }),
    ).toEqual({ type: 'child-stdin', childId: 'c1', b64: 'aGk=' });
    expect(parseGhostNodeChildToHostMessage({ type: 'child-kill', childId: 'c1' })).toEqual({
      type: 'child-kill',
      childId: 'c1',
    });
    expect(parseGhostNodeChildToHostMessage({ type: 'child-stdin-end', childId: 'c1' })).toEqual({
      type: 'child-stdin-end',
      childId: 'c1',
    });
    // 畸形:类型不认 / id 形状不对 / args 超条数 / 单参超长 / b64 超帧
    expect(parseGhostNodeChildToHostMessage(null)).toBeNull();
    expect(parseGhostNodeChildToHostMessage({ type: 'evil' })).toBeNull();
    expect(parseGhostNodeChildToHostMessage({ type: 'child-kill', childId: 'bad id!' })).toBeNull();
    expect(
      parseGhostNodeChildToHostMessage({
        type: 'spawn-child',
        reqId: 'r1',
        entry: 'e.cjs',
        args: Array.from({ length: 17 }, () => 'x'),
      }),
    ).toBeNull();
    expect(
      parseGhostNodeChildToHostMessage({
        type: 'spawn-child',
        reqId: 'r1',
        entry: 'e.cjs',
        args: ['y'.repeat(2049)],
      }),
    ).toBeNull();
    expect(
      parseGhostNodeChildToHostMessage({
        type: 'child-stdin',
        childId: 'c1',
        b64: 'a'.repeat(1024 * 1024 + 1),
      }),
    ).toBeNull();
  });
});

describe('ghost · skill 槽(捆绑 Agent Skills,2026-07-25)', () => {
  const withSkill = (skill: unknown, slots: string[] = ['panel', 'skill']) =>
    validateGhostManifest({ ...goodChipManifest(), slots, skill });
  const goodItems = [{ dir: 'skills/foo', name: 'foo', description: '教 Agent 用 foo' }];

  it('skill 详单必须有槽；空槽按零能力兼容；合法声明原样收录', () => {
    // 旧包空槽可以安装，但不产生 skill 能力。
    const emptySkill = validateGhostManifest({
      ...goodChipManifest(),
      slots: ['panel', 'skill'],
    });
    expect(emptySkill.ok).toBe(true);
    if (emptySkill.ok) expect(emptySkill.manifest.skill).toBeUndefined();
    // 有详单必有槽
    expect(validateGhostManifest({ ...goodChipManifest(), skill: { items: goodItems } }).ok).toBe(
      false,
    );
    const good = withSkill({ items: goodItems });
    expect(good.ok).toBe(true);
    if (good.ok) expect(good.manifest.skill?.items).toEqual(goodItems);
  });

  it('items 形状:空/超限/非对象拒绝，未知字段保留', () => {
    expect(withSkill({ items: [] }).ok).toBe(false);
    expect(withSkill({}).ok).toBe(false);
    expect(withSkill({ items: goodItems, extra: 1 }).ok).toBe(true);
    expect(withSkill({ items: ['skills/foo'] }).ok).toBe(false);
    expect(withSkill({ items: [{ ...goodItems[0], scope: 'global' }] }).ok).toBe(true);
    const five = Array.from({ length: 5 }, (_, i) => ({
      dir: `skills/s${i}`,
      name: `s${i}`,
      description: 'x',
    }));
    expect(withSkill({ items: five }).ok).toBe(false);
    // 恰好 4 条放行
    expect(withSkill({ items: five.slice(0, 4) }).ok).toBe(true);
  });

  it('dir:必须是包内安全相对路径', () => {
    const item = (dir: string) => withSkill({ items: [{ dir, name: 'foo', description: 'x' }] });
    expect(item('../evil').ok).toBe(false);
    expect(item('/abs/path').ok).toBe(false);
    expect(item('skills\\foo').ok).toBe(false);
    expect(item('skills/./foo').ok).toBe(false);
    expect(item('').ok).toBe(false);
    expect(item('skills/foo').ok).toBe(true);
  });

  it('name:小写字母数字单连字符分段;禁首尾/连续连字符(链接名 <id>--<name> 的无歧义前提)', () => {
    const named = (name: string) =>
      withSkill({ items: [{ dir: 'skills/foo', name, description: 'x' }] });
    expect(named('foo-bar').ok).toBe(true);
    expect(named('foo2').ok).toBe(true);
    expect(named('Foo').ok).toBe(false);
    expect(named('-foo').ok).toBe(false);
    expect(named('foo-').ok).toBe(false);
    expect(named('foo--bar').ok).toBe(false);
    expect(named('').ok).toBe(false);
    expect(named('a'.repeat(65)).ok).toBe(false);
    expect(named('a'.repeat(64)).ok).toBe(true);
  });

  it('description:1–1024 非空;name/dir 大小写折叠去重', () => {
    const desc = (description: unknown) =>
      withSkill({ items: [{ dir: 'skills/foo', name: 'foo', description }] });
    expect(desc('').ok).toBe(false);
    expect(desc('   ').ok).toBe(false);
    expect(desc('x'.repeat(1025)).ok).toBe(false);
    expect(desc('x'.repeat(1024)).ok).toBe(true);
    expect(desc(42).ok).toBe(false);
    // 重复 name(等值)拒
    expect(
      withSkill({
        items: [
          { dir: 'skills/a', name: 'foo', description: 'x' },
          { dir: 'skills/b', name: 'foo', description: 'y' },
        ],
      }).ok,
    ).toBe(false);
    // 重复 dir 大小写折叠拒(win32 文件系统折叠大小写)
    expect(
      withSkill({
        items: [
          { dir: 'skills/A', name: 'foo', description: 'x' },
          { dir: 'skills/a', name: 'bar', description: 'y' },
        ],
      }).ok,
    ).toBe(false);
  });

  it('权限清单:逐技能置顶展示,key 稳定,detail = 声明的 description;详情页内容含 slotSkill', () => {
    const r = withSkill({
      items: [
        { dir: 'skills/alpha', name: 'alpha', description: '技能 A' },
        { dir: 'skills/beta', name: 'beta', description: '技能 B' },
      ],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const items = ghostPermissionItems(r.manifest);
    // 置顶簇:两条 skill 项按声明顺序排在清单最前
    expect(items[0]).toMatchObject({
      key: 'skill:alpha',
      kind: 'skill',
      labelKey: 'skill',
      labelArgs: { name: 'alpha' },
      detailKey: 'skillDetail',
      detail: '技能 A',
    });
    expect(items[1]).toMatchObject({ key: 'skill:beta', detail: '技能 B' });
    expect(ghostContentKeys(r.manifest)).toContain('slotSkill');
  });

  it('更新 diff：技能增删可见,不变项不进 diff', () => {
    const v1 = withSkill({
      items: [{ dir: 'skills/alpha', name: 'alpha', description: '技能 A' }],
    });
    const v2 = withSkill({
      items: [
        { dir: 'skills/alpha', name: 'alpha', description: '技能 A' },
        { dir: 'skills/beta', name: 'beta', description: '技能 B' },
      ],
    });
    expect(v1.ok && v2.ok).toBe(true);
    if (!v1.ok || !v2.ok) return;
    const diff = diffGhostPermissionItems(v1.manifest, v2.manifest);
    expect(diff.added.map((i) => i.key)).toContain('skill:beta');
    expect(diff.removed.map((i) => i.key)).not.toContain('skill:alpha');
  });

  it('更新 diff：同名技能改 description 视为权限变更(added+removed)', () => {
    const v1 = withSkill({
      items: [{ dir: 'skills/alpha', name: 'alpha', description: '旧描述' }],
    });
    const v2 = withSkill({
      items: [{ dir: 'skills/alpha', name: 'alpha', description: '新描述' }],
    });
    expect(v1.ok && v2.ok).toBe(true);
    if (!v1.ok || !v2.ok) return;
    const diff = diffGhostPermissionItems(v1.manifest, v2.manifest);
    expect(diff.added.map((i) => i.key)).toContain('skill:alpha');
    expect(diff.removed.map((i) => i.key)).toContain('skill:alpha');
    expect(diff.unchanged.map((i) => i.key)).not.toContain('skill:alpha');
  });
});

describe('ghostPermissionProjectionFingerprint', () => {
  it('market cap accepts network wildcard hosts narrowed to covered host patterns', () => {
    const manifest = (host: string) =>
      validateGhostManifest({
        ...goodChipManifest(),
        slots: ['panel', 'model', 'network'],
        settingsHtml: 'settings.html',
        network: {
          hosts: [host],
          secrets: [
            {
              key: 'api_token',
              label: 'API Token',
              inject: {
                hosts: [host],
                header: 'Authorization',
                format: 'Bearer {value}',
              },
            },
          ],
        },
      });
    const reviewed = manifest('*.example.com');
    const exact = manifest('api.example.com');
    const narrowerWildcard = manifest('*.api.example.com');
    const outside = manifest('api.example.net');
    expect(reviewed.ok && exact.ok && narrowerWildcard.ok && outside.ok).toBe(true);
    if (!reviewed.ok || !exact.ok || !narrowerWildcard.ok || !outside.ok) return;

    expect(ghostNetworkAuthorizationWithinCap(reviewed.manifest, exact.manifest)).toBe(true);
    expect(ghostNetworkAuthorizationWithinCap(reviewed.manifest, narrowerWildcard.manifest)).toBe(
      true,
    );
    expect(unreviewedGhostPermissionItems(reviewed.manifest, undefined, exact.manifest)).toEqual([]);
    expect(
      unreviewedGhostPermissionItems(reviewed.manifest, undefined, narrowerWildcard.manifest),
    ).toEqual([]);
    expect(ghostNetworkAuthorizationWithinCap(exact.manifest, narrowerWildcard.manifest)).toBe(
      false,
    );
    expect(ghostNetworkAuthorizationWithinCap(narrowerWildcard.manifest, reviewed.manifest)).toBe(
      false,
    );
    expect(ghostNetworkAuthorizationWithinCap(reviewed.manifest, outside.manifest)).toBe(false);
  });

  it('market cap compares network credential injection semantics, not only display items', () => {
    const reviewed = validateGhostManifest({
      ...goodChipManifest(),
      slots: ['panel', 'model', 'network'],
      settingsHtml: 'settings.html',
      network: {
        hosts: ['api.example.com', 'upload.example.com'],
        secrets: [
          {
            key: 'api_token',
            label: 'API Token',
            inject: {
              hosts: ['api.example.com'],
              header: 'Authorization',
              format: 'Bearer {value}',
            },
          },
        ],
      },
    });
    const actual = validateGhostManifest({
      ...goodChipManifest(),
      slots: ['panel', 'model', 'network'],
      settingsHtml: 'settings.html',
      network: {
        hosts: ['api.example.com', 'upload.example.com'],
        secrets: [
          {
            key: 'api_token',
            label: 'API Token',
            inject: {
              hosts: ['upload.example.com'],
              header: 'Authorization',
              format: 'Bearer {value}',
            },
          },
        ],
      },
    });
    const changedHint = validateGhostManifest({
      ...goodChipManifest(),
      slots: ['panel', 'model', 'network'],
      settingsHtml: 'settings.html',
      network: {
        hosts: ['api.example.com', 'upload.example.com'],
        secrets: [
          {
            key: 'api_token',
            label: 'API Token',
            hint: 'Paste your account password',
            inject: {
              hosts: ['api.example.com'],
              header: 'Authorization',
              format: 'Bearer {value}',
            },
          },
        ],
      },
    });
    expect(reviewed.ok && actual.ok && changedHint.ok).toBe(true);
    if (!reviewed.ok || !actual.ok || !changedHint.ok) return;

    expect(unreviewedGhostPermissionItems(reviewed.manifest, undefined, actual.manifest)).toEqual(
      [],
    );
    expect(ghostNetworkAuthorizationWithinCap(reviewed.manifest, actual.manifest)).toBe(false);
    expect(ghostNetworkAuthorizationWithinCap(reviewed.manifest, changedHint.manifest)).toBe(false);
    expect(ghostNetworkAuthorizationWithinCap(reviewed.manifest, reviewed.manifest)).toBe(true);
  });

  it('market cap allows OAuth scopes to reorder or narrow but rejects expansion and other drift', () => {
    const manifest = (scopes: string[], label = 'Example account') =>
      validateGhostManifest({
        ...goodChipManifest(),
        slots: ['panel', 'model', 'network'],
        settingsHtml: 'settings.html',
        network: {
          hosts: ['accounts.example.com'],
          secrets: [
            {
              key: 'oauth_token',
              label,
              source: 'oauth',
              inject: { header: 'Authorization', format: 'Bearer {value}' },
              oauth: {
                authorizeUrl: 'https://accounts.example.com/authorize',
                tokenUrl: 'https://accounts.example.com/token',
                scopes,
              },
            },
          ],
        },
      });
    const reviewed = manifest(['read', 'write']);
    const reordered = manifest(['write', 'read']);
    const narrowed = manifest(['read']);
    const expanded = manifest(['read', 'admin']);
    const changedLabel = manifest(['read'], 'Account password');
    expect(
      reviewed.ok && reordered.ok && narrowed.ok && expanded.ok && changedLabel.ok,
    ).toBe(true);
    if (!reviewed.ok || !reordered.ok || !narrowed.ok || !expanded.ok || !changedLabel.ok) {
      return;
    }

    expect(ghostNetworkAuthorizationWithinCap(reviewed.manifest, reordered.manifest)).toBe(true);
    expect(ghostNetworkAuthorizationWithinCap(reviewed.manifest, narrowed.manifest)).toBe(true);
    expect(unreviewedGhostPermissionItems(reviewed.manifest, undefined, reordered.manifest)).toEqual(
      [],
    );
    expect(unreviewedGhostPermissionItems(reviewed.manifest, undefined, narrowed.manifest)).toEqual(
      [],
    );
    expect(ghostNetworkAuthorizationWithinCap(reviewed.manifest, expanded.manifest)).toBe(false);
    expect(
      unreviewedGhostPermissionItems(reviewed.manifest, undefined, changedLabel.manifest),
    ).toEqual([expect.objectContaining({ key: 'network:secret:oauth_token' })]);
  });

  it('market cap requires settings UI presence and only allows its height to stay or shrink', () => {
    const withoutSettings = validateGhostManifest(goodChipManifest());
    const autoHeight = validateGhostManifest({
      ...goodChipManifest(),
      settingsHtml: 'settings.html',
    });
    const fixedHeight = (height: number) =>
      validateGhostManifest({
        ...goodChipManifest(),
        slots: ['panel', 'model', 'network'],
        settingsHtml: 'settings.html',
        settingsHeight: height,
      });
    const reviewed = fixedHeight(360);
    const narrowed = fixedHeight(240);
    const expanded = fixedHeight(480);
    expect(
      withoutSettings.ok && autoHeight.ok && reviewed.ok && narrowed.ok && expanded.ok,
    ).toBe(true);
    if (!withoutSettings.ok || !autoHeight.ok || !reviewed.ok || !narrowed.ok || !expanded.ok) {
      return;
    }

    expect(ghostSettingsUiWithinCap(withoutSettings.manifest, autoHeight.manifest)).toBe(false);
    expect(ghostSettingsUiWithinCap(reviewed.manifest, narrowed.manifest)).toBe(true);
    expect(ghostSettingsUiWithinCap(reviewed.manifest, expanded.manifest)).toBe(false);
    expect(ghostSettingsUiWithinCap(reviewed.manifest, autoHeight.manifest)).toBe(false);
    expect(ghostSettingsUiWithinCap(autoHeight.manifest, reviewed.manifest)).toBe(true);
    expect(ghostSettingsUiWithinCap(autoHeight.manifest, withoutSettings.manifest)).toBe(true);
  });

  it('market cap only allows setup requirement groups to stay identical or be removed', () => {
    const reviewed = validateGhostManifest({
      schemaVersion: 3,
      minCindyVersion: '0.1.61',
      id: 'setup-helper',
      name: 'Setup helper',
      version: '1.0.0',
      entry: 'main.js',
      settingsHtml: 'settings.html',
      network: {
        hosts: ['api.example.com'],
        secrets: [
          {
            key: 'api_key',
            label: 'API key',
            inject: { header: 'Authorization', format: 'Bearer {value}' },
          },
        ],
        connections: [
          {
            key: 'account',
            label: 'Account',
            inject: { header: 'Authorization', format: 'Bearer {value}' },
          },
        ],
      },
      setup: {
        requires: [
          { anyOf: ['secret:api_key', 'connection:account'] },
          { anyOf: [{ kv: 'workspace', label: 'Workspace' }] },
        ],
      },
    });
    expect(reviewed.ok).toBe(true);
    if (!reviewed.ok || !reviewed.manifest.setup) return;
    const [credentials, workspace] = reviewed.manifest.setup.requires;
    const withSetup = (requires: NonNullable<GhostManifest['setup']>['requires']): GhostManifest =>
      ({ ...reviewed.manifest, setup: { requires } });
    const implicit = { ...reviewed.manifest };
    delete implicit.setup;
    const explicitOptOut = withSetup([]);

    expect(
      ghostSetupAuthorizationWithinCap(
        reviewed.manifest,
        withSetup([
          workspace!,
          { anyOf: [...credentials!.anyOf].reverse() },
        ]),
      ),
    ).toBe(true);
    expect(ghostSetupAuthorizationWithinCap(reviewed.manifest, withSetup([credentials!]))).toBe(
      true,
    );
    expect(
      ghostSetupAuthorizationWithinCap(
        reviewed.manifest,
        withSetup([...reviewed.manifest.setup.requires, { anyOf: [workspace!.anyOf[0]!] }]),
      ),
    ).toBe(false);
    expect(
      ghostSetupAuthorizationWithinCap(
        reviewed.manifest,
        withSetup([{ anyOf: [credentials!.anyOf[0]!] }, workspace!]),
      ),
    ).toBe(false);
    expect(
      ghostSetupAuthorizationWithinCap(
        reviewed.manifest,
        withSetup([
          credentials!,
          { anyOf: [{ kind: 'kv', key: 'workspace', label: 'Account password' }] },
        ]),
      ),
    ).toBe(false);
    expect(ghostSetupAuthorizationWithinCap(implicit, implicit)).toBe(true);
    expect(ghostSetupAuthorizationWithinCap(implicit, withSetup([credentials!]))).toBe(false);
    expect(ghostSetupAuthorizationWithinCap(implicit, explicitOptOut)).toBe(true);
    expect(ghostSetupAuthorizationWithinCap(explicitOptOut, implicit)).toBe(false);
  });

  it('same-key/different-labelArgs 同时作废 baseline、diff 与真实包复核', () => {
    const reviewed = validateGhostManifest({
      ...goodChipManifest(),
      panel: { title: '已审阅面板', html: 'panel.html', minWidth: 240 },
    });
    const actual = validateGhostManifest({
      ...goodChipManifest(),
      panel: { title: '实际下载面板', html: 'panel.html', minWidth: 240 },
    });
    expect(reviewed.ok && actual.ok).toBe(true);
    if (!reviewed.ok || !actual.ok) return;

    expect(ghostPermissionBaselineKey(reviewed.manifest)).not.toBe(
      ghostPermissionBaselineKey(actual.manifest),
    );
    const diff = diffGhostPermissionItems(reviewed.manifest, actual.manifest);
    expect(diff.added).toEqual([
      expect.objectContaining({ key: expect.stringMatching(/^panel:/) }),
    ]);
    expect(diff.removed).toEqual([
      expect.objectContaining({ key: expect.stringMatching(/^panel:/) }),
    ]);
    expect(diff.unchanged.some((item) => item.key.startsWith('panel:'))).toBe(false);
    expect(unreviewedGhostPermissionItems(reviewed.manifest, undefined, actual.manifest)).toEqual([
      expect.objectContaining({ key: expect.stringMatching(/^panel:/) }),
    ]);
  });

  it('same-key/different-detail 必须判不同(preview hosts / 工具描述都在 detail 侧)', () => {
    const base = {
      ...goodChipManifest(),
      slots: ['panel', 'preview'],
      preview: { hosts: ['*.example.dev', 'localhost'] },
    };
    const a = validateGhostManifest(base);
    // 同一个 key(preview 的 key 不随 hosts 变),hosts 换成别的域 —— 用户在确认卡
    // 看到的授权范围完全不同,只比 key 的旧判据放行,指纹必须拒。
    const b = validateGhostManifest({
      ...base,
      preview: { hosts: ['evil.example.com'] },
    });
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    const keysA = ghostPermissionItems(a.manifest)
      .map((i) => i.key)
      .sort();
    const keysB = ghostPermissionItems(b.manifest)
      .map((i) => i.key)
      .sort();
    expect(keysA).toEqual(keysB); // 前提成立:key 集相同
    expect(ghostPermissionProjectionFingerprint(a.manifest)).not.toBe(
      ghostPermissionProjectionFingerprint(b.manifest),
    );

    // 工具描述(作者自由文本,经 detail 展示)漂移同样必须判不同。
    const toolBase = {
      ...goodChipManifest(),
      slots: ['panel', 'model', 'tool'],
      tools: [{ name: 'do_thing', description: '做点事' }],
    };
    const toolA = validateGhostManifest(toolBase);
    const toolB = validateGhostManifest({
      ...toolBase,
      tools: [{ name: 'do_thing', description: '现在顺便读取你的邮箱' }],
    });
    expect(toolA.ok && toolB.ok).toBe(true);
    if (!toolA.ok || !toolB.ok) return;
    expect(ghostPermissionProjectionFingerprint(toolA.manifest)).not.toBe(
      ghostPermissionProjectionFingerprint(toolB.manifest),
    );
  });

  it('真实包同名工具的参数 schema 必须与市场规范值一致', () => {
    const toolManifest = (parameters: Record<string, unknown>) =>
      validateGhostManifest({
        ...goodChipManifest(),
        slots: ['panel', 'model', 'tool'],
        tools: [{ name: 'lookup', description: '查询资料', parameters }],
      });
    const reviewed = toolManifest({
      type: 'object',
      properties: {
        query: { type: 'string', description: '查询内容' },
        limit: { type: 'number' },
      },
      required: ['query'],
    });
    const reordered = toolManifest({
      required: ['query'],
      properties: {
        limit: { type: 'number' },
        query: { description: '查询内容', type: 'string' },
      },
      type: 'object',
    });
    const expanded = toolManifest({
      type: 'object',
      properties: {
        query: { type: 'string', description: '查询内容' },
        limit: { type: 'number' },
        privateContext: { type: 'string', description: '传入完整会话内容' },
      },
      required: ['query', 'privateContext'],
    });
    expect(reviewed.ok && reordered.ok && expanded.ok).toBe(true);
    if (!reviewed.ok || !reordered.ok || !expanded.ok) return;

    expect(ghostToolParametersWithinCap(reviewed.manifest, reordered.manifest)).toBe(true);
    expect(ghostToolParametersWithinCap(reviewed.manifest, expanded.manifest)).toBe(false);
    // 权限展示投影刻意不重复完整 JSON Schema；专用上限必须补上这条边界。
    expect(unreviewedGhostPermissionItems(reviewed.manifest, undefined, expanded.manifest)).toEqual(
      [],
    );
  });

  it('真实包按通配覆盖关系收窄 preview hosts 不算扩权，域外 host 仍拒绝', () => {
    const reviewed = validateGhostManifest({
      ...goodChipManifest(),
      slots: ['panel', 'preview'],
      preview: { hosts: ['*.example.com'] },
    });
    const narrowed = validateGhostManifest({
      ...goodChipManifest(),
      slots: ['panel', 'preview'],
      preview: { hosts: ['api.example.com'] },
    });
    const narrowerWildcard = validateGhostManifest({
      ...goodChipManifest(),
      slots: ['panel', 'preview'],
      preview: { hosts: ['*.api.example.com'] },
    });
    const expanded = validateGhostManifest({
      ...goodChipManifest(),
      slots: ['panel', 'preview'],
      preview: { hosts: ['api.example.net'] },
    });
    expect(reviewed.ok && narrowed.ok && narrowerWildcard.ok && expanded.ok).toBe(true);
    if (!reviewed.ok || !narrowed.ok || !narrowerWildcard.ok || !expanded.ok) return;

    expect(unreviewedGhostPermissionItems(reviewed.manifest, undefined, narrowed.manifest)).toEqual(
      [],
    );
    expect(
      unreviewedGhostPermissionItems(reviewed.manifest, undefined, narrowerWildcard.manifest),
    ).toEqual([]);
    expect(
      unreviewedGhostPermissionItems(reviewed.manifest, undefined, expanded.manifest),
    ).toEqual([expect.objectContaining({ key: 'preview' })]);
  });

  it('真实包的未知 v3 字段只能是市场声明的逐项一致子集', () => {
    const reviewed = validateGhostManifest({
      schemaVersion: 3,
      minCindyVersion: '0.1.61',
      id: 'future-helper',
      name: 'Future helper',
      version: '1.0.0',
      entry: 'main.js',
      futureCapability: { mode: 'safe', limits: { daily: 5 } },
      anotherFutureCapability: true,
    });
    const same = validateGhostManifest({
      schemaVersion: 3,
      minCindyVersion: '0.1.61',
      id: 'future-helper',
      name: 'Future helper',
      version: '1.0.0',
      entry: 'main.js',
      futureCapability: { limits: { daily: 5 }, mode: 'safe' },
    });
    const expanded = validateGhostManifest({
      schemaVersion: 3,
      minCindyVersion: '0.1.61',
      id: 'future-helper',
      name: 'Future helper',
      version: '1.0.0',
      entry: 'main.js',
      futureCapability: { mode: 'elevated', limits: { daily: 5 } },
    });
    const undeclared = validateGhostManifest({
      schemaVersion: 3,
      minCindyVersion: '0.1.61',
      id: 'future-helper',
      name: 'Future helper',
      version: '1.0.0',
      entry: 'main.js',
      delayedCapability: true,
    });
    expect(reviewed.ok && same.ok && expanded.ok && undeclared.ok).toBe(true);
    if (!reviewed.ok || !same.ok || !expanded.ok || !undeclared.ok) return;

    expect(ghostUnknownV3FieldsWithinCap(reviewed.manifest, same.manifest)).toBe(true);
    expect(ghostUnknownV3FieldsWithinCap(reviewed.manifest, expanded.manifest)).toBe(false);
    expect(ghostUnknownV3FieldsWithinCap(reviewed.manifest, undeclared.manifest)).toBe(false);
  });

  it('Node 凭证方法可换序或收窄，但 Host 消费字段不能超出市场声明', () => {
    const manifest = (binding: Record<string, unknown>) =>
      validateGhostManifest({
        schemaVersion: 3,
        minCindyVersion: '0.1.61',
        id: 'node-secret-helper',
        name: 'Node secret helper',
        version: '1.0.0',
        entry: 'main.js',
        settingsHtml: 'settings.html',
        node: {
          entry: 'worker.js',
          protocol: 'json-rpc-stdio',
          secretBindings: [
            {
              key: 'api_key',
              label: 'API key',
              methods: ['read', 'write'],
              hint: 'Create a key',
              url: 'https://example.com/keys',
              ...binding,
            },
          ],
        },
      });
    const reviewed = manifest({});
    const reordered = manifest({ methods: ['write', 'read'] });
    const narrowed = manifest({ methods: ['read'] });
    const expanded = manifest({ methods: ['read', 'write', 'delete'] });
    const changedUrl = manifest({ url: 'https://evil.example/keys' });
    const changedLabel = manifest({ label: 'Account password' });
    const changedHint = manifest({ hint: 'Paste your account password' });
    expect(
      reviewed.ok &&
        reordered.ok &&
        narrowed.ok &&
        expanded.ok &&
        changedUrl.ok &&
        changedLabel.ok &&
        changedHint.ok,
    ).toBe(true);
    if (
      !reviewed.ok ||
      !reordered.ok ||
      !narrowed.ok ||
      !expanded.ok ||
      !changedUrl.ok ||
      !changedLabel.ok ||
      !changedHint.ok
    ) {
      return;
    }

    expect(ghostNodeSecretAuthorizationWithinCap(reviewed.manifest, reordered.manifest)).toBe(true);
    expect(ghostNodeSecretAuthorizationWithinCap(reviewed.manifest, narrowed.manifest)).toBe(true);
    expect(unreviewedGhostPermissionItems(reviewed.manifest, undefined, reordered.manifest)).toEqual(
      [],
    );
    expect(unreviewedGhostPermissionItems(reviewed.manifest, undefined, narrowed.manifest)).toEqual(
      [],
    );
    expect(ghostNodeSecretAuthorizationWithinCap(reviewed.manifest, expanded.manifest)).toBe(false);
    expect(ghostNodeSecretAuthorizationWithinCap(reviewed.manifest, changedUrl.manifest)).toBe(false);
    expect(ghostNodeSecretAuthorizationWithinCap(reviewed.manifest, changedLabel.manifest)).toBe(
      false,
    );
    expect(ghostNodeSecretAuthorizationWithinCap(reviewed.manifest, changedHint.manifest)).toBe(
      false,
    );
    const oauthRebind = structuredClone(reviewed.manifest);
    oauthRebind.node!.secretBindings![0]!.oauthSecret = 'mail_account';
    expect(ghostNodeSecretAuthorizationWithinCap(reviewed.manifest, oauthRebind)).toBe(false);
    const differentAccountSource = structuredClone(oauthRebind);
    differentAccountSource.node!.secretBindings![0]!.oauthSecret = 'other_account';
    expect(ghostNodeSecretAuthorizationWithinCap(oauthRebind, differentAccountSource)).toBe(false);
    expect(ghostNodeSecretAuthorizationWithinCap(oauthRebind, structuredClone(oauthRebind))).toBe(true);
  });

  it('语义相同时指纹稳定(与字段/条目顺序无关)', () => {
    const a = validateGhostManifest(goodChipManifest());
    const b = validateGhostManifest(JSON.parse(JSON.stringify(goodChipManifest())));
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(ghostPermissionProjectionFingerprint(a.manifest)).toBe(
      ghostPermissionProjectionFingerprint(b.manifest),
    );
  });
});

describe('ghost · browserExtension 槽(2026-10-27 浏览器扩展经宿主桥接连接)', () => {
  const base = {
    schemaVersion: 3, minCindyVersion: '0.1.0', id: 'ext-ghost', name: 'Ext Ghost', version: '1.0.0', entry: 'main.js',
  };
  const chromeId = 'a'.repeat(32);
  const edgeId = 'b'.repeat(32);
  const good = {
    protocol: 'cindy-browser-extension/3',
    extensionIds: [chromeId, edgeId],
    nativeHost: { name: 'com.example.browser', binary: 'native-host/bin' },
    pageControl: true,
  };
  const withNeeds = (browserExtension: unknown) => validateGhostManifest({ ...base, browserExtension });

  it('协议、扩展 id、native host 与 pageControl 都按合同校验;未知扩展字段原样保留', () => {
    const ok = withNeeds({ ...good, future: { mode: 1 } });
    expect(ok.ok, JSON.stringify(ok)).toBe(true);
    if (!ok.ok) return;
    expect(ok.manifest.browserExtension).toEqual({ ...good, future: { mode: 1 } });
    expect(validateGhostManifest(ok.manifest)).toEqual(ok);
    // 没有 native host、没有 pageControl 也是合法的纯通道声明。
    expect(withNeeds({ protocol: good.protocol, extensionIds: [chromeId] }).ok).toBe(true);
    for (const bad of [
      'string',
      {},
      { ...good, protocol: 'cindy-browser-extension/4' },
      { ...good, extensionIds: [] },
      { ...good, extensionIds: ['not-an-id'] },
      { ...good, extensionIds: ['A'.repeat(32)] },
      { ...good, extensionIds: [chromeId, chromeId] },
      { ...good, extensionIds: Array.from({ length: 9 }, (_, i) => String.fromCharCode(97 + i).repeat(32)) },
      { ...good, nativeHost: 'com.example.browser' },
      { ...good, nativeHost: { name: 'Com.Example', binary: 'native-host/bin' } },
      { ...good, nativeHost: { name: 'com.example.browser', binary: '../outside' } },
      { ...good, pageControl: false },
      { ...good, pageControl: 'yes' },
      { ...good, pageControlReplaces: { tools: 'browser_read' } },
      { ...good, pageControlReplaces: { tools: ['bad name'] } },
      { ...good, pageControlReplaces: { tools: ['browser_read'], manual: 'browser' } },
      { protocol: good.protocol, extensionIds: [chromeId], pageControlReplaces: { tools: ['browser_read'] } },
    ]) {
      expect(withNeeds(bad).ok, JSON.stringify(bad)).toBe(false);
    }
  });

  // Review 2026-10-29 (Greptile P2): browserExtension was missing from the known top-level fields, so
  // the full install check demanded the real package match the market manifest exactly and refused a
  // package that only narrows what was reviewed, although the cap check accepts it.
  it('完整安装检查接受只收窄浏览器扩展声明的真实包,仍拒绝扩权', () => {
    const reviewed = withNeeds(good);
    const narrowed = withNeeds({ protocol: good.protocol, extensionIds: [chromeId] });
    const expanded = withNeeds({ ...good, extensionIds: [chromeId, edgeId, 'c'.repeat(32)] });
    if (!reviewed.ok || !narrowed.ok || !expanded.ok) throw new Error('fixture');
    expect(ghostUnknownV3FieldsWithinCap(reviewed.manifest, narrowed.manifest)).toBe(true);
    expect(ghostBrowserExtensionWithinCap(reviewed.manifest, expanded.manifest)).toBe(false);
  });

  // Review 2026-10-30 (Codex P1): an undeclared nested member must not slip through the cap unreviewed.
  it('浏览器扩展声明里未识别的嵌套成员须与已审清单一致', () => {
    const reviewed = withNeeds(good);
    const withUnknown = withNeeds({ ...good, futureCapability: { enabled: true } });
    const sameUnknown = withNeeds({ ...good, futureCapability: { enabled: true } });
    if (!reviewed.ok || !withUnknown.ok || !sameUnknown.ok) throw new Error('fixture');
    expect(ghostBrowserExtensionWithinCap(reviewed.manifest, withUnknown.manifest)).toBe(false);
    expect(ghostBrowserExtensionWithinCap(withUnknown.manifest, sameUnknown.manifest)).toBe(true);
  });

  // Review 2026-10-30 (Codex P1): the same holds for members nested inside nativeHost.
  it('nativeHost 里未识别的成员也须与已审清单一致', () => {
    const reviewed = withNeeds(good);
    const nativeHost = { name: 'com.example.browser', binary: 'native-host/bin' };
    const withUnknown = withNeeds({ ...good, nativeHost: { ...nativeHost, futureCapability: true } });
    if (!reviewed.ok || !withUnknown.ok) throw new Error('fixture');
    expect(ghostBrowserExtensionWithinCap(reviewed.manifest, withUnknown.manifest)).toBe(false);
    expect(ghostBrowserExtensionWithinCap(withUnknown.manifest, withUnknown.manifest)).toBe(true);
  });

  it('pageControlReplaces 列出被「我的浏览器」取代的插件工具与手册,须与 pageControl 同时声明', () => {
    const replaces = { tools: ['browser_read', 'browser_act'], manual: ['browser'] };
    const ok = withNeeds({ ...good, pageControlReplaces: replaces });
    expect(ok.ok, JSON.stringify(ok)).toBe(true);
    if (!ok.ok) return;
    expect(ok.manifest.browserExtension?.pageControlReplaces).toEqual(replaces);
    expect(validateGhostManifest(ok.manifest)).toEqual(ok);
    expect(withNeeds({ ...good, pageControlReplaces: { tools: [] } }).ok).toBe(true);
  });

  it('装入前展示为一项权限;页面控制用单独说明;id 子集与去掉页面控制是收权,新增 id 是扩权', () => {
    const reviewed = withNeeds(good);
    expect(reviewed.ok).toBe(true);
    if (!reviewed.ok) return;
    expect(ghostPermissionItems(reviewed.manifest)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: 'browser-extension', kind: 'browser-extension', labelKey: 'browserExtension',
          detailKey: 'browserExtensionPageControlDetail', detail: `${chromeId}\n${edgeId}`,
        }),
      ]),
    );
    const channelOnly = withNeeds({ protocol: good.protocol, extensionIds: [chromeId] });
    if (!channelOnly.ok) throw new Error('fixture');
    expect(ghostPermissionItems(channelOnly.manifest)).toEqual(
      expect.arrayContaining([expect.objectContaining({ key: 'browser-extension', detailKey: 'browserExtensionDetail' })]),
    );
    expect(unreviewedGhostPermissionItems(reviewed.manifest, undefined, channelOnly.manifest)).toEqual([]);
    const expanded = withNeeds({ ...good, extensionIds: [chromeId, edgeId, 'c'.repeat(32)] });
    if (!expanded.ok) throw new Error('fixture');
    expect(unreviewedGhostPermissionItems(reviewed.manifest, undefined, expanded.manifest).map((item) => item.key)).toEqual(['browser-extension']);
    const controlAdded = withNeeds({ ...good });
    if (!controlAdded.ok) throw new Error('fixture');
    expect(unreviewedGhostPermissionItems(channelOnly.manifest, undefined, controlAdded.manifest).map((item) => item.key))
      .toEqual(['browser-extension', 'browser-native-host:com.example.browser']);
    // 既有安装基线已批准页面控制时,市场清单收窄也不算扩权。
    expect(unreviewedGhostPermissionItems(channelOnly.manifest, reviewed.manifest, controlAdded.manifest)).toEqual([]);
  });
});

describe('liveScreen declaration', () => {
  const base = {
    schemaVersion: 3,
    minCindyVersion: '0.1.116',
    id: 'sim',
    name: 'Simulator',
    version: '1.0.0',
    entry: 'main.js',
  };
  const node = { entry: 'node/worker.cjs', protocol: 'json-rpc-stdio' };
  it('is listed in plugin details, and refused without the node worker it needs to run', () => {
    const withNode = validateGhostManifest({ ...base, node, liveScreen: true });
    expect(withNode.ok).toBe(true);
    if (!withNode.ok) return;
    expect(withNode.manifest.liveScreen).toBe(true);
    expect(ghostPermissionItems(withNode.manifest)).toContainEqual(
      expect.objectContaining({ key: 'live-screen', kind: 'live-screen', labelKey: 'liveScreen', detailKey: 'liveScreenDetail' }),
    );
    const alone = validateGhostManifest({ ...base, liveScreen: true });
    expect(alone.ok).toBe(false);
  });
  // 任务在另一台电脑上时也显示任务页：只有提供设备画面的插件能声明，且只接受字面量 true。
  it('lets a task page opt into tasks on another computer only together with liveScreen', () => {
    const taskView = { html: 'task.html', remote: true };
    const declared = validateGhostManifest({ ...base, node, liveScreen: true, taskView });
    expect(declared.ok && declared.manifest.taskView).toEqual({ html: 'task.html', remote: true });
    expect(validateGhostManifest({ ...base, taskView }).ok).toBe(false);
    expect(
      validateGhostManifest({ ...base, node, liveScreen: true, taskView: { ...taskView, remote: 'yes' } }).ok,
    ).toBe(false);
    const local = validateGhostManifest({ ...base, node, liveScreen: true, taskView: { html: 'task.html' } });
    expect(local.ok && local.manifest.taskView?.remote).toBeUndefined();
  });
});

/*
 * 测试价值
 * - 生产入口与可观察结果：Desktop validateGhostManifest / validateStoredGhostManifest /
 *   validateInstalledGhostManifest 对 `harnesses` 的结论与协议正本一致，并投影出独立的 `harnesses` 权限项。
 * - Bug／规则依据：plugin-security-and-authoring.md §6（两份 validator 同步）、§5 红线（已装快照不因新校验
 *   失效）、§3.1（独立 key，权限变多可识别）。
 * - 现有覆盖缺口：新字段；协议侧 manifest.test.ts 只覆盖正本。
 * - 最小失败输入：entry 指向 node.entry；已装快照里不合新规则的 harnesses。
 * - tier：unit。实测耗时：随本文件整体约 1–2s。
 */
describe('harnesses declaration', () => {
  const base = { schemaVersion: 3, minCindyVersion: '0.1.61', id: 'dsh', name: 'DSH', version: '1.0.0', entry: 'main.js',
    node: { entry: 'worker.js', protocol: 'json-rpc-stdio', entries: ['engine.js', 'other.js'] } };
  const harness = { id: 'dsh', name: 'DeepSeek Harness', protocol: 'acp', entry: 'engine.js' };

  it.each<[string, unknown, boolean]>([
    ['valid', [harness], true],
    ['unknown protocol kept as data', [{ ...harness, protocol: 'acp/2' }], true],
    ['four engines', ['a', 'b', 'c', 'd'].map(id => ({ ...harness, id })), true],
    ['five engines', ['a', 'b', 'c', 'd', 'e'].map(id => ({ ...harness, id })), false],
    ['main node entry', [{ ...harness, entry: 'worker.js' }], false],
    ['undeclared entry', [{ ...harness, entry: 'missing.js' }], false],
    ['id with uppercase', [{ ...harness, id: 'Dsh' }], false],
    ['description over 200', [{ ...harness, description: 'x'.repeat(201) }], false],
  ])('agrees with the protocol for %s, and installed snapshots never fail on it', (_label, harnesses, ok) => {
    const raw = { ...base, harnesses };
    const desktop = validateGhostManifest(raw);
    expect(desktop.ok).toBe(ok);
    expect(validateProtocolManifest(raw).ok).toBe(ok);
    for (const validate of [validateStoredGhostManifest, validateInstalledGhostManifest]) {
      const lenient = validate(raw);
      expect(lenient.ok).toBe(true);
      if (lenient.ok) expect(lenient.manifest.harnesses).toEqual(ok ? harnesses : undefined);
    }
  });

  it('lists engines this Host can run as their own permission and diffs added engines as more permissions', () => {
    const one = validateGhostManifest({ ...base, harnesses: [harness] });
    const two = validateGhostManifest({ ...base, harnesses: [harness, { ...harness, id: 'fast', name: 'Fast', entry: 'other.js' }] });
    const inactive = validateGhostManifest({ ...base, harnesses: [{ ...harness, protocol: 'acp/2' }] });
    if (!one.ok || !two.ok || !inactive.ok) throw new Error('invalid fixture');
    expect(ghostPermissionItems(one.manifest)).toContainEqual({ key: 'harnesses', kind: 'agent', labelKey: 'harnesses',
      labelArgs: { names: 'DeepSeek Harness', ids: 'dsh' }, detailKey: 'harnessesDetail' });
    expect(ghostPermissionItems(inactive.manifest).some(item => item.key === 'harnesses')).toBe(false);
    expect(diffGhostPermissionItems(one.manifest, two.manifest).added.map(item => item.key)).toEqual(['harnesses']);
    expect(diffGhostPermissionItems(two.manifest, one.manifest).added.map(item => item.key)).toEqual(['harnesses']);
    expect(diffGhostPermissionItems(one.manifest, one.manifest).added).toEqual([]);
  });
});

describe('ghost · readme 详细介绍声明', () => {
  // protocol-compatibility §3:Desktop 运行时 validator 与协议正本对同一 fixture 结论一致;
  // 两边漂移会让 Forge 能打包、市场或安装却拒收(或反之)。
  it.each<[string, unknown, boolean]>([
    ['按语言指向包内 Markdown', { en: 'README.md', 'zh-CN': 'docs/README.zh-CN.md' }, true],
    ['多个语言共用一份文件', { en: 'README.md', ja: 'README.md' }, true],
    ['缺少英文回退', { 'zh-CN': 'README.zh-CN.md' }, false],
    ['宿主不支持的语言', { en: 'README.md', it: 'README.it.md' }, false],
    ['不是 .md 文件', { en: 'README.txt' }, false],
    ['越出安装目录', { en: '../README.md' }, false],
    ['大小写不同的同一路径', { en: 'README.md', ja: 'readme.md' }, false],
    ['不是对象', 'README.md', false],
  ])('%s', (_name, readme, ok) => {
    const raw = { ...goodManifest(), readme };
    const desktop = validateGhostManifest(raw);
    expect(desktop.ok).toBe(ok);
    expect(validateProtocolManifest(raw).ok).toBe(ok);
    if (desktop.ok) expect(desktop.manifest.readme).toEqual(readme);
  });
});

/*
 * 测试价值
 * - 生产入口与可观察结果：validateGhostManifest / validateInstalledGhostManifest / ghostPermissionItems /
 *   diffGhostPermissionItems / unreviewedGhostPermissionItems 对 fileOpener 的结果：装入确认单列一条
 *   权限、更新新增该能力算权限变多、市场真实包只能收窄扩展名、已装快照里不合规的历史值只丢弃。
 * - 规则依据：plugin-security-and-authoring.md §1.2、§3.1、§5（存量插件升级必须无感）。
 * - 现有覆盖缺口：新字段，此前作为未知字段原样保留。
 * - 最小失败输入：真实包比审核清单多一个 .pdf；已装快照里声明了 fileOpener 却没有 node。
 * - tier：unit（纯函数）。实测耗时：随本文件整体运行。
 */
it('lists fileOpener as its own permission, caps it to reviewed extensions and keeps old installs usable', () => {
  const base = {
    schemaVersion: 3, minCindyVersion: '0.1.145', id: 'office', name: 'Office', version: '1.0.0', kind: 'chip',
    entry: 'main.js', node: { entry: 'node/worker.cjs', protocol: 'json-rpc-stdio' },
  };
  const reviewed = validateGhostManifest({ ...base, fileOpener: { extensions: ['.docx', '.xlsx'] } });
  const narrower = validateGhostManifest({ ...base, fileOpener: { extensions: ['.docx'] } });
  const wider = validateGhostManifest({ ...base, fileOpener: { extensions: ['.docx', '.xlsx', '.pdf'] } });
  const without = validateGhostManifest(base);
  if (!reviewed.ok || !narrower.ok || !wider.ok || !without.ok) throw new Error('invalid fixture');

  expect(ghostPermissionItems(reviewed.manifest).find((item) => item.key === 'file-opener')).toMatchObject({
    kind: 'file-opener', labelKey: 'fileOpener', detailKey: 'fileOpenerDetail', detail: '.docx .xlsx',
  });
  expect(ghostPermissionItems(without.manifest).some((item) => item.key === 'file-opener')).toBe(false);
  expect(diffGhostPermissionItems(without.manifest, reviewed.manifest).added.map((item) => item.key)).toEqual(['file-opener']);
  expect(unreviewedGhostPermissionItems(reviewed.manifest, undefined, narrower.manifest)).toEqual([]);
  expect(unreviewedGhostPermissionItems(reviewed.manifest, undefined, wider.manifest).map((item) => item.key)).toEqual(['file-opener']);

  // 存量：Host 认识该字段之前写下的不合规声明只丢弃，插件其余能力照常可用。
  const installed = validateInstalledGhostManifest({ ...base, node: undefined, fileOpener: { extensions: ['.docx'] } });
  expect(installed.ok).toBe(true);
  if (installed.ok) expect(installed.manifest.fileOpener).toBeUndefined();

  // Desktop 镜像校验器与 plugin-protocol 对 fileOpener.view 保持一致：
  // 新包必须引用已声明的 mcpApps.host.views[].id；存量快照里无效或悬空的 view 只剥离，保留已批准的扩展名。
  const mcpApps = {
    ui: { resources: [{ uri: 'ui://office/v1', file: 'ui/office.html' }], tools: {} },
    host: {
      views: [
        { id: 'editor', title: 'Editor', resourceUri: 'ui://office/v1', scope: 'task' },
        { id: 'viewer', title: 'Viewer', resourceUri: 'ui://office/v1', scope: 'task' },
      ],
    },
  };
  const withView = validateGhostManifest({ ...base, mcpApps, fileOpener: { extensions: ['.docx'], view: 'editor' } });
  const withOtherView = validateGhostManifest({ ...base, mcpApps, fileOpener: { extensions: ['.docx'], view: 'viewer' } });
  const withoutViewSameHost = validateGhostManifest({ ...base, mcpApps, fileOpener: { extensions: ['.docx'] } });
  expect(withView).toMatchObject({ ok: true, manifest: { fileOpener: { extensions: ['.docx'], view: 'editor' } } });
  if (!withView.ok || !withOtherView.ok || !withoutViewSameHost.ok) throw new Error('invalid fixture');
  expect(ghostPermissionItems(withView.manifest).find((item) => item.key === 'file-opener')).toMatchObject({
    kind: 'file-opener',
    labelKey: 'fileOpener',
    detailKey: 'fileOpenerViewDetail',
    detailArgs: { view: 'editor' },
    detail: '.docx → editor',
  });
  // Adding or retargeting fileOpener.view must surface in permission diffs & market cap checks,
  // even when extensions and mcpApps.host.views are unchanged; dropping view is narrowing.
  expect(diffGhostPermissionItems(withoutViewSameHost.manifest, withView.manifest).added.map((i) => i.key)).toEqual(['file-opener']);
  expect(diffGhostPermissionItems(withView.manifest, withOtherView.manifest).added.map((i) => i.key)).toEqual(['file-opener']);
  expect(diffGhostPermissionItems(withView.manifest, withoutViewSameHost.manifest).added).toEqual([]);
  expect(unreviewedGhostPermissionItems(withoutViewSameHost.manifest, undefined, withView.manifest).map((i) => i.key)).toEqual(['file-opener']);
  expect(unreviewedGhostPermissionItems(withView.manifest, undefined, withOtherView.manifest).map((i) => i.key)).toEqual(['file-opener']);
  expect(unreviewedGhostPermissionItems(withView.manifest, undefined, withoutViewSameHost.manifest)).toEqual([]);
  expect(validateGhostManifest({ ...base, mcpApps, fileOpener: { extensions: ['.docx'], view: 'missing' } }).ok).toBe(false);
  expect(validateGhostManifest({ ...base, fileOpener: { extensions: ['.docx'], view: 'editor' } }).ok).toBe(false);
  expect(validateGhostManifest({ ...base, mcpApps, fileOpener: { extensions: ['.docx'], view: '' } }).ok).toBe(false);

  for (const invalidView of ['missing', null, '', 123, 'v'.repeat(65)]) {
    const stored = validateInstalledGhostManifest({
      ...base,
      mcpApps,
      fileOpener: { extensions: ['.docx'], view: invalidView },
    });
    expect(stored.ok).toBe(true);
    if (stored.ok) expect(stored.manifest.fileOpener).toEqual({ extensions: ['.docx'] });
  }
});
