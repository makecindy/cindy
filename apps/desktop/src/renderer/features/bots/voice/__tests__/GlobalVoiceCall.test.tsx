// @vitest-environment jsdom
import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'en', resolvedLanguage: 'en' },
    t: (key: string) => key,
  }),
}));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn() }),
}));
vi.mock('@/hooks/useVoiceInputSettings', () => ({
  getVoiceInputSettings: () => ({ microphoneDeviceId: null }),
}));
vi.mock('../../BotAvatar', () => ({ BotAvatar: () => <span>Avatar</span> }));
vi.mock('@/voice-input/workletUrl', () => ({ getVoiceInputWorkletUrl: () => 'worklet.js' }));
const audio = vi.hoisted(() => ({
  start: vi.fn(async () => {}),
  stop: vi.fn(async () => {}),
  onPcm16k: vi.fn(),
}));
vi.mock('@/voice-input/WebMicAudioEngine', () => ({
  WebMicAudioEngine: class {
    start = audio.start;
    stop = audio.stop;
    onPcm16k = audio.onPcm16k;
  },
}));
vi.mock('../PcmSpeechPlayer', () => ({
  PcmSpeechPlayer: class {
    close = vi.fn();
    pause() {}
    resume() {}
    cancel() {}
    async play() {}
  },
}));
const chat = vi.hoisted(() => ({
  light: {
    pendingPermission: null as unknown,
    pendingAskUser: null as unknown,
    isStreaming: false,
    agentStatus: { isRunning: false },
    pendingQueue: [] as { clientId: string }[],
    queuePaused: false,
    steeringQueueClientIds: [] as string[],
  },
  full: { messages: [] },
  listeners: new Set<() => void>(),
}));
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    subscribeLight: (_id: string, listener: () => void) => {
      chat.listeners.add(listener);
      return () => chat.listeners.delete(listener);
    },
    subscribe: () => () => {},
    getLightSnapshot: () => chat.light,
    getSnapshot: () => chat.full,
  },
}));
vi.mock('@/hooks/useSessionBinding', () => ({
  useSessionBinding: () => ({ attached: false }),
}));

import type { VoiceCallCommand } from '@/../shared/voiceConversation';
import { VoiceCallCoordinator } from '../../../../../main/voice-conversation/callCoordinator';
import {
  GlobalVoiceCallHost,
  RemoteVoiceCallSurface,
  VoiceCallComposerSlot,
  VoiceCallFloatingSlot,
} from '../GlobalVoiceCall';
import { sendVoiceCallCommand } from '../voiceCallStore';

const start = vi.fn(async (input: { callId: string }) => ({ callId: input.callId }));
const end = vi.fn(async () => {});
let coordinator: VoiceCallCoordinator;
let deliver: (command: VoiceCallCommand) => void = () => {};
const publishCallStatus = vi.fn((update: Parameters<VoiceCallCoordinator['publish']>[1]) =>
  coordinator.publish(1, update),
);
const bridge = { current: null };
const startCommand = (sessionId: string, name = 'Partner'): VoiceCallCommand => ({
  type: 'start',
  sessionId,
  bot: { id: `bot-${sessionId}`, name },
});

beforeEach(() => {
  vi.clearAllMocks();
  chat.light = {
    pendingPermission: null,
    pendingAskUser: null,
    isStreaming: false,
    agentStatus: { isRunning: false },
    pendingQueue: [],
    queuePaused: false,
    steeringQueueClientIds: [],
  };
  // Main arbitrates starts and hands the accepted one to the host window.
  coordinator = new VoiceCallCoordinator();
  coordinator.configure({
    hostSender: () => 1,
    send: (_sender, channel, payload) => {
      if (channel === 'voice-conversation:call-command') deliver(payload as VoiceCallCommand);
    },
    onActiveChange: () => {},
    leaseHeld: () => false,
  });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      voiceConversation: {
        models: async () => [{ id: 'tts', name: 'Speech', defaultVoice: 'alloy' }],
        preference: async () => ({ selection: null, customized: false }),
        start,
        end,
        interrupt: vi.fn(async () => {}),
        onEvent: () => () => {},
        callStatus: async () => null,
        publishCallStatus,
        callCommand: vi.fn(async (command: VoiceCallCommand) => ({
          ok: coordinator.command(command),
        })),
        onCallStatus: () => () => {},
        onCallCommand: (callback: (command: VoiceCallCommand) => void) => {
          deliver = callback;
          return () => {
            deliver = () => {};
          };
        },
        submitTurn: vi.fn(async () => true),
      },
      voiceInput: { onPowerStateChange: () => () => {} },
      onAuthStateChange: () => () => {},
    },
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

/** The main window: a host beside a route that can swap task pages. */
function MainWindow() {
  const [page, setPage] = useState<string | null>('a');
  return (
    <MemoryRouter>
      <VoiceCallFloatingSlot />
      <GlobalVoiceCallHost />
      <button onClick={() => setPage('b')}>go-b</button>
      <button onClick={() => setPage(null)}>go-settings</button>
      <button onClick={() => setPage('a')}>go-a</button>
      {page ? (
        <section key={page} data-testid={`page-${page}`}>
          <VoiceCallComposerSlot
            sessionId={page}
            questionBridge={bridge}
            blocked={false}
            openTask={vi.fn()}
          />
        </section>
      ) : null}
    </MemoryRouter>
  );
}

const begin = async (sessionId = 'a') => {
  let accepted = false;
  await act(async () => {
    accepted = await sendVoiceCallCommand(startCommand(sessionId));
  });
  await act(async () => {});
  return accepted;
};
const phase = () => screen.getByRole('status').textContent;

// User requirement 2026-11-01: a call is independent of the task page, and only
// one exists at a time. The old panel lived in the page, so route unmount ended
// it. jsdom with the real host, panel and controller; fake audio and IPC.
it('keeps capture running while task pages unmount and draws the bar where it can', async () => {
  render(<MainWindow />);
  expect(await begin()).toBe(true);
  expect(start).toHaveBeenCalledTimes(1);
  expect(audio.start).toHaveBeenCalledTimes(1);
  expect(screen.getByTestId('page-a').querySelector('.companion-voice-toolbar')).toBeTruthy();

  fireEvent.click(screen.getByText('go-b'));
  await act(async () => {});
  expect(screen.queryByTestId('page-a')).toBeNull();
  expect(screen.getByTestId('page-b').querySelector('.companion-voice-toolbar')).toBeNull();
  expect(
    document.querySelector('.companion-voice-floating-slot .companion-voice-toolbar'),
  ).toBeTruthy();
  // Open-conversation and settings stay tucked inside the expanded disclosure so the collapsed bar stays minimal.
  expect(screen.queryByRole('button', { name: 'bots.voiceMode.openConversation' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'bots.voiceMode.showDetails' }));
  expect(screen.getByRole('button', { name: 'bots.voiceMode.openConversation' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'bots.voiceMode.hideDetails' }));

  fireEvent.click(screen.getByText('go-a'));
  await act(async () => {});
  expect(screen.getByTestId('page-a').querySelector('.companion-voice-toolbar')).toBeTruthy();
  expect(start).toHaveBeenCalledTimes(1);
  expect(audio.start).toHaveBeenCalledTimes(1);
  expect(audio.stop).not.toHaveBeenCalled();
  expect(end).not.toHaveBeenCalled();
});

// Review finding: both starts used to be acknowledged before the host rendered.
it('gives the line to one of two starts sent in the same tick', async () => {
  render(<MainWindow />);
  let results: boolean[] = [];
  await act(async () => {
    results = await Promise.all([
      sendVoiceCallCommand(startCommand('a', 'First')),
      sendVoiceCallCommand(startCommand('b', 'Second')),
    ]);
  });
  await act(async () => {});
  expect(results).toEqual([true, false]);
  expect(start).toHaveBeenCalledTimes(1);
  expect(screen.getByTestId('page-a').querySelector('.companion-voice-toolbar')).toBeTruthy();
});

// Review finding: a page-local pause was a one-shot command that Resume could undo.
it('keeps Resume unavailable while the page still holds the call paused', async () => {
  function Page({ blocked }: { blocked: boolean }) {
    return (
      <VoiceCallComposerSlot
        sessionId="a"
        questionBridge={bridge}
        blocked={blocked}
        openTask={vi.fn()}
      />
    );
  }
  const view = render(
    <MemoryRouter>
      <VoiceCallFloatingSlot />
      <GlobalVoiceCallHost />
      <Page blocked={false} />
    </MemoryRouter>,
  );
  await begin();
  view.rerender(
    <MemoryRouter>
      <VoiceCallFloatingSlot />
      <GlobalVoiceCallHost />
      <Page blocked />
    </MemoryRouter>,
  );
  await act(async () => {});
  expect(phase()).toBe('bots.voiceMode.status.confirmation');
  const resume = screen.getByRole('button', { name: /bots.voiceMode.resume/ }) as HTMLButtonElement;
  expect(resume.disabled).toBe(true);
});

// Review finding: the pause reason lived only in the page's slot, so leaving the
// task dropped it and enabled Resume while the operation was still running.
it('keeps the call paused after the page holding the pause unmounts', async () => {
  function Shell({ show }: { show: boolean }) {
    return (
      <MemoryRouter>
        <VoiceCallFloatingSlot />
        <GlobalVoiceCallHost />
        {show ? (
          <VoiceCallComposerSlot sessionId="a" questionBridge={bridge} blocked openTask={vi.fn()} />
        ) : null}
      </MemoryRouter>
    );
  }
  const view = render(<Shell show />);
  await begin();
  expect(phase()).toBe('bots.voiceMode.status.confirmation');
  view.rerender(<Shell show={false} />);
  await act(async () => {});
  expect(phase()).toBe('bots.voiceMode.status.confirmation');
  const resume = screen.getByRole('button', { name: /bots.voiceMode.resume/ }) as HTMLButtonElement;
  expect(resume.disabled).toBe(true);
});

// Review finding: a settings drawer covering the card must not take spoken answers.
it('treats a question card without a bridge as off screen', async () => {
  function Page() {
    return <VoiceCallComposerSlot sessionId="a" blocked={false} openTask={vi.fn()} />;
  }
  render(
    <MemoryRouter>
      <VoiceCallFloatingSlot />
      <GlobalVoiceCallHost />
      <Page />
    </MemoryRouter>,
  );
  await begin();
  await act(async () => {
    chat.light = { ...chat.light, pendingAskUser: { id: 'q' } };
    for (const listener of chat.listeners) listener();
  });
  expect(phase()).toBe('bots.voiceMode.status.questionElsewhere');
});

it('refuses a second call and ends the first only when asked', async () => {
  vi.useFakeTimers();
  render(<MainWindow />);
  await begin();
  await act(async () => {
    expect(await sendVoiceCallCommand(startCommand('b', 'Second'))).toBe(false);
  });
  expect(start).toHaveBeenCalledTimes(1);
  expect(screen.getByTestId('page-a').querySelector('.companion-voice-toolbar')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: /bots.voiceMode.end/ }));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(400);
  });
  expect(end).toHaveBeenCalledTimes(1);
  expect(audio.stop).toHaveBeenCalled();
  expect(publishCallStatus).toHaveBeenLastCalledWith({ status: null });
  expect(document.querySelector('.companion-voice-toolbar')).toBeNull();
  expect(await begin('b')).toBe(true);
  expect(start).toHaveBeenCalledTimes(2);
});

// With the page gone nothing else would release the microphone for a pending
// approval: the host has to read that from the store.
it('pauses for a permission prompt of a task that is not on screen', async () => {
  render(<MainWindow />);
  await begin();
  fireEvent.click(screen.getByText('go-settings'));
  await act(async () => {});
  await act(async () => {
    chat.light = { ...chat.light, pendingPermission: { id: 'p' } };
    for (const listener of chat.listeners) listener();
  });
  expect(phase()).toBe('bots.voiceMode.status.confirmation');
  expect(audio.stop).toHaveBeenCalled();
});

it('routes speech normally while the question card is off screen', async () => {
  render(<MainWindow />);
  await begin();
  fireEvent.click(screen.getByText('go-settings'));
  await act(async () => {});
  await act(async () => {
    chat.light = { ...chat.light, pendingAskUser: { id: 'q' } };
    for (const listener of chat.listeners) listener();
  });
  expect(phase()).toBe('bots.voiceMode.status.questionElsewhere');
  expect(audio.stop).not.toHaveBeenCalled();
});

// A secondary window has no capture: its controls must reach the main window.
it('forwards operations from a window that only shows the call', async () => {
  let receive: (update: unknown) => void = () => {};
  window.electronAPI.voiceConversation.onCallStatus = (callback) => {
    receive = callback as typeof receive;
    return () => {};
  };
  render(
    <MemoryRouter>
      <VoiceCallFloatingSlot />
      <RemoteVoiceCallSurface />
    </MemoryRouter>,
  );
  await act(async () => {});
  expect(document.querySelector('.companion-voice-toolbar')).toBeNull();
  await act(async () => {
    receive({
      status: {
        open: true,
        bot: { id: 'bot-a', name: 'Partner' },
        sessionId: 'a',
        callId: 'call',
        state: {
          phase: 'listening',
          transcript: '',
          unsent: '',
          level: 0,
          error: null,
          muted: false,
          microphonePending: false,
          microphoneError: false,
          speakerFiltered: false,
          exitCountdown: null,
        },
        loading: false,
        blocked: false,
        configurationError: false,
        questionPending: false,
        questionElsewhere: false,
      },
    });
  });
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: /bots.voiceMode.end/ }));
  expect(window.electronAPI.voiceConversation.callCommand).toHaveBeenCalledWith({
    type: 'end',
    sessionId: 'a',
  });
  expect(start).not.toHaveBeenCalled();
});

it('highlights reconnecting and disconnected error states with distinct status, styling, and reconnect action', async () => {
  let receive: (update: unknown) => void = () => {};
  window.electronAPI.voiceConversation.onCallStatus = (callback) => {
    receive = callback as typeof receive;
    return () => {};
  };
  render(
    <MemoryRouter>
      <VoiceCallFloatingSlot />
      <RemoteVoiceCallSurface />
    </MemoryRouter>,
  );
  await act(async () => {});
  const baseStatus = {
    open: true,
    bot: { id: 'bot-a', name: 'Cindy' },
    sessionId: 'a',
    callId: 'call-1',
    loading: false,
    blocked: false,
    configurationError: false,
    questionPending: false,
    questionElsewhere: false,
  };

  // Reconnecting state shows warning bar state and reconnecting status.
  await act(async () => {
    receive({
      status: {
        ...baseStatus,
        state: {
          phase: 'connecting',
          transcript: '',
          unsent: '',
          level: 0,
          error: null,
          reconnecting: { attempt: 2, maxAttempts: 3 },
          muted: false,
          microphonePending: false,
          microphoneError: false,
          speakerFiltered: false,
          exitCountdown: null,
        },
      },
    });
  });
  expect(document.querySelector('.companion-voice-bar')?.getAttribute('data-state')).toBe(
    'reconnecting',
  );
  expect(phase()).toBe('bots.voiceMode.status.reconnecting');

  // Exhausted error state highlights error bar, renders alert banner, and offers Reconnect button.
  await act(async () => {
    receive({
      status: {
        ...baseStatus,
        state: {
          phase: 'error',
          transcript: '',
          unsent: '',
          level: 0,
          error: 'connection',
          reconnecting: null,
          muted: false,
          microphonePending: false,
          microphoneError: false,
          speakerFiltered: false,
          exitCountdown: null,
        },
      },
    });
  });
  expect(document.querySelector('.companion-voice-bar')?.getAttribute('data-state')).toBe('error');
  expect(phase()).toBe('bots.voiceMode.status.error');
  expect(screen.getByRole('alert').textContent).toContain('bots.voiceMode.errors.connection');
  fireEvent.click(screen.getByRole('button', { name: /bots.voiceMode.reconnect/ }));
  expect(window.electronAPI.voiceConversation.callCommand).toHaveBeenCalledWith({
    type: 'resume',
    sessionId: 'a',
  });
});

it('navigates ordinary floating calls back to /cc-agent/:sessionId and system voice settings', async () => {
  function LocationEcho() {
    const location = useLocation();
    return <output data-testid="location">{`${location.pathname}${location.search}`}</output>;
  }
  render(
    <MemoryRouter initialEntries={['/settings']}>
      <LocationEcho />
      <VoiceCallFloatingSlot />
      <GlobalVoiceCallHost />
    </MemoryRouter>,
  );
  await act(async () => {
    await sendVoiceCallCommand({
      type: 'start',
      sessionId: 'task-42',
      bot: { id: '', name: 'Fix voice bar', kind: 'session' },
    });
  });
  await act(async () => {});

  fireEvent.click(screen.getByRole('button', { name: 'bots.voiceMode.showDetails' }));
  fireEvent.click(screen.getByRole('button', { name: 'bots.voiceMode.openConversation' }));
  expect(screen.getByTestId('location').textContent).toBe('/cc-agent/task-42');
  expect(screen.queryByRole('dialog')).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'bots.voiceMode.showDetails' }));
  fireEvent.click(screen.getByRole('button', { name: 'bots.voiceMode.openSettings' }));
  expect(screen.getByTestId('location').textContent).toBe('/settings?tab=voice-input');
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('keeps the desktop voice toolbar focused on call controls while the task runs', async () => {
  render(<MainWindow />);
  expect(await begin('a')).toBe(true);

  await act(async () => {
    chat.light = { ...chat.light, isStreaming: true, agentStatus: { isRunning: true } };
    for (const listener of chat.listeners) listener();
  });

  expect(screen.queryByRole('button', { name: 'bots.voiceMode.stopTask' })).toBeNull();
  expect(screen.getByRole('button', { name: 'bots.voiceMode.mute' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'bots.voiceMode.end' })).toBeTruthy();
});

function parseTranslate3d(transform: string): { x: number; y: number } {
  const match = /translate3d\((-?\d+(?:\.\d+)?)px,\s*(-?\d+(?:\.\d+)?)px,\s*0(?:px)?\)/.exec(
    transform,
  );
  if (!match) throw new Error(`Expected translate3d transform, got: ${transform}`);
  return { x: Number(match[1]), y: Number(match[2]) };
}

function setWindowSize(width: number, height: number): () => void {
  const prevWidth = window.innerWidth;
  const prevHeight = window.innerHeight;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: height });
  return () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: prevWidth });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: prevHeight });
  };
}

it('floats out-of-flow with route avoidance when entering Settings and never shifts the Settings container', async () => {
  const restoreSize = setWindowSize(1280, 800);
  try {
    function RoutedWindow() {
      const navigate = useNavigate();
      const location = useLocation();
      const onTaskA = location.pathname === '/cc-agent/a';
      return (
        <>
          <main data-testid="main-column">
            <button onClick={() => navigate('/cc-agent/b')}>go-chat-b</button>
            <button onClick={() => navigate('/settings?tab=voice-input')}>go-settings</button>
            {onTaskA ? (
              <VoiceCallComposerSlot
                sessionId="a"
                questionBridge={bridge}
                blocked={false}
                openTask={vi.fn()}
              />
            ) : (
              <div data-testid="routed-content">{location.pathname}</div>
            )}
          </main>
          <VoiceCallFloatingSlot />
          <GlobalVoiceCallHost />
        </>
      );
    }

    render(
      <MemoryRouter initialEntries={['/cc-agent/a']}>
        <RoutedWindow />
      </MemoryRouter>,
    );
    expect(await begin('a')).toBe(true);
    expect(document.querySelector('.companion-voice-floating-slot')).toBeNull();

    // Moving to another chat mounts the floating slot outside <main> at top-center below the 46px header.
    fireEvent.click(screen.getByText('go-chat-b'));
    await act(async () => {});
    const slot = document.querySelector('.companion-voice-floating-slot') as HTMLElement;
    expect(slot).toBeTruthy();
    expect(screen.getByTestId('main-column').contains(slot)).toBe(false);
    expect(slot.getAttribute('data-floating-anchor')).toBe('top-center');
    expect(slot.hasAttribute('data-no-drag')).toBe(true);
    expect(parseTranslate3d(slot.style.transform)).toEqual({ x: 380, y: 54 });

    // Entering Settings moves the un-dragged overlay to bottom-right, leaving Settings layout and top-left back button untouched.
    fireEvent.click(screen.getByText('go-settings'));
    await act(async () => {});
    expect(screen.getByTestId('routed-content').textContent).toBe('/settings');
    expect(slot.getAttribute('data-floating-anchor')).toBe('bottom-right');
    const settingsPos = parseTranslate3d(slot.style.transform);
    expect(settingsPos.x).toBeGreaterThan(260);
    expect(settingsPos.y).toBeGreaterThan(400);

    // Popover opens upward when the floating bar sits in the lower half on Settings.
    fireEvent.click(screen.getByRole('button', { name: 'bots.voiceMode.showDetails' }));
    expect(screen.getByRole('dialog').getAttribute('data-side')).toBe('top');
  } finally {
    restoreSize();
  }
});

it('supports dragging, safe viewport clamping, popover collapse on drag, click-vs-drag guard, keyboard nudge, and double-click reset', async () => {
  const restoreSize = setWindowSize(1280, 800);
  try {
    render(
      <MemoryRouter initialEntries={['/settings']}>
        <VoiceCallFloatingSlot />
        <GlobalVoiceCallHost />
      </MemoryRouter>,
    );
    expect(await begin('a')).toBe(true);

    const slot = document.querySelector('.companion-voice-floating-slot') as HTMLElement;
    const handle = screen.getByRole('button', { name: 'bots.voiceMode.dragFloatingBar' });
    const detailsTrigger = screen.getByRole('button', { name: 'bots.voiceMode.showDetails' });
    const initial = parseTranslate3d(slot.style.transform);

    // Open transcript popover first; starting a drag must automatically collapse it.
    fireEvent.click(detailsTrigger);
    expect(screen.getByRole('dialog')).toBeTruthy();

    // Drag via grip handle toward top-left past the titlebar: must clamp to x>=12, y>=54.
    fireEvent.pointerDown(handle, { button: 0, clientX: 800, clientY: 740, pointerId: 1 });
    fireEvent.pointerMove(window, { clientX: -100, clientY: -200, pointerId: 1 });
    expect(slot.getAttribute('data-dragging')).toBe('true');
    expect(slot.getAttribute('data-floating-anchor')).toBe('custom');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(parseTranslate3d(slot.style.transform)).toEqual({ x: 12, y: 54 });
    fireEvent.pointerUp(window, { clientX: -100, clientY: -200, pointerId: 1 });
    expect(slot.getAttribute('data-dragging')).toBeNull();

    // Dragging from the identity area past 6px moves the bar and suppresses the trailing click so details do not pop open.
    fireEvent.pointerDown(detailsTrigger, { button: 0, clientX: 100, clientY: 80, pointerId: 2 });
    fireEvent.pointerMove(window, { clientX: 220, clientY: 160, pointerId: 2 });
    fireEvent.pointerUp(window, { clientX: 220, clientY: 160, pointerId: 2 });
    fireEvent.click(detailsTrigger);
    expect(parseTranslate3d(slot.style.transform)).toEqual({ x: 132, y: 134 });
    expect(screen.queryByRole('dialog')).toBeNull();

    // Action buttons (e.g. Mute) must never initiate drag and still toggle mute normally.
    const muteBtn = screen.getByRole('button', { name: 'bots.voiceMode.mute' });
    const posBeforeMute = parseTranslate3d(slot.style.transform);
    fireEvent.pointerDown(muteBtn, { button: 0, clientX: 400, clientY: 150, pointerId: 3 });
    fireEvent.pointerMove(window, { clientX: 500, clientY: 250, pointerId: 3 });
    fireEvent.pointerUp(window, { clientX: 500, clientY: 250, pointerId: 3 });
    expect(parseTranslate3d(slot.style.transform)).toEqual(posBeforeMute);

    // Keyboard nudge and window resize clamping.
    fireEvent.keyDown(handle, { key: 'ArrowRight', shiftKey: true });
    expect(parseTranslate3d(slot.style.transform)).toEqual({
      x: posBeforeMute.x + 48,
      y: posBeforeMute.y,
    });
    const restoreNarrow = setWindowSize(560, 420);
    fireEvent(window, new Event('resize'));
    const clampedNarrow = parseTranslate3d(slot.style.transform);
    expect(clampedNarrow.x).toBeLessThanOrEqual(560 - 520 - 12);
    expect(clampedNarrow.y).toBeGreaterThanOrEqual(54);
    restoreNarrow();
    fireEvent(window, new Event('resize'));

    // Double-clicking the grip handle resets cleanly back to Settings' bottom-right default.
    fireEvent.doubleClick(handle);
    expect(slot.getAttribute('data-floating-anchor')).toBe('bottom-right');
    expect(parseTranslate3d(slot.style.transform)).toEqual(initial);
  } finally {
    restoreSize();
  }
});
