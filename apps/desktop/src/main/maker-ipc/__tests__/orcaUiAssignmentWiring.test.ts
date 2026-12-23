import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const registerSource = readFileSync(resolve(__dirname, '..', 'register.ts'), 'utf8');
const teamUiSource = readFileSync(resolve(__dirname, '..', 'orcaTeamUiHandlers.ts'), 'utf8');
const commandSource = readFileSync(resolve(__dirname, '..', 'orcaMemberCommandsCore.ts'), 'utf8');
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

const desktopUiBindingStart = registerSource.indexOf('registerOrcaTeamUiHandlers(createElectronIpcHandlerRegistry(),');
const desktopUiBindingEnd = registerSource.indexOf('registerOrcaWorkerControlHandlers(createElectronIpcHandlerRegistry(),', desktopUiBindingStart);
const desktopUiBinding = registerSource.slice(desktopUiBindingStart, desktopUiBindingEnd);

describe('Orca UI assignment wiring', () => {
  it('waits for queryable Lead history before sending the deferred task', () => {
    expect(teamUiSource).toContain('commands.dispatch(lead, worker, task, snapshot, wait)');
    const start = commandSource.indexOf('async function dispatch(');
    const end = commandSource.indexOf('async function disable(', start);
    const handler = commandSource.slice(start, end);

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

  it('binds the desktop IPC handler to its history and duplicate-dispatch guards', () => {
    expect(desktopUiBinding).toContain('waitForLeadHistory: (...args) => orcaUiAssignmentHistoryGate.waitUntilQueryable(...args)');
    expect(desktopUiBinding).toContain('runAssignmentOnce: (...args) => orcaUiAssignmentDispatchClaims.runOnce(...args)');
  });

  it('keeps the Worker resumable and recovers a persisted pending receipt on Lead mount', () => {
    expect(lifecycleSource).toContain('if (normalized.initialTask && !params.deferDelegateTask)');
    expect(lifecycleSource).toContain("entrypoint: 'enable_collab_mode'");
    expect(sessionViewSource).toContain('getRecoverableDeferredUiAssignment({');
    expect(sessionViewSource).toContain("remoteRouteUnavailable: remoteConn !== 'connected'");
    expect(sessionViewSource).toContain('dispatchDeferredUiAssignment(sessionId, undefined).catch');
  });
});

it('routes IPC and MCP team and Worker creation through the Review guard', () => {
  expect(teamUiSource).toContain('registry.handle(MAKER_INVOKE.WORKER_CREATE, commands.create)');
  const workerIpcSource = commandSource.slice(commandSource.indexOf('async function create('));
  const collabHolderSource = registerSource.slice(
    registerSource.indexOf('orcaCollabServiceHolder = {'),
    registerSource.indexOf('// ─── Agent Team heartbeat watcher'),
  );
  const sharedStart = registerSource.slice(
    registerSource.indexOf('const startOrcaTeamForCaller ='),
    registerSource.indexOf('const pluginPermissionRequests ='),
  );

  expect(desktopUiBinding).toContain('assertLead: assertLeadCollabProjectEnabled,');
  expectOrder(workerIpcSource, 'await deps.assertLead(b.leadSessionId);', 'await deps.createWorker(');
  expectOrder(sharedStart, 'await assertLeadCollabProjectEnabled(leadSessionId);',
    'return await startOrcaTeamWithPermissionGate(');
  expectOrder(sharedStart, 'await assertLeadCollabProjectEnabled(leadSessionId);', 'if (savedTeam || persistWorkerPermissionMode === false)');
  expect(collabHolderSource).toContain('startOrcaTeamForCaller(leadSessionId, workerPermissionMode, undefined, undefined, undefined, savedTeam)');
  expect(collabHolderSource).toContain('createWorker: async');
  expect(collabHolderSource).toContain('createWorkerFromTask: async');
  expect(collabHolderSource.match(/await assertLeadCollabProjectEnabled\(/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
});

function expectOrder(source: string, before: string, after: string): void {
  const beforeIndex = source.indexOf(before);
  expect(beforeIndex).toBeGreaterThanOrEqual(0);
  expect(source.indexOf(after)).toBeGreaterThan(beforeIndex);
}
