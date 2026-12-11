import { useMemo, type ReactNode } from 'react';
import { messageSenderDisplay, type MessageSender } from '@cindy/maker-shared/message-sender';

import { AgentMessage } from './AgentMessage';
import { useAgentSenderContext } from './agentMessageSender';
import { ChatSessionFileProvider } from './ChatSessionFileContext';
import { MarkdownRenderer } from './MarkdownRenderer';

export function UserAgentMessage({
  sender,
  text,
  hostSessionId,
  allowPrivilegedLinks,
  actions,
  footer,
}: {
  sender: MessageSender;
  text: string;
  hostSessionId?: string;
  allowPrivilegedLinks?: boolean;
  actions?: ReactNode;
  footer?: ReactNode;
}) {
  const display = useMemo(() => messageSenderDisplay(sender, text), [sender, text]);
  const { open, fileContext } = useAgentSenderContext(sender, hostSessionId);
  const reportFileContext = useMemo(() => ({ ...fileContext, disableFileSidebar: true }), [fileContext]);
  return (
    <AgentMessage
      sender={sender}
      display={display}
      open={open}
      actions={actions}
      footer={footer}
      renderBody={(body) => (
        <ChatSessionFileProvider value={reportFileContext}>
          <MarkdownRenderer
            content={body}
            workingDir={fileContext.workingDir}
            currentSessionId={fileContext.sessionId ? hostSessionId : undefined}
            allowPrivilegedLinks={Boolean(fileContext.sessionId) && allowPrivilegedLinks !== false}
          />
        </ChatSessionFileProvider>
      )}
    />
  );
}
