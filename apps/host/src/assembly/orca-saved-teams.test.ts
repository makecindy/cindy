import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import { ORCA_SAVED_TEAMS_CHANGED } from '@cindy/maker-shared/host-ipc-registry';
import { dataOwnerStorageKey } from '../../../desktop/src/main/dataOwnerPath.js';
import type { HostAssemblyContext, HostAssemblyEvent } from './context.js';
import { getHostOrcaSavedTeamsService, orcaSavedTeamsAssembly } from './orca-saved-teams.js';

test('Host bindings persist the active account, publish one scoped invalidation and reject import and held writes', async () => {
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'host-orca-saved-teams-'));
  try {
    const owner = { dataOwnerId: 'fixture-account', ownerGeneration: 3 };
    const request = { caller: 'local', owner, signal: new AbortController().signal } as const;
    const stamp = { scope: dataOwnerStorageKey(owner.dataOwnerId), generation: owner.ownerGeneration };
    const events: HostAssemblyEvent[] = [];
    let held = false;
    const ctx = {
      profileDir, publish: (event: HostAssemblyEvent) => { events.push(event); },
      localDbAdmission: {
        readOwnerStamp: () => owner, isOwnerBoundaryPending: () => false, profileHoldGeneration: () => held ? 1 : 0,
        assertWritable() { if (held) throw new Error('Profile held'); },
      },
    } as HostAssemblyContext;
    const bindings = orcaSavedTeamsAssembly.bind(ctx);
    const toolService = getHostOrcaSavedTeamsService(ctx)!;
    assert.equal(toolService, getHostOrcaSavedTeamsService(ctx));
    const toolWrite = mock.method(toolService, 'apply');
    const add = { kind: 'add', name: 'Release review', members: [{ role: 'reviewer', agent: 'codex', model: '', providerId: null }] };
    const imported = await bindings['maker:orca-saved-teams:apply']([stamp, { kind: 'import', source: { kind: 'missing' } }], request);
    assert.deepEqual(imported, { ok: false, reason: 'import-not-allowed' });
    const saved = await bindings['maker:orca-saved-teams:apply']([stamp, add], request);
    assert.equal((saved as { ok: boolean }).ok, true);
    assert.equal(toolWrite.mock.callCount(), 1);
    assert.deepEqual(events, [{ type: 'plugin_push', channel: ORCA_SAVED_TEAMS_CHANGED, payload: 1, ownerStamp: owner }]);
    held = true;
    const denied = await bindings['maker:orca-saved-teams:apply']([stamp, add], request);
    assert.deepEqual(denied, { ok: false, reason: 'storage-unavailable' });
    assert.equal(events.length, 1);
    const reopened = orcaSavedTeamsAssembly.bind(ctx);
    const loaded = await reopened['maker:orca-saved-teams:get']([stamp], request);
    assert.deepEqual(loaded, { ok: true, snapshot: (saved as { snapshot: unknown }).snapshot, canImport: false });
  } finally {
    await fs.rm(profileDir, { recursive: true, force: true });
  }
});
