import { createContext } from 'react';

export type MessageReadAloud = {
  sessionId: string;
  available: boolean;
  disabled: boolean;
  messageId: string | null;
  phase: 'idle' | 'preparing' | 'playing' | 'error';
  canRead(text: string): boolean;
  toggle(messageId: string, text: string): void;
};
export const MessageReadAloudContext = createContext<MessageReadAloud | null>(null);
