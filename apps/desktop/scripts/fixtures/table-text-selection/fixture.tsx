import { useEffect, useRef, useState } from 'react';
import { mountPage, subscription } from '../../ui-page/harness';
import { MessageStream } from '../../../src/renderer/components/chat/MessageStream';
import { AssistantMessage } from '../../../src/renderer/components/chat/AssistantMessage';
import { SelectionQuoteButton } from '../../../src/renderer/components/chat/SelectionQuoteButton';
import { copyChatSelection } from '../../../src/renderer/components/chat/chatSelectionClipboard';
import { getDraft, subscribeDraftContent } from '../../../src/renderer/lib/composerDraftStore';
import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '../../../src/renderer/cindy-brain/PluginUiContributions';

function Fixture({ content, multiple }: { content: string; multiple: boolean }) {
  const container = useRef<HTMLDivElement>(null);
  const [draft, setDraft] = useState('');
  useEffect(() => subscribeDraftContent('table-selection', () => {
    setDraft(JSON.stringify(getDraft('table-selection')?.text) ?? '');
  }), []);
  const messages = multiple ? ['上一条消息正文：跨消息起点。', content, '下一条消息正文：跨消息终点。'] : [content];
  return <main className="p-6">
    <div ref={container} onCopy={copyChatSelection} data-scroll-container className="space-y-3">
      {messages.map((body, index) => <section key={index} data-copy-message={body === content ? 'table' : index === 0 ? 'previous' : 'next'}>
        <AssistantMessage pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} workingDir="/project"
          currentSessionId="table-selection" messageClientId={`table-selection-${index}`}
          content={body} agentKind="cc" showActionBar allowPrivilegedLinks={false} />
      </section>)}
    </div>
    <SelectionQuoteButton sessionId="table-selection" containerRef={container} />
    <textarea aria-label="Paste target" data-ui-page-control />
    <output data-ui-page-control data-quote-draft>{draft}</output>
  </main>;
}

mountPage({
  route: '/cc-agent/table-selection',
  host: {
    onSelectionContextMenuAddToChat: subscription('selection-context-menu.add-to-chat'),
    agentIsland: { onSessionActivity: subscription('activity') },
    maker: {
      polishWorkingStatus: async () => null,
      getCapabilities: async () => ({ availableModels: [], fork: { supported: false }, rewind: { supported: false } }),
    },
  },
  render: ctx => ctx.case === 'consecutive-copy' ? (
    <main className="flex h-screen flex-col">
      <div className="min-h-0 flex-1">
        <MessageStream workingDir="" historyLoaded sessionId="consecutive-copy"
          messages={[{ clientId: 'two-paragraphs', role: 'assistant', content: '乙丙\n\n夏秋', turnCompleted: true }]} />
      </div>
      <textarea aria-label="Paste target" />
    </main>
  ) : <Fixture content={ctx.data.content} multiple={ctx.case === 'multiple-messages'} />,
});
