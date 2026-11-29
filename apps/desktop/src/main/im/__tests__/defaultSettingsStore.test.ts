import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const scopeMocks = vi.hoisted(() => ({
  owner: 'cloud-a',
  dir: '',
  join: null as unknown as (...parts: string[]) => string,
  claimLegacy: vi.fn(),
}));

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => scopeMocks.dir),
  },
}));

vi.mock('../../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: {
    child: () => ({
      info: vi.fn(),
      warn: vi.fn(),
    }),
  },
}));

vi.mock('../ownerScopedStorage.js', () => ({
  ownerScopedImUserDataPath: (...parts: string[]) =>
    scopeMocks.join(scopeMocks.dir, 'owners', scopeMocks.owner, ...parts),
  claimLegacyImPath: scopeMocks.claimLegacy,
}));

import { IM_DEFAULT_SETTINGS } from '../../../shared/imDefaultSettings.js';
import {
  __testing,
  previewImDefaultSettingsPatch,
  readImDefaultSettings,
  readImDefaultSettingsState,
  resetImDefaultSettings,
  resetImDefaultSettingsGlobal,
  resetImDefaultSettingsChannel,
  writeImDefaultSettingsPatch,
} from '../defaultSettingsStore';

const settingsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-im-defaults-'));
const settingsFile = () =>
  path.join(settingsDir, 'owners', scopeMocks.owner, 'im-default-settings.json');

describe('im default settings store', () => {
  it('keeps automatic defaults sparse and retains explicit old-model overrides until reset', () => {
    writeImDefaultSettingsPatch({ groupPermissionMode: 'bypassPermissions' }, 'feishu');
    expect(readImDefaultSettings('feishu').agents['claude-code'].model).toBe('');
    expect(JSON.parse(fs.readFileSync(settingsFile(), 'utf-8')).channels.feishu).toEqual({ groupPermissionMode: 'bypassPermissions' });
    const manual = { providerId: 'openai', model: 'old-but-explicit', effort: 'high' as const };
    writeImDefaultSettingsPatch({ agentKind: 'codex', agents: { codex: manual } }, 'feishu');
    expect(readImDefaultSettings('feishu').agents.codex).toEqual(manual);
    writeImDefaultSettingsPatch({ agentKind: IM_DEFAULT_SETTINGS.agentKind, agents: IM_DEFAULT_SETTINGS.agents }, 'feishu');
    expect(readImDefaultSettings('feishu').groupPermissionMode).toBe('bypassPermissions');
    expect(JSON.parse(fs.readFileSync(settingsFile(), 'utf-8')).channels.feishu).toEqual({ groupPermissionMode: 'bypassPermissions' });
  });
  it('persists the shared location per channel and can switch back to local', () => {
    const route = { ...IM_DEFAULT_SETTINGS.agents.codex, providerId: 'openai', agentDeviceId: 'share:alice' };
    writeImDefaultSettingsPatch({ agentKind: 'codex', agents: { codex: route } }, 'feishu');
    expect(readImDefaultSettings('feishu').agents.codex).toEqual(route);
    expect(readImDefaultSettings('telegram').agents.codex.agentDeviceId).toBeUndefined();
    writeImDefaultSettingsPatch({ agents: { codex: { ...route, agentDeviceId: null } } }, 'feishu');
    expect(readImDefaultSettings('feishu').agents.codex.agentDeviceId).toBeUndefined();
  });
  beforeEach(() => {
    scopeMocks.dir = settingsDir;
    scopeMocks.join = path.join;
    scopeMocks.owner = 'cloud-a';
    scopeMocks.claimLegacy.mockReset();
    fs.mkdirSync(settingsDir, { recursive: true });
    resetImDefaultSettings();
  });

  afterEach(() => {
    resetImDefaultSettings();
    fs.rmSync(settingsDir, { recursive: true, force: true });
  });

  it('migrates legacy single-slot overrides after override defaults are merged', () => {
    const normalized = __testing.normalize({
      ...IM_DEFAULT_SETTINGS,
      agentKind: 'codex',
      providerId: 'openai',
      model: 'gpt-5.5',
      effort: 'medium',
    });

    expect(normalized.agents.codex).toEqual({
      providerId: 'openai',
      model: 'gpt-5.5',
      effort: 'medium',
    });
    expect(normalized.agents['claude-code']).toEqual(IM_DEFAULT_SETTINGS.agents['claude-code']);
  });

  it('previews a patch merge without writing (route-change gate for the blocking backfill)', () => {
    writeImDefaultSettingsPatch({ agents: { codex: { providerId: null, model: 'gpt-5.5', effort: 'high' } } }, 'feishu');
    const before = readImDefaultSettings('feishu');

    const merged = previewImDefaultSettingsPatch({ groupPermissionMode: 'bypassPermissions' }, 'feishu');

    // 合并结果包含补丁效果, 路由轴与现状一致 —— 调用方据此判断路由指纹是否变化。
    expect(merged.groupPermissionMode).toBe('bypassPermissions');
    expect(merged.agentKind).toBe(before.agentKind);
    expect(merged.agents).toEqual(before.agents);
    // 预览不写盘。
    expect(readImDefaultSettings('feishu')).toEqual(before);
  });

  it('persists only the changed agent override so untouched agents keep inheriting future defaults', () => {
    writeImDefaultSettingsPatch({
      agents: {
        codex: {
          providerId: 'openai',
          model: 'gpt-5.5',
          effort: 'high',
        },
      },
    });

    const persisted = JSON.parse(fs.readFileSync(settingsFile(), 'utf-8'));
    expect(persisted.schemaVersion).toBe(3);
    expect(persisted.global).toEqual({
      agents: {
        codex: {
          providerId: 'openai',
          model: 'gpt-5.5',
          effort: 'high',
        },
      },
    });
    // Legacy flat fields preserved for old app versions
    expect(persisted.agentKind).toBe(IM_DEFAULT_SETTINGS.agentKind);
    expect(persisted.agents).toBeDefined();
  });

  it('persists a Pi-specific default instead of dropping it from sparse overrides', () => {
    writeImDefaultSettingsPatch({
      agents: {
        pi: { providerId: 'openai', model: 'chatgpt/gpt-5.6', effort: 'high' },
      },
    });

    const persisted = JSON.parse(fs.readFileSync(settingsFile(), 'utf-8'));
    expect(persisted.global.agents.pi).toEqual({
      providerId: 'openai',
      model: 'chatgpt/gpt-5.6',
      effort: 'high',
    });
  });

  it('preserves existing agent overrides when another agent is updated', () => {
    writeImDefaultSettingsPatch({
      agents: {
        'claude-code': {
          providerId: 'anthropic',
          model: 'claude-sonnet-4-8',
          effort: 'xhigh',
        },
      },
    });

    writeImDefaultSettingsPatch({
      agents: {
        codex: {
          providerId: 'openai',
          model: 'gpt-5.5',
          effort: 'high',
        },
      },
    });

    const persisted = JSON.parse(fs.readFileSync(settingsFile(), 'utf-8'));
    expect(persisted.schemaVersion).toBe(3);
    expect(persisted.global).toEqual({
      agents: {
        'claude-code': {
          providerId: 'anthropic',
          model: 'claude-sonnet-4-8',
          effort: 'xhigh',
        },
        codex: {
          providerId: 'openai',
          model: 'gpt-5.5',
          effort: 'high',
        },
      },
    });
    // Legacy flat fields mirror global route for backward compatibility
    expect(persisted.agentKind).toBe(IM_DEFAULT_SETTINGS.agentKind);
    expect(persisted.agents).toEqual({
      'claude-code': {
        providerId: 'anthropic',
        model: 'claude-sonnet-4-8',
        effort: 'xhigh',
      },
      codex: {
        providerId: 'openai',
        model: 'gpt-5.5',
        effort: 'high',
      },
      // legacy root mirror 是 resolved 满射快照(global 才做 diff),pi 槽为系统默认。
      pi: {
        providerId: null,
        model: '',
        effort: 'high',
      },
    });
  });

  it('keeps local and cloud default settings in separate owner files', () => {
    writeImDefaultSettingsPatch({ agentKind: 'codex' });

    scopeMocks.owner = 'local-v1';
    expect(readImDefaultSettings()).toEqual(IM_DEFAULT_SETTINGS);
    writeImDefaultSettingsPatch({
      agents: {
        'claude-code': {
          providerId: 'anthropic',
          model: 'claude-sonnet-4-8',
          effort: 'high',
        },
      },
    });

    scopeMocks.owner = 'cloud-a';
    expect(readImDefaultSettings().agentKind).toBe('codex');
    const persisted = JSON.parse(fs.readFileSync(settingsFile(), 'utf-8'));
    expect(persisted.schemaVersion).toBe(3);
    expect(persisted.global).toEqual({ agentKind: 'codex' });
    expect(persisted.agentKind).toBe('codex');
  });

  it('migrates a legacy global override into independent channel routes', () => {
    const migrated = __testing.normalizeDocument({
      ...IM_DEFAULT_SETTINGS,
      agentKind: 'codex',
      agents: {
        ...IM_DEFAULT_SETTINGS.agents,
        codex: {
          providerId: 'openai',
          model: 'gpt-5.5',
          effort: 'high',
        },
      },
    });

    expect(migrated.global.agentKind).toBe('codex');
    expect(migrated.channels.feishu).toEqual(migrated.global);
    expect(migrated.channels.discord).toEqual(migrated.global);
    expect(migrated.channels.slack).toEqual(migrated.global);
    expect(migrated.channels.wechat).toEqual(migrated.global);
  });

  it.each(['acceptEdits', 'bypassPermissions'] as const)(
    'preserves legacy and persisted channel %s permission defaults',
    (permissionMode) => {
      const migrated = __testing.normalizeDocument({
        ...IM_DEFAULT_SETTINGS,
        permissionMode,
      });

      expect(migrated.global.permissionMode).toBe(permissionMode);
      expect(migrated.channels.feishu.permissionMode).toBe(permissionMode);
      expect(migrated.channels.wechat.permissionMode).toBe(permissionMode);
      expect(migrated.channels.wecom.permissionMode).toBe(permissionMode);

      const persisted = __testing.normalizeDocument({
        schemaVersion: 3,
        global: IM_DEFAULT_SETTINGS,
        channels: {
          wechat: { ...IM_DEFAULT_SETTINGS, permissionMode },
          wecom: { ...IM_DEFAULT_SETTINGS, permissionMode },
        },
      });
      expect(persisted.channels.wechat.permissionMode).toBe(permissionMode);
      expect(persisted.channels.wecom.permissionMode).toBe(permissionMode);
    },
  );

  it('migrates v2 documents to auto permission and seeds an independent WeChat route', () => {
    const withoutPermission = {
      agentKind: IM_DEFAULT_SETTINGS.agentKind,
      agents: IM_DEFAULT_SETTINGS.agents,
    };
    const migrated = __testing.normalizeDocument({
      schemaVersion: 2,
      global: withoutPermission,
      channels: {
        feishu: withoutPermission,
        discord: withoutPermission,
        slack: withoutPermission,
      },
    });

    expect(migrated.schemaVersion).toBe(3);
    expect(migrated.global.permissionMode).toBe('auto');
    expect(migrated.channels.wechat.permissionMode).toBe('auto');
    expect(migrated.channels.wechat.agentKind).toBe(IM_DEFAULT_SETTINGS.agentKind);
  });

  it.each([
    ['wechat', 'acceptEdits'],
    ['wechat', 'bypassPermissions'],
    ['wecom', 'acceptEdits'],
    ['wecom', 'bypassPermissions'],
  ] as const)(
    'persists %s/%s using the same defaults contract as Feishu',
    (channel, permissionMode) => {
      writeImDefaultSettingsPatch({ permissionMode }, channel);
      expect(readImDefaultSettings(channel).permissionMode).toBe(permissionMode);
    },
  );

  it('detects legacy files even when v2 defaults are merged in by createOverrideSettingsFile', () => {
    // createOverrideSettingsFile calls normalize({ ...defaults(), ...overrides }).
    // For a v1 file the overrides are flat route fields; defaults inject
    // schemaVersion/global/channels. Legacy detection must still trigger.
    const v2Defaults = {
      schemaVersion: 2,
      global: IM_DEFAULT_SETTINGS,
      channels: {
        feishu: IM_DEFAULT_SETTINGS,
        discord: IM_DEFAULT_SETTINGS,
        slack: IM_DEFAULT_SETTINGS,
      },
    };

    // Case 1: v1 file with scalar fields (providerId/model/effort)
    const v1WithScalars = { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.5', effort: 'high' };
    const merged1 = { ...v2Defaults, ...v1WithScalars };
    const migrated1 = __testing.normalizeDocument(merged1);
    expect(migrated1.global.agentKind).toBe('codex');
    expect(migrated1.global.agents.codex.providerId).toBe('openai');
    expect(migrated1.channels.feishu).toEqual(migrated1.global);

    // Case 2: v1 file with only agentKind (no scalar fields)
    const v1AgentOnly = { agentKind: 'codex' };
    const merged2 = { ...v2Defaults, ...v1AgentOnly };
    const migrated2 = __testing.normalizeDocument(merged2);
    expect(migrated2.global.agentKind).toBe('codex');
    expect(migrated2.channels.feishu.agentKind).toBe('codex');
    expect(migrated2.channels.discord.agentKind).toBe('codex');

    // Case 3: v1 file with only agents (user changed model/provider, kept default agent)
    const v1AgentsOnly = {
      agents: {
        'claude-code': { providerId: 'anthropic', model: 'claude-sonnet-4-8', effort: 'high' },
      },
    };
    const merged3 = { ...v2Defaults, ...v1AgentsOnly };
    const migrated3 = __testing.normalizeDocument(merged3);
    expect(migrated3.global.agents['claude-code'].model).toBe('claude-sonnet-4-8');
    expect(migrated3.global.agents['claude-code'].providerId).toBe('anthropic');
    expect(migrated3.channels.feishu.agents['claude-code'].model).toBe('claude-sonnet-4-8');
    expect(migrated3.channels.slack.agents['claude-code'].model).toBe('claude-sonnet-4-8');
  });

  it('does not misidentify a v2 file with partial global as legacy after channel edit', () => {
    // Simulate: user customizes global, then edits one channel. The on-disk v2
    // file has a partial `global` override and full root `agents` mirror.
    // After defaults merge this must NOT trigger legacy migration.
    const v2Defaults = {
      schemaVersion: 2,
      global: IM_DEFAULT_SETTINGS,
      channels: {
        feishu: IM_DEFAULT_SETTINGS,
        discord: IM_DEFAULT_SETTINGS,
        slack: IM_DEFAULT_SETTINGS,
      },
    };
    const v2FileOverrides = {
      schemaVersion: 2,
      global: { agentKind: 'codex' },
      channels: { feishu: { agentKind: 'codex', agents: { codex: { providerId: 'openai', model: 'gpt-5.5', effort: 'high' } } } },
      agentKind: 'codex',
      agents: { 'claude-code': IM_DEFAULT_SETTINGS.agents['claude-code'], codex: { providerId: null, model: IM_DEFAULT_SETTINGS.agents.codex.model, effort: IM_DEFAULT_SETTINGS.agents.codex.effort } },
    };
    const merged = { ...v2Defaults, ...v2FileOverrides };
    const result = __testing.normalizeDocument(merged);

    // Must preserve per-channel data, NOT flatten everything from global
    expect(result.channels.feishu.agentKind).toBe('codex');
    expect(result.channels.feishu.agents.codex.providerId).toBe('openai');
    // Discord should remain at defaults (not overwritten by global's codex)
    expect(result.channels.discord.agentKind).toBe(IM_DEFAULT_SETTINGS.agentKind);
  });

  it('writes and resets one channel without changing another channel', () => {
    writeImDefaultSettingsPatch({ agentKind: 'codex' }, 'feishu');
    writeImDefaultSettingsPatch(
      {
        agents: {
          'claude-code': {
            providerId: 'anthropic',
            model: 'claude-sonnet-4-8',
            effort: 'high',
          },
        },
      },
      'discord',
    );

    expect(readImDefaultSettings('feishu').agentKind).toBe('codex');
    expect(readImDefaultSettings('discord').agentKind).toBe('claude-code');
    expect(readImDefaultSettings('discord').agents['claude-code'].model).toBe('claude-sonnet-4-8');

    resetImDefaultSettingsChannel('feishu');

    expect(readImDefaultSettingsState('feishu').isCustomized).toBe(false);
    expect(readImDefaultSettings('feishu')).toEqual(IM_DEFAULT_SETTINGS);
    expect(readImDefaultSettings('discord').agents['claude-code'].model).toBe('claude-sonnet-4-8');
  });

  it('resets global defaults without deleting channel overrides', () => {
    writeImDefaultSettingsPatch({ agentKind: 'codex' });
    writeImDefaultSettingsPatch({ permissionMode: 'bypassPermissions' }, 'feishu');
    writeImDefaultSettingsPatch({ agentKind: 'codex' }, 'slack');

    resetImDefaultSettingsGlobal();

    expect(readImDefaultSettingsState().isCustomized).toBe(false);
    expect(readImDefaultSettings()).toEqual(IM_DEFAULT_SETTINGS);
    expect(readImDefaultSettings('feishu').permissionMode).toBe('bypassPermissions');
    expect(readImDefaultSettings('slack').agentKind).toBe('codex');

    const persisted = JSON.parse(fs.readFileSync(settingsFile(), 'utf-8'));
    expect(persisted.global).toBeUndefined();
    expect(persisted.channels.feishu.permissionMode).toBe('bypassPermissions');
    expect(persisted.channels.slack.agentKind).toBe('codex');
  });

  it('group permission mode: auto default, per-channel override, reset clears it', () => {
    expect(readImDefaultSettings('feishu').groupPermissionMode).toBe('auto');
    writeImDefaultSettingsPatch({ groupPermissionMode: 'bypassPermissions' }, 'feishu');
    expect(readImDefaultSettings('feishu').groupPermissionMode).toBe('bypassPermissions');
    // 其它渠道不受影响, 跟随系统默认。
    expect(readImDefaultSettings('discord').groupPermissionMode).toBe('auto');
    expect(readImDefaultSettingsState('feishu').customizedKeys).toContain(
      'groupPermissionMode',
    );

    resetImDefaultSettingsChannel('feishu');
    expect(readImDefaultSettings('feishu').groupPermissionMode).toBe('auto');
    expect(readImDefaultSettingsState('feishu').isCustomized).toBe(false);

    // override 清空后文件整体删除(createOverrideSettingsFile 清理语义)。
    const persisted = fs.existsSync(settingsFile())
      ? JSON.parse(fs.readFileSync(settingsFile(), 'utf-8'))
      : {};
    expect(persisted.channels).toBeUndefined();
  });

  it('falls back group permission to auto for persisted documents without the field', () => {
    const without = {
      agentKind: IM_DEFAULT_SETTINGS.agentKind,
      permissionMode: 'auto' as const,
      agents: IM_DEFAULT_SETTINGS.agents,
    };
    const migrated = __testing.normalizeDocument({
      schemaVersion: 3,
      global: without,
      channels: { feishu: without },
    });
    expect(migrated.global.groupPermissionMode).toBe('auto');
    expect(migrated.channels.feishu.groupPermissionMode).toBe('auto');
  });

  /**
   * 存量兼容: 该设置项最初叫「群聊 /ctr 新建任务权限档」, 键名 groupCtrPermissionMode。
   * 作用域扩到「群里新建的所有会话」后键名改了, 已经存过旧键的用户升级后什么都不做,
   * 原来选的档位必须照旧生效(漏这条 = 用户的完全访问被静默改回自动审批)。
   */
  it('keeps a legacy groupCtrPermissionMode value after the key rename', () => {
    const legacy = {
      agentKind: IM_DEFAULT_SETTINGS.agentKind,
      permissionMode: 'auto' as const,
      groupCtrPermissionMode: 'bypassPermissions' as const,
      agents: IM_DEFAULT_SETTINGS.agents,
    };
    const migrated = __testing.normalizeDocument({
      schemaVersion: 3,
      global: legacy,
      channels: { feishu: legacy },
    });
    expect(migrated.global.groupPermissionMode).toBe('bypassPermissions');
    expect(migrated.channels.feishu.groupPermissionMode).toBe('bypassPermissions');

    // 新键同时在场时新键胜出(写侧只写新键, 旧键只是历史残留)。
    const both = __testing.normalize({
      ...legacy,
      groupPermissionMode: 'auto' as const,
    });
    expect(both.groupPermissionMode).toBe('auto');
  });

  it('writes only the new group permission key (legacy key not resurrected)', () => {
    writeImDefaultSettingsPatch({ groupPermissionMode: 'bypassPermissions' }, 'feishu');
    const persisted = JSON.parse(fs.readFileSync(settingsFile(), 'utf-8'));
    expect(persisted.channels.feishu.groupPermissionMode).toBe('bypassPermissions');
    expect(persisted.channels.feishu.groupCtrPermissionMode).toBeUndefined();
  });

  // 回归：IM 默认设置持久化/清除插件引擎(acp)且不破坏旧版文件无 acp 键时的默认结构。
  // 最小失败输入与 tier：unit，写入 acp 路由后读取、清空回自动选择、或落盘孤立 agentKind='acp'。
  it('persists, clears, and safely normalizes plugin engine (acp) defaults', () => {
    const acpRoute = {
      providerId: 'acp-plugin:_ns__local__agy-acp:agy',
      model: 'gemini-4-neon',
      effort: 'high' as const,
      agentDeviceId: 'mini',
    };
    writeImDefaultSettingsPatch({ agentKind: 'acp', agents: { acp: acpRoute } }, 'feishu');
    const saved = readImDefaultSettings('feishu');
    expect(saved.agentKind).toBe('acp');
    expect(saved.agents.acp).toEqual(acpRoute);

    // 清空回内置自动选择后，agents.acp 应被移除而不是残留空对象。
    writeImDefaultSettingsPatch(
      { agentKind: 'claude-code', agents: { acp: { providerId: null, model: '', effort: '' } } },
      'feishu',
    );
    expect(readImDefaultSettings('feishu').agents.acp).toBeUndefined();

    // 若磁盘只写了 agentKind='acp' 但缺少有效 agents.acp，回落到出厂默认内置引擎。
    const orphan = __testing.normalize({ agentKind: 'acp', agents: IM_DEFAULT_SETTINGS.agents });
    expect(orphan.agentKind).toBe(IM_DEFAULT_SETTINGS.agentKind);
  });

  it('preserves modelGroup on effort-only patches and clears it when concrete route identity changes', () => {
    writeImDefaultSettingsPatch({
      agentKind: 'codex',
      modelGroup: 'coding',
      agents: { codex: { providerId: 'openai', model: 'gpt-5', effort: 'high' } },
    }, 'feishu');
    expect(readImDefaultSettings('feishu').modelGroup).toBe('coding');

    // Effort-only update on the same concrete route keeps modelGroup attached.
    writeImDefaultSettingsPatch({
      agents: { codex: { providerId: 'openai', model: 'gpt-5', effort: 'xhigh' } },
    }, 'feishu');
    expect(readImDefaultSettings('feishu')).toMatchObject({
      modelGroup: 'coding',
      agents: { codex: { providerId: 'openai', model: 'gpt-5', effort: 'xhigh' } },
    });

    // Changing concrete model clears modelGroup.
    writeImDefaultSettingsPatch({
      agents: { codex: { providerId: 'openai', model: 'gpt-5-mini', effort: 'xhigh' } },
    }, 'feishu');
    expect(readImDefaultSettings('feishu').modelGroup).toBeUndefined();
  });

  // 回归(2026-11-29)：IM 默认选的智能路由此刻预览到插件引擎(acp)时，落盘重读不能丢掉 modelGroup。tier: unit。
  it('preserves modelGroup when IM default settings preview resolves to a plugin engine (acp)', () => {
    writeImDefaultSettingsPatch({
      agentKind: 'acp',
      modelGroup: 'dashen',
      agents: {
        acp: {
          providerId: 'acp-plugin:antigravity:agy',
          model: 'gemini-4-neon',
          effort: 'high',
          agentDeviceId: null,
        },
      },
    }, 'feishu');
    expect(readImDefaultSettings('feishu')).toMatchObject({
      agentKind: 'acp',
      modelGroup: 'dashen',
      agents: {
        acp: {
          providerId: 'acp-plugin:antigravity:agy',
          model: 'gemini-4-neon',
          effort: 'high',
        },
      },
    });
  });
});
