import type { MessageSourceDevice } from '@cindy/maker-shared/message-source';

type TurnInputDeviceReader = (sessionId: string) => MessageSourceDevice | undefined;

let reader: TurnInputDeviceReader | null = null;

export function setTurnInputDeviceReader(next: TurnInputDeviceReader | null): void {
  reader = next;
}

export function readTurnInputDevice(sessionId: string): MessageSourceDevice | undefined {
  return reader?.(sessionId);
}
