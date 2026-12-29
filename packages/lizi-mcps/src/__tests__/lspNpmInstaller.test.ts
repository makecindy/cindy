import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { NpmInstaller } from '../lsp/installer/npm-installer.js';

const FAKE_NPM = `
const fs = require('node:fs');
const path = require('node:path');
const root = path.dirname(__filename);
const mode = fs.readFileSync(path.join(root, 'mode'), 'utf8');
const current = path.join(root, 'data/lsp-servers/typescript-language-server/node_modules/typescript-language-server');
fs.appendFileSync(path.join(root, 'runs'), fs.existsSync(current) ? 'kept ' : 'none ');
const wanted = fs.existsSync('package.json') ? JSON.parse(fs.readFileSync('package.json', 'utf8')).dependencies : {};
for (const arg of process.argv.slice(2)) {
  const at = arg.lastIndexOf('@');
  if (at > 0) wanted[arg.slice(0, at)] = arg.slice(at + 1);
}
const add = (file) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'installed');
};
add('node_modules/typescript-language-server/lib/cli.mjs');
if (mode === 'fail') {
  console.error('registry unreachable');
  process.exit(1);
}
const major = Number(/^[~^]?([0-9]+)/.exec(wanted.typescript)?.[1] ?? 7);
add('node_modules/typescript/lib/' + (major < 7 && mode !== 'incomplete' ? 'tsserver.js' : 'version.cjs'));
`;

let root: string;
let workdir: string;
let servers: string;
let installer: NpmInstaller;

const setMode = (mode: string) => fs.writeFileSync(path.join(root, 'mode'), mode);
const npmRuns = () => {
  const file = path.join(root, 'runs');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split(' ') : [];
};
const add = (file: string, text = 'original') => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const installed = (file: string) => path.join(servers, 'typescript-language-server', 'node_modules', file);
const cli = () => installed('typescript-language-server/lib/cli.mjs');
const tsserver = () => installed('typescript/lib/tsserver.js');
const installWithoutTsserver = () => {
  add(cli());
  add(installed('typescript/lib/version.cjs'));
};

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-installer-'));
  workdir = path.join(root, 'repo', 'packages', 'app');
  servers = path.join(root, 'data', 'lsp-servers');
  fs.mkdirSync(workdir, { recursive: true });
  const script = path.join(root, 'npm.cjs');
  fs.writeFileSync(script, FAKE_NPM);
  fs.writeFileSync(path.join(root, 'npm'), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(root, 'npm.cmd'), `@"${process.execPath}" "${script}" %*\r\n`);
  setMode('ok');
  vi.stubEnv('PATH', [root, process.env.PATH].join(path.delimiter));
  installer = new NpmInstaller({
    userDataPath: path.join(root, 'data'),
    logger: { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('NpmInstaller', () => {
  it('installs a TypeScript that has tsserver.js, once for concurrent and later calls', async () => {
    const paths = await Promise.all([
      installer.ensureTypescriptLanguageServer(workdir),
      installer.ensureTypescriptLanguageServer(workdir),
    ]);
    expect(paths).toEqual([cli(), cli()]);
    expect(fs.existsSync(tsserver())).toBe(true);

    await installer.ensureTypescriptLanguageServer(workdir);
    expect(npmRuns()).toEqual(['none']);
  });

  it('replaces an existing install that has no tsserver.js', async () => {
    installWithoutTsserver();
    expect(await installer.ensureTypescriptLanguageServer(workdir)).toBe(cli());
    expect(fs.existsSync(tsserver())).toBe(true);
    expect(npmRuns()).toEqual(['kept']);
    expect(fs.readdirSync(servers)).toEqual(['typescript-language-server']);
  });

  it('needs its own tsserver.js only when the nearest project TypeScript has none', async () => {
    installWithoutTsserver();
    add(path.join(root, 'repo/node_modules/typescript/lib/tsserver.js'));
    await installer.ensureTypescriptLanguageServer(workdir);
    expect(npmRuns()).toEqual([]);

    add(path.join(workdir, 'node_modules/typescript/lib/version.cjs'));
    await installer.ensureTypescriptLanguageServer(workdir);
    expect(npmRuns()).toEqual(['kept']);
    expect(fs.existsSync(tsserver())).toBe(true);
  });

  it.each([
    ['fail', 'registry unreachable'],
    ['incomplete', 'tsserver.js was not found'],
  ])('keeps the existing install when npm ends with "%s", and tries again next time', async (mode, reason) => {
    installWithoutTsserver();
    setMode(mode);
    await expect(installer.ensureTypescriptLanguageServer(workdir)).rejects.toThrow(reason);
    expect(fs.readFileSync(cli(), 'utf8')).toBe('original');
    expect(fs.readdirSync(servers)).toEqual(['typescript-language-server']);

    setMode('ok');
    await installer.ensureTypescriptLanguageServer(workdir);
    expect(fs.existsSync(tsserver())).toBe(true);
  });
});
