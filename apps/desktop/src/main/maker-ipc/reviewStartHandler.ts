import type {
  AgentEvent,
  SessionStatus,
  SessionSendOptions,
  SessionSendResult,
  UserMessage,
} from '@cindy/maker-core';
import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import { isTurnContinuationBoundaryEvent } from '@cindy/maker-shared/turn-continuation';

import type { ReviewAttachmentInput } from '../reviewer/reviewEvidence.js';
import { splitReviewFindingsMarker } from '../reviewer/reviewFindingsMarker.js';
import type { ReviewReplyLanguage } from '../reviewer/reviewReplyLanguage.js';
import {
  type ReviewFailureCode,
  type ReviewRunMeta,
  type ReviewRunOwner,
  type ReviewTargetKind,
} from '../../shared/reviewRun.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { MAKER_INVOKE } from './channels.js';
import type { IpcHandlerRegistry } from './ipcHandlerRegistry.js';
import { isTerminalTurnErrorEvent } from './sessionTurnActivityTracker.js';
import type { MakerSessionCreateOpts } from './sessionRequest.js';

export interface StartReviewRequest {
  sourceSessionId: string;
  focus?: string;
  attachments: ReviewAttachmentInput[];
}

export const REVIEW_START_REQUEST_LIMITS = {
  sourceSessionIdChars: 512,
  focusChars: 4_000,
  attachmentCount: 20,
  attachmentBase64Chars: 32 * 1024 * 1024,
  totalBase64Chars: 64 * 1024 * 1024,
  attachmentMetadataChars: {
    name: 4_096,
    path: 32 * 1024,
    url: 64 * 1024,
    category: 32,
    mimeType: 1_024,
    originalName: 4_096,
  },
  totalAttachmentMetadataChars: 256 * 1024,
} as const;

export function readStartReviewRequest(value: unknown): StartReviewRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throwIpcError('INVALID_PARAMS', 'review request must be an object');
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record.sourceSessionId !== 'string' ||
    record.sourceSessionId.length > REVIEW_START_REQUEST_LIMITS.sourceSessionIdChars ||
    !record.sourceSessionId.trim()
  ) {
    throwIpcError('INVALID_PARAMS', 'sourceSessionId required');
  }
  let focus = '';
  if (typeof record.focus === 'string') {
    if (record.focus.length > REVIEW_START_REQUEST_LIMITS.focusChars) {
      throwIpcError('INVALID_PARAMS', 'review focus is too long');
    }
    focus = record.focus.trim();
  }
  const rawAttachments = record.attachments ?? [];
  if (
    !Array.isArray(rawAttachments) ||
    rawAttachments.length > REVIEW_START_REQUEST_LIMITS.attachmentCount
  ) {
    throwIpcError('INVALID_PARAMS', 'review attachments must be an array of at most 20 files');
  }
  let totalBase64Chars = 0;
  let totalMetadataChars = 0;
  const attachments: ReviewAttachmentInput[] = rawAttachments.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throwIpcError('INVALID_PARAMS', `review attachment ${index} must be an object`);
    }
    const attachment = item as Record<string, unknown>;
    const readMetadata = (
      field: keyof typeof REVIEW_START_REQUEST_LIMITS.attachmentMetadataChars,
    ): string | undefined => {
      const raw = attachment[field];
      if (typeof raw !== 'string' || !raw) return undefined;
      if (raw.length > REVIEW_START_REQUEST_LIMITS.attachmentMetadataChars[field]) {
        throwIpcError(
          'INVALID_PARAMS',
          `review attachment ${index} ${field} is too long`,
        );
      }
      totalMetadataChars += raw.length;
      if (totalMetadataChars > REVIEW_START_REQUEST_LIMITS.totalAttachmentMetadataChars) {
        throwIpcError('INVALID_PARAMS', 'review attachment metadata is too large in total');
      }
      return raw;
    };
    const rawName = readMetadata('name');
    const name = rawName?.trim() || `attachment-${index + 1}`;
    const attachmentPath = readMetadata('path');
    const url = readMetadata('url');
    const category = readMetadata('category');
    const mimeType = readMetadata('mimeType');
    const originalName = readMetadata('originalName');
    const base64 = typeof attachment.base64 === 'string' ? attachment.base64 : undefined;
    if (base64 && base64.length > REVIEW_START_REQUEST_LIMITS.attachmentBase64Chars) {
      throwIpcError('INVALID_PARAMS', `review attachment ${index} is too large`);
    }
    totalBase64Chars += base64?.length ?? 0;
    if (totalBase64Chars > REVIEW_START_REQUEST_LIMITS.totalBase64Chars) {
      throwIpcError('INVALID_PARAMS', 'review attachments are too large in total');
    }
    return {
      name,
      ...(attachmentPath ? { path: attachmentPath } : {}),
      ...(url ? { url } : {}),
      ...(category === 'image' ||
      category === 'pdf' ||
      category === 'text' ||
      category === 'office' ||
      category === 'file'
        ? { category }
        : {}),
      ...(mimeType ? { mimeType } : {}),
      ...(originalName ? { originalName } : {}),
      ...(base64 ? { base64 } : {}),
    };
  });
  return {
    sourceSessionId: record.sourceSessionId.trim(),
    ...(focus ? { focus } : {}),
    attachments,
  };
}

export interface PreparedReviewLaunch {
  message: UserMessage;
  reviewerCreateOpts: MakerSessionCreateOpts;
  verifyBeforeStart(): Promise<ReviewFailureReason | null>;
  verifyBeforePublish(): Promise<ReviewFailureReason | null>;
}

export interface ReviewFailureReason {
  code: ReviewFailureCode;
  message: string;
}

export interface PreparedReviewRun {
  sourceAgentKind: 'cc' | 'codex' | 'pi' | 'acp';
  prompt: string;
  inputSummary?: string;
  replyLanguage?: ReviewReplyLanguage | null;
  targetKind: ReviewTargetKind;
  workspace?: ReviewRunMeta['workspace'];
  prepareLaunch(): Promise<PreparedReviewLaunch>;
  onAccepted?(): void;
  cleanup?(): Promise<void>;
}

export interface ReviewRunnerHandle {
  onEvent(listener: (event: AgentEvent) => void): () => void;
  onStatusChange(listener: (status: SessionStatus) => void): () => void;
  send(message: UserMessage, options: SessionSendOptions): Promise<SessionSendResult>;
}

export interface ReviewCardWrite {
  needsDelivery?: boolean;
  sourceSessionId: string;
  sourceCardClientId: string;
  sourceAgentKind: PreparedReviewRun['sourceAgentKind'];
  meta: ReviewRunMeta;
  result: string;
}

export interface ReviewStartHandlerDeps {
  onTerminalWriteError?(): void;
  assertCaller(event: unknown): void;
  captureSourceAccessGuard(sourceSessionId: string): () => Promise<void>;
  waitUntilReady(sourceSessionId: string): Promise<void>;
  createRunId(): string;
  createReviewerSessionId(): string;
  owner: ReviewRunOwner;
  now(): number;
  prepareRun(input: {
    event: unknown;
    request: StartReviewRequest;
    runId: string;
    reviewerSessionId: string;
  }): Promise<PreparedReviewRun>;
  acquireSourceLease(input: {
    sourceSessionId: string;
    runId: string;
    owner: ReviewRunOwner;
    createdAt: number;
  }): Promise<boolean>;
  releaseSourceLease(input: {
    sourceSessionId: string;
    runId: string;
    owner: ReviewRunOwner;
  }): Promise<void>;
  createSourceCard(input: ReviewCardWrite): Promise<void>;
  updateSourceCard(input: ReviewCardWrite): Promise<void>;
  publishReviewerLink(input: ReviewCardWrite): Promise<void>;
  startReviewer(createOpts: MakerSessionCreateOpts): Promise<ReviewRunnerHandle>;
  markReviewerStarted(reviewerSessionId: string, startedAt: number): Promise<void>;
  broadcastReviewerCreated(reviewerSessionId: string): void;
  persistReviewerPrompt(input: {
    reviewerSessionId: string;
    sourceSessionId: string;
    sourceCardClientId?: string;
    runId: string;
    prompt: string;
    sourceAgentKind: PreparedReviewRun['sourceAgentKind'];
  }): Promise<void>;
  drainPersistQueue(): Promise<void>;
  readReviewerResult(reviewerSessionId: string): Promise<string>;
  forwardResultToSource?(input: {
    sourceSessionId: string;
    reviewerSessionId: string;
    runId: string;
    result: string;
    findingsCount: number | null;
    replyLanguage: ReviewReplyLanguage | null;
  }): Promise<void>;
  closeReviewer(reviewerSessionId: string): Promise<void>;
  warn(message: string, fields: Record<string, unknown>): void;
}

export interface ReviewRunControl {
  noteReviewerStopRequested(reviewerSessionId: string): boolean;
}

function terminalErrorDetails(event: AgentEvent): {
  error?: string;
  failureCode?: ReviewFailureCode;
} {
  const data = event.data as { message?: unknown; reason?: unknown } | null;
  if (data?.reason === 'tool_use_loop_detected') {
    return { failureCode: 'provider-failed' };
  }
  return typeof data?.message === 'string' && data.message
    ? { error: data.message }
    : { failureCode: 'provider-failed' };
}

function isCancelledReviewDone(event: AgentEvent): boolean {
  if (event.type !== 'done') return false;
  const data = event.data as { cancelled?: unknown } | null;
  return data?.cancelled === true;
}

export class ReviewPreconditionError extends Error {
  constructor(readonly reason: ReviewFailureReason) {
    super(reason.message);
    this.name = 'ReviewPreconditionError';
  }
}

const REVIEW_SOURCE_LEASE_RELEASE_RETRY_MS = 100;
const REVIEW_SOURCE_LEASE_RELEASE_RETRY_MAX_MS = 5_000;
const REVIEW_TERMINAL_CARD_RETRY_MS = 100;
const REVIEW_TERMINAL_CARD_RETRY_MAX_MS = 5_000;

export function registerReviewStartHandler(
  registry: IpcHandlerRegistry,
  deps: ReviewStartHandlerDeps,
): ReviewRunControl {
  const control = createReviewStartHandler(deps);
  registry.handle(MAKER_INVOKE.START_REVIEW, control.start);
  return control;
}

export function createReviewStartHandler(deps: ReviewStartHandlerDeps, cardKey = (runId: string) => `review:${runId}`) {
  const activeReviewsBySource = new Map<string, { runId: string; reviewerSessionId: string }>();
  const activeStopNotifiersByReviewer = new Map<string, () => boolean>();

  const start = async (event: unknown, raw: unknown) => {
    deps.assertCaller(event);
    const request = readStartReviewRequest(raw);
    const assertSourceAccess = deps.captureSourceAccessGuard(request.sourceSessionId);
    await deps.waitUntilReady(request.sourceSessionId);
    if (activeReviewsBySource.has(request.sourceSessionId)) {
      throwIpcError('SESSION_RUNNING', 'This task already has a review in progress');
    }

    const runId = deps.createRunId();
    const reviewerSessionId = deps.createReviewerSessionId();
    const sourceCardClientId = cardKey(runId);
    activeReviewsBySource.set(request.sourceSessionId, { runId, reviewerSessionId });

    let disposeReviewEvents: (() => void) | null = null;
    let disposeReviewStatus: (() => void) | null = null;
    let runningMeta: ReviewRunMeta | null = null;
    let sourceAgentKind: PreparedReviewRun['sourceAgentKind'] | null = null;
    let settled = false;
    let settlementCause: 'provider-terminal' | 'reviewer-closed' | null = null;
    let reviewerClosed = false;
    let completedResult = '';
    let preparedRunCleaned = false;
    let preparedRunCleanup: (() => Promise<void>) | null = null;
    let terminalFinalization: Promise<void> | null = null;
    let sourceLeaseAcquired = false;
    let sourceCardCreated = false;
    let releasePromise: Promise<void> | null = null;
    let releaseRetryTimer: NodeJS.Timeout | null = null;
    let releaseRetryDelayMs = REVIEW_SOURCE_LEASE_RELEASE_RETRY_MS;
    let terminalCardRetryTimer: NodeJS.Timeout | null = null;
    let terminalCardRetryDelayMs = REVIEW_TERMINAL_CARD_RETRY_MS;
    let pendingTerminalCard: ReviewCardWrite | null = null;
    let terminalCardPersisted = false;
    let sourceCardWriteChain = Promise.resolve();
    let stopRequested = false;
    const noteStopRequested = (): boolean => {
      if (settled) return false;
      stopRequested = true;
      return true;
    };
    activeStopNotifiersByReviewer.set(reviewerSessionId, noteStopRequested);

    const enqueueSourceCardWrite = (write: () => Promise<void>): Promise<void> => {
      const next = sourceCardWriteChain.then(write, write);
      sourceCardWriteChain = next.catch(() => undefined);
      return next;
    };

    function scheduleReleaseRetry(): void {
      if (releaseRetryTimer) return;
      const delayMs = releaseRetryDelayMs;
      releaseRetryDelayMs = Math.min(
        releaseRetryDelayMs * 2,
        REVIEW_SOURCE_LEASE_RELEASE_RETRY_MAX_MS,
      );
      const timer = setTimeout(() => {
        if (releaseRetryTimer === timer) releaseRetryTimer = null;
        void release();
      }, delayMs);
      timer.unref?.();
      releaseRetryTimer = timer;
    }

    const release = (): Promise<void> => {
      if (pendingTerminalCard) return Promise.resolve();
      if (releasePromise) return releasePromise;
      const pending = (async () => {
        if (sourceLeaseAcquired) {
          try {
            await deps.releaseSourceLease({
              sourceSessionId: request.sourceSessionId,
              runId,
              owner: deps.owner,
            });
            sourceLeaseAcquired = false;
          } catch (error) {
            deps.warn('review source lease release failed', {
              sourceSessionId: request.sourceSessionId,
              runId,
              error: error instanceof Error ? error.message : String(error),
            });
            scheduleReleaseRetry();
            return;
          }
        }
        if (releaseRetryTimer) {
          clearTimeout(releaseRetryTimer);
          releaseRetryTimer = null;
        }
        releaseRetryDelayMs = REVIEW_SOURCE_LEASE_RELEASE_RETRY_MS;
        const active = activeReviewsBySource.get(request.sourceSessionId);
        if (active?.runId === runId) activeReviewsBySource.delete(request.sourceSessionId);
        if (activeStopNotifiersByReviewer.get(reviewerSessionId) === noteStopRequested) {
          activeStopNotifiersByReviewer.delete(reviewerSessionId);
        }
      })();
      releasePromise = pending;
      void pending.finally(() => {
        if (releasePromise === pending) releasePromise = null;
      });
      return pending;
    };

    function scheduleTerminalCardRetry(): void {
      if (terminalCardRetryTimer || !pendingTerminalCard) return;
      const delayMs = terminalCardRetryDelayMs;
      terminalCardRetryDelayMs = Math.min(
        terminalCardRetryDelayMs * 2,
        REVIEW_TERMINAL_CARD_RETRY_MAX_MS,
      );
      const timer = setTimeout(() => {
        if (terminalCardRetryTimer === timer) terminalCardRetryTimer = null;
        const pendingCard = pendingTerminalCard;
        if (pendingCard) void persistTerminalCard(pendingCard);
      }, delayMs);
      timer.unref?.();
      terminalCardRetryTimer = timer;
    }

    async function persistTerminalCard(card: ReviewCardWrite): Promise<void> {
      pendingTerminalCard = card;
      try {
        await enqueueSourceCardWrite(() => deps.updateSourceCard(card));
      } catch (error) {
        deps.warn('review terminal card persist failed; retry scheduled', {
          sourceSessionId: request.sourceSessionId,
          runId,
          status: card.meta.status,
          error: error instanceof Error ? error.message : String(error),
        });
        deps.onTerminalWriteError?.();
        if (deps.onTerminalWriteError && (card.meta.failureCode !== 'interrupted' || card.result)) {
          completedResult = '';
          return persistTerminalCard({ ...card, result: '', meta: { ...card.meta, status: 'failed', failureCode: 'interrupted' } });
        }
        scheduleTerminalCardRetry();
        return;
      }
      if (pendingTerminalCard !== card) return;
      terminalCardPersisted = true;
      pendingTerminalCard = null;
      if (terminalCardRetryTimer) {
        clearTimeout(terminalCardRetryTimer);
        terminalCardRetryTimer = null;
      }
      terminalCardRetryDelayMs = REVIEW_TERMINAL_CARD_RETRY_MS;
      await release();
    }

    const disposeReviewerListeners = (): void => {
      disposeReviewEvents?.();
      disposeReviewEvents = null;
      disposeReviewStatus?.();
      disposeReviewStatus = null;
    };
    const closeReviewer = async (): Promise<void> => {
      if (reviewerClosed) return;
      reviewerClosed = true;
      await deps.closeReviewer(reviewerSessionId).catch((error) => {
        deps.warn('reviewer runtime cleanup failed', {
          reviewerSessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
      if (!preparedRunCleaned && preparedRunCleanup) {
        preparedRunCleaned = true;
        await preparedRunCleanup().catch((error) => {
          deps.warn('review evidence cleanup failed', {
            reviewerSessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
    };
    const updateSourceCard = async (
      status: 'completed' | 'failed',
      result: string,
      error?: string,
      failureCode?: ReviewFailureCode,
      needsDelivery?: boolean,
    ): Promise<void> => {
      const currentSourceAgentKind = sourceAgentKind;
      if (!runningMeta || !currentSourceAgentKind) {
        await release();
        return;
      }
      const nextMeta: ReviewRunMeta = {
        ...runningMeta,
        status,
        completedAt: deps.now(),
        ...(failureCode
          ? { failureCode }
          : error
            ? { error: redactSensitiveText(error).slice(0, 2_000) }
            : {}),
      };
      await persistTerminalCard({
        sourceSessionId: request.sourceSessionId,
        sourceCardClientId,
        sourceAgentKind: currentSourceAgentKind,
        meta: nextMeta,
        ...(needsDelivery && { needsDelivery }),
        result,
      });
    };

    try {
      const prepared = await deps.prepareRun({ event, request, runId, reviewerSessionId });
      preparedRunCleanup = prepared.cleanup?.bind(prepared) ?? null;
      await assertSourceAccess();
      const preparedSourceAgentKind = prepared.sourceAgentKind;
      const preparedReplyLanguage = prepared.replyLanguage ?? null;
      sourceAgentKind = preparedSourceAgentKind;
      const startedAt = deps.now();
      if (
        !(await deps.acquireSourceLease({
          sourceSessionId: request.sourceSessionId,
          runId,
          owner: deps.owner,
          createdAt: startedAt,
        }))
      ) {
        throwIpcError('SESSION_RUNNING', 'This task already has a review in progress');
      }
      sourceLeaseAcquired = true;
      runningMeta = {
        version: 1,
        runId,
        sourceSessionId: request.sourceSessionId,
        status: 'running',
        targetKind: prepared.targetKind,
        ...(prepared.workspace ? { workspace: prepared.workspace } : {}),
        startedAt,
        owner: deps.owner,
      };
      await deps.createSourceCard({
        sourceSessionId: request.sourceSessionId,
        sourceCardClientId,
        sourceAgentKind: preparedSourceAgentKind,
        meta: runningMeta,
        result: '',
      });
      sourceCardCreated = true;

      const launch = await prepared.prepareLaunch();
      const startFailure = await launch.verifyBeforeStart();
      if (startFailure) throw new ReviewPreconditionError(startFailure);
      await assertSourceAccess();
      const reviewer = await deps.startReviewer(launch.reviewerCreateOpts);
      const linkedRunningMeta: ReviewRunMeta = { ...runningMeta, reviewerSessionId };
      runningMeta = linkedRunningMeta;

      disposeReviewEvents = reviewer.onEvent((reviewEvent) => {
        if (settled) return;
        if (reviewEvent.type === 'done' && isTurnContinuationBoundaryEvent(reviewEvent)) return;
        const terminalError = reviewEvent.type === 'error' && isTerminalTurnErrorEvent(reviewEvent);
        if (reviewEvent.type !== 'done' && !terminalError) return;
        settled = true;
        settlementCause = 'provider-terminal';
        disposeReviewerListeners();
        terminalFinalization = (async () => {
          if (stopRequested || isCancelledReviewDone(reviewEvent)) {
            await updateSourceCard('failed', '', undefined, 'reviewer-closed');
            await closeReviewer();
            return;
          }
          if (terminalError) {
            const details = terminalErrorDetails(reviewEvent);
            await updateSourceCard('failed', '', details.error, details.failureCode);
            await closeReviewer();
            return;
          }
          await deps.drainPersistQueue();
          const parsed = splitReviewFindingsMarker(
            await deps.readReviewerResult(reviewerSessionId),
          );
          const result = parsed.text;
          if (!result) {
            await updateSourceCard('failed', '', undefined, 'no-visible-result');
            await closeReviewer();
            return;
          }
          completedResult = result;
          const staleReason = await launch.verifyBeforePublish();
          if (staleReason) {
            await updateSourceCard('failed', result, staleReason.message, staleReason.code);
            await closeReviewer();
            return;
          }
          await updateSourceCard('completed', result, undefined, undefined, parsed.findingsCount !== 0);
          if (parsed.findingsCount !== 0 && terminalCardPersisted && deps.forwardResultToSource) {
            await deps
              .forwardResultToSource({
                sourceSessionId: request.sourceSessionId,
                reviewerSessionId,
                runId,
                result,
                findingsCount: parsed.findingsCount,
                replyLanguage: preparedReplyLanguage,
              })
              .catch((error) => {
                deps.warn('review result forward to source failed', {
                  sourceSessionId: request.sourceSessionId,
                  runId,
                  error: error instanceof Error ? error.message : String(error),
                });
              });
          }
          await closeReviewer();
        })().catch(async (error) => {
          deps.warn('review result finalization failed', {
            sourceSessionId: request.sourceSessionId,
            reviewerSessionId,
            error: error instanceof Error ? error.message : String(error),
          });
          await updateSourceCard(
            'failed',
            completedResult,
            error instanceof Error ? error.message : String(error),
          ).catch((cardError) => {
            deps.warn('review failure card retry setup failed', {
              sourceSessionId: request.sourceSessionId,
              reviewerSessionId,
              error: cardError instanceof Error ? cardError.message : String(cardError),
            });
          });
          await closeReviewer();
        });
        void terminalFinalization;
      });
      disposeReviewStatus = reviewer.onStatusChange((status) => {
        if (status !== 'closed' || settled || reviewerClosed) return;
        settled = true;
        settlementCause = 'reviewer-closed';
        disposeReviewerListeners();
        terminalFinalization = (async () => {
          await updateSourceCard('failed', '', undefined, 'reviewer-closed');
          await closeReviewer();
        })().catch(async (error) => {
          deps.warn('reviewer close finalization failed', {
            sourceSessionId: request.sourceSessionId,
            reviewerSessionId,
            error: error instanceof Error ? error.message : String(error),
          });
          await closeReviewer();
        });
        void terminalFinalization;
      });

      await deps.markReviewerStarted(reviewerSessionId, startedAt);
      await assertSourceAccess();
      if (settled) {
        await terminalFinalization;
        throwIpcError('PRECONDITION_FAILED', 'Reviewer task closed before it started');
      }
      deps.broadcastReviewerCreated(reviewerSessionId);
      if (settled) {
        await terminalFinalization;
        throwIpcError('PRECONDITION_FAILED', 'Reviewer task closed before it started');
      }
      await enqueueSourceCardWrite(() =>
        deps.publishReviewerLink({
          sourceSessionId: request.sourceSessionId,
          sourceCardClientId,
          sourceAgentKind: preparedSourceAgentKind,
          meta: linkedRunningMeta,
          result: '',
        }),
      );
      if (settled) {
        await terminalFinalization;
        throwIpcError('PRECONDITION_FAILED', 'Reviewer task closed before it started');
      }

      const sendResult = await reviewer.send(launch.message, {
        planMode: false,
        beforeProviderStart: assertSourceAccess,
        onAccepted: async () => {
          await deps.persistReviewerPrompt({
            reviewerSessionId,
            sourceSessionId: request.sourceSessionId,
            sourceCardClientId,
            runId,
            prompt: prepared.inputSummary || prepared.prompt,
            sourceAgentKind: preparedSourceAgentKind,
          });
          prepared.onAccepted?.();
        },
      });
      if (!sendResult.accepted) {
        if (settled && terminalFinalization) {
          await terminalFinalization;
          throwIpcError(
            'PRECONDITION_FAILED',
            'Reviewer task closed before its start was accepted',
          );
        }
        disposeReviewerListeners();
        settled = true;
        await updateSourceCard('failed', '', undefined, 'cancelled-before-start');
        throwIpcError('SESSION_RUNNING', 'Reviewer was cancelled before it started');
      }
      if (settled) {
        await terminalFinalization;
        if (settlementCause === 'provider-terminal') {
          return { ok: true as const, runId, reviewerSessionId };
        }
        throwIpcError('PRECONDITION_FAILED', 'Reviewer task closed before its start was accepted');
      }
      return { ok: true as const, runId, reviewerSessionId };
    } catch (error) {
      if (terminalFinalization) {
        await terminalFinalization;
        throw error;
      }
      disposeReviewerListeners();
      settled = true;
      await closeReviewer();
      const active = activeReviewsBySource.get(request.sourceSessionId);
      if (active?.runId === runId) {
        if (sourceCardCreated) {
          if (!pendingTerminalCard && !terminalCardPersisted) {
            const message = error instanceof Error ? error.message : String(error);
            const failureCode =
              error instanceof ReviewPreconditionError ? error.reason.code : undefined;
            await updateSourceCard('failed', '', message, failureCode).catch((cardError) => {
              deps.warn('review startup failure card retry setup failed', {
                sourceSessionId: request.sourceSessionId,
                reviewerSessionId,
                error: cardError instanceof Error ? cardError.message : String(cardError),
              });
            });
          }
        } else {
          await release();
        }
      }
      if (error instanceof ReviewPreconditionError) {
        throwIpcError('PRECONDITION_FAILED', error.message);
      }
      throw error;
    }
  };

  return { start,
    noteReviewerStopRequested: (reviewerSessionId: string) =>
      activeStopNotifiersByReviewer.get(reviewerSessionId)?.() ?? false,
  };
}
