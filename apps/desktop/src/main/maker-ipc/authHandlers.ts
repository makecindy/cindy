import { onceWebContentsEvent } from '../webContentsEventHubCore.js';
import type { AgentKind, AgentLoginMode, AuthState, Maker } from '@cindy/maker-core';

import { optionalEnum, requireEnum, requireObject, throwIpcError } from '../utils/ipcValidate.js';
import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending } from '../appSessionState.js';
import { createLogger } from '../logger.js';
import { MAKER_INVOKE, MAKER_PUSH } from './channels.js';
import { cloudManagementExecution } from '../host-settings/managementCalls.js';
import type { IpcHandlerRegistry } from './ipcHandlerRegistry.js';

const log = createLogger('maker-ipc:authHandlers');

export type MakerIpcBroadcast = (channel: string, payload: unknown) => void;

const AGENT_KINDS = ['claude-code', 'codex', 'pi'] as const satisfies readonly AgentKind[];
const AGENT_LOGIN_MODES = ['browser', 'device-code', 'local', 'local-image'] as const satisfies readonly AgentLoginMode[];
const MAX_LOGIN_PROGRESS_CHARS = 16_384;
const LOGIN_OWNER_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const ANSI_SEQUENCE = new RegExp(
  `${String.fromCodePoint(27)}\\[[0-?]*[ -/]*[@-~]`,
  'g',
);

export interface CodexDeviceCodeProgress {
  verificationUrl: string;
  userCode: string;
}

type CodexDeviceCodeProgressPayload = CodexDeviceCodeProgress & {
  agentKind: 'codex';
  phase: 'device-code';
  mode: 'device-code';
};

export type AuthLoginController = {
  readonly id: number | string;
  once?: (event: 'destroyed', listener: () => void) => unknown;
  removeListener?: (event: 'destroyed', listener: () => void) => unknown;
};
type RendererSender = AuthLoginController;

type ActiveLoginOperation = {
  mode: AgentLoginMode;
  promise: Promise<AuthState>;
  settled: Promise<void>;
  requiresDurableDisconnect: boolean;
  acceptingOwners: boolean;
  settledFlag: boolean;
  ownerIds: Set<string>;
  hasUnmanagedOwner: boolean;
  latestDeviceCodeProgress?: CodexDeviceCodeProgressPayload;
  cancellation?: Promise<void>;
  presentDeviceCode?: (payload: CodexDeviceCodeProgressPayload) => void;
};

type LoginOwner = {
  kind: AgentKind;
  sender: RendererSender;
  operation: ActiveLoginOperation;
};

function stripAnsi(value: string): string {
  return value.replace(ANSI_SEQUENCE, '');
}

function trimTrailingUrlPunctuation(value: string): string {
  let candidate = value.replace(/[.,;:!?]+$/g, '');
  const pairs = [
    ['(', ')'],
    ['[', ']'],
    ['{', '}'],
  ] as const;

  while (candidate.length > 0) {
    const pair = pairs.find(([, close]) => candidate.endsWith(close));
    if (!pair) break;
    const [open, close] = pair;
    const openCount = candidate.split(open).length - 1;
    const closeCount = candidate.split(close).length - 1;
    if (closeCount <= openCount) break;
    candidate = candidate.slice(0, -1).replace(/[.,;:!?]+$/g, '');
  }

  return candidate;
}

export function parseCodexDeviceCodeProgress(text: string): CodexDeviceCodeProgress | null {
  const clean = stripAnsi(text);
  const codeMatch = clean.match(/\b[A-Z0-9]{4,8}(?:-[A-Z0-9]{4,8})+\b/);
  if (!codeMatch) return null;
  for (const match of clean.matchAll(/https:\/\/[^\s<>"']+/gi)) {
    try {
      const url = new URL(trimTrailingUrlPunctuation(match[0]));
      if (url.protocol === 'https:' && url.hostname === 'auth.openai.com') {
        return { verificationUrl: url.toString(), userCode: codeMatch[0] };
      }
    } catch {
    }
  }
  return null;
}

export function registerMakerAuthHandlers(
  registry: IpcHandlerRegistry,
  maker: Maker,
  broadcast: MakerIpcBroadcast,
  readApiKey: () => string | null,
  onCodexAuthChange?: (
    authenticated: boolean,
    liveModelsApplied: boolean,
    isCurrent: () => boolean,
  ) => void | Promise<void>,
  readController: (event: unknown) => AuthLoginController | null = rendererSender,
): void {
  const mutationGeneration = new Map<AgentKind, number>();
  const loginRequestGeneration = new Map<AgentKind, number>();
  const loginCancellationGeneration = new Map<AgentKind, number>();
  const logoutFinalizations = new Map<AgentKind, Promise<void>>();
  const activeLoginOperations = new Map<AgentKind, ActiveLoginOperation>();
  const loginOwners = new Map<string, LoginOwner>();
  const senderOwners = new Map<
    RendererSender,
    { ownerIds: Set<string>; dispose: () => void }
  >();
  const beginMutation = (kind: AgentKind): number => {
    const generation = (mutationGeneration.get(kind) ?? 0) + 1;
    mutationGeneration.set(kind, generation);
    return generation;
  };
  const isMutationCurrent = (kind: AgentKind, generation: number): boolean =>
    (mutationGeneration.get(kind) ?? 0) === generation;
  const beginLoginRequest = (kind: AgentKind): number => {
    const generation = (loginRequestGeneration.get(kind) ?? 0) + 1;
    loginRequestGeneration.set(kind, generation);
    return generation;
  };
  const isLoginRequestCurrent = (kind: AgentKind, generation: number): boolean =>
    (loginRequestGeneration.get(kind) ?? 0) === generation;
  const beginLoginCancellation = (kind: AgentKind): number => {
    const generation = (loginCancellationGeneration.get(kind) ?? 0) + 1;
    loginCancellationGeneration.set(kind, generation);
    return generation;
  };
  const currentLoginCancellation = (kind: AgentKind): number =>
    loginCancellationGeneration.get(kind) ?? 0;
  const waitForLatestLogoutFinalization = async (kind: AgentKind): Promise<void> => {
    while (true) {
      const observed = logoutFinalizations.get(kind);
      if (!observed) return;
      await observed.catch(() => undefined);
      if (logoutFinalizations.get(kind) === observed) return;
    }
  };

  const removeLoginOwner = (
    ownerId: string,
    expectedSender?: RendererSender,
  ): LoginOwner | null => {
    const owner = loginOwners.get(ownerId);
    if (!owner || (expectedSender && owner.sender !== expectedSender)) return null;
    loginOwners.delete(ownerId);
    owner.operation.ownerIds.delete(ownerId);

    const subscription = senderOwners.get(owner.sender);
    subscription?.ownerIds.delete(ownerId);
    if (subscription && subscription.ownerIds.size === 0) {
      subscription.dispose();
      senderOwners.delete(owner.sender);
    }
    return owner;
  };

  const clearOperationOwners = (operation: ActiveLoginOperation): void => {
    for (const ownerId of [...operation.ownerIds]) removeLoginOwner(ownerId);
  };

  const clearOwnersForKind = (kind: AgentKind): void => {
    for (const [ownerId, owner] of [...loginOwners]) {
      if (owner.kind === kind) removeLoginOwner(ownerId);
    }
  };

  const registerLoginOwner = (
    kind: AgentKind,
    operation: ActiveLoginOperation,
    sender: RendererSender | null,
    ownerId: string | undefined,
  ): void => {
    if (!ownerId) {
      operation.hasUnmanagedOwner = true;
      return;
    }
    if (!sender) {
      throwIpcError('INVALID_PARAMS', 'ownerId requires an authenticated controller');
    }

    const existing = loginOwners.get(ownerId);
    if (existing) {
      if (
        existing.kind === kind &&
        existing.sender === sender &&
        existing.operation === operation
      ) {
        return;
      }
      throwIpcError('INVALID_PARAMS', 'ownerId is already bound to another login operation');
    }

    let subscription = senderOwners.get(sender);
    if (!subscription) {
      const onDestroyed = (): void => handleRendererDestroyed(sender);
      subscription = { ownerIds: new Set(), dispose: onceWebContentsEvent(sender, 'destroyed', onDestroyed) };
      senderOwners.set(sender, subscription);
    }
    subscription.ownerIds.add(ownerId);
    operation.ownerIds.add(ownerId);
    loginOwners.set(ownerId, { kind, sender, operation });
  };

  const runLoginOperation = async (
    kind: AgentKind,
    mode: AgentLoginMode,
    operation: ActiveLoginOperation,
  ): Promise<AuthState> => {
    const loginGeneration = beginLoginRequest(kind);
    const cancellationGeneration = currentLoginCancellation(kind);
    const invalidatedState = (): AuthState =>
      currentLoginCancellation(kind) !== cancellationGeneration
        ? cancelledAuthState()
        : supersededAuthState();
    await waitForLatestLogoutFinalization(kind);
    if (!isLoginRequestCurrent(kind, loginGeneration)) return invalidatedState();
    const generation = beginMutation(kind);
    const isCurrent = (): boolean =>
      isLoginRequestCurrent(kind, loginGeneration) && isMutationCurrent(kind, generation);
    const progressText = { stdout: '', stderr: '', other: '' };
    let emittedDeviceCode = '';
    const result = await maker.triggerAgentLogin(kind, {
      mode,
      onProgress: (msg) => {
        if (!isCurrent()) return;
        broadcast(MAKER_PUSH.AUTH_LOGIN_PROGRESS, toLoginProgressPayload(kind, msg, mode));
        if (kind !== 'codex' || mode !== 'device-code') return;

        const stream = progressStream(msg);
        progressText[stream] = (progressText[stream] + progressDetail(msg)).slice(
          -MAX_LOGIN_PROGRESS_CHARS,
        );
        const deviceCode = parseCodexDeviceCodeProgress(
          [progressText.stdout, progressText.stderr, progressText.other].join('\n'),
        );
        if (!deviceCode) return;
        const signature = `${deviceCode.verificationUrl}\n${deviceCode.userCode}`;
        if (signature === emittedDeviceCode) return;
        emittedDeviceCode = signature;
        const payload: CodexDeviceCodeProgressPayload = {
          agentKind: kind,
          phase: 'device-code',
          mode,
          ...deviceCode,
        };
        operation.latestDeviceCodeProgress = payload;
        operation.presentDeviceCode?.(payload);
        broadcast(MAKER_PUSH.AUTH_LOGIN_PROGRESS, payload);
      },
    });
    operation.requiresDurableDisconnect = result.authenticated && result.authSource === 'oauth';
    if (!isCurrent()) return invalidatedState();
    if (kind === 'codex' && result.authenticated && result.authSource === 'oauth') {
      let liveModelsApplied = false;
      try {
        liveModelsApplied = await maker.refreshAgentLocalModels('codex', {
          credentialMode: 'oauth-bearer',
        });
      } catch (e) {
        log.warn(
          `codex live model refresh threw during login: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
      if (!isCurrent()) return invalidatedState();
      await onCodexAuthChange?.(true, liveModelsApplied, isCurrent);
      if (!isCurrent()) return invalidatedState();
    }
    broadcast(MAKER_PUSH.AUTH_STATE_CHANGED, { agentKind: kind, ...result });
    return result;
  };

  const cancelLoginOperation = (
    kind: AgentKind,
    operation: ActiveLoginOperation,
  ): Promise<void> => {
    if (operation.cancellation) return operation.cancellation;
    if (operation.settledFlag || activeLoginOperations.get(kind) !== operation) {
      return Promise.resolve();
    }

    operation.acceptingOwners = false;
    const cancellation = (async (): Promise<void> => {
      beginLoginCancellation(kind);
      const loginGeneration = beginLoginRequest(kind);
      const generation = beginMutation(kind);
      const isCurrent = (): boolean =>
        isLoginRequestCurrent(kind, loginGeneration) && isMutationCurrent(kind, generation);
      maker.cancelAgentLogin(kind);

      await operation.settled;
      if (!isCurrent() || operation.mode === 'local-image') return;
      if (kind === 'codex') {
        if (operation.requiresDurableDisconnect) {
          try {
            await maker.logoutAgent(kind);
          } catch (err) {
            try {
              const authoritative = await maker.getAgentAuthState(kind);
              if (isCurrent()) {
                broadcast(MAKER_PUSH.AUTH_STATE_CHANGED, {
                  agentKind: kind,
                  ...authoritative,
                });
              }
            } catch (stateErr) {
              log.warn(
                `failed to reconcile auth after cancellation cleanup error: ${
                  stateErr instanceof Error ? stateErr.message : String(stateErr)
                }`,
              );
            }
            throwIpcError('INTERNAL', err instanceof Error ? err.message : String(err));
          }
        }
        if (!isCurrent()) return;
        await onCodexAuthChange?.(false, false, isCurrent);
      }
      if (!isCurrent()) return;
      broadcast(MAKER_PUSH.AUTH_STATE_CHANGED, {
        agentKind: kind,
        ...cancelledAuthState(),
      });
    })();
    operation.cancellation = cancellation;
    return cancellation;
  };

  function handleRendererDestroyed(sender: RendererSender): void {
    const subscription = senderOwners.get(sender);
    if (!subscription) return;
    const affected = new Map<ActiveLoginOperation, AgentKind>();
    for (const ownerId of [...subscription.ownerIds]) {
      const owner = removeLoginOwner(ownerId, sender);
      if (owner) affected.set(owner.operation, owner.kind);
    }
    for (const [operation, kind] of affected) {
      if (
        !operation.settledFlag &&
        !operation.hasUnmanagedOwner &&
        operation.ownerIds.size === 0 &&
        activeLoginOperations.get(kind) === operation
      ) {
        void cancelLoginOperation(kind, operation).catch((err) => {
          log.warn('failed to cancel login after renderer destruction', {
            agentKind: kind,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
    }
  }

  registry.handle(MAKER_INVOKE.AUTH_GET_STATE, async (_e, agentKind: unknown): Promise<AuthState> => {
    return maker.getAgentAuthState(requireAgentKind(agentKind));
  });

  registry.handle(MAKER_INVOKE.API_KEY_PRESENT, async (): Promise<{ present: boolean }> => {
    return { present: !!readApiKey() };
  });

  registry.handle(
    MAKER_INVOKE.AUTH_TRIGGER_LOGIN,
    async (event, agentKind: unknown, rawOptions?: unknown): Promise<AuthState> => {
      const kind = requireAgentKind(agentKind);
      const { mode, ownerId } = requireLoginOptions(kind, rawOptions);
      const management = cloudManagementExecution();
      if (management && (kind !== 'codex' || mode !== 'device-code'))
        throwIpcError('INVALID_PARAMS', 'cloud login uses the codex device code');
      const sender = readController(event);
      const current = activeLoginOperations.get(kind);
      if (!management && current?.acceptingOwners && !current.settledFlag && current.mode === mode) {
        registerLoginOwner(kind, current, sender, ownerId);
        if (current.latestDeviceCodeProgress) {
          broadcast(MAKER_PUSH.AUTH_LOGIN_PROGRESS, current.latestDeviceCodeProgress);
        }
        return current.promise;
      }

      let settleOperation!: () => void;
      const activeOperation: ActiveLoginOperation = {
        mode,
        promise: null as unknown as Promise<AuthState>,
        settled: new Promise<void>((resolve) => {
          settleOperation = resolve;
        }),
        requiresDurableDisconnect: false,
        acceptingOwners: true,
        settledFlag: false,
        ownerIds: new Set(),
        hasUnmanagedOwner: false,
        ...(management
          ? {
              presentDeviceCode: (payload: CodexDeviceCodeProgressPayload) =>
                management.prompt({
                  kind: 'device',
                  url: payload.verificationUrl,
                  userCode: payload.userCode,
                  expiresAt: Date.now() + 15 * 60_000,
                }),
            }
          : {}),
      };
      management?.onCancel(() => void cancelLoginOperation(kind, activeOperation));
      registerLoginOwner(kind, activeOperation, sender, ownerId);
      if (current) current.acceptingOwners = false;
      activeLoginOperations.set(kind, activeOperation);
      const run = runLoginOperation(kind, mode, activeOperation).finally(() => {
        activeOperation.acceptingOwners = false;
        activeOperation.settledFlag = true;
        clearOperationOwners(activeOperation);
        if (activeLoginOperations.get(kind) === activeOperation) {
          activeLoginOperations.delete(kind);
        }
        settleOperation();
      });
      activeOperation.promise = run;
      return run;
    },
  );

  registry.handle(MAKER_INVOKE.AUTH_CANCEL_LOGIN, async (
    event,
    agentKind: unknown,
    rawOptions?: unknown,
  ): Promise<void> => {
    const kind = requireAgentKind(agentKind);
    const { releaseOwner, ownerId } = requireCancelOptions(rawOptions);
    if (releaseOwner) {
      if (kind !== 'codex') {
        throwIpcError('INVALID_PARAMS', 'owner release is only supported by codex');
      }
      const sender = readController(event);
      if (!sender) throwIpcError('INVALID_PARAMS', 'owner release requires an authenticated controller');
      const owner = removeLoginOwner(ownerId!, sender);
      if (!owner) return;
      const operation = owner.operation;
      if (
        operation.hasUnmanagedOwner ||
        operation.ownerIds.size > 0 ||
        operation.settledFlag ||
        activeLoginOperations.get(kind) !== operation
      ) {
        return;
      }
      await cancelLoginOperation(kind, operation);
      return;
    }

    clearOwnersForKind(kind);
    const activeOperation = activeLoginOperations.get(kind);
    if (!activeOperation) return;
    await cancelLoginOperation(kind, activeOperation);
  });

  registry.handle(MAKER_INVOKE.AUTH_LOGOUT, async (_e, agentKind: unknown, ownerScope: unknown): Promise<void> => {
    if (ownerScope !== undefined) {
      const scope = requireObject(ownerScope, 'ownerScope');
      const current = getActiveAppSession();
      if (isAppSessionBoundaryPending() || scope.dataOwnerId !== current.dataOwnerId || scope.ownerGeneration !== current.generation) {
        throwIpcError('INVALID_PARAMS', 'Provider owner changed');
      }
    }
    const kind = requireAgentKind(agentKind);
    const activeOperation = activeLoginOperations.get(kind);
    if (activeOperation) activeOperation.acceptingOwners = false;
    clearOwnersForKind(kind);
    const generation = beginMutation(kind);
    const capturedOwner = activeOwnerScopeKey();
    const isCurrent = (): boolean => isMutationCurrent(kind, generation)
      && !isAppSessionBoundaryPending() && activeOwnerScopeKey() === capturedOwner;
    const finalization = (async (): Promise<void> => {
      try {
        await maker.logoutAgent(kind);
      } catch (err) {
        throwIpcError('INTERNAL', err instanceof Error ? err.message : String(err));
      }
      if (!isCurrent()) return;
      if (kind === 'codex') await onCodexAuthChange?.(false, false, isCurrent);
      if (!isCurrent()) return;
      broadcast(MAKER_PUSH.AUTH_STATE_CHANGED, { agentKind: kind, authenticated: false });
    })();
    logoutFinalizations.set(kind, finalization);
    try {
      await finalization;
    } finally {
      if (logoutFinalizations.get(kind) === finalization) {
        logoutFinalizations.delete(kind);
      }
    }
  });
}

function supersededAuthState(): AuthState {
  return { authenticated: false, errorReason: 'auth_mutation_superseded' };
}

function cancelledAuthState(): AuthState {
  return { authenticated: false, errorReason: 'login_cancelled' };
}

function requireAgentKind(value: unknown): AgentKind {
  return requireEnum(value, AGENT_KINDS, 'agentKind');
}

function requireLoginOptions(
  agentKind: AgentKind,
  value: unknown,
): { mode: AgentLoginMode; ownerId?: string } {
  const options = value === undefined ? {} : requireObject(value, 'options');
  const mode = optionalEnum(options.mode, AGENT_LOGIN_MODES, 'login mode') ?? 'browser';
  if (agentKind !== 'codex' && mode !== 'browser') {
    throwIpcError('INVALID_PARAMS', 'This login mode is only supported by codex');
  }
  const ownerId = requireLoginOwnerId(options.ownerId);
  if (agentKind !== 'codex' && ownerId) {
    throwIpcError('INVALID_PARAMS', 'ownerId is only supported by codex');
  }
  return { mode, ownerId };
}

function requireCancelOptions(
  value: unknown,
): { releaseOwner: boolean; ownerId?: string } {
  if (value === undefined) return { releaseOwner: false };
  const options = requireObject(value, 'options');
  if (options.releaseOwner !== undefined && typeof options.releaseOwner !== 'boolean') {
    throwIpcError('INVALID_PARAMS', 'releaseOwner must be a boolean');
  }
  const releaseOwner = options.releaseOwner === true;
  const ownerId = requireLoginOwnerId(options.ownerId, releaseOwner);
  if (!releaseOwner && ownerId) {
    throwIpcError('INVALID_PARAMS', 'ownerId requires releaseOwner');
  }
  return { releaseOwner, ownerId };
}

function requireLoginOwnerId(value: unknown, required = false): string | undefined {
  if (value === undefined) {
    if (required) throwIpcError('INVALID_PARAMS', 'ownerId is required');
    return undefined;
  }
  if (typeof value !== 'string' || !LOGIN_OWNER_ID_PATTERN.test(value)) {
    throwIpcError('INVALID_PARAMS', 'ownerId must be a valid opaque login owner token');
  }
  return value;
}

function rendererSender(event: unknown): RendererSender | null {
  if (!event || typeof event !== 'object') return null;
  const sender = (event as { sender?: unknown }).sender;
  if (!sender || typeof sender !== 'object') return null;
  const id = (sender as { id?: unknown }).id;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) return null;
  const once = (sender as { once?: unknown }).once;
  const removeListener = (sender as { removeListener?: unknown }).removeListener;
  if (once !== undefined && typeof once !== 'function') return null;
  if (removeListener !== undefined && typeof removeListener !== 'function') return null;
  return sender as RendererSender;
}

function progressDetail(msg: string): string {
  if (msg.startsWith('stdout:')) return stripAnsi(msg.slice('stdout:'.length));
  if (msg.startsWith('stderr:')) return stripAnsi(msg.slice('stderr:'.length));
  return stripAnsi(msg);
}

function progressStream(msg: string): 'stdout' | 'stderr' | 'other' {
  if (msg.startsWith('stdout:')) return 'stdout';
  if (msg.startsWith('stderr:')) return 'stderr';
  return 'other';
}

function toLoginProgressPayload(
  agentKind: AgentKind,
  msg: string,
  mode: AgentLoginMode,
): Record<string, unknown> {
  if (msg.startsWith('stdout:')) {
    return { agentKind, phase: 'login-pending', mode, detail: progressDetail(msg).trim() };
  }
  if (msg.startsWith('stderr:')) {
    return { agentKind, phase: 'login-pending', mode, detail: progressDetail(msg).trim() };
  }
  return { agentKind, phase: stripAnsi(msg), mode };
}
