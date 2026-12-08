import { createContext } from 'react';

export const MessageListRevealContext = createContext<((rect: { top: number; bottom: number }) => void) | null>(null);

export const MessageListKeepKeyboardContext = createContext<(() => () => void) | null>(null);
