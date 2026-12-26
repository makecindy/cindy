// @vitest-environment jsdom

import { act, cleanup, render } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';

import { clearWorkerProjectionStore, revalidateWorkersProjection, type WorkerInfo } from '../hooks/workerProjectionStore';
import { useOrcaWorkerCreationDialog } from '../useOrcaWorkerCreationDialog';

describe('existing member roster status', () => {
  afterEach(() => {
    cleanup();
    clearWorkerProjectionStore();
  });

  it('updates the displayed status when an existing member changes status while the dialog is open', async () => {
    const leadSessionId = 'member-status-lead';
    const worker = (status: WorkerInfo['status']) => ({
      id: 'status-member', sessionId: 'status-task', teamId: 'status-team', leadSessionId,
      role: 'developer', label: 'developer', status, focused: false, idleSince: null,
      agentKind: 'codex', model: 'nova-pro', effort: 'low', session: { permissionMode: 'auto' as const },
    });
    let rows = [worker('running')];
    const refresh = async () => ({
      status: 'applied' as const, hardLimit: 8, softLimit: 6,
      workers: rows.map((row): WorkerInfo => ({
        workerId: row.id, sessionId: row.sessionId, teamId: row.teamId, leadSessionId,
        role: row.role, label: row.label, agent: 'codex', model: row.model, effort: row.effort,
        status: row.status as WorkerInfo['status'], focused: false, idleSince: null,
      })),
    });
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      localDb: {
        orcaWorkflows: {
          listWorkersByLeads: async () => ({ [leadSessionId]: rows }),
          getCollaborationSettings: async () => ({ workerHardLimit: 8, workerSoftLimit: 6 }),
        },
      },
    };
    let view!: ReturnType<typeof useOrcaWorkerCreationDialog>;
    function Harness() {
      const [open, setOpen] = useState(false);
      view = useOrcaWorkerCreationDialog({
        leadSessionId, leadTitle: 'Lead', deviceId: null, viewVisible: true, open, setOpen, refreshCreationState: refresh,
      });
      return null;
    }
    render(<Harness />);
    await act(async () => { await view.openCreate('team'); });
    expect(view.dialog.appendTeam?.existingMembers[0]?.status).toBe('running');

    rows = [worker('done')];
    await act(async () => { await revalidateWorkersProjection(leadSessionId); });
    expect(view.dialog.appendTeam?.existingMembers[0]?.status).toBe('done');
  });
});
