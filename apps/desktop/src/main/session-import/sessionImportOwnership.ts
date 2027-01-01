import { AsyncLocalStorage } from 'node:async_hooks';
import { activeOwnerScopeKey } from '../appSessionState.js';
import { getCurrentDbClientSnapshot, getDbClient } from '../localDb/client/current.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import type * as desktop from './sessionImportRuntime.desktop.js';

export type ImportRuntime = Pick<typeof desktop, 'resolveRoute' | 'sendProgress' | 'sessionCreated' | 'media'
  | 'modelProvider' | 'allocateDialogueWorkspace'> & {
  codex(): Promise<Pick<Awaited<ReturnType<typeof desktop.codex>>, 'getDesktopCodexHome' | 'findLatestStateDb' |
    'readRawThreadRow' | 'dumpCodexThreadStateRows' | 'importSharedCodexThread' | 'discoverExternalCodexHomesSync' |
    'readProjectlessThreadIds' | 'readSessionIndex' | 'normalizeThreadRow'>>;
};
export interface DirectoryPorts {
  scanPaths(): { homeDir?: string; userData: string | null; appData: string | null; dialogues: string[]; readsHostHistory?: boolean };
  startProbe(): {
    on(event: 'message' | 'error', listener: (...args: any[]) => void): unknown;
    once(event: 'exit' | 'error' | 'spawn', listener: (...args: any[]) => void): unknown;
    removeListener(event: string, listener: (...args: any[]) => void): unknown;
    postMessage(data: string | { encodedProject: string } | { directory: string }): void;
    kill(): boolean;
    closed?: Promise<void>;
  };
}

interface ImportRequest {
  dbClient: DbClient;
  owner: string;
  epoch: number | null;
  ownerId?: string;
  preSend(): void;
}

export class ImportAdmissionError extends Error {}

export interface BoundImportAttachment {
  path(): string;
  assertAuthorized?(): void;
  close(): void;
}

const request = new AsyncLocalStorage<ImportRequest>();
export const importExecution = new AsyncLocalStorage<{
  runtime: ImportRuntime & DirectoryPorts;
  client: DbClient;
  sources?: readonly import('./types.js').SourceAdapter[];
  preSend(): void;
  pathFor(file: string): string;
  bindAttachment?(file: string): BoundImportAttachment | null;
  track<T>(work: Promise<T>): Promise<T>;
}>();

export function captureImportRequest(): ImportRequest {
  const current = getCurrentDbClientSnapshot();
  const owner = activeOwnerScopeKey();
  const epoch = current?.clientEpoch ?? null;
  const admission = importExecution.getStore();
  function preSend() {
    try {
      admission?.preSend();
    } catch (error) {
      throw new ImportAdmissionError(error instanceof Error ? error.message : String(error), { cause: error });
    }
    if ((admission && getCurrentDbClientSnapshot()?.client !== admission.client) || activeOwnerScopeKey() !== owner || (getCurrentDbClientSnapshot()?.clientEpoch ?? null) !== epoch) {
      throw new ImportAdmissionError('account changed during import');
    }
  }
  preSend();
  return { owner, epoch, ownerId: current?.userId, dbClient: current?.client ?? getDbClient(), preSend };
}

export function withImportRequest<T>(captured: ImportRequest, work: () => T): T {
  captured.preSend();
  return request.run(captured, work);
}

export function currentImportRequest() { return request.getStore(); }
let desktopRuntime: (ImportRuntime & DirectoryPorts) | undefined;
export function installImportRuntime(runtime: ImportRuntime & DirectoryPorts) {
  desktopRuntime = runtime;
}
export function importRuntime(): ImportRuntime & DirectoryPorts {
  const runtime = importExecution.getStore()?.runtime ?? desktopRuntime;
  if (!runtime) throw Error('Session import runtime unavailable');
  return runtime;
}

export function importPath(file: string) {
  const host = importExecution.getStore();
  host?.preSend();
  return host ? host.pathFor(file) : file;
}

export function assertImportExecutionCurrent(): void {
  importExecution.getStore()?.preSend();
}

export function bindImportAttachment(file: string): BoundImportAttachment | null {
  const host = importExecution.getStore();
  if (!host) return { path: () => file, close() {} };
  if (!host.bindAttachment) return { path: () => importPath(file), close() {} };
  host.preSend();
  const bound = host.bindAttachment(file);
  if (!bound) return null;
  return {
    path() { host.preSend(); return bound.path(); },
    assertAuthorized() { host.preSend(); bound.assertAuthorized?.(); },
    close: () => bound.close(),
  };
}
