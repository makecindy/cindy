/**
 * #14881 外部进程层：把真实探针脚本抽出来在本地 bash -l 跑（与生产同命令形）。
 * 空 HOME + mise 式 ~/.profile 注入 stub PATH；结束清理临时目录。
 * codex 故意不认 PATH（daemon 链要求隔离 CODEX_HOME 托管布局），断言 NOT_INSTALLED。
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdtempSync, writeFileSync, chmodSync, mkdirSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const SOURCE = readFileSync(path.resolve(__dirname, '../installer.ts'), 'utf8');
const BOOTSTRAP_SOURCE = readFileSync(path.resolve(__dirname, '../bootstrap-script.ts'), 'utf8');

const created: string[] = [];
afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function rawConst(source: string, marker: string): string {
  const start = source.indexOf(marker);
  expect(start).toBeGreaterThan(-1);
  const tick = source.indexOf('String.raw`', start);
  const end = source.indexOf('\n`;', tick);
  return source.slice(tick + 'String.raw`'.length, end).replace(/\$\{'\$'\}/g, '$');
}

function extractScript(marker: string): string {
  return rawConst(SOURCE, marker)
    .replace('${PROBE_BUNDLED_NODE_SH}', rawConst(BOOTSTRAP_SOURCE, 'export const PROBE_BUNDLED_NODE_SH'))
    .replace('${VERIFY_CODEX_LAYOUT_SH}', rawConst(BOOTSTRAP_SOURCE, 'export const VERIFY_CODEX_LAYOUT_SH'));
}

function stubEnv(binName: string): { home: string; binDir: string } {
  const home = mkdtempSync(path.join(tmpdir(), 'probe-home-'));
  const binDir = mkdtempSync(path.join(tmpdir(), 'probe-bin-'));
  created.push(home, binDir);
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

const itPosix = process.platform === 'win32' ? it.skip : it;

describe('#14881 探针脚本 PATH 识别（外部进程层）', () => {
  itPosix('claude：托管缺失但 PATH 有用户自装 → PATH_READY', () => {
    const { home, binDir } = stubEnv('claude');
    const out = runProbe(extractScript('const probeScript = String.raw`'), ['claude-code', 'v1', '9.9.9', '9.9.9'], home, binDir);
    expect(out).toContain(`PATH_READY ${realpathSync(path.join(binDir, 'claude'))}\tclaude 9.9.9`);
    expect(out).not.toContain('NOT_INSTALLED');
  });

  itPosix('pi：托管缺失但 PATH 有用户自装 → PATH_READY', () => {
    const { home, binDir } = stubEnv('pi');
    const out = runProbe(extractScript('const PI_PROBE_SH = String.raw`'), ['v1', '9.9.9'], home, binDir);
    expect(out).toContain(`PATH_READY ${realpathSync(path.join(binDir, 'pi'))}\tpi 9.9.9`);
  });

  itPosix('codex：即使 PATH 有自装也 NOT_INSTALLED（daemon 链要求托管布局）', () => {
    const { home, binDir } = stubEnv('codex');
    const out = runProbe(extractScript('const probeScript = String.raw`'), ['codex', 'v1', '9.9.9', '9.9.9'], home, binDir);
    expect(out).toContain('NOT_INSTALLED');
    expect(out).not.toContain('PATH_READY');
  });

  itPosix('PATH 也没有时仍 NOT_INSTALLED（不谎报）', () => {
    const home = mkdtempSync(path.join(tmpdir(), 'probe-home-'));
    const emptyBin = mkdtempSync(path.join(tmpdir(), 'probe-empty-'));
    created.push(home, emptyBin);
    const out = runProbe(extractScript('const probeScript = String.raw`'), ['claude-code', 'v1', '9.9.9', '9.9.9'], home, emptyBin);
    expect(out).toContain('NOT_INSTALLED');
  });

  itPosix('托管 sentinel 在场(即使版本/布局不符)时不走 PATH 兜底,交给升级路径', () => {
    const { home, binDir } = stubEnv('claude');
    mkdirSync(path.join(home, '.xdt-server', 'v1'), { recursive: true });
    writeFileSync(path.join(home, '.xdt-server', 'v1', '.installed-claude-code'), '');
    const out = runProbe(extractScript('const probeScript = String.raw`'), ['claude-code', 'v1', '9.9.9', '9.9.9'], home, binDir);
    expect(out).toContain('NOT_INSTALLED');
    expect(out).not.toContain('PATH_READY');
  });

  itPosix('路径含空格时 PATH_READY 完整保留（TAB 分隔）', () => {
    const home = mkdtempSync(path.join(tmpdir(), 'probe-home-'));
    const spaced = mkdtempSync(path.join(tmpdir(), 'probe spaced-'));
    created.push(home, spaced);
    const stub = path.join(spaced, 'claude');
    writeFileSync(stub, '#!/usr/bin/env bash\necho "claude 9.9.9"\n');
    chmodSync(stub, 0o755);
    writeFileSync(path.join(home, '.profile'), `export PATH="${spaced}:$PATH"\n`);
    const out = runProbe(extractScript('const probeScript = String.raw`'), ['claude-code', 'v1', '9.9.9', '9.9.9'], home, spaced);
    expect(out).toContain(`PATH_READY ${realpathSync(stub)}\tclaude 9.9.9`);
  });
});