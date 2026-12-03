// @vitest-environment jsdom
import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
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
  light: { pendingPermission: null as unknown, pendingAskUser: null as unknown },
  empty: { pendingPermission: null, pendingAskUser: null },
  full: { messages: [] },
  listeners: new Set<() => void>(),
}));
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    subscribeLight: (id: string, listener: () => void) => {
      if (id !== 'a') return () => {};
      chat.listeners.add(listener);
      return () => chat.listeners.delete(listener);
    },
    subscribe: () => () => {},
    getLightSnapshot: (id: string) => id === 'a' ? chat.light : chat.empty,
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
  chat.light = { pendingPermission: null, pendingAskUser: null };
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
      deviceLink: { subscribe: vi.fn(async () => {}), unsubscribe: vi.fn(async () => {}) },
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
  expect(screen.getByRole('button', { name: 'bots.voiceMode.openConversation' })).toBeTruthy();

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

it('stops a remote microphone for the home chat approval and waits for an explicit resume', async () => {
  const choice = { mode: 'realtime', providerId: 'mine', agent: 'codex',
    modelId: 'gpt-realtime', protocol: 'openai-realtime', voice: 'marin' } as const;
  const api = window.electronAPI.voiceConversation;
  api.preference = async () => ({ selection: null, customized: true, realtimeSelection: choice });
  api.realtimeModels = async () => [{ ...choice, id: choice.modelId, name: 'Realtime',
    providerName: 'Mine', protocolLocked: true }];
  const link = window.electronAPI.deviceLink;
  let acknowledge!: () => void;
  vi.mocked(link.subscribe).mockReturnValueOnce(new Promise<{ ok: true }>((resolve) => { acknowledge = () => resolve({ ok: true }); }));
  render(<MainWindow />);
  await act(async () => {
    await sendVoiceCallCommand({ type: 'start', sessionId: 'a', bot: { id: 'partner', deviceId: 'home', name: 'Partner' } });
  });
  expect(link.subscribe).toHaveBeenCalledWith('home', ['session:a']);
  expect(audio.start).not.toHaveBeenCalled();
  await act(async () => { acknowledge(); });
  expect(audio.start).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByText('go-settings'));
  expect(link.unsubscribe).not.toHaveBeenCalled();
  const setPermission = async (pendingPermission: unknown) => act(async () => {
    chat.light = { ...chat.light, pendingPermission };
    for (const listener of chat.listeners) listener();
  });
  await setPermission({ id: 'approval' });
  expect(phase()).toBe('bots.voiceMode.status.confirmation');
  expect(audio.stop).toHaveBeenCalledTimes(1);
  const resume = () => screen.getByRole('button', { name: /bots.voiceMode.resume/ }) as HTMLButtonElement;
  expect(resume().disabled).toBe(true);
  await setPermission(null);
  expect(resume().disabled).toBe(false);
  expect(audio.start).toHaveBeenCalledTimes(1);
  await act(async () => { fireEvent.click(resume()); });
  expect(audio.start).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole('button', { name: /bots.voiceMode.end/ }));
  expect(link.unsubscribe).toHaveBeenCalledWith('home', ['session:a']);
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
