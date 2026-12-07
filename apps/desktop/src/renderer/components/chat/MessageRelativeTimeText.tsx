import { useRelativeTime } from '@/hooks/useRelativeTime';

export function MessageRelativeTimeText({ createdAt, live = true }: { createdAt?: string; live?: boolean }) {
  return useRelativeTime(createdAt, { hovered: live });
}
