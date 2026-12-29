import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { canUseProjectGit, missingProjectTools, projectUsesGit, projectEnvironment } from '../projectEnvironmentCore.js';

it('reports separately what was found on each computer without reading configuration or testing logins', async () => {
  const available = vi.fn(async (name: string) => name === 'feishu-cli');
  const trees = [{ snapshot: { archive: { files: {
    'docs/.env.example': {}, '.env': {}, 'a/key.pem': {}, '.vscode/mcp.json': {}, '.mcp.json': {},
    'src/sample.env': {}, 'mcp.json.bak': {}, 'lark-cli': {},
  } } } }];
  expect(await projectEnvironment(trees, false, available)).toEqual({
    sourceCli: false, targetCli: true, configFiles: 3, mcpFiles: 2,
  });
  expect(available.mock.calls.flat()).toEqual(['lark-cli', 'feishu-cli']);
  expect(await projectEnvironment([], undefined, async () => false)).toEqual({
    targetCli: false, configFiles: 0, mcpFiles: 0,
  });
});

it('checks fixed tool names across worktrees without reading credentials or running project scripts', async () => {
  const available = vi.fn(async (name: string) => ['node', 'python3'].includes(name));
  const trees = [
    { snapshot: { archive: { files: { 'package.json': {}, '.env': {}, 'pnpm-lock.yaml': {} } } } },
    {
      snapshot: {
        archive: { files: { 'requirements.txt': {}, 'pnpm-lock.yaml': {}, 'go.mod': {} } },
      },
    },
  ];
  expect(await missingProjectTools(trees, available)).toEqual(['pnpm', 'go']);
  expect(available.mock.calls.flat()).toEqual(['node', 'pnpm', 'go', 'python', 'python3']);
});

it('does not require developer tools for an ordinary folder', async () => {
  const available = vi.fn(async () => false);
  expect(
    await missingProjectTools(
      [{ snapshot: { archive: { files: { 'readme.md': {} } } } }],
      available,
    ),
  ).toEqual([]);
  expect(available).not.toHaveBeenCalled();
});

it('checks a Node-only destination without installing tools or treating a plain folder as a repository', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'project-tools-'));
  try {
    const bin = path.join(root, 'bin');
    const project = path.join(root, 'sample');
    await fs.mkdir(bin);
    await fs.mkdir(project);
    const windows = process.platform === 'win32';
    await fs.writeFile(path.join(bin, windows ? 'node.exe' : 'node'), '', { mode: 0o700 });
    vi.stubEnv('PATH', bin);
    const trees = [{ snapshot: { archive: { files: { 'package.json': {}, 'pnpm-lock.yaml': {} } } } }];
    expect(await missingProjectTools(trees)).toEqual(['pnpm']);
    expect(await canUseProjectGit(project, () => {})).toBe(false);
    expect(await projectUsesGit(project)).toBe(false);
    expect(await fs.readdir(project)).toEqual([]);
    await fs.mkdir(path.join(project, '.git'));
    expect(await projectUsesGit(project)).toBe(true);
    await fs.writeFile(path.join(bin, windows ? 'pnpm.cmd' : 'pnpm'), '', { mode: 0o700 });
    expect(await missingProjectTools(trees)).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  }
});
