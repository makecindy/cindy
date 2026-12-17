import * as http from 'node:http';
import { describe, expect, it } from 'vitest';

import { findPortOwnerPids, killPortOwner, reclaimLoopbackPort } from '../portReclaim.js';

const strictPlatform = process.platform === 'win32' || process.platform === 'darwin';

const PORT_ATTEMPTS = 5;

async function listenLoopback(srv: http.Server): Promise<number> {
  return new Promise<number>((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      resolve(typeof addr === 'object' && addr ? addr.port : 0);
    });
  });
}

describe('portReclaim', () => {
  it('findPortOwnerPids:自家 127.0.0.1 监听的端口查出本进程 PID', async () => {
    const srv = http.createServer();
    const port = await listenLoopback(srv);
    try {
      const pids = await findPortOwnerPids(port);
      if (strictPlatform) {
        expect(pids).toContain(process.pid);
      } else {
        expect(pids.length === 0 || pids.includes(process.pid)).toBe(true);
      }
    } finally {
      await new Promise((r) => srv.close(r));
    }
  });

  it('findPortOwnerPids:空闲端口返回空数组', async () => {
    for (let attempt = 1; attempt <= PORT_ATTEMPTS; attempt += 1) {
      const srv = http.createServer();
      const port = await listenLoopback(srv);
      await new Promise((r) => srv.close(r));
      const pids = await findPortOwnerPids(port);
      if (pids.length === 0) return;
      if (attempt === PORT_ATTEMPTS) expect(pids).toEqual([]);
    }
  });

  it('findPortOwnerPids:只认挡路地址——绑非环回 IP 的监听不列为候选(不误杀)', async () => {
    const os = await import('node:os');
    const lanAddr = Object.values(os.networkInterfaces())
      .flat()
      .find((i) => i && i.family === 'IPv4' && !i.internal)?.address;
    if (!lanAddr) return;
    for (let attempt = 1; attempt <= PORT_ATTEMPTS; attempt += 1) {
      const srv = http.createServer();
      const port = await new Promise<number>((resolve, reject) => {
        srv.on('error', reject);
        srv.listen(0, lanAddr, () => {
          const addr = srv.address();
          resolve(typeof addr === 'object' && addr ? addr.port : 0);
        });
      }).catch(() => 0);
      if (port === 0) return;
      try {
        const pids = await findPortOwnerPids(port);
        if (pids.length === 0) return;
        if (attempt === PORT_ATTEMPTS) expect(pids).toEqual([]);
      } finally {
        await new Promise((r) => srv.close(r));
      }
    }
  });

  it('killPortOwner:拒杀本进程 / 系统 PID / 非法 PID', async () => {
    await expect(killPortOwner(process.pid)).resolves.toBe(false);
    await expect(killPortOwner(0)).resolves.toBe(false);
    await expect(killPortOwner(4)).resolves.toBe(false);
    await expect(killPortOwner(-1)).resolves.toBe(false);
    await expect(killPortOwner(2.5)).resolves.toBe(false);
  });

  it('reclaimLoopbackPort:占用者是本进程时拒绝回收(护栏),端口空闲时放行重试', async () => {
    for (let attempt = 1; attempt <= PORT_ATTEMPTS; attempt += 1) {
      const srv = http.createServer();
      const port = await listenLoopback(srv);
      try {
        if (strictPlatform) {
          await expect(reclaimLoopbackPort(port)).resolves.toBe(false);
        }
      } finally {
        await new Promise((r) => srv.close(r));
      }
      const reclaimed = await reclaimLoopbackPort(port);
      if (reclaimed) return;
      if (attempt === PORT_ATTEMPTS) expect(reclaimed).toBe(true);
    }
  });
});
