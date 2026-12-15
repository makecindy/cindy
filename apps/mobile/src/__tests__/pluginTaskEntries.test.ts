import { beforeAll, describe, expect, it } from 'vitest';
import { i18n } from '@/i18n';
import { buildMobileMessageMenu } from '@/session/messageActionMenu';
import {
  buildPluginTaskCindyContext,
  encodePluginMessageMenuActionId,
  isPluginMessageMenuActionId,
  resolveMessageMenuPluginEntries,
  resolveSessionHeaderPluginEntries,
} from '@/session/pluginTaskEntries';
import { composerPluginListSchema, type ComposerPlugin } from '@/session/remoteComposerPlugins';

beforeAll(async () => {
  await i18n.changeLanguage('zh-CN');
});

const sampleCatalog: ComposerPlugin[] = composerPluginListSchema.parse([
  {
    manifest: { id: 'quote-share', name: '划词助手', command: '划词助手' },
    enabled: true,
    namespace: 'local',
    instanceKey: '_ns__local__quote-share',
    taskUi: {
      views: [
        { id: 'reader', title: '划词阅读器', readyWhen: 'document-load' },
        { id: 'notes', title: '任务笔记' },
      ],
      contributions: [
        { id: 'open-reader', title: '打开划词阅读器', position: 'session.header', view: 'reader', arguments: { mode: 'sheet' } },
        { id: 'quote-assistant', title: '划词解读', position: 'message.menu', view: 'reader', roles: ['assistant'] },
        { id: 'quote-all', title: '生成金句卡', position: 'message.menu', view: 'reader', arguments: { tab: 'card' } },
      ],
    },
  },
  {
    manifest: { id: 'disabled-plugin', name: '已停用' },
    enabled: false,
    taskUi: {
      views: [{ id: 'v1', title: '不可见' }],
      contributions: [
        { id: 'h1', title: '不应出现', position: 'session.header', view: 'v1' },
        { id: 'm1', title: '不应出现', position: 'message.menu', view: 'v1' },
      ],
    },
  },
  {
    manifest: { id: 'legacy-plugin', name: '旧插件' },
    enabled: true,
  },
]);

describe('mobile task plugin entries', () => {
  it('resolves session header entries with explicit contributions and standalone task views without duplication', () => {
    const entries = resolveSessionHeaderPluginEntries(sampleCatalog);
    expect(entries).toEqual([
      {
        key: '_ns__local__quote-share:header:open-reader',
        actionId: encodePluginMessageMenuActionId('_ns__local__quote-share', 'open-reader'),
        instanceId: '_ns__local__quote-share',
        pluginId: 'quote-share',
        pluginName: '划词助手',
        viewId: 'reader',
        viewTitle: '划词阅读器',
        label: '打开划词阅读器',
        arguments: { mode: 'sheet' },
      },
      {
        key: '_ns__local__quote-share:view:notes',
        actionId: encodePluginMessageMenuActionId('_ns__local__quote-share', 'view:notes'),
        instanceId: '_ns__local__quote-share',
        pluginId: 'quote-share',
        pluginName: '划词助手',
        viewId: 'notes',
        viewTitle: '任务笔记',
        label: '任务笔记',
      },
    ]);
  });

  it('filters message menu plugin entries by message role and ignores disabled plugins', () => {
    const userEntries = resolveMessageMenuPluginEntries(sampleCatalog, 'user');
    const assistantEntries = resolveMessageMenuPluginEntries(sampleCatalog, 'assistant');
    expect(userEntries.map((entry) => entry.label)).toEqual(['生成金句卡']);
    expect(assistantEntries.map((entry) => entry.label)).toEqual(['划词解读', '生成金句卡']);
    expect(assistantEntries.every((entry) => isPluginMessageMenuActionId(entry.actionId))).toBe(true);
    expect(isPluginMessageMenuActionId('copy-link')).toBe(false);
  });

  it('builds bounded cindy host context for session header and message menu launches', () => {
    const [headerEntry] = resolveSessionHeaderPluginEntries(sampleCatalog);
    expect(buildPluginTaskCindyContext({ entry: headerEntry }, 'session-1')).toEqual({
      input: { mode: 'sheet' },
      context: { sessionId: 'session-1' },
    });

    const [assistantEntry] = resolveMessageMenuPluginEntries(sampleCatalog, 'assistant');
    const longText = '字'.repeat(20_000);
    expect(buildPluginTaskCindyContext({
      entry: assistantEntry,
      messageId: 'msg-42',
      messageRole: 'assistant',
      selection: longText,
    }, 'session-1')).toEqual({
      input: {},
      context: {
        sessionId: 'session-1',
        messageId: 'msg-42',
        message: { id: 'msg-42', role: 'assistant' },
      },
      selection: '字'.repeat(16_000),
    });
  });

  it('appends plugin actions into the mobile message action menu before destructive delete with a separator', () => {
    const pluginEntries = resolveMessageMenuPluginEntries(sampleCatalog, 'assistant');
    const menu = buildMobileMessageMenu({
      canAddToChat: false,
      canCopyLink: true,
      canDelete: true,
      canRewind: false,
      pluginActions: pluginEntries.map((entry) => ({ id: entry.actionId, label: entry.label })),
    });
    expect(menu).toEqual([
      { id: 'copy-link', label: '复制当前消息链接', image: 'cindy-link-2' },
      {
        id: pluginEntries[0].actionId,
        label: '划词解读',
        image: 'puzzlepiece.extension',
        separatorBefore: true,
      },
      {
        id: pluginEntries[1].actionId,
        label: '生成金句卡',
        image: 'puzzlepiece.extension',
      },
      {
        id: 'delete',
        label: '删除本条消息',
        image: 'cindy-trash-2',
        destructive: true,
        separatorBefore: true,
      },
    ]);
  });
});
