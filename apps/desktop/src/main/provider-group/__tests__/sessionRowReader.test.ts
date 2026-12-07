/**
 * 测试价值
 * - 生产入口：register.ts 装配给供应商组服务的任务记录读取器(providerGroupSessionRowReader + 真实的
 *   getDbClient)。
 * - 依据／缺口(4G-6b r2 P2)：切号或卸载数据库时 getDbClient 同步抛「DbClient not ready」。服务的两处调用
 *   (发送前等远端组、换机后核对路线)都靠 .catch(() => null) 回退；读取器若同步抛错就绕过回退直接失败。
 * - 最小失败输入：数据库未就绪时读一次。
 * - tier：单元，进程内，不碰文件与网络。
 */
import { afterEach, describe, expect, it } from 'vitest';

import type { DbClient } from '../../localDb/client/DbClient.js';
import { clearCurrentDbClient, getDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import { providerGroupSessionRowReader } from '../sessionGroupCore.js';

afterEach(() => { clearCurrentDbClient(); });

describe('provider group session row reader', () => {
  it('turns a database that is not ready into a rejection the callers fall back from, and reads the current one later', async () => {
    const read = providerGroupSessionRowReader(() => getDbClient().drizzle);
    let pending: Promise<unknown> | undefined;
    expect(() => { pending = read('s-gone'); }).not.toThrow();
    await expect(pending).rejects.toThrow('DbClient not ready');
    await expect(read('s-gone').catch(() => null)).resolves.toBeNull();

    const queried: string[] = [];
    const drizzle = {
      select: () => ({ from: () => ({ where: () => ({ limit: async () => { queried.push('select'); return []; } }) }) }),
    } as unknown as DbClient['drizzle'];
    setCurrentDbClient({ drizzle } as unknown as DbClient, 'synthetic-owner');
    await expect(read('s-gone')).resolves.toBeNull();
    expect(queried).toEqual(['select']);
  });
});
