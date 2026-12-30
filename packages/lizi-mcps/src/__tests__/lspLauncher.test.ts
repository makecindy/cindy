import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  buildNodeChildEnv,
  resolveNodeExecutable,
} from '../lsp/installer/node-runtime.js';
import { NpmInstaller } from '../lsp/installer/npm-installer.js';
import { TypescriptLauncher } from '../lsp/launcher/typescript.js';
import type { LspServerProcess } from '../lsp/server/lsp-server-process.js';

const PROBE_CLI = `
import fs from 'node:fs';
fs.writeFileSync('launch-probe.json', JSON.stringify({
  args: process.argv.slice(2),
  fakeNodeUsed: process.env.FAKE_LSP_NODE ?? null,
  runAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null,
  path: process.env.PATH ?? '',
}));
setInterval(() => {}, 60_000);
`;

const LAUNCHER_DIR = path.resolve(import.meta.dirname, '..', 'lsp', 'launcher');

let root: string;
let workdir: string;
let userDataPath: string;
let activeProcs: LspServerProcess[];

function createLogger() {
  return {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

function seedInstalledServer(dataDir: string) {
  const libDir = path.join(
    dataDir,
    'lsp-servers',
    'typescript-language-server',
    'node_modules',
    'typescript-language-server',
    'lib',
  );
  const tsLibDir = path.join(
    dataDir,
    'lsp-servers',
    'typescript-language-server',
    'node_modules',
    'typescript',
    'lib',
  );
  fs.mkdirSync(libDir, { recursive: true });
  fs.mkdirSync(tsLibDir, { recursive: true });
  fs.writeFileSync(path.join(libDir, 'cli.mjs'), PROBE_CLI);
  fs.writeFileSync(path.join(tsLibDir, 'tsserver.js'), '');
}

function createFakeNode(binDir: string): string {
  fs.mkdirSync(binDir, { recursive: true });
  const nodePath = path.join(binDir, 'node');
  fs.writeFileSync(
    nodePath,
    `#!/bin/sh\nexport FAKE_LSP_NODE=1\nexec "${process.execPath}" "$@"\n`,
    { mode: 0o755 },
  );
  return nodePath;
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-launcher-')));
  workdir = path.join(root, 'workspace');
  userDataPath = path.join(root, 'user-data');
  activeProcs = [];
  fs.mkdirSync(workdir, { recursive: true });
  seedInstalledServer(userDataPath);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await Promise.allSettled(activeProcs.map((proc) => proc.shutdown()));
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('TypescriptLauncher', () => {
  it.skipIf(process.platform === 'win32')(
    'launches the language server with the resolved node binary without ELECTRON_RUN_AS_NODE',
    async () => {
      const binDir = path.join(root, 'fake-bin');
      createFakeNode(binDir);
      vi.stubEnv('PATH', binDir);
      vi.stubEnv('ELECTRON_RUN_AS_NODE', '1');

      const logger = createLogger();
      const installer = new NpmInstaller({ userDataPath, logger });
      const launcher = new TypescriptLauncher(logger);

      const proc = await launcher.launch(workdir, installer);
      activeProcs.push(proc);

      const probeFile = path.join(workdir, 'launch-probe.json');
      await vi.waitFor(() => expect(fs.existsSync(probeFile)).toBe(true));

      const probe = JSON.parse(fs.readFileSync(probeFile, 'utf8')) as {
        args: string[];
        fakeNodeUsed: string | null;
        runAsNode: string | null;
      };
      expect(probe.fakeNodeUsed).toBe('1');
      expect(probe.runAsNode).toBeNull();
      expect(probe.args).toEqual(['--stdio']);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'falls back to managed node directories when PATH has no node and exposes that directory on child PATH',
    async () => {
      const fallbackBinDir = path.join(root, 'fallback-node', 'bin');
      createFakeNode(fallbackBinDir);

      const logger = createLogger();
      const installer = new NpmInstaller({
        userDataPath,
        logger,
        nodeRuntime: {
          env: { PATH: '', ELECTRON_RUN_AS_NODE: '1' },
          fallbackDirs: [fallbackBinDir],
        },
      });
      const launcher = new TypescriptLauncher(logger);

      const proc = await launcher.launch(workdir, installer);
      activeProcs.push(proc);

      const probeFile = path.join(workdir, 'launch-probe.json');
      await vi.waitFor(() => expect(fs.existsSync(probeFile)).toBe(true));

      const probe = JSON.parse(fs.readFileSync(probeFile, 'utf8')) as {
        args: string[];
        fakeNodeUsed: string | null;
        runAsNode: string | null;
        path: string;
      };
      expect(probe.fakeNodeUsed).toBe('1');
      expect(probe.runAsNode).toBeNull();
      expect(probe.args).toEqual(['--stdio']);
      expect(probe.path.split(':')).toContain(fallbackBinDir);
    },
  );

  it('throws a clear Node.js error instead of falling back to process.execPath when node is missing', async () => {
    const logger = createLogger();
    const installer = new NpmInstaller({
      userDataPath,
      logger,
      nodeRuntime: {
        env: { PATH: '' },
        fallbackDirs: [],
      },
    });
    const ensureSpy = vi.spyOn(installer, 'ensureTypescriptLanguageServer');
    const launcher = new TypescriptLauncher(logger);

    await expect(launcher.launch(workdir, installer)).rejects.toMatchObject({
      code: 'LSP_NOT_READY',
      message: expect.stringMatching(/Node\.js/i),
    });
    expect(ensureSpy).not.toHaveBeenCalled();
  });

  it('does not use process.execPath or ELECTRON_RUN_AS_NODE in any LSP launcher', () => {
    const files = fs
      .readdirSync(LAUNCHER_DIR)
      .filter((name) => name.endsWith('.ts'))
      .sort();
    expect(files.length).toBeGreaterThan(0);

    for (const file of files) {
      const source = fs.readFileSync(path.join(LAUNCHER_DIR, file), 'utf8');
      expect(source).not.toContain('ELECTRON_RUN_AS_NODE');
      expect(source).not.toContain('process.execPath');
    }
  });
});

describe('node-runtime', () => {
  it('resolves Windows node.exe from case-insensitive Path and quoted entries', async () => {
    const expected = 'C:\\Program Files\\nodejs\\node.exe';
    const resolved = await resolveNodeExecutable({
      platform: 'win32',
      env: { Path: 'C:\\Windows\\System32;"C:\\Program Files\\nodejs"' },
      fallbackDirs: [],
      isExecutable: async (file) => file === expected,
    });
    expect(resolved).toBe(expected);
  });

  it('returns null instead of process.execPath when no node executable is found', async () => {
    const resolved = await resolveNodeExecutable({
      env: { PATH: '' },
      fallbackDirs: [],
      isExecutable: async () => false,
    });
    expect(resolved).toBeNull();
  });

  it.skipIf(process.platform === 'win32')('picks the highest semver nvm version when PATH has no node', async () => {
    const fakeHome = path.join(root, 'nvm-home');
    const v20Bin = path.join(fakeHome, '.nvm', 'versions', 'node', 'v20.11.0', 'bin');
    const v22Bin = path.join(fakeHome, '.nvm', 'versions', 'node', 'v22.22.3', 'bin');
    fs.mkdirSync(v20Bin, { recursive: true });
    fs.mkdirSync(v22Bin, { recursive: true });
    const v20Node = path.join(v20Bin, 'node');
    const v22Node = path.join(v22Bin, 'node');
    fs.writeFileSync(v20Node, '#!/bin/sh\n', { mode: 0o755 });
    fs.writeFileSync(v22Node, '#!/bin/sh\n', { mode: 0o755 });

    const resolved = await resolveNodeExecutable({
      platform: 'darwin',
      homeDir: fakeHome,
      env: { PATH: '' },
      isExecutable: async (file) => file === v20Node || file === v22Node,
    });
    expect(resolved).toBe(v22Node);
  });

  it('strips ELECTRON_RUN_AS_NODE and preserves existing PATH ordering while appending node dir', () => {
    const env = buildNodeChildEnv(
      '/opt/node/bin/node',
      {
        PATH: '/custom/bin:/usr/bin',
        ELECTRON_RUN_AS_NODE: '1',
        electron_run_as_node: '1',
        KEEP_ME: 'ok',
      },
      'darwin',
    );
    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(env.electron_run_as_node).toBeUndefined();
    expect(env.KEEP_ME).toBe('ok');
    expect(env.PATH).toBe('/custom/bin:/usr/bin:/opt/node/bin');
  });
});
