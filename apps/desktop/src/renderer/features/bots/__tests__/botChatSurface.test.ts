import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (relativePath: string): string =>
  readFileSync(resolve(__dirname, '..', '..', '..', relativePath), 'utf8').replace(/\r\n/g, '\n');

const sessionView = read('features/cc-agent/CCAgentSessionView.tsx');
const sessionHeader = read('features/cc-agent/SessionContentHeader.tsx');
const messageStream = read('components/chat/MessageStream.tsx');
const messageActionBar = read('components/chat/MessageActionBar.tsx');
const chatInput = read('components/new-chat/ChatInput.tsx');
const botSettings = read('features/bots/BotsHomeView.tsx');

describe('Bot 对话的判定条件', () => {
  it('is mounted next to the ordinary task title', () => {
    expect(sessionHeader).toContain('{!isEditing && <BotTaskOwnerChip session={session} />}');
  });

  it('气泡头像只在 Bot 对话下传给消息流', () => {
    expect(sessionView).toContain('assistantAvatar: botAssistantAvatar,');
    expect(sessionView).toMatch(/<BotAvatar [^>]*bot=\{botCompanionIdentity\} size="sm"/);
  });

  it('动态气泡由叶子组件自己订阅，会话主体不为头像活动重渲染', () => {
    expect(sessionView).not.toContain('useAgentIslandActivity(');
    expect(sessionView).not.toContain('botSessionActivity');
    expect(sessionView).toContain('<LiveCompanionAvatar');
    expect(sessionView).toContain('visible={viewVisible}');
    expect(sessionView).toContain('[botAvatarPreview, botCompanionIdentity, sessionId, remoteDeviceId, viewVisible]');
  });

  it('伙伴对话换占位符并保留模型/智能路由切换控件', () => {
    expect(sessionView).toContain('botComposerPlaceholderKey(botChatIdentity.name)');
    expect(sessionView).not.toContain('hideRuntimeControls={Boolean(botChatIdentity)}');
    expect(sessionView).toContain("t('ccAgent.layout.chatPlaceholder')");
  });

  it('伙伴对话换掉任务顶栏,而不是在它旁边再加一个', () => {
    expect(sessionView).toMatch(/botChatIdentity\s*\?\s*\(\s*<BotSessionContentHeaderRegistration bot=\{botChatIdentity\}/);
    expect(sessionView).toContain('<SessionContentHeaderRegistration');
    const botHeader = sessionView.match(/<BotSessionContentHeaderRegistration\b[\s\S]*?\/>/)?.[0];
    expect(botHeader).toBeTruthy();
    expect(botHeader).not.toMatch(/\bonVoice(?:Active)?\s*=/);
  });
});

describe('消息流的头像挂载', () => {
  it('没有头像时原样返回气泡,不多包一层 DOM', () => {
    const helper = messageStream.match(/function withAssistantAvatar\([\s\S]*?\n}/)?.[0];
    expect(helper).toBeTruthy();
    expect(helper).toContain('if (!avatar) return bubble;');
  });

  it('回复和过程区挂头像，卡片保留占位', () => {
    expect(messageStream).toContain('return withAssistantAvatar(\n        assistantAvatar,');
    expect(messageStream).toMatch(/simplifiedBotConversation\s*&&\s*\(message\.systemCardType === 'bot-session-task'\s*\|\|\s*message\.systemCardType === 'bot-session-task-result'\s*\|\|\s*message\.systemCardType === 'bot-session-task-message'\s*\|\|\s*message\.systemCardType === 'bot-direct-message'\)\s*\? withAssistantAvatar\(/);
    expect(messageStream).toMatch(/<span aria-hidden="true" className="invisible">\s*\{assistantAvatar\}\s*<\/span>/);
    expect(messageStream).toContain('{companionAvatar ? withAssistantAvatar(companionAvatar, block) : block}');
  });

  it('插件卡的头像行承接渲染项标识', () => {
    expect(messageStream).toContain("...(botReplyColumnSpacer ? {} : { 'data-render-item-key': item.key })");
    expect(messageStream).toContain('withAssistantAvatar(botReplyColumnSpacer, card, item.key)');
  });
});

describe('伙伴输入框只保留对话动作', () => {
  it('语音对话入口接入输入框，并传递可用与通话状态', () => {
    expect(sessionView).toContain('onStartVoiceConversation={voiceModeAvailable ? startVoiceMode : undefined}');
    expect(sessionView).toContain('readVoiceCallConfiguration(voice, bot?.id)');
    expect(sessionView).toContain('voiceConversationDisabled={voiceModeBlocked || voiceCall.open}');
    expect(sessionView).toContain('voiceConversationActive={voiceModeOpen}');
    expect(sessionView).not.toContain('inert={voiceModeOpen && voiceSurfaceAvailable}');
    expect(sessionView).not.toContain("t('bots.voiceMode.composerPaused')");
    const voiceGate = sessionView.match(/const voiceModeBlocked = Boolean\([\s\S]*?\);/)?.[0];
    expect(voiceGate).toContain('pendingInputHandoff');
  });

  it('伙伴保留标准权限 chip，仅隐藏模型选择器', () => {
    expect(chatInput.match(/!hideRuntimeControls \? \(/g)?.length).toBe(1);
    expect(chatInput.indexOf('<PermissionSelector')).toBeLessThan(chatInput.indexOf('!hideRuntimeControls ? ('));
    expect(chatInput).toContain('<PermissionSelector');
    expect(chatInput).toContain('<ModelSelector');
  });

  it('伙伴仍可使用权限快捷键，锁定任务不能切换', () => {
    expect(chatInput).toMatch(/settingsLocked \|\| sharedGuest \|\| localAppToolPolicy\s*\? \[\]\s*: \(pluginEnginePermissionModes \?\? activeAgentCapabilities\?\.permissionModes \?\? \[\]\)/);
    expect(chatInput).not.toContain('settingsLocked || hideRuntimeControls');
  });

  it('伙伴不渲染任务目录、费用或压缩状态行', () => {
    expect(sessionView).toContain('{!botChatIdentity ? (');
    expect(sessionView).toContain('<TodaySpendChip');
    expect(sessionView).toContain('<ContextCapacityRing');
  });
});

describe('伙伴设置包含独立能力选择入口', () => {
  it('保留基本资料、按需能力选择与高级文件入口', () => {
    expect(botSettings).toContain('import { BotCapabilitySettings }');
    expect(botSettings).toContain('<BotCapabilitySettings');
    expect(botSettings).not.toContain('<BotGrowthLists');
    expect(botSettings).toContain('<BotBasicProfileFields');
    expect(botSettings).toContain("t('bots.homeFolder.title')");
  });
});

describe('伙伴消息流复用工作组件并保留独立过程分组', () => {
  it('伙伴过程使用伙伴分组入口，输入框上方仍保留普通状态栏', () => {
    expect(sessionView).toContain('simplifiedBotConversation={Boolean(botChatIdentity)}');
    expect(messageStream).toContain('botProcessItems(grouped, isSessionStreaming, botTailReplyIds, noteHiddenTurnStart)');
    expect(messageStream).toContain("from '@/features/bots/botConversationPresentation'");
    expect(messageStream).toContain('compact={false}');
    expect(messageStream).not.toContain('compact={simplifiedBotConversation}');
    expect(messageStream).toContain('companionAvatar={simplifiedBotConversation ? botAvatarFor(item.key) : undefined}');
    expect(messageStream).toMatch(/const botAvatarFor = \(key: string\) => botContinuationKeys\.has\(key\)\s*\? botReplyColumnSpacer\s*: key === liveBotAvatarKey \? liveAssistantAvatar : assistantAvatar;/);
    expect(messageStream).not.toContain('data-testid="bot-thinking-indicator"');
    expect(sessionView).not.toContain('<BotWorkingStatus');
    expect(sessionView).toContain('<RunningStatusBar');
    expect(sessionView).toContain('visible={composerRuntimeVisible');
    expect(sessionView).not.toContain('botAssistantOutputStarted');
  });

  it('时间戳只挂在伙伴消息分组上', () => {
    expect(messageStream).toContain('collectBotMessageTimeGroups(');
    expect(messageStream).toContain('groupTimestamp={botTimeGroupsByRow.get(item.key)}');
  });

  it('未读起点只挂在伙伴消息流，不会创建分支', () => {
    expect(sessionView).toContain(
      'botUnreadBoundaryAt: botChatIdentity ? botUnreadBoundaryAt : null,',
    );
  });

  it('伙伴消息操作栏常显，外显回复，隐藏 Fork，并显示本轮消耗', () => {
    expect(messageStream).toContain('simplifiedBotConversation={simplifiedBotConversation}');
    expect(messageActionBar).toContain('const replyBtn = (inlineReplyAction || (simplifiedBotConversation && onAddToChat))');
    expect(messageActionBar).toContain('const forkBtn = !simplifiedBotConversation');
    expect(messageActionBar).not.toContain('simplifiedBotConversation ? null : costText || tokensText');
    expect(messageActionBar).toContain("if (compact || align !== 'left') return [null, null];");
    expect(messageActionBar).toContain('<span key="usage" className="inline-flex items-center">{costText || tokensText}</span>');
    expect(messageActionBar).toContain('const barVisible = simplifiedBotConversation ||');
  });

  it('伙伴身份同时接通专属成果采集与成果卡，普通任务不触发', () => {
    expect(messageStream).toContain(
      'botSessionId: simplifiedBotConversation ? sessionId : undefined',
    );
    expect(messageStream).toContain('botArtifacts={simplifiedBotConversation}');
  });
});
