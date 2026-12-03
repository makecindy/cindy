/**
 * #14881 单测层：PATH_READY 解析（不启动外部进程）。
 * 脚本执行用例在 probePathFallback.e2e.test.ts（专用层 + 临时目录清理）。
 */
import { describe, expect, it } from 'vitest';

import { probeRemoteAgent } from '../installer.js';

describe('#14881 PATH_READY 解析', () => {
  it('probeRemoteAgent 解析 PATH_READY → installed + fromPath + binaryPath', async () => {
    const host = {
      exec: async () => ({ stdout: 'PATH_READY /home/u/.local/share/mise/shims/claude\tclaude 0.99.0\n', stderr: '', exitCode: 0 }),
    } as never;
    const probe = await probeRemoteAgent(host, 'claude-code');
    expect(probe.installed).toBe(true);
    expect(probe.fromPath).toBe(true);
    expect(probe.binaryPath).toBe('/home/u/.local/share/mise/shims/claude');
    expect(probe.installedVersion).toBe('claude 0.99.0');
  });

  it('路径含空格时不被截断（TAB 分隔）', async () => {
    const host = {
      exec: async () => ({ stdout: 'PATH_READY /Users/me/My Tools/bin/claude\t2.1.335 (Claude Code)\n', stderr: '', exitCode: 0 }),
    } as never;
    const probe = await probeRemoteAgent(host, 'claude-code');
    expect(probe.binaryPath).toBe('/Users/me/My Tools/bin/claude');
    expect(probe.installedVersion).toBe('2.1.335 (Claude Code)');
  });

  it('托管 READY 仍 fromPath=false（不混淆来源）', async () => {
    const host = {
      exec: async () => ({ stdout: 'READY 0.99.0\n', stderr: '', exitCode: 0 }),
    } as never;
    const probe = await probeRemoteAgent(host, 'claude-code');
    expect(probe.installed).toBe(true);
    expect(probe.fromPath).toBe(false);
  });
});