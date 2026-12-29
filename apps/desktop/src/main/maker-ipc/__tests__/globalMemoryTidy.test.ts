import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { Maker } from '@cindy/maker-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  buildGlobalMemoryTidyPrompt,
  createGlobalMemoryTidyCoordinator,
  DEFAULT_MEMORY_TIDY_CADENCE,
  defaultTidyState,
  evaluateGlobalMemoryTidyPlan,
  GLOBAL_MEMORY_TIDY_STATE_FILE,
  prioritizeLocalTidyRoutes,
  readGlobalMemoryTidyState,
  resolveEffectiveCadence,
  resolveLocalTidyRoutes,
  selectLocalTidyRoute,
  selectLocalTidyRoutes,
  TIDY_CORE_INDEX_SOFT_BYTES,
  TIDY_ERROR_RETRY_BACKOFF_MS,
  TIDY_HISTORY_LIMIT,
  TIDY_MAX_BOTS_PER_RUN,
  TIDY_MIN_HUMAN_MESSAGES,
  type TidyTeammateInput,
} from '../globalMemoryTidy.js';
import { executeGlobalTidyPrompt } from '../memoryTidyTurnCore.js';
import { teammateProjectMemoryDir } from '../botProjectMemory.js';
import { localizeSubscriptionAccountError, parseAgentErrorCode, parseSubscriptionResetAtMs } from '@cindy/maker-shared/error-redaction';

const DAY_MS = 24 * 60 * 60 * 1000;

describe('globalMemoryTidy', () => {
  let root = '';
  let globalSkillsDir = '';

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'global-memory-tidy-'));
    globalSkillsDir = path.join(root, 'global-skills');
    await fs.mkdir(globalSkillsDir, { recursive: true });
  });

  afterEach(async () => {
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  async function makeBot(botId: string, displayName: string, memoryEnabled = true): Promise<TidyTeammateInput> {
    const workspace = path.join(root, 'bots', botId, 'workspace');
    await fs.mkdir(teammateProjectMemoryDir(workspace), { recursive: true });
    return { botId, displayName, workspace, memoryEnabled };
  }

  it('schedules an oversized core index by source bytes even when its preview only contains a heading and a pointer', async () => {
    const bot = await makeBot('long-index', 'Buddy');
    const raw = `# Core\n${'行'.repeat(2000)}\n- topic.md`;
    await fs.writeFile(path.join(teammateProjectMemoryDir(bot.workspace), 'MEMORY.md'), raw);
    const now = Date.now();
    const state = defaultTidyState();
    state.bots[bot.botId] = { reviewedAt: now - 1, filesSince: now };
    const plan = await evaluateGlobalMemoryTidyPlan({
      teammates: [bot], state, now, manual: false, countHumanMessages: async () => 0,
    });
    expect(plan.reason).toBe('backlog');
    expect(plan.candidates[0]?.coreIndexBytes).toBe(Buffer.byteLength(raw));
    expect(buildGlobalMemoryTidyPrompt(plan)).toContain(`core_memory_bytes: ${Buffer.byteLength(raw)}`);
    expect(plan.candidates[0]?.coreIndexPreview.length).toBeLessThanOrEqual(600);
  });

  it('skips memory-disabled buddies, gates idle runs to zero LLM calls, caps to top 4, and gathers global context', async () => {
    const disabled = await makeBot('bot-off', 'Silent', false);
    const idle = await makeBot('bot-idle', 'Idle', true);
    const activeBots: TidyTeammateInput[] = [];
    for (let i = 1; i <= 5; i++) {
      const bot = await makeBot(`bot-${i}`, `Buddy${i}`, true);
      await fs.writeFile(
        path.join(teammateProjectMemoryDir(bot.workspace), 'MEMORY.md'),
        i === 1 ? `# Core\n${'x'.repeat(TIDY_CORE_INDEX_SOFT_BYTES + 128)}\n` : `# Core for Buddy${i}\n- concise\n`,
      );
      activeBots.push(bot);
    }

    const skillFolder = path.join(globalSkillsDir, 'pdf-helper');
    await fs.mkdir(skillFolder, { recursive: true });
    await fs.writeFile(
      path.join(skillFolder, 'SKILL.md'),
      '---\nname: pdf-helper\ndescription: Extract tables from PDF files\n---\nInstructions\n',
    );

    const countHumanMessages = vi.fn(async (botId: string) => {
      if (botId === 'bot-idle') return 5;
      if (botId === 'bot-1') return 40;
      if (botId.startsWith('bot-')) return TIDY_MIN_HUMAN_MESSAGES + 2;
      return 0;
    });

    const idlePlan = await evaluateGlobalMemoryTidyPlan({
      teammates: [disabled, idle],
      state: defaultTidyState(),
      now: Date.now(),
      manual: false,
      globalSkillsDir,
      countHumanMessages,
    });
    expect(idlePlan.shouldRun).toBe(false);
    expect(idlePlan.reason).toBe('no-backlog');
    expect(countHumanMessages).not.toHaveBeenCalledWith('bot-off', expect.any(Number));

    const activePlan = await evaluateGlobalMemoryTidyPlan({
      teammates: [disabled, idle, ...activeBots],
      state: defaultTidyState(),
      now: Date.now(),
      manual: false,
      globalSkillsDir,
      countHumanMessages,
    });
    expect(activePlan.shouldRun).toBe(true);
    expect(activePlan.candidates).toHaveLength(TIDY_MAX_BOTS_PER_RUN);
    expect(activePlan.omittedCount).toBe(1);
    expect(activePlan.candidates[0]!.botId).toBe('bot-1');
    expect(activePlan.installedGlobalSkills).toEqual([
      { name: 'pdf-helper', description: 'Extract tables from PDF files' },
    ]);

    const prompt = buildGlobalMemoryTidyPrompt(activePlan);
    expect(prompt).toContain('Buddy1');
    expect(prompt).toContain('pdf-helper');
    expect(prompt).not.toContain('Silent');
    expect(prompt).toContain('MEMORY.md');
  });

  it('enforces cadence, auto-archives sessions, snapshots only on updates, and preserves watermarks on error', async () => {
    const bot = await makeBot('bot-main', 'Mimi', true);
    await fs.writeFile(
      path.join(teammateProjectMemoryDir(bot.workspace), 'MEMORY.md'),
      '# Core\n- concise\n',
    );

    let clock = 1_800_000_000_000;
    const executeTidyPrompt = vi.fn<
      (input: { prompt: string; workingDir: string; extraDirs: string[]; writableDirs: string[] }) =>
        Promise<{ ok: boolean; output: string; sessionId?: string }>
    >(async () => ({ ok: true, output: 'Merged duplicate release notes for Mimi.', sessionId: 'tidy-sess-1' }));
    const archiveSession = vi.fn(async (_sessionId: string) => {});
    const snapshotTeammate = vi.fn(async () => {});

    const coordinator = createGlobalMemoryTidyCoordinator({
      readOwnerRoot: () => root,
      assertCurrent: () => {},
      listLocalTeammates: async () => [bot],
      countHumanMessages: async () => TIDY_MIN_HUMAN_MESSAGES + 5,
      executeTidyPrompt,
      archiveSession,
      snapshotTeammate,
      globalSkillsDir,
      now: () => clock,
    });

    const initialStatus = await coordinator.getStatus();
    expect(initialStatus.cadence).toBe(DEFAULT_MEMORY_TIDY_CADENCE);
    expect(initialStatus.isCustomCadence).toBe(false);

    const first = await coordinator.run({ manual: false });
    expect(first.outcome).toBe('updated');
    expect(first.touchedBots).toEqual(['Mimi']);
    expect(executeTidyPrompt).toHaveBeenCalledOnce();
    expect(archiveSession).toHaveBeenCalledWith('tidy-sess-1');
    expect(snapshotTeammate).toHaveBeenCalledWith('bot-main', bot.workspace, 'Tidy teammate memory and skills');
    const persistedAfterDefaultRun = JSON.parse(
      await fs.readFile(path.join(root, GLOBAL_MEMORY_TIDY_STATE_FILE), 'utf8'),
    ) as Record<string, unknown>;
    expect('cadenceOverride' in persistedAfterDefaultRun).toBe(false);
    expect('cadence' in persistedAfterDefaultRun).toBe(false);

    clock += DAY_MS;
    const tooSoon = await coordinator.run({ manual: false });
    expect(tooSoon.outcome).toBe('skipped');
    expect(tooSoon.summary).toBe('cadence-not-due');
    expect(executeTidyPrompt).toHaveBeenCalledOnce();

    const offStatus = await coordinator.setCadence('off');
    expect(offStatus.isCustomCadence).toBe(true);
    clock += 30 * DAY_MS;
    expect((await coordinator.run({ manual: false })).summary).toBe('cadence-off');

    executeTidyPrompt.mockResolvedValueOnce({ ok: true, output: 'NO_CHANGES', sessionId: 'tidy-sess-2' });
    const quiet = await coordinator.run({ manual: true });
    expect(quiet.outcome).toBe('idle');
    expect(snapshotTeammate).toHaveBeenCalledOnce();
    expect(archiveSession).toHaveBeenCalledWith('tidy-sess-2');

    const resetStatus = await coordinator.setCadence(null);
    expect(resetStatus.cadence).toBe(DEFAULT_MEMORY_TIDY_CADENCE);
    expect(resetStatus.isCustomCadence).toBe(false);
    const beforeError = await readGlobalMemoryTidyState(root);
    expect(beforeError.cadenceOverride).toBeUndefined();
    expect(resolveEffectiveCadence(beforeError)).toBe(DEFAULT_MEMORY_TIDY_CADENCE);
    const prevReviewedAt = beforeError.bots['bot-main']!.reviewedAt;
    const prevLastRunAt = beforeError.lastRunAt;
    clock += 10 * DAY_MS;
    executeTidyPrompt.mockResolvedValueOnce({ ok: false, output: 'rate limited', sessionId: 'tidy-sess-3' });
    const failed = await coordinator.run({ manual: false });
    expect(failed.outcome).toBe('error');
    expect(archiveSession).toHaveBeenCalledWith('tidy-sess-3');
    const afterError = await readGlobalMemoryTidyState(root);
    expect(afterError.bots['bot-main']!.reviewedAt).toBe(prevReviewedAt);
    expect(afterError.lastRunAt).toBe(prevLastRunAt);
    expect(afterError.lastErrorAt).toBe(clock);

    clock += 60 * 60 * 1000;
    const inBackoff = await coordinator.run({ manual: false });
    expect(inBackoff.outcome).toBe('skipped');
    expect(inBackoff.summary).toBe('error-backoff');

    clock += TIDY_ERROR_RETRY_BACKOFF_MS;
    executeTidyPrompt.mockResolvedValueOnce({ ok: true, output: 'NO_CHANGES', sessionId: 'tidy-sess-4' });
    const recovered = await coordinator.run({ manual: false });
    expect(recovered.outcome).toBe('idle');
    const afterRecovery = await readGlobalMemoryTidyState(root);
    expect(afterRecovery.lastErrorAt).toBe(0);
    expect(afterRecovery.lastRunAt).toBe(clock);
  });

  it('preserves concurrent setCadence during an in-flight run, guards concurrent file edits, and stabilizes baselineAt', async () => {
    const bot = await makeBot('bot-race', 'Race', true);
    let clock = 1_900_000_000_000;
    const seenSince: number[] = [];
    let releaseRun!: () => void;
    let enteredRun!: () => void;
    const runEntered = new Promise<void>((r) => { enteredRun = r; });

    const coordinator = createGlobalMemoryTidyCoordinator({
      readOwnerRoot: () => root,
      assertCurrent: () => {},
      listLocalTeammates: async () => [bot],
      countHumanMessages: async (_botId, sinceMs) => {
        seenSince.push(sinceMs);
        return seenSince.length === 1 ? 5 : TIDY_MIN_HUMAN_MESSAGES + 1;
      },
      executeTidyPrompt: async () => {
        enteredRun();
        await new Promise<void>((r) => { releaseRun = r; });
        clock += 60_000;
        return { ok: true, output: 'Updated notes.', sessionId: 'tidy-race' };
      },
      hasConcurrentActivity: async () => true,
      globalSkillsDir,
      now: () => clock,
    });

    expect((await coordinator.run({ manual: false })).outcome).toBe('skipped');
    const firstSince = seenSince[0]!;
    clock += 20 * DAY_MS;

    const runStartClock = clock;
    const inFlight = coordinator.run({ manual: false });
    await runEntered;
    expect(seenSince[1]).toBe(firstSince);
    await coordinator.setCadence('off');
    releaseRun();
    const res = await inFlight;
    expect(res.outcome).toBe('updated');

    const finalState = await readGlobalMemoryTidyState(root);
    expect(finalState.cadenceOverride).toBe('off');
    expect(resolveEffectiveCadence(finalState)).toBe('off');
    expect(finalState.bots['bot-race']!.filesSince).toBe(runStartClock);

    await fs.writeFile(
      path.join(root, GLOBAL_MEMORY_TIDY_STATE_FILE),
      JSON.stringify({ version: 1, cadence: 'weekly', baselineAt: 1, lastRunAt: 0, lastErrorAt: 0, lastOutcome: null, lastSummary: '', lastTouchedBots: [], bots: {}, globalSkillsReviewedAt: 0 }),
    );
    expect((await readGlobalMemoryTidyState(root)).cadenceOverride).toBeUndefined();
    await fs.writeFile(
      path.join(root, GLOBAL_MEMORY_TIDY_STATE_FILE),
      JSON.stringify({ version: 1, cadence: 'monthly', baselineAt: 1, lastRunAt: 0, lastErrorAt: 0, lastOutcome: null, lastSummary: '', lastTouchedBots: [], bots: {}, globalSkillsReviewedAt: 0 }),
    );
    expect((await readGlobalMemoryTidyState(root)).cadenceOverride).toBe('monthly');
  });

  function historyCoordinator(
    bot: TidyTeammateInput,
    clock: { now: number },
    executeTidyPrompt: Parameters<typeof createGlobalMemoryTidyCoordinator>[0]['executeTidyPrompt'],
    owner: () => string = () => root,
  ) {
    return createGlobalMemoryTidyCoordinator({
      readOwnerRoot: owner,
      assertCurrent(expected) { if (expected !== owner()) throw new Error('OWNER_CHANGED'); },
      listLocalTeammates: async () => [bot],
      countHumanMessages: async () => TIDY_MIN_HUMAN_MESSAGES + 1,
      executeTidyPrompt,
      globalSkillsDir,
      now: () => clock.now,
    });
  }

  it('keeps manual and scheduled runs newest first without polling, raw output, or scheduling changes', async () => {
    const bot = await makeBot('bot-history', 'History');
    const clock = { now: 1_800_000_000_000 };
    const secret = 'token-value in /private/workspace';
    const execute = vi.fn<Parameters<typeof createGlobalMemoryTidyCoordinator>[0]['executeTidyPrompt']>();
    const coordinator = historyCoordinator(bot, clock, execute);
    const start = clock.now;

    execute.mockImplementationOnce(async () => { clock.now += 1000; return { ok: true, output: `Merged ${secret}` }; });
    expect((await coordinator.run()).outcome).toBe('updated');
    clock.now += 1000;
    expect((await coordinator.run()).summary).toBe('cadence-not-due');
    execute.mockImplementationOnce(async () => { clock.now += 1000; return { ok: true, output: 'NO_CHANGES' }; });
    expect((await coordinator.run({ manual: true })).outcome).toBe('idle');
    execute.mockImplementationOnce(async () => { clock.now += 1000; return { ok: false, output: secret, reason: 'timeout' }; });
    expect((await coordinator.run({ manual: true })).outcome).toBe('error');
    expect((await coordinator.run()).outcome).toBe('skipped');
    const beforeThrow = await readGlobalMemoryTidyState(root);
    execute.mockImplementationOnce(async () => { clock.now += 1000; throw new Error(secret); });
    expect((await coordinator.run({ manual: true })).outcome).toBe('error');

    expect((await coordinator.getStatus()).recentRuns).toEqual([
      { trigger: 'manual', startedAt: start + 4000, finishedAt: start + 5000, outcome: 'error', reason: 'failed' },
      { trigger: 'manual', startedAt: start + 3000, finishedAt: start + 4000, outcome: 'error', reason: 'timeout' },
      { trigger: 'manual', startedAt: start + 2000, finishedAt: start + 3000, outcome: 'idle' },
      { trigger: 'scheduled', startedAt: start, finishedAt: start + 1000, outcome: 'updated' },
    ]);
    const { recentRuns: _before, ...schedulingBefore } = beforeThrow;
    const { recentRuns, ...schedulingAfter } = await readGlobalMemoryTidyState(root);
    expect(schedulingAfter).toEqual(schedulingBefore);
    expect(JSON.stringify(recentRuns)).not.toContain('token-value');
    expect(JSON.stringify(recentRuns)).not.toContain('/private');
  });

  it('caps run history and drops malformed entries from an older or damaged state', async () => {
    const bot = await makeBot('bot-cap', 'Cap');
    const clock = { now: 1_800_000_000_000 };
    const coordinator = historyCoordinator(bot, clock, async () => { clock.now += 1; return { ok: true, output: 'NO_CHANGES' }; });
    const file = path.join(root, GLOBAL_MEMORY_TIDY_STATE_FILE);
    await fs.writeFile(file, JSON.stringify({ version: 1, cadenceOverride: 'monthly', lastRunAt: 5, lastOutcome: 'idle' }));
    expect(await coordinator.getStatus()).toMatchObject({ cadence: 'monthly', lastRunAt: 5, recentRuns: [] });

    const saved = { trigger: 'manual', startedAt: 1, finishedAt: 2, outcome: 'error', reason: 'timeout' };
    await fs.writeFile(file, JSON.stringify({ version: 1, recentRuns: [
      null, 'x', { ...saved, trigger: 'other' }, { ...saved, startedAt: 'x' }, { ...saved, outcome: 'skipped' },
      { ...saved, startedAt: 1e20 }, { ...saved, finishedAt: 1e20 }, { ...saved, startedAt: -1e20 },
      { ...saved, reason: 'raw detail', extra: 'raw detail' }, saved,
    ] }));
    expect((await coordinator.getStatus()).recentRuns).toEqual([{ ...saved, reason: 'failed' }, saved]);

    for (let i = 0; i < TIDY_HISTORY_LIMIT + 2; i++) await coordinator.run({ manual: true });
    const persisted = JSON.parse(await fs.readFile(file, 'utf8')) as { recentRuns: Array<{ finishedAt: number }> };
    expect(persisted.recentRuns).toHaveLength(TIDY_HISTORY_LIMIT);
    expect(persisted.recentRuns[0]!.finishedAt).toBe(clock.now);
    expect(persisted.recentRuns.some((run) => run.finishedAt === 2)).toBe(false);
  });

  it('keeps run history in its own account and never writes a late result into the next one', async () => {
    const bot = await makeBot('bot-owner', 'Owner');
    const clock = { now: 1_800_000_000_000 };
    const ownerA = path.join(root, 'owner-a');
    const ownerB = path.join(root, 'owner-b');
    let owner = ownerA;
    let switchDuringRun = false;
    const coordinator = historyCoordinator(bot, clock, async () => {
      if (switchDuringRun) owner = ownerB;
      return { ok: true, output: 'NO_CHANGES' };
    }, () => owner);

    await coordinator.run({ manual: true });
    owner = ownerB;
    expect((await coordinator.getStatus()).recentRuns).toEqual([]);
    owner = ownerA;
    switchDuringRun = true;
    expect((await coordinator.run({ manual: true })).outcome).toBe('error');
    expect((await coordinator.getStatus()).recentRuns).toEqual([]);
    owner = ownerA;
    expect((await coordinator.getStatus()).recentRuns).toHaveLength(1);
  });

  const limit = '[SUBSCRIPTION_POOL_MODEL_LIMITED] Subscription usage limit for this model';
  const turnInput = { prompt: 'tidy', workingDir: os.tmpdir(), extraDirs: [], writableDirs: [] };

  function turnResources(createSession: Maker['createSession']) {
    const closeSession = vi.fn(async () => {});
    return {
      getMaker: () => ({ createSession, closeSession }),
      resolveRoutes: async () => [{ agentKind: 'claude-code' as const, providerId: 'anthropic', model: 'claude-sonnet-4-6' }],
      hide: vi.fn(async () => {}),
      archive: vi.fn(async () => {}),
      warn: vi.fn(),
      assertCleanupCurrent() {},
    };
  }

  function createCompletedSession(id: string, text = 'Merged duplicate notes.'): Awaited<ReturnType<Maker['createSession']>> {
    type Listener = Parameters<Awaited<ReturnType<Maker['createSession']>>['onEvent']>[0];
    let listener: Listener | null = null;
    return {
      id,
      onEvent(cb: Listener) {
        listener = cb;
        return () => { listener = null; };
      },
      async send() {
        listener?.({ type: 'text', data: { text, isFinal: true } });
        listener?.({ type: 'done', data: {} });
        return { accepted: true };
      },
    } as unknown as Awaited<ReturnType<Maker['createSession']>>;
  }

  it('distinguishes skipped checks from model calls with no changes and reports the full candidate set', async () => {
    const bots = [await makeBot('a', 'Alpha'), await makeBot('b', 'Beta')];
    const quiet = createCompletedSession('quiet', 'NO_CHANGES');
    const send = vi.spyOn(quiet, 'send');
    const resources = turnResources(vi.fn<Maker['createSession']>()
      .mockResolvedValueOnce(quiet)
      .mockResolvedValueOnce(createCompletedSession('partial', 'Merged duplicate preferences for Alpha only.')));
    const count = vi.fn(async () => 0);
    const coordinator = createGlobalMemoryTidyCoordinator({
      readOwnerRoot: () => root,
      assertCurrent() {},
      listLocalTeammates: async () => bots,
      countHumanMessages: count,
      executeTidyPrompt: input => executeGlobalTidyPrompt(resources, input),
    });

    expect((await coordinator.run()).summary).toBe('no-backlog');
    expect(resources.getMaker().createSession).not.toHaveBeenCalled();
    count.mockResolvedValue(TIDY_MIN_HUMAN_MESSAGES);
    expect((await coordinator.run()).outcome).toBe('idle');
    expect(send).toHaveBeenCalledOnce();
    expect(await coordinator.run({ manual: true })).toMatchObject({
      outcome: 'updated', touchedBots: ['Alpha', 'Beta'],
    });
  });

  it('backs off when the local fallback subscription rejects session creation', async () => {
    const acp = { harness: 'acp' as const, providerId: 'acp-plugin:agy:agy', model: 'gemini-3-pro', effort: 'high', fastMode: false };
    const claude = { harness: 'claude' as const, providerId: 'anthropic', model: 'claude-sonnet-4-6', effort: 'medium', fastMode: false };
    const now = Date.now();
    const rawLimit = `${limit}\nresetAtMs=${now + 3_600_000}\notherAccountSignedOut=true`;
    const summary = `${rawLimit}\nproviderId=anthropic\nmodel=claude-sonnet-4-6`;
    const createSession = vi.fn(async () => { throw new Error(rawLimit + '\nprivate detail'); });
    const resources = {
      ...turnResources(createSession),
      resolveRoutes: async () => selectLocalTidyRoutes({ current: acp, available: [{ route: acp }, { route: claude }] }),
    };
    const bot = await makeBot('bot-main', 'Mimi');
    let clock = now;
    const coordinator = createGlobalMemoryTidyCoordinator({
      readOwnerRoot: () => root,
      assertCurrent() {},
      listLocalTeammates: async () => [bot],
      countHumanMessages: async () => TIDY_MIN_HUMAN_MESSAGES + 1,
      executeTidyPrompt: input => executeGlobalTidyPrompt(resources, input),
      globalSkillsDir,
      now: () => clock,
    });

    expect(await coordinator.run({ manual: true })).toEqual({
      outcome: 'error', summary, touchedBots: [],
    });
    const state = await readGlobalMemoryTidyState(root);
    expect(state).toMatchObject({ lastOutcome: 'error', lastErrorAt: now, lastSummary: summary, lastRunAt: 0 });
    expect(state.bots).toEqual({});
    clock += TIDY_ERROR_RETRY_BACKOFF_MS - 1;
    expect((await coordinator.run()).summary).toBe('error-backoff');
    expect(createSession).toHaveBeenCalledOnce();
    expect(resources.hide).not.toHaveBeenCalled();
    expect(resources.archive).not.toHaveBeenCalled();
    expect(resources.getMaker().closeSession).not.toHaveBeenCalled();
    expect((await coordinator.run({ manual: true })).outcome).toBe('error');
    expect(createSession).toHaveBeenCalledTimes(2);
  });

  it('discards invalid reset times and unrelated details from the stored pool failure', async () => {
    const resources = turnResources(async () => { throw new Error(limit + '\nresetAtMs=invalid\nprivate detail'); });
    await expect(executeGlobalTidyPrompt(resources, turnInput)).resolves.toEqual({
      ok: false,
      reason: 'usage-limited',
      output: `${limit}\nproviderId=anthropic\nmodel=claude-sonnet-4-6`,
    });
  });

  it('classifies turn failures that never reached a model', async () => {
    const resources = turnResources(async () => { throw new Error('unused'); });
    await expect(executeGlobalTidyPrompt({ ...resources, getMaker: () => null }, turnInput))
      .resolves.toMatchObject({ ok: false, reason: 'not-ready' });
    await expect(executeGlobalTidyPrompt({ ...resources, resolveRoutes: async () => [] }, turnInput))
      .resolves.toMatchObject({ ok: false, reason: 'no-model' });
  });

  it('keeps the timeout classification when aborting the turn rejects the pending send', async () => {
    vi.useFakeTimers();
    try {
      let rejectSend!: (error: Error) => void;
      const sending = Promise.withResolvers<void>();
      const session = {
        id: 'tidy-timeout',
        onEvent: () => () => {},
        send: () => new Promise((_resolve, reject) => { rejectSend = reject; sending.resolve(); }),
        abort: async () => { rejectSend(new Error('aborted')); },
      };
      const resources = turnResources((async () => session) as unknown as Maker['createSession']);
      const result = executeGlobalTidyPrompt(resources, turnInput);
      await sending.promise;
      await vi.runOnlyPendingTimersAsync();
      await expect(result).resolves.toMatchObject({ ok: false, reason: 'timeout' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not turn unrelated startup exceptions into quota results', async () => {
    const failure = new Error('unrelated startup failure');
    const resources = turnResources(async () => { throw failure; });
    await expect(executeGlobalTidyPrompt(resources, turnInput)).rejects.toBe(failure);
  });

  it('does not report a quota result after the request has retired during session startup', async () => {
    let current = true;
    const resources = turnResources(async () => { current = false; throw new Error(limit); });
    await expect(executeGlobalTidyPrompt({
      ...resources,
      assertCurrent() { if (!current) throw new Error('retired request'); },
    }, turnInput)).rejects.toThrow('retired request');
  });

  it('skips a pre-known exhausted subscription pool when ACP is default and runs on a healthy local built-in model', async () => {
    const acp = { harness: 'acp' as const, providerId: 'acp-plugin:agy:agy', model: 'gemini-3-pro', effort: 'high', fastMode: false };
    const claude = { harness: 'claude' as const, providerId: 'anthropic', model: 'claude-sonnet-4-6', effort: 'medium', fastMode: false };
    const codex = { harness: 'codex' as const, providerId: 'openai', model: 'gpt-5.4', effort: 'high', fastMode: false };
    const pi = { harness: 'pi' as const, providerId: 'deepseek', model: 'deepseek-chat', effort: '', fastMode: false };
    const inspected = { current: acp, available: [{ route: acp }, { route: claude }, { route: codex }, { route: pi }] };
    const probed: Array<[string, string]> = [];
    const readAvailability = vi.fn(async (providerId: string, model: string) => {
      probed.push([providerId, model]);
      if (providerId === 'anthropic') return false;
      if (providerId === 'openai') return true;
      return null;
    });
    const startedRoutes: Array<{ agentKind: string; providerId?: string | null; model?: string }> = [];
    const createSession = vi.fn(async (opts: Parameters<Maker['createSession']>[0]) => {
      startedRoutes.push({ agentKind: opts.agentKind, providerId: opts.providerId, model: opts.model });
      return createCompletedSession(opts.id!, 'Updated buddy notes.');
    });
    const resources = {
      ...turnResources(createSession),
      resolveRoutes: () => resolveLocalTidyRoutes(inspected, null, readAvailability),
    };

    const result = await executeGlobalTidyPrompt(resources, turnInput);
    expect(result).toMatchObject({ ok: true, output: 'Updated buddy notes.' });
    expect(startedRoutes).toEqual([{ agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4' }]);
    expect(probed).toEqual([
      ['anthropic', 'claude-sonnet-4-6'],
      ['openai', 'gpt-5.4'],
      ['deepseek', 'deepseek-chat'],
    ]);
  });

  it('falls back to the next local built-in candidate when createSession throws SUBSCRIPTION_POOL_MODEL_LIMITED on a stale cache', async () => {
    const acp = { harness: 'acp' as const, providerId: 'acp-plugin:agy:agy', model: 'gemini-3-pro', effort: 'high', fastMode: false };
    const claude = { harness: 'claude' as const, providerId: 'anthropic', model: 'claude-sonnet-4-6', effort: 'medium', fastMode: false };
    const codex = { harness: 'codex' as const, providerId: 'openai', model: 'gpt-5.4', effort: 'high', fastMode: false };
    const pi = { harness: 'pi' as const, providerId: 'deepseek', model: 'deepseek-chat', effort: '', fastMode: false };
    const inspected = { current: acp, available: [{ route: acp }, { route: claude }, { route: codex }, { route: pi }] };
    const attemptedIds: string[] = [];
    const attemptedModels: string[] = [];
    const createSession = vi.fn(async (opts: Parameters<Maker['createSession']>[0]) => {
      attemptedIds.push(opts.id!);
      attemptedModels.push(`${opts.agentKind}:${opts.providerId}:${opts.model}`);
      if (opts.providerId === 'anthropic') {
        throw new Error(`${limit}\nresetAtMs=${Date.now() + 7_200_000}`);
      }
      return createCompletedSession(opts.id!, 'Tidied with fallback.');
    });
    const resources = {
      ...turnResources(createSession),
      resolveRoutes: () => resolveLocalTidyRoutes(inspected, null, async () => true),
    };

    const result = await executeGlobalTidyPrompt(resources, turnInput);
    expect(result).toMatchObject({ ok: true, output: 'Tidied with fallback.' });
    expect(attemptedModels).toEqual([
      'claude-code:anthropic:claude-sonnet-4-6',
      'codex:openai:gpt-5.4',
    ]);
    expect(new Set(attemptedIds).size).toBe(2);
    expect(resources.warn).toHaveBeenCalledTimes(1);
    expect(resources.hide).toHaveBeenCalledOnce();
    expect(resources.archive).toHaveBeenCalledOnce();
  });

  it('preserves earliest resetAtMs, matched providerId/model, localization compatibility, and 6h backoff when all local candidates are limited', async () => {
    const acp = { harness: 'acp' as const, providerId: 'acp-plugin:agy:agy', model: 'gemini-3-pro', effort: 'high', fastMode: false };
    const sonnet = { harness: 'claude' as const, providerId: 'anthropic', model: 'claude-sonnet-4-6', effort: 'medium', fastMode: false };
    const opus = { harness: 'claude' as const, providerId: 'anthropic', model: 'claude-opus-4-6', effort: 'high', fastMode: false };
    const codex = { harness: 'codex' as const, providerId: 'openai', model: 'gpt-5.4', effort: 'high', fastMode: false };
    const now = Date.now();
    const earlierReset = now + 1_800_000;
    const laterReset = now + 7_200_000;
    const attempted: string[] = [];
    const createSession = vi.fn(async (opts: Parameters<Maker['createSession']>[0]) => {
      attempted.push(`${opts.providerId}/${opts.model}`);
      if (opts.model === 'claude-sonnet-4-6') throw new Error(`${limit}\nresetAtMs=${laterReset}`);
      if (opts.model === 'claude-opus-4-6') throw new Error(`${limit}\nresetAtMs=${earlierReset}\notherAccountSignedOut=true`);
      throw new Error(`${limit}\nresetAtMs=${now + 10_800_000}`);
    });
    const resources = {
      ...turnResources(createSession),
      resolveRoutes: () => resolveLocalTidyRoutes(
        { current: acp, available: [{ route: acp }, { route: sonnet }, { route: opus }, { route: codex }] },
        null,
        async () => false,
      ),
    };
    const bot = await makeBot('bot-main', 'Mimi');
    let clock = now;
    const coordinator = createGlobalMemoryTidyCoordinator({
      readOwnerRoot: () => root,
      assertCurrent() {},
      listLocalTeammates: async () => [bot],
      countHumanMessages: async () => TIDY_MIN_HUMAN_MESSAGES + 1,
      executeTidyPrompt: input => executeGlobalTidyPrompt(resources, input),
      globalSkillsDir,
      now: () => clock,
    });

    const expectedSummary = `${limit}\nresetAtMs=${earlierReset}\notherAccountSignedOut=true\nproviderId=anthropic\nmodel=claude-opus-4-6`;
    const runResult = await coordinator.run({ manual: true });
    expect(runResult).toEqual({ outcome: 'error', summary: expectedSummary, touchedBots: [] });
    expect(attempted).toEqual(['anthropic/claude-sonnet-4-6', 'anthropic/claude-opus-4-6', 'openai/gpt-5.4']);

    const parsed = parseAgentErrorCode(runResult.summary);
    expect(parsed?.code).toBe('SUBSCRIPTION_POOL_MODEL_LIMITED');
    expect(parseSubscriptionResetAtMs(parsed?.fallback, now)).toBe(earlierReset);
    const localized = localizeSubscriptionAccountError(
      runResult.summary,
      (key, options) => options?.resetAt ? `${key}:${options.resetAt}` : key,
      'en-US',
    );
    expect(localized).toContain('chat.subscriptionAccountError.poolModelLimited');
    expect(localized).toContain('chat.subscriptionAccountError.poolRetryUntil:');
    expect(localized).toContain('chat.subscriptionAccountError.poolOtherSignedOut');

    const persisted = await readGlobalMemoryTidyState(root);
    expect(persisted).toMatchObject({ lastOutcome: 'error', lastErrorAt: now, lastSummary: expectedSummary, lastRunAt: 0 });
    clock += TIDY_ERROR_RETRY_BACKOFF_MS - 1;
    expect((await coordinator.run()).summary).toBe('error-backoff');
    expect(createSession).toHaveBeenCalledTimes(3);
  });

  it('stops fallback immediately when the request retires or a later candidate throws an unrelated error', async () => {
    const routes = [
      { agentKind: 'claude-code' as const, providerId: 'anthropic', model: 'claude-sonnet-4-6' },
      { agentKind: 'codex' as const, providerId: 'openai', model: 'gpt-5.4' },
    ];
    let current = true;
    const retiredCreate = vi.fn(async () => {
      current = false;
      throw new Error(limit);
    });
    await expect(executeGlobalTidyPrompt({
      ...turnResources(retiredCreate),
      resolveRoutes: async () => routes,
      assertCurrent() { if (!current) throw new Error('retired request'); },
    }, turnInput)).rejects.toThrow('retired request');
    expect(retiredCreate).toHaveBeenCalledOnce();

    const unrelated = new Error('provider binary missing');
    const mixedCreate = vi.fn(async (opts: Parameters<Maker['createSession']>[0]) => {
      if (opts.providerId === 'anthropic') throw new Error(limit);
      throw unrelated;
    });
    await expect(executeGlobalTidyPrompt({
      ...turnResources(mixedCreate),
      resolveRoutes: async () => routes,
    }, turnInput)).rejects.toBe(unrelated);
    expect(mixedCreate).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['both pool-limited', async (opts: Parameters<Maker['createSession']>[0], now: number) => {
      throw new Error(`${limit}\nresetAtMs=${now + (opts.providerId === 'anthropic' ? 3_600_000 : 7_200_000)}`);
    }],
    ['demoted route fails for another reason', async (opts: Parameters<Maker['createSession']>[0], now: number) => {
      if (opts.providerId === 'anthropic') throw new Error('unrelated startup failure');
      throw new Error(`${limit}\nresetAtMs=${now + 7_200_000}`);
    }],
  ] as const)('still tries a pre-known exhausted route last when the healthy-looking one is limited (%s)', async (name, fail) => {
    const claude = { harness: 'claude' as const, providerId: 'anthropic', model: 'claude-sonnet-4-6', effort: 'medium', fastMode: false };
    const codex = { harness: 'codex' as const, providerId: 'openai', model: 'gpt-5.4', effort: 'high', fastMode: false };
    const inspected = { current: claude, available: [{ route: claude }, { route: codex }] };
    const now = Date.now();
    const attempted: string[] = [];
    const createSession = vi.fn(async (opts: Parameters<Maker['createSession']>[0]) => {
      attempted.push(`${opts.providerId}:${opts.model}`);
      return fail(opts, now);
    });
    const resources = {
      ...turnResources(createSession),
      resolveRoutes: () => resolveLocalTidyRoutes(inspected, null, async (providerId) => providerId === 'openai'),
    };

    const run = executeGlobalTidyPrompt(resources, turnInput);
    if (name === 'both pool-limited') {
      const result = await run;
      expect(result.ok).toBe(false);
      expect(result.output).toContain(`resetAtMs=${now + 3_600_000}`);
      expect(result.output).toContain('providerId=anthropic');
    } else {
      await expect(run).rejects.toThrow('unrelated startup failure');
    }
    expect(attempted).toEqual(['openai:gpt-5.4', 'anthropic:claude-sonnet-4-6']);
    expect(resources.hide).not.toHaveBeenCalled();
  });

  const unavailable = 'No subscription account is available';
  const tidyRoutes = [
    { agentKind: 'claude-code' as const, providerId: 'anthropic', model: 'claude-sonnet-4-6' },
    { agentKind: 'codex' as const, providerId: 'openai', model: 'gpt-5.4' },
  ];

  it.each([unavailable, '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Account paused'])(
    'preserves the pool limit and retry backoff if fallback has no usable account (%s)',
    async message => {
      const now = Date.now();
      const rawLimit = `${limit}\nresetAtMs=${now + 3_600_000}`;
      const createSession = vi.fn(async (opts: Parameters<Maker['createSession']>[0]) => {
        throw new Error(opts.providerId === 'anthropic' ? rawLimit : message);
      });
      const resources = { ...turnResources(createSession), resolveRoutes: async () => tidyRoutes };
      const bot = await makeBot('bot-main', 'Mimi');
      let clock = now;
      const coordinator = createGlobalMemoryTidyCoordinator({
        readOwnerRoot: () => root,
        assertCurrent() {},
        listLocalTeammates: async () => [bot],
        countHumanMessages: async () => TIDY_MIN_HUMAN_MESSAGES + 1,
        executeTidyPrompt: input => executeGlobalTidyPrompt(resources, input),
        globalSkillsDir,
        now: () => clock,
      });
      const summary = `${rawLimit}\nproviderId=anthropic\nmodel=claude-sonnet-4-6`;
      expect(await coordinator.run({ manual: true })).toEqual({ outcome: 'error', summary, touchedBots: [] });
      expect(await readGlobalMemoryTidyState(root)).toMatchObject({ lastErrorAt: now, lastSummary: summary });
      clock += TIDY_ERROR_RETRY_BACKOFF_MS - 1;
      expect((await coordinator.run()).summary).toBe('error-backoff');
      expect(createSession).toHaveBeenCalledTimes(2);
    },
  );

  it('preserves a first unavailable account error and checks the owner after an unavailable fallback', async () => {
    const first = new Error(unavailable);
    await expect(executeGlobalTidyPrompt({
      ...turnResources(async () => { throw first; }),
      resolveRoutes: async () => tidyRoutes,
    }, turnInput)).rejects.toBe(first);
    let current = true;
    await expect(executeGlobalTidyPrompt({
      ...turnResources(async opts => {
        if (opts.providerId === 'anthropic') throw new Error(limit);
        current = false;
        throw first;
      }),
      resolveRoutes: async () => tidyRoutes,
      assertCurrent() { if (!current) throw new Error('owner changed'); },
    }, turnInput)).rejects.toThrow('owner changed');
  });

  it('can start a third route after a pool limit and a paused fallback', async () => {
    const createSession = vi.fn(async (opts: Parameters<Maker['createSession']>[0]) => {
      if (opts.model === 'gpt-5.4') throw new Error(unavailable);
      if (opts.model === 'claude-sonnet-4-6') throw new Error(limit);
      return createCompletedSession('final');
    });
    const resources = {
      ...turnResources(createSession),
      resolveRoutes: async () => [...tidyRoutes, { ...tidyRoutes[0]!, model: 'claude-opus-4-6' }],
    };
    expect(await executeGlobalTidyPrompt(resources, turnInput)).toMatchObject({ ok: true, sessionId: 'final' });
    expect(createSession).toHaveBeenCalledTimes(3);
    expect(resources.hide).toHaveBeenCalledOnce();
  });

  it('orders and deduplicates local built-in tidy candidates while keeping ACP/remote out and preserving preference order', async () => {
    const claude = { harness: 'claude' as const, providerId: 'anthropic', model: 'claude-sonnet-4-6', effort: 'medium', fastMode: false };
    const codex = { harness: 'codex' as const, providerId: 'openai', model: 'gpt-5.4', effort: 'high', fastMode: false };
    const pi = { harness: 'pi' as const, providerId: 'deepseek', model: 'deepseek-chat', effort: '', fastMode: false };
    const acp = { harness: 'acp' as const, providerId: 'acp-plugin:agy:agy', model: 'gemini-3-pro', effort: 'high', fastMode: false };
    const remoteCodex = { ...codex, agentDeviceId: 'remote-pc' };

    const ordered = selectLocalTidyRoutes(
      { current: acp, available: [{ route: acp }, { route: remoteCodex }, { route: claude }, { route: codex }, { route: codex }, { route: pi }] },
      codex,
    );
    expect(ordered).toEqual([
      { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4' },
      { agentKind: 'claude-code', providerId: 'anthropic', model: 'claude-sonnet-4-6' },
      { agentKind: 'pi', providerId: 'deepseek', model: 'deepseek-chat' },
    ]);

    const prioritized = await prioritizeLocalTidyRoutes(ordered, async (providerId) => {
      if (providerId === 'openai') return false;
      if (providerId === 'anthropic') throw new Error('transient probe failure');
      return null;
    });
    expect(prioritized).toEqual([
      { agentKind: 'claude-code', providerId: 'anthropic', model: 'claude-sonnet-4-6' },
      { agentKind: 'pi', providerId: 'deepseek', model: 'deepseek-chat' },
      { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4' },
    ]);
  });

  it('prefers the saved available local built-in fallback over the first catalog entry when ACP or a remote route is active', () => {
    const claude = { harness: 'claude' as const, providerId: 'anthropic', model: 'claude-sonnet-4-6', effort: 'medium', fastMode: false };
    const codex = { harness: 'codex' as const, providerId: 'openai', model: 'gpt-5.4', effort: 'high', fastMode: false };
    const acp = { harness: 'acp' as const, providerId: 'acp-plugin:agy:agy', model: 'gemini-3-pro', effort: 'high', fastMode: false };
    const inspected = { current: acp, available: [{ route: claude }, { route: codex }, { route: acp }] };

    expect(selectLocalTidyRoute(inspected, codex)).toEqual({
      agentKind: 'codex',
      model: 'gpt-5.4',
      providerId: 'openai',
    });
    expect(selectLocalTidyRoute({ ...inspected, current: { ...claude, agentDeviceId: 'remote-pc' } }, codex)).toEqual({
      agentKind: 'codex',
      model: 'gpt-5.4',
      providerId: 'openai',
    });
    expect(selectLocalTidyRoute({ current: acp, available: [{ route: claude }, { route: acp }] }, codex)).toEqual({
      agentKind: 'claude-code',
      model: 'claude-sonnet-4-6',
      providerId: 'anthropic',
    });
  });
});
