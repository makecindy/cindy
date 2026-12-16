import { mountPage } from '../../ui-page/harness';
import { projectAnswersOnly, projectDensityStandard } from '../../../src/renderer/components/chat/answersOnlyProjection';
import type { MessageRenderItem, RenderItem } from '../../../src/renderer/components/chat/messageWorkGroups';
import type { ChatMessage } from '../../../src/renderer/lib/makerChatStore';

function row(clientId: string, role: ChatMessage['role'], label: string, fields: Partial<ChatMessage> = {}): MessageRenderItem {
  return { type: 'message', key: clientId, message: { clientId, role, content: label, ...fields } };
}

function workRow(key: string): RenderItem {
  return { type: 'work_group', key, children: [], isStreaming: false } as RenderItem;
}

const question = row('question', 'user', '帮我把今天的发布说明整理成一页。');
const reply = row('reply', 'assistant', '已整理好一页发布说明。', { replyToClientId: 'question', turnCompleted: true });
const steer = row('steer', 'user', '补一句：截图用浅色模式。', { delivery: 'steer' });
const confirm = row('confirm', 'ask_user', '确认覆盖现有草稿？', { askUserStatus: 'pending' });

// #21053 shape: one question, then machine letters with work rows and receipt bubbles.
const items: RenderItem[] = [question, reply];
for (let i = 0; i < 3; i++) {
  items.push(
    row(`task-${i}`, 'user', `[session] worker-${i} 回报`, { automationOrigin: { kind: 'session' } }),
    workRow(`group-${i}`),
    row(`receipt-${i}`, 'assistant', `worker-${i} 已完成`, { turnCompleted: true }),
  );
}
items.push(steer, row('steer-answer', 'assistant', '好的，改用浅色截图。', { replyToClientId: 'steer', assistantPhase: 'final_answer' }), confirm);

const tiers = {
  minimal: projectAnswersOnly(items, false),
  standard: projectDensityStandard(items, false),
  detailed: items,
} as const;

function RowView({ item }: { item: RenderItem }) {
  if (item.type !== 'message') {
    return (
      <div className="rounded-lg border border-border bg-content-area px-3 py-2 text-sm text-secondary" data-density-row="work">
        ▸ 工作行 {item.key}（可展开）
      </div>
    );
  }
  return (
    <div
      className="rounded-lg border border-border bg-content-area px-3 py-2 text-sm"
      data-density-row={item.message.automationOrigin ? 'machine-letter' : item.message.role}
    >
      <span className="mr-2 text-xs text-secondary">{item.message.role}</span>
      {item.message.content}
    </div>
  );
}

void mountPage({
  route: '/fixture',
  host: {
    restoreDisplayLanguage: async () => {},
    authHasPersistedSessionHintSync: () => false,
    appearanceSettings: undefined,
    setClassicalReplyStyle: async () => {},
    setUpdateRelaunchTheme: async () => {},
    logToMain: () => {},
  },
  render: (ctx) => {
    const tier = String(ctx.data.tier ?? 'minimal') as keyof typeof tiers;
    const rows = tiers[tier];
    return (
      <div data-ui-page-subject data-density-tier={tier} className="flex w-[560px] flex-col gap-2 bg-content-area px-6 py-5">
        <div className="mb-1 text-xs uppercase tracking-wide text-secondary">{tier} density</div>
        {rows.map((item) => <RowView key={item.key} item={item} />)}
      </div>
    );
  },
});
