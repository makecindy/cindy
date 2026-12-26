import React from 'react';
import { mountPage } from '../../ui-page/harness';
import { SessionHistorySearch } from '../../../src/renderer/features/cc-agent/SessionHistorySearch';
import { subscribeChatTaskFocus } from '../../../src/renderer/features/right-sidebar/plugins/background-tasks/chatTaskFocusIntent';

function Subject() {
  const [target, setTarget] = React.useState('');
  React.useEffect(() => subscribeChatTaskFocus((_session, id) => setTarget(id)), []);
  return (
    <main
      data-ui-page-subject
      data-focused-id={target}
      className="relative h-screen bg-[var(--surface)]"
    >
      <SessionHistorySearch sessionId="fixture" />
    </main>
  );
}
void mountPage({ render: () => <Subject /> });
