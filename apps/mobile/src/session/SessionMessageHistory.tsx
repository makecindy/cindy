import type { ComponentProps } from 'react';
import { useCompanionThreads } from './CompanionThreads';
import { MessageRenderer } from './MessageRenderer';
import { useMessageHistoryActive } from './messageHistoryActivity';

export function SessionMessageHistory({ companionThreadOptions, ...props }: Omit<ComponentProps<typeof MessageRenderer>, 'companionThreads'> & {
  companionThreadOptions: Parameters<typeof useCompanionThreads>[0];
}) {
  const active = useMessageHistoryActive();
  const companionThreads = useCompanionThreads({ ...companionThreadOptions, active });
  return <MessageRenderer {...props} companionThreads={companionThreads} />;
}
