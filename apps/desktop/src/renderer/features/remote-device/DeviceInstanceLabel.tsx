import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';

export function DeviceInstanceLabel({ name, suffix, development, className }: {
  name: string;
  suffix?: string;
  development?: boolean;
  className?: string;
}) {
  return (
    <span className={cn('inline-flex min-w-0 items-center gap-1.5', className)} title={[name, suffix, development ? 'DEV' : undefined].filter(Boolean).join(' · ')}>
      <span className="truncate">{name}</span>
      {suffix && <span className="shrink-0 text-11 text-[var(--text-secondary)]">{suffix}</span>}
      {development && <Badge size="xs">DEV</Badge>}
    </span>
  );
}
