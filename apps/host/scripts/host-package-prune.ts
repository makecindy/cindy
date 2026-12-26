import fs from 'node:fs';
import path from 'node:path';
import { preparePackagedNodePty } from '../../desktop/forge-node-pty.ts';
import { prunePackagedRuntime } from '../../desktop/forge-prune-runtime.ts';

const CLAUDE_AGENT_SDK_BINARY_PACKAGE_RE =
  /^@anthropic-ai\/claude-agent-sdk-(?:darwin|linux|win32)-[a-z0-9-]+$/;

export function shouldSkipHostRuntimeDependency(
  packageName: string,
  options: { isOptional?: boolean } = {},
): boolean {
  return options.isOptional === true && CLAUDE_AGENT_SDK_BINARY_PACKAGE_RE.test(packageName);
}

function isNonEmptyFile(filePath: string): boolean {
  try {
    const info = fs.statSync(filePath);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

function pruneDebugSymbols(dirPath: string): void {
  if (!fs.existsSync(dirPath)) return;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      pruneDebugSymbols(fullPath);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.pdb')) {
      fs.rmSync(fullPath, { force: true });
    }
  }
}

function removeIfEmptyDir(dirPath: string): void {
  try {
    if (fs.statSync(dirPath).isDirectory() && fs.readdirSync(dirPath).length === 0) {
      fs.rmdirSync(dirPath);
    }
  } catch {
  }
}

function prepareLinuxNodePtyPrebuild(nodePtyDir: string, arch: string): string {
  const target = `linux-${arch}`;
  const nativePath = path.join(nodePtyDir, 'prebuilds', target, 'pty.node');
  if (!isNonEmptyFile(nativePath)) {
    throw new Error(`[host:build] node-pty native addon for ${target} is missing or empty: ${nativePath}`);
  }
  const prebuildsDir = path.join(nodePtyDir, 'prebuilds');
  for (const entry of fs.readdirSync(prebuildsDir, { withFileTypes: true })) {
    if (entry.name !== target) fs.rmSync(path.join(prebuildsDir, entry.name), { recursive: true, force: true });
  }
  fs.rmSync(path.join(nodePtyDir, 'build'), { recursive: true, force: true });
  fs.rmSync(path.join(nodePtyDir, 'third_party', 'conpty'), { recursive: true, force: true });
  removeIfEmptyDir(path.join(nodePtyDir, 'third_party'));
  return nativePath;
}

function prepareHostNodePty(stagingDir: string, platform: string, arch: string): string {
  if (platform === 'linux') {
    return prepareLinuxNodePtyPrebuild(path.join(stagingDir, 'node_modules', 'node-pty'), arch);
  }
  const nodePty = preparePackagedNodePty(stagingDir, platform, arch);
  if (nodePty.rebuild && !isNonEmptyFile(nodePty.nativePath)) {
    throw new Error(
      `[host:build] node-pty native addon for ${platform}-${arch} is missing or empty: ${nodePty.nativePath}`,
    );
  }
  return nodePty.nativePath;
}

export function pruneHostPackagedRuntime(
  stagingDir: string,
  options: { platform?: string; arch?: string } = {},
): { nodePtyNativePath: string } {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const nodePtyNativePath = prepareHostNodePty(stagingDir, platform, arch);
  const nodePtyDir = path.join(stagingDir, 'node_modules', 'node-pty');
  pruneDebugSymbols(path.join(nodePtyDir, 'build'));
  removeIfEmptyDir(path.join(nodePtyDir, 'prebuilds'));
  removeIfEmptyDir(path.join(nodePtyDir, 'build', 'Release'));
  removeIfEmptyDir(path.join(nodePtyDir, 'build', 'Debug'));
  removeIfEmptyDir(path.join(nodePtyDir, 'build'));
  prunePackagedRuntime(stagingDir);
  return { nodePtyNativePath };
}
