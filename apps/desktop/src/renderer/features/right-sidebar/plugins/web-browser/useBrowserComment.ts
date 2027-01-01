import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { WebviewTag } from 'electron';

import type { BrowserCommentDraftItem } from '@/lib/browserComments';
import { appendBrowserCommentToDraft, getDraft } from '@/lib/composerDraftStore';
import type { AttachedFile } from '@/lib/fileTypes';
import { toast } from '@/lib/toast';

import {
  BROWSER_COMMENT_CANCEL_PENDING_CHANNEL,
  BROWSER_COMMENT_COMMAND_RESULT_CHANNEL,
  BROWSER_COMMENT_COMMIT_PENDING_CHANNEL,
  BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL,
  BROWSER_COMMENT_DESIGN_RESET_CHANNEL,
  BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL,
  BROWSER_COMMENT_ENTER_MODE_CHANNEL,
  BROWSER_COMMENT_EXIT_MODE_CHANNEL,
  BROWSER_COMMENT_MODE_EXITED_CHANNEL,
  BROWSER_COMMENT_PREPARE_SCREENSHOT_CHANNEL,
  type BrowserCommentCommandChannel,
  type BrowserCommentCommandEnvelope,
  type BrowserCommentCommandResult,
  type BrowserCommentDesignPreviewPayload,
  type BrowserCommentStyleChange,
  type BrowserCommentTargetInfo,
} from '../../../../../shared/browserComment';
import { composerDraftKeyForRightSidebarSession } from '@/features/cc-agent/newMakerDraftRightSidebar';
import {
  createEmptyBrowserCommentEditorDraft,
  hasBrowserCommentDesignDraft,
  hasBrowserCommentEditorDraft,
  type BrowserCommentEditorDraft,
} from './browserCommentEditorDraft';

const COMMAND_TIMEOUT_MS = 2_000;
const pendingMarkers = new Map<string, Set<number>>();

const sourcePages = new WeakMap<WebviewTag, Map<string, string>>();

function sourcePageIdFor(view: WebviewTag, draftKey: string): string {
  let pages = sourcePages.get(view);
  if (!pages) {
    pages = new Map();
    sourcePages.set(view, pages);
  }
  const existing = pages.get(draftKey);
  if (existing) return existing;
  const id = crypto.randomUUID();
  pages.set(draftKey, id);
  return id;
}

function reserveMarker(key: string, proposed: number) {
  const pending = pendingMarkers.get(key) ?? new Set<number>();
  const next = computeNextMarkerNumber(getDraft(key)?.browserComments);
  let number = Math.max(next, proposed);
  while (pending.has(number)) number++;
  pending.add(number);
  pendingMarkers.set(key, pending);
  return {
    number,
    release() {
      pending.delete(number);
      if (pending.size === 0) pendingMarkers.delete(key);
    },
  };
}

function computeNextMarkerNumber(items: readonly { markerNumber: number }[] | undefined): number {
  if (!items || items.length === 0) return 1;
  return items.reduce((max, item) => Math.max(max, item.markerNumber), 0) + 1;
}

function observeSendRejection(result: unknown, onRejected: (reason: unknown) => void): void {
  if (
    result === null ||
    (typeof result !== 'object' && typeof result !== 'function') ||
    typeof (result as PromiseLike<unknown>).then !== 'function'
  ) {
    return;
  }
  void Promise.resolve(result).catch(onRejected);
}

export type BrowserCommentMode =
  'off' | 'starting' | 'selecting' | 'pending' | 'cancelling' | 'submitting';

interface PendingBrowserCommentCommand {
  webview: WebviewTag;
  command: BrowserCommentCommandChannel;
  timer: ReturnType<typeof setTimeout>;
  resolve: () => void;
  reject: (reason: Error) => void;
}

interface BufferedStartupSelection {
  webview: WebviewTag;
  epoch: number;
  target: BrowserCommentTargetInfo;
}

export interface UseBrowserCommentResult {
  mode: BrowserCommentMode;
  pendingTarget: BrowserCommentTargetInfo | null;
  editorDraft: BrowserCommentEditorDraft;
  updateEditorDraft: (draft: BrowserCommentEditorDraft) => void;
  toggle: () => void;
  exit: () => void;
  cancelPending: () => void;
  submit: (commentText: string, styleChanges?: BrowserCommentStyleChange[]) => void;
  previewDesign: (payload: BrowserCommentDesignPreviewPayload) => void;
  resetDesign: () => void;
}

export function useBrowserComment(
  tabId: string,
  sessionId: string | undefined,
  webview: WebviewTag | null,
  getPageUrl: () => string,
  visible = true,
  pane?: 'top' | 'bottom',
): UseBrowserCommentResult {
  const { t } = useTranslation();
  const composerDraftKey =
    sessionId === undefined ? undefined : composerDraftKeyForRightSidebarSession(sessionId);
  const [mode, setMode] = useState<BrowserCommentMode>('off');
  const [pendingTarget, setPendingTarget] = useState<BrowserCommentTargetInfo | null>(null);
  const [editorDraft, setEditorDraft] = useState(createEmptyBrowserCommentEditorDraft);
  const editorDraftRef = useRef(editorDraft);
  editorDraftRef.current = editorDraft;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const pendingTargetRef = useRef(pendingTarget);
  pendingTargetRef.current = pendingTarget;
  const tRef = useRef(t);
  tRef.current = t;
  const getPageUrlRef = useRef(getPageUrl);
  getPageUrlRef.current = getPageUrl;
  const webviewRef = useRef<WebviewTag | null>(webview);
  const requestSequenceRef = useRef(0);
  const pendingCommandsRef = useRef(new Map<string, PendingBrowserCommentCommand>());
  const bufferedStartupSelectionRef = useRef<BufferedStartupSelection | null>(null);
  const submitEpochRef = useRef(0);
  const committedSubmissionEpochRef = useRef<number | null>(null);
  const clearEditorDraft = useCallback(() => {
    setEditorDraft(createEmptyBrowserCommentEditorDraft());
  }, []);
  const updateEditorDraft = useCallback((draft: BrowserCommentEditorDraft) => {
    setEditorDraft(draft);
  }, []);

  const rejectCommandsForWebview = useCallback((target: WebviewTag) => {
    for (const [requestId, pending] of pendingCommandsRef.current) {
      if (pending.webview !== target) continue;
      clearTimeout(pending.timer);
      pendingCommandsRef.current.delete(requestId);
      pending.reject(new Error('browser comment WebView changed'));
    }
  }, []);

  const settleCommittedSubmission = useCallback(
    (epoch: number, nextMode: Extract<BrowserCommentMode, 'off' | 'selecting'>): boolean => {
      if (committedSubmissionEpochRef.current !== epoch) return false;
      committedSubmissionEpochRef.current = null;
      setPendingTarget(null);
      clearEditorDraft();
      setMode(nextMode);
      toast.success(tRef.current('rightSidebar.browser.commentAdded'));
      return true;
    },
    [clearEditorDraft],
  );

  const sendCommand = useCallback(
    <T>(command: BrowserCommentCommandChannel, payload?: T): Promise<void> => {
      const target = webviewRef.current;
      if (!target) return Promise.reject(new Error('browser comment WebView unavailable'));
      const requestId = `${tabId}:${++requestSequenceRef.current}`;
      const envelope: BrowserCommentCommandEnvelope<T> = { requestId, payload };

      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          const pending = pendingCommandsRef.current.get(requestId);
          if (!pending) return;
          pendingCommandsRef.current.delete(requestId);
          reject(new Error(`browser comment command timed out: ${command}`));
        }, COMMAND_TIMEOUT_MS);
        pendingCommandsRef.current.set(requestId, {
          webview: target,
          command,
          timer,
          resolve,
          reject,
        });

        const rejectDelivery = (reason: unknown) => {
          const pending = pendingCommandsRef.current.get(requestId);
          if (!pending) return;
          clearTimeout(pending.timer);
          pendingCommandsRef.current.delete(requestId);
          reject(reason instanceof Error ? reason : new Error('browser comment send failed'));
        };

        try {
          observeSendRejection(target.send(command, envelope), rejectDelivery);
        } catch (reason) {
          rejectDelivery(reason);
        }
      });
    },
    [tabId],
  );

  const sendBestEffortCommand = useCallback(
    <T>(command: BrowserCommentCommandChannel, payload?: T) => {
      const target = webviewRef.current;
      if (!target) return;
      const envelope: BrowserCommentCommandEnvelope<T> = {
        requestId: `${tabId}:${++requestSequenceRef.current}`,
        payload,
      };
      try {
        observeSendRejection(target.send(command, envelope), () => undefined);
      } catch {
      }
    },
    [tabId],
  );

  const sendNotification = useCallback((channel: string, payload?: unknown) => {
    const target = webviewRef.current;
    if (!target) return;
    try {
      observeSendRejection(target.send(channel, payload), () => undefined);
    } catch {
    }
  }, []);

  const leaveMode = useCallback(
    (discardEditorDraft: boolean) => {
      const target = webviewRef.current;
      if (modeRef.current !== 'off' && target && document.activeElement === target) {
        target.blur();
      }
      const committedEpoch = committedSubmissionEpochRef.current;
      submitEpochRef.current += 1;
      bufferedStartupSelectionRef.current = null;
      if (discardEditorDraft) clearEditorDraft();
      sendBestEffortCommand(BROWSER_COMMENT_EXIT_MODE_CHANNEL);
      if (committedEpoch !== null && settleCommittedSubmission(committedEpoch, 'off')) return;
      setMode('off');
      setPendingTarget(null);
    },
    [clearEditorDraft, sendBestEffortCommand, settleCommittedSubmission],
  );
  const exitMode = useCallback(() => {
    leaveMode(true);
  }, [leaveMode]);
  const abortModePreservingDraft = useCallback(() => {
    leaveMode(false);
  }, [leaveMode]);
  const exitModeRef = useRef(exitMode);
  exitModeRef.current = exitMode;
  const abortModePreservingDraftRef = useRef(abortModePreservingDraft);
  abortModePreservingDraftRef.current = abortModePreservingDraft;

  const cancelGuestPending = useCallback(
    (discardEditorDraft: boolean) => {
      const epoch = submitEpochRef.current;
      setMode('cancelling');
      void sendCommand(BROWSER_COMMENT_CANCEL_PENDING_CHANNEL).then(
        () => {
          if (submitEpochRef.current !== epoch) return;
          setPendingTarget(null);
          if (discardEditorDraft) clearEditorDraft();
          setMode('selecting');
        },
        () => {
          if (submitEpochRef.current !== epoch) return;
          if (discardEditorDraft) {
            exitMode();
          } else {
            abortModePreservingDraft();
          }
          toast.error(tRef.current('rightSidebar.browser.commentFailed'));
        },
      );
    },
    [abortModePreservingDraft, clearEditorDraft, exitMode, sendCommand],
  );

  const cancelPending = useCallback(() => {
    if (modeRef.current !== 'pending') return;
    cancelGuestPending(true);
  }, [cancelGuestPending]);

  const doSubmit = useCallback(
    (
      target: BrowserCommentTargetInfo,
      commentText: string,
      styleChanges?: BrowserCommentStyleChange[],
    ) => {
      const view = webviewRef.current;
      if (!composerDraftKey || !view) return;
      if (modeRef.current === 'submitting' || modeRef.current === 'off') return;
      setMode('submitting');
      const epoch = submitEpochRef.current;
      const isStale = () => submitEpochRef.current !== epoch;

      const sourcePageId = sourcePageIdFor(view, composerDraftKey);
      const marker = reserveMarker(composerDraftKey, target.markerNumber);
      const n = marker.number;
      const pageUrl = getPageUrlRef.current();
      void (async () => {
        let draftCommitted = false;
        try {
          await sendCommand(BROWSER_COMMENT_PREPARE_SCREENSHOT_CHANNEL, {
            ...(n !== target.markerNumber ? { markerNumber: n } : {}),
            validMarkerNumbers: (getDraft(composerDraftKey)?.browserComments ?? []).map(
              (c) => c.markerNumber,
            ),
          });
          if (isStale()) return;

          const { data } = await window.electronAPI.rsbBrowserBridge.captureScreenshotData({
            tabId,
          });
          if (isStale()) return;

          const suggestedName = `browser-comment-${n}${pane ? '-' + pane : ''}.png`;
          const cached = await window.electronAPI.cacheImageFromBuffer({
            sessionId: composerDraftKey,
            buffer: data,
            mimeType: 'image/png',
            suggestedName,
          });
          if (isStale()) return;
          const attached: AttachedFile = {
            id: crypto.randomUUID(),
            name: suggestedName,
            path: `clipboard://browser-comment-${Date.now()}`,
            ext: '.png',
            size: data.byteLength,
            category: 'image',
            mimeType: 'image/png',
            url: cached.url,
            originalName: suggestedName,
          };

          const item: BrowserCommentDraftItem = {
            id: crypto.randomUUID(),
            markerNumber: n,
            sourcePageId,
            pageUrl,
            target: { ...target, markerNumber: n },
            comment: commentText.trim(),
            screenshot: attached,
            ...(styleChanges && styleChanges.length > 0 ? { styleChanges } : {}),
          };
          appendBrowserCommentToDraft(composerDraftKey, item);
          draftCommitted = true;
          committedSubmissionEpochRef.current = epoch;

          await sendCommand(BROWSER_COMMENT_COMMIT_PENDING_CHANNEL, {
            nextMarkerNumber: computeNextMarkerNumber(getDraft(composerDraftKey)?.browserComments),
          });
          if (isStale()) {
            settleCommittedSubmission(epoch, 'off');
            return;
          }
          settleCommittedSubmission(epoch, 'selecting');
        } catch {
          if (draftCommitted) {
            if (!isStale()) sendBestEffortCommand(BROWSER_COMMENT_EXIT_MODE_CHANNEL);
            settleCommittedSubmission(epoch, 'off');
            return;
          }
          if (isStale()) return;
          if (target.immediate) {
            try {
              await sendCommand(BROWSER_COMMENT_CANCEL_PENDING_CHANNEL);
              if (isStale()) return;
              setPendingTarget(null);
              setMode('selecting');
            } catch {
              if (isStale()) return;
              abortModePreservingDraft();
            }
            toast.error(t('rightSidebar.browser.commentFailed'));
            return;
          }
          setMode('pending');
          toast.error(t('rightSidebar.browser.commentFailed'));
        } finally {
          marker.release();
        }
      })();
    },
    [
      composerDraftKey,
      pane,
      abortModePreservingDraft,
      exitMode,
      sendBestEffortCommand,
      sendCommand,
      settleCommittedSubmission,
      t,
      tabId,
    ],
  );
  const doSubmitRef = useRef(doSubmit);
  doSubmitRef.current = doSubmit;

  const acceptSelectedTarget = useCallback(
    (info: BrowserCommentTargetInfo) => {
      const editorDraft = editorDraftRef.current;
      if (!info.designBaseline && hasBrowserCommentDesignDraft(editorDraft)) {
        cancelGuestPending(false);
        return;
      }
      if (info.immediate && !hasBrowserCommentEditorDraft(editorDraft)) {
        doSubmitRef.current(info, '');
        return;
      }
      setPendingTarget(info.immediate ? { ...info, immediate: false } : info);
      setMode('pending');
    },
    [cancelGuestPending],
  );

  const exit = useCallback(() => {
    if (modeRef.current === 'off') return;
    exitMode();
  }, [exitMode]);

  const toggle = useCallback(() => {
    if (modeRef.current !== 'off') {
      exitMode();
      return;
    }
    if (!composerDraftKey) return;
    const epoch = submitEpochRef.current;
    bufferedStartupSelectionRef.current = null;
    setMode('starting');
    void sendCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
      markerNumber: computeNextMarkerNumber(getDraft(composerDraftKey)?.browserComments),
    }).then(
      () => {
        if (submitEpochRef.current !== epoch) return;
        const buffered = bufferedStartupSelectionRef.current;
        bufferedStartupSelectionRef.current = null;
        if (buffered && buffered.epoch === epoch && buffered.webview === webviewRef.current) {
          acceptSelectedTarget(buffered.target);
          return;
        }
        setMode('selecting');
      },
      () => {
        if (submitEpochRef.current !== epoch) return;
        bufferedStartupSelectionRef.current = null;
        abortModePreservingDraft();
        toast.error(tRef.current('rightSidebar.browser.commentFailed'));
      },
    );
  }, [abortModePreservingDraft, acceptSelectedTarget, composerDraftKey, exitMode, sendCommand]);

  const submit = useCallback(
    (commentText: string, styleChanges?: BrowserCommentStyleChange[]) => {
      const target = pendingTarget;
      if (!target || modeRef.current !== 'pending') return;
      if (!commentText.trim() && !(styleChanges && styleChanges.length > 0)) return;
      doSubmit(target, commentText, styleChanges);
    },
    [doSubmit, pendingTarget],
  );

  const previewDesign = useCallback(
    (payload: BrowserCommentDesignPreviewPayload) => {
      if (modeRef.current !== 'pending') return;
      sendNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, payload);
    },
    [sendNotification],
  );
  const resetDesign = useCallback(() => {
    sendNotification(BROWSER_COMMENT_DESIGN_RESET_CHANNEL);
  }, [sendNotification]);

  useLayoutEffect(() => {
    const previousWebview = webviewRef.current;
    webviewRef.current = webview;
    if (previousWebview && previousWebview !== webview) {
      const committedEpoch = committedSubmissionEpochRef.current;
      submitEpochRef.current += 1;
      bufferedStartupSelectionRef.current = null;
      if (committedEpoch !== null) {
        settleCommittedSubmission(committedEpoch, 'off');
      } else if (
        modeRef.current === 'pending' ||
        modeRef.current === 'submitting' ||
        pendingTargetRef.current
      ) {
        toast.error(tRef.current('rightSidebar.browser.commentFailed'));
      }
      setMode('off');
      setPendingTarget(null);
    }
    if (!webview) return;

    const onIpcMessage = (e: Electron.IpcMessageEvent) => {
      switch (e.channel) {
        case BROWSER_COMMENT_COMMAND_RESULT_CHANNEL: {
          const result = e.args[0] as BrowserCommentCommandResult | undefined;
          if (
            !result ||
            typeof result.requestId !== 'string' ||
            typeof result.command !== 'string' ||
            typeof result.ok !== 'boolean'
          ) {
            return;
          }
          const pending = pendingCommandsRef.current.get(result.requestId);
          if (!pending || pending.webview !== webview || pending.command !== result.command) {
            return;
          }
          clearTimeout(pending.timer);
          pendingCommandsRef.current.delete(result.requestId);
          if (result.ok) {
            pending.resolve();
          } else {
            pending.reject(new Error(`browser comment guest rejected: ${result.command}`));
          }
          return;
        }
        case BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL: {
          const currentMode = modeRef.current;
          if (currentMode !== 'starting' && currentMode !== 'selecting') return;
          const info = e.args[0] as BrowserCommentTargetInfo | undefined;
          if (!info || typeof info !== 'object') return;
          if (currentMode === 'starting') {
            bufferedStartupSelectionRef.current ??= {
              webview,
              epoch: submitEpochRef.current,
              target: info,
            };
            return;
          }
          acceptSelectedTarget(info);
          return;
        }
        case BROWSER_COMMENT_MODE_EXITED_CHANNEL: {
          if (modeRef.current !== 'off' && document.activeElement === webview) {
            webview.blur();
          }
          const committedEpoch = committedSubmissionEpochRef.current;
          submitEpochRef.current += 1;
          bufferedStartupSelectionRef.current = null;
          clearEditorDraft();
          if (committedEpoch !== null && settleCommittedSubmission(committedEpoch, 'off')) return;
          setMode('off');
          setPendingTarget(null);
          return;
        }
        default:
      }
    };
    const abortForNavigation = () => {
      if (modeRef.current !== 'off') abortModePreservingDraftRef.current();
    };
    const onNavigate = () => {
      sourcePages.delete(webview);
      abortForNavigation();
    };
    const onNavigateInPage = (event: Electron.DidNavigateInPageEvent) => {
      if (event.isMainFrame) abortForNavigation();
    };
    webview.addEventListener('ipc-message', onIpcMessage);
    webview.addEventListener('did-navigate', onNavigate);
    webview.addEventListener('did-navigate-in-page', onNavigateInPage);
    return () => {
      webview.removeEventListener('ipc-message', onIpcMessage);
      webview.removeEventListener('did-navigate', onNavigate);
      webview.removeEventListener('did-navigate-in-page', onNavigateInPage);
      rejectCommandsForWebview(webview);
    };
  }, [
    acceptSelectedTarget,
    clearEditorDraft,
    rejectCommandsForWebview,
    settleCommittedSubmission,
    webview,
  ]);

  useLayoutEffect(() => {
    if (!visible && modeRef.current !== 'off') {
      abortModePreservingDraft();
      if (webview) rejectCommandsForWebview(webview);
    }
  }, [visible, abortModePreservingDraft, rejectCommandsForWebview, webview]);

  useEffect(() => {
    return () => {
      if (modeRef.current !== 'off') exitModeRef.current();
    };
  }, [tabId]);

  return {
    mode,
    pendingTarget,
    editorDraft,
    updateEditorDraft,
    toggle,
    exit,
    cancelPending,
    submit,
    previewDesign,
    resetDesign,
  };
}
