// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { act } from 'react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  SubagentRunDetail,
  SubagentRunsChangedPayload,
  SubagentRunsListResponse,
  SubagentTranscriptEntry,
  SubagentTranscriptPageResponse,
} from '@cindy/maker-shared/subagent-workspace';

import {
  __testing as dataOwnerTesting,
  setDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import {
  COMPOSER_SEND_SHORTCUT_STORAGE_KEY,
  _resetComposerSendShortcutPreferenceForTests,
} from '@/hooks/useComposerSendShortcutPreference';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options?.shortcut ? `${key} ${String(options.shortcut)}` : key,
  }),
}));

vi.mock('@/components/chat/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content, allowPrivilegedLinks = true }: {
    content: string; allowPrivilegedLinks?: boolean;
  }) => (
    <div data-testid="legacy-markdown-result" data-privileged={String(allowPrivilegedLinks)}>
      {content}
    </div>
  ),
}));

vi.mock('@/components/chat/UserMessage', () => ({
  UserMessage: ({ content, allowPrivilegedLinks = true }: {
    content: string; allowPrivilegedLinks?: boolean;
  }) => {
    useNavigate();
    return (
      <div data-testid="session-user-message" data-privileged={String(allowPrivilegedLinks)}>
        {content}
      </div>
    );
  },
}));

vi.mock('@/components/chat/AssistantMessage', () => ({
  AssistantMessage: ({ content, allowPrivilegedLinks = true }: {
    content: string; allowPrivilegedLinks?: boolean;
  }) => (
    <div data-testid="session-assistant-message" data-privileged={String(allowPrivilegedLinks)}>
      {content}
    </div>
  ),
}));

import { __resetSecondaryWindowStateForTests, applySecondaryWindowAssignment } from '@/lib/secondaryWindow';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { unresponsiveDevicesStore } from '@/features/device-link/unresponsiveDevicesStore';
import { SubagentsBody } from '../SubagentsBody';
import { prefillErrorDiagnosisDraft } from '@/lib/errorDiagnosisPrompt';
import { resetPendingStopsForTest } from '@/lib/pendingStops';
import { toast } from '@/lib/toast';

vi.mock('@/lib/toast', () => ({ toast: { warning: vi.fn() } }));

vi.mock('@/lib/errorDiagnosisPrompt', () => ({
  buildErrorDiagnosisPrompt: (_t: unknown, url: string, source: { details: string }) => `${url}\n${source.details}`,
  prefillErrorDiagnosisDraft: vi.fn(),
}));

function CurrentRoute() {
  return <span data-testid="current-route">{useLocation().pathname}</span>;
}

const OWNER_STAMP = { dataOwnerId: 'owner-1', ownerGeneration: 1 };

function detail(summary: string): SubagentRunDetail {
  return {
    id: 'run-1',
    parentSessionId: 'session-1',
    provider: 'pi',
    logicalAgentId: 'task-1',
    parentToolUseId: 'task-1',
    identityAliases: ['task-1'],
    providerRunIds: [],
    status: 'running',
    title: 'Research task',
    summary,
    capabilities: {
      viewActivity: false,
      viewReturnedResult: false,
      viewFullTranscript: false,
      resume: false,
      steer: false,
      stop: false,
      parentContext: 'unknown',
    },
    activity: [],
    startedAt: 100,
    updatedAt: 200,
  };
}

let entrySequence = 0;
function entry(
  overrides: Partial<SubagentTranscriptEntry> & { id: string },
): SubagentTranscriptEntry {
  entrySequence += 1;
  return {
    sequence: entrySequence,
    role: 'subagent',
    content: '',
    occurredAt: 1_700_000_000_000 + entrySequence,
    ...overrides,
  };
}

describe('SubagentsBody', () => {
  let onChanged: (payload: SubagentRunsChangedPayload, ownerStamp?: unknown) => void = () =>
    undefined;
  type MessageDeletionListener = (
    payload: { sessionId: string; clientId: string }, ownerStamp?: unknown,
  ) => void;
  let onDeleted: MessageDeletionListener = () => undefined;
  const unsubscribeDeletion = vi.fn();
  let currentDetail: SubagentRunDetail | null = detail('initial progress');
  const defaultList = async (): Promise<SubagentRunsListResponse> => ({
    supported: true,
    runs: currentDetail ? [currentDetail] : [],
  });
  const list = vi.fn(defaultList);
  const loadDetail = vi.fn(async () => ({
    supported: true,
    run: currentDetail,
  }));
  const stopAgentTask = vi.fn(async () => ({ ok: true as const }));
  const controlPiSubagent = vi.fn(async () => ({ ok: true, controlled: 1 }));
  const defaultDeviceInvoke = async (_deviceId: string, channel: string) => {
    if (channel === 'local-db:subagent-runs:list') {
      return { supported: true, runs: currentDetail ? [currentDetail] : [] };
    }
    if (channel === 'local-db:subagent-runs:detail') {
      return { supported: true, run: currentDetail };
    }
    if (channel === 'maker:pi-subagent:control') return { ok: true, controlled: 1 };
    return { supported: false, run: null, entries: [] };
  };
  const deviceInvoke = vi.fn(defaultDeviceInvoke);
  const loadTranscript = vi.fn(async (): Promise<SubagentTranscriptPageResponse> => ({
    supported: false,
    entries: [],
  }));

  beforeEach(() => {
    dataOwnerTesting.reset();
    setDataOwnerGeneration('owner-1', 1);
    currentDetail = detail('initial progress');
    onDeleted = () => undefined;
    unsubscribeDeletion.mockClear();
    list.mockReset();
    list.mockImplementation(defaultList);
    loadDetail.mockClear();
    stopAgentTask.mockClear();
    controlPiSubagent.mockClear();
    loadTranscript.mockReset();
    loadTranscript.mockResolvedValue({ supported: false, entries: [] });
    deviceInvoke.mockReset();
    deviceInvoke.mockImplementation(defaultDeviceInvoke);
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        maker: { stopAgentTask, controlPiSubagent },
        deviceLink: { invoke: deviceInvoke },
        localDb: {
          messages: {
            onDeleted: vi.fn((listener: MessageDeletionListener) => {
              onDeleted = listener;
              return unsubscribeDeletion;
            }),
          },
          subagentRuns: {
            list,
            detail: loadDetail,
            transcript: loadTranscript,
            onChanged: vi.fn((listener) => {
              onChanged = listener;
              return () => undefined;
            }),
          },
        },
      },
    });
  });

  afterEach(() => {
    cleanup();
    resetPendingStopsForTest();
    dataOwnerTesting.reset();
    Reflect.deleteProperty(window, 'electronAPI');
  });

  it.each([
    { effort: 'high', expected: 'ACP · gpt-5 · effortLevels.high' },
    { effort: 'unsupported', expected: 'ACP · gpt-5' },
  ])('renders an ACP conversation in a detached window with effort $effort', async ({ effort, expected }) => {
    currentDetail = {
      ...detail(''), provider: 'acp', status: 'completed', model: 'gpt-5', reasoningEffort: effort,
      capabilities: { ...detail('').capabilities, viewFullTranscript: true },
    };
    loadTranscript.mockResolvedValue({
      supported: true,
      entries: [
        entry({ id: 'task', role: 'parent', content: 'Count the records' }),
        entry({ id: 'reply', content: '17 records' }),
      ],
    });
    render(<SubagentsBody state={{ selectedRunId: 'run-1', selectedProvider: 'acp' }}
      ctx={{
        tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace', remoteHostId: null,
        deviceLinkDeviceId: null, patchState: vi.fn(), onVisibilityChange: vi.fn(),
        setCloseInterceptor: vi.fn(() => () => undefined),
      }} />);
    expect(await screen.findByText('Count the records')).toBeTruthy();
    expect(screen.getByText('17 records')).toBeTruthy();
    expect(screen.getByText(/ACP · gpt-5/).textContent).toBe(`chat.agentTask.status.completed · ${expected}`);
    expect(screen.queryByLabelText('rightSidebar.subagents.sendDirection')).toBeNull();
  });

  it('opens a diagnosis draft for a failed child without retrying or controlling it', async () => {
    currentDetail = {
      ...detail(''), status: 'failed',
      capabilities: { ...detail('').capabilities, viewFullTranscript: true },
      children: [{ id: 'child-1', role: 'worker', status: 'failed', error: 'provider mismatch' }],
    };
    render(<MemoryRouter initialEntries={['/cc-agent/session-1']}>
      <CurrentRoute />
      <SubagentsBody
        state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
        ctx={{
          tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
          remoteHostId: null, deviceLinkDeviceId: null, patchState: vi.fn(),
          onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />
    </MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'chat.errorBanner.networkShowRaw' }));
    fireEvent.click(screen.getByRole('button', { name: 'chat.errorBanner.diagnose' }));
    expect(prefillErrorDiagnosisDraft).toHaveBeenLastCalledWith(
      expect.stringMatching(/session-1[\s\S]*subagentRunId: run-1\nchildId: child-1\nprovider mismatch/),
      { deviceId: null },
    );
    expect(screen.getByTestId('current-route').textContent).toBe('/cc-agent/new');
    expect(controlPiSubagent).not.toHaveBeenCalled();
    expect(stopAgentTask).not.toHaveBeenCalled();
  });

  it('polls a local run to completion when no change push ever arrives', async () => {
    vi.useFakeTimers();
    try {
      currentDetail = { ...detail('still working'), status: 'running' };
      render(
        <SubagentsBody
          state={{ selectedRunId: null, selectedProvider: null }}
          ctx={{
            tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
            remoteHostId: null, deviceLinkDeviceId: null, patchState: vi.fn(),
            onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
          }}
        />,
      );
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const readsAfterMount = list.mock.calls.length;
      expect(readsAfterMount).toBeGreaterThan(0);

      currentDetail = { ...detail('done'), status: 'completed' };
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      expect(list.mock.calls.length).toBeGreaterThan(readsAfterMount);

      const readsAfterSettle = list.mock.calls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
      expect(list.mock.calls.length).toBe(readsAfterSettle);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refreshes the transcript from the fallback poll, not just the detail', async () => {
    vi.useFakeTimers();
    try {
      const running = {
        ...detail('working'),
        status: 'running' as const,
        capabilities: {
          ...detail('working').capabilities,
          viewFullTranscript: true,
          viewReturnedResult: true,
        },
      };
      currentDetail = running;
      loadTranscript.mockResolvedValue({
        supported: true,
        entries: [entry({ id: 'entry-early', content: 'first generation answer' })],
        tailCursor: 'cursor-1',
      });
      render(
        <SubagentsBody
          state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
          ctx={{
            tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
            remoteHostId: null, deviceLinkDeviceId: null, patchState: vi.fn(),
            onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
          }}
        />,
      );
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(screen.getByText('first generation answer')).toBeTruthy();

      currentDetail = { ...running, status: 'completed', returnedResult: 'second generation answer' };
      loadTranscript.mockResolvedValue({
        supported: true,
        entries: [
          entry({
            id: 'entry-late-tool', role: 'tool', toolPhase: 'start',
            toolName: 'read', content: 'read b.txt',
          }),
          entry({ id: 'entry-late', content: 'second generation answer' }),
        ],
        tailCursor: 'cursor-2',
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });

      expect(screen.getByText('read b.txt')).toBeTruthy();
      expect(screen.getByText('second generation answer')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('carries the remote boundary into the Pi conversation and its fallbacks', async () => {
    currentDetail = {
      ...detail('unused'),
      status: 'completed',
      description: 'the original assignment',
      capabilities: {
        ...detail('unused').capabilities,
        viewFullTranscript: true,
        viewReturnedResult: true,
      },
      returnedResult: 'durable result from the other machine',
    };
    deviceInvoke.mockImplementation((async (_deviceId: string, channel: string) => {
      if (channel === 'local-db:subagent-runs:list') {
        return { supported: true, runs: currentDetail ? [currentDetail] : [] };
      }
      if (channel === 'local-db:subagent-runs:detail') return { supported: true, run: currentDetail };
      if (channel === 'local-db:subagent-runs:transcript') {
        return {
          supported: true,
          entries: [entry({ id: 'entry-parent', role: 'parent', content: 'remote assignment' })],
          tailCursor: 'cursor-remote',
        };
      }
      return { supported: false, run: null, entries: [] };
    }) as typeof defaultDeviceInvoke);
    render(
      <SubagentsBody
        state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
        ctx={{
          tabId: 'tab-1', sessionId: 'session-1', workdir: '/remote/workspace',
          remoteHostId: null, deviceLinkDeviceId: 'device-1', patchState: vi.fn(),
          onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );

    expect(await screen.findByText('remote assignment')).toBeTruthy();
    expect(await screen.findByText('durable result from the other machine')).toBeTruthy();
    for (const node of [
      ...screen.getAllByTestId('session-user-message'),
      ...screen.getAllByTestId('session-assistant-message'),
    ]) {
      expect(node.getAttribute('data-privileged')).toBe('false');
    }
  });

  it('leaves a local Pi task fully privileged', async () => {
    currentDetail = {
      ...detail('unused'),
      status: 'completed',
      capabilities: {
        ...detail('unused').capabilities,
        viewFullTranscript: true,
        viewReturnedResult: true,
      },
      returnedResult: 'local durable result',
    };
    loadTranscript.mockResolvedValue({
      supported: true,
      entries: [entry({ id: 'entry-parent', role: 'parent', content: 'local assignment' })],
      tailCursor: 'cursor-local',
    });
    render(
      <SubagentsBody
        state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
        ctx={{
          tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
          remoteHostId: null, deviceLinkDeviceId: null, patchState: vi.fn(),
          onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );

    expect(await screen.findByText('local assignment')).toBeTruthy();
    expect(await screen.findByText('local durable result')).toBeTruthy();
    for (const node of [
      ...screen.getAllByTestId('session-user-message'),
      ...screen.getAllByTestId('session-assistant-message'),
    ]) {
      expect(node.getAttribute('data-privileged')).toBe('true');
    }
  });

  it('reloads the selected detail when a run change is pushed', async () => {
    render(
      <SubagentsBody
        state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
        ctx={{
          tabId: 'tab-1',
          sessionId: 'session-1',
          workdir: '/workspace',
          remoteHostId: null,
          deviceLinkDeviceId: null,
          patchState: vi.fn(),
          onVisibilityChange: vi.fn(),
          setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );

    await screen.findByText('initial progress');
    const detailCallsBeforePush = loadDetail.mock.calls.length;
    currentDetail = detail('finished result');

    act(() => {
      onChanged(
        {
          sessionId: 'session-1',
          runId: 'run-1',
          created: false,
          firstForSession: false,
        },
        OWNER_STAMP,
      );
    });

    await screen.findByText('finished result');
    await waitFor(() => {
      expect(loadDetail.mock.calls.length).toBeGreaterThan(detailCallsBeforePush);
    });
  });

  it('reads durable runs from the data-owning device for a sticky remote task', async () => {
    render(
      <SubagentsBody
        state={{}}
        ctx={{
          tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
          remoteHostId: null, deviceLinkDeviceId: 'device-1', patchState: vi.fn(),
          onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );
    expect(await screen.findByText('Research task')).toBeTruthy();
    expect(deviceInvoke).toHaveBeenCalledWith(
      'device-1',
      'local-db:subagent-runs:list',
      [{ sessionId: 'session-1' }],
    );
  });

  it('never overlaps remote poll rounds while a device-link read is slow', async () => {
    let releaseList: (() => void) | undefined;
    const listGate = new Promise<void>((resolve) => { releaseList = resolve; });
    let listCalls = 0;
    deviceInvoke.mockImplementation(async (_deviceId: string, channel: string) => {
      if (channel === 'local-db:subagent-runs:list') {
        listCalls += 1;
        await listGate;
        return { supported: true, runs: currentDetail ? [currentDetail] : [] };
      }
      if (channel === 'local-db:subagent-runs:detail') return { supported: true, run: currentDetail };
      return { supported: false, run: null, entries: [] };
    });

    render(
      <SubagentsBody
        state={{}}
        ctx={{
          tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
          remoteHostId: null, deviceLinkDeviceId: 'device-1', patchState: vi.fn(),
          onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );

    await waitFor(() => expect(listCalls).toBe(1));
    // real-wait: exercise the production polling interval while the request remains pending.
    await new Promise((resolve) => setTimeout(resolve, 3_500));
    expect(listCalls).toBe(1);

    releaseList!();
    await waitFor(() => expect(listCalls).toBeGreaterThan(1), { timeout: 5_000 });
  }, 15_000);

  it('keeps polling after a failed remote round and stops once unmounted', async () => {
    let listCalls = 0;
    deviceInvoke.mockImplementation(async (_deviceId: string, channel: string) => {
      if (channel === 'local-db:subagent-runs:list') {
        listCalls += 1;
        throw new Error('device-link unavailable');
      }
      return { supported: false, run: null, entries: [] };
    });

    const view = render(
      <SubagentsBody
        state={{}}
        ctx={{
          tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
          remoteHostId: null, deviceLinkDeviceId: 'device-1', patchState: vi.fn(),
          onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );

    await waitFor(() => expect(listCalls).toBeGreaterThan(1), { timeout: 5_000 });

    view.unmount();
    const afterUnmount = listCalls;
    // real-wait: prove no scheduled production poll fires after unmount.
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(listCalls).toBe(afterUnmount);
  }, 15_000);

  it('shows the remote Codex run in the connected device list', async () => {
    currentDetail = { ...detail('remote codex'), provider: 'codex', title: 'Remote Codex run' };
    render(
      <SubagentsBody
        state={{}}
        ctx={{
          tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
          remoteHostId: null, deviceLinkDeviceId: 'device-1', patchState: vi.fn(),
          onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );
    await waitFor(() => expect(deviceInvoke).toHaveBeenCalled());
    expect(await screen.findByText('Remote Codex run')).toBeTruthy();
  });

  it('renders the detail with the normal Session message components', async () => {
    currentDetail = {
      ...detail('assistant result'),
      description: 'assigned work',
      status: 'completed',
      capabilities: {
        ...detail('unused').capabilities,
        viewReturnedResult: true,
        viewFullTranscript: true,
      },
      returnedResult: 'assistant result',
    };
    render(
      <SubagentsBody
        state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
        ctx={{
          tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
          remoteHostId: null, deviceLinkDeviceId: null, patchState: vi.fn(),
          onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );
    expect((await screen.findByTestId('session-user-message')).textContent).toContain('assigned work');
    expect(screen.getByTestId('session-assistant-message').textContent).toContain('assistant result');
  });

  it.each([
    ['failed', 'rightSidebar.subagents.failedNoReply'],
    ['stopped', 'rightSidebar.subagents.stoppedNoReply'],
    ['completed', 'rightSidebar.subagents.completedNoReply'],
  ] as const)('shows a readable %s empty-result state', async (status, messageKey) => {
    currentDetail = {
      ...detail(''),
      status,
      capabilities: { ...detail('').capabilities, viewFullTranscript: true },
    };
    render(
      <SubagentsBody
        state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
        ctx={{
          tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
          remoteHostId: null, deviceLinkDeviceId: null, patchState: vi.fn(),
          onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );
    expect(await screen.findByText(messageKey)).toBeTruthy();
  });

  it.each([
    ['{"status":401,"error":"Unauthorized: token expired"}', 'credentialInvalid'],
    ['{"status":400,"error":"Invalid model name grok-4.6"}', 'modelInvalid'],
  ])('classifies provider errors and keeps raw JSON collapsed', async (rawError, kind) => {
    currentDetail = {
      ...detail(''),
      status: 'failed',
      capabilities: { ...detail('').capabilities, viewFullTranscript: true },
      children: [{ id: 'child-1', role: 'worker', status: 'failed', error: rawError }],
    };
    const { container } = render(
      <SubagentsBody
        state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
        ctx={{
          tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
          remoteHostId: null, deviceLinkDeviceId: null, patchState: vi.fn(),
          onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );
    expect(await screen.findByText(`rightSidebar.subagents.errors.${kind}`)).toBeTruthy();
    expect(container.querySelector('[data-subagent-error-kind]')?.getAttribute('data-subagent-error-kind'))
      .toBe(kind);
    expect(screen.queryByTestId('session-assistant-message')).toBeNull();
    expect(screen.queryByText(rawError)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'chat.errorBanner.networkShowRaw' }));
    expect(screen.getByText(rawError)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'chat.errorBanner.networkHideRaw' }));
    expect(screen.queryByText(rawError)).toBeNull();
  });

  it('protects a completed child result and offers follow-up instead of steer', async () => {
    currentDetail = {
      ...detail('still wrapping up'),
      capabilities: { ...detail('unused').capabilities, viewFullTranscript: true, steer: true },
      children: [{
        id: 'child-1', role: 'worker', title: 'Completed generation', status: 'running',
        output: 'immutable completed result',
      }],
    };
    render(
      <SubagentsBody
        state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
        ctx={{
          tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
          remoteHostId: null, deviceLinkDeviceId: null, patchState: vi.fn(),
          onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );
    expect(await screen.findByText('immutable completed result')).toBeTruthy();
    expect(screen.queryByLabelText('rightSidebar.subagents.controlActions.steer')).toBeNull();
    expect(screen.getByLabelText('rightSidebar.subagents.controlActions.follow_up')).toBeTruthy();
    expect(
      screen.getByPlaceholderText('rightSidebar.subagents.composerPlaceholders.follow_up'),
    ).toBeTruthy();
    expect(screen.queryByText('rightSidebar.subagents.controlActions.follow_up')).toBeNull();
  });

  it.each([
    { platform: 'win32', modifierLabel: 'Ctrl+Enter' },
    { platform: 'darwin', modifierLabel: '⌘+Enter' },
  ] as const)(
    'updates the subagent composer send hint from Enter to $modifierLabel when switching to multiline in smart mode ($platform)',
    async ({ platform, modifierLabel }) => {
      localStorage.clear();
      _resetComposerSendShortcutPreferenceForTests();
      localStorage.setItem(COMPOSER_SEND_SHORTCUT_STORAGE_KEY, 'smart');
      Object.defineProperty(window, 'electronAPI', {
        configurable: true,
        value: {
          ...window.electronAPI,
          platform,
        },
      });
      currentDetail = {
        ...detail('still wrapping up'),
        capabilities: { ...detail('unused').capabilities, viewFullTranscript: true, steer: true },
        children: [{
          id: 'child-1', role: 'worker', title: 'Active worker', status: 'running',
        }],
      };
      try {
        render(
          <SubagentsBody
            state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
            ctx={{
              tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
              remoteHostId: null, deviceLinkDeviceId: null, patchState: vi.fn(),
              onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
            }}
          />,
        );
        const input = (await screen.findByLabelText(
          'rightSidebar.subagents.sendDirection',
        )) as HTMLTextAreaElement;

        fireEvent.change(input, { target: { value: 'Single line' } });
        expect(input.title).toBe('rightSidebar.subagents.sendShortcutHint Enter');

        fireEvent.change(input, { target: { value: 'Line 1\nLine 2' } });
        expect(input.title).toBe(`rightSidebar.subagents.sendShortcutHint ${modifierLabel}`);

        fireEvent.keyDown(input, { key: 'Enter' });
        expect(controlPiSubagent).not.toHaveBeenCalled();
        fireEvent.keyDown(
          input,
          platform === 'darwin' ? { key: 'Enter', metaKey: true } : { key: 'Enter', ctrlKey: true },
        );
        await waitFor(() => expect(controlPiSubagent).toHaveBeenCalledTimes(1));
      } finally {
        localStorage.clear();
        _resetComposerSendShortcutPreferenceForTests();
      }
    },
  );

  it.each(['claude-code', 'codex', 'pi'] as const)(
    'restores the supported read-only provider detail for a persisted %s selection',
    async (provider) => {
      currentDetail = {
        ...detail('legacy summary'),
        provider,
        description: 'legacy assignment',
        reasoningEffort: 'high',
        status: 'completed',
        capabilities: { ...detail('unused').capabilities, viewReturnedResult: true },
        returnedResult: 'legacy result',
        usage: { costUsd: 9.99 },
      };
      const { container } = render(
        <SubagentsBody
          state={{ selectedRunId: 'run-1', selectedProvider: provider }}
          ctx={{
            tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
            remoteHostId: null, deviceLinkDeviceId: null, patchState: vi.fn(),
            onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
          }}
        />,
      );
      expect(await screen.findByText('legacy assignment')).toBeTruthy();
      expect(screen.getByText('legacy result')).toBeTruthy();
      expect(Boolean(screen.queryByText('effortLevels.unknown'))).toBe(provider === 'pi');
      expect(container.querySelector('[data-subagent-detail-mode="legacy"]')).toBeTruthy();
      expect(screen.queryByLabelText('rightSidebar.subagents.sendDirection')).toBeNull();
    },
  );

  it('presents parallel PI children as separately selectable task conversations', async () => {
    currentDetail = {
      ...detail('batch summary'),
      status: 'completed',
      capabilities: { ...detail('unused').capabilities, viewFullTranscript: true, resume: true },
      children: [
        {
          id: 'child-1', role: 'scout', title: 'Inspect runtime', task: 'Inspect the runner',
          status: 'completed', output: 'Runtime findings', model: 'grok-4.6',
        },
        {
          id: 'child-2', role: 'reviewer', title: 'Review UI', task: 'Review the Session UI',
          status: 'completed', output: 'UI findings', model: 'gpt-5.5',
        },
      ],
    };
    render(
      <SubagentsBody
        state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
        ctx={{
          tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
          remoteHostId: null, deviceLinkDeviceId: null, patchState: vi.fn(),
          onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );

    expect(
      (await screen.findByRole('button', { name: 'rightSidebar.subagents.overview' }))
        .getAttribute('aria-pressed'),
    ).toBe('true');
    expect(screen.getByText('Inspect the runner')).toBeTruthy();
    expect(screen.getByText('Review the Session UI')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Inspect runtime' }));
    expect(screen.getByText('Runtime findings')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Review UI' }));
    expect(await screen.findByText('Review the Session UI')).toBeTruthy();
    expect(screen.getByText('UI findings')).toBeTruthy();
    expect(screen.queryByText('Runtime findings')).toBeNull();
  });

  it('keeps a resumed child\'s earlier generations in its conversation', async () => {
    currentDetail = {
      ...detail('unused'),
      status: 'completed',
      capabilities: { ...detail('unused').capabilities, viewFullTranscript: true },
      children: [{
        id: 'run-2-1',
        identityAliases: ['run-1-1'],
        role: 'scout',
        status: 'completed',
      }],
    };
    loadTranscript.mockResolvedValue({
      supported: true,
      entries: [
        entry({ id: 'e1', childId: 'run-1-1', role: 'parent', content: 'the original assignment' }),
        entry({ id: 'e2', childId: 'run-1-1', content: 'the first generation reply' }),
        entry({ id: 'e3', childId: 'run-2-1', role: 'parent', content: 'the follow-up' }),
        entry({ id: 'e4', childId: 'run-2-1', content: 'the resumed reply' }),
      ],
      tailCursor: 'cursor-1',
    });
    render(
      <SubagentsBody
        state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
        ctx={{
          tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
          remoteHostId: null, deviceLinkDeviceId: null, patchState: vi.fn(),
          onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );

    expect(await screen.findByText('the resumed reply')).toBeTruthy();
    expect(screen.getByText('the original assignment')).toBeTruthy();
    expect(screen.getByText('the first generation reply')).toBeTruthy();
    expect(screen.getByText('the follow-up')).toBeTruthy();
  });

  it('keeps two resumed siblings from picking up each other\'s generations', async () => {
    currentDetail = {
      ...detail('unused'),
      status: 'completed',
      capabilities: { ...detail('unused').capabilities, viewFullTranscript: true },
      children: [
        { id: 'run-2-1', identityAliases: ['run-1-1'], role: 'scout', title: 'Scout', status: 'completed' },
        { id: 'run-2-2', identityAliases: ['run-1-2'], role: 'reviewer', title: 'Reviewer', status: 'completed' },
      ],
    };
    loadTranscript.mockResolvedValue({
      supported: true,
      entries: [
        entry({ id: 'e1', childId: 'run-1-1', content: 'scout first generation' }),
        entry({ id: 'e2', childId: 'run-1-2', content: 'reviewer first generation' }),
        entry({ id: 'e3', childId: 'run-2-1', content: 'scout resumed' }),
        entry({ id: 'e4', childId: 'run-2-2', content: 'reviewer resumed' }),
      ],
      tailCursor: 'cursor-1',
    });
    render(
      <SubagentsBody
        state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
        ctx={{
          tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
          remoteHostId: null, deviceLinkDeviceId: null, patchState: vi.fn(),
          onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Scout' }));
    expect(await screen.findByText('scout first generation')).toBeTruthy();
    expect(screen.getByText('scout resumed')).toBeTruthy();
    expect(screen.queryByText('reviewer first generation')).toBeNull();
    expect(screen.queryByText('reviewer resumed')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Reviewer' }));
    expect(await screen.findByText('reviewer first generation')).toBeTruthy();
    expect(screen.getByText('reviewer resumed')).toBeTruthy();
    expect(screen.queryByText('scout first generation')).toBeNull();
  });

  it('keeps a chip selection pointed at the same child after that child is resumed', async () => {
    const beforeResume = {
      ...detail('unused'),
      status: 'completed' as const,
      capabilities: { ...detail('unused').capabilities, viewFullTranscript: true },
      children: [
        { id: 'run-1-1', role: 'scout', title: 'Scout', status: 'completed' as const },
        { id: 'run-1-2', role: 'reviewer', title: 'Reviewer', status: 'completed' as const },
      ],
    };
    currentDetail = beforeResume;
    loadTranscript.mockResolvedValue({
      supported: true,
      entries: [
        entry({ id: 'e1', childId: 'run-1-1', content: 'scout first generation' }),
        entry({ id: 'e2', childId: 'run-1-2', content: 'reviewer first generation' }),
        entry({ id: 'e3', childId: 'run-2-1', content: 'scout resumed' }),
      ],
      tailCursor: 'cursor-1',
    });
    render(
      <SubagentsBody
        state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
        ctx={{
          tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
          remoteHostId: null, deviceLinkDeviceId: null, patchState: vi.fn(),
          onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Scout' }));
    expect(await screen.findByText('scout first generation')).toBeTruthy();
    expect(screen.queryByText('reviewer first generation')).toBeNull();

    currentDetail = {
      ...beforeResume,
      children: [
        { id: 'run-2-1', identityAliases: ['run-1-1'], role: 'scout', title: 'Scout', status: 'completed' },
        { id: 'run-1-2', role: 'reviewer', title: 'Reviewer', status: 'completed' },
      ],
    };
    act(() => {
      onChanged(
        { sessionId: 'session-1', runId: 'run-1', created: false, firstForSession: false },
        OWNER_STAMP,
      );
    });

    expect(await screen.findByText('scout resumed')).toBeTruthy();
    expect(screen.getByText('scout first generation')).toBeTruthy();
    expect(screen.queryByText('reviewer first generation')).toBeNull();
    expect(screen.getByRole('button', { name: 'Scout' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: 'Reviewer' }).getAttribute('aria-pressed')).toBe('false');
  });

  it('falls back to the sole child when the selected one is no longer listed', async () => {
    const parallel = {
      ...detail('unused'),
      status: 'completed' as const,
      capabilities: { ...detail('unused').capabilities, viewFullTranscript: true },
      children: [
        { id: 'run-1-1', role: 'scout', title: 'Scout', status: 'completed' as const },
        { id: 'run-1-2', role: 'reviewer', title: 'Reviewer', status: 'completed' as const },
      ],
    };
    currentDetail = parallel;
    loadTranscript.mockResolvedValue({
      supported: true,
      entries: [
        entry({ id: 'e1', childId: 'run-1-1', content: 'scout first generation' }),
        entry({ id: 'e2', childId: 'run-1-2', content: 'reviewer first generation' }),
        entry({ id: 'e3', childId: 'run-2-1', content: 'scout resumed alone' }),
      ],
      tailCursor: 'cursor-1',
    });
    render(
      <SubagentsBody
        state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
        ctx={{
          tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
          remoteHostId: null, deviceLinkDeviceId: null, patchState: vi.fn(),
          onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Reviewer' }));
    expect(await screen.findByText('reviewer first generation')).toBeTruthy();

    currentDetail = {
      ...parallel,
      children: [
        { id: 'run-2-1', identityAliases: ['run-1-1'], role: 'scout', title: 'Scout', status: 'completed' },
      ],
    };
    act(() => {
      onChanged(
        { sessionId: 'session-1', runId: 'run-1', created: false, firstForSession: false },
        OWNER_STAMP,
      );
    });

    expect(await screen.findByText('scout resumed alone')).toBeTruthy();
    expect(screen.getByText('scout first generation')).toBeTruthy();
    expect(screen.queryByText('reviewer first generation')).toBeNull();
  });

  it('drops the waiting notice for a settled child while its siblings keep the run running', async () => {
    currentDetail = {
      ...detail('parallel running'),
      capabilities: { ...detail('unused').capabilities, viewFullTranscript: true, steer: true },
      children: [
        { id: 'child-1', role: 'scout', title: 'Scout', status: 'completed', output: 'scout done' },
        { id: 'child-2', role: 'reviewer', title: 'Reviewer', status: 'failed', error: 'reviewer blew up' },
        { id: 'child-3', role: 'worker', title: 'Worker', status: 'running' },
      ],
    };
    render(
      <SubagentsBody
        state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
        ctx={{
          tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
          remoteHostId: null, deviceLinkDeviceId: null, patchState: vi.fn(),
          onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );

    expect(await screen.findByText('rightSidebar.subagents.waitingForReply')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Scout' }));
    expect(screen.queryByText('rightSidebar.subagents.waitingForReply')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Reviewer' }));
    expect(screen.queryByText('rightSidebar.subagents.waitingForReply')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Worker' }));
    expect(screen.getByText('rightSidebar.subagents.waitingForReply')).toBeTruthy();
  });

  it('keeps child drafts separate and follows the standard composer send shortcut', async () => {
    currentDetail = {
      ...detail('parallel running'),
      capabilities: { ...detail('unused').capabilities, viewFullTranscript: true, steer: true },
      children: [
        { id: 'child-1', role: 'scout', title: 'Scout', status: 'running' },
        { id: 'child-2', role: 'reviewer', title: 'Reviewer', status: 'running' },
      ],
    };
    render(
      <SubagentsBody
        state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
        ctx={{
          tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
          remoteHostId: null, deviceLinkDeviceId: null, patchState: vi.fn(),
          onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Scout' }));
    const scoutInput = screen.getByPlaceholderText('rightSidebar.subagents.composerPlaceholders.runningWithSteer');
    fireEvent.change(scoutInput, { target: { value: 'scout draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'Reviewer' }));
    const reviewerInput = screen.getByPlaceholderText('rightSidebar.subagents.composerPlaceholders.runningWithSteer');
    expect((reviewerInput as HTMLTextAreaElement).value).toBe('');
    fireEvent.change(reviewerInput, { target: { value: 'reviewer draft' } });
    fireEvent.keyDown(reviewerInput, { key: 'Enter', shiftKey: true });
    expect(controlPiSubagent).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Scout' }));
    const restoredScoutInput = screen.getByPlaceholderText('rightSidebar.subagents.composerPlaceholders.runningWithSteer');
    expect((restoredScoutInput as HTMLTextAreaElement).value).toBe('scout draft');
    fireEvent.keyDown(restoredScoutInput, { key: 'Enter' });
    await waitFor(() => {
      expect(controlPiSubagent).toHaveBeenCalledWith({
        sessionId: 'session-1', taskId: 'task-1', action: 'follow_up',
        message: 'scout draft', childId: 'child-1',
      });
    });
  });

  it('does not offer controls for a finished child while siblings are still running', async () => {
    currentDetail = {
      ...detail('parallel running'),
      capabilities: {
        ...detail('unused').capabilities,
        viewFullTranscript: true,
        steer: true,
        stop: true,
      },
      children: [
        { id: 'child-1', role: 'scout', title: 'Finished Scout', status: 'completed' },
        { id: 'child-2', role: 'reviewer', title: 'Running Reviewer', status: 'running' },
      ],
    };
    render(
      <SubagentsBody
        state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
        ctx={{
          tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
          remoteHostId: null, deviceLinkDeviceId: null, patchState: vi.fn(),
          onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Finished Scout' }));
    expect(screen.queryByPlaceholderText('rightSidebar.subagents.composerPlaceholders.runningWithSteer')).toBeNull();
    expect(screen.getByText('rightSidebar.subagents.childEndedControlHint')).toBeTruthy();
    expect(screen.queryByLabelText('chat.agentTask.stop')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Running Reviewer' }));
    expect(screen.getByPlaceholderText('rightSidebar.subagents.composerPlaceholders.runningWithSteer')).toBeTruthy();
    expect(screen.getByLabelText('chat.agentTask.stop')).toBeTruthy();
  });

  it('pages in a capability-advertised PI transcript without opening technical details', async () => {
    currentDetail = {
      ...detail('running'),
      capabilities: { ...detail('running').capabilities, viewFullTranscript: true },
    };
    loadTranscript.mockResolvedValueOnce({
      supported: true,
      entries: [{
        id: 'entry-1',
        sequence: 1,
        role: 'subagent',
        content: 'transcript answer',
        occurredAt: 300,
      }],
    });
    render(
      <SubagentsBody
        state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
        ctx={{
          tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
          remoteHostId: null, deviceLinkDeviceId: null, patchState: vi.fn(),
          onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );
    expect(await screen.findByText('transcript answer')).toBeTruthy();
    expect(loadTranscript).toHaveBeenCalledWith({
      sessionId: 'session-1', provider: 'pi', runIdOrAlias: 'run-1', limit: 200,
    });
  });

  it('follows nextCursor until the whole transcript is paged in', async () => {
    currentDetail = {
      ...detail('running'),
      capabilities: { ...detail('running').capabilities, viewFullTranscript: true },
    };
    loadTranscript
      .mockResolvedValueOnce({
        supported: true,
        entries: [entry({ id: 'entry-1', content: 'page one answer' })],
        nextCursor: 'cursor-2',
        tailCursor: 'cursor-2',
      })
      .mockResolvedValueOnce({
        supported: true,
        entries: [entry({ id: 'entry-2', content: 'page two answer' })],
        tailCursor: 'cursor-tail',
      });
    render(
      <SubagentsBody
        state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
        ctx={{
          tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
          remoteHostId: null, deviceLinkDeviceId: null, patchState: vi.fn(),
          onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );
    expect(await screen.findByText('page one answer')).toBeTruthy();
    expect(screen.getByText('page two answer')).toBeTruthy();
    expect(loadTranscript).toHaveBeenNthCalledWith(2, {
      sessionId: 'session-1', provider: 'pi', runIdOrAlias: 'run-1',
      limit: 200, cursor: 'cursor-2',
    });
  });

  it('still renders the durable result when the transcript holds no assistant reply', async () => {
    currentDetail = {
      ...detail('unused'),
      status: 'completed',
      capabilities: {
        ...detail('unused').capabilities,
        viewFullTranscript: true,
        viewReturnedResult: true,
      },
      returnedResult: 'durable completed result',
    };
    loadTranscript.mockResolvedValue({
      supported: true,
      entries: [
        entry({ id: 'entry-parent', role: 'parent', content: 'go and research' }),
        entry({
          id: 'entry-tool', role: 'tool', toolPhase: 'start',
          toolName: 'read', content: 'read a.txt',
        }),
      ],
      tailCursor: 'cursor-tail-1',
    });
    render(
      <SubagentsBody
        state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
        ctx={{
          tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
          remoteHostId: null, deviceLinkDeviceId: null, patchState: vi.fn(),
          onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );

    expect(await screen.findByText('durable completed result')).toBeTruthy();
    expect(await screen.findByText('go and research')).toBeTruthy();
    expect(screen.queryByText('rightSidebar.subagents.completedNoReply')).toBeNull();
  });

  it('shows the durable result when only an older generation carried a reply', async () => {
    currentDetail = {
      ...detail('unused'),
      status: 'completed',
      capabilities: {
        ...detail('unused').capabilities,
        viewFullTranscript: true,
        viewReturnedResult: true,
      },
      returnedResult: 'the resumed answer',
      children: [{
        id: 'run-2-1', identityAliases: ['run-1-1'], role: 'scout', status: 'completed',
        output: 'the resumed answer',
      }],
    };
    loadTranscript.mockResolvedValue({
      supported: true,
      entries: [
        entry({ id: 'e1', childId: 'run-1-1', role: 'parent', content: 'the original assignment' }),
        entry({ id: 'e2', childId: 'run-1-1', content: 'the first generation answer' }),
        entry({ id: 'e3', childId: 'run-2-1', role: 'parent', content: 'the follow-up' }),
        entry({
          id: 'e4', childId: 'run-2-1', role: 'tool', toolPhase: 'start',
          toolName: 'read', content: 'read b.txt',
        }),
      ],
      tailCursor: 'cursor-1',
    });
    render(
      <SubagentsBody
        state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
        ctx={{
          tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
          remoteHostId: null, deviceLinkDeviceId: null, patchState: vi.fn(),
          onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );

    expect(await screen.findByText('the follow-up')).toBeTruthy();
    expect(screen.getByText('the first generation answer')).toBeTruthy();
    expect(screen.getByText('read b.txt')).toBeTruthy();
    expect(screen.getByText('the resumed answer')).toBeTruthy();
    expect(screen.queryByText('rightSidebar.subagents.completedNoReply')).toBeNull();
  });

  it('shows the durable result when the transcript was truncated before the newest reply', async () => {
    currentDetail = {
      ...detail('unused'),
      status: 'completed',
      capabilities: {
        ...detail('unused').capabilities,
        viewFullTranscript: true,
        viewReturnedResult: true,
      },
      children: [{
        id: 'run-1-1', role: 'scout', status: 'completed',
        output: 'the newest answer',
      }],
    };
    loadTranscript.mockResolvedValue({
      supported: true,
      entries: [
        entry({ id: 'e1', childId: 'run-1-1', content: 'the first answer' }),
        entry({
          id: 'e2', childId: 'run-1-1', role: 'system',
          content: 'Transcript storage limit reached.',
          systemEvent: { kind: 'transcript-truncated' },
        }),
      ],
      tailCursor: 'cursor-1',
    });
    render(
      <SubagentsBody
        state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
        ctx={{
          tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
          remoteHostId: null, deviceLinkDeviceId: null, patchState: vi.fn(),
          onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );

    expect(await screen.findByText('the first answer')).toBeTruthy();
    expect(screen.getByText('the newest answer')).toBeTruthy();
  });

  it('shows the durable result while the transcript tail is still unread', async () => {
    currentDetail = {
      ...detail('unused'),
      status: 'completed',
      capabilities: {
        ...detail('unused').capabilities,
        viewFullTranscript: true,
        viewReturnedResult: true,
      },
      children: [{
        id: 'run-1-1', role: 'scout', status: 'completed',
        output: 'the newest answer',
      }],
    };
    loadTranscript.mockResolvedValue({
      supported: true,
      entries: [entry({ id: 'e1', childId: 'run-1-1', content: 'the first answer' })],
      nextCursor: 'cursor-next',
      tailCursor: 'cursor-next',
    });
    render(
      <SubagentsBody
        state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
        ctx={{
          tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
          remoteHostId: null, deviceLinkDeviceId: null, patchState: vi.fn(),
          onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );

    expect((await screen.findAllByText('the first answer')).length).toBeGreaterThan(0);
    expect(screen.getByText('the newest answer')).toBeTruthy();
  });

  it('still suppresses the durable result once the current generation replies', async () => {
    currentDetail = {
      ...detail('unused'),
      status: 'completed',
      capabilities: {
        ...detail('unused').capabilities,
        viewFullTranscript: true,
        viewReturnedResult: true,
      },
      returnedResult: 'the resumed answer',
      children: [{
        id: 'run-2-1', identityAliases: ['run-1-1'], role: 'scout', status: 'completed',
        output: 'the resumed answer',
      }],
    };
    loadTranscript.mockResolvedValue({
      supported: true,
      entries: [
        entry({ id: 'e1', childId: 'run-1-1', content: 'the first generation answer' }),
        entry({ id: 'e2', childId: 'run-2-1', content: 'the resumed answer' }),
      ],
      tailCursor: 'cursor-1',
    });
    render(
      <SubagentsBody
        state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
        ctx={{
          tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
          remoteHostId: null, deviceLinkDeviceId: null, patchState: vi.fn(),
          onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );

    expect(await screen.findByText('the first generation answer')).toBeTruthy();
    expect(screen.getAllByText('the resumed answer')).toHaveLength(1);
  });

  it('counts a reply with no childId as the current generation', async () => {
    currentDetail = {
      ...detail('unused'),
      status: 'completed',
      capabilities: {
        ...detail('unused').capabilities,
        viewFullTranscript: true,
        viewReturnedResult: true,
      },
      returnedResult: 'durable copy of the answer',
      children: [{
        id: 'run-1-1', role: 'scout', status: 'completed',
        output: 'durable copy of the answer',
      }],
    };
    loadTranscript.mockResolvedValue({
      supported: true,
      entries: [entry({ id: 'e1', content: 'the only answer' })],
      tailCursor: 'cursor-1',
    });
    render(
      <SubagentsBody
        state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
        ctx={{
          tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
          remoteHostId: null, deviceLinkDeviceId: null, patchState: vi.fn(),
          onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );

    expect(await screen.findByText('the only answer')).toBeTruthy();
    expect(screen.queryByText('durable copy of the answer')).toBeNull();
    expect(screen.queryByText('rightSidebar.subagents.completedNoReply')).toBeNull();
  });

  it('reads the overview by every current child, not by one generation of one', async () => {
    currentDetail = {
      ...detail('unused'),
      status: 'completed',
      capabilities: {
        ...detail('unused').capabilities,
        viewFullTranscript: true,
        viewReturnedResult: true,
      },
      returnedResult: 'the batch result',
      children: [
        { id: 'run-2-1', identityAliases: ['run-1-1'], role: 'scout', title: 'Scout', status: 'completed' },
        { id: 'run-2-2', identityAliases: ['run-1-2'], role: 'reviewer', title: 'Reviewer', status: 'completed' },
      ],
    };
    loadTranscript.mockResolvedValue({
      supported: true,
      entries: [
        entry({ id: 'e1', childId: 'run-1-1', content: 'scout first generation answer' }),
        entry({ id: 'e2', childId: 'run-1-2', content: 'reviewer first generation answer' }),
      ],
      tailCursor: 'cursor-1',
    });
    render(
      <SubagentsBody
        state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
        ctx={{
          tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
          remoteHostId: null, deviceLinkDeviceId: null, patchState: vi.fn(),
          onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );

    expect(await screen.findByText('scout first generation answer')).toBeTruthy();
    expect(screen.getByText('reviewer first generation answer')).toBeTruthy();
    expect(screen.getByText('the batch result')).toBeTruthy();
  });

  it('does not render the result twice when the transcript already ends with it', async () => {
    currentDetail = {
      ...detail('unused'),
      status: 'completed',
      capabilities: {
        ...detail('unused').capabilities,
        viewFullTranscript: true,
        viewReturnedResult: true,
      },
      returnedResult: 'the final answer',
    };
    loadTranscript.mockResolvedValue({
      supported: true,
      entries: [
        entry({ id: 'entry-parent', role: 'parent', content: 'go and research' }),
        entry({ id: 'entry-answer', content: 'the final answer' }),
      ],
      tailCursor: 'cursor-tail-1',
    });
    render(
      <SubagentsBody
        state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
        ctx={{
          tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
          remoteHostId: null, deviceLinkDeviceId: null, patchState: vi.fn(),
          onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );

    expect(await screen.findByText('the final answer')).toBeTruthy();
    expect(screen.getAllByText('the final answer')).toHaveLength(1);
  });

  it('keeps the missing-reply notice when neither the transcript nor the record has one', async () => {
    currentDetail = {
      ...detail(''),
      status: 'completed',
      summary: '',
      capabilities: { ...detail('unused').capabilities, viewFullTranscript: true },
    };
    loadTranscript.mockResolvedValue({
      supported: true,
      entries: [
        entry({
          id: 'entry-tool', role: 'tool', toolPhase: 'start',
          toolName: 'read', content: 'read a.txt',
        }),
      ],
      tailCursor: 'cursor-tail-1',
    });
    render(
      <SubagentsBody
        state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
        ctx={{
          tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
          remoteHostId: null, deviceLinkDeviceId: null, patchState: vi.fn(),
          onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );

    expect(await screen.findByText('rightSidebar.subagents.completedNoReply')).toBeTruthy();
  });

  it('reloads a revised Claude transcript from the first page and skips unchanged history', async () => {
    currentDetail = {
      ...detail('running'), provider: 'claude-code', transcriptRevision: 'before',
      capabilities: { ...detail('running').capabilities, viewFullTranscript: true },
    };
    loadTranscript.mockResolvedValueOnce({
      supported: true, entries: [entry({ id: 'e1', content: 'Old summary' })], tailCursor: '5',
    }).mockResolvedValueOnce({
      supported: true, entries: [entry({ id: 'e1', content: 'Completed output' })], tailCursor: '5',
    });
    render(<SubagentsBody state={{ selectedRunId: 'run-1', selectedProvider: 'claude-code' }}
      ctx={{
        tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace', remoteHostId: null,
        deviceLinkDeviceId: null, patchState: vi.fn(), onVisibilityChange: vi.fn(),
        setCloseInterceptor: vi.fn(() => () => undefined),
      }} />);
    expect(await screen.findByText('Old summary')).toBeTruthy();
    const changed = () => act(() => onChanged({
      sessionId: 'session-1', runId: 'run-1', created: false, firstForSession: false,
    }, OWNER_STAMP));
    const initialDetailReads = loadDetail.mock.calls.length;
    changed();
    await waitFor(() => expect(loadDetail.mock.calls.length).toBeGreaterThan(initialDetailReads));
    expect(loadTranscript).toHaveBeenCalledTimes(1);
    currentDetail = { ...currentDetail, transcriptRevision: 'after' };
    changed();
    expect(await screen.findByText('Completed output')).toBeTruthy();
    expect(screen.queryByText('Old summary')).toBeNull();
    expect(loadTranscript).toHaveBeenNthCalledWith(2, {
      sessionId: 'session-1', provider: 'claude-code', runIdOrAlias: 'run-1', limit: 200,
    });
  });

  it('appends from tailCursor after a change instead of duplicating entries', async () => {
    currentDetail = {
      ...detail('running'),
      capabilities: { ...detail('running').capabilities, viewFullTranscript: true },
    };
    loadTranscript
      .mockResolvedValueOnce({
        supported: true,
        entries: [entry({ id: 'entry-1', content: 'first answer' })],
        tailCursor: 'cursor-tail-1',
      })
      .mockResolvedValueOnce({
        supported: true,
        entries: [
          entry({ id: 'entry-1', content: 'first answer' }),
          entry({ id: 'entry-2', content: 'appended answer' }),
        ],
        tailCursor: 'cursor-tail-2',
      });
    render(
      <SubagentsBody
        state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
        ctx={{
          tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
          remoteHostId: null, deviceLinkDeviceId: null, patchState: vi.fn(),
          onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );
    expect(await screen.findByText('first answer')).toBeTruthy();

    act(() => {
      onChanged({
        sessionId: 'session-1', runId: 'run-1', created: false, firstForSession: false,
      }, OWNER_STAMP);
    });

    expect(await screen.findByText('appended answer')).toBeTruthy();
    expect(loadTranscript).toHaveBeenNthCalledWith(2, {
      sessionId: 'session-1', provider: 'pi', runIdOrAlias: 'run-1',
      limit: 200, cursor: 'cursor-tail-1',
    });
    expect(screen.getAllByText('first answer')).toHaveLength(1);
  });

  it('recovers with a full re-read after a tail read fails', async () => {
    currentDetail = {
      ...detail('running'),
      capabilities: { ...detail('running').capabilities, viewFullTranscript: true },
    };
    loadTranscript
      .mockResolvedValueOnce({
        supported: true,
        entries: [entry({ id: 'entry-1', content: 'first answer' })],
        tailCursor: 'cursor-tail-1',
      })
      .mockRejectedValueOnce(new Error('PI Subagent transcript cursor exceeds file size'))
      .mockResolvedValueOnce({
        supported: true,
        entries: [
          entry({ id: 'entry-1', content: 'first answer' }),
          entry({ id: 'entry-2', content: 'recovered answer' }),
        ],
        tailCursor: 'cursor-tail-2',
      });
    render(
      <SubagentsBody
        state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
        ctx={{
          tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
          remoteHostId: null, deviceLinkDeviceId: null, patchState: vi.fn(),
          onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );
    expect(await screen.findByText('first answer')).toBeTruthy();

    act(() => {
      onChanged({
        sessionId: 'session-1', runId: 'run-1', created: false, firstForSession: false,
      }, OWNER_STAMP);
    });
    await waitFor(() => expect(loadTranscript).toHaveBeenCalledTimes(2));
    expect(loadTranscript).toHaveBeenNthCalledWith(2, {
      sessionId: 'session-1', provider: 'pi', runIdOrAlias: 'run-1',
      limit: 200, cursor: 'cursor-tail-1',
    });

    act(() => {
      onChanged({
        sessionId: 'session-1', runId: 'run-1', created: false, firstForSession: false,
      }, OWNER_STAMP);
    });
    expect(await screen.findByText('recovered answer')).toBeTruthy();
    expect(loadTranscript).toHaveBeenNthCalledWith(3, {
      sessionId: 'session-1', provider: 'pi', runIdOrAlias: 'run-1', limit: 200,
    });
    expect(screen.getAllByText('first answer')).toHaveLength(1);
  });

  it('renders the transcript as a conversation of user, assistant and tool cards', async () => {
    currentDetail = {
      ...detail('running'),
      capabilities: { ...detail('running').capabilities, viewFullTranscript: true },
    };
    loadTranscript.mockResolvedValueOnce({
      supported: true,
      entries: [
        entry({ id: 'e-1', role: 'parent', content: 'do the research' }),
        entry({
          id: 'e-2', role: 'tool', content: 'read(/tmp/a.ts)', toolName: 'read',
          toolCallId: 'call-1', toolPhase: 'start', toolInputJson: '{"file_path":"/tmp/a.ts"}',
        }),
        entry({
          id: 'e-3', role: 'tool', content: 'file body', toolCallId: 'call-1',
          toolPhase: 'end', isError: false,
        }),
        entry({ id: 'e-4', role: 'system', content: 'raw runner noise' }),
        entry({ id: 'e-5', role: 'subagent', content: 'here is the answer' }),
        entry({
          id: 'e-6', role: 'parent', content: 'also check b', controlAction: 'steer',
        }),
      ],
    });
    const { container } = render(
      <SubagentsBody
        state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
        ctx={{
          tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
          remoteHostId: null, deviceLinkDeviceId: null, patchState: vi.fn(),
          onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );

    expect(await screen.findByText('do the research')).toBeTruthy();
    const stream = [...container.querySelectorAll(
      '[data-testid="session-user-message"],[data-testid="session-assistant-message"],[data-subagent-tool-card]',
    )].map((node) => node.textContent);
    expect(stream).toEqual([
      'do the research',
      'read(/tmp/a.ts)',
      'here is the answer',
      'also check b',
    ]);

    expect(screen.getByText('rightSidebar.subagents.controlBadges.steer')).toBeTruthy();
    expect(container.querySelectorAll('[data-subagent-tool-card]')).toHaveLength(1);
    expect(container.querySelector('[data-subagent-tool-card]')?.getAttribute('data-subagent-tool-card'))
      .toBe('done');
    expect(screen.queryByText('file body')).toBeNull();
    fireEvent.click(screen.getByText('read(/tmp/a.ts)'));
    expect(await screen.findByText('file body')).toBeTruthy();

    expect(screen.queryByText('raw runner noise')).toBeNull();
    fireEvent.click(screen.getByText('rightSidebar.subagents.technicalDetails'));
    expect(screen.getByText('raw runner noise')).toBeTruthy();
  });

  it('keeps an unfinished tool call in its running state', async () => {
    currentDetail = {
      ...detail('running'),
      capabilities: { ...detail('running').capabilities, viewFullTranscript: true },
    };
    loadTranscript.mockResolvedValueOnce({
      supported: true,
      entries: [entry({
        id: 'e-1', role: 'tool', content: 'bash(pnpm test)', toolName: 'bash',
        toolCallId: 'call-1', toolPhase: 'start',
      })],
    });
    const { container } = render(
      <SubagentsBody
        state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
        ctx={{
          tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
          remoteHostId: null, deviceLinkDeviceId: null, patchState: vi.fn(),
          onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );
    expect(await screen.findByText('bash(pnpm test)')).toBeTruthy();
    expect(container.querySelector('[data-subagent-tool-card]')?.getAttribute('data-subagent-tool-card'))
      .toBe('running');
  });

  it('falls back to the assignment and returned result when no transcript exists', async () => {
    currentDetail = {
      ...detail('legacy summary'),
      status: 'completed',
      description: 'assigned work',
      returnedResult: 'archived result',
      capabilities: {
        ...detail('unused').capabilities,
        viewReturnedResult: true,
        viewFullTranscript: true,
      },
    };
    loadTranscript.mockResolvedValueOnce({ supported: true, entries: [], tailCursor: 'tail' });
    const { container } = render(
      <SubagentsBody
        state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
        ctx={{
          tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
          remoteHostId: null, deviceLinkDeviceId: null, patchState: vi.fn(),
          onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );
    expect((await screen.findByTestId('session-user-message')).textContent).toContain('assigned work');
    expect(screen.getByTestId('session-assistant-message').textContent).toContain('archived result');
    expect(container.querySelectorAll('[data-subagent-tool-card]')).toHaveLength(0);
  });

  it('does not let a late transcript from the previous run overwrite the selected run', async () => {
    let resolveFirst!: (response: SubagentTranscriptPageResponse) => void;
    const firstResponse = new Promise<SubagentTranscriptPageResponse>((resolve) => {
      resolveFirst = resolve;
    });
    currentDetail = {
      ...detail('first run'),
      capabilities: { ...detail('first run').capabilities, viewFullTranscript: true },
    };
    loadTranscript
      .mockImplementationOnce(() => firstResponse)
      .mockResolvedValueOnce({
        supported: true,
        entries: [{
          id: 'entry-2', sequence: 2, role: 'subagent', content: 'second transcript', occurredAt: 400,
        }],
      });
    const ctx = {
      tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
      remoteHostId: null, deviceLinkDeviceId: null, patchState: vi.fn(),
      onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
    };
    const view = render(
      <SubagentsBody state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }} ctx={ctx} />,
    );
    await screen.findByText('rightSidebar.subagents.technicalDetails');
    await waitFor(() => expect(loadTranscript).toHaveBeenCalledTimes(1));

    currentDetail = {
      ...detail('second run'),
      id: 'run-2',
      logicalAgentId: 'task-2',
      parentToolUseId: 'task-2',
      identityAliases: ['task-2'],
      capabilities: { ...detail('second run').capabilities, viewFullTranscript: true },
    };
    view.rerender(
      <SubagentsBody state={{ selectedRunId: 'run-2', selectedProvider: 'pi' }} ctx={ctx} />,
    );
    await screen.findByText('second run');
    expect(await screen.findByText('second transcript')).toBeTruthy();

    await act(async () => {
      resolveFirst({
        supported: true,
        entries: [{
          id: 'entry-1', sequence: 1, role: 'subagent', content: 'stale first transcript', occurredAt: 300,
        }],
      });
      await firstResponse;
    });
    expect(screen.queryByText('stale first transcript')).toBeNull();
    expect(screen.getByText('second transcript')).toBeTruthy();
  });

  it('hides the previous run while a newly selected detail is still loading', async () => {
    currentDetail = {
      ...detail('first controllable run'),
      capabilities: { ...detail('unused').capabilities, viewFullTranscript: true, steer: true },
    };
    const ctx = {
      tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
      remoteHostId: null, deviceLinkDeviceId: null, patchState: vi.fn(),
      onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
    };
    const view = render(
      <SubagentsBody state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }} ctx={ctx} />,
    );
    await screen.findByText('first controllable run');

    let resolveSecond!: (response: { supported: true; run: SubagentRunDetail }) => void;
    loadDetail.mockImplementationOnce(() => new Promise((resolve) => {
      resolveSecond = resolve;
    }));
    currentDetail = {
      ...detail('second run'),
      id: 'run-2',
      logicalAgentId: 'task-2',
      parentToolUseId: 'task-2',
      identityAliases: ['task-2'],
    };
    view.rerender(
      <SubagentsBody state={{ selectedRunId: 'run-2', selectedProvider: 'pi' }} ctx={ctx} />,
    );

    await waitFor(() => expect(screen.queryByText('first controllable run')).toBeNull());
    expect(screen.queryByLabelText('rightSidebar.subagents.controlActions.steer')).toBeNull();

    await act(async () => {
      resolveSecond({ supported: true, run: currentDetail! });
    });
    expect(await screen.findByText('second run')).toBeTruthy();
  });

  it('re-reads the whole transcript after a change when the host reports no tailCursor', async () => {
    currentDetail = {
      ...detail('running'),
      capabilities: { ...detail('running').capabilities, viewFullTranscript: true },
    };
    loadTranscript
      .mockResolvedValueOnce({
        supported: true,
        entries: [{ id: 'entry-1', sequence: 1, role: 'subagent', content: 'before refresh', occurredAt: 300 }],
      })
      .mockResolvedValueOnce({
        supported: true,
        entries: [{ id: 'entry-2', sequence: 2, role: 'subagent', content: 'after refresh', occurredAt: 400 }],
      });
    render(
      <SubagentsBody
        state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
        ctx={{
          tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
          remoteHostId: null, deviceLinkDeviceId: null, patchState: vi.fn(),
          onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );
    expect(await screen.findByText('before refresh')).toBeTruthy();

    act(() => {
      onChanged({
        sessionId: 'session-1', runId: 'run-1', created: false, firstForSession: false,
      }, OWNER_STAMP);
    });
    expect(await screen.findByText('after refresh')).toBeTruthy();
    expect(loadTranscript).toHaveBeenCalledTimes(2);
    expect(loadTranscript).toHaveBeenNthCalledWith(2, {
      sessionId: 'session-1', provider: 'pi', runIdOrAlias: 'run-1', limit: 200,
    });
    expect(screen.queryByText('before refresh')).toBeNull();
  });

  it('steers a capability-advertised PI run', async () => {
    currentDetail = {
      ...detail('running'),
      capabilities: {
        ...detail('running').capabilities,
        viewFullTranscript: true,
        steer: true,
      },
    };
    render(
      <SubagentsBody
        state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
        ctx={{
          tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
          remoteHostId: null, deviceLinkDeviceId: null, patchState: vi.fn(),
          onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );
    const input = await screen.findByPlaceholderText('rightSidebar.subagents.composerPlaceholders.runningWithSteer');
    fireEvent.change(input, { target: { value: 'check the fallback too' } });
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
    await waitFor(() => {
      expect(controlPiSubagent).toHaveBeenCalledWith({
        sessionId: 'session-1', taskId: 'task-1', action: 'steer',
        message: 'check the fallback too',
      });
    });
    expect(screen.getByLabelText('rightSidebar.subagents.controlActions.follow_up')).toBeTruthy();
  });

  describe.each([null, 'device-1'])('child composer readiness (device=%s)', (deviceLinkDeviceId) => {
    it.each([
      { resultReady: false, output: 'Checking with a tool', expectedAction: 'steer' },
      { resultReady: true, output: 'Final answer', expectedAction: 'follow_up' },
      { resultReady: true, output: '', expectedAction: 'follow_up' },
      { resultReady: undefined, output: 'Legacy answer', expectedAction: 'follow_up' },
      { resultReady: undefined, output: '', expectedAction: 'steer' },
    ])('routes modifier send to $expectedAction with readiness=$resultReady and output="$output"', async ({ resultReady, output, expectedAction }) => {
      currentDetail = {
        ...detail('running'),
        capabilities: { ...detail('running').capabilities, viewFullTranscript: true, steer: true },
        children: [{
          id: 'child-1', role: 'worker', status: 'running', output,
          ...(resultReady === undefined ? {} : { resultReady }),
        }],
      };
      render(
        <SubagentsBody
          state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
          ctx={{
            tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
            remoteHostId: null, deviceLinkDeviceId, patchState: vi.fn(),
            onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
          }}
        />,
      );
      const input = await screen.findByPlaceholderText(expectedAction === 'steer'
        ? 'rightSidebar.subagents.composerPlaceholders.runningWithSteer'
        : 'rightSidebar.subagents.composerPlaceholders.follow_up');
      const expectControl = async (action: string, message: string) => {
        const request = { sessionId: 'session-1', taskId: 'task-1', childId: 'child-1', action, message };
        await waitFor(() => {
          if (deviceLinkDeviceId) {
            expect(deviceInvoke).toHaveBeenCalledWith(deviceLinkDeviceId, 'maker:pi-subagent:control', [request]);
            expect(controlPiSubagent).not.toHaveBeenCalled();
          } else {
            expect(controlPiSubagent).toHaveBeenCalledWith(request);
          }
        });
        await waitFor(() => expect((input as HTMLTextAreaElement).value).toBe(''));
      };
      fireEvent.change(input, { target: { value: 'Use the corrected target' } });
      fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
      await expectControl(expectedAction, 'Use the corrected target');
      fireEvent.change(input, { target: { value: 'Then verify the result' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      await expectControl('follow_up', 'Then verify the result');
    });
  });

  it('dispatches a follow-up automatically once the child has settled output', async () => {
    currentDetail = {
      ...detail('running'),
      capabilities: { ...detail('running').capabilities, viewFullTranscript: true, steer: true },
      children: [{
        id: 'child-1', role: 'worker', title: 'Worker', status: 'running',
        output: 'settled reply',
      }],
    };
    render(
      <SubagentsBody
        state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
        ctx={{
          tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
          remoteHostId: null, deviceLinkDeviceId: null, patchState: vi.fn(),
          onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );
    const input = await screen.findByPlaceholderText(
      'rightSidebar.subagents.composerPlaceholders.follow_up',
    );
    fireEvent.change(input, { target: { value: 'run the final verification' } });
    fireEvent.click(screen.getByLabelText('rightSidebar.subagents.controlActions.follow_up'));
    await waitFor(() => {
      expect(controlPiSubagent).toHaveBeenCalledWith({
        sessionId: 'session-1', taskId: 'task-1', action: 'follow_up',
        message: 'run the final verification', childId: 'child-1',
      });
    });
  });

  it('dispatches resume when composing into a finished run', async () => {
    currentDetail = {
      ...detail('finished summary'),
      status: 'completed',
      capabilities: {
        ...detail('unused').capabilities,
        viewFullTranscript: true,
        resume: true,
      },
      returnedResult: 'finished result',
    };
    render(
      <SubagentsBody
        state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
        ctx={{
          tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
          remoteHostId: null, deviceLinkDeviceId: null, patchState: vi.fn(),
          onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );
    const input = await screen.findByPlaceholderText(
      'rightSidebar.subagents.composerPlaceholders.resume',
    );
    fireEvent.change(input, { target: { value: 'pick this back up' } });
    fireEvent.click(screen.getByLabelText('rightSidebar.subagents.controlActions.resume'));
    await waitFor(() => {
      expect(controlPiSubagent).toHaveBeenCalledWith({
        sessionId: 'session-1', taskId: 'task-1', action: 'resume',
        message: 'pick this back up',
      });
    });
  });

  it('stops a capability-advertised run with its logical task id', async () => {
    currentDetail = {
      ...detail('running durable task'),
      logicalAgentId: 'durable-run-id',
      parentToolUseId: 'task-1',
      capabilities: {
        ...detail('unused').capabilities,
        viewFullTranscript: true,
        stop: true,
      },
    };
    render(
      <SubagentsBody
        state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
        ctx={{
          tabId: 'tab-1',
          sessionId: 'session-1',
          workdir: '/workspace',
          remoteHostId: null,
          deviceLinkDeviceId: null,
          patchState: vi.fn(),
          onVisibilityChange: vi.fn(),
          setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );

    await screen.findByText('running durable task');
    fireEvent.click(screen.getByLabelText('chat.agentTask.stop'));
    await waitFor(() => {
      expect(stopAgentTask).toHaveBeenCalledWith('session-1', 'task-1');
    });
  });

  it('routes remote PI stop through the PI-only control channel', async () => {
    currentDetail = {
      ...detail('remote durable task'),
      capabilities: { ...detail('unused').capabilities, viewFullTranscript: true, stop: true },
    };
    render(
      <SubagentsBody
        state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
        ctx={{
          tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
          remoteHostId: null, deviceLinkDeviceId: 'device-1', patchState: vi.fn(),
          onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );

    await screen.findByText('remote durable task');
    fireEvent.click(screen.getByLabelText('chat.agentTask.stop'));
    await waitFor(() => {
      expect(deviceInvoke).toHaveBeenCalledWith(
        'device-1',
        'maker:pi-subagent:control',
        [{ sessionId: 'session-1', taskId: 'task-1', action: 'stop' }],
      );
    });
    expect(stopAgentTask).not.toHaveBeenCalled();
  });

  it.each([
    ['CHANNEL_NOT_ALLOWED', 'commands.toast.remoteUnsupported'],
    ['DEVICE_LINK_CHANNEL_NOT_ALLOWED', 'commands.toast.remoteUnsupported'],
    ['UNSUPPORTED_CAPABILITY', 'rightSidebar.subagents.controlFailed'],
  ] as const)(
    'explains remote Pi control refusal (%s) without clearing the draft', async (code, notice) => {
      currentDetail = { ...detail('still running'),
        capabilities: { ...detail('unused').capabilities, viewFullTranscript: true, steer: true, stop: true } };
      deviceInvoke.mockImplementation(async (_deviceId, channel) => {
        if (channel === 'maker:pi-subagent:control') throw new Error(`[${code}] unavailable`);
        return defaultDeviceInvoke(_deviceId, channel);
      });
      render(<SubagentsBody state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }} ctx={{
        tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace', remoteHostId: null,
        deviceLinkDeviceId: 'device-1', patchState: vi.fn(), onVisibilityChange: vi.fn(),
        setCloseInterceptor: vi.fn(() => () => undefined),
      }} />);
      const input = await screen.findByPlaceholderText('rightSidebar.subagents.composerPlaceholders.runningWithSteer');
      fireEvent.change(input, { target: { value: 'keep this draft' } });
      fireEvent.click(screen.getByLabelText('rightSidebar.subagents.controlActions.follow_up'));
      expect((await screen.findByRole('alert')).textContent).toBe(notice);
      expect((input as HTMLTextAreaElement).value).toBe('keep this draft');
      expect(screen.getByText(/chat.agentTask.status.running · Pi/)).toBeTruthy();
    },
  );

  it.each(['CHANNEL_NOT_ALLOWED', 'DEVICE_LINK_CHANNEL_NOT_ALLOWED'])(
    'explains old Host Pi stop refusal (%s) and keeps the run retryable', async code => {
      currentDetail = { ...detail('still running'),
        capabilities: { ...detail('unused').capabilities, viewFullTranscript: true, stop: true } };
      deviceInvoke.mockImplementation(async (_deviceId, channel) => {
        if (channel === 'maker:pi-subagent:control') throw new Error(`[${code}] unavailable`);
        return defaultDeviceInvoke(_deviceId, channel);
      });
      render(<SubagentsBody state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }} ctx={{
        tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace', remoteHostId: null,
        deviceLinkDeviceId: 'device-1', patchState: vi.fn(), onVisibilityChange: vi.fn(),
        setCloseInterceptor: vi.fn(() => () => undefined),
      }} />);
      await screen.findByText('still running');
      fireEvent.click(screen.getByLabelText('chat.agentTask.stop'));
      await waitFor(() => expect(toast.warning).toHaveBeenCalledWith('chat.backgroundActivity.remoteStopUnsupported'));
      expect(screen.getByText(/chat.agentTask.status.running · Pi/)).toBeTruthy();
      await waitFor(() => expect((screen.getByLabelText('chat.agentTask.stop') as HTMLButtonElement).disabled).toBe(false));
    },
  );

  it('removes stale list and detail content after a session boundary invalidation', async () => {
    render(
      <SubagentsBody
        state={{ selectedRunId: 'run-1', selectedProvider: 'pi' }}
        ctx={{
          tabId: 'tab-1',
          sessionId: 'session-1',
          workdir: '/workspace',
          remoteHostId: null,
          deviceLinkDeviceId: null,
          patchState: vi.fn(),
          onVisibilityChange: vi.fn(),
          setCloseInterceptor: vi.fn(() => () => undefined),
        }}
      />,
    );

    await screen.findByText('initial progress');
    currentDetail = null;

    act(() => {
      onChanged(
        {
          sessionId: 'session-1',
          runId: null,
          created: false,
          firstForSession: false,
        },
        OWNER_STAMP,
      );
    });

    await waitFor(() => {
      expect(screen.queryByText('initial progress')).toBeNull();
      expect(list).toHaveBeenCalledTimes(2);
    });
  });

  const deletionListContext = {
    tabId: 'tab-1', sessionId: 'session-1', workdir: '/workspace',
    remoteHostId: null, deviceLinkDeviceId: null, patchState: vi.fn(),
    onVisibilityChange: vi.fn(), setCloseInterceptor: vi.fn(() => () => undefined),
  };
  const listSelection = { selectedRunId: null, selectedProvider: null };
  const targetRun = {
    ...detail('deleted reply'), status: 'failed' as const, title: 'Target failed run', startedAt: 300,
  };
  const adjacentRun = {
    ...targetRun, id: 'run-2', title: 'Adjacent round run', parentToolUseId: 'task-2', startedAt: 200,
  };
  const parentlessRun = {
    ...targetRun, id: 'run-legacy', title: 'Legacy parentless run', parentToolUseId: undefined, startedAt: 100,
  };
  const deletion = { sessionId: 'session-1', clientId: 'assistant-deleted' };
  const runChange = { sessionId: 'session-1', runId: 'run-2', created: false, firstForSession: false };

  it('silently refreshes after a Host message deletion and coalesces the accompanying run change', async () => {
    vi.useFakeTimers();
    try {
      list.mockResolvedValueOnce({ supported: true, runs: [targetRun, adjacentRun, parentlessRun] });
      list.mockResolvedValueOnce({ supported: true, runs: [adjacentRun, parentlessRun] });
      list.mockResolvedValueOnce({ supported: true, runs: [parentlessRun] });
      render(<SubagentsBody state={listSelection} ctx={deletionListContext} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(screen.getByText('Target failed run')).toBeTruthy();

      await act(async () => {
        onDeleted({ ...deletion, sessionId: 'another-session' }, OWNER_STAMP);
        onDeleted(deletion, { ...OWNER_STAMP, ownerGeneration: 0 });
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(list).toHaveBeenCalledTimes(1);

      act(() => onDeleted(deletion));
      expect(screen.getByText('Target failed run')).toBeTruthy();
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      expect(list).toHaveBeenCalledTimes(2);
      expect(screen.queryByText('Target failed run')).toBeNull();
      expect(screen.getByText('Adjacent round run')).toBeTruthy();
      expect(screen.getByText('Legacy parentless run')).toBeTruthy();

      await act(async () => {
        onChanged(runChange, OWNER_STAMP);
        onDeleted({ ...deletion, clientId: 'assistant-adjacent' }, OWNER_STAMP);
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(list).toHaveBeenCalledTimes(3);
      expect(screen.queryByText('Adjacent round run')).toBeNull();
      expect(screen.getByText('Legacy parentless run')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not restore a deleted run when a stale append resolves after the refreshed first page', async () => {
    vi.useFakeTimers();
    try {
      const outdated = Promise.withResolvers<SubagentRunsListResponse>();
      list
        .mockResolvedValueOnce({ supported: true, runs: [targetRun, adjacentRun], nextCursor: 'old-page-2' })
        .mockImplementationOnce(() => outdated.promise)
        .mockResolvedValueOnce({ supported: true, runs: [adjacentRun] });
      render(<SubagentsBody state={listSelection} ctx={deletionListContext} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });

      fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.subagents.loadEarlier' }));
      expect(list).toHaveBeenNthCalledWith(2, { sessionId: 'session-1', cursor: 'old-page-2' });
      expect(screen.getByText('Target failed run')).toBeTruthy();

      await act(async () => {
        onDeleted(deletion, OWNER_STAMP);
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(list).toHaveBeenCalledTimes(3);
      expect(screen.queryByText('Target failed run')).toBeNull();

      await act(async () => outdated.resolve({ supported: true, runs: [targetRun, adjacentRun] }));
      expect(screen.queryByText('Target failed run')).toBeNull();
      expect(screen.getByText('Adjacent round run')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps loaded rows but blocks stale pagination until a deletion refresh returns its cursor', async () => {
    vi.useFakeTimers();
    try {
      const refreshedPage = Promise.withResolvers<SubagentRunsListResponse>();
      const earliestRun = { ...parentlessRun, id: 'run-earliest', title: 'Earliest run', startedAt: 50 };
      const loadEarlier = { name: 'rightSidebar.subagents.loadEarlier' };
      list
        .mockResolvedValueOnce({ supported: true, runs: [targetRun, adjacentRun], nextCursor: 'old-page-2' })
        .mockResolvedValueOnce({ supported: true, runs: [parentlessRun], nextCursor: 'old-page-3' })
        .mockImplementationOnce(() => refreshedPage.promise)
        .mockResolvedValueOnce({ supported: true, runs: [parentlessRun], nextCursor: 'new-page-3' })
        .mockResolvedValueOnce({ supported: true, runs: [earliestRun] });
      render(<SubagentsBody state={listSelection} ctx={deletionListContext} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      await act(async () => fireEvent.click(screen.getByRole('button', loadEarlier)));
      expect(list).toHaveBeenNthCalledWith(2, { sessionId: 'session-1', cursor: 'old-page-2' });
      const staleLoadEarlier = screen.getByRole('button', loadEarlier);

      await act(async () => {
        onDeleted(deletion, OWNER_STAMP);
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(list).toHaveBeenNthCalledWith(3, { sessionId: 'session-1' });
      expect(screen.getByText(targetRun.title)).toBeTruthy();
      expect(screen.getByText(parentlessRun.title)).toBeTruthy();
      await act(async () => fireEvent.click(staleLoadEarlier));
      expect(list).toHaveBeenCalledTimes(3);

      await act(async () => refreshedPage.resolve({ supported: true, runs: [adjacentRun], nextCursor: 'new-page-2' }));
      expect(screen.queryByText(targetRun.title)).toBeNull();
      await act(async () => fireEvent.click(screen.getByRole('button', loadEarlier)));
      expect(list).toHaveBeenNthCalledWith(4, { sessionId: 'session-1', cursor: 'new-page-2' });
      expect(screen.getByText(parentlessRun.title)).toBeTruthy();
      await act(async () => fireEvent.click(screen.getByRole('button', loadEarlier)));
      expect(list).toHaveBeenNthCalledWith(5, { sessionId: 'session-1', cursor: 'new-page-3' });
      expect(screen.getByText(adjacentRun.title)).toBeTruthy();
      expect(screen.getByText(parentlessRun.title)).toBeTruthy();
      expect(screen.getByText(earliestRun.title)).toBeTruthy();
      expect(screen.queryByRole('button', loadEarlier)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('applies a pending deletion page and coalesces ordinary changes into one trailing refresh', async () => {
    vi.useFakeTimers();
    try {
      const firstRefresh = Promise.withResolvers<SubagentRunsListResponse>();
      const trailingRefresh = Promise.withResolvers<SubagentRunsListResponse>();
      const finalRun = { ...adjacentRun, title: 'Updated adjacent run' };
      const loadEarlier = { name: 'rightSidebar.subagents.loadEarlier' };
      list
        .mockResolvedValueOnce({ supported: true, runs: [targetRun] })
        .mockImplementationOnce(() => firstRefresh.promise)
        .mockImplementationOnce(() => trailingRefresh.promise)
        .mockResolvedValueOnce({ supported: true, runs: [adjacentRun] });
      render(<SubagentsBody state={listSelection} ctx={deletionListContext} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });

      await act(async () => {
        onDeleted(deletion, OWNER_STAMP);
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(list).toHaveBeenCalledTimes(2);

      await act(async () => {
        onChanged(runChange, OWNER_STAMP);
        await vi.advanceTimersByTimeAsync(100);
        onChanged(runChange, OWNER_STAMP);
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(list).toHaveBeenCalledTimes(2);
      expect(screen.getByText(targetRun.title)).toBeTruthy();

      await act(async () => firstRefresh.resolve({ supported: true, runs: [adjacentRun], nextCursor: 'intermediate-page-2' }));
      expect(list).toHaveBeenNthCalledWith(3, { sessionId: 'session-1' });
      expect(screen.queryByText(targetRun.title)).toBeNull();
      expect(screen.getByText(adjacentRun.title)).toBeTruthy();
      expect(screen.getByRole('button', loadEarlier)).toBeTruthy();

      await act(async () => trailingRefresh.resolve({ supported: true, runs: [finalRun], nextCursor: 'final-page-2' }));
      expect(list).toHaveBeenCalledTimes(3);
      expect(screen.queryByText(adjacentRun.title)).toBeNull();
      expect(screen.getByText(finalRun.title)).toBeTruthy();
      await act(async () => fireEvent.click(screen.getByRole('button', loadEarlier)));
      expect(list).toHaveBeenNthCalledWith(4, { sessionId: 'session-1', cursor: 'final-page-2' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('loads older pages while ordinary run changes keep queuing first-page refreshes', async () => {
    vi.useFakeTimers();
    try {
      const firstRefresh = Promise.withResolvers<SubagentRunsListResponse>();
      const secondRefresh = Promise.withResolvers<SubagentRunsListResponse>();
      const thirdRefresh = Promise.withResolvers<SubagentRunsListResponse>();
      const olderPage = Promise.withResolvers<SubagentRunsListResponse>();
      const newestRun = { ...adjacentRun, startedAt: 400 };
      const outdatedRun = targetRun;
      const olderRun = { ...parentlessRun, startedAt: 200 };
      const retainedTailRun = { ...olderRun, id: 'run-tail', title: 'Retained tail run', startedAt: 150 };
      const earliestRun = { ...olderRun, id: 'run-earliest', title: 'Earliest run', startedAt: 100 };
      const updatedRun = { ...newestRun, title: 'Updated newest run' };
      const refreshedHead = { supported: true, runs: [updatedRun, olderRun], nextCursor: 'refreshed-page-2' };
      const loadEarlier = { name: 'rightSidebar.subagents.loadEarlier' };
      list
        .mockResolvedValueOnce({ supported: true, runs: [newestRun, outdatedRun], nextCursor: 'page-2' })
        .mockResolvedValueOnce({ supported: true, runs: [olderRun, retainedTailRun], nextCursor: 'page-3' })
        .mockImplementationOnce(() => firstRefresh.promise)
        .mockImplementationOnce(() => secondRefresh.promise)
        .mockImplementationOnce(() => olderPage.promise)
        .mockImplementationOnce(() => thirdRefresh.promise);
      render(<SubagentsBody state={listSelection} ctx={deletionListContext} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      await act(async () => fireEvent.click(screen.getByRole('button', loadEarlier)));
      expect(screen.getByText(outdatedRun.title)).toBeTruthy();
      expect(screen.getByText(retainedTailRun.title)).toBeTruthy();

      await act(async () => {
        onChanged(runChange, OWNER_STAMP);
        await vi.advanceTimersByTimeAsync(500);
        onChanged(runChange, OWNER_STAMP);
        await vi.advanceTimersByTimeAsync(300);
        firstRefresh.resolve(refreshedHead);
      });
      expect(list).toHaveBeenNthCalledWith(4, { sessionId: 'session-1' });
      expect(screen.getByText(updatedRun.title)).toBeTruthy();
      expect(screen.queryByText(outdatedRun.title)).toBeNull();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
        onChanged(runChange, OWNER_STAMP);
        await vi.advanceTimersByTimeAsync(50);
      });
      fireEvent.click(screen.getByRole('button', loadEarlier));
      expect(list).toHaveBeenNthCalledWith(5, { sessionId: 'session-1', cursor: 'page-3' });
      expect(screen.getByText(retainedTailRun.title)).toBeTruthy();

      await act(async () => secondRefresh.resolve(refreshedHead));
      expect(list).toHaveBeenNthCalledWith(6, { sessionId: 'session-1' });
      await act(async () => olderPage.resolve({ supported: true, runs: [earliestRun] }));
      expect(screen.getByText(retainedTailRun.title)).toBeTruthy();
      expect(screen.getByText(earliestRun.title)).toBeTruthy();

      await act(async () => thirdRefresh.resolve(refreshedHead));
      expect(screen.getByText(retainedTailRun.title)).toBeTruthy();
      expect(screen.getByText(earliestRun.title)).toBeTruthy();
      expect(screen.queryByRole('button', loadEarlier)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops a soft refresh and an append that were in flight when deletion arrived', async () => {
    vi.useFakeTimers();
    try {
      const softRefresh = Promise.withResolvers<SubagentRunsListResponse>();
      const staleAppend = Promise.withResolvers<SubagentRunsListResponse>();
      const deletionRefresh = Promise.withResolvers<SubagentRunsListResponse>();
      const staleRun = { ...targetRun, title: 'Outdated deleted run from first page' };
      const loadEarlier = { name: 'rightSidebar.subagents.loadEarlier' };
      list
        .mockResolvedValueOnce({ supported: true, runs: [targetRun], nextCursor: 'old-page-2' })
        .mockImplementationOnce(() => softRefresh.promise)
        .mockImplementationOnce(() => staleAppend.promise)
        .mockImplementationOnce(() => deletionRefresh.promise);
      render(<SubagentsBody state={listSelection} ctx={deletionListContext} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });

      await act(async () => {
        onChanged(runChange, OWNER_STAMP);
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(list).toHaveBeenNthCalledWith(2, { sessionId: 'session-1' });
      fireEvent.click(screen.getByRole('button', loadEarlier));
      expect(list).toHaveBeenNthCalledWith(3, { sessionId: 'session-1', cursor: 'old-page-2' });

      await act(async () => {
        onDeleted(deletion, OWNER_STAMP);
        softRefresh.resolve({ supported: true, runs: [staleRun], nextCursor: 'stale-page-2' });
        staleAppend.resolve({ supported: true, runs: [parentlessRun] });
      });
      expect(screen.getByText(targetRun.title)).toBeTruthy();
      expect(screen.queryByText(staleRun.title)).toBeNull();
      expect(screen.queryByText(parentlessRun.title)).toBeNull();

      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      expect(list).toHaveBeenNthCalledWith(4, { sessionId: 'session-1' });
      await act(async () => deletionRefresh.resolve({ supported: true, runs: [adjacentRun] }));
      expect(screen.queryByText(targetRun.title)).toBeNull();
      expect(screen.getByText(adjacentRun.title)).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['push', 'poll'] as const)('refreshes an older loaded run through %s without moving the tail cursor', async (trigger) => {
    vi.useFakeTimers();
    try {
      const refreshedOlderPage = Promise.withResolvers<SubagentRunsListResponse>();
      const olderRun = { ...adjacentRun, status: 'running' as const, title: 'Older run in progress' };
      const completedOlderRun = { ...olderRun, status: 'completed' as const, title: 'Older run finished' };
      const firstPage = { supported: true, runs: [targetRun], nextCursor: 'page-2' };
      const loadEarlier = { name: 'rightSidebar.subagents.loadEarlier' };
      list
        .mockResolvedValueOnce(firstPage)
        .mockResolvedValueOnce({ supported: true, runs: [olderRun], nextCursor: 'page-3' })
        .mockResolvedValueOnce(firstPage)
        .mockImplementationOnce(() => refreshedOlderPage.promise)
        .mockResolvedValueOnce({ supported: true, runs: [parentlessRun] });
      render(<SubagentsBody state={listSelection} ctx={deletionListContext} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      await act(async () => fireEvent.click(screen.getByRole('button', loadEarlier)));
      expect(screen.getByRole('button', { name: /chat\.agentTask\.status\.running.*Older run in progress/ })).toBeTruthy();

      await act(async () => {
        if (trigger === 'push') {
          onChanged({ ...runChange, runId: olderRun.id }, OWNER_STAMP);
          await vi.advanceTimersByTimeAsync(100);
        } else {
          await vi.advanceTimersByTimeAsync(4_000);
        }
      });
      expect(list).toHaveBeenNthCalledWith(3, { sessionId: 'session-1' });
      expect(list).toHaveBeenNthCalledWith(4, { sessionId: 'session-1', cursor: 'page-2' });
      expect(screen.getByText(targetRun.title)).toBeTruthy();
      expect(screen.getByText(olderRun.title)).toBeTruthy();

      await act(async () => refreshedOlderPage.resolve({
        supported: true, runs: [completedOlderRun], nextCursor: 'refresh-only-cursor',
      }));
      expect(screen.getByRole('button', { name: /chat\.agentTask\.status\.completed.*Older run finished/ })).toBeTruthy();
      expect(screen.queryByText(olderRun.title)).toBeNull();
      await act(async () => fireEvent.click(screen.getByRole('button', loadEarlier)));
      expect(list).toHaveBeenNthCalledWith(5, { sessionId: 'session-1', cursor: 'page-3' });
      expect(screen.getByText(parentlessRun.title)).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  describe('remote polling', () => {
    const ctx = { ...deletionListContext, deviceLinkDeviceId: 'device-1' };
    const selection = { selectedRunId: 'run-1', selectedProvider: 'pi' as const };
    const tick = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    let hide: (hidden: boolean) => void;
    let presence: (snapshot: { deviceId: string; online: boolean }) => void;
    let reopen: (event: { deviceId: string }) => void;
    beforeEach(() => {
      vi.useFakeTimers();
      hide = presence = reopen = () => undefined;
      Object.assign(window.electronAPI, {
        onWindowHiddenChange: (cb: typeof hide) => { hide = cb; },
      });
      Object.assign(window.electronAPI.deviceLink, {
        onPresenceChanged: (cb: typeof presence) => { presence = cb; },
        onPeerLinkReopened: (cb: typeof reopen) => { reopen = cb; },
      });
      remoteProjectsStore.setDeviceSessions('device-1', 'Desktop', []);
    });

    afterEach(() => {
      cleanup();
      resetPendingStopsForTest();
      vi.restoreAllMocks();
      vi.useRealTimers();
      unresponsiveDevicesStore.clearAll();
      remoteProjectsStore.clear();
    });

    it.each(['hidden', 'disconnected', 'offline', 'unresponsive'])('makes no calls for five minutes while %s', async reason => {
      render(<SubagentsBody state={{}} ctx={ctx} />);
      await tick();
      expect(deviceInvoke).toHaveBeenCalledOnce();
      function block(value: boolean) {
        if (reason === 'hidden') hide(value);
        if (reason === 'offline') presence({ deviceId: 'device-1', online: !value });
        if (reason === 'unresponsive') unresponsiveDevicesStore.apply('device-1', value);
        if (reason === 'disconnected') {
          if (value) remoteProjectsStore.markDeviceDisconnected('device-1');
          else remoteProjectsStore.setDeviceSessions('device-1', 'Desktop', []);
        }
      }
      act(() => block(true));
      await tick(300_000);
      expect(deviceInvoke).toHaveBeenCalledOnce();
      act(() => block(false));
      await tick();
      expect(deviceInvoke).toHaveBeenCalledTimes(2);
    });

    it('waits for assignment, document visibility, native visibility and breaker recovery', async () => {
      const url = window.location.href;
      const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
      try {
        window.history.replaceState(null, '', '?secondaryWindow=1&spare=1');
        render(<SubagentsBody state={selection} ctx={ctx} />);
        await tick(10_000);
        expect(deviceInvoke).not.toHaveBeenCalled();
        hidden.mockReturnValue(true);
        act(() => applySecondaryWindowAssignment({ assignmentId: 1, sessionId: 'session-1', deviceId: 'device-1' }));
        await tick();
        act(() => hide(true));
        hidden.mockReturnValue(false);
        document.dispatchEvent(new Event('visibilitychange'));
        await tick();
        expect(deviceInvoke).not.toHaveBeenCalled();
        act(() => {
          unresponsiveDevicesStore.apply('device-1', true);
          hide(false);
        });
        await tick();
        expect(deviceInvoke).not.toHaveBeenCalled();
        act(() => unresponsiveDevicesStore.apply('device-1', false));
        await tick();
        expect(deviceInvoke.mock.calls.map(call => call[1])).toEqual([
          'local-db:subagent-runs:list', 'local-db:subagent-runs:detail',
        ]);
      } finally {
        cleanup();
        window.history.replaceState(null, '', url);
        __resetSecondaryWindowStateForTests();
      }
    });

    it('keeps the last detail and transcript without cascading failed refreshes', async () => {
      currentDetail!.capabilities.viewFullTranscript = true;
      const listChannel = 'local-db:subagent-runs:list';
      const transcriptChannel = 'local-db:subagent-runs:transcript';
      let fail = false;
      deviceInvoke.mockImplementation((async (id: string, channel: string) => {
        if (fail && channel === listChannel) throw new Error('timeout');
        if (channel === transcriptChannel) return {
          supported: true, entries: [entry({ id: 'reply', content: 'last good reply' })],
        };
        return defaultDeviceInvoke(id, channel);
      }) as typeof defaultDeviceInvoke);
      render(<SubagentsBody state={selection} ctx={ctx} />);
      await tick();
      expect(screen.getByText('last good reply')).toBeTruthy();
      deviceInvoke.mockClear();
      fail = true;
      await tick(1000);
      await tick(1000);
      await tick(1999);
      expect(deviceInvoke.mock.calls.map(call => call[1])).toEqual([listChannel, listChannel]);
      expect(screen.getByText('last good reply')).toBeTruthy();
      fail = false;
      await tick(1);
      expect(deviceInvoke).toHaveBeenCalledWith('device-1', listChannel, [{ sessionId: 'session-1' }], { background: true });
      expect(deviceInvoke).toHaveBeenCalledWith('device-1', 'local-db:subagent-runs:detail', expect.any(Array), { background: true });
      expect(deviceInvoke).toHaveBeenCalledWith('device-1', transcriptChannel, expect.any(Array), { background: true });
    });

    it('clears the previous transcript on direct run switch during backoff and fetches the new run on recovery', async () => {
      currentDetail!.capabilities.viewFullTranscript = true;
      const transcriptReads: string[] = [];
      deviceInvoke.mockImplementation((async (id: string, channel: string, [input]: [{ runIdOrAlias: string }]) => {
        if (!channel.endsWith(':transcript')) return defaultDeviceInvoke(id, channel);
        transcriptReads.push(input.runIdOrAlias);
        if (transcriptReads.length === 2) throw new Error('timeout');
        return {
          supported: true,
          entries: [entry({ id: input.runIdOrAlias, content: `reply for ${input.runIdOrAlias}` })],
        };
      }) as typeof defaultDeviceInvoke);
      const view = render(<SubagentsBody state={selection} ctx={ctx} />);
      await tick();
      expect(screen.getByText('reply for run-1')).toBeTruthy();
      await tick(1_000);
      expect(transcriptReads).toEqual(['run-1', 'run-1']);
      expect(screen.getByText('reply for run-1')).toBeTruthy();

      currentDetail = {
        ...currentDetail!, id: 'run-2', title: 'Second task', logicalAgentId: 'task-2',
        parentToolUseId: 'task-2', identityAliases: ['task-2'],
      };
      view.rerender(<SubagentsBody state={{ selectedRunId: 'run-2', selectedProvider: 'pi' }} ctx={ctx} />);
      await tick();
      expect(screen.getByText('Second task')).toBeTruthy();
      expect(screen.queryByText('reply for run-1')).toBeNull();
      await tick(999);
      expect(transcriptReads).toEqual(['run-1', 'run-1']);
      await tick(1);
      expect(transcriptReads).toEqual(['run-1', 'run-1', 'run-2']);
      expect(screen.getByText('reply for run-2')).toBeTruthy();
      expect(screen.queryByText('reply for run-1')).toBeNull();
    });

    it('keeps denial across a panel switch and ignores a stale failure across reconnect', async () => {
      deviceInvoke.mockRejectedValueOnce(new Error('[PERMISSION_DENIED] denied'));
      const view = render(<SubagentsBody state={selection} ctx={ctx} />);
      await tick();
      view.rerender(<SubagentsBody state={selection} ctx={ctx} active={false} />);
      view.rerender(<SubagentsBody state={selection} ctx={ctx} />);
      await tick(300_000);
      expect(deviceInvoke).toHaveBeenCalledOnce();
      const request = Promise.withResolvers<never>();
      deviceInvoke.mockReturnValueOnce(request.promise);
      act(() => reopen({ deviceId: 'device-1' }));
      await tick();
      act(() => reopen({ deviceId: 'device-1' }));
      await tick();
      expect(deviceInvoke).toHaveBeenCalledTimes(2);
      request.reject(new Error('[DEVICE_LINK_NOT_CONNECTED] old link'));
      await tick();
      expect(deviceInvoke).toHaveBeenCalledTimes(4);
      expect(screen.getByText('initial progress')).toBeTruthy();
    });

    it('isolates unsupported detail from list polling and rechecks after link renewal', async () => {
      deviceInvoke.mockImplementationOnce(defaultDeviceInvoke)
        .mockRejectedValueOnce(new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] unsupported'));
      render(<SubagentsBody state={selection} ctx={ctx} />);
      await tick();
      await tick(5_000);
      expect(deviceInvoke.mock.calls.filter(call => call[1].endsWith(':detail'))).toHaveLength(1);
      expect(deviceInvoke.mock.calls.filter(call => call[1].endsWith(':list'))).toHaveLength(6);
      act(() => reopen({ deviceId: 'device-1' }));
      await tick();
      expect(screen.getByText('initial progress')).toBeTruthy();
    });

    it('drops the old account response and schedules no more reads under its scope', async () => {
      const pending = Promise.withResolvers<Awaited<ReturnType<typeof defaultDeviceInvoke>>>();
      deviceInvoke.mockReturnValueOnce(pending.promise);
      render(<SubagentsBody state={selection} ctx={ctx} />);
      await tick();
      act(() => setDataOwnerGeneration('owner-2', 2));
      pending.resolve(await defaultDeviceInvoke('device-1', 'local-db:subagent-runs:list'));
      await tick(300_000);
      expect(deviceInvoke).toHaveBeenCalledOnce();
      expect(screen.queryByText('initial progress')).toBeNull();
    });

    it('does not follow the next transcript cursor after hiding mid-read', async () => {
      currentDetail!.capabilities.viewFullTranscript = true;
      const page = Promise.withResolvers<SubagentTranscriptPageResponse>();
      deviceInvoke.mockImplementation((async (id: string, channel: string) =>
        channel.endsWith(':transcript') ? page.promise : defaultDeviceInvoke(id, channel)) as typeof defaultDeviceInvoke);
      render(<SubagentsBody state={selection} ctx={ctx} />);
      await tick();
      act(() => hide(true));
      page.resolve({ supported: true, entries: [], nextCursor: 'page-2' });
      await tick();
      expect(deviceInvoke.mock.calls.filter(call => call[1].endsWith(':transcript'))).toHaveLength(1);
    });
  });

  it('pauses Device Link polling for a slow earlier page and resumes once pagination settles', async () => {
    vi.useFakeTimers();
    try {
      const olderPage = Promise.withResolvers<{ supported: boolean; runs: SubagentRunDetail[] }>();
      const resumedPoll = Promise.withResolvers<{ supported: boolean; runs: SubagentRunDetail[] }>();
      const firstPage = { supported: true, runs: [targetRun], nextCursor: 'remote-page-2' };
      const loadEarlier = { name: 'rightSidebar.subagents.loadEarlier' };
      deviceInvoke
        .mockResolvedValueOnce(firstPage)
        .mockImplementationOnce(() => olderPage.promise)
        .mockImplementationOnce(() => resumedPoll.promise);
      render(<SubagentsBody
        state={listSelection}
        ctx={{ ...deletionListContext, deviceLinkDeviceId: 'device-1' }}
      />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      fireEvent.click(screen.getByRole('button', loadEarlier));
      expect(deviceInvoke).toHaveBeenNthCalledWith(
        2, 'device-1', 'local-db:subagent-runs:list', [{ sessionId: 'session-1', cursor: 'remote-page-2' }],
      );

      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(deviceInvoke).toHaveBeenCalledTimes(2);
      expect(screen.getByText(targetRun.title)).toBeTruthy();
      expect(screen.getByRole<HTMLButtonElement>('button', loadEarlier).disabled).toBe(true);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
        olderPage.resolve({ supported: true, runs: [adjacentRun] });
      });
      expect(screen.getByText(adjacentRun.title)).toBeTruthy();

      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(deviceInvoke).toHaveBeenNthCalledWith(
        3, 'device-1', 'local-db:subagent-runs:list', [{ sessionId: 'session-1' }], { background: true },
      );
      await act(async () => resumedPoll.resolve({ supported: true, runs: [targetRun, adjacentRun] }));
    } finally {
      vi.useRealTimers();
    }
  });

  it('paginates after reopening the same panel while a previous append is still pending', async () => {
    vi.useFakeTimers();
    try {
      const oldAppend = Promise.withResolvers<SubagentRunsListResponse>();
      const newAppend = Promise.withResolvers<SubagentRunsListResponse>();
      const staleOlderRun = { ...parentlessRun, id: 'run-old-page', title: 'Run from hidden panel' };
      const loadEarlier = { name: 'rightSidebar.subagents.loadEarlier' };
      list
        .mockResolvedValueOnce({ supported: true, runs: [targetRun], nextCursor: 'old-page-2' })
        .mockImplementationOnce(() => oldAppend.promise)
        .mockResolvedValueOnce({ supported: true, runs: [adjacentRun], nextCursor: 'new-page-2' })
        .mockImplementationOnce(() => newAppend.promise);
      const panel = (shellVisible: boolean) => <SubagentsBody
        state={listSelection} ctx={deletionListContext} shellVisible={shellVisible}
      />;
      const view = render(panel(true));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      fireEvent.click(screen.getByRole('button', loadEarlier));
      expect(list).toHaveBeenNthCalledWith(2, { sessionId: 'session-1', cursor: 'old-page-2' });

      view.rerender(panel(false));
      view.rerender(panel(true));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(screen.getByText(adjacentRun.title)).toBeTruthy();
      expect(screen.queryByText(targetRun.title)).toBeNull();
      const newButton = screen.getByRole<HTMLButtonElement>('button', loadEarlier);
      expect(newButton.disabled).toBe(false);
      fireEvent.click(newButton);
      expect(list).toHaveBeenNthCalledWith(4, { sessionId: 'session-1', cursor: 'new-page-2' });

      await act(async () => oldAppend.resolve({ supported: true, runs: [staleOlderRun], nextCursor: 'stale-page-3' }));
      expect(screen.queryByText(staleOlderRun.title)).toBeNull();
      expect(screen.getByRole<HTMLButtonElement>('button', loadEarlier).disabled).toBe(true);

      await act(async () => newAppend.resolve({ supported: true, runs: [parentlessRun] }));
      expect(screen.getByText(parentlessRun.title)).toBeTruthy();
      expect(screen.queryByRole('button', loadEarlier)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops listening when hidden and keeps a late deletion read out of a newly opened session', async () => {
    vi.useFakeTimers();
    try {
      const outdated = Promise.withResolvers<{ supported: boolean; runs: SubagentRunDetail[] }>();
      const newRun = { ...targetRun, id: 'new-session-run', title: 'New session run', parentSessionId: 'session-2' };
      list
        .mockResolvedValueOnce({ supported: true, runs: [targetRun] })
        .mockImplementationOnce(() => outdated.promise)
        .mockResolvedValueOnce({ supported: true, runs: [newRun] });
      const panel = (sessionId: string, shellVisible = true) => <SubagentsBody
        state={listSelection} ctx={{ ...deletionListContext, sessionId }} shellVisible={shellVisible}
      />;
      const view = render(panel('session-1'));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });

      act(() => onDeleted(deletion, OWNER_STAMP));
      view.rerender(panel('session-1', false));
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      expect(unsubscribeDeletion).toHaveBeenCalledTimes(1);
      expect(list).toHaveBeenCalledTimes(1);

      view.rerender(panel('session-1'));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(list).toHaveBeenCalledTimes(2);
      view.rerender(panel('session-2'));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(screen.getByText('New session run')).toBeTruthy();

      await act(async () => outdated.resolve({ supported: true, runs: [targetRun] }));
      expect(unsubscribeDeletion).toHaveBeenCalledTimes(2);
      expect(screen.queryByText('Target failed run')).toBeNull();
      expect(screen.getByText('New session run')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });
});
