import { readFileSync } from 'node:fs';
import { ScriptTarget, transpileModule } from 'typescript';
import { describe, expect, it, vi } from 'vitest';

import type { RemoteRunEndedClaim, RemoteRunReadCheckpoint } from '../../remote-agent/controller/readRecovery';

const read: RemoteRunReadCheckpoint = {
  runId: 'run-ended', cursor: 0, nativeId: 'native', deviceId: 'share:fixture', target: 'peer',
};

function load(options: {
  owned?: boolean;
  unclaimed?: boolean;
  suspended?: boolean;
  boundary?: boolean;
  enabled?: boolean;
  shared?: boolean;
  coordinator?: boolean;
}) {
  const source = readFileSync(new URL('../register.ts', import.meta.url), 'utf8');
  const start = source.indexOf('export function recordRemoteRunEnded(');
  const end = source.indexOf('function interruptedRemoteReadProjection(', start);
  if (start < 0 || end < 0) throw new Error('Ended remote run wiring not found');
  const endedRemoteRuns = new Map<string, unknown>();
  const info = vi.fn();
  const bindings = {
    log: { info },
    networkRecoverySuspended: options.suspended === true,
    isAppSessionBoundaryPending: () => options.boundary === true,
    readInterruptedTurnAutoResumeSettings: () => ({ enabled: options.enabled !== false }),
    isSessionSharedTaskActive: () => options.shared === true,
    activeOwnerScopeKey: () => 'owner',
    agentInputCoordinatorHolder: options.coordinator === false ? null : {
      activeTurnRecoveryOwner: (_id: string, reject?: (reason: string) => void) => {
        if (options.owned) return { generation: 1, clientId: 'input' };
        reject?.('no-dispatched-turn');
        return null;
      },
      isUnclaimedRemoteTurn: () => options.unclaimed !== false,
    },
    endedRemoteRuns,
  };
  const body = transpileModule(
    source.slice(start, end).replace('export function', 'function') + '\nreturn recordRemoteRunEnded;',
    { compilerOptions: { target: ScriptTarget.ES2022 } },
  ).outputText;
  const record = new Function(...Object.keys(bindings), body)(...Object.values(bindings)) as
    (sessionId: string, read: RemoteRunReadCheckpoint) => RemoteRunEndedClaim;
  return { record, endedRemoteRuns, info };
}

describe('recordRemoteRunEnded', () => {
  it('keeps the original conversation when the coordinator owns the turn', () => {
    const h = load({ owned: true });
    expect(h.record('task', read)).toBe(true);
    expect(h.endedRemoteRuns.get('task')).toEqual({ scope: 'owner', read });
  });

  it('hands a directly sent turn to the general recovery path', () => {
    const h = load({});
    expect(h.record('task', read)).toBe('unclaimed');
    expect(h.endedRemoteRuns.size).toBe(0);
    expect(h.info).toHaveBeenCalledWith('remote run recovery declined',
      expect.objectContaining({ reason: 'no-dispatched-turn' }));
  });

  it.each([
    { name: 'recovery suspended', suspended: true },
    { name: 'account boundary', boundary: true },
    { name: 'automatic recovery disabled', enabled: false },
    { name: 'inbound shared task', shared: true },
    { name: 'no coordinator', coordinator: false },
    { name: 'pending user input, pause or unfinished turn', unclaimed: false },
  ])('requires the user after $name', options => {
    const h = load(options);
    expect(h.record('task', read)).toBe(false);
    expect(h.endedRemoteRuns.size).toBe(0);
  });
});
