import assert from 'node:assert/strict';
import test from 'node:test';

import { createModelGroupSessionStart } from '../../../desktop/src/main/model-groups/sessionStart.ts';
import { hostModelGroupSessionStartPorts } from './model-groups.ts';

test('the Host wires the account ports itself: no local account pool means no inherited account', async () => {
  const commits: Array<{ decisionId: string; adopted: unknown }> = [];
  const notes: string[] = [];
  const ports = hostModelGroupSessionStartPorts({
    resolve: async () => ({
      outcome: 'routed',
      decisionId: 'dec-host',
      groupName: 'OpenAI',
      modelName: 'DSH',
      sourceName: 'OpenAI · second@example.com',
      why: 'order',
      quota: null,
      trace: [],
      route: { agentKind: 'acp', providerId: 'acp-plugin:dsh:dsh', accountId: 'second', model: 'dsh-v1' },
    }),
    commit: (decisionId, adopted) => { commits.push({ decisionId, adopted }); },
    bind: () => {},
    writeNote: (_sessionId, note) => { notes.push(note.modelName); },
    t: (key) => key,
    locale: () => 'en',
    locationName: () => 'Host',
    now: () => 0,
    createToken: () => 'tok-host',
  });

  assert.equal(ports.readBoundAccount('s-host', 'acp-plugin:dsh:dsh'), undefined);
  assert.equal(ports.sourceNameFor({
    agentKind: 'acp', providerId: 'acp-plugin:dsh:dsh', model: 'dsh-v1', accountId: 'second',
  }), undefined);

  const start = createModelGroupSessionStart(ports);
  const prepared = await start.prepare('group-host', { keptModelName: 'saved' });
  start.attach('s-host', prepared!.token);
  start.dispatched('s-host', 'user-1');

  assert.deepEqual(commits, [{ decisionId: 'dec-host', adopted: undefined }]);
  assert.deepEqual(notes, ['DSH · OpenAI · second@example.com']);
});
