// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  OrcaBoardChangeEvent,
  OrcaBoardDeltaResponse,
  OrcaBoardErrorResponse,
  OrcaBoardLiveQueueOverlay,
  OrcaBoardLiveQueueResponse,
  OrcaBoardMessageDetailResponse,
  OrcaBoardMessageSummary,
  OrcaBoardPendingReviewItem,
  OrcaBoardPendingReviewsResponse,
  OrcaBoardSnapshotResponse,
  OrcaPeerCollabSettingsView,
} from '@cindy/maker-shared/orca-peer-board-sync';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import englishCommon from '@/i18n/locales/en/common.json';
import { OrcaPeerBoardView } from '../OrcaPeerBoardView';
import { WorkerTeamView } from '../WorkerTeamView';
import { createWorkerDraft } from '../workerFormDraft';
import type { WorkerTeamDraft, WorkerTeamExistingMember } from '../workerTeamDraft';

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      const parts = key.split('.');
      let current: unknown = englishCommon;
      for (const part of parts) {
        if (current && typeof current === 'object' && part in (current as Record<string, unknown>)) {
          current = (current as Record<string, unknown>)[part];
        } else {
          current = undefined;
          break;
        }
      }
      if (typeof current !== 'string') return key;
      return current.replace(/\{\{(\w+)\}\}/g, (_, name: string) =>
        options && name in options ? String(options[name]) : `{{${name}}}`,
      );
    },
  }),
}));

vi.mock('@/hooks/useReducedMotion', () => ({
  useReducedMotion: () => false,
}));

vi.mock('@/features/device-link/useDeviceLinkDeviceList', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/features/device-link/useDeviceLinkDeviceList')>(),
  useDeviceLinkDeviceList: () => [],
}));

vi.mock('@/lib/authDeviceIdStore', () => ({
  useCurrentAuthDeviceId: () => 'local-dev-1',
}));

vi.mock('@/hooks/useAgentCapabilities', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/hooks/useAgentCapabilities')>(),
  useCachedLocalWorkerHostCapabilities: () => null,
}));

vi.mock('../teamMemberLiveStatus', () => ({
  useTeamMemberLiveStatus: () => null,
}));

vi.mock('@/components/new-chat/ModelIconMark', () => ({
  ModelIconMark: () => <span />,
}));

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeMessage(overrides: Partial<OrcaBoardMessageSummary> & { id: string }): OrcaBoardMessageSummary {
  const { id, ...rest } = overrides;
  return {
    id,
    teamId: 'team-1',
    senderSessionId: 'worker-a',
    recipientSessionId: 'worker-b',
    requestId: `req-${id}`,
    channelKind: 'peer',
    linkEpoch: 1,
    messageKind: 'request',
    expectsReply: false,
    replyToMessageIds: [],
    correctsMessageId: null,
    adoptedMessageIds: [],
    assignmentId: null,
    summary: `Message ${id}`,
    bodyTruncated: false,
    deliveryMode: 'queue',
    deliveryStatus: 'accepted',
    mergedIntoMessageId: null,
    errorCode: null,
    errorMessage: null,
    voidNotifiedAt: null,
    revision: 1,
    changeSeq: 1,
    createdAt: 1_700_000_001_000,
    updatedAt: 1_700_000_001_000,
    reviewNotices: null,
    ...rest,
  };
}

function makeLiveQueue(overrides: Partial<OrcaBoardLiveQueueOverlay> = {}): OrcaBoardLiveQueueOverlay {
  return {
    accountScopeId: 'acct-1',
    hostInstanceId: 'host-1',
    syncEpoch: 1,
    teamId: 'team-1',
    liveQueueSeq: 1,
    updatedAt: 1_700_000_010_000,
    recipientBusyBySession: { 'lead-1': false, 'worker-a': false, 'worker-b': false },
    queuePausedBySession: {},
    queueRestoredBySession: { 'lead-1': true, 'worker-a': true, 'worker-b': true },
    queuedByMessageId: {},
    queuedReviewNoticesByClientId: {},
    ...overrides,
  };
}

function makeSnapshot(params: {
  messages: OrcaBoardMessageSummary[];
  channelKind?: 'peer' | 'lead_report' | null;
  afterSeq?: number;
  boardEpoch?: number;
  syncEpoch?: number;
  hostInstanceId?: string;
  accountScopeId?: string;
  hasMore?: boolean;
  nextBeforeCursor?: { createdAt: number; id: string } | null;
  requestedBeforeCursor?: { createdAt: number; id: string } | null;
  totalAuthorizedCount?: number;
  liveQueue?: OrcaBoardLiveQueueOverlay;
} = { messages: [] }): OrcaBoardSnapshotResponse {
  return {
    ok: true,
    teamStatus: 'active',
    cursor: {
      accountScopeId: params.accountScopeId ?? 'acct-1',
      hostInstanceId: params.hostInstanceId ?? 'host-1',
      dbInstanceId: 'db-1',
      syncEpoch: params.syncEpoch ?? 1,
      teamId: 'team-1',
      teamCreatedAt: 1_700_000_000_000,
      boardEpoch: params.boardEpoch ?? 1,
      afterSeq: params.afterSeq ?? 10,
      callerSessionId: 'lead-1',
      callerRole: 'lead',
      channelKind: params.channelKind ?? null,
    },
    messages: params.messages,
    links: [
      {
        id: 'link-1',
        teamId: 'team-1',
        memberASessionId: 'worker-a',
        memberBSessionId: 'worker-b',
        status: 'active',
        decisionSource: 'user',
        linkEpoch: 1,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
      },
    ],
    liveQueue: params.liveQueue ?? makeLiveQueue(),
    hasMore: params.hasMore ?? false,
    nextBeforeCursor: params.nextBeforeCursor ?? null,
    requestedBeforeCursor: params.requestedBeforeCursor ?? null,
    totalAuthorizedCount: params.totalAuthorizedCount ?? params.messages.length,
  };
}

interface SnapshotReq {
  teamId: string;
  callerSessionId: string;
  callerRole: 'lead' | 'worker';
  channelKind?: 'peer' | 'lead_report' | null;
  beforeCursor?: { createdAt: number; id: string } | null;
  limit?: number;
  includeLinks?: boolean;
  includeLiveQueue?: boolean;
}
interface DeltaReq {
  teamId: string;
  callerSessionId: string;
  callerRole: 'lead' | 'worker';
  afterSeq: number;
  accountScopeId: string;
  hostInstanceId: string;
  dbInstanceId: string;
  syncEpoch: number;
  teamCreatedAt: number;
  boardEpoch: number;
  channelKind?: 'peer' | 'lead_report' | null;
  cursorChannelKind?: 'peer' | 'lead_report' | null;
  limit?: number;
  includeLinks?: boolean;
}
interface LiveQueueReq {
  teamId: string;
  callerSessionId: string;
  callerRole: 'lead' | 'worker';
}
interface DetailReq {
  teamId: string;
  messageId: string;
  callerSessionId: string;
  callerRole: 'lead' | 'worker';
}
interface ReviewsReq {
  teamId: string;
  callerSessionId: string;
  callerRole: 'lead' | 'worker';
}
type OwnerStamp = { dataOwnerId: string | null; ownerGeneration: number };

interface MockBoardApi {
  settings: OrcaPeerCollabSettingsView;
  getSettings: ReturnType<typeof vi.fn<() => Promise<OrcaPeerCollabSettingsView>>>;
  setSettings: ReturnType<typeof vi.fn>;
  setTeamLinks: ReturnType<typeof vi.fn>;
  getBoardSnapshot: ReturnType<typeof vi.fn<(req: SnapshotReq) => Promise<OrcaBoardSnapshotResponse | OrcaBoardErrorResponse>>>;
  syncBoardDelta: ReturnType<typeof vi.fn<(req: DeltaReq) => Promise<OrcaBoardDeltaResponse | OrcaBoardErrorResponse>>>;
  getBoardLiveQueue: ReturnType<typeof vi.fn<(req: LiveQueueReq) => Promise<OrcaBoardLiveQueueResponse | OrcaBoardErrorResponse>>>;
  getMessageDetail: ReturnType<typeof vi.fn<(req: DetailReq) => Promise<OrcaBoardMessageDetailResponse | OrcaBoardErrorResponse>>>;
  listPendingReviews: ReturnType<typeof vi.fn<(req: ReviewsReq) => Promise<OrcaBoardPendingReviewsResponse | OrcaBoardErrorResponse>>>;
  onBoardChanged: ReturnType<typeof vi.fn<(cb: (event: OrcaBoardChangeEvent, ownerStamp?: OwnerStamp) => void) => () => void>>;
  emitBoardChanged: (event: OrcaBoardChangeEvent, ownerStamp?: OwnerStamp) => void;
}

function installMockBoardApi(initialSettings?: Partial<OrcaPeerCollabSettingsView>): MockBoardApi {
  const listeners = new Set<(event: OrcaBoardChangeEvent, ownerStamp?: OwnerStamp) => void>();
  const settings: OrcaPeerCollabSettingsView = {
    enabled: true,
    effectiveEnabled: true,
    envMode: 'on',
    isCustomized: true,
    defaults: { enabled: false },
    ...initialSettings,
  };
  const api: MockBoardApi = {
    settings,
    getSettings: vi.fn(async () => ({ ...api.settings })),
    setSettings: vi.fn(async () => {
      throw new Error('PR7 read-only board must never call setSettings');
    }),
    setTeamLinks: vi.fn(async () => {
      throw new Error('PR7 read-only board must never call setTeamLinks');
    }),
    getBoardSnapshot: vi.fn(async (req) =>
      makeSnapshot({
        messages: [makeMessage({ id: 'm-default', channelKind: req.channelKind ?? 'peer' })],
        channelKind: req.channelKind ?? null,
      }),
    ),
    syncBoardDelta: vi.fn(async (req) => ({
      ok: true as const,
      teamStatus: 'active',
      resetRequired: false,
      cursor: {
        accountScopeId: req.accountScopeId,
        hostInstanceId: req.hostInstanceId,
        dbInstanceId: req.dbInstanceId,
        syncEpoch: req.syncEpoch,
        teamId: req.teamId,
        teamCreatedAt: req.teamCreatedAt,
        boardEpoch: req.boardEpoch,
        afterSeq: req.afterSeq,
        callerSessionId: req.callerSessionId,
        callerRole: req.callerRole,
        channelKind: req.cursorChannelKind ?? req.channelKind ?? null,
      },
      changes: [],
      links: null,
      hasMore: false,
      totalAuthorizedCount: 1,
    })),
    getBoardLiveQueue: vi.fn(async () => ({
      ok: true as const,
      liveQueue: makeLiveQueue(),
    })),
    getMessageDetail: vi.fn(async (req) => ({
      ok: true as const,
      message: { ...makeMessage({ id: req.messageId }), body: `Full body for ${req.messageId}` },
      adoptedMessages: [],
      corrections: [],
    })),
    listPendingReviews: vi.fn(async () => ({
      ok: true as const,
      reviews: [] as OrcaBoardPendingReviewItem[],
    })),
    onBoardChanged: vi.fn((cb: (event: OrcaBoardChangeEvent, ownerStamp?: OwnerStamp) => void) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    }),
    emitBoardChanged: (event, ownerStamp) => {
      for (const listener of listeners) {
        listener(event, ownerStamp);
      }
    },
  };

  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    writable: true,
    value: {
      orcaPeerCollab: {
        getSettings: api.getSettings,
        setSettings: api.setSettings,
        setTeamLinks: api.setTeamLinks,
        getBoardSnapshot: api.getBoardSnapshot,
        syncBoardDelta: api.syncBoardDelta,
        getBoardLiveQueue: api.getBoardLiveQueue,
        getMessageDetail: api.getMessageDetail,
        listPendingReviews: api.listPendingReviews,
        onBoardChanged: api.onBoardChanged,
      },
    },
  });
  return api;
}

const existingMembers: WorkerTeamExistingMember[] = [
  { id: 'worker-a', name: 'Worker A', executionDeviceId: null },
  { id: 'worker-b', name: 'Worker B', executionDeviceId: null },
];

const emptyDraft: WorkerTeamDraft = {
  members: [],
  pinnedDevices: [],
  customRoles: [],
};

function renderBoard(overrides: Partial<React.ComponentProps<typeof OrcaPeerBoardView>> = {}) {
  return render(
    <OrcaPeerBoardView
      open
      enabled
      teamId="team-1"
      callerSessionId="lead-1"
      callerRole="lead"
      leadSessionId="lead-1"
      leadName="Lead"
      leadComputerName="This computer"
      existingMembers={existingMembers}
      localDeviceLabel="This computer"
      onBack={vi.fn()}
      onClose={vi.fn()}
      {...overrides}
    />,
  );
}

describe('OrcaPeerBoardView and WorkerTeamView integration', () => {
  beforeEach(() => {
    setDataOwnerGeneration('owner-1', 1);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('keeps WorkerTeamView 100% default-OFF with zero board reads or listeners when env flag is off, and clears immediately on hot-disable', async () => {
    const envOffApi = installMockBoardApi({ envMode: 'unset', effectiveEnabled: false, enabled: false });
    const envOffView = render(
      <WorkerTeamView
        open
        onClose={vi.fn()}
        lead={{ name: 'Lead', computer: { name: 'Mac', platform: 'darwin', isCurrent: true } }}
        draft={emptyDraft}
        existingMembers={existingMembers}
        existingTeamId="team-1"
        existingLeadSessionId="lead-1"
        onDraftChange={vi.fn()}
        devices={[]}
        roles={[]}
        companions={[]}
        limits={{ activeCount: 2, softLimit: 5, hardLimit: 8 }}
        restoreMember={() => createWorkerDraft(false)}
        changeRole={(v) => v}
        validateMember={() => true}
        modelLabel={() => 'GPT-5'}
        Editor={() => null}
        onSubmit={vi.fn()}
      />,
    );

    await waitFor(() => expect(envOffApi.getSettings).toHaveBeenCalledTimes(1));
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByTestId('worker-team-peer-board-button')).toBeNull();
    expect(envOffApi.getBoardSnapshot).not.toHaveBeenCalled();
    expect(envOffApi.onBoardChanged).not.toHaveBeenCalled();
    envOffView.unmount();

    const api = installMockBoardApi({ effectiveEnabled: false, enabled: false });

    const { rerender } = render(
      <WorkerTeamView
        open
        onClose={vi.fn()}
        lead={{ name: 'Lead', computer: { name: 'Mac', platform: 'darwin', isCurrent: true } }}
        draft={emptyDraft}
        existingMembers={existingMembers}
        existingTeamId="team-1"
        existingLeadSessionId="lead-1"
        onDraftChange={vi.fn()}
        devices={[]}
        roles={[]}
        companions={[]}
        limits={{ activeCount: 2, softLimit: 5, hardLimit: 8 }}
        restoreMember={() => createWorkerDraft(false)}
        changeRole={(v) => v}
        validateMember={() => true}
        modelLabel={() => 'GPT-5'}
        Editor={() => null}
        onSubmit={vi.fn()}
      />,
    );

    await waitFor(() => expect(api.onBoardChanged).toHaveBeenCalledTimes(1));
    expect(api.getSettings).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('worker-team-peer-board-button')).toBeNull();
    expect(api.getBoardSnapshot).not.toHaveBeenCalled();
    expect(api.setSettings).not.toHaveBeenCalled();
    expect(api.setTeamLinks).not.toHaveBeenCalled();

    api.settings = {
      enabled: true,
      effectiveEnabled: true,
      envMode: 'on',
      isCustomized: true,
      defaults: { enabled: false },
    };
    act(() => {
      api.emitBoardChanged(
        {
          kind: 'enabled',
          hostInstanceId: 'host-1',
          syncEpoch: 1,
          teamId: null,
          emittedAt: Date.now(),
        },
        { dataOwnerId: 'owner-1', ownerGeneration: 1 },
      );
    });

    const entryBtn = await screen.findByTestId('worker-team-peer-board-button');
    fireEvent.click(entryBtn);

    await screen.findByTestId('orca-peer-board-row-m-default');
    expect(api.getBoardSnapshot).toHaveBeenCalledTimes(1);

    api.settings = {
      enabled: false,
      effectiveEnabled: false,
      envMode: 'on',
      isCustomized: true,
      defaults: { enabled: false },
    };
    act(() => {
      api.emitBoardChanged(
        {
          kind: 'disabled',
          hostInstanceId: 'host-1',
          syncEpoch: 1,
          teamId: null,
          emittedAt: Date.now(),
        },
        { dataOwnerId: 'owner-1', ownerGeneration: 1 },
      );
    });

    await screen.findByTestId('orca-peer-board-terminal-banner');
    await waitFor(() => expect(api.getSettings).toHaveBeenCalledTimes(3));
    expect(screen.getByTestId('orca-peer-board-terminal-banner')).toBeTruthy();
    expect(screen.queryByTestId('orca-peer-board-row-m-default')).toBeNull();
    expect(api.setSettings).not.toHaveBeenCalled();
    expect(api.setTeamLinks).not.toHaveBeenCalled();

    rerender(
      <WorkerTeamView
        open={false}
        onClose={vi.fn()}
        lead={{ name: 'Lead', computer: { name: 'Mac', platform: 'darwin', isCurrent: true } }}
        draft={emptyDraft}
        existingMembers={existingMembers}
        existingTeamId="team-1"
        existingLeadSessionId="lead-1"
        onDraftChange={vi.fn()}
        devices={[]}
        roles={[]}
        companions={[]}
        limits={{ activeCount: 2, softLimit: 5, hardLimit: 8 }}
        restoreMember={() => createWorkerDraft(false)}
        changeRole={(v) => v}
        validateMember={() => true}
        modelLabel={() => 'GPT-5'}
        Editor={() => null}
        onSubmit={vi.fn()}
      />,
    );
  });

  it('contract #1 & #2: omits beforeCursor on first page, sends null for all-channels, and rejects stale peer->all->peer responses before and after new snapshot', async () => {
    const api = installMockBoardApi();
    const firstAll = makeDeferred<OrcaBoardSnapshotResponse>();
    const peer1 = makeDeferred<OrcaBoardSnapshotResponse>();
    const all2 = makeDeferred<OrcaBoardSnapshotResponse>();
    const peer2 = makeDeferred<OrcaBoardSnapshotResponse>();
    let callIdx = 0;
    api.getBoardSnapshot.mockImplementation(() => {
      callIdx += 1;
      if (callIdx === 1) return firstAll.promise;
      if (callIdx === 2) return peer1.promise;
      if (callIdx === 3) return all2.promise;
      return peer2.promise;
    });

    renderBoard();

    await waitFor(() => expect(api.getBoardSnapshot).toHaveBeenCalledTimes(1));
    expect(api.getBoardSnapshot.mock.calls[0]![0].beforeCursor).toBeUndefined();
    expect(api.getBoardSnapshot.mock.calls[0]![0].channelKind).toBeNull();

    act(() => {
      firstAll.resolve(makeSnapshot({ messages: [makeMessage({ id: 'm-init', summary: 'Init All' })], channelKind: null }));
    });
    await screen.findByText('Init All');

    fireEvent.click(screen.getByTestId('orca-peer-board-channel-peer'));
    await waitFor(() => expect(api.getBoardSnapshot).toHaveBeenCalledTimes(2));
    expect(api.getBoardSnapshot.mock.calls[1]![0].channelKind).toBe('peer');
    expect(api.getBoardSnapshot.mock.calls[1]![0].beforeCursor).toBeUndefined();

    fireEvent.click(screen.getByTestId('orca-peer-board-channel-all'));
    await waitFor(() => expect(api.getBoardSnapshot).toHaveBeenCalledTimes(3));
    expect(api.getBoardSnapshot.mock.calls[2]![0].channelKind).toBeNull();

    fireEvent.click(screen.getByTestId('orca-peer-board-channel-peer'));
    await waitFor(() => expect(api.getBoardSnapshot).toHaveBeenCalledTimes(4));
    expect(api.getBoardSnapshot.mock.calls[3]![0].channelKind).toBe('peer');

    act(() => {
      peer1.resolve(
        makeSnapshot({
          messages: [makeMessage({ id: 'm-stale-peer-1', summary: 'STALE_PEER_1' })],
          channelKind: 'peer',
          afterSeq: 11,
        }),
      );
      all2.resolve(
        makeSnapshot({
          messages: [makeMessage({ id: 'm-stale-all-2', summary: 'STALE_ALL_2' })],
          channelKind: null,
          afterSeq: 12,
        }),
      );
    });

    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByText('STALE_PEER_1')).toBeNull();
    expect(screen.queryByText('STALE_ALL_2')).toBeNull();
    expect(screen.getByTestId('orca-peer-board-view').getAttribute('data-snapshot-loading')).toBe('true');

    act(() => {
      peer2.resolve(
        makeSnapshot({
          messages: [makeMessage({ id: 'm-fresh-peer-2', summary: 'FRESH_PEER_2' })],
          channelKind: 'peer',
          afterSeq: 15,
        }),
      );
    });
    await screen.findByText('FRESH_PEER_2');
    expect(screen.queryByText('STALE_PEER_1')).toBeNull();
  });

  it('contract #3: fixes cursorChannelKind on in-flight delta, ignores stale delta/error after switch, reloads on current resetRequired, and clears on NOT_AUTHORIZED', async () => {
    const api = installMockBoardApi();
    const staleDelta = makeDeferred<OrcaBoardDeltaResponse | OrcaBoardErrorResponse>();
    const currentDelta = makeDeferred<OrcaBoardDeltaResponse | OrcaBoardErrorResponse>();
    let deltaCalls = 0;

    api.getBoardSnapshot.mockImplementation(async (req) =>
      makeSnapshot({
        messages: [
          makeMessage({
            id: req.channelKind === 'lead_report' ? 'm-report-1' : 'm-all-1',
            channelKind: req.channelKind ?? 'peer',
            summary: req.channelKind === 'lead_report' ? 'REPORT_VIEW_MSG' : 'ALL_VIEW_MSG',
          }),
        ],
        channelKind: req.channelKind ?? null,
        afterSeq: 20,
      }),
    );

    api.syncBoardDelta.mockImplementation(() => {
      deltaCalls += 1;
      if (deltaCalls === 1) return staleDelta.promise;
      return currentDelta.promise;
    });

    renderBoard();
    await screen.findByText('ALL_VIEW_MSG');

    act(() => {
      api.emitBoardChanged(
        {
          kind: 'disabled',
          hostInstanceId: 'host-1',
          syncEpoch: 1,
          teamId: null,
          emittedAt: Date.now(),
        },
        { dataOwnerId: 'owner-stale', ownerGeneration: 0 },
      );
    });
    expect(screen.getByText('ALL_VIEW_MSG')).toBeTruthy();
    expect(screen.queryByTestId('orca-peer-board-terminal-banner')).toBeNull();

    act(() => {
      api.emitBoardChanged(
        {
          kind: 'message_changed',
          hostInstanceId: 'host-1',
          syncEpoch: 1,
          teamId: 'team-1',
          boardEpoch: 1,
          latestSeq: 21,
          emittedAt: Date.now(),
        },
        { dataOwnerId: 'owner-1', ownerGeneration: 1 },
      );
    });
    await waitFor(() => expect(api.syncBoardDelta).toHaveBeenCalledTimes(1));
    expect(api.syncBoardDelta.mock.calls[0]![0].cursorChannelKind).toBeNull();

    fireEvent.click(screen.getByTestId('orca-peer-board-channel-lead_report'));
    await screen.findByText('REPORT_VIEW_MSG');

    act(() => {
      staleDelta.resolve({ ok: false, errorCode: 'NOT_AUTHORIZED', message: 'stale unauthorized' });
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByText('REPORT_VIEW_MSG')).toBeTruthy();
    expect(screen.queryByTestId('orca-peer-board-terminal-banner')).toBeNull();

    act(() => {
      api.emitBoardChanged(
        {
          kind: 'message_changed',
          hostInstanceId: 'host-1',
          syncEpoch: 1,
          teamId: 'team-1',
          boardEpoch: 1,
          latestSeq: 25,
          emittedAt: Date.now(),
        },
        { dataOwnerId: 'owner-1', ownerGeneration: 1 },
      );
    });
    await waitFor(() => expect(api.syncBoardDelta).toHaveBeenCalledTimes(2));
    expect(api.syncBoardDelta.mock.calls[1]![0].cursorChannelKind).toBe('lead_report');

    act(() => {
      currentDelta.resolve({
        ok: true,
        teamStatus: 'active',
        resetRequired: true,
        resetReason: 'board_epoch_changed',
        cursor: {
          accountScopeId: 'acct-1',
          hostInstanceId: 'host-1',
          dbInstanceId: 'db-1',
          syncEpoch: 1,
          teamId: 'team-1',
          teamCreatedAt: 1_700_000_000_000,
          boardEpoch: 2,
          afterSeq: 25,
          callerSessionId: 'lead-1',
          callerRole: 'lead',
          channelKind: 'lead_report',
        },
        changes: [],
        links: null,
        hasMore: false,
        totalAuthorizedCount: 1,
      });
    });
    await waitFor(() => expect(api.getBoardSnapshot).toHaveBeenCalledTimes(3));

    api.syncBoardDelta.mockResolvedValueOnce({
      ok: false,
      errorCode: 'NOT_AUTHORIZED',
      message: 'Session no longer authorized',
    });
    act(() => {
      api.emitBoardChanged(
        {
          kind: 'message_changed',
          hostInstanceId: 'host-1',
          syncEpoch: 1,
          teamId: 'team-1',
          boardEpoch: 1,
          latestSeq: 30,
          emittedAt: Date.now(),
        },
        { dataOwnerId: 'owner-1', ownerGeneration: 1 },
      );
    });
    await screen.findByTestId('orca-peer-board-terminal-banner');
    expect(screen.queryByText('REPORT_VIEW_MSG')).toBeNull();
  });

  it('contract #4: dedupes same-origin pagination, drains hasMoreDelta after page cancel, and ends on true tail', async () => {
    const api = installMockBoardApi();
    const page2Deferred = makeDeferred<OrcaBoardSnapshotResponse>();

    const mNew = makeMessage({
      id: 'm-2',
      deliveryStatus: 'queued',
      summary: 'Newer queued item',
      createdAt: 2000,
      changeSeq: 2,
    });
    const mOld = makeMessage({
      id: 'm-1',
      deliveryStatus: 'accepted',
      summary: 'Older history item',
      createdAt: 1000,
      changeSeq: 1,
    });

    api.getBoardSnapshot
      .mockResolvedValueOnce(
        makeSnapshot({
          messages: [mNew],
          afterSeq: 2,
          hasMore: true,
          nextBeforeCursor: { createdAt: 2000, id: 'm-2' },
          totalAuthorizedCount: 2,
          liveQueue: makeLiveQueue({
            queuedByMessageId: {
              'm-2': {
                messageId: 'm-2',
                recipientSessionId: 'worker-b',
                senderSessionId: 'worker-a',
                position: 1,
                deliveryMode: 'queue',
                mergedMessageIds: [],
                held: false,
                consuming: false,
                editable: false,
                cancellable: false,
                mergeable: false,
              },
            },
          }),
        }),
      )
      .mockImplementationOnce(() => page2Deferred.promise);

    api.syncBoardDelta.mockResolvedValueOnce({
      ok: true,
      teamStatus: 'active',
      resetRequired: false,
      cursor: {
        accountScopeId: 'acct-1',
        hostInstanceId: 'host-1',
        dbInstanceId: 'db-1',
        syncEpoch: 1,
        teamId: 'team-1',
        teamCreatedAt: 1_700_000_000_000,
        boardEpoch: 1,
        afterSeq: 3,
        callerSessionId: 'lead-1',
        callerRole: 'lead',
        channelKind: null,
      },
      changes: [
        makeMessage({
          id: 'm-2',
          deliveryStatus: 'cancelled',
          summary: '',
          createdAt: 2000,
          changeSeq: 3,
        }),
      ],
      links: null,
      hasMore: false,
      totalAuthorizedCount: 2,
    });

    renderBoard();
    await screen.findByText('Newer queued item');

    const loadMoreBtn = screen.getByTestId('orca-peer-board-load-more');
    fireEvent.click(loadMoreBtn);
    fireEvent.click(loadMoreBtn);
    expect(api.getBoardSnapshot).toHaveBeenCalledTimes(2);
    expect(api.getBoardSnapshot.mock.calls[1]![0].beforeCursor).toEqual({ createdAt: 2000, id: 'm-2' });

    act(() => {
      page2Deferred.resolve(
        makeSnapshot({
          messages: [mOld],
          afterSeq: 3,
          hasMore: false,
          nextBeforeCursor: null,
          requestedBeforeCursor: { createdAt: 2000, id: 'm-2' },
          totalAuthorizedCount: 2,
          liveQueue: undefined,
        }),
      );
    });

    await screen.findByText('Older history item');
    await screen.findByTestId('orca-peer-board-history-end');
    await waitFor(() => expect(api.syncBoardDelta).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      const cancelledRow = screen.getByTestId('orca-peer-board-row-m-2');
      expect(cancelledRow.getAttribute('data-receipt-tone')).toBe('cancelled');
      expect(within(cancelledRow).getAllByText('Cancelled').length).toBeGreaterThanOrEqual(1);
      expect(within(cancelledRow).queryByText('Newer queued item')).toBeNull();
    });
  });

  it('contract #5: guards liveQueueToken against late success and late error across Host switch', async () => {
    const api = installMockBoardApi();
    const staleLiveQueue = makeDeferred<OrcaBoardLiveQueueResponse | OrcaBoardErrorResponse>();

    api.getBoardSnapshot
      .mockResolvedValueOnce(
        makeSnapshot({
          messages: [makeMessage({ id: 'm-host-1', summary: 'Host 1 msg' })],
          hostInstanceId: 'host-1',
          syncEpoch: 1,
          liveQueue: makeLiveQueue({ hostInstanceId: 'host-1', syncEpoch: 1, recipientBusyBySession: { 'worker-b': false } }),
        }),
      )
      .mockResolvedValueOnce(
        makeSnapshot({
          messages: [makeMessage({ id: 'm-host-2', summary: 'Host 2 msg' })],
          hostInstanceId: 'host-2',
          syncEpoch: 2,
          liveQueue: makeLiveQueue({
            hostInstanceId: 'host-2',
            syncEpoch: 2,
            liveQueueSeq: 2,
            recipientBusyBySession: { 'worker-b': true },
            queuedByMessageId: {
              'm-host-2': {
                messageId: 'm-host-2',
                recipientSessionId: 'worker-b',
                senderSessionId: 'worker-a',
                position: 1,
                deliveryMode: 'queue',
                mergedMessageIds: [],
                held: false,
                consuming: false,
                editable: false,
                cancellable: false,
                mergeable: false,
              },
            },
          }),
        }),
      );

    api.getBoardLiveQueue.mockImplementationOnce(() => staleLiveQueue.promise);

    renderBoard();
    await screen.findByText('Host 1 msg');

    act(() => {
      api.emitBoardChanged(
        {
          kind: 'queue_changed',
          hostInstanceId: 'host-1',
          syncEpoch: 1,
          teamId: 'team-1',
          emittedAt: Date.now(),
        },
        { dataOwnerId: 'owner-1', ownerGeneration: 1 },
      );
    });
    await waitFor(() => expect(api.getBoardLiveQueue).toHaveBeenCalledTimes(1));

    act(() => {
      api.emitBoardChanged(
        {
          kind: 'queue_changed',
          hostInstanceId: 'host-2',
          syncEpoch: 2,
          teamId: 'team-1',
          emittedAt: Date.now(),
        },
        { dataOwnerId: 'owner-1', ownerGeneration: 1 },
      );
    });
    await screen.findByText('Host 2 msg');
    expect(screen.getByTestId('orca-peer-board-node-worker-b').getAttribute('data-busy')).toBe('true');

    act(() => {
      staleLiveQueue.resolve({ ok: false, errorCode: 'NOT_AUTHORIZED', message: 'old host error' });
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByText('Host 2 msg')).toBeTruthy();
    expect(screen.getByTestId('orca-peer-board-node-worker-b').getAttribute('data-busy')).toBe('true');
    expect(screen.queryByTestId('orca-peer-board-terminal-banner')).toBeNull();
  });

  it('handles silent live-send failure idle recovery without clearing genuinely busy member, and coalesces 3 rapid queue_changed bursts without replaying focused animation', async () => {
    const api = installMockBoardApi();
    const delayedFirstLive = makeDeferred<OrcaBoardLiveQueueResponse>();
    let liveCalls = 0;

    api.getBoardSnapshot.mockResolvedValueOnce(
      makeSnapshot({
        messages: [makeMessage({ id: 'm-focus', summary: 'Focused item' })],
        liveQueue: makeLiveQueue({
          liveQueueSeq: 1,
          updatedAt: 1000,
          recipientBusyBySession: { 'worker-a': true, 'worker-b': true },
          queuedByMessageId: {
            'm-focus': {
              messageId: 'm-focus',
              recipientSessionId: 'worker-b',
              senderSessionId: 'worker-a',
              position: 1,
              deliveryMode: 'queue',
              mergedMessageIds: [],
              held: false,
              consuming: false,
              editable: false,
              cancellable: false,
              mergeable: false,
            },
          },
        }),
      }),
    );

    api.getBoardLiveQueue.mockImplementation(() => {
      liveCalls += 1;
      if (liveCalls === 1) return delayedFirstLive.promise;
      return Promise.resolve({
        ok: true as const,
        liveQueue: makeLiveQueue({
          liveQueueSeq: 3,
          updatedAt: 3000,
          recipientBusyBySession: { 'worker-a': true, 'worker-b': false },
          queuedByMessageId: {},
        }),
      });
    });

    const { container } = renderBoard();
    await screen.findByText('Focused item');
    expect(screen.getByTestId('orca-peer-board-node-worker-a').getAttribute('data-busy')).toBe('true');
    expect(screen.getByTestId('orca-peer-board-node-worker-b').getAttribute('data-busy')).toBe('true');

    const primaryPathBefore = container.querySelector('path[data-edge-kind="primary"]');
    expect(primaryPathBefore).not.toBeNull();

    act(() => {
      api.emitBoardChanged(
        {
          kind: 'queue_changed',
          hostInstanceId: 'host-1',
          syncEpoch: 1,
          teamId: 'team-1',
          emittedAt: 1500,
        },
        { dataOwnerId: 'owner-1', ownerGeneration: 1 },
      );
    });
    await waitFor(() => expect(api.getBoardLiveQueue).toHaveBeenCalledTimes(1));

    act(() => {
      for (let i = 0; i < 3; i += 1) {
        api.emitBoardChanged(
          {
            kind: 'queue_changed',
            hostInstanceId: 'host-1',
            syncEpoch: 1,
            teamId: 'team-1',
            emittedAt: 2000 + i * 10,
          },
          { dataOwnerId: 'owner-1', ownerGeneration: 1 },
        );
      }
    });

    act(() => {
      delayedFirstLive.resolve({
        ok: true,
        liveQueue: makeLiveQueue({
          liveQueueSeq: 2,
          updatedAt: 1600,
          recipientBusyBySession: { 'worker-a': true, 'worker-b': true },
          queuedByMessageId: {},
        }),
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('orca-peer-board-node-worker-b').getAttribute('data-busy')).toBe('false');
    });
    expect(screen.getByTestId('orca-peer-board-node-worker-a').getAttribute('data-busy')).toBe('true');
    expect(api.getBoardLiveQueue).toHaveBeenCalledTimes(2);
    expect(screen.getAllByTestId('orca-peer-board-row-m-focus')).toHaveLength(1);
    const primaryPathAfter = container.querySelector('path[data-edge-kind="primary"]');
    expect(primaryPathAfter).toBe(primaryPathBefore);
  });

  it('7.04 & N5: pinpoints partial unaddressed correction, displays independent N5 deleted vs accepted receipts, shows read-only member queue popover, and performs zero writes', async () => {
    const api = installMockBoardApi();
    const ev1 = makeMessage({
      id: 'ev-1',
      senderSessionId: 'worker-b',
      recipientSessionId: 'worker-a',
      summary: 'Evidence 1 adopted',
      createdAt: 1000,
      changeSeq: 1,
    });
    const report = makeMessage({
      id: 'rep-1',
      channelKind: 'lead_report',
      messageKind: 'report',
      senderSessionId: 'worker-a',
      recipientSessionId: 'lead-1',
      adoptedMessageIds: ['ev-1'],
      summary: 'Report adopting ev-1 only',
      createdAt: 2000,
      changeSeq: 2,
      reviewNotices: {
        'corr-2': {
          lead: {
            clientId: 'rev-lead-n5',
            targetSessionId: 'lead-1',
            state: 'rejected',
            errorCode: 'DELIVERY_REMOVED',
            updatedAt: 3200,
          },
          reporter: {
            clientId: 'rev-rep-n5',
            targetSessionId: 'worker-a',
            state: 'accepted',
            errorCode: null,
            updatedAt: 3150,
          },
        },
      },
    });
    const corr2 = makeMessage({
      id: 'corr-2',
      channelKind: 'peer',
      messageKind: 'correction',
      correctsMessageId: 'ev-1',
      senderSessionId: 'worker-b',
      recipientSessionId: 'worker-a',
      summary: 'Unaddressed correction #2',
      createdAt: 3000,
      changeSeq: 3,
    });
    const queuedMsg = makeMessage({
      id: 'm-queued',
      senderSessionId: 'worker-a',
      recipientSessionId: 'worker-b',
      deliveryStatus: 'queued',
      summary: 'Queued task for worker B',
      createdAt: 4000,
      changeSeq: 4,
    });

    const pendingReview: OrcaBoardPendingReviewItem = {
      report,
      resolvedByReportId: null,
      pendingCorrections: [corr2],
      receiptsByCorrectionId: report.reviewNotices!,
    };

    api.getBoardSnapshot.mockResolvedValueOnce(
      makeSnapshot({
        messages: [queuedMsg, corr2, report, ev1],
        afterSeq: 4,
        liveQueue: makeLiveQueue({
          recipientBusyBySession: { 'lead-1': false, 'worker-a': false, 'worker-b': true },
          queuePausedBySession: { 'worker-b': true },
          queuedByMessageId: {
            'm-queued': {
              messageId: 'm-queued',
              recipientSessionId: 'worker-b',
              senderSessionId: 'worker-a',
              position: 1,
              deliveryMode: 'queue',
              mergedMessageIds: [],
              held: true,
              consuming: false,
              editable: false,
              cancellable: false,
              mergeable: false,
            },
          },
        }),
      }),
    );
    api.listPendingReviews.mockResolvedValueOnce({ ok: true, reviews: [pendingReview] });
    api.getMessageDetail.mockResolvedValueOnce({
      ok: true,
      message: { ...report, body: 'Full report body based on ev-1' },
      adoptedMessages: [ev1],
      corrections: [corr2],
    });

    renderBoard();

    await screen.findByText('Queued task for worker B');

    const leadNoticeRow = screen.getByTestId('orca-peer-board-row-notice:rep-1:corr-2:lead');
    const repNoticeRow = screen.getByTestId('orca-peer-board-row-notice:rep-1:corr-2:reporter');
    expect(within(leadNoticeRow).getByText('Removed')).toBeTruthy();
    expect(within(repNoticeRow).getByText('Accepted')).toBeTruthy();

    fireEvent.click(screen.getByTestId('orca-peer-board-node-worker-b'));
    const popover = await screen.findByTestId('orca-peer-board-queue-popover');
    expect(within(popover).getByText('Queued task for worker B')).toBeTruthy();
    expect(within(popover).getByText(/Held/)).toBeTruthy();
    expect(within(popover).getByText('Queue paused')).toBeTruthy();

    fireEvent.click(screen.getByTestId('orca-peer-board-node-lead-1'));
    const leadPopover = await screen.findByTestId('orca-peer-board-queue-popover');
    expect(within(leadPopover).getByText('No visible collaboration items queued')).toBeTruthy();

    const queuedRow = screen.getByTestId('orca-peer-board-row-m-queued');
    expect(within(queuedRow).getByText('Queued #2 · held · paused')).toBeTruthy();

    fireEvent.click(screen.getByTestId('orca-peer-board-open-detail-rep-1'));
    const detailPanel = await screen.findByTestId('orca-peer-board-detail-panel');
    expect(within(detailPanel).getByText('Full report body based on ev-1')).toBeTruthy();
    expect(within(detailPanel).getByText('Evidence 1 adopted')).toBeTruthy();
    const unaddressedPanel = within(detailPanel).getByTestId('orca-peer-board-unaddressed-panel');
    expect(within(unaddressedPanel).getByText('Unaddressed correction #2')).toBeTruthy();
    expect(within(unaddressedPanel).getByTestId('orca-peer-board-receipt-lead-corr-2').textContent).toContain('Removed');
    expect(within(unaddressedPanel).getByTestId('orca-peer-board-receipt-reporter-corr-2').textContent).toContain('Accepted');

    fireEvent.click(screen.getByTestId('orca-peer-board-view-center'));
    const flowStage = await screen.findByTestId('orca-peer-board-flow-stage');
    const masks = [...flowStage.querySelectorAll('mask')];
    expect(masks.length).toBeGreaterThan(0);
    for (const mask of masks) {
      expect(mask.getAttribute('maskUnits')).toBe('userSpaceOnUse');
    }

    fireEvent.click(screen.getByTestId('orca-peer-board-trace-back'));
    fireEvent.click(within(screen.getByTestId('orca-peer-board-row-notice:rep-1:corr-2:reporter')).getAllByRole('button')[0]!);
    expect(screen.getByTestId('orca-peer-board-hub-branch-in').getAttribute('data-immediate')).toBe('true');
    expect(screen.getByTestId('orca-peer-board-hub-bell-born').getAttribute('data-immediate')).toBe('true');

    expect(api.setSettings).not.toHaveBeenCalled();
    expect(api.setTeamLinks).not.toHaveBeenCalled();
  });

  it('virtualizes large history windows into bounded DOM rows', async () => {
    const api = installMockBoardApi();
    const bigBatch = Array.from({ length: 500 }, (_, idx) =>
      makeMessage({
        id: `m-bulk-${idx}`,
        summary: `Bulk message #${idx}`,
        createdAt: 1_700_000_000_000 + (500 - idx) * 1000,
        changeSeq: 500 - idx,
      }),
    );

    api.getBoardSnapshot.mockResolvedValueOnce(
      makeSnapshot({
        messages: bigBatch,
        afterSeq: 500,
        hasMore: true,
        nextBeforeCursor: { createdAt: bigBatch.at(-1)!.createdAt, id: bigBatch.at(-1)!.id },
        totalAuthorizedCount: 10_000,
      }),
    );

    renderBoard();
    await screen.findByText('Bulk message #0');
    const renderedRows = screen.getAllByTestId(/^orca-peer-board-row-/);
    expect(renderedRows.length).toBeGreaterThan(0);
    expect(renderedRows.length).toBeLessThan(30);
    expect(screen.getByText('Loaded 500 of 10000')).toBeTruthy();
  });

  it('prevents cache-hit detail race, recall resurrection, live cancel leak, and refreshes live valid edits', async () => {
    const api = installMockBoardApi();
    const ev1 = makeMessage({
      id: 'ev-1',
      summary: 'Evidence one summary',
      createdAt: 1000,
      changeSeq: 1,
    });
    const ev2 = makeMessage({
      id: 'ev-2',
      summary: 'Evidence two summary',
      createdAt: 2000,
      changeSeq: 2,
    });
    const mQueued = makeMessage({
      id: 'm-q',
      deliveryStatus: 'queued',
      summary: 'Queued secret summary',
      createdAt: 3000,
      changeSeq: 3,
    });

    api.getBoardSnapshot.mockResolvedValueOnce(
      makeSnapshot({
        messages: [mQueued, ev2, ev1],
        afterSeq: 3,
      }),
    );

    let resolveEv2!: (value: OrcaBoardMessageDetailResponse) => void;
    const slowEv2Promise = new Promise<OrcaBoardMessageDetailResponse>((resolve) => {
      resolveEv2 = resolve;
    });
    let resolveQueued!: (value: OrcaBoardMessageDetailResponse) => void;
    const slowQueuedPromise = new Promise<OrcaBoardMessageDetailResponse>((resolve) => {
      resolveQueued = resolve;
    });

    api.getMessageDetail.mockImplementation(async (params) => {
      if (params.messageId === 'ev-1') {
        return { ok: true, message: { ...ev1, body: 'BODY_EV1' }, adoptedMessages: [], corrections: [] };
      }
      if (params.messageId === 'ev-2') {
        return slowEv2Promise;
      }
      if (params.messageId === 'm-q') {
        return slowQueuedPromise;
      }
      return { ok: false, errorCode: 'NOT_FOUND', message: 'Missing' };
    });

    renderBoard();
    await screen.findByText('Queued secret summary');

    fireEvent.click(screen.getByTestId('orca-peer-board-open-detail-ev-1'));
    await screen.findByText('BODY_EV1');
    expect(api.getMessageDetail).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('orca-peer-board-trace-back'));
    fireEvent.click(screen.getByTestId('orca-peer-board-open-detail-ev-2'));
    expect(api.getMessageDetail).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByTestId('orca-peer-board-trace-back'));
    fireEvent.click(screen.getByTestId('orca-peer-board-open-detail-ev-1'));
    await screen.findByText('BODY_EV1');
    expect(api.getMessageDetail).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveEv2({ ok: true, message: { ...ev2, body: 'BODY_EV2_LATE' }, adoptedMessages: [], corrections: [] });
      await Promise.resolve();
    });
    expect(screen.getByTestId('orca-peer-board-detail-id').textContent).toBe('ev-1');
    expect(screen.getByTestId('orca-peer-board-detail-body').textContent).toBe('BODY_EV1');
    expect(screen.queryByText('BODY_EV2_LATE')).toBeNull();

    fireEvent.click(screen.getByTestId('orca-peer-board-trace-back'));
    fireEvent.click(screen.getByTestId('orca-peer-board-open-detail-m-q'));

    const cancelledQueued = { ...mQueued, deliveryStatus: 'cancelled' as const, summary: '', changeSeq: 4 };
    api.syncBoardDelta.mockResolvedValueOnce({
      ok: true,
      resetRequired: false,
      teamStatus: 'active',
      cursor: makeSnapshot({ messages: [], afterSeq: 4 }).cursor,
      changes: [cancelledQueued],
      links: null,
      hasMore: false,
      totalAuthorizedCount: 3,
    });

    await act(async () => {
      api.emitBoardChanged({
        kind: 'message_changed',
        hostInstanceId: 'host-1',
        syncEpoch: 1,
        teamId: 'team-1',
        boardEpoch: 1,
        emittedAt: Date.now(),
      });
      await Promise.resolve();
    });

    await screen.findByTestId('orca-peer-board-detail-invalidated');
    expect(screen.queryByText('SECRET_QUEUED_BODY')).toBeNull();

    await act(async () => {
      resolveQueued({
        ok: true,
        message: { ...mQueued, body: 'SECRET_QUEUED_BODY' },
        adoptedMessages: [],
        corrections: [],
      });
      await Promise.resolve();
    });

    expect(screen.getByTestId('orca-peer-board-detail-invalidated')).toBeTruthy();
    expect(screen.queryByText('SECRET_QUEUED_BODY')).toBeNull();

    fireEvent.click(screen.getByTestId('orca-peer-board-trace-back'));
    let resolveSlowErr!: (value: OrcaBoardErrorResponse) => void;
    api.getMessageDetail.mockImplementationOnce(
      () =>
        new Promise<OrcaBoardErrorResponse>((resolve) => {
          resolveSlowErr = resolve;
        }),
    );
    fireEvent.click(screen.getByTestId('orca-peer-board-open-detail-ev-2'));
    fireEvent.click(screen.getByTestId('orca-peer-board-trace-back'));
    fireEvent.click(screen.getByTestId('orca-peer-board-open-detail-ev-1'));
    await screen.findByText('BODY_EV1');
    await act(async () => {
      resolveSlowErr({ ok: false, errorCode: 'INTERNAL', message: 'LATE_ERROR_SHOULD_IGNORE' });
      await Promise.resolve();
    });
    expect(screen.getByTestId('orca-peer-board-detail-body').textContent).toBe('BODY_EV1');
    expect(screen.queryByText('LATE_ERROR_SHOULD_IGNORE')).toBeNull();

    const editedEv1 = { ...ev1, revision: 2, summary: 'Evidence one edited', changeSeq: 5 };
    api.getMessageDetail.mockResolvedValueOnce({
      ok: true,
      message: { ...editedEv1, body: 'BODY_EV1_REV2' },
      adoptedMessages: [],
      corrections: [],
    });
    api.syncBoardDelta.mockResolvedValueOnce({
      ok: true,
      resetRequired: false,
      teamStatus: 'active',
      cursor: makeSnapshot({ messages: [], afterSeq: 5 }).cursor,
      changes: [editedEv1],
      links: null,
      hasMore: false,
      totalAuthorizedCount: 3,
    });

    await act(async () => {
      api.emitBoardChanged({
        kind: 'message_changed',
        hostInstanceId: 'host-1',
        syncEpoch: 1,
        teamId: 'team-1',
        boardEpoch: 1,
        emittedAt: Date.now(),
      });
      await Promise.resolve();
    });

    await screen.findByText('BODY_EV1_REV2');

    const cancelledEv1 = { ...editedEv1, deliveryStatus: 'cancelled' as const, summary: '', changeSeq: 6 };
    api.syncBoardDelta.mockResolvedValueOnce({
      ok: true,
      resetRequired: false,
      teamStatus: 'active',
      cursor: makeSnapshot({ messages: [], afterSeq: 6 }).cursor,
      changes: [cancelledEv1],
      links: null,
      hasMore: false,
      totalAuthorizedCount: 3,
    });

    await act(async () => {
      api.emitBoardChanged({
        kind: 'message_changed',
        hostInstanceId: 'host-1',
        syncEpoch: 1,
        teamId: 'team-1',
        boardEpoch: 1,
        emittedAt: Date.now(),
      });
      await Promise.resolve();
    });

    await screen.findByTestId('orca-peer-board-detail-invalidated');
    expect(screen.queryByText('BODY_EV1_REV2')).toBeNull();
  });

  it('binds detail strictly on adopted navigation and keyboard step, distinguishes recorded/unrestored/multi-correction bells, and keeps Reporter alert routed to Lead', async () => {
    const api = installMockBoardApi();
    const ev1 = makeMessage({ id: 'ev-1', summary: 'Evidence 1', createdAt: 1000, changeSeq: 1 });
    const ev2 = makeMessage({ id: 'ev-2', summary: 'Evidence 2', createdAt: 1500, changeSeq: 2 });
    const rep1 = makeMessage({
      id: 'rep-1',
      channelKind: 'lead_report',
      messageKind: 'report',
      senderSessionId: 'worker-a',
      recipientSessionId: 'lead-1',
      adoptedMessageIds: ['ev-1', 'ev-2'],
      deliveryStatus: 'recorded',
      summary: 'Report 1 recorded',
      createdAt: 2000,
      changeSeq: 3,
      reviewNotices: {
        'corr-1': {
          lead: { clientId: 'l-c1', targetSessionId: 'lead-1', state: 'rejected', errorCode: 'DELIVERY_REMOVED', updatedAt: 2600 },
          reporter: { clientId: 'r-c1', targetSessionId: 'worker-a', state: 'accepted', errorCode: null, updatedAt: 2600 },
        },
        'corr-2': {
          lead: { clientId: 'l-c2', targetSessionId: 'lead-1', state: 'queued', errorCode: null, updatedAt: 2900 },
          reporter: { clientId: 'r-c2', targetSessionId: 'worker-a', state: 'queued', errorCode: null, updatedAt: 2900 },
        },
      },
    });
    const corr1 = makeMessage({
      id: 'corr-1',
      messageKind: 'correction',
      correctsMessageId: 'ev-1',
      senderSessionId: 'worker-b',
      recipientSessionId: 'worker-a',
      summary: 'Correction 1 adopted later',
      createdAt: 2500,
      changeSeq: 4,
    });
    const corr2 = makeMessage({
      id: 'corr-2',
      messageKind: 'correction',
      correctsMessageId: 'ev-2',
      senderSessionId: 'worker-b',
      recipientSessionId: 'worker-a',
      summary: 'Correction 2 still pending',
      createdAt: 2800,
      changeSeq: 5,
    });
    const rep2 = makeMessage({
      id: 'rep-2',
      channelKind: 'lead_report',
      messageKind: 'report',
      senderSessionId: 'worker-a',
      recipientSessionId: 'lead-1',
      adoptedMessageIds: ['corr-1', 'ev-2'],
      deliveryStatus: 'recorded',
      summary: 'Report 2 adopts corr-1',
      createdAt: 3100,
      changeSeq: 6,
    });

    const pendingReviews: OrcaBoardPendingReviewItem[] = [
      {
        report: rep1,
        resolvedByReportId: null,
        pendingCorrections: [corr2],
        receiptsByCorrectionId: rep1.reviewNotices!,
      },
      {
        report: rep2,
        resolvedByReportId: null,
        pendingCorrections: [],
        receiptsByCorrectionId: {},
      },
    ];

    api.getBoardSnapshot.mockResolvedValueOnce(
      makeSnapshot({
        messages: [rep2, corr2, corr1, rep1, ev2, ev1],
        afterSeq: 6,
        liveQueue: makeLiveQueue({
          recipientBusyBySession: { 'lead-1': false, 'worker-a': false, 'worker-b': false },
          queueRestoredBySession: { 'lead-1': true, 'worker-a': true, 'worker-b': false },
          queuedReviewNoticesByClientId: {
            'l-c2': {
              clientId: 'l-c2',
              reportMessageId: 'rep-1',
              correctionId: 'corr-2',
              targetSessionId: 'lead-1',
              recipientRole: 'lead',
              position: 0,
              deliveryMode: 'queue',
              held: false,
              consuming: false,
            },
            'r-c2': {
              clientId: 'r-c2',
              reportMessageId: 'rep-1',
              correctionId: 'corr-2',
              targetSessionId: 'worker-a',
              recipientRole: 'reporter',
              position: 5,
              deliveryMode: 'queue',
              held: false,
              consuming: false,
            },
          },
        }),
      }),
    );
    api.listPendingReviews.mockResolvedValueOnce({ ok: true, reviews: pendingReviews });
    api.getMessageDetail.mockImplementation(async (params) => {
      if (params.messageId === 'rep-1') {
        return { ok: true, message: { ...rep1, body: 'REP1_FULL' }, adoptedMessages: [ev1, ev2], corrections: [corr1, corr2] };
      }
      if (params.messageId === 'ev-2') {
        return { ok: true, message: { ...ev2, body: 'EV2_FULL' }, adoptedMessages: [], corrections: [] };
      }
      if (params.messageId === 'corr-2') {
        return { ok: true, message: { ...corr2, body: 'CORR2_FULL' }, adoptedMessages: [], corrections: [] };
      }
      return { ok: true, message: { ...rep2, body: 'REP2_FULL' }, adoptedMessages: [corr1, ev2], corrections: [] };
    });

    renderBoard();
    await screen.findByText('Report 2 adopts corr-1');

    const badge = screen.getByTestId('orca-peer-board-pending-reviews-badge');
    expect(badge.getAttribute('data-open-count')).toBe('1');
    expect(badge.textContent).toContain('1 reports pending review');

    const rep2Row = screen.getByTestId('orca-peer-board-row-rep-2');
    expect(rep2Row.getAttribute('data-receipt-tone')).toBe('recorded');
    expect(within(rep2Row).getByText('Recorded')).toBeTruthy();

    fireEvent.click(within(screen.getByTestId('orca-peer-board-row-corr-2')).getByRole('button', { name: /Correction 2 still pending/ }));
    expect(screen.getByTestId('orca-peer-board-bell-lead').textContent).toContain('Queued #1');
    expect(screen.getByTestId('orca-peer-board-bell-reporter').textContent).toContain('Queued #6');

    fireEvent.click(screen.getByTestId('orca-peer-board-view-center'));
    await screen.findByTestId('orca-peer-board-flow-stage');
    expect(screen.getByTestId('orca-peer-board-hub-card').textContent).toContain('Collaboration Message Center');
    expect(screen.getByTestId('orca-peer-board-hub-card').textContent).toContain('Corrected cited evidence · pending review');

    fireEvent.click(within(screen.getByTestId('orca-peer-board-row-corr-1')).getByRole('button', { name: /Correction 1 adopted later/ }));
    expect(screen.getByTestId('orca-peer-board-hub-card').textContent).toContain('Correction adopted in report');

    fireEvent.click(screen.getByTestId('orca-peer-board-view-map'));
    await screen.findByTestId('orca-peer-board-map-stage');

    fireEvent.click(screen.getByTestId('orca-peer-board-node-worker-b'));
    const unrestoredPopover = await screen.findByTestId('orca-peer-board-queue-popover');
    expect(unrestoredPopover.getAttribute('data-restored')).toBe('false');
    expect(within(unrestoredPopover).getByText('Queue state unknown')).toBeTruthy();
    expect(within(unrestoredPopover).queryByText('Idle')).toBeNull();

    fireEvent.click(screen.getByTestId('orca-peer-board-node-worker-a'));
    const aheadPopover = await screen.findByTestId('orca-peer-board-queue-popover');
    expect(within(aheadPopover).getByTestId('orca-peer-board-queue-scope-note')).toBeTruthy();

    fireEvent.click(screen.getByTestId('orca-peer-board-open-detail-rep-1'));
    await screen.findByText('REP1_FULL');
    expect(screen.getByTestId('orca-peer-board-unaddressed-panel')).toBeTruthy();

    fireEvent.click(screen.getByTestId('orca-peer-board-adopted-item-ev-2'));
    await screen.findByText('EV2_FULL');
    expect(screen.queryByTestId('orca-peer-board-unaddressed-panel')).toBeNull();
    expect(screen.getByTestId('orca-peer-board-detail-loaded-corrections').textContent).toContain('corr-2');

    fireEvent.click(screen.getByTestId('orca-peer-board-trace-back'));
    await screen.findByText('REP1_FULL');
    expect(screen.getByTestId('orca-peer-board-unaddressed-panel')).toBeTruthy();

    fireEvent.keyDown(window, { key: 'ArrowRight' });
    await waitFor(() => {
      expect(screen.getByTestId('orca-peer-board-detail-id').textContent).not.toBe('rep-1');
    });

    fireEvent.click(screen.getByTestId('orca-peer-board-follow-toggle'));
    await screen.findByTestId('orca-peer-board-stream-list');
  });

  it('keeps Reporter notice alert branch anchored to Lead, halts undelivered routes in both views, and separates multi-report correction reviews', async () => {
    const api = installMockBoardApi();
    const cancelledMsg = makeMessage({
      id: 'm-cancelled',
      deliveryStatus: 'cancelled',
      summary: 'SHOULD_NOT_SHOW',
      createdAt: 1000,
      changeSeq: 1,
    });
    const rep1 = makeMessage({
      id: 'rep-1',
      channelKind: 'lead_report',
      messageKind: 'report',
      senderSessionId: 'worker-a',
      recipientSessionId: 'lead-1',
      adoptedMessageIds: ['ev-shared'],
      deliveryStatus: 'recorded',
      createdAt: 2000,
      changeSeq: 2,
      reviewNotices: {
        'corr-shared': {
          lead: { clientId: 'r1-l', targetSessionId: 'lead-1', state: 'rejected', errorCode: 'DELIVERY_REMOVED', updatedAt: 3100 },
          reporter: { clientId: 'r1-r', targetSessionId: 'worker-a', state: 'accepted', errorCode: null, updatedAt: 3100 },
        },
      },
    });
    const rep3 = makeMessage({
      id: 'rep-3',
      channelKind: 'lead_report',
      messageKind: 'report',
      senderSessionId: 'worker-b',
      recipientSessionId: 'lead-1',
      adoptedMessageIds: ['ev-shared'],
      deliveryStatus: 'recorded',
      createdAt: 2200,
      changeSeq: 3,
      reviewNotices: {
        'corr-shared': {
          lead: { clientId: 'r3-l', targetSessionId: 'lead-1', state: 'queued', errorCode: null, updatedAt: 3200 },
          reporter: { clientId: 'r3-r', targetSessionId: 'worker-b', state: 'unknown', errorCode: null, updatedAt: 3200 },
        },
      },
    });
    const corrShared = makeMessage({
      id: 'corr-shared',
      messageKind: 'correction',
      correctsMessageId: 'ev-shared',
      senderSessionId: 'worker-b',
      recipientSessionId: 'worker-a',
      summary: 'Shared correction affecting rep-1 and rep-3',
      createdAt: 3000,
      changeSeq: 4,
    });

    const pendingReviews: OrcaBoardPendingReviewItem[] = [
      {
        report: rep1,
        resolvedByReportId: null,
        pendingCorrections: [corrShared],
        receiptsByCorrectionId: rep1.reviewNotices!,
      },
      {
        report: rep3,
        resolvedByReportId: null,
        pendingCorrections: [corrShared],
        receiptsByCorrectionId: rep3.reviewNotices!,
      },
    ];

    api.getBoardSnapshot.mockResolvedValueOnce(
      makeSnapshot({
        messages: [corrShared, rep3, rep1, cancelledMsg],
        afterSeq: 4,
        liveQueue: makeLiveQueue({
          queuedReviewNoticesByClientId: {
            'r3-l': {
              clientId: 'r3-l',
              reportMessageId: 'rep-3',
              correctionId: 'corr-shared',
              targetSessionId: 'lead-1',
              recipientRole: 'lead',
              position: 0,
              deliveryMode: 'queue',
              held: false,
              consuming: false,
            },
          },
        }),
      }),
    );
    api.listPendingReviews.mockResolvedValueOnce({ ok: true, reviews: pendingReviews });
    api.getMessageDetail.mockResolvedValueOnce({
      ok: true,
      message: { ...corrShared, body: 'SHARED_CORR_BODY' },
      adoptedMessages: [],
      corrections: [],
    });

    renderBoard();
    await screen.findByTestId('orca-peer-board-row-corr-shared');

    fireEvent.click(
      within(screen.getByTestId('orca-peer-board-row-m-cancelled')).getByRole('button', { name: /Cancelled/ }),
    );
    const mapStage = screen.getByTestId('orca-peer-board-map-stage');
    const blockedPrimary = mapStage.querySelector('path[data-edge-kind="primary"][data-edge-blocked="true"]');
    expect(blockedPrimary).toBeTruthy();
    expect(blockedPrimary?.getAttribute('marker-end')).toBeNull();

    fireEvent.click(screen.getByTestId('orca-peer-board-view-center'));
    const flowStage = await screen.findByTestId('orca-peer-board-flow-stage');
    expect(flowStage.querySelector('path[data-flow-leg="in"][data-edge-blocked="true"]')).toBeTruthy();
    expect(flowStage.querySelector('path[data-flow-leg="out"]')).toBeNull();

    fireEvent.click(screen.getByTestId('orca-peer-board-view-map'));
    await screen.findByTestId('orca-peer-board-map-stage');

    fireEvent.click(
      within(screen.getByTestId('orca-peer-board-row-notice:rep-1:corr-shared:reporter')).getByRole('button', {
        name: /Shared correction affecting rep-1 and rep-3/,
      }),
    );
    const alertEdge = screen
      .getByTestId('orca-peer-board-map-stage')
      .querySelector('path[data-edge-kind="alert"]');
    expect(alertEdge?.getAttribute('data-to-session')).toBe('lead-1');
    expect(alertEdge?.getAttribute('data-edge-blocked')).toBe('true');
    expect(alertEdge?.getAttribute('marker-end')).toBeNull();
    expect(screen.getByTestId('orca-peer-board-node-lead-1').getAttribute('data-role-state')).toBe('undelivered');
    expect(screen.getByTestId('orca-peer-board-node-worker-a').getAttribute('data-role-state')).toBe('idle');

    fireEvent.click(screen.getByTestId('orca-peer-board-open-detail-corr-shared'));
    await screen.findByText('SHARED_CORR_BODY');
    expect(screen.getByTestId('orca-peer-board-receipt-lead-rep-1-corr-shared').textContent).toContain('Removed');
    expect(screen.getByTestId('orca-peer-board-receipt-lead-rep-3-corr-shared').textContent).toContain('Queued #1');
    expect(screen.getByTestId('orca-peer-board-receipt-reporter-rep-3-corr-shared').textContent).toContain('Unconfirmed');
  });

  it('T9a & T3a/T3b: never serves cached off-window cancelled plaintext, clears stale detail on reconnect, and clears in-flight detail spinner on reload', async () => {
    const api = installMockBoardApi();
    const offWindowEvidence = makeMessage({
      id: 'm-off-window',
      senderSessionId: 'worker-a',
      recipientSessionId: 'worker-b',
      deliveryStatus: 'queued',
      summary: 'Off-window evidence summary',
      createdAt: 1000,
      changeSeq: 1,
    });
    const repInWindow = makeMessage({
      id: 'rep-win',
      channelKind: 'lead_report',
      messageKind: 'report',
      senderSessionId: 'worker-b',
      recipientSessionId: 'lead-1',
      adoptedMessageIds: ['m-off-window'],
      deliveryStatus: 'recorded',
      summary: 'In-window report citing off-window evidence',
      createdAt: 2000,
      changeSeq: 2,
    });
    const host2Msg = makeMessage({
      id: 'm-host-2',
      senderSessionId: 'worker-a',
      recipientSessionId: 'worker-b',
      deliveryStatus: 'accepted',
      summary: 'Host 2 fresh message',
      createdAt: 3000,
      changeSeq: 1,
    });

    api.getBoardSnapshot
      .mockResolvedValueOnce(
        makeSnapshot({
          messages: [repInWindow],
          afterSeq: 2,
          hasMore: true,
          nextBeforeCursor: { createdAt: 2000, id: 'rep-win' },
          totalAuthorizedCount: 2,
        }),
      )
      .mockResolvedValueOnce(
        makeSnapshot({
          messages: [host2Msg],
          afterSeq: 1,
          hostInstanceId: 'host-2',
          syncEpoch: 2,
          totalAuthorizedCount: 1,
        }),
      )
      .mockResolvedValueOnce(
        makeSnapshot({
          messages: [host2Msg],
          afterSeq: 1,
          hostInstanceId: 'host-2',
          syncEpoch: 2,
          totalAuthorizedCount: 1,
        }),
      );

    const slowDetailDeferred = makeDeferred<OrcaBoardMessageDetailResponse>();
    let offWindowFetches = 0;
    let host2DetailCalls = 0;
    api.getMessageDetail.mockImplementation(async (params) => {
      if (params.messageId === 'rep-win') {
        return {
          ok: true,
          message: { ...repInWindow, body: 'REPORT_WIN_BODY' },
          adoptedMessages: [offWindowEvidence],
          corrections: [],
        };
      }
      if (params.messageId === 'm-off-window') {
        offWindowFetches += 1;
        if (offWindowFetches === 1) {
          return {
            ok: true,
            message: { ...offWindowEvidence, body: 'OFFWINDOW_SECRET_BEFORE_CANCEL' },
            adoptedMessages: [],
            corrections: [],
          };
        }
        return {
          ok: true,
          message: { ...offWindowEvidence, deliveryStatus: 'cancelled', body: '', summary: '', changeSeq: 3 },
          adoptedMessages: [],
          corrections: [],
        };
      }
      if (params.messageId === 'm-host-2') {
        host2DetailCalls += 1;
        if (host2DetailCalls === 1) return slowDetailDeferred.promise;
        return {
          ok: true,
          message: { ...host2Msg, body: 'HOST2_BODY_AFTER_RELOAD' },
          adoptedMessages: [],
          corrections: [],
        };
      }
      return { ok: false, errorCode: 'NOT_FOUND', message: 'Not found' };
    });

    renderBoard();
    await screen.findByText('In-window report citing off-window evidence');

    fireEvent.click(screen.getByTestId('orca-peer-board-open-detail-rep-win'));
    await screen.findByText('REPORT_WIN_BODY');
    fireEvent.click(screen.getByTestId('orca-peer-board-adopted-item-m-off-window'));
    await screen.findByText('OFFWINDOW_SECRET_BEFORE_CANCEL');
    fireEvent.click(screen.getByTestId('orca-peer-board-trace-back'));
    fireEvent.click(screen.getByTestId('orca-peer-board-trace-back'));

    api.syncBoardDelta.mockResolvedValueOnce({
      ok: true,
      teamStatus: 'active',
      resetRequired: false,
      cursor: makeSnapshot({ messages: [], afterSeq: 3 }).cursor,
      changes: [{ ...offWindowEvidence, deliveryStatus: 'cancelled', summary: '', changeSeq: 3 }],
      links: null,
      hasMore: false,
      totalAuthorizedCount: 2,
    });
    act(() => {
      api.emitBoardChanged(
        {
          kind: 'message_changed',
          hostInstanceId: 'host-1',
          syncEpoch: 1,
          teamId: 'team-1',
          boardEpoch: 1,
          latestSeq: 3,
          emittedAt: Date.now(),
        },
        { dataOwnerId: 'owner-1', ownerGeneration: 1 },
      );
    });
    await waitFor(() => expect(api.syncBoardDelta).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByTestId('orca-peer-board-open-detail-rep-win'));
    await screen.findByText('REPORT_WIN_BODY');
    fireEvent.click(screen.getByTestId('orca-peer-board-adopted-item-m-off-window'));
    await screen.findByTestId('orca-peer-board-detail-invalidated');
    expect(screen.queryByText('OFFWINDOW_SECRET_BEFORE_CANCEL')).toBeNull();

    act(() => {
      api.emitBoardChanged(
        {
          kind: 'team_reset',
          hostInstanceId: 'host-2',
          syncEpoch: 2,
          teamId: 'team-1',
          boardEpoch: 1,
          emittedAt: Date.now(),
        },
        { dataOwnerId: 'owner-1', ownerGeneration: 1 },
      );
    });
    await screen.findByText('Host 2 fresh message');
    expect(screen.queryByTestId('orca-peer-board-detail-panel')).toBeNull();

    fireEvent.click(screen.getByTestId('orca-peer-board-open-detail-m-host-2'));
    await screen.findByTestId('orca-peer-board-detail-panel');
    fireEvent.click(screen.getByTestId('orca-peer-board-reload'));
    await waitFor(() => expect(api.getBoardSnapshot).toHaveBeenCalledTimes(3));
    expect(screen.queryByTestId('orca-peer-board-detail-panel')).toBeNull();

    act(() => {
      slowDetailDeferred.resolve({
        ok: true,
        message: { ...host2Msg, body: 'LATE_STALE_BODY' },
        adoptedMessages: [],
        corrections: [],
      });
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByTestId('orca-peer-board-detail-panel')).toBeNull();

    fireEvent.click(screen.getByTestId('orca-peer-board-open-detail-m-host-2'));
    await screen.findByText('HOST2_BODY_AFTER_RELOAD');
  });

  it('T4b/T4c, T5 & T6b/T6c: prevents phantom rows on initial snapshot failure, preserves current review error, auto-clears transient errors on recovery, and blocks same-view stale review overwrites', async () => {
    const api = installMockBoardApi();
    const rep1 = makeMessage({
      id: 'rep-1',
      channelKind: 'lead_report',
      messageKind: 'report',
      senderSessionId: 'worker-a',
      recipientSessionId: 'lead-1',
      adoptedMessageIds: ['ev-1'],
      deliveryStatus: 'recorded',
      summary: 'Report 1',
      createdAt: 1000,
      changeSeq: 1,
    });
    const corr1 = makeMessage({
      id: 'corr-1',
      messageKind: 'correction',
      senderSessionId: 'worker-b',
      recipientSessionId: 'worker-a',
      correctsMessageId: 'ev-1',
      summary: 'Correction 1',
      createdAt: 2000,
      changeSeq: 2,
    });
    const m3 = makeMessage({
      id: 'm-3',
      summary: 'Message after recovery',
      createdAt: 3000,
      changeSeq: 3,
    });
    const openReview: OrcaBoardPendingReviewItem = {
      report: rep1,
      resolvedByReportId: null,
      pendingCorrections: [corr1],
      receiptsByCorrectionId: {
        'corr-1': {
          lead: { clientId: 'r-l', targetSessionId: 'lead-1', state: 'queued', errorCode: null, updatedAt: 2100 },
          reporter: { clientId: 'r-r', targetSessionId: 'worker-a', state: 'accepted', errorCode: null, updatedAt: 2100 },
        },
      },
    };
    const resolvedReview: OrcaBoardPendingReviewItem = {
      report: rep1,
      resolvedByReportId: 'rep-2',
      pendingCorrections: [],
      receiptsByCorrectionId: {},
    };

    const snap2Deferred = makeDeferred<OrcaBoardSnapshotResponse>();
    const rev1Deferred = makeDeferred<OrcaBoardPendingReviewsResponse>();
    const revErrDeferred = makeDeferred<OrcaBoardErrorResponse>();
    const staleRevSuccessDeferred = makeDeferred<OrcaBoardPendingReviewsResponse>();
    const staleRevErrDeferred = makeDeferred<OrcaBoardErrorResponse>();

    api.getBoardSnapshot
      .mockResolvedValueOnce({ ok: false, errorCode: 'STORAGE_UNAVAILABLE', message: 'INITIAL_SNAP_ERR' })
      .mockImplementationOnce(() => snap2Deferred.promise);

    let revCall = 0;
    api.listPendingReviews.mockImplementation(() => {
      revCall += 1;
      if (revCall === 1) return rev1Deferred.promise;
      if (revCall === 2) return revErrDeferred.promise;
      if (revCall === 3) return staleRevSuccessDeferred.promise;
      if (revCall === 4) return Promise.resolve({ ok: true, reviews: [resolvedReview] });
      if (revCall === 5) return staleRevErrDeferred.promise;
      return Promise.resolve({ ok: true, reviews: [openReview] });
    });

    renderBoard();
    await screen.findByTestId('orca-peer-board-error-bar');
    act(() => {
      rev1Deferred.resolve({ ok: true, reviews: [openReview] });
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByTestId('orca-peer-board-row-notice:rep-1:corr-1:lead')).toBeNull();
    expect(screen.queryByTestId('orca-peer-board-pending-reviews-badge')).toBeNull();

    fireEvent.click(screen.getByTestId('orca-peer-board-reload'));
    act(() => {
      revErrDeferred.resolve({ ok: false, errorCode: 'STORAGE_UNAVAILABLE', message: 'CURRENT_VALID_REVIEWS_ERROR' });
    });
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      snap2Deferred.resolve(makeSnapshot({ messages: [corr1, rep1], afterSeq: 2, totalAuthorizedCount: 2 }));
    });
    await screen.findByText('Report 1');
    const reviewsErrBar = screen.getByTestId('orca-peer-board-error-bar');
    expect(reviewsErrBar.getAttribute('data-error-source')).toBe('reviews');
    expect(reviewsErrBar.getAttribute('data-error-code')).toBe('STORAGE_UNAVAILABLE');
    expect(reviewsErrBar.textContent).not.toContain('CURRENT_VALID_REVIEWS_ERROR');
    expect(screen.getByTestId('orca-peer-board-reviews-error-badge')).toBeTruthy();

    api.syncBoardDelta
      .mockResolvedValueOnce({ ok: false, errorCode: 'STORAGE_UNAVAILABLE', message: 'DELTA_TRANSIENT_LOCK' })
      .mockResolvedValueOnce({
        ok: true,
        teamStatus: 'active',
        resetRequired: false,
        cursor: makeSnapshot({ messages: [], afterSeq: 3 }).cursor,
        changes: [m3],
        links: null,
        hasMore: false,
        totalAuthorizedCount: 3,
      })
      .mockResolvedValueOnce({
        ok: true,
        teamStatus: 'active',
        resetRequired: false,
        cursor: makeSnapshot({ messages: [], afterSeq: 4 }).cursor,
        changes: [{ ...rep1, changeSeq: 4 }],
        links: null,
        hasMore: false,
        totalAuthorizedCount: 3,
      })
      .mockResolvedValueOnce({
        ok: true,
        teamStatus: 'active',
        resetRequired: false,
        cursor: makeSnapshot({ messages: [], afterSeq: 5 }).cursor,
        changes: [{ ...corr1, changeSeq: 5 }],
        links: null,
        hasMore: false,
        totalAuthorizedCount: 3,
      });

    act(() => {
      api.emitBoardChanged(
        { kind: 'message_changed', hostInstanceId: 'host-1', syncEpoch: 1, teamId: 'team-1', boardEpoch: 1, latestSeq: 3, emittedAt: 10 },
        { dataOwnerId: 'owner-1', ownerGeneration: 1 },
      );
    });
    await waitFor(() =>
      expect(screen.getByTestId('orca-peer-board-error-bar').getAttribute('data-error-source')).toBe('board'),
    );
    expect(screen.getByTestId('orca-peer-board-error-bar').textContent).not.toContain('DELTA_TRANSIENT_LOCK');

    act(() => {
      api.emitBoardChanged(
        { kind: 'message_changed', hostInstanceId: 'host-1', syncEpoch: 1, teamId: 'team-1', boardEpoch: 1, latestSeq: 3, emittedAt: 20 },
        { dataOwnerId: 'owner-1', ownerGeneration: 1 },
      );
    });
    await screen.findByText('Message after recovery');
    expect(screen.getByTestId('orca-peer-board-error-bar').getAttribute('data-error-source')).toBe('reviews');
    expect(screen.getByTestId('orca-peer-board-error-bar').textContent).not.toContain('CURRENT_VALID_REVIEWS_ERROR');

    act(() => {
      api.emitBoardChanged(
        { kind: 'queue_changed', hostInstanceId: 'host-1', syncEpoch: 1, teamId: 'team-1', emittedAt: 30 },
        { dataOwnerId: 'owner-1', ownerGeneration: 1 },
      );
    });
    await waitFor(() => expect(api.listPendingReviews).toHaveBeenCalledTimes(3));

    act(() => {
      api.emitBoardChanged(
        { kind: 'message_changed', hostInstanceId: 'host-1', syncEpoch: 1, teamId: 'team-1', boardEpoch: 1, latestSeq: 4, emittedAt: 40 },
        { dataOwnerId: 'owner-1', ownerGeneration: 1 },
      );
    });
    await waitFor(() => expect(api.listPendingReviews).toHaveBeenCalledTimes(4));
    await waitFor(() => expect(screen.queryByTestId('orca-peer-board-error-bar')).toBeNull());
    expect(screen.queryByTestId('orca-peer-board-reviews-error-badge')).toBeNull();
    expect(screen.queryByTestId('orca-peer-board-pending-reviews-badge')).toBeNull();

    act(() => {
      staleRevSuccessDeferred.resolve({ ok: true, reviews: [openReview] });
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByTestId('orca-peer-board-pending-reviews-badge')).toBeNull();

    act(() => {
      api.emitBoardChanged(
        { kind: 'queue_changed', hostInstanceId: 'host-1', syncEpoch: 1, teamId: 'team-1', emittedAt: 50 },
        { dataOwnerId: 'owner-1', ownerGeneration: 1 },
      );
    });
    await waitFor(() => expect(api.listPendingReviews).toHaveBeenCalledTimes(5));

    act(() => {
      api.emitBoardChanged(
        { kind: 'message_changed', hostInstanceId: 'host-1', syncEpoch: 1, teamId: 'team-1', boardEpoch: 1, latestSeq: 5, emittedAt: 60 },
        { dataOwnerId: 'owner-1', ownerGeneration: 1 },
      );
    });
    await waitFor(() => expect(api.listPendingReviews).toHaveBeenCalledTimes(6));
    await screen.findByTestId('orca-peer-board-pending-reviews-badge');

    act(() => {
      staleRevErrDeferred.resolve({ ok: false, errorCode: 'STORAGE_UNAVAILABLE', message: 'STALE_SAME_VIEW_REVIEW_ERR' });
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByTestId('orca-peer-board-error-bar')).toBeNull();
  });

  it('T7a/T7c & T8a/T8b: scopes peer channel cleanly, re-subscribes hot settings across account switch without disabled flash, drains >16 delta pages with zero-progress guard, and drains dirty pushes on failed reload', async () => {
    const api = installMockBoardApi();
    const acct2SettingsGate = makeDeferred<OrcaPeerCollabSettingsView>();
    const acct1Settings: OrcaPeerCollabSettingsView = {
      enabled: true,
      effectiveEnabled: true,
      envMode: 'on',
      isCustomized: true,
      defaults: { enabled: false },
    };
    const acct2Disabled: OrcaPeerCollabSettingsView = {
      enabled: false,
      effectiveEnabled: false,
      envMode: 'on',
      isCustomized: true,
      defaults: { enabled: false },
    };
    const acct2Enabled: OrcaPeerCollabSettingsView = {
      enabled: true,
      effectiveEnabled: true,
      envMode: 'on',
      isCustomized: true,
      defaults: { enabled: false },
    };

    let settingsCall = 0;
    api.getSettings.mockImplementation(() => {
      settingsCall += 1;
      if (settingsCall === 1) return Promise.resolve(acct1Settings);
      if (settingsCall === 2) return acct2SettingsGate.promise;
      return Promise.resolve(acct2Enabled);
    });

    const mInit = makeMessage({ id: 'm-init', summary: 'Initial msg', createdAt: 1000, changeSeq: 1 });
    const rep1 = makeMessage({
      id: 'rep-t7',
      channelKind: 'lead_report',
      messageKind: 'report',
      senderSessionId: 'worker-a',
      recipientSessionId: 'lead-1',
      adoptedMessageIds: ['m-init'],
      deliveryStatus: 'recorded',
      summary: 'Report T7',
      createdAt: 1500,
      changeSeq: 2,
    });
    const corrT7 = makeMessage({
      id: 'corr-t7',
      messageKind: 'correction',
      senderSessionId: 'worker-b',
      recipientSessionId: 'worker-a',
      correctsMessageId: 'm-init',
      summary: 'Corr T7',
      createdAt: 1600,
      changeSeq: 3,
    });
    api.listPendingReviews.mockResolvedValue({
      ok: true,
      reviews: [
        {
          report: rep1,
          resolvedByReportId: null,
          pendingCorrections: [corrT7],
          receiptsByCorrectionId: {},
        },
      ],
    });

    const failedReloadDeferred = makeDeferred<OrcaBoardErrorResponse>();
    let snapCalls = 0;
    api.getBoardSnapshot.mockImplementation(async (req) => {
      snapCalls += 1;
      if (req.channelKind === 'peer') {
        return makeSnapshot({ messages: [corrT7, mInit], afterSeq: 3, channelKind: 'peer', totalAuthorizedCount: 2 });
      }
      if (snapCalls === 4) {
        return failedReloadDeferred.promise;
      }
      return makeSnapshot({ messages: [corrT7, rep1, mInit], afterSeq: 3, totalAuthorizedCount: 3 });
    });

    render(
      <WorkerTeamView
        open
        onClose={vi.fn()}
        lead={{ name: 'Lead', computer: { name: 'Mac', platform: 'darwin', isCurrent: true } }}
        draft={emptyDraft}
        existingMembers={existingMembers}
        existingTeamId="team-1"
        existingLeadSessionId="lead-1"
        onDraftChange={vi.fn()}
        devices={[]}
        roles={[]}
        companions={[]}
        limits={{ activeCount: 2, softLimit: 5, hardLimit: 8 }}
        restoreMember={() => createWorkerDraft(false)}
        changeRole={(v) => v}
        validateMember={() => true}
        modelLabel={() => 'GPT-5'}
        Editor={() => null}
        onSubmit={vi.fn()}
      />,
    );

    const openBtn = await screen.findByTestId('worker-team-peer-board-button');
    fireEvent.click(openBtn);
    await screen.findByTestId('orca-peer-board-pending-reviews-badge');

    fireEvent.click(screen.getByTestId('orca-peer-board-channel-peer'));
    await waitFor(() =>
      expect(screen.getByTestId('orca-peer-board-view').getAttribute('data-channel-kind')).toBe('peer'),
    );
    expect(screen.queryByTestId('orca-peer-board-pending-reviews-badge')).toBeNull();
    expect(screen.queryByTestId('orca-peer-board-row-notice:rep-t7:corr-t7:lead')).toBeNull();
    expect(screen.queryByTestId('orca-peer-board-bell-lead')).toBeNull();

    let deltaSeq = 3;
    let deltaCount = 0;
    let zeroProgressMode = false;
    api.syncBoardDelta.mockImplementation(async (req) => {
      deltaCount += 1;
      if (zeroProgressMode) {
        return {
          ok: true,
          teamStatus: 'active',
          resetRequired: false,
          cursor: makeSnapshot({ messages: [], afterSeq: req.afterSeq, channelKind: req.channelKind ?? null }).cursor,
          changes: [],
          links: null,
          hasMore: true,
          totalAuthorizedCount: 22,
        };
      }
      if (deltaCount <= 18) {
        deltaSeq += 1;
        return {
          ok: true,
          teamStatus: 'active',
          resetRequired: false,
          cursor: makeSnapshot({ messages: [], afterSeq: deltaSeq, channelKind: req.channelKind ?? null }).cursor,
          changes: [
            makeMessage({
              id: `burst-${deltaCount}`,
              summary: `Burst message ${deltaCount}`,
              createdAt: 2000 + deltaCount,
              changeSeq: deltaSeq,
            }),
          ],
          links: null,
          hasMore: deltaCount < 18,
          totalAuthorizedCount: 2 + deltaCount,
        };
      }
      deltaSeq += 1;
      return {
        ok: true,
        teamStatus: 'active',
        resetRequired: false,
        cursor: makeSnapshot({ messages: [], afterSeq: deltaSeq, channelKind: req.channelKind ?? null }).cursor,
        changes: [
          makeMessage({
            id: 'during-failed-reload',
            summary: 'Message arrived during failed reload',
            createdAt: 5000,
            changeSeq: deltaSeq,
          }),
        ],
        links: null,
        hasMore: false,
        totalAuthorizedCount: 21,
      };
    });

    act(() => {
      api.emitBoardChanged(
        { kind: 'message_changed', hostInstanceId: 'host-1', syncEpoch: 1, teamId: 'team-1', boardEpoch: 1, latestSeq: 21, emittedAt: 100 },
        { dataOwnerId: 'owner-1', ownerGeneration: 1 },
      );
    });
    await waitFor(() =>
      expect(screen.getByTestId('orca-peer-board-view').getAttribute('data-after-seq')).toBe('21'),
    );
    expect(deltaCount).toBe(18);
    expect(screen.getByText('Burst message 18')).toBeTruthy();

    fireEvent.click(screen.getByTestId('orca-peer-board-channel-all'));
    await screen.findByTestId('orca-peer-board-pending-reviews-badge');
    const callsBeforeReload = deltaCount;
    fireEvent.click(screen.getByTestId('orca-peer-board-reload'));
    act(() => {
      api.emitBoardChanged(
        { kind: 'message_changed', hostInstanceId: 'host-1', syncEpoch: 1, teamId: 'team-1', boardEpoch: 1, latestSeq: 22, emittedAt: 200 },
        { dataOwnerId: 'owner-1', ownerGeneration: 1 },
      );
    });
    act(() => {
      failedReloadDeferred.resolve({ ok: false, errorCode: 'STORAGE_UNAVAILABLE', message: 'RELOAD_TEMP_FAIL' });
    });
    await waitFor(() => expect(deltaCount).toBeGreaterThan(callsBeforeReload));
    await screen.findByText('Message arrived during failed reload');
    expect(screen.queryByTestId('orca-peer-board-error-bar')).toBeNull();

    zeroProgressMode = true;
    const beforeZeroProgress = deltaCount;
    act(() => {
      api.emitBoardChanged(
        { kind: 'message_changed', hostInstanceId: 'host-1', syncEpoch: 1, teamId: 'team-1', boardEpoch: 1, latestSeq: 99, emittedAt: 300 },
        { dataOwnerId: 'owner-1', ownerGeneration: 1 },
      );
    });
    await screen.findByTestId('orca-peer-board-error-bar');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(deltaCount).toBe(beforeZeroProgress + 1);

    act(() => {
      setDataOwnerGeneration('owner-2', 2);
    });
    expect(screen.queryByTestId('orca-peer-board-terminal-banner')).toBeNull();

    act(() => {
      acct2SettingsGate.resolve(acct2Disabled);
    });
    await screen.findByTestId('orca-peer-board-terminal-banner');

    fireEvent.click(screen.getByTestId('orca-peer-board-back'));
    expect(screen.queryByTestId('worker-team-peer-board-button')).toBeNull();

    act(() => {
      api.emitBoardChanged(
        { kind: 'enabled', hostInstanceId: 'host-1', syncEpoch: 1, teamId: null, emittedAt: 400 },
        { dataOwnerId: 'owner-1', ownerGeneration: 1 },
      );
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByTestId('worker-team-peer-board-button')).toBeNull();

    act(() => {
      api.emitBoardChanged(
        { kind: 'enabled', hostInstanceId: 'host-2', syncEpoch: 2, teamId: null, emittedAt: 500 },
        { dataOwnerId: 'owner-2', ownerGeneration: 2 },
      );
    });
    await screen.findByTestId('worker-team-peer-board-button');
  });

  it('V2a/V2b, V4, V5, V7a/V7b/V7c & T8a retry: preserves monotonic invalidation before delta, refreshes open report on new correction or same-count swap, masks cross-channel child on delta/failure/reopen/late response, displays zero-hit scope note, and recovers cleanly from DELTA_STALLED via Retry', async () => {
    const api = installMockBoardApi();
    const basePeer = makeMessage({
      id: 'm-base',
      summary: 'Base evidence',
      createdAt: 1000,
      changeSeq: 1,
    });
    const zeroPeer = makeMessage({
      id: 'm-zero',
      summary: 'Zero corrections target',
      createdAt: 1100,
      changeSeq: 2,
    });
    const qRace = makeMessage({
      id: 'm-race',
      deliveryStatus: 'queued',
      summary: 'RACE_SECRET_BEFORE_DELTA',
      createdAt: 1200,
      changeSeq: 3,
    });
    const qCross = makeMessage({
      id: 'm-cross',
      deliveryStatus: 'queued',
      summary: 'CROSS_SECRET_ADOPTED',
      createdAt: 1300,
      changeSeq: 4,
    });
    const rep1 = makeMessage({
      id: 'rep-1',
      channelKind: 'lead_report',
      messageKind: 'report',
      senderSessionId: 'worker-a',
      recipientSessionId: 'lead-1',
      deliveryStatus: 'recorded',
      adoptedMessageIds: ['m-base', 'm-race', 'm-cross'],
      summary: 'Report one',
      createdAt: 1400,
      changeSeq: 5,
    });
    const corr1 = makeMessage({
      id: 'corr-1',
      messageKind: 'correction',
      correctsMessageId: 'm-base',
      summary: 'Correction one',
      createdAt: 1500,
      changeSeq: 6,
    });
    const corr2 = makeMessage({
      id: 'corr-2',
      messageKind: 'correction',
      correctsMessageId: 'm-base',
      summary: 'Correction two live',
      createdAt: 1600,
      changeSeq: 7,
    });
    const corrSwap = makeMessage({
      id: 'corr-swap',
      messageKind: 'correction',
      correctsMessageId: 'm-base',
      summary: 'Correction swapped same count',
      createdAt: 1650,
      changeSeq: 8,
    });
    const corrForZero = makeMessage({
      id: 'corr-zero',
      messageKind: 'correction',
      correctsMessageId: 'm-zero',
      summary: 'Late correction for zero',
      createdAt: 1700,
      changeSeq: 9,
    });

    let repCorrections: OrcaBoardMessageSummary[] = [corr1];
    let qRaceCancelled = true;
    let qCrossCancelled = false;
    let failCrossDetailOnce = false;
    let holdFirstCrossDetail: ReturnType<typeof makeDeferred<OrcaBoardMessageDetailResponse>> | null = null;
    let currentChannel: 'lead_report' | null = null;
    let detailRpcById: Record<string, number> = {};

    api.getBoardSnapshot.mockImplementation(async (req) => {
      currentChannel = req.channelKind === 'lead_report' ? 'lead_report' : null;
      if (currentChannel === 'lead_report') {
        return makeSnapshot({
          channelKind: 'lead_report',
          messages: [rep1],
          afterSeq: 10,
          totalAuthorizedCount: 1,
        });
      }
      return makeSnapshot({
        channelKind: null,
        messages: [corr1, rep1, qCross, qRace, zeroPeer, basePeer],
        afterSeq: 6,
        totalAuthorizedCount: 6,
      });
    });

    api.listPendingReviews.mockResolvedValue({
      ok: true,
      reviews: [
        {
          report: rep1,
          resolvedByReportId: null,
          pendingCorrections: [corr1],
          receiptsByCorrectionId: {},
        },
      ],
    });

    api.getMessageDetail.mockImplementation(async (req) => {
      detailRpcById[req.messageId] = (detailRpcById[req.messageId] ?? 0) + 1;
      if (req.messageId === 'm-race') {
        return {
          ok: true,
          message: {
            ...qRace,
            deliveryStatus: qRaceCancelled ? 'cancelled' : 'queued',
            changeSeq: qRaceCancelled ? 7 : 3,
            summary: qRaceCancelled ? '' : qRace.summary,
            body: qRaceCancelled ? '' : 'RACE_SECRET_BODY',
          },
          adoptedMessages: [],
          corrections: [],
        };
      }
      if (req.messageId === 'm-zero') {
        return {
          ok: true,
          message: { ...zeroPeer, body: 'M_ZERO_BODY' },
          adoptedMessages: [],
          corrections: [],
        };
      }
      if (req.messageId === 'rep-1') {
        if (holdFirstCrossDetail) {
          const d = holdFirstCrossDetail;
          holdFirstCrossDetail = null;
          return d.promise;
        }
        if (failCrossDetailOnce) {
          failCrossDetailOnce = false;
          return { ok: false, errorCode: 'STORAGE_UNAVAILABLE', message: 'CROSS_REVERIFY_FAIL' };
        }
        return {
          ok: true,
          message: { ...rep1, body: 'REP1_BODY' },
          adoptedMessages: [
            basePeer,
            qRaceCancelled
              ? { ...qRace, deliveryStatus: 'cancelled', changeSeq: 7, summary: '' }
              : qRace,
            qCrossCancelled
              ? { ...qCross, deliveryStatus: 'cancelled', changeSeq: 11, summary: '' }
              : qCross,
          ],
          corrections: repCorrections,
        };
      }
      return {
        ok: true,
        message: { ...basePeer, body: 'BASE_BODY' },
        adoptedMessages: [],
        corrections: [],
      };
    });

    renderBoard();
    await screen.findByText('Report one');

    fireEvent.click(screen.getByTestId('orca-peer-board-open-detail-m-race'));
    await screen.findByTestId('orca-peer-board-detail-invalidated');
    expect(screen.queryByTestId('orca-peer-board-detail-body')).toBeNull();
    expect(detailRpcById['m-race']).toBe(1);

    fireEvent.click(screen.getByTestId('orca-peer-board-trace-back'));
    fireEvent.click(screen.getByTestId('orca-peer-board-open-detail-m-race'));
    await screen.findByTestId('orca-peer-board-detail-invalidated');
    expect(detailRpcById['m-race']).toBe(2);

    fireEvent.click(screen.getByTestId('orca-peer-board-trace-back'));
    fireEvent.click(screen.getByTestId('orca-peer-board-open-detail-rep-1'));
    await screen.findByTestId('orca-peer-board-adopted-item-m-race');
    const raceChildText = screen.getByTestId('orca-peer-board-adopted-item-m-race').textContent ?? '';
    expect(raceChildText).not.toContain('RACE_SECRET_BEFORE_DELTA');
    expect(raceChildText).toContain('original body is hidden');

    repCorrections = [corr1, corr2];
    api.listPendingReviews.mockResolvedValueOnce({
      ok: true,
      reviews: [
        {
          report: rep1,
          resolvedByReportId: null,
          pendingCorrections: [corr1, corr2],
          receiptsByCorrectionId: {},
        },
      ],
    });
    api.syncBoardDelta.mockResolvedValueOnce({
      ok: true,
      teamStatus: 'active',
      resetRequired: false,
      cursor: makeSnapshot({ messages: [], afterSeq: 7 }).cursor,
      changes: [corr2],
      links: null,
      hasMore: false,
      totalAuthorizedCount: 7,
    });
    act(() => {
      api.emitBoardChanged(
        { kind: 'message_changed', hostInstanceId: 'host-1', syncEpoch: 1, teamId: 'team-1', boardEpoch: 1, latestSeq: 7, emittedAt: 100 },
        { dataOwnerId: 'owner-1', ownerGeneration: 1 },
      );
    });
    await screen.findByTestId('orca-peer-board-correction-item-corr-2');
    expect(screen.getByTestId('orca-peer-board-correction-item-corr-1')).toBeTruthy();

    const rep1CallsBeforeEmptyDelta = detailRpcById['rep-1'] ?? 0;
    api.syncBoardDelta.mockResolvedValueOnce({
      ok: true,
      teamStatus: 'active',
      resetRequired: false,
      cursor: makeSnapshot({ messages: [], afterSeq: 7 }).cursor,
      changes: [],
      links: null,
      hasMore: false,
      totalAuthorizedCount: 7,
    });
    act(() => {
      api.emitBoardChanged(
        { kind: 'message_changed', hostInstanceId: 'host-1', syncEpoch: 1, teamId: 'team-1', boardEpoch: 1, latestSeq: 8, emittedAt: 110 },
        { dataOwnerId: 'owner-1', ownerGeneration: 1 },
      );
    });
    await waitFor(() => expect(api.syncBoardDelta).toHaveBeenCalledTimes(2));
    expect(detailRpcById['rep-1']).toBe(rep1CallsBeforeEmptyDelta);

    repCorrections = [corr1, corrSwap];
    api.listPendingReviews.mockResolvedValueOnce({
      ok: true,
      reviews: [
        {
          report: rep1,
          resolvedByReportId: null,
          pendingCorrections: [corr1, corrSwap],
          receiptsByCorrectionId: {},
        },
      ],
    });
    act(() => {
      api.emitBoardChanged(
        { kind: 'queue_changed', hostInstanceId: 'host-1', syncEpoch: 1, teamId: 'team-1', emittedAt: 120 },
        { dataOwnerId: 'owner-1', ownerGeneration: 1 },
      );
    });
    await screen.findByTestId('orca-peer-board-correction-item-corr-swap');

    fireEvent.click(screen.getByTestId('orca-peer-board-trace-back'));
    fireEvent.click(screen.getByTestId('orca-peer-board-open-detail-m-zero'));
    await screen.findByTestId('orca-peer-board-detail-loaded-corrections-scope-note');
    expect(detailRpcById['m-zero']).toBe(1);
    fireEvent.click(screen.getByTestId('orca-peer-board-trace-back'));

    api.syncBoardDelta.mockResolvedValueOnce({
      ok: true,
      teamStatus: 'active',
      resetRequired: false,
      cursor: makeSnapshot({ messages: [], afterSeq: 9 }).cursor,
      changes: [corrForZero],
      links: null,
      hasMore: false,
      totalAuthorizedCount: 8,
    });
    act(() => {
      api.emitBoardChanged(
        { kind: 'message_changed', hostInstanceId: 'host-1', syncEpoch: 1, teamId: 'team-1', boardEpoch: 1, latestSeq: 9, emittedAt: 130 },
        { dataOwnerId: 'owner-1', ownerGeneration: 1 },
      );
    });
    await waitFor(() => expect(screen.getByTestId('orca-peer-board-view').getAttribute('data-after-seq')).toBe('9'));
    fireEvent.click(screen.getByTestId('orca-peer-board-open-detail-m-zero'));
    await waitFor(() => expect(detailRpcById['m-zero']).toBe(2));

    fireEvent.click(screen.getByTestId('orca-peer-board-channel-lead_report'));
    await waitFor(() =>
      expect(screen.getByTestId('orca-peer-board-view').getAttribute('data-channel-kind')).toBe('lead_report'),
    );
    await waitFor(() =>
      expect(screen.getByTestId('orca-peer-board-view').getAttribute('data-snapshot-loading')).toBe('false'),
    );

    const latePreCancel = makeDeferred<OrcaBoardMessageDetailResponse>();
    holdFirstCrossDetail = latePreCancel;
    fireEvent.click(screen.getByTestId('orca-peer-board-open-detail-rep-1'));
    await waitFor(() => expect(holdFirstCrossDetail).toBeNull());

    qCrossCancelled = true;
    failCrossDetailOnce = true;
    api.syncBoardDelta.mockResolvedValueOnce({
      ok: true,
      teamStatus: 'active',
      resetRequired: false,
      cursor: makeSnapshot({ channelKind: 'lead_report', messages: [], afterSeq: 11 }).cursor,
      changes: [],
      links: null,
      hasMore: false,
      totalAuthorizedCount: 1,
    });
    act(() => {
      api.emitBoardChanged(
        { kind: 'message_changed', hostInstanceId: 'host-1', syncEpoch: 1, teamId: 'team-1', boardEpoch: 1, latestSeq: 11, emittedAt: 140 },
        { dataOwnerId: 'owner-1', ownerGeneration: 1 },
      );
    });
    await screen.findByTestId('orca-peer-board-detail-error');
    expect(screen.getByTestId('orca-peer-board-detail-error').textContent).not.toContain('CROSS_REVERIFY_FAIL');
    expect(screen.queryByText('CROSS_SECRET_ADOPTED')).toBeNull();

    act(() => {
      latePreCancel.resolve({
        ok: true,
        message: { ...rep1, body: 'REP1_BODY' },
        adoptedMessages: [basePeer, qCross],
        corrections: [corr1],
      });
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByText('CROSS_SECRET_ADOPTED')).toBeNull();

    fireEvent.click(screen.getByTestId('orca-peer-board-detail-retry'));
    await screen.findByTestId('orca-peer-board-adopted-item-m-cross');
    const crossText = screen.getByTestId('orca-peer-board-adopted-item-m-cross').textContent ?? '';
    expect(crossText).not.toContain('CROSS_SECRET_ADOPTED');
    expect(crossText).toContain('original body is hidden');

    api.syncBoardDelta.mockResolvedValueOnce({
      ok: true,
      teamStatus: 'active',
      resetRequired: false,
      cursor: makeSnapshot({ channelKind: 'lead_report', messages: [], afterSeq: 11 }).cursor,
      changes: [],
      links: null,
      hasMore: true,
      totalAuthorizedCount: 1,
    });
    const deltaCallsBeforeStall = api.syncBoardDelta.mock.calls.length;
    act(() => {
      api.emitBoardChanged(
        { kind: 'message_changed', hostInstanceId: 'host-1', syncEpoch: 1, teamId: 'team-1', boardEpoch: 1, latestSeq: 12, emittedAt: 150 },
        { dataOwnerId: 'owner-1', ownerGeneration: 1 },
      );
    });
    const stallBar = await screen.findByTestId('orca-peer-board-error-bar');
    expect(stallBar.getAttribute('data-error-code')).toBe('DELTA_STALLED');
    expect(stallBar.textContent).not.toContain('Delta sync stalled');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(api.syncBoardDelta.mock.calls.length).toBe(deltaCallsBeforeStall + 1);

    fireEvent.click(screen.getByTestId('orca-peer-board-error-retry'));
    await waitFor(() => expect(screen.queryByTestId('orca-peer-board-error-bar')).toBeNull());
  });

  it('N4/N5/N8/N10: renders status-first non-otm_ bells in both views, preserves Map undelivered pill near ambient bell, avoids peerLinked hub wording after disconnect, and suppresses restoring label on idle members', async () => {
    const api = installMockBoardApi();
    const rep1 = makeMessage({
      id: 'otm_report_long_identifier_001',
      channelKind: 'lead_report',
      messageKind: 'report',
      senderSessionId: 'worker-a',
      recipientSessionId: 'lead-1',
      deliveryStatus: 'recorded',
      summary: 'Weekly summary',
      createdAt: 1000,
      changeSeq: 1,
    });
    const corr1 = makeMessage({
      id: 'otm_corr_long_identifier_001',
      messageKind: 'correction',
      senderSessionId: 'worker-b',
      recipientSessionId: 'worker-a',
      correctsMessageId: 'ev-1',
      summary: 'Backend fix 47/50',
      createdAt: 1100,
      changeSeq: 2,
    });
    const corr2 = makeMessage({
      id: 'otm_corr_long_identifier_002',
      messageKind: 'correction',
      senderSessionId: 'worker-b',
      recipientSessionId: 'worker-a',
      correctsMessageId: 'ev-2',
      summary: 'QA fix 18/20',
      createdAt: 1200,
      changeSeq: 3,
    });
    const cancelledToReporter = makeMessage({
      id: 'otm_cancel_peer_001',
      senderSessionId: 'worker-b',
      recipientSessionId: 'worker-a',
      deliveryStatus: 'cancelled',
      summary: '',
      createdAt: 1300,
      changeSeq: 4,
    });
    const deliveredAfterCut = makeMessage({
      id: 'otm_delivered_peer_001',
      senderSessionId: 'worker-a',
      recipientSessionId: 'worker-b',
      deliveryStatus: 'accepted',
      summary: 'Delivered before disconnect',
      createdAt: 1400,
      changeSeq: 5,
    });

    api.getBoardSnapshot.mockResolvedValueOnce({
      ...makeSnapshot({
        messages: [deliveredAfterCut, cancelledToReporter, corr2, corr1, rep1],
        liveQueue: {
          accountScopeId: 'acct-1',
          hostInstanceId: 'host-1',
          syncEpoch: 1,
          teamId: 'team-1',
          liveQueueSeq: 1,
          updatedAt: 1500,
          recipientBusyBySession: {},
          queuePausedBySession: {},
          queueRestoredBySession: { 'lead-1': false, 'worker-a': false, 'worker-b': false },
          queuedByMessageId: {},
          queuedReviewNoticesByClientId: {},
        },
        afterSeq: 5,
        totalAuthorizedCount: 5,
      }),
      links: [
        {
          id: 'link-a-b',
          teamId: 'team-1',
          memberASessionId: 'worker-a',
          memberBSessionId: 'worker-b',
          status: 'disconnected',
          decisionSource: 'user',
          linkEpoch: 2,
          createdAt: 900,
          updatedAt: 1450,
        },
      ],
    });

    api.listPendingReviews.mockResolvedValueOnce({
      ok: true,
      reviews: [
        {
          report: rep1,
          resolvedByReportId: null,
          pendingCorrections: [corr1, corr2],
          receiptsByCorrectionId: {
            [corr1.id]: {
              lead: { clientId: 'c1-l', targetSessionId: 'lead-1', state: 'rejected', errorCode: 'DELIVERY_REMOVED', updatedAt: 1500 },
              reporter: { clientId: 'c1-r', targetSessionId: 'worker-a', state: 'accepted', errorCode: null, updatedAt: 1500 },
            },
            [corr2.id]: {
              lead: { clientId: 'c2-l', targetSessionId: 'lead-1', state: 'accepted', errorCode: null, updatedAt: 1500 },
              reporter: { clientId: 'c2-r', targetSessionId: 'worker-a', state: 'accepted', errorCode: null, updatedAt: 1500 },
            },
          },
        },
      ],
    });

    renderBoard();
    await screen.findByText('Delivered before disconnect');

    expect(screen.getByTestId('orca-peer-board-node-worker-b').textContent).not.toContain('Queue restoring');

    fireEvent.click(screen.getByTestId('orca-peer-board-view-center'));
    expect(screen.getByTestId('orca-peer-board-hub-caption').textContent).toBe('Peer message');
    expect(screen.getByTestId('orca-peer-board-hub-caption').textContent).not.toContain('Peers linked');

    fireEvent.click(screen.getByTestId('orca-peer-board-view-map'));
    fireEvent.click(screen.getByTestId(`orca-peer-board-row-${rep1.id}`).querySelector('button')!);
    const mapBells = Array.from(document.querySelectorAll('[data-bell-role]')).map((el) => el.textContent?.trim() ?? '');
    expect(mapBells).toHaveLength(4);
    expect(mapBells.every((txt) => !txt.includes('otm_'))).toBe(true);
    expect(mapBells[0]).toMatch(/^Removed · /);

    fireEvent.click(screen.getByTestId('orca-peer-board-view-center'));
    const flowBells = Array.from(document.querySelectorAll('[data-bell-role]')).map((el) => el.textContent?.trim() ?? '');
    expect(flowBells).toHaveLength(4);
    expect(flowBells.every((txt) => !txt.includes('otm_'))).toBe(true);
    expect(flowBells[0]).toMatch(/^Removed · /);

    fireEvent.click(screen.getByTestId('orca-peer-board-view-map'));
    fireEvent.click(screen.getByTestId(`orca-peer-board-row-${cancelledToReporter.id}`).querySelector('button')!);
    expect(screen.getByTestId('orca-peer-board-map-undelivered-pill').textContent).toContain('Cancelled');
  });

  it('preserves authorized 7.04 corrections on first open of invalidated adopted evidence in lead_report channel during live queue and cross-channel delta refreshes', async () => {
    const api = installMockBoardApi();
    const baseCancelled = makeMessage({
      id: 'base-inv-1',
      channelKind: 'peer',
      messageKind: 'notice',
      deliveryStatus: 'cancelled',
      summary: '',
      bodyTruncated: false,
      errorCode: 'CANCELLED_BY_SENDER',
      errorMessage: null,
      createdAt: 1000,
      updatedAt: 1100,
      changeSeq: 2,
    });
    const corrValid = makeMessage({
      id: 'corr-auth-1',
      channelKind: 'peer',
      messageKind: 'correction',
      correctsMessageId: 'base-inv-1',
      deliveryStatus: 'accepted',
      summary: 'AUTHORIZED_CORRECTION_LIVE',
      createdAt: 1050,
      updatedAt: 1060,
      changeSeq: 3,
    });
    const rep1 = makeMessage({
      id: 'rep-inv-1',
      channelKind: 'lead_report',
      messageKind: 'report',
      senderSessionId: 'worker-a',
      recipientSessionId: 'lead-1',
      adoptedMessageIds: ['base-inv-1'],
      deliveryStatus: 'recorded',
      summary: 'Report citing cancelled evidence',
      createdAt: 1200,
      updatedAt: 1200,
      changeSeq: 4,
    });

    api.getBoardSnapshot.mockImplementation(async (params) => {
      const channelKind = params.channelKind ?? null;
      return makeSnapshot({
        messages: channelKind === 'lead_report' ? [rep1] : [rep1, corrValid, baseCancelled],
        afterSeq: 4,
        channelKind,
      });
    });

    const pendingBaseResolvers: Array<(res: OrcaBoardMessageDetailResponse) => void> = [];
    api.getMessageDetail.mockImplementation(async (params) => {
      if (params.messageId === 'rep-inv-1') {
        return {
          ok: true,
          message: { ...rep1, body: 'REPORT_BODY_1' },
          adoptedMessages: [baseCancelled],
          corrections: [],
        };
      }
      if (params.messageId === 'base-inv-1') {
        return new Promise<OrcaBoardMessageDetailResponse>((resolve) => {
          pendingBaseResolvers.push(resolve);
        });
      }
      return { ok: false, errorCode: 'NOT_FOUND', message: 'Missing' };
    });

    renderBoard();
    await screen.findByText('Report citing cancelled evidence');

    fireEvent.click(screen.getByTestId('orca-peer-board-channel-lead_report'));
    await waitFor(() => {
      expect(screen.getByTestId('orca-peer-board-view').getAttribute('data-channel-kind')).toBe('lead_report');
      expect(screen.getByTestId('orca-peer-board-view').getAttribute('data-snapshot-loading')).toBe('false');
    });

    fireEvent.click(screen.getByTestId('orca-peer-board-open-detail-rep-inv-1'));
    await screen.findByTestId('orca-peer-board-adopted-item-base-inv-1');

    fireEvent.click(screen.getByTestId('orca-peer-board-adopted-item-base-inv-1'));
    await waitFor(() => {
      expect(pendingBaseResolvers).toHaveLength(1);
    });

    api.getBoardLiveQueue.mockResolvedValueOnce({
      ok: true,
      liveQueue: makeLiveQueue({ recipientBusyBySession: { 'lead-1': true } }),
    });
    await act(async () => {
      api.emitBoardChanged({
        kind: 'queue_changed',
        hostInstanceId: 'host-1',
        syncEpoch: 1,
        teamId: 'team-1',
        boardEpoch: 1,
        emittedAt: Date.now(),
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.queryByText('ORIG_TEXT')).toBeNull();

    await act(async () => {
      pendingBaseResolvers[0]!({
        ok: true,
        message: { ...baseCancelled, body: '' },
        adoptedMessages: [],
        corrections: [corrValid],
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    await screen.findByTestId('orca-peer-board-correction-item-corr-auth-1');
    expect(screen.getByTestId('orca-peer-board-detail-invalidated')).toBeTruthy();
    expect(screen.getByTestId('orca-peer-board-detail-panel').textContent).toContain('AUTHORIZED_CORRECTION_LIVE');
    expect(screen.getByTestId('orca-peer-board-detail-panel').textContent).not.toContain('ORIG_TEXT');

    fireEvent.click(screen.getByTestId('orca-peer-board-trace-back'));
    await screen.findByTestId('orca-peer-board-adopted-item-base-inv-1');

    fireEvent.click(screen.getByTestId('orca-peer-board-adopted-item-base-inv-1'));
    await waitFor(() => {
      expect(pendingBaseResolvers).toHaveLength(2);
    });

    api.syncBoardDelta.mockResolvedValueOnce({
      ok: true,
      resetRequired: false,
      teamStatus: 'active',
      cursor: makeSnapshot({ messages: [], afterSeq: 5, channelKind: 'lead_report' }).cursor,
      changes: [],
      links: null,
      hasMore: false,
      totalAuthorizedCount: 1,
    });
    api.getBoardLiveQueue.mockResolvedValueOnce({
      ok: true,
      liveQueue: makeLiveQueue({ recipientBusyBySession: { 'worker-b': true } }),
    });

    await act(async () => {
      api.emitBoardChanged({
        kind: 'message_changed',
        hostInstanceId: 'host-1',
        syncEpoch: 1,
        teamId: 'team-1',
        boardEpoch: 1,
        emittedAt: Date.now(),
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(pendingBaseResolvers).toHaveLength(3);
    });

    await act(async () => {
      api.emitBoardChanged({
        kind: 'queue_changed',
        hostInstanceId: 'host-1',
        syncEpoch: 1,
        teamId: 'team-1',
        boardEpoch: 1,
        emittedAt: Date.now(),
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      pendingBaseResolvers[1]!({
        ok: true,
        message: { ...baseCancelled, body: '' },
        adoptedMessages: [],
        corrections: [],
      });
      pendingBaseResolvers[2]!({
        ok: true,
        message: { ...baseCancelled, body: '' },
        adoptedMessages: [],
        corrections: [corrValid],
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    await screen.findByTestId('orca-peer-board-correction-item-corr-auth-1');
    expect(screen.getByTestId('orca-peer-board-detail-invalidated')).toBeTruthy();
    expect(screen.getByTestId('orca-peer-board-detail-panel').textContent).toContain('AUTHORIZED_CORRECTION_LIVE');
    expect(api.setTeamLinks).not.toHaveBeenCalled();
    expect(api.setSettings).not.toHaveBeenCalled();
  });

  it('masks newly invalidated in-flight detail immediately while fetching post-cancel corrections and prevents newly cancelled corrections from resurrecting', async () => {
    const api = installMockBoardApi();
    const baseQueued = makeMessage({
      id: 'base-live-cancel',
      channelKind: 'peer',
      messageKind: 'notice',
      deliveryStatus: 'queued',
      summary: 'LIVE_BASE_SUMMARY',
      createdAt: 1000,
      updatedAt: 1000,
      changeSeq: 1,
    });
    const corrAlive = makeMessage({
      id: 'corr-post-cancel',
      channelKind: 'peer',
      messageKind: 'correction',
      correctsMessageId: 'base-live-cancel',
      deliveryStatus: 'queued',
      summary: 'CORR_SECRET_BEFORE_CANCEL',
      createdAt: 1050,
      updatedAt: 1050,
      changeSeq: 2,
    });
    const rep = makeMessage({
      id: 'rep-live-1',
      channelKind: 'lead_report',
      messageKind: 'report',
      senderSessionId: 'worker-a',
      recipientSessionId: 'lead-1',
      adoptedMessageIds: ['base-live-cancel'],
      deliveryStatus: 'recorded',
      summary: 'Live cancel report',
      createdAt: 1100,
      updatedAt: 1100,
      changeSeq: 3,
    });

    api.getBoardSnapshot.mockImplementation(async (params) => {
      const channelKind = params.channelKind ?? null;
      return makeSnapshot({
        messages: channelKind === 'lead_report' ? [rep] : [rep, corrAlive, baseQueued],
        afterSeq: 3,
        channelKind,
      });
    });

    const baseCancelled = {
      ...baseQueued,
      deliveryStatus: 'cancelled' as const,
      summary: '',
      bodyTruncated: false,
      errorCode: 'CANCELLED_BY_SENDER',
      errorMessage: null,
      changeSeq: 4,
      updatedAt: 1200,
    };
    const corrCancelled = {
      ...corrAlive,
      deliveryStatus: 'cancelled' as const,
      summary: '',
      bodyTruncated: false,
      errorCode: 'CANCELLED_BY_SENDER',
      errorMessage: null,
      changeSeq: 5,
      updatedAt: 1300,
    };

    let resolvePreCancelBase!: (res: OrcaBoardMessageDetailResponse) => void;
    let baseCallCount = 0;
    api.getMessageDetail.mockImplementation(async (params) => {
      if (params.messageId === 'base-live-cancel') {
        baseCallCount += 1;
        if (baseCallCount === 1) {
          return new Promise<OrcaBoardMessageDetailResponse>((resolve) => {
            resolvePreCancelBase = resolve;
          });
        }
        if (baseCallCount === 2) {
          return {
            ok: true,
            message: { ...baseCancelled, body: '' },
            adoptedMessages: [],
            corrections: [corrAlive],
          };
        }
        return {
          ok: true,
          message: { ...baseCancelled, body: '' },
          adoptedMessages: [],
          corrections: [corrCancelled],
        };
      }
      if (params.messageId === 'rep-live-1') {
        return {
          ok: true,
          message: { ...rep, body: 'REP_BODY' },
          adoptedMessages: [baseCancelled],
          corrections: [],
        };
      }
      return { ok: false, errorCode: 'NOT_FOUND', message: 'Missing' };
    });

    renderBoard();
    await screen.findByText('LIVE_BASE_SUMMARY');

    fireEvent.click(screen.getByTestId('orca-peer-board-open-detail-base-live-cancel'));
    await waitFor(() => {
      expect(baseCallCount).toBe(1);
    });

    api.syncBoardDelta.mockResolvedValueOnce({
      ok: true,
      resetRequired: false,
      teamStatus: 'active',
      cursor: makeSnapshot({ messages: [], afterSeq: 4 }).cursor,
      changes: [baseCancelled],
      links: null,
      hasMore: false,
      totalAuthorizedCount: 3,
    });

    await act(async () => {
      api.emitBoardChanged({
        kind: 'message_changed',
        hostInstanceId: 'host-1',
        syncEpoch: 1,
        teamId: 'team-1',
        boardEpoch: 1,
        emittedAt: Date.now(),
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    await screen.findByTestId('orca-peer-board-detail-invalidated');
    await screen.findByTestId('orca-peer-board-correction-item-corr-post-cancel');
    expect(screen.getByTestId('orca-peer-board-detail-panel').textContent).toContain('CORR_SECRET_BEFORE_CANCEL');
    expect(screen.getByTestId('orca-peer-board-detail-panel').textContent).not.toContain('ORIG_SECRET_BEFORE_CANCEL');

    await act(async () => {
      resolvePreCancelBase({
        ok: true,
        message: { ...baseQueued, body: 'ORIG_SECRET_BEFORE_CANCEL' },
        adoptedMessages: [],
        corrections: [corrAlive],
      });
      await Promise.resolve();
    });
    expect(screen.getByTestId('orca-peer-board-detail-invalidated')).toBeTruthy();
    expect(screen.queryByText('ORIG_SECRET_BEFORE_CANCEL')).toBeNull();

    api.syncBoardDelta.mockResolvedValueOnce({
      ok: true,
      resetRequired: false,
      teamStatus: 'active',
      cursor: makeSnapshot({ messages: [], afterSeq: 5 }).cursor,
      changes: [corrCancelled],
      links: null,
      hasMore: false,
      totalAuthorizedCount: 3,
    });
    await act(async () => {
      api.emitBoardChanged({
        kind: 'message_changed',
        hostInstanceId: 'host-1',
        syncEpoch: 1,
        teamId: 'team-1',
        boardEpoch: 1,
        emittedAt: Date.now(),
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByTestId('orca-peer-board-detail-panel').textContent).not.toContain('CORR_SECRET_BEFORE_CANCEL');

    fireEvent.click(screen.getByTestId('orca-peer-board-channel-lead_report'));
    await waitFor(() => {
      expect(screen.getByTestId('orca-peer-board-view').getAttribute('data-channel-kind')).toBe('lead_report');
      expect(screen.getByTestId('orca-peer-board-view').getAttribute('data-snapshot-loading')).toBe('false');
    });

    let resolveStaleCrossCorr!: (res: OrcaBoardMessageDetailResponse) => void;
    let crossCalls = 0;
    api.getMessageDetail.mockImplementation(async (params) => {
      if (params.messageId === 'rep-live-1') {
        return {
          ok: true,
          message: { ...rep, body: 'REP_BODY' },
          adoptedMessages: [baseCancelled],
          corrections: [],
        };
      }
      if (params.messageId === 'base-live-cancel') {
        crossCalls += 1;
        if (crossCalls === 1) {
          return new Promise<OrcaBoardMessageDetailResponse>((resolve) => {
            resolveStaleCrossCorr = resolve;
          });
        }
        return {
          ok: true,
          message: { ...baseCancelled, body: '' },
          adoptedMessages: [],
          corrections: [corrCancelled],
        };
      }
      return { ok: false, errorCode: 'NOT_FOUND', message: 'Missing' };
    });

    fireEvent.click(screen.getByTestId('orca-peer-board-open-detail-rep-live-1'));
    await screen.findByTestId('orca-peer-board-adopted-item-base-live-cancel');
    fireEvent.click(screen.getByTestId('orca-peer-board-adopted-item-base-live-cancel'));
    await waitFor(() => {
      expect(crossCalls).toBe(1);
    });

    api.syncBoardDelta.mockResolvedValueOnce({
      ok: true,
      resetRequired: false,
      teamStatus: 'active',
      cursor: makeSnapshot({ messages: [], afterSeq: 6, channelKind: 'lead_report' }).cursor,
      changes: [],
      links: null,
      hasMore: false,
      totalAuthorizedCount: 1,
    });
    await act(async () => {
      api.emitBoardChanged({
        kind: 'message_changed',
        hostInstanceId: 'host-1',
        syncEpoch: 1,
        teamId: 'team-1',
        boardEpoch: 1,
        emittedAt: Date.now(),
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(crossCalls).toBe(2);
    });
    await screen.findByTestId('orca-peer-board-detail-invalidated');
    expect(screen.getByTestId('orca-peer-board-detail-panel').textContent).not.toContain('CORR_SECRET_BEFORE_CANCEL');

    await act(async () => {
      resolveStaleCrossCorr({
        ok: true,
        message: { ...baseCancelled, body: '' },
        adoptedMessages: [],
        corrections: [corrAlive],
      });
      await Promise.resolve();
    });
    expect(screen.getByTestId('orca-peer-board-detail-panel').textContent).not.toContain('CORR_SECRET_BEFORE_CANCEL');
    expect(api.setTeamLinks).not.toHaveBeenCalled();
    expect(api.setSettings).not.toHaveBeenCalled();
  });

  it('drops late invalidated detail responses across detail switch, channel switch, reconnect, account switch, and authorization revocation', async () => {
    const api = installMockBoardApi();
    const baseInv = makeMessage({
      id: 'base-late-1',
      channelKind: 'peer',
      messageKind: 'notice',
      deliveryStatus: 'cancelled',
      summary: '',
      bodyTruncated: false,
      errorCode: 'CANCELLED_BY_SENDER',
      errorMessage: null,
      createdAt: 1000,
      updatedAt: 1050,
      changeSeq: 2,
    });
    const otherPeer = makeMessage({
      id: 'peer-fresh-1',
      channelKind: 'peer',
      messageKind: 'notice',
      deliveryStatus: 'accepted',
      summary: 'FRESH_PEER_SUMMARY',
      createdAt: 1080,
      updatedAt: 1080,
      changeSeq: 3,
    });
    const rep = makeMessage({
      id: 'rep-late-1',
      channelKind: 'lead_report',
      messageKind: 'report',
      senderSessionId: 'worker-a',
      recipientSessionId: 'lead-1',
      adoptedMessageIds: ['base-late-1'],
      deliveryStatus: 'recorded',
      summary: 'Report for late guard',
      createdAt: 1100,
      updatedAt: 1100,
      changeSeq: 4,
    });
    const lateCorr = makeMessage({
      id: 'corr-late-leak',
      channelKind: 'peer',
      messageKind: 'correction',
      correctsMessageId: 'base-late-1',
      deliveryStatus: 'accepted',
      summary: 'LATE_LEAKED_CORRECTION',
      createdAt: 1060,
      updatedAt: 1060,
      changeSeq: 3,
    });

    api.getBoardSnapshot.mockImplementation(async (params) => {
      const channelKind = params.channelKind ?? null;
      return makeSnapshot({
        messages: channelKind === 'lead_report' ? [rep] : [rep, otherPeer, baseInv],
        afterSeq: 4,
        channelKind,
      });
    });

    const lateResolvers: Array<(res: OrcaBoardMessageDetailResponse) => void> = [];
    api.getMessageDetail.mockImplementation(async (params) => {
      if (params.messageId === 'rep-late-1') {
        return {
          ok: true,
          message: { ...rep, body: 'REPORT_LATE_BODY' },
          adoptedMessages: [baseInv],
          corrections: [],
        };
      }
      if (params.messageId === 'peer-fresh-1') {
        return {
          ok: true,
          message: { ...otherPeer, body: 'FRESH_PEER_BODY' },
          adoptedMessages: [],
          corrections: [],
        };
      }
      if (params.messageId === 'base-late-1') {
        return new Promise<OrcaBoardMessageDetailResponse>((resolve) => {
          lateResolvers.push(resolve);
        });
      }
      return { ok: false, errorCode: 'NOT_FOUND', message: 'Missing' };
    });

    renderBoard();
    await screen.findByText('Report for late guard');

    fireEvent.click(screen.getByTestId('orca-peer-board-channel-lead_report'));
    await waitFor(() => {
      expect(screen.getByTestId('orca-peer-board-view').getAttribute('data-channel-kind')).toBe('lead_report');
      expect(screen.getByTestId('orca-peer-board-view').getAttribute('data-snapshot-loading')).toBe('false');
    });

    const openBaseFromReport = async () => {
      fireEvent.click(screen.getByTestId('orca-peer-board-open-detail-rep-late-1'));
      await screen.findByTestId('orca-peer-board-adopted-item-base-late-1');
      const prevCount = lateResolvers.length;
      fireEvent.click(screen.getByTestId('orca-peer-board-adopted-item-base-late-1'));
      await waitFor(() => {
        expect(lateResolvers.length).toBe(prevCount + 1);
      });
      return lateResolvers[lateResolvers.length - 1]!;
    };

    const resolveDetailSwitch = await openBaseFromReport();
    fireEvent.click(screen.getByTestId('orca-peer-board-trace-back'));
    await screen.findByText('REPORT_LATE_BODY');
    await act(async () => {
      resolveDetailSwitch({
        ok: true,
        message: { ...baseInv, body: '' },
        adoptedMessages: [],
        corrections: [lateCorr],
      });
      await Promise.resolve();
    });
    expect(screen.getByTestId('orca-peer-board-detail-id').textContent).toBe('rep-late-1');
    expect(screen.queryByText('LATE_LEAKED_CORRECTION')).toBeNull();

    fireEvent.click(screen.getByTestId('orca-peer-board-trace-back'));
    const resolveChannelSwitch = await openBaseFromReport();
    fireEvent.click(screen.getByTestId('orca-peer-board-channel-peer'));
    await waitFor(() => {
      expect(screen.getByTestId('orca-peer-board-view').getAttribute('data-channel-kind')).toBe('peer');
      expect(screen.getByTestId('orca-peer-board-view').getAttribute('data-snapshot-loading')).toBe('false');
    });
    await act(async () => {
      resolveChannelSwitch({
        ok: true,
        message: { ...baseInv, body: '' },
        adoptedMessages: [],
        corrections: [lateCorr],
      });
      await Promise.resolve();
    });
    expect(screen.queryByTestId('orca-peer-board-detail-panel')).toBeNull();
    expect(screen.queryByText('LATE_LEAKED_CORRECTION')).toBeNull();

    fireEvent.click(screen.getByTestId('orca-peer-board-channel-lead_report'));
    await waitFor(() => {
      expect(screen.getByTestId('orca-peer-board-view').getAttribute('data-channel-kind')).toBe('lead_report');
      expect(screen.getByTestId('orca-peer-board-view').getAttribute('data-snapshot-loading')).toBe('false');
    });
    const resolveReconnect = await openBaseFromReport();
    await act(async () => {
      api.emitBoardChanged({
        kind: 'team_reset',
        hostInstanceId: 'host-2',
        syncEpoch: 2,
        teamId: 'team-1',
        boardEpoch: 2,
        emittedAt: Date.now(),
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.queryByTestId('orca-peer-board-detail-panel')).toBeNull();
    });
    await act(async () => {
      resolveReconnect({
        ok: true,
        message: { ...baseInv, body: '' },
        adoptedMessages: [],
        corrections: [lateCorr],
      });
      await Promise.resolve();
    });
    expect(screen.queryByTestId('orca-peer-board-detail-panel')).toBeNull();
    expect(screen.queryByText('LATE_LEAKED_CORRECTION')).toBeNull();

    const resolveAccountSwitch = await openBaseFromReport();
    await act(async () => {
      setDataOwnerGeneration('owner-next-scope', 2);
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.queryByTestId('orca-peer-board-detail-panel')).toBeNull();
    });
    await act(async () => {
      resolveAccountSwitch({
        ok: true,
        message: { ...baseInv, body: '' },
        adoptedMessages: [],
        corrections: [lateCorr],
      });
      await Promise.resolve();
    });
    expect(screen.queryByTestId('orca-peer-board-detail-panel')).toBeNull();
    expect(screen.queryByText('LATE_LEAKED_CORRECTION')).toBeNull();

    const resolveAuthRevoked = await openBaseFromReport();
    api.syncBoardDelta.mockResolvedValueOnce({
      ok: false,
      errorCode: 'NOT_AUTHORIZED',
      message: 'Revoked',
    });
    await act(async () => {
      api.emitBoardChanged(
        {
          kind: 'message_changed',
          hostInstanceId: 'host-1',
          syncEpoch: 1,
          teamId: 'team-1',
          boardEpoch: 1,
          latestSeq: 5,
          emittedAt: Date.now(),
        },
        { dataOwnerId: 'owner-next-scope', ownerGeneration: 2 },
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.queryByTestId('orca-peer-board-detail-panel')).toBeNull();
      expect(screen.getByTestId('orca-peer-board-terminal-banner')).toBeTruthy();
    });
    await act(async () => {
      resolveAuthRevoked({
        ok: true,
        message: { ...baseInv, body: '' },
        adoptedMessages: [],
        corrections: [lateCorr],
      });
      await Promise.resolve();
    });
    expect(screen.queryByTestId('orca-peer-board-detail-panel')).toBeNull();
    expect(screen.queryByText('LATE_LEAKED_CORRECTION')).toBeNull();
    expect(api.setTeamLinks).not.toHaveBeenCalled();
    expect(api.setSettings).not.toHaveBeenCalled();
  });
});
