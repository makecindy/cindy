import type { TestContext } from 'node:test';
import { mock } from 'node:test';
import { migrationScope } from '../../../desktop/src/main/task-migration/journal.js';
import { taskCopyHost } from './taskCopyHost.js';
import { startCopyLink } from './taskCopyLive.js';

// A second Host process with its own profile and device identity, receiving copies through the real B2 receiver.
const [url] = process.argv.slice(2);
if (!process.send || !url) throw new Error('relay url missing');
const steps: Array<() => unknown> = [];
const context = { after: (step: () => unknown) => { steps.push(step); }, mock } as unknown as TestContext;
let link: Awaited<ReturnType<typeof startCopyLink>> | undefined;
const f = await taskCopyHost(context, {}, { deviceId: 'peer', remote: 'self', taskLink: () => link });
link = await startCopyLink(f.profile, 'peer', url, f.state);
let rollback = false;
const tx = f.client.tx.bind(f.client);
f.client.tx = (async (name: string, input: unknown, transfer?: unknown[], check?: () => void) => {
  if (rollback && name === 'session.importShare') {
    rollback = false;
    f.hold();
    f.state.held = false;
  }
  return tx(name, input, transfer, check);
}) as typeof f.client.tx;

process.on('message', (message: { op: string; id?: string }) => {
  if (message.op === 'rollback-next-import') rollback = true;
  if (message.op === 'inspect') {
    const record = message.id ? migrationScope().readIncoming(message.id) : null;
    const rows = f.raw.prepare(`SELECT s.id, s.working_dir AS workingDir,
      (SELECT group_concat(m.content, ' ') FROM messages m WHERE m.session_id = s.id) AS content
      FROM sessions s WHERE s.agent_kind = 'acp'`).all();
    process.send!({ op: message.op, rows, stage: record?.stage ?? null, commitPending: record?.commitPending ?? null });
    return;
  }
  process.send!({ op: message.op });
});
process.once('disconnect', async () => {
  await link?.stop();
  while (steps.length) await steps.pop()!();
  process.exit(0);
});
process.send({ op: 'ready', pid: process.pid });
