// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/cindy-brain/useInstalledGhosts', () => ({
  useInstalledGhosts: () => [],
  useInstalledGhostByInstance: () => undefined,
}));
vi.mock('@/components/chat/ImageLightbox', () => ({ ImageLightbox: () => null }));
vi.mock('@/components/chat/ModelLightbox', () => ({ ModelLightbox: () => null }));
vi.mock('@/components/chat/TextLightbox', () => ({ TextLightbox: () => null }));
vi.mock('@/components/chat/ToolPayloadLightbox', () => ({ ToolPayloadLightbox: () => null }));
vi.mock('@/lib/sessionService', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/sessionService')>(),
  rewindPreview: vi.fn(async () => ({ canRewind: false })),
}));
vi.mock('@/lib/editLastUserMessage', () => ({
  commitEditAndResendWithRunningRetry: vi.fn(async () => true),
}));

import {
  EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
  PluginUiProvider,
} from '@/cindy-brain/PluginUiContributions';
import { UserMessage } from '@/components/chat/UserMessage';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import i18n from '@/i18n';
import { commitEditAndResendWithRunningRetry } from '@/lib/editLastUserMessage';
import { makerChatStore } from '@/lib/makerChatStore';
import { toast } from '@/lib/toast';

const voiceStop = vi.hoisted(() => ({ pending: null as null | (() => Promise<string | null>) }));
vi.mock('@/voice-input/useFieldVoiceInput', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/voice-input/useFieldVoiceInput')>();
  return {
    ...actual,
    useFieldVoiceInput: (options: Parameters<typeof actual.useFieldVoiceInput>[0]) => {
      const voice = actual.useFieldVoiceInput(options);
      return voiceStop.pending ? { ...voice, isBusy: true, stop: voiceStop.pending } : voice;
    },
  };
});

type MessageOptions = {
  sessionId?: string;
  content?: string;
  literalText?: boolean;
  slashCommandRanges?: Array<{ start: number; end: number }>;
  images?: Array<{ base64: string; mimeType: string; originalName?: string }>;
  isLastUserMessage?: boolean;
  sessionRunning?: boolean;
  blockedByGhost?: { ghostId: string; ghostName: string; reason: string };
};

function message({
  sessionId = 'task-a',
  content = 'original text',
  literalText,
  slashCommandRanges,
  images,
  isLastUserMessage = true,
  sessionRunning = false,
  blockedByGhost,
}: MessageOptions = {}) {
  return (
    <MemoryRouter>
      <PluginUiProvider>
        <Tooltip.Provider>
          <ConfirmDialogProvider>
            <UserMessage
              pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
              content={content}
              literalText={literalText}
              slashCommandRanges={slashCommandRanges}
              images={images}
              workingDir=""
              sessionId={sessionId}
              messageClientId="message-1"
              isLastUserMessage={isLastUserMessage}
              sessionRunning={sessionRunning}
              blockedByGhost={blockedByGhost}
            />
          </ConfirmDialogProvider>
        </Tooltip.Provider>
      </PluginUiProvider>
    </MemoryRouter>
  );
}

const editor = () => document.querySelector<HTMLTextAreaElement>('textarea');
const button = (key: string) => screen.getByRole('button', { name: i18n.t(key) });

function startEditing(text?: string, options?: MessageOptions) {
  const view = render(message(options));
  fireEvent.click(button('chat.messageActionBar.edit'));
  if (text !== undefined) fireEvent.change(editor()!, { target: { value: text } });
  return view;
}

beforeEach(() => {
  vi.clearAllMocks();
  setDataOwnerGeneration('owner-a');
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('UserMessage unsent edits', () => {
  it('restores an edit after switching tasks without leaking it or taking focus', () => {
    const first = startEditing('unsent edit');
    expect(document.activeElement).toBe(editor());
    first.unmount();

    const other = render(message({ sessionId: 'task-b' }));
    expect(editor()).toBeNull();
    other.unmount();

    render(message());
    expect(editor()?.value).toBe('unsent edit');
    expect(document.activeElement).not.toBe(editor());
  });

  it('keeps an edit when a newer message arrives and never stops the newer turn', () => {
    const stop = vi.spyOn(makerChatStore, 'stopSession').mockImplementation(() => {});
    const error = vi.spyOn(toast, 'error');
    const view = startEditing('unsent edit');
    const superseded = message({ isLastUserMessage: false, sessionRunning: true });

    view.rerender(superseded);
    expect(editor()?.value).toBe('unsent edit');
    fireEvent.click(button('chat.userMessage.editSend'));
    fireEvent.keyDown(editor()!, { key: 'Enter' });
    expect(error).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledWith(i18n.t('chat.userMessage.editNotLast'));
    expect(stop).not.toHaveBeenCalled();
    expect(commitEditAndResendWithRunningRetry).not.toHaveBeenCalled();

    view.unmount();
    render(superseded);
    expect(editor()?.value).toBe('unsent edit');
  });

  it('closes an unchanged editor when a newer message arrives', () => {
    const view = startEditing();
    view.rerender(message({ isLastUserMessage: false }));
    expect(editor()).toBeNull();
  });

  it('discards the edit on cancel', () => {
    const view = startEditing('unsent edit');
    fireEvent.click(button('chat.userMessage.editCancel'));
    expect(editor()).toBeNull();
    view.unmount();

    render(message());
    expect(editor()).toBeNull();
  });

  it('discards the edit after it is sent', async () => {
    const view = startEditing('sent edit');
    fireEvent.click(button('chat.userMessage.editSend'));
    await waitFor(() => expect(editor()).toBeNull());
    expect(commitEditAndResendWithRunningRetry).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'task-a', clientId: 'message-1', text: 'sent edit' }),
    );
    view.unmount();

    render(message());
    expect(editor()).toBeNull();
  });

  it('restores an edit on a message with image attachments after switching tasks and preserves images on send', async () => {
    const images = [{ base64: 'iVBORw0KGgo=', mimeType: 'image/png', originalName: 'shot.png' }];
    const first = startEditing('updated caption', { content: 'initial caption', images });
    first.unmount();

    const other = render(message({ sessionId: 'task-b' }));
    expect(editor()).toBeNull();
    other.unmount();

    const returned = render(message({ content: 'initial caption', images }));
    expect(editor()?.value).toBe('updated caption');
    expect(document.querySelector('img[alt="shot.png"]')).not.toBeNull();

    fireEvent.change(editor()!, { target: { value: '' } });
    returned.unmount();

    render(message({ content: 'initial caption', images }));
    expect(editor()?.value).toBe('');
    expect(button('chat.userMessage.editSend').hasAttribute('disabled')).toBe(false);

    fireEvent.click(button('chat.userMessage.editSend'));
    await waitFor(() => expect(editor()).toBeNull());
    expect(commitEditAndResendWithRunningRetry).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'task-a',
        clientId: 'message-1',
        text: '',
        images,
      }),
    );
  });

  it('preserves the edit without timing out when switching tasks while waiting for a running turn to stop', async () => {
    vi.useFakeTimers();
    const stop = vi.spyOn(makerChatStore, 'stopSession').mockImplementation(() => {});
    const error = vi.spyOn(toast, 'error');

    const first = startEditing('edited while running');
    first.rerender(message({ sessionRunning: true }));
    fireEvent.click(button('chat.userMessage.editSend'));

    expect(stop).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledWith('task-a', { keepQueue: true, pauseQueue: true });
    expect(commitEditAndResendWithRunningRetry).not.toHaveBeenCalled();
    expect(button('chat.userMessage.editSend').hasAttribute('disabled')).toBe(true);

    first.unmount();
    const other = render(message({ sessionId: 'task-b' }));
    expect(editor()).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(error).not.toHaveBeenCalled();
    expect(commitEditAndResendWithRunningRetry).not.toHaveBeenCalled();
    other.unmount();
    vi.useRealTimers();

    render(message({ sessionRunning: false }));
    expect(editor()?.value).toBe('edited while running');
    expect(button('chat.userMessage.editSend').hasAttribute('disabled')).toBe(false);

    fireEvent.click(button('chat.userMessage.editSend'));
    await waitFor(() => expect(editor()).toBeNull());
    expect(commitEditAndResendWithRunningRetry).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'task-a',
        clientId: 'message-1',
        text: 'edited while running',
      }),
    );
  });

  it('does not send when a newer message arrives while voice input is still stopping', async () => {
    const stop = vi.spyOn(makerChatStore, 'stopSession').mockImplementation(() => {});
    const error = vi.spyOn(toast, 'error');
    const finish = Promise.withResolvers<string | null>();
    voiceStop.pending = () => finish.promise;
    try {
      const view = startEditing('dictated edit');
      fireEvent.click(button('chat.userMessage.editSend'));
      view.rerender(message({ isLastUserMessage: false, sessionRunning: true }));
      await act(async () => {
        finish.resolve('dictated edit');
        await finish.promise;
      });
      expect(error).toHaveBeenCalledWith(i18n.t('chat.userMessage.editNotLast'));
      expect(stop).not.toHaveBeenCalled();
      expect(commitEditAndResendWithRunningRetry).not.toHaveBeenCalled();
      expect(editor()?.value).toBe('dictated edit');
    } finally {
      voiceStop.pending = null;
    }
  });

  it('does not restore an edit after the account changes', () => {
    startEditing('private edit').unmount();

    setDataOwnerGeneration('owner-b');
    const other = render(message());
    expect(editor()).toBeNull();
    other.unmount();

    setDataOwnerGeneration('owner-a');
    render(message());
    expect(editor()).toBeNull();
  });

  it('preserves literalText through UserMessage edit-and-resend when text is unchanged and drops it on edit', async () => {
    const view = startEditing(undefined, {
      content: '/compact explain this command',
      literalText: true,
      slashCommandRanges: [],
    });
    fireEvent.click(button('chat.userMessage.editSend'));
    await waitFor(() => expect(editor()).toBeNull());
    expect(commitEditAndResendWithRunningRetry).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionId: 'task-a',
        clientId: 'message-1',
        text: '/compact explain this command',
        literalText: true,
        slashCommandRanges: [],
      }),
    );
    view.unmount();

    startEditing('/compact', {
      content: '/compact explain this command',
      literalText: true,
      slashCommandRanges: [],
    });
    fireEvent.click(button('chat.userMessage.editSend'));
    await waitFor(() => expect(editor()).toBeNull());
    const lastCall = vi.mocked(commitEditAndResendWithRunningRetry).mock.calls.at(-1)?.[0];
    expect(lastCall?.text).toBe('/compact');
    expect(lastCall?.literalText).toBeUndefined();
  });

  it('preserves literalText when resending a plugin-blocked UserMessage unchanged and drops it on edit', async () => {
    const resendBlocked = vi.spyOn(makerChatStore, 'resendBlockedMessage').mockResolvedValue(undefined);
    const blockedByGhost = {
      ghostId: 'dlp-guard',
      ghostName: 'DLP Guard',
      reason: 'Blocked',
    };
    const view = startEditing(undefined, {
      content: '/compact explain this command',
      literalText: true,
      blockedByGhost,
    });
    fireEvent.click(button('chat.userMessage.editSend'));
    await waitFor(() => expect(editor()).toBeNull());
    expect(resendBlocked).toHaveBeenLastCalledWith(
      'task-a',
      'message-1',
      '/compact explain this command',
      {
        literalText: true,
        slashCommandRanges: [],
      },
    );
    view.unmount();

    startEditing('/compact', {
      content: '/compact explain this command',
      literalText: true,
      blockedByGhost,
    });
    fireEvent.click(button('chat.userMessage.editSend'));
    await waitFor(() => expect(editor()).toBeNull());
    expect(resendBlocked).toHaveBeenLastCalledWith(
      'task-a',
      'message-1',
      '/compact',
      {},
    );
  });
});
