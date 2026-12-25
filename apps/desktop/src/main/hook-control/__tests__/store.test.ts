import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  HOOK_FEATURE_FEISHU_GROUP_SETTINGS,
  HOOK_FEATURE_MULTI_TEAM,
  HOOK_FEATURE_PROVIDER_BIND,
  HOOK_FEATURE_PROVIDER_FEISHU,
  HOOK_FEATURE_PROVIDER_PREFS,
  HOOK_FEATURE_PROVIDER_TELEGRAM,
  HOOK_FEATURE_SESSION_PICKER,
  type HookMessage,
} from '@cindy/slack-hook-protocol';
import { DEFAULT_FEISHU_GROUP_SETTINGS } from '../../../shared/feishuGroupSettings';
import type { SlackHookView } from '../../../shared/hookControlIpc';
import {
  listOfficialFeishuGroups,
  setOfficialFeishuGroupSettings,
  setOfficialProviderDefaultWorkspace,
  setOfficialProviderEnabled,
  type OfficialSettingsManager,
} from '../officialSettingsCore';
import { createHookControlManager } from '../manager';
import { createProjectWorkspaceSync } from '../projectWorkspaceSync';
import type { HookDispatcher } from '../dispatcher';
import type { HookTransportOpts } from '../transport';
import { HOOK_CHAT_WORKSPACE_ALIAS } from '../../../shared/hookControlIpc';
import { createSlackHookStore, HookConnectionValidationError, validateWorkspaces } from '../store';

const noopLog = { info: () => {}, warn: () => {} };
const TEST_DEFAULT_URL = 'wss://hook-default.example.invalid';

let dir: string;
const filePath = (): string => path.join(dir, 'slack-hook.json');
const legacyPath = (): string => path.join(dir, 'hook-connections.json');

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-hook-store-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

function makeStore(
  cleanup?: (ids: string[]) => void,
  getAccountFingerprint: () => string | null = () => 'account-test',
) {
  return createSlackHookStore({
    filePath: filePath(),
    legacyFilePath: legacyPath(),
    cleanupLegacySecrets: cleanup,
    defaultUrl: () => TEST_DEFAULT_URL,
    getAccountFingerprint,
    log: noopLog,
  });
}

describe('默认态与持久化', () => {
  it('commits Host preferences together and preserves binding state, other accounts and future metadata', () => {
    const store = makeStore();
    store.setWorkspaces({ project: path.join(dir, 'project') });
    store.setEnabled(true);
    const before = JSON.parse(fs.readFileSync(filePath(), 'utf8'));
    before.future = true;
    before.accounts['account-test'].slack.future = 'preserve';
    before.accounts['another-account'] = { future: 'untouched' };
    fs.writeFileSync(filePath(), JSON.stringify(before));
    const committed = store.commitPreferences!({ lifecycleAnnouncementOverride: true, telegramDefaultWorkspace: 'project' });
    expect(committed).toMatchObject({ enabled: true, lifecycleAnnouncementOverride: true, telegramDefaultWorkspace: 'project' });
    const after = JSON.parse(fs.readFileSync(filePath(), 'utf8'));
    expect(after.future).toBe(true);
    expect(after.accounts['another-account']).toEqual(before.accounts['another-account']);
    expect(after.accounts['account-test'].slack).toMatchObject({ enabled: true, future: 'preserve' });
    const bytes = fs.readFileSync(filePath(), 'utf8');
    expect(() => store.commitPreferences!({ lifecycleAnnouncementOverride: false, xDefaultWorkspace: 'unknown' })).toThrow();
    expect(fs.readFileSync(filePath(), 'utf8')).toBe(bytes);
    expect(store.commitPreferences!({ lifecycleAnnouncementOverride: null, telegramDefaultWorkspace: null })).toMatchObject({ lifecycleAnnouncementOverride: null, telegramDefaultWorkspace: null, enabled: true });
  });
  it('无文件: 关闭 + 空目录清单 + 内置默认地址 + 空绑定缓存', () => {
    const store = makeStore();
    expect(store.get()).toEqual({
      enabled: false,
      telegramEnabled: false,
      xEnabled: false,
      feishuEnabled: false,
      discordEnabled: false,
      wecomEnabled: false,
      dingtalkEnabled: false,
      xCompanionBotId: null,
      companionBotIds: { slack: null, telegram: null, feishu: null, discord: null, x: null, wecom: null, dingtalk: null },
      urlOverride: null,
      workspaces: {},
      retiredWorkspaces: {},
      projectCatalogMigrated: false,
      bindingsCache: [],
      lifecycleAnnouncementOverride: null,
      telegramBindingCache: null,
      xBindingCache: null,
      feishuBindingCache: null,
      discordBindingCache: null,
      wecomBindingCache: null,
      dingtalkBindingCache: null,
      xDefaultWorkspace: null,
      telegramDefaultWorkspace: null,
      feishuDefaultWorkspace: null,
      discordDefaultWorkspace: null,
      wecomDefaultWorkspace: null,
      dingtalkDefaultWorkspace: null,
    });
    expect(store.effectiveUrl()).toBe(TEST_DEFAULT_URL);
  });

  it('persists Feishu group preferences per account, app and group without altering legacy defaults', () => {
    let account = 'account-test';
    const store = makeStore(undefined, () => account);
    expect(store.get().feishuGroupSettings).toBeUndefined();
    const appA = 'cli_a000000000000001';
    const appB = 'cli_a000000000000002';
    const a = { requireMention: true, alwaysUseThread: false, overrides: { oc_group: 'thread' as const } };
    const b = { requireMention: false, alwaysUseThread: true, overrides: { oc_group: 'origin' as const } };
    store.setFeishuGroupSettings!(appA, a);
    store.setFeishuGroupSettings!(appB, b);
    expect(makeStore().get().feishuGroupSettings).toEqual({ [appA]: a, [appB]: b });
    account = 'account-other';
    expect(store.get().feishuGroupSettings).toBeUndefined();
    account = 'account-test';
    expect(store.get().feishuGroupSettings).toEqual({ [appA]: a, [appB]: b });
  });

  it('setEnabled / setWorkspaces 落盘, 重建实例仍在', () => {
    const abs = path.join(dir, 'repo');
    makeStore().setEnabled(true);
    makeStore().setWorkspaces({ xdmaker: abs });
    const reread = makeStore().get();
    expect(reread.enabled).toBe(true);
    expect(reread.workspaces).toEqual({ xdmaker: abs });
  });

  it('remembers mentioned ordinary groups on this account and removes groups converted to topics', () => {
    let account = 'account-test';
    const app = 'cli_a000000000000001';
    const openId = 'ou_alice';
    const key = app + ':' + openId;
    const store = makeStore(undefined, () => account);
    const group = { chatId: 'oc_team', mentioned: true, repliedToBot: false, inThread: false, chatMode: 'group' as const };
    store.observeFeishuGroup!(app, openId, { ...group, mentioned: false }, 'Team');
    store.observeFeishuGroup!(app, openId, { ...group, chatMode: 'topic' }, 'Topic');
    expect(store.get().feishuMentionedGroups).toBeUndefined();
    store.observeFeishuGroup!(app, openId, group, 'Team');
    store.observeFeishuGroup!(app, 'ou_bob', group, 'Bob’s team');
    expect(makeStore().get().feishuMentionedGroups?.[key]).toEqual([{ chatId: 'oc_team', name: 'Team' }]);
    account = 'other';
    expect(store.get().feishuMentionedGroups).toBeUndefined();
    account = 'account-test';
    store.observeFeishuGroup!(app, openId, { ...group, chatMode: 'topic', mentioned: false }, 'Team');
    expect(store.get().feishuMentionedGroups?.[key]).toEqual([]);
    expect(store.get().feishuMentionedGroups?.[app + ':ou_bob']).toEqual([{ chatId: 'oc_team', name: 'Bob’s team' }]);
  });

  it('prunes confirmed missing groups and their overrides while preserving other bots and uncertain groups', async () => {
    const appId = 'cli_a000000000000001';
    const otherApp = 'cli_a000000000000002';
    const principalId = 'ou_alice';
    const store = makeStore();
    const context = { mentioned: true, repliedToBot: false, inThread: false, chatMode: 'group' as const };
    store.observeFeishuGroup!(appId, principalId, { ...context, chatId: 'oc_gone' }, 'Old group');
    store.observeFeishuGroup!(appId, principalId, { ...context, chatId: 'oc_kept' }, 'Current group');
    const settings = { ...DEFAULT_FEISHU_GROUP_SETTINGS, overrides: { oc_gone: 'thread' as const, oc_kept: 'origin' as const } };
    store.setFeishuGroupSettings!(appId, settings);
    store.setFeishuGroupSettings!(otherApp, settings);
    const validateFeishuGroups = vi.fn(async () => ['oc_gone']);
    const syncFeishuGroupSettings = vi.fn(async () => ({ ok: true as const, result: {} }));
    const manager = {
      snapshot: () => ({ feishu: {
        feishuGroupSettingsAvailable: true,
        binding: { bindingId: 'binding', state: 'confirmed', scopeId: appId, principalId },
        feishuGroupSettings: store.get().feishuGroupSettings,
      } } as SlackHookView),
      validateFeishuGroups, syncFeishuGroupSettings,
    } as unknown as OfficialSettingsManager;

    const result = await listOfficialFeishuGroups(store, manager, { appId }, () => {});
    expect(validateFeishuGroups).toHaveBeenCalledWith(appId, principalId, ['oc_kept', 'oc_gone']);
    expect(result.groups).toEqual([{ chatId: 'oc_kept', name: 'Current group' }]);
    expect(result.hook?.feishu.feishuGroupSettings?.[appId]?.overrides).toEqual({ oc_kept: 'origin' });
    expect(makeStore().get().feishuGroupSettings?.[otherApp]).toEqual(settings);
    expect(syncFeishuGroupSettings).toHaveBeenCalledOnce();

    validateFeishuGroups.mockRejectedValueOnce(new Error('timeout'));
    await expect(listOfficialFeishuGroups(store, manager, { appId }, () => {})).resolves.toEqual({ groups: result.groups });
    expect(syncFeishuGroupSettings).toHaveBeenCalledOnce();
  });

  it('aggregates and validates groups across every confirmed binding for the same store app', async () => {
    const appId = 'cli_a000000000000001';
    const store = makeStore();
    const context = { mentioned: true, repliedToBot: false, inThread: false, chatMode: 'group' as const };
    store.observeFeishuGroup!(appId, 'ou_alice', { ...context, chatId: 'oc_shared' }, 'Shared');
    store.observeFeishuGroup!(appId, 'ou_alice', { ...context, chatId: 'oc_alice_only' }, 'Alice group');
    store.observeFeishuGroup!(appId, 'ou_bob', { ...context, chatId: 'oc_shared' }, 'Shared');
    store.observeFeishuGroup!(appId, 'ou_bob', { ...context, chatId: 'oc_bob_only' }, 'Bob group');
    store.observeFeishuGroup!(appId, 'ou_bob', { ...context, chatId: 'oc_bob_gone' }, 'Bob gone');
    store.setFeishuGroupSettings!(appId, {
      ...DEFAULT_FEISHU_GROUP_SETTINGS,
      overrides: { oc_shared: 'thread', oc_bob_only: 'origin', oc_bob_gone: 'thread' },
    });
    const validateFeishuGroups = vi.fn(async (_app: string, principalId: string) =>
      principalId === 'ou_alice' ? ['oc_shared'] : ['oc_bob_gone'],
    );
    const syncFeishuGroupSettings = vi.fn(async () => ({ ok: true as const, result: {} }));
    const aliceBinding = { bindingId: 'bind-alice', state: 'confirmed', scopeId: appId, principalId: 'ou_alice' };
    const bobBinding = { bindingId: 'bind-bob', state: 'confirmed', scopeId: appId, principalId: 'ou_bob' };
    const manager = {
      snapshot: () => ({ feishu: {
        feishuGroupSettingsAvailable: true,
        binding: aliceBinding,
        bindings: [aliceBinding, bobBinding],
        feishuGroupSettings: store.get().feishuGroupSettings,
      } } as SlackHookView),
      validateFeishuGroups, syncFeishuGroupSettings,
    } as unknown as OfficialSettingsManager;

    const result = await listOfficialFeishuGroups(store, manager, { appId }, () => {});
    expect(validateFeishuGroups).toHaveBeenCalledWith(appId, 'ou_alice', ['oc_alice_only', 'oc_shared']);
    expect(validateFeishuGroups).toHaveBeenCalledWith(appId, 'ou_bob', ['oc_bob_gone', 'oc_bob_only', 'oc_shared']);
    expect(result.groups).toEqual([
      { chatId: 'oc_alice_only', name: 'Alice group' },
      { chatId: 'oc_bob_only', name: 'Bob group' },
      { chatId: 'oc_shared', name: 'Shared' },
    ]);
    expect(result.hook?.feishu.feishuGroupSettings?.[appId]?.overrides).toEqual({
      oc_shared: 'thread',
      oc_bob_only: 'origin',
    });
    expect(syncFeishuGroupSettings).toHaveBeenCalledOnce();
  });

  it('rolls back the persisted settings when syncing to the server fails', async () => {
    const appId = 'cli_a000000000000001';
    const store = makeStore();
    const synced = vi.fn(() => store.get().feishuGroupSettings?.[appId]);
    const manager = {
      snapshot: () => ({ feishu: {
        feishuGroupSettingsAvailable: true, binding: { state: 'confirmed', scopeId: appId },
      } } as SlackHookView),
      syncFeishuGroupSettings: async () => {
        synced();
        return { ok: false, error: { code: 'DELIVERY_UNKNOWN', message: 'offline' } };
      },
    } as unknown as OfficialSettingsManager;

    await expect(setOfficialFeishuGroupSettings(store, manager, {
      appId, settings: { ...DEFAULT_FEISHU_GROUP_SETTINGS, requireMention: true },
    }, () => {})).rejects.toThrow('offline');
    expect(makeStore().get().feishuGroupSettings?.[appId]).toEqual(DEFAULT_FEISHU_GROUP_SETTINGS);
    expect(synced.mock.results.map(result => result.value?.requireMention)).toEqual([true, false]);
  });

  it('urlOverride(手工写入配置文件的隐藏覆写位)生效; 非法值忽略', () => {
    fs.writeFileSync(
      filePath(),
      JSON.stringify({ enabled: true, urlOverride: 'ws://127.0.0.1:8790', workspaces: {} }),
    );
    expect(makeStore().effectiveUrl()).toBe('ws://127.0.0.1:8790');
    fs.writeFileSync(
      filePath(),
      JSON.stringify({ enabled: true, urlOverride: 'http://not-ws', workspaces: {} }),
    );
    expect(makeStore().effectiveUrl()).toBe(TEST_DEFAULT_URL);
  });
});

describe('workspaces 校验', () => {
  it('非法名称 / 相对路径拒绝; 侧栏项目名(含中文、空格)可以用', () => {
    for (const name of ['/etc/passwd', 'C:\\repo', 'a\nb', ' 前导空格', 'x'.repeat(33)]) {
      expect(() => validateWorkspaces({ [name]: path.join(dir, 'x') })).toThrow(
        HookConnectionValidationError,
      );
    }
    const abs = path.join(dir, 'x');
    expect(validateWorkspaces({ '周报 整理': abs })).toEqual({ '周报 整理': abs });
    expect(() => validateWorkspaces({ ok: 'relative/path' })).toThrow(
      HookConnectionValidationError,
    );
    expect(() => validateWorkspaces({ constructor: path.join(dir, 'x') })).toThrow(
      HookConnectionValidationError,
    );
  });

  it('路径 trim 后保留', () => {
    const abs = path.join(dir, 'repo');
    expect(validateWorkspaces({ ok: `  ${abs}  ` })).toEqual({ ok: abs });
  });

  it('保留别名 chat(内置对话伪目录)不许用作真实目录别名', () => {
    expect(() => validateWorkspaces({ chat: path.join(dir, 'x') })).toThrow(
      HookConnectionValidationError,
    );
  });

  it('读损坏配置时过滤非法别名与非绝对路径，不让它们进入派发白名单', () => {
    const abs = path.join(dir, 'repo');
    fs.writeFileSync(
      filePath(),
      JSON.stringify({
        version: 2,
        urlOverride: null,
        workspaces: {
          valid: `  ${abs}  `,
          chat: abs,
          constructor: abs,
          relative: 'repos/relative',
        },
        accounts: {},
      }),
    );

    expect(makeStore().get().workspaces).toEqual({ valid: abs });
  });
});

describe('旧多连接文件迁移', () => {
  it('取最早创建的启用条目, 旧文件删除, 旧 secret 清理钩子拿到全部 id', () => {
    const abs = path.join(dir, 'repo');
    fs.writeFileSync(
      legacyPath(),
      JSON.stringify([
        {
          id: 'b',
          name: 'later',
          url: 'wss://x',
          enabled: true,
          workspaces: { blog: abs },
          createdAt: 200,
        },
        {
          id: 'a',
          name: 'earlier',
          url: 'wss://y',
          enabled: true,
          workspaces: { xdmaker: abs },
          createdAt: 100,
        },
        { id: 'c', name: 'off', url: 'wss://z', enabled: false, workspaces: {}, createdAt: 50 },
      ]),
    );
    const cleaned: string[][] = [];
    const store = makeStore((ids) => cleaned.push(ids));
    const state = store.get();
    expect(state.enabled).toBe(true);
    expect(state.workspaces).toEqual({ xdmaker: abs });
    expect(state.urlOverride).toBeNull();
    expect(fs.existsSync(legacyPath())).toBe(false);
    expect(cleaned.flat().sort()).toEqual(['a', 'b', 'c']);
    expect(makeStore().get().workspaces).toEqual({ xdmaker: abs });
  });

  it('旧文件损坏: 迁移跳过, 回默认态', () => {
    fs.writeFileSync(legacyPath(), 'not-json');
    expect(makeStore().get()).toEqual({
      enabled: false,
      telegramEnabled: false,
      xEnabled: false,
      feishuEnabled: false,
      discordEnabled: false,
      wecomEnabled: false,
      dingtalkEnabled: false,
      xCompanionBotId: null,
      companionBotIds: { slack: null, telegram: null, feishu: null, discord: null, x: null, wecom: null, dingtalk: null },
      urlOverride: null,
      workspaces: {},
      retiredWorkspaces: {},
      projectCatalogMigrated: false,
      bindingsCache: [],
      lifecycleAnnouncementOverride: null,
      telegramBindingCache: null,
      xBindingCache: null,
      feishuBindingCache: null,
      discordBindingCache: null,
      wecomBindingCache: null,
      dingtalkBindingCache: null,
      xDefaultWorkspace: null,
      telegramDefaultWorkspace: null,
      feishuDefaultWorkspace: null,
      discordDefaultWorkspace: null,
      wecomDefaultWorkspace: null,
      dingtalkDefaultWorkspace: null,
    });
  });
});

describe('Slack 上下线通知偏好', () => {
  it('默认跟随产品值，用户切换后按账号持久化显式覆写', () => {
    expect(makeStore().get().lifecycleAnnouncementOverride).toBeNull();

    makeStore().setLifecycleAnnouncementOverride(true);
    expect(makeStore().get().lifecycleAnnouncementOverride).toBe(true);

    makeStore().setLifecycleAnnouncementOverride(false);
    expect(makeStore().get().lifecycleAnnouncementOverride).toBe(false);
  });
});

describe('(multi-team)bindingsCache 持久化', () => {
  const T1 = { teamId: 'T1', teamName: 'acme', slackUserId: 'U1', slackUserName: 'devuser' };
  const T2 = { teamId: 'T2', teamName: null, slackUserId: 'U2', slackUserName: null };

  it('setBindingsCache 落盘, 重建实例仍在; 覆写为空即清空', () => {
    makeStore().setBindingsCache([T1, T2]);
    expect(makeStore().get().bindingsCache).toEqual([T1, T2]);
    makeStore().setBindingsCache([]);
    expect(makeStore().get().bindingsCache).toEqual([]);
  });

  it('读回时坏条目静默丢弃(缺 teamId/slackUserId、非对象), teamName 非字符串归 null', () => {
    fs.writeFileSync(
      filePath(),
      JSON.stringify({
        enabled: false,
        urlOverride: null,
        workspaces: {},
        bindingsCache: [
          T1,
          { teamId: '', slackUserId: 'U9' },
          { teamId: 'T3' },
          'not-an-object',
          { teamId: 'T4', teamName: 42, slackUserId: 'U4', slackUserName: 7 },
        ],
      }),
    );
    expect(makeStore().get().bindingsCache).toEqual([
      T1,
      { teamId: 'T4', teamName: null, slackUserId: 'U4', slackUserName: null },
    ]);
  });

  it('bindingsCache 字段非数组: 回空数组不炸', () => {
    fs.writeFileSync(
      filePath(),
      JSON.stringify({ enabled: true, urlOverride: null, workspaces: {}, bindingsCache: 'junk' }),
    );
    const state = makeStore().get();
    expect(state.enabled).toBe(true);
    expect(state.bindingsCache).toEqual([]);
  });
});

describe('provider 与 Cindy 账号隔离', () => {
  const telegramBinding = {
    bindingId: 'bind-1',
    principalId: 'tg-user-1',
    principalName: 'Chris',
    scopeId: 'bot-1',
    scopeName: 'CindyBot',
  };

  it('Slack/Telegram/飞书开关独立，目录映射设备共享，绑定缓存按账号分区', () => {
    let fingerprint = 'account-one';
    const store = makeStore(undefined, () => fingerprint);
    const abs = path.join(dir, 'repo');
    const feishuBinding = { ...telegramBinding, principalId: 'ou_user', scopeId: 'cli_app' };

    store.setEnabled(true);
    store.setProviderEnabled('telegram', true);
    store.setProviderBindingCache('telegram', telegramBinding);
    store.setProviderEnabled('feishu', true);
    store.setProviderBindingCache('feishu', feishuBinding);
    store.setWorkspaces({ cindy: abs });

    expect(store.anyProviderEnabled()).toBe(true);
    expect(store.get()).toMatchObject({
      enabled: true,
      telegramEnabled: true,
      feishuEnabled: true,
      workspaces: { cindy: abs },
      telegramBindingCache: telegramBinding,
      feishuBindingCache: feishuBinding,
    });

    fingerprint = 'account-two';
    expect(store.get()).toMatchObject({
      enabled: false,
      telegramEnabled: false,
      feishuEnabled: false,
      workspaces: { cindy: abs },
      bindingsCache: [],
      telegramBindingCache: null,
      feishuBindingCache: null,
    });
    store.setProviderEnabled('feishu', true);
    expect(store.anyProviderEnabled()).toBe(true);
    store.setProviderEnabled('feishu', false);

    store.setProviderEnabled('telegram', true);
    fingerprint = 'account-one';
    expect(store.get().enabled).toBe(true);
    expect(store.get().telegramBindingCache).toEqual(telegramBinding);
  });

  it('登出期不把 provider 状态写入无账号的共享分区', () => {
    let fingerprint: string | null = null;
    const store = makeStore(undefined, () => fingerprint);
    store.setProviderEnabled('telegram', true);
    expect(store.get().telegramEnabled).toBe(false);

    fingerprint = 'account-after-login';
    expect(store.get().telegramEnabled).toBe(false);
  });

  it('拒绝会命中 Object 原型的伪账号指纹，不把状态写进错误分区', () => {
    const store = makeStore(undefined, () => 'constructor');

    expect(store.setProviderEnabled('telegram', true).telegramEnabled).toBe(false);
    expect(store.get().telegramEnabled).toBe(false);
    expect(fs.existsSync(filePath())).toBe(false);
  });

  it('读取账号分区时忽略 Object 原型键并保留合法账号', () => {
    fs.writeFileSync(
      filePath(),
      JSON.stringify({
        version: 2,
        urlOverride: null,
        workspaces: {},
        accounts: {
          ['__proto__']: {
            slack: { enabled: true, bindingsCache: [] },
            telegram: { enabled: true, bindingCache: telegramBinding },
          },
          'account-safe': {
            slack: { enabled: false, bindingsCache: [] },
            telegram: { enabled: true, bindingCache: telegramBinding },
          },
        },
      }),
    );

    expect(makeStore(undefined, () => 'account-safe').get()).toMatchObject({
      enabled: false,
      telegramEnabled: true,
      telegramBindingCache: telegramBinding,
    });
    expect(makeStore(undefined, () => '__proto__').get()).toMatchObject({
      enabled: false,
      telegramEnabled: false,
      telegramBindingCache: null,
    });
  });

  describe('默认工作目录(Telegram / X)', () => {
    it('设置后可读回;「对话」与 null 归一成同一种表示', () => {
      const store = makeStore();
      store.setWorkspaces({ cindy: '/Users/dash/Code/cindy' });

      expect(store.setProviderDefaultWorkspace('x', 'cindy').xDefaultWorkspace).toBe('cindy');
      expect(store.get().xDefaultWorkspace).toBe('cindy');
      expect(
        store.setProviderDefaultWorkspace('x', HOOK_CHAT_WORKSPACE_ALIAS).xDefaultWorkspace,
      ).toBeNull();
      expect(store.setProviderDefaultWorkspace('x', 'cindy').xDefaultWorkspace).toBe('cindy');
      expect(store.setProviderDefaultWorkspace('x', null).xDefaultWorkspace).toBeNull();
    });

    it('按项目列表落清单: 改名的默认项目跟着改名, 移除的清掉, 旧名称与迁移标记落盘', () => {
      const store = makeStore();
      store.setWorkspaces({ xdmaker: '/code/cindy', docs: '/code/docs' });
      store.setProviderDefaultWorkspace('feishu', 'xdmaker');

      const next = store.applyProjectWorkspaces({
        workspaces: { 主仓库: '/code/cindy' },
        retired: { xdmaker: '/code/cindy' },
        renames: [{ from: 'xdmaker', to: '主仓库' }],
      });
      expect(next.workspaces).toEqual({ 主仓库: '/code/cindy' });
      expect(next.feishuDefaultWorkspace).toBe('主仓库');
      expect(next.xDefaultWorkspace).toBe('主仓库');
      store.markProjectCatalogMigrated();

      expect(makeStore().get()).toMatchObject({
        workspaces: { 主仓库: '/code/cindy' },
        retiredWorkspaces: { xdmaker: '/code/cindy' },
        projectCatalogMigrated: true,
        feishuDefaultWorkspace: '主仓库',
      });
    });

    it('默认项目所有官方机器人共用一个: 任一入口写入或清空, 各处一起变', () => {
      const store = makeStore();
      store.setWorkspaces({ cindy: '/code/cindy', other: '/tmp/other' });

      store.setProviderDefaultWorkspace('telegram', 'cindy');
      expect(store.get()).toMatchObject({
        telegramDefaultWorkspace: 'cindy', xDefaultWorkspace: 'cindy', feishuDefaultWorkspace: 'cindy',
        discordDefaultWorkspace: 'cindy', wecomDefaultWorkspace: 'cindy', dingtalkDefaultWorkspace: 'cindy',
      });
      store.setProviderDefaultWorkspace('x', 'other');
      expect(store.get()).toMatchObject({
        telegramDefaultWorkspace: 'other', xDefaultWorkspace: 'other', feishuDefaultWorkspace: 'other',
        discordDefaultWorkspace: 'other', wecomDefaultWorkspace: 'other', dingtalkDefaultWorkspace: 'other',
      });
      store.setProviderDefaultWorkspace('feishu', null);
      expect(store.get()).toMatchObject({
        telegramDefaultWorkspace: null, xDefaultWorkspace: null, feishuDefaultWorkspace: null,
        discordDefaultWorkspace: null, wecomDefaultWorkspace: null, dingtalkDefaultWorkspace: null,
      });
    });

    it('升级前各存各的默认项目: 读出来按 飞书 -> Telegram -> X 取第一个可选的', () => {
      const store = makeStore();
      store.setWorkspaces({ cindy: '/code/cindy', other: '/tmp/other' });
      store.setProviderDefaultWorkspace('x', 'cindy');
      const raw = JSON.parse(fs.readFileSync(filePath(), 'utf-8')) as {
        accounts: Record<string, Record<'telegram' | 'x' | 'feishu', Record<string, unknown>>>;
      };
      const account = raw.accounts['account-test'];
      account.feishu.defaultWorkspace = null;
      delete account.telegram.defaultWorkspace;
      account.x.defaultWorkspace = 'cindy';
      fs.writeFileSync(filePath(), JSON.stringify(raw), 'utf-8');
      expect(makeStore().get()).toMatchObject({
        telegramDefaultWorkspace: 'cindy', xDefaultWorkspace: 'cindy', feishuDefaultWorkspace: 'cindy',
      });

      account.telegram.defaultWorkspace = 'other';
      fs.writeFileSync(filePath(), JSON.stringify(raw), 'utf-8');
      expect(makeStore().get()).toMatchObject({
        telegramDefaultWorkspace: 'other', xDefaultWorkspace: 'other', feishuDefaultWorkspace: 'other',
      });
    });

    it('目录被删掉后每个 provider 的默认值都归零(存档层面也删掉)', () => {
      const store = makeStore();
      store.setWorkspaces({ cindy: '/Users/dash/Code/cindy', other: '/tmp/other' });
      store.setProviderDefaultWorkspace('telegram', 'cindy');
      store.setProviderDefaultWorkspace('x', 'cindy');
      store.setProviderDefaultWorkspace('feishu', 'cindy');
      expect(store.get().feishuDefaultWorkspace).toBe('cindy');

      store.setWorkspaces({ other: '/tmp/other' });
      expect(store.get().telegramDefaultWorkspace).toBeNull();
      expect(store.get().xDefaultWorkspace).toBeNull();
      expect(store.get().feishuDefaultWorkspace).toBeNull();

      const raw = JSON.parse(fs.readFileSync(filePath(), 'utf-8')) as {
        accounts: Record<
          string,
          {
            telegram: { defaultWorkspace: string | null };
            x: { defaultWorkspace: string | null };
            feishu: { defaultWorkspace: string | null };
          }
        >;
      };
      expect(raw.accounts['account-test'].telegram.defaultWorkspace).toBeNull();
      expect(raw.accounts['account-test'].x.defaultWorkspace).toBeNull();
      expect(raw.accounts['account-test'].feishu.defaultWorkspace).toBeNull();
    });

    it('未配置的别名写入即拒(非法值会在下次握手时被协议拒收, 那时离操作已经很远)', () => {
      const store = makeStore();
      store.setWorkspaces({ cindy: '/Users/dash/Code/cindy' });
      expect(() => store.setProviderDefaultWorkspace('x', 'nope')).toThrow(HookConnectionValidationError);
      expect(store.get().xDefaultWorkspace).toBeNull();
    });

    it('目录被删掉后默认值自动归零, 不会把清单外的别名发进 hello', () => {
      const store = makeStore();
      store.setWorkspaces({ cindy: '/Users/dash/Code/cindy', other: '/tmp/other' });
      store.setProviderDefaultWorkspace('x', 'cindy');
      expect(store.get().xDefaultWorkspace).toBe('cindy');

      store.setWorkspaces({ other: '/tmp/other' });
      expect(store.get().xDefaultWorkspace).toBeNull();
    });

    it('删掉的别名重新出现(指向另一个目录)时默认值不复活 —— 存档里已经删了, 不只是被遮住', () => {
      const store = makeStore();
      store.setWorkspaces({ cindy: '/Users/dash/Code/cindy', other: '/tmp/other' });
      store.setProviderDefaultWorkspace('x', 'cindy');
      store.setWorkspaces({ other: '/tmp/other' });

      store.setWorkspaces({ cindy: '/tmp/somewhere-else', other: '/tmp/other' });
      expect(store.get().xDefaultWorkspace).toBeNull();

      const raw = JSON.parse(fs.readFileSync(filePath(), 'utf-8')) as {
        accounts: Record<string, { x: { defaultWorkspace: string | null } }>;
      };
      expect(raw.accounts['account-test'].x.defaultWorkspace).toBeNull();
    });
  });
});

it('persists X companion assignment only for the current account', () => {
  let owner = 'owner-one';
  const store = makeStore(undefined, () => owner);
  store.setXCompanionBotId('bot-one');
  expect(makeStore(undefined, () => owner).get().xCompanionBotId).toBe('bot-one');
  owner = 'owner-two';
  expect(store.get().xCompanionBotId).toBeNull();
  store.setXCompanionBotId('bot-two');
  owner = 'owner-one';
  expect(store.get().xCompanionBotId).toBe('bot-one');
  store.setXCompanionBotId(null);
  expect(makeStore(undefined, () => owner).get().xCompanionBotId).toBeNull();
});


it('persists store Feishu identities by Cindy account and preserves the legacy first-account cache', () => {
  let account = 'account-a';
  const rows = ['alice', 'bob'].map((id) => ({ bindingId: id, principalId: `ou_${id}`, principalName: id,
    scopeId: 'cli_store', scopeName: id === 'alice' ? null : 'Cindy', tenantKey: `tenant-${id}` }));
  const store = makeStore(undefined, () => account);
  store.setFeishuBindingsCache(rows);
  expect(makeStore(undefined, () => account).get().feishuBindingsCache).toEqual(rows);
  expect(store.get().feishuBindingCache).toEqual(rows[0]);
  account = 'account-b'; expect(store.get().feishuBindingsCache).toBeUndefined();
  account = 'account-a'; expect(store.get().feishuBindingsCache).toEqual(rows);
  store.setFeishuBindingsCache([rows[1]!]);
  expect(store.get().feishuBindingsCache).toEqual([rows[1]]);
});

it.each(['slack', 'telegram', 'feishu', 'discord', 'wecom', 'dingtalk'] as const)(
  'persists the %s companion per account without touching other channels',
  (provider) => {
    let owner = 'owner-one';
    const store = makeStore(undefined, () => owner);
    store.setCompanionBotId(provider, 'bot-one');
    const reloaded = makeStore(undefined, () => owner).get();
    expect(reloaded.companionBotIds?.[provider]).toBe('bot-one');
    expect(reloaded.xCompanionBotId).toBeNull();
    for (const other of ['slack', 'telegram', 'feishu', 'discord', 'wecom', 'dingtalk'] as const) {
      if (other !== provider) expect(reloaded.companionBotIds?.[other]).toBeNull();
    }
    owner = 'owner-two';
    expect(store.get().companionBotIds?.[provider]).toBeNull();
    owner = 'owner-one';
    store.setCompanionBotId(provider, null);
    expect(makeStore(undefined, () => owner).get().companionBotIds?.[provider]).toBeNull();
  },
);

it('persists the official WeCom switch and binding per account without touching Discord', () => {
  let owner = 'owner-one';
  const store = makeStore(undefined, () => owner);
  expect(store.anyProviderEnabled()).toBe(false);
  store.setProviderEnabled('wecom', true);
  const binding = {
    bindingId: 'binding-w',
    principalId: 'member-1',
    principalName: 'Member One',
    scopeId: 'aib-bot-1',
    scopeName: 'Org Bot',
  };
  store.setProviderBindingCache('wecom', binding);
  expect(store.anyProviderEnabled()).toBe(true);
  expect(makeStore(undefined, () => owner).get()).toMatchObject({
    wecomEnabled: true,
    wecomBindingCache: binding,
    discordEnabled: false,
    discordBindingCache: null,
  });
  owner = 'owner-two';
  expect(store.get()).toMatchObject({ wecomEnabled: false, wecomBindingCache: null });
});

it('persists the official DingTalk switch and binding per account without touching WeCom', () => {
  let owner = 'owner-one';
  const store = makeStore(undefined, () => owner);
  expect(store.anyProviderEnabled()).toBe(false);
  store.setProviderEnabled('dingtalk', true);
  const binding = {
    bindingId: 'binding-d',
    principalId: 'staff-1',
    principalName: 'Staff One',
    scopeId: 'official:corp-1',
    scopeName: 'Acme',
  };
  store.setProviderBindingCache('dingtalk', binding);
  expect(store.anyProviderEnabled()).toBe(true);
  expect(makeStore(undefined, () => owner).get()).toMatchObject({
    dingtalkEnabled: true,
    dingtalkBindingCache: binding,
    wecomEnabled: false,
    wecomBindingCache: null,
  });
  owner = 'owner-two';
  expect(store.get()).toMatchObject({ dingtalkEnabled: false, dingtalkBindingCache: null });
});

it('keeps X assignments made through either setter in one place', () => {
  const store = makeStore(undefined, () => 'owner-one');
  store.setCompanionBotId('x', 'bot-x');
  expect(store.get().xCompanionBotId).toBe('bot-x');
  expect(store.get().companionBotIds?.x).toBe('bot-x');
});

describe('读取失败与 JSON 损坏保护', () => {
  function failReadFileOnceOrWhile(target: string, code: string, message: string, active: () => boolean) {
    const orig = fs.readFileSync.bind(fs);
    return vi.spyOn(fs, 'readFileSync').mockImplementation(((p: fs.PathOrFileDescriptor, opts?: unknown) => {
      if (active() && p === target) {
        throw Object.assign(new Error(message), { code });
      }
      return orig(p, opts as never);
    }) as typeof fs.readFileSync);
  }

  it('文件不存在时照旧按空配置读取并允许首次写入', () => {
    const store = makeStore();
    expect(fs.existsSync(filePath())).toBe(false);
    expect(store.get().enabled).toBe(false);

    const repoDir = path.join(dir, 'fresh-repo');
    store.setProviderEnabled('feishu', true);
    store.setWorkspaces({ fresh: repoDir });

    expect(makeStore().get()).toMatchObject({
      feishuEnabled: true,
      workspaces: { fresh: repoDir },
    });
  });

  it('读取出错时拒绝写入且原文件一字节不变，恢复后可正常写入', () => {
    const store = makeStore();
    const repoDir = path.join(dir, 'repo');
    store.setEnabled(true);
    store.setProviderEnabled('feishu', true);
    store.setWorkspaces({ demo: repoDir });

    const target = filePath();
    const beforeBytes = fs.readFileSync(target);
    let failing = true;
    const spy = failReadFileOnceOrWhile(target, 'EMFILE', 'EMFILE: too many open files', () => failing);

    expect(() => store.setProviderEnabled('telegram', true)).toThrow(/EMFILE/);
    expect(() => store.setWorkspaces({ other: path.join(dir, 'other') })).toThrow(/EMFILE/);
    expect(() => store.setProviderDefaultWorkspace('telegram', 'demo')).toThrow(/EMFILE/);
    expect(store.get().enabled).toBe(false);
    spy.mockRestore();

    expect(fs.readFileSync(target).equals(beforeBytes)).toBe(true);

    failing = false;
    const updated = store.setProviderEnabled('telegram', true);
    expect(updated).toMatchObject({
      enabled: true,
      feishuEnabled: true,
      telegramEnabled: true,
      workspaces: { demo: repoDir },
    });
    expect(makeStore().get()).toMatchObject({
      enabled: true,
      feishuEnabled: true,
      telegramEnabled: true,
      workspaces: { demo: repoDir },
    });
  });

  it.each([
    ['语法损坏的 JSON', '{not-json'],
    ['非对象根 JSON', '[]'],
  ])('%s 时拒绝静默覆盖原文件并保持字节不变', (_label, brokenContent) => {
    const target = filePath();
    fs.writeFileSync(target, brokenContent, 'utf-8');
    const beforeBytes = fs.readFileSync(target);
    const store = makeStore();

    expect(store.get().enabled).toBe(false);
    expect(() => store.setProviderEnabled('telegram', true)).toThrow(/corrupt/i);
    expect(fs.readFileSync(target).equals(beforeBytes)).toBe(true);
  });

  it('真实调用入口（setOfficialProviderEnabled / setOfficialProviderDefaultWorkspace）读取出错时失败且不覆盖配置，恢复后生效', () => {
    const store = makeStore();
    const repoDir = path.join(dir, 'repo');
    store.setEnabled(true);
    store.setProviderEnabled('feishu', true);
    store.setWorkspaces({ demo: repoDir });

    const notifyStatus = vi.fn();
    const createTransport = vi.fn(() => ({
      send: vi.fn(() => true),
      dispose: vi.fn(),
    }));
    const manager = createHookControlManager({
      store,
      createTransport,
      getTelegramUrl: () => 'wss://tg.example.invalid',
      resolveTelegramDispatcher: async () => undefined,
      getXUrl: () => '',
      getFeishuUrl: () => 'wss://feishu.example.invalid',
      getDiscordUrl: () => '',
      getAuthToken: async () => null,
      refreshAuthToken: async () => false,
      deviceInfo: () => ({ deviceId: 'dev-1', deviceName: 'Test' }),
      agents: ['claude-code'],
      notifyStatus,
      getAccountFingerprint: () => 'account-test',
      accountInitiallyActive: true,
      log: noopLog,
    });

    try {
      const target = filePath();
      const beforeBytes = fs.readFileSync(target);
      let failing = true;
      const spy = failReadFileOnceOrWhile(target, 'EACCES', 'EACCES: permission denied', () => failing);

      expect(() => setOfficialProviderEnabled(manager, { provider: 'telegram', enabled: true })).toThrow(/EACCES/);
      expect(() => setOfficialProviderDefaultWorkspace(store, manager, { provider: 'telegram', alias: 'demo' })).toThrow(/EACCES/);
      expect(notifyStatus).not.toHaveBeenCalled();
      expect(createTransport).not.toHaveBeenCalled();
      spy.mockRestore();

      expect(fs.readFileSync(target).equals(beforeBytes)).toBe(true);

      failing = false;
      const res = setOfficialProviderEnabled(manager, { provider: 'telegram', enabled: true });
      expect(res.hook.enabled).toBe(true);
      expect(res.hook.feishu.enabled).toBe(true);
      expect(res.hook.telegram.enabled).toBe(true);
      expect(res.hook.workspaces).toEqual({ demo: repoDir });
      expect(notifyStatus).toHaveBeenCalledTimes(1);
    } finally {
      manager.dispose();
    }
  });

  it('新文件不存在且旧文件临时读不出时，拒绝写入空的新文件，恢复后仍完整迁移旧配置', () => {
    const abs = path.join(dir, 'legacy-repo');
    fs.writeFileSync(
      legacyPath(),
      JSON.stringify([
        {
          id: 'legacy-1',
          name: 'Legacy Slack',
          url: 'wss://legacy.example.invalid',
          enabled: true,
          workspaces: { legacy: abs },
          createdAt: 100,
        },
      ]),
    );
    const store = makeStore();
    expect(fs.existsSync(filePath())).toBe(false);

    let failing = true;
    const spy = failReadFileOnceOrWhile(legacyPath(), 'EACCES', 'EACCES: permission denied', () => failing);
    expect(() => store.setProviderEnabled('telegram', true)).toThrow(/EACCES/);
    spy.mockRestore();

    expect(fs.existsSync(filePath())).toBe(false);
    expect(fs.existsSync(legacyPath())).toBe(true);

    failing = false;
    const updated = store.setProviderEnabled('telegram', true);
    expect(updated).toMatchObject({
      enabled: true,
      telegramEnabled: true,
      workspaces: { legacy: abs },
    });
    expect(fs.existsSync(filePath())).toBe(true);
    expect(fs.existsSync(legacyPath())).toBe(false);
  });

  it('收到飞书群消息时 observeFeishuGroup 遇配置读错只记告警，不中断消息派发也不掉线', () => {
    const store = makeStore();
    const repoDir = path.join(dir, 'repo');
    store.setProviderEnabled('feishu', true);
    store.setWorkspaces({ demo: repoDir });

    let feishuTransportOpts: HookTransportOpts | null = null;
    const disposeTransport = vi.fn();
    const createTransport = vi.fn((opts: HookTransportOpts) => {
      if (opts.url.includes('feishu')) feishuTransportOpts = opts;
      return { send: vi.fn(() => true), dispose: disposeTransport };
    });
    const handleDispatch = vi.fn();
    const dispatcher = {
      handleDispatch,
      onConnected: vi.fn(),
      onDisconnected: vi.fn(),
      activateAccount: vi.fn(),
      deactivateAccount: vi.fn(async () => undefined),
      handleCancel: vi.fn(),
      handleSessionArchive: vi.fn(),
      handleInteractionDecision: vi.fn(),
      createSession: vi.fn(),
      dispose: vi.fn(),
    } as unknown as HookDispatcher;

    const warnings: string[] = [];
    const manager = createHookControlManager({
      store,
      dispatcher,
      createTransport,
      getTelegramUrl: () => '',
      resolveTelegramDispatcher: async () => undefined,
      getXUrl: () => '',
      getFeishuUrl: () => 'wss://feishu.example.invalid',
      getDiscordUrl: () => '',
      getAuthToken: async () => null,
      refreshAuthToken: async () => false,
      deviceInfo: () => ({ deviceId: 'dev-1', deviceName: 'Test' }),
      agents: ['claude-code'],
      notifyStatus: vi.fn(),
      getAccountFingerprint: () => 'account-test',
      accountInitiallyActive: true,
      log: { info: () => {}, warn: (msg) => warnings.push(msg) },
    });

    try {
      manager.sync();
      expect(feishuTransportOpts).not.toBeNull();
      const opts = feishuTransportOpts!;
      const send = vi.fn(() => true);
      opts.onWelcome?.({
        serverName: 'test-feishu',
        features: [
          HOOK_FEATURE_PROVIDER_FEISHU,
          HOOK_FEATURE_PROVIDER_BIND,
          HOOK_FEATURE_PROVIDER_PREFS,
          HOOK_FEATURE_FEISHU_GROUP_SETTINGS,
        ],
      });
      opts.onStatus('connected', null);
      opts.onMessage(
        {
          v: 1,
          id: 'frame-1',
          ts: 1,
          type: 'provider.bind.state',
          payload: {
            provider: 'feishu',
            replyTo: null,
            state: 'confirmed',
            attemptId: null,
            bindingId: 'bind-1',
            principalId: 'ou_1',
            principalName: 'User One',
            scopeId: 'cli_a1b2c3d4e5f6',
            scopeName: 'Bot One',
            connectUrl: null,
            bindCode: null,
            expiresAt: null,
            reason: null,
            remediationUrl: null,
            actions: [],
          },
        } as HookMessage,
        send,
      );

      const target = filePath();
      const beforeBytes = fs.readFileSync(target);
      const spy = failReadFileOnceOrWhile(target, 'EACCES', 'EACCES: permission denied', () => true);

      const dispatchFrame: HookMessage = {
        v: 1,
        id: 'frame-2',
        ts: 1,
        type: 'task.dispatch',
        payload: {
          requestId: 'req-feishu-1',
          externalKey: 'feishu:topic:cli_a1b2c3d4e5f6:oc_1234567890abcdef:om_1:ou_1:g1',
          workspace: 'demo',
          sessionId: null,
          prompt: 'hello',
          source: {
            im: 'feishu',
            channelName: 'Dev Group',
            feishuGroup: {
              chatId: 'oc_1234567890abcdef',
              chatMode: 'group',
              mentioned: true,
              repliedToBot: false,
              inThread: false,
            },
          },
        },
      };

      expect(() => opts.onMessage(dispatchFrame, send)).not.toThrow();
      spy.mockRestore();

      expect(warnings).toContain('Could not save the local Feishu group');
      expect(handleDispatch).toHaveBeenCalledTimes(1);
      expect(disposeTransport).not.toHaveBeenCalled();
      expect(fs.readFileSync(target).equals(beforeBytes)).toBe(true);
    } finally {
      manager.dispose();
    }
  });

  it('Slack 收到 bind.update: none 与多团队 bind.state 退绑时配置读错不抛未捕获异常，照常停掉 Slack 且原文件不变', () => {
    const store = makeStore();
    store.setEnabled(true);
    store.setWorkspaces({ demo: path.join(dir, 'repo') });

    const runCase = (mode: 'single-bind-update' | 'multi-bind-state') => {
      let slackOpts: HookTransportOpts | null = null;
      const disposeTransport = vi.fn();
      const warnings: string[] = [];
      const manager = createHookControlManager({
        store,
        createTransport: vi.fn((opts: HookTransportOpts) => {
          slackOpts = opts;
          return { send: vi.fn(() => true), dispose: disposeTransport };
        }),
        getTelegramUrl: () => '',
        resolveTelegramDispatcher: async () => undefined,
        getXUrl: () => '',
        getFeishuUrl: () => '',
        getDiscordUrl: () => '',
        getAuthToken: async () => null,
        refreshAuthToken: async () => false,
        deviceInfo: () => ({ deviceId: 'dev-1', deviceName: 'Test' }),
        agents: ['claude-code'],
        notifyStatus: vi.fn(),
        getAccountFingerprint: () => 'account-test',
        accountInitiallyActive: true,
        log: { info: () => {}, warn: (msg) => warnings.push(msg) },
      });

      try {
        manager.sync();
        expect(slackOpts).not.toBeNull();
        const opts = slackOpts!;
        const send = vi.fn(() => true);
        opts.onWelcome?.({
          serverName: 'test-slack',
          features: mode === 'multi-bind-state' ? [HOOK_FEATURE_MULTI_TEAM] : [],
        });
        opts.onStatus('connected', null);

        if (mode === 'multi-bind-state') {
          opts.onMessage(
            {
              v: 1,
              id: 'frame-3',
              ts: 1,
              type: 'bind.state',
              payload: {
                state: 'confirmed',
                bindings: [
                  {
                    teamId: 'T1',
                    teamName: 'Team One',
                    slackUserId: 'U1',
                    slackUserName: 'Alice',
                  },
                ],
                slackUserId: 'U1',
                slackUserName: 'Alice',
                teamName: 'Team One',
                message: null,
              },
            } as HookMessage,
            send,
          );
          expect(manager.revokeTeam('T1')).toBe(true);
        }

        const target = filePath();
        const beforeBytes = fs.readFileSync(target);
        const spy = failReadFileOnceOrWhile(target, 'EACCES', 'EACCES: permission denied', () => true);

        const incoming: HookMessage =
          mode === 'multi-bind-state'
            ? ({
                v: 1,
                id: 'frame-4',
                ts: 1,
                type: 'bind.state',
                payload: {
                  state: 'none',
                  bindings: [],
                  slackUserId: null,
                  slackUserName: null,
                  teamName: null,
                  message: null,
                },
              } as HookMessage)
            : ({
                v: 1,
                id: 'frame-5',
                ts: 1,
                type: 'bind.update',
                payload: {
                  state: 'none',
                  slackUserId: null,
                  slackUserName: null,
                  teamName: null,
                  message: null,
                },
              } as HookMessage);

        expect(() => opts.onMessage(incoming, send)).not.toThrow();
        spy.mockRestore();

        expect(disposeTransport).toHaveBeenCalledTimes(1);
        expect(warnings.some((msg) => msg.includes('persist slack auto-disable'))).toBe(true);
        expect(fs.readFileSync(target).equals(beforeBytes)).toBe(true);
      } finally {
        manager.dispose();
      }
    };

    runCase('single-bind-update');
    runCase('multi-bind-state');
  });

  it('Telegram 绑定被解除时配置读错不抛未捕获异常，照常断开且原文件不变', () => {
    const store = makeStore();
    store.setProviderEnabled('telegram', true);
    const warnings: string[] = [];
    const disposeTransport = vi.fn();
    let opts: HookTransportOpts | null = null;
    const manager = createHookControlManager({
      store,
      createTransport: vi.fn((next: HookTransportOpts) => {
        opts = next;
        return { send: vi.fn(() => true), dispose: disposeTransport };
      }),
      getTelegramUrl: () => 'wss://tg.example.invalid',
      resolveTelegramDispatcher: async () => undefined,
      getXUrl: () => '',
      getFeishuUrl: () => '',
      getDiscordUrl: () => '',
      getAuthToken: async () => null,
      refreshAuthToken: async () => false,
      deviceInfo: () => ({ deviceId: 'dev-1', deviceName: 'Test' }),
      agents: ['claude-code'],
      notifyStatus: vi.fn(),
      getAccountFingerprint: () => 'account-test',
      accountInitiallyActive: true,
      log: { info: () => {}, warn: (msg) => warnings.push(msg) },
    });

    try {
      manager.sync();
      const transport = opts!;
      transport.onWelcome?.({
        serverName: 'test-telegram',
        features: [
          HOOK_FEATURE_PROVIDER_TELEGRAM,
          HOOK_FEATURE_PROVIDER_BIND,
          HOOK_FEATURE_PROVIDER_PREFS,
          HOOK_FEATURE_SESSION_PICKER,
        ],
      });
      transport.onStatus('connected', null);

      const target = filePath();
      const beforeBytes = fs.readFileSync(target);
      const spy = failReadFileOnceOrWhile(target, 'EACCES', 'EACCES: permission denied', () => true);
      const frame = {
        v: 1,
        id: 'frame-6',
        ts: 1,
        type: 'provider.bind.state',
        payload: {
          provider: 'telegram',
          replyTo: null,
          state: 'none',
          attemptId: null,
          bindingId: null,
          principalId: null,
          principalName: null,
          scopeId: null,
          scopeName: null,
          connectUrl: null,
          bindCode: null,
          expiresAt: null,
          reason: null,
          remediationUrl: null,
          actions: [],
        },
      } as HookMessage;

      expect(() => transport.onMessage(frame, vi.fn(() => true))).not.toThrow();
      spy.mockRestore();

      expect(disposeTransport).toHaveBeenCalledTimes(1);
      expect(warnings.some((msg) => msg.includes('auto-disable (none) failed'))).toBe(true);
      expect(fs.readFileSync(target).equals(beforeBytes)).toBe(true);
    } finally {
      manager.dispose();
    }
  });

  it('Slack 授权等待超时时配置读错，仍停掉 Slack 且原文件不变', () => {
    vi.useFakeTimers();
    const store = makeStore();
    store.setEnabled(true);
    const disposeTransport = vi.fn();
    let opts: HookTransportOpts | null = null;
    const manager = createHookControlManager({
      store,
      createTransport: vi.fn((next: HookTransportOpts) => {
        opts = next;
        return { send: vi.fn(() => true), dispose: disposeTransport };
      }),
      getTelegramUrl: () => '',
      resolveTelegramDispatcher: async () => undefined,
      getXUrl: () => '',
      getFeishuUrl: () => '',
      getDiscordUrl: () => '',
      getAuthToken: async () => null,
      refreshAuthToken: async () => false,
      deviceInfo: () => ({ deviceId: 'dev-1', deviceName: 'Test' }),
      agents: ['claude-code'],
      notifyStatus: vi.fn(),
      getAccountFingerprint: () => 'account-test',
      accountInitiallyActive: true,
      bindPendingTimeoutMs: 1_000,
      log: noopLog,
    });

    try {
      manager.sync();
      const transport = opts!;
      transport.onWelcome?.({ serverName: 'test-slack', features: [] });
      transport.onStatus('connected', null);
      transport.onMessage(
        {
          v: 1,
          id: 'frame-7',
          ts: 1,
          type: 'bind.update',
          payload: {
            state: 'pending',
            slackUserId: null,
            slackUserName: null,
            teamName: null,
            message: null,
          },
        } as HookMessage,
        vi.fn(() => true),
      );

      const target = filePath();
      const beforeBytes = fs.readFileSync(target);
      const spy = failReadFileOnceOrWhile(target, 'EACCES', 'EACCES: permission denied', () => true);
      expect(() => vi.advanceTimersByTime(1_000)).not.toThrow();
      spy.mockRestore();

      expect(disposeTransport).toHaveBeenCalledTimes(1);
      expect(fs.readFileSync(target).equals(beforeBytes)).toBe(true);
    } finally {
      manager.dispose();
      vi.useRealTimers();
    }
  });

  it('projectWorkspaceSync 遇到短暂读错时不误标已迁移也不以空计划覆盖项目列表', async () => {
    const store = makeStore();
    const repoDir = path.join(dir, 'repo');
    store.setWorkspaces({ demo: repoDir });
    const target = filePath();
    const beforeBytes = fs.readFileSync(target);

    const registerDirectory = vi.fn(async () => undefined);
    const onSynced = vi.fn();
    const warnings: string[] = [];
    const sync = createProjectWorkspaceSync({
      getStore: () => store,
      loadCatalog: async () => ({
        projects: [],
        isCurrent: () => true,
        isRemoved: () => false,
      }),
      registerDirectory,
      onSynced,
      log: { warn: (msg) => warnings.push(msg) },
    });

    const orig = fs.readFileSync.bind(fs);
    let failOnce = true;
    const spy = vi.spyOn(fs, 'readFileSync').mockImplementation(((p: fs.PathOrFileDescriptor, opts?: unknown) => {
      if (failOnce && p === target) {
        failOnce = false;
        throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
      }
      return orig(p, opts as never);
    }) as typeof fs.readFileSync);

    try {
      await sync.run();
    } finally {
      spy.mockRestore();
    }

    expect(registerDirectory).not.toHaveBeenCalled();
    expect(onSynced).not.toHaveBeenCalled();
    expect(warnings.some((msg) => msg.includes('EMFILE'))).toBe(true);
    expect(fs.readFileSync(target).equals(beforeBytes)).toBe(true);
    expect(store.get().projectCatalogMigrated).toBe(false);
    expect(store.get().workspaces).toEqual({ demo: repoDir });

    store.markProjectCatalogMigrated();
    const afterMigratedBytes = fs.readFileSync(target);
    let failSecondPhase = true;
    const spy2 = vi.spyOn(fs, 'readFileSync').mockImplementation(((p: fs.PathOrFileDescriptor, opts?: unknown) => {
      if (failSecondPhase && p === target) {
        failSecondPhase = false;
        throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
      }
      return orig(p, opts as never);
    }) as typeof fs.readFileSync);
    try {
      await sync.run();
    } finally {
      spy2.mockRestore();
    }

    expect(onSynced).not.toHaveBeenCalled();
    expect(fs.readFileSync(target).equals(afterMigratedBytes)).toBe(true);
    expect(store.get().workspaces).toEqual({ demo: repoDir });
    sync.dispose();
  });

  it('旧文件迁移写新文件失败时不删旧文件且不清旧凭证；两文件并存时以新文件为准', () => {
    const legacyDir = path.join(dir, 'legacy-repo');
    const newDir = path.join(dir, 'new-repo');
    fs.writeFileSync(
      legacyPath(),
      JSON.stringify([
        {
          id: 'legacy-1',
          name: 'Legacy Slack',
          url: 'wss://legacy.example.invalid',
          enabled: true,
          workspaces: { legacy: legacyDir },
          createdAt: 100,
        },
      ]),
    );
    const cleaned = vi.fn();
    const store = makeStore(cleaned);

    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    });
    expect(() => store.setProviderEnabled('telegram', true)).toThrow(/ENOSPC/);
    renameSpy.mockRestore();

    expect(fs.existsSync(filePath())).toBe(false);
    expect(fs.existsSync(legacyPath())).toBe(true);
    expect(cleaned).not.toHaveBeenCalled();

    const migrated = store.get();
    expect(migrated).toMatchObject({
      enabled: true,
      workspaces: { legacy: legacyDir },
    });
    expect(fs.existsSync(filePath())).toBe(true);
    expect(fs.existsSync(legacyPath())).toBe(false);
    expect(cleaned).toHaveBeenCalledWith(['legacy-1']);

    store.setWorkspaces({ current: newDir });
    store.setEnabled(false);
    fs.writeFileSync(
      legacyPath(),
      JSON.stringify([
        {
          id: 'legacy-leftover',
          name: 'Leftover',
          url: 'wss://legacy.example.invalid',
          enabled: true,
          workspaces: { legacy: legacyDir },
          createdAt: 50,
        },
      ]),
    );
    const currentBytes = fs.readFileSync(filePath());
    expect(store.get()).toMatchObject({
      enabled: false,
      workspaces: { current: newDir },
    });
    const spy = failReadFileOnceOrWhile(filePath(), 'EACCES', 'EACCES: permission denied', () => true);
    expect(() => store.setProviderEnabled('telegram', true)).toThrow(/EACCES/);
    spy.mockRestore();
    expect(fs.readFileSync(filePath()).equals(currentBytes)).toBe(true);
  });
});
