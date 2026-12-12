import { act } from '@testing-library/react';

let viewportHeight = 600;
let viewportWidth = 400;

const VIRTUALIZER_SCROLL_RESET_MS = 150;

export async function flushTreeVirtualizerScrollReset(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) =>
      setTimeout(resolve, VIRTUALIZER_SCROLL_RESET_MS + 50),
    );
  });
}

export function setTestViewportSize(height: number, width = viewportWidth): void {
  viewportHeight = height;
  viewportWidth = width;
}

export function resetTestViewportSize(): void {
  viewportHeight = 600;
  viewportWidth = 400;
}

export function installTreeViewportStub(): void {
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get() {
      return viewportHeight;
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
    configurable: true,
    get() {
      return viewportWidth;
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get() {
      return viewportHeight;
    },
  });
}
