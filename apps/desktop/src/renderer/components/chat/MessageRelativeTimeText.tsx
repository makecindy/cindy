import { useRelativeTime } from '@/hooks/useRelativeTime';

/** The clock updates this text independently of the message or sidebar row. */
export function MessageRelativeTimeText({ createdAt, live = true }: { createdAt?: string; live?: boolean }) {
  return useRelativeTime(createdAt, { hovered: live });
}
