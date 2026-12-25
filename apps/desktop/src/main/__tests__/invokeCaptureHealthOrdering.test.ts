import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const bootstrapSource = readFileSync(resolve(__dirname, '..', 'bootstrap-electron.ts'), 'utf8');

describe('invoke-capture health check ordering', () => {
  it('只调用一次 assertCaptureHealthy(移除了线性段的早调用)', () => {
    const calls = bootstrapSource.match(/assertCaptureHealthy\(\)/g) ?? [];
    expect(calls).toHaveLength(1);
  });

  it('assertCaptureHealthy 在 registerMakerCoreIpc 之后(maker:create-session/send 注册后才自检)', () => {
    const makerReg = bootstrapSource.indexOf('registerMakerCoreIpc(');
    const healthCheck = bootstrapSource.indexOf('assertCaptureHealthy()');
    expect(makerReg).toBeGreaterThanOrEqual(0);
    expect(healthCheck).toBeGreaterThan(makerReg);
  });

  it('自检与 makerIpcsRegistered 同段(splash 后延迟注册块内)', () => {
    const healthCheck = bootstrapSource.indexOf('assertCaptureHealthy()');
    const flag = bootstrapSource.lastIndexOf('makerIpcsRegistered = true', healthCheck);
    expect(flag).toBeGreaterThanOrEqual(0);
    expect(healthCheck).toBeGreaterThan(flag);
    expect(healthCheck - flag).toBeLessThan(600);
  });
});
