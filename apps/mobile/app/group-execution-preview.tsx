import { useState } from 'react';
import type { BotGroupThreadSummary } from '@cindy/maker-shared/botGroupChat';
import type { BotGroupThreadFilter } from '@cindy/maker-shared/botGroupPresentation';
import { Redirect, router, useLocalSearchParams } from 'expo-router';
import { View } from 'react-native';
import { GeometryContext, PaneViewportProvider, useAdaptiveWindow } from '@/platform/AdaptiveWindowContext';
import { BotGroupThreadListSheet } from '@/session/BotGroupThreadListSheet';
import { BotGroupChatScreen } from '@/session/BotGroupChatScreen';
import { goBackGuarded } from '@/utils/backGuard';
import { useTheme } from '@/theme';
import { MOBILE_VISUAL_MOCK_ENABLED } from '@/config/env';

export default function GroupExecutionPreview() {
  const params = useLocalSearchParams<{ width?: string; groupId?: string }>();
  const geometry = useAdaptiveWindow();
  const { colors } = useTheme();
  if (!MOBILE_VISUAL_MOCK_ENABLED) return <Redirect href="/" />;
  if (params.groupId === 'execution-qa-threads') return <ThreadIndexPreview />;
  const width = Math.min(geometry.width, params.width === '393' ? 393 : 320);
  const groupId = ['execution-qa', 'execution-qa-work', 'execution-qa-talk'].includes(params.groupId ?? '') ? params.groupId! : 'execution-qa';
  return <View style={{ flex: 1, alignItems: 'center', backgroundColor: colors.surface }}>
    <View style={{ flex: 1, width }}>
      <GeometryContext.Provider value={{ ...geometry, width, regularWidth: false }}>
        <PaneViewportProvider value={{ x: (geometry.width - width) / 2, y: 0, width, height: geometry.height }}>
          <BotGroupChatScreen key={`${width}:${groupId}`} groupId={groupId} deviceId="cindy-visual-mock-mac" deviceName="" />
        </PaneViewportProvider>
      </GeometryContext.Provider>
    </View>
  </View>;
}

function ThreadIndexPreview() {
  const [filter, setFilter] = useState<BotGroupThreadFilter>('mine');
  const [read, setRead] = useState(false);
  const [now] = useState(Date.now);
  const topic: BotGroupThreadSummary = {
    rootId: 'review', rootText: '移动端发布前检查', rootAuthorName: 'Mia', rootAuthorBotId: null,
    rootCreatedAt: now - 3600000, replyCount: 4, participated: true, following: true,
    unread: { count: read ? 0 : 2, mentioned: !read },
    lastMention: { messageId: 'check', authorName: 'Kai', text: '@Mia 请确认新版本的更新说明', createdAt: now - 180000 },
    lastReply: { authorName: 'Jo', text: '更新说明已同步到英文版', createdAt: now - 120000 },
    refs: [{ kind: 'pr', owner: 'example', repo: 'mobile', number: 12345, url: 'https://github.com/example/mobile/pull/12345' }],
  };
  const quiet = { ...topic, following: false, unread: { count: 0, mentioned: false }, lastMention: null, refs: [] };
  return <BotGroupThreadListSheet visible filter={filter} onFilterChange={setFilter}
    threads={[
      topic,
      { ...quiet, rootId: 'layout', rootText: 'Windows · Check the narrow sidebar layout with a very long title',
        lastReply: { authorName: 'Nova', text: 'All checks passed. Ready for review.', createdAt: now - 420000 } },
      { ...quiet, rootId: 'file', rootText: '', rootKind: 'file', following: true, unread: { count: 3, mentioned: false },
        lastReply: { authorName: 'Lin', text: 'release.pdf', createdAt: now - 600000 } },
      ...(read ? [{ ...quiet, rootId: 'first', rootText: '整理本周反馈', rootAuthorName: 'Jo', following: true, replyCount: 1,
        lastReply: { authorName: 'Nova', text: '汇总完成，已按平台分组', createdAt: now } }] : []),
    ]}
    threadReadSignature="first:0:1"
    messages={[{
      id: 'first', isSelf: false, kind: 'message', authorKind: 'user', authorName: 'Jo', authorBotId: null,
      sequence: 1, createdAt: now - 3600000, content: '整理本周反馈', replyCount: read ? 1 : 0,
      mentions: { all: false, botIds: [] }, noticeCode: null, planId: null, files: [], attachments: [],
    }]}
    round={{ status: 'running', canContinue: false, speakers: [
      { botId: 'assistant', sessionId: null, activity: 'reply', executionStatus: 'running', threadRootId: read ? null : 'first' },
    ] }}
    identityFor={(botId, name) => ({ botId, name: name ?? botId })}
    onSelect={(id, focus) => { if (id === 'review' && focus === 'check') setRead(true); }}
    onClose={() => goBackGuarded(router)} />;
}
