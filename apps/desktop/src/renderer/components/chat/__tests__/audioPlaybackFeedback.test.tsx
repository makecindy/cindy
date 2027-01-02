// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import type { ReactElement } from 'react';

import { Tooltip } from '@/components/ui/tooltip';
import { i18n } from '@/i18n';
import { __resetMediaBusForTests } from '@/lib/mediaPlaybackBus';
import type { SessionFileOrigin } from '@/lib/sessionFileOrigin';
import { MediaPreviewTabBody } from '@/features/right-sidebar/plugins/media-preview/MediaPreviewTabBody';
import type { TabKindHostContext } from '@/features/right-sidebar/types';
import { stripMediaReloadMark } from '../../../../shared/mediaReload';
import { parseRemoteMediaUrl } from '../../../../shared/remoteMediaUrl';
import type { ToolAudioTrack } from '../AgentActionRow';
import { ChatAudioCard } from '../ChatAudioCard';
import { ChatSessionFileProvider } from '../ChatSessionFileContext';
import { ChatSoundEffectCard } from '../ChatSoundEffectCard';
import { MarkdownRenderer } from '../MarkdownRenderer';
import { VideoLightbox } from '../VideoLightbox';

const label = (key: string) => i18n.t(key);
const invoke = vi.fn();
const track: ToolAudioTrack = {
  kind: 'music',
  audioUrl: `cindy-media://blobs/${'b'.repeat(64)}.mp3`,
  title: 'Fixture audio',
  tags: '',
  lyrics: '',
  durationSeconds: 4,
};
const local: SessionFileOrigin = { kind: 'local' };
const device: SessionFileOrigin = { kind: 'device', deviceId: 'device-fixture' };

function show(node: ReactElement, origin: SessionFileOrigin) {
  const view = render(
    <MemoryRouter>
      <Tooltip.Provider>
        <ChatSessionFileProvider value={{ sessionId: 's1', workingDir: '/work', origin, localConfirmed: true }}>{node}</ChatSessionFileProvider>
      </Tooltip.Provider>
    </MemoryRouter>,
  );
  return { view, audio: () => view.container.querySelector('audio')! };
}

async function breakDown(media: HTMLMediaElement) {
  Object.defineProperty(media, 'error', { configurable: true, value: { code: 4 } });
  await act(async () => { fireEvent.error(media); });
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('electronAPI', { deviceLink: { invoke }, logToMain: vi.fn(), fileBrowser: { chatStat: vi.fn() } });
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockReturnValue(new Promise(() => undefined));
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  cleanup();
  __resetMediaBusForTests();
  invoke.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe.each([
  ['audio card', ChatAudioCard],
  ['sound effect card', ChatSoundEffectCard],
])('%s', (_, Card) => {
  it('shows loading on press, names the reason, and retries with a new read', async () => {
    invoke.mockRejectedValue(new Error('[INTERNAL] [MEDIA_SOURCE_MISSING] Media source is missing on this Host'));
    const { audio } = show(<Card track={track} sessionId="s1" />, device);
    const first = audio().src;
    fireEvent.click(screen.getByRole('button', { name: label('chat.media.audioPlay') }));
    expect(screen.getByRole('button', { name: label('chat.media.audioLoading') }).getAttribute('aria-busy')).toBe('true');

    await breakDown(audio());
    expect(screen.getByRole('status').textContent).toContain(label('chat.media.audioMissing'));

    fireEvent.click(screen.getByRole('button', { name: label('attachmentPreview.retry') }));
    expect(screen.queryByRole('status')).toBeNull();
    expect(audio().src).not.toBe(first);
    expect(parseRemoteMediaUrl(audio().src)?.origUrl).toBe(track.audioUrl);
    act(() => { audio().dispatchEvent(new Event('playing')); });
    expect(screen.getByRole('button', { name: label('chat.media.audioPause') })).toBeTruthy();
  });

  it('explains a failure on this computer too', async () => {
    const { audio } = show(<Card track={track} sessionId="s1" />, local);
    fireEvent.click(screen.getByRole('button', { name: label('chat.media.audioPlay') }));
    await breakDown(audio());
    expect(screen.getByRole('status').textContent).toContain(label('chat.media.audioLoadFailed'));
    expect(invoke).not.toHaveBeenCalled();
  });
});

it('offers a retry beside a greyed-out inline player', async () => {
  const { audio } = show(<MarkdownRenderer content="[song](xdt-audio://local/?path=%2Fwork%2Fsong.mp3)" workingDir="/work" currentSessionId="s1" />, local);
  const first = audio().src;
  await breakDown(audio());
  expect(screen.getByRole('status').textContent).toContain(label('chat.media.audioLoadFailed'));
  fireEvent.click(screen.getByRole('button', { name: label('attachmentPreview.retry') }));
  expect(audio().src).not.toBe(first);
  expect(stripMediaReloadMark(audio().src)).toBe(first);
});

it.each(['audio', 'video'] as const)('reads local %s again when retried in the sidebar', async (kind) => {
  const src = `cindy-media://blobs/${'c'.repeat(64)}.${kind === 'audio' ? 'mp3' : 'mp4'}`;
  const view = render(<MediaPreviewTabBody state={{ kind, src, name: 'clip' }} ctx={{} as TabKindHostContext} />);
  fireEvent.error(view.container.querySelector(kind)!);
  fireEvent.click(screen.getByRole('button', { name: label('attachmentPreview.retry') }));
  const next = view.container.querySelector(kind)!.src;
  expect(next).not.toBe(src);
  expect(stripMediaReloadMark(next)).toBe(src);
});

it('reads a local video again when retried in the large preview', () => {
  const src = `cindy-media://blobs/${'d'.repeat(64)}.mp4`;
  render(<VideoLightbox src={src} filename="clip" onClose={vi.fn()} forceModal />, { wrapper: Tooltip.Provider });
  const video = () => document.querySelector('video')!;
  fireEvent.error(video());
  fireEvent.click(screen.getByRole('button', { name: label('attachmentPreview.retry') }));
  expect(video().src).not.toBe(src);
  expect(stripMediaReloadMark(video().src)).toBe(src);
});
