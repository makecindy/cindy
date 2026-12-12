// @vitest-environment jsdom

import { Profiler } from 'react';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Session } from '@/lib/ccAgent.types';
import { sessionsStore } from '@/lib/sessionsStore';
import { OrcaWorkersTabBody } from '../OrcaWorkersTabBody';
import {
  _resetStore,
  closeTab,
  getBucket,
  importTabSnapshot,
  setTabCloseInterceptor,
} from '../../../store';

const mocks = vi.hoisted(() => ({
  listSessions: vi.fn<() => Promise<Session[]>>(),
  getSession: vi.fn(),
  requestStop: vi.fn(),
  panelCommits: new Map<string, number>(),
  panelPropsByLead: new Map<string, Record<string, unknown>>(),
  remoteSessions: [] as Session[],
  remoteListeners: new Set<() => void>(),
}));

vi.mock('@/lib/sessionService', () => ({
  list: () => mocks.listSessions(),
  get: mocks.getSession,
}));

vi.mock('@/lib/sidebarWindow', () => ({
  isSidebarWindow: () => false,
}));

vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  useRemoteProjectSessions: () => {
    throw new Error('OrcaWorkersTabBody should not subscribe to full useRemoteProjectSessions');
  },
  getSessionDeviceId: () => undefined,
  remoteProjectsStore: {
    getVisibleMergedRemoteSessions: () => mocks.remoteSessions,
    getSessionDeviceId: () => undefined,
    subscribe: (listener: () => void) => {
      mocks.remoteListeners.add(listener);
      return () => {
        mocks.remoteListeners.delete(listener);
      };
    },
  },
}));

vi.mock('@/features/device-link/stickySessionOrigin', () => ({
  getStickySessionDeviceId: () => undefined,
}));

vi.mock('@/hooks/useWindowVisible', () => ({
  useWindowVisible: () => true,
  useDocumentVisible: () => true,
}));

vi.mock('@/features/cc-agent/hooks/useOrcaWorkerAttentionWatcher', () => ({
  useOrcaWorkerAttentionByLeadIds: vi.fn(),
}));

vi.mock('@/features/cc-agent/hooks/useStopOrcaCollab', () => ({
  useStopOrcaCollabWithoutNavigation: () => ({ requestStop: mocks.requestStop }),
}));

vi.mock('@/features/cc-agent/hooks/workerProjectionStore', () => ({
  useWorkerProjectionOwner: vi.fn(),
  revalidateActiveWorkersProjection: vi.fn(),
  revalidateActiveWorkerSettings: vi.fn(),
}));

vi.mock('@/features/cc-agent/OrcaWorkerPanel', () => ({
  OrcaWorkerPanel: (props: Record<string, unknown>) => {
    const leadId = String(props.leadSessionId);
    mocks.panelPropsByLead.set(leadId, props);
    return (
      <Profiler
        id={`panel-${leadId}`}
        onRender={() => {
          mocks.panelCommits.set(leadId, (mocks.panelCommits.get(leadId) ?? 0) + 1);
        }}
      >
        <div data-testid={`panel-${leadId}`} />
      </Profiler>
    );
  },
}));

function makeSession(id: string, extra?: Partial<Session>): Session {
  return {
    id,
    title: `Session ${id}`,
    status: 'active',
    createdAt: '2026-07-01T00:00:00.000Z',
    updatedAt: '2026-07-01T00:00:00.000Z',
    userSendAt: '2026-07-01T00:00:00.000Z',
    pinnedAt: null,
    sdkSessionId: null,
    remoteHostId: null,
    deviceLinkDeviceId: null,
    workspaceKind: 'project',
    workingDir: '/repo',
    agentKind: 'codex',
    model: 'gpt-5.4',
    effort: 'high',
    providerId: 'openai',
    orcaRole: null,
    _count: { messages: 2 },
    ...extra,
  } as unknown as Session;
}

function makeCtx(sessionId: string) {
  const tabId = `orca-tab-${sessionId}`;
  return {
    tabId,
    sessionId,
    workdir: `/projects/${sessionId}`,
    remoteHostId: null,
    deviceLinkDeviceId: null,
    patchState: vi.fn(),
    onVisibilityChange: vi.fn(),
    setCloseInterceptor: (interceptor: Parameters<typeof setTabCloseInterceptor>[1]) =>
      setTabCloseInterceptor(tabId, interceptor),
  };
}

describe('OrcaWorkersTabBody multi-team rerender isolation', () => {
  beforeEach(() => {
    _resetStore();
    sessionsStore.reset();
    mocks.panelCommits.clear();
    mocks.panelPropsByLead.clear();
    mocks.remoteSessions = [];
    mocks.remoteListeners.clear();
    mocks.listSessions.mockReset();
    mocks.getSession.mockReset();
    mocks.requestStop.mockReset();
  });

  afterEach(() => {
    cleanup();
    sessionsStore.reset();
    _resetStore();
  });

  it('commits OrcaWorkerPanel 0 times when unrelated sessions or lead updatedAt change across multiple Orca teams', async () => {
    const lead1 = makeSession('lead-1', { orcaRole: 'lead' });
    const lead2 = makeSession('lead-2', { orcaRole: 'lead', model: 'claude-sonnet-4-6', agentKind: 'cc' });
    const other = makeSession('other-chat');
    mocks.listSessions.mockResolvedValue([lead1, lead2, other]);
    await sessionsStore.forceRefresh('active');

    const ctx1 = makeCtx('lead-1');
    const ctx2 = makeCtx('lead-2');
    render(
      <>
        <OrcaWorkersTabBody ctx={ctx1} state={{}} active />
        <OrcaWorkersTabBody ctx={ctx2} state={{}} active />
      </>,
    );

    await waitFor(() => {
      expect(mocks.panelPropsByLead.get('lead-1')?.leadModel).toMatchObject({
        agent: 'codex',
        model: 'gpt-5.4',
      });
    });

    const initialModel1 = mocks.panelPropsByLead.get('lead-1')?.leadModel;
    const initialModel2 = mocks.panelPropsByLead.get('lead-2')?.leadModel;
    const baseline1 = mocks.panelCommits.get('lead-1') ?? 0;
    const baseline2 = mocks.panelCommits.get('lead-2') ?? 0;

    act(() => {
      sessionsStore.patchLocal('other-chat', {
        updatedAt: '2026-07-01T00:05:00.000Z',
        preview: 'streaming chunk 1',
      });
      sessionsStore.patchLocal('other-chat', {
        updatedAt: '2026-07-01T00:06:00.000Z',
        title: 'Renamed unrelated chat',
      });
      sessionsStore.patchLocal('lead-1', {
        updatedAt: '2026-07-01T00:07:00.000Z',
        preview: 'lead 1 activity update',
      });
      mocks.remoteSessions = [makeSession('remote-other', { deviceLinkDeviceId: 'dev-1' })];
      for (const listener of mocks.remoteListeners) listener();
    });

    expect((mocks.panelCommits.get('lead-1') ?? 0) - baseline1).toBe(0);
    expect((mocks.panelCommits.get('lead-2') ?? 0) - baseline2).toBe(0);
    expect(mocks.panelPropsByLead.get('lead-1')?.leadModel).toBe(initialModel1);
    expect(mocks.panelPropsByLead.get('lead-2')?.leadModel).toBe(initialModel2);

    act(() => {
      sessionsStore.patchLocal('lead-1', {
        model: 'gpt-5.5',
      });
    });

    expect((mocks.panelCommits.get('lead-1') ?? 0) - baseline1).toBe(1);
    expect((mocks.panelCommits.get('lead-2') ?? 0) - baseline2).toBe(0);
    expect(mocks.panelPropsByLead.get('lead-1')?.leadModel).toMatchObject({
      agent: 'codex',
      model: 'gpt-5.5',
    });
    expect(mocks.panelPropsByLead.get('lead-2')?.leadModel).toBe(initialModel2);
  });

  it('tracks remote lead updates without rerendering on unrelated remote session churn', async () => {
    mocks.listSessions.mockResolvedValue([]);
    await sessionsStore.forceRefresh('active');
    const remoteLead = makeSession('remote-lead', {
      orcaRole: 'lead',
      deviceLinkDeviceId: 'dev-1',
      model: 'claude-sonnet-4-6',
      agentKind: 'cc',
    });
    const remoteOther = makeSession('remote-other', { deviceLinkDeviceId: 'dev-1' });
    mocks.remoteSessions = [remoteLead, remoteOther];

    const ctx = {
      ...makeCtx('remote-lead'),
      deviceLinkDeviceId: 'dev-1',
    };
    render(<OrcaWorkersTabBody ctx={ctx} state={{}} active />);

    await waitFor(() => {
      expect(mocks.panelPropsByLead.get('remote-lead')?.leadModel).toMatchObject({
        agent: 'claude-code',
        model: 'claude-sonnet-4-6',
      });
    });

    const initialModel = mocks.panelPropsByLead.get('remote-lead')?.leadModel;
    const baseline = mocks.panelCommits.get('remote-lead') ?? 0;

    act(() => {
      mocks.remoteSessions = [
        { ...remoteLead, updatedAt: '2026-07-01T01:00:00.000Z' },
        { ...remoteOther, updatedAt: '2026-07-01T01:00:00.000Z', title: 'Changed' },
      ];
      for (const listener of mocks.remoteListeners) listener();
    });

    expect((mocks.panelCommits.get('remote-lead') ?? 0) - baseline).toBe(0);
    expect(mocks.panelPropsByLead.get('remote-lead')?.leadModel).toBe(initialModel);

    act(() => {
      mocks.remoteSessions = [
        { ...remoteLead, model: 'claude-opus-4-6' },
        remoteOther,
      ];
      for (const listener of mocks.remoteListeners) listener();
    });

    expect((mocks.panelCommits.get('remote-lead') ?? 0) - baseline).toBe(1);
    expect(mocks.panelPropsByLead.get('remote-lead')?.leadModel).toMatchObject({
      agent: 'claude-code',
      model: 'claude-opus-4-6',
    });
  });

  it('settles loading after initial local session fetch failure so remote Orca tabs can stop or close', async () => {
    mocks.listSessions.mockRejectedValueOnce(new Error('local list unavailable'));
    mocks.requestStop.mockResolvedValue(true);
    const remoteLead = makeSession('remote-lead-fail', {
      orcaRole: 'lead',
      deviceLinkDeviceId: 'dev-1',
    });
    const remoteEnded = makeSession('remote-ended-fail', {
      orcaRole: null,
      deviceLinkDeviceId: 'dev-1',
    });
    mocks.remoteSessions = [remoteLead, remoteEnded];

    const leadCtx = {
      ...makeCtx('remote-lead-fail'),
      deviceLinkDeviceId: 'dev-1',
    };
    const endedCtx = {
      ...makeCtx('remote-ended-fail'),
      deviceLinkDeviceId: 'dev-1',
    };
    importTabSnapshot({
      sessionId: leadCtx.sessionId,
      tabs: [{ id: leadCtx.tabId, kind: 'orca-workers', state: {} }],
      activeTabId: leadCtx.tabId,
      persistable: false,
    });
    importTabSnapshot({
      sessionId: endedCtx.sessionId,
      tabs: [{ id: endedCtx.tabId, kind: 'orca-workers', state: {} }],
      activeTabId: endedCtx.tabId,
      persistable: false,
    });

    render(
      <>
        <OrcaWorkersTabBody ctx={leadCtx} state={{}} active />
        <OrcaWorkersTabBody ctx={endedCtx} state={{}} active />
      </>,
    );

    await waitFor(() => {
      expect(mocks.listSessions).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      await Promise.resolve();
    });

    await act(() => closeTab(leadCtx.sessionId, leadCtx.tabId));
    expect(mocks.requestStop).toHaveBeenCalledTimes(1);
    expect(getBucket(leadCtx.sessionId).tabs).toEqual([]);

    await act(() => closeTab(endedCtx.sessionId, endedCtx.tabId));
    expect(mocks.requestStop).toHaveBeenCalledTimes(1);
    expect(getBucket(endedCtx.sessionId).tabs).toEqual([]);
  });

  it('resets loading on sessionsStore.reset and settles again if the reload fails', async () => {
    let rejectFirst!: (reason: unknown) => void;
    let rejectSecond!: (reason: unknown) => void;
    mocks.listSessions
      .mockImplementationOnce(() => new Promise<Session[]>((_resolve, reject) => {
        rejectFirst = reject;
      }))
      .mockImplementationOnce(() => new Promise<Session[]>((_resolve, reject) => {
        rejectSecond = reject;
      }));
    mocks.requestStop.mockResolvedValue(false);
    const remoteLead = makeSession('remote-lead-reset', {
      orcaRole: 'lead',
      deviceLinkDeviceId: 'dev-1',
    });
    mocks.remoteSessions = [remoteLead];

    const ctx = {
      ...makeCtx('remote-lead-reset'),
      deviceLinkDeviceId: 'dev-1',
    };
    importTabSnapshot({
      sessionId: ctx.sessionId,
      tabs: [{ id: ctx.tabId, kind: 'orca-workers', state: {} }],
      activeTabId: ctx.tabId,
      persistable: false,
    });

    render(<OrcaWorkersTabBody ctx={ctx} state={{}} active />);

    await waitFor(() => {
      expect(mocks.listSessions).toHaveBeenCalledTimes(1);
    });

    act(() => {
      sessionsStore.reset();
    });

    await waitFor(() => {
      expect(mocks.listSessions).toHaveBeenCalledTimes(2);
    });

    await act(async () => {
      rejectFirst(new Error('stale failure'));
      await Promise.resolve();
    });

    await act(() => closeTab(ctx.sessionId, ctx.tabId));
    expect(mocks.requestStop).not.toHaveBeenCalled();

    await act(async () => {
      rejectSecond(new Error('reload failure'));
      await Promise.resolve();
    });

    await act(() => closeTab(ctx.sessionId, ctx.tabId));
    expect(mocks.requestStop).toHaveBeenCalledTimes(1);
  });
});
