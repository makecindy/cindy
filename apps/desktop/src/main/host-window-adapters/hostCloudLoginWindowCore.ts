import { z } from 'zod';
import { CloudClientError } from '../cloud-settings-client/transport.js';
import { cloudInstanceTargetSchema } from '../../shared/cloudInstanceControl.js';
import {
  cloudLoginActionSchema,
  cloudLoginDispatchSchema,
  cloudLoginHandleSchema,
  type CloudInstanceLoginView,
  type CloudLoginAction,
} from '../../shared/cloudInstanceLogin.js';
import { CLOUD_LOGIN_WINDOW, type CloudLoginWindowState } from '../../shared/cloudLoginWindow.js';
import { createIpcError } from '../../shared/ipc-errors.js';

export type HostCloudLoginTarget = NonNullable<CloudLoginWindowState['target']>;

export const HOST_CLOUD_LOGIN_CHANNELS = Object.freeze([
  CLOUD_LOGIN_WINDOW.open,
  CLOUD_LOGIN_WINDOW.ready,
  CLOUD_LOGIN_WINDOW.close,
  CLOUD_LOGIN_WINDOW.start,
  CLOUD_LOGIN_WINDOW.dispatch,
  CLOUD_LOGIN_WINDOW.poll,
  CLOUD_LOGIN_WINDOW.end,
] as const);

export type HostCloudLoginChannel = typeof HOST_CLOUD_LOGIN_CHANNELS[number];

const hostCloudLoginChannelSet = new Set<string>(HOST_CLOUD_LOGIN_CHANNELS);
const epochSchema = z.strictObject({ generation: z.number().int().nonnegative() });
const emptySchema = z.strictObject({});
const endPollSchema = epochSchema.extend(cloudLoginHandleSchema.shape).strict();
const dispatchSchema = epochSchema.extend(cloudLoginDispatchSchema.shape).strict();
const authorizePathRe = /^\/api\/auth\/(?:social|sso)\/[^/]+\/authorize$/u;

export function isHostCloudLoginChannel(channel: string): channel is HostCloudLoginChannel {
  return hostCloudLoginChannelSet.has(channel);
}

export interface HostCloudLoginOwnerStamp {
  readonly dataOwnerId: string | null;
  readonly ownerGeneration: number;
  readonly realm?: string | null;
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
  expectedAuthOrigin(): string | null;
  openExternal(url: string): Promise<void>;
  invokeOpen(
    input: { deviceId: string; minGeneration?: number },
    document: HostCloudLoginDocument,
  ): Promise<HostCloudLoginOpenReply>;
  invokeReady(
    input: { generation: number; windowId: string },
    document: HostCloudLoginDocument,
  ): Promise<CloudLoginWindowState>;
  invokeStart(
    input: { generation: number; windowId: string },
    document: HostCloudLoginDocument,
  ): Promise<CloudInstanceLoginView>;
  invokeDispatch(
    input: { generation: number; windowId: string; handle: string; action: CloudLoginAction },
    document: HostCloudLoginDocument,
  ): Promise<HostCloudLoginStepReply>;
  invokePoll(
    input: { generation: number; windowId: string; handle: string },
    document: HostCloudLoginDocument,
  ): Promise<HostCloudLoginStepReply>;
  invokeEnd(
    input: { generation: number; windowId: string; handle: string },
    document: HostCloudLoginDocument,
  ): Promise<void>;
  invokeClose(
    input: { generation: number; windowId?: string },
    document: HostCloudLoginDocument,
  ): Promise<void>;
}

interface ActiveWindowSession<S> {
  readonly generation: number;
  readonly target: HostCloudLoginTarget;
  readonly openerSender: S;
  readonly openerDoc: HostCloudLoginDocument;
  readonly loginSender: S;
  readonly abort: AbortController;
  readonly detachOpener: () => void;
  loginDoc: HostCloudLoginDocument | null;
  detachLogin: (() => void) | null;
}

function changed(): never {
  throw new CloudClientError('CLOUD_SETTINGS_SCOPE_CHANGED');
}

function isSameOwner(a: HostCloudLoginOwnerStamp | null, b: HostCloudLoginOwnerStamp | null): boolean {
  return !!a?.dataOwnerId && !!b?.dataOwnerId
    && a.dataOwnerId === b.dataOwnerId
    && a.ownerGeneration === b.ownerGeneration
    && (a.realm ?? null) === (b.realm ?? null);
}

export function assertSafeCloudLoginExternalUrl(
  raw: string,
  expectedOrigin: string | null | undefined,
  targetDeviceId: string,
): string {
  if (!expectedOrigin || typeof expectedOrigin !== 'string') {
    throw new CloudClientError('CLOUD_SETTINGS_INVALID_RESPONSE');
  }
  let expected: URL;
  let parsed: URL;
  try {
    expected = new URL(expectedOrigin);
    parsed = new URL(raw);
  } catch {
    throw new CloudClientError('CLOUD_SETTINGS_INVALID_RESPONSE');
  }
  if (expected.protocol !== 'https:' || expected.username || expected.password) {
    throw new CloudClientError('CLOUD_SETTINGS_INVALID_RESPONSE');
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    parsed.hash ||
    parsed.origin !== expected.origin ||
    !authorizePathRe.test(parsed.pathname) ||
    parsed.searchParams.get('device_id') !== targetDeviceId
  ) {
    throw new CloudClientError('CLOUD_SETTINGS_INVALID_RESPONSE');
  }
  return parsed.href;
}

export function createHostCloudLoginWindowCoordinator<S>(ports: HostCloudLoginWindowCoordinatorPorts<S>) {
  const { manager } = ports;
  let active: ActiveWindowSession<S> | null = null;
  let openSeq = 0;
  let openTail: Promise<void> | null = null;
  const pendingCloses = new Set<Promise<void>>();

  function captureOwner(document: HostCloudLoginDocument): () => void {
    const initial = ports.readOwner();
    if (!initial?.dataOwnerId || ports.boundaryPending() || document.signal.aborted) changed();
    return () => {
      if (document.signal.aborted || ports.boundaryPending() || !isSameOwner(initial, ports.readOwner())) changed();
    };
  }

  function clearActive(): ActiveWindowSession<S> | null {
    const previous = active;
    if (!previous) return null;
    active = null;
    previous.detachOpener();
    previous.detachLogin?.();
    previous.abort.abort();
    return previous;
  }

  function sendClose(input: { generation: number; windowId?: string }, document: HostCloudLoginDocument): Promise<void> {
    const call = ports.invokeClose(input, document);
    const settled = call.then(() => undefined, () => undefined);
    pendingCloses.add(settled);
    void settled.then(() => pendingCloses.delete(settled));
    return call;
  }

  async function settlePendingCloses(document: HostCloudLoginDocument): Promise<void> {
    while (pendingCloses.size > 0) {
      const aborted = Promise.withResolvers<void>();
      const onAbort = () => aborted.resolve();
      document.signal.addEventListener('abort', onAbort, { once: true });
      try {
        if (document.signal.aborted) changed();
        await Promise.race([Promise.all([...pendingCloses]), aborted.promise]);
      } finally {
        document.signal.removeEventListener('abort', onAbort);
      }
      if (document.signal.aborted) changed();
    }
  }

  function compensateClose(session: ActiveWindowSession<S>): void {
    if (session.openerDoc.signal.aborted) return;
    void sendClose(
      { generation: session.generation, ...(session.loginDoc ? { windowId: session.loginDoc.id } : {}) },
      session.openerDoc,
    ).catch(() => undefined);
  }

  function hostCaller(session: ActiveWindowSession<S>, loginDoc: HostCloudLoginDocument): HostCloudLoginDocument {
    return {
      id: session.openerDoc.id,
      signal: AbortSignal.any([session.openerDoc.signal, loginDoc.signal, session.abort.signal]),
    };
  }

  function assertActiveSession(
    sender: S,
    generation: number,
    loginDoc: HostCloudLoginDocument,
    requireBound: boolean,
  ): ActiveWindowSession<S> {
    const session = active;
    if (
      !session ||
      session.generation !== generation ||
      session.loginSender !== sender ||
      session.abort.signal.aborted ||
      session.openerDoc.signal.aborted ||
      loginDoc.signal.aborted
    ) changed();
    if (requireBound && (!session.loginDoc || session.loginDoc.id !== loginDoc.id || session.loginDoc.signal.aborted)) {
      changed();
    }
    return session;
  }

  function bindLoginDocument(session: ActiveWindowSession<S>, sender: S, loginDoc: HostCloudLoginDocument): void {
    assertActiveSession(sender, session.generation, loginDoc, false);
    if (session.loginDoc) {
      if (session.loginDoc.id !== loginDoc.id || session.loginDoc.signal.aborted) changed();
      return;
    }
    session.loginDoc = loginDoc;
    const onLoginAbort = () => {
      if (active !== session) return;
      openSeq++;
      clearActive();
      manager.reset();
      compensateClose(session);
    };
    loginDoc.signal.addEventListener('abort', onLoginAbort, { once: true });
    session.detachLogin = () => loginDoc.signal.removeEventListener('abort', onLoginAbort);
  }

  async function open(sender: S, deviceId: string, document: HostCloudLoginDocument): Promise<void> {
    if (!ports.isOpenSender(sender)) changed();
    const seq = ++openSeq;
    const check = captureOwner(document);
    check();
    const previous = openTail;
    const turn = Promise.withResolvers<void>();
    openTail = turn.promise;
    try {
      if (previous) {
        await previous;
        if (seq !== openSeq) changed();
        check();
        if (!ports.isOpenSender(sender)) changed();
      }
      await openInTurn(sender, seq, check, deviceId, document);
    } finally {
      turn.resolve();
      if (openTail === turn.promise) openTail = null;
    }
  }

  async function openInTurn(
    sender: S,
    seq: number,
    check: () => void,
    deviceId: string,
    document: HostCloudLoginDocument,
  ): Promise<void> {
    if (pendingCloses.size > 0) {
      await settlePendingCloses(document);
      if (seq !== openSeq) changed();
      check();
      if (!ports.isOpenSender(sender)) changed();
    }
    const minGeneration = Math.max(1, manager.state().generation + 1);
    const reply = await ports.invokeOpen({ deviceId, minGeneration }, document);
    try {
      if (seq !== openSeq) changed();
      check();
      if (!ports.isOpenSender(sender)) changed();
      if (reply.reused) {
        if (
          active &&
          active.generation === reply.generation &&
          active.openerSender === sender &&
          active.openerDoc.id === document.id &&
          manager.state().target?.deviceId === reply.target.deviceId &&
          manager.state().generation === reply.generation
        ) {
          manager.focus();
          return;
        }
        if (!document.signal.aborted) {
          void sendClose({ generation: reply.generation }, document).catch(() => undefined);
        }
        changed();
      }
      clearActive();
      const loginSender = manager.present(sender, reply.target, reply.generation, check);
      const abort = new AbortController();
      const onOpenerAbort = () => {
        if (active !== session) return;
        openSeq++;
        clearActive();
        manager.reset();
      };
      const session: ActiveWindowSession<S> = {
        generation: reply.generation,
        target: reply.target,
        openerSender: sender,
        openerDoc: document,
        loginSender,
        abort,
        detachOpener: () => document.signal.removeEventListener('abort', onOpenerAbort),
        loginDoc: null,
        detachLogin: null,
      };
      document.signal.addEventListener('abort', onOpenerAbort, { once: true });
      active = session;
    } catch (error) {
      if (!reply.reused && !document.signal.aborted) {
        void sendClose({ generation: reply.generation }, document).catch(() => undefined);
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
    const session = assertActiveSession(sender, state.generation, document, false);
    bindLoginDocument(session, sender, document);
    const synced = await ports.invokeReady(
      { generation: state.generation, windowId: document.id },
      hostCaller(session, document),
    );
    check();
    assertActiveSession(sender, state.generation, document, true);
    manager.assertCurrent(sender, state.generation);
    manager.controller.markRendererReady(sender);
    return synced;
  }

  async function close(sender: S, generation: number, _document: HostCloudLoginDocument): Promise<void> {
    manager.assertSender(sender);
    const state = manager.state();
    if (generation !== state.generation) return;
    openSeq++;
    const closing = active?.generation === generation ? clearActive() : null;
    manager.reset();
    if (closing && !closing.openerDoc.signal.aborted) {
      await sendClose(
        { generation, ...(closing.loginDoc ? { windowId: closing.loginDoc.id } : {}) },
        closing.openerDoc,
      );
    }
  }

  async function start(sender: S, generation: number, document: HostCloudLoginDocument): Promise<CloudInstanceLoginView> {
    const check = captureOwner(document);
    manager.assertCurrent(sender, generation);
    const session = assertActiveSession(sender, generation, document, false);
    bindLoginDocument(session, sender, document);
    const view = await ports.invokeStart(
      { generation, windowId: document.id },
      hostCaller(session, document),
    );
    check();
    assertActiveSession(sender, generation, document, true);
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
    const session = assertActiveSession(sender, input.generation, document, true);
    const reply = await ports.invokeDispatch(
      { ...input, windowId: document.id },
      hostCaller(session, document),
    );
    check();
    assertActiveSession(sender, input.generation, document, true);
    manager.assertCurrent(sender, input.generation);
    if (reply.openExternalUrl) {
      const safeUrl = assertSafeCloudLoginExternalUrl(
        reply.openExternalUrl,
        ports.expectedAuthOrigin(),
        session.target.deviceId,
      );
      check();
      assertActiveSession(sender, input.generation, document, true);
      manager.assertCurrent(sender, input.generation);
      await ports.openExternal(safeUrl);
      check();
      assertActiveSession(sender, input.generation, document, true);
      manager.assertCurrent(sender, input.generation);
    }
    if (reply.completed || reply.view.complete) {
      if (!ports.isOpenSender(session.openerSender) || session.openerDoc.signal.aborted) changed();
      clearActive();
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
    const session = assertActiveSession(sender, input.generation, document, true);
    const reply = await ports.invokePoll(
      { ...input, windowId: document.id },
      hostCaller(session, document),
    );
    check();
    assertActiveSession(sender, input.generation, document, true);
    manager.assertCurrent(sender, input.generation);
    if (reply.completed || reply.view.complete) {
      if (!ports.isOpenSender(session.openerSender) || session.openerDoc.signal.aborted) changed();
      clearActive();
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
    const session = assertActiveSession(sender, input.generation, document, true);
    await ports.invokeEnd(
      { ...input, windowId: document.id },
      hostCaller(session, document),
    );
    check();
  }

  function onWindowRetired(): void {
    openSeq++;
    const closing = clearActive();
    if (closing) compensateClose(closing);
  }

  async function invokeChannel(
    channel: HostCloudLoginChannel,
    sender: S,
    args: readonly unknown[],
    document: HostCloudLoginDocument,
  ): Promise<unknown> {
    if (args.length !== 1) throw createIpcError('INVALID_PARAMS', 'Invalid cloud login window request');
    const raw = args[0];
    try {
      switch (channel) {
        case CLOUD_LOGIN_WINDOW.open: {
          const parsed = z.safeParse(cloudInstanceTargetSchema, raw);
          if (!parsed.success) throw createIpcError('INVALID_PARAMS', 'Invalid cloud login window request');
          return await open(sender, parsed.data.deviceId, document);
        }
        case CLOUD_LOGIN_WINDOW.ready: {
          const parsed = z.safeParse(emptySchema, raw);
          if (!parsed.success) throw createIpcError('INVALID_PARAMS', 'Invalid cloud login window request');
          return await ready(sender, document);
        }
        case CLOUD_LOGIN_WINDOW.close: {
          const parsed = z.safeParse(epochSchema, raw);
          if (!parsed.success) throw createIpcError('INVALID_PARAMS', 'Invalid cloud login window request');
          return await close(sender, parsed.data.generation, document);
        }
        case CLOUD_LOGIN_WINDOW.start: {
          const parsed = z.safeParse(epochSchema, raw);
          if (!parsed.success) throw createIpcError('INVALID_PARAMS', 'Invalid cloud login window request');
          return await start(sender, parsed.data.generation, document);
        }
        case CLOUD_LOGIN_WINDOW.end: {
          const parsed = z.safeParse(endPollSchema, raw);
          if (!parsed.success) throw createIpcError('INVALID_PARAMS', 'Invalid cloud login window request');
          return await end(sender, parsed.data, document);
        }
        case CLOUD_LOGIN_WINDOW.poll: {
          const parsed = z.safeParse(endPollSchema, raw);
          if (!parsed.success) throw createIpcError('INVALID_PARAMS', 'Invalid cloud login window request');
          return await poll(sender, parsed.data, document);
        }
        case CLOUD_LOGIN_WINDOW.dispatch: {
          const parsed = z.safeParse(dispatchSchema, raw);
          if (!parsed.success) throw createIpcError('INVALID_PARAMS', 'Invalid cloud login window request');
          return await dispatch(
            sender,
            {
              generation: parsed.data.generation,
              handle: parsed.data.handle,
              action: cloudLoginActionSchema.parse(parsed.data.action),
            },
            document,
          );
        }
      }
    } catch (error) {
      if (error instanceof CloudClientError) throw createIpcError(error.code, error.code);
      throw error;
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
    invokeChannel,
  };
}
