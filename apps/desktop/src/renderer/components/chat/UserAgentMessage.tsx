import { useMemo, type ReactNode } from 'react';
import { messageSenderDisplay, type MessageSender } from '@cindy/maker-shared/message-sender';

import { AgentMessage } from './AgentMessage';
import { useAgentSenderContext } from './agentMessageSender';
import { ChatSessionFileProvider } from './ChatSessionFileContext';
import { MarkdownRenderer } from './MarkdownRenderer';

/**
 * A `role: 'user'` row the host stamped as sent by another agent (Orca Lead / Worker / merged
 * reports). The body renders like a reply, but `cindy-ui` blocks stay inert text (no
 * `renderRichAnswers`): nothing an agent wrote can act as the person's own controls. Paths
 * resolve in the sender's file context (`agentMessageSender`).
 */
export function UserAgentMessage({
  sender,
  text,
  hostSessionId,
  allowPrivilegedLinks,
  actions,
  footer,
}: {
  sender: MessageSender;
  /** The stored text inside the collaboration envelope; copy uses it unchanged. */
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
