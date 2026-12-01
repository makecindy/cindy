import { describe, it, expect, vi } from 'vitest';
import { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry';
import { registerSessionTagTools } from '../xdt-helper/session_tags';
import type { TaskTagRequest, TaskTagResult } from '@cindy/maker-shared';
import type { LiziMcpSessionContext } from '../types';
const parse = (r: any) => JSON.parse(r.content[0].text);
describe('task label tools', () => {
  function setup(context: Partial<LiziMcpSessionContext> = { sessionId: 'a' }) {
    const registry = new XdtHelperToolRegistry();
    const execute = vi.fn(async (_caller: string | undefined, request: TaskTagRequest): Promise<TaskTagResult> => ({
      tags: [],
      sessions: [],
      ...(request.action === 'previewDelete'
        ? { deletion: { tagId: request.tagId, revision: 3, count: 2 } }
        : {}),
    }));
    registerSessionTagTools(registry, {
      getSessionContext: () => ({
        agentKind: 'codex',
        workingDir: '/tmp/task-tags-test',
        ...context,
      }),
      execute,
    });
    return {
      registry,
      execute,
      setCaller: (v: string) => {
        context.sessionId = v;
      },
      call: async (name: string, args: object) => parse(await registry.call(name, args)),
    };
  }
  it('defaults to current task, retains explicit bounded targets and rejects missing context', async () => {
    const h = setup();
    await h.call('add_task_tags', { tag_ids: ['red'] });
    expect(h.execute).toHaveBeenLastCalledWith('a', {
      action: 'attach',
      sessionIds: ['a'],
      tagIds: ['red'],
    });
    await h.call('remove_task_tags', { session_ids: ['b'], tag_ids: ['red'] });
    expect(h.execute).toHaveBeenLastCalledWith('a', {
      action: 'detach',
      sessionIds: ['b'],
      tagIds: ['red'],
    });
    h.setCaller('');
    const r = await h.call('list_task_tags', {});
    expect(r).toMatchObject({ errorCode: 'NO_SESSION_CONTEXT', data: { hint: 'No current Cindy task' } });
  });
  it('passes complete reorder and concurrency preconditions to the owner', async () => {
    const h = setup();
    await h.call('reorder_task_tags', {
      tag_ids: ['blue', 'red'],
      expected_order: ['red', 'blue'],
    });
    expect(h.execute).toHaveBeenLastCalledWith('a', {
      action: 'reorder',
      tagIds: ['blue', 'red'],
      expectedOrder: ['red', 'blue'],
    });
  });
  it("distinguishes an explicit canonical rename from recoloring", async () => {
    const h = setup();
    await h.call("update_task_tag", {
      tag_id: "preset:work",
      revision: 1,
      name: "Work",
    });
    expect(h.execute).toHaveBeenLastCalledWith(
      "a",
      expect.objectContaining({ name: "Work", nameCustomized: true }),
    );
    await h.call("update_task_tag", {
      tag_id: "preset:work",
      revision: 2,
      color: "blue",
    });
    expect(h.execute).toHaveBeenLastCalledWith(
      "a",
      expect.objectContaining({ name: undefined, nameCustomized: undefined }),
    );
  });
  it('requires a signed caller-bound delete preview and passes concurrency preconditions', async () => {
    const h = setup();
    const preview = await h.call('delete_task_tag', { tag_id: 'red' });
    const token = preview.confirmation_token ?? preview.data?.confirmation_token;
    expect(typeof token).toBe('string');
    h.setCaller('b');
    expect(
      (
        await h.call('delete_task_tag', {
          tag_id: 'red',
          confirmation_token: token,
        })
      ).errorCode,
    ).toBe('INVALID_CONFIRMATION');
    h.setCaller('a');
    await h.call('delete_task_tag', {
      tag_id: 'red',
      confirmation_token: token,
    });
    expect(h.execute).toHaveBeenLastCalledWith('a', {
      action: 'delete',
      tagId: 'red',
      revision: 3,
      expectedCount: 2,
    });
    expect(
      (
        await h.call('delete_task_tag', {
          tag_id: 'blue',
          confirmation_token: token,
        })
      ).errorCode,
    ).toBe('INVALID_CONFIRMATION');
  });

  // Unit: the actual tool registry applies the host-supplied plugin identity.
  // Task-scoped UI tests cannot catch omitted targets or a stale owner preview.
  it('requires explicit plugin targets and binds a delete preview to its plugin and owner', async () => {
    const caller = { kind: 'plugin' as const, pluginId: 'labels', dataOwnerId: 'owner', ownerGeneration: 1 };
    const context = { hostCaller: caller };
    const h = setup(context);
    for (const [name, args] of [
      ['get_task_tags', {}], ['add_task_tags', { tag_ids: ['red'] }], ['remove_task_tags', { tag_ids: ['red'] }],
    ] as const) {
      expect(await h.call(name, args)).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    }
    expect(h.execute).not.toHaveBeenCalled();
    expect(await h.call('add_task_tags', { session_ids: ['a'], tag_ids: ['red'] })).toMatchObject({ ok: true });
    expect(h.execute).toHaveBeenLastCalledWith(undefined, { action: 'attach', sessionIds: ['a'], tagIds: ['red'] });

    const { confirmation_token } = await h.call('delete_task_tag', { tag_id: 'red' });
    const confirm = () => h.call('delete_task_tag', { tag_id: 'red', confirmation_token });
    for (const change of [{ pluginId: 'other' }, { dataOwnerId: 'other-owner' }, { ownerGeneration: 2 }]) {
      context.hostCaller = { ...caller, ...change };
      expect(await confirm()).toMatchObject({ ok: false, errorCode: 'INVALID_CONFIRMATION' });
    }
    expect(h.execute).toHaveBeenCalledTimes(2);
    context.hostCaller = caller;
    expect(await confirm()).toMatchObject({ ok: true });
  });

  it('unwraps the XML-style {item:[...]} folded tag id arrays', async () => {
    // glm 兼容层把数组参数序列化成 <item> 重复标签(images/queued_message_ids 同病)。
    const h = setup();
    await h.call('add_task_tags', { tag_ids: { item: ['red', 'blue'] } });
    expect(h.execute).toHaveBeenLastCalledWith('a', {
      action: 'attach',
      sessionIds: ['a'],
      tagIds: ['red', 'blue'],
    });
  });
});
