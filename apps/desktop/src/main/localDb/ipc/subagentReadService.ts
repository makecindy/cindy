import { commonObservedThinking } from '@cindy/maker-shared/agent-task';
import { createHash } from 'node:crypto';
import path from 'node:path';

import {
  isPiSubagentTerminal,
  listPiSubagentRunDiagnostics,
  listPiSubagentRuns,
  piSubagentRunRoot,
  readPiSubagentTranscriptPage,
} from '@cindy/maker-core/pi-subagent-runs';
import {
  type SubagentCapabilities,
  type SubagentProvider,
  type SubagentRunDetailResponse,
  type SubagentRunStatus,
  type SubagentTranscriptPageResponse,
  type SubagentRunsListResponse,
} from '@cindy/maker-shared/subagent-workspace';

import {
  getDeviceLinkInvokeContext,
  isDeviceLinkInvoke,
  readDeviceLinkModelSelectionOrigin,
} from '../../device-link/invoke-context.js';

import {
  throwIpcError,
  requireEnum,
  requireNonNegativeInt,
  requireObject,
  requireString,
} from '../../utils/ipcValidate.js';
import {
  getSubagentRunDetail,
  getCodexSubagentParentThread,
  readClaudeSubagentTranscript,
  listSubagentRuns,
  persistSubagentTaskUpdate,
} from '../subagentRuns.js';

import { readHistorySessionRevision } from './localHistoryViewReader.js';
import { readStoredSubagentTranscript } from '../subagentTranscriptStore.js';
import { describeCodexChild, readCodexChildTranscript, type CodexChildStorage } from '../codexChildTranscript.js';

export type DurableWriteEnqueue = <T>(label: string, fn: () => Promise<T> | T) => Promise<T>;
export type ParentPiSessionLivePredicate = (sessionId: string) => boolean;
export interface SubagentReadServicePorts {
  getUserDataDir(): string;
  locateCodexChild?: CodexChildStorage;
  activeOwnerScopeKey(): string;
  isBoundaryPending?(): boolean;
  enqueueDurableWrite?: DurableWriteEnqueue;
  enqueueSessionWrite?<T>(sessionId: string, label: string, fn: () => Promise<T> | T): Promise<T>;
  isParentPiSessionLive?: ParentPiSessionLivePredicate;
}

export function createSubagentReadService(ports: SubagentReadServicePorts) {
  function captureReadScope(): () => void {
    const owner = ports.activeOwnerScopeKey();
    const assertCurrent = () => {
      if (ports.isBoundaryPending?.() || ports.activeOwnerScopeKey() !== owner) {
        throwIpcError('OWNER_CHANGED', 'Subagent account changed');
      }
    };
    assertCurrent();
    return assertCurrent;
  }
  const RUN_DIRECTORY_ID =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

  const RECONCILE_FINGERPRINT_SESSION_LIMIT = 64;
  let reconcileFingerprintOwnerKey: string | null = null;
  const reconcileFingerprints = new Map<string, Map<string, string>>();

  const RUN_FINGERPRINT_PREFIX = 'run:';
  const DIAGNOSTIC_FINGERPRINT_PREFIX = 'diagnostic:';

  function reconcileFingerprintsFor(sessionId: string, ownerKey: string): Map<string, string> {
    if (reconcileFingerprintOwnerKey !== ownerKey) {
      reconcileFingerprintOwnerKey = ownerKey;
      reconcileFingerprints.clear();
    }
    let perSession = reconcileFingerprints.get(sessionId);
    if (!perSession) {
      if (reconcileFingerprints.size >= RECONCILE_FINGERPRINT_SESSION_LIMIT) {
        const oldest = reconcileFingerprints.keys().next();
        if (!oldest.done) reconcileFingerprints.delete(oldest.value);
      }
      perSession = new Map();
      reconcileFingerprints.set(sessionId, perSession);
    }
    return perSession;
  }

  function reconcileFingerprint(update: unknown, observedAt: number): string {
    return createHash('sha1')
      .update(JSON.stringify([update, observedAt]))
      .digest('base64');
  }

  function resetReconcileFingerprints(): void {
    reconcileFingerprintOwnerKey = null;
    reconcileFingerprints.clear();
  }

  const runProjectionWriteDirectly: DurableWriteEnqueue = (_label, fn) =>
    Promise.resolve().then(fn);

  const enqueueProjectionWrite = ports.enqueueDurableWrite ?? runProjectionWriteDirectly;

  function isNewestPiGeneration(
    status: { taskId: string; updatedAt: number },
    newestDiagnosticUpdatedAt: ReadonlyMap<string, number>,
  ): boolean {
    const newerDiagnostic = newestDiagnosticUpdatedAt.get(status.taskId);
    return newerDiagnostic === undefined || newerDiagnostic <= status.updatedAt;
  }

  async function reconcilePiDurableRuns(sessionId: string, assertCurrent: () => void): Promise<ReadonlyMap<string, number>> {
    assertCurrent();
    const agentHome = path.join(ports.getUserDataDir(), 'pi-agent-home');
    const statuses = await listPiSubagentRuns(piSubagentRunRoot(agentHome, sessionId));
    assertCurrent();
    const fingerprints = reconcileFingerprintsFor(sessionId, ports.activeOwnerScopeKey());
    const persistIfChanged = async (
      key: string,
      update: Record<string, unknown>,
      observedAt: number,
    ): Promise<void> => {
      const fingerprint = reconcileFingerprint(update, observedAt);
      if (fingerprints.get(key) === fingerprint) return;
      const enqueue: DurableWriteEnqueue = ports.enqueueSessionWrite
        ? (label, fn) => ports.enqueueSessionWrite!(sessionId, label, fn)
        : enqueueProjectionWrite;
      assertCurrent();
      const written = await enqueue(`subagent_reconcile:${sessionId}:${key}`, () => {
        assertCurrent();
        return persistSubagentTaskUpdate(sessionId, update, 'pi', observedAt);
      });
      assertCurrent();
      if (written === null) return;
      fingerprints.set(key, fingerprint);
      const counterpart = key.startsWith(RUN_FINGERPRINT_PREFIX)
        ? `${DIAGNOSTIC_FINGERPRINT_PREFIX}${key.slice(RUN_FINGERPRINT_PREFIX.length)}`
        : key.startsWith(DIAGNOSTIC_FINGERPRINT_PREFIX)
          ? `${RUN_FINGERPRINT_PREFIX}${key.slice(DIAGNOSTIC_FINGERPRINT_PREFIX.length)}`
          : null;
      if (counterpart !== null) fingerprints.delete(counterpart);
    };
    const diagnostics = (
      await listPiSubagentRunDiagnostics(piSubagentRunRoot(agentHome, sessionId))
    )
      .filter((diagnostic) => Boolean(diagnostic.taskId))
      .filter(
        (diagnostic) => !diagnostic.parentSessionId || diagnostic.parentSessionId === sessionId,
      );
    assertCurrent();
    const newestDiagnosticUpdatedAt = new Map<string, number>();
    for (const diagnostic of diagnostics) {
      const taskId = diagnostic.taskId!;
      const current = newestDiagnosticUpdatedAt.get(taskId);
      if (current === undefined || diagnostic.updatedAt > current) {
        newestDiagnosticUpdatedAt.set(taskId, diagnostic.updatedAt);
      }
    }
    const seenTaskIds = new Set<string>();
    for (const status of statuses) {
      if (seenTaskIds.has(status.taskId)) continue;
      if (!isNewestPiGeneration(status, newestDiagnosticUpdatedAt)) continue;
      seenTaskIds.add(status.taskId);
      const terminal = isPiSubagentTerminal(status.state);
      const projectedStatus = status.state === 'queued' ? 'running' : status.state;
      const bodies = terminal
        ? status.tasks.map((task) =>
            [task.output, task.error ? `Error: ${task.error}` : undefined]
              .filter((part): part is string => Boolean(part))
              .join('\n\n'),
          )
        : [];
      const hasResult = bodies.some(Boolean);
      const returnedResult = hasResult
        ? status.tasks
            .map((task, index) =>
              status.tasks.length === 1
                ? bodies[index]
                : `## ${task.title ?? task.agent}\n\n${bodies[index] || '(no output)'}`,
            )
            .join('\n\n')
        : undefined;
      const models = new Set(status.tasks.map((task) => task.model).filter(Boolean));
      const thinking = new Set(status.tasks.map((task) => task.thinking).filter(Boolean));
      await persistIfChanged(
        `${RUN_FINGERPRINT_PREFIX}${status.taskId}`,
        {
          provider: 'pi',
          taskId: status.taskId,
          parentToolUseId: status.taskId,
          status: projectedStatus,
          taskType: 'pi_subagent',
          subagentParentContext: status.context === 'fork' ? 'snapshot' : 'none',
          title: status.title,
          description: status.description,
          ...(returnedResult
            ? {
                summary: returnedResult.slice(0, 2_000),
                returnedResult,
              }
            : terminal
              ? { returnedResultEmpty: true }
              : {}),
          ...(status.tasks.some((task) => task.outputTruncated)
            ? { returnedResultTruncated: true }
            : {}),
          ...(models.size === 1 ? { model: [...models][0] } : {}),
          ...(thinking.size === 1 ? { reasoningEffort: [...thinking][0] } : {}),
          usage: {
            totalTokens: status.totalTokens,
            toolUses: status.toolUses,
            durationMs: Math.max(0, (status.endedAt ?? status.updatedAt) - status.startedAt),
            costUsd: status.usage?.cost,
          },
          createdAt: new Date(status.startedAt).toISOString(),
          subagentObservation: {
            kind: 'spawn',
            logicalSubagentId: status.runId,
            parentToolUseId: status.taskId,
            providerRunIds: [status.runId, ...status.tasks.map((task) => task.childId)],
          },
          updatedAt: new Date(status.updatedAt).toISOString(),
        },
        status.updatedAt,
      );
    }
    const seenDiagnosticTaskIds = new Set<string>();
    for (const diagnostic of diagnostics.sort((left, right) => right.updatedAt - left.updatedAt)) {
      if (seenTaskIds.has(diagnostic.taskId!) || seenDiagnosticTaskIds.has(diagnostic.taskId!))
        continue;
      if (diagnostic.kind === 'corrupt') continue;
      seenDiagnosticTaskIds.add(diagnostic.taskId!);
      await persistIfChanged(
        `${DIAGNOSTIC_FINGERPRINT_PREFIX}${diagnostic.taskId}`,
        {
          provider: 'pi',
          taskId: diagnostic.taskId,
          parentToolUseId: diagnostic.taskId,
          status: 'failed',
          taskType: 'pi_subagent_diagnostic',
          title: diagnostic.title ?? 'Unavailable PI Subagent run',
          description: diagnostic.description,
          summary: diagnostic.message,
          createdAt: new Date(diagnostic.startedAt).toISOString(),
          subagentObservation: {
            kind: 'spawn',
            logicalSubagentId: diagnostic.runId,
            parentToolUseId: diagnostic.taskId,
            providerRunIds: [diagnostic.runId],
          },
          updatedAt: new Date(diagnostic.updatedAt).toISOString(),
        },
        diagnostic.updatedAt,
      );
    }
    return newestDiagnosticUpdatedAt;
  }

  const SUBAGENT_PROVIDERS = [
    'claude-code',
    'acp',
    'codex',
    'pi',
  ] as const satisfies readonly SubagentProvider[];

  const isParentPiSessionLive = ports.isParentPiSessionLive ?? (() => true);

  function maskUnavailableResume<
    T extends { status: SubagentRunStatus; capabilities: SubagentCapabilities },
  >(run: T, sessionId: string): T {
    if (!run.capabilities.resume) return run;
    if (isParentPiSessionLive(sessionId)) return run;
    return { ...run, capabilities: { ...run.capabilities, resume: false } };
  }

  async function list(input: unknown) {
    const assertCurrent = captureReadScope();
    const body = requireObject(input, 'subagent runs list input');
    const sessionId = requireString(body.sessionId, 'sessionId');
    const cursor = body.cursor === undefined ? undefined : requireString(body.cursor, 'cursor');
    const limit = body.limit === undefined ? undefined : requireNonNegativeInt(body.limit, 'limit');
    await reconcilePiDurableRuns(sessionId, assertCurrent);
    assertCurrent();
    const origin = readDeviceLinkModelSelectionOrigin();
    const providers: SubagentProvider[] | undefined = origin === 'scoped' ? ['pi'] : undefined;
    const page = await listSubagentRuns(sessionId, {
      cursor,
      limit,
      ...(providers ? { providers } : {}),
    });
    assertCurrent();
    return {
      supported: page !== null,
      runs: (page?.runs ?? []).map((run) => maskUnavailableResume(run, sessionId)),
      ...(page?.nextCursor ? { nextCursor: page.nextCursor } : {}),
      ...(getDeviceLinkInvokeContext()?.sharedTask ? {} : { changePush: true }),
    } satisfies SubagentRunsListResponse;
  }

  async function detail(input: unknown) {
    const assertCurrent = captureReadScope();
    const body = requireObject(input, 'subagent run detail input');
    const sessionId = requireString(body.sessionId, 'sessionId');
    const provider = requireEnum(body.provider, SUBAGENT_PROVIDERS, 'provider');
    if (isDeviceLinkInvoke() && provider !== 'pi'
      && readDeviceLinkModelSelectionOrigin() !== 'owner') {
      return { supported: false, run: null } satisfies SubagentRunDetailResponse;
    }
    const runIdOrAlias = requireString(body.runIdOrAlias, 'runIdOrAlias');
    const newestDiagnosticUpdatedAt =
      provider === 'pi' ? await reconcilePiDurableRuns(sessionId, assertCurrent) : new Map<string, number>();
    assertCurrent();
    const run = await getSubagentRunDetail(sessionId, provider, runIdOrAlias);
    assertCurrent();
    let projectedRun = run;
    if (run && (provider === 'acp' || provider === 'claude-code' && run.parentToolUseId)) {
      projectedRun = {
        ...run,
        capabilities: { ...run.capabilities, viewFullTranscript: true },
        ...(provider === 'claude-code' ? { transcriptRevision: await readHistorySessionRevision(sessionId) } : {}),
      };
      assertCurrent();
    }
    if (run && provider === 'codex' && run.capabilities.viewFullTranscript && run.providerRunIds.length > 1) {
      projectedRun = { ...run, children: run.providerRunIds.map(id => ({ id, role: id, status: 'unknown' as const })) };
    }
    if (run && provider === 'codex' && (!run.capabilities.viewFullTranscript || run.providerRunIds.length > 1) && ports.locateCodexChild && run.providerRunIds.length) {
      const parent = await getCodexSubagentParentThread(run);
      assertCurrent();
      if (parent) {
        const children = [];
        for (const id of run.providerRunIds) {
          const child = await describeCodexChild(ports.locateCodexChild, parent, id);
          assertCurrent();
          if (child) children.push({ ...child, role: child.title, status: 'unknown' as const });
          else if (run.capabilities.viewFullTranscript) children.push({ id, role: id, status: 'unknown' as const });
        }
        if (children.length) projectedRun = {
          ...run, capabilities: { ...run.capabilities, viewFullTranscript: true },
          ...(run.providerRunIds.length > 1 ? { children } : {}),
        };
      }
    }
    if (run && provider === 'pi') {
      assertCurrent();
      const agentHome = path.join(ports.getUserDataDir(), 'pi-agent-home');
      const statuses = await listPiSubagentRuns(piSubagentRunRoot(agentHome, sessionId));
      assertCurrent();
      const belongsToRun = (candidate: { runId: string; taskId: string }): boolean =>
        candidate.runId === run.id ||
        candidate.taskId === run.logicalAgentId ||
        run.providerRunIds.includes(candidate.runId);
      const status = statuses.find(belongsToRun);
      if (status && !isNewestPiGeneration(status, newestDiagnosticUpdatedAt)) {
        const {
          returnedResult: _supersededResult,
          returnedResultTruncated: _supersededTruncated,
          ...withoutSupersededResult
        } = run;
        projectedRun = withoutSupersededResult;
      } else if (status) {
        const idsBySession = new Map<string, string[]>();
        for (const candidate of statuses) {
          if (!belongsToRun(candidate)) continue;
          for (const task of candidate.tasks) {
            if (!task.sessionId) continue;
            const ids = idsBySession.get(task.sessionId) ?? [];
            if (!ids.includes(task.childId)) ids.push(task.childId);
            idsBySession.set(task.sessionId, ids);
          }
        }
        projectedRun = {
          ...run,
          observedThinking: commonObservedThinking(status.tasks),
          children: status.tasks.map((task) => ({
            id: task.childId,
            ...(() => {
              const aliases = (idsBySession.get(task.sessionId) ?? []).filter(
                (id) => id !== task.childId,
              );
              return aliases.length > 0 ? { identityAliases: aliases } : {};
            })(),
            role: task.agent,
            title: task.title,
            task: task.task,
            status: task.status,
            model: task.model,
            reasoningEffort: task.thinking,
            observedThinking: task.observedThinking,
            usage: {
              ...(typeof task.toolUses === 'number' ? { toolUses: task.toolUses } : {}),
              ...(task.usage
                ? {
                    totalTokens:
                      (task.usage.input ?? 0) +
                      (task.usage.output ?? 0) +
                      (task.usage.cacheRead ?? 0) +
                      (task.usage.cacheWrite ?? 0),
                  }
                : {}),
              ...(typeof task.usage?.cost === 'number' ? { costUsd: task.usage.cost } : {}),
              ...(typeof task.startedAt === 'number'
                ? {
                    durationMs: Math.max(0, (task.endedAt ?? status.updatedAt) - task.startedAt),
                  }
                : {}),
            },
            ...(task.pendingApproval ? { awaitingApproval: true } : {}),
            output: task.output,
            outputTruncated: task.outputTruncated,
            ...(typeof task.resultReady === 'boolean' ? { resultReady: task.resultReady } : {}),
            error: task.error,
          })),
        };
      }
    }
    return {
      supported: projectedRun !== undefined,
      run: projectedRun ? maskUnavailableResume(projectedRun, sessionId) : null,
    } satisfies SubagentRunDetailResponse;
  }

  async function transcript(input: unknown): Promise<SubagentTranscriptPageResponse> {
    const assertCurrent = captureReadScope();
    const body = requireObject(input, 'subagent transcript input');
    const sessionId = requireString(body.sessionId, 'sessionId');
    const provider = requireEnum(body.provider, SUBAGENT_PROVIDERS, 'provider');
    if (isDeviceLinkInvoke() && provider !== 'pi' && readDeviceLinkModelSelectionOrigin() !== 'owner') {
      return { supported: false, entries: [] } satisfies SubagentTranscriptPageResponse;
    }
    const runIdOrAlias = requireString(body.runIdOrAlias, 'runIdOrAlias');
    const cursor = body.cursor === undefined ? undefined : requireString(body.cursor, 'cursor');
    const requestedLimit =
      body.limit === undefined ? undefined : requireNonNegativeInt(body.limit, 'limit');
    const limit = isDeviceLinkInvoke() ? Math.min(requestedLimit ?? 25, 25) : requestedLimit;
    assertCurrent();
    const run = await getSubagentRunDetail(sessionId, provider, runIdOrAlias);
    assertCurrent();
    const pageLimit = Math.max(1, Math.min(limit ?? 50, 100));
    const storedCodex = run && provider === 'codex' && run.capabilities.viewFullTranscript && (!cursor || /^\d+$/.test(cursor));
    if (run && (provider === 'acp' || storedCodex)) {
      const page = await readStoredSubagentTranscript(run.id, cursor, pageLimit);
      assertCurrent();
      return page;
    }
    if (run && provider === 'claude-code') {
      const page = await readClaudeSubagentTranscript(run, cursor, pageLimit);
      assertCurrent();
      return page;
    }
    if (run && provider === 'codex' && ports.locateCodexChild) {
      const parent = await getCodexSubagentParentThread(run);
      assertCurrent();
      if (parent) {
        const page = await readCodexChildTranscript(ports.locateCodexChild, parent, run.providerRunIds, cursor, pageLimit);
        assertCurrent();
        const visible = await getSubagentRunDetail(sessionId, provider, run.id);
        assertCurrent();
        return visible ? page : { supported: false, entries: [] };
      }
    }
    if (!run || provider !== 'pi' || !run.capabilities.viewFullTranscript) {
      return { supported: false, entries: [] } satisfies SubagentTranscriptPageResponse;
    }
    const generations = run.providerRunIds.filter((id) => RUN_DIRECTORY_ID.test(id));
    const nativeRunId = generations.at(-1);
    if (!nativeRunId) {
      return { supported: false, entries: [] } satisfies SubagentTranscriptPageResponse;
    }
    assertCurrent();
    const agentHome = path.join(ports.getUserDataDir(), 'pi-agent-home');
    const root = piSubagentRunRoot(agentHome, sessionId);
    const response = await readPiSubagentTranscriptPage(root, generations, { cursor, limit });
    assertCurrent();
    const status = (await listPiSubagentRuns(root)).find(
      (candidate) => candidate.runId === nativeRunId,
    );
    assertCurrent();
    if (!status) return response;
    const childTitles = new Map(
      status.tasks.map((task) => [task.childId, task.title ?? task.agent]),
    );
    return {
      ...response,
      entries: response.entries.map((entry) => ({
        ...entry,
        ...(entry.childId && childTitles.has(entry.childId)
          ? { childTitle: childTitles.get(entry.childId) }
          : {}),
      })),
    };
  }

  return { list, detail, transcript, resetReconcileFingerprints };
}
