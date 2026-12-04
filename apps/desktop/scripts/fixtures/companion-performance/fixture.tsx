import './host';
import { useEffect } from 'react';
import { Route, Routes, useNavigate } from 'react-router-dom';
import { AppFrame, mountPage } from '../../ui-page/harness';
import type { UiPageRuntime } from '../../ui-page/harness/types';
import { BotSessionView } from '../../../src/renderer/features/bots/BotSessionView';
import { WorktreeProvider } from '../../../src/renderer/contexts/WorktreeContext';
import { PrRefsProvider } from '../../../src/renderer/contexts/PrRefsContext';
import { makerChatStore } from '../../../src/renderer/lib/makerChatStore';
import { firstLine, sessionId, workload } from './data';

type FixtureTarget = 'alpha' | 'beta';

makerChatStore.initGlobalListeners({ ownsRemoteAuthRetry: false, ownsRemoteListCache: false });
const incrementText = (index: number) => `Fixture live increment ${index}. **Fixed text**.\n\n`;

function Controls() {
  const navigate = useNavigate();
  useEffect(() => {
    const runtime = (window as unknown as { __uiPage: UiPageRuntime }).__uiPage;
    const emit = runtime.emit;
    if (!emit) throw new Error('Synthetic host event channel is unavailable');
    const api = {
      workload,
      close: () => navigate('/fixture'),
      open: (target: FixtureTarget) => navigate(`/bots/${target}/session/${sessionId(target)}`),
      lastLine: (target: FixtureTarget) => firstLine(target, workload.historyRows),
      emit: (index: number, isFinal: boolean) => emit('maker-event', {
        sessionId: sessionId('beta'), persistId: 'fixture-live-reply',
        event: {
          source: 'codex', type: 'text',
          data: isFinal
            ? { text: Array.from({ length: index }, (_, i) => incrementText(i + 1)).join(''), isFinal: true, isFullText: true }
            : { text: incrementText(index), isFinal: false },
        },
      }),
      finish: () => emit('maker-event', {
        sessionId: sessionId('beta'), event: { source: 'codex', type: 'done', data: {} },
      }),
    };
    Object.assign(window, { __companionPerformance: api });
    return () => { Reflect.deleteProperty(window, '__companionPerformance'); };
  }, [navigate]);
  return null;
}

void mountPage({
  route: '/fixture',
  render: () => (
    <WorktreeProvider>
      <PrRefsProvider>
        <AppFrame>
          <Controls />
          <Routes>
            <Route path="/fixture" element={null} />
            <Route path="/bots/:botId/session/:sessionId" element={<BotSessionView />} />
          </Routes>
        </AppFrame>
      </PrRefsProvider>
    </WorktreeProvider>
  ),
});
