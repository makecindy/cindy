import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { usablePnpmExecPath } from '../../../../scripts/shared/pnpm-invocation.mjs';

// Choose only CLI locations. Fresh benchmark homes must not inherit registry
// credentials or npm configuration from the interactive account.
export function devPnpmEnvironment(root, env = process.env, {platform = process.platform, execPath = process.execPath} = {}) {
  if (platform !== 'win32') return {};
  const current = usablePnpmExecPath(env.npm_execpath, existsSync);
  const fallback = current && path.isAbsolute(current) ? {npm_execpath:current} : {};
  const pin = JSON.parse(readFileSync(path.join(root,'package.json'),'utf8')).packageManager;
  const match = /^pnpm@(\d+\.\d+\.\d+(?:-[\w.-]+)?)\+(sha(?:224|256|384|512)\.[a-f0-9]+)$/i.exec(pin ?? '');
  const nodeDir = path.dirname(execPath);
  const shims = path.join(nodeDir,'node_modules','corepack','shims');
  if (!match || !existsSync(path.join(shims,'pnpm.cmd'))) return fallback;
  const homes = [env.COREPACK_HOME, env.LOCALAPPDATA && path.join(env.LOCALAPPDATA,'node','corepack')];
  for (const home of new Set(homes.filter(Boolean))) {
    try {
      if (!path.isAbsolute(home)) continue;
      const directory = path.join(home,'v1','pnpm',match[1]);
      const receipt = JSON.parse(readFileSync(path.join(directory,'.corepack'),'utf8'));
      const pkg = JSON.parse(readFileSync(path.join(directory,'package.json'),'utf8'));
      if (receipt.locator?.name !== 'pnpm' || receipt.hash !== match[2] ||
          pkg.name !== 'pnpm' || pkg.version !== match[1] || typeof pkg.bin?.pnpm !== 'string') continue;
      const entry = path.resolve(directory,pkg.bin.pnpm);
      if (path.dirname(entry) !== path.join(directory,'bin') || !existsSync(entry)) continue;
      const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH';
      const original = (env[pathKey] ?? '').split(path.delimiter);
      const search = [shims,nodeDir,...original.filter(dir => ![shims,nodeDir].some(p => p.toLowerCase() === dir.toLowerCase()))];
      return {[pathKey]:search.join(path.delimiter),npm_execpath:entry,COREPACK_HOME:home,COREPACK_ENABLE_NETWORK:'0'};
    } catch {
      // A missing/older cache must leave the existing pnpm installation usable.
    }
  }
  return fallback;
}
