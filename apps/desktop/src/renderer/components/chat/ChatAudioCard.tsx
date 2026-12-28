import { MediaScrubber } from '@/components/ui/media-scrubber';
import { MediaSidebarAction } from './MediaSidebarAction';
import { CHAT_MEDIA_PLAY_BUTTON_CLASS, CHAT_ICON_BUTTON_CLASS } from './chatChrome';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Copy, FolderOpen, Music, Pause, Play } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { Tip } from '@/components/ui/tooltip';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuFixedAnchor,
  DropdownMenuItem,
} from '@/components/ui/dropdown-menu';
import { registerMedia } from '@/lib/mediaPlaybackBus';
import { useRemoteMediaUrl } from '@/hooks/useRemoteMediaUrl';
import { isRemoteFileOrigin } from '@/lib/sessionFileOrigin';
import { useSessionFileOrigin } from './ChatSessionFileContext';
import type { ToolAudioTrack } from './AgentActionRow';

interface ChatAudioCardProps {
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

export function ChatAudioCard({ track, sessionId }: ChatAudioCardProps) {
  const { t } = useTranslation();
  const displayAudioUrl = useRemoteMediaUrl(track.audioUrl, sessionId);
  const displayCoverUrl = useRemoteMediaUrl(track.coverUrl ?? '', sessionId);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [coverFailed, setCoverFailed] = useState(false);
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

  const title = track.title || t('chat.media.audioUntitled');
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

  async function handleCopyDescription(): Promise<void> {
    const text = track.tags?.trim();
    if (!text) {
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      toast.success(t('chat.media.audioDescriptionCopied'));
    } catch {
      toast.error(t('chat.media.copyFailed'));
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
        'flex items-center gap-4 rounded-xl p-4',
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
      <div
        className="relative shrink-0 overflow-hidden rounded-lg"
        style={{ width: 96, height: 96 }}
      >
        {track.coverUrl && !coverFailed ? (
          <img
            data-chat-audio-cover
            src={displayCoverUrl}
            alt={title}
            className="h-full w-full object-cover"
            draggable={false}
            onError={() => setCoverFailed(true)}
          />
        ) : (
          <div
            className="flex h-full w-full items-center justify-center"
            style={{
              background:
                'linear-gradient(135deg, var(--msg-tool-card-chevron) 0%, var(--msg-tool-card-text) 100%)',
              opacity: 0.4,
            }}
          >
            <Music className="text-[var(--msg-tool-card-bg)]" size={32} />
          </div>
        )}
      </div>

      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="flex items-start gap-3">
          <div
            className="min-w-0 flex-1 truncate text-15 font-medium text-[var(--msg-tool-card-text)]"
            title={title}
          >
            {title}
          </div>
          {track.tags ? (
            <Tip text={t('chat.media.audioCopyDescription')}>
              <button
                data-chat-copy-exclude
                type="button"
                onClick={handleCopyDescription}
                aria-label={t('chat.media.audioCopyDescription')}
                className={cn(
                  CHAT_ICON_BUTTON_CLASS,
                  'h-7 w-7',
                  'text-[var(--msg-tool-card-chevron)] hover:bg-[var(--msg-code-inline-bg)]',
                )}
              >
                <Copy size={16} />
              </button>
            </Tip>
          ) : null}
        </div>

        {track.tags ? (
          <div
            className={cn(
              'overflow-hidden text-12 leading-[1.45] text-[var(--msg-tool-card-chevron)]',
            )}
            style={{
              display: '-webkit-box',
              WebkitLineClamp: 2,
              WebkitBoxOrient: 'vertical',
            }}
          >
            {track.tags}
          </div>
        ) : null}

        <div data-chat-copy-exclude className="flex items-center gap-3">
          <Tip text={playing ? t('chat.media.audioPause') : t('chat.media.audioPlay')}>
            <button
              type="button"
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

          <span className="shrink-0 text-11 font-medium tabular-nums text-[var(--msg-tool-card-chevron)]">
            {currentLabel}
          </span>

          <MediaScrubber currentTime={currentTime} duration={duration}
            label={t('chat.media.audioProgress')}
            onSeek={(seconds) => {
              const audio = audioRef.current;
              if (!audio) return;
              audio.currentTime = seconds;
              setCurrentTime(audio.currentTime);
            }} />

          <span className="shrink-0 text-11 font-medium tabular-nums text-[var(--msg-tool-card-chevron)]">
            {durationLabel}
          </span>
          <MediaSidebarAction kind="audio" src={displayAudioUrl} filename={title} sessionId={sessionId} mediaRef={audioRef} />
        </div>
      </div>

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
              {t('chat.media.revealAudio')}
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
