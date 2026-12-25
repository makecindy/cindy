import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { mountPage } from '../../ui-page/harness';
import { WorkGroupBlock, type WorkGroupChild } from '../../../src/renderer/components/chat/WorkGroupBlock';
import type { ChatMessage } from '../../../src/renderer/lib/makerChatStore';

const tool = (id: string, toolName: string, toolInput: Record<string, unknown>): ChatMessage =>
  ({ clientId: id, role: 'tool_use', content: '', toolUseId: id, toolName, toolInput } as ChatMessage);
const thought = (id: string, content: string): ChatMessage => ({ clientId: id, role: 'thinking', content } as ChatMessage);

const reads = ['src/workActivityProjection.ts', 'src/historyWorkLines.ts', 'src/WorkGroupBlock.tsx', 'src/globals.css']
  .map((path, index) => tool(`read-${index}`, 'Read', { file_path: `/repo/${path}` }));
const testRun = tool('test-run', 'Bash', { command: 'pnpm test', description: 'Run the unit tests' });

function children(kind: string): WorkGroupChild[] {
  const settled = (ids: string[]) => new Map(ids.map((id) => [id, 'ok']));
  if (kind === 'parallel-slow') {
    const calls = [testRun, ...reads];
    return [{ kind: 'tools', key: 'tools', toolCalls: calls, resultMap: settled(reads.map((read) => read.clientId)), settledIds: new Set() }];
  }
  if (kind === 'serial-tool') {
    const calls = [...reads, testRun];
    return [{ kind: 'tools', key: 'tools', toolCalls: calls, resultMap: settled(reads.map((read) => read.clientId)), settledIds: new Set() }];
  }
  return [
    { kind: 'tools', key: 'tools', toolCalls: reads, resultMap: settled(reads.map((read) => read.clientId)), settledIds: new Set() },
    { kind: 'thinking', key: 'think', message: thought('think', 'Checking why the **slow** test still runs before editing the preview') },
  ];
}

void mountPage({
  route: '/fixture',
  render: (ctx) => (
    <div data-ui-page-subject className="w-[560px] bg-content-area px-6 py-5"
      style={typeof ctx.data.accent === 'string' ? { ['--accent-emphasis' as string]: ctx.data.accent } : undefined}>
      <WorkGroupBlock pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} blockId={`work:${ctx.case}`} isStreaming
        startedAtMs={Date.now() - 42_000} childItems={children(String(ctx.data.kind))} />
    </div>
  ),
});
