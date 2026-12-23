import React from 'react';
import { ctx, mountPage } from '../../ui-page/harness';
import { SessionHistorySearch } from '../../../src/renderer/features/cc-agent/SessionHistorySearch';
import { subscribeChatTaskFocus } from '../../../src/renderer/features/right-sidebar/plugins/background-tasks/chatTaskFocusIntent';

function MatchBodies() {
  return (
    <div data-scroll-container="" data-fixture-history-viewport className="h-full w-72 overflow-y-auto p-4">
      <article data-message-client-id="client-48">
        <div data-selection-quote-body>
          <p>Morning observatory report.</p>
          <div className="h-[520px]" />
          <p>Inspect the <strong>observatory</strong> archive.</p>
          <div className="h-[520px]" />
          <p>Finish the observatory review.</p>
        </div>
      </article>
      <article data-message-client-id="client-21">
        <div data-selection-quote-body>
          <p>Night observatory request.</p>
          <div className="h-[520px]" />
          <p>Archive the observatory notes.</p>
        </div>
      </article>
      <div className="h-64" />
    </div>
  );
}

function Subject() {
  const [target, setTarget] = React.useState('');
  React.useEffect(() => subscribeChatTaskFocus((_session, id) => setTarget(id)), []);
  return (
    <main
      data-ui-page-subject
      data-focused-id={target}
      className="relative h-screen bg-[var(--surface)]"
    >
      {ctx.case === 'body-matches' && <MatchBodies />}
      <SessionHistorySearch sessionId="fixture" />
    </main>
  );
}
void mountPage({ render: () => <Subject /> });
