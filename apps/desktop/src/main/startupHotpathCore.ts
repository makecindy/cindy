import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const LEGACY_DEV_SHORTCUT_CLEANUP_MARKER = '.legacy-dev-shortcut-cleanup-v1';

export interface AppDisplayVersionInfo {
  display: string;
  detail: string;
}

export interface AppDisplayVersionDeps {
  isPackaged: () => boolean;
  getVersion: () => string;
  readGitTextSync: (args: readonly string[]) => string | null;
  readGitTextAsync: (args: readonly string[]) => Promise<string | null>;
}

export interface AppDisplayVersionCache {
  get: () => AppDisplayVersionInfo;
  prewarm: () => Promise<AppDisplayVersionInfo>;
}

function formatAppDisplayVersion(
  version: string,
  branch: string | null,
  sha: string | null,
): AppDisplayVersionInfo {
  const current = branch && sha ? `${branch}@${sha}` : sha;
  const display = current ? `${version} · ${current}` : version;
  return {
    display,
    detail: display,
  };
}

export function createAppDisplayVersionCache(
  deps: AppDisplayVersionDeps,
): AppDisplayVersionCache {
  let cached: AppDisplayVersionInfo | null = null;
  let prewarmPromise: Promise<AppDisplayVersionInfo> | null = null;

  const get = (): AppDisplayVersionInfo => {
    if (cached) return cached;
    const version = deps.getVersion();
    if (deps.isPackaged()) {
      cached = { display: version, detail: version };
      return cached;
    }
    const branch = deps.readGitTextSync(['branch', '--show-current']);
    const sha = deps.readGitTextSync(['rev-parse', '--short=7', 'HEAD']);
    cached = formatAppDisplayVersion(version, branch, sha);
    return cached;
  };

  const prewarm = (): Promise<AppDisplayVersionInfo> => {
    if (cached) return Promise.resolve(cached);
    if (prewarmPromise) return prewarmPromise;
    const version = deps.getVersion();
    if (deps.isPackaged()) {
      cached = { display: version, detail: version };
      return Promise.resolve(cached);
    }
    prewarmPromise = Promise.all([
      deps.readGitTextAsync(['branch', '--show-current']),
      deps.readGitTextAsync(['rev-parse', '--short=7', 'HEAD']),
    ])
      .then(([branch, sha]) => {
        if (!cached) {
          cached = formatAppDisplayVersion(version, branch, sha);
        }
        return cached;
      })
      .catch(() => {
        if (!cached) {
          cached = { display: version, detail: version };
        }
        return cached;
      });
    return prewarmPromise;
  };

  return { get, prewarm };
}

export function readGitTextAsyncDefault(
  cwd: string,
  args: readonly string[],
): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      'git',
      [...args],
      {
        cwd,
        windowsHide: true,
        encoding: 'utf8',
        timeout: 5_000,
      },
      (err, stdout) => {
        if (err) {
          resolve(null);
          return;
        }
        const value = stdout.trim();
        resolve(value || null);
      },
    );
  });
}

export type LegacyDevShortcutCleanupResult =
  | { status: 'skipped-platform' }
  | { status: 'skipped-no-appdata' }
  | { status: 'skipped-marker'; markerPath: string }
  | { status: 'cleaned'; markerWritten: boolean; scanned: boolean; removedKnown: boolean };

export interface PowerShellScanResult {
  ok: boolean;
  stdout: string;
  errorMessage?: string;
}

export interface CleanupLegacyDevShortcutDeps {
  platform: NodeJS.Platform;
  appData: string | undefined;
  userDataDir: string;
  isPackaged: boolean;
  existsSync?: (target: string) => boolean;
  unlinkSync?: (target: string) => void;
  writeMarker?: (markerPath: string, content: string) => Promise<void>;
  runPowerShellScan?: (startMenuDir: string, script: string) => Promise<PowerShellScanResult>;
  onInfo?: (message: string) => void;
  onWarn?: (message: string) => void;
}

export function buildLegacyDevShortcutPowerShellScript(startMenuDir: string): string {
  const psRoot = startMenuDir.replace(/'/g, "''");
  return (
    `$ErrorActionPreference = 'Stop'; ` +
    `$hadError = $false; ` +
    `$sh = New-Object -ComObject WScript.Shell; ` +
    `$root = '${psRoot}'; ` +
    `if (Test-Path -LiteralPath $root) { ` +
    `$scanErrors = @(); ` +
    `Get-ChildItem -LiteralPath $root -Recurse -Filter *.lnk -ErrorAction SilentlyContinue -ErrorVariable scanErrors | ForEach-Object { ` +
    `$item = $_; ` +
    `try { ` +
    `$lnk = $sh.CreateShortcut($item.FullName); ` +
    `if ($lnk.TargetPath -match '(?i)node_modules\\\\electron\\\\dist\\\\electron\\.exe$' -and -not $lnk.Arguments) { ` +
    `Remove-Item -LiteralPath $item.FullName -Force -ErrorAction Stop; ` +
    `Write-Output ('removed: ' + $item.FullName) ` +
    `} ` +
    `} catch { ` +
    `$hadError = $true; ` +
    `[Console]::Error.WriteLine(('failed: ' + $item.FullName + ': ' + $_.Exception.Message)) ` +
    `} ` +
    `}; ` +
    `if ($scanErrors.Count -gt 0) { ` +
    `$hadError = $true; ` +
    `foreach ($scanErr in $scanErrors) { ` +
    `[Console]::Error.WriteLine(('scan error: ' + $scanErr.Exception.Message)) ` +
    `} ` +
    `} ` +
    `}; ` +
    `if ($hadError) { exit 1 }`
  );
}

function defaultRunPowerShellScan(
  _startMenuDir: string,
  script: string,
): Promise<PowerShellScanResult> {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: 8_000, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          const detail = stderr?.trim() || err.message;
          resolve({ ok: false, stdout: stdout ?? '', errorMessage: detail });
          return;
        }
        resolve({ ok: true, stdout: stdout ?? '' });
      },
    );
  });
}

async function defaultWriteMarker(markerPath: string, content: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(markerPath), { recursive: true });
  await fs.promises.writeFile(markerPath, content, 'utf8');
}

export async function cleanupLegacyDevShortcutOnce(
  deps: CleanupLegacyDevShortcutDeps,
): Promise<LegacyDevShortcutCleanupResult> {
  if (deps.platform !== 'win32') return { status: 'skipped-platform' };
  if (!deps.appData) return { status: 'skipped-no-appdata' };

  const existsSync = deps.existsSync ?? fs.existsSync;
  const unlinkSync = deps.unlinkSync ?? fs.unlinkSync;
  const writeMarker = deps.writeMarker ?? defaultWriteMarker;
  const runPowerShellScan = deps.runPowerShellScan ?? defaultRunPowerShellScan;

  const startMenuDir = path.join(deps.appData, 'Microsoft\\Windows\\Start Menu\\Programs');
  const knownLnk = path.join(startMenuDir, 'XdtMakerDev.lnk');
  const markerPath = path.join(deps.userDataDir, LEGACY_DEV_SHORTCUT_CLEANUP_MARKER);

  if (existsSync(markerPath)) {
    if (deps.isPackaged || !existsSync(knownLnk)) {
      return { status: 'skipped-marker', markerPath };
    }
  }

  let removedKnown = false;
  let knownRemovalFailed = false;
  try {
    if (existsSync(knownLnk)) {
      unlinkSync(knownLnk);
      removedKnown = true;
      deps.onInfo?.(`[AUMID] cleaned up legacy dev shortcut: ${knownLnk}`);
    }
  } catch (err) {
    knownRemovalFailed = true;
    deps.onWarn?.(`[AUMID] failed to remove legacy dev shortcut: ${String(err)}`);
  }

  let scanned = false;
  let scanOk = true;
  if (existsSync(startMenuDir)) {
    scanned = true;
    const script = buildLegacyDevShortcutPowerShellScript(startMenuDir);
    const result = await runPowerShellScan(startMenuDir, script);
    scanOk = result.ok;
    if (result.stdout.trim()) {
      for (const line of result.stdout.trim().split(/\r?\n/)) {
        deps.onInfo?.(`[AUMID] ${line}`);
      }
    }
    if (!result.ok) {
      deps.onWarn?.(`[AUMID] dev shortcut scan failed: ${result.errorMessage ?? 'unknown error'}`);
    }
  }

  let markerWritten = false;
  if (scanOk && !knownRemovalFailed) {
    try {
      await writeMarker(
        markerPath,
        `${JSON.stringify({ version: 1, completedAt: new Date().toISOString() })}\n`,
      );
      markerWritten = true;
    } catch (err) {
      deps.onWarn?.(`[AUMID] failed to persist legacy dev shortcut cleanup marker: ${String(err)}`);
    }
  }

  return {
    status: 'cleaned',
    markerWritten,
    scanned,
    removedKnown,
  };
}
