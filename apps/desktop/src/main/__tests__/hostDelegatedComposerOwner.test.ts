/*
 * 测试价值
 * - 生产入口与可观察结果：registerHostDelegatedIpc 注册的 ghosts:composer-list 代理；请求体带上
 *   权威 ownerId/ownerGeneration，响应交付前复核 owner，切号后拒绝旧回复。
 * - Bug／规则依据：4B-4 复审 P1-3——A 的列表已就绪、交付前切到 B 时，原调用仍返回 A 的插件。
 * - 现有覆盖缺口：hostDelegation.test.ts 未覆盖 composer-list 的账号绑定。
 * - 最小失败输入：请求在途时 owner 从 A 切到 B。
 * - tier：unit（进程内假 client 与假 ipcMain）。
 */
import { describe, expect, it, vi } from 'vitest';

import { registerHostDelegatedIpc } from '../host-delegation.js';

describe('ghosts:composer-list owner binding', () => {
  it('sends the authoritative owner and refuses a reply that lands after a switch', async () => {
    let owner = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const bodies: unknown[] = [];
    const client = {
      request: async (_path: string, body: unknown) => {
        bodies.push(body);
        await gate;
        return [{ ghostId: 'plugin-a' }];
      },
    };
    let handler!: (event: unknown, ...args: unknown[]) => unknown;
    registerHostDelegatedIpc({
      client: client as never,
      assertTrusted: () => {},
      readOwner: () => owner,
      ipcMain: {
        handle(channel: string, listener: (event: never, ...args: unknown[]) => unknown) {
          if (channel === 'ghosts:composer-list') handler = listener as never;
        },
        removeHandler: () => {},
      },
    });
    const pending = handler({}, '/repo');
    await vi.waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toEqual({ workingDir: '/repo', ownerId: 'owner-a', ownerGeneration: 1 });
    owner = { dataOwnerId: 'owner-b', ownerGeneration: 2 };
    release();
    await expect(pending).rejects.toMatchObject({ code: 'OWNER_CHANGED' });
  });
});
