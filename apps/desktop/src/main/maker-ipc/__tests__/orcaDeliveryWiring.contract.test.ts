import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('Orca delivery authority wiring', () => {
  const here = resolve(__dirname, '..');
  const register = readFileSync(resolve(here, 'register.ts'), 'utf8');
  const service = readFileSync(resolve(here, 'orcaTeamService.ts'), 'utf8');

  it('injects the delivery guard into the Orca team service', () => {
    expect(register).toMatch(
      /captureDeliveryAuthority:\s*\(leadSessionId, startup\)\s*=>\s*captureOrcaDeliveryAuthority\(leadSessionId, startup\)/,
    );
  });

  it('uses the delivery guard at acceptance and at deferred acknowledgement', () => {
    const acceptance = service.match(/function createWorkerDispatchAcceptance\([\s\S]*?\n  \}\r?\n/)?.[0] ?? '';
    const dispatch = service.match(/async function dispatchResolvedWorker\([\s\S]*?\n  \}\r?\n/)?.[0] ?? '';
    expect(dispatch).toMatch(
      /createWorkerDispatchAcceptance\(\s*target,\s*link,\s*params\.assertDeliveryCurrent\s*\?\?\s*params\.assertCurrent,?\s*\)/,
    );
    const onAccepted = acceptance.slice(acceptance.indexOf('const onAccepted = async'));
    const guarded = onAccepted.split('await assertAcceptedCurrent?.();');
    expect(guarded).toHaveLength(3);
    expect(guarded[1]).toContain('await withWorkerTransition(');
    expect(guarded[1]).toContain('await markPendingReady(');
    expect(service).toMatch(
      /assertDeliveryCurrent:\s*await deps\.captureDeliveryAuthority\?\.\(link\.leadSessionId, params\.hostContinuation \? true : undefined\)/,
    );
    expect(service.match(/captureDeferredAuthority\(params\.callerLeadSessionId, opts\)/g)).toHaveLength(3);
  });
});

describe('Orca direct dispatch persistence wiring', () => {
  const here = resolve(__dirname, '..');
  const register = readFileSync(resolve(here, 'register.ts'), 'utf8');
  const dispatcher = readFileSync(resolve(here, 'orcaInterAgentDispatcher.ts'), 'utf8');

  it('routes every direct user row through the durable writer', () => {
    expect(register.match(/await persistUserTurnMessage\(/g) ?? []).toHaveLength(2);
    expect(register).toMatch(
      /createDbMessage:\s*\(sessionId, message\)\s*=>\s*persistUserTurnMessage\(sessionId, message\)/,
    );
    expect(register).toMatch(/persistUserTurnMessage = createUserMessageDurably;/);
  });

  it('persists direct dispatch through the injected writer only', () => {
    expect(dispatcher).toMatch(/await deps\.createDbMessage\(session\.id, \{/);
    expect(dispatcher).not.toMatch(/\bcreateMessage\(/);
  });
});
