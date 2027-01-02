import { useMemo, type ReactNode } from 'react';
import { messageSenderDisplay, type MessageSender } from '@cindy/maker-shared/message-sender';

import { useWorkerReports } from '@/hooks/useChatLayoutPreference';
import { AgentMessage } from './AgentMessage';
import { useAgentSenderContext } from './agentMessageSender';
import { ChatSessionFileProvider } from './ChatSessionFileContext';
import { MarkdownRenderer } from './MarkdownRenderer';

export function UserAgentMessage({
  sender,
  text,
  followUpEvent,
  hostSessionId,
  allowPrivilegedLinks,
  actions,
  footer,
}: {
  sender: MessageSender;
  text: string;
  followUpEvent?: boolean;
  hostSessionId?: string;
  allowPrivilegedLinks?: boolean;
  actions?: ReactNode;
  footer?: ReactNode;
}) {
  const reports = useWorkerReports();
  const oneLine = reports === 'oneLine' && (sender.kind === 'worker' || sender.kind === 'workers');
  const display = useMemo(() => messageSenderDisplay(sender, text), [sender, text]);
  const { open, fileContext } = useAgentSenderContext(sender, hostSessionId);
  const reportFileContext = useMemo(() => ({ ...fileContext, disableFileSidebar: true }), [fileContext]);
  return (
    <AgentMessage
      key={oneLine ? 'oneLine' : 'preview'}
      oneLine={oneLine}
      sender={sender}
      display={display}
      open={open}
      actions={actions}
      footer={footer}
      renderBody={(body) => {
        const summaryEnd = followUpEvent ? body.indexOf('\n\n') : -1;
        const summary = followUpEvent ? (summaryEnd < 0 ? body : body.slice(0, summaryEnd)) : undefined;
        const details = summaryEnd < 0 ? (followUpEvent ? '' : body) : body.slice(summaryEnd + 2);
        return (
          <ChatSessionFileProvider value={reportFileContext}>
            {summary !== undefined && <p className="mb-3 whitespace-pre-wrap [overflow-wrap:anywhere]">{summary}</p>}
            {details && (
              <MarkdownRenderer
                content={details}
                workingDir={fileContext.workingDir}
                currentSessionId={fileContext.sessionId ? hostSessionId : undefined}
                allowPrivilegedLinks={!followUpEvent && Boolean(fileContext.sessionId) && allowPrivilegedLinks !== false}
              />
            )}
          </ChatSessionFileProvider>
        );
      }}
    />
  );
}
