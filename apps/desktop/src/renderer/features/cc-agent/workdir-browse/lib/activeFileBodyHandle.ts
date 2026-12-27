import type { FileBodyHandle } from '../FileBodyView';

let activeHandle: FileBodyHandle | null = null;
let allowedDocModeNavigationDepth = 0;

export function setActiveFileBodyHandle(handle: FileBodyHandle | null): void {
  activeHandle = handle;
}

export function getActiveFileBodyHandle(): FileBodyHandle | null {
  return activeHandle;
}

export function isDocModeNavigationAllowed(): boolean {
  return allowedDocModeNavigationDepth > 0;
}

export function allowDocModeNavigation<T>(run: () => T): T {
  allowedDocModeNavigationDepth += 1;
  try {
    return run();
  } finally {
    allowedDocModeNavigationDepth -= 1;
  }
}
