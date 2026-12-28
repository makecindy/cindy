import { mountPage } from '../../ui-page/harness';
import { RestoredQuestionsBar } from '../../../src/renderer/components/chat/RestoredQuestionsBar';

const questions = [
  { question: '这次发布要不要同时更新 iOS 和 Android？', header: '发布范围', options: [{ label: '两端一起', description: '同一天发布' }, { label: '先发 iOS', description: 'Android 下周跟进' }] },
  { question: '测试环境的旧数据要保留吗？', header: '数据', options: [{ label: '保留', description: '方便对比' }, { label: '清空', description: '从头验证' }] },
  { question: '发布说明用哪种语气？', header: '文案', options: [{ label: '简洁', description: '只列要点' }, { label: '详细', description: '附操作步骤' }] },
];
const rows = questions.map((question, index) => ({
  id: `m${index}`,
  clientId: `card-${index}`,
  sessionId: 'fixture-session',
  role: 'ask_user',
  content: { requestId: `request-${index}`, questions: [question], status: 'cancelled', delivery: 'async', answers: null },
  createdAt: new Date(Date.UTC(2026, 11, 27, 13, 5 + index * 7)).toISOString(),
}));
const noop = () => {};

void mountPage({
  host: (ctx) => {
    const count = Number(ctx.data.cards ?? 0);
    const cards = rows.slice(3 - count).map((row) => ({ clientId: row.clientId, requestId: row.content.requestId, until: Date.now() + 3_600_000 }));
    return {
      agentIsland: {
        listRestoredQuestionCards: async () => cards.length ? { batch: 'fixture-batch', cards } : null,
        dismissRestoredQuestions: async () => true,
        onRestoredAwaitingQuestionsChanged: () => noop,
      },
      localDb: { messages: { aroundClientId: async (_sessionId: string, clientId: string) => rows.filter((row) => row.clientId === clientId) } },
      logToMain: noop,
    };
  },
  render: (ctx) => (
    <main className="mx-auto flex h-screen w-full max-w-[720px] min-w-0 flex-col justify-end p-4">
      <div className="relative mx-auto flex w-full min-h-0 flex-col items-center gap-2.5">
        <RestoredQuestionsBar sessionId="fixture-session" liveQuestionActive={ctx.data.live === true} />
        <div data-testid="fixture-composer" className="h-24 w-full shrink-0 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]" />
      </div>
    </main>
  ),
});
