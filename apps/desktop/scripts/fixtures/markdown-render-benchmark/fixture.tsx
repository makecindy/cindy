import './host';
import { useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { mountPage, subscription } from '../../ui-page/harness';
import { MarkdownRenderer } from '../../../src/renderer/components/chat/MarkdownRenderer';

function Fixture() {
  const [content, setContent] = useState<string | null>(null);
  useEffect(() => {
    (window as any).__markdownBenchmark = {
      mount(value: string) { flushSync(() => setContent(value)); },
    };
    return () => { delete (window as any).__markdownBenchmark; };
  }, []);
  return <main style={{ height: 620, overflow: 'auto', padding: 20 }}>
    <div data-markdown-benchmark>{content !== null && <MarkdownRenderer content={content} workingDir="/fixture" />}</div>
  </main>;
}

void mountPage({
  route: '/fixture-markdown-render',
  host: {
    localDb: undefined,
    maker: undefined,
    appearanceSettings: undefined,
    authHasPersistedSessionHintSync: () => false,
    onUsageSessionSpendChanged: subscription('usage-spend'),
    onSessionAttentionCleared: subscription('attention-cleared'),
    setClassicalReplyStyle: async () => ({ ok: true }),
    setApplicationMenuLocale: async () => {},
    setUpdateRelaunchTheme: async () => {},
    ghosts: { listSync: () => ({ ghosts: [] }), onCardUpdated: subscription('ghost-card') },
  },
  render: () => <Fixture />,
});
