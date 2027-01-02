import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

import type { LiziMcpLogger } from '../../types.js';
import {
  buildNodeChildEnv,
  requireNodeExecutable,
  type ResolveNodeOptions,
} from './node-runtime.js';

export interface NpmInstallerOptions {
  userDataPath: string;
  logger: LiziMcpLogger;
  nodeRuntime?: ResolveNodeOptions;
}

const PACKAGES = {
  'typescript-language-server': '^6.1.0',
  typescript: '^6.0.3',
};

const PROJECT_TYPESCRIPT_FOLDERS = [
  'node_modules/typescript/lib',
  '.vscode/pnpify/typescript/lib',
  '.yarn/sdks/typescript/lib',
  '.pnpm/sdks/typescript/lib',
];

export class NpmInstaller {
  private inflightTsls: Promise<void> | null = null;
  private readonly installDir: string;

  constructor(private readonly opts: NpmInstallerOptions) {
    this.installDir = path.join(opts.userDataPath, 'lsp-servers', 'typescript-language-server');
  }

  resolveNodeExecutable(): Promise<string> {
    return requireNodeExecutable(this.opts.nodeRuntime);
  }

  buildChildEnv(nodeExecutable: string): NodeJS.ProcessEnv {
    return buildNodeChildEnv(
      nodeExecutable,
      this.opts.nodeRuntime?.env,
      this.opts.nodeRuntime?.platform,
    );
  }

  async ensureTypescriptLanguageServer(workdir: string): Promise<string> {
    const cliEntry = cliEntryIn(this.installDir);
    const usable =
      (await exists(cliEntry)) &&
      ((await exists(tsserverIn(this.installDir))) || (await projectHasTsserver(workdir)));
    if (!usable) {
      this.inflightTsls ??= this.installTsls().finally(() => {
        this.inflightTsls = null;
      });
      await this.inflightTsls;
    }
    return cliEntry;
  }

  private async installTsls(): Promise<void> {
    const nextDir = `${this.installDir}.next`;
    await fs.rm(nextDir, { recursive: true, force: true });
    await fs.mkdir(nextDir, { recursive: true });
    try {
      await fs.writeFile(
        path.join(nextDir, 'package.json'),
        JSON.stringify({ private: true, dependencies: PACKAGES }),
      );
      this.opts.logger.info('installing typescript-language-server', { installDir: this.installDir });
      await this.execNpmInstall(nextDir);
      for (const file of [cliEntryIn(nextDir), tsserverIn(nextDir)]) {
        if (!(await exists(file))) {
          throw new Error(
            `typescript-language-server install completed but ${path.basename(file)} was not found: ${file}`,
          );
        }
      }
      await this.replaceInstall(nextDir);
    } catch (err) {
      await fs.rm(nextDir, { recursive: true, force: true }).catch(() => undefined);
      throw err;
    }
  }

  private async replaceInstall(nextDir: string): Promise<void> {
    const previousDir = `${this.installDir}.previous`;
    await fs.rm(previousDir, { recursive: true, force: true });
    const replacing = await exists(this.installDir);
    if (replacing) await fs.rename(this.installDir, previousDir);
    try {
      await fs.rename(nextDir, this.installDir);
    } catch (err) {
      if (replacing) await fs.rename(previousDir, this.installDir);
      throw err;
    }
    await fs.rm(previousDir, { recursive: true, force: true }).catch(() => undefined);
  }

  private async execNpmInstall(cwd: string): Promise<void> {
    const nodeExecutable = await this.resolveNodeExecutable();
    const env = this.buildChildEnv(nodeExecutable);
    const command = process.platform === 'win32' ? 'cmd.exe' : 'npm';
    const args =
      process.platform === 'win32'
        ? ['/d', '/s', '/c', 'npm', 'install', '--no-audit', '--no-fund']
        : ['install', '--no-audit', '--no-fund'];

    return new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      });

      let stderr = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
        if (stderr.length > 4_000) stderr = stderr.slice(-4_000);
      });
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        const line = chunk.trim();
        if (line) this.opts.logger.debug('npm install output', { line: line.slice(0, 1_000) });
      });

      child.on('error', reject);
      child.on('close', (code, signal) => {
        if (code === 0) {
          resolve();
          return;
        }
        reject(new Error(`npm install failed (${signal ?? code ?? 'unknown'}): ${stderr.trim()}`));
      });
    });
  }
}

function cliEntryIn(installDir: string): string {
  return path.join(installDir, 'node_modules', 'typescript-language-server', 'lib', 'cli.mjs');
}

function tsserverIn(installDir: string): string {
  return path.join(installDir, 'node_modules', 'typescript', 'lib', 'tsserver.js');
}

async function projectHasTsserver(workdir: string): Promise<boolean> {
  let dir = path.resolve(workdir);
  for (;;) {
    for (const folder of PROJECT_TYPESCRIPT_FOLDERS) {
      const lib = path.join(dir, folder);
      if (await exists(lib)) return exists(path.join(lib, 'tsserver.js'));
    }
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}
