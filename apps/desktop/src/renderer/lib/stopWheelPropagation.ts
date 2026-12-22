import type { WheelEvent } from 'react';

export function stopWheelPropagation(event: WheelEvent<HTMLElement>): void {
  event.stopPropagation();
}
