/**
 * #14881：托管目录缺失时，探针必须按登录-shell PATH 识别用户自装（mise/nvm/包管理器）。
 * 复现基线：colima + mise/node24 三引擎，交互 shell 可执行、托管探针 NOT_INSTALLED。
 * 这里把真实探针脚本抽出来在本地 bash 跑（stub PATH + 空 HOME），断言 PATH_READY。
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdtempSync, writeFileSync, chmodSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { probeRemoteAgent } from '../installer.js';

const SOURCE = readFileSync(path.resolve(__dirname, '../installer.ts'), 'utf8');
const BOOTSTRAP_SOURCE = readFileSync(path.resolve(__dirname, '../bootstrap-script.ts'), 'utf8');

function rawConst(source: string, marker: string): string {
  const start = source.indexOf(marker);
  expect(start).toBeGreaterThan(-1);
  const tick = source.indexOf('String.raw`', start);
  const end = source.indexOf('\n`;', tick);
  return source.slice(tick + 'String.raw`'.length, end).replace(/\$\{'\$'\}/g, '$');
}

function extractScript(marker: string): string {
  // 源码用 ${'$'} 转义模板串里的 $;插值_const_ 展开成真实 shell 片段后再跑 bash。
  return rawConst(SOURCE, marker)
    .replace('${PROBE_BUNDLED_NODE_SH}', rawConst(BOOTSTRAP_SOURCE, 'export const PROBE_BUNDLED_NODE_SH'))
    .replace('${VERIFY_CODEX_LAYOUT_SH}', rawConst(BOOTSTRAP_SOURCE, 'export const VERIFY_CODEX_LAYOUT_SH'));
}

function stubEnv(binName: string): { home: string; binDir: string } {
  const home = mkdtempSync(path.join(tmpdir(), 'probe-home-'));
  const binDir = mkdtempSync(path.join(tmpdir(), 'probe-bin-'));
  const stub = path.join(binDir, binName);
  writeFileSync(stub, `#!/usr/bin/env bash\necho "${binName} 9.9.9"\n`);
  chmodSync(stub, 0o755);
  // 模拟 mise/nvm:登录 profile 把 shims 加进 PATH(bash -l 会重置继承的 PATH)。
  writeFileSync(path.join(home, '.profile'), `export PATH="${binDir}:$PATH"\n`);
  return { home, binDir };
}

function runProbe(script: string, args: string[], home: string, binDir: string): string {
  return execFileSync('bash', ['-l', '-s', '--', ...args], {
    input: script,
    encoding: 'utf8',
    env: { ...process.env, HOME: home, PATH: `${binDir}:/usr/bin:/bin` },
  });
}

// 探针脚本是 POSIX bash;Windows runner 无 bash,跳过(远端目标本就是 Linux/macOS)。
const itPosix = process.platform === 'win32' ? it.skip : it;

describe('#14881 探针 PATH 识别', () => {
  itPosix('codex：托管缺失但 PATH 有用户自装 → PATH_READY + 二进制路径', () => {
    const { home, binDir } = stubEnv('codex');
    const script = extractScript('const probeScript = String.raw`');
    const out = runProbe(script, ['codex', 'v1', '9.9.9', '9.9.9'], home, binDir);
    expect(out).toContain(`PATH_READY ${path.join(binDir, 'codex')} codex 9.9.9`);
    expect(out).not.toContain('NOT_INSTALLED');
  });

  itPosix('claude：托管缺失但 PATH 有用户自装 → PATH_READY', () => {
    const { home, binDir } = stubEnv('claude');
    const script = extractScript('const probeScript = String.raw`');
    const out = runProbe(script, ['claude-code', 'v1', '9.9.9', '9.9.9'], home, binDir);
    expect(out).toContain(`PATH_READY ${path.join(binDir, 'claude')} claude 9.9.9`);
  });

  itPosix('pi：托管缺失但 PATH 有用户自装 → PATH_READY', () => {
    const { home, binDir } = stubEnv('pi');
    const script = extractScript('const PI_PROBE_SH = String.raw`');
    const out = runProbe(script, ['v1', '9.9.9'], home, binDir);
    expect(out).toContain(`PATH_READY ${path.join(binDir, 'pi')} pi 9.9.9`);
  });

  itPosix('PATH 也没有时仍 NOT_INSTALLED（不谎报）', () => {
    const home = mkdtempSync(path.join(tmpdir(), 'probe-home-'));
    const emptyBin = mkdtempSync(path.join(tmpdir(), 'probe-empty-'));
    const script = extractScript('const probeScript = String.raw`');
    const out = runProbe(script, ['codex', 'v1', '9.9.9', '9.9.9'], home, emptyBin);
    expect(out).toContain('NOT_INSTALLED');
  });

  it('probeRemoteAgent 解析 PATH_READY → installed + fromPath + binaryPath', async () => {
    const host = {
      exec: async () => ({ stdout: 'PATH_READY /home/u/.local/share/mise/shims/codex codex 0.99.0\n', stderr: '', exitCode: 0 }),
    } as never;
    const probe = await probeRemoteAgent(host, 'codex');
    expect(probe.installed).toBe(true);
    expect(probe.fromPath).toBe(true);
    expect(probe.binaryPath).toBe('/home/u/.local/share/mise/shims/codex');
    expect(probe.installedVersion).toBe('codex 0.99.0');
  });

  it('托管 READY 仍 fromPath=false（不混淆来源）', async () => {
    const host = {
      exec: async () => ({ stdout: 'READY 0.99.0\n', stderr: '', exitCode: 0 }),
    } as never;
    const probe = await probeRemoteAgent(host, 'codex');
    expect(probe.installed).toBe(true);
    expect(probe.fromPath).toBe(false);
  });

  itPosix('托管 sentinel 在场(即使版本/布局不符)时不走 PATH 兜底,交给升级路径', () => {
    const { home, binDir } = stubEnv('codex');
    mkdirSync(path.join(home, '.xdt-server', 'v1'), { recursive: true });
    writeFileSync(path.join(home, '.xdt-server', 'v1', '.installed-codex'), '');
    const script = extractScript('const probeScript = String.raw`');
    const out = runProbe(script, ['codex', 'v1', '9.9.9', '9.9.9'], home, binDir);
    expect(out).toContain('NOT_INSTALLED');
    expect(out).not.toContain('PATH_READY');
  });
});
