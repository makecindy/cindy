import './host';
import { useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { mountPage, subscription } from '../../ui-page/harness';
import { ToolCallCard } from '../../../src/renderer/components/chat/ToolCallCard';

declare global {
  interface Window {
    __h5Bridge?: { onResult(callback: (text: string | null) => void): () => void };
    __h5DiscardResult?: boolean;
  }
}

function Fixture() {
  const [result, setResult] = useState<string | null>(null);
  useEffect(() => window.__h5Bridge?.onResult((text) => {
    if (window.__h5DiscardResult) {
      // Transport-only control: acknowledge bytes without retaining the result in React state.
      document.querySelector('main')?.setAttribute('data-h5-result-bytes', String(text?.length ?? 0));
      return;
    }
    flushSync(() => setResult(text));
  }), []);
  return <main data-h5-result-bytes={result?.length ?? 0}
    data-h5-retained-bytes={result?.length ?? 0} style={{ width: 900, padding: 20 }}>
    <ToolCallCard toolName="Bash" toolInput={{ command: 'fixed synthetic output' }}
      summary="Bash(fixed synthetic output)" toolResult={result ?? undefined} />
  </main>;
}

void mountPage({
  route: '/fixture-tool-output-memory',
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
