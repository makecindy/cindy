import { createContext, useContext, useEffect, useState, useSyncExternalStore } from 'react';
import type { LucideIcon } from 'lucide-react';
import { useSelectedSourceIconScheme } from '@/hooks/useSelectedSourceIconScheme';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { getNativeWindowHidden } from '@/lib/hiddenAnimationGate';

export const PluginNavIconVisibilityContext = createContext(true);

interface Props {
  src?: string;
  staticSrc?: string;
  fallback: LucideIcon;
  size: number;
  className?: string;
  strokeWidth?: number;
  selected?: boolean;
}

function windowForeground() {
  return document.hasFocus() && !(getNativeWindowHidden() ?? (document.visibilityState === 'hidden'));
}

function subscribeForeground(notify: () => void) {
  window.addEventListener('focus', notify);
  window.addEventListener('blur', notify);
  document.addEventListener('visibilitychange', notify);
  const offHidden = window.electronAPI?.onWindowHiddenChange?.(notify);
  return () => {
    offHidden?.();
    window.removeEventListener('focus', notify);
    window.removeEventListener('blur', notify);
    document.removeEventListener('visibilitychange', notify);
  };
}

function AnimatedPluginNavIcon(props: Props & { staticSrc: string }) {
  const foreground = useSyncExternalStore(subscribeForeground, windowForeground);
  const reduced = useReducedMotion();
  const sidebarVisible = useContext(PluginNavIconVisibilityContext);
  const play = foreground && !reduced && sidebarVisible;
  useEffect(() => {
    if (!play) return;
    const image = new Image();
    image.src = props.staticSrc;
    void image.decode?.().catch(() => {});
  }, [play, props.staticSrc]);
  return <PluginNavIconImage {...props} src={play ? props.src : props.staticSrc} />;
}

export function PluginNavIcon(props: Props) {
  return props.src && props.staticSrc
    ? <AnimatedPluginNavIcon {...props} staticSrc={props.staticSrc} />
    : <PluginNavIconImage {...props} />;
}

function PluginNavIconImage({ src, fallback: Icon, size, className, strokeWidth, selected }: Props) {
  const [failed, setFailed] = useState<string>();
  const visible = !!src && src !== failed;
  const ref = useSelectedSourceIconScheme(visible, 'navigation', selected);
  if (!visible) return <Icon aria-hidden="true" size={size} strokeWidth={strokeWidth} className={className} />;
  return <span ref={ref} aria-hidden="true" className={className} style={{ display: 'inline-flex', width: size, height: size }}>
    <img alt="" draggable={false} width={size} height={size} src={src} onError={() => setFailed(src)} />
  </span>;
}
