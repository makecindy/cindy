import { createContext } from 'react';

export const ReplyReadAloudContext = createContext<{
  messageId: string | null;
  toggle(id: string): void;
} | null>(null);
