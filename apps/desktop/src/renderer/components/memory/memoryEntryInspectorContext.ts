import { createContext, useContext } from 'react';
import type { MakerMemoryTaskLocation } from '../../../shared/makerMemoryEntries';

export interface MakerMemoryEntryRequest {
  deviceId?: string | null;
  scope?: 'user' | 'project';
  task?: MakerMemoryTaskLocation | null;
  filename: string;
  title?: string;
}

export interface MemoryEntryInspectorContextValue {
  open(request: MakerMemoryEntryRequest): void;
}

export const MemoryEntryInspectorContext =
  createContext<MemoryEntryInspectorContextValue | null>(null);

export function useMemoryEntryInspector(): MemoryEntryInspectorContextValue | null {
  return useContext(MemoryEntryInspectorContext);
}
