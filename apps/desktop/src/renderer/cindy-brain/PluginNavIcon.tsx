import { useLayoutEffect, useRef, useState, type Ref } from 'react';
import type { LucideIcon } from 'lucide-react';
import { subscribeSidebarIconImageMotion, type SidebarIconMotionInput } from '@/components/sidebar/sidebarIconMotion';
import { useSelectedSourceIconScheme } from '@/hooks/useSelectedSourceIconScheme';
import { useReducedMotion } from '@/hooks/useReducedMotion';

interface Props {
  src?: string;
  staticSrc?: string;
  playbackDurationMs?: number;
  fallback: LucideIcon;
  size: number;
  className?: string;
  strokeWidth?: number;
  selected?: boolean;
}

const playbackDocumentId = crypto.getRandomValues(new Uint32Array(2)).join('-');
let playbackSequence = 0;

function AnimatedPluginNavIcon({ src, staticSrc, playbackDurationMs, ...props }: Props & {
  src: string; staticSrc: string; playbackDurationMs: number;
}) {
  const reduced = useReducedMotion();
  const image = useRef<HTMLImageElement>(null);
  const lifecycle = useRef<{ loaded: () => void; stop: () => void } | null>(null);
  const [playbackSrc, setPlaybackSrc] = useState<string>();

  useLayoutEffect(() => {
    if (reduced || !image.current) return;
    let input: SidebarIconMotionInput | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let activeUrl: string | undefined;
    const stop = () => {
      input = undefined;
      activeUrl = undefined;
      clearTimeout(timer);
      timer = undefined;
      setPlaybackSrc(undefined);
    };
    const unsubscribe = subscribeSidebarIconImageMotion(image.current, trigger => {
      if (input) return;
      input = trigger;
      activeUrl = src + encodeURIComponent(`<!--${playbackDocumentId}-${++playbackSequence}-->`);
      setPlaybackSrc(activeUrl);
    }, trigger => {
      if (input === trigger) stop();
    });
    if (!unsubscribe) return;
    lifecycle.current = {
      loaded: () => {
        if (activeUrl && image.current?.currentSrc === activeUrl && timer === undefined) {
          timer = setTimeout(stop, playbackDurationMs);
        }
      },
      stop,
    };
    return () => {
      unsubscribe();
      lifecycle.current = null;
      stop();
    };
  }, [src, staticSrc, playbackDurationMs, reduced]);

  return <PluginNavIconImage
    {...props}
    src={staticSrc}
    playbackSrc={reduced ? undefined : playbackSrc}
    imageRef={image}
    onPlaybackLoad={() => lifecycle.current?.loaded()}
    onPlaybackError={() => lifecycle.current?.stop()}
  />;
}

export function PluginNavIcon({ src, staticSrc, playbackDurationMs, ...props }: Props) {
  if (src && staticSrc && playbackDurationMs) {
    return <AnimatedPluginNavIcon {...props} src={src} staticSrc={staticSrc} playbackDurationMs={playbackDurationMs} />;
  }
  return <PluginNavIconImage {...props} src={staticSrc ?? src} />;
}

function PluginNavIconImage({ src, playbackSrc, fallback: Icon, size, className, strokeWidth, selected, imageRef, onPlaybackLoad, onPlaybackError }: Props & {
  playbackSrc?: string;
  imageRef?: Ref<HTMLImageElement>;
  onPlaybackLoad?: () => void;
  onPlaybackError?: () => void;
}) {
  const [failed, setFailed] = useState<string>();
  const visible = !!src && src !== failed;
  const ref = useSelectedSourceIconScheme(visible, 'navigation', selected);
  if (!visible) return <Icon aria-hidden="true" size={size} strokeWidth={strokeWidth} className={className} />;
  return <span ref={ref} aria-hidden="true" className={className} style={{ display: 'inline-flex', width: size, height: size }}>
    <img ref={imageRef} alt="" draggable={false} width={size} height={size} src={playbackSrc ?? src}
      onLoad={onPlaybackLoad}
      onError={() => { if (playbackSrc) onPlaybackError?.(); else setFailed(src); }} />
  </span>;
}
