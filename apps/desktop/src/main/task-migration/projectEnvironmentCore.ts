import fs from 'node:fs/promises';
import path from 'node:path';
import { gitExec } from '../worktree/gitExec.js';

export async function canUseProjectGit(directory: string, check: () => void) {
  try {
    const { stdout } = await gitExec(['--version'], directory, {
      avoidMacGitInstallPrompt: true,
      assertBeforeSpawn: check,
      timeoutMs: 5000,
    });
    return /^git version /i.test(stdout);
  } catch {
    check();
    return false;
  }
}

async function exists(file: string) {
  return fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
}

export async function projectUsesGit(root: string) {
  if (await exists(path.join(root, '.git'))) return true;
  if ((await exists(path.join(root, 'HEAD'))) && (await exists(path.join(root, 'objects'))))
    throw new Error('MIGRATION_INVALID_REPOSITORY');
  for (let dir = path.dirname(root); ; dir = path.dirname(dir)) {
    if (await exists(path.join(dir, '.git'))) throw new Error('MIGRATION_REQUIRES_REPOSITORY_ROOT');
    if (dir === path.dirname(dir)) return false;
  }
}

async function onPath(tool: string) {
  const suffixes = process.platform === 'win32' ? ['.exe', '.cmd', '.bat'] : [''];
  const directories = (process.env.PATH ?? '')
    .split(path.delimiter)
    .filter(
      (dir) =>
        path.isAbsolute(dir) && (process.platform !== 'win32' || !/^(?:\\\\|\/\/)/.test(dir)),
    );
  for (const directory of new Set(directories)) {
    for (const suffix of suffixes) {
      const file = path.join(directory, tool + suffix);
      try {
        await fs.access(file, fs.constants.X_OK);
        if ((await fs.stat(file)).isFile()) return true;
      } catch {
        continue;
      }
    }
  }
  return false;
}

export async function projectCliAvailable(available = onPath) {
  return (await available('lark-cli')) || (await available('feishu-cli'));
}

export async function projectEnvironment(
  trees: { snapshot: { archive: { files: object } } }[],
  sourceCli: boolean | undefined,
  available = onPath,
  missing?: string[],
) {
  let configFiles = 0;
  let mcpFiles = 0;
  for (const tree of trees) {
    for (const file of Object.keys(tree.snapshot.archive.files)) {
      const name = path.posix.basename(file);
      if (/^\.env(?:\..+)?$|\.(?:pem|key|p12|pfx|crt)$/i.test(name)) configFiles++;
      if (/^\.?mcp\.json$/i.test(name)) mcpFiles++;
    }
  }
  return {
    ...(typeof sourceCli === 'boolean' && { sourceCli }),
    targetCli: await projectCliAvailable(available),
    ...(missing && { found: requiredProjectTools(trees).filter(tool => !missing.includes(tool)) }),
    configFiles,
    mcpFiles,
  };
}

function requiredProjectTools(trees: { snapshot: { archive: { files: object } } }[]) {
  const needs = (name: string) =>
    trees.some((tree) => Object.hasOwn(tree.snapshot.archive.files, name));
  const tools: string[] = [];
  if (['package.json', 'pnpm-lock.yaml', 'yarn.lock', 'package-lock.json'].some(needs))
    tools.push('node');
  if (needs('pnpm-lock.yaml')) tools.push('pnpm');
  if (needs('yarn.lock')) tools.push('yarn');
  if (needs('package-lock.json')) tools.push('npm');
  if (needs('go.mod')) tools.push('go');
  if (needs('Cargo.toml')) tools.push('cargo');
  if (needs('pyproject.toml') || needs('requirements.txt')) tools.push('python');
  return tools;
}

export async function missingProjectTools(
  trees: { snapshot: { archive: { files: object } } }[],
  available = onPath,
) {
  const tools = requiredProjectTools(trees);
  const found = await Promise.all(
    tools.map(
      async (name) =>
        (await available(name)) || (name === 'python' && (await available('python3'))),
    ),
  );
  return tools.filter((_, index) => !found[index]);
}
