#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const FINGERPRINT_PLATFORMS = ['ios', 'android'];
export const GUARD_COMMENT_MARKER = '<!-- mobile-fingerprint-guard -->';
export const guardChangedMarker = (changed) => `<!-- fingerprint-changed: ${changed ? 'true' : 'false'} -->`;

export function parseFingerprintArgs(argv) {
  /** @type {{ _: string[]; [key: string]: string | boolean | string[] }} */
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') continue;
    if (!arg.startsWith('--')) {
      args._.push(arg);
      continue;
    }
    const [key, inlineValue] = arg.slice(2).split(/=(.*)/s, 2);
    if (inlineValue != null) {
      args[key] = inlineValue;
      continue;
    }
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      args[key] = next;
      i += 1;
    } else {
      args[key] = true;
    }
  }
  return args;
}

export function resolveFingerprintCli(projectDir) {
  const projectRequire = createRequire(join(resolve(projectDir), 'package.json'));
  const pkgPath = projectRequire.resolve('@expo/fingerprint/package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const binRelative = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.fingerprint;
  if (!binRelative) throw new Error('@expo/fingerprint package.json has no fingerprint bin');
  return { binPath: join(dirname(pkgPath), binRelative), version: pkg.version };
}

export function buildFingerprintEnv(baseEnv = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (key.startsWith('EXPO_PUBLIC_')) continue;
    env[key] = value;
  }
  return env;
}

export function parseFingerprintCliOutput(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error('@expo/fingerprint output is not valid JSON');
  }
  const hash = parsed?.hash;
  if (typeof hash !== 'string' || !hash) {
    throw new Error('@expo/fingerprint output has no hash');
  }
  return hash;
}

function runFingerprintCli({ binPath, projectDir, platform }) {
  const result = spawnSync(process.execPath, [binPath, 'fingerprint:generate', '--platform', platform], {
    cwd: resolve(projectDir),
    env: buildFingerprintEnv(),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(`fingerprint:generate --platform ${platform} failed: ${result.stderr || result.error?.message || `exit ${result.status}`}`);
  }
  return parseFingerprintCliOutput(result.stdout);
}

export function computeFingerprintReport(projectDir, { platforms = FINGERPRINT_PLATFORMS, run = runFingerprintCli } = {}) {
  const { binPath, version } = resolveFingerprintCli(projectDir);
  const report = { toolVersion: version, platforms: {} };
  for (const platform of platforms) {
    report.platforms[platform] = run({ binPath, projectDir, platform });
  }
  return report;
}

/**
 * 对比 base / current 两份报告。
 * @returns {{ changed: boolean, toolVersionChanged: boolean, baseToolVersion: string,
 *   currentToolVersion: string, rows: Array<{ platform: string, baseHash: string|null,
 *   currentHash: string|null, changed: boolean }> }}
 */
export function compareFingerprintReports(base, current) {
  const platforms = [...new Set([...Object.keys(base.platforms ?? {}), ...Object.keys(current.platforms ?? {})])];
  const rows = platforms.map((platform) => {
    const baseHash = base.platforms?.[platform] ?? null;
    const currentHash = current.platforms?.[platform] ?? null;
    return { platform, baseHash, currentHash, changed: baseHash !== currentHash };
  });
  return {
    changed: rows.some((row) => row.changed),
    toolVersionChanged: base.toolVersion !== current.toolVersion,
    baseToolVersion: base.toolVersion ?? 'unknown',
    currentToolVersion: current.toolVersion ?? 'unknown',
    rows,
  };
}

export function renderGuardComment(comparison) {
  const lines = [GUARD_COMMENT_MARKER, guardChangedMarker(comparison.changed)];
  if (comparison.changed) {
    lines.push('### ℹ️ 本 PR 会改变 mobile 原生 runtime fingerprint');
    lines.push('');
    lines.push('| Platform | base(main) | 本 PR 合并后 | 结果 |');
    lines.push('| --- | --- | --- | --- |');
    for (const row of comparison.rows) {
      const status = row.changed ? '⚠️ 变化' : '不变';
      lines.push(`| ${row.platform} | \`${row.baseHash ?? 'unknown'}\` | \`${row.currentHash ?? 'unknown'}\` | ${status} |`);
    }
    lines.push('');
    lines.push('**含义**:合并后对应平台的下一次发版需要随新原生包交付(`COLD_BUILD_REQUIRED`,iOS 需 bump `buildNumber` 并重走 TestFlight / 自建重签分发),未升级原生包的装机在更新前停留在旧指纹轨道。');
    lines.push('');
    lines.push('- 如果这是**有意的原生变更**(提升原生体验、升级原生依赖、改 plugin / 原生模块或原生配置):完全没问题,只需确保 JS 侧对旧原生包有能力探测/平滑降级,并在 PR Description 简明写清影响平台与旧包表现。');
    lines.push('- 如果你**只想改 JS/UI**:请检查是否误碰了 fingerprint 输入,常见踩点:`apps/mobile/package.json` 的 `scripts` 字段、`app.json`、`eas.json` 非 beta 段、原生相关依赖版本。');
    lines.push('');
    lines.push('> 哈希由仓库内 `@expo/fingerprint` 在 CI 同一环境下对 base / 合并结果各算一次,只用于判断 runtime fingerprint 是否变化。');
  } else {
    lines.push('### ✅ 最新提交已不再改变 mobile runtime fingerprint');
    lines.push('');
    lines.push('当前合并结果与 base(main)的原生 fingerprint 一致,下一次发版可正常 OTA(以 `pnpm mobile:release:check` 为准)。');
  }
  if (comparison.toolVersionChanged) {
    lines.push('');
    lines.push(`> 注意:本 PR 同时改变了 \`@expo/fingerprint\` 版本(${comparison.baseToolVersion} → ${comparison.currentToolVersion}),fingerprint 变化可能部分来自算法差异,属预期。`);
  }
  return lines.join('\n');
}

function appendGithubOutput(name, value) {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) return;
  const delimiter = `__XDT_${name.toUpperCase()}_EOF__`;
  appendFileSync(outputPath, `${name}<<${delimiter}\n${value}\n${delimiter}\n`);
}

function commandCompute(args) {
  const projectDir = args.project ? String(args.project) : resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const outputPath = args.output ? String(args.output) : null;
  if (!outputPath) throw new Error('compute requires --output <file>');
  const report = computeFingerprintReport(projectDir);
  writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`fingerprint report written: ${outputPath}`);
  for (const [platform, hash] of Object.entries(report.platforms)) {
    console.log(`  ${platform}: ${hash}`);
  }
}

function commandCompare(args) {
  if (!args.base || !args.current) throw new Error('compare requires --base <file> --current <file>');
  const base = JSON.parse(readFileSync(String(args.base), 'utf8'));
  const current = JSON.parse(readFileSync(String(args.current), 'utf8'));
  const comparison = compareFingerprintReports(base, current);
  const comment = renderGuardComment(comparison);

  console.log(comparison.changed ? 'fingerprint CHANGED' : 'fingerprint unchanged');
  for (const row of comparison.rows) {
    console.log(`  ${row.platform}: ${row.baseHash} -> ${row.currentHash}${row.changed ? '  (changed)' : ''}`);
  }

  appendGithubOutput('changed', String(comparison.changed));
  appendGithubOutput('comment_md', comment);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const summary = comment
      .replace(`${GUARD_COMMENT_MARKER}\n`, '')
      .replace(`${guardChangedMarker(comparison.changed)}\n`, '');
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  }
}

function main() {
  const args = parseFingerprintArgs(process.argv.slice(2));
  const command = args._[0];
  if (command === 'compute') return commandCompute(args);
  if (command === 'compare') return commandCompare(args);
  throw new Error('usage: ci-fingerprint.mjs <compute --output <file> [--project <dir>] | compare --base <file> --current <file>>');
}

const isDirectRun = process.argv[1]
  && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
if (isDirectRun) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
