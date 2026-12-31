import assert from 'node:assert/strict';
import test from 'node:test';
import { routeStandaloneTextEvent } from '../../../desktop/src/main/maker-ipc/sessionEventPreparationSteps.ts';
import { createHostEventPersistence } from './event-persistence.ts';

test('persists the Codex helper notice marker through the Host store', async () => {
  const rows: Array<{ role: unknown; content: unknown; agentMeta?: unknown }> = [];
  const history = createHostEventPersistence({
    isCurrent: () => true,
    publish() {},
    onPersistenceError(error) { throw error; },
    async persistMessage(_sessionId, row) {
      rows.push(row);
      return row as never;
    },
  });
  const notice = {
    type: 'text' as const,
    standaloneText: true as const,
    data: { code: 'CINDY_EXPECTED_HELPER_UNAVAILABLE', text: 'notice', isFinal: true },
  };
  for (const source of ['codex', 'claude-code'] as const) {
    routeStandaloneTextEvent(
      { redactEventForRenderer: (event) => event, agentInputCoordinatorHolder: null },
      { id: 'task' },
      { ...notice, source },
      history.onStandaloneTextEvent,
    );
  }
  await history.drain();
  assert.deepEqual(rows.map(({ role, content, agentMeta }) => ({ role, content, agentMeta })), [
    { role: 'assistant', content: 'notice', agentMeta: { runtimeNotice: 'codex-helper-unavailable' } },
    { role: 'assistant', content: 'notice', agentMeta: null },
  ]);
});
