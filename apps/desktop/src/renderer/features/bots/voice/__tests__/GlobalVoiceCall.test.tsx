// @vitest-environment jsdom
import { Profiler, StrictMode, useState } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({
    i18n: { language: 'en', resolvedLanguage: 'en' },
    t: (key: string) => key,
  }),
}));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn() }),
}));
const voiceSettings = vi.hoisted(() => ({
  microphoneDeviceId: null as string | null,
  playInteractionSound: undefined as boolean | undefined,
  wakeWordEnabled: false,
  wakeWordContinuousMode: false,
}));
vi.mock('@/hooks/useVoiceInputSettings', () => ({
  getVoiceInputSettings: () => voiceSettings,
  subscribeVoiceInputSettings: () => () => {},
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
const sessionBindingCalls = vi.hoisted(() => ({ spy: vi.fn() }));
vi.mock('@/hooks/useSessionBinding', () => ({
  useSessionBinding: (sessionId?: string) => {
    sessionBindingCalls.spy(sessionId);
    return { attached: false };
  },
}));

import type {
  VoiceCallCommand,
  VoiceCallStatus,
  VoiceCallStatusUpdate,
  VoiceConversationEvent,
} from '@/../shared/voiceConversation';
import { VoiceCallCoordinator } from '../../../../../main/voice-conversation/callCoordinator';
import type { WakeWordCaptureCommand, WakeWordDetection } from '../../../../../shared/wakeWordIpc';
import { WakeWordRuntime } from '../WakeWordRuntime';
import {
  GlobalVoiceCallHost,
  RemoteVoiceCallSurface,
  VoiceCallComposerSlot,
  VoiceCallFloatingSlot,
} from '../GlobalVoiceCall';
import {
  getVoiceCallLevel,
  getVoiceCallStatus,
  sendVoiceCallCommand,
  subscribeVoiceCallLevel,
  useVoiceCallSummary,
} from '../voiceCallStore';

const start = vi.fn(async (input: { callId: string }) => ({ callId: input.callId }));
const end = vi.fn(async () => {});
const wakeBlocked = vi.fn();
const onPowerStateChange = vi.fn<typeof window.electronAPI.voiceInput.onPowerStateChange>(
  () => () => {},
);
let coordinator: VoiceCallCoordinator;
let deliver: (command: VoiceCallCommand) => void = () => {};
let deliverEvent: (event: VoiceConversationEvent) => void = () => {};
let lastStartedCallId = '';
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
  start.mockReset();
  voiceSettings.microphoneDeviceId = null;
  voiceSettings.playInteractionSound = undefined;
  voiceSettings.wakeWordEnabled = false;
  voiceSettings.wakeWordContinuousMode = false;
  lastStartedCallId = '';
  deliverEvent = () => {};
  start.mockImplementation(async (input: { callId: string }) => {
    lastStartedCallId = input.callId;
    return { callId: input.callId };
  });
  chat.light = {
    pendingPermission: null,
    pendingAskUser: null,
    isStreaming: false,
    agentStatus: { isRunning: false },
    pendingQueue: [],
    queuePaused: false,
    steeringQueueClientIds: [],
  };
  coordinator = new VoiceCallCoordinator();
  coordinator.configure({
    hostSender: () => 1,
    send: (_sender, channel, payload) => {
      if (channel === 'voice-conversation:call-command') deliver(payload as VoiceCallCommand);
    },
    onActiveChange: () => {},
    onWakeWordBlockedChange: wakeBlocked,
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
        setCallSleeping: vi.fn(async () => ({ inputGeneration: 1 })),
        audio: vi.fn(),
        interrupt: vi.fn(async () => {}),
        onEvent: (callback: (event: VoiceConversationEvent) => void) => {
          deliverEvent = callback;
          return () => {
            deliverEvent = () => {};
          };
        },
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
      voiceInput: { onPowerStateChange },
      onAuthStateChange: () => () => {},
    },
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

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

it('keeps the error visible but releases wake capture until the next manual retry', async () => {
  vi.useFakeTimers();
  voiceSettings.playInteractionSound = false;
  start.mockRejectedValueOnce(new Error('offline'));
  render(<MainWindow />);
  expect(await begin()).toBe(true);
  expect(getVoiceCallStatus()).toMatchObject({ open: true, callId: null, state: { phase: 'error', error: 'connection' } });
  expect(wakeBlocked.mock.calls).toEqual([[true], [false]]);
  act(() => onPowerStateChange.mock.calls.at(-1)![0]({ reason: 'screen_locked' }));
  await act(() => vi.advanceTimersByTimeAsync(136_354));
  expect(wakeBlocked).toHaveBeenLastCalledWith(false);
  expect(start).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('alert').textContent).toContain('bots.voiceMode.errors.connection');
  fireEvent.click(screen.getByRole('button', { name: /bots.voiceMode.reconnect/ }));
  await act(async () => {});
  expect(start).toHaveBeenCalledTimes(2);
  expect(getVoiceCallStatus()?.state.phase).toBe('listening');
  expect(wakeBlocked).toHaveBeenLastCalledWith(true);
});

async function renderWakeCall() {
  vi.useFakeTimers();
  voiceSettings.playInteractionSound = false;
  const detection = {
    bot: { id: 'bot-a', name: 'Partner' }, sessionId: 'a', phrase: 'hi Partner', epoch: 1, detectedAt: Date.now(),
  };
  let detect: (value: WakeWordDetection) => void = () => {};
  let capture: (command: WakeWordCaptureCommand) => void = () => {};
  const wakeWord = {
    getStatus: async () => ({ listening: true, epoch: 1 }),
    onCapture: (callback: typeof capture) => {
      capture = callback;
      return () => {};
    },
    onDetected: (callback: typeof detect) => {
      detect = callback;
      return () => {};
    },
    onTriggerError: () => () => {},
    reportTiming: vi.fn(),
  };
  Object.assign(window.electronAPI, { wakeWord });
  render(<MainWindow />);
  render(<MemoryRouter><WakeWordRuntime /></MemoryRouter>);
  await act(async () => {});
  const wakeAgain = async (epoch = 1) => {
    await act(async () => detect({ ...detection, epoch, detectedAt: Date.now() }));
    await act(() => vi.advanceTimersByTimeAsync(500));
  };
  return { wakeAgain, capture };
}

it.each([
  { reason: 'screen_locked', waking: false },
  { reason: 'system_suspend', waking: false },
  { reason: 'screen_locked', waking: true },
] as const)(
  'retires a sleeping call on $reason (wake pending: $waking) and accepts a fresh wake',
  async ({ reason, waking }) => {
    voiceSettings.wakeWordEnabled = true;
    voiceSettings.wakeWordContinuousMode = true;
    const { wakeAgain, capture } = await renderWakeCall();
    await wakeAgain();
    const sleepingId = lastStartedCallId;
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(getVoiceCallStatus()?.state.phase).toBe('sleeping');
    expect(wakeBlocked).toHaveBeenLastCalledWith(false);
    const startsBeforePower = audio.start.mock.calls.length;
    const confirmation = Promise.withResolvers<{ inputGeneration: number }>();
    if (waking) {
      const setSleeping = vi.mocked(window.electronAPI.voiceConversation.setCallSleeping);
      setSleeping.mockReturnValueOnce(confirmation.promise);
      await wakeAgain();
      expect(setSleeping).toHaveBeenLastCalledWith(sleepingId, false, 1);
    }
    act(() => {
      capture({ enabled: false, epoch: 2 });
      onPowerStateChange.mock.calls.at(-1)![0]({ reason });
    });
    confirmation.resolve({ inputGeneration: 2 });
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(end).toHaveBeenCalledExactlyOnceWith(sleepingId);
    expect(audio.start).toHaveBeenCalledTimes(startsBeforePower);
    expect(wakeBlocked).toHaveBeenLastCalledWith(false);
    expect(getVoiceCallStatus()).toBeNull();
    await wakeAgain();
    act(() => capture({ enabled: true, epoch: 3 }));
    expect(start).toHaveBeenCalledTimes(1);
    await wakeAgain(3);
    expect(start).toHaveBeenCalledTimes(2);
    expect(start.mock.calls[1]![0]).toMatchObject({ wakeEpoch: 3 });
    expect(lastStartedCallId).not.toBe(sleepingId);
    expect(getVoiceCallStatus()?.state.phase).toBe('listening');
  },
);

it('keeps an active call paused across overlapping lock and suspend events', async () => {
  const { wakeAgain } = await renderWakeCall();
  await wakeAgain();
  const notify = onPowerStateChange.mock.calls.at(-1)![0];
  act(() => {
    notify({ reason: 'screen_locked' });
    notify({ reason: 'system_suspend' });
  });
  await act(() => vi.advanceTimersByTimeAsync(500));
  expect(end).toHaveBeenCalledTimes(1);
  expect(getVoiceCallStatus()).toMatchObject({ open: true, callId: null, state: { phase: 'paused' } });
  expect(wakeBlocked).toHaveBeenLastCalledWith(true);
  expect(start).toHaveBeenCalledTimes(1);
});

it('starts a fresh wake call after repeated terminal failures without dismissing the error by hand', async () => {
  start.mockRejectedValueOnce(new Error('[VOICE_QUOTA_EXCEEDED] quota'))
    .mockRejectedValueOnce(new Error('network unavailable'));
  const { wakeAgain } = await renderWakeCall();
  await wakeAgain();
  expect(getVoiceCallStatus()?.state.error).toBe('quota');
  const staleEvent = deliverEvent;
  const failedId = start.mock.calls[0]![0].callId;
  await act(() => vi.advanceTimersByTimeAsync(4000));
  expect(start).toHaveBeenCalledTimes(1);
  await wakeAgain();
  expect(start).toHaveBeenCalledTimes(2);
  expect(getVoiceCallStatus()?.state.error).toBe('connection');
  await act(() => vi.advanceTimersByTimeAsync(4000));
  await wakeAgain();
  expect(start).toHaveBeenCalledTimes(3);
  expect(new Set(start.mock.calls.map(([input]) => input.callId)).size).toBe(3);
  expect(start.mock.calls[2]![0]).toMatchObject({ wakeEpoch: 1 });
  await act(async () => staleEvent({ callId: failedId, event: { type: 'error', text: 'quota' } }));
  expect(getVoiceCallStatus()).toMatchObject({ callId: lastStartedCallId, state: { phase: 'listening' } });
  expect(wakeBlocked).toHaveBeenLastCalledWith(true);
});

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

it('routes a hotword resume through Main even while the local host owns other commands', async () => {
  render(<MainWindow />);
  await begin();
  const local = window.electronAPI.voiceConversation.callCommand;
  vi.mocked(local).mockClear();

  await act(async () => {
    expect(await sendVoiceCallCommand({ type: 'resume', sessionId: 'a' })).toBe(true);
  });
  expect(local).not.toHaveBeenCalled();

  vi.mocked(local).mockResolvedValueOnce({ ok: false });
  await act(async () => {
    expect(
      await sendVoiceCallCommand({ type: 'resume', sessionId: 'a', wakeEpoch: 3 }),
    ).toBe(false);
  });
  expect(local).toHaveBeenCalledExactlyOnceWith({ type: 'resume', sessionId: 'a', wakeEpoch: 3 });
});

it('ends a sleeping call through Main after the host rerenders without a new presentation', async () => {
  vi.useFakeTimers();
  render(<MainWindow />);
  await begin();
  expect(lastStartedCallId).not.toBe('');
  fireEvent.click(screen.getByText('go-b'));
  await act(async () => {});

  let resolved: (() => void) | null = null;
  end.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        resolved = resolve;
      }),
  );
  let accepted = false;
  await act(async () => {
    accepted = await sendVoiceCallCommand({
      type: 'end',
      sessionId: 'a',
      wakeEpoch: 7,
    });
  });
  expect(accepted).toBe(true);
  expect(end).toHaveBeenCalledExactlyOnceWith(lastStartedCallId, 7);
  expect(vi.mocked(window.electronAPI.voiceConversation.publishCallStatus).mock.calls.at(-1)?.[0])
    .toMatchObject({ status: { open: false, sessionId: 'a' } });

  await act(async () => {
    resolved?.();
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(400);
  });
  expect(publishCallStatus).toHaveBeenLastCalledWith({ status: null });
  expect(document.querySelector('.companion-voice-toolbar')).toBeNull();
});

it('ignores a late teardown of a sleeping call after the host starts a replacement', async () => {
  vi.useFakeTimers();
  render(<MainWindow />);
  await begin();
  const deferred = Promise.withResolvers<Awaited<ReturnType<typeof end>>>();
  vi.mocked(window.electronAPI.voiceConversation.end).mockImplementationOnce(() => deferred.promise);
  await act(async () => {
    await sendVoiceCallCommand({ type: 'end', sessionId: 'a', wakeEpoch: 7 });
  });
  await act(async () => {
    await sendVoiceCallCommand({ type: 'end', sessionId: 'a' });
  });
  expect(await begin('b')).toBe(true);
  await act(async () => {
    deferred.resolve(undefined);
    await vi.advanceTimersByTimeAsync(500);
  });
  expect(vi.mocked(window.electronAPI.voiceConversation.publishCallStatus).mock.calls.at(-1)?.[0]).toMatchObject({
    status: { open: true, sessionId: 'b' },
  });
});

it('publishes a closed status while Main tears down a cross-buddy wake and restores it on refusal', async () => {
  render(<MainWindow />);
  await begin();
  const local = window.electronAPI.voiceConversation;
  vi.mocked(local.end).mockClear();
  vi.mocked(local.publishCallStatus).mockClear();

  const deferredEnd = Promise.withResolvers<Awaited<ReturnType<typeof end>>>();
  vi.mocked(local.end).mockImplementationOnce(
    () =>
      deferredEnd.promise,
  );
  await act(async () => {
    expect(
      await sendVoiceCallCommand({ type: 'end', sessionId: 'a', wakeEpoch: 7 }),
    ).toBe(true);
  });
  expect(vi.mocked(local.publishCallStatus).mock.calls.at(-1)?.[0]).toMatchObject({
    status: { open: false, sessionId: 'a' },
  });

  await act(async () => {
    deferredEnd.reject(new Error('VOICE_WAKE_REVOKED'));
  });
  expect(vi.mocked(local.publishCallStatus).mock.calls.at(-1)?.[0]).toMatchObject({
    status: { open: true, sessionId: 'a' },
  });
  expect(screen.getByTestId('page-a').querySelector('.companion-voice-toolbar')).toBeTruthy();
});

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

it('shows a sleeping call as locally waiting and wakes it from the toolbar', async () => {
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
  await act(async () => {
    receive({
      status: {
        open: true,
        bot: { id: 'bot-a', name: 'Cindy' },
        sessionId: 'a',
        callId: 'call-1',
        loading: false,
        blocked: false,
        configurationError: false,
        questionPending: false,
        questionElsewhere: false,
        state: {
          phase: 'sleeping',
          transcript: '',
          unsent: '',
          level: 0,
          error: null,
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
  expect(document.querySelector('.companion-voice-bar')).toBeTruthy();
  expect(phase()).toBe('bots.voiceMode.status.sleeping');
  fireEvent.click(screen.getByRole('button', { name: 'bots.voiceMode.wake' }));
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

    fireEvent.click(screen.getByText('go-chat-b'));
    await act(async () => {});
    const slot = document.querySelector('.companion-voice-floating-slot') as HTMLElement;
    expect(slot).toBeTruthy();
    expect(screen.getByTestId('main-column').contains(slot)).toBe(false);
    expect(slot.getAttribute('data-floating-anchor')).toBe('top-center');
    expect(slot.hasAttribute('data-no-drag')).toBe(true);
    expect(parseTranslate3d(slot.style.transform)).toEqual({ x: 380, y: 54 });

    fireEvent.click(screen.getByText('go-settings'));
    await act(async () => {});
    expect(screen.getByTestId('routed-content').textContent).toBe('/settings');
    expect(slot.getAttribute('data-floating-anchor')).toBe('bottom-right');
    const settingsPos = parseTranslate3d(slot.style.transform);
    expect(settingsPos.x).toBeGreaterThan(260);
    expect(settingsPos.y).toBeGreaterThan(400);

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

    fireEvent.click(detailsTrigger);
    expect(screen.getByRole('dialog')).toBeTruthy();

    fireEvent.pointerDown(handle, { button: 0, clientX: 800, clientY: 740, pointerId: 1 });
    fireEvent.pointerMove(window, { clientX: -100, clientY: -200, pointerId: 1 });
    expect(slot.getAttribute('data-dragging')).toBe('true');
    expect(slot.getAttribute('data-floating-anchor')).toBe('custom');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(parseTranslate3d(slot.style.transform)).toEqual({ x: 12, y: 54 });
    fireEvent.pointerUp(window, { clientX: -100, clientY: -200, pointerId: 1 });
    expect(slot.getAttribute('data-dragging')).toBeNull();

    fireEvent.pointerDown(detailsTrigger, { button: 0, clientX: 100, clientY: 80, pointerId: 2 });
    fireEvent.pointerMove(window, { clientX: 220, clientY: 160, pointerId: 2 });
    fireEvent.pointerUp(window, { clientX: 220, clientY: 160, pointerId: 2 });
    fireEvent.click(detailsTrigger);
    expect(parseTranslate3d(slot.style.transform)).toEqual({ x: 132, y: 134 });
    expect(screen.queryByRole('dialog')).toBeNull();

    const muteBtn = screen.getByRole('button', { name: 'bots.voiceMode.mute' });
    const posBeforeMute = parseTranslate3d(slot.style.transform);
    fireEvent.pointerDown(muteBtn, { button: 0, clientX: 400, clientY: 150, pointerId: 3 });
    fireEvent.pointerMove(window, { clientX: 500, clientY: 250, pointerId: 3 });
    fireEvent.pointerUp(window, { clientX: 500, clientY: 250, pointerId: 3 });
    expect(parseTranslate3d(slot.style.transform)).toEqual(posBeforeMute);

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

    fireEvent.doubleClick(handle);
    expect(slot.getAttribute('data-floating-anchor')).toBe('bottom-right');
    expect(parseTranslate3d(slot.style.transform)).toEqual(initial);
  } finally {
    restoreSize();
  }
});

it.each([
  {
    label: 'ordinary remote task',
    sessionId: 'remote-task-1',
    bot: {
      id: '',
      name: 'Mac Studio Task',
      kind: 'session' as const,
      deviceId: 'mac-studio',
      deviceName: 'Dash Mac Studio',
    },
    expectedConversationPath: '/cc-agent/remote-task-1?device=mac-studio',
  },
  {
    label: 'remote companion',
    sessionId: 'remote-bot-sess',
    bot: {
      id: 'cindy-default',
      name: 'Cindy',
      deviceId: 'mac-studio',
      deviceName: 'Dash Mac Studio',
    },
    expectedConversationPath: '/bots/remote/mac-studio/cindy-default/session/remote-bot-sess',
  },
])(
  'routes $label floating calls and skips local session binding',
  async ({ sessionId, bot, expectedConversationPath }) => {
    sessionBindingCalls.spy.mockClear();
    function Echo() {
      const location = useLocation();
      const summary = useVoiceCallSummary();
      return (
        <>
          <output data-testid="location">{`${location.pathname}${location.search}`}</output>
          <output data-testid="summary-device">{summary.deviceId ?? ''}</output>
        </>
      );
    }
    render(
      <MemoryRouter initialEntries={['/settings']}>
        <Echo />
        <VoiceCallFloatingSlot />
        <GlobalVoiceCallHost />
      </MemoryRouter>,
    );

    await act(async () => {
      await sendVoiceCallCommand({
        type: 'start',
        sessionId,
        bot,
      });
    });
    await act(async () => {});

    expect(screen.getByTestId('summary-device').textContent).toBe('mac-studio');
    expect(sessionBindingCalls.spy).toHaveBeenCalledWith(undefined);
    fireEvent.click(screen.getByRole('button', { name: 'bots.voiceMode.showDetails' }));
    fireEvent.click(screen.getByRole('button', { name: 'bots.voiceMode.openConversation' }));
    expect(screen.getByTestId('location').textContent).toBe(expectedConversationPath);

    fireEvent.click(screen.getByRole('button', { name: 'bots.voiceMode.showDetails' }));
    fireEvent.click(screen.getByRole('button', { name: 'bots.voiceMode.openSettings' }));
    expect(screen.getByTestId('location').textContent).toBe('/settings?tab=voice-input');
  },
);

function makePcmFrame(amplitude: number): { pcm16k: ArrayBuffer; trace: { chunkIndex: number } } {
  const samples = new Int16Array(640);
  samples.fill(amplitude);
  return { pcm16k: samples.buffer, trace: { chunkIndex: 0 } };
}

async function runMessagePortBurst(count: number, onTick: (index: number) => void): Promise<unknown> {
  const prevAct = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  const channel = new MessageChannel();
  let caught: unknown = null;
  let seen = 0;
  try {
    await new Promise<void>((resolve) => {
      channel.port1.onmessage = () => {
        try {
          seen += 1;
          onTick(seen);
          if (seen >= count) resolve();
        } catch (error) {
          caught = error;
          resolve();
        }
      };
      for (let i = 1; i <= count; i += 1) channel.port2.postMessage(i);
    });
  } finally {
    channel.port1.close();
    channel.port2.close();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevAct;
  }
  return caught;
}

it('does not hit React error #185 or cascade host commits during MessagePort burst of microphone PCM frames', async () => {
  voiceSettings.playInteractionSound = false;
  let hostCommits = 0;
  let summaryCommits = 0;
  function SummaryObserver() {
    const summary = useVoiceCallSummary();
    return (
      <Profiler id="summary" onRender={() => { summaryCommits += 1; }}>
        <output data-testid="summary-open">{String(summary.open)}</output>
      </Profiler>
    );
  }
  render(
    <MemoryRouter>
      <SummaryObserver />
      <VoiceCallFloatingSlot />
      <Profiler id="host" onRender={() => { hostCommits += 1; }}>
        <GlobalVoiceCallHost />
      </Profiler>
      <VoiceCallComposerSlot sessionId="a" blocked={false} openTask={vi.fn()} />
    </MemoryRouter>,
  );
  expect(await begin('a')).toBe(true);
  const pushPcm = audio.onPcm16k.mock.calls.at(-1)?.[0] as
    | ((chunk: { pcm16k: ArrayBuffer; trace: unknown }) => void)
    | undefined;
  expect(pushPcm).toBeTypeOf('function');

  const hostBeforeBurst = hostCommits;
  const summaryBeforeBurst = summaryCommits;

  const burstError = await runMessagePortBurst(60, (index) => {
    pushPcm!(makePcmFrame(300 + index * 40));
  });
  expect(burstError).toBeNull();
  expect(hostCommits - hostBeforeBurst).toBe(0);
  expect(summaryCommits - summaryBeforeBurst).toBe(0);
});

it('updates meter DOM smoothly with zero host commits and throttled IPC during sustained 25Hz microphone PCM frames', async () => {
  vi.useFakeTimers();
  voiceSettings.playInteractionSound = false;
  let hostCommits = 0;
  let summaryCommits = 0;
  function SummaryObserver() {
    const summary = useVoiceCallSummary();
    return (
      <Profiler id="summary" onRender={() => { summaryCommits += 1; }}>
        <output data-testid="summary-open">{String(summary.open)}</output>
      </Profiler>
    );
  }
  render(
    <MemoryRouter>
      <SummaryObserver />
      <VoiceCallFloatingSlot />
      <Profiler id="host" onRender={() => { hostCommits += 1; }}>
        <GlobalVoiceCallHost />
      </Profiler>
      <VoiceCallComposerSlot sessionId="a" blocked={false} openTask={vi.fn()} />
    </MemoryRouter>,
  );
  expect(await begin('a')).toBe(true);
  const pushPcm = audio.onPcm16k.mock.calls.at(-1)?.[0] as
    | ((chunk: { pcm16k: ArrayBuffer; trace: unknown }) => void)
    | undefined;
  expect(pushPcm).toBeTypeOf('function');

  const hostBeforeSustained = hostCommits;
  const summaryBeforeSustained = summaryCommits;
  const publishBeforeSustained = publishCallStatus.mock.calls.length;
  for (let i = 0; i < 25; i += 1) {
    pushPcm!(makePcmFrame(800 + (i % 5) * 600));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(40);
    });
  }
  expect(hostCommits - hostBeforeSustained).toBe(0);
  expect(summaryCommits - summaryBeforeSustained).toBe(0);
  const sustainedPublishes = publishCallStatus.mock.calls.length - publishBeforeSustained;
  expect(sustainedPublishes).toBeGreaterThan(0);
  expect(sustainedPublishes).toBeLessThanOrEqual(11);

  const meterBars = Array.from(document.querySelectorAll<HTMLElement>('.companion-voice-meter > span'));
  expect(meterBars.length).toBe(4);
  expect(meterBars.some((bar) => bar.style.transform !== 'scaleY(0.16)')).toBe(true);

  pushPcm!(makePcmFrame(0));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(120);
  });
  expect(meterBars.every((bar) => bar.style.transform === 'scaleY(0.16)')).toBe(true);
});

it('does not hit React error #185 during rapid non-level transcript bursts', async () => {
  voiceSettings.playInteractionSound = false;
  render(
    <MemoryRouter>
      <VoiceCallFloatingSlot />
      <GlobalVoiceCallHost />
      <VoiceCallComposerSlot sessionId="a" blocked={false} openTask={vi.fn()} />
    </MemoryRouter>,
  );
  expect(await begin('a')).toBe(true);
  expect(lastStartedCallId).toBeTruthy();

  const burstError = await runMessagePortBurst(60, (index) => {
    deliverEvent({
      callId: lastStartedCallId,
      event: { type: 'draft', text: `word-${index}` },
    });
  });
  expect(burstError).toBeNull();
});

const remoteStatus: VoiceCallStatus = {
  open: true,
  bot: { id: 'bot-a', name: 'Partner' },
  sessionId: 'a',
  callId: 'call-remote',
  state: {
    phase: 'listening',
    transcript: '',
    unsent: '',
    level: 0.25,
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
};

it('updates secondary window meter levels without re-rendering RemoteVoiceCallSurface or resurrecting closed calls', async () => {
  let receive: (update: VoiceCallStatusUpdate) => void = () => {};
  let resolveBootstrap!: (value: VoiceCallStatus | null) => void;
  window.electronAPI.voiceConversation.callStatus = () =>
    new Promise<VoiceCallStatus | null>((resolve) => {
      resolveBootstrap = resolve;
    });
  window.electronAPI.voiceConversation.onCallStatus = (callback) => {
    receive = callback;
    return () => {};
  };

  let remoteCommits = 0;
  render(
    <MemoryRouter>
      <VoiceCallFloatingSlot />
      <Profiler id="remote-surface" onRender={() => { remoteCommits += 1; }}>
        <RemoteVoiceCallSurface />
      </Profiler>
    </MemoryRouter>,
  );
  await act(async () => {});

  await act(async () => {
    receive({ status: remoteStatus });
  });
  await act(async () => {});
  const meterBars = Array.from(document.querySelectorAll<HTMLElement>('.companion-voice-meter > span'));
  expect(meterBars.length).toBe(4);
  expect(meterBars[2]!.style.transform).toBe(`scaleY(${0.16 + 0.25 * 1 * 0.84})`);

  const commitsBeforeLevels = remoteCommits;
  await act(async () => {
    for (let i = 1; i <= 25; i += 1) {
      receive({ level: (i % 10) / 10 });
    }
  });
  expect(remoteCommits - commitsBeforeLevels).toBe(0);
  expect(meterBars[2]!.style.transform).toBe(`scaleY(${0.16 + 0.5 * 1 * 0.84})`);

  await act(async () => {
    receive({ status: null });
  });
  await act(async () => {
    resolveBootstrap(remoteStatus);
  });
  await act(async () => {});
  expect(document.querySelector('.companion-voice-toolbar')).toBeNull();
});

it.each([
  { scenario: 'cold subscription', previous: undefined, current: remoteStatus.callId, liveLevel: 0.7 },
  { scenario: 'same call', previous: remoteStatus.callId, current: remoteStatus.callId, liveLevel: 0.7 },
  { scenario: 'same level as cached', previous: remoteStatus.callId, current: remoteStatus.callId, liveLevel: 0.25 },
  { scenario: 'call id assigned', previous: null, current: remoteStatus.callId, liveLevel: 0.7 },
  { scenario: 'new call', previous: remoteStatus.callId, current: 'replacement', liveLevel: 0.7 },
  { scenario: 'call closed', previous: remoteStatus.callId, current: null, liveLevel: 0 },
])('applies the ordered remote status stream after $scenario', async ({ previous, current, liveLevel }) => {
  let receive: (update: VoiceCallStatusUpdate) => void = () => {};
  const pending: VoiceCallStatusUpdate[] = [];
  const replies: (() => void)[] = [];
  const deliverPending = () => {
    for (const update of pending.splice(0)) receive(update);
  };
  coordinator.configure({
    hostSender: () => 1,
    send: (sender, channel, update) => {
      if (sender === 2 && channel === 'voice-conversation:call-status-changed') {
        pending.push(update as VoiceCallStatusUpdate);
      }
    },
    onActiveChange: () => {},
    leaseHeld: () => false,
  });
  window.electronAPI.voiceConversation.onCallStatus = (callback) => {
    receive = callback;
    return () => { receive = () => {}; };
  };
  window.electronAPI.voiceConversation.callStatus = () => {
    const snapshot = coordinator.subscribe(2);
    return new Promise<VoiceCallStatus | null>((resolve) => {
      replies.push(() => resolve(snapshot));
    });
  };
  if (previous !== undefined) {
    const unsubscribeInitial = subscribeVoiceCallLevel(vi.fn());
    coordinator.publish(1, { status: { ...remoteStatus, callId: previous } });
    deliverPending();
    unsubscribeInitial();
  }

  const latest = current === null
    ? null
    : { ...remoteStatus, callId: current, state: { ...remoteStatus.state, transcript: 'current', level: 0.1 } };
  coordinator.publish(1, { status: latest });
  deliverPending();
  const unsubscribe = subscribeVoiceCallLevel(vi.fn());
  try {
    if (latest) coordinator.publish(1, { level: liveLevel });
    deliverPending();
    for (const reply of replies.reverse()) reply();
    await Promise.resolve();

    if (latest) {
      expect(getVoiceCallStatus()).toMatchObject({ callId: current, state: { transcript: 'current' } });
    } else {
      expect(getVoiceCallStatus()).toBeNull();
    }
    expect(getVoiceCallLevel()).toBe(liveLevel);
  } finally {
    coordinator.publish(1, { status: null });
    deliverPending();
    unsubscribe();
  }
});

it('cleans up armed publisher level timers under StrictMode unmount and rejects stale callbacks after call replacement', async () => {
  vi.useFakeTimers();
  voiceSettings.playInteractionSound = false;
  const view = render(
    <StrictMode>
      <MemoryRouter>
        <VoiceCallFloatingSlot />
        <GlobalVoiceCallHost />
        <VoiceCallComposerSlot sessionId="a" blocked={false} openTask={vi.fn()} />
      </MemoryRouter>
    </StrictMode>,
  );
  expect(await begin('a')).toBe(true);
  const pushPcmA = audio.onPcm16k.mock.calls.at(-1)?.[0] as (chunk: {
    pcm16k: ArrayBuffer;
    trace: unknown;
  }) => void;
  pushPcmA(makePcmFrame(2000));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10);
  });
  pushPcmA(makePcmFrame(3500));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60);
  });
  view.unmount();
  const publishesAfterUnmount = publishCallStatus.mock.calls.length;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(300);
  });
  expect(publishCallStatus.mock.calls.length).toBe(publishesAfterUnmount);

  render(
    <MemoryRouter>
      <VoiceCallFloatingSlot />
      <GlobalVoiceCallHost />
      <VoiceCallComposerSlot sessionId="a" blocked={false} openTask={vi.fn()} />
      <VoiceCallComposerSlot sessionId="b" blocked={false} openTask={vi.fn()} />
    </MemoryRouter>,
  );
  expect(await begin('a')).toBe(true);
  const oldPushPcm = audio.onPcm16k.mock.calls.at(-1)?.[0] as (chunk: {
    pcm16k: ArrayBuffer;
    trace: unknown;
  }) => void;
  oldPushPcm(makePcmFrame(2000));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10);
  });
  oldPushPcm(makePcmFrame(4000));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60);
  });

  const startsBeforeReplace = start.mock.calls.length;
  await act(async () => {
    expect(await sendVoiceCallCommand({ type: 'end', sessionId: 'a' })).toBe(true);
  });
  expect(await begin('b')).toBe(true);
  expect(start.mock.calls.length).toBeGreaterThan(startsBeforeReplace);
  const publishIndexAfterReplace = publishCallStatus.mock.calls.length;
  oldPushPcm(makePcmFrame(4500));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(300);
  });
  const leaked = publishCallStatus.mock.calls
    .slice(publishIndexAfterReplace)
    .filter(([payload]) => 'level' in payload && payload.level > 0);
  expect(leaked).toEqual([]);
});

it('attaches live audio level to full status updates and isolates standalone level subscriptions', async () => {
  vi.useFakeTimers();
  voiceSettings.playInteractionSound = false;
  render(
    <MemoryRouter>
      <VoiceCallFloatingSlot />
      <GlobalVoiceCallHost />
      <VoiceCallComposerSlot sessionId="a" blocked={false} openTask={vi.fn()} />
    </MemoryRouter>,
  );
  expect(await begin('a')).toBe(true);
  const pushPcm = audio.onPcm16k.mock.calls.at(-1)?.[0] as (chunk: {
    pcm16k: ArrayBuffer;
    trace: unknown;
  }) => void;

  pushPcm(makePcmFrame(2500));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(20);
  });
  await act(async () => {
    deliverEvent({ callId: lastStartedCallId, event: { type: 'draft', text: 'hello' } });
  });
  const lastFullStatusCall = [...publishCallStatus.mock.calls]
    .reverse()
    .find(([payload]) => 'status' in payload && payload.status !== null);
  expect(lastFullStatusCall?.[0]).toMatchObject({
    status: {
      state: {
        transcript: 'hello',
        level: 0.5,
      },
    },
  });

  cleanup();
  let receive: (update: unknown) => void = () => {};
  window.electronAPI.voiceConversation.onCallStatus = (callback) => {
    receive = callback as typeof receive;
    return () => {};
  };
  const levelListener = vi.fn();
  const unsubscribe = subscribeVoiceCallLevel(levelListener);
  receive({
    status: {
      open: true,
      bot: { id: 'bot-a', name: 'Partner' },
      sessionId: 'a',
      callId: 'call-level-only',
      state: {
        phase: 'listening',
        transcript: '',
        unsent: '',
        level: 0.3,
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
  expect(getVoiceCallLevel()).toBe(0.3);
  receive({ level: 0.7 });
  expect(getVoiceCallLevel()).toBe(0.7);
  expect(levelListener).toHaveBeenCalledTimes(2);
  receive({ status: null });
  expect(getVoiceCallLevel()).toBe(0);
  unsubscribe();
});

it('publishes the server-confirmed realtime model with call status and updates it on model changes', async () => {
  start.mockImplementationOnce(async (input: { callId: string }) => {
    lastStartedCallId = input.callId;
    return { callId: input.callId, serverModel: 'gpt-realtime-2-2026-09-01' };
  });
  render(<MainWindow />);
  expect(await begin()).toBe(true);
  const latestStatus = () =>
    [...publishCallStatus.mock.calls]
      .reverse()
      .find(([payload]) => 'status' in payload && payload.status !== null)?.[0];
  expect(latestStatus()).toMatchObject({
    status: { state: { serverModel: 'gpt-realtime-2-2026-09-01' } },
  });
  await act(async () => {
    deliverEvent({
      callId: lastStartedCallId,
      event: { type: 'realtime-model', serverModel: 'gpt-realtime-2-2026-10-01' },
    });
  });
  expect(latestStatus()).toMatchObject({
    status: { state: { serverModel: 'gpt-realtime-2-2026-10-01' } },
  });
});

it('renders the published server model in a secondary window and clears it when the status omits it', async () => {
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
  await act(async () => {
    receive({
      status: {
        ...remoteStatus,
        state: { ...remoteStatus.state, serverModel: 'gpt-realtime-2-2026-09-01' },
      },
    });
  });
  expect(screen.getByText('gpt-realtime-2-2026-09-01')).toBeTruthy();
  await act(async () => {
    receive({ status: remoteStatus });
  });
  expect(screen.queryByText('gpt-realtime-2-2026-09-01')).toBeNull();
});
