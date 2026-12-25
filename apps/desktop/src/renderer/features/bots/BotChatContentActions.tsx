import type { ReactNode } from 'react';

export function BotChatContentActions({ children }: { children: ReactNode }) {
  return (
    <div
      data-testid="bot-chat-content-actions"
      className="flex min-h-9 shrink-0 items-center justify-end py-0.5"
      style={{
        paddingLeft: 'calc(0.5rem + var(--content-top-left-actions-inset, 0px))',
        paddingRight: 'calc(0.5rem + var(--content-top-right-actions-inset, 0px))',
      }}
    >
      {children}
    </div>
  );
}
