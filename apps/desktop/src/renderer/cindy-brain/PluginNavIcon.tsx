import { useState } from 'react';
import type { LucideIcon } from 'lucide-react';
import { useSelectedSourceIconScheme } from '@/hooks/useSelectedSourceIconScheme';

interface Props {
  src?: string;
  fallback: LucideIcon;
  size: number;
  className?: string;
  strokeWidth?: number;
  selected?: boolean;
}

export function PluginNavIcon({ src, fallback: Icon, size, className, strokeWidth, selected }: Props) {
  const [failed, setFailed] = useState<string>();
  const visible = !!src && src !== failed;
  const ref = useSelectedSourceIconScheme(visible, 'navigation', selected);
  if (!visible) return <Icon aria-hidden="true" size={size} strokeWidth={strokeWidth} className={className} />;
  return <span ref={ref} aria-hidden="true" className={className} style={{ display: 'inline-flex', width: size, height: size }}>
    <img alt="" draggable={false} width={size} height={size} src={src} onError={() => setFailed(src)} />
  </span>;
}
