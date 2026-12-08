import path from 'node:path';

import { throwIpcError } from './utils/ipcValidate.js';

export interface OpenWithApp {
  id: string;
  label: string;
  iconDataUrl?: string;
}

export interface ListOpenWithAppsResult {
  success: boolean;
  apps: OpenWithApp[];
  error?: string;
}

export interface OpenWithDeps {
  platform: NodeJS.Platform;
  isPathAllowed(absPath: string): boolean;
  fileExists(absPath: string): boolean;
  regQuery(keyPath: string, args?: string[]): Promise<string>;
  getAppIcon(exePath: string): Promise<string | null>;
  spawnDetached(command: string, args: string[]): void;
}

export interface OpenWithHandlers {
  list(params: { filePath: string }): Promise<ListOpenWithAppsResult>;
  open(params: { filePath: string; appId: string }): Promise<void>;
}

const MAX_APPS = 12;

const HOST_EXE_DENYLIST = new Set([
  'rundll32.exe',
  'dllhost.exe',
  'openwith.exe',
  'explorer.exe',
  'cmd.exe',
  'powershell.exe',
  'wscript.exe',
  'cscript.exe',
  'mshta.exe',
]);

export function expandWindowsEnv(value: string, env: Record<string, string | undefined>): string {
  return value.replace(/%([^%]+)%/g, (raw, name: string) => env[name] ?? env[name.toUpperCase()] ?? raw);
}

export function parseCommandLineExe(command: string): string | null {
  const trimmed = command.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('"')) {
    const end = trimmed.indexOf('"', 1);
    return end > 1 ? trimmed.slice(1, end) : null;
  }
  const m = trimmed.match(/^(.*?\.exe)(?=\s|$)/i);
  return m ? m[1] : trimmed.split(/\s+/)[0] ?? null;
}

export function splitWindowsCommandLine(command: string): string[] {
  const args: string[] = [];
  let current = '';
  let inQuotes = false;
  let hasToken = false;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (ch === '\\') {
      let slashes = 0;
      while (command[i] === '\\') {
        slashes += 1;
        i += 1;
      }
      if (command[i] === '"') {
        current += '\\'.repeat(Math.floor(slashes / 2));
        if (slashes % 2 === 1) current += '"';
        else inQuotes = !inQuotes;
      } else {
        current += '\\'.repeat(slashes);
        i -= 1;
      }
      hasToken = true;
    } else if (ch === '"') {
      inQuotes = !inQuotes;
      hasToken = true;
    } else if ((ch === ' ' || ch === '\t') && !inQuotes) {
      if (hasToken) args.push(current);
      current = '';
      hasToken = false;
    } else {
      current += ch;
      hasToken = true;
    }
  }
  if (hasToken) args.push(current);
  return args;
}

const FILE_PLACEHOLDER = /%[1Ll]/;

export function registeredLaunchArgs(
  command: string | null | undefined,
  filePath: string,
  env: Record<string, string | undefined> = process.env,
): string[] | null {
  if (!command) return null;
  const trimmed = command.trim();
  const exe = parseCommandLineExe(trimmed);
  if (!exe) return null;
  const argumentStart = exe.length + (trimmed.startsWith('"') ? 2 : 0);
  const tokens = splitWindowsCommandLine(trimmed.slice(argumentStart))
    .map((token) => expandWindowsEnv(token, env));
  const at = tokens.findIndex((token) => FILE_PLACEHOLDER.test(token));
  if (at <= 0) return null;
  if (!tokens.slice(0, at).some((token) => !/^[-/]/.test(token))) return null;
  const args: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (FILE_PLACEHOLDER.test(token)) args.push(token.replace(/%[1Ll]/g, () => filePath));
    else if (!/%[^%\s]/.test(token)) args.push(token);
  }
  return args;
}

const CODEPAGE_DECODER_LABELS: Record<number, string> = {
  932: 'shift_jis',
  936: 'gb18030',
  949: 'euc-kr',
  950: 'big5',
  866: 'ibm866',
  874: 'windows-874',
  1250: 'windows-1250',
  1251: 'windows-1251',
  1252: 'windows-1252',
  1253: 'windows-1253',
  1254: 'windows-1254',
  1255: 'windows-1255',
  1256: 'windows-1256',
  1257: 'windows-1257',
  1258: 'windows-1258',
  65001: 'utf-8',
};

export function parseChcpCodepage(stdout: string): number | null {
  const digits = stdout.match(/\d+/g)?.pop();
  return digits ? Number(digits) : null;
}

export function decodeRegOutput(data: Uint8Array, codepage: number | null): string {
  const label = (codepage != null && CODEPAGE_DECODER_LABELS[codepage]) || 'utf-8';
  try {
    return new TextDecoder(label).decode(data);
  } catch {
    return new TextDecoder('utf-8').decode(data);
  }
}

export function parseRegValues(stdout: string): Array<{ name: string; data: string }> {
  const out: Array<{ name: string; data: string }> = [];
  for (const line of stdout.split(/\r?\n/)) {
    const m = line.match(/^\s{2,}(\S(?:.*?\S)?)\s+(REG_[A-Z_]+)\s+(.*)$/);
    if (m) out.push({ name: m[1], data: m[3].trim() });
  }
  return out;
}

export function parseRegSubkeys(stdout: string, parentKey: string): string[] {
  const prefix = parentKey.replace(/\\+$/, '').toLowerCase() + '\\';
  const out: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const t = line.trim();
    if (t.toLowerCase().startsWith(prefix)) out.push(t.slice(prefix.length));
  }
  return out;
}

interface ResolvedApp {
  exePath: string;
  label: string;
  command: string | null;
}

interface CachedApp {
  exePath: string;
  command: string | null;
}

function dedupeKey(exePath: string): string {
  return exePath.toLowerCase();
}

export function createOpenWithHandlers(deps: OpenWithDeps): OpenWithHandlers {
  const platformPath = deps.platform === 'win32' ? path.win32 : path.posix;
  const appCacheByExt = new Map<string, Map<string, CachedApp>>();

  function assertOpenableFile(filePath: string): void {
    if (typeof filePath !== 'string' || !platformPath.isAbsolute(filePath)) {
      throwIpcError('INVALID_PARAMS', 'filePath must be absolute');
    }
    if (!deps.isPathAllowed(filePath)) {
      throwIpcError('PERMISSION_DENIED', '不允许访问该路径');
    }
    if (!deps.fileExists(filePath)) {
      throwIpcError('NOT_FOUND', '文件不存在');
    }
  }

  async function resolveExeReference(exeName: string): Promise<ResolvedApp | null> {
    const appKey = `HKCR\\Applications\\${exeName}`;
    const cmdOut = await deps.regQuery(`${appKey}\\shell\\open\\command`, ['/ve']);
    const registered = parseRegValues(cmdOut)[0]?.data ?? '';
    let exePath = parseCommandLineExe(registered);
    const command = exePath ? registered : null;
    if (!exePath) {
      const appPathsOut = await deps.regQuery(
        `HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exeName}`,
        ['/ve'],
      );
      exePath = parseRegValues(appPathsOut)[0]?.data?.trim() || null;
    }
    if (exePath) exePath = expandWindowsEnv(exePath, process.env);
    if (!exePath || !deps.fileExists(exePath)) return null;

    const friendlyOut = await deps.regQuery(appKey, ['/v', 'FriendlyAppName']);
    const friendly = parseRegValues(friendlyOut)[0]?.data;
    const label =
      friendly && !friendly.startsWith('@') ? friendly : platformPath.basename(exePath, platformPath.extname(exePath));
    return { exePath, label, command };
  }

  async function resolveProgIdReference(progId: string): Promise<ResolvedApp | null> {
    const cmdOut = await deps.regQuery(`HKCR\\${progId}\\shell\\open\\command`, ['/ve']);
    const command = parseRegValues(cmdOut)[0]?.data ?? '';
    const parsed = parseCommandLineExe(command);
    const exePath = parsed ? expandWindowsEnv(parsed, process.env) : null;
    if (!exePath || !deps.fileExists(exePath)) return null;

    const nameOut = await deps.regQuery(`HKCR\\${progId}`, ['/ve']);
    const friendly = parseRegValues(nameOut)[0]?.data;
    const label =
      friendly && !friendly.startsWith('@') ? friendly : platformPath.basename(exePath, platformPath.extname(exePath));
    return { exePath, label, command };
  }

  async function listWindowsApps(ext: string): Promise<ResolvedApp[]> {
    const fileExtsKey = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\${ext}`;

    const exeNames = new Set<string>();
    const progIds = new Set<string>();

    const mruOut = await deps.regQuery(`${fileExtsKey}\\OpenWithList`);
    for (const v of parseRegValues(mruOut)) {
      if (v.name.toLowerCase() !== 'mrulist' && /\.exe$/i.test(v.data)) exeNames.add(v.data);
    }
    const hkcrListKey = `HKCR\\${ext}\\OpenWithList`;
    for (const sub of parseRegSubkeys(await deps.regQuery(hkcrListKey), hkcrListKey)) {
      if (/\.exe$/i.test(sub)) exeNames.add(sub);
    }
    for (const src of [`${fileExtsKey}\\OpenWithProgids`, `HKCR\\${ext}\\OpenWithProgids`]) {
      for (const v of parseRegValues(await deps.regQuery(src))) {
        if (v.name && v.name !== '(Default)') progIds.add(v.name);
      }
    }
    const defaultProgId = parseRegValues(await deps.regQuery(`HKCR\\${ext}`, ['/ve']))[0]?.data;
    if (defaultProgId) progIds.add(defaultProgId);

    const seen = new Set<string>();
    const apps: ResolvedApp[] = [];
    const push = (r: ResolvedApp | null): void => {
      if (!r) return;
      if (HOST_EXE_DENYLIST.has(platformPath.basename(r.exePath).toLowerCase())) return;
      const key = dedupeKey(r.exePath);
      if (seen.has(key)) return;
      seen.add(key);
      apps.push(r);
    };
    for (const exe of exeNames) {
      if (apps.length >= MAX_APPS) break;
      push(await resolveExeReference(exe));
    }
    for (const progId of progIds) {
      if (apps.length >= MAX_APPS) break;
      push(await resolveProgIdReference(progId));
    }
    return apps;
  }

  return {
    async list({ filePath }) {
      try {
        assertOpenableFile(filePath);
      } catch (err) {
        return { success: false, apps: [], error: err instanceof Error ? err.message : String(err) };
      }
      if (deps.platform !== 'win32') {
        return { success: true, apps: [] };
      }
      const ext = platformPath.extname(filePath).toLowerCase();
      if (!ext) return { success: true, apps: [] };
      try {
        const resolved = await listWindowsApps(ext);
        const idMap = new Map<string, CachedApp>();
        const apps: OpenWithApp[] = await Promise.all(
          resolved.map(async (r, i) => {
            const id = `owa-${i}-${platformPath.basename(r.exePath).toLowerCase()}`;
            idMap.set(id, { exePath: r.exePath, command: r.command });
            const iconDataUrl = (await deps.getAppIcon(r.exePath)) ?? undefined;
            return { id, label: r.label, ...(iconDataUrl ? { iconDataUrl } : {}) };
          }),
        );
        appCacheByExt.set(ext, idMap);
        return { success: true, apps };
      } catch (err) {
        return { success: false, apps: [], error: err instanceof Error ? err.message : String(err) };
      }
    },

    async open({ filePath, appId }) {
      assertOpenableFile(filePath);
      if (typeof appId !== 'string' || !appId) throwIpcError('INVALID_PARAMS', 'appId required');
      const ext = platformPath.extname(filePath).toLowerCase();
      const app = appCacheByExt.get(ext)?.get(appId);
      if (!app) throwIpcError('NOT_FOUND', '应用引用已失效,请重新打开菜单');
      if (!deps.fileExists(app.exePath)) throwIpcError('NOT_FOUND', '应用不存在');
      deps.spawnDetached(app.exePath, registeredLaunchArgs(app.command, filePath) ?? [filePath]);
    },
  };
}
