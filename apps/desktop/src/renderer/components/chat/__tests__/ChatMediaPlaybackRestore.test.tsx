// @vitest-environment jsdom
import { Activity } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ToolAudioTrack } from '../AgentActionRow';
import { ChatAudioCard } from '../ChatAudioCard';
import { ChatSoundEffectCard } from '../ChatSoundEffectCard';

vi.mock('@/components/ui/media-scrubber', () => ({ MediaScrubber: () => null }));
vi.mock('../MediaSidebarAction', () => ({ MediaSidebarAction: () => null }));
vi.mock('@/components/ui/tooltip', () => ({ Tip: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  DropdownMenuContent: () => null,
  DropdownMenuFixedAnchor: () => null,
  DropdownMenuItem: () => null,
}));
vi.mock('@/hooks/useRemoteMediaUrl', () => ({ useRemoteMediaUrl: (url: string) => url }));
vi.mock('@/lib/mediaPlaybackBus', () => ({ registerMedia: () => () => undefined }));
vi.mock('../ChatSessionFileContext', () => ({
  useSessionFileOrigin: () => ({ kind: 'local' }),
  useChatSessionFile: () => ({ workingDir: '', origin: { kind: 'local' } }),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const track: ToolAudioTrack = {
  kind: 'music',
  audioUrl: 'https://fixture.invalid/audio.mp3',
  title: 'Fixture audio',
  tags: '',
  lyrics: '',
  durationSeconds: 4,
};

afterEach(() => cleanup());

describe('chat media playback state after Activity is shown again', () => {
  it.each([
    ['audio card', ChatAudioCard],
    ['sound effect card', ChatSoundEffectCard],
  ])('%s reads the media element after its pause event was missed while hidden', (_, Card) => {
    const view = render(
      <Activity mode="visible"><Card track={track} /></Activity>,
    );
    const audio = view.container.querySelector('audio');
    expect(audio).not.toBeNull();
    Object.defineProperty(audio, 'paused', { configurable: true, value: false });
    act(() => audio?.dispatchEvent(new Event('play')));
    expect(screen.getByRole('button', { name: 'chat.media.audioPause' })).toBeTruthy();

    view.rerender(<Activity mode="hidden"><Card track={track} /></Activity>);
    Object.defineProperty(audio, 'paused', { configurable: true, value: true });
    act(() => audio?.dispatchEvent(new Event('pause')));
    view.rerender(<Activity mode="visible"><Card track={track} /></Activity>);

    expect(screen.getByRole('button', { name: 'chat.media.audioPlay' })).toBeTruthy();
  });
});
