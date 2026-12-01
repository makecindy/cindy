/**
 * One-command launcher for Cindy Host + Web UI sharing the installed Desktop profile.
 *
 * Usage:
 *   pnpm --filter @cindy/host web                                        # Local use (reuses Desktop config, opens browser)
 *   pnpm --filter @cindy/host web -- --lan                               # LAN / Tailscale (auto-generates passcode, prints URLs)
 *   pnpm --filter @cindy/host web -- --lan --password <passcode>         # LAN / Tailscale with chosen passcode (>= 8 chars)
 *   pnpm --filter @cindy/host web -- --url https://cindy.example.com --password <passcode>
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { openHostBrowser, validateRemoteWebUrl } from '../apps/host/src/browser-open.mjs';
import { readAllowedWebOrigins, readHostBindAddress, readWebPassword } from '../apps/host/src/web-auth.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RENDERER_INDEX = path.join(ROOT, 'apps/desktop/.vite/renderer/main_window/index.html');
const HOST_NODE_ARGS = ['--import', 'tsx', '--import', './apps/host/src/loaders/register-raw.mjs', 'apps/host/src/main.ts'];

function resolveAppDataRoot({ env = process.env, platform = process.platform, homeDir = os.homedir() } = {}) {
  if (platform === 'darwin') return path.join(homeDir, 'Library', 'Application Support');
  if (platform === 'win32') return env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
  return env.XDG_CONFIG_HOME || path.join(homeDir, '.config');
}

function hasOwnerDb(dir, readdirSync = fs.readdirSync) {
  try {
    return readdirSync(dir).some(name => /^cindy-.+\.db$/.test(name) && !name.includes('.lock'));
  } catch {
    return false;
  }
}

/**
 * Resolve the Desktop Cindy profile directory to share with Host.
 * Explicit CINDY_HOST_DATA_DIR / XDT_USER_DATA_DIR always wins; otherwise prefer
 * the installed Desktop folder that already has an owner database.
 */
export function resolveDesktopProfileDir({
  env = process.env,
  region = '',
  dataDir = '',
  platform = process.platform,
  homeDir = os.homedir(),
  existsSync = fs.existsSync,
  readdirSync = fs.readdirSync,
} = {}) {
  const explicit = dataDir.trim() || env.CINDY_HOST_DATA_DIR?.trim() || env.XDT_USER_DATA_DIR?.trim();
  if (explicit) return path.resolve(explicit);
  const appData = resolveAppDataRoot({ env, platform, homeDir });
  const effectiveRegion = (region || env.CINDY_HOST_REGION || 'global').trim();
  const candidates = effectiveRegion === 'cn'
    ? [path.join(appData, 'Cindy'), path.join(appData, 'CindyGlobal')]
    : [path.join(appData, 'CindyGlobal'), path.join(appData, 'Cindy')];
  for (const candidate of candidates) {
    if (existsSync(candidate) && hasOwnerDb(candidate, readdirSync)) return candidate;
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

export function generateAccessPassword() {
  // 16-char URL-safe alphanumeric passcode (no ambiguous punctuation) for easy typing on another machine.
  return randomBytes(12).toString('base64url');
}

export function parseHostWebArgs(argv = [], env = process.env) {
  const tokens = argv[0] === '--' ? argv.slice(1) : [...argv];
  const opts = {
    help: false,
    lan: false,
    bind: env.CINDY_HOST_BIND?.trim() || '',
    port: Number(env.CINDY_HOST_PORT || '3456'),
    passcode: env.CINDY_HOST_WEB_PASSWORD?.trim() || '',
    generatedPasscode: false,
    url: '',
    dataDir: '',
    owner: env.CINDY_HOST_OWNER?.trim() || '',
    region: env.CINDY_HOST_REGION?.trim() || '',
    noOpen: false,
  };
  const takeValue = (index, flag) => {
    const value = tokens[index + 1];
    if (!value || value.startsWith('-')) throw new Error(`Missing value for ${flag}`);
    return value;
  };
  for (let i = 0; i < tokens.length; i++) {
    const arg = tokens[i];
    if (arg === '-h' || arg === '--help') { opts.help = true; continue; }
    if (arg === '--lan') { opts.lan = true; continue; }
    if (arg === '--no-open') { opts.noOpen = true; continue; }
    if (arg === '--bind') { opts.bind = takeValue(i, arg); i++; continue; }
    if (arg.startsWith('--bind=')) { opts.bind = arg.slice('--bind='.length); continue; }
    if (arg === '--port') { opts.port = Number(takeValue(i, arg)); i++; continue; }
    if (arg.startsWith('--port=')) { opts.port = Number(arg.slice('--port='.length)); continue; }
    if (arg === '--password' || arg === '--passcode') { opts.passcode = takeValue(i, arg); i++; continue; }
    if (arg.startsWith('--password=')) { opts.passcode = arg.slice('--password='.length); continue; }
    if (arg.startsWith('--passcode=')) { opts.passcode = arg.slice('--passcode='.length); continue; }
    if (arg === '--url') { opts.url = takeValue(i, arg); i++; continue; }
    if (arg.startsWith('--url=')) { opts.url = arg.slice('--url='.length); continue; }
    if (arg === '--data-dir') { opts.dataDir = takeValue(i, arg); i++; continue; }
    if (arg.startsWith('--data-dir=')) { opts.dataDir = arg.slice('--data-dir='.length); continue; }
    if (arg === '--owner') { opts.owner = takeValue(i, arg); i++; continue; }
    if (arg.startsWith('--owner=')) { opts.owner = arg.slice('--owner='.length); continue; }
    if (arg === '--region') { opts.region = takeValue(i, arg); i++; continue; }
    if (arg.startsWith('--region=')) { opts.region = arg.slice('--region='.length); continue; }
    throw new Error(`Unknown option: ${arg}`);
  }
  if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) {
    throw new Error('Port must be an integer between 1 and 65535');
  }
  if (opts.lan && !opts.bind) opts.bind = '0.0.0.0';
  const allowedOrigins = opts.url
    ? [...new Set([...readAllowedWebOrigins(env.CINDY_HOST_ALLOW_ORIGINS ?? ''), validateRemoteWebUrl(opts.url)])]
    : readAllowedWebOrigins(env.CINDY_HOST_ALLOW_ORIGINS ?? '');
  if (opts.url && !opts.url.startsWith('https://')) {
    throw new Error('--url must be an HTTPS origin (e.g. https://cindy.example.com)');
  }
  const wantsNonLoopback = Boolean(opts.bind && !['127.0.0.1', '::1', 'localhost'].includes(opts.bind));
  if (wantsNonLoopback && !opts.passcode) {
    opts.passcode = generateAccessPassword();
    opts.generatedPasscode = true;
  }
  const webPasscode = readWebPassword(opts.passcode);
  const hostBind = readHostBindAddress(opts.bind, { webPassword: webPasscode, allowedOrigins });
  return {
    ...opts,
    passcode: webPasscode,
    bind: hostBind.host,
    isLanBind: hostBind.isLanBind,
    allowedOrigins,
  };
}

export function listLanAddresses(interfaces = os.networkInterfaces()) {
  const addresses = [];
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      addresses.push(entry.address);
    }
  }
  return [...new Set(addresses)];
}

function printUsage() {
  console.log([
    'Cindy Host 网页端一键启动工具（默认共享本机桌面客户端配置）',
    '',
    '用法:',
    '  pnpm --filter @cindy/host web                                       本机启动并自动打开浏览器',
    '  pnpm --filter @cindy/host web -- --lan                              局域网/Tailscale 访问（自动生成密码）',
    '  pnpm --filter @cindy/host web -- --lan --password <至少8位密码>      局域网/Tailscale 指定固定密码',
    '  pnpm --filter @cindy/host web -- --url https://你的域名 --password <密码>  配合 HTTPS 反代使用',
    '  （也可直接运行 node scripts/host-web.mjs --lan）',
    '',
    '常用参数:',
    '  --lan                 监听 0.0.0.0，允许局域网或 Tailscale 内网其他电脑直接访问',
    '  --bind <IP>           指定监听 IP（如只监听 Tailscale 网卡 IP）',
    '  --port <端口>          指定端口（默认 3456）',
    '  --password <密码>      设置网页登录密码（至少 8 位；--lan 未传时自动生成）',
    '  --url <HTTPS地址>      配置反代公开域名（自动加入 CINDY_HOST_ALLOW_ORIGINS）',
    '  --data-dir <目录>      指定数据目录（默认自动复用 ~/.config/CindyGlobal 等桌面配置目录）',
    '  --owner <账号ID>       存在多个账号库时显式指定账号',
    '  --region <global|cn>   指定区域（默认 global）',
    '  --no-open             启动后不自动拉起本机浏览器',
  ].join('\n'));
}

async function probeHealth(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, {
      redirect: 'error',
      signal: AbortSignal.timeout(1000),
    });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

function ensureWebBundle() {
  if (fs.existsSync(RENDERER_INDEX)) return;
  console.log('未找到网页构建产物，正在自动构建桌面 renderer 静态文件（只需一次）…');
  const pnpmBin = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  const result = spawnSync(pnpmBin, ['--filter', 'desktop', 'exec', 'vite', 'build', '--config', 'vite.renderer.config.ts'], {
    cwd: ROOT,
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`构建网页静态产物失败（exit ${result.status ?? result.signal}）`);
}

function printReadyBanner({ dataDir, opts, health, pairLink }) {
  const lines = [
    '',
    '============================================================',
    'Cindy Host 网页端已就绪（与桌面客户端共享同一套配置）',
    `配置目录: ${dataDir}`,
    `本机地址: http://127.0.0.1:${opts.port}`,
  ];
  if (opts.url) {
    lines.push(`远程地址: ${opts.url}`);
  }
  if (opts.isLanBind) {
    const ips = opts.bind === '0.0.0.0' ? listLanAddresses() : [opts.bind];
    if (ips.length > 0) {
      lines.push('其他电脑访问地址:');
      for (const ip of ips) lines.push(`  - http://${ip}:${opts.port}`);
    }
  }
  if (opts.passcode) {
    const tag = opts.generatedPasscode ? '（本次启动自动生成，重启会变化；可用 --password 固定）' : '（已使用你指定的密码）';
    lines.push(`网页登录密码: ${opts.passcode} ${tag}`);
    lines.push('在另一台电脑浏览器打开上方地址 → 输入密码即可直接进入（记住 12 小时）。');
  } else if (pairLink) {
    lines.push(`一次性配对链接（60 秒有效）: ${pairLink}`);
  }
  if (health?.profileHold || health?.runtime?.held) {
    lines.push('提示: 检测到本机桌面客户端正在运行，当前处于只读保护模式；如需从网页发消息或修改设置，请先关闭独立桌面客户端。');
  }
  lines.push('按 Ctrl+C 停止服务。');
  lines.push('============================================================');
  lines.push('');
  console.log(lines.join('\n'));
}

async function main() {
  const opts = parseHostWebArgs(process.argv.slice(2), process.env);
  if (opts.help) {
    printUsage();
    return;
  }
  const dataDir = resolveDesktopProfileDir({ env: process.env, region: opts.region, dataDir: opts.dataDir });
  ensureWebBundle();

  const existing = await probeHealth(opts.port);
  if (existing) {
    console.log(`检测到端口 ${opts.port} 上已有 Cindy Host 在运行。`);
    if (!opts.noOpen && !opts.isLanBind && !opts.url) {
      try {
        await openHostBrowser(dataDir);
        console.log('已在浏览器中打开 Cindy Host。');
        return;
      } catch {
        // Fall through to print guidance.
      }
    }
    const pairLink = opts.passcode ? null : await openHostBrowser(dataDir, {
      url: opts.url || `http://127.0.0.1:${opts.port}`,
      print: true,
    }).catch(() => null);
    printReadyBanner({ dataDir, opts, health: existing, pairLink });
    return;
  }

  const childEnv = {
    ...process.env,
    CINDY_HOST_DATA_DIR: dataDir,
    CINDY_HOST_PORT: String(opts.port),
    CINDY_HOST_BIND: opts.bind,
    ...(opts.passcode ? { CINDY_HOST_WEB_PASSWORD: opts.passcode } : {}),
    ...(opts.allowedOrigins.length > 0 ? { CINDY_HOST_ALLOW_ORIGINS: opts.allowedOrigins.join(',') } : {}),
    ...(opts.owner ? { CINDY_HOST_OWNER: opts.owner } : {}),
    ...(opts.region ? { CINDY_HOST_REGION: opts.region } : {}),
  };
  delete childEnv.CINDY_HOST_API;

  const child = spawn(process.execPath, [...HOST_NODE_ARGS, 'serve'], {
    cwd: ROOT,
    env: childEnv,
    stdio: 'inherit',
  });
  let ended = false;
  child.once('exit', (code, signal) => {
    ended = true;
    process.exitCode = code ?? (signal ? 0 : 1);
  });
  child.once('error', error => {
    ended = true;
    console.error(error.message);
    process.exitCode = 1;
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => child.kill(signal));
  }

  let health = null;
  for (let attempt = 0; attempt < 90 && !ended; attempt++) {
    health = await probeHealth(opts.port);
    if (health) break;
    await delay(500);
  }
  if (!health) {
    if (!ended) console.error('Host 启动超时，请查看上方日志。');
    return;
  }

  let pairLink = null;
  if (!opts.passcode && !opts.isLanBind && !opts.url && !opts.noOpen) {
    try {
      await openHostBrowser(dataDir);
      console.log('已自动在浏览器中打开 Cindy Host。');
    } catch {
      pairLink = await openHostBrowser(dataDir, { url: `http://127.0.0.1:${opts.port}`, print: true }).catch(() => null);
    }
  } else if (!opts.passcode) {
    pairLink = await openHostBrowser(dataDir, {
      url: opts.url || `http://127.0.0.1:${opts.port}`,
      print: true,
    }).catch(() => null);
  }
  printReadyBanner({ dataDir, opts, health, pairLink });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
