import { useEffect, useRef, useState } from 'react';
import {
  claimRemoteDesktopHandBack,
  consumeRemoteDesktopHandBack,
  releaseRemoteDesktopHandBackClaim,
  subscribeRemoteDesktopHandBackInbox,
} from '@/session/composerAttachmentInbox';

export interface UseRemoteDesktopHandBackConsumerParams {
  sessionId: string;
  accountKey: string | null;
  focused: boolean;
  canUseComposer: boolean;
  composerDraftHydrated: boolean;
  hasDevice: boolean;
  hasSession: boolean;
  sending: boolean;
  messageEditSubmitting: boolean;
  modelSheetOpen?: boolean;
  /**
   * Target session's send pipeline entry.
   * Receives the stable idempotent `clientId` bound to this signal, invokes `onEntered`
   * only after passing pre-send busy/hydration guards, and invokes `onAccepted` (or
   * resolves `true`) only after the message is durably accepted by the send pipeline.
   */
  sendHandBack: (
    text: string,
    callbacks: { clientId: string; onEntered: () => void; onAccepted: () => void },
  ) => Promise<boolean | undefined>;
}

/**
 * Consumes a pending remote-desktop hand-back signal for the focused session once
 * draft hydration, message-edit submission, and any concurrent send have settled.
 *
 * Cross-remount guarantees:
 *  - Claim / release state lives in the shared inbox (`composerAttachmentInbox`), so
 *    unmounting and remounting `[sessionId].tsx` while an earlier instance is awaiting
 *    `mobileDurableOutbox.add()` cannot claim or duplicate-send the same signal.
 *  - Every queued signal carries a stable idempotent `clientId` reused across retries.
 *  - If an unmounted instance fails before durable commit, releasing its claim wakes
 *    any mounted replacement instance to deliver the signal once.
 */
export function useRemoteDesktopHandBackConsumer(
  params: UseRemoteDesktopHandBackConsumerParams,
): void {
  const {
    sessionId,
    accountKey,
    focused,
    canUseComposer,
    composerDraftHydrated,
    hasDevice,
    hasSession,
    sending,
    messageEditSubmitting,
    modelSheetOpen = false,
    sendHandBack,
  } = params;

  const sendHandBackRef = useRef(sendHandBack);
  sendHandBackRef.current = sendHandBack;

  const instanceOwnerRef = useRef<symbol | null>(null);
  if (instanceOwnerRef.current === null) {
    instanceOwnerRef.current = Symbol('remoteDesktopHandBackConsumer');
  }
  const instanceOwner = instanceOwnerRef.current;

  const [inboxRevision, setInboxRevision] = useState(0);
  const pausedSignalIdRef = useRef<number | null>(null);
  const prevModelSheetOpenRef = useRef(modelSheetOpen);

  useEffect(() => subscribeRemoteDesktopHandBackInbox(() => {
    setInboxRevision((rev) => rev + 1);
  }, instanceOwner), [instanceOwner]);

  useEffect(() => {
    const modelSheetClosed = prevModelSheetOpenRef.current && !modelSheetOpen;
    prevModelSheetOpenRef.current = modelSheetOpen;
    if (!focused || modelSheetClosed) {
      pausedSignalIdRef.current = null;
    }
  }, [accountKey, focused, modelSheetOpen, sessionId]);

  useEffect(() => {
    pausedSignalIdRef.current = null;
  }, [accountKey, sessionId]);

  useEffect(() => {
    if (
      !focused
      || !canUseComposer
      || !accountKey
      || !composerDraftHydrated
      || !hasDevice
      || !hasSession
      || sending
      || messageEditSubmitting
      || modelSheetOpen
    ) {
      return;
    }
    const claimed = claimRemoteDesktopHandBack(sessionId, accountKey, {
      skipSignalId: pausedSignalIdRef.current,
    });
    if (!claimed) return;

    const { signal, claimToken } = claimed;
    let entered = false;
    let accepted = false;
    const markAccepted = () => {
      if (accepted) return;
      accepted = true;
      consumeRemoteDesktopHandBack(sessionId, signal.id);
    };

    let resultPromise: Promise<boolean | undefined>;
    try {
      resultPromise = Promise.resolve(
        sendHandBackRef.current(signal.text, {
          clientId: signal.clientId,
          onEntered: () => {
            entered = true;
          },
          onAccepted: markAccepted,
        }),
      );
    } catch (error) {
      resultPromise = Promise.reject(error);
    }

    void resultPromise
      .then((result) => {
        if (result === true) {
          markAccepted();
        } else if (entered && !accepted) {
          pausedSignalIdRef.current = signal.id;
        }
      })
      .catch(() => {
        if (entered && !accepted) {
          pausedSignalIdRef.current = signal.id;
        }
      })
      .finally(() => {
        if (!accepted) {
          releaseRemoteDesktopHandBackClaim(sessionId, signal.id, claimToken, instanceOwner);
        }
      });
  }, [
    accountKey,
    canUseComposer,
    composerDraftHydrated,
    focused,
    hasDevice,
    hasSession,
    inboxRevision,
    instanceOwner,
    messageEditSubmitting,
    modelSheetOpen,
    sending,
    sessionId,
  ]);
}
