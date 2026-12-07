import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import type { SetupMigrationPreviewSummary, SetupMigrationSource } from '../../../shared/setupMigration';

export interface FirstRunGuideContext {
  manual: boolean;
  migration: boolean;
  legacyMigrated: boolean;
  hasOtherDesktops?: boolean;
  recommendedSource?: SetupMigrationPreviewSummary | null;
  otherDesktops?: SetupMigrationSource[];
  initialStep?: FirstRunGuideStepId;
}

export interface FirstRunGuideState extends FirstRunGuideContext {
  open: boolean;
  parked: boolean;
  session: number;
  importedCompanions: readonly string[];
}

let state: FirstRunGuideState = {
  open: false,
  parked: false,
  session: 0,
  manual: false,
  migration: false,
  legacyMigrated: false,
  importedCompanions: [],
};
let connectionWait: { connected: Set<string>; inDialog: boolean } | null = null;

const listeners = new Set<() => void>();

function emit(next: FirstRunGuideState): void {
  state = next;
  for (const listener of listeners) listener();
}

export function openFirstRunGuide(context: FirstRunGuideContext): void {
  connectionWait = null;
  emit({ ...context, open: true, parked: false, session: state.session + 1, importedCompanions: [] });
}

export function closeFirstRunGuide(): void {
  connectionWait = null;
  if (state.open) emit({ ...state, open: false, parked: false, importedCompanions: [] });
}

export function notifyFirstRunGuideCompanionImported(name: string): void {
  if (!state.open) return;
  const trimmed = name.trim();
  if (!trimmed || state.importedCompanions.includes(trimmed)) return;
  emit({ ...state, importedCompanions: [...state.importedCompanions, trimmed] });
}

export function parkFirstRunGuide(): void {
  if (state.open && !state.parked) {
    connectionWait = null;
    emit({ ...state, parked: true });
  }
}

export function resumeFirstRunGuide(): void {
  connectionWait = null;
  if (state.open && state.parked) emit({ ...state, parked: false });
}

export function parkFirstRunGuideForConnection(connectedIds: string[]): void {
  if (!state.open) return;
  connectionWait = { connected: new Set(connectedIds), inDialog: false };
  if (!state.parked) emit({ ...state, parked: true });
}

export function updateFirstRunGuideConnections(connectedIds: string[]): void {
  const wait = connectionWait;
  if (state.open && state.parked && wait && !wait.inDialog
    && connectedIds.some(id => !wait.connected.has(id))) resumeFirstRunGuide();
}

export function useFirstRunGuideConnectionDialog() {
  const handle = useRef<{ complete(): void; cancel(): void } | null>(null);
  useEffect(() => {
    const wait = connectionWait;
    if (state.open && state.parked && wait) {
      wait.inDialog = true;
      handle.current = {
        complete: () => { if (connectionWait === wait) resumeFirstRunGuide(); },
        cancel: () => { if (connectionWait === wait) connectionWait = null; },
      };
    }
    return () => { handle.current = null; };
  }, []);
  const complete = useCallback(() => handle.current?.complete(), []);
  const cancel = useCallback(() => handle.current?.cancel(), []);
  return { complete, cancel };
}

export function getFirstRunGuideState(): FirstRunGuideState {
  return state;
}

export function useFirstRunGuide(): FirstRunGuideState {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, getFirstRunGuideState);
}

export type FirstRunGuideStepId = 'legacy' | 'intro' | 'migration' | 'models' | 'import' | 'finish';

export interface FirstRunGuideFacts {
  cloud: boolean;
  hadModel: boolean;
  hasLocalContent: boolean;
}

export function firstRunGuideSteps(
  context: FirstRunGuideContext,
  facts: FirstRunGuideFacts,
): FirstRunGuideStepId[] {
  const returning = context.migration || context.legacyMigrated || Boolean(context.hasOtherDesktops);
  const steps: FirstRunGuideStepId[] = [];
  if (context.legacyMigrated) steps.push('legacy');
  if (context.manual || !returning) steps.push('intro');
  if (facts.cloud && (context.manual || context.migration || context.hasOtherDesktops)) steps.push('migration');
  if (context.manual || !returning || !facts.hadModel) steps.push('models');
  if (context.manual || facts.hasLocalContent) steps.push('import');
  steps.push('finish');
  return steps;
}
