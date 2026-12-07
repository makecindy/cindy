import { rmSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * 删除 Metro/Babel/Expo 缓存目录(幂等、best-effort,删不掉不抛错)。
 * @param {{ mobileDir: string, tmp?: string, log?: (m: string) => void }} opts
 * @returns {string[]} 实际删除的路径
 */
export function clearBundlerCache({ mobileDir, tmp = tmpdir(), log = () => {} }) {
  if (!mobileDir) throw new Error('clearBundlerCache requires mobileDir');
  const targets = [];
  const isMetroCacheDir = (name) =>
    name === 'metro-cache' ||
    name.startsWith('metro-cache-') ||
    name.startsWith('metro-bundler-') ||
    name.startsWith('metro-haste-map-') ||
    name.startsWith('haste-map-');
  try {
    for (const name of readdirSync(tmp)) {
      if (isMetroCacheDir(name)) targets.push(join(tmp, name));
    }
  } catch { }
  targets.push(join(mobileDir, 'node_modules', '.cache'));
  targets.push(join(mobileDir, '.expo'));

  const removed = [];
  for (const t of targets) {
    try {
      if (existsSync(t)) { rmSync(t, { recursive: true, force: true }); removed.push(t); }
    } catch { }
  }
  log(`  ✓ 已清 bundler 缓存(${removed.length} 处),确保 EXPO_PUBLIC_ 变更被重新内联`);
  return removed;
}
