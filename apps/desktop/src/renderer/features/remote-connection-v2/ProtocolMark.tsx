import { Link2, Waypoints } from 'lucide-react';

import { cn } from '@/lib/utils';

import type { ProtocolKind } from './topologyPresentation';

export function ProtocolMark({ kind, label, className }: { kind: ProtocolKind; label: string; className?: string }) {
  const Icon = kind === 'agent-net' ? Waypoints : Link2;
  return (
    <span
      className={cn(
        'inline-flex min-w-0 max-w-full items-center gap-1',
        className,
        kind === 'agent-net' && 'font-medium text-[var(--remote-agent-net-accent)]',
      )}
    >
      <Icon className="size-3 shrink-0" strokeWidth={2} aria-hidden />
      <span className="min-w-0 truncate">{label}</span>
    </span>
  );
}
