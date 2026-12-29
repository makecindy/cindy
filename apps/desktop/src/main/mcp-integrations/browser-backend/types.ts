import type {
  BrowserControlRequest,
  BrowserControlResult,
  BrowserControlRuntime,
} from '@cindy/browser-control-runtime';
import type { BrowserBackendKind } from '../../../shared/browserBackend.js';

export type BackendKind = BrowserBackendKind;

export interface BrowserBackendCallOptions {
  assertBeforeStart?: () => void;
}

export interface BrowserBackend {
  readonly kind: BackendKind;
  call(request: BrowserControlRequest, options?: BrowserBackendCallOptions): Promise<BrowserControlResult>;
  activate?(): void;
  probeControl?(options?: { ensureHost?: boolean }): Promise<void>;
  clearSessionMarks?(sessionId: string): Promise<void> | void;
  dispose(): Promise<void>;
}

export type BackendRequest = BrowserControlRequest;
export type BackendResult = BrowserControlResult;
export type BackendRuntimeShape = BrowserControlRuntime;
