/**
 * Test intent:
 * - Production entry points: `applyBotRuntimeToolPolicy`, `registerOrcaTeamUiHandlers`
 *   (`SESSION_ENABLE_ORCA` and `WORKER_CREATE`).
 * - Verifies companion-backed Orca Lead/Worker sessions preserve collaboration MCP/toolsets,
 *   link/rollback `leadBotId`, and forward `botId` without altering ordinary anonymous Orca behavior.
 */
import { describe, expect, it, vi } from 'vitest';
import type { CreateSessionOptions } from '@cindy/maker-core';
import { applyBotRuntimeToolPolicy } from '../../maker-host/botRuntimeToolPolicy.js';
import {
  CODEX_ALLOWED_BUILTIN_PLUGIN_IDS_KEY,
  CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY,
} from '../../mcp-integrations/codexBuiltinToolPolicy.js';
import { RUNTIME_MCP_NAMES_KEY } from '../../maker-host/agentCapabilityCatalog.js';
import { registerOrcaTeamUiHandlers } from '../orcaTeamUiHandlers.js';
import { MAKER_INVOKE } from '../channels.js';
import type { IpcHandlerRegistry } from '../ipcHandlerRegistry.js';
import {
  buildCompanionLeadHandoff,
  buildCompanionWorkerSourceContext,
  forgetCollabLeadSourceSession,
  formatCompanionCollabEntryMessage,
  formatCompanionSourceExcerpt,
  readCollabLeadSourceExcerpt,
  rememberCollabLeadSourceSession,
} from '../companionCollabContext.js';
import { buildUiAssignmentInitialTask } from '../orcaUiAssignment.js';

describe('companion collaboration integration', () => {
  it('keeps collab toolset and Orca MCP servers enabled on companion Lead and Worker sessions', () => {
    const baseSnapshot = {
      botId: 'bot-lead',
      profileVersion: 1,
      disabledToolsets: ['collab', 'docs'],
      unavailableSkills: [],
      runtimeEpochChanged: false,
    } as unknown as Parameters<typeof applyBotRuntimeToolPolicy>[1];
    const providers = [
      { name: 'cindy_helper' },
      { name: 'cindy_orca' },
      { name: 'orca_worker_bridge' },
      { name: 'cindy_docs' },
    ];
    const baseProfile = {
      botId: 'bot-lead',
      profileVersion: 1,
      skillPolicy: { mode: 'allowlist' as const, configured: [], catalog: [] },
      mcpPolicy: { mode: 'allowlist' as const, configured: ['cindy_helper'], catalog: [] },
      toolsetPolicy: {
        mode: 'allowlist' as const,
        configured: ['xdt_helper'],
        catalog: [{ id: 'xdt_helper', available: true }, { id: 'collab', available: true }],
      },
    };

    const leadOpts = {
      agentKind: 'codex',
      workingDir: '/tmp/repo',
      botRuntimeProfile: baseProfile,
      vendorOptions: { orcaRole: 'lead' },
    } as unknown as CreateSessionOptions;
    applyBotRuntimeToolPolicy(leadOpts, baseSnapshot, ['collab'], providers);
    expect(leadOpts.vendorOptions?.[CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY]).toEqual(['docs']);
    expect(leadOpts.vendorOptions?.[CODEX_ALLOWED_BUILTIN_PLUGIN_IDS_KEY]).toContain('collab');
    expect(leadOpts.vendorOptions?.[RUNTIME_MCP_NAMES_KEY]).toContain('cindy_orca');

    const workerOpts = {
      agentKind: 'codex',
      workingDir: '/tmp/repo',
      botRuntimeProfile: baseProfile,
      vendorOptions: { orcaRole: 'worker' },
    } as unknown as CreateSessionOptions;
    applyBotRuntimeToolPolicy(workerOpts, baseSnapshot, ['collab'], providers);
    expect(workerOpts.vendorOptions?.[CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY]).toEqual(['docs']);
    expect(workerOpts.vendorOptions?.[RUNTIME_MCP_NAMES_KEY]).toContain('orca_worker_bridge');

    const ordinaryBotOpts = {
      agentKind: 'codex',
      workingDir: '/tmp/repo',
      botRuntimeProfile: baseProfile,
      vendorOptions: {},
    } as unknown as CreateSessionOptions;
    applyBotRuntimeToolPolicy(ordinaryBotOpts, baseSnapshot, [], providers);
    expect(ordinaryBotOpts.vendorOptions?.[CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY]).toContain('collab');
    expect(ordinaryBotOpts.vendorOptions?.[RUNTIME_MCP_NAMES_KEY]).not.toContain('cindy_orca');
  });

  it('links leadBotId, forwards worker botId, and rolls back lead link if enableOrca fails', async () => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const registry: IpcHandlerRegistry = {
      handle(channel, handler) {
        handlers.set(channel, handler as (...args: unknown[]) => unknown);
      },
    } as IpcHandlerRegistry;

    const callOrder: string[] = [];
    const enableOrca = vi.fn(async () => {
      callOrder.push('enableOrca');
      return { teamId: 't-1', workerSessionId: 'w-1', workerId: 'wk-1', dispatched: true };
    });
    const createWorker = vi.fn(async () => ({
      ok: true as const,
      workerId: 'wk-2',
      workerSessionId: 'w-2',
      teamId: 't-1',
      workingDir: '/tmp/repo',
      resolved: { agent: 'codex' as const, model: 'gpt-5.4', effort: null, fastMode: false, providerId: null, role: 'frontend', label: 'frontend' },
    }));
    const linkBotToCollabSession = vi.fn(async () => {
      callOrder.push('linkLead');
      return true;
    });
    const unlinkBotCollabSession = vi.fn(async () => {
      callOrder.push('unlinkLead');
    });
    const recordBotCreatedTask = vi.fn(async () => {
      callOrder.push('recordTask');
    });

    registerOrcaTeamUiHandlers(registry, {
      projectOptions: async () => ({ fields: {}, remember: async () => {} }),
      assertLead: async () => 'codex',
      enableOrca,
      disableOrca: async () => ({ ok: true }),
      createWorker,
      sendToWorker: vi.fn(),
      listWorkersByLead: async () => [],
      setWorkerFocus: async () => {},
      resumeFocusedWorker: () => {},
      broadcastWorkerChanged: () => {},
      captureAuthority: async () => ({ assertCurrent: async () => {} }),
      waitForLeadHistory: async () => true,
      runAssignmentOnce: async (_k, fn) => fn(),
      linkBotToCollabSession,
      unlinkBotCollabSession,
      recordBotCreatedTask,
    });

    const enableHandler = handlers.get(MAKER_INVOKE.SESSION_ENABLE_ORCA)!;
    await enableHandler({}, 'lead-1', {
      workerAgent: 'codex',
      role: 'Alice',
      label: 'alice',
      botId: 'bot-worker',
      leadBotId: 'bot-lead',
      sourceSessionId: 'bot-canonical-1',
    });

    expect(callOrder).toEqual(['linkLead', 'enableOrca', 'recordTask']);
    expect(linkBotToCollabSession).toHaveBeenCalledWith('bot-lead', 'lead-1');
    expect(enableOrca).toHaveBeenCalledWith('lead-1', expect.objectContaining({ botId: 'bot-worker' }));
    expect(recordBotCreatedTask).toHaveBeenCalledWith('bot-canonical-1', 'lead-1');

    const createHandler = handlers.get(MAKER_INVOKE.WORKER_CREATE)!;
    await createHandler({}, {
      leadSessionId: 'lead-1',
      role: 'Bob',
      label: 'bob',
      agent: 'codex',
      botId: 'bot-bob',
    });
    expect(createWorker).toHaveBeenCalledWith(expect.objectContaining({ botId: 'bot-bob' }));

    callOrder.length = 0;
    enableOrca.mockImplementationOnce(async () => {
      callOrder.push('enableOrca');
      throw new Error('enable failed');
    });
    await expect(
      enableHandler({}, 'lead-2', {
        workerAgent: 'codex',
        role: 'Alice',
        label: 'alice',
        leadBotId: 'bot-lead',
      }),
    ).rejects.toThrow('enable failed');
    expect(callOrder).toEqual(['linkLead', 'enableOrca', 'unlinkLead']);
    expect(unlinkBotCollabSession).toHaveBeenCalledWith('lead-2');
  });

  it('builds companion origin context handoff for Lead and Worker, and rolls back on failure', async () => {
    const excerpt = formatCompanionSourceExcerpt(
      [
        { role: 'assistant', content: '好的，我记下了番茄钟的深色大数字方案。' },
        { role: 'user', content: '我们在设计极简番茄钟主界面，深色模式+居中大倒计时。' },
      ],
      'Cindy',
      { inputOrder: 'desc' },
    );
    expect(excerpt).toBe(
      'User: 我们在设计极简番茄钟主界面，深色模式+居中大倒计时。\nCindy: 好的，我记下了番茄钟的深色大数字方案。',
    );

    const leadHandoff = buildCompanionLeadHandoff({
      companionName: 'Cindy',
      sourceSessionId: 'cindy-main-1',
      excerpt: excerpt!,
      initialGoal: '请设计搭子给布局建议',
      workerLabel: '设计搭子',
    });
    expect(leadHandoff).toContain('Cindy');
    expect(leadHandoff).toContain('番茄钟');
    expect(leadHandoff).toContain('请设计搭子给布局建议');

    const workerContext = buildCompanionWorkerSourceContext({
      companionName: 'Cindy',
      sourceSessionId: 'cindy-main-1',
      excerpt: excerpt!,
    });
    const assignment = buildUiAssignmentInitialTask({
      leadSessionId: 'lead-ctx-1',
      initialTask: '请给番茄钟布局建议',
      sourceContextHandoff: workerContext,
    });
    expect(assignment).toContain('Origin conversation');
    expect(assignment).toContain('番茄钟');

    // Before the Lead has history, a Worker reads the source chat only as of launch: messages the
    // user sends there afterwards stay out, and asking oldest-first still yields the latest turns.
    rememberCollabLeadSourceSession('lead-ctx-1', 'cindy-main-1', 1_000);
    const reads: unknown[] = [];
    const readNewestFirst = async (query: unknown) => {
      reads.push(query);
      return ['third', 'second', 'first'];
    };
    await expect(readCollabLeadSourceExcerpt('lead-ctx-1', 50, 'asc', readNewestFirst)).resolves.toEqual(['first', 'second', 'third']);
    expect(reads).toEqual([{ sessionId: 'cindy-main-1', toMs: 1_000, limit: 12 }]);
    forgetCollabLeadSourceSession('lead-ctx-1');
    await expect(readCollabLeadSourceExcerpt('lead-ctx-1', 50, 'desc', readNewestFirst)).resolves.toBeUndefined();

    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const registry: IpcHandlerRegistry = {
      handle(channel, handler) {
        handlers.set(channel, handler as (...args: unknown[]) => unknown);
      },
    } as IpcHandlerRegistry;

    const clearOnRollback = vi.fn();
    const prepareCompanionCollabContext = vi.fn(async () => ({
      workerContextHandoff: workerContext,
      clearOnRollback,
    }));
    const enableOrca = vi.fn(async () => ({
      teamId: 't-ctx',
      workerSessionId: 'w-ctx',
      workerId: 'wk-ctx',
      dispatched: true,
    }));

    registerOrcaTeamUiHandlers(registry, {
      projectOptions: async () => ({ fields: {}, remember: async () => {} }),
      assertLead: async () => 'codex',
      enableOrca,
      disableOrca: async () => ({ ok: true }),
      createWorker: vi.fn(),
      sendToWorker: vi.fn(),
      listWorkersByLead: async () => [],
      setWorkerFocus: async () => {},
      resumeFocusedWorker: () => {},
      broadcastWorkerChanged: () => {},
      captureAuthority: async () => ({ assertCurrent: async () => {} }),
      waitForLeadHistory: async () => true,
      runAssignmentOnce: async (_k, fn) => fn(),
      linkBotToCollabSession: async () => true,
      unlinkBotCollabSession: async () => {},
      prepareCompanionCollabContext,
    });

    const enableHandler = handlers.get(MAKER_INVOKE.SESSION_ENABLE_ORCA)!;
    await enableHandler({}, 'lead-ctx-1', {
      workerAgent: 'codex',
      role: '设计搭子',
      label: 'designer',
      delegateTask: '请给布局建议',
      leadBotId: 'cindy-default',
      sourceSessionId: 'cindy-main-1',
      carrySourceContext: true,
    });
    expect(prepareCompanionCollabContext).toHaveBeenCalledTimes(1);
    expect(enableOrca).toHaveBeenCalledWith(
      'lead-ctx-1',
      expect.objectContaining({ sourceContextHandoff: workerContext }),
    );
    expect(clearOnRollback).not.toHaveBeenCalled();

    // Explicit carrySourceContext: false skips context preparation
    prepareCompanionCollabContext.mockClear();
    await enableHandler({}, 'lead-ctx-2', {
      workerAgent: 'codex',
      role: '设计搭子',
      label: 'designer',
      delegateTask: '全新话题',
      leadBotId: 'cindy-default',
      sourceSessionId: 'cindy-main-1',
      carrySourceContext: false,
    });
    expect(prepareCompanionCollabContext).not.toHaveBeenCalled();

    // Rollback invokes clearOnRollback when enableOrca throws
    enableOrca.mockRejectedValueOnce(new Error('boom'));
    await expect(
      enableHandler({}, 'lead-ctx-3', {
        workerAgent: 'codex',
        role: '设计搭子',
        label: 'designer',
        delegateTask: '请给布局建议',
        leadBotId: 'cindy-default',
        sourceSessionId: 'cindy-main-1',
      }),
    ).rejects.toThrow('boom');
    expect(clearOnRollback).toHaveBeenCalledTimes(1);
  });

  it('formats localized clickable entry links and notifies Leader companion only after enableOrca succeeds', async () => {
    expect(
      formatCompanionCollabEntryMessage({
        role: 'lead',
        title: '[首页] 改版评审',
        targetSessionId: 'lead-9',
        locale: 'zh-CN',
      }),
    ).toBe('我发起了一个协同任务：[首页 改版评审](cindy://session/lead-9)');

    expect(
      formatCompanionCollabEntryMessage({
        role: 'worker',
        title: '首页改版评审',
        targetSessionId: 'worker-9',
        locale: 'zh-TW',
      }),
    ).toBe('我被邀請參與了一個協同任務：[首页改版评审](cindy://session/worker-9)');

    expect(
      formatCompanionCollabEntryMessage({
        role: 'worker',
        title: '',
        targetSessionId: 'worker-10',
        locale: 'en-US',
      }),
    ).toBe('I was invited to a collaboration task: [Collaboration task](cindy://session/worker-10)');

    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const registry: IpcHandlerRegistry = {
      handle(channel, handler) {
        handlers.set(channel, handler as (...args: unknown[]) => unknown);
      },
    } as IpcHandlerRegistry;

    const recordBotCollabLead = vi.fn(async () => {});
    const notifyBotStartedCollab = vi.fn(async () => {});
    const enableOrca = vi.fn(async () => ({
      teamId: 't-entry',
      workerSessionId: 'w-entry',
      workerId: 'wk-entry',
      dispatched: true,
    }));

    registerOrcaTeamUiHandlers(registry, {
      projectOptions: async () => ({ fields: {}, remember: async () => {} }),
      assertLead: async () => 'codex',
      enableOrca,
      disableOrca: async () => ({ ok: true }),
      createWorker: vi.fn(),
      sendToWorker: vi.fn(),
      listWorkersByLead: async () => [],
      setWorkerFocus: async () => {},
      resumeFocusedWorker: () => {},
      broadcastWorkerChanged: () => {},
      captureAuthority: async () => ({ assertCurrent: async () => {} }),
      waitForLeadHistory: async () => true,
      runAssignmentOnce: async (_k, fn) => fn(),
      linkBotToCollabSession: async () => true,
      unlinkBotCollabSession: async () => {},
      recordBotCollabLead,
      notifyBotStartedCollab,
    });

    const enableHandler = handlers.get(MAKER_INVOKE.SESSION_ENABLE_ORCA)!;
    await enableHandler({}, 'lead-entry-1', {
      workerAgent: 'codex',
      role: '设计搭子',
      label: 'designer',
      leadBotId: 'cindy-default',
      sourceSessionId: 'cindy-main-1',
    });
    expect(recordBotCollabLead).toHaveBeenCalledWith('cindy-default', 'lead-entry-1');
    expect(notifyBotStartedCollab).toHaveBeenCalledWith({
      botId: 'cindy-default',
      leadSessionId: 'lead-entry-1',
      sourceSessionId: 'cindy-main-1',
    });

    recordBotCollabLead.mockClear();
    notifyBotStartedCollab.mockClear();
    enableOrca.mockRejectedValueOnce(new Error('enable failed'));
    await expect(
      enableHandler({}, 'lead-entry-2', {
        workerAgent: 'codex',
        role: '设计搭子',
        label: 'designer',
        leadBotId: 'cindy-default',
        sourceSessionId: 'cindy-main-1',
      }),
    ).rejects.toThrow('enable failed');
    expect(recordBotCollabLead).not.toHaveBeenCalled();
    expect(notifyBotStartedCollab).not.toHaveBeenCalled();
  });
});
