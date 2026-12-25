import { messageActionApproval, type GhostHostUiContribution } from '@cindy/plugin-protocol';
import { mountPage, subscription } from '../../ui-page/harness';
import type { UiPageRuntime } from '../../ui-page/harness/types';
import { AssistantMessage } from '@/components/chat/AssistantMessage';
import { PluginUiProvider, usePluginUiMessageCandidates } from '@/cindy-brain/PluginUiContributions';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { pluginUiInterestKey, type PluginActionMessage, type PluginUiInterest } from '../../../src/shared/pluginUi';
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
    ghosts: { listSync: () => ({ ghosts: [ghost] }), onChanged: subscription('ghosts') },
    maker: {
      getCapabilities: async () => ({ availableModels: [], effortLevels: [], permissionModes: [], fork: { supported: true } }),
      onPluginUiState: subscription('pluginUiState'),
      mcpApps: async (_session: string, request: { op: string; entries: PluginUiInterest[]; epoch: string; input: PluginActionMessage }) => {
        if (request.op === 'native-interest') { epoch = request.epoch; interests = request.entries; return { updates: [] }; }
        const { clientId, blocks, version } = request.input;
        const interest = interests.find(item => item.clientId === clientId && item.sessionId === session && item.id === 'notes');
        if (request.op !== 'plugin-action' || !interest) throw new Error('Unexpected action target');
        visible = !visible;
        const notes = ['同一仓库可以同时检出多个分支，每个分支有自己的工作目录。', '负责实现的成员', '负责检查改动的成员'];
        const items = visible ? blocks.filter(block => block.kind === 'paragraph' || block.column === 1 && block.row)
          .map(({ id }, index) => ({ block: id, text: notes[index], position: 'after' })) : [];
        (window as unknown as { __uiPage: UiPageRuntime }).__uiPage.emit?.('pluginUiState', {
          epoch, updates: [{ key: pluginUiInterestKey(interest), revision: ++revision, state: {
            title: visible ? '收起注解' : '术语注解', message: { version, items },
          } }],
        });
        return {};
      },
    },
  },
  render: () => <PluginUiProvider><Reply /></PluginUiProvider>,
});
