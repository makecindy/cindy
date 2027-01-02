import { useCallback, useRef, useState } from 'react';
import { Alert, AppState } from 'react-native';
import { useFocusEffect, useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import {
  isSharedTaskPeer,
  resolveRemoteText,
  type RemoteCollectionDescriptor,
  type RemoteResource,
  type RemoteResourceLink,
} from '@cindy/device-link';
import { useAuth } from '@/auth/AuthContext';
import { useDeviceLinkPeerConnection } from '@/device-link/deviceLinkStateStore';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import {
  loadRemoteResourceManifest,
  getRemoteResource,
  invokeRemoteResourceAction,
} from '@/device-link/remoteResources';
import { humanizeRemoteError } from '@/device-link/remoteStatus';
import { startFocusedTopicSubscription } from '@/device-link/focusedTopicSubscription';

export function sessionResourceInputBlocked(
  resources: readonly RemoteResource[],
): boolean {
  return resources.some((resource) =>
    resource.blocks?.some(
      (block) =>
        block.primitive === 'session-controls' &&
        (block.data as { input?: unknown } | undefined)?.input !== 'available',
    ),
  );
}

interface Snapshot {
  binding: string;
  scope: string;
  resources: RemoteResource[];
  failed: boolean;
  known: boolean;
  stale?: boolean;
}

export function useSessionResourceCards(
  deviceId: string,
  deviceName: string,
  sessionId: string,
  source: string | null | undefined,
  running: boolean,
) {
  const router = useRouter();
  const {
    invoke,
    subscribe,
    unsubscribe,
    onRemoteResourceChanged,
  } = useDeviceLinkActions();
  const peer = useDeviceLinkPeerConnection(deviceId);
  const status = peer.online ? 'online' : 'stopped';
  const targetConnection = useRef({ epoch: peer.connectionEpoch, online: peer.online, generation: 0 });
  if (targetConnection.current.epoch !== peer.connectionEpoch || targetConnection.current.online !== peer.online) {
    targetConnection.current = {
      epoch: peer.connectionEpoch,
      online: peer.online,
      generation: targetConnection.current.generation + 1,
    };
  }
  const connectionEpoch = targetConnection.current.generation;
  const { accountGeneration } = useAuth();
  const { t, i18n } = useTranslation();
  const binding = JSON.stringify([
    accountGeneration,
    deviceId,
    sessionId,
    source,
    i18n.language,
  ]);
  const scope = JSON.stringify([binding, connectionEpoch, status]);
  const current = useRef(scope);
  const visit = useRef(0);
  current.current = scope;
  const refresh = useRef<() => void>(() => undefined);
  const [state, setState] = useState<Snapshot>();
  const [pending, setPending] = useState<{ binding: string; id: string }>();
  const request = useRef<{ binding: string } | null>(null);
  useFocusEffect(
    useCallback(() => {
      if (!deviceId || isSharedTaskPeer(deviceId) || !sessionId || !source || status !== 'online') return;
      let disposed = false;
      let reading = false;
      let dirty = false;
      let generation = 0;
      let collections: RemoteCollectionDescriptor[] | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let pollTimer: ReturnType<typeof setTimeout> | undefined;
      let consecutiveFailures = 0;
      const clearPoll = () => {
        if (pollTimer !== undefined) {
          clearTimeout(pollTimer);
          pollTimer = undefined;
        }
      };
      const armPoll = () => {
        clearPoll();
        if (!valid()) return;
        if (collections && collections.length === 0 && consecutiveFailures === 0) return;
        const delayMs = consecutiveFailures > 0
          ? Math.min(60_000, 5_000 * (2 ** Math.min(consecutiveFailures - 1, 4)))
          : 60_000;
        pollTimer = setTimeout(() => {
          pollTimer = undefined;
          if (!valid()) return;
          if (!collections || collections.length > 0) schedule(false);
        }, delayMs);
      };
      const valid = () =>
        !disposed &&
        current.current === scope &&
        AppState.currentState === 'active';
      const load = async () => {
        if (!valid() || reading) return;
        clearPoll();
        reading = true;
        dirty = false;
        const expected = generation;
        try {
          collections ??=
            (
              await loadRemoteResourceManifest(
                invoke,
                { deviceId, deviceName },
                i18n.language,
              )
            )?.collections
              .filter((item) => item.placement === 'session:' + source)
              .slice(0, 4) ?? [];
          if (!valid()) return;
          const results = await Promise.allSettled(
            collections.map((item) =>
              getRemoteResource(
                invoke,
                { deviceId, deviceName },
                {
                  collectionId: item.id,
                  kind: item.resourceKind,
                  id: sessionId,
                },
                i18n.language,
              ),
            ),
          );
          if (results.some((result) => result.status === 'rejected'))
            throw new Error('resource read failed');
          const resources = results.flatMap((result) =>
            result.status === 'fulfilled' ? [result.value] : [],
          );
          consecutiveFailures = 0;
          if (valid() && expected === generation)
            setState({
              binding,
              scope,
              resources,
              failed: false,
              known: collections.length > 0,
            });
        } catch {
          consecutiveFailures += 1;
          if (valid() && expected === generation)
            setState((previous) => ({
              binding,
              scope,
              resources:
                previous?.binding === binding ? previous.resources : [],
              failed: true,
              known:
                !!collections?.length ||
                (previous?.binding === binding && previous.known),
            }));
        } finally {
          reading = false;
          if (valid()) {
            if (dirty) schedule(false);
            else armPoll();
          }
        }
      };
      const schedule = (invalidate = true, blockInput = false) => {
        if (!valid()) return;
        if (invalidate) {
          generation += 1;
          setState((previous) =>
            previous?.binding === binding
              ? {
                  ...previous,
                  stale: true,
                  scope: blockInput ? '' : previous.scope,
                }
              : previous,
          );
        }
        if (reading) {
          if (invalidate) dirty = true;
          return;
        }
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = undefined;
          void load();
        }, 150);
      };
      refresh.current = () => schedule(true, true);
      void load();
      const stop = startFocusedTopicSubscription({
        deviceId,
        owner: 'session-resources:' + sessionId,
        topic: 'sessions',
        subscribe,
        unsubscribe,
      });
      const off = onRemoteResourceChanged((changedDevice, payload) => {
        if (
          changedDevice === deviceId &&
          collections?.some((item) => item.id === payload.collectionId) &&
          (!payload.resourceRefs?.length ||
            payload.resourceRefs.some(
              (ref) =>
                ref.id === sessionId &&
                collections?.some((item) => item.resourceKind === ref.kind),
            ))
        )
          schedule();
      });
      const app = AppState.addEventListener('change', (next) => {
        generation += 1;
        if (next === 'background') visit.current += 1;
        if (next === 'active') {
          consecutiveFailures = 0;
          schedule(true, true);
        } else {
          clearPoll();
          setState((previous) =>
            previous?.binding === binding
              ? { ...previous, scope: '' }
              : previous,
          );
        }
      });
      return () => {
        disposed = true;
        generation += 1;
        refresh.current = () => undefined;
        if (timer) clearTimeout(timer);
        clearPoll();
        app.remove();
        off();
        stop();
      };
    }, [
      binding,
      scope,
      deviceId,
      deviceName,
      sessionId,
      source,
      status,
      invoke,
      subscribe,
      unsubscribe,
      onRemoteResourceChanged,
      i18n.language,
    ]),
  );

  const visible = state?.binding === binding ? state : undefined;
  const fresh =
    visible?.scope === scope &&
    status === 'online' &&
    !visible.failed &&
    !visible.stale;
  const pendingId = pending?.binding === binding ? pending.id : null;
  const latest = useRef({ visible, fresh });
  latest.current = { visible, fresh };
  const focused = useRef(false);
  useFocusEffect(
    useCallback(() => {
      focused.current = true;
      return () => {
        focused.current = false;
        visit.current += 1;
      };
    }, [scope]),
  );
  const isCurrentCard = (resource: RemoteResource) =>
    focused.current &&
    AppState.currentState === 'active' &&
    current.current === scope &&
    latest.current.fresh &&
    latest.current.visible?.resources.includes(resource);
  const act = async (resource: RemoteResource, actionId: string) => {
    const action = resource.actions?.find(
      (item) => item.id === actionId && !item.disabled,
    );
    if (
      !isCurrentCard(resource) ||
      request.current?.binding === binding ||
      !action
    )
      return;
    const token = { binding };
    const startedIn = visit.current;
    let dispatched = false;
    request.current = token;
    setPending({ binding, id: actionId });
    try {
      if (action.confirmation) {
        const confirmation = action.confirmation;
        const accepted = await new Promise<boolean>((resolve) =>
          Alert.alert(
            resolveRemoteText(confirmation.title, i18n.language),
            confirmation.body
              ? resolveRemoteText(confirmation.body, i18n.language)
              : undefined,
            [
              {
                text: t('session.common.cancel'),
                style: 'cancel',
                onPress: () => resolve(false),
              },
              {
                text: resolveRemoteText(
                  confirmation.confirmLabel ?? action.label,
                  i18n.language,
                ),
                style:
                  action.tone === 'destructive' ? 'destructive' : 'default',
                onPress: () => resolve(true),
              },
            ],
            { cancelable: true, onDismiss: () => resolve(false) },
          ),
        );
        if (
          !accepted ||
          visit.current !== startedIn ||
          request.current !== token ||
          !focused.current ||
          current.current !== scope ||
          AppState.currentState !== 'active' ||
          !latest.current.fresh
        )
          return;
        const next = latest.current.visible?.resources.find(
          (item) =>
            item.ref.collectionId === resource.ref.collectionId &&
            item.ref.kind === resource.ref.kind &&
            item.ref.id === resource.ref.id,
        );
        const nextAction = next?.actions?.find(
          (item) => item.id === actionId && !item.disabled,
        );
        if (
          !nextAction ||
          JSON.stringify(nextAction.confirmation) !==
            JSON.stringify(confirmation)
        )
          return;
      }
      dispatched = true;
      await invokeRemoteResourceAction(
        invoke,
        { deviceId, deviceName },
        {
          collectionId: resource.ref.collectionId,
          resourceRef: resource.ref,
          actionId,
        },
        i18n.language,
      );
    } catch (error) {
      if (
        current.current === scope &&
        visit.current === startedIn &&
        focused.current &&
        AppState.currentState === 'active'
      )
        Alert.alert(t('session.screen.operationFailed'), humanizeRemoteError(error));
    } finally {
      if (request.current === token) {
        request.current = null;
        setPending(undefined);
      }
      if (current.current === scope && (dispatched || visit.current === startedIn)) refresh.current();
    }
  };
  return {
    resources: visible?.resources ?? [],
    failed: visible?.failed === true,
    fresh: !!fresh,
    pending: pendingId,
    act,
    openLink: (resource: RemoteResource, link: RemoteResourceLink) => {
      if (
        !isCurrentCard(resource) ||
        !resource.links.includes(link) ||
        link.target.kind !== 'session'
      )
        return;
      router.push({
        pathname: '/sessions/[sessionId]',
        params: { deviceId, sessionId: link.target.sessionId },
      });
    },
    blocked:
      sessionResourceInputBlocked(visible?.resources ?? []) ||
      !!pendingId ||
      (visible?.known === true &&
        (visible.scope !== scope || status !== 'online' || visible.failed)),
    blockedReason: visible?.resources[0]
      ? resolveRemoteText(visible.resources[0].display.title, i18n.language)
      : undefined,
  };
}
