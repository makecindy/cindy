import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { validateGhostManifest, type InstalledGhost } from '../../../shared/ghost.js';
import { readForgeSimulationInstall, simulateForgePlugin } from '../forgeSimulation.js';
import type { PluginInstanceRecord } from '../pluginInstanceRegistry.js';

const fixture = new URL('../../../../resources/system-skills/cindy-plugin-creator/references/examples/forge-simulation/', import.meta.url);
const read = (name: string) => JSON.parse(readFileSync(new URL(name, fixture), 'utf8'));
const parsed = validateGhostManifest(read('ghost.json'));
if (!parsed.ok) throw new Error(parsed.reason);

const instanceId = '_ns__local__forge-simulation-example';
const revision = '00000000-0000-4000-8000-000000000001';
const approved: InstalledGhost = {
  manifest: parsed.manifest, dir: '/fixture/_ns/local/forge-simulation-example',
  namespace: 'local', namespaceState: 'confirmed', instanceKey: instanceId,
  enabled: true, approval: { state: 'approved', revision },
  approvedControlPoints: ['will-schedule-run'],
};
const event = read('event.json');
const point = read('control-point.json');

afterEach(() => vi.useRealTimers());

// Active memory search always returns allow on errors, so action alone
// cannot distinguish an intentional reply from gateway degradation.
it.each([
  ['explicit allow', { action: 'allow' }, false],
  ['unsupported verdict', { action: 'block' }, true],
  ['deadline', 'timeout', true],
] as const)('reports memory search %s', async (_name, reply, failure) => {
  const ghost: InstalledGhost = { ...approved, manifest: { ...approved.manifest, subscribe: { hooks: ['will-search-memory'] } } };
  vi.useFakeTimers();
  const pending = simulateForgePlugin({
    instanceId, scenario: { kind: 'control-point', name: 'will-search-memory', data: { query: 'Example', limit: 1 }, reply },
  }, { isCurrent: () => true, readInstall: () => ghost });
  await vi.runAllTimersAsync();
  await expect(pending).resolves.toMatchObject({ ok: true, wouldDeliver: true, resultType: 'allow', failure, timedOut: reply === 'timeout' });
});

it.each([
  ['codex', 'allow', 'allow', true],
  ['codex', 'block', 'deny', true],
  ['codex', 'skip-optimization', 'skip-optimization', true],
  ['pi', 'skip-optimization', 'tool', false],
] as const)('reports host tool result validation for %s with %s policy', async (engine, onFailure, resultType, failure) => {
  const ghost: InstalledGhost = { ...approved, manifest: { ...approved.manifest, subscribe: { hooks: ['did-tool-result'] } } };
  await expect(simulateForgePlugin({
    instanceId, scenario: {
      kind: 'control-point', name: 'did-tool-result', onFailure,
      data: { engine, toolName: 'ExampleTool', input: {}, result: 'sample' },
      reply: { action: 'tool', tool: { result: { content: [] } } },
    },
  }, { isCurrent: () => true, readInstall: () => ghost })).resolves.toMatchObject({ ok: true, resultType, failure });
});

// Unit: the Forge report identifies where a simulated tool outcome failed
// even when different failures produce the same native decision.
it.each([
  ['host validation rejection', { action: 'tool', tool: { input: {} } }, 'deny', true],
  ['timeout', 'timeout', 'allow', true],
] as const)('reports %s through the tool lifecycle', async (_name, reply, resultType, failure) => {
  const ghost: InstalledGhost = { ...approved, manifest: { ...approved.manifest, subscribe: { hooks: ['will-tool-call'] } } };
  const data = { engine: 'claude-code', toolName: 'ExampleTool', input: {} } as const;
  const scenario = { kind: 'control-point', name: 'will-tool-call', data } as const;
  const deps = { isCurrent: () => true, readInstall: () => ghost };
  vi.useFakeTimers();
  const pending = simulateForgePlugin({ instanceId, scenario: { ...scenario, reply } }, deps);
  await vi.runAllTimersAsync();
  await expect(pending).resolves.toMatchObject({ ok: true, wouldDeliver: true, resultType, failure, timedOut: reply === 'timeout' });
});

it('reports a rejected tool verdict as a failed denial', async () => {
  const ghost: InstalledGhost = { ...approved, manifest: { ...approved.manifest, subscribe: { hooks: ['will-tool-call'] } } };
  const data = { engine: 'claude-code', toolName: 'ExampleTool', input: {} } as const;
  const scenario = { kind: 'control-point', name: 'will-tool-call', data } as const;
  const deps = { isCurrent: () => true, readInstall: () => ghost };
  await expect(simulateForgePlugin({ instanceId, scenario: { ...scenario, reply: { action: 'skip' } } }, deps))
    .resolves.toMatchObject({ ok: true, wouldDeliver: true, resultType: 'deny', failure: true });
  await expect(simulateForgePlugin({ instanceId, scenario: { ...scenario, reply: { action: 'tool', tool: { decision: 'deny' } } } }, deps))
    .resolves.toMatchObject({ ok: true, wouldDeliver: true, resultType: 'deny', failure: false });
});

// Value: the Forge tool uses the production gateway and runtime policy with a
// synthetic transport. Existing gateway tests have no Forge installation fence.
// Minimum failure: a valid Forge sample is not delivered or an unapproved point is
// delivered. Tier: unit, one recipient and memory-only data.
it('predicts buffered event delivery and applies an approved control result', async () => {
  const deps = { isCurrent: () => true, readInstall: vi.fn(() => approved) };
  await expect(simulateForgePlugin({ instanceId, scenario: { ...event, runtime: 'asleep' } }, deps))
    .resolves.toMatchObject({ ok: true, wouldDeliver: true, resultType: 'none' });
  expect(deps.readInstall).toHaveBeenCalledTimes(3);
  await expect(simulateForgePlugin({ instanceId, scenario: point }, deps))
    .resolves.toMatchObject({ ok: true, wouldDeliver: true, resultType: 'skip', failure: false });
  await expect(simulateForgePlugin({ instanceId, scenario: point }, {
    ...deps, readInstall: () => ({ ...approved, approvedControlPoints: [] }),
  })).resolves.toMatchObject({ ok: true, wouldDeliver: false, resultType: 'block', failure: true });
});

// Value: a default-on plugin must not obtain a task's explicit blocking
// privilege through simulation. Minimum input: the same deny in both modes.
// Tier: unit, reuses the native tool-result guard without running an engine.
it('applies a native tool denial only when the synthetic task selected the plugin', async () => {
  const optimizations: InstalledGhost = {
    ...approved, approvedRuntimeDefaultOn: true,
    manifest: { ...approved.manifest, subscribe: { defaultOn: true, hooks: ['did-tool-result'] } },
  };
  const deps = { isCurrent: () => true, readInstall: () => optimizations };
  const scenario = {
    kind: 'control-point', name: 'did-tool-result',
    data: { engine: 'claude-code', toolName: 'ExampleTool', input: {}, result: 'sample' },
    reply: { action: 'tool', tool: { decision: 'deny' } },
  } as const;
  await expect(simulateForgePlugin({ instanceId, scenario }, deps))
    .resolves.toMatchObject({ ok: true, wouldDeliver: true, resultType: 'deny' });
  await expect(simulateForgePlugin({ instanceId, scenario: { ...scenario, selection: 'default' } }, deps))
    .resolves.toMatchObject({ ok: true, wouldDeliver: true, resultType: 'allow' });
});

// Value: origin must come from the exact host registry and matching approval,
// even when a market plugin presents an equivalent manifest. Minimum failure:
// a market record or a stale Forge receipt with the same id is accepted. Tier: unit.
it('requires the exact Forge registry key and matching approval provenance', () => {
  const packageSha256 = 'a'.repeat(64);
  const record: PluginInstanceRecord = { instanceKey: instanceId, contentRelId: '_ns/local/forge-simulation-example',
    ghostId: approved.manifest.id, namespace: 'local', namespaceState: 'confirmed', pluginId: null,
    source: 'agent-forge', receiptRevision: revision, packageSha256, active: true };
  const receipt = { id: approved.manifest.id, namespace: 'local', revision, packageSha256, installOrigin: 'agent-forge' as const };
  const manager = {
    findInstalledInstance: vi.fn(() => approved),
    readInstanceForContent: vi.fn(() => record),
    readApprovedInstallReceipt: vi.fn<Parameters<typeof readForgeSimulationInstall>[0]['readApprovedInstallReceipt']>(() => receipt),
  };
  expect(readForgeSimulationInstall(manager, instanceId)).toEqual(approved);
  expect(readForgeSimulationInstall(manager, approved.manifest.id)).toBeNull();
  manager.readInstanceForContent.mockReturnValueOnce({ ...record, source: 'market' });
  expect(readForgeSimulationInstall(manager, instanceId)).toBeNull();
  manager.readApprovedInstallReceipt.mockReturnValueOnce({ ...receipt, revision: 'stale' });
  expect(readForgeSimulationInstall(manager, instanceId)).toBeNull();
  manager.readApprovedInstallReceipt.mockReturnValueOnce({ ...receipt, installOrigin: 'manual' });
  expect(readForgeSimulationInstall(manager, instanceId)).toBeNull();
  manager.findInstalledInstance.mockReturnValueOnce({ ...approved, namespaceState: 'pending' });
  expect(readForgeSimulationInstall(manager, instanceId)).toBeNull();
});

// Value: a delayed reply or a simulated timeout cannot survive a changed
// owner/approval. Minimum failure: owner B receives a result from owner A.
// Tier: unit, fake deadline, no native calls.
it.each(['timeout', 'account', 'approval'] as const)('handles %s during the control-point wait', async change => {
  vi.useFakeTimers();
  let current = true;
  let ghost = approved;
  const result = simulateForgePlugin({ instanceId, scenario: { ...point, reply: 'timeout' } }, {
    isCurrent: () => current, readInstall: () => ghost,
  });
  if (change === 'account') current = false;
  if (change === 'approval') ghost = { ...approved, approval: { state: 'approved', revision: 'new' } };
  await vi.runAllTimersAsync();
  await expect(result).resolves.toMatchObject(change === 'timeout'
    ? { ok: true, wouldDeliver: true, resultType: 'block', failure: true, timedOut: true }
    : { ok: false, errorCode: 'SIMULATION_AUTHORITY_CHANGED' });
});
