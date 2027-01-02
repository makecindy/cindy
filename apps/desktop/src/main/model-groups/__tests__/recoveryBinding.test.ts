import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { modelGroupCandidateKey, type ModelGroupCandidate, type ModelGroupsConfig } from '../../../shared/modelGroups';
import type { ModelGroupCandidateFacts } from '../pick';
import { createRecoveryModelGroupBindingReader } from '../recoveryBinding';
import {
  bindModelGroupSession,
  readActiveModelGroupBindingForDispatch,
  readModelGroupSessionBinding,
  unbindModelGroupSession,
} from '../sessionBindings';
import { computeModelGroupSwitchOffer } from '../switchOffer';

const fixture = vi.hoisted(() => ({ file: '' }));
vi.mock('../../ownerContext.js', () => ({
  configureOwnerContext: () => {},
  activeDataOwnerId: () => 'fixture',
  ownerScopedPath: () => fixture.file,
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const task = 'task';
const selection = { type: 'route' as const, id: 'coding' };
const recorded: ModelGroupCandidate = { agentKind: 'cc', providerId: 'recorded-source', model: 'recorded-model' };
const running = { source: 'telegram', agentKind: 'codex' as const, providerId: 'spent-source', model: 'old-model', agentDeviceId: null };

let dir = '';
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recovery-binding-'));
  fixture.file = path.join(dir, 'bindings.json');
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const reader = (options: { pending?: boolean; autoSwitch?: boolean } = {}) => createRecoveryModelGroupBindingReader({
  readActive: readActiveModelGroupBindingForDispatch,
  hasPendingSelection: () => options.pending === true,
  isAutoSwitchEnabled: async () => options.autoSwitch !== false,
});

describe('smart routing recovery when the recorded pick is not the running model', () => {
  it('offers an available source from the recorded route after the running one hits its limit', async () => {
    bindModelGroupSession(task, selection, modelGroupCandidateKey(recorded));
    const binding = await reader()(task, running);
    expect(binding).toEqual({ selection, fromRecordedSelection: true });

    const config: ModelGroupsConfig = { routes: [{ id: selection.id, name: 'Coding', strategy: 'order', candidates: [recorded] }] };
    const offer = await computeModelGroupSwitchOffer({
      readBinding: () => readModelGroupSessionBinding(task),
      readSession: async () => running,
      isShared: () => false,
      hasGoal: async () => false,
      config: () => config,
      candidateFacts: async route => route.candidates.map((candidate): ModelGroupCandidateFacts => ({
        available: true, modelName: candidate.model, sourceName: candidate.providerId, windows: null,
      })),
      now: () => 1,
    }, task, {
      visited: new Set(), accountUnavailable: true, recordUnavailable: () => {},
      current: { ...running, effort: null, fastMode: false }, overrideSelection: binding!.selection,
    });
    expect(offer).toMatchObject({ selection, providerId: recorded.providerId, model: recorded.model });
  });

  it('keeps using the matching pick when the recorded route is current', async () => {
    bindModelGroupSession(task, selection, modelGroupCandidateKey(running));
    expect(await reader()(task, running)).toMatchObject({ selection, pickedKey: modelGroupCandidateKey(running) });
  });

  it.each([
    ['the companion currently uses a fixed model', () => {}, {}, { source: 'bot' }],
    ['the task left smart routing', () => { unbindModelGroupSession(task); }, {}, {}],
    ['another choice is waiting for the next message', () => {}, { pending: true }, {}],
    ['automatic switching is off', () => {}, { autoSwitch: false }, {}],
    ['a scheduled run is using its own model', () => {}, {}, { scheduledModelBaseline: JSON.stringify({
      scopeId: 'run', agentKind: 'claude-code', providerId: recorded.providerId, model: recorded.model,
      agentDeviceId: null, effort: null, fastMode: false,
    }) }],
  ])('does not switch by the recorded route when %s', async (_reason, change, options, row) => {
    bindModelGroupSession(task, selection, modelGroupCandidateKey(recorded));
    change();
    expect(await reader(options)(task, { ...running, ...row })).toBeNull();
  });
});
