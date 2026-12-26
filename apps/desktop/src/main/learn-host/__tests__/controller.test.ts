import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import type { LearnRunPublic } from '../../../shared/learnTypes';
import {
  LearnController,
  LearnError,
  type LearnControllerDeps,
  type LearnRunStoreLike,
  type LearnSessionLike,
  type LearnSessionSendResult,
} from '../controller';
import { LearnController as LearnControllerCore, type LearnTurnDriver } from '../controllerCore';
import type { ScanStagingResult } from '../staging';
import { computeProposalFingerprint } from '../stagingValidation.pure';
import { acquireSharedSkillMutationLease } from '../../skillhub/sharedMutationLease';
import { tryAcquireSkillInstallLock } from '../../skillhub/installLock';
vi.mock('../../skillhub/sharedMutationLease', () => ({
  acquireSharedSkillMutationLease: vi.fn(async () => Object.assign(async () => {}, {
    run: <T>(operation: () => Promise<T>) => operation(),
  })),
}));

vi.mock('../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

class FakeStore implements LearnRunStoreLike {
  runs = new Map<string, LearnRunPublic>();
  async load(): Promise<void> {}
  list(): LearnRunPublic[] {
    return [...this.runs.values()].sort((a, b) => b.createdAt - a.createdAt);
  }
  get(runId: string): LearnRunPublic | undefined {
    return this.runs.get(runId);
  }
  async put(run: LearnRunPublic): Promise<void> {
    this.runs.set(run.runId, run);
  }
}

class FakeSession implements LearnSessionLike {
  id = 'fake-session-1';
  statusListener?: (status: string) => void;
  onStatusChange(listener: (status: string) => void): () => void {
    this.statusListener = listener;
    return () => { this.statusListener = undefined; };
  }
  listeners: Array<(ev: { type: string; data?: unknown }) => void> = [];
  sent: string[] = [];
  aborted = false;
  sendResult: LearnSessionSendResult = { accepted: true };
  callOnAcceptedBeforeRejected = false;
  async send(
    message: { type: 'user'; content: string },
    opts?: { onAccepted?: () => Promise<void> | void },
  ): Promise<LearnSessionSendResult> {
    this.sent.push(message.content);
    if (this.sendResult.accepted || this.callOnAcceptedBeforeRejected) {
      await opts?.onAccepted?.();
    }
    return this.sendResult;
  }
  onEvent(listener: (ev: { type: string; data?: unknown; turnContinuationId?: number }) => void): () => void {
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== listener);
    };
  }
  async abort(): Promise<void> {
    this.aborted = true;
  }
  emit(ev: { type: string; data?: unknown; turnContinuationId?: number }): void {
    for (const l of [...this.listeners]) l(ev);
  }
}

const SKILL_MD = '---\nname: my-skill\ndescription: A test skill.\nversion: "0.1.0"\n---\n\n# T\n\nBody.\n';

interface Harness {
  controller: LearnController;
  store: FakeStore;
  session: FakeSession;
  cleanupCalls: string[];
  applyCalls: unknown[];
  freezeCalls: Array<{ runId: string; dirName: string }>;
  unfreezeCalls: string[];
  setScan: (result: ScanStagingResult) => void;
  setBeforeScan: (hook: (() => Promise<void>) | null) => void;
  waitForStatus: (runId: string, status: LearnRunPublic['status']) => Promise<LearnRunPublic>;
}

type HarnessOverrides = Omit<Partial<LearnControllerDeps>, 'staging'> & {
  staging?: Partial<LearnControllerDeps['staging']>;
};

function makeHarness(overrides: HarnessOverrides = {}, revisionSettled?: LearnTurnDriver['revisionSettled']): Harness {
  const store = new FakeStore();
  const session = new FakeSession();
  const cleanupCalls: string[] = [];
  const applyCalls: unknown[] = [];
  const freezeCalls: Array<{ runId: string; dirName: string }> = [];
  const unfreezeCalls: string[] = [];
  let scanResult: ScanStagingResult = { candidates: [] };
  let beforeScan: (() => Promise<void>) | null = null;
  const stagingRoot = path.join('/', 'fake-staging');
  const { staging: stagingOverrides, ...depOverrides } = overrides;

  const deps: LearnControllerDeps = {
    createSession: async () => session,
    isTerminalErrorEvent: (ev) => ev.type === 'error',
    getAppLocale: () => 'zh-CN',
    getCurrentDataOwnerId: () => 'u1',
    collectProfile: async () => ({ block: '--- Chris (user) ---\nprefers concise answers', used: true }),
    getSessionWorkdir: async () => null,
    getConversationBlock: async () => 'User: run pnpm test first\n\nAssistant: done, 53 passed',
    getInstalledSkillsIndex: async () => '- xdmaker-dev: XDMaker 开发规则 [/skills/xdmaker-dev]',
    search: async () => ({
      hits: [
        {
          messageId: 'm1',
          sessionId: 's1',
          role: 'user',
          createdAt: 1750000000000,
          snippet: null,
          score: 1,
          ftsRank: 1,
          vectorRank: null,
          vectorDistance: null,
          context: [
            {
              id: 'm1',
              sessionId: 's1',
              role: 'user',
              content: 'this is how I usually deploy',
              toolUseId: null,
              agentMeta: null,
              createdAt: 1750000000000,
              rewindAt: null,
              isHit: true,
            },
          ],
        },
      ],
      sessions: {},
      nextCursor: null,
      vectorUsed: false,
    } as never),
    store,
    broadcast: vi.fn(),
    staging: {
      create: async (runId) => path.join(stagingRoot, runId),
      scan: async () => {
        const captured = scanResult;
        await beforeScan?.();
        return captured;
      },
      cleanup: async (runId) => {
        cleanupCalls.push(runId);
      },
      renameProposalDir: async (absPath, newName) => path.join(path.dirname(absPath), newName),
      freezeProposal: async (runId, dirName) => {
        freezeCalls.push({ runId, dirName });
        return path.join(stagingRoot, `${runId}.apply`, dirName);
      },
      collectProposal: async () => {
        const c = scanResult.candidates[0];
        return c ? { files: c.files, violations: c.violations } : { files: [], violations: [] };
      },
      unfreezeProposal: async (frozenAbsPath) => {
        unfreezeCalls.push(frozenAbsPath);
      },
      dirForRun: (runId) => path.join(stagingRoot, runId),
      writeReferenceFiles: async (runId, slug) => path.join(stagingRoot, runId, '_reference', slug),
      ...stagingOverrides,
    },
    applyProposal: async (params) => {
      applyCalls.push(params);
      return { name: params.skillName, absolutePath: `/skills/${params.skillName}` };
    },
    computeDiff: async () => [],
    computeTargetFingerprint: async (dir) => `hash:${dir}`,
    resolveInstalledSkillDir: (name) => path.join('/', 'installed', name),
    dirExists: async (dir) => dir.startsWith(stagingRoot),
    readFileText: async () => null,
    persistUserMessage: vi.fn(async () => {}),
    backfillSessionMeta: vi.fn(async () => {}),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    ...depOverrides,
  };

  const controller = revisionSettled
    ? new LearnControllerCore(deps, {
        tryAcquire: () => () => {},
        getOwner: () => null,
        acquireShared: async () => acquireSharedSkillMutationLease(['my-skill']),
      }, {
        start: vi.fn(),
        revisionActive: () => true,
        revisionSettled,
        discardRevision: vi.fn(),
        retireRevision: vi.fn(),
      })
    : new LearnController(deps);
  return {
    controller,
    store,
    session,
    cleanupCalls,
    applyCalls,
    freezeCalls,
    unfreezeCalls,
    setScan: (r) => {
      scanResult = r;
    },
    setBeforeScan: (hook) => {
      beforeScan = hook;
    },
    waitForStatus: async (runId, status) => {
      await vi.waitFor(() => {
        expect(store.get(runId)?.status).toBe(status);
      }, { interval: 1 });
      return store.get(runId)!;
    },
  };
}

const goodScan = (dirName = 'my-skill'): ScanStagingResult => ({
  candidates: [
    {
      dirName,
      absPath: path.join('/', 'fake-staging', 'x', dirName),
      files: [{ relPath: 'SKILL.md', size: SKILL_MD.length, text: SKILL_MD }],
      violations: [],
    },
  ],
});

describe('LearnController 状态机', () => {
  it('freetext 全流程:collecting → distilling → awaiting-review', async () => {
    const h = makeHarness();
    h.setScan(goodScan());
    const { runId } = await h.controller.startLearn({ input: 'learn my deploy flow', sourceKind: 'freetext' });

    await h.waitForStatus(runId, 'distilling');
    expect(h.store.get(runId)!.usedSessionEvidence).toBe(true);
    expect(h.session.sent[0]).toContain('LOCAL USAGE EVIDENCE');
    expect(h.session.sent[0]).toContain('USER PROFILE');
    expect(h.session.sent[0]).toContain('prefers concise answers');
    expect(h.session.sent[0]).toContain('INSTALLED SKILLS INDEX');
    expect(h.session.sent[0]).toContain('learn my deploy flow');
    expect(h.session.sent[0]).not.toContain('THE CURRENT CONVERSATION');

    h.session.emit({ type: 'text', data: { text: 'created my-skill', isFinal: true } });
    h.session.emit({ type: 'done', turnContinuationId: 1 });
    expect(h.store.get(runId)!.status).toBe('distilling');
    h.session.emit({ type: 'done' });

    const run = await h.waitForStatus(runId, 'awaiting-review');
    expect(run.skillName).toBe('my-skill');
    expect(run.proposalFiles).toEqual(['SKILL.md']);
    expect(run.assistantText).toBe('created my-skill');
  });

  it('distillation 直发路径注入 pending handoff,但落库仍保留干净 /learn 文案', async () => {
    const peekPendingHandoff = vi.fn(async () => 'HANDOFF');
    const consumePendingHandoff = vi.fn();
    const persistUserMessage = vi.fn(async () => {});
    const h = makeHarness({ peekPendingHandoff, consumePendingHandoff, persistUserMessage });
    h.setScan(goodScan());
    const { runId } = await h.controller.startLearn({ input: 'learn my deploy flow', sourceKind: 'freetext' });

    await h.waitForStatus(runId, 'distilling');
    expect(h.session.sent[0]?.startsWith('HANDOFF\n\n')).toBe(true);
    expect(h.session.sent[0]).toContain('learn my deploy flow');
    expect(persistUserMessage).toHaveBeenCalledWith('fake-session-1', '/learn learn my deploy flow');
    expect(consumePendingHandoff).toHaveBeenCalledWith('fake-session-1');

    h.session.emit({ type: 'text', data: { text: 'created my-skill', isFinal: true } });
    h.session.emit({ type: 'done' });
    await h.waitForStatus(runId, 'awaiting-review');
  });

  it.each(['cancel', 'dispose'] as const)('does not send Learn after %s during handoff lookup', async (stop) => {
    const lookupStarted = Promise.withResolvers<void>();
    const handoff = Promise.withResolvers<string | null>();
    const persistUserMessage = vi.fn(async () => {});
    const consumePendingHandoff = vi.fn();
    const h = makeHarness({
      peekPendingHandoff: () => {
        lookupStarted.resolve();
        return handoff.promise;
      },
      persistUserMessage,
      consumePendingHandoff,
    });
    const { runId } = await h.controller.startLearn({ input: 'learn a workflow', sourceKind: 'freetext' });

    await lookupStarted.promise;
    if (stop === 'cancel') await h.controller.cancel(runId);
    else await h.controller.dispose();
    handoff.resolve('synthetic handoff');
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(h.session.aborted).toBe(true);
    expect(h.session.sent).toEqual([]);
    expect(persistUserMessage).not.toHaveBeenCalled();
    expect(consumePendingHandoff).not.toHaveBeenCalled();
    expect(h.store.get(runId)?.status).toBe('cancelled');
  });

  it('蒸馏 send 未接受时回滚 git baseline 并失败收口', async () => {
    const order: string[] = [];
    const beforeDispatchUserTurn = vi.fn(async () => undefined);
    beforeDispatchUserTurn.mockImplementation(async () => {
      order.push('baseline');
    });
    const onUndispatchedUserTurn = vi.fn(() => {
      order.push('abort');
    });
    const h = makeHarness({
      persistUserMessage: vi.fn(async () => {
        order.push('persist');
      }),
      beforeDispatchUserTurn,
      onUndispatchedUserTurn,
    });
    h.session.sendResult = { accepted: false, reason: 'cancelled-before-dispatch' };
    h.session.callOnAcceptedBeforeRejected = true;

    const { runId } = await h.controller.startLearn({ input: 'learn my deploy flow', sourceKind: 'freetext' });

    const run = await h.waitForStatus(runId, 'failed');
    expect(run.error).toContain('cancelled-before-dispatch');
    expect(beforeDispatchUserTurn).toHaveBeenCalledWith('fake-session-1', undefined);
    expect(onUndispatchedUserTurn).toHaveBeenCalledWith('fake-session-1');
    expect(h.session.sent).toHaveLength(1);
    expect(order).toEqual(['persist', 'baseline', 'abort']);
  });

  it('蒸馏 send 已接受后终态错误不按 undispatched 回滚 baseline', async () => {
    const beforeDispatchUserTurn = vi.fn(async () => undefined);
    const onUndispatchedUserTurn = vi.fn();
    const h = makeHarness({
      beforeDispatchUserTurn,
      onUndispatchedUserTurn,
    });

    const { runId } = await h.controller.startLearn({ input: 'learn my deploy flow', sourceKind: 'freetext' });
    await h.waitForStatus(runId, 'distilling');
    h.session.emit({ type: 'error', data: { isTerminal: true, message: 'model failed' } });

    const run = await h.waitForStatus(runId, 'failed');
    expect(run.error).toContain('model failed');
    expect(beforeDispatchUserTurn).toHaveBeenCalledWith('fake-session-1', undefined);
    expect(onUndispatchedUserTurn).not.toHaveBeenCalled();
  });

  it('空输入 freetext 拒 INVALID_PARAMS;活跃期间第二个 startLearn 拒 LEARN_BUSY', async () => {
    const h = makeHarness();
    h.setScan(goodScan());
    await expect(h.controller.startLearn({ input: '  ', sourceKind: 'freetext' })).rejects.toMatchObject({
      code: 'INVALID_PARAMS',
    });

    const { runId } = await h.controller.startLearn({ input: 'x', sourceKind: 'freetext' });
    await h.waitForStatus(runId, 'distilling');
    await expect(h.controller.startLearn({ input: 'y', sourceKind: 'freetext' })).rejects.toMatchObject({
      code: 'LEARN_BUSY',
    });
    h.session.emit({ type: 'done' });
    await h.waitForStatus(runId, 'awaiting-review');
  });

  it('startLearn 等待启动 resume+sweep 完成后才创建 run/staging', async () => {
    let releaseStartup: (() => void) | undefined;
    const h = makeHarness({
      waitForStartupSweep: () =>
        new Promise<void>((resolve) => {
          releaseStartup = resolve;
        }),
    });
    const starting = h.controller.startLearn({ input: 'x', sourceKind: 'freetext' });
    await vi.waitFor(() => {
      expect(releaseStartup).toBeDefined();
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(h.store.list()).toHaveLength(0);

    releaseStartup!();
    const { runId } = await starting;
    await h.waitForStatus(runId, 'distilling');
  });

  it('agent 空产出 → failed(带 assistantText)+ staging 清理', async () => {
    const h = makeHarness();
    h.setScan({ candidates: [] });
    const { runId } = await h.controller.startLearn({ input: 'x', sourceKind: 'freetext' });
    await h.waitForStatus(runId, 'distilling');
    h.session.emit({ type: 'text', data: { text: 'what exactly do you want?', isFinal: true } });
    h.session.emit({ type: 'done' });
    const run = await h.waitForStatus(runId, 'failed');
    expect(run.error).toContain('no skill directory');
    expect(run.assistantText).toContain('what exactly');
    expect(h.cleanupCalls).toContain(runId);
  });

  it('校验不过(frontmatter 缺 description)→ failed', async () => {
    const h = makeHarness();
    h.setScan({
      candidates: [
        {
          dirName: 'bad',
          absPath: '/fake-staging/x/bad',
          files: [{ relPath: 'SKILL.md', size: 10, text: '---\nname: bad\n---\n\nBody.\n' }],
          violations: [],
        },
      ],
    });
    const { runId } = await h.controller.startLearn({ input: 'x', sourceKind: 'freetext' });
    await h.waitForStatus(runId, 'distilling');
    h.session.emit({ type: 'done' });
    const run = await h.waitForStatus(runId, 'failed');
    expect(run.error).toContain('frontmatter invalid');
  });

  it('终态错误事件 → failed', async () => {
    const h = makeHarness();
    const { runId } = await h.controller.startLearn({ input: 'x', sourceKind: 'freetext' });
    await h.waitForStatus(runId, 'distilling');
    h.session.emit({ type: 'error', data: { message: 'model exploded' } });
    const run = await h.waitForStatus(runId, 'failed');
    expect(run.error).toContain('model exploded');
  });

  it('工具循环终态错误持久化稳定 reason 与受限详情', async () => {
    const h = makeHarness();
    const { runId } = await h.controller.startLearn({ input: 'x', sourceKind: 'freetext' });
    await h.waitForStatus(runId, 'distilling');
    h.session.emit({
      type: 'error',
      data: {
        message: 'missing_required_field: file_path',
        reason: 'tool_use_loop_detected',
        toolLoop: { kind: 'contract', count: 3 },
      },
    });

    const run = await h.waitForStatus(runId, 'failed');
    expect(run.errorReason).toBe('tool_use_loop_detected');
    expect(run.toolLoop).toEqual({ kind: 'contract', count: 3 });
    expect(run.error).toContain('missing_required_field');
  });

  it('超时 → abort + failed', async () => {
    const h = makeHarness({ turnTimeoutMs: 30 });
    const { runId } = await h.controller.startLearn({ input: 'x', sourceKind: 'freetext' });
    const run = await h.waitForStatus(runId, 'failed');
    expect(run.error).toContain('timed out');
    expect(h.session.aborted).toBe(true);
  });

  it('cancel(distilling)→ cancelled,不被后续 done 覆盖', async () => {
    const h = makeHarness();
    h.setScan(goodScan());
    const { runId } = await h.controller.startLearn({ input: 'x', sourceKind: 'freetext' });
    await h.waitForStatus(runId, 'distilling');
    await h.controller.cancel(runId);
    expect(h.store.get(runId)!.status).toBe('cancelled');
    expect(h.session.aborted).toBe(true);
    h.session.emit({ type: 'done' });
    await new Promise((r) => setTimeout(r, 20));
    expect(h.store.get(runId)!.status).toBe('cancelled');
  });

  it('apply:provenance 按 usedSessionEvidence 落 personal,状态转 applied', async () => {
    const h = makeHarness();
    h.setScan(goodScan());
    const { runId } = await h.controller.startLearn({ input: 'x', sourceKind: 'freetext' });
    await h.waitForStatus(runId, 'distilling');
    h.session.emit({ type: 'done' });
    await h.waitForStatus(runId, 'awaiting-review');

    await h.controller.getProposalDiff(runId);
    const result = await h.controller.apply(runId);
    expect(result.name).toBe('my-skill');
    expect(h.applyCalls[0]).toMatchObject({
      skillName: 'my-skill',
      provenance: {
        method: 'learn',
        sourceKind: 'freetext',
        usedSessionEvidence: true,
        personal: true,
        runId,
      },
    });
    expect(h.store.get(runId)!.status).toBe('applied');
    expect(h.cleanupCalls).toContain(runId);
  });

  it('discard → discarded + 清理;非 awaiting-review 调 apply/discard 拒 LEARN_INVALID_STATE', async () => {
    const h = makeHarness();
    h.setScan(goodScan());
    const { runId } = await h.controller.startLearn({ input: 'x', sourceKind: 'freetext' });
    await h.waitForStatus(runId, 'distilling');
    await expect(h.controller.apply(runId)).rejects.toMatchObject({ code: 'LEARN_INVALID_STATE' });
    h.session.emit({ type: 'done' });
    await h.waitForStatus(runId, 'awaiting-review');
    await h.controller.discard(runId);
    expect(h.store.get(runId)!.status).toBe('discarded');
    await expect(h.controller.discard(runId)).rejects.toMatchObject({ code: 'LEARN_INVALID_STATE' });
  });

  it('目录名 ≠ frontmatter name → 重命名并以 frontmatter 为准', async () => {
    const h = makeHarness();
    h.setScan({
      candidates: [
        {
          dirName: 'wrong-dir',
          absPath: path.join('/', 'fake-staging', 'x', 'wrong-dir'),
          files: [{ relPath: 'SKILL.md', size: SKILL_MD.length, text: SKILL_MD }],
      violations: [],
        },
      ],
    });
    const { runId } = await h.controller.startLearn({ input: 'x', sourceKind: 'freetext' });
    await h.waitForStatus(runId, 'distilling');
    h.session.emit({ type: 'done' });
    const run = await h.waitForStatus(runId, 'awaiting-review');
    expect(run.skillName).toBe('my-skill');
  });

  it('对话即迭代:提案就绪后会话再完成一轮 → 重扫更新提案', async () => {
    const h = makeHarness();
    h.setScan(goodScan());
    const { runId } = await h.controller.startLearn({ input: 'x', sourceKind: 'freetext' });
    await h.waitForStatus(runId, 'distilling');
    h.session.emit({ type: 'done' });
    await h.waitForStatus(runId, 'awaiting-review');
    expect(h.store.get(runId)!.proposalFiles).toEqual(['SKILL.md']);

    h.setScan({
      candidates: [
        {
          dirName: 'my-skill',
          absPath: path.join('/', 'fake-staging', 'x', 'my-skill'),
          files: [
            { relPath: 'SKILL.md', size: SKILL_MD.length, text: SKILL_MD },
            { relPath: 'scripts/run.sh', size: 10, text: 'echo hi' },
          ],
          violations: [],
        },
      ],
    });
    h.session.emit({ type: 'done' });
    await vi.waitFor(() => {
      expect(h.store.get(runId)!.proposalFiles).toEqual(['SKILL.md', 'scripts/run.sh']);
    });
    expect(h.store.get(runId)!.status).toBe('awaiting-review');
    expect(h.cleanupCalls).not.toContain(runId);
  });

  it('对话迭代:claimed SDK done 不会提前清活跃态或扫描未完成提案', async () => {
    const h = makeHarness();
    h.setScan(goodScan());
    const { runId } = await h.controller.startLearn({ input: 'x', sourceKind: 'freetext' });
    await h.waitForStatus(runId, 'distilling');
    h.session.emit({ type: 'done' });
    await h.waitForStatus(runId, 'awaiting-review');

    const internals = h.controller as unknown as { revisionTurnActive: Set<string> };
    let rescanStarts = 0;
    h.setBeforeScan(async () => {
      rescanStarts += 1;
    });
    h.session.emit({ type: 'text', data: { text: 'still revising' } });
    expect(internals.revisionTurnActive.has(runId)).toBe(true);

    h.session.emit({ type: 'done', turnContinuationId: 1 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(rescanStarts).toBe(0);
    expect(internals.revisionTurnActive.has(runId)).toBe(true);

    h.session.emit({ type: 'done' });
    await vi.waitFor(() => expect(rescanStarts).toBe(1));
    expect(internals.revisionTurnActive.has(runId)).toBe(false);
  });

  it('对话迭代:rescan 未结束时收到后续 done 会排队补扫,不丢最新提案', async () => {
    const h = makeHarness();
    h.setScan(goodScan());
    const { runId } = await h.controller.startLearn({ input: 'x', sourceKind: 'freetext' });
    await h.waitForStatus(runId, 'distilling');
    h.session.emit({ type: 'done' });
    await h.waitForStatus(runId, 'awaiting-review');

    let releaseFirstRescan: (() => void) | undefined;
    h.setScan({
      candidates: [
        {
          dirName: 'my-skill',
          absPath: path.join('/', 'fake-staging', 'x', 'my-skill'),
          files: [
            { relPath: 'SKILL.md', size: SKILL_MD.length, text: SKILL_MD },
            { relPath: 'scripts/v1.sh', size: 2, text: 'v1' },
          ],
          violations: [],
        },
      ],
    });
    h.setBeforeScan(
      () =>
        new Promise<void>((resolve) => {
          releaseFirstRescan = () => {
            h.setBeforeScan(null);
            resolve();
          };
        }),
    );
    h.session.emit({ type: 'done' });
    await vi.waitFor(() => {
      expect(releaseFirstRescan).toBeDefined();
    });

    h.setScan({
      candidates: [
        {
          dirName: 'my-skill',
          absPath: path.join('/', 'fake-staging', 'x', 'my-skill'),
          files: [
            { relPath: 'SKILL.md', size: SKILL_MD.length, text: SKILL_MD },
            { relPath: 'scripts/v2.sh', size: 2, text: 'v2' },
          ],
          violations: [],
        },
      ],
    });
    h.session.emit({ type: 'done' });
    releaseFirstRescan!();

    await vi.waitFor(() => {
      expect(h.store.get(runId)!.proposalFiles).toEqual(['SKILL.md', 'scripts/v2.sh']);
    });
  });

  it('对话改坏了提案:重扫失效保留旧版 + error;再改好后 error 清除', async () => {
    const h = makeHarness();
    h.setScan(goodScan());
    const { runId } = await h.controller.startLearn({ input: 'x', sourceKind: 'freetext' });
    await h.waitForStatus(runId, 'distilling');
    h.session.emit({ type: 'done' });
    await h.waitForStatus(runId, 'awaiting-review');

    h.setScan({ candidates: [] });
    h.session.emit({ type: 'done' });
    await vi.waitFor(() => {
      expect(h.store.get(runId)!.error).toContain('previous proposal kept');
    });
    expect(h.store.get(runId)!.skillName).toBe('my-skill');

    h.setScan(goodScan());
    h.session.emit({ type: 'done' });
    await vi.waitFor(() => {
      expect(h.store.get(runId)!.error).toBeUndefined();
    });
  });

  it('discard 后 watcher 解绑:后续 done 不再动 run', async () => {
    const h = makeHarness();
    h.setScan(goodScan());
    const { runId } = await h.controller.startLearn({ input: 'x', sourceKind: 'freetext' });
    await h.waitForStatus(runId, 'distilling');
    h.session.emit({ type: 'done' });
    await h.waitForStatus(runId, 'awaiting-review');
    await h.controller.discard(runId);
    const snapshot = h.store.get(runId)!;
    h.session.emit({ type: 'done' });
    await new Promise((r) => setTimeout(r, 20));
    expect(h.store.get(runId)).toEqual(snapshot);
  });

  it('discard 中止修订会话并等待已启动 rescan 后再清理 staging', async () => {
    const h = makeHarness();
    h.setScan(goodScan());
    const { runId } = await h.controller.startLearn({ input: 'x', sourceKind: 'freetext' });
    await h.waitForStatus(runId, 'distilling');
    h.session.emit({ type: 'done' });
    await h.waitForStatus(runId, 'awaiting-review');

    let releaseRescan: (() => void) | undefined;
    h.setBeforeScan(
      () =>
        new Promise<void>((resolve) => {
          releaseRescan = () => {
            h.setBeforeScan(null);
            resolve();
          };
        }),
    );
    h.session.emit({ type: 'done' });
    await vi.waitFor(() => {
      expect(releaseRescan).toBeDefined();
    });

    const discarding = h.controller.discard(runId);
    await vi.waitFor(() => {
      expect(h.session.aborted).toBe(true);
    });
    expect(h.session.listeners).toHaveLength(0);
    expect(h.cleanupCalls).not.toContain(runId);

    releaseRescan!();
    await discarding;

    expect(h.cleanupCalls).toContain(runId);
    const snapshot = h.store.get(runId)!;
    expect(snapshot.status).toBe('discarded');
    h.session.emit({ type: 'done' });
    await new Promise((r) => setTimeout(r, 20));
    expect(h.store.get(runId)).toEqual(snapshot);
  });

  it('collecting 阶段 cancel:不创建蒸馏会话,过期快照不复活 run(Codex review 竞态)', async () => {
    let releaseSearch: (() => void) | undefined;
    const h = makeHarness({
      search: () =>
        new Promise((resolve) => {
          releaseSearch = () =>
            resolve({ hits: [], sessions: {}, nextCursor: null, vectorUsed: false } as never);
        }),
      collectProfile: async () => ({ block: '', used: false }),
    });
    h.setScan(goodScan());
    const { runId } = await h.controller.startLearn({ input: 'x', sourceKind: 'freetext' });
    await vi.waitFor(() => {
      expect(releaseSearch).toBeDefined();
    });
    await h.controller.cancel(runId);
    expect(h.store.get(runId)!.status).toBe('cancelled');
    releaseSearch!();
    await new Promise((r) => setTimeout(r, 30));
    expect(h.session.sent).toHaveLength(0);
    expect(h.store.get(runId)!.status).toBe('cancelled');
  });

  it('apply 前重扫重校验:staging 被后续对话改坏时拒绝落盘,恢复后可应用', async () => {
    const h = makeHarness();
    h.setScan(goodScan());
    const { runId } = await h.controller.startLearn({ input: 'x', sourceKind: 'freetext' });
    await h.waitForStatus(runId, 'distilling');
    h.session.emit({ type: 'done' });
    await h.waitForStatus(runId, 'awaiting-review');

    h.setScan({ candidates: [] });
    await expect(h.controller.apply(runId)).rejects.toMatchObject({ code: 'LEARN_INVALID_STATE' });
    expect(h.applyCalls).toHaveLength(0);
    expect(h.store.get(runId)!.status).toBe('awaiting-review');

    h.setScan({
      candidates: [
        {
          dirName: 'my-skill',
          absPath: path.join('/', 'fake-staging', 'x', 'my-skill'),
          files: [{ relPath: 'SKILL.md', size: SKILL_MD.length, text: SKILL_MD }],
          violations: ['scripts/evil-link'],
        },
      ],
    });
    await expect(h.controller.apply(runId)).rejects.toMatchObject({ code: 'LEARN_INVALID_STATE' });

    h.setScan(goodScan());
    await h.controller.getProposalDiff(runId);
    const result = await h.controller.apply(runId);
    expect(result.name).toBe('my-skill');
  });

  it('apply 冻结提案(TOCTOU 防线):落盘走冻结副本,失败时放回 staging', async () => {
    const h = makeHarness();
    h.setScan(goodScan());
    const { runId } = await h.controller.startLearn({ input: 'x', sourceKind: 'freetext' });
    await h.waitForStatus(runId, 'distilling');
    h.session.emit({ type: 'done' });
    await h.waitForStatus(runId, 'awaiting-review');

    h.setScan({
      candidates: [
        {
          dirName: 'my-skill',
          absPath: path.join('/', 'fake-staging', 'x', 'my-skill'),
          files: [{ relPath: 'SKILL.md', size: SKILL_MD.length, text: SKILL_MD }],
          violations: ['scripts/evil-link'],
        },
      ],
    });
    await expect(h.controller.apply(runId)).rejects.toMatchObject({ code: 'LEARN_INVALID_STATE' });
    expect(h.freezeCalls).toEqual([{ runId, dirName: 'my-skill' }]);
    expect(h.unfreezeCalls).toHaveLength(1);

    h.setScan(goodScan());
    await h.controller.getProposalDiff(runId);
    await h.controller.apply(runId);
    const lastApply = h.applyCalls.at(-1) as { proposalDir: string };
    expect(lastApply.proposalDir).toBe(path.join('/', 'fake-staging', `${runId}.apply`, 'my-skill'));
    expect(h.unfreezeCalls).toHaveLength(1);
  });

  it('dispose 与 apply 并发:落盘副作用开始前拒绝并放回冻结提案', async () => {
    let releaseCollect: (() => void) | undefined;
    const h = makeHarness({
      staging: {
        collectProposal: (absPath) => {
          const c = goodScan().candidates[0];
          const collected = { files: c.files, violations: c.violations };
          if (!absPath.includes('.apply')) return Promise.resolve(collected);
          return new Promise((resolve) => {
            releaseCollect = () => resolve(collected);
          });
        },
      },
    });
    h.setScan(goodScan());
    const { runId } = await h.controller.startLearn({ input: 'x', sourceKind: 'freetext' });
    await h.waitForStatus(runId, 'distilling');
    h.session.emit({ type: 'done' });
    await h.waitForStatus(runId, 'awaiting-review');

    await h.controller.getProposalDiff(runId);
    const applying = h.controller.apply(runId);
    await vi.waitFor(() => {
      expect(releaseCollect).toBeDefined();
    });
    const disposing = h.controller.dispose();
    await new Promise((resolve) => setTimeout(resolve, 20));
    releaseCollect!();

    await expect(applying).rejects.toMatchObject({ code: 'LEARN_INVALID_STATE' });
    await disposing;
    expect(h.applyCalls).toHaveLength(0);
    expect(h.unfreezeCalls).toHaveLength(1);
    expect(h.store.get(runId)!.status).toBe('awaiting-review');
  });

  it('run 按 data owner 隔离:其它 owner 的 run 不可见、不可 apply', async () => {
    const h = makeHarness({ getCurrentDataOwnerId: () => 'u2' });
    await h.store.put({
      runId: 'r-other',
      status: 'awaiting-review',
      sourceKind: 'freetext',
      dataOwnerId: 'u1',
      input: 'x',
      skillName: 'my-skill',
      usedSessionEvidence: false,
      createdAt: 1,
      updatedAt: 1,
    });
    expect(await h.controller.listRuns()).toEqual([]);
    await expect(h.controller.apply('r-other')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await h.store.put({
      runId: 'r-legacy',
      status: 'failed',
      sourceKind: 'freetext',
      input: 'y',
      usedSessionEvidence: false,
      createdAt: 2,
      updatedAt: 2,
    });
    expect((await h.controller.listRuns()).map((r) => r.runId)).toEqual(['r-legacy']);
  });

  it('本地模式 run 带 local data owner,其它 owner 的在途 run 不触发 LEARN_BUSY', async () => {
    const h = makeHarness({ getCurrentDataOwnerId: () => 'local-v1' });
    await h.store.put({
      runId: 'cloud-in-flight',
      status: 'collecting',
      sourceKind: 'freetext',
      dataOwnerId: 'cloud-a',
      input: 'cloud task',
      usedSessionEvidence: false,
      createdAt: 1,
      updatedAt: 1,
    });

    const { runId } = await h.controller.startLearn({ input: 'local task', sourceKind: 'freetext' });

    expect(h.store.get(runId)?.dataOwnerId).toBe('local-v1');
  });

  it('修订把提案改名到本地已装 skill ⇒ personal(rescan 路径同责)', async () => {
    const h = makeHarness({
      search: async () => ({ hits: [], sessions: {}, nextCursor: null, vectorUsed: false }) as never,
      collectProfile: async () => ({ block: '', used: false }),
      dirExists: async (dir) =>
        dir.startsWith(path.join('/', 'fake-staging')) || dir === path.join('/', 'installed', 'renamed-skill'),
    });
    h.setScan(goodScan());
    const { runId } = await h.controller.startLearn({ input: 'x', sourceKind: 'freetext' });
    await h.waitForStatus(runId, 'distilling');
    h.session.emit({ type: 'done' });
    await h.waitForStatus(runId, 'awaiting-review');
    expect(h.store.get(runId)!.usedSessionEvidence).toBe(false);

    const renamedMd = SKILL_MD.replace('name: my-skill', 'name: renamed-skill');
    h.setScan({
      candidates: [
        {
          dirName: 'renamed-skill',
          absPath: path.join('/', 'fake-staging', 'x', 'renamed-skill'),
          files: [{ relPath: 'SKILL.md', size: renamedMd.length, text: renamedMd }],
          violations: [],
        },
      ],
    });
    h.session.emit({ type: 'done' });
    await vi.waitFor(() => {
      expect(h.store.get(runId)!.skillName).toBe('renamed-skill');
    });
    expect(h.store.get(runId)!.usedSessionEvidence).toBe(true);
  });

  it('getProposalDiff 排除路径语义:提案侧噪声不展示,旧目录侧的删除必须展示', async () => {
    const h = makeHarness({
      dirExists: async (dir) =>
        dir.startsWith(path.join('/', 'fake-staging')) || dir === path.join('/', 'installed', 'my-skill'),
      computeDiff: async () => [
        { path: 'SKILL.md', kind: 'added', isBinary: false, oldContent: '', newContent: 'x' },
        { path: '.claude/settings.json', kind: 'added', isBinary: false, oldContent: '', newContent: '{}' },
        { path: '.env', kind: 'added', isBinary: false, oldContent: '', newContent: 'SECRET=1' },
        { path: 'AGENTS.md', kind: 'removed', isBinary: false, oldContent: 'old agents rules', newContent: '' },
        { path: 'node_modules/x.js', kind: 'modified', isBinary: false, oldContent: 'v1', newContent: 'v2', newSize: 2 },
      ] as never,
      computeExcludedOldSideRemovals: async () => [
        { path: 'CLAUDE.md', kind: 'removed', isBinary: false, oldContent: 'same', newContent: '', oldSize: 4, newSize: 0 },
        { path: '.env', kind: 'removed', isBinary: false, oldContent: 'SECRET=old', newContent: '', oldSize: 10, newSize: 0 },
      ],
    });
    h.setScan(goodScan());
    const { runId } = await h.controller.startLearn({ input: 'x', sourceKind: 'freetext' });
    await h.waitForStatus(runId, 'distilling');
    h.session.emit({ type: 'done' });
    await h.waitForStatus(runId, 'awaiting-review');

    const { changes } = await h.controller.getProposalDiff(runId);
    expect(changes.map((c) => `${c.kind}:${c.path}`)).toEqual([
      'removed:.env',
      'removed:AGENTS.md',
      'removed:CLAUDE.md',
      'removed:node_modules/x.js',
      'added:SKILL.md',
    ]);
    const converted = changes.find((c) => c.path === 'node_modules/x.js')!;
    expect(converted.newContent).toBe('');
  });

  it('dispose 中止活跃蒸馏 turn(登出/切账号不留 bypass 会话空跑)', async () => {
    const h = makeHarness();
    h.setScan(goodScan());
    const { runId } = await h.controller.startLearn({ input: 'x', sourceKind: 'freetext' });
    await h.waitForStatus(runId, 'distilling');
    await h.controller.dispose();
    expect(h.session.aborted).toBe(true);
    expect(h.store.get(runId)!.status).toBe('cancelled');
    expect(h.cleanupCalls).toContain(runId);
  });

  it('dispose 中止 awaiting-review 的修订会话并解绑 watcher', async () => {
    const h = makeHarness();
    h.setScan(goodScan());
    const { runId } = await h.controller.startLearn({ input: 'x', sourceKind: 'freetext' });
    await h.waitForStatus(runId, 'distilling');
    h.session.emit({ type: 'done' });
    await h.waitForStatus(runId, 'awaiting-review');

    h.session.emit({ type: 'text', data: { text: 'rewriting' } });
    await h.controller.dispose();
    expect(h.session.aborted).toBe(true);
    expect(h.session.listeners).toHaveLength(0);
  });

  it('dispose 等待进行中的 revision rescan 收口后再返回', async () => {
    let releaseRescan: (() => void) | undefined;
    let disposed = false;
    const h = makeHarness();
    h.setScan(goodScan());
    const { runId } = await h.controller.startLearn({ input: 'x', sourceKind: 'freetext' });
    await h.waitForStatus(runId, 'distilling');
    h.session.emit({ type: 'done' });
    await h.waitForStatus(runId, 'awaiting-review');

    h.setBeforeScan(
      () =>
        new Promise<void>((resolve) => {
          releaseRescan = resolve;
        }),
    );
    h.session.emit({ type: 'done' });
    await vi.waitFor(() => {
      expect(releaseRescan).toBeDefined();
    });

    const disposing = h.controller.dispose().then(() => {
      disposed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(disposed).toBe(false);
    h.setBeforeScan(null);
    releaseRescan!();
    await disposing;
    expect(disposed).toBe(true);
  });

  it('审查动作互斥:apply 进行中 discard 拒 LEARN_BUSY(不产生"已放弃却已安装")', async () => {
    let releaseApply: (() => void) | undefined;
    const h = makeHarness({
      applyProposal: (params) =>
        new Promise((resolve) => {
          releaseApply = () => resolve({ name: params.skillName, absolutePath: `/skills/${params.skillName}` });
        }),
    });
    h.setScan(goodScan());
    const { runId } = await h.controller.startLearn({ input: 'x', sourceKind: 'freetext' });
    await h.waitForStatus(runId, 'distilling');
    h.session.emit({ type: 'done' });
    await h.waitForStatus(runId, 'awaiting-review');

    await h.controller.getProposalDiff(runId);
    const applying = h.controller.apply(runId);
    await vi.waitFor(() => {
      expect(releaseApply).toBeDefined();
    });
    await expect(h.controller.discard(runId)).rejects.toMatchObject({ code: 'LEARN_BUSY' });
    releaseApply!();
    await applying;
    expect(h.store.get(runId)!.status).toBe('applied');
  });

  it('dispose 等待进行中的 apply 收口后再返回', async () => {
    let releaseApply: (() => void) | undefined;
    let disposed = false;
    const h = makeHarness({
      applyProposal: (params) =>
        new Promise((resolve) => {
          releaseApply = () => resolve({ name: params.skillName, absolutePath: `/skills/${params.skillName}` });
        }),
    });
    h.setScan(goodScan());
    const { runId } = await h.controller.startLearn({ input: 'x', sourceKind: 'freetext' });
    await h.waitForStatus(runId, 'distilling');
    h.session.emit({ type: 'done' });
    await h.waitForStatus(runId, 'awaiting-review');

    await h.controller.getProposalDiff(runId);
    const applying = h.controller.apply(runId);
    await vi.waitFor(() => {
      expect(releaseApply).toBeDefined();
    });
    const disposing = h.controller.dispose().then(() => {
      disposed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(disposed).toBe(false);
    releaseApply!();
    await applying;
    await disposing;
    expect(disposed).toBe(true);
  });

  it('同名 skill 的多个 awaiting-review run 不能并发 apply', async () => {
    let releaseApply: (() => void) | undefined;
    let applyStarts = 0;
    const h = makeHarness({
      applyProposal: (params) => {
        applyStarts++;
        return new Promise((resolve) => {
          releaseApply = () => resolve({ name: params.skillName, absolutePath: `/skills/${params.skillName}` });
        });
      },
    });
    h.setScan(goodScan());
    await h.store.put({
      runId: 'r1',
      status: 'awaiting-review',
      sourceKind: 'freetext',
      input: 'x',
      skillName: 'my-skill',
      proposalFingerprint: computeProposalFingerprint(goodScan().candidates[0].files),
      usedSessionEvidence: false,
      createdAt: 1,
      updatedAt: 1,
    });
    await h.store.put({
      runId: 'r2',
      status: 'awaiting-review',
      sourceKind: 'freetext',
      input: 'y',
      skillName: 'my-skill',
      proposalFingerprint: computeProposalFingerprint(goodScan().candidates[0].files),
      usedSessionEvidence: false,
      createdAt: 2,
      updatedAt: 2,
    });

    await h.controller.getProposalDiff('r1');
    const applying = h.controller.apply('r1');
    await vi.waitFor(() => {
      expect(releaseApply).toBeDefined();
    });

    await expect(h.controller.apply('r2')).rejects.toMatchObject({ code: 'LEARN_BUSY' });
    expect(applyStarts).toBe(1);
    expect(h.store.get('r2')!.status).toBe('awaiting-review');
    expect(h.unfreezeCalls).toHaveLength(1);

    releaseApply!();
    await applying;
    expect(h.store.get('r1')!.status).toBe('applied');
  });

  it('市场安装/卸载持共享锁期间 apply 拒 LEARN_BUSY 并放回提案;不同名不受影响', async () => {
    const h = makeHarness();
    h.setScan(goodScan());
    await h.store.put({
      runId: 'r1',
      status: 'awaiting-review',
      sourceKind: 'freetext',
      input: 'x',
      skillName: 'my-skill',
      proposalFingerprint: computeProposalFingerprint(goodScan().candidates[0].files),
      usedSessionEvidence: false,
      createdAt: 1,
      updatedAt: 1,
    });
    await h.controller.getProposalDiff('r1');

    const releaseMarket = tryAcquireSkillInstallLock('my-skill', 'market-install')!;
    try {
      await expect(h.controller.apply('r1')).rejects.toMatchObject({ code: 'LEARN_BUSY' });
      expect(h.applyCalls).toHaveLength(0);
      expect(h.unfreezeCalls).toHaveLength(1);
      expect(h.store.get('r1')!.status).toBe('awaiting-review');
    } finally {
      releaseMarket();
    }

    vi.mocked(acquireSharedSkillMutationLease).mockResolvedValueOnce(null);
    await expect(h.controller.apply('r1')).rejects.toMatchObject({ code: 'LEARN_BUSY' });
    expect(h.applyCalls).toHaveLength(0);
    expect(h.store.get('r1')!.status).toBe('awaiting-review');

    const releaseUnrelated = tryAcquireSkillInstallLock('unrelated-skill', 'market-install')!;
    try {
      const result = await h.controller.apply('r1');
      expect(result.name).toBe('my-skill');
      expect(h.store.get('r1')!.status).toBe('applied');
    } finally {
      releaseUnrelated();
    }
  });

  async function reviewingProposal(revisionSettled?: LearnTurnDriver['revisionSettled']) {
    let content = SKILL_MD;
    const computeDiff = vi.fn<LearnControllerDeps['computeDiff']>(async () => [{
      path: 'SKILL.md', kind: 'added', isBinary: false, oldContent: '', newContent: content,
      oldSize: 0, newSize: content.length,
    }]);
    const h = makeHarness({ computeDiff, now: () => 1 }, revisionSettled);
    const updateFile = (text: string) => {
      content = text;
      const scan = goodScan();
      scan.candidates[0].files = [{ relPath: 'SKILL.md', text, size: text.length }];
      h.setScan(scan);
    };
    updateFile(SKILL_MD);
    const runId = 'review';
    await h.store.put({
      runId, sessionId: h.session.id, status: 'awaiting-review', sourceKind: 'freetext',
      input: 'x', skillName: 'my-skill', usedSessionEvidence: false, createdAt: 1, updatedAt: 1,
      proposalFingerprint: computeProposalFingerprint(goodScan().candidates[0].files),
    });
    h.controller.notifySessionAlive(h.session);
    await vi.waitFor(() => expect(h.session.listeners).toHaveLength(1));
    return { ...h, updateFile, computeDiff, runId };
  }

  it.each(['stable', 'close', 'replace', 'closed-before', 'repeat'] as const)('245 unchanged review succeeds on %s', async mode => {
    const h = await reviewingProposal();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    if (mode === 'closed-before') h.session.statusListener!('closed');
    if (mode === 'repeat') await h.controller.getProposalDiff(h.runId);
    const compute = h.computeDiff.getMockImplementation()!;
    h.computeDiff.mockImplementationOnce(async (...args) => {
      const snap = await compute(...args);
      entered.resolve();
      await release.promise;
      return snap;
    });
    const reading = h.controller.getProposalDiff(h.runId);
    await entered.promise;
    if (mode === 'close') h.session.statusListener!('closed');
    if (mode === 'replace') h.controller.notifySessionAlive(new FakeSession());
    await new Promise<void>(resolve => setImmediate(resolve));
    release.resolve();
    expect((await reading).changes[0].newContent).toBe(SKILL_MD);
    await expect(h.controller.apply(h.runId)).resolves.toMatchObject({ name: 'my-skill' });
  });

  it.each(['closed', 'replaced'] as const)('245 reopening after %s cannot approve unseen A', async kind => {
    const ack = Promise.withResolvers<boolean>();
    const h = await reviewingProposal(() => ack.promise);
    h.session.emit({ type: 'text' });
    h.updateFile(SKILL_MD + 'new revision B');
    h.session.emit({ type: 'error' });
    const first = h.controller.getProposalDiff(h.runId).catch(error => error.code);
    await new Promise<void>(resolve => setImmediate(resolve));
    if (kind === 'closed') h.session.statusListener!('closed');
    else h.controller.notifySessionAlive(new FakeSession());
    expect(await first).toBe('LEARN_INVALID_STATE');
    expect(h.computeDiff).not.toHaveBeenCalled();
    const reopened = await h.controller.getProposalDiff(h.runId).catch(() => null);
    if (reopened) expect(reopened.changes[0].newContent).toBe(SKILL_MD + 'new revision B');
    ack.resolve(true);
    await new Promise<void>(resolve => setImmediate(resolve));
    h.updateFile(SKILL_MD);
    await expect(h.controller.apply(h.runId)).rejects.toMatchObject({ code: 'LEARN_INVALID_STATE' });
    expect(h.applyCalls).toHaveLength(0);
  });

  it('245 diff stays readable mid-revision without registering stale review, and registers once content matches', async () => {
    const h = await reviewingProposal();
    const initial = await h.controller.getProposalDiff(h.runId);
    expect(initial.changes[0].newContent).toBe(SKILL_MD);
    expect(h.store.get(h.runId)!.reviewedProposalFingerprint).toBe(h.store.get(h.runId)!.proposalFingerprint);

    h.session.emit({ type: 'text' });
    const draft = SKILL_MD + 'in-progress revision';
    h.updateFile(draft);
    const mid = await h.controller.getProposalDiff(h.runId);
    expect(mid.changes[0].newContent).toBe(draft);
    expect(h.store.get(h.runId)!.reviewedProposalFingerprint).toBeUndefined();
    await expect(h.controller.apply(h.runId)).rejects.toMatchObject({ code: 'LEARN_BUSY' });

    h.session.statusListener!('closed');
    h.updateFile(SKILL_MD);
    await expect(h.controller.apply(h.runId)).rejects.toMatchObject({ code: 'LEARN_INVALID_STATE' });
    expect(h.applyCalls).toHaveLength(0);

    const matched = await h.controller.getProposalDiff(h.runId);
    expect(matched.changes[0].newContent).toBe(SKILL_MD);
    expect(h.store.get(h.runId)!.reviewedProposalFingerprint).toBe(h.store.get(h.runId)!.proposalFingerprint);
    await expect(h.controller.apply(h.runId)).resolves.toMatchObject({ name: 'my-skill' });
  });

  it('245 empty proposalFingerprint record stays readable without registering review', async () => {
    const h = await reviewingProposal();
    await h.store.put({ ...h.store.get(h.runId)!, proposalFingerprint: undefined, reviewedProposalFingerprint: undefined });
    const diff = await h.controller.getProposalDiff(h.runId);
    expect(diff.changes[0].newContent).toBe(SKILL_MD);
    expect(h.store.get(h.runId)!.reviewedProposalFingerprint).toBeUndefined();
  });

  it.each(['invalid', 'valid'])('245 late diff cannot overwrite a newer review after terminal error %s', async kind => {
    const h = await reviewingProposal();
    const { controller, runId } = h;
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const compute = h.computeDiff.getMockImplementation()!;
    h.session.emit({ type: 'text' });
    const text = kind === 'invalid' ? 'missing frontmatter' : SKILL_MD + 'latest revision';
    h.updateFile(text);
    h.computeDiff.mockImplementationOnce(async (...args) => {
      const snapshot = await compute(...args);
      entered.resolve();
      await gate.promise;
      return snapshot;
    });
    const old = controller.getProposalDiff(runId).catch(error => error.code);
    await entered.promise;
    h.session.emit({ type: 'error' });
    const fresh = controller.getProposalDiff(runId);
    if (kind === 'invalid') {
      await expect(fresh).rejects.toMatchObject({ code: 'LEARN_INVALID_STATE' });
      expect(h.store.get(runId)!.reviewedProposalFingerprint).toBeUndefined();
    } else {
      expect((await fresh).changes[0].newContent).toBe(text);
      expect(h.store.get(runId)!.reviewedProposalFingerprint).toBe(h.store.get(runId)!.proposalFingerprint);
    }
    gate.resolve();
    await old;
    if (kind === 'invalid') {
      h.updateFile(SKILL_MD);
      await expect(controller.apply(runId)).rejects.toMatchObject({ code: 'LEARN_INVALID_STATE' });
      expect(h.applyCalls).toHaveLength(0);
    } else {
      await expect(controller.apply(runId)).resolves.toMatchObject({ name: 'my-skill' });
    }
  });

  it('245 late diff cannot register an unchanged proposal after a rescan during storage commit', async () => {
    const h = await reviewingProposal();
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const rescanned = Promise.withResolvers<void>();
    const put = h.store.put.bind(h.store);
    h.store.put = async (run, beforeCommit?: () => void) => {
      if (run.reviewedProposalFingerprint) {
        entered.resolve();
        await gate.promise;
        beforeCommit?.();
      }
      await put(structuredClone(run));
      if (!run.reviewedProposalFingerprint) rescanned.resolve();
    };
    const old = h.controller.getProposalDiff(h.runId).catch(error => error.code);
    await entered.promise;
    h.session.emit({ type: 'error' });
    await rescanned.promise;
    await new Promise<void>(resolve => setImmediate(resolve));
    gate.resolve();
    expect(await old).toBe('LEARN_INVALID_STATE');
    expect(h.store.get(h.runId)!.reviewedProposalFingerprint).toBeUndefined();
    await expect(h.controller.apply(h.runId)).rejects.toMatchObject({ code: 'LEARN_INVALID_STATE' });
    expect(h.applyCalls).toHaveLength(0);
  });

  it.each(['invalid', 'exception'])('修订报错后重扫失败时不能登记旧内容 %s', async reason => {
    const h = await reviewingProposal();
    h.updateFile('missing frontmatter');
    if (reason === 'exception') h.setBeforeScan(async () => { throw new Error('read failed'); });
    h.session.emit({ type: 'error' });
    const review = await h.controller.getProposalDiff(h.runId).catch(error => error.code);
    h.setBeforeScan(null);
    h.updateFile(SKILL_MD);
    await expect(h.controller.apply(h.runId)).rejects.toMatchObject({ code: 'LEARN_INVALID_STATE' });
    expect(h.applyCalls).toHaveLength(0);
    expect(review).toBe('LEARN_INVALID_STATE');
    const result = await h.controller.getProposalDiff(h.runId);
    expect(result.changes[0].newContent).toBe(SKILL_MD);
    await expect(h.controller.apply(h.runId)).resolves.toMatchObject({ name: 'my-skill' });
  });

  it('修订报错后刷新会等 Host 确认和重扫', async () => {
    const settlement = Promise.withResolvers<boolean>();
    const scan = Promise.withResolvers<void>();
    const h = await reviewingProposal(() => settlement.promise);
    const scanning = vi.fn(() => scan.promise);
    h.setBeforeScan(scanning);
    h.session.emit({ type: 'text' });
    h.session.emit({ type: 'error' });
    const review = h.controller.getProposalDiff(h.runId);
    await new Promise<void>(resolve => setImmediate(resolve));
    const revised = SKILL_MD + 'host revision';
    h.updateFile(revised);
    settlement.resolve(true);
    await vi.waitFor(() => expect(scanning).toHaveBeenCalledOnce());
    scan.resolve();
    expect(h.computeDiff).not.toHaveBeenCalled();
    expect((await review).changes[0].newContent).toBe(revised);
    await expect(h.controller.apply(h.runId)).resolves.toMatchObject({ name: 'my-skill' });
  });

  it.each(['closed', 'replaced', 'offline', 'settled'])('245 pending review drains on %s', async kind => {
    const settlement = Promise.withResolvers<boolean>();
    const h = await reviewingProposal(() => settlement.promise);
    const scan = vi.fn(async () => {});
    h.setBeforeScan(scan);
    h.session.emit({ type: 'text' });
    h.session.emit({ type: 'error' });
    const inspect = () => h.controller.getProposalDiff(h.runId).then(() => 'read', error => error.code);
    const opened = inspect();
    await new Promise<void>(resolve => setImmediate(resolve));
    if (kind === 'closed') h.session.statusListener!('closed');
    if (kind === 'replaced') h.controller.notifySessionAlive(new FakeSession());
    if (kind === 'offline') await h.controller.dispose({ persist: false });
    if (kind === 'settled') settlement.resolve(false);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(await opened).toBe(kind === 'settled' ? 'read' : 'LEARN_INVALID_STATE');
    if (kind !== 'settled') {
      expect(h.computeDiff).not.toHaveBeenCalled();
      expect(h.store.get(h.runId)!.reviewedProposalFingerprint).toBeUndefined();
    }
    expect(await inspect()).toBe('read');
    settlement.resolve(true);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(scan).not.toHaveBeenCalled();
  });

  it.each(['stale', 'rejected', 'done'])('修订确认不阻塞后续刷新 %s', async reason => {
    const settlement = Promise.withResolvers<boolean>();
    const h = await reviewingProposal(() => settlement.promise);
    const scan = vi.fn(async () => {});
    h.setBeforeScan(scan);
    h.session.emit({ type: reason === 'done' ? 'done' : 'error' });
    const review = h.controller.getProposalDiff(h.runId);
    if (reason === 'rejected') settlement.reject(new Error('unavailable'));
    if (reason === 'stale') settlement.resolve(false);
    expect((await review).changes[0].newContent).toBe(SKILL_MD);
    settlement.resolve(false);
    expect(scan).not.toHaveBeenCalled();
  });

  it.each([
    { queued: false, changedAgain: false },
    { queued: true, changedAgain: false },
    { queued: false, changedAgain: true },
  ])('修订写入后报错，刷新后仅可应用审查过的内容 %j', async ({ queued, changedAgain }) => {
    const h = makeHarness();
    h.setScan(goodScan());
    const { runId } = await h.controller.startLearn({ input: 'x', sourceKind: 'freetext' });
    await h.waitForStatus(runId, 'distilling');
    h.session.emit({ type: 'done' });
    await h.waitForStatus(runId, 'awaiting-review');
    await h.controller.getProposalDiff(runId);
    const previous = h.store.get(runId)!.proposalFingerprint;

    const gate = Promise.withResolvers<void>();
    const scan = vi.fn(() => gate.promise);
    h.setBeforeScan(scan);
    if (queued) h.session.emit({ type: 'done' });
    h.session.emit({ type: 'text', data: { text: 'rewriting' } });
    const revised = goodScan();
    const text = SKILL_MD + 'Revised before the error.\n';
    revised.candidates[0].files = [{ relPath: 'SKILL.md', text, size: text.length }];
    h.setScan(revised);
    h.session.emit({ type: 'error', data: { isTerminal: true, message: 'revision failed' } });
    const review = h.controller.getProposalDiff(runId);
    gate.resolve();
    await review;
    h.setBeforeScan(null);

    if (changedAgain) {
      h.setScan(goodScan());
      await expect(h.controller.apply(runId)).rejects.toMatchObject({ code: 'LEARN_INVALID_STATE' });
      expect(h.applyCalls).toHaveLength(0);
    } else {
      await expect(h.controller.apply(runId)).resolves.toMatchObject({ name: 'my-skill' });
      expect(h.applyCalls).toHaveLength(1);
    }
    expect(scan).toHaveBeenCalledTimes(queued ? 2 : 1);
    expect(h.store.get(runId)!.proposalFingerprint).not.toBe(previous);
  });

  it('修订回合进行中 apply 拒 LEARN_BUSY;done 后可正常应用', async () => {
    const h = makeHarness();
    h.setScan(goodScan());
    const { runId } = await h.controller.startLearn({ input: 'x', sourceKind: 'freetext' });
    await h.waitForStatus(runId, 'distilling');
    h.session.emit({ type: 'done' });
    await h.waitForStatus(runId, 'awaiting-review');

    h.session.emit({ type: 'text', data: { text: 'rewriting…' } });
    await expect(h.controller.apply(runId)).rejects.toMatchObject({ code: 'LEARN_BUSY' });
    expect(h.applyCalls).toHaveLength(0);

    h.session.emit({ type: 'done' });
    await h.controller.getProposalDiff(runId);
    const result = await h.controller.apply(runId);
    expect(result.name).toBe('my-skill');
  });

  it('修订回合未改动提案:重扫广播新状态且指纹不变,审查登记作废,重看后才可应用', async () => {
    const broadcast = vi.fn();
    let now = Date.now();
    const h = makeHarness({ broadcast, now: () => now });
    h.setScan(goodScan());
    const { runId } = await h.controller.startLearn({ input: 'x', sourceKind: 'freetext' });
    await h.waitForStatus(runId, 'distilling');
    h.session.emit({ type: 'done' });
    await h.waitForStatus(runId, 'awaiting-review');

    await h.controller.getProposalDiff(runId);
    const reviewed = h.store.get(runId)!;
    expect(reviewed.reviewedProposalFingerprint).toBe(reviewed.proposalFingerprint);
    const broadcastsBeforeRevision = broadcast.mock.calls.length;

    now += 1;
    h.session.emit({ type: 'text', data: { text: 'nothing to change' } });
    h.session.emit({ type: 'done' });
    await vi.waitFor(() => {
      expect(broadcast.mock.calls.length).toBe(broadcastsBeforeRevision + 1);
    });

    const rescanned = h.store.get(runId)!;
    expect(broadcast.mock.calls.at(-1)![0]).toMatchObject({
      type: 'state-changed',
      run: { runId, status: 'awaiting-review', updatedAt: reviewed.updatedAt + 1, proposalFingerprint: reviewed.proposalFingerprint },
    });
    expect(rescanned.proposalFingerprint).toBe(reviewed.proposalFingerprint);
    expect(rescanned.reviewedProposalFingerprint).toBeUndefined();
    await expect(h.controller.apply(runId)).rejects.toMatchObject({ code: 'LEARN_INVALID_STATE' });
    expect(h.applyCalls).toHaveLength(0);
    expect(h.unfreezeCalls).toHaveLength(1);
    expect(h.store.get(runId)!.status).toBe('awaiting-review');

    await h.controller.getProposalDiff(runId);
    const result = await h.controller.apply(runId);
    expect(result.name).toBe('my-skill');
    expect(h.store.get(runId)!.status).toBe('applied');
  });

  it('account_usage 等非 turn 事件不应阻塞 apply', async () => {
    const h = makeHarness();
    h.setScan(goodScan());
    const { runId } = await h.controller.startLearn({ input: 'x', sourceKind: 'freetext' });
    await h.waitForStatus(runId, 'distilling');
    h.session.emit({ type: 'done' });
    await h.waitForStatus(runId, 'awaiting-review');

    h.session.emit({ type: 'account_usage', data: { remainingPercent: 50 } });

    await h.controller.getProposalDiff(runId);
    const result = await h.controller.apply(runId);
    expect(result.name).toBe('my-skill');
  });

  it('apply 等待已启动的 revision rescan 完成后再 freeze,避免并发 rename', async () => {
    const h = makeHarness();
    h.setScan(goodScan());
    const { runId } = await h.controller.startLearn({ input: 'x', sourceKind: 'freetext' });
    await h.waitForStatus(runId, 'distilling');
    h.session.emit({ type: 'done' });
    await h.waitForStatus(runId, 'awaiting-review');

    const renamedMd = SKILL_MD.replace('name: my-skill', 'name: renamed-skill');
    h.setScan({
      candidates: [
        {
          dirName: 'renamed-skill',
          absPath: path.join('/', 'fake-staging', 'x', 'renamed-skill'),
          files: [{ relPath: 'SKILL.md', size: renamedMd.length, text: renamedMd }],
          violations: [],
        },
      ],
    });
    let releaseRescan: (() => void) | undefined;
    let scanCallsWhileBlocked = 0;
    h.setBeforeScan(() => {
      scanCallsWhileBlocked += 1;
      if (scanCallsWhileBlocked === 1) {
        return new Promise<void>((resolve) => {
          releaseRescan = resolve;
        });
      }
      return Promise.resolve();
    });

    h.session.emit({ type: 'done' });
    await vi.waitFor(() => {
      expect(releaseRescan).toBeDefined();
    });
    await h.controller.getProposalDiff(runId);
    const applying = h.controller.apply(runId);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(scanCallsWhileBlocked).toBe(1);
    expect(h.freezeCalls).toHaveLength(0);

    h.setBeforeScan(null);
    releaseRescan!();
    await expect(applying).rejects.toMatchObject({ code: 'LEARN_INVALID_STATE' });

    await h.controller.getProposalDiff(runId);
    const result = await h.controller.apply(runId);
    expect(result.name).toBe('renamed-skill');
    expect(h.freezeCalls.at(-1)).toEqual({ runId, dirName: 'renamed-skill' });
  });

  it('审查后内容被改动且未经重扫:apply 按指纹拒绝落盘', async () => {
    const h = makeHarness();
    h.setScan(goodScan());
    const { runId } = await h.controller.startLearn({ input: 'x', sourceKind: 'freetext' });
    await h.waitForStatus(runId, 'distilling');
    h.session.emit({ type: 'done' });
    await h.waitForStatus(runId, 'awaiting-review');

    const tampered = `${SKILL_MD}\nEXTRA LINE NOT REVIEWED\n`;
    h.setScan({
      candidates: [
        {
          dirName: 'my-skill',
          absPath: path.join('/', 'fake-staging', 'x', 'my-skill'),
          files: [{ relPath: 'SKILL.md', size: tampered.length, text: tampered }],
          violations: [],
        },
      ],
    });
    await h.controller.getProposalDiff(runId);
    await expect(h.controller.apply(runId)).rejects.toMatchObject({ code: 'LEARN_INVALID_STATE' });
    expect(h.applyCalls).toHaveLength(0);

    const fpBefore = h.store.get(runId)!.proposalFingerprint;
    h.session.emit({ type: 'done' });
    await vi.waitFor(() => {
      expect(h.store.get(runId)!.proposalFingerprint).not.toBe(fpBefore);
    });
    await h.controller.getProposalDiff(runId);
    const result = await h.controller.apply(runId);
    expect(result.name).toBe('my-skill');
  });

  it('collecting 阶段 dispose(切账号):管线不再创建蒸馏会话', async () => {
    let releaseSearch: (() => void) | undefined;
    const h = makeHarness({
      search: () =>
        new Promise((resolve) => {
          releaseSearch = () =>
            resolve({ hits: [], sessions: {}, nextCursor: null, vectorUsed: false } as never);
        }),
      collectProfile: async () => ({ block: '', used: false }),
    });
    h.setScan(goodScan());
    const { runId } = await h.controller.startLearn({ input: 'x', sourceKind: 'freetext' });
    await vi.waitFor(() => {
      expect(releaseSearch).toBeDefined();
    });
    await h.controller.dispose();
    releaseSearch!();
    await new Promise((r) => setTimeout(r, 30));
    expect(h.session.sent).toHaveLength(0);
    expect(h.store.get(runId)!.status).toBe('cancelled');
    expect(h.cleanupCalls).toContain(runId);
  });

  it('组合目标指纹覆盖全部候选目录:第二候选审查后被改,apply 拒;重看后可应用', async () => {
    const installedDir = path.join('/', 'installed', 'my-skill');
    const claudeDir = path.join('/', 'claude', 'skills', 'my-skill');
    const fps = new Map<string, string>([
      [installedDir, 'A1'],
      [claudeDir, 'B1'],
    ]);
    const h = makeHarness({
      search: async () => ({ hits: [], sessions: {}, nextCursor: null, vectorUsed: false }) as never,
      collectProfile: async () => ({ block: '', used: false }),
      resolveInstalledSkillDirs: () => [installedDir, claudeDir],
      dirExists: async (dir) => dir.startsWith(path.join('/', 'fake-staging')) || fps.has(dir),
      computeTargetFingerprint: async (dir) => fps.get(dir) ?? 'none',
    });
    h.setScan(goodScan());
    const { runId } = await h.controller.startLearn({ input: 'x', sourceKind: 'freetext' });
    await h.waitForStatus(runId, 'distilling');
    h.session.emit({ type: 'done' });
    await h.waitForStatus(runId, 'awaiting-review');

    await h.controller.getProposalDiff(runId);
    fps.set(claudeDir, 'B2');
    await expect(h.controller.apply(runId)).rejects.toMatchObject({ code: 'LEARN_INVALID_STATE' });
    await h.controller.getProposalDiff(runId);
    const result = await h.controller.apply(runId);
    expect(result.name).toBe('my-skill');
  });

  it('审查登记为静默写:getProposalDiff 不广播、不 bump updatedAt(防面板自触发循环)', async () => {
    const broadcasts: unknown[] = [];
    const h = makeHarness({
      broadcast: (payload) => {
        broadcasts.push(payload);
      },
    });
    h.setScan(goodScan());
    const { runId } = await h.controller.startLearn({ input: 'x', sourceKind: 'freetext' });
    await h.waitForStatus(runId, 'distilling');
    h.session.emit({ type: 'done' });
    await h.waitForStatus(runId, 'awaiting-review');

    const before = h.store.get(runId)!.updatedAt;
    const count = broadcasts.length;
    await h.controller.getProposalDiff(runId);
    const after = h.store.get(runId)!;
    expect(after.updatedAt).toBe(before);
    expect(broadcasts.length).toBe(count);
    expect(after.reviewedProposalFingerprint).toBe(after.proposalFingerprint);
  });

  it('hub 源命中同名本地 skill:本地 SKILL.md 注入 prompt 前过 redaction', async () => {
    const secret = 'sk-abcdef1234567890abcdef1234567890';
    const fetchHubSkill = vi.fn(async () => ({
      name: 'my-skill',
      description: 'upstream',
      content: '# upstream skill',
    }));
    const h = makeHarness({
      fetchHubSkill,
      dirExists: async (dir) =>
        dir.startsWith(path.join('/', 'fake-staging')) || dir === path.join('/', 'installed', 'my-skill'),
      readFileText: async () => `# local skill\napi key: ${secret}\n`,
    });
    h.setScan(goodScan());
    const { runId } = await h.controller.startLearn({
      input: '',
      sourceKind: 'hub',
      hubSlug: 'my-skill',
      hubCatalogScope: 'team',
    });
    await h.waitForStatus(runId, 'distilling');
    expect(fetchHubSkill).toHaveBeenCalledWith('my-skill', 'team');
    expect(h.store.get(runId)?.hubCatalogScope).toBe('team');
    expect(h.session.sent[0]).toContain('# local skill');
    expect(h.session.sent[0]).not.toContain(secret);
  });

  it('Claude-only 本地 skill 也算已装:注入原文、diff 有基线、标记 personal', async () => {
    const claudeDir = path.join('/', 'claude', 'skills', 'my-skill');
    let diffOldDir: string | null | undefined;
    const fetchHubSkill = vi.fn(async () => ({
      name: 'my-skill',
      description: 'upstream',
      content: '# upstream skill',
    }));
    const h = makeHarness({
      fetchHubSkill,
      search: async () => ({ hits: [], sessions: {}, nextCursor: null, vectorUsed: false }) as never,
      collectProfile: async () => ({ block: '', used: false }),
      resolveInstalledSkillDirs: (name) => [path.join('/', 'installed', name), path.join('/', 'claude', 'skills', name)],
      dirExists: async (dir) => dir.startsWith(path.join('/', 'fake-staging')) || dir === claudeDir,
      readFileText: async (filePath) => (filePath === path.join(claudeDir, 'SKILL.md') ? '# local Claude skill' : null),
      computeDiff: async (oldDir) => {
        diffOldDir = oldDir;
        return [];
      },
    });
    h.setScan(goodScan());
    const { runId } = await h.controller.startLearn({ input: '', sourceKind: 'hub', hubSlug: 'my-skill' });
    await h.waitForStatus(runId, 'distilling');
    expect(fetchHubSkill).toHaveBeenCalledWith('my-skill', 'market');
    expect(h.store.get(runId)?.hubCatalogScope).toBe('market');
    expect(h.session.sent[0]).toContain('# local Claude skill');
    expect(h.store.get(runId)!.usedSessionEvidence).toBe(true);

    h.session.emit({ type: 'done' });
    await h.waitForStatus(runId, 'awaiting-review');
    const diff = await h.controller.getProposalDiff(runId);
    expect(diff.targetExists).toBe(true);
    expect(diff.targetPath).toBe(claudeDir);
    expect(diffOldDir).toBe(claudeDir);
  });

  it('产物名命中本地已装 skill ⇒ personal(freetext 改进本地资产也计个人上下文)', async () => {
    const h = makeHarness({
      search: async () => ({ hits: [], sessions: {}, nextCursor: null, vectorUsed: false }) as never,
      collectProfile: async () => ({ block: '', used: false }),
      dirExists: async (dir) => dir.startsWith(path.join('/', 'fake-staging')) || dir === path.join('/', 'installed', 'my-skill'),
    });
    h.setScan(goodScan());
    const { runId } = await h.controller.startLearn({ input: 'x', sourceKind: 'freetext' });
    await h.waitForStatus(runId, 'distilling');
    expect(h.store.get(runId)!.usedSessionEvidence).toBe(false);
    h.session.emit({ type: 'done' });
    const run = await h.waitForStatus(runId, 'awaiting-review');
    expect(run.usedSessionEvidence).toBe(true);
  });

  it('createSession await 窗口内 cancel:中止新会话,不发送 prompt', async () => {
    let releaseCreate: (() => void) | undefined;
    const session = new FakeSession();
    const h = makeHarness({
      createSession: () =>
        new Promise((resolve) => {
          releaseCreate = () => resolve(session);
        }),
      collectProfile: async () => ({ block: '', used: false }),
    });
    h.setScan(goodScan());
    const { runId } = await h.controller.startLearn({ input: 'x', sourceKind: 'freetext' });
    await vi.waitFor(() => {
      expect(releaseCreate).toBeDefined();
    });
    await h.controller.cancel(runId);
    releaseCreate!();
    await new Promise((r) => setTimeout(r, 30));
    expect(session.sent).toHaveLength(0);
    expect(session.aborted).toBe(true);
    expect(h.store.get(runId)!.status).toBe('cancelled');
  });

  it('resume:中断态转 failed,超龄 awaiting-review 转 expired', async () => {
    const h = makeHarness({ dirExists: async () => true });
    const now = Date.now();
    await h.store.put({
      runId: 'r-interrupted',
      status: 'distilling',
      sourceKind: 'freetext',
      input: 'x',
      usedSessionEvidence: false,
      createdAt: now,
      updatedAt: now,
    });
    await h.store.put({
      runId: 'r-stale',
      status: 'awaiting-review',
      sourceKind: 'freetext',
      input: 'y',
      skillName: 'old-skill',
      usedSessionEvidence: false,
      createdAt: now - 8 * 24 * 3600 * 1000,
      updatedAt: now - 8 * 24 * 3600 * 1000,
    });
    await h.store.put({
      runId: 'r-fresh',
      status: 'awaiting-review',
      sourceKind: 'freetext',
      input: 'z',
      skillName: 'fresh-skill',
      usedSessionEvidence: false,
      createdAt: now,
      updatedAt: now,
    });
    const keep = await h.controller.resume();
    expect(h.store.get('r-interrupted')!.status).toBe('failed');
    expect(h.store.get('r-stale')!.status).toBe('expired');
    expect(h.store.get('r-fresh')!.status).toBe('awaiting-review');
    expect([...keep]).toEqual(['r-fresh']);
  });

  it('hub 源未注入 fetchHubSkill 时拒 INVALID_PARAMS', async () => {
    const h = makeHarness();
    await expect(
      h.controller.startLearn({ input: '', sourceKind: 'hub', hubSlug: 'some-skill' }),
    ).rejects.toBeInstanceOf(LearnError);
  });

  it('session 源(无参 /learn):注入当前会话全文,跳过主题检索,personal 恒真', async () => {
    const searchSpy = vi.fn();
    const h = makeHarness({
      search: async (args) => {
        searchSpy(args);
        return { hits: [], sessions: {}, nextCursor: null, vectorUsed: false } as never;
      },
      collectProfile: async () => ({ block: '', used: false }),
    });
    h.setScan(goodScan());
    const { runId } = await h.controller.startLearn({
      input: '',
      sourceKind: 'session',
      originSessionId: 'origin-1',
    });
    await h.waitForStatus(runId, 'distilling');
    expect(h.session.sent[0]).toContain('THE CURRENT CONVERSATION');
    expect(h.session.sent[0]).toContain('run pnpm test first');
    expect(h.store.get(runId)!.usedSessionEvidence).toBe(true);
    expect(searchSpy).not.toHaveBeenCalled();
    h.session.emit({ type: 'done' });
    await h.waitForStatus(runId, 'awaiting-review');
  });

  it('session 源缺 originSessionId 拒 INVALID_PARAMS', async () => {
    const h = makeHarness();
    await expect(h.controller.startLearn({ input: '', sourceKind: 'session' })).rejects.toMatchObject({
      code: 'INVALID_PARAMS',
    });
  });

  it('session 源在创建 run 前拒绝没有可蒸馏消息的空任务', async () => {
    const h = makeHarness({ getConversationBlock: async () => '' });

    await expect(h.controller.startLearn({
      input: '',
      sourceKind: 'session',
      originSessionId: 'empty-origin',
    })).rejects.toMatchObject({
      code: 'INVALID_PARAMS',
      message: 'the origin conversation has no distillable content',
    });
    expect(h.store.list()).toEqual([]);
  });

  it('证据检索抛错 → 无证据继续(不整轮失败)', async () => {
    const h = makeHarness({
      search: async () => {
        throw new Error('db not ready');
      },
      collectProfile: async () => ({ block: '', used: false }),
    });
    h.setScan(goodScan());
    const { runId } = await h.controller.startLearn({ input: 'x', sourceKind: 'freetext' });
    await h.waitForStatus(runId, 'distilling');
    expect(h.store.get(runId)!.usedSessionEvidence).toBe(false);
    expect(h.session.sent[0]).not.toContain('LOCAL USAGE EVIDENCE');
    h.session.emit({ type: 'done' });
    await h.waitForStatus(runId, 'awaiting-review');
  });
});
