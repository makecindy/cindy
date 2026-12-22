import assert from 'node:assert/strict';
import type { Control } from './contract.mts';
import { checkHostIdentity } from './window-checks.ts';

export async function completeWhileClosed(input: {
  control: Control;
  before: { hostPid: number; hostStarted: string; hostInstance: string };
  session: string;
  turn: string;
  request: string;
  close(): Promise<unknown>;
  started(pid: number): string | undefined;
}) {
  await input.close();
  const { host } = await input.control({ op: 'status' });
  checkHostIdentity(input.before, host, input.started(input.before.hostPid));
  const reply = await input.control({ op: 'release', request: input.request });
  assert.equal(reply.released, true, 'A4 expected held model request');
  await input.control({ op: 'wait', event: 'turn-committed', session: input.session, turn: input.turn });
}
