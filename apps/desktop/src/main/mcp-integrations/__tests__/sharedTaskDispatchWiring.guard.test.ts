import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

describe('shared session dispatch wiring', () => {
  const source = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');

  it('routes every cross-session send through the guest delegation check or the owner dispatch', () => {
    const providers = source('../mcp-providers.ts');
    expect(providers).toContain('sendToSession: guardSharedTaskDispatch(params => params.dispatcherSessionId,');
    expect(providers).toContain('sendToRemoteSession: guardSharedTaskDispatch(params => params.dispatcherSessionId,');
    expect(providers).toContain('sendToSharedTask: runAgentDispatchAsOwner(params => params.context.sessionId,');
    expect(providers).toContain('accountScoped: !isSharedGuestTurnActive(sessionId) && (lane ? lane.requesterIsOwner : isActiveInputAccountScoped(sessionId)),');
  });

  it('starts Agent runtimes without the identity of the shared session guest whose message caused the start', () => {
    expect(source('../../maker-ipc/register.ts')).toContain('session = await runOutsideSharedTaskInvokeContext(() => handoff && o.id ? withSharedReconnectHandoff(');
  });
});
