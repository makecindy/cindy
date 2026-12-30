import { describe, expect, it, vi } from 'vitest';

import { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { XdtHelperToolResult } from '../lizi_xdtHelperToolRegistry.js';
import {
  createdNote,
  parseQualifiedSessionId,
  registerSendToSessionTool,
  type SendToRemoteSessionCallback,
  type SendToSessionCallback,
  type SendToSessionDeps,
} from '../xdt-helper/send_to_session.js';
import { createSendToSessionCreateDeduplicator } from '../xdt-helper/sendToSessionCreateIdempotency.js';
import { registerTurnNotificationTools } from '../xdt-helper/turn_notification.js';

type SendResult = Awaited<ReturnType<SendToSessionCallback>>;

const UUID = '11111111-1111-4111-8111-111111111111';

function setup(opts?: { sessionId?: string | undefined; result?: SendResult; supportsFileHandoff?: boolean }) {
  const sessionId = 'sessionId' in (opts ?? {}) ? opts?.sessionId : 'disp-1';
  const sendToSession = vi.fn<SendToSessionCallback>(
    async (): Promise<SendResult> =>
      opts?.result ?? {
        ok: true,
        targetSessionId: 'tgt-1',
        agentKind: 'claude-code',
        wakeKind: 'created',
        targetTitle: 'issue #1',
        targetLastUserSendAt: null,
      },
  );
  const registry = new XdtHelperToolRegistry();
  registerSendToSessionTool(registry, {
    getSessionContext: () => ({
      sessionId,
      agentKind: 'claude-code',
      workingDir: '/tmp/wd',
    }),
    sendToSession,
    supportsFileHandoff: opts?.supportsFileHandoff,
    supportsExpiry: true,
  });
  return { registry, sendToSession };
}

function parse(result: XdtHelperToolResult) {
  const [block] = result.content;
  if (!block || block.type !== 'text') {
    throw new Error('Expected first MCP content block to be text');
  }
  return JSON.parse(block.text);
}

describe('send_to_session tool', () => {
  it('accepts a receipt status only on a local reply and rejects other routes before delivery', async () => {
    const { registry, sendToSession } = setup();
    for (const args of [
      { message: 'done', receipt_status: 'done' },
      { message: 'done', receipt_status: 'done', target_session_id: 'remote::' + UUID },
      { message: 'done', receipt_status: 'done', target_session_id: 'cindy://session/shared?device=scoped' },
    ]) {
      expect(parse(await registry.call('send_to_session', args))).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    }
    expect(sendToSession).not.toHaveBeenCalled();
    for (const target of [UUID, 'local::' + UUID]) {
      expect(parse(await registry.call('send_to_session', { message: 'blocked', receipt_status: 'blocked', target_session_id: target })).ok).toBe(true);
    }
    expect(sendToSession).toHaveBeenCalledTimes(2);
    expect(parse(await registry.call('send_to_session', { message: 'x', receipt_status: 'maybe', target_session_id: UUID })).ok).toBe(false);
    expect(sendToSession).toHaveBeenCalledTimes(2);
  });
  it('tells the child when its reply brought the dispatcher back from the archive', async () => {
    const result = { ok: true as const, targetSessionId: UUID, agentKind: 'codex' as const, wakeKind: 'queued' as const,
      targetTitle: 'Dispatcher', targetLastUserSendAt: null };
    const reply = { message: 'done', receipt_status: 'done', target_session_id: UUID };
    const restored = parse(await setup({ result: { ...result, restoredFromArchive: true } }).registry.call('send_to_session', reply));
    expect(restored).toMatchObject({ ok: true, restored_from_archive: true, silent: true });
    const ordinary = parse(await setup({ result }).registry.call('send_to_session', reply));
    expect(ordinary).not.toHaveProperty('restored_from_archive');
    expect(ordinary).not.toHaveProperty('silent');
  });
  it('passes an absolute deadline to a local receiver and rejects unsupported routes', async () => {
    const { registry, sendToSession } = setup();
    const args = { message: 'fresh', expires_at: '2026-12-01T10:00:00+08:00' };
    await registry.call('send_to_session', { ...args, target_session_id: UUID });
    expect(sendToSession).toHaveBeenCalledWith(expect.objectContaining({ expiresAtMs: Date.parse(args.expires_at) }));
    expect(parse(await registry.call('send_to_session', { ...args, target_session_id: 'remote::' + UUID })).ok).toBe(false);
    expect(sendToSession).toHaveBeenCalledOnce();
  });
  it('routes copied links and scoped references only to shared delivery, including reconciliation', async () => {
    const registry = new XdtHelperToolRegistry();
    const sendToSession = vi.fn();
    const sendToRemoteSession = vi.fn();
    const context = { sessionId: 'mine', sessionInstanceId: 'instance', agentKind: 'codex', workingDir: '/fixture' };
    const receipt = { ok: true as const, target_session_id: 'cindy://session/shared?device=scoped',
      task_link: 'cindy://session/shared?device=scoped', delivery_id: 'delivery',
      delivery_state: 'pending' as const, wake_kind: 'queued' as const };
    const sendToSharedTask = vi.fn<NonNullable<SendToSessionDeps['sendToSharedTask']>>(async () => receipt);
    registerSendToSessionTool(registry, { getSessionContext: () => context, sendToSession, sendToRemoteSession, sendToSharedTask });
    for (const target of ['cindy://session/shared?device=scoped', JSON.stringify(['share', 'host', null, 'owner']).padEnd(129, '~') + '::shared']) {
      expect(parse(await registry.call('send_to_session', { target_session_id: target, message: 'Only selected text', delivery_id: 'delivery', model: 'ignored' }))).toEqual(receipt);
      expect(sendToSharedTask).toHaveBeenLastCalledWith({ target, message: 'Only selected text', deliveryId: 'delivery', context });
    }
    expect(sendToSession).not.toHaveBeenCalled();
    expect(sendToRemoteSession).not.toHaveBeenCalled();
    expect(parse(await registry.call('send_to_session', { message: 'x', delivery_id: 'delivery' }))).toMatchObject({ errorCode: 'INVALID_ARGS' });
    expect(parse(await registry.call('send_to_session', { target_session_id: 'local-task', message: 'x', delivery_id: 'delivery' }))).toMatchObject({ errorCode: 'INVALID_ARGS' });
    expect(parse(await registry.call('send_to_session', { target_session_id: receipt.task_link, device: 'owner', message: 'x' }))).toMatchObject({ errorCode: 'INVALID_ARGS' });
    sendToSharedTask.mockResolvedValueOnce({ ok: false, errorCode: 'DELIVERY_UNKNOWN', message: 'Reconcile first', task_link: receipt.task_link, delivery_id: 'delivery' });
    expect(parse(await registry.call('send_to_session', { target_session_id: receipt.task_link, message: 'x' }))).toMatchObject({ errorCode: 'DELIVERY_UNKNOWN', data: { target_session_id: receipt.task_link, delivery_id: 'delivery' } });
    sendToSharedTask.mockResolvedValueOnce({ ok: false, errorCode: 'NOT_FOUND', message: 'Not permitted', task_link: receipt.task_link });
    const denied = await registry.call('send_to_session', { target_session_id: receipt.task_link, message: 'x' });
    expect(denied.isError).toBe(true);
    expect(parse(denied)).toEqual({ ok: false, errorCode: 'NOT_FOUND', data: { hint: 'Not permitted', task_link: receipt.task_link, target_session_id: receipt.task_link } });
  });

  it('tells the agent when replies cannot come back and when a send to an older computer did not go out', async () => {
    const registry = new XdtHelperToolRegistry();
    const sendToRemoteSession = vi.fn<SendToRemoteSessionCallback>()
      .mockResolvedValueOnce({ ok: true, agentKind: 'codex', wakeKind: 'queued', targetTitle: 'Remote', targetLastUserSendAt: null,
        replyAccess: 'remote-control', replyAccessPrompt: true })
      .mockResolvedValueOnce({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'not sent', replyAccess: 'controller-revoked' });
    registerSendToSessionTool(registry, {
      getSessionContext: () => ({ sessionId: 'source', workingDir: '/fixture', agentKind: 'codex' }),
      sendToSession: vi.fn(), sendToRemoteSession,
    });
    const sent = parse(await registry.call('send_to_session', { target_session_id: `studio::${UUID}`, message: 'hi' }));
    expect(sent).toMatchObject({ ok: true, target_device_id: 'studio', reply_access: 'remote_control_off', reply_access_prompt: true });
    expect(sent.reply_access_note).toContain('get_chat_history');
    const refused = parse(await registry.call('send_to_session', { target_session_id: `studio::${UUID}`, message: 'hi' }));
    expect(refused).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY',
      data: { target_device_id: 'studio', reply_access: 'controller_revoked' } });
    expect(refused.data).not.toHaveProperty('reply_access_prompt');
    expect(refused.data.reply_access_note).toContain('不要自行重试');
  });

  it('offers to restore the actual remote computer when a moved target rejects delivery', async () => {
    const registry = new XdtHelperToolRegistry();
    const failure = { ok: false as const, errorCode: 'UNSUPPORTED_CAPABILITY' as const, message: 'not sent',
      movedTo: { targetSessionId: 'studio::continued' }, replyAccess: 'controller-revoked' as const, replyAccessPrompt: true as const };
    registerSendToSessionTool(registry, {
      getSessionContext: () => ({ sessionId: 'source', workingDir: '/fixture', agentKind: 'codex' }),
      sendToSession: async () => failure, sendToRemoteSession: async () => failure,
    });
    for (const target_session_id of [UUID, `spare::${UUID}`]) {
      const result = parse(await registry.call('send_to_session', { target_session_id, message: 'hi' }));
      expect(result).toMatchObject({ ok: false, data: { moved_to: 'studio::continued',
        target_device_id: 'studio', reply_access: 'controller_revoked', reply_access_prompt: true } });
    }
  });

  it('rejects shared targets with files before any delivery, including receipt reconciliation', async () => {
    const registry = new XdtHelperToolRegistry();
    const sendToSession = vi.fn();
    const sendToRemoteSession = vi.fn();
    const sendToSharedTask = vi.fn();
    registerSendToSessionTool(registry, {
      getSessionContext: () => ({ sessionId: 'source', workingDir: '/fixture', agentKind: 'codex' }),
      sendToSession, sendToRemoteSession, sendToSharedTask, supportsFileHandoff: true,
    });
    for (const target of ['cindy://session/shared?device=scoped', '["share","host",null,"owner"]::shared']) {
      for (const delivery_id of [undefined, 'existing-receipt']) {
        expect(parse(await registry.call('send_to_session', {
          target_session_id: target, message: 'Artifact', file_paths: ['/fixture/verification.md'], delivery_id,
        }))).toMatchObject({ errorCode: 'UNSUPPORTED_CAPABILITY' });
      }
    }
    expect(sendToSession).not.toHaveBeenCalled();
    expect(sendToRemoteSession).not.toHaveBeenCalled();
    expect(sendToSharedTask).not.toHaveBeenCalled();
  });

  it('refuses shared target syntax on older hosts without trying local or same-account delivery', async () => {
    const { registry, sendToSession } = setup();
    for (const target of ['cindy://session/shared?device=scoped', '["share","host",null,"owner"]::shared', 'https://relay.example.test/shared-task/join#invitation']) {
      expect(parse(await registry.call('send_to_session', { target_session_id: target, message: 'hi' }))).toMatchObject({ errorCode: 'UNSUPPORTED_CAPABILITY' });
    }
    expect(sendToSession).not.toHaveBeenCalled();
  });
  it('forwards the provider only on explicit create and preserves legacy calls', async () => {
    const { registry, sendToSession } = setup();
    for (const args of [
      { provider_id: 'second' },
      {},
      { target_session_id: UUID, provider_id: 'second' },
    ]) {
      expect(parse(await registry.call('send_to_session', { message: 'Work', ...args })).ok).toBe(true);
    }
    const calls = sendToSession.mock.calls;
    expect(calls[0]).toEqual([expect.objectContaining({ providerId: 'second' })]);
    for (const [request] of calls.slice(1) as unknown as [object][]) {
      expect(request).not.toHaveProperty('providerId');
    }
  });

  it('admits local file handoff only on a supporting Host with an existing target', async () => {
    const old = setup();
    expect(parse(await old.registry.call('send_to_session', { target_session_id: 'target', message: 'report', file_paths: ['/project/report.md'] })).ok).toBe(false);
    expect(old.sendToSession).not.toHaveBeenCalled();
    const local = setup({ supportsFileHandoff: true });
    for (const target of [undefined, 'remote::target']) {
      expect(parse(await local.registry.call('send_to_session', { target_session_id: target, message: 'report', file_paths: ['/project/report.md'] })).ok).toBe(false);
    }
    expect(local.sendToSession).not.toHaveBeenCalled();
    await local.registry.call('send_to_session', { target_session_id: 'target', message: 'report', file_paths: ['/project/report.md'] });
    expect(local.sendToSession).toHaveBeenCalledWith(expect.objectContaining({ targetSessionId: 'target', dispatcherSessionId: 'disp-1', filePaths: ['/project/report.md'] }));
  });

  it('routes creation locations independently and preserves a recovery address', async () => {
    const { registry, sendToSession } = setup({ result: { ok: false, errorCode: 'DELIVERY_UNKNOWN',
      message: 'Inspect before retrying', recoverySessionId: 'work-pc::new-task' } });
    const result = parse(await registry.call('send_to_session', { message: 'Work', device: 'work-pc',
      provider_device_id: 'model-pc', project_path: '/remote/project' }));
    expect(sendToSession).toHaveBeenCalledWith(expect.objectContaining({ device: 'work-pc',
      agentDeviceId: 'model-pc', projectDir: '/remote/project' }));
    expect(result).toMatchObject({ ok: false, errorCode: 'DELIVERY_UNKNOWN', data: { target_session_id: 'work-pc::new-task' } });
    for (const args of [
      { target_session_id: 'existing', device: 'work-pc' },
      { provider_device_id: 'one', agent_device_id: 'two' },
    ]) expect(parse(await registry.call('send_to_session', { message: 'Work', ...args })))
      .toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    expect(sendToSession).toHaveBeenCalledOnce();
  });

  it.each([undefined, null])('passes project choice %j without replacing it with cwd', async project_path => {
    const { registry, sendToSession } = setup();
    const result = parse(await registry.call('send_to_session', { message: 'Start work',
      working_dir: '/temporary/checkout', ...(project_path === undefined ? {} : { project_path }) }));
    expect(result).toMatchObject({ ok: true });
    const accepted = sendToSession.mock.calls[0] as unknown as [{ projectDir?: string | null; workingDir: string }];
    expect(accepted[0].projectDir).toBe(project_path);
    expect(accepted[0].workingDir).toBe('/temporary/checkout');
  });

  it('passes independent project and execution paths and reports their accepted values', async () => {
    const { registry, sendToSession } = setup({ result: {
      ok: true, targetSessionId: 'child', agentKind: 'codex', wakeKind: 'created',
      targetTitle: 'Work', targetLastUserSendAt: null,
      projectDir: '/projects/product', workingDir: '/temporary/checkout',
    } });
    const result = parse(await registry.call('send_to_session', {
      message: 'Start work', project_path: '/projects/product', working_dir: '/temporary/checkout',
    }));
    expect(sendToSession).toHaveBeenCalledWith(expect.objectContaining({
      projectDir: '/projects/product', workingDir: '/temporary/checkout',
    }));
    expect(result).toMatchObject({ ok: true, project_path: '/projects/product', working_dir: '/temporary/checkout' });
  });
  it.each([
    { name: 'placed by execution directory', args: {}, host: { projectDir: '/projects/product', projectFromWorkingDir: true as const }, note: 'contains working_dir' },
    { name: 'left without a project', args: {}, host: { projectDir: null }, note: 'not in any project' },
    { name: 'inherited from the source', args: {}, host: { projectDir: '/projects/product' }, note: null },
    { name: 'explicitly projectless', args: { project_path: null }, host: { projectDir: null }, note: null },
  ])('explains host-decided membership in the creation receipt: $name', async ({ args, host, note }) => {
    const { registry } = setup({ result: {
      ok: true, targetSessionId: 'child', agentKind: 'codex', wakeKind: 'created',
      targetTitle: 'Work', targetLastUserSendAt: null, workingDir: '/projects/product/app', ...host,
    } });
    const result = parse(await registry.call('send_to_session', {
      message: 'Start work', working_dir: '/projects/product/app', ...args,
    }));
    expect(result).toMatchObject({ ok: true, project_path: host.projectDir });
    if (note === null) expect(result).not.toHaveProperty('project_note');
    else expect(result.project_note).toContain(note);
  });

  it('注册到 handoff 类目, 不混入 control(改名场景选错隔离的核心)', () => {
    const { registry } = setup();
    const handoff = registry.list('handoff').map((t) => t.name);
    const control = registry.list('control').map((t) => t.name);
    expect(handoff).toContain('send_to_session');
    expect(control).not.toContain('send_to_session');
  });

  it('缺 message → INVALID_ARGS, host 不被调', async () => {
    const { registry, sendToSession } = setup();
    const res = await registry.call('send_to_session', { title: 'x' });
    expect(res.isError).toBe(true);
    expect(parse(res)).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    expect(sendToSession).not.toHaveBeenCalled();
  });

  it('未知字段 → INVALID_ARGS (strictObject), host 不被调', async () => {
    const { registry, sendToSession } = setup();
    const res = await registry.call('send_to_session', { project_path: '/repo', message: 'hi', foo: 1 });
    expect(parse(res)).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    expect(sendToSession).not.toHaveBeenCalled();
  });

  it.each([
    ['cuid2', 'v9lsxy1qlojy6x3z3y7drhxh'],
    ['IM 确定性 id', 'feishu_cli_abc_ou_xyz'],
  ])('target_session_id 为非 UUID 的 %s → 透传给 host, 不在 schema 层拦截', async (_kind, id) => {
    const { registry, sendToSession } = setup();
    const res = await registry.call('send_to_session', {
      target_session_id: id,
      message: 'hi',
    });
    expect(res.isError).toBeUndefined();
    expect(sendToSession).toHaveBeenCalledWith(
      expect.objectContaining({ targetSessionId: id }),
    );
  });

  it('target_session_id 为空串 → INVALID_ARGS, host 不被调', async () => {
    const { registry, sendToSession } = setup();
    const res = await registry.call('send_to_session', {
      target_session_id: '',
      message: 'hi',
    });
    expect(parse(res)).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    expect(sendToSession).not.toHaveBeenCalled();
  });

  it('create: 不传 target_session_id → host 收到 undefined + dispatcherSessionId, 返回透传', async () => {
    const { registry, sendToSession } = setup();
    const res = await registry.call('send_to_session', {
      project_path: '/repo', message: '首次处理',
      title: 'issue #1',
    });
    expect(sendToSession).toHaveBeenCalledWith({
      targetSessionId: undefined,
      message: '首次处理',
      projectDir: '/repo',
      dispatcherSessionId: 'disp-1',
      title: 'issue #1',
      useWorktree: undefined,
      onLocalSessionAllocationChanged: expect.any(Function),
    });
    expect(res.isError).toBeUndefined();
    expect(parse(res)).toEqual({
      ok: true,
      target_session_id: 'tgt-1',
      agent_kind: 'claude-code',
      wake_kind: 'created',
      note: createdNote('tgt-1'),
      target_title: 'issue #1',
      target_last_user_send_at: null,
      worktree_path: null,
    });
  });

  it('create 返回的 note 明确写出「已新建任务 <id>」与「本轮已触发」, 不能被误读为已投给既有任务 (#4884)', async () => {
    const { registry } = setup();
    const res = await registry.call('send_to_session', { project_path: '/repo', message: '漏传了收件任务' });
    const payload = parse(res) as { wake_kind: string; note: string };
    expect(payload.wake_kind).toBe('created');
    expect(payload.note).toContain('已新建任务 tgt-1');
    expect(payload.note).toContain('本轮已触发');
    expect(payload.note).toContain('不是投递到既有任务');
    expect(payload.note).toContain('list_sessions');
  });

  it('已唤醒的既有任务不返回入队提示', async () => {
    for (const wakeKind of ['resumed', 'already-active'] as const) {
      const { registry } = setup({
        result: {
          ok: true,
          targetSessionId: UUID,
          agentKind: 'codex',
          wakeKind,
          targetTitle: 'Existing',
          targetLastUserSendAt: null,
        },
      });
      const res = await registry.call('send_to_session', {
        target_session_id: UUID,
        message: '增量',
      });
      expect(parse(res)).not.toHaveProperty('note');
    }
  });

  it('工具描述开头就是硬规则: 发给已有任务时 target_session_id 必传, 不知道 id 先 list_sessions (#4884)', () => {
    const { registry } = setup();
    const tool = registry.list('handoff').find((t) => t.name === 'send_to_session');
    expect(tool).toBeDefined();
    const firstParagraph = tool!.description.split('\n')[0] ?? '';
    expect(firstParagraph).toContain('target_session_id');
    expect(firstParagraph).toContain('list_sessions');
    expect(firstParagraph).toContain('project_path');
  });

  it('requires a valid sparse_profile on a new worktree and reports the selected profile while queued', async () => {
    const { registry, sendToSession } = setup({ result: {
      ok: true, targetSessionId: 'new', agentKind: 'codex', wakeKind: 'provisioning',
      targetTitle: null, targetLastUserSendAt: null, worktreeStatus: 'provisioning', worktreeSparseProfile: 'docs',
    } });
    const call = async (extra: object) => parse(await registry.call('send_to_session', { message: 'Fix docs', sparse_profile: 'docs', ...extra }));
    for (const args of [{}, { use_worktree: false }, { target_session_id: UUID, use_worktree: true }]) {
      expect(await call(args)).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    }
    for (const sparse_profile of ['', '../docs', 'a'.repeat(65)]) {
      expect(await call({ use_worktree: true, sparse_profile })).toMatchObject({ ok: false, errorCode: 'WORKTREE_UNAVAILABLE' });
    }
    expect(sendToSession).not.toHaveBeenCalled();
    expect(await call({ use_worktree: true })).toMatchObject({ ok: true, worktree_sparse_profile: 'docs', worktree_status: 'provisioning' });
    expect(sendToSession).toHaveBeenCalledWith(expect.objectContaining({ useWorktree: true, sparseProfile: 'docs' }));
  });

  it('does not report a full checkout receipt as sparse when an idempotency key is reused', async () => {
    const { registry, sendToSession } = setup({ result: {
      ok: true, targetSessionId: 'existing', agentKind: 'codex', wakeKind: 'created',
      targetTitle: null, targetLastUserSendAt: null, worktreePath: '/wt',
    } });
    const args = { message: 'Docs', use_worktree: true, idempotency_key: 'same-request' };
    expect(parse(await registry.call('send_to_session', args))).toMatchObject({ ok: true });
    expect(parse(await registry.call('send_to_session', { ...args, sparse_profile: 'docs' }))).toMatchObject({
      ok: false, errorCode: 'DELIVERY_UNKNOWN', data: { target_session_id: 'existing' },
    });
    expect(sendToSession).toHaveBeenCalledOnce();
  });

  it('create + use_worktree=true → host 收到 useWorktree=true, worktree_path 回显', async () => {
    const { registry, sendToSession } = setup({
      result: {
        ok: true,
        targetSessionId: 'tgt-2',
        agentKind: 'claude-code',
        wakeKind: 'created',
        targetTitle: 'PR #638',
        targetLastUserSendAt: null,
        worktreePath: '/repo/.cindy-worktrees/auto-abc123',
      },
    });
    const res = await registry.call('send_to_session', {
      project_path: '/repo', message: '跟进修复 PR #638',
      title: 'PR #638',
      use_worktree: true,
    });
    expect(sendToSession).toHaveBeenCalledWith(
      expect.objectContaining({ useWorktree: true, targetSessionId: undefined }),
    );
    expect(parse(res)).toMatchObject({
      ok: true,
      wake_kind: 'created',
      worktree_path: '/repo/.cindy-worktrees/auto-abc123',
    });
  });

  it('create + base_ref → host 收到去空白的基线，回执给出实际基线与没能刷新的提示', async () => {
    const { registry, sendToSession } = setup({
      result: {
        ok: true, targetSessionId: 'tgt-2', agentKind: 'claude-code', wakeKind: 'created',
        targetTitle: 'PR #638', targetLastUserSendAt: null,
        worktreePath: '/repo/.cindy-worktrees/auto-abc123',
        worktreeBaseRef: 'refs/remotes/origin/release/2.x', worktreeBaseStaleReason: 'fetch-failed',
        providerDeviceId: null,
      },
    });
    const payload = parse(await registry.call('send_to_session', {
      message: '跟进修复 PR #638', use_worktree: true, base_ref: ' origin/release/2.x ',
    }));
    expect(sendToSession).toHaveBeenCalledWith(
      expect.objectContaining({ useWorktree: true, baseRef: 'origin/release/2.x' }),
    );
    expect(payload).toMatchObject({
      ok: true, worktree_base_ref: 'refs/remotes/origin/release/2.x', worktree_base_fetched: false,
      provider_device_id: 'local',
    });
    expect(payload.worktree_warning).toContain('base_ref');
    expect(payload.worktree_warning).toContain('fetch-failed');
    expect(payload).not.toHaveProperty('provider_note');
  });

  it('create + 仓库在系统临时目录(后台准备中)→ 回执标出临时目录并提示转告用户', async () => {
    const { registry } = setup({
      result: {
        ok: true, targetSessionId: 'tgt-3', agentKind: 'codex', wakeKind: 'provisioning',
        worktreeStatus: 'provisioning', targetTitle: 'PR #10', targetLastUserSendAt: null,
        worktreePath: null, worktreeTemporaryLocation: true,
        worktreeMultiboxWarnings: ['Unity Client/Library/ left behind'],
        providerDeviceId: null,
      },
    });
    const payload = parse(await registry.call('send_to_session', { message: '跟进 PR #10', use_worktree: true }));
    expect(payload).toMatchObject({
      ok: true,
      wake_kind: 'provisioning',
      worktree_temporary_location: true,
      worktree_multibox_warnings: ['Unity Client/Library/ left behind'],
    });
    expect(payload).not.toHaveProperty('worktree_base_fetched');
    expect(payload.worktree_warning).toContain('system temporary folder');
    expect(payload.worktree_warning).toContain('Multibox: Unity Client/Library/ left behind');
  });

  it.each([
    ['省略 use_worktree', {}],
    ['use_worktree=false', { use_worktree: false }],
  ] as const)('create: base_ref 但 %s → INVALID_ARGS，host 不被调(不悄悄忽略基线)', async (_label, extra) => {
    const { registry, sendToSession } = setup();
    const res = await registry.call('send_to_session', { message: 'x', base_ref: 'release/2.x', ...extra });
    expect(res.isError).toBe(true);
    expect(parse(res)).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    expect(sendToSession).not.toHaveBeenCalled();
  });

  it('jump: base_ref 不传给 host(不为既有任务建 worktree)，投递照常', async () => {
    const { registry, sendToSession } = setup({
      result: { ok: true, targetSessionId: UUID, agentKind: 'claude-code', wakeKind: 'queued',
        targetTitle: 't', targetLastUserSendAt: null },
    });
    const payload = parse(await registry.call('send_to_session', {
      target_session_id: UUID, message: 'x', base_ref: 'release/2.x',
    }));
    expect(payload).toMatchObject({ ok: true, wake_kind: 'queued' });
    expect(sendToSession.mock.calls[0]?.[0]).not.toHaveProperty('baseRef');
    expect(payload).not.toHaveProperty('provider_device_id');
  });

  it.each([
    ['本机供应商', { providerDeviceId: null }, 'local', null],
    ['继承来源任务的另一台电脑', { providerDeviceId: 'mac-mini', providerDeviceInherited: true as const }, 'mac-mini', 'provider_device_id was omitted'],
    ['点名的另一台电脑', { providerDeviceId: 'mac-mini' }, 'mac-mini', 'as requested by provider_device_id'],
    ['目标电脑保存的远程默认', { targetDeviceId: 'mac-studio', providerDeviceId: 'mac-mini' }, 'mac-mini', 'destination computer\'s new-task defaults'],
    ['旧版本目标电脑没回报', { targetDeviceId: 'mac-studio' }, undefined, 'older version'],
    ['本机 SSH 任务不适用', {}, undefined, null],
  ] as const)('create 回执写明模型由哪台电脑提供: %s', async (_label, hostFields, expectedId, note) => {
    const { registry } = setup({
      result: { ok: true, targetSessionId: 'tgt-3', agentKind: 'claude-code', wakeKind: 'created',
        targetTitle: 't', targetLastUserSendAt: null, ...hostFields },
    });
    const payload = parse(await registry.call('send_to_session', { message: 'x' }));
    expect(payload.provider_device_id).toBe(expectedId);
    if (note === null) expect(payload).not.toHaveProperty('provider_note');
    else expect(payload.provider_note).toContain(note);
    if (expectedId && expectedId !== 'local') expect(payload.provider_note).toContain(expectedId);
  });

  it('create: 显式执行配置完整透传并回显 host 的实际解析结果', async () => {
    const { registry, sendToSession } = setup({
      result: {
        ok: true,
        targetSessionId: 'tgt-codex',
        agentKind: 'codex',
        wakeKind: 'created',
        targetTitle: 'PR implementation',
        targetLastUserSendAt: null,
        model: 'gpt-5.6-sol',
        effort: 'xhigh',
        fastMode: false,
        providerId: null,
      },
    });
    const res = await registry.call('send_to_session', {
      project_path: '/repo', message: '实现 PR',
      agent_kind: 'codex',
      model: 'gpt-5.6-sol',
      effort: 'xhigh',
      fast: false,
    });

    expect(sendToSession).toHaveBeenCalledWith({
      targetSessionId: undefined,
      message: '实现 PR',
      projectDir: '/repo',
      dispatcherSessionId: 'disp-1',
      title: undefined,
      useWorktree: undefined,
      workingDir: undefined,
      agentKind: 'codex',
      model: 'gpt-5.6-sol',
      effort: 'xhigh',
      fast: false,
      onLocalSessionAllocationChanged: expect.any(Function),
    });
    expect(parse(res)).toMatchObject({
      ok: true,
      agent_kind: 'codex',
      model: 'gpt-5.6-sol',
      effort: 'xhigh',
      fast_mode: false,
      provider_id: null,
    });
  });

  it('create: Pi Agent 配置通过 schema 并完整透传', async () => {
    const { registry, sendToSession } = setup();
    const res = await registry.call('send_to_session', {
      project_path: '/repo', message: '交给 Pi 实现',
      agent_kind: 'pi',
      model: 'pi-model',
      effort: 'max',
      fast: true,
    });

    expect(res.isError).toBeUndefined();
    expect(sendToSession).toHaveBeenCalledWith(expect.objectContaining({
      agentKind: 'pi',
      model: 'pi-model',
      effort: 'max',
      fast: true,
    }));
  });

  it('create: 插件引擎配置(agent_kind=acp)通过 schema 完整透传并回显', async () => {
    const { registry, sendToSession } = setup({
      result: {
        ok: true,
        targetSessionId: 'tgt-acp',
        agentKind: 'acp',
        wakeKind: 'created',
        targetTitle: 'Fix mobile QA ordering',
        targetLastUserSendAt: null,
        model: 'gemini-4-neon',
        effort: 'xhigh',
        fastMode: false,
        providerId: 'acp-plugin:antigravity:antigravity',
      },
    });
    const res = await registry.call('send_to_session', {
      project_path: '/repo',
      message: '修复手机端 Q/A 顺序',
      agent_kind: 'acp',
      provider_id: 'acp-plugin:antigravity:antigravity',
      model: 'gemini-4-neon',
      effort: 'xhigh',
    });

    expect(res.isError).toBeUndefined();
    expect(sendToSession).toHaveBeenCalledWith(expect.objectContaining({
      agentKind: 'acp',
      providerId: 'acp-plugin:antigravity:antigravity',
      model: 'gemini-4-neon',
      effort: 'xhigh',
    }));
    expect(parse(res)).toMatchObject({
      ok: true,
      target_session_id: 'tgt-acp',
      agent_kind: 'acp',
      provider_id: 'acp-plugin:antigravity:antigravity',
      model: 'gemini-4-neon',
      effort: 'xhigh',
      fast_mode: false,
    });
  });

  it.each([
    { agent_kind: 'not-an-agent' },
    { effort: 'extreme' },
  ])('非法执行配置 %# → INVALID_ARGS, host 不被调', async (invalid) => {
    const { registry, sendToSession } = setup();
    const res = await registry.call('send_to_session', { project_path: '/repo', message: 'x', ...invalid });
    expect(parse(res)).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    expect(sendToSession).not.toHaveBeenCalled();
  });

  it('jump: 执行配置字段继续透传给 host，由 host 忽略且不改目标 session', async () => {
    const { registry, sendToSession } = setup({
      result: {
        ok: true,
        targetSessionId: UUID,
        agentKind: 'claude-code',
        wakeKind: 'already-active',
        targetTitle: 'Existing',
        targetLastUserSendAt: null,
      },
    });
    await registry.call('send_to_session', {
      target_session_id: UUID,
      message: '增量',
      agent_kind: 'codex',
      model: 'gpt-5.6-sol',
      effort: 'xhigh',
    });
    expect(sendToSession).toHaveBeenCalledWith(expect.objectContaining({
      targetSessionId: UUID,
      agentKind: 'codex',
      model: 'gpt-5.6-sol',
      effort: 'xhigh',
    }));
  });

  it.each([
    { agent_device_id: 'device-b', expected: 'device-b' },
    { agent_device_id: 'local', expected: null },
  ])('create: agent_device_id=$agent_device_id → host 收到 agentDeviceId=$expected', async ({ agent_device_id, expected }) => {
    const { registry, sendToSession } = setup();
    const result = parse(await registry.call('send_to_session', { message: '开工', agent_device_id }));
    expect(result).toMatchObject({ ok: true, wake_kind: 'created' });
    expect(sendToSession).toHaveBeenCalledWith(expect.objectContaining({ agentDeviceId: expected }));
  });

  it('jump: agent_device_id 不传给 host, 投递照常', async () => {
    const { registry, sendToSession } = setup({
      result: {
        ok: true,
        targetSessionId: UUID,
        agentKind: 'claude-code',
        wakeKind: 'already-active',
        targetTitle: 'Existing',
        targetLastUserSendAt: null,
      },
    });
    const result = parse(await registry.call('send_to_session', {
      target_session_id: UUID, message: '增量', agent_device_id: 'device-b',
    }));
    expect(result).toMatchObject({ ok: true, wake_kind: 'already-active' });
    const [accepted] = sendToSession.mock.calls[0] as unknown as [Record<string, unknown>];
    expect(accepted).not.toHaveProperty('agentDeviceId');
  });

  it('工具说明写明 agent_device_id 的取值来源与失败码', () => {
    const { registry } = setup();
    const tool = registry.get('send_to_session')!;
    const shape = tool.inputShape as unknown as Record<string, { description?: string } | undefined>;
    expect(shape.agent_device_id?.description).toContain('locations[].provider_device_id');
    expect(tool.description).toContain('【provider_device_id(旧名 agent_device_id，仅 create 模式)】');
    expect(tool.description).toMatch(/PROVIDER_ROUTE_UNAVAILABLE: 仅 create/);
    expect(tool.description).toMatch(/INVALID_ARGS: .*agent_device_id/);
  });

  it('host 返 WORKTREE_UNAVAILABLE → 错误码透传, isError=true', async () => {
    const { registry } = setup({
      result: {
        ok: false,
        errorCode: 'WORKTREE_UNAVAILABLE',
        message: 'workingDir 不是 git 仓库',
      },
    });
    const res = await registry.call('send_to_session', {
      project_path: '/repo', message: 'x',
      use_worktree: true,
    });
    expect(res.isError).toBe(true);
    expect(parse(res)).toMatchObject({ ok: false, errorCode: 'WORKTREE_UNAVAILABLE' });
  });

  it('jump: 传 target_session_id → host 收到该 id, 返回透传', async () => {
    const { registry, sendToSession } = setup({
      result: {
        ok: true,
        targetSessionId: UUID,
        agentKind: 'codex',
        wakeKind: 'resumed',
        targetTitle: null,
        targetLastUserSendAt: '2026-06-24T00:00:00.000Z',
      },
    });
    const res = await registry.call('send_to_session', {
      target_session_id: UUID,
      message: '增量',
    });
    expect(sendToSession).toHaveBeenCalledWith({
      targetSessionId: UUID,
      message: '增量',
      dispatcherSessionId: 'disp-1',
      title: undefined,
    });
    expect(parse(res)).toMatchObject({ ok: true, wake_kind: 'resumed', target_title: null });
  });

  it('jump 排队时返回可供后续修改或撤回的 queued_message_id', async () => {
    const { registry } = setup({
      result: {
        ok: true,
        targetSessionId: UUID,
        agentKind: 'codex',
        wakeKind: 'queued',
        queuedMessageId: 'queued-by-session-1',
        targetTitle: 'Busy target',
        targetLastUserSendAt: '2026-08-16T01:00:00.000Z',
      },
    });

    const res = await registry.call('send_to_session', {
      target_session_id: UUID,
      message: '稍后处理这条',
    });

    expect(parse(res)).toMatchObject({
      ok: true,
      wake_kind: 'queued',
      queued_message_id: 'queued-by-session-1',
      note: expect.stringContaining('list_session_queue'),
    });
  });

  it('无 dispatcher sessionId → host 仍被调(dispatcherSessionId=undefined), host 返 LEAD_NOT_SUPPORTED 透传', async () => {
    const { registry, sendToSession } = setup({
      sessionId: undefined,
      result: { ok: false, errorCode: 'LEAD_NOT_SUPPORTED', message: 'no dispatcher ctx' },
    });
    const res = await registry.call('send_to_session', { project_path: '/repo', message: 'x' });
    expect(sendToSession).toHaveBeenCalledWith(
      expect.objectContaining({ dispatcherSessionId: undefined }),
    );
    expect(res.isError).toBe(true);
    expect(parse(res)).toMatchObject({ ok: false, errorCode: 'LEAD_NOT_SUPPORTED' });
  });

  it('only adds the host clarification to a definite local jump NOT_FOUND', async () => {
    const hint = 'Session does not exist';
    const s = setup({ result: { ok: false, errorCode: 'NOT_FOUND', message: hint } });
    for (const target_session_id of [UUID, `local::${UUID}`]) {
      const response = await s.registry.call('send_to_session', { target_session_id, message: 'x' });
      expect(response.isError).toBe(true);
      expect(parse(response)).toEqual({ ok: false, errorCode: 'NOT_FOUND', data: {
        hint: hint + '\nBare task IDs and local:: IDs are resolved by the Cindy host handling this call. The message was not sent.',
      } });
      expect(s.sendToSession).toHaveBeenLastCalledWith(expect.objectContaining({ targetSessionId: UUID }));
    }
    for (const args of [{}, { device: 'remote' }]) {
      const response = await s.registry.call('send_to_session', { ...args, message: 'x' });
      expect(response.isError).toBe(true);
      expect(parse(response)).toEqual({ ok: false, errorCode: 'NOT_FOUND', data: { hint } });
      expect(s.sendToSession).toHaveBeenLastCalledWith(expect.objectContaining({ targetSessionId: undefined }));
    }
    for (const errorCode of ['ARCHIVED', 'BUSY', 'DELETED', 'DELIVERY_UNKNOWN', 'CREATED_NOT_DELIVERED', 'TASK_MOVED'] as const) {
      const { registry } = setup({ result: { ok: false, errorCode, message: hint } });
      const response = await registry.call('send_to_session', { target_session_id: UUID, message: 'x' });
      expect(response.isError).toBe(true);
      expect(parse(response)).toEqual({ ok: false, errorCode, data: { hint } });
    }
    const recovered = setup({ result: { ok: false, errorCode: 'NOT_FOUND', message: hint, recoverySessionId: 'recovery' } });
    const response = await recovered.registry.call('send_to_session', { target_session_id: UUID, message: 'x' });
    expect(response.isError).toBe(true);
    expect(parse(response)).toEqual({ ok: false, errorCode: 'NOT_FOUND', data: { hint, target_session_id: 'recovery' } });
  });

  it('preserves a moved address on NOT_FOUND from either jump route', async () => {
    const failure = { ok: false as const, errorCode: 'NOT_FOUND' as const, message: 'Last hop missing',
      movedTo: { targetSessionId: 'studio::continued' } };
    const registry = new XdtHelperToolRegistry();
    registerSendToSessionTool(registry, {
      getSessionContext: () => ({ sessionId: 'source', workingDir: '/fixture', agentKind: 'codex' }),
      sendToSession: async () => failure, sendToRemoteSession: async () => failure,
    });
    for (const target_session_id of [UUID, `spare::${UUID}`]) {
      const response = await registry.call('send_to_session', { target_session_id, message: 'hi' });
      expect(response.isError).toBe(true);
      expect(parse(response)).toEqual({ ok: false, errorCode: 'NOT_FOUND', data: {
        hint: failure.message, moved_to: 'studio::continued', moved_note: expect.stringContaining('这条消息没有送达'),
      } });
    }
  });

  it('host 返 HOST_NOT_READY → 友好提示透传', async () => {
    const { registry } = setup({
      result: { ok: false, errorCode: 'HOST_NOT_READY', message: 'not ready' },
    });
    const res = await registry.call('send_to_session', { project_path: '/repo', message: 'x' });
    expect(res.isError).toBe(true);
    expect(parse(res)).toMatchObject({ ok: false, errorCode: 'HOST_NOT_READY' });
  });
});

describe('send_to_session · working_dir (#811)', () => {
  it('create + working_dir → host 收到 workingDir 覆盖', async () => {
    const { registry, sendToSession } = setup();
    const res = await registry.call('send_to_session', {
      project_path: '/repo', message: '请接手项目 B 的任务',
      title: '项目 B · 任务交接',
      working_dir: '/abs/path/project-b',
    });
    expect(sendToSession).toHaveBeenCalledWith(
      expect.objectContaining({
        workingDir: '/abs/path/project-b',
        targetSessionId: undefined,
      }),
    );
    expect(parse(res)).toMatchObject({ ok: true, wake_kind: 'created' });
  });

  it('working_dir 与 use_worktree 可组合透传', async () => {
    const { registry, sendToSession } = setup();
    await registry.call('send_to_session', {
      project_path: '/repo', message: 'x',
      working_dir: '/abs/path/project-b',
      use_worktree: true,
    });
    expect(sendToSession).toHaveBeenCalledWith(
      expect.objectContaining({ workingDir: '/abs/path/project-b', useWorktree: true }),
    );
  });

  it('省略 working_dir → host 收到 undefined，由 host 使用所选项目目录', async () => {
    const { registry, sendToSession } = setup();
    await registry.call('send_to_session', { project_path: '/repo', message: 'x' });
    expect(sendToSession).toHaveBeenCalledWith(
      expect.objectContaining({ workingDir: undefined }),
    );
  });

  it('host 返 INVALID_ARGS(路径校验失败)→ 错误码透传', async () => {
    const { registry } = setup({
      result: {
        ok: false,
        errorCode: 'INVALID_ARGS',
        message: 'working_dir 不存在或不可访问:/nope',
      },
    });
    const res = await registry.call('send_to_session', {
      project_path: '/repo', message: 'x',
      working_dir: '/nope',
    });
    expect(parse(res)).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
  });
});


it('follows a local task that moved to another computer and says where it continues', async () => {
  const { registry } = setup({ result: {
    ok: true, targetSessionId: 'studio::continued', targetDeviceId: 'studio', agentKind: 'codex', wakeKind: 'queued',
    targetTitle: 'moved', targetLastUserSendAt: null, movedTo: { targetSessionId: 'studio::continued' },
  } });
  expect(parse(await registry.call('send_to_session', { target_session_id: UUID, message: 'hi' }))).toMatchObject({
    ok: true, target_session_id: 'studio::continued', target_device_id: 'studio', moved_to: 'studio::continued',
    note: expect.stringContaining('get_chat_history'),
  });
  const moving = setup({ result: { ok: false, errorCode: 'TASK_MOVING', message: 'TASK_MOVING: try again' } });
  expect(parse(await moving.registry.call('send_to_session', { target_session_id: UUID, message: 'hi' })))
    .toMatchObject({ ok: false, errorCode: 'TASK_MOVING' });
});

it('reports a failed responsibility write without hiding successful task creation', async () => {
  const { registry, sendToSession } = setup({ result: { ok: true, targetSessionId: 'new-task', agentKind: 'claude-code', wakeKind: 'created', responsibilityRecorded: false, targetTitle: null, targetLastUserSendAt: null } });
  expect(parse(await registry.call('send_to_session', { project_path: '/repo', message: 'Work' }))).toMatchObject({ ok: true, target_session_id: 'new-task', responsibility_recorded: false });
  expect(sendToSession).toHaveBeenCalledOnce();
});

describe('send_to_session → 另一台电脑上的任务', () => {
  const remoteId = 'mbp::sess-9';
  function remoteSetup(opts: {
    result?: Awaited<ReturnType<SendToRemoteSessionCallback>>;
    sessionId?: string;
    remote?: boolean;
  } = {}) {
    const sendToSession = vi.fn<SendToSessionCallback>();
    const sendToRemoteSession = vi.fn<SendToRemoteSessionCallback>(async () => opts.result ?? {
      ok: true, agentKind: 'codex', wakeKind: 'queued', targetTitle: 'remote task', targetLastUserSendAt: null,
    });
    const registry = new XdtHelperToolRegistry();
    registerSendToSessionTool(registry, {
      getSessionContext: () => ({
        sessionId: 'sessionId' in opts ? opts.sessionId : 'disp-1', agentKind: 'claude-code', workingDir: '/tmp/wd',
      }),
      sendToSession,
      ...(opts.remote === false ? {} : { sendToRemoteSession }),
    });
    return { registry, sendToSession, sendToRemoteSession };
  }

  it('deviceId::sessionId 交给跨电脑通路, 不走本机投递也不新建', async () => {
    const s = remoteSetup();
    const sent = parse(await s.registry.call('send_to_session', {
      target_session_id: remoteId, message: 'hi', use_worktree: true, title: 'ignored',
    }));
    expect(s.sendToRemoteSession).toHaveBeenCalledWith({
      deviceId: 'mbp', sessionId: 'sess-9', message: 'hi', dispatcherSessionId: 'disp-1',
    });
    expect(s.sendToSession).not.toHaveBeenCalled();
    expect(sent).toEqual({
      ok: true, target_session_id: remoteId, target_device_id: 'mbp', agent_kind: 'codex',
      wake_kind: 'queued', target_title: 'remote task', target_last_user_send_at: null,
      note: expect.stringContaining('get_chat_history'),
    });
  });

  it('投递错误如实透传, 区分没有发出与结果未知', async () => {
    for (const errorCode of ['NOT_FOUND', 'REMOTE_UNSUPPORTED', 'REMOTE_DEVICE_OFFLINE', 'REMOTE_DISABLED', 'REMOTE_UNAVAILABLE', 'DELIVERY_UNKNOWN', 'ARCHIVED', 'DELETED']) {
      const s = remoteSetup({ result: { ok: false, errorCode, message: errorCode } });
      const result = await s.registry.call('send_to_session', { target_session_id: remoteId, message: 'hi' });
      expect(result.isError).toBe(true);
      expect(parse(result)).toEqual({ ok: false, errorCode, data: {
        hint: errorCode === 'NOT_FOUND' ? 'NOT_FOUND\nThis request targeted computer mbp. The message was not sent.' : errorCode,
      } });
      expect(s.sendToRemoteSession).toHaveBeenCalledOnce();
      expect(s.sendToSession).not.toHaveBeenCalled();
    }
  });

  it('目标任务已移到另一台电脑时, 回执给出新地址, 让 Agent 以后直接发过去', async () => {
    const movedTo = { targetSessionId: 'studio::continued', deviceName: 'Studio' };
    const s = remoteSetup({ result: {
      ok: true, agentKind: 'codex', wakeKind: 'resumed', targetTitle: 'remote task', targetLastUserSendAt: null, movedTo,
    } });
    expect(parse(await s.registry.call('send_to_session', { target_session_id: remoteId, message: 'hi' }))).toMatchObject({
      ok: true, target_session_id: 'studio::continued', target_device_id: 'studio', moved_to: 'studio::continued',
      moved_note: expect.stringMatching(/已移到「Studio」继续.*已转发.*以后请直接发给 studio::continued/),
    });
    const offline = remoteSetup({ result: { ok: false, errorCode: 'REMOTE_DEVICE_OFFLINE', message: 'offline', movedTo } });
    expect(parse(await offline.registry.call('send_to_session', { target_session_id: remoteId, message: 'hi' }))).toMatchObject({
      ok: false, errorCode: 'REMOTE_DEVICE_OFFLINE',
      data: { moved_to: 'studio::continued', moved_note: expect.stringContaining('没有送达') },
    });
    const unknown = remoteSetup({ result: { ok: false, errorCode: 'DELIVERY_UNKNOWN', message: 'no receipt', movedTo } });
    const unconfirmed = parse(await unknown.registry.call('send_to_session', { target_session_id: remoteId, message: 'hi' }));
    expect(unconfirmed).toMatchObject({
      ok: false, errorCode: 'DELIVERY_UNKNOWN',
      data: { moved_to: 'studio::continued', moved_note: expect.stringContaining('可能已经送达') },
    });
    expect(JSON.stringify(unconfirmed)).not.toContain('没有送达');
  });

  it('宿主不支持、无来源任务时明确拒绝, 不发出', async () => {
    const cases = [
      [remoteSetup({ remote: false }), {}, 'REMOTE_UNSUPPORTED'],
      [remoteSetup({ sessionId: undefined }), {}, 'LEAD_NOT_SUPPORTED'],
    ] as const;
    for (const [s, extra, errorCode] of cases) {
      const result = await s.registry.call('send_to_session', { target_session_id: remoteId, message: 'hi', ...extra });
      expect(parse(result)).toMatchObject({ ok: false, errorCode });
      expect(s.sendToRemoteSession).not.toHaveBeenCalled();
      expect(s.sendToSession).not.toHaveBeenCalled();
    }
  });

  it('缺少跨电脑依赖时说明是当前宿主限制且重连无效, 本机发送不受影响', async () => {
    const s = remoteSetup({ remote: false });
    s.sendToSession.mockResolvedValue({
      ok: true, targetSessionId: 'local-1', agentKind: 'codex', wakeKind: 'resumed',
      targetTitle: 'local task', targetLastUserSendAt: null,
    });
    const rejected = parse(await s.registry.call('send_to_session', { target_session_id: remoteId, message: 'hi' }));
    expect(rejected).toMatchObject({ ok: false, errorCode: 'REMOTE_UNSUPPORTED' });
    expect(rejected.data.hint).toContain('当前宿主尚不支持');
    expect(rejected.data.hint).toContain('重连');
    expect(rejected.data.hint).toContain('无效');
    expect(rejected.data.hint).not.toContain('需要对方升级');
    expect(s.sendToSession).not.toHaveBeenCalled();
    const tool = s.registry.list('handoff')[0]!;
    expect(tool.description).toContain('当前宿主尚不支持');
    expect(tool.description).toContain('重连或升级目标电脑均无效');
    const deviceText = (registry: typeof s.registry) =>
      (registry.get('send_to_session')!.inputShape.device as { description?: string }).description;
    expect(deviceText(s.registry)).toContain('当前宿主尚不支持');
    expect(deviceText(s.registry)).not.toContain('list_machines');
    expect(deviceText(remoteSetup().registry)).toContain('list_machines');
    expect(tool.description).not.toMatch(/远程新建|远程创建|device 指向另一台电脑|list_machines|deviceId::sessionId|REMOTE_DEVICE_OFFLINE/);
    expect(tool.description).not.toContain('需要对方升级');
    const local = parse(await s.registry.call('send_to_session', { target_session_id: 'local-1', message: 'hi' }));
    expect(local).toMatchObject({ ok: true, target_session_id: 'local-1' });
    expect(s.sendToSession).toHaveBeenCalledOnce();
  });

  it('clarifies the lookup for an authorized plugin call with no source task', async () => {
    const registry = new XdtHelperToolRegistry();
    const sendToSession = vi.fn<SendToSessionCallback>(async () => ({ ok: false, errorCode: 'NOT_FOUND', message: 'missing' }));
    const sendToRemoteSession = vi.fn<SendToRemoteSessionCallback>(async () => ({ ok: false, errorCode: 'NOT_FOUND', message: 'missing' }));
    registerSendToSessionTool(registry, {
      getSessionContext: () => ({ agentKind: 'codex', workingDir: '/fixture',
        hostCaller: { kind: 'plugin', pluginId: 'fixture', dataOwnerId: 'owner', ownerGeneration: 1 } }),
      sendToSession, sendToRemoteSession,
    });
    for (const [target_session_id, hint] of [
      [UUID, 'missing\nBare task IDs and local:: IDs are resolved by the Cindy host handling this call. The message was not sent.'],
      [remoteId, 'missing\nThis request targeted computer mbp. The message was not sent.'],
    ]) {
      const response = await registry.call('send_to_session', { target_session_id, message: 'hi' });
      expect(response.isError).toBe(true);
      expect(parse(response)).toEqual({ ok: false, errorCode: 'NOT_FOUND', data: { hint } });
    }
    expect(sendToSession).toHaveBeenCalledWith(expect.objectContaining({ dispatcherSessionId: undefined }));
    expect(sendToRemoteSession).toHaveBeenCalledWith(expect.objectContaining({ dispatcherSessionId: undefined }));
  });

  it('local::<id> 是本机任务; 残缺前缀按本机 id 原样处理', async () => {
    const s = remoteSetup();
    s.sendToSession.mockResolvedValue({
      ok: true, targetSessionId: 'sess-1', agentKind: 'claude-code', wakeKind: 'resumed',
      targetTitle: null, targetLastUserSendAt: null,
    });
    await s.registry.call('send_to_session', { target_session_id: 'local::sess-1', message: 'hi' });
    await s.registry.call('send_to_session', { target_session_id: 'mbp::', message: 'hi' });
    expect(s.sendToSession.mock.calls.map(([params]) => params.targetSessionId)).toEqual(['sess-1', 'mbp::']);
    expect(s.sendToRemoteSession).not.toHaveBeenCalled();
    expect(parseQualifiedSessionId('mbp::a::b')).toEqual({ deviceId: 'mbp', sessionId: 'a::b' });
  });

  it('工具说明写明跨电脑寻址与结果未知时的处理', async () => {
    const s = remoteSetup();
    const tool = s.registry.list('handoff')[0]!;
    expect(tool.description).toContain('deviceId::sessionId');
    expect(tool.description).toContain('DELIVERY_UNKNOWN');
    expect(tool.description).toContain('需要对方升级');
    expect(tool.description).toContain('【远程新建】');
    expect(tool.description).toContain('list_projects(device)');
    expect(tool.description).toContain('subagent');
    expect(tool.description).toContain('侧边栏可见');
    const rejected = await s.registry.call('send_to_session', { message: 'hi', hidden: true });
    expect(rejected.isError).toBe(true);
    expect(parse(rejected)).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    expect(s.sendToSession).not.toHaveBeenCalled();
  });
});

describe('send_to_session · async worktree provisioning', () => {
  it('returns wake_kind=provisioning and worktree_status=provisioning for local async worktree', async () => {
    const { registry } = setup({
      result: {
        ok: true,
        targetSessionId: 'prov-local-1',
        agentKind: 'codex',
        wakeKind: 'provisioning',
        worktreeStatus: 'provisioning',
        worktreePath: null,
        targetTitle: '大仓修复',
        targetLastUserSendAt: null,
        projectDir: '/repo',
        workingDir: '/repo',
        workspaceKind: 'project',
      },
    });
    const res = parse(await registry.call('send_to_session', {
      project_path: '/repo',
      message: '修一下编译错误',
      use_worktree: true,
    }));
    expect(res).toMatchObject({
      ok: true,
      target_session_id: 'prov-local-1',
      wake_kind: 'provisioning',
      worktree_status: 'provisioning',
      worktree_path: null,
    });
    expect(String(res.note)).toContain('get_task_digest');
    expect(String(res.note)).toContain('worktree');
  });

  it('surfaces wake_kind=provisioning and worktree_status=provisioning for remote async worktree create', async () => {
    const { registry, sendToSession } = setup({
      result: {
        ok: true,
        targetSessionId: 'mac-mini::prov-remote-1',
        targetDeviceId: 'mac-mini',
        agentKind: 'codex',
        wakeKind: 'provisioning',
        worktreeStatus: 'provisioning',
        worktreePath: null,
        targetTitle: '远端大仓任务',
        targetLastUserSendAt: null,
        projectDir: '/remote/xdt',
        workingDir: '/remote/xdt',
      },
    });
    const res = parse(await registry.call('send_to_session', {
      device: 'mac-mini',
      project_path: '/remote/xdt',
      message: '查下 Unity 资源问题',
      use_worktree: true,
    }));
    expect(sendToSession).toHaveBeenCalledWith(expect.objectContaining({
      device: 'mac-mini',
      projectDir: '/remote/xdt',
      useWorktree: true,
    }));
    expect(res).toMatchObject({
      ok: true,
      target_session_id: 'mac-mini::prov-remote-1',
      target_device_id: 'mac-mini',
      wake_kind: 'provisioning',
      worktree_status: 'provisioning',
      worktree_path: null,
    });
    expect(String(res.note)).toContain('get_task_digest');
  });
});

describe('send_to_session · sessionUrl receipt', () => {
  const buildLink = (sessionKey: string) => {
    const sep = sessionKey.indexOf('::');
    const deviceId = sep < 0 ? 'local-pc' : sessionKey.slice(0, sep);
    const sessionId = sep < 0 ? sessionKey : sessionKey.slice(sep + 2);
    return `cindy://session/${encodeURIComponent(sessionId)}?device=${encodeURIComponent(deviceId === 'local' ? 'local-pc' : deviceId)}`;
  };

  function setupWithUrl(opts?: {
    result?: SendResult;
    remoteResult?: Awaited<ReturnType<SendToRemoteSessionCallback>>;
    sharedReceipt?: {
      ok: true;
      target_session_id: string;
      task_link: string;
      delivery_id: string;
      delivery_state: 'pending' | 'accepted';
      wake_kind: 'queued' | 'accepted';
    };
  }) {
    const sessionUrl = vi.fn(buildLink);
    const sendToSession = vi.fn<SendToSessionCallback>(async () => opts?.result ?? {
      ok: true,
      targetSessionId: 'tgt-1',
      agentKind: 'claude-code',
      wakeKind: 'created',
      targetTitle: 'New task',
      targetLastUserSendAt: null,
    });
    const sendToRemoteSession = vi.fn<SendToRemoteSessionCallback>(async () => opts?.remoteResult ?? {
      ok: true,
      agentKind: 'codex',
      wakeKind: 'resumed',
      targetTitle: 'Remote task',
      targetLastUserSendAt: null,
    });
    const sendToSharedTask = opts?.sharedReceipt
      ? vi.fn<NonNullable<SendToSessionDeps['sendToSharedTask']>>(async () => opts.sharedReceipt!)
      : undefined;
    const registry = new XdtHelperToolRegistry();
    registerSendToSessionTool(registry, {
      getSessionContext: () => ({ sessionId: 'disp-1', agentKind: 'claude-code', workingDir: '/repo' }),
      sendToSession,
      sendToRemoteSession,
      ...(sendToSharedTask ? { sendToSharedTask } : {}),
      sessionUrl,
    });
    return { registry, sessionUrl, sendToSession, sendToRemoteSession, sendToSharedTask };
  }

  it.each([
    {
      name: 'local create',
      args: { message: 'Start work', title: 'Task A' },
      result: { ok: true as const, targetSessionId: 'tgt-1', agentKind: 'claude-code' as const, wakeKind: 'created' as const, targetTitle: 'Task A', targetLastUserSendAt: null },
      expectedKey: 'tgt-1',
      expectedUrl: 'cindy://session/tgt-1?device=local-pc',
    },
    {
      name: 'local async worktree provisioning',
      args: { message: 'Start work', use_worktree: true },
      result: { ok: true as const, targetSessionId: 'prov-1', agentKind: 'codex' as const, wakeKind: 'provisioning' as const, worktreeStatus: 'provisioning' as const, worktreePath: null, targetTitle: 'Worktree task', targetLastUserSendAt: null },
      expectedKey: 'prov-1',
      expectedUrl: 'cindy://session/prov-1?device=local-pc',
    },
    {
      name: 'local jump (bare id)',
      args: { target_session_id: UUID, message: 'Follow up' },
      result: { ok: true as const, targetSessionId: UUID, agentKind: 'codex' as const, wakeKind: 'resumed' as const, targetTitle: 'Existing', targetLastUserSendAt: null },
      expectedKey: UUID,
      expectedUrl: `cindy://session/${UUID}?device=local-pc`,
    },
    {
      name: 'local jump (local:: prefix)',
      args: { target_session_id: `local::${UUID}`, message: 'Follow up' },
      result: { ok: true as const, targetSessionId: UUID, agentKind: 'codex' as const, wakeKind: 'already-active' as const, targetTitle: 'Existing', targetLastUserSendAt: null },
      expectedKey: UUID,
      expectedUrl: `cindy://session/${UUID}?device=local-pc`,
    },
    {
      name: 'cross-computer create with qualified id',
      args: { device: 'mac-mini', message: 'Run on mini' },
      result: { ok: true as const, targetSessionId: 'mac-mini::new-1', targetDeviceId: 'mac-mini', agentKind: 'codex' as const, wakeKind: 'created' as const, targetTitle: 'Mini task', targetLastUserSendAt: null },
      expectedKey: 'mac-mini::new-1',
      expectedUrl: 'cindy://session/new-1?device=mac-mini',
    },
    {
      name: 'cross-computer create with unqualified id and targetDeviceId',
      args: { device: 'mac-mini', message: 'Run on mini' },
      result: { ok: true as const, targetSessionId: 'new-2', targetDeviceId: 'mac-mini', agentKind: 'codex' as const, wakeKind: 'created' as const, targetTitle: 'Mini task 2', targetLastUserSendAt: null },
      expectedKey: 'mac-mini::new-2',
      expectedUrl: 'cindy://session/new-2?device=mac-mini',
    },
  ])('returns device-qualified sessionUrl for $name', async ({ args, result, expectedKey, expectedUrl }) => {
    const { registry, sessionUrl } = setupWithUrl({ result });
    const payload = parse(await registry.call('send_to_session', args));
    expect(sessionUrl).toHaveBeenCalledExactlyOnceWith(expectedKey);
    expect(payload).toMatchObject({ ok: true, sessionUrl: expectedUrl });
  });

  it('returns target-device sessionUrl for cross-computer jump', async () => {
    const { registry, sessionUrl } = setupWithUrl();
    const payload = parse(await registry.call('send_to_session', {
      target_session_id: 'mbp::sess-9',
      message: 'Continue on mbp',
    }));
    expect(sessionUrl).toHaveBeenCalledExactlyOnceWith('mbp::sess-9');
    expect(payload).toMatchObject({
      ok: true,
      target_session_id: 'mbp::sess-9',
      target_device_id: 'mbp',
      sessionUrl: 'cindy://session/sess-9?device=mbp',
    });
  });

  it('includes sessionUrl alongside recovery target_session_id on uncertain remote create', async () => {
    const { registry, sessionUrl } = setupWithUrl({
      result: {
        ok: false,
        errorCode: 'DELIVERY_UNKNOWN',
        message: 'Inspect before retrying',
        recoverySessionId: 'work-pc::new-task',
      },
    });
    const payload = parse(await registry.call('send_to_session', {
      device: 'work-pc',
      message: 'Start',
    }));
    expect(sessionUrl).toHaveBeenCalledExactlyOnceWith('work-pc::new-task');
    expect(payload).toMatchObject({
      ok: false,
      errorCode: 'DELIVERY_UNKNOWN',
      data: {
        target_session_id: 'work-pc::new-task',
        sessionUrl: 'cindy://session/new-task?device=work-pc',
      },
    });
  });

  it('preserves shared task task_link without rewriting through sessionUrl', async () => {
    const sharedReceipt = {
      ok: true as const,
      target_session_id: 'cindy://session/shared?device=scoped',
      task_link: 'cindy://session/shared?device=scoped',
      delivery_id: 'delivery-1',
      delivery_state: 'pending' as const,
      wake_kind: 'queued' as const,
    };
    const { registry, sessionUrl } = setupWithUrl({ sharedReceipt });
    const payload = parse(await registry.call('send_to_session', {
      target_session_id: sharedReceipt.task_link,
      message: 'Shared message',
    }));
    expect(payload).toEqual(sharedReceipt);
    expect(sessionUrl).not.toHaveBeenCalled();
  });

  it('documents [任务标题](sessionUrl) and shared task_link guidance in tool description', () => {
    const { registry } = setupWithUrl({
      sharedReceipt: {
        ok: true,
        target_session_id: 'cindy://session/shared?device=scoped',
        task_link: 'cindy://session/shared?device=scoped',
        delivery_id: 'delivery-1',
        delivery_state: 'pending',
        wake_kind: 'queued',
      },
    });
    const description = registry.get('send_to_session')!.description;
    expect(description).toContain('[任务标题](sessionUrl)');
    expect(description).toContain('[任务标题](task_link)');
  });

  it('forwards model_group on create, returns it in receipt, and rejects conflicting route overrides', async () => {
    const sendToSession = vi.fn().mockResolvedValue({
      ok: true as const,
      targetSessionId: 'child-mg-1',
      agentKind: 'codex' as const,
      wakeKind: 'created' as const,
      targetTitle: 'MG Task',
      targetLastUserSendAt: null,
      model: 'gpt-6',
      providerId: 'openai',
      modelGroup: 'frontline',
    });
    const registry = new XdtHelperToolRegistry();
    registerSendToSessionTool(registry, {
      getSessionContext: () => ({ agentKind: 'codex', workingDir: '/repo', sessionId: 'parent-1' }),
      sendToSession,
    });

    const created = parse(await registry.call('send_to_session', {
      message: 'Run analysis',
      model_group: 'frontline',
      effort: 'high',
    }));
    expect(sendToSession).toHaveBeenCalledWith(expect.objectContaining({
      dispatcherSessionId: 'parent-1',
      message: 'Run analysis',
      modelGroup: 'frontline',
      effort: 'high',
    }));
    expect(created).toMatchObject({ ok: true, target_session_id: 'child-mg-1', model_group: 'frontline' });

    for (const conflict of [
      { message: 'Run', model_group: 'frontline', model: 'gpt-6' },
      { message: 'Run', model_group: 'frontline', agent_kind: 'codex' },
      { message: 'Run', model_group: 'frontline', provider_id: 'openai' },
      { message: 'Run', model_group: 'frontline', provider_device_id: 'mac-2' },
    ]) {
      const rejected = parse(await registry.call('send_to_session', conflict));
      expect(rejected).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    }
    expect(sendToSession).toHaveBeenCalledTimes(1);
  });

  it('forwards silent=true on local and remote deliveries and rejects silent=true on shared tasks', async () => {
    const { registry, sendToSession, sendToRemoteSession, sendToSharedTask } = setupWithUrl({
      sharedReceipt: {
        ok: true,
        target_session_id: 'cindy://session/shared?device=scoped',
        task_link: 'cindy://session/shared?device=scoped',
        delivery_id: 'delivery-1',
        delivery_state: 'pending',
        wake_kind: 'queued',
      },
    });

    const created = parse(await registry.call('send_to_session', { message: 'Quiet task', silent: true }));
    expect(sendToSession).toHaveBeenLastCalledWith(expect.objectContaining({ message: 'Quiet task', silent: true }));
    expect(created).toMatchObject({ ok: true, silent: true });

    const jumped = parse(await registry.call('send_to_session', { target_session_id: UUID, message: 'Quiet jump', silent: true }));
    expect(sendToSession).toHaveBeenLastCalledWith(expect.objectContaining({ targetSessionId: UUID, silent: true }));
    expect(jumped).toMatchObject({ ok: true, silent: true });

    const remote = parse(await registry.call('send_to_session', { target_session_id: `mac-2::${UUID}`, message: 'Quiet remote', silent: true }));
    expect(sendToRemoteSession).toHaveBeenLastCalledWith(expect.objectContaining({ deviceId: 'mac-2', sessionId: UUID, silent: true }));
    expect(remote).toMatchObject({ ok: true, silent: true });

    const shared = parse(await registry.call('send_to_session', { target_session_id: 'cindy://session/shared?device=scoped', message: 'Quiet shared', silent: true }));
    expect(shared).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
    expect(sendToSharedTask).not.toHaveBeenCalled();
  });

  it('supports delivery="steer" on existing local and remote tasks, maps receipts, and rejects create/shared targets', async () => {
    const sendToSession = vi.fn<SendToSessionCallback>()
      .mockResolvedValueOnce({
        ok: true,
        targetSessionId: UUID,
        agentKind: 'codex',
        wakeKind: 'steered',
        queuedMessageId: 'steer-1',
        targetTitle: 'Active Local',
        targetLastUserSendAt: null,
      })
      .mockResolvedValueOnce({
        ok: true,
        targetSessionId: UUID,
        agentKind: 'codex',
        wakeKind: 'queued',
        queuedMessageId: 'fallback-1',
        steerFallbackReason: 'INPUT_BOUNDARY_BUSY',
        targetTitle: 'Active Local',
        targetLastUserSendAt: null,
      })
      .mockResolvedValueOnce({
        ok: true,
        targetSessionId: UUID,
        agentKind: 'codex',
        wakeKind: 'queued',
        queuedMessageId: 'uncertain-1',
        steerFallbackReason: 'STEER_UNCERTAIN',
        targetTitle: 'Active Local',
        targetLastUserSendAt: null,
      });
    const sendToRemoteSession = vi.fn<SendToRemoteSessionCallback>()
      .mockResolvedValueOnce({
        ok: true,
        agentKind: 'claude-code',
        wakeKind: 'steered',
        queuedMessageId: 'remote-steer-1',
        targetTitle: 'Remote Active',
        targetLastUserSendAt: null,
      })
      .mockResolvedValueOnce({
        ok: true,
        agentKind: 'claude-code',
        wakeKind: 'queued',
        queuedMessageId: 'remote-fallback-1',
        steerFallbackReason: 'STEER_UNSUPPORTED',
        targetTitle: 'Remote Old',
        targetLastUserSendAt: null,
      });
    const sendToSharedTask = vi.fn<NonNullable<SendToSessionDeps['sendToSharedTask']>>();
    const registry = new XdtHelperToolRegistry();
    registerSendToSessionTool(registry, {
      getSessionContext: () => ({ sessionId: 'disp-steer', agentKind: 'claude-code', workingDir: '/repo' }),
      sendToSession,
      sendToRemoteSession,
      sendToSharedTask,
    });

    const createRejected = parse(await registry.call('send_to_session', { message: 'new task', delivery: 'steer' }));
    expect(createRejected).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });

    const sharedRejected = parse(await registry.call('send_to_session', {
      target_session_id: 'cindy://session/shared?device=scoped',
      message: 'redirect shared',
      delivery: 'steer',
    }));
    expect(sharedRejected).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
    expect(sendToSharedTask).not.toHaveBeenCalled();

    const localSteered = parse(await registry.call('send_to_session', {
      target_session_id: UUID,
      message: 'Stop refactoring A, fix B instead',
      delivery: 'steer',
    }));
    expect(sendToSession).toHaveBeenNthCalledWith(1, expect.objectContaining({
      targetSessionId: UUID,
      delivery: 'steer',
    }));
    expect(localSteered).toMatchObject({
      ok: true,
      wake_kind: 'already-active',
      steered: true,
      queued_message_id: 'steer-1',
    });
    expect(localSteered).not.toHaveProperty('steer_fallback_reason');

    const localFallback = parse(await registry.call('send_to_session', {
      target_session_id: UUID,
      message: 'Adjust test filter',
      delivery: 'steer',
    }));
    expect(localFallback).toMatchObject({
      ok: true,
      wake_kind: 'queued',
      queued_message_id: 'fallback-1',
      steer_fallback_reason: 'INPUT_BOUNDARY_BUSY',
    });
    expect(localFallback).not.toHaveProperty('steered');
    expect(localFallback.note).toContain('自动转入队列');

    const localUncertain = parse(await registry.call('send_to_session', {
      target_session_id: UUID,
      message: 'Urgent stop',
      delivery: 'steer',
    }));
    expect(localUncertain).toMatchObject({
      ok: true,
      wake_kind: 'queued',
      queued_message_id: 'uncertain-1',
      steer_fallback_reason: 'STEER_UNCERTAIN',
    });
    expect(localUncertain.note).toContain('暂停队列');

    const remoteSteered = parse(await registry.call('send_to_session', {
      target_session_id: `mac-2::${UUID}`,
      message: 'Switch branch now',
      delivery: 'steer',
    }));
    expect(sendToRemoteSession).toHaveBeenNthCalledWith(1, expect.objectContaining({
      deviceId: 'mac-2',
      sessionId: UUID,
      delivery: 'steer',
    }));
    expect(remoteSteered).toMatchObject({
      ok: true,
      wake_kind: 'already-active',
      steered: true,
      queued_message_id: 'remote-steer-1',
    });

    const remoteFallback = parse(await registry.call('send_to_session', {
      target_session_id: `mac-2::${UUID}`,
      message: 'Switch branch on old host',
      delivery: 'steer',
    }));
    expect(remoteFallback).toMatchObject({
      ok: true,
      wake_kind: 'queued',
      queued_message_id: 'remote-fallback-1',
      steer_fallback_reason: 'STEER_UNSUPPORTED',
    });
    expect(remoteFallback.note).toContain('自动转入队列');
  });

  it('includes queue_position and other_queued_messages on queued receipts when readable, and omits them when out of scope', async () => {
    const queueMessages = [
      {
        queuedMessageId: 'q-prev',
        position: 0,
        source: 'user' as const,
        sourceLabel: null,
        enqueuedAtMs: 1000,
        content: 'earlier user task\nwith details',
        consuming: true,
      },
      {
        queuedMessageId: 'q-new',
        position: 1,
        source: 'session' as const,
        sourceLabel: 'caller-1',
        enqueuedAtMs: 2000,
        content: 'new queued message',
        consuming: false,
      },
    ];
    const listSessionQueue = vi.fn(async () => ({ ok: true as const, messages: queueMessages }));
    const canInspectQueue = vi.fn(async (targetId: string) => targetId !== 'private-target');
    const sendToSession = vi.fn(async (params: { targetSessionId?: string }) => ({
      ok: true as const,
      targetSessionId: params.targetSessionId ?? 'target-1',
      agentKind: 'codex' as const,
      wakeKind: 'queued' as const,
      queuedMessageId: 'q-new',
      targetTitle: 'Target',
      targetLastUserSendAt: null,
    }));
    const sendToRemoteSession = vi.fn(async () => ({
      ok: true as const,
      agentKind: 'codex' as const,
      wakeKind: 'queued' as const,
      queuedMessageId: 'q-new',
      targetTitle: 'Remote Target',
      targetLastUserSendAt: null,
    }));

    const registry = new XdtHelperToolRegistry();
    registerSendToSessionTool(registry, {
      getSessionContext: () => ({ sessionId: 'caller-1', agentKind: 'codex', workingDir: '/repo' }),
      sendToSession,
      sendToRemoteSession,
      listSessionQueue,
      canInspectQueue,
    });

    const localQueued = parse(await registry.call('send_to_session', {
      target_session_id: 'target-1',
      message: 'new queued message',
    }));
    expect(localQueued).toMatchObject({
      ok: true,
      wake_kind: 'queued',
      queued_message_id: 'q-new',
      queue_position: 1,
      queued_count: 2,
      other_queued_messages: [
        {
          queued_message_id: 'q-prev',
          position: 0,
          source: 'user',
          starts: 'earlier user task with details',
          consuming: true,
        },
      ],
    });
    expect(listSessionQueue).toHaveBeenCalledWith('target-1', 'caller-1');

    const remoteQueued = parse(await registry.call('send_to_session', {
      target_session_id: 'studio::r-1',
      message: 'new queued message',
    }));
    expect(remoteQueued).toMatchObject({
      ok: true,
      wake_kind: 'queued',
      queued_message_id: 'q-new',
      queue_position: 1,
      queued_count: 2,
    });
    expect(listSessionQueue).toHaveBeenCalledWith('studio::r-1', 'caller-1');

    listSessionQueue.mockClear();
    const restricted = parse(await registry.call('send_to_session', {
      target_session_id: 'private-target',
      message: 'new queued message',
    }));
    expect(restricted).toMatchObject({
      ok: true,
      wake_kind: 'queued',
      queued_message_id: 'q-new',
    });
    expect(restricted).not.toHaveProperty('queue_position');
    expect(restricted).not.toHaveProperty('other_queued_messages');
    expect(listSessionQueue).not.toHaveBeenCalled();
  });

  it('forwards AbortSignal to sendToSession and rejects pre-aborted calls without side effects', async () => {
    const receivedSignals: Array<AbortSignal | undefined> = [];
    const sendToSession = vi.fn<SendToSessionCallback>(async ({ signal }) => {
      receivedSignals.push(signal);
      return {
        ok: true,
        targetSessionId: 'created-1',
        agentKind: 'codex',
        wakeKind: 'created',
        targetTitle: 'Task',
        targetLastUserSendAt: null,
      };
    });
    const registry = new XdtHelperToolRegistry();
    registerSendToSessionTool(registry, {
      getSessionContext: () => ({ sessionId: 'disp-1', agentKind: 'codex', workingDir: '/repo' }),
      sendToSession,
    });

    const aborted = new AbortController();
    aborted.abort();
    const cancelled = parse(await registry.call('send_to_session', { message: 'hello' }, aborted.signal));
    expect(cancelled).toMatchObject({ ok: false, errorCode: 'REQUEST_CANCELLED' });
    expect(sendToSession).not.toHaveBeenCalled();

    const active = new AbortController();
    const ok = parse(await registry.call('send_to_session', { message: 'hello' }, active.signal));
    expect(ok).toMatchObject({ ok: true, target_session_id: 'created-1' });
    expect(receivedSignals).toEqual([active.signal]);
  });

  it.each([
    ['desk-a', undefined, 1],
    ['local', 'desk-a', 1],
    ['desk-a', 'desk-b', 2],
    ['desk-b', 'desk-c', 2],
  ] as const)('scopes create retries from %s to %s by destination computer', async (first, retry, count) => {
    const registry = new XdtHelperToolRegistry();
    let created = 0;
    const sendToSession = vi.fn<SendToSessionCallback>(async () => ({
      ok: true,
      targetSessionId: `task-${++created}`,
      agentKind: 'claude-code',
      wakeKind: 'created',
      targetTitle: null,
      targetLastUserSendAt: null,
    }));
    registerSendToSessionTool(registry, {
      getSessionContext: () => ({ sessionId: 'disp-a', agentKind: 'claude-code', workingDir: '/repo' }),
      isLocalDevice: device => device === 'desk-a',
      sendToSession,
    });
    const input = { message: 'run', idempotency_key: 'same-task' };
    const create = async (device?: string) =>
      parse(await registry.call('send_to_session', { ...input, device })).target_session_id;
    expect(await create(first)).toBe('task-1');
    expect(await create(retry)).toBe(`task-${count}`);
    expect(sendToSession).toHaveBeenCalledTimes(count);
  });

  it('deduplicates completed create retries by dispatcherSessionId and idempotency_key', async () => {
    let nextId = 1;
    const sendToSession = vi.fn<SendToSessionCallback>(async ({ message }) => ({
      ok: true,
      targetSessionId: `task-${nextId++}`,
      agentKind: 'claude-code',
      wakeKind: message.includes('slow') ? 'provisioning' : 'created',
      ...(message.includes('slow') ? { worktreeStatus: 'provisioning' as const } : {}),
      targetTitle: message,
      targetLastUserSendAt: null,
      worktreePath: message.includes('slow') ? null : `/repo/.wt/task-${nextId - 1}`,
    }));
    const sharedDedup = createSendToSessionCreateDeduplicator();
    const regA = new XdtHelperToolRegistry();
    registerSendToSessionTool(regA, {
      getSessionContext: () => ({ sessionId: 'disp-a', agentKind: 'claude-code', workingDir: '/repo' }),
      sendToSession,
      createDeduplicator: sharedDedup,
    });
    const regAReconnect = new XdtHelperToolRegistry();
    registerSendToSessionTool(regAReconnect, {
      getSessionContext: () => ({ sessionId: 'disp-a', agentKind: 'claude-code', workingDir: '/repo' }),
      sendToSession,
      createDeduplicator: sharedDedup,
    });

    const first = parse(await regA.call('send_to_session', {
      message: 'slow checkout task',
      use_worktree: true,
      idempotency_key: 'idem-create-1',
    }));
    expect(first).toMatchObject({ ok: true, target_session_id: 'task-1', wake_kind: 'provisioning' });

    const retry = parse(await regAReconnect.call('send_to_session', {
      message: 'slow checkout task',
      use_worktree: true,
      idempotency_key: 'idem-create-1',
    }));
    expect(retry).toMatchObject({ ok: true, target_session_id: 'task-1', wake_kind: 'provisioning' });
    expect(sendToSession).toHaveBeenCalledTimes(1);

    const otherKey = parse(await regA.call('send_to_session', {
      message: 'another task',
      idempotency_key: 'idem-create-2',
    }));
    expect(otherKey).toMatchObject({ ok: true, target_session_id: 'task-2', wake_kind: 'created' });

    const noKey1 = parse(await regA.call('send_to_session', { message: 'independent 1' }));
    const noKey2 = parse(await regA.call('send_to_session', { message: 'independent 2' }));
    expect(noKey1.target_session_id).toBe('task-3');
    expect(noKey2.target_session_id).toBe('task-4');
    expect(sendToSession).toHaveBeenCalledTimes(4);
  });

  it('coalesces concurrent in-flight create retries and keeps work alive while another waiter remains', async () => {
    let resolveCreate!: (result: SendResult) => void;
    let capturedSignal: AbortSignal | undefined;
    const sendToSession = vi.fn<SendToSessionCallback>(async ({ signal }) => {
      capturedSignal = signal;
      return new Promise<SendResult>((resolve) => {
        resolveCreate = resolve;
      });
    });
    const registry = new XdtHelperToolRegistry();
    registerSendToSessionTool(registry, {
      getSessionContext: () => ({ sessionId: 'disp-1', agentKind: 'codex', workingDir: '/repo' }),
      sendToSession,
    });

    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = registry.call('send_to_session', {
      message: 'build feature',
      use_worktree: true,
      idempotency_key: 'idem-inflight',
    }, c1.signal);
    const p2 = registry.call('send_to_session', {
      message: 'build feature',
      use_worktree: true,
      idempotency_key: 'idem-inflight',
    }, c2.signal);

    await Promise.resolve();
    expect(sendToSession).toHaveBeenCalledTimes(1);

    c1.abort();
    expect(parse(await p1)).toMatchObject({ ok: false, errorCode: 'REQUEST_CANCELLED' });
    expect(capturedSignal?.aborted).toBe(false);

    resolveCreate({
      ok: true,
      targetSessionId: 'single-task',
      agentKind: 'codex',
      wakeKind: 'created',
      targetTitle: 'build feature',
      targetLastUserSendAt: null,
      worktreePath: '/repo/.wt/single',
    });

    expect(parse(await p2)).toMatchObject({ ok: true, target_session_id: 'single-task', wake_kind: 'created' });
    expect(sendToSession).toHaveBeenCalledTimes(1);

    const p3 = parse(await registry.call('send_to_session', {
      message: 'build feature',
      use_worktree: true,
      idempotency_key: 'idem-inflight',
    }));
    expect(p3).toMatchObject({ ok: true, target_session_id: 'single-task' });
    expect(sendToSession).toHaveBeenCalledTimes(1);
  });

  it('clears in-flight create slot after failure or full abort so subsequent retry succeeds, and isolates callers/scopes', async () => {
    let scope = 'owner-1';
    const sharedDedup = createSendToSessionCreateDeduplicator({ getScopeKey: () => scope });
    let capturedAbortSignal: AbortSignal | undefined;
    let resolveAbortedAttempt!: (result: SendResult) => void;
    let attempt = 0;

    const sendToSession = vi.fn<SendToSessionCallback>(async ({ signal }) => {
      attempt += 1;
      if (attempt === 1) {
        return { ok: false, errorCode: 'WORKTREE_UNAVAILABLE', message: 'bad ref' };
      }
      if (attempt === 2) {
        capturedAbortSignal = signal;
        return new Promise<SendResult>((resolve) => {
          resolveAbortedAttempt = resolve;
        });
      }
      return {
        ok: true,
        targetSessionId: `recovered-${attempt}`,
        agentKind: 'codex',
        wakeKind: 'created',
        targetTitle: 'retry ok',
        targetLastUserSendAt: null,
      };
    });

    const reg1 = new XdtHelperToolRegistry();
    registerSendToSessionTool(reg1, {
      getSessionContext: () => ({ sessionId: 'disp-1', agentKind: 'codex', workingDir: '/repo' }),
      sendToSession,
      createDeduplicator: sharedDedup,
    });
    const reg2 = new XdtHelperToolRegistry();
    registerSendToSessionTool(reg2, {
      getSessionContext: () => ({ sessionId: 'disp-2', agentKind: 'codex', workingDir: '/repo' }),
      sendToSession,
      createDeduplicator: sharedDedup,
    });

    const fail1 = parse(await reg1.call('send_to_session', { message: 'try', idempotency_key: 'idem-recover' }));
    expect(fail1).toMatchObject({ ok: false, errorCode: 'WORKTREE_UNAVAILABLE' });

    const abortCtrl = new AbortController();
    const pendingAbort = reg1.call('send_to_session', { message: 'try', idempotency_key: 'idem-recover' }, abortCtrl.signal);
    await Promise.resolve();
    abortCtrl.abort();
    expect(parse(await pendingAbort)).toMatchObject({ ok: false, errorCode: 'REQUEST_CANCELLED' });
    expect(capturedAbortSignal?.aborted).toBe(true);
    resolveAbortedAttempt({ ok: false, errorCode: 'REQUEST_CANCELLED', message: 'aborted' });

    const ok1 = parse(await reg1.call('send_to_session', { message: 'try', idempotency_key: 'idem-recover' }));
    expect(ok1).toMatchObject({ ok: true, target_session_id: 'recovered-3' });

    const otherDispatcher = parse(await reg2.call('send_to_session', { message: 'try', idempotency_key: 'idem-recover' }));
    expect(otherDispatcher).toMatchObject({ ok: true, target_session_id: 'recovered-4' });

    scope = 'owner-2';
    const otherOwner = parse(await reg1.call('send_to_session', { message: 'try', idempotency_key: 'idem-recover' }));
    expect(otherOwner).toMatchObject({ ok: true, target_session_id: 'recovered-5' });
    expect(sendToSession).toHaveBeenCalledTimes(5);
  });

  it.each([
    [undefined, 'desk-a', 1],
    ['desk-a', 'local', 1],
    [undefined, 'desk-b', 2],
    ['desk-b', 'desk-c', 2],
  ] as const)('matches aborted creates by physical target when retrying %s as %s', async (device, retryDevice, expectedCalls) => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    let calls = 0;
    const sendToSession = vi.fn<SendToSessionCallback>(async () => {
      const id = ++calls;
      await pending;
      return {
        ok: true, targetSessionId: `task-${id}`, agentKind: 'codex', wakeKind: 'created',
        targetTitle: 'deploy', targetLastUserSendAt: null,
      };
    });
    const registry = new XdtHelperToolRegistry();
    registerSendToSessionTool(registry, {
      getSessionContext: () => ({ sessionId: 'disp', agentKind: 'codex', workingDir: '/repo' }),
      isLocalDevice: (id) => id === 'desk-a',
      sendToSession,
    });
    const args = { message: 'deploy', idempotency_key: 'deploy-once' };
    const controller = new AbortController();
    const first = registry.call('send_to_session', { ...args, device }, controller.signal);
    await Promise.resolve();
    expect(sendToSession).toHaveBeenCalledTimes(1);
    controller.abort();
    expect(parse(await first)).toMatchObject({ errorCode: 'REQUEST_CANCELLED' });
    const retry = registry.call('send_to_session', { ...args, device: retryDevice });
    finish();
    expect(parse(await retry)).toMatchObject({ ok: true, target_session_id: `task-${expectedCalls}` });
    expect(sendToSession).toHaveBeenCalledTimes(expectedCalls);
  });

  it('retains the in-flight create slot after full abort until execution settles and reuses late success or recovery receipts', async () => {
    let resolveLateSuccess!: (result: SendResult) => void;
    let resolveLateRecovery!: (result: SendResult) => void;
    let callCount = 0;
    const sendToSession = vi.fn<SendToSessionCallback>(async () => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise<SendResult>((resolve) => {
          resolveLateSuccess = resolve;
        });
      }
      return new Promise<SendResult>((resolve) => {
        resolveLateRecovery = resolve;
      });
    });

    const registry = new XdtHelperToolRegistry();
    registerSendToSessionTool(registry, {
      getSessionContext: () => ({ sessionId: 'disp-late', agentKind: 'codex', workingDir: '/repo' }),
      sendToSession,
      sessionUrl: (id) => `cindy://session/${id}`,
    });

    const c1 = new AbortController();
    const p1 = registry.call('send_to_session', { message: 'deploy', idempotency_key: 'idem-late-ok' }, c1.signal);
    await Promise.resolve();
    c1.abort();
    expect(parse(await p1)).toMatchObject({ ok: false, errorCode: 'REQUEST_CANCELLED' });

    const p2 = registry.call('send_to_session', { message: 'deploy', idempotency_key: 'idem-late-ok' });
    await Promise.resolve();
    expect(sendToSession).toHaveBeenCalledTimes(1);

    resolveLateSuccess({
      ok: true,
      targetSessionId: 'late-task-1',
      agentKind: 'codex',
      wakeKind: 'created',
      targetTitle: 'deploy',
      targetLastUserSendAt: null,
    });
    expect(parse(await p2)).toMatchObject({ ok: true, target_session_id: 'late-task-1' });
    expect(sendToSession).toHaveBeenCalledTimes(1);

    const p3 = parse(await registry.call('send_to_session', { message: 'deploy', idempotency_key: 'idem-late-ok' }));
    expect(p3).toMatchObject({ ok: true, target_session_id: 'late-task-1' });
    expect(sendToSession).toHaveBeenCalledTimes(1);

    const c2 = new AbortController();
    const r1 = registry.call('send_to_session', { message: 'remote deploy', device: 'desk-b', idempotency_key: 'idem-late-rec' }, c2.signal);
    await Promise.resolve();
    c2.abort();
    expect(parse(await r1)).toMatchObject({ ok: false, errorCode: 'REQUEST_CANCELLED' });

    const r2 = registry.call('send_to_session', { message: 'remote deploy', device: 'desk-b', idempotency_key: 'idem-late-rec' });
    await Promise.resolve();
    expect(sendToSession).toHaveBeenCalledTimes(2);

    resolveLateRecovery({
      ok: false,
      errorCode: 'CREATED_NOT_DELIVERED',
      message: 'created but initial message lost',
      recoverySessionId: 'desk-b::late-rec-1',
    });
    expect(parse(await r2)).toMatchObject({
      ok: false,
      errorCode: 'CREATED_NOT_DELIVERED',
      data: { target_session_id: 'desk-b::late-rec-1', sessionUrl: 'cindy://session/desk-b::late-rec-1' },
    });
    expect(sendToSession).toHaveBeenCalledTimes(2);
  });

  it('coalesces waiting retries into a single fresh execution after an aborted attempt settles as cancelled or rejected', async () => {
    let resolveAborted!: (result: SendResult) => void;
    let rejectAborted!: (error: Error) => void;
    let attempt = 0;
    const sendToSession = vi.fn<SendToSessionCallback>(async () => {
      attempt += 1;
      if (attempt === 1) {
        return new Promise<SendResult>((resolve) => {
          resolveAborted = resolve;
        });
      }
      if (attempt === 2) {
        return {
          ok: true,
          targetSessionId: 'fresh-after-cancel',
          agentKind: 'codex',
          wakeKind: 'created',
          targetTitle: 'fresh',
          targetLastUserSendAt: null,
        };
      }
      if (attempt === 3) {
        return new Promise<SendResult>((_resolve, reject) => {
          rejectAborted = reject;
        });
      }
      return {
        ok: true,
        targetSessionId: 'fresh-after-reject',
        agentKind: 'codex',
        wakeKind: 'created',
        targetTitle: 'fresh 2',
        targetLastUserSendAt: null,
      };
    });

    const registry = new XdtHelperToolRegistry();
    registerSendToSessionTool(registry, {
      getSessionContext: () => ({ sessionId: 'disp-retry', agentKind: 'codex', workingDir: '/repo' }),
      sendToSession,
    });

    const c1 = new AbortController();
    const p1 = registry.call('send_to_session', { message: 'task 1', idempotency_key: 'idem-cancel-retry' }, c1.signal);
    await Promise.resolve();
    c1.abort();
    expect(parse(await p1)).toMatchObject({ ok: false, errorCode: 'REQUEST_CANCELLED' });

    const w2 = registry.call('send_to_session', { message: 'task 1', idempotency_key: 'idem-cancel-retry' });
    const w3 = registry.call('send_to_session', { message: 'task 1', idempotency_key: 'idem-cancel-retry' });
    await Promise.resolve();
    expect(sendToSession).toHaveBeenCalledTimes(1);

    resolveAborted({ ok: false, errorCode: 'REQUEST_CANCELLED', message: 'cancelled' });
    const [res2, res3] = await Promise.all([w2, w3]);
    expect(parse(res2)).toMatchObject({ ok: true, target_session_id: 'fresh-after-cancel' });
    expect(parse(res3)).toMatchObject({ ok: true, target_session_id: 'fresh-after-cancel' });
    expect(sendToSession).toHaveBeenCalledTimes(2);

    const c2 = new AbortController();
    const r1 = registry.call('send_to_session', { message: 'task 2', idempotency_key: 'idem-reject-retry' }, c2.signal);
    await Promise.resolve();
    c2.abort();
    expect(parse(await r1)).toMatchObject({ ok: false, errorCode: 'REQUEST_CANCELLED' });

    const r2 = registry.call('send_to_session', { message: 'task 2', idempotency_key: 'idem-reject-retry' });
    await Promise.resolve();
    rejectAborted(new Error('AbortError'));
    expect(parse(await r2)).toMatchObject({ ok: true, target_session_id: 'fresh-after-reject' });
    expect(sendToSession).toHaveBeenCalledTimes(4);
  });

  it('caches uncertain delivery and recovery-session receipts while keeping pre-creation failures retryable', async () => {
    const cacheableCases: Array<{ key: string; result: SendResult; expectedSessionId?: string }> = [
      {
        key: 'idem-created-not-delivered',
        result: { ok: false, errorCode: 'CREATED_NOT_DELIVERED', message: 'created', recoverySessionId: 'desk-b::rec-1' },
        expectedSessionId: 'desk-b::rec-1',
      },
      {
        key: 'idem-delivery-unknown-rec',
        result: { ok: false, errorCode: 'DELIVERY_UNKNOWN', message: 'unknown', recoverySessionId: 'desk-b::rec-2' },
        expectedSessionId: 'desk-b::rec-2',
      },
      {
        key: 'idem-permission-denied-rec',
        result: { ok: false, errorCode: 'PERMISSION_DENIED', message: 'created then denied', recoverySessionId: 'local-rec-3' },
        expectedSessionId: 'local-rec-3',
      },
      {
        key: 'idem-delivery-unknown-bare',
        result: { ok: false, errorCode: 'DELIVERY_UNKNOWN', message: 'unknown without id' },
      },
      {
        key: 'idem-created-not-delivered-bare',
        result: { ok: false, errorCode: 'CREATED_NOT_DELIVERED', message: 'created without id' },
      },
    ];

    for (const testCase of cacheableCases) {
      const sendToSession = vi.fn<SendToSessionCallback>(async () => testCase.result);
      const registry = new XdtHelperToolRegistry();
      registerSendToSessionTool(registry, {
        getSessionContext: () => ({ sessionId: 'disp-cache', agentKind: 'codex', workingDir: '/repo' }),
        sendToSession,
        sessionUrl: (id) => `cindy://session/${id}`,
      });

      const first = parse(await registry.call('send_to_session', { message: 'run', device: 'desk-b', idempotency_key: testCase.key }));
      const second = parse(await registry.call('send_to_session', { message: 'run', device: 'desk-b', idempotency_key: testCase.key }));
      expect(sendToSession).toHaveBeenCalledTimes(1);
      expect(second).toEqual(first);
      expect(second.errorCode).toBe(testCase.result.ok ? undefined : testCase.result.errorCode);
      if (testCase.expectedSessionId) {
        expect(second.data).toMatchObject({
          target_session_id: testCase.expectedSessionId,
          sessionUrl: `cindy://session/${testCase.expectedSessionId}`,
        });
      }
    }

    const retryableCodes = [
      'HOST_NOT_READY',
      'REMOTE_UNAVAILABLE',
      'PROVIDER_ROUTE_UNAVAILABLE',
      'INVALID_ARGS',
      'WORKTREE_UNAVAILABLE',
      'PERMISSION_DENIED',
      'REQUEST_CANCELLED',
    ] as const;

    for (const errorCode of retryableCodes) {
      let attempt = 0;
      const sendToSession = vi.fn<SendToSessionCallback>(async () => {
        attempt += 1;
        if (attempt === 1) {
          return { ok: false, errorCode, message: `failed ${errorCode}` };
        }
        return {
          ok: true,
          targetSessionId: `ok-after-${errorCode}`,
          agentKind: 'codex',
          wakeKind: 'created',
          targetTitle: 'recovered',
          targetLastUserSendAt: null,
        };
      });
      const registry = new XdtHelperToolRegistry();
      registerSendToSessionTool(registry, {
        getSessionContext: () => ({ sessionId: 'disp-retryable', agentKind: 'codex', workingDir: '/repo' }),
        sendToSession,
      });

      const first = parse(await registry.call('send_to_session', { message: 'run', idempotency_key: `idem-${errorCode}` }));
      expect(first).toMatchObject({ ok: false, errorCode });
      const second = parse(await registry.call('send_to_session', { message: 'run', idempotency_key: `idem-${errorCode}` }));
      expect(second).toMatchObject({ ok: true, target_session_id: `ok-after-${errorCode}` });
      expect(sendToSession).toHaveBeenCalledTimes(2);
    }
  });

  it('isolates clear() generations, detaches abort listeners on hung creates, guards same-tick aborts, and handles NaN limits', async () => {
    type SimpleResult = { ok: boolean; id?: string };
    const dedup = createSendToSessionCreateDeduplicator({ ttlMs: Number.NaN, maxEntries: Number.NaN });
    let resolveFirst!: (value: SimpleResult) => void;
    let resolveSecond!: (value: SimpleResult) => void;

    const p1 = dedup.run<SimpleResult>({
      callerKey: 'c1',
      idempotencyKey: 'k-gen',
      execute: () => new Promise<SimpleResult>((resolve) => { resolveFirst = resolve; }),
      cancelledResult: () => ({ ok: false }),
    });
    await Promise.resolve();

    dedup.clear();

    const p2 = dedup.run<SimpleResult>({
      callerKey: 'c1',
      idempotencyKey: 'k-gen',
      execute: () => new Promise<SimpleResult>((resolve) => { resolveSecond = resolve; }),
      cancelledResult: () => ({ ok: false }),
    });
    await Promise.resolve();

    resolveFirst({ ok: true, id: 'stale-1' });
    expect(await p1).toEqual({ ok: true, id: 'stale-1' });

    const p2Coalesced = dedup.run<SimpleResult>({
      callerKey: 'c1',
      idempotencyKey: 'k-gen',
      execute: async () => ({ ok: true, id: 'unexpected-3' }),
      cancelledResult: () => ({ ok: false }),
    });
    resolveSecond({ ok: true, id: 'fresh-2' });
    expect(await p2).toEqual({ ok: true, id: 'fresh-2' });
    expect(await p2Coalesced).toEqual({ ok: true, id: 'fresh-2' });

    const cached = await dedup.run<SimpleResult>({
      callerKey: 'c1',
      idempotencyKey: 'k-gen',
      execute: async () => ({ ok: true, id: 'unexpected-4' }),
      cancelledResult: () => ({ ok: false }),
    });
    expect(cached).toEqual({ ok: true, id: 'fresh-2' });

    const sameTickCtrl = new AbortController();
    const sameTickExec = vi.fn(async (): Promise<SimpleResult> => ({ ok: true, id: 'never' }));
    const sameTickPromise = dedup.run<SimpleResult>({
      callerKey: 'c1',
      idempotencyKey: 'k-same-tick',
      signal: sameTickCtrl.signal,
      execute: sameTickExec,
      cancelledResult: () => ({ ok: false }),
    });
    sameTickCtrl.abort();
    expect(await sameTickPromise).toEqual({ ok: false });
    await Promise.resolve();
    expect(sameTickExec).not.toHaveBeenCalled();

    const hungCtrl1 = new AbortController();
    const hungP1 = dedup.run<SimpleResult>({
      callerKey: 'c1',
      idempotencyKey: 'k-hung',
      signal: hungCtrl1.signal,
      execute: () => new Promise<SimpleResult>(() => undefined),
      cancelledResult: () => ({ ok: false }),
    });
    await Promise.resolve();
    hungCtrl1.abort();
    expect(await hungP1).toEqual({ ok: false });

    const hungCtrl2 = new AbortController();
    const hungP2 = dedup.run<SimpleResult>({
      callerKey: 'c1',
      idempotencyKey: 'k-hung',
      signal: hungCtrl2.signal,
      execute: async () => ({ ok: true, id: 'never' }),
      cancelledResult: () => ({ ok: false }),
    });
    hungCtrl2.abort();
    expect(await hungP2).toEqual({ ok: false });

    const settleCtrl = new AbortController();
    const removeSpy = vi.spyOn(settleCtrl.signal, 'removeEventListener');
    const settled = await dedup.run<SimpleResult>({
      callerKey: 'c1',
      idempotencyKey: 'k-listener-cleanup',
      signal: settleCtrl.signal,
      execute: async () => ({ ok: true, id: 'clean-1' }),
      cancelledResult: () => ({ ok: false }),
    });
    expect(settled).toEqual({ ok: true, id: 'clean-1' });
    expect(removeSpy).toHaveBeenCalledTimes(1);
    dedup.clear();
  });
});

describe('silence_current_turn & notify_current_turn', () => {
  it('说明何时可以静默整轮，以及静默后发现最终交付时如何恢复提醒', () => {
    const registry = new XdtHelperToolRegistry();
    registerTurnNotificationTools(registry, {
      getSessionContext: () => ({ agentKind: 'codex', workingDir: '/repo' }),
      setCurrentTurnNotification: vi.fn(),
    });

    const description = registry.get('silence_current_turn')!.description;
    expect(description).toContain('仅在本轮即将结束且已确认整轮结果无需用户关注时调用');
    expect(description).toMatch(/静默后.*用户等待的最终交付或其他需要用户关注的结果.*本轮结束前调用 notify_current_turn 恢复提醒/);
  });

  it('switches the active calling session turn between silent and notify and enforces caller ownership', async () => {
    let ctx: { sessionId?: string; hostCaller?: { kind: 'plugin'; pluginId: string; dataOwnerId: string; ownerGeneration: number } } = { sessionId: 'sess-live' };
    const setCurrentTurnNotification = vi.fn(({ sessionId, mode }: { sessionId: string; mode: 'silent' | 'notify' }) =>
      sessionId === 'sess-live'
        ? { ok: true as const, sessionId, mode }
        : { ok: false as const, errorCode: 'NOT_FOUND' as const, message: 'No active turn' },
    );
    const registry = new XdtHelperToolRegistry();
    registerTurnNotificationTools(registry, {
      getSessionContext: () => ({ agentKind: 'codex', workingDir: '/repo', ...ctx }),
      setCurrentTurnNotification,
    });

    expect(parse(await registry.call('silence_current_turn', {}))).toEqual({
      ok: true,
      session_id: 'sess-live',
      mode: 'silent',
      silenced: true,
    });
    expect(parse(await registry.call('notify_current_turn', {}))).toEqual({
      ok: true,
      session_id: 'sess-live',
      mode: 'notify',
      notified: true,
    });
    expect(setCurrentTurnNotification).toHaveBeenNthCalledWith(1, { sessionId: 'sess-live', mode: 'silent' });
    expect(setCurrentTurnNotification).toHaveBeenNthCalledWith(2, { sessionId: 'sess-live', mode: 'notify' });

    ctx = { sessionId: 'sess-idle' };
    expect(parse(await registry.call('silence_current_turn', {}))).toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });

    ctx = {};
    expect(parse(await registry.call('silence_current_turn', {}))).toMatchObject({ ok: false, errorCode: 'NO_SESSION_CONTEXT' });

    ctx = { hostCaller: { kind: 'plugin', pluginId: 'p1', dataOwnerId: 'owner', ownerGeneration: 1 } };
    expect(parse(await registry.call('notify_current_turn', {}))).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
  });
});
