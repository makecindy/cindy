import { CloudClientError } from '../cloud-settings-client/transport.js';
import type { CloudInstanceLoginView, CloudLoginAction } from '../../shared/cloudInstanceLogin.js';
import type { CloudLoginWindowState } from '../../shared/cloudLoginWindow.js';

export type HostCloudLoginTarget = NonNullable<CloudLoginWindowState['target']>;

export interface HostCloudLoginOwnerStamp {
  readonly dataOwnerId: string | null;
  readonly ownerGeneration: number;
}

export interface HostCloudLoginDocument {
  readonly id: string;
  readonly signal: AbortSignal;
}

export interface HostCloudLoginWindowManager<S> {
  present(sender: S, target: HostCloudLoginTarget, generation: number, check: () => void): S;
  focus(): void;
  reset(): void;
  state(): CloudLoginWindowState;
  assertSender(sender: S): void;
  assertCurrent(sender: S, generation: number): HostCloudLoginTarget;
  isSuperseded(sender: S, generation: number): boolean;
  complete(sender: S, generation: number): void;
  controller: {
    markRendererReady(sender: S): unknown;
  };
}

export interface HostCloudLoginOpenReply {
  readonly generation: number;
  readonly target: HostCloudLoginTarget;
  readonly reused: boolean;
}

export interface HostCloudLoginStepReply {
  readonly view: CloudInstanceLoginView;
  readonly completed: boolean;
  readonly openExternalUrl?: string;
}

export interface HostCloudLoginWindowCoordinatorPorts<S> {
  readonly manager: HostCloudLoginWindowManager<S>;
  isOpenSender(sender: S): boolean;
  readOwner(): HostCloudLoginOwnerStamp | null;
  boundaryPending(): boolean;
  expectedAuthOrigin?: () => string | null;
  openExternal(url: string): Promise<void>;
  invokeOpen(deviceId: string, document: HostCloudLoginDocument): Promise<HostCloudLoginOpenReply>;
  invokeReady(generation: number, document: HostCloudLoginDocument): Promise<CloudLoginWindowState>;
  invokeStart(generation: number, document: HostCloudLoginDocument): Promise<CloudInstanceLoginView>;
  invokeDispatch(
    input: { generation: number; handle: string; action: CloudLoginAction },
    document: HostCloudLoginDocument,
  ): Promise<HostCloudLoginStepReply>;
  invokePoll(
    input: { generation: number; handle: string },
    document: HostCloudLoginDocument,
  ): Promise<HostCloudLoginStepReply>;
  invokeEnd(
    input: { generation: number; handle: string },
    document: HostCloudLoginDocument,
  ): Promise<void>;
  invokeClose(generation: number, document: HostCloudLoginDocument): Promise<void>;
}

function changed(): never {
  throw new CloudClientError('CLOUD_SETTINGS_SCOPE_CHANGED');
}

function isSameOwner(a: HostCloudLoginOwnerStamp | null, b: HostCloudLoginOwnerStamp | null): boolean {
  return !!a?.dataOwnerId && !!b?.dataOwnerId
    && a.dataOwnerId === b.dataOwnerId
    && a.ownerGeneration === b.ownerGeneration;
}

function assertSafeExternalUrl(raw: string, expectedOrigin?: string | null): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new CloudClientError('CLOUD_SETTINGS_INVALID_RESPONSE');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash) {
    throw new CloudClientError('CLOUD_SETTINGS_INVALID_RESPONSE');
  }
  if (expectedOrigin && parsed.origin !== expectedOrigin) {
    throw new CloudClientError('CLOUD_SETTINGS_INVALID_RESPONSE');
  }
  return parsed.href;
}

export function createHostCloudLoginWindowCoordinator<S>(ports: HostCloudLoginWindowCoordinatorPorts<S>) {
  const { manager } = ports;
  let activeGeneration: number | null = null;
  let activeOpenerDocument: HostCloudLoginDocument | null = null;

  function captureOwner(document: HostCloudLoginDocument): () => void {
    const initial = ports.readOwner();
    if (!initial?.dataOwnerId || ports.boundaryPending() || document.signal.aborted) changed();
    return () => {
      if (document.signal.aborted || ports.boundaryPending() || !isSameOwner(initial, ports.readOwner())) changed();
    };
  }

  async function open(sender: S, deviceId: string, document: HostCloudLoginDocument): Promise<void> {
    if (!ports.isOpenSender(sender)) changed();
    const check = captureOwner(document);
    check();
    const reply = await ports.invokeOpen(deviceId, document);
    try {
      check();
      if (!ports.isOpenSender(sender)) changed();
      if (reply.reused) {
        if (manager.state().target?.deviceId === reply.target.deviceId
            && manager.state().generation === reply.generation) {
          manager.focus();
          return;
        }
        if (!document.signal.aborted) {
          void ports.invokeClose(reply.generation, document).catch(() => undefined);
        }
        changed();
      }
      manager.present(sender, reply.target, reply.generation, check);
      activeGeneration = reply.generation;
      activeOpenerDocument = document;
    } catch (error) {
      if (!reply.reused && !document.signal.aborted) {
        void ports.invokeClose(reply.generation, document).catch(() => undefined);
      }
      throw error;
    }
  }

  async function ready(sender: S, document: HostCloudLoginDocument): Promise<CloudLoginWindowState> {
    manager.assertSender(sender);
    const check = captureOwner(document);
    const state = manager.state();
    if (!state.target) {
      manager.controller.markRendererReady(sender);
      return state;
    }
    manager.assertCurrent(sender, state.generation);
    const synced = await ports.invokeReady(state.generation, document);
    check();
    manager.assertCurrent(sender, state.generation);
    manager.controller.markRendererReady(sender);
    return synced;
  }

  async function close(sender: S, generation: number, document: HostCloudLoginDocument): Promise<void> {
    manager.assertSender(sender);
    const state = manager.state();
    if (generation !== state.generation) return;
    if (activeGeneration === generation) {
      activeGeneration = null;
      activeOpenerDocument = null;
    }
    manager.reset();
    await ports.invokeClose(generation, document);
  }

  async function start(sender: S, generation: number, document: HostCloudLoginDocument): Promise<CloudInstanceLoginView> {
    const check = captureOwner(document);
    manager.assertCurrent(sender, generation);
    const view = await ports.invokeStart(generation, document);
    check();
    manager.assertCurrent(sender, generation);
    return view;
  }

  async function dispatch(
    sender: S,
    input: { generation: number; handle: string; action: CloudLoginAction },
    document: HostCloudLoginDocument,
  ): Promise<CloudInstanceLoginView> {
    const check = captureOwner(document);
    manager.assertCurrent(sender, input.generation);
    const reply = await ports.invokeDispatch(input, document);
    check();
    manager.assertCurrent(sender, input.generation);
    if (reply.openExternalUrl) {
      const safeUrl = assertSafeExternalUrl(reply.openExternalUrl, ports.expectedAuthOrigin?.());
      check();
      manager.assertCurrent(sender, input.generation);
      await ports.openExternal(safeUrl);
      check();
      manager.assertCurrent(sender, input.generation);
    }
    if (reply.completed || reply.view.complete) {
      activeGeneration = null;
      activeOpenerDocument = null;
      manager.complete(sender, input.generation);
    }
    return reply.view;
  }

  async function poll(
    sender: S,
    input: { generation: number; handle: string },
    document: HostCloudLoginDocument,
  ): Promise<CloudInstanceLoginView> {
    const check = captureOwner(document);
    manager.assertCurrent(sender, input.generation);
    const reply = await ports.invokePoll(input, document);
    check();
    manager.assertCurrent(sender, input.generation);
    if (reply.completed || reply.view.complete) {
      activeGeneration = null;
      activeOpenerDocument = null;
      manager.complete(sender, input.generation);
    }
    return reply.view;
  }

  async function end(
    sender: S,
    input: { generation: number; handle: string },
    document: HostCloudLoginDocument,
  ): Promise<void> {
    if (manager.isSuperseded(sender, input.generation)) return;
    const check = captureOwner(document);
    manager.assertCurrent(sender, input.generation);
    await ports.invokeEnd(input, document);
    check();
  }

  function onWindowRetired(): void {
    const generation = activeGeneration;
    const opener = activeOpenerDocument;
    activeGeneration = null;
    activeOpenerDocument = null;
    if (generation !== null && opener && !opener.signal.aborted) {
      void ports.invokeClose(generation, opener).catch(() => undefined);
    }
  }

  return {
    open,
    ready,
    close,
    start,
    dispatch,
    poll,
    end,
    onWindowRetired,
  };
}
