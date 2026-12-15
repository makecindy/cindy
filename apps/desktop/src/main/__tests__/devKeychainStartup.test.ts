import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildSync } from 'esbuild';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const mainDir = path.resolve(__dirname, '..');
const source = ts.createSourceFile('index.ts', readFileSync(path.join(mainDir, 'index.ts'), 'utf8'), ts.ScriptTarget.Latest, true);
const startup = source.statements.find((s): s is ts.FunctionDeclaration =>
  ts.isFunctionDeclaration(s) && s.name?.text === 'startDesktop');
const steps = startup?.body?.statements.map(s => s.getText(source)).filter(s =>
  s.startsWith('acquireStartupProfile(devFlags.') || s.startsWith('if (devFlags.userDataDirOverride)') ||
  s.startsWith('const profileDir =') || s.startsWith('initLogger('));

describe('isolated profile identity at Desktop startup', () => {
  let root: string;
  let entry: string;

  beforeAll(() => {
    expect(steps).toHaveLength(4);
    root = realpathSync(mkdtempSync(path.join(tmpdir(), 'cindy-keychain-start-')));
    entry = path.join(root, 'build', 'main', 'startup.cjs');
    buildSync({
      stdin: { resolveDir: mainDir, loader: 'ts', contents: `
        import path from 'node:path';
        import { writeFileSync } from 'node:fs';
        import assert from 'node:assert/strict';
        import { stderr, exit } from 'node:process';
        import { initLogger, getLogDir } from './logger';
        import { createKeychainMarkerIo } from './devKeychainMarkerIo';
        import { resolveDevKeychainDecision, KEYCHAIN_IDENTITY_MARKER_FILE } from './devKeychainName';
        import { desktopRuntimeKind } from './hostDelegationEnv';
        import { resolveDevCliFlags } from './devCliFlags';
        const defaultDir = process.argv[2];
        const devFlags = resolveDevCliFlags({argv:['electron','.','--isolated'], isPackaged:false,
          defaultUserDataDir:defaultDir, appDataDir:path.dirname(defaultDir)});
        let userData = defaultDir;
        let appName = 'Cindy';
        let admitted = false;
        const app = {isPackaged:false, getPath:() => userData, getVersion:() => 'test',
          setPath:(_, dir) => { assert.ok(admitted); userData = dir; }, setName:name => { appName = name; }};
        function acquireStartupProfile(dir) { assert.equal(dir, devFlags.userDataDirOverride); admitted = true; }
        ${steps!.join('\n')}
        writeFileSync(process.argv[3], JSON.stringify({appName, userData, logDir:getLogDir()}), { flag: 'wx' });
      ` },
      bundle: true, platform: 'node', format: 'cjs', outfile: entry,
    });
  });

  afterAll(() => { if (root) rmSync(root, { recursive: true, force: true }); });

  for (const mode of ['client', 'embedded']) {
    it.each([false, true])(`${mode}: pre-existing unmarked logs=%s`, (existing) => {
      const defaultDir = path.join(root, mode + '-' + existing, 'Cindy');
      const sandbox = defaultDir + '-dev2';
      if (existing) mkdirSync(path.join(sandbox, 'logs'), { recursive: true });
      const receipt = path.join(root, mode + '-' + existing + '.json');
      const child = spawnSync(process.execPath, [entry, defaultDir, receipt], {
        stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, CINDY_HOST_API: mode === 'client' ? 'http://127.0.0.1' : '' },
      });
      if (child.error) throw child.error;
      expect(child.signal).toBeNull();
      expect(child.status).toBe(0);
      const result = JSON.parse(readFileSync(receipt, 'utf8'));
      expect(result.userData).toBe(sandbox);
      expect(result.logDir).toBe(mode === 'client' ? path.join(sandbox, 'logs') : path.join(root, 'logs'));
      expect(existsSync(path.join(sandbox, 'logs'))).toBe(true);
      expect(result.appName).toBe(existing ? 'Cindy' : 'CindyDev');
      const marker = path.join(sandbox, 'keychain-identity');
      if (existing) expect(existsSync(marker)).toBe(false);
      else expect(readFileSync(marker, 'utf8')).toBe('CindyDev\n');
    });
  }
});
