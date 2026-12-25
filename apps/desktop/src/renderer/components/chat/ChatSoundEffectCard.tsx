import { MediaScrubber } from '@/components/ui/media-scrubber';
import { MediaSidebarAction } from './MediaSidebarAction';
import { Tip } from '@/components/ui/tooltip';
import { CHAT_MEDIA_PLAY_BUTTON_CLASS } from './chatChrome';
import { useEffect, useMemo, useRef, useState } from 'react';
import { FolderOpen, Pause, Play } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuFixedAnchor,
  DropdownMenuItem,
} from '@/components/ui/dropdown-menu';
import { registerMedia } from '@/lib/mediaPlaybackBus';
import type { ToolAudioTrack } from './AgentActionRow';
import { useRemoteMediaUrl } from '@/hooks/useRemoteMediaUrl';
import { isRemoteFileOrigin } from '@/lib/sessionFileOrigin';
import { useSessionFileOrigin } from './ChatSessionFileContext';

interface ChatSoundEffectCardProps {
  track: ToolAudioTrack;
  sessionId?: string;
}

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0:00';
  const total = Math.floor(seconds);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${s.toString().padStart(2, '0')}`;
}

function getLocalAudioPath(audioUrl: string): string | null {
  try {
    const url = new URL(audioUrl);
    if (url.protocol !== 'xdt-audio:' || url.host !== 'local') return null;
    const filePath = url.searchParams.get('path');
    return filePath && filePath.length > 0 ? filePath : null;
  } catch {
    return null;
  }
}

export function ChatSoundEffectCard({ track, sessionId }: ChatSoundEffectCardProps) {
  const { t } = useTranslation();
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  const [duration, setDuration] = useState(track.durationSeconds || 0);

  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    const onTime = (): void => setCurrentTime(el.currentTime);
    const onMeta = (): void => {
      if (Number.isFinite(el.duration) && el.duration > 0) setDuration(el.duration);
    };
    const onPlay = (): void => setPlaying(true);
    const onPause = (): void => setPlaying(false);
    const onEnded = (): void => {
      setPlaying(false);
      setCurrentTime(0);
    };
    el.addEventListener('timeupdate', onTime);
    el.addEventListener('loadedmetadata', onMeta);
    el.addEventListener('play', onPlay);
    el.addEventListener('pause', onPause);
    el.addEventListener('ended', onEnded);
    setPlaying(!el.paused && !el.ended);
    if (el.ended) setCurrentTime(0);
    return (): void => {
      el.removeEventListener('timeupdate', onTime);
      el.removeEventListener('loadedmetadata', onMeta);
      el.removeEventListener('play', onPlay);
      el.removeEventListener('pause', onPause);
      el.removeEventListener('ended', onEnded);
    };
  }, []);

  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    return registerMedia(el);
  }, []);

  const title = track.title || t('chat.media.soundEffectUntitled');
  const displayAudioUrl = useRemoteMediaUrl(track.audioUrl, sessionId);
  const audioRemote = isRemoteFileOrigin(useSessionFileOrigin());
  const localAudioPath = useMemo(
    () => (audioRemote ? null : getLocalAudioPath(displayAudioUrl)),
    [audioRemote, displayAudioUrl],
  );
  const canReveal = localAudioPath !== null || displayAudioUrl.startsWith('cindy-media://');
  const durationLabel = useMemo(() => formatDuration(duration), [duration]);
  const currentLabel = useMemo(() => formatDuration(currentTime), [currentTime]);

  function handleTogglePlay(): void {
    const el = audioRef.current;
    if (!el) return;
    if (el.paused) {
      void el.play().catch(() => undefined);
    } else {
      el.pause();
    }
  }

  async function handleRevealInFolder(): Promise<void> {
    if (!canReveal) return;
    const res = localAudioPath
      ? await window.electronAPI.showItemInFolder({ filePath: localAudioPath })
      : await window.electronAPI.showItemInFolder({ url: displayAudioUrl });
    if (!res.success) {
      toast.error(res.error ?? t('chat.media.openFolderFailed'));
    }
    setMenuPos(null);
  }

  return (
    <div
      className={cn(
        'flex items-center gap-3 rounded-xl px-4 py-3',
        'border bg-[var(--msg-tool-card-bg)] border-[var(--msg-tool-card-border)]',
      )}
      style={{ maxWidth: 'min(50vw, 640px)', width: '100%' }}
      onContextMenu={(e) => {
        if (!canReveal) return;
        e.preventDefault();
        e.stopPropagation();
        setMenuPos({ x: e.clientX, y: e.clientY });
      }}
    >
      <Tip text={playing ? t('chat.media.audioPause') : t('chat.media.audioPlay')}>
        <button
          type="button"
          data-chat-copy-exclude
          onClick={handleTogglePlay}
          aria-label={playing ? t('chat.media.audioPause') : t('chat.media.audioPlay')}
          className={CHAT_MEDIA_PLAY_BUTTON_CLASS}
        >
          {playing ? (
            <Pause size={14} fill="currentColor" />
          ) : (
            <Play size={14} fill="currentColor" style={{ marginLeft: 'var(--space-px)' }} />
          )}
        </button>
      </Tip>

      <div
        className="min-w-0 shrink-0 max-w-[40%] truncate text-14 font-medium text-[var(--msg-tool-card-text)]"
        title={title}
      >
        {title}
      </div>

      <span data-chat-copy-exclude className="shrink-0 text-11 font-medium tabular-nums text-[var(--msg-tool-card-chevron)]">
        {currentLabel}
      </span>

      <div data-chat-copy-exclude className="contents">
          <MediaScrubber currentTime={currentTime} duration={duration}
            label={t('chat.media.audioProgress')}
            onSeek={(seconds) => {
              const audio = audioRef.current;
              if (!audio) return;
              audio.currentTime = seconds;
              setCurrentTime(audio.currentTime);
            }} />
      </div>

      <span data-chat-copy-exclude className="shrink-0 text-11 font-medium tabular-nums text-[var(--msg-tool-card-chevron)]">
        {durationLabel}
      </span>
      <MediaSidebarAction kind="audio" src={displayAudioUrl} filename={title} sessionId={sessionId} mediaRef={audioRef} />

      {canReveal ? (
        <DropdownMenu
          open={menuPos !== null}
          onOpenChange={(open) => {
            if (!open) setMenuPos(null);
          }}
        >
          <DropdownMenuFixedAnchor x={menuPos?.x ?? 0} y={menuPos?.y ?? 0} />
          <DropdownMenuContent align="start" sideOffset={2}>
            <DropdownMenuItem onClick={handleRevealInFolder}>
              <FolderOpen className="mr-2 h-4 w-4" />
              {t('chat.media.revealSoundEffect')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}

      <audio
        ref={audioRef}
        src={displayAudioUrl}
        preload="metadata"
        className="hidden"
      />
    </div>
  );
}
