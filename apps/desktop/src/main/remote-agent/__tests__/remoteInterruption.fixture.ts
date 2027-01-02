import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { createRemoteAgentHandle, type RemoteAgentHandleController } from '../controller/proxyHandle';
import type { RemoteAgentPoller } from '../controller/poller';
import { RemoteAgentRunClient } from '../controller/runClient';
import { ExecutorWorkspace } from '../executor/workspace';

export async function remoteInterruption(cause: 'native' | 'manual' | 'shared-permission-changed'):
  Promise<{ message: string; reason: string }> {
  const deliver = (item: unknown) => client.onData(Buffer.from(JSON.stringify(item) + '\n'), false);
  const client = new RemoteAgentRunClient(randomUUID(), {
    invoke: async (args: unknown[], options?: { beforeDispatch?: () => void }) => {
      options?.beforeDispatch?.();
      const request = args[0] as { op: string; callId: string };
      if (request.op === 'call') deliver({ t: 'result', callId: request.callId, ok: true });
      if (request.op === 'close') deliver({ t: 'closed', reason: 'closed' });
      return {};
    },
    unregister() {},
  } as unknown as RemoteAgentPoller, {
    onEvent: event => controller.onEvent(event), onState: state => controller.onState(state),
    onClosed: (reason, error) => controller.onClosed(reason, error?.message, client.runId),
    onRequest: async () => ({ type: 'callback' }), onWs() {},
  }, randomUUID);
  const controller: RemoteAgentHandleController = createRemoteAgentHandle({ client,
    started: { id: 'sdk-fixture', agentKind: 'codex', model: 'fixture', shadowDir: '', methods: [], state: {} },
    workspace: new ExecutorWorkspace({ workingDir: os.tmpdir() }),
    recordApproval() {}, newId: randomUUID, dispose: async () => undefined, sendDiagnosticHop: 'local-to-host',
  });
  await controller.handle.send({ type: 'user', content: 'work' });
  const closing = cause === 'shared-permission-changed'
    ? controller.handle.close({ reason: 'account-boundary', sharedAccessEnd: cause } as Parameters<typeof controller.handle.close>[0])
    : controller.onInterrupted({ reason: 'missing', runId: client.runId, endedRun: cause });
  for await (const event of controller.handle.events()) {
    if (event.type !== 'error') continue;
    await closing;
    if (cause !== 'shared-permission-changed') await controller.handle.close();
    return event.data as { message: string; reason: string };
  }
  throw new Error('The remote handle ended without reporting the interruption');
}
