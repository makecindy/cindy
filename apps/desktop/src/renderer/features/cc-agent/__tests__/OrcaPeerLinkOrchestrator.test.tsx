// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  OrcaBoardChangeEvent,
  OrcaBoardErrorResponse,
  OrcaBoardLinkView,
  OrcaBoardLiveQueueOverlay,
  OrcaBoardMessageSummary,
  OrcaBoardSetTeamLinksResponse,
  OrcaBoardSnapshotResponse,
  OrcaPeerCollabSettingsView,
} from '@cindy/maker-shared/orca-peer-board-sync';

interface SetTeamLinksRequest {
  teamId: string;
  actor: 'user' | 'lead';
  changes: Array<{
    memberASessionId: string;
    memberBSessionId: string;
    action: 'connect' | 'disconnect';
  }>;
}

type SetTeamLinksResult = OrcaBoardSetTeamLinksResponse | OrcaBoardErrorResponse;
import { Tooltip } from '@/components/ui/tooltip';
import { toast } from '@/lib/toast';
import { OrcaPeerLinkOrchestrator } from '../OrcaPeerLinkOrchestrator';
import { buildPeerLinkMembers } from '../orcaPeerLinkDraft';
import { createWorkerDraft } from '../workerFormDraft';
import { WorkerTeamView } from '../WorkerTeamView';
import type { WorkerTeamDevice, WorkerTeamDraft, WorkerTeamExistingMember } from '../workerTeamDraft';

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
  useDeviceLinkDeviceList: () => [],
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

interface MockPeerCollabHarness {
  getSettings: ReturnType<typeof vi.fn>;
  setSettings: ReturnType<typeof vi.fn>;
  getBoardSnapshot: ReturnType<typeof vi.fn>;
  getBoardLiveQueue: ReturnType<typeof vi.fn>;
  setTeamLinks: ReturnType<typeof vi.fn>;
  onBoardChanged: ReturnType<typeof vi.fn>;
  emitBoardChanged: (event: OrcaBoardChangeEvent) => void;
  setServerState: (next: {
    links?: OrcaBoardLinkView[];
    liveQueue?: OrcaBoardLiveQueueOverlay | null;
    messages?: OrcaBoardMessageSummary[];
    snapshotOverride?: OrcaBoardSnapshotResponse;
  }) => void;
}

function installPeerCollabApi(options: {
  settings?: OrcaPeerCollabSettingsView;
  links?: OrcaBoardLinkView[];
  liveQueue?: OrcaBoardLiveQueueOverlay | null;
  messages?: OrcaBoardMessageSummary[];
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
  let snapshotOverride: OrcaBoardSnapshotResponse | undefined;
  const listeners = new Set<(event: OrcaBoardChangeEvent) => void>();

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
      },
      teamStatus: 'active',
      links: [...links],
      messages: [...messages],
      nextBeforeCursor: null,
      hasMore: false,
      totalAuthorizedCount: messages.length,
      liveQueue: liveQueue ?? undefined,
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
    };
  });
  const onBoardChanged = vi.fn((cb: (event: OrcaBoardChangeEvent) => void) => {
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
    emitBoardChanged: (event) => {
      for (const listener of listeners) listener(event);
    },
    setServerState: (next) => {
      if (next.links) links = [...next.links];
      if (next.liveQueue !== undefined) liveQueue = next.liveQueue;
      if (next.messages) messages = [...next.messages];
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
    expect(screen.getByTestId('peer-link-draft-summary').textContent).toContain('added=1,removed=0');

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

    expect(screen.getByTestId('peer-link-draft-summary').textContent).toContain('added=2,removed=0');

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
        { memberASessionId: 'session-w1', memberBSessionId: 'session-w3', action: 'connect' },
        { memberASessionId: 'session-w2', memberBSessionId: 'session-w3', action: 'connect' },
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
    expect(screen.getByTestId('peer-link-draft-summary').textContent).toContain('added=1,removed=0');

    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    expect(screen.getByTestId('peer-link-wire-hint').textContent).toContain('orca.peerLink.wireHintWiring');
    act(() => {
      expect(escapeHandler?.()).toBe(true);
    });
    expect(screen.getByTestId('peer-link-wire-hint').textContent).toBe('orca.peerLink.wireHintIdle');
    expect(onCloseDialog).not.toHaveBeenCalled();
    expect(screen.getByTestId('peer-link-draft-summary').textContent).toContain('added=1,removed=0');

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
    expect(screen.getByTestId('peer-link-draft-summary').textContent).toContain('added=1,removed=0');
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
    expect(screen.getByText(/orca\.peerLink\.disconnectPendingImpact\[count=2\]/)).toBeTruthy();
    expect(screen.queryByTestId('peer-link-draft-summary')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'orca.peerLink.confirmDisconnect' }));
    expect(screen.getByTestId('peer-link-draft-summary').textContent).toContain('added=0,removed=1');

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
          { memberASessionId: 'session-w1', memberBSessionId: 'session-w2', action: 'disconnect' },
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
    expect(screen.getByTestId('peer-link-draft-summary').textContent).toContain('added=1,removed=0');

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
    expect(screen.getByTestId('peer-link-draft-summary').textContent).toContain('added=1,removed=0');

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
    expect(screen.getByTestId('peer-link-draft-summary').textContent).toContain('added=1,removed=0');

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

  it('closes cleanly with alreadySynced when conflict override matches server target status', async () => {
    const api = installPeerCollabApi();
    renderOrchestrator();

    await waitFor(() => {
      expect(api.getBoardSnapshot).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(screen.getByTestId('peer-link-port-w1'));
    fireEvent.click(screen.getByTestId('peer-link-member-w2'));

    api.setServerState({
      links: [makeLink('session-w1', 'session-w2', { status: 'active', decisionSource: 'lead', linkEpoch: 1 })],
    });
    fireEvent.click(screen.getByTestId('peer-link-save'));
    await waitFor(() => {
      expect(screen.getByTestId('peer-link-conflict-banner')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('peer-link-conflict-override'));
    expect(screen.queryByTestId('peer-link-save-preview')).toBeNull();
    expect(toast.info).toHaveBeenCalledWith('orca.peerLink.alreadySynced');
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
  });

  afterEach(() => {
    cleanup();
  });

  function renderTeamView() {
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
});
