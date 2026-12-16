import { describe, expect, it } from 'vitest';

import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import {
  createOrcaWorkerReportQueue,
  type OrcaWorkerReportQueueDeps,
} from '../orcaWorkerReportQueue.js';
import type { WorkerReportWithdrawalStanding } from '../orcaTeamService.js';

const WORKER = { workerId: 'w-review', workerSessionId: 'worker-session', leadSessionId: 'lead-session' };

function queued(
  clientId: string,
  text: string,
  origin: AgentInputQueuedMessage['origin'],
): AgentInputQueuedMessage {
  return {
    clientId,
    text,
    persistedContent: text,
    model: 'm',
    effort: '',
    permissionMode: 'default',
    workingDir: '/repo',
    chatMessage: { clientId, role: 'user', content: text, createdAt: '2026-11-10T00:00:00.000Z' },
    createOpts: { agentKind: 'claude-code', workingDir: '/repo', model: 'm' },
    ...(origin ? { origin } : {}),
  } as AgentInputQueuedMessage;
}

const ownReport = (clientId: string, text: string) =>
  queued(clientId, text, {
    kind: 'orca',
    senderLabel: 'reviewer',
    displayText: text,
    senderSessionId: WORKER.workerSessionId,
  });
const otherWorkerReport = (clientId: string, text: string) =>
  queued(clientId, text, {
    kind: 'orca',
    senderLabel: 'developer',
    displayText: text,
    senderSessionId: 'other-worker-session',
  });
const typedByUser = (clientId: string, text: string) => queued(clientId, text, undefined);
const ownBatch = (clientId: string, text: string) =>
  queued(clientId, text, {
    kind: 'orca',
    senderLabel: '',
    displayText: text,
    senderSessionId: WORKER.workerSessionId,
    autoBridge: true,
    autoBridgeBatchCount: 2,
  });

function makeLeadQueue(
  initial: AgentInputQueuedMessage[],
  opts: { standing?: (queuedIds: string[]) => WorkerReportWithdrawalStanding } = {},
) {
  const adopted: string[] = [];
  let queue = [...initial];
  const withdrawn: string[] = [];
  const deps: OrcaWorkerReportQueueDeps = {
    getSessionQueueSnapshot: async () => ({
      pendingQueue: [...queue],
      consumingClientIds: [],
      isWorking: true,
      willQueue: true,
      queuePaused: false,
    }),
    ensureQueueRestored: async () => true,
    replaceQueuedMessage: (_sessionId, clientId, next, expected) => {
      const index = queue.findIndex((item) => item.clientId === clientId);
      if (index < 0 || (expected && queue[index] !== expected)) return false;
      queue[index] = next;
      return true;
    },
    removeQueuedMessage: (_sessionId, clientId) => {
      const index = queue.findIndex((item) => item.clientId === clientId);
      if (index < 0) return false;
      queue.splice(index, 1);
      withdrawn.push(clientId);
      return true;
    },
    mergeQueuedMessages: (_sessionId, clientIds, buildReplacement) => {
      const first = queue.findIndex((item) => item.clientId === clientIds[0]);
      const targets = clientIds.map((_id, offset) => queue[first + offset]);
      if (first < 0 || targets.some((item, offset) => item?.clientId !== clientIds[offset])) return false;
      const replacement = buildReplacement(targets as AgentInputQueuedMessage[]);
      if (!replacement) return false;
      queue = [...queue.slice(0, first), replacement, ...queue.slice(first + clientIds.length)];
      return true;
    },
    resolveWorkerRole: async () => 'reviewer',
    adoptQueuedReport: (_workerSessionId, queuedMessageId) => {
      adopted.push(queuedMessageId);
    },
    reportWithdrawalStanding: () =>
      opts.standing?.(queue.map((item) => item.clientId)) ?? 'untracked',
    log: { info: () => undefined },
  };
  return {
    service: createOrcaWorkerReportQueue(deps),
    leadReads: () => queue.map((item) => `${item.clientId}:${item.text}`),
    withdrawn,
    adopted,
  };
}

describe('Worker management of its own reports queued at the Lead', () => {
  it('shows a Worker only its own reports and counts everything else', async () => {
    const { service } = makeLeadQueue([
      typedByUser('user-1', 'private note from the user'),
      ownReport('r1', 'Full report'),
      otherWorkerReport('o1', 'Another worker result'),
      ownReport('r2', 'Verdict unchanged'),
    ]);

    await expect(service.list(WORKER)).resolves.toEqual({
      leadIsWorking: true,
      willQueue: true,
      queuePaused: false,
      queuedCount: 4,
      reports: [
        { queuedMessageId: 'r1', position: 1, content: 'Full report', consuming: false },
        { queuedMessageId: 'r2', position: 3, content: 'Verdict unchanged', consuming: false },
      ],
    });
  });

  it('does not let the first Worker view, rewrite, withdraw or merge a multi-Worker batch', async () => {
    const batch = ownBatch('b1', '[From Orca Worker reviewer]\nA\n\n---\n\n[From Orca Worker developer]\nB');
    const { service, leadReads } = makeLeadQueue([batch, ownReport('r1', 'single')]);
    const status = await service.list(WORKER);
    expect(status.reports.map((r) => r.queuedMessageId)).toEqual(['r1']);
    const updated = await service.update({ ...WORKER, queuedMessageId: 'b1', message: 'clobber' });
    expect(updated.ok).toBe(false);
    if (!updated.ok) expect(updated.errorCode).toBe('NOT_YOUR_MESSAGE');
    const cancelled = await service.cancel({ ...WORKER, queuedMessageId: 'b1' });
    expect(cancelled.ok).toBe(false);
    if (!cancelled.ok) expect(cancelled.errorCode).toBe('NOT_YOUR_MESSAGE');
    const merged = await service.merge({ ...WORKER, queuedMessageIds: ['b1', 'r1'], message: 'combined' });
    expect(merged.ok).toBe(false);
    expect(leadReads()[0]).toContain('b1:');
  });

  it('keeps system follow-up events out of the Worker report controls', async () => {
    const event = queued('event', 'PR merged', {
      kind: 'orca', senderLabel: 'system', senderSessionId: WORKER.workerSessionId,
      autoBridge: true, followUpEvent: true,
    });
    const { service, leadReads } = makeLeadQueue([event, ownReport('r1', 'single')]);

    await expect(service.list(WORKER)).resolves.toMatchObject({
      queuedCount: 2, reports: [expect.objectContaining({ queuedMessageId: 'r1' })],
    });
    await expect(service.update({ ...WORKER, queuedMessageId: 'event', message: 'overwrite' }))
      .resolves.toMatchObject({ ok: false, errorCode: 'NOT_YOUR_MESSAGE' });
    await expect(service.cancel({ ...WORKER, queuedMessageId: 'event' }))
      .resolves.toMatchObject({ ok: false, errorCode: 'NOT_YOUR_MESSAGE' });
    await expect(service.merge({ ...WORKER, queuedMessageIds: ['event', 'r1'], message: 'combined' }))
      .resolves.toMatchObject({ ok: false });
    expect(leadReads()).toEqual(['event:PR merged', 'r1:single']);
  });

  it('rewrites an own report in place and refuses anyone else\'s message', async () => {
    const { service, leadReads } = makeLeadQueue([
      typedByUser('user-1', 'typed'),
      ownReport('r1', 'Full report'),
      otherWorkerReport('o1', 'Another worker result'),
    ]);

    await expect(service.update({ ...WORKER, queuedMessageId: 'r1', message: 'Blocking issues only' }))
      .resolves.toEqual({ ok: true, queuedMessageId: 'r1' });
    for (const queuedMessageId of ['user-1', 'o1']) {
      await expect(service.update({ ...WORKER, queuedMessageId, message: 'hijacked' }))
        .resolves.toMatchObject({ ok: false, errorCode: 'NOT_YOUR_MESSAGE' });
    }
    await expect(service.cancel({ ...WORKER, queuedMessageId: 'o1' }))
      .resolves.toMatchObject({ ok: false, errorCode: 'NOT_YOUR_MESSAGE' });

    expect(leadReads()).toEqual([
      'user-1:typed',
      'r1:[From Orca Worker reviewer (worker_id: w-review)]\nBlocking issues only',
      'o1:Another worker result',
    ]);
  });

  it.each<{ name: string; queue: string[]; standing: WorkerReportWithdrawalStanding; allowed: boolean }>([
    { name: 'the assignment has another accepted report', queue: ['r1'], standing: 'covered', allowed: true },
    { name: 'it belongs to an earlier assignment', queue: ['r1'], standing: 'other-assignment', allowed: true },
    { name: 'no assignment is running but another report stays queued', queue: ['r1', 'r2'], standing: 'untracked', allowed: true },
    { name: 'it is the assignment\'s only report', queue: ['r1', 'older'], standing: 'last', allowed: false },
    { name: 'no assignment is running and nothing else is queued', queue: ['r1'], standing: 'untracked', allowed: false },
  ])('withdraws a queued report only while the Lead still gets one: $name', async ({ queue, standing, allowed }) => {
    const { service, withdrawn } = makeLeadQueue(
      queue.map((id) => ownReport(id, `report ${id}`)),
      { standing: () => standing },
    );

    const result = await service.cancel({ ...WORKER, queuedMessageId: 'r1' });
    if (allowed) {
      expect(result).toEqual({ ok: true, queuedMessageId: 'r1' });
      expect(withdrawn).toEqual(['r1']);
    } else {
      expect(result).toMatchObject({ ok: false, errorCode: 'LAST_REPORT' });
      expect(withdrawn).toEqual([]);
    }
  });

  it('keeps one report when two withdrawals are issued in the same tool batch', async () => {
    const { service, leadReads } = makeLeadQueue(
      [ownReport('r1', 'first'), ownReport('r2', 'second')],
      { standing: (queuedIds) => (queuedIds.length > 1 ? 'covered' : 'last') },
    );

    const results = await Promise.all([
      service.cancel({ ...WORKER, queuedMessageId: 'r1' }),
      service.cancel({ ...WORKER, queuedMessageId: 'r2' }),
    ]);

    expect(results.map((result) => (result.ok ? 'ok' : result.errorCode))).toEqual(['ok', 'LAST_REPORT']);
    expect(leadReads()).toEqual(['r2:second']);
  });

  it.each([
    { name: 'hidden continue instruction', patch: { originalSyntheticTrigger: 'continue' as const, autoResume: true } },
    { name: 'zero-output resend', patch: { supersedesUserClientId: 'r0', retrySourceClientId: 'r0' } },
  ])('does not expose the Lead\'s own recovery input as a Worker report: $name', async ({ patch }) => {
    const { service, leadReads, withdrawn } = makeLeadQueue([
      { ...ownReport('recovery', 'report being retried'), ...patch },
      ownReport('r1', 'Full report'),
    ]);

    expect((await service.list(WORKER)).reports.map((report) => report.queuedMessageId)).toEqual(['r1']);
    await expect(service.update({ ...WORKER, queuedMessageId: 'recovery', message: 'hijacked' }))
      .resolves.toMatchObject({ ok: false, errorCode: 'NOT_YOUR_MESSAGE' });
    await expect(service.cancel({ ...WORKER, queuedMessageId: 'recovery' }))
      .resolves.toMatchObject({ ok: false, errorCode: 'NOT_YOUR_MESSAGE' });
    expect(leadReads()[0]).toBe('recovery:report being retried');
    expect(withdrawn).toEqual([]);
  });

  it.each([
    { name: 'a merged report is the current assignment\'s', standing: 'last' as const, adopts: true },
    { name: 'all merged reports belong to earlier assignments', standing: 'other-assignment' as const, adopts: false },
  ])('hands the current assignment\'s report record to the merge survivor: $name', async ({ standing, adopts }) => {
    const { service, adopted } = makeLeadQueue(
      [ownReport('r1', 'earlier'), ownReport('r2', 'current')],
      { standing: () => standing },
    );

    await expect(service.merge({ ...WORKER, queuedMessageIds: ['r1', 'r2'], message: 'one report' }))
      .resolves.toMatchObject({ ok: true, queuedMessageId: 'r1' });
    expect(adopted).toEqual(adopts ? ['r1'] : []);

    const refused = makeLeadQueue(
      [ownReport('r1', 'earlier'), typedByUser('user-1', 'typed'), ownReport('r2', 'current')],
      { standing: () => 'last' },
    );
    await refused.service.merge({ ...WORKER, queuedMessageIds: ['r1', 'r2'], message: 'one report' });
    expect(refused.adopted).toEqual([]);
  });

  it('merges adjacent own reports into one and leaves the queue untouched when they are not adjacent', async () => {
    const adjacent = makeLeadQueue([
      ownReport('r1', 'Full report'),
      ownReport('r2', 'Verdict unchanged'),
      typedByUser('user-1', 'typed'),
    ]);
    await expect(adjacent.service.merge({ ...WORKER, queuedMessageIds: ['r1', 'r2'], message: 'One current report' }))
      .resolves.toMatchObject({ ok: true, queuedMessageId: 'r1', status: { reports: [{ queuedMessageId: 'r1', position: 0 }] } });
    expect(adjacent.leadReads()).toEqual([
      'r1:[From Orca Worker reviewer (worker_id: w-review)]\nOne current report',
      'user-1:typed',
    ]);

    const split = makeLeadQueue([
      ownReport('r1', 'Full report'),
      typedByUser('user-1', 'typed'),
      ownReport('r2', 'Verdict unchanged'),
    ]);
    const before = split.leadReads();
    await expect(split.service.merge({ ...WORKER, queuedMessageIds: ['r1', 'r2'], message: 'One current report' }))
      .resolves.toMatchObject({
        ok: false,
        errorCode: 'QUEUE_CHANGED',
        status: { reports: [{ queuedMessageId: 'r1', position: 0 }, { queuedMessageId: 'r2', position: 2 }] },
      });
    expect(split.leadReads()).toEqual(before);
  });
});
