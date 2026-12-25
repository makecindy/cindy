import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const registerSource = readFileSync(
  resolve(__dirname, '..', 'maker-ipc', 'register.ts'),
  'utf8',
).replace(/\r\n?/g, '\n');

function inputSteerHandlerBody(): string {
  const start = registerSource.search(/ipcMain\.handle\(\s*MAKER_INVOKE\.INPUT_STEER/);
  const next = registerSource
    .slice(start + 1)
    .search(/ipcMain\.handle\(\s*MAKER_INVOKE\.INPUT_STOP/);
  expect(start).toBeGreaterThan(-1);
  expect(next).toBeGreaterThan(-1);
  return registerSource.slice(start, start + 1 + next);
}

describe('device-link INPUT_STEER dedupe wiring', () => {
  it('rechecks duplicate ownership before materialisation and owner activation', () => {
    const body = inputSteerHandlerBody();
    const duplicateCheckAt = body.indexOf('const isKnownSteerDuplicate =');
    const duplicateCalls = [...body.matchAll(/isKnownSteerDuplicate\(\)/g)].map(
      (match) => match.index ?? -1,
    );
    const durableAt = body.indexOf('await remoteInputClientIdWasPersisted', duplicateCheckAt);
    const pendingAt = body.indexOf('const steeringStoredQueueItem =', durableAt);
    const materializeAt = body.indexOf('await materializeQueuedOssAttachmentsDeferred', durableAt);
    const activateAt = body.indexOf(
      'queuedAttachmentOwnership.activateCurrentOwner',
      materializeAt,
    );

    expect(duplicateCheckAt).toBeGreaterThan(-1);
    expect(duplicateCalls).toHaveLength(3);
    expect(duplicateCalls[0]).toBeLessThan(durableAt);
    expect(duplicateCalls[1]).toBeGreaterThan(durableAt);
    expect(duplicateCalls[1]).toBeLessThan(materializeAt);
    expect(pendingAt).toBeGreaterThan(duplicateCalls[1] ?? -1);
    expect(materializeAt).toBeGreaterThan(durableAt);
    expect(duplicateCalls[2]).toBeGreaterThan(materializeAt);
    expect(duplicateCalls[2]).toBeLessThan(activateAt);
    expect(body.slice(duplicateCalls[2], activateAt)).toContain(
      'await materialized.cleanupBeforeAcceptance?.()',
    );
    expect(body.slice(duplicateCalls[2], activateAt)).toContain(
      'await discardSpecificQueuedAttachmentOwnership',
    );
  });
});

it('wires the cancel entry and the takeover rebuild of a companion that moved', () => {
  const body = (from: string, to: string) => registerSource.slice(registerSource.indexOf(from), registerSource.indexOf(to, registerSource.indexOf(from)));
  const entry = body('    MAKER_INVOKE.INPUT_REMOVE,', '\n  );');
  const steps = [
    'const owner = getCurrentDbClientSnapshot();\n      const [companionLink] = await',
    'await assertRemoteInputControlBoundary(sid, remote, opts);\n      const cid',
    'await inputCoordinator.ensureQueueRestored(sid);\n        await agentSwitchPending',
    "if (!owner || owner !== getCurrentDbClientSnapshot()) {\n        throwIpcError('PRECONDITION_FAILED', 'Account changed while canceling queued input');",
    'inputCoordinator.remove(sid, cid, { holdRest: isShadowedCompanionSession(companionLink, isCompanionShadowed) });',
  ].map(step => entry.indexOf(step));
  expect(steps).not.toContain(-1);
  expect(steps).toEqual([...steps].sort((a, b) => a - b));
  expect(entry.slice(steps[3], steps[4])).not.toContain('await');
  const rebuild = body('      rebuildContext: (', '      isTurnActive:');
  expect(rebuild).toContain('rebuildCompanionContext(sessionId, options?.takingOver, {');
  expect(rebuild).toMatch(/restart: \(keepWakeups\) => .*restartBotCanonicalRuntime\(sessionId, .*, keepWakeups\);/);
  expect(body('  async function restartBotCanonicalRuntime(', '  configureBotImLaneRuntime('))
    .toContain('stop(id, { keepQueue: true, pauseQueue: true, resumeOnUserInput: true, keepWakeups });');
});
