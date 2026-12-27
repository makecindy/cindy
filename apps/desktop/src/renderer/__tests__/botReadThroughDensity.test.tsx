// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MessageStream } from '@/components/chat/MessageStream';
import { setDisplayDensity } from '@/components/chat/useAnswersOnly';
import { clearMessageViewportHeightCache } from '@/components/chat/useMessageViewport';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import type { ChatMessage } from '@/lib/makerChatStore';
import { clearSessionScroll } from '@/lib/sessionScrollStore';

const SESSION = 'bot-read-density';
const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
const messages: ChatMessage[] = [
  { clientId: 'u', role: 'user', content: 'Hi', createdAt: at(1) },
  { clientId: 'a', role: 'assistant', content: 'Hello', replyToClientId: 'u', turnCompleted: true, createdAt: at(2) },
  { clientId: 'machine', role: 'user', content: 'Continue', automationOrigin: { kind: 'session' }, createdAt: at(3) },
  { clientId: 'receipt', role: 'assistant', content: 'Machine finished', replyToClientId: 'machine', turnCompleted: true, createdAt: at(4) },
];

let frames: Map<number, FrameRequestCallback>;
let sequence: number;

async function flushFrames(): Promise<void> {
  for (let pass = 0; pass < 12 && frames.size > 0; pass += 1) {
    const callbacks = [...frames.values()];
    frames.clear();
    await act(async () => { callbacks.forEach((callback) => callback(pass * 16)); });
  }
}

async function mount(onRead: (at: number) => void): Promise<void> {
  render(
    <MemoryRouter>
      <Tooltip.Provider>
        <ConfirmDialogProvider>
          <MessageStream
            sessionId={SESSION}
            workingDir="/tmp"
            messages={messages}
            historyLoaded
            isSessionStreaming={false}
            isPlanTurnWorking={false}
            simplifiedBotConversation
            onBotReadThrough={onRead}
          />
        </ConfirmDialogProvider>
      </Tooltip.Provider>
    </MemoryRouter>,
  );
  await act(async () => {});
  await flushFrames();
}

describe('bot read acknowledgement across display densities', () => {
  beforeEach(() => {
    frames = new Map();
    sequence = 0;
    window.localStorage.clear();
    clearSessionScroll(SESSION);
    clearMessageViewportHeightCache(SESSION);
    vi.stubGlobal('CSS', { escape: (value: string) => value, supports: () => false });
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.set(++sequence, callback);
      return sequence;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id); });
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    (window as unknown as { electronAPI?: unknown }).electronAPI = {
      onSelectionContextMenuAddToChat: () => () => undefined,
      onWindowFocusChange: () => () => undefined,
    };
  });

  afterEach(() => {
    cleanup();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    clearSessionScroll(SESSION);
    clearMessageViewportHeightCache(SESSION);
    window.localStorage.clear();
  });

  it.each(['standard', 'minimal'] as const)('acknowledges the filtered machine reply watermark in %s density', async (density) => {
    setDisplayDensity(density);
    const onRead = vi.fn();
    await mount(onRead);
    expect(onRead).toHaveBeenCalledWith(Date.parse(at(4)));
  });
});
