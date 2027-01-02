// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  OrcaBoardChangeEvent,
  OrcaBoardErrorResponse,
  OrcaBoardLinkChangeInput,
  OrcaBoardLinkView,
  OrcaBoardLiveQueueOverlay,
  OrcaBoardMessageSummary,
  OrcaBoardPairDisconnectPreview,
  OrcaBoardSetTeamLinksResponse,
  OrcaBoardSnapshotResponse,
  OrcaPeerCollabSettingsView,
} from '@cindy/maker-shared/orca-peer-board-sync';

interface SetTeamLinksRequest {
  teamId: string;
  actor: 'user' | 'lead';
  changes: OrcaBoardLinkChangeInput[];
}

type SetTeamLinksResult = OrcaBoardSetTeamLinksResponse | OrcaBoardErrorResponse;
import { Tooltip } from '@/components/ui/tooltip';
import { __testing as dataOwnerTesting, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';
import { OrcaPeerLinkOrchestrator } from '../OrcaPeerLinkOrchestrator';
import { buildPeerLinkMembers, peerPairKey } from '../orcaPeerLinkDraft';
import { createWorkerDraft } from '../workerFormDraft';
import { WorkerTeamView } from '../WorkerTeamView';
import type { WorkerTeamDevice, WorkerTeamDraft, WorkerTeamExistingMember } from '../workerTeamDraft';

const mockDeviceDirectoryState: {
  devices: Array<{ deviceId: string; name: string; isSelf?: boolean; platform?: string | null }> | null;
  authDeviceId: string | null;
} = {
  devices: [],
  authDeviceId: null,
};

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      if (!params) return key;
      const suffix = Object.entries(params)
        .map(([k, v]) => `${k}=${String(v)}`)
        .join(',');
      return `${key}[${suffix}]`;
    },
  }),
}));

vi.mock('@/lib/toast', () => ({
  toast: {
    error: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
  },
}));

vi.mock('@/features/bots/BotAvatar', () => ({
  BotAvatar: () => <span data-testid="bot-avatar" />,
}));

vi.mock('@/features/device-link/useDeviceLinkDeviceList', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/features/device-link/useDeviceLinkDeviceList')>(),
  useDeviceLinkDeviceList: () => mockDeviceDirectoryState.devices,
}));

vi.mock('@/lib/authDeviceIdStore', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/authDeviceIdStore')>(),
  useCurrentAuthDeviceId: () => mockDeviceDirectoryState.authDeviceId,
}));

vi.mock('../teamMemberLiveStatus', () => ({
  useTeamMemberLiveStatus: () => null,
}));

vi.mock('@/components/new-chat/ModelIconMark', () => ({
  ModelIconMark: ({ providerId }: { providerId: string }) => <span data-model-icon={providerId} />,
}));

function makeLink(a: string, b: string, overrides: Partial<OrcaBoardLinkView> = {}): OrcaBoardLinkView {
  const [memberASessionId, memberBSessionId] = a < b ? [a, b] : [b, a];
  return {
    id: `link-${memberASessionId}-${memberBSessionId}`,
    teamId: 'team-1',
    memberASessionId,
    memberBSessionId,
    status: 'active',
    linkEpoch: 1,
    decisionSource: 'user',
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

function makeMember(id: string, name: string, overrides: Partial<WorkerTeamExistingMember> = {}): WorkerTeamExistingMember {
  return {
    id,
    sessionId: `session-${id}`,
    name,
    executionDeviceId: null,
    isRemoteExecution: false,
    ...overrides,
  };
}

function makeLiveQueueOverlay(
  queuedByMessageId: OrcaBoardLiveQueueOverlay['queuedByMessageId'] = {},
): OrcaBoardLiveQueueOverlay {
  return {
    teamId: 'team-1',
    accountScopeId: 'acct-1',
    hostInstanceId: 'host-1',
    syncEpoch: 1,
    liveQueueSeq: 1,
    recipientBusyBySession: {},
    queuePausedBySession: {},
    queueRestoredBySession: {},
    queuedByMessageId,
    queuedReviewNoticesByClientId: {},
    updatedAt: 1000,
  };
}

function makeBoardChangeEvent(
  overrides: Partial<OrcaBoardChangeEvent> & Pick<OrcaBoardChangeEvent, 'kind' | 'teamId'>,
): OrcaBoardChangeEvent {
  return {
    hostInstanceId: 'host-1',
    syncEpoch: 1,
    emittedAt: 2000,
    ...overrides,
  };
}

function buildMockDisconnectPreviewByPair(
  links: readonly OrcaBoardLinkView[],
  liveQueue: OrcaBoardLiveQueueOverlay | null,
  messages: readonly OrcaBoardMessageSummary[],
): Record<string, OrcaBoardPairDisconnectPreview> {
  const byPair: Record<string, OrcaBoardPairDisconnectPreview> = {};
  for (const link of links) {
    if (link.status !== 'active') continue;
    const key = peerPairKey(link.memberASessionId, link.memberBSessionId);
    if (!key) continue;
    const voidable = new Set<string>();
    const uncertain = new Set<string>();
    const inFlight = new Set<string>();
    const seenQueueIds = new Set<string>();
    if (liveQueue) {
      for (const entry of Object.values(liveQueue.queuedByMessageId)) {
        if (peerPairKey(entry.senderSessionId, entry.recipientSessionId) !== key) continue;
        seenQueueIds.add(entry.messageId);
        if (entry.consuming) {
          inFlight.add(entry.messageId);
        } else if (entry.deliveryMode === 'queue') {
          voidable.add(entry.messageId);
        }
      }
    }
    for (const msg of messages) {
      if (msg.channelKind !== 'peer') continue;
      if (peerPairKey(msg.senderSessionId, msg.recipientSessionId) !== key) continue;
      if (seenQueueIds.has(msg.id)) continue;
      if (msg.deliveryStatus === 'queued') voidable.add(msg.id);
      else if (msg.deliveryStatus === 'uncertain') uncertain.add(msg.id);
    }
    byPair[key] = {
      pairKey: key,
      memberASessionId: link.memberASessionId,
      memberBSessionId: link.memberBSessionId,
      voidableMessageIds: [...voidable].sort(),
      uncertainMessageIds: [...uncertain].sort(),
      inFlightMessageIds: [...inFlight].sort(),
    };
  }
  return byPair;
}

interface MockPeerCollabHarness {
  getSettings: ReturnType<typeof vi.fn>;
  setSettings: ReturnType<typeof vi.fn>;
  getBoardSnapshot: ReturnType<typeof vi.fn>;
  getBoardLiveQueue: ReturnType<typeof vi.fn>;
  setTeamLinks: ReturnType<typeof vi.fn>;
  onBoardChanged: ReturnType<typeof vi.fn>;
  emitBoardChanged: (event: OrcaBoardChangeEvent, ownerStamp?: unknown) => void;
  setServerState: (next: {
    links?: OrcaBoardLinkView[];
    liveQueue?: OrcaBoardLiveQueueOverlay | null;
    messages?: OrcaBoardMessageSummary[];
    disconnectPreviewByPair?: Record<string, OrcaBoardPairDisconnectPreview> | null;
    omitDisconnectPreview?: boolean;
    snapshotOverride?: OrcaBoardSnapshotResponse;
    cursorOverrides?: Partial<OrcaBoardSnapshotResponse['cursor']>;
  }) => void;
}

function installPeerCollabApi(options: {
  settings?: OrcaPeerCollabSettingsView;
  links?: OrcaBoardLinkView[];
  liveQueue?: OrcaBoardLiveQueueOverlay | null;
  messages?: OrcaBoardMessageSummary[];
  disconnectPreviewByPair?: Record<string, OrcaBoardPairDisconnectPreview> | null;
  omitDisconnectPreview?: boolean;
  preconditionsEnforced?: boolean;
  setTeamLinksImpl?: (req: SetTeamLinksRequest) => Promise<SetTeamLinksResult>;
} = {}): MockPeerCollabHarness {
  let settings: OrcaPeerCollabSettingsView = options.settings ?? {
    envMode: 'on',
    enabled: true,
    effectiveEnabled: true,
    isCustomized: true,
    defaults: { enabled: false },
  };
  let links = [...(options.links ?? [])];
  let liveQueue: OrcaBoardLiveQueueOverlay | null = options.liveQueue === undefined
    ? makeLiveQueueOverlay()
    : options.liveQueue;
  let messages = [...(options.messages ?? [])];
  let customPreview: Record<string, OrcaBoardPairDisconnectPreview> | null | undefined = options.disconnectPreviewByPair;
  let omitDisconnectPreview = options.omitDisconnectPreview ?? false;
  let snapshotOverride: OrcaBoardSnapshotResponse | undefined;
  let cursorOverrides: Partial<OrcaBoardSnapshotResponse['cursor']> = {};
  const listeners = new Set<(event: OrcaBoardChangeEvent, ownerStamp?: unknown) => void>();

  const getSettings = vi.fn(async () => settings);
  const setSettings = vi.fn(async (req: { enabled: boolean }) => {
    settings = {
      ...settings,
      enabled: req.enabled,
      effectiveEnabled: settings.envMode === 'on' && req.enabled,
      isCustomized: req.enabled,
    };
    return settings;
  });
  const getBoardSnapshot = vi.fn(async (): Promise<OrcaBoardSnapshotResponse> => {
    if (snapshotOverride) return snapshotOverride;
    const computedPreview = omitDisconnectPreview
      ? undefined
      : customPreview !== undefined
        ? (customPreview ?? undefined)
        : buildMockDisconnectPreviewByPair(links, liveQueue, messages);
    return {
      ok: true,
      cursor: {
        accountScopeId: 'acct-1',
        hostInstanceId: 'host-1',
        dbInstanceId: 'db-1',
        syncEpoch: 1,
        teamId: 'team-1',
        teamCreatedAt: 1000,
        callerSessionId: 'lead-1',
        callerRole: 'lead',
        channelKind: null,
        boardEpoch: 1,
        afterSeq: 1,
        ...cursorOverrides,
      },
      teamStatus: 'active',
      links: [...links],
      messages: [...messages],
      nextBeforeCursor: null,
      hasMore: false,
      totalAuthorizedCount: messages.length,
      liveQueue: liveQueue ?? undefined,
      ...(computedPreview !== undefined ? { disconnectPreviewByPair: computedPreview } : {}),
    };
  });
  const getBoardLiveQueue = vi.fn(async () => ({
    ok: true as const,
    liveQueue: liveQueue ?? makeLiveQueueOverlay(),
  }));
  const setTeamLinks = vi.fn(async (req: SetTeamLinksRequest): Promise<SetTeamLinksResult> => {
    if (options.setTeamLinksImpl) {
      return options.setTeamLinksImpl(req);
    }
    const nextByPair = new Map<string, OrcaBoardLinkView>();
    for (const link of links) {
      const [a, b] = link.memberASessionId < link.memberBSessionId
        ? [link.memberASessionId, link.memberBSessionId]
        : [link.memberBSessionId, link.memberASessionId];
      nextByPair.set(`${a}::${b}`, link);
    }
    for (const change of req.changes) {
      const [a, b] = change.memberASessionId < change.memberBSessionId
        ? [change.memberASessionId, change.memberBSessionId]
        : [change.memberBSessionId, change.memberASessionId];
      const key = `${a}::${b}`;
      const prev = nextByPair.get(key);
      nextByPair.set(key, {
        id: prev?.id ?? `link-${a}-${b}`,
        teamId: req.teamId,
        memberASessionId: a,
        memberBSessionId: b,
        status: change.action === 'connect' ? 'active' : 'disconnected',
        linkEpoch: (prev?.linkEpoch ?? 0) + 1,
        decisionSource: req.actor,
        createdAt: prev?.createdAt ?? 2000,
        updatedAt: 2000,
      });
    }
    links = [...nextByPair.values()];
    return {
      ok: true,
      links: [...links],
      voidedMessageIds: [],
      ...(options.preconditionsEnforced === false ? {} : { preconditionsEnforced: true }),
    };
  });
  const onBoardChanged = vi.fn((cb: (event: OrcaBoardChangeEvent, ownerStamp?: unknown) => void) => {
    listeners.add(cb);
    return () => {
      listeners.delete(cb);
    };
  });

  (window as unknown as { electronAPI: unknown }).electronAPI = {
    orcaPeerCollab: {
      getSettings,
      setSettings,
      getBoardSnapshot,
      getBoardLiveQueue,
      setTeamLinks,
      onBoardChanged,
    },
    localDb: {
      orcaSavedTeams: {
        list: vi.fn(async () => []),
      },
      orcaWorkflows: {
        getCollaborationSettings: vi.fn(async () => ({
          workerSoftLimit: 5,
          workerHardLimit: 8,
          workerIdleReleaseMinutes: 30,
        })),
      },
    },
  };

  return {
    getSettings,
    setSettings,
    getBoardSnapshot,
    getBoardLiveQueue,
    setTeamLinks,
    onBoardChanged,
    emitBoardChanged: (event, ownerStamp) => {
      for (const listener of listeners) listener(event, ownerStamp);
    },
    setServerState: (next) => {
      if (next.links) links = [...next.links];
      if (next.liveQueue !== undefined) liveQueue = next.liveQueue;
      if (next.messages) messages = [...next.messages];
      if (next.disconnectPreviewByPair !== undefined) customPreview = next.disconnectPreviewByPair;
      if (next.omitDisconnectPreview !== undefined) omitDisconnectPreview = next.omitDisconnectPreview;
      if (next.cursorOverrides !== undefined) cursorOverrides = { ...cursorOverrides, ...next.cursorOverrides };
      snapshotOverride = next.snapshotOverride;
    },
  };
}

function buildDefaultMembers(extra: WorkerTeamExistingMember[] = [], devices: WorkerTeamDevice[] = []) {
  return buildPeerLinkMembers({
    existingMembers: [
      makeMember('w1', 'Frontend', { projectLabel: 'web-ui' }),
      makeMember('w2', 'Backend', { projectLabel: 'api-core' }),
      makeMember('w3', 'QA', { projectLabel: 'e2e-suite' }),
      ...extra,
    ],
    existingNames: new Map(),
    devices,
    localDeviceName: 'Studio Mac',
    localPlatform: 'darwin',
    unknownDeviceName: 'Remote Device',
  });
}

function renderOrchestrator(props: Partial<Parameters<typeof OrcaPeerLinkOrchestrator>[0]> = {}) {
  const onReturnToTeam = props.onReturnToTeam ?? vi.fn();
  const onCloseDialog = props.onCloseDialog ?? vi.fn();
  const members = props.members ?? buildDefaultMembers();
  const view = render(
    <Tooltip.Provider>
      <OrcaPeerLinkOrchestrator
        teamId="team-1"
        leadSessionId="lead-1"
        leadName="Team Lead"
        leadModelLabel="GPT-5.5"
        leadDeviceName="Studio Mac"
        members={members}
        localDeviceName="Studio Mac"
        localPlatform="darwin"
        onReturnToTeam={onReturnToTeam}
        onCloseDialog={onCloseDialog}
        {...props}
      />
    </Tooltip.Provider>,
  );
  return { ...view, onReturnToTeam, onCloseDialog };
}

describe('OrcaPeerLinkOrchestrator', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it('keeps plain click selection-only, supports click-+ and drag-+ wiring without double-triggering, and submits delta-only', async () => {
    const api = installPeerCollabApi({
      links: [makeLink('session-w1', 'session-w2')],
    });
    renderOrchestrator();

    await screen.findByTestId('peer-link-port-w1');
    fireEvent.click(screen.getByTestId('peer-link-member-w2'));
    expect(screen.queryByTestId('peer-link-draft-summary')).toBeNull();
    fireEvent.click(screen.getByTestId('peer-link-member-w1'));

    const port1 = screen.getByTestId('peer-link-port-w1');
    fireEvent.pointerDown(port1, { button: 0, clientX: 100, clientY: 100 });
    fireEvent.pointerUp(window, { clientX: 100, clientY: 100 });
    fireEvent.click(port1);
    expect(screen.getByTestId('peer-link-wire-hint').textContent).toContain('orca.peerLink.wireHintWiring');

    fireEvent.click(screen.getByTestId('peer-link-member-w3'));
    expect(screen.getByTestId('peer-link-wire-hint').textContent).toBe('orca.peerLink.wireHintIdle');
    expect(screen.getByTestId('peer-link-draft-summary').textContent).toContain('orca.peerLink.pendingAddCount[count=1]');

    fireEvent.click(screen.getByTestId('peer-link-member-w2'));
    const port2 = screen.getByTestId('peer-link-port-w2');
    const card3 = screen.getByTestId('peer-link-member-w3');
    const origElementFromPoint = document.elementFromPoint;
    document.elementFromPoint = vi.fn(() => card3);
    try {
      fireEvent.pointerDown(port2, { button: 0, clientX: 120, clientY: 120 });
      fireEvent.pointerMove(window, { clientX: 240, clientY: 160 });
      fireEvent.pointerUp(window, { clientX: 240, clientY: 160 });
      fireEvent.click(card3);
    } finally {
      document.elementFromPoint = origElementFromPoint;
    }

    expect(screen.getByTestId('peer-link-draft-summary').textContent).toContain('orca.peerLink.pendingAddCount[count=2]');

    fireEvent.click(screen.getByTestId('peer-link-save'));
    await waitFor(() => {
      expect(screen.getByTestId('peer-link-save-preview')).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.confirmSave' }));
    await waitFor(() => {
      expect(api.setTeamLinks).toHaveBeenCalledTimes(1);
    });
    expect(api.setTeamLinks).toHaveBeenCalledWith({
      teamId: 'team-1',
      actor: 'user',
      changes: [
        {
          memberASessionId: 'session-w1',
          memberBSessionId: 'session-w3',
          action: 'connect',
          expectedLink: { status: 'none', linkEpoch: 0, decisionSource: null },
        },
        {
          memberASessionId: 'session-w2',
          memberBSessionId: 'session-w3',
          action: 'connect',
          expectedLink: { status: 'none', linkEpoch: 0, decisionSource: null },
        },
      ],
    });
  });

  it('cancels wiring via Esc, blank click, self click, Lead click, and drag-out without closing dialog or dropping draft', async () => {
    installPeerCollabApi();
    let escapeHandler: (() => boolean) | null = null;
    const onCloseDialog = vi.fn();
    renderOrchestrator({
      onCloseDialog,
      onEscapeInterceptorChange: (handler) => {
        escapeHandler = handler;
      },
    });

    await waitFor(() => {
      expect(screen.getByTestId('peer-link-port-w1')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    fireEvent.click(screen.getByTestId('peer-link-member-w2'));
    expect(screen.getByTestId('peer-link-draft-summary').textContent).toContain('orca.peerLink.pendingAddCount[count=1]');

    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    expect(screen.getByTestId('peer-link-wire-hint').textContent).toContain('orca.peerLink.wireHintWiring');
    act(() => {
      expect(escapeHandler?.()).toBe(true);
    });
    expect(screen.getByTestId('peer-link-wire-hint').textContent).toBe('orca.peerLink.wireHintIdle');
    expect(onCloseDialog).not.toHaveBeenCalled();
    expect(screen.getByTestId('peer-link-draft-summary').textContent).toContain('orca.peerLink.pendingAddCount[count=1]');

    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    expect(screen.getByTestId('peer-link-wire-hint').textContent).toContain('orca.peerLink.wireHintWiring');
    fireEvent.click(screen.getByTestId('peer-link-viewport'));
    expect(screen.getByTestId('peer-link-wire-hint').textContent).toBe('orca.peerLink.wireHintIdle');

    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    fireEvent.click(screen.getByTestId('peer-link-member-w1'));
    expect(screen.getByTestId('peer-link-wire-hint').textContent).toBe('orca.peerLink.wireHintIdle');

    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    fireEvent.click(screen.getByTestId('peer-link-lead-card'));
    expect(screen.getByTestId('peer-link-wire-hint').textContent).toBe('orca.peerLink.wireHintIdle');

    const origElementFromPoint = document.elementFromPoint;
    document.elementFromPoint = vi.fn(() => screen.getByTestId('peer-link-viewport'));
    try {
      fireEvent.pointerDown(screen.getByTestId('peer-link-port-w1'), { button: 0, clientX: 50, clientY: 50 });
      fireEvent.pointerMove(window, { clientX: 300, clientY: 300 });
      fireEvent.pointerUp(window, { clientX: 300, clientY: 300 });
    } finally {
      document.elementFromPoint = origElementFromPoint;
    }

    expect(screen.getByTestId('peer-link-wire-hint').textContent).toBe('orca.peerLink.wireHintIdle');
    expect(onCloseDialog).not.toHaveBeenCalled();
    expect(screen.getByTestId('peer-link-draft-summary').textContent).toContain('orca.peerLink.pendingAddCount[count=1]');
  });

  it('requires explicit disconnect confirmation with pending impact warning, supports undo, and guards unsaved leave', async () => {
    const api = installPeerCollabApi({
      links: [makeLink('session-w1', 'session-w2')],
      liveQueue: makeLiveQueueOverlay({
        'msg-1': {
          messageId: 'msg-1',
          senderSessionId: 'session-w1',
          recipientSessionId: 'session-w2',
          position: 1,
          deliveryMode: 'queue',
          mergedMessageIds: [],
          held: false,
          consuming: false,
          editable: true,
          cancellable: true,
          mergeable: true,
        },
        'msg-2': {
          messageId: 'msg-2',
          senderSessionId: 'session-w2',
          recipientSessionId: 'session-w1',
          position: 2,
          deliveryMode: 'queue',
          mergedMessageIds: [],
          held: false,
          consuming: false,
          editable: true,
          cancellable: true,
          mergeable: true,
        },
      }),
    });
    const onReturnToTeam = vi.fn();
    renderOrchestrator({ onReturnToTeam });

    await waitFor(() => {
      expect(screen.getByTestId('peer-link-chip-disconnect-session-w2')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('peer-link-chip-disconnect-session-w2'));
    await waitFor(() => {
      expect(screen.getByText(/orca\.peerLink\.disconnectPendingImpact\[count=2\]/)).toBeTruthy();
    });
    expect(screen.queryByTestId('peer-link-draft-summary')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.confirmDisconnect' }));
    expect(screen.getByTestId('peer-link-draft-summary').textContent).toContain('orca.peerLink.pendingDisconnectCount[count=1]');

    fireEvent.click(screen.getByTestId('peer-link-undo'));
    expect(screen.queryByTestId('peer-link-draft-summary')).toBeNull();

    fireEvent.click(screen.getByTestId('peer-link-chip-disconnect-session-w2'));
    fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.confirmDisconnect' }));

    fireEvent.click(screen.getByTestId('peer-link-back-button'));
    expect(screen.getByText('orca.peerLink.unsavedTitle')).toBeTruthy();
    expect(onReturnToTeam).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.continueEditing' }));
    expect(screen.queryByText('orca.peerLink.unsavedTitle')).toBeNull();

    fireEvent.click(screen.getByTestId('peer-link-back-button'));
    fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.saveAndLeave' }));

    await waitFor(() => {
      expect(screen.getByTestId('peer-link-disconnect-impact-warning')).toBeTruthy();
    });
    expect(screen.getByTestId('peer-link-disconnect-impact-warning').textContent).toContain('count=2');

    fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.confirmSave' }));
    await waitFor(() => {
      expect(api.setTeamLinks).toHaveBeenCalledWith({
        teamId: 'team-1',
        actor: 'user',
        changes: [
          {
            memberASessionId: 'session-w1',
            memberBSessionId: 'session-w2',
            action: 'disconnect',
            expectedLink: { status: 'active', linkEpoch: 1, decisionSource: 'user' },
            expectedVoidableMessageIds: ['msg-1', 'msg-2'],
            expectedUncertainMessageIds: [],
          },
        ],
      });
      expect(onReturnToTeam).toHaveBeenCalledTimes(1);
    });
  });

  it('rebases non-conflicting live link updates, surfaces same-pair conflicts, keeps draft on backend failure, and goes read-only on disable', async () => {
    const api = installPeerCollabApi({
      links: [makeLink('session-w1', 'session-w2')],
    });
    renderOrchestrator();

    await screen.findByTestId('peer-link-port-w1');
    expect(api.onBoardChanged).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    fireEvent.click(screen.getByTestId('peer-link-member-w3'));
    expect(screen.getByTestId('peer-link-draft-summary').textContent).toContain('orca.peerLink.pendingAddCount[count=1]');

    api.setServerState({
      links: [
        makeLink('session-w1', 'session-w2'),
        makeLink('session-w2', 'session-w3', { decisionSource: 'lead', linkEpoch: 1 }),
      ],
    });
    act(() => {
      api.emitBoardChanged(makeBoardChangeEvent({
        teamId: 'team-1',
        kind: 'links_changed',
        boardEpoch: 1,
        latestSeq: 2,
      }));
    });
    await waitFor(() => {
      expect(api.getBoardSnapshot).toHaveBeenCalledTimes(2);
    });
    expect(screen.getByTestId('peer-link-draft-summary').textContent).toContain('orca.peerLink.pendingAddCount[count=1]');

    api.setServerState({
      links: [
        makeLink('session-w1', 'session-w2'),
        makeLink('session-w2', 'session-w3', { decisionSource: 'lead', linkEpoch: 1 }),
        makeLink('session-w1', 'session-w3', { status: 'disconnected', decisionSource: 'lead', linkEpoch: 2 }),
      ],
    });
    fireEvent.click(screen.getByTestId('peer-link-save'));
    await waitFor(() => {
      expect(screen.getByTestId('peer-link-conflict-banner')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('peer-link-conflict-override'));
    await waitFor(() => {
      expect(screen.getByTestId('peer-link-save-preview')).toBeTruthy();
    });

    api.setTeamLinks.mockResolvedValueOnce({
      ok: false,
      errorCode: 'INVALID_MEMBER',
      message: 'Member archived',
    });
    fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.confirmSave' }));
    await waitFor(() => {
      expect(screen.getByTestId('peer-link-error-banner').textContent).toContain('orca.peerLink.errors.invalidMember');
    });
    expect(screen.getByTestId('peer-link-draft-summary').textContent).toContain('orca.peerLink.pendingAddCount[count=1]');

    act(() => {
      api.emitBoardChanged(makeBoardChangeEvent({
        teamId: 'team-1',
        kind: 'disabled',
        boardEpoch: 1,
        latestSeq: 3,
      }));
    });
    await waitFor(() => {
      expect(screen.getByTestId('peer-link-error-banner').textContent).toContain('orca.peerLink.errors.featureDisabled');
    });
    expect((screen.getByTestId('peer-link-save') as HTMLButtonElement).disabled).toBe(true);
  });

  it('closes cleanly with alreadySynced for same-status user decision, while upgrading lead ownership on explicit override (N5)', async () => {
    const api = installPeerCollabApi();
    renderOrchestrator();

    await waitFor(() => {
      expect(api.getBoardSnapshot).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    fireEvent.click(screen.getByTestId('peer-link-member-w2'));

    api.setServerState({
      links: [makeLink('session-w1', 'session-w2', { status: 'active', decisionSource: 'user', linkEpoch: 1 })],
    });
    fireEvent.click(screen.getByTestId('peer-link-save'));
    await waitFor(() => {
      expect(screen.getByTestId('peer-link-conflict-banner')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('peer-link-conflict-override'));
    await waitFor(() => {
      expect(toast.info).toHaveBeenCalledWith('orca.peerLink.alreadySynced');
    });
    expect(api.setTeamLinks).toHaveBeenCalledTimes(0);
    expect(screen.queryByTestId('peer-link-save-preview')).toBeNull();

    cleanup();
    vi.clearAllMocks();
    const apiLead = installPeerCollabApi();
    renderOrchestrator();
    await waitFor(() => {
      expect(apiLead.getBoardSnapshot).toHaveBeenCalledTimes(1);
    });
    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    fireEvent.click(screen.getByTestId('peer-link-member-w2'));

    apiLead.setServerState({
      links: [makeLink('session-w1', 'session-w2', { status: 'active', decisionSource: 'lead', linkEpoch: 1 })],
    });
    fireEvent.click(screen.getByTestId('peer-link-save'));
    await waitFor(() => {
      expect(screen.getByTestId('peer-link-conflict-banner')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('peer-link-conflict-override'));
    await waitFor(() => {
      expect(screen.getByTestId('peer-link-save-preview')).toBeTruthy();
    });
    expect(toast.info).not.toHaveBeenCalledWith('orca.peerLink.alreadySynced');
    fireEvent.click(screen.getByText('orca.peerLink.confirmSave'));
    await waitFor(() => {
      expect(apiLead.setTeamLinks).toHaveBeenCalledTimes(1);
    });
    expect(apiLead.setTeamLinks).toHaveBeenCalledWith({
      teamId: 'team-1',
      actor: 'user',
      changes: [
        {
          memberASessionId: 'session-w1',
          memberBSessionId: 'session-w2',
          action: 'connect',
          expectedLink: { status: 'active', linkEpoch: 1, decisionSource: 'lead' },
        },
      ],
    });

    cleanup();
    vi.clearAllMocks();
    const apiLeadDisconnect = installPeerCollabApi({
      links: [makeLink('session-w1', 'session-w2', { status: 'active', decisionSource: 'lead', linkEpoch: 2 })],
    });
    renderOrchestrator();
    await waitFor(() => expect(screen.getByTestId('peer-link-chip-disconnect-session-w2')).toBeTruthy());
    fireEvent.click(screen.getByTestId('peer-link-chip-disconnect-session-w2'));
    fireEvent.click(await screen.findByText('orca.peerLink.confirmDisconnect'));

    apiLeadDisconnect.setServerState({
      links: [makeLink('session-w1', 'session-w2', { status: 'disconnected', decisionSource: 'lead', linkEpoch: 3 })],
    });
    fireEvent.click(screen.getByTestId('peer-link-save'));
    await waitFor(() => expect(screen.getByTestId('peer-link-conflict-banner')).toBeTruthy());

    fireEvent.click(screen.getByTestId('peer-link-conflict-override'));
    await waitFor(() => expect(screen.getByTestId('peer-link-save-preview')).toBeTruthy());
    fireEvent.click(screen.getByText('orca.peerLink.confirmSave'));
    await waitFor(() => expect(apiLeadDisconnect.setTeamLinks).toHaveBeenCalledTimes(1));
    expect(apiLeadDisconnect.setTeamLinks).toHaveBeenCalledWith({
      teamId: 'team-1',
      actor: 'user',
      changes: [
        {
          memberASessionId: 'session-w1',
          memberBSessionId: 'session-w2',
          action: 'disconnect',
          expectedLink: { status: 'disconnected', linkEpoch: 3, decisionSource: 'lead' },
          expectedVoidableMessageIds: [],
          expectedUncertainMessageIds: [],
        },
      ],
    });
  });

  it('B1: preserves untouched links on delta-only setTeamLinks when post-save refresh returns ok:false or rejects, and retries read-only', async () => {
    const ab = makeLink('session-w1', 'session-w2');
    const cd = makeLink('session-w2', 'session-w3');
    const ac = makeLink('session-w1', 'session-w3');
    const api = installPeerCollabApi({
      links: [ab, cd],
      setTeamLinksImpl: async () => ({
        ok: true,
        links: [ac],
        voidedMessageIds: [],
        preconditionsEnforced: true,
      }),
    });
    const baseSnap = (links: OrcaBoardLinkView[]): OrcaBoardSnapshotResponse => ({
      ok: true,
      cursor: {
        accountScopeId: 'acct-1',
        hostInstanceId: 'host-1',
        dbInstanceId: 'db-1',
        syncEpoch: 1,
        teamId: 'team-1',
        teamCreatedAt: 1000,
        callerSessionId: 'lead-1',
        callerRole: 'lead',
        channelKind: 'peer',
        boardEpoch: 1,
        afterSeq: 1,
      },
      teamStatus: 'active',
      messages: [],
      links,
      requestedBeforeCursor: null,
      nextBeforeCursor: null,
      hasMore: false,
      totalAuthorizedCount: 0,
      liveQueue: makeLiveQueueOverlay(),
      disconnectPreviewByPair: buildMockDisconnectPreviewByPair(links, makeLiveQueueOverlay(), []),
    });
    api.getBoardSnapshot
      .mockResolvedValueOnce(baseSnap([ab, cd]))
      .mockResolvedValueOnce(baseSnap([ab, cd]))
      .mockResolvedValueOnce(baseSnap([ab, cd]))
      .mockResolvedValueOnce({ ok: false, errorCode: 'PRECONDITION_FAILED', message: 'refresh failed' })
      .mockResolvedValueOnce(baseSnap([ab, cd, ac]));

    renderOrchestrator();
    await waitFor(() => expect(screen.getByTestId('peer-link-chip-disconnect-session-w2')).toBeTruthy());

    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    fireEvent.click(screen.getByTestId('peer-link-member-w3'));
    fireEvent.click(screen.getByTestId('peer-link-save'));
    await waitFor(() => expect(screen.getByTestId('peer-link-save-preview')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.confirmSave' }));

    await waitFor(() => {
      expect(toast.success).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('peer-link-refresh-warning-banner')).toBeTruthy();
    });
    expect(screen.queryByTestId('peer-link-error-banner')).toBeNull();
    expect(screen.queryByTestId('peer-link-draft-summary')).toBeNull();
    expect(screen.getByTestId('peer-link-chip-disconnect-session-w2')).toBeTruthy();
    expect(screen.getByTestId('peer-link-chip-disconnect-session-w3')).toBeTruthy();
    expect(api.setTeamLinks).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('peer-link-refresh-retry'));
    await waitFor(() => expect(screen.queryByTestId('peer-link-refresh-warning-banner')).toBeNull());
    expect(api.setTeamLinks).toHaveBeenCalledTimes(1);

    cleanup();
    vi.clearAllMocks();

    const apiReject = installPeerCollabApi({
      links: [ab, cd],
      setTeamLinksImpl: async () => ({
        ok: true,
        links: [ac],
        voidedMessageIds: [],
        preconditionsEnforced: true,
      }),
    });
    apiReject.getBoardSnapshot
      .mockResolvedValueOnce(baseSnap([ab, cd]))
      .mockResolvedValueOnce(baseSnap([ab, cd]))
      .mockResolvedValueOnce(baseSnap([ab, cd]))
      .mockRejectedValueOnce(new Error('IPC read timeout'));

    renderOrchestrator();
    await waitFor(() => expect(screen.getByTestId('peer-link-chip-disconnect-session-w2')).toBeTruthy());
    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    fireEvent.click(screen.getByTestId('peer-link-member-w3'));
    fireEvent.click(screen.getByTestId('peer-link-save'));
    await waitFor(() => expect(screen.getByTestId('peer-link-save-preview')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.confirmSave' }));

    await waitFor(() => {
      expect(screen.getByTestId('peer-link-refresh-warning-banner')).toBeTruthy();
    });
    expect(screen.queryByTestId('peer-link-error-banner')).toBeNull();
    expect(screen.queryByTestId('peer-link-draft-summary')).toBeNull();
    expect(screen.getByTestId('peer-link-chip-disconnect-session-w2')).toBeTruthy();
    expect(screen.getByTestId('peer-link-chip-disconnect-session-w3')).toBeTruthy();
    expect(apiReject.setTeamLinks).toHaveBeenCalledTimes(1);
  });

  it('B2: surgical undo preserves concurrent server pair and retains unrelated conflict banner on single-step undo', async () => {
    const api = installPeerCollabApi({ links: [] });
    renderOrchestrator();
    await waitFor(() => expect(api.getBoardSnapshot).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    fireEvent.click(screen.getByTestId('peer-link-member-w2'));

    api.setServerState({
      links: [makeLink('session-w2', 'session-w3', { decisionSource: 'lead', linkEpoch: 2 })],
    });
    await act(async () => {
      api.emitBoardChanged({
        kind: 'links_changed',
        teamId: 'team-1',
        hostInstanceId: 'host-1',
        syncEpoch: 1,
        emittedAt: 2000,
      });
    });
    await waitFor(() => expect(api.getBoardSnapshot).toHaveBeenCalledTimes(2));

    fireEvent.click(screen.getByTestId('peer-link-undo'));
    expect(screen.queryByTestId('peer-link-draft-summary')).toBeNull();
    expect((screen.getByTestId('peer-link-save') as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByTestId('peer-link-member-w2'));
    expect(screen.getByTestId('peer-link-chip-disconnect-session-w3')).toBeTruthy();

    fireEvent.click(screen.getByTestId('peer-link-member-w1'));
    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    fireEvent.click(screen.getByTestId('peer-link-member-w2'));
    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    fireEvent.click(screen.getByTestId('peer-link-member-w3'));

    api.setServerState({
      links: [
        makeLink('session-w2', 'session-w3', { decisionSource: 'lead', linkEpoch: 2 }),
        makeLink('session-w1', 'session-w2', { decisionSource: 'lead', linkEpoch: 3 }),
      ],
    });
    await act(async () => {
      api.emitBoardChanged({
        kind: 'links_changed',
        teamId: 'team-1',
        hostInstanceId: 'host-1',
        syncEpoch: 1,
        emittedAt: 3000,
      });
    });
    await waitFor(() => expect(screen.getByTestId('peer-link-conflict-banner')).toBeTruthy());

    fireEvent.click(screen.getByTestId('peer-link-undo'));
    expect(screen.getByTestId('peer-link-conflict-banner')).toBeTruthy();
    fireEvent.click(screen.getByTestId('peer-link-undo'));
    expect(screen.queryByTestId('peer-link-conflict-banner')).toBeNull();
  });

  it('B3: closes confirm modal on concurrent push or no-push pre-check, re-checks override, suppresses self-echo, and ignores stale snapshots/liveQueueSeq', async () => {
    const api = installPeerCollabApi({ links: [] });
    renderOrchestrator();
    await waitFor(() => expect(api.getBoardSnapshot).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    fireEvent.click(screen.getByTestId('peer-link-member-w2'));
    fireEvent.click(screen.getByTestId('peer-link-save'));
    await waitFor(() => expect(screen.getByTestId('peer-link-save-preview')).toBeTruthy());

    api.setServerState({
      links: [makeLink('session-w1', 'session-w2', { decisionSource: 'lead', linkEpoch: 2 })],
    });
    await act(async () => {
      api.emitBoardChanged({
        kind: 'links_changed',
        teamId: 'team-1',
        hostInstanceId: 'host-1',
        syncEpoch: 1,
        emittedAt: 2100,
      });
    });
    await waitFor(() => {
      expect(screen.queryByTestId('peer-link-save-preview')).toBeNull();
      expect(screen.getByTestId('peer-link-conflict-banner')).toBeTruthy();
    });
    expect(api.setTeamLinks).toHaveBeenCalledTimes(0);

    api.setServerState({
      links: [makeLink('session-w1', 'session-w2', { status: 'disconnected', decisionSource: 'lead', linkEpoch: 3 })],
    });
    fireEvent.click(screen.getByTestId('peer-link-conflict-override'));
    await waitFor(() => {
      expect(screen.queryByTestId('peer-link-save-preview')).toBeNull();
      expect(screen.getByTestId('peer-link-conflict-banner')).toBeTruthy();
    });
    expect(api.setTeamLinks).toHaveBeenCalledTimes(0);

    fireEvent.click(screen.getByTestId('peer-link-conflict-override'));
    await waitFor(() => expect(screen.getByTestId('peer-link-save-preview')).toBeTruthy());

    api.setServerState({
      links: [makeLink('session-w1', 'session-w2', { status: 'active', decisionSource: 'lead', linkEpoch: 4 })],
    });
    fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.confirmSave' }));
    await waitFor(() => {
      expect(screen.queryByTestId('peer-link-save-preview')).toBeNull();
      expect(screen.getByTestId('peer-link-conflict-banner')).toBeTruthy();
    });
    expect(api.setTeamLinks).toHaveBeenCalledTimes(0);

    cleanup();
    vi.clearAllMocks();

    let resolveSlowPreSave!: (value: OrcaBoardSnapshotResponse) => void;
    let resolveSetLinks!: (value: OrcaBoardSetTeamLinksResponse) => void;
    const slowPreSave = new Promise<OrcaBoardSnapshotResponse>((r) => { resolveSlowPreSave = r; });
    const setLinksDeferred = new Promise<OrcaBoardSetTeamLinksResponse>((r) => { resolveSetLinks = r; });
    const makeSnap = (links: OrcaBoardLinkView[]): OrcaBoardSnapshotResponse => ({
      ok: true,
      cursor: {
        accountScopeId: 'acct-1',
        hostInstanceId: 'host-1',
        dbInstanceId: 'db-1',
        syncEpoch: 1,
        teamId: 'team-1',
        teamCreatedAt: 1000,
        callerSessionId: 'lead-1',
        callerRole: 'lead',
        channelKind: 'peer',
        boardEpoch: 1,
        afterSeq: 1,
      },
      teamStatus: 'active',
      messages: [],
      links,
      requestedBeforeCursor: null,
      nextBeforeCursor: null,
      hasMore: false,
      totalAuthorizedCount: 0,
      liveQueue: makeLiveQueueOverlay(),
      disconnectPreviewByPair: buildMockDisconnectPreviewByPair(links, makeLiveQueueOverlay(), []),
    });
    const ab = makeLink('session-w1', 'session-w2');
    const api2 = installPeerCollabApi({
      links: [],
      setTeamLinksImpl: () => setLinksDeferred,
    });
    api2.getBoardSnapshot
      .mockResolvedValueOnce(makeSnap([]))
      .mockReturnValueOnce(slowPreSave)
      .mockResolvedValueOnce(makeSnap([]))
      .mockResolvedValueOnce(makeSnap([]))
      .mockResolvedValueOnce(makeSnap([ab]));

    renderOrchestrator();
    await waitFor(() => expect(screen.getByTestId('peer-link-member-w1')).toBeTruthy());
    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    fireEvent.click(screen.getByTestId('peer-link-member-w2'));

    await act(async () => {
      api2.emitBoardChanged({
        kind: 'links_changed',
        teamId: 'team-1',
        hostInstanceId: 'host-1',
        syncEpoch: 1,
        emittedAt: 1500,
      });
    });

    fireEvent.click(screen.getByTestId('peer-link-save'));
    await waitFor(() => expect(screen.getByTestId('peer-link-save-preview')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.confirmSave' }));
    await waitFor(() => expect(api2.setTeamLinks).toHaveBeenCalledTimes(1));

    await act(async () => {
      api2.emitBoardChanged({
        kind: 'links_changed',
        teamId: 'team-1',
        hostInstanceId: 'host-1',
        syncEpoch: 1,
        emittedAt: 2000,
      });
    });
    expect(screen.queryByTestId('peer-link-conflict-banner')).toBeNull();

    await act(async () => {
      resolveSetLinks({ ok: true, links: [ab], voidedMessageIds: [], preconditionsEnforced: true });
    });
    await waitFor(() => expect(screen.getByTestId('peer-link-chip-disconnect-session-w2')).toBeTruthy());

    await act(async () => {
      resolveSlowPreSave(makeSnap([]));
    });
    expect(screen.getByTestId('peer-link-chip-disconnect-session-w2')).toBeTruthy();

    let resolveStaleQueue!: (value: { ok: true; liveQueue: OrcaBoardLiveQueueOverlay }) => void;
    let resolveFreshQueue!: (value: { ok: true; liveQueue: OrcaBoardLiveQueueOverlay }) => void;
    const staleQueueP = new Promise<{ ok: true; liveQueue: OrcaBoardLiveQueueOverlay }>((r) => { resolveStaleQueue = r; });
    const freshQueueP = new Promise<{ ok: true; liveQueue: OrcaBoardLiveQueueOverlay }>((r) => { resolveFreshQueue = r; });
    api2.getBoardLiveQueue
      .mockReturnValueOnce(staleQueueP)
      .mockReturnValueOnce(freshQueueP);

    await act(async () => {
      api2.emitBoardChanged({ kind: 'queue_changed', teamId: 'team-1', hostInstanceId: 'host-1', syncEpoch: 1, emittedAt: 3000 });
      api2.emitBoardChanged({ kind: 'queue_changed', teamId: 'team-1', hostInstanceId: 'host-1', syncEpoch: 1, emittedAt: 3100 });
    });
    await act(async () => {
      resolveFreshQueue({ ok: true, liveQueue: { ...makeLiveQueueOverlay(), liveQueueSeq: 2, queuedByMessageId: {} } });
    });
    await act(async () => {
      resolveStaleQueue({
        ok: true,
        liveQueue: {
          ...makeLiveQueueOverlay(),
          liveQueueSeq: 1,
          queuedByMessageId: {
            'm-stale': {
              messageId: 'm-stale',
              recipientSessionId: 'session-w2',
              senderSessionId: 'session-w1',
              position: 0,
              deliveryMode: 'queue',
              mergedMessageIds: [],
              held: false,
              consuming: false,
              editable: true,
              cancellable: true,
              mergeable: true,
            },
          },
        },
      });
    });
    fireEvent.click(screen.getByTestId('peer-link-chip-disconnect-session-w2'));
    await waitFor(() => expect(screen.getByText('orca.peerLink.disconnectDialogTitle')).toBeTruthy());
    expect(screen.queryByText(/disconnectPendingImpact/)).toBeNull();
  });

  it('PRECONDITION_CONFLICT recovery: keeps draft, refreshes new impact/conflict, never strips preconditions, and succeeds on explicit re-confirm', async () => {
    const ab = makeLink('session-w1', 'session-w2', { linkEpoch: 1, decisionSource: 'user' });
    const api = installPeerCollabApi({ links: [ab] });
    api.setTeamLinks.mockResolvedValueOnce({
      ok: false,
      errorCode: 'PRECONDITION_CONFLICT',
      message: 'Disconnect impact changed',
      conflicts: [
        {
          pairKey: 'session-w1::session-w2',
          memberASessionId: 'session-w1',
          memberBSessionId: 'session-w2',
          reason: 'disconnect_impact_changed',
          actualLink: { status: 'active', linkEpoch: 1, decisionSource: 'user' },
          actualVoidableMessageIds: ['m-arrived-late'],
          actualUncertainMessageIds: [],
          actualInFlightMessageIds: [],
        },
      ],
    });

    renderOrchestrator();
    await waitFor(() => expect(screen.getByTestId('peer-link-chip-disconnect-session-w2')).toBeTruthy());

    fireEvent.click(screen.getByTestId('peer-link-chip-disconnect-session-w2'));
    fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.confirmDisconnect' }));
    fireEvent.click(screen.getByTestId('peer-link-save'));
    await waitFor(() => expect(screen.getByTestId('peer-link-save-preview')).toBeTruthy());

    api.setServerState({
      disconnectPreviewByPair: {
        'session-w1::session-w2': {
          pairKey: 'session-w1::session-w2',
          memberASessionId: 'session-w1',
          memberBSessionId: 'session-w2',
          voidableMessageIds: ['m-arrived-late'],
          uncertainMessageIds: [],
          inFlightMessageIds: [],
        },
      },
    });
    api.getBoardSnapshot.mockResolvedValueOnce({
      ok: true,
      cursor: {
        accountScopeId: 'acct-1',
        hostInstanceId: 'host-1',
        dbInstanceId: 'db-1',
        syncEpoch: 1,
        teamId: 'team-1',
        teamCreatedAt: 1000,
        callerSessionId: 'lead-1',
        callerRole: 'lead',
        channelKind: 'peer',
        boardEpoch: 1,
        afterSeq: 2,
      },
      teamStatus: 'active',
      messages: [],
      links: [ab],
      nextBeforeCursor: null,
      hasMore: false,
      totalAuthorizedCount: 0,
      liveQueue: makeLiveQueueOverlay(),
      disconnectPreviewByPair: {
        'session-w1::session-w2': {
          pairKey: 'session-w1::session-w2',
          memberASessionId: 'session-w1',
          memberBSessionId: 'session-w2',
          voidableMessageIds: [],
          uncertainMessageIds: [],
          inFlightMessageIds: [],
        },
      },
    });

    fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.confirmSave' }));
    await waitFor(() => {
      expect(screen.getByTestId('peer-link-error-banner').textContent).toContain('orca.peerLink.errors.preconditionConflictImpact');
    });
    expect(api.setTeamLinks).toHaveBeenCalledTimes(1);
    expect(api.setTeamLinks.mock.calls[0]?.[0]).toEqual({
      teamId: 'team-1',
      actor: 'user',
      changes: [
        {
          memberASessionId: 'session-w1',
          memberBSessionId: 'session-w2',
          action: 'disconnect',
          expectedLink: { status: 'active', linkEpoch: 1, decisionSource: 'user' },
          expectedVoidableMessageIds: [],
          expectedUncertainMessageIds: [],
        },
      ],
    });
    expect(screen.getByTestId('peer-link-draft-summary').textContent).toContain('orca.peerLink.pendingDisconnectCount[count=1]');
    expect(screen.queryByTestId('peer-link-save-preview')).toBeNull();

    fireEvent.click(screen.getByTestId('peer-link-save'));
    await waitFor(() => expect(screen.getByTestId('peer-link-disconnect-impact-warning')).toBeTruthy());
    expect(screen.getByTestId('peer-link-disconnect-impact-warning').textContent).toContain('count=1');
    fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.confirmSave' }));
    await waitFor(() => expect(api.setTeamLinks).toHaveBeenCalledTimes(2));
    expect(api.setTeamLinks.mock.calls[1]?.[0]).toEqual({
      teamId: 'team-1',
      actor: 'user',
      changes: [
        {
          memberASessionId: 'session-w1',
          memberBSessionId: 'session-w2',
          action: 'disconnect',
          expectedLink: { status: 'active', linkEpoch: 1, decisionSource: 'user' },
          expectedVoidableMessageIds: ['m-arrived-late'],
          expectedUncertainMessageIds: [],
        },
      ],
    });
  });

  it('blocks save safely on unsupported old server, keeps draft, never strips preconditions, and recovers after host upgrade/reconnect', async () => {
    const api = installPeerCollabApi({ links: [], omitDisconnectPreview: true });
    renderOrchestrator();
    await waitFor(() => {
      expect(screen.getByTestId('peer-link-error-banner').textContent).toContain('orca.peerLink.errors.preconditionUnsupported');
    });

    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    fireEvent.click(screen.getByTestId('peer-link-member-w2'));
    fireEvent.click(screen.getByTestId('peer-link-save'));
    await waitFor(() => {
      expect(screen.getByTestId('peer-link-error-banner').textContent).toContain('orca.peerLink.errors.preconditionUnsupported');
    });
    expect(screen.queryByTestId('peer-link-save-preview')).toBeNull();
    expect(api.setTeamLinks).toHaveBeenCalledTimes(0);
    expect(screen.getByTestId('peer-link-draft-summary').textContent).toContain('orca.peerLink.pendingAddCount[count=1]');

    api.setServerState({ omitDisconnectPreview: false });
    await act(async () => {
      api.emitBoardChanged({
        kind: 'team_reset',
        teamId: 'team-1',
        hostInstanceId: 'host-upgraded',
        syncEpoch: 2,
        emittedAt: 3000,
      });
    });
    await waitFor(() => expect(screen.queryByTestId('peer-link-error-banner')).toBeNull());
    expect(screen.getByTestId('peer-link-draft-summary').textContent).toContain('orca.peerLink.pendingAddCount[count=1]');

    fireEvent.click(screen.getByTestId('peer-link-save'));
    await waitFor(() => expect(screen.getByTestId('peer-link-save-preview')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.confirmSave' }));
    await waitFor(() => expect(api.setTeamLinks).toHaveBeenCalledTimes(1));
  });

  it('M1: unrelated message_changed bursts do not swallow Confirm Save or Save & Leave, while disabled still wins immediately', async () => {
    const onReturnToTeam = vi.fn();
    const api = installPeerCollabApi({ links: [] });
    const saveFetch = (() => {
      let resolve!: (value: OrcaBoardSnapshotResponse) => void;
      const promise = new Promise<OrcaBoardSnapshotResponse>((r) => { resolve = r; });
      return { promise, resolve };
    })();
    const preCheckFetch = (() => {
      let resolve!: (value: OrcaBoardSnapshotResponse) => void;
      const promise = new Promise<OrcaBoardSnapshotResponse>((r) => { resolve = r; });
      return { promise, resolve };
    })();
    const snap = (links: OrcaBoardLinkView[]): OrcaBoardSnapshotResponse => ({
      ok: true,
      cursor: {
        accountScopeId: 'acct-1',
        hostInstanceId: 'host-1',
        dbInstanceId: 'db-1',
        syncEpoch: 1,
        teamId: 'team-1',
        teamCreatedAt: 1000,
        callerSessionId: 'lead-1',
        callerRole: 'lead',
        channelKind: 'peer',
        boardEpoch: 1,
        afterSeq: 1,
      },
      teamStatus: 'active',
      messages: [],
      links,
      nextBeforeCursor: null,
      hasMore: false,
      totalAuthorizedCount: 0,
      liveQueue: makeLiveQueueOverlay(),
      disconnectPreviewByPair: buildMockDisconnectPreviewByPair(links, makeLiveQueueOverlay(), []),
    });
    api.getBoardSnapshot
      .mockResolvedValueOnce(snap([]))
      .mockReturnValueOnce(saveFetch.promise)
      .mockResolvedValueOnce(snap([]))
      .mockReturnValueOnce(preCheckFetch.promise);

    renderOrchestrator({ onReturnToTeam });
    await waitFor(() => expect(screen.getByTestId('peer-link-member-w1')).toBeTruthy());
    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    fireEvent.click(screen.getByTestId('peer-link-member-w2'));

    fireEvent.click(screen.getByTestId('peer-link-back-button'));
    fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.saveAndLeave' }));
    await waitFor(() => expect(api.getBoardSnapshot).toHaveBeenCalledTimes(2));

    await act(async () => {
      api.emitBoardChanged(makeBoardChangeEvent({ kind: 'message_changed', teamId: 'team-1', emittedAt: 2001 }));
      api.emitBoardChanged(makeBoardChangeEvent({ kind: 'message_changed', teamId: 'team-1', emittedAt: 2002 }));
    });
    await act(async () => {
      saveFetch.resolve(snap([]));
    });
    await waitFor(() => expect(screen.getByTestId('peer-link-save-preview')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.confirmSave' }));
    await waitFor(() => expect(api.getBoardSnapshot).toHaveBeenCalledTimes(4));
    await act(async () => {
      api.emitBoardChanged(makeBoardChangeEvent({ kind: 'message_changed', teamId: 'team-1', emittedAt: 2003 }));
    });
    await act(async () => {
      preCheckFetch.resolve(snap([]));
    });
    await waitFor(() => expect(api.setTeamLinks).toHaveBeenCalledTimes(1));
    expect(onReturnToTeam).toHaveBeenCalledTimes(1);
  });

  it('M3: single click opens final confirm when presented conflict banner matches preflight, blocks stale or in-flight changes with explicit reverify feedback, and preserves N4/N5/N6 and zero pre-confirm writes', async () => {
    const api = installPeerCollabApi({ links: [] });
    renderOrchestrator();
    await waitFor(() => expect(screen.getByTestId('peer-link-member-w1')).toBeTruthy());

    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    fireEvent.click(screen.getByTestId('peer-link-member-w2'));
    fireEvent.click(screen.getByTestId('peer-link-member-w2'));
    fireEvent.click(screen.getByTestId('peer-link-port-w2'));
    fireEvent.click(screen.getByTestId('peer-link-member-w3'));

    api.setServerState({
      links: [makeLink('session-w1', 'session-w2', { status: 'active', decisionSource: 'lead', linkEpoch: 2 })],
    });
    fireEvent.click(screen.getByTestId('peer-link-save'));
    await waitFor(() => expect(screen.getByTestId('peer-link-conflict-banner')).toBeTruthy());

    api.setServerState({
      links: [
        makeLink('session-w1', 'session-w2', { status: 'active', decisionSource: 'user', linkEpoch: 3 }),
        makeLink('session-w2', 'session-w3', { status: 'disconnected', decisionSource: 'lead', linkEpoch: 2 }),
      ],
    });
    await act(async () => {
      api.emitBoardChanged(makeBoardChangeEvent({ kind: 'links_changed', teamId: 'team-1', emittedAt: 2500 }));
    });
    await waitFor(() => expect(api.getBoardSnapshot).toHaveBeenCalledTimes(3));
    expect(screen.getByTestId('peer-link-conflict-banner').textContent).toContain('2');

    fireEvent.click(screen.getByTestId('peer-link-conflict-override'));
    await waitFor(() => expect(screen.getByTestId('peer-link-save-preview')).toBeTruthy());
    expect(screen.queryByTestId('peer-link-conflict-banner')).toBeNull();
    expect(api.setTeamLinks).toHaveBeenCalledTimes(0);

    fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.cancelEdit' }));
    await waitFor(() => expect(screen.queryByTestId('peer-link-save-preview')).toBeNull());
    expect(api.setTeamLinks).toHaveBeenCalledTimes(0);
    expect(screen.getByTestId('peer-link-conflict-banner')).toBeTruthy();

    fireEvent.click(screen.getByTestId('peer-link-conflict-override'));
    await waitFor(() => expect(screen.getByTestId('peer-link-save-preview')).toBeTruthy());
    expect(api.setTeamLinks).toHaveBeenCalledTimes(0);
    fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.confirmSave' }));
    await waitFor(() => expect(api.setTeamLinks).toHaveBeenCalledTimes(1));

    cleanup();
    vi.clearAllMocks();
    const apiSynced = installPeerCollabApi({ links: [] });
    renderOrchestrator();
    await waitFor(() => expect(screen.getByTestId('peer-link-member-w1')).toBeTruthy());
    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    fireEvent.click(screen.getByTestId('peer-link-member-w2'));
    fireEvent.click(screen.getByTestId('peer-link-member-w2'));
    fireEvent.click(screen.getByTestId('peer-link-port-w2'));
    fireEvent.click(screen.getByTestId('peer-link-member-w3'));

    apiSynced.setServerState({
      links: [makeLink('session-w1', 'session-w2', { status: 'active', decisionSource: 'lead', linkEpoch: 2 })],
    });
    fireEvent.click(screen.getByTestId('peer-link-save'));
    await waitFor(() => expect(screen.getByTestId('peer-link-conflict-banner')).toBeTruthy());

    apiSynced.setServerState({
      links: [
        makeLink('session-w1', 'session-w2', { status: 'active', decisionSource: 'user', linkEpoch: 3 }),
        makeLink('session-w2', 'session-w3', { status: 'active', decisionSource: 'user', linkEpoch: 2 }),
      ],
    });
    await act(async () => {
      apiSynced.emitBoardChanged(makeBoardChangeEvent({ kind: 'links_changed', teamId: 'team-1', emittedAt: 2600 }));
    });
    await waitFor(() => expect(apiSynced.getBoardSnapshot).toHaveBeenCalledTimes(3));

    fireEvent.click(screen.getByTestId('peer-link-conflict-override'));
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith('orca.peerLink.alreadySynced'));
    expect(apiSynced.setTeamLinks).toHaveBeenCalledTimes(0);
    expect(screen.queryByTestId('peer-link-save-preview')).toBeNull();

    cleanup();
    vi.clearAllMocks();
    const apiLeadBg = installPeerCollabApi({ links: [] });
    renderOrchestrator();
    await waitFor(() => expect(screen.getByTestId('peer-link-member-w1')).toBeTruthy());
    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    fireEvent.click(screen.getByTestId('peer-link-member-w2'));
    apiLeadBg.setServerState({
      links: [makeLink('session-w1', 'session-w2', { status: 'active', decisionSource: 'lead', linkEpoch: 2 })],
    });
    await act(async () => {
      apiLeadBg.emitBoardChanged(makeBoardChangeEvent({ kind: 'links_changed', teamId: 'team-1', emittedAt: 2650 }));
    });
    await waitFor(() => expect(screen.getByTestId('peer-link-conflict-banner')).toBeTruthy());
    fireEvent.click(screen.getByTestId('peer-link-conflict-override'));
    await waitFor(() => expect(screen.getByTestId('peer-link-save-preview')).toBeTruthy());
    expect(apiLeadBg.setTeamLinks).toHaveBeenCalledTimes(0);
    fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.cancelEdit' }));
    await waitFor(() => expect(screen.queryByTestId('peer-link-save-preview')).toBeNull());
    expect(screen.getByTestId('peer-link-conflict-banner')).toBeTruthy();
    expect(apiLeadBg.setTeamLinks).toHaveBeenCalledTimes(0);
    fireEvent.click(screen.getByTestId('peer-link-conflict-override'));
    await waitFor(() => expect(screen.getByTestId('peer-link-save-preview')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.confirmSave' }));
    await waitFor(() => expect(apiLeadBg.setTeamLinks).toHaveBeenCalledTimes(1));
    expect(apiLeadBg.setTeamLinks).toHaveBeenCalledWith(expect.objectContaining({
      actor: 'user',
      changes: [expect.objectContaining({
        memberASessionId: 'session-w1',
        memberBSessionId: 'session-w2',
        action: 'connect',
        expectedLink: { status: 'active', linkEpoch: 2, decisionSource: 'lead' },
      })],
    }));

    cleanup();
    vi.clearAllMocks();
    const apiDrift = installPeerCollabApi({ links: [] });
    renderOrchestrator();
    await waitFor(() => expect(screen.getByTestId('peer-link-member-w1')).toBeTruthy());
    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    fireEvent.click(screen.getByTestId('peer-link-member-w2'));
    fireEvent.click(screen.getByTestId('peer-link-member-w2'));
    fireEvent.click(screen.getByTestId('peer-link-port-w2'));
    fireEvent.click(screen.getByTestId('peer-link-member-w3'));

    apiDrift.setServerState({
      links: [makeLink('session-w1', 'session-w2', { status: 'active', decisionSource: 'lead', linkEpoch: 2 })],
    });
    fireEvent.click(screen.getByTestId('peer-link-save'));
    await waitFor(() => expect(screen.getByTestId('peer-link-conflict-banner')).toBeTruthy());

    apiDrift.setServerState({
      links: [makeLink('session-w2', 'session-w3', { status: 'active', decisionSource: 'lead', linkEpoch: 2 })],
    });
    fireEvent.click(screen.getByTestId('peer-link-conflict-override'));
    await waitFor(() => expect(screen.getByTestId('peer-link-conflict-reverify-notice')).toBeTruthy());
    expect(screen.queryByTestId('peer-link-save-preview')).toBeNull();
    expect(apiDrift.setTeamLinks).toHaveBeenCalledTimes(0);
    expect(toast.info).toHaveBeenCalledWith('orca.peerLink.conflictUpdatedReverify');

    apiDrift.setServerState({
      links: [makeLink('session-w2', 'session-w3', { status: 'active', decisionSource: 'lead', linkEpoch: 3 })],
    });
    fireEvent.click(screen.getByTestId('peer-link-conflict-override'));
    await waitFor(() => {
      expect(screen.getByTestId('peer-link-conflict-reverify-notice').getAttribute('data-reverify-count')).toBe('2');
    });
    expect(screen.queryByTestId('peer-link-save-preview')).toBeNull();
    expect(apiDrift.setTeamLinks).toHaveBeenCalledTimes(0);

    apiDrift.setServerState({
      links: [makeLink('session-w2', 'session-w3', { status: 'active', decisionSource: 'user', linkEpoch: 3 })],
    });
    fireEvent.click(screen.getByTestId('peer-link-conflict-override'));
    await waitFor(() => {
      expect(screen.getByTestId('peer-link-conflict-reverify-notice').getAttribute('data-reverify-count')).toBe('3');
    });
    expect(screen.queryByTestId('peer-link-save-preview')).toBeNull();
    expect(apiDrift.setTeamLinks).toHaveBeenCalledTimes(0);

    let releasePreflight!: () => void;
    const origGetSnap = apiDrift.getBoardSnapshot.getMockImplementation()!;
    apiDrift.getBoardSnapshot.mockImplementationOnce(async (params) => {
      await new Promise<void>((resolve) => {
        releasePreflight = resolve;
      });
      return origGetSnap(params);
    });
    fireEvent.click(screen.getByTestId('peer-link-conflict-override'));
    await waitFor(() => expect(releasePreflight).toBeTypeOf('function'));
    apiDrift.setServerState({
      links: [
        makeLink('session-w1', 'session-w2', { status: 'disconnected', decisionSource: 'lead', linkEpoch: 4 }),
        makeLink('session-w2', 'session-w3', { status: 'active', decisionSource: 'user', linkEpoch: 3 }),
      ],
    });
    releasePreflight();
    await waitFor(() => {
      expect(screen.getByTestId('peer-link-conflict-reverify-notice').getAttribute('data-reverify-count')).toBe('4');
    });
    expect(screen.queryByTestId('peer-link-save-preview')).toBeNull();
    expect(apiDrift.setTeamLinks).toHaveBeenCalledTimes(0);

    fireEvent.click(screen.getByTestId('peer-link-conflict-override'));
    await waitFor(() => expect(screen.getByTestId('peer-link-save-preview')).toBeTruthy());
    expect(apiDrift.setTeamLinks).toHaveBeenCalledTimes(0);

    apiDrift.setServerState({
      links: [
        makeLink('session-w1', 'session-w2', { status: 'disconnected', decisionSource: 'lead', linkEpoch: 5 }),
        makeLink('session-w2', 'session-w3', { status: 'active', decisionSource: 'user', linkEpoch: 3 }),
      ],
    });
    fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.confirmSave' }));
    await waitFor(() => expect(screen.queryByTestId('peer-link-save-preview')).toBeNull());
    expect(apiDrift.setTeamLinks).toHaveBeenCalledTimes(0);
    expect(screen.getByTestId('peer-link-conflict-banner')).toBeTruthy();
    expect(screen.getByTestId('peer-link-conflict-reverify-notice').getAttribute('data-reverify-count')).toBe('5');

    let releaseLateBg!: () => void;
    apiDrift.getBoardSnapshot.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        releaseLateBg = resolve;
      });
      return {
        ...(await origGetSnap({
          teamId: 'team-1',
          callerSessionId: 'session-lead',
          callerRole: 'lead',
          includeLinks: true,
          includeLiveQueue: true,
          includeDisconnectPreview: true,
          disconnectPreviewPairs: [],
        })),
        links: [makeLink('session-w2', 'session-w3', { status: 'active', decisionSource: 'user', linkEpoch: 3 })],
      };
    });
    await act(async () => {
      apiDrift.emitBoardChanged(makeBoardChangeEvent({ kind: 'links_changed', teamId: 'team-1', emittedAt: 2900 }));
    });
    await waitFor(() => expect(releaseLateBg).toBeTypeOf('function'));

    fireEvent.click(screen.getByTestId('peer-link-conflict-override'));
    await waitFor(() => expect(screen.getByTestId('peer-link-save-preview')).toBeTruthy());
    releaseLateBg();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('peer-link-save-preview')).toBeTruthy();
    expect(apiDrift.setTeamLinks).toHaveBeenCalledTimes(0);
  });

  it('refreshes A-B disconnect preview after switching to C-D without displaying stale cached count or letting late responses overwrite newer counts', async () => {
    const ab = makeLink('session-w1', 'session-w2', { status: 'active', linkEpoch: 1 });
    const cd = makeLink('session-w2', 'session-w3', { status: 'active', linkEpoch: 1 });
    const api = installPeerCollabApi({
      links: [ab, cd],
      disconnectPreviewByPair: {
        'session-w1::session-w2': {
          pairKey: 'session-w1::session-w2',
          memberASessionId: 'session-w1',
          memberBSessionId: 'session-w2',
          voidableMessageIds: [],
          uncertainMessageIds: [],
          inFlightMessageIds: [],
        },
        'session-w2::session-w3': {
          pairKey: 'session-w2::session-w3',
          memberASessionId: 'session-w2',
          memberBSessionId: 'session-w3',
          voidableMessageIds: [],
          uncertainMessageIds: [],
          inFlightMessageIds: [],
        },
      },
    });
    renderOrchestrator();
    await waitFor(() => expect(screen.getByTestId('peer-link-chip-disconnect-session-w2')).toBeTruthy());

    fireEvent.click(screen.getByTestId('peer-link-chip-disconnect-session-w2'));
    await waitFor(() => expect(api.getBoardSnapshot).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText(/disconnectImpactLoading/)).toBeNull());
    fireEvent.click(screen.getByText('orca.peerLink.keepConnected'));
    await waitFor(() => expect(screen.queryByText('orca.peerLink.disconnectDialogTitle')).toBeNull());

    fireEvent.click(screen.getByTestId('peer-link-member-w2'));
    await waitFor(() => expect(screen.getByTestId('peer-link-chip-disconnect-session-w3')).toBeTruthy());
    fireEvent.click(screen.getByTestId('peer-link-chip-disconnect-session-w3'));
    await waitFor(() => expect(api.getBoardSnapshot).toHaveBeenCalledTimes(3));
    fireEvent.click(screen.getByText('orca.peerLink.keepConnected'));
    await waitFor(() => expect(screen.queryByText('orca.peerLink.disconnectDialogTitle')).toBeNull());

    api.setServerState({
      disconnectPreviewByPair: {
        'session-w1::session-w2': {
          pairKey: 'session-w1::session-w2',
          memberASessionId: 'session-w1',
          memberBSessionId: 'session-w2',
          voidableMessageIds: ['m-new-1', 'm-new-2'],
          uncertainMessageIds: [],
          inFlightMessageIds: [],
        },
        'session-w2::session-w3': {
          pairKey: 'session-w2::session-w3',
          memberASessionId: 'session-w2',
          memberBSessionId: 'session-w3',
          voidableMessageIds: [],
          uncertainMessageIds: [],
          inFlightMessageIds: [],
        },
      },
    });

    const origSnap = api.getBoardSnapshot.getMockImplementation()!;
    let releaseFirstSlow!: () => void;
    let releaseSecondFresh!: () => void;
    api.getBoardSnapshot.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        releaseFirstSlow = resolve;
      });
      return {
        ...(await origSnap({
          teamId: 'team-1',
          callerSessionId: 'session-lead',
          callerRole: 'lead',
          includeLinks: true,
          includeLiveQueue: true,
          includeDisconnectPreview: true,
          disconnectPreviewPairs: [{ memberASessionId: 'session-w1', memberBSessionId: 'session-w2' }],
        })),
        disconnectPreviewByPair: {
          'session-w1::session-w2': {
            pairKey: 'session-w1::session-w2',
            memberASessionId: 'session-w1',
            memberBSessionId: 'session-w2',
            voidableMessageIds: [],
            uncertainMessageIds: [],
            inFlightMessageIds: [],
          },
        },
      };
    });
    api.getBoardSnapshot.mockImplementationOnce(async (params) => {
      await new Promise<void>((resolve) => {
        releaseSecondFresh = resolve;
      });
      return origSnap(params);
    });

    fireEvent.click(screen.getByTestId('peer-link-member-w1'));
    await waitFor(() => expect(screen.getByTestId('peer-link-chip-disconnect-session-w2')).toBeTruthy());
    fireEvent.click(screen.getByTestId('peer-link-chip-disconnect-session-w2'));
    await waitFor(() => expect(releaseFirstSlow).toBeTypeOf('function'));
    expect(screen.getByText(/orca\.peerLink\.disconnectImpactLoading/)).toBeTruthy();

    fireEvent.click(screen.getByText('orca.peerLink.keepConnected'));
    await waitFor(() => expect(screen.queryByText('orca.peerLink.disconnectDialogTitle')).toBeNull());

    fireEvent.click(screen.getByTestId('peer-link-chip-disconnect-session-w2'));
    await waitFor(() => expect(releaseSecondFresh).toBeTypeOf('function'));
    expect(screen.getByText(/orca\.peerLink\.disconnectImpactLoading/)).toBeTruthy();

    releaseSecondFresh();
    await waitFor(() => expect(screen.getByText(/disconnectPendingImpact.*count=2/)).toBeTruthy());

    releaseFirstSlow();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText(/disconnectPendingImpact.*count=2/)).toBeTruthy();
  });

  it('rebases pre-override draft onto latest server links on cancel, Escape, invalidation, and save throw while preserving user intent and undo', async () => {
    const fourMembers = buildDefaultMembers([makeMember('w4', 'Docs', { projectLabel: 'docs' })]);
    const api = installPeerCollabApi({
      links: [
        makeLink('session-w1', 'session-w2', { status: 'active', decisionSource: 'lead', linkEpoch: 1 }),
        makeLink('session-w3', 'session-w4', { status: 'active', decisionSource: 'lead', linkEpoch: 1 }),
      ],
    });
    renderOrchestrator({ members: fourMembers });
    await waitFor(() => expect(screen.getByTestId('peer-link-chip-disconnect-session-w2')).toBeTruthy());

    fireEvent.click(screen.getByTestId('peer-link-chip-disconnect-session-w2'));
    fireEvent.click(await screen.findByText('orca.peerLink.confirmDisconnect'));

    api.setServerState({
      links: [
        makeLink('session-w1', 'session-w2', { status: 'active', decisionSource: 'lead', linkEpoch: 3 }),
        makeLink('session-w3', 'session-w4', { status: 'active', decisionSource: 'lead', linkEpoch: 1 }),
      ],
    });
    fireEvent.click(screen.getByTestId('peer-link-save'));
    await waitFor(() => expect(screen.getByTestId('peer-link-conflict-banner')).toBeTruthy());

    fireEvent.click(screen.getByTestId('peer-link-conflict-override'));
    await waitFor(() => expect(screen.getByTestId('peer-link-save-preview')).toBeTruthy());

    api.setServerState({
      links: [
        makeLink('session-w1', 'session-w2', { status: 'active', decisionSource: 'lead', linkEpoch: 3 }),
        makeLink('session-w3', 'session-w4', { status: 'disconnected', decisionSource: 'lead', linkEpoch: 2 }),
        makeLink('session-w2', 'session-w3', { status: 'active', decisionSource: 'lead', linkEpoch: 1 }),
      ],
    });
    const callsBeforeBg1 = api.getBoardSnapshot.mock.calls.length;
    await act(async () => {
      api.emitBoardChanged(makeBoardChangeEvent({ kind: 'links_changed', teamId: 'team-1', emittedAt: 3100 }));
    });
    await waitFor(() => expect(api.getBoardSnapshot.mock.calls.length).toBeGreaterThan(callsBeforeBg1));
    expect(screen.getByTestId('peer-link-save-preview')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.cancelEdit' }));
    await waitFor(() => expect(screen.queryByTestId('peer-link-save-preview')).toBeNull());
    expect(api.setTeamLinks).toHaveBeenCalledTimes(0);
    expect(screen.getByTestId('peer-link-conflict-banner')).toBeTruthy();
    expect(screen.getByTestId('peer-link-draft-summary')).toBeTruthy();

    fireEvent.click(screen.getByTestId('peer-link-member-w3'));
    await waitFor(() => expect(screen.getByTestId('peer-link-chip-disconnect-session-w2')).toBeTruthy());
    expect(screen.queryByTestId('peer-link-chip-disconnect-session-w4')).toBeNull();

    fireEvent.click(screen.getByTestId('peer-link-conflict-override'));
    await waitFor(() => expect(screen.getByTestId('peer-link-save-preview')).toBeTruthy());

    api.setServerState({
      links: [
        makeLink('session-w1', 'session-w2', { status: 'active', decisionSource: 'lead', linkEpoch: 3 }),
        makeLink('session-w3', 'session-w4', { status: 'active', decisionSource: 'lead', linkEpoch: 3 }),
        makeLink('session-w2', 'session-w3', { status: 'active', decisionSource: 'lead', linkEpoch: 1 }),
      ],
    });
    const callsBeforeBg2 = api.getBoardSnapshot.mock.calls.length;
    await act(async () => {
      api.emitBoardChanged(makeBoardChangeEvent({ kind: 'links_changed', teamId: 'team-1', emittedAt: 3200 }));
    });
    await waitFor(() => expect(api.getBoardSnapshot.mock.calls.length).toBeGreaterThan(callsBeforeBg2));
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('peer-link-save-preview')).toBeNull());
    expect(api.setTeamLinks).toHaveBeenCalledTimes(0);
    expect(screen.getByTestId('peer-link-chip-disconnect-session-w4')).toBeTruthy();
    expect(screen.getByTestId('peer-link-chip-disconnect-session-w2')).toBeTruthy();

    fireEvent.click(screen.getByTestId('peer-link-conflict-override'));
    await waitFor(() => expect(screen.getByTestId('peer-link-save-preview')).toBeTruthy());
    api.setTeamLinks.mockRejectedValueOnce(new Error('network_fail'));
    api.setServerState({
      links: [
        makeLink('session-w1', 'session-w2', { status: 'active', decisionSource: 'lead', linkEpoch: 3 }),
        makeLink('session-w3', 'session-w4', { status: 'disconnected', decisionSource: 'lead', linkEpoch: 4 }),
        makeLink('session-w2', 'session-w3', { status: 'active', decisionSource: 'lead', linkEpoch: 1 }),
      ],
    });
    fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.confirmSave' }));
    await waitFor(() => expect(screen.getByTestId('peer-link-error-banner')).toBeTruthy());
    expect(screen.getByTestId('peer-link-conflict-banner')).toBeTruthy();
    expect(screen.queryByTestId('peer-link-chip-disconnect-session-w4')).toBeNull();

    fireEvent.click(screen.getByTestId('peer-link-undo'));
    await waitFor(() => expect(screen.queryByTestId('peer-link-draft-summary')).toBeNull());
  });

  it('captures override conflicts at gesture start across mouse, touch, Space/Enter, true same-count pair swap, assistive click, and clears aborted gestures without leak', async () => {
    const fourMembers = buildDefaultMembers([makeMember('w4', 'Docs', { projectLabel: 'docs' })]);
    const api = installPeerCollabApi({
      links: [
        makeLink('session-w1', 'session-w2', { status: 'active', decisionSource: 'lead', linkEpoch: 1 }),
        makeLink('session-w3', 'session-w4', { status: 'active', decisionSource: 'lead', linkEpoch: 1 }),
      ],
    });
    renderOrchestrator({ members: fourMembers });
    await waitFor(() => expect(screen.getByTestId('peer-link-chip-disconnect-session-w2')).toBeTruthy());

    fireEvent.click(screen.getByTestId('peer-link-chip-disconnect-session-w2'));
    fireEvent.click(await screen.findByText('orca.peerLink.confirmDisconnect'));
    fireEvent.click(screen.getByTestId('peer-link-member-w3'));
    fireEvent.click(await screen.findByTestId('peer-link-chip-disconnect-session-w4'));
    fireEvent.click(await screen.findByText('orca.peerLink.confirmDisconnect'));

    api.setServerState({
      links: [
        makeLink('session-w1', 'session-w2', { status: 'active', decisionSource: 'lead', linkEpoch: 2 }),
        makeLink('session-w3', 'session-w4', { status: 'active', decisionSource: 'lead', linkEpoch: 1 }),
      ],
    });
    fireEvent.click(screen.getByTestId('peer-link-save'));
    await waitFor(() => expect(screen.getByTestId('peer-link-conflict-banner')).toBeTruthy());
    expect(screen.getByTestId('peer-link-conflict-banner').textContent).toContain('count=1');

    const overrideBtn = screen.getByTestId('peer-link-conflict-override');
    fireEvent.pointerDown(overrideBtn, { pointerType: 'mouse' });
    api.setServerState({
      links: [
        makeLink('session-w1', 'session-w2', { status: 'active', decisionSource: 'lead', linkEpoch: 1 }),
        makeLink('session-w3', 'session-w4', { status: 'active', decisionSource: 'lead', linkEpoch: 2 }),
      ],
    });
    await act(async () => {
      api.emitBoardChanged(makeBoardChangeEvent({ kind: 'links_changed', teamId: 'team-1', emittedAt: 4100 }));
    });
    await waitFor(() => expect(screen.getByTestId('peer-link-conflict-banner').textContent).toContain('QA'));
    expect(screen.getByTestId('peer-link-conflict-banner').textContent).toContain('count=1');

    fireEvent.click(overrideBtn);
    await waitFor(() => expect(screen.getByTestId('peer-link-conflict-reverify-notice')).toBeTruthy());
    expect(screen.queryByTestId('peer-link-save-preview')).toBeNull();
    expect(api.setTeamLinks).toHaveBeenCalledTimes(0);

    fireEvent.keyDown(overrideBtn, { key: ' ', repeat: false });
    api.setServerState({
      links: [
        makeLink('session-w1', 'session-w2', { status: 'active', decisionSource: 'lead', linkEpoch: 1 }),
        makeLink('session-w3', 'session-w4', { status: 'active', decisionSource: 'lead', linkEpoch: 3 }),
      ],
    });
    const callsBeforeSpace = api.getBoardSnapshot.mock.calls.length;
    await act(async () => {
      api.emitBoardChanged(makeBoardChangeEvent({ kind: 'links_changed', teamId: 'team-1', emittedAt: 4200 }));
    });
    await waitFor(() => expect(api.getBoardSnapshot.mock.calls.length).toBeGreaterThan(callsBeforeSpace));
    fireEvent.keyDown(overrideBtn, { key: ' ', repeat: true });
    fireEvent.click(overrideBtn);
    await waitFor(() => expect(screen.getByTestId('peer-link-conflict-reverify-notice')).toBeTruthy());
    expect(screen.queryByTestId('peer-link-save-preview')).toBeNull();
    expect(api.setTeamLinks).toHaveBeenCalledTimes(0);

    fireEvent.pointerDown(overrideBtn, { pointerType: 'touch' });
    fireEvent.pointerUp(document.body);
    api.setServerState({
      links: [
        makeLink('session-w1', 'session-w2', { status: 'active', decisionSource: 'lead', linkEpoch: 1 }),
        makeLink('session-w3', 'session-w4', { status: 'active', decisionSource: 'lead', linkEpoch: 4 }),
      ],
    });
    const callsBeforeTouchLeak = api.getBoardSnapshot.mock.calls.length;
    await act(async () => {
      api.emitBoardChanged(makeBoardChangeEvent({ kind: 'links_changed', teamId: 'team-1', emittedAt: 4300 }));
    });
    await waitFor(() => expect(api.getBoardSnapshot.mock.calls.length).toBeGreaterThan(callsBeforeTouchLeak));

    fireEvent.click(overrideBtn);
    await waitFor(() => expect(screen.getByTestId('peer-link-save-preview')).toBeTruthy());
    expect(api.setTeamLinks).toHaveBeenCalledTimes(0);

    fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.cancelEdit' }));
    await waitFor(() => expect(screen.queryByTestId('peer-link-save-preview')).toBeNull());

    const btnAfterCancel = screen.getByTestId('peer-link-conflict-override');
    fireEvent.keyDown(btnAfterCancel, { key: 'Enter', repeat: false });
    fireEvent.blur(btnAfterCancel);
    api.setServerState({
      links: [
        makeLink('session-w1', 'session-w2', { status: 'active', decisionSource: 'lead', linkEpoch: 1 }),
        makeLink('session-w3', 'session-w4', { status: 'active', decisionSource: 'lead', linkEpoch: 5 }),
      ],
    });
    const callsBeforeBlurLeak = api.getBoardSnapshot.mock.calls.length;
    await act(async () => {
      api.emitBoardChanged(makeBoardChangeEvent({ kind: 'links_changed', teamId: 'team-1', emittedAt: 4400 }));
    });
    await waitFor(() => expect(api.getBoardSnapshot.mock.calls.length).toBeGreaterThan(callsBeforeBlurLeak));
    fireEvent.click(btnAfterCancel);
    await waitFor(() => expect(screen.getByTestId('peer-link-save-preview')).toBeTruthy());
    expect(api.setTeamLinks).toHaveBeenCalledTimes(0);
  });

  it('prevents pre-open background refresh from clobbering exact disconnect preview while still closing when Lead disconnects same pair and uses numeric Spinner SVG size', async () => {
    const ab = makeLink('session-w1', 'session-w2', { status: 'active', decisionSource: 'lead', linkEpoch: 1 });
    const api = installPeerCollabApi({ links: [ab] });
    let releaseInit: (() => void) | null = null;
    let releasePreOpenBg: (() => void) | null = null;
    let releasePreOpenCut: (() => void) | null = null;
    let callCount = 0;

    const makeSnap = (
      afterSeq: number,
      links: ReturnType<typeof makeLink>[],
      disconnectPreviewByPair: Record<string, OrcaBoardPairDisconnectPreview>,
    ) => ({
      ok: true as const,
      links,
      messages: [],
      hasMore: false,
      nextCursor: null,
      cursor: {
        teamId: 'team-1',
        callerSessionId: 'lead-1',
        callerRole: 'lead' as const,
        accountScopeId: 'acct-1',
        hostInstanceId: 'host-1',
        dbInstanceId: 'db-1',
        syncEpoch: 1,
        teamCreatedAt: 1000,
        boardEpoch: 1,
        afterSeq,
      },
      disconnectPreviewByPair,
    });

    api.getBoardSnapshot.mockImplementation(async (params: Record<string, unknown>) => {
      callCount += 1;
      const requested = Array.isArray(params.disconnectPreviewPairs) ? params.disconnectPreviewPairs : [];
      if (callCount === 1) {
        await new Promise<void>((resolve) => {
          releaseInit = resolve;
        });
        return makeSnap(1, [ab], {});
      }
      if (callCount === 2 && requested.length === 0) {
        await new Promise<void>((resolve) => {
          releasePreOpenBg = resolve;
        });
        return makeSnap(2, [ab], {});
      }
      if (requested.length > 0) {
        return makeSnap(2, [ab], {
          'session-w1::session-w2': {
            pairKey: 'session-w1::session-w2',
            memberASessionId: 'session-w1',
            memberBSessionId: 'session-w2',
            voidableMessageIds: ['m-ab-v1'],
            uncertainMessageIds: [],
            inFlightMessageIds: [],
          },
        });
      }
      await new Promise<void>((resolve) => {
        releasePreOpenCut = resolve;
      });
      return makeSnap(
        3,
        [makeLink('session-w1', 'session-w2', { status: 'disconnected', decisionSource: 'lead', linkEpoch: 2 })],
        {},
      );
    });

    renderOrchestrator();
    await waitFor(() => expect(releaseInit).toBeTypeOf('function'));
    const loadingSvg = screen.getByTestId('peer-link-viewport').querySelector('svg');
    expect(loadingSvg?.getAttribute('width')).toBe('18');
    expect(loadingSvg?.getAttribute('height')).toBe('18');

    releaseInit!();
    await waitFor(() => expect(screen.getByTestId('peer-link-chip-disconnect-session-w2')).toBeTruthy());

    await act(async () => {
      api.emitBoardChanged(makeBoardChangeEvent({ kind: 'links_changed', teamId: 'team-1', emittedAt: 5100 }));
    });
    await waitFor(() => expect(releasePreOpenBg).toBeTypeOf('function'));

    fireEvent.click(screen.getByTestId('peer-link-chip-disconnect-session-w2'));
    await waitFor(() => expect(screen.getByText(/disconnectPendingImpact.*count=1/)).toBeTruthy());

    releasePreOpenBg!();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText(/disconnectPendingImpact.*count=1/)).toBeTruthy();

    fireEvent.click(screen.getByText('orca.peerLink.keepConnected'));
    await waitFor(() => expect(screen.queryByText(/disconnectPendingImpact/)).toBeNull());

    await act(async () => {
      api.emitBoardChanged(makeBoardChangeEvent({ kind: 'links_changed', teamId: 'team-1', emittedAt: 5200 }));
    });
    await waitFor(() => expect(releasePreOpenCut).toBeTypeOf('function'));

    fireEvent.click(screen.getByTestId('peer-link-chip-disconnect-session-w2'));
    await waitFor(() => expect(screen.getByText(/disconnectPendingImpact.*count=1/)).toBeTruthy());

    releasePreOpenCut!();
    await waitFor(() => expect(screen.queryByText(/disconnectPendingImpact/)).toBeNull());
    expect(screen.queryByTestId('peer-link-chip-disconnect-session-w2')).toBeNull();
  });

  it('M4: server disconnectPreviewByPair preserves page-2+ pending and uncertain counts across unrelated page-1 message_changed', async () => {
    const ab = makeLink('session-w1', 'session-w2');
    const api = installPeerCollabApi({
      links: [ab],
      disconnectPreviewByPair: {
        'session-w1::session-w2': {
          pairKey: 'session-w1::session-w2',
          memberASessionId: 'session-w1',
          memberBSessionId: 'session-w2',
          voidableMessageIds: ['m-old-page-7'],
          uncertainMessageIds: ['m-held-unconfirmed'],
          inFlightMessageIds: [],
        },
      },
    });
    renderOrchestrator();
    await waitFor(() => expect(screen.getByTestId('peer-link-chip-disconnect-session-w2')).toBeTruthy());

    fireEvent.click(screen.getByTestId('peer-link-chip-disconnect-session-w2'));
    await waitFor(() => expect(screen.getByText(/disconnectPendingImpact\[count=1\]/)).toBeTruthy());
    expect(screen.getByText(/disconnectUncertainInfo\[count=1\]/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.confirmDisconnect' }));

    fireEvent.click(screen.getByTestId('peer-link-save'));
    await waitFor(() => expect(screen.getByTestId('peer-link-disconnect-impact-warning')).toBeTruthy());
    expect(screen.getByTestId('peer-link-disconnect-impact-warning').textContent).toContain('saveImpactItem');
    expect(screen.getByTestId('peer-link-disconnect-impact-warning').textContent).toContain('saveImpactUncertainItem');

    await act(async () => {
      api.emitBoardChanged(makeBoardChangeEvent({ kind: 'message_changed', teamId: 'team-1', emittedAt: 3100 }));
    });
    await waitFor(() => expect(api.getBoardSnapshot).toHaveBeenCalledTimes(4));
    expect(screen.getByTestId('peer-link-save-preview')).toBeTruthy();
    expect(screen.queryByTestId('peer-link-error-banner')).toBeNull();

    api.setServerState({
      disconnectPreviewByPair: {
        'session-w1::session-w2': {
          pairKey: 'session-w1::session-w2',
          memberASessionId: 'session-w1',
          memberBSessionId: 'session-w2',
          voidableMessageIds: ['m-old-page-7', 'm-new-ab'],
          uncertainMessageIds: ['m-held-unconfirmed'],
          inFlightMessageIds: [],
        },
      },
    });
    await act(async () => {
      api.emitBoardChanged(makeBoardChangeEvent({ kind: 'message_changed', teamId: 'team-1', emittedAt: 3200 }));
    });
    await waitFor(() => expect(screen.queryByTestId('peer-link-save-preview')).toBeNull());
    expect(screen.getByTestId('peer-link-error-banner').textContent).toContain('orca.peerLink.errors.confirmImpactChanged');
  });

  it('B5: disable cleans up undo, open modals, and pre-disable snapshots; stale account ownerStamp is ignored', async () => {
    dataOwnerTesting.reset();
    setDataOwnerGeneration('acct-a', 1);
    let resolvePreDisable!: (value: OrcaBoardSnapshotResponse) => void;
    const preDisableSnap = new Promise<OrcaBoardSnapshotResponse>((r) => { resolvePreDisable = r; });
    const ab = makeLink('session-w1', 'session-w2');
    const api = installPeerCollabApi({ links: [ab] });
    api.getBoardSnapshot
      .mockResolvedValueOnce({
        ok: true,
        cursor: {
          accountScopeId: 'acct-a',
          hostInstanceId: 'host-1',
          dbInstanceId: 'db-1',
          syncEpoch: 1,
          teamId: 'team-1',
          teamCreatedAt: 1000,
          callerSessionId: 'lead-1',
          callerRole: 'lead',
          channelKind: 'peer',
          boardEpoch: 1,
          afterSeq: 1,
        },
        teamStatus: 'active',
        messages: [],
        links: [ab],
        requestedBeforeCursor: null,
        nextBeforeCursor: null,
        hasMore: false,
        totalAuthorizedCount: 0,
        liveQueue: makeLiveQueueOverlay(),
        disconnectPreviewByPair: buildMockDisconnectPreviewByPair([ab], makeLiveQueueOverlay(), []),
      })
      .mockReturnValueOnce(preDisableSnap);

    renderOrchestrator();
    await waitFor(() => expect(screen.getByTestId('peer-link-chip-disconnect-session-w2')).toBeTruthy());
    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    fireEvent.click(screen.getByTestId('peer-link-member-w3'));

    await act(async () => {
      api.emitBoardChanged({ kind: 'links_changed', teamId: 'team-1', hostInstanceId: 'host-1', syncEpoch: 1, emittedAt: 1900 });
    });
    fireEvent.click(screen.getByTestId('peer-link-chip-disconnect-session-w2'));
    await waitFor(() => expect(screen.getByText('orca.peerLink.disconnectDialogTitle')).toBeTruthy());

    await act(async () => {
      api.emitBoardChanged({ kind: 'disabled', teamId: null, hostInstanceId: 'host-1', syncEpoch: 2, emittedAt: 2000 });
    });

    expect((screen.getByTestId('peer-link-undo') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText('orca.peerLink.disconnectDialogTitle')).toBeNull();

    await act(async () => {
      resolvePreDisable({
        ok: true,
        cursor: {
          accountScopeId: 'acct-a',
          hostInstanceId: 'host-1',
          dbInstanceId: 'db-1',
          syncEpoch: 1,
          teamId: 'team-1',
          teamCreatedAt: 1000,
          callerSessionId: 'lead-1',
          callerRole: 'lead',
          channelKind: 'peer',
          boardEpoch: 1,
          afterSeq: 2,
        },
        teamStatus: 'active',
        messages: [],
        links: [ab, makeLink('session-w1', 'session-w3', { decisionSource: 'lead', linkEpoch: 2 })],
        requestedBeforeCursor: null,
        nextBeforeCursor: null,
        hasMore: false,
        totalAuthorizedCount: 0,
        liveQueue: makeLiveQueueOverlay(),
      });
    });
    expect(screen.queryByTestId('peer-link-conflict-banner')).toBeNull();

    cleanup();
    vi.clearAllMocks();
    dataOwnerTesting.reset();
    setDataOwnerGeneration('acct-b', 2);
    const apiB = installPeerCollabApi({ links: [ab] });
    renderOrchestrator();
    await waitFor(() => expect(screen.getByTestId('peer-link-chip-disconnect-session-w2')).toBeTruthy());

    await act(async () => {
      apiB.emitBoardChanged(
        { kind: 'disabled', teamId: null, hostInstanceId: 'host-1', syncEpoch: 2, emittedAt: 3000 },
        { dataOwnerId: 'acct-a', ownerGeneration: 1 },
      );
    });
    expect(screen.queryByTestId('peer-link-error-banner')).toBeNull();
    expect(screen.getByTestId('peer-link-port-w1')).toBeTruthy();
  });

  it('E2, E5, E6, E8: slow press keeps armed, dirty reload asks confirmation, failed Save & Leave does not leak, and archived draft pairs can be pruned cleanly', async () => {
    const onReturnToTeam = vi.fn();
    const api = installPeerCollabApi({ links: [] });
    const members = buildDefaultMembers([makeMember('w4', 'Docs', { projectLabel: 'docs-site' })]);
    const view = renderOrchestrator({ members, onReturnToTeam });
    await waitFor(() => expect(api.getBoardSnapshot).toHaveBeenCalledTimes(1));

    const port = screen.getByTestId('peer-link-port-w1');
    fireEvent.pointerDown(port, { button: 0, clientX: 100, clientY: 100 });
    fireEvent.pointerUp(window, { clientX: 100, clientY: 100 });
    fireEvent.click(port);
    expect(screen.getByTestId('orca-peer-link-orchestrator').getAttribute('data-wiring')).toBe('true');

    fireEvent.click(screen.getByTestId('peer-link-member-w2'));
    expect(screen.getByTestId('peer-link-draft-summary')).toBeTruthy();

    api.getBoardSnapshot.mockRejectedValueOnce(new Error('transient fetch error'));
    fireEvent.click(screen.getByTestId('peer-link-back-button'));
    await waitFor(() => expect(screen.getByText('orca.peerLink.unsavedTitle')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.saveAndLeave' }));
    await waitFor(() => expect(screen.getByTestId('peer-link-error-banner')).toBeTruthy());
    expect(onReturnToTeam).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('peer-link-retry-load'));
    await waitFor(() => expect(screen.getByText('orca.peerLink.reloadConfirmTitle')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.continueEditing' }));
    expect(screen.getByTestId('peer-link-draft-summary')).toBeTruthy();

    fireEvent.click(screen.getByTestId('peer-link-dismiss-error'));
    expect(screen.queryByTestId('peer-link-error-banner')).toBeNull();

    fireEvent.click(screen.getByTestId('peer-link-member-w3'));
    fireEvent.click(screen.getByTestId('peer-link-port-w3'));
    fireEvent.click(screen.getByTestId('peer-link-member-w4'));

    const remainingMembers = members.filter((m) => m.workerId !== 'w2');
    view.rerender(
      <Tooltip.Provider>
        <OrcaPeerLinkOrchestrator
          teamId="team-1"
          leadSessionId="lead-1"
          leadName="Lead"
          leadModelLabel="GPT-5.5"
          leadDeviceName="Local Mac"
          members={remainingMembers}
          localDeviceName="Local Mac"
          localPlatform="darwin"
          onReturnToTeam={onReturnToTeam}
          onCloseDialog={vi.fn()}
        />
      </Tooltip.Provider>,
    );

    expect(screen.getByTestId('peer-link-prune-invalid')).toBeTruthy();
    fireEvent.click(screen.getByTestId('peer-link-prune-invalid'));
    expect(screen.queryByTestId('peer-link-prune-invalid')).toBeNull();

    fireEvent.click(screen.getByTestId('peer-link-save'));
    await waitFor(() => expect(screen.getByTestId('peer-link-save-preview')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.confirmSave' }));
    await waitFor(() => expect(api.setTeamLinks).toHaveBeenCalledTimes(1));
    expect(api.setTeamLinks).toHaveBeenCalledWith({
      teamId: 'team-1',
      actor: 'user',
      changes: [
        {
          memberASessionId: 'session-w3',
          memberBSessionId: 'session-w4',
          action: 'connect',
          expectedLink: { status: 'none', linkEpoch: 0, decisionSource: null },
        },
      ],
    });
    expect(onReturnToTeam).not.toHaveBeenCalled();
  });

  it('blocks remote-device members from wiring and shows clear disambiguators for 14-member duplicate-name teams', async () => {
    const devices: WorkerTeamDevice[] = [
      { deviceId: 'dev-remote-1', name: 'Linux Build Box', platform: 'linux', online: true, supported: true },
    ];
    const largeRoster: WorkerTeamExistingMember[] = [
      makeMember('w1', 'Coder', { projectLabel: 'desktop' }),
      makeMember('w2', 'Coder', { projectLabel: 'mobile' }),
      makeMember('w3', 'Coder', { projectPath: '/workspace/tools/scripts' }),
      makeMember('w4', 'Coder', {}),
      ...Array.from({ length: 8 }, (_, idx) => makeMember(`w${idx + 5}`, `Member ${idx + 5}`, { projectLabel: `svc-${idx + 1}` })),
      makeMember('w13', 'RemoteRunner', { executionDeviceId: 'dev-remote-1', isRemoteExecution: true }),
      makeMember('w14', 'RemoteQA', { executionDeviceId: 'dev-remote-1', isRemoteExecution: true }),
    ];
    const members = buildPeerLinkMembers({
      existingMembers: largeRoster,
      existingNames: new Map(),
      devices,
      localDeviceName: 'Local Mac',
      localPlatform: 'darwin',
      unknownDeviceName: 'Remote',
    });

    installPeerCollabApi();
    renderOrchestrator({ members });

    await waitFor(() => {
      expect(screen.getByTestId('peer-link-remote-device-dev-remote-1')).toBeTruthy();
    });
    expect(screen.queryByTestId('peer-link-port-w13')).toBeNull();
    expect(screen.getByTestId('peer-link-member-w1').textContent).toContain('desktop');
    expect(screen.getByTestId('peer-link-member-w2').textContent).toContain('mobile');
    expect(screen.getByTestId('peer-link-member-w3').textContent).toContain('tools/scripts');

    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    fireEvent.click(screen.getByTestId('peer-link-member-w13'));
    expect(toast.error).toHaveBeenCalledWith('orca.peerLink.remoteUnconnectableToast');
    expect(screen.queryByTestId('peer-link-draft-summary')).toBeNull();
  });
});

describe('WorkerTeamView peer orchestration gate (6.01)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDeviceDirectoryState.devices = [];
    mockDeviceDirectoryState.authDeviceId = null;
  });

  afterEach(() => {
    cleanup();
  });

  function renderTeamView(overrides: Partial<React.ComponentProps<typeof WorkerTeamView>> = {}) {
    const emptyDraft: WorkerTeamDraft = { members: [], pinnedDevices: [], customRoles: [] };
    const noopEditor = () => <div data-testid="mock-worker-editor" />;
    return render(
      <Tooltip.Provider>
        <WorkerTeamView
          open
          onClose={vi.fn()}
          lead={{
            name: 'Lead',
            modelLabel: 'GPT-5.5',
            computer: { name: 'Local Mac', isCurrent: true, platform: 'darwin' },
          }}
          draft={emptyDraft}
          existingTeamId="team-1"
          existingLeadSessionId="lead-1"
          existingMembers={[
            makeMember('w1', 'Frontend'),
            makeMember('w2', 'Backend'),
          ]}
          devices={[]}
          devicesReady
          roles={['engineer']}
          companions={[]}
          limits={{ activeCount: 2, softLimit: 5, hardLimit: 8 }}
          onDraftChange={vi.fn()}
          restoreMember={() => createWorkerDraft(false)}
          changeRole={(d, role) => ({ ...d, selectedRole: role })}
          validateMember={() => true}
          modelLabel={() => 'GPT-5.5'}
          Editor={noopEditor}
          onSubmit={vi.fn()}
          {...overrides}
        />
      </Tooltip.Provider>,
    );
  }

  it('hides peer orchestration button and never subscribes when env flag is unset or disabled', async () => {
    const api = installPeerCollabApi({
      settings: { envMode: 'unset', enabled: false, effectiveEnabled: false, isCustomized: false, defaults: { enabled: false } },
    });
    renderTeamView();

    await waitFor(() => {
      expect(api.getSettings).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByTestId('worker-team-peer-orchestration-button')).toBeNull();
    expect(screen.queryByTestId('worker-team-peer-orchestration-remote-hint')).toBeNull();
    expect(api.getBoardSnapshot).not.toHaveBeenCalled();
    expect(api.onBoardChanged).not.toHaveBeenCalled();
  });

  it('hides peer orchestration button when env flag is on but user setting is off', async () => {
    const api = installPeerCollabApi({
      settings: { envMode: 'on', enabled: false, effectiveEnabled: false, isCustomized: false, defaults: { enabled: false } },
    });
    renderTeamView();

    await waitFor(() => {
      expect(api.getSettings).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByTestId('worker-team-peer-orchestration-button')).toBeNull();
    expect(screen.queryByTestId('worker-team-peer-orchestration-remote-hint')).toBeNull();
    expect(api.getBoardSnapshot).not.toHaveBeenCalled();
    expect(api.onBoardChanged).not.toHaveBeenCalled();
  });

  it('shows a single header button when enabled, enters orchestrator, and returns cleanly', async () => {
    const api = installPeerCollabApi({
      settings: { envMode: 'on', enabled: true, effectiveEnabled: true, isCustomized: true, defaults: { enabled: false } },
    });
    renderTeamView();

    const button = await screen.findByTestId('worker-team-peer-orchestration-button');
    expect(screen.getAllByTestId('worker-team-peer-orchestration-button')).toHaveLength(1);
    expect(api.onBoardChanged).not.toHaveBeenCalled();

    fireEvent.click(button);
    await waitFor(() => {
      expect(screen.getByTestId('orca-peer-link-orchestrator')).toBeTruthy();
      expect(api.getBoardSnapshot).toHaveBeenCalledTimes(1);
      expect(api.onBoardChanged).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(screen.getByTestId('peer-link-back-button'));
    await waitFor(() => {
      expect(screen.queryByTestId('orca-peer-link-orchestrator')).toBeNull();
      expect(screen.getByTestId('worker-team-canvas')).toBeTruthy();
    });
  });

  it('handles explicit local host ID, remote Lead guidance without false team-ended error, device loading, and local-to-remote switching', async () => {
    const api = installPeerCollabApi({
      settings: { envMode: 'on', enabled: true, effectiveEnabled: true, isCustomized: true, defaults: { enabled: false } },
    });
    mockDeviceDirectoryState.authDeviceId = 'dev-self';
    mockDeviceDirectoryState.devices = [
      { deviceId: 'dev-self', name: 'Local Mac', isSelf: true, platform: 'darwin' },
      { deviceId: 'dev-office', name: 'Office Mac', isSelf: false, platform: 'darwin' },
    ];

    const view = renderTeamView({
      existingMemberHostId: 'dev-self',
      lead: {
        name: 'Lead',
        modelLabel: 'GPT-5.5',
        computer: { name: 'Local Mac', isCurrent: true, platform: 'darwin' },
      },
    });
    const localBtn = await screen.findByTestId('worker-team-peer-orchestration-button');
    expect(screen.queryByTestId('worker-team-peer-orchestration-remote-hint')).toBeNull();

    fireEvent.click(localBtn);
    await waitFor(() => expect(screen.getByTestId('orca-peer-link-orchestrator')).toBeTruthy());
    expect(api.getBoardSnapshot).toHaveBeenCalledTimes(1);

    const emptyDraft: WorkerTeamDraft = { members: [], pinnedDevices: [], customRoles: [] };
    const noopEditor = () => <div data-testid="mock-worker-editor" />;
    view.rerender(
      <Tooltip.Provider>
        <WorkerTeamView
          open
          onClose={vi.fn()}
          lead={{
            name: 'Remote Lead',
            modelLabel: 'GPT-5.5',
            computer: { name: 'Office Mac', isCurrent: false, platform: 'darwin' },
          }}
          draft={emptyDraft}
          existingTeamId="team-remote-1"
          existingLeadSessionId="lead-remote-1"
          existingMemberHostId="dev-office"
          existingMembers={[
            makeMember('w1', 'Frontend'),
            makeMember('w2', 'Backend'),
          ]}
          devices={[]}
          devicesReady
          roles={['engineer']}
          companions={[]}
          limits={{ activeCount: 2, softLimit: 5, hardLimit: 8 }}
          onDraftChange={vi.fn()}
          restoreMember={() => createWorkerDraft(false)}
          changeRole={(d, role) => ({ ...d, selectedRole: role })}
          validateMember={() => true}
          modelLabel={() => 'GPT-5.5'}
          Editor={noopEditor}
          onSubmit={vi.fn()}
        />
      </Tooltip.Provider>,
    );

    await waitFor(() => {
      expect(screen.queryByTestId('orca-peer-link-orchestrator')).toBeNull();
      expect(screen.queryByTestId('worker-team-peer-orchestration-button')).toBeNull();
      expect(screen.getByTestId('worker-team-peer-orchestration-remote-hint')).toBeTruthy();
      expect(screen.getByTestId('worker-team-canvas')).toBeTruthy();
    });
    expect(api.getBoardSnapshot).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('peer-link-error-banner')).toBeNull();

    cleanup();
    mockDeviceDirectoryState.authDeviceId = null;
    mockDeviceDirectoryState.devices = null;
    const loadingView = renderTeamView({
      existingMemberHostId: 'dev-self',
      devicesReady: false,
      lead: {
        name: 'Lead',
        modelLabel: 'GPT-5.5',
        computer: { name: 'Local Mac', isCurrent: false, platform: 'darwin' },
      },
    });
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled());
    expect(screen.queryByTestId('worker-team-peer-orchestration-button')).toBeNull();
    expect(screen.queryByTestId('worker-team-peer-orchestration-remote-hint')).toBeNull();

    mockDeviceDirectoryState.devices = [{ deviceId: 'dev-self', name: 'Local Mac', isSelf: true, platform: 'darwin' }];
    loadingView.rerender(
      <Tooltip.Provider>
        <WorkerTeamView
          open
          onClose={vi.fn()}
          lead={{
            name: 'Lead',
            modelLabel: 'GPT-5.5',
            computer: { name: 'Local Mac', isCurrent: true, platform: 'darwin' },
          }}
          draft={emptyDraft}
          existingTeamId="team-1"
          existingLeadSessionId="lead-1"
          existingMemberHostId="dev-self"
          existingMembers={[
            makeMember('w1', 'Frontend'),
            makeMember('w2', 'Backend'),
          ]}
          devices={[]}
          devicesReady
          roles={['engineer']}
          companions={[]}
          limits={{ activeCount: 2, softLimit: 5, hardLimit: 8 }}
          onDraftChange={vi.fn()}
          restoreMember={() => createWorkerDraft(false)}
          changeRole={(d, role) => ({ ...d, selectedRole: role })}
          validateMember={() => true}
          modelLabel={() => 'GPT-5.5'}
          Editor={noopEditor}
          onSubmit={vi.fn()}
        />
      </Tooltip.Provider>,
    );
    await waitFor(() => expect(screen.getByTestId('worker-team-peer-orchestration-button')).toBeTruthy());
  });

  it('v4 Item 1 & N4 & N6: scopes disconnectPreviewPairs, preserves unverified-write error across refresh, and handles FEATURE_DISABLED + trailing refresh after PRECONDITION_CONFLICT', async () => {
    const ab = makeLink('session-w1', 'session-w2');
    const bc = makeLink('session-w2', 'session-w3');
    const api = installPeerCollabApi({ links: [ab, bc] });
    const seenPreviewPairs: Array<unknown> = [];
    api.getBoardSnapshot.mockImplementation(async (params: Record<string, unknown>) => {
      seenPreviewPairs.push(params.disconnectPreviewPairs);
      const requested = Array.isArray(params.disconnectPreviewPairs) ? params.disconnectPreviewPairs : null;
      const previewByPair: Record<string, OrcaBoardPairDisconnectPreview> = {};
      if (requested === null || requested.some((p: { memberASessionId: string; memberBSessionId: string }) => peerPairKey(p.memberASessionId, p.memberBSessionId) === 'session-w1::session-w2')) {
        previewByPair['session-w1::session-w2'] = {
          pairKey: 'session-w1::session-w2',
          memberASessionId: 'session-w1',
          memberBSessionId: 'session-w2',
          voidableMessageIds: ['m-ab-1'],
          uncertainMessageIds: [],
          inFlightMessageIds: [],
        };
      }
      if (requested === null || requested.some((p: { memberASessionId: string; memberBSessionId: string }) => peerPairKey(p.memberASessionId, p.memberBSessionId) === 'session-w2::session-w3')) {
        previewByPair['session-w2::session-w3'] = {
          pairKey: 'session-w2::session-w3',
          memberASessionId: 'session-w2',
          memberBSessionId: 'session-w3',
          voidableMessageIds: [],
          uncertainMessageIds: [],
          inFlightMessageIds: [],
          unavailableReason: 'QUEUE_EVIDENCE_UNAVAILABLE',
        };
      }
      return {
        ok: true,
        cursor: {
          accountScopeId: 'acct-1',
          hostInstanceId: 'host-1',
          dbInstanceId: 'db-1',
          syncEpoch: 1,
          teamId: 'team-1',
          teamCreatedAt: 1000,
          callerSessionId: 'lead-1',
          callerRole: 'lead',
          channelKind: 'peer',
          boardEpoch: 1,
          latestSeq: 1,
        },
        links: [ab, bc],
        messages: [],
        hasMore: false,
        liveQueue: makeLiveQueueOverlay(),
        disconnectPreviewByPair: previewByPair,
      };
    });

    renderOrchestrator();
    await waitFor(() => expect(api.getBoardSnapshot).toHaveBeenCalledTimes(1));
    expect(seenPreviewPairs[0]).toEqual([]);

    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    fireEvent.click(screen.getByTestId('peer-link-member-w3'));
    fireEvent.click(screen.getByTestId('peer-link-save'));
    await waitFor(() => expect(screen.getByTestId('peer-link-save-preview')).toBeTruthy());
    expect(seenPreviewPairs[1]).toEqual([]);
    const dialogCancel = screen.getByRole('alertdialog').querySelector('button');
    expect(dialogCancel).toBeTruthy();
    fireEvent.click(screen.getAllByText('orca.peerLink.cancelEdit').find((el) => el.closest('[role="alertdialog"]'))!);
    fireEvent.click(screen.getByTestId('peer-link-undo'));

    fireEvent.click(screen.getByTestId('peer-link-chip-disconnect-session-w2'));
    await waitFor(() => {
      expect(seenPreviewPairs[seenPreviewPairs.length - 1]).toEqual([
        { memberASessionId: 'session-w1', memberBSessionId: 'session-w2' },
      ]);
    });
    fireEvent.click(await screen.findByText('orca.peerLink.confirmDisconnect'));

    fireEvent.click(screen.getByTestId('peer-link-member-w2'));
    fireEvent.click(screen.getByTestId('peer-link-chip-disconnect-session-w3'));
    fireEvent.click(await screen.findByText('orca.peerLink.confirmDisconnect'));
    fireEvent.click(screen.getByTestId('peer-link-save'));
    await waitFor(() => {
      expect(screen.getByTestId('peer-link-error-banner').textContent).toContain('orca.peerLink.errors.queueEvidenceUnavailable');
    });
    expect(api.setTeamLinks).toHaveBeenCalledTimes(0);

    cleanup();
    vi.clearAllMocks();
    const apiN4 = installPeerCollabApi({
      links: [],
      setTeamLinksImpl: async () => ({
        ok: true,
        links: [makeLink('session-w1', 'session-w2')],
        voidedMessageIds: [],
      }),
    });
    renderOrchestrator();
    await waitFor(() => expect(apiN4.getBoardSnapshot).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    fireEvent.click(screen.getByTestId('peer-link-member-w2'));
    fireEvent.click(screen.getByTestId('peer-link-save'));
    await waitFor(() => expect(screen.getByTestId('peer-link-save-preview')).toBeTruthy());
    fireEvent.click(screen.getByText('orca.peerLink.confirmSave'));

    await waitFor(() => {
      expect(apiN4.getBoardSnapshot).toHaveBeenCalledTimes(4);
    });
    expect(screen.getByTestId('peer-link-error-banner').textContent).toContain('orca.peerLink.errors.preconditionWriteUnverified');
    expect(toast.success).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('peer-link-save'));
    await waitFor(() => {
      expect(apiN4.getBoardSnapshot).toHaveBeenCalledTimes(5);
    });
    expect(apiN4.setTeamLinks).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('peer-link-error-banner').textContent).toContain('orca.peerLink.errors.preconditionWriteUnverified');

    cleanup();
    vi.clearAllMocks();
    const apiN6 = installPeerCollabApi({
      links: [],
      setTeamLinksImpl: async () => ({
        ok: false,
        errorCode: 'PRECONDITION_CONFLICT',
        message: 'changed',
      }),
    });
    renderOrchestrator();
    await waitFor(() => expect(apiN6.getBoardSnapshot).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    fireEvent.click(screen.getByTestId('peer-link-member-w2'));
    fireEvent.click(screen.getByTestId('peer-link-save'));
    await waitFor(() => expect(screen.getByTestId('peer-link-save-preview')).toBeTruthy());

    let callIndex = 0;
    const origSnap = apiN6.getBoardSnapshot.getMockImplementation()!;
    apiN6.getBoardSnapshot.mockImplementation(async (params: Record<string, unknown>) => {
      callIndex += 1;
      if (callIndex === 2) {
        return {
          ok: false as const,
          errorCode: 'FEATURE_DISABLED',
          message: 'disabled externally',
        };
      }
      return origSnap(params);
    });
    fireEvent.click(screen.getByText('orca.peerLink.confirmSave'));
    await waitFor(() => {
      expect(screen.getByTestId('peer-link-error-banner').textContent).toContain('orca.peerLink.errors.featureDisabled');
    });
    expect((screen.getByTestId('peer-link-save') as HTMLButtonElement).disabled).toBe(true);
  });

  it('v4 Item 2 & 3b: separates local SSH hint from remote Lead, preserves draft across resolving flicker, and restores focus after keyboard chip disconnect', async () => {
    const api = installPeerCollabApi({
      settings: {
        envMode: 'on',
        enabled: true,
        effectiveEnabled: true,
        isCustomized: true,
        defaults: { enabled: false },
      },
      links: [makeLink('session-w1', 'session-w2'), makeLink('session-w1', 'session-w3')],
    });

    const emptyDraft: WorkerTeamDraft = { members: [], pinnedDevices: [], customRoles: [] };
    const noopEditor = () => <div data-testid="mock-worker-editor" />;
    const makeTeamView = (overrides: Partial<React.ComponentProps<typeof WorkerTeamView>> = {}) => (
      <Tooltip.Provider>
        <WorkerTeamView
          open
          onClose={vi.fn()}
          lead={{
            name: 'Lead',
            modelLabel: 'GPT-5.5',
            computer: { name: 'My Mac', isCurrent: true, platform: 'darwin' },
          }}
          draft={emptyDraft}
          existingTeamId="team-1"
          existingLeadSessionId="lead-1"
          existingMembers={[
            makeMember('w1', 'Frontend'),
            makeMember('w2', 'Backend'),
            makeMember('w3', 'QA'),
          ]}
          devices={[]}
          devicesReady
          roles={['engineer']}
          companions={[]}
          limits={{ activeCount: 3, softLimit: 5, hardLimit: 8 }}
          onDraftChange={vi.fn()}
          restoreMember={() => createWorkerDraft(false)}
          changeRole={(d, role) => ({ ...d, selectedRole: role })}
          validateMember={() => true}
          modelLabel={() => 'GPT-5.5'}
          Editor={noopEditor}
          onSubmit={vi.fn()}
          {...overrides}
        />
      </Tooltip.Provider>
    );

    const sshView = render(
      makeTeamView({
        sshRemote: true,
        favoritesContext: {
          leadSessionId: 'lead-1',
          leadIsOnCurrentComputer: true,
          sshRemote: true,
          capabilities: null,
        },
      }),
    );
    await waitFor(() => expect(screen.getByTestId('worker-team-peer-orchestration-ssh-hint')).toBeTruthy());
    expect(screen.queryByTestId('worker-team-peer-orchestration-remote-hint')).toBeNull();
    expect(screen.queryByTestId('worker-team-peer-orchestration-button')).toBeNull();
    expect(screen.getByTestId('worker-team-peer-orchestration-ssh-hint').textContent).not.toContain('My Mac');
    expect(api.getBoardSnapshot).toHaveBeenCalledTimes(0);
    expect(screen.getByTestId('worker-team-canvas')).toBeTruthy();

    sshView.rerender(
      makeTeamView({
        existingMemberHostId: 'dev-office',
        sshRemote: true,
        lead: {
          name: 'Remote Lead',
          modelLabel: 'GPT-5.5',
          computer: { name: 'Office Mac', isCurrent: false, platform: 'darwin' },
        },
      }),
    );
    await waitFor(() => expect(screen.getByTestId('worker-team-peer-orchestration-remote-hint')).toBeTruthy());
    expect(screen.queryByTestId('worker-team-peer-orchestration-ssh-hint')).toBeNull();

    cleanup();
    mockDeviceDirectoryState.devices = [{ deviceId: 'dev-self', name: 'My Mac', isSelf: true, platform: 'darwin' }];
    mockDeviceDirectoryState.authDeviceId = null;
    const flickerView = render(makeTeamView({ existingMemberHostId: 'dev-self' }));
    fireEvent.click(await screen.findByTestId('worker-team-peer-orchestration-button'));
    await waitFor(() => expect(screen.getByTestId('peer-link-chip-disconnect-session-w2')).toBeTruthy());

    fireEvent.click(screen.getByTestId('peer-link-member-w2'));
    fireEvent.click(screen.getByTestId('peer-link-port-w2'));
    fireEvent.click(screen.getByTestId('peer-link-member-w3'));
    await waitFor(() => expect(screen.getByTestId('peer-link-draft-summary')).toBeTruthy());

    mockDeviceDirectoryState.devices = null;
    flickerView.rerender(
      makeTeamView({
        existingMemberHostId: 'dev-self',
        devicesReady: false,
        lead: {
          name: 'Lead',
          modelLabel: 'GPT-5.5',
          computer: { name: 'My Mac', isCurrent: false, platform: 'darwin' },
        },
      }),
    );
    expect(screen.getByTestId('orca-peer-link-orchestrator')).toBeTruthy();
    expect(screen.getByTestId('peer-link-draft-summary')).toBeTruthy();

    mockDeviceDirectoryState.devices = [{ deviceId: 'dev-self', name: 'My Mac', isSelf: true, platform: 'darwin' }];
    flickerView.rerender(makeTeamView({ existingMemberHostId: 'dev-self', devicesReady: true }));
    expect(screen.getByTestId('orca-peer-link-orchestrator')).toBeTruthy();
    expect(screen.getByTestId('peer-link-draft-summary')).toBeTruthy();

    fireEvent.click(screen.getByTestId('peer-link-member-w1'));
    const chipW2 = await screen.findByTestId('peer-link-chip-disconnect-session-w2');
    chipW2.focus();
    fireEvent.click(chipW2);
    fireEvent.click(await screen.findByText('orca.peerLink.keepConnected'));
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByTestId('peer-link-chip-disconnect-session-w2'));
    });

    fireEvent.click(screen.getByTestId('peer-link-chip-disconnect-session-w2'));
    fireEvent.click(await screen.findByText('orca.peerLink.confirmDisconnect'));
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByTestId('peer-link-chip-disconnect-session-w3'));
    });
  });

  it('retains active override press gesture across modifier keys and pointer-held blur, blocks mid-press draft/conflict swaps, and clears true cancellations', async () => {
    const members = buildDefaultMembers([makeMember('w4', 'Docs', { projectLabel: 'docs-site' })]);
    const setupTwoDraftCutsWithAbConflict = async () => {
      cleanup();
      vi.clearAllMocks();
      const api = installPeerCollabApi({
        links: [
          makeLink('session-w1', 'session-w2', { status: 'active', decisionSource: 'lead', linkEpoch: 1 }),
          makeLink('session-w3', 'session-w4', { status: 'active', decisionSource: 'lead', linkEpoch: 1 }),
        ],
      });
      renderOrchestrator({ members });
      await waitFor(() => expect(screen.getByTestId('peer-link-chip-disconnect-session-w2')).toBeTruthy());

      fireEvent.click(screen.getByTestId('peer-link-member-w3'));
      fireEvent.click(await screen.findByTestId('peer-link-chip-disconnect-session-w4'));
      fireEvent.click(await screen.findByText('orca.peerLink.confirmDisconnect'));

      fireEvent.click(screen.getByTestId('peer-link-member-w1'));
      fireEvent.click(await screen.findByTestId('peer-link-chip-disconnect-session-w2'));
      fireEvent.click(await screen.findByText('orca.peerLink.confirmDisconnect'));

      api.setServerState({
        links: [
          makeLink('session-w1', 'session-w2', { status: 'active', decisionSource: 'lead', linkEpoch: 3 }),
          makeLink('session-w3', 'session-w4', { status: 'active', decisionSource: 'lead', linkEpoch: 1 }),
        ],
      });
      const callsBeforeConflict = api.getBoardSnapshot.mock.calls.length;
      await act(async () => {
        api.emitBoardChanged(makeBoardChangeEvent({ kind: 'links_changed', teamId: 'team-1', emittedAt: 3100 }));
      });
      await waitFor(() => expect(api.getBoardSnapshot.mock.calls.length).toBeGreaterThan(callsBeforeConflict));
      await waitFor(() => expect(screen.getByTestId('peer-link-conflict-override')).toBeTruthy());
      return api;
    };

    const bumpCd = async (api: MockPeerCollabHarness, epoch: number, emittedAt: number) => {
      api.setServerState({
        links: [
          makeLink('session-w1', 'session-w2', { status: 'active', decisionSource: 'lead', linkEpoch: 3 }),
          makeLink('session-w3', 'session-w4', { status: 'active', decisionSource: 'lead', linkEpoch: epoch }),
        ],
      });
      const before = api.getBoardSnapshot.mock.calls.length;
      await act(async () => {
        api.emitBoardChanged(makeBoardChangeEvent({ kind: 'links_changed', teamId: 'team-1', emittedAt }));
      });
      await waitFor(() => expect(api.getBoardSnapshot.mock.calls.length).toBeGreaterThan(before));
    };

    {
      const api = await setupTwoDraftCutsWithAbConflict();
      const btn = screen.getByTestId('peer-link-conflict-override');
      fireEvent.pointerDown(btn, { pointerType: 'mouse', button: 0 });
      await bumpCd(api, 3, 3200);
      fireEvent.keyDown(btn, { key: 'Shift' });
      fireEvent.keyUp(btn, { key: 'Shift' });
      fireEvent.pointerUp(btn);
      fireEvent.click(btn);
      await waitFor(() => expect(screen.getByTestId('peer-link-conflict-reverify-notice')).toBeTruthy());
      expect(screen.queryByTestId('peer-link-save-preview')).toBeNull();
      expect(api.setTeamLinks).toHaveBeenCalledTimes(0);
    }

    {
      const api = await setupTwoDraftCutsWithAbConflict();
      const btn = screen.getByTestId('peer-link-conflict-override');
      fireEvent.pointerDown(btn, { pointerType: 'mouse', button: 0 });
      await bumpCd(api, 3, 3210);
      fireEvent.keyDown(btn, { key: ' ' });
      fireEvent.pointerUp(btn);
      fireEvent.click(btn);
      await waitFor(() => expect(screen.getByTestId('peer-link-conflict-reverify-notice')).toBeTruthy());
      expect(screen.queryByTestId('peer-link-save-preview')).toBeNull();
      expect(api.setTeamLinks).toHaveBeenCalledTimes(0);
    }

    {
      const api = await setupTwoDraftCutsWithAbConflict();
      const btn = screen.getByTestId('peer-link-conflict-override');
      fireEvent.pointerDown(btn, { pointerType: 'mouse', button: 0 });
      await bumpCd(api, 3, 3220);
      fireEvent.keyDown(btn, { key: 'Tab' });
      fireEvent.blur(btn);
      fireEvent.click(screen.getByTestId('peer-link-undo'));
      await waitFor(() => expect(screen.getByTestId('peer-link-draft-summary').textContent).toContain('orca.peerLink.pendingDisconnectCount[count=1]'));
      fireEvent.pointerUp(btn);
      fireEvent.click(btn);
      await waitFor(() => expect(screen.getByTestId('peer-link-conflict-reverify-notice')).toBeTruthy());
      expect(screen.queryByTestId('peer-link-save-preview')).toBeNull();
      expect(api.setTeamLinks).toHaveBeenCalledTimes(0);
    }

    {
      const api = await setupTwoDraftCutsWithAbConflict();
      const btn = screen.getByTestId('peer-link-conflict-override');
      fireEvent.pointerDown(btn, { pointerType: 'mouse', button: 0 });
      await bumpCd(api, 3, 3230);
      fireEvent.click(screen.getByTestId('peer-link-undo'));
      await waitFor(() => expect(screen.getByTestId('peer-link-draft-summary').textContent).toContain('orca.peerLink.pendingDisconnectCount[count=1]'));
      fireEvent.pointerUp(btn);
      fireEvent.click(btn);
      await waitFor(() => expect(screen.getByTestId('peer-link-conflict-reverify-notice')).toBeTruthy());
      expect(screen.queryByTestId('peer-link-save-preview')).toBeNull();
      expect(api.setTeamLinks).toHaveBeenCalledTimes(0);
    }

    {
      const api = await setupTwoDraftCutsWithAbConflict();
      const btn = screen.getByTestId('peer-link-conflict-override');
      fireEvent.keyDown(btn, { key: ' ', repeat: false });
      await bumpCd(api, 3, 3240);
      fireEvent.keyDown(btn, { key: 'Shift' });
      fireEvent.keyUp(btn, { key: 'Shift' });
      fireEvent.click(btn);
      await waitFor(() => expect(screen.getByTestId('peer-link-conflict-reverify-notice')).toBeTruthy());
      expect(screen.queryByTestId('peer-link-save-preview')).toBeNull();
      expect(api.setTeamLinks).toHaveBeenCalledTimes(0);
    }

    {
      const api = await setupTwoDraftCutsWithAbConflict();
      const btn = screen.getByTestId('peer-link-conflict-override');
      fireEvent.pointerDown(btn, { pointerType: 'mouse', button: 0 });
      fireEvent.keyDown(btn, { key: 'Shift' });
      fireEvent.keyDown(btn, { key: 'Tab' });
      fireEvent.blur(btn);
      fireEvent.pointerUp(btn);
      fireEvent.click(btn);
      await waitFor(() => expect(screen.getByTestId('peer-link-save-preview')).toBeTruthy());
      expect(api.setTeamLinks).toHaveBeenCalledTimes(0);
    }

    {
      const api = await setupTwoDraftCutsWithAbConflict();
      const btn = screen.getByTestId('peer-link-conflict-override');
      fireEvent.pointerDown(btn, { pointerType: 'mouse', button: 2 });
      fireEvent.pointerUp(btn);
      await bumpCd(api, 3, 3250);
      fireEvent.click(btn);
      await waitFor(() => expect(screen.getByTestId('peer-link-save-preview')).toBeTruthy());
      expect(api.setTeamLinks).toHaveBeenCalledTimes(0);

      fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.cancelEdit' }));
      await waitFor(() => expect(screen.queryByTestId('peer-link-save-preview')).toBeNull());

      const btnAfter = screen.getByTestId('peer-link-conflict-override');
      fireEvent.keyDown(btnAfter, { key: ' ', repeat: false });
      fireEvent.keyDown(btnAfter, { key: 'Tab' });
      fireEvent.blur(btnAfter);
      await bumpCd(api, 5, 3260);
      fireEvent.click(btnAfter);
      await waitFor(() => expect(screen.getByTestId('peer-link-save-preview')).toBeTruthy());
      expect(api.setTeamLinks).toHaveBeenCalledTimes(0);

      fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.cancelEdit' }));
      await waitFor(() => expect(screen.queryByTestId('peer-link-save-preview')).toBeNull());

      const btnAfterEsc = screen.getByTestId('peer-link-conflict-override');
      fireEvent.keyDown(btnAfterEsc, { key: ' ', repeat: false });
      await bumpCd(api, 7, 3270);
      fireEvent.keyDown(btnAfterEsc, { key: 'Escape' });
      fireEvent.click(btnAfterEsc);
      await waitFor(() => expect(screen.getByTestId('peer-link-conflict-reverify-notice')).toBeTruthy());
      expect(screen.queryByTestId('peer-link-save-preview')).toBeNull();
      expect(api.setTeamLinks).toHaveBeenCalledTimes(0);
    }
  });

  it('restores user override draft and conflicts on same-account same-team Host reopen while aborting confirmation and clearing draft across scope boundaries', async () => {
    const members = buildDefaultMembers([makeMember('w4', 'Docs', { projectLabel: 'docs-site' })]);
    const openOverrideConfirm = async (mode: 'same_state' | 'real_change') => {
      cleanup();
      vi.clearAllMocks();
      const api = installPeerCollabApi({
        links: [
          makeLink('session-w1', 'session-w2', { status: 'active', decisionSource: 'lead', linkEpoch: 1 }),
          makeLink('session-w3', 'session-w4', { status: 'active', decisionSource: 'lead', linkEpoch: 1 }),
        ],
      });
      const view = renderOrchestrator({ members });
      await waitFor(() => expect(screen.getByTestId('peer-link-chip-disconnect-session-w2')).toBeTruthy());

      fireEvent.click(screen.getByTestId('peer-link-chip-disconnect-session-w2'));
      fireEvent.click(await screen.findByText('orca.peerLink.confirmDisconnect'));

      api.setServerState({
        links: [
          makeLink('session-w1', 'session-w2', {
            status: mode === 'same_state' ? 'disconnected' : 'active',
            decisionSource: 'lead',
            linkEpoch: mode === 'same_state' ? 2 : 3,
          }),
          makeLink('session-w3', 'session-w4', { status: 'active', decisionSource: 'lead', linkEpoch: 1 }),
        ],
      });
      const beforeConflict = api.getBoardSnapshot.mock.calls.length;
      await act(async () => {
        api.emitBoardChanged(makeBoardChangeEvent({ kind: 'links_changed', teamId: 'team-1', emittedAt: 3100 }));
      });
      await waitFor(() => expect(api.getBoardSnapshot.mock.calls.length).toBeGreaterThan(beforeConflict));
      await waitFor(() => expect(screen.getByTestId('peer-link-conflict-override')).toBeTruthy());

      fireEvent.click(screen.getByTestId('peer-link-conflict-override'));
      await waitFor(() => expect(screen.getByTestId('peer-link-save-preview')).toBeTruthy());
      return { api, view };
    };

    for (const mode of ['same_state', 'real_change'] as const) {
      const { api } = await openOverrideConfirm(mode);
      api.setServerState({
        cursorOverrides: {
          hostInstanceId: 'host-reopened-2',
          dbInstanceId: 'db-reopened-2',
        },
        links: [
          makeLink('session-w1', 'session-w2', {
            status: mode === 'same_state' ? 'disconnected' : 'active',
            decisionSource: 'lead',
            linkEpoch: mode === 'same_state' ? 2 : 3,
          }),
          makeLink('session-w2', 'session-w3', { status: 'active', decisionSource: 'lead', linkEpoch: 1 }),
          makeLink('session-w3', 'session-w4', { status: 'active', decisionSource: 'lead', linkEpoch: 1 }),
        ],
      });
      const callsBeforeReopen = api.getBoardSnapshot.mock.calls.length;
      await act(async () => {
        api.emitBoardChanged(
          makeBoardChangeEvent({
            kind: 'links_changed',
            teamId: 'team-1',
            hostInstanceId: 'host-reopened-2',
            emittedAt: 3200,
          }),
        );
      });
      await waitFor(() => expect(api.getBoardSnapshot.mock.calls.length).toBeGreaterThan(callsBeforeReopen));
      await waitFor(() => expect(screen.queryByTestId('peer-link-save-preview')).toBeNull());
      expect(api.setTeamLinks).toHaveBeenCalledTimes(0);
      expect(screen.getByTestId('peer-link-error-banner').textContent).toContain('orca.peerLink.errors.confirmLinksChanged');
      expect(screen.getByTestId('peer-link-conflict-banner')).toBeTruthy();
      expect(screen.getByTestId('peer-link-draft-summary').textContent).toContain('orca.peerLink.pendingDisconnectCount[count=1]');

      fireEvent.click(screen.getByTestId('peer-link-save'));
      await waitFor(() => expect(screen.getByTestId('peer-link-conflict-banner')).toBeTruthy());
      expect(screen.queryByTestId('peer-link-save-preview')).toBeNull();
      expect(api.setTeamLinks).toHaveBeenCalledTimes(0);

      fireEvent.click(screen.getByTestId('peer-link-conflict-override'));
      await waitFor(() => expect(screen.getByTestId('peer-link-save-preview')).toBeTruthy());
      fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.confirmSave' }));
      await waitFor(() => expect(api.setTeamLinks).toHaveBeenCalledTimes(1));
    }

    {
      const { api } = await openOverrideConfirm('same_state');
      api.setServerState({
        cursorOverrides: {
          hostInstanceId: 'host-reopened-precheck',
          dbInstanceId: 'db-reopened-precheck',
        },
      });
      fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.confirmSave' }));
      await waitFor(() => expect(screen.queryByTestId('peer-link-save-preview')).toBeNull());
      expect(api.setTeamLinks).toHaveBeenCalledTimes(0);
      expect(screen.getByTestId('peer-link-error-banner').textContent).toContain('orca.peerLink.errors.confirmLinksChanged');
      expect(screen.getByTestId('peer-link-conflict-banner')).toBeTruthy();
      expect(screen.getByTestId('peer-link-draft-summary').textContent).toContain('orca.peerLink.pendingDisconnectCount[count=1]');
    }

    for (const boundary of [
      { label: 'team_recreated', cursorOverrides: { teamCreatedAt: 2000, hostInstanceId: 'host-2' } },
      { label: 'account_switched', cursorOverrides: { accountScopeId: 'acct-2', hostInstanceId: 'host-2' } },
      { label: 'uncertain_created_at', cursorOverrides: { teamCreatedAt: 0, hostInstanceId: 'host-2' } },
    ]) {
      const { api } = await openOverrideConfirm('real_change');
      api.setServerState({
        cursorOverrides: boundary.cursorOverrides,
        links: [
          makeLink('session-w1', 'session-w2', { status: 'active', decisionSource: 'lead', linkEpoch: 3 }),
          makeLink('session-w3', 'session-w4', { status: 'active', decisionSource: 'lead', linkEpoch: 1 }),
        ],
      });
      const before = api.getBoardSnapshot.mock.calls.length;
      await act(async () => {
        api.emitBoardChanged(
          makeBoardChangeEvent({
            kind: 'links_changed',
            teamId: 'team-1',
            hostInstanceId: 'host-2',
            emittedAt: 3300,
          }),
        );
      });
      await waitFor(() => expect(api.getBoardSnapshot.mock.calls.length).toBeGreaterThan(before));
      await waitFor(() => expect(screen.queryByTestId('peer-link-save-preview')).toBeNull());
      expect(api.setTeamLinks).toHaveBeenCalledTimes(0);
      expect(screen.getByTestId('peer-link-error-banner').textContent).toContain('orca.peerLink.errors.confirmLinksChanged');
      expect(screen.queryByTestId('peer-link-conflict-banner')).toBeNull();
      expect(screen.queryByTestId('peer-link-draft-summary')).toBeNull();
    }

    {
      const { api } = await openOverrideConfirm('real_change');
      await act(async () => {
        api.emitBoardChanged(makeBoardChangeEvent({ kind: 'disabled', teamId: null, emittedAt: 3400 }));
      });
      await waitFor(() => expect(screen.queryByTestId('peer-link-save-preview')).toBeNull());
      expect(api.setTeamLinks).toHaveBeenCalledTimes(0);
      expect(screen.getByTestId('peer-link-error-banner').textContent).toContain('orca.peerLink.errors.featureDisabled');
      expect(screen.queryByTestId('peer-link-conflict-banner')).toBeNull();
      expect(screen.queryByTestId('peer-link-draft-summary')).toBeNull();
    }

    {
      const { api, view } = await openOverrideConfirm('real_change');
      api.setServerState({
        cursorOverrides: { teamId: 'team-2', teamCreatedAt: 2500 },
        links: [makeLink('session-w3', 'session-w4', { status: 'active', decisionSource: 'lead', linkEpoch: 1 })],
      });
      view.rerender(
        <Tooltip.Provider>
          <OrcaPeerLinkOrchestrator
            teamId="team-2"
            leadSessionId="lead-1"
            leadName="Lead"
            leadModelLabel="GPT-5.5"
            leadDeviceName="Studio Mac"
            members={members}
            localDeviceName="Studio Mac"
            localPlatform="darwin"
            onReturnToTeam={vi.fn()}
            onCloseDialog={vi.fn()}
          />
        </Tooltip.Provider>,
      );
      await waitFor(() => expect(screen.queryByTestId('peer-link-save-preview')).toBeNull());
      expect(api.setTeamLinks).toHaveBeenCalledTimes(0);
      expect(screen.queryByTestId('peer-link-conflict-banner')).toBeNull();
      expect(screen.queryByTestId('peer-link-draft-summary')).toBeNull();
    }
  });

  it('distinguishes effective vs pending-add vs pending-remove across same-total member swap, dual-side switch, cancel/restore/undo, single return button, and focus return', async () => {
    const members = buildPeerLinkMembers({
      existingMembers: [
        makeMember('w1', 'Frontend', { projectPath: '/repo/web' }),
        makeMember('w2', 'Backend', { projectPath: '/repo/api' }),
        makeMember('w3', 'Designer', { projectPath: '/repo/design' }),
        makeMember('w4', 'QA', { projectPath: '/repo/qa' }),
      ],
      existingNames: new Map(),
      devices: [],
      localDeviceName: 'Studio Mac',
      localPlatform: 'darwin',
      unknownDeviceName: 'Remote',
    });
    const api = installPeerCollabApi({
      links: [
        makeLink('session-w1', 'session-w2'),
        makeLink('session-w1', 'session-w3'),
      ],
    });
    renderOrchestrator({ members });

    await waitFor(() => {
      expect(screen.getByTestId('peer-link-effective-count').textContent).toBe('orca.peerLink.connectedCount[count=2]');
    });
    expect(screen.getAllByText('orca.peerLink.backToTeam')).toHaveLength(1);
    expect(screen.queryByTestId('peer-link-cancel')).toBeNull();
    expect(screen.getByTestId('peer-link-member-w2').getAttribute('data-link-state')).toBe('saved');
    expect(screen.getByTestId('peer-link-member-w3').getAttribute('data-link-state')).toBe('saved');
    expect(screen.getByTestId('peer-link-member-w4').getAttribute('data-link-state')).toBeNull();

    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    fireEvent.click(screen.getByTestId('peer-link-member-w4'));
    expect(screen.getByTestId('peer-link-effective-count').textContent).toBe('orca.peerLink.connectedCount[count=2]');
    expect(screen.getByTestId('peer-link-member-w4').getAttribute('data-link-state')).toBe('pending-add');
    expect(screen.getByTestId('peer-link-card-badge-w4').textContent).toContain('orca.peerLink.cardPendingAddBadge');
    expect(screen.getByTestId('peer-link-chip-cancel-add-session-w4')).toBeTruthy();
    expect(screen.getByTestId('peer-link-cancel')).toBeTruthy();
    const afterAddSummary = screen.getByTestId('peer-link-draft-summary');
    expect(afterAddSummary.textContent).toBe('orca.peerLink.pendingAddCount[count=1]');
    expect(afterAddSummary.textContent).not.toContain('pendingDisconnectCount');
    expect(afterAddSummary.getAttribute('data-scope')).toBe('member');

    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    fireEvent.click(screen.getByTestId('peer-link-member-w4'));
    expect(toast.info).toHaveBeenCalledWith('orca.peerLink.alreadyPendingAddToast');
    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    fireEvent.click(screen.getByTestId('peer-link-member-w3'));
    expect(toast.info).toHaveBeenCalledWith('orca.peerLink.alreadyConnectedToast');

    const chipW2 = screen.getByTestId('peer-link-chip-disconnect-session-w2');
    chipW2.focus();
    fireEvent.click(chipW2);
    expect(await screen.findByText('orca.peerLink.disconnectDialogTitle')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.keepConnected' }));
    await waitFor(() => {
      expect(screen.queryByText('orca.peerLink.disconnectDialogTitle')).toBeNull();
    });
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByTestId('peer-link-chip-disconnect-session-w2'));
    });

    fireEvent.click(screen.getByTestId('peer-link-chip-disconnect-session-w2'));
    fireEvent.click(await screen.findByRole('button', { name: 'orca.peerLink.confirmDisconnect' }));
    expect(screen.getByTestId('peer-link-effective-count').textContent).toBe('orca.peerLink.connectedCount[count=2]');
    expect(screen.getByTestId('peer-link-member-w2').getAttribute('data-link-state')).toBe('pending-remove');
    expect(screen.getByTestId('peer-link-card-badge-w2').textContent).toContain('orca.peerLink.cardPendingRemoveBadge');
    expect(screen.getByTestId('peer-link-chip-restore-session-w2')).toBeTruthy();
    expect(screen.getByTestId('peer-link-member-w3').getAttribute('data-link-state')).toBe('saved');
    expect(screen.getByTestId('peer-link-member-w4').getAttribute('data-link-state')).toBe('pending-add');
    const swapSummary = screen.getByTestId('peer-link-draft-summary');
    expect(swapSummary.getAttribute('data-added')).toBe('1');
    expect(swapSummary.getAttribute('data-removed')).toBe('1');
    expect(swapSummary.getAttribute('data-scope')).toBe('member');
    expect(swapSummary.textContent).toContain('orca.peerLink.pendingAddCount[count=1]');
    expect(swapSummary.textContent).toContain('orca.peerLink.pendingDisconnectCount[count=1]');

    fireEvent.click(screen.getByTestId('peer-link-member-w2'));
    expect(screen.getByTestId('peer-link-effective-count').textContent).toBe('orca.peerLink.connectedCount[count=1]');
    expect(screen.getByTestId('peer-link-member-w1').getAttribute('data-link-state')).toBe('pending-remove');
    expect(screen.getByTestId('peer-link-draft-summary').getAttribute('data-scope')).toBe('team');
    expect(screen.getByTestId('peer-link-draft-summary').textContent).toContain('orca.peerLink.pendingChangesTeamScope');

    fireEvent.click(screen.getByTestId('peer-link-member-w4'));
    expect(screen.getByTestId('peer-link-effective-count').textContent).toBe('orca.peerLink.connectedCount[count=0]');
    expect(screen.getByTestId('peer-link-member-w1').getAttribute('data-link-state')).toBe('pending-add');
    expect(screen.getByTestId('peer-link-draft-summary').getAttribute('data-scope')).toBe('team');

    fireEvent.click(screen.getByTestId('peer-link-member-w1'));
    expect(screen.getByTestId('peer-link-effective-count').textContent).toBe('orca.peerLink.connectedCount[count=2]');
    expect(screen.getByTestId('peer-link-member-w2').getAttribute('data-link-state')).toBe('pending-remove');
    expect(screen.getByTestId('peer-link-member-w4').getAttribute('data-link-state')).toBe('pending-add');
    expect(api.setTeamLinks).toHaveBeenCalledTimes(0);

    fireEvent.click(screen.getByTestId('peer-link-undo'));
    expect(screen.getByTestId('peer-link-member-w2').getAttribute('data-link-state')).toBe('saved');
    expect(screen.getByTestId('peer-link-member-w4').getAttribute('data-link-state')).toBe('pending-add');
    expect(screen.getByTestId('peer-link-draft-summary').textContent).toBe('orca.peerLink.pendingAddCount[count=1]');

    fireEvent.click(screen.getByTestId('peer-link-chip-cancel-add-session-w4'));
    expect(screen.queryByTestId('peer-link-draft-summary')).toBeNull();
    expect(screen.queryByTestId('peer-link-cancel')).toBeNull();
    expect(screen.getByTestId('peer-link-member-w4').getAttribute('data-link-state')).toBeNull();
    expect(api.setTeamLinks).toHaveBeenCalledTimes(0);
  });

  it('labels same-state Lead-to-User ownership overrides distinctly in save dialog, omits redundant subtitle for normal saves, restores focus on cancel, and persists exact reopen state', async () => {
    const members = buildPeerLinkMembers({
      existingMembers: [
        makeMember('w1', 'Frontend', { projectPath: '/repo/web' }),
        makeMember('w2', 'Backend', { projectPath: '/repo/api' }),
        makeMember('w3', 'Designer', { projectPath: '/repo/design' }),
        makeMember('w4', 'QA', { projectPath: '/repo/qa' }),
      ],
      existingNames: new Map(),
      devices: [],
      localDeviceName: 'Studio Mac',
      localPlatform: 'darwin',
      unknownDeviceName: 'Remote',
    });

    {
      const api = installPeerCollabApi({ links: [] });
      renderOrchestrator({ members });
      await screen.findByTestId('peer-link-port-w1');

      fireEvent.click(screen.getByTestId('peer-link-port-w1'));
      fireEvent.click(screen.getByTestId('peer-link-member-w2'));
      api.setServerState({
        links: [makeLink('session-w1', 'session-w2', { status: 'active', decisionSource: 'lead', linkEpoch: 2 })],
      });
      await act(async () => {
        api.emitBoardChanged(makeBoardChangeEvent({ kind: 'links_changed', teamId: 'team-1', emittedAt: 3100 }));
      });
      const overrideBtn = await screen.findByTestId('peer-link-conflict-override');
      fireEvent.click(overrideBtn);
      const preview = await screen.findByTestId('peer-link-save-preview');
      const row = preview.querySelector('[data-save-kind="keep_connected_user_override"]');
      expect(row).toBeTruthy();
      expect(row?.textContent).toContain('orca.peerLink.actionKeepConnectedOverrideBadge');
      expect(row?.textContent).toContain('orca.peerLink.actionKeepConnectedOverrideNote');
      expect(row?.textContent).not.toContain('orca.peerLink.actionConnectBadge');
      expect(preview.textContent).toContain('orca.peerLink.saveDialogAssuranceWithPriority');
      expect(screen.queryByText('orca.peerLink.saveDialogSubtitle')).toBeNull();

      const cancelButtons = screen.getAllByRole('button', { name: 'orca.peerLink.cancelEdit' });
      fireEvent.click(cancelButtons[cancelButtons.length - 1]!);
      await waitFor(() => expect(screen.queryByTestId('peer-link-save-preview')).toBeNull());
      await waitFor(() => {
        expect(document.activeElement).toBe(screen.getByTestId('peer-link-conflict-override'));
      });
      expect(api.setTeamLinks).toHaveBeenCalledTimes(0);
      cleanup();
    }

    {
      const api = installPeerCollabApi({
        links: [makeLink('session-w1', 'session-w2', { status: 'active', decisionSource: 'user', linkEpoch: 1 })],
      });
      renderOrchestrator({ members });
      await screen.findByTestId('peer-link-chip-disconnect-session-w2');

      fireEvent.click(screen.getByTestId('peer-link-chip-disconnect-session-w2'));
      fireEvent.click(await screen.findByRole('button', { name: 'orca.peerLink.confirmDisconnect' }));
      api.setServerState({
        links: [makeLink('session-w1', 'session-w2', { status: 'disconnected', decisionSource: 'lead', linkEpoch: 2 })],
      });
      await act(async () => {
        api.emitBoardChanged(makeBoardChangeEvent({ kind: 'links_changed', teamId: 'team-1', emittedAt: 3200 }));
      });
      fireEvent.click(await screen.findByTestId('peer-link-conflict-override'));
      const preview = await screen.findByTestId('peer-link-save-preview');
      const row = preview.querySelector('[data-save-kind="keep_disconnected_user_override"]');
      expect(row).toBeTruthy();
      expect(row?.textContent).toContain('orca.peerLink.actionKeepDisconnectedOverrideBadge');
      expect(row?.textContent).toContain('orca.peerLink.actionKeepDisconnectedOverrideNote');
      expect(row?.textContent).not.toContain('orca.peerLink.actionDisconnectBadge');
      expect(screen.queryByTestId('peer-link-disconnect-impact-warning')).toBeNull();
      expect(preview.textContent).toContain('orca.peerLink.saveDialogAssuranceWithPriority');
      cleanup();
    }

    {
      const api = installPeerCollabApi({
        links: [
          makeLink('session-w1', 'session-w2'),
          makeLink('session-w1', 'session-w3'),
        ],
      });
      renderOrchestrator({ members });
      await screen.findByTestId('peer-link-chip-disconnect-session-w2');

      fireEvent.click(screen.getByTestId('peer-link-port-w1'));
      fireEvent.click(screen.getByTestId('peer-link-member-w4'));
      fireEvent.click(screen.getByTestId('peer-link-chip-disconnect-session-w2'));
      fireEvent.click(await screen.findByRole('button', { name: 'orca.peerLink.confirmDisconnect' }));

      const saveBtn = screen.getByTestId('peer-link-save');
      fireEvent.click(saveBtn);
      const preview = await screen.findByTestId('peer-link-save-preview');
      expect(screen.queryByText('orca.peerLink.saveDialogSubtitle')).toBeNull();
      expect(preview.querySelector('[data-save-kind="add"]')?.textContent).toContain('orca.peerLink.actionConnectBadge');
      expect(preview.querySelector('[data-save-kind="disconnect"]')?.textContent).toContain('orca.peerLink.actionDisconnectBadge');
      expect(preview.textContent).toContain('orca.peerLink.saveDialogAssurance');
      expect(preview.textContent).not.toContain('saveDialogAssuranceWithPriority');

      const cancelButtons = screen.getAllByRole('button', { name: 'orca.peerLink.cancelEdit' });
      fireEvent.click(cancelButtons[cancelButtons.length - 1]!);
      await waitFor(() => expect(screen.queryByTestId('peer-link-save-preview')).toBeNull());
      await waitFor(() => {
        expect(document.activeElement).toBe(screen.getByTestId('peer-link-save'));
      });
      expect(api.setTeamLinks).toHaveBeenCalledTimes(0);

      fireEvent.click(screen.getByTestId('peer-link-save'));
      await screen.findByTestId('peer-link-save-preview');
      fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.confirmSave' }));
      await waitFor(() => expect(api.setTeamLinks).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(screen.queryByTestId('peer-link-draft-summary')).toBeNull());

      cleanup();
      renderOrchestrator({ members });
      await waitFor(() => {
        expect(screen.getByTestId('peer-link-effective-count').textContent).toBe('orca.peerLink.connectedCount[count=2]');
      });
      expect(screen.getByTestId('peer-link-member-w2').getAttribute('data-link-state')).toBeNull();
      expect(screen.getByTestId('peer-link-member-w3').getAttribute('data-link-state')).toBe('saved');
      expect(screen.getByTestId('peer-link-member-w4').getAttribute('data-link-state')).toBe('saved');
    }
  });

  it('distinguishes checking, verified queued/consuming/uncertain, verified zero, and unavailable disconnect previews without misreporting unknown as zero or cancelled', async () => {
    const members = buildPeerLinkMembers({
      existingMembers: [
        makeMember('w1', 'Frontend', { projectPath: '/repo/web' }),
        makeMember('w2', 'Backend', { projectPath: '/repo/api' }),
        makeMember('w3', 'Designer', { projectPath: '/repo/design' }),
      ],
      existingNames: new Map(),
      devices: [],
      localDeviceName: 'Studio Mac',
      localPlatform: 'darwin',
      unknownDeviceName: 'Remote',
    });
    const api = installPeerCollabApi({
      links: [
        makeLink('session-w1', 'session-w2'),
        makeLink('session-w1', 'session-w3'),
      ],
      disconnectPreviewByPair: {
        'session-w1::session-w2': {
          pairKey: 'session-w1::session-w2',
          memberASessionId: 'session-w1',
          memberBSessionId: 'session-w2',
          voidableMessageIds: ['m-q1', 'm-q2'],
          uncertainMessageIds: ['m-unc1'],
          inFlightMessageIds: ['m-run1'],
        },
        'session-w1::session-w3': {
          pairKey: 'session-w1::session-w3',
          memberASessionId: 'session-w1',
          memberBSessionId: 'session-w3',
          voidableMessageIds: [],
          uncertainMessageIds: [],
          inFlightMessageIds: [],
        },
      },
    });
    renderOrchestrator({ members });
    await screen.findByTestId('peer-link-chip-disconnect-session-w2');

    let resolvePreview!: (res: OrcaBoardSnapshotResponse) => void;
    const origSnap = api.getBoardSnapshot.getMockImplementation()!;
    api.getBoardSnapshot.mockImplementationOnce(
      () => new Promise<OrcaBoardSnapshotResponse>((resolve) => { resolvePreview = resolve; }),
    );
    fireEvent.click(screen.getByTestId('peer-link-chip-disconnect-session-w2'));
    const loadingDesc = await screen.findByText(/orca\.peerLink\.disconnectImpactLoading/);
    expect(loadingDesc.textContent).not.toContain('disconnectNoImpactAssurance');

    const fullSnap = await origSnap({
      teamId: 'team-1',
      callerSessionId: 'lead-1',
      callerRole: 'lead',
      channelKind: 'peer',
      includeLinks: true,
      includeLiveQueue: true,
      includeDisconnectPreview: true,
    });
    await act(async () => {
      resolvePreview(fullSnap);
    });
    await waitFor(() => {
      const dialog = screen.getByRole('alertdialog');
      expect(dialog.textContent).toContain('orca.peerLink.disconnectPendingImpact[count=2]');
      expect(dialog.textContent).toContain('orca.peerLink.disconnectUncertainInfo[count=1]');
      expect(dialog.textContent).toContain('orca.peerLink.disconnectConsumingInfo[count=1]');
      expect(dialog.textContent).not.toContain('count=3');
    });
    fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.keepConnected' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

    fireEvent.click(screen.getByTestId('peer-link-chip-disconnect-session-w3'));
    await waitFor(() => {
      const dialog = screen.getByRole('alertdialog');
      expect(dialog.textContent).toContain('orca.peerLink.disconnectNoImpactAssurance');
      expect(dialog.textContent).not.toContain('disconnectPendingImpact');
      expect(dialog.textContent).not.toContain('disconnectImpactIncomplete');
    });
    fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.keepConnected' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

    api.getBoardSnapshot.mockResolvedValueOnce({
      ok: false,
      errorCode: 'QUEUE_EVIDENCE_UNAVAILABLE',
      message: 'unrestored',
    });
    fireEvent.click(screen.getByTestId('peer-link-chip-disconnect-session-w2'));
    await waitFor(() => {
      const dialog = screen.getByRole('alertdialog');
      expect(dialog.textContent).toContain('orca.peerLink.disconnectImpactIncomplete');
      expect(dialog.textContent).not.toContain('disconnectNoImpactAssurance');
    });
    fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.keepConnected' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(api.setTeamLinks).toHaveBeenCalledTimes(0);
  });

  it('treats pending-add as pending rather than connected across hover, drag-release onPointerUp, click, keyboard focus, and swapped endpoints while restoring pending-remove cleanly', async () => {
    const members = buildPeerLinkMembers({
      existingMembers: [
        makeMember('w1', 'Frontend', { projectPath: '/repo/web' }),
        makeMember('w2', 'Backend', { projectPath: '/repo/api' }),
        makeMember('w3', 'QA', { projectPath: '/repo/qa' }),
        makeMember('w4', 'Long Cross-Functional Design Review Specialist (EMEA)', { projectPath: '/repo/design' }),
      ],
      existingNames: new Map(),
      devices: [],
      localDeviceName: 'Studio Mac',
      localPlatform: 'darwin',
      unknownDeviceName: 'Remote',
    });
    const api = installPeerCollabApi({
      links: [
        makeLink('session-w1', 'session-w2'),
        makeLink('session-w1', 'session-w3'),
      ],
    });
    renderOrchestrator({ members });
    await screen.findByTestId('peer-link-chip-disconnect-session-w2');

    fireEvent.click(screen.getByTestId('peer-link-chip-disconnect-session-w2'));
    fireEvent.click(await screen.findByRole('button', { name: 'orca.peerLink.confirmDisconnect' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    fireEvent.click(screen.getByTestId('peer-link-member-w4'));
    expect(screen.getByTestId('peer-link-effective-count').textContent).toBe('orca.peerLink.connectedCount[count=2]');
    expect(screen.getByTestId('peer-link-draft-summary').textContent).toContain('pendingAddCount[count=1]');
    expect(screen.getByTestId('peer-link-draft-summary').textContent).toContain('pendingDisconnectCount[count=1]');
    expect(screen.getByTestId('peer-link-member-w4').getAttribute('title')).toContain('Long Cross-Functional Design Review Specialist (EMEA)');
    expect(screen.getByTestId('peer-link-chip-cancel-add-session-w4').getAttribute('title')).toContain('Long Cross-Functional Design Review Specialist (EMEA)');

    const origElementFromPoint = document.elementFromPoint;
    const setHitTarget = (el: Element | null) => {
      document.elementFromPoint = vi.fn(() => el);
    };
    let fakeNow = 1_000;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => fakeNow);
    try {
      const w4Card = screen.getByTestId('peer-link-member-w4');
      fireEvent.click(screen.getByTestId('peer-link-port-w1'));
      fireEvent.focus(w4Card);
      expect(screen.getByTestId('peer-link-wire-hint').textContent).toBe('orca.peerLink.wireHintAlreadyPendingAdd');
      fireEvent.click(w4Card);
      expect(toast.info).toHaveBeenCalledWith('orca.peerLink.alreadyPendingAddToast');
      expect(toast.info).not.toHaveBeenCalledWith('orca.peerLink.alreadyConnectedToast');

      vi.mocked(toast.info).mockClear();
      setHitTarget(w4Card);
      fireEvent.pointerDown(screen.getByTestId('peer-link-port-w1'), { button: 0, clientX: 10, clientY: 10 });
      fireEvent.pointerMove(window, { clientX: 80, clientY: 80 });
      expect(screen.getByTestId('peer-link-wire-hint').textContent).toBe('orca.peerLink.wireHintAlreadyPendingAdd');
      expect(w4Card.getAttribute('data-wire-target')).toBe('blocked');
      fireEvent.pointerUp(window, { clientX: 80, clientY: 80 });
      expect(toast.info).toHaveBeenCalledWith('orca.peerLink.alreadyPendingAddToast');
      expect(toast.info).not.toHaveBeenCalledWith('orca.peerLink.alreadyConnectedToast');
      expect(screen.getByTestId('peer-link-effective-count').textContent).toBe('orca.peerLink.connectedCount[count=2]');

      vi.mocked(toast.info).mockClear();
      const w3Card = screen.getByTestId('peer-link-member-w3');
      setHitTarget(w3Card);
      fireEvent.pointerDown(screen.getByTestId('peer-link-port-w1'), { button: 0, clientX: 10, clientY: 10 });
      fireEvent.pointerMove(window, { clientX: 80, clientY: 80 });
      expect(screen.getByTestId('peer-link-wire-hint').textContent).toBe('orca.peerLink.wireHintAlreadyLinked');
      fireEvent.pointerUp(window, { clientX: 80, clientY: 80 });
      expect(toast.info).toHaveBeenCalledWith('orca.peerLink.alreadyConnectedToast');

      fakeNow += 300;
      vi.mocked(toast.info).mockClear();
      fireEvent.click(w4Card);
      expect(screen.getByTestId('peer-link-effective-count').textContent).toBe('orca.peerLink.connectedCount[count=0]');
      const w1Card = screen.getByTestId('peer-link-member-w1');
      fireEvent.click(screen.getByTestId('peer-link-port-w4'));
      fireEvent.focus(w1Card);
      expect(screen.getByTestId('peer-link-wire-hint').textContent).toBe('orca.peerLink.wireHintAlreadyPendingAdd');
      fireEvent.click(w1Card);
      expect(toast.info).toHaveBeenCalledWith('orca.peerLink.alreadyPendingAddToast');
      expect(toast.info).not.toHaveBeenCalledWith('orca.peerLink.alreadyConnectedToast');

      vi.mocked(toast.info).mockClear();
      setHitTarget(w1Card);
      fireEvent.pointerDown(screen.getByTestId('peer-link-port-w4'), { button: 0, clientX: 10, clientY: 10 });
      fireEvent.pointerMove(window, { clientX: 80, clientY: 80 });
      expect(screen.getByTestId('peer-link-wire-hint').textContent).toBe('orca.peerLink.wireHintAlreadyPendingAdd');
      fireEvent.pointerUp(window, { clientX: 80, clientY: 80 });
      expect(toast.info).toHaveBeenCalledWith('orca.peerLink.alreadyPendingAddToast');
      expect(toast.info).not.toHaveBeenCalledWith('orca.peerLink.alreadyConnectedToast');

      fakeNow += 300;
      vi.mocked(toast.info).mockClear();
      fireEvent.click(screen.getByTestId('peer-link-member-w2'));
      setHitTarget(w1Card);
      fireEvent.pointerDown(screen.getByTestId('peer-link-port-w2'), { button: 0, clientX: 10, clientY: 10 });
      fireEvent.pointerMove(window, { clientX: 80, clientY: 80 });
      expect(screen.getByTestId('peer-link-wire-hint').textContent).toContain('orca.peerLink.wireHintConnect');
      fireEvent.pointerUp(window, { clientX: 80, clientY: 80 });
      expect(screen.getByTestId('peer-link-draft-summary').textContent).toContain('pendingAddCount[count=1]');
      expect(screen.getByTestId('peer-link-draft-summary').textContent).not.toContain('pendingDisconnectCount');
      expect(screen.getByTestId('peer-link-member-w1').getAttribute('data-link-state')).toBe('saved');
      expect(api.setTeamLinks).toHaveBeenCalledTimes(0);
    } finally {
      nowSpy.mockRestore();
      document.elementFromPoint = origElementFromPoint;
    }
  });

  it('keeps keyboard focus continuous across pending-remove restore, pending-add cancel, empty chips, and final undo without stealing focus from non-chip paths', async () => {
    const members = buildPeerLinkMembers({
      existingMembers: [
        makeMember('w1', 'Frontend', { projectPath: '/repo/web' }),
        makeMember('w2', 'Backend', { projectPath: '/repo/api' }),
        makeMember('w3', 'QA', { projectPath: '/repo/qa' }),
        makeMember('w4', 'Design', { projectPath: '/repo/design' }),
        makeMember('w5', 'Docs', { projectPath: '/repo/docs' }),
      ],
      existingNames: new Map(),
      devices: [],
      localDeviceName: 'Studio Mac',
      localPlatform: 'darwin',
      unknownDeviceName: 'Remote',
    });
    installPeerCollabApi({
      links: [
        makeLink('session-w1', 'session-w2'),
        makeLink('session-w1', 'session-w3'),
      ],
    });
    renderOrchestrator({ members });
    await screen.findByTestId('peer-link-chip-disconnect-session-w2');

    fireEvent.click(screen.getByTestId('peer-link-chip-disconnect-session-w2'));
    fireEvent.click(await screen.findByRole('button', { name: 'orca.peerLink.confirmDisconnect' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    fireEvent.click(screen.getByTestId('peer-link-member-w4'));
    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    fireEvent.click(screen.getByTestId('peer-link-member-w5'));

    const restoreChipB = screen.getByTestId('peer-link-chip-restore-session-w2');
    restoreChipB.focus();
    fireEvent.click(restoreChipB);
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByTestId('peer-link-chip-disconnect-session-w2'));
    });

    const cancelAddD = screen.getByTestId('peer-link-chip-cancel-add-session-w4');
    cancelAddD.focus();
    fireEvent.click(cancelAddD);
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByTestId('peer-link-chip-cancel-add-session-w5'));
    });

    const cancelAddE = screen.getByTestId('peer-link-chip-cancel-add-session-w5');
    cancelAddE.focus();
    fireEvent.click(cancelAddE);
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByTestId('peer-link-chip-disconnect-session-w3'));
    });

    fireEvent.click(screen.getByTestId('peer-link-member-w4'));
    fireEvent.click(screen.getByTestId('peer-link-port-w4'));
    fireEvent.click(screen.getByTestId('peer-link-member-w5'));
    const onlyCancelChip = screen.getByTestId('peer-link-chip-cancel-add-session-w5');
    onlyCancelChip.focus();
    fireEvent.click(onlyCancelChip);
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByTestId('peer-link-member-w4'));
    });

    fireEvent.click(screen.getByTestId('peer-link-port-w4'));
    fireEvent.click(screen.getByTestId('peer-link-member-w5'));
    const zoomInBtn = screen.getByTestId('peer-link-zoom-in');
    zoomInBtn.focus();
    fireEvent.click(screen.getByTestId('peer-link-chip-cancel-add-session-w5'));
    expect(document.activeElement).toBe(zoomInBtn);

    cleanup();
    installPeerCollabApi({
      links: [makeLink('session-w1', 'session-w2')],
    });
    renderOrchestrator({ members });
    await screen.findByTestId('peer-link-chip-disconnect-session-w2');

    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    fireEvent.click(screen.getByTestId('peer-link-member-w4'));
    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    fireEvent.click(screen.getByTestId('peer-link-member-w5'));
    const undoBtn = screen.getByTestId('peer-link-undo');
    undoBtn.focus();
    fireEvent.click(undoBtn);
    expect(document.activeElement).toBe(undoBtn);
    expect((undoBtn as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(undoBtn);
    await waitFor(() => {
      expect((undoBtn as HTMLButtonElement).disabled).toBe(true);
      expect(document.activeElement).toBe(screen.getByTestId('peer-link-member-w1'));
    });
  });

  it('renders inline per-pair disconnect impacts with high-contrast text, keeps single priority rule on overrides, and avoids 待投 wording in zh-CN/zh-TW catalogs', async () => {
    const members = buildPeerLinkMembers({
      existingMembers: [
        makeMember('w1', 'Frontend', { projectPath: '/repo/web' }),
        makeMember('w2', 'Backend', { projectPath: '/repo/api' }),
        makeMember('w3', 'QA', { projectPath: '/repo/qa' }),
        makeMember('w4', 'Design', { projectPath: '/repo/design' }),
      ],
      existingNames: new Map(),
      devices: [],
      localDeviceName: 'Studio Mac',
      localPlatform: 'darwin',
      unknownDeviceName: 'Remote',
    });
    installPeerCollabApi({
      links: [
        makeLink('session-w1', 'session-w2'),
        makeLink('session-w1', 'session-w3'),
      ],
      disconnectPreviewByPair: {
        'session-w1::session-w2': {
          pairKey: 'session-w1::session-w2',
          memberASessionId: 'session-w1',
          memberBSessionId: 'session-w2',
          voidableMessageIds: ['m-1', 'm-2'],
          uncertainMessageIds: ['m-u1'],
          inFlightMessageIds: [],
        },
        'session-w1::session-w3': {
          pairKey: 'session-w1::session-w3',
          memberASessionId: 'session-w1',
          memberBSessionId: 'session-w3',
          voidableMessageIds: [],
          uncertainMessageIds: [],
          inFlightMessageIds: ['m-c1'],
        },
      },
    });
    renderOrchestrator({ members });
    await screen.findByTestId('peer-link-chip-disconnect-session-w2');

    fireEvent.click(screen.getByTestId('peer-link-chip-disconnect-session-w2'));
    fireEvent.click(await screen.findByRole('button', { name: 'orca.peerLink.confirmDisconnect' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

    fireEvent.click(screen.getByTestId('peer-link-chip-disconnect-session-w3'));
    fireEvent.click(await screen.findByRole('button', { name: 'orca.peerLink.confirmDisconnect' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    fireEvent.click(screen.getByTestId('peer-link-member-w4'));

    fireEvent.click(screen.getByTestId('peer-link-save'));
    const preview = await screen.findByTestId('peer-link-save-preview');
    expect(preview.textContent).not.toContain('saveImpactHeading');
    const impactW2 = preview.querySelector('[data-pair-impact="session-w1::session-w2"]');
    const impactW3 = preview.querySelector('[data-pair-impact="session-w1::session-w3"]');
    expect(impactW2).toBeTruthy();
    expect(impactW3).toBeTruthy();
    expect(impactW2?.className).toContain('text-[var(--text-primary)]');
    expect(impactW2?.textContent).toContain('orca.peerLink.saveImpactItem[count=2');
    expect(impactW2?.textContent).toContain('orca.peerLink.saveImpactUncertainItem[count=1');
    expect(impactW2?.textContent).not.toContain('saveImpactConsumingItem');
    expect(impactW3?.textContent).toContain('orca.peerLink.saveImpactConsumingItem[count=1');
    expect(impactW3?.textContent).not.toContain('saveImpactItem');
    expect(preview.querySelector('[data-pair-impact="session-w1::session-w4"]')).toBeNull();
    expect(impactW2?.closest('li')?.textContent).toContain('Backend');
    expect(impactW3?.closest('li')?.textContent).toContain('QA');

    const zhCn = (await import('@/i18n/locales/zh-CN/common.json')).default.orca.peerLink;
    const zhTw = (await import('@/i18n/locales/zh-TW/common.json')).default.orca.peerLink;
    expect(zhCn.actionKeepConnectedOverrideNote).not.toContain('优先于 Lead');
    expect(zhCn.actionKeepDisconnectedOverrideNote).not.toContain('优先于 Lead');
    expect(zhCn.actionKeepDisconnectedOverrideNote).toContain('不会再次取消消息');
    expect(zhCn.saveDialogAssuranceWithPriority).toContain('手动设置优先于 Lead');
    expect(zhCn.disconnectImpactIncomplete).toContain('保存时会重新核对。若仍无法确认，本次更改不会保存。');
    expect(zhCn.errors.confirmImpactChanged).not.toContain('待投');
    expect(zhCn.errors.preconditionConflictImpact).not.toContain('待投');
    expect(zhCn.errors.queueEvidenceUnavailable).toContain('等待发送的消息');
    expect(zhTw.disconnectImpactIncomplete).not.toContain('發送');
    expect(zhTw.errors.confirmImpactChanged).not.toContain('待投');
  });

  it.each([
    'prepare-timeout',
    'precheck-timeout',
    'rejected-before-commit',
    'success-after-commit',
    'rejected-after-commit',
  ] as const)(
    'preserves external disabled banner and cleared draft across delayed save settlement (%s)',
    async (mode) => {
      const api = installPeerCollabApi({ links: [] });
      let release!: () => void;
      let arrived = false;
      let committedOnServer = false;
      let interceptRead = false;
      const readFault = mode === 'prepare-timeout' || mode === 'precheck-timeout';
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const baseGetSnapshot = api.getBoardSnapshot.getMockImplementation()!;
      api.getBoardSnapshot.mockImplementation(async (req) => {
        if (!interceptRead) return baseGetSnapshot(req);
        interceptRead = false;
        arrived = true;
        await gate;
        throw new Error('IPC_CHANNEL_TIMEOUT');
      });
      const baseSetLinks = api.setTeamLinks.getMockImplementation()!;
      api.setTeamLinks.mockImplementation(async (req) => {
        let res: Awaited<ReturnType<typeof baseSetLinks>> | undefined;
        if (mode !== 'rejected-before-commit') {
          res = await baseSetLinks(req);
          committedOnServer = Boolean(res?.ok);
        }
        arrived = true;
        await gate;
        if (mode !== 'success-after-commit') {
          throw new Error('IPC_CHANNEL_TIMEOUT');
        }
        return res!;
      });

      const fourMembers = buildDefaultMembers([makeMember('w4', 'QA', { projectLabel: 'qa' })]);
      renderOrchestrator({ members: fourMembers });
      await screen.findByTestId('peer-link-port-w1');

      fireEvent.click(screen.getByTestId('peer-link-port-w1'));
      fireEvent.click(screen.getByTestId('peer-link-member-w4'));
      expect(screen.getByTestId('peer-link-draft-summary')).toBeTruthy();

      interceptRead = mode === 'prepare-timeout';
      fireEvent.click(screen.getByTestId('peer-link-save'));
      if (mode !== 'prepare-timeout') {
        await screen.findByTestId('peer-link-save-preview');
        interceptRead = mode === 'precheck-timeout';
        fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.confirmSave' }));
      }
      await waitFor(() => expect(arrived).toBe(true));
      expect(committedOnServer).toBe(!readFault && mode !== 'rejected-before-commit');

      act(() => {
        api.emitBoardChanged({
          kind: 'disabled',
          teamId: null,
          hostInstanceId: 'host-1',
          syncEpoch: 1,
          emittedAt: Date.now(),
        });
      });

      const disabledBanner = screen.getByTestId('peer-link-error-banner').textContent ?? '';
      expect(disabledBanner).toContain('orca.peerLink.errors.featureDisabled');
      if (readFault) {
        expect(disabledBanner).toContain('orca.peerLink.errors.featureDisabledDraftCleared');
      } else {
        expect(disabledBanner).toContain('orca.peerLink.errors.featureDisabledCommitPending');
      }
      expect(screen.queryByTestId('peer-link-draft-summary')).toBeNull();
      expect(screen.queryByTestId('peer-link-save-preview')).toBeNull();

      await act(async () => {
        release();
        await Promise.allSettled([
          ...api.getBoardSnapshot.mock.results.map((r) => r.value),
          ...api.setTeamLinks.mock.results.map((r) => r.value),
        ]);
      });

      const settledBanner = screen.getByTestId('peer-link-error-banner').textContent ?? '';
      expect(settledBanner).toBe(disabledBanner);
      expect(settledBanner).not.toContain('orca.peerLink.errors.saveFailed');
      expect(settledBanner).not.toContain('orca.peerLink.errors.saveOutcomeUncertain');
      expect(screen.queryByTestId('peer-link-draft-summary')).toBeNull();
      expect(screen.queryByTestId('peer-link-save-preview')).toBeNull();
      expect(toast.success).not.toHaveBeenCalled();
      expect(api.setTeamLinks).toHaveBeenCalledTimes(readFault ? 0 : 1);
    },
  );

  it('reports saveFailed on active precheck error, reports saveOutcomeUncertain without claiming failure/success when active setTeamLinks throws, and reflects latest backend truth on reopen', async () => {
    const api = installPeerCollabApi({ links: [] });
    const fourMembers = buildDefaultMembers([makeMember('w4', 'QA', { projectLabel: 'qa' })]);
    const view = renderOrchestrator({ members: fourMembers });
    await screen.findByTestId('peer-link-port-w1');

    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    fireEvent.click(screen.getByTestId('peer-link-member-w4'));
    api.getBoardSnapshot.mockRejectedValueOnce(new Error('IPC_READ_TIMEOUT'));
    fireEvent.click(screen.getByTestId('peer-link-save'));
    await waitFor(() => {
      expect(screen.getByTestId('peer-link-error-banner').textContent).toContain('orca.peerLink.errors.saveFailed');
    });
    expect(screen.getByTestId('peer-link-draft-summary')).toBeTruthy();

    fireEvent.click(screen.getByTestId('peer-link-save'));
    await screen.findByTestId('peer-link-save-preview');
    const baseSetLinks = api.setTeamLinks.getMockImplementation()!;
    api.setTeamLinks.mockImplementationOnce(async (req) => {
      await baseSetLinks(req);
      throw new Error('IPC_WRITE_TIMEOUT_AFTER_COMMIT');
    });
    fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.confirmSave' }));
    await waitFor(() => {
      expect(screen.getByTestId('peer-link-error-banner').textContent).toContain(
        'orca.peerLink.errors.saveOutcomeUncertain',
      );
    });
    expect(screen.getByTestId('peer-link-error-banner').textContent).not.toContain('orca.peerLink.errors.saveFailed');
    expect(toast.success).not.toHaveBeenCalled();

    view.unmount();
    renderOrchestrator({ members: fourMembers });
    await waitFor(() => {
      expect(screen.getByTestId('peer-link-effective-count').textContent).toBe('orca.peerLink.connectedCount[count=1]');
    });
    expect(screen.getByTestId('peer-link-chip-disconnect-session-w4')).toBeTruthy();
  });

  it('cancels active preview wire on undo without leaving stale wiring or changing normal undo scope', async () => {
    const api = installPeerCollabApi({ links: [] });
    const fourMembers = buildDefaultMembers([makeMember('w4', 'QA', { projectLabel: 'qa' })]);
    renderOrchestrator({ members: fourMembers });
    await screen.findByTestId('peer-link-port-w1');

    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    fireEvent.click(screen.getByTestId('peer-link-member-w4'));
    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    fireEvent.click(screen.getByTestId('peer-link-member-w2'));
    expect(screen.getByTestId('peer-link-draft-summary').textContent).toContain('pendingAddCount[count=2]');

    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    expect(screen.getByTestId('orca-peer-link-orchestrator').getAttribute('data-wiring')).toBe('true');

    fireEvent.click(screen.getByTestId('peer-link-undo'));
    expect(screen.getByTestId('orca-peer-link-orchestrator').getAttribute('data-wiring')).toBeNull();
    expect(screen.getByTestId('peer-link-wire-hint').textContent).toBe('orca.peerLink.wireHintIdle');
    expect(screen.getByTestId('peer-link-draft-summary').textContent).toContain('pendingAddCount[count=1]');
    expect(screen.getByTestId('peer-link-member-w4').getAttribute('data-link-state')).toBe('pending-add');
    expect(screen.getByTestId('peer-link-member-w2').getAttribute('data-link-state')).toBeNull();

    fireEvent.click(screen.getByTestId('peer-link-member-w3'));
    expect(screen.getByTestId('peer-link-draft-summary').textContent).toContain('pendingAddCount[count=1]');
    expect(screen.getByTestId('peer-link-member-w3').getAttribute('data-state')).toBe('origin');
    expect(api.setTeamLinks).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('peer-link-undo'));
    expect(screen.queryByTestId('peer-link-draft-summary')).toBeNull();
  });

  it('places Manage Worker communication entry inside the Team Members section header row, stays clickable when team is at hard limit, hides when unavailable, and aligns localized titles/subtitles', async () => {
    const api = installPeerCollabApi({
      settings: {
        envMode: 'on',
        enabled: true,
        effectiveEnabled: true,
        isCustomized: true,
        defaults: { enabled: false },
      },
      links: [],
    });
    const fullTeamMembers: WorkerTeamExistingMember[] = [
      { id: 'w1', sessionId: 'session-w1', name: 'Frontend', projectPath: '/repo/web', executionDeviceId: null, isRemoteExecution: false },
      { id: 'w2', sessionId: 'session-w2', name: 'Backend', projectPath: '/repo/api', executionDeviceId: null, isRemoteExecution: false },
      { id: 'w3', sessionId: 'session-w3', name: 'QA', projectPath: '/repo/qa', executionDeviceId: null, isRemoteExecution: false },
    ];
    const view = render(
      <Tooltip.Provider>
        <WorkerTeamView
          open
          onClose={vi.fn()}
          lead={{ name: 'Lead', modelLabel: 'GPT-5.5', computer: { name: 'Studio Mac', isCurrent: true, platform: 'darwin' } }}
          draft={{ members: [], pinnedDevices: [], customRoles: [] }}
          existingMembers={fullTeamMembers}
          existingTeamId="team-1"
          existingLeadSessionId="lead-1"
          onDraftChange={vi.fn()}
          devices={[]}
          devicesReady
          roles={[]}
          companions={[]}
          limits={{ activeCount: 3, softLimit: 3, hardLimit: 3 }}
          restoreMember={vi.fn()}
          changeRole={vi.fn()}
          validateMember={() => true}
          modelLabel={() => 'GPT-5.5'}
          projectName={() => 'Repo'}
          engineName={() => 'codex'}
          memberPermission={() => undefined}
          Editor={() => null}
          onSubmit={vi.fn()}
        />
      </Tooltip.Provider>,
    );

    const entryButton = await screen.findByTestId('worker-team-peer-orchestration-button');
    const membersSection = document.querySelector('section[aria-label="orca.teamView.members"]');
    const topHeader = document.querySelector('[role="dialog"] > header');
    expect(membersSection?.contains(entryButton)).toBe(true);
    expect(topHeader?.contains(entryButton)).toBe(false);
    expect((entryButton as HTMLButtonElement).disabled).toBe(false);
    expect(entryButton.textContent).toContain('orca.peerLink.entryButton');
    const addButtons = screen.getAllByRole('button', { name: 'orca.teamView.addMember' });
    expect(addButtons.every((btn) => (btn as HTMLButtonElement).disabled)).toBe(true);
    expect(api.getBoardSnapshot).not.toHaveBeenCalled();

    fireEvent.click(entryButton);
    const orchestrator = await screen.findByTestId('orca-peer-link-orchestrator');
    expect(orchestrator.querySelector('header h2')?.textContent).toBe('orca.peerLink.title');
    expect(orchestrator.textContent).toContain('orca.peerLink.semanticNote');
    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    fireEvent.click(screen.getByTestId('peer-link-member-w2'));
    fireEvent.click(screen.getByTestId('peer-link-back-button'));
    expect(await screen.findByText('orca.peerLink.unsavedTitle')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.discardDraft' }));
    await waitFor(() => expect(screen.queryByTestId('orca-peer-link-orchestrator')).toBeNull());
    expect(screen.getByTestId('worker-team-peer-orchestration-button')).toBeTruthy();

    view.rerender(
      <Tooltip.Provider>
        <WorkerTeamView
          open
          onClose={vi.fn()}
          lead={{ name: 'Lead', modelLabel: 'GPT-5.5', computer: { name: 'Studio Mac', isCurrent: true, platform: 'darwin' } }}
          draft={{ members: [], pinnedDevices: [], customRoles: [] }}
          existingMembers={fullTeamMembers}
          existingTeamId="team-1"
          existingLeadSessionId="lead-1"
          sshRemote
          onDraftChange={vi.fn()}
          devices={[]}
          devicesReady
          roles={[]}
          companions={[]}
          limits={{ activeCount: 3, softLimit: 3, hardLimit: 3 }}
          restoreMember={vi.fn()}
          changeRole={vi.fn()}
          validateMember={() => true}
          modelLabel={() => 'GPT-5.5'}
          projectName={() => 'Repo'}
          engineName={() => 'codex'}
          memberPermission={() => undefined}
          Editor={() => null}
          onSubmit={vi.fn()}
        />
      </Tooltip.Provider>,
    );
    const sshHint = await screen.findByTestId('worker-team-peer-orchestration-ssh-hint');
    expect(document.querySelector('section[aria-label="orca.teamView.members"]')?.contains(sshHint)).toBe(true);
    expect(document.querySelector('[role="dialog"] > header')?.contains(sshHint)).toBe(false);

    view.rerender(
      <Tooltip.Provider>
        <WorkerTeamView
          open
          onClose={vi.fn()}
          lead={{ name: 'Lead', modelLabel: 'GPT-5.5', computer: { name: 'Studio Mac', isCurrent: true, platform: 'darwin' } }}
          draft={{ members: [], pinnedDevices: [], customRoles: [] }}
          onDraftChange={vi.fn()}
          devices={[]}
          devicesReady
          roles={[]}
          companions={[]}
          limits={{ activeCount: 0, softLimit: 3, hardLimit: 3 }}
          restoreMember={vi.fn()}
          changeRole={vi.fn()}
          validateMember={() => true}
          modelLabel={() => 'GPT-5.5'}
          projectName={() => 'Repo'}
          engineName={() => 'codex'}
          memberPermission={() => undefined}
          Editor={() => null}
          onSubmit={vi.fn()}
        />
      </Tooltip.Provider>,
    );
    expect(screen.queryByTestId('worker-team-peer-orchestration-button')).toBeNull();
    expect(screen.queryByTestId('worker-team-peer-orchestration-ssh-hint')).toBeNull();

    const zhCn = (await import('@/i18n/locales/zh-CN/common.json')).default;
    const zhTw = (await import('@/i18n/locales/zh-TW/common.json')).default;
    const en = (await import('@/i18n/locales/en/common.json')).default;
    expect(zhCn.orca.peerLink.entryButton).toBe('管理 Worker 通信');
    expect(zhCn.orca.peerLink.title).toBe('管理 Worker 通信');
    expect(zhCn.orca.peerLink.semanticNote).toBe('设置哪些 Worker 可以互发消息。');
    expect(JSON.stringify(zhCn.orca.peerLink)).not.toContain('编排');
    expect(zhCn.settings.collaboration.peerCollabHint).not.toContain('编排');
    expect(zhCn.settings.collaboration.peerCollabHint).toContain('管理 Worker 通信');
    expect(zhTw.orca.peerLink.entryButton).toBe('管理 Worker 通訊');
    expect(zhTw.orca.peerLink.title).toBe('管理 Worker 通訊');
    expect(zhTw.orca.peerLink.semanticNote).toBe('設定哪些 Worker 可以互傳訊息。');
    expect(JSON.stringify(zhTw.orca.peerLink)).not.toContain('編排');
    expect(zhTw.settings.collaboration.peerCollabHint).not.toContain('編排');
    expect(en.orca.peerLink.entryButton).toBe('Manage Worker communication');
    expect(en.orca.peerLink.title).toBe('Manage Worker communication');
    expect(en.orca.peerLink.semanticNote).toBe('Choose which Workers can message each other.');
  });
});
