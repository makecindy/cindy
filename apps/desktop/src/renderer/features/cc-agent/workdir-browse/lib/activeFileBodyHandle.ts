import type { RefObject } from 'react';
import type { FileBodyHandle } from '../FileBodyView';

let activeHandle: FileBodyHandle | null = null;

export function setActiveFileBodyHandle(handle: FileBodyHandle | null): void {
  activeHandle = handle;
}

export function getActiveFileBodyHandle(): FileBodyHandle | null {
  return activeHandle;
}

type DocumentFileBodyRef = RefObject<FileBodyHandle | null>;
const documentFileBodies = new Map<string, DocumentFileBodyRef>();

export function documentFileBodyScope(
  sessionId: string,
  workdir: string,
  remoteHostId: string | null,
  deviceId: string | null,
): string {
  return JSON.stringify([sessionId, workdir, remoteHostId, deviceId]);
}

export function registerDocumentFileBodyRef(scope: string, ref: DocumentFileBodyRef): () => void {
  documentFileBodies.set(scope, ref);
  return () => {
    if (documentFileBodies.get(scope) === ref) documentFileBodies.delete(scope);
  };
}

export function documentFileBodyRefFor(scope: string): DocumentFileBodyRef {
  return {
    get current() {
      return documentFileBodies.get(scope)?.current ?? null;
    },
  };
}
