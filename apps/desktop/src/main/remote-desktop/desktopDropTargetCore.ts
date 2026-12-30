import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { lstat, realpath } from 'node:fs/promises';
import type { DesktopFilePoint } from '@cindy/device-link';

export type DropTarget = (display: string, point: DesktopFilePoint) => Promise<string>;
type Bounds = { x: number; y: number; width: number; height: number };

export function dropCoordinates(bounds: Bounds, point: DesktopFilePoint): DesktopFilePoint {
  if (!(bounds.width >= 1 && bounds.height >= 1 && point.x >= 0 && point.x <= 1 &&
      point.y >= 0 && point.y <= 1 && [bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite)))
    throw new Error('DESKTOP_DROP_TARGET');
  return {
    x: Math.round(bounds.x + point.x * (bounds.width - 1)),
    y: Math.round(bounds.y + point.y * (bounds.height - 1)),
  };
}

const windows = String.raw`$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase
Add-Type -TypeDefinition '
using System;
using System.Runtime.InteropServices;
public static class CindyDrop {
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(long point);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hwnd,uint flags);
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr value);
}'
try { [void][CindyDrop]::SetThreadDpiAwarenessContext([IntPtr](-4)) } catch {}
$x = [int]$env:CINDY_DROP_X
$y = [int]$env:CINDY_DROP_Y
$xy = ([long]$y -shl 32) -bor ([long]$x -band 4294967295)
$hwnd = [CindyDrop]::GetAncestor([CindyDrop]::WindowFromPoint($xy),2)
if ($hwnd -eq [IntPtr]::Zero) { throw 'target' }
$top = [Windows.Automation.AutomationElement]::FromHandle($hwnd)
if ((Get-Process -Id $top.Current.ProcessId).ProcessName -ne 'explorer') { throw 'target' }
$hit = [Windows.Automation.AutomationElement]::FromPoint([Windows.Point]::new($x,$y))
$walker = [Windows.Automation.TreeWalker]::ControlViewWalker
$name = $null
$view = $false
for ($i=0; $hit -and $i -lt 24; $i++) {
  $prop = $hit.Current
  if ($prop.ProcessId -ne $top.Current.ProcessId) { throw 'target' }
  $kind = $prop.ControlType.ProgrammaticName
  if ($kind -in @('ControlType.ListItem','ControlType.DataItem')) { $name = $prop.Name }
  if ($kind -in @('ControlType.TreeItem','ControlType.ToolBar','ControlType.Button','ControlType.Edit')) { throw 'target' }
  if ($prop.ClassName -in @('SHELLDLL_DefView','SysListView32','UIItemsView') -or $prop.AutomationId -eq 'ItemsView') { $view = $true; break }
  $hit = $walker.GetParent($hit)
}
if (!$view) { throw 'target' }
$shell = New-Object -ComObject Shell.Application
if ($top.Current.ClassName -in @('WorkerW','Progman')) {
  $folder = $shell.NameSpace(0)
  $base = [Environment]::GetFolderPath('DesktopDirectory')
} else {
  $views = @($shell.Windows() | Where-Object { $_.HWND -eq $hwnd.ToInt64() })
  if ($views.Count -ne 1) { throw 'ambiguous' }
  $folder = $views[0].Document.Folder
  $base = $folder.Self.Path
}
if ($name) {
  $item = $folder.ParseName($name)
  if (!$item) { throw 'item' }
  if ($item.IsFolder) {
    if (!$item.IsFileSystem -or $item.IsLink) { throw 'folder' }
    $base = $item.Path
  }
}
if ($base -notmatch '^[A-Za-z]:\\' -or !(Test-Path -LiteralPath $base -PathType Container)) { throw 'target' }
[Console]::Write((ConvertTo-Json -InputObject $base -Compress))`;

export async function resolveDropFolder(point: DesktopFilePoint, inputBinary?: string | null): Promise<string> {
  try {
    if (!Number.isSafeInteger(point.x) || !Number.isSafeInteger(point.y)) throw new Error();
    const mac = process.platform === 'darwin';
    if (mac ? !inputBinary : process.platform !== 'win32') throw new Error();
    const binary = mac ? inputBinary! : path.win32.join(process.env.SystemRoot ?? 'C:\\Windows',
      'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const { stdout } = await promisify(execFile)(binary,
      mac ? ['--file-drop-at', String(point.x), String(point.y)] :
        ['-NoProfile', '-NonInteractive', '-STA', '-Command', windows], {
        timeout: 5000, maxBuffer: 128 * 1024, windowsHide: true, encoding: 'utf8',
        ...(!mac && { env: { ...process.env, CINDY_DROP_X: String(point.x), CINDY_DROP_Y: String(point.y) } }),
      });
    const value = JSON.parse(stdout);
    if (typeof value !== 'string' || !path.isAbsolute(value) ||
        (!mac && !/^[A-Za-z]:[\\/]/.test(value)) || !(await lstat(value)).isDirectory()) throw new Error();
    return await realpath(value);
  } catch {
    throw new Error('DESKTOP_DROP_TARGET');
  }
}
