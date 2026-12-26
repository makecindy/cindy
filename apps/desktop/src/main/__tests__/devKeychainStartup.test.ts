import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const mainDir = path.resolve(__dirname, '..');
const localRequire = createRequire(__filename);

describe('isolated profile identity at Desktop startup', () => {
  let root: string;
  let entry: string;

  beforeAll(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), 'cindy-keychain-start-')));
    const main = path.join(root, 'build', 'main');
    mkdirSync(path.dirname(main), { recursive: true });
    symlinkSync(mainDir, main, 'junction');
    symlinkSync(path.resolve(mainDir, '../shared'), path.join(root, 'build', 'shared'), 'junction');
    entry = path.join(main, 'index.ts');
  });

  afterAll(() => { if (root) rmSync(root, { recursive: true, force: true }); });

  for (const mode of ['client', 'embedded']) {
    it.each([false, true])(`${mode}: pre-existing unmarked logs=%s`, (existing) => {
      const defaultDir = path.join(root, mode + '-' + existing, 'Cindy');
      const sandbox = defaultDir + '-dev2';
      if (existing) mkdirSync(path.join(sandbox, 'logs'), { recursive: true });
      const receipt = path.join(root, mode + '-' + existing + '.json');
      const child = spawnSync(process.execPath, [
        '--preserve-symlinks', '--require', localRequire.resolve('tsx/cjs'),
        path.join(__dirname, 'devKeychainStartup.fixture.cjs'), entry, defaultDir, receipt,
      ], {
        stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env,
          NODE_PATH: localRequire.resolve.paths('@cindy/maker-shared')!.join(path.delimiter),
          CINDY_HOST_API: mode === 'client' ? 'http://127.0.0.1' : '' },
      });
      if (child.error) throw child.error;
      expect(child.signal).toBeNull();
      expect(child.status).toBe(0);
      const result = JSON.parse(readFileSync(receipt, 'utf8'));
      expect(result.userData).toBe(sandbox);
      expect(result.logDir).toBe(mode === 'client' ? path.join(sandbox, 'logs') : path.join(root, 'logs'));
      expect(existsSync(path.join(sandbox, 'logs'))).toBe(true);
      expect(result.appName).toBe(existing ? 'Cindy' : 'CindyDev');
      expect(result.v8Flags).toEqual(['--flush-baseline-code']);
      const marker = path.join(sandbox, 'keychain-identity');
      if (existing) expect(existsSync(marker)).toBe(false);
      else expect(readFileSync(marker, 'utf8')).toBe('CindyDev\n');
    });
  }
});

it('buffers macOS open-url during managed release verification and replays it once', () => {
  const profile = mkdtempSync(path.join(tmpdir(), 'cindy-open-url-'));
  const receipt = path.join(profile, 'delivered.json');
  try {
    const child = spawnSync(process.execPath, [
      '--require', localRequire.resolve('tsx/cjs'),
      path.join(__dirname, 'devKeychainStartup.fixture.cjs'), path.join(mainDir, 'index.ts'), profile, receipt, 'open-url',
    ], { encoding: 'utf8' });
    if (child.error) throw child.error;
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(readFileSync(receipt, 'utf8'))).toEqual(['cindy://session/task-1?device=desktop&message=m%202']);
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
});

it.each([
  { switches: { 'enable-features': 'SomeFeature', 'disable-features': 'OtherFeature' }, expected: ['--flush-baseline-code'] },
  { switches: { 'js-flags': '' }, expected: [] },
  { switches: { 'js-flags': '--no-flush-baseline-code,--abort-on-contradictory-flags' }, expected: [] },
  { switches: { 'disable-features': 'SomeFeature, V8FlushBaselineCode' }, expected: [] },
  { switches: { 'enable-features': 'V8Flag_no_flush_baseline_code' }, expected: [] },
])('leaves V8 flags to launch switches: $switches', ({ switches, expected }) => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'cindy-v8-switches-')));
  const receipt = path.join(root, 'receipt.json');
  const env = { ...process.env, CINDY_HOST_API: 'http://127.0.0.1', STARTUP_SWITCHES: JSON.stringify(switches) };
  Reflect.deleteProperty(env, 'XDT_USER_DATA_DIR');
  try {
    const child = spawnSync(process.execPath, [
      '--require', localRequire.resolve('tsx/cjs'),
      path.join(__dirname, 'devKeychainStartup.fixture.cjs'), path.join(mainDir, 'index.ts'), path.join(root, 'Cindy'), receipt,
    ], { encoding: 'utf8', env });
    if (child.error) throw child.error;
    expect(child.status, child.stderr).toBe(0);
    const result = JSON.parse(readFileSync(receipt, 'utf8'));
    expect(result.logDir).toBe(path.join(root, 'Cindy-dev2', 'logs'));
    expect(result.v8Flags).toEqual(expected);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

describe('default Desktop profile rejection', () => {
  it.each([
    ['service', 'handover', 'discovery', 'service-registration-identity', ''],
    ['ledger', 'handover', 'adopted', 'ledger-identity', ''],
    ['manifest', 'handover', 'adopted', 'migration-manifest', ''],
    ['sqlite', 'profile-admission', 'embedded', 'ledger-sqlite-read', ' code=SQLITE_IOERR'],
  ])('records the first failing %s check before showing the dialog', (scenario, phase, branch, check, code) => {
    const profile = mkdtempSync(path.join(tmpdir(), 'private-profile-sentinel-'));
    try {
      const ledger = path.join(profile, 'writer-admission.sqlite');
      if (scenario === 'ledger') mkdirSync(ledger);
      else writeFileSync(ledger, '');
      if (scenario === 'manifest') {
        writeFileSync(path.join(profile, 'cindy-test.db.migration-runtime.json'), 'private-manifest-sentinel');
      }
      const child = spawnSync(process.execPath, [
        '--require', localRequire.resolve('tsx/cjs'),
        path.join(__dirname, 'devKeychainStartup.fixture.cjs'), path.join(mainDir, 'index.ts'), profile, '', scenario,
      ], {
        encoding: 'utf8', env: { ...process.env, CINDY_HOST_API: '', CINDY_HOST_INSTANCE: '',
          XDT_USER_DATA_DIR: '', XDT_DEVICE_ID_OVERRIDE: '', XDT_ISOLATED_NAME: '', XDT_ISOLATED: '' },
      });
      if (child.error) throw child.error;
      expect(child.status).toBe(1);
      const lines = child.stderr.split('\n');
      const diagnostic = lines.findIndex(line => line.startsWith('[cindy] profile-startup '));
      expect(diagnostic, child.stderr).toBeGreaterThanOrEqual(0);
      expect(lines[diagnostic]).toMatch(new RegExp(
        `^\\[cindy\\] profile-startup id=[0-9a-f-]{36} phase=${phase} branch=${branch} check=${check}${code}$`,
      ));
      expect(lines.indexOf('dialog-shown')).toBeGreaterThan(diagnostic);
      expect(child.stderr).not.toContain('private-');
    } finally {
      rmSync(profile, { recursive: true, force: true });
    }
  });
});
