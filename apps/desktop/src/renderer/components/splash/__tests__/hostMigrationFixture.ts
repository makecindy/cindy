import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { DbMigrationStartupProgress } from '../../../../shared/localDbMigration';

export async function startBackup(t: { onTestFinished: (fn: () => Promise<void>) => void }) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cindy-startup-migration-'));
  const home = path.join(root, 'home');
  const owner = 'archived-input-owner';
  const host = path.resolve(process.cwd(), '../host');
  const endpoint = 'https://fixture.invalid';
  await mkdir(home);
  await writeFile(path.join(root, 'endpoint.global.json'), JSON.stringify({
    authApiBaseUrl: endpoint, modelAccessApiBaseUrl: endpoint, deviceLinkApiBaseUrl: endpoint,
  }));
  const db = new Database(path.join(root, 'cindy-' + owner + '.db'));
  try { db.exec('CREATE TABLE padding(bytes BLOB); INSERT INTO padding VALUES(zeroblob(35651584))'); }
  finally { db.close(); }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|systemroot|tmpdir|tmp|temp|lang|tsx_disable_cache|CINDY_TEST_SLOW_FS.*)$/i.test(key)));
  const child = spawn(process.execPath, ['--require', './src/test-support/exit-on-test-disconnect.cjs',
    '--import', 'tsx', '--import', './src/loaders/register-raw.mjs',
    '--import', './src/test-support/archived-input-account.mjs', 'src/test-support/migration-backup-latch.ts', 'serve'], { cwd: host, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env: { ...env,
      HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home,
      CINDY_HOST_DATA_DIR: root, CINDY_HOST_APP_DATA_DIR: home, CINDY_HOST_ENDPOINT_DIR: root,
      CINDY_HOST_OWNER: owner, CINDY_HOST_PORT: '0', CINDY_HOST_REGION: 'global',
      XDT_DEVICE_ID_OVERRIDE: 'migration-fixture', XDT_DISABLE_MODELS_FETCH: '1',
    } });
  const exited = once(child, 'exit');
  let output = '';
  for (const pipe of [child.stdout!, child.stderr!]) pipe.on('data', chunk => { output = (output + chunk).slice(-5000); });
  t.onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      if (process.platform === 'win32' && child.pid) {
        spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      }
      child.kill('SIGKILL');
    }
    await exited;
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const [status] = await Promise.race([once(child, 'message'), exited.then(() => { throw new Error(output); })]);
  const config = { ...JSON.parse(await readFile(path.join(root, 'host-endpoint.json'), 'utf8')),
    token: (await readFile(path.join(root, 'host-api-token'), 'utf8')).trim() };
  return { config, home, status: status as { state: DbMigrationStartupProgress; installed: boolean }, release: () => child.send('release') };
}
