import { useEffect, useRef } from 'react';
import {
  consumeRemoteDesktopHandBack,
  peekRemoteDesktopHandBack,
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
   * Must invoke `onEntered` only after passing pre-send busy/hydration guards,
   * and invoke `onAccepted` (or resolve `true`) only after the message is durably
   * accepted by the send pipeline.
   */
  sendHandBack: (
    text: string,
    callbacks: { onEntered: () => void; onAccepted: () => void },
  ) => Promise<boolean | undefined>;
}

/**
 * Consumes a pending remote-desktop hand-back signal for the focused session once
 * draft hydration, message-edit submission, and any concurrent send have settled.
 *
 * Guarantees:
 *  - Preserves the queued signal whenever `send()` cannot accept yet.
 *  - Removes the queued signal only when the target session's send pipeline confirms
 *    acceptance (matched by unique signal ID).
 *  - Tracks in-flight submission by signal ID so re-renders / re-focuses never resend.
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

  const inFlightSignalIdRef = useRef<number | null>(null);
  const pausedSignalIdRef = useRef<number | null>(null);
  const prevModelSheetOpenRef = useRef(modelSheetOpen);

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
    const pending = peekRemoteDesktopHandBack(sessionId, accountKey);
    if (!pending) return;
    if (inFlightSignalIdRef.current === pending.id) return;
    if (pausedSignalIdRef.current === pending.id) return;

    inFlightSignalIdRef.current = pending.id;
    let entered = false;
    let accepted = false;
    const markAccepted = () => {
      if (accepted) return;
      accepted = true;
      consumeRemoteDesktopHandBack(sessionId, pending.id);
    };

    let resultPromise: Promise<boolean | undefined>;
    try {
      resultPromise = Promise.resolve(
        sendHandBackRef.current(pending.text, {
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
          pausedSignalIdRef.current = pending.id;
        }
      })
      .catch(() => {
        if (entered && !accepted) {
          pausedSignalIdRef.current = pending.id;
        }
      })
      .finally(() => {
        if (inFlightSignalIdRef.current === pending.id) {
          inFlightSignalIdRef.current = null;
        }
      });
  }, [
    accountKey,
    canUseComposer,
    composerDraftHydrated,
    focused,
    hasDevice,
    hasSession,
    messageEditSubmitting,
    modelSheetOpen,
    sending,
    sessionId,
  ]);
}
