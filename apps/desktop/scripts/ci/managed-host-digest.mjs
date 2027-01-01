import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const checker = fileURLToPath(new URL('../check-managed-host.mts', import.meta.url));

export function packWithManagedHost({ appPath, arch, managedHost }, pack) {
  const { sha256, version, region, commit } = managedHost;
  const resources = path.join(fs.realpathSync(appPath), 'Contents', 'Resources');
  function check(when) {
    const bundled = Boolean(fs.lstatSync(path.join(resources, 'cindy-host'), { throwIfNoEntry: false }));
    if (!sha256 && !bundled) return;
    if (!sha256) throw new Error('应用里带了 Host,必须传 --managed-host-sha256。填签 Host 时独立记下的摘要,不要从这个应用里现算');
    if (!bundled) throw new Error('传了 --managed-host-sha256,但应用里没有 Host');
    console.log(`==> 核对应用里的 Host(${when})...`);
    try {
      execFileSync(process.execPath, ['--import', 'tsx', checker, '--sha256', sha256, '--commit', commit,
        '--platform', 'darwin', '--arch', arch, '--version', version, '--region', region, '--resources', resources], {
        cwd: path.resolve(path.dirname(checker), '..'), stdio: 'inherit',
      });
    } catch (cause) {
      throw new Error(`${when}核对应用里的 Host 没有通过,不产出成品。原因见上方输出;Node 主版本和构建 Host 时不同也会这样`, { cause });
    }
  }
  check('签名前');
  const files = pack();
  try {
    check('签名后');
  } catch (error) {
    fs.rmSync(appPath, { recursive: true, force: true });
    throw error;
  }
  return files;
}
