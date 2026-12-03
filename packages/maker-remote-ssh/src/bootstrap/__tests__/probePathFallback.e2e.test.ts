/**
 * #14881 外部进程层：把真实探针脚本抽出来在本地 bash -l 跑（与生产同命令形）。
 * 空 HOME + mise 式 ~/.profile 注入 stub PATH；结束清理临时目录。
 * codex 故意不认 PATH（daemon 链要求隔离 CODEX_HOME 托管布局），断言 NOT_INSTALLED。
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdtempSync, writeFileSync, chmodSync, mkdirSync, rmSync, realpathSync, symlinkSync } from 'node:fs';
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
describe('#14881 mise shim 语义（外部进程层）', () => {
  function miseShimEnv(tool: string): { home: string; shims: string; real: string } {
    const home = mkdtempSync(path.join(tmpdir(), 'probe-home-'));
    const shims = path.join(home, '.local', 'share', 'mise', 'shims');
    const realDir = path.join(home, '.local', 'share', 'mise', 'installs', 'node', '24', 'bin');
    mkdirSync(shims, { recursive: true });
    mkdirSync(realDir, { recursive: true });
    mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
    created.push(home);
    const real = path.join(realDir, tool);
    writeFileSync(real, `#!/usr/bin/env bash\necho "${tool} 9.9.9"\n`);
    chmodSync(real, 0o755);
    // mise 本体:shim 符号链接指向它;`mise which <tool>` 返回真实入口。
    const mise = path.join(home, '.local', 'bin', 'mise');
    writeFileSync(mise, `#!/usr/bin/env bash\nif [ "$1" = "which" ]; then echo "${real}"; else echo "mise 2025.1.0"; fi\n`);
    chmodSync(mise, 0o755);
    symlinkSync(mise, path.join(shims, tool));
    writeFileSync(path.join(home, '.profile'), `export PATH="${shims}:$PATH"\n`);
    return { home, shims, real };
  }

  itPosix('shim 指向 mise 本体且 mise 不在 PATH：经 ~/.local/bin/mise 解引用真实入口', () => {
    const { home, real } = miseShimEnv('pi');
    const out = runProbe(extractScript('const PI_PROBE_SH = String.raw`'), ['v1', '9.9.9'], home, path.join(home, '.local', 'share', 'mise', 'shims'));
    expect(out).toContain(`PATH_READY ${real}\tpi 9.9.9`);
    expect(out).not.toContain('/mise\t');
  });

  itPosix('shim 且 mise 解引用失败：不认（交托管安装），不得把 mise/shim 版本当引擎版本', () => {
    const home = mkdtempSync(path.join(tmpdir(), 'probe-home-'));
    const shims = path.join(home, 'shims');
    mkdirSync(shims, { recursive: true });
    mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
    created.push(home);
    const fakeMise = path.join(home, '.local', 'bin', 'mise');
    // mise 在但 which 解引用不出真实入口(例如该工具未由 mise 管理)。
    writeFileSync(fakeMise, '#!/usr/bin/env bash\nif [ "$1" = "which" ]; then exit 1; else echo "mise 2025.1.0"; fi\n');
    chmodSync(fakeMise, 0o755);
    symlinkSync(fakeMise, path.join(shims, 'pi'));
    writeFileSync(path.join(home, '.profile'), `export PATH="${shims}:$PATH"\n`);
    const out = runProbe(extractScript('const PI_PROBE_SH = String.raw`'), ['v1', '9.9.9'], home, shims);
    expect(out).toContain('NOT_INSTALLED');
    expect(out).not.toContain('PATH_READY');
  });

  itPosix('非 shim 的 PATH 命中不被 mise which 覆盖（保留用户 PATH 选择）', () => {
    const { home, binDir } = stubEnv('claude');
    // mise 在 PATH 上但 which 返回另一份旧入口;命中入口是普通文件,不应被覆盖。
    const miseDir = mkdtempSync(path.join(tmpdir(), 'probe-mise-'));
    created.push(miseDir);
    const other = path.join(miseDir, 'claude-old');
    writeFileSync(other, '#!/usr/bin/env bash\necho "claude 0.0.1"\n');
    chmodSync(other, 0o755);
    writeFileSync(path.join(miseDir, 'mise'), `#!/usr/bin/env bash\nif [ "$1" = "which" ]; then echo "${other}"; else echo "mise 2025.1.0"; fi\n`);
    chmodSync(path.join(miseDir, 'mise'), 0o755);
    writeFileSync(path.join(home, '.profile'), `export PATH="${binDir}:${miseDir}:$PATH"\n`);
    const out = runProbe(extractScript('const probeScript = String.raw`'), ['claude-code', 'v1', '9.9.9', '9.9.9'], home, binDir);
    expect(out).toContain(`PATH_READY ${realpathSync(path.join(binDir, 'claude'))}\tclaude 9.9.9`);
    expect(out).not.toContain('claude-old');
  });
});
