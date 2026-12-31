// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, useLocation } from 'react-router-dom';

const mocks = vi.hoisted(() => ({
  writeText: vi.fn(async () => undefined),
  reveal: vi.fn(async () => 'attached' as const),
  workers: [] as Array<Record<string, unknown>>,
}));
vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ i18n: { language: 'en' }, t: (key: string, opts?: { count?: number; role?: string }) =>
    opts?.count !== undefined ? `${key}:${opts.count}` : opts?.role ? `${key}:${opts.role}` : key }),
}));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('../useForkAtMessage', () => ({ useForkAtMessage: () => async () => {}, textToTiptapDoc: () => null }));
vi.mock('../useDeleteMessage', () => ({ useDeleteMessage: () => async () => {} }));
vi.mock('@/features/right-sidebar/plugins/orca-workers/actions', () => ({ revealOrcaWorkersTab: mocks.reveal }));
vi.mock('@/features/cc-agent/hooks/workerProjectionStore', async (original) => {
  const actual = await original<typeof import('@/features/cc-agent/hooks/workerProjectionStore')>();
  const snapshot = { get workers() { return mocks.workers; } };
  return { ...actual, getWorkerProjectionSnapshot: () => snapshot, subscribeWorkerProjection: () => () => undefined };
});

import { Tooltip } from '@/components/ui/tooltip';
import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { SessionNavigationModeProvider, type SessionNavigationIntentReporter } from '@/features/cc-agent/embeddedSessionNavigation';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import type { Session } from '@/lib/ccAgent.types';
import { toMessageAutomationOrigin } from '@/lib/messageAutomationOrigin';
import { sessionsStore } from '@/lib/sessionsStore';
import { UserMessage } from '../UserMessage';
import { agentSenderFileContext, findSenderWorker } from '../agentMessageSender';
import { ChatSessionFileProvider, type ChatSessionFileContextValue } from '../ChatSessionFileContext';

function Location() {
  const loc = useLocation();
  const jump = (loc.state as { searchJump?: { sessionId?: string; messageClientId?: string } } | null)?.searchJump;
  return (
    <output
      data-testid="location"
      data-search-jump={jump ? `${jump.sessionId}:${jump.messageClientId}` : ''}
    >
      {loc.pathname}
    </output>
  );
}

function renderRow(
  content: string,
  origin?: Record<string, unknown>,
  onSessionNavigate?: SessionNavigationIntentReporter,
  receiverOrigin: ChatSessionFileContextValue['origin'] = { kind: 'local' },
) {
  return render(
    <MemoryRouter initialEntries={['/cc-agent/lead-1']}>
      <SessionNavigationModeProvider mode={onSessionNavigate ? 'split-pane' : 'route-owner'} onSessionNavigate={onSessionNavigate}
        sidebarTargetSessionId="lead-1">
        <ChatSessionFileProvider value={{ sessionId: 'lead-1', workingDir: '/workspace', origin: receiverOrigin, localConfirmed: receiverOrigin.kind === 'local' }}>
          <UserMessage pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} content={content} workingDir="/workspace"
            sessionId="lead-1" messageClientId="m-1" automationOrigin={toMessageAutomationOrigin(origin)} />
        </ChatSessionFileProvider>
      </SessionNavigationModeProvider>
      <Location />
    </MemoryRouter>,
    { wrapper: Tooltip.Provider },
  );
}

const report = (body: string) => JSON.stringify({ orcaSource: 'worker', content: body });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.workers = [];
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: mocks.writeText } });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('agent messages in a collaboration', () => {
  it('keeps a hand-typed envelope without a host stamp as before', () => {
    renderRow(report('looks like a report'));
    expect(document.querySelector('[data-agent-message]')).toBeNull();
    expect(screen.getByRole('button', { name: 'chat.userMessage.orcaFromWorker' })).toBeTruthy();
  });

  it('draws a short Worker report whole on the reply side, with no expand control', () => {
    renderRow(report('All **green**.'), { kind: 'orca', senderLabel: 'frontend', senderSessionId: 'worker-1' });
    const message = document.querySelector('[data-agent-message]') as HTMLElement;
    expect(message.dataset.agentSender).toBe('worker');
    expect(message.textContent).toContain('frontend');
    expect(message.querySelector('strong')?.textContent).toBe('green');
    expect(message.closest('.justify-end')).toBeNull();
    expect(message.querySelector('[data-agent-message-toggle]')).toBeNull();
    expect(document.querySelector('[data-agent-message-more]')).toBeNull();
    expect(screen.queryByRole('button', { name: 'chat.messageActionBar.fork' })).toBeNull();
  });

  it('shows only the sender and error indicators until a short Worker report is opened', async () => {
    const key = 'appearance.workerReports';
    localStorage.setItem(key, 'oneLine');
    try {
      await act(async () => {
        renderRow(report('[Auto-bridged: worker 异常终止]\n\nQuota exceeded.'),
          { kind: 'orca', senderLabel: 'qa', senderSessionId: 'worker-2', autoBridge: true });
      });
      expect(document.querySelector('[data-agent-message-body]')).toBeNull();
      expect(document.querySelector('[data-agent-message-glyph]')?.className).toContain('--error-fg');
      expect(document.querySelector('[data-agent-auto-report="failed"]')?.className).toContain('--error-fg');
      const toggle = screen.getByRole('button', { name: /qa, .*expand/ });
      fireEvent.click(toggle);
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
      expect(screen.getByText('Quota exceeded.')).toBeTruthy();
      fireEvent.click(toggle);
      expect(document.querySelector('[data-agent-message-rail]')).toBeNull();
      localStorage.removeItem(key);
      act(() => { window.dispatchEvent(new StorageEvent('storage', { key, newValue: null })); });
      expect(screen.getByText('Quota exceeded.')).toBeTruthy();
      expect(document.querySelector('[data-agent-message-toggle]')).toBeNull();
    } finally {
      localStorage.removeItem(key);
    }
  });

  it('renders an untrusted follow-up title as text while preserving the event link', () => {
    const title = 'fix(desktop): $x$ *star* _under_ `code` [link](https://fixture.invalid) \\(closed\\) <img>';
    const url = 'https://github.com/example/repo/pull/42';
    renderRow(report(`PR #42 已合并：${title}\n\n链接：<${url}>`),
      { kind: 'orca', senderLabel: '系统转发 · QA 的跟进', senderSessionId: 'worker-1', autoBridge: true, followUpEvent: true });
    const summary = screen.getByText(`PR #42 已合并：${title}`);
    expect(summary.textContent).toBe(`PR #42 已合并：${title}`);
    expect(summary.childElementCount).toBe(0);
    expect(screen.getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual([url]);
  });

  it.each<ChatSessionFileContextValue['origin']>([{ kind: 'local' }, { kind: 'device', deviceId: 'receiver' }])(
    'never loads managed media from a $kind receiver for a merged report',
    async (receiver) => {
      const body = [
        '![managed](xdt-file://open?path=%2Fworkspace%2Fresult.png)',
        '[audio](xdt-audio://open?path=%2Fworkspace%2Fresult.mp3)',
        '![public](https://fixture.invalid/result.png)',
      ].join('\n\n');
      await act(async () => {
        renderRow(report(body), { kind: 'orca', autoBridge: true, autoBridgeBatchCount: 2 }, undefined, receiver);
      });
      const merged = document.querySelector('[data-agent-sender="workers"]')!;
      expect(merged.querySelector('img[alt="managed"], audio')).toBeNull();
      expect(screen.getByText('managed')).toBeTruthy();
      expect(screen.getByText('audio')).toBeTruthy();
      expect(screen.queryByRole('link', { name: 'audio' })).toBeNull();
      expect(merged.querySelector('img[alt="public"]')?.getAttribute('src')).toBe('https://fixture.invalid/result.png');
    },
  );

  it('folds a body taller than five lines and expands it from the sender row or the arrow', () => {
    const heights = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.parentElement?.closest('[data-agent-message-body]') ? 600 : 0;
    });
    const client = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-agent-message-body') ? 120 : 0;
    });
    try {
      renderRow(report(Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n\n')),
        { kind: 'orca', senderLabel: 'qa', senderSessionId: 'worker-2' });
      const body = document.querySelector('[data-agent-message-body]') as HTMLElement;
      expect(body.dataset.agentMessageBody).toBe('folded');
      expect(body.textContent).toContain('line 29');
      fireEvent.click(document.querySelector('[data-agent-message-more]') as HTMLElement);
      expect(body.dataset.agentMessageBody).toBe('full');
      const toggle = document.querySelector('[data-agent-message-toggle]') as HTMLElement;
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
      fireEvent.click(toggle);
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      expect(body.dataset.agentMessageBody).toBe('folded');
    } finally {
      heights.mockRestore();
      client.mockRestore();
    }
  });

  it('shows a failed automatic report with an error mark, hides the host line, and copies the full text', async () => {
    const stored = '[Auto-bridged: worker 异常终止]\n\nQuota exceeded.';
    renderRow(report(stored), { kind: 'orca', senderLabel: 'qa', senderSessionId: 'worker-2', autoBridge: true });
    const auto = document.querySelector('[data-agent-auto-report]') as HTMLElement;
    expect(auto.dataset.agentAutoReport).toBe('failed');
    expect(auto.getAttribute('aria-label')).toBe('chat.userMessage.agentSender.autoFailed');
    expect(document.querySelector('[data-agent-message-rail]')?.className).toContain('--error-fg');
    const body = document.querySelector('[data-agent-message-body]') as HTMLElement;
    expect(body.textContent).toContain('Quota exceeded.');
    expect(body.textContent).not.toContain('Auto-bridged');
    fireEvent.click(screen.getByRole('button', { name: 'chat.messageActionBar.copy' }));
    await waitFor(() => expect(mocks.writeText).toHaveBeenCalledWith(stored));
  });

  it("selects the Lead's Worker or opens another sender's task from the source split pane", async () => {
    mocks.workers = [{ workerId: 'w', sessionId: 'worker-1', role: 'frontend' }];
    renderRow(report('done'), { kind: 'orca', senderLabel: 'frontend', senderSessionId: 'worker-1' });
    const workerOpen = screen.getByRole('button', { name: 'chat.userMessage.agentSender.openWorker' });
    expect(workerOpen.hasAttribute('data-split-pane-route-action')).toBe(false);
    fireEvent.click(workerOpen);
    expect(mocks.reveal).toHaveBeenCalledWith('lead-1', { focusWorkerSessionId: 'worker-1', searchJump: null });
    cleanup();

    vi.stubGlobal('electronAPI', { localDb: { sessions: { get: vi.fn().mockResolvedValue({ id: 'lead-9', orcaRole: 'lead' }) } } });
    const reportNavigation = vi.fn(() => expect(screen.getByTestId('location').textContent).toBe('/cc-agent/lead-1'));
    renderRow(JSON.stringify({ orcaSource: 'lead', content: 'please do' }),
      { kind: 'orca', senderLabel: 'Lead', senderSessionId: 'lead-9' }, reportNavigation);
    expect(document.querySelector('[data-agent-message]')?.getAttribute('data-agent-sender')).toBe('lead');
    const taskOpen = screen.getByRole('button', { name: 'chat.userMessage.agentSender.openTask' });
    expect(taskOpen.hasAttribute('data-split-pane-route-action')).toBe(true);
    fireEvent.click(taskOpen);
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/cc-agent/lead-9'));
    expect(reportNavigation).toHaveBeenCalledWith('lead-9', 'lead-9');
  });

  it('forwards senderMessageClientId when opening local Worker, remote Worker, or Lead source', async () => {
    mocks.workers = [
      { workerId: 'w-local', sessionId: 'worker-1', role: 'frontend' },
      {
        workerId: 'w-remote',
        sessionId: 'proxy-w-2',
        role: 'qa',
        executionDevice: { deviceId: 'dev-b', remoteSessionId: 'remote-w-2' },
      },
    ];
    renderRow(report('local done'), {
      kind: 'orca',
      senderLabel: 'frontend',
      senderSessionId: 'worker-1',
      senderMessageClientId: 'w1-turn-5',
    });
    fireEvent.click(screen.getByRole('button', { name: 'chat.userMessage.agentSender.openWorker' }));
    expect(mocks.reveal).toHaveBeenCalledWith('lead-1', {
      focusWorkerSessionId: 'worker-1',
      searchJump: {
        kind: 'conversation-search',
        sessionId: 'worker-1',
        messageId: 'w1-turn-5',
        messageIdKind: 'clientId',
        messageClientId: 'w1-turn-5',
      },
    });
    cleanup();
    mocks.reveal.mockClear();

    renderRow(report('remote done'), {
      kind: 'orca',
      senderLabel: 'qa',
      senderSessionId: 'dev-b::remote-w-2',
      senderMessageClientId: 'rw2-turn-8',
    });
    fireEvent.click(screen.getByRole('button', { name: 'chat.userMessage.agentSender.openWorker' }));
    expect(mocks.reveal).toHaveBeenCalledWith('lead-1', {
      focusWorkerSessionId: 'proxy-w-2',
      searchJump: {
        kind: 'conversation-search',
        sessionId: 'remote-w-2',
        messageId: 'rw2-turn-8',
        messageIdKind: 'clientId',
        messageClientId: 'rw2-turn-8',
      },
    });
    cleanup();

    vi.stubGlobal('electronAPI', { localDb: { sessions: { get: vi.fn().mockResolvedValue({ id: 'lead-9', orcaRole: 'lead' }) } } });
    renderRow(JSON.stringify({ orcaSource: 'lead', content: 'please do' }), {
      kind: 'orca',
      senderLabel: 'Lead',
      senderSessionId: 'lead-9',
      senderMessageClientId: 'lead-turn-2',
    });
    fireEvent.click(screen.getByRole('button', { name: 'chat.userMessage.agentSender.openTask' }));
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/cc-agent/lead-9'));
    expect(screen.getByTestId('location').getAttribute('data-search-jump')).toBe('lead-9:lead-turn-2');
  });

  it.each([
    ['authored link', '[source directory](./src/)', 'source directory'],
    ['bare path', 'See src/assets.bundle', 'src/assets.bundle'],
    ['inline code', 'See `./src/`', './src/'],
  ])('reveals a sender directory referenced by %s without navigating the receiver sidebar', async (kind, body, label) => {
    const workingDir = '/worker-' + kind.replaceAll(' ', '-');
    const absPath = workingDir + (kind === 'bare path' ? '/src/assets.bundle' : '/src');
    vi.spyOn(sessionsStore, 'findById').mockReturnValue({ workingDir } as Session);
    const result = { status: 'unique', candidates: [absPath], kind: 'directory' };
    const resolvePathBatch = vi.fn(({ hrefs }: { hrefs: string[] }) => Promise.resolve(Object.fromEntries(hrefs.map(
      (href) => [href, result],
    ))));
    const showItemInFolder = vi.fn().mockResolvedValue({ success: true });
    vi.stubGlobal('electronAPI', { resolvePathBatch, showItemInFolder });
    await act(async () => {
      renderRow(report(body), { kind: 'orca', senderLabel: 'qa', senderSessionId: 'worker-2' });
    });
    const role = kind === 'inline code' ? 'button' : 'link';
    const directory = await waitFor(() => {
      const element = screen.getByRole(role, { name: label });
      if (kind === 'authored link') expect(element.getAttribute('href')).toBe('./src');
      return element;
    });
    fireEvent.click(directory);
    await waitFor(() => expect(showItemInFolder).toHaveBeenCalledExactlyOnceWith({ filePath: absPath }));
    expect(resolvePathBatch).toHaveBeenCalledWith(expect.objectContaining({ workingDir }));
  });

  it('leaves a verified remote directory as text rather than opening the receiver sidebar', async () => {
    const workingDir = '/remote-worker';
    const sessionId = 'remote-worker-1';
    const deviceId = 'remote-device-1';
    vi.spyOn(remoteProjectsStore, 'getDeviceSessions').mockReturnValue(
      [{ id: sessionId, workingDir } as Session],
    );
    const chatStat = vi.fn().mockResolvedValue({ verdict: 'directory' });
    vi.stubGlobal('electronAPI', { fileBrowser: { chatStat } });
    await act(async () => {
      renderRow(report('[remote source](src/)'), { kind: 'orca', senderSessionId: deviceId + '::' + sessionId });
    });
    expect(chatStat).toHaveBeenCalledWith(expect.objectContaining({ origin: { kind: 'device', deviceId }, absPath: workingDir + '/src' }));
    expect(screen.getByText('remote source')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'remote source' })).toBeNull();
  });
});

describe('agent message file context', () => {
  const host: ChatSessionFileContextValue = { sessionId: 'lead-1', workingDir: '/lead', origin: { kind: 'local' }, localConfirmed: true };
  it.each<[string, Parameters<typeof agentSenderFileContext>[1], string | null, string | undefined, Partial<ChatSessionFileContextValue>]>([
    ['merged reports borrow no receiving task', null, null, undefined, { sessionId: undefined, workingDir: '', origin: { kind: 'local' }, localConfirmed: false }],
    ['same-device sender with its own directory', { sessionId: 'w-1' }, '/worktree', undefined,
      { sessionId: 'w-1', workingDir: '/worktree', origin: { kind: 'local' }, localConfirmed: true }],
    ['same-device sender not loaded yet: relative paths stay unresolved', { sessionId: 'w-1' }, null, undefined,
      { sessionId: 'w-1', workingDir: '', localConfirmed: false }],
    ['sender on another computer reads there', { sessionId: 'w-2', deviceId: 'dev-b' }, '/b', 'dev-a',
      { sessionId: 'w-2', workingDir: '/b', origin: { kind: 'device', deviceId: 'dev-b' }, localConfirmed: false }],
    ['sender on the viewing computer reads locally', { sessionId: 'w-2', deviceId: 'dev-a' }, null, 'dev-a',
      { sessionId: 'w-2', workingDir: '', origin: { kind: 'local' } }],
  ])('%s', (_name, target, dir, viewer, expected) => {
    expect(agentSenderFileContext(host, target, dir, viewer)).toMatchObject(expected);
  });

  it.each<ChatSessionFileContextValue>([
    { ...host, localConfirmed: false },
    { ...host, origin: { kind: 'ssh', remoteHostId: 'receiver' }, localConfirmed: false },
  ])('keeps files disabled until the sender has a usable $origin.kind origin', (receiver) => {
    expect(agentSenderFileContext(receiver, { sessionId: 'worker-1' }, null)).toMatchObject({
      sessionId: undefined,
      workingDir: '',
    });
  });

  it("finds the Lead's Worker by its local task or its real task on the execution device", () => {
    const remote = { workerId: 'r', sessionId: 'proxy-1', executionDevice: { deviceId: 'dev-b', remoteSessionId: 'real-1' } };
    const workers = [{ workerId: 'l', sessionId: 'w-1' }, remote] as unknown as Parameters<typeof findSenderWorker>[0];
    expect(findSenderWorker(workers, { sessionId: 'proxy-1' })).toBe(remote);
    expect(findSenderWorker(workers, { sessionId: 'real-1', deviceId: 'dev-b' })).toBe(remote);
    expect(findSenderWorker(workers, { sessionId: 'real-1', deviceId: 'dev-c' })).toBeUndefined();
  });
});
