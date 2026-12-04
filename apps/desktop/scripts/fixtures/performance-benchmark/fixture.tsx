import './host';
import { useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { mountPage, subscription } from '../../ui-page/harness';
import { AssistantMessage } from '../../../src/renderer/components/chat/AssistantMessage';
import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';

(window as any).__threadRoot = { messages: [] };
const TEXT = '### Fixed performance fixture\n\nThis synthetic response uses the real message renderer. **Stable content**, `inline code`, and a list:\n\n- First observation\n- Second observation\n';
function Fixture() {
  const [count, setCount] = useState(0);
  const [delta, setDelta] = useState('');
  const [streaming, setStreaming] = useState(false);
  useEffect(() => {
    (window as any).__performanceFixture = {
      mount(n: number) { flushSync(() => { setCount(n); setDelta(''); setStreaming(false); }); },
      stream(value: string, active: boolean) { flushSync(() => { setCount(1); setDelta(value); setStreaming(active); }); },
      unmount() { flushSync(() => setCount(0)); },
    };
    return () => { delete (window as any).__performanceFixture; };
  }, []);
  return <main data-perf-scroll style={{ height: 620, overflow: 'auto', padding: 20 }}>
    {Array.from({ length: count }, (_, i) => <div key={i} data-perf-message>
      <AssistantMessage pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} workingDir="/fixture"
        content={delta || `${TEXT}\nMessage ${i + 1}`} isStreaming={streaming}
        currentSessionId="performance-fixture" messageClientId={`fixture-${i}`}
        showActionBar={false} simplifiedBotConversation />
    </div>)}
  </main>;
}
void mountPage({
  route: '/fixture-performance',
  host: {
    // Explicitly absent optional desktop services: this fixture measures the
    // message renderer, without a session database, account, or model runtime.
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
