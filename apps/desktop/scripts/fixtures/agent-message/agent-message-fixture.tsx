import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { mountPage } from '../../ui-page/harness';
import { UserMessage } from '../../../src/renderer/components/chat/UserMessage';
import { toMessageAutomationOrigin } from '../../../src/renderer/lib/messageAutomationOrigin';

const worker = (body: string) => JSON.stringify({ orcaSource: 'worker', content: body });
const longReport = [
  '## 前端改造完成',
  '',
  '已把汇报卡片改成发送方一行加正文预览，主要改动：',
  '',
  '| 文件 | 说明 |',
  '| --- | --- |',
  '| `AgentMessage.tsx` | 发送方一行、细竖线、按高度折叠 |',
  '| `UserMessage.tsx` | 宿主盖章的 Orca 行改走新组件 |',
  '',
  '```ts',
  "const sender = readMessageSender(content, agentMeta);",
  '```',
  '',
  '- 单测 13 项全部通过',
  '- 浅色与深色都已截图核对',
  '- 下一步等 Lead 安排手机实机验收',
].join('\n');

const rows: Array<{ id: string; content: string; origin?: Record<string, unknown> }> = [
  { id: 'own', content: '请各位 Worker 完成后把结果发回来。' },
  { id: 'long', content: worker(longReport), origin: { kind: 'orca', senderLabel: 'frontend', senderSessionId: 'worker-frontend' } },
  { id: 'short', content: worker('文档已更新，**无需额外改动**。'), origin: { kind: 'orca', senderLabel: 'docs', senderSessionId: 'worker-docs' } },
  { id: 'auto', content: worker('[Auto-bridged: worker 已完成，系统自动回传结果]\n\n测试全部通过，覆盖率 92%。'),
    origin: { kind: 'orca', senderLabel: 'qa', senderSessionId: 'worker-qa', autoBridge: true } },
  { id: 'failed', content: worker('[Auto-bridged: worker 异常终止]\n\n用量已达上限，任务停在第 3 步。'),
    origin: { kind: 'orca', senderLabel: 'backend', senderSessionId: 'worker-backend', autoBridge: true } },
  { id: 'batch', content: worker('qa：完成\n\nbackend：完成'),
    origin: { kind: 'orca', senderLabel: 'qa', senderSessionId: 'worker-qa', autoBridge: true, autoBridgeBatchCount: 2 } },
  { id: 'lead', content: JSON.stringify({ orcaSource: 'lead', content: '收到，先合并前端，再看后端。' }),
    origin: { kind: 'orca', senderLabel: 'Lead', senderSessionId: 'lead-task' } },
];

void mountPage({
  route: '/cc-agent/lead-task',
  host: {
    maker: {
      getCapabilities: async () => ({ availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [], fork: { supported: true }, rewind: { supported: true } }),
    },
  },
  render: () => (
    <div className="mx-auto flex max-w-[760px] flex-col gap-6 p-6" data-ui-page-subject>
      {rows.map((row) => (
        <div key={row.id} data-fixture-row={row.id}>
          <UserMessage pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} workingDir="/project" content={row.content}
            sessionId="lead-task" messageClientId={`m-${row.id}`} agentKind="cc"
            automationOrigin={toMessageAutomationOrigin(row.origin)} />
        </div>
      ))}
    </div>
  ),
});
