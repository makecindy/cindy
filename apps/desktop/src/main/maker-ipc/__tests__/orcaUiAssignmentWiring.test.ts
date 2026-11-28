import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const registerSource = readFileSync(resolve(__dirname, '..', 'register.ts'), 'utf8');
const teamUiSource = readFileSync(resolve(__dirname, '..', 'orcaTeamUiHandlers.ts'), 'utf8');
const lifecycleSource = readFileSync(resolve(__dirname, '..', 'orcaLifecycleService.ts'), 'utf8');
const sessionViewSource = readFileSync(
  resolve(
    __dirname,
    '..',
    '..',
    '..',
    'renderer',
    'features',
    'cc-agent',
    'CCAgentSessionView.tsx',
  ),
  'utf8',
);

describe('Orca UI assignment wiring', () => {
  it('waits for queryable Lead history before sending the deferred task', () => {
    const start = teamUiSource.indexOf('MAKER_INVOKE.WORKER_DISPATCH_UI_ASSIGNMENT');
    const end = teamUiSource.indexOf('MAKER_INVOKE.SESSION_DISABLE_ORCA', start);
    const handler = teamUiSource.slice(start, end);

    const wait = handler.indexOf('deps.waitForLeadHistory(');
    const claim = handler.indexOf('deps.runAssignmentOnce(');
    const dispatch = handler.indexOf('deps.sendToWorker({');
    expect(start).toBeGreaterThan(-1);
    expect(wait).toBeGreaterThan(-1);
    expect(claim).toBeGreaterThan(wait);
    expect(dispatch).toBeGreaterThan(claim);
    expect(handler).toContain('buildUiAssignmentInitialTask({');
  });

  it('queries user rows after the handoff snapshot and observes durable persistence', () => {
    const gateStart = registerSource.indexOf(
      'const orcaUiAssignmentHistoryGate = createOrcaUiAssignmentHistoryGate({',
    );
    const gateEnd = registerSource.indexOf('const orcaLifecycleService', gateStart);
    const gate = registerSource.slice(gateStart, gateEnd);
    expect(gate).toContain('fromMs: snapshotBeforeMs');
    expect(gate).toContain("roles: ['user']");
    expect(lifecycleSource).toContain('uiAssignmentSnapshotBeforeMs: Date.now()');
    expect(registerSource).toContain(
      'orcaUiAssignmentHistoryGate.notifyUserMessagePersisted(sessionId);',
    );
    expect(registerSource).toContain(
      'const orcaUiAssignmentDispatchClaims = createOrcaUiAssignmentDispatchClaims();',
    );
  });

  it('keeps the Worker resumable and recovers a persisted pending receipt on Lead mount', () => {
    expect(lifecycleSource).toContain('if (normalized.initialTask && !params.deferDelegateTask)');
    expect(lifecycleSource).toContain("entrypoint: 'enable_collab_mode'");
    expect(sessionViewSource).toContain('getRecoverableDeferredUiAssignment({');
    expect(sessionViewSource).toContain("remoteRouteUnavailable: remoteConn !== 'connected'");
    expect(sessionViewSource).toContain('dispatchDeferredUiAssignment(sessionId, undefined).catch');
  });
});
