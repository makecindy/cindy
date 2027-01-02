import path from 'node:path';
import {
  createHookControlManager, type HookControlManagerDeps,
} from '../../desktop/src/main/hook-control/manager.js';
import { createSlackHookStore, type SlackHookStore } from '../../desktop/src/main/hook-control/store.js';
import { fetchOfficialGroupImage } from '../../desktop/src/main/hook-control/groupImageBridge.js';
import { projectOfficialTelegramStatus } from '../../desktop/src/main/hook-control/officialTelegramStatus.js';
import { resolveOfficialOwnerDisplayName } from '../../desktop/src/main/hook-control/providerRouting.js';
import { createHookTransport, type HookIdentityRejection } from '../../desktop/src/main/hook-control/transport.js';
import { createLogger } from '../../desktop/src/main/logger.js';
import type { SlackHookView, TelegramHookView } from '../../desktop/src/shared/hookControlIpc.js';
import { throwIpcError } from '../../desktop/src/main/utils/ipcValidate.js';
import { createHostWebSocketAgent, hostOutbound } from './outbound.mjs';
import { adoptPreviousOfficialAccount } from './official-account-identity.js';
import { createHostOfficialFeishuControl } from './official-feishu-control.js';
import { createHostOfficialDiscordControl } from './official-discord-control.js';
import { createOfficialPrefsSync } from './official-prefs-sync.js';
import {
  HOST_PREVIEW_OFFICIAL_SETTINGS_FILE, OFFICIAL_SETTINGS_FILE, prepareOfficialSettingsFile, verifyOfficialSettingsFile,
  type ImWriterAdmission,
} from './official-settings-file.js';

interface OfficialTelegramConnectionPorts extends Pick<HookControlManagerDeps,
  'agents' | 'deviceInfo' | 'getAuthToken' | 'getTelegramUrl' |
  'listAgentModels' | 'refreshAuthToken'> {
  ownerRoot: string;
  settingsFile?: string;
  admission?: ImWriterAdmission;
  getSlackUrl?(): string;
  getXUrl?(): string;
  openAuthorization?(provider: 'slack' | 'x', url: string): void;
  getFeishuUrl?(): string;
  getDiscordUrl?(): string;
  getWecomUrl?(): string;
  getDingtalkUrl?(): string;
  getTaptapUrl?(): string;
  accountFingerprint: string;
  previousAccountFingerprint?: string;
  isCurrent(): boolean;
  assertWritable(): void;
  onStatusChanged?(view: SlackHookView): void;
  createTransport?: HookControlManagerDeps['createTransport'];
  assemble?(store: SlackHookStore): Pick<HookControlManagerDeps, 'dispatcher' | 'listRecentSessions' | 'syncProjectWorkspaces'>;
}

const telegram = 'telegram' as const;
const unavailable = () => '';
const CONTROL_DEADLINE_MS = 30_000;
const UNPREPARED_STATUS: ReturnType<typeof projectOfficialTelegramStatus> = {
  enabled: false, status: 'disabled', bindingState: 'none', available: false,
};

export function createHostOfficialTelegramConnection(ports: OfficialTelegramConnectionPorts) {
  const logger = createLogger('host:official-telegram');
  const feishuLogger = createLogger('host:official-feishu');
  const discordLogger = createLogger('host:official-discord');
  const xLogger = createLogger('host:official-x');
  const wecomLogger = createLogger('host:official-wecom');
  const dingtalkLogger = createLogger('host:official-dingtalk');
  const taptapLogger = createLogger('host:official-taptap');
  const log = {
    info() {},
    warn() { logger.warn('Official Telegram operation failed'); },
  };
  const admission = ports.admission;
  const sharedSettings = Boolean(admission);
  const unadmittedExplicitFile = Boolean(ports.settingsFile) && !admission;
  let settingsReady = !sharedSettings && !unadmittedExplicitFile;
  let runtimeReady = false;
  let preparing: Promise<void> | null = null;
  let preparingEpoch: number | null = null;
  let activePause: Promise<void> | null = null;
  let closing: Promise<void> | null = null;
  let startWanted = false;
  let closed = false;
  const assertConnectionCurrent = () => {
    if (closed) throwIpcError('PRECONDITION_FAILED', 'Official IM connection is closed');
    if (!ports.isCurrent()) throwIpcError('NOT_FOUND', 'Account changed');
    admission?.assertCurrent();
  };
  const assertAdmitted = () => {
    assertConnectionCurrent();
    ports.assertWritable();
  };
  const assertCurrent = () => {
    assertAdmitted();
    if (!settingsReady) throwIpcError('PRECONDITION_FAILED', 'Official IM settings are not ready');
  };
  const settingsFile = ports.settingsFile ?? path.join(ports.ownerRoot,
    sharedSettings ? OFFICIAL_SETTINGS_FILE : HOST_PREVIEW_OFFICIAL_SETTINGS_FILE);
  let activated = false;
  let store!: SlackHookStore;
  let manager!: ReturnType<typeof createHookControlManager>;
  let listening = false;
  let identityRejection: HookIdentityRejection | null = null;
  let bindingCommandRunning = false;
  let attempt: { started: boolean; id: string | null; replacement: boolean } | null = null;
  let startEpoch = 0;
  const observers = new Set<() => void>();
  const notifyObservers = () => {
    for (const notify of observers) notify();
  };
  const hasRuntimeAdmission = () => {
    if (!listening) return false;
    if (!sharedSettings) return ports.isCurrent();
    try {
      assertAdmitted();
      return true;
    } catch {
      return false;
    }
  };
  const acceptsSharedFrame = () => {
    if (!sharedSettings) return true;
    if (!listening) return false;
    if (hasRuntimeAdmission()) return true;
    notifyObservers();
    return false;
  };
  function adoptPreviousAccount(assertCurrent: () => void) {
    const { previousAccountFingerprint: from, accountFingerprint: to, ownerRoot } = ports;
    if (!from || from === to) return;
    try {
      const adopted = adoptPreviousOfficialAccount({ ownerRoot, settingsFile, from, to, assertCurrent });
      if (adopted.settings || adopted.conversations || adopted.requests) logger.info('Adopted the previous official IM account records', adopted);
    } catch (error) {
      logger.warn('Official IM stays off until the previous account records can be adopted', {
        code: (error as NodeJS.ErrnoException)?.code ?? 'UNKNOWN',
      });
      throw error;
    }
  }
  const prefs = createOfficialPrefsSync({
    store: () => store, manager: () => manager, isListening: () => listening && ports.isCurrent(),
    assertAdmitted, assertCurrent, warn: log.warn,
  });
  let feishu: ReturnType<typeof createHostOfficialFeishuControl> | undefined;
  let discord: ReturnType<typeof createHostOfficialDiscordControl> | undefined;
  function initializeRuntime() {
    store = createSlackHookStore({
      filePath: settingsFile,
      ...(sharedSettings && { assertWritable: assertAdmitted }),
      defaultUrl: ports.getSlackUrl ?? unavailable,
      getAccountFingerprint: () => ports.accountFingerprint,
      log,
    });
    manager = createHookControlManager({
      ...ports,
      ...ports.assemble?.(store),
      getAccountFingerprint: () => ports.accountFingerprint,
      store,
      log,
      resolveTelegramDispatcher: (url, options) => hostOutbound.resolveOutboundDispatcher(url, options),
      getXUrl: ports.getXUrl ?? unavailable,
      openExternalUrl: url => ports.openAuthorization?.('slack', url),
      openXUrl: url => ports.openAuthorization?.('x', url),
      getFeishuUrl: ports.getFeishuUrl ?? unavailable,
      explicitFeishuBinding: true,
      getDiscordUrl: ports.getDiscordUrl ?? unavailable,
      explicitDiscordBinding: true,
      getWecomUrl: ports.getWecomUrl ?? unavailable,
      explicitWecomBinding: true,
      getDingtalkUrl: ports.getDingtalkUrl ?? unavailable,
      explicitDingtalkBinding: true,
      getTaptapUrl: ports.getTaptapUrl ?? unavailable,
      accountInitiallyActive: false,
      isAvailable: hasRuntimeAdmission,
      hasRuntimeAdmission,
      createTransport: options => {
        const guarded = {
          ...options,
          onMessage(message: Parameters<typeof options.onMessage>[0], send: Parameters<typeof options.onMessage>[1]) {
            if (acceptsSharedFrame()) options.onMessage(message, send);
          },
          onWelcome(payload: Parameters<NonNullable<typeof options.onWelcome>>[0]) {
            if (acceptsSharedFrame()) options.onWelcome?.(payload);
          },
          onIdentityRejected(failure: Parameters<NonNullable<typeof options.onIdentityRejected>>[0]) {
            if (acceptsSharedFrame()) options.onIdentityRejected?.(failure);
          },
        };
        return ports.createTransport
          ? ports.createTransport(guarded)
          : createHookTransport(guarded, { resolveOutboundAgent: createHostWebSocketAgent });
      },
      onProviderIdentityRejected(provider, failure) {
        if (provider === 'x') {
          xLogger.warn('Official X device identity rejected', failure);
        } else if (provider === 'discord') {
          discord?.rejectIdentity(failure);
        } else if (provider === 'wecom') {
          wecomLogger.warn('Official WeCom device identity rejected', failure);
        } else if (provider === 'dingtalk') {
          dingtalkLogger.warn('Official DingTalk device identity rejected', failure);
        } else if (provider === 'taptap') {
          taptapLogger.warn('Official TapTap device identity rejected', failure);
        } else if (provider === 'feishu') {
          feishu?.rejectIdentity(failure);
          feishuLogger.warn('Official Feishu device identity rejected', failure);
        } else if (provider === telegram) {
          identityRejection = failure;
          logger.warn('Official Telegram device identity rejected', failure);
        }
      },
      onHookReadyForPrefsMirror: provider => prefs.ready(provider),
      notifyPrefs: view => { if (view.bound) prefs.received('slack', view.prefs); },
      notifyProviderPrefs: view => { if (view.bound) prefs.received(view.provider, view.prefs); },
      notifyStatus({ telegram: view, discord: discordView }) {
        feishu?.notify();
        discord?.notify(discordView);
        if (!hasRuntimeAdmission()) {
          notifyObservers();
          return;
        }
        if (view.status === 'connected') identityRejection = null;
        const current = attempt;
        if (current && view.binding?.state === 'pending' && view.binding.attemptId === null) {
          current.started = true;
        }
        if (current?.started && view.binding?.attemptId) {
          current.id ??= view.binding.attemptId;
          if (current.id === view.binding.attemptId && view.binding.state === 'awaiting_confirmation' &&
              !current.replacement) {
            current.replacement = true;
            queueMicrotask(() => {
              try {
                if (listening && ports.isCurrent() && manager.snapshot().telegram.binding?.attemptId === current.id) {
                  admission?.assertCurrent();
                  manager.providerBindCancel(telegram);
                }
              } catch { log.warn(); }
            });
          }
        }
        if (!bindingCommandRunning && view.binding?.state !== 'pending' && view.binding?.state !== 'awaiting_confirmation') {
          attempt = null;
        }
        if (!bindingCommandRunning && view.enabled &&
            (view.binding?.state === 'expired' || view.binding?.state === 'failed' || view.binding?.state === 'denied')) {
          try {
            admission?.assertCurrent();
            manager.setProviderEnabled(telegram, false);
          } catch { log.warn(); }
        }
        notifyObservers();
        if (admission && hasRuntimeAdmission()) ports.onStatusChanged?.(manager.snapshot());
      },
    });
    feishu = createHostOfficialFeishuControl({
      manager, assertCurrent, isListening: () => listening, getUrl: ports.getFeishuUrl ?? unavailable,
      report: failure => feishuLogger.warn('Official Feishu admission failed', failure),
    });
    discord = createHostOfficialDiscordControl({
      manager, assertCurrent, isListening: () => listening, getUrl: ports.getDiscordUrl ?? unavailable,
      report: failure => discordLogger.warn('Official Discord admission failed', failure),
    });
    runtimeReady = true;
  }
  if (settingsReady) initializeRuntime();
  const snapshot = () => manager.snapshot().telegram;

  async function waitForBinding(signal: AbortSignal, ready: (view: TelegramHookView) => boolean) {
    return new Promise<TelegramHookView>((resolve, reject) => {
      const cleanup = () => {
        observers.delete(check);
        signal.removeEventListener('abort', check);
      };
      function check() {
        try {
          assertCurrent();
          if (!listening) throwIpcError('PRECONDITION_FAILED', 'Official Telegram is paused');
          if (signal.aborted) throwIpcError('PRECONDITION_FAILED', 'Official Telegram response timed out');
          const view = snapshot();
          if (view.status === 'standby' || view.status === 'error' ||
              (view.status === 'connected' && !view.available && !view.capabilityPending)) {
            throwIpcError('PRECONDITION_FAILED', 'Official Telegram connection was rejected');
          }
          if (!ready(view)) return;
          cleanup();
          resolve(view);
        } catch (error) {
          cleanup();
          reject(error);
        }
      }
      observers.add(check);
      signal.addEventListener('abort', check, { once: true });
      check();
    });
  }

  function cancelBinding() {
    const id = attempt?.id;
    if (id === null || id === undefined || snapshot().binding?.attemptId !== id) return false;
    return manager.providerBindCancel(telegram);
  }

  async function connect() {
    if (bindingCommandRunning || attempt) throwIpcError('PRECONDITION_FAILED', 'A binding attempt is already in progress');
    if (!ports.getTelegramUrl()) throwIpcError('PRECONDITION_FAILED', 'Official Telegram is unavailable in this region');
    if (snapshot().binding?.state === 'confirmed') {
      throwIpcError('PRECONDITION_FAILED', 'Official Telegram already has a binding');
    }
    identityRejection = null;
    const signal = AbortSignal.timeout(CONTROL_DEADLINE_MS);
    const enabled = snapshot().enabled;
    const current = { started: false, id: null as string | null, replacement: false };
    bindingCommandRunning = true;
    try {
      if (enabled) await waitForBinding(signal, view => !view.enabled || manager.providerBindingIsCurrent(telegram));
      assertCurrent();
      const before = snapshot();
      if (before.binding?.state === 'confirmed' || before.binding?.state === 'pending' ||
          before.binding?.state === 'awaiting_confirmation') {
        throwIpcError('PRECONDITION_FAILED', 'Official Telegram already has a binding or authorization in progress');
      }
      attempt = current;
      if (!before.enabled) manager.setProviderEnabled(telegram, true);
      else if (!manager.providerBindingIsCurrent(telegram) || !manager.providerBindStart(telegram)) {
        throwIpcError('PRECONDITION_FAILED', 'Official Telegram binding could not start');
      }
      const view = await waitForBinding(signal, next => current.replacement ||
        (!current.started && next.binding?.state === 'confirmed') || next.binding?.state === 'failed' ||
        Boolean(current.started && current.id));
      assertCurrent();
      if (current.replacement) {
        throwIpcError('PRECONDITION_FAILED', 'Official Telegram requested replacement confirmation');
      }
      if (!current.started && view.binding?.state === 'confirmed') {
        throwIpcError('PRECONDITION_FAILED', 'Official Telegram already has a binding');
      }
      const expiresAt = view.binding?.expiresAt;
      const link = manager.providerActionUrl(telegram, 'connect');
      if (view.binding?.state !== 'pending' || current.id !== view.binding.attemptId ||
          !link || expiresAt == null || expiresAt <= Date.now()) {
        throwIpcError('PRECONDITION_FAILED', 'Official Telegram binding was rejected');
      }
      return { link, expiresAt };
    } catch (error) {
      try {
        assertCurrent();
        cancelBinding();
      } catch {
        log.warn();
      } finally {
        attempt = null;
        try {
          admission?.assertCurrent();
          if (snapshot().binding?.state !== 'confirmed') manager.setProviderEnabled(telegram, false);
        } catch {
          log.warn();
        }
      }
      throw error;
    } finally {
      bindingCommandRunning = false;
    }
  }

  function activate() {
    if (listening || !ports.isCurrent()) return;
    try {
      assertAdmitted();
    } catch { return; }
    listening = true;
    try {
      const config = store.get();
      if (!sharedSettings) {
        feishu?.prepareStart(Boolean(config.feishuBindingsCache?.length || config.feishuBindingCache));
        discord?.prepareStart(Boolean(config.discordBindingCache));
      }
      manager.activateAccount();
      activated = true;
    } catch {
      listening = false;
      log.warn();
      void manager.deactivateAccount().catch(() => log.warn());
    }
  }

  function stopIngressState() {
    startWanted = false;
    listening = false;
    startEpoch += 1;
    try { feishu?.stop(); } catch { log.warn(); }
    try { discord?.stop(); } catch { log.warn(); }
    prefs.stop();
    attempt = null;
    notifyObservers();
  }

  return {
    inboxScope() {
      if (!activated || !runtimeReady || !settingsReady || path.dirname(settingsFile) !== ports.ownerRoot) return null;
      try { assertConnectionCurrent(); } catch { return null; }
      return { root: ports.ownerRoot, settingsFile: path.basename(settingsFile), fingerprint: ports.accountFingerprint };
    },
    async control(action: string, bindingId?: unknown) {
      assertCurrent();
      switch (action) {
        case 'official-list': {
          const view = snapshot();
          return {
            ...projectOfficialTelegramStatus(view),
            bindingId: view.binding?.state === 'confirmed' ? view.binding.bindingId : null,
            ...(identityRejection && { rejection: identityRejection }),
          };
        }
        case 'official-connect':
          return connect();
        case 'official-cancel':
          return { cancelled: cancelBinding() };
        case 'official-offline':
          manager.setProviderEnabled(telegram, false);
          return projectOfficialTelegramStatus(snapshot());
        case 'official-online': {
          const current = snapshot();
          if (current.binding?.state !== 'confirmed') {
            throwIpcError('PRECONDITION_FAILED', 'Connect and authenticate official Telegram first');
          }
          if (!current.enabled || identityRejection) {
            if (!current.enabled) store.setProviderEnabled(telegram, true);
            identityRejection = null;
            manager.sync();
          }
          return projectOfficialTelegramStatus(snapshot());
        }
        case 'official-remove': {
          if (typeof bindingId !== 'string' || !bindingId || bindingId.length > 128 || !manager.providerBindingIsCurrent(telegram) ||
              !manager.providerBindRevoke(telegram, bindingId)) {
            throwIpcError('PRECONDITION_FAILED', 'Official Telegram binding changed or is unavailable');
          }
          const view = await waitForBinding(AbortSignal.timeout(CONTROL_DEADLINE_MS),
            next => next.binding?.state !== 'confirmed' || next.binding.bindingId !== bindingId);
          return projectOfficialTelegramStatus(view);
        }
        default:
          throwIpcError('INVALID_PARAMS', 'Unknown official Telegram operation');
      }
    },
    hasFeishuConnection: () => feishu?.hasConnection() === true,
    feishuControl: (action: string, value: unknown) => {
      assertCurrent();
      return feishu!.control(action, value);
    },
    discordControl: (action: string, value: unknown) => {
      assertCurrent();
      return discord!.control(action, value);
    },
    status: () => (runtimeReady && !closed ? projectOfficialTelegramStatus(snapshot()) : UNPREPARED_STATUS),
    syncSharedPrefs: (assertRequest?: () => void) => prefs.syncShared(assertRequest),
    officialSettings() {
      assertCurrent();
      return { store, manager, assertCurrent };
    },
    ownerDisplayName: (externalKey: string): string | null =>
      listening && ports.isCurrent()
        ? resolveOfficialOwnerDisplayName(manager.snapshot(), externalKey)
        : null,
    projectsChanged(
      { mappingChanged, releasedNames }: { mappingChanged: boolean; releasedNames: readonly string[] },
      options?: { notify?: boolean },
    ) {
      assertCurrent();
      prefs.projectsChanged(releasedNames);
      if (mappingChanged && options?.notify !== false) manager.refreshHello();
    },
    async readGroupImage(lane: { provider: string }, downloadToken: string) {
      assertCurrent();
      const binding = snapshot().binding;
      if (!manager.providerBindingIsCurrent(telegram) || binding?.state !== 'confirmed' ||
          lane.provider !== `telegram:${binding.principalId}`) return null;
      const isSameBinding = () => {
        const current = snapshot().binding;
        return manager.providerBindingIsCurrent(telegram) && current?.state === 'confirmed' &&
          current.bindingId === binding.bindingId && current.principalId === binding.principalId;
      };
      const token = await ports.getAuthToken();
      assertCurrent();
      if (!token || !isSameBinding()) return null;
      const bytes = await fetchOfficialGroupImage(ports.getTelegramUrl(), token, downloadToken,
        (url, init) => hostOutbound.outboundFetch(String(url), init));
      assertCurrent();
      return isSameBinding() ? bytes : null;
    },
    start() {
      if (closed) return;
      startWanted = true;
      if (settingsReady) {
        activate();
        return;
      }
      if (!admission) return;
      const epoch = startEpoch;
      if (preparing && preparingEpoch === epoch) return;
      const previousPreparation = preparing;
      const startupAdmission = { assertCurrent: () => {
        assertAdmitted();
        if (!startWanted || epoch !== startEpoch) {
          throwIpcError('PRECONDITION_FAILED', 'Official IM connection is paused');
        }
      } };
      const runPreparation = (previousPreparation ?? Promise.resolve()).then(async () => {
        if (closed || !startWanted || epoch !== startEpoch || settingsReady) return;
        const file = ports.settingsFile
          ? await verifyOfficialSettingsFile(ports.settingsFile, startupAdmission).then(safe => (safe ? ports.settingsFile : null))
          : await prepareOfficialSettingsFile(ports.ownerRoot, startupAdmission, logger);
        if (closed || !startWanted || epoch !== startEpoch) return;
        if (file !== settingsFile) {
          logger.warn('Official IM settings file was refused');
          return;
        }
        startupAdmission.assertCurrent();
        if (!runtimeReady) {
          adoptPreviousAccount(startupAdmission.assertCurrent);
          initializeRuntime();
        }
        settingsReady = true;
        activate();
      }).catch(() => log.warn()).finally(() => {
        if (preparing === runPreparation) {
          preparing = null;
          preparingEpoch = null;
        }
      });
      preparing = runPreparation;
      preparingEpoch = epoch;
    },
    preparation: () => preparing ?? Promise.resolve(),
    pause() {
      if (closing) return closing;
      stopIngressState();
      const pendingPause = activePause;
      const pendingPrep = preparing;
      const pendingPrefs = prefs.pending();
      const deactivate = runtimeReady ? manager.deactivateAccount() : Promise.resolve();
      const drain = (async () => {
        try {
          await deactivate;
        } finally {
          await Promise.allSettled([pendingPause, pendingPrep, ...pendingPrefs]);
        }
      })();
      const settledPause = drain.then(() => undefined, () => undefined);
      activePause = settledPause;
      void settledPause.finally(() => {
        if (activePause === settledPause) activePause = null;
      });
      return drain;
    },
    close() {
      if (closing) return closing;
      closed = true;
      stopIngressState();
      const pendingPause = activePause;
      const pendingPrep = preparing;
      const pendingPrefs = prefs.pending();
      if (runtimeReady) manager.dispose();
      closing = Promise.allSettled([
        pendingPause,
        pendingPrep,
        ...pendingPrefs,
      ]).then(() => undefined);
      return closing;
    },
  };
}
