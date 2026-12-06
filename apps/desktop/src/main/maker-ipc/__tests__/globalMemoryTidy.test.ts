/*
 * 测试价值
 * - 生产入口与可观察结果：evaluateGlobalMemoryTidyPlan / buildGlobalMemoryTidyPrompt /
 *   createGlobalMemoryTidyCoordinator（全局记忆与技能定期/手动整理主入口），核对频率节制、
 *   记忆开关严格遵守、无积压零调用、每次最多 4 伙伴上限、全局技能/跨伙伴摘要注入、自动归档、
 *   Git 快照与失败不推进水位。
 * - 规则依据：伙伴记忆 v3 设计——以单一宿主管控的低频（默认 weekly、可调 biweekly/monthly/off）
 *   整理取代每伙伴每日定时任务；关闭记忆开关的伙伴绝不扫描或修改；无积压不调模型；出错不吞积压。
 * - 现有覆盖缺口：新增的全局整理编排器，无既有覆盖。
 * - 最小失败输入：包含 memoryEnabled=false、0 积压、超 30 条人类消息、MEMORY.md 超过 2KB、
 *   5 个有积压伙伴（验证 4 上限）、cadence=off、成功/NO_CHANGES/失败三类执行回报。
 * - tier：unit（临时目录真实文件 I/O，LLM 执行器与消息计数经显式依赖注入，无真实等待，耗时 < 200ms）。
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  backupMakerMemoryScopes,
  buildGlobalMemoryTidyPrompt,
  createGlobalMemoryTidyCoordinator,
  DEFAULT_MEMORY_TIDY_CADENCE,
  defaultTidyState,
  evaluateGlobalMemoryTidyPlan,
  GLOBAL_MEMORY_TIDY_STATE_FILE,
  inspectMakerMemoryScopesForTidy,
  MAKER_MEMORY_BACKUPS_DIR,
  MAX_MAKER_MEMORY_BACKUPS,
  readGlobalMemoryTidyState,
  resolveEffectiveCadence,
  selectLocalTidyRoute,
  TIDY_CORE_INDEX_SOFT_BYTES,
  TIDY_ERROR_RETRY_BACKOFF_MS,
  TIDY_MAKER_INDEX_SOFT_BYTES,
  TIDY_MAKER_SHARD_SOFT_BYTES,
  TIDY_MAX_BOTS_PER_RUN,
  TIDY_MIN_HUMAN_MESSAGES,
  type TidyTeammateInput,
} from '../globalMemoryTidy.js';
import { memoryScopeDirName, USER_MEMORY_SCOPE_KEY } from '@cindy/maker-core';
import { teammateProjectMemoryDir } from '../botProjectMemory.js';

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

    // Add a global skill to verify cross-skill reference injection.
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

    // 1. Only disabled + idle => no backlog, zero scan of disabled buddy.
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

    // 2. Five active buddies => capped to TIDY_MAX_BOTS_PER_RUN (4), bot-1 ranked #1 (messages + oversized MEMORY.md).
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

    // Default cadence is weekly and is NOT persisted as an override on disk until customized.
    const initialStatus = await coordinator.getStatus();
    expect(initialStatus.cadence).toBe(DEFAULT_MEMORY_TIDY_CADENCE);
    expect(initialStatus.isCustomCadence).toBe(false);

    // 1. First automatic run executes, archives session, snapshots teammate, advances watermark.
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

    // 2. One day later => weekly cadence not due yet => zero LLM calls.
    clock += DAY_MS;
    const tooSoon = await coordinator.run({ manual: false });
    expect(tooSoon.outcome).toBe('skipped');
    expect(tooSoon.summary).toBe('cadence-not-due');
    expect(executeTidyPrompt).toHaveBeenCalledOnce();

    // 3. Switch cadence to off => persisted as override; even after 30 days, automatic run skips, manual still works.
    const offStatus = await coordinator.setCadence('off');
    expect(offStatus.isCustomCadence).toBe(true);
    clock += 30 * DAY_MS;
    expect((await coordinator.run({ manual: false })).summary).toBe('cadence-off');

    // 4. Manual run returning NO_CHANGES => skips snapshot, marks idle.
    executeTidyPrompt.mockResolvedValueOnce({ ok: true, output: 'NO_CHANGES', sessionId: 'tidy-sess-2' });
    const quiet = await coordinator.run({ manual: true });
    expect(quiet.outcome).toBe('idle');
    expect(snapshotTeammate).toHaveBeenCalledOnce();
    expect(archiveSession).toHaveBeenCalledWith('tidy-sess-2');

    // 5. Resetting cadence (null) removes override and restores default; failed run uses 6h backoff without shifting lastRunAt.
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

    // Within 6h error backoff => skipped with error-backoff.
    clock += 60 * 60 * 1000;
    const inBackoff = await coordinator.run({ manual: false });
    expect(inBackoff.outcome).toBe('skipped');
    expect(inBackoff.summary).toBe('error-backoff');

    // After 6h error backoff => automatic retry runs without waiting 7 days, and clears lastErrorAt on success.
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

    // First skipped run establishes a stable baselineAt that does NOT slide forward 20 days later.
    expect((await coordinator.run({ manual: false })).outcome).toBe('skipped');
    const firstSince = seenSince[0]!;
    clock += 20 * DAY_MS;

    // Start second run and flip cadence to 'off' while LLM execution is in flight.
    const runStartClock = clock;
    const inFlight = coordinator.run({ manual: false });
    await runEntered;
    expect(seenSince[1]).toBe(firstSince);
    await coordinator.setCadence('off');
    releaseRun();
    const res = await inFlight;
    expect(res.outcome).toBe('updated');

    const finalState = await readGlobalMemoryTidyState(root);
    // Cadence change made during run() MUST NOT be overwritten back to default.
    expect(finalState.cadenceOverride).toBe('off');
    expect(resolveEffectiveCadence(finalState)).toBe('off');
    // Because hasConcurrentActivity returned true, filesSince stays at runStartClock (not runStartClock + 60_000).
    expect(finalState.bots['bot-race']!.filesSince).toBe(runStartClock);

    // Legacy state files: default `cadence: 'weekly'` is not frozen as override, while non-default `cadence: 'monthly'` migrates.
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

  // 依据：PR #14634 评审回归（已配置 ACP 时后台记忆整理不能把内容发给目录首项的另一家供应商）。
  // 覆盖缺口：此前仅按 available[0] 回退，未优先匹配草稿中已保存且仍可用的本机内置路由。
  // 最小失败输入（unit）：current 为 ACP（或远端路由），目录首项为 Claude、第二项为 Codex，已存本机回退为 Codex。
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
    // Remote built-in default also honors the saved local Codex fallback rather than jumping to Claude.
    expect(selectLocalTidyRoute({ ...inspected, current: { ...claude, agentDeviceId: 'remote-pc' } }, codex)).toEqual({
      agentKind: 'codex',
      model: 'gpt-5.4',
      providerId: 'openai',
    });
    // When the saved local fallback is no longer available in the catalog, fall back to the first available local built-in entry.
    expect(selectLocalTidyRoute({ current: acp, available: [{ route: claude }, { route: acp }] }, codex)).toEqual({
      agentKind: 'claude-code',
      model: 'claude-sonnet-4-6',
      providerId: 'anthropic',
    });
  });

  it('triggers AutoDream tidy for oversized Cindy Maker Memory even with zero teammates, creates bounded backups, and skips when idle or disabled', async () => {
    const userDir = path.join(root, 'user-memory');
    const projectScopeKey = '/repo/app';
    const projectDir = path.join(root, 'maker-memory', memoryScopeDirName(projectScopeKey));
    await fs.mkdir(userDir, { recursive: true });
    await fs.mkdir(projectDir, { recursive: true });
    await fs.writeFile(path.join(userDir, 'MEMORY.md'), `# Memory Index\n${'a'.repeat(TIDY_MAKER_INDEX_SOFT_BYTES + 128)}\n`);
    await fs.writeFile(
      path.join(userDir, 'user_prefs.md'),
      `---\ntitle: Prefs\ndescription: pref\ntype: user\nupdatedAt: 2026-12-01T00:00:00.000Z\n---\n${'x'.repeat(TIDY_MAKER_SHARD_SOFT_BYTES + 200)}\n`,
    );
    await fs.writeFile(path.join(projectDir, 'MEMORY.md'), '# Memory Index\n- [project_note.md] Note — brief\n');
    await fs.writeFile(
      path.join(projectDir, 'project_note.md'),
      '---\ntitle: Note\ndescription: brief\ntype: project\nupdatedAt: 2026-12-01T00:00:00.000Z\n---\nshort body\n',
    );

    const inspected = await inspectMakerMemoryScopesForTidy(root, async () => [
      { scopeKey: USER_MEMORY_SCOPE_KEY, kind: 'user', count: 1 },
      { scopeKey: projectScopeKey, kind: 'project', count: 1 },
    ]);
    expect(inspected).toHaveLength(2);
    expect(inspected[0]!.oversizedShards).toEqual(['user_prefs.md']);

    // Disabled Maker Memory => never triggers when no teammates exist.
    const disabledPlan = await evaluateGlobalMemoryTidyPlan({
      teammates: [],
      state: defaultTidyState(),
      now: Date.now(),
      makerMemoryEnabled: false,
      makerMemoryScopes: inspected,
      countHumanMessages: async () => 0,
    });
    expect(disabledPlan.shouldRun).toBe(false);
    expect(disabledPlan.reason).toBe('no-teammates');

    // Recently tidied small project scope alone => zero backlog, zero LLM call.
    const now = Date.now();
    const idleState = { ...defaultTidyState(), makerMemoryScopes: { [projectScopeKey]: now - DAY_MS } };
    const idlePlan = await evaluateGlobalMemoryTidyPlan({
      teammates: [],
      state: idleState,
      now,
      makerMemoryEnabled: true,
      makerMemoryScopes: [inspected[1]!],
      countHumanMessages: async () => 0,
    });
    expect(idlePlan.shouldRun).toBe(false);
    expect(idlePlan.reason).toBe('no-backlog');

    // Coordinator run with oversized user-memory: creates pre-tidy backup, enables Maker Memory in prompt & session, advances watermark.
    let clock = 1_950_000_000_000;
    const executeTidyPrompt = vi.fn(async (_input: { prompt: string; enableMakerMemory?: boolean }) => ({
      ok: true,
      output: 'Trimmed user_prefs.md under 2 KB.',
      sessionId: 'tidy-maker-1',
    }));
    const coordinator = createGlobalMemoryTidyCoordinator({
      readOwnerRoot: () => root,
      assertCurrent: () => {},
      listLocalTeammates: async () => [],
      listMakerMemoryScopes: async () => ({ enabled: true, scopes: inspected }),
      countHumanMessages: async () => 0,
      executeTidyPrompt,
      now: () => clock,
    });
    const res = await coordinator.run({ manual: false });
    expect(res.outcome).toBe('updated');
    expect(executeTidyPrompt).toHaveBeenCalledOnce();
    const callArg = executeTidyPrompt.mock.calls[0]![0];
    expect(callArg.enableMakerMemory).toBe(true);
    expect(callArg.prompt).toContain('AutoDream Offline Tidy');
    expect(callArg.prompt).toContain('user_prefs.md');
    expect(callArg.prompt).toContain('NEVER widen a repo-specific');

    const backupDirs = await fs.readdir(path.join(root, MAKER_MEMORY_BACKUPS_DIR));
    expect(backupDirs).toHaveLength(1);
    const backedUpShard = await fs.readFile(path.join(root, MAKER_MEMORY_BACKUPS_DIR, backupDirs[0]!, 'user-memory', 'user_prefs.md'), 'utf8');
    expect(backedUpShard).toContain('title: Prefs');

    const persistedState = await readGlobalMemoryTidyState(root);
    expect(persistedState.makerMemoryScopes?.[USER_MEMORY_SCOPE_KEY]).toBe(clock);

    // Backup retention caps at MAX_MAKER_MEMORY_BACKUPS (5).
    const plan = await evaluateGlobalMemoryTidyPlan({
      teammates: [],
      state: defaultTidyState(),
      now: clock,
      makerMemoryEnabled: true,
      makerMemoryScopes: inspected,
      countHumanMessages: async () => 0,
    });
    for (let i = 1; i <= MAX_MAKER_MEMORY_BACKUPS + 2; i += 1) {
      await backupMakerMemoryScopes(root, plan.makerMemoryCandidates, clock + i * 1000);
    }
    expect(await fs.readdir(path.join(root, MAKER_MEMORY_BACKUPS_DIR))).toHaveLength(MAX_MAKER_MEMORY_BACKUPS);
  });
});
