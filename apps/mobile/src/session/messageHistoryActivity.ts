import { createContext, useContext } from 'react';

export const MessageHistoryActive = createContext(true);
export const MessageHistoryPositioning = createContext(true);
export const MessageHistoryVisible = createContext(true);
export const useMessageHistoryPositioning = () => useContext(MessageHistoryPositioning);
export const useMessageHistoryVisible = () => useContext(MessageHistoryVisible);
export const useMessageHistoryActive = () => useContext(MessageHistoryActive);

export const InlinePreviewCovered = createContext(false);
export const FullscreenVideoRow = createContext<string | null>(null);
export const PinFullscreenVideo = createContext<((key: string) => () => void) | null>(null);
