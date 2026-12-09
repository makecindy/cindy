import { useEffect, useState, useSyncExternalStore } from 'react';
import type {
  VoiceCallCommand,
  VoiceCallStatus,
  VoiceCallStatusUpdate,
} from '@/../shared/voiceConversation';
import type { VoiceQuestionBridge } from '@/components/new-chat/voiceQuestionSelection';
import type { FloatingVoicePopoverSide } from './floatingVoiceGeometry';

export type VoiceCallSlot = {
  element: HTMLElement;
  openTask(clientId: string): void;
  questionBridge?: VoiceQuestionBridge;
  blocked: boolean;
};
export type VoiceCallSummary = {
  open: boolean;
  botName: string | null;
  deviceId: string | null;
  sessionId: string | null;
  callId: string | null;
};

const CLOSED: VoiceCallSummary = {
  open: false,
  botName: null,
  deviceId: null,
  sessionId: null,
  callId: null,
};

export type FloatingVoiceSurfaceState = {
  popoverSide: FloatingVoicePopoverSide;
  dragStartSeq: number;
};

let status: VoiceCallStatus | null = null;
let summary = CLOSED;
let removeRemote: (() => void) | null = null;
let localCommands: ((command: VoiceCallCommand) => boolean) | null = null;
let floatingSlot: HTMLElement | null = null;
let floatingSurfaceState: FloatingVoiceSurfaceState = {
  popoverSide: 'bottom',
  dragStartSeq: 0,
};
const slots = new Map<string, VoiceCallSlot>();
const latchedBlocked = new Set<string>();
const statusListeners = new Set<() => void>();
const slotListeners = new Set<() => void>();
const floatingSurfaceListeners = new Set<() => void>();

function notify(listeners: Set<() => void>): void {
  for (const listener of listeners) listener();
}

function setStatus(next: VoiceCallStatus | null): void {
  status = next;
  const open = next?.open ?? false;
  const deviceId = next?.bot.deviceId ?? null;
  if (
    summary.open !== open ||
    summary.deviceId !== deviceId ||
    summary.sessionId !== (next?.sessionId ?? null) ||
    summary.callId !== (next?.callId ?? null) ||
    summary.botName !== (next?.bot.name ?? null)
  )
    summary = next
      ? {
          open,
          botName: next.bot.name,
          deviceId,
          sessionId: next.sessionId,
          callId: next.callId,
        }
      : CLOSED;
  notify(statusListeners);
}

function applyRemote(update: VoiceCallStatusUpdate): void {
  if ('ready' in update) return;
  if ('status' in update) setStatus(update.status);
  else if (status) setStatus({ ...status, state: { ...status.state, level: update.level } });
}

export function subscribeVoiceCallStatus(listener: () => void): () => void {
  statusListeners.add(listener);
  if (!removeRemote) {
    const api = window.electronAPI?.voiceConversation;
    removeRemote = api?.onCallStatus?.(applyRemote) ?? (() => {});
    void api?.callStatus?.().then(
      (current) => {
        if (current && !status) setStatus(current);
      },
      () => undefined,
    );
  }
  return () => {
    statusListeners.delete(listener);
    if (statusListeners.size) return;
    removeRemote?.();
    removeRemote = null;
  };
}

export function installVoiceCallHost(
  handleCommand: (command: VoiceCallCommand) => boolean,
): () => void {
  localCommands = handleCommand;
  return () => {
    if (localCommands === handleCommand) localCommands = null;
    setStatus(null);
  };
}

export const publishVoiceCallStatus = setStatus;

export async function sendVoiceCallCommand(command: VoiceCallCommand): Promise<boolean> {
  if (localCommands && command.type !== 'start') return localCommands(command);
  const result = await window.electronAPI.voiceConversation.callCommand(command);
  return result.ok;
}

export function getVoiceCallStatus(): VoiceCallStatus | null {
  return status;
}

export function useVoiceCallStatus(): VoiceCallStatus | null {
  return useSyncExternalStore(subscribeVoiceCallStatus, () => status);
}

export function useVoiceCallSummary(): VoiceCallSummary {
  return useSyncExternalStore(subscribeVoiceCallStatus, () => summary);
}

function subscribeSlots(listener: () => void): () => void {
  slotListeners.add(listener);
  return () => slotListeners.delete(listener);
}

export function useVoiceCallSlot(sessionId: string | null | undefined): VoiceCallSlot | null {
  return useSyncExternalStore(
    subscribeSlots,
    () => (sessionId ? slots.get(sessionId) : null) ?? null,
  );
}

export function useVoiceCallPageBlocked(sessionId: string): boolean {
  return useSyncExternalStore(
    subscribeSlots,
    () => slots.get(sessionId)?.blocked ?? latchedBlocked.has(sessionId),
  );
}

export function clearVoiceCallPageBlocked(sessionId: string): void {
  latchedBlocked.delete(sessionId);
}

export function useFloatingVoiceCallSlot(): HTMLElement | null {
  return useSyncExternalStore(subscribeSlots, () => floatingSlot);
}

export function registerVoiceCallSlot(sessionId: string, slot: VoiceCallSlot): () => void {
  slots.set(sessionId, slot);
  latchedBlocked.delete(sessionId);
  notify(slotListeners);
  return () => {
    if (slots.get(sessionId) !== slot) return;
    slots.delete(sessionId);
    if (slot.blocked) latchedBlocked.add(sessionId);
    notify(slotListeners);
  };
}

function subscribeFloatingSurface(listener: () => void): () => void {
  floatingSurfaceListeners.add(listener);
  return () => floatingSurfaceListeners.delete(listener);
}

export function useFloatingVoiceSurfaceState(): FloatingVoiceSurfaceState {
  return useSyncExternalStore(subscribeFloatingSurface, () => floatingSurfaceState);
}

export function setFloatingVoicePopoverSide(popoverSide: FloatingVoicePopoverSide): void {
  if (floatingSurfaceState.popoverSide === popoverSide) return;
  floatingSurfaceState = { ...floatingSurfaceState, popoverSide };
  notify(floatingSurfaceListeners);
}

export function notifyFloatingVoiceDragStart(): void {
  floatingSurfaceState = {
    ...floatingSurfaceState,
    dragStartSeq: floatingSurfaceState.dragStartSeq + 1,
  };
  notify(floatingSurfaceListeners);
}

export function useFloatingVoiceCallSlotElement(): (element: HTMLElement | null) => void {
  const [element, setElement] = useState<HTMLElement | null>(null);
  useEffect(() => {
    floatingSlot = element;
    notify(slotListeners);
    return () => {
      if (floatingSlot !== element) return;
      floatingSlot = null;
      notify(slotListeners);
    };
  }, [element]);
  return setElement;
}
