import { randomUUID } from 'node:crypto';
import path from 'node:path';

import { isTurnContinuationBoundaryEvent } from '@cindy/maker-shared/turn-continuation';
import {
  parseToolLoopErrorDetails,
  type ToolLoopErrorDetails,
} from '@cindy/maker-shared/tool-loop-error';

import {
  LEARN_TERMINAL_STATUSES,
  type LearnEventPayload,
  type LearnProvenance,
  type LearnRunPublic,
  type LearnRunStatus,
  type LearnStartRequest,
} from '../../shared/learnTypes';
import type { FileChange } from '../skillhub/snapshot';
import type { SkillInstallLockOwner } from '../skillhub/installLock';
import type { SkillMutationRelease } from '../skillhub/sharedMutationLease';
import { prependHandoffToUserMessage } from '../maker-ipc/agentHandoff';
import type { EvidenceSearchFn } from './evidence';
import { collectEvidence } from './evidence';
import { extractKeywords } from './evidence.pure';
import { buildLearnPrompt } from './promptBuilder';
import { redactSensitive } from './redaction';
import type { ScanStagingResult } from './stagingCore';
import type { ProposalFile } from './stagingValidation.pure';
import {
  MAX_PROPOSAL_TOTAL_BYTES,
  computeProposalFingerprint,
  computeLegacyProposalFingerprint,
  isExcludedProposalPath,
  validateProposal,
} from './stagingValidation.pure';
import type { ApplyProposalParams, ApplyProposalResult } from './apply';

export interface LearnRunStoreLike {
  load(): Promise<void>;
  list(): LearnRunPublic[];
  get(runId: string): LearnRunPublic | undefined;
  put(run: LearnRunPublic, beforeCommit?: () => void): Promise<void>;
}

const DEFAULT_TURN_TIMEOUT_MS = 15 * 60 * 1000;
const AWAITING_REVIEW_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export class LearnError extends Error {
  constructor(
    public code: 'LEARN_BUSY' | 'LEARN_INVALID_STATE' | 'INVALID_PARAMS' | 'NOT_FOUND' | 'INTERNAL',
    message: string,
  ) {
    super(message);
    this.name = 'LearnError';
  }
}

interface LearnTerminalError extends Error {
  reason?: string;
  toolLoop?: ToolLoopErrorDetails;
}

export type LearnSessionSendResult =
  | { accepted: true }
  | { accepted: false; reason?: string };

export interface LearnSessionLike {
  id: string;
  send(
    message: { type: 'user'; content: string },
    opts?: { onAccepted?: (signal?: AbortSignal) => Promise<void> | void },
  ): Promise<LearnSessionSendResult>;
  onEvent(listener: (ev: LearnTurnEvent & { turnContinuationId?: number }) => void): () => void;
  onStatusChange?(listener: (status: string) => void): () => void;
  getStatus?(): string;
  abort(): Promise<void>;
}

type LearnTurnEvent = {
  type: string;
  data?: unknown;
  sessionInstanceId?: string;
  sessionTurnGeneration?: number;
  turnScope?: string;
  hostProjection?: unknown;
};

export interface LearnTurnDriver {
  start(session: LearnSessionLike, options: {
    message: { type: 'user'; content: string };
    persist(check: () => void): Promise<void>;
    observe(event: LearnTurnEvent): void;
  }): { done: Promise<LearnTurnEvent>; stop(): Promise<void> };
  revisionActive(session: LearnSessionLike, event: LearnTurnEvent): boolean;
  revisionSettled(session: LearnSessionLike, event: LearnTurnEvent): Promise<boolean>;
  discardRevision(session: LearnSessionLike, discard: () => Promise<void>, assertAuthorized?: () => void): Promise<void>;
  retireRevision(session: LearnSessionLike): Promise<void>;
}

export interface LearnApplyContext {
  lease: SkillMutationRelease;
  reviewedProposalFingerprint: string;
  recheckTarget(): Promise<void>;
  assertAuthorized?: () => void;
  onCommit?: (result: ApplyProposalResult) => void;
}

class LearnTurnNotDrained extends Error {}

export interface LearnControllerDeps {
  createSession(opts: { id: string; workingDir: string; title: string; originSessionId?: string }): Promise<LearnSessionLike>;

  isTerminalErrorEvent(ev: { type: string; data?: unknown }): boolean;
  search: EvidenceSearchFn;
  store: LearnRunStoreLike;
  broadcast(payload: LearnEventPayload): void;
  staging: {
    create(runId: string): Promise<string>;
    scan(runId: string): Promise<ScanStagingResult>;
    cleanup(runId: string): Promise<void>;
    renameProposalDir(absPath: string, newName: string): Promise<string>;
    freezeProposal(runId: string, dirName: string): Promise<string>;
    collectProposal(absPath: string): Promise<{ files: ProposalFile[]; violations: string[] }>;
    unfreezeProposal(frozenAbsPath: string, runId: string): Promise<void>;
    dirForRun(runId: string): string;
    writeReferenceFiles(runId: string, slug: string, files: Array<{ path: string; content: string }>): Promise<string>;
  };
  applyProposal(params: ApplyProposalParams, context: LearnApplyContext): Promise<ApplyProposalResult>;
  computeDiff(
    oldDir: string | null,
    newDir: string,
    opts?: {
      skipOld?: (rel: string, size: number | null) => boolean;
      skipNew?: (rel: string, size: number | null) => boolean;
    },
  ): Promise<FileChange[]>;
  computeExcludedOldSideRemovals?(oldDir: string, newDir: string): Promise<FileChange[]>;
  computeTargetFingerprint(targetDir: string): Promise<string>;
  resolveInstalledSkillDir(name: string): string;
  resolveInstalledSkillDirs?(name: string): string[];
  dirExists(dir: string): Promise<boolean>;
  readFileText(filePath: string): Promise<string | null>;
  persistUserMessage(sessionId: string, content: string, check?: () => void): Promise<void>;
  backfillSessionMeta(sessionId: string): Promise<void>;
  beforeDispatchUserTurn?: (sessionId: string, signal?: AbortSignal) => void | Promise<void>;
  onUndispatchedUserTurn?: (sessionId: string) => void;
  peekPendingHandoff?: (sessionId: string) => Promise<string | null>;
  consumePendingHandoff?: (sessionId: string) => void;
  getAppLocale(): string;
  getCurrentDataOwnerId(): string | null;
  waitForStartupSweep?(): Promise<void>;
  wasProposalInstalled?(run: LearnRunPublic): Promise<boolean>;
  collectProfile(originWorkdir: string | null): Promise<{ block: string; used: boolean }>;
  getSessionWorkdir(sessionId: string): Promise<string | null>;
  getConversationBlock(sessionId: string): Promise<string>;
  getInstalledSkillsIndex(): Promise<string>;
  fetchHubSkill?: (slug: string, catalogScope?: 'market' | 'team') => Promise<{
    name: string;
    description: string;
    content: string;
    files?: Array<{ path: string; content: string }>;
    omittedFiles?: Array<{ path: string; reason: string }>;
  } | null>;
  logger: { info(...a: unknown[]): void; warn(...a: unknown[]): void; error(...a: unknown[]): void };
  turnTimeoutMs?: number;
  now?: () => number;
}

export interface LearnSkillMutationPorts {
  tryAcquire(skillName: string): (() => void) | null;
  getOwner(skillName: string): SkillInstallLockOwner | null;
  acquireShared(skillName: string, assertAuthorized?: () => void): Promise<SkillMutationRelease | null>;
}

interface ActiveTurn {
  runId: string;
  session: LearnSessionLike;
  stopAndDrain?: () => Promise<void>;
  stopRequested?: boolean;
  stopListening?: () => void;
  timeoutHandle?: ReturnType<typeof setTimeout>;
  rejectTurn?: (err: Error) => void;
}

interface RevisionWatcher {
  session: LearnSessionLike;
  stopListening: () => void;
}

interface PendingSessionDrain {
  stop(): Promise<void>;
  revision?: LearnSessionLike;
  task?: Promise<void>;
}

export class LearnController {
  private active: ActiveTurn | null = null;
  private readonly reviewActionLocks = new Set<string>();
  private readonly reviewActionPromises = new Map<string, Promise<void>>();
  private watchers = new Map<string, RevisionWatcher>();
  private readonly revisionTurnActive = new Map<string, number | undefined>();
  private readonly revisionRescans = new Map<string, Promise<void>>();
  private readonly pendingErrorRescans = new Map<string, PromiseWithResolvers<boolean> & { count: number }>();
  private readonly revisionCounts = new Map<string, number>();
  private disposed = false;
  private readonly creatingSessions = new Map<string, Promise<LearnSessionLike | null>>();
  private readonly writingReferences = new Map<string, Promise<string>>();
  private readonly pendingSessionDrains = new Map<string, PendingSessionDrain>();

  constructor(
    private readonly deps: LearnControllerDeps,
    private readonly skillMutation: LearnSkillMutationPorts,
    private readonly turnDriver: LearnTurnDriver | null,
  ) {}

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private resolveInstalledSkillDirs(name: string): string[] {
    const dirs = this.deps.resolveInstalledSkillDirs?.(name) ?? [
      this.deps.resolveInstalledSkillDir(name),
    ];
    return [...new Set(dirs.filter(Boolean))];
  }

  private async computeCombinedTargetFingerprint(name: string): Promise<string | null> {
    const parts: string[] = [];
    for (const dir of this.resolveInstalledSkillDirs(name)) {
      if (!(await this.deps.dirExists(dir))) continue;
      parts.push(`${dir}:${await this.deps.computeTargetFingerprint(dir)}`);
    }
    return parts.length > 0 ? parts.join('|') : null;
  }

  private async findInstalledSkillDir(name: string): Promise<string | null> {
    for (const dir of this.resolveInstalledSkillDirs(name)) {
      if (await this.deps.dirExists(dir)) return dir;
    }
    return null;
  }

  async resume(): Promise<Set<string>> {
    await this.deps.store.load();
    const keep = new Set<string>();
    for (const run of this.deps.store.list()) {
      if (!this.ownedByCurrentDataOwner(run)) continue;
      if (run.status === 'collecting' || run.status === 'distilling') {
        await this.update(run, { status: 'failed', error: 'interrupted by app restart' });
        continue;
      }
      if (run.status === 'awaiting-review') {
        if (await this.deps.wasProposalInstalled?.(run)) {
          await this.update(run, { status: 'applied' });
          continue;
        }
        const tooOld = this.now() - run.updatedAt > AWAITING_REVIEW_MAX_AGE_MS;
        const proposalDir = this.proposalDirOf(run);
        const alive = proposalDir ? await this.deps.dirExists(proposalDir) : false;
        if (tooOld || !alive) {
          await this.update(run, { status: 'expired' });
          continue;
        }
        keep.add(run.runId);
      }
    }
    return keep;
  }

  async listRuns(): Promise<LearnRunPublic[]> {
    await this.deps.store.load();
    return this.deps.store.list().filter((r) => this.ownedByCurrentDataOwner(r));
  }

  private ownedByCurrentDataOwner(run: LearnRunPublic): boolean {
    const runOwnerId = run.dataOwnerId ?? run.ownerUserId;
    if (!runOwnerId) return true;
    return runOwnerId === this.deps.getCurrentDataOwnerId();
  }

  private mustGet(runId: string): LearnRunPublic {
    const run = this.deps.store.get(runId);
    if (!run || !this.ownedByCurrentDataOwner(run)) {
      throw new LearnError('NOT_FOUND', `learn run ${runId} not found`);
    }
    return run;
  }

  private proposalDirOf(run: LearnRunPublic): string | null {
    if (!run.skillName) return null;
    return path.join(this.deps.staging.dirForRun(run.runId), run.skillName);
  }

  async startLearn(req: LearnStartRequest, beforeAccept?: () => void): Promise<{ runId: string }> {
    await this.deps.waitForStartupSweep?.();
    if (this.disposed) {
      throw new LearnError('INTERNAL', 'learn controller is disposed (account switching?)');
    }
    await this.deps.store.load();
    const input = (req.input ?? '').trim();
    if (req.sourceKind !== 'freetext' && req.sourceKind !== 'session' && req.sourceKind !== 'hub') {
      throw new LearnError('INVALID_PARAMS', `unknown sourceKind: ${String(req.sourceKind)}`);
    }
    if (req.sourceKind === 'freetext' && !input) {
      throw new LearnError('INVALID_PARAMS', 'learn request text is required');
    }
    if (req.sourceKind === 'session' && !req.originSessionId) {
      throw new LearnError('INVALID_PARAMS', 'session source requires the origin session');
    }
    if (
      req.sourceKind === 'session'
      && req.originSessionId
      && !(await this.deps.getConversationBlock(req.originSessionId))
    ) {
      throw new LearnError(
        'INVALID_PARAMS',
        'the origin conversation has no distillable content',
      );
    }
    if (req.sourceKind === 'hub' && !req.hubSlug) {
      throw new LearnError('INVALID_PARAMS', 'hubSlug is required for hub source');
    }
    if (req.sourceKind === 'hub' && req.hubSlug && !/^[a-z0-9][a-z0-9-]*$/.test(req.hubSlug)) {
      throw new LearnError('INVALID_PARAMS', `invalid hubSlug: ${req.hubSlug}`);
    }
    if (req.sourceKind === 'hub' && req.hubCatalogScope && req.hubCatalogScope !== 'market' && req.hubCatalogScope !== 'team') {
      throw new LearnError('INVALID_PARAMS', `invalid hubCatalogScope: ${String(req.hubCatalogScope)}`);
    }
    if (req.sourceKind === 'hub' && !this.deps.fetchHubSkill) {
      throw new LearnError('INVALID_PARAMS', 'hub source is not available');
    }
    const inFlight = this.deps.store
      .list()
      .find(
        (r) =>
          this.ownedByCurrentDataOwner(r) &&
          (r.status === 'collecting' || r.status === 'distilling'),
      );
    const activeRunId = this.active?.stopAndDrain ? this.active.runId : inFlight?.runId;
    if (activeRunId) {
      throw new LearnError('LEARN_BUSY', `learn run ${activeRunId} is already in progress`);
    }

    const runId = randomUUID();
    const dataOwnerId = this.deps.getCurrentDataOwnerId();
    const run: LearnRunPublic = {
      runId,
      status: 'collecting',
      sourceKind: req.sourceKind,
      ...(dataOwnerId ? { dataOwnerId } : {}),
      input,
      ...(req.hubSlug ? { hubSlug: req.hubSlug } : {}),
      ...(req.sourceKind === 'hub' ? { hubCatalogScope: req.hubCatalogScope ?? 'market' } : {}),
      ...(req.originSessionId ? { originSessionId: req.originSessionId } : {}),
      usedSessionEvidence: false,
      createdAt: this.now(),
      updatedAt: this.now(),
    };
    await this.deps.store.put(run, beforeAccept);
    this.deps.broadcast({ type: 'state-changed', run });

    void this.runPipeline(runId).catch(async (err) => {
      this.deps.logger.error('[learn] pipeline failed', { runId, error: String(err) });
      const current = this.deps.store.get(runId);
      if (err instanceof LearnTurnNotDrained) {
        if (current?.status === 'distilling') await this.update(current, { error: err.message });
      } else if (current && current.status !== 'failed' && current.status !== 'cancelled') {
        await this.fail(current, err instanceof Error ? err : String(err));
      }
    }).catch(err => this.deps.logger.warn('[learn] pipeline settlement unavailable', { runId, error: String(err) }));

    return { runId };
  }

  private async runPipeline(runId: string): Promise<void> {
    let run = this.mustGet(runId);
    const stagingDir = await this.deps.staging.create(runId);

    let referenceSkillContent: string | undefined;
    let referenceFilesDir: string | undefined;
    let referenceFilesOmissions: Array<{ path: string; reason: string }> | undefined;
    let evidenceQuery = run.input;
    if (run.sourceKind === 'hub' && run.hubSlug && this.deps.fetchHubSkill) {
      const hub = await this.deps.fetchHubSkill(run.hubSlug, run.hubCatalogScope ?? 'market');
      if (!hub) throw new LearnError('NOT_FOUND', `hub skill ${run.hubSlug} not found`);
      const afterFetch = this.mustGet(runId);
      if (afterFetch.status !== 'collecting') return;
      if (this.disposed) {
        await this.cancelInFlightRunForDispose(afterFetch);
        return;
      }
      referenceSkillContent = hub.content;
      if (hub.files && hub.files.length > 0) {
        const write = this.deps.staging.writeReferenceFiles(runId, run.hubSlug, hub.files);
        if (this.turnDriver) this.writingReferences.set(runId, write);
        try { await write; }
        finally { this.writingReferences.delete(runId); }
        referenceFilesDir = `./_reference/${run.hubSlug}/`;
      }
      referenceFilesOmissions = hub.omittedFiles;
      evidenceQuery = [run.input, extractKeywords(hub.name, hub.description)].filter(Boolean).join(' ');
    }

    let conversationBlock = '';
    if (run.sourceKind === 'session' && run.originSessionId) {
      conversationBlock = await this.deps.getConversationBlock(run.originSessionId);
      if (!conversationBlock) {
        throw new LearnError('INVALID_PARAMS', 'the origin conversation has no distillable content');
      }
      evidenceQuery = '';
    }

    const evidence = await collectEvidence(evidenceQuery, this.deps.search);
    const originWorkdir = run.originSessionId
      ? await this.deps.getSessionWorkdir(run.originSessionId).catch(() => null)
      : null;
    const profile = await this.deps.collectProfile(originWorkdir);

    let existingSkillContent: string | undefined;
    if (run.sourceKind === 'hub' && run.hubSlug) {
      const installedDir = await this.findInstalledSkillDir(run.hubSlug);
      if (installedDir) {
        const raw = await this.deps.readFileText(path.join(installedDir, 'SKILL.md'));
        existingSkillContent = raw != null ? redactSensitive(raw).text : undefined;
      }
    }

    run = await this.update(run, {
      usedSessionEvidence:
        evidence.usedSessionEvidence ||
        profile.used ||
        conversationBlock.length > 0 ||
        existingSkillContent != null,
    });
    if (run.status !== 'collecting') return;
    if (this.disposed) {
      await this.cancelInFlightRunForDispose(run);
      return;
    }

    const installedSkillsIndex = await this.deps.getInstalledSkillsIndex().catch(() => '');
    const defaultRequest =
      run.sourceKind === 'session'
        ? 'Distill the repeatable workflow(s) from the current conversation below into a reusable skill.'
        : `Distill a reusable skill from the reference skill below.`;
    const prompt = buildLearnPrompt({
      userRequest: run.input || defaultRequest,
      appLocale: this.deps.getAppLocale(),
      evidenceBlock: evidence.block,
      userProfileBlock: profile.block,
      conversationBlock,
      installedSkillsIndex,
      referenceSkillContent,
      referenceFilesDir,
      referenceFilesOmissions,
      existingSkillContent,
    });

    const beforeCreate = this.mustGet(runId);
    if (beforeCreate.status !== 'collecting') return;
    if (this.disposed) {
      await this.cancelInFlightRunForDispose(beforeCreate);
      return;
    }
    const title = `[Learn] ${(run.input || run.hubSlug || '').slice(0, 40)}`;
    const create = this.createDistillSession(run, stagingDir, title);
    if (this.turnDriver) this.creatingSessions.set(runId, create);
    let session: LearnSessionLike | null;
    try { session = await create; }
    finally { this.creatingSessions.delete(runId); }
    if (!session) return;
    if (this.turnDriver && (this.disposed || this.mustGet(runId).status !== 'distilling')) return;

    const cleanMessage =
      run.sourceKind === 'hub'
        ? `/learn hub:${run.hubCatalogScope ?? 'market'}:${run.hubSlug}`
        : run.sourceKind === 'session'
          ? '/learn (distill current conversation)'
          : `/learn ${run.input}`;
    await this.runDistillTurn(runId, session, prompt, cleanMessage);
  }

  private async createDistillSession(run: LearnRunPublic, workingDir: string, title: string) {
    const session = await this.deps.createSession({
      id: randomUUID(), workingDir, title,
      ...(run.originSessionId ? { originSessionId: run.originSessionId } : {}),
    });
    if (this.turnDriver && (this.disposed || this.mustGet(run.runId).status !== 'collecting')) {
      await this.drainSession(run.runId, () => session.abort());
      return null;
    }
    let afterCreate: LearnRunPublic;
    try {
      await this.deps.backfillSessionMeta(session.id);
      afterCreate = await this.update(run, { status: 'distilling', sessionId: session.id });
    } catch (error) {
      if (this.turnDriver) await this.drainSession(run.runId, () => session.abort());
      throw error;
    }
    if (afterCreate.status !== 'distilling' || this.disposed) {
      if (this.turnDriver) await this.drainSession(run.runId, () => session.abort());
      else void session.abort().catch(() => undefined);
      if (this.disposed && afterCreate.status === 'distilling') {
        await this.update(afterCreate, {
          status: 'cancelled',
          error: 'learn host disposed (account switch)',
        }).catch(() => undefined);
      }
      return null;
    }
    return session;
  }

  private drainSession(runId: string, stop: () => Promise<void>, revision?: LearnSessionLike): Promise<void> {
    const pending = this.pendingSessionDrains.get(runId) ?? { stop, revision };
    this.pendingSessionDrains.set(runId, pending);
    return pending.task ??= Promise.resolve().then(pending.stop).then(() => {
      this.pendingSessionDrains.delete(runId);
    }, () => {
      pending.task = undefined;
      throw new LearnTurnNotDrained('Learn session could not be drained');
    });
  }

  private async runDistillTurn(
    runId: string,
    session: LearnSessionLike,
    prompt: string,
    cleanMessage: string,
  ): Promise<void> {
    const assistantText = this.turnDriver
      ? await this.runHostDistillTurn(this.turnDriver, runId, session, prompt, cleanMessage)
      : await this.runEmbeddedDistillTurn(runId, session, prompt, cleanMessage);
    if (assistantText !== undefined) await this.reviewDistilledProposal(runId, session, assistantText);
  }

  private async runHostDistillTurn(
    driver: LearnTurnDriver, runId: string, session: LearnSessionLike, prompt: string, cleanMessage: string,
  ): Promise<string | undefined> {
    let assistantText = '';
    const turn = driver.start(session, {
      message: { type: 'user', content: prompt },
      persist: check => this.deps.persistUserMessage(session.id, cleanMessage, check),
      observe: event => { assistantText = collectAssistantText(assistantText, event); },
    });
    const timeoutMs = this.deps.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
    const timeout = Promise.withResolvers<never>();
    const timeoutHandle = setTimeout(() => {
      timeout.reject(new Error(`distillation timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    const active: ActiveTurn = { runId, session, stopAndDrain: turn.stop, timeoutHandle };
    this.active = active;
    let terminal: LearnTurnEvent;
    try {
      terminal = await Promise.race([turn.done, timeout.promise]);
    } catch (error) {
      if (active.stopRequested) return;
      try { await turn.stop(); }
      catch { throw new LearnTurnNotDrained('Learn turn could not be drained'); }
      if (active.stopRequested) return;
      this.clearActive(runId);
      throw error;
    } finally {
      clearTimeout(timeoutHandle);
    }
    if (active.stopRequested) return;
    this.clearActive(runId);
    if (this.deps.isTerminalErrorEvent(terminal)) throw extractTerminalError(terminal.data);
    return assistantText;
  }

  private async runEmbeddedDistillTurn(
    runId: string, session: LearnSessionLike, prompt: string, cleanMessage: string,
  ): Promise<string | undefined> {
    let assistantText = '';
    const turnFinished = new Promise<void>((resolve, reject) => {
      let off: () => void = () => undefined;
      off = session.onEvent((ev) => {
        if (ev.type === 'text') {
          assistantText = collectAssistantText(assistantText, ev);
          return;
        }
        if (ev.type === 'done') {
          if (isTurnContinuationBoundaryEvent(ev)) return;
          off();
          resolve();
        } else if (this.deps.isTerminalErrorEvent(ev)) {
          off();
          reject(extractTerminalError(ev.data));
        }
      });
      this.active = { runId, session, stopListening: off, rejectTurn: reject };
    });
    void turnFinished.catch(() => undefined);

    const timeoutMs = this.deps.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
    const timedOut = new Promise<never>((_resolve, reject) => {
      const handle = setTimeout(() => {
        void session.abort().catch(() => undefined);
        reject(new Error(`distillation timed out after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      if (this.active?.runId === runId) this.active.timeoutHandle = handle;
    });
    void timedOut.catch(() => undefined);

    let baselineStarted = false;
    try {
      const pendingHandoff = await this.deps.peekPendingHandoff?.(session.id) ?? null;
      if (this.disposed || this.active?.runId !== runId) return;

      const outgoingMessage = pendingHandoff
        ? (prependHandoffToUserMessage({ type: 'user', content: prompt }, pendingHandoff) as { type: 'user'; content: string })
        : { type: 'user' as const, content: prompt };
      const sendResult = await session.send(
        outgoingMessage,
        {
          onAccepted: async (signal) => {
            await this.deps.persistUserMessage(session.id, cleanMessage).catch((err) => {
              this.deps.logger.warn('[learn] persist user message failed (non-fatal)', err);
            });
            if (this.deps.beforeDispatchUserTurn) {
              await this.deps.beforeDispatchUserTurn(session.id, signal);
              baselineStarted = true;
            }
          },
        },
      );
      if (!sendResult.accepted) {
        if (baselineStarted) {
          this.deps.onUndispatchedUserTurn?.(session.id);
          baselineStarted = false;
        }
        throw new Error(`distillation send was not accepted${sendResult.reason ? `: ${sendResult.reason}` : ''}`);
      }
      if (pendingHandoff) {
        this.deps.consumePendingHandoff?.(session.id);
      }
      baselineStarted = false;
      await Promise.race([turnFinished, timedOut]);
    } catch (err) {
      if (baselineStarted) {
        this.deps.onUndispatchedUserTurn?.(session.id);
        baselineStarted = false;
      }
      throw err;
    } finally {
      this.clearActive(runId);
    }
    return assistantText;
  }

  private async reviewDistilledProposal(runId: string, session: LearnSessionLike, assistantText: string) {
    const run = this.mustGet(runId);
    if (run.status !== 'distilling') return;

    const settleProblem = async (reason: string): Promise<void> => {
      await this.fail(run, reason, assistantText);
    };

    const scan = await this.deps.staging.scan(runId);
    if (this.turnDriver && this.mustGet(runId).status !== 'distilling') return;
    if (scan.candidates.length === 0) {
      await settleProblem('the agent produced no skill directory');
      return;
    }
    if (scan.candidates.length > 1) {
      await settleProblem(`expected exactly one skill directory, got ${scan.candidates.length}`);
      return;
    }
    const candidate = scan.candidates[0];
    const verdict = validateProposal({
      dirName: candidate.dirName,
      files: candidate.files,
      violations: candidate.violations,
    });
    if (!verdict.ok) {
      await settleProblem(verdict.reason);
      return;
    }
    if (verdict.needsRename) {
      try {
        await this.deps.staging.renameProposalDir(candidate.absPath, verdict.skillName);
      } catch (err) {
        await settleProblem(`rename proposal dir failed: ${String(err)}`);
        return;
      }
    }

    const improvedLocalSkill = (await this.findInstalledSkillDir(verdict.skillName)) != null;

    const settled = await this.update(run, {
      status: 'awaiting-review',
      skillName: verdict.skillName,
      proposalFiles: candidate.files.map((f) => f.relPath),
      proposalFingerprint: computeProposalFingerprint(candidate.files),
      reviewedProposalFingerprint: undefined,
      reviewTargetFingerprint: undefined,
      redactionWarnings: verdict.redactionWarnings,
      assistantText,
      error: undefined,
      ...(improvedLocalSkill ? { usedSessionEvidence: true } : {}),
    });
    if (settled.status === 'awaiting-review') {
      this.attachRevisionWatcher(runId, session);
    }
  }

  private attachRevisionWatcher(runId: string, session: LearnSessionLike): void {
    this.detachWatcher(runId);
    if (session.getStatus?.() === 'closed') return;
    let settling = false;
    let rescanPending = false;
    const scheduleRescan = (): void => {
      const watcher = this.watchers.get(runId);
      const run = this.deps.store.get(runId);
      if (!watcher || !run || run.status !== 'awaiting-review') {
        this.detachWatcher(runId);
        return;
      }
      this.revisionCounts.set(runId, (this.revisionCounts.get(runId) ?? 0) + 1);
      if (settling) {
        rescanPending = true;
        return;
      }
      settling = true;
      const rescan = this.rescanProposal(runId)
        .catch((err) => {
          this.deps.logger.warn('[learn] revision rescan failed', { runId, error: String(err) });
          return this.revisionFailed(run, 'proposal rescan failed').catch(error =>
            this.deps.logger.warn('[learn] revision error unavailable', { runId, error: String(error) }));
        })
        .finally(() => {
          settling = false;
          this.revisionRescans.delete(runId);
          if (rescanPending && this.watchers.has(runId)) {
            rescanPending = false;
            scheduleRescan();
          }
        });
      this.revisionRescans.set(runId, rescan);
    };
    const settled = (ev: LearnTurnEvent, observed: () => void | Promise<void>) => {
      if (!this.turnDriver) return observed();
      return this.turnDriver.revisionSettled(session, ev).then(current => {
        const active = this.revisionTurnActive.get(runId);
        if (current && this.watchers.get(runId)?.stopListening === stopListening
          && (active === undefined || active === ev.sessionTurnGeneration)) return observed();
      }).catch(error => this.deps.logger.warn('[learn] revision settlement unavailable', { runId, error: String(error) }));
    };
    const finishRevision = () => {
      this.revisionTurnActive.delete(runId);
      scheduleRescan();
    };
    const off = session.onEvent((ev) => {
      if (this.deps.isTerminalErrorEvent(ev)) {
        const current = settled(ev, async () => {
          finishRevision();
          while (this.revisionRescans.has(runId)) await this.revisionRescans.get(runId);
        });
        const pending = this.pendingErrorRescans.get(runId) ?? { ...Promise.withResolvers<boolean>(), count: 0 };
        pending.count++;
        this.pendingErrorRescans.set(runId, pending);
        void Promise.resolve(current).catch(() => pending.resolve(false)).finally(() => {
          if (--pending.count === 0 && this.pendingErrorRescans.get(runId) === pending) {
            this.pendingErrorRescans.delete(runId);
            pending.resolve(true);
          }
        });
        return;
      }
      if (ev.type !== 'done') {
        if (isRevisionTurnActivityEvent(ev) && (!this.turnDriver || this.turnDriver.revisionActive(session, ev))) {
          this.revisionTurnActive.set(runId, ev.sessionTurnGeneration);
        }
        return;
      }
      if (isTurnContinuationBoundaryEvent(ev)) return;
      void settled(ev, finishRevision);
    });
    const offStatus = session.onStatusChange?.(status => {
      if (status === 'closed' && this.watchers.get(runId)?.session === session) this.detachWatcher(runId);
    });
    const stopListening = () => { off(); offStatus?.(); };
    this.watchers.set(runId, { session, stopListening });
  }

  isRevisionRetiring(sessionId: string): boolean {
    for (const pending of this.pendingSessionDrains.values()) {
      if (pending.revision?.id === sessionId) return true;
    }
    return false;
  }

  private detachWatcher(runId: string): RevisionWatcher | null {
    this.revisionTurnActive.delete(runId);
    const watcher = this.watchers.get(runId);
    if (watcher) {
      this.pendingErrorRescans.get(runId)?.resolve(false);
      this.pendingErrorRescans.delete(runId);
      watcher.stopListening();
      this.watchers.delete(runId);
      return watcher;
    }
    return null;
  }

  private async pauseRevisionWatcherForApply(runId: string): Promise<RevisionWatcher | null> {
    const watcher = this.watchers.get(runId) ?? null;
    if (watcher) this.detachWatcher(runId);
    await this.revisionRescans.get(runId)?.catch(() => undefined);
    return watcher;
  }

  private resumeRevisionWatcherAfterApplyFailure(runId: string, watcher: RevisionWatcher | null): void {
    if (!watcher || this.disposed) return;
    const run = this.deps.store.get(runId);
    if (!run || run.status !== 'awaiting-review') return;
    this.attachRevisionWatcher(runId, watcher.session);
  }

  private async revisionFailed(run: LearnRunPublic, error: string): Promise<void> {
    await this.update(run, { error, reviewedProposalFingerprint: undefined, reviewTargetFingerprint: undefined });
  }

  private async rescanProposal(runId: string): Promise<void> {
    const run = this.mustGet(runId);
    const scan = await this.deps.staging.scan(runId);
    const candidate = scan.candidates.length === 1 ? scan.candidates[0] : null;
    if (!candidate) {
      await this.revisionFailed(run, scan.candidates.length === 0
        ? 'the last turn removed the skill directory — previous proposal kept'
        : `expected exactly one skill directory, got ${scan.candidates.length}`);
      return;
    }
    const verdict = validateProposal({
      dirName: candidate.dirName,
      files: candidate.files,
      violations: candidate.violations,
    });
    if (!verdict.ok) {
      await this.revisionFailed(run, verdict.reason);
      return;
    }
    if (verdict.needsRename) {
      try {
        await this.deps.staging.renameProposalDir(candidate.absPath, verdict.skillName);
      } catch (err) {
        await this.revisionFailed(run, `rename proposal dir failed: ${String(err)}`);
        return;
      }
    }
    const improvedLocalSkill = (await this.findInstalledSkillDir(verdict.skillName)) != null;
    await this.update(run, {
      skillName: verdict.skillName,
      proposalFiles: candidate.files.map((f) => f.relPath),
      proposalFingerprint: computeProposalFingerprint(candidate.files),
      reviewedProposalFingerprint: undefined,
      reviewTargetFingerprint: undefined,
      redactionWarnings: verdict.redactionWarnings,
      error: undefined,
      ...(improvedLocalSkill ? { usedSessionEvidence: true } : {}),
    });
  }

  notifySessionAlive(session: LearnSessionLike): void {
    const attach = this.deps.store.load().then(() => {
      if (this.disposed) return;
      const run = this.deps.store
        .list()
        .find((r) => r.sessionId === session.id && r.status === 'awaiting-review' && this.ownedByCurrentDataOwner(r));
      if (run) this.attachRevisionWatcher(run.runId, session);
    });
    void attach.catch(() => this.deps.logger.warn('Learn revision history is unavailable'));
  }

  async getProposalDiff(runId: string, assertAuthorized?: () => void): Promise<{ targetExists: boolean; targetPath?: string; changes: FileChange[] }> {
    let pending = this.pendingErrorRescans.get(runId);
    await this.deps.store.load();
    pending ??= this.pendingErrorRescans.get(runId);
    while (pending) {
      if (!await pending.promise) throw new LearnError('LEARN_INVALID_STATE', 'revision watcher stopped during review');
      pending = this.pendingErrorRescans.get(runId);
    }
    const run = this.mustGet(runId);
    if (run.status !== 'awaiting-review' || !run.skillName) {
      throw new LearnError('LEARN_INVALID_STATE', `run ${runId} has no reviewable proposal (${run.status})`);
    }
    const revision = this.revisionCounts.get(runId) ?? 0;
    const proposalDir = this.proposalDirOf(run);
    if (!proposalDir || !(await this.deps.dirExists(proposalDir))) {
      throw new LearnError('LEARN_INVALID_STATE', 'proposal directory is gone');
    }
    const legacy = /^[0-9a-f]{64}$/.test(run.proposalFingerprint ?? '');
    const strict = Boolean(run.proposalFingerprint) && (legacy || Boolean(run.error));
    const before = await this.matchProposalFingerprint(run, proposalDir, legacy, strict);
    const installedDir = await this.findInstalledSkillDir(run.skillName);
    const targetExists = installedDir != null;
    const targetFingerprint = await this.computeCombinedTargetFingerprint(run.skillName);
    const skipNew = (rel: string, size: number | null): boolean =>
      isExcludedProposalPath(rel) || (size !== null && size > MAX_PROPOSAL_TOTAL_BYTES);
    const skipOld = (rel: string): boolean => isExcludedProposalPath(rel);
    const changes = (await this.deps.computeDiff(installedDir, proposalDir, { skipOld, skipNew })).flatMap(
      (c): FileChange[] => {
        if (!isExcludedProposalPath(c.path)) return [c];
        if (c.kind === 'removed') return [c];
        if (c.kind === 'modified') return [{ ...c, kind: 'removed', newContent: '', newSize: 0 }];
        return [];
      },
    );
    if (installedDir && this.deps.computeExcludedOldSideRemovals) {
      const existingPaths = new Set(changes.map((c) => c.path));
      for (const c of await this.deps.computeExcludedOldSideRemovals(installedDir, proposalDir)) {
        if (existingPaths.has(c.path)) continue;
        changes.push(c);
        existingPaths.add(c.path);
      }
      changes.sort((a, b) => a.path.localeCompare(b.path));
    }
    const after = before ? await this.matchProposalFingerprint(run, proposalDir, legacy, strict) : undefined;
    if (strict && after !== before) {
      throw new LearnError('LEARN_INVALID_STATE', 'proposal changed while opening the review — reopen the proposal');
    }
    const verified = before && after === before ? after : undefined;
    const assertRevision = () => {
      if (this.pendingErrorRescans.has(runId) || (this.revisionCounts.get(runId) ?? 0) !== revision)
        throw new LearnError('LEARN_INVALID_STATE', 'proposal changed while opening the review — reopen the proposal');
    };
    assertRevision();
    await this.updateSilent(run, {
      ...(legacy && verified ? { proposalFingerprint: verified } : {}),
      reviewedProposalFingerprint: verified,
      reviewTargetFingerprint: verified ? targetFingerprint : undefined,
    }, () => { assertRevision(); assertAuthorized?.(); });
    return { targetExists, ...(installedDir ? { targetPath: installedDir } : {}), changes };
  }

  private async matchProposalFingerprint(
    run: LearnRunPublic,
    directory: string,
    legacy: boolean,
    strict: boolean,
  ): Promise<string | undefined> {
    if (!run.proposalFingerprint) return undefined;
    const collected = await this.deps.staging.collectProposal(directory);
    if (strict) this.assertNotDisposedForReview(run.runId);
    const fingerprint = computeProposalFingerprint(collected.files);
    if (collected.violations.length || (legacy ? computeLegacyProposalFingerprint(collected.files) : fingerprint) !== run.proposalFingerprint) {
      if (strict) throw new LearnError('LEARN_INVALID_STATE', 'proposal changed since the last scan — revise it before reviewing');
      return undefined;
    }
    return this.disposed ? undefined : fingerprint;
  }

  async apply(runId: string, assertAuthorized?: () => void, onCommit?: LearnApplyContext['onCommit']): Promise<ApplyProposalResult> {
    return this.runReviewAction(runId, () => this.applyLocked(runId, assertAuthorized, onCommit));
  }

  private async applyLocked(
    runId: string, assertAuthorized?: () => void, onCommit?: LearnApplyContext['onCommit'],
  ): Promise<ApplyProposalResult> {
    await this.deps.store.load();
    this.assertNotDisposedForReview(runId);
    let run = this.mustGet(runId);
    if (run.status !== 'awaiting-review' || !run.skillName) {
      throw new LearnError('LEARN_INVALID_STATE', `run ${runId} is not awaiting review (${run.status})`);
    }
    if (this.revisionTurnActive.has(runId)) {
      throw new LearnError('LEARN_BUSY', 'a revision turn is still running — wait for it to finish, then review the refreshed proposal');
    }
    const pausedWatcher = await this.pauseRevisionWatcherForApply(runId);
    let frozenDir: string | null = null;
    let releaseSkillLock: (() => void) | null = null;
    let releaseShared: SkillMutationRelease | null = null;
    let applied = false;
    try {
      this.assertNotDisposedForReview(runId);
      run = this.mustGet(runId);
      if (run.status !== 'awaiting-review' || !run.skillName) {
        throw new LearnError('LEARN_INVALID_STATE', `run ${runId} is not awaiting review (${run.status})`);
      }

      const scan = await this.deps.staging.scan(runId);
      this.assertNotDisposedForReview(runId);
      if (scan.candidates.length !== 1) {
        throw new LearnError('LEARN_INVALID_STATE', 'proposal directory is gone or ambiguous — review the latest state first');
      }
      const candidate = scan.candidates[0];
      let lockedSkill: string | undefined;
      if (assertAuthorized) {
        const provisional = validateProposal(candidate);
        if (!provisional.ok) {
          throw new LearnError('LEARN_INVALID_STATE', `proposal is no longer valid: ${provisional.reason}`);
        }
        assertAuthorized();
        lockedSkill = provisional.skillName;
        releaseSkillLock = this.acquireSkillApplyLock(lockedSkill);
        releaseShared = await this.skillMutation.acquireShared(lockedSkill, assertAuthorized);
        assertAuthorized();
        if (!releaseShared) throw new LearnError('LEARN_BUSY', 'another client is changing this skill');
      }
      frozenDir = await this.deps.staging.freezeProposal(runId, candidate.dirName);
      const collected = await this.deps.staging.collectProposal(frozenDir);
      this.assertNotDisposedForReview(runId);
      const verdict = validateProposal({
        dirName: candidate.dirName,
        files: collected.files,
        violations: collected.violations,
      });
      if (!verdict.ok) {
        throw new LearnError('LEARN_INVALID_STATE', `proposal is no longer valid: ${verdict.reason}`);
      }
      if (
        run.proposalFingerprint &&
        computeProposalFingerprint(collected.files) !== run.proposalFingerprint
      ) {
        throw new LearnError('LEARN_INVALID_STATE', 'proposal changed after the last review — reopen the proposal to see the latest content');
      }
      if (lockedSkill && lockedSkill !== verdict.skillName) {
        throw new LearnError('LEARN_INVALID_STATE', 'proposal name changed while acquiring the install lock');
      }
      assertAuthorized?.();
      if (verdict.needsRename) {
        frozenDir = await this.deps.staging.renameProposalDir(frozenDir, verdict.skillName);
      }
      if (!assertAuthorized && verdict.skillName !== run.skillName) {
        run = await this.update(run, { skillName: verdict.skillName });
      }
      if (!releaseShared) {
        releaseSkillLock = this.acquireSkillApplyLock(verdict.skillName);
        releaseShared = await this.skillMutation.acquireShared(verdict.skillName);
        if (!releaseShared) throw new LearnError('LEARN_BUSY', 'another client is changing this skill');
      }
      const reviewedProposalFingerprint = run.reviewedProposalFingerprint;
      if (!reviewedProposalFingerprint || reviewedProposalFingerprint !== run.proposalFingerprint) {
        throw new LearnError('LEARN_INVALID_STATE', 'proposal changed after the last review — reopen the proposal to see the latest content');
      }
      const reviewedTarget = run.reviewTargetFingerprint;
      const recheckTarget = async () => {
        if (reviewedTarget === undefined) return;
        const currentTargetFingerprint = await this.computeCombinedTargetFingerprint(verdict.skillName);
        if (currentTargetFingerprint !== reviewedTarget) {
          throw new LearnError('LEARN_INVALID_STATE', 'target skill changed after the last review — reopen the proposal to review the latest diff');
        }
      };
      await recheckTarget();
      let usedSessionEvidence = run.usedSessionEvidence;
      if (!usedSessionEvidence) {
        usedSessionEvidence = (await this.findInstalledSkillDir(verdict.skillName)) != null;
        this.assertNotDisposedForReview(runId);
        if (usedSessionEvidence && !assertAuthorized) run = await this.update(run, { usedSessionEvidence });
      }
      const provenance: LearnProvenance = {
        method: 'learn',
        sourceKind: run.sourceKind,
        ...(run.hubSlug ? { sourceRef: `${run.hubCatalogScope ?? 'market'}:${run.hubSlug}` } : {}),
        usedSessionEvidence,
        personal: usedSessionEvidence,
        learnedAt: Math.floor(this.now() / 1000),
        runId: run.runId,
      };
      this.assertNotDisposedForReview(runId);
      const proposalDir = frozenDir;
      const lease = releaseShared;
      const result = await lease.run(() => this.deps.applyProposal({
        proposalDir,
        skillName: verdict.skillName,
        provenance,
      }, { lease, reviewedProposalFingerprint, recheckTarget, assertAuthorized,
        onCommit: value => { applied = true; onCommit?.(value); },
      }));
      applied = true;
      this.detachWatcher(runId);
      this.revisionCounts.delete(runId);
      await this.deps.staging.cleanup(runId);
      await this.update(run, { status: 'applied', skillName: verdict.skillName, usedSessionEvidence });
      return result;
    } finally {
      await releaseShared?.();
      releaseSkillLock?.();
      if (!applied) {
        if (frozenDir) await this.deps.staging.unfreezeProposal(frozenDir, runId).catch(() => undefined);
        this.resumeRevisionWatcherAfterApplyFailure(runId, pausedWatcher);
      }
    }
  }

  async discard(runId: string, assertAuthorized?: () => void, onCommit?: () => void): Promise<void> {
    return this.runReviewAction(runId, async () => {
      await this.deps.store.load();
      const run = this.mustGet(runId);
      if (run.status !== 'awaiting-review') {
        throw new LearnError('LEARN_INVALID_STATE', `run ${runId} is not awaiting review (${run.status})`);
      }
      assertAuthorized?.();
      const watcher = this.watchers.get(runId);
      const discard = async () => {
        this.detachWatcher(runId);
        this.revisionCounts.delete(runId);
        await this.revisionRescans.get(runId)?.catch(() => undefined);
        if (assertAuthorized) await this.update(this.mustGet(runId), { status: 'discarded' }, assertAuthorized, onCommit);
        await this.deps.staging.cleanup(runId);
        if (!assertAuthorized) await this.update(this.mustGet(runId), { status: 'discarded' });
      };
      if (watcher && this.turnDriver) {
        await this.turnDriver.discardRevision(watcher.session, discard, assertAuthorized);
      } else {
        this.detachWatcher(runId);
        await watcher?.session.abort().catch(() => undefined);
        await discard();
      }
    });
  }

  private async runReviewAction<T>(runId: string, action: () => Promise<T>): Promise<T> {
    this.acquireReviewLock(runId);
    const actionPromise = action();
    this.reviewActionPromises.set(
      runId,
      actionPromise.then(
        () => undefined,
        () => undefined,
      ),
    );
    try {
      return await actionPromise;
    } finally {
      this.reviewActionLocks.delete(runId);
      this.reviewActionPromises.delete(runId);
    }
  }

  private acquireReviewLock(runId: string): void {
    if (this.reviewActionLocks.has(runId)) {
      throw new LearnError('LEARN_BUSY', `another review action for run ${runId} is in progress`);
    }
    this.reviewActionLocks.add(runId);
  }

  private acquireSkillApplyLock(skillName: string): () => void {
    const release = this.skillMutation.tryAcquire(skillName);
    if (release) return release;
    const owner = this.skillMutation.getOwner(skillName);
    const message = owner === 'market-install' || owner === 'market-uninstall'
      ? `a market ${owner === 'market-install' ? 'install' : 'uninstall'} of ${skillName} is in progress — retry after it finishes`
      : `another learn proposal is applying ${skillName}`;
    throw new LearnError('LEARN_BUSY', message);
  }

  private assertNotDisposedForReview(runId: string): void {
    if (!this.disposed) return;
    throw new LearnError('LEARN_INVALID_STATE', `learn controller disposed while reviewing ${runId}`);
  }

  async cancel(runId: string, assertAuthorized?: () => void, onCommit?: () => void): Promise<void> {
    await this.deps.store.load();
    const run = this.mustGet(runId);
    const active = this.active?.runId === runId ? this.active : null;
    if (run.status !== 'collecting' && run.status !== 'distilling' &&
        !(run.status === 'cancelled' && active?.stopAndDrain)) {
      throw new LearnError('LEARN_INVALID_STATE', `run ${runId} is not cancellable (${run.status})`);
    }
    if (assertAuthorized) {
      assertAuthorized();
      if (run.status !== 'cancelled') await this.update(run, { status: 'cancelled' }, assertAuthorized, onCommit);
    }
    let rejectTurn: ((err: Error) => void) | undefined;
    let draining: Promise<void> | undefined;
    if (active) {
      if (active.stopAndDrain) {
        active.stopRequested = true;
        draining = active.stopAndDrain();
        void draining.catch(() => undefined);
      } else {
        void active.session.abort().catch(() => undefined);
      }
      rejectTurn = active.rejectTurn;
    }
    if (!draining) this.clearActive(runId);
    this.detachWatcher(runId);
    if (!assertAuthorized && run.status !== 'cancelled') await this.update(run, { status: 'cancelled' });
    rejectTurn?.(new Error('cancelled by user'));
    await draining;
    this.clearActive(runId);
    await this.creatingSessions.get(runId);
    await this.writingReferences.get(runId)?.catch(() => undefined);
    const pending = this.pendingSessionDrains.get(runId);
    if (pending) await this.drainSession(runId, pending.stop);
    await this.deps.staging.cleanup(runId);
  }

  async dispose({ persist = true }: { persist?: boolean } = {}): Promise<void> {
    this.disposed = true;
    const aborts: Array<Promise<void>> = [];
    let rejectActiveTurn: ((err: Error) => void) | undefined;
    const active = this.active;
    if (active) {
      if (active.stopAndDrain) active.stopRequested = true;
      const stop = active.stopAndDrain?.() ?? active.session.abort();
      aborts.push(this.turnDriver ? stop : stop.catch(() => undefined));
      rejectActiveTurn = active.rejectTurn;
      if (!active.stopAndDrain) this.clearActive(active.runId);
    }
    const driver = this.turnDriver;
    if (driver) {
      for (const [runId, pending] of this.pendingSessionDrains) {
        aborts.push(this.drainSession(runId, pending.stop));
      }
    }
    for (const [runId, watcher] of this.watchers) {
      aborts.push(driver
        ? this.drainSession(runId, () => driver.retireRevision(watcher.session), watcher.session)
        : watcher.session.abort().catch(() => undefined));
      this.detachWatcher(runId);
    }
    this.revisionCounts.clear();
    const pendingReviewWork = [
      ...this.revisionRescans.values(),
      ...this.reviewActionPromises.values(),
    ];
    if (this.turnDriver) {
      const [closed] = await Promise.all([
        Promise.allSettled(aborts),
        Promise.allSettled([...this.creatingSessions.values(), ...this.writingReferences.values(), ...pendingReviewWork]),
      ]);
      if (closed.some(result => result.status === 'rejected') || this.pendingSessionDrains.size > 0) {
        throw new LearnTurnNotDrained('Learn runtime could not be drained');
      }
      if (active?.stopAndDrain) {
        this.clearActive(active.runId);
        if (persist && this.deps.store.get(active.runId)?.status === 'cancelled') {
          await this.deps.staging.cleanup(active.runId);
        }
      }
      if (persist) await this.cancelInFlightRunsForDispose();
    } else {
      await Promise.allSettled([this.cancelInFlightRunsForDispose(), ...aborts, ...pendingReviewWork]);
    }
    rejectActiveTurn?.(new Error('learn controller disposed'));
  }

  private async cancelInFlightRunsForDispose(): Promise<void> {
    await this.deps.store.load().catch(() => undefined);
    for (const run of this.deps.store.list()) {
      if (run.status === 'collecting' || run.status === 'distilling') {
        await this.cancelInFlightRunForDispose(run);
      }
    }
  }

  private async cancelInFlightRunForDispose(run: LearnRunPublic): Promise<void> {
    const current = this.deps.store.get(run.runId) ?? run;
    if (current.status !== 'collecting' && current.status !== 'distilling') return;
    await this.update(current, {
      status: 'cancelled',
      error: 'learn host disposed (account switch)',
    });
    await this.deps.staging.cleanup(current.runId);
  }

  private clearActive(runId: string): void {
    if (this.active?.runId !== runId) return;
    this.active.stopListening?.();
    if (this.active.timeoutHandle) clearTimeout(this.active.timeoutHandle);
    this.active = null;
  }

  private async fail(run: LearnRunPublic, error: string | Error, assistantText?: string): Promise<void> {
    await this.deps.staging.cleanup(run.runId);
    const projection = error instanceof Error ? error as LearnTerminalError : undefined;
    await this.update(run, {
      status: 'failed',
      error: error instanceof Error ? error.message : error,
      ...(projection?.reason ? { errorReason: projection.reason } : {}),
      ...(projection?.toolLoop ? { toolLoop: projection.toolLoop } : {}),
      ...(assistantText ? { assistantText } : {}),
    });
  }

  private async update(
    run: LearnRunPublic,
    patch: Partial<LearnRunPublic> & { status?: LearnRunStatus },
    beforeCommit?: () => void,
    onCommit?: () => void,
  ): Promise<LearnRunPublic> {
    const current = this.deps.store.get(run.runId) ?? run;
    if (LEARN_TERMINAL_STATUSES.includes(current.status)) {
      const nextStatus = patch.status ?? current.status;
      if (nextStatus !== current.status || !LEARN_TERMINAL_STATUSES.includes(nextStatus)) {
        return current;
      }
      if (patch.status === undefined) return current;
    }
    const next: LearnRunPublic = { ...current, ...patch, updatedAt: this.now() };
    await this.deps.store.put(next, beforeCommit);
    onCommit?.();
    this.deps.broadcast({ type: 'state-changed', run: next });
    return next;
  }

  private async updateSilent(
    reviewed: LearnRunPublic,
    patch: Partial<Pick<LearnRunPublic, 'proposalFingerprint' | 'reviewedProposalFingerprint' | 'reviewTargetFingerprint'>>,
    beforeCommit?: () => void,
  ): Promise<void> {
    const current = this.deps.store.get(reviewed.runId);
    if (!current || LEARN_TERMINAL_STATUSES.includes(current.status)) return;
    if (patch.proposalFingerprint && current.proposalFingerprint !== reviewed.proposalFingerprint
      && current.proposalFingerprint !== patch.proposalFingerprint) {
      throw new LearnError('LEARN_INVALID_STATE', 'proposal changed while opening the review — reopen the proposal');
    }
    await this.deps.store.put({ ...current, ...patch }, beforeCommit);
  }
}

function collectAssistantText(text: string, event: LearnTurnEvent): string {
  if (event.type !== 'text') return text;
  const data = event.data as { text?: string; isFinal?: boolean } | null;
  if (typeof data?.text !== 'string') return text;
  return data.isFinal ? data.text : text + data.text;
}

function extractTerminalError(data: unknown): LearnTerminalError {
  const record = data && typeof data === 'object'
    ? data as { message?: unknown; reason?: unknown; toolLoop?: unknown }
    : undefined;
  const error = new Error(
    record?.message !== undefined && record.message !== null
      ? String(record.message)
      : String(data),
  ) as LearnTerminalError;
  if (typeof record?.reason === 'string') error.reason = record.reason;
  const toolLoop = parseToolLoopErrorDetails(record?.toolLoop);
  if (toolLoop) error.toolLoop = toolLoop;
  return error;
}

function isRevisionTurnActivityEvent(ev: { type: string; data?: unknown }): boolean {
  if (ev.type === 'status') {
    const data = ev.data as { isRunning?: unknown } | null | undefined;
    return data?.isRunning === true;
  }
  return (
    ev.type === 'text' ||
    ev.type === 'thinking' ||
    ev.type === 'tool_use' ||
    ev.type === 'tool_result' ||
    ev.type === 'tool_result_full' ||
    ev.type === 'agent_task_update' ||
    ev.type === 'image' ||
    ev.type === 'interaction_request' ||
    ev.type === 'compact_boundary'
  );
}
