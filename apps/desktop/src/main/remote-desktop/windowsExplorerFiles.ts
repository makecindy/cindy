import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { lstat, realpath } from 'node:fs/promises';

export type ExplorerView = { window: string; folder: string; paths: string[] };
export type ExplorerFiles = (display: string, action: 'copy' | 'paste') => Promise<ExplorerView | null>;

const script = String.raw`$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase
function Skip-View { [Console]::Write('null'); exit 0 }
$focus = [Windows.Automation.AutomationElement]::FocusedElement
if (!$focus -or !$focus.Current.HasKeyboardFocus) { Skip-View }
$proc = $focus.Current.ProcessId
if ((Get-Process -Id $proc).ProcessName -ne 'explorer') { Skip-View }
$walker = [Windows.Automation.TreeWalker]::ControlViewWalker
$node = $focus
$list = $null
$frame = $null
for ($i = 0; $node -and $i -lt 32; $i++) {
  $p = $node.Current
  if ($p.ProcessId -ne $proc) { break }
  if ($p.ControlType.ProgrammaticName -in @('ControlType.Edit','ControlType.TreeItem','ControlType.ToolBar','ControlType.Button','ControlType.MenuItem')) { Skip-View }
  if (!$list -and ($p.ClassName -in @('UIItemsView','SysListView32') -or $p.AutomationId -eq 'ItemsView')) { $list = $node }
  if ($p.ClassName -in @('CabinetWClass','ExploreWClass')) { $frame = $node; break }
  $node = $walker.GetParent($node)
}
if (!$list -or !$frame) { Skip-View }
$rect = $list.Current.BoundingRectangle
$area = $env:CINDY_EXPLORER_BOUNDS | ConvertFrom-Json
if ($rect.IsEmpty -or $rect.Right -le $area.x -or $rect.Bottom -le $area.y -or
    $rect.Left -ge ($area.x + $area.width) -or $rect.Top -ge ($area.y + $area.height)) { throw 'display' }
$hwnd = $frame.Current.NativeWindowHandle
if (!$hwnd) { throw 'window' }
$shell = New-Object -ComObject Shell.Application
$views = @($shell.Windows() | Where-Object { $_.HWND -eq $hwnd })
if ($views.Count -ne 1) { Skip-View }
$view = $views[0].Document
$base = $view.Folder.Self.Path
if ($base -notmatch '^[a-z]:\\') { Skip-View }
$paths = @()
if ($env:CINDY_EXPLORER_ACTION -eq 'copy') {
  $items = $view.SelectedItems()
  if (!$items.Count) { Skip-View }
  $selection = $list.GetCurrentPattern([Windows.Automation.SelectionPattern]::Pattern).Current.GetSelection()
  if ($selection.Length -ne $items.Count) { throw 'selection' }
  $names = @{}
  foreach ($entry in $selection) {
    $name = $entry.Current.Name
    if (!$name -or $names.ContainsKey($name)) { throw 'selection' }
    $names[$name] = $true
  }
  $paths = @(foreach ($item in $items) {
    if (!$item.IsFileSystem -or $item.IsLink -or !$names.ContainsKey($item.Name)) { throw 'item' }
    $names.Remove($item.Name)
    $item.Path
  })
  if ($names.Count -or $paths.Count -ne $items.Count) { throw 'selection' }
}
if (!$focus.Current.HasKeyboardFocus -or $view.Folder.Self.Path -cne $base) { throw 'changed' }
@{window=[string]$hwnd;folder=$base;paths=$paths} | ConvertTo-Json -Compress`;

export async function resolveExplorerView(
  bounds: { x: number; y: number; width: number; height: number },
  action: 'copy' | 'paste',
): Promise<ExplorerView | null> {
  if (process.platform !== 'win32') return null;
  try {
    const exe = path.win32.join(process.env.SystemRoot ?? 'C:\\Windows',
      'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const { stdout } = await promisify(execFile)(exe,
      ['-NoProfile', '-NonInteractive', '-STA', '-Command', script], {
        timeout: 5000, maxBuffer: 8 * 1024 * 1024, windowsHide: true, encoding: 'utf8',
        env: { ...process.env, CINDY_EXPLORER_BOUNDS: JSON.stringify(bounds), CINDY_EXPLORER_ACTION: action },
      });
    const value = JSON.parse(stdout);
    if (value === null) return null;
    if (typeof value.window !== 'string' || !/^-?\d+$/.test(value.window) ||
        typeof value.folder !== 'string' || !/^[A-Za-z]:[\\/]/.test(value.folder) ||
        !Array.isArray(value.paths) || (action === 'copy' && !value.paths.length) ||
        value.paths.some((p: unknown) => typeof p !== 'string' || !path.isAbsolute(p) ||
          path.dirname(p) !== value.folder || !path.basename(p))) throw new Error();
    const stat = await lstat(value.folder);
    if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(value.folder) !== value.folder)
      throw new Error();
    return { window: value.window, folder: value.folder, paths: value.paths };
  } catch {
    throw new Error(action === 'copy' ? 'DESKTOP_CLIPBOARD_COPY_FAILED' : 'DESKTOP_DROP_TARGET');
  }
}
