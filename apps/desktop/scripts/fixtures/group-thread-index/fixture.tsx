import { useState } from 'react';
import type { BotGroupThreadSummary } from '@cindy/maker-shared/botGroupChat';
import type { BotGroupThreadFilter } from '@cindy/maker-shared/botGroupPresentation';
import { ChatThreadListPanel } from '../../../src/renderer/features/bots/ChatThreadListPanel';
import { mountPage, subscription } from '../../ui-page/harness';

const now = Date.now();
const row: BotGroupThreadSummary = {
  rootId: 'review', rootText: '移动端发布前检查', rootAuthorName: 'Mia', rootAuthorBotId: null,
  rootCreatedAt: now - 3600000, replyCount: 4, participated: true, following: true,
  unread: { count: 2, mentioned: true },
  lastMention: { messageId: 'check', authorName: 'Kai', text: '@Mia 请确认新版本的更新说明', createdAt: now - 180000 },
  lastReply: { authorName: 'Jo', text: '更新说明已同步到英文版', createdAt: now - 120000 },
  refs: [{ kind: 'pr', owner: 'example', repo: 'mobile', number: 12345, url: 'https://github.com/example/mobile/pull/12345' }],
};

function ThreadIndex() {
  const [filter, setFilter] = useState<BotGroupThreadFilter>('mine');
  const [read, setRead] = useState(false);
  const threads: BotGroupThreadSummary[] = [
    read ? { ...row, unread: { count: 0, mentioned: false } } : row,
    { ...row, rootId: 'layout', rootText: 'Windows · Check the narrow sidebar layout with a very long title',
      following: false, unread: { count: 0, mentioned: false }, lastMention: null, refs: [],
      lastReply: { authorName: 'Nova', text: 'All checks passed. Ready for review.', createdAt: now - 420000 } },
    { ...row, rootId: 'file', rootText: '', rootKind: 'file', refs: [], lastMention: null,
      unread: { count: 3, mentioned: false }, lastReply: { authorName: 'Lin', text: 'release.pdf', createdAt: now - 600000 } },
    ...(read ? [{ ...row, rootId: 'first', rootText: '整理本周反馈', rootAuthorName: 'Jo', following: true,
      replyCount: 1, unread: { count: 0, mentioned: false }, lastMention: null, refs: [],
      lastReply: { authorName: 'Nova', text: '汇总完成，已按平台分组', createdAt: now } }] : []),
  ];
  return (
    <main className="flex h-screen" data-ui-page-subject>
      <ChatThreadListPanel
        embedded groupId="preview" threads={threads} members={[]} filter={filter} onFilterChange={setFilter}
        threadReadSignature="first:0:1"
        messages={[{
          id: 'first', isSelf: false, kind: 'message', authorKind: 'user', authorName: 'Jo', authorBotId: null,
          sequence: 1, createdAt: now - 3600000, content: '整理本周反馈', replyCount: read ? 1 : 0,
          mentions: { all: false, botIds: [] }, noticeCode: null, planId: null, files: [], attachments: [],
        }]}
        round={{ status: 'running', canContinue: false, speakers: [
          { botId: 'assistant', sessionId: null, activity: 'reply', executionStatus: 'running', threadRootId: read ? null : 'first' },
        ] }}
        onOpenThread={(id, focus) => { if (id === 'review' && focus === 'check') setRead(true); }}
        onClose={() => {}}
      />
    </main>
  );
}

void mountPage({
  host: { onWindowHiddenChange: subscription('visibility'), gitContext: { getPrStatuses: async () => [] } },
  render: () => <ThreadIndex />,
});
