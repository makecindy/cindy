import assert from 'node:assert/strict';
import test from 'node:test';
import type { PluginResolveTarget } from '@cindy/plugin-protocol';
import type { GhostInstallConsentPrompt } from '../../../../desktop/src/main/cindy-brain/ghostInstallConsent.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { GhostSetupAssessment, InstalledGhost } from '../../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart } from '../../../../desktop/src/shared/pluginIdentity.js';
import { createSetupPluginWriter, setupPluginCatalog } from './setupPluginsCore.js';
import { hostSetupPluginPorts, type SetupTransferPluginSources } from './setupTransferPluginsCore.js';

const alphaId = 'c' + 'a'.repeat(24);
const betaId = 'c' + 'b'.repeat(24);
const betaReplacement = 'c' + 'd'.repeat(24);
const releaseId = 'c' + '1'.repeat(24);
const manifest = { schemaVersion: 3, minCindyVersion: '0.1.61', id: 'alpha', name: 'Alpha', kind: 'chip', version: '1.0.0',
  entry: 'main.js', tools: [{ name: 'echo', description: 'Echo', parameters: { type: 'object' } }] };
const summary = (id: string, ghostId: string) => ({ id, ghostId, scope: 'public', namespace: null, organizationId: null,
  defaultInstall: false, currentRelease: { id: releaseId, version: '1.0.0', manifest, sizeBytes: 1, sha256: 'a'.repeat(64) } });
const snapshot = (ghostId: string, pluginId: string) => ({ ghostId, name: ghostId, version: '1.0.0', namespace: null, pluginId,
  source: 'market' as const, marketName: null, enabled: true, setupReady: null });
const ghost = { manifest: { ...manifest }, namespace: null, enabled: true, builtin: false, instanceKey: 'alpha',
  approval: { state: 'approved', revision: 3 } } as unknown as InstalledGhost;

function fixture(overrides: Partial<SetupTransferPluginSources> = {}) {
  const calls = { resolve: [] as PluginResolveTarget[][], install: [] as unknown[][], enable: [] as unknown[][] };
  const sources: SetupTransferPluginSources = {
    owner: () => ({ mode: 'cloud', orgSlug: null }),
    async resolve(targets) {
      calls.resolve.push(targets);
      const current: Record<string, string> = { alpha: alphaId, beta: betaReplacement };
      return {
        currentOrganization: { orgSlug: 'acme' } as never,
        results: targets.map(target => 'pluginId' in target && target.pluginId
          ? { key: target.key, status: 'available' as const, matchesQuery: true,
            plugin: summary(target.pluginId, target.pluginId === alphaId ? 'alpha' : 'beta') as never }
          : target.namespace === null && 'ghostId' in target
            ? { key: target.key, status: 'available' as const, matchesQuery: true, plugin: summary(current[target.ghostId!]!, target.ghostId!) as never }
            : { key: target.key, status: 'unavailable' as const }),
      };
    },
    detail: async id => summary(id, 'alpha') as never,
    roster: () => [ghost],
    sourceNames: () => [],
    addSource: async () => assert.fail('No source is added'),
    async installMarket(...args) { calls.install.push(args); return { ghost }; },
    async setEnabled(...args) { calls.enable.push(args); },
    assess: () => assert.fail('No assessment is read'),
    ...overrides,
  };
  return { calls, ports: hostSetupPluginPorts(sources, () => {}) };
}

test('catalog resolves snapshot plugins by ghost identity and keeps only those still mapped to the same plugin ID', async () => {
  const { calls, ports } = fixture({ roster: () => [] });
  const catalog = await setupPluginCatalog(ports, [snapshot('alpha', alphaId), snapshot('beta', betaId)], () => {});
  assert.deepEqual([...catalog.keys()], [alphaId]);
  assert.equal(catalog.get(alphaId)?.releaseId, releaseId);
  assert.deepEqual(calls.resolve[1]!.map(target => 'ghostId' in target ? [target.ghostId, target.namespace] : null),
    [['alpha', null], ['alpha', 'acme'], ['beta', null], ['beta', 'acme']]);
});

test('install writes nothing when the transfer admission is lost right before the Host install call', async () => {
  const { calls, ports } = fixture();
  let checks = 0;
  const check = () => { if (++checks > 1) throwIpcError('PRECONDITION_FAILED', 'lease lost'); };
  const prompt: GhostInstallConsentPrompt = async () => true;
  const writer = createSetupPluginWriter(ports, check);
  await assert.rejects(writer.installPlugin(alphaId, { expectedReleaseId: releaseId }, prompt), /lease lost/);
  assert.equal(calls.install.length, 0);
});

test('restoring enabled state passes the roster approval token and the transfer check to the Host runtime', async () => {
  const { calls, ports } = fixture();
  const check = () => {};
  const writer = createSetupPluginWriter(ports, check);
  const ref = writer.findGhost('alpha', null);
  assert.ok(ref);
  await writer.setPluginEnabled(ref, false);
  assert.deepEqual(calls.enable.map(args => args.slice(0, 3)), [[installedGhostStoragePart(ghost), false, 'approved:3']]);
  assert.equal(calls.enable[0]![3], check);
});

test('setupMissing reports labels only from unsatisfied groups, deduplicated, like Desktop', () => {
  const item = (label: string, state: string) => ({ ref: label, kind: 'secret', label, state, actions: [] });
  const assessment = { state: 'required', revision: 1, groups: [
    { id: 'a', mode: 'any_of', items: [item('OAuth', 'satisfied'), item('Token', 'missing')] },
    { id: 'b', mode: 'any_of', items: [item('API key', 'missing'), item('Region', 'missing')] },
    { id: 'c', mode: 'any_of', items: [item('API key', 'missing')] },
  ] } as unknown as GhostSetupAssessment;
  assert.deepEqual(fixture({ assess: () => assessment }).ports.setupMissing('alpha'), ['API key', 'Region']);
  assert.equal(fixture({ assess: () => ({ state: 'ready', revision: 1, groups: [] }) }).ports.setupMissing('alpha'), null);
});
