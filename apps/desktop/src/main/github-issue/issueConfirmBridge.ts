import type { CindyRegion } from '@cindy/maker-shared/brand-identity';

import { normalizeIssuePublicName } from '../../shared/issuePublicName.js';
import type { IssueHarness } from '../../shared/issueRuntimeMetadata.js';
import { randomUUID } from 'node:crypto';
import { MAKER_PUSH } from '../maker-ipc/channels';
import { HOST_CONFIRM_TIMEOUT_MS } from '../maker-ipc/hostConfirmTiming.js';

export interface IssueDraft {
  title: string;
  body: string;
  type: 'bug' | 'feature';
}

export interface IssueEnvInfo {
  appVersion: string;
  platform: string;
  arch: string;
  osVersion: string;
  harness: IssueHarness;
  modelId: string;
  region: CindyRegion;
}

export type IssueSubmissionIdentity =
  { kind: 'github-user'; login: string } | { kind: 'platform'; login: string };

export interface IssueSubmissionChoices {
  platform: Extract<IssueSubmissionIdentity, { kind: 'platform' }>;
  githubUser?: Extract<IssueSubmissionIdentity, { kind: 'github-user' }>;
}

export type IssueConfirmDecision =
  | {
      confirmed: true;
      title: string;
      body: string;
      type: 'bug' | 'feature';
      submissionIdentity?: IssueSubmissionIdentity;
      publicName?: string;
      uiLanguage?: string;
    }
  | {
      confirmed: false;
      reason: 'cancelled' | 'timeout' | 'session_closed' | 'session_aborted';
    };

export interface IssueConfirmInteractionSnapshot {
  kind: 'issue_confirm';
  remoteConfirmSupported: true;
  requestId: string;
  draft: IssueDraft;
  env: IssueEnvInfo;
  submissionIdentity: Extract<IssueSubmissionIdentity, { kind: 'platform' }>;
  githubUserIdentity?: Extract<IssueSubmissionIdentity, { kind: 'github-user' }>;
  suggestedPublicName?: string;
}

type IssueActivityService = Pick<import('../agent-island/service.js').AgentIslandService,
  'captureIssueConfirmation' | 'invalidateIssueConfirmations' | 'handlePluginSetupInteraction' | 'handleInteractionDismissed'>;

type IssueInteraction = { service: IssueActivityService; isCurrent: () => boolean };

export interface IssueConfirmBridgeDeps {
  activity?: {
    service: (sessionId: string) => IssueActivityService | null | undefined;
    muted: (sessionId: string) => boolean;
    generation: () => number;
    send: (payload: {
      sessionId: string; requestId: string; eventId: string; kind: 'needs-reply';
      title: string; fallbackBody: string; generation: number;
    }) => void;
    title: () => string;
    detail: () => string;
  };
  broadcast: (channel: string, payload: unknown) => void;
  timeoutMs?: number;
  logger?: { warn: (...args: unknown[]) => void };
  onDesktopOnlyConfirmPending?: (sessionId: string) => void;
}

interface PendingConfirmEntry {
  activityService?: IssueActivityService;
  sessionId: string;
  request: IssueConfirmInteractionSnapshot;
  submissionChoices: IssueSubmissionChoices;
  isCurrentOwner?: () => boolean;
  resolve: (decision: IssueConfirmDecision) => void;
  timeoutId: ReturnType<typeof setTimeout>;
}

export class IssueConfirmBridge {
  private readonly pending = new Map<string, PendingConfirmEntry>();

  constructor(private readonly deps: IssueConfirmBridgeDeps) {}

  captureInteraction(sessionId: string): IssueInteraction | null {
    const service = this.deps.activity?.service(sessionId);
    return service ? { service, isCurrent: service.captureIssueConfirmation(sessionId) } : null;
  }

  request(
    sessionId: string,
    draft: IssueDraft,
    env: IssueEnvInfo,
    submissionChoices: IssueSubmissionChoices,
    suggestedPublicName?: string,
    isCurrentOwner?: () => boolean,
    interaction = this.captureInteraction(sessionId),
  ): Promise<IssueConfirmDecision> {
    if (interaction && !interaction.isCurrent()) {
      return Promise.resolve({ confirmed: false, reason: 'session_aborted' });
    }
    const requestId = `issue-confirm-${randomUUID()}`;
    const request: IssueConfirmInteractionSnapshot = {
      kind: 'issue_confirm',
      remoteConfirmSupported: true,
      requestId,
      draft,
      env,
      submissionIdentity: submissionChoices.platform,
      ...(submissionChoices.githubUser ? { githubUserIdentity: submissionChoices.githubUser } : {}),
      suggestedPublicName,
    };
    return new Promise<IssueConfirmDecision>((resolve) => {
      const timeoutMs = this.deps.timeoutMs ?? HOST_CONFIRM_TIMEOUT_MS;
      const timeoutId = setTimeout(() => {
        this.settle(requestId, { confirmed: false, reason: 'timeout' }, 'timeout');
      }, timeoutMs);
      const entry: PendingConfirmEntry = {
        sessionId,
        request,
        submissionChoices,
        isCurrentOwner,
        resolve,
        timeoutId,
      };
      this.pending.set(requestId, entry);
      this.deps.broadcast(MAKER_PUSH.INTERACTION_REQUEST, {
        sessionId,
        request,
      });
      void this.notifyPending(entry, interaction).catch(() => this.deps.logger?.warn('issue-confirm: activity notification failed'));
      try {
        this.deps.onDesktopOnlyConfirmPending?.(sessionId);
      } catch (err) {
        this.deps.logger?.warn('onDesktopOnlyConfirmPending threw (ignored)', {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });
  }

  private async notifyPending(entry: PendingConfirmEntry, interaction: IssueInteraction | null): Promise<void> {
    const { activity } = this.deps;
    const { sessionId, request: { requestId }, isCurrentOwner } = entry;
    if (!activity || !interaction || !isCurrentOwner) return;
    const { service } = interaction;
    const isCurrent = () => this.pending.has(requestId) && isCurrentOwner() &&
      activity.service(sessionId) === service && interaction.isCurrent();
    if (!isCurrent()) return;
    entry.activityService = service;
    const generation = activity.generation();
    const fallbackBody = activity.detail();
    service.handlePluginSetupInteraction(sessionId, requestId, fallbackBody, 'issue_confirm');
    if (activity.muted(sessionId)) return;
    await Promise.resolve();
    if (!isCurrent() || activity.muted(sessionId)) return;
    activity.send({
      sessionId, requestId, eventId: requestId, kind: 'needs-reply',
      title: activity.title(), fallbackBody, generation,
    });
  }

  pendingSessionIds(ids: Iterable<string>): Set<string> {
    const requested = new Set(ids);
    const result = new Set<string>();
    for (const { sessionId, isCurrentOwner } of this.pending.values()) {
      if (requested.has(sessionId) && isCurrentOwner?.()) result.add(sessionId);
    }
    return result;
  }

  pendingSnapshots(sessionId?: string): Array<{
    sessionId: string;
    request: IssueConfirmInteractionSnapshot;
  }> {
    return Array.from(this.pending.values())
      .filter((entry) => sessionId === undefined || entry.sessionId === sessionId)
      .map((entry) => ({ sessionId: entry.sessionId, request: entry.request }));
  }

  resolve(requestId: string, rawDecision: unknown): boolean {
    const entry = this.pending.get(requestId);
    if (!entry) return false;
    let decision = parseDecision(rawDecision, entry.submissionChoices);
    if (!decision) {
      this.deps.logger?.warn('issue-confirm: invalid decision shape, fallback to cancelled', {
        requestId,
      });
      decision = { confirmed: false, reason: 'cancelled' };
    }
    this.settlePending(requestId, entry, decision);
    this.deps.broadcast(MAKER_PUSH.INTERACTION_DISMISSED, {
      sessionId: entry.sessionId,
      requestId,
      reason: 'resolved',
      resolvedAs: decision.confirmed ? 'allow' : 'deny',
    });
    return true;
  }

  cleanupForSession(sessionId: string, reason: 'session_closed' | 'session_aborted'): void {
    this.deps.activity?.service(sessionId)?.invalidateIssueConfirmations(sessionId);
    for (const [requestId, entry] of Array.from(this.pending.entries())) {
      if (entry.sessionId !== sessionId) continue;
      this.settle(requestId, { confirmed: false, reason }, reason);
    }
  }

  private settle(
    requestId: string,
    decision: IssueConfirmDecision & { confirmed: false },
    dismissReason: string,
  ): void {
    const entry = this.pending.get(requestId);
    if (!entry) return;
    this.settlePending(requestId, entry, decision);
    this.deps.broadcast(MAKER_PUSH.INTERACTION_DISMISSED, {
      sessionId: entry.sessionId,
      requestId,
      reason: dismissReason,
      resolvedAs: 'deny',
    });
  }

  private settlePending(
    requestId: string,
    entry: PendingConfirmEntry,
    decision: IssueConfirmDecision,
  ): void {
    this.pending.delete(requestId);
    clearTimeout(entry.timeoutId);
    entry.resolve(decision);
    try {
      entry.activityService?.handleInteractionDismissed(entry.sessionId, requestId, {
        localOnly: !entry.isCurrentOwner?.(),
      });
    } catch {
      this.deps.logger?.warn('issue-confirm: activity dismissal failed');
    }
  }
}

let currentBridge: IssueConfirmBridge | null = null;

export function getIssueConfirmBridge(): IssueConfirmBridge | null {
  return currentBridge;
}

export function setIssueConfirmBridge(bridge: IssueConfirmBridge | null): void {
  currentBridge = bridge;
}

function parseDecision(
  raw: unknown,
  submissionChoices: IssueSubmissionChoices,
): IssueConfirmDecision | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.confirmed === false) {
    return { confirmed: false, reason: 'cancelled' };
  }
  if (
    obj.confirmed === true &&
    typeof obj.title === 'string' &&
    obj.title.trim().length > 0 &&
    typeof obj.body === 'string' &&
    obj.body.trim().length > 0 &&
    (obj.type === 'bug' || obj.type === 'feature')
  ) {
    const submissionIdentity = parseSelectedIdentity(obj.submissionIdentity, submissionChoices);
    if (!submissionIdentity) return null;
    const publicName =
      submissionIdentity.kind === 'platform' ? normalizeIssuePublicName(obj.publicName) : undefined;
    if (submissionIdentity.kind === 'platform' && !publicName) return null;
    return {
      confirmed: true,
      title: obj.title.trim(),
      body: obj.body.trim(),
      type: obj.type,
      submissionIdentity,
      ...(publicName ? { publicName } : {}),
      uiLanguage: typeof obj.uiLanguage === 'string' ? obj.uiLanguage : undefined,
    };
  }
  return null;
}

function parseSelectedIdentity(
  raw: unknown,
  choices: IssueSubmissionChoices,
): IssueSubmissionIdentity | null {
  if (raw === undefined) return choices.platform;
  if (!raw || typeof raw !== 'object') return null;
  const identity = raw as Record<string, unknown>;
  if (identity.kind === 'platform' && identity.login === choices.platform.login) {
    return choices.platform;
  }
  if (
    identity.kind === 'github-user' &&
    choices.githubUser &&
    identity.login === choices.githubUser.login
  ) {
    return choices.githubUser;
  }
  return null;
}
