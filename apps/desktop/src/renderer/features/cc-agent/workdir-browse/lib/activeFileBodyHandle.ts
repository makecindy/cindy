import type { FileBodyHandle } from '../FileBodyView';

let activeHandle: FileBodyHandle | null = null;

export function setActiveFileBodyHandle(handle: FileBodyHandle | null): void {
  activeHandle = handle;
}

export function getActiveFileBodyHandle(): FileBodyHandle | null {
  return activeHandle;
}
