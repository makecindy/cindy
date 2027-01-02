import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { isHiddenPendingQueueClientId, mapVisibleQueueTargetIndex } from '@cindy/maker-shared/queue';
import { REMOTE_EXEC_BACKGROUND_WAKEUP_CLIENT_ID_PREFIX, UI_ACTION_TRIGGER_PREFIX } from '@cindy/maker-shared/synthetic-trigger';
import { useState } from 'react';
import { appendPendingQueueItems } from '../../../src/renderer/components/chat/pendingQueueItems';
import { mountPage } from '../../ui-page/harness';
import { PendingQueueBubble } from '../../../src/renderer/components/chat/PendingQueueBubble';
import { UserMessage } from '../../../src/renderer/components/chat/UserMessage';
import type { QueuedMessage } from '../../../src/renderer/lib/makerChatStore';
function entry(clientId: string, text: string): QueuedMessage {
  return {
    clientId,
    text,
    persistedContent: text,
    chatMessage: { clientId, role: 'user', content: text, isStreaming: false },
    createOpts: {
      agentKind: 'claude-code',
      workingDir: '/fixture',
      model: 'test',
      effort: 'medium',
      permissionMode: 'default',
      userPrompt: '',
      makerMemoryEnabled: false,
      displayReasoning: 'summarized',
    },
  } as QueuedMessage;
}
function Fixture({ letters = false }: { letters?: boolean }) {
  const [queue, setQueue] = useState<QueuedMessage[]>(() => letters ? [
    ...['构建检查', '接口回归', '文档校对'].map((title, index): QueuedMessage => {
      const text = [`${title}已完成。`, ...Array.from({ length: 8 }, (_, i) =>
        `${title}明细 ${i + 1}：已逐项比对输入和输出，结果与预期一致。`)].join('\n');
      return {
        ...entry(`letter-${index}`, text),
        origin: { kind: 'session', senderSessionId: `task-${index}`, senderSessionTitle: title, displayText: text },
      };
    }),
    entry('mine', '请把三项结果汇总给我。'),
  ] : [
    entry('question-reply:answered:fixture', '这条回答只在原问题卡片展示。'),
    {
      ...entry('worker', '复核已完成，请先查看这条结果。'),
      origin: {
        kind: 'session' as const,
        senderSessionId: 'reviewer',
        senderSessionTitle: 'Worker · reviewer',
        displayText: '复核已完成，请先查看这条结果。',
      },
    },
    entry(
      `${REMOTE_EXEC_BACKGROUND_WAKEUP_CLIENT_ID_PREFIX}fixture-job`,
      `${UI_ACTION_TRIGGER_PREFIX}Background command bg_1 exited (exit code 0).`,
    ),
    entry('first', '先检查手机版消息排队的处理逻辑。'),
    entry('second', '再把桌面版的交互对齐：消息显示在对话里，点击「排队中」调整顺序、编辑或取消。'),
  ]);
  const [editing, setEditing] = useState<string | null>(null);
  const visibleIds = new Set(appendPendingQueueItems([], queue.map(item => item.chatMessage), [])
    .map(item => item.type === 'message' ? item.message.clientId : ''));
  const visibleQueue = queue.filter((item) => visibleIds.has(item.clientId));
  return (
    <main className="mx-auto flex max-w-[880px] flex-col gap-4 p-6">
      {visibleQueue.map((entry, visibleIndex) => (
        <PendingQueueBubble pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
          key={entry.clientId}
          entry={entry}
          simplifiedBotConversation={letters}
          index={visibleIndex}
          count={visibleQueue.length}
          editingClientId={editing}
          steeringClientIds={[]}
          editLocks={editing ? [editing] : []}
          interactionLocks={[]}
          onEdit={(entry) => setEditing(entry.clientId)}
          onSteer={async (id) => {
            setQueue((q) => q.filter((e) => e.clientId !== id));
            return true;
          }}
          onRemove={(id) => setQueue((q) => q.filter((e) => e.clientId !== id))}
          onMove={(id, visibleTarget) =>
            setQueue((q) => {
              const currentVisible = q.filter((e) => !isHiddenPendingQueueClientId(e.clientId));
              const target = mapVisibleQueueTargetIndex(q, currentVisible, visibleTarget);
              const from = q.findIndex((e) => e.clientId === id);
              if (from < 0) return q;
              const result = q.filter((e) => e.clientId !== id);
              const insertAt = Math.max(0, Math.min(result.length, target > from ? target - 1 : target));
              result.splice(insertAt, 0, q[from]);
              return result;
            })
          }
        />
      ))}
    </main>
  );
}
function HoldFixture() {
  const [queue, setQueue] = useState<QueuedMessage[]>([
    entry('before-a', '这条按计划先发出。'),
    entry('before-b', '这一条也照常发出，先不动。'),
    entry('stop', '这条先停一下，等你确认再发。'),
    entry('after-a', '这条不受影响，照常按顺序发出。'),
  ]);
  const setHeld = (clientId: string, held: boolean) =>
    setQueue((items) => items.map((item) => {
      if (item.clientId !== clientId) return item;
      if (held) return { ...item, held: true as const };
      const rest = { ...item };
      delete rest.held;
      return rest;
    }));
  return (
    <main className="mx-auto flex max-w-[880px] flex-col gap-4 p-6">
      {queue.map((item, index) => (
        <PendingQueueBubble pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
          key={item.clientId}
          entry={item}
          index={index}
          count={queue.length}
          editingClientId={null}
          steeringClientIds={[]}
          editLocks={[]}
          interactionLocks={[]}
          holdPerMessage
          onHold={(clientId) => setHeld(clientId, true)}
          onReleaseHold={(clientId) => setHeld(clientId, false)}
          onEdit={() => {}}
          onSteer={async () => true}
          onRemove={() => {}}
          onMove={() => {}}
        />
      ))}
    </main>
  );
}

function UnsentFixture({ unconfirmed }: { unconfirmed: boolean }) {
  const [visible, setVisible] = useState(true);
  const old = entry('unsent-first', '把评审记录整理成三条待办。');
  const sent = entry('sent-second', '先核对今天的交付时间。').chatMessage;
  return <main className="mx-auto flex max-w-[880px] flex-col gap-6 p-6">
    {visible && <PendingQueueBubble pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
      entry={{ ...old, isPendingEnqueue: unconfirmed, remoteDelivery: { state: unconfirmed ? 'unconfirmed' : 'failed' } }}
      retainedUnsent={!unconfirmed} index={-1} count={0} editingClientId={null}
      steeringClientIds={[]} editLocks={[]} interactionLocks={[]}
      onEdit={() => {}} onRemove={() => {}} onMove={() => {}}
      onRetryDelivery={() => setVisible(false)} onDiscardDelivery={() => setVisible(false)} />}
    <UserMessage pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} {...sent} workingDir="/fixture" />
  </main>;
}

const missingAttachmentNames: Record<string, string[]> = {
  'attachment-missing': ['季度汇总.xlsx'],
  'attachments-missing': ['季度汇总.xlsx', '界面参考.png', '会议纪要.docx'],
  'attachment-missing-narrow': [`${'quarterly_report_'.repeat(8).slice(0, 115)}.xlsx`],
  'attachments-missing-narrow': ['a', 'b', 'c'].map((name) => `${name}_${'quarterly_report_'.repeat(6)}.xlsx`),
};

const missingCase = (name?: string) => (name ?? '').replace(/^unconfirmed-/, '');

function MissingAttachmentFixture({ names, unconfirmed }: { names: string[]; unconfirmed: boolean }) {
  return <main className="mx-auto flex max-w-[880px] flex-col gap-6 p-6">
    <PendingQueueBubble pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
      entry={{ ...entry('missing', '请根据附件整理一份要点。'), isPendingEnqueue: true,
        remoteDelivery: { state: unconfirmed ? 'unconfirmed' : 'failed', refusal: 'attachmentMissing', missingAttachments: names } }}
      index={0} count={1} editingClientId={null}
      steeringClientIds={[]} editLocks={[]} interactionLocks={[]}
      onEdit={() => {}} onRemove={() => {}} onMove={() => {}}
      onRetryDelivery={() => {}} onDiscardDelivery={() => {}} />
  </main>;
}

void mountPage({
  route: '/sessions/queue-fixture',
  render: (ctx) => missingAttachmentNames[missingCase(ctx.case)]
    ? <MissingAttachmentFixture names={missingAttachmentNames[missingCase(ctx.case)]!} unconfirmed={ctx.case!.startsWith('unconfirmed-')} />
    : ctx.case === 'unsent' || ctx.case === 'unconfirmed' ? <UnsentFixture unconfirmed={ctx.case === 'unconfirmed'} />
    : (ctx.case ?? '').startsWith('hold') ? <HoldFixture /> : <Fixture letters={ctx.case === 'letters'} />,
});
