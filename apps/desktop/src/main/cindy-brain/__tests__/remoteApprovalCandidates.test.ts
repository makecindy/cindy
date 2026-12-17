import { describe, expect, it } from 'vitest';
import type { InstalledGhost } from '../../../shared/ghost.js';
import { listGhostControlPointCandidates } from '../ghostRuntimeQueriesCore.js';

const local = { pluginId: 'approval-plugin', name: 'Approval' };

function installed(): InstalledGhost {
  return {
    instanceKey: local.pluginId,
    manifest: {
      id: local.pluginId, name: local.name, version: '1.0.0', kind: 'chip', schemaVersion: 3, entry: 'main.js',
      subscribe: { hooks: ['will-tool-call', 'did-tool-result'], topics: ['turn'], remote: ['usage', 'tool-approval'] },
    },
    dir: '/plugins/approval-plugin', enabled: true, approval: { state: 'approved', revision: 'revision' },
  };
}

describe('remote tool approval candidates', () => {
  it('keeps a locally approved installation local until the remote point has been approved', () => {
    const ghost = installed();
    expect(listGhostControlPointCandidates([ghost], 'will-tool-call')).toEqual([local]);
    ghost.approvedRemotePoints = ['usage'];
    expect(listGhostControlPointCandidates([ghost], 'will-tool-call')).toEqual([local]);
    ghost.approvedRemotePoints = ['tool-approval'];
    expect(listGhostControlPointCandidates([ghost], 'will-tool-call')).toEqual([{ ...local, remoteToolApproval: true }]);
    expect(listGhostControlPointCandidates([ghost], 'did-tool-result')).toEqual([local]);
  });

  it('requires a live declaration, an enabled installation and current approval', () => {
    const ghost = installed();
    ghost.approvedRemotePoints = ['tool-approval'];
    expect(listGhostControlPointCandidates([{ ...ghost, enabled: false }], 'will-tool-call')).toEqual([]);
    expect(listGhostControlPointCandidates([{ ...ghost, approval: { state: 'invalid' } }], 'will-tool-call')).toEqual([]);
    ghost.manifest.subscribe = { hooks: ['will-tool-call'] };
    expect(listGhostControlPointCandidates([ghost], 'will-tool-call')).toEqual([local]);
  });
});
