import { useEffect, useMemo, useRef } from 'react';
import { Alert } from 'react-native';
import { randomUUID } from 'expo-crypto';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { useTranslation } from 'react-i18next';
import {
  recoverForkRequest, shouldForgetForkRequest,
  type ForkRequest, type ForkTarget, type ForkOutcome, type ForkClientReceipt,
} from '@cindy/maker-shared/fork-request';
import { remoteAgentErrorCode } from '@cindy/device-link';
import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import type { RemoteSession } from '@/session/types';
import type { MobileMessageDraft } from './MessageRenderer';
import { appNotRunningI18nKey } from '@/device-link/appNotRunningCopy';
import { formatRemoteError } from '@/device-link/remoteStatus';
import { inputProjectionErrorI18nKey } from './inputProjectionError';
import { remoteActionErrorI18nKey } from './agentErrorI18n';
import { hasComposerDraftForFork } from './composerDraftStore';
import { hasQuoteDraftForFork } from './chatQuoteStore';

export function useForkRecovery(input: {
  scope: string; storageScope: string; sessionId: string; maker: MobileMakerTransport;
  setPickerOpen(open: boolean): void;
  onBusy(clientId: string | null): void;
  onError(message: string): void;
  onComplete(session: RemoteSession, draft: MobileMessageDraft | undefined, outcome?: ForkOutcome): void;
}) {
  const { t } = useTranslation();
  const current = useRef(input);
  current.current = input;
  const tRef = useRef(t);
  tRef.current = t;
  const active = useRef<string | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const request = useRef<{ scope: string; value: ForkRequest } | undefined>(undefined);
  const selection = useRef<{ scope: string; clientId: string; draft?: MobileMessageDraft;
    owner: ReturnType<typeof getMobileAuthOwner> } | undefined>(undefined);
  const pickedTarget = useRef<ForkTarget | undefined>(undefined);
  return useMemo(() => {
    const run = async (clientId: string, draft?: MobileMessageDraft, target?: ForkTarget, checkOnly = false) => {
      const captured = current.current;
      if (active.current === captured.scope) return;
      const translate = tRef.current;
      const owner = getMobileAuthOwner();
      const isCurrent = () => alive.current && current.current.scope === captured.scope && isMobileAuthOwnerCurrent(owner);
      const storageKey = `cindy.fork-request.v1:${JSON.stringify([owner.accountKey, captured.storageScope, clientId])}`;
      active.current = captured.scope;
      captured.onBusy(clientId);
      const choose = () => {
        if (!isCurrent()) return;
        selection.current = { scope: captured.scope, clientId, draft, owner };
        pickedTarget.current = undefined;
        captured.setPickerOpen(true);
      };
      const forget = async (finished: ForkRequest) => {
        if (!isCurrent()) return;
        try {
          if (JSON.parse(await AsyncStorage.getItem(storageKey) ?? 'null')?.requestId === finished.requestId) await AsyncStorage.removeItem(storageKey);
        } catch { }
        if (!isCurrent()) return;
        if (request.current?.value.requestId === finished.requestId) request.current = undefined;
      };
      const recover = (pending: boolean, supported: boolean, failedTarget?: ForkTarget, historyUnavailable = true, error?: unknown) => {
        if (!isCurrent()) return;
        const unconfirmed = request.current?.scope === captured.scope;
        const appNotRunningKey = pending ? null : appNotRunningI18nKey(error);
        Alert.alert(translate(pending ? 'session.forkRecovery.pendingTitle' : failedTarget || !historyUnavailable ? 'session.forkRecovery.choose' : 'session.forkRecovery.unavailableTitle'),
          translate(appNotRunningKey ?? (pending ? 'session.forkRecovery.pendingDescription' : failedTarget ? 'session.forkRecovery.handoffDescription' : historyUnavailable ? 'session.forkRecovery.unavailableDescription' : 'session.screen.createFailedDefault')), [
            { text: translate('session.screen.forkCancel'), style: 'cancel' },
            { text: translate(pending ? 'session.forkRecovery.check' : 'session.forkRecovery.retry'),
              onPress: () => { if (isCurrent()) void run(clientId, draft, unconfirmed ? undefined : failedTarget, pending || unconfirmed); } },
            { text: translate(supported ? 'session.forkRecovery.choose' : 'session.forkRecovery.update'),
              onPress: supported ? choose : () => captured.onError(translate('session.forkRecovery.update')) },
          ]);
      };
      try {
        let caps: { forkRequestVersion?: number; historyHandoff?: boolean } = {};
        try { caps = await captured.maker.getForkCapabilities(); }
        catch (error) {
          if (!/INVALID_PARAMS|CHANNEL_NOT_ALLOWED|UNSUPPORTED_CAPABILITY/.test(formatRemoteError(error))) throw error;
        }
        if (!isCurrent()) return;
        if (caps.forkRequestVersion !== 1) {
          const saved = await AsyncStorage.getItem(storageKey);
          if (!isCurrent()) return;
          if (target || checkOnly || saved || request.current?.scope === captured.scope) { captured.onError(translate('session.forkRecovery.update')); return; }
          try {
            const session = await captured.maker.fork(captured.sessionId, clientId);
            if (isCurrent()) captured.onComplete(session, draft);
          }
          catch (error) {
            if (!remoteAgentErrorCode(formatRemoteError(error))) throw error;
            recover(false, false, undefined, true, error);
          }
          return;
        }
        if (!request.current || request.current.scope !== captured.scope
          || request.current.value.messageClientId !== clientId || target) {
          const saved = target ? null : await AsyncStorage.getItem(storageKey);
          if (!isCurrent()) return;
          let value: ForkRequest;
          if (saved) {
            if (saved.length > 8192) throw new Error(translate('session.forkRecovery.pendingDescription'));
            value = JSON.parse(saved) as ForkRequest;
            if (value.version !== 1 || value.sourceSessionId !== captured.sessionId || value.messageClientId !== clientId || !value.requestId) {
              throw new Error(translate('session.forkRecovery.pendingDescription'));
            }
          } else value = { version: 1, action: 'create', requestId: randomUUID(),
            sourceSessionId: captured.sessionId, messageClientId: clientId, ...(target ? { target } : {}) };
          await AsyncStorage.setItem(storageKey, JSON.stringify(value));
          if (!isCurrent()) return;
          request.current = { scope: captured.scope, value };
        }
        const value = { ...request.current.value, action: checkOnly ? 'status' as const : request.current.value.action };
        if (value.action === 'create') {
          const pending = { ...value, action: 'status' as const };
          await AsyncStorage.setItem(storageKey, JSON.stringify(pending));
          if (!isCurrent()) return;
          request.current = { scope: captured.scope, value: pending };
        }
        let receipt: ForkClientReceipt<RemoteSession>;
        try {
          receipt = await recoverForkRequest(value, async attempt => {
            if (!isCurrent()) throw new Error('[PRECONDITION_FAILED] Fork source changed');
            return captured.maker.requestFork(attempt);
          });
        } catch (error) {
          if (!isCurrent()) return;
          if (shouldForgetForkRequest(value.action, error)) await forget(value);
          if (!isCurrent()) return;
          if (value.action !== 'create' || !remoteAgentErrorCode(formatRemoteError(error))) throw error;
          recover(false, caps.historyHandoff === true, value.target, true, error);
          return;
        }
        if (!isCurrent()) return;
        if (receipt.state === 'complete' && receipt.session) {
          const keys = await AsyncStorage.getAllKeys();
          if (!isCurrent()) return;
          const id = receipt.session.id;
          if (hasComposerDraftForFork(id, keys) || hasQuoteDraftForFork(id, keys)) {
            const result = receipt.outcome === 'native' ? 'session.forkRecovery.nativeSuccess'
              : receipt.outcome === 'history-handoff' ? 'session.forkRecovery.handoffSuccess'
              : 'message.renderer.statusCompleted';
            Alert.alert(translate('session.menu.fork'), translate(result));
          } else {
            captured.onComplete(receipt.session, draft, receipt.outcome);
          }
          try {
            await forget(value);
          } catch { }
        } else if (receipt.state === 'failed' || receipt.state === 'not-sent') {
          await forget(value);
          if (!isCurrent()) return;
          if (receipt.failure && !value.target && !remoteAgentErrorCode(formatRemoteError(receipt.failure))) throw receipt.failure;
          recover(false, caps.historyHandoff === true, target, Boolean(receipt.failure), receipt.failure);
        } else {
          recover(true, caps.historyHandoff === true);
        }
      } catch (error) {
        if (isCurrent()) {
          const message = formatRemoteError(error);
          const key = inputProjectionErrorI18nKey(message) ?? remoteActionErrorI18nKey(message);
          captured.onError(key ? translate(key) : message);
        }
      } finally {
        if (active.current === captured.scope) active.current = null;
        if (isCurrent()) captured.onBusy(null);
      }
    };
    return {
      run,
      pick(target: ForkTarget): boolean {
        const pending = selection.current;
        if (!alive.current || !pending || pending.scope !== current.current.scope || !isMobileAuthOwnerCurrent(pending.owner)) return false;
        pickedTarget.current = target;
        current.current.setPickerOpen(false);
        return true;
      },
      pickerClosed() {
        const pending = selection.current;
        const target = pickedTarget.current;
        pickedTarget.current = undefined;
        if (!target || !pending || !alive.current || pending.scope !== current.current.scope || !isMobileAuthOwnerCurrent(pending.owner)) return;
        const translate = tRef.current;
        Alert.alert(translate('session.forkRecovery.choose'), translate('session.forkRecovery.handoffDescription'), [
          { text: translate('session.screen.forkCancel'), style: 'cancel' },
          { text: translate('session.forkRecovery.continue'), onPress: () => {
            if (alive.current && current.current.scope === pending.scope && isMobileAuthOwnerCurrent(pending.owner)) void run(pending.clientId, pending.draft, target);
          } },
        ]);
      },
    };
  }, []);
}
