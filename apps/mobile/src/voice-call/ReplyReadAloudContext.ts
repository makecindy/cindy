import { createContext } from 'react';

export const ReplyReadAloudContext = createContext<{
  messageId: string | null;
  start(id: string): void;
  stop(): void;
} | null>(null);
