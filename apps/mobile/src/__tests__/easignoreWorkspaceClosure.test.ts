import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const mobileDir = process.cwd();
const repoRoot = resolve(mobileDir, '..', '..');
const packagesDir = resolve(repoRoot, 'packages');

function readJson(path: string): { name?: string; dependencies?: Record<string, string>; devDependencies?: Record<string, string> } {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function buildNameToDir(): Map<string, string> {
  const map = new Map<string, string>();
  for (const dir of readdirSync(packagesDir)) {
    const pkgPath = resolve(packagesDir, dir, 'package.json');
    if (!existsSync(pkgPath)) continue;
    const name = readJson(pkgPath).name;
    if (name) map.set(name, dir);
  }
  return map;
}

function localDepNames(pkg: ReturnType<typeof readJson>, nameToDir: Map<string, string>): string[] {
  const all = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
  return Object.keys(all).filter((name) => nameToDir.has(name));
}

describe('EAS .easignore covers apps/mobile workspace dependency closure', () => {
  it('includes the generated legal notices consumed by the Expo config plugin', () => {
    const easignore = readFileSync(resolve(repoRoot, '.easignore'), 'utf8');

    expect(easignore).toMatch(/^docs$/m);
    expect(easignore).toMatch(/^!docs\/$/m);
    expect(easignore).toMatch(/^!docs\/legal\/$/m);
    expect(easignore).toMatch(/^!docs\/legal\/notices\/$/m);
    for (const artifact of [
      'mobile-ios.txt',
      'mobile-ios-restricted.txt',
      'mobile-android.txt',
      'mobile-android-restricted.txt',
    ]) {
      expect(easignore).toMatch(
        new RegExp(`^!docs/legal/notices/${artifact.replace('.', '\\.')}\\s*$`, 'm'),
      );
    }
  });

  it('includes the root postinstall skip path used by mobile EAS builds', () => {
    const easignore = readFileSync(resolve(repoRoot, '.easignore'), 'utf8');
    const easJson = readJson(resolve(mobileDir, 'eas.json')) as {
      build?: Record<string, { env?: Record<string, string> }>;
    };

    expect(easignore).toMatch(/^scripts\/\*$/m);
    expect(easignore).not.toMatch(/^!scripts$/m);
    expect(easignore).toMatch(/^!scripts\/ensure-agent-binaries\.mjs$/m);
    expect(easignore).toMatch(/^!scripts\/agent-binary-cdn-fallback\.mjs$/m);
    expect(easignore).toMatch(/^!scripts\/fix-node-pty-perms\.mjs$/m);
    expect(easignore).toMatch(/^!scripts\/shared$/m);
    expect(easignore).toMatch(
      /^!scripts\/shared\/client-endpoint-build-env\.cjs$/m,
    );
    expect(easignore).toMatch(/^!tools\/shared\/fetch-with-timeout\.mjs$/m);
    for (const profile of [
      'store-cn-base',
      'store-global-base',
      'adhoc',
    ]) {
      expect(easJson.build?.[profile]?.env?.XDT_SKIP_AGENT_BIN_INSTALL).toBe(
        '1',
      );
    }
  });

  it('每个被 apps/mobile 传递依赖的 workspace 包都在 .easignore 放行', () => {
    const nameToDir = buildNameToDir();
    const mobilePkg = readJson(resolve(mobileDir, 'package.json'));

    const closure = new Set<string>();
    const queue = localDepNames(mobilePkg, nameToDir).map((name) => nameToDir.get(name)!);
    while (queue.length > 0) {
      const dir = queue.shift()!;
      if (closure.has(dir)) continue;
      closure.add(dir);
      for (const depName of localDepNames(readJson(resolve(packagesDir, dir, 'package.json')), nameToDir)) {
        const depDir = nameToDir.get(depName)!;
        if (!closure.has(depDir)) queue.push(depDir);
      }
    }

    const easignore = readFileSync(resolve(repoRoot, '.easignore'), 'utf8');
    const isAllowlisted = (dir: string) =>
      new RegExp(String.raw`^!packages/${dir}(/\*\*)?\s*$`, 'm').test(easignore);

    const missing = [...closure].sort().filter((dir) => !isAllowlisted(dir));
    if (missing.length > 0) {
      const toAdd = missing.flatMap((d) => [`!packages/${d}`, `!packages/${d}/**`]).join('\n');
      throw new Error(
        `以下 workspace 包被 apps/mobile 依赖但未在 .easignore 放行,EAS 构建会失败:\n` +
        `  ${missing.join(', ')}\n请在 .easignore 的 packages 白名单区补:\n${toAdd}`,
      );
    }
    expect(missing).toEqual([]);
  });
});
