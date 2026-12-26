import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const zh = new Intl.DateTimeFormat().resolvedOptions().locale.startsWith('zh');
const say = (cn, en) => zh ? cn : en;
const host = ['./bin/node', './bin/host.mjs', 'unattended'];

function run(args, capture = false) {
  const [command, ...values] = args;
  return spawnSync(command, values, capture
    ? { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 }
    : { stdio: 'inherit' });
}

function status() {
  const result = run([...host, 'status'], true);
  if (result.status !== 0 && result.status !== 1) return null;
  try { return JSON.parse(result.stdout); } catch { return null; }
}

async function prompt(question) {
  const reader = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await reader.question(question)).trim().toLowerCase() === 'y';
  } finally { reader.close(); }
}

export async function setup(action, ports = {
  platform: process.platform, status, prompt, write: console.log, delay,
  admin: step => run(['/usr/bin/sudo', './bin/cindy-boot', step]).status === 0,
  account: (...args) => run([...host, ...args], args[0] === 'remote').status === 0,
}) {
  const { platform, write, account, admin } = ports;
  if (!['enable', 'disable'].includes(action) || !['darwin', 'linux'].includes(platform)) throw new Error('Unsupported setup');
  const start = action === 'enable';
  write(say('请先等任务结束，再完全退出 Cindy（包括菜单栏或托盘）。', 'Let tasks finish, then quit Cindy, including the menu bar or tray.'));
  if (start) {
    write(say('首次使用会创建独立资料。停用后重新打开 Cindy 可查看原桌面记录。', 'First use creates a separate profile. Disable and reopen Cindy to see the original desktop history.'));
    write(say('启动盘需先解锁。已授权的设备将能远程处理任务并访问本机文件。', 'Your startup disk must be unlocked. Authorized devices will be able to run tasks and access files remotely.'));
  }
  const consent = start ? say('开启登录前启动并允许远程控制？', 'Start before desktop sign-in and allow remote control?')
    : say('关闭远程控制并停止开机服务？后台任务会中断，记录保留。', 'Turn off remote control and stop the boot service? Running tasks will stop. History is kept.');
  if (!await ports.prompt(consent + ' [y/N] ')) return 'cancelled';
  const check = ok => {
    if (!ok) throw new Error(say('步骤未完成，请查看上方提示。', 'Step failed. Check the message above.'));
  };
  if (!start) {
    if (!account('remote', 'disable')) write(say('未能撤销远程权限。下次开启前请核对授权。', 'Could not revoke remote access. Check permissions before enabling again.'));
    check(admin('disable'));
    write(say('已停用。请重新打开 Cindy。', 'Disabled. Reopen Cindy.'));
    return 'disabled';
  }
  if (platform === 'darwin') {
    check(admin('prepare'));
    check(account('login', '--no-open'));
  } else check(admin('login'));
  check(admin('enable'));
  write(say('已注册开机服务，正在检查连接…', 'Boot service registered. Checking connectivity…'));
  let requested = false;
  for (let attempt = 0; attempt < 20; attempt++) {
    const state = ports.status();
    if (state?.ready) {
      write(say('后台已联网。重新打开 Cindy 即可继续。', 'Online. Reopen Cindy to continue.'));
      return 'ready';
    }
    if (!requested && state?.registration === 'registered' && state.running && state.runtime === 'ready'
        && state.remoteEnabled === false) {
      requested = true;
      if (!account('remote', 'enable')) break;
    }
    await ports.delay(1500);
  }
  write(say('已注册，但尚未确认远程连接。请检查网络和授权。', 'Registered, but remote access is unconfirmed. Check connectivity and permissions.'));
  write('./cindy-host unattended status');
  write(say('如需撤销，请在本安装目录运行 ./disable-unattended.command', 'To undo, run ./disable-unattended.command from this installation.'));
  return 'pending';
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.stdin.isTTY || !process.stdout.isTTY || !process.getuid?.()) throw new Error('Run in a terminal as a regular user.');
  try {
    if (await setup(process.argv[2]) === 'pending') process.exitCode = 1;
  } catch (error) {
    process.exitCode = 1;
    console.error(error.message);
  }
  await prompt(say('按回车键退出。', 'Press Enter to close.'));
}
