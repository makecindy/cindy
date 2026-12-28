import { messageActionApproval, type GhostHostUiContribution } from '@cindy/plugin-protocol';
import { mountPage, subscription } from '../../ui-page/harness';
import type { UiPageRuntime } from '../../ui-page/harness/types';
import { AssistantMessage } from '@/components/chat/AssistantMessage';
import { MessageStream } from '@/components/chat/MessageStream';
import { PluginUiProvider, usePluginUiMessageCandidates } from '@/cindy-brain/PluginUiContributions';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { pluginUiInterestKey, type PluginActionMessage, type PluginMessageItem, type PluginUiInterest } from '../../../src/shared/pluginUi';
import type { InstalledGhost } from '../../../src/shared/ghost';

setDataOwnerGeneration('fixture-owner');
const contribution: GhostHostUiContribution = {
  id: 'notes', title: '术语注解', tool: 'notes', position: 'message.actions', icon: 'languages', iconOnly: true, messageAccess: 'append',
};
const host = { contributions: [contribution] };
const ghost: InstalledGhost = {
  enabled: true, dir: '/fixture', approval: { state: 'approved', revision: 'one' }, approvedMessageActions: messageActionApproval(host),
  manifest: { schemaVersion: 3, id: 'notes', name: '术语注解', kind: 'chip', version: '1', entry: 'main.js',
    tools: [{ name: 'notes', description: 'Explain terms' }],
    mcpApps: { ui: { resources: [], tools: { notes: { visibility: ['app'] } } }, host } },
};
const session = 'fixture-session';
const content = '每个 Worker 都可以在独立的 **Git worktree** 中工作，避免同时编辑同一份文件。\n\n' +
  '| 阶段 | 负责人 |\n| --- | --- |\n| 实现 | Worker |\n| 代码审查 | Reviewer |';
let epoch = '', revision = 0, visible = false;
let interests: PluginUiInterest[] = [];
function TableReply() {
  const table = '| Task | Owner | Status | Branch | Review | Target |\n|---|---|---|---|---|---|\n' +
    Array.from({ length: 90 }, (_, i) => `| Task ${i + 1} | Worker | Pending | Feature | Reviewer | Desktop |`).join('\n');
  return <main className="h-screen" data-ui-page-subject>
    <MessageStream workingDir="/project" sessionId={session} historyLoaded messages={[
      { clientId: 'question', role: 'user', content: '列出任务进度' },
      { clientId: 'table', role: 'assistant', content: table, turnCompleted: true, assistantPhase: 'final_answer' },
    ]} />
  </main>;
}

function Reply() {
  const pluginUi = usePluginUiMessageCandidates(session);
  return <main className="mx-auto max-w-[740px] p-8 text-foreground" data-ui-page-subject>
    <AssistantMessage workingDir="/project" currentSessionId={session} agentKind="cc" messageClientId="reply"
      pluginUi={pluginUi} content={content} showActionBar createdAt={new Date().toISOString()} />
  </main>;
}

void mountPage({
  route: '/cc-agent/' + session,
  host: {
    agentIsland: { onSessionActivity: subscription('activity') },
    onSelectionContextMenuAddToChat: subscription('selection-context-menu'),
    ghosts: { listSync: () => ({ ghosts: [ghost] }), onChanged: subscription('ghosts') },
    maker: {
      polishWorkingStatus: async () => null,
      getCapabilities: async () => ({ availableModels: [], effortLevels: [], permissionModes: [], fork: { supported: true } }),
      onPluginUiState: subscription('pluginUiState'),
      mcpApps: async (_session: string, request: { op: string; entries: PluginUiInterest[]; epoch: string; input: PluginActionMessage }) => {
        if (request.op === 'native-interest') { epoch = request.epoch; interests = request.entries; return { updates: [] }; }
        const { clientId, blocks, version } = request.input;
        const interest = interests.find(item => item.clientId === clientId && item.sessionId === session && item.id === 'notes');
        if (request.op !== 'plugin-action' || !interest) throw new Error('Unexpected action target');
        visible = !visible;
        const notes = ['同一仓库可以同时检出多个分支，每个分支有自己的工作目录。', '负责实现的成员', '负责检查改动的成员'];
        const publish = (items: PluginMessageItem[], busy = false) => (window as unknown as { __uiPage: UiPageRuntime }).__uiPage.emit?.('pluginUiState', {
          epoch, updates: [{ key: pluginUiInterestKey(interest), revision: ++revision, state: {
            title: visible ? '收起注解' : '术语注解', message: { version, items, busy },
          } }],
        });
        if (!visible) {
          publish([]);
        } else if (clientId === 'table') {
          const rows = blocks.filter(block => block.column === 2 && block.row);
          const show = (count: number) => publish(rows.slice(0, count).map(({ id }) => ({ block: id, text: '待处理', position: 'after' })));
          show(10);
          window.addEventListener('next-batch', () => show(30), { once: true });
        } else {
          const items = blocks.filter(block => block.kind === 'paragraph' || block.column === 1 && block.row)
            .map(({ id }, index) => ({ block: id, text: notes[index], position: 'after' as const }));
          publish(items.slice(0, 1), true);
          const batch = revision;
          window.addEventListener('next-batch', () => { if (batch === revision) publish(items); }, { once: true });
        }
        return {};
      },
    },
  },
  render: ctx => <PluginUiProvider>{ctx.case === 'table' ? <TableReply /> : <Reply />}</PluginUiProvider>,
});
