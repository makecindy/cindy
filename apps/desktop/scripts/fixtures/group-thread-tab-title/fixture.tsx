import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import '../../../src/renderer/features/right-sidebar/plugins/group-thread';
import { TabStrip } from '../../../src/renderer/features/right-sidebar/TabBar';
import type { TabCreationMenu } from '../../../src/renderer/features/right-sidebar/lib/useTabCreationMenu';
import type { TabState } from '../../../src/renderer/features/right-sidebar/types';
import { formatGroupThreadTabTitle } from '../../../src/renderer/features/bots/botGroupSidebarSession';
import type { BotGroupMemberView, BotGroupMessageView } from '../../../src/shared/botGroupChat';
import { mountPage } from '../../ui-page/harness';

const MEMBERS: BotGroupMemberView[] = [
  {
    botId: 'ask-cindy',
    actorId: 'ask-cindy',
    actorKind: 'bot',
    isOwned: false,
    ownerName: 'Kai',
    name: 'Ask Cindy (Kai)',
    displayName: 'Ask Cindy',
    avatar: '',
    avatarColor: '',
    status: 'active',
  },
  {
    botId: 'u-linxi',
    actorId: 'u-linxi',
    actorKind: 'human',
    isSelf: true,
    name: '林溪',
    orgName: '示例团队',
    showOrgName: true,
    avatar: '',
    avatarColor: '',
    status: 'active',
  },
  {
    botId: 'u-kai',
    actorId: 'u-kai',
    actorKind: 'human',
    isSelf: false,
    name: 'Kai',
    avatar: '',
    avatarColor: '',
    status: 'active',
  },
];

function msg(overrides: Partial<BotGroupMessageView> & { id: string }): BotGroupMessageView {
  return {
    sequence: 1,
    kind: 'message',
    authorKind: 'user',
    isSelf: false,
    authorBotId: null,
    authorName: '',
    content: '',
    mentions: { all: false, botIds: ['ask-cindy'] },
    noticeCode: null,
    planId: null,
    files: [],
    attachments: [],
    createdAt: 1700000000000,
    ...overrides,
  };
}

const ROOTS: BotGroupMessageView[] = [
  msg({
    id: 'r1',
    isSelf: true,
    authorBotId: 'u-linxi',
    authorName: '林溪',
    content: '@Ask Cindy (Kai) Cindy 侧边栏布局优化',
  }),
  msg({
    id: 'r2',
    authorBotId: 'u-kai',
    authorName: 'Kai',
    content: '@Ask Cindy (Kai) 伙伴列表状态显示不对',
  }),
  msg({
    id: 'r3',
    authorKind: 'bot',
    authorBotId: 'ask-cindy',
    authorName: 'Ask Cindy (Kai)',
    content: '已完成 PR 排查，可以复测',
  }),
  msg({
    id: 'r4',
    isSelf: true,
    authorBotId: 'u-linxi',
    authorName: '林溪',
    content: '@Ask Cindy (Kai)',
    attachments: [
      { id: 'img-1', name: 'screen.png', category: 'image', mimeType: 'image/png', size: 1200, url: null, path: null },
    ],
  }),
  msg({
    id: 'r5',
    authorName: 'Christopher Alexander',
    content: '@Ask Cindy (Kai) 检查发布脚本',
  }),
];

const EMPTY_MENU: TabCreationMenu = {
  items: [],
  sessionId: 'bot-group:preview',
  onAdd: () => {},
  onOpenGhost: () => {},
  onOpenMarketplace: () => {},
  onSelectGlobalTab: () => {},
  isAvailable: () => true,
};

function makeTab(id: string, rootId: string, title: string | undefined): TabState {
  return {
    id,
    kind: 'group-thread',
    state: { groupId: 'preview', rootId, ...(title ? { title } : {}) },
  };
}

function legacyTitle(content: string): string {
  const line = content.replace(/\s+/g, ' ').trim();
  return line.length > 28 ? `${line.slice(0, 27)}…` : line;
}

function GroupThreadTabTitlePreview() {
  const { t } = useTranslation();
  const [activeAfter, setActiveAfter] = useState('after-2');
  const [activeBefore, setActiveBefore] = useState('before-2');

  const beforeTabs: TabState[] = [
    makeTab('before-1', 'r1', legacyTitle(ROOTS[0]!.content)),
    makeTab('before-2', 'r2', legacyTitle(ROOTS[1]!.content)),
    makeTab('before-4', 'r4', legacyTitle(ROOTS[3]!.content)),
  ];

  const afterTabs: TabState[] = ROOTS.map((root, idx) =>
    makeTab(
      `after-${idx + 1}`,
      root.id,
      formatGroupThreadTabTitle({ root, members: MEMBERS, t }),
    ),
  );

  return (
    <main
      data-ui-page-subject
      className="flex min-h-screen flex-col gap-5 bg-[var(--surface)] p-5 text-[var(--text-primary)]"
    >
      <section className="flex flex-col gap-2">
        <div className="text-12 font-medium text-[var(--text-secondary)]">优化前（直接截断原消息）</div>
        <div
          data-testid="before-strip"
          className="flex h-[46px] items-center border border-[var(--border-default)] bg-[var(--surface)] px-1"
        >
          <TabStrip
            tabs={beforeTabs}
            activeTabId={activeBefore}
            sessionId="bot-group:preview"
            onActivate={setActiveBefore}
            onClose={() => {}}
            onReorder={() => {}}
            creationMenu={EMPTY_MENU}
            className="min-h-[45px] flex-1"
            pillVariant="chip"
            addButtonWrapperClassName="h-[30px]"
          />
        </div>
      </section>

      <section className="flex flex-col gap-2">
        <div className="text-12 font-medium text-[var(--text-secondary)]">
          优化后（发起人：过滤句首 @ 后的正文）
        </div>
        <div
          data-testid="after-strip"
          className="flex h-[46px] items-center border border-[var(--border-default)] bg-[var(--surface)] px-1"
        >
          <TabStrip
            tabs={afterTabs}
            activeTabId={activeAfter}
            sessionId="bot-group:preview"
            onActivate={setActiveAfter}
            onClose={() => {}}
            onReorder={() => {}}
            creationMenu={EMPTY_MENU}
            className="min-h-[45px] flex-1"
            pillVariant="chip"
            addButtonWrapperClassName="h-[30px]"
          />
        </div>
      </section>
    </main>
  );
}

void mountPage({
  render: () => <GroupThreadTabTitlePreview />,
});
