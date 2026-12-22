import * as fs from 'node:fs';
import * as path from 'node:path';

export function preparePackagedNodePty(buildPath: string, platform: string, arch: string) {
  const packageDir = path.join(buildPath, 'node_modules', 'node-pty');
  if (platform !== 'win32' && platform !== 'darwin') {
    pruneOtherPrebuilds(packageDir);
    pruneBundledConptyCopies(packageDir);
    return {
      rebuild: true,
      nativePath: path.join(packageDir, 'build', 'Release', 'pty.node'),
    };
  }

  const prebuildDir = path.join(packageDir, 'prebuilds', `${platform}-${arch}`);
  const required =
    platform === 'win32'
      ? [
          'pty.node',
          'conpty.node',
          'conpty_console_list.node',
          'winpty-agent.exe',
          'winpty.dll',
          path.join('conpty', 'conpty.dll'),
          path.join('conpty', 'OpenConsole.exe'),
        ]
      : ['pty.node', 'spawn-helper'];
  const missing = required.filter((file) => {
    try {
      const info = fs.statSync(path.join(prebuildDir, file));
      return !info.isFile() || info.size === 0;
    } catch {
      return true;
    }
  });
  if (missing.length) {
    throw new Error(
      `[forge:afterCopy] node-pty prebuild for ${platform}-${arch} is incomplete: ${missing.join(', ')}. ` +
        'Reinstall workspace dependencies with pnpm install --force --frozen-lockfile, then package again.',
    );
  }

  pruneOtherPrebuilds(packageDir, `${platform}-${arch}`);
  pruneDebugSymbols(prebuildDir);
  pruneBundledConptyCopies(packageDir);

  for (const variant of ['Release', 'Debug']) {
    for (const file of ['pty.node', 'conpty.node', 'conpty_console_list.node']) {
      fs.rmSync(path.join(packageDir, 'build', variant, file), { force: true });
    }
  }
  if (platform === 'darwin') {
    fs.chmodSync(path.join(prebuildDir, 'spawn-helper'), 0o755);
  }
  return { rebuild: false, nativePath: path.join(prebuildDir, 'pty.node') };
}

function pruneBundledConptyCopies(packageDir: string): void {
  const thirdPartyDir = path.join(packageDir, 'third_party');
  if (fs.existsSync(thirdPartyDir) && fs.statSync(thirdPartyDir).isDirectory()) {
    fs.rmSync(path.join(thirdPartyDir, 'conpty'), { recursive: true, force: true });
    if (fs.readdirSync(thirdPartyDir).length === 0) {
      fs.rmdirSync(thirdPartyDir);
    }
  }
  for (const variant of ['Release', 'Debug']) {
    fs.rmSync(path.join(packageDir, 'build', variant, 'conpty'), {
      recursive: true,
      force: true,
    });
  }
}

function pruneDebugSymbols(dir: string): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      pruneDebugSymbols(fullPath);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.pdb')) {
      fs.rmSync(fullPath, { force: true });
    }
  }
}

function pruneOtherPrebuilds(packageDir: string, keep?: string): void {
  const prebuilds = path.join(packageDir, 'prebuilds');
  if (!fs.existsSync(prebuilds)) return;
  for (const entry of fs.readdirSync(prebuilds, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name !== keep) {
      fs.rmSync(path.join(prebuilds, entry.name), { recursive: true, force: true });
    }
  }
}
